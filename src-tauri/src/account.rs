//! Loop 账号 (fast-sso, `consumer` Realm): 注册、登录、找回密码、积分、充值、签到, all inside
//! the app, and the Loop 官方 model key that comes with the account.
//!
//! - 注册 / 找回密码: fast-sso's public consumer API (verification code by SMS or email).
//! - 登录: authorization code + PKCE (S256), as fast-sso requires (no password grant). The app
//!   fills Keycloak's own login form itself, so the user types into Loop's form; when Keycloak
//!   wants anything else (a required action, a captcha), the same page opens in an in-app
//!   window instead. The code comes back on the registered loopback redirect, which is never
//!   actually served: the request carries it, the app reads it.
//! - Tokens: access token in memory (15 min), refresh token (one-time use, rotated) in
//!   `~/.loop/account.json` (0600).
//! - 积分: read-only (`/app/entitlements/balance`, `/consumer/entitlements/ledger`); billing-api
//!   deducts for every model call on the gateway. Recharge orders and their QR codes come from
//!   `/consumer/recharge/**`.
//! - Model key: `POST /app/llm-keys` (per user, app and device). Saved as the Loop 官方
//!   provider's key, marked as managed by the account: while logged in it can't be edited (the
//!   balance, the 积分不足 prompt and the bills all assume the spend goes to this account's
//!   pool), and it is removed on logout (a key typed in before login comes back).

use anyhow::{Context, Result, anyhow, bail};
use base64::Engine as _;
use serde::{Deserialize, Serialize};
use serde_json::{Value, json};
use sha2::{Digest, Sha256};
use std::path::PathBuf;
use std::sync::Mutex;
use std::sync::atomic::{AtomicI64, Ordering};
use std::time::Duration;

/// Where fast-sso is. Overridable in settings.json under `"account"`.
#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", default)]
pub struct Config {
    pub issuer: String,
    pub api: String,
    pub client_id: String,
    pub redirect: String,
}

impl Default for Config {
    fn default() -> Self {
        Config {
            issuer: "https://sso.callfansai.com/realms/consumer".into(),
            api: "https://account.callfansai.com/api/v1".into(),
            client_id: "loop-desktop".into(),
            redirect: "http://127.0.0.1:47321/callback".into(),
        }
    }
}

/// What is kept on disk.
#[derive(Debug, Clone, Default, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", default)]
struct Saved {
    refresh_token: String,
    username: String,
    display_name: String,
    /// This computer, for the model key (one key per user, app and device). Kept after logout.
    device_id: String,
    key_id: String,
    /// The Loop 官方 key the user had typed in before logging in; put back on logout.
    manual_key: String,
    /// Optional credentials used to re-authenticate after the refresh token expires.
    remember_credentials: bool,
    password: String,
}

/// What the UI shows.
#[derive(Debug, Clone, Default, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct State {
    pub logged_in: bool,
    pub username: String,
    pub display_name: String,
    pub email: Option<String>,
    pub phone: Option<String>,
    pub app_id: String,
    /// The model key: "ok" | "pending" (account being set up) | "error" | "none".
    pub key: String,
    pub key_error: Option<String>,
    /// A model call was refused for lack of credits (since the last balance that had some).
    pub out_of_credits: bool,
    pub client_id: String,
}

struct Access {
    token: String,
    expires_at: i64,
}

pub struct Account {
    file: PathBuf,
    settings: PathBuf,
    saved: Mutex<Saved>,
    access: tokio::sync::Mutex<Option<Access>>,
    me: Mutex<Option<Value>>,
    app_id: Mutex<String>,
    key_state: Mutex<(String, Option<String>)>,
    /// When a model call last failed for lack of credits (ms; 0 = not since).
    pub out_of_credits_at: AtomicI64,
    http: reqwest::Client,
}

fn now_ms() -> i64 {
    std::time::SystemTime::now()
        .duration_since(std::time::UNIX_EPOCH)
        .map(|d| d.as_millis() as i64)
        .unwrap_or(0)
}

fn b64(bytes: &[u8]) -> String {
    base64::engine::general_purpose::URL_SAFE_NO_PAD.encode(bytes)
}

fn random(n: usize) -> String {
    b64(&(0..n).map(|_| rand::random::<u8>()).collect::<Vec<_>>())
}

/// PKCE: (verifier, S256 challenge).
pub fn pkce() -> (String, String) {
    let verifier = random(48);
    let challenge = b64(&Sha256::digest(verifier.as_bytes()));
    (verifier, challenge)
}

/// A fast-sso error answer → what to tell the user (its `message`, or a word for the code).
/// An error answer of the account API: shown as its text, branched on by its code.
#[derive(Debug)]
pub struct ApiError {
    #[allow(dead_code)]
    pub status: u16,
    pub code: String,
    pub text: String,
}

impl std::fmt::Display for ApiError {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        f.write_str(&self.text)
    }
}

impl std::error::Error for ApiError {}

/// The API error code of `e`, if it is one.
pub fn code_of(e: &anyhow::Error) -> &str {
    e.downcast_ref::<ApiError>()
        .map(|a| a.code.as_str())
        .unwrap_or("")
}

/// What the login page is sent: the credentials and the user's consent tick.
fn login_form<'a>(username: &'a str, password: &'a str) -> [(&'static str, &'a str); 4] {
    [
        ("username", username.trim()),
        ("password", password),
        ("credentialId", ""),
        ("oc_consent", "on"),
    ]
}

/// The id sent as `X-OneCloud-App` (`^[a-z0-9-]{1,64}$`). `/app/me` names it; if that call
/// failed or says something odd, Loop is `loop` (the id the account center lists it under).
pub fn source_app(app: &str) -> String {
    let ok = !app.is_empty()
        && app.len() <= 64
        && app
            .bytes()
            .all(|b| b.is_ascii_lowercase() || b.is_ascii_digit() || b == b'-');
    if ok {
        app.to_string()
    } else {
        "loop".to_string()
    }
}

/// 注册第一步的请求体: who, that they agreed, and to which versions.
fn register_start_body(identifier: &str, docs: &Value) -> Value {
    json!({ "identifier": identifier.trim(), "acceptedTerms": true, "termsVersion": docs["termsVersion"], "privacyVersion": docs["privacyVersion"] })
}

fn api_error(status: u16, body: &str) -> anyhow::Error {
    let v: Value = serde_json::from_str(body).unwrap_or(Value::Null);
    let code = v["code"].as_str().unwrap_or("");
    let msg = v["message"]
        .as_str()
        .filter(|m| !m.is_empty())
        .map(String::from);
    let text = match code {
        "registration_closed" => "暂时不开放新注册".to_string(),
        "app_client_not_found" | "app_not_registered" => {
            "Loop 还没在账号中心登记（需要平台管理员开通）".to_string()
        }
        "billing_account_provisioning" => "账号的积分账户正在开通，约半分钟后再试".to_string(),
        "billing_unavailable" => "积分服务暂时不可用，稍后再试".to_string(),
        "checkin_disabled" => "签到活动现在没有开放".to_string(),
        "consent_required" => "需要先勾选并同意《用户协议》和《隐私政策》".to_string(),
        _ => match (status, msg) {
            (_, Some(m)) => m,
            (401, None) => "登录过期了，请重新登录".to_string(),
            (429, None) => "操作太频繁，稍后再试".to_string(),
            (s, None) => format!("账号服务返回 {s}"),
        },
    };
    anyhow::Error::new(ApiError {
        status,
        code: code.to_string(),
        text,
    })
}

/// The login form Keycloak served: its action URL, and its error message if any.
#[derive(Debug, PartialEq)]
pub struct LoginPage {
    pub action: Option<String>,
    pub error: Option<String>,
}

fn unescape(s: &str) -> String {
    s.replace("&amp;", "&")
        .replace("&quot;", "\"")
        .replace("&#39;", "'")
        .replace("&lt;", "<")
        .replace("&gt;", ">")
}

fn strip_tags(s: &str) -> String {
    let mut out = String::new();
    let mut tag = false;
    for c in s.chars() {
        match c {
            '<' => tag = true,
            '>' => tag = false,
            _ if !tag => out.push(c),
            _ => {}
        }
    }
    unescape(out.split_whitespace().collect::<Vec<_>>().join(" ").trim())
}

/// Read Keycloak's login page (fast-sso theme: `#kc-form-login`, errors in `.note--error`
/// or `.field__error`).
pub fn parse_login_page(html: &str) -> LoginPage {
    let action = html.find("id=\"kc-form-login\"").and_then(|i| {
        let tag_start = html[..i].rfind('<')?;
        let tag_end = i + html[i..].find('>')?;
        let tag = &html[tag_start..tag_end];
        let a = tag.find("action=\"")? + 8;
        Some(unescape(&tag[a..a + tag[a..].find('"')?]))
    });
    let mut error = None;
    for marker in [
        "note--error",
        "field__error",
        "kc-feedback-text",
        "alert-error",
    ] {
        if let Some(i) = html.find(marker)
            && let Some(gt) = html[i..].find('>')
        {
            let from = i + gt + 1;
            let end = html[from..]
                .find("</")
                .map(|e| from + e)
                .unwrap_or(html.len());
            let t = strip_tags(&html[from..end]);
            if !t.is_empty() {
                error = Some(t);
                break;
            }
        }
    }
    LoginPage { action, error }
}

/// `code` (and `state`) from the redirect Keycloak sent back, or its `error_description`.
pub fn code_from_redirect(url: &str, state: &str) -> Result<String> {
    let u = reqwest::Url::parse(url).context("bad redirect")?;
    let q: std::collections::HashMap<String, String> = u.query_pairs().into_owned().collect();
    if let Some(e) = q.get("error") {
        bail!(
            "{}",
            q.get("error_description")
                .cloned()
                .unwrap_or_else(|| e.clone())
        );
    }
    anyhow::ensure!(
        q.get("state").map(String::as_str) == Some(state),
        "登录状态不匹配，请重试"
    );
    q.get("code")
        .cloned()
        .ok_or_else(|| anyhow!("登录没有返回授权码"))
}

/// Outcome of a login attempt with username + password.
pub enum Login {
    Done,
    /// Keycloak wants something the form can't do: open the login window.
    Window,
}

/// The verification code has been consumed in both cases.
pub(crate) enum Registered {
    Login(Login),
    LoginFailed(String),
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
pub(crate) struct Registration {
    challenge_id: String,
    pub identifier: String,
    code: String,
    password: String,
    display_name: Option<String>,
    marketing: Option<bool>,
    accepted: bool,
}

/// A login started in the in-app window: the PKCE values to finish it with.
pub struct Pending {
    pub state: String,
    pub verifier: String,
    pub url: String,
}

impl Account {
    pub fn new(home: PathBuf, settings: PathBuf) -> Account {
        if rustls::crypto::CryptoProvider::get_default().is_none() {
            let _ = rustls::crypto::ring::default_provider().install_default();
        }
        let file = home.join("account.json");
        let mut saved: Saved = std::fs::read_to_string(&file)
            .ok()
            .and_then(|s| serde_json::from_str(&s).ok())
            .unwrap_or_default();
        if saved.device_id.is_empty() {
            saved.device_id = format!("loop-{}", random(9).replace(['-', '_'], "x"));
        }
        let http = reqwest::Client::builder()
            .timeout(Duration::from_secs(20))
            .user_agent(concat!("Loop/", env!("CARGO_PKG_VERSION")))
            .build()
            .expect("http client");
        let a = Account {
            file,
            settings,
            saved: Mutex::new(saved),
            access: tokio::sync::Mutex::new(None),
            me: Mutex::new(None),
            app_id: Mutex::new(String::new()),
            key_state: Mutex::new(("none".into(), None)),
            out_of_credits_at: AtomicI64::new(0),
            http,
        };
        let _ = a.save();
        a
    }

    pub fn config(&self) -> Config {
        let s = loop_core::settings::load(&self.settings).unwrap_or_default();
        s.extra
            .get("account")
            .and_then(|v| serde_json::from_value(v.clone()).ok())
            .unwrap_or_default()
    }

    fn save(&self) -> Result<()> {
        let s = self.saved.lock().unwrap().clone();
        if let Some(d) = self.file.parent() {
            std::fs::create_dir_all(d)?;
        }
        std::fs::write(&self.file, serde_json::to_vec_pretty(&s)?)?;
        #[cfg(unix)]
        {
            use std::os::unix::fs::PermissionsExt;
            let _ = std::fs::set_permissions(&self.file, std::fs::Permissions::from_mode(0o600));
        }
        Ok(())
    }

    pub fn logged_in(&self) -> bool {
        !self.saved.lock().unwrap().refresh_token.is_empty()
    }

    pub fn state(&self) -> State {
        let s = self.saved.lock().unwrap().clone();
        let me = self.me.lock().unwrap().clone().unwrap_or(Value::Null);
        let (key, key_error) = self.key_state.lock().unwrap().clone();
        State {
            logged_in: !s.refresh_token.is_empty(),
            username: s.username,
            display_name: me["displayName"]
                .as_str()
                .map(String::from)
                .unwrap_or(s.display_name),
            email: me["email"].as_str().map(String::from),
            phone: me["phone"].as_str().map(String::from),
            app_id: self.app_id.lock().unwrap().clone(),
            key,
            key_error,
            out_of_credits: self.out_of_credits_at.load(Ordering::Relaxed) > 0,
            client_id: self.config().client_id,
        }
    }

    // ---- public (no login) ----

    async fn public(
        &self,
        method: reqwest::Method,
        path: &str,
        body: Option<Value>,
    ) -> Result<Value> {
        let c = self.config();
        let mut req = self
            .http
            .request(method, format!("{}{path}", c.api))
            .header("X-Client-Id", &c.client_id);
        if let Some(b) = body {
            req = req.json(&b);
        }
        let res = req.send().await.context("连不上账号服务")?;
        let status = res.status().as_u16();
        let text = res.text().await.unwrap_or_default();
        if !(200..300).contains(&status) {
            return Err(api_error(status, &text));
        }
        Ok(serde_json::from_str(&text).unwrap_or(Value::Null))
    }

    pub async fn documents(&self) -> Result<Value> {
        self.public(reqwest::Method::GET, "/public/consumer/documents", None)
            .await
    }

    /// 注册第一步: send a code to the phone / email. The account center now wants the user's
    /// agreement here too: `acceptedTerms` plus the 条款 / 隐私 versions they were shown
    /// (missing any → 400 `consent_required`, stale version → 409). `accepted` is the checkbox.
    pub async fn register_start(&self, identifier: &str, accepted: bool) -> Result<Value> {
        anyhow::ensure!(accepted, "先勾选《用户协议》和《隐私政策》再发送验证码");
        let docs = self.documents().await?;
        self.public(
            reqwest::Method::POST,
            "/public/consumer/registrations",
            Some(register_start_body(identifier, &docs)),
        )
        .await
    }

    /// 注册第二步: code + password → the account; then log in with it.
    pub async fn register_complete(&self, form: &Registration) -> Result<Registered> {
        anyhow::ensure!(form.accepted, "先勾选《用户协议》和《隐私政策》");
        let display_name = form.display_name.as_deref().unwrap_or_default().trim();
        let docs = self.documents().await?;
        let device = self.saved.lock().unwrap().device_id.clone();
        let r = self
            .public(
                reqwest::Method::POST,
                "/public/consumer/registrations/complete",
                Some(json!({
                    "challengeId": form.challenge_id, "identifier": form.identifier.trim(), "code": form.code.trim(), "password": form.password,
                    "displayName": (!display_name.is_empty()).then_some(display_name),
                    "consents": { "accepted": true, "termsVersion": docs["termsVersion"], "privacyVersion": docs["privacyVersion"], "marketing": form.marketing.unwrap_or(false) },
                    "deviceFingerprint": device,
                })),
            )
            .await?;
        let username = r["username"].as_str().unwrap_or(&form.identifier);
        let login = self.login(username, &form.password, true, false).await;
        Ok(match login {
            Ok(login) => Registered::Login(login),
            Err(err) => Registered::LoginFailed(err.to_string()),
        })
    }

    pub async fn forgot_start(&self, identifier: &str) -> Result<Value> {
        self.public(
            reqwest::Method::POST,
            "/public/consumer/passwords/forgot",
            Some(json!({ "identifier": identifier.trim() })),
        )
        .await
    }

    pub async fn forgot_reset(
        &self,
        challenge_id: &str,
        identifier: &str,
        code: &str,
        new_password: &str,
    ) -> Result<()> {
        self.public(
            reqwest::Method::POST,
            "/public/consumer/passwords/reset",
            Some(json!({ "challengeId": challenge_id, "identifier": identifier.trim(), "code": code.trim(), "newPassword": new_password })),
        )
        .await
        .map(|_| ())
    }

    // ---- login ----

    /// The authorization URL for a new login (and the values to finish it).
    pub fn begin(&self, login_hint: Option<&str>) -> Pending {
        let c = self.config();
        let (verifier, challenge) = pkce();
        let state = random(16);
        let mut u =
            reqwest::Url::parse(&format!("{}/protocol/openid-connect/auth", c.issuer)).unwrap();
        u.query_pairs_mut()
            .append_pair("client_id", &c.client_id)
            .append_pair("redirect_uri", &c.redirect)
            .append_pair("response_type", "code")
            .append_pair("scope", "openid profile email")
            .append_pair("state", &state)
            .append_pair("nonce", &random(16))
            .append_pair("code_challenge", &challenge)
            .append_pair("code_challenge_method", "S256")
            .append_pair("ui_locales", "zh-CN");
        if let Some(h) = login_hint.filter(|h| !h.trim().is_empty()) {
            u.query_pairs_mut().append_pair("login_hint", h.trim());
        }
        Pending {
            state,
            verifier,
            url: u.to_string(),
        }
    }

    /// 登录 with the form's username (phone, email or username) and password.
    ///
    /// The consumer login page now has a required「同意服务条款与隐私政策」checkbox
    /// (`oc_consent`); `accepted` is the user's own tick on Loop's form, passed on as is.
    pub async fn login(
        &self,
        username: &str,
        password: &str,
        accepted: bool,
        _remember: bool,
    ) -> Result<Login> {
        anyhow::ensure!(
            !username.trim().is_empty() && !password.is_empty(),
            "填上账号和密码"
        );
        anyhow::ensure!(accepted, "先勾选同意《服务条款》和《隐私政策》");
        let p = self.begin(Some(username));
        let c = self.config();
        // Its own cookie jar: the login session lives only for this attempt.
        let http = reqwest::Client::builder()
            .timeout(Duration::from_secs(20))
            .cookie_store(true)
            .redirect(reqwest::redirect::Policy::none())
            .build()?;
        let res = http.get(&p.url).send().await.context("连不上登录服务")?;
        if res.status().is_redirection() {
            // Already signed in in this jar (can't be) or an error redirect.
            let loc = res
                .headers()
                .get("location")
                .and_then(|v| v.to_str().ok())
                .unwrap_or("")
                .to_string();
            if loc.starts_with(&c.redirect) {
                let code = code_from_redirect(&loc, &p.state)?;
                self.finish(&code, &p.verifier).await?;
                return Ok(Login::Done);
            }
            bail!("登录服务把请求转到了别处（{loc}）");
        }
        let status = res.status().as_u16();
        let html = res.text().await.unwrap_or_default();
        if status == 400 {
            if html.contains("redirect_uri") {
                bail!(
                    "账号中心里 Loop 的回调地址没有登记（需要 {}），请联系平台",
                    c.redirect
                );
            }
            bail!(
                "Loop 还没在账号中心登记（客户端 {}），请联系平台开通",
                c.client_id
            );
        }
        let page = parse_login_page(&html);
        let Some(action) = page.action else {
            return Ok(Login::Window);
        };
        let res = http
            .post(&action)
            .form(&login_form(username, password))
            .send()
            .await
            .context("连不上登录服务")?;
        if res.status().is_redirection() {
            let loc = res
                .headers()
                .get("location")
                .and_then(|v| v.to_str().ok())
                .unwrap_or("")
                .to_string();
            if loc.starts_with(&c.redirect) {
                let code = code_from_redirect(&loc, &p.state)?;
                self.finish(&code, &p.verifier).await?;
                return Ok(Login::Done);
            }
            // Required actions etc. continue on Keycloak pages.
            return Ok(Login::Window);
        }
        let html = res.text().await.unwrap_or_default();
        let page = parse_login_page(&html);
        match (page.action, page.error) {
            (Some(_), Some(err)) => bail!("{err}"),
            (Some(_), None) => bail!("账号或密码不对"),
            // Another kind of page (update password, verify email, OTP): let the window do it.
            (None, _) => Ok(Login::Window),
        }
    }

    pub fn remember_credentials(
        &self,
        username: &str,
        password: &str,
        remember: bool,
    ) -> Result<()> {
        let mut saved = self.saved.lock().unwrap();
        saved.remember_credentials = remember;
        saved.username = username.trim().to_string();
        saved.password = if remember {
            password.to_string()
        } else {
            String::new()
        };
        drop(saved);
        self.save()
    }

    /// Exchange the code for tokens and load the account.
    pub async fn finish(&self, code: &str, verifier: &str) -> Result<()> {
        let c = self.config();
        let res = self
            .http
            .post(format!("{}/protocol/openid-connect/token", c.issuer))
            .form(&[
                ("grant_type", "authorization_code"),
                ("code", code),
                ("redirect_uri", c.redirect.as_str()),
                ("client_id", c.client_id.as_str()),
                ("code_verifier", verifier),
            ])
            .send()
            .await
            .context("连不上登录服务")?;
        self.take_tokens(res).await?;
        self.after_login().await;
        Ok(())
    }

    async fn take_tokens(&self, res: reqwest::Response) -> Result<()> {
        let status = res.status().as_u16();
        let t: Value = res.json().await.unwrap_or(Value::Null);
        if status != 200 {
            bail!(
                "{}",
                t["error_description"]
                    .as_str()
                    .or(t["error"].as_str())
                    .unwrap_or("登录失败")
            );
        }
        let access = t["access_token"]
            .as_str()
            .ok_or_else(|| anyhow!("登录没有返回令牌"))?
            .to_string();
        let exp = now_ms() + t["expires_in"].as_i64().unwrap_or(300) * 1000;
        if let Some(r) = t["refresh_token"].as_str() {
            self.saved.lock().unwrap().refresh_token = r.to_string();
        }
        *self.access.lock().await = Some(Access {
            token: access,
            expires_at: exp,
        });
        self.save()
    }

    /// A valid access token (refreshed when it is about to expire).
    async fn token(&self) -> Result<String> {
        let mut g = self.access.lock().await;
        if let Some(a) = g.as_ref()
            && a.expires_at - now_ms() > 30_000
        {
            return Ok(a.token.clone());
        }
        let refresh = self.saved.lock().unwrap().refresh_token.clone();
        if refresh.is_empty() {
            bail!("还没登录 Loop 账号");
        }
        let c = self.config();
        let res = self
            .http
            .post(format!("{}/protocol/openid-connect/token", c.issuer))
            .form(&[
                ("grant_type", "refresh_token"),
                ("refresh_token", refresh.as_str()),
                ("client_id", c.client_id.as_str()),
            ])
            .send()
            .await
            .context("连不上登录服务")?;
        let status = res.status().as_u16();
        let t: Value = res.json().await.unwrap_or(Value::Null);
        if status != 200 {
            if status == 400 || status == 401 {
                // Session over (30 days idle / 180 days / logged out elsewhere): sign out here.
                drop(g);
                let credentials = {
                    let s = self.saved.lock().unwrap();
                    (
                        s.remember_credentials,
                        s.username.clone(),
                        s.password.clone(),
                    )
                };
                if credentials.0 && !credentials.1.is_empty() && !credentials.2.is_empty() {
                    match std::pin::Pin::from(Box::new(self.login(
                        &credentials.1,
                        &credentials.2,
                        true,
                        true,
                    )))
                    .await
                    {
                        Ok(Login::Done) => {
                            let access = self.access.lock().await;
                            if let Some(a) = access.as_ref() {
                                return Ok(a.token.clone());
                            }
                        }
                        Ok(Login::Window) | Err(_) => {}
                    }
                }
                self.forget();
                bail!("登录已过期，请重新登录 Loop 账号");
            }
            bail!("刷新登录失败（{status}）");
        }
        let access = t["access_token"]
            .as_str()
            .ok_or_else(|| anyhow!("刷新登录没有返回令牌"))?
            .to_string();
        if let Some(r) = t["refresh_token"].as_str() {
            self.saved.lock().unwrap().refresh_token = r.to_string();
            let _ = self.save();
        }
        *g = Some(Access {
            token: access.clone(),
            expires_at: now_ms() + t["expires_in"].as_i64().unwrap_or(300) * 1000,
        });
        Ok(access)
    }

    /// Signed request to the account API.
    pub async fn call(
        &self,
        method: reqwest::Method,
        path: &str,
        body: Option<Value>,
        idem: Option<&str>,
    ) -> Result<Value> {
        let token = self.token().await?;
        let c = self.config();
        let mut req = self
            .http
            .request(method, format!("{}{path}", c.api))
            .bearer_auth(token);
        if let Some(k) = idem {
            req = req.header("Idempotency-Key", k);
        }
        if let Some(b) = body {
            req = req.json(&b);
        }
        let res = req.send().await.context("连不上账号服务")?;
        let status = res.status().as_u16();
        let text = res.text().await.unwrap_or_default();
        if !(200..300).contains(&status) {
            return Err(api_error(status, &text));
        }
        Ok(serde_json::from_str(&text).unwrap_or(Value::Null))
    }

    /// After tokens arrive: who this is, which app, and the model key.
    pub async fn after_login(&self) {
        match self.call(reqwest::Method::GET, "/app/me", None, None).await {
            Ok(me) => *self.app_id.lock().unwrap() = me["appId"].as_str().unwrap_or("").to_string(),
            Err(e) => log::warn!("account /app/me: {e:#}"),
        }
        match self
            .call(reqwest::Method::GET, "/consumer/me", None, None)
            .await
        {
            Ok(me) => {
                {
                    let mut s = self.saved.lock().unwrap();
                    s.username = me["username"].as_str().unwrap_or(&s.username).to_string();
                    s.display_name = me["displayName"].as_str().unwrap_or("").to_string();
                }
                let _ = self.save();
                *self.me.lock().unwrap() = Some(me);
            }
            Err(e) => log::warn!("account /consumer/me: {e:#}"),
        }
        self.ensure_key(false).await;
    }

    // ---- model key ----

    /// Make sure the Loop 官方 provider has this account's key. A personal account has exactly
    /// one key (ADR 0004): `/app/llm-keys` returns the same one every time — no 409, and no
    /// per-device keys to recover — so a lost copy is simply fetched again.
    ///
    /// `force`: fetch it again even when there is one (the gateway refused it: rotated in the
    /// account center, revoked). Loop only ever uses this main key, never the user's member keys
    /// (named keys made in the account center for scripts or other people).
    pub async fn ensure_key(&self, force: bool) {
        let user = self.saved.lock().unwrap().username.clone();
        let app = source_app(&self.app_id.lock().unwrap());
        let have = if force {
            None
        } else {
            loop_core::settings::load(&self.settings)
                .ok()
                .and_then(|s| s.providers.get("loop").cloned())
        };
        if let Some(p) = &have
            && p.extra.get("managedBy").and_then(|v| v.as_str()) == Some(user.as_str())
            && !p.api_key.is_empty()
        {
            self.stamp_app(&app);
            *self.key_state.lock().unwrap() = ("ok".into(), None);
            return;
        }
        *self.key_state.lock().unwrap() = ("pending".into(), None);
        match self
            .call(
                reqwest::Method::POST,
                "/app/llm-keys",
                Some(json!({})),
                None,
            )
            .await
        {
            Ok(r) => {
                let key = r["key"].as_str().unwrap_or("").to_string();
                if key.is_empty() {
                    *self.key_state.lock().unwrap() =
                        ("error".into(), Some("没有拿到模型密钥".into()));
                    return;
                }
                self.saved.lock().unwrap().key_id = r["keyId"].as_str().unwrap_or("").to_string();
                let _ = self.save();
                match self.install_key(&key, &user, &app) {
                    Ok(()) => *self.key_state.lock().unwrap() = ("ok".into(), None),
                    Err(e) => {
                        *self.key_state.lock().unwrap() = ("error".into(), Some(format!("{e:#}")))
                    }
                }
            }
            Err(e) if code_of(&e) == "billing_account_provisioning" => {
                *self.key_state.lock().unwrap() = (
                    "pending".into(),
                    Some("积分账户正在开通，半分钟后自动重试".into()),
                );
            }
            Err(e) => *self.key_state.lock().unwrap() = ("error".into(), Some(format!("{e:#}"))),
        }
    }

    /// Keep the app id next to a key that is already installed (older installs have none).
    fn stamp_app(&self, app: &str) {
        if let Ok(mut s) = loop_core::settings::load(&self.settings)
            && let Some(p) = s.providers.get_mut("loop")
            && p.extra.get("appId").and_then(|v| v.as_str()) != Some(app)
        {
            p.extra.insert("appId".into(), json!(app));
            let _ = loop_core::settings::save(&self.settings, &s);
        }
    }

    pub fn key_pending(&self) -> bool {
        self.logged_in() && self.key_state.lock().unwrap().0 == "pending"
    }

    /// Put the account's key on the Loop 官方 provider (keeping a typed-in key to restore).
    fn install_key(&self, key: &str, user: &str, app: &str) -> Result<()> {
        let mut s = loop_core::settings::load(&self.settings)?;
        let p = s.providers.entry("loop".into()).or_insert_with(|| {
            loop_core::settings::provider_from_builtin(
                loop_core::settings::builtin("loop").unwrap(),
            )
        });
        if p.extra.get("managedBy").is_none() && !p.api_key.is_empty() && p.api_key != key {
            self.saved.lock().unwrap().manual_key = p.api_key.clone();
            self.save()?;
        }
        p.api_key = key.to_string();
        p.extra.insert("managedBy".into(), json!(user));
        // The model process sends it as `X-OneCloud-App` so the account center can show usage by source.
        p.extra.insert("appId".into(), json!(source_app(app)));
        loop_core::settings::save(&self.settings, &s)
    }

    /// 退出登录: revoke the refresh token, drop the key (put a typed-in one back).
    pub async fn logout(&self) {
        let refresh = self.saved.lock().unwrap().refresh_token.clone();
        if !refresh.is_empty() {
            let c = self.config();
            let _ = self
                .http
                .post(format!("{}/protocol/openid-connect/revoke", c.issuer))
                .form(&[
                    ("token", refresh.as_str()),
                    ("token_type_hint", "refresh_token"),
                    ("client_id", c.client_id.as_str()),
                ])
                .send()
                .await;
        }
        self.forget();
    }

    fn forget(&self) {
        let manual = {
            let mut s = self.saved.lock().unwrap();
            let manual = std::mem::take(&mut s.manual_key);
            let device = std::mem::take(&mut s.device_id);
            *s = Saved {
                device_id: device,
                ..Default::default()
            };
            manual
        };
        let _ = self.save();
        if let Ok(mut s) = loop_core::settings::load(&self.settings)
            && let Some(p) = s.providers.get_mut("loop")
            && p.extra.remove("managedBy").is_some()
        {
            p.extra.remove("appId");
            p.api_key = manual;
            let _ = loop_core::settings::save(&self.settings, &s);
        }
        *self.me.lock().unwrap() = None;
        *self.app_id.lock().unwrap() = String::new();
        *self.key_state.lock().unwrap() = ("none".into(), None);
        self.out_of_credits_at.store(0, Ordering::Relaxed);
        if let Ok(mut g) = self.access.try_lock() {
            *g = None;
        }
    }

    // ---- 积分 ----

    pub async fn balance(&self) -> Result<Value> {
        let b = self
            .call(
                reqwest::Method::GET,
                "/app/entitlements/balance",
                None,
                None,
            )
            .await?;
        if b["totalMicro"].as_i64().unwrap_or(0) > 2_000_000 {
            self.out_of_credits_at.store(0, Ordering::Relaxed);
        }
        Ok(b)
    }

    /// The whole account's 积分流水 (one pool for every app; not filtered by app).
    pub async fn ledger(&self, limit: u32) -> Result<Value> {
        self.call(
            reqwest::Method::GET,
            &format!("/consumer/entitlements/ledger?limit={limit}"),
            None,
            None,
        )
        .await
    }

    /// 签到 is a campaign operations switch on (default off): `checkin.enabled` of the entitlements.
    /// When it is off the entry is hidden, not shown to fail with 403 `checkin_disabled`.
    pub async fn checkin_enabled(&self) -> Result<bool> {
        let e = self
            .call(reqwest::Method::GET, "/consumer/entitlements", None, None)
            .await?;
        Ok(e["checkin"]["enabled"].as_bool().unwrap_or(false))
    }

    pub async fn checkin(&self) -> Result<Value> {
        let device = self.saved.lock().unwrap().device_id.clone();
        self.call(
            reqwest::Method::POST,
            "/consumer/entitlements/checkin",
            Some(json!({ "deviceFingerprint": device })),
            None,
        )
        .await
    }

    pub async fn recharge_options(&self) -> Result<Value> {
        let skus = self
            .call(reqwest::Method::GET, "/consumer/recharge/skus", None, None)
            .await?;
        let channels = self
            .call(
                reqwest::Method::GET,
                "/consumer/recharge/channels",
                None,
                None,
            )
            .await?;
        Ok(json!({ "skus": skus, "channels": channels }))
    }

    /// Create an order and get its payment QR (as SVG, drawn here).
    pub async fn recharge(&self, credits: i64, channel: &str) -> Result<Value> {
        let app = self.app_id.lock().unwrap().clone();
        let idem = format!("loop-{}", random(18));
        let order = self
            .call(reqwest::Method::POST, "/consumer/recharge/orders", Some(json!({ "credits": credits, "channel": channel, "appId": if app.is_empty() { Value::Null } else { json!(app) } })), Some(&idem))
            .await?;
        let id = order["id"]
            .as_str()
            .ok_or_else(|| anyhow!("没有拿到订单号"))?
            .to_string();
        let pay = self
            .call(
                reqwest::Method::POST,
                &format!("/consumer/recharge/orders/{id}/prepay"),
                Some(json!({})),
                None,
            )
            .await?;
        let code = pay["codeUrl"]
            .as_str()
            .or(pay["qrCode"].as_str())
            .or(pay["payUrl"].as_str())
            .unwrap_or("")
            .to_string();
        Ok(
            json!({ "order": order, "pay": pay, "qrSvg": if code.is_empty() { Value::Null } else { json!(qr_svg(&code)?) } }),
        )
    }

    pub async fn order(&self, id: &str) -> Result<Value> {
        anyhow::ensure!(
            id.chars().all(|c| c.is_ascii_alphanumeric() || c == '-'),
            "bad order id"
        );
        self.call(
            reqwest::Method::GET,
            &format!("/consumer/recharge/orders/{id}"),
            None,
            None,
        )
        .await
    }

    pub async fn close_order(&self, id: &str) -> Result<()> {
        anyhow::ensure!(
            id.chars().all(|c| c.is_ascii_alphanumeric() || c == '-'),
            "bad order id"
        );
        self.call(
            reqwest::Method::POST,
            &format!("/consumer/recharge/orders/{id}/close"),
            Some(json!({})),
            None,
        )
        .await
        .map(|_| ())
    }

    /// The account's recharge orders (all apps: one pool).
    pub async fn orders(&self) -> Result<Value> {
        self.call(
            reqwest::Method::GET,
            "/consumer/recharge/orders?limit=20",
            None,
            None,
        )
        .await
    }
}

/// A payment link as a QR code (SVG, dark on light, sized by the UI).
pub fn qr_svg(data: &str) -> Result<String> {
    let code = qrcode::QrCode::new(data.as_bytes()).context("二维码生成失败")?;
    Ok(code
        .render::<qrcode::render::svg::Color>()
        .min_dimensions(200, 200)
        .quiet_zone(true)
        .build())
}

/// Is this model error the gateway refusing the key itself (401: rotated, revoked, wrong)?
pub fn is_key_refused(err: &str) -> bool {
    let e = err.to_ascii_lowercase();
    e.contains("401")
        || e.contains("authentication error")
        || e.contains("invalid api key")
        || e.contains("invalid proxy server token")
        || e.contains("unauthorized")
}

/// Is this model error the gateway refusing for lack of credits (LiteLLM budget exceeded)?
pub fn is_out_of_credits(err: &str) -> bool {
    err.contains("积分不足")
        || err.contains("Budget has been exceeded")
        || err.contains("budget_exceeded")
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn registration_accepts_flat_fields_and_requires_explicit_consent() {
        let mut body = json!({
            "challengeId": "c", "identifier": "user", "code": "0012", "password": " test "
        });
        assert!(Registration::deserialize(&body).is_err());
        body["accepted"] = json!(false);
        let form = Registration::deserialize(&body).unwrap();
        assert!(!form.accepted);
        assert_eq!(form.code, "0012");
        assert_eq!(form.password, " test ");
        assert!(form.display_name.is_none() && form.marketing.is_none());
        body["displayName"] = json!("昵称");
        body["marketing"] = json!(true);
        let form = Registration::deserialize(&body).unwrap();
        assert_eq!(form.display_name.as_deref(), Some("昵称"));
        assert_eq!(form.marketing, Some(true));
    }

    #[test]
    fn a_refused_key_is_told_apart_from_running_out_of_credits() {
        assert!(is_key_refused(
            "Authentication Error, Invalid proxy server token passed. Received API Key = sk-...abcd"
        ));
        assert!(is_key_refused("Unauthorized (401)"));
        assert!(!is_key_refused(
            "Budget has been exceeded! Current cost: 3.2"
        ));
    }

    #[test]
    fn pkce_is_s256() {
        let (v, c) = pkce();
        assert!(v.len() >= 43 && v.len() <= 128);
        assert_eq!(c, b64(&Sha256::digest(v.as_bytes())));
        assert!(!c.contains('=') && !c.contains('+'));
    }

    #[test]
    fn reads_the_login_page() {
        // As the fast-sso theme renders it (login.ftl).
        let page = r#"<div class="note note--error" role="alert" id="form-note">
            用户名或密码无效。
          </div>
          <form id="kc-form-login" class="form" action="https://sso.callfansai.com/realms/consumer/login-actions/authenticate?session_code=abc&amp;execution=x-1&amp;client_id=loop-desktop&amp;tab_id=t" method="post" novalidate>
            <input id="username" name="username" type="text" value="13800138000">"#;
        let p = parse_login_page(page);
        assert_eq!(
            p.action.as_deref(),
            Some(
                "https://sso.callfansai.com/realms/consumer/login-actions/authenticate?session_code=abc&execution=x-1&client_id=loop-desktop&tab_id=t"
            )
        );
        assert_eq!(p.error.as_deref(), Some("用户名或密码无效。"));
        let clean = parse_login_page(
            r#"<div class="note" role="status" id="form-note" hidden></div><form id="kc-form-login" action="/x" method="post">"#,
        );
        assert_eq!(
            clean,
            LoginPage {
                action: Some("/x".into()),
                error: None
            }
        );
        let field =
            parse_login_page(r#"<p class="field__error" role="alert">请输入<b>密码</b></p>"#);
        assert_eq!(
            field,
            LoginPage {
                action: None,
                error: Some("请输入密码".into())
            }
        );
    }

    #[test]
    fn reads_the_real_error_page() {
        // Saved from sso.callfansai.com after a wrong password (2026-11-20).
        let p = parse_login_page(include_str!("fixtures/kc_login_error.html"));
        assert!(
            p.action
                .as_deref()
                .unwrap_or("")
                .contains("/login-actions/authenticate?session_code="),
            "{:?}",
            p.action
        );
        let e = p.error.unwrap_or_default();
        assert!(!e.is_empty() && !e.contains('<'), "{e}");
        println!("error text: {e}");
    }

    #[test]
    fn redirect_code_and_state() {
        assert_eq!(
            code_from_redirect(
                "http://127.0.0.1:47321/callback?state=s1&session_state=x&code=c-123",
                "s1"
            )
            .unwrap(),
            "c-123"
        );
        assert!(
            code_from_redirect("http://127.0.0.1:47321/callback?state=other&code=c", "s1").is_err()
        );
        assert_eq!(
            code_from_redirect("http://127.0.0.1:47321/callback?error=access_denied&error_description=%E7%94%A8%E6%88%B7%E5%8F%96%E6%B6%88&state=s1", "s1").unwrap_err().to_string(),
            "用户取消"
        );
    }

    #[test]
    fn errors_people_can_read() {
        assert_eq!(
            api_error(403, r#"{"code":"registration_closed","message":"x"}"#).to_string(),
            "暂时不开放新注册"
        );
        assert_eq!(
            api_error(400, r#"{"code":"","message":"验证码为 6 位数字"}"#).to_string(),
            "验证码为 6 位数字"
        );
        assert_eq!(
            api_error(409, r#"{"code":"billing_account_provisioning"}"#).to_string(),
            "账号的积分账户正在开通，约半分钟后再试"
        );
        assert_eq!(api_error(502, "oops").to_string(), "账号服务返回 502");
        assert_eq!(
            code_of(&api_error(409, r#"{"code":"litellm_key_exists"}"#)),
            "litellm_key_exists"
        );
        assert!(is_out_of_credits(
            "Budget has been exceeded! Current cost: 3.2"
        ));
    }

    #[test]
    fn qr() {
        let s = qr_svg("weixin://wxpay/bizpayurl?pr=example").unwrap();
        assert!(s.starts_with("<?xml") || s.starts_with("<svg"));
        assert!(s.contains("<svg"));
    }

    /// Against the real account center: `cargo test -p echo-hand real_account -- --ignored --nocapture`.
    /// Read-only: documents, and a login with the default client (not registered yet → clear error).
    #[tokio::test]
    #[ignore]
    async fn real_account_center() {
        let dir = std::env::temp_dir().join(format!("loop-acct-real-{}", rand::random::<u32>()));
        std::fs::create_dir_all(&dir).unwrap();
        let a = Account::new(dir.clone(), dir.join("settings.json"));
        println!("documents: {}", a.documents().await.unwrap());
        let e = a
            .login("loop-probe-nonexistent-x9", "Wrong-pass-123", true, false)
            .await
            .err()
            .map(|e| e.to_string());
        println!("login with {}: {e:?}", a.config().client_id);
        assert!(e.is_some());
        let _ = std::fs::remove_dir_all(dir);
    }

    #[test]
    fn the_source_app_is_always_a_valid_header_value() {
        assert_eq!(source_app("loop"), "loop");
        assert_eq!(source_app("aigc-studio"), "aigc-studio");
        for bad in ["", "Loop", "a b", "a\nb", "app_1", &"x".repeat(65)] {
            assert_eq!(source_app(bad), "loop", "{bad:?}");
        }
    }

    #[test]
    fn login_sends_the_consent_tick() {
        let f = login_form(" 13800138000 ", "pw");
        assert!(f.contains(&("username", "13800138000")) && f.contains(&("oc_consent", "on")));
    }

    #[test]
    fn registration_carries_the_agreement() {
        let docs = json!({ "termsVersion": "2026-11-23", "privacyVersion": "2026-11-20" });
        let b = register_start_body(" 13800138000 ", &docs);
        assert_eq!(
            b,
            json!({ "identifier": "13800138000", "acceptedTerms": true, "termsVersion": "2026-11-23", "privacyVersion": "2026-11-20" })
        );
    }

    #[test]
    fn key_follows_the_account() {
        let dir = std::env::temp_dir().join(format!("loop-acct-{}", rand::random::<u32>()));
        std::fs::create_dir_all(&dir).unwrap();
        let settings = dir.join("settings.json");
        let mut s = loop_core::settings::Settings::default();
        s.fill_defaults();
        s.providers.get_mut("loop").unwrap().api_key = "sk-typed".into();
        loop_core::settings::save(&settings, &s).unwrap();
        let a = Account::new(dir.clone(), settings.clone());
        let device = a.saved.lock().unwrap().device_id.clone();
        assert!(device.starts_with("loop-"));
        a.saved.lock().unwrap().refresh_token = "r".into();
        a.install_key("sk-account", "13800138000", "loop-desktop")
            .unwrap();
        let p = loop_core::settings::load(&settings).unwrap().providers["loop"].clone();
        assert_eq!(
            (p.api_key.as_str(), p.extra["managedBy"].as_str()),
            ("sk-account", Some("13800138000"))
        );
        assert_eq!(
            p.extra["appId"].as_str(),
            Some("loop-desktop"),
            "the source the model process sends"
        );
        assert_eq!(a.saved.lock().unwrap().manual_key, "sk-typed");
        a.forget();
        let p = loop_core::settings::load(&settings).unwrap().providers["loop"].clone();
        assert_eq!(p.api_key, "sk-typed", "the typed-in key comes back");
        assert!(p.extra.get("managedBy").is_none() && p.extra.get("appId").is_none());
        assert_eq!(
            a.saved.lock().unwrap().device_id,
            device,
            "same device after logout"
        );
        assert!(!a.logged_in());
        let _ = std::fs::remove_dir_all(dir);
    }
}
