use super::{
    process::{candidates, command, install, probe},
    *,
};
use sha2::{Digest, Sha256};
use sma_mcp::catalog::{self, ScriptFile};
use std::fs;
use tokio::process::Command;

const WHEEL: &str = "sma_autoui-1.5.0-py3-none-any.whl";
const SHA: &str = "331a1748926aa3c40c2bdfc3bf07ca58b555145d9030c0fe4ea1a6fcc157ccb3";
// 即使上次创建 venv 时被取消，也不能误用缺失 pyvenv.cfg 的解释器安装到系统目录。
const CHECK_VENV: &str = r#"import sys, pathlib, pip
assert sys.version_info >= (3,12) and sys.prefix != sys.base_prefix
assert pathlib.Path(sys.prefix).resolve() == pathlib.Path(sys.argv[1]).resolve()"#;
const CHECK_SMA: &str = r#"import sys,json,importlib.metadata as m
assert sys.prefix != sys.base_prefix and sys.version_info >= (3,12)
dist = m.distribution('sma-autoui')
assert dist.version == '1.5.0'
archive = json.loads(dist.read_text('direct_url.json'))['archive_info']
assert archive.get('hashes', {}).get('sha256', archive.get('hash','').removeprefix('sha256=')) == sys.argv[1]
import sma_autoui, appium
print('1.5.0')"#;

pub(super) fn trusted_wheel(bytes: &[u8]) -> bool {
    format!("{:x}", Sha256::digest(bytes)) == SHA
}
fn wheel_bytes(path: &Path) -> Option<Vec<u8>> {
    let meta = fs::metadata(path).ok()?;
    if !meta.is_file() || meta.len() > 8 * 1024 * 1024 {
        return None;
    }
    fs::read(path).ok().filter(|b| trusted_wheel(b))
}

fn numeric(s: &str) -> Option<(u32, u32)> {
    let mut it = s
        .trim()
        .trim_start_matches("Python ")
        .trim_start_matches('v')
        .split('.');
    Some((it.next()?.parse().ok()?, it.next()?.parse().ok()?))
}
pub(super) fn supported(key: &str, text: &str) -> bool {
    let Some((major, minor)) = numeric(text) else {
        return false;
    };
    match key {
        "python" => major == 3 && minor >= 12,
        "node" => major >= 18,
        "npm" => major >= 8,
        "appium" => (major == 2 && minor >= 5) || major == 3,
        _ => false,
    }
}

#[derive(Default, Serialize, serde::Deserialize)]
struct Choices {
    python: Option<PathBuf>,
    node: Option<PathBuf>,
}

pub(super) struct Environment {
    pub root: PathBuf,
    pub cancel: CancellationToken,
}
impl Environment {
    fn choices(&self) -> Choices {
        fs::read(self.root.join("paths.json"))
            .ok()
            .and_then(|b| serde_json::from_slice(&b).ok())
            .unwrap_or_default()
    }
    fn venv_python(&self) -> PathBuf {
        self.root.join(if cfg!(windows) {
            "venv/Scripts/python.exe"
        } else {
            "venv/bin/python"
        })
    }
    fn appium(&self) -> PathBuf {
        self.root.join(if cfg!(windows) {
            "npm/appium.cmd"
        } else {
            "npm/bin/appium"
        })
    }
    fn driver_home(&self) -> PathBuf {
        self.root.join("appium")
    }
    fn wheel(&self) -> PathBuf {
        self.root.join(WHEEL)
    }
    pub async fn prepare_bundle(&self, assets: &Path) -> Result<(), String> {
        if wheel_bytes(&self.wheel()).is_none() {
            self.choose("wheel", assets.join(WHEEL)).await?;
        }
        let scripts = self.root.join("script");
        if !catalog::scripts().all(|s| s.source(&scripts).is_ok()) {
            self.choose("scripts", assets.join("script")).await?;
        }
        Ok(())
    }
    async fn version(&self, key: &str, path: &Path, node: Option<&Path>) -> Option<String> {
        let mut cmd = command(path, node);
        if key == "appium" && path == self.appium() {
            cmd.env("APPIUM_HOME", self.driver_home());
        }
        if key == "python" {
            cmd.arg("-I");
        }
        let out = probe(cmd.arg("--version"), &self.cancel).await?;
        out.lines()
            .rev()
            .find(|s| supported(key, s))
            .map(|s| s.trim().trim_start_matches("Python ").to_owned())
    }
    pub async fn choose(&self, key: &str, path: PathBuf) -> Result<(), String> {
        if key == "scripts" {
            if !path.is_absolute() || !path.is_dir() {
                return Err("请选择 script 目录".into());
            }
            let manifest = catalog::read_manifest(&path).map_err(|e| e.to_string())?;
            let staging = self
                .root
                .join(format!("script.next-{}", rand::random::<u64>()));
            fs::create_dir_all(&staging).map_err(|e| e.to_string())?;
            let mut imported = 0;
            let result = (|| {
                for script in catalog::scripts() {
                    let source = script.source(&path).map_err(|e| e.to_string())?;
                    let target = staging.join(format!("{}.py", script.id()));
                    fs::create_dir_all(target.parent().unwrap()).map_err(|e| e.to_string())?;
                    fs::write(target, source).map_err(|e| e.to_string())?;
                    imported += 1;
                }
                if imported == 0 {
                    return Err("此目录不含已验证版本的 SMA 脚本".to_owned());
                }
                let current = self.root.join("script");
                let backup = self.root.join("script.previous");
                let _ = fs::remove_dir_all(&backup);
                if current.is_dir() {
                    fs::rename(&current, &backup).map_err(|e| e.to_string())?;
                }
                if let Err(e) = fs::rename(&staging, &current) {
                    if backup.is_dir() {
                        let _ = fs::rename(&backup, &current);
                    }
                    return Err(e.to_string());
                }
                let record = serde_json::json!({"bundle_version": manifest.as_ref().map(|m| m.bundle_version.as_str()), "source": if manifest.is_some() { "bundle" } else { "legacy" }});
                if let Err(e) = fs::write(
                    self.root.join("bundle.json"),
                    serde_json::to_vec(&record).unwrap(),
                ) {
                    let _ = fs::remove_dir_all(&current);
                    if backup.is_dir() {
                        let _ = fs::rename(&backup, &current);
                    }
                    return Err(e.to_string());
                }
                let _ = fs::remove_dir_all(&backup);
                Ok(())
            })();
            if result.is_err() {
                let _ = fs::remove_dir_all(&staging);
            }
            return result;
        }
        if !path.is_absolute() || !path.is_file() {
            return Err("请选择本机文件".into());
        }
        fs::create_dir_all(&self.root).map_err(|e| e.to_string())?;
        if key == "wheel" {
            let bytes = wheel_bytes(&path).ok_or("SMA 1.5.0 安装包校验失败")?;
            return fs::write(self.wheel(), bytes).map_err(|e| e.to_string());
        }
        let name = path
            .file_stem()
            .and_then(|s| s.to_str())
            .unwrap_or("")
            .to_ascii_lowercase();
        let expected = match key {
            "node" => name == "node" || name == "nodejs",
            "python" => name
                .strip_prefix("python")
                .is_some_and(|rest| rest.chars().all(|c| c.is_ascii_digit() || c == '.')),
            _ => false,
        };
        if !expected || self.version(key, &path, None).await.is_none() {
            return Err(
                "版本不符或无法运行，请选择 Python 3.12+ 或 Node.js 18+ 的可执行文件".into(),
            );
        }
        let mut paths = self.choices();
        if key == "node" {
            paths.node = Some(path);
        } else {
            paths.python = Some(path);
        }
        fs::write(
            self.root.join("paths.json"),
            serde_json::to_vec(&paths).map_err(|e| e.to_string())?,
        )
        .map_err(|e| e.to_string())
    }
    async fn find(&self, view: &mut View, key: &str, first: Option<PathBuf>) {
        let node = view.path("node").map(Path::to_owned);
        let dir = if key == "npm" || key == "appium" {
            node.as_deref().and_then(Path::parent)
        } else {
            None
        };
        let managed = match key {
            "python" | "node" => Some(self.portable(key)),
            _ => None,
        };
        for path in first.into_iter().chain(managed).chain(candidates(key, dir)) {
            if !path.is_file() {
                continue;
            }
            if let Some(v) = self.version(key, &path, node.as_deref()).await {
                view.set(key, &v, Some(path));
                break;
            }
        }
    }
    fn driver_cmd(&self, view: &View, managed: bool) -> Command {
        let mut cmd = command(view.path("appium").unwrap(), view.path("node"));
        if managed {
            cmd.env("APPIUM_HOME", self.driver_home());
        }
        cmd
    }
    pub(super) fn server_command(&self, view: &View) -> Command {
        let mut doctor = self.driver_cmd(view, view.managed_driver);
        if let Some(java) = view.path("java").and_then(|p| p.canonicalize().ok())
            && let Some(jdk) = java.parent().and_then(Path::parent)
        {
            doctor.env("JAVA_HOME", jdk);
        }
        let sdk = ["ANDROID_HOME", "ANDROID_SDK_ROOT"]
            .into_iter()
            .filter_map(std::env::var_os)
            .map(PathBuf::from)
            .find(|p| p.join("platform-tools").is_dir())
            .or_else(|| view.path("adb")?.parent()?.parent().map(Path::to_owned));
        if let Some(sdk) = sdk.filter(|p| p.join("platform-tools").is_dir()) {
            doctor.env("ANDROID_HOME", sdk);
        }
        doctor
    }
    async fn check_driver(&self, view: &mut View) {
        if !view.has("appium") {
            return;
        }
        for managed in [true, false] {
            if managed && !self.driver_home().is_dir() {
                continue;
            }
            let mut cmd = self.driver_cmd(view, managed);
            let Some(out) = probe(
                cmd.args(["driver", "list", "--installed", "--json"]),
                &self.cancel,
            )
            .await
            else {
                continue;
            };
            let Ok(data) = serde_json::from_str::<serde_json::Value>(&out) else {
                continue;
            };
            let d = &data["uiautomator2"];
            if let Some(v) = d["version"].as_str() {
                if d["invalid"].as_bool() == Some(true)
                    || (view.version("appium").starts_with('2')
                        && numeric(v).is_some_and(|(m, _)| m >= 5))
                {
                    continue;
                }
                view.managed_driver = managed;
                view.set("driver", v, d["installPath"].as_str().map(PathBuf::from));
                let mut doctor = self.server_command(view);
                view.doctor = Some(
                    probe(
                        doctor.args(["driver", "doctor", "uiautomator2"]),
                        &self.cancel,
                    )
                    .await
                    .is_some(),
                );
                break;
            }
        }
    }
    pub async fn scan(&self) -> View {
        let mut view = View::default();
        view.scripts = loop_core::sma::scripts()
            .filter(|s| s.source(&self.root.join("script")).is_ok())
            .map(|s| s.id().to_owned())
            .collect();
        let bundle = fs::read(self.root.join("bundle.json"))
            .ok()
            .and_then(|b| serde_json::from_slice::<serde_json::Value>(&b).ok());
        view.bundle_version = bundle
            .as_ref()
            .and_then(|v| v["bundle_version"].as_str().map(str::to_owned));
        view.bundle_source = bundle.and_then(|v| v["source"].as_str().map(str::to_owned));
        let choices = self.choices();
        self.find(&mut view, "python", choices.python).await;
        let python = self.venv_python();
        if python.is_file()
            && probe(
                command(&python, None).args(["-I", "-c", CHECK_SMA, SHA]),
                &self.cancel,
            )
            .await
            .as_deref()
                == Some("1.5.0")
            && probe(
                command(&python, None).args(["-I", "-m", "pip", "check"]),
                &self.cancel,
            )
            .await
            .is_some()
        {
            view.set("sma", "1.5.0", Some(python));
        }
        if wheel_bytes(&self.wheel()).is_some() {
            view.set("wheel", "1.5.0", Some(self.wheel()));
        }
        self.find(&mut view, "node", choices.node).await;
        if view.has("node") {
            self.find(&mut view, "npm", None).await;
            self.find(&mut view, "appium", Some(self.appium())).await;
        }
        // The desktop can finish installing platform-tools after this MCP
        // process has cached a missing adb. Re-scan on each environment check.
        let adb = loop_device::adb::reresolve_adb().unwrap_or_else(loop_device::adb::adb_path);
        if let Some(out) = probe(command(&adb, None).arg("version"), &self.cancel).await {
            if let Some(v) = out
                .lines()
                .next()
                .and_then(|l| l.strip_prefix("Android Debug Bridge version "))
            {
                view.set("adb", v, Some(adb));
            }
        }
        self.java(&mut view).await;
        self.check_driver(&mut view).await;
        view
    }
    async fn java(&self, view: &mut View) {
        let jdk = std::env::var_os("JAVA_HOME").map(PathBuf::from);
        #[cfg(target_os = "macos")]
        let jdk = if jdk.is_none() {
            probe(
                &mut command(Path::new("/usr/libexec/java_home"), None),
                &self.cancel,
            )
            .await
            .map(PathBuf::from)
        } else {
            jdk
        };
        let bin = jdk.map(|p| p.join("bin"));
        for java in std::iter::once(self.portable("java")).chain(candidates("java", bin.as_deref()))
        {
            if !java.is_file() || (cfg!(target_os = "macos") && java == Path::new("/usr/bin/java"))
            {
                continue;
            }
            if let Some(text) = probe(command(&java, None).arg("--version"), &self.cancel).await {
                if let Some(v) = text
                    .lines()
                    .next()
                    .and_then(|l| l.split_whitespace().nth(1))
                    .filter(|v| numeric(v).is_some_and(|(major, _)| major >= 11))
                {
                    view.set("java", v, Some(java));
                    break;
                }
            }
        }
    }
    async fn usable_venv(&self) -> bool {
        let python = self.venv_python();
        python.is_file()
            && probe(
                command(&python, None)
                    .args(["-I", "-c", CHECK_VENV])
                    .arg(self.root.join("venv")),
                &self.cancel,
            )
            .await
            .is_some()
    }
    pub async fn install(&self, view: &View, stage: impl Fn(&str)) -> Result<(), String> {
        fs::create_dir_all(&self.root).map_err(|e| e.to_string())?;
        let mut provisioned = false;
        for key in ["python", "node", "java"] {
            if view.needs_runtime(key) {
                stage(key);
                self.provision(key).await?;
                provisioned = true;
            }
        }
        let refreshed;
        let view = if provisioned {
            refreshed = self.scan().await;
            for key in ["python", "node", "java"] {
                if refreshed.needs_runtime(key) {
                    return Err(format!("{key} 安装后验证未通过"));
                }
            }
            &refreshed
        } else {
            view
        };
        if view.need_sma() {
            let python = self.venv_python();
            let existing = self.usable_venv().await;
            if !existing {
                stage("venv");
                install(
                    command(view.path("python").unwrap(), None)
                        .args(["-I", "-m", "venv"])
                        .arg(self.root.join("venv")),
                    &self.cancel,
                )
                .await?;
            }
            if !self.usable_venv().await {
                return Err("没有可用的独立 Python 环境，请检查 venv 和 pip".into());
            }
            stage("sma");
            if wheel_bytes(&self.wheel()).is_none() {
                return Err("SMA 安装包校验失败".into());
            }
            // 同版号的 wheel 也可能更新。先只替换本地包，再按正常流程补缺失依赖。
            if existing {
                install(
                    command(&python, None)
                        .args([
                            "-I",
                            "-m",
                            "pip",
                            "install",
                            "--require-virtualenv",
                            "--no-index",
                            "--no-deps",
                            "--force-reinstall",
                        ])
                        .arg(self.wheel()),
                    &self.cancel,
                )
                .await?;
            }
            install(
                command(&python, None)
                    .args([
                        "-I",
                        "-m",
                        "pip",
                        "install",
                        "--only-binary=:all:",
                        "--no-input",
                        "--require-virtualenv",
                    ])
                    .arg(self.wheel()),
                &self.cancel,
            )
            .await?;
        }
        if view.need_driver() {
            let mut selected = view.clone();
            // P0 验证的驱动只搭配 Appium 2；不改用户的全局 CLI 或 ~/.appium。
            if !view.version("appium").starts_with('2') {
                stage("appium");
                let mut npm = command(view.path("npm").unwrap(), view.path("node"));
                install(
                    npm.env("APPIUM_HOME", self.driver_home())
                        .env("npm_config_prefix", self.root.join("npm"))
                        .args(["install", "--global", "appium@2.11.5"]),
                    &self.cancel,
                )
                .await?;
                selected.set("appium", "2.11.5", Some(self.appium()));
            }
            stage("driver");
            fs::create_dir_all(self.driver_home()).map_err(|e| e.to_string())?;
            install(
                self.driver_cmd(&selected, true)
                    .args(["driver", "install", "uiautomator2@4.2.9"]),
                &self.cancel,
            )
            .await?;
        }
        Ok(())
    }
}
