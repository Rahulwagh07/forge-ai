#[cfg(target_os = "linux")]
fn main() -> Result<(), Box<dyn std::error::Error>> {
    use std::{fs, os::fd::AsRawFd};

    use nix::{
        mount::{MsFlags, mount},
        sys::socket::{
            AddressFamily, Backlog, MsgFlags, SockFlag, SockType, VsockAddr, accept4, bind, listen,
            recv, send, socket,
        },
        unistd::{Gid, Uid, close, setgid, setgroups, setuid},
    };

    // The test image supplies only this init and an empty /proc mount point.
    mount(
        Some("proc"),
        "/proc",
        Some("proc"),
        MsFlags::MS_NOSUID | MsFlags::MS_NODEV | MsFlags::MS_NOEXEC,
        None::<&str>,
    )?;
    let devices = fs::read_to_string("/proc/net/dev")?;
    if devices.lines().skip(2).any(|line| {
        line.split_once(':')
            .is_some_and(|(device, _)| device.trim() != "lo")
    }) {
        return Err("unexpected guest network interface".into());
    }
    if !fs::OpenOptions::new()
        .write(true)
        .create_new(true)
        .open("/writable-root")
        .is_err_and(|error| error.raw_os_error() == Some(nix::libc::EROFS))
    {
        return Err("guest root filesystem is writable".into());
    }

    setgroups(&[])?;
    setgid(Gid::from_raw(65534))?;
    setuid(Uid::from_raw(65534))?;
    assert_outbound_vsock_denied()?;
    let listener = socket(
        AddressFamily::Vsock,
        SockType::Stream,
        SockFlag::SOCK_CLOEXEC,
        None,
    )?;
    bind(listener.as_raw_fd(), &VsockAddr::new(u32::MAX, 4050))?;
    listen(&listener, Backlog::new(4)?)?;

    loop {
        let peer = accept4(listener.as_raw_fd(), SockFlag::SOCK_CLOEXEC)?;
        let reply = (|| -> Option<()> {
            let mut request = [0; 46];
            let mut position = 0;
            while position < request.len() {
                let received = recv(peer, &mut request[position..], MsgFlags::empty()).ok()?;
                if received == 0 {
                    return None;
                }
                position += received;
            }
            let nonce = request
                .strip_prefix(b"FORGE-BOOT/1 ")?
                .strip_suffix(b"\n")?;
            if nonce.len() != 32 || !nonce.iter().all(u8::is_ascii_hexdigit) {
                return None;
            }
            let mut response = b"FORGE-READY/1 ".to_vec();
            response.extend_from_slice(nonce);
            response.push(b'\n');
            let mut remaining = response.as_slice();
            while !remaining.is_empty() {
                let sent = send(peer, remaining, MsgFlags::MSG_NOSIGNAL).ok()?;
                if sent == 0 {
                    return None;
                }
                remaining = &remaining[sent..];
            }
            Some(())
        })();
        close(peer)?;
        // There is no error output channel. Invalid requests get EOF.
        let _ = reply;
    }
}

#[cfg(target_os = "linux")]
fn assert_outbound_vsock_denied() -> Result<(), Box<dyn std::error::Error>> {
    use std::os::fd::{AsFd, AsRawFd};

    use nix::{
        errno::Errno,
        poll::{PollFd, PollFlags, poll},
        sys::socket::{
            AddressFamily, SockFlag, SockType, VsockAddr, connect, getsockopt, socket, sockopt,
        },
    };

    let socket = socket(
        AddressFamily::Vsock,
        SockType::Stream,
        SockFlag::SOCK_CLOEXEC | SockFlag::SOCK_NONBLOCK,
        None,
    )?;
    let address = VsockAddr::new(2, 4051);
    let error = match connect(socket.as_raw_fd(), &address) {
        Err(Errno::EINPROGRESS) => {
            let mut events = [PollFd::new(socket.as_fd(), PollFlags::POLLOUT)];
            if poll(&mut events, 500u16)? == 0 {
                return Err("guest-initiated vsock denial was not observed".into());
            }
            Errno::from_raw(getsockopt(&socket, sockopt::SocketError)?)
        }
        Err(error) => error,
        Ok(()) => return Err("guest-initiated vsock unexpectedly connected".into()),
    };
    if !matches!(error, Errno::ECONNRESET | Errno::ECONNREFUSED) {
        return Err(format!("unexpected guest-initiated vsock outcome: {error}").into());
    }
    Ok(())
}

#[cfg(not(target_os = "linux"))]
fn main() {}
