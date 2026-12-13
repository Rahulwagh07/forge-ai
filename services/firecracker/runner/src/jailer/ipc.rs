use std::{
    fs,
    io::{self, IoSlice, IoSliceMut, Read, Write},
    mem::MaybeUninit,
    os::fd::AsFd,
    os::unix::{
        fs::{FileTypeExt, MetadataExt, PermissionsExt, chown},
        net::{UnixListener, UnixStream},
    },
    path::PathBuf,
    sync::{
        Arc,
        atomic::{AtomicUsize, Ordering},
    },
    time::{Duration, Instant},
};

use forge_firecracker_protocol::control::{AttemptBinding, RunnerBoot};
use nix::sys::socket::{getsockopt, sockopt::PeerCredentials};
use rustix::net::{
    RecvAncillaryBuffer, RecvAncillaryMessage, RecvFlags, ReturnFlags, SendAncillaryBuffer,
    SendAncillaryMessage, SendFlags, recvmsg, sendmsg,
};
use serde::{Deserialize, Serialize};

use crate::{
    CreateIntent, Host, LeaseRenewal,
    release::{pause, remaining},
};

use super::{deadline::Deadline, host::Helper};

const MAX_FRAME: usize = 8 * 1024;
const MAX_CONNECTIONS: usize = 16;
const IO_TIMEOUT: Duration = Duration::from_secs(2);

pub struct JailerHost {
    socket: PathBuf,
}

impl JailerHost {
    pub fn new(socket: PathBuf) -> Self {
        Self { socket }
    }

    pub fn check_release(
        &self,
        boot: RunnerBoot,
        release_sha256: [u8; 32],
        deadline: Instant,
    ) -> io::Result<()> {
        loop {
            let result = self.send(
                Action::CheckRelease {
                    boot,
                    release_sha256,
                },
                deadline,
            );
            match result {
                Err(error)
                    if matches!(
                        error.kind(),
                        io::ErrorKind::NotFound | io::ErrorKind::ConnectionRefused
                    ) =>
                {
                    pause(deadline)?
                }
                result => return result,
            }
        }
    }

    fn send(&self, action: Action, deadline: Instant) -> io::Result<()> {
        let mut stream = self.request(action, deadline)?;
        let response = read_frame(&mut stream, deadline)?;
        match response.as_slice() {
            b"ok" => Ok(()),
            b"failed" => Err(io::Error::other("jailer operation failed")),
            b"rejected" => Err(io::ErrorKind::PermissionDenied.into()),
            _ => Err(io::Error::other("invalid jailer response")),
        }
    }

    fn request(&self, action: Action, deadline: Instant) -> io::Result<UnixStream> {
        let expires_ns = Deadline::send(deadline)?;
        let mut stream = UnixStream::connect(&self.socket)?;
        if getsockopt(&stream, PeerCredentials)?.uid() != 0 {
            return Err(io::Error::new(
                io::ErrorKind::PermissionDenied,
                "jailer helper must run as root",
            ));
        }
        let bytes = serde_json::to_vec(&Request { action, expires_ns })?;
        write_frame(&mut stream, &bytes, deadline)?;
        Ok(stream)
    }
}

impl Host for JailerHost {
    fn create(&self, intent: &CreateIntent, deadline: Instant) -> io::Result<()> {
        self.send(Action::Create(intent.clone()), deadline)
    }

    fn destroy(&self, binding: AttemptBinding, deadline: Instant) -> io::Result<()> {
        self.send(Action::Destroy(binding), deadline)
    }

    fn renew(&self, grant: LeaseRenewal, deadline: Instant) -> io::Result<()> {
        self.send(Action::Renew(grant), deadline)
    }

    fn connect_guest(&self, binding: AttemptBinding, deadline: Instant) -> io::Result<UnixStream> {
        let stream = self.request(Action::OpenGuest(binding), deadline)?;
        stream.set_read_timeout(Some(remaining(deadline)?))?;
        let mut marker = [0];
        let mut space = [MaybeUninit::uninit(); rustix::cmsg_space!(ScmRights(1))];
        let mut ancillary = RecvAncillaryBuffer::new(&mut space);
        let message = recvmsg(
            &stream,
            &mut [IoSliceMut::new(&mut marker)],
            &mut ancillary,
            RecvFlags::CMSG_CLOEXEC,
        )?;
        let mut descriptors = ancillary
            .drain()
            .flat_map(|entry| match entry {
                RecvAncillaryMessage::ScmRights(fds) => Some(fds),
                _ => None,
            })
            .flatten();
        let fd = descriptors.next().ok_or(io::ErrorKind::PermissionDenied)?;
        if message.bytes != 1
            || marker != [1]
            || message.flags.contains(ReturnFlags::CTRUNC)
            || descriptors.next().is_some()
        {
            return Err(io::ErrorKind::InvalidData.into());
        }
        Ok(UnixStream::from(fd))
    }
}

#[derive(Deserialize, Serialize)]
#[serde(deny_unknown_fields)]
struct Request {
    expires_ns: u64,
    action: Action,
}

#[derive(Deserialize, Serialize)]
#[serde(tag = "operation", rename_all = "snake_case", deny_unknown_fields)]
enum Action {
    CheckRelease {
        boot: RunnerBoot,
        release_sha256: [u8; 32],
    },
    Create(CreateIntent),
    Destroy(AttemptBinding),
    Renew(LeaseRenewal),
    OpenGuest(AttemptBinding),
}

pub(super) fn serve(helper: Helper) -> io::Result<()> {
    let socket = &helper.config.socket;
    if socket.try_exists()? {
        let metadata = socket.symlink_metadata()?;
        if !metadata.file_type().is_socket()
            || metadata.uid() != helper.config.runner_uid
            || !matches!(UnixStream::connect(socket), Err(error) if error.kind() == io::ErrorKind::ConnectionRefused)
        {
            return Err(io::Error::other("jailer socket is already owned or active"));
        }
        fs::remove_file(socket)?;
    }
    let listener = UnixListener::bind(socket)?;
    fs::set_permissions(socket, fs::Permissions::from_mode(0o600))?;
    chown(socket, Some(helper.config.runner_uid), None)?;
    let helper = Arc::new(helper);
    let connected = Arc::new(AtomicUsize::new(0));
    for connection in listener.incoming() {
        let stream = connection?;
        if !getsockopt(&stream, PeerCredentials)
            .is_ok_and(|peer| peer.uid() == helper.config.runner_uid)
        {
            continue;
        }
        let previous = connected.fetch_add(1, Ordering::Relaxed);
        let count = Connection(connected.clone());
        if previous >= MAX_CONNECTIONS {
            continue;
        }
        let helper = helper.clone();
        std::thread::spawn(move || {
            let _count = count;
            if let Err(error) = handle(stream, &helper) {
                eprintln!("jailer helper request failed: {error}");
            }
        });
    }
    Ok(())
}

struct Connection(Arc<AtomicUsize>);

impl Drop for Connection {
    fn drop(&mut self) {
        self.0.fetch_sub(1, Ordering::Relaxed);
    }
}

fn handle(mut stream: UnixStream, helper: &Helper) -> io::Result<()> {
    let bytes = read_frame(&mut stream, Instant::now() + IO_TIMEOUT)?;
    let request: Request = serde_json::from_slice(&bytes)?;
    let deadline = Deadline::receive(request.expires_ns)?;
    let result = match request.action {
        Action::CheckRelease {
            boot,
            release_sha256,
        } => {
            if helper.config.boot == boot && helper.config.release_digest() == release_sha256 {
                Ok(())
            } else {
                Err(io::ErrorKind::PermissionDenied.into())
            }
        }
        Action::Create(intent) => helper.create(intent, deadline),
        Action::Destroy(binding) => helper.destroy(binding, deadline),
        Action::Renew(grant) => helper.renew(grant, deadline),
        Action::OpenGuest(binding) => {
            let guest = helper.connect_guest(binding, deadline)?;
            let mut space = [MaybeUninit::uninit(); rustix::cmsg_space!(ScmRights(1))];
            let mut ancillary = SendAncillaryBuffer::new(&mut space);
            let descriptors = [guest.as_fd()];
            if !ancillary.push(SendAncillaryMessage::ScmRights(&descriptors)) {
                return Err(io::ErrorKind::InvalidData.into());
            }
            stream.set_write_timeout(Some(remaining(deadline.local()?)?))?;
            if sendmsg(
                &stream,
                &[IoSlice::new(&[1])],
                &mut ancillary,
                SendFlags::NOSIGNAL,
            )? != 1
            {
                return Err(io::ErrorKind::WriteZero.into());
            }
            return Ok(());
        }
    };
    let response = match &result {
        Ok(()) => b"ok".as_slice(),
        Err(error) if error.kind() == io::ErrorKind::PermissionDenied => b"rejected".as_slice(),
        Err(_) => b"failed".as_slice(),
    };
    write_frame(&mut stream, response, Instant::now() + IO_TIMEOUT)?;
    result
}

fn read_frame(stream: &mut UnixStream, deadline: Instant) -> io::Result<Vec<u8>> {
    let mut size = [0; 4];
    read(stream, &mut size, deadline)?;
    let size = u32::from_be_bytes(size) as usize;
    if size == 0 || size > MAX_FRAME {
        return Err(io::Error::new(
            io::ErrorKind::InvalidData,
            "jailer frame size invalid",
        ));
    }
    let mut body = vec![0; size];
    read(stream, &mut body, deadline)?;
    Ok(body)
}

fn read(stream: &mut UnixStream, mut bytes: &mut [u8], deadline: Instant) -> io::Result<()> {
    while !bytes.is_empty() {
        stream.set_read_timeout(Some(remaining(deadline)?))?;
        let count = stream.read(bytes)?;
        if count == 0 {
            return Err(io::ErrorKind::UnexpectedEof.into());
        }
        bytes = &mut bytes[count..];
    }
    Ok(())
}

fn write_frame(stream: &mut UnixStream, bytes: &[u8], deadline: Instant) -> io::Result<()> {
    let size = u32::try_from(bytes.len())
        .ok()
        .filter(|size| (1..=MAX_FRAME as u32).contains(size))
        .ok_or_else(|| io::Error::new(io::ErrorKind::InvalidData, "jailer frame size invalid"))?;
    for mut chunk in [size.to_be_bytes().as_slice(), bytes] {
        while !chunk.is_empty() {
            stream.set_write_timeout(Some(remaining(deadline)?))?;
            let count = stream.write(chunk)?;
            if count == 0 {
                return Err(io::ErrorKind::WriteZero.into());
            }
            chunk = &chunk[count..];
        }
    }
    Ok(())
}
