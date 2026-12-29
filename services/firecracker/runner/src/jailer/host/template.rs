use std::{
    fs::{self, Permissions},
    io,
    num::{NonZeroU16, NonZeroU32, NonZeroU64},
    os::unix::fs::{MetadataExt, PermissionsExt, chown},
    path::{Path, PathBuf},
    sync::atomic::{AtomicBool, Ordering},
    time::{Duration, Instant, SystemTime},
};

use forge_firecracker_protocol::control::{AttemptBinding, Resources};
use serde_json::json;
use uuid::Uuid;

use super::{
    API_SOCKET, Allocation, Deadline, GuestImage, Helper, VSOCK_SOCKET, cgroup, remove_file, wire,
};
use crate::{CreateIntent, release::MIB};

const PROFILE: Resources = Resources {
    vcpus: NonZeroU16::MIN,
    memory_mib: NonZeroU32::new(256).unwrap(),
    workspace_bytes: NonZeroU64::new(128 * MIB).unwrap(),
};

pub(super) struct Template {
    files: [Image; 2],
    disabled: AtomicBool,
}

struct Image {
    path: PathBuf,
    inode: u64,
    size: u64,
    modified: SystemTime,
}

impl Image {
    fn publish(source: &Path, path: PathBuf, uid: u32, max_size: u64) -> io::Result<Self> {
        let metadata = source.symlink_metadata()?;
        if !metadata.is_file()
            || metadata.nlink() != 1
            || metadata.uid() != uid
            || metadata.len() == 0
            || metadata.len() > max_size
        {
            return Err(io::Error::other("invalid template file"));
        }
        chown(source, Some(0), Some(0))?;
        fs::set_permissions(source, Permissions::from_mode(0o444))?;
        fs::rename(source, &path)?;
        Ok(Self {
            path,
            inode: metadata.ino(),
            size: metadata.len(),
            modified: metadata.modified()?,
        })
    }
}

impl Template {
    pub(super) fn supports(&self, resources: Resources) -> bool {
        resources == PROFILE && !self.disabled.load(Ordering::Acquire)
    }

    pub(super) fn disable(&self) {
        self.disabled.store(true, Ordering::Release);
    }

    pub(super) fn stage(&self, root: &Path) -> io::Result<()> {
        for image in &self.files {
            let metadata = image.path.symlink_metadata()?;
            if !metadata.is_file()
                || metadata.uid() != 0
                || metadata.mode() & 0o777 != 0o444
                || metadata.ino() != image.inode
                || metadata.len() != image.size
                || metadata.modified()? != image.modified
            {
                return Err(io::Error::other("template changed since capture"));
            }
            fs::hard_link(
                &image.path,
                root.join("images").join(image.path.file_name().unwrap()),
            )?;
        }
        Ok(())
    }
}

impl Helper {
    pub(super) fn prepare_template(&mut self) -> io::Result<()> {
        let abandoned = self.journal.read(|records| {
            records
                .values()
                .find(|entry| entry.template)
                .map(|entry| entry.binding)
        })?;
        if let Some(binding) = abandoned {
            self.destroy(binding, cleanup_deadline()?)?;
        }
        let state = self.config.state_dir.join("base.state");
        let memory = self.config.state_dir.join("base.mem");
        // Never consume files from a prior helper, release or host boot.
        remove_file(&state)?;
        remove_file(&memory)?;
        if !self.config.snapshot_restore
            || !matches!(self.config.guest_image, GuestImage::Agent)
            || !self.journal.read(|records| records.is_empty())?
        {
            return Ok(());
        }

        let binding = AttemptBinding {
            host: self.config.boot,
            attempt_id: Uuid::new_v4(),
            reservation_id: Uuid::new_v4(),
            generation: NonZeroU32::MIN,
        };
        let allocation = Allocation {
            binding,
            slot: 0,
            template: true,
        };
        let paths = self.paths(binding)?;
        self.journal.update(|records| -> io::Result<()> {
            records.insert(paths.id.clone(), allocation.clone());
            Ok(())
        })?;
        let result = self.capture(&allocation, &paths, state.clone(), memory.clone());
        self.destroy(binding, cleanup_deadline()?)?;
        match result {
            Ok(template) => self.template = Some(template),
            Err(error) => {
                remove_file(&state)?;
                remove_file(&memory)?;
                eprintln!("template preparation failed, using cold boot: {error}");
            }
        }
        Ok(())
    }

    fn capture(
        &self,
        allocation: &Allocation,
        paths: &super::Paths,
        state: PathBuf,
        memory: PathBuf,
    ) -> io::Result<Template> {
        let intent = CreateIntent {
            binding: allocation.binding,
            operation_id: Uuid::new_v4(),
            release_sha256: self.config.release_digest(),
            resources: PROFILE,
        };
        let deadline =
            Deadline::receive(Deadline::send(Instant::now() + Duration::from_secs(25))?)?;
        self.boot(&intent, allocation, paths, deadline, None)?;
        let root = paths.jail.join("root");
        let api = root.join(API_SOCKET);
        wire::wait_for_snapshot(&root.join(VSOCK_SOCKET), deadline.local()?)?;
        wire::request(
            &api,
            "PATCH",
            "/vm",
            &json!({"state": "Paused"}),
            deadline.local()?,
        )?;
        wire::put(
            &api,
            "/snapshot/create",
            &json!({
                "snapshot_type": "Full",
                "snapshot_path": "/run/base.state",
                "mem_file_path": "/run/base.mem"
            }),
            deadline.local()?,
        )?;
        // Stop the writer before promoting either file into the private host cache.
        cgroup::kill(&paths.cgroup, deadline.local()?)?;
        if root.join("run").canonicalize()? != root.join("run") {
            return Err(io::Error::other("unexpected template output directory"));
        }
        let uid = self.config.sandbox_uid_start;
        let files = [
            Image::publish(&root.join("run/base.state"), state, uid, 4 * MIB)?,
            Image::publish(&root.join("run/base.mem"), memory, uid, 256 * MIB)?,
        ];
        Ok(Template {
            files,
            disabled: AtomicBool::new(false),
        })
    }
}

fn cleanup_deadline() -> io::Result<Deadline> {
    Deadline::receive(Deadline::send(Instant::now() + Duration::from_secs(5))?)
}

pub(super) fn load(api: &Path, root: &Path, deadline: Instant) -> io::Result<()> {
    wire::put(
        api,
        "/snapshot/load",
        &json!({
            "snapshot_path": "/images/base.state",
            "mem_backend": {"backend_type": "File", "backend_path": "/images/base.mem"},
            "resume_vm": true,
            "vsock_override": {"uds_path": "/run/guest.sock"},
        }),
        deadline,
    )?;
    fs::remove_file(root.join("images/base.state"))?;
    fs::remove_file(root.join("images/base.mem"))
}
