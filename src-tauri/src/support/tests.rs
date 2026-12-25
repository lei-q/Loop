use super::*;
fn seeded() -> Result<Support> {
    let store = Arc::new(Store::memory()?);
    let tid = loop_core::chat::new_thread(&store, "PRIVATE", &[])?;
    loop_core::runlog::record_chat_trace(
        &store,
        &tid,
        "",
        "secret-model",
        0.1,
        &json!({"ms":932,"patches":{"flow":{"steps":[{"kind":"tool","status":"failed","id":"private-tool"},{"kind":"skill","status":"loaded","id":"xhs.read_stats"}]}}}),
    )?;
    store.conn().execute("INSERT INTO computer_task(id,thread_id,goal,workdir,status,created_at,ended_at,error) VALUES('private-id',?1,'private-text','private-dir','failed',?2,?3,'MotionHarness private-token')",params![tid,now()-5000,now()-2000])?;
    Support::init(store, Connection::open_in_memory()?)
}
#[test]
fn filters_and_minimizes() -> Result<()> {
    let s = seeded()?;
    let j = Job {
        id: nonce(),
        from: now() - 10000,
        to: now() + 100,
        modules: AREAS.iter().map(|m| m.to_string()).collect(),
        detail: true,
    };
    let (body, n) = s.packet(&j, false)?;
    assert!(n >= 5, "{body}");
    assert!(body.contains("xhs.read_stats") && body.contains("motion"));
    assert!(!body.contains("private") && !body.contains("secret"));
    let (body, n) = s.packet(
        &Job {
            modules: vec!["pc".into()],
            detail: false,
            ..j
        },
        false,
    )?;
    assert_eq!(n, 1);
    assert!(!body.contains("chat"));
    Ok(())
}
#[tokio::test]
#[ignore = "isolated loopback hub only"]
async fn roundtrip() -> Result<()> {
    let s = seeded()?;
    let input: Value = serde_json::from_str(&std::env::var("LOOP_DIAG_TEST")?)?;
    let mut wrong = input.clone();
    wrong["invite"] = json!(format!("LD1.{}.{}", "a".repeat(43), nonce()));
    assert!(
        s.action(json!({"op":"pair","data":wrong}))
            .await
            .unwrap_err()
            .to_string()
            .contains("身份")
    );
    let value = s.action(json!({"op":"pair","data":input})).await?;
    ensure!(value["grant"]["alias"] == "QA" && !value.to_string().contains("token"));
    let g = s.session.lock().await.grant.clone().unwrap();
    let mut ws = notify(&g).await?;
    ensure!(ws.next().await.unwrap()?.to_text()? == "sync");
    let http = link(&g)?;
    let mut temp = g.clone();
    let mut at = now();
    s.sync(&mut temp, &http, &mut at).await?;
    for _ in 0..60 {
        tokio::time::sleep(Duration::from_millis(250)).await;
        if ws.next().now_or_never().is_some() {
            break;
        }
    }
    s.sync(&mut temp, &http, &mut at).await?;
    ensure!(
        s.session.lock().await.state()?["audit"]
            .to_string()
            .contains("手动调取")
    );
    // Simulate events while the center was offline. Auto mode sends only failures.
    temp.cursor = now() - 20000;
    ensure!(s.sync(&mut temp, &http, &mut at).await?);
    ensure!(temp.cursor > now() - 1000);
    s.store.conn().execute(
        "UPDATE computer_task SET ended_at=?1,error='timeout' WHERE id='private-id'",
        [now() + 2],
    )?;
    tokio::time::sleep(Duration::from_millis(10)).await;
    ensure!(s.sync(&mut temp, &http, &mut at).await?);
    let audit = s.session.lock().await.state()?["audit"].to_string();
    ensure!(audit.contains("自动上报") && audit.contains("实时诊断 ·"));
    ensure!(
        http.post(url(&g, "revoke"))
            .bearer_auth(&g.token)
            .send()
            .await?
            .status()
            == 204
    );
    s.sync(&mut temp, &http, &mut at).await?;
    ensure!(s.session.lock().await.grant.is_none());
    Ok(())
}
use futures_util::FutureExt;
