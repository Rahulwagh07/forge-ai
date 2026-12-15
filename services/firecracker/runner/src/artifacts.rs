//! Signed guest manifests and an atomically published, bounded local cache.
use std::{
    fs::{self, File, OpenOptions},
    io::{self, Read, Write},
    os::unix::fs::{DirBuilderExt, MetadataExt, OpenOptionsExt, PermissionsExt},
    path::{Path, PathBuf},
    time::{Duration, Instant},
};

use ed25519_dalek::{Signature, VerifyingKey};
use nix::{libc, unistd::geteuid};
use serde::{Deserialize, Serialize};
use sha2::{Digest, Sha256};

use crate::release::{Artifact, MIB};

pub const MAX_MANIFEST_BYTES: usize = 16 * 1024;
const DOMAIN: &[u8] = b"forge-firecracker-guest-manifest-v1\0";
const RETAINED_RELEASES: usize = 2;
const MANIFEST: &str = "manifest.json";
const SIGNATURE: &str = "manifest.sig";
const KERNEL: &str = "vmlinux";
const ROOTFS: &str = "rootfs.ext4";
const MAX_KERNEL: u64 = 64 * MIB;
const MAX_ROOTFS: u64 = 512 * MIB;

#[derive(Clone, Deserialize, Serialize)]
#[serde(deny_unknown_fields)]
pub struct Selection {
    pub directory: PathBuf,
    pub manifest_sha256: [u8; 32],
    pub verification_key: [u8; 32],
}

#[derive(Clone, Deserialize, Serialize)]
#[serde(deny_unknown_fields)]
pub struct Manifest {
    pub version: u16,
    pub architecture: String,
    pub protocol_version: u16,
    pub firecracker_version: String,
    pub source_revision: String,
    pub kernel: Object,
    pub rootfs: Object,
    pub sbom: Object,
    pub provenance: Object,
}

#[derive(Clone, Deserialize, Serialize)]
#[serde(deny_unknown_fields)]
pub struct Object {
    pub sha256: [u8; 32],
    pub bytes: u64,
    pub version_id: String,
}

impl Object {
    pub fn key(&self) -> String {
        format!("artifacts/sha256/{}", hex::encode(self.sha256))
    }

    fn validate(&self, max_bytes: u64) -> io::Result<()> {
        if !(1..=max_bytes).contains(&self.bytes)
            || self.version_id.is_empty()
            || self.version_id == "null"
            || self.version_id.len() > 1024
            || !self.version_id.bytes().all(|byte| byte.is_ascii_graphic())
        {
            return Err(invalid("artifact size or S3 version is invalid"));
        }
        Ok(())
    }
}

impl Manifest {
    fn validate(&self) -> io::Result<()> {
        if self.version != 1
            || self.architecture != "x86_64"
            || std::env::consts::ARCH != "x86_64"
            || self.protocol_version != forge_firecracker_protocol::control::VERSION
            || self.firecracker_version != "1.18.0"
            || self.source_revision.len() != 40
            || !self
                .source_revision
                .bytes()
                .all(|byte| byte.is_ascii_hexdigit())
        {
            return Err(invalid("incompatible guest release manifest"));
        }
        self.kernel.validate(MAX_KERNEL)?;
        self.rootfs.validate(MAX_ROOTFS)?;
        self.sbom.validate(MAX_MANIFEST_BYTES as u64 * 64)?;
        self.provenance.validate(MAX_MANIFEST_BYTES as u64 * 64)
    }
}

pub struct CachedGuest {
    pub kernel: Artifact,
    pub rootfs: Artifact,
}

/// Exact signing input for an offline Ed25519 signer.
pub fn signing_input(manifest: &[u8]) -> io::Result<Vec<u8>> {
    if manifest.len() > MAX_MANIFEST_BYTES {
        return Err(invalid("guest manifest exceeds size limit"));
    }
    let decoded: Manifest = serde_json::from_slice(manifest)?;
    decoded.validate()?;
    Ok([DOMAIN, manifest].concat())
}

pub fn verify(selection: &Selection, manifest: &[u8], signature: &[u8]) -> io::Result<Manifest> {
    if Sha256::digest(manifest).as_slice() != selection.manifest_sha256 {
        return Err(invalid("guest manifest digest mismatch"));
    }
    let key = VerifyingKey::from_bytes(&selection.verification_key).map_err(io::Error::other)?;
    let signature = Signature::from_slice(signature).map_err(io::Error::other)?;
    if manifest.len() > MAX_MANIFEST_BYTES {
        return Err(invalid("guest manifest exceeds size limit"));
    }
    key.verify_strict(&[DOMAIN, manifest].concat(), &signature)
        .map_err(|_| invalid("guest manifest signature is invalid"))?;
    let parsed: Manifest = serde_json::from_slice(manifest)?;
    parsed.validate()?;
    Ok(parsed)
}

pub fn read_signed(manifest: &Path, signature: &Path) -> io::Result<(Vec<u8>, Vec<u8>)> {
    Ok((
        read_regular(manifest, MAX_MANIFEST_BYTES)?,
        read_regular(signature, 64)?,
    ))
}

pub fn install(
    selection: &Selection,
    manifest: &[u8],
    signature: &[u8],
    source: &Path,
) -> io::Result<CachedGuest> {
    let manifest_data = verify(selection, manifest, signature)?;
    private_directory(&selection.directory)?;
    let lock = OpenOptions::new()
        .read(true)
        .write(true)
        .create(true)
        .truncate(false)
        .custom_flags(libc::O_NOFOLLOW)
        .mode(0o600)
        .open(selection.directory.join("install.lock"))?;
    lock.lock()?;
    let entry = entry_path(selection);
    if entry.try_exists()? {
        return load(selection);
    }
    let staging = selection.directory.join(".staging");
    match fs::remove_dir_all(&staging) {
        Ok(()) => (),
        Err(error) if error.kind() == io::ErrorKind::NotFound => (),
        Err(error) => return Err(error),
    }
    let mut releases = 0;
    for installed in fs::read_dir(&selection.directory)? {
        let installed = installed?;
        if installed.file_name() == "install.lock" {
            continue;
        }
        let name = installed.file_name();
        if !installed.file_type()?.is_dir()
            || !name.to_str().is_some_and(|name| {
                name.len() == 64 && name.bytes().all(|byte| byte.is_ascii_hexdigit())
            })
        {
            return Err(invalid("unexpected artifact cache entry"));
        }
        releases += 1;
    }
    if releases >= RETAINED_RELEASES {
        return Err(io::Error::other(
            "guest cache is full; retire an inactive release before installing",
        ));
    }
    fs::DirBuilder::new().mode(0o700).create(&staging)?;
    let result = (|| {
        let deadline = Instant::now() + Duration::from_secs(120);
        for (name, asset) in [
            (KERNEL, &manifest_data.kernel),
            (ROOTFS, &manifest_data.rootfs),
        ] {
            let object = Artifact {
                source: source.join(name),
                sha256: asset.sha256,
            };
            let destination = staging.join(name);
            object.stage(&destination, asset.bytes, 0o444, deadline)?;
            let file = File::open(&destination)?;
            if file.metadata()?.len() != asset.bytes {
                return Err(invalid("artifact size differs from signed manifest"));
            }
            file.sync_all()?;
        }
        persist(&staging.join(MANIFEST), manifest)?;
        persist(&staging.join(SIGNATURE), signature)?;
        File::open(&staging)?.sync_all()?;
        fs::rename(&staging, &entry)?;
        File::open(&selection.directory)?.sync_all()?;
        Ok(())
    })();
    if result.is_err() {
        let _ = fs::remove_dir_all(&staging);
    }
    result?;
    load(selection)
}

pub fn load(selection: &Selection) -> io::Result<CachedGuest> {
    private_directory(&selection.directory)?;
    let entry = entry_path(selection);
    private_directory(&entry)?;
    let (manifest, signature) = read_signed(&entry.join(MANIFEST), &entry.join(SIGNATURE))?;
    let manifest = verify(selection, &manifest, &signature)?;
    let verify = |name, object: Object| -> io::Result<Artifact> {
        let source = entry.join(name);
        let file = open_regular(&source)?;
        let metadata = file.metadata()?;
        if metadata.uid() != geteuid().as_raw()
            || metadata.permissions().mode() & 0o222 != 0
            || metadata.len() != object.bytes
        {
            return Err(invalid("cached artifact owner, mode, or size mismatch"));
        }
        let mut hashed = Sha256::new();
        io::copy(&mut file.take(object.bytes + 1), &mut hashed)?;
        if hashed.finalize().as_slice() != object.sha256 {
            return Err(invalid("cached artifact digest mismatch"));
        }
        Ok(Artifact {
            source,
            sha256: object.sha256,
        })
    };
    Ok(CachedGuest {
        kernel: verify(KERNEL, manifest.kernel)?,
        rootfs: verify(ROOTFS, manifest.rootfs)?,
    })
}

fn entry_path(selection: &Selection) -> PathBuf {
    selection
        .directory
        .join(hex::encode(selection.manifest_sha256))
}

fn private_directory(path: &Path) -> io::Result<()> {
    let metadata = path.symlink_metadata()?;
    if !metadata.is_dir()
        || metadata.uid() != geteuid().as_raw()
        || metadata.permissions().mode() & 0o077 != 0
    {
        return Err(invalid(
            "guest cache directory must be private and owner-controlled",
        ));
    }
    Ok(())
}

fn open_regular(path: &Path) -> io::Result<File> {
    let file = OpenOptions::new()
        .read(true)
        .custom_flags(libc::O_NOFOLLOW | libc::O_NONBLOCK)
        .open(path)?;
    if !file.metadata()?.is_file() {
        return Err(invalid("expected a regular artifact file"));
    }
    Ok(file)
}

fn read_regular(path: &Path, max: usize) -> io::Result<Vec<u8>> {
    let mut bytes = Vec::new();
    open_regular(path)?
        .take(max as u64 + 1)
        .read_to_end(&mut bytes)?;
    if bytes.len() > max {
        return Err(invalid("manifest input exceeds size limit"));
    }
    Ok(bytes)
}

fn persist(path: &Path, bytes: &[u8]) -> io::Result<()> {
    let mut file = OpenOptions::new()
        .write(true)
        .create_new(true)
        .mode(0o444)
        .open(path)?;
    file.write_all(bytes)?;
    file.sync_all()
}

fn invalid(message: &'static str) -> io::Error {
    io::Error::new(io::ErrorKind::InvalidData, message)
}

#[cfg(test)]
mod tests {
    use super::*;
    use ed25519_dalek::{Signer, SigningKey};
    use tempfile::{Builder, TempDir};

    fn directory() -> TempDir {
        Builder::new()
            .permissions(fs::Permissions::from_mode(0o700))
            .tempdir()
            .unwrap()
    }

    fn signed(root: &Path, revision: char) -> (Selection, Vec<u8>, [u8; 64]) {
        let signer = SigningKey::from_bytes(&[7; 32]);
        let object = |bytes: &[u8]| Object {
            sha256: Sha256::digest(bytes).into(),
            bytes: bytes.len() as u64,
            version_id: "immutable-test-version".into(),
        };
        let manifest = serde_json::to_vec(&Manifest {
            version: 1,
            architecture: "x86_64".into(),
            protocol_version: 1,
            firecracker_version: "1.18.0".into(),
            source_revision: revision.to_string().repeat(40),
            kernel: object(b"kernel"),
            rootfs: object(b"rootfs"),
            sbom: object(b"sbom"),
            provenance: object(b"provenance"),
        })
        .unwrap();
        let signature = signer.sign(&signing_input(&manifest).unwrap()).to_bytes();
        let selection = Selection {
            directory: root.to_owned(),
            manifest_sha256: Sha256::digest(&manifest).into(),
            verification_key: signer.verifying_key().to_bytes(),
        };
        (selection, manifest, signature)
    }

    #[test]
    fn invalid_signatures_and_partial_downloads_never_publish_entries() {
        let root = directory();
        let source = directory();
        let (mut selection, manifest, signature) = signed(root.path(), 'a');
        let mut changed = manifest.clone();
        changed.push(b' ');
        selection.manifest_sha256 = Sha256::digest(&changed).into();
        assert!(verify(&selection, &changed, &signature).is_err());
        selection.manifest_sha256 = Sha256::digest(&manifest).into();
        fs::write(source.path().join(KERNEL), b"kernel").unwrap();
        fs::write(source.path().join(ROOTFS), b"tampered").unwrap();
        assert!(install(&selection, &manifest, &signature, source.path()).is_err());
        assert!(!entry_path(&selection).exists());
        fs::write(source.path().join(ROOTFS), b"rootfs").unwrap();
        let guest = install(&selection, &manifest, &signature, source.path()).unwrap();
        assert_eq!(fs::read(&guest.rootfs.source).unwrap(), b"rootfs");
        // Same length, read-only mode restored. Opening the cache still fails.
        fs::set_permissions(&guest.rootfs.source, fs::Permissions::from_mode(0o600)).unwrap();
        fs::write(&guest.rootfs.source, b"broken").unwrap();
        fs::set_permissions(&guest.rootfs.source, fs::Permissions::from_mode(0o444)).unwrap();
        assert!(load(&selection).is_err());
    }

    #[test]
    fn cache_retains_two_releases_and_reuses_installed_bytes() {
        let root = directory();
        let source = directory();
        fs::write(source.path().join(KERNEL), b"kernel").unwrap();
        fs::write(source.path().join(ROOTFS), b"rootfs").unwrap();
        for revision in ['a', 'b'] {
            let (selection, manifest, signature) = signed(root.path(), revision);
            install(&selection, &manifest, &signature, source.path()).unwrap();
        }
        let (retained, manifest, signature) = signed(root.path(), 'a');
        let (new, new_manifest, new_signature) = signed(root.path(), 'c');
        assert!(install(&new, &new_manifest, &new_signature, source.path()).is_err());
        assert!(
            install(
                &retained,
                &manifest,
                &signature,
                Path::new("/source-is-unavailable")
            )
            .is_ok()
        );
        assert!(load(&retained).is_ok());
    }
}
