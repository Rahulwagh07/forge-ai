use serde::{Deserialize, Serialize};

#[derive(Clone, Copy, Debug, Deserialize, Eq, PartialEq, Serialize)]
#[serde(rename_all = "snake_case")]
pub enum State {
    Reserved,
    Booting,
    Executing,
    Cleaning,
    Ended,
}

/// Observations from the component that owns and verifies each transition.
#[derive(Clone, Copy, Debug, Eq, PartialEq)]
pub enum Observation {
    CreateIntentPersisted,
    WorkspaceReady,
    CleanupRequested,
    ResourcesRemoved,
}

#[derive(Clone, Copy, Debug, Eq, PartialEq)]
pub struct InvalidTransition;

impl State {
    pub fn advance(self, observed: Observation) -> Result<Self, InvalidTransition> {
        use Observation::*;
        use State::*;

        match (self, observed) {
            (Reserved, CreateIntentPersisted) => Ok(Booting),
            (Booting, WorkspaceReady) => Ok(Executing),
            (Reserved | Booting | Executing | Cleaning, CleanupRequested) => Ok(Cleaning),
            (Cleaning, ResourcesRemoved) => Ok(Ended),
            _ => Err(InvalidTransition),
        }
    }
}

#[cfg(test)]
mod tests {
    use super::{Observation::*, State::*, *};

    #[test]
    fn failed_boot_holds_the_reservation_until_cleanup_is_verified() {
        let state = Reserved.advance(CreateIntentPersisted).unwrap();
        assert_eq!(state.advance(ResourcesRemoved), Err(InvalidTransition));
        let state = state.advance(CleanupRequested).unwrap();
        assert_eq!(state.advance(WorkspaceReady), Err(InvalidTransition));
        assert_eq!(state.advance(CleanupRequested), Ok(Cleaning));
        let state = state.advance(ResourcesRemoved).unwrap();
        assert_eq!(state.advance(CreateIntentPersisted), Err(InvalidTransition));
    }
}
