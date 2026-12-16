//! App 经验库: how to get around in each app, learned from errands Loop did.
//!
//! After an errand ends, the model reads what was done (steps, what each changed, the outcome)
//! and writes 0–3 short notes per app ("字体大小：Settings → Display → Display size and text").
//! They are memories with `scope = app`, `subject = <package>`, `source = loop`, active at once:
//! the user decided (2026-11-25) that these need no yes, results keep them honest instead.
//!
//! - **Use**: the first time an errand gets into an app, the notes that fit its goal go to the model with that step
//!   ([`for_task`]). Fit comes first, not how well a note did before: ranking by results alone lets the notes that
//!   did well crowd out every new one for good (2026-12-04: nine of seventeen notes for one app had never been shown).
//! - **Results**: every errand that was shown a note counts for it (`meta.ok` / `meta.fail`), but only when its end says
//!   something about the note ([`outcome`]). A phone that could not be read or reached, a model or adb error, a stop by
//!   the user say nothing about it. A note that was there for [`BAD_AFTER`] failures and more failures than
//!   successes is archived.
//! - **Replacing**: a new note may say it replaces an old one (the old one was wrong or out of
//!   date); the old one is archived, with the reason in its history.
//! - **Tidying**: duplicates are merged by the daily tidy-up (`dream`), which reads these notes with the rest of
//!   memory. Not here by comparing texts: two notes about different things can look more alike than two about one.

use crate::memory::{self, Mem, NewMemory, Scope};
use crate::store::Store;
use anyhow::Result;
use rusqlite::{OptionalExtension, params};
use serde::Deserialize;
use serde_json::{Value, json};
use std::collections::{HashMap, HashSet};

/// Characters of notes handed to the model per app at most (what does not fit is not handed over).
pub const NOTES_BUDGET: usize = 1200;
/// Of those, places kept for notes nobody has been shown yet: a new note gets its first chance to earn a score.
const TRIAL_SLOTS: usize = 2;
/// Failures (with more failures than successes) after which a note is taken out of use.
pub const BAD_AFTER: i64 = 2;
/// Notes learned from one errand at most.
pub const MAX_NEW: usize = 3;
/// Notes per app the model is shown when it learns, so that it does not write down what is already there.
const KNOWN_MAX: usize = 40;
/// Ends that are the notes' to answer for: the task went round in circles with what it was told.
const STUCK: [&str; 2] = ["反复做同一个动作", "来回试了很多次"];

fn score(m: &Mem) -> i64 {
    m.meta["ok"].as_i64().unwrap_or(0) - m.meta["fail"].as_i64().unwrap_or(0)
}

/// Every note in use for an app, best first.
pub fn for_app(store: &Store, package: &str) -> Result<Vec<Mem>> {
    let mut v: Vec<Mem> = memory::list(store, Scope::App, &["active"])?
        .into_iter()
        .filter(|m| m.subject.as_deref() == Some(package))
        .collect();
    v.sort_by(|a, b| {
        score(b)
            .cmp(&score(a))
            .then(b.updated_at.cmp(&a.updated_at))
    });
    Ok(v)
}

/// The neighbouring pairs of letters / characters of a text, without spaces and punctuation: enough to see that
/// 「清理缓存」 is what both a goal and a playbook are about, without cutting Chinese into words (`playbook`). Notes and
/// preferences are matched by `retrieval` instead.
pub(crate) fn pairs(t: &str) -> HashSet<(char, char)> {
    let c: Vec<char> = t
        .chars()
        .filter(|c| c.is_alphanumeric())
        .flat_map(char::to_lowercase)
        .collect();
    c.windows(2).map(|w| (w[0], w[1])).collect()
}

/// What a note takes up in what the model reads: its text, its topic and the line's number.
fn cost(m: &Mem) -> usize {
    m.text.chars().count()
        + m.meta["topic"]
            .as_str()
            .map_or(0, |t| t.chars().count() + 3)
        + 6
}

/// The notes an errand gets on its first step in an app: all of them while they fit [`NOTES_BUDGET`], else — best first —
/// those that fit the goal best (`retrieval::rank`: what the note says, its topic and the questions it was written to
/// answer, weighted by how well notes did), [`TRIAL_SLOTS`] places kept for notes nobody has been shown yet.
pub fn for_task(store: &Store, package: &str, goal: &str) -> Result<Vec<Mem>> {
    Ok(pick(
        for_app(store, package)?,
        goal,
        NOTES_BUDGET,
        crate::runlog::now_ms(),
    ))
}

pub(crate) fn pick(all: Vec<Mem>, goal: &str, budget: usize, now: i64) -> Vec<Mem> {
    if all.iter().map(cost).sum::<usize>() <= budget {
        return all;
    }
    let ranked = crate::retrieval::rank(goal, &all, now);
    let mut chosen = vec![false; all.len()];
    let mut left = budget;
    let mut fresh: Vec<usize> = (0..all.len()).filter(|i| all[*i].hits == 0).collect();
    fresh.sort_by_key(|i| std::cmp::Reverse(all[*i].created_at));
    let trial = fresh.into_iter().take(TRIAL_SLOTS);
    for i in trial.chain(ranked.iter().map(|(i, _)| *i)) {
        let c = cost(&all[i]);
        if !chosen[i] && c <= left {
            chosen[i] = true;
            left -= c;
        }
    }
    let mut slots: Vec<Option<Mem>> = all.into_iter().map(Some).collect();
    ranked
        .into_iter()
        .filter(|(i, _)| chosen[*i])
        .filter_map(|(i, _)| slots[i].take())
        .collect()
}

/// What the model is told is already kept, so it does not write it again: every note in use for these apps (not only
/// the few an errand was shown).
pub fn known(store: &Store, apps: &[String]) -> Result<Vec<Value>> {
    let mut out = vec![];
    for a in apps {
        for m in for_app(store, a)?.into_iter().take(KNOWN_MAX) {
            out.push(
                json!({ "id": m.id, "app": m.subject, "topic": m.meta["topic"], "text": m.text }),
            );
        }
    }
    Ok(out)
}

/// The notes as the model gets them, with the warning that apps change.
pub fn note_text(package: &str, notes: &[Mem]) -> String {
    let lines: Vec<String> = notes
        .iter()
        .enumerate()
        .map(|(i, m)| match m.meta["topic"].as_str() {
            Some(t) => format!("{}. [{t}] {}", i + 1, m.text),
            None => format!("{}. {}", i + 1, m.text),
        })
        .collect();
    format!(
        "关于 {package} 的经验（以前办事时记下的；App 可能更新过，和屏幕对不上时以屏幕为准）：\n{}",
        lines.join("\n")
    )
}

/// What an errand's end says about the notes it was shown: `Some(true)` it worked; `Some(false)` it failed in a way the
/// notes may be to blame for (the task went round in circles, or gave up on its own); `None` nothing: the phone could
/// not be read or reached, the model or adb failed, the steps ran out, the user stopped it. Counting those against
/// the notes took one out of use for three dead dumps of the screen and marked eight others for it.
pub fn outcome(status: &str, error: Option<&str>, history: &[Value]) -> Option<bool> {
    match status {
        "done" => Some(true),
        "failed" => {
            let stuck = error.is_some_and(|e| STUCK.iter().any(|p| e.starts_with(p)));
            let gave_up = history
                .last()
                .is_some_and(|h| h["action"]["kind"] == "give_up");
            (stuck || gave_up).then_some(false)
        }
        _ => None,
    }
}

/// Count an errand's outcome for every note it was shown. Returns the notes taken out of use.
pub fn record_outcome(store: &Store, ids: &[String], ok: bool) -> Result<Vec<String>> {
    let field = if ok { "$.ok" } else { "$.fail" };
    let mut retired = vec![];
    for id in ids {
        store.conn().execute(
            &format!("UPDATE memory SET meta = json_set(meta, '{field}', coalesce(json_extract(meta, '{field}'), 0) + 1) WHERE id=?1 AND scope='app'"),
            params![id],
        )?;
        let Some(m) = memory::get(store, id)? else {
            continue;
        };
        let (good, bad) = (
            m.meta["ok"].as_i64().unwrap_or(0),
            m.meta["fail"].as_i64().unwrap_or(0),
        );
        if m.status == "active" && bad >= BAD_AFTER && bad > good {
            memory::set_status(
                store,
                id,
                "archived",
                "rule",
                &format!("用到它的事 {bad} 次没办成、{good} 次办成，先不用了"),
                None,
            )?;
            retired.push(id.clone());
        }
    }
    Ok(retired)
}

/// Every note's counters again, from the errands that were shown it, by [`outcome`]. It repairs what the counting
/// before it wrote: a failure of any cause counted against every note the errand had been shown. A note no stored
/// errand shows is left as it is. A note the old counting took out of use comes back when the new one would keep it.
/// Returns (notes whose counters changed, notes put back).
pub fn recount(store: &Store) -> Result<(usize, usize)> {
    let rows: Vec<(String, Option<String>, String)> = {
        let c = store.conn();
        let mut st = c.prepare(
            "SELECT status, error, history FROM errand WHERE status IN ('done', 'failed')",
        )?;
        let v = st
            .query_map([], |r| Ok((r.get(0)?, r.get(1)?, r.get(2)?)))?
            .collect::<Result<_, _>>()?;
        v
    };
    let mut counts: HashMap<String, (i64, i64)> = HashMap::new();
    for (status, error, history) in rows {
        let Ok(h) = serde_json::from_str::<Vec<Value>>(&history) else {
            continue;
        };
        let result = outcome(&status, error.as_deref(), &h);
        for item in h.iter().filter(|x| x["action"]["kind"] == "app_notes") {
            for id in item["notes"]
                .as_array()
                .into_iter()
                .flatten()
                .filter_map(Value::as_str)
            {
                let n = counts.entry(id.to_string()).or_default();
                match result {
                    Some(true) => n.0 += 1,
                    Some(false) => n.1 += 1,
                    None => {}
                }
            }
        }
    }
    let (mut changed, mut back) = (0, 0);
    for (id, (ok, fail)) in counts {
        let Some(m) = memory::get(store, &id)? else {
            continue;
        };
        if m.scope != "app" {
            continue;
        }
        if m.meta["ok"].as_i64().unwrap_or(0) != ok || m.meta["fail"].as_i64().unwrap_or(0) != fail
        {
            store.conn().execute(
                "UPDATE memory SET meta = json_set(meta, '$.ok', ?2, '$.fail', ?3) WHERE id=?1",
                params![id, ok, fail],
            )?;
            changed += 1;
        }
        if m.status == "archived" && !(fail >= BAD_AFTER && fail > ok) {
            let by_results = memory::history(store, &id)?
                .last()
                .is_some_and(|(_, by, op, why)| {
                    by == "rule" && op == "status" && why.contains("没办成")
                });
            if by_results {
                memory::set_status(
                    store,
                    &id,
                    "active",
                    "rule",
                    "重新数过：那几次没办成不是它的缘故（手机读不到、连不上这类），恢复使用",
                    None,
                )?;
                back += 1;
            }
        }
    }
    Ok((changed, back))
}

/// [`recount`] once per database: it repairs what the old counting wrote, nothing new needs it.
pub fn recount_once(store: &Store) -> Result<Option<(usize, usize)>> {
    const KEY: &str = "appnotes_recount_v1";
    let done: Option<String> = store
        .conn()
        .query_row(
            "SELECT value FROM setting WHERE key=?1",
            params![KEY],
            |r| r.get(0),
        )
        .optional()?;
    if done.is_some() {
        return Ok(None);
    }
    let r = recount(store)?;
    store.conn().execute(
        "INSERT INTO setting(key, value) VALUES (?1, '1')",
        params![KEY],
    )?;
    Ok(Some(r))
}

/// One note the model learned.
#[derive(Debug, Clone, Deserialize)]
pub struct Lesson {
    pub app: String,
    pub text: String,
    /// The feature or page it is about ("搜索", "清理缓存"): a note is found by what an errand is for.
    #[serde(default)]
    pub topic: Option<String>,
    #[serde(default)]
    pub replaces: Option<String>,
    /// Other ways an errand may ask for what it is about ("点奶茶" for a note about 喜茶): the note is found by them too.
    #[serde(default)]
    pub aliases: Vec<String>,
}

/// Keep what an errand taught. Only apps the errand was in (`apps`) count; a note may replace one
/// of that app's notes. Returns the ids written.
pub fn learn(
    store: &Store,
    errand_id: &str,
    goal: &str,
    apps: &[String],
    lessons: &[Lesson],
) -> Result<Vec<String>> {
    let mut out = vec![];
    for l in lessons.iter().take(MAX_NEW) {
        let text = l.text.trim();
        if text.is_empty() || text.chars().count() > 120 || !apps.iter().any(|a| a == &l.app) {
            continue;
        }
        let topic = l
            .topic
            .as_deref()
            .map(str::trim)
            .filter(|t| !t.is_empty() && t.chars().count() <= 10);
        let aliases = memory::clean_aliases(&l.aliases);
        let added = memory::add_new(
            store,
            &NewMemory {
                scope: Scope::App,
                subject: Some(&l.app),
                kind: "lesson",
                source: "loop",
                status: "active",
                text,
                meta: json!({ "errand": errand_id, "goal": goal, "ok": 0, "fail": 0, "topic": topic, "aliases": aliases }),
                ..Default::default()
            },
            "loop",
            &format!("办「{}」时学到的", crate::phone_task::clip_goal(goal)),
        )?;
        if added.existing.is_some() {
            continue;
        }
        if let Some(old) = l
            .replaces
            .as_deref()
            .and_then(|r| memory::get(store, r).ok().flatten())
        {
            if old.scope == "app"
                && old.subject.as_deref() == Some(l.app.as_str())
                && old.status == "active"
                && old.id != added.id
            {
                memory::set_status(
                    store,
                    &old.id,
                    "archived",
                    "loop",
                    &format!("换成了新的经验：{text}"),
                    None,
                )?;
            }
        }
        out.push(added.id);
    }
    Ok(out)
}

#[cfg(test)]
mod tests {
    use super::*;

    fn note(store: &Store, app: &str, text: &str) -> String {
        learn(
            store,
            "e0",
            "g",
            &[String::from(app)],
            &[Lesson {
                app: app.into(),
                text: text.into(),
                topic: None,
                replaces: None,
                aliases: vec![],
            }],
        )
        .unwrap()
        .remove(0)
    }

    #[test]
    fn learned_notes_are_in_use_at_once_and_only_for_apps_the_errand_was_in() {
        let s = Store::memory().unwrap();
        let apps = vec!["com.android.settings".to_string()];
        let ids = learn(
            &s,
            "e1",
            "把字体调大",
            &apps,
            &[
                Lesson {
                    app: "com.android.settings".into(),
                    text: "字体大小：Display → Display size and text".into(),
                    topic: Some("字体".into()),
                    replaces: None,
                    aliases: vec![],
                },
                Lesson {
                    app: "com.other".into(),
                    text: "不该记".into(),
                    topic: None,
                    replaces: None,
                    aliases: vec![],
                },
                Lesson {
                    app: "com.android.settings".into(),
                    text: "  ".into(),
                    topic: None,
                    replaces: None,
                    aliases: vec![],
                },
            ],
        )
        .unwrap();
        assert_eq!(ids.len(), 1);
        let got = for_app(&s, "com.android.settings").unwrap();
        assert_eq!(got.len(), 1);
        assert_eq!(got[0].status, "active");
        assert_eq!(got[0].source, "loop");
        assert_eq!(got[0].meta["errand"], "e1");
        assert!(for_app(&s, "com.other").unwrap().is_empty());
        // The same again: not written twice.
        assert!(
            learn(
                &s,
                "e2",
                "g",
                &apps,
                &[Lesson {
                    app: "com.android.settings".into(),
                    text: "字体大小：Display → Display size and text".into(),
                    topic: None,
                    replaces: None,
                    aliases: vec![]
                }]
            )
            .unwrap()
            .is_empty()
        );
        let t = note_text("com.android.settings", &got);
        assert!(
            t.contains("以屏幕为准") && t.contains("1. [字体] 字体大小"),
            "{t}"
        );
    }

    #[test]
    fn a_new_note_can_replace_an_old_one_of_the_same_app() {
        let s = Store::memory().unwrap();
        let old = note(&s, "com.android.deskclock", "闹钟名字在 Label 里");
        let other = note(&s, "com.android.settings", "搜索设置更快");
        let apps = vec!["com.android.deskclock".to_string()];
        learn(
            &s,
            "e3",
            "g",
            &apps,
            &[Lesson {
                app: "com.android.deskclock".into(),
                text: "闹钟名字在 Label 里，输完点 OK 才会保存".into(),
                topic: None,
                replaces: Some(old.clone()),
                aliases: vec![],
            }],
        )
        .unwrap();
        // Contains the old text: a duplicate by the usual rule, so nothing written and nothing archived.
        assert_eq!(memory::get(&s, &old).unwrap().unwrap().status, "active");
        learn(
            &s,
            "e3",
            "g",
            &apps,
            &[Lesson {
                app: "com.android.deskclock".into(),
                text: "改闹钟名字：点 Label，输完点 OK".into(),
                topic: None,
                replaces: Some(old.clone()),
                aliases: vec![],
            }],
        )
        .unwrap();
        assert_eq!(memory::get(&s, &old).unwrap().unwrap().status, "archived");
        // Can't reach into another app's notes.
        learn(
            &s,
            "e4",
            "g",
            &apps,
            &[Lesson {
                app: "com.android.deskclock".into(),
                text: "计时器在 Timer 页".into(),
                topic: None,
                replaces: Some(other.clone()),
                aliases: vec![],
            }],
        )
        .unwrap();
        assert_eq!(memory::get(&s, &other).unwrap().unwrap().status, "active");
    }

    #[test]
    fn results_rank_notes_and_retire_the_ones_that_mislead() {
        let s = Store::memory().unwrap();
        let good = note(&s, "p", "好经验");
        let bad = note(&s, "p", "坏经验");
        record_outcome(&s, &[good.clone()], true).unwrap();
        assert_eq!(
            for_app(&s, "p").unwrap()[0].id,
            good,
            "the one that worked comes first"
        );
        assert!(
            record_outcome(&s, &[bad.clone()], false)
                .unwrap()
                .is_empty(),
            "one failure is not enough"
        );
        assert_eq!(
            record_outcome(&s, &[bad.clone(), good.clone()], false).unwrap(),
            vec![bad.clone()]
        );
        assert_eq!(memory::get(&s, &bad).unwrap().unwrap().status, "archived");
        assert_eq!(
            memory::get(&s, &good).unwrap().unwrap().status,
            "active",
            "1 ok, 1 fail: still in use"
        );
        let why = memory::history(&s, &bad).unwrap();
        assert!(why.iter().any(|h| h.3.contains("没办成")), "{why:?}");
    }

    #[test]
    fn only_failures_the_notes_can_answer_for_count_against_them() {
        let gave_up = [json!({ "action": { "kind": "give_up" }, "result": "找不到入口" })];
        assert_eq!(outcome("done", None, &[]), Some(true));
        assert_eq!(
            outcome("failed", Some("反复做同一个动作，没有进展"), &[]),
            Some(false)
        );
        assert_eq!(
            outcome("failed", Some("来回试了很多次，还没办成"), &[]),
            Some(false)
        );
        assert_eq!(
            outcome("failed", Some("找不到入口"), &gave_up),
            Some(false),
            "the model gave up on its own"
        );
        // The phone, the link, the model, the budget, the user: nothing to say about a note.
        assert_eq!(
            outcome(
                "failed",
                Some("读不到手机界面：uiautomator dump timed out"),
                &[]
            ),
            None
        );
        assert_eq!(
            outcome("failed", Some("手机连不上了，等了一会儿也没有恢复"), &[]),
            None
        );
        assert_eq!(outcome("failed", Some("agent error: [...]"), &[]), None);
        assert_eq!(outcome("failed", Some("步数用完了，还没办完"), &[]), None);
        assert_eq!(outcome("stopped", None, &[]), None);
    }

    #[test]
    fn the_notes_that_fit_the_goal_come_first_and_a_new_one_gets_a_place() {
        let s = Store::memory().unwrap();
        let old: Vec<String> = [
            "登录弹窗点暂不",
            "首页底部第三个是消息",
            "右上角头像进个人页",
            "长按图标出菜单",
            "下滑刷新列表",
            "左滑返回上一页",
            "键盘弹出时先收起",
            "扫码入口在加号里",
        ]
        .iter()
        .map(|t| {
            let id = note(&s, "p", t);
            record_outcome(&s, &[id.clone()], true).unwrap();
            id
        })
        .collect();
        memory::touch(&s, &old).unwrap();
        let cache = note(&s, "p", "清理缓存：设置页下滑到底点清理缓存行");
        let fresh = note(&s, "p", "新来的：视频页上滑换下一个");
        let all = for_app(&s, "p").unwrap();
        let budget = 110;
        let got = pick(all, "在设置里把缓存清理掉", budget, crate::runlog::now_ms());
        assert!(
            got.iter().map(cost).sum::<usize>() <= budget && got.len() < 10,
            "the budget holds: {} notes",
            got.len()
        );
        assert_eq!(
            got[0].id, cache,
            "fits the goal, though it has no results yet"
        );
        assert!(
            got.iter().any(|m| m.id == fresh),
            "never shown, so it gets a trial place"
        );
        assert!(
            got.iter().any(|m| old.contains(&m.id)),
            "the rest by how well notes did"
        );
        // Everything fits: all of them, as they were.
        assert_eq!(for_task(&s, "nobody", "x").unwrap().len(), 0);
        let first = note(&s, "q", "只有一条");
        assert_eq!(for_task(&s, "q", "完全无关的事").unwrap()[0].id, first);
        assert_eq!(for_task(&s, "p", "在设置里把缓存清理掉").unwrap().len(), 10);
    }

    #[test]
    fn a_topic_is_kept_and_shown_to_the_model() {
        let s = Store::memory().unwrap();
        let apps = vec![String::from("p")];
        learn(
            &s,
            "e1",
            "g",
            &apps,
            &[Lesson {
                app: "p".into(),
                text: "下滑到底点清理缓存行".into(),
                topic: Some(" 清理缓存 ".into()),
                replaces: None,
                aliases: vec![],
            }],
        )
        .unwrap();
        learn(
            &s,
            "e1",
            "g",
            &apps,
            &[Lesson {
                app: "p".into(),
                text: "别的一条经验说点别的".into(),
                topic: Some("这个主题太长了不是一个功能名".into()),
                replaces: None,
                aliases: vec![],
            }],
        )
        .unwrap();
        let notes = for_app(&s, "p").unwrap();
        let topics: Vec<Option<&str>> = notes.iter().map(|m| m.meta["topic"].as_str()).collect();
        assert!(
            topics.contains(&Some("清理缓存")) && topics.contains(&None),
            "{topics:?}"
        );
        let k = known(&s, &apps).unwrap();
        assert_eq!(k.len(), 2);
        assert!(k.iter().all(|x| x["id"].is_string() && x["app"] == "p"));
    }

    #[test]
    fn what_the_model_says_a_note_may_be_asked_after_is_kept_cleaned_and_finds_it() {
        let s = Store::memory().unwrap();
        let apps = vec![String::from("p")];
        let aliases = vec![
            " 找店 ".into(),
            "点外卖".into(),
            "找店".into(),
            "".into(),
            "叫外卖".into(),
            "第四个".into(),
        ];
        learn(
            &s,
            "e1",
            "g",
            &apps,
            &[Lesson {
                app: "p".into(),
                text: "搜索店名后点进店，底部购物车结算".into(),
                topic: None,
                replaces: None,
                aliases,
            }],
        )
        .unwrap();
        let notes = for_app(&s, "p").unwrap();
        assert_eq!(
            notes[0].meta["aliases"],
            json!(["找店", "点外卖", "叫外卖"])
        );
        // The goal shares no word with the note's text, only with what it was written to answer. Room for one of the two.
        let other = note(&s, "p", "右上角头像进个人页");
        memory::touch(&s, &[notes[0].id.clone(), other]).unwrap();
        let got = pick(
            for_app(&s, "p").unwrap(),
            "帮我叫外卖",
            25,
            crate::runlog::now_ms(),
        );
        assert_eq!(
            got.iter().map(|m| m.id.as_str()).collect::<Vec<_>>(),
            [notes[0].id.as_str()]
        );
    }
}
