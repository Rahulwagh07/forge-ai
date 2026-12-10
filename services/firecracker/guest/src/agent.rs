use std::{
    collections::HashSet,
    fs::{self, File},
    io,
    os::fd::AsRawFd,
    path::Path,
    sync::{
        Arc, Mutex,
        atomic::{AtomicBool, AtomicUsize, Ordering},
    },
    thread,
    time::{Duration, Instant},
};

use forge_firecracker_protocol::guest::{Action, Frame, PORT, Rejection, Request, wire::Socket};
use nix::{
    mount::{MsFlags, mount},
    sys::{
        reboot::{RebootMode, reboot},
        socket::{
            AddressFamily, Backlog, SockFlag, SockType, VsockAddr, bind, getpeername, listen,
            socket,
        },
    },
    unistd::{Gid, Uid, chown, geteuid, getpid},
};
use rustix::net::{SocketFlags, accept_with};
use uuid::Uuid;

use crate::{command, files};

pub(crate) const WORKSPACE: &str = "/workspace/repo";
pub(crate) const STAGING: &str = "/workspace/.transfer";
pub(crate) const CGROUPS: &str = "/sys/fs/cgroup";
pub(crate) const COMMAND_UID: u32 = 65534;
pub(crate) const IDLE_IO: Duration = Duration::from_millis(750);
const MAX_SEEN: usize = 4096;
const MAX_CONNECTIONS: usize = 8;

pub(crate) type Connection = Socket<File>;

#[derive(Default)]
struct State {
    seen: HashSet<Uuid>,
    active: Option<Active>,
    stopping: bool,
    quarantined: bool,
}

#[derive(Clone)]
struct Active {
    id: Uuid,
    command: bool,
    cancelled: Arc<AtomicBool>,
}

pub(crate) fn serve() -> io::Result<()> {
    if !geteuid().is_root() || getpid().as_raw() != 1 {
        return Err(io::ErrorKind::PermissionDenied.into());
    }
    let safe = MsFlags::MS_NODEV | MsFlags::MS_NOSUID | MsFlags::MS_NOEXEC;
    mount(Some("proc"), "/proc", Some("proc"), safe, Some("hidepid=2"))?;
    if !Path::new("/dev/null").try_exists()? {
        mount(
            Some("devtmpfs"),
            "/dev",
            Some("devtmpfs"),
            MsFlags::MS_NOSUID | MsFlags::MS_NOEXEC,
            None::<&str>,
        )?;
    }
    mount(
        Some("cgroup2"),
        CGROUPS,
        Some("cgroup2"),
        safe,
        None::<&str>,
    )?;
    mount(
        Some("tmpfs"),
        "/workspace",
        Some("tmpfs"),
        MsFlags::MS_NODEV | MsFlags::MS_NOSUID,
        Some("size=128m,nr_inodes=32768,mode=0755"),
    )?;
    fs::create_dir(WORKSPACE)?;
    chown(
        WORKSPACE,
        Some(Uid::from_raw(COMMAND_UID)),
        Some(Gid::from_raw(COMMAND_UID)),
    )?;
    fs::create_dir(STAGING)?;
    fs::set_permissions(STAGING, std::os::unix::fs::PermissionsExt::from_mode(0o700))?;
    fs::write(Path::new(CGROUPS).join("cgroup.subtree_control"), "+pids")?;

    let listener = socket(
        AddressFamily::Vsock,
        SockType::Stream,
        SockFlag::SOCK_CLOEXEC,
        None,
    )?;
    bind(listener.as_raw_fd(), &VsockAddr::new(u32::MAX, PORT))?;
    listen(&listener, Backlog::new(8)?)?;
    let state = Arc::new(Mutex::new(State::default()));
    let connections = Arc::new(AtomicUsize::new(0));
    loop {
        let peer = match accept_with(&listener, SocketFlags::CLOEXEC) {
            Ok(peer) => peer,
            Err(rustix::io::Errno::INTR) => continue,
            Err(error) => return Err(error.into()),
        };
        if !getpeername::<VsockAddr>(peer.as_raw_fd()).is_ok_and(|address| address.cid() == 2) {
            continue;
        }
        let previous = connections.fetch_add(1, Ordering::Relaxed);
        let permit = Permit(connections.clone());
        if previous >= MAX_CONNECTIONS {
            continue;
        }
        let state = state.clone();
        thread::spawn(move || {
            let _permit = permit;
            if let Ok(mut peer) = Socket::new(File::from(peer)) {
                let _ = serve_peer(&mut peer, &state);
            }
        });
    }
}

struct Permit(Arc<AtomicUsize>);
impl Drop for Permit {
    fn drop(&mut self) {
        self.0.fetch_sub(1, Ordering::Relaxed);
    }
}

fn serve_peer(peer: &mut Connection, state: &Mutex<State>) -> io::Result<()> {
    peer.answer_hello(Instant::now() + IDLE_IO)?;
    let request: Request = peer.receive(Instant::now() + IDLE_IO)?;
    if request.id.is_nil() {
        return reject(peer, Rejection::Invalid);
    }
    match request.action {
        Action::Cancel { command } => {
            let state = state
                .lock()
                .map_err(|_| io::Error::other("guest state poisoned"))?;
            if let Some(active) = &state.active
                && active.command
                && active.id == command
            {
                active.cancelled.store(true, Ordering::Release);
                drop(state);
                return reply(peer, Frame::Done);
            }
            drop(state);
            reject(peer, Rejection::UnknownCommand)
        }
        Action::Shutdown => {
            {
                let mut state = state
                    .lock()
                    .map_err(|_| io::Error::other("guest state poisoned"))?;
                state.stopping = true;
                if let Some(active) = &state.active {
                    active.cancelled.store(true, Ordering::Release);
                }
            }
            let deadline = Instant::now() + Duration::from_secs(4);
            while state
                .lock()
                .map_err(|_| io::Error::other("guest state poisoned"))?
                .active
                .is_some()
            {
                if Instant::now() >= deadline {
                    return reject(peer, Rejection::Busy);
                }
                thread::sleep(Duration::from_millis(10));
            }
            if reply(peer, Frame::Done).is_ok() {
                let _ = peer.receive::<Frame>(Instant::now() + IDLE_IO);
            }
            // x86 Firecracker exits on the i8042 reset requested by reboot=k.
            let mode = if cfg!(any(target_arch = "x86_64", target_arch = "x86")) {
                RebootMode::RB_AUTOBOOT
            } else {
                RebootMode::RB_POWER_OFF
            };
            reboot(mode)?
        }
        action => {
            let active = {
                let mut guard = state
                    .lock()
                    .map_err(|_| io::Error::other("guest state poisoned"))?;
                let rejection = if guard.seen.contains(&request.id) {
                    Some(Rejection::Duplicate)
                } else if guard.active.is_some()
                    || guard.stopping
                    || guard.quarantined
                    || guard.seen.len() >= MAX_SEEN
                {
                    Some(Rejection::Busy)
                } else {
                    None
                };
                if let Some(rejection) = rejection {
                    drop(guard);
                    return reject(peer, rejection);
                }
                let active = Active {
                    id: request.id,
                    command: matches!(action, Action::Execute { .. }),
                    cancelled: Arc::new(AtomicBool::new(false)),
                };
                guard.seen.insert(request.id);
                guard.active = Some(active.clone());
                active
            };
            let result = match action {
                Action::Execute { argv, timeout_ms } => {
                    command::execute(peer, active.id, argv, timeout_ms, &active.cancelled)
                }
                Action::Upload { path, size } => {
                    files::upload(peer, active.id, &path, size, &active.cancelled)
                }
                Action::Download { path } => files::download(peer, &path, &active.cancelled),
                _ => unreachable!(),
            };
            let mut state = state
                .lock()
                .map_err(|_| io::Error::other("guest state poisoned"))?;
            if active.command && command::job_path(active.id).try_exists().unwrap_or(true) {
                state.quarantined = true;
            }
            state.active = None;
            drop(state);
            match result {
                Ok(frame) => reply(peer, frame),
                Err(error) if error.kind() == io::ErrorKind::InvalidInput => {
                    reject(peer, Rejection::Invalid)
                }
                Err(_) => reject(peer, Rejection::Failed),
            }
        }
    }
}

fn reject(peer: &mut Connection, reason: Rejection) -> io::Result<()> {
    reply(peer, Frame::Error { reason })
}

pub(crate) fn reply(peer: &mut Connection, frame: Frame) -> io::Result<()> {
    peer.send(&frame, Instant::now() + IDLE_IO)
}
