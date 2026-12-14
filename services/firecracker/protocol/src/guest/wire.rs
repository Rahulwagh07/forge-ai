use std::{
    io::{self, Read, Write},
    os::fd::AsFd,
    time::Instant,
};

use rustix::{
    event::{PollFd, PollFlags, Timespec, poll},
    fs::{OFlags, fcntl_getfl, fcntl_setfl},
};
use serde::{Serialize, de::DeserializeOwned};

const MAX_FRAME: usize = 20 * 1024;
const HELLO_PREFIX: &str = "FORGE-BOOT/1 ";
const WELCOME_PREFIX: &str = "FORGE-READY/1 ";

pub struct Socket<T>(T);

impl<T: Read + Write + AsFd> Socket<T> {
    pub fn new(stream: T) -> io::Result<Self> {
        fcntl_setfl(&stream, fcntl_getfl(&stream)? | OFlags::NONBLOCK)?;
        Ok(Self(stream))
    }

    pub fn answer_hello(&mut self, deadline: Instant) -> io::Result<()> {
        let mut hello = [0; HELLO_PREFIX.len() + 33];
        self.read(&mut hello, deadline)?;
        let nonce = hello
            .strip_prefix(HELLO_PREFIX.as_bytes())
            .and_then(|line| line.strip_suffix(b"\n"))
            .filter(|nonce| nonce.iter().all(u8::is_ascii_hexdigit))
            .ok_or(io::ErrorKind::InvalidData)?;
        self.write(WELCOME_PREFIX.as_bytes(), deadline)?;
        self.write(nonce, deadline)?;
        self.write(b"\n", deadline)
    }

    pub fn hello(&mut self, nonce: &str, deadline: Instant) -> io::Result<()> {
        if nonce.len() != 32 || !nonce.bytes().all(|byte| byte.is_ascii_hexdigit()) {
            return Err(io::ErrorKind::InvalidInput.into());
        }
        self.write(format!("{HELLO_PREFIX}{nonce}\n").as_bytes(), deadline)?;
        let mut response = [0; WELCOME_PREFIX.len() + 33];
        self.read(&mut response, deadline)?;
        if response != format!("{WELCOME_PREFIX}{nonce}\n").as_bytes() {
            return Err(io::ErrorKind::InvalidData.into());
        }
        Ok(())
    }

    pub fn receive<M: DeserializeOwned>(&mut self, deadline: Instant) -> io::Result<M> {
        let mut header = [0; 4];
        self.read(&mut header, deadline)?;
        let size = u32::from_be_bytes(header) as usize;
        if !(1..=MAX_FRAME).contains(&size) {
            return Err(io::ErrorKind::InvalidData.into());
        }
        let mut data = vec![0; size];
        self.read(&mut data, deadline)?;
        serde_json::from_slice(&data)
            .map_err(|error| io::Error::new(io::ErrorKind::InvalidData, error))
    }

    pub fn send<M: Serialize>(&mut self, message: &M, deadline: Instant) -> io::Result<()> {
        let body = serde_json::to_vec(message)?;
        if body.len() > MAX_FRAME {
            return Err(io::ErrorKind::InvalidInput.into());
        }
        self.write(&(body.len() as u32).to_be_bytes(), deadline)?;
        self.write(&body, deadline)
    }

    pub fn read(&mut self, mut bytes: &mut [u8], deadline: Instant) -> io::Result<()> {
        while !bytes.is_empty() {
            wait(&self.0, PollFlags::IN, deadline)?;
            match self.0.read(bytes) {
                Ok(0) => return Err(io::ErrorKind::UnexpectedEof.into()),
                Ok(n) => bytes = &mut bytes[n..],
                Err(error) if error.kind() == io::ErrorKind::WouldBlock => (),
                Err(error) => return Err(error),
            }
        }
        Ok(())
    }

    pub fn write(&mut self, mut bytes: &[u8], deadline: Instant) -> io::Result<()> {
        while !bytes.is_empty() {
            wait(&self.0, PollFlags::OUT, deadline)?;
            match self.0.write(bytes) {
                Ok(0) => return Err(io::ErrorKind::WriteZero.into()),
                Ok(n) => bytes = &bytes[n..],
                Err(error) if error.kind() == io::ErrorKind::WouldBlock => (),
                Err(error) => return Err(error),
            }
        }
        Ok(())
    }

    pub fn peer_closed(&self) -> io::Result<bool> {
        let mut event = [PollFd::new(&self.0, PollFlags::IN)];
        Ok(poll(&mut event, Some(&Timespec::default()))? > 0)
    }
}

fn wait(fd: &impl AsFd, flags: PollFlags, deadline: Instant) -> io::Result<()> {
    let mut event = [PollFd::new(fd, flags)];
    loop {
        let left = deadline
            .checked_duration_since(Instant::now())
            .filter(|left| !left.is_zero())
            .ok_or(io::ErrorKind::TimedOut)?;
        let timeout = Timespec {
            tv_sec: left.as_secs() as i64,
            tv_nsec: left.subsec_nanos().into(),
        };
        match poll(&mut event, Some(&timeout)) {
            Ok(0) => return Err(io::ErrorKind::TimedOut.into()),
            Ok(_) => return Ok(()),
            Err(rustix::io::Errno::INTR) => (),
            Err(error) => return Err(error.into()),
        }
    }
}
