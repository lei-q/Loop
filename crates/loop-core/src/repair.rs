//! 流程第一次跑没跑通，Loop 自己改好它.
//!
//! A skill saved from 交代一件事 is no longer tried on the phone before it is saved, so a wrong
//! guess (a page it thought was there, a button named differently) shows the first time it runs.
//! Then, while it still holds the phone, Loop reads the screen it failed on and gives the skill
//! back to the model that wrote it: what it was for (the errand it was learned from), the steps
//! that worked then, the skill as it is, the step that failed and why, and that screen. The new
//! version keeps the same params (日常 and 对话 already use them) and is run again at once.
//!
//! Only for the user's own skills that have never run through, at most [`MAX_REPAIRS`] times.

use crate::agent::{Agent, Usage};
use crate::phone_task::{self, PhoneTask};
use crate::runlog::record_call;
use crate::skill::Skill;
use crate::store::Store;
use anyhow::{Context, Result, anyhow, bail};
use rusqlite::{OptionalExtension, params};
use serde_json::json;
use std::time::Instant;

/// Rewrites at most (a skill goes from version 1 to version 1 + this).
pub const MAX_REPAIRS: u32 = 2;

/// Should a failed run of `skill` lead to a rewrite? Only a user skill (`mine.*`) that has never
/// run through, and not rewritten [`MAX_REPAIRS`] times already.
pub fn wanted(store: &Store, skill: &Skill) -> bool {
    if !skill.id.starts_with("mine.") || skill.version > MAX_REPAIRS {
        return false;
    }
    let ok: bool = store
        .conn()
        .query_row(
            "SELECT EXISTS(SELECT 1 FROM run WHERE skill_id=?1 AND status='done')",
            params![skill.id],
            |r| r.get(0),
        )
        .unwrap_or(true);
    !ok
}

/// The errand a skill was saved from (none for a demonstrated one).
fn source(store: &Store, skill_id: &str) -> Option<PhoneTask> {
    let id: Option<String> = store
        .conn()
        .query_row(
            "SELECT id FROM errand WHERE skill_id=?1 ORDER BY created_at DESC LIMIT 1",
            params![skill_id],
            |r| r.get(0),
        )
        .optional()
        .ok()
        .flatten();
    id.and_then(|id| phone_task::get(store, &id).ok())
}

/// `version: N` set to `v` (added after the id when missing).
fn with_version(yaml: &str, v: u32) -> String {
    let mut seen = false;
    let mut out: Vec<String> = yaml
        .lines()
        .map(|l| {
            if l.starts_with("version:") {
                seen = true;
                format!("version: {v}")
            } else {
                l.to_string()
            }
        })
        .collect();
    if !seen {
        let at = out
            .iter()
            .position(|l| l.starts_with("id:"))
            .map(|i| i + 1)
            .unwrap_or(0);
        out.insert(at, format!("version: {v}"));
    }
    out.join("\n") + "\n"
}

/// How many drafts one rewrite gets.
const DRAFTS: usize = 2;

/// Rewrite `skill` after a run (`run_id`) failed at `step` because of `reason`, on `screen` (the
/// UI tree right after). Returns the new version, already saved in place of the old one.
pub async fn repair<A: Agent + ?Sized>(
    store: &Store,
    agent: &A,
    skill: &Skill,
    run_id: &str,
    step: &str,
    reason: &str,
    screen: &str,
) -> Result<Skill> {
    let path = crate::teach::user_skill_path(&skill.id)
        .ok_or_else(|| anyhow!("只有自己存的流程能改：{}", skill.id))?;
    let current =
        std::fs::read_to_string(&path).with_context(|| format!("read {}", path.display()))?;
    let from = source(store, &skill.id);
    let (goal, history, result) = match &from {
        Some(e) => (
            e.goal.clone(),
            json!(e.history),
            e.result.clone().unwrap_or_default(),
        ),
        None => (
            if skill.title.is_empty() {
                skill.id.clone()
            } else {
                skill.title.clone()
            },
            json!([]),
            String::new(),
        ),
    };
    let names: Vec<&str> = skill.params.iter().map(|p| p.name.as_str()).collect();
    let mut previous = current.clone();
    let mut error = format!(
        "这条流程存下来以后第一次真的在手机上跑，在 {step} 失败了：{reason}\n失败时手机上的屏幕（界面结构）：\n{screen}\n\
         照着这个屏幕改：选择器对不上就换成屏幕上真有的文字或描述；以为在某一页其实不在，就补上进到那一页的步骤；页面慢就补 wait。\
         只改出问题的地方，其他步骤不动；params 一个都不要改名、不要增删{}。",
        if names.is_empty() {
            String::new()
        } else {
            format!("（现在是：{}）", names.join("、"))
        }
    );
    for attempt in 0..DRAFTS {
        let req = json!({ "goal": goal, "app": skill.app, "history": history, "result": result, "previous": previous, "error": error });
        let t0 = Instant::now();
        let r = match agent.call("errand_skill", req).await {
            Ok(r) => r,
            Err(x) => {
                log::warn!("repair {} draft {attempt}: {x:#}", skill.id);
                error = format!("上一次没写出来：{x:#}\n{error}");
                continue;
            }
        };
        if let Some(model) = r["model"].as_str() {
            let usage: Option<Usage> = serde_json::from_value(r["usage"].clone()).ok();
            record_call(
                store,
                None,
                Some(run_id),
                None,
                "errand_skill",
                model,
                usage.as_ref(),
                r["costCny"].as_f64().unwrap_or(0.0),
                t0.elapsed().as_millis() as u64,
            )?;
        }
        // Same id and name as before, the next version.
        let yaml = with_version(
            &phone_task::finish_yaml(
                r["yaml"].as_str().unwrap_or_default(),
                &skill.id,
                &skill.title,
                &goal,
            ),
            skill.version + 1,
        );
        let fixed = match Skill::parse(&yaml) {
            Ok(k) => k,
            Err(x) => {
                previous = yaml;
                error = format!("改出来的脚本格式不对：{x:#}");
                continue;
            }
        };
        let now: Vec<&str> = fixed.params.iter().map(|p| p.name.as_str()).collect();
        if now != names {
            previous = yaml;
            error = format!(
                "params 不能改：原来是「{}」，现在写成了「{}」。按原来的写回去",
                names.join("、"),
                now.join("、")
            );
            continue;
        }
        if let Err(why) = phone_task::check_params(&fixed, &yaml) {
            previous = yaml;
            error = why;
            continue;
        }
        return crate::teach::save(&yaml);
    }
    bail!(
        "改了 {DRAFTS} 次都不合格：{}",
        error.lines().next().unwrap_or_default()
    )
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn the_version_goes_up_and_nothing_else_moves() {
        assert_eq!(
            with_version("id: mine.x\nversion: 1\nsteps: []\n", 2),
            "id: mine.x\nversion: 2\nsteps: []\n"
        );
        assert_eq!(
            with_version("# c\nid: mine.x\nsteps: []", 3),
            "# c\nid: mine.x\nversion: 3\nsteps: []\n"
        );
    }
}
