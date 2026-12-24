use super::*;
#[tokio::test]
#[ignore = "requires connected Android phones; read-only, isolated chat database"]
async fn device_query_chat_acceptance() -> anyhow::Result<()> {
    use crate::engine::{AgentSlot, Engine, Paths};
    use loop_core::{Store, orchestrator::Orchestrator};
    use loop_device::{adb, device::Device, scrcpy::SessionManager};
    use std::{path::PathBuf, sync::Arc};
    let home = std::env::temp_dir().join(loop_core::runlog::new_id("device-query"));
    std::fs::create_dir(&home)?;
    let settings = home.join("settings.json");
    let store = Arc::new(Store::open(&home.join("test.db"))?);
    let mut count = 0;
    for phone in adb::list_devices()
        .await?
        .into_iter()
        .filter(|p| p.state == "device")
    {
        count += 1;
        loop_core::spaces::add_phone(
            &store,
            &phone.serial,
            "cn",
            &format!("测试手机{count}"),
            None,
        )?;
    }
    anyhow::ensure!(count > 0, "未连接手机");
    let jar = PathBuf::from(env!("CARGO_MANIFEST_DIR")).join("resources/scrcpy-server");
    let mgr = SessionManager::new(jar.clone());
    let agent = Arc::new(AgentSlot::new(store.clone()));
    let mirrors = mgr.clone();
    let orch = Orchestrator::new(
        store.clone(),
        agent.clone(),
        Arc::new(move |endpoint| {
            Box::new(Device::new(
                endpoint.strip_prefix("adb:").unwrap(),
                mirrors.clone(),
            ))
        }),
        Default::default(),
    );
    // 不启动其他手机、日常调度、模型或后台学习；保留真实的执行器、设备、事件和数据库状态机。
    let engine = Arc::new(Engine {
        core: Default::default(),
        store: store.clone(),
        orch: orch.clone(),
        agent,
        mirrors: mgr.clone(),
        paths: Paths {
            settings: settings.clone(),
            skills: PathBuf::from(env!("CARGO_MANIFEST_DIR")).join("../skills"),
            runs: home.join("runs"),
            agent: Default::default(),
        },
        stop: Default::default(),
        tunnels: Default::default(),
        health: Default::default(),
        bus: crate::bus::EventBus::new(),
        chats: Default::default(),
        holders: Default::default(),
        approvals: Default::default(),
        computer_questions: Default::default(),
        computer_threads: Default::default(),
        rtc: loop_rtc::RtcHost::new(crate::live::ice_config()),
        pending_errands: Default::default(),
        thread_files: Default::default(),
        turns: Default::default(),
        wake_queue: Default::default(),
    });
    let state = AppState {
        mgr,
        store: store.clone(),
        engine: engine.clone(),
        ws_port: 0,
        ws_token: String::new(),
        audio: loop_device::audio::AudioPlayer::new(jar),
        account: Arc::new(crate::account::Account::new(home.clone(), settings)),
    };
    let question = "查看所有手机电量、前台应用和存储空间";
    let response = chat_impl(
        &state,
        String::new(),
        None,
        question.into(),
        None,
        None,
        None,
        None,
        None,
        None,
    )
    .await
    .map_err(anyhow::Error::msg)?;
    let tid = response["threadId"].as_str().unwrap();
    let reply = response["text"].as_str().unwrap();
    anyhow::ensure!(
        reply.starts_with(&format!("已核实 {count}/{count} 台手机")),
        "设备查询没有完整结果"
    );
    anyhow::ensure!(
        reply
            .lines()
            .filter(|line| line.contains("电量")
                && line.contains("前台应用")
                && line.contains("可用空间"))
            .count()
            == count
    );
    let reopened = Store::open(&home.join("test.db"))?;
    let messages = loop_core::chat::messages(&reopened, tid)?;
    assert_eq!(messages.len(), 2);
    assert_eq!(messages[0].text, question);
    assert_eq!(messages[1].text, reply);
    for phone in loop_core::view::phones(&reopened)? {
        let observed = loop_core::devinfo::latest(&reopened, &phone.id)?.unwrap();
        assert!(observed.info.battery.is_some() && observed.info.storage_free.is_some());
    }
    assert!(loop_core::task_intent::queued(&reopened)?.is_empty());
    for (request, extension) in [
        ("把刚才的结果整理成一份 Word 报告", "docx"),
        ("导出为 Markdown 文件", "md"),
    ] {
        let response = chat_impl(
            &state,
            tid.to_owned(),
            None,
            request.to_owned(),
            None,
            None,
            None,
            None,
            None,
            None,
        )
        .await
        .map_err(anyhow::Error::msg)?;
        anyhow::ensure!(
            response["text"]
                .as_str()
                .is_some_and(|text| text.contains(reply)),
            "报告没有使用上次保存的测量值"
        );
        let desktop = loop_core::chat::desktop_messages(&reopened, tid)?;
        let last = desktop.last().unwrap();
        let path = std::path::Path::new(last.meta["localFiles"][0].as_str().unwrap());
        assert_eq!(path.extension().unwrap(), extension);
        assert!(path.starts_with(home.join("workspace/reports")));
        let data = std::fs::read(path)?;
        if extension == "docx" {
            assert!(data.starts_with(b"PK"));
        } else {
            anyhow::ensure!(String::from_utf8(data)?.contains(reply));
        }
        let remote = loop_core::chat::messages(&reopened, tid)?;
        assert!(remote.last().unwrap().meta.is_null());
    }
    eprintln!(
        "Verified {count} live phones, persisted chat, refreshed assets and both report formats"
    );
    drop(reopened);
    drop(state);
    drop(engine);
    drop(orch);
    drop(store);
    std::fs::remove_dir_all(home)?;
    Ok(())
}
