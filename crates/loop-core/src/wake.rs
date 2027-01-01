//! 自动再唤醒: a phone task the 对话 started ends, and the 对话 gets one more turn to go on with
//! the result (search, then tidy up, then post). How far it may go by itself is limited here, not
//! left to the prompt: a number of turns, an amount of money, and nothing the user did not start.
//!
//! The chain is what happened since the user last spoke: `thread.wake_depth` turns and
//! `thread.wake_cost` yuan (tasks and turns together). Any message from the user starts it over.

use crate::Store;
use crate::phone_task::PhoneTask;
use crate::settings::Settings;
use anyhow::Result;
use rusqlite::{OptionalExtension, params};
use serde_json::{Value, json};

pub const DEFAULT_MAX_DEPTH: u32 = 3;
pub const DEFAULT_MAX_COST_CNY: f64 = 2.0;

#[derive(Debug, Clone, PartialEq)]
pub struct Policy {
    pub enabled: bool,
    /// Turns in a row the 对话 may take by itself.
    pub max_depth: u32,
    /// Spend of the chain (tasks and turns) after which it stops.
    pub max_cost_cny: f64,
}

impl Default for Policy {
    fn default() -> Self {
        Policy {
            enabled: true,
            max_depth: DEFAULT_MAX_DEPTH,
            max_cost_cny: DEFAULT_MAX_COST_CNY,
        }
    }
}

impl Policy {
    /// `settings.json` → `chat.autoWake: { enabled, maxDepth, maxCostCny }`. Anything missing or
    /// out of range takes the default: a typo must not switch the limits off.
    pub fn from_settings(s: &Settings) -> Policy {
        let d = Policy::default();
        let Some(w) = s.extra.get("chat").and_then(|c| c.get("autoWake")) else {
            return d;
        };
        Policy {
            enabled: w
                .get("enabled")
                .and_then(Value::as_bool)
                .unwrap_or(d.enabled),
            max_depth: w
                .get("maxDepth")
                .and_then(Value::as_u64)
                .filter(|n| (1..=10).contains(n))
                .map(|n| n as u32)
                .unwrap_or(d.max_depth),
            max_cost_cny: w
                .get("maxCostCny")
                .and_then(Value::as_f64)
                .filter(|c| *c > 0.0 && c.is_finite())
                .unwrap_or(d.max_cost_cny),
        }
    }
}

#[derive(Debug, Clone, Copy, PartialEq)]
pub enum Verdict {
    /// Wake the 对话. `last`: this turn is the last one the chain allows, so it gets no tool that
    /// starts more work and can only tell the user.
    Wake { last: bool },
    /// Switched off in the settings.
    Off,
    /// Already `max_depth` turns in a row.
    Depth,
    /// The chain has spent its money.
    Cost,
}

/// Whether the chain may go on, given how far it has gone.
pub fn decide(p: &Policy, depth: u32, cost_cny: f64) -> Verdict {
    if !p.enabled {
        Verdict::Off
    } else if depth >= p.max_depth {
        Verdict::Depth
    } else if cost_cny >= p.max_cost_cny {
        Verdict::Cost
    } else {
        Verdict::Wake {
            last: depth + 1 >= p.max_depth,
        }
    }
}

/// What to tell the user when the chain stops by itself (nothing when it was switched off).
pub fn stopped_text(v: Verdict, depth: u32, cost_cny: f64) -> Option<String> {
    match v {
        Verdict::Depth => Some(format!(
            "我已经连续自己处理了 {depth} 轮（累计 ¥{cost_cny:.2}），先停在这里。要接着做，跟我说一声。"
        )),
        Verdict::Cost => Some(format!(
            "这一串事已经花了 ¥{cost_cny:.2}，到上限了，先停在这里。要接着做，跟我说一声。"
        )),
        _ => None,
    }
}

/// `(turns, yuan)` of the chain so far.
pub fn state(store: &Store, thread_id: &str) -> Result<(u32, f64)> {
    Ok(store
        .conn()
        .query_row(
            "SELECT wake_depth, wake_cost FROM thread WHERE id=?1",
            params![thread_id],
            |r| Ok((r.get::<_, u32>(0)?, r.get::<_, f64>(1)?)),
        )
        .unwrap_or((0, 0.0)))
}

/// A turn was taken by itself: one more in the chain, and what it cost.
pub fn bump(store: &Store, thread_id: &str, cost_cny: f64) -> Result<()> {
    store.conn().execute(
        "UPDATE thread SET wake_depth = wake_depth + 1, wake_cost = wake_cost + ?2 WHERE id=?1",
        params![thread_id, cost_cny],
    )?;
    Ok(())
}

/// Money spent in the chain that was not a turn (a phone task).
pub fn add_cost(store: &Store, thread_id: &str, cost_cny: f64) -> Result<()> {
    store.conn().execute(
        "UPDATE thread SET wake_cost = wake_cost + ?2 WHERE id=?1",
        params![thread_id, cost_cny],
    )?;
    Ok(())
}

/// The user spoke: the chain starts over.
pub fn reset(store: &Store, thread_id: &str) -> Result<()> {
    store.conn().execute(
        "UPDATE thread SET wake_depth = 0, wake_cost = 0 WHERE id=?1",
        params![thread_id],
    )?;
    Ok(())
}

/// Which threads have a 对话 turn going, and how many: the user's turn and one Loop takes by itself
/// can overlap, and the thread is quiet only when none is left.
#[derive(Default)]
pub struct Turns(std::sync::Mutex<std::collections::HashMap<String, u32>>);

impl Turns {
    /// A turn starts, whatever else is going in the thread (the user's own: nothing makes them wait).
    pub fn begin(&self, tid: &str) {
        *self.0.lock().unwrap().entry(tid.to_string()).or_default() += 1;
    }

    /// A turn Loop takes by itself: only when the thread is quiet (two at once would answer the same
    /// thing twice). False = not started.
    pub fn try_begin(&self, tid: &str) -> bool {
        let mut m = self.0.lock().unwrap();
        if m.get(tid).is_some_and(|n| *n > 0) {
            return false;
        }
        m.insert(tid.to_string(), 1);
        true
    }

    /// A turn is over. One that was never begun leaves nothing behind.
    pub fn end(&self, tid: &str) {
        let mut m = self.0.lock().unwrap();
        if let Some(n) = m.get_mut(tid) {
            *n -= 1;
            if *n == 0 {
                m.remove(tid);
            }
        }
    }

    pub fn busy(&self, tid: &str) -> bool {
        self.0.lock().unwrap().contains_key(tid)
    }
}

/// Something the 对话 started that ended: a phone task, or a skill it ran with `run_skill`.
#[derive(Debug, Clone, PartialEq)]
pub enum Ended {
    Goal,
    PhoneTask(String),
    ComputerTask(String),
    Run(String),
}

/// What ended while its thread was in a turn: thread → what ended, in the order it ended.
#[derive(Default)]
pub struct Queue(std::sync::Mutex<std::collections::HashMap<String, Vec<Ended>>>);

impl Queue {
    pub fn pending(&self, tid: &str) -> bool {
        self.0
            .lock()
            .unwrap()
            .get(tid)
            .is_some_and(|ids| !ids.is_empty())
    }

    pub fn push(&self, tid: &str, ended: Ended) {
        self.0
            .lock()
            .unwrap()
            .entry(tid.to_string())
            .or_default()
            .push(ended);
    }

    /// Everything waiting in the thread, emptied.
    pub fn take(&self, tid: &str) -> Vec<Ended> {
        self.0.lock().unwrap().remove(tid).unwrap_or_default()
    }

    /// What was taken but could not be woken for yet: back in front of what ended since.
    pub fn put_back(&self, tid: &str, mut ended: Vec<Ended>) {
        let mut m = self.0.lock().unwrap();
        let later = m.remove(tid).unwrap_or_default();
        ended.extend(later);
        m.insert(tid.to_string(), ended);
    }
}

fn clip(s: &str, n: usize) -> String {
    if s.chars().count() <= n {
        s.to_string()
    } else {
        format!("{}…", s.chars().take(n).collect::<String>())
    }
}

/// Earlier steps may finish in separate wake-ups. Only count this user's current instruction.
pub fn completed_apps(store: &Store, thread: &str) -> anyhow::Result<Vec<String>> {
    let conn = store.conn();
    let mut query = conn.prepare(
        "SELECT DISTINCT app FROM errand WHERE thread_id=?1 AND origin='chat' AND status='done'
         AND app IS NOT NULL AND length(trim(result))>0
         AND created_at >= (SELECT max(at) FROM message WHERE thread_id=?1 AND role='user')",
    )?;
    Ok(query
        .query_map([thread], |row| row.get(0))?
        .collect::<Result<Vec<_>, _>>()?)
}

/// What the 对话 is told when a task it started ends (data for the model, not words of the user).
pub fn note(e: &PhoneTask) -> Value {
    let steps: Vec<&String> = e
        .steps
        .iter()
        .rev()
        .take(12)
        .collect::<Vec<_>>()
        .into_iter()
        .rev()
        .collect();
    let read_collection = e.is_read_collection();
    let limit = if read_collection || e.result.as_deref().is_some_and(|r| r.contains("逐屏记录 "))
    {
        16000
    } else {
        4000
    };
    json!({
        "errandId": e.id,
        "status": e.status,
        "goal": e.goal,
        "readCollection": read_collection,
        "result": e.result.as_deref().map(|r| clip(r, limit)),
        "nextOffset": e.result.as_deref().and_then(|r| (r.chars().count() > limit).then_some(limit)),
        "question": e.question.as_ref(),
        "error": e.error.as_deref().map(crate::phone_task::plain_failure),
        // What it last knew about the screen: a task that failed may still have found what was asked (use it before looking again).
        "lastSeen": if e.status == "done" { Vec::new() } else { crate::phone_task::last_seen(e) },
        "steps": steps,
        "costCny": e.cost_cny,
    })
}

/// A skill run the 对话 started has ended: whose it is, what it cost, and what the 对话 is told.
pub struct RunEnd {
    pub thread_id: String,
    pub cost_cny: f64,
    pub note: Value,
}

/// What a skill run came to, for the 对话 that started it. `None`: not a run of a thread, or not over.
///
/// A skill only goes through its fixed steps, so what it says it did is not proof that the phone
/// ended up where the user wanted. The note therefore carries what the user was already told
/// (`toldUser`, the message the run left in the thread) next to the phone's name: the 对话 is asked
/// to look at the screen itself (`phone_screen`) before it says the thing is done.
pub fn run_end(store: &Store, run_id: &str) -> Result<Option<RunEnd>> {
    let conn = store.conn();
    let row = conn
        .query_row(
            "SELECT r.thread_id, r.skill_id, r.status, r.error, r.phone_id, COALESCE(p.name, r.phone_id), r.cost_cny FROM run r LEFT JOIN phone p ON p.id = r.phone_id WHERE r.id=?1",
            params![run_id],
            |x| Ok((x.get::<_, Option<String>>(0)?, x.get::<_, String>(1)?, x.get::<_, String>(2)?, x.get::<_, Option<String>>(3)?, x.get::<_, String>(4)?, x.get::<_, String>(5)?, x.get::<_, f64>(6)?)),
        )
        .optional()?;
    let Some((Some(thread_id), skill_id, status, error, phone_id, phone, cost_cny)) = row else {
        return Ok(None);
    };
    if status != "done" && status != "failed" {
        return Ok(None);
    }
    let told: Option<String> = conn
        .query_row("SELECT text FROM message WHERE thread_id=?1 AND json_extract(refs, '$.runId')=?2 ORDER BY at DESC LIMIT 1", params![thread_id, run_id], |x| x.get(0))
        .optional()?;
    let note = json!({
        "kind": "skill_run",
        "runId": run_id,
        "skillId": skill_id,
        "status": status,
        "phone": phone,
        "phoneId": phone_id,
        "toldUser": told.map(|t| clip(&t, 2000)),
        "error": error.as_deref().map(crate::phone_task::plain_failure),
    });
    Ok(Some(RunEnd {
        thread_id,
        cost_cny,
        note,
    }))
}

#[cfg(test)]
mod tests {
    use super::*;

    fn settings(autowake: Value) -> Settings {
        let mut s = Settings::default();
        s.extra
            .insert("chat".into(), json!({ "autoWake": autowake }));
        s
    }

    #[test]
    fn the_chain_stops_by_turns_and_by_money_and_the_last_turn_is_marked() {
        let p = Policy::default();
        assert_eq!(decide(&p, 0, 0.0), Verdict::Wake { last: false });
        assert_eq!(decide(&p, 1, 0.5), Verdict::Wake { last: false });
        assert_eq!(decide(&p, 2, 0.5), Verdict::Wake { last: true });
        assert_eq!(decide(&p, 3, 0.5), Verdict::Depth);
        assert_eq!(decide(&p, 1, 2.0), Verdict::Cost);
        assert_eq!(
            decide(
                &Policy {
                    enabled: false,
                    ..p.clone()
                },
                0,
                0.0
            ),
            Verdict::Off
        );
        // A limit of one turn: the only turn is the last.
        assert_eq!(
            decide(&Policy { max_depth: 1, ..p }, 0, 0.0),
            Verdict::Wake { last: true }
        );
    }

    #[test]
    fn a_setting_out_of_range_does_not_switch_the_limits_off() {
        assert_eq!(
            Policy::from_settings(&Settings::default()),
            Policy::default()
        );
        let p = Policy::from_settings(&settings(
            json!({ "maxDepth": 0, "maxCostCny": -1, "enabled": "yes" }),
        ));
        assert_eq!(p, Policy::default());
        let p = Policy::from_settings(&settings(
            json!({ "maxDepth": 5, "maxCostCny": 0.5, "enabled": false }),
        ));
        assert_eq!(
            p,
            Policy {
                enabled: false,
                max_depth: 5,
                max_cost_cny: 0.5
            }
        );
        assert_eq!(
            Policy::from_settings(&settings(json!({ "maxDepth": 99 }))).max_depth,
            DEFAULT_MAX_DEPTH
        );
    }

    #[test]
    fn the_chain_counts_turns_and_money_and_the_user_starts_it_over() {
        let s = Store::memory().unwrap();
        let t = crate::chat::new_thread(&s, "t", &[]).unwrap();
        assert_eq!(state(&s, &t).unwrap(), (0, 0.0));
        add_cost(&s, &t, 0.3).unwrap();
        bump(&s, &t, 0.1).unwrap();
        bump(&s, &t, 0.1).unwrap();
        let (d, c) = state(&s, &t).unwrap();
        assert_eq!(d, 2);
        assert!((c - 0.5).abs() < 1e-9, "{c}");
        reset(&s, &t).unwrap();
        assert_eq!(state(&s, &t).unwrap(), (0, 0.0));
        // A thread that is gone has no chain.
        assert_eq!(state(&s, "nope").unwrap(), (0, 0.0));
    }

    #[test]
    fn what_the_chain_says_when_it_stops() {
        assert!(
            stopped_text(Verdict::Depth, 3, 0.4)
                .unwrap()
                .contains("3 轮")
        );
        assert!(
            stopped_text(Verdict::Cost, 1, 2.1)
                .unwrap()
                .contains("¥2.10")
        );
        assert_eq!(stopped_text(Verdict::Off, 0, 0.0), None);
        assert_eq!(stopped_text(Verdict::Wake { last: false }, 0, 0.0), None);
    }
}

#[cfg(test)]
mod turn_tests {
    use super::*;

    #[test]
    fn loops_own_turn_waits_for_a_quiet_thread_and_the_users_turns_nest() {
        let t = Turns::default();
        assert!(!t.busy("a"));
        t.begin("a");
        // The user's turn is going: Loop's own must wait. Another thread is not in the way.
        assert!(!t.try_begin("a"));
        assert!(t.try_begin("b"));
        // A second user turn on the same thread: the thread stays busy until both are over.
        t.begin("a");
        t.end("a");
        assert!(t.busy("a") && !t.try_begin("a"));
        t.end("a");
        assert!(!t.busy("a"));
        assert!(t.try_begin("a"), "quiet again");
        // And now Loop's own turn blocks the next one of its own, until it is over.
        assert!(!t.try_begin("a"));
        t.end("a");
        assert!(t.try_begin("a"));
    }

    #[test]
    fn ending_a_turn_that_was_never_begun_leaves_nothing_behind() {
        let t = Turns::default();
        t.end("a");
        t.end("a");
        assert!(!t.busy("a"));
        assert!(t.try_begin("a"), "no negative count to wait out");
    }

    #[test]
    fn tasks_and_runs_that_ended_meanwhile_are_woken_for_together_in_the_order_they_ended() {
        let (e1, e2, r1) = (
            Ended::PhoneTask("e1".into()),
            Ended::PhoneTask("e2".into()),
            Ended::Run("r1".into()),
        );
        let q = Queue::default();
        q.push("a", e1.clone());
        q.push("a", r1.clone());
        q.push("b", e2.clone());
        let first = q.take("a");
        assert_eq!(first, vec![e1.clone(), r1.clone()]);
        assert!(q.take("a").is_empty(), "taken means gone");
        // Could not be woken for yet; one more ended meanwhile: the older ones stay in front.
        q.push("a", e2.clone());
        q.put_back("a", first);
        assert_eq!(q.take("a"), vec![e1, r1, e2.clone()]);
        assert_eq!(q.take("b"), vec![e2]);
    }

    fn run_env() -> (Store, String) {
        let s = Store::memory().unwrap();
        s.ensure_dev_phone("B").unwrap();
        let t = crate::chat::new_thread(&s, "t", &[]).unwrap();
        (s, t)
    }

    #[test]
    fn completed_apps_require_this_instruction_and_real_results() -> Result<()> {
        let (s, tid) = run_env();
        crate::chat::add_message(&s, &tid, "user", "打开两个应用", &Value::Null)?;
        let id = crate::phone_task::create_from_chat(
            &s,
            &tid,
            None,
            "B",
            "打开应用",
            Some("a"),
            "",
            false,
        )?;
        assert!(completed_apps(&s, &tid)?.is_empty());
        crate::phone_task::record_engine_run(
            &s,
            &id,
            &[],
            "done",
            Some("已到首页".into()),
            None,
            0.,
        )?;
        assert_eq!(completed_apps(&s, &tid)?, ["a"]);
        s.conn().execute("UPDATE errand SET created_at=0", [])?;
        assert!(completed_apps(&s, &tid)?.is_empty());
        Ok(())
    }

    fn insert_run(s: &Store, id: &str, status: &str, thread: Option<&str>) {
        s.conn()
            .execute(
                "INSERT INTO run(id, phone_id, skill_id, skill_version, priority, status, thread_id, error, cost_cny) VALUES (?1, 'B', 'mine.x', 1, 0, ?2, ?3, ?4, 0.02)",
                params![id, status, thread, if status == "failed" { Some("steps[2]: 没找到搜索框") } else { None }],
            )
            .unwrap();
    }

    #[test]
    fn a_skill_run_that_ended_carries_what_the_user_was_told() {
        let (s, t) = run_env();
        insert_run(&s, "run1", "done", Some(&t));
        crate::chat::add_message(
            &s,
            &t,
            "loop",
            "「搜一下」跑完了：每一步都执行完了，但这条流程没有读取任何结果",
            &json!({ "kind": "skill_run", "runId": "run1" }),
        )
        .unwrap();
        // Another run's message in the same thread is not this one's.
        crate::chat::add_message(
            &s,
            &t,
            "loop",
            "别的运行说的话",
            &json!({ "kind": "skill_run", "runId": "run0" }),
        )
        .unwrap();
        let end = run_end(&s, "run1").unwrap().unwrap();
        assert_eq!(end.thread_id, t);
        assert!((end.cost_cny - 0.02).abs() < 1e-9);
        assert_eq!(end.note["kind"], "skill_run");
        assert_eq!(end.note["status"], "done");
        assert_eq!(end.note["phoneId"], "B");
        assert!(
            end.note["toldUser"]
                .as_str()
                .unwrap()
                .contains("没有读取任何结果"),
            "{}",
            end.note
        );
    }

    #[test]
    fn a_failed_run_says_why_and_runs_that_are_not_the_threads_or_not_over_wake_nobody() {
        let (s, t) = run_env();
        insert_run(&s, "bad", "failed", Some(&t));
        let end = run_end(&s, "bad").unwrap().unwrap();
        assert_eq!(
            (end.note["status"].as_str(), end.note["error"].as_str()),
            (Some("failed"), Some("steps[2]: 没找到搜索框"))
        );
        assert!(
            end.note["toldUser"].is_null(),
            "nothing was said in the thread"
        );
        // Scheduled work has no thread; a run that is going, or that does not exist, is not over.
        insert_run(&s, "sched", "done", None);
        insert_run(&s, "going", "running", Some(&t));
        assert!(run_end(&s, "sched").unwrap().is_none());
        assert!(run_end(&s, "going").unwrap().is_none());
        assert!(run_end(&s, "nope").unwrap().is_none());
    }
}
