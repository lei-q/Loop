//! Orchestrator (TECH_DESIGN §3.6): turns jobs into runs and runs them, one phone at a time.
//!
//! - **One queue per phone.** A phone runs one skill at a time (a second UI dump would kill the
//!   first). Runs wait in the `run` table with status `queued`; the lowest `priority` number goes
//!   first, then the earliest `planned_at`.
//! - **Priorities** (lower runs first): 需要你 0 > 发布 10 > 回评论 20 > 读数据 30 > 养号 40.
//! - **Preemption at safe points.** When a more urgent run is due on a busy phone, the running
//!   skill is asked to yield at its next safe point; it is re-queued with its checkpoint.
//! - **Quiet hours** per phone (local time); due runs wait until the window ends.
//! - **App switch gap**: 2–5 min (random) between runs of different accounts on one phone.
//! - **Takeover**: the user holding a phone pauses its queue; the interrupted run is re-queued.
//! - **Failures**: a failed run is retried up to 2 more times (1 min, 5 min later). After 3 failed
//!   runs in a row an account is paused and a「需要你」is created.
//! - **Crash recovery**: runs left `running` by a previous process are re-queued on start.

pub mod context;
mod mcp;
pub use mcp::{McpCall, McpExecutor, McpRun, ResolveCall};

use crate::Store;
use crate::agent::Agent;
use crate::gateway::{Gateway, Takeover};
use crate::phone::Phone;
use crate::policy::Trust;
use crate::runlog::{RunLog, new_id, now_ms};
use crate::runtime::{Outcome, RunOptions, Runtime, extra_human_only};
use crate::schedule::{Schedule, parse_hhmm, quiet_until, tz_offset_min};
use crate::skill::Skill;
use anyhow::{Context, Result};
use rusqlite::{OptionalExtension, params};
use serde_json::{Value, json};
use std::collections::HashMap;
use std::path::PathBuf;
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::{Arc, Mutex};
use std::time::Duration;

pub const PRIO_HUMAN: i64 = 0;
pub const PRIO_PUBLISH: i64 = 10;
pub const PRIO_REPLY: i64 = 20;
pub const PRIO_READ: i64 = 30;
pub const PRIO_WARMUP: i64 = 40;

pub const MAX_ATTEMPTS: i64 = 3;
/// How often to read notifications (dumpsys is cheap and does not touch the UI).
pub const NOTICE_POLL_MS: i64 = 60_000;

/// Notification that means someone commented on / replied to / mentioned the account.
pub fn is_comment_notice(title: &str, text: &str) -> bool {
    let t = format!("{title} {text}");
    [
        "评论",
        "回复",
        "@了你",
        "提到了你",
        "comment",
        "replied",
        "mentioned",
    ]
    .iter()
    .any(|w| t.contains(w))
}

/// A new inbound social notification is a user-visible follow-up even when no
/// automatic reply job is enabled. Keep this platform-neutral so the reminder
/// works for every app that exposes a notification through the phone bridge.
pub fn is_inbound_notice(title: &str, text: &str) -> bool {
    let t = format!("{title} {text}").to_lowercase();
    is_comment_notice(title, text)
        || [
            "私信",
            "新消息",
            "发来消息",
            "message",
            "direct message",
            "dm",
        ]
        .iter()
        .any(|w| t.contains(w))
}
pub const FAILS_TO_PAUSE: i64 = 3;

/// A failed automation is not evidence against the account. Only explicit
/// account-state diagnostics count, including when reading pre-upgrade history.
fn account_failure(reason: &str) -> bool {
    let detail = reason
        .rsplit_once([':', '：'])
        .map_or(reason, |(_, s)| s)
        .trim();
    [
        "账号异常",
        "账号已被封禁",
        "账号被封禁",
        "账号已封禁",
        "账号已冻结",
        "登录状态失效",
        "登录已失效",
        "账号需要验证",
        "账号已被限制",
        "账号受限",
    ]
    .iter()
    .any(|state| {
        detail.strip_prefix(state).is_some_and(|tail| {
            tail.is_empty() || tail.starts_with(['。', '，', ',', '！', ' ', '（'])
        })
    })
}

const RETRY_DELAYS_MS: [i64; 2] = [60_000, 300_000];

/// Builds a phone handle from a phone row's endpoint (`adb:<serial>`, `usb:…`, `tcp:…`).
pub type PhoneFactory = Arc<dyn Fn(&str) -> Box<dyn Phone> + Send + Sync>;

#[derive(Clone)]
pub struct Config {
    pub skills_dir: PathBuf,
    pub runs_dir: Option<PathBuf>,
    pub tick: Duration,
    /// Random gap between runs of different accounts on one phone (ms range).
    pub switch_gap_ms: (i64, i64),
    pub screenshots: bool,
}

impl Default for Config {
    fn default() -> Self {
        Config {
            skills_dir: PathBuf::from("skills"),
            runs_dir: None,
            tick: Duration::from_secs(2),
            switch_gap_ms: (120_000, 300_000),
            screenshots: false,
        }
    }
}

struct Busy {
    cancel: bool,
    run_id: String,
    priority: i64,
    yield_flag: Arc<AtomicBool>,
}

#[derive(Debug, Clone)]
struct PhoneRow {
    id: String,
    endpoint: String,
    tz: i32,
    quiet: (u32, u32),
}

#[derive(Debug, Clone)]
struct QueuedRun {
    id: String,
    phone_id: String,
    account_id: Option<String>,
    skill_id: String,
    priority: i64,
    checkpoint: Option<Value>,
    mcp_call: Option<String>,
    trust: Trust,
    chat_task: bool,
    params: Value,
    manual: bool,
    /// The 对话 topic that asked for this run: told how it went.
    thread_id: Option<String>,
}

pub use loop_scheduler::Event;

pub struct Orchestrator<A: Agent + 'static> {
    store: Arc<Store>,
    agent: Arc<A>,
    phones: PhoneFactory,
    cfg: Config,
    wake_executor: tokio::sync::Notify,
    busy: Mutex<HashMap<String, Busy>>,
    providers: Mutex<std::collections::BTreeMap<String, mcp::Provider>>,
    takeovers: Mutex<HashMap<String, Takeover>>,
    /// Phones something else is using (交代的一件事): no runs start on them.
    // None is an exclusive foreground reservation. Idle work can be asked to yield.
    reserved: Mutex<HashMap<String, Option<Takeover>>>,
    /// Earliest time each phone may start its next run (switch gap).
    gap_until: Mutex<HashMap<String, (i64, Option<String>)>>,
    events: Mutex<Vec<Event>>,
    skills: Mutex<HashMap<String, Arc<Skill>>>,
}

impl<A: Agent + 'static> Orchestrator<A> {
    pub fn new(store: Arc<Store>, agent: Arc<A>, phones: PhoneFactory, cfg: Config) -> Arc<Self> {
        Arc::new(Orchestrator {
            store,
            agent,
            phones,
            cfg,
            wake_executor: tokio::sync::Notify::new(),
            busy: Mutex::default(),
            providers: Default::default(),
            takeovers: Mutex::default(),
            reserved: Mutex::default(),
            gap_until: Mutex::default(),
            events: Mutex::default(),
            skills: Mutex::default(),
        })
    }

    pub fn takeover(&self, phone_id: &str) -> Takeover {
        self.takeovers
            .lock()
            .unwrap()
            .entry(phone_id.to_string())
            .or_default()
            .clone()
    }

    /// Explicit hand-back acknowledges the human checks on this phone.
    pub fn hand_back(&self, phone_id: &str) -> Result<()> {
        self.takeover(phone_id).release();
        self.store.resolve_human_asks(phone_id)?;
        // The WebView callback can run outside Tokio. Wake the single executor
        // after requeueing so it sees the work even if it was between passes.
        self.wake_executor.notify_one();
        Ok(())
    }

    /// Keep runs off a phone while something else uses it (an errand). False if it is already
    /// reserved. Call [`Self::make_room`] next, then [`Self::unreserve`] when done.
    pub fn reserve(&self, phone_id: &str) -> bool {
        let mut reserved = self.reserved.lock().unwrap();
        if reserved.contains_key(phone_id) {
            return false;
        }
        reserved.insert(phone_id.to_owned(), None);
        true
    }

    pub fn unreserve(&self, phone_id: &str) {
        if self.reserved.lock().unwrap().remove(phone_id).is_some() {
            self.emit("released", None, phone_id, "phone free for runs again");
        }
    }

    pub fn is_reserved(&self, phone_id: &str) -> bool {
        self.reserved.lock().unwrap().contains_key(phone_id)
    }

    /// Reserve without preempting a queued or active task. The owner releases only after stopping.
    pub fn reserve_idle(&self, phone_id: &str) -> Option<Takeover> {
        if self.takeover(phone_id).is_held() || self.next_queued(phone_id, now_ms()).ok()?.is_some()
        {
            return None;
        }
        let busy = self.busy.lock().unwrap();
        let mut reserved = self.reserved.lock().unwrap();
        if busy.contains_key(phone_id) || reserved.contains_key(phone_id) {
            return None;
        }
        let stop = Takeover::default();
        reserved.insert(phone_id.to_owned(), Some(stop.clone()));
        Some(stop)
    }

    pub fn interrupt_idle(&self, phone_id: &str) -> bool {
        if let Some(Some(stop)) = self.reserved.lock().unwrap().get(phone_id) {
            stop.take();
            return true;
        }
        false
    }

    pub fn stop_idle_checks(&self) {
        for stop in self.reserved.lock().unwrap().values().flatten() {
            stop.take();
        }
    }

    /// Ask the run going on a phone (if any) to stop at its next safe point, and wait until the
    /// phone is free. False when it is still busy after `timeout`.
    pub async fn make_room(&self, phone_id: &str, timeout: Duration) -> bool {
        let deadline = std::time::Instant::now() + timeout;
        loop {
            match self.busy.lock().unwrap().get(phone_id) {
                None => return true,
                Some(b) => {
                    if !b.yield_flag.swap(true, Ordering::SeqCst) {
                        self.emit("preempt", Some(&b.run_id), phone_id, "for a task from 对话");
                    }
                }
            }
            if std::time::Instant::now() >= deadline {
                return false;
            }
            tokio::time::sleep(Duration::from_millis(200)).await;
        }
    }

    /// A handle to a phone by id (how runs reach it).
    pub fn phone_handle(&self, phone_id: &str) -> Result<Box<dyn Phone>> {
        let p = self
            .phones()?
            .into_iter()
            .find(|p| p.id == phone_id)
            .with_context(|| format!("没有这部手机（{phone_id}）"))?;
        Ok(self.bound_phone(&p.id, &p.endpoint))
    }

    fn bound_phone(&self, id: &str, endpoint: &str) -> Box<dyn Phone> {
        Box::new(crate::phone::BoundPhone {
            store: self.store.clone(),
            id: id.into(),
            endpoint: endpoint.into(),
            inner: (self.phones)(endpoint),
        })
    }

    /// The model process, for work outside skills (errands).
    pub fn agent(&self) -> &Arc<A> {
        &self.agent
    }

    /// Events since last call (for logs / UI).
    pub fn drain_events(&self) -> Vec<Event> {
        std::mem::take(&mut *self.events.lock().unwrap())
    }

    /// Something outside the orchestrator changed a phone (e.g. a cloud phone's new adb port):
    /// the UI refreshes on any event.
    pub fn notify(&self, kind: &str, phone_id: &str, detail: impl Into<String>) {
        self.emit(kind, None, phone_id, detail);
    }

    fn emit(&self, kind: &str, run_id: Option<&str>, phone_id: &str, detail: impl Into<String>) {
        let e = Event {
            kind: kind.into(),
            run_id: run_id.map(String::from),
            phone_id: phone_id.into(),
            detail: detail.into(),
        };
        log::info!(
            "[{}] {} {} {}",
            e.phone_id,
            e.kind,
            e.run_id.as_deref().unwrap_or("-"),
            e.detail
        );
        self.events.lock().unwrap().push(e);
    }

    pub fn skill(&self, id: &str) -> Result<Arc<Skill>> {
        if let Some(s) = self.skills.lock().unwrap().get(id) {
            return Ok(s.clone());
        }
        let path = skill_path(&self.cfg.skills_dir, id);
        let skill = Arc::new(Skill::load(&path).with_context(|| format!("load skill {id}"))?);
        if skill.id != id {
            anyhow::bail!(
                "skill file {} declares id {} (expected {id})",
                path.display(),
                skill.id
            );
        }
        self.skills
            .lock()
            .unwrap()
            .insert(id.to_string(), skill.clone());
        Ok(skill)
    }

    /// Drop a cached skill so the next run reads its file again (a re-taught / edited skill).
    pub fn forget_skill(&self, id: &str) {
        self.skills.lock().unwrap().remove(id);
    }

    /// Re-queue runs that were running when the previous process died.
    pub fn recover(&self) -> Result<usize> {
        self.store.conn().execute(
            "UPDATE run SET status='failed', ended_at=?1, error='提交结果未知，请核对原会话或已发布作品。未自动重试'
             WHERE status IN ('running','queued','yielded') AND json_valid(checkpoint)
             AND json_extract(checkpoint,'$.inFlight') IS NOT NULL",
            [now_ms()],
        )?;
        self.store.conn().execute(
            "UPDATE run SET status='failed', ended_at=?1, error='插件任务已中断，结果待核实，未自动重试' WHERE status='running' AND (mcp_call IS NOT NULL AND mcp_call <> 'null' OR sma_script IS NOT NULL OR skill_id LIKE 'sma.%')",
            [now_ms()],
        )?;
        let n = self.store.conn().execute(
            "UPDATE run SET status='queued', planned_at=?1, error='recovered after restart' WHERE status='running' AND skill_id NOT IN ('errand','explore')",
            params![now_ms()],
        )?;
        if n > 0 {
            log::warn!("re-queued {n} run(s) left running by a previous process");
        }
        Ok(n)
    }

    /// Queue a run for a job now (manual trigger), ignoring its schedule.
    pub fn trigger(&self, job_id: &str) -> Result<String> {
        let (account_id, skill_id, priority, phone_id): (String, String, i64, String) = self.store.conn().query_row(
            "SELECT j.account_id, j.skill_id, j.priority, a.phone_id FROM job j JOIN account a ON a.id = j.account_id WHERE j.id=?1",
            params![job_id],
            |r| Ok((r.get(0)?, r.get(1)?, r.get(2)?, r.get(3)?)),
        )?;
        let id = self.enqueue(
            Some(job_id),
            &account_id,
            &phone_id,
            &skill_id,
            priority,
            now_ms(),
        )?;
        // Started by hand: run now, even in night rest (the user is clearly awake).
        self.store
            .conn()
            .execute("UPDATE run SET manual=1 WHERE id=?1", params![id])?;
        // A run of the same job already waiting (e.g. deferred to the morning) is replaced.
        self.store.conn().execute(
            "UPDATE run SET status='cancelled', ended_at=?3, error='replaced by a manual run' WHERE job_id=?1 AND id != ?2 AND status IN ('queued','yielded') AND checkpoint IS NULL",
            params![job_id, id, now_ms()],
        )?;
        Ok(id)
    }

    /// 排一次: one run of `skill_id` for an account at `at` (now or later), outside its schedule.
    /// Uses the account's job for that skill when there is one (its trust and params apply).
    /// A run due now counts as started by hand (it runs even in the phone's night rest).
    pub fn plan(&self, account_id: &str, skill_id: &str, at: i64) -> Result<String> {
        crate::social::check_skill(&self.store, account_id, skill_id)?;
        let (phone_id, removed): (String, Option<i64>) = self.store.conn().query_row(
            "SELECT phone_id, removed_at FROM account WHERE id=?1",
            params![account_id],
            |r| Ok((r.get(0)?, r.get(1)?)),
        )?;
        anyhow::ensure!(removed.is_none(), "这个账号已经移除了");
        if skill_id != crate::sma::BROWSE_JOB {
            self.skill(skill_id)
                .with_context(|| format!("没有这个流程：{skill_id}"))?;
        }
        let job: Option<(String, i64)> = self
            .store
            .conn()
            .query_row(
                "SELECT id, priority FROM job WHERE account_id=?1 AND skill_id=?2",
                params![account_id, skill_id],
                |r| Ok((r.get(0)?, r.get(1)?)),
            )
            .optional()?;
        let priority = job
            .as_ref()
            .map(|j| j.1)
            .unwrap_or_else(|| default_priority(skill_id));
        let now = now_ms();
        let id = self.enqueue(
            job.as_ref().map(|j| j.0.as_str()),
            account_id,
            &phone_id,
            skill_id,
            priority,
            at.max(now),
        )?;
        if at <= now + 60_000 {
            self.store
                .conn()
                .execute("UPDATE run SET manual=1 WHERE id=?1", params![id])?;
        }
        Ok(id)
    }

    fn enqueue(
        &self,
        job_id: Option<&str>,
        account_id: &str,
        phone_id: &str,
        skill_id: &str,
        priority: i64,
        at: i64,
    ) -> Result<String> {
        let version = if skill_id.starts_with("sma.") {
            1
        } else {
            self.skill(skill_id).map(|s| s.version).unwrap_or(0)
        };
        let id = new_id("run");
        self.store.conn().execute(
            "INSERT INTO run(id, job_id, account_id, phone_id, skill_id, skill_version, priority, status, planned_at)
             VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7, 'queued', ?8)",
            params![id, job_id, account_id, phone_id, skill_id, version, priority, at],
        )?;
        self.emit("queued", Some(&id), phone_id, skill_id);
        Ok(id)
    }

    /// Jobs whose `next_at` has passed get a queued run (unless one is already pending), and
    /// their `next_at` moves forward. Jobs without `next_at` are initialised from the schedule.
    pub fn schedule_due(&self, now: i64) -> Result<()> {
        for event in schedule_due(&self.store, &self.cfg.skills_dir, now)? {
            self.emit(
                &event.kind,
                event.run_id.as_deref(),
                &event.phone_id,
                event.detail,
            );
        }
        Ok(())
    }

    fn phones(&self) -> Result<Vec<PhoneRow>> {
        let c = self.store.conn();
        let mut stmt = c.prepare("SELECT id, endpoint, timezone, quiet_from, quiet_to FROM phone WHERE removed_at IS NULL AND NOT EXISTS(SELECT 1 FROM phone_link WHERE phone_id=phone.id AND (state<>'online' OR mode='paused'))")?;
        let rows = stmt
            .query_map([], |r| {
                Ok((
                    r.get::<_, String>(0)?,
                    r.get::<_, String>(1)?,
                    r.get::<_, String>(2)?,
                    r.get::<_, String>(3)?,
                    r.get::<_, String>(4)?,
                ))
            })?
            .collect::<Result<Vec<_>, _>>()?;
        Ok(rows
            .into_iter()
            .map(|(id, endpoint, tz, qf, qt)| PhoneRow {
                id,
                endpoint,
                tz: tz_offset_min(&tz),
                quiet: (parse_hhmm(&qf).unwrap_or(0), parse_hhmm(&qt).unwrap_or(0)),
            })
            .collect())
    }

    fn next_queued(&self, phone_id: &str, now: i64) -> Result<Option<QueuedRun>> {
        let row = self
            .store
            .conn()
            .query_row(
                "SELECT r.id, r.account_id, r.skill_id, r.priority, r.checkpoint, coalesce(j.trust, 'confirm'), coalesce(j.params, '{}'), r.manual, r.params, r.thread_id, coalesce(r.mcp_call, CASE WHEN r.params IS NULL THEN j.mcp_call END),
                    (r.job_id IS NULL AND r.thread_id IS NOT NULL) OR (j.origin_thread IS NOT NULL AND j.trust='auto')
                 FROM run r LEFT JOIN job j ON j.id = r.job_id LEFT JOIN account a ON a.id = r.account_id
                 WHERE r.phone_id = ?1 AND r.status IN ('queued','yielded') AND coalesce(r.planned_at, 0) <= ?2
                   AND (a.status IS NULL OR a.status != 'paused') AND a.removed_at IS NULL AND r.held = 0
                 ORDER BY r.manual DESC, r.priority, r.planned_at LIMIT 1",
                params![phone_id, now],
                |r| {
                    Ok((
                        r.get::<_, String>(0)?,
                        r.get::<_, Option<String>>(1)?,
                        r.get::<_, String>(2)?,
                        r.get::<_, i64>(3)?,
                        r.get::<_, Option<String>>(4)?,
                        r.get::<_, String>(5)?,
                        r.get::<_, String>(6)?,
                        r.get::<_, i64>(7)? == 1,
                        r.get::<_, Option<String>>(8)?,
                        r.get::<_, Option<String>>(9)?,
                        r.get::<_, Option<String>>(10)?,
                        r.get::<_, bool>(11)?,
                    ))
                },
            )
            .optional()?;
        Ok(row.map(
            |(
                id,
                account_id,
                skill_id,
                priority,
                cp,
                trust,
                params,
                manual,
                own,
                thread_id,
                mcp_call,
                chat_task,
            )| {
                QueuedRun {
                    chat_task,
                    mcp_call,
                    manual,
                    thread_id,
                    id,
                    phone_id: phone_id.into(),
                    account_id,
                    skill_id,
                    priority,
                    checkpoint: cp.and_then(|c| serde_json::from_str(&c).ok()),
                    trust: serde_json::from_value(json!(trust)).unwrap_or_default(),
                    params: merge_params(
                        serde_json::from_str(&params).unwrap_or(json!({})),
                        own.and_then(|o| serde_json::from_str(&o).ok()),
                    ),
                }
            },
        ))
    }

    /// One scheduling pass: create due runs, preempt where needed, start idle phones.
    pub fn tick(self: &Arc<Self>, now: i64) -> Result<()> {
        self.schedule_due(now)?;
        self.execute_queued(now)
    }

    fn execute_queued(self: &Arc<Self>, now: i64) -> Result<()> {
        for phone in self.phones()? {
            if self.takeover(&phone.id).is_held() {
                continue;
            }
            let Some(next) = self.next_queued(&phone.id, now)? else {
                continue;
            };
            if self.is_reserved(&phone.id) {
                self.interrupt_idle(&phone.id);
                continue;
            }
            // Busy phone: ask the running skill to yield if something more urgent is due.
            if let Some(b) = self.busy.lock().unwrap().get(&phone.id) {
                if next.priority < b.priority && !b.yield_flag.swap(true, Ordering::SeqCst) {
                    self.emit(
                        "preempt",
                        Some(&b.run_id),
                        &phone.id,
                        format!("for {} (priority {})", next.skill_id, next.priority),
                    );
                }
                continue;
            }
            if let Some(until) = quiet_until(now, phone.tz, phone.quiet.0, phone.quiet.1)
                && next.priority > PRIO_HUMAN
                && !next.manual
            {
                self.defer_phone(&phone.id, until)?;
                continue;
            }
            if let Some((until, last_account)) =
                self.gap_until.lock().unwrap().get(&phone.id).cloned()
                && now < until
                && last_account.is_some()
                && last_account != next.account_id
            {
                continue;
            }
            if (next.skill_id.starts_with("xhs.") || next.skill_id.ends_with(".profile_sync"))
                && crate::chat::disabled_skill_ids().contains(&next.skill_id)
            {
                self.store.conn().execute(
                    "UPDATE run SET status='cancelled',ended_at=?2,error='技能已停用' WHERE id=?1 AND status IN ('queued','yielded')",
                    params![next.id,now],
                )?;
                if next.skill_id.ends_with(".profile_sync")
                    && let Some(account) = &next.account_id
                {
                    crate::profile::mark_failed(&self.store, account, "资料同步技能已停用")?;
                }
                continue;
            }
            if matches!(next.skill_id.as_str(), "xhs.read_stats" | "xhs.publish")
                && !crate::cycle::can_start(&self.store, &next.id, now)?
            {
                continue;
            }
            self.start(phone, next);
        }
        Ok(())
    }

    /// Push due runs of a phone to the end of its quiet window.
    fn defer_phone(&self, phone_id: &str, until: i64) -> Result<()> {
        let n = self.store.conn().execute(
            "UPDATE run SET planned_at=?2 WHERE phone_id=?1 AND status IN ('queued','yielded') AND coalesce(planned_at,0) < ?2 AND priority > ?3 AND manual = 0",
            params![phone_id, until, PRIO_HUMAN],
        )?;
        if n > 0 {
            self.emit(
                "quiet",
                None,
                phone_id,
                format!("{n} run(s) deferred to end of quiet hours"),
            );
        }
        Ok(())
    }

    /// Only one-off runs attached to a conversation, never the recurring jobs it created.
    pub fn chat_runs(&self, thread: &str) -> Result<Vec<String>> {
        let c = self.store.conn();
        let mut query = c.prepare("SELECT id FROM run WHERE thread_id=?1 AND status IN ('queued','yielded','waiting','running')")?;
        Ok(query
            .query_map([thread], |row| row.get(0))?
            .collect::<rusqlite::Result<_>>()?)
    }

    pub fn stop_chat_runs(&self, thread: &str) -> Result<()> {
        for id in self.chat_runs(thread)? {
            let mut busy = self.busy.lock().unwrap();
            if let Some(run) = busy.values_mut().find(|run| run.run_id == id) {
                run.cancel = true;
                run.yield_flag.store(true, Ordering::SeqCst);
            } else if let Err(err) = crate::tasks::cancel_run(&self.store, &id)
                && self.chat_runs(thread)?.contains(&id)
            {
                return Err(err);
            }
        }
        Ok(())
    }

    fn start(self: &Arc<Self>, phone: PhoneRow, run: QueuedRun) {
        let yield_flag = Arc::new(AtomicBool::new(false));
        let mut busy = self.busy.lock().unwrap();
        if self.is_reserved(&phone.id) || busy.contains_key(&phone.id) {
            self.interrupt_idle(&phone.id);
            return;
        }
        if run.thread_id.is_some()
            && !self
                .store
                .conn()
                .query_row(
                    "SELECT status IN ('queued','yielded') FROM run WHERE id=?1",
                    [&run.id],
                    |row| row.get::<_, bool>(0),
                )
                .unwrap_or(false)
        {
            return;
        }
        busy.insert(
            phone.id.clone(),
            Busy {
                cancel: false,
                run_id: run.id.clone(),
                priority: run.priority,
                yield_flag: yield_flag.clone(),
            },
        );
        let me = self.clone();
        tokio::spawn(async move {
            let phone_id = phone.id.clone();
            let account = run.account_id.clone();
            let matched = me.resolve_call(&run);
            let is_mcp = matched.is_some();
            let result = match matched {
                Some(job) => me.execute_mcp(&phone, &run, job, yield_flag).await,
                None => me.execute(&phone, &run, yield_flag).await,
            };
            if let Err(e) = &result {
                log::error!("run {} crashed: {e:#}", run.id);
                let _ = me.store.conn().execute(
                    "UPDATE run SET status='failed', error=?2, ended_at=?3 WHERE id=?1",
                    params![run.id, format!("{e:#}"), now_ms()],
                );
                if !is_mcp {
                    let _ = me.after_failure(&run, &format!("{e:#}"), true);
                }
            }
            let (lo, hi) = me.cfg.switch_gap_ms;
            let gap = lo + (rand::random::<f64>() * (hi - lo).max(0) as f64) as i64;
            me.gap_until
                .lock()
                .unwrap()
                .insert(phone_id.clone(), (now_ms() + gap, account));
            let mut busy = me.busy.lock().unwrap();
            if busy.remove(&phone_id).is_some_and(|b| b.cancel) {
                // A normal preemption resumes later. Explicit Stop must retire the checkpoint.
                if crate::tasks::cancel_run(&me.store, &run.id).is_ok() {
                    me.emit("cancelled", Some(&run.id), &phone_id, "用户停止了任务");
                }
            }
        });
    }

    async fn execute(
        &self,
        phone: &PhoneRow,
        run: &QueuedRun,
        yield_flag: Arc<AtomicBool>,
    ) -> Result<()> {
        let skill = self.skill(&run.skill_id)?;
        let device = self.bound_phone(&phone.id, &phone.endpoint);
        let gw = Gateway::new(
            device,
            self.takeover(&phone.id),
            skill.commit_buttons(),
            extra_human_only(&skill),
        );
        let log = RunLog::resume(&self.store, &run.id, self.cfg.runs_dir.as_deref())?;
        // The skill's declared params: the run's / job's values over the defaults. Anything
        // else in the job's params (older jobs keep settings there) is passed through as is.
        let mut vars = std::collections::BTreeMap::new();
        if let Value::Object(m) = &run.params {
            for (k, v) in m {
                vars.insert(k.clone(), v.clone());
            }
        }
        if !skill.params.is_empty() {
            let declared: serde_json::Map<String, Value> = vars
                .iter()
                .filter(|(k, _)| skill.params.iter().any(|p| &p.name == *k))
                .map(|(k, v)| (k.clone(), v.clone()))
                .collect();
            match skill.bind(&Value::Object(declared)) {
                Ok(bound) => vars.extend(bound),
                Err(e) => {
                    let reason = format!("{e:#}");
                    self.store.conn().execute(
                        "UPDATE run SET status='failed', error=?2, ended_at=?3 WHERE id=?1",
                        params![run.id, reason, now_ms()],
                    )?;
                    self.tell_thread(
                        run,
                        &skill,
                        &Outcome::Failed {
                            step: "params".into(),
                            reason,
                        },
                    );
                    return Ok(());
                }
            }
        }
        self.emit("start", Some(&run.id), &phone.id, &run.skill_id);
        let opts = RunOptions {
            phone_id: phone.id.clone(),
            trust: run.trust,
            chat_task: run.chat_task,
            vars,
            // Profile sync needs one real screen frame to crop the platform avatar. Other runs
            // keep the existing screenshot policy.
            screenshots: self.cfg.screenshots || run.skill_id.ends_with(".profile_sync"),
            yield_flag: Some(yield_flag),
            resume: run.checkpoint.clone(),
            ..Default::default()
        };
        let outcome = Runtime::new(&gw, self.agent.as_ref(), log, &skill, opts)
            .run()
            .await;
        // A skill of the user's that never ran through: rewrite it from the screen it failed on,
        // and run it again (it still holds the phone, so the screen is the one it failed on).
        if let Outcome::Failed { step, reason } = &outcome
            && !reason.contains("结果未知")
            && crate::repair::wanted(&self.store, &skill)
        {
            let screen = match gw.observe(loop_device::device::ObserveMode::Tree).await {
                Ok(o) => o
                    .tree
                    .map(|t| t.to_lines().chars().take(6000).collect::<String>())
                    .unwrap_or_else(|| "（界面结构读不到）".into()),
                Err(x) => format!("（看不到屏幕：{x}）"),
            };
            self.emit("repairing", Some(&run.id), &phone.id, &run.skill_id);
            match crate::repair::repair(
                &self.store,
                self.agent.as_ref(),
                &skill,
                &run.id,
                step,
                reason,
                &screen,
            )
            .await
            {
                Ok(fixed) => {
                    self.forget_skill(&skill.id);
                    let again = self.run_again(run, fixed.version)?;
                    self.tell_repaired(run, &skill, &fixed, step, reason, &again);
                    self.emit(
                        "repaired",
                        Some(&again),
                        &phone.id,
                        format!("{} v{}", skill.id, fixed.version),
                    );
                    return self.after(run, &outcome, false);
                }
                Err(x) => {
                    log::warn!("repair {}: {x:#}", skill.id);
                    let told = Outcome::Failed {
                        step: step.clone(),
                        reason: format!(
                            "{reason}（Loop 试着照失败时的屏幕改这条流程，没改成：{x:#}）"
                        ),
                    };
                    self.tell_thread(run, &skill, &told);
                    return self.after(run, &outcome, true);
                }
            }
        }
        self.tell_thread(run, &skill, &outcome);
        let retry = skill.prompt.is_none() || skill.commits.is_empty();
        self.after(run, &outcome, retry)
    }

    /// The same run once more, with the skill's new version: same phone, account, params, topic.
    fn run_again(&self, run: &QueuedRun, version: u32) -> Result<String> {
        let id = new_id("run");
        self.store.conn().execute(
            "INSERT INTO run(id, job_id, account_id, phone_id, skill_id, skill_version, priority, status, planned_at, attempt, manual, params, thread_id)
             SELECT ?1, job_id, account_id, phone_id, skill_id, ?2, priority, 'queued', ?3, attempt + 1, 1, params, thread_id FROM run WHERE id=?4",
            params![id, version, now_ms(), run.id],
        )?;
        Ok(id)
    }

    /// Tell the topic (if a topic started it) that the skill was fixed and runs again.
    fn tell_repaired(
        &self,
        run: &QueuedRun,
        skill: &Skill,
        fixed: &Skill,
        step: &str,
        reason: &str,
        again: &str,
    ) {
        let Some(thread) = &run.thread_id else { return };
        let title = if skill.title.is_empty() {
            skill.id.as_str()
        } else {
            skill.title.as_str()
        };
        let short: String = reason.chars().take(80).collect();
        let text = format!(
            "「{title}」第一次跑在 {step} 卡住了（{short}）。Loop 照着当时的屏幕把它改成了第 {} 版，正在重跑。",
            fixed.version
        );
        let action = json!({ "kind": "skill_run", "runId": again, "skillId": run.skill_id, "phoneId": run.phone_id });
        if let Err(e) = crate::chat::add_message(&self.store, thread, "loop", &text, &action) {
            log::warn!("run {}: could not tell its topic: {e:#}", run.id);
        }
        self.emit("told", Some(again), &run.phone_id, thread.clone());
    }

    /// A run started from 对话: say in its topic how it went (once it is over or waits for the user).
    fn tell_thread(&self, run: &QueuedRun, skill: &Skill, outcome: &Outcome) {
        let Some(thread) = &run.thread_id else { return };
        let Some(text) = outcome_text(skill, outcome, &run.params) else {
            return;
        };
        let action = json!({ "kind": "skill_run", "runId": run.id, "skillId": run.skill_id, "phoneId": run.phone_id });
        if let Err(e) = crate::chat::add_message(&self.store, thread, "loop", &text, &action) {
            log::warn!("run {}: could not tell its topic: {e:#}", run.id);
        }
        self.emit("told", Some(&run.id), &run.phone_id, thread.clone());
        // Over, for good: the 对话 may take a turn to look at what the run really left on the phone.
        if matches!(outcome, Outcome::Done { .. } | Outcome::Failed { .. }) {
            self.emit("run_over", Some(&run.id), &run.phone_id, thread.clone());
        }
    }

    /// `retry`: a failed run may be tried again later (not when it was just rewritten and
    /// queued again).
    fn after(&self, run: &QueuedRun, outcome: &Outcome, retry: bool) -> Result<()> {
        let c = || self.store.conn();
        match outcome {
            Outcome::Done { result } => {
                c().execute(
                    "UPDATE run SET checkpoint=NULL WHERE id=?1",
                    params![run.id],
                )?;
                if let Some(acc) = &run.account_id {
                    if run.skill_id.ends_with(".profile_sync") {
                        if let Err(e) = crate::profile::save_run(&self.store, &run.id, acc, result)
                        {
                            log::warn!(
                                "profile sync was read but could not be saved for {acc}: {e:#}"
                            );
                            let _ =
                                crate::profile::mark_failed(&self.store, acc, &format!("{e:#}"));
                        }
                    }
                    // read_stats style results become a snapshot.
                    let followers = result.get("followers").and_then(|f| f.as_i64());
                    if result["posts"].is_array()
                        || (run.skill_id.ends_with(".read_stats") && followers.is_some())
                    {
                        let posts = result["posts"]
                            .as_array()
                            .map(Vec::as_slice)
                            .unwrap_or_default();
                        let posts: Vec<crate::stats::PostStat> = posts
                            .iter()
                            .filter_map(|p| serde_json::from_value(p.clone()).ok())
                            .collect();
                        match crate::stats::save_observation(
                            &self.store,
                            acc,
                            followers,
                            &posts,
                            Some(&run.id),
                        ) {
                            Ok(_) => match crate::publish::check_hot(&self.store, acc) {
                                Ok(Some(r)) => self.emit(
                                    "pace",
                                    Some(&run.id),
                                    &run.phone_id,
                                    format!("新笔记互动是平时的 {r:.1} 倍"),
                                ),
                                Ok(None) => {}
                                Err(e) => log::warn!("hot check: {e:#}"),
                            },
                            Err(e) => log::warn!("snapshot not saved: {e:#}"),
                        }
                    }
                    // A publish run reports the content it posted.
                    if let Some(cid) = result.get("published").and_then(|p| p.as_str()) {
                        crate::publish::published(&self.store, cid)?;
                        self.emit("published", Some(&run.id), &run.phone_id, cid);
                    }
                }
                self.emit("done", Some(&run.id), &run.phone_id, result.to_string());
            }
            Outcome::Yielded { checkpoint } => {
                c().execute(
                    "UPDATE run SET status='yielded', checkpoint=?2, planned_at=?3 WHERE id=?1",
                    params![run.id, checkpoint.to_string(), now_ms()],
                )?;
                self.emit(
                    "yielded",
                    Some(&run.id),
                    &run.phone_id,
                    checkpoint.to_string(),
                );
            }
            Outcome::Interrupted => {
                // Taken over: put it back; it continues after the phone is handed back.
                c().execute(
                    "UPDATE run SET status='queued', planned_at=?2 WHERE id=?1",
                    params![run.id, now_ms()],
                )?;
                self.emit(
                    "interrupted",
                    Some(&run.id),
                    &run.phone_id,
                    "user took over",
                );
            }
            Outcome::Waiting {
                ask_id,
                kind,
                reason,
            } => {
                self.emit(
                    "waiting",
                    Some(&run.id),
                    &run.phone_id,
                    format!("{kind:?}: {reason} ({ask_id})"),
                );
            }
            Outcome::Failed { step, reason } => {
                self.emit(
                    "failed",
                    Some(&run.id),
                    &run.phone_id,
                    format!("{step}: {reason}"),
                );
                self.after_failure(run, &format!("{step}: {reason}"), retry)?;
            }
        }
        Ok(())
    }

    /// Retry the run (up to MAX_ATTEMPTS) and pause the account after FAILS_TO_PAUSE failures
    /// in a row.
    fn after_failure(&self, run: &QueuedRun, reason: &str, retry: bool) -> Result<()> {
        let attempt: i64 = self.store.conn().query_row(
            "SELECT attempt FROM run WHERE id=?1",
            params![run.id],
            |r| r.get(0),
        )?;
        let Some(acc) = &run.account_id else {
            return Ok(());
        };
        if run.skill_id.ends_with(".profile_sync") {
            crate::profile::mark_failed(&self.store, acc, reason)?;
        }
        let streak = if account_failure(reason) {
            let c = self.store.conn();
            let mut stmt = c.prepare(
                "SELECT status,coalesce(error,'') FROM run
                WHERE account_id=?1 AND status IN ('done','failed')
                AND coalesce(ended_at,0) > coalesce((SELECT max(resolved_at) FROM ask
                  WHERE account_id=?1 AND title=?3 AND status='done'),0)
                ORDER BY ended_at DESC,rowid DESC LIMIT ?2",
            )?;
            let recent = stmt
                .query_map(
                    params![acc, FAILS_TO_PAUSE, crate::tasks::FAILURE_PAUSE],
                    |r| Ok((r.get::<_, String>(0)?, r.get::<_, String>(1)?)),
                )?
                .collect::<rusqlite::Result<Vec<_>>>()?;
            recent
                .iter()
                .take_while(|(s, e)| s == "failed" && account_failure(e))
                .count() as i64
        } else {
            0
        };
        if streak >= FAILS_TO_PAUSE {
            let mut conn = self.store.conn();
            let tx = conn.transaction()?;
            if tx.execute(
                "UPDATE account SET status='paused', status_note=?2 WHERE id=?1 AND status NOT IN ('paused','bad','need')",
                params![acc, format!("连续 {streak} 次失败：{reason}")],
            )? == 0 { return Ok(()); }
            tx.execute(
                "INSERT INTO ask(id, kind, account_id, phone_id, run_id, title, body) VALUES (?1, 'decide', ?2, ?3, ?4, ?5, ?6)",
                params![new_id("ask"), acc, run.phone_id, run.id, crate::tasks::FAILURE_PAUSE, reason],
            )?;
            tx.commit()?;
            drop(conn);
            self.emit(
                "paused",
                Some(&run.id),
                &run.phone_id,
                format!("account {acc} paused after {streak} failures"),
            );
            return Ok(());
        }
        // Started from 对话: the user was just told it failed and can say what to do; no quiet retry.
        // A retry without the approved target would turn a single reply into a fresh scan.
        let single_reply = run.skill_id == "xhs.reply_comments"
            && run
                .checkpoint
                .as_ref()
                .is_some_and(|c| c.get("send").is_some());
        let unsafe_retry = [
            "输入结果未确认",
            "结果未知",
            "结果未确认",
            "未提供 topics",
            "缺少话题",
            "SMA 会话",
        ]
        .iter()
        .any(|s| reason.contains(s));
        if retry
            && !unsafe_retry
            && attempt < MAX_ATTEMPTS
            && run.thread_id.is_none()
            && !single_reply
            && run.skill_id != "xhs.publish"
        {
            let delay = RETRY_DELAYS_MS[(attempt - 1).clamp(0, 1) as usize];
            let id = new_id("run");
            self.store.conn().execute(
                "INSERT INTO run(id, job_id, account_id, phone_id, skill_id, skill_version, priority, status, planned_at, attempt, manual, params)
                 SELECT ?1, job_id, account_id, phone_id, skill_id, skill_version, priority, 'queued', ?2, attempt + 1, manual, params FROM run WHERE id=?3",
                params![id, now_ms() + delay, run.id],
            )?;
            self.emit(
                "retry",
                Some(&id),
                &run.phone_id,
                format!("attempt {} in {}s", attempt + 1, delay / 1000),
            );
        }
        Ok(())
    }

    /// Only enabled reply jobs and explicitly subscribed apps are read. A slow
    /// transport must never block the scheduler or postpone other phone actions.
    pub async fn poll_notifications(&self) -> Result<()> {
        for source in crate::device_events::sources(&self.store)? {
            let id = &source.phone;
            if self.busy.lock().unwrap().contains_key(id)
                || self.takeover(id).is_held()
                || self.is_reserved(id)
            {
                continue;
            }
            let phone = self.bound_phone(id, &source.endpoint);
            let notes =
                tokio::time::timeout(Duration::from_secs(8), phone.notifications(&source.app))
                    .await
                    .ok()
                    .and_then(Result::ok);
            if self.takeover(id).is_held() {
                continue;
            }
            if crate::device_events::ingest(&self.store, &source, notes.as_deref())? > 0 {
                while let Some((seq, thread)) = crate::device_events::next_inbound_reminder(
                    &self.store,
                    &source.phone,
                    &source.app,
                )? {
                    let refs = json!({
                        "kind": "inbound_notice",
                        "deviceEventSeq": seq,
                        "phoneId": source.phone,
                        "app": source.app,
                    });
                    crate::chat::add_message(
                        &self.store,
                        &thread,
                        "loop",
                        "刚收到新的评论或消息。请打开对应社媒 App 核对内容并回复，Loop 不会替你擅自回复。",
                        &refs,
                    )?;
                }
                self.emit("notice", None, id, "有新的手机提醒，请核对原应用");
            }
        }
        Ok(())
    }

    pub fn is_idle(&self) -> bool {
        self.busy.lock().unwrap().is_empty()
    }

    /// Run the scheduling loop forever (or until `stop` is set).
    pub async fn serve(self: Arc<Self>, stop: Arc<AtomicBool>) -> Result<()> {
        self.serve_inner(stop, true).await
    }

    /// The desktop worker creates runs. Only this process owns live phone handles.
    pub async fn serve_executor(self: Arc<Self>, stop: Arc<AtomicBool>) -> Result<()> {
        self.serve_inner(stop, false).await
    }

    async fn serve_inner(self: Arc<Self>, stop: Arc<AtomicBool>, schedule: bool) -> Result<()> {
        self.recover()?;
        let poller = self.clone();
        let poll_stop = stop.clone();
        let notifications = tokio::spawn(async move {
            while !poll_stop.load(Ordering::SeqCst) {
                if let Err(e) = poller.poll_notifications().await {
                    log::warn!("notification poll: {e:#}");
                }
                tokio::time::sleep(Duration::from_millis(NOTICE_POLL_MS as u64)).await;
            }
        });
        while !stop.load(Ordering::SeqCst) {
            let now = now_ms();
            let result = if schedule {
                self.tick(now)
            } else {
                self.execute_queued(now)
            };
            if let Err(e) = result {
                log::error!("orchestrator tick: {e:#}");
            }
            tokio::select! {
                _ = tokio::time::sleep(self.cfg.tick) => {}
                _ = self.wake_executor.notified() => {}
            }
        }
        notifications.abort();
        Ok(())
    }
}

pub fn schedule_due(store: &Store, skills: &std::path::Path, now: i64) -> Result<Vec<Event>> {
    if let Err(e) = crate::routines::expire(store, now) {
        log::warn!("??????????????{e}");
    }
    loop_scheduler::schedule_due(store, now, |id| {
        flow(skills, id)
            .ok()
            .filter(|skill| skill.id == id)
            .map(|skill| skill.version)
            .unwrap_or(0)
    })
}

/// Make sure a job for (account, skill) exists; returns its id.
/// A job's params with a run's own on top.
fn merge_params(job: Value, own: Option<Value>) -> Value {
    match (job, own) {
        (Value::Object(mut j), Some(Value::Object(o))) => {
            j.extend(o);
            Value::Object(j)
        }
        (j, None) => j,
        (_, Some(o)) => o,
    }
}

/// What a finished run started from 对话 tells its topic. `None`: nothing to say yet (it gave
/// the phone to something more urgent, or was taken over, and will go on).
/// `params`: what the run was given. A skill that comes back with only that has read nothing off the
/// screen: it ran every step, and that is all anyone can say (the user must not take the echo for a result).
pub fn outcome_text(skill: &Skill, outcome: &Outcome, params: &Value) -> Option<String> {
    let title = if skill.title.is_empty() {
        skill.id.as_str()
    } else {
        skill.title.as_str()
    };
    match outcome {
        Outcome::Done { result } => {
            let body = result_lines(result);
            // What the run had to go on: the values it was given, and the skill's defaults for the rest.
            let given = skill
                .bind(params)
                .map(|m| Value::Object(m.into_iter().collect()))
                .unwrap_or_else(|_| params.clone());
            Some(if body.is_empty() {
                format!("「{title}」跑完了：{NOTHING_READ}")
            } else if only_echoes(result, &given) {
                format!("「{title}」跑完了：{NOTHING_READ}（下面只是你交给它的值）\n{body}")
            } else {
                format!("「{title}」跑完了：\n{body}")
            })
        }
        Outcome::Failed { reason, .. } => Some(format!("「{title}」没跑成：{reason}")),
        Outcome::Waiting { reason, .. } => Some(format!(
            "「{title}」停下来等你：{reason}（在「今天 → 需要你」里处理）"
        )),
        Outcome::Yielded { .. } | Outcome::Interrupted => None,
    }
}

/// A skill's result for the user: one line per field, lists shortened.
fn result_lines(v: &Value) -> String {
    fn one(v: &Value) -> String {
        match v {
            Value::String(s) => s.clone(),
            Value::Array(a) => {
                let items: Vec<String> = a.iter().take(10).map(one).collect();
                let more = if a.len() > 10 {
                    format!(" 等 {} 项", a.len())
                } else {
                    String::new()
                };
                format!("{}{more}", items.join("；"))
            }
            Value::Object(m) => m
                .iter()
                .map(|(k, v)| format!("{k}: {}", one(v)))
                .collect::<Vec<_>>()
                .join("，"),
            Value::Null => String::new(),
            other => other.to_string(),
        }
    }
    match v {
        Value::Object(m) => m
            .iter()
            .filter(|(_, v)| !v.is_null())
            .map(|(k, v)| format!("- {k}：{}", one(v)))
            .collect::<Vec<_>>()
            .join("\n"),
        Value::Null => String::new(),
        other => one(other),
    }
}

const NOTHING_READ: &str =
    "每一步都执行完了，但这条流程没有读取任何结果，没法确认手机最后停在了哪个页面。";

/// The result is made of values the run was given (a skill that ends with `finish: { result: { keyword: "{keyword}" } }`).
fn only_echoes(result: &Value, params: &Value) -> bool {
    fn plain(v: &Value) -> String {
        v.as_str()
            .map(str::to_owned)
            .unwrap_or_else(|| v.to_string())
    }
    let (Some(r), Some(p)) = (result.as_object(), params.as_object()) else {
        return false;
    };
    let given: Vec<String> = p.values().map(plain).collect();
    let mut any = false;
    for v in r.values().filter(|v| !v.is_null()) {
        any = true;
        if !given.contains(&plain(v)) {
            return false;
        }
    }
    any
}

/// Where a skill's file is: 示范的 / 存下来的 (`mine.*`) in the user's folder, the rest in `dir`
/// (`xhs.read_stats` → `<dir>/phone/xhs/read_stats/SKILL.md`).
pub fn skill_path(dir: &std::path::Path, id: &str) -> std::path::PathBuf {
    let (app, name) = id.split_once('.').unwrap_or(("", id));
    if let Some(path) = crate::teach::user_skill_path(id) {
        return path;
    }
    let folder = if crate::social::platform_ids().any(|platform| app == platform) {
        dir.join("phone").join(app)
    } else {
        dir.join(app)
    };
    let prompt = folder.join(name).join("SKILL.md");
    if crate::social::platform_ids().any(|platform| app == platform) && prompt.is_file() {
        return prompt;
    }
    folder.join(format!("{name}.yaml"))
}

/// 调度与计划校验共用的流程元数据。SMA 仅由插件执行，不装载旧的手机操作正文。
pub fn flow(dir: &std::path::Path, id: &str) -> Result<Skill> {
    if id == crate::sma::BROWSE_JOB {
        let script = crate::sma::Script::Browse;
        return Ok(serde_json::from_value(json!({
            "id": id, "app": script.app(), "version": 1,
            "title": format!("SMA · {}", script.title()),
            "description": "在小红书首页限时浏览 10 到 1800 秒",
            "can": ["限时浏览首页推荐"], "cannot": ["搜索、点赞、关注、评论或收藏"],
            "steps": []
        }))?);
    }
    Skill::load(&skill_path(dir, id))
}

/// 跑一次 from 对话: a run of `skill` on a phone now, with values for its params, telling
/// `thread_id` how it went. Missing or unknown params are refused here, before anything runs.
pub fn queue_once(
    store: &Store,
    skill: &Skill,
    phone_id: &str,
    account_id: Option<&str>,
    params: &Value,
    thread_id: Option<&str>,
) -> Result<String> {
    queue_once_conn(
        &store.conn(),
        skill,
        phone_id,
        account_id,
        params,
        thread_id,
    )
}

pub(crate) fn queue_once_conn(
    c: &rusqlite::Connection,
    skill: &Skill,
    phone_id: &str,
    account_id: Option<&str>,
    params: &Value,
    thread_id: Option<&str>,
) -> Result<String> {
    if let Some(account) = account_id {
        crate::social::check_skill_conn(c, account, &skill.id)?;
    }
    // 单次纯浏览保留用户确认的时长，不为它覆盖已有的重复日程。
    let browse = skill.id == crate::sma::BROWSE_JOB
        || (skill.id == "xhs.warmup" && params.get("run_seconds").is_some());
    let bound = if browse {
        anyhow::ensure!(account_id.is_some(), "SMA 纯浏览需要绑定账号");
        let seconds =
            crate::sma::queued(&skill.id, params).context("纯浏览不支持搜索或互动参数")??;
        std::collections::BTreeMap::from([("run_seconds".to_owned(), json!(seconds))])
    } else {
        skill.bind(params)?
    };
    let id = new_id("run");
    // A one-shot native skill remains native even when an optional provider is installed later.
    let call = if browse {
        crate::sma::schedule::planned(&skill.id, params)?
    } else {
        None
    };
    c.execute(
        "INSERT INTO run(id, job_id, account_id, phone_id, skill_id, skill_version, priority, status, planned_at, manual, params, thread_id,mcp_call)
         VALUES (?1, NULL, ?2, ?3, ?4, ?5, ?6, 'queued', ?7, 1, ?8, ?9,?10)",
        params![id, account_id, phone_id, skill.id, skill.version, default_priority(&skill.id), now_ms(), serde_json::to_string(&bound)?, thread_id,serde_json::to_string(&call)?],
    )?;
    Ok(id)
}

pub fn ensure_job(
    store: &Store,
    account_id: &str,
    skill_id: &str,
    schedule: &str,
    priority: i64,
    trust: Trust,
) -> Result<String> {
    ensure_job_conn(
        &store.conn(),
        account_id,
        skill_id,
        schedule,
        priority,
        trust,
    )
}

pub(crate) fn ensure_job_conn(
    c: &rusqlite::Connection,
    account_id: &str,
    skill_id: &str,
    schedule: &str,
    priority: i64,
    trust: Trust,
) -> Result<String> {
    crate::social::check_skill_conn(c, account_id, skill_id)?;
    Schedule::parse(schedule)?;
    if let Some(id) = c
        .query_row(
            "SELECT id FROM job WHERE account_id=?1 AND skill_id=?2",
            params![account_id, skill_id],
            |r| r.get::<_, String>(0),
        )
        .optional()?
    {
        c.execute(
            "UPDATE job SET schedule=?2, priority=?3, trust=?4, enabled=1, next_at=NULL WHERE id=?1",
            params![id, schedule, priority, serde_json::to_value(trust)?.as_str().unwrap_or("confirm")],
        )?;
        return Ok(id);
    }
    c.execute(
        "INSERT OR IGNORE INTO skill(id, app, current) VALUES (?1, '', 1)",
        params![skill_id],
    )?;
    let id = new_id("job");
    c.execute(
        "INSERT INTO job(id, account_id, skill_id, schedule, priority, trust) VALUES (?1, ?2, ?3, ?4, ?5, ?6)",
        params![id, account_id, skill_id, schedule, priority, serde_json::to_value(trust)?.as_str().unwrap_or("confirm")],
    )?;
    Ok(id)
}

/// Default priority for a skill id.
pub fn default_priority(skill_id: &str) -> i64 {
    if skill_id == crate::sma::BROWSE_JOB {
        return PRIO_WARMUP;
    }
    match skill_id.rsplit('.').next().unwrap_or("") {
        "publish" => PRIO_PUBLISH,
        "reply_comments" => PRIO_REPLY,
        "warmup" => PRIO_WARMUP,
        _ => PRIO_READ,
    }
}

/// Resolve the account that a human-only ask belongs to and let its runs continue: called
/// when the user marks the ask done (e.g. after entering a verification code).
pub fn resolve_ask(store: &Store, ask_id: &str) -> Result<()> {
    let run_id: Option<String> =
        store
            .conn()
            .query_row("SELECT run_id FROM ask WHERE id=?1", params![ask_id], |r| {
                r.get(0)
            })?;
    store.conn().execute(
        "UPDATE ask SET status='done', resolved_at=?2 WHERE id=?1",
        params![ask_id, now_ms()],
    )?;
    if let Some(r) = run_id {
        store.conn().execute(
            "UPDATE run SET status='queued', planned_at=?2 WHERE id=?1 AND status='waiting'",
            params![r, now_ms()],
        )?;
    }
    Ok(())
}

#[cfg(test)]
mod tests;
