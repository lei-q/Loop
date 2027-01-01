//! `observe` and `act`: the only two ways Loop reads and drives a phone.
//!
//! Everything above this layer (skill runtime, vision fallback, explore) goes through these
//! functions, so timing, logging and (from W1) the gateway's safety checks live in one place.
//!
//! The engine can dispatch through an active mirror. Direct actions also work over adb.
//! - Non-ASCII text cannot go through `input text`; it is pasted via the scrcpy session,
//!   starting one if needed.
//! - The resident reader falls back to uiautomator when unavailable.

use crate::adb;
use crate::scrcpy::SessionManager;
use crate::uitree::UiTree;
use anyhow::{Context, Result, anyhow, bail};
use serde::{Deserialize, Serialize};
use std::sync::Arc;
use std::time::{Duration, Instant, SystemTime, UNIX_EPOCH};

const DUMP_TIMEOUT: Duration = Duration::from_secs(12);
const SCREENCAP_TIMEOUT: Duration = Duration::from_secs(8);
const DUMP_FILE: &str = "/data/local/tmp/loop-ui.xml";
/// ADBKeyboard (github.com/senzhk/ADBKeyBoard): an input method that types text received by
/// broadcast. The most reliable way to enter Chinese; some apps' fields ignore both
/// `input text` and clipboard paste (e.g. Xiaohongshu's reply box).
pub const ADB_IME: &str = "com.android.adbkeyboard/.AdbIME";

#[derive(Debug, Clone, Copy, Default, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "lowercase")]
pub enum ObserveMode {
    Tree,
    Screen,
    #[default]
    Both,
}

#[derive(Debug, Clone, Default, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct Timings {
    pub screencap_ms: Option<u64>,
    pub dump_ms: Option<u64>,
    pub foreground_ms: Option<u64>,
    pub total_ms: u64,
}

/// One look at the phone. Parts that failed carry their error instead of failing the whole call:
/// a dump often fails on animated screens while the screenshot is still useful.
#[derive(Debug, Clone, Default, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct Observation {
    #[serde(skip)]
    pub stream_timing: Option<StreamTiming>,
    pub serial: String,
    /// Unix time in milliseconds when the observation started.
    pub at: u64,
    #[serde(skip)]
    pub screenshot: Option<Vec<u8>>,
    pub screenshot_error: Option<String>,
    pub tree: Option<UiTree>,
    pub tree_error: Option<String>,
    /// Focused window as `package/activity`.
    pub foreground: Option<String>,
    pub timings: Timings,
}

#[derive(Debug, Clone)]
pub struct StreamTiming {
    pub frame_at_ms: u64,
    pub skew_ms: u64,
}

impl Observation {
    pub fn foreground_package(&self) -> Option<&str> {
        self.foreground
            .as_deref()
            .map(|f| f.split('/').next().unwrap_or(f))
    }

    /// Is this app what the phone shows right now? Only the focused window says so: a UI tree
    /// that merely holds this app's nodes (a dialog over it, a window behind) does not count.
    pub fn is_in_foreground(&self, package: &str) -> bool {
        self.foreground_package() == Some(package)
    }
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(tag = "type", rename_all = "camelCase")]
pub enum Action {
    Tap {
        x: i32,
        y: i32,
    },
    LongPress {
        x: i32,
        y: i32,
        ms: Option<u32>,
    },
    Swipe {
        x1: i32,
        y1: i32,
        x2: i32,
        y2: i32,
        ms: Option<u32>,
    },
    Text {
        text: String,
    },
    Key {
        code: i32,
    },
    Back,
    Home,
    /// Switch the input method: `adb` = ADBKeyboard (for typing any text), `restore` = back to
    /// the first other enabled keyboard. Some apps close their input box when the keyboard
    /// changes, so switch before opening the box and restore after submitting.
    Keyboard {
        ime: String,
    },
    /// Start an app's launcher activity by package name.
    Launch {
        package: String,
    },
    /// 只接受内置搜索路由，调用方无法构造任意 Intent。
    OpenSearch {
        package: String,
        keyword: Option<String>,
    },
    /// Host-only navigation. Never accept a URI, package or query parameters.
    OpenXhsNote {
        id: String,
    },
    /// Batch backspaces to avoid launching a process for each character.
    DeleteCharacters {
        count: usize,
    },
    /// Force-stop an app (used to reset to a known state before a skill).
    Stop {
        package: String,
    },
}

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct ActResult {
    pub ms: u64,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub control: Option<crate::scrcpy::ControlTiming>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub first_change_ms: Option<i64>,
    /// How text was entered, when relevant: `input` or `paste`.
    pub via: Option<&'static str>,
}

#[derive(Debug, Clone, Default, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct DeviceInfo {
    pub serial: String,
    pub model: String,
    pub brand: String,
    pub android: String,
    pub sdk: u32,
    pub width: u32,
    pub height: u32,
    pub density: u32,
    pub timezone: String,
}

/// A handle to one phone. Cheap to create; holds no connection of its own.
#[derive(Clone)]
pub struct Device {
    pub serial: String,
    mirrors: Arc<SessionManager>,
}

fn note_command(id: &str) -> Result<String> {
    if id.len() != 24 || !id.bytes().all(|c| c.is_ascii_hexdigit()) {
        bail!("笔记标识无效");
    }
    Ok(format!(
        "am start -W -a android.intent.action.VIEW -d 'https://www.xiaohongshu.com/discovery/item/{id}' -p com.xingin.xhs"
    ))
}

fn text_confirmed(tree: &UiTree, expected: &str, package: Option<&str>) -> bool {
    tree.nodes.iter().any(|n| {
        n.focused
            && n.enabled
            && !n.password
            && n.class.ends_with("EditText")
            && package.is_none_or(|p| n.package == p)
            && normalize_input_text(&n.text) == expected
    })
}

pub fn normalize_input_text(text: &str) -> &str {
    text.strip_prefix("搜索, ")
        .or_else(|| text.strip_prefix("搜索，"))
        .unwrap_or(text)
}

impl Device {
    pub fn mirror(&self) -> Option<Arc<crate::scrcpy::Session>> {
        self.mirrors.get(&self.serial)
    }

    pub fn new(serial: impl Into<String>, mirrors: Arc<SessionManager>) -> Self {
        Self {
            serial: serial.into(),
            mirrors,
        }
    }

    async fn shell(&self, cmd: &str) -> Result<String> {
        adb::run_serial(&self.serial, &["shell", cmd]).await
    }

    // A clipboard acknowledgement is not proof that an editor accepted the text.
    // Once dispatched, only observation can be retried, never the write.
    async fn confirm_text(
        &self,
        text: &str,
        package: Option<&str>,
        before: Option<&UiTree>,
    ) -> Result<()> {
        for delay in [180, 350] {
            tokio::time::sleep(Duration::from_millis(delay)).await;
            if let Ok(tree) = self.ui_dump_full().await
                && text_confirmed(&tree, text, package)
                && paste_verified(before, &tree, text).unwrap_or(false)
            {
                return Ok(());
            }
        }
        bail!("输入结果未确认，已停止重复输入，请核对手机上的文字")
    }

    /// 一次性读取目标应用版本和系统语言。运行时以每帧实际截图判定屏幕方向。
    pub async fn app_environment(&self, package: &str) -> Result<AppEnvironment> {
        check_package(package)?;
        let output = self.shell(&format!(
            "dumpsys package {package} | grep -m1 versionName=; getprop persist.sys.locale; getprop ro.product.locale"
        )).await?;
        parse_app_environment(&output).context("未取得应用版本")
    }

    pub async fn info(&self) -> Result<DeviceInfo> {
        let props = self
            .shell("getprop ro.product.model; getprop ro.product.brand; getprop ro.build.version.release; getprop ro.build.version.sdk; getprop persist.sys.timezone; wm size; wm density")
            .await?;
        let mut lines = props.lines().map(str::trim);
        let mut info = DeviceInfo {
            serial: self.serial.clone(),
            model: lines.next().unwrap_or_default().to_string(),
            brand: lines.next().unwrap_or_default().to_string(),
            android: lines.next().unwrap_or_default().to_string(),
            sdk: lines.next().and_then(|s| s.parse().ok()).unwrap_or(0),
            timezone: lines.next().unwrap_or_default().to_string(),
            ..Default::default()
        };
        let rest: Vec<&str> = lines.collect();
        if let Some((w, h)) = parse_wm_size(&rest.join("\n")) {
            info.width = w;
            info.height = h;
        }
        info.density = rest
            .iter()
            .rev()
            .find_map(|l| l.rsplit(':').next()?.trim().parse().ok())
            .unwrap_or(0);
        Ok(info)
    }

    pub async fn screencap(&self) -> Result<Vec<u8>> {
        let png = tokio::time::timeout(
            SCREENCAP_TIMEOUT,
            adb::run_bytes(&["-s", &self.serial, "exec-out", "screencap", "-p"]),
        )
        .await
        .map_err(|_| anyhow!("screencap timed out"))??;
        if !png.starts_with(b"\x89PNG") {
            bail!("screencap returned no PNG ({} bytes)", png.len());
        }
        Ok(png)
    }

    /// The UI hierarchy of the screen now.
    ///
    /// First through the resident reader on the phone (`reader.rs`): it does not wait for the screen to go idle,
    /// so it works on a playing video, where `uiautomator dump` always fails. When the reader cannot give it
    /// (it is stopped before it returns an error, so it does not hold the phone's accessibility connection),
    /// `uiautomator dump` is used as before.
    pub async fn ui_dump(&self) -> Result<UiTree> {
        self.ui_dump_mode(crate::reader::DumpMode::Compressed).await
    }

    /// Include message text even when the app excludes it from compressed trees.
    pub async fn ui_dump_full(&self) -> Result<UiTree> {
        self.ui_dump_mode(crate::reader::DumpMode::Full).await
    }

    async fn ui_dump_mode(&self, mode: crate::reader::DumpMode) -> Result<UiTree> {
        let _permit = crate::reader::read_permit(&self.serial)?;
        if crate::reader::enabled() {
            let mut dump = crate::reader::dump_with_permit(&self.serial, mode).await;
            // An activity transition can temporarily leave Android without a
            // window. Reconnect once before falling back to waiting for idle.
            if dump.as_ref().is_err_and(|e| {
                let msg = e.to_string();
                msg.contains("no active window") || msg.contains("null root node")
            }) {
                tokio::time::sleep(Duration::from_millis(250)).await;
                dump = crate::reader::dump_with_permit(&self.serial, mode).await;
            }
            match dump {
                Ok(xml) => match UiTree::parse(&xml) {
                    Ok(t) if !t.nodes.is_empty() => return Ok(t),
                    Ok(_) => crate::reader::stop(&self.serial).await,
                    Err(e) => {
                        log::warn!(
                            "screen reader on {}: its answer did not parse: {e:#}",
                            self.serial
                        );
                        crate::reader::stop(&self.serial).await;
                    }
                },
                Err(e) => log::debug!("screen reader on {}: {e:#}", self.serial),
            }
        }
        self.ui_dump_uiautomator(mode).await
    }

    /// Dump the UI hierarchy to a file and read it back in one adb round trip.
    /// (`uiautomator dump /dev/tty` prints no XML without a pty on Android 15, so it is not used.)
    ///
    /// The file is removed first, and `cat` is not tied to the dump's exit status: on a screen that never goes idle
    /// (a playing video) `uiautomator` prints `ERROR: could not get idle state.` and still exits 0, so a plain
    /// `dump && cat` read back whatever the last good dump had left there, an old screen taken for the current one.
    /// Now a failed dump leaves nothing to read, and its own message is what comes back.
    async fn ui_dump_uiautomator(&self, mode: crate::reader::DumpMode) -> Result<UiTree> {
        let flags = match mode {
            crate::reader::DumpMode::Full => "",
            crate::reader::DumpMode::Compressed => "--compressed",
        };
        let fut = async {
            let out = self
                .shell(&format!("rm -f {DUMP_FILE}; uiautomator dump {flags} {DUMP_FILE}; cat {DUMP_FILE} 2>/dev/null"))
                .await
                .context("uiautomator dump")?;
            let xml = extract_xml(&out)
                .ok_or_else(|| anyhow!("uiautomator dump failed: {}", out.trim()))?;
            UiTree::parse(xml)
        };
        tokio::time::timeout(DUMP_TIMEOUT, fut)
            .await
            .map_err(|_| anyhow!("uiautomator dump timed out"))?
    }

    /// Type through ADBKeyboard if it is installed: switch the input method to it, broadcast
    /// the text (base64, so any Unicode survives the shell), and switch back to the user's
    /// keyboard. Returns false when ADBKeyboard is not installed.
    /// `to_adb`: make ADBKeyboard current. Otherwise switch back to the first other enabled
    /// keyboard. Returns false when ADBKeyboard is not installed (nothing changes).
    async fn switch_keyboard(&self, to_adb: bool) -> Result<bool> {
        let all = self.shell("ime list -a -s").await.unwrap_or_default();
        if !all.lines().any(|l| l.trim() == ADB_IME) {
            return Ok(false);
        }
        let current = self
            .shell("settings get secure default_input_method")
            .await
            .unwrap_or_default()
            .trim()
            .to_string();
        if to_adb {
            if current != ADB_IME {
                self.shell(&format!(
                    "ime enable {ADB_IME} >/dev/null; ime set {ADB_IME}"
                ))
                .await?;
                tokio::time::sleep(Duration::from_millis(500)).await;
            }
        } else if current == ADB_IME {
            let enabled = self.shell("ime list -s").await.unwrap_or_default();
            if let Some(other) = enabled
                .lines()
                .map(str::trim)
                .find(|l| *l != ADB_IME && is_ime_id(l))
            {
                self.shell(&format!("ime set {other}")).await?;
            }
        }
        Ok(true)
    }

    async fn type_with_adb_ime(&self, text: &str) -> Result<bool> {
        use base64::Engine;
        let list = self.shell("ime list -a -s").await.unwrap_or_default();
        if !list.lines().any(|l| l.trim() == ADB_IME) {
            return Ok(false);
        }
        let current = self
            .shell("settings get secure default_input_method")
            .await
            .unwrap_or_default()
            .trim()
            .to_string();
        if current == ADB_IME {
            // Already switched by the skill: just type.
            let b64 = base64::engine::general_purpose::STANDARD.encode(text.as_bytes());
            self.shell(&format!("am broadcast -a ADB_INPUT_B64 --es msg {b64}"))
                .await?;
            tokio::time::sleep(Duration::from_millis(300)).await;
            return Ok(true);
        }
        if current != ADB_IME {
            self.shell(&format!(
                "ime enable {ADB_IME} >/dev/null; ime set {ADB_IME}"
            ))
            .await?;
            // The new keyboard needs a moment to bind to the focused field.
            tokio::time::sleep(Duration::from_millis(700)).await;
        }
        let b64 = base64::engine::general_purpose::STANDARD.encode(text.as_bytes());
        let res = self
            .shell(&format!("am broadcast -a ADB_INPUT_B64 --es msg {b64}"))
            .await;
        tokio::time::sleep(Duration::from_millis(300)).await;
        if current != ADB_IME && !current.is_empty() && current != "null" && is_ime_id(&current) {
            let _ = self.shell(&format!("ime set {current}")).await;
        }
        res?;
        Ok(true)
    }

    /// Replace the phone's `dir` (e.g. `/sdcard/Pictures/Loop`) with these local files, in
    /// order, and wait until the gallery has indexed them (apps' pickers read the gallery
    /// index, not the folder). Files are named 001.ext, 002.ext … so their order is stable.
    pub async fn push_media(&self, dir: &str, files: &[std::path::PathBuf]) -> Result<Vec<String>> {
        if !dir.starts_with("/sdcard/")
            || dir.contains("..")
            || dir.contains(['\'', '"', ';', '&', '|', ' '])
        {
            bail!("refusing to manage {dir:?}");
        }
        let rel = dir.trim_start_matches("/sdcard/").trim_end_matches('/');
        // Clear the old files and their gallery entries.
        let old = self
            .shell(&format!("ls {dir} 2>/dev/null"))
            .await
            .unwrap_or_default();
        for name in old
            .lines()
            .map(str::trim)
            .filter(|n| !n.is_empty() && !n.contains(['/', '\'', '"']))
        {
            let _ = self.shell(&format!("rm -f '{dir}/{name}'")).await;
        }
        let _ = self
            .shell(&format!("content delete --uri content://media/external/images/media --where \"relative_path='{rel}/'\""))
            .await;
        let _ = self
            .shell(&format!("content delete --uri content://media/external/video/media --where \"relative_path='{rel}/'\""))
            .await;
        self.shell(&format!("mkdir -p {dir}")).await?;
        let mut out = vec![];
        for (i, f) in files.iter().enumerate() {
            let ext = f
                .extension()
                .and_then(|e| e.to_str())
                .unwrap_or("jpg")
                .to_lowercase();
            if !ext.chars().all(|c| c.is_ascii_alphanumeric()) {
                bail!("bad file extension: {}", f.display());
            }
            let remote = format!("{dir}/{:03}.{ext}", i + 1);
            adb::run_serial(&self.serial, &["push", &f.to_string_lossy(), &remote]).await?;
            self.shell(&format!("am broadcast -a android.intent.action.MEDIA_SCANNER_SCAN_FILE -d file://{remote} >/dev/null")).await?;
            out.push(remote);
        }
        // Wait for the index to show all of them.
        for _ in 0..20 {
            let rows = self
                .shell(&format!(
                    "content query --uri content://media/external/file --projection _display_name --where \"relative_path='{rel}/'\""
                ))
                .await
                .unwrap_or_default();
            if rows
                .lines()
                .filter(|l| l.contains("_display_name="))
                .count()
                >= files.len()
            {
                return Ok(out);
            }
            tokio::time::sleep(Duration::from_millis(500)).await;
        }
        bail!("gallery did not index the pushed media in time")
    }

    /// Posted notifications (from `dumpsys notification --noredact`), optionally for one app.
    pub async fn notifications(&self, package: Option<&str>) -> Result<Vec<Notice>> {
        let out = self.shell("dumpsys notification --noredact").await?;
        anyhow::ensure!(
            !out.trim().is_empty()
                && !out.contains("Permission Denial:")
                && !out.contains("java.lang.SecurityException:"),
            "系统不允许读取通知"
        );
        Ok(parse_notifications(&out)
            .into_iter()
            .filter(|n| package.is_none_or(|p| n.package == p))
            .collect())
    }

    /// Focused window as `package/activity`, if any.
    pub async fn foreground(&self) -> Result<Option<String>> {
        let out = self
            .shell("dumpsys window | grep -E 'mCurrentFocus|mFocusedApp'")
            .await
            .unwrap_or_default();
        Ok(parse_focus(&out))
    }

    /// Screenshot, UI tree and foreground app, fetched in parallel.
    pub async fn observe(&self, mode: ObserveMode) -> Observation {
        let start = Instant::now();
        let at = SystemTime::now()
            .duration_since(UNIX_EPOCH)
            .map(|d| d.as_millis() as u64)
            .unwrap_or(0);
        let want_screen = mode != ObserveMode::Tree;
        let want_tree = mode != ObserveMode::Screen;

        let timed = |s: Instant| Some(s.elapsed().as_millis() as u64);
        let screen = async {
            if !want_screen {
                return (None, None);
            }
            let s = Instant::now();
            let r = self.screencap().await;
            (Some(r), timed(s))
        };
        let tree = async {
            if !want_tree {
                return (None, None);
            }
            let s = Instant::now();
            let r = self.ui_dump().await;
            (Some(r), timed(s))
        };
        let fg = async {
            let s = Instant::now();
            (self.foreground().await.ok().flatten(), timed(s))
        };
        let ((shot, screencap_ms), (tree, dump_ms), (foreground, foreground_ms)) =
            tokio::join!(screen, tree, fg);

        let mut obs = Observation {
            serial: self.serial.clone(),
            at,
            foreground,
            ..Default::default()
        };
        match shot {
            Some(Ok(png)) => obs.screenshot = Some(png),
            Some(Err(e)) => obs.screenshot_error = Some(format!("{e:#}")),
            None => {}
        }
        match tree {
            Some(Ok(t)) => obs.tree = Some(t),
            Some(Err(e)) => obs.tree_error = Some(format!("{e:#}")),
            None => {}
        }
        obs.timings = Timings {
            screencap_ms,
            dump_ms,
            foreground_ms,
            total_ms: start.elapsed().as_millis() as u64,
        };
        obs
    }

    pub async fn act(&self, action: &Action) -> Result<ActResult> {
        self.act_inner(action, true).await
    }

    /// Continue a short sequence after an explicit wake and foreground check.
    /// Repeating the wake before each tap adds an Android input process per step.
    pub async fn act_awake(&self, action: &Action) -> Result<ActResult> {
        self.act_inner(action, false).await
    }

    async fn act_inner(&self, action: &Action, wake_first: bool) -> Result<ActResult> {
        let start = Instant::now();
        let mut via = None;
        let wake = match action {
            // Preserve explicit lock / power-key actions.
            Action::Key { code } if *code == 26 || *code == 223 || *code == 224 => false,
            Action::Stop { .. } => false,
            _ => true,
        };
        if wake_first && wake {
            // A phone may sleep normally. Any real device action wakes it first.
            let _ = self.shell("input keyevent 224").await;
        }
        match action {
            Action::Tap { x, y } => {
                self.shell(&format!("input tap {x} {y}")).await?;
            }
            Action::LongPress { x, y, ms } => {
                let ms = ms.unwrap_or(600);
                self.shell(&format!("input swipe {x} {y} {x} {y} {ms}"))
                    .await?;
            }
            Action::Swipe { x1, y1, x2, y2, ms } => {
                let ms = ms.unwrap_or(300);
                self.shell(&format!("input swipe {x1} {y1} {x2} {y2} {ms}"))
                    .await?;
            }
            Action::Text { text } => {
                let package = self
                    .foreground()
                    .await
                    .ok()
                    .flatten()
                    .and_then(|activity| activity.split('/').next().map(str::to_owned));
                let custom_editor = matches!(
                    package.as_deref(),
                    Some("com.tencent.mobileqq" | "com.tencent.tim")
                );
                let before = if custom_editor {
                    None
                } else {
                    Some(self.ui_dump_full().await?)
                };
                // Choose the transport before writing. Even a lost acknowledgement
                // may mean the paste happened. Never fall through to a second paste.
                if let Ok(session) = self.mirrors.ensure(&self.serial).await {
                    let ack = session.paste_text(text).await;
                    if custom_editor {
                        // These custom editors don't expose text through accessibility.
                        ack.context("输入结果未确认，请核对手机上的文字")?;
                    } else {
                        self.confirm_text(text, package.as_deref(), before.as_ref())
                            .await?;
                    }
                    via = Some("paste");
                } else {
                    if self.type_with_adb_ime(text).await? {
                        via = Some("ime");
                    } else if let Some(escaped) = input_text_arg(text) {
                        self.shell(&format!("input text {escaped}")).await?;
                        via = Some("input");
                    } else {
                        bail!("未能建立文字输入通道，请检查投屏连接");
                    }
                    self.confirm_text(text, package.as_deref(), before.as_ref())
                        .await?;
                }
            }
            Action::Key { code } => {
                self.shell(&format!("input keyevent {code}")).await?;
            }
            Action::Keyboard { ime } => {
                via = Some(if self.switch_keyboard(ime == "adb").await? {
                    "ime"
                } else {
                    "unchanged"
                });
            }
            Action::Back => {
                self.shell("input keyevent 4").await?;
            }
            Action::Home => {
                self.shell("input keyevent 3").await?;
            }
            Action::OpenXhsNote { id } => {
                let cmd = note_command(id)?;
                let out = self.shell(&cmd).await?;
                if out.contains("Error:")
                    || out.contains("Exception")
                    || !out.contains("Status: ok")
                {
                    bail!("小红书未确认接收笔记链接");
                }
            }
            Action::DeleteCharacters { count } => {
                if !(1..=32).contains(count) {
                    bail!("删除长度超出单次上限");
                }
                self.shell(&format!("input keyevent{}", " 67".repeat(*count)))
                    .await?;
            }
            Action::Launch { package } => {
                check_package(package)?;
                // monkey exits non-zero when the app is missing; say so plainly.
                let launched = self
                    .shell(&format!(
                        "monkey -p {package} -c android.intent.category.LAUNCHER 1"
                    ))
                    .await;
                let missing = match &launched {
                    Ok(out) => out.contains("No activities found"),
                    Err(e) => format!("{e:#}").contains("No activities found"),
                };
                if missing {
                    let name = if package == "com.xingin.xhs" {
                        "小红书"
                    } else {
                        package.as_str()
                    };
                    bail!("这部手机上没有安装{name}（{package}），请先在手机上安装并登录");
                }
                launched?;
            }
            Action::OpenSearch { package, keyword } => {
                let uri = search_route(package, keyword.as_deref())
                    .context("目标应用没有匹配的搜索路由")?;
                let result = self
                    .shell(&format!(
                        "am start -W -a android.intent.action.VIEW -p {package} -d {}",
                        sh_quote(&uri)
                    ))
                    .await;
                let out = match result {
                    Err(e) if format!("{e:#}").contains("unable to resolve Intent") => {
                        return Err(SearchRouteUnavailable.into());
                    }
                    other => other?,
                };
                if out.lines().any(|line| {
                    line.starts_with("Error:") || line.contains("unable to resolve Intent")
                }) {
                    return Err(SearchRouteUnavailable.into());
                }
            }
            Action::Stop { package } => {
                check_package(package)?;
                self.shell(&format!("am force-stop {package}")).await?;
            }
        }
        Ok(ActResult {
            control: None,
            first_change_ms: None,
            ms: start.elapsed().as_millis() as u64,
            via,
        })
    }
}

/// Packages in `cmd package query-activities --brief` output (`com.android.settings/.Settings`).
pub fn parse_launcher_activities(out: &str) -> Vec<String> {
    let mut v: Vec<String> = vec![];
    for l in out.lines() {
        if let Some((p, _)) = l.trim().split_once('/')
            && check_package(p).is_ok()
            && !v.iter().any(|x| x == p)
        {
            v.push(p.to_string());
        }
    }
    v
}

/// One posted notification.
#[derive(Debug, Clone, Default, PartialEq, Eq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct Notice {
    pub key: String,
    pub package: String,
    /// Post time in ms (`when=`).
    pub when: i64,
    pub title: String,
    pub text: String,
}

/// Parse `dumpsys notification --noredact`. Each record starts with `NotificationRecord(` and
/// carries `pkg=`, `key=`, `when=` and an `extras={ android.title=String (…) … }` block.
pub fn parse_notifications(out: &str) -> Vec<Notice> {
    let mut list = vec![];
    let mut cur: Option<Notice> = None;
    let value = |l: &str, k: &str| -> Option<String> {
        let i = l.find(k)? + k.len();
        let rest = &l[i..];
        let rest = rest
            .strip_prefix("String (")
            .or_else(|| rest.strip_prefix("SpannableString ("))
            .unwrap_or(rest);
        Some(rest.trim_end().trim_end_matches(')').to_string())
    };
    for line in out.lines() {
        let l = line.trim();
        if l.starts_with("NotificationRecord(") {
            if let Some(n) = cur.take() {
                list.push(n);
            }
            let mut n = Notice::default();
            for tok in l.split_whitespace() {
                if let Some(p) = tok.strip_prefix("pkg=") {
                    n.package = p.to_string();
                } else if let Some(k) = tok.strip_prefix("key=") {
                    n.key = k.trim_end_matches(':').to_string();
                }
            }
            cur = Some(n);
            continue;
        }
        let Some(n) = cur.as_mut() else { continue };
        if n.when == 0
            && let Some(w) = l.strip_prefix("when=")
        {
            n.when = w
                .split('/')
                .next()
                .and_then(|x| x.parse().ok())
                .unwrap_or(0);
        }
        if n.title.is_empty()
            && let Some(t) = value(l, "android.title=")
        {
            n.title = t;
        }
        if n.text.is_empty()
            && let Some(t) = value(l, "android.text=")
        {
            n.text = t;
        }
    }
    if let Some(n) = cur {
        list.push(n);
    }
    // dumpsys lists each record twice (by section); keep one per key.
    let mut seen = std::collections::HashSet::new();
    list.retain(|n| seen.insert(n.key.clone()));
    list
}

/// `pkg/.Class` input method id, safe to put on a shell line.
fn is_ime_id(s: &str) -> bool {
    s.contains('/')
        && s.chars()
            .all(|c| c.is_ascii_alphanumeric() || matches!(c, '.' | '_' | '/' | '$'))
}

/// false 仅表示同一可读输入框仍为空。其他不确定情况交给上层停止并核对。
fn paste_verified(before: Option<&UiTree>, after: &UiTree, text: &str) -> Result<bool> {
    fn field(tree: &UiTree) -> Option<&crate::uitree::Node> {
        let mut fields = tree
            .nodes
            .iter()
            .filter(|n| n.class.ends_with("EditText") && n.focused && n.enabled && !n.password);
        let first = fields.next()?;
        fields.next().is_none().then_some(first)
    }
    let current = field(after).context("输入后无法核对聚焦输入框")?;
    let Some(before) = before.and_then(field) else {
        anyhow::ensure!(current.text == text, "无法确认输入结果");
        return Ok(true);
    };
    anyhow::ensure!(
        before.package == current.package
            && before.id == current.id
            && before.class == current.class
            && (!current.id.is_empty() || before.bounds == current.bounds),
        "输入过程中焦点发生变化"
    );
    if before.text.is_empty() && current.text.is_empty() && !text.is_empty() {
        return Ok(false);
    }
    let current_text = normalize_input_text(&current.text);
    anyhow::ensure!(
        current_text == text || (current.text != before.text && current_text.contains(text)),
        "无法核对输入结果"
    );
    Ok(true)
}

#[derive(Debug)]
pub struct SearchRouteUnavailable;

impl std::fmt::Display for SearchRouteUnavailable {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        f.write_str("当前应用版本无法打开搜索链接")
    }
}

impl std::error::Error for SearchRouteUnavailable {}

pub fn search_route(package: &str, keyword: Option<&str>) -> Option<String> {
    match (package, keyword) {
        ("com.xingin.xhs", None) => Some("xhsdiscover://search/recommend".into()),
        ("com.ss.android.ugc.aweme", Some(query))
            if !query.trim().is_empty()
                && query.chars().count() <= 100
                && !query.chars().any(char::is_control) =>
        {
            Some(format!(
                "snssdk1128://search/result?keyword={}",
                urlencoding::encode(query)
            ))
        }
        _ => None,
    }
}

#[derive(Debug, Serialize, PartialEq)]
pub struct AppEnvironment {
    pub version: String,
    pub locale: String,
}

fn parse_app_environment(output: &str) -> Option<AppEnvironment> {
    let mut lines = output.lines().map(str::trim);
    let version = lines.next()?.strip_prefix("versionName=")?;
    if version.is_empty()
        || version == "null"
        || version.len() > 64
        || !version
            .bytes()
            .all(|c| c.is_ascii_alphanumeric() || b".-_+".contains(&c))
    {
        return None;
    }
    let locale = lines
        .find(|s| {
            !s.is_empty()
                && s.len() <= 32
                && s.bytes()
                    .all(|c| c.is_ascii_alphanumeric() || b"-_".contains(&c))
        })
        .unwrap_or("und");
    Some(AppEnvironment {
        version: version.into(),
        locale: locale.replace('_', "-"),
    })
}

pub(crate) fn check_package(p: &str) -> Result<()> {
    if p.is_empty()
        || !p
            .chars()
            .all(|c| c.is_ascii_alphanumeric() || c == '.' || c == '_')
    {
        bail!("invalid package name: {p:?}");
    }
    Ok(())
}

/// Quote `text` for `input text`, or `None` if it must be pasted instead
/// (non-ASCII, control characters, or `%`, which `input` treats as an escape).
fn input_text_arg(text: &str) -> Option<String> {
    if text.is_empty()
        || !text.chars().all(|c| c.is_ascii_graphic() || c == ' ')
        || text.contains('%')
    {
        return None;
    }
    let body = text.replace(' ', "%s").replace('\'', r"'\''");
    Some(format!("'{body}'"))
}

/// Extract `<?xml ...</hierarchy>` from command output that may carry trailing status text.
fn extract_xml(out: &str) -> Option<&str> {
    let start = out.find("<?xml").or_else(|| out.find("<hierarchy"))?;
    let end = out.rfind("</hierarchy>")? + "</hierarchy>".len();
    (end > start).then(|| &out[start..end])
}

fn parse_focus(out: &str) -> Option<String> {
    let candidate = |key: &str| {
        out.lines().filter(|l| l.contains(key)).find_map(|line| {
            line.split(|c: char| c.is_whitespace() || c == '}' || c == '{')
                .find(|t| t.contains('/') && t.contains('.') && !t.starts_with("Window"))
                .map(str::to_owned)
        })
    };

    let current = candidate("mCurrentFocus");
    let focused_app = candidate("mFocusedApp");
    if current
        .as_deref()
        .is_some_and(|focus| !is_transient_system_focus(focus))
    {
        return current;
    }
    focused_app.or(current)
}

fn is_transient_system_focus(focus: &str) -> bool {
    let (package, activity) = focus.split_once('/').unwrap_or((focus, ""));
    package == "android"
        || package == "com.android.systemui"
        || package.contains("inputmethod")
        || package == "com.android.launcher3"
        || activity.contains("NotificationShade")
        || activity.contains("StatusBar")
        || activity.contains("InputMethod")
        || activity.contains("Keyboard")
        || activity.ends_with("IME")
        || activity.ends_with("ImeService")
}

fn parse_wm_size(out: &str) -> Option<(u32, u32)> {
    let pick = |prefix: &str| {
        out.lines().find_map(|l| {
            let v = l.trim().strip_prefix(prefix)?.trim();
            let (w, h) = v.split_once('x')?;
            Some((w.trim().parse().ok()?, h.trim().parse().ok()?))
        })
    };
    pick("Override size:").or_else(|| pick("Physical size:"))
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn extracts_xml_from_dump_output() {
        let out = "<?xml version='1.0' ?><hierarchy rotation=\"0\"></hierarchy>UI hierchary dumped to: /dev/tty\n";
        assert_eq!(
            extract_xml(out),
            Some("<?xml version='1.0' ?><hierarchy rotation=\"0\"></hierarchy>")
        );
        assert_eq!(
            extract_xml("ERROR: null root node returned by UiTestAutomationBridge."),
            None
        );
    }

    #[test]
    fn a_dump_that_printed_an_error_has_no_xml_to_take() {
        // What a playing video gives (exit status 0): the message alone, since the stale file is removed first.
        assert_eq!(extract_xml("ERROR: could not get idle state.\n"), None);
        // A good dump: its status line, then the file.
        let ok = "UI hierchary dumped to: /data/local/tmp/loop-ui.xml\n<?xml version='1.0' ?><hierarchy rotation=\"0\"></hierarchy>";
        assert_eq!(
            extract_xml(ok),
            Some("<?xml version='1.0' ?><hierarchy rotation=\"0\"></hierarchy>")
        );
    }

    #[test]
    fn parses_focused_window() {
        let out = "  mCurrentFocus=Window{a1b2c3 u0 com.xingin.xhs/com.xingin.index.v2.IndexActivityV2}\n  mFocusedApp=ActivityRecord{x u0 com.xingin.xhs/.Index t12}";
        assert_eq!(
            parse_focus(out).as_deref(),
            Some("com.xingin.xhs/com.xingin.index.v2.IndexActivityV2")
        );
        let out = "  mCurrentFocus=null\n  mFocusedApp=ActivityRecord{x u0 com.android.launcher3/.Launcher t1}";
        assert_eq!(
            parse_focus(out).as_deref(),
            Some("com.android.launcher3/.Launcher")
        );
        assert_eq!(parse_focus(""), None);
    }

    #[test]
    fn prefers_focused_app_when_system_overlay_has_current_focus() {
        let out = "mCurrentFocus=Window{a u0 com.android.systemui/com.android.systemui.statusbar.phone.NotificationShade}\n  mFocusedApp=ActivityRecord{x u0 com.xingin.xhs/.index.v2.IndexActivityV2 t12}";
        assert_eq!(
            parse_focus(out).as_deref(),
            Some("com.xingin.xhs/.index.v2.IndexActivityV2")
        );

        let keyboard = "mCurrentFocus=Window{a u0 com.sohu.inputmethod.sogou.xiaomi/.SogouIME}\n  mFocusedApp=ActivityRecord{x u0 com.xingin.xhs/.index.v2.IndexActivityV2 t12}";
        assert_eq!(
            parse_focus(keyboard).as_deref(),
            Some("com.xingin.xhs/.index.v2.IndexActivityV2")
        );

        let permission = "mCurrentFocus=Window{a u0 com.android.permissioncontroller/.PermissionControllerActivity}\n  mFocusedApp=ActivityRecord{x u0 com.xingin.xhs/.index.v2.IndexActivityV2 t12}";
        assert_eq!(
            parse_focus(permission).as_deref(),
            Some("com.android.permissioncontroller/.PermissionControllerActivity")
        );
    }

    #[test]
    fn note_route_is_package_bound_and_id_only() {
        let id = "6b28e5d70000000000d03092";
        assert!(note_command(id).unwrap().ends_with("-p com.xingin.xhs"));
        for bad in [
            "",
            "abc",
            "6b28e5d70000000000d0309;",
            "https://example.org",
            "abc?token=xxx",
        ] {
            assert!(note_command(bad).is_err());
        }
    }

    #[test]
    fn only_the_focused_editor_can_confirm_the_whole_input() {
        for expected in [
            "不吃大便",
            "zsiga小脾气！！！🎀好可爱啊啊",
            &"x".repeat(178),
        ] {
            let tree = UiTree::parse(&format!(r#"<hierarchy><node class="android.widget.EditText" package="app" enabled="true" focused="true" text="{expected}" bounds="[0,0][10,10]"/></hierarchy>"#)).unwrap();
            assert!(text_confirmed(&tree, expected, Some("app")));
            assert!(!text_confirmed(&tree, expected, Some("other")));
            assert!(!text_confirmed(&tree, &expected.repeat(2), Some("app")));
            assert!(!text_confirmed(
                &tree,
                &expected[..expected.chars().next().unwrap().len_utf8()],
                Some("app")
            ));
            let mut tree = tree;
            tree.nodes[0].focused = false;
            assert!(!text_confirmed(&tree, expected, None));
        }
    }

    #[test]
    fn normalizes_xhs_search_placeholder_prefix() {
        assert_eq!(normalize_input_text("搜索, "), "");
        assert_eq!(normalize_input_text("搜索，咖啡"), "咖啡");
        assert_eq!(normalize_input_text("咖啡"), "咖啡");
    }

    #[test]
    fn quotes_ascii_text_and_defers_the_rest_to_paste() {
        assert_eq!(
            input_text_arg("hello world").as_deref(),
            Some("'hello%sworld'")
        );
        assert_eq!(input_text_arg("it's").as_deref(), Some(r"'it'\''s'"));
        assert_eq!(input_text_arg("好看"), None);
        assert_eq!(input_text_arg("100%"), None);
        assert_eq!(input_text_arg("a\nb"), None);
        assert_eq!(input_text_arg(""), None);
    }

    #[test]
    fn parses_wm_size_prefers_override() {
        assert_eq!(
            parse_wm_size("Physical size: 1080x2400"),
            Some((1080, 2400))
        );
        assert_eq!(
            parse_wm_size("Physical size: 1080x2400\nOverride size: 720x1600"),
            Some((720, 1600))
        );
    }

    #[test]
    fn parses_launcher_activities() {
        let out = "3 activities found:\n  Priority: 0\ncom.android.settings/.Settings\ncom.android.deskclock/.DeskClock\ncom.android.settings/.Other\nnot a line\n";
        assert_eq!(
            parse_launcher_activities(out),
            vec!["com.android.settings", "com.android.deskclock"]
        );
    }

    #[test]
    fn parses_notifications() {
        let out = "  Notification List:
    NotificationRecord(0x01: pkg=com.xingin.xhs user=UserHandle{0} id=7 tag=null importance=4 key=0|com.xingin.xhs|7|null|10234: Notification(channel=comment))
      uid=10234 userId=0
      notification=
            when=1794900000000/1794900000000
            extras={
                android.title=String (阿花评论了你的笔记)
                android.text=String (好可爱，求教程)
            }
    NotificationRecord(0x02: pkg=android user=UserHandle{-1} id=19 tag=null importance=2 key=-1|android|19|null|1000: Notification(channel=X))
            when=1/1
            extras={
                android.title=String (配置键盘)
            }
  mEnqueuedNotifications:
    NotificationRecord(0x01: pkg=com.xingin.xhs user=UserHandle{0} id=7 tag=null importance=4 key=0|com.xingin.xhs|7|null|10234: Notification(channel=comment))
";
        let n = parse_notifications(out);
        assert_eq!(n.len(), 2);
        assert_eq!(n[0].package, "com.xingin.xhs");
        assert_eq!(n[0].when, 1794900000000);
        assert_eq!(n[0].title, "阿花评论了你的笔记");
        assert_eq!(n[0].text, "好可爱，求教程");
        assert_eq!(n[1].title, "配置键盘");
    }

    #[test]
    fn ime_ids() {
        assert!(is_ime_id(
            "com.google.android.inputmethod.latin/com.android.inputmethod.latin.LatinIME"
        ));
        assert!(is_ime_id(ADB_IME));
        assert!(!is_ime_id("null"));
        assert!(!is_ime_id("a/b; reboot"));
    }

    #[test]
    fn paste_checks_only_the_same_focused_field_before_retrying() {
        let tree = |text: &str, id: &str| {
            UiTree::parse(&format!(
                r#"<hierarchy>
            <node class="android.widget.EditText" resource-id="{id}" text="{text}" focused="true"/>
            <node class="android.widget.EditText" text="猫咪"/></hierarchy>"#
            ))
            .unwrap()
        };
        let empty = tree("", "s");
        assert!(!paste_verified(Some(&empty), &empty, "猫咪").unwrap());
        assert!(paste_verified(Some(&empty), &tree("猫咪", "s"), "猫咪").unwrap());
        assert!(paste_verified(Some(&tree("宠物", "s")), &tree("宠物猫咪", "s"), "猫咪").unwrap());
        assert!(paste_verified(Some(&empty), &tree("", "other"), "猫咪").is_err());
        assert!(paste_verified(Some(&empty), &tree("猫", "s"), "猫咪").is_err());
    }

    #[test]
    fn search_routes_bind_package_and_encode_only_the_query() {
        let uri = search_route("com.ss.android.ugc.aweme", Some("猫&x=1 #")).unwrap();
        assert_eq!(
            uri,
            "snssdk1128://search/result?keyword=%E7%8C%AB%26x%3D1%20%23"
        );
        assert!(search_route("com.xingin.xhs", Some("词")).is_none());
        assert!(search_route("other.app", None).is_none());
        assert!(search_route("com.ss.android.ugc.aweme", Some(" ")).is_none());
    }

    #[test]
    fn app_environment_uses_fallback_locale_and_ignores_missing_versions() {
        assert_eq!(
            parse_app_environment("  versionName=9.49.0\r\n\r\nzh_CN\n"),
            Some(AppEnvironment {
                version: "9.49.0".into(),
                locale: "zh-CN".into()
            })
        );
        assert_eq!(parse_app_environment("zh_CN\nzh-CN"), None);
        assert_eq!(parse_app_environment("versionName=null\nzh-CN"), None);
    }

    #[test]
    fn rejects_bad_package_names() {
        assert!(check_package("com.xingin.xhs").is_ok());
        assert!(check_package("com.x; reboot").is_err());
    }
}

/// A file on the phone the user may want on the computer (recent photos, screenshots, downloads).
#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct PhoneFile {
    pub path: String,
    pub name: String,
    pub size: u64,
    /// Seconds since the epoch.
    pub modified: i64,
    /// image | video | doc
    pub kind: String,
}

/// Folders searched for "recent files", newest first.
const RECENT_DIRS: &[&str] = &[
    "DCIM/Camera",
    "DCIM/Screenshots",
    "Pictures/Screenshots",
    "Pictures",
    "Download",
    "Documents",
    "Movies",
];

/// image | video | doc, from a file name or path.
pub fn kind_of(name: &str) -> &'static str {
    file_kind(name)
}

fn file_kind(name: &str) -> &'static str {
    let ext = name.rsplit('.').next().unwrap_or("").to_ascii_lowercase();
    match ext.as_str() {
        "jpg" | "jpeg" | "png" | "webp" | "gif" | "heic" | "heif" | "avif" | "bmp" => "image",
        "mp4" | "mov" | "3gp" | "mkv" | "m4v" | "webm" => "video",
        _ => "doc",
    }
}

/// Only plain file names travel through a shell command (no quoting games).
fn safe_name(name: &str) -> bool {
    !name.is_empty()
        && !name.contains(['/', '\'', '"', '`', '$', '\\', '\n'])
        && name != "."
        && name != ".."
}

impl Device {
    /// Computer → phone: copy files into /sdcard/Download/Loop (photos and videos also show up
    /// in the gallery). Returns the paths on the phone.
    pub async fn send_files(&self, files: &[std::path::PathBuf]) -> Result<Vec<String>> {
        const DIR: &str = "/sdcard/Download/Loop";
        self.shell(&format!("mkdir -p {DIR}")).await?;
        let mut out = vec![];
        for f in files {
            let name = f
                .file_name()
                .and_then(|n| n.to_str())
                .unwrap_or("file")
                .to_string();
            let name = if safe_name(&name) {
                name
            } else {
                format!("file-{}", out.len() + 1)
            };
            let remote = format!("{DIR}/{name}");
            adb::run_serial(&self.serial, &["push", &f.to_string_lossy(), &remote])
                .await
                .with_context(|| format!("push {}", f.display()))?;
            // Index it so the gallery / file pickers see it right away.
            let _ = self.shell(&format!("am broadcast -a android.intent.action.MEDIA_SCANNER_SCAN_FILE -d 'file://{remote}' >/dev/null")).await;
            out.push(remote);
        }
        Ok(out)
    }

    /// Phone → computer candidates: recent files in the usual folders, newest first.
    pub async fn recent_files(&self, limit: usize) -> Result<Vec<PhoneFile>> {
        self.list_media(Some(limit)).await
    }

    pub async fn album_files(&self) -> Result<Vec<PhoneFile>> {
        self.list_media(None).await
    }

    async fn list_media(&self, limit: Option<usize>) -> Result<Vec<PhoneFile>> {
        // toybox stat: size, mtime, name — one per line; folders that don't exist are skipped.
        let (roots, filter) = if limit.is_some() {
            (RECENT_DIRS, "-maxdepth 2 -type f -mtime -30")
        } else {
            (
                &["DCIM", "Pictures", "Movies", "Download"][..],
                "-type f ! -path '*/.*'",
            )
        };
        let dirs: Vec<String> = roots.iter().map(|d| format!("/sdcard/{d}")).collect();
        let cmd = format!(
            "for d in {}; do [ -d \"$d\" ] && find \"$d\" {filter} -exec stat -c '%s|%Y|%n' {{}} + 2>/dev/null; done",
            dirs.join(" ")
        );
        let out = self.shell(&cmd).await?;
        let mut files: Vec<PhoneFile> = out
            .lines()
            .filter_map(|l| {
                let mut p = l.trim().splitn(3, '|');
                let size = p.next()?.parse().ok()?;
                let modified = p.next()?.parse().ok()?;
                let path = p.next()?.to_string();
                let name = path.rsplit('/').next()?.to_string();
                if name.starts_with('.') {
                    return None;
                }
                Some(PhoneFile {
                    kind: file_kind(&name).into(),
                    path,
                    name,
                    size,
                    modified,
                })
            })
            .collect();
        files.sort_by(|a, b| {
            b.modified
                .cmp(&a.modified)
                .then_with(|| a.path.cmp(&b.path))
        });
        files.dedup_by(|a, b| a.path == b.path);
        if let Some(max) = limit {
            files.truncate(max);
        } else {
            files.retain(|f| f.kind != "doc");
        }
        Ok(files)
    }

    /// Phone → computer: copy one file from the phone into `dest_dir`; returns the local path.
    pub async fn pull_file(
        &self,
        remote: &str,
        dest_dir: &std::path::Path,
    ) -> Result<std::path::PathBuf> {
        if !remote.starts_with("/sdcard/") || remote.contains("..") {
            bail!("only files under /sdcard can be copied");
        }
        let name = remote.rsplit('/').next().unwrap_or("file");
        std::fs::create_dir_all(dest_dir)?;
        let mut local = dest_dir.join(name);
        let mut n = 1;
        while local.exists() {
            let (stem, ext) = name
                .rsplit_once('.')
                .map(|(s, e)| (s.to_string(), format!(".{e}")))
                .unwrap_or((name.to_string(), String::new()));
            local = dest_dir.join(format!("{stem} ({n}){ext}"));
            n += 1;
        }
        adb::run_serial(&self.serial, &["pull", remote, &local.to_string_lossy()]).await?;
        Ok(local)
    }
}

/// An app installed by the user (not part of the system).
#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct InstalledApp {
    pub package: String,
    pub version: String,
}

impl Device {
    /// Apps the user installed (`pm list packages -3`), with their versions.
    pub async fn user_apps(&self) -> Result<Vec<InstalledApp>> {
        let out = self
            .shell("for p in $(pm list packages -3 2>/dev/null | cut -d: -f2); do echo \"$p|$(dumpsys package $p 2>/dev/null | grep -m1 versionName= | sed 's/.*versionName=//')\"; done")
            .await?;
        let mut v: Vec<InstalledApp> = out
            .lines()
            .filter_map(|l| {
                let (p, ver) = l.trim().split_once('|')?;
                check_package(p).ok()?;
                Some(InstalledApp {
                    package: p.to_string(),
                    version: ver.trim().to_string(),
                })
            })
            .collect();
        v.sort_by(|a, b| a.package.cmp(&b.package));
        Ok(v)
    }

    /// Packages that open from the home screen: the user's own apps first, then system apps
    /// with an icon (Settings, Clock, Contacts…), so a model can launch them by package.
    pub async fn openable_apps(&self) -> Result<Vec<String>> {
        let mut v: Vec<String> = self
            .user_apps()
            .await
            .map(|a| a.into_iter().map(|x| x.package).collect())
            .unwrap_or_default();
        let out = self.shell("cmd package query-activities --brief -a android.intent.action.MAIN -c android.intent.category.LAUNCHER 2>/dev/null").await.unwrap_or_default();
        for p in parse_launcher_activities(&out) {
            if !v.contains(&p) {
                v.push(p);
            }
        }
        Ok(v)
    }

    /// Install an APK from this computer (replacing an older version).
    pub async fn install_apk(&self, apk: &std::path::Path) -> Result<String> {
        let ext = apk
            .extension()
            .and_then(|e| e.to_str())
            .unwrap_or("")
            .to_ascii_lowercase();
        if ext != "apk" {
            bail!("只能装 .apk 文件（.apks / .xapk 先解压出里面的 apk）");
        }
        let out = adb::run_serial(&self.serial, &["install", "-r", &apk.to_string_lossy()]).await;
        match out {
            Ok(o) if o.contains("Success") => Ok(o),
            Ok(o) => bail!("{}", install_error(&o)),
            Err(e) => bail!("{}", install_error(&format!("{e:#}"))),
        }
    }

    /// Uninstall an app the user installed.
    pub async fn uninstall(&self, package: &str) -> Result<()> {
        check_package(package)?;
        let out = adb::run_serial(&self.serial, &["uninstall", package])
            .await
            .unwrap_or_else(|e| format!("{e:#}"));
        if !out.contains("Success") {
            let code = out
                .split("Failure [")
                .nth(1)
                .and_then(|r| r.split([']', ':']).next())
                .unwrap_or("")
                .trim()
                .to_string();
            bail!(
                "卸载失败：{}",
                match code.as_str() {
                    "DELETE_FAILED_INTERNAL_ERROR" | "DELETE_FAILED_ABORTED" =>
                        "手机上找不到它，或者它是系统 App".to_string(),
                    "DELETE_FAILED_DEVICE_POLICY_MANAGER" =>
                        "它是设备管理器：先在手机「设置 → 安全 → 设备管理应用」里取消".to_string(),
                    "DELETE_FAILED_USER_RESTRICTED" =>
                        "手机不允许卸载（家长控制或企业管理）".to_string(),
                    "" => out.lines().last().unwrap_or("").trim().to_string(),
                    c => c.to_string(),
                }
            );
        }
        Ok(())
    }

    /// The phone's global HTTP proxy: `Some("host:port")` sets it, `None` turns it off.
    pub async fn set_proxy(&self, proxy: Option<&str>) -> Result<()> {
        self.set_proxy_raw(proxy).await.map_err(|e| {
            let m = format!("{e:#}");
            if m.contains("WRITE_SECURE_SETTINGS") || m.contains("SecurityException") {
                anyhow!("手机不让电脑改系统设置。小米 / 红米：开发者选项里打开「USB 调试（安全设置）」；OPPO / 一加 / 真我：打开「禁止权限监控」；vivo：打开「USB 安全操作」。改完重新插一次 USB 线再试")
            } else {
                e
            }
        })
    }

    async fn set_proxy_raw(&self, proxy: Option<&str>) -> Result<()> {
        match proxy {
            Some(p) => {
                if !p
                    .chars()
                    .all(|c| c.is_ascii_alphanumeric() || c == '.' || c == '-' || c == ':')
                {
                    bail!("bad proxy {p:?}");
                }
                self.shell(&format!("settings put global http_proxy {p}"))
                    .await?;
            }
            // `:0` is how Android spells "no proxy"; the delete clears what some ROMs keep.
            None => {
                self.shell("settings put global http_proxy :0; settings delete global global_http_proxy_host; settings delete global global_http_proxy_port; true").await?;
            }
        }
        Ok(())
    }

    /// 电源键 (a long press opens the power menu).
    pub async fn power(&self, long: bool) -> Result<()> {
        self.shell(if long {
            "input keyevent --longpress 26"
        } else {
            "input keyevent 26"
        })
        .await
        .map(|_| ())
    }

    /// Is the screen off (or dozing)? Asked of the power service; an answer it cannot give counts as awake.
    pub async fn is_asleep(&self) -> bool {
        let out = self
            .shell("dumpsys power | grep -m1 mWakefulness=")
            .await
            .unwrap_or_default();
        out.contains("Asleep") || out.contains("Dozing")
    }

    /// Turn a dark screen on and clear a lock screen that has no PIN, pattern or password.
    /// Returns whether the screen was off. A phone with a secure lock stays on its lock screen: the task meets it
    /// there as an only-you page. Awake phones are not touched.
    pub async fn wake_screen(&self) -> Result<bool> {
        if !self.is_asleep().await {
            return Ok(false);
        }
        self.shell("input keyevent 224").await?;
        tokio::time::sleep(std::time::Duration::from_millis(600)).await;
        // Android 8+: dismisses a keyguard that is not secure; on a secure one it does nothing.
        let _ = self.shell("wm dismiss-keyguard").await;
        // A few ROMs expose the old keyguard command but do not dismiss the
        // unsecured screen until the menu key is sent. Only send it while the
        // window service still reports a keyguard, so an awake app never gets a
        // stray menu event.
        let policy = self
            .shell("dumpsys window policy")
            .await
            .unwrap_or_default();
        if policy.contains("mShowingLockscreen=true") || policy.contains("isKeyguardShowing=true") {
            let _ = self.shell("input keyevent 82").await;
        }
        tokio::time::sleep(std::time::Duration::from_millis(400)).await;
        Ok(true)
    }
}

/// adb install's failure codes in words.
pub fn install_error(o: &str) -> String {
    let code = o
        .split(|c: char| !(c.is_ascii_uppercase() || c == '_'))
        .find(|w| w.starts_with("INSTALL_"))
        .unwrap_or("");
    match code {
        "INSTALL_FAILED_INSUFFICIENT_STORAGE" => "手机空间不够".into(),
        "INSTALL_FAILED_UPDATE_INCOMPATIBLE" => "手机上已有签名不同的同名 App：先卸载它再装".into(),
        "INSTALL_FAILED_VERSION_DOWNGRADE" => "手机上的版本更新：要装旧版先卸载".into(),
        "INSTALL_FAILED_NO_MATCHING_ABIS" => "这个安装包不支持这部手机的处理器".into(),
        "INSTALL_FAILED_OLDER_SDK" => "这个 App 要求更新的 Android 版本".into(),
        "INSTALL_FAILED_USER_RESTRICTED" | "INSTALL_FAILED_ABORTED" => "手机拒绝了安装：在手机上允许「通过 USB 安装应用」（小米、OPPO、vivo 在开发者选项里），或者在弹窗里点允许".into(),
        "INSTALL_PARSE_FAILED_NOT_APK" | "INSTALL_PARSE_FAILED_NO_CERTIFICATES" => "这不是一个完整的安装包".into(),
        "" => o.lines().rev().find(|l| !l.trim().is_empty()).unwrap_or("安装失败").trim().to_string(),
        c => format!("安装失败（{c}）"),
    }
}

/// One entry of a phone folder (the 手机 → 电脑 browser).
#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct PhoneEntry {
    pub path: String,
    pub name: String,
    pub dir: bool,
    /// Bytes (files only; folders are sized when copied).
    pub size: u64,
    /// Seconds since the epoch.
    pub modified: i64,
    /// image | video | doc | folder
    pub kind: String,
}

/// A phone path quoted for `sh` ('…' with embedded quotes escaped).
pub fn sh_quote(s: &str) -> String {
    format!("'{}'", s.replace('\'', "'\\''"))
}

/// Paths Loop may read from: shared storage only, no climbing out of it.
pub fn check_phone_path(p: &str) -> Result<()> {
    if !(p == "/sdcard" || p.starts_with("/sdcard/"))
        || p.split('/').any(|x| x == "..")
        || p.contains(['\n', '\r', '\0', '\\'])
    {
        bail!("只能浏览 /sdcard 下的文件");
    }
    Ok(())
}

/// `find` output lines `type|size|mtime|path` → entries, folders first, then by name.
pub fn parse_entries(out: &str) -> Vec<PhoneEntry> {
    let mut v: Vec<PhoneEntry> = out
        .lines()
        .filter_map(|l| {
            let mut p = l.splitn(4, '|');
            let ty = p.next()?.trim();
            let size: u64 = p.next()?.trim().parse().ok()?;
            let modified: i64 = p.next()?.trim().parse().ok()?;
            let path = p.next()?.replace("//", "/");
            let name = path.trim_end_matches('/').rsplit('/').next()?.to_string();
            if name.is_empty() {
                return None;
            }
            let dir = ty.contains("directory");
            if !dir && !ty.contains("regular") {
                return None; // links, sockets…
            }
            Some(PhoneEntry {
                kind: if dir {
                    "folder".into()
                } else {
                    file_kind(&name).into()
                },
                size: if dir { 0 } else { size },
                path,
                name,
                dir,
                modified,
            })
        })
        .collect();
    v.sort_by(|a, b| {
        b.dir
            .cmp(&a.dir)
            .then_with(|| a.name.to_lowercase().cmp(&b.name.to_lowercase()))
    });
    v
}

impl Device {
    /// What is in a folder on the phone (hidden entries included; the UI hides them).
    pub async fn list_dir(&self, dir: &str) -> Result<Vec<PhoneEntry>> {
        let dir = dir.trim_end_matches('/');
        let dir = if dir.is_empty() { "/sdcard" } else { dir };
        check_phone_path(dir)?;
        // The trailing slash makes find enter /sdcard, which is a symlink.
        let q = sh_quote(&format!("{dir}/"));
        let out = self.shell(&format!("[ -d {q} ] || echo NOTDIR; find {q} -mindepth 1 -maxdepth 1 -exec stat -c '%F|%s|%Y|%n' {{}} + 2>/dev/null")).await?;
        if out
            .lines()
            .next()
            .map(|l| l.trim() == "NOTDIR")
            .unwrap_or(false)
        {
            bail!("手机上没有这个文件夹了");
        }
        Ok(parse_entries(&out))
    }

    /// Total bytes and number of files under `path` (a file: its own size, 1).
    pub async fn tree_size(&self, path: &str) -> Result<(u64, u32)> {
        check_phone_path(path)?;
        let q = sh_quote(path);
        let out = self.shell(&format!("if [ -d {q} ]; then find {q}/ -type f -exec stat -c %s {{}} + 2>/dev/null; else stat -c %s {q} 2>/dev/null; fi")).await?;
        let sizes: Vec<u64> = out.lines().filter_map(|l| l.trim().parse().ok()).collect();
        Ok((sizes.iter().sum(), sizes.len() as u32))
    }
}

#[cfg(test)]
mod file_tests {
    use super::*;

    #[test]
    fn install_errors_in_words() {
        assert_eq!(
            install_error(
                "Performing Streamed Install\nadb: failed to install x.apk: Failure [INSTALL_FAILED_USER_RESTRICTED: Install canceled by user]"
            ),
            install_error("Failure [INSTALL_FAILED_ABORTED: User rejected permissions]")
        );
        assert!(
            install_error(
                "Failure [INSTALL_FAILED_UPDATE_INCOMPATIBLE: Package x signatures do not match]"
            )
            .contains("先卸载")
        );
        assert_eq!(
            install_error("Failure [INSTALL_FAILED_FOO]"),
            "安装失败（INSTALL_FAILED_FOO）"
        );
    }

    #[test]
    fn folder_listing() {
        let out = "directory|3452|1700000000|/sdcard//DCIM\nregular file|120|1700000100|/sdcard//b 报价'单.pdf\nregular file|9|1700000200|/sdcard//.hidden\nsymbolic link|7|1|/sdcard//lnk\ndirectory|0|1|/sdcard//Android\n";
        let e = parse_entries(out);
        let names: Vec<_> = e.iter().map(|x| x.name.as_str()).collect();
        assert_eq!(names, ["Android", "DCIM", ".hidden", "b 报价'单.pdf"]);
        assert!(e[1].dir && e[1].size == 0 && e[1].kind == "folder");
        assert_eq!(e[3].path, "/sdcard/b 报价'单.pdf");
        assert_eq!(e[3].kind, "doc");
        assert_eq!(sh_quote("a'b"), "'a'\\''b'");
        assert!(
            check_phone_path("/sdcard").is_ok() && check_phone_path("/sdcard/DCIM/x y").is_ok()
        );
        assert!(
            check_phone_path("/sdcard/../data").is_err()
                && check_phone_path("/data").is_err()
                && check_phone_path("/sdcardx").is_err()
        );
    }
    #[test]
    fn kinds_and_names() {
        assert_eq!(file_kind("a.JPG"), "image");
        assert_eq!(file_kind("报价.pdf"), "doc");
        assert_eq!(file_kind("v.mp4"), "video");
        assert!(safe_name("周报 v2.docx"));
        assert!(!safe_name("a'b"));
        assert!(!safe_name(".."));
    }
}
