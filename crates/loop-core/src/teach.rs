//! Shared helpers and persistence for user-saved phone skills.
use std::path::{Path, PathBuf};
use std::sync::OnceLock;

use anyhow::{Context, Result, bail};
use loop_device::uitree::UiTree;
use crate::skill::Skill;

pub(crate) fn is_within(tree: &UiTree, mut idx: usize, ancestor: usize) -> bool {
    if idx == ancestor {
        return true;
    }
    while let Some(p) = tree.nodes.get(idx).and_then(|n| n.parent) {
        if p == ancestor {
            return true;
        }
        idx = p;
    }
    false
}

pub fn is_launcher(pkg: &str) -> bool {
    pkg.contains("launcher")
        || pkg == "com.miui.home"
        || pkg == "com.android.systemui"
        || pkg.ends_with(".home")
}

/// A YAML scalar: bare when that reads back as the same string, else JSON-quoted (valid YAML).
pub(crate) fn scalar(s: &str) -> String {
    let plain = !s.is_empty()
        && s.trim() == s
        && !s.chars().any(|c| ":#,[]{}&*!|>'\"%@`\\\n\t".contains(c))
        && !s.starts_with(['-', '?', '~'])
        && s.parse::<f64>().is_err()
        && !matches!(
            s.to_ascii_lowercase().as_str(),
            "true" | "false" | "yes" | "no" | "on" | "off" | "null"
        );
    if plain {
        s.to_string()
    } else {
        serde_json::to_string(s).unwrap_or_default()
    }
}

static USER_DIR: OnceLock<PathBuf> = OnceLock::new();

/// Where the user's own skills live (`<app data>/skills`), set once at startup.
pub fn set_user_dir(dir: PathBuf) {
    let _ = USER_DIR.set(dir);
}

pub fn user_dir() -> Option<&'static Path> {
    USER_DIR.get().map(PathBuf::as_path)
}

/// File for a user skill id (`mine.x` → `<user dir>/mine/x.yaml`).
pub fn user_skill_path(id: &str) -> Option<PathBuf> {
    let (app, name) = id.split_once('.')?;
    if app != "mine"
        || name.is_empty()
        || !name.chars().all(|c| c.is_ascii_alphanumeric() || c == '_')
    {
        return None;
    }
    Some(user_dir()?.join(app).join(format!("{name}.yaml")))
}

/// Where a deleted skill's file is kept (`<user dir>/mine/.removed/x.yaml`): out of every list,
/// but the runs it left still know its name.
fn removed_path(id: &str) -> Option<PathBuf> {
    let live = user_skill_path(id)?;
    Some(live.parent()?.join(".removed").join(live.file_name()?))
}

/// The name of a user skill, live or deleted.
pub fn title_of(id: &str) -> Option<String> {
    [user_skill_path(id)?, removed_path(id)?]
        .iter()
        .filter_map(|p| std::fs::read_to_string(p).ok())
        .find_map(|t| {
            Skill::parse(&t)
                .ok()
                .map(|k| k.title)
                .filter(|t| !t.trim().is_empty())
        })
}

/// Every user skill with its name, deleted ones too (`removed`): the page uses this to call runs
/// by name.
pub fn all_titles() -> Vec<(String, String, bool)> {
    let Some(dir) = user_dir().map(|d| d.join("mine")) else {
        return vec![];
    };
    let mut out = vec![];
    for (d, removed) in [(dir.clone(), false), (dir.join(".removed"), true)] {
        let Ok(rd) = std::fs::read_dir(&d) else {
            continue;
        };
        for f in rd.flatten() {
            let p = f.path();
            if p.extension().is_none_or(|x| x != "yaml") {
                continue;
            }
            let Some(name) = p.file_stem().and_then(|n| n.to_str()) else {
                continue;
            };
            let id = format!("mine.{name}");
            if let Some(t) = std::fs::read_to_string(&p)
                .ok()
                .and_then(|t| Skill::parse(&t).ok())
                .map(|k| k.title)
            {
                out.push((
                    id,
                    if t.trim().is_empty() {
                        "我存的流程".into()
                    } else {
                        t
                    },
                    removed,
                ));
            }
        }
    }
    out
}

/// Take a user skill out of use (the file moves to `.removed`). `Err` when it isn't one.
pub fn remove(id: &str) -> Result<()> {
    let from = user_skill_path(id)
        .filter(|p| p.is_file())
        .ok_or_else(|| anyhow::anyhow!("没有这个流程：{id}（只能删自己保存的）"))?;
    let to = removed_path(id).ok_or_else(|| anyhow::anyhow!("没有这个流程：{id}"))?;
    std::fs::create_dir_all(to.parent().unwrap())?;
    std::fs::rename(&from, &to)
        .with_context(|| format!("move {} to {}", from.display(), to.display()))?;
    Ok(())
}

/// Check and save a taught skill (the YAML may have been edited by hand). Returns its id.
pub fn save(yaml: &str) -> Result<Skill> {
    let skill = Skill::parse(yaml)?;
    let Some(path) = user_skill_path(&skill.id) else {
        bail!("自定义流程 id 要是 mine.<字母数字>，现在是 {}", skill.id)
    };
    std::fs::create_dir_all(path.parent().unwrap())
        .with_context(|| format!("create {}", path.display()))?;
    std::fs::write(&path, yaml).with_context(|| format!("write {}", path.display()))?;
    Ok(skill)
}

/// A new skill name: `t` + base-36 time, short; with a letter added when two are made in the same
/// second (or the name was used by a skill deleted since), so a new skill never overwrites one.
pub fn new_name() -> String {
    let mut n = crate::runlog::now_ms() as u64 / 1000;
    let mut s = String::new();
    while n > 0 {
        let d = (n % 36) as u32;
        s.insert(0, std::char::from_digit(d, 36).unwrap());
        n /= 36;
    }
    let base = format!("t{s}");
    let taken = |name: &str| {
        let id = format!("mine.{name}");
        user_skill_path(&id).is_some_and(|p| p.is_file())
            || removed_path(&id).is_some_and(|p| p.is_file())
    };
    if !taken(&base) {
        return base;
    }
    ('a'..='z')
        .map(|c| format!("{base}{c}"))
        .find(|n| !taken(n))
        .unwrap_or_else(|| format!("{base}{}", rand::random::<u32>() % 100_000))
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn scalars_quote_only_when_needed() {
        assert_eq!(scalar("发布"), "发布");
        assert_eq!(scalar("a: b"), "\"a: b\"");
        assert_eq!(scalar("123"), "\"123\"");
        assert_eq!(scalar("true"), "\"true\"");
    }
}
