use std::{
    fs,
    io::{self, Read},
    path::{Component, Path, PathBuf},
    process::{Child, Command, Stdio},
    time::Instant,
};

use super::{MIB, pause, remaining};

const SYSTEMCTL: &str = "/usr/bin/systemctl";
const SYSTEMD_RUN: &str = "/usr/bin/systemd-run";
const SETPRIV: &str = "/usr/bin/setpriv";
const TASKS_LIMIT: u32 = 32;
const VMM_OVERHEAD_MIB: u32 = 192;
const COMMAND_OUTPUT_LIMIT: u64 = 8 * 1024;

pub(super) struct Scope {
    name: String,
    description: String,
}

impl Scope {
    pub fn new(id: &str) -> Self {
        Self {
            name: format!("forge-fc-{id}.scope"),
            description: format!("Forge KVM proof {id}"),
        }
    }

    pub fn spawn(
        &self,
        dir: &Path,
        api_socket: &str,
        vcpus: u16,
        memory: u32,
        deadline: Instant,
    ) -> io::Result<Child> {
        let duration = remaining(deadline)?;
        let properties = [
            format!("MemoryMax={}", Self::memory_limit(memory)),
            "MemorySwapMax=0".to_owned(),
            format!("CPUQuota={}%", u32::from(vcpus) * 100),
            format!("TasksMax={TASKS_LIMIT}"),
            format!("RuntimeMaxSec={}ms", duration.as_millis().max(1)),
            "TimeoutStopSec=1s".to_owned(),
            "KillMode=control-group".to_owned(),
        ];
        let mut command = Command::new(SYSTEMD_RUN);
        command.args([
            "--user",
            "--scope",
            "--quiet",
            "--unit",
            &self.name,
            "--description",
            &self.description,
        ]);
        for property in properties {
            command.arg("--property").arg(property);
        }
        command
            .arg("--")
            .arg(SETPRIV)
            .arg("--no-new-privs")
            .args(["/usr/bin/env", "--ignore-environment"])
            .arg(dir.join("firecracker"))
            .args([
                "--api-sock",
                api_socket,
                "--id",
                self.name.trim_end_matches(".scope"),
            ])
            .current_dir(dir)
            .stdin(Stdio::null())
            .stdout(Stdio::null())
            .stderr(Stdio::null())
            .spawn()
    }

    pub fn verify_limits(
        &self,
        executable: &Path,
        vcpus: u16,
        memory: u32,
        deadline: Instant,
    ) -> io::Result<()> {
        let cgroup = self
            .cgroup(deadline)?
            .filter(|path| !path.as_os_str().is_empty())
            .ok_or_else(|| io::Error::other("missing VMM cgroup"))?;
        let memory_max = fs::read_to_string(cgroup.join("memory.max"))?;
        let swap_max = fs::read_to_string(cgroup.join("memory.swap.max"))?;
        let pids_max = fs::read_to_string(cgroup.join("pids.max"))?;
        let cpu_max = fs::read_to_string(cgroup.join("cpu.max"))?;
        let (quota, period) = cpu_max
            .trim()
            .split_once(' ')
            .ok_or_else(|| io::Error::other("invalid VMM CPU limit"))?;
        let period = period.parse::<u64>().map_err(io::Error::other)?;
        if memory_max.trim() != Self::memory_limit(memory).to_string()
            || swap_max.trim() != "0"
            || pids_max.trim() != TASKS_LIMIT.to_string()
            || quota.parse::<u64>().ok() != period.checked_mul(u64::from(vcpus))
        {
            return Err(io::Error::other("VMM cgroup limits did not take effect"));
        }
        let pids = fs::read_to_string(cgroup.join("cgroup.procs"))?;
        let vmm_joined = pids
            .lines()
            .filter(|pid| pid.parse::<u32>().is_ok())
            .any(|pid| {
                fs::read_link(Path::new("/proc").join(pid).join("exe"))
                    .as_deref()
                    .ok()
                    == Some(executable)
            });
        if !vmm_joined {
            return Err(io::Error::other("VMM did not enter its cgroup"));
        }
        Ok(())
    }

    pub fn stop(&self, deadline: Instant) -> io::Result<()> {
        let Some(cgroup) = self.cgroup(deadline)? else {
            return Ok(());
        };
        let result = run(
            Command::new(SYSTEMCTL).args(["--user", "stop", &self.name]),
            deadline,
        )?;
        if !result.0 && self.cgroup(deadline)?.is_some() {
            return Err(io::Error::other("systemd could not stop the VMM scope"));
        }
        if cgroup.as_os_str().is_empty() {
            return Ok(());
        }
        loop {
            match fs::read_to_string(cgroup.join("cgroup.events")) {
                Ok(events) if events.lines().any(|line| line == "populated 0") => return Ok(()),
                Ok(_) => pause(deadline)?,
                Err(error) if error.kind() == io::ErrorKind::NotFound => return Ok(()),
                Err(error) => return Err(error),
            }
        }
    }

    fn memory_limit(memory_mib: u32) -> u64 {
        u64::from(memory_mib + VMM_OVERHEAD_MIB) * MIB
    }

    pub(super) fn cgroup(&self, deadline: Instant) -> io::Result<Option<PathBuf>> {
        let (success, output) = run(
            Command::new(SYSTEMCTL).args([
                "--user",
                "show",
                "--no-pager",
                "--property=LoadState,Transient,Description,ControlGroup",
                &self.name,
            ]),
            deadline,
        )?;
        let property = |name: &str| {
            output.lines().find_map(|line| {
                let (key, value) = line.split_once('=')?;
                (key == name).then_some(value)
            })
        };
        if property("LoadState") == Some("not-found") {
            return Ok(None);
        }
        if !success
            || property("Transient") != Some("yes")
            || property("Description") != Some(&self.description)
        {
            return Err(io::Error::other(
                "could not verify ownership of the VMM scope",
            ));
        }
        let path = Path::new(property("ControlGroup").unwrap_or_default());
        if path.as_os_str().is_empty() {
            return Ok(Some(PathBuf::new()));
        }
        let relative = path.strip_prefix("/").map_err(io::Error::other)?;
        if relative.file_name().and_then(|name| name.to_str()) != Some(&self.name)
            || relative
                .components()
                .any(|part| !matches!(part, Component::Normal(_)))
        {
            return Err(io::Error::other("unexpected VMM cgroup path"));
        }
        Ok(Some(Path::new("/sys/fs/cgroup").join(relative)))
    }
}

fn run(command: &mut Command, deadline: Instant) -> io::Result<(bool, String)> {
    remaining(deadline)?;
    let mut child = command
        .stdin(Stdio::null())
        .stderr(Stdio::null())
        .stdout(Stdio::piped())
        .spawn()?;
    let result = loop {
        if let Some(status) = child.try_wait()? {
            break status;
        }
        if let Err(error) = pause(deadline) {
            let _ = child.kill();
            let _ = child.wait();
            return Err(error);
        }
    };
    let mut output = String::new();
    child
        .stdout
        .take()
        .ok_or_else(|| io::Error::other("missing systemd output"))?
        .take(COMMAND_OUTPUT_LIMIT + 1)
        .read_to_string(&mut output)?;
    if output.len() as u64 > COMMAND_OUTPUT_LIMIT {
        return Err(io::Error::other("systemd output exceeded limit"));
    }
    Ok((result.success(), output))
}
