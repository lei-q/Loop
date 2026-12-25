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
const LARK_ENDPOINT: &str = "https://accounts.larksuite.com/oauth/v1/app/registration";
const FAILED: &str = "暂时无法连接飞书或 Lark，请检查网络后重试。也可展开手动设置。";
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
                .is_some_and(|h| ["feishu.cn", "larksuite.com"]
                    .iter()
                    .any(|root| h == *root || h.ends_with(&format!(".{root}"))))
            && url.username().is_empty()
            && url.password().is_none()
            && url.port().is_none(),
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
                result=inbox.register(&app,history,&cancel)=>{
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
    ) -> Result<(), &'static str> {
        let _ = rustls::crypto::ring::default_provider().install_default();
        let client = reqwest::Client::builder()
            .timeout(Duration::from_secs(16))
            .redirect(reqwest::redirect::Policy::none())
            .build()
            .map_err(|_| FAILED)?;
        let begin: Value = client
            .post(ENDPOINT)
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
        let delay = begin["interval"].as_u64().unwrap_or(5).max(1);
        let ttl = Duration::from_secs(begin["expires_in"].as_u64().unwrap_or(600).min(3600));
        let (brand, result) =
            tokio::time::timeout(ttl, poll(&client, device, delay, ENDPOINT, LARK_ENDPOINT))
                .await
                .map_err(|_| EXPIRED)??;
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
        if !app.is_empty() && (app != id || s.config.brand != brand) {
            return Err("扫码选择的应用和当前机器人不同，原配置已保留。");
        }
        let mut config = s.config.clone();
        config.brand = brand;
        config.app = id.into();
        config.secret = secret.into();
        config.history = history;
        if config.chat.is_empty() {
            config.owner = owner.into()
        }
        self.save_config(&config, app.is_empty())?;
        self.activate(&mut s, config);
        Ok(())
    }
}

async fn poll(
    client: &reqwest::Client,
    device: &str,
    mut delay: u64,
    endpoint: &str,
    lark_endpoint: &str,
) -> Result<(Brand, Value), &'static str> {
    let mut brand = Brand::Feishu;
    let mut immediate = false;
    loop {
        if !immediate {
            tokio::time::sleep(Duration::from_secs(delay.min(600))).await;
        }
        immediate = false;
        let result: Value = client
            .post(if brand == Brand::Lark {
                lark_endpoint
            } else {
                endpoint
            })
            .form(&[("action", "poll"), ("device_code", device)])
            .send()
            .await
            .map_err(|_| FAILED)?
            .json()
            .await
            .map_err(|_| FAILED)?;
        // The initial poll can report a Lark tenant while authorization is
        // still pending. Continue the same scan once on Lark's fixed host.
        if brand == Brand::Feishu && result["user_info"]["tenant_brand"] == "lark" {
            brand = Brand::Lark;
            immediate = true;
            continue;
        }
        match result["error"].as_str() {
            Some("authorization_pending") => continue,
            Some("slow_down") => {
                delay = delay.saturating_add(5);
                continue;
            }
            Some("access_denied") => {
                return Err("授权未通过。请确认你有创建应用的权限，或联系企业管理员。");
            }
            Some("expired_token") => return Err(EXPIRED),
            Some(_) => return Err(FAILED),
            None => {}
        }
        if result["client_id"].is_null() && result["client_secret"].is_null() {
            continue;
        }

        return Ok((brand, result));
    }
}
#[test]
fn creative_registration_scope() {
    use std::io::Read;
    assert!(confirmation("https://accounts.larksuite.com/authorize", "", false).is_ok());
    assert!(confirmation("https://larksuite.com.example.org/authorize", "", false).is_err());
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
    async fn creative_lark_scan_switches_once_before_pending() {
        use tokio::{
            io::{AsyncReadExt, AsyncWriteExt},
            net::TcpListener,
        };
        let _ = rustls::crypto::ring::default_provider().install_default();
        let server = TcpListener::bind("127.0.0.1:0").await.unwrap();
        let base = format!("http://{}", server.local_addr().unwrap());
        let task = tokio::spawn(async move {
            for (path, reply) in [
                (
                    "feishu",
                    json!({"error":"authorization_pending","user_info":{"tenant_brand":"lark"}}),
                ),
                (
                    "lark",
                    json!({"error":"authorization_pending","user_info":{"tenant_brand":"lark"}}),
                ),
                (
                    "lark",
                    json!({"client_id":"cli_demo","client_secret":"test","user_info":{"open_id":"ou_demo"}}),
                ),
            ] {
                let (mut stream, _) = server.accept().await.unwrap();
                let mut request = String::new();
                while !request.contains("device_code=demo") {
                    let mut buf = [0; 1024];
                    let n = stream.read(&mut buf).await.unwrap();
                    assert!(n > 0);
                    request.push_str(std::str::from_utf8(&buf[..n]).unwrap());
                }
                assert!(request.starts_with(&format!("POST /{path} ")));
                let body = reply.to_string();
                stream.write_all(format!("HTTP/1.1 200 OK\r\nContent-Length: {}\r\nConnection: close\r\n\r\n{body}",body.len()).as_bytes()).await.unwrap();
            }
        });
        let client = reqwest::Client::builder().no_proxy().build().unwrap();
        let (brand, result) = tokio::time::timeout(
            Duration::from_secs(3),
            poll(
                &client,
                "demo",
                0,
                &format!("{base}/feishu"),
                &format!("{base}/lark"),
            ),
        )
        .await
        .unwrap()
        .unwrap();
        task.await.unwrap();
        assert_eq!(brand, Brand::Lark);
        assert_eq!(result["client_id"], "cli_demo");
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
            result=inbox.register("",false,&cancel)=>panic!("no QR: {result:?}"),
            _=check=>{},
        }
        assert!(!inbox.path.exists());
    }
}
