//! Prepare only the two server APKs. Starting an Appium session would take
//! Android's accessibility connection away from Loop's reader.
use super::{LIFETIME, MONITOR, VIEW};
use crate::engine::Engine;
use anyhow::{Context, Result, ensure};
use loop_core::view::PhoneView;
use loop_device::{adb, reader};
use serde_json::{Value, json};
use std::{
    path::{Path, PathBuf},
    sync::{Arc, atomic::Ordering},
    time::Duration,
};
use tauri::{AppHandle, Emitter};
use tokio::{sync::Notify, time::timeout};

#[cfg(test)]
mod tests;
const SERVER: &str = "io.appium.uiautomator2.server";
const TEST: &str = "io.appium.uiautomator2.server.test";
static WAKE: Notify = Notify::const_new();

pub fn wake() {
    WAKE.notify_one();
}

// Reuse the network reconnect scan, independently of model restart backoff.
pub async fn watch(app: AppHandle, engine: Arc<Engine>) {
    while !engine.stop.load(Ordering::SeqCst) {
        engine.reconnect_phones(&app).await;
        tokio::select! {
            _ = WAKE.notified() => {},
            _ = tokio::time::sleep(Duration::from_secs(5)) => {},
        }
    }
}

fn update(app: &AppHandle, change: impl FnOnce(&mut Value) -> bool) {
    let mut view = VIEW.lock().unwrap();
    if !change(&mut view) {
        return;
    }
    view["revision"] = json!(view["revision"].as_u64().unwrap_or_default() + 1);
    let snapshot = view.clone();
    drop(view);
    let _ = app.emit("loop://sma-env", snapshot);
}

fn idle(engine: &Engine, p: &PhoneView) -> bool {
    p.running.is_none()
        && !engine.orch.is_reserved(&p.id)
        && !engine.orch.takeover(&p.id).is_held()
        && !engine.stop.load(Ordering::SeqCst)
}

pub fn preparing(serial: &str) -> bool {
    matches!(
        VIEW.lock().unwrap()["phoneSetup"][serial]["status"].as_str(),
        Some("checking" | "installing")
    )
}

// A denied installation must not bring up the phone's installer on every
// scheduled run. A disconnect or an explicit environment check resets it.
pub fn check_install(serial: &str) -> Result<()> {
    let view = VIEW.lock().unwrap();
    let row = &view["phoneSetup"][serial];
    if row["blocked"] == true
        && let Some(error) = row["error"].as_str()
    {
        anyhow::bail!("{error}。请在「设置 → 设备与云机 → 查看环境」重新检查");
    }
    Ok(())
}

fn retain_connected(view: &mut Value, connected: &[&PhoneView]) -> bool {
    let Some(rows) = view["phoneSetup"].as_object_mut() else {
        return false;
    };
    let count = rows.len();
    rows.retain(|serial, row| {
        connected
            .iter()
            .any(|p| p.serial == *serial && row["id"] == p.id)
    });
    count != rows.len()
}

pub fn observe(app: &AppHandle, engine: &Arc<Engine>, phones: &[PhoneView], online: &[String]) {
    let Ok(_monitor) = MONITOR.try_read() else {
        return;
    };
    let Ok(_plugin) = LIFETIME.try_read() else {
        return;
    };
    let driver = {
        let view = VIEW.lock().unwrap();
        if view["phase"] != "done" || view["ready"] != true {
            return;
        }
        view["tools"]["driver"]["path"].as_str().map(PathBuf::from)
    };
    if !super::enabled() {
        return;
    }
    let connected: Vec<_> = phones
        .iter()
        .filter(|p| sma_mcp::catalog::safe_serial(&p.serial) && online.contains(&p.serial))
        .collect();
    update(app, |view| retain_connected(view, &connected));
    for p in connected {
        if !idle(engine, p) || !VIEW.lock().unwrap()["phoneSetup"][&p.serial].is_null() {
            continue;
        }
        // A real task takes the writer lock. It either goes first or waits
        // for the APK verification, never races another install.
        let Ok(permit) = reader::read_permit(&p.serial) else {
            continue;
        };
        let (Ok(monitor), Ok(plugin)) = (MONITOR.try_read(), LIFETIME.try_read()) else {
            continue;
        };
        let mut ticket = 0;
        update(app, |view| {
            if !view["phoneSetup"][&p.serial].is_null() {
                return false;
            }
            ticket = view["revision"].as_u64().unwrap_or_default() + 1;
            view["phoneSetup"][&p.serial] =
                json!({"id":p.id, "name":p.name, "ticket":ticket, "status":"checking"});
            true
        });
        if ticket == 0 {
            continue;
        }
        let (app, engine, driver) = (app.clone(), engine.clone(), driver.clone());
        let (id, serial) = (p.id.clone(), p.serial.clone());
        tauri::async_runtime::spawn(async move {
            let _guards = (permit, monitor, plugin);
            let before_install = || {
                // A task may have started waiting for our read permit. Finish
                // the pair, but always recheck binding and manual takeover.
                ensure!(
                    super::enabled()
                        && !engine.stop.load(Ordering::SeqCst)
                        && !engine.orch.takeover(&id).is_held()
                        && loop_core::view::phones(&engine.store)?
                            .iter()
                            .any(|p| p.id == id && p.serial == serial),
                    "手机已变化或正在使用"
                );
                let mut current = false;
                update(&app, |view| {
                    if view["phoneSetup"][&serial]["ticket"] != ticket {
                        return false;
                    }
                    current = true;
                    let row = &mut view["phoneSetup"][&serial];
                    row["status"] = json!("installing");
                    row["blocked"] = json!(true);
                    true
                });
                ensure!(current, "手机已断开");
                Ok(())
            };
            let result = prepare(driver.as_deref(), |action| {
                run(&serial, action, &before_install)
            })
            .await;
            if let Err(e) = &result {
                log::warn!("SMA 手机组件检查 {id}: {e:#}");
            }
            update(&app, |view| {
                if view["phoneSetup"][&serial]["ticket"] != ticket {
                    return false;
                }
                let row = &mut view["phoneSetup"][&serial];
                if let Err(e) = result {
                    if e.is::<Disabled>() {
                        row["blocked"] = json!(true);
                    }
                    row["status"] = json!("error");
                    row["error"] = json!(e.to_string());
                } else {
                    log::info!("SMA 手机组件已就绪 {id}");
                    row["blocked"] = json!(false);
                    row["status"] = json!("ready");
                }
                true
            });
        });
    }
}

enum Action {
    Check,
    Install(PathBuf),
}

async fn run(
    serial: &str,
    action: Action,
    before_install: &impl Fn() -> Result<()>,
) -> Result<String> {
    match action {
        Action::Check => {
            adb::run_serial(
                serial,
                &[
                    "shell",
                    "pm list packages -e && pm list instrumentation io.appium.uiautomator2.server && echo --disabled-- && pm list packages -d io.appium.uiautomator2.server",
                ],
            )
            .await
        }
        Action::Install(apk) => {
            let path = apk.to_str().context("安装包路径无效")?;
            before_install()?;
            adb::run_serial(serial, &["install", "-t", path]).await
        }
    }
}

// Resolve the same server dependency as the selected driver (nested or npm-hoisted).
fn apks(driver: &Path) -> Result<[PathBuf; 2]> {
    let server = [
        driver.join("node_modules"),
        driver.parent().context("驱动路径无效")?.to_owned(),
    ]
    .into_iter()
    .map(|dir| dir.join("appium-uiautomator2-server"))
    .find(|dir| dir.join("package.json").is_file())
    .context("驱动缺少手机组件安装包")?;
    let metadata: Value = serde_json::from_slice(&std::fs::read(server.join("package.json"))?)?;
    let version = metadata["version"].as_str().context("缺少手机组件版本")?;
    ensure!(
        metadata["name"] == "appium-uiautomator2-server"
            && !version.is_empty()
            && version
                .bytes()
                .all(|c| c.is_ascii_alphanumeric() || b".-+".contains(&c)),
        "手机组件版本无效"
    );
    let dir = server.join("apks");
    Ok([
        dir.join(format!("appium-uiautomator2-server-v{version}.apk")),
        dir.join("appium-uiautomator2-server-debug-androidTest.apk"),
    ])
}

#[derive(Debug)]
struct Disabled;
impl std::fmt::Display for Disabled {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        f.write_str("手机上的 UiAutomator2 已停用，请在应用设置中启用")
    }
}
impl std::error::Error for Disabled {}

fn missing(packages: &str) -> Result<[bool; 2]> {
    let (packages, disabled) = packages
        .split_once("--disabled--")
        .unwrap_or((packages, ""));
    if disabled
        .lines()
        .any(|l| matches!(l.trim().strip_prefix("package:"), Some(SERVER | TEST)))
    {
        return Err(Disabled.into());
    }
    let has = |name: &str| {
        packages
            .lines()
            .any(|l| l.trim().strip_prefix("package:") == Some(name))
    };
    ensure!(has("android"), "无法读取手机应用，请检查调试授权");
    let needed = [!has(SERVER), !has(TEST)];
    if !needed.contains(&true) {
        ensure!(
            packages.lines().any(|l| l
                .starts_with("instrumentation:io.appium.uiautomator2.server.test/")
                && l.trim_end()
                    .ends_with("(target=io.appium.uiautomator2.server)")),
            "手机上的自动化服务未正确注册"
        );
    }
    Ok(needed)
}

async fn prepare<F: Future<Output = Result<String>> + Send>(
    driver: Option<&Path>,
    run: impl Fn(Action) -> F + Sync,
) -> Result<()> {
    let check = || async {
        let packages = timeout(Duration::from_secs(10), run(Action::Check))
            .await
            .context("读取手机应用超时")?
            .context("请检查手机连接和调试授权")?;
        missing(&packages)
    };
    let needed = check().await?;
    if !needed.contains(&true) {
        return Ok(());
    }
    let files = apks(driver.context("未找到驱动目录")?)?;
    for (need, file) in needed.into_iter().zip(files) {
        if !need {
            continue;
        }
        ensure!(file.is_file(), "驱动缺少手机组件安装包");
        let out = timeout(Duration::from_secs(60), run(Action::Install(file)))
            .await
            .context("安装超时，请检查手机上的安装提示")?
            .map_err(|e| {
                anyhow::anyhow!("{}", loop_device::device::install_error(&e.to_string()))
            })?;
        ensure!(
            out.lines().any(|s| s.trim() == "Success"),
            "{}",
            loop_device::device::install_error(&out)
        );
    }
    ensure!(
        check().await? == [false, false],
        "手机组件未启用，请检查手机的应用设置"
    );
    Ok(())
}
