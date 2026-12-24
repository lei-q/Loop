//! Feishu PersonalAgent registration, following the public registerApp flow in
//! @larksuiteoapi/node-sdk. Only the QR image goes to the WebView.
use super::*;
use base64::{
    Engine,
    engine::general_purpose::{STANDARD, URL_SAFE_NO_PAD},
};
use flate2::{Compression, write::GzEncoder};
use std::io::Write;

const ENDPOINT: &str = "https://accounts.feishu.cn/oauth/v1/app/registration";
const FAILED: &str = "暂时无法连接飞书，请检查网络后重试。也可展开手动设置。";
const EXPIRED: &str = "二维码已过期，请重新生成。";

#[derive(Default, Serialize)]
pub(super) struct Scan {
    active: bool,
    qr: String,
    error: String,
    #[serde(skip)]
    pub(super) cancel: CancellationToken,
}

fn confirmation(uri: &str, app: &str, history: bool) -> Result<reqwest::Url> {
    let mut url = reqwest::Url::parse(uri)?;
    ensure!(
        url.scheme() == "https"
            && url
                .host_str()
                .is_some_and(|h| h == "feishu.cn" || h.ends_with(".feishu.cn")),
        "unexpected host"
    );
    let mut scopes = vec!["im:message.p2p_msg:readonly", "im:resource"];
    if history {
        scopes.push("im:message:readonly")
    }
    let addons = json!({"preset":false,"scopes":{"tenant":scopes},"events":{"items":{"tenant":["im.message.receive_v1"]}}});
    let mut gz = GzEncoder::new(Vec::new(), Compression::default());
    gz.write_all(&serde_json::to_vec(&addons)?)?;
    let encoded = URL_SAFE_NO_PAD.encode(gz.finish()?);
    {
        let mut query = url.query_pairs_mut();
        query
            .append_pair("from", "sdk")
            .append_pair("tp", "sdk")
            .append_pair("source", "Loop")
            .append_pair("addons", &encoded);
        if app.is_empty() {
            query
                .append_pair("createOnly", "true")
                .append_pair("name", "Loop 创意助手")
                .append_pair("desc", "把你发送的帖子链接和想法收进 Loop 创意橱窗");
        } else {
            query.append_pair("clientID", app);
        }
    }
    Ok(url)
}

impl Inbox {
    pub(super) fn begin_scan(&self, s: &mut State, history: bool) {
        s.scan.cancel.cancel();
        s.scan = Scan {
            active: true,
            ..Default::default()
        };
        let cancel = s.scan.cancel.clone();
        let inbox = self.clone();
        let app = s.config.app.clone();
        tauri::async_runtime::spawn(async move {
            tokio::select! {
                _=cancel.cancelled()=>{},
                result=inbox.register(&app,history,&cancel,ENDPOINT)=>{
                    if let Err(msg)=result {
                        let mut s=inbox.lock();
                        if !cancel.is_cancelled(){
                            s.scan=Scan{error:msg.into(),..Default::default()};
                        }
                    }
                }
            }
        });
    }

    async fn register(
        &self,
        app: &str,
        history: bool,
        cancel: &CancellationToken,
        endpoint: &str,
    ) -> Result<(), &'static str> {
        let _ = rustls::crypto::ring::default_provider().install_default();
        let client = reqwest::Client::builder()
            .timeout(Duration::from_secs(16))
            .redirect(reqwest::redirect::Policy::none())
            .build()
            .map_err(|_| FAILED)?;
        let begin: Value = client
            .post(endpoint)
            .form(&[
                ("action", "begin"),
                ("archetype", "PersonalAgent"),
                ("auth_method", "client_secret"),
                ("request_user_info", "open_id"),
            ])
            .send()
            .await
            .map_err(|_| FAILED)?
            .json()
            .await
            .map_err(|_| FAILED)?;
        let device = begin["device_code"].as_str().ok_or(FAILED)?;
        let link = confirmation(
            begin["verification_uri_complete"].as_str().ok_or(FAILED)?,
            app,
            history,
        )
        .map_err(|_| FAILED)?;
        let svg = crate::account::qr_svg(link.as_str()).map_err(|_| FAILED)?;
        {
            let mut s = self.lock();
            if cancel.is_cancelled() {
                return Ok(());
            }
            s.scan.qr = format!("data:image/svg+xml;base64,{}", STANDARD.encode(svg));
        }
        let mut delay = begin["interval"].as_u64().unwrap_or(5).max(1);
        let ttl = Duration::from_secs(begin["expires_in"].as_u64().unwrap_or(600).min(3600));
        tokio::time::timeout(ttl, async {
            loop {
                tokio::time::sleep(Duration::from_secs(delay.min(600))).await;
                let result: Value = client
                    .post(endpoint)
                    .form(&[("action", "poll"), ("device_code", device)])
                    .send()
                    .await
                    .map_err(|_| FAILED)?
                    .json()
                    .await
                    .map_err(|_| FAILED)?;
                match result["error"].as_str() {
                    Some("authorization_pending") => continue,
                    Some("slow_down") => {
                        delay = delay.saturating_add(5);
                        continue;
                    }
                    Some("access_denied") => {
                        return Err("飞书未批准授权。请确认你有创建应用的权限，或联系企业管理员。");
                    }
                    Some("expired_token") => return Err(EXPIRED),
                    Some(_) => return Err(FAILED),
                    None => {}
                }
                if result["user_info"]["tenant_brand"] == "lark" {
                    return Err("请使用中国大陆版飞书扫码。");
                }
                let id = result["client_id"]
                    .as_str()
                    .filter(|i| i.starts_with("cli_"))
                    .ok_or(FAILED)?;
                let secret = result["client_secret"]
                    .as_str()
                    .filter(|s| !s.is_empty())
                    .ok_or(FAILED)?;
                let owner = result["user_info"]["open_id"].as_str().unwrap_or_default();
                let mut s = self.lock();
                if cancel.is_cancelled() {
                    return Ok(());
                }
                if !app.is_empty() && app != id {
                    return Err("扫码选择的应用和当前机器人不同，原配置已保留。");
                }
                let mut config = s.config.clone();
                config.app = id.into();
                config.secret = secret.into();
                config.history = history;
                if config.chat.is_empty() {
                    config.owner = owner.into()
                }
                self.persist(&config)
                    .map_err(|_| "无法保存配置，请检查工作库目录权限。")?;
                self.activate(&mut s, config);
                return Ok(());
            }
        })
        .await
        .map_err(|_| EXPIRED)?
    }
}

#[test]
fn creative_registration_scope() {
    use std::io::Read;
    let url = confirmation(
        "https://accounts.feishu.cn/authorize?demo=yes",
        "cli_demo",
        false,
    )
    .unwrap();
    let params = url
        .query_pairs()
        .collect::<std::collections::HashMap<_, _>>();
    assert_eq!(params["clientID"], "cli_demo");
    let compressed = URL_SAFE_NO_PAD.decode(params["addons"].as_bytes()).unwrap();
    let mut decoded = String::new();
    flate2::read::GzDecoder::new(&compressed[..])
        .read_to_string(&mut decoded)
        .unwrap();
    let settings: Value = serde_json::from_str(&decoded).unwrap();
    assert_eq!(settings["preset"], false);
    assert_eq!(
        settings["scopes"]["tenant"],
        json!(["im:message.p2p_msg:readonly", "im:resource"])
    );
    assert_eq!(
        settings["events"]["items"]["tenant"],
        json!(["im.message.receive_v1"])
    );
    assert!(
        confirmation("https://accounts.feishu.cn/authorize", "", true)
            .unwrap()
            .as_str()
            .contains("createOnly=true")
    );
}

#[cfg(test)]
mod tests {
    use super::*;
    fn inbox() -> Inbox {
        let store = Arc::new(Store::memory().unwrap());
        Inbox {
            path: std::env::temp_dir().join(format!("loop-reg-{}.json", rand::random::<u64>())),
            core: Gateway::in_process(store.clone()),
            store,
            bus: EventBus::new(),
            state: Default::default(),
        }
    }

    #[tokio::test]
    async fn creative_owner_first_message() {
        let inbox = inbox();
        inbox.lock().config = Config {
            app: "cli_test".into(),
            owner: "ou_owner".into(),
            ..Default::default()
        };
        for (owner, chat) in [("ou_other", "oc_other"), ("ou_owner", "oc_private")] {
            let event = json!({"header":{"app_id":"cli_test","event_type":"im.message.receive_v1"},"event":{
                "sender":{"sender_type":"user","sender_id":{"open_id":owner}},
                "message":{"chat_id":chat,"chat_type":"p2p","message_type":"text","message_id":chat,
                "content":json!({"text":"https://example.org/post 我的第一条创意"}).to_string()}
            }});
            inbox.event(event, &CancellationToken::new()).await.unwrap();
        }
        assert_eq!(inbox.lock().config.chat, "oc_private");
        let rows = inbox.store.ideas().unwrap();
        assert_eq!(rows.len(), 1);
        assert_eq!(rows[0].note, "我的第一条创意");
        std::fs::remove_file(inbox.path).unwrap();
    }

    #[tokio::test]
    #[ignore = "requires the public Feishu QR endpoint, stops before authorization"]
    async fn creative_live_scan_begin() {
        let inbox = inbox();
        let cancel = CancellationToken::new();
        let check = async {
            loop {
                tokio::time::sleep(Duration::from_millis(100)).await;
                if inbox
                    .lock()
                    .scan
                    .qr
                    .starts_with("data:image/svg+xml;base64,")
                {
                    break;
                }
            }
        };
        tokio::select! {
            result=inbox.register("",false,&cancel,ENDPOINT)=>panic!("no QR: {result:?}"),
            _=check=>{},
        }
        assert!(!inbox.path.exists());
    }
}
