//! Loop on a phone (doc/MOBILE.md). The phone holds no Loop of its own: it is a remote for the one
//! running on the user's computer. This crate is the thin native part: it keeps the pairing and the
//! encrypted connection (`loop-e2e`), and gives the web UI two things:
//!
//! * `remote_call(cmd, args)`: run a host command. The UI uses the same `loop.*` calls as the desktop
//!   (`src/loop/api.ts`); only the transport differs (`src/mobile/remote.ts`).
//! * the computer's events, re-emitted under the same names the desktop uses (`loop://changed`,
//!   `loop://chat-delta`…), plus `remote://status` and `remote://alert`.
//!
//! The pairing and its keys are kept in the app's private storage. (Moving the keys into the
//! system keystore, and the confirmation key behind Face ID, is the next step.)

mod files;
use loop_e2e::PairingLink;
use loop_e2e::phone::{Phone, PhoneEvent, PhoneState, Status, pair};
use serde::{Deserialize, Serialize};
use serde_json::Value;
use std::path::PathBuf;
use std::sync::{Arc, Mutex};
use tauri::{AppHandle, Emitter, Manager, State};

/// What is saved between runs.
#[derive(Serialize, Deserialize)]
struct Saved {
    state: PhoneState,
    /// The relay's shared token (a development stand-in for the Loop account's login).
    token: String,
}

#[derive(Default)]
struct Inner {
    saved: Option<Saved>,
    phone: Option<Phone>,
    status: Option<Status>,
}

struct Shared {
    file: PathBuf,
    inner: Mutex<Inner>,
}

type Sh<'a> = State<'a, Arc<Shared>>;

fn load(file: &PathBuf) -> Option<Saved> {
    serde_json::from_slice(&std::fs::read(file).ok()?).ok()
}

fn save(file: &PathBuf, s: &Saved) -> Result<(), String> {
    if let Some(d) = file.parent() {
        std::fs::create_dir_all(d).map_err(|e| e.to_string())?;
    }
    std::fs::write(file, serde_json::to_vec(s).map_err(|e| e.to_string())?)
        .map_err(|e| format!("cannot save the pairing: {e}"))
}

/// What the screen needs to know.
#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
struct StatusView {
    paired: bool,
    host_name: Option<String>,
    name: Option<String>,
    /// This phone's id on the computer (it names the phone that holds a takeover).
    self_id: Option<String>,
    status: Option<Status>,
}

fn view(inner: &Inner) -> StatusView {
    StatusView {
        paired: inner.saved.is_some(),
        host_name: inner.saved.as_ref().map(|s| s.state.host_name.clone()),
        name: inner.saved.as_ref().map(|s| s.state.name.clone()),
        self_id: inner
            .saved
            .as_ref()
            .map(|s| loop_e2e::device_id(&s.state.keys.public)),
        status: inner.status.clone(),
    }
}

/// A command the computer refused because it wants the user's Face ID / fingerprint first.
fn wants_confirmation(err: &str) -> bool {
    err.starts_with("confirm-required:")
}

/// The runtime the connection runs on. Called from an async command (just paired) we are already on one, and
/// blocking inside it would panic. Called from `setup` (the app starting with a saved pairing) we are on the
/// main thread with none: use Tauri's own.
fn runtime() -> tokio::runtime::Handle {
    tokio::runtime::Handle::try_current().unwrap_or_else(|_| {
        tauri::async_runtime::block_on(async { tokio::runtime::Handle::current() })
    })
}

/// Start (or restart) the connection for a saved pairing and pass its events to the UI.
fn start(app: &AppHandle, shared: &Arc<Shared>, saved: &Saved) -> Result<(), String> {
    let signer = Arc::new(saved.state.soft_signer()?);
    let (phone, mut rx) =
        Phone::spawn_on(&runtime(), saved.state.clone(), saved.token.clone(), signer);
    shared.inner.lock().unwrap().phone = Some(phone);
    let (app, shared) = (app.clone(), shared.clone());
    tauri::async_runtime::spawn(async move {
        while let Some(ev) = rx.recv().await {
            match ev {
                PhoneEvent::Status(s) => {
                    shared.inner.lock().unwrap().status = Some(s.clone());
                    let _ = app.emit("remote://status", s);
                }
                // The computer's events keep the names the desktop UI already listens for.
                PhoneEvent::Evt { name, payload } => {
                    let _ = app.emit(&format!("loop://{name}"), payload);
                }
                PhoneEvent::Alert {
                    host,
                    since,
                    next_task_at,
                } => {
                    let _ = app.emit("remote://alert", serde_json::json!({ "host": host, "since": since, "nextTaskAt": next_task_at }));
                }
            }
        }
    });
    Ok(())
}

#[tauri::command]
fn remote_status(shared: Sh<'_>) -> StatusView {
    view(&shared.inner.lock().unwrap())
}

/// Pair with the computer whose QR code (`loop://pair/…`) was scanned. Waits for the user to say
/// yes on the computer. Returns the computer's name.
#[tauri::command]
async fn remote_pair(
    app: AppHandle,
    shared: Sh<'_>,
    link: String,
    token: String,
    name: String,
) -> Result<String, String> {
    let link = PairingLink::parse(&link).map_err(|e| e.to_string())?;
    let code = link.code_bytes().map_err(|e| e.to_string())?;
    let phone_state = PhoneState::for_link(
        &link,
        if name.trim().is_empty() {
            "我的手机"
        } else {
            name.trim()
        },
    );
    pair(&phone_state, &token, code).await?;
    let saved = Saved {
        state: phone_state,
        token,
    };
    save(&shared.file, &saved)?;
    let host_name = saved.state.host_name.clone();
    let sh = shared.inner();
    start(&app, sh, &saved)?;
    let mut g = sh.inner.lock().unwrap();
    g.saved = Some(saved);
    Ok(host_name)
}

/// Run a command on the computer. If it wants a confirmation, ask for it (Face ID, when that is
/// connected) and send it again signed; otherwise it runs as it is.
#[tauri::command]
async fn remote_call(shared: Sh<'_>, cmd: String, args: Option<Value>) -> Result<Value, String> {
    let phone = shared
        .inner
        .lock()
        .unwrap()
        .phone
        .clone()
        .ok_or_else(|| "not-paired".to_string())?;
    let args = args.unwrap_or(Value::Null);
    match phone.call(&cmd, args.clone(), false).await {
        Err(e) if wants_confirmation(&e) => phone.call(&cmd, args, true).await,
        r => r,
    }
}

/// Forget the computer: delete the pairing and stop. (The computer still lists this phone until it is removed there.)
#[tauri::command]
fn remote_forget(shared: Sh<'_>) -> Result<(), String> {
    let _ = std::fs::remove_file(&shared.file);
    let mut g = shared.inner.lock().unwrap();
    *g = Inner::default();
    Ok(())
}

#[cfg_attr(mobile, tauri::mobile_entry_point)]
pub fn run() {
    let _ = env_logger::Builder::from_env(env_logger::Env::default().default_filter_or("info"))
        .try_init();
    let builder = tauri::Builder::default();
    #[cfg(target_os = "android")]
    let builder = builder.plugin(
        tauri::plugin::Builder::<tauri::Wry>::new("loopmedia")
            .setup(|app, api| {
                let handle = api.register_android_plugin("com.loop.mobile", "LoopMediaPlugin")?;
                app.manage(handle);
                Ok(())
            })
            .build(),
    );
    builder
        .setup(|app| {
            let dir = app.path().app_data_dir()?;
            let shared = Arc::new(Shared {
                file: dir.join("phone.json"),
                inner: Mutex::new(Inner::default()),
            });
            if let Some(saved) = load(&shared.file) {
                if let Err(e) = start(app.handle(), &shared, &saved) {
                    log::warn!("cannot start the saved pairing: {e}");
                }
                shared.inner.lock().unwrap().saved = Some(saved);
            }
            app.manage(shared);
            Ok(())
        })
        .invoke_handler(tauri::generate_handler![
            files::mobile_files,
            remote_status,
            remote_pair,
            remote_call,
            remote_forget
        ])
        .run(tauri::generate_context!())
        .expect("error while running Loop");
}

#[cfg(test)]
mod tests {
    use super::*;

    // Both ways the connection gets started: just paired (inside an async command, a runtime is running) and at launch
    // with a saved pairing (the main thread, none is). The first one panicked once and left the phone stuck on 「等你点允许」.
    #[tokio::test]
    async fn the_runtime_can_be_found_from_inside_an_async_command() {
        let h = runtime();
        assert_eq!(h.spawn(async { 7 }).await.unwrap(), 7);
    }

    #[test]
    fn the_runtime_can_be_found_from_a_thread_with_none() {
        assert!(tokio::runtime::Handle::try_current().is_err());
        let h = runtime();
        assert_eq!(
            tauri::async_runtime::block_on(async move { h.spawn(async { 7 }).await.unwrap() }),
            7
        );
    }

    #[test]
    fn only_the_computers_confirmation_demand_triggers_a_signed_retry() {
        assert!(wants_confirmation("confirm-required:loop_send_draft"));
        assert!(!wants_confirmation("confirm-invalid"));
        assert!(!wants_confirmation("host-only:loop_install_apk"));
        assert!(!wants_confirmation("unavailable:loop_mcp_save"));
        assert!(!wants_confirmation("loop_send_draft confirm-required:"));
    }

    #[test]
    fn a_saved_pairing_survives_a_restart() {
        let dir = std::env::temp_dir().join(format!("loop-mobile-test-{}", std::process::id()));
        let _ = std::fs::remove_dir_all(&dir);
        let file = dir.join("phone.json");
        assert!(load(&file).is_none());
        let link = PairingLink {
            relay: "ws://r:1".into(),
            account: "a".into(),
            host: "mac".into(),
            name: "我的 Mac".into(),
            key: loop_e2e::b64(&[1u8; 32]),
            code: loop_e2e::b64(&[2u8; 32]),
        };
        let st = PhoneState::for_link(&link, "小林的 iPhone");
        save(
            &file,
            &Saved {
                state: st.clone(),
                token: "t".into(),
            },
        )
        .unwrap();
        let back = load(&file).unwrap();
        assert_eq!(
            (back.state.device_id, back.state.host, back.token),
            (st.device_id, "mac".to_string(), "t".to_string())
        );
        std::fs::write(&file, "broken").unwrap();
        assert!(
            load(&file).is_none(),
            "a broken file means unpaired, not a crash"
        );
        let _ = std::fs::remove_dir_all(&dir);
    }
}
