use std::{
    fs::File,
    io::{self, Read, Write},
    os::unix::fs::MetadataExt,
    path::Path,
    sync::atomic::{AtomicBool, Ordering},
    time::{Duration, Instant},
};

use forge_firecracker_protocol::guest::{Frame, MAX_CHUNK, MAX_FILE};
use nix::unistd::{Gid, Uid, fchown};
use rustix::fs::{AtFlags, Mode, OFlags, ResolveFlags, openat, openat2, renameat, unlinkat};
use uuid::Uuid;

use crate::agent::{COMMAND_UID, Connection, IDLE_IO, STAGING, WORKSPACE};

const CONFINEMENT: ResolveFlags = ResolveFlags::BENEATH
    .union(ResolveFlags::NO_SYMLINKS)
    .union(ResolveFlags::NO_XDEV);
const FILE_TIME: Duration = Duration::from_secs(20);

pub(crate) fn upload(
    peer: &mut Connection,
    id: Uuid,
    path: &str,
    size: u64,
    cancelled: &AtomicBool,
) -> io::Result<Frame> {
    if size > MAX_FILE {
        return Err(io::ErrorKind::InvalidInput.into());
    }
    let (directory, name) = parent(path)?;
    match checked_file(&directory, name) {
        Ok(_) => (),
        Err(error) if error.kind() == io::ErrorKind::NotFound => (),
        Err(error) => return Err(error),
    }
    let staging = File::open(STAGING)?;
    let temporary = id.simple().to_string();
    let mut file = File::from(openat(
        &staging,
        &temporary,
        OFlags::WRONLY | OFlags::CREATE | OFlags::EXCL | OFlags::CLOEXEC,
        Mode::RUSR | Mode::WUSR,
    )?);
    let deadline = Instant::now() + FILE_TIME;
    let outcome = (|| {
        peer.send(&Frame::Started, io_deadline(deadline, cancelled)?)?;
        let mut left = size;
        while left > 0 {
            let Frame::Data { bytes } = peer.receive(io_deadline(deadline, cancelled)?)? else {
                return Err(io::ErrorKind::InvalidInput.into());
            };
            if bytes.is_empty() || bytes.len() > MAX_CHUNK || bytes.len() as u64 > left {
                return Err(io::ErrorKind::InvalidInput.into());
            }
            file.write_all(&bytes)?;
            left -= bytes.len() as u64;
        }
        if !matches!(
            peer.receive::<Frame>(io_deadline(deadline, cancelled)?)?,
            Frame::Done
        ) {
            return Err(io::ErrorKind::InvalidInput.into());
        }
        fchown(
            &file,
            Some(Uid::from_raw(COMMAND_UID)),
            Some(Gid::from_raw(COMMAND_UID)),
        )?;
        renameat(&staging, &temporary, &directory, name)?;
        Ok(Frame::Done)
    })();
    if outcome.is_err() {
        unlinkat(&staging, &temporary, AtFlags::empty())?;
    }
    outcome
}

pub(crate) fn download(
    peer: &mut Connection,
    path: &str,
    cancelled: &AtomicBool,
) -> io::Result<Frame> {
    let (directory, name) = parent(path)?;
    let mut file = checked_file(&directory, name)?;
    let size = file.metadata()?.len();
    if size > MAX_FILE {
        return Err(io::ErrorKind::InvalidInput.into());
    }
    let deadline = Instant::now() + FILE_TIME;
    peer.send(&Frame::File { size }, io_deadline(deadline, cancelled)?)?;
    let mut left = size as usize;
    let mut buffer = [0; MAX_CHUNK];
    while left > 0 {
        let count = left.min(buffer.len());
        file.read_exact(&mut buffer[..count])?;
        peer.send(
            &Frame::Data {
                bytes: buffer[..count].to_vec(),
            },
            io_deadline(deadline, cancelled)?,
        )?;
        left -= count;
    }
    Ok(Frame::Done)
}

fn parent(path: &str) -> io::Result<(File, &str)> {
    if path.len() > 1024
        || path.contains('\0')
        || path
            .split('/')
            .any(|part| part.is_empty() || matches!(part, "." | ".."))
    {
        return Err(io::ErrorKind::InvalidInput.into());
    }
    let (parent, name) = path.rsplit_once('/').unwrap_or((".", path));
    let root = File::open(Path::new(WORKSPACE))?;
    let directory = openat2(
        &root,
        parent,
        OFlags::RDONLY | OFlags::DIRECTORY | OFlags::CLOEXEC,
        Mode::empty(),
        CONFINEMENT,
    )
    .map_err(file_error)?;
    Ok((File::from(directory), name))
}

fn checked_file(directory: &File, name: &str) -> io::Result<File> {
    let flags = OFlags::RDONLY | OFlags::CLOEXEC | OFlags::NONBLOCK;
    let file = File::from(
        openat2(directory, name, flags, Mode::empty(), CONFINEMENT).map_err(file_error)?,
    );
    let metadata = file.metadata()?;
    if !metadata.is_file() || metadata.nlink() != 1 {
        return Err(io::ErrorKind::InvalidInput.into());
    }
    Ok(file)
}

fn file_error(error: rustix::io::Errno) -> io::Error {
    match error {
        rustix::io::Errno::LOOP | rustix::io::Errno::XDEV | rustix::io::Errno::NOTDIR => {
            io::ErrorKind::InvalidInput.into()
        }
        _ => error.into(),
    }
}

fn io_deadline(deadline: Instant, cancelled: &AtomicBool) -> io::Result<Instant> {
    if cancelled.load(Ordering::Acquire) {
        return Err(io::ErrorKind::Interrupted.into());
    }
    Ok(deadline.min(Instant::now() + IDLE_IO))
}
