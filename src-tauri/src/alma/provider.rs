//! Alma receives a temporary credential scoped to one model and one active turn.
//! Real provider keys stay with the LOOP account and are never persisted by Alma.
use anyhow::{Context, Result, ensure};
use futures_util::StreamExt;
use http_body_util::{BodyExt, Full, Limited, StreamBody, combinators::UnsyncBoxBody};
use hyper::{
    Request, Response,
    body::{Bytes, Frame, Incoming},
    service::service_fn,
};
use hyper_util::rt::TokioIo;
use loop_core::settings::{Provider, Route};
use serde_json::{Value, json};
use std::{sync::Arc, time::Duration};
use tokio_util::sync::{CancellationToken, DropGuard};

type Body = UnsyncBoxBody<Bytes, std::io::Error>;

pub(super) struct Gateway {
    pub descriptor: Value,
    pub model: String,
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
        let target = Arc::new(Target {
            secret: format!("{:032x}", rand::random::<u128>()),
            model: route.model.clone(),
            provider: provider.clone(),
            endpoint,
            source,
            anthropic,
            client,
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
            _lifetime: lifetime,
        })
    }
}

impl Target {
    async fn forward(&self, request: Request<Incoming>) -> Result<Response<Body>> {
        let (parts, body) = request.into_parts();
        let path = if self.anthropic {
            "/v1/messages"
        } else {
            "/v1/chat/completions"
        };
        ensure!(
            parts.method == "POST"
                && parts.uri.path() == path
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
        let requested_model = data["model"].as_str().unwrap_or_default();
        ensure!(
            requested_model == self.model
                || requested_model.ends_with(&format!(":{}", self.model)),
            "模型不匹配"
        );
        let mut send = self
            .client
            .post(self.endpoint.clone())
            .header("content-type", "application/json")
            .body(bytes);
        for name in ["anthropic-version", "anthropic-beta", "accept"] {
            if let Some(value) = parts.headers.get(name) {
                send = send.header(name, value);
            }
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
        let mut reply = Response::builder().status(result.status());
        if let Some(mime) = result.headers().get("content-type") {
            reply = reply.header("content-type", mime);
        }
        let frames = result
            .bytes_stream()
            .map(|chunk| chunk.map(Frame::data).map_err(std::io::Error::other));
        Ok(reply.body(StreamBody::new(frames).boxed_unsync())?)
    }
}
