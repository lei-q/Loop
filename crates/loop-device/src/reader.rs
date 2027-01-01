//! The resident screen reader: a small program on the phone (`assets/loop-reader.jar`, source in
//! `reader/src`, built by `scripts/build-reader.sh`) that answers "what is on the screen now" in the XML
//! `uiautomator dump --compressed` writes.
//!
//! Why: `uiautomator dump` waits for the screen to go idle and a playing video never does, so it fails
//! after ~12 s ("could not get idle state") on exactly the pages tasks spend their time on. The reader asks
//! the accessibility system directly and does not wait.
//!
//! How it runs: started with `app_process` over one long-lived `adb shell` (like scrcpy-server: nothing to
//! install, no accessibility permission to switch on), one line per request on its stdin. It lives as long as
//! that pipe: it is stopped after a while without use, and if adb or Loop goes away it exits by itself.
//!
//! One thing to know: only one program at a time can hold the accessibility "UiAutomation" connection, and
//! `uiautomator` is one. So while the reader is up a plain `uiautomator dump` fails. Whenever a read
//! through the reader fails, it is shut down *before* the caller falls back to `uiautomator dump`
//! (`dump` returns `Err` only after that), and a phone that refuses the reader is left alone for a while.

use crate::adb;
use anyhow::{Context, Result, anyhow, bail};
use base64::{Engine, engine::general_purpose::STANDARD};
use std::collections::HashMap;
use std::future::Future;
use std::process::Stdio;
use std::sync::atomic::{AtomicBool, AtomicU64, Ordering};
use std::sync::{Arc, LazyLock, Mutex};
use std::time::{Duration, Instant};
use tokio::io::{AsyncBufReadExt, AsyncReadExt, AsyncWriteExt, BufReader};
use tokio::process::{Child, ChildStdin, ChildStdout, Command};

/// The program that runs on the phone.
static JAR: &[u8] = include_bytes!("../assets/loop-reader.jar");
const CLASS: &str = "com.loop.reader.Reader";
const VERSION: u32 = 1;

/// Time to get the reader up (push, start, connect to the accessibility system).
const START_TIMEOUT: Duration = Duration::from_secs(15);
/// Time for one read. The program itself gives up after 8 s.
const READ_TIMEOUT: Duration = Duration::from_secs(12);
/// Without a read for this long, the reader is stopped (it holds the accessibility connection while it runs).
const IDLE: Duration = Duration::from_secs(90);
/// After the phone refused the reader (it could not connect), it is not tried again for this long.
const REFUSED_FOR: Duration = Duration::from_secs(10 * 60);
/// After any other failure to start (adb dropped, the program crashed): not for this long.
const FAILED_FOR: Duration = Duration::from_secs(20);
/// A read larger than this is not one.
const MAX_XML: usize = 16 * 1024 * 1024;
/// Lines on stdout that are not ours (a runtime warning) before it is taken for a broken program.
const MAX_NOISE: usize = 64;

static ENABLED: AtomicBool = AtomicBool::new(true);

/// Whether reads go through the reader first. `LOOP_UI_READER=0` switches it off (and so does `set_enabled(false)`):
/// the way back to plain `uiautomator dump` if some phone does not like it.
pub fn enabled() -> bool {
    ENABLED.load(Ordering::Relaxed)
        && std::env::var("LOOP_UI_READER")
            .map(|v| v != "0")
            .unwrap_or(true)
}

pub fn set_enabled(on: bool) {
    ENABLED.store(on, Ordering::Relaxed);
}

/// 将常驻 reader 和 uiautomator 兜底视为一次读取。独占等待期间拒绝新读取，避免触发拒绝冷却。
pub fn read_permit(serial: &str) -> Result<tokio::sync::OwnedRwLockReadGuard<()>> {
    slot(serial)
        .access
        .clone()
        .try_read_owned()
        .map_err(|_| anyhow!("该手机正在执行 SMA，暂停读取界面"))
}

pub async fn exclusive(serial: &str) -> tokio::sync::OwnedRwLockWriteGuard<()> {
    let slot = slot(serial);
    let lease = slot.access.clone().write_owned().await;
    slot.shutdown().await;
    // The connection owner has changed. A rejection during the previous
    // session must not keep us on the idle-dependent fallback for ten minutes.
    *slot.avoid.lock().unwrap() = None;
    lease
}

fn instrumentation_gone(names: &str) -> bool {
    names.lines().any(|s| s.trim() == "init") && !names.contains("io.appium.uiautomator2.server")
}

/// Require two independent snapshots. An unavailable device, empty response
/// or a single gap during a driver restart is never proof of release.
pub async fn wait_for_release(serial: &str) {
    let mut previous = false;
    loop {
        let result = tokio::time::timeout(
            Duration::from_secs(4),
            adb::run_serial(serial, &["shell", "ps", "-A", "-o", "NAME"]),
        )
        .await;
        let gone = matches!(result, Ok(Ok(names)) if instrumentation_gone(&names));
        if gone && previous {
            return;
        }
        previous = gone;
        tokio::time::sleep(Duration::from_millis(400)).await;
    }
}

/// After an interrupted Appium launch Android may still be mounting the active
/// window. Re-establish the reader before releasing this device's exclusive lock.
pub async fn restore_after_interrupt(
    serial: &str,
    lease: &tokio::sync::OwnedRwLockWriteGuard<()>,
) -> Result<()> {
    let lock = tokio::sync::OwnedRwLockWriteGuard::rwlock(lease);
    anyhow::ensure!(
        Arc::ptr_eq(lock, &slot(serial).access),
        "读屏锁与设备不匹配"
    );
    for _ in 0..4 {
        match dump_with_permit(serial, DumpMode::Compressed).await {
            Ok(_) => return Ok(()),
            Err(e) if e.to_string().contains("no active window") => {
                tokio::time::sleep(Duration::from_millis(500)).await;
            }
            Err(e) => return Err(e),
        }
    }
    dump_with_permit(serial, DumpMode::Compressed)
        .await
        .map(|_| ())
}

/// The screen of `serial` as uiautomator XML. `Err`: the reader could not give it, and it is **not running any
/// more**: the caller may use `uiautomator dump`.
pub async fn dump(serial: &str) -> Result<String> {
    let _permit = read_permit(serial)?;
    dump_with_permit(serial, DumpMode::Compressed).await
}

#[derive(Clone, Copy)]
pub(crate) enum DumpMode {
    Compressed,
    Full,
}

pub(crate) async fn dump_with_permit(serial: &str, mode: DumpMode) -> Result<String> {
    slot(serial).dump(mode, || start(serial)).await
}

/// Only use the connection that just read the inbox. A stale row is safe to
/// locate again. A lost acknowledgement is not safe to retry.
#[derive(Debug, PartialEq, Eq)]
pub enum RecentOpen {
    Opened,
    Stale,
    Ambiguous,
    Unavailable,
}

pub async fn open_qq_recent(
    serial: &str,
    package: &str,
    title: &str,
    check: impl Fn() -> std::result::Result<(), String>,
) -> Result<RecentOpen> {
    anyhow::ensure!(matches!(
        package,
        "com.tencent.mobileqq" | "com.tencent.tim"
    ));
    let _permit = read_permit(serial)?;
    let slot = slot(serial);
    let mut state = slot.state.lock().await;
    let Some(live) = state.live.as_mut().filter(|_| enabled()) else {
        return Ok(RecentOpen::Unavailable);
    };
    check().map_err(anyhow::Error::msg)?;
    let command = format!("open-qq-recent {package} {}\n", STANDARD.encode(title));
    let client = &mut live.client;
    let result = tokio::time::timeout(Duration::from_secs(3), async {
        client.stdin.write_all(command.as_bytes()).await?;
        client.stdin.flush().await?;
        match client.line().await?.as_str() {
            "OPENED" => Ok(RecentOpen::Opened),
            "STALE" => Ok(RecentOpen::Stale),
            "AMBIGUOUS" => Ok(RecentOpen::Ambiguous),
            _ => bail!("QQ 未确认打开会话，已停止操作。"),
        }
    })
    .await
    .unwrap_or_else(|_| Err(anyhow!("等待 QQ 打开会话超时，已停止操作。")));
    if result.is_err() {
        if let Some(live) = state.live.take() {
            live.client.stop().await;
        }
    } else {
        live.last_used = Instant::now();
    }
    result
}

/// Stop the reader of this phone (before something else needs the accessibility connection).
pub async fn stop(serial: &str) {
    let s = READERS.lock().unwrap().get(serial).cloned();
    if let Some(s) = s {
        s.shutdown().await;
    }
}

static READERS: LazyLock<Mutex<HashMap<String, Arc<Slot>>>> = LazyLock::new(Default::default);

fn slot(serial: &str) -> Arc<Slot> {
    READERS
        .lock()
        .unwrap()
        .entry(serial.to_string())
        .or_insert_with(|| Slot::new(IDLE))
        .clone()
}

/// Where the program is on the phone: the name carries what the jar is, so another version never gets mixed up with it.
fn device_path() -> String {
    format!("/data/local/tmp/loop-reader-{:08x}.jar", fnv(JAR))
}

fn fnv(b: &[u8]) -> u32 {
    b.iter().fold(0x811c_9dc5u32, |h, &x| {
        (h ^ x as u32).wrapping_mul(0x0100_0193)
    })
}

/// Push the jar and start the program on `serial`.
async fn start(serial: &str) -> Result<Client> {
    let local = std::env::temp_dir().join(format!("loop-reader-{:08x}.jar", fnv(JAR)));
    if std::fs::metadata(&local)
        .map(|m| m.len() as usize != JAR.len())
        .unwrap_or(true)
    {
        std::fs::write(&local, JAR).context("write the reader jar")?;
    }
    let path = device_path();
    adb::run_serial(serial, &["push", &local.to_string_lossy(), &path])
        .await
        .context("push the reader")?;
    let mut cmd = adb::adb_cmd();
    cmd.args([
        "-s",
        serial,
        "shell",
        &format!("CLASSPATH={path}"),
        "app_process",
        "/",
        CLASS,
    ]);
    Client::start(cmd, START_TIMEOUT, READ_TIMEOUT).await
}

/// One running program, and the pipes to it.
struct Client {
    child: Child,
    stdin: ChildStdin,
    stdout: BufReader<ChildStdout>,
    read_timeout: Duration,
}

/// Why a start failed: the phone said no, or something else broke.
#[derive(Debug)]
enum StartError {
    /// `LRD ERR connect: …`: the phone does not let the reader have the accessibility connection (another program
    /// holds it, or this Android does not allow it).
    Refused(String),
    Other(anyhow::Error),
}

impl Client {
    /// Spawn `cmd` (the program, however it is reached) and wait for it to say it is connected.
    async fn start(
        mut cmd: Command,
        start_timeout: Duration,
        read_timeout: Duration,
    ) -> Result<Client> {
        Self::start_typed(&mut cmd, start_timeout, read_timeout)
            .await
            .map_err(|e| match e {
                StartError::Refused(m) => anyhow!("the phone refused the screen reader: {m}"),
                StartError::Other(e) => e,
            })
    }

    async fn start_typed(
        cmd: &mut Command,
        start_timeout: Duration,
        read_timeout: Duration,
    ) -> std::result::Result<Client, StartError> {
        cmd.stdin(Stdio::piped())
            .stdout(Stdio::piped())
            .stderr(Stdio::null())
            .kill_on_drop(true);
        let mut child = cmd
            .spawn()
            .map_err(|e| StartError::Other(anyhow!(e).context("start the screen reader")))?;
        let stdin = child
            .stdin
            .take()
            .ok_or_else(|| StartError::Other(anyhow!("no stdin")))?;
        let stdout = child
            .stdout
            .take()
            .ok_or_else(|| StartError::Other(anyhow!("no stdout")))?;
        let mut client = Client {
            child,
            stdin,
            stdout: BufReader::new(stdout),
            read_timeout,
        };
        let hello = tokio::time::timeout(start_timeout, client.line()).await;
        match hello {
            Err(_) => {
                client.kill().await;
                Err(StartError::Other(anyhow!(
                    "the screen reader did not start in {} s",
                    start_timeout.as_secs()
                )))
            }
            Ok(Err(e)) => {
                client.kill().await;
                Err(StartError::Other(
                    e.context("the screen reader did not start"),
                ))
            }
            Ok(Ok(l)) => {
                if let Some(v) = l.strip_prefix("READY ") {
                    if v.trim().parse::<u32>().ok() != Some(VERSION) {
                        client.kill().await;
                        return Err(StartError::Other(anyhow!(
                            "the screen reader on the phone speaks version {}, this is {VERSION}",
                            v.trim()
                        )));
                    }
                    Ok(client)
                } else if let Some(m) = l.strip_prefix("ERR connect:") {
                    client.kill().await;
                    Err(StartError::Refused(m.trim().to_string()))
                } else {
                    client.kill().await;
                    Err(StartError::Other(anyhow!("the screen reader said: {l}")))
                }
            }
        }
    }

    /// The next line that is the program's (starts with `LRD `), without that prefix. Anything else on stdout is noise.
    async fn line(&mut self) -> Result<String> {
        for _ in 0..MAX_NOISE {
            let mut l = String::new();
            let n = self
                .stdout
                .read_line(&mut l)
                .await
                .context("read from the screen reader")?;
            if n == 0 {
                bail!("the screen reader ended");
            }
            if let Some(rest) = l.strip_prefix("LRD ") {
                return Ok(rest.trim_end().to_string());
            }
        }
        bail!("the screen reader printed {MAX_NOISE} lines that are not its own")
    }

    /// One read.
    async fn dump(&mut self, mode: DumpMode) -> Result<String> {
        let t = self.read_timeout;
        tokio::time::timeout(t, self.dump_inner(mode))
            .await
            .map_err(|_| anyhow!("the screen reader did not answer in {} s", t.as_secs()))?
    }

    async fn request_dump(&mut self, mode: DumpMode) -> Result<String> {
        self.stdin
            .write_all(match mode {
                DumpMode::Compressed => b"dump\n",
                DumpMode::Full => b"dump-full\n",
            })
            .await
            .context("ask the screen reader")?;
        self.stdin.flush().await.context("ask the screen reader")?;
        self.line().await
    }

    async fn dump_inner(&mut self, mode: DumpMode) -> Result<String> {
        let mut head = self.request_dump(mode).await?;
        // UiAutomation 已连接但活动窗口可能还未挂载。复用当前连接只重读一次；
        // 重新启动 reader 可能每次都读到同一个空首帧。仍受外层 read_timeout 限制。
        if head == "ERR dump: no active window" {
            tokio::time::sleep(Duration::from_millis(400)).await;
            if let Ok(reply) =
                tokio::time::timeout(Duration::from_secs(2), self.request_dump(mode)).await
            {
                head = reply?;
            }
        }
        if let Some(m) = head.strip_prefix("ERR ") {
            bail!("the screen reader: {m}");
        }
        let n: usize = head
            .strip_prefix("OK ")
            .and_then(|n| n.trim().parse().ok())
            .ok_or_else(|| anyhow!("the screen reader said: {head}"))?;
        if n > MAX_XML {
            bail!("the screen reader sent {n} bytes");
        }
        let mut body = vec![0u8; n];
        self.stdout
            .read_exact(&mut body)
            .await
            .context("read the screen")?;
        let mut nl = [0u8; 1];
        self.stdout
            .read_exact(&mut nl)
            .await
            .context("read the screen")?;
        String::from_utf8(body)
            .map_err(|_| anyhow!("the screen reader sent text that is not UTF-8"))
    }

    /// Ask it to stop, give it a moment, then make sure.
    async fn stop(mut self) {
        let _ = self.stdin.write_all(b"quit\n").await;
        let _ = self.stdin.flush().await;
        if tokio::time::timeout(Duration::from_millis(1500), self.child.wait())
            .await
            .is_err()
        {
            self.kill().await;
        }
    }

    async fn kill(&mut self) {
        let _ = self.child.kill().await;
    }
}

/// What one phone has: at most one running program, when it was last used, and whether it is worth trying.
struct Slot {
    access: Arc<tokio::sync::RwLock<()>>,
    state: tokio::sync::Mutex<State>,
    idle: Duration,
    /// Why starting is not tried again for now: until when.
    avoid: Mutex<Option<(Instant, String)>>,
    refused_for: Duration,
    failed_for: Duration,
    generation: AtomicU64,
}

#[derive(Default)]
struct State {
    live: Option<Live>,
}

struct Live {
    client: Client,
    last_used: Instant,
    generation: u64,
}

impl Slot {
    fn new(idle: Duration) -> Arc<Slot> {
        Arc::new(Slot {
            access: Default::default(),
            state: Default::default(),
            idle,
            avoid: Mutex::new(None),
            refused_for: REFUSED_FOR,
            failed_for: FAILED_FOR,
            generation: AtomicU64::new(0),
        })
    }

    /// One read, starting the program with `start` when none is running. Whatever goes wrong, the program is gone
    /// before this returns `Err`.
    async fn dump<F, Fut>(self: &Arc<Self>, mode: DumpMode, start: F) -> Result<String>
    where
        F: FnOnce() -> Fut,
        Fut: Future<Output = Result<Client>>,
    {
        let mut st = self.state.lock().await;
        if st.live.is_none() {
            if let Some((until, why)) = self.avoid.lock().unwrap().clone()
                && Instant::now() < until
            {
                bail!("{why} (not tried again yet)");
            }
            match start().await {
                Ok(client) => {
                    *self.avoid.lock().unwrap() = None;
                    let generation = self.generation.fetch_add(1, Ordering::Relaxed) + 1;
                    st.live = Some(Live {
                        client,
                        last_used: Instant::now(),
                        generation,
                    });
                    self.reap(generation);
                }
                Err(e) => {
                    // A phone that said no stays left alone for long; a start that broke some other way, briefly.
                    let long = format!("{e:#}").starts_with("the phone refused");
                    let for_ = if long {
                        self.refused_for
                    } else {
                        self.failed_for
                    };
                    *self.avoid.lock().unwrap() = Some((Instant::now() + for_, format!("{e:#}")));
                    return Err(e);
                }
            }
        }
        // A timeout or takeover can drop this future mid-frame. Never let a later read
        // consume the abandoned response. Client::start sets kill_on_drop on the pipe.
        let mut live = st.live.take().expect("just started");
        match live.client.dump(mode).await {
            Ok(xml) => {
                live.last_used = Instant::now();
                st.live = Some(live);
                Ok(xml)
            }
            Err(e) => {
                live.client.stop().await;
                Err(e)
            }
        }
    }

    async fn shutdown(&self) {
        if let Some(l) = self.state.lock().await.live.take() {
            l.client.stop().await;
        }
    }

    #[cfg(test)]
    async fn running(&self) -> bool {
        self.state.lock().await.live.is_some()
    }

    /// Stop the program of this generation once it has been left alone for `idle`.
    fn reap(self: &Arc<Self>, generation: u64) {
        let slot = self.clone();
        tokio::spawn(async move {
            loop {
                tokio::time::sleep((slot.idle / 3).max(Duration::from_millis(20))).await;
                let mut st = slot.state.lock().await;
                match st.live.as_ref() {
                    Some(l) if l.generation == generation => {
                        if l.last_used.elapsed() >= slot.idle {
                            if let Some(l) = st.live.take() {
                                l.client.stop().await;
                            }
                            return;
                        }
                    }
                    _ => return,
                }
            }
        });
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::sync::atomic::AtomicUsize;

    #[tokio::test]
    async fn release_is_per_device_and_needs_a_real_process_list() {
        assert!(!instrumentation_gone(""));
        assert!(!instrumentation_gone("permission denied"));
        assert!(!instrumentation_gone(
            "NAME\ninit\nio.appium.uiautomator2.server.test"
        ));
        assert!(instrumentation_gone("NAME\ninit\ncom.example"));
        let s = slot("release-probe");
        *s.avoid.lock().unwrap() = Some((Instant::now() + REFUSED_FOR, "busy".into()));
        let _guard = exclusive("release-probe").await;
        assert!(s.avoid.lock().unwrap().is_none());
    }

    #[tokio::test]
    async fn sma_exclusive_drains_reads_and_blocks_only_one_serial() {
        let reading = read_permit("sma-a").unwrap();
        let lease = tokio::spawn(exclusive("sma-a"));
        tokio::task::yield_now().await;
        assert!(!lease.is_finished());
        drop(reading);
        let lease = lease.await.unwrap();
        assert!(read_permit("sma-a").is_err());
        assert!(dump("sma-a").await.unwrap_err().to_string().contains("SMA"));
        assert!(read_permit("sma-b").is_ok());
        drop(lease);
        assert!(read_permit("sma-a").is_ok());
    }

    /// A stand-in for the program on the phone: the same protocol, written in sh. `extra` runs after READY.
    #[cfg(unix)]
    fn fake(script_body: &str) -> Command {
        let mut c = Command::new("sh");
        c.arg("-c").arg(script_body);
        c
    }

    #[cfg(unix)]
    const GOOD: &str = r#"echo "a warning that is not ours"; echo "LRD READY 1"; n=0
while read l; do case "$l" in
  dump) n=$((n+1)); printf 'LRD OK 10\n<h n="%s"/>\n' "$n" ;;
  dump-full) printf 'LRD OK 7\n<full/>\n' ;;
  ping) echo "LRD OK 0" ;;
  quit) exit 0 ;;
esac; done"#;

    #[cfg(unix)]
    async fn good() -> Result<Client> {
        Client::start(fake(GOOD), Duration::from_secs(5), Duration::from_secs(5)).await
    }

    #[cfg(unix)]
    #[tokio::test]
    async fn cancelled_reader_never_reuses_the_interrupted_response() {
        let slot = Slot::new(Duration::from_secs(5));
        let slow = Client::start(
            fake("echo 'LRD READY 1'; read request; read more"),
            Duration::from_secs(5),
            Duration::from_secs(5),
        )
        .await
        .unwrap();
        let read = slot.dump(DumpMode::Compressed, || async { Ok(slow) });
        assert!(
            tokio::time::timeout(Duration::from_millis(100), read)
                .await
                .is_err()
        );
        assert!(!slot.running().await);
        assert_eq!(slot.dump(DumpMode::Full, good).await.unwrap(), "<full/>");
        slot.shutdown().await;
    }

    #[cfg(unix)]
    #[tokio::test]
    async fn reads_what_the_program_answers_and_skips_lines_that_are_not_its_own() {
        let mut c = good().await.unwrap();
        assert_eq!(c.dump(DumpMode::Compressed).await.unwrap(), "<h n=\"1\"/>");
        assert_eq!(c.dump(DumpMode::Full).await.unwrap(), "<full/>");
        assert_eq!(
            c.dump(DumpMode::Compressed).await.unwrap(),
            "<h n=\"2\"/>",
            "the same program answers again"
        );
        c.stop().await;
    }

    #[cfg(unix)]
    #[tokio::test]
    async fn a_big_answer_comes_through_whole_and_text_that_holds_newlines_is_not_cut() {
        // 300 KB with line breaks and multi-byte characters inside the counted bytes.
        let script = r#"echo "LRD READY 1"; read l; head -c 150000 /dev/zero | tr '\0' 'a' > /tmp/loop-reader-test-body.txt
printf '\n界面\n' >> /tmp/loop-reader-test-body.txt; head -c 150000 /dev/zero | tr '\0' 'b' >> /tmp/loop-reader-test-body.txt
n=$(wc -c < /tmp/loop-reader-test-body.txt); printf "LRD OK %s\n" "$n"; cat /tmp/loop-reader-test-body.txt; printf '\n'; read q"#;
        let mut c = Client::start(
            fake(script),
            Duration::from_secs(5),
            Duration::from_secs(10),
        )
        .await
        .unwrap();
        let xml = c.dump(DumpMode::Compressed).await.unwrap();
        let _ = std::fs::remove_file("/tmp/loop-reader-test-body.txt");
        assert_eq!(xml.len(), 300_000 + "\n界面\n".len(), "{}", xml.len());
        assert!(xml.contains("\n界面\n") && xml.starts_with("aaa") && xml.ends_with("bbb"));
    }

    #[cfg(unix)]
    #[tokio::test]
    async fn an_empty_first_window_is_retried_once_on_the_same_connection() {
        let script = r#"echo 'LRD READY 1'; read l; echo 'LRD ERR dump: no active window';
            read l; test "$l" = dump || exit 2; printf 'LRD OK 4\n<h/>\n';
            read l; echo 'LRD ERR dump: no active window'; read l; echo 'LRD ERR dump: no active window';
            read l; printf 'LRD OK 4\n<h/>\n'"#;
        let mut client =
            Client::start(fake(script), Duration::from_secs(5), Duration::from_secs(5))
                .await
                .unwrap();
        assert_eq!(client.dump(DumpMode::Compressed).await.unwrap(), "<h/>");
        assert!(
            client
                .dump(DumpMode::Compressed)
                .await
                .unwrap_err()
                .to_string()
                .contains("no active window")
        );
    }

    #[cfg(unix)]
    #[tokio::test]
    async fn an_error_from_the_program_is_an_error_here_with_its_words() {
        let script =
            r#"echo "LRD READY 1"; while read l; do echo "LRD ERR dump: no active window"; done"#;
        let mut c = Client::start(fake(script), Duration::from_secs(5), Duration::from_secs(5))
            .await
            .unwrap();
        let e = c.dump(DumpMode::Compressed).await.unwrap_err().to_string();
        assert!(e.contains("no active window"), "{e}");
    }

    #[cfg(unix)]
    #[tokio::test]
    async fn a_program_that_dies_or_goes_silent_is_an_error_and_never_a_hang() {
        let dies = r#"echo "LRD READY 1"; read l; exit 3"#;
        let mut c = Client::start(fake(dies), Duration::from_secs(5), Duration::from_secs(5))
            .await
            .unwrap();
        assert!(
            c.dump(DumpMode::Compressed)
                .await
                .unwrap_err()
                .to_string()
                .contains("ended")
        );
        let silent = r#"echo "LRD READY 1"; read l; sleep 30"#;
        let mut c = Client::start(
            fake(silent),
            Duration::from_secs(5),
            Duration::from_millis(300),
        )
        .await
        .unwrap();
        let t = Instant::now();
        assert!(
            c.dump(DumpMode::Compressed)
                .await
                .unwrap_err()
                .to_string()
                .contains("did not answer")
        );
        assert!(t.elapsed() < Duration::from_secs(3));
    }

    #[cfg(unix)]
    #[tokio::test]
    async fn a_phone_that_says_no_is_told_apart_from_a_program_that_never_started() {
        let refuses = r#"echo "LRD ERR connect: IllegalStateException: UiAutomationService already registered!"; exit 2"#;
        let e = Client::start(
            fake(refuses),
            Duration::from_secs(5),
            Duration::from_secs(5),
        )
        .await
        .err()
        .unwrap()
        .to_string();
        assert!(
            e.starts_with("the phone refused") && e.contains("already registered"),
            "{e}"
        );
        let never = r#"sleep 30"#;
        let t = Instant::now();
        let e = Client::start(
            fake(never),
            Duration::from_millis(300),
            Duration::from_secs(5),
        )
        .await
        .err()
        .unwrap()
        .to_string();
        assert!(
            e.contains("did not start") && t.elapsed() < Duration::from_secs(3),
            "{e}"
        );
        let old = r#"echo "LRD READY 7"; sleep 30"#;
        let e = Client::start(fake(old), Duration::from_secs(5), Duration::from_secs(5))
            .await
            .err()
            .unwrap()
            .to_string();
        assert!(e.contains("version 7"), "{e}");
        let missing = Command::new("/definitely/not/a/program");
        assert!(
            Client::start(missing, Duration::from_secs(1), Duration::from_secs(1))
                .await
                .is_err()
        );
    }

    #[cfg(unix)]
    #[tokio::test]
    async fn a_failed_read_leaves_no_program_running_so_the_fallback_can_have_the_phone() {
        let slot = Slot::new(Duration::from_secs(60));
        let starts = Arc::new(AtomicUsize::new(0));
        let flaky = r#"echo "LRD READY 1"; read l; echo "LRD ERR dump: no active window"; while read l; do :; done"#;
        let s = starts.clone();
        let e = slot
            .dump(DumpMode::Compressed, || async move {
                s.fetch_add(1, Ordering::Relaxed);
                Client::start(fake(flaky), Duration::from_secs(5), Duration::from_secs(5)).await
            })
            .await
            .unwrap_err();
        assert!(e.to_string().contains("no active window"));
        assert!(
            !slot.running().await,
            "the program is stopped before the caller is told"
        );
        // The next read starts a fresh one.
        let s = starts.clone();
        assert_eq!(
            slot.dump(DumpMode::Compressed, || async move {
                s.fetch_add(1, Ordering::Relaxed);
                good().await
            })
            .await
            .unwrap(),
            "<h n=\"1\"/>"
        );
        assert_eq!(starts.load(Ordering::Relaxed), 2);
        // And a running one is reused, not started again.
        let s = starts.clone();
        assert_eq!(
            slot.dump(DumpMode::Compressed, || async move {
                s.fetch_add(1, Ordering::Relaxed);
                good().await
            })
            .await
            .unwrap(),
            "<h n=\"2\"/>"
        );
        assert_eq!(starts.load(Ordering::Relaxed), 2);
        slot.shutdown().await;
        assert!(!slot.running().await);
    }

    #[cfg(unix)]
    #[tokio::test]
    async fn a_phone_that_refuses_is_left_alone_a_while_and_one_that_just_failed_for_less() {
        let slot = Arc::new(Slot {
            access: Default::default(),
            state: Default::default(),
            idle: Duration::from_secs(60),
            avoid: Mutex::new(None),
            refused_for: Duration::from_millis(400),
            failed_for: Duration::from_millis(100),
            generation: AtomicU64::new(0),
        });
        let starts = Arc::new(AtomicUsize::new(0));
        let refuses = r#"echo "LRD ERR connect: already registered"; exit 2"#;
        for _ in 0..3 {
            let s = starts.clone();
            let e = slot
                .dump(DumpMode::Compressed, || async move {
                    s.fetch_add(1, Ordering::Relaxed);
                    Client::start(
                        fake(refuses),
                        Duration::from_secs(5),
                        Duration::from_secs(5),
                    )
                    .await
                })
                .await
                .unwrap_err();
            assert!(e.to_string().contains("refused"), "{e}");
        }
        assert_eq!(
            starts.load(Ordering::Relaxed),
            1,
            "asked once; the other two did not even start it"
        );
        tokio::time::sleep(Duration::from_millis(450)).await;
        let s = starts.clone();
        let _ = slot
            .dump(DumpMode::Compressed, || async move {
                s.fetch_add(1, Ordering::Relaxed);
                Client::start(
                    fake(refuses),
                    Duration::from_secs(5),
                    Duration::from_secs(5),
                )
                .await
            })
            .await;
        assert_eq!(
            starts.load(Ordering::Relaxed),
            2,
            "after the wait it is tried again"
        );
        // A phone that came round: the wait ends with the first good start.
        tokio::time::sleep(Duration::from_millis(450)).await;
        let s = starts.clone();
        assert!(
            slot.dump(DumpMode::Compressed, || async move {
                s.fetch_add(1, Ordering::Relaxed);
                good().await
            })
            .await
            .is_ok()
        );
        slot.shutdown().await;
    }

    #[cfg(unix)]
    #[tokio::test]
    async fn a_program_left_alone_is_stopped_and_one_in_use_is_not() {
        let slot = Slot::new(Duration::from_millis(300));
        slot.dump(DumpMode::Compressed, good).await.unwrap();
        // Used again before the time is up: still there.
        tokio::time::sleep(Duration::from_millis(200)).await;
        slot.dump(DumpMode::Compressed, good).await.unwrap();
        tokio::time::sleep(Duration::from_millis(200)).await;
        assert!(slot.running().await, "used 200 ms ago");
        // Left alone: gone.
        tokio::time::sleep(Duration::from_millis(700)).await;
        assert!(!slot.running().await, "left alone for 700 ms");
    }

    #[test]
    fn the_jar_in_the_app_is_a_real_one_and_its_place_on_the_phone_names_it() {
        assert!(JAR.starts_with(b"PK"), "a zip");
        assert!(JAR.len() > 1000 && JAR.len() < 100_000);
        assert!(
            device_path().starts_with("/data/local/tmp/loop-reader-")
                && device_path().ends_with(".jar")
        );
        // A different jar is a different place.
        assert_ne!(fnv(JAR), fnv(b"another build"));
    }
}
