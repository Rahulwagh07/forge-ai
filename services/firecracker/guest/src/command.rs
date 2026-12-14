use std::{
    ffi::OsString,
    fs,
    io::{self, Read},
    os::{
        fd::AsFd,
        unix::process::{CommandExt, ExitStatusExt},
    },
    path::{Path, PathBuf},
    process::{Child, Command, ExitStatus, Stdio},
    sync::atomic::{AtomicBool, Ordering},
    thread,
    time::{Duration, Instant},
};

use forge_firecracker_protocol::guest::{
    Channel, Frame, MAX_CHUNK, MAX_COMMAND_MS, MAX_OUTPUT, Outcome,
};
use nix::{
    sys::wait::{WaitPidFlag, WaitStatus, waitpid},
    unistd::{Gid, Uid, geteuid, setgid, setgroups, setuid},
};
use rustix::{
    fs::{OFlags, fcntl_getfl, fcntl_setfl},
    thread::set_no_new_privs,
};
use uuid::Uuid;

use crate::agent::{CGROUPS, COMMAND_UID, Connection, IDLE_IO, WORKSPACE, reply};

pub(crate) fn job_path(id: Uuid) -> PathBuf {
    Path::new(CGROUPS).join(id.simple().to_string())
}

pub(crate) fn enter(mut args: impl Iterator<Item = OsString>) -> io::Result<()> {
    if !geteuid().is_root() {
        return Err(io::ErrorKind::PermissionDenied.into());
    }
    let id = args
        .next()
        .and_then(|arg| arg.to_str().and_then(|id| Uuid::parse_str(id).ok()))
        .ok_or(io::ErrorKind::InvalidInput)?;
    let program = args.next().ok_or(io::ErrorKind::InvalidInput)?;
    fs::write(
        job_path(id).join("cgroup.procs"),
        std::process::id().to_string(),
    )?;
    setgroups(&[])?;
    setgid(Gid::from_raw(COMMAND_UID))?;
    setuid(Uid::from_raw(COMMAND_UID))?;
    set_no_new_privs(true)?;
    Err(Command::new(program)
        .args(args)
        .current_dir(WORKSPACE)
        .env_clear()
        .env("PATH", "/usr/bin:/bin")
        .env("HOME", WORKSPACE)
        .exec())
}

pub(crate) fn execute(
    peer: &mut Connection,
    id: Uuid,
    argv: Vec<String>,
    timeout_ms: u64,
    cancelled: &AtomicBool,
) -> io::Result<Frame> {
    if argv.is_empty()
        || argv.len() > 128
        || !Path::new(&argv[0]).is_absolute()
        || argv.iter().any(|arg| arg.contains('\0'))
        || argv.iter().map(String::len).sum::<usize>() > 8192
        || !(1..=MAX_COMMAND_MS).contains(&timeout_ms)
    {
        return Err(io::ErrorKind::InvalidInput.into());
    }
    let path = job_path(id);
    fs::create_dir(&path)?;
    let result = (|| {
        fs::write(path.join("pids.max"), "64")?;
        Command::new("/forge-agent")
            .arg("--run")
            .arg(id.simple().to_string())
            .args(argv)
            .env_clear()
            .stdin(Stdio::null())
            .stdout(Stdio::piped())
            .stderr(Stdio::piped())
            .spawn()
    })();
    let mut child = match result {
        Ok(child) => child,
        Err(error) => {
            fs::remove_dir(path)?;
            return Err(error);
        }
    };
    let result = stream(
        peer,
        &mut child,
        &path,
        cancelled,
        Instant::now() + Duration::from_millis(timeout_ms),
    );
    let status = cleanup(&path, &mut child)?;
    let (outcome, truncated) = result?;
    Ok(Frame::Exit {
        code: status.code(),
        signal: status.signal(),
        outcome,
        truncated,
    })
}

fn stream(
    peer: &mut Connection,
    child: &mut Child,
    path: &Path,
    cancelled: &AtomicBool,
    deadline: Instant,
) -> io::Result<(Outcome, bool)> {
    let mut stdout = child.stdout.take().ok_or(io::ErrorKind::BrokenPipe)?;
    let mut stderr = child.stderr.take().ok_or(io::ErrorKind::BrokenPipe)?;
    nonblocking(&stdout)?;
    nonblocking(&stderr)?;
    reply(peer, Frame::Started)?;
    let (mut remaining, mut truncated) = (MAX_OUTPUT, false);
    let mut exited = false;
    loop {
        if cancelled.load(Ordering::Acquire) {
            return Ok((Outcome::Cancelled, truncated));
        }
        if Instant::now() >= deadline {
            return Ok((Outcome::TimedOut, truncated));
        }
        if peer.peer_closed()? {
            return Err(io::ErrorKind::ConnectionAborted.into());
        }
        if !exited && child.try_wait()?.is_some() {
            fs::write(path.join("cgroup.kill"), "1")?;
            exited = true;
        }
        let mut drained = true;
        for (pipe, channel) in [
            (&mut stdout as &mut dyn Read, Channel::Stdout),
            (&mut stderr, Channel::Stderr),
        ] {
            let mut bytes = [0; MAX_CHUNK];
            let count = match pipe.read(&mut bytes) {
                Ok(count) => count,
                Err(error) if error.kind() == io::ErrorKind::WouldBlock => 0,
                Err(error) => return Err(error),
            };
            drained &= count == 0;
            let deliver = count.min(remaining);
            remaining -= deliver;
            truncated |= deliver < count;
            if deliver > 0 {
                peer.send(
                    &Frame::Output {
                        channel,
                        data: bytes[..deliver].to_vec(),
                    },
                    (Instant::now() + IDLE_IO).min(deadline),
                )?;
            }
        }
        if exited && drained {
            return Ok((Outcome::Exited, truncated));
        }
        if drained {
            thread::sleep(Duration::from_millis(5));
        }
    }
}

fn nonblocking(pipe: &impl AsFd) -> io::Result<()> {
    fcntl_setfl(pipe, fcntl_getfl(pipe)? | OFlags::NONBLOCK)?;
    Ok(())
}

fn cleanup(path: &Path, child: &mut Child) -> io::Result<ExitStatus> {
    if child.try_wait()?.is_none() {
        child.kill()?;
    }
    fs::write(path.join("cgroup.kill"), "1")?;
    let deadline = Instant::now() + Duration::from_secs(2);
    let status = loop {
        if let Some(status) = child.try_wait()? {
            break status;
        }
        check_cleanup_time(deadline)?;
    };
    while !fs::read_to_string(path.join("cgroup.events"))?
        .lines()
        .any(|line| line == "populated 0")
    {
        check_cleanup_time(deadline)?;
    }
    while let Ok(WaitStatus::Exited(..) | WaitStatus::Signaled(..)) =
        waitpid(None, Some(WaitPidFlag::WNOHANG))
    {}
    fs::remove_dir(path)?;
    Ok(status)
}

fn check_cleanup_time(deadline: Instant) -> io::Result<()> {
    if Instant::now() >= deadline {
        return Err(io::ErrorKind::TimedOut.into());
    }
    thread::sleep(Duration::from_millis(5));
    Ok(())
}
