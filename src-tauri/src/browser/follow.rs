//! Public work links only. Never save creator console, login or share-token URLs.
use super::*;

pub(super) fn canonical(platform: &str, raw: &str) -> Option<String> {
    if raw.len() > 1024 {
        return None;
    }
    let u = tauri::Url::parse(raw.trim()).ok()?;
    if u.scheme() != "https"
        || !u.username().is_empty()
        || u.password().is_some()
        || u.port().is_some()
    {
        return None;
    }
    let host = u.host_str()?.strip_prefix("www.").unwrap_or(u.host_str()?);
    let path = u.path().trim_end_matches('/');
    let parts = path.strip_prefix('/')?.split('/').collect::<Vec<_>>();
    let token = |v: &str| {
        !v.is_empty()
            && v.len() <= 128
            && v.bytes()
                .all(|c| c.is_ascii_alphanumeric() || b"._-".contains(&c))
    };
    let digits = |v: &str| token(v) && v.bytes().all(|c| c.is_ascii_digit());
    let q = |key: &str| {
        u.query_pairs()
            .find(|(k, _)| k == key)
            .map(|(_, v)| v.into_owned())
            .filter(|v| token(v))
    };
    let ok = match (platform, host, parts.as_slice()) {
        ("xhs", "xiaohongshu.com", ["explore", v] | ["discovery", "item", v]) => token(v),
        ("douyin", "douyin.com", ["video" | "note", v]) => digits(v),
        ("bilibili", "bilibili.com", ["video", v]) => {
            token(v) && (v.starts_with("BV") || v.starts_with("av"))
        }
        ("channels", "channels.weixin.qq.com", ["web", "pages", "feed", v]) => token(v),
        ("channels", "channels.weixin.qq.com", ["web", "pages", "feed"]) => {
            return Some(format!(
                "https://channels.weixin.qq.com/web/pages/feed?exportid={}",
                q("exportid")?
            ));
        }
        ("kuaishou", "kuaishou.com", ["short-video", v]) => token(v),
        ("weibo", "weibo.com", [user, v]) => digits(user) && token(v),
        ("zhihu", "zhihu.com", ["zvideo", v]) => digits(v),
        ("zhihu", "zhuanlan.zhihu.com", ["p", v]) => digits(v),
        ("youtube", "youtube.com", ["watch"]) => {
            return Some(format!("https://www.youtube.com/watch?v={}", q("v")?));
        }
        ("youtube", "youtu.be", [v]) | ("youtube", "youtube.com", ["shorts", v]) if token(v) => {
            return Some(format!("https://www.youtube.com/watch?v={v}"));
        }
        ("tiktok", "tiktok.com", [user, "video" | "photo", v]) => {
            user.strip_prefix('@').is_some_and(token) && digits(v)
        }
        ("instagram", "instagram.com", ["reel" | "p", v]) => token(v),
        ("x", "x.com" | "twitter.com", [user, "status", v]) => token(user) && digits(v),
        ("facebook", "facebook.com", [user, "posts" | "videos", v]) => token(user) && token(v),
        ("facebook", "facebook.com", ["reel", v]) => digits(v),
        ("threads", "threads.com" | "threads.net", [user, "post", v]) => {
            user.strip_prefix('@').is_some_and(token) && token(v)
        }
        ("linkedin", "linkedin.com", ["posts", v]) => token(v),
        ("linkedin", "linkedin.com", ["feed", "update", v]) => {
            v.strip_prefix("urn:li:activity:").is_some_and(digits)
        }
        _ => false,
    };
    ok.then(|| format!("https://{}{path}", u.host_str().unwrap()))
}
fn library(site: &Site) -> &str {
    if !site.home.starts_with("https://") {
        return site.home;
    }
    match site.id {
        "xhs" => "https://creator.xiaohongshu.com/new/note-manager",
        "douyin" => "https://creator.douyin.com/creator-micro/content/manage",
        "bilibili" => "https://member.bilibili.com/platform/upload-manager/article",
        "channels" => "https://channels.weixin.qq.com/platform/post/list",
        "kuaishou" => "https://cp.kuaishou.com/article/manage/video",
        "tiktok" => "https://www.tiktok.com/tiktokstudio/content",
        _ => site.home,
    }
}
fn capture(
    state: &AppState,
    user: &str,
    b: &db::Binding,
    row: &db::ResultRow,
    data: &Value,
    direct: bool,
) -> Result<bool> {
    verify(state, user, b, data)?;
    let mut urls = std::collections::BTreeSet::new();
    for v in data["links"].as_array().into_iter().flatten() {
        if ((direct && v["success"] == true) || v["match"] == true)
            && let Some(url) = v["href"].as_str().and_then(|h| canonical(&b.platform, h))
        {
            urls.insert(url);
        }
    }
    let url = if urls.len() == 1 {
        urls.first().map(String::as_str)
    } else {
        None
    };
    // Success in the task's own tab is stronger than a matching title in a list.
    let confirmed = direct
        && url.is_some()
        && data["links"].as_array().into_iter().flatten().any(|v| {
            v["success"] == true
                && v["match"] == true
                && v["href"]
                    .as_str()
                    .and_then(|h| canonical(&b.platform, h))
                    .as_deref()
                    == url
        });
    db::link_result(&state.engine.store, user, &row.task, url, confirmed)?;
    Ok(url.is_some())
}
pub(super) async fn from_tab(
    state: &AppState,
    user: &str,
    browser: &mut Browser,
    site: &Site,
    b: &db::Binding,
    row: &db::ResultRow,
) -> Result<bool> {
    let v = inspect_tab(
        browser,
        site,
        &row.task,
        site.publish,
        "links",
        &b.identity,
        json!({"title":row.title}),
        false,
    )
    .await?;
    capture(state, user, b, row, &v, true)
}
pub(super) async fn recover(
    state: &AppState,
    user: &str,
    browser: &mut Browser,
    site: &Site,
    b: &db::Binding,
    row: &db::ResultRow,
) -> Result<()> {
    ensure!(
        owner(state) == user && db::matches_account(&state.engine.store, b)?,
        "绑定已变更"
    );
    if from_tab(state, user, browser, site, b, row)
        .await
        .unwrap_or(false)
    {
        return Ok(());
    }
    let data = check::background(
        browser,
        site,
        b,
        library(site),
        "links",
        json!({"title":row.title}),
    )
    .await?;
    ensure!(
        capture(state, user, b, row, &data, false)?,
        "没有匹配到唯一的作品链接，可在平台审核结束后再试或手动补录"
    );
    Ok(())
}
