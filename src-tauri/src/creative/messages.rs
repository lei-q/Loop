use super::*;
use regex::Regex;
use std::sync::LazyLock;

// Avoid fetching untrusted URLs. Preserve short links, query strings and all the sender's notes.
pub(super) fn split(text: &str) -> (Vec<String>, String) {
    static URL: LazyLock<Regex> =
        LazyLock::new(|| Regex::new(r#"(?i)https?://[^\s<>"“”‘’。，！？、；【】（）]+"#).unwrap());
    let mut links = vec![];
    let mut note = String::new();
    let mut pos = 0;
    for m in URL.find_iter(text) {
        let raw = m
            .as_str()
            .trim_end_matches(['.', ',', '!', '?', ':', ';', ']', '\'']);
        let raw = if raw.ends_with(')') && !raw.contains('(') {
            raw.trim_end_matches(')')
        } else {
            raw
        };
        if !reqwest::Url::parse(raw).is_ok_and(|u| {
            u.host_str().is_some() && u.username().is_empty() && u.password().is_none()
        }) {
            continue;
        }
        note.push_str(&text[pos..m.start()]);
        pos = m.start() + raw.len();
        if !links.iter().any(|x| x == raw) {
            links.push(raw.to_string())
        }
    }
    note.push_str(&text[pos..]);
    (links, note.trim().to_string())
}

fn extract(kind: &str, content: &str) -> Option<String> {
    let v: Value = serde_json::from_str(content).ok()?;
    match kind {
        "text" => Some(v["text"].as_str()?.to_owned()),
        "post" => {
            let post = if v["content"].is_array() {
                &v
            } else {
                v.as_object()?.values().find(|x| x["content"].is_array())?
            };
            let mut text = post["title"].as_str().unwrap_or_default().to_string();
            for row in post["content"].as_array()? {
                text.push('\n');
                for part in row.as_array()? {
                    let label = part["text"].as_str().unwrap_or_default();
                    match part["tag"].as_str() {
                        Some("a") => {
                            let url = part["href"].as_str().unwrap_or_default();
                            if label != url {
                                text.push_str(label)
                            }
                            text.push(' ');
                            text.push_str(url);
                            text.push(' ');
                        }
                        Some("text") => text.push_str(label),
                        _ => {}
                    }
                }
            }
            Some(text)
        }
        _ => None,
    }
}

impl Inbox {
    pub(super) async fn event(&self, event: Value, cancel: &CancellationToken) -> Result<()> {
        let h = &event["header"];
        let e = &event["event"];
        let m = &e["message"];
        if h["event_type"] != "im.message.receive_v1"
            || e["sender"]["sender_type"] != "user"
            || m["chat_type"] != "p2p"
        {
            return Ok(());
        }
        let Some(chat) = m["chat_id"].as_str().filter(|c| !c.is_empty()) else {
            return Ok(());
        };
        let kind = m["message_type"].as_str().unwrap_or_default();
        if let Some(resource) = resource(kind, m["content"].as_str().unwrap_or_default(), m) {
            let config = {
                let s = self.lock();
                if cancel.is_cancelled()
                    || h["app_id"] != s.config.app
                    || s.config.chat != chat
                    || (!s.config.owner.is_empty()
                        && e["sender"]["sender_id"]["open_id"] != s.config.owner)
                    || timestamp(m).is_none_or(|at| at < s.config.since)
                {
                    return Ok(());
                }
                s.config.clone()
            };
            // Acknowledge the socket immediately, including for large videos.
            let inbox = self.clone();
            let stop = cancel.clone();
            tokio::spawn(async move {
                tokio::select! {
                    _=stop.cancelled()=>{},
                    result=download(&config,resource)=>{
                        if result.is_err()&&!stop.is_cancelled(){
                            inbox.lock().warning="飞书文件未收取，请检查 im:resource 权限和网络后重发".into();
                            inbox.bus.emit("changed",());
                        }
                    }
                }
            });
            return Ok(());
        }
        let Some(text) = extract(
            m["message_type"].as_str().unwrap_or_default(),
            m["content"].as_str().unwrap_or_default(),
        ) else {
            return Ok(());
        };
        let at = timestamp(m).unwrap_or_else(now);
        let app = {
            let mut s = self.lock();
            if cancel.is_cancelled() || h["app_id"] != s.config.app {
                return Ok(());
            }
            if s.config.chat.is_empty() {
                let scanned = !s.config.owner.is_empty();
                let matched = if scanned {
                    e["sender"]["sender_id"]["open_id"] == s.config.owner
                } else {
                    !s.code.is_empty() && s.expires > now() && text.trim() == s.code
                };
                if matched {
                    let c = Config {
                        chat: chat.to_owned(),
                        since: at,
                        ..s.config.clone()
                    };
                    self.persist(&c)?;
                    s.config = c;
                    s.code.clear();
                    self.bus.emit("changed", ());
                    if !scanned {
                        return Ok(());
                    }
                } else {
                    return Ok(());
                }
            } else if s.config.chat != chat || at < s.config.since {
                return Ok(());
            }
            s.config.app.clone()
        };
        self.record(&app, m, at, &text).await
    }

    async fn record(&self, app: &str, m: &Value, at: i64, text: &str) -> Result<()> {
        let Some(id) = m["message_id"].as_str().filter(|id| !id.is_empty()) else {
            return Ok(());
        };
        let (urls, note) = split(text);
        if urls.is_empty() {
            return Ok(());
        }
        self.core
            .call::<bool>(Command::SaveIdea {
                key: Some(format!("{app}/{id}")),
                at,
                links: urls,
                note,
            })
            .await
            .map_err(anyhow::Error::msg)?;
        Ok(())
    }

    pub(super) async fn replay(&self, c: &Config, m: &Value) -> Result<()> {
        if m["deleted"] == true || m["sender"]["sender_type"] != "user" || m["chat_id"] != c.chat {
            return Ok(());
        }
        let Some(at) = timestamp(m).filter(|at| *at >= c.since) else {
            return Ok(());
        };
        if let Some(file) = resource(
            m["msg_type"].as_str().unwrap_or_default(),
            m["body"]["content"].as_str().unwrap_or_default(),
            m,
        ) {
            return download(c, file).await;
        }
        if let Some(text) = extract(
            m["msg_type"].as_str().unwrap_or_default(),
            m["body"]["content"].as_str().unwrap_or_default(),
        ) {
            self.record(&c.app, m, at, &text).await?;
        }
        Ok(())
    }
}
fn timestamp(m: &Value) -> Option<i64> {
    m["create_time"].as_str()?.parse().ok()
}

#[test]
fn creative_message() {
    let (links, note) =
        split("开场特别好\nhttps://x.com/a/status/123?s=46&t=abc。看这段 https://example.com/t");
    assert_eq!(
        links,
        [
            "https://x.com/a/status/123?s=46&t=abc",
            "https://example.com/t"
        ]
    );
    assert!(note.contains("开场特别好"));
    assert!(
        split("javascript:alert(1) https://wrong@foo.com")
            .0
            .is_empty()
    );
    let text=extract("post",r#"{"title":"构图","content":[[{"tag":"a","text":"原帖","href":"https://x.com/u/status/123"},{"tag":"text","text":"看首图"}]]}"#).unwrap();
    let (links, note) = split(&text);
    assert_eq!(links, ["https://x.com/u/status/123"]);
    assert!(note.contains("构图") && note.contains("看首图"));
}

struct Resource {
    message: String,
    key: String,
    name: String,
    kind: &'static str,
}
fn resource(kind: &str, body: &str, m: &Value) -> Option<Resource> {
    let obj: Value = serde_json::from_str(body).ok()?;
    let (field, ext, ty) = match kind {
        "image" => ("image_key", "jpg", "image"),
        "media" => ("file_key", "mp4", "file"),
        "file" => ("file_key", "bin", "file"),
        "audio" => ("file_key", "opus", "file"),
        _ => return None,
    };
    let message = m["message_id"].as_str()?;
    let key = obj[field].as_str()?;
    for value in [message, key] {
        if value.is_empty()
            || value.len() > 200
            || !value
                .bytes()
                .all(|b| b.is_ascii_alphanumeric() || b == b'_' || b == b'-')
        {
            return None;
        }
    }
    let name = obj["file_name"]
        .as_str()
        .filter(|s| !s.is_empty())
        .map(str::to_owned)
        .unwrap_or_else(|| format!("飞书-{message}.{ext}"));
    Some(Resource {
        message: message.into(),
        key: key.into(),
        name,
        kind: ty,
    })
}
async fn download(c: &Config, r: Resource) -> Result<()> {
    static SLOTS: tokio::sync::Semaphore = tokio::sync::Semaphore::const_new(2);
    let _permit = SLOTS.acquire().await?;
    let owner = format!("feishu:{}/{}", c.app, c.chat);
    if crate::exchange::received(&owner, &r.message)? {
        return Ok(());
    }
    let client = reqwest::Client::builder()
        .redirect(reqwest::redirect::Policy::none())
        .timeout(Duration::from_secs(300))
        .build()?;
    let auth: Value = client
        .post(format!(
            "{}/open-apis/auth/v3/tenant_access_token/internal",
            c.brand.api()
        ))
        .json(&json!({"app_id":c.app,"app_secret":c.secret}))
        .send()
        .await?
        .error_for_status()?
        .json()
        .await?;
    let token = auth["tenant_access_token"]
        .as_str()
        .ok_or_else(|| anyhow::anyhow!("缺少令牌"))?;
    let response = client
        .get(format!(
            "{}/open-apis/im/v1/messages/{}/resources/{}",
            c.brand.api(),
            r.message,
            r.key
        ))
        .query(&[("type", r.kind)])
        .bearer_auth(token)
        .send()
        .await?;
    ensure!(response.status().is_success(), "下载失败");
    crate::exchange::receive_resource(&owner, &r.message, &r.name, response).await
}
#[test]
fn media_key_is_scoped_to_message() {
    let msg = json!({"message_id":"om_demo"});
    let f = resource(
        "media",
        r#"{"image_key":"poster","file_key":"movie"}"#,
        &msg,
    )
    .unwrap();
    assert_eq!(f.key, "movie");
    assert!(resource("image", r#"{"image_key":"../foo"}"#, &msg).is_none());
    assert!(resource("text", r#"{"file_key":"x"}"#, &msg).is_none());
}
