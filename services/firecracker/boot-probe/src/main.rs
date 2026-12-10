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

    setgroups(&[])?;
    setgid(Gid::from_raw(65534))?;
    setuid(Uid::from_raw(65534))?;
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

#[cfg(not(target_os = "linux"))]
fn main() {}
