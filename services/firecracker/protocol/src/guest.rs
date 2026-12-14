use serde::{Deserialize, Serialize};
use uuid::Uuid;

pub const PORT: u32 = 4050;
pub const MAX_CHUNK: usize = 4096;
pub const MAX_FILE: u64 = 8 * 1024 * 1024;
pub const MAX_OUTPUT: usize = 1024 * 1024;
pub const MAX_COMMAND_MS: u64 = 120_000;

#[derive(Debug, Deserialize, Serialize)]
#[serde(deny_unknown_fields)]
pub struct Request {
    pub id: Uuid,
    pub action: Action,
}

#[derive(Debug, Deserialize, Serialize)]
#[serde(tag = "type", rename_all = "snake_case", deny_unknown_fields)]
pub enum Action {
    Execute { argv: Vec<String>, timeout_ms: u64 },
    Upload { path: String, size: u64 },
    Download { path: String },
    Cancel { command: Uuid },
    Shutdown,
}

#[derive(Debug, Deserialize, Serialize)]
#[serde(tag = "type", rename_all = "snake_case", deny_unknown_fields)]
pub enum Frame {
    Started,
    Output {
        channel: Channel,
        data: Vec<u8>,
    },
    Exit {
        code: Option<i32>,
        signal: Option<i32>,
        outcome: Outcome,
        truncated: bool,
    },
    File {
        size: u64,
    },
    Data {
        bytes: Vec<u8>,
    },
    Done,
    Error {
        reason: Rejection,
    },
}

#[derive(Clone, Copy, Debug, Deserialize, Eq, PartialEq, Serialize)]
#[serde(rename_all = "snake_case")]
pub enum Channel {
    Stdout,
    Stderr,
}

#[derive(Clone, Copy, Debug, Deserialize, Eq, PartialEq, Serialize)]
#[serde(rename_all = "snake_case")]
pub enum Outcome {
    Exited,
    Cancelled,
    TimedOut,
}

#[derive(Clone, Copy, Debug, Deserialize, Eq, PartialEq, Serialize)]
#[serde(rename_all = "snake_case")]
pub enum Rejection {
    Invalid,
    Busy,
    Duplicate,
    UnknownCommand,
    Failed,
}

#[cfg(target_os = "linux")]
pub mod wire;
