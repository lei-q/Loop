//! Exercise the same independent process the Tauri supervisor starts, with a private database.
use anyhow::{Context, Result};
use loop_core::{Store, chat, worker};
use loop_protocol::core::{Request, Response};
use serde_json::{Value, json};
use std::{path::Path, process::Stdio, time::Duration};
use tokio::{
    io::{AsyncBufReadExt, AsyncWriteExt, BufReader, Lines},
    process::{Child, ChildStdout, Command},
};

struct Worker {
    child: Child,
    output: Lines<BufReader<ChildStdout>>,
    next: u64,
}
impl Worker {
    async fn start(path: &Path) -> Result<Self> {
        let mut child = Command::new(env!("CARGO_BIN_EXE_echo-hand"))
            .arg(worker::FLAG)
            .arg(path)
            .arg("missing-test-model")
            .env(
                "LOOP_SKILLS_DIR",
                Path::new(env!("CARGO_MANIFEST_DIR")).join("../skills"),
            )
            .stdin(Stdio::piped())
            .stdout(Stdio::piped())
            .kill_on_drop(true)
            .spawn()?;
        let mut output = BufReader::new(child.stdout.take().unwrap()).lines();
        assert_eq!(output.next_line().await?.as_deref(), Some("ready"));
        Ok(Self {
            child,
            output,
            next: 0,
        })
    }
    async fn request(&mut self, command: Value) -> Result<Value> {
        self.next += 1;
        let mut bytes = serde_json::to_vec(&Request {
            id: self.next,
            command,
        })?;
        bytes.push(b'\n');
        self.child.stdin.as_mut().unwrap().write_all(&bytes).await?;
        loop {
            let line = self.output.next_line().await?.context("worker exited")?;
            if line == "changed" {
                continue;
            }
            let response: Response = serde_json::from_str(&line)?;
            assert_eq!(response.id, self.next);
            return response.result.map_err(anyhow::Error::msg);
        }
    }
    async fn close(mut self) -> Result<()> {
        drop(self.child.stdin.take());
        assert!(self.child.wait().await?.success());
        Ok(())
    }
}

#[tokio::test]
async fn desktop_core_roundtrip() -> Result<()> {
    let root = std::env::temp_dir().join(loop_core::runlog::new_id("loop-ipc"));
    std::fs::create_dir(&root)?;
    let result =
        tokio::time::timeout(Duration::from_secs(45), scenario(&root.join("loop.db"))).await;
    std::fs::remove_dir_all(root)?;
    result?
}

async fn scenario(path: &Path) -> Result<()> {
    let store = Store::open(path)?;
    store.ensure_dev_phone("usb")?;
    store.ensure_dev_account("usb", "garden")?;
    let thread = chat::new_thread(&store, "读数据", &["garden".into()])?;
    let message = chat::add_message(
        &store,
        &thread,
        "loop",
        "请核对读数据安排",
        &json!({
            "kind":"assign", "accountId":"garden", "skillId":"xhs.read_stats", "schedule":"manual"
        }),
    )?;
    let mut worker = Worker::start(path).await?;
    assert_eq!(
        worker.request(json!({"type":"recover_host"})).await?,
        json!([])
    );
    worker
        .request(json!({"type":"check_budget","account":"garden"}))
        .await?;
    assert!(worker.request(json!({"type":"unknown"})).await.is_err());
    worker
        .request(json!({"type":"account_topic","account":"garden","topic":"阳台种菜"}))
        .await?;
    assert_eq!(loop_core::view::accounts(&store)?[0].topic, "阳台种菜");
    worker
        .request(json!({"type":"remember","scope":"user","kind":"preference","text":"简短回复"}))
        .await?;
    worker
        .request(json!({"type":"budget","budget":{"monthlyCny":50}}))
        .await?;
    assert_eq!(loop_core::billing::budget(&store)?.monthly_cny, 50.0);
    let reference = worker
        .request(json!({"type":"save_reference","doc":{
        "title":"价目表","body":"春季报价 399","accountIds":["garden"]},"original":"YWJj"}))
        .await?;
    let reference = reference.as_str().unwrap();
    assert_eq!(loop_core::references::original(&store, reference)?, b"abc");
    assert!(loop_core::references::excerpts(&store, "other", "报价")?.is_empty());
    let save = json!({"type":"save_idea","key":"app/one","at":123,"links":["https://example.org"],"note":"素材"});
    assert_eq!(worker.request(save.clone()).await?, true);
    assert_eq!(worker.request(save.clone()).await?, false);
    let idea = store.ideas()?.pop().unwrap();
    worker
        .request(json!({"type":"change_idea","id":idea.id,"action":"favorite","value":"true"}))
        .await?;
    let set = json!({"type":"assistant","name":"plan_set","args":{"_thread":thread,"steps":["查手机","生成报告"]}});
    assert_eq!(
        worker.request(set.clone()).await?["steps"][0]["status"],
        "todo"
    );
    let progress = json!({"type":"assistant","name":"plan_update","args":{"_thread":thread,"step":1,"status":"done","note":"已读取"}});
    assert_eq!(worker.request(progress).await?["step"]["note"], "已读取");
    worker.request(set).await?;
    let mut plan = json!({"type":"confirm_plan","browse_ready":false,"plan":{
        "threadId":thread,"messageId":message,"extra":false,"cancel":false,
        "steps":[{"id":"garden/xhs.read_stats","phoneId":"wrong","handle":"garden","trust":"auto","version":4,"schedule":"manual"}]
    }});
    assert!(worker.request(plan.clone()).await.is_err());
    assert!(
        loop_core::tasks::assigned(&store, None, None)?
            .upcoming
            .is_empty()
    );
    plan["plan"]["steps"][0]["phoneId"] = json!("usb");
    let receipts = worker.request(plan.clone()).await?;
    worker.close().await?;
    let mut worker = Worker::start(path).await?;
    assert_eq!(worker.request(save).await?, false);
    assert!(store.ideas()?[0].favorite);
    assert_eq!(
        loop_core::references::excerpts(&store, "garden", "报价")?.len(),
        1
    );
    worker
        .request(json!({"type":"remove_reference","id":reference,"revision":1}))
        .await?;
    assert!(loop_core::references::excerpts(&store, "garden", "报价")?.is_empty());
    assert_eq!(worker.request(plan).await?, receipts);
    let steps = worker
        .request(json!({"type":"thread_plan","thread":thread}))
        .await?;
    assert_eq!(steps[0]["status"], "done");
    assert_eq!(steps[1]["status"], "todo");
    let tasks = loop_core::tasks::assigned(&store, None, None)?;
    assert_eq!(tasks.upcoming.len(), 1);
    assert_eq!(tasks.upcoming[0].origin_thread.as_ref(), Some(&thread));
    let memories = worker
        .request(json!({"type":"memories","scopes":["user"],"statuses":["active"]}))
        .await?;
    assert_eq!(memories[0]["text"], "简短回复");
    worker.close().await
}
