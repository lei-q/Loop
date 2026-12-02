//! 自动再唤醒: a phone task the 对话 started ends, and the 对话 gets one more turn to go on with
//! the result (search, then tidy up, then post). How far it may go by itself is limited here, not
//! left to the prompt: a number of turns, an amount of money, and nothing the user did not start.
//!
//! The chain is what happened since the user last spoke: `thread.wake_depth` turns and
//! `thread.wake_cost` yuan (tasks and turns together). Any message from the user starts it over.

use crate::Store;
use crate::errand::Errand;
use crate::settings::Settings;
use anyhow::Result;
use rusqlite::params;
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
        Policy { enabled: true, max_depth: DEFAULT_MAX_DEPTH, max_cost_cny: DEFAULT_MAX_COST_CNY }
    }
}

impl Policy {
    /// `settings.json` → `chat.autoWake: { enabled, maxDepth, maxCostCny }`. Anything missing or
    /// out of range takes the default: a typo must not switch the limits off.
    pub fn from_settings(s: &Settings) -> Policy {
        let d = Policy::default();
        let Some(w) = s.extra.get("chat").and_then(|c| c.get("autoWake")) else { return d };
        Policy {
            enabled: w.get("enabled").and_then(Value::as_bool).unwrap_or(d.enabled),
            max_depth: w.get("maxDepth").and_then(Value::as_u64).filter(|n| (1..=10).contains(n)).map(|n| n as u32).unwrap_or(d.max_depth),
            max_cost_cny: w.get("maxCostCny").and_then(Value::as_f64).filter(|c| *c > 0.0 && c.is_finite()).unwrap_or(d.max_cost_cny),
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
        Verdict::Wake { last: depth + 1 >= p.max_depth }
    }
}

/// What to tell the user when the chain stops by itself (nothing when it was switched off).
pub fn stopped_text(v: Verdict, depth: u32, cost_cny: f64) -> Option<String> {
    match v {
        Verdict::Depth => Some(format!("我已经连续自己处理了 {depth} 轮（累计 ¥{cost_cny:.2}），先停在这里。要接着做，跟我说一声。")),
        Verdict::Cost => Some(format!("这一串事已经花了 ¥{cost_cny:.2}，到上限了，先停在这里。要接着做，跟我说一声。")),
        _ => None,
    }
}

/// `(turns, yuan)` of the chain so far.
pub fn state(store: &Store, thread_id: &str) -> Result<(u32, f64)> {
    Ok(store
        .conn()
        .query_row("SELECT wake_depth, wake_cost FROM thread WHERE id=?1", params![thread_id], |r| Ok((r.get::<_, u32>(0)?, r.get::<_, f64>(1)?)))
        .unwrap_or((0, 0.0)))
}

/// A turn was taken by itself: one more in the chain, and what it cost.
pub fn bump(store: &Store, thread_id: &str, cost_cny: f64) -> Result<()> {
    store.conn().execute("UPDATE thread SET wake_depth = wake_depth + 1, wake_cost = wake_cost + ?2 WHERE id=?1", params![thread_id, cost_cny])?;
    Ok(())
}

/// Money spent in the chain that was not a turn (a phone task).
pub fn add_cost(store: &Store, thread_id: &str, cost_cny: f64) -> Result<()> {
    store.conn().execute("UPDATE thread SET wake_cost = wake_cost + ?2 WHERE id=?1", params![thread_id, cost_cny])?;
    Ok(())
}

/// The user spoke: the chain starts over.
pub fn reset(store: &Store, thread_id: &str) -> Result<()> {
    store.conn().execute("UPDATE thread SET wake_depth = 0, wake_cost = 0 WHERE id=?1", params![thread_id])?;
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

/// Tasks that ended while their thread was in a turn: thread → errand ids, in the order they ended.
#[derive(Default)]
pub struct Queue(std::sync::Mutex<std::collections::HashMap<String, Vec<String>>>);

impl Queue {
    pub fn push(&self, tid: &str, errand_id: String) {
        self.0.lock().unwrap().entry(tid.to_string()).or_default().push(errand_id);
    }

    /// Everything waiting in the thread, emptied.
    pub fn take(&self, tid: &str) -> Vec<String> {
        self.0.lock().unwrap().remove(tid).unwrap_or_default()
    }

    /// What was taken but could not be woken for yet: back in front of what ended since.
    pub fn put_back(&self, tid: &str, mut ids: Vec<String>) {
        let mut m = self.0.lock().unwrap();
        let later = m.remove(tid).unwrap_or_default();
        ids.extend(later);
        m.insert(tid.to_string(), ids);
    }
}

fn clip(s: &str, n: usize) -> String {
    if s.chars().count() <= n { s.to_string() } else { format!("{}…", s.chars().take(n).collect::<String>()) }
}

/// What the 对话 is told when a task it started ends (data for the model, not words of the user).
pub fn note(e: &Errand) -> Value {
    let steps: Vec<&String> = e.steps.iter().rev().take(12).collect::<Vec<_>>().into_iter().rev().collect();
    json!({
        "errandId": e.id,
        "status": e.status,
        "goal": e.goal,
        "result": e.result.as_deref().map(|r| clip(r, 4000)),
        "error": e.error,
        "steps": steps,
        "costCny": e.cost_cny,
    })
}

#[cfg(test)]
mod tests {
    use super::*;

    fn settings(autowake: Value) -> Settings {
        let mut s = Settings::default();
        s.extra.insert("chat".into(), json!({ "autoWake": autowake }));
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
        assert_eq!(decide(&Policy { enabled: false, ..p.clone() }, 0, 0.0), Verdict::Off);
        // A limit of one turn: the only turn is the last.
        assert_eq!(decide(&Policy { max_depth: 1, ..p }, 0, 0.0), Verdict::Wake { last: true });
    }

    #[test]
    fn a_setting_out_of_range_does_not_switch_the_limits_off() {
        assert_eq!(Policy::from_settings(&Settings::default()), Policy::default());
        let p = Policy::from_settings(&settings(json!({ "maxDepth": 0, "maxCostCny": -1, "enabled": "yes" })));
        assert_eq!(p, Policy::default());
        let p = Policy::from_settings(&settings(json!({ "maxDepth": 5, "maxCostCny": 0.5, "enabled": false })));
        assert_eq!(p, Policy { enabled: false, max_depth: 5, max_cost_cny: 0.5 });
        assert_eq!(Policy::from_settings(&settings(json!({ "maxDepth": 99 }))).max_depth, DEFAULT_MAX_DEPTH);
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
        assert!(stopped_text(Verdict::Depth, 3, 0.4).unwrap().contains("3 轮"));
        assert!(stopped_text(Verdict::Cost, 1, 2.1).unwrap().contains("¥2.10"));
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
    fn tasks_that_ended_meanwhile_are_woken_for_together_in_the_order_they_ended() {
        let q = Queue::default();
        q.push("a", "e1".into());
        q.push("a", "e2".into());
        q.push("b", "e9".into());
        let first = q.take("a");
        assert_eq!(first, vec!["e1", "e2"]);
        assert!(q.take("a").is_empty(), "taken means gone");
        // Could not be woken for yet; one more ended meanwhile: the older ones stay in front.
        q.push("a", "e3".into());
        q.put_back("a", first);
        assert_eq!(q.take("a"), vec!["e1", "e2", "e3"]);
        assert_eq!(q.take("b"), vec!["e9"]);
    }
}
