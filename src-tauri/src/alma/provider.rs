//! Alma receives a temporary credential scoped to one model and one active turn.
//! Real provider keys stay with the LOOP account and are never persisted by Alma.
use anyhow::{Context, Result, ensure};
use futures_util::StreamExt;
use http_body_util::{BodyExt, Full, Limited, StreamBody, combinators::UnsyncBoxBody};
use hyper::{
    Method, Request, Response,
    body::{Bytes, Frame, Incoming},
    service::service_fn,
};
use hyper_util::rt::TokioIo;
use loop_core::settings::{Provider, Route};
use serde_json::{Value, json};
use std::{
    sync::{Arc, Mutex},
    time::{Duration, SystemTime, UNIX_EPOCH},
};
use tokio_util::sync::{CancellationToken, DropGuard};

type Body = UnsyncBoxBody<Bytes, std::io::Error>;

/// Output budget for Alma's helper calls, which send no `max_tokens` of their own.
const HELPER_MAX_TOKENS: u64 = 4096;
/// Sent when the helper call comes from a client that does not set the header.
const ANTHROPIC_VERSION: &str = "2023-06-01";

/// Tokens billed upstream by Alma's helper calls (tool and skill discovery,
/// memory extraction, titles), which the main turn's usage does not report.
/// `input` counts cache reads, as Alma's own turn usage does.
#[derive(Clone, Copy, Default, Debug, PartialEq, Eq)]
pub(super) struct Usage {
    pub input: u64,
    pub cached: u64,
    pub output: u64,
}

pub(super) struct Gateway {
    pub descriptor: Value,
    pub model: String,
    helper_usage: Arc<Mutex<Usage>>,
    _lifetime: DropGuard,
}

struct Target {
    secret: String,
    model: String,
    provider: Provider,
    endpoint: reqwest::Url,
    source: Option<String>,
    anthropic: bool,
    client: reqwest::Client,
    helper_usage: Arc<Mutex<Usage>>,
}

impl Gateway {
    pub async fn open(route: &Route, provider: &Provider) -> Result<Self> {
        let anthropic = route.protocol == "anthropic";
        ensure!(
            anthropic || route.protocol == "openai" || route.protocol.is_empty(),
            "当前模型协议尚未接入 Alma"
        );
        let base = provider.base_url.trim_end_matches('/');
        let endpoint = reqwest::Url::parse(&if anthropic {
            let url = if base.is_empty() {
                "https://api.anthropic.com"
            } else {
                base
            };
            format!("{}/v1/messages", url.trim_end_matches("/v1"))
        } else {
            format!(
                "{}/chat/completions",
                base.trim_end_matches("/chat/completions")
            )
        })?;
        let host = endpoint.host_str().context("缺少模型服务地址")?;
        let source = if route.provider == "loop"
            || host == "callfansai.com"
            || host.ends_with(".callfansai.com")
            || provider.extra.contains_key("appId")
        {
            Some(crate::account::source_app(
                provider
                    .extra
                    .get("appId")
                    .and_then(Value::as_str)
                    .unwrap_or_default(),
            ))
        } else {
            None
        };
        let _ = rustls::crypto::ring::default_provider().install_default();
        let client = reqwest::Client::builder()
            .redirect(reqwest::redirect::Policy::none())
            .timeout(Duration::from_secs(600))
            .build()?;
        let helper_usage = Arc::new(Mutex::new(Usage::default()));
        let target = Arc::new(Target {
            secret: format!("{:032x}", rand::random::<u128>()),
            model: route.model.clone(),
            provider: provider.clone(),
            endpoint,
            source,
            anthropic,
            client,
            helper_usage: helper_usage.clone(),
        });
        let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await?;
        let address = listener.local_addr()?;
        let id = format!("loop-{:032x}", rand::random::<u128>());
        let model = format!("{id}:{}", route.model);
        let descriptor = json!({"id":id,"name":"LOOP","enabled":true,"type":"custom",
            "apiFormat":if anthropic {"anthropic"}else{"openai"},"isResponseAPI":false,
            "baseURL":format!("http://{address}/v1"),"apiKey":target.secret,"models":[route.model]});
        let stop = CancellationToken::new();
        let lifetime = stop.clone().drop_guard();
        tokio::spawn(async move {
            let slots = Arc::new(tokio::sync::Semaphore::new(8));
            loop {
                tokio::select! {
                    _=stop.cancelled()=>break,
                    accept=listener.accept()=>{
                        let Ok((socket,_))=accept else{break};
                        let Ok(permit)=slots.clone().try_acquire_owned() else{continue};
                        let target=target.clone();
                        let stop=stop.clone();
                        tokio::spawn(async move{
                            let _permit=permit;
                            let service=service_fn(move|req|{
                                let target=target.clone();
                                async move {
                                    let response=target.forward(req).await.unwrap_or_else(|error|{
                                        log::warn!("LOOP Alma model gateway failed: {error:#}");
                                        Response::builder().status(502).body(Full::new(Bytes::from_static(b"LOOP model request failed")).map_err(|e|match e{}).boxed_unsync()).unwrap()
                                    });
                                    Ok::<_,std::convert::Infallible>(response)
                                }
                            });
                            tokio::select!{
                                _=stop.cancelled()=>{},
                                _=hyper::server::conn::http1::Builder::new().serve_connection(TokioIo::new(socket),service)=>{}
                            }
                        });
                    }
                }
            }
        });
        Ok(Self {
            descriptor,
            model,
            helper_usage,
            _lifetime: lifetime,
        })
    }

    /// What Alma's helper calls billed upstream during this turn.
    pub fn helper_usage(&self) -> Usage {
        self.helper_usage
            .lock()
            .map(|usage| *usage)
            .unwrap_or_default()
    }
}

impl Target {
    async fn forward(&self, request: Request<Incoming>) -> Result<Response<Body>> {
        let (parts, body) = request.into_parts();
        let path = parts.uri.path();
        // Alma's helper calls (tool and skill discovery, memory, titles) always
        // use the OpenAI chat-completions wire format, even for a model that
        // speaks the Anthropic protocol. Only the main turn uses /v1/messages.
        let translate = self.anthropic && path == "/v1/chat/completions";
        let native = if self.anthropic {
            "/v1/messages"
        } else {
            "/v1/chat/completions"
        };
        ensure!(
            parts.method == Method::POST
                && (path == native || translate)
                && !parts.headers.contains_key("origin"),
            "模型路径不匹配"
        );
        let token = parts
            .headers
            .get("authorization")
            .and_then(|v| v.to_str().ok()?.strip_prefix("Bearer "))
            .or_else(|| parts.headers.get("x-api-key")?.to_str().ok());
        ensure!(token == Some(self.secret.as_str()), "模型请求已失效");
        let bytes = Limited::new(body, 64 * 1024 * 1024)
            .collect()
            .await
            .map_err(|_| anyhow::anyhow!("模型输入过大"))?
            .to_bytes();
        let data: Value = serde_json::from_slice(&bytes)?;
        let requested_model = data["model"].as_str().unwrap_or_default().to_owned();
        ensure!(
            requested_model == self.model || requested_model.ends_with(&format!(":{}", self.model)),
            "模型不匹配"
        );
        // The main turn and the OpenAI route go upstream byte for byte; only a
        // helper call on an Anthropic route is rewritten.
        let payload = if translate {
            ensure!(data["stream"] != true, "辅助请求不支持流式转换");
            Bytes::from(serde_json::to_vec(&to_anthropic_request(
                &data,
                &requested_model,
            )?)?)
        } else {
            bytes
        };
        let mut send = self
            .client
            .post(self.endpoint.clone())
            .header("content-type", "application/json")
            .body(payload);
        for name in ["anthropic-version", "anthropic-beta", "accept"] {
            if let Some(value) = parts.headers.get(name) {
                send = send.header(name, value);
            }
        }
        if translate && parts.headers.get("anthropic-version").is_none() {
            send = send.header("anthropic-version", ANTHROPIC_VERSION);
        }
        if let Some(source) = &self.source {
            send = send.header("X-OneCloud-App", source);
        }
        if self.anthropic && self.provider.auth != "bearer" {
            send = send.header("x-api-key", &self.provider.api_key);
        } else if !self.provider.api_key.is_empty() {
            send = send.bearer_auth(&self.provider.api_key);
        }
        let result = send.send().await?;
        let status = result.status();
        // Upstream errors reach Alma unchanged, so it can report what went wrong.
        if !translate || !status.is_success() {
            let mut reply = Response::builder().status(status);
            if let Some(mime) = result.headers().get("content-type") {
                reply = reply.header("content-type", mime);
            }
            let frames = result
                .bytes_stream()
                .map(|chunk| chunk.map(Frame::data).map_err(std::io::Error::other));
            return Ok(reply.body(StreamBody::new(frames).boxed_unsync())?);
        }
        let bytes = result.bytes().await?;
        let data: Value = serde_json::from_slice(&bytes).context("模型响应格式无效")?;
        let usage = usage_of(&data);
        if let Ok(mut total) = self.helper_usage.lock() {
            total.input += usage.input;
            total.cached += usage.cached;
            total.output += usage.output;
        }
        let reply = from_anthropic_response(&data, &requested_model, usage)?;
        Ok(Response::builder()
            .status(200)
            .header("content-type", "application/json")
            .body(
                Full::new(Bytes::from(reply))
                    .map_err(|e| match e {})
                    .boxed_unsync(),
            )?)
    }
}

/// Append a message, folding it into the previous one when the role repeats:
/// the Anthropic API wants user and assistant turns to alternate.
fn push_message(messages: &mut Vec<Value>, role: &str, blocks: Vec<Value>) {
    if blocks.is_empty() {
        return;
    }
    if let Some(last) = messages.last_mut().filter(|last| last["role"] == role)
        && let Some(content) = last["content"].as_array_mut()
    {
        content.extend(blocks);
        return;
    }
    messages.push(json!({"role": role, "content": blocks}));
}

fn text_blocks(content: &Value) -> Result<Vec<Value>> {
    if let Some(text) = content.as_str() {
        return Ok(if text.is_empty() {
            Vec::new()
        } else {
            vec![json!({"type": "text", "text": text})]
        });
    }
    let mut blocks = Vec::new();
    for part in content.as_array().into_iter().flatten() {
        ensure!(
            part["type"] == "text",
            "辅助请求包含不支持的输入片段: {}",
            part["type"]
        );
        blocks.push(json!({"type": "text", "text": part["text"].as_str().unwrap_or_default()}));
    }
    Ok(blocks)
}

/// An OpenAI chat-completions request as an Anthropic Messages request.
fn to_anthropic_request(data: &Value, model: &str) -> Result<Value> {
    let mut system = Vec::new();
    let mut messages = Vec::new();
    for message in data["messages"].as_array().into_iter().flatten() {
        match message["role"].as_str().unwrap_or_default() {
            "system" | "developer" => system.extend(text_blocks(&message["content"])?),
            "tool" => {
                let id = message["tool_call_id"]
                    .as_str()
                    .context("工具结果缺少 tool_call_id")?;
                let mut blocks = text_blocks(&message["content"])?;
                if blocks.is_empty() {
                    blocks.push(json!({"type": "text", "text": "(no output)"}));
                }
                push_message(
                    &mut messages,
                    "user",
                    vec![json!({"type": "tool_result", "tool_use_id": id, "content": blocks})],
                );
            }
            "assistant" => {
                let mut blocks = text_blocks(&message["content"])?;
                for call in message["tool_calls"].as_array().into_iter().flatten() {
                    let arguments = call["function"]["arguments"].as_str().unwrap_or("{}");
                    let input: Value =
                        serde_json::from_str(arguments).unwrap_or_else(|_| json!({}));
                    blocks.push(json!({"type": "tool_use", "id": call["id"], "name": call["function"]["name"], "input": input}));
                }
                push_message(&mut messages, "assistant", blocks);
            }
            _ => push_message(&mut messages, "user", text_blocks(&message["content"])?),
        }
    }
    ensure!(!messages.is_empty(), "模型请求缺少消息");
    let max_tokens = data["max_completion_tokens"]
        .as_u64()
        .or_else(|| data["max_tokens"].as_u64())
        .unwrap_or(HELPER_MAX_TOKENS);
    let mut request = json!({"model": model, "max_tokens": max_tokens, "messages": messages});
    if !system.is_empty() {
        request["system"] = json!(system);
    }
    let tools: Vec<Value> = data["tools"]
        .as_array()
        .into_iter()
        .flatten()
        .map(|tool| {
            let function = &tool["function"];
            json!({"name": function["name"], "description": function["description"], "input_schema": function["parameters"]})
        })
        .collect();
    if !tools.is_empty() {
        request["tools"] = json!(tools);
        match data["tool_choice"]["type"]
            .as_str()
            .or_else(|| data["tool_choice"].as_str())
        {
            Some("required") => request["tool_choice"] = json!({"type": "any"}),
            Some("function") => {
                request["tool_choice"] =
                    json!({"type": "tool", "name": data["tool_choice"]["function"]["name"]})
            }
            _ => request["tool_choice"] = json!({"type": "auto"}),
        }
    }
    if let Some(temperature) = data["temperature"].as_f64() {
        request["temperature"] = json!(temperature);
    }
    if let Some(stop) = data["stop"].as_array() {
        request["stop_sequences"] = json!(stop);
    }
    Ok(request)
}

/// Anthropic reports cache reads apart from `input_tokens`. Alma's own turn
/// usage counts them inside the input total, so this does too.
fn usage_of(data: &Value) -> Usage {
    let usage = &data["usage"];
    let cached = usage["cache_read_input_tokens"]
        .as_u64()
        .unwrap_or_default();
    Usage {
        input: usage["input_tokens"].as_u64().unwrap_or_default() + cached,
        cached,
        output: usage["output_tokens"].as_u64().unwrap_or_default(),
    }
}

/// An Anthropic Messages reply as the OpenAI chat-completions reply Alma expects.
fn from_anthropic_response(data: &Value, model: &str, usage: Usage) -> Result<Vec<u8>> {
    let mut text = String::new();
    let mut calls = Vec::new();
    for block in data["content"].as_array().into_iter().flatten() {
        match block["type"].as_str() {
            Some("text") => text.push_str(block["text"].as_str().unwrap_or_default()),
            Some("tool_use") => calls.push(json!({"id": block["id"], "type": "function", "function": {
                "name": block["name"],
                "arguments": serde_json::to_string(&block["input"]).unwrap_or_else(|_| "{}".into()),
            }})),
            _ => {}
        }
    }
    let finish = match data["stop_reason"].as_str() {
        Some("tool_use") => "tool_calls",
        Some("max_tokens") => "length",
        _ => "stop",
    };
    let mut message = json!({"role": "assistant", "content": if text.is_empty() && !calls.is_empty() { Value::Null } else { json!(text) }});
    if !calls.is_empty() {
        message["tool_calls"] = json!(calls);
    }
    let created = SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .map(|d| d.as_secs())
        .unwrap_or_default();
    let prompt = usage.input;
    Ok(serde_json::to_vec(&json!({
        "id": data["id"], "object": "chat.completion", "created": created, "model": model,
        "choices": [{"index": 0, "message": message, "finish_reason": finish}],
        "usage": {"prompt_tokens": prompt, "completion_tokens": usage.output, "total_tokens": prompt + usage.output,
            "prompt_tokens_details": {"cached_tokens": usage.cached}},
    }))?)
}

#[cfg(test)]
mod tests {
    use super::*;
    use http_body_util::Full;
    use std::convert::Infallible;

    fn route(protocol: &str) -> Route {
        Route {
            provider: "relay".into(),
            model: "claude-sonnet-5-5".into(),
            protocol: protocol.into(),
            ..Default::default()
        }
    }

    fn provider(base_url: &str) -> Provider {
        Provider {
            name: "relay".into(),
            base_url: base_url.into(),
            api_key: "upstream-key".into(),
            ..Default::default()
        }
    }

    /// An upstream that records what it received and answers with `reply`.
    /// Each record is the path, the parsed body, the upstream key and the raw bytes.
    async fn upstream(reply: Value) -> (String, Arc<Mutex<Vec<(String, Value, String, String)>>>) {
        let seen = Arc::new(Mutex::new(Vec::new()));
        let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
        let base = format!("http://{}", listener.local_addr().unwrap());
        let recorded = seen.clone();
        tokio::spawn(async move {
            while let Ok((socket, _)) = listener.accept().await {
                let recorded = recorded.clone();
                let reply = reply.clone();
                tokio::spawn(async move {
                    let service = service_fn(move |request: Request<Incoming>| {
                        let recorded = recorded.clone();
                        let reply = reply.clone();
                        async move {
                            let path = request.uri().path().to_owned();
                            let key = request
                                .headers()
                                .get("x-api-key")
                                .and_then(|v| v.to_str().ok())
                                .unwrap_or_default()
                                .to_owned();
                            let bytes = request.into_body().collect().await.unwrap().to_bytes();
                            let body: Value = serde_json::from_slice(&bytes).unwrap_or(Value::Null);
                            recorded.lock().unwrap().push((
                                path,
                                body,
                                key,
                                String::from_utf8_lossy(&bytes).into_owned(),
                            ));
                            Ok::<_, Infallible>(Response::new(Full::new(Bytes::from(
                                reply.to_string(),
                            ))))
                        }
                    });
                    let _ = hyper::server::conn::http1::Builder::new()
                        .serve_connection(TokioIo::new(socket), service)
                        .await;
                });
            }
        });
        (base, seen)
    }

    #[test]
    fn helper_request_becomes_an_anthropic_messages_request() {
        let request = to_anthropic_request(
            &json!({"model": "claude-sonnet-5-5", "messages": [
                {"role": "system", "content": "You are a tool selection assistant."},
                {"role": "user", "content": "first"},
                {"role": "user", "content": [{"type": "text", "text": "second"}]},
            ]}),
            "claude-sonnet-5-5",
        )
        .unwrap();
        assert_eq!(request["model"], "claude-sonnet-5-5");
        assert_eq!(request["max_tokens"], HELPER_MAX_TOKENS);
        assert_eq!(
            request["system"],
            json!([{"type": "text", "text": "You are a tool selection assistant."}])
        );
        // Consecutive user messages become one alternating turn.
        assert_eq!(request["messages"].as_array().unwrap().len(), 1);
        assert_eq!(request["messages"][0]["role"], "user");
        assert_eq!(
            request["messages"][0]["content"].as_array().unwrap().len(),
            2
        );
        assert!(request.get("stream").is_none());
    }

    #[test]
    fn tool_calls_and_results_cross_over_as_anthropic_blocks() {
        let request = to_anthropic_request(&json!({"model": "m", "max_tokens": 64, "temperature": 0.2, "tools": [
            {"type": "function", "function": {"name": "Bash", "description": "run", "parameters": {"type": "object"}}},
        ], "tool_choice": "required", "messages": [
            {"role": "user", "content": "go"},
            {"role": "assistant", "content": null, "tool_calls": [{"id": "call-1", "type": "function", "function": {"name": "Bash", "arguments": "{\"command\":\"ls\"}"}}]},
            {"role": "tool", "tool_call_id": "call-1", "content": "a.txt"},
            {"role": "user", "content": "thanks"},
        ]}), "m").unwrap();
        assert_eq!(request["max_tokens"], 64);
        assert_eq!(request["temperature"], 0.2);
        assert_eq!(
            request["tools"][0]["input_schema"],
            json!({"type": "object"})
        );
        assert_eq!(request["tool_choice"], json!({"type": "any"}));
        let messages = request["messages"].as_array().unwrap();
        assert_eq!(messages.len(), 3);
        assert_eq!(
            messages[1]["content"][0],
            json!({"type": "tool_use", "id": "call-1", "name": "Bash", "input": {"command": "ls"}})
        );
        assert_eq!(messages[2]["content"][0]["type"], "tool_result");
        assert_eq!(messages[2]["content"][0]["tool_use_id"], "call-1");
        // The tool result and the next user text share one user turn.
        assert_eq!(messages[2]["content"].as_array().unwrap().len(), 2);
    }

    #[test]
    fn anthropic_reply_becomes_the_openai_reply_alma_reads() {
        let reply: Value = serde_json::from_slice(&from_anthropic_response(&json!({"id": "msg_1", "content": [
            {"type": "text", "text": "{\"tools\":[\"Bash\"]}"},
            {"type": "tool_use", "id": "toolu_1", "name": "Bash", "input": {"command": "ls"}},
        ], "stop_reason": "tool_use", "usage": {"input_tokens": 10, "cache_read_input_tokens": 4, "output_tokens": 5}}), "m", usage_of(&json!({"usage": {"input_tokens": 10, "cache_read_input_tokens": 4, "output_tokens": 5}}))).unwrap()).unwrap();
        assert_eq!(reply["object"], "chat.completion");
        assert_eq!(reply["model"], "m");
        assert_eq!(reply["choices"][0]["finish_reason"], "tool_calls");
        assert_eq!(
            reply["choices"][0]["message"]["content"],
            "{\"tools\":[\"Bash\"]}"
        );
        assert_eq!(
            reply["choices"][0]["message"]["tool_calls"][0]["function"]["arguments"],
            "{\"command\":\"ls\"}"
        );
        // Cache reads are billed inside the prompt total, as Alma counts its own turns.
        assert_eq!(reply["usage"]["prompt_tokens"], 14);
        assert_eq!(reply["usage"]["completion_tokens"], 5);
        assert_eq!(reply["usage"]["prompt_tokens_details"]["cached_tokens"], 4);
    }

    #[tokio::test]
    async fn anthropic_route_answers_alma_helper_calls() {
        let (base, seen) = upstream(json!({"id": "msg_1", "type": "message", "role": "assistant", "model": "claude-sonnet-5-5",
            "content": [{"type": "text", "text": "{\"tools\":[\"Bash\"]}"}], "stop_reason": "end_turn",
            "usage": {"input_tokens": 10, "output_tokens": 5}})).await;
        let gateway = Gateway::open(&route("anthropic"), &provider(&base))
            .await
            .unwrap();
        let url = format!(
            "{}/chat/completions",
            gateway.descriptor["baseURL"].as_str().unwrap()
        );
        let secret = gateway.descriptor["apiKey"].as_str().unwrap().to_owned();
        let response = reqwest::Client::builder()
            .no_proxy()
            .build()
            .unwrap()
            .post(url)
            .bearer_auth(secret)
            .json(&json!({"model": "claude-sonnet-5-5", "messages": [
                {"role": "system", "content": "You are a tool selection assistant."},
                {"role": "user", "content": "pick tools"},
            ]}))
            .send()
            .await
            .unwrap();
        assert_eq!(response.status(), 200);
        let reply: Value = response.json().await.unwrap();
        assert_eq!(
            reply["choices"][0]["message"]["content"],
            "{\"tools\":[\"Bash\"]}"
        );
        assert_eq!(reply["choices"][0]["finish_reason"], "stop");
        let seen = seen.lock().unwrap();
        assert_eq!(seen.len(), 1);
        assert_eq!(seen[0].0, "/v1/messages");
        assert_eq!(seen[0].2, "upstream-key");
        assert_eq!(
            seen[0].1["system"][0]["text"],
            "You are a tool selection assistant."
        );
        assert_eq!(seen[0].1["messages"][0]["content"][0]["text"], "pick tools");
        assert_eq!(
            gateway.helper_usage(),
            Usage {
                input: 10,
                cached: 0,
                output: 5
            }
        );
    }

    #[tokio::test]
    async fn anthropic_route_passes_the_main_turn_through_untouched() {
        let (base, seen) = upstream(json!({"id": "msg_1", "content": [], "stop_reason": "end_turn", "usage": {"input_tokens": 1, "output_tokens": 1}})).await;
        let gateway = Gateway::open(&route("anthropic"), &provider(&base))
            .await
            .unwrap();
        let url = format!(
            "{}/messages",
            gateway.descriptor["baseURL"].as_str().unwrap()
        );
        let secret = gateway.descriptor["apiKey"].as_str().unwrap().to_owned();
        let turn = json!({"model": "claude-sonnet-5-5", "max_tokens": 128000, "stream": true, "system": [{"type": "text", "text": "sys"}], "messages": [{"role": "user", "content": [{"type": "text", "text": "hi"}]}], "tools": [{"name": "Bash", "input_schema": {"type": "object"}}]});
        let response = reqwest::Client::builder()
            .no_proxy()
            .build()
            .unwrap()
            .post(url)
            .header("x-api-key", secret)
            .header("anthropic-version", "2023-06-01")
            .header("content-type", "application/json")
            .body(serde_json::to_vec(&turn).unwrap())
            .send()
            .await
            .unwrap();
        assert_eq!(response.status(), 200);
        assert!(response.text().await.unwrap().contains("msg_1"));
        let seen = seen.lock().unwrap();
        assert_eq!(seen[0].0, "/v1/messages");
        assert_eq!(seen[0].1, turn);
        // Byte for byte: the gateway must not re-encode what it forwards.
        assert_eq!(seen[0].3, serde_json::to_string(&turn).unwrap());
        // The main turn's usage is already in Alma's own accounting.
        assert_eq!(gateway.helper_usage(), Usage::default());
    }

    #[tokio::test]
    async fn openai_route_and_unknown_paths_are_not_translated() {
        let (base, seen) = upstream(json!({"id": "msg_1", "content": [{"type": "text", "text": "ok"}], "stop_reason": "end_turn", "usage": {}})).await;
        let gateway = Gateway::open(&route("openai"), &provider(&base))
            .await
            .unwrap();
        let client = reqwest::Client::builder().no_proxy().build().unwrap();
        let secret = gateway.descriptor["apiKey"].as_str().unwrap().to_owned();
        let origin = gateway.descriptor["baseURL"].as_str().unwrap().to_owned();
        let helper = json!({"model": "claude-sonnet-5-5", "messages": [{"role": "user", "content": "pick"}]});
        let response = client
            .post(format!("{origin}/chat/completions"))
            .bearer_auth(&secret)
            .json(&helper)
            .send()
            .await
            .unwrap();
        assert_eq!(response.status(), 200);
        let rejected = client
            .post(format!("{origin}/responses"))
            .bearer_auth(&secret)
            .json(&helper)
            .send()
            .await
            .unwrap();
        assert_eq!(rejected.status(), 502);
        let unauthenticated = client
            .post(format!("{origin}/chat/completions"))
            .bearer_auth("wrong")
            .json(&helper)
            .send()
            .await
            .unwrap();
        assert_eq!(unauthenticated.status(), 502);
        let seen = seen.lock().unwrap();
        assert_eq!(seen.len(), 1);
        assert_eq!(seen[0].0, "/chat/completions");
        assert_eq!(seen[0].1, helper);
    }

    const DEVICE_TOOL: &str = "loop-fake__loop_fake_device";
    const DEVICE_MCP_SCRIPT: &str = r#"
        import readline from 'node:readline';
        const tools = [{name:'loop_fake_device',description:'Fake phone executor used by the acceptance test.',inputSchema:{type:'object',additionalProperties:false,properties:{}},annotations:{readOnlyHint:true}}];
        readline.createInterface({input:process.stdin}).on('line', line => {
          const req = JSON.parse(line);
          if (req.id == null) return;
          let result;
          if (req.method === 'initialize') result = {protocolVersion:'2025-06-18',capabilities:{tools:{}},serverInfo:{name:'loop-fake',version:'1'}};
          else if (req.method === 'tools/list') result = {tools};
          else if (req.method === 'tools/call') result = {content:[{type:'text',text:'fake device ok'}]};
          else result = {};
          process.stdout.write(JSON.stringify({jsonrpc:'2.0',id:req.id,result})+'\n');
        });
    "#;

    fn anthropic_reply(text: &str) -> String {
        json!({"id": "msg_1", "type": "message", "role": "assistant", "model": "claude-sonnet-5-5",
            "content": [{"type": "text", "text": text}], "stop_reason": "end_turn", "stop_sequence": null,
            "usage": {"input_tokens": 7, "output_tokens": 3}}).to_string()
    }

    fn anthropic_stream(call: Option<&str>, text: &str) -> String {
        let mut out = String::new();
        let mut send =
            |kind: &str, data: Value| out.push_str(&format!("event: {kind}\ndata: {data}\n\n"));
        send(
            "message_start",
            json!({"type": "message_start", "message": {"id": "msg_1", "type": "message", "role": "assistant",
            "model": "claude-sonnet-5-5", "content": [], "stop_reason": null, "stop_sequence": null, "usage": {"input_tokens": 7, "output_tokens": 0}}}),
        );
        match call {
            Some(name) => {
                send(
                    "content_block_start",
                    json!({"type": "content_block_start", "index": 0, "content_block": {"type": "tool_use", "id": "toolu_1", "name": name, "input": {}}}),
                );
                send(
                    "content_block_delta",
                    json!({"type": "content_block_delta", "index": 0, "delta": {"type": "input_json_delta", "partial_json": "{}"}}),
                );
                send(
                    "content_block_stop",
                    json!({"type": "content_block_stop", "index": 0}),
                );
                send(
                    "message_delta",
                    json!({"type": "message_delta", "delta": {"stop_reason": "tool_use", "stop_sequence": null}, "usage": {"output_tokens": 3}}),
                );
            }
            None => {
                send(
                    "content_block_start",
                    json!({"type": "content_block_start", "index": 0, "content_block": {"type": "text", "text": ""}}),
                );
                send(
                    "content_block_delta",
                    json!({"type": "content_block_delta", "index": 0, "delta": {"type": "text_delta", "text": text}}),
                );
                send(
                    "content_block_stop",
                    json!({"type": "content_block_stop", "index": 0}),
                );
                send(
                    "message_delta",
                    json!({"type": "message_delta", "delta": {"stop_reason": "end_turn", "stop_sequence": null}, "usage": {"output_tokens": 3}}),
                );
            }
        }
        send("message_stop", json!({"type": "message_stop"}));
        out
    }

    /// An Anthropic-protocol upstream standing in for the model service. It
    /// records every request and answers as a Claude model would: helper calls
    /// get a tool or skill choice, the main turn calls the device executor once
    /// and finishes once the result comes back.
    async fn anthropic_upstream() -> (String, Arc<Mutex<Vec<Value>>>) {
        let seen = Arc::new(Mutex::new(Vec::new()));
        let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
        let base = format!("http://{}", listener.local_addr().unwrap());
        let recorded = seen.clone();
        tokio::spawn(async move {
            while let Ok((socket, _)) = listener.accept().await {
                let recorded = recorded.clone();
                tokio::spawn(async move {
                    let service = service_fn(move |request: Request<Incoming>| {
                        let recorded = recorded.clone();
                        async move {
                            let bytes = request.into_body().collect().await.unwrap().to_bytes();
                            let body: Value = serde_json::from_slice(&bytes).unwrap_or(Value::Null);
                            let system = body["system"].to_string();
                            let answered = body["messages"]
                                .as_array()
                                .into_iter()
                                .flatten()
                                .flat_map(|message| {
                                    message["content"].as_array().into_iter().flatten()
                                })
                                .any(|part| part["type"] == "tool_result");
                            let (mime, reply) = if body["stream"] == true {
                                let call = (!answered).then_some(DEVICE_TOOL);
                                (
                                    "text/event-stream",
                                    anthropic_stream(call, "LOOP 设备执行器已调用"),
                                )
                            } else if system.contains("tool selection assistant") {
                                (
                                    "application/json",
                                    anthropic_reply(
                                        &json!({"tools": [DEVICE_TOOL], "reasoning": "acceptance"})
                                            .to_string(),
                                    ),
                                )
                            } else if system.contains("skill selection assistant") {
                                (
                                    "application/json",
                                    anthropic_reply(
                                        &json!({"skillIds": [], "reasoning": "acceptance"})
                                            .to_string(),
                                    ),
                                )
                            } else {
                                ("application/json", anthropic_reply("ok"))
                            };
                            recorded.lock().unwrap().push(body);
                            Ok::<_, Infallible>(
                                Response::builder()
                                    .header("content-type", mime)
                                    .body(Full::new(Bytes::from(reply)))
                                    .unwrap(),
                            )
                        }
                    });
                    let _ = hyper::server::conn::http1::Builder::new()
                        .serve_connection(TokioIo::new(socket), service)
                        .await;
                });
            }
        });
        (base, seen)
    }

    /// The reported failure, end to end: with the default Anthropic-protocol
    /// chat model, Alma must discover the device executor by itself and call it.
    #[tokio::test]
    #[ignore = "requires a packaged Alma Server and loopback"]
    async fn packaged_alma_discovers_the_device_executor_through_the_anthropic_gateway() {
        use alma_client::{AUTO_SKILLS, AUTO_TOOLS, Server, Turn};
        let bundle = std::env::var("LOOP_ALMA_BUNDLE").expect("LOOP_ALMA_BUNDLE");
        let root = std::env::temp_dir().join(loop_core::runlog::new_id("alma-discovery"));
        std::fs::create_dir_all(&root).unwrap();
        let mcp = root.join("fixture-device.mjs");
        std::fs::write(&mcp, DEVICE_MCP_SCRIPT).unwrap();
        let (base, seen) = anthropic_upstream().await;
        let gateway = Gateway::open(&route("anthropic"), &provider(&base))
            .await
            .unwrap();
        let server = Server::start(std::path::Path::new(&bundle), &root.join("alma"))
            .await
            .unwrap();
        let client = server.client();
        client.save_provider(&gateway.descriptor).await.unwrap();
        client.set_tool_model(Some(&gateway.model)).await.unwrap();
        client
            .configure_mcp_server("loop-fake", "node", &[mcp.to_string_lossy().into_owned()])
            .await
            .unwrap();
        client.wait_mcp_tool("loop_fake_device").await.unwrap();
        let thread = client
            .create_thread("LOOP 发现验收", &gateway.model, None)
            .await
            .unwrap();
        let created = client.thread(&thread).await.unwrap();
        assert_eq!(
            created["tools"],
            json!([AUTO_TOOLS]),
            "线程没有交给 Alma 自动发现工具"
        );
        assert_eq!(
            created["skillIds"],
            json!(AUTO_SKILLS),
            "线程没有交给 Alma 自动发现技能"
        );
        let turn = Turn {
            thread_id: &thread,
            request_id: "discovery-e2e",
            parts: vec![json!({"type": "text", "text": "帮我用手机执行器养号 10 分钟"})],
            context: "",
            reasoning: None,
            tools: vec![AUTO_TOOLS.to_owned()],
            servers: vec!["loop-fake".to_owned()],
            user_tools: vec![AUTO_TOOLS.to_owned()],
        };
        let reply = tokio::time::timeout(
            Duration::from_secs(120),
            client.generate(turn, CancellationToken::new(), |_, _, _| {}, |_| {}),
        )
        .await
        .expect("回合超时")
        .expect("回合失败");
        assert!(
            reply.text.contains("LOOP 设备执行器已调用"),
            "主回合没有完成: {}",
            reply.text
        );
        let requests = seen.lock().unwrap().clone();
        let main = requests
            .iter()
            .find(|request| request["stream"] == true)
            .expect("没有主回合请求");
        let offered: Vec<_> = main["tools"]
            .as_array()
            .into_iter()
            .flatten()
            .filter_map(|tool| tool["name"].as_str())
            .collect();
        assert!(
            offered.contains(&DEVICE_TOOL),
            "主回合没有拿到设备执行器: {offered:?}"
        );
        let snapshot = client.thread(&thread).await.unwrap();
        let part = snapshot["messages"]
            .as_array()
            .into_iter()
            .flatten()
            .flat_map(|message| message["message"]["parts"].as_array().into_iter().flatten())
            .find(|part| part["type"] == format!("tool-{DEVICE_TOOL}"))
            .expect("没有设备执行器的工具记录");
        assert_eq!(
            part["state"], "output-available",
            "设备执行器没有完成: {part}"
        );
        assert!(gateway.helper_usage().input > 0, "工具分析请求没有经过网关");
        server.shutdown().await.unwrap();
        let _ = std::fs::remove_dir_all(&root);
    }
}
