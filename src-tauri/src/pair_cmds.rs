//! Pairing a phone with this computer (doc/MOBILE.md §6). Computer-only: these are Tauri commands
//! and not in the dispatch table, so a phone can never approve itself or another phone.

use crate::commands::AppState;
use crate::relay_link;
use loop_e2e::host::{PairedDevice, Pending};
use tauri::State;

type R<T> = Result<T, String>;

/// Is the relay configured and connected, how many phones are paired, is the computer being kept awake.
#[tauri::command]
pub fn loop_mobile_status() -> relay_link::MobileStatus {
    relay_link::status()
}

/// The relay address, token and account in effect (settings, environment or built in). Computer-only:
/// the token is shown to its owner here and never reaches a phone through `dispatch`.
#[tauri::command]
pub fn loop_relay_config() -> relay_link::RelayView {
    relay_link::relay_view()
}

/// Save the relay settings and reconnect. A blank field goes back to its default.
#[tauri::command]
pub fn loop_relay_save(
    state: State<'_, AppState>,
    url: String,
    token: String,
    account: String,
) -> R<()> {
    relay_link::relay_save(state.inner().clone(), &url, &token, &account)
}

/// Start over with a new account and token; every paired phone is removed.
#[tauri::command]
pub fn loop_relay_reset(state: State<'_, AppState>) -> R<()> {
    relay_link::relay_reset(state.inner().clone())
}

/// A QR code for a phone to scan (one use, five minutes).
#[tauri::command]
pub fn loop_pair_start() -> R<relay_link::PairOffer> {
    relay_link::pair_start()
}

#[tauri::command]
pub fn loop_pair_cancel() -> R<()> {
    relay_link::pair_cancel()
}

/// Phones that scanned the code and wait for a yes.
#[tauri::command]
pub fn loop_pair_pending() -> R<Vec<Pending>> {
    relay_link::pair_pending()
}

/// The user's answer. `from` is `Pending.from`.
#[tauri::command]
pub fn loop_pair_answer(
    from: String,
    approve: bool,
    files_only: Option<bool>,
) -> R<Option<PairedDevice>> {
    relay_link::pair_answer(&from, approve, files_only.unwrap_or(false))
}

#[tauri::command]
pub fn loop_paired_devices() -> R<Vec<PairedDevice>> {
    relay_link::paired_devices()
}

/// Forget a phone: it can no longer connect and what it held goes back to Loop.
#[tauri::command]
pub fn loop_pair_revoke(state: State<'_, AppState>, device_id: String) -> R<()> {
    relay_link::revoke(&state, &device_id)
}
