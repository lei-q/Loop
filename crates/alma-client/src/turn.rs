use crate::Client;
use anyhow::{Context, Result, bail, ensure};
use futures_util::{SinkExt, StreamExt};
use serde_json::{Value, json};
use std::{
    collections::{HashMap, HashSet},
    time::Duration,
};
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
    /// Thinking text emitted for this turn when reasoning is enabled, followed by any
    /// explicit public processing summary. Empty when the switch was off.
    pub public_summary: String,
    pub parts: Vec<Value>,
    pub message_id: String,
    pub usage: Value,
}

/// An addition to a live generation. Only the socket owning that generation
/// writes these, and Alma's persisted user row acknowledges each addition.
pub struct Steering {
    pub id: String,
    pub parts: Vec<Value>,
    pub accepted: oneshot::Sender<Result<String>>,
    pub on_accepted: Box<dyn FnOnce() -> Result<String> + Send>,
}

struct PendingSteer {
    accepted: oneshot::Sender<Result<String>>,
    on_accepted: Box<dyn FnOnce() -> Result<String> + Send>,
}

fn text_of(parts: &[Value]) -> String {
    parts
        .iter()
        .filter(|part| part["type"] == "text")
        .filter_map(|part| part["text"].as_str())
        .collect()
}

fn private_reasoning_of(parts: &[Value]) -> String {
    parts
        .iter()
        .filter(|part| part["type"] == "reasoning")
        .filter_map(|part| part["text"].as_str())
        .collect()
}

const SUMMARY_PREFIX: &str = "【处理说明】";
const MAX_SUMMARY_CHARS: usize = 120;

// Alma 0.4.3172 normalizes provider reasoning into reasoning parts. The
// caller enables this only for a turn whose 思考 switch is on.
pub fn split_public_summary(text: &str, enabled: bool) -> (&str, &str) {
    visible_text(text, enabled, true)
}

fn visible_text(text: &str, enabled: bool, complete: bool) -> (&str, &str) {
    if !enabled {
        return (text, "");
    }
    let Some(rest) = text.strip_prefix(SUMMARY_PREFIX) else {
        // A split marker must not flash in the body. Always flush on completion.
        return if !complete && SUMMARY_PREFIX.starts_with(text) {
            ("", "")
        } else {
            (text, "")
        };
    };
    let (line, body) = rest.split_once('\n').unwrap_or((rest, ""));
    let summary = line.trim();
    if line.chars().count() > MAX_SUMMARY_CHARS {
        return (text, "");
    }
    if body.trim().is_empty() {
        return if complete { (text, "") } else { ("", "") };
    }
    if !summary.contains(['\r', '<', '>']) && summary.chars().any(|c| ('一'..='鿿').contains(&c))
    {
        (body, summary)
    } else {
        (text, "")
    }
}

#[derive(Default)]
struct Stream {
    id: String,
    epoch: String,
    seq: u64,
    parts: Vec<Value>,
    shown: String,
    shown_reasoning: String,
    shown_summary: String,
    // The two parallel discovery jobs report several stages each. A new turn
    // (including an acknowledged steer) starts with a fresh Stream.
    analysis_steps: HashSet<&'static str>,
}

impl Stream {
    fn analysis_step(&mut self, kind: &str, data: &Value) -> Option<&'static str> {
        // Alma also uses `ready` for failed and timed-out discovery. Don't
        // turn those into another "正在判断" or expose raw server messages.
        let tool = kind == "tool_analysis_progress";
        let label = match (data["stage"].as_str(), data["message"].as_str()) {
            (Some("failed" | "error"), _)
            | (_, Some("Skill analysis failed" | "Tool analysis failed")) => {
                if tool {
                    "工具分析失败"
                } else {
                    "技能分析失败"
                }
            }
            (Some("timeout"), _)
            | (_, Some("Skill analysis timed out" | "Tool analysis timed out")) => {
                if tool {
                    "工具分析超时"
                } else {
                    "技能分析超时"
                }
            }
            (Some("ready"), _) => return None,
            _ => {
                if tool {
                    "正在判断需要哪些工具"
                } else {
                    "正在判断需要哪些技能"
                }
            }
        };
        self.analysis_steps.insert(label).then_some(label)
    }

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

    fn render(
        &mut self,
        parts: &[Value],
        enabled: bool,
        complete: bool,
        emit: &mut impl FnMut(&str, &str, bool),
    ) -> bool {
        let raw = text_of(parts);
        let raw_reasoning = if enabled {
            private_reasoning_of(parts)
        } else {
            String::new()
        };
        let (text, summary) = visible_text(&raw, enabled, complete);
        if self.shown == text
            && self.shown_summary == summary
            && self.shown_reasoning == raw_reasoning
        {
            return false;
        }
        // A reset replaces only the body. The host timeline is append-only, so
        // a corrected body must not emit the same public explanation twice.
        let delta = text.strip_prefix(&self.shown);
        let reasoning = raw_reasoning
            .strip_prefix(&self.shown_reasoning)
            .unwrap_or(&raw_reasoning);
        let explanation = if self.shown_summary == summary {
            reasoning.to_owned()
        } else if reasoning.is_empty() {
            summary.to_owned()
        } else {
            format!("{reasoning}{summary}")
        };
        emit(delta.unwrap_or(text), &explanation, delta.is_none());
        text.clone_into(&mut self.shown);
        summary.clone_into(&mut self.shown_summary);
        raw_reasoning.clone_into(&mut self.shown_reasoning);
        true
    }
}

fn message_id(row: &Value) -> Option<&str> {
    row["message"]["id"].as_str().or_else(|| row["id"].as_str())
}

fn message_matches(row: &Value, id: &str) -> bool {
    row["message"]["id"].as_str() == Some(id) || row["id"].as_str() == Some(id)
}

fn normalized_message_id(id: &str, thread_id: &str) -> String {
    id.strip_prefix(&format!("{thread_id}--"))
        .unwrap_or(id)
        .to_owned()
}

fn assistant_rows<'a>(snapshot: &'a Value, request: &str) -> Vec<&'a Value> {
    let Some(messages) = snapshot["messages"].as_array() else {
        return Vec::new();
    };
    let Some(pos) = messages
        .iter()
        .rposition(|m| m["metadata"]["optimisticId"] == request && m["message"]["role"] == "user")
    else {
        return Vec::new();
    };
    let mut rows = Vec::new();
    for row in &messages[pos + 1..] {
        if row["message"]["role"] == "user" && row["metadata"]["steering"] != true {
            break;
        }
        if row["message"]["role"] == "assistant" {
            rows.push(row);
        }
    }
    rows
}

fn reply_for(
    thread: &Value,
    request: &str,
    saved: &HashSet<String>,
    thread_id: &str,
    summary_enabled: bool,
) -> Option<Reply> {
    let messages = thread["messages"].as_array()?;
    let pos = messages.iter().rposition(|m| {
        m["metadata"]["optimisticId"] == request && m["message"]["role"] == "user"
    })?;
    let mut start = pos + 1;
    for (index, row) in messages[start..].iter().enumerate() {
        if row["message"]["role"] == "user" && row["metadata"]["steering"] == true {
            start = pos + 1 + index + 1;
        } else if row["message"]["role"] == "user" {
            break;
        }
    }
    let msg = messages[start..]
        .iter()
        .take_while(|m| m["message"]["role"] != "user")
        .filter(|m| m["message"]["role"] == "assistant")
        .last();
    let msg = msg.filter(|row| {
        message_id(row).is_some_and(|id| !saved.contains(&normalized_message_id(id, thread_id)))
    })?;
    let parts: Vec<_> = msg["message"]["parts"].as_array()?.clone();
    let raw = text_of(&parts);
    let (text, summary) = split_public_summary(&raw, summary_enabled);
    let reasoning = if summary_enabled {
        private_reasoning_of(&parts)
    } else {
        String::new()
    };
    Some(Reply {
        text: text.to_owned(),
        public_summary: format!("{reasoning}{summary}"),
        parts,
        message_id: message_id(msg)?.to_owned(),
        usage: msg["metadata"]["usage"].clone(),
    })
}

fn acknowledge_steer(
    row: &Value,
    awaiting: &mut HashMap<String, PendingSteer>,
    stream: &mut Stream,
    thread_id: &str,
    saved: &mut HashSet<String>,
    segment: &mut impl FnMut(&str, &str) -> Result<()>,
    emit: &mut impl FnMut(&str, &str, bool),
    pending_error: &mut Option<anyhow::Error>,
) -> bool {
    if row["metadata"]["steering"] != true {
        return false;
    }
    let Some(id) = row["metadata"]["optimisticId"].as_str() else {
        return true;
    };
    let Some(pending) = awaiting.remove(id) else {
        return true;
    };
    let mut result = Ok(String::new());
    let text = text_of(&stream.parts);
    if !text.is_empty() {
        let normalized = normalized_message_id(&stream.id, thread_id);
        if let Err(error) = segment(&normalized, &text) {
            result = Err(error.context("已送达但保存助手分段失败，请勿重复提交"));
        } else {
            saved.insert(normalized);
        }
    }
    if result.is_ok() {
        result = (pending.on_accepted)();
    }
    if let Err(error) = &result {
        if pending_error.is_none() {
            *pending_error = Some(anyhow::anyhow!(error.to_string()));
        }
    }
    let _ = pending.accepted.send(result);
    *stream = Stream::default();
    emit("", "", true);
    true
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
        steering: mpsc::Receiver<Steering>,
        emit: impl FnMut(&str, &str, bool),
        step: impl FnMut(&str),
    ) -> Result<Reply> {
        self.generate_with_segments(turn, stop, steering, emit, step, |_, _| Ok(()))
            .await
    }

    pub async fn generate_with_segments(
        &self,
        turn: Turn<'_>,
        stop: CancellationToken,
        mut steering: mpsc::Receiver<Steering>,
        mut emit: impl FnMut(&str, &str, bool),
        mut step: impl FnMut(&str),
        mut segment: impl FnMut(&str, &str) -> Result<()>,
    ) -> Result<Reply> {
        let tid = turn.thread_id;
        ensure!(
            !turn.request_id.trim().is_empty() && turn.request_id.len() <= 200,
            "无效的请求 ID"
        );
        let url = format!("ws://127.0.0.1:{}/ws/threads", self.port);
        let (mut ws, _) = timeout(Duration::from_secs(8), connect_async(&url)).await??;
        let summary_enabled = matches!(turn.reasoning, Some("low" | "medium" | "high"));
        let body = json!({"type":"generate_response","data":{
            "threadId":tid,"userMessage":{"role":"user","parts":turn.parts},
            "userMessageMetadata":{"optimisticId":turn.request_id},"ephemeralContext":turn.context,
            "reasoningEffort":turn.reasoning,"tools":turn.tools,"enabledMCPServerIds":turn.servers,
            "noTools":turn.tools.is_empty() && turn.servers.is_empty(),"toolKeys":turn.user_tools
        }});
        ensure!(!stop.is_cancelled(), "已停止");
        ws.send(Message::text(body.to_string())).await?;
        let mut stream = Stream::default();
        let mut accepted = false;
        let mut awaiting: HashMap<String, PendingSteer> = HashMap::new();
        let mut saved = HashSet::new();
        let mut pending_error = None;
        let mut stopping = false;
        let mut reconnects = 0;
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
                    if stopping { bail!("未收到停止回执，请检查任务状态"); }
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
                    awaiting.insert(addition.id, PendingSteer { accepted: addition.accepted, on_accepted: addition.on_accepted });
                    continue;
                }
            };
            let frame = match frame {
                Some(Ok(Message::Text(text))) => text,
                Some(Ok(Message::Close(_))) | None | Some(Err(_)) => {
                    ensure!(reconnects < 3, "Alma 连接中断，请核对任务状态");
                    reconnects += 1;
                    (ws, _) = timeout(Duration::from_secs(8), connect_async(&url)).await??;
                    let status = self.run_status(tid).await?;
                    let snapshot = self.thread(tid).await?;
                    for row in snapshot["messages"].as_array().into_iter().flatten() {
                        acknowledge_steer(
                            row,
                            &mut awaiting,
                            &mut stream,
                            tid,
                            &mut saved,
                            &mut segment,
                            &mut emit,
                            &mut pending_error,
                        );
                    }
                    if status["state"] != "running" {
                        ensure!(!stopping, "已停止");
                        ensure!(status["state"] == "done", "Alma 回复中断，请核对话题记录");
                        let reply =
                            reply_for(&snapshot, turn.request_id, &saved, tid, summary_enabled)
                                .context("Alma 请求状态未明，请核对话题记录")?;
                        if let Some(error) = pending_error {
                            return Err(error);
                        }
                        return Ok(reply);
                    }
                    accepted = !assistant_rows(&snapshot, turn.request_id).is_empty()
                        || snapshot["messages"].as_array().is_some_and(|rows| {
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
                    if let Some(label) = stream.analysis_step(kind, data) {
                        step(label);
                        deadline
                            .as_mut()
                            .reset(tokio::time::Instant::now() + Duration::from_secs(900));
                    }
                }
                "message_added" if data["message"]["role"] == "user" => {
                    if acknowledge_steer(
                        data,
                        &mut awaiting,
                        &mut stream,
                        tid,
                        &mut saved,
                        &mut segment,
                        &mut emit,
                        &mut pending_error,
                    ) {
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
                    for row in assistant_rows(&snapshot, turn.request_id).into_iter().take(
                        assistant_rows(&snapshot, turn.request_id)
                            .len()
                            .saturating_sub(1),
                    ) {
                        let Some(id) = message_id(row) else {
                            continue;
                        };
                        let id = normalized_message_id(id, tid);
                        let parts = row["message"]["parts"]
                            .as_array()
                            .cloned()
                            .unwrap_or_default();
                        let text = text_of(&parts);
                        if !text.is_empty() && saved.insert(id.clone()) {
                            segment(&id, &text)?;
                        }
                    }
                    let mut reply =
                        reply_for(&snapshot, turn.request_id, &saved, tid, summary_enabled)
                            .context("Alma 未保存本轮回复")?;
                    reply.usage = data["usage"].clone();
                    stream.render(&reply.parts, summary_enabled, true, &mut emit);
                    if let Some(error) = pending_error {
                        return Err(error);
                    }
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
                                data["messageId"]
                                    .as_str()
                                    .is_some_and(|id| message_matches(m, id))
                            })
                        }) {
                            stream.update(base);
                        }
                    }
                }
                _ => continue,
            }
            let parts = stream.parts.clone();
            if stream.render(&parts, summary_enabled, false, &mut emit) {
                deadline
                    .as_mut()
                    .reset(tokio::time::Instant::now() + Duration::from_secs(900));
            }
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[tokio::test]
    async fn interleaved_analysis_reports_each_kind_once_and_keeps_failures() -> Result<()> {
        let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await?;
        let client = Client::new(listener.local_addr()?.port())?;
        let server = tokio::spawn(async move {
            for _ in 0..2 {
                let (socket, _) = listener.accept().await?;
                let mut ws = tokio_tungstenite::accept_async(socket).await?;
                ws.next().await.context("missing request")??;
                for (kind, stage, message) in [
                    ("skill_analysis_progress", "analyzing", ""),
                    ("tool_analysis_progress", "analyzing", ""),
                    ("skill_analysis_progress", "selecting", ""),
                    ("tool_analysis_progress", "selecting", ""),
                    ("skill_analysis_progress", "ready", "Skill analysis failed"),
                    ("tool_analysis_progress", "ready", "Tool analysis timed out"),
                    ("generation_error", "", ""),
                ] {
                    let event = json!({"type":kind, "data":{
                        "threadId":"thread", "stage":stage, "message":message, "error":"test end"
                    }});
                    ws.send(Message::text(event.to_string())).await?;
                }
            }
            Ok::<_, anyhow::Error>(())
        });
        for request_id in ["first", "next"] {
            let turn = Turn {
                thread_id: "thread",
                request_id,
                parts: vec![],
                context: "",
                reasoning: None,
                tools: vec![],
                servers: vec![],
                user_tools: vec![],
            };
            let mut steps = Vec::new();
            let result = client
                .generate(
                    turn,
                    CancellationToken::new(),
                    |_, _, _| {},
                    |s| steps.push(s.to_owned()),
                )
                .await;
            assert!(result.unwrap_err().to_string().contains("test end"));
            assert_eq!(
                steps,
                [
                    "正在判断需要哪些技能",
                    "正在判断需要哪些工具",
                    "技能分析失败",
                    "工具分析超时"
                ]
            );
        }
        server.await??;
        Ok(())
    }

    #[test]
    fn steer_without_a_new_reply_does_not_reuse_previous_assistant() {
        let snapshot = json!({"messages":[
            {"message":{"role":"user"},"metadata":{"optimisticId":"request"}},
            {"id":"thread--a","message":{"role":"assistant","parts":[{"type":"text","text":"前一段"}]}},
            {"message":{"role":"user"},"metadata":{"steering":true,"optimisticId":"s1"}}
        ]});
        assert!(reply_for(&snapshot, "request", &HashSet::new(), "thread", true).is_none());
    }

    #[test]
    fn enabled_reasoning_is_streamed_as_thinking() {
        let parts = vec![
            json!({"type":"reasoning","text":"Private model output"}),
            json!({"type":"text","text":"Answer in English."}),
        ];
        let mut stream = Stream::default();
        let mut emitted = Vec::new();
        let mut emit = |text: &str, thinking: &str, reset| {
            emitted.push((text.to_owned(), thinking.to_owned(), reset));
        };
        stream.render(&parts[..1], true, true, &mut emit);
        stream.render(&parts, true, true, &mut emit);
        assert_eq!(
            emitted,
            [
                ("".into(), "Private model output".into(), false),
                ("Answer in English.".into(), String::new(), false),
            ]
        );
    }

    #[test]
    fn separates_reasoning_and_text_parts() {
        let parts = vec![
            json!({"type":"reasoning","text":"先分析"}),
            json!({"type":"text","text":"最终答案"}),
        ];
        assert_eq!(text_of(&parts), "最终答案");
        // Raw provider reasoning is available for the enabled thinking timeline.
        assert_eq!(private_reasoning_of(&parts), "先分析");
    }

    #[test]
    fn stream_render_drops_ambiguous_reasoning() {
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
        stream.render(&parts, false, true, &mut |text, reasoning, _reset| {
            body.push_str(text);
            thinking.push_str(reasoning);
        });
        assert_eq!(body, "正文");
        assert_eq!(thinking, "");
    }

    #[test]
    fn explicit_chinese_public_summary_is_extracted_once() {
        let (body, summary) = split_public_summary("【处理说明】已核对本轮工具回执\n正文", true);
        assert_eq!((body, summary), ("正文", "已核对本轮工具回执"));
        assert_eq!(
            split_public_summary("【处理说明】English\nAnswer", true),
            ("【处理说明】English\nAnswer", "")
        );
        assert_eq!(
            split_public_summary("【处理说明】已核对\n正文", false),
            ("【处理说明】已核对\n正文", "")
        );
    }

    #[test]
    fn public_markdown_summary_is_identical_in_stream_and_history() {
        let parts = vec![
            json!({"type":"reasoning","text":"private chain of thought"}),
            json!({"type":"text","text":"【处理说明】已核对 **3 个账号**，见 `回执`\n最终结论： [查看明细](https://example.invalid/detail)"}),
        ];
        let raw = text_of(&parts);
        let historical = split_public_summary(&raw, true);
        let mut stream = Stream::default();
        let mut emitted = Vec::new();
        stream.render(&parts, true, true, &mut |text, summary, reset| {
            emitted.push((text.to_owned(), summary.to_owned(), reset));
        });
        assert_eq!(
            historical,
            (
                "最终结论： [查看明细](https://example.invalid/detail)",
                "已核对 **3 个账号**，见 `回执`",
            )
        );
        assert_eq!(
            emitted,
            vec![(
                historical.0.to_owned(),
                "private chain of thought已核对 **3 个账号**，见 `回执`".to_owned(),
                false
            )]
        );
    }
}
