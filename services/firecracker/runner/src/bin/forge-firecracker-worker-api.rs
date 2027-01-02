#[cfg(target_os = "linux")]
mod worker_api_tls;

#[cfg(target_os = "linux")]
#[tokio::main(flavor = "current_thread")]
async fn main() -> Result<(), Box<dyn std::error::Error>> {
    use std::{
        fs,
        io::{self, Read},
        os::unix::{
            fs::{FileTypeExt, MetadataExt, PermissionsExt},
            net::UnixStream,
        },
        path::PathBuf,
        sync::Arc,
        time::{Duration, Instant},
    };

    use ed25519_dalek::VerifyingKey;
    use forge_firecracker_protocol::control::{Resources, RunnerBoot};
    use forge_firecracker_runner::{Runner, RunnerConfig, attempt_router, jailer::JailerHost};
    use serde::Deserialize;

    #[derive(Deserialize)]
    #[serde(deny_unknown_fields)]
    struct Settings {
        boot: RunnerBoot,
        worker_key: [u8; 32],
        #[serde(default)]
        drain_key: Option<[u8; 32]>,
        release_sha256: [u8; 32],
        capacity: Resources,
        socket: PathBuf,
        tls: Option<worker_api_tls::Settings>,
        journal: PathBuf,
        jailer_socket: PathBuf,
    }

    let uid = nix::unistd::geteuid();
    if uid.is_root() {
        return Err(io::Error::new(
            io::ErrorKind::PermissionDenied,
            "worker API must run unprivileged",
        )
        .into());
    }
    let mut args = std::env::args_os();
    let _ = args.next();
    let path = args
        .next()
        .filter(|_| args.next().is_none())
        .ok_or_else(|| {
            io::Error::new(
                io::ErrorKind::InvalidInput,
                "expected one configuration path",
            )
        })?;
    let mut bytes = Vec::new();
    fs::File::open(path)?.take(16_385).read_to_end(&mut bytes)?;
    if bytes.len() > 16_384 {
        return Err(io::Error::new(
            io::ErrorKind::InvalidInput,
            "worker API configuration exceeds limit",
        )
        .into());
    }
    let config: Settings = serde_json::from_slice(&bytes)?;
    let parent = config.socket.parent().ok_or_else(|| {
        io::Error::new(
            io::ErrorKind::InvalidInput,
            "worker API socket requires a parent",
        )
    })?;
    let directory = parent.symlink_metadata()?;
    if !directory.is_dir()
        || directory.uid() != uid.as_raw()
        || directory.permissions().mode() & 0o077 != 0
    {
        return Err(io::Error::new(
            io::ErrorKind::PermissionDenied,
            "worker API socket directory must be private",
        )
        .into());
    }
    let host = JailerHost::new(config.jailer_socket);
    host.check_release(
        config.boot,
        config.release_sha256,
        // The jailer may build a clean template before opening its socket.
        Instant::now() + Duration::from_secs(40),
    )?;
    let runner = Runner::open(
        &config.journal,
        RunnerConfig {
            boot: config.boot,
            worker_key: VerifyingKey::from_bytes(&config.worker_key)?,
            drain_key: config
                .drain_key
                .as_ref()
                .map(VerifyingKey::from_bytes)
                .transpose()?,
            release_sha256: config.release_sha256,
            capacity: config.capacity,
        },
        host,
    )?;
    match config.socket.symlink_metadata() {
        Ok(metadata)
            if metadata.file_type().is_socket()
                && metadata.uid() == uid.as_raw()
                && matches!(UnixStream::connect(&config.socket), Err(error) if error.kind() == io::ErrorKind::ConnectionRefused) =>
        {
            fs::remove_file(&config.socket)?;
        }
        Err(error) if error.kind() == io::ErrorKind::NotFound => (),
        _ => {
            return Err(io::Error::new(
                io::ErrorKind::AddrInUse,
                "worker API socket already owned",
            )
            .into());
        }
    }
    let server = tokio::net::UnixListener::bind(&config.socket)?;
    fs::set_permissions(&config.socket, fs::Permissions::from_mode(0o600))?;
    runner.recover(Instant::now() + Duration::from_secs(25))?;
    let app = attempt_router(Arc::new(runner));
    if let Some(tls) = config.tls {
        tokio::select! {
            result = tls.serve(app.clone()) => result?,
            result = axum::serve(server, app) => result?,
        }
    } else {
        axum::serve(server, app).await?;
    }
    Ok(())
}

#[cfg(not(target_os = "linux"))]
fn main() {}
