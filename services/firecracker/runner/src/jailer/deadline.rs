use std::{
    fs::{self, OpenOptions},
    io::{self, Write},
    os::unix::{
        fs::PermissionsExt,
        net::{UnixListener, UnixStream},
    },
    path::Path,
    thread,
    time::{Duration, Instant},
};

use forge_firecracker_protocol::guest::wire::Socket;
use nix::time::{ClockId, clock_gettime};
use uuid::Uuid;

use crate::LeaseRenewal;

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
    let path = guard_socket(ready);
    let listener = UnixListener::bind(&path)?;
    fs::set_permissions(&path, fs::Permissions::from_mode(0o600))?;
    listener.set_nonblocking(true)?;
    OpenOptions::new()
        .write(true)
        .create_new(true)
        .open(ready)?;
    let result = supervise(cgroup, listener, expires_ns);
    if !matches!(cgroup.try_exists(), Ok(false)) {
        // Freeze even an empty leaf. A late jailer cannot run VMM code there.
        let freeze_result = freeze.write_all(b"1");
        let kill_result = kill.write_all(b"1");
        freeze_result.and(kill_result)?;
    }
    result
}

const RENEW_BYTES: usize = 40;

pub(super) fn guard_socket(ready: &Path) -> std::path::PathBuf {
    ready.with_extension("sock")
}

pub(super) fn renew_guard(
    socket: &Path,
    grant: LeaseRenewal,
    deadline: Deadline,
) -> io::Result<()> {
    let stream = UnixStream::connect(socket).map_err(|error| match error.kind() {
        io::ErrorKind::NotFound | io::ErrorKind::ConnectionRefused => {
            io::ErrorKind::PermissionDenied.into()
        }
        _ => error,
    })?;
    let mut peer = Socket::new(stream)?;
    let mut request = [0; RENEW_BYTES];
    request[..8].copy_from_slice(&grant.sequence.get().to_be_bytes());
    request[8..24].copy_from_slice(grant.operation_id.as_bytes());
    request[24..32].copy_from_slice(&grant.lease_expires_ms.to_be_bytes());
    request[32..].copy_from_slice(&deadline.expires_ns().to_be_bytes());
    peer.write(&request, deadline.local()?)?;
    let mut reply = [0];
    peer.read(&mut reply, deadline.local()?)?;
    if reply != [1] {
        return Err(io::ErrorKind::PermissionDenied.into());
    }
    Ok(())
}

fn supervise(cgroup: &Path, listener: UnixListener, mut expires: u64) -> io::Result<()> {
    let mut accepted = (0, Uuid::nil(), 0);
    loop {
        if !cgroup.try_exists()? {
            return Ok(());
        }
        let left = match boottime_remaining(expires) {
            Ok(left) => left,
            Err(error) if error.kind() == io::ErrorKind::TimedOut => return Ok(()),
            Err(error) => return Err(error),
        };
        match listener.accept() {
            Ok((stream, _)) => {
                // Service one bounded request at a time. Check boottime again
                // after I/O so a queued or partial renewal cannot resurrect it.
                let budget = Instant::now() + left.min(POLL_INTERVAL);
                let Ok(mut peer) = Socket::new(stream) else {
                    continue;
                };
                let mut request = [0; RENEW_BYTES];
                if peer.read(&mut request, budget).is_err() {
                    continue;
                }
                let sequence = u64::from_be_bytes(request[..8].try_into().unwrap());
                let operation = Uuid::from_bytes(request[8..24].try_into().unwrap());
                let lease = u64::from_be_bytes(request[24..32].try_into().unwrap());
                let candidate = u64::from_be_bytes(request[32..].try_into().unwrap());
                let now = boottime_ns()?;
                if now >= expires {
                    return Ok(());
                }
                let valid = if accepted == (sequence, operation, lease) && sequence != 0 {
                    true // A retry acknowledges the original grant only.
                } else if sequence > accepted.0
                    && !operation.is_nil()
                    && operation != accepted.1
                    && candidate > expires
                    && candidate - now <= MAX_GRANT.as_nanos() as u64
                {
                    expires = candidate;
                    accepted = (sequence, operation, lease);
                    true
                } else {
                    false
                };
                let _ = peer.write(&[u8::from(valid)], Instant::now() + POLL_INTERVAL);
            }
            Err(error) if error.kind() == io::ErrorKind::WouldBlock => {
                thread::sleep(POLL_INTERVAL.min(left))
            }
            Err(error) if error.kind() == io::ErrorKind::Interrupted => (),
            Err(error) => return Err(error),
        }
    }
}
