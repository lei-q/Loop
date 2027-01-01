//! Shared history snapshots and digests used by chat turns and Alma migration.
//!
//! Keeping these helpers together prevents send, import, and migration planning
//! from silently disagreeing about what counts as changed history.

use anyhow::Result;
use loop_core::Store;
use serde_json::{Value, json};
use sha2::{Digest, Sha256};

pub(crate) fn history_digest(messages: &[Value]) -> Result<String> {
    Ok(format!(
        "{:x}",
        Sha256::digest(serde_json::to_vec(messages)?)
    ))
}

pub(crate) fn history_changed(messages: &[Value], synced_digest: Option<&str>) -> Result<bool> {
    let Some(synced) = synced_digest else {
        return Ok(true);
    };
    Ok(history_digest(messages)? != synced)
}

/// The persisted LOOP topic summary shared by send, import, and migration.
pub(crate) fn history_summary(store: &Store, thread_id: &str) -> Result<Option<String>> {
    Ok(loop_core::chat::summary_of(store, thread_id)?
        .0
        .filter(|summary| !summary.trim().is_empty()))
}

/// Digest the exact local message snapshot together with its current summary.
pub(crate) fn imported_history_digest(
    store: &Store,
    thread_id: &str,
    messages: &[Value],
) -> Result<String> {
    history_digest(&[json!({
        "messages": messages,
        "summary": history_summary(store, thread_id)?,
    })])
}

