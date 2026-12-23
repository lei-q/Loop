use super::*;
use loop_core::runlog::now_ms;

fn health(data: &Value) -> (&'static str, &'static str) {
    match data["status"].as_str() {
        Some("online") => ("online", "已核对登录身份"),
        Some("expired") => ("expired", "登录已失效，请重新登录"),
        Some("mismatch") => ("mismatch", "网页登录账号与绑定不一致，已暂停操作"),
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
pub(super) fn verify(state: &AppState, user: &str, b: &db::Binding, data: &Value) -> Result<()> {
    ensure!(owner(state) == user, "当前 LOOP 用户已变化");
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
    let deadline = tokio::time::Instant::now() + Duration::from_secs(10);
    for i in 0..if wait { 28 } else { 1 } {
        if i > 0 {
            tokio::time::sleep(Duration::from_millis(300)).await;
        }
        let data =
            match tokio::time::timeout_at(deadline, browser.eval(&session, &expression)).await {
                Ok(Ok(data)) => data,
                Ok(Err(_)) => continue,
                Err(_) => break,
            };
        let terminal = matches!(
            data["status"].as_str(),
            Some("expired" | "network" | "mismatch")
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
    let mut lock = slot(site.global).lock().await;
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
        let browser = instance(state, user, site.global, &mut lock).await?;
        let (url, op) = if collect {
            (site.metrics, "metrics")
        } else {
            (site.home, "probe")
        };
        background(browser, site, b, url, op, Value::Null).await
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
        db::auto_sample(store, user, b, &format!("创作者后台 · {period}"), &metrics)?;
        ensure!(!metrics.is_empty(), "未识别明确的统计卡片，本次未保存")
    }
    Ok(())
}

pub(super) async fn tick(state: &AppState, sites: &[Site], at: i64, global: bool) -> Result<()> {
    let user = owner(state);
    let store = &state.engine.store;
    if !db::due(store, &user, at)? {
        return Ok(());
    }
    for b in db::bindings(store, &user)? {
        if owner(state) != user || state.engine.stop.load(std::sync::atomic::Ordering::SeqCst) {
            break;
        }
        let Some(site) = sites
            .iter()
            .find(|s| s.id == b.platform && s.global == global)
        else {
            continue;
        };
        if !db::reserve(store, &user, &b, at)? {
            continue;
        }
        if !b.valid || !db::matches_account(store, &b)? {
            db::record_check(
                store,
                &user,
                &b,
                "unknown",
                "手机账号已变更或暂停，未执行采集",
            )?;
        } else {
            let _ = check_now(state, &user, &b, site, true).await;
            // Only inspect a bounded number of recent, unresolved posts per visit.
            if db::bindings(store, &user)?
                .iter()
                .any(|x| x.id == b.id && x.health == "online" && x.interval_min > 0)
            {
                let mut lock = slot(global).lock().await;
                if let Some(browser) = lock.as_mut().filter(|v| v.owner == user) {
                    if let Some(row) = db::results(store, &user)?
                        .iter()
                        .filter(|r| {
                            r.binding == b.id
                                && r.link.is_none()
                                && r.candidate.is_none()
                                && at - r.submitted_at < 7 * 86_400_000
                        })
                        .min_by_key(|r| r.link_checked.unwrap_or_default())
                    {
                        let _ = follow::recover(state, &user, browser, site, &b, row).await;
                    }
                }
            }
        }
        state.engine.bus.emit("changed", ());
    }
    Ok(())
}
pub fn start(state: AppState) {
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
