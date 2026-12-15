use std::{
    fs, io,
    path::{Path, PathBuf},
    time::Instant,
};

use forge_firecracker_protocol::control::Resources;
use nix::sys::stat::{major, minor};

use crate::release::{MIB, pause};

pub(super) const TASKS_LIMIT: u32 = 32;
const CPU_PERIOD: u64 = 100_000;
const VMM_HEADROOM_MIB: u64 = 192;

pub(super) struct Limits {
    pub directory: PathBuf,
    cpu: String,
    memory: String,
    io: String,
}

impl Limits {
    pub fn new(directory: PathBuf, resources: Resources, device: &str) -> Self {
        Self {
            directory,
            cpu: format!(
                "{} {CPU_PERIOD}",
                u64::from(resources.vcpus.get()) * CPU_PERIOD
            ),
            memory: ((u64::from(resources.memory_mib.get()) + VMM_HEADROOM_MIB) * MIB).to_string(),
            io: format!("{device} rbps=67108864 wbps=33554432 riops=4096 wiops=2048"),
        }
    }

    pub fn prepare(&self) -> io::Result<()> {
        fs::create_dir(&self.directory)?;
        for (file, value) in self.settings() {
            fs::write(self.directory.join(file), value)?;
        }
        self.verify()
    }

    pub fn verify(&self) -> io::Result<()> {
        for (file, expected) in self.settings() {
            let actual = fs::read_to_string(self.directory.join(file))?;
            if actual.trim() != expected {
                return Err(io::Error::other(format!(
                    "effective cgroup limit differs: {file}: {}",
                    actual.trim()
                )));
            }
        }
        Ok(())
    }

    fn settings(&self) -> [(&str, String); 5] {
        [
            ("cpu.max", self.cpu.clone()),
            ("memory.max", self.memory.clone()),
            ("memory.swap.max", "0".to_owned()),
            ("pids.max", TASKS_LIMIT.to_string()),
            ("io.max", self.io.clone()),
        ]
    }

    pub fn contains(&self, pid: i32) -> io::Result<bool> {
        let pid = pid.to_string();
        Ok(fs::read_to_string(self.directory.join("cgroup.procs"))?
            .lines()
            .any(|entry| entry == pid))
    }
}

pub(super) fn io_device(sys_block: &Path, device: u64) -> io::Result<String> {
    let id = format!("{}:{}", major(device), minor(device));
    let path = sys_block.join(&id).canonicalize().map_err(|error| {
        io::Error::new(
            error.kind(),
            format!("cannot locate jail block device {id}: {error}"),
        )
    })?;
    if !path.join("partition").try_exists()? {
        return Ok(id);
    }
    // The kernel's I/O controller accepts whole disks, including the NVMe
    // device that backs an EC2 root partition.
    let disk = path
        .parent()
        .ok_or_else(|| io::Error::other("partition has no parent disk"))?;
    let dev = fs::read_to_string(disk.join("dev"))?;
    let (disk_major, disk_minor) = dev
        .trim()
        .split_once(':')
        .ok_or_else(|| io::Error::other("invalid parent disk number"))?;
    let disk_major: u32 = disk_major.parse().map_err(io::Error::other)?;
    let disk_minor: u32 = disk_minor.parse().map_err(io::Error::other)?;
    Ok(format!("{disk_major}:{disk_minor}"))
}

pub(super) fn verify_parent(path: &Path) -> io::Result<()> {
    let controllers = fs::read_to_string(path.join("cgroup.subtree_control"))?;
    if !["cpu", "memory", "pids", "io"].iter().all(|name| {
        controllers
            .split_whitespace()
            .any(|enabled| enabled == *name)
    }) || !fs::read_to_string(path.join("cgroup.procs"))?
        .trim()
        .is_empty()
    {
        return Err(io::Error::other(
            "dedicated cgroup parent must enable cpu, memory, pids and io and contain no processes",
        ));
    }
    Ok(())
}

pub(super) fn kill(path: &Path, deadline: Instant) -> io::Result<()> {
    match fs::write(path.join("cgroup.kill"), "1") {
        Ok(()) => {}
        Err(error) if error.kind() == io::ErrorKind::NotFound && !path.try_exists()? => {
            return Ok(());
        }
        Err(error) => return Err(error),
    }
    loop {
        let events = fs::read_to_string(path.join("cgroup.events"))?;
        if events.lines().any(|entry| entry == "populated 0") {
            return Ok(());
        }
        pause(deadline)?;
    }
}

pub(super) fn remove(path: &Path) -> io::Result<()> {
    match fs::remove_dir(path) {
        Err(error) if error.kind() == io::ErrorKind::NotFound => Ok(()),
        result => result,
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use nix::sys::stat::makedev;
    use std::os::unix::fs::symlink;

    #[test]
    fn io_limits_target_the_disk_backing_a_partition() -> io::Result<()> {
        let sysfs = tempfile::tempdir()?;
        let disk = sysfs.path().join("nvme0n1");
        let partition = disk.join("nvme0n1p1");
        fs::create_dir_all(&partition)?;
        fs::write(disk.join("dev"), "259:0\n")?;
        fs::write(partition.join("partition"), "1\n")?;
        symlink(&disk, sysfs.path().join("259:0"))?;
        symlink(&partition, sysfs.path().join("259:1"))?;
        assert_eq!(io_device(sysfs.path(), makedev(259, 0))?, "259:0");
        assert_eq!(io_device(sysfs.path(), makedev(259, 1))?, "259:0");
        assert!(io_device(sysfs.path(), makedev(259, 5)).is_err());
        Ok(())
    }
}
