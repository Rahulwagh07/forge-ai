#![cfg(target_os = "linux")]

use std::{
    env, fs, io,
    num::{NonZeroU16, NonZeroU32, NonZeroU64},
    os::unix::{
        fs::{MetadataExt, PermissionsExt},
        net::UnixStream,
    },
    path::{Path, PathBuf},
    process::{Child, Command},
    thread,
    time::{Duration, Instant, SystemTime, UNIX_EPOCH},
};

use forge_firecracker_protocol::control::{AttemptBinding, Resources, RunnerBoot};
use forge_firecracker_protocol::guest::{Channel, Frame, MAX_OUTPUT, Outcome};
use forge_firecracker_runner::{
    CreateIntent, Host, LeaseRenewal,
    artifacts::{self, Manifest, Object, Selection},
    guest::GuestClient,
    jailer::{Artifact, GuestImage, HelperConfig, JailerHost, Release},
};
use nix::{mount::umount, unistd::geteuid};
use rustix::process::{Pid, PidfdFlags, Signal, pidfd_open, pidfd_send_signal};
use sha2::{Digest, Sha256};
use tempfile::{Builder, TempDir};
use uuid::Uuid;

// Cargo executes this test binary as root only in the explicitly enabled WSL
// fixture. Each helper call is made by a separate process with the runner UID.
const MIB: u64 = 1024 * 1024;

struct Fixture {
    root: TempDir,
    config: HelperConfig,
    helper: Option<Child>,
}

impl Fixture {
    fn new() -> Self {
        assert!(geteuid().is_root() && env::var("FORGE_JAILER_TEST").as_deref() == Ok("1"));
        let root = Builder::new()
            .prefix("fj-")
            .permissions(fs::Permissions::from_mode(0o755))
            .tempdir_in("/var/lib")
            .unwrap();
        let cgroup_parent = Path::new("/sys/fs/cgroup").join(root.path().file_name().unwrap());
        let state_dir = root.path().join("s");
        fs::create_dir(&state_dir).unwrap();
        fs::set_permissions(&state_dir, fs::Permissions::from_mode(0o700)).unwrap();
        for (source, destination) in [
            (
                Path::new(env!("CARGO_BIN_EXE_forge-firecracker-jailer")).to_owned(),
                "helper",
            ),
            (env::current_exe().unwrap(), "client-test"),
        ] {
            let destination = root.path().join(destination);
            fs::copy(source, &destination).unwrap();
            fs::set_permissions(destination, fs::Permissions::from_mode(0o755)).unwrap();
        }
        let artifact = |name: &str| {
            let source =
                env::var_os(format!("FORGE_JAILER_{name}")).expect("missing boot artifact");
            let source = PathBuf::from(source);
            let destination = root.path().join(name.to_lowercase());
            fs::copy(source, &destination).unwrap();
            let digest =
                env::var(format!("FORGE_JAILER_{name}_SHA256")).expect("missing pinned digest");
            Artifact {
                source: destination,
                sha256: hex::decode(digest).unwrap().try_into().unwrap(),
            }
        };
        let release = Release {
            jailer: artifact("JAILER"),
            firecracker: artifact("FIRECRACKER"),
            kernel: artifact("KERNEL"),
            rootfs: artifact("ROOTFS"),
        };
        fs::create_dir(&cgroup_parent).unwrap();
        let config = HelperConfig {
            boot: RunnerBoot {
                runner_id: Uuid::new_v4(),
                boot_id: Uuid::new_v4(),
            },
            runner_uid: env::var("FORGE_JAILER_TEST_UID").unwrap().parse().unwrap(),
            socket: root.path().join("control.sock"),
            state_dir,
            cgroup_parent,
            sandbox_uid_start: 60_000,
            slots: 2,
            guest_image: GuestImage::BootProbe,
            release,
            guest_cache: None,
            snapshot_restore: false,
        };
        Self {
            root,
            config,
            helper: None,
        }
    }

    fn enable_controllers(&self) {
        fs::write(
            self.config.cgroup_parent.join("cgroup.subtree_control"),
            "+cpu +memory +pids +io",
        )
        .unwrap();
    }

    fn helper_command(&self) -> Command {
        let config = self.root.path().join("config.json");
        fs::write(&config, serde_json::to_vec(&self.config).unwrap()).unwrap();
        let mut command = Command::new("/bin/sh");
        command.args(["-c", "umask 077; exec \"$@\"", "forge-jailer"]);
        command
            .arg(self.root.path().join("helper"))
            .arg("serve")
            .arg(config);
        command
    }

    fn start(&mut self) {
        let mut helper = self.helper_command().spawn().unwrap();
        let timeout = if self.config.snapshot_restore { 35 } else { 4 };
        wait(Duration::from_secs(timeout), || {
            assert!(
                helper.try_wait().unwrap().is_none(),
                "jailer helper failed to start"
            );
            self.config
                .socket
                .symlink_metadata()
                .is_ok_and(|metadata| metadata.uid() == self.config.runner_uid)
                && UnixStream::connect(&self.config.socket).is_ok()
        });
        self.helper = Some(helper);
    }

    fn stop(&mut self) {
        if let Some(mut helper) = self.helper.take() {
            helper.kill().unwrap();
            helper.wait().unwrap();
        }
    }

    fn intent(&self) -> CreateIntent {
        CreateIntent {
            binding: AttemptBinding {
                host: self.config.boot,
                attempt_id: Uuid::new_v4(),
                reservation_id: Uuid::new_v4(),
                generation: NonZeroU32::new(1).unwrap(),
            },
            operation_id: Uuid::new_v4(),
            release_sha256: self.config.release_digest(),
            resources: Resources {
                vcpus: NonZeroU16::new(1).unwrap(),
                memory_mib: NonZeroU32::new(128).unwrap(),
                workspace_bytes: NonZeroU64::new(16 * MIB).unwrap(),
            },
        }
    }

    fn client(&self, action: &str, intent: &CreateIntent, ttl_ms: u64, expect: bool) {
        let uid = self.config.runner_uid.to_string();
        let status = Command::new("/usr/bin/setpriv")
            .args(["--reuid", &uid, "--regid", &uid, "--clear-groups"])
            .arg(self.root.path().join("client-test"))
            .args(["--exact", "jailer_client", "--nocapture"])
            .env("FORGE_JAILER_CLIENT", action)
            .env("FORGE_JAILER_SOCKET", &self.config.socket)
            .env(
                "FORGE_JAILER_INTENT",
                serde_json::to_string(intent).unwrap(),
            )
            .env("FORGE_JAILER_TTL_MS", ttl_ms.to_string())
            .env(
                "FORGE_JAILER_EXPECT_SUCCESS",
                if expect { "1" } else { "0" },
            )
            .status()
            .unwrap();
        assert!(status.success(), "runner could not {action} jail");
    }

    fn paths(&self, binding: AttemptBinding) -> (PathBuf, PathBuf, PathBuf) {
        let id = hex::encode(&Sha256::digest(serde_json::to_vec(&binding).unwrap())[..16]);
        (
            self.config
                .state_dir
                .join("j/firecracker")
                .join(&id)
                .join("root"),
            self.config.cgroup_parent.join(&id),
            self.config.state_dir.join("n").join(&id),
        )
    }

    fn assert_isolated(&self, binding: AttemptBinding, slot: u32) {
        let (jail, cgroup, netns) = self.paths(binding);
        let pid = fs::read_to_string(jail.join("firecracker.pid")).unwrap();
        let pid = pid.trim();
        let proc = Path::new("/proc").join(pid);
        assert_eq!(
            proc.join("root").metadata().unwrap().ino(),
            jail.metadata().unwrap().ino()
        );
        assert_eq!(
            proc.join("ns/net").metadata().unwrap().ino(),
            netns.metadata().unwrap().ino()
        );
        assert_ne!(
            proc.join("ns/net").metadata().unwrap().ino(),
            fs::metadata("/proc/self/ns/net").unwrap().ino()
        );
        assert_ne!(
            proc.join("ns/pid").metadata().unwrap().ino(),
            fs::metadata("/proc/self/ns/pid").unwrap().ino()
        );
        let status = fs::read_to_string(proc.join("status")).unwrap();
        let uid = self.config.sandbox_uid_start + slot;
        for field in ["Uid:", "Gid:"] {
            assert!(status.lines().any(|line| {
                line.strip_prefix(field)
                    .is_some_and(|v| v.split_whitespace().eq([uid.to_string().as_str(); 4]))
            }));
        }
        assert!(status.lines().any(|line| {
            line.strip_prefix("Seccomp:")
                .is_some_and(|v| v.trim() == "2")
        }));
        assert!(
            fs::read_to_string(cgroup.join("cgroup.procs"))
                .unwrap()
                .lines()
                .any(|member| member == pid)
        );
        assert_eq!(
            fs::read_to_string(cgroup.join("memory.swap.max"))
                .unwrap()
                .trim(),
            "0"
        );
        assert!(
            fs::read_to_string(cgroup.join("io.max"))
                .unwrap()
                .contains("riops=4096 wiops=2048")
        );
    }

    fn assert_clean(&self, binding: AttemptBinding) {
        let (root, cgroup, netns) = self.paths(binding);
        let guard = cgroup.with_file_name(format!(
            "w-{}",
            cgroup.file_name().unwrap().to_str().unwrap()
        ));
        assert!(!root.parent().unwrap().try_exists().unwrap());
        assert!(!cgroup.try_exists().unwrap());
        assert!(!guard.try_exists().unwrap());
        assert!(!netns.try_exists().unwrap());
    }

    fn install_agent(&mut self) {
        use ed25519_dalek::{Signer, SigningKey};

        let source = self.root.path().join("guest-source");
        fs::create_dir(&source).unwrap();
        let cache = self.root.path().join("guest-cache");
        fs::create_dir(&cache).unwrap();
        fs::set_permissions(&cache, fs::Permissions::from_mode(0o700)).unwrap();
        fs::copy(&self.config.release.kernel.source, source.join("vmlinux")).unwrap();
        fs::copy(
            env::var_os("FORGE_AGENT_ROOTFS").unwrap(),
            source.join("rootfs.ext4"),
        )
        .unwrap();
        let object = |sha256, bytes| Object {
            sha256,
            bytes,
            version_id: "fixture-version".into(),
        };
        let rootfs_sha = hex::decode(env::var("FORGE_AGENT_ROOTFS_SHA256").unwrap())
            .unwrap()
            .try_into()
            .unwrap();
        let manifest = Manifest {
            version: 1,
            architecture: "x86_64".into(),
            protocol_version: 1,
            firecracker_version: "1.18.0".into(),
            source_revision: "a".repeat(40),
            kernel: object(
                self.config.release.kernel.sha256,
                source.join("vmlinux").metadata().unwrap().len(),
            ),
            rootfs: object(
                rootfs_sha,
                source.join("rootfs.ext4").metadata().unwrap().len(),
            ),
            sbom: object([1; 32], 1),
            provenance: object([2; 32], 1),
        };
        let bytes = serde_json::to_vec(&manifest).unwrap();
        let signer = SigningKey::from_bytes(&[42; 32]);
        let selection = Selection {
            directory: cache,
            manifest_sha256: Sha256::digest(&bytes).into(),
            verification_key: signer.verifying_key().to_bytes(),
        };
        let signature = signer
            .sign(&artifacts::signing_input(&bytes).unwrap())
            .to_bytes();
        let installed = artifacts::install(&selection, &bytes, &signature, &source).unwrap();
        // Simulate a cache created by the older service under its private umask.
        for path in [&installed.kernel.source, &installed.rootfs.source] {
            fs::set_permissions(path, fs::Permissions::from_mode(0o400)).unwrap();
        }
        self.config.release.rootfs = installed.rootfs;
        self.config.release.kernel = installed.kernel;
        self.config.guest_cache = Some(selection);
        self.config.guest_image = GuestImage::Agent;
    }
}

impl Drop for Fixture {
    fn drop(&mut self) {
        self.stop();
        // Tests own this entire unique subtree. The cleanup path also runs if
        // an assertion interrupts the test before a destroy can be sent.
        if let Ok(children) = fs::read_dir(&self.config.cgroup_parent) {
            let children: Vec<_> = children
                .flatten()
                .filter(|entry| entry.path().is_dir())
                .collect();
            for child in children {
                let path = child.path();
                let _ = fs::write(path.join("cgroup.kill"), "1");
                for _ in 0..100 {
                    match fs::remove_dir(&path) {
                        Ok(()) => break,
                        Err(_) => thread::sleep(Duration::from_millis(20)),
                    }
                }
            }
        }
        let _ = fs::remove_dir(&self.config.cgroup_parent);
        if let Ok(entries) = fs::read_dir(self.config.state_dir.join("n")) {
            for entry in entries.flatten() {
                let _ = umount(&entry.path());
            }
        }
    }
}

fn wait(duration: Duration, mut condition: impl FnMut() -> bool) {
    let deadline = Instant::now() + duration;
    while !condition() {
        assert!(Instant::now() < deadline, "condition did not become true");
        thread::sleep(Duration::from_millis(20));
    }
}

#[test]
fn jailer_client() {
    let Ok(action) = env::var("FORGE_JAILER_CLIENT") else {
        return;
    };
    assert!(!geteuid().is_root());
    let client = JailerHost::new(env::var_os("FORGE_JAILER_SOCKET").unwrap().into());
    let intent: CreateIntent =
        serde_json::from_str(&env::var("FORGE_JAILER_INTENT").unwrap()).unwrap();
    let ttl_ms = env::var("FORGE_JAILER_TTL_MS").unwrap().parse().unwrap();
    let deadline = Instant::now() + Duration::from_millis(ttl_ms);
    let result = match action.as_str() {
        "create" => client.create(&intent, deadline),
        "destroy" => client.destroy(intent.binding, deadline),
        "renew" => client.renew(
            LeaseRenewal {
                binding: intent.binding,
                operation_id: Uuid::new_v4(),
                sequence: NonZeroU64::new(1).unwrap(),
                lease_expires_ms: (SystemTime::now().duration_since(UNIX_EPOCH).unwrap()
                    + Duration::from_millis(ttl_ms))
                .as_millis()
                .try_into()
                .unwrap(),
            },
            deadline,
        ),
        _ => unreachable!("unknown test action"),
    };
    let expect = env::var("FORGE_JAILER_EXPECT_SUCCESS").as_deref() == Ok("1");
    assert_eq!(result.is_ok(), expect, "{result:?}");
}

#[test]
#[ignore = "requires a dedicated root WSL/Linux fixture with KVM and verified artifacts"]
fn jailer_enforces_isolation_and_cleans_up() -> io::Result<()> {
    let mut fixture = Fixture::new();
    fixture.enable_controllers();
    fixture.start();
    let intent = fixture.intent();
    let unauthorized = JailerHost::new(fixture.config.socket.clone());
    assert!(
        unauthorized
            .create(&intent, Instant::now() + Duration::from_secs(4))
            .is_err()
    );
    fixture.assert_clean(intent.binding);
    fixture.client("create", &intent, 15_000, true);
    fixture.assert_isolated(intent.binding, 0);
    fixture.client("destroy", &intent, 10_000, true);
    fixture.client("destroy", &intent, 10_000, true);
    fixture.assert_clean(intent.binding);
    Ok(())
}

#[test]
#[ignore = "requires a dedicated root WSL/Linux fixture with KVM and verified artifacts"]
fn watchdog_and_restart_recover_one_jail_while_another_runs() {
    let mut fixture = Fixture::new();
    fixture.enable_controllers();
    fixture.start();
    let ended = fixture.intent();
    let live = fixture.intent();
    let initial_expiry = Instant::now() + Duration::from_secs(6);
    fixture.client("create", &ended, 6_000, true);
    fixture.client("create", &live, 20_000, true);
    fixture.client("renew", &ended, 9_000, true);
    fixture.assert_isolated(ended.binding, 0);
    fixture.assert_isolated(live.binding, 1);
    let (ended_jail, ended_cgroup, _) = fixture.paths(ended.binding);
    let guard = ended_cgroup.with_file_name(format!(
        "w-{}",
        ended_cgroup.file_name().unwrap().to_str().unwrap()
    ));
    assert!(
        !fs::read_to_string(guard.join("cgroup.procs"))
            .unwrap()
            .trim()
            .is_empty()
    );
    let pid = fs::read_to_string(ended_jail.join("firecracker.pid")).unwrap();
    let pid = Pid::from_raw(pid.trim().parse().unwrap()).unwrap();
    let process = pidfd_open(pid, PidfdFlags::empty()).unwrap();
    pidfd_send_signal(&process, Signal::STOP).unwrap();
    fixture.stop();

    thread::sleep(
        (initial_expiry + Duration::from_millis(350)).saturating_duration_since(Instant::now()),
    );
    fixture.assert_isolated(ended.binding, 0);
    wait(Duration::from_secs(10), || {
        fs::read_to_string(ended_cgroup.join("cgroup.events"))
            .unwrap()
            .lines()
            .any(|line| line == "populated 0")
    });
    fixture.assert_isolated(live.binding, 1);
    fixture.config.boot.boot_id = Uuid::new_v4();
    fixture.start();
    fixture.client("destroy", &ended, 10_000, true);
    fixture.assert_clean(ended.binding);
    fixture.assert_isolated(live.binding, 1);
    fixture.client("destroy", &live, 10_000, true);
    fixture.assert_clean(live.binding);
}

#[test]
#[ignore = "requires a dedicated root WSL/Linux fixture with KVM and verified artifacts"]
fn helper_rejects_missing_cgroup_controls_and_tampered_images() {
    let mut fixture = Fixture::new();
    assert!(!fixture.helper_command().status().unwrap().success());
    fixture.enable_controllers();
    fixture.config.release.kernel.sha256[0] ^= 1;
    fixture.start();
    let intent = fixture.intent();
    fixture.client("create", &intent, 10_000, false);
    let (jail, cgroup, _) = fixture.paths(intent.binding);
    assert!(!jail.join("run/api.sock").exists());
    assert!(
        fs::read_to_string(cgroup.join("cgroup.procs"))
            .unwrap()
            .trim()
            .is_empty()
    );
    fixture.client("destroy", &intent, 10_000, true);
    fixture.assert_clean(intent.binding);
}

#[test]
#[ignore = "requires a dedicated root WSL/Linux fixture with KVM and the guest agent image"]
fn guest_agent_streams_transfers_cancels_and_shuts_down() {
    let mut fixture = Fixture::new();
    fixture.install_agent();
    fixture.enable_controllers();
    fixture.start();
    let intent = fixture.intent();
    fixture.client("create", &intent, 29_000, true);
    let (root, cgroup, _) = fixture.paths(intent.binding);
    assert_eq!(
        root.join("images/rootfs.ext4").metadata().unwrap().ino(),
        fixture
            .config
            .release
            .rootfs
            .source
            .metadata()
            .unwrap()
            .ino(),
    );
    let client = GuestClient::new(root.join("run/guest.sock"));
    let deadline = || Instant::now() + Duration::from_secs(5);
    let shell = |script: &str| vec!["/bin/sh".into(), "-c".into(), script.into()];

    let data = (0..31_000).map(|i| (i % 251) as u8).collect::<Vec<_>>();
    client
        .upload("input.bin".into(), &data, deadline())
        .unwrap();
    assert_eq!(
        client.download("input.bin".into(), deadline()).unwrap(),
        data
    );
    assert!(
        client
            .upload("../escape".into(), b"no", deadline())
            .is_err()
    );
    assert!(client.download("/etc/passwd".into(), deadline()).is_err());

    let id = Uuid::new_v4();
    let mut command = client.execute(id, shell("printf early; sleep 1; printf later >&2; ln -s /etc/passwd link; ln input.bin hard; id -u"), 6_000, deadline()).unwrap();
    let early = command
        .next(Instant::now() + Duration::from_millis(700))
        .unwrap()
        .unwrap();
    assert!(
        matches!(&early, Frame::Output { channel: Channel::Stdout, data } if data == b"early"),
        "{early:?}"
    );
    let (mut stdout, mut stderr) = (Vec::new(), Vec::new());
    while let Some(frame) = command.next(deadline()).unwrap() {
        match frame {
            Frame::Output {
                channel: Channel::Stdout,
                data,
            } => stdout.extend(data),
            Frame::Output {
                channel: Channel::Stderr,
                data,
            } => stderr.extend(data),
            Frame::Exit { code, outcome, .. } => {
                assert_eq!(code, Some(0));
                assert_eq!(outcome, Outcome::Exited);
            }
            other => panic!("unexpected command frame: {other:?}"),
        }
    }
    assert_eq!(stdout, b"65534\n");
    assert_eq!(stderr, b"later");
    assert!(
        client
            .execute(id, shell("exit 1"), 2000, deadline())
            .is_err()
    );
    assert!(client.download("link".into(), deadline()).is_err());
    assert!(client.download("hard".into(), deadline()).is_err());
    assert!(client.upload("link".into(), b"no", deadline()).is_err());

    let id = Uuid::new_v4();
    let mut command = client
        .execute(
            id,
            shell("setsid /bin/sh -c 'sleep 1; printf escaped > escaped' & printf ready; wait"),
            6000,
            deadline(),
        )
        .unwrap();
    assert!(
        matches!(command.next(deadline()).unwrap(), Some(Frame::Output { data, .. }) if data == b"ready")
    );
    client.cancel(id, deadline()).unwrap();
    assert!(matches!(
        command.next(deadline()).unwrap(),
        Some(Frame::Exit {
            outcome: Outcome::Cancelled,
            ..
        })
    ));

    let mut command = client
        .execute(
            Uuid::new_v4(),
            shell("sleep 1; test ! -e escaped"),
            4000,
            deadline(),
        )
        .unwrap();
    assert!(matches!(
        command.next(deadline()).unwrap(),
        Some(Frame::Exit {
            code: Some(0),
            outcome: Outcome::Exited,
            ..
        })
    ));
    let mut command = client
        .execute(Uuid::new_v4(), shell("sleep 3"), 150, deadline())
        .unwrap();
    assert!(matches!(
        command.next(deadline()).unwrap(),
        Some(Frame::Exit {
            outcome: Outcome::TimedOut,
            ..
        })
    ));

    let mut command = client
        .execute(
            Uuid::new_v4(),
            shell("head -c 1200000 /dev/zero"),
            8000,
            deadline(),
        )
        .unwrap();
    let mut delivered = 0;
    let mut truncated = false;
    while let Some(frame) = command.next(deadline()).unwrap() {
        match frame {
            Frame::Output { data, .. } => delivered += data.len(),
            Frame::Exit {
                code: Some(0),
                truncated: value,
                ..
            } => truncated = value,
            other => panic!("unexpected output limit frame: {other:?}"),
        }
    }
    assert_eq!(delivered, MAX_OUTPUT);
    assert!(truncated);
    client.shutdown(deadline()).unwrap();
    wait(Duration::from_secs(4), || {
        fs::read_to_string(cgroup.join("cgroup.events"))
            .unwrap()
            .lines()
            .any(|line| line == "populated 0")
    });
    fixture.client("destroy", &intent, 10_000, true);
    fixture.assert_clean(intent.binding);
}

#[test]
#[ignore = "requires the WSL worker runtime, root fixture, and real KVM"]
fn worker_client_controls_guest_through_signed_api() {
    signed_worker_session(false);
}

#[test]
#[ignore = "requires the WSL worker runtime, root fixture, and real KVM"]
fn worker_client_controls_restored_guest_through_signed_api() {
    signed_worker_session(true);
}

fn signed_worker_session(restore: bool) {
    use ed25519_dalek::SigningKey;
    use nix::unistd::{Gid, Uid, chown};

    let mut fixture = Fixture::new();
    fixture.install_agent();
    fixture.enable_controllers();
    fixture.config.snapshot_restore = restore;
    fixture.start();
    let intent = if restore {
        agent_intent(&fixture)
    } else {
        fixture.intent()
    };
    let api_dir = fixture.root.path().join("api");
    let journal = api_dir.join("journal");
    let socket = api_dir.join("worker.sock");
    let uid = fixture.config.runner_uid;
    for path in [&api_dir, &journal] {
        fs::create_dir(path).unwrap();
        chown(path, Some(Uid::from_raw(uid)), Some(Gid::from_raw(uid))).unwrap();
        fs::set_permissions(path, fs::Permissions::from_mode(0o700)).unwrap();
    }
    let settings = api_dir.join("settings");
    let slots = if restore { 2 } else { 1 };
    fs::write(
        &settings,
        serde_json::to_vec(&serde_json::json!({
            "boot": fixture.config.boot,
            "worker_key": SigningKey::from_bytes(&[7; 32]).verifying_key().to_bytes(),
            "drain_key": SigningKey::from_bytes(&[8; 32]).verifying_key().to_bytes(),
            "release_sha256": intent.release_sha256,
            "capacity": {
                "vcpus": u64::from(intent.resources.vcpus.get()) * slots,
                "memory_mib": u64::from(intent.resources.memory_mib.get()) * slots,
                "workspace_bytes": intent.resources.workspace_bytes.get() * slots,
            },
            "socket": socket,
            "journal": journal,
            "jailer_socket": fixture.config.socket,
        }))
        .unwrap(),
    )
    .unwrap();
    fs::set_permissions(&settings, fs::Permissions::from_mode(0o644)).unwrap();
    let uid = uid.to_string();
    let mut service = KillOnDrop(
        Command::new("/usr/bin/setpriv")
            .args(["--reuid", &uid, "--regid", &uid, "--clear-groups"])
            .arg(env!("CARGO_BIN_EXE_forge-firecracker-worker-api"))
            .arg(settings)
            .spawn()
            .unwrap(),
    );
    wait(Duration::from_secs(4), || {
        assert!(
            service.0.try_wait().unwrap().is_none(),
            "worker API failed to start"
        );
        socket.exists()
    });
    let workspace = Path::new(env!("CARGO_MANIFEST_DIR")).join("../../..");
    let worker = workspace.join("apps/worker");
    let mut script = KillOnDrop(
        Command::new("/usr/bin/setpriv")
            .args(["--reuid", &uid, "--regid", &uid, "--clear-groups"])
            .arg(env::var_os("FORGE_WORKER_NODE").unwrap())
            .args(["--import", "tsx/esm", "tests/firecracker-guest-smoke.ts"])
            .current_dir(worker)
            .env("FORGE_TEST_SNAPSHOT", restore.to_string())
            .env("FORGE_WORKER_API_SOCKET", socket)
            .env(
                "FORGE_WORKER_API_BINDING",
                serde_json::to_string(&intent.binding).unwrap(),
            )
            .env(
                "FORGE_WORKER_API_RELEASE",
                serde_json::to_string(&intent.release_sha256).unwrap(),
            )
            .spawn()
            .unwrap(),
    );
    wait(Duration::from_secs(25), || {
        script.0.try_wait().unwrap().is_some_and(|status| {
            assert!(status.success(), "worker smoke exited with {status}");
            true
        })
    });
    fixture.assert_clean(intent.binding);
}

struct KillOnDrop(Child);

impl Drop for KillOnDrop {
    fn drop(&mut self) {
        let _ = self.0.kill();
        let _ = self.0.wait();
    }
}

#[test]
#[ignore = "requires a privileged KVM jailer and the signed agent fixture"]
fn snapshot_restore_isolated_and_cold_fallback() {
    let mut fixture = Fixture::new();
    fixture.install_agent();
    fixture.enable_controllers();
    fixture.config.snapshot_restore = true;
    fixture.start();
    let memory = fixture.config.state_dir.join("base.mem");
    assert!(memory.is_file());
    let mismatch = fixture.intent();
    boot_agent(&fixture, &mismatch, 0, false);
    fixture.client("destroy", &mismatch, 10000, true);
    fixture.assert_clean(mismatch.binding);
    let first = agent_intent(&fixture);
    let second = agent_intent(&fixture);
    let (id, ..) = boot_agent(&fixture, &first, 0, true);
    let (other_id, ..) = boot_agent(&fixture, &second, 1, true);
    assert_ne!(id, other_id);
    for intent in [&first, &second] {
        fixture.client("destroy", intent, 10000, true);
        fixture.assert_clean(intent.binding);
    }

    // Simulate a state-file checksum failure after the metadata checks pass.
    let state = fixture.config.state_dir.join("base.state");
    let modified = state.metadata().unwrap().modified().unwrap();
    let mut bytes = fs::read(&state).unwrap();
    bytes[0] ^= 1;
    fs::write(&state, bytes).unwrap();
    fs::File::options()
        .write(true)
        .open(&state)
        .unwrap()
        .set_modified(modified)
        .unwrap();
    let fallback = agent_intent(&fixture);
    boot_agent(&fixture, &fallback, 0, false);
    fixture.client("destroy", &fallback, 10000, true);
    fixture.assert_clean(fallback.binding);
}

fn agent_intent(fixture: &Fixture) -> CreateIntent {
    let mut intent = fixture.intent();
    intent.resources.memory_mib = NonZeroU32::new(256).unwrap();
    intent.resources.workspace_bytes = NonZeroU64::new(128 * MIB).unwrap();
    intent
}

fn boot_agent(
    fixture: &Fixture,
    intent: &CreateIntent,
    slot: u32,
    restored: bool,
) -> (Uuid, Duration, Duration) {
    let started = Instant::now();
    fixture.client("create", intent, 25_000, true);
    let ready = started.elapsed();
    let (root, _, _) = fixture.paths(intent.binding);
    let client = GuestClient::new(root.join("run/guest.sock"));
    let deadline = Instant::now() + Duration::from_secs(4);
    let mut command = client.execute(Uuid::new_v4(), vec!["/bin/sh".into(), "-c".into(),
            "test -z \"$(/bin/busybox ls -A)\" && /bin/busybox cat /proc/sys/kernel/random/boot_id && echo private > marker".into()], 2000, deadline).unwrap();
    let mut bytes = vec![];
    loop {
        let frame = command.next(deadline).unwrap().expect("missing exit frame");
        match frame {
            Frame::Output {
                channel: Channel::Stdout,
                data,
            } => bytes.extend(data),
            Frame::Exit {
                code: Some(0),
                outcome: Outcome::Exited,
                ..
            } => break,
            other => panic!("unexpected frame {other:?}"),
        }
    }

    let first_tool = started.elapsed();
    fixture.assert_isolated(intent.binding, slot);
    let pid = fs::read_to_string(root.join("firecracker.pid")).unwrap();
    let maps = fs::read_to_string(format!("/proc/{}/maps", pid.trim())).unwrap();
    assert_eq!(maps.contains("base.mem"), restored);
    let id = Uuid::parse_str(std::str::from_utf8(&bytes).unwrap().trim()).unwrap();
    (id, ready, first_tool)
}

#[test]
#[ignore = "requires the privileged KVM fixture and performs 80 sequential launches"]
fn benchmark_jailed_agent_startup() {
    let mut fixture = Fixture::new();
    fixture.install_agent();
    fixture.enable_controllers();
    let mut ids = std::collections::HashSet::new();
    for restore in [false, true] {
        fixture.config.snapshot_restore = restore;
        let started = Instant::now();
        fixture.start();
        eprintln!("restore={restore} helper_start={:?}", started.elapsed());
        let mut readiness = Vec::new();
        let mut tools = Vec::new();
        for _ in 0..40 {
            let intent = agent_intent(&fixture);
            let (id, ready, tool) = boot_agent(&fixture, &intent, 0, restore);
            assert!(ids.insert(id), "guest boot ID was reused");
            readiness.push(ready);
            tools.push(tool);
            fixture.client("destroy", &intent, 10000, true);
            fixture.assert_clean(intent.binding);
        }
        for (name, mut samples) in [("guest_ready", readiness), ("first_tool", tools)] {
            samples.sort_unstable();
            let ms = |percent: usize| {
                samples[(samples.len() * percent).div_ceil(100) - 1].as_secs_f64() * 1000.
            };
            eprintln!(
                "restore={restore} {name} p50_ms={:.1} p95_ms={:.1} p99_ms={:.1}",
                ms(50),
                ms(95),
                ms(99)
            );
        }
        fixture.stop();
    }
}
