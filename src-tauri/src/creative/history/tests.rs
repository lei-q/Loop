use super::*;
use tokio::{
    io::{AsyncReadExt, AsyncWriteExt},
    net::TcpListener,
};

#[tokio::test]
async fn creative_history_retry() {
    let http = TcpListener::bind("127.0.0.1:0").await.unwrap();
    let base = format!("http://{}", http.local_addr().unwrap());
    let path = std::env::temp_dir().join(format!("loop-history-{}.json", rand::random::<u64>()));
    let c = Config {
        app: "cli_demo".into(),
        chat: "oc_private".into(),
        history: true,
        since: 100_000,
        ..Default::default()
    };
    let store = Arc::new(Store::memory().unwrap());
    let inbox = Inbox {
        path: path.clone(),
        core: Gateway::in_process(store.clone()),
        store,
        bus: EventBus::new(),
        state: Arc::new(Mutex::new(State {
            config: c.clone(),
            ..Default::default()
        })),
    };
    let service = tokio::spawn(async move {
        let item = |id: &str, time: &str| {
            json!({"message_id":id,"msg_type":"text","chat_id":"oc_private",
            "sender":{"sender_type":"user"},"create_time":time,
            "body":{"content":r#"{"text":"这一段 https://example.org/test"}"#}})
        };
        for (step,value) in [
            json!({"tenant_access_token":"test"}),
            json!({"code":0,"data":{"items":[item("before","90000"),item("first","112000")],"has_more":true,"page_token":"next"}}),
            json!({"code":99991672}),
            json!({"tenant_access_token":"test"}),
            json!({"code":0,"data":{"items":[item("first","112000")],"has_more":true,"page_token":"next"}}),
            json!({"code":0,"data":{"items":[item("second","115000")],"has_more":false}})
        ].into_iter().enumerate(){
            let (mut conn,_)=http.accept().await.unwrap();
            let mut bytes=vec![0;4096];
            let mut len=0;
            loop{
                let n=conn.read(&mut bytes[len..]).await.unwrap();
                assert_ne!(n,0);
                len+=n;
                let req=String::from_utf8_lossy(&bytes[..len]);
                if !req.contains("\r\n\r\n"){continue;}
                if step%3==0{
                    assert!(req.starts_with("POST /open-apis/auth/v3/tenant_access_token/internal"));
                    if !req.ends_with('}'){continue;}
                }else{
                    assert!(req.starts_with("GET /open-apis/im/v1/messages?") && req.contains("container_id=oc_private"));
                    assert!(req.contains("start_time=100") && req.contains("page_token=next")== (step%3==2));
                    assert!(req.to_lowercase().contains("authorization: bearer test"));
                }
                break;
            }
            let body=value.to_string();
            let response=format!("HTTP/1.1 200 OK\r\nContent-Length: {}\r\nConnection: close\r\n\r\n{}",body.len(),body);
            conn.write_all(response.as_bytes()).await.unwrap();
        }
    });
    let _ = rustls::crypto::ring::default_provider().install_default();
    let client = reqwest::Client::builder()
        .no_proxy()
        .timeout(Duration::from_secs(3))
        .build()
        .unwrap();
    let cancel = CancellationToken::new();
    checkpoint(&inbox, &client, &c, &cancel, &base).await;
    assert!(!inbox.lock().warning.is_empty());
    assert_eq!(inbox.lock().config.cursor, 0);
    assert_eq!(inbox.store.ideas().unwrap().len(), 1);
    checkpoint(&inbox, &client, &c, &cancel, &base).await;
    service.await.unwrap();
    assert!(inbox.lock().warning.is_empty());
    assert!(inbox.lock().config.cursor > c.since);
    assert_eq!(inbox.store.ideas().unwrap().len(), 2);
    std::fs::remove_file(path).unwrap();
}
