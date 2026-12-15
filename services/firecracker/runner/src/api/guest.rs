use std::{
    convert::Infallible,
    io,
    sync::Arc,
    thread,
    time::{Duration, Instant},
};

use axum::{
    Router,
    body::{Body, Bytes, to_bytes},
    extract::{Extension, Request, State},
    http::{StatusCode, header},
    response::{IntoResponse, Response},
    routing::post,
};
use base64::{Engine, engine::general_purpose::STANDARD};
use forge_firecracker_protocol::{
    control::{AttemptBinding, ControlError, Envelope, MAX_BODY_BYTES, VERSION},
    guest::{Frame, MAX_FILE},
};
use serde::Deserialize;
use tokio::sync::{Semaphore, mpsc};
use tokio_stream::wrappers::ReceiverStream;
use uuid::Uuid;

use super::{Failure, Runner, verify, versioned};

const MAX_UPLOAD_BODY: usize = (MAX_FILE as usize).div_ceil(3) * 4 + MAX_BODY_BYTES;
const STREAM_POLL: Duration = Duration::from_millis(10);

#[derive(Clone, Copy)]
enum Endpoint {
    Execute,
    Upload,
    Download,
    Cancel,
    Shutdown,
}

impl Endpoint {
    fn path(self) -> &'static str {
        match self {
            Self::Execute => "/v1/guest/execute",
            Self::Upload => "/v1/guest/upload",
            Self::Download => "/v1/guest/download",
            Self::Cancel => "/v1/guest/cancel",
            Self::Shutdown => "/v1/guest/shutdown",
        }
    }
}

struct GuestApi {
    runner: Arc<Runner>,
    work: Arc<Semaphore>,
    control: Arc<Semaphore>,
}

pub(super) fn router(runner: Arc<Runner>) -> Router {
    let mut router = Router::new();
    for endpoint in [
        Endpoint::Execute,
        Endpoint::Upload,
        Endpoint::Download,
        Endpoint::Cancel,
        Endpoint::Shutdown,
    ] {
        router = router.route(endpoint.path(), post(handle).layer(Extension(endpoint)));
    }
    router.with_state(Arc::new(GuestApi {
        runner,
        work: Arc::new(Semaphore::new(8)),
        control: Arc::new(Semaphore::new(8)),
    }))
}

#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
struct Call<T> {
    binding: AttemptBinding,
    operation_id: Uuid,
    payload: T,
}

#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
struct Execute {
    argv: Vec<String>,
    timeout_ms: u64,
}

#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
struct Upload {
    path: String,
    base64: String,
}

#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
struct Download {
    path: String,
}

#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
struct Cancel {
    command: Uuid,
}

#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
struct Shutdown {}

enum Operation {
    Execute(Execute),
    Upload(Upload),
    Download(Download),
    Cancel(Cancel),
    Shutdown,
}

async fn handle(
    State(api): State<Arc<GuestApi>>,
    Extension(endpoint): Extension<Endpoint>,
    request: Request,
) -> Result<Response, Failure> {
    let pool = match endpoint {
        Endpoint::Cancel | Endpoint::Shutdown => &api.control,
        _ => &api.work,
    };
    let permit = pool
        .clone()
        .try_acquire_owned()
        .map_err(|_| ControlError::TemporarilyUnavailable)?;
    let (parts, body) = request.into_parts();
    let limit = if matches!(endpoint, Endpoint::Upload) {
        MAX_UPLOAD_BODY
    } else {
        MAX_BODY_BYTES
    };
    let body = tokio::time::timeout(Duration::from_secs(5), to_bytes(body, limit))
        .await
        .map_err(|_| ControlError::InvalidRequest)?
        .map_err(|_| ControlError::InvalidRequest)?;
    let deadline = verify(
        api.runner.worker_key(),
        endpoint.path(),
        &parts.headers,
        &body,
    )?;
    let (binding, id, operation) = match endpoint {
        Endpoint::Execute => decode(&body, Operation::Execute)?,
        Endpoint::Upload => decode(&body, Operation::Upload)?,
        Endpoint::Download => decode(&body, Operation::Download)?,
        Endpoint::Cancel => decode(&body, Operation::Cancel)?,
        Endpoint::Shutdown => decode(&body, |_: Shutdown| Operation::Shutdown)?,
    };
    if id.is_nil() {
        return Err(ControlError::InvalidRequest.into());
    }
    api.runner.authorize_guest(binding)?;
    let shutdown = matches!(operation, Operation::Shutdown);
    let runner = api.runner.clone();
    if let Operation::Execute(command) = operation {
        if command.timeout_ms == 0
            || command.timeout_ms > forge_firecracker_protocol::guest::MAX_COMMAND_MS
            || u128::from(command.timeout_ms)
                >= deadline
                    .saturating_duration_since(Instant::now())
                    .as_millis()
            || command.argv.is_empty()
            || command.argv.len() > 128
        {
            return Err(ControlError::InvalidRequest.into());
        }
        let (sender, receiver) = mpsc::channel(8);
        tokio::task::spawn_blocking(move || {
            let _permit = permit;
            let result = (|| -> io::Result<()> {
                if sender.is_closed() {
                    return Ok(());
                }
                let mut output = runner.guest(binding, false).execute(
                    id,
                    command.argv,
                    command.timeout_ms,
                    deadline,
                )?;
                emit(&sender, Frame::Started, deadline)?;
                while !sender.is_closed() {
                    if !output.ready()? {
                        if Instant::now() >= deadline {
                            return Err(io::ErrorKind::TimedOut.into());
                        }
                        thread::sleep(STREAM_POLL);
                        continue;
                    }
                    let Some(frame) =
                        output.next(deadline.min(Instant::now() + Duration::from_secs(2)))?
                    else {
                        return Ok(());
                    };
                    let done = matches!(frame, Frame::Exit { .. });
                    emit(&sender, frame, deadline)?;
                    if done {
                        return Ok(());
                    }
                }
                Ok(())
            })();
            if result.is_err() {
                let _ = emit(
                    &sender,
                    Frame::Error {
                        reason: forge_firecracker_protocol::guest::Rejection::Failed,
                    },
                    deadline,
                );
            }
        });
        return Ok((
            [
                (header::CONTENT_TYPE, "application/x-ndjson"),
                (header::CACHE_CONTROL, "no-store"),
            ],
            Body::from_stream(ReceiverStream::new(receiver)),
        )
            .into_response());
    }
    tokio::task::spawn_blocking(move || -> Result<Response, Failure> {
        let _permit = permit;
        let client = runner.guest(binding, shutdown);
        match operation {
            Operation::Upload(upload) => {
                let bytes = STANDARD
                    .decode(upload.base64)
                    .map_err(|_| ControlError::InvalidRequest)?;
                if bytes.len() as u64 > MAX_FILE {
                    return Err(ControlError::InvalidRequest.into());
                }
                client
                    .upload_with_id(id, upload.path, &bytes, deadline)
                    .map_err(guest_failure)?;
                Ok(StatusCode::NO_CONTENT.into_response())
            }
            Operation::Download(download) => {
                let bytes = client
                    .download_with_id(id, download.path, deadline)
                    .map_err(guest_failure)?;
                Ok((
                    [
                        (header::CONTENT_TYPE, "application/octet-stream"),
                        (header::CACHE_CONTROL, "no-store"),
                    ],
                    bytes,
                )
                    .into_response())
            }
            Operation::Cancel(cancel) => {
                client
                    .cancel(cancel.command, deadline)
                    .map_err(guest_failure)?;
                Ok(StatusCode::NO_CONTENT.into_response())
            }
            Operation::Shutdown => {
                client.shutdown(deadline).map_err(guest_failure)?;
                Ok(StatusCode::NO_CONTENT.into_response())
            }
            Operation::Execute(_) => unreachable!(),
        }
    })
    .await
    .map_err(|_| ControlError::TemporarilyUnavailable)?
}

fn guest_failure(error: io::Error) -> Failure {
    match error.kind() {
        io::ErrorKind::InvalidInput => ControlError::InvalidRequest.into(),
        io::ErrorKind::AlreadyExists => ControlError::OperationConflict.into(),
        io::ErrorKind::NotFound => ControlError::NotFound.into(),
        io::ErrorKind::PermissionDenied => ControlError::StaleOwnership.into(),
        _ => error.into(),
    }
}

fn decode<T: for<'a> Deserialize<'a>>(
    body: &[u8],
    map: impl FnOnce(T) -> Operation,
) -> Result<(AttemptBinding, Uuid, Operation), Failure> {
    let Envelope { version, body } = serde_json::from_slice::<Envelope<Call<T>>>(body)
        .map_err(|_| ControlError::InvalidRequest)?;
    if version != VERSION {
        return Err(ControlError::UnsupportedVersion.into());
    }
    Ok((body.binding, body.operation_id, map(body.payload)))
}

fn emit(
    sender: &mpsc::Sender<Result<Bytes, Infallible>>,
    frame: Frame,
    deadline: Instant,
) -> io::Result<()> {
    let mut line = serde_json::to_vec(&versioned(frame).0)?;
    line.push(b'\n');
    let mut data = Ok(Bytes::from(line));
    let deadline = deadline.min(Instant::now() + Duration::from_secs(1));
    loop {
        match sender.try_send(data) {
            Ok(()) => return Ok(()),
            Err(mpsc::error::TrySendError::Closed(_)) => {
                return Err(io::ErrorKind::BrokenPipe.into());
            }
            Err(mpsc::error::TrySendError::Full(returned)) => data = returned,
        }
        if Instant::now() >= deadline {
            return Err(io::ErrorKind::TimedOut.into());
        }
        thread::sleep(STREAM_POLL);
    }
}
