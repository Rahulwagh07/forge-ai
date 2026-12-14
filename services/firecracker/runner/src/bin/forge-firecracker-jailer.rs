#[cfg(target_os = "linux")]
fn main() -> std::io::Result<()> {
    forge_firecracker_runner::jailer::run_helper(&std::env::args_os().skip(1).collect::<Vec<_>>())
}

#[cfg(not(target_os = "linux"))]
fn main() {
    eprintln!("the firecracker jailer helper requires linux");
    std::process::exit(1);
}
