//! App 经验库: how to get around in each app, learned from errands Loop did.
//!
//! After an errand ends, the model reads what was done (steps, what each changed, the outcome)
//! and writes 0–3 short notes per app ("字体大小：Settings → Display → Display size and text").
//! They are memories with `scope = app`, `subject = <package>`, `source = loop`, active at once:
//! the user decided (2026-11-25) that these need no yes, results keep them honest instead.
//!
//! - **Use**: the first time an errand gets into an app, its notes go to the model with that step.
//! - **Results**: every errand that was shown a note counts for it (`meta.ok` / `meta.fail`).
//!   A note that was there for [`BAD_AFTER`] failures and more failures than successes is archived.
//! - **Replacing**: a new note may say it replaces an old one (the old one was wrong or out of
//!   date); the old one is archived, with the reason in its history.

use crate::memory::{self, Mem, NewMemory, Scope};
use crate::store::Store;
use anyhow::Result;
use rusqlite::params;
use serde::Deserialize;
use serde_json::json;

/// Notes handed to the model per app at most (the ones that worked best first).
pub const MAX_PER_APP: usize = 8;
/// Failures (with more failures than successes) after which a note is taken out of use.
pub const BAD_AFTER: i64 = 2;
/// Notes learned from one errand at most.
pub const MAX_NEW: usize = 3;

fn score(m: &Mem) -> i64 {
    m.meta["ok"].as_i64().unwrap_or(0) - m.meta["fail"].as_i64().unwrap_or(0)
}

/// The notes in use for an app, best first.
pub fn for_app(store: &Store, package: &str) -> Result<Vec<Mem>> {
    let mut v: Vec<Mem> = memory::list(store, Scope::App, &["active"])?.into_iter().filter(|m| m.subject.as_deref() == Some(package)).collect();
    v.sort_by(|a, b| score(b).cmp(&score(a)).then(b.updated_at.cmp(&a.updated_at)));
    v.truncate(MAX_PER_APP);
    Ok(v)
}

/// The notes as the model gets them, with the warning that apps change.
pub fn note_text(package: &str, notes: &[Mem]) -> String {
    let lines: Vec<String> = notes.iter().enumerate().map(|(i, m)| format!("{}. {}", i + 1, m.text)).collect();
    format!("关于 {package} 的经验（以前办事时记下的；App 可能更新过，和屏幕对不上时以屏幕为准）：\n{}", lines.join("\n"))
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
        let Some(m) = memory::get(store, id)? else { continue };
        let (good, bad) = (m.meta["ok"].as_i64().unwrap_or(0), m.meta["fail"].as_i64().unwrap_or(0));
        if m.status == "active" && bad >= BAD_AFTER && bad > good {
            memory::set_status(store, id, "archived", "rule", &format!("用到它的事 {bad} 次没办成、{good} 次办成，先不用了"), None)?;
            retired.push(id.clone());
        }
    }
    Ok(retired)
}

/// One note the model learned.
#[derive(Debug, Clone, Deserialize)]
pub struct Lesson {
    pub app: String,
    pub text: String,
    #[serde(default)]
    pub replaces: Option<String>,
}

/// Keep what an errand taught. Only apps the errand was in (`apps`) count; a note may replace one
/// of that app's notes. Returns the ids written.
pub fn learn(store: &Store, errand_id: &str, goal: &str, apps: &[String], lessons: &[Lesson]) -> Result<Vec<String>> {
    let mut out = vec![];
    for l in lessons.iter().take(MAX_NEW) {
        let text = l.text.trim();
        if text.is_empty() || text.chars().count() > 120 || !apps.iter().any(|a| a == &l.app) {
            continue;
        }
        let added = memory::add_new(
            store,
            &NewMemory { scope: Scope::App, subject: Some(&l.app), kind: "lesson", source: "loop", status: "active", text, meta: json!({ "errand": errand_id, "goal": goal, "ok": 0, "fail": 0 }), ..Default::default() },
            "loop",
            &format!("办「{}」时学到的", crate::errand::clip_goal(goal)),
        )?;
        if added.existing.is_some() {
            continue;
        }
        if let Some(old) = l.replaces.as_deref().and_then(|r| memory::get(store, r).ok().flatten()) {
            if old.scope == "app" && old.subject.as_deref() == Some(l.app.as_str()) && old.status == "active" && old.id != added.id {
                memory::set_status(store, &old.id, "archived", "loop", &format!("换成了新的经验：{text}"), None)?;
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
        learn(store, "e0", "g", &[app.to_string()], &[Lesson { app: app.into(), text: text.into(), replaces: None }]).unwrap().remove(0)
    }

    #[test]
    fn learned_notes_are_in_use_at_once_and_only_for_apps_the_errand_was_in() {
        let s = Store::memory().unwrap();
        let apps = vec!["com.android.settings".to_string()];
        let ids = learn(&s, "e1", "把字体调大", &apps, &[
            Lesson { app: "com.android.settings".into(), text: "字体大小：Display → Display size and text".into(), replaces: None },
            Lesson { app: "com.other".into(), text: "不该记".into(), replaces: None },
            Lesson { app: "com.android.settings".into(), text: "  ".into(), replaces: None },
        ]).unwrap();
        assert_eq!(ids.len(), 1);
        let got = for_app(&s, "com.android.settings").unwrap();
        assert_eq!(got.len(), 1);
        assert_eq!(got[0].status, "active");
        assert_eq!(got[0].source, "loop");
        assert_eq!(got[0].meta["errand"], "e1");
        assert!(for_app(&s, "com.other").unwrap().is_empty());
        // The same again: not written twice.
        assert!(learn(&s, "e2", "g", &apps, &[Lesson { app: "com.android.settings".into(), text: "字体大小：Display → Display size and text".into(), replaces: None }]).unwrap().is_empty());
        let t = note_text("com.android.settings", &got);
        assert!(t.contains("以屏幕为准") && t.contains("1. 字体大小"), "{t}");
    }

    #[test]
    fn a_new_note_can_replace_an_old_one_of_the_same_app() {
        let s = Store::memory().unwrap();
        let old = note(&s, "com.android.deskclock", "闹钟名字在 Label 里");
        let other = note(&s, "com.android.settings", "搜索设置更快");
        let apps = vec!["com.android.deskclock".to_string()];
        learn(&s, "e3", "g", &apps, &[Lesson { app: "com.android.deskclock".into(), text: "闹钟名字在 Label 里，输完点 OK 才会保存".into(), replaces: Some(old.clone()) }]).unwrap();
        // Contains the old text: a duplicate by the usual rule, so nothing written and nothing archived.
        assert_eq!(memory::get(&s, &old).unwrap().unwrap().status, "active");
        learn(&s, "e3", "g", &apps, &[Lesson { app: "com.android.deskclock".into(), text: "改闹钟名字：点 Label，输完点 OK".into(), replaces: Some(old.clone()) }]).unwrap();
        assert_eq!(memory::get(&s, &old).unwrap().unwrap().status, "archived");
        // Can't reach into another app's notes.
        learn(&s, "e4", "g", &apps, &[Lesson { app: "com.android.deskclock".into(), text: "计时器在 Timer 页".into(), replaces: Some(other.clone()) }]).unwrap();
        assert_eq!(memory::get(&s, &other).unwrap().unwrap().status, "active");
    }

    #[test]
    fn results_rank_notes_and_retire_the_ones_that_mislead() {
        let s = Store::memory().unwrap();
        let good = note(&s, "p", "好经验");
        let bad = note(&s, "p", "坏经验");
        record_outcome(&s, &[good.clone()], true).unwrap();
        assert_eq!(for_app(&s, "p").unwrap()[0].id, good, "the one that worked comes first");
        assert!(record_outcome(&s, &[bad.clone()], false).unwrap().is_empty(), "one failure is not enough");
        assert_eq!(record_outcome(&s, &[bad.clone(), good.clone()], false).unwrap(), vec![bad.clone()]);
        assert_eq!(memory::get(&s, &bad).unwrap().unwrap().status, "archived");
        assert_eq!(memory::get(&s, &good).unwrap().unwrap().status, "active", "1 ok, 1 fail: still in use");
        let why = memory::history(&s, &bad).unwrap();
        assert!(why.iter().any(|h| h.3.contains("没办成")), "{why:?}");
    }
}
