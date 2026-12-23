//! 办成过的事的做法：一件事办成时，留下它的目标和每一步的标签；下次办类似的事时，按目标找最像的一两次放进任务背景，
//! 让新手不用从头摸流程。
//!
//! - **写**：只在这件事真办成了才写（`appnotes::outcome` 说它办成了；摸索只读，不算），一次任务一条，跟着任务一起删。
//!   步骤是任务自己的「一步一句」标签，不再调模型；太长的留头和尾。
//! - **取**：目标和新目标够像（字对的重合，`retrieval::similarity`）才给，宁缺毋滥——一个不相干的例子比没有更糟；
//!   说了 App 的，只取在这个 App 里办的；同样的目标只给最新的一次。
//! - 同义说法（目标换了说法、字面对不上）这里不管：那要靠语义向量，等检索评测说明值得再加。

use crate::Store;
use crate::phone_task::PhoneTask;
use crate::retrieval;
use anyhow::Result;
use rusqlite::params;

/// Steps kept per errand at most: the first and the last ones when there were more.
pub const MAX_STEPS: usize = 12;
/// Labels are cut to this many characters.
const LABEL_MAX: usize = 30;
/// The newest traces looked through for a new task.
const LOOKED_AT: i64 = 300;
/// How alike two goals must be (`retrieval::similarity`) to hand the older one's way over.
const MIN_SIMILARITY: f64 = 0.4;

/// How an errand that worked was done.
#[derive(Debug, Clone, PartialEq)]
pub struct Trace {
    pub goal: String,
    /// The packages it worked in.
    pub apps: Vec<String>,
    pub steps: Vec<String>,
}

/// The step labels worth keeping: no empty ones or immediate repeats, each short, the first and last ones when too many.
fn kept_steps(steps: &[String]) -> Vec<String> {
    let mut v: Vec<String> = vec![];
    for s in steps.iter().map(|s| s.trim()) {
        if !s.is_empty() && v.last().is_none_or(|l| l != s) {
            v.push(s.chars().take(LABEL_MAX).collect());
        }
    }
    if v.len() > MAX_STEPS {
        let tail = v.split_off(v.len() - MAX_STEPS / 2);
        v.truncate(MAX_STEPS / 2);
        v.push(String::from("…"));
        v.extend(tail);
    }
    v
}

/// Keep how `e` was done, for an errand that worked, in `apps`. False when there is nothing worth keeping (it never got into
/// an app, or took fewer than two steps).
pub fn record(store: &Store, e: &PhoneTask, apps: &[String]) -> Result<bool> {
    let steps = kept_steps(&e.steps);
    if apps.is_empty() || steps.len() < 2 {
        return Ok(false);
    }
    store.conn().execute(
        "INSERT OR REPLACE INTO errand_trace(errand_id, goal, apps, steps, created_at) VALUES (?1, ?2, ?3, ?4, ?5)",
        params![e.id, e.goal, serde_json::to_string(apps)?, serde_json::to_string(&steps)?, crate::runlog::now_ms()],
    )?;
    Ok(true)
}

/// Up to `limit` earlier ways of doing a goal like this one, most alike first (newest first among equals). With `app`, only
/// those done in that app.
pub fn similar(store: &Store, goal: &str, app: Option<&str>, limit: usize) -> Result<Vec<Trace>> {
    similar_for(store, goal, app, limit, None)
}

/// A successful trace includes literal goals and step labels, not just generic gestures.
pub fn similar_for(
    store: &Store,
    goal: &str,
    app: Option<&str>,
    limit: usize,
    account: Option<&str>,
) -> Result<Vec<Trace>> {
    let c = store.conn();
    let mut st = c.prepare(
        "SELECT t.goal, t.apps, t.steps FROM errand_trace t
        JOIN errand e ON e.id=t.errand_id JOIN thread h ON h.id=e.thread_id
        WHERE coalesce(e.account_id,h.memory_account) IS ?2
        ORDER BY t.created_at DESC LIMIT ?1",
    )?;
    let rows: Vec<(String, String, String)> = st
        .query_map(params![LOOKED_AT, account], |r| {
            Ok((r.get(0)?, r.get(1)?, r.get(2)?))
        })?
        .collect::<Result<_, _>>()?;
    let mut alike: Vec<(f64, Trace)> = rows
        .into_iter()
        .filter_map(|(g, apps, steps)| {
            let apps: Vec<String> = serde_json::from_str(&apps).unwrap_or_default();
            if app.is_some_and(|a| !apps.iter().any(|x| x == a)) {
                return None;
            }
            let sim = retrieval::similarity(goal, &g);
            (sim >= MIN_SIMILARITY).then(|| {
                (
                    sim,
                    Trace {
                        goal: g,
                        apps,
                        steps: serde_json::from_str(&steps).unwrap_or_default(),
                    },
                )
            })
        })
        .collect();
    // Stable: among equals the newest stays first.
    alike.sort_by(|a, b| b.0.total_cmp(&a.0));
    let mut out: Vec<Trace> = vec![];
    for (_, t) in alike {
        if out.len() == limit {
            break;
        }
        if !out.iter().any(|o| o.goal == t.goal) {
            out.push(t);
        }
    }
    Ok(out)
}

#[cfg(test)]
mod tests {
    use super::*;

    fn labels(n: usize) -> Vec<String> {
        (1..=n).map(|i| format!("第{i}步")).collect()
    }

    #[test]
    fn steps_are_kept_short_without_repeats_and_with_their_beginning_and_end_when_there_are_many() {
        let long = format!("点「{}」", "很长".repeat(20));
        let v = kept_steps(&[
            " 打开小红书 ".into(),
            "".into(),
            "打开小红书".into(),
            long,
            "点「搜索」".into(),
        ]);
        assert_eq!(v.len(), 3, "{v:?}");
        assert_eq!(v[0], "打开小红书");
        assert_eq!(v[1].chars().count(), LABEL_MAX);
        let many = kept_steps(&labels(30));
        assert_eq!(many.len(), MAX_STEPS + 1);
        assert_eq!(
            (
                many[0].as_str(),
                many[MAX_STEPS / 2].as_str(),
                many[MAX_STEPS].as_str()
            ),
            ("第1步", "…", "第30步")
        );
        assert_eq!(
            kept_steps(&labels(MAX_STEPS)).len(),
            MAX_STEPS,
            "exactly as many as fit: nothing cut"
        );
    }
}
