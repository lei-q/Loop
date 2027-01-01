use crate::Client;
use anyhow::{Context, Result, bail, ensure};
use futures_util::{SinkExt, StreamExt};
use serde_json::{Value, json};
use std::time::Duration;
use tokio::sync::{mpsc, oneshot};
use tokio::time::timeout;
use tokio_tungstenite::{connect_async, tungstenite::Message};
use tokio_util::sync::CancellationToken;

pub struct Turn<'a> {
    pub thread_id: &'a str,
    pub request_id: &'a str,
    pub parts: Vec<Value>,
    pub context: &'a str,
    pub reasoning: Option<&'a str>,
    /// Tool keys for this turn. [`crate::AUTO_TOOLS`] lets Alma discover them.
    /// An empty list with no servers sends `noTools`: the model gets no tools,
    /// and the server stops discovering tools for later turns.
    pub tools: Vec<String>,
    pub servers: Vec<String>,
    pub user_tools: Vec<String>,
}

#[derive(Debug)]
pub struct Reply {
    pub text: String,
    pub reasoning: String,
    pub parts: Vec<Value>,
    pub message_id: String,
    pub usage: Value,
}

/// An addition to a live generation. Only the socket owning that generation
/// writes these, and Alma's persisted user row acknowledges each addition.
pub struct Steering {
    pub id: String,
    pub parts: Vec<Value>,
    pub accepted: oneshot::Sender<()>,
}

fn text_of(parts: &[Value]) -> String {
    parts
        .iter()
        .filter(|part| part["type"] == "text")
        .filter_map(|part| part["text"].as_str())
        .collect()
}

fn reasoning_of(parts: &[Value]) -> String {
    parts
        .iter()
        .filter(|part| part["type"] == "reasoning")
        .filter_map(|part| part["text"].as_str())
        .collect()
}

#[derive(Default)]
struct Stream {
    id: String,
    epoch: String,
    seq: u64,
    parts: Vec<Value>,
    shown: String,
    shown_reasoning: String,
}

impl Stream {
    fn update(&mut self, message: &Value) {
        let Some(id) = message["message"]["id"]
            .as_str()
            .or_else(|| message["id"].as_str())
        else {
            return;
        };
        let meta = &message["metadata"];
        let epoch = meta["streamEpoch"].as_str().unwrap_or_default();
        let seq = meta["streamSeq"].as_u64().unwrap_or_default();
        if id == self.id && (seq < self.seq || (!self.epoch.is_empty() && self.epoch != epoch)) {
            return;
        }
        self.id = id.to_owned();
        self.epoch = epoch.to_owned();
        self.seq = seq;
        self.parts = message["message"]["parts"]
            .as_array()
            .cloned()
            .unwrap_or_default();
    }

    // Missing deltas and epoch changes require a new authoritative base.
    fn append(&mut self, delta: &Value) -> bool {
        let Some(seq) = delta["seq"].as_u64() else {
            return true;
        };
        let epoch = delta["streamEpoch"].as_str().unwrap_or_default();
        if self.epoch.is_empty() {
            self.epoch = epoch.to_owned();
        }
        if self.epoch != epoch || seq > self.seq + 1 {
            return false;
        }
        if seq <= self.seq {
            return true;
        }
        let index = delta["partIndex"].as_u64().map(|i| i as usize);
        match delta["type"].as_str() {
            Some("part_add") => {
                let i = index.unwrap_or(self.parts.len());
                if i > self.parts.len() {
                    return false;
                }
                if i == self.parts.len() {
                    self.parts.push(delta["part"].clone());
                }
            }
            Some("text_append") => {
                let Some(part) = index.and_then(|i| self.parts.get_mut(i)) else {
                    return false;
                };
                if part["type"] == "text" {
                    let Some(Value::String(text)) = part.get_mut("text") else {
                        return false;
                    };
                    text.push_str(delta["text"].as_str().unwrap_or_default());
                }
            }
            Some("part_update") => {
                if let Some(part) = index.and_then(|i| self.parts.get_mut(i))
                    && delta["updates"]["text"].is_string()
                {
                    part["text"] = delta["updates"]["text"].clone();
                }
            }
            _ => {}
        }
        self.seq = seq;
        true
    }

    fn render(&mut self, parts: &[Value], emit: &mut impl FnMut(&str, &str, bool)) {
        let text = text_of(parts);
        let reasoning = reasoning_of(parts);
        if self.shown == text && self.shown_reasoning == reasoning {
            return;
        }
        let reset = !text.starts_with(&self.shown) || !reasoning.starts_with(&self.shown_reasoning);
        let text_delta = if reset {
            &text
        } else {
            text.strip_prefix(&self.shown).unwrap_or(&text)
        };
        let reasoning_delta = if reset {
            &reasoning
        } else {
            reasoning
                .strip_prefix(&self.shown_reasoning)
                .unwrap_or(&reasoning)
        };
        emit(text_delta, reasoning_delta, reset);
        self.shown = text;
        self.shown_reasoning = reasoning;
    }
}

fn reply_for(thread: &Value, request: &str) -> Option<Reply> {
    let messages = thread["messages"].as_array()?;
    let pos = messages.iter().rposition(|m| {
        m["metadata"]["optimisticId"] == request && m["message"]["role"] == "user"
    })?;
    let msg = messages[pos + 1..]
        .iter()
        .take_while(|m| m["message"]["role"] != "user" || m["metadata"]["steering"] == true)
        .filter(|m| m["message"]["role"] == "assistant")
        .last()?;
    let parts = msg["message"]["parts"].as_array()?.to_vec();
    Some(Reply {
        text: text_of(&parts),
        reasoning: reasoning_of(&parts),
        parts,
        message_id: msg["id"].as_str()?.to_owned(),
        usage: msg["metadata"]["usage"].clone(),
    })
}

impl Client {
    pub async fn generate(
        &self,
        turn: Turn<'_>,
        stop: CancellationToken,
        emit: impl FnMut(&str, &str, bool),
        step: impl FnMut(&str),
    ) -> Result<Reply> {
        self.generate_with_steering(turn, stop, mpsc::channel(1).1, emit, step)
            .await
    }

    pub async fn generate_with_steering(
        &self,
        turn: Turn<'_>,
        stop: CancellationToken,
        mut steering: mpsc::Receiver<Steering>,
        mut emit: impl FnMut(&str, &str, bool),
        mut step: impl FnMut(&str),
    ) -> Result<Reply> {
        let tid = turn.thread_id;
        ensure!(
            !turn.request_id.trim().is_empty() && turn.request_id.len() <= 200,
            "无效的请求 ID"
        );
        let url = format!("ws://127.0.0.1:{}/ws/threads", self.port);
        let (mut ws, _) = timeout(Duration::from_secs(8), connect_async(&url)).await??;
        let body = json!({"type":"generate_response","data":{
            "threadId":tid,"userMessage":{"role":"user","parts":turn.parts},
            "userMessageMetadata":{"optimisticId":turn.request_id},"ephemeralContext":turn.context,
            "reasoningEffort":turn.reasoning,"tools":turn.tools,"enabledMCPServerIds":turn.servers,
            "noTools":turn.tools.is_empty() && turn.servers.is_empty(),
            "toolKeys":turn.user_tools
        }});
        ensure!(!stop.is_cancelled(), "已停止");
        ws.send(Message::text(body.to_string())).await?;
        let mut stream = Stream::default();
        let mut accepted = false;
        let mut awaiting = std::collections::HashMap::new();
        let mut stopping = false;
        let mut reconnects = 0;
        let mut last_step: Option<&'static str> = None;
        let deadline = tokio::time::sleep(Duration::from_secs(900));
        tokio::pin!(deadline);
        loop {
            let frame = tokio::select! {
                biased;
                _=stop.cancelled(), if !stopping=> {
                    stopping=true;
                    ws.send(Message::text(json!({"type":"stop_generation","data":{"threadId":tid}}).to_string())).await?;
                    deadline.as_mut().reset(tokio::time::Instant::now()+Duration::from_secs(10));
                    continue;
                }
                _=&mut deadline => {
                    if stopping {bail!("未收到停止回执，请检查任务状态");}
                    stop.cancel();
                    continue;
                }
                msg=ws.next()=>msg,
                Some(addition) = steering.recv(), if accepted && !stopping => {
                    let frame = json!({"type":"steer_generation","data":{
                        "threadId":tid,"userMessage":{"role":"user","parts":addition.parts},
                        "userMessageMetadata":{"optimisticId":addition.id}
                    }});
                    ws.send(Message::text(frame.to_string())).await?;
                    awaiting.insert(addition.id, addition.accepted);
                    continue;
                }
            };
            let frame = match frame {
                Some(Ok(Message::Text(text))) => text,
                Some(Ok(Message::Close(_))) | None | Some(Err(_)) => {
                    ensure!(reconnects < 3, "Alma 连接中断，请核对任务状态");
                    reconnects += 1;
                    // Subscribe first so completion racing the snapshot stays in the queue.
                    (ws, _) = timeout(Duration::from_secs(8), connect_async(&url)).await??;
                    let status = self.run_status(tid).await?;
                    let snapshot = self.thread(tid).await?;
                    for row in snapshot["messages"].as_array().into_iter().flatten() {
                        acknowledge_steer(row, &mut awaiting);
                    }
                    if status["state"] != "running" {
                        ensure!(!stopping, "已停止");
                        ensure!(status["state"] == "done", "Alma 回复中断，请核对话题记录");
                        let reply = reply_for(&snapshot, turn.request_id)
                            .context("Alma 请求状态未明，请核对话题记录")?;
                        stream.render(&reply.parts, &mut emit);
                        return Ok(reply);
                    }
                    accepted = snapshot["messages"].as_array().is_some_and(|rows| {
                        rows.iter()
                            .any(|m| m["metadata"]["optimisticId"] == turn.request_id)
                    });
                    continue;
                }
                _ => continue,
            };
            let event: Value = serde_json::from_str(&frame)?;
            let data = &event["data"];
            let kind = event["type"].as_str().unwrap_or_default();
            if kind == "error" && data["threadId"].is_null() {
                bail!("Alma: {}", data["error"]);
            }
            if data["threadId"] != tid {
                continue;
            }
            match kind {
                "tool_analysis_progress" | "skill_analysis_progress" => {
                    let label = if kind == "tool_analysis_progress" {
                        "正在判断需要哪些工具"
                    } else {
                        "正在判断需要哪些技能"
                    };
                    if last_step != Some(label) {
                        last_step = Some(label);
                        step(label);
                    }
                }
                "message_added" if data["message"]["role"] == "user" => {
                    if acknowledge_steer(data, &mut awaiting) {
                        continue;
                    }
                    ensure!(
                        data["metadata"]["optimisticId"] == turn.request_id,
                        "话题收到另一条消息，请核对当前任务"
                    );
                    accepted = true;
                }
                "generation_error" | "error" => bail!("Alma: {}", data["error"]),
                "generation_stopped" => bail!("已停止"),
                "generation_completed" if accepted => {
                    ensure!(!stopping, "已停止");
                    let snapshot = self.thread(tid).await?;
                    let mut reply =
                        reply_for(&snapshot, turn.request_id).context("Alma 未保存本轮回复")?;
                    reply.usage = data["usage"].clone();
                    stream.render(&reply.parts, &mut emit);
                    return Ok(reply);
                }
                "message_added" | "message_updated"
                    if accepted && data["message"]["role"] == "assistant" =>
                {
                    stream.update(data)
                }
                "message_delta" if accepted => {
                    let Some(deltas) = data["deltas"].as_array() else {
                        continue;
                    };
                    if data["messageId"] != stream.id || !deltas.iter().all(|d| stream.append(d)) {
                        let snapshot = self.thread(tid).await?;
                        if let Some(base) = snapshot["messages"].as_array().and_then(|rows| {
                            rows.iter().find(|m| {
                                m["message"]["id"] == data["messageId"]
                                    || m["id"] == data["messageId"]
                            })
                        }) {
                            stream.update(base);
                        }
                    }
                }
                _ => continue,
            }
            let parts = stream.parts.clone();
            stream.render(&parts, &mut emit);
        }
    }
}

fn acknowledge_steer(
    row: &Value,
    awaiting: &mut std::collections::HashMap<String, oneshot::Sender<()>>,
) -> bool {
    if row["metadata"]["steering"] != true {
        return false;
    }
    if let Some(id) = row["metadata"]["optimisticId"].as_str()
        && let Some(accepted) = awaiting.remove(id)
    {
        let _ = accepted.send(());
    }
    true
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn separates_reasoning_and_text_parts() {
        let parts = vec![
            json!({"type":"reasoning","text":"先分析"}),
            json!({"type":"text","text":"最终答案"}),
        ];
        assert_eq!(text_of(&parts), "最终答案");
        assert_eq!(reasoning_of(&parts), "先分析");
    }

    #[test]
    fn stream_render_emits_reasoning_without_mixing_into_body() {
        let mut stream = Stream {
            parts: vec![
                json!({"type":"reasoning","text":"思考"}),
                json!({"type":"text","text":"正文"}),
            ],
            ..Default::default()
        };
        let mut body = String::new();
        let mut thinking = String::new();
        let parts = stream.parts.clone();
        stream.render(&parts, &mut |text, reasoning, _reset| {
            body.push_str(text);
            thinking.push_str(reasoning);
        });
        assert_eq!(body, "正文");
        assert_eq!(thinking, "思考");
    }
}
