use std::num::{NonZeroU16, NonZeroU32, NonZeroU64};

use serde::{Deserialize, Serialize};
use uuid::Uuid;

use crate::lifecycle::State;

pub const VERSION: u16 = 1;
pub const MAX_BODY_BYTES: usize = 16 * 1024;

#[derive(Clone, Copy, Debug, Deserialize, Eq, Hash, PartialEq, Serialize)]
#[serde(deny_unknown_fields)]
pub struct RunnerBoot {
    pub runner_id: Uuid,
    pub boot_id: Uuid,
}

#[derive(Clone, Copy, Debug, Deserialize, Eq, Hash, PartialEq, Serialize)]
#[serde(deny_unknown_fields)]
pub struct AttemptBinding {
    pub host: RunnerBoot,
    pub attempt_id: Uuid,
    pub reservation_id: Uuid,
    pub generation: NonZeroU32,
}

#[derive(Clone, Copy, Debug, Deserialize, Eq, PartialEq, Serialize)]
#[serde(deny_unknown_fields)]
pub struct Resources {
    pub vcpus: NonZeroU16,
    pub memory_mib: NonZeroU32,
    pub workspace_bytes: NonZeroU64,
}

#[derive(Clone, Copy, Debug, Deserialize, Eq, PartialEq, Serialize)]
#[serde(rename_all = "snake_case")]
pub enum RunnerHealth {
    Reconciling,
    Ready,
    Draining,
    Quarantined,
}

#[derive(Clone, Debug, Deserialize, Eq, PartialEq, Serialize)]
#[serde(tag = "operation", rename_all = "snake_case", deny_unknown_fields)]
pub enum RunnerReport {
    Register {
        host: RunnerBoot,
        capacity: Resources,
        release_sha256: [u8; 32],
    },
    Heartbeat {
        host: RunnerBoot,
        inventory_revision: NonZeroU64,
        health: RunnerHealth,
        release_sha256: [u8; 32],
        active_attempts: u32,
        cleaning_attempts: u32,
    },
}

#[derive(Clone, Debug, Deserialize, Eq, PartialEq, Serialize)]
#[serde(deny_unknown_fields)]
pub struct AttemptRequest {
    pub binding: AttemptBinding,
    pub operation_id: Uuid,
    pub action: AttemptAction,
}

#[derive(Clone, Debug, Deserialize, Eq, PartialEq, Serialize)]
#[serde(tag = "operation", rename_all = "snake_case", deny_unknown_fields)]
pub enum AttemptAction {
    Create {
        release_sha256: [u8; 32],
        resources: Resources,
    },
    Inspect,
    Renew {
        sequence: NonZeroU64,
        lease_expires_ms: u64,
    },
    Cancel,
    Destroy,
}

#[derive(Clone, Copy, Debug, Deserialize, Eq, PartialEq, Serialize)]
#[serde(rename_all = "snake_case")]
pub enum AttemptOperation {
    Create,
    Inspect,
    Renew,
    Cancel,
    Destroy,
}

/// Scope extracted from a grant after verification by the transport.
#[derive(Clone, Copy, Debug, Eq, PartialEq)]
pub struct AttemptPermission {
    pub binding: AttemptBinding,
    pub operation_id: Uuid,
    pub operation: AttemptOperation,
}

impl AttemptRequest {
    pub fn check_permission(
        &self,
        permission: AttemptPermission,
        local_boot: RunnerBoot,
        admitted: AttemptBinding,
    ) -> Result<(), ControlError> {
        self.binding.check_current(local_boot, admitted)?;
        let operation = match self.action {
            AttemptAction::Create { .. } => AttemptOperation::Create,
            AttemptAction::Inspect => AttemptOperation::Inspect,
            AttemptAction::Renew { .. } => AttemptOperation::Renew,
            AttemptAction::Cancel => AttemptOperation::Cancel,
            AttemptAction::Destroy => AttemptOperation::Destroy,
        };
        if permission.binding != self.binding
            || permission.operation_id != self.operation_id
            || permission.operation != operation
        {
            return Err(ControlError::PermissionDenied);
        }
        Ok(())
    }
}

#[derive(Clone, Debug, Deserialize, Eq, PartialEq, Serialize)]
#[serde(tag = "scope", rename_all = "snake_case", deny_unknown_fields)]
pub enum RunnerRequest {
    Attempt(AttemptRequest),
    Admission {
        host: RunnerBoot,
        release_sha256: [u8; 32],
        resources: Resources,
    },
    Drain {
        host: RunnerBoot,
        operation_id: Uuid,
    },
    Enrollment,
}

#[derive(Clone, Copy, Debug, Deserialize, Eq, PartialEq, Serialize)]
#[serde(deny_unknown_fields)]
pub struct AttemptStatus {
    pub binding: AttemptBinding,
    pub state: State,
    pub recovery_required: bool,
}

#[derive(Clone, Copy, Debug, Deserialize, Eq, PartialEq, Serialize)]
#[serde(deny_unknown_fields)]
pub struct DrainStatus {
    pub host: RunnerBoot,
    pub active_attempts: u32,
    pub cleaning_attempts: u32,
}

#[derive(Clone, Copy, Debug, Deserialize, Eq, PartialEq, Serialize)]
#[serde(deny_unknown_fields)]
pub struct EnrollmentStatus {
    pub host: RunnerBoot,
    pub release_sha256: [u8; 32],
    pub capacity: Resources,
}

#[derive(Clone, Copy, Debug, Deserialize, Eq, PartialEq, Serialize)]
#[serde(rename_all = "snake_case")]
pub enum ControlError {
    InvalidRequest,
    UnsupportedVersion,
    PermissionDenied,
    StaleOwnership,
    InsufficientCapacity,
    ImageMismatch,
    OperationConflict,
    NotFound,
    Draining,
    TemporarilyUnavailable,
}

#[derive(Debug, Deserialize, Serialize)]
#[serde(deny_unknown_fields)]
pub struct Envelope<T> {
    pub version: u16,
    pub body: T,
}

impl<T: for<'a> Deserialize<'a>> Envelope<T> {
    /// The transport must enforce this limit while reading the body as well.
    pub fn decode(bytes: &[u8]) -> Result<T, ControlError> {
        if bytes.len() > MAX_BODY_BYTES {
            return Err(ControlError::InvalidRequest);
        }
        let envelope: Self =
            serde_json::from_slice(bytes).map_err(|_| ControlError::InvalidRequest)?;
        if envelope.version != VERSION {
            return Err(ControlError::UnsupportedVersion);
        }
        Ok(envelope.body)
    }
}

impl AttemptBinding {
    fn check_current(self, local_boot: RunnerBoot, admitted: Self) -> Result<(), ControlError> {
        if self.host != local_boot || self != admitted {
            return Err(ControlError::StaleOwnership);
        }
        Ok(())
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn rejects_unbounded_or_unsupported_requests() {
        assert_eq!(
            Envelope::<RunnerRequest>::decode(&[b' '; MAX_BODY_BYTES + 1]),
            Err(ControlError::InvalidRequest)
        );
        let drain = RunnerRequest::Drain {
            host: RunnerBoot {
                runner_id: Uuid::from_u128(1),
                boot_id: Uuid::from_u128(2),
            },
            operation_id: Uuid::from_u128(3),
        };
        let bytes = serde_json::to_vec(&Envelope {
            version: VERSION,
            body: &drain,
        })
        .unwrap();
        assert_eq!(Envelope::<RunnerRequest>::decode(&bytes), Ok(drain.clone()));
        let bytes = serde_json::to_vec(&Envelope {
            version: VERSION + 1,
            body: drain,
        })
        .unwrap();
        assert_eq!(
            Envelope::<RunnerRequest>::decode(&bytes),
            Err(ControlError::UnsupportedVersion)
        );
    }

    #[test]
    fn rejects_prior_boot_and_stale_generation() {
        let host = RunnerBoot {
            runner_id: Uuid::from_u128(1),
            boot_id: Uuid::from_u128(2),
        };
        let binding = AttemptBinding {
            host,
            attempt_id: Uuid::from_u128(3),
            reservation_id: Uuid::from_u128(4),
            generation: NonZeroU32::new(2).unwrap(),
        };
        let prior = AttemptBinding {
            generation: NonZeroU32::new(1).unwrap(),
            ..binding
        };
        let rebooted = RunnerBoot {
            boot_id: Uuid::from_u128(5),
            ..host
        };
        assert_eq!(binding.check_current(host, binding), Ok(()));
        assert_eq!(
            prior.check_current(host, binding),
            Err(ControlError::StaleOwnership)
        );
        assert_eq!(
            binding.check_current(rebooted, binding),
            Err(ControlError::StaleOwnership)
        );
    }

    #[test]
    fn an_inspect_grant_cannot_destroy_the_attempt() {
        let host = RunnerBoot {
            runner_id: Uuid::from_u128(1),
            boot_id: Uuid::from_u128(2),
        };
        let binding = AttemptBinding {
            host,
            attempt_id: Uuid::from_u128(3),
            reservation_id: Uuid::from_u128(4),
            generation: NonZeroU32::new(1).unwrap(),
        };
        let request = AttemptRequest {
            binding,
            operation_id: Uuid::from_u128(5),
            action: AttemptAction::Inspect,
        };
        let permission = AttemptPermission {
            binding,
            operation_id: request.operation_id,
            operation: AttemptOperation::Inspect,
        };
        let message = RunnerRequest::Attempt(request.clone());
        let bytes = serde_json::to_vec(&Envelope {
            version: VERSION,
            body: &message,
        })
        .unwrap();
        assert_eq!(Envelope::<RunnerRequest>::decode(&bytes), Ok(message));
        assert_eq!(request.check_permission(permission, host, binding), Ok(()));
        let destroy = AttemptRequest {
            action: AttemptAction::Destroy,
            ..request
        };
        assert_eq!(
            destroy.check_permission(permission, host, binding),
            Err(ControlError::PermissionDenied)
        );
    }
}
