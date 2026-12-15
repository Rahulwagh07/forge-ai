use std::{
    fs::{self, File, OpenOptions},
    io::{self, Read, Write},
    os::unix::fs::{OpenOptionsExt, PermissionsExt},
    path::{Path, PathBuf},
    sync::Mutex,
};

use serde::{Serialize, de::DeserializeOwned};

const MAX_JOURNAL_BYTES: usize = 2 * 1024 * 1024;

/// One writer per private, runner-owned directory. Readers see the old or the
/// new snapshot. A failed write fences further updates until restart.
pub(crate) struct Journal<T> {
    directory: PathBuf,
    _lock: File,
    state: Mutex<(T, bool)>,
}

impl<T: Clone + DeserializeOwned + PartialEq + Serialize> Journal<T> {
    pub fn open(directory: &Path, initial: T) -> io::Result<Self> {
        let metadata = directory.symlink_metadata()?;
        if !metadata.is_dir() || metadata.permissions().mode() & 0o077 != 0 {
            return Err(io::Error::new(
                io::ErrorKind::PermissionDenied,
                "journal directory must be private",
            ));
        }
        let lock = OpenOptions::new()
            .read(true)
            .write(true)
            .create(true)
            .truncate(false)
            .mode(0o600)
            .open(directory.join("writer.lock"))?;
        lock.try_lock().map_err(io::Error::from)?;
        let state = match File::open(directory.join("state.json")) {
            Ok(file) => {
                let mut bytes = Vec::new();
                file.take((MAX_JOURNAL_BYTES + 1) as u64)
                    .read_to_end(&mut bytes)?;
                if bytes.len() > MAX_JOURNAL_BYTES {
                    return Err(io::Error::new(
                        io::ErrorKind::InvalidData,
                        "journal exceeds limit",
                    ));
                }
                serde_json::from_slice(&bytes)?
            }
            Err(error) if error.kind() == io::ErrorKind::NotFound => initial,
            Err(error) => return Err(error),
        };
        Ok(Self {
            directory: directory.to_owned(),
            _lock: lock,
            state: Mutex::new((state, true)),
        })
    }

    pub fn read<R>(&self, read: impl FnOnce(&T) -> R) -> io::Result<R> {
        let state = self
            .state
            .lock()
            .map_err(|_| io::Error::other("journal lock poisoned"))?;
        if !state.1 {
            return Err(io::Error::other("journal requires restart"));
        }
        Ok(read(&state.0))
    }

    pub fn update<R, E: From<io::Error>>(
        &self,
        update: impl FnOnce(&mut T) -> Result<R, E>,
    ) -> Result<R, E> {
        let mut state = self
            .state
            .lock()
            .map_err(|_| io::Error::other("journal lock poisoned"))?;
        if !state.1 {
            return Err(io::Error::other("journal requires restart").into());
        }
        let mut next = state.0.clone();
        let result = update(&mut next)?;
        if next == state.0 {
            return Ok(result);
        }
        if let Err(error) = self.persist(&next) {
            state.1 = false;
            return Err(error.into());
        }
        state.0 = next;
        Ok(result)
    }

    fn persist(&self, state: &T) -> io::Result<()> {
        let bytes = serde_json::to_vec(state)?;
        if bytes.len() > MAX_JOURNAL_BYTES {
            return Err(io::Error::other("journal exceeds limit"));
        }
        let temporary = self.directory.join("state.tmp");
        match fs::remove_file(&temporary) {
            Ok(()) => {}
            Err(error) if error.kind() == io::ErrorKind::NotFound => {}
            Err(error) => return Err(error),
        }
        let mut file = OpenOptions::new()
            .write(true)
            .create_new(true)
            .mode(0o600)
            .open(&temporary)?;
        file.write_all(&bytes)?;
        file.sync_all()?;
        fs::rename(temporary, self.directory.join("state.json"))?;
        File::open(&self.directory)?.sync_all()
    }
}
