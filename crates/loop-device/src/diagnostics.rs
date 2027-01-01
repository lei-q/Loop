//! Bounded, app-scoped diagnostics shared by the desktop and loopd. Never return raw dumps.
use crate::{
    adb,
    device::{Device, check_package},
    uitree::UiTree,
};
use anyhow::{Result, bail, ensure};
use serde::Serialize;
use std::time::Duration;
use tokio::time::timeout;
use tokio_util::sync::CancellationToken;

#[derive(Debug, Clone, Serialize)]
pub struct Check {
    pub key: String,
    pub title: String,
    pub status: String,
    pub detail: String,
    pub fix: Vec<String>,
}

pub fn check(
    key: &str,
    title: &str,
    status: &str,
    detail: impl Into<String>,
    fix: &[&str],
) -> Check {
    Check {
        key: key.into(),
        title: title.into(),
        status: status.into(),
        detail: detail.into(),
        fix: fix.iter().map(|s| s.to_string()).collect(),
    }
}

fn missing(key: &str, title: &str) -> Check {
    check(
        key,
        title,
        "skip",
        "未取得数据",
        &["确认手机已授权并检查系统是否支持这项查询"],
    )
}

fn parse(key: &str, title: &str, raw: &str, package: &str) -> Check {
    let value = raw.trim();
    let number = |s: &str| s.trim().replace(',', "").parse::<u64>().ok();
    match key {
        "process" => {
            if value.is_empty() {
                return check(
                    key,
                    title,
                    "warn",
                    "主进程未运行",
                    &["打开应用后重试，结合退出记录检查是否闪退"],
                );
            }
            if value.split_whitespace().all(|pid| number(pid).is_some()) {
                return check(key, title, "ok", "主进程运行中", &[]);
            }
        }
        "exits" => {
            let mut reasons = value
                .lines()
                .filter_map(|line| {
                    let reason = line.split_once("reason=")?.1;
                    reason
                        .split(|c: char| !c.is_ascii_digit())
                        .next()?
                        .parse::<u8>()
                        .ok()
                })
                .take(10)
                .peekable();
            if reasons.peek().is_none() {
                return missing(key, title);
            }
            let (mut crashes, mut anrs, mut seen) = (0, 0, 0);
            for reason in reasons {
                seen += 1;
                match reason {
                    4 | 5 => crashes += 1,
                    6 => anrs += 1,
                    _ => {}
                }
            }
            let detail = format!("最近 {seen} 次退出中，崩溃 {crashes} 次，应用无响应 {anrs} 次");
            if crashes + anrs > 0 {
                return check(
                    key,
                    title,
                    "warn",
                    detail,
                    &["对照任务失败时间和应用版本，重新打开应用并检查更新"],
                );
            }
            return check(key, title, "ok", detail, &[]);
        }
        "memory" => {
            let kb = value.lines().find_map(|line| {
                let line = line.trim();
                let total = line
                    .strip_prefix("TOTAL PSS:")
                    .or_else(|| line.strip_prefix("TOTAL "))?;
                number(total.split_whitespace().next()?)
            });
            if let Some(kb) = kb {
                return check(
                    key,
                    title,
                    "ok",
                    format!("PSS {:.1} MiB", kb as f64 / 1024.0),
                    &[],
                );
            }
        }
        "cpu" => {
            let mut total = 0.0;
            let mut seen = false;
            for line in value.lines() {
                let Some((percent, tail)) = line.trim().split_once("% ") else {
                    continue;
                };
                let Some((_, process)) = tail.split_once('/') else {
                    continue;
                };
                if process.split(':').next() != Some(package) {
                    continue;
                }
                if let Ok(n) = percent.parse::<f64>() {
                    if n.is_finite() && n >= 0.0 {
                        total += n;
                        seen = true;
                    }
                }
            }
            if seen {
                return check(key, title, "ok", format!("进程合计 {total:.1}%"), &[]);
            }
        }
        "battery" => {
            if let Some(level) = value
                .lines()
                .find_map(|line| number(line.trim().strip_prefix("level:")?))
                .filter(|n| *n <= 100)
            {
                return check(key, title, "ok", format!("{level}%"), &[]);
            }
        }
        "background" => {
            match value
                .lines()
                .find_map(|line| {
                    line.trim()
                        .strip_prefix("RUN_ANY_IN_BACKGROUND: ")
                        .or_else(|| line.trim().strip_prefix("Default mode: "))
                })
                .and_then(|v| v.split([';', ' ']).next())
            {
                Some("deny" | "ignore" | "errored") => {
                    return check(
                        key,
                        title,
                        "warn",
                        "后台运行受限",
                        &["若任务需要在后台持续运行，请查看应用的电池和后台活动设置"],
                    );
                }
                Some("allow") => return check(key, title, "ok", "允许后台运行", &[]),
                Some("default") => return check(key, title, "ok", "使用系统默认策略", &[]),
                _ => {}
            }
        }
        _ => {}
    }
    missing(key, title)
}

/// 美团的搜索页在网络请求失败时仍能正常读屏。只核对同一错误面板的控件，
/// 不把搜索词、评论或跨应用的文字当作诊断结果。
fn page_issue(tree: &UiTree, package: &str) -> Option<Check> {
    if package != "com.sankuai.meituan" || tree.package() != Some(package) {
        return None;
    }
    let mut messages = tree.interesting().filter(|node| {
        node.package == package
            && !node.password
            && node.short_class() == "TextView"
            && node.short_id() == "main_message"
            && node.text.trim() == "无法连接到网络"
    });
    let parent = messages.next()?.parent?;
    if messages.next().is_some() || tree.nodes.get(parent)?.package != package {
        return None;
    }
    let retry = tree.interesting().any(|node| {
        node.parent == Some(parent)
            && node.package == package
            && node.short_class() == "Button"
            && node.short_id() == "button"
            && node.enabled
            && node.clickable
            && !node.password
            && node.text.trim() == "重试"
    });
    retry.then(|| {
        check(
            "app_network",
            "应用页面加载",
            "warn",
            "美团提示无法连接到网络",
            &["检查手机网络和美团的联网权限，页面恢复后再继续任务"],
        )
    })
}

pub async fn diagnose(
    device: &Device,
    package: &str,
    cancel: &CancellationToken,
) -> Result<Vec<Check>> {
    check_package(package)?;
    ensure!(
        package.len() <= 255 && package.contains('.') && package.split('.').all(|s| !s.is_empty()),
        "请选择一个应用"
    );
    let serial = &device.serial;
    let mut out = Vec::new();
    let collect = async {
        let list = adb::list_devices().await?;
        match list
            .iter()
            .find(|d| &d.serial == serial)
            .map(|d| d.state.as_str())
        {
            Some("device") => {}
            Some("unauthorized") => bail!("手机未授权，请解锁并允许调试"),
            _ => bail!("手机已离线，请重新连接"),
        }
        let installed = adb::run_serial(serial, &["shell", &format!("pm path {package}")]).await;
        match installed {
            Ok(s) if s.lines().any(|l| l.starts_with("package:")) => {}
            Err(e) if adb::is_lost(&e.to_string()) => bail!("手机已离线，请重新连接"),
            _ => bail!("未找到该应用或系统不允许查询，请刷新安装状态"),
        }
        for (key, title, cmd) in [
            ("process", "应用进程", format!("pidof {package} || true")),
            (
                "exits",
                "退出记录",
                format!("dumpsys activity exit-info {package} | grep 'reason=' | head -10"),
            ),
            (
                "memory",
                "应用内存",
                format!("dumpsys meminfo {package} | grep 'TOTAL' | head -8"),
            ),
            (
                "cpu",
                "CPU 使用率",
                format!("dumpsys cpuinfo | grep -F '/{package}:' | head -64"),
            ),
            (
                "battery",
                "手机电量",
                "dumpsys battery | grep 'level:'".into(),
            ),
            (
                "background",
                "后台策略",
                format!("cmd appops get {package} RUN_ANY_IN_BACKGROUND"),
            ),
        ] {
            let row = match timeout(
                Duration::from_secs(3),
                adb::run_serial(serial, &["shell", &cmd]),
            )
            .await
            {
                Ok(Ok(raw)) => parse(key, title, &raw, package),
                Ok(Err(err)) if adb::is_lost(&err.to_string()) => bail!("手机已离线，请重新连接"),
                _ => missing(key, title),
            };
            out.push(row);
        }
        let front = device.foreground().await?;
        let screen = if front.as_deref().and_then(|s| s.split('/').next()) != Some(package) {
            check(
                "reader",
                "应用读屏",
                "skip",
                "应用未在前台或无法确认当前页面",
                &["切到目标应用后重新检查"],
            )
        } else {
            match timeout(Duration::from_secs(6), device.ui_dump()).await {
                Ok(Ok(tree)) if tree.package() == Some(package) => {
                    if let Some(issue) = page_issue(&tree, package) {
                        out.push(issue);
                    }
                    check("reader", "应用读屏", "ok", "已读取应用界面", &[])
                }
                Ok(Ok(_)) => check("reader", "应用读屏", "skip", "读屏时前台页面已变化", &[]),
                Ok(Err(e)) if adb::is_lost(&e.to_string()) => bail!("手机已离线，请重新连接"),
                Ok(Err(e)) if e.to_string().contains("SMA") => check(
                    "reader",
                    "应用读屏",
                    "skip",
                    "SMA 正在使用这部手机",
                    &["等任务结束后重新检查"],
                ),
                _ => check(
                    "reader",
                    "应用读屏",
                    "fail",
                    "读屏失败或超时",
                    &["解锁手机，确认目标应用在前台，再运行连接排查"],
                ),
            }
        };
        out.push(screen);
        Ok(())
    };
    tokio::select! {
        biased;
        _=cancel.cancelled()=>bail!("诊断已停止"),
        result=timeout(Duration::from_secs(25),collect)=>match result {
            Ok(r)=>r?,
            Err(_)=>out.push(check("timeout","诊断超时","warn","仅列出已完成的检查",&["检查连接后重试"])),
        }
    }
    Ok(out)
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn network_failure_requires_the_app_error_panel_and_retry_button() {
        let app = "com.sankuai.meituan";
        let xml = r#"<hierarchy><node package="com.sankuai.meituan" bounds="[0,0][720,1280]">
          <node package="com.sankuai.meituan" class="android.widget.TextView" resource-id="com.sankuai.meituan:id/main_message" text="无法连接到网络" bounds="[241,726][479,772]"/>
          <node package="com.sankuai.meituan" class="android.widget.TextView" text="私有内容" bounds="[204,784][516,820]"/>
          <node package="com.sankuai.meituan" class="android.widget.Button" resource-id="com.sankuai.meituan:id/button" clickable="true" text="重试" bounds="[272,856][448,918]"/>
        </node></hierarchy>"#;
        let issue = |raw: &str| page_issue(&UiTree::parse(raw).unwrap(), app);
        let row = issue(xml).unwrap();
        assert_eq!(row.key, "app_network");
        assert_eq!(row.status, "warn");
        assert!(!serde_json::to_string(&row).unwrap().contains("私有内容"));
        for other in [
            xml.replace("main_message", "comment"),
            xml.replace("TextView", "EditText"),
            xml.replace("重试", "下一步"),
            xml.replace("clickable=", "enabled=\"false\" clickable="),
            xml.replace("[272,856][448,918]", "[0,0][0,0]"),
            xml.replace("com.sankuai.meituan", "other.app"),
            xml.replace(
                r#"package="com.sankuai.meituan" class="android.widget.Button""#,
                r#"package="other.app" class="android.widget.Button""#,
            ),
            xml.replace("</node></hierarchy>", "</hierarchy>").replace(
                r#"<node package="com.sankuai.meituan" class="android.widget.Button""#,
                r#"</node><node package="com.sankuai.meituan" class="android.widget.Button""#,
            ),
        ] {
            assert!(issue(&other).is_none());
        }
    }

    #[test]
    fn diagnostics_keep_only_scoped_measurements() {
        let read = |key, raw| parse(key, key, raw, "com.example.app");
        let row = read(
            "exits",
            "reason=4 (APP CRASH) private\nreason=6 (ANR)\nreason=5 (CRASH_NATIVE)\nreason=10",
        );
        assert_eq!(row.status, "warn");
        assert_eq!(row.detail, "最近 4 次退出中，崩溃 2 次，应用无响应 1 次");
        assert_eq!(read("cpu","42% 2/com.example.app2: other\n3.5% 4/com.example.app: 2% user\n1% 5/com.example.app:worker: 1% user").detail,"进程合计 4.5%");
        assert_eq!(
            read("memory", "   TOTAL PSS: 2,048 TOTAL RSS: 5,000").detail,
            "PSS 2.0 MiB"
        );
        assert_eq!(read("battery", "level: 0").detail, "0%");
        assert_eq!(read("process", "").status, "warn");
        assert_eq!(
            read("background", "No operations.\nDefault mode: allow").status,
            "ok"
        );
        assert_eq!(
            read(
                "background",
                "RUN_ANY_IN_BACKGROUND: ignore; rejectTime=private"
            )
            .status,
            "warn"
        );
        assert_eq!(read("exits", "Permission denied").status, "skip");
    }
    #[tokio::test]
    async fn invalid_and_cancelled_do_not_start_adb() {
        let device = Device::new("test", crate::scrcpy::SessionManager::new("test".into()));
        let token = CancellationToken::new();
        token.cancel();
        assert_eq!(
            diagnose(&device, "com.example.app", &token)
                .await
                .unwrap_err()
                .to_string(),
            "诊断已停止"
        );
        assert!(
            diagnose(&device, "app;echo bad", &token)
                .await
                .unwrap_err()
                .to_string()
                .contains("invalid package")
        );
    }
}
