use super::*;
use loop_core::runlog::now_ms;

fn health(data: &Value) -> (&'static str, &'static str) {
    match data["status"].as_str() {
        Some("online") => ("online", "已核对登录身份"),
        Some("expired") => ("expired", "登录已失效，请重新登录"),
        Some("mismatch") => (
            "mismatch",
            "网页登录标识与保存的账号不同，网页操作已暂停。请在「浏览器」中核对账号",
        ),
        Some("inconsistent") => (
            "unknown",
            "已打开的首页与后台登录状态不一致，请刷新创作首页后再检查",
        ),
        Some("ambiguous") => ("unknown", "检测到多个账号，请关闭旧标签页后重新识别"),
        Some("tooManyTabs") => ("unknown", "请关闭多余的官网标签页后重新识别"),
        Some("needsSpace") => (
            "unknown",
            "请在 B 站创作中心点击头像打开自己的空间，再重新识别",
        ),
        Some("challenge") => ("unknown", "请先完成官网验证，再重新识别"),
        Some("closed") => ("unknown", "登录页已关闭，请重新打开"),
        Some("network") => ("network", "无法连接官网，请检查网络或海外代理"),
        _ => ("unknown", "无法确认网页身份，请检查验证提示或账号标识"),
    }
}
pub(super) fn require_online(data: &Value) -> Result<()> {
    let (status, why) = health(data);
    ensure!(
        status == "online" && data["identity"].as_str().is_some_and(|s| !s.is_empty()),
        "{why}"
    );
    Ok(())
}
/// Login review needs the status for display. Actions must use verify instead.
pub(super) fn record_inspection(
    state: &AppState,
    user: &str,
    b: &db::Binding,
    data: &Value,
) -> Result<(&'static str, &'static str)> {
    ensure!(owner(state) == user, "当前 LOOP 用户已变化");
    // A secondary page may require separate permission or still be redirecting.
    if b.platform == "xhs" && data["homeChecked"] != true {
        match data["status"].as_str() {
            Some("expired") => anyhow::bail!(
                "当前页面要求登录，未更改小红书登录状态。请返回 LOOP 点击「立即检查」"
            ),
            Some("unknown" | "loading") => {
                anyhow::bail!("当前页无法核对小红书账号，请等待创作首页加载完成后重试")
            }
            _ => {}
        }
    }
    let (status, why) = if data["status"] == "online"
        && data["identity"].as_str() != Some(b.identity.trim_start_matches('@'))
    {
        health(&json!({"status":"mismatch"}))
    } else {
        health(data)
    };
    db::record_check(&state.engine.store, user, b, status, why)?;
    if b.health != status {
        state.engine.bus.emit("changed", ());
    }
    Ok((status, why))
}

pub(super) fn verify(state: &AppState, user: &str, b: &db::Binding, data: &Value) -> Result<()> {
    let (status, why) = record_inspection(state, user, b, data)?;
    ensure!(status == "online", "{why}");
    require_online(data)
}

/// Temporary pages can initially be about:blank or show an empty SPA shell.
/// Unknown is not evidence of an expired login. Never retry a mutating operation here.
pub(super) async fn inspect_tab(
    browser: &mut Browser,
    site: &Site,
    key: &str,
    url: &str,
    op: &str,
    expected: &str,
    extra: Value,
    wait: bool,
) -> Result<Value> {
    let expression = script(site, url, op, expected, extra)?;
    let session = browser.attach(key).await?;
    let mut latest = None;
    let mut login_since = None;
    let deadline = tokio::time::Instant::now() + Duration::from_secs(10);
    for i in 0..if wait { 28 } else { 1 } {
        if i > 0 {
            tokio::time::sleep(Duration::from_millis(300)).await;
        }
        let data =
            match tokio::time::timeout_at(deadline, browser.eval(&session, &expression)).await {
                Ok(Ok(data)) => data,
                Ok(Err(_)) => {
                    login_since = None;
                    latest = None;
                    continue;
                }
                Err(_) => break,
            };
        // A freshly opened creator SPA often renders the login screen before
        // restoring its account. Require a sustained prompt on the home probe.
        if wait && site.id == "xhs" && data["status"] == "expired" {
            let since = login_since.get_or_insert_with(tokio::time::Instant::now);
            if since.elapsed() < Duration::from_secs(4) {
                latest = Some(json!({"status":"loading"}));
                continue;
            }
        } else {
            login_since = None;
        }
        let terminal = matches!(
            data["status"].as_str(),
            Some("expired" | "network" | "mismatch" | "challenge" | "needsSpace" | "ambiguous")
        ) || data["status"] == "online"
            && match op {
                "metrics" => data["metrics"].as_object().is_some_and(|m| !m.is_empty()),
                "links" => data["links"].as_array().is_some_and(|v| !v.is_empty()),
                _ => true,
            };
        latest = Some(data);
        if terminal {
            break;
        }
    }
    browser.detach(&session).await;
    latest.ok_or_else(|| anyhow!("页面无法读取，请检查网络并重新打开"))
}
// The creator avatar links to the official space root, which redirects to
// the signed-in user's space. Use a fixed URL and the same isolated profile.
// Keep the creator origin in the script so the exception stays probe-only.
pub(super) async fn bili_space(
    browser: &mut Browser,
    site: &Site,
    expected: &str,
) -> Result<Value> {
    let key = browser.background("https://space.bilibili.com/").await?;
    let result = inspect_tab(
        browser,
        site,
        &key,
        site.home,
        "probe",
        expected,
        Value::Null,
        true,
    )
    .await;
    browser.close_background(&key).await;
    match result {
        Ok(data) if !matches!(data["status"].as_str(), Some("unknown" | "loading")) => Ok(data),
        _ => Ok(json!({"status":"needsSpace"})),
    }
}

pub(super) async fn background(
    browser: &mut Browser,
    site: &Site,
    b: &db::Binding,
    url: &str,
    op: &str,
    extra: Value,
) -> Result<Value> {
    let key = browser.background(url).await?;
    let data = inspect_tab(browser, site, &key, url, op, &b.identity, extra, true).await;
    browser.close_background(&key).await;
    data
}

pub(super) async fn check_now(
    state: &AppState,
    user: &str,
    b: &db::Binding,
    site: &Site,
    collect: bool,
) -> Result<()> {
    let mut lock = lease(site.global, b.profile).await;
    ensure!(
        !state.engine.stop.load(std::sync::atomic::Ordering::SeqCst),
        "应用已退出"
    );
    ensure!(owner(state) == user, "当前 LOOP 用户已变化");
    let store = &state.engine.store;
    ensure!(db::matches_account(store, b)?, "手机账号或绑定已变化");
    if collect {
        ensure!(
            db::bindings(store, user)?
                .iter()
                .any(|x| x.id == b.id && x.interval_min > 0),
            "采集已暂停"
        );
    }
    let result = async {
        let browser = instance(state, user, site.global, b.profile, &mut lock).await?;
        let metrics = metrics_url(site, b);
        let (url, op) = if collect {
            (metrics.as_str(), "metrics")
        } else {
            (site.home, "probe")
        };
        let mut page = background(browser, site, b, url, op, Value::Null).await?;
        if site.id == "bilibili" && page["status"] == "needsSpace" {
            page = bili_space(browser, site, &b.identity).await?;
        }
        if collect
            && matches!(site.id, "xhs" | "weibo" | "bilibili")
            && matches!(
                page["status"].as_str(),
                Some("unknown" | "loading" | "expired")
            )
        {
            // Recheck login independently. Never attach the unverified page's
            // metrics to an identity seen on another tab.
            let retry = if site.id == "xhs" { "metrics" } else { "probe" };
            let mut home = background(browser, site, b, site.home, retry, Value::Null).await?;
            if site.id == "bilibili" && home["status"] == "needsSpace" {
                home = bili_space(browser, site, &b.identity).await?;
            }
            if home["status"] == "online" && retry == "probe" {
                home["metrics"] = json!({});
            }
            page = home;
        }
        if site.id == "xhs" && page["status"] == "expired" {
            // An open tab may itself be stale. Conflicting evidence must
            // neither expire a working login nor authorize a publish.
            let existing = inspect_login(browser, site, &b.identity).await?;
            match existing["status"].as_str() {
                Some("closed" | "expired") => {}
                Some("mismatch" | "ambiguous") => page = existing,
                _ => page = json!({"status":"inconsistent"}),
            }
        }
        if site.id == "xhs" {
            page["homeChecked"] = json!(true);
        }
        Ok::<_, anyhow::Error>(page)
    }
    .await;
    let data = match result {
        Ok(data) => data,
        Err(e) => {
            db::record_check(
                store,
                user,
                b,
                "network",
                "无法打开检查页，请检查浏览器、网络或代理",
            )?;
            state.engine.bus.emit("changed", ());
            return Err(e);
        }
    };
    verify(state, user, b, &data)?;
    if collect {
        let metrics: BTreeMap<String, String> = serde_json::from_value(data["metrics"].clone())?;
        let period = data["period"]
            .as_str()
            .filter(|s| !s.is_empty())
            .unwrap_or("页面未标明周期");
        let scope = if data["overview"] == true {
            "账号主页 · 当前累计".to_owned()
        } else {
            format!("创作者后台 · {period}")
        };
        db::auto_sample(store, user, b, &scope, &metrics)?;
        ensure!(
            !metrics.is_empty(),
            "已核对账号，未找到可确认的指标。请点「读数据」核对页面，本次未保存"
        )
    }
    Ok(())
}

pub(super) async fn tick(state: &AppState, sites: &[Site], at: i64, global: bool) -> Result<()> {
    let user = owner(state);
    let store = &state.engine.store;
    if !db::due(store, &user, at)? {
        return Ok(());
    }
    use futures_util::{StreamExt, stream};
    let jobs = db::bindings(store, &user)?;
    let checks = stream::iter(jobs)
        .map(|b| {
            let user = &user;
            async move {
                if owner(state) != *user
                    || state.engine.stop.load(std::sync::atomic::Ordering::SeqCst)
                {
                    return Ok(());
                }
                let Some(site) = sites
                    .iter()
                    .find(|s| s.id == b.platform && s.global == global)
                else {
                    return Ok(());
                };
                if !db::reserve(store, user, &b, at)? {
                    return Ok(());
                }
                if !b.valid || !db::matches_account(store, &b)? {
                    db::record_check(
                        store,
                        user,
                        &b,
                        "unknown",
                        "手机账号已变更或暂停，未执行采集",
                    )?;
                } else {
                    let _ = check_now(state, user, &b, site, true).await;
                    // Only inspect a bounded number of recent, unresolved posts per visit.
                    if db::bindings(store, user)?
                        .iter()
                        .any(|x| x.id == b.id && x.health == "online" && x.interval_min > 0)
                    {
                        let mut lock = lease(global, b.profile).await;
                        if let Some(browser) = lock.browser.as_mut().filter(|v| v.owner == *user) {
                            if let Some(row) = db::results(store, user)?
                                .iter()
                                .filter(|r| {
                                    r.binding == b.id
                                        && r.link.is_none()
                                        && r.candidate.is_none()
                                        && at - r.submitted_at < 7 * 86_400_000
                                })
                                .min_by_key(|r| r.link_checked.unwrap_or_default())
                            {
                                let _ = follow::recover(state, user, browser, site, &b, row).await;
                            }
                        }
                    }
                }
                state.engine.bus.emit("changed", ());
                Ok::<(), anyhow::Error>(())
            }
        })
        .buffer_unordered(3)
        .collect::<Vec<_>>()
        .await;
    for result in checks {
        result?;
    }
    Ok(())
}
pub fn start(state: AppState) {
    if let Err(e) = work::recover(&state.store) {
        log::warn!("网页任务恢复未完成: {e}");
    }
    let state = std::sync::Arc::new(state);
    let _ = state
        .engine
        .agent
        .web_host
        .set(std::sync::Arc::downgrade(&state));
    for global in [false, true] {
        let state = state.clone();
        tauri::async_runtime::spawn(async move {
            loop {
                tokio::time::sleep(Duration::from_secs(30)).await;
                if state.engine.stop.load(std::sync::atomic::Ordering::SeqCst) {
                    break;
                }
                if let Err(e) = tick(&state, SITES, now_ms(), global).await {
                    log::warn!("浏览器巡检未完成: {e}");
                }
            }
        });
    }
}
