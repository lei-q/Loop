//! Desktop-only cleanup. The webview chooses a known folder and opaque file
//! IDs. Never interpret a path from the webview or delete a directory.
pub mod history;

use crate::{AppState, Store, engine::Paths};
use serde::{Deserialize, Serialize};
use sha2::{Digest, Sha256};
use std::{
    collections::HashSet,
    fs, io,
    path::{Path, PathBuf},
    time::UNIX_EPOCH,
};
use tauri::State;
use tauri_plugin_opener::OpenerExt;
use walkdir::WalkDir;

#[derive(Clone, Copy, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub enum Folder {
    Workspace,
    Runs,
    Logs,
}

impl Folder {
    fn root(self, paths: &Paths) -> Result<PathBuf, String> {
        match self {
            Self::Workspace => Ok(paths.settings.with_file_name("workspace")),
            Self::Runs => Ok(paths.runs.clone()),
            Self::Logs => crate::log_dir().ok_or_else(|| "找不到日志目录".to_owned()),
        }
    }

    fn locked(self, store: &Store) -> Result<HashSet<String>, String> {
        let sql = match self {
            Self::Workspace => "SELECT id FROM computer_task WHERE status IN ('queued','running','waiting')",
            Self::Runs => "SELECT id FROM run WHERE status IN ('queued','yielded','waiting','running')
                UNION SELECT 'engine-' || id FROM errand WHERE status NOT IN ('done','failed','stopped')",
            Self::Logs => return Ok(HashSet::from(["loop.log".into()])),
        };
        let db = store.conn();
        let read = || -> rusqlite::Result<_> {
            db.prepare(sql)?.query_map([], |row| row.get(0))?.collect()
        };
        read().map_err(|e| format!("无法核对运行中的任务，已停止清理。{e}"))
    }
}

#[derive(Serialize)]
pub struct Record {
    id: String,
    path: String,
    bytes: u64,
    modified: u64,
    locked: bool,
}

#[derive(Serialize)]
pub struct Listing {
    folder: Folder,
    path: PathBuf,
    files: Vec<Record>,
    incomplete: bool,
    volume: Option<String>,
    capacity: Option<u64>,
    available: Option<u64>,
}

fn linked(meta: &fs::Metadata) -> bool {
    #[cfg(windows)]
    {
        use std::os::windows::fs::MetadataExt;
        // Also exclude junctions and other reparse points.
        if meta.file_attributes() & 0x400 != 0 {
            return true;
        }
    }
    meta.is_symlink()
}

fn check_root(root: &Path) -> io::Result<bool> {
    match fs::symlink_metadata(root) {
        Ok(m) if !linked(&m) && m.is_dir() => Ok(true),
        Ok(_) => Err(io::Error::other("目录是链接或已被替换")),
        Err(e) if e.kind() == io::ErrorKind::NotFound => Ok(false),
        Err(e) => Err(e),
    }
}

fn fingerprint(path: &Path, meta: &fs::Metadata) -> io::Result<(String, u64)> {
    let time = meta
        .modified()?
        .duration_since(UNIX_EPOCH)
        .unwrap_or_default();
    let mut hash = Sha256::new();
    hash.update(path.as_os_str().as_encoded_bytes());
    hash.update(meta.len().to_le_bytes());
    hash.update(time.as_nanos().to_le_bytes());
    if let Ok(created) = meta.created() {
        hash.update(
            created
                .duration_since(UNIX_EPOCH)
                .unwrap_or_default()
                .as_nanos()
                .to_le_bytes(),
        );
    }
    Ok((format!("{:x}", hash.finalize()), time.as_millis() as u64))
}

// Compare volumes before reporting an aggregate percentage. Settings and
// application data can live on different disks.
#[cfg(unix)]
fn volume(path: &Path) -> Option<String> {
    use std::os::unix::fs::MetadataExt;
    Some(path.metadata().ok()?.dev().to_string())
}

#[cfg(windows)]
fn volume(path: &Path) -> Option<String> {
    let path = path.canonicalize().ok()?;
    Some(
        path.components()
            .next()?
            .as_os_str()
            .to_string_lossy()
            .into_owned(),
    )
}

fn scan(folder: Folder, root: PathBuf, locked: &HashSet<String>) -> Listing {
    let exists = check_root(&root);
    let location = root.ancestors().find(|p| p.exists());
    let disk = location.and_then(|p| fs2::statvfs(p).ok());
    let mut result = Listing {
        folder,
        volume: location.and_then(volume),
        path: root,
        files: Vec::new(),
        incomplete: exists.is_err(),
        capacity: disk.as_ref().map(|d| d.total_space()),
        available: disk.map(|d| d.available_space()),
    };
    if !matches!(exists, Ok(true)) {
        return result;
    }
    let mut walk = WalkDir::new(&result.path)
        .follow_root_links(false)
        .min_depth(1)
        .max_depth(if folder == Folder::Logs {
            1
        } else {
            usize::MAX
        })
        .into_iter();
    while let Some(entry) = walk.next() {
        let Ok(entry) = entry else {
            result.incomplete = true;
            continue;
        };
        let Ok(meta) = entry.metadata() else {
            if entry.file_type().is_dir() {
                walk.skip_current_dir();
            }
            result.incomplete = true;
            continue;
        };
        if linked(&meta) {
            if entry.file_type().is_dir() {
                walk.skip_current_dir();
            }
            continue;
        }
        if !meta.is_file() {
            continue;
        }
        let relative = entry.path().strip_prefix(&result.path).unwrap();
        let Some(path) = relative.to_str() else {
            result.incomplete = true;
            continue;
        };
        if folder == Folder::Logs && !matches!(path, "loop.log" | "loop.1.log") {
            continue;
        }
        let Ok((id, modified)) = fingerprint(entry.path(), &meta) else {
            result.incomplete = true;
            continue;
        };
        let first = relative.iter().next().unwrap().to_string_lossy();
        result.files.push(Record {
            id,
            path: path.into(),
            bytes: meta.len(),
            modified,
            locked: locked.contains(first.as_ref()),
        });
    }
    result
        .files
        .sort_unstable_by(|a, b| b.bytes.cmp(&a.bytes).then(a.path.cmp(&b.path)));
    result
}

#[derive(Serialize, Default)]
pub struct Deleted {
    count: usize,
    bytes: u64,
    failed: usize,
}

fn verified_path(root: &Path, base: &Path, file: &Record) -> Option<PathBuf> {
    let path = root.join(&file.path);
    if path.canonicalize().ok()? != base.join(&file.path) {
        return None;
    }
    let meta = fs::symlink_metadata(&path).ok()?;
    if linked(&meta) || !meta.is_file() || fingerprint(&path, &meta).ok()?.0 != file.id {
        return None;
    }
    Some(path)
}

fn delete(list: Listing, mut ids: HashSet<String>) -> Deleted {
    let mut result = Deleted::default();
    // Only paths from this fresh walk qualify. Recheck containment and the
    // file's version in case the directory changed while scanning.
    let base = check_root(&list.path)
        .ok()
        .filter(|ok| *ok)
        .and_then(|_| list.path.canonicalize().ok());
    for file in list.files {
        if file.locked || !ids.contains(&file.id) {
            continue;
        }
        let Some(base) = &base else { break };
        if let Some(path) = verified_path(&list.path, base, &file)
            && fs::remove_file(path).is_ok()
        {
            ids.remove(&file.id);
            result.count += 1;
            result.bytes += file.bytes;
        }
    }
    result.failed = ids.len();
    result
}

#[tauri::command]
pub async fn loop_cleanup_scan(state: State<'_, AppState>) -> Result<Vec<Listing>, String> {
    let engine = state.engine.clone();
    tokio::task::spawn_blocking(move || {
        [Folder::Workspace, Folder::Runs, Folder::Logs]
            .into_iter()
            .map(|folder| {
                Ok(scan(
                    folder,
                    folder.root(&engine.paths)?,
                    &folder.locked(&engine.store)?,
                ))
            })
            .collect()
    })
    .await
    .map_err(|e| e.to_string())?
}

#[tauri::command]
pub async fn loop_cleanup_delete(
    state: State<'_, AppState>,
    folder: Folder,
    ids: HashSet<String>,
) -> Result<Deleted, String> {
    let engine = state.engine.clone();
    tokio::task::spawn_blocking(move || {
        let list = scan(
            folder,
            folder.root(&engine.paths)?,
            &folder.locked(&engine.store)?,
        );
        Ok(delete(list, ids))
    })
    .await
    .map_err(|e| e.to_string())?
}

#[tauri::command]
pub async fn loop_cleanup_open(
    app: tauri::AppHandle,
    state: State<'_, AppState>,
    folder: Folder,
    id: Option<String>,
) -> Result<(), String> {
    let root = folder.root(&state.engine.paths)?;
    if let Some(id) = id {
        return tokio::task::spawn_blocking(move || {
            let list = scan(folder, root, &HashSet::new());
            let target = list
                .files
                .iter()
                .find(|file| file.id == id)
                .and_then(|file| verified_path(&list.path, &list.path.canonicalize().ok()?, file))
                .ok_or("文件已变化或不在原位置，请刷新后重试")?;
            tauri_plugin_opener::reveal_item_in_dir(target)
                .map_err(|e| format!("无法定位文件，{e}"))
        })
        .await
        .map_err(|e| e.to_string())?;
    }
    if !check_root(&root).map_err(|e| e.to_string())? {
        fs::create_dir_all(&root).map_err(|e| format!("无法创建目录，{e}"))?;
    }
    app.opener()
        .open_path(root.display().to_string(), None::<&str>)
        .map_err(|e| format!("无法打开目录，{e}"))
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn only_selected_unchanged_files_are_removed() {
        let root = std::env::temp_dir().join(loop_core::runlog::new_id("cleanup"));
        let locked = HashSet::from(["live".into()]);
        let snapshot = || scan(Folder::Workspace, root.clone(), &locked);
        let empty = snapshot();
        assert!(empty.files.is_empty() && !empty.incomplete && !root.exists());
        assert!(empty.capacity.unwrap() > 0);
        fs::create_dir_all(root.join("reports")).unwrap();
        fs::create_dir(root.join("live")).unwrap();
        for name in ["reports/报告.md", "keep", "changed", "live/test"] {
            fs::write(root.join(name), "abc").unwrap();
        }
        let list = snapshot();
        assert_eq!(list.files.len(), 4);
        assert_eq!(list.files.iter().filter(|f| f.locked).count(), 1);
        let mut ids: HashSet<_> = list
            .files
            .into_iter()
            .filter(|f| f.path != "keep")
            .map(|f| f.id)
            .collect();
        ids.insert("../settings.json".into());
        fs::write(root.join("changed"), "updated").unwrap();
        let done = delete(snapshot(), ids);
        assert_eq!((done.count, done.bytes, done.failed), (1, 3, 3));
        assert!(!root.join("reports/报告.md").exists());
        assert_eq!(snapshot().files.len(), 3);
        fs::remove_dir_all(root).unwrap();
    }

    #[test]
    fn current_log_and_unrelated_files_are_protected() {
        let db = Store::memory().unwrap();
        assert!(Folder::Workspace.locked(&db).unwrap().is_empty());
        assert!(Folder::Runs.locked(&db).unwrap().is_empty());
        let root = std::env::temp_dir().join(loop_core::runlog::new_id("cleanup"));
        fs::create_dir(&root).unwrap();
        for name in ["loop.log", "loop.1.log", "other.log"] {
            fs::write(root.join(name), "log").unwrap();
        }
        let list = scan(
            Folder::Logs,
            root.clone(),
            &Folder::Logs.locked(&db).unwrap(),
        );
        assert_eq!(list.files.len(), 2);
        let ids = list.files.iter().map(|f| f.id.clone()).collect();
        assert_eq!(delete(list, ids).count, 1);
        assert!(root.join("loop.log").exists() && root.join("other.log").exists());
        fs::remove_dir_all(root).unwrap();
    }

    #[cfg(unix)]
    #[test]
    fn never_follow_links() {
        let root = std::env::temp_dir().join(loop_core::runlog::new_id("cleanup"));
        fs::create_dir_all(root.join("records")).unwrap();
        fs::write(root.join("outside"), "keep").unwrap();
        std::os::unix::fs::symlink(&root, root.join("records/link")).unwrap();
        let read = |name: &str| scan(Folder::Runs, root.join(name), &HashSet::new());
        assert!(read("records").files.is_empty());
        assert!(read("records/link").incomplete);
        fs::remove_dir_all(root).unwrap();
    }
}
