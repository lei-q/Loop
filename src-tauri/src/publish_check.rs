//! 发帖前只读采样。不开应用、不传文件、不启动手机任务；界面树不写日志、不传给空间。
use crate::{commands::AppState, phone_engine_settings as config};
use loop_core::social::{self, Post, Target};
use loop_device::{adb, uitree::UiTree};
use serde::Serialize;
use sha2::{Digest, Sha256};
use std::{collections::HashMap, time::Duration};

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
pub struct Row {
    account_id: String,
    handle: String,
    platform: String,
    blocked: Vec<String>,
    review: Vec<String>,
}

#[derive(Serialize)]
pub struct Report {
    rows: Vec<Row>,
    #[serde(skip)]
    pub use_sma: bool,
    fingerprint: String,
}

impl Report {
    pub fn verify(&self, fingerprint: &str) -> Result<(), String> {
        for row in &self.rows {
            if let Some(reason) = row.blocked.first() {
                return Err(format!("{}：{reason}。请重新检查", row.handle));
            }
        }
        if fingerprint != self.fingerprint || self.rows.is_empty() {
            return Err("内容、账号或检查结果已变更，请重新检查".into());
        }
        Ok(())
    }
}

struct Snapshot {
    packages: String,
    tree: Option<UiTree>,
    permissions: HashMap<String, String>,
}

async fn read(serial: &str, args: &[&str]) -> Option<String> {
    tokio::time::timeout(Duration::from_secs(6), adb::run_serial(serial, args))
        .await
        .ok()?
        .ok()
}

async fn snapshot(serial: &str) -> Result<Snapshot, String> {
    let packages = read(serial, &["shell", "pm", "list", "packages", "-e"])
        .await
        .filter(|s| s.lines().any(|l| l.starts_with("package:")))
        .ok_or("手机离线或无法读取应用，请检查连接与 ADB 授权")?;
    // 不启动录屏或辅助进程，只读取当前窗口；动态页面可能无法返回树。
    let _permit = loop_device::reader::read_permit(serial).map_err(|e| e.to_string())?;
    let tree = read(serial, &["exec-out", "uiautomator", "dump", "/dev/tty"])
        .await
        .and_then(|s| UiTree::parse(s.get(..s.find("</hierarchy>")? + "</hierarchy>".len())?).ok());
    Ok(Snapshot {
        packages,
        tree,
        permissions: HashMap::new(),
    })
}

fn has_permission(dump: &str, name: &str) -> Option<bool> {
    let key = format!("android.permission.{name}: granted=");
    // 只看主用户的运行时授权，不把工作资料的授权当成本机授权。
    let mut user = true;
    for line in dump.lines().map(str::trim) {
        if line.starts_with("User ") {
            user = line.starts_with("User 0:");
        }
        if user && let Some(value) = line.strip_prefix(&key) {
            return value.split(',').next()?.parse().ok();
        }
    }
    None
}

fn inspect_screen(tree: Option<&UiTree>, package: &str, row: &mut Row) {
    let Some(tree) = tree.filter(|t| t.package() == Some(package)) else {
        row.review
            .push("未看到目标应用，请核对登录账号及协议弹窗".into());
        return;
    };
    let texts: Vec<_> = tree
        .nodes
        .iter()
        .filter(|n| n.package == package && !n.password)
        .flat_map(|n| [n.text.trim(), n.desc.trim()])
        .filter(|s| !s.is_empty())
        .collect();
    if texts
        .iter()
        .any(|s| s.contains("隐私政策") || s.contains("隐私协议") || s.contains("用户协议"))
        && texts
            .iter()
            .any(|s| matches!(*s, "不同意" | "同意并继续" | "同意并使用" | "拒绝"))
    {
        row.blocked.push("请先在手机上处理隐私协议".into());
        return;
    }
    if texts.iter().any(|s| {
        matches!(
            *s,
            "手机号登录"
                | "一键登录"
                | "立即登录"
                | "请先登录"
                | "登录/注册"
                | "登录或注册"
                | "Log in"
                | "Sign in"
        )
    }) {
        row.blocked.push("检测到登录提示，请在手机上登录".into());
        return;
    }
    // 普通帖子、评论里也可能出现账号名，不能据此断言当前登录身份。
    let norm = |s: &str| s.trim().trim_start_matches('@').to_owned();
    let profile = texts
        .iter()
        .any(|s| matches!(*s, "编辑资料" | "编辑个人资料" | "Edit profile"));
    let expected = norm(&row.handle);
    if profile && !expected.is_empty() && texts.iter().any(|s| norm(s) == expected) {
        row.review
            .push("个人页可见同名账号，请确认是本人登录身份".into());
    } else if profile
        && tree.nodes.iter().any(|n| {
            n.package == package
                && !n.password
                && matches!(
                    n.id.split('/').next_back(),
                    Some("user_name" | "nickname" | "profile_username")
                )
                && !n.text.is_empty()
                && norm(&n.text) != expected
        })
    {
        row.blocked
            .push("个人页账号与绑定名称不一致，请在手机上核对".into());
    } else {
        row.review.push("未确认当前登录身份，请核对账号".into());
    }
}

fn inspect_app(snapshot: &Snapshot, package: &str, media: Option<&str>, row: &mut Row) {
    if !snapshot
        .packages
        .lines()
        .any(|l| l.trim().strip_prefix("package:") == Some(package))
    {
        row.blocked
            .push("未安装或已停用该应用，请先安装并启用".into());
        return;
    }
    if let Some(permission) = media {
        let dump = snapshot
            .permissions
            .get(package)
            .map(String::as_str)
            .unwrap_or_default();
        match has_permission(dump, permission)
            .or_else(|| has_permission(dump, "READ_EXTERNAL_STORAGE"))
        {
            Some(true) => (),
            Some(false) => row
                .blocked
                .push("缺少所选素材的读取权限，请在应用设置中授权".into()),
            None => row
                .review
                .push("无法读取媒体权限，请确认应用能访问所选素材".into()),
        }
    }
    inspect_screen(snapshot.tree.as_ref(), package, row);
}

pub async fn evaluate(state: &AppState, post: &Post) -> Result<(Report, Vec<Target>), String> {
    evaluate_with_sites(state, post, crate::browser::SITES).await
}

pub(crate) async fn evaluate_with_sites(
    state: &AppState,
    post: &Post,
    sites: &[crate::browser::Site],
) -> Result<(Report, Vec<Target>), String> {
    let engine = &state.engine;
    if !loop_core::spaces::available(&engine.store, "broadcast", "publish")
        .map_err(|e| e.to_string())?
    {
        return Err("请先安装全平台发帖空间".into());
    }
    let targets = social::inspect(&engine.store, post).map_err(|e| e.to_string())?;
    let phones = loop_core::view::phones(&engine.store).map_err(|e| e.to_string())?;
    let configured = config::load(&engine.paths.settings)
        .and_then(|s| config::resolve(&s, &config::default_root()))
        .is_ok_and(|c| c.is_some());
    let media = post.files.first().map(|f| {
        match f
            .extension()
            .unwrap_or_default()
            .to_string_lossy()
            .to_ascii_lowercase()
            .as_str()
        {
            "mp4" | "mov" => "READ_MEDIA_VIDEO",
            _ => "READ_MEDIA_IMAGES",
        }
    });
    let use_sma = crate::sma_setup::enabled();
    let mut devices = HashMap::new();
    let mut rows = Vec::new();
    for t in &targets {
        let app = social::platform(&t.platform).map_err(|e| e.to_string())?;
        let mut row = Row {
            account_id: t.id.clone(),
            handle: t.handle.clone(),
            platform: t.platform.clone(),
            blocked: vec![],
            review: vec![],
        };
        if !t.blocked.is_empty() {
            row.blocked.push(t.blocked.clone());
        }
        if post.browser_binding.is_some() {
            if !row.blocked.is_empty() {
                rows.push(row);
                continue;
            }
            match crate::browser::preflight(state, post, &t.platform, sites).await {
                Ok(review) => row.review.push(review),
                Err(reason) => row.blocked.push(reason.to_string()),
            }
            rows.push(row);
            continue;
        }
        if use_sma
            && let Some(script) = loop_core::sma::Script::publisher(
                &app.package,
                loop_core::sma::media_kind(&post.files),
            )
        {
            let hint = crate::sma::routes::hint(script);
            if hint["ready"] != true {
                row.blocked
                    .push(format!("请先在环境设置中准备 SMA「{}」", script.title()));
            }
            if script.spec().needs.iter().any(|k| k == "title") && post.title.trim().is_empty() {
                row.blocked.push("该发布流程需要标题".into());
            }
            if script.spec().platform == "xhs" && script.spec().media == "text" {
                row.review
                    .push("SMA 将使用小红书「写文字」生成文字卡片，正文也会显示在卡片上".into());
            }
        } else if !configured {
            row.blocked.push("请在设置中配置手机操作模型".into());
        }
        if !use_sma
            && loop_core::sma::Script::publisher(
                &app.package,
                loop_core::sma::media_kind(&post.files),
            )
            .is_some()
        {
            row.review
                .push("将由手机操作模型发布，请核对目标账号和素材".into());
        }
        if media.is_none() && matches!(t.platform.as_str(), "instagram" | "channels" | "pinterest")
        {
            row.blocked.push("此平台的普通帖子需要图片或视频".into());
        } else if !matches!(t.platform.as_str(), "xhs" | "douyin" | "weibo") {
            row.review.push("请确认平台支持当前内容格式".into());
        }
        if let Err(e) = crate::phone_tools::check_phone_in(&engine.store, &engine.orch, &t.phone) {
            row.blocked.push(e.to_string());
        } else if let Some(phone) = phones.iter().find(|p| p.id == t.phone) {
            if !devices.contains_key(&phone.id) {
                devices.insert(phone.id.clone(), snapshot(&phone.serial).await);
            }
            match devices.get_mut(&phone.id).unwrap() {
                Err(reason) => row.blocked.push(reason.clone()),
                Ok(snapshot) => {
                    if media.is_some() && !snapshot.permissions.contains_key(&app.package) {
                        let dump = read(
                            &phone.serial,
                            &["shell", "dumpsys", "package", &app.package],
                        )
                        .await
                        .unwrap_or_default();
                        snapshot.permissions.insert(app.package.clone(), dump);
                    }
                    inspect_app(snapshot, &app.package, media, &mut row);
                }
            }
        } else {
            row.blocked.push("未找到绑定的手机".into());
        }
        rows.push(row);
    }
    let files = post
        .files
        .iter()
        .map(|p| std::fs::metadata(p).and_then(|m| Ok((m.len(), m.modified()?))))
        .collect::<std::io::Result<Vec<_>>>()
        .map_err(|_| "素材已变更，请重新选择")?;
    // Identical outbound copies retain the same fingerprint across draft groups.
    let mut outbound = post.clone();
    outbound.distribution = None;
    let data =
        serde_json::to_vec(&(&outbound, &targets, &rows, files)).map_err(|e| e.to_string())?;
    let fingerprint = format!("{:x}", Sha256::digest(data));
    Ok((
        Report {
            rows,
            fingerprint,
            use_sma,
        },
        targets,
    ))
}

#[tauri::command]
pub async fn loop_check_post(
    state: tauri::State<'_, AppState>,
    post: Post,
) -> Result<Report, String> {
    Ok(evaluate(&state, &post).await?.0)
}

#[cfg(test)]
mod tests {
    use super::*;
    fn row() -> Row {
        Row {
            account_id: "a".into(),
            handle: "@绑定".into(),
            platform: "xhs".into(),
            blocked: vec![],
            review: vec![],
        }
    }
    #[test]
    fn checks_exact_package_and_relevant_media_permission() {
        let s=Snapshot{packages:"package:com.demo".into(),tree:None,permissions:HashMap::from([("com.demo".into(),"User 0:\nandroid.permission.READ_MEDIA_IMAGES: granted=false, flags=[]\nandroid.permission.READ_EXTERNAL_STORAGE: granted=true\nUser 10:\nandroid.permission.READ_MEDIA_VIDEO: granted=true".into())])};
        let mut r = row();
        inspect_app(&s, "com.demo", None, &mut r);
        assert!(r.blocked.is_empty() && !r.review.is_empty());
        inspect_app(&s, "com.dem", None, &mut r);
        assert_eq!(r.blocked.len(), 1);
        inspect_app(&s, "com.demo", Some("READ_MEDIA_IMAGES"), &mut r);
        assert_eq!(r.blocked.len(), 2);
        assert_eq!(
            has_permission(&s.permissions["com.demo"], "READ_MEDIA_VIDEO"),
            None
        );
    }
    #[test]
    fn blocks_login_privacy_and_known_profile_mismatch_only_in_target_app() {
        for (a, b) in [
            ("一键登录", ""),
            ("用户协议", "不同意"),
            ("编辑资料", "其他人"),
        ] {
            let tree=UiTree::parse(&format!(r#"<hierarchy><node package="com.demo" text="{a}"/><node package="com.demo" resource-id="com.demo:id/nickname" text="{b}"/></hierarchy>"#)).unwrap();
            let mut r = row();
            inspect_screen(Some(&tree), "com.other", &mut r);
            assert!(r.blocked.is_empty());
            inspect_screen(Some(&tree), "com.demo", &mut r);
            assert!(!r.blocked.is_empty());
        }
    }
    #[test]
    fn changed_or_blocked_report_cannot_submit() {
        let mut report = Report {
            use_sma: false,
            rows: vec![row()],
            fingerprint: "before".into(),
        };
        assert!(report.verify("before").is_ok());
        assert!(report.verify("after").is_err());
        report.rows[0].blocked.push("设备离线".into());
        assert!(report.verify("before").is_err());
    }
}
