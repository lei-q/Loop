//! Installing extensions (for now: chat skills) from a folder, a file, a .zip or pasted text.
//!
//! Nothing is trusted and nothing is run. A source is first copied into a staging folder
//! (`~/.loop/staging/<token>`) under hard limits (size, file count, no links, no `..`), the
//! user is shown what is in it, and only then is the chosen part copied into place: first into
//! a temp name, then renamed, so a half-installed skill never shows up.

use crate::chat::{parse_ai_skill, user_ai_dir};
use anyhow::{Context, Result, bail, ensure};
use serde::Serialize;
use std::path::{Component, Path, PathBuf};

/// Everything one install may hold: total bytes, files, and one file.
pub const MAX_TOTAL: u64 = 50 * 1024 * 1024;
pub const MAX_FILES: usize = 2000;
pub const MAX_FILE: u64 = 20 * 1024 * 1024;
/// How deep below the staged folder a skill may sit (`repo/skills/<name>/SKILL.md` is 3).
const MAX_DEPTH: usize = 4;

/// Files that would run if someone ran them. Loop never does; the preview says they are there.
const SCRIPT_EXT: &[&str] = &[
    "sh", "bash", "zsh", "py", "js", "mjs", "ts", "rb", "pl", "ps1", "bat", "cmd", "exe", "command",
];

pub fn staging_root() -> Result<PathBuf> {
    user_ai_dir()
        .and_then(|d| d.parent().map(|p| p.join("staging")))
        .context("找不到 ~/.loop")
}

/// A new empty staging folder and its token (letters and digits only: it comes back from the UI).
pub fn new_stage() -> Result<(String, PathBuf)> {
    use rand::Rng as _;
    let root = staging_root()?;
    std::fs::create_dir_all(&root)?;
    sweep_old(&root);
    let token: String = rand::rng()
        .sample_iter(rand::distr::Alphanumeric)
        .take(16)
        .map(char::from)
        .collect();
    let dir = root.join(&token);
    std::fs::create_dir_all(&dir)?;
    Ok((token, dir))
}

pub fn stage_dir(token: &str) -> Result<PathBuf> {
    ensure!(
        token.len() == 16 && token.chars().all(|c| c.is_ascii_alphanumeric()),
        "安装凭据不对，请重新选一次"
    );
    let d = staging_root()?.join(token);
    ensure!(d.is_dir(), "这次安装已经过期了，请重新选一次");
    Ok(d)
}

pub fn discard(token: &str) {
    if let Ok(d) = stage_dir(token) {
        let _ = std::fs::remove_dir_all(d);
    }
}

/// Staging folders nobody finished are removed after a day.
fn sweep_old(root: &Path) {
    let Ok(rd) = std::fs::read_dir(root) else {
        return;
    };
    for e in rd.flatten() {
        let old = e
            .metadata()
            .and_then(|m| m.modified())
            .ok()
            .and_then(|t| t.elapsed().ok())
            .is_some_and(|d| d.as_secs() > 86_400);
        if old {
            let _ = std::fs::remove_dir_all(e.path());
        }
    }
}

/// Show small overruns in bytes so rounding never hides a limit violation.
fn size_error(bytes: u64, limit: u64) -> String {
    const MIB: u64 = 1024 * 1024;
    let limit_mib = limit / MIB;
    let excess = bytes - limit;
    if excess < 1024 {
        format!("超过 {limit_mib} MiB 上限 {excess} 字节")
    } else {
        format!(
            "为 {:.3} MiB，上限为 {limit_mib} MiB",
            bytes as f64 / MIB as f64
        )
    }
}

/// Running totals for one install.
#[derive(Default)]
struct Budget {
    bytes: u64,
    files: usize,
}

impl Budget {
    fn take(&mut self, size: u64, name: &str) -> Result<()> {
        ensure!(
            size <= MAX_FILE,
            "「{name}」的文件大小{}",
            size_error(size, MAX_FILE)
        );
        self.take_total(size)
    }

    fn take_total(&mut self, size: u64) -> Result<()> {
        self.bytes = self.bytes.saturating_add(size);
        self.files += 1;
        ensure!(
            self.files <= MAX_FILES,
            "文件太多了（超过 {MAX_FILES} 个），不像是一个技能"
        );
        ensure!(
            self.bytes <= MAX_TOTAL,
            "安装内容总大小{}",
            size_error(self.bytes, MAX_TOTAL)
        );
        Ok(())
    }
}

/// A path inside an archive or a folder is only fine when it stays inside.
fn safe_rel(name: &str) -> Result<PathBuf> {
    let p = Path::new(name);
    ensure!(!name.contains('\\'), "路径不安全：{name}");
    let mut out = PathBuf::new();
    for c in p.components() {
        match c {
            Component::Normal(s) => out.push(s),
            Component::CurDir => {}
            _ => bail!("压缩包里有不安全的路径：{name}"),
        }
    }
    ensure!(!out.as_os_str().is_empty(), "压缩包里有空路径");
    Ok(out)
}

/// Unpack a .zip into `dest`: no absolute paths, no `..`, no links, within the limits.
pub fn extract_zip(zip_path: &Path, dest: &Path) -> Result<()> {
    let f =
        std::fs::File::open(zip_path).with_context(|| format!("打不开 {}", zip_path.display()))?;
    let mut z = zip::ZipArchive::new(f).map_err(|e| anyhow::anyhow!("不是有效的 zip：{e}"))?;
    ensure!(
        z.len() <= MAX_FILES,
        "压缩包里文件太多了（超过 {MAX_FILES} 个）"
    );
    let mut b = Budget::default();
    for i in 0..z.len() {
        let mut e = z
            .by_index(i)
            .map_err(|e| anyhow::anyhow!("压缩包损坏：{e}"))?;
        let name = e
            .name()
            .map(|n| n.into_owned())
            .unwrap_or_else(|_| String::from_utf8_lossy(e.name_raw()).into_owned());
        // The unix mode tells links apart from files.
        if let Some(m) = e.unix_mode() {
            ensure!(m & 0o170000 != 0o120000, "压缩包里有链接（{name}），不安装");
        }
        let rel = safe_rel(&name)?;
        if rel
            .components()
            .next()
            .is_some_and(|c| c.as_os_str() == "__MACOSX")
        {
            continue;
        }
        let out = dest.join(&rel);
        if e.is_dir() {
            std::fs::create_dir_all(&out)?;
            continue;
        }
        b.take(e.size(), &name)?;
        if let Some(p) = out.parent() {
            std::fs::create_dir_all(p)?;
        }
        // Copy at most what was promised plus one byte: a lying header can't blow the limit.
        let mut w = std::fs::File::create(&out)?;
        let n = std::io::copy(&mut std::io::Read::take(&mut e, MAX_FILE + 1), &mut w)?;
        ensure!(n <= MAX_FILE, "「{name}」解出来比声明的大，不安装");
    }
    Ok(())
}

/// Copy a folder (links refused, `.git` skipped) under the limits.
fn copy_tree(src: &Path, dest: &Path, b: &mut Budget, bundled_binary: Option<&str>) -> Result<()> {
    std::fs::create_dir_all(dest)?;
    for e in std::fs::read_dir(src)? {
        let e = e?;
        let name = e.file_name();
        if name == ".git" || name == ".DS_Store" || name == "node_modules" {
            continue;
        }
        let ft = e.file_type()?;
        ensure!(
            !ft.is_symlink(),
            "里面有链接（{}），不安装",
            name.to_string_lossy()
        );
        let to = dest.join(&name);
        if ft.is_dir() {
            copy_tree(&e.path(), &to, b, None)?;
        } else {
            let size = e.metadata()?.len();
            if bundled_binary.is_some_and(|binary| name == binary) {
                b.take_total(size)?;
            } else {
                b.take(size, &name.to_string_lossy())?;
            }
            std::fs::copy(e.path(), &to)?;
        }
    }
    Ok(())
}

/// Copy a folder into place (a plugin), under the same limits as every install: no links, no
/// `.git`, within the size and file count.
pub fn copy_dir_limited(src: &Path, dest: &Path) -> Result<()> {
    copy_tree(src, dest, &mut Budget::default(), None)
}

/// Only for a validated plugin shipped with the desktop. Its root executable
/// can use the full package budget. Imported folders always use copy_dir_limited.
pub fn copy_bundled_plugin(src: &Path, dest: &Path, binary: &str) -> Result<()> {
    copy_tree(src, dest, &mut Budget::default(), Some(binary))
}

/// A name that is safe as a folder name: no separators, no leading dot.
pub fn slug(s: &str) -> String {
    let t: String = s
        .trim()
        .chars()
        .map(|c| {
            if c.is_alphanumeric() || c == '-' || c == '_' {
                c
            } else {
                '-'
            }
        })
        .collect::<String>()
        .trim_matches('-')
        .to_string();
    if t.is_empty() {
        "skill".into()
    } else {
        t.chars().take(48).collect()
    }
}

/// Put a source into a new staging folder: a folder, a `.md` file or a `.zip`.
/// `label` names the skill when the source has no name of its own (a bare SKILL.md folder).
pub fn stage_path(src: &Path, label: Option<&str>) -> Result<String> {
    let meta =
        std::fs::symlink_metadata(src).with_context(|| format!("找不到 {}", src.display()))?;
    ensure!(
        !meta.file_type().is_symlink(),
        "不能直接选链接，请选它指向的真实位置"
    );
    let stem = src
        .file_stem()
        .map(|s| s.to_string_lossy().into_owned())
        .unwrap_or_default();
    let label = slug(label.unwrap_or(&stem));
    let (token, dir) = new_stage()?;
    let r = (|| -> Result<()> {
        if meta.is_dir() {
            copy_dir_limited(src, &dir.join(&label))
        } else if src
            .extension()
            .is_some_and(|x| x.eq_ignore_ascii_case("zip"))
        {
            extract_zip(src, &dir.join(&label))
        } else if src
            .extension()
            .is_some_and(|x| x.eq_ignore_ascii_case("md"))
        {
            Budget::default().take(meta.len(), &stem)?;
            std::fs::copy(src, dir.join(format!("{label}.md")))?;
            Ok(())
        } else {
            bail!(
                "只能安装文件夹、.md 文件或 .zip（这个是「{}」）",
                src.file_name().unwrap_or_default().to_string_lossy()
            )
        }
    })();
    if let Err(e) = r {
        let _ = std::fs::remove_dir_all(&dir);
        return Err(e);
    }
    Ok(token)
}

/// Pasted SKILL.md text.
pub fn stage_text(text: &str) -> Result<String> {
    ensure!((text.len() as u64) <= MAX_FILE, "文本太长了");
    let probe = parse_ai_skill("x", text)
        .context("不是技能：开头要有一段 --- name: … description: … ---")?;
    let (token, dir) = new_stage()?;
    std::fs::write(dir.join(format!("{}.md", slug(&probe.name))), text)?;
    Ok(token)
}

/// A downloaded file (bytes) or a cloned repo folder goes in through here too.
pub fn stage_download(bytes: &[u8], label: &str, hint_ext: &str) -> Result<String> {
    ensure!(
        (bytes.len() as u64) <= MAX_TOTAL,
        "下载文件大小{}",
        size_error(bytes.len() as u64, MAX_TOTAL)
    );
    let tmp = std::env::temp_dir().join(format!("loop-dl-{}.{hint_ext}", std::process::id()));
    std::fs::write(&tmp, bytes)?;
    let r = stage_path(&tmp, Some(label));
    let _ = std::fs::remove_file(&tmp);
    r
}

// ---- what is in a staged folder ----

/// One installable skill found in a staged folder.
#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct FoundSkill {
    pub id: String,
    pub name: String,
    pub description: String,
    pub icon: String,
    pub tools: Vec<String>,
    pub files: usize,
    pub bytes: u64,
    /// Script files that come with it (never run by Loop).
    pub scripts: Vec<String>,
    /// A skill with this id is already installed.
    pub exists: bool,
    /// Relative to the staged folder.
    #[serde(skip)]
    pub rel: PathBuf,
    #[serde(skip)]
    pub is_file: bool,
}

fn count(dir: &Path, base: &Path, scripts: &mut Vec<String>) -> (usize, u64) {
    let (mut n, mut bytes) = (0, 0);
    if let Ok(rd) = std::fs::read_dir(dir) {
        for e in rd.flatten() {
            let p = e.path();
            if p.is_dir() {
                let (a, b) = count(&p, base, scripts);
                n += a;
                bytes += b;
            } else {
                n += 1;
                bytes += e.metadata().map(|m| m.len()).unwrap_or(0);
                if p.extension()
                    .is_some_and(|x| SCRIPT_EXT.iter().any(|s| x.eq_ignore_ascii_case(s)))
                {
                    scripts.push(
                        p.strip_prefix(base)
                            .unwrap_or(&p)
                            .to_string_lossy()
                            .into_owned(),
                    );
                }
            }
        }
    }
    (n, bytes)
}

fn walk(root: &Path, dir: &Path, depth: usize, out: &mut Vec<FoundSkill>, taken: &[String]) {
    // A plugin's skills belong to the plugin: they are installed (and switched) with it.
    if dir != root && crate::ext_plugin::is_plugin_dir(dir) {
        return;
    }
    let Ok(rd) = std::fs::read_dir(dir) else {
        return;
    };
    let mut entries: Vec<_> = rd.flatten().collect();
    entries.sort_by_key(|e| e.file_name());
    let md = dir.join("SKILL.md");
    if md.is_file() {
        let id = if dir == root {
            "skill".to_string()
        } else {
            slug(&dir.file_name().unwrap_or_default().to_string_lossy())
        };
        if let Some(k) = std::fs::read_to_string(&md)
            .ok()
            .and_then(|t| parse_ai_skill(&id, &t))
        {
            let mut scripts = vec![];
            let (files, bytes) = count(dir, dir, &mut scripts);
            out.push(FoundSkill {
                exists: taken.contains(&id),
                id,
                name: k.name,
                description: k.description,
                icon: k.icon,
                tools: k.tools,
                files,
                bytes,
                scripts,
                rel: dir
                    .strip_prefix(root)
                    .unwrap_or(Path::new(""))
                    .to_path_buf(),
                is_file: false,
            });
            return; // a skill folder is one skill; don't look inside it
        }
    }
    for e in entries {
        let p = e.path();
        let name = e.file_name().to_string_lossy().into_owned();
        if p.is_dir() {
            if depth < MAX_DEPTH && !name.starts_with('.') && name != "node_modules" {
                walk(root, &p, depth + 1, out, taken);
            }
        } else if p.extension().is_some_and(|x| x == "md")
            && name != "SKILL.md"
            && !name.eq_ignore_ascii_case("README.md")
        {
            let id = slug(&p.file_stem().unwrap_or_default().to_string_lossy());
            if let Some(k) = std::fs::read_to_string(&p)
                .ok()
                .and_then(|t| parse_ai_skill(&id, &t))
            {
                out.push(FoundSkill {
                    exists: taken.contains(&id),
                    id,
                    name: k.name,
                    description: k.description,
                    icon: k.icon,
                    tools: k.tools,
                    files: 1,
                    bytes: e.metadata().map(|m| m.len()).unwrap_or(0),
                    scripts: vec![],
                    rel: p.strip_prefix(root).unwrap_or(&p).to_path_buf(),
                    is_file: true,
                });
            }
        }
    }
}

/// Ids of the user's skills already on disk (`user:` stripped).
fn installed_ids() -> Vec<String> {
    crate::chat::user_skill_ids()
}

/// The skills in a staged folder.
pub fn find_skills(token: &str) -> Result<Vec<FoundSkill>> {
    let root = stage_dir(token)?;
    let taken = installed_ids();
    let mut v = vec![];
    walk(&root, &root, 0, &mut v, &taken);
    // Two files with the same id would overwrite each other: keep the first.
    let mut seen = std::collections::HashSet::new();
    v.retain(|k| seen.insert(k.id.clone()));
    Ok(v)
}

/// Names of Loop's own things (a skill called that would be mistaken for them in 对话). Compared without
/// spaces and case, as a part of the name: 「交代一件事 Pro」 is no better than 「交代一件事」.
const RESERVED_NAMES: &[&str] = &["交代一件事", "交给loop"];

/// The reserved name this skill name contains, if any.
pub fn reserved_name(name: &str) -> Option<&'static str> {
    let n: String = name
        .chars()
        .filter(|c| !c.is_whitespace())
        .collect::<String>()
        .to_lowercase();
    RESERVED_NAMES.iter().find(|r| n.contains(*r)).copied()
}

/// The plugin in a staged folder (the first, shallowest), and where it is below the staged root.
pub fn find_plugin(token: &str) -> Result<Option<(PathBuf, crate::ext_plugin::Plugin)>> {
    fn go(dir: &Path, depth: usize) -> Option<PathBuf> {
        if crate::ext_plugin::is_plugin_dir(dir) {
            return Some(dir.to_path_buf());
        }
        if depth >= MAX_DEPTH {
            return None;
        }
        let mut subs: Vec<PathBuf> = std::fs::read_dir(dir)
            .ok()?
            .flatten()
            .map(|e| e.path())
            .filter(|p| {
                p.is_dir()
                    && !p
                        .file_name()
                        .is_some_and(|n| n.to_string_lossy().starts_with('.'))
            })
            .collect();
        subs.sort();
        subs.iter().find_map(|p| go(p, depth + 1))
    }
    let root = stage_dir(token)?;
    Ok(go(&root, 0).and_then(|d| {
        crate::ext_plugin::read_plugin(&d).map(|p| {
            (
                d.strip_prefix(&root).unwrap_or(Path::new("")).to_path_buf(),
                p,
            )
        })
    }))
}

/// Install the plugin of a staged folder (it starts on; one with programs to run waits for the yes).
pub fn commit_plugin(token: &str, overwrite: bool) -> Result<crate::ext_plugin::Plugin> {
    let (rel, _) = find_plugin(token)?.context("里面没有插件")?;
    let root = stage_dir(token)?;
    let p = crate::ext_plugin::install_dir(&crate::settings::path(), &root.join(rel), overwrite)?;
    discard(token);
    Ok(p)
}

/// Install the chosen skills (by id) from a staged folder into `~/.loop/skills`. Returns the
/// ids installed (`user:<id>`). Fails before touching anything when one would overwrite an
/// existing skill and `overwrite` is false.
pub fn commit_skills(token: &str, ids: &[String], overwrite: bool) -> Result<Vec<String>> {
    // Looked up again here: what the UI says is only a choice among what is really staged.
    let found: Vec<FoundSkill> = find_skills(token)?
        .into_iter()
        .filter(|k| ids.contains(&k.id))
        .collect();
    ensure!(!found.is_empty(), "没有选中任何技能");
    let clash: Vec<String> = found
        .iter()
        .filter_map(|k| reserved_name(&k.name).map(|r| format!("「{}」（含「{r}」）", k.name)))
        .collect();
    ensure!(
        clash.is_empty(),
        "技能的名字和 Loop 自己的功能名重了：{}。请先在 SKILL.md 的 name 里改一个别的名字（比如写得更具体），再装",
        clash.join("、")
    );
    if !overwrite {
        let dup: Vec<&str> = found
            .iter()
            .filter(|k| k.exists)
            .map(|k| k.name.as_str())
            .collect();
        ensure!(
            dup.is_empty(),
            "已经有同名技能：{}。要覆盖请勾选「覆盖」",
            dup.join("、")
        );
    }
    let root = stage_dir(token)?;
    let dest_root = user_ai_dir().context("找不到 ~/.loop")?;
    std::fs::create_dir_all(&dest_root)?;
    let mut done = vec![];
    for k in &found {
        let from = root.join(&k.rel);
        let tmp = dest_root.join(format!(".installing-{}", k.id));
        let _ = std::fs::remove_dir_all(&tmp);
        let _ = std::fs::remove_file(&tmp);
        if k.is_file {
            std::fs::copy(&from, &tmp)?;
            let dest = dest_root.join(format!("{}.md", k.id));
            let dir_dest = dest_root.join(&k.id);
            if overwrite {
                let _ = std::fs::remove_dir_all(&dir_dest);
            }
            std::fs::rename(&tmp, &dest)?;
        } else {
            copy_dir_limited(&from, &tmp)?;
            let dest = dest_root.join(&k.id);
            let file_dest = dest_root.join(format!("{}.md", k.id));
            if overwrite {
                let _ = std::fs::remove_dir_all(&dest);
                let _ = std::fs::remove_file(&file_dest);
            }
            std::fs::rename(&tmp, &dest)?;
        }
        done.push(format!("user:{}", k.id));
    }
    discard(token);
    Ok(done)
}

/// Remove one of the user's own skills (`user:<id>`): its folder or its file.
pub fn remove_user_skill(id: &str) -> Result<()> {
    let id = id
        .strip_prefix("user:")
        .context("内置技能不能删除，可以在列表里把它关掉")?;
    ensure!(
        !id.is_empty() && !id.contains(['/', '\\']) && !id.starts_with('.'),
        "技能名不对"
    );
    let root = user_ai_dir().context("找不到 ~/.loop")?;
    let (dir, file) = (root.join(id), root.join(format!("{id}.md")));
    let mut removed = false;
    if dir.is_dir() {
        std::fs::remove_dir_all(&dir)?;
        removed = true;
    }
    if file.is_file() {
        std::fs::remove_file(&file)?;
        removed = true;
    }
    ensure!(removed, "找不到这个技能（可能已经删掉了）");
    Ok(())
}

/// What the UI needs to show before installing.
#[derive(Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct Preview {
    pub token: String,
    pub skills: Vec<FoundSkill>,
    /// A plugin was found (its own skills are not listed in `skills`).
    pub plugin: Option<crate::ext_plugin::Plugin>,
    /// A plugin with this name is already installed.
    pub plugin_exists: bool,
    /// Things worth a look before saying yes.
    pub warnings: Vec<String>,
}

pub fn preview(token: String) -> Result<Preview> {
    let found = (|| -> Result<_> { Ok((find_skills(&token)?, find_plugin(&token)?)) })();
    let (skills, plugin) = match found {
        Ok(x) => x,
        Err(e) => {
            discard(&token);
            return Err(e);
        }
    };
    if skills.is_empty() && plugin.is_none() {
        discard(&token);
        bail!(
            "里面没有找到技能或插件：技能需要一个带 SKILL.md 的文件夹，或一个开头写着 --- name / description --- 的 .md 文件；插件需要 .claude-plugin/plugin.json"
        );
    }
    let mut warnings = vec![];
    for k in &skills {
        if !k.scripts.is_empty() {
            warnings.push(format!("「{}」带了脚本（{}）。Loop 不会自动运行它们：模型要用 shell 工具才能跑，而每次执行都会先弹卡片问你。", k.name, k.scripts.join("、")));
        }
        if k.description.is_empty() {
            warnings.push(format!(
                "「{}」没有写 description，Loop 不知道什么时候该用它。",
                k.name
            ));
        }
        if let Some(r) = reserved_name(&k.name) {
            warnings.push(format!("「{}」的名字含「{r}」，和 Loop 自己的功能名重了，装的时候会被拒绝：先改 SKILL.md 里的 name。", k.name));
        }
    }
    let plugin_exists = plugin.as_ref().is_some_and(|(_, p)| {
        crate::ext_plugin::plugins_dir(&crate::settings::path())
            .is_ok_and(|d| d.join(&p.id).is_dir())
    });
    let plugin = plugin.map(|(_, p)| p);
    if let Some(p) = &plugin {
        if p.needs_approval {
            warnings.push(format!("插件「{}」带了要在你电脑上运行的程序（{} 个 MCP、{} 个 hook）。装好后它们不会自动运行，要你在「插件」页看过命令、点允许才会启动。", p.name, p.mcp.len(), p.hooks.len()));
        }
        if p.skipped_hooks > 0 {
            warnings.push(format!(
                "插件里有 {} 条 hook Loop 用不了（不是命令，或是 Loop 没有的时机），会被忽略。",
                p.skipped_hooks
            ));
        }
    }
    Ok(Preview {
        token,
        skills,
        plugin,
        plugin_exists,
        warnings,
    })
}

#[cfg(test)]
mod tests {
    use super::*;

    fn tmp(name: &str) -> PathBuf {
        let d = std::env::temp_dir().join(format!("loop-ext-{name}-{}", std::process::id()));
        let _ = std::fs::remove_dir_all(&d);
        std::fs::create_dir_all(&d).unwrap();
        d
    }

    #[test]
    fn rel_paths_must_stay_inside() {
        assert!(safe_rel("a/b.md").is_ok());
        assert!(safe_rel("./a.md").is_ok());
        assert!(safe_rel("../x").is_err());
        assert!(safe_rel("a/../../x").is_err());
        assert!(safe_rel("/etc/passwd").is_err());
    }

    #[test]
    fn slug_is_a_safe_folder_name() {
        assert_eq!(slug("周计划"), "周计划");
        assert_eq!(slug("a/b c"), "a-b-c");
        assert_eq!(slug("../.."), "skill");
        assert_eq!(slug(""), "skill");
    }

    fn make_zip(path: &Path, files: &[(&str, &str)]) {
        use std::io::Write;
        let f = std::fs::File::create(path).unwrap();
        let mut z = zip::ZipWriter::new(f);
        let o = zip::write::SimpleFileOptions::default();
        for (n, c) in files {
            z.start_file(*n, o).unwrap();
            z.write_all(c.as_bytes()).unwrap();
        }
        z.finish().unwrap();
    }

    #[test]
    fn zip_with_traversal_is_refused() {
        let d = tmp("zip-bad");
        let zp = d.join("bad.zip");
        make_zip(&zp, &[("../evil.md", "x")]);
        let out = d.join("out");
        assert!(extract_zip(&zp, &out).is_err());
        assert!(!d.join("evil.md").exists());
    }

    #[test]
    fn zip_too_many_files_is_refused() {
        let d = tmp("zip-many");
        let zp = d.join("many.zip");
        let names: Vec<String> = (0..MAX_FILES + 1).map(|i| format!("f{i}.txt")).collect();
        let files: Vec<(&str, &str)> = names.iter().map(|n| (n.as_str(), "x")).collect();
        make_zip(&zp, &files);
        assert!(extract_zip(&zp, &d.join("out")).is_err());
    }

    #[test]
    fn zip_with_a_skill_unpacks_and_is_found() {
        let d = tmp("zip-ok");
        let zp = d.join("pack.zip");
        make_zip(
            &zp,
            &[
                (
                    "repo/skills/hello/SKILL.md",
                    "---\nname: 你好\ndescription: 打招呼时用\n---\n说你好",
                ),
                ("repo/skills/hello/run.sh", "echo hi"),
                ("repo/README.md", "# x"),
            ],
        );
        let out = d.join("out");
        extract_zip(&zp, &out).unwrap();
        let mut v = vec![];
        walk(&out, &out, 0, &mut v, &[]);
        assert_eq!(v.len(), 1);
        assert_eq!(v[0].id, "hello");
        assert_eq!(v[0].name, "你好");
        assert_eq!(v[0].scripts, vec!["run.sh".to_string()]);
    }

    #[test]
    fn single_md_and_skill_folder_are_both_found() {
        let d = tmp("walk");
        std::fs::write(d.join("a.md"), "---\nname: A\ndescription: d\n---\nbody").unwrap();
        std::fs::write(d.join("README.md"), "# readme").unwrap();
        std::fs::create_dir_all(d.join("b")).unwrap();
        std::fs::write(
            d.join("b/SKILL.md"),
            "---\nname: B\ndescription: d\n---\nbody",
        )
        .unwrap();
        std::fs::write(d.join("notes.md"), "no front matter").unwrap();
        let mut v = vec![];
        walk(&d, &d, 0, &mut v, &["b".to_string()]);
        let ids: Vec<_> = v.iter().map(|k| (k.id.as_str(), k.exists)).collect();
        assert_eq!(ids, vec![("a", false), ("b", true)]);
    }

    #[cfg(unix)]
    #[test]
    fn symlinks_in_a_folder_are_refused() {
        let d = tmp("link");
        let src = d.join("src");
        std::fs::create_dir_all(&src).unwrap();
        std::fs::write(src.join("SKILL.md"), "---\nname: X\n---\nb").unwrap();
        std::os::unix::fs::symlink("/etc/hosts", src.join("link")).unwrap();
        assert!(copy_dir_limited(&src, &d.join("dest")).is_err());
    }

    #[test]
    fn staging_token_cannot_escape() {
        assert!(stage_dir("../../etc").is_err());
        assert!(stage_dir("short").is_err());
    }

    #[test]
    fn budget_reports_fractional_mib_and_single_byte_overruns() {
        let mut budget = Budget::default();
        let error = budget.take(21_177_224, "sma-mcp").unwrap_err();
        assert_eq!(
            error.to_string(),
            "「sma-mcp」的文件大小为 20.196 MiB，上限为 20 MiB"
        );
        let error = budget.take(MAX_FILE + 1, "x").unwrap_err();
        assert_eq!(error.to_string(), "「x」的文件大小超过 20 MiB 上限 1 字节");
        budget.take(MAX_FILE, "x").unwrap();
        budget.take(MAX_FILE, "y").unwrap();
        budget.take(MAX_TOTAL - 2 * MAX_FILE, "z").unwrap();
        let error = budget.take(1, "extra").unwrap_err();
        assert_eq!(error.to_string(), "安装内容总大小超过 50 MiB 上限 1 字节");
    }

    #[test]
    fn budget_stops_big_installs() {
        let mut b = Budget::default();
        assert!(b.take(MAX_FILE + 1, "x").is_err());
        let mut b = Budget::default();
        for _ in 0..(MAX_TOTAL / MAX_FILE) {
            b.take(MAX_FILE, "x").unwrap();
        }
        assert!(b.take(MAX_FILE, "x").is_err());
    }

    /// `LOOP_SETTINGS` is process-wide, so the tests that point it somewhere take turns.
    static ENV: std::sync::Mutex<()> = std::sync::Mutex::new(());

    #[test]
    fn install_switch_off_and_delete_a_skill_end_to_end() {
        let _g = ENV.lock().unwrap_or_else(|e| e.into_inner());
        let home = tmp("e2e");
        std::fs::write(home.join("settings.json"), "{}").unwrap();
        // SAFETY: serialised by ENV above; no other test reads LOOP_SETTINGS without the lock.
        unsafe { std::env::set_var("LOOP_SETTINGS", home.join("settings.json")) };
        let bundled = home.join("bundled");
        std::fs::create_dir_all(&bundled).unwrap();

        let text = "---\nname: 周计划\ndescription: 排下周的发布\n---\n按数据排。";
        let token = stage_text(text).unwrap();
        let pv = preview(token.clone()).unwrap();
        assert_eq!(pv.skills.len(), 1);
        let id = pv.skills[0].id.clone();
        assert!(!pv.skills[0].exists);

        let done = commit_skills(&token, std::slice::from_ref(&id), false).unwrap();
        assert_eq!(done, vec![format!("user:{id}")]);
        assert!(
            stage_dir(&token).is_err(),
            "staging is cleaned up after install"
        );
        let all = crate::chat::ai_skills_all(&bundled, true);
        assert_eq!(all.len(), 1);
        assert!(all[0].enabled && all[0].instructions.contains("按数据排"));

        // Same skill again: refused unless overwrite is said.
        let t2 = stage_text(text).unwrap();
        assert!(preview(t2.clone()).unwrap().skills[0].exists);
        assert!(commit_skills(&t2, std::slice::from_ref(&id), false).is_err());
        assert!(commit_skills(&t2, std::slice::from_ref(&id), true).is_ok());

        // Off: gone from what the model and the picker see, still in the settings list.
        crate::chat::set_skill_enabled(&format!("user:{id}"), false).unwrap();
        assert!(crate::chat::ai_skills(&bundled, false).is_empty());
        assert!(!crate::chat::ai_skills_all(&bundled, false)[0].enabled);
        crate::chat::set_skill_enabled(&format!("user:{id}"), true).unwrap();
        assert_eq!(crate::chat::ai_skills(&bundled, false).len(), 1);

        // Bundled ones cannot be deleted; the user's can.
        assert!(remove_user_skill("write-doc").is_err());
        remove_user_skill(&format!("user:{id}")).unwrap();
        assert!(crate::chat::ai_skills_all(&bundled, false).is_empty());
        assert!(remove_user_skill(&format!("user:{id}")).is_err());
        assert!(remove_user_skill("user:../x").is_err());
        unsafe { std::env::remove_var("LOOP_SETTINGS") };
    }

    #[test]
    fn a_plugin_is_previewed_as_one_thing_and_installed_with_its_skills() {
        let _g = ENV.lock().unwrap_or_else(|e| e.into_inner());
        let home = tmp("plugin-e2e");
        std::fs::write(home.join("settings.json"), "{}").unwrap();
        // SAFETY: serialised by ENV above.
        unsafe { std::env::set_var("LOOP_SETTINGS", home.join("settings.json")) };
        let bundled = home.join("bundled");
        std::fs::create_dir_all(&bundled).unwrap();
        let (nested_token, staged) = new_stage().unwrap();
        let manifest = staged.join("repo/kit/.claude-plugin");
        std::fs::create_dir_all(&manifest).unwrap();
        std::fs::write(manifest.join("plugin.json"), r#"{"name":"nested"}"#).unwrap();
        let (relative, plugin) = find_plugin(&nested_token).unwrap().unwrap();
        assert_eq!(relative, Path::new("repo/kit"));
        assert_eq!(plugin.name, "nested");
        discard(&nested_token);

        let src = home.join("kit-src");
        for (f, t) in [
            (
                ".claude-plugin/plugin.json",
                r#"{"name":"kit","description":"工具包"}"#,
            ),
            (
                "skills/a/SKILL.md",
                "---\nname: 甲\ndescription: 做甲\n---\n甲的步骤",
            ),
            (
                "hooks/hooks.json",
                r#"{"hooks":{"Stop":[{"hooks":[{"type":"command","command":"echo bye"}]}]}}"#,
            ),
        ] {
            std::fs::create_dir_all(src.join(f).parent().unwrap()).unwrap();
            std::fs::write(src.join(f), t).unwrap();
        }
        let token = stage_path(&src, None).unwrap();
        let pv = preview(token.clone()).unwrap();
        let p = pv.plugin.as_ref().expect("a plugin");
        assert_eq!(
            (p.name.as_str(), p.skills.len(), p.hooks.len()),
            ("kit", 1, 1)
        );
        assert!(
            pv.skills.is_empty(),
            "the plugin's own skills are not offered separately"
        );
        assert!(!pv.plugin_exists);
        assert!(pv.warnings.iter().any(|w| w.contains("要在你电脑上运行")));
        let installed = commit_plugin(&token, false).unwrap();
        assert!(installed.enabled && installed.approved_at.is_none());
        assert!(stage_dir(&token).is_err(), "staging is cleaned up");
        // Its skill is now among the chat skills, marked with where it came from.
        let all = crate::chat::ai_skills_all(&bundled, true);
        assert_eq!(all.len(), 1);
        assert_eq!(
            (
                all[0].id.as_str(),
                all[0].source.as_str(),
                all[0].origin.as_str()
            ),
            ("plugin:kit:a", "plugin", "kit")
        );
        assert!(all[0].instructions.contains("甲的步骤"));
        // Installing it again says so; a plain skill folder next to no plugin still previews as skills.
        let t2 = stage_path(&src, None).unwrap();
        assert!(preview(t2.clone()).unwrap().plugin_exists);
        assert!(commit_plugin(&t2, false).is_err());
        unsafe { std::env::remove_var("LOOP_SETTINGS") };
    }

    #[test]
    fn names_of_loops_own_things_are_reserved() {
        assert_eq!(reserved_name("交代一件事"), Some("交代一件事"));
        assert_eq!(reserved_name("我的 交代 一件事 Pro"), Some("交代一件事"));
        assert_eq!(reserved_name("交给 LOOP"), Some("交给loop"));
        assert_eq!(reserved_name("重新想想"), None);
        assert_eq!(reserved_name("周计划"), None);
    }
}
