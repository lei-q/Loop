//! Commands for the Loop 账号 (see account.rs). Results go to the UI as JSON; every change of
//! the login state is also announced as `loop://account`.

use crate::account::{Account, Login, Registered};
use crate::commands::AppState;
use serde_json::{Value, json};
use std::sync::Arc;
use tauri::{AppHandle, Emitter, Manager, State};

type R<T> = Result<T, String>;

fn e(err: anyhow::Error) -> String {
    format!("{err}")
}

fn state_json(st: &AppState) -> Value {
    let mut s = serde_json::to_value(st.account.state()).unwrap_or(Value::Null);
    if st.engine.agent.credits_out_at() > 0 && s["loggedIn"] == true {
        s["outOfCredits"] = json!(true);
    }
    s
}

fn announce(app: &AppHandle) {
    if let Some(st) = app.try_state::<AppState>() {
        let _ = app.emit("loop://account", state_json(&st));
    }
}

#[tauri::command]
pub fn loop_me(state: State<'_, AppState>) -> R<Value> {
    me_impl(&state)
}

/// `loop_me` without Tauri: the host dispatch table (`dispatch.rs`) calls this too.
pub fn me_impl(state: &AppState) -> R<Value> {
    Ok(state_json(state))
}

#[tauri::command]
pub async fn loop_account_documents(state: State<'_, AppState>) -> R<Value> {
    account_documents_impl(&state).await
}

/// `loop_account_documents` without Tauri: the host dispatch table (`dispatch.rs`) calls this too.
pub async fn account_documents_impl(state: &AppState) -> R<Value> {
    state.account.documents().await.map_err(e)
}

#[tauri::command]
pub async fn loop_register_start(
    state: State<'_, AppState>,
    identifier: String,
    accepted: bool,
) -> R<Value> {
    state
        .account
        .register_start(&identifier, accepted)
        .await
        .map_err(e)
}

/// After registration, surface login failures separately so the UI never resubmits the code.
#[tauri::command]
pub async fn loop_register_complete(
    app: AppHandle,
    state: State<'_, AppState>,
    request: tauri::ipc::Request<'_>,
) -> R<Value> {
    let tauri::ipc::InvokeBody::Json(body @ Value::Object(_)) = request.body() else {
        return Err("注册参数必须是 JSON 对象".into());
    };
    let form: crate::account::Registration =
        serde::Deserialize::deserialize(body).map_err(|_| "注册参数缺失或格式错误")?;
    let result = match state.account.register_complete(&form).await.map_err(e)? {
        Registered::Login(login) => finish_login(&app, &state.account, login, &form.identifier),
        Registered::LoginFailed(error) => Err(error),
    };
    Ok(result.unwrap_or_else(|error| json!({ "loginError": error })))
}

#[tauri::command]
pub async fn loop_login(
    app: AppHandle,
    state: State<'_, AppState>,
    username: String,
    password: String,
    accepted: bool,
    remember: bool,
) -> R<Value> {
    let r = state
        .account
        .login(&username, &password, accepted, remember)
        .await
        .map_err(e)?;
    if matches!(r, Login::Done | Login::Window) {
        state
            .account
            .remember_credentials(&username, &password, remember)
            .map_err(e)?;
    }
    finish_login(&app, &state.account, r, &username)
}

#[tauri::command]
pub fn loop_remember_login_credentials(
    state: State<'_, AppState>,
    username: String,
    password: String,
    remember: bool,
) -> R<()> {
    state
        .account
        .remember_credentials(&username, &password, remember)
        .map_err(e)
}

fn finish_login(app: &AppHandle, account: &Arc<Account>, r: Login, hint: &str) -> R<Value> {
    match r {
        Login::Done => {
            state_after(app);
            Ok(json!({ "done": true }))
        }
        Login::Window => {
            open_window(app, account, Some(hint)).map_err(e)?;
            Ok(json!({ "window": true }))
        }
    }
}

fn state_after(app: &AppHandle) {
    announce(app);
    // The key may still be coming (account being set up): retry in the background.
    let app = app.clone();
    tauri::async_runtime::spawn(async move {
        for _ in 0..10 {
            let Some(st) = app.try_state::<AppState>() else {
                return;
            };
            if !st.account.key_pending() {
                break;
            }
            tokio::time::sleep(std::time::Duration::from_secs(30)).await;
            st.account.ensure_key(false).await;
            announce(&app);
        }
    });
}

/// 登录 in an in-app window showing the account center's own page (when the form can't do it:
/// a required action, a captcha). Never the external browser.
#[tauri::command]
pub fn loop_login_window(
    app: AppHandle,
    state: State<'_, AppState>,
    hint: Option<String>,
) -> R<()> {
    open_window(&app, &state.account, hint.as_deref()).map_err(e)
}

fn open_window(app: &AppHandle, account: &Arc<Account>, hint: Option<&str>) -> anyhow::Result<()> {
    if let Some(w) = app.get_webview_window("login") {
        let _ = w.close();
    }
    let p = account.begin(hint);
    let redirect = account.config().redirect;
    let (state, verifier) = (p.state.clone(), p.verifier.clone());
    let (acc, app2) = (account.clone(), app.clone());
    let url: tauri::Url = p.url.parse()?;
    let mut b = tauri::WebviewWindowBuilder::new(app, "login", tauri::WebviewUrl::External(url))
        .title("登录 Loop 账号")
        .inner_size(460.0, 680.0)
        .resizable(false)
        .center()
        .on_navigation(move |u| {
            let s = u.as_str();
            if !s.starts_with(&redirect) {
                return true;
            }
            // The redirect carries the code: finish here, don't load it.
            let (acc, app, s, state, verifier) = (
                acc.clone(),
                app2.clone(),
                s.to_string(),
                state.clone(),
                verifier.clone(),
            );
            tauri::async_runtime::spawn(async move {
                let res = match crate::account::code_from_redirect(&s, &state) {
                    Ok(code) => acc.finish(&code, &verifier).await,
                    Err(err) => Err(err),
                };
                if let Some(w) = app.get_webview_window("login") {
                    let _ = w.close();
                }
                match res {
                    Ok(()) => state_after(&app),
                    Err(err) => {
                        let _ = app.emit("loop://account-error", format!("{err}"));
                    }
                }
            });
            false
        });
    if let Some(main) = app.get_webview_window("main") {
        b = b.parent(&main)?;
    }
    b.build()?;
    Ok(())
}

#[tauri::command]
pub async fn loop_logout(app: AppHandle, state: State<'_, AppState>) -> R<()> {
    crate::browser::shutdown().await;
    state.account.logout().await;
    state.engine.agent.clear_credits_out();
    announce(&app);
    Ok(())
}

#[tauri::command]
pub async fn loop_forgot_start(state: State<'_, AppState>, identifier: String) -> R<Value> {
    state.account.forgot_start(&identifier).await.map_err(e)
}

#[tauri::command]
pub async fn loop_forgot_reset(
    state: State<'_, AppState>,
    challenge_id: String,
    identifier: String,
    code: String,
    new_password: String,
) -> R<()> {
    state
        .account
        .forgot_reset(&challenge_id, &identifier, &code, &new_password)
        .await
        .map_err(e)
}

#[tauri::command]
pub async fn loop_credits(state: State<'_, AppState>) -> R<Value> {
    credits_impl(&state).await
}

/// `loop_credits` without Tauri: the host dispatch table (`dispatch.rs`) calls this too.
pub async fn credits_impl(state: &AppState) -> R<Value> {
    let b = state.account.balance().await.map_err(e)?;
    if b["totalMicro"].as_i64().unwrap_or(0) > 2_000_000 {
        state.engine.agent.clear_credits_out();
    }
    Ok(b)
}

#[tauri::command]
pub async fn loop_credit_ledger(state: State<'_, AppState>, limit: Option<u32>) -> R<Value> {
    credit_ledger_impl(&state, limit).await
}

/// `loop_credit_ledger` without Tauri: the host dispatch table (`dispatch.rs`) calls this too.
pub async fn credit_ledger_impl(state: &AppState, limit: Option<u32>) -> R<Value> {
    state
        .account
        .ledger(limit.unwrap_or(50).min(200))
        .await
        .map_err(e)
}

#[tauri::command]
pub async fn loop_checkin_enabled(state: State<'_, AppState>) -> R<bool> {
    checkin_enabled_impl(&state).await
}

/// `loop_checkin_enabled` without Tauri: the host dispatch table (`dispatch.rs`) calls this too.
pub async fn checkin_enabled_impl(state: &AppState) -> R<bool> {
    state.account.checkin_enabled().await.map_err(e)
}

#[tauri::command]
pub async fn loop_checkin(state: State<'_, AppState>) -> R<Value> {
    checkin_impl(&state).await
}

/// `loop_checkin` without Tauri: the host dispatch table (`dispatch.rs`) calls this too.
pub async fn checkin_impl(state: &AppState) -> R<Value> {
    state.account.checkin().await.map_err(e)
}

#[tauri::command]
pub async fn loop_recharge_options(state: State<'_, AppState>) -> R<Value> {
    recharge_options_impl(&state).await
}

/// `loop_recharge_options` without Tauri: the host dispatch table (`dispatch.rs`) calls this too.
pub async fn recharge_options_impl(state: &AppState) -> R<Value> {
    state.account.recharge_options().await.map_err(e)
}

#[tauri::command]
pub async fn loop_recharge(state: State<'_, AppState>, credits: i64, channel: String) -> R<Value> {
    recharge_impl(&state, credits, channel).await
}

/// `loop_recharge` without Tauri: the host dispatch table (`dispatch.rs`) calls this too.
pub async fn recharge_impl(state: &AppState, credits: i64, channel: String) -> R<Value> {
    state.account.recharge(credits, &channel).await.map_err(e)
}

#[tauri::command]
pub async fn loop_recharge_order(
    app: AppHandle,
    state: State<'_, AppState>,
    id: String,
) -> R<Value> {
    let o = state.account.order(&id).await.map_err(e)?;
    if o["status"] == "paid" {
        state.engine.agent.clear_credits_out();
        announce(&app);
    }
    Ok(o)
}

#[tauri::command]
pub async fn loop_recharge_close(state: State<'_, AppState>, id: String) -> R<()> {
    recharge_close_impl(&state, id).await
}

/// `loop_recharge_close` without Tauri: the host dispatch table (`dispatch.rs`) calls this too.
pub async fn recharge_close_impl(state: &AppState, id: String) -> R<()> {
    state.account.close_order(&id).await.map_err(e)
}

#[tauri::command]
pub async fn loop_recharge_orders(state: State<'_, AppState>) -> R<Value> {
    recharge_orders_impl(&state).await
}

/// `loop_recharge_orders` without Tauri: the host dispatch table (`dispatch.rs`) calls this too.
pub async fn recharge_orders_impl(state: &AppState) -> R<Value> {
    state.account.orders().await.map_err(e)
}

/// Get the model key again (e.g. after it was revoked).
#[tauri::command]
pub async fn loop_account_key(app: AppHandle, state: State<'_, AppState>) -> R<Value> {
    state.account.ensure_key(true).await;
    announce(&app);
    Ok(state_json(&state))
}

/// At start: a saved login is refreshed, and the key checked, in the background. Afterwards,
/// when the gateway refuses the key (the user rotated it in the account center, or it was
/// revoked), the main key is fetched again; at most once a minute.
pub fn start(app: &AppHandle) {
    let watch = app.clone();
    tauri::async_runtime::spawn(async move {
        loop {
            tokio::time::sleep(std::time::Duration::from_secs(60)).await;
            let Some(st) = watch.try_state::<AppState>() else {
                continue;
            };
            if st.engine.agent.key_refused_at() > 0 && st.account.logged_in() {
                st.engine.agent.clear_key_refused();
                st.account.ensure_key(true).await;
                announce(&watch);
            }
        }
    });
    let app = app.clone();
    tauri::async_runtime::spawn(async move {
        let Some(st) = app.try_state::<AppState>() else {
            return;
        };
        if st.account.logged_in() {
            st.account.after_login().await;
            state_after(&app);
        }
    });
}
