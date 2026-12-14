use std::{
    fs::OpenOptions,
    io::{self, Read},
    net::SocketAddr,
    os::unix::fs::{MetadataExt, OpenOptionsExt},
    path::{Path, PathBuf},
    sync::Arc,
};

use axum::Router;
use axum_server::tls_rustls::RustlsConfig;
use rustls::{
    RootCertStore, ServerConfig,
    pki_types::{CertificateDer, PrivateKeyDer, pem::PemObject},
    server::WebPkiClientVerifier,
};
use serde::Deserialize;

#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
pub struct Settings {
    listen: SocketAddr,
    certificate: PathBuf,
    key: PathBuf,
    client_ca: PathBuf,
}

impl Settings {
    pub async fn serve(self, app: Router) -> Result<(), Box<dyn std::error::Error>> {
        if !matches!(self.listen.ip(), std::net::IpAddr::V4(ip) if ip.is_private() || ip.is_loopback())
        {
            return Err(io::Error::other("TLS listener requires a private IPv4 address").into());
        }
        let provider = Arc::new(rustls::crypto::aws_lc_rs::default_provider());
        let mut roots = RootCertStore::empty();
        for cert in CertificateDer::pem_slice_iter(&read_pem(&self.client_ca, false)?) {
            roots.add(cert?)?;
        }
        let clients =
            WebPkiClientVerifier::builder_with_provider(Arc::new(roots), provider.clone())
                .build()?;
        let certs = CertificateDer::pem_slice_iter(&read_pem(&self.certificate, false)?)
            .collect::<Result<Vec<_>, _>>()?;
        let key = PrivateKeyDer::from_pem_slice(&read_pem(&self.key, true)?)?;
        let mut tls = ServerConfig::builder_with_provider(provider)
            .with_protocol_versions(&[&rustls::version::TLS13])?
            .with_client_cert_verifier(clients)
            .with_single_cert(certs, key)?;
        tls.alpn_protocols = vec![b"http/1.1".to_vec()];
        axum_server::bind_rustls(self.listen, RustlsConfig::from_config(Arc::new(tls)))
            .serve(app.into_make_service())
            .await?;
        Ok(())
    }
}

fn read_pem(path: &Path, private: bool) -> io::Result<Vec<u8>> {
    const MAX_PEM: u64 = 32 * 1024;
    if !path.is_absolute() {
        return Err(io::Error::other("TLS files require absolute paths"));
    }
    let file = OpenOptions::new()
        .read(true)
        .custom_flags(nix::libc::O_NOFOLLOW | nix::libc::O_NONBLOCK)
        .open(path)?;
    let meta = file.metadata()?;
    let uid = nix::unistd::geteuid().as_raw();
    if !meta.is_file()
        || (meta.uid() != 0 && meta.uid() != uid)
        || meta.mode() & if private { 0o077 } else { 0o022 } != 0
        || meta.len() > MAX_PEM
    {
        return Err(io::Error::other(
            "TLS file has unsafe ownership, permissions, or size",
        ));
    }
    let mut bytes = Vec::new();
    file.take(MAX_PEM + 1).read_to_end(&mut bytes)?;
    if bytes.is_empty() || bytes.len() as u64 > MAX_PEM {
        return Err(io::Error::other("TLS file has invalid size"));
    }
    Ok(bytes)
}
