//! One socket and pairing state per app, one shared idea store and preview worker.
use super::*;
use std::{io::Write, path::Path};

pub struct Inboxes {
    pub(super) cache: Cache,
    pub(super) shared: Inbox,
    // The last unconfigured slot lets a QR scan become a new bot without
    // changing the identity of the settings panel during polling.
    bots: Mutex<Vec<(String, Inbox)>>,
}

impl Inboxes {
    pub fn start(path: PathBuf, core: Gateway, store: Arc<Store>, bus: EventBus) -> Self {
        let cache = Cache::open(&path.with_extension("reading.sqlite"));
        let blank = Inbox {
            path,
            core: core.clone(),
            store: store.clone(),
            bus: bus.clone(),
            state: Default::default(),
        };
        let mut bots = vec![];
        match read_configs(&blank.path) {
            Ok(configs) => {
                for config in configs {
                    let bot = blank.fresh();
                    bot.activate(&mut bot.lock(), config);
                    bots.push((slot(), bot));
                }
            }
            Err(_) => blank.lock().error = READ_ERROR.into(),
        }
        let shared = blank.fresh();
        bots.push((slot(), blank));
        tauri::async_runtime::spawn(preview::worker(
            store.clone(),
            bus,
            core.clone(),
            cache.clone(),
        ));
        Self {
            cache,
            shared,
            bots: Mutex::new(bots),
        }
    }

    pub(super) fn configure(
        &self,
        action: &str,
        bot: Option<&str>,
        app: &str,
        secret: &str,
        history: bool,
        label: &str,
    ) -> Result<Value> {
        let mut bots = self.bots.lock().unwrap_or_else(|e| e.into_inner());
        if action != "status" {
            let i = bots
                .iter()
                .position(|(id, _)| Some(id.as_str()) == bot)
                .ok_or_else(|| anyhow::anyhow!("机器人已移除，请重新选择"))?;
            let inbox = &bots[i].1;
            match action {
                "rename" => {
                    let mut s = inbox.lock();
                    ensure!(!s.config.app.is_empty(), "请先连接机器人");
                    let label = label.trim();
                    ensure!(label.chars().count() <= 32, "备注名最多 32 个字");
                    let mut config = s.config.clone();
                    config.label = label.into();
                    inbox.persist(&config)?;
                    s.config = config;
                }
                "disconnect" => {
                    ensure!(!inbox.lock().config.app.is_empty(), "请先连接机器人");
                    inbox.configure(action, app, secret, history)?;
                    bots.remove(i);
                }
                _ => {
                    inbox.configure(action, app, secret, history)?;
                }
            }
        }
        let mut statuses: Vec<_> = bots
            .iter()
            .map(|(id, inbox)| {
                let mut state = inbox.lock().status();
                state["id"] = json!(id);
                state
            })
            .collect();
        if !statuses.iter().any(|s| s["app"] == "") {
            let id = slot();
            let inbox = self.shared.fresh();
            let mut state = inbox.lock().status();
            state["id"] = json!(id);
            statuses.push(state);
            bots.push((id, inbox));
        }
        Ok(Value::Array(statuses))
    }
}

fn slot() -> String {
    format!("{:016x}", rand::random::<u64>())
}

const READ_ERROR: &str = "无法读取飞书配置，已保留原文件，请检查工作库目录。";
const WRITE_ERROR: &str = "无法保存飞书配置，请检查工作库目录权限。";

// A single bot retains the original format, including existing pairing and cursor.
fn read_configs(path: &Path) -> Result<Vec<Config>> {
    let bytes = match std::fs::read(path) {
        Ok(bytes) => bytes,
        Err(e) if e.kind() == std::io::ErrorKind::NotFound => return Ok(vec![]),
        Err(e) => return Err(e.into()),
    };
    let configs = match serde_json::from_slice::<Config>(&bytes) {
        Ok(config) => vec![config],
        Err(_) => serde_json::from_slice::<Vec<Config>>(&bytes)?,
    };
    let mut apps = std::collections::HashSet::new();
    for c in &configs {
        ensure!(!c.app.is_empty() && apps.insert(&c.app), READ_ERROR);
    }
    Ok(configs)
}

fn write_configs(path: &Path, configs: &[Config]) -> Result<()> {
    if configs.is_empty() {
        if path.try_exists()? {
            std::fs::remove_file(path)?;
        }
        return Ok(());
    }
    let tmp = path.with_added_extension("tmp");
    let mut opts = std::fs::OpenOptions::new();
    opts.write(true).truncate(true).create(true);
    #[cfg(unix)]
    {
        use std::os::unix::fs::OpenOptionsExt;
        opts.mode(0o600);
    }
    let mut file = opts.open(&tmp)?;
    if let [only] = configs {
        serde_json::to_writer(&mut file, only)?;
    } else {
        serde_json::to_writer(&mut file, configs)?;
    }
    file.flush()?;
    file.sync_all()?;
    drop(file);
    std::fs::rename(tmp, path)?;
    Ok(())
}

// Pairing, QR completion and history checkpoints run on separate tasks.
// Serialize the complete read/modify/replace operation without locking another bot.
static WRITER: Mutex<()> = Mutex::new(());

#[cfg(test)]
mod tests;

impl Inbox {
    fn fresh(&self) -> Self {
        Self {
            state: Default::default(),
            ..self.clone()
        }
    }

    pub(super) fn save_config(&self, c: &Config, adding: bool) -> Result<(), &'static str> {
        let _guard = WRITER.lock().unwrap_or_else(|e| e.into_inner());
        let mut configs = read_configs(&self.path).map_err(|_| READ_ERROR)?;
        match configs.iter_mut().find(|old| old.app == c.app) {
            Some(_) if adding => return Err("这个机器人已连接，请选择其他机器人。"),
            Some(old) => *old = c.clone(),
            None => configs.push(c.clone()),
        }
        write_configs(&self.path, &configs).map_err(|_| WRITE_ERROR)
    }

    pub(super) fn persist(&self, c: &Config) -> Result<()> {
        self.save_config(c, false).map_err(anyhow::Error::msg)
    }

    pub(super) fn remove_config(&self, app: &str) -> Result<()> {
        let _guard = WRITER.lock().unwrap_or_else(|e| e.into_inner());
        let mut configs = read_configs(&self.path).map_err(|_| anyhow::anyhow!(READ_ERROR))?;
        configs.retain(|c| c.app != app);
        write_configs(&self.path, &configs).map_err(|_| anyhow::anyhow!(WRITE_ERROR))
    }
}
