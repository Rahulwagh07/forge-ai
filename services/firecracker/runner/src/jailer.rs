//! Privileged Firecracker launch service for a dedicated Linux host. The
//! unprivileged runner reaches it through a narrow, peer-checked Unix protocol.

mod cgroup;
mod deadline;
mod host;
mod ipc;

pub use crate::release::Artifact;
pub use host::{GuestImage, HelperConfig, Release};
pub use ipc::JailerHost;

use std::{
    fs::OpenOptions,
    io::{self, Write},
    os::unix::process::CommandExt,
    path::Path,
    process::Command,
};

/// Separate entry point for the root-owned helper binary and its watchdog.
pub fn run_helper(args: &[std::ffi::OsString]) -> io::Result<()> {
    match args {
        [command, config] if command == "serve" => {
            let config = Path::new(config);
            host::trusted(config)?;
            let config = Artifact::open_trusted_config(config, 16 * 1024)?;
            let helper =
                host::Helper::open(serde_json::from_slice(&config)?, std::env::current_exe()?)?;
            ipc::serve(helper)
        }
        [command, guard_cgroup, cgroup, ready, expires] if command == "guard" => {
            let expires = expires
                .to_str()
                .and_then(|deadline| deadline.parse().ok())
                .ok_or_else(|| {
                    io::Error::new(io::ErrorKind::InvalidInput, "invalid watchdog deadline")
                })?;
            join_cgroup(Path::new(guard_cgroup))?;
            deadline::guard(Path::new(cgroup), Path::new(ready), expires)
        }
        [command, cgroup, jailer, args @ ..] if command == "launch" => {
            if !nix::unistd::geteuid().is_root() {
                return Err(io::Error::new(
                    io::ErrorKind::PermissionDenied,
                    "jailer launcher must run as root",
                ));
            }
            // Join before exec. A crash during launch leaves either a process
            // covered by cgroup.kill, or no process able to start the jailer.
            join_cgroup(Path::new(cgroup))?;
            Err(Command::new(jailer).args(args).exec())
        }
        _ => Err(io::Error::new(
            io::ErrorKind::InvalidInput,
            "usage: forge-firecracker-jailer serve CONFIG",
        )),
    }
}

fn join_cgroup(path: &Path) -> io::Result<()> {
    OpenOptions::new()
        .write(true)
        .open(path.join("cgroup.procs"))?
        .write_all(std::process::id().to_string().as_bytes())
}
