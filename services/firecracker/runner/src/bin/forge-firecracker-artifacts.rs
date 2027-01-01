#[cfg(target_os = "linux")]
fn main() -> std::io::Result<()> {
    use std::{
        fs::File,
        io::{self, Read, Write},
        path::{Path, PathBuf},
    };

    use forge_firecracker_runner::{
        artifacts::{self, Selection},
        jailer::{Artifact, HelperConfig, Release},
    };

    fn read_manifest(path: &str) -> io::Result<Vec<u8>> {
        let mut bytes = Vec::new();
        File::open(path)?
            .take(artifacts::MAX_MANIFEST_BYTES as u64 + 1)
            .read_to_end(&mut bytes)?;
        Ok(bytes)
    }

    fn hex32(value: &str) -> io::Result<[u8; 32]> {
        let mut bytes = [0; 32];
        hex::decode_to_slice(value, &mut bytes).map_err(io::Error::other)?;
        Ok(bytes)
    }

    let arguments = std::env::args().skip(1).collect::<Vec<_>>();
    match arguments.as_slice() {
        [command, manifest] if command == "signing-input" => {
            io::stdout().write_all(&artifacts::signing_input(&read_manifest(manifest)?)?)
        }
        [command, root, key, digest, manifest, signature] if command == "describe" => {
            let selection = Selection {
                directory: PathBuf::from(root),
                manifest_sha256: hex32(digest)?,
                verification_key: hex32(key)?,
            };
            let (manifest, signature) =
                artifacts::read_signed(Path::new(manifest), Path::new(signature))?;
            let parsed = artifacts::verify(&selection, &manifest, &signature)?;
            serde_json::to_writer(io::stdout(), &parsed)?;
            Ok(())
        }
        [command, root, key, digest, manifest, signature, source] if command == "install" => {
            let selection = Selection {
                directory: PathBuf::from(root),
                manifest_sha256: hex32(digest)?,
                verification_key: hex32(key)?,
            };
            let (manifest, signature) =
                artifacts::read_signed(Path::new(manifest), Path::new(signature))?;
            artifacts::install(&selection, &manifest, &signature, Path::new(source))?;
            Ok(())
        }
        [command, root, key, digest] if command == "check" => {
            artifacts::load(&Selection {
                directory: PathBuf::from(root),
                manifest_sha256: hex32(digest)?,
                verification_key: hex32(key)?,
            })?;
            Ok(())
        }
        [command, directory, manifest] if command == "bundle-digest" => {
            use sha2::{Digest, Sha256};
            let bytes = read_manifest(manifest)?;
            let guest: artifacts::Manifest = serde_json::from_slice(&bytes)?;
            let binary = |name: &str| -> io::Result<Artifact> {
                let source = Path::new(directory).join(name);
                let sha256 = Sha256::digest(std::fs::read(&source)?).into();
                Ok(Artifact { source, sha256 })
            };
            let release = Release {
                jailer: binary("jailer")?,
                firecracker: binary("firecracker")?,
                kernel: Artifact {
                    source: "vmlinux".into(),
                    sha256: guest.kernel.sha256,
                },
                rootfs: Artifact {
                    source: "rootfs.ext4".into(),
                    sha256: guest.rootfs.sha256,
                },
            };
            println!(
                "{}",
                hex::encode(release.cached_digest(Sha256::digest(&bytes).into()))
            );
            Ok(())
        }
        [command, config] if command == "release-digest" => {
            let config: HelperConfig = serde_json::from_slice(&read_manifest(config)?)?;
            println!("{}", hex::encode(config.release_digest()));
            Ok(())
        }
        [command, config, trust] if command == "check-helper" => {
            let config: HelperConfig = serde_json::from_slice(&read_manifest(config)?)?;
            let trust = read_manifest(trust)?;
            let expected = hex32(
                std::str::from_utf8(&trust)
                    .map_err(io::Error::other)?
                    .trim(),
            )?;
            if config
                .guest_cache
                .is_none_or(|selection| selection.verification_key != expected)
            {
                return Err(io::Error::new(
                    io::ErrorKind::PermissionDenied,
                    "helper is not configured with the baked guest signing key",
                ));
            }
            Ok(())
        }
        _ => Err(io::Error::new(
            io::ErrorKind::InvalidInput,
            "usage: forge-firecracker-artifacts signing-input MANIFEST | describe CACHE KEY DIGEST MANIFEST SIGNATURE | install CACHE KEY DIGEST MANIFEST SIGNATURE SOURCE | check CACHE KEY DIGEST | bundle-digest DIRECTORY MANIFEST | release-digest HELPER_CONFIG",
        )),
    }
}

#[cfg(not(target_os = "linux"))]
fn main() {}
