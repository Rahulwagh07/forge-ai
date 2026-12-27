use std::{
    collections::{BTreeMap, HashSet},
    io,
    num::NonZeroU64,
    path::Path,
    sync::Mutex,
    time::{Duration, Instant, SystemTime, UNIX_EPOCH},
};

use ed25519_dalek::VerifyingKey;
use forge_firecracker_protocol::{
    control::{
        AttemptAction, AttemptBinding, AttemptOperation, AttemptPermission, AttemptRequest,
        AttemptStatus, ControlError, DrainStatus, EnrollmentStatus, Resources, RunnerBoot,
    },
    lifecycle::{Observation, State},
};
use serde::{Deserialize, Serialize};
use uuid::Uuid;

use crate::{Failure, journal::Journal};

const MAX_ATTEMPTS_PER_BOOT: usize = 2_048;
/// Ended records are kept only long enough for in-flight signed requests
/// (bounded by the 25s grant window) to replay idempotently, then dropped so
/// they cannot exhaust the per-boot attempt bound.
const ENDED_RECORD_TTL_MS: u64 = 10 * 60 * 1000;

pub struct RunnerConfig {
    pub boot: RunnerBoot,
    pub worker_key: VerifyingKey,
    pub drain_key: Option<VerifyingKey>,
    pub release_sha256: [u8; 32],
    pub capacity: Resources,
}

#[derive(Clone, Debug, Deserialize, Eq, PartialEq, Serialize)]
pub struct CreateIntent {
    pub binding: AttemptBinding,
    pub operation_id: Uuid,
    pub release_sha256: [u8; 32],
    pub resources: Resources,
}

/// The local host implementation owns resource identities, image verification,
/// and enforced lifecycle deadlines. Operations may be resumed after a crash.
pub trait Host: Send + Sync + 'static {
    /// Begin the boot of a verified release in an isolated VM.
    fn create(&self, intent: &CreateIntent, deadline: Instant) -> io::Result<()>;

    /// Return success only after verifying that all attempt resources are absent.
    /// Use the binding to derive the same resource identities after a restart.
    fn destroy(&self, binding: AttemptBinding, deadline: Instant) -> io::Result<()>;

    fn renew(&self, _: LeaseRenewal, _: Instant) -> io::Result<()> {
        Err(io::ErrorKind::Unsupported.into())
    }

    #[cfg(target_os = "linux")]
    fn connect_guest(
        &self,
        _: AttemptBinding,
        _: Instant,
    ) -> io::Result<std::os::unix::net::UnixStream> {
        Err(io::ErrorKind::Unsupported.into())
    }
}

#[derive(Clone, Copy, Debug, Deserialize, Eq, PartialEq, Serialize)]
#[serde(deny_unknown_fields)]
pub struct LeaseRenewal {
    pub binding: AttemptBinding,
    pub operation_id: Uuid,
    pub sequence: NonZeroU64,
    pub lease_expires_ms: u64,
}

#[derive(Clone, Deserialize, Eq, PartialEq, Serialize)]
struct Record {
    status: AttemptStatus,
    intent: Option<CreateIntent>,
    destroy_id: Option<Uuid>,
    #[serde(default)]
    guest_ready: bool,
    #[serde(default)]
    ended_at_ms: Option<u64>,
}

#[derive(Clone, Default, Deserialize, Eq, PartialEq, Serialize)]
#[serde(deny_unknown_fields)]
struct RunnerState {
    attempts: BTreeMap<Uuid, Record>,
    draining_boot: Option<RunnerBoot>,
}

#[derive(Clone, Deserialize, Eq, PartialEq, Serialize)]
#[serde(untagged)]
enum StoredState {
    Current(RunnerState),
    Legacy(BTreeMap<Uuid, Record>),
}

impl StoredState {
    fn attempts(&self) -> &BTreeMap<Uuid, Record> {
        match self {
            Self::Current(state) => &state.attempts,
            Self::Legacy(attempts) => attempts,
        }
    }

    fn current(&mut self) -> &mut RunnerState {
        if let Self::Legacy(attempts) = self {
            *self = Self::Current(RunnerState {
                attempts: std::mem::take(attempts),
                draining_boot: None,
            });
        }
        let Self::Current(state) = self else {
            unreachable!()
        };
        state
    }
}

fn unix_ms() -> u64 {
    SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .map(|elapsed| elapsed.as_millis() as u64)
        .unwrap_or(0)
}

fn active_attempts(records: &BTreeMap<Uuid, Record>) -> impl Iterator<Item = &Record> {
    records
        .values()
        .filter(|record| record.status.state != State::Ended)
}

fn prune_ended(records: &mut BTreeMap<Uuid, Record>, now_ms: u64) {
    records.retain(|_, record| {
        record.status.state != State::Ended
            || record
                .ended_at_ms
                .is_some_and(|ended| now_ms.saturating_sub(ended) < ENDED_RECORD_TTL_MS)
    });
}

fn inventory(boot: RunnerBoot, records: &BTreeMap<Uuid, Record>) -> DrainStatus {
    let mut status = DrainStatus {
        host: boot,
        active_attempts: 0,
        cleaning_attempts: 0,
    };
    for record in records.values() {
        match record.status.state {
            State::Ended => (),
            State::Cleaning => status.cleaning_attempts += 1,
            _ => status.active_attempts += 1,
        }
    }
    status
}

pub struct Runner {
    config: RunnerConfig,
    journal: Journal<StoredState>,
    mutating: Mutex<HashSet<Uuid>>,
    host: Box<dyn Host>,
}

impl Runner {
    pub fn open(directory: &Path, config: RunnerConfig, host: impl Host) -> io::Result<Self> {
        let journal = Journal::open(directory, StoredState::Current(RunnerState::default()))?;
        journal.update(|stored| -> io::Result<()> {
            let state = stored.current();
            if state.draining_boot != Some(config.boot) {
                state.draining_boot = None;
            }
            let records = &mut state.attempts;
            let now_ms = unix_ms();
            records.retain(|_, record| {
                if record.status.state != State::Ended {
                    return true;
                }
                record.status.binding.host == config.boot
                    && record
                        .ended_at_ms
                        .is_some_and(|ended| now_ms.saturating_sub(ended) < ENDED_RECORD_TTL_MS)
            });
            for record in records
                .values_mut()
                .filter(|record| record.status.state != State::Ended)
            {
                record.status.state = State::Cleaning;
                record.status.recovery_required = true;
                record.guest_ready = false;
            }
            Ok(())
        })?;
        Ok(Self {
            config,
            journal,
            mutating: Mutex::new(HashSet::new()),
            host: Box::new(host),
        })
    }

    pub(crate) fn worker_key(&self) -> &VerifyingKey {
        &self.config.worker_key
    }

    /// Boot identity advertised to the control plane before any attempt exists.
    pub(crate) fn enrollment_status(&self) -> EnrollmentStatus {
        EnrollmentStatus {
            host: self.config.boot,
            release_sha256: self.config.release_sha256,
            capacity: self.config.capacity,
        }
    }

    pub(crate) fn drain_key(&self) -> Option<&VerifyingKey> {
        self.config
            .drain_key
            .as_ref()
            .filter(|key| *key != &self.config.worker_key)
    }

    /// Read-only preflight. Create checks capacity again under the journal lock.
    pub(crate) fn admission(
        &self,
        boot: RunnerBoot,
        release: [u8; 32],
        resources: Resources,
        deadline: Instant,
    ) -> Result<DrainStatus, Failure> {
        if boot != self.config.boot {
            return Err(ControlError::StaleOwnership.into());
        }
        if release != self.config.release_sha256 {
            return Err(ControlError::ImageMismatch.into());
        }
        self.journal.read(|stored| {
            if deadline <= Instant::now() {
                return Err(ControlError::PermissionDenied.into());
            }
            if !matches!(stored,StoredState::Current(state) if state.draining_boot.is_none()) {
                return Err(ControlError::Draining.into());
            }
            let records = stored.attempts();
            if records.values().any(|r| r.status.recovery_required) {
                return Err(ControlError::TemporarilyUnavailable.into());
            }
            self.check_capacity(records, resources)?;
            Ok(inventory(boot, records))
        })?
    }

    pub(crate) fn drain(
        &self,
        boot: RunnerBoot,
        operation_id: Uuid,
        deadline: Instant,
    ) -> Result<DrainStatus, Failure> {
        if boot != self.config.boot {
            return Err(ControlError::StaleOwnership.into());
        }
        if operation_id.is_nil() {
            return Err(ControlError::InvalidRequest.into());
        }
        self.journal.update(|stored| {
            if deadline <= Instant::now() {
                return Err(ControlError::PermissionDenied.into());
            }
            let state = stored.current();
            state.draining_boot = Some(boot);
            Ok(inventory(boot, &state.attempts))
        })
    }

    #[cfg(target_os = "linux")]
    pub(crate) fn guest(
        self: &std::sync::Arc<Self>,
        binding: AttemptBinding,
        shutdown: bool,
    ) -> crate::guest::GuestClient {
        let runner = self.clone();
        crate::guest::GuestClient::from_connector(move |deadline| {
            let _mutation = runner
                .begin_mutation(binding.attempt_id)
                .map_err(io::Error::other)?;
            let status = runner.status(binding).map_err(io::Error::other)?;
            let ready = runner
                .journal
                .read(|state| state.attempts()[&binding.attempt_id].guest_ready)?;
            if binding.host != runner.config.boot || !ready || status.recovery_required {
                return Err(io::ErrorKind::PermissionDenied.into());
            }
            if shutdown {
                runner.journal.update(|stored| -> io::Result<()> {
                    let record = stored
                        .current()
                        .attempts
                        .get_mut(&binding.attempt_id)
                        .ok_or(io::ErrorKind::NotFound)?;
                    record.guest_ready = false;
                    record.status.state = State::Cleaning;
                    record.status.recovery_required = true;
                    Ok(())
                })?;
            }
            runner.host.connect_guest(binding, deadline)
        })
    }

    #[cfg(target_os = "linux")]
    pub(crate) fn authorize_guest(&self, binding: AttemptBinding) -> Result<(), Failure> {
        let status = self.status(binding)?;
        if binding.host != self.config.boot
            || status.recovery_required
            || !self
                .journal
                .read(|state| state.attempts()[&binding.attempt_id].guest_ready)?
        {
            return Err(ControlError::StaleOwnership.into());
        }
        Ok(())
    }

    /// Retry cleanup of interrupted work, including work owned by a previous
    /// boot. Recovery runs with local authority rather than a stale grant.
    pub fn recover(&self, deadline: Instant) -> io::Result<()> {
        let pending = self.journal.read(|state| {
            state
                .attempts()
                .values()
                .filter(|record| record.status.recovery_required)
                .map(|record| record.status.binding)
                .collect::<Vec<_>>()
        })?;
        for binding in pending {
            let _mutation = self
                .begin_mutation(binding.attempt_id)
                .map_err(io::Error::other)?;
            // A remote destroy may have completed while we acquired the guard.
            if self.journal.read(|state| {
                state.attempts()[&binding.attempt_id]
                    .status
                    .recovery_required
            })? {
                self.cleanup(binding, deadline).map_err(io::Error::other)?;
            }
        }
        Ok(())
    }

    pub(crate) fn handle(
        &self,
        request: AttemptRequest,
        operation: AttemptOperation,
        deadline: Instant,
    ) -> Result<AttemptStatus, Failure> {
        let binding = request.binding;
        let operation_id = request.operation_id;
        if operation_id.is_nil() || binding.attempt_id.is_nil() || binding.reservation_id.is_nil() {
            return Err(ControlError::InvalidRequest.into());
        }
        // The transport has authenticated this exact body for the endpoint's
        // operation. On first create, the signed binding is the admission.
        let permission = AttemptPermission {
            binding,
            operation_id,
            operation,
        };
        let admitted = self.journal.read(|state| {
            state
                .attempts()
                .get(&binding.attempt_id)
                .map(|record| record.status.binding)
        })?;
        request.check_permission(permission, self.config.boot, admitted.unwrap_or(binding))?;
        if deadline <= Instant::now() {
            return Err(ControlError::PermissionDenied.into());
        }
        if operation == AttemptOperation::Inspect {
            return self.status(binding);
        }

        let _mutation = self.begin_mutation(binding.attempt_id)?;
        match request.action {
            AttemptAction::Create {
                release_sha256,
                resources,
            } => self.create(
                CreateIntent {
                    binding,
                    operation_id,
                    release_sha256,
                    resources,
                },
                deadline,
            ),
            AttemptAction::Destroy => self.destroy(binding, operation_id, deadline),
            AttemptAction::Renew {
                sequence,
                lease_expires_ms,
            } => self.renew(
                LeaseRenewal {
                    binding,
                    operation_id,
                    sequence,
                    lease_expires_ms,
                },
                deadline,
            ),
            _ => Err(ControlError::InvalidRequest.into()),
        }
    }

    fn renew(&self, grant: LeaseRenewal, deadline: Instant) -> Result<AttemptStatus, Failure> {
        let status = self.status(grant.binding)?;
        if status.recovery_required
            || !self
                .journal
                .read(|state| state.attempts()[&grant.binding.attempt_id].guest_ready)?
        {
            return Err(ControlError::StaleOwnership.into());
        }
        let now_mono = Instant::now();
        let now = SystemTime::now()
            .duration_since(UNIX_EPOCH)
            .map_err(|_| ControlError::TemporarilyUnavailable)?;
        let left = Duration::from_millis(grant.lease_expires_ms)
            .checked_sub(now)
            .filter(|left| !left.is_zero())
            .ok_or(ControlError::PermissionDenied)?;
        let capped = now_mono
            .checked_add(left.min(deadline.saturating_duration_since(now_mono)))
            .ok_or(ControlError::PermissionDenied)?;
        if capped <= Instant::now() {
            return Err(ControlError::PermissionDenied.into());
        }
        self.host
            .renew(grant, capped)
            .map_err(|error| match error.kind() {
                io::ErrorKind::PermissionDenied | io::ErrorKind::AlreadyExists => {
                    Failure(ControlError::OperationConflict)
                }
                _ => error.into(),
            })?;
        Ok(status)
    }

    fn begin_mutation(&self, attempt_id: Uuid) -> Result<Mutation<'_>, Failure> {
        let mut mutating = self
            .mutating
            .lock()
            .map_err(|_| ControlError::TemporarilyUnavailable)?;
        if !mutating.insert(attempt_id) {
            return Err(ControlError::TemporarilyUnavailable.into());
        }
        Ok(Mutation {
            attempt_id,
            mutating: &self.mutating,
        })
    }

    fn status(&self, binding: AttemptBinding) -> Result<AttemptStatus, Failure> {
        let status = self
            .journal
            .read(|state| {
                state
                    .attempts()
                    .get(&binding.attempt_id)
                    .map(|record| record.status)
            })?
            .ok_or(ControlError::NotFound)?;
        if status.binding != binding {
            return Err(ControlError::StaleOwnership.into());
        }
        Ok(status)
    }

    fn create(&self, intent: CreateIntent, deadline: Instant) -> Result<AttemptStatus, Failure> {
        let binding = intent.binding;
        let existing = self.journal.update::<_, Failure>(|stored| {
            let state = stored.current();
            let records = &mut state.attempts;
            prune_ended(records, unix_ms());
            if let Some(record) = records.get(&binding.attempt_id) {
                if record.status.binding != binding {
                    return Err(ControlError::StaleOwnership.into());
                }
                if record.intent.as_ref() == Some(&intent) {
                    return Ok(Some(record.status));
                }
                return Err(ControlError::OperationConflict.into());
            }
            if state.draining_boot.is_some() {
                return Err(ControlError::Draining.into());
            }
            if intent.release_sha256 != self.config.release_sha256 {
                return Err(ControlError::ImageMismatch.into());
            }
            if records
                .values()
                .any(|record| record.status.recovery_required)
            {
                return Err(ControlError::TemporarilyUnavailable.into());
            }
            if records
                .values()
                .any(|record| record.status.binding.reservation_id == binding.reservation_id)
            {
                return Err(ControlError::OperationConflict.into());
            }
            self.check_capacity(records, intent.resources)?;
            records.insert(
                binding.attempt_id,
                Record {
                    status: AttemptStatus {
                        binding,
                        state: transition(State::Reserved, Observation::CreateIntentPersisted)?,
                        recovery_required: false,
                    },
                    intent: Some(intent.clone()),
                    destroy_id: None,
                    guest_ready: false,
                    ended_at_ms: None,
                },
            );
            Ok(None)
        })?;
        if let Some(status) = existing {
            return Ok(status);
        }
        if deadline <= Instant::now() || self.host.create(&intent, deadline).is_err() {
            self.mark_recovery(binding)?;
            let _ = self.cleanup(binding, deadline);
            return Err(ControlError::TemporarilyUnavailable.into());
        }
        self.journal.update(|stored| {
            let record = stored
                .current()
                .attempts
                .get_mut(&binding.attempt_id)
                .ok_or(ControlError::NotFound)?;
            record.guest_ready = true;
            Ok(record.status)
        })
    }

    fn destroy(
        &self,
        binding: AttemptBinding,
        operation_id: Uuid,
        deadline: Instant,
    ) -> Result<AttemptStatus, Failure> {
        let ended = self.journal.update::<_, Failure>(|stored| {
            let records = &mut stored.current().attempts;
            prune_ended(records, unix_ms());
            if !records.contains_key(&binding.attempt_id) {
                if active_attempts(records).count() >= MAX_ATTEMPTS_PER_BOOT {
                    return Err(ControlError::InsufficientCapacity.into());
                }
                if records
                    .values()
                    .any(|record| record.status.binding.reservation_id == binding.reservation_id)
                {
                    return Err(ControlError::OperationConflict.into());
                }
            }
            let record = records.entry(binding.attempt_id).or_insert_with(|| Record {
                status: AttemptStatus {
                    binding,
                    state: State::Reserved,
                    recovery_required: false,
                },
                intent: None,
                destroy_id: None,
                guest_ready: false,
                ended_at_ms: None,
            });
            if record.status.binding != binding {
                return Err(ControlError::StaleOwnership.into());
            }
            if record.destroy_id.is_some_and(|id| id != operation_id) {
                return Err(ControlError::OperationConflict.into());
            }
            record.destroy_id = Some(operation_id);
            if record.status.state == State::Ended {
                return Ok(Some(record.status));
            }
            record.status.state = transition(record.status.state, Observation::CleanupRequested)?;
            record.status.recovery_required = true;
            record.guest_ready = false;
            Ok(None)
        })?;
        if let Some(status) = ended {
            return Ok(status);
        }
        self.cleanup(binding, deadline)
    }

    fn mark_recovery(&self, binding: AttemptBinding) -> Result<(), Failure> {
        self.journal.update(|stored| {
            let record = stored
                .current()
                .attempts
                .get_mut(&binding.attempt_id)
                .ok_or(ControlError::NotFound)?;
            record.status.state = transition(record.status.state, Observation::CleanupRequested)?;
            record.status.recovery_required = true;
            Ok(())
        })
    }

    fn cleanup(
        &self,
        binding: AttemptBinding,
        deadline: Instant,
    ) -> Result<AttemptStatus, Failure> {
        if deadline <= Instant::now() {
            return Err(ControlError::TemporarilyUnavailable.into());
        }
        self.host.destroy(binding, deadline)?;
        self.journal.update(|stored| {
            let record = stored
                .current()
                .attempts
                .get_mut(&binding.attempt_id)
                .ok_or(ControlError::NotFound)?;
            record.status.state = transition(record.status.state, Observation::ResourcesRemoved)?;
            record.status.recovery_required = false;
            if record.status.state == State::Ended {
                record.ended_at_ms = Some(unix_ms());
            }
            Ok(record.status)
        })
    }

    fn check_capacity(
        &self,
        records: &BTreeMap<Uuid, Record>,
        requested: Resources,
    ) -> Result<(), Failure> {
        if active_attempts(records).count() >= MAX_ATTEMPTS_PER_BOOT {
            return Err(ControlError::InsufficientCapacity.into());
        }
        let capacity = self.config.capacity;
        let mut vcpus = capacity.vcpus.get();
        let mut memory_mib = capacity.memory_mib.get();
        let mut workspace_bytes = capacity.workspace_bytes.get();

        // Cleanup records without a create intent hold no VM resources.
        let allocations = active_attempts(records)
            .filter_map(|record| record.intent.as_ref())
            .map(|intent| intent.resources);
        for resources in allocations.chain(std::iter::once(requested)) {
            vcpus = vcpus
                .checked_sub(resources.vcpus.get())
                .ok_or(ControlError::InsufficientCapacity)?;
            memory_mib = memory_mib
                .checked_sub(resources.memory_mib.get())
                .ok_or(ControlError::InsufficientCapacity)?;
            workspace_bytes = workspace_bytes
                .checked_sub(resources.workspace_bytes.get())
                .ok_or(ControlError::InsufficientCapacity)?;
        }
        Ok(())
    }
}

fn transition(state: State, observation: Observation) -> Result<State, ControlError> {
    state
        .advance(observation)
        .map_err(|_| ControlError::OperationConflict)
}

struct Mutation<'a> {
    attempt_id: Uuid,
    mutating: &'a Mutex<HashSet<Uuid>>,
}

impl Drop for Mutation<'_> {
    fn drop(&mut self) {
        if let Ok(mutating) = self.mutating.lock().as_mut() {
            mutating.remove(&self.attempt_id);
        }
    }
}
