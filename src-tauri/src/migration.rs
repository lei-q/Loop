//! Portable workspace migration packages.
//!
//! The package contains the local workspace database and user-authored skills. Login tokens,
//! model keys, cloud-phone keys and phone app sessions are deliberately left out. A phone can be
//! paired again on the new computer, and the account's social identity/persona data is restored
//! from the database.

use crate::commands::AppState;
use anyhow::Context;
use flate2::{Compression, read::GzDecoder, write::GzEncoder};
use loop_core::Store;
use rusqlite::Connection;
use serde::{Deserialize, Serialize};
use std::{
    fs::{self, File},
    io,
    path::{Component, Path, PathBuf},
    sync::{Mutex, OnceLock},
    time::{SystemTime, UNIX_EPOCH},
};
use tar::{Archive, Builder, EntryType, Header};
use tauri::{AppHandle, Emitter, State};
use tauri_plugin_dialog::DialogExt;
use walkdir::WalkDir;

const FORMAT_VERSION: u32 = 1;
const DB_FILE: &str = "workspace.db";
const MANIFEST_FILE: &str = "manifest.json";

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
struct Manifest {
    format_version: u32,
    app_version: String,
    schema_version: u32,
    created_at: i64,
    accounts: u64,
    personas: u64,
    phones: u64,
    jobs: u64,
    memories: u64,
    skills: u64,
}

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct Preview {
    pub accounts: u64,
    pub personas: u64,
    pub phones: u64,
    pub jobs: u64,
    pub memories: u64,
    pub skills: u64,
    pub app_version: String,
    pub schema_version: u32,
    pub active_tasks: u64,
}

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct Exported {
    pub path: String,
    pub accounts: u64,
    pub personas: u64,
    pub phones: u64,
    pub jobs: u64,
    pub memories: u64,
    pub skills: u64,
}

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct Imported {
    pub accounts: u64,
    pub personas: u64,
    pub phones: u64,
    pub jobs: u64,
    pub memories: u64,
    pub skills: u64,
    pub stopped_tasks: u64,
}

struct Pending {
    root: PathBuf,
    preview: Preview,
}

fn pending() -> &'static Mutex<Option<Pending>> {
    static PENDING: OnceLock<Mutex<Option<Pending>>> = OnceLock::new();
    PENDING.get_or_init(|| Mutex::new(None))
}

fn now_ms() -> i64 {
    SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .unwrap_or_default()
        .as_millis() as i64
}

fn temp_root() -> PathBuf {
    std::env::temp_dir().join(format!("loop-migration-{:032x}", rand::random::<u128>()))
}

fn count(conn: &Connection, table: &str) -> anyhow::Result<u64> {
    // Table names are constants at every call site, never user input.
    Ok(
        conn.query_row(&format!("SELECT COUNT(*) FROM {table}"), [], |r| {
            r.get::<_, i64>(0)
        })? as u64,
    )
}

fn preview_db(path: &Path, skills: u64) -> anyhow::Result<Preview> {
    let store = Store::open(path)?;
    let conn = store.conn();
    let active_runs: u64 = conn.query_row(
        "SELECT COUNT(*) FROM run WHERE status IN ('queued','running','yielded','waiting')",
        [],
        |r| r.get::<_, i64>(0),
    )? as u64;
    let active_errands: u64 = conn.query_row(
        "SELECT COUNT(*) FROM errand WHERE status IN ('running','asking','need_you','paused')",
        [],
        |r| r.get::<_, i64>(0),
    )? as u64;
    let active_computer: u64 = conn.query_row(
        "SELECT COUNT(*) FROM computer_task WHERE status IN ('queued','running','waiting')",
        [],
        |r| r.get::<_, i64>(0),
    )? as u64;
    Ok(Preview {
        accounts: count(&conn, "account")?,
        personas: count(&conn, "persona")?,
        phones: count(&conn, "phone")?,
        jobs: count(&conn, "job")?,
        memories: count(&conn, "memory")?,
        skills,
        app_version: env!("CARGO_PKG_VERSION").to_owned(),
        schema_version: store.schema_version()?,
        active_tasks: active_runs + active_errands + active_computer,
    })
}

fn skill_files() -> anyhow::Result<Vec<PathBuf>> {
    let Some(source) = loop_core::teach::user_dir() else {
        return Ok(vec![]);
    };
    if !source.exists() {
        return Ok(vec![]);
    }
    let mut files = vec![];
    for entry in WalkDir::new(source).follow_links(false) {
        let entry = entry?;
        if entry.file_type().is_symlink() {
            anyhow::bail!(
                "用户技能目录包含链接，无法安全迁移：{}",
                entry.path().display()
            );
        }
        if entry.file_type().is_file() {
            files.push(entry.path().strip_prefix(source)?.to_path_buf());
        }
    }
    Ok(files)
}

fn append_file<W: io::Write>(
    builder: &mut Builder<W>,
    source: &Path,
    name: &Path,
) -> anyhow::Result<()> {
    let mut header = Header::new_gnu();
    let meta = fs::metadata(source)?;
    header.set_size(meta.len());
    header.set_mode(0o600);
    header.set_mtime(0);
    header.set_cksum();
    let mut file = File::open(source)?;
    builder.append_data(&mut header, name, &mut file)?;
    Ok(())
}

#[tauri::command]
pub fn loop_migration_export(
    app: AppHandle,
    state: State<'_, AppState>,
) -> Result<Option<Exported>, String> {
    let Some(target) = app
        .dialog()
        .file()
        .add_filter("LOOP 工作区迁移包", &["loop.tar.gz"])
        .set_file_name("LOOP-工作区迁移.loop.tar.gz")
        .blocking_save_file()
    else {
        return Ok(None);
    };
    let target = target.into_path().map_err(|e| e.to_string())?;
    let temp = temp_root();
    fs::create_dir_all(&temp).map_err(|e| e.to_string())?;
    let db = temp.join(DB_FILE);
    {
        let conn = state.store.conn();
        conn.backup(rusqlite::MAIN_DB, &db, None)
            .map_err(|e| format!("导出工作库失败：{e}"))?;
    }
    let skills = skill_files().map_err(|e| format!("读取已安装技能失败：{e:#}"))?;
    let db_preview =
        preview_db(&db, skills.len() as u64).map_err(|e| format!("读取工作库失败：{e:#}"))?;
    let manifest = Manifest {
        format_version: FORMAT_VERSION,
        app_version: env!("CARGO_PKG_VERSION").to_owned(),
        schema_version: db_preview.schema_version,
        created_at: now_ms(),
        accounts: db_preview.accounts,
        personas: db_preview.personas,
        phones: db_preview.phones,
        jobs: db_preview.jobs,
        memories: db_preview.memories,
        skills: skills.len() as u64,
    };
    let file = File::create(&target).map_err(|e| format!("无法写入迁移包：{e}"))?;
    let encoder = GzEncoder::new(file, Compression::default());
    let mut builder = Builder::new(encoder);
    let manifest_bytes = serde_json::to_vec_pretty(&manifest).map_err(|e| e.to_string())?;
    let mut header = Header::new_gnu();
    header.set_size(manifest_bytes.len() as u64);
    header.set_mode(0o600);
    header.set_mtime(0);
    header.set_cksum();
    builder
        .append_data(&mut header, MANIFEST_FILE, manifest_bytes.as_slice())
        .map_err(|e| format!("写入迁移信息失败：{e}"))?;
    append_file(&mut builder, &db, Path::new(DB_FILE))
        .map_err(|e| format!("写入工作库失败：{e:#}"))?;
    if let Some(source) = loop_core::teach::user_dir() {
        for relative in skills {
            append_file(
                &mut builder,
                &source.join(&relative),
                &Path::new("skills").join(relative),
            )
            .map_err(|e| format!("写入技能失败：{e:#}"))?;
        }
    }
    builder
        .into_inner()
        .and_then(|encoder| encoder.finish())
        .map_err(|e| format!("完成迁移包失败：{e}"))?;
    let _ = fs::remove_dir_all(temp);
    Ok(Some(Exported {
        path: target.display().to_string(),
        accounts: manifest.accounts,
        personas: manifest.personas,
        phones: manifest.phones,
        jobs: manifest.jobs,
        memories: manifest.memories,
        skills: manifest.skills,
    }))
}

fn safe_archive_path(path: &Path) -> anyhow::Result<String> {
    anyhow::ensure!(!path.is_absolute(), "迁移包包含绝对路径");
    for component in path.components() {
        anyhow::ensure!(
            matches!(component, Component::Normal(_)),
            "迁移包包含不安全路径"
        );
    }
    let name = path.to_string_lossy().replace('\\', "/");
    anyhow::ensure!(
        name == MANIFEST_FILE || name == DB_FILE || name.starts_with("skills/"),
        "迁移包包含未知文件：{name}"
    );
    Ok(name)
}

fn unpack(path: &Path) -> anyhow::Result<(PathBuf, Manifest)> {
    let root = temp_root();
    fs::create_dir_all(&root)?;
    let result = (|| -> anyhow::Result<(PathBuf, Manifest)> {
        let file = File::open(path).with_context(|| format!("打开 {}", path.display()))?;
        let decoder = GzDecoder::new(file);
        let mut archive = Archive::new(decoder);
        for item in archive.entries()? {
            let mut entry = item?;
            let path = entry.path()?.into_owned();
            let name = safe_archive_path(&path)?;
            anyhow::ensure!(
                matches!(
                    entry.header().entry_type(),
                    EntryType::Regular | EntryType::Directory
                ),
                "迁移包包含链接或特殊文件：{name}"
            );
            let dest = root.join(&path);
            if entry.header().entry_type() == EntryType::Directory {
                fs::create_dir_all(dest)?;
            } else {
                if let Some(parent) = dest.parent() {
                    fs::create_dir_all(parent)?;
                }
                entry.unpack(dest)?;
            }
        }
        let manifest: Manifest = serde_json::from_slice(&fs::read(root.join(MANIFEST_FILE))?)?;
        anyhow::ensure!(
            manifest.format_version == FORMAT_VERSION,
            "迁移包版本不兼容"
        );
        anyhow::ensure!(root.join(DB_FILE).is_file(), "迁移包缺少工作库");
        anyhow::ensure!(
            manifest.schema_version <= loop_core::store::SCHEMA_VERSION,
            "迁移包来自更新版本的 LOOP，请先更新当前电脑"
        );
        Ok((root.clone(), manifest))
    })();
    if result.is_err() {
        let _ = fs::remove_dir_all(&root);
    }
    result
}

fn count_skill_files(root: &Path) -> anyhow::Result<u64> {
    let dir = root.join("skills");
    if !dir.is_dir() {
        return Ok(0);
    }
    let mut count = 0;
    for entry in WalkDir::new(dir).follow_links(false) {
        let entry = entry?;
        if entry.file_type().is_file() {
            count += 1;
        }
    }
    Ok(count)
}

#[tauri::command]
pub fn loop_migration_preview(app: AppHandle) -> Result<Option<Preview>, String> {
    let Some(source) = app
        .dialog()
        .file()
        .add_filter("LOOP 工作区迁移包", &["loop.tar.gz", "gz"])
        .blocking_pick_file()
    else {
        return Ok(None);
    };
    let source = source.into_path().map_err(|e| e.to_string())?;
    let (root, manifest) = unpack(&source).map_err(|e| format!("无法读取迁移包：{e:#}"))?;
    let skills = count_skill_files(&root).map_err(|e| format!("读取技能失败：{e:#}"))?;
    let mut preview =
        preview_db(&root.join(DB_FILE), skills).map_err(|e| format!("迁移包工作库无效：{e:#}"))?;
    preview.app_version = manifest.app_version;
    preview.schema_version = manifest.schema_version;
    let mut slot = pending().lock().unwrap();
    if let Some(old) = slot.replace(Pending {
        root,
        preview: preview.clone(),
    }) {
        let _ = fs::remove_dir_all(old.root);
    }
    Ok(Some(preview))
}

fn copy_skills(root: &Path) -> anyhow::Result<u64> {
    let Some(destination) = loop_core::teach::user_dir() else {
        return Ok(0);
    };
    let source = root.join("skills");
    if !source.is_dir() {
        return Ok(0);
    }
    fs::create_dir_all(&destination)?;
    let mut copied = 0;
    for entry in WalkDir::new(&source).follow_links(false) {
        let entry = entry?;
        anyhow::ensure!(
            !entry.file_type().is_symlink(),
            "技能目录包含链接，无法导入"
        );
        let relative = entry.path().strip_prefix(&source)?;
        let dest = destination.join(relative);
        if entry.file_type().is_dir() {
            fs::create_dir_all(dest)?;
        } else if entry.file_type().is_file() {
            if let Some(parent) = dest.parent() {
                fs::create_dir_all(parent)?;
            }
            fs::copy(entry.path(), dest)?;
            copied += 1;
        }
    }
    Ok(copied)
}

#[tauri::command]
pub fn loop_migration_apply(
    app: AppHandle,
    state: State<'_, AppState>,
) -> Result<Imported, String> {
    let pending = pending()
        .lock()
        .unwrap()
        .take()
        .ok_or_else(|| "迁移包已失效，请重新选择".to_owned())?;
    let result = (|| -> anyhow::Result<Imported> {
        let current_active: i64 = state.store.conn().query_row(
            "SELECT (SELECT COUNT(*) FROM run WHERE status IN ('queued','running','yielded','waiting'))
             + (SELECT COUNT(*) FROM errand WHERE status IN ('running','asking','need_you','paused'))
             + (SELECT COUNT(*) FROM computer_task WHERE status IN ('queued','running','waiting'))",
            [],
            |r| r.get(0),
        )?;
        anyhow::ensure!(current_active == 0, "当前还有任务在执行，请先停止后再导入");
        let db = pending.root.join(DB_FILE);
        let imported = Store::open(&db)?;
        let stopped_tasks: i64 = imported.conn().query_row(
            "SELECT (SELECT COUNT(*) FROM run WHERE status IN ('queued','running','yielded','waiting'))
             + (SELECT COUNT(*) FROM errand WHERE status IN ('running','asking','need_you','paused'))
             + (SELECT COUNT(*) FROM computer_task WHERE status IN ('queued','running','waiting'))",
            [],
            |r| r.get(0),
        )?;
        {
            let mut source = imported.conn();
            let tx = source.transaction()?;
            let now = now_ms();
            tx.execute(
                "UPDATE run SET status='cancelled', ended_at=?1, error='迁移时未完成，请重新安排' WHERE status IN ('queued','running','yielded','waiting')",
                [now],
            )?;
            tx.execute(
                "UPDATE errand SET status='stopped', ended_at=?1, error='迁移时未完成，请重新安排' WHERE status IN ('running','asking','need_you','paused')",
                [now],
            )?;
            tx.execute(
                "UPDATE computer_task SET status='stopped', ended_at=?1, error='迁移时未完成，请重新安排' WHERE status IN ('queued','running','waiting')",
                [now],
            )?;
            tx.commit()?;
        }
        {
            let mut target = state.store.conn();
            target.restore(
                rusqlite::MAIN_DB,
                &db,
                None::<fn(rusqlite::backup::Progress)>,
            )?;
        }
        let skills = copy_skills(&pending.root)?;
        Ok(Imported {
            accounts: pending.preview.accounts,
            personas: pending.preview.personas,
            phones: pending.preview.phones,
            jobs: pending.preview.jobs,
            memories: pending.preview.memories,
            skills,
            stopped_tasks: stopped_tasks as u64,
        })
    })();
    let _ = fs::remove_dir_all(&pending.root);
    let result = result.map_err(|e| format!("导入失败：{e:#}"))?;
    let _ = app.emit("loop://changed", &serde_json::json!([]));
    Ok(result)
}
