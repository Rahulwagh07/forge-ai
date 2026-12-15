use std::{io, path::Path};

use ed25519_dalek::VerifyingKey;
use forge_firecracker_protocol::control::{
    ControlError, Resources, RunnerBoot, RunnerHealth, RunnerReport,
};
use serde::{Deserialize, Serialize};

use crate::{Failure, journal::Journal};

pub struct Registration {
    pub(crate) key: VerifyingKey,
    enrollment: RunnerBoot,
    approved_release: [u8; 32],
    journal: Journal<Option<RegistrationStatus>>,
}

#[derive(Clone, Debug, Deserialize, Eq, PartialEq, Serialize)]
pub struct RegistrationStatus {
    pub host: RunnerBoot,
    pub capacity: Resources,
    pub release_sha256: [u8; 32],
    pub health: RunnerHealth,
    pub inventory_revision: u64,
    pub active_attempts: u32,
    pub cleaning_attempts: u32,
}

impl Registration {
    /// The control plane provisions an enrollment and key for this boot.
    pub fn open(
        directory: &Path,
        enrollment: RunnerBoot,
        key: VerifyingKey,
        approved_release: [u8; 32],
    ) -> io::Result<Self> {
        let journal = Journal::open(directory, None::<RegistrationStatus>)?;
        if journal.read(|state| {
            state.as_ref().is_some_and(|state| {
                state.host != enrollment || state.release_sha256 != approved_release
            })
        })? {
            return Err(io::Error::new(
                io::ErrorKind::InvalidData,
                "registration journal belongs to another enrollment",
            ));
        }
        Ok(Self {
            key,
            enrollment,
            approved_release,
            journal,
        })
    }

    pub(crate) fn report(&self, report: RunnerReport) -> Result<RegistrationStatus, Failure> {
        self.journal.update(|state| match report {
            RunnerReport::Register {
                host,
                capacity,
                release_sha256,
            } => {
                if host != self.enrollment {
                    return Err(ControlError::StaleOwnership.into());
                }
                if release_sha256 != self.approved_release {
                    return Err(ControlError::ImageMismatch.into());
                }
                if let Some(existing) = state {
                    if existing.capacity != capacity || existing.release_sha256 != release_sha256 {
                        return Err(ControlError::OperationConflict.into());
                    }
                    return Ok(existing.clone());
                }
                let registration = RegistrationStatus {
                    host,
                    capacity,
                    release_sha256,
                    health: RunnerHealth::Reconciling,
                    inventory_revision: 0,
                    active_attempts: 0,
                    cleaning_attempts: 0,
                };
                *state = Some(registration.clone());
                Ok(registration)
            }
            RunnerReport::Heartbeat {
                host,
                inventory_revision,
                health,
                release_sha256,
                active_attempts,
                cleaning_attempts,
            } => {
                let current = state
                    .as_mut()
                    .filter(|current| current.host == host)
                    .ok_or(ControlError::StaleOwnership)?;
                if release_sha256 != current.release_sha256 {
                    return Err(ControlError::ImageMismatch.into());
                }
                let next = RegistrationStatus {
                    inventory_revision: inventory_revision.get(),
                    health,
                    active_attempts,
                    cleaning_attempts,
                    ..current.clone()
                };
                if next == *current {
                    return Ok(next);
                }
                if next.inventory_revision <= current.inventory_revision {
                    return Err(ControlError::OperationConflict.into());
                }
                *current = next.clone();
                Ok(next)
            }
        })
    }
}
