use std::{
    fs::{File, OpenOptions},
    io::{self, Read, Write},
    os::unix::fs::{OpenOptionsExt, PermissionsExt},
    path::{Path, PathBuf},
    thread,
    time::{Duration, Instant},
};

use nix::libc;
use serde::{Deserialize, Serialize};
use sha2::{Digest, Sha256};

pub(crate) const MIB: u64 = 1024 * 1024;
pub(crate) const POLL_INTERVAL: Duration = Duration::from_millis(20);

#[derive(Clone, Debug, Deserialize, Serialize)]
#[serde(deny_unknown_fields)]
pub struct Artifact {
    pub source: PathBuf,
    pub sha256: [u8; 32],
}

impl Artifact {
    pub(crate) fn stage(
        &self,
        destination: &Path,
        max_bytes: u64,
        mode: u32,
        deadline: Instant,
    ) -> io::Result<()> {
        let source = OpenOptions::new()
            .read(true)
            .custom_flags(libc::O_NOFOLLOW | libc::O_NONBLOCK)
            .open(&self.source)?;
        if !source.metadata()?.is_file() {
            return Err(io::Error::new(
                io::ErrorKind::InvalidInput,
                "boot artifact must be a regular file",
            ));
        }
        let mut source = source.take(max_bytes + 1);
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
        if total == 0 || self.sha256 != actual {
            return Err(io::Error::new(
                io::ErrorKind::InvalidData,
                "boot artifact digest mismatch",
            ));
        }
        target.set_permissions(std::fs::Permissions::from_mode(mode))?;
        Ok(())
    }

    pub(crate) fn open_trusted_config(path: &Path, max_bytes: usize) -> io::Result<Vec<u8>> {
        let file = File::open(path)?;
        let mut data = Vec::new();
        file.take(max_bytes as u64 + 1).read_to_end(&mut data)?;
        if data.len() > max_bytes {
            return Err(io::Error::new(
                io::ErrorKind::InvalidData,
                "configuration exceeds limit",
            ));
        }
        Ok(data)
    }
}

pub(crate) fn remaining(deadline: Instant) -> io::Result<Duration> {
    deadline
        .checked_duration_since(Instant::now())
        .filter(|duration| !duration.is_zero())
        .ok_or_else(|| io::Error::new(io::ErrorKind::TimedOut, "operation deadline elapsed"))
}

pub(crate) fn pause(deadline: Instant) -> io::Result<()> {
    thread::sleep(POLL_INTERVAL.min(remaining(deadline)?));
    Ok(())
}
