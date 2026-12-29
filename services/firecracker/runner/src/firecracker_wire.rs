use std::{
    io::{self, Read, Write},
    os::unix::net::UnixStream,
    path::Path,
    time::{Duration, Instant},
};

use forge_firecracker_protocol::guest::{Frame, Outcome};
use serde_json::Value;
use uuid::Uuid;

use crate::{guest::GuestClient, release::remaining};

const MAX_API_HEADERS: usize = 4096;
const MAX_API_ERROR: usize = 1024;
const MAX_VSOCK_REPLY: usize = 64;
const PROBE_TIMEOUT: Duration = Duration::from_millis(150);

pub(crate) fn put(socket: &Path, route: &str, body: &Value, deadline: Instant) -> io::Result<()> {
    request(socket, "PUT", route, body, deadline)
}

#[cfg(test)]
#[path = "startup_benchmark.rs"]
mod startup_benchmark;

pub(crate) fn request(
    socket: &Path,
    method: &str,
    route: &str,
    body: &Value,
    deadline: Instant,
) -> io::Result<()> {
    remaining(deadline)?;
    let mut stream = UnixStream::connect(socket)?;
    let body = serde_json::to_vec(body)?;
    let header = format!(
        "{method} {route} HTTP/1.1\r\nHost: localhost\r\nContent-Type: application/json\r\nContent-Length: {}\r\n\r\n",
        body.len()
    );
    write(&mut stream, header.as_bytes(), deadline)?;
    write(&mut stream, &body, deadline)?;
    let headers = read_until(&mut stream, b"\r\n\r\n", MAX_API_HEADERS, deadline)?;
    let headers = std::str::from_utf8(&headers).map_err(io::Error::other)?;
    let mut lines = headers.split("\r\n");
    let status = lines
        .next()
        .ok_or_else(|| io::Error::other("missing VMM HTTP status"))?;
    if status.split(' ').nth(1) == Some("204") {
        return Ok(());
    }
    let length = lines
        .filter_map(|line| line.split_once(':'))
        .find_map(|(name, value)| {
            name.eq_ignore_ascii_case("Content-Length")
                .then(|| value.trim().parse::<usize>().ok())
                .flatten()
        })
        .unwrap_or_default()
        .min(MAX_API_ERROR);
    let mut detail = vec![0; length];
    for byte in &mut detail {
        stream.set_read_timeout(Some(remaining(deadline)?))?;
        stream.read_exact(std::slice::from_mut(byte))?;
    }
    Err(io::Error::other(format!(
        "Firecracker rejected {route}: {status} {}",
        String::from_utf8_lossy(&detail)
    )))
}

pub(crate) fn wait_for_snapshot(guest: &Path, deadline: Instant) -> io::Result<()> {
    let client = GuestClient::new(guest.to_owned());
    let mut command = client.execute(
        Uuid::new_v4(),
        vec![
            "/bin/sh".into(),
            "-c".into(),
            r#"while read -r uptime idle < /proc/uptime; do
                 case "$uptime" in
                   0.*) /bin/busybox sleep 0.05 || exit 1 ;;
                   [1-9]*) exit 0 ;;
                   *) exit 1 ;;
                 esac
               done
               exit 1"#
                .into(),
        ],
        2000,
        deadline,
    )?;
    match command.next(deadline)? {
        Some(Frame::Exit {
            code: Some(0),
            outcome: Outcome::Exited,
            truncated: false,
            ..
        }) => Ok(()),
        _ => Err(io::Error::other("guest did not reach snapshot uptime")),
    }
}

pub(crate) fn probe(socket: &Path, deadline: Instant) -> io::Result<()> {
    let deadline = deadline.min(Instant::now() + PROBE_TIMEOUT);
    let stream = connect_guest(socket, deadline)?;
    forge_firecracker_protocol::guest::wire::Socket::new(stream)?
        .hello(&Uuid::new_v4().simple().to_string(), deadline)
}

pub(crate) fn connect_guest(socket: &Path, deadline: Instant) -> io::Result<UnixStream> {
    remaining(deadline)?;
    let mut stream = UnixStream::connect(socket)?;
    let port = forge_firecracker_protocol::guest::PORT;
    write(
        &mut stream,
        format!("CONNECT {port}\n").as_bytes(),
        deadline,
    )?;
    let response = read_until(&mut stream, b"\n", MAX_VSOCK_REPLY, deadline)?;
    let port = response
        .strip_prefix(b"OK ")
        .and_then(|value| value.strip_suffix(b"\n"));
    if port
        .and_then(|value| std::str::from_utf8(value).ok())
        .and_then(|value| value.parse::<u32>().ok())
        .filter(|port| *port > 0)
        .is_none()
    {
        return Err(io::Error::new(
            io::ErrorKind::InvalidData,
            "invalid Firecracker vsock response",
        ));
    }
    Ok(stream)
}

fn read_until(
    stream: &mut UnixStream,
    end: &[u8],
    limit: usize,
    deadline: Instant,
) -> io::Result<Vec<u8>> {
    let mut buffer = Vec::new();
    while buffer.len() < limit {
        stream.set_read_timeout(Some(remaining(deadline)?))?;
        let mut byte = [0];
        stream.read_exact(&mut byte)?;
        buffer.push(byte[0]);
        if buffer.ends_with(end) {
            return Ok(buffer);
        }
    }
    Err(io::Error::new(
        io::ErrorKind::InvalidData,
        "socket frame exceeded its limit",
    ))
}

fn write(stream: &mut UnixStream, mut bytes: &[u8], deadline: Instant) -> io::Result<()> {
    while !bytes.is_empty() {
        stream.set_write_timeout(Some(remaining(deadline)?))?;
        let count = stream.write(bytes)?;
        if count == 0 {
            return Err(io::ErrorKind::WriteZero.into());
        }
        bytes = &bytes[count..];
    }
    Ok(())
}
