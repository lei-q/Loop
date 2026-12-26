//! Only the operator may supply public research entry points. The model
//! can navigate observed same-origin links but cannot choose arbitrary URLs.
use super::{work::Work, *};
use loop_core::runlog::{new_id, now_ms};
use rusqlite::params;
use std::net::IpAddr;

pub(super) const PUBLIC: Site = site("web", false, "", "", "");
// Normal profile numbers are allocated sequentially by the host.
const PROFILE: u32 = u32::MAX;

fn public_ip(ip: IpAddr) -> bool {
    match ip {
        IpAddr::V4(v) => {
            !v.is_loopback()
                && !v.is_private()
                && !v.is_link_local()
                && !v.is_documentation()
                && !v.is_multicast()
                && v.octets()[0] != 0
                && v.octets()[0] < 240
                && !matches!(
                    v.octets(),
                    [100, 64..=127, ..] | [198, 18..=19, ..] | [192, 0, 0, _]
                )
        }
        IpAddr::V6(v) => {
            matches!(v.segments()[0], 0x2000..=0x3fff)
                && !matches!(v.segments(), [0x2001, 0xdb8, ..] | [0x2002, ..])
        }
    }
}
pub(super) async fn entry(raw: &str) -> Result<String> {
    ensure!(raw.len() <= 2048, "研究网址过长");
    let mut url = tauri::Url::parse(raw.trim())?;
    let host = url.domain().ok_or_else(|| anyhow!("请使用公开网站域名"))?;
    ensure!(
        url.scheme() == "https"
            && url.port().is_none()
            && url.username().is_empty()
            && url.password().is_none()
            && host.contains('.')
            && !host.ends_with(".local")
            && !host.ends_with(".localhost"),
        "仅支持公开 HTTPS 网页"
    );
    ensure!(
        !url.query_pairs().any(|(key, _)| matches!(
            key.to_ascii_lowercase().as_str(),
            "access_token"
                | "token"
                | "authorization"
                | "api_key"
                | "apikey"
                | "password"
                | "session"
                | "sessionid"
                | "signature"
                | "x-amz-signature"
                | "code"
                | "ticket"
                | "secret"
        )),
        "请提供不含登录信息或临时凭证的公开链接"
    );
    let ips = tokio::time::timeout(Duration::from_secs(6), tokio::net::lookup_host((host, 443)))
        .await??
        .collect::<Vec<_>>();
    ensure!(
        !ips.is_empty() && ips.iter().all(|ip| public_ip(ip.ip())),
        "请使用可公开访问的网站"
    );
    url.set_fragment(None);
    Ok(url.into())
}
fn quoted_urls(text: &str) -> Vec<String> {
    let matches = regex::Regex::new(r#"https://[^\s<>"'，。；、！？（）【】]+"#).unwrap();
    matches
        .find_iter(text)
        .map(|m| {
            m.as_str()
                .trim_end_matches([')', ']', '.', ',', ';'])
                .to_owned()
        })
        .collect()
}
pub(crate) async fn from_chat(state: &AppState, thread: &str, args: Value) -> Result<Value> {
    #[derive(Deserialize)]
    #[serde(deny_unknown_fields)]
    struct Research {
        goal: String,
        urls: Vec<String>,
        #[serde(default)]
        overseas: bool,
    }
    let r: Research = serde_json::from_value(args)?;
    let messages = loop_core::chat::recent_user_texts(&state.store, thread)?;
    let written = quoted_urls(messages.first().map(String::as_str).unwrap_or(""));
    ensure!(
        r.urls.iter().all(|url| written.contains(url)),
        "只能研究本轮本人明确给出的公开网页"
    );
    let ids = start(
        state,
        &owner(state),
        &r.urls,
        &r.goal,
        r.overseas,
        Some(thread),
    )
    .await?;
    Ok(
        json!({"ok":true,"channel":"browser","workIds":ids,"note":"已登记公开网页研究，逐页结果会返回当前话题。尚未取得数据。"}),
    )
}

pub(super) async fn start(
    state: &AppState,
    user: &str,
    urls: &[String],
    goal: &str,
    overseas: bool,
    thread: Option<&str>,
) -> Result<Value> {
    ensure!(
        !urls.is_empty() && urls.len() <= 8,
        "每次选择 1 至 8 个公开网页"
    );
    ensure!(
        !goal.trim().is_empty() && goal.chars().count() <= 1200,
        "请填写研究目标"
    );
    network(state, user, overseas)?;
    ensure!(runtime::executable().is_some(), "请先安装 Chrome 或 Edge");
    let mut entries = Vec::new();
    for raw in urls {
        let url = entry(raw).await?;
        if !entries.contains(&url) {
            entries.push(url)
        }
    }
    ensure!(owner(state) == user, "当前用户已变化");
    let mut jobs = Vec::new();
    {
        let mut c = state.store.conn();
        let tx = c.transaction()?;
        for url in entries {
            let id = new_id("web");
            let key = format!("public:{:x}", Sha256::digest(format!("{overseas}:{url}")));
            tx.execute("INSERT INTO web_work(id,owner,account,source,overseas,goal,purpose,route_reason,state,created,updated,thread)
                VALUES(?1,?2,?3,?4,?5,?6,'research','公开网页使用独立浏览环境','queued',?7,?7,?8)",
                params![id,user,key,url,overseas,goal.trim(),now_ms(),thread]).map_err(|e|if matches!(e,rusqlite::Error::SqliteFailure(ref err,_) if err.extended_code==2067){anyhow!("已有相同网页正在研究，请先核对任务")}else{e.into()})?;
            jobs.push(id);
        }
        tx.commit()?;
    }
    if thread.is_none() {
        for id in &jobs {
            work::lookup_work(&state.store, user, id)?.0.launch(state)?;
        }
    }
    Ok(json!(jobs))
}

pub(super) async fn observe(
    state: &AppState,
    w: &Work,
    action: Option<Value>,
    create: bool,
) -> Result<Value> {
    let raw = w
        .source
        .as_deref()
        .ok_or_else(|| anyhow!("未指定研究页面"))?;
    let url = tauri::Url::parse(raw)?;
    let mut guard = lease(w.overseas, PROFILE).await;
    w.current(state)?;
    let b = instance(state, &w.user, w.overseas, PROFILE, &mut guard).await?;
    b.research_page(&w.id, raw, create).await?;
    let s = b.attach(&w.id).await?;
    let args = json!({"origin":url.origin().ascii_serialization(),"action":action,"query":w.goal,"research":true});
    let expression = format!(
        "location.href==='about:blank'||document.readyState==='loading'?{{loading:true}}:({})({args})",
        include_str!("observe.js")
    );
    let result = async {
        w.current(state)?;
        b.isolated(&s, &w.id, &expression).await
    }
    .await;
    b.detach(&s).await;
    let page = result?;
    if let Some(reason) = page["blocked"].as_str() {
        bail!("{reason}")
    }
    Ok(page)
}

pub(super) async fn view(state: &AppState, w: &Work, reopen: bool) -> Result<Value> {
    let mut guard = lease(w.overseas, PROFILE).await;
    ensure!(owner(state) == w.user, "当前用户已变化");
    let b = instance(state, &w.user, w.overseas, PROFILE, &mut guard).await?;
    if !b.focus(&w.id).await? {
        ensure!(reopen, "研究页面已关闭，请接管后重新打开");
        let source = entry(w.source.as_deref().unwrap_or_default()).await?;
        b.research_page(&w.id, &source, true).await?;
        b.focus(&w.id).await?;
    }
    Ok(Value::Null)
}
pub(super) async fn release(w: &Work) {
    let mut guard = lease(w.overseas, PROFILE).await;
    if let Some(b) = guard.browser.as_mut().filter(|b| b.owner == w.user) {
        let _ = b.finish_research(&w.id).await;
    }
}
#[cfg(test)]
mod tests {
    use super::*;
    #[test]
    fn match_exact_operator_links_only() {
        let links = quoted_urls(
            "请看 https://example.org/posts/2，及 [此页](https://www.example.com/docs)。",
        );
        assert_eq!(
            links,
            [
                "https://example.org/posts/2",
                "https://www.example.com/docs"
            ]
        );
        assert!(!links.contains(&"https://example.org".to_string()));
    }
    #[tokio::test]
    async fn rejects_private_links_before_dns() {
        for raw in [
            "https://example.test/?access_token=example",
            "https://example.test/?sigNature=example",
            "https://user@example.test/",
            "http://example.test/",
            "https://localhost/",
        ] {
            assert!(entry(raw).await.is_err());
        }
    }
    #[test]
    fn internal_addresses_are_not_research_sources() {
        for ip in [
            "0.0.0.0",
            "127.0.0.1",
            "10.1.2.3",
            "192.168.0.4",
            "169.254.1.1",
            "::1",
            "::ffff:127.0.0.1",
            "fc00::1",
        ] {
            assert!(!public_ip(ip.parse().unwrap()));
        }
    }
}
