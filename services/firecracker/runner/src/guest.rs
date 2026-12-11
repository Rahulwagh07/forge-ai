//! Host-side client for a single attempt's private Firecracker vsock socket.
use std::{io, os::unix::net::UnixStream, path::PathBuf, time::Instant};

use forge_firecracker_protocol::guest::{
    Action, Frame, MAX_CHUNK, MAX_FILE, MAX_OUTPUT, Rejection, Request, wire::Socket,
};
use uuid::Uuid;

use crate::firecracker_wire::connect_guest;

pub struct GuestClient {
    connect: Box<dyn Fn(Instant) -> io::Result<UnixStream>>,
}

impl GuestClient {
    pub fn new(socket: PathBuf) -> Self {
        Self::from_connector(move |deadline| connect_guest(&socket, deadline))
    }

    pub(crate) fn from_connector(
        connect: impl Fn(Instant) -> io::Result<UnixStream> + 'static,
    ) -> Self {
        Self {
            connect: Box::new(connect),
        }
    }

    fn start(&self, id: Uuid, action: Action, deadline: Instant) -> io::Result<Socket<UnixStream>> {
        let mut socket = Socket::new((self.connect)(deadline)?)?;
        socket.hello(&Uuid::new_v4().simple().to_string(), deadline)?;
        socket.send(&Request { id, action }, deadline)?;
        Ok(socket)
    }

    pub fn execute(
        &self,
        id: Uuid,
        argv: Vec<String>,
        timeout_ms: u64,
        deadline: Instant,
    ) -> io::Result<CommandOutput> {
        let mut socket = self.start(id, Action::Execute { argv, timeout_ms }, deadline)?;
        expect(&mut socket, deadline, |frame| {
            matches!(frame, Frame::Started)
        })?;
        Ok(CommandOutput {
            socket,
            remaining: MAX_OUTPUT,
            ended: false,
        })
    }

    pub fn cancel(&self, command: Uuid, deadline: Instant) -> io::Result<()> {
        let mut socket = self.start(Uuid::new_v4(), Action::Cancel { command }, deadline)?;
        expect(&mut socket, deadline, |frame| matches!(frame, Frame::Done))
    }

    pub fn shutdown(&self, deadline: Instant) -> io::Result<()> {
        let mut socket = self.start(Uuid::new_v4(), Action::Shutdown, deadline)?;
        expect(&mut socket, deadline, |frame| matches!(frame, Frame::Done))?;
        socket.send(&Frame::Done, deadline)
    }

    pub fn upload(&self, path: String, contents: &[u8], deadline: Instant) -> io::Result<()> {
        self.upload_with_id(Uuid::new_v4(), path, contents, deadline)
    }

    pub(crate) fn upload_with_id(
        &self,
        id: Uuid,
        path: String,
        contents: &[u8],
        deadline: Instant,
    ) -> io::Result<()> {
        let size = contents.len() as u64;
        if size > MAX_FILE {
            return Err(io::ErrorKind::InvalidInput.into());
        }
        let mut socket = self.start(id, Action::Upload { path, size }, deadline)?;
        expect(&mut socket, deadline, |frame| {
            matches!(frame, Frame::Started)
        })?;
        for chunk in contents.chunks(MAX_CHUNK) {
            socket.send(
                &Frame::Data {
                    bytes: chunk.to_vec(),
                },
                deadline,
            )?;
        }
        socket.send(&Frame::Done, deadline)?;
        expect(&mut socket, deadline, |frame| matches!(frame, Frame::Done))
    }

    pub fn download(&self, path: String, deadline: Instant) -> io::Result<Vec<u8>> {
        self.download_with_id(Uuid::new_v4(), path, deadline)
    }

    pub(crate) fn download_with_id(
        &self,
        id: Uuid,
        path: String,
        deadline: Instant,
    ) -> io::Result<Vec<u8>> {
        let mut socket = self.start(id, Action::Download { path }, deadline)?;
        let Frame::File { size } = receive(&mut socket, deadline)? else {
            return Err(io::ErrorKind::InvalidData.into());
        };
        if size > MAX_FILE {
            return Err(io::ErrorKind::InvalidData.into());
        }
        let mut data = Vec::with_capacity(size as usize);
        while data.len() as u64 != size {
            let Frame::Data { bytes } = receive(&mut socket, deadline)? else {
                return Err(io::ErrorKind::InvalidData.into());
            };
            if bytes.is_empty()
                || bytes.len() > MAX_CHUNK
                || (data.len() + bytes.len()) as u64 > size
            {
                return Err(io::ErrorKind::InvalidData.into());
            }
            data.extend_from_slice(&bytes);
        }
        expect(&mut socket, deadline, |frame| matches!(frame, Frame::Done))?;
        Ok(data)
    }
}

pub struct CommandOutput {
    socket: Socket<UnixStream>,
    remaining: usize,
    ended: bool,
}

impl CommandOutput {
    pub(crate) fn ready(&self) -> io::Result<bool> {
        self.socket.peer_closed()
    }

    pub fn next(&mut self, deadline: Instant) -> io::Result<Option<Frame>> {
        if self.ended {
            return Ok(None);
        }
        let frame = receive(&mut self.socket, deadline)?;
        match &frame {
            Frame::Output { data, .. }
                if !data.is_empty() && data.len() <= MAX_CHUNK && data.len() <= self.remaining =>
            {
                self.remaining -= data.len()
            }
            Frame::Exit { .. } => self.ended = true,
            _ => return Err(io::ErrorKind::InvalidData.into()),
        }
        Ok(Some(frame))
    }
}

fn receive(socket: &mut Socket<UnixStream>, deadline: Instant) -> io::Result<Frame> {
    match socket.receive(deadline)? {
        Frame::Error { reason } => {
            let kind = match reason {
                Rejection::Invalid => io::ErrorKind::InvalidInput,
                Rejection::Duplicate => io::ErrorKind::AlreadyExists,
                Rejection::UnknownCommand => io::ErrorKind::NotFound,
                Rejection::Busy => io::ErrorKind::WouldBlock,
                Rejection::Failed => io::ErrorKind::Other,
            };
            Err(io::Error::new(
                kind,
                format!("guest rejected operation: {reason:?}"),
            ))
        }
        frame => Ok(frame),
    }
}

fn expect(
    socket: &mut Socket<UnixStream>,
    deadline: Instant,
    allowed: impl FnOnce(Frame) -> bool,
) -> io::Result<()> {
    if allowed(receive(socket, deadline)?) {
        Ok(())
    } else {
        Err(io::ErrorKind::InvalidData.into())
    }
}
