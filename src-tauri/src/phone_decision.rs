//! The model cannot invoke this command. All clients reference a single pending question.
use crate::{commands::AppState, phone_task_cmds::refresh};
use serde_json::{Value, json};
use tauri::State;

#[tauri::command]
pub async fn loop_decide(
    state: State<'_, AppState>,
    ask_id: String,
    thread_id: String,
    text: String,
) -> Result<Value, String> {
    decide_impl(&state, ask_id, thread_id, text).await
}

pub async fn decide_impl(
    state: &AppState,
    ask_id: String,
    thread_id: String,
    text: String,
) -> Result<Value, String> {
    let engine = &state.engine;
    let s = &engine.store;
    let reply = loop_core::phone_task::decision::reply(
        s,
        engine.agent.as_ref(),
        &ask_id,
        &thread_id,
        &text,
    )
    .await
    .map_err(|error| format!("{error:#}"))?;
    engine.bus.emit("changed", json!([]));
    if let Some(id) = reply["toErrand"].as_str() {
        refresh(&engine.bus, s, id);
    }
    Ok(reply)
}
