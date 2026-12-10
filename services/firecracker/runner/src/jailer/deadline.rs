use std::{
    fs::{self, OpenOptions},
    io::{self, Write},
    path::Path,
    thread,
    time::{Duration, Instant},
};

use nix::time::{ClockId, clock_gettime};

use crate::release::{POLL_INTERVAL, remaining};

const MAX_GRANT: Duration = Duration::from_secs(30);

#[derive(Clone, Copy)]
pub(super) struct Deadline {
    expires_ns: u64,
    local: Instant,
}

impl Deadline {
    pub fn send(local: Instant) -> io::Result<u64> {
        let now = boottime_ns()?;
        let remaining = remaining(local)?.min(MAX_GRANT);
        Ok(now + remaining.as_nanos() as u64)
    }

    pub fn receive(expires_ns: u64) -> io::Result<Self> {
        let now = Instant::now();
        let remaining = boottime_remaining(expires_ns)?;
        if remaining > MAX_GRANT {
            return Err(io::Error::new(
                io::ErrorKind::InvalidInput,
                "grant exceeds maximum lifetime",
            ));
        }
        Ok(Self {
            expires_ns,
            local: now + remaining,
        })
    }

    pub fn expires_ns(self) -> u64 {
        self.expires_ns
    }

    pub fn local(self) -> io::Result<Instant> {
        boottime_remaining(self.expires_ns)?;
        remaining(self.local)?;
        Ok(self.local)
    }
}

fn boottime_ns() -> io::Result<u64> {
    let now = clock_gettime(ClockId::CLOCK_BOOTTIME).map_err(io::Error::from)?;
    u64::try_from(now.tv_sec())
        .ok()
        .and_then(|secs| secs.checked_mul(1_000_000_000))
        .and_then(|secs| secs.checked_add(now.tv_nsec() as u64))
        .ok_or_else(|| io::Error::other("invalid host boottime clock"))
}

fn boottime_remaining(expires: u64) -> io::Result<Duration> {
    expires
        .checked_sub(boottime_ns()?)
        .filter(|remaining| *remaining > 0)
        .map(Duration::from_nanos)
        .ok_or_else(|| io::Error::new(io::ErrorKind::TimedOut, "host grant expired"))
}

/// This process owns an open handle to the specific cgroup before signaling
/// readiness. It survives a helper exit, and never expands a grant's lifetime.
pub(super) fn guard(cgroup: &Path, ready: &Path, expires_ns: u64) -> io::Result<()> {
    let mut kill = OpenOptions::new()
        .write(true)
        .open(cgroup.join("cgroup.kill"))?;
    let mut freeze = OpenOptions::new()
        .write(true)
        .open(cgroup.join("cgroup.freeze"))?;
    Deadline::receive(expires_ns)?;
    OpenOptions::new()
        .write(true)
        .create_new(true)
        .open(ready)?;
    while let Ok(remaining) = boottime_remaining(expires_ns) {
        if !cgroup.try_exists()? {
            return Ok(());
        }
        thread::sleep(POLL_INTERVAL.min(remaining));
    }
    if fs::metadata(cgroup).is_ok() {
        // Freeze even an empty leaf. A late jailer cannot run VMM code there.
        let freeze_result = freeze.write_all(b"1");
        let kill_result = kill.write_all(b"1");
        freeze_result.and(kill_result)?;
    }
    Ok(())
}
