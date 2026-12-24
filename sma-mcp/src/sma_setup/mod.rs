//! 插件按需检查并补齐本机 SMA 环境，所有安装共用执行互斥锁。
mod environment;
mod portable;
pub(crate) mod process;
#[cfg(test)]
mod tests;

use environment::Environment;
#[cfg(test)]
use environment::{supported, trusted_wheel};
use serde::Serialize;
use std::{
    collections::BTreeMap,
    path::{Path, PathBuf},
    sync::{LazyLock, Mutex},
};

use tokio_util::sync::CancellationToken;

#[derive(Clone, Serialize)]
struct Tool {
    version: String,
    path: Option<PathBuf>,
}

// 每次完整扫描都重建快照；缺项不沿用上次成功状态。
#[derive(Default, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct View {
    revision: u64,
    tools: BTreeMap<String, Tool>,
    phase: &'static str,
    stage: String,
    error: Option<String>,
    ready: bool,
    doctor: Option<bool>,
    pub(crate) scripts: Vec<String>,
    pub(crate) bundle_version: Option<String>,
    pub(crate) bundle_source: Option<String>,
    #[serde(skip)]
    managed_driver: bool,
    can_install: bool,
    install_dir: PathBuf,
}
impl View {
    fn set(&mut self, key: &str, version: &str, path: Option<PathBuf>) {
        self.tools.insert(
            key.to_owned(),
            Tool {
                version: version.into(),
                path,
            },
        );
    }
    fn path(&self, k: &str) -> Option<&Path> {
        self.tools.get(k)?.path.as_deref()
    }
    fn version(&self, k: &str) -> &str {
        self.tools.get(k).map(|t| t.version.as_str()).unwrap_or("")
    }
    fn has(&self, k: &str) -> bool {
        self.tools.contains_key(k)
    }
    fn need_sma(&self) -> bool {
        !self.has("sma") && self.has("python") && self.has("wheel")
    }
    fn need_driver(&self) -> bool {
        self.has("node") && self.has("npm") && !self.has("driver")
    }
    fn needs_runtime(&self, key: &str) -> bool {
        !self.has(key) || (key == "node" && !self.has("npm") && !self.has("driver"))
    }
    fn can_install(&self) -> bool {
        self.need_sma()
            || self.need_driver()
            || ["python", "node", "java"]
                .iter()
                .any(|k| self.needs_runtime(k))
    }
    pub(crate) fn ready(&self) -> bool {
        ["python", "sma", "node", "appium", "driver", "adb", "java"]
            .iter()
            .all(|k| self.has(k))
    }
}

#[derive(Default)]
struct Setup {
    view: View,
    job: Option<CancellationToken>,
    running: usize,
}
static SETUP: LazyLock<Mutex<Setup>> = LazyLock::new(Default::default);

pub(crate) fn root() -> PathBuf {
    loop_core::settings::path().with_file_name("sma")
}
fn update(f: impl FnOnce(&mut Setup)) -> View {
    let view = {
        let mut setup = SETUP.lock().unwrap();
        f(&mut setup);
        let v = &mut setup.view;
        v.revision += 1;
        v.install_dir = root();
        v.ready = v.ready();
        v.can_install = v.can_install();
        v.clone()
    };

    view
}

pub fn loop_sma_env_state() -> View {
    SETUP.lock().unwrap().view.clone()
}

pub fn loop_sma_env_cancel() {
    let setup = SETUP.lock().unwrap();
    if let Some(job) = &setup.job {
        job.cancel();
    }
}

pub enum Action {
    Check,
    Choose(String, PathBuf),
}
pub fn start(action: Action) -> Result<(), String> {
    let cancel = CancellationToken::new();

    {
        let mut setup = SETUP.lock().unwrap();
        if setup.running > 0 {
            return Err("SMA 正在执行，请结束任务后再更换环境".into());
        }
        if setup.job.is_some() {
            return if matches!(action, Action::Check) {
                Ok(())
            } else {
                Err("请等本次检查或安装结束".into())
            };
        }
        setup.job = Some(cancel.clone());
    }
    update(|s| {
        s.view.phase = "checking";
        s.view.stage = "check".into();
        s.view.error = None;
    });
    tokio::spawn(async move {
        let mut env = Environment {
            root: root(),
            cancel: cancel.clone(),
        };
        let mut result = Ok(());
        if let Action::Choose(key, path) = action {
            result = env.choose(&key, path).await;
        }
        if result.is_ok() {
            result = match std::env::current_exe() {
                Ok(dir) => env.prepare_bundle(dir.parent().unwrap()).await,
                Err(e) => Err(e.to_string()),
            };
        }
        let mut view = env.scan().await;
        if result.is_ok() && view.can_install() && !cancel.is_cancelled() {
            update(|s| {
                view.revision = s.view.revision;
                view.phase = "installing";
                view.stage = "check".into();
                s.view = view.clone();
            });
            let stage = |name: &str| {
                update(|s| s.view.stage = name.to_owned());
            };
            result = env.install(&view, stage).await;
            if result.is_ok() && !cancel.is_cancelled() {
                stage("verify");
            }
            // 取消后也要展示实际完成的项，允许从缺少的步骤重试。
            env.cancel = CancellationToken::new();
            view = env.scan().await;
            if result.is_ok() && (view.can_install() || !view.has("sma") || !view.has("driver")) {
                result = Err("安装后验证未通过，请检查版本和依赖后重试".into());
            }
        }
        update(|s| {
            view.revision = s.view.revision;
            view.stage = std::mem::take(&mut s.view.stage);
            view.phase = if cancel.is_cancelled() {
                "cancelled"
            } else if let Err(e) = result {
                view.error = Some(e);
                "error"
            } else {
                "done"
            };
            s.view = view;
            s.job = None;
        });
    });
    Ok(())
}
/// 检查与执行使用相同的 Python、Node、adb、SDK 和驱动目录。执行期间禁止更换或安装组件。
pub(crate) struct Runtime {
    pub python: PathBuf,
    pub adb: PathBuf,
    pub server: tokio::process::Command,
    _lease: Lease,
}
struct Lease;
impl Drop for Lease {
    fn drop(&mut self) {
        SETUP.lock().unwrap().running -= 1;
    }
}
pub(crate) fn runtime() -> anyhow::Result<Runtime> {
    let mut setup = SETUP.lock().unwrap();
    anyhow::ensure!(setup.job.is_none(), "SMA 环境正在检查或安装，请稍后再试");
    let view = setup.view.clone();
    acquire(&mut setup, &view)
}

fn acquire(setup: &mut Setup, view: &View) -> anyhow::Result<Runtime> {
    anyhow::ensure!(view.ready(), "SMA 运行环境尚未就绪，请稍后重试");
    let env = Environment {
        root: root(),
        cancel: CancellationToken::new(),
    };
    let server = env.server_command(view);
    let python = view.path("sma").unwrap().to_owned();
    let adb = view.path("adb").unwrap().to_owned();
    setup.running += 1;
    Ok(Runtime {
        python,
        adb,
        server,
        _lease: Lease,
    })
}

#[cfg(test)]
pub(crate) fn test_runtime(python: PathBuf) -> Runtime {
    SETUP.lock().unwrap().running += 1;
    Runtime {
        python,
        adb: loop_device::adb::adb_path(),
        server: process::command(Path::new("appium"), None),
        _lease: Lease,
    }
}
