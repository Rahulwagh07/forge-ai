use std::{
    env,
    fs::{self, File},
    io::{self, BufReader},
    os::unix::fs::PermissionsExt,
    path::{Path, PathBuf},
    process::{Child, Command, Stdio},
    thread,
    time::{Duration, Instant},
};

use forge_firecracker_protocol::guest::{Channel, Frame, Outcome};
use serde_json::{Value, json};
use sha2::{Digest, Sha256};
use tempfile::TempDir;
use uuid::Uuid;

use super::{probe, request};
use crate::{
    artifacts::{self, CachedGuest, Selection},
    guest::GuestClient,
    release::{MIB, POLL_INTERVAL, remaining},
};

const TIMEOUT: Duration = Duration::from_secs(15);
const SAMPLES: usize = 40;
const TRANSFER_BYTES: usize = MIB as usize;
const MARKER: &str = "startup-marker";

#[test]
#[ignore = "requires real KVM, a pinned Firecracker binary and a verified signed guest cache"]
fn compare_cached_cold_boot_and_golden_restore() -> io::Result<()> {
    let input = |name| env::var(name).map_err(io::Error::other);
    let selection: Selection =
        serde_json::from_reader(File::open(input("FORGE_BENCH_GUEST_SELECTION")?)?)?;
    let image = artifacts::load(&selection)?;
    let firecracker = fs::canonicalize(input("FORGE_BENCH_FIRECRACKER")?)?;
    if hex::encode(hash(&firecracker)?) != input("FORGE_BENCH_FIRECRACKER_SHA256")? {
        return Err(io::Error::other("benchmark Firecracker digest mismatch"));
    }
    let dir = tempfile::Builder::new().prefix("fcb-").tempdir_in("/tmp")?;
    let state = dir.path().join("vm.state");
    let memory = dir.path().join("vm.mem");
    let golden = Vm::start(dir.path(), &firecracker, Instant::now() + TIMEOUT)?;
    golden.cold(&image)?;
    golden.ready()?;
    // Early snapshots on WSL KVM answered vsock probes but stalled the first
    // command. Cross the first guest uptime second once, before capture.
    let preparation = Instant::now();
    wait_for_snapshot(&golden)?;
    println!(
        "template_wait_ms={:.1}",
        preparation.elapsed().as_secs_f64() * 1000.0
    );
    golden.api("PATCH", "/vm", json!({"state": "Paused"}))?;
    golden.api(
        "PUT",
        "/snapshot/create",
        json!({
            "snapshot_type": "Full", "snapshot_path": state, "mem_file_path": memory,
        }),
    )?;
    drop(golden);
    for path in [&state, &memory] {
        fs::set_permissions(path, fs::Permissions::from_mode(0o400))?;
    }
    let state_digest = hash(&state)?;
    let memory_digest = hash(&memory)?;
    let payload = vec![b'F'; TRANSFER_BYTES];
    let mut cold = Vec::with_capacity(SAMPLES);
    let mut restored = Vec::with_capacity(SAMPLES);
    for round in 0..SAMPLES {
        // Alternate launch order to reduce bias from host load and page cache.
        for restore in [round % 2 != 0, round % 2 == 0] {
            let attempt = Uuid::new_v4();
            let started = Instant::now();
            let vm = Vm::start(dir.path(), &firecracker, started + TIMEOUT)?;
            if restore {
                vm.api(
                    "PUT",
                    "/snapshot/load",
                    json!({
                        "snapshot_path": state,
                        "mem_backend": {"backend_type": "File", "backend_path": memory},
                        "resume_vm": true,
                        "vsock_override": {"uds_path": vm.guest},
                    }),
                )?;
            } else {
                vm.cold(&image)?;
            }
            vm.ready()?;
            let ready = started.elapsed();
            let client = GuestClient::new(vm.guest.clone());
            let output = run_first_tool(&client, attempt, vm.deadline)?;
            let first_tool = started.elapsed();
            if output != attempt.to_string().as_bytes() {
                return Err(io::Error::other("unexpected attempt marker"));
            }
            let transfer = Instant::now();
            client.upload("fixture".into(), &payload, vm.deadline)?;
            let upload = transfer.elapsed();
            if client.download(MARKER.into(), vm.deadline)? != output {
                return Err(io::Error::other("attempt workspace marker changed"));
            }
            if restore { &mut restored } else { &mut cold }.push([
                ready,
                first_tool,
                upload,
                first_tool - ready,
            ]);
        }
    }
    if hash(&state)? != state_digest || hash(&memory)? != memory_digest {
        return Err(io::Error::other("golden snapshot changed during restore"));
    }
    println!(
        "samples={SAMPLES} release={} transfer_bytes={TRANSFER_BYTES}",
        hex::encode(selection.manifest_sha256)
    );
    report("cold", &cold);
    report("restore", &restored);
    Ok(())
}

fn wait_for_snapshot(vm: &Vm) -> io::Result<()> {
    let client = GuestClient::new(vm.guest.clone());
    let mut command = client.execute(
        Uuid::new_v4(),
        vec![
            "/bin/sh".into(),
            "-c".into(),
            r#"while read -r uptime idle < /proc/uptime; do
                 case "$uptime" in
                   0.*) /bin/busybox sleep 0.05 || exit 1 ;;
                   [1-9]*) exit 0 ;;
                   *) exit 1 ;;
                 esac
               done
               exit 1"#
                .into(),
        ],
        2000,
        vm.deadline,
    )?;
    match command.next(vm.deadline)? {
        Some(Frame::Exit {
            code: Some(0),
            outcome: Outcome::Exited,
            truncated: false,
            ..
        }) => Ok(()),
        _ => Err(io::Error::other("guest did not reach snapshot uptime")),
    }
}

fn run_first_tool(client: &GuestClient, attempt: Uuid, deadline: Instant) -> io::Result<Vec<u8>> {
    let mut stream = client.execute(
        attempt,
        vec![
            "/bin/sh".into(),
            "-c".into(),
            r#"entries=$(/bin/busybox ls -A) && test -z "$entries" &&
               interfaces=$(/bin/busybox awk 'NR > 2 { print $1 }' /proc/net/dev) &&
               test "$interfaces" = lo: &&
               printf '%s' "$1" > startup-marker && /bin/busybox cat startup-marker"#
                .into(),
            "forge-bench".into(),
            attempt.to_string(),
        ],
        2000,
        deadline,
    )?;
    let mut output = Vec::new();
    while let Some(frame) = stream.next(deadline)? {
        match frame {
            Frame::Output {
                channel: Channel::Stdout,
                data,
            } => output.extend(data),
            Frame::Exit {
                code: Some(0),
                outcome: Outcome::Exited,
                truncated: false,
                ..
            } => return Ok(output),
            frame => {
                return Err(io::Error::other(format!(
                    "unexpected startup tool frame: {frame:?}"
                )));
            }
        }
    }
    Err(io::Error::other("startup tool disconnected"))
}

struct Vm {
    child: Child,
    api: PathBuf,
    guest: PathBuf,
    deadline: Instant,
    _dir: TempDir,
}

impl Vm {
    fn start(parent: &Path, firecracker: &Path, deadline: Instant) -> io::Result<Self> {
        let dir = tempfile::tempdir_in(parent)?;
        let api = dir.path().join("api");
        let guest = dir.path().join("vsock");
        let child = Command::new(firecracker)
            .arg("--api-sock")
            .arg(&api)
            .stdin(Stdio::null())
            .stdout(Stdio::null())
            .spawn()?;
        let mut vm = Self {
            child,
            api,
            guest,
            deadline,
            _dir: dir,
        };
        while !vm.api.try_exists()? {
            if let Some(status) = vm.child.try_wait()? {
                return Err(io::Error::other(format!("Firecracker exited: {status}")));
            }
            thread::sleep(remaining(deadline)?.min(POLL_INTERVAL));
        }
        Ok(vm)
    }

    fn api(&self, method: &str, route: &str, body: Value) -> io::Result<()> {
        request(&self.api, method, route, &body, self.deadline)
    }

    fn cold(&self, image: &CachedGuest) -> io::Result<()> {
        self.api(
            "PUT",
            "/machine-config",
            json!({"vcpu_count": 1, "mem_size_mib": 256}),
        )?;
        self.api("PUT", "/boot-source", json!({
            "kernel_image_path": image.kernel.source,
            "boot_args": "reboot=k panic=1 pci=off quiet root=/dev/vda ro init=/forge-agent 8250.nr_uarts=0",
        }))?;
        self.api(
            "PUT",
            "/drives/rootfs",
            json!({
                "drive_id": "rootfs", "path_on_host": image.rootfs.source,
                "is_root_device": true, "is_read_only": true,
            }),
        )?;
        self.api(
            "PUT",
            "/vsock",
            json!({"guest_cid": 3, "uds_path": self.guest}),
        )?;
        self.api("PUT", "/actions", json!({"action_type": "InstanceStart"}))
    }

    fn ready(&self) -> io::Result<()> {
        loop {
            match probe(&self.guest, self.deadline) {
                Ok(()) => return Ok(()),
                Err(error) if error.kind() == io::ErrorKind::InvalidData => return Err(error),
                Err(_) => thread::sleep(remaining(self.deadline)?.min(POLL_INTERVAL)),
            }
        }
    }
}

impl Drop for Vm {
    fn drop(&mut self) {
        let _ = self.child.kill();
        let _ = self.child.wait();
    }
}

fn hash(path: &Path) -> io::Result<[u8; 32]> {
    let mut sha = Sha256::new();
    io::copy(&mut BufReader::new(File::open(path)?), &mut sha)?;
    Ok(sha.finalize().into())
}

fn report(name: &str, measurements: &[[Duration; 4]]) {
    for (index, metric) in [
        "guest_ready",
        "first_tool",
        "fixture_upload",
        "tool_after_ready",
    ]
    .into_iter()
    .enumerate()
    {
        let mut values: Vec<_> = measurements.iter().map(|sample| sample[index]).collect();
        values.sort_unstable();
        let p50 = values[(values.len() * 50).div_ceil(100) - 1].as_secs_f64() * 1000.0;
        let p95 = values[(values.len() * 95).div_ceil(100) - 1].as_secs_f64() * 1000.0;
        let p99 = values[(values.len() * 99).div_ceil(100) - 1].as_secs_f64() * 1000.0;
        println!("{name} {metric} p50_ms={p50:.1} p95_ms={p95:.1} p99_ms={p99:.1}");
    }
}
