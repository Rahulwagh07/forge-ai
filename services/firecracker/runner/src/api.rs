use std::{
    sync::Arc,
    time::{Duration, Instant, SystemTime, UNIX_EPOCH},
};

use axum::{
    Json, Router,
    body::Bytes,
    extract::{DefaultBodyLimit, Extension, State},
    http::{HeaderMap, StatusCode},
    response::{IntoResponse, Response},
    routing::post,
};
use ed25519_dalek::{Signature, VerifyingKey};
use forge_firecracker_protocol::control::{
    AttemptOperation, AttemptRequest, AttemptStatus, ControlError, DrainStatus, EnrollmentStatus,
    Envelope, MAX_BODY_BYTES, RunnerReport, RunnerRequest, VERSION,
};
use serde::Serialize;
use tokio::sync::Semaphore;

use crate::{Failure, Registration, RegistrationStatus, Runner};

#[cfg(target_os = "linux")]
mod guest;

const MAX_GRANT_TTL: Duration = Duration::from_secs(30);
const EXPIRES_HEADER: &str = "x-forge-expires-ms";
const SIGNATURE_HEADER: &str = "x-forge-signature";
const MAX_CONCURRENT_OPERATIONS: usize = 32;

#[derive(Clone, Copy)]
struct AttemptEndpoint {
    path: &'static str,
    operation: AttemptOperation,
}

const CREATE: AttemptEndpoint = AttemptEndpoint {
    path: "/v1/attempts/create",
    operation: AttemptOperation::Create,
};
const INSPECT: AttemptEndpoint = AttemptEndpoint {
    path: "/v1/attempts/inspect",
    operation: AttemptOperation::Inspect,
};
const DESTROY: AttemptEndpoint = AttemptEndpoint {
    path: "/v1/attempts/destroy",
    operation: AttemptOperation::Destroy,
};
const RENEW: AttemptEndpoint = AttemptEndpoint {
    path: "/v1/attempts/renew",
    operation: AttemptOperation::Renew,
};
const ADMISSION: &str = "/v1/runners/admission";
const ENROLLMENT: &str = "/v1/runners/enrollment";
const DRAIN: &str = "/v1/runners/drain";
const REGISTER: &str = "/v1/runners/register";
const HEARTBEAT: &str = "/v1/runners/heartbeat";

/// Mount on the private authenticated worker-to-runner transport.
pub fn attempt_router(runner: Arc<Runner>) -> Router {
    let router = Router::new()
        .route(CREATE.path, post(attempt).layer(Extension(CREATE)))
        .route(INSPECT.path, post(attempt).layer(Extension(INSPECT)))
        .route(DESTROY.path, post(attempt).layer(Extension(DESTROY)))
        .route(RENEW.path, post(attempt).layer(Extension(RENEW)))
        .route(ADMISSION, post(admission))
        .route(ENROLLMENT, post(enrollment))
        .route(DRAIN, post(drain))
        .layer(DefaultBodyLimit::max(MAX_BODY_BYTES))
        .layer(Extension(Arc::new(Semaphore::new(
            MAX_CONCURRENT_OPERATIONS,
        ))))
        .with_state(runner.clone());
    #[cfg(target_os = "linux")]
    let router = router.merge(guest::router(runner));
    router
}

async fn admission(
    State(runner): State<Arc<Runner>>,
    Extension(operations): Extension<Arc<Semaphore>>,
    headers: HeaderMap,
    bytes: Bytes,
) -> Result<Json<Envelope<DrainStatus>>, Failure> {
    let deadline = verify(runner.worker_key(), ADMISSION, &headers, &bytes)?;
    let RunnerRequest::Admission {
        host,
        release_sha256,
        resources,
    } = Envelope::<RunnerRequest>::decode(&bytes)?
    else {
        return Err(ControlError::InvalidRequest.into());
    };
    let status = blocking(operations, move || {
        runner.admission(host, release_sha256, resources, deadline)
    })
    .await?;
    Ok(versioned(status))
}

async fn enrollment(
    State(runner): State<Arc<Runner>>,
    Extension(operations): Extension<Arc<Semaphore>>,
    headers: HeaderMap,
    bytes: Bytes,
) -> Result<Json<Envelope<EnrollmentStatus>>, Failure> {
    let deadline = verify(runner.worker_key(), ENROLLMENT, &headers, &bytes)?;
    if !matches!(
        Envelope::<RunnerRequest>::decode(&bytes)?,
        RunnerRequest::Enrollment
    ) {
        return Err(ControlError::InvalidRequest.into());
    }
    let status = blocking(operations, move || {
        if deadline <= Instant::now() {
            return Err(ControlError::PermissionDenied.into());
        }
        Ok(runner.enrollment_status())
    })
    .await?;
    Ok(versioned(status))
}

async fn drain(
    State(runner): State<Arc<Runner>>,
    Extension(operations): Extension<Arc<Semaphore>>,
    headers: HeaderMap,
    bytes: Bytes,
) -> Result<Json<Envelope<DrainStatus>>, Failure> {
    let key = runner.drain_key().ok_or(ControlError::PermissionDenied)?;
    let deadline = verify(key, DRAIN, &headers, &bytes)?;
    let RunnerRequest::Drain { host, operation_id } = Envelope::<RunnerRequest>::decode(&bytes)?
    else {
        return Err(ControlError::InvalidRequest.into());
    };
    let status = blocking(operations, move || {
        runner.drain(host, operation_id, deadline)
    })
    .await?;
    Ok(versioned(status))
}

/// Mount separately on the private control-plane listener for this enrollment.
pub fn registration_router(registration: Arc<Registration>) -> Router {
    Router::new()
        .route(REGISTER, post(report).layer(Extension(REGISTER)))
        .route(HEARTBEAT, post(report).layer(Extension(HEARTBEAT)))
        .layer(DefaultBodyLimit::max(MAX_BODY_BYTES))
        .layer(Extension(Arc::new(Semaphore::new(
            MAX_CONCURRENT_OPERATIONS,
        ))))
        .with_state(registration)
}

async fn attempt(
    State(runner): State<Arc<Runner>>,
    Extension(endpoint): Extension<AttemptEndpoint>,
    Extension(operations): Extension<Arc<Semaphore>>,
    headers: HeaderMap,
    bytes: Bytes,
) -> Result<Json<Envelope<AttemptStatus>>, Failure> {
    let deadline = verify(runner.worker_key(), endpoint.path, &headers, &bytes)?;
    let request = Envelope::<AttemptRequest>::decode(&bytes)?;
    let status = blocking(operations, move || {
        runner.handle(request, endpoint.operation, deadline)
    })
    .await?;
    Ok(versioned(status))
}

async fn report(
    State(registration): State<Arc<Registration>>,
    Extension(path): Extension<&'static str>,
    Extension(operations): Extension<Arc<Semaphore>>,
    headers: HeaderMap,
    bytes: Bytes,
) -> Result<Json<Envelope<RegistrationStatus>>, Failure> {
    let deadline = verify(&registration.key, path, &headers, &bytes)?;
    let report = Envelope::<RunnerReport>::decode(&bytes)?;
    if !matches!(
        (path, &report),
        (REGISTER, RunnerReport::Register { .. }) | (HEARTBEAT, RunnerReport::Heartbeat { .. })
    ) {
        return Err(ControlError::InvalidRequest.into());
    }
    let status = blocking(operations, move || {
        if deadline <= Instant::now() {
            return Err(ControlError::PermissionDenied.into());
        }
        registration.report(report)
    })
    .await?;
    Ok(versioned(status))
}

async fn blocking<T: Send + 'static>(
    operations: Arc<Semaphore>,
    work: impl FnOnce() -> Result<T, Failure> + Send + 'static,
) -> Result<T, Failure> {
    let permit = operations
        .try_acquire_owned()
        .map_err(|_| ControlError::TemporarilyUnavailable)?;
    tokio::task::spawn_blocking(move || {
        let _permit = permit;
        work()
    })
    .await
    .map_err(|_| ControlError::TemporarilyUnavailable)?
}

fn verify(
    key: &VerifyingKey,
    path: &str,
    headers: &HeaderMap,
    bytes: &[u8],
) -> Result<Instant, Failure> {
    let expiry = header(headers, EXPIRES_HEADER)?
        .parse::<u64>()
        .map_err(|_| ControlError::PermissionDenied)?;
    let mut signature = [0; 64];
    hex::decode_to_slice(header(headers, SIGNATURE_HEADER)?, &mut signature)
        .map_err(|_| ControlError::PermissionDenied)?;
    let start = Instant::now();
    let now = SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .map_err(|_| ControlError::TemporarilyUnavailable)?;
    let remaining = Duration::from_millis(expiry)
        .checked_sub(now)
        .filter(|duration| !duration.is_zero() && *duration <= MAX_GRANT_TTL)
        .ok_or(ControlError::PermissionDenied)?;
    key.verify_strict(
        &signed_message(path, expiry, bytes),
        &Signature::from_bytes(&signature),
    )
    .map_err(|_| ControlError::PermissionDenied)?;
    Ok(start + remaining)
}

fn header<'a>(headers: &'a HeaderMap, key: &str) -> Result<&'a str, Failure> {
    let mut values = headers.get_all(key).iter();
    let value = values
        .next()
        .and_then(|value| value.to_str().ok())
        .filter(|_| values.next().is_none())
        .ok_or(ControlError::PermissionDenied)?;
    Ok(value)
}

/// Wire signature input: domain, ASCII method and path, NUL, expiry as a
/// big-endian u64 Unix timestamp in milliseconds, then the exact body bytes.
fn signed_message(path: &str, expiry: u64, body: &[u8]) -> Vec<u8> {
    let mut message = b"forge-firecracker-control-v1\0POST ".to_vec();
    message.extend_from_slice(path.as_bytes());
    message.push(0);
    message.extend_from_slice(&expiry.to_be_bytes());
    message.extend_from_slice(body);
    message
}

fn versioned<T>(body: T) -> Json<Envelope<T>> {
    Json(Envelope {
        version: VERSION,
        body,
    })
}

#[derive(Serialize)]
struct ErrorResponse {
    error: ControlError,
}

impl IntoResponse for Failure {
    fn into_response(self) -> Response {
        let status = match self.0 {
            ControlError::InvalidRequest | ControlError::UnsupportedVersion => {
                StatusCode::BAD_REQUEST
            }
            ControlError::PermissionDenied => StatusCode::FORBIDDEN,
            ControlError::NotFound => StatusCode::NOT_FOUND,
            ControlError::StaleOwnership
            | ControlError::ImageMismatch
            | ControlError::OperationConflict => StatusCode::CONFLICT,
            ControlError::InsufficientCapacity => StatusCode::TOO_MANY_REQUESTS,
            ControlError::TemporarilyUnavailable | ControlError::Draining => {
                StatusCode::SERVICE_UNAVAILABLE
            }
        };
        (status, versioned(ErrorResponse { error: self.0 })).into_response()
    }
}

#[cfg(test)]
mod tests;
