use std::{
    env,
    fs::Permissions,
    num::{NonZeroU16, NonZeroU32, NonZeroU64},
    sync::Arc,
    time::Duration,
};

use ed25519_dalek::SigningKey;
use forge_firecracker_protocol::{
    control::{AttemptAction, AttemptOperation, AttemptRequest, Resources, RunnerBoot},
    lifecycle::State,
};
use tempfile::{Builder, TempDir};
use uuid::Uuid;

use super::*;
use crate::{Runner, RunnerConfig};

struct ObservedHost {
    host: KvmProofHost,
    error: Mutex<Option<String>>,
}

impl Host for Arc<ObservedHost> {
    fn create(&self, intent: &CreateIntent, deadline: Instant) -> io::Result<()> {
        let result = self.host.create(intent, deadline);
        *self.error.lock().unwrap() = result.as_ref().err().map(ToString::to_string);
        result
    }

    fn destroy(&self, binding: AttemptBinding, deadline: Instant) -> io::Result<()> {
        self.host.destroy(binding, deadline)
    }
}

struct Fixture {
    _directory: TempDir,
    journal: PathBuf,
    host: Arc<ObservedHost>,
    attempts: Vec<AttemptBinding>,
}

impl Fixture {
    fn new(artifacts: BootArtifacts) -> Self {
        let directory = Builder::new()
            .prefix("fc-")
            .permissions(Permissions::from_mode(0o700))
            .tempdir_in("/tmp")
            .unwrap();
        let journal = directory.path().join("j");
        let host_dir = directory.path().join("v");
        for dir in [&journal, &host_dir] {
            fs::DirBuilder::new().mode(0o700).create(dir).unwrap();
        }
        let host = KvmProofHost::open(&host_dir, artifacts).unwrap();
        let host = Arc::new(ObservedHost {
            host,
            error: Mutex::new(None),
        });
        Self {
            _directory: directory,
            journal,
            host,
            attempts: Vec::new(),
        }
    }

    fn runner(&self, boot: RunnerBoot, host: Arc<ObservedHost>) -> Runner {
        Runner::open(
            &self.journal,
            RunnerConfig {
                boot,
                worker_key: SigningKey::from_bytes(&[7; 32]).verifying_key(),
                drain_key: None,
                release_sha256: host.host.artifacts.release_digest(),
                capacity: resources(),
            },
            host,
        )
        .unwrap()
    }

    fn request(&mut self, host: RunnerBoot) -> AttemptRequest {
        let binding = AttemptBinding {
            host,
            attempt_id: Uuid::new_v4(),
            reservation_id: Uuid::new_v4(),
            generation: NonZeroU32::new(1).unwrap(),
        };
        self.attempts.push(binding);
        AttemptRequest {
            binding,
            operation_id: Uuid::new_v4(),
            action: AttemptAction::Create {
                release_sha256: self.host.host.artifacts.release_digest(),
                resources: resources(),
            },
        }
    }

    fn assert_clean(&self, binding: AttemptBinding) {
        let (dir, scope) = self.host.host.attempt(binding).unwrap();
        assert!(!dir.exists(), "attempt files remain: {}", dir.display());
        assert!(
            scope.cgroup(deadline()).unwrap().is_none(),
            "VMM scope remains"
        );
    }
}

impl Drop for Fixture {
    fn drop(&mut self) {
        for binding in self.attempts.iter().copied() {
            if let Err(error) = self.host.destroy(binding, deadline()) {
                eprintln!("fixture could not clean up {binding:?}: {error}");
            }
        }
    }
}

fn artifacts() -> BootArtifacts {
    fn artifact(name: &str) -> Artifact {
        let source = env::var_os(format!("FORGE_KVM_{name}")).expect("missing proof artifact");
        let digest = env::var(format!("FORGE_KVM_{name}_SHA256")).expect("missing proof digest");
        Artifact {
            source: PathBuf::from(source),
            sha256: hex::decode(digest).unwrap().try_into().unwrap(),
        }
    }
    BootArtifacts {
        firecracker: artifact("FIRECRACKER"),
        kernel: artifact("KERNEL"),
        rootfs: artifact("ROOTFS"),
    }
}

fn resources() -> Resources {
    Resources {
        vcpus: NonZeroU16::new(1).unwrap(),
        memory_mib: NonZeroU32::new(128).unwrap(),
        workspace_bytes: NonZeroU64::new(16 * MIB).unwrap(),
    }
}

fn boot() -> RunnerBoot {
    RunnerBoot {
        runner_id: Uuid::new_v4(),
        boot_id: Uuid::new_v4(),
    }
}

fn deadline() -> Instant {
    Instant::now() + Duration::from_secs(15)
}

#[test]
#[ignore = "requires real KVM, a delegated systemd user scope, and verified boot artifacts"]
fn boots_guest_and_removes_vmm_scope_and_files_on_each_destroy() {
    let mut fixture = Fixture::new(artifacts());
    let boot = boot();
    let runner = fixture.runner(boot, fixture.host.clone());
    for _ in 0..3 {
        let request = fixture.request(boot);
        let start = Instant::now();
        let status = runner
            .handle(request.clone(), AttemptOperation::Create, deadline())
            .unwrap_or_else(|failure| {
                panic!("{failure}: {:?}", fixture.host.error.lock().unwrap())
            });
        assert_eq!(status.state, State::Booting);
        eprintln!(
            "verified guest readiness in {} ms",
            start.elapsed().as_millis()
        );
        assert_eq!(
            runner
                .handle(request.clone(), AttemptOperation::Create, deadline())
                .unwrap(),
            status
        );
        let destroy = AttemptRequest {
            action: AttemptAction::Destroy,
            operation_id: Uuid::new_v4(),
            ..request
        };
        for _ in 0..2 {
            let ended = runner
                .handle(destroy.clone(), AttemptOperation::Destroy, deadline())
                .unwrap();
            assert_eq!(ended.state, State::Ended);
            assert!(!ended.recovery_required);
        }
        fixture.assert_clean(destroy.binding);
    }
}

#[test]
#[ignore = "requires real KVM, a delegated systemd user scope, and verified boot artifacts"]
fn verifies_artifacts_and_rolls_back_after_vmm_start_fails() {
    let mut altered = artifacts();
    altered.kernel.sha256[0] ^= 1;
    let mut fixture = Fixture::new(altered);
    let boot = boot();
    let runner = fixture.runner(boot, fixture.host.clone());
    let request = fixture.request(boot);
    let binding = request.binding;
    assert!(
        runner
            .handle(request, AttemptOperation::Create, deadline())
            .is_err()
    );
    assert_eq!(
        fixture.host.error.lock().unwrap().as_deref(),
        Some("boot artifact digest mismatch")
    );
    fixture.assert_clean(binding);

    let invalid = Builder::new().tempfile_in("/tmp").unwrap();
    let bytes = b"invalid guest kernel";
    fs::write(invalid.path(), bytes).unwrap();
    let mut bad_kernel = artifacts();
    bad_kernel.kernel = Artifact {
        source: invalid.path().to_owned(),
        sha256: Sha256::digest(bytes).into(),
    };
    let mut fixture = Fixture::new(bad_kernel);
    let runner = fixture.runner(boot, fixture.host.clone());
    let request = fixture.request(boot);
    let binding = request.binding;
    assert!(
        runner
            .handle(request, AttemptOperation::Create, deadline())
            .is_err()
    );
    let error = fixture.host.error.lock().unwrap().clone().unwrap();
    assert!(error.contains("rejected /actions"), "{error}");
    fixture.assert_clean(binding);
}

#[test]
#[ignore = "requires real KVM, a delegated systemd user scope, and verified boot artifacts"]
fn restart_recovers_an_old_boot_without_its_child_handle() {
    let mut fixture = Fixture::new(artifacts());
    let boot = boot();
    let request = fixture.request(boot);
    {
        let runner = fixture.runner(boot, fixture.host.clone());
        runner
            .handle(request.clone(), AttemptOperation::Create, deadline())
            .unwrap_or_else(|failure| {
                panic!("{failure}: {:?}", fixture.host.error.lock().unwrap())
            });
    }
    let (dir, scope) = fixture.host.host.attempt(request.binding).unwrap();
    assert!(dir.join(VSOCK_SOCKET).exists());
    assert!(scope.cgroup(deadline()).unwrap().is_some());
    let mut other = Fixture::new(artifacts());
    let other_boot = RunnerBoot {
        runner_id: Uuid::new_v4(),
        boot_id: Uuid::new_v4(),
    };
    let other_runner = other.runner(other_boot, other.host.clone());
    let other_request = other.request(other_boot);
    let other_binding = other_request.binding;
    other_runner
        .handle(other_request, AttemptOperation::Create, deadline())
        .unwrap_or_else(|failure| panic!("{failure}: {:?}", other.host.error.lock().unwrap()));
    let host = Arc::new(ObservedHost {
        host: KvmProofHost::open(&fixture.host.host.root, artifacts()).unwrap(),
        error: Mutex::new(None),
    });
    let next_boot = RunnerBoot {
        boot_id: Uuid::new_v4(),
        ..boot
    };
    let runner = fixture.runner(next_boot, host);
    runner.recover(deadline()).unwrap();
    fixture.assert_clean(request.binding);
    let (other_dir, _) = other.host.host.attempt(other_binding).unwrap();
    wire::probe(&other_dir.join(VSOCK_SOCKET), deadline()).unwrap();
    // Reap the old launcher held by the test process.
    fixture.host.destroy(request.binding, deadline()).unwrap();
}
