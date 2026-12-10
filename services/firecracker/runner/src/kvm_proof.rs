//! Real KVM integration for a trusted boot fixture on a local Linux host.
//! This opt-in profile runs no tenant code. The production launcher requires
//! its own jailer, privileged isolation setup, and qualification.

mod scope;
#[cfg(test)]
mod tests;
mod wire;

use std::{
    collections::HashMap,
    fs::{self, File, OpenOptions},
    io::{self, Read, Write},
    os::unix::fs::{DirBuilderExt, OpenOptionsExt, PermissionsExt},
    path::{Path, PathBuf},
    process::Child,
    sync::Mutex,
    thread,
    time::{Duration, Instant},
};

use forge_firecracker_protocol::control::AttemptBinding;
use serde_json::json;
use sha2::{Digest, Sha256};

use crate::{CreateIntent, Host};

const MIB: u64 = 1024 * 1024;
const API_SOCKET: &str = "api.sock";
const VSOCK_SOCKET: &str = "guest.sock";
const MIN_MEMORY_MIB: u32 = 128;
const MAX_MEMORY_MIB: u32 = 512;
const MAX_VCPUS: u16 = 2;
const POLL_INTERVAL: Duration = Duration::from_millis(20);

pub struct Artifact {
    pub source: PathBuf,
    pub sha256: [u8; 32],
}

pub struct BootArtifacts {
    pub firecracker: Artifact,
    pub kernel: Artifact,
    pub rootfs: Artifact,
}

impl BootArtifacts {
    pub fn release_digest(&self) -> [u8; 32] {
        let mut digest = Sha256::new();
        digest.update(b"forge-kvm-proof-v1\0");
        digest.update(self.firecracker.sha256);
        digest.update(self.kernel.sha256);
        digest.update(self.rootfs.sha256);
        digest.finalize().into()
    }
}

pub struct KvmProofHost {
    root: PathBuf,
    artifacts: BootArtifacts,
    children: Mutex<HashMap<AttemptBinding, Child>>,
}

impl KvmProofHost {
    /// Use a private directory on the Linux filesystem, with no guest access.
    /// The three artifact digests are trusted local configuration.
    pub fn open(root: &Path, artifacts: BootArtifacts) -> io::Result<Self> {
        let metadata = root.symlink_metadata()?;
        if !metadata.is_dir() || metadata.permissions().mode() & 0o077 != 0 {
            return Err(io::Error::new(
                io::ErrorKind::PermissionDenied,
                "KVM proof root must be private",
            ));
        }
        let root = root.canonicalize()?;
        // Linux sockaddr_un includes one trailing NUL.
        if root.as_os_str().as_encoded_bytes().len() + 1 + 32 + 1 + VSOCK_SOCKET.len() >= 108 {
            return Err(io::Error::new(
                io::ErrorKind::InvalidInput,
                "KVM proof root is too long",
            ));
        }
        Ok(Self {
            root,
            artifacts,
            children: Mutex::new(HashMap::new()),
        })
    }

    fn attempt(&self, binding: AttemptBinding) -> io::Result<(PathBuf, scope::Scope)> {
        let mut digest = Sha256::new();
        digest.update(self.root.as_os_str().as_encoded_bytes());
        digest.update([0]);
        digest.update(serde_json::to_vec(&binding)?);
        let id = hex::encode(&digest.finalize()[..16]);
        Ok((self.root.join(&id), scope::Scope::new(&id)))
    }

    fn stage(
        artifact: &Artifact,
        destination: &Path,
        max_bytes: u64,
        mode: u32,
        deadline: Instant,
    ) -> io::Result<()> {
        if !artifact.source.symlink_metadata()?.is_file() {
            return Err(io::Error::new(
                io::ErrorKind::InvalidInput,
                "boot artifact must be a regular file",
            ));
        }
        let mut source = File::open(&artifact.source)?.take(max_bytes + 1);
        let mut target = OpenOptions::new()
            .write(true)
            .create_new(true)
            .mode(mode)
            .open(destination)?;
        let mut digest = Sha256::new();
        let mut buffer = [0; 64 * 1024];
        let mut total = 0;
        loop {
            remaining(deadline)?;
            let count = source.read(&mut buffer)?;
            if count == 0 {
                break;
            }
            total += count as u64;
            if total > max_bytes {
                return Err(io::Error::new(
                    io::ErrorKind::InvalidData,
                    "boot artifact exceeds its size limit",
                ));
            }
            digest.update(&buffer[..count]);
            target.write_all(&buffer[..count])?;
        }
        let actual: [u8; 32] = digest.finalize().into();
        if total == 0 || artifact.sha256 != actual {
            return Err(io::Error::new(
                io::ErrorKind::InvalidData,
                "boot artifact digest mismatch",
            ));
        }
        Ok(())
    }

    fn assert_child_running(&self, binding: AttemptBinding) -> io::Result<()> {
        let mut children = self
            .children
            .lock()
            .map_err(|_| io::Error::other("child registry poisoned"))?;
        let child = children
            .get_mut(&binding)
            .ok_or_else(|| io::Error::other("missing VMM launcher"))?;
        if let Some(status) = child.try_wait()? {
            return Err(io::Error::other(format!(
                "VMM launcher exited before guest readiness: {status}"
            )));
        }
        Ok(())
    }
}

impl Host for KvmProofHost {
    fn create(&self, intent: &CreateIntent, deadline: Instant) -> io::Result<()> {
        remaining(deadline)?;
        if intent.release_sha256 != self.artifacts.release_digest() {
            return Err(io::Error::new(
                io::ErrorKind::InvalidData,
                "wrong boot release",
            ));
        }
        let vcpus = intent.resources.vcpus.get();
        let memory = intent.resources.memory_mib.get();
        if vcpus > MAX_VCPUS || !(MIN_MEMORY_MIB..=MAX_MEMORY_MIB).contains(&memory) {
            return Err(io::Error::new(
                io::ErrorKind::InvalidInput,
                "resource profile exceeds the KVM proof",
            ));
        }
        let (dir, scope) = self.attempt(intent.binding)?;
        fs::DirBuilder::new().mode(0o700).create(&dir)?;
        Self::stage(
            &self.artifacts.firecracker,
            &dir.join("firecracker"),
            32 * MIB,
            0o500,
            deadline,
        )?;
        Self::stage(
            &self.artifacts.kernel,
            &dir.join("vmlinux"),
            64 * MIB,
            0o400,
            deadline,
        )?;
        Self::stage(
            &self.artifacts.rootfs,
            &dir.join("rootfs.ext4"),
            128 * MIB,
            0o400,
            deadline,
        )?;
        let child = scope.spawn(&dir, API_SOCKET, vcpus, memory, deadline)?;
        self.children
            .lock()
            .map_err(|_| io::Error::other("child registry poisoned"))?
            .insert(intent.binding, child);

        let api = dir.join(API_SOCKET);
        while !api.exists() {
            self.assert_child_running(intent.binding)?;
            pause(deadline)?;
        }
        scope.verify_limits(&dir.join("firecracker"), vcpus, memory, deadline)?;
        wire::put(
            &api,
            "/machine-config",
            &json!({ "vcpu_count": vcpus, "mem_size_mib": memory }),
            deadline,
        )?;
        wire::put(
            &api,
            "/boot-source",
            &json!({
                "kernel_image_path": "vmlinux",
                "boot_args": "reboot=k panic=1 pci=off quiet root=/dev/vda ro init=/boot-probe 8250.nr_uarts=0"
            }),
            deadline,
        )?;
        wire::put(
            &api,
            "/drives/rootfs",
            &json!({
                "drive_id": "rootfs", "path_on_host": "rootfs.ext4",
                "is_root_device": true, "is_read_only": true
            }),
            deadline,
        )?;
        // No NIC or guest-initiated host listeners are configured.
        wire::put(
            &api,
            "/vsock",
            &json!({ "guest_cid": 3, "uds_path": VSOCK_SOCKET }),
            deadline,
        )?;
        wire::put(
            &api,
            "/actions",
            &json!({ "action_type": "InstanceStart" }),
            deadline,
        )?;
        loop {
            self.assert_child_running(intent.binding)?;
            match wire::probe(&dir.join(VSOCK_SOCKET), deadline) {
                Ok(()) => return Ok(()),
                Err(error) if error.kind() == io::ErrorKind::InvalidData => return Err(error),
                Err(_) => pause(deadline)?,
            }
        }
    }

    fn destroy(&self, binding: AttemptBinding, deadline: Instant) -> io::Result<()> {
        let (dir, scope) = self.attempt(binding)?;
        scope.stop(deadline)?;
        let mut children = self
            .children
            .lock()
            .map_err(|_| io::Error::other("child registry poisoned"))?;
        if let Some(child) = children.get_mut(&binding) {
            while child.try_wait()?.is_none() {
                pause(deadline)?;
            }
            children.remove(&binding);
        }
        drop(children);
        match dir.symlink_metadata() {
            Ok(metadata) if metadata.is_dir() => fs::remove_dir_all(dir),
            Ok(_) => Err(io::Error::other("unexpected attempt directory type")),
            Err(error) if error.kind() == io::ErrorKind::NotFound => Ok(()),
            Err(error) => Err(error),
        }
    }
}

fn remaining(deadline: Instant) -> io::Result<Duration> {
    deadline
        .checked_duration_since(Instant::now())
        .filter(|duration| !duration.is_zero())
        .ok_or_else(|| io::Error::new(io::ErrorKind::TimedOut, "KVM proof deadline elapsed"))
}

fn pause(deadline: Instant) -> io::Result<()> {
    thread::sleep(POLL_INTERVAL.min(remaining(deadline)?));
    Ok(())
}
