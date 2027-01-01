use super::*;
use crate::agent::NoAgent;
use crate::gateway::tests::{FakePhone, screen};
use std::sync::atomic::AtomicUsize;

/// Skills written to a temp dir: `t.slow` loops over 5 items with a safe point after each
/// (sleeping between them), `t.quick` finishes at once, `t.broken` always fails.
fn skills_dir() -> PathBuf {
    let dir = std::env::temp_dir().join(format!(
        "loop-orch-{}-{}",
        std::process::id(),
        rand::random::<u32>()
    ));
    std::fs::create_dir_all(dir.join("t")).unwrap();
    std::fs::write(
        dir.join("t/slow.yaml"),
        r#"
id: t.slow
app: com.x
version: 1
steps:
  - foreach:
      items: { text_regex: "^item" }
      max: 5
      key: "{item.text}"
      checkpoint: true
      do:
        - sleep: { time: 120ms }
  - finish: { result: { ok: true } }
"#,
    )
    .unwrap();
    std::fs::write(
        dir.join("t/quick.yaml"),
        "id: t.quick\napp: com.x\nversion: 1\nsteps:\n  - finish: { result: { quick: true } }\n",
    )
    .unwrap();
    std::fs::write(
        dir.join("t/echo.yaml"),
        "id: t.echo\ntitle: 回声\napp: com.x\nversion: 1\nparams:\n  - { name: word, title: 说什么 }\n  - { name: times, default: \"2\" }\nsteps:\n  - finish: { result: { said: \"{word}\", times: \"{times}\" } }\n",
    )
    .unwrap();
    std::fs::write(
        dir.join("t/broken.yaml"),
        "id: t.broken\napp: com.x\nversion: 1\nsteps:\n  - fail: { reason: boom }\n",
    )
    .unwrap();
    std::fs::write(
        dir.join("t/restricted.yaml"),
        "id: t.restricted\napp: com.x\nversion: 1\nsteps:\n  - fail: { reason: 账号已被限制 }\n",
    )
    .unwrap();
    dir
}

fn items_screen() -> String {
    screen(&[
        ("item1", "", [0, 100, 500, 200], true),
        ("item2", "", [0, 300, 500, 400], true),
        ("item3", "", [0, 500, 500, 600], true),
        ("item4", "", [0, 700, 500, 800], true),
        ("item5", "", [0, 900, 500, 1000], true),
    ])
}

struct Env {
    store: Arc<Store>,
    orch: Arc<Orchestrator<NoAgent>>,
    phones_made: Arc<AtomicUsize>,
}

fn env(quiet: (&str, &str)) -> Env {
    let store = Arc::new(Store::memory().unwrap());
    store
        .conn()
        .execute_batch(&format!(
            "INSERT INTO persona(id, name) VALUES ('p', 'p');
             INSERT INTO phone(id, name, region, endpoint, quiet_from, quiet_to) VALUES ('B', 'B', 'cn', 'fake', '{}', '{}');
             INSERT INTO account(id, phone_id, persona_id, platform, handle) VALUES ('a1', 'B', 'p', 'xhs', '@a1');
             INSERT INTO account(id, phone_id, persona_id, platform, handle) VALUES ('a2', 'B', 'p', 'xhs', '@a2');",
            quiet.0, quiet.1
        ))
        .unwrap();
    let made = Arc::new(AtomicUsize::new(0));
    let m = made.clone();
    let factory: PhoneFactory = Arc::new(move |_ep: &str| {
        m.fetch_add(1, Ordering::SeqCst);
        Box::new(FakePhone::new(&[items_screen()])) as Box<dyn Phone>
    });
    let cfg = Config {
        skills_dir: skills_dir(),
        tick: Duration::from_millis(20),
        switch_gap_ms: (0, 0),
        ..Default::default()
    };
    let orch = Orchestrator::new(store.clone(), Arc::new(NoAgent), factory, cfg);
    Env {
        store,
        orch,
        phones_made: made,
    }
}

fn status(store: &Store, run: &str) -> String {
    store
        .conn()
        .query_row("SELECT status FROM run WHERE id=?1", [run], |r| r.get(0))
        .unwrap()
}

async fn wait_idle(o: &Arc<Orchestrator<NoAgent>>) {
    for _ in 0..300 {
        tokio::time::sleep(Duration::from_millis(10)).await;
        if o.is_idle() {
            return;
        }
    }
    panic!("orchestrator did not go idle");
}

/// Tick until `cond` holds (or give up after ~3 s).
async fn tick_until(o: &Arc<Orchestrator<NoAgent>>, cond: impl Fn() -> bool) {
    for _ in 0..150 {
        o.tick(now_ms()).unwrap();
        tokio::time::sleep(Duration::from_millis(20)).await;
        if cond() {
            return;
        }
    }
    panic!("condition not reached");
}

#[tokio::test]
async fn runs_by_priority_one_at_a_time() {
    let e = env(("00:00", "00:00"));
    let low = e
        .orch
        .enqueue(None, "a1", "B", "t.quick", PRIO_WARMUP, 0)
        .unwrap();
    let high = e
        .orch
        .enqueue(None, "a1", "B", "t.quick", PRIO_PUBLISH, 1)
        .unwrap();
    e.orch.tick(now_ms()).unwrap();
    wait_idle(&e.orch).await;
    assert_eq!(status(&e.store, &high), "done");
    assert_eq!(
        status(&e.store, &low),
        "queued",
        "only one run per tick per phone"
    );
    e.orch.tick(now_ms()).unwrap();
    wait_idle(&e.orch).await;
    assert_eq!(status(&e.store, &low), "done");
}

#[tokio::test]
async fn urgent_run_preempts_at_safe_point_and_slow_run_resumes() {
    let e = env(("00:00", "00:00"));
    let slow = e
        .orch
        .enqueue(None, "a1", "B", "t.slow", PRIO_WARMUP, 0)
        .unwrap();
    e.orch.tick(now_ms()).unwrap();
    tokio::time::sleep(Duration::from_millis(150)).await; // inside the loop
    let urgent = e
        .orch
        .enqueue(None, "a1", "B", "t.quick", PRIO_PUBLISH, 0)
        .unwrap();
    let store = e.store.clone();
    let (s1, u1) = (slow.clone(), urgent.clone());
    tick_until(&e.orch, move || status(&store, &u1) == "done").await;
    let events = e.orch.drain_events();
    assert!(events.iter().any(|ev| ev.kind == "preempt"));
    assert!(
        events
            .iter()
            .any(|ev| ev.kind == "yielded" && ev.run_id.as_deref() == Some(s1.as_str()))
    );
    // The slow run resumes from its checkpoint and finishes without redoing items.
    let store = e.store.clone();
    let s2 = slow.clone();
    tick_until(&e.orch, move || status(&store, &s2) == "done").await;
    let done_items: i64 = e
        .store
        .conn()
        .query_row(
            "SELECT count(*) FROM run_step WHERE run_id=?1 AND step_path LIKE 'steps[0]#%'",
            [&slow],
            |r| r.get(0),
        )
        .unwrap();
    assert_eq!(
        done_items, 5,
        "each of the 5 items handled exactly once across both attempts"
    );
}

#[tokio::test]
async fn takeover_interrupts_and_holds_the_queue() {
    let e = env(("00:00", "00:00"));
    let slow = e
        .orch
        .enqueue(None, "a1", "B", "t.slow", PRIO_WARMUP, 0)
        .unwrap();
    e.orch.tick(now_ms()).unwrap();
    tokio::time::sleep(Duration::from_millis(100)).await;
    e.orch.takeover("B").take();
    wait_idle(&e.orch).await;
    assert_eq!(status(&e.store, &slow), "queued");
    // While held, nothing starts.
    e.orch.tick(now_ms()).unwrap();
    assert!(e.orch.is_idle());
    e.orch.takeover("B").release();
    let store = e.store.clone();
    tick_until(&e.orch, move || status(&store, &slow) == "done").await;
}

#[tokio::test]
async fn hand_back_from_ui_thread_wakes_executor_without_a_runtime() {
    let mut e = env(("00:00", "00:00"));
    Arc::get_mut(&mut e.orch).unwrap().cfg.tick = Duration::from_secs(60);
    e.orch.takeover("B").take();
    let run = e
        .orch
        .enqueue(None, "a1", "B", "t.quick", PRIO_HUMAN, 0)
        .unwrap();
    e.store
        .conn()
        .execute("UPDATE run SET status='waiting' WHERE id=?1", [&run])
        .unwrap();
    e.store.conn().execute(
        "INSERT INTO ask(id, kind, phone_id, run_id, title) VALUES ('check', 'verify', 'B', ?1, '验证')",
        [&run],
    ).unwrap();

    let stop = Arc::new(AtomicBool::new(false));
    let executor = e.orch.clone().serve_executor(stop.clone());
    tokio::pin!(executor);
    // Poll through the first pass with the phone still held.
    tokio::select! {
        biased;
        result = &mut executor => panic!("executor stopped early: {result:?}"),
        _ = std::future::ready(()) => {}
    }
    let orch = e.orch.clone();
    std::thread::spawn(move || {
        assert!(tokio::runtime::Handle::try_current().is_err());
        orch.hand_back("B").unwrap();
    })
    .join()
    .unwrap();
    assert!(!e.orch.takeover("B").is_held());
    assert_eq!(status(&e.store, &run), "queued");
    tokio::select! {
        result = &mut executor => panic!("executor stopped early: {result:?}"),
        _ = tokio::time::sleep(Duration::from_secs(3)) => panic!("executor did not wake"),
        _ = async {
            while status(&e.store, &run) != "done" {
                tokio::time::sleep(Duration::from_millis(10)).await;
            }
        } => {}
    }
    stop.store(true, Ordering::SeqCst);
    e.orch.wake_executor.notify_one();
    executor.await.unwrap();
}

// UTC 17:00 is 01:00 the next day on the fixture phone (Asia/Shanghai).
const SHANGHAI_ONE_AM: i64 = 17 * 3_600_000;

#[tokio::test]
async fn quiet_hours_defer_runs() {
    let e = env(("23:00", "07:00"));
    let r = e
        .orch
        .enqueue(None, "a1", "B", "t.quick", PRIO_READ, 0)
        .unwrap();
    e.orch.tick(SHANGHAI_ONE_AM).unwrap();
    assert!(e.orch.is_idle());
    let planned: i64 = e
        .store
        .conn()
        .query_row("SELECT planned_at FROM run WHERE id=?1", [&r], |r| r.get(0))
        .unwrap();
    assert_eq!(planned, SHANGHAI_ONE_AM + 6 * 3_600_000);
    assert_eq!(e.phones_made.load(Ordering::SeqCst), 0);
}

#[tokio::test]
async fn manual_run_ignores_quiet_hours_and_replaces_the_deferred_one() {
    let e = env(("23:00", "07:00"));
    let job = ensure_job(
        &e.store,
        "a1",
        "t.quick",
        "every 2h",
        PRIO_READ,
        Trust::Auto,
    )
    .unwrap();
    let deferred = e
        .orch
        .enqueue(Some(&job), "a1", "B", "t.quick", PRIO_READ, 0)
        .unwrap();
    e.orch.tick(SHANGHAI_ONE_AM).unwrap();
    assert!(e.orch.is_idle(), "scheduled run waits for the morning");
    let manual = e.orch.trigger(&job).unwrap();
    assert_eq!(status(&e.store, &deferred), "cancelled");
    // trigger uses the real clock. Put its run at the same simulated quiet minute.
    e.store
        .conn()
        .execute(
            "UPDATE run SET planned_at=?1 WHERE id=?2",
            params![SHANGHAI_ONE_AM, manual],
        )
        .unwrap();
    e.orch.execute_queued(SHANGHAI_ONE_AM).unwrap();
    wait_idle(&e.orch).await;
    assert_eq!(status(&e.store, &manual), "done");
}

#[tokio::test]
async fn automation_failures_never_pause_the_account() {
    for error in [
        "技能未完成：授权参数未提供 topics",
        "未能确认 SMA 会话已释放",
        "读屏失败",
        "未发现账号异常",
        "账号异常检测未完成",
    ] {
        assert!(!account_failure(error));
    }
    let e = env(("00:00", "00:00"));
    e.orch
        .enqueue(None, "a1", "B", "t.broken", PRIO_READ, 0)
        .unwrap();
    for _ in 0..3 {
        e.orch.tick(now_ms()).unwrap();
        wait_idle(&e.orch).await;
        e.store
            .conn()
            .execute("UPDATE run SET planned_at=0 WHERE status='queued'", [])
            .unwrap();
    }
    let c = e.store.conn();
    assert_eq!(
        c.query_row("SELECT count(*) FROM run WHERE status='failed'", [], |r| {
            r.get::<_, i64>(0)
        })
        .unwrap(),
        3
    );
    assert!(
        !c.query_row(
            "SELECT status='paused' FROM account WHERE id='a1'",
            [],
            |r| r.get::<_, bool>(0)
        )
        .unwrap()
    );
}

#[tokio::test]
async fn failures_retry_then_pause_the_account() {
    let e = env(("00:00", "00:00"));
    e.orch
        .enqueue(None, "a1", "B", "t.restricted", PRIO_READ, 0)
        .unwrap();
    for _ in 0..3 {
        e.orch.tick(now_ms()).unwrap();
        wait_idle(&e.orch).await;
        // Retries are scheduled in the future; pull them forward for the test.
        e.store
            .conn()
            .execute("UPDATE run SET planned_at=0 WHERE status='queued'", [])
            .unwrap();
    }
    let (st, note): (String, String) = e
        .store
        .conn()
        .query_row(
            "SELECT status, status_note FROM account WHERE id='a1'",
            [],
            |r| Ok((r.get(0)?, r.get(1)?)),
        )
        .unwrap();
    assert_eq!(st, "paused");
    assert!(note.contains("账号已被限制"));
    let failed: i64 = e
        .store
        .conn()
        .query_row("SELECT count(*) FROM run WHERE status='failed'", [], |r| {
            r.get(0)
        })
        .unwrap();
    assert_eq!(failed, 3);
    let asks: i64 = e
        .store
        .conn()
        .query_row("SELECT count(*) FROM ask WHERE account_id='a1'", [], |r| {
            r.get(0)
        })
        .unwrap();
    assert_eq!(asks, 1);
    // A paused account gets no more runs.
    e.orch.tick(now_ms()).unwrap();
    assert!(e.orch.is_idle());
}

#[test]
fn a_failed_queue_insert_does_not_consume_the_due_time() {
    let e = env(("00:00", "00:00"));
    let job = ensure_job(
        &e.store,
        "a2",
        "t.quick",
        "every 1h",
        PRIO_READ,
        Trust::Confirm,
    )
    .unwrap();
    let now = now_ms();
    e.orch.schedule_due(now).unwrap();
    e.store.conn().execute_batch("CREATE TEMP TRIGGER interrupt BEFORE INSERT ON run BEGIN SELECT RAISE(ABORT,'interrupted'); END;").unwrap();
    assert!(e.orch.schedule_due(now).is_err());
    e.store
        .conn()
        .execute_batch("DROP TRIGGER interrupt")
        .unwrap();
    e.orch.schedule_due(now).unwrap();
    e.orch.schedule_due(now).unwrap();
    let count: i64 = e
        .store
        .conn()
        .query_row(
            "SELECT count(*) FROM run WHERE job_id=?1 AND planned_at=?2",
            params![job, now],
            |row| row.get(0),
        )
        .unwrap();
    assert_eq!(count, 1);
}

#[tokio::test]
async fn jobs_schedule_runs_and_recover_after_crash() {
    let e = env(("00:00", "00:00"));
    let job = ensure_job(
        &e.store,
        "a2",
        "t.quick",
        "every 1h",
        PRIO_READ,
        Trust::Confirm,
    )
    .unwrap();
    e.orch.tick(now_ms()).unwrap(); // initialises next_at = now
    let store = e.store.clone();
    let j = job.clone();
    tick_until(&e.orch, move || {
        store
            .conn()
            .query_row(
                "SELECT count(*) FROM run WHERE job_id=?1 AND status='done'",
                [&j],
                |r| r.get::<_, i64>(0),
            )
            .unwrap()
            == 1
    })
    .await;
    let next: i64 = e
        .store
        .conn()
        .query_row("SELECT next_at FROM job WHERE id=?1", [&job], |r| r.get(0))
        .unwrap();
    assert!(next > now_ms() + 3_000_000);
    // A run left `running` by a dead process is re-queued.
    e.store.conn().execute("INSERT INTO run(id, phone_id, skill_id, skill_version, priority, status) VALUES ('ghost', 'B', 't.quick', 1, 30, 'running')", []).unwrap();
    assert_eq!(e.orch.recover().unwrap(), 1);
    assert_eq!(status(&e.store, "ghost"), "queued");
}

#[test]
fn only_a_matching_receipt_unblocks_recovery() {
    let e = env(("00:00", "00:00"));
    e.store.conn().execute("INSERT INTO run(id, phone_id, skill_id, skill_version, priority, status,checkpoint) VALUES ('receipt', 'B', 't.quick', 1, 30, 'running','{\"progress\":42}')", []).unwrap();
    let log = RunLog::resume(&e.store, "receipt", None).unwrap();
    log.begin_submit("c", "publish", "post").unwrap();
    assert!(log.finish_submit("old", "post", &json!({})).is_err());
    assert!(log.begin_submit("c2", "publish", "post").is_err());
    assert!(log.finish_submit("c", "wrong", &json!({})).is_err());
    log.finish_submit("c", "post", &json!({})).unwrap();
    assert!(!log.unresolved_submit().unwrap());
    assert_eq!(
        e.store
            .conn()
            .query_row(
                "SELECT json_extract(checkpoint,'$.progress') FROM run WHERE id='receipt'",
                [],
                |r| r.get::<_, i64>(0)
            )
            .unwrap(),
        42
    );
    log.begin_submit("c3", "reply", "comment").unwrap();
    assert_eq!(e.orch.recover().unwrap(), 0);
    assert_eq!(status(&e.store, "receipt"), "failed");
    e.store.conn().execute("INSERT INTO run(id, phone_id, skill_id, skill_version, priority, status) VALUES ('next','B','t.quick',1,30,'running')", []).unwrap();
    let next = RunLog::resume(&e.store, "next", None).unwrap();
    assert!(next.begin_submit("c4", "reply", "comment").is_err());
    assert!(next.begin_submit("c4", "reply", "").is_err());
    next.begin_submit("c4", "reply", "unrelated").unwrap();
}

#[test]
fn priorities_by_skill() {
    assert_eq!(default_priority("xhs.publish"), PRIO_PUBLISH);
    assert_eq!(default_priority("xhs.reply_comments"), PRIO_REPLY);
    assert_eq!(default_priority("xhs.read_stats"), PRIO_READ);
    assert_eq!(default_priority("xhs.warmup"), PRIO_WARMUP);
}

#[test]
fn comment_notices() {
    assert!(is_comment_notice("阿花评论了你的笔记", "好可爱"));
    assert!(is_comment_notice("小红书", "小王回复了你"));
    assert!(is_comment_notice("", "@了你"));
    assert!(!is_comment_notice("小红书", "你关注的人发布了新笔记"));
}

#[tokio::test]
async fn held_runs_wait_until_resumed() {
    let e = env(("00:00", "00:00"));
    let held = e
        .orch
        .enqueue(None, "a1", "B", "t.quick", PRIO_PUBLISH, 0)
        .unwrap();
    let other = e
        .orch
        .enqueue(None, "a1", "B", "t.quick", PRIO_WARMUP, 1)
        .unwrap();
    crate::tasks::hold_run(&e.store, &held, true).unwrap();
    e.orch.tick(now_ms()).unwrap();
    wait_idle(&e.orch).await;
    assert_eq!(
        status(&e.store, &other),
        "done",
        "the lower-priority run goes first"
    );
    assert_eq!(status(&e.store, &held), "queued", "the held one stays");
    crate::tasks::hold_run(&e.store, &held, false).unwrap();
    e.orch.tick(now_ms()).unwrap();
    wait_idle(&e.orch).await;
    assert_eq!(status(&e.store, &held), "done");
}

#[tokio::test]
async fn plan_once_later_and_now() {
    let e = env(("00:00", "00:00"));
    let later = e.orch.plan("a1", "t.quick", now_ms() + 3_600_000).unwrap();
    e.orch.tick(now_ms()).unwrap();
    wait_idle(&e.orch).await;
    assert_eq!(status(&e.store, &later), "queued", "not due yet");
    let now = e.orch.plan("a1", "t.quick", now_ms()).unwrap();
    let manual: i64 = e
        .store
        .conn()
        .query_row("SELECT manual FROM run WHERE id=?1", [&now], |r| r.get(0))
        .unwrap();
    assert_eq!(manual, 1);
    e.orch.tick(now_ms()).unwrap();
    wait_idle(&e.orch).await;
    assert_eq!(status(&e.store, &now), "done");
    assert!(e.orch.plan("a1", "t.nope", now_ms()).is_err());
}

#[tokio::test]
async fn idle_check_yields_to_due_work_but_retains_exclusivity_until_stopped() {
    let e = env(("00:00", "00:00"));
    let stop = e.orch.reserve_idle("B").unwrap();
    assert!(!e.orch.reserve("B"));
    let id = e
        .orch
        .enqueue(None, "a1", "B", "t.slow", PRIO_WARMUP, 0)
        .unwrap();
    e.orch.tick(now_ms()).unwrap();
    assert!(stop.is_held());
    assert!(e.orch.is_reserved("B"));
    assert_eq!(status(&e.store, &id), "queued");
    e.orch.unreserve("B");
    assert!(e.orch.reserve_idle("B").is_none());
    assert!(e.orch.reserve("B"));
    assert!(!e.orch.interrupt_idle("B"));
    e.orch.stop_idle_checks();
    assert!(e.orch.is_reserved("B"));
}

#[tokio::test]
async fn reserved_phone_starts_no_runs_and_make_room_waits_for_the_running_one() {
    let e = env(("00:00", "00:00"));
    let slow = e
        .orch
        .enqueue(None, "a1", "B", "t.slow", PRIO_WARMUP, 0)
        .unwrap();
    e.orch.tick(now_ms()).unwrap();
    tokio::time::sleep(Duration::from_millis(150)).await; // inside the loop
    assert!(e.orch.reserve("B"));
    assert!(!e.orch.reserve("B"), "one errand per phone");
    assert!(e.orch.make_room("B", Duration::from_secs(3)).await);
    assert_eq!(status(&e.store, &slow), "yielded");
    // Reserved: ticking starts nothing.
    for _ in 0..5 {
        e.orch.tick(now_ms()).unwrap();
        tokio::time::sleep(Duration::from_millis(20)).await;
    }
    assert!(e.orch.is_idle());
    assert_eq!(status(&e.store, &slow), "yielded");
    e.orch.unreserve("B");
    let store = e.store.clone();
    tick_until(&e.orch, move || status(&store, &slow) == "done").await;
}

#[test]
fn recover_leaves_errand_runs_alone() {
    let e = env(("00:00", "00:00"));
    e.store
        .conn()
        .execute("INSERT INTO run(id, phone_id, skill_id, skill_version, priority, status) VALUES ('r1', 'B', 'errand', 0, 0, 'running')", [])
        .unwrap();
    e.orch.recover().unwrap();
    assert_eq!(status(&e.store, "r1"), "running");
}

#[tokio::test]
async fn stopping_a_topic_retires_its_running_and_queued_skills() {
    let e = env(("00:00", "00:00"));
    let thread = crate::chat::new_thread(&e.store, "t", &[]).unwrap();
    let other = crate::chat::new_thread(&e.store, "other", &[]).unwrap();
    let skill = e.orch.skill("t.slow").unwrap();
    let queue = |tid: &str| queue_once(&e.store, &skill, "B", None, &json!({}), Some(tid)).unwrap();
    let running = queue(&thread);
    tick_until(&e.orch, || status(&e.store, &running) == "running").await;
    let queued = queue(&thread);
    let unrelated = queue(&other);
    e.orch.stop_chat_runs(&thread).unwrap();
    wait_idle(&e.orch).await;
    assert_eq!(status(&e.store, &running), "cancelled");
    assert_eq!(status(&e.store, &queued), "cancelled");
    assert_eq!(status(&e.store, &unrelated), "queued");
}

#[test]
fn queued_chat_run_keeps_the_original_thread() -> Result<()> {
    let e = env(("00:00", "00:00"));
    let thread = crate::chat::new_thread(&e.store, "t", &[])?;
    let dir = std::path::Path::new(env!("CARGO_MANIFEST_DIR")).join("../../skills");
    for _ in 0..2 {
        let args = json!({"skill":"xhs.profile_sync","account":"a1","_thread":thread});
        let result = crate::assistant::tool(&e.store, &dir, "run_skill", &args)?;
        let run = e.orch.next_queued("B", now_ms())?.unwrap();
        assert_eq!(run.id, result["runId"]);
        assert_eq!(run.thread_id.as_deref(), Some(thread.as_str()));
        crate::tasks::cancel_run(&e.store, &run.id)?;
    }
    Ok(())
}

#[tokio::test]
async fn a_run_from_chat_takes_its_params_and_tells_its_topic() {
    let e = env(("00:00", "00:00"));
    let thread = crate::chat::new_thread(&e.store, "t", &[]).unwrap();
    let skill = e.orch.skill("t.echo").unwrap();
    // No account: a skill run on the phone itself (e.g. one saved from 交代一件事).
    let id = queue_once(
        &e.store,
        &skill,
        "B",
        None,
        &json!({ "word": "你好" }),
        Some(&thread),
    )
    .unwrap();
    tick_until(&e.orch, || status(&e.store, &id) == "done").await;
    wait_idle(&e.orch).await;
    let msgs = crate::chat::messages(&e.store, &thread).unwrap();
    let told = msgs.last().expect("told");
    assert_eq!(told.role, "loop");
    assert!(told.text.starts_with("「回声」跑完了："), "{}", told.text);
    assert!(
        told.text.contains("said：你好") && told.text.contains("times：2"),
        "the param and the default went in: {}",
        told.text
    );
    assert_eq!(told.action["kind"], "skill_run");
    assert_eq!(told.action["runId"], id.as_str());
    assert!(e.orch.drain_events().iter().any(|ev| ev.kind == "told"));
}

#[tokio::test]
async fn a_result_that_only_gives_back_the_params_does_not_pass_for_a_reading() {
    let e = env(("00:00", "00:00"));
    let skill = e.orch.skill("t.echo").unwrap();
    let said = |result: Value, params: Value| {
        outcome_text(&skill, &Outcome::Done { result }, &params).unwrap()
    };

    // `finish: { result: { said: "{word}", times: "{times}" } }`: the param and a default, nothing read off the screen.
    let t = said(
        json!({ "said": "狗狗", "times": "2" }),
        json!({ "word": "狗狗" }),
    );
    assert!(
        t.starts_with("「回声」跑完了：") && t.contains("没法确认手机最后停在了哪个页面"),
        "{t}"
    );
    assert!(t.contains("said：狗狗"), "the value is still shown: {t}");
    // No result at all: the same admission, with nothing to list.
    let t = said(json!({}), json!({ "word": "狗狗" }));
    assert!(
        t.contains("没法确认手机最后停在了哪个页面") && !t.contains("下面只是"),
        "{t}"
    );
    // One field read from the screen next to the echo: a real result, said as before.
    let t = said(
        json!({ "said": "狗狗", "first": "小咕噜 30.9万" }),
        json!({ "word": "狗狗" }),
    );
    assert!(
        t.starts_with("「回声」跑完了：\n")
            && !t.contains("没法确认")
            && t.contains("- first：小咕噜 30.9万")
            && t.contains("- said：狗狗"),
        "{t}"
    );
}

#[tokio::test]
async fn a_run_from_chat_that_is_over_says_so_and_a_run_nobody_asked_for_in_a_thread_does_not() {
    let e = env(("00:00", "00:00"));
    let thread = crate::chat::new_thread(&e.store, "t", &[]).unwrap();
    let skill = e.orch.skill("t.echo").unwrap();
    let id = queue_once(
        &e.store,
        &skill,
        "B",
        None,
        &json!({ "word": "你好" }),
        Some(&thread),
    )
    .unwrap();
    tick_until(&e.orch, || status(&e.store, &id) == "done").await;
    wait_idle(&e.orch).await;
    let over: Vec<Event> = e
        .orch
        .drain_events()
        .into_iter()
        .filter(|ev| ev.kind == "run_over")
        .collect();
    assert_eq!(over.len(), 1, "{over:?}");
    assert_eq!(
        (over[0].run_id.as_deref(), over[0].detail.as_str()),
        (Some(id.as_str()), thread.as_str())
    );
    // The note the 对话 is woken with is ready by the time the event is out, and holds what the user was told.
    let end = crate::wake::run_end(&e.store, &id).unwrap().unwrap();
    assert_eq!(end.thread_id, thread);
    assert!(
        end.note["toldUser"].as_str().unwrap().contains("跑完了"),
        "{}",
        end.note
    );

    let other = queue_once(
        &e.store,
        &skill,
        "B",
        None,
        &json!({ "word": "再来" }),
        None,
    )
    .unwrap();
    tick_until(&e.orch, || status(&e.store, &other) == "done").await;
    wait_idle(&e.orch).await;
    assert!(
        e.orch.drain_events().iter().all(|ev| ev.kind != "run_over"),
        "no thread, nobody to wake"
    );
}

#[tokio::test]
async fn a_run_missing_a_param_is_refused_before_it_runs() {
    let e = env(("00:00", "00:00"));
    let skill = e.orch.skill("t.echo").unwrap();
    let err = queue_once(&e.store, &skill, "B", None, &json!({}), None)
        .unwrap_err()
        .to_string();
    assert!(err.contains("还缺参数：说什么（word）"), "{err}");
    let n: i64 = e
        .store
        .conn()
        .query_row("SELECT count(*) FROM run", [], |r| r.get(0))
        .unwrap();
    assert_eq!(n, 0, "nothing queued");
}

#[tokio::test]
async fn a_failed_run_from_chat_is_told_and_not_retried_quietly() {
    let e = env(("00:00", "00:00"));
    let thread = crate::chat::new_thread(&e.store, "t", &[]).unwrap();
    let skill = e.orch.skill("t.broken").unwrap();
    let id = queue_once(&e.store, &skill, "B", Some("a1"), &json!({}), Some(&thread)).unwrap();
    tick_until(&e.orch, || status(&e.store, &id) == "failed").await;
    wait_idle(&e.orch).await;
    let msgs = crate::chat::messages(&e.store, &thread).unwrap();
    assert!(
        msgs.last().unwrap().text.contains("没跑成：boom"),
        "{}",
        msgs.last().unwrap().text
    );
    let n: i64 = e
        .store
        .conn()
        .query_row(
            "SELECT count(*) FROM run WHERE skill_id='t.broken'",
            [],
            |r| r.get(0),
        )
        .unwrap();
    assert_eq!(n, 1, "no retry queued behind the user's back");
}

#[test]
fn a_job_params_with_the_runs_own_on_top() {
    assert_eq!(
        merge_params(json!({ "a": 1, "b": 2 }), Some(json!({ "b": 3 }))),
        json!({ "a": 1, "b": 3 })
    );
    assert_eq!(merge_params(json!({ "a": 1 }), None), json!({ "a": 1 }));
}

/// Model stand-in for 改技能: answers `errand_skill` with the drafts queued, records what it saw.
#[derive(Default)]
struct Fixer {
    drafts: std::sync::Mutex<std::collections::VecDeque<Value>>,
    seen: std::sync::Mutex<Vec<Value>>,
}

impl crate::agent::Agent for Fixer {
    fn locate<'a>(
        &'a self,
        _req: &'a crate::agent::LocateRequest,
    ) -> crate::phone::BoxFut<'a, Result<crate::agent::LocateResult>> {
        Box::pin(async { anyhow::bail!("no locate here") })
    }
    fn call<'a>(
        &'a self,
        method: &'a str,
        params: Value,
    ) -> crate::phone::BoxFut<'a, Result<Value>> {
        if method == "errand_skill" {
            self.seen.lock().unwrap().push(params);
        }
        let next = if method == "errand_skill" {
            self.drafts.lock().unwrap().pop_front()
        } else {
            None
        };
        Box::pin(async move { next.ok_or_else(|| anyhow::anyhow!("not here")) })
    }
}

fn fixer_env() -> (Arc<Store>, Arc<Orchestrator<Fixer>>, Arc<Fixer>) {
    static ONCE: std::sync::Once = std::sync::Once::new();
    ONCE.call_once(|| {
        crate::teach::set_user_dir(std::env::temp_dir().join(format!(
            "loop-orch-mine-{}-{}",
            std::process::id(),
            rand::random::<u32>()
        )))
    });
    let store = Arc::new(Store::memory().unwrap());
    store
        .conn()
        .execute_batch(
            "INSERT INTO phone(id, name, region, endpoint) VALUES ('B', 'B', 'cn', 'fake');",
        )
        .unwrap();
    let factory: PhoneFactory =
        Arc::new(|_ep: &str| Box::new(FakePhone::new(&[items_screen()])) as Box<dyn Phone>);
    let cfg = Config {
        skills_dir: skills_dir(),
        tick: Duration::from_millis(20),
        switch_gap_ms: (0, 0),
        ..Default::default()
    };
    let fixer = Arc::new(Fixer::default());
    (
        store.clone(),
        Orchestrator::new(store, fixer.clone(), factory, cfg),
        fixer,
    )
}

async fn tick_until_fixer(o: &Arc<Orchestrator<Fixer>>, cond: impl Fn() -> bool) {
    // A wait that times out heals itself first (popups, back, relaunch): seconds on the fake phone.
    for _ in 0..2500 {
        o.tick(now_ms()).unwrap();
        tokio::time::sleep(Duration::from_millis(20)).await;
        if cond() && o.is_idle() {
            return;
        }
    }
    let rows: Vec<String> = {
        let c = o.store.conn();
        let mut st = c.prepare("SELECT id || ' ' || skill_id || ' v' || skill_version || ' ' || status || ' ' || coalesce(error,'') FROM run").unwrap();
        st.query_map([], |r| r.get(0))
            .unwrap()
            .collect::<Result<_, _>>()
            .unwrap()
    };
    panic!("condition not reached; runs: {rows:?}");
}

/// A saved skill that fails at its first step (as one waiting for something not on the screen would).
fn broken_skill(name: &str) -> Arc<Skill> {
    let yaml = format!(
        "# 搜一下\nid: mine.{name}\ntitle: 搜条目\napp: com.x\nversion: 1\nparams:\n  - {{ name: word, title: 搜什么, example: 猫 }}\nsteps:\n  - fail: {{ reason: 没有这个 }}\n  - finish: {{ result: {{ said: \"{{word}}\" }} }}\n"
    );
    Arc::new(crate::teach::save(&yaml).unwrap())
}

#[tokio::test]
async fn a_saved_skill_that_fails_its_first_run_is_fixed_from_the_screen_and_runs_again() {
    let (store, orch, fixer) = fixer_env();
    let skill = broken_skill("tfixone");
    // The fix: what is really on the screen (item1), same params.
    fixer.drafts.lock().unwrap().push_back(json!({ "title": "x", "model": "m", "costCny": 0.01,
        "yaml": "id: mine.x\napp: com.x\nversion: 1\nparams:\n  - { name: word, title: 搜什么, example: 猫 }\nsteps:\n  - wait: { sel: { text: item1 }, timeout: 1s }\n  - finish: { result: { said: \"{word}\" } }\n" }));
    let thread = crate::chat::new_thread(&store, "t", &[]).unwrap();
    let first = queue_once(
        &store,
        &skill,
        "B",
        None,
        &json!({ "word": "狗" }),
        Some(&thread),
    )
    .unwrap();
    tick_until_fixer(&orch, || {
        store
            .conn()
            .query_row("SELECT count(*) FROM run WHERE status='done'", [], |r| {
                r.get::<_, i64>(0)
            })
            .unwrap()
            == 1
    })
    .await;

    assert_eq!(status(&store, &first), "failed");
    let again: (String, i64, String, String) = store
        .conn()
        .query_row(
            "SELECT id, skill_version, params, status FROM run WHERE id != ?1",
            [&first],
            |r| Ok((r.get(0)?, r.get(1)?, r.get(2)?, r.get(3)?)),
        )
        .unwrap();
    assert_eq!(
        (again.1, again.3.as_str()),
        (2, "done"),
        "the second version ran through"
    );
    assert_eq!(
        serde_json::from_str::<Value>(&again.2).unwrap(),
        json!({ "word": "狗" }),
        "with the same values"
    );
    // Saved in place, as version 2, same id and name.
    let now = Skill::load(&crate::teach::user_skill_path("mine.tfixone").unwrap()).unwrap();
    assert_eq!((now.version, now.title.as_str()), (2, "搜条目"));
    // The model was shown what failed, why, and the screen.
    let seen = fixer.seen.lock().unwrap().clone();
    let err = seen[0]["error"].as_str().unwrap();
    assert!(
        err.contains("steps[0]") && err.contains("item1") && err.contains("params 一个都不要改名"),
        "{err}"
    );
    assert!(
        seen[0]["previous"].as_str().unwrap().contains("没有这个"),
        "the skill as it was"
    );
    // The topic heard both.
    let texts: Vec<String> = crate::chat::messages(&store, &thread)
        .unwrap()
        .into_iter()
        .map(|m| m.text)
        .collect();
    assert!(
        texts
            .iter()
            .any(|t| t.contains("第一次跑在 steps[0] 卡住了") && t.contains("第 2 版，正在重跑")),
        "{texts:?}"
    );
    assert!(
        texts
            .iter()
            .any(|t| t.contains("「搜条目」跑完了") && t.contains("狗")),
        "{texts:?}"
    );
}

#[tokio::test]
async fn a_fix_that_renames_the_params_is_refused_and_rewrites_stop_after_the_limit() {
    let (store, orch, fixer) = fixer_env();
    let skill = broken_skill("tfixtwo");
    let still_broken = |param: &str| {
        json!({ "title": "x",
        "yaml": format!("id: mine.x\napp: com.x\nversion: 1\nparams:\n  - {{ name: {param}, title: 搜什么, example: 猫 }}\nsteps:\n  - fail: {{ reason: 还是没有 }}\n  - finish: {{ result: {{ said: \"{{{param}}}\" }} }}\n") })
    };
    // Rewrite 1: first draft renames the param (refused), second keeps it but is still wrong.
    // Rewrite 2: still wrong. Then no more rewrites.
    fixer.drafts.lock().unwrap().extend([
        still_broken("keyword"),
        still_broken("word"),
        still_broken("word"),
    ]);
    let thread = crate::chat::new_thread(&store, "t", &[]).unwrap();
    queue_once(
        &store,
        &skill,
        "B",
        None,
        &json!({ "word": "狗" }),
        Some(&thread),
    )
    .unwrap();
    tick_until_fixer(&orch, || {
        store
            .conn()
            .query_row("SELECT count(*) FROM run WHERE status='failed'", [], |r| {
                r.get::<_, i64>(0)
            })
            .unwrap()
            == 3
    })
    .await;
    // Let it settle: nothing more is queued.
    for _ in 0..10 {
        orch.tick(now_ms()).unwrap();
        tokio::time::sleep(Duration::from_millis(20)).await;
    }
    let versions: Vec<i64> = {
        let c = store.conn();
        let mut st = c
            .prepare("SELECT skill_version FROM run ORDER BY rowid")
            .unwrap();
        st.query_map([], |r| r.get(0))
            .unwrap()
            .collect::<Result<_, _>>()
            .unwrap()
    };
    assert_eq!(versions, vec![1, 2, 3], "two rewrites, then it stops");
    let seen = fixer.seen.lock().unwrap().clone();
    assert!(
        seen[1]["error"].as_str().unwrap().contains("params 不能改"),
        "{}",
        seen[1]["error"]
    );
    let last = crate::chat::messages(&store, &thread)
        .unwrap()
        .pop()
        .unwrap()
        .text;
    assert!(
        last.contains("「搜条目」没跑成"),
        "the last word is a plain failure: {last}"
    );
}

#[tokio::test]
async fn a_skill_that_ran_through_before_is_not_rewritten() {
    let (store, orch, fixer) = fixer_env();
    let skill = broken_skill("tfixthree");
    store.conn().execute("INSERT INTO run(id, phone_id, skill_id, skill_version, priority, status) VALUES ('old', 'B', 'mine.tfixthree', 1, 5, 'done')", []).unwrap();
    let id = queue_once(&store, &skill, "B", None, &json!({ "word": "狗" }), None).unwrap();
    tick_until_fixer(&orch, || status(&store, &id) == "failed").await;
    assert!(
        fixer.seen.lock().unwrap().is_empty(),
        "it worked before: a failure now is not the skill's first"
    );
    assert!(!crate::repair::wanted(&store, &skill));
}

#[tokio::test]
async fn one_off_browse_keeps_duration_and_does_not_replace_schedule() {
    let e = env(("00:00", "00:00"));
    let skill = flow(std::path::Path::new(""), crate::sma::BROWSE_JOB).unwrap();
    crate::spaces::assign(
        &e.store,
        "a1",
        "xhs.warmup",
        "every 3h",
        None,
        json!({"topics":["旅行"]}),
    )
    .unwrap();
    let queue = |p: Value| queue_once(&e.store, &skill, "B", Some("a1"), &p, None);
    assert!(queue(json!({"run_seconds":"9"})).is_err());
    assert!(queue(json!({"run_seconds":"90","like":true})).is_err());
    let id = queue(json!({"run_seconds":"90"})).unwrap();
    let params: String = e
        .store
        .conn()
        .query_row(
            "SELECT params FROM run WHERE id=?1 AND job_id IS NULL",
            [&id],
            |r| r.get(0),
        )
        .unwrap();
    assert_eq!(
        serde_json::from_str::<Value>(&params).unwrap(),
        json!({"run_seconds":90})
    );
    let jobs = crate::view::jobs(&e.store, "a1").unwrap();
    assert_eq!(jobs[0].schedule, "every 3h");
    assert_eq!(jobs[0].params, json!({"topics":["旅行"]}));
}

#[tokio::test]
async fn monitored_collection_links_only_the_observed_run_and_replans() -> Result<()> {
    let e = env(("00:00", "00:00"));
    let store = e.store.clone();
    e.orch.register_mcp(
        "sma",
        crate::sma::schedule::resolve,
        Arc::new(move |run| {
            let store = store.clone();
            Box::pin(async move {
                assert_eq!(run.account, "a1");
                assert_eq!(run.phone, "B");
                assert!(
                    crate::stats::save_observation(&store, "a2", Some(999), &[], Some(&run.id))
                        .is_err()
                );
                crate::stats::save_observation(
                    &store,
                    &run.account,
                    Some(321),
                    &[],
                    Some(&run.id),
                )?;
                Ok("账号主页读数 321".into())
            })
        }),
    );
    let plan = crate::cycle::configure(
        &e.store,
        "a1",
        0,
        "达到 300 粉",
        "followers",
        24,
        true,
        true,
        Some(300),
    )?;
    crate::cycle::tick(&e.store, plan.next_at)?;
    let before = crate::cycle::board(&e.store)?;
    let run = before["plans"][0]["lastRun"].as_str().unwrap();
    assert_eq!(before["reviews"][0]["runId"], "");
    e.orch.execute_queued(now_ms() + 10)?;
    wait_idle(&e.orch).await;
    assert_eq!(status(&e.store, run), "done");
    crate::cycle::tick(&e.store, now_ms() + 100)?;
    let after = crate::cycle::board(&e.store)?;
    assert_eq!(after["reviews"][0]["runId"], run);
    assert_eq!(after["reviews"][0]["value"], 321);
    assert_eq!(after["plans"][0]["enabled"], false);
    assert!(crate::stats::latest(&e.store, "a2")?.is_none());
    Ok(())
}

#[tokio::test]
async fn sma_routes_existing_warmup_before_skill_loading_and_retains_schedule() {
    let e = env(("00:00", "00:00"));
    let calls = Arc::new(Mutex::new(Vec::new()));
    let seen = calls.clone();
    e.orch.register_mcp(
        "sma",
        crate::sma::schedule::resolve,
        Arc::new(move |run| {
            seen.lock().unwrap().push((
                run.account,
                run.phone,
                run.call.arguments["params"]["run_seconds"]
                    .as_u64()
                    .unwrap() as u32,
            ));
            Box::pin(async { Ok("完成 3 轮".into()) })
        }),
    );
    let job = crate::spaces::assign(
        &e.store,
        "a1",
        "xhs.warmup",
        "every 3h",
        None,
        json!({"like":false,"topics":[],"run_seconds":75}),
    )
    .unwrap();
    e.orch.schedule_due(now_ms()).unwrap();
    e.orch.tick(now_ms() + 100).unwrap();
    wait_idle(&e.orch).await;
    let (state,script,schedule,next):(String,String,String,i64)=e.store.conn().query_row("SELECT r.status,r.sma_script,j.schedule,j.next_at FROM run r JOIN job j ON j.id=r.job_id WHERE j.id=?1",[&job],|r|Ok((r.get(0)?,r.get(1)?,r.get(2)?,r.get(3)?))).unwrap();
    assert_eq!(state, "done");
    assert_eq!(script, crate::sma::Script::Browse.id());
    assert_eq!(schedule, "every 3h");
    assert!(next > now_ms());
    let run = e.orch.trigger(&job).unwrap();
    e.orch.tick(now_ms() + 100).unwrap();
    wait_idle(&e.orch).await;
    assert_eq!(status(&e.store, &run), "done");
    assert_eq!(
        calls.lock().unwrap().as_slice(),
        vec![("a1".to_string(), "B".to_string(), 75); 2]
    );
    assert_eq!(e.phones_made.load(Ordering::SeqCst), 0);
}

#[tokio::test]
async fn sma_failure_is_terminal_and_not_replayed_after_restart() {
    let e = env(("00:00", "00:00"));
    e.orch.register_mcp(
        "sma",
        crate::sma::schedule::resolve,
        Arc::new(|_| Box::pin(async { anyhow::bail!("缺少 SMA 环境") })),
    );
    let run = e.orch.plan("a1", crate::sma::BROWSE_JOB, now_ms()).unwrap();
    e.orch.tick(now_ms() + 100).unwrap();
    wait_idle(&e.orch).await;
    assert_eq!(status(&e.store, &run), "failed");
    assert_eq!(e.phones_made.load(Ordering::SeqCst), 0);
    let c = e.store.conn();
    assert_eq!(
        c.query_row("SELECT count(*) FROM run", [], |r| r.get::<_, i64>(0))
            .unwrap(),
        1
    );
    c.execute(
        "UPDATE run SET status='running',skill_id='xhs.warmup' WHERE id=?1",
        [&run],
    )
    .unwrap();
    drop(c);
    assert_eq!(e.orch.recover().unwrap(), 0);
    assert_eq!(status(&e.store, &run), "failed");
    assert!(
        ensure_job(
            &e.store,
            "a1",
            "sma.douyin/douyin_comment",
            "manual",
            30,
            Trust::Auto
        )
        .is_err()
    );
}

#[tokio::test]
async fn sma_preserves_keywords_and_likes_and_rejects_unavailable_follow() {
    let e = env(("00:00", "00:00"));
    e.orch.register_mcp(
        "sma",
        crate::sma::schedule::resolve,
        Arc::new(|run| {
            if run.call.arguments["script"] == crate::sma::Script::Keyword.id() {
                assert_eq!(run.call.arguments["params"]["search_keywords"], "猫");
            } else {
                assert_eq!(run.call.arguments["script"], crate::sma::Script::Like.id());
            }
            Box::pin(async { Ok("完成".into()) })
        }),
    );
    for params in [
        json!({"topics":["猫"],"run_seconds":60}),
        json!({"like":true,"run_seconds":60}),
    ] {
        let job =
            crate::spaces::assign(&e.store, "a1", "xhs.warmup", "manual", None, params).unwrap();
        let run = e.orch.trigger(&job).unwrap();
        e.orch.tick(now_ms() + 100).unwrap();
        wait_idle(&e.orch).await;
        assert_eq!(status(&e.store, &run), "done");
    }
    assert!(
        crate::spaces::assign(
            &e.store,
            "a1",
            "xhs.warmup",
            "manual",
            None,
            json!({"follow":"是"})
        )
        .is_err()
    );
    assert_eq!(e.phones_made.load(Ordering::SeqCst), 0);
}

#[tokio::test]
async fn sma_publish_uses_the_confirmed_album_once() {
    let e = env(("00:00", "00:00"));
    let image = std::env::temp_dir().join(format!("{}.jpg", crate::runlog::new_id("sma")));
    std::fs::write(&image, b"fixture").unwrap();
    let id = crate::publish::create(
        &e.store,
        "a1",
        &[image.to_string_lossy().into_owned()],
        "周末",
    )
    .unwrap();
    let draft = crate::publish::propose_caption(&e.store, &id, "标题", "正文").unwrap();
    let folder = format!("LoopPost-{id}");
    crate::publish::set_device_media(
        &e.store,
        &id,
        &[format!("/sdcard/Pictures/{folder}/001.jpg")],
    )
    .unwrap();
    let scheduled = crate::publish::confirm(&e.store, &draft, None, None, None).unwrap();
    // New confirmations must pin the reviewed SMA call without any native skill file.
    let saved: String = e
        .store
        .conn()
        .query_row(
            "SELECT mcp_call FROM run WHERE id=?1",
            [&scheduled.run_id],
            |row| row.get(0),
        )
        .unwrap();
    let expected =
        crate::sma::schedule::confirmed_post(&crate::publish::get(&e.store, &id).unwrap()).unwrap();
    assert_eq!(serde_json::from_str::<McpCall>(&saved).unwrap(), expected);
    e.orch.register_mcp(
        "sma",
        crate::sma::schedule::resolve,
        Arc::new(move |run| {
            assert_eq!(run.call.arguments["script"], "xhs/base/xhs_note_publisher");
            assert_eq!(run.call.arguments["params"]["folder_name"], folder);
            assert_eq!(run.call.arguments["params"]["body"], "正文");
            Box::pin(async { Ok("已提交".into()) })
        }),
    );
    e.orch.tick(scheduled.planned_at + 1).unwrap();
    wait_idle(&e.orch).await;
    std::fs::remove_file(image).unwrap();
    assert_eq!(status(&e.store, &scheduled.run_id), "done");
    assert_eq!(
        crate::publish::get(&e.store, &id).unwrap().status,
        "published"
    );
    assert_eq!(e.phones_made.load(Ordering::SeqCst), 0);
}

#[test]
fn sma_assignment_preserves_custom_rhythm_without_duplicate_jobs() {
    let e = env(("00:00", "00:00"));
    let old = crate::spaces::assign(
        &e.store,
        "a1",
        "xhs.warmup",
        "at 09:31,20:20 jitter 15m",
        None,
        json!({}),
    )
    .unwrap();
    let updated = crate::spaces::assign(
        &e.store,
        "a1",
        crate::sma::BROWSE_JOB,
        "",
        None,
        json!({"run_seconds":60}),
    )
    .unwrap();
    assert_eq!(old, updated);
    let jobs = crate::view::jobs(&e.store, "a1").unwrap();
    assert_eq!(jobs.len(), 1);
    assert_eq!(jobs[0].schedule, "at 09:31,20:20 jitter 15m");
    assert_eq!(jobs[0].params["run_seconds"], 60);
    let keyword = crate::spaces::assign(
        &e.store,
        "a2",
        "xhs.warmup",
        "every 3h",
        None,
        json!({"topics":["骑行"]}),
    )
    .unwrap();
    let pure = crate::spaces::assign(
        &e.store,
        "a2",
        crate::sma::BROWSE_JOB,
        "manual",
        None,
        json!({"run_seconds":45}),
    )
    .unwrap();
    assert_ne!(keyword, pure);
    assert!(
        crate::view::jobs(&e.store, "a2")
            .unwrap()
            .iter()
            .any(|j| j.id == keyword && j.params["topics"][0] == "骑行")
    );
}

#[tokio::test]
async fn retained_handle_rejects_pause_and_old_endpoint() -> Result<()> {
    let e = env(("00:00", "00:00"));
    let device = e.orch.phone_handle("B")?;
    e.store.conn().execute(
        "INSERT INTO phone_link(phone_id,mode,state) VALUES('B','paused','paused')",
        [],
    )?;
    assert!(e.orch.phone_handle("B").is_err());
    assert!(device.wake().await.is_err());
    e.store.conn().execute_batch(
        "UPDATE phone SET endpoint='adb:new';UPDATE phone_link SET mode='auto',state='online';",
    )?;
    assert!(
        device
            .act(&loop_device::device::Action::Key { code: 66 })
            .await
            .is_err()
    );
    assert!(e.orch.phone_handle("B")?.wake().await.is_ok());
    Ok(())
}
