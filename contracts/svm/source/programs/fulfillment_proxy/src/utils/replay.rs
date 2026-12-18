// SPDX-License-Identifier: MIT
use crate::errors::ErrorCode;
use anchor_lang::prelude::*;
use replay::ReplayError;

/// The authorization time rules the escrow applies, without its replay bitmap: the fulfillment
/// proxy refuses a repeat with its marker, so it needs only these.
pub fn check_time_window(issued_at: u64, deadline: u64, now_sec: u64) -> Result<()> {
    replay::check_time_window(issued_at, deadline, now_sec).map_err(map_error)
}

fn map_error(e: ReplayError) -> anchor_lang::error::Error {
    match e {
        ReplayError::DeadlineExpired => error!(ErrorCode::DeadlineExpired),
        ReplayError::InconsistentTimestamps => error!(ErrorCode::InconsistentTimestamps),
        ReplayError::FutureTransaction => error!(ErrorCode::FutureTransaction),
        ReplayError::ExpiredTransaction => error!(ErrorCode::ExpiredTransaction),
        ReplayError::DeadlineTooFarInFuture => error!(ErrorCode::DeadlineTooFarInFuture),
        // The window never raises these two; the arms keep the match exhaustive and the error
        // codes unchanged, since removing a variant would renumber every code after it.
        ReplayError::InvalidSlot => error!(ErrorCode::InvalidSlot),
        ReplayError::DuplicateTransaction => error!(ErrorCode::AlreadyFulfilled),
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    /// The replay crate owns the wording and Anchor's `#[msg]` cannot read it, so this is what stops
    /// the two copies drifting. Driven off `ReplayError::ALL`, so adding a variant to the crate
    /// without giving it a case here fails to compile rather than silently going unchecked.
    #[test]
    fn replay_messages_match_the_crate() {
        for source in ReplayError::ALL {
            let mapped = match source {
                ReplayError::DeadlineExpired => ErrorCode::DeadlineExpired,
                ReplayError::InconsistentTimestamps => ErrorCode::InconsistentTimestamps,
                ReplayError::FutureTransaction => ErrorCode::FutureTransaction,
                ReplayError::ExpiredTransaction => ErrorCode::ExpiredTransaction,
                ReplayError::DeadlineTooFarInFuture => ErrorCode::DeadlineTooFarInFuture,
                ReplayError::InvalidSlot => ErrorCode::InvalidSlot,
                // Deliberately renamed, so it is pinned separately below rather than compared here.
                ReplayError::DuplicateTransaction => continue,
            };
            assert_eq!(
                mapped.to_string(),
                source.message(),
                "{source:?} wording drifted from the replay crate"
            );
        }
    }

    /// The one deliberate rename. Pinned to a literal rather than a loose `contains`, so a reword
    /// that stopped telling the caller the quote was already fulfilled would fail here.
    #[test]
    fn duplicate_is_renamed_deliberately() {
        assert_eq!(
            ErrorCode::AlreadyFulfilled.to_string(),
            "This quote has already been strictly fulfilled"
        );
    }
}
