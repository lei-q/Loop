use super::*;
use anyhow::Context;

// Run alongside the socket. Only advance the checkpoint after a complete read. The overlap
// handles eventual consistency and second-resolution API boundaries; message IDs deduplicate.
pub(super) async fn sync(inbox: &Inbox, client: &reqwest::Client, cancel: &CancellationToken) {
    loop {
        let c = inbox.lock().config.clone();
        if !c.history {
            return;
        }
        if c.chat.is_empty() {
            tokio::time::sleep(Duration::from_secs(5)).await;
            continue;
        }
        checkpoint(inbox, client, &c, cancel, "https://open.feishu.cn").await;
        tokio::time::sleep(Duration::from_secs(300)).await;
    }
}

async fn checkpoint(
    inbox: &Inbox,
    client: &reqwest::Client,
    c: &Config,
    cancel: &CancellationToken,
    base: &str,
) {
    let end = now();
    let result = fetch(inbox, client, c, end, cancel, base).await;
    let mut s = inbox.lock();
    if cancel.is_cancelled() {
        return;
    }
    if result.is_err() {
        s.warning =
            "离线补收失败，请检查网络与 im:message:readonly 权限。实时接收不受影响。".into();
        return;
    }
    let updated = Config {
        cursor: end,
        ..c.clone()
    };
    if inbox.persist(&updated).is_ok() {
        s.config = updated;
        s.warning.clear();
    } else {
        s.warning = "无法保存补收进度".into();
    }
}

async fn fetch(
    inbox: &Inbox,
    client: &reqwest::Client,
    c: &Config,
    end: i64,
    cancel: &CancellationToken,
    base: &str,
) -> Result<()> {
    let body: Value = client
        .post(format!(
            "{base}/open-apis/auth/v3/tenant_access_token/internal"
        ))
        .json(&json!({"app_id":c.app,"app_secret":c.secret}))
        .send()
        .await?
        .error_for_status()?
        .json()
        .await?;
    let token = body["tenant_access_token"].as_str().context("token")?;
    let start = (c.cursor - 120_000).max(c.since) / 1000;
    let mut page = String::new();
    loop {
        let mut request = client
            .get(format!("{base}/open-apis/im/v1/messages"))
            .bearer_auth(token)
            .query(&[
                ("container_id_type", "chat"),
                ("container_id", c.chat.as_str()),
                ("page_size", "50"),
                ("sort_type", "ByCreateTimeAsc"),
            ])
            .query(&[("start_time", start), ("end_time", end / 1000)]);
        if !page.is_empty() {
            request = request.query(&[("page_token", &page)])
        }
        let data: Value = request.send().await?.error_for_status()?.json().await?;
        ensure!(data["code"] == 0, "history");
        let data = &data["data"];
        for m in data["items"].as_array().context("items")? {
            let _guard = inbox.lock();
            if cancel.is_cancelled() {
                return Ok(());
            }
            inbox.replay(c, m)?;
        }
        if data["has_more"] != true {
            return Ok(());
        }
        let next = data["page_token"].as_str().context("page")?;
        ensure!(!next.is_empty() && next != page, "page");
        page = next.to_owned();
    }
}

#[cfg(test)]
mod tests;
