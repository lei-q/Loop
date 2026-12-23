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
