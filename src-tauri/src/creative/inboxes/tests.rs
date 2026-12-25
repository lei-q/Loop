use super::*;

fn fixture() -> Inbox {
    let store = Arc::new(Store::memory().unwrap());
    Inbox {
        path: std::env::temp_dir().join(format!("loop-bots-{}.json", slot())),
        core: Gateway::in_process(store.clone()),
        store,
        bus: EventBus::new(),
        state: Default::default(),
    }
}

fn message(app: &str, chat: &str, id: &str) -> Value {
    json!({"header":{"app_id":app,"event_type":"im.message.receive_v1"},
        "event":{"sender":{"sender_type":"user","sender_id":{"open_id":chat}},
        "message":{"chat_id":chat,"chat_type":"p2p","message_type":"text","message_id":id,
        "content":json!({"text":format!("https://example.org/{app} {chat}")}).to_string()}}})
}

#[tokio::test]
async fn creative_multiple_bots_share_ideas_and_keep_separate_pairings() {
    let a = fixture();
    let b = a.fresh();
    let legacy = br#"{"app":"cli_a","secret":"private-a","chat":"oc_a","history":true,"cursor":42,"since":12}"#;
    std::fs::write(&a.path, legacy).unwrap();
    a.lock().config = read_configs(&a.path).unwrap().pop().unwrap();
    let c = Config {
        brand: Brand::Lark,
        app: "cli_b".into(),
        secret: "private-b".into(),
        owner: "oc_b".into(),
        ..Default::default()
    };
    b.save_config(&c, true).unwrap();
    assert!(b.save_config(&c, true).is_err());
    b.lock().config = c;
    let group = Inboxes {
        cache: Cache::open(std::path::Path::new(":memory:")),
        shared: a.fresh(),
        bots: Mutex::new(vec![("a".into(), a.clone()), ("b".into(), b.clone())]),
    };
    let all = group.configure("status", None, "", "", false, "").unwrap();
    assert_eq!(all.as_array().unwrap().len(), 3);
    assert_eq!(all[0]["brand"], "feishu");
    assert_eq!(all[1]["brand"], "lark");
    assert!(!all.to_string().contains("private-"));
    assert!(!all.to_string().contains("oc_b"));
    let stop_a = a.lock().cancel.clone();
    let stop_b = b.lock().cancel.clone();
    b.event(message("cli_b", "oc_a", "wrong-owner"), &stop_b)
        .await
        .unwrap();
    a.event(message("cli_a", "oc_b", "wrong-chat"), &stop_a)
        .await
        .unwrap();
    a.event(message("cli_b", "oc_a", "wrong-app"), &stop_a)
        .await
        .unwrap();
    assert!(a.store.ideas().unwrap().is_empty());
    for _ in 0..2 {
        let (x, y) = tokio::join!(
            a.event(message("cli_a", "oc_a", "same"), &stop_a),
            b.event(message("cli_b", "oc_b", "same"), &stop_b)
        );
        x.unwrap();
        y.unwrap();
    }
    assert_eq!(b.store.ideas().unwrap().len(), 2);
    group
        .configure("rename", Some("b"), "", "", false, "工作号")
        .unwrap();
    let saved = read_configs(&a.path).unwrap();
    assert_eq!(saved.len(), 2);
    assert_eq!(saved[0].brand.api(), "https://open.feishu.cn");
    assert_eq!(saved[1].brand.api(), "https://open.larksuite.com");
    assert!(b.configure("connect", "cli_b", "", false).is_err());
    assert_eq!(
        (saved[0].since, saved[0].cursor, saved[0].history),
        (12, 42, true)
    );
    assert_eq!(saved[1].label, "工作号");
    assert_eq!(saved[1].chat, "oc_b");
    assert!(
        group
            .configure("connect", Some("a"), "cli_b", "other", false, "")
            .is_err()
    );
    group
        .configure("disconnect", Some("a"), "", "", false, "")
        .unwrap();
    assert!(stop_a.is_cancelled() && !stop_b.is_cancelled());
    assert!(
        group
            .configure("disconnect", Some("a"), "", "", false, "")
            .is_err()
    );
    assert_eq!(read_configs(&b.path).unwrap()[0].app, "cli_b");
    b.event(message("cli_b", "oc_b", "new"), &stop_b)
        .await
        .unwrap();
    assert_eq!(b.store.ideas().unwrap().len(), 3);
    group
        .configure("disconnect", Some("b"), "", "", false, "")
        .unwrap();
    assert!(!b.path.exists());
}

#[tokio::test]
async fn creative_invalid_bot_config_is_preserved() {
    let a = fixture();
    std::fs::write(&a.path, b"bad").unwrap();
    assert!(
        a.configure("connect", "cli_demo", "example", false)
            .is_err()
    );
    assert_eq!(std::fs::read(&a.path).unwrap(), b"bad");
    std::fs::remove_file(a.path).unwrap();
}
