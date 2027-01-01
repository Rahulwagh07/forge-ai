mod template;

use std::{
    collections::{BTreeMap, BTreeSet},
    fs::{self, OpenOptions},
    io,
    os::{
        fd::OwnedFd,
        unix::fs::{DirBuilderExt, FileTypeExt, MetadataExt, PermissionsExt},
    },
    path::{Path, PathBuf},
    process::{Child, Command, Stdio},
    sync::{Mutex, MutexGuard},
    time::{Duration, Instant},
};

use forge_firecracker_protocol::control::{AttemptBinding, RunnerBoot};
use nix::{
    mount::umount,
    sys::statfs::{CGROUP2_SUPER_MAGIC, statfs},
    unistd::geteuid,
};
use rustix::{
    event::{PollFd, PollFlags, Timespec, poll},
    process::{Pid, PidfdFlags, pidfd_open},
};
use serde::{Deserialize, Serialize};
use serde_json::json;
use sha2::{Digest, Sha256};

use crate::{
    CreateIntent, firecracker_wire as wire,
    journal::Journal,
    release::{MIB, pause},
};

use super::{
    Artifact,
    cgroup::{self, Limits},
    deadline::Deadline,
};

const API_SOCKET: &str = "run/api.sock";
const VSOCK_SOCKET: &str = "run/guest.sock";
const MAX_VCPUS: u16 = 2;
const MAX_MEM_MIB: u32 = 512;

#[derive(Deserialize, Serialize)]
#[serde(deny_unknown_fields)]
pub struct HelperConfig {
    pub boot: RunnerBoot,
    pub runner_uid: u32,
    pub socket: PathBuf,
    pub state_dir: PathBuf,
    pub cgroup_parent: PathBuf,
    pub sandbox_uid_start: u32,
    pub slots: u16,
    #[serde(default)]
    pub guest_image: GuestImage,
    pub release: Release,
    #[serde(default)]
    pub snapshot_restore: bool,
    #[serde(default)]
    pub guest_cache: Option<crate::artifacts::Selection>,
}

impl HelperConfig {
    pub fn release_digest(&self) -> [u8; 32] {
        match &self.guest_cache {
            Some(cache) => self.release.cached_digest(cache.manifest_sha256),
            None => self.release.digest(),
        }
    }
}

#[derive(Clone, Copy, Default, Deserialize, Serialize)]
#[serde(rename_all = "snake_case")]
pub enum GuestImage {
    #[default]
    Agent,
    BootProbe,
}

impl GuestImage {
    fn boot_args(self) -> &'static str {
        match self {
            Self::Agent => {
                "reboot=k panic=1 pci=off quiet root=/dev/vda ro init=/forge-agent 8250.nr_uarts=0"
            }
            Self::BootProbe => {
                "reboot=k panic=1 pci=off quiet root=/dev/vda ro init=/boot-probe 8250.nr_uarts=0"
            }
        }
    }
}

#[derive(Deserialize, Serialize)]
#[serde(deny_unknown_fields)]
pub struct Release {
    pub jailer: Artifact,
    pub firecracker: Artifact,
    pub kernel: Artifact,
    pub rootfs: Artifact,
}

impl Release {
    pub fn cached_digest(&self, manifest_sha256: [u8; 32]) -> [u8; 32] {
        Sha256::new()
            .chain_update(b"forge-jailer-cached-release-v1\0")
            .chain_update(self.digest())
            .chain_update(manifest_sha256)
            .finalize()
            .into()
    }

    pub fn digest(&self) -> [u8; 32] {
        let mut hash = Sha256::new();
        hash.update(b"forge-jailer-release-v1\0");
        for asset in [&self.jailer, &self.firecracker, &self.kernel, &self.rootfs] {
            hash.update(asset.sha256);
        }
        hash.finalize().into()
    }
}

#[derive(Clone, Deserialize, Eq, PartialEq, Serialize)]
struct Allocation {
    binding: AttemptBinding,
    slot: u16,
    #[serde(default)]
    template: bool,
}

struct Paths {
    id: String,
    cgroup: PathBuf,
    guard_cgroup: PathBuf,
    jail: PathBuf,
    netns: PathBuf,
    guard_ready: PathBuf,
}

pub(super) struct Helper {
    pub config: HelperConfig,
    journal: Journal<BTreeMap<String, Allocation>>,
    recovered: Mutex<BTreeSet<String>>,
    changing: Mutex<BTreeSet<String>>,
    io_device: String,
    executable: PathBuf,
    jailer: PathBuf,
    firecracker: PathBuf,
    template: Option<template::Template>,
}

impl Helper {
    pub fn renew(&self, grant: crate::LeaseRenewal, deadline: Deadline) -> io::Result<()> {
        let paths = self.paths(grant.binding)?;
        let _change = self.begin(&paths.id)?;
        if grant.binding.host != self.config.boot
            || lock(&self.recovered)?.contains(&paths.id)
            || !self.journal.read(|records| {
                records
                    .get(&paths.id)
                    .is_some_and(|entry| entry.binding == grant.binding)
            })?
        {
            return Err(io::ErrorKind::PermissionDenied.into());
        }
        super::deadline::renew_guard(
            &super::deadline::guard_socket(&paths.guard_ready),
            grant,
            deadline,
        )
    }
    pub fn connect_guest(
        &self,
        binding: AttemptBinding,
        deadline: Deadline,
    ) -> io::Result<std::os::unix::net::UnixStream> {
        let paths = self.paths(binding)?;
        let _change = self.begin(&paths.id)?;
        if binding.host != self.config.boot
            || !matches!(self.config.guest_image, GuestImage::Agent)
            || lock(&self.recovered)?.contains(&paths.id)
            || !self.journal.read(|records| {
                records
                    .get(&paths.id)
                    .is_some_and(|entry| entry.binding == binding)
            })?
        {
            return Err(io::ErrorKind::PermissionDenied.into());
        }
        wire::connect_guest(
            &paths.jail.join("root").join(VSOCK_SOCKET),
            deadline.local()?,
        )
    }

    pub fn open(mut config: HelperConfig, executable: PathBuf) -> io::Result<Self> {
        if !geteuid().is_root()
            || config.runner_uid == 0
            || !(1..=128).contains(&config.slots)
            || config.sandbox_uid_start < 1000
            || config.sandbox_uid_start > 65_533 - u32::from(config.slots)
            || (config.sandbox_uid_start..config.sandbox_uid_start + u32::from(config.slots))
                .contains(&config.runner_uid)
        {
            return Err(io::Error::new(
                io::ErrorKind::PermissionDenied,
                "invalid helper identity or allocation range",
            ));
        }
        trusted(&config.state_dir)?;
        trusted(&config.cgroup_parent)?;
        trusted(&executable)?;
        trusted(
            config
                .socket
                .parent()
                .ok_or_else(|| io::Error::other("socket has no trusted parent"))?,
        )?;
        if let Some(selection) = &config.guest_cache {
            trusted(&selection.directory)?;
            let cached = crate::artifacts::load(selection)?;
            if cached.kernel.sha256 != config.release.kernel.sha256
                || cached.rootfs.sha256 != config.release.rootfs.sha256
                || cached.kernel.source.metadata()?.dev() != config.state_dir.metadata()?.dev()
                || cached.rootfs.source.metadata()?.dev() != config.state_dir.metadata()?.dev()
            {
                return Err(io::Error::other(
                    "verified guest does not match the selected release or jail volume",
                ));
            }
            // Older caches installed under umask 077 may contain owner-only images.
            // Only the verified files gain read access, inside the private cache.
            for image in [&cached.kernel, &cached.rootfs] {
                if image.source.metadata()?.permissions().mode() & 0o777 != 0o444 {
                    fs::set_permissions(&image.source, fs::Permissions::from_mode(0o444))?;
                }
            }
            config.release.kernel = cached.kernel;
            config.release.rootfs = cached.rootfs;
        } else if matches!(config.guest_image, GuestImage::Agent) {
            return Err(io::Error::other(
                "agent images require a signed guest cache selection",
            ));
        }
        for image in [
            &config.release.jailer,
            &config.release.firecracker,
            &config.release.kernel,
            &config.release.rootfs,
        ] {
            trusted(&image.source)?;
        }
        if config.state_dir.metadata()?.permissions().mode() & 0o077 != 0
            || config.cgroup_parent == Path::new("/sys/fs/cgroup")
            || !config.cgroup_parent.starts_with("/sys/fs/cgroup")
            || statfs(&config.cgroup_parent)?.filesystem_type() != CGROUP2_SUPER_MAGIC
            || config.state_dir.as_os_str().as_encoded_bytes().len()
                + "/j/firecracker//root/run/guest.sock".len()
                + 32
                >= 108
        {
            return Err(io::Error::other(
                "invalid production jail or cgroup directory",
            ));
        }
        cgroup::verify_parent(&config.cgroup_parent)?;
        let device = config.state_dir.metadata()?.dev();
        let io_device = cgroup::io_device(Path::new("/sys/dev/block"), device)?;
        let journal = Journal::open(&config.state_dir, BTreeMap::<String, Allocation>::new())?;
        for name in ["j", "j/firecracker", "n"] {
            let path = config.state_dir.join(name);
            match mkdir(&path, 0o700) {
                Err(error) if error.kind() == io::ErrorKind::AlreadyExists => trusted(&path)?,
                result => result?,
            }
        }
        let recovered = journal.read(|records| records.keys().cloned().collect::<BTreeSet<_>>())?;
        for parent in [
            config.cgroup_parent.clone(),
            config.state_dir.join("j/firecracker"),
            config.state_dir.join("n"),
        ] {
            for entry in fs::read_dir(&parent)? {
                let entry = entry?;
                // Kernel controller files live alongside cgroup children.
                if parent == config.cgroup_parent && !entry.file_type()?.is_dir() {
                    continue;
                }
                let name = entry.file_name();
                let name = name.to_str().unwrap_or_default();
                let id = if parent == config.cgroup_parent {
                    name.strip_prefix("w-").unwrap_or(name)
                } else {
                    name
                };
                if !recovered.contains(id) {
                    return Err(io::Error::other(
                        "unowned host resources require operator reconciliation",
                    ));
                }
            }
        }
        let jailer = config.state_dir.join("jailer");
        let firecracker = config.state_dir.join("firecracker");
        // Reinstall verified launchers atomically. Existing VMM executables are
        // private jail copies and remain identifiable across a helper restart.
        for (artifact, destination) in [
            (&config.release.jailer, &jailer),
            (&config.release.firecracker, &firecracker),
        ] {
            let temporary = destination.with_extension("new");
            remove_file(&temporary)?;
            artifact.stage(
                &temporary,
                32 * MIB,
                0o500,
                Instant::now() + std::time::Duration::from_secs(30),
            )?;
            fs::rename(temporary, destination)?;
        }
        let mut helper = Self {
            config,
            journal,
            recovered: Mutex::new(recovered),
            changing: Mutex::new(BTreeSet::new()),
            io_device,
            executable,
            jailer,
            firecracker,
            template: None,
        };
        helper.prepare_template()?;
        Ok(helper)
    }

    fn paths(&self, binding: AttemptBinding) -> io::Result<Paths> {
        let id = hex::encode(&Sha256::digest(serde_json::to_vec(&binding)?)[..16]);
        Ok(Paths {
            cgroup: self.config.cgroup_parent.join(&id),
            guard_cgroup: self.config.cgroup_parent.join(format!("w-{id}")),
            jail: self.config.state_dir.join("j/firecracker").join(&id),
            netns: self.config.state_dir.join("n").join(&id),
            guard_ready: self.config.state_dir.join(format!("guard-{id}")),
            id,
        })
    }

    pub fn create(&self, intent: CreateIntent, deadline: Deadline) -> io::Result<()> {
        if intent.binding.host != self.config.boot
            || intent.release_sha256 != self.config.release_digest()
            || intent.binding.attempt_id.is_nil()
            || intent.binding.reservation_id.is_nil()
            || intent.resources.vcpus.get() > MAX_VCPUS
            || !(128..=MAX_MEM_MIB).contains(&intent.resources.memory_mib.get())
        {
            return Err(io::Error::new(
                io::ErrorKind::PermissionDenied,
                "binding, release, or profile is not admitted",
            ));
        }
        let paths = self.paths(intent.binding)?;
        let _change = self.begin(&paths.id)?;
        if !lock(&self.recovered)?.is_empty() {
            return Err(io::Error::other("previous host allocations need recovery"));
        }
        let allocation = self.journal.update(|records| -> io::Result<Allocation> {
            if records.contains_key(&paths.id)
                || paths.jail.try_exists()?
                || paths.cgroup.try_exists()?
                || paths.guard_cgroup.try_exists()?
                || paths.netns.try_exists()?
                || paths.guard_ready.try_exists()?
                || super::deadline::guard_socket(&paths.guard_ready).try_exists()?
            {
                return Err(io::Error::new(
                    io::ErrorKind::AlreadyExists,
                    "jail identity is already allocated",
                ));
            }
            let slot = (0..self.config.slots)
                .find(|slot| !records.values().any(|entry| entry.slot == *slot))
                .ok_or_else(|| io::Error::other("all jail identities are in use"))?;
            let allocation = Allocation {
                binding: intent.binding,
                slot,
                template: false,
            };
            records.insert(paths.id.clone(), allocation.clone());
            Ok(allocation)
        })?;
        if let Some(template) = &self.template
            && template.supports(intent.resources)
        {
            match self.boot(&intent, &allocation, &paths, deadline, Some(template)) {
                Ok(()) => return Ok(()),
                Err(error) => {
                    template.disable();
                    eprintln!("snapshot restore failed, resetting jail before cold boot: {error}");
                    // Keep the journal entry, slot and change lock through both launches.
                    self.remove_resources(&paths, deadline)?;
                }
            }
        }
        self.boot(&intent, &allocation, &paths, deadline, None)
    }

    fn boot(
        &self,
        intent: &CreateIntent,
        allocation: &Allocation,
        paths: &Paths,
        deadline: Deadline,
        restore: Option<&template::Template>,
    ) -> io::Result<()> {
        let started = Instant::now();
        let limits = Limits::new(paths.cgroup.clone(), intent.resources, &self.io_device);
        limits.prepare()?;
        let root = paths.jail.join("root");
        for dir in [&paths.jail, &root, &root.join("images")] {
            mkdir(dir, 0o755)?;
        }
        for (name, artifact, limit) in [
            ("images/vmlinux", &self.config.release.kernel, 64 * MIB),
            ("images/rootfs.ext4", &self.config.release.rootfs, 512 * MIB),
        ] {
            let destination = root.join(name);
            deadline.local()?;
            if self.config.guest_cache.is_some() {
                // The verified cache and the jail share a block device. Both
                // image paths stay root-owned and the guest drive is read-only.
                fs::hard_link(&artifact.source, destination)?;
            } else {
                artifact.stage(&destination, limit, 0o444, deadline.local()?)?;
            }
        }
        if let Some(template) = restore {
            template.stage(&root)?;
        }
        let filesystem_ready = Instant::now();
        OpenOptions::new()
            .write(true)
            .create_new(true)
            .open(&paths.netns)?;
        let mut netns_arg = std::ffi::OsString::from("--net=");
        netns_arg.push(&paths.netns);
        run(
            Command::new("/usr/bin/unshare").args([
                netns_arg.as_os_str(),
                "--".as_ref(),
                "/usr/bin/true".as_ref(),
            ]),
            deadline,
        )?;
        let network_ready = Instant::now();

        fs::create_dir(&paths.guard_cgroup)?;
        fs::write(paths.guard_cgroup.join("pids.max"), "2")?;
        let mut watchdog = detached(&self.executable)
            .arg("guard")
            .arg(&paths.guard_cgroup)
            .arg(&paths.cgroup)
            .arg(&paths.guard_ready)
            .arg(deadline.expires_ns().to_string())
            .spawn()?;
        while !paths.guard_ready.try_exists()? {
            if let Some(status) = watchdog.try_wait()? {
                return Err(io::Error::other(format!(
                    "watchdog failed to start: {status}"
                )));
            }
            pause(deadline.local()?)?;
        }
        // Reap the independent watchdog if the helper stays alive. Its process
        // also remains effective if the helper exits.
        std::thread::spawn(move || {
            let _ = watchdog.wait();
        });

        let uid = self.config.sandbox_uid_start + u32::from(allocation.slot);
        let relative_cgroup = paths
            .cgroup
            .strip_prefix("/sys/fs/cgroup")
            .map_err(io::Error::other)?;
        let mut launcher = detached(&self.executable)
            .arg("launch")
            .arg(&paths.cgroup)
            .arg(&self.jailer)
            .arg("--id")
            .arg(&paths.id)
            .arg("--exec-file")
            .arg(&self.firecracker)
            .args([
                "--uid",
                &uid.to_string(),
                "--gid",
                &uid.to_string(),
                "--cgroup-version",
                "2",
            ])
            .arg("--parent-cgroup")
            .arg(relative_cgroup)
            .arg("--chroot-base-dir")
            .arg(self.config.state_dir.join("j"))
            .arg("--netns")
            .arg(&paths.netns)
            .args([
                "--new-pid-ns",
                "--resource-limit",
                "no-file=128",
                "--resource-limit",
                if allocation.template {
                    "fsize=268435456"
                } else {
                    "fsize=1048576"
                },
                "--",
                "--api-sock",
                "/run/api.sock",
            ])
            .spawn()?;
        wait_command(&mut launcher, deadline)?;

        let api = root.join(API_SOCKET);
        let pid_file = root.join("firecracker.pid");
        while !api.try_exists()? || !pid_file.try_exists()? {
            pause(deadline.local()?)?;
        }
        if !api.symlink_metadata()?.file_type().is_socket() {
            return Err(io::Error::other("invalid VMM API socket"));
        }
        let pid = fs::read_to_string(pid_file)?
            .trim()
            .parse::<i32>()
            .map_err(io::Error::other)?;
        let process = verify_vmm(pid, uid, &root, &paths.netns, &limits)?;
        wait_filtered_api(pid, &process, deadline)?;
        let ready_deadline = if restore.is_some() {
            let limit = deadline
                .local()?
                .min(Instant::now() + Duration::from_secs(2));
            template::load(&api, &root, limit)?;
            limit
        } else {
            self.cold_boot(&api, intent, allocation.slot, deadline)?;
            deadline.local()?
        };
        let guest_started = Instant::now();
        loop {
            ensure_live(&process)?;
            match wire::probe(&root.join(VSOCK_SOCKET), ready_deadline) {
                Ok(()) => {
                    deadline.local()?;
                    verify_seccomp(pid)?;
                    eprintln!(
                        "{}",
                        json!({
                            "event": "firecracker_boot",
                            "restored": restore.is_some(),
                            "template": allocation.template,
                            "filesystem_ms": (filesystem_ready - started).as_secs_f64() * 1000.0,
                            "network_ms": (network_ready - filesystem_ready).as_secs_f64() * 1000.0,
                            "vmm_ms": (guest_started - network_ready).as_secs_f64() * 1000.0,
                            "guest_ready_ms": guest_started.elapsed().as_secs_f64() * 1000.0,
                        })
                    );
                    return Ok(());
                }
                Err(error) if error.kind() == io::ErrorKind::InvalidData => return Err(error),
                Err(_) => pause(ready_deadline)?,
            }
        }
    }

    fn cold_boot(
        &self,
        api: &Path,
        intent: &CreateIntent,
        slot: u16,
        deadline: Deadline,
    ) -> io::Result<()> {
        wire::put(
            api,
            "/machine-config",
            &json!({
                "vcpu_count": intent.resources.vcpus.get(), "mem_size_mib": intent.resources.memory_mib.get()
            }),
            deadline.local()?,
        )?;
        wire::put(
            api,
            "/boot-source",
            &json!({
                "kernel_image_path": "/images/vmlinux",
                "boot_args": self.config.guest_image.boot_args()
            }),
            deadline.local()?,
        )?;
        wire::put(
            api,
            "/drives/rootfs",
            &json!({
                "drive_id": "rootfs", "path_on_host": "/images/rootfs.ext4", "is_root_device": true, "is_read_only": true
            }),
            deadline.local()?,
        )?;
        wire::put(
            api,
            "/vsock",
            &json!({
                "guest_cid": 3 + u32::from(slot), "uds_path": "/run/guest.sock"
            }),
            deadline.local()?,
        )?;
        // Firecracker installs the VMM filter when transitioning out of the
        // preboot API loop. Verify all threads before reporting guest readiness.
        wire::put(
            api,
            "/actions",
            &json!({ "action_type": "InstanceStart" }),
            deadline.local()?,
        )
    }

    pub fn destroy(&self, binding: AttemptBinding, deadline: Deadline) -> io::Result<()> {
        if binding.host.runner_id != self.config.boot.runner_id {
            return Err(io::Error::new(
                io::ErrorKind::PermissionDenied,
                "wrong runner",
            ));
        }
        let paths = self.paths(binding)?;
        let _change = self.begin(&paths.id)?;
        let recorded = self
            .journal
            .read(|records| records.get(&paths.id).cloned())?;
        if recorded.is_none() {
            if paths.cgroup.try_exists()?
                || paths.guard_cgroup.try_exists()?
                || paths.jail.try_exists()?
                || paths.netns.try_exists()?
                || paths.guard_ready.try_exists()?
                || super::deadline::guard_socket(&paths.guard_ready).try_exists()?
            {
                return Err(io::Error::other(
                    "refusing to destroy resources without ownership record",
                ));
            }
            return Ok(());
        }
        if !recorded.is_some_and(|record| record.binding == binding) {
            return Err(io::Error::other("jail ownership mismatch"));
        }
        self.remove_resources(&paths, deadline)?;
        self.journal.update(|records| -> io::Result<()> {
            records.remove(&paths.id);
            Ok(())
        })?;
        lock(&self.recovered)?.remove(&paths.id);
        Ok(())
    }

    fn remove_resources(&self, paths: &Paths, deadline: Deadline) -> io::Result<()> {
        cgroup::kill(&paths.cgroup, deadline.local()?)?;
        cgroup::remove(&paths.cgroup)?;
        cgroup::kill(&paths.guard_cgroup, deadline.local()?)?;
        cgroup::remove(&paths.guard_cgroup)?;
        if paths.netns.try_exists()? {
            match umount(&paths.netns) {
                Ok(()) | Err(nix::errno::Errno::EINVAL) => (),
                Err(error) => return Err(error.into()),
            }
            remove_file(&paths.netns)?;
        }
        match fs::remove_dir_all(&paths.jail) {
            Ok(()) => (),
            Err(error) if error.kind() == io::ErrorKind::NotFound => (),
            Err(error) => return Err(error),
        }
        remove_file(&paths.guard_ready)?;
        remove_file(&super::deadline::guard_socket(&paths.guard_ready))?;
        Ok(())
    }

    fn begin(&self, id: &str) -> io::Result<Change<'_>> {
        if !lock(&self.changing)?.insert(id.to_owned()) {
            return Err(io::Error::new(
                io::ErrorKind::WouldBlock,
                "jail is changing",
            ));
        }
        Ok(Change {
            id: id.to_owned(),
            state: &self.changing,
        })
    }
}

struct Change<'a> {
    id: String,
    state: &'a Mutex<BTreeSet<String>>,
}

impl Drop for Change<'_> {
    fn drop(&mut self) {
        if let Ok(mut state) = self.state.lock() {
            state.remove(&self.id);
        }
    }
}

fn lock<T>(mutex: &Mutex<T>) -> io::Result<MutexGuard<'_, T>> {
    mutex
        .lock()
        .map_err(|_| io::Error::other("jailer state lock poisoned"))
}

pub(super) fn trusted(path: &Path) -> io::Result<()> {
    if !path.is_absolute() || path.canonicalize()? != path {
        return Err(io::Error::new(
            io::ErrorKind::PermissionDenied,
            "expected canonical trusted host path",
        ));
    }
    for entry in path.ancestors() {
        let metadata = entry.symlink_metadata()?;
        if metadata.uid() != 0 || metadata.mode() & 0o022 != 0 || metadata.file_type().is_symlink()
        {
            return Err(io::Error::new(
                io::ErrorKind::PermissionDenied,
                "trusted host path is writable by another principal",
            ));
        }
    }
    Ok(())
}

fn mkdir(path: &Path, mode: u32) -> io::Result<()> {
    fs::DirBuilder::new().mode(mode).create(path)?;
    fs::set_permissions(path, fs::Permissions::from_mode(mode))
}

fn remove_file(path: &Path) -> io::Result<()> {
    match fs::remove_file(path) {
        Err(error) if error.kind() == io::ErrorKind::NotFound => Ok(()),
        result => result,
    }
}

fn detached(executable: &Path) -> Command {
    let mut command = Command::new(executable);
    command
        .env_clear()
        .stdin(Stdio::null())
        .stdout(Stdio::null())
        .stderr(Stdio::null());
    command
}

fn run(command: &mut Command, deadline: Deadline) -> io::Result<()> {
    let mut child = command
        .env_clear()
        .stdin(Stdio::null())
        .stdout(Stdio::null())
        .stderr(Stdio::null())
        .spawn()?;
    wait_command(&mut child, deadline)
}

fn wait_command(child: &mut Child, deadline: Deadline) -> io::Result<()> {
    loop {
        if let Some(status) = child.try_wait()? {
            return if status.success() {
                Ok(())
            } else {
                Err(io::Error::other(format!("host command failed: {status}")))
            };
        }
        if let Err(error) = deadline.local().and_then(pause) {
            let _ = child.kill();
            let _ = child.wait();
            return Err(error);
        }
    }
}

fn verify_vmm(
    pid: i32,
    uid: u32,
    root: &Path,
    netns: &Path,
    limits: &Limits,
) -> io::Result<OwnedFd> {
    let process = pidfd_open(
        Pid::from_raw(pid).ok_or_else(|| io::Error::other("invalid VMM PID"))?,
        PidfdFlags::empty(),
    )?;
    let directory = PathBuf::from(format!("/proc/{pid}"));
    let same_file = |a: PathBuf, b: PathBuf| -> io::Result<bool> {
        let a = a.metadata()?;
        let b = b.metadata()?;
        Ok((a.dev(), a.ino()) == (b.dev(), b.ino()))
    };
    let status = fs::read_to_string(directory.join("status"))?;
    let uid = uid.to_string();
    let id_matches = |field: &str| {
        status
            .lines()
            .find_map(|line| line.strip_prefix(field))
            .is_some_and(|ids| ids.split_whitespace().eq([uid.as_str(); 4]))
    };
    let unprivileged = [
        ("CapPrm:", "0000000000000000"),
        ("CapEff:", "0000000000000000"),
        ("CapAmb:", "0000000000000000"),
    ]
    .iter()
    .all(|(field, expected)| {
        status.lines().any(|line| {
            line.strip_prefix(field)
                .is_some_and(|value| value.trim() == *expected)
        })
    }) && status.lines().any(|line| {
        line.strip_prefix("Groups:")
            .is_some_and(|groups| groups.split_whitespace().all(|group| group == uid))
    });
    if pid <= 1
        || !limits.contains(pid)?
        || !id_matches("Uid:")
        || !id_matches("Gid:")
        || !unprivileged
        || !same_file(directory.join("exe"), root.join("firecracker"))?
        || !same_file(directory.join("root"), root.to_owned())?
        || !same_file(directory.join("ns/net"), netns.to_owned())?
        || same_file(directory.join("ns/net"), "/proc/self/ns/net".into())?
        || same_file(directory.join("ns/pid"), "/proc/self/ns/pid".into())?
        || same_file(directory.join("ns/mnt"), "/proc/self/ns/mnt".into())?
        || !status.lines().any(|line| {
            line.strip_prefix("NSpid:")
                .is_some_and(|ids| ids.split_whitespace().last() == Some("1"))
        })
    {
        return Err(io::Error::other(
            "VMM did not enter its expected jail, identity, namespaces and cgroup",
        ));
    }
    limits.verify()?;
    ensure_live(&process)?;
    Ok(process)
}

fn ensure_live(process: &OwnedFd) -> io::Result<()> {
    let mut wait = [PollFd::new(process, PollFlags::IN)];
    if poll(&mut wait, Some(&Timespec::default()))? != 0 {
        return Err(io::Error::other("VMM exited"));
    }
    Ok(())
}

fn verify_seccomp(pid: i32) -> io::Result<()> {
    for task in fs::read_dir(format!("/proc/{pid}/task"))? {
        let status = fs::read_to_string(task?.path().join("status"))?;
        if !seccomp_filtered(&status) {
            return Err(io::Error::other("VMM thread is missing seccomp filtering"));
        }
    }
    Ok(())
}

fn wait_filtered_api(pid: i32, process: &OwnedFd, deadline: Deadline) -> io::Result<()> {
    loop {
        ensure_live(process)?;
        for task in fs::read_dir(format!("/proc/{pid}/task"))? {
            let task = task?.path();
            if fs::read_to_string(task.join("comm"))?.trim() == "fc_api"
                && seccomp_filtered(&fs::read_to_string(task.join("status"))?)
            {
                return Ok(());
            }
        }
        pause(deadline.local()?)?;
    }
}

fn seccomp_filtered(status: &str) -> bool {
    [("Seccomp:", "2"), ("NoNewPrivs:", "1")]
        .iter()
        .all(|(field, expected)| {
            status.lines().any(|line| {
                line.strip_prefix(field)
                    .is_some_and(|value| value.trim() == *expected)
            })
        })
}
