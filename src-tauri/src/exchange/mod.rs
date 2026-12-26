//! Persistent, device-scoped transfers. The remote RPC never accepts or returns desktop paths.
mod album;
mod lan;
mod library;
mod thumbnail;
use crate::takeover::Client;
use anyhow::{Context, Result, ensure};
use base64::{Engine as _, engine::general_purpose::STANDARD};
use rusqlite::{Connection, OptionalExtension, params};
use serde::{Deserialize, Serialize};
use serde_json::{Value, json};
use std::{
    fs,
    io::{Read, Seek, SeekFrom, Write},
    path::{Path, PathBuf},
    sync::{Mutex, OnceLock},
};
use tauri::Manager;
pub use thumbnail::mobile_request;

const CHUNK: usize = 256 * 1024;
const MAX: u64 = 8 * 1024 * 1024 * 1024;
fn now() -> i64 {
    chrono::Utc::now().timestamp_millis()
}
fn nonce() -> String {
    format!("{:032x}", rand::random::<u128>())
}
fn text<'a>(v: &'a Value, k: &str) -> Result<&'a str> {
    v[k].as_str()
        .filter(|s| !s.is_empty() && s.len() <= 500)
        .context("缺少参数")
}
fn number(v: &Value, k: &str) -> Result<u64> {
    v[k].as_u64().context("参数错误")
}
fn safe_name(s: &str) -> Result<String> {
    let name = s.trim();
    ensure!(
        !name.is_empty()
            && name.len() <= 230
            && !name.starts_with('.')
            && !name.ends_with('.')
            && !name.contains(['/', '\\', ':', '|', '<', '>', '?', '*', '"'])
            && !name.chars().any(char::is_control),
        "文件名不可用"
    );
    let stem = name
        .split('.')
        .next()
        .unwrap_or("")
        .trim()
        .to_ascii_uppercase();
    ensure!(
        !matches!(stem.as_str(), "CON" | "PRN" | "AUX" | "NUL")
            && !((stem.starts_with("COM") || stem.starts_with("LPT")) && stem.len() == 4),
        "文件名不可用"
    );
    Ok(name.to_string())
}

#[derive(Serialize, Deserialize, Clone, Debug)]
struct Job {
    id: String,
    owner: String,
    from: String,
    name: String,
    path: PathBuf,
    at: i64,
    size: u64,
    done: u64,
    status: String,
    outgoing: bool,
    route: String,
    #[serde(default)]
    modified: u128,
    #[serde(default)]
    digest: String,
    #[serde(default)]
    verified: bool,
}
impl Job {
    fn public(&self) -> Value {
        json!({"id":self.id,"name":self.name,"at":self.at,"size":self.size,"done":self.done,"status":self.status,"outgoing":self.outgoing,"digest":self.digest,"verified":self.verified})
    }
    fn part(&self) -> PathBuf {
        self.path.with_file_name(".pending")
    }
}
struct Hub {
    root: PathBuf,
    db: Mutex<Connection>,
}
static HUB: OnceLock<Hub> = OnceLock::new();
pub fn connect_events(store: std::sync::Arc<loop_core::Store>) {
    tauri::async_runtime::spawn(async move {
        let Ok(h) = hub() else { return };
        loop {
            if let Err(e) = h.drain(&store) {
                log::warn!("素材事件暂未写入: {e}");
            }
            tokio::time::sleep(std::time::Duration::from_secs(3)).await;
        }
    });
}
pub fn init(root: PathBuf) -> Result<()> {
    let hub = Hub::new(root)?;
    let _ = HUB.set(hub);
    Ok(())
}
fn hub() -> Result<&'static Hub> {
    HUB.get().context("文件服务未启动")
}
#[path = "../../../shared/file_manifest.rs"]
mod file_manifest;
use file_manifest::manifest;

fn save(db: &Connection, j: &Job) -> Result<()> {
    db.execute(
        "UPDATE jobs SET body=?1 WHERE id=?2",
        params![serde_json::to_string(j)?, j.id],
    )?;
    Ok(())
}
fn get(db: &Connection, id: &str, owner: Option<&str>) -> Result<Job> {
    let s: String = db
        .query_row(
            "SELECT body FROM jobs WHERE id=?1 AND (?2 IS NULL OR owner=?2)",
            params![id, owner],
            |r| r.get(0),
        )
        .context("文件不存在")?;
    Ok(serde_json::from_str(&s)?)
}
fn stamp(p: &Path) -> Result<u128> {
    Ok(fs::metadata(p)?
        .modified()?
        .duration_since(std::time::UNIX_EPOCH)?
        .as_millis())
}
impl Hub {
    fn new(root: PathBuf) -> Result<Self> {
        fs::create_dir_all(&root)?;
        let db = Connection::open(root.join("jobs.db"))?;
        db.execute_batch("PRAGMA journal_mode=WAL; CREATE TABLE IF NOT EXISTS jobs(id TEXT PRIMARY KEY, owner TEXT NOT NULL, token TEXT NOT NULL, body TEXT NOT NULL, UNIQUE(owner,token)); CREATE TABLE IF NOT EXISTS album(id TEXT PRIMARY KEY, poster TEXT, duration INTEGER, modified INTEGER);")?;
        db.execute_batch("CREATE TABLE IF NOT EXISTS arrivals(id TEXT PRIMARY KEY);
            CREATE TRIGGER IF NOT EXISTS job_received AFTER UPDATE OF body ON jobs
            WHEN json_extract(new.body,'$.status')='done' AND json_extract(old.body,'$.status')!='done'
                AND json_extract(new.body,'$.outgoing')=0 BEGIN
                INSERT OR IGNORE INTO arrivals VALUES(new.id); END;
            CREATE TRIGGER IF NOT EXISTS job_imported AFTER INSERT ON jobs
            WHEN json_extract(new.body,'$.status')='done' AND json_extract(new.body,'$.outgoing')=0 BEGIN
                INSERT OR IGNORE INTO arrivals VALUES(new.id); END;")?;
        // A crash during verification can safely replay the last block.
        db.execute("UPDATE jobs SET body=json_set(body,'$.status','running') WHERE json_extract(body,'$.status')='checking'",[])?;
        Ok(Self {
            root,
            db: Mutex::new(db),
        })
    }
    fn drain(&self, store: &loop_core::Store) -> Result<()> {
        let ids = {
            let db = self.db.lock().unwrap();
            let mut q = db.prepare("SELECT id FROM arrivals ORDER BY rowid LIMIT 100")?;
            q.query_map([], |r| r.get::<_, String>(0))?
                .collect::<rusqlite::Result<Vec<_>>>()?
        };
        for id in ids {
            store.conn().execute(
                "INSERT OR IGNORE INTO device_event(kind,object_id) VALUES('material.received',?1)",
                [format!("exchange:{id}")],
            )?;
            self.db
                .lock()
                .unwrap()
                .execute("DELETE FROM arrivals WHERE id=?1", [id])?;
        }
        Ok(())
    }
    fn list(&self, owner: Option<&str>) -> Result<Vec<Job>> {
        let db = self.db.lock().unwrap();
        let mut stm=db.prepare("SELECT body FROM jobs WHERE (?1 IS NULL OR owner=?1) ORDER BY (json_extract(body,'$.status') IN ('waiting','running') OR json_extract(body,'$.route')!='') DESC,rowid DESC LIMIT 1000")?;
        let mut items = vec![];
        for s in stm.query_map([owner], |r| r.get::<_, String>(0))? {
            items.push(serde_json::from_str(&s?)?)
        }
        Ok(items)
    }
    fn begin(
        &self,
        owner: &str,
        from: &str,
        token: &str,
        name: &str,
        size: u64,
        route: &str,
    ) -> Result<Job> {
        let name = safe_name(name)?;
        ensure!(
            size <= MAX && !token.is_empty() && token.len() <= 500,
            "文件超过 8 GB 或请求无效"
        );
        let db = self.db.lock().unwrap();
        if let Some(id) = db
            .query_row(
                "SELECT id FROM jobs WHERE owner=?1 AND token=?2",
                params![owner, token],
                |r| r.get::<_, String>(0),
            )
            .optional()?
        {
            let mut j = get(&db, &id, Some(owner))?;
            ensure!(j.name == name && j.size == size, "文件已变化");
            if j.status == "running" && !j.outgoing {
                if j.path.is_file() && !j.digest.is_empty() && manifest(&j.path)? == j.digest {
                    j.done = j.size;
                    j.status = "done".into();
                    j.verified = true;
                    save(&db, &j)?;
                } else if j.done > 0
                    && fs::metadata(j.part()).map(|m| m.len()).unwrap_or_default() < j.done
                {
                    j.done = 0;
                    save(&db, &j)?;
                }
            }
            return Ok(j);
        }
        let id = nonce();
        let dir = self.root.join(&id);
        fs::create_dir(&dir)?;
        let path = dir.join(&name);
        let mut job = Job {
            id,
            owner: owner.into(),
            from: from.into(),
            name,
            path,
            at: now(),
            size,
            done: 0,
            status: if route == "album" {
                "available"
            } else {
                "running"
            }
            .into(),
            outgoing: false,
            route: if route == "album" { "" } else { route }.into(),
            digest: String::new(),
            verified: false,
            modified: 0,
        };
        if size == 0 {
            fs::File::create_new(&job.path)?;
            job.status = "done".into()
        }
        db.execute(
            "INSERT INTO jobs VALUES(?1,?2,?3,?4)",
            params![job.id, owner, token, serde_json::to_string(&job)?],
        )?;
        Ok(job)
    }
    fn append(&self, owner: &str, id: &str, offset: u64, bytes: &[u8]) -> Result<Job> {
        self.append_checked(owner, id, offset, bytes, None)
    }
    fn append_checked(
        &self,
        owner: &str,
        id: &str,
        offset: u64,
        bytes: &[u8],
        digest: Option<&str>,
    ) -> Result<Job> {
        let db = self.db.lock().unwrap();
        let mut j = get(&db, id, Some(owner))?;
        ensure!(
            !j.outgoing && j.status == "running" && offset == j.done,
            "传输已停止或进度已变更"
        );
        ensure!(
            !bytes.is_empty() && bytes.len() <= CHUNK && offset + bytes.len() as u64 <= j.size,
            "分块大小无效"
        );
        if let Some(d) = digest {
            ensure!(
                d.len() == 64
                    && d.bytes().all(|c| c.is_ascii_hexdigit())
                    && (j.digest.is_empty() || j.digest == d),
                "源文件已变化，请重新选择"
            );
            j.digest = d.into();
        }
        let mut f = fs::OpenOptions::new()
            .create(true)
            .write(true)
            .truncate(false)
            .open(j.part())?;
        ensure!(f.metadata()?.len() >= offset, "暂存文件已损坏");
        f.seek(SeekFrom::Start(offset))?;
        f.write_all(bytes)?;
        j.done += bytes.len() as u64;
        if j.done == j.size {
            f.set_len(j.size)?;
            f.sync_all()?;
            drop(f);
            // Mark the final write in progress before releasing the shared DB lock.
            // Other transfers and cancellation remain available during a long hash.
            let expected = j.digest.clone();
            if !expected.is_empty() {
                let mut pending = j.clone();
                pending.status = "checking".into();
                pending.done = offset;
                save(&db, &pending)?;
                drop(db);
                let result = manifest(&j.part());
                let db = self.db.lock().unwrap();
                ensure!(
                    get(&db, id, Some(owner))?.status == "checking",
                    "传输已停止"
                );
                pending.status = "running".into();
                if result.as_deref().ok() != Some(expected.as_str()) {
                    pending.done = 0;
                    save(&db, &pending)?;
                    let _ = fs::remove_file(j.part());
                    anyhow::bail!("完整性校验失败，请重试");
                }
                j.verified = true;
                save(&db, &pending)?;
                fs::rename(j.part(), &j.path)?;
                j.status = "done".into();
                save(&db, &j)?;
                return Ok(j);
            }
            fs::rename(j.part(), &j.path)?;
            j.status = "done".into();
        }
        save(&db, &j)?;
        Ok(j)
    }
    fn queue(&self, owner: &str, name: &str, path: &Path) -> Result<Job> {
        let mut j = outgoing(owner, name, path)?;
        j.digest = manifest(path)?;
        ensure!(stamp(path)? == j.modified, "文件已变化");
        self.db.lock().unwrap().execute(
            "INSERT INTO jobs VALUES(?1,?2,?1,?3)",
            params![j.id, owner, serde_json::to_string(&j)?],
        )?;
        Ok(j)
    }
    fn cancel(&self, id: &str, owner: Option<&str>) -> Result<()> {
        let db = self.db.lock().unwrap();
        let mut j = get(&db, id, owner)?;
        if j.status != "done" {
            db.execute("DELETE FROM album WHERE id=?1", [&j.id])?;
            j.status = "cancelled".into();
            j.route.clear();
            if !j.outgoing {
                let _ = fs::remove_file(j.part());
            }
            save(&db, &j)?;
        }
        Ok(())
    }
    fn read(&self, id: &str, owner: &str, offset: u64) -> Result<Vec<u8>> {
        let db = self.db.lock().unwrap();
        let mut j = get(&db, id, Some(owner))?;
        ensure!(
            j.outgoing && matches!(j.status.as_str(), "waiting" | "running"),
            "已停止传输"
        );
        let bytes = chunk(&j, offset)?;
        j.status = "running".into();
        j.done = offset + bytes.len() as u64;
        save(&db, &j)?;
        Ok(bytes)
    }
    fn claim(&self, id: &str) -> Result<String> {
        let db = self.db.lock().unwrap();
        let mut j = get(&db, id, None)?;
        ensure!(!j.outgoing && j.status == "done", "接收尚未完成");
        let r = std::mem::take(&mut j.route);
        save(&db, &j)?;
        Ok(r)
    }
}
fn outgoing(owner: &str, from: &str, path: &Path) -> Result<Job> {
    ensure!(
        path.is_absolute() && fs::symlink_metadata(path)?.is_file(),
        "请选择本机文件"
    );
    let size = fs::metadata(path)?.len();
    ensure!(size <= MAX, "文件超过 8 GB");
    Ok(Job {
        id: nonce(),
        owner: owner.into(),
        from: from.into(),
        name: safe_name(
            path.file_name()
                .and_then(|s| s.to_str())
                .context("文件名")?,
        )?,
        path: path.canonicalize()?,
        at: now(),
        size,
        done: 0,
        status: "waiting".into(),
        outgoing: true,
        route: String::new(),
        digest: String::new(),
        verified: false,
        modified: stamp(path)?,
    })
}
fn chunk(j: &Job, offset: u64) -> Result<Vec<u8>> {
    ensure!(
        offset <= j.size
            && stamp(&j.path)? == j.modified
            && fs::symlink_metadata(&j.path)?.is_file(),
        "文件已变化，请重新发送"
    );
    let mut f = fs::File::open(&j.path)?;
    ensure!(f.metadata()?.len() == j.size, "文件已变化");
    f.seek(SeekFrom::Start(offset))?;
    let mut data = vec![0; CHUNK.min((j.size - offset) as usize)];
    f.read_exact(&mut data)?;
    Ok(data)
}

pub fn attachment(owner: &str, id: &str) -> Result<String, String> {
    (|| -> Result<_> {
        let j = get(&hub()?.db.lock().unwrap(), id, Some(owner))?;
        ensure!(!j.outgoing && j.status == "done", "附件尚未就绪");
        Ok(j.path.to_string_lossy().into_owned())
    })()
    .map_err(|e| e.to_string())
}
pub fn mobile(who: &Client, op: &str, v: Value) -> Result<Value, String> {
    (|| -> Result<_> {
        let h = hub()?;
        let id = || text(&v, "id");
        let owner = &who.id;
        match op {
            "list" => Ok(json!(
                h.list(Some(owner))?
                    .iter()
                    .map(Job::public)
                    .collect::<Vec<_>>()
            )),
            cmd if cmd.starts_with("share") => library::mobile(h, who, op, &v),
            "offer" => h.offer(who, &v),
            "begin" => Ok(h
                .begin(
                    owner,
                    &who.name,
                    text(&v, "token")?,
                    text(&v, "name")?,
                    number(&v, "size")?,
                    "",
                )?
                .public()),
            "append" => {
                let data = v["data"]
                    .as_str()
                    .filter(|s| s.len() <= CHUNK * 2)
                    .context("分块过大")?;
                Ok(h.append_checked(
                    owner,
                    id()?,
                    number(&v, "offset")?,
                    &STANDARD.decode(data)?,
                    v["digest"].as_str(),
                )?
                .public())
            }
            "read" => Ok(json!(STANDARD.encode(h.read(
                id()?,
                owner,
                number(&v, "offset")?
            )?))),
            "ack" => {
                let db = h.db.lock().unwrap();
                let mut j = get(&db, id()?, Some(owner))?;
                ensure!(
                    j.outgoing && j.done == j.size && j.status != "cancelled",
                    "文件尚未传完"
                );
                if let Some(d) = v["digest"].as_str() {
                    ensure!(!d.is_empty() && d == j.digest, "完整性校验失败");
                    j.verified = true;
                }
                j.status = "done".into();
                save(&db, &j)?;
                Ok(Value::Null)
            }
            "cancel" => {
                h.cancel(id()?, Some(owner))?;
                Ok(Value::Null)
            }
            _ => anyhow::bail!("未知操作"),
        }
    })()
    .map_err(|e| match e.to_string().as_str() {
        "完整性校验失败，请重试"
        | "源文件已变化，请重新选择"
        | "文件已变化，请重新发送"
        | "文件超过 8 GB 或请求无效" => e.to_string(),
        _ => "文件传输失败，请检查文件或重新选择".into(),
    })
}
fn copy_to(dir: &Path, path: &Path) -> Result<()> {
    fs::create_dir_all(dir)?;
    let src = outgoing("", "", path)?;
    for n in 0..10000 {
        let name = if n == 0 {
            src.name.clone()
        } else {
            format!("({n}) {}", src.name)
        };
        let dest = dir.join(name);
        match fs::File::create_new(&dest) {
            Ok(mut f) => {
                if let Err(e) = std::io::copy(&mut fs::File::open(path)?, &mut f) {
                    drop(f);
                    let _ = fs::remove_file(dest);
                    return Err(e.into());
                }
                return Ok(());
            }
            Err(e) if e.kind() == std::io::ErrorKind::AlreadyExists => continue,
            Err(e) => return Err(e.into()),
        }
    }
    anyhow::bail!("同名文件过多")
}
#[tauri::command]
pub async fn loop_exchange(
    app: tauri::AppHandle,
    op: String,
    data: Value,
) -> Result<Value, String> {
    desktop(app, &op, data).await.map_err(|e| e.to_string())
}
async fn desktop(app: tauri::AppHandle, op: &str, v: Value) -> Result<Value> {
    let h = hub()?;
    let paths = || serde_json::from_value::<Vec<PathBuf>>(v["paths"].clone());
    match op {
        "online" => Ok(json!(
            crate::relay_link::file_receivers()
                .into_iter()
                .map(|d| d.id)
                .collect::<Vec<_>>()
        )),
        "thumbnail" => thumbnail::local(serde_json::from_value(v["path"].clone())?).await,
        "album" | "poster" | "request" => h.album(op, &v),
        "list" => Ok(json!(
            h.list(None)?
                .into_iter()
                .filter(|j| j.status != "available")
                .collect::<Vec<_>>()
        )),
        "claim" => Ok(json!(h.claim(text(&v, "id")?)?)),
        "cancel" => {
            h.cancel(text(&v, "id")?, None)?;
            Ok(Value::Null)
        }
        "send" => {
            let device = text(&v, "device")?;
            let matched = crate::relay_link::file_receivers()
                .into_iter()
                .find(|d| d.id == device)
                .context("接收端当前不可用，请在目标设备上打开 Loop 移动版")?;
            let input = paths()?;
            let device = device.to_owned();
            tauri::async_runtime::spawn_blocking(move || {
                let mut rows = vec![];
                for p in input {
                    rows.push(h.queue(&device, &matched.name, &p)?);
                }
                Ok(json!(rows))
            })
            .await?
        }
        "save" => {
            let dir = app.path().download_dir()?.join("Loop");
            let files = paths()?;
            tokio::task::spawn_blocking(move || files.iter().try_for_each(|p| copy_to(&dir, p)))
                .await??;
            Ok(Value::Null)
        }
        "open" => lan::open(text(&v, "route")?, paths()?).await,
        "revoke" => {
            lan::revoke(text(&v, "id")?);
            Ok(Value::Null)
        }
        _ => anyhow::bail!("未知操作"),
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    #[test]
    fn interrupted_verified_upload_detects_bad_prefix_and_emits_once() -> Result<()> {
        let dir = std::env::temp_dir().join(nonce());
        let db = loop_core::Store::memory()?;
        {
            let h = Hub::new(dir.clone())?;
            let j = h.begin("a", "mobile", "token", "test.mov", 5, "")?;
            let src = dir.join("src");
            fs::write(&src, b"abcde")?;
            let d = manifest(&src)?;
            h.append_checked("a", &j.id, 0, b"abc", Some(&d))?;
            fs::write(j.part(), b"abd")?;
        }
        {
            let h = Hub::new(dir.clone())?;
            let j = h.begin("a", "mobile", "token", "test.mov", 5, "")?;
            assert!(
                h.append_checked("a", &j.id, 3, b"de", Some(&j.digest))
                    .is_err()
            );
            assert!(!j.path.exists());
            let j = h.begin("a", "mobile", "token", "test.mov", 5, "")?;
            assert_eq!(j.done, 0);
            assert!(
                h.append_checked("a", &j.id, 0, b"abcde", Some(&j.digest))?
                    .verified
            );
            h.drain(&db)?;
            h.drain(&db)?;
            assert_eq!(
                db.conn().query_row(
                    "SELECT count(*) FROM device_event WHERE kind='material.received'",
                    [],
                    |r| r.get::<_, usize>(0)
                )?,
                1
            );
        }
        fs::remove_dir_all(dir)?;
        Ok(())
    }

    #[test]
    fn resume_is_scoped_and_idempotent() {
        let dir = std::env::temp_dir().join(nonce());
        {
            let h = Hub::new(dir.clone()).unwrap();
            for bad in [
                "../x", "..", "", "NUL.txt", "C:bad", "a/b", ".pending", "x\\y",
            ] {
                assert!(safe_name(bad).is_err());
            }
            let j = h
                .begin("one", "手机", "client-key", "片段.mp4", 5, "draft:thread.1")
                .unwrap();
            assert!(h.append("two", &j.id, 0, b"abc").is_err());
            assert!(h.append("one", &j.id, 1, b"x").is_err());
            h.append("one", &j.id, 0, b"abc").unwrap();
            assert!(!j.path.exists());
        }
        {
            let h = Hub::new(dir.clone()).unwrap();
            let j = h
                .begin("one", "手机", "client-key", "片段.mp4", 5, "draft:thread.2")
                .unwrap();
            assert_eq!(j.done, 3);
            assert!(h.append("one", &j.id, 3, b"def").is_err());
            h.append("one", &j.id, 3, b"de").unwrap();
            assert_eq!(fs::read(&j.path).unwrap(), b"abcde");
            assert_eq!(h.claim(&j.id).unwrap(), "draft:thread.1");
            assert_eq!(h.claim(&j.id).unwrap(), "");
            assert!(h.list(Some("two")).unwrap().is_empty());
            let out = h.queue("two", "设备", &j.path).unwrap();
            assert!(out.public().get("path").is_none());
            assert!(h.read(&out.id, "one", 0).is_err());
            assert_eq!(h.read(&out.id, "two", 2).unwrap(), b"cde");
            h.cancel(&out.id, None).unwrap();
            assert!(h.read(&out.id, "two", 0).is_err());
            assert!(j.path.is_file());
        }
        fs::remove_dir_all(dir).unwrap();
    }
}

/// Feishu may replay a live message. Commit a single completed file even for chunked responses.
pub fn received(owner: &str, token: &str) -> Result<bool> {
    let db = hub()?.db.lock().unwrap();
    Ok(db.query_row(
        "SELECT EXISTS(SELECT 1 FROM jobs WHERE owner=?1 AND token=?2)",
        params![owner, token],
        |r| r.get(0),
    )?)
}
pub async fn receive_resource(
    owner: &str,
    token: &str,
    name: &str,
    mut response: reqwest::Response,
) -> Result<()> {
    use tokio::io::AsyncWriteExt;
    let h = hub()?;
    let name = safe_name(name)?;
    let id = nonce();
    let dir = h.root.join(&id);
    let path = dir.join(&name);
    let limit = 256 * 1024 * 1024u64;
    ensure!(
        response.content_length().unwrap_or(0) <= limit,
        "超出大小限制"
    );
    tokio::fs::create_dir(&dir).await?;
    struct Pending(PathBuf, bool);
    impl Drop for Pending {
        fn drop(&mut self) {
            if self.1 {
                return;
            }
            let _ = fs::remove_file(&self.0);
            if let Some(dir) = self.0.parent() {
                let _ = fs::remove_dir(dir);
            }
        }
    }
    let mut guard = Pending(path.clone(), false);
    let mut file = tokio::fs::File::create_new(&path).await?;
    let mut size = 0;
    while let Some(b) = response.chunk().await? {
        size += b.len() as u64;
        ensure!(size <= limit, "超出大小限制");
        file.write_all(&b).await?;
    }
    file.sync_all().await?;
    drop(file);
    let job = Job {
        id,
        owner: owner.into(),
        from: "飞书".into(),
        name,
        path,
        at: now(),
        size,
        done: size,
        status: "done".into(),
        outgoing: false,
        route: String::new(),
        digest: String::new(),
        verified: false,
        modified: 0,
    };
    if h.db.lock().unwrap().execute(
        "INSERT OR IGNORE INTO jobs VALUES(?1,?2,?3,?4)",
        params![job.id, owner, token, serde_json::to_string(&job)?],
    )? > 0
    {
        guard.1 = true;
    }
    Ok(())
}

pub fn revoke_device(owner: &str) {
    library::close(owner);
    if let Ok(h) = hub()
        && let Ok(rows) = h.list(Some(owner))
    {
        for j in rows.iter().filter(|j| j.status != "done") {
            let _ = h.cancel(&j.id, Some(owner));
        }
    }
}

#[tokio::test]
async fn scoped_mobile_files_and_feishu_replay() -> Result<()> {
    init(std::env::temp_dir().join(nonce()))?;
    let who = Client {
        id: "phone-test".into(),
        name: "手机".into(),
    };
    let request = |op: &str, v: Value| mobile(&who, op, v).map_err(anyhow::Error::msg);
    let j = request(
        "begin",
        json!({"token":"example","name":"test.txt","size":2}),
    )?;
    let id = text(&j, "id")?;
    assert!(attachment(&who.id, id).is_err());
    request(
        "append",
        json!({"id":id,"offset":0,"data":STANDARD.encode(b"ok")}),
    )?;
    assert!(attachment("different", id).is_err());
    assert!(request("read", json!({"id":id,"offset":0})).is_err());
    let path = attachment(&who.id, id).unwrap();
    let out = hub()?.queue(&who.id, &who.name, Path::new(&path))?;
    assert!(request("ack", json!({"id":out.id})).is_err());
    assert_eq!(
        request("read", json!({"id":out.id,"offset":0}))?,
        STANDARD.encode(b"ok")
    );
    request("ack", json!({"id":out.id}))?;
    assert!(request("read", json!({"id":out.id,"offset":0})).is_err());
    assert!(request("send", json!({"paths":["C:/example"]})).is_err());
    for _ in 0..2 {
        let response =
            reqwest::Response::from(hyper::Response::new(reqwest::Body::from("content")));
        receive_resource("feishu:mock", "message", "片段.mp4", response).await?;
    }
    let rows = hub()?.list(Some("feishu:mock"))?;
    assert_eq!(rows.len(), 1);
    assert_eq!(fs::read(&rows[0].path)?, b"content");
    Ok(())
}
