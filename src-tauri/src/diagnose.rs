//! 连接排查: one click checks every link between Loop and a phone, in order, and says what to
//! do about the first one that breaks. Shown next to the phone on the 手机 page (and in
//! doc/DEVICE_DEBUG.md for the same steps by hand).

use loop_device::adb;
pub use loop_device::diagnostics::Check;
use loop_device::diagnostics::check;
use loop_device::scrcpy::SessionManager;
use std::collections::HashMap;
use std::sync::{Arc, LazyLock, Mutex};
use std::time::Duration;
use tokio_util::sync::CancellationToken;

static RUNNING: LazyLock<Mutex<HashMap<String, CancellationToken>>> =
    LazyLock::new(Default::default);

pub(crate) struct Inspection(String);

impl Inspection {
    pub(crate) fn start(id: String) -> Result<(Self, CancellationToken), String> {
        let token = CancellationToken::new();
        let mut runs = RUNNING.lock().unwrap();
        if runs.contains_key(&id) || !loop_core::engine_host::safe_package_id(&id) {
            return Err("请重新发起检查".into());
        }
        runs.insert(id.clone(), token.clone());
        Ok((Self(id), token))
    }
}

impl Drop for Inspection {
    fn drop(&mut self) {
        RUNNING.lock().unwrap().remove(&self.0);
    }
}

#[tauri::command]
pub async fn loop_watch_app(
    state: tauri::State<'_, crate::AppState>,
    window: tauri::WebviewWindow,
    phone_id: String,
    request_id: String,
    spec: loop_core::text_watch::Watch,
) -> Result<loop_core::text_watch::Summary, String> {
    use loop_core::{gateway::Gateway, text_watch::ScreenReader};
    use tauri::Emitter;
    let engine = &state.engine;
    crate::phone_tools::check_phone_in(&state.store, &engine.orch, &phone_id)
        .map_err(|e| e.to_string())?;
    let phone = loop_core::view::phones(&state.store)
        .map_err(|_| "无法读取手机列表")?
        .into_iter()
        .find(|p| p.id == phone_id)
        .ok_or("手机已移除")?;
    if phone.running.is_some() || !engine.orch.reserve(&phone_id) {
        return Err("手机正在使用，请稍后再试".into());
    }
    struct Lease<'a>(&'a crate::engine::Engine, String);
    impl Drop for Lease<'_> {
        fn drop(&mut self) {
            self.0.orch.unreserve(&self.1);
        }
    }
    let lease = Lease(engine, phone_id);
    let (_inspection, token) = Inspection::start(request_id.clone())?;
    let reader = ScreenReader(loop_device::device::Device::new(
        &phone.serial,
        state.mgr.clone(),
    ));
    let gateway = Gateway::read_only(reader, engine.orch.takeover(&lease.1));
    let event = format!("loop://watch/{request_id}");
    let result = tokio::select! {
        biased;
        _=token.cancelled()=>Err("监测已停止".into()),
        done=spec.run(&gateway, |delta| {
            window.emit_to(window.label(), &event, delta)?;
            Ok(())
        })=>done.map_err(|e| e.to_string()),
    };
    loop_device::reader::stop(&phone.serial).await;
    result
}

#[tauri::command]
pub fn loop_stop_diagnosis(request_id: String) {
    if let Some(token) = RUNNING.lock().unwrap().get(&request_id) {
        token.cancel();
    }
}

fn task_issue(message: &str) -> Option<Check> {
    let (detail, suggestion) =
        if message.contains("手机操作模型") || message.contains("模型调用失败") {
            ("模型调用或输出异常", "在手机操作设置中核对模型、网络和用量")
        } else if message.contains("读屏") || message.contains("tree_timeout") {
            ("无法读取应用页面", "切到应用并解锁手机，重新检查读屏")
        } else if message.contains("闪退") || message.contains("app_crash") {
            ("应用意外退出", "查看应用退出记录并检查应用版本")
        } else if message.contains("离线") || message.contains("device_offline") {
            ("手机连接中断", "查看连接状态和当前无线端口")
        } else {
            return None;
        };
    Some(check(
        "task",
        "24 小时内最近一次失败",
        "warn",
        detail,
        &[suggestion],
    ))
}

#[tauri::command]
pub async fn loop_diagnose_app(
    state: tauri::State<'_, crate::AppState>,
    phone_id: String,
    package: String,
    request_id: String,
) -> Result<Vec<Check>, String> {
    use rusqlite::OptionalExtension;
    let phone = loop_core::view::phones(&state.store)
        .map_err(|_| "手机列表读取失败")?
        .into_iter()
        .find(|p| p.id == phone_id)
        .ok_or("找不到这部手机")?;
    loop_core::device_events::allowed(&state.store, &phone_id).map_err(|e| e.to_string())?;
    let device = loop_device::device::Device::new(phone.serial, state.mgr.clone());
    let (_inspection, token) = Inspection::start(request_id)?;
    let takeover = state.engine.orch.takeover(&phone_id);
    let result = tokio::select! {
        biased;
        _ = takeover.interrupted() => return Err("手机已被接管，诊断已停止".into()),
        result = loop_device::diagnostics::diagnose(&device, &package, &token) => result,
    };
    let mut checks = result.map_err(|e| e.to_string())?;
    let since = loop_core::runlog::now_ms() - 86_400_000;
    let recent = state.store.conn().query_row(
        "SELECT error FROM errand WHERE phone_id=?1 AND app=?2 AND status='failed' AND ended_at>=?3
         ORDER BY ended_at DESC LIMIT 1", rusqlite::params![phone_id, package, since],
        |r| r.get::<_, Option<String>>(0),
    ).optional().map_err(|_| "无法读取最近任务")?.flatten();
    if let Some(issue) = recent.as_deref().and_then(task_issue) {
        checks.insert(0, issue);
    }
    Ok(checks)
}

/// Settings some brands need before a computer may tap on the phone.
pub fn brand_tips(brand: &str) -> Vec<&'static str> {
    match brand.to_lowercase().as_str() {
        "xiaomi" | "redmi" | "poco" => vec![
            "小米 / 红米：开发者选项 →「USB 调试（安全设置）」打开（需要登录小米账号、插着 SIM 卡）",
            "同一页里「USB 安装」也打开",
        ],
        "oppo" | "oneplus" | "realme" => {
            vec!["OPPO / 一加 / 真我：开发者选项拉到最底部 →「禁止权限监控」打开"]
        }
        "vivo" | "iqoo" => {
            vec!["vivo / iQOO：开发者选项 → 有「USB 模拟点击」或「USB 调试（安全设置）」就打开"]
        }
        "huawei" | "honor" => vec![
            "华为 / 荣耀：开发者选项 →「仅充电模式下允许 ADB 调试」打开，「监控 ADB 安装应用」关闭",
        ],
        _ => vec![],
    }
}

/// With no phone picked: one line on what adb sees (how many ready / waiting for 允许 / offline).
fn devices_summary(list: &[adb::AdbDevice]) -> Check {
    let count = |s: &str| list.iter().filter(|d| d.state == s).count();
    let (ready, unauth, offline) = (count("device"), count("unauthorized"), count("offline"));
    let mut parts = vec![];
    if ready > 0 {
        parts.push(format!("{ready} 部已连上"));
    }
    if unauth > 0 {
        parts.push(format!("{unauth} 部等你在手机上点「允许」"));
    }
    if offline > 0 {
        parts.push(format!("{offline} 部离线"));
    }
    let other = list.len() - ready - unauth - offline;
    if other > 0 {
        parts.push(format!("{other} 部状态未知"));
    }
    let detail = if list.is_empty() {
        "adb 没有看到任何手机".to_string()
    } else {
        parts.join(" · ")
    };
    if unauth > 0 {
        return check(
            "devices",
            "手机还没授权这台电脑",
            "fail",
            detail,
            &[
                "解锁手机，在「允许 USB 调试吗？」弹窗里勾选「一律允许使用这台计算机进行调试」，点「允许」",
                "没看到弹窗：开发者选项 →「撤销 USB 调试授权」，拔掉 USB 线再插上",
            ],
        );
    }
    if offline > 0 && ready == 0 {
        return check(
            "devices",
            "连接处于离线状态",
            "fail",
            detail,
            &[
                "拔掉 USB 线等 3 秒再插上（换一根能传数据的线、换一个 USB 口）",
                "无线连接的：确认手机和电脑在同一个 Wi‑Fi，手机没有锁屏休眠太久",
            ],
        );
    }
    if ready > 0 {
        return check("devices", "adb 看到的手机", "ok", detail, &[]);
    }
    check(
        "devices",
        "还没看到手机",
        "fail",
        detail,
        &[
            "手机「设置 → 关于手机」连续点「版本号」7 次，打开开发者选项，再打开「USB 调试」",
            "用能传数据的线（不是只能充电的线）直接插电脑，别用扩展坞；USB 连接方式选「传输文件」",
            "插上后看手机有没有弹出「允许 USB 调试吗？」，点「允许」",
            "用 Wi‑Fi 或云手机的：到「同一个 Wi‑Fi」或「云手机」里填地址 / 编号",
        ],
    )
}

/// Run the checks for `serial` (empty: adb itself and what phones it sees). Stops at the first
/// hard failure (later steps need it).
pub async fn run(mgr: &Arc<SessionManager>, serial: &str) -> Vec<Check> {
    let mut out = vec![];

    // 1. adb itself
    match adb::run(&["version"]).await {
        Ok(v) => out.push(check(
            "adb",
            "电脑上的 adb",
            "ok",
            v.lines().next().unwrap_or("").trim().to_string(),
            &[],
        )),
        Err(e) => {
            out.push(check(
                "adb",
                "电脑上的 adb",
                "fail",
                format!("{e:#}"),
                &[
                    "打开「设置 → adb」，点「检查」或「自动安装」",
                    "装好后回到这里再点一次「开始排查」",
                ],
            ));
            return out;
        }
    }

    // No phone picked yet (首次使用 / an empty list): what adb sees, and what to do about it.
    if serial.is_empty() {
        let list = adb::list_devices().await.unwrap_or_default();
        out.push(devices_summary(&list));
        return out;
    }

    // 2. the phone as adb sees it
    let list = adb::list_devices().await.unwrap_or_default();
    let state = list
        .iter()
        .find(|d| d.serial == serial)
        .map(|d| d.state.clone());
    match state.as_deref() {
        Some("device") => out.push(check(
            "state",
            "手机已连上",
            "ok",
            format!("{serial} · 已授权"),
            &[],
        )),
        Some("unauthorized") => {
            out.push(check(
                "state",
                "手机还没授权这台电脑",
                "fail",
                "手机上应该弹出了「允许 USB 调试吗？」",
                &[
                    "解锁手机，在弹窗里勾选「一律允许使用这台计算机进行调试」，点「允许」",
                    "没看到弹窗：开发者选项 →「撤销 USB 调试授权」，拔掉 USB 线再插上",
                    "用无线调试的：在手机「无线调试」里重新配对",
                ],
            ));
            return out;
        }
        Some("offline") => {
            out.push(check(
                "state",
                "连接处于离线状态",
                "fail",
                "adb 看得到手机，但连接断了",
                &[
                    "拔掉 USB 线等 3 秒再插上（换一根能传数据的线、换一个 USB 口）",
                    "无线连接的：确认手机和电脑在同一个 Wi‑Fi，手机没锁屏休眠太久",
                    "还不行：到「设置 → adb」点「重启 adb」",
                ],
            ));
            return out;
        }
        other => {
            let wireless = serial.contains(':');
            out.push(check("state", "找不到这部手机", "fail", other.map(|s| format!("状态：{s}")).unwrap_or_else(|| "adb 里没有这部手机".into()), if wireless {
                &[
                    "手机和电脑要在同一个 Wi‑Fi（公司网络常隔离设备，换手机热点试试）",
                    "Android 11+ 的「无线调试」每次打开端口都会变：在手机「开发者选项 → 无线调试」里看最新的「IP 地址和端口」，重新添加",
                    "更稳的办法：先用 USB 连上，在「添加手机」里选中它点「改用无线连接」（固定在 5555 端口，之后可以拔线）",
                ]
            } else {
                &[
                    "确认手机上「开发者选项 → USB 调试」已打开",
                    "换一根能传数据的 USB 线（很多充电线只能充电）、换一个 USB 口，别用扩展坞",
                    "USB 连接方式选「传输文件」，不要选「仅充电」",
                    "插上后看手机有没有弹出「允许 USB 调试吗？」，点「允许」",
                ]
            }));
            return out;
        }
    }

    // 3. what phone it is
    let props = adb::run_serial(serial, &["shell", "echo \"$(getprop ro.product.brand)|$(getprop ro.product.model)|$(getprop ro.build.version.release)|$(getprop ro.build.version.sdk)|$(getprop ro.serialno)\""]).await.unwrap_or_default();
    let p: Vec<&str> = props.trim().split('|').collect();
    let (brand, model, android, sdk, hw) = (
        p.first().copied().unwrap_or(""),
        p.get(1).copied().unwrap_or(""),
        p.get(2).copied().unwrap_or(""),
        p.get(3).and_then(|s| s.parse::<u32>().ok()).unwrap_or(0),
        p.get(4).copied().unwrap_or(""),
    );
    if sdk > 0 && sdk < 21 {
        out.push(check(
            "system",
            "系统版本太旧",
            "fail",
            format!("{brand} {model} · Android {android}"),
            &["投屏需要 Android 5.0 以上"],
        ));
        return out;
    }
    out.push(check(
        "system",
        "手机型号",
        "ok",
        format!("{brand} {model} · Android {android}"),
        &[],
    ));

    // 4. the same phone over several connections
    if !hw.is_empty() {
        let mut same = vec![];
        for d in list
            .iter()
            .filter(|d| d.state == "device" && d.serial != serial)
        {
            let other = adb::run_serial(&d.serial, &["shell", "getprop ro.serialno"])
                .await
                .unwrap_or_default();
            if other.trim() == hw {
                same.push(d.serial.clone());
            }
        }
        if !same.is_empty() {
            out.push(check("dup", "这部手机同时有多条连接", "warn", format!("也连在 {}", same.join("、")), &[
                "同一部手机只在 Loop 里添加一次（USB 或无线选一个），多余的在「手机 → 设备」里移除",
                "不再用的无线连接可以在终端执行 adb disconnect <地址>",
            ]));
        }
    }

    // 5. the screen: start (or reuse) the mirror and wait for a picture
    let mirror = tokio::time::timeout(Duration::from_secs(15), mgr.ensure(serial)).await;
    match mirror {
        Ok(Ok(s)) => {
            let info = s.info.clone();
            out.push(check(
                "mirror",
                "手机画面",
                "ok",
                format!("投屏服务已启动 · {}×{}", info.width, info.height),
                &[],
            ));
        }
        Ok(Err(e)) => {
            let msg = format!("{e:#}");
            let tips: &[&str] = if msg.contains("push") {
                &[
                    "手机存储空间可能满了：清理一些空间后重试",
                    "或者 USB 连接方式改成「传输文件」后重试",
                ]
            } else {
                &[
                    "解锁手机屏幕后再试一次（有的手机锁屏时不让录屏）",
                    "手机开着「屏幕录制 / 投屏」类应用的，先关掉",
                    "重启手机后再试",
                ]
            };
            out.push(check("mirror", "手机画面出不来", "fail", msg, tips));
            return out;
        }
        Err(_) => {
            out.push(check(
                "mirror",
                "手机画面出不来",
                "fail",
                "15 秒内投屏服务没有回应",
                &[
                    "解锁手机屏幕后重试",
                    "无线连接时网络太慢：换 USB 线连接试试",
                    "重启手机后再试",
                ],
            ));
            return out;
        }
    }

    // 6. taps from the computer (some brands block injected input until a setting is on)
    let tap = adb::run_serial(serial, &["shell", "input keyevent 0 2>&1; echo \"rc=$?\""])
        .await
        .unwrap_or_default();
    if tap.contains("SecurityException") || tap.contains("INJECT_EVENTS") || !tap.contains("rc=0") {
        let mut fix = brand_tips(brand);
        if fix.is_empty() {
            fix.push("开发者选项里找带「USB 调试（安全设置）」「模拟点击」「权限监控」字样的开关，按提示打开");
        }
        fix.push("改完拔插一次 USB 线，再点「开始排查」");
        out.push(check(
            "input",
            "电脑点不了手机",
            "fail",
            "手机拒绝了电脑发来的点按（系统安全限制）",
            &fix,
        ));
    } else {
        out.push(check(
            "input",
            "电脑可以点手机",
            "ok",
            "接管时可以直接在画面上点、滑、打字",
            &[],
        ));
    }
    out
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn only_show_the_failure_category_of_the_target_task() {
        for (reason, category) in [
            ("tree_timeout", "页面"),
            ("手机操作模型没有响应", "模型"),
            ("app_crash", "退出"),
            ("device_offline", "连接"),
        ] {
            let issue = task_issue(&format!("{reason} private")).unwrap();
            assert!(issue.detail.contains(category));
            assert!(!issue.detail.contains("private"));
        }
        assert!(task_issue("其他失败").is_none());
    }

    /// Needs a phone: LOOP_TEST_SERIAL=<serial> cargo test -p echo-hand diagnose -- --ignored --nocapture
    #[tokio::test]
    #[ignore]
    async fn diagnose_a_real_phone() {
        let serial = std::env::var("LOOP_TEST_SERIAL").expect("LOOP_TEST_SERIAL");
        let jar = std::path::Path::new(env!("CARGO_MANIFEST_DIR")).join("resources/scrcpy-server");
        let mgr = SessionManager::new(jar);
        let checks = run(&mgr, &serial).await;
        for c in &checks {
            println!("[{}] {} · {} {:?}", c.status, c.title, c.detail, c.fix);
        }
        mgr.stop_all();
        assert!(
            checks.iter().any(|c| c.key == "mirror" && c.status == "ok"),
            "mirror should start"
        );
    }

    /// Needs a USB phone on Wi‑Fi: LOOP_TEST_USB=<serial> cargo test -p echo-hand usb_to_wifi -- --ignored --nocapture
    #[tokio::test]
    #[ignore]
    async fn usb_to_wifi_real_phone() {
        let serial = std::env::var("LOOP_TEST_USB").expect("LOOP_TEST_USB");
        let addr = crate::loop_cmds::loop_usb_to_wifi(serial).await.unwrap();
        println!("now on {addr}");
        assert!(addr.ends_with(":5555"));
        let l = adb::list_devices().await.unwrap();
        assert!(l.iter().any(|d| d.serial == addr && d.state == "device"));
    }

    #[test]
    fn summary_without_a_phone() {
        let d = |serial: &str, state: &str| adb::AdbDevice {
            serial: serial.into(),
            state: state.into(),
            model: None,
            product: None,
            transport: "usb".into(),
        };
        assert_eq!(devices_summary(&[]).status, "fail");
        assert_eq!(devices_summary(&[]).title, "还没看到手机");
        let c = devices_summary(&[d("a", "device"), d("b", "unauthorized")]);
        assert_eq!(
            (c.status.as_str(), c.title.as_str()),
            ("fail", "手机还没授权这台电脑")
        );
        assert!(c.detail.contains("1 部已连上") && c.detail.contains("1 部等你"));
        assert_eq!(
            devices_summary(&[d("a", "offline")]).title,
            "连接处于离线状态"
        );
        assert_eq!(
            devices_summary(&[d("a", "device"), d("b", "offline")]).status,
            "ok"
        );
    }

    #[test]
    fn tips_by_brand() {
        assert!(brand_tips("Xiaomi")[0].contains("USB 调试（安全设置）"));
        assert!(brand_tips("OPPO")[0].contains("禁止权限监控"));
        assert!(brand_tips("samsung").is_empty());
    }
}
