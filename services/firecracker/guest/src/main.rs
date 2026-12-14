#[cfg(target_os = "linux")]
mod agent;
#[cfg(target_os = "linux")]
mod command;
#[cfg(target_os = "linux")]
mod files;

#[cfg(target_os = "linux")]
fn main() -> std::io::Result<()> {
    let mut args = std::env::args_os().skip(1);
    match args.next() {
        Some(mode) if mode == "--run" => command::enter(args),
        None => agent::serve(),
        _ => Err(std::io::ErrorKind::InvalidInput.into()),
    }
}

#[cfg(not(target_os = "linux"))]
fn main() {}
