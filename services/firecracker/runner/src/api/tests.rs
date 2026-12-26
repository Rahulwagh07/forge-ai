use std::{
    fs::Permissions,
    io,
    num::{NonZeroU16, NonZeroU32, NonZeroU64},
    os::unix::fs::PermissionsExt,
    sync::atomic::{AtomicBool, AtomicUsize, Ordering},
};

use axum::{
    body::{Body, to_bytes},
    http::Request,
};
use ed25519_dalek::{Signer, SigningKey};
use forge_firecracker_protocol::{
    control::{AttemptAction, AttemptBinding, Resources, RunnerBoot, RunnerHealth},
    lifecycle::State,
};
use serde::de::DeserializeOwned;
use tempfile::{Builder, TempDir};
use tower::ServiceExt;
use uuid::Uuid;

use super::*;
use crate::{CreateIntent, Host, RunnerConfig};

fn private_dir() -> TempDir {
    Builder::new()
        .permissions(Permissions::from_mode(0o700))
        .tempdir()
        .unwrap()
}

#[derive(Default)]
struct HostFixture {
    creates: AtomicUsize,
    destroys: AtomicUsize,
    fail_create: AtomicBool,
    fail_destroy: AtomicBool,
}

impl Host for Arc<HostFixture> {
    fn create(&self, _: &CreateIntent, _: Instant) -> io::Result<()> {
        self.creates.fetch_add(1, Ordering::Relaxed);
        if self.fail_create.load(Ordering::Relaxed) {
            return Err(io::Error::other("boot failed"));
        }
        Ok(())
    }

    fn destroy(&self, _: AttemptBinding, _: Instant) -> io::Result<()> {
        self.destroys.fetch_add(1, Ordering::Relaxed);
        if self.fail_destroy.load(Ordering::Relaxed) {
            return Err(io::Error::other("resources remain"));
        }
        Ok(())
    }
}

fn boot(id: u128) -> RunnerBoot {
    RunnerBoot {
        runner_id: Uuid::from_u128(1),
        boot_id: Uuid::from_u128(id),
    }
}

fn binding(host: RunnerBoot) -> AttemptBinding {
    AttemptBinding {
        host,
        attempt_id: Uuid::from_u128(3),
        reservation_id: Uuid::from_u128(4),
        generation: NonZeroU32::new(1).unwrap(),
    }
}

const RELEASE: [u8; 32] = [7; 32];

fn resources() -> Resources {
    Resources {
        vcpus: NonZeroU16::new(1).unwrap(),
        memory_mib: NonZeroU32::new(128).unwrap(),
        workspace_bytes: NonZeroU64::new(16_384).unwrap(),
    }
}

fn config(boot: RunnerBoot, signer: &SigningKey) -> RunnerConfig {
    RunnerConfig {
        boot,
        worker_key: signer.verifying_key(),
        drain_key: Some(SigningKey::from_bytes(&[9; 32]).verifying_key()),
        release_sha256: RELEASE,
        capacity: resources(),
    }
}

fn operation(binding: AttemptBinding, id: u128, action: AttemptAction) -> AttemptRequest {
    AttemptRequest {
        binding,
        operation_id: Uuid::from_u128(id),
        action,
    }
}

fn create(binding: AttemptBinding) -> AttemptRequest {
    operation(
        binding,
        5,
        AttemptAction::Create {
            release_sha256: RELEASE,
            resources: resources(),
        },
    )
}

fn signed_request<T: Serialize>(
    path: &str,
    signed_path: &str,
    body: T,
    signer: &SigningKey,
    expiry: u64,
) -> Request<Body> {
    let body = serde_json::to_vec(&Envelope {
        version: VERSION,
        body,
    })
    .unwrap();
    let signature = signer.sign(&signed_message(signed_path, expiry, &body));
    Request::post(path)
        .header(EXPIRES_HEADER, expiry)
        .header(SIGNATURE_HEADER, hex::encode(signature.to_bytes()))
        .body(Body::from(body))
        .unwrap()
}

fn clock_ms() -> u64 {
    u64::try_from(
        SystemTime::now()
            .duration_since(UNIX_EPOCH)
            .unwrap()
            .as_millis(),
    )
    .unwrap()
}

async fn call<T: Serialize>(router: &Router, path: &str, body: T, signer: &SigningKey) -> Response {
    router
        .clone()
        .oneshot(signed_request(
            path,
            path,
            body,
            signer,
            clock_ms() + 10_000,
        ))
        .await
        .unwrap()
}

async fn payload<T: DeserializeOwned>(response: Response) -> T {
    assert_eq!(response.status(), StatusCode::OK);
    let bytes = to_bytes(response.into_body(), MAX_BODY_BYTES)
        .await
        .unwrap();
    Envelope::<T>::decode(&bytes).unwrap()
}

#[tokio::test]
async fn drain_is_boot_scoped_and_survives_a_daemon_restart() {
    let dir = private_dir();
    // Previous versions stored only the attempt map.
    std::fs::write(dir.path().join("state.json"), "{}").unwrap();
    let worker = SigningKey::from_bytes(&[7; 32]);
    let operator = SigningKey::from_bytes(&[9; 32]);
    let enrolled = boot(2);
    let report = |host| RunnerRequest::Drain {
        host,
        operation_id: Uuid::from_u128(99),
    };
    {
        let runner = Runner::open(
            dir.path(),
            config(enrolled, &worker),
            Arc::new(HostFixture::default()),
        )
        .unwrap();
        let router = attempt_router(Arc::new(runner));
        assert_eq!(
            call(&router, DRAIN, report(enrolled), &worker)
                .await
                .status(),
            StatusCode::FORBIDDEN
        );
        assert_eq!(
            call(&router, DRAIN, report(boot(3)), &operator)
                .await
                .status(),
            StatusCode::CONFLICT
        );
        let status: DrainStatus =
            payload(call(&router, DRAIN, report(enrolled), &operator).await).await;
        assert_eq!(status.active_attempts, 0);
    }
    {
        let runner = Runner::open(
            dir.path(),
            config(enrolled, &worker),
            Arc::new(HostFixture::default()),
        )
        .unwrap();
        let router = attempt_router(Arc::new(runner));
        assert_eq!(
            call(&router, CREATE.path, create(binding(enrolled)), &worker)
                .await
                .status(),
            StatusCode::SERVICE_UNAVAILABLE
        );
    }
    let next = boot(3);
    let runner = Runner::open(
        dir.path(),
        config(next, &worker),
        Arc::new(HostFixture::default()),
    )
    .unwrap();
    let router = attempt_router(Arc::new(runner));
    assert_eq!(
        call(&router, CREATE.path, create(binding(next)), &worker)
            .await
            .status(),
        StatusCode::OK
    );
}

#[tokio::test]
async fn create_and_destroy_are_idempotent_and_hold_capacity_until_cleanup() {
    let dir = private_dir();
    let signer = SigningKey::from_bytes(&[1; 32]);
    let host = Arc::new(HostFixture::default());
    let boot = boot(2);
    let binding = binding(boot);
    let runner = Arc::new(Runner::open(dir.path(), config(boot, &signer), host.clone()).unwrap());
    let router = attempt_router(runner.clone());
    let request = create(binding);
    for _ in 0..2 {
        let status: AttemptStatus =
            payload(call(&router, CREATE.path, &request, &signer).await).await;
        assert_eq!(status.state, State::Booting);
    }
    assert_eq!(host.creates.load(Ordering::Relaxed), 1);
    let changed = AttemptRequest {
        action: AttemptAction::Create {
            release_sha256: [9; 32],
            resources: resources(),
        },
        ..request.clone()
    };
    assert_eq!(
        call(&router, CREATE.path, changed, &signer).await.status(),
        StatusCode::CONFLICT
    );
    let another = create(AttemptBinding {
        attempt_id: Uuid::from_u128(30),
        reservation_id: Uuid::from_u128(40),
        ..binding
    });
    assert_eq!(
        call(&router, CREATE.path, &another, &signer).await.status(),
        StatusCode::TOO_MANY_REQUESTS
    );
    let destroy = operation(binding, 6, AttemptAction::Destroy);
    host.fail_destroy.store(true, Ordering::Relaxed);
    assert_eq!(
        call(&router, DESTROY.path, &destroy, &signer)
            .await
            .status(),
        StatusCode::SERVICE_UNAVAILABLE
    );
    let inspect = operation(binding, 7, AttemptAction::Inspect);
    let status: AttemptStatus = payload(call(&router, INSPECT.path, inspect, &signer).await).await;
    assert_eq!(status.state, State::Cleaning);
    assert!(status.recovery_required);
    assert_eq!(
        call(&router, CREATE.path, &another, &signer).await.status(),
        StatusCode::SERVICE_UNAVAILABLE
    );
    host.fail_destroy.store(false, Ordering::Relaxed);
    for _ in 0..2 {
        let status: AttemptStatus =
            payload(call(&router, DESTROY.path, &destroy, &signer).await).await;
        assert_eq!(status.state, State::Ended);
    }
    let status: AttemptStatus = payload(call(&router, CREATE.path, request, &signer).await).await;
    assert_eq!(status.state, State::Ended);
    assert_eq!(host.destroys.load(Ordering::Relaxed), 2);
    assert_eq!(host.creates.load(Ordering::Relaxed), 1);
    assert_eq!(
        call(&router, CREATE.path, another, &signer).await.status(),
        StatusCode::OK
    );
}

#[tokio::test]
async fn concurrent_creates_never_exceed_two_vm_capacity() {
    let dir = private_dir();
    let signer = SigningKey::from_bytes(&[1; 32]);
    let host = Arc::new(HostFixture::default());
    let boot = boot(2);
    let mut limits = config(boot, &signer);
    limits.capacity = Resources {
        vcpus: NonZeroU16::new(2).unwrap(),
        memory_mib: NonZeroU32::new(256).unwrap(),
        workspace_bytes: NonZeroU64::new(32_768).unwrap(),
    };
    let runner = Arc::new(Runner::open(dir.path(), limits, host.clone()).unwrap());
    let router = attempt_router(runner);
    let attempts = [10, 20, 30].map(|id| AttemptBinding {
        attempt_id: Uuid::from_u128(id),
        reservation_id: Uuid::from_u128(id + 1),
        ..binding(boot)
    });

    let (first, second, third) = tokio::join!(
        call(&router, CREATE.path, create(attempts[0]), &signer),
        call(&router, CREATE.path, create(attempts[1]), &signer),
        call(&router, CREATE.path, create(attempts[2]), &signer),
    );
    let outcomes = [first.status(), second.status(), third.status()];
    assert_eq!(host.creates.load(Ordering::Relaxed), 2);
    let mut rejected = None;
    for (attempt, status) in attempts.into_iter().zip(outcomes) {
        if status == StatusCode::TOO_MANY_REQUESTS {
            assert!(rejected.replace(attempt).is_none());
            continue;
        }
        assert_eq!(status, StatusCode::OK);
        let destroy = operation(attempt, 6, AttemptAction::Destroy);
        assert_eq!(
            call(&router, DESTROY.path, destroy, &signer).await.status(),
            StatusCode::OK
        );
    }
    assert_eq!(
        call(&router, CREATE.path, create(rejected.unwrap()), &signer)
            .await
            .status(),
        StatusCode::OK
    );
}

#[tokio::test]
async fn stale_and_replayed_operations_cannot_start_a_vm_after_restart() {
    let dir = private_dir();
    let signer = SigningKey::from_bytes(&[2; 32]);
    let host = Arc::new(HostFixture::default());
    let previous = boot(2);
    let current = boot(3);
    let old_binding = binding(previous);
    {
        let runner = Runner::open(dir.path(), config(previous, &signer), host.clone()).unwrap();
        let router = attempt_router(Arc::new(runner));
        host.fail_create.store(true, Ordering::Relaxed);
        host.fail_destroy.store(true, Ordering::Relaxed);
        assert_eq!(
            call(&router, CREATE.path, create(old_binding), &signer)
                .await
                .status(),
            StatusCode::SERVICE_UNAVAILABLE
        );
    }
    let runner =
        Arc::new(Runner::open(dir.path(), config(current, &signer), host.clone()).unwrap());
    let router = attempt_router(runner.clone());
    assert_eq!(
        call(&router, CREATE.path, create(old_binding), &signer)
            .await
            .status(),
        StatusCode::CONFLICT
    );
    let next = AttemptBinding {
        attempt_id: Uuid::from_u128(30),
        reservation_id: Uuid::from_u128(40),
        ..binding(current)
    };
    assert_eq!(
        call(&router, CREATE.path, create(next), &signer)
            .await
            .status(),
        StatusCode::SERVICE_UNAVAILABLE
    );
    host.fail_destroy.store(false, Ordering::Relaxed);
    runner
        .recover(Instant::now() + Duration::from_secs(1))
        .unwrap();
    let destroy = operation(next, 8, AttemptAction::Destroy);
    assert_eq!(
        call(&router, DESTROY.path, destroy, &signer).await.status(),
        StatusCode::OK
    );
    assert_eq!(
        call(&router, CREATE.path, create(next), &signer)
            .await
            .status(),
        StatusCode::CONFLICT
    );
    assert_eq!(host.creates.load(Ordering::Relaxed), 1);
}

#[tokio::test]
async fn attempt_endpoints_reject_invalid_signatures_and_expiry_before_host_work() {
    let dir = private_dir();
    let signer = SigningKey::from_bytes(&[3; 32]);
    let wrong_signer = SigningKey::from_bytes(&[4; 32]);
    let host = Arc::new(HostFixture::default());
    let boot = boot(2);
    let runner = Runner::open(dir.path(), config(boot, &signer), host.clone()).unwrap();
    let router = attempt_router(Arc::new(runner));
    let body = create(binding(boot));
    let now = clock_ms();
    let expiry = now + 10_000;
    for request in [
        signed_request(CREATE.path, INSPECT.path, &body, &signer, expiry),
        signed_request(CREATE.path, CREATE.path, &body, &wrong_signer, expiry),
        signed_request(CREATE.path, CREATE.path, &body, &signer, now - 1),
        signed_request(CREATE.path, CREATE.path, &body, &signer, now + 60_000),
    ] {
        assert_eq!(
            router.clone().oneshot(request).await.unwrap().status(),
            StatusCode::FORBIDDEN
        );
    }
    let mismatched = AttemptRequest {
        action: AttemptAction::Create {
            release_sha256: [9; 32],
            resources: resources(),
        },
        ..body
    };
    assert_eq!(
        call(&router, CREATE.path, mismatched, &signer)
            .await
            .status(),
        StatusCode::CONFLICT
    );
    assert_eq!(host.creates.load(Ordering::Relaxed), 0);
}

#[tokio::test]
async fn registration_binds_to_enrolled_boot_and_persists_the_heartbeat_revision() {
    let dir = private_dir();
    let signer = SigningKey::from_bytes(&[5; 32]);
    let previous = boot(2);
    let current = boot(3);
    let report = |host| RunnerReport::Register {
        host,
        capacity: resources(),
        release_sha256: RELEASE,
    };
    let heartbeat = |revision| RunnerReport::Heartbeat {
        host: current,
        inventory_revision: NonZeroU64::new(revision).unwrap(),
        health: RunnerHealth::Ready,
        release_sha256: RELEASE,
        active_attempts: 0,
        cleaning_attempts: 0,
    };
    {
        let registration =
            Registration::open(dir.path(), current, signer.verifying_key(), RELEASE).unwrap();
        let router = registration_router(Arc::new(registration));
        assert_eq!(
            call(&router, REGISTER, report(previous), &signer)
                .await
                .status(),
            StatusCode::CONFLICT
        );
        let status: RegistrationStatus =
            payload(call(&router, REGISTER, report(current), &signer).await).await;
        assert_eq!(status.health, RunnerHealth::Reconciling);
        let status: RegistrationStatus =
            payload(call(&router, HEARTBEAT, heartbeat(2), &signer).await).await;
        assert_eq!(status.inventory_revision, 2);
    }
    let registration =
        Registration::open(dir.path(), current, signer.verifying_key(), RELEASE).unwrap();
    let router = registration_router(Arc::new(registration));
    assert_eq!(
        call(&router, HEARTBEAT, heartbeat(1), &signer)
            .await
            .status(),
        StatusCode::CONFLICT
    );
    let status: RegistrationStatus =
        payload(call(&router, HEARTBEAT, heartbeat(2), &signer).await).await;
    assert_eq!(status.health, RunnerHealth::Ready);
}
