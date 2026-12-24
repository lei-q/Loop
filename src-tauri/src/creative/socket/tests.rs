use super::*;
use tokio_tungstenite::tungstenite::protocol::Role;

#[tokio::test]
async fn creative_ws_pair_ingest_replay() {
    let path = std::env::temp_dir().join(format!("loop-idea-{}.db", rand::random::<u64>()));
    let file = path.with_added_extension("json");
    let state = State {
        config: Config {
            app: "cli_test".into(),
            secret: "test-secret".into(),
            ..Default::default()
        },
        ..Default::default()
    };
    let store = Arc::new(Store::open(&path).unwrap());
    let inbox = Inbox {
        path: file.clone(),
        core: Gateway::in_process(store.clone()),
        store,
        bus: EventBus::new(),
        state: Arc::new(Mutex::new(state)),
    };
    let status = inbox.configure("offer", "", "", false).unwrap();
    assert!(!status.to_string().contains("test-secret"));
    let code = status["code"].as_str().unwrap().to_owned();
    let (a, b) = tokio::io::duplex(32768);
    let ws = WebSocketStream::from_raw_socket(a, Role::Client, None).await;
    let mut server = WebSocketStream::from_raw_socket(b, Role::Server, None).await;
    let recv = inbox.clone();
    let task =
        tokio::spawn(async move { listen(ws, &recv, &CancellationToken::new(), 42, 90).await });
    let time = now();
    let url = "https://x.com/example/status/123";
    for (id, chat, kind, text) in [
        ("m0", "oc_1", "p2p", url),
        ("m1", "oc_other", "group", &code),
        ("m2", "oc_1", "p2p", &code),
        ("m3", "oc_other", "p2p", url),
        (
            "m4",
            "oc_1",
            "p2p",
            "喜欢这个标题 https://x.com/example/status/123",
        ),
        ("m4", "oc_1", "p2p", url),
    ] {
        let raw=serde_json::to_vec(&json!({"header":{"app_id":"cli_test","event_type":"im.message.receive_v1"},
          "event":{"sender":{"sender_type":"user"},"message":{"chat_id":chat,"chat_type":kind,"message_id":id,
          "message_type":"text","create_time":time.to_string(),"content":json!({"text":text}).to_string()}}})).unwrap();
        for (i, chunk) in raw.chunks(raw.len().div_ceil(2)).enumerate() {
            let frame = Frame {
                service: 42,
                seq: 33,
                method: 1,
                headers: vec![
                    Header::new("type", "event"),
                    Header::new("sum", "2"),
                    Header::new("seq", &i.to_string()),
                    Header::new("message_id", id),
                ],
                payload: chunk.to_vec(),
                ..Default::default()
            };
            server.send(frame.wire()).await.unwrap();
        }
        loop {
            let packet = timeout(Duration::from_secs(3), server.next())
                .await
                .unwrap()
                .unwrap()
                .unwrap();
            let ack = Frame::decode(packet.into_data()).unwrap();
            if ack.method == 0 {
                continue;
            }
            assert_eq!(ack.seq, 33);
            assert_eq!(ack.payload, br#"{"code":200}"#);
            break;
        }
    }
    let c: Config = serde_json::from_slice(&std::fs::read(&file).unwrap()).unwrap();
    assert_eq!(c.chat, "oc_1");
    let history = |id: &str| {
        json!({"chat_id":"oc_1","msg_type":"text","message_id":id,"create_time":time.to_string(),
        "sender":{"sender_type":"user"},"body":{"content":json!({"text":url}).to_string()}})
    };
    inbox.replay(&c, &history("m4")).await.unwrap();
    let items = inbox.store.ideas().unwrap();
    assert_eq!(items.len(), 1);
    assert_eq!(items[0].note, "喜欢这个标题");
    assert_eq!(items[0].links, [url]);
    inbox.replay(&c, &history("m5")).await.unwrap();
    server.close(None).await.unwrap();
    task.await.unwrap().unwrap();
    inbox.configure("disconnect", "", "", false).unwrap();
    assert!(!file.exists());
    let store = Arc::downgrade(&inbox.store);
    drop(inbox);
    // Let the in-process gateway drain its closed channel and release SQLite on Windows.
    timeout(Duration::from_secs(3), async {
        while store.strong_count() != 0 {
            tokio::task::yield_now().await;
        }
    })
    .await
    .unwrap();
    assert_eq!(Store::open(&path).unwrap().ideas().unwrap().len(), 2);
    std::fs::remove_file(path).unwrap();
}
