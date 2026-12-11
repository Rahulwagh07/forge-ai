#![cfg(unix)]

mod api;
#[cfg(target_os = "linux")]
pub mod artifacts;
#[cfg(target_os = "linux")]
mod firecracker_wire;
#[cfg(target_os = "linux")]
pub mod guest;
#[cfg(target_os = "linux")]
pub mod jailer;
mod journal;
#[cfg(all(target_os = "linux", feature = "kvm-proof"))]
pub mod kvm_proof;
mod registration;
#[cfg(target_os = "linux")]
mod release;
mod runner;

pub use api::{attempt_router, registration_router};
pub use registration::{Registration, RegistrationStatus};
pub use runner::{CreateIntent, Host, LeaseRenewal, Runner, RunnerConfig};

use forge_firecracker_protocol::control::ControlError;

#[derive(Debug)]
pub(crate) struct Failure(pub ControlError);

impl std::fmt::Display for Failure {
    fn fmt(&self, formatter: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        write!(formatter, "{:?}", self.0)
    }
}

impl std::error::Error for Failure {}

impl From<ControlError> for Failure {
    fn from(error: ControlError) -> Self {
        Self(error)
    }
}

impl From<std::io::Error> for Failure {
    fn from(_: std::io::Error) -> Self {
        Self(ControlError::TemporarilyUnavailable)
    }
}
