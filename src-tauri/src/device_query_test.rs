use super::*;
use anyhow::Context;

async fn isolated_phones() -> anyhow::Result<(AppState, std::path::PathBuf, usize)> {
    isolated_workspace(true).await
}

async fn isolated_workspace(
    discover: bool,
) -> anyhow::Result<(AppState, std::path::PathBuf, usize)> {
    use crate::engine::{AgentSlot, Engine, Paths};
    use loop_core::{Store, orchestrator::Orchestrator};
    use loop_device::{adb, device::Device, scrcpy::SessionManager};
    use std::{path::PathBuf, sync::Arc};
    let home = std::env::temp_dir().join(loop_core::runlog::new_id("device-query"));
    std::fs::create_dir(&home)?;
    let settings = home.join("settings.json");
    let store = Arc::new(Store::open(&home.join("test.db"))?);
    let mut count = 0;
    let devices = if discover {
        adb::list_devices().await?
    } else {
        Vec::new()
    };
    for phone in devices.into_iter().filter(|p| p.state == "device") {
        count += 1;
        loop_core::spaces::add_phone(
            &store,
            &phone.serial,
            "cn",
            &format!("测试手机{count}"),
            None,
        )?;
    }
    anyhow::ensure!(!discover || count > 0, "未连接手机");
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
        alma_phone_tasks: Default::default(),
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
    Ok((state, home, count))
}

#[tokio::test]
async fn browser_control_host_bridge_enforces_thread_and_stops_work() -> anyhow::Result<()> {
    let (state, home, _) = isolated_workspace(false).await?;
    let result = async {
        let thread = loop_core::chat::new_thread(&state.store, "浏览器控制", &[])?;
        let owner = crate::browser::owner(&state);
        state.store.conn().execute(
            "INSERT INTO web_work(id,owner,account,source,goal,purpose,route_reason,state,revision,created,updated,thread) VALUES('browser-test',?1,'acct','https://example.com','只读分析','research','test','paused',3,1,1,?2)",
            rusqlite::params![owner, thread],
        )?;
        let rejected = crate::host_bridge_call(&state, serde_json::json!({
            "op":"browser_control","workId":"browser-test","revision":3,"control":"stop","threadId":"wrong-thread"
        })).await;
        anyhow::ensure!(rejected.is_err(), "跨话题 browser control 未被拒绝");
        crate::host_bridge_call(&state, serde_json::json!({
            "op":"browser_control","workId":"browser-test","revision":3,"control":"stop","threadId":thread
        })).await?;
        let status: String = state.store.conn().query_row("SELECT state FROM web_work WHERE id='browser-test'", [], |r| r.get(0))?;
        anyhow::ensure!(status == "stopped");
        Ok::<(), anyhow::Error>(())
    }.await;
    drop(state);
    std::fs::remove_dir_all(home)?;
    result
}

#[tokio::test]
async fn account_topic_phone_task_checks_both_host_entry_points() -> anyhow::Result<()> {
    let (state, home, _) = isolated_workspace(false).await?;
    let result = async {
        let mut settings = loop_core::settings::Settings::default();
        settings.extra.insert("phoneAgentRuntime".into(), serde_json::json!("legacy-engine"));
        loop_core::settings::save(&state.engine.paths.settings, &settings)?;
        let account = state.store.add_platform_account("P1", "cn", "绵绵", "xhs")?;
        let thread = loop_core::chat::select_topic(&state.store, "", "浏览", Some(&account), None)?;
        for op in ["phone_task_target", "phone_task_register"] {
            let error = crate::host_bridge_call(&state, serde_json::json!({
                "op":op, "threadId":thread, "phoneId":"P1", "package":"com.ss.android.ugc.aweme", "goal":"浏览 10 分钟"
            })).await.unwrap_err();
            assert!(error.to_string().contains("小红书"), "{error:#}");
        }
        let target = crate::host_bridge_call(&state, serde_json::json!({
            "op":"phone_task_target", "threadId":thread, "phoneId":"P1", "package":"com.xingin.xhs"
        })).await?;
        assert_eq!(target["accountId"], account);
        assert_eq!(target["serial"], "P1");
        assert!(loop_core::phone_task::in_thread(&state.store, &thread)?.is_empty());
        Ok(())
    }.await;
    drop(state);
    std::fs::remove_dir_all(home)?;
    result
}

#[tokio::test]
async fn alma_phone_task_host_registers_thread_bound_task_and_rejects_duplicate_phone()
-> anyhow::Result<()> {
    let (state, home, _) = isolated_workspace(false).await?;
    let result = async {
        loop_core::spaces::add_phone(&state.store, "usb-fixture", "cn", "测试手机", None)?;
        let mut settings = loop_core::settings::Settings::default();
        settings.extra.insert("phoneAgentRuntime".into(), serde_json::json!("legacy-engine"));
        loop_core::settings::save(&state.engine.paths.settings, &settings)?;
        let thread = loop_core::chat::new_thread(&state.store, "Alma 手机任务", &[])?;
        let started = crate::host_bridge_call(&state, serde_json::json!({
            "op":"phone_task_register","threadId":thread,"phoneId":"usb-fixture","package":"com.example","goal":"读取当前页面"
        })).await?;
        let id = started["errandId"].as_str().context("缺少 errandId")?.to_owned();
        anyhow::ensure!(started["status"] == "queued");
        let task = loop_core::phone_task::get(&state.store, &id)?;
        anyhow::ensure!(task.thread_id == thread && task.phone_id == "usb-fixture" && task.app.as_deref() == Some("com.example"));
        let runtime: String = state.store.conn().query_row("SELECT runtime FROM alma_phone_task_runtime WHERE phone_task_id=?", [&id], |row| row.get(0))?;
        anyhow::ensure!(runtime == "legacy-engine");
        anyhow::ensure!(started["runtime"] == "legacy-engine");
        let intent_status: String = state.store.conn().query_row(
            "SELECT status FROM task_intent WHERE id=(SELECT intent_id FROM errand WHERE id=?)",
            [&id],
            |row| row.get(0),
        )?;
        anyhow::ensure!(intent_status == "queued");
        let runtime_count: i64 = state.store.conn().query_row(
            "SELECT count(*) FROM alma_phone_task_runtime WHERE phone_task_id=?",
            [&id],
            |row| row.get(0),
        )?;
        anyhow::ensure!(runtime_count == 1);
        anyhow::ensure!(task.status == "running" || task.status == "queued");
        let duplicate = crate::host_bridge_call(&state, serde_json::json!({
            "op":"phone_task_register","threadId":thread,"phoneId":"usb-fixture","package":"com.example","goal":"再次读取"
        })).await;
        anyhow::ensure!(duplicate.is_err(), "重复手机任务未被拒绝");
        let other_thread = loop_core::chat::new_thread(&state.store, "另一个话题", &[])?;
        let cross = crate::host_bridge_call(&state, serde_json::json!({
            "op":"phone_task_register","threadId":other_thread,"phoneId":"missing-phone","package":"com.example","goal":"越权"
        })).await;
        anyhow::ensure!(cross.is_err(), "不存在的 LOOP 手机未被拒绝");
        Ok::<(), anyhow::Error>(())
    }.await;
    drop(state);
    std::fs::remove_dir_all(home)?;
    result
}

#[tokio::test]
#[ignore = "requires a local Alma bundle for capability negotiation"]
async fn alma_phone_runtime_registration_does_not_start_legacy_executor() -> anyhow::Result<()> {
    let (state, home, _) = isolated_workspace(false).await?;
    let result = async {
        loop_core::spaces::add_phone(&state.store, "usb-alma", "cn", "Alma 手机", None)?;
        let mut settings = loop_core::settings::Settings::default();
        settings.extra.insert("phoneAgentRuntime".into(), serde_json::json!("alma-mcp"));
        loop_core::settings::save(&state.engine.paths.settings, &settings)?;
        let thread = loop_core::chat::new_thread(&state.store, "Alma runtime", &[])?;
        let started = crate::host_bridge_call(&state, serde_json::json!({
            "op":"phone_task_register","threadId":thread,"phoneId":"usb-alma","package":"com.example","goal":"只读观察"
        })).await?;
        let id = started["errandId"].as_str().context("缺少 errandId")?;
        anyhow::ensure!(started["runtime"] == "alma-mcp");
        let task = loop_core::phone_task::get(&state.store, id)?;
        anyhow::ensure!(task.run_id.is_none(), "Alma runtime 注册不应启动 legacy executor");
        Ok::<(), anyhow::Error>(())
    }.await;
    drop(state);
    std::fs::remove_dir_all(home)?;
    result
}

#[tokio::test]
async fn alma_phone_task_finish_requires_a_bound_receipt() -> anyhow::Result<()> {
    let (state, home, _) = isolated_workspace(false).await?;
    let result = async {
        loop_core::spaces::add_phone(&state.store, "usb-finish", "cn", "完成手机", None)?;
        let thread = loop_core::chat::new_thread(&state.store, "证据完成", &[])?;
        let id = loop_core::phone_task::create_from_chat(&state.store, &thread, None, "usb-finish", "读取", Some("com.example"), "", false)?;
        state.store.conn().execute("INSERT INTO alma_phone_task_runtime(phone_task_id,runtime,created_at) VALUES(?,?,?)", rusqlite::params![id, "alma-mcp", loop_core::runlog::now_ms()])?;
        let rejected = crate::host_bridge_call(&state, serde_json::json!({"op":"phone_task_finish","threadId":thread,"errandId":id,"status":"done","result":"已完成"})).await;
        anyhow::ensure!(rejected.is_err(), "没有 receipt 时仍允许完成");
        let receipt = crate::alma::phone_receipt::read_only_android_receipt("loop_android_observe", &serde_json::json!({"package":"com.example"})).unwrap();
        crate::alma::phone_receipt::save_receipt_for_task(&state.store, &thread, Some(&id), &receipt)?;
        let accepted = crate::host_bridge_call(&state, serde_json::json!({"op":"phone_task_finish","threadId":thread,"errandId":id,"status":"done","result":"已读取"})).await?;
        anyhow::ensure!(accepted["status"] == "done");
        Ok::<(), anyhow::Error>(())
    }.await;
    drop(state);
    std::fs::remove_dir_all(home)?;
    result
}

#[tokio::test]
async fn alma_phone_task_action_rejects_mismatched_device_and_requires_alma_runtime()
-> anyhow::Result<()> {
    let (state, home, _) = isolated_workspace(false).await?;
    let result = async {
        loop_core::spaces::add_phone(&state.store, "usb-action", "cn", "动作手机", None)?;
        let thread = loop_core::chat::new_thread(&state.store, "受限动作", &[])?;
        let id = loop_core::phone_task::create_from_chat(&state.store, &thread, None, "usb-action", "滚动", Some("com.example"), "", false)?;
        state.store.conn().execute("INSERT INTO alma_phone_task_runtime(phone_task_id,runtime,created_at) VALUES(?,?,?)", rusqlite::params![id, "legacy-engine", loop_core::runlog::now_ms()])?;
        let rejected_runtime = crate::host_bridge_call(&state, serde_json::json!({"op":"phone_task_action","threadId":thread,"errandId":id,"operation":"scroll","phoneId":"usb-action","package":"com.example","bounds":[0,0,10,10],"direction":"down"})).await;
        anyhow::ensure!(rejected_runtime.is_err(), "legacy runtime 允许了 Alma 受限动作");
        state.store.conn().execute("UPDATE alma_phone_task_runtime SET runtime='alma-mcp' WHERE phone_task_id=?", [&id])?;
        let rejected_phone = crate::host_bridge_call(&state, serde_json::json!({"op":"phone_task_action","threadId":thread,"errandId":id,"operation":"scroll","phoneId":"wrong-phone","package":"com.example","bounds":[0,0,10,10],"direction":"down"})).await;
        anyhow::ensure!(rejected_phone.is_err(), "设备不匹配时仍允许 Alma 受限动作");
        Ok::<(), anyhow::Error>(())
    }.await;
    drop(state);
    std::fs::remove_dir_all(home)?;
    result
}

#[tokio::test]
async fn alma_phone_task_replay_finishes_only_after_receipt_without_legacy_run()
-> anyhow::Result<()> {
    let (state, home, _) = isolated_workspace(false).await?;
    let result = async {
        loop_core::spaces::add_phone(&state.store, "usb-replay", "cn", "回放手机", None)?;
        let thread = loop_core::chat::new_thread(&state.store, "回放", &[])?;
        let id = loop_core::phone_task::create_from_chat(
            &state.store,
            &thread,
            None,
            "usb-replay",
            "观察页面",
            Some("com.example"),
            "",
            false,
        )?;
        state.store.conn().execute(
            "INSERT INTO alma_phone_task_runtime(phone_task_id,runtime,created_at) VALUES(?,?,?)",
            rusqlite::params![id, "alma-mcp", loop_core::runlog::now_ms()],
        )?;
        anyhow::ensure!(
            loop_core::phone_task::get(&state.store, &id)?
                .run_id
                .is_none()
        );
        let receipt = crate::alma::phone_receipt::read_only_android_receipt(
            "loop_android_observe",
            &serde_json::json!({"package":"com.example","foreground":"com.example"}),
        )
        .unwrap();
        crate::alma::phone_receipt::save_receipt_for_task(
            &state.store,
            &thread,
            Some(&id),
            &receipt,
        )?;
        loop_core::phone_task::record_engine_run(
            &state.store,
            &id,
            &["已读取 observe".into()],
            "done",
            Some("已读取当前页面".into()),
            None,
            0.,
        )?;
        let task = loop_core::phone_task::get(&state.store, &id)?;
        anyhow::ensure!(
            task.status == "done"
                && task.run_id.is_none()
                && task.result.as_deref() == Some("已读取当前页面")
        );
        Ok::<(), anyhow::Error>(())
    }
    .await;
    drop(state);
    std::fs::remove_dir_all(home)?;
    result
}

#[tokio::test]
async fn alma_phone_task_answer_enforces_thread_and_uses_loop_answer_path() -> anyhow::Result<()> {
    let (state, home, _) = isolated_workspace(false).await?;
    let result = async {
        loop_core::spaces::add_phone(&state.store, "usb-answer", "cn", "回答手机", None)?;
        let thread = loop_core::chat::new_thread(&state.store, "需要回答", &[])?;
        let id = loop_core::phone_task::create_from_chat(&state.store, &thread, None, "usb-answer", "处理登录", Some("com.example"), "", false)?;
        state.store.conn().execute(
            "UPDATE errand SET status='need_you',question=? WHERE id=?",
            rusqlite::params![serde_json::json!({"kind":"need_you","assistance":"login","text":"请完成登录"}).to_string(), id],
        )?;
        let other = loop_core::chat::new_thread(&state.store, "其他话题", &[])?;
        let rejected = crate::host_bridge_call(&state, serde_json::json!({"op":"phone_task_answer","threadId":other,"errandId":id,"answer":"好了"})).await;
        anyhow::ensure!(rejected.is_err(), "跨话题人工回答未被拒绝");
        let accepted = crate::host_bridge_call(&state, serde_json::json!({"op":"phone_task_answer","threadId":thread,"errandId":id,"answer":"好了"})).await;
        anyhow::ensure!(accepted.is_ok() && accepted.unwrap()["accepted"] == true);
        Ok::<(), anyhow::Error>(())
    }.await;
    drop(state);
    std::fs::remove_dir_all(home)?;
    result
}

#[tokio::test]
async fn alma_phone_task_continue_keeps_alma_runtime_after_stop() -> anyhow::Result<()> {
    let (state, home, _) = isolated_workspace(false).await?;
    let result = async {
        loop_core::spaces::add_phone(&state.store, "usb-continue", "cn", "继续手机", None)?;
        let mut settings = loop_core::settings::Settings::default();
        settings
            .extra
            .insert("phoneAgentRuntime".into(), serde_json::json!("alma-mcp"));
        loop_core::settings::save(&state.engine.paths.settings, &settings)?;
        let thread = loop_core::chat::new_thread(&state.store, "继续任务", &[])?;
        let id = loop_core::phone_task::create_from_chat(
            &state.store,
            &thread,
            None,
            "usb-continue",
            "读取页面",
            Some("com.example"),
            "",
            false,
        )?;
        state.store.conn().execute(
            "INSERT INTO alma_phone_task_runtime(phone_task_id,runtime,created_at) VALUES(?,?,?)",
            rusqlite::params![id, "alma-mcp", loop_core::runlog::now_ms()],
        )?;
        loop_core::phone_task::stop_and_persist(&state.store, &id, "用户停止")?;
        let continued = crate::host_bridge_call(
            &state,
            serde_json::json!({"op":"phone_task_continue","threadId":thread,"errandId":id}),
        )
        .await?;
        anyhow::ensure!(continued["accepted"] == true);
        let runtime: String = state.store.conn().query_row(
            "SELECT runtime FROM alma_phone_task_runtime WHERE phone_task_id=?",
            [&id],
            |row| row.get(0),
        )?;
        anyhow::ensure!(runtime == "alma-mcp");
        let task = loop_core::phone_task::get(&state.store, &id)?;
        anyhow::ensure!(
            task.status == "stopped" || task.status == "running",
            "继续后任务状态异常: {}",
            task.status
        );
        Ok::<(), anyhow::Error>(())
    }
    .await;
    drop(state);
    std::fs::remove_dir_all(home)?;
    result
}

// The Codex executable override is process-wide.
static COMPUTER_FIXTURE: tokio::sync::Mutex<()> = tokio::sync::Mutex::const_new(());

async fn start_computer_fixture(
    state: &AppState,
    home: &std::path::Path,
    mut settings: loop_core::settings::Settings,
) -> anyhow::Result<()> {
    use loop_core::agent::sidecar::Sidecar;
    use std::fs;

    let fake = home.join("fake-codex");
    fs::write(
        &fake,
        r#"#!/usr/bin/env node
        const readline = require('node:readline');
        const fs = require('node:fs');
        const path = require('node:path');
        let thread;
        readline.createInterface({input: process.stdin}).on('line', line => {
          const req = JSON.parse(line);
          if (req.id == null) return;
          if (req.method === 'initialize') {
            console.log(JSON.stringify({jsonrpc:'2.0',id:req.id,result:{serverInfo:{version:'fixture'}}}));
          } else if (req.method === 'thread/start') {
            thread = req.params;
            fs.writeFileSync(path.join(__dirname, 'thread.json'), JSON.stringify(thread));
            console.log(JSON.stringify({jsonrpc:'2.0',id:req.id,result:{thread:{id:'fixture-thread'}}}));
          } else if (req.method === 'turn/start') {
            fs.writeFileSync(path.join(__dirname, 'turn.json'), JSON.stringify(req.params));
            console.log(JSON.stringify({jsonrpc:'2.0',id:req.id,result:{turn:{id:'fixture-turn'}}}));
            const video = thread.developerInstructions.includes('output.mp4');
            if (video) {
              require('node:child_process').execFileSync('ffmpeg', [
                '-v', 'error', '-nostdin', '-n', '-f', 'lavfi', '-i', 'color=s=160x90:r=24:d=1',
                '-c:v', 'mpeg4', 'output.mp4'
              ], {cwd:thread.cwd});
            }
            const summary = video ? '测试成片已导出' : '只读任务完成';
            console.log(JSON.stringify({method:'turn/completed',params:{turn:{id:'fixture-turn',status:'completed',summary}}}));
          }
        });
    "#,
    )?;
    #[cfg(unix)]
    {
        use std::os::unix::fs::PermissionsExt;
        fs::set_permissions(&fake, fs::Permissions::from_mode(0o700))?;
    }
    settings.providers.insert(
        "fake-codex".into(),
        loop_core::settings::Provider {
            name: "Fixture".into(),
            base_url: "https://example.invalid/v1".into(),
            api_key: "fixture".into(),
            ..Default::default()
        },
    );
    settings.models.insert(
        "computer".into(),
        loop_core::settings::Route {
            provider: "fake-codex".into(),
            model: "fixture-model".into(),
            protocol: "openai".into(),
            ..Default::default()
        },
    );
    loop_core::settings::save(&state.engine.paths.settings, &settings)?;
    crate::codex_setup::set_task_executable_for_test(Some(fake));

    let agent_script =
        std::path::PathBuf::from(env!("CARGO_MANIFEST_DIR")).join("../agent/src/main.ts");
    let host_store = state.store.clone();
    let host_bus = state.engine.bus.clone();
    let host: loop_core::agent::sidecar::Host = std::sync::Arc::new(move |method, params| {
        let store = host_store.clone();
        let bus = host_bus.clone();
        Box::pin(async move {
            if method == "computer_task_event" {
                crate::computer_task_cmds::event(&store, &bus, &params)
            } else {
                anyhow::bail!("fixture 不支持 Host 回调 {method}")
            }
        })
    });
    let bun = std::env::var_os("LOOP_BUN").unwrap_or_else(|| "bun".into());
    let sidecar = Sidecar::spawn_with_host(
        bun.into(),
        vec![agent_script.to_string_lossy().into_owned()],
        vec![
            (
                "LOOP_SETTINGS".into(),
                state.engine.paths.settings.to_string_lossy().into_owned(),
            ),
            ("HOME".into(), home.to_string_lossy().into_owned()),
        ],
        Some(host),
    )
    .await?;
    state.engine.agent.set(Some(sidecar));
    Ok(())
}

#[tokio::test]
#[ignore = "requires Bun and the isolated fake Codex app-server fixture"]
#[cfg_attr(not(unix), ignore = "fixture requires an executable Node script")]
async fn loop_computer_readonly_acceptance() -> anyhow::Result<()> {
    use std::{fs, time::Duration};

    let _guard = COMPUTER_FIXTURE.lock().await;
    let (state, home, _) = isolated_workspace(false).await?;
    let result = async {
        let workdir = home.join("workdir");
        fs::create_dir(&workdir)?;
        let thread_request = home.join("thread.json");
        let turn_request = home.join("turn.json");
        start_computer_fixture(&state, &home, Default::default()).await?;
        let thread = loop_core::chat::new_thread(&state.store, "电脑任务验收", &[])?;
        let started = crate::host_bridge_call(
            &state,
            serde_json::json!({
                "op":"computer_start", "threadId":thread, "goal":"读取隔离工作区",
                "folder":workdir, "readOnly":true, "network":false, "video":false
            }),
        )
        .await?;
        let id = started["computerTaskId"].as_str().unwrap().to_owned();
        for _ in 0..100 {
            let task = loop_core::computer_task::get(&state.store, &id)?;
            if matches!(task.status.as_str(), "done" | "failed" | "stopped") {
                anyhow::ensure!(task.status == "done", "只读电脑任务失败: {:?}", task);
                anyhow::ensure!(task.codex_thread_id.as_deref() == Some("fixture-thread"));
                anyhow::ensure!(task.result.as_deref() == Some("只读任务完成"));
                let thread_params: serde_json::Value =
                    serde_json::from_slice(&fs::read(&thread_request)?)?;
                anyhow::ensure!(thread_params["sandbox"] == "read-only");
                anyhow::ensure!(thread_params["config"]["network_access"] == false);
                let turn_params: serde_json::Value =
                    serde_json::from_slice(&fs::read(&turn_request)?)?;
                anyhow::ensure!(
                    turn_params["input"][0]["text"]
                        .as_str()
                        .unwrap_or_default()
                        .contains("读取隔离工作区")
                );
                anyhow::ensure!(
                    fs::read_dir(&workdir)?.next().is_none(),
                    "只读验收产生了工作区文件"
                );
                return Ok(());
            }
            tokio::time::sleep(Duration::from_millis(100)).await;
        }
        anyhow::bail!("电脑任务在验收窗口内没有结束")
    }
    .await;
    crate::codex_setup::set_task_executable_for_test(None);
    state.engine.agent.set(None);
    state.engine.agent.alma.shutdown().await;
    drop(state);
    std::fs::remove_dir_all(home)?;
    result
}

#[tokio::test]
#[cfg(unix)]
#[ignore = "requires local Alma, loopd, Bun, Node, FFmpeg, FFprobe and loopback"]
async fn alma_loop_computer_video_acceptance() -> anyhow::Result<()> {
    use loop_core::{computer_task, host_bridge, settings};
    use std::time::Duration;

    let _guard = COMPUTER_FIXTURE.lock().await;
    let (state, home, _) = isolated_workspace(false).await?;
    let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await?;
    let port = listener.local_addr()?.port();
    let token = format!("{:032x}", rand::random::<u128>());
    let old_port = std::env::var_os("LOOP_HOST_PORT");
    let old_token = std::env::var_os("LOOP_HOST_TOKEN");
    unsafe {
        std::env::set_var("LOOP_HOST_PORT", port.to_string());
        std::env::set_var("LOOP_HOST_TOKEN", &token);
    }
    let host = state.clone();
    let bridge = tokio::spawn(async move {
        while let Ok((stream, _)) = listener.accept().await {
            host_bridge::serve_one(stream, &token, |args| crate::host_bridge_call(&host, args))
                .await?;
        }
        Ok::<(), anyhow::Error>(())
    });
    let result = async {
        let mut config = settings::Settings::default();
        config.providers.insert(
            "fixture".into(),
            settings::Provider {
                name: "Fixture".into(),
                base_url: alma_client::fixture::fixture_computer_tool_model().await?,
                api_key: "fixture".into(),
                ..Default::default()
            },
        );
        config.models.insert(
            "chat".into(),
            settings::Route {
                provider: "fixture".into(),
                model: "loop-test".into(),
                protocol: "openai".into(),
                ..Default::default()
            },
        );
        start_computer_fixture(&state, &home, config).await?;
        let answer = tokio::time::timeout(
            Duration::from_secs(90),
            chat_impl(
                &state,
                String::new(),
                None,
                "请你根据我发给你的几条素材，制作一条口播短视频。".into(),
                None,
                None,
                None,
                Some("video-acceptance".into()),
                None,
                Some(crate::bus::ChatModes {
                    full_access: true,
                    ..Default::default()
                }),
            ),
        )
        .await?
        .map_err(anyhow::Error::msg)?;
        anyhow::ensure!(
            answer["text"] == "视频任务已登记",
            "视频请求回合异常 {}",
            answer["text"]
        );
        let thread = answer["threadId"].as_str().context("缺少话题编号")?;
        let task = tokio::time::timeout(Duration::from_secs(20), async {
            loop {
                let mut tasks = computer_task::in_thread(&state.store, thread)?;
                anyhow::ensure!(tasks.len() == 1, "期望当前话题恰好登记一条视频任务");
                let task = tasks.remove(0);
                if matches!(task.status.as_str(), "done" | "failed" | "stopped") {
                    return Ok::<_, anyhow::Error>(task);
                }
                tokio::time::sleep(Duration::from_millis(100)).await;
            }
        })
        .await??;
        anyhow::ensure!(task.status == "done", "视频任务失败 {:?}", task.error);
        anyhow::ensure!(task.codex_thread_id.as_deref() == Some("fixture-thread"));
        let output = home.join("workspace").join(&task.id).join("output.mp4");
        anyhow::ensure!(
            output.is_file() && task.output_files == [output.to_string_lossy().into_owned()]
        );
        let receipt =
            computer_task::latest_receipt(&state.store, thread)?.context("缺少视频回执")?;
        let video = &receipt["video"];
        anyhow::ensure!(video["path"] == task.output_files[0] && video["seconds"] == 1);
        anyhow::ensure!(
            video["width"] == 160 && video["height"] == 90 && video["hasAudio"] == false
        );
        Ok(())
    }
    .await;
    bridge.abort();
    let _ = bridge.await;
    state.engine.agent.alma.shutdown().await;
    state.engine.agent.set(None);
    crate::codex_setup::set_task_executable_for_test(None);
    for (key, value) in [("LOOP_HOST_PORT", old_port), ("LOOP_HOST_TOKEN", old_token)] {
        unsafe {
            if let Some(value) = value {
                std::env::set_var(key, value);
            } else {
                std::env::remove_var(key);
            }
        }
    }
    drop(state);
    std::fs::remove_dir_all(home)?;
    result
}

#[tokio::test]
#[ignore = "requires a local Alma bundle and loopback"]
async fn alma_chat_acceptance() -> anyhow::Result<()> {
    let (state, home, _) = isolated_workspace(false).await?;
    let result = async {
        let mut config = loop_core::settings::Settings::default();
        config.providers.insert(
            "fixture".into(),
            loop_core::settings::Provider {
                name: "Fixture".into(),
                base_url: alma_client::fixture::fixture_model().await?,
                api_key: "local-fixture-only".into(),
                ..Default::default()
            },
        );
        config.models.insert(
            "chat".into(),
            loop_core::settings::Route {
                provider: "fixture".into(),
                model: "loop-test".into(),
                protocol: "openai".into(),
                ..Default::default()
            },
        );
        loop_core::settings::save(&state.engine.paths.settings, &config)?;
        let mut events = state.engine.bus.subscribe();
        let mut thread = String::new();
        for i in 0..2 {
            let key = format!("accept-{i}");
            let answer = tokio::time::timeout(
                std::time::Duration::from_secs(50),
                chat_impl(
                    &state,
                    thread.clone(),
                    None,
                    format!("对话连接测试 {i}"),
                    None,
                    None,
                    None,
                    Some(key.clone()),
                    None,
                    None,
                ),
            )
            .await?
            .map_err(anyhow::Error::msg)?;
            anyhow::ensure!(
                answer["text"] == "LOOP 已连接",
                "回复错误 {}",
                answer["text"]
            );
            if i == 0 {
                thread = answer["threadId"].as_str().unwrap().to_owned();
            }
            anyhow::ensure!(answer["threadId"] == thread);
            let mut sequence = Vec::new();
            while let Ok(evt) = events.try_recv() {
                if evt.payload["key"] == key {
                    sequence.push(evt.name);
                }
            }
            anyhow::ensure!(
                sequence.first().is_some_and(|s| s == "chat-start")
                    && sequence.iter().any(|s| s == "chat-delta")
                    && sequence.last().is_some_and(|s| s == "chat-done"),
                "事件顺序异常 {sequence:?}"
            );
            state.engine.agent.alma.shutdown().await;
        }
        anyhow::ensure!(loop_core::chat::desktop_messages(&state.store, &thread)?.len() == 4);
        let count: i64 = state.store.conn().query_row(
            "SELECT count(DISTINCT alma_id) FROM alma_turn WHERE status='done'",
            [],
            |r| r.get(0),
        )?;
        anyhow::ensure!(count == 1);
        let scopes: i64 =
            state
                .store
                .conn()
                .query_row("SELECT count(*) FROM alma_scope", [], |r| r.get(0))?;
        anyhow::ensure!(
            scopes == 1,
            "同一 LOOP scope 应复用一个 Alma workspace，实际 {scopes}"
        );
        let workspace: String =
            state
                .store
                .conn()
                .query_row("SELECT workspace_id FROM alma_scope", [], |r| r.get(0))?;
        anyhow::ensure!(!workspace.is_empty(), "Alma workspace boundary 缺失");
        Ok::<(), anyhow::Error>(())
    }
    .await;
    state.engine.agent.alma.shutdown().await;
    drop(state);
    std::fs::remove_dir_all(home)?;
    result
}

#[tokio::test]
#[ignore = "requires a local Alma bundle and loopback"]
async fn alma_chat_queue_and_steer() -> anyhow::Result<()> {
    let (state, home, _) = isolated_workspace(false).await?;
    let result = async {
        let mut config = loop_core::settings::Settings::default();
        config.providers.insert("fixture".into(), loop_core::settings::Provider {
            name: "Fixture".into(), base_url: alma_client::fixture::fixture_model().await?,
            api_key: "fixture".into(), ..Default::default()
        });
        config.models.insert("chat".into(), loop_core::settings::Route {
            provider: "fixture".into(), model: "loop-test".into(), protocol: "openai".into(), ..Default::default()
        });
        loop_core::settings::save(&state.engine.paths.settings, &config)?;
        let tid = loop_core::chat::new_thread(&state.store, "追问", &[])?;
        let mut events = state.engine.bus.subscribe();
        let send = |key: &str| chat_impl(&state, tid.clone(), None, key.to_owned(), None, None, None, Some(key.to_owned()), None, None);
        let controls = async {
            let mut queued = Vec::new();
            while queued.len() < 4 {
                let event = events.recv().await?;
                if event.name == "chat-queued" { queued.push(event.payload["key"].clone()); }
            }
            assert_eq!(queued, ["later", "remove", "insert", "last"]);
            assert_eq!(loop_core::chat::desktop_messages(&state.store, &tid)?.len(), 1);
            use crate::chat_queue::Action;
            let queue = &state.engine.chats.queue;
            queue.change(&tid, "remove", Action::Remove).map_err(anyhow::Error::msg)?;
            queue.change(&tid, "insert", Action::Insert).map_err(anyhow::Error::msg)?;
            Ok::<(), anyhow::Error>(())
        };
        let (first, later, removed, inserted, last, action) = tokio::time::timeout(std::time::Duration::from_secs(60), async {
            tokio::join!(biased; send("first"), send("later"), send("remove"), send("insert"), send("last"), controls)
        }).await?;
        action?;
        assert_eq!(removed.unwrap()["replyStatus"], "removed");
        assert_eq!(inserted.unwrap()["replyStatus"], "inserted");
        for answer in [first, later, last] {
            assert_eq!(answer.unwrap()["text"], "LOOP 已连接");
        }
        let messages = loop_core::chat::desktop_messages(&state.store, &tid)?;
        assert_eq!(messages.iter().map(|m| m.text.as_str()).collect::<Vec<_>>(),
            ["first", "insert", "LOOP 已连接", "later", "LOOP 已连接", "last", "LOOP 已连接"]);
        let alma_id: String = state.store.conn().query_row("SELECT alma_id FROM alma_thread WHERE thread_id=?", [&tid], |r| r.get(0))?;
        let client = state.engine.agent.alma.client_for_health(&state.engine).await?;
        let snapshot = client.thread(&alma_id).await?;
        let steers: Vec<_> = snapshot["messages"].as_array().unwrap().iter().filter(|m| m["metadata"]["steering"] == true).collect();
        assert_eq!(steers.len(), 1);
        assert_eq!(steers[0]["metadata"]["steeringState"], "delivered");
        assert!(!state.engine.chats.queue.contains(&tid));
        Ok::<(), anyhow::Error>(())
    }.await;
    state.engine.agent.alma.shutdown().await;
    drop(state);
    std::fs::remove_dir_all(home)?;
    result
}

#[tokio::test]
#[ignore = "需要本地 Alma 包及回环网络，不访问真实手机或外部模型"]
async fn alma_phone_turn_streams_and_persists_reply() -> anyhow::Result<()> {
    let (state, home, _) = isolated_workspace(false).await?;
    let result = async {
        let mut config = loop_core::settings::Settings::default();
        config.providers.insert(
            "fixture".into(),
            loop_core::settings::Provider {
                name: "Fixture".into(),
                base_url: alma_client::fixture::fixture_model().await?,
                api_key: "fixture".into(),
                ..Default::default()
            },
        );
        config.models.insert(
            "chat".into(),
            loop_core::settings::Route {
                provider: "fixture".into(),
                model: "loop-test".into(),
                protocol: "openai".into(),
                ..Default::default()
            },
        );
        loop_core::settings::save(&state.engine.paths.settings, &config)?;
        let tid = loop_core::chat::new_thread(&state.store, "任务中追问", &[])?;
        loop_core::spaces::add_phone(&state.store, "usb-fixture", "cn", "测试手机", None)?;
        let id = loop_core::phone_task::create_from_chat(
            &state.store,
            &tid,
            None,
            "usb-fixture",
            "报告进度",
            None,
            "",
            false,
        )?;
        state.store.conn().execute(
            "INSERT INTO alma_phone_task_runtime(phone_task_id,runtime,created_at) VALUES(?,?,?)",
            rusqlite::params![id, "alma-mcp", loop_core::runlog::now_ms()],
        )?;
        let mut events = state.engine.bus.subscribe();
        crate::phone_task_cmds::run_alma_phone_task(state.engine.clone(), id);
        let mut key = None;
        let mut streamed = false;
        tokio::time::timeout(std::time::Duration::from_secs(25), async {
            loop {
                let ev = events.recv().await?;
                let data = ev.payload;
                match ev.name.as_str() {
                    "chat-start" => {
                        anyhow::ensure!(data["threadId"] == tid);
                        key = Some(data["key"].clone());
                    }
                    "chat-delta" => {
                        anyhow::ensure!(
                            key.as_ref() == Some(&data["key"]) && data["threadId"] == tid,
                            "手机任务回复流没有绑定话题"
                        );
                        streamed |= data["delta"].as_str().is_some_and(|text| !text.is_empty())
                            && data["seq"].is_u64();
                    }
                    "chat-done" if key.as_ref() == Some(&data["key"]) => break,
                    _ => {}
                }
            }
            Ok::<(), anyhow::Error>(())
        })
        .await??;
        let messages = loop_core::chat::desktop_messages(&state.store, &tid)?;
        anyhow::ensure!(streamed, "没有收到手机任务正文，messages={messages:?}");
        anyhow::ensure!(state.engine.chats.snapshot(&tid).is_none());
        anyhow::ensure!(
            messages.len() == 1 && messages[0].role == "loop" && messages[0].text == "LOOP 已连接",
            "手机任务最终回复丢失或重复"
        );
        Ok::<(), anyhow::Error>(())
    }
    .await;
    state.engine.agent.alma.shutdown().await;
    drop(state);
    std::fs::remove_dir_all(home)?;
    result
}

#[tokio::test]
#[ignore = "requires a packaged Alma Server, loopback and fixture provider"]
async fn alma_loop_host_history_batch_import_restart_and_recovery_acceptance() -> anyhow::Result<()>
{
    let (state, home, _) = isolated_workspace(false).await?;
    let result = async {
        let mut config = loop_core::settings::Settings::default();
        config.providers.insert(
            "fixture".into(),
            loop_core::settings::Provider {
                name: "Fixture".into(),
                base_url: alma_client::fixture::fixture_model().await?,
                api_key: "local-fixture-only".into(),
                ..Default::default()
            },
        );
        config.models.insert(
            "chat".into(),
            loop_core::settings::Route {
                provider: "fixture".into(),
                model: "loop-test".into(),
                protocol: "openai".into(),
                ..Default::default()
            },
        );
        loop_core::settings::save(&state.engine.paths.settings, &config)?;
        let thread = loop_core::chat::new_thread(&state.store, "P2 批量导入", &[])?;
        loop_core::chat::add_message(&state.store, &thread, "user", "历史用户消息", &serde_json::Value::Null)?;
        loop_core::chat::add_message(&state.store, &thread, "loop", "历史助手消息", &serde_json::Value::Null)?;

        let first = state.engine.agent.alma.import_thread_histories(&state.engine, &[thread.clone()]).await?;
        anyhow::ensure!(first[0]["status"] == "imported", "首次 LOOP Host 批量导入没有 imported: {first:?}");
        let mapped: String = state.store.conn().query_row("SELECT alma_id FROM alma_thread WHERE thread_id=?", [&thread], |row| row.get(0))?;
        let first_progress = first[0]["batchId"].as_str().context("首次导入缺少 batchId")?;
        anyhow::ensure!(crate::alma::Harness::history_migration_recovery(&state.engine, first_progress)?["complete"] == true, "首次迁移批次没有完成");

        // Restart the private Alma sidecar, then change LOOP history so the same mapping
        // must be reused and the changed message must be read back again.
        state.engine.agent.alma.shutdown().await;
        loop_core::chat::add_message(&state.store, &thread, "user", "重启后新增消息", &serde_json::Value::Null)?;
        let second = state.engine.agent.alma.import_thread_histories(&state.engine, &[thread.clone()]).await?;
        anyhow::ensure!(second[0]["status"] == "imported", "重启后导入没有 imported: {second:?}");
        let mapped_again: String = state.store.conn().query_row("SELECT alma_id FROM alma_thread WHERE thread_id=?", [&thread], |row| row.get(0))?;
        anyhow::ensure!(mapped_again == mapped, "Alma 重启后 thread mapping 发生变化: {mapped} -> {mapped_again}");
        let second_batch = second[0]["batchId"].as_str().context("重启后导入缺少 batchId")?;
        let progress = crate::alma::Harness::history_migration_progress(&state.engine, second_batch)?;
        anyhow::ensure!(progress.len() == 1 && progress[0]["status"] == "imported", "重启后批次状态异常: {progress:?}");
        let sync_count: i64 = state.store.conn().query_row("SELECT count(*) FROM alma_history_sync WHERE thread_id=?", [&thread], |row| row.get(0))?;
        anyhow::ensure!(sync_count == 1, "LOOP Host 重启导入产生了重复 sync 行: {sync_count}");
        Ok::<(), anyhow::Error>(())
    }.await;
    state.engine.agent.alma.shutdown().await;
    drop(state);
    std::fs::remove_dir_all(home)?;
    result
}

#[tokio::test]
#[ignore = "requires a packaged Alma Server, loopback and the handoff question fixture"]
async fn alma_question_loop_ui_handoff_acceptance() -> anyhow::Result<()> {
    use anyhow::Context;
    let (state, home, _) = isolated_workspace(false).await?;
    let result = async {
        let mut config = loop_core::settings::Settings::default();
        config.providers.insert(
            "fixture".into(),
            loop_core::settings::Provider {
                name: "Fixture".into(),
                base_url: alma_client::fixture::fixture_question_model().await?,
                api_key: "local-fixture-only".into(),
                ..Default::default()
            },
        );
        config.models.insert(
            "chat".into(),
            loop_core::settings::Route {
                provider: "fixture".into(),
                model: "loop-test".into(),
                protocol: "openai".into(),
                ..Default::default()
            },
        );
        loop_core::settings::save(&state.engine.paths.settings, &config)?;
        let mut events = state.engine.bus.subscribe();
        let chat_state = state.clone();
        let task = tokio::spawn(async move {
            chat_impl(
                &chat_state,
                String::new(),
                None,
                "请询问我是否继续".into(),
                None,
                None,
                None,
                Some("ui-handoff-question".into()),
                None,
                None,
            )
            .await
        });
        let mut question_id = None;
        for _ in 0..160 {
            if let Ok(Ok(event)) =
                tokio::time::timeout(std::time::Duration::from_millis(500), events.recv()).await
            {
                if event.name == "approval"
                    && event.payload["operation"] == "alma-question"
                    && event.payload["kind"] == "computer-question"
                {
                    question_id = event.payload["id"].as_str().map(str::to_owned);
                    break;
                }
            }
        }
        let question_id = question_id.context("LOOP 没有收到 Alma question approval 事件")?;
        crate::alma_question_answer_impl(
            &state,
            question_id.clone(),
            "accept".into(),
            Some(vec![json!({"selected":["继续"]})]),
        )
        .await
        .map_err(anyhow::Error::msg)?;
        let answer = tokio::time::timeout(std::time::Duration::from_secs(90), task)
            .await??
            .map_err(anyhow::Error::msg)?;
        anyhow::ensure!(answer["text"].as_str().is_some_and(|text| !text.is_empty()));
        Ok::<(), anyhow::Error>(())
    }
    .await;
    state.engine.agent.alma.shutdown().await;
    drop(state);
    std::fs::remove_dir_all(home)?;
    result
}

#[tokio::test]
#[ignore = "requires a packaged Alma Server, loopback and the handoff approval fixture"]
async fn alma_approval_loop_ui_handoff_acceptance() -> anyhow::Result<()> {
    use anyhow::Context;
    unsafe { std::env::set_var("LOOP_ALMA_TEST_APPROVAL", "1") };
    let (state, home, _) = isolated_workspace(false).await?;
    let result = async {
        let mut config = loop_core::settings::Settings::default();
        config.providers.insert(
            "fixture".into(),
            loop_core::settings::Provider {
                name: "Fixture".into(),
                base_url: alma_client::fixture::fixture_approval_model().await?,
                api_key: "local-fixture-only".into(),
                ..Default::default()
            },
        );
        config.models.insert(
            "chat".into(),
            loop_core::settings::Route {
                provider: "fixture".into(),
                model: "loop-test".into(),
                protocol: "openai".into(),
                ..Default::default()
            },
        );
        loop_core::settings::save(&state.engine.paths.settings, &config)?;
        let mut events = state.engine.bus.subscribe();
        let chat_state = state.clone();
        let task = tokio::spawn(async move {
            chat_impl(
                &chat_state,
                String::new(),
                None,
                "请运行安全的测试命令".into(),
                None,
                None,
                None,
                Some("ui-handoff-approval".into()),
                None,
                None,
            )
            .await
        });
        let mut approval_id = None;
        for _ in 0..160 {
            if let Ok(Ok(event)) =
                tokio::time::timeout(std::time::Duration::from_millis(500), events.recv()).await
            {
                if event.name == "approval"
                    && event.payload["operation"] == "alma"
                    && event.payload["kind"] == "tool"
                {
                    approval_id = event.payload["id"].as_str().map(str::to_owned);
                    break;
                }
            }
        }
        let approval_id = approval_id.context("LOOP 没有收到 Alma approval 事件")?;
        crate::alma_approve_impl(
            &state,
            approval_id,
            "allow_once".into(),
            Some("LOOP UI E2E".into()),
        )
        .await
        .map_err(anyhow::Error::msg)?;
        let answer = tokio::time::timeout(std::time::Duration::from_secs(90), task)
            .await??
            .map_err(anyhow::Error::msg)?;
        anyhow::ensure!(answer["text"].as_str().is_some_and(|text| !text.is_empty()));
        Ok::<(), anyhow::Error>(())
    }
    .await;
    state.engine.agent.alma.shutdown().await;
    unsafe { std::env::remove_var("LOOP_ALMA_TEST_APPROVAL") };
    drop(state);
    std::fs::remove_dir_all(home)?;
    result
}

#[tokio::test]
#[ignore = "requires a local Alma bundle, loopd and loopback"]
async fn alma_loop_skill_tool_roundtrip_acceptance() -> anyhow::Result<()> {
    let (state, home, _) = isolated_workspace(false).await?;
    let mut config = loop_core::settings::Settings::default();
    config.providers.insert(
        "fixture".into(),
        loop_core::settings::Provider {
            name: "Fixture".into(),
            base_url: alma_client::fixture::fixture_skill_model().await?,
            api_key: "local-fixture-only".into(),
            ..Default::default()
        },
    );
    config.models.insert(
        "chat".into(),
        loop_core::settings::Route {
            provider: "fixture".into(),
            model: "loop-test".into(),
            protocol: "openai".into(),
            ..Default::default()
        },
    );
    loop_core::settings::save(&state.engine.paths.settings, &config)?;
    let answer = tokio::time::timeout(
        std::time::Duration::from_secs(90),
        chat_impl(
            &state,
            String::new(),
            None,
            "加载 phone-execution 手机执行技能并回答当前状态".into(),
            None,
            Some(vec!["conversation.execution.phone-execution".into()]),
            None,
            Some("skill-tool-roundtrip".into()),
            None,
            None,
        ),
    )
    .await?
    .map_err(anyhow::Error::msg)?;
    anyhow::ensure!(
        answer["text"] == "Skill tool 已加载 LOOP Android 内容",
        "Skill tool 回合回复错误 {}",
        answer["text"]
    );
    state.engine.agent.alma.shutdown().await;
    drop(state);
    std::fs::remove_dir_all(home)?;
    Ok(())
}

#[tokio::test]
#[ignore = "requires a local Alma bundle, loopd and loopback"]
async fn alma_task_tool_catalog_acceptance() -> anyhow::Result<()> {
    let (state, home, _) = isolated_workspace(false).await?;
    let mut config = loop_core::settings::Settings::default();
    config.providers.insert(
        "fixture".into(),
        loop_core::settings::Provider {
            name: "Fixture".into(),
            base_url: alma_client::fixture::fixture_task_model().await?,
            api_key: "local-fixture-only".into(),
            ..Default::default()
        },
    );
    config.models.insert(
        "chat".into(),
        loop_core::settings::Route {
            provider: "fixture".into(),
            model: "loop-test".into(),
            protocol: "openai".into(),
            ..Default::default()
        },
    );
    loop_core::settings::save(&state.engine.paths.settings, &config)?;
    let answer = tokio::time::timeout(
        std::time::Duration::from_secs(90),
        chat_impl(
            &state,
            String::new(),
            None,
            "用子 Agent 检查当前 LOOP 状态".into(),
            None,
            None,
            None,
            Some("task-catalog".into()),
            None,
            None,
        ),
    )
    .await?
    .map_err(anyhow::Error::msg)?;
    anyhow::ensure!(
        answer["text"] == "LOOP 已连接",
        "Task catalog 回合回复错误 {}",
        answer["text"]
    );
    state.engine.agent.alma.shutdown().await;
    drop(state);
    std::fs::remove_dir_all(home)?;
    Ok(())
}

#[tokio::test]
#[ignore = "requires a local Alma bundle, loopd and loopback"]
async fn alma_loop_android_tool_call_acceptance() -> anyhow::Result<()> {
    use std::net::Ipv4Addr;
    use tokio::sync::oneshot;
    let (state, home, _) = isolated_workspace(false).await?;
    let token = format!("{:032x}", rand::random::<u128>());
    let listener = tokio::net::TcpListener::bind((Ipv4Addr::LOCALHOST, 0)).await?;
    let port = listener.local_addr()?.port();
    let (called, called_rx) = oneshot::channel();
    unsafe {
        std::env::set_var("LOOP_ANDROID_TOKEN", &token);
        std::env::set_var("LOOP_ANDROID_PORT", port.to_string());
    }
    let gateway_state = state.clone();
    let gateway = tokio::spawn(async move {
        let (stream, _) = listener.accept().await?;
        loop_core::android_bridge::serve_one(stream, &token, |args| {
            let gateway_state = gateway_state.clone();
            async move {
                let _ = called.send(args.clone());
                crate::android_bridge::call(&gateway_state, args).await
            }
        })
        .await
    });
    let result = async {
        let mut config = loop_core::settings::Settings::default();
        config.providers.insert(
            "fixture".into(),
            loop_core::settings::Provider {
                name: "Fixture".into(),
                base_url: alma_client::fixture::fixture_tool_model().await?,
                api_key: "local-fixture-only".into(),
                ..Default::default()
            },
        );
        config.models.insert(
            "chat".into(),
            loop_core::settings::Route {
                provider: "fixture".into(),
                model: "loop-test".into(),
                protocol: "openai".into(),
                ..Default::default()
            },
        );
        loop_core::settings::save(&state.engine.paths.settings, &config)?;
        let answer = tokio::time::timeout(
            std::time::Duration::from_secs(90),
            chat_impl(
                &state,
                String::new(),
                None,
                "列出当前 LOOP 手机".into(),
                None,
                None,
                None,
                Some("android-tool-call".into()),
                None,
                None,
            ),
        )
        .await?
        .map_err(anyhow::Error::msg)?;
        anyhow::ensure!(
            answer["text"] == "LOOP Android 工具已执行",
            "工具回合回复错误 {}",
            answer["text"]
        );
        let args = tokio::time::timeout(std::time::Duration::from_secs(5), called_rx).await??;
        anyhow::ensure!(args["tool"] == "devices", "gateway 收到的工具错误 {args}");
        Ok::<(), anyhow::Error>(())
    }
    .await;
    state.engine.agent.alma.shutdown().await;
    gateway.abort();
    unsafe {
        std::env::remove_var("LOOP_ANDROID_TOKEN");
        std::env::remove_var("LOOP_ANDROID_PORT");
    }
    drop(state);
    std::fs::remove_dir_all(home)?;
    result
}

#[tokio::test]
#[ignore = "requires a local Alma bundle, loopd and loopback"]
async fn alma_loop_domain_tool_call_acceptance() -> anyhow::Result<()> {
    let (state, home, _) = isolated_workspace(false).await?;
    let mut config = loop_core::settings::Settings::default();
    config.providers.insert(
        "fixture".into(),
        loop_core::settings::Provider {
            name: "Fixture".into(),
            base_url: alma_client::fixture::fixture_domain_tool_model().await?,
            api_key: "local-fixture-only".into(),
            ..Default::default()
        },
    );
    config.models.insert(
        "chat".into(),
        loop_core::settings::Route {
            provider: "fixture".into(),
            model: "loop-test".into(),
            protocol: "openai".into(),
            ..Default::default()
        },
    );
    loop_core::settings::save(&state.engine.paths.settings, &config)?;
    unsafe {
        std::env::set_var("LOOP_SETTINGS", &state.engine.paths.settings);
    }
    let answer = tokio::time::timeout(
        std::time::Duration::from_secs(90),
        chat_impl(
            &state,
            String::new(),
            None,
            "列出当前 LOOP 设备".into(),
            None,
            None,
            None,
            Some("domain-tool-call".into()),
            None,
            None,
        ),
    )
    .await?
    .map_err(anyhow::Error::msg)?;
    anyhow::ensure!(
        answer["text"] == "LOOP domain 执行器已执行",
        "domain 工具回合回复错误 {}",
        answer["text"]
    );
    state.engine.agent.alma.shutdown().await;
    unsafe {
        std::env::remove_var("LOOP_SETTINGS");
    }
    drop(state);
    std::fs::remove_dir_all(home)?;
    Ok(())
}

#[tokio::test]
#[ignore = "requires a local Alma bundle, loopd and loopback"]
async fn alma_loop_browser_state_tool_call_acceptance() -> anyhow::Result<()> {
    let (state, home, _) = isolated_workspace(false).await?;
    let mut config = loop_core::settings::Settings::default();
    config.providers.insert(
        "fixture".into(),
        loop_core::settings::Provider {
            name: "Fixture".into(),
            base_url: alma_client::fixture::fixture_browser_tool_model().await?,
            api_key: "local-fixture-only".into(),
            ..Default::default()
        },
    );
    config.models.insert(
        "chat".into(),
        loop_core::settings::Route {
            provider: "fixture".into(),
            model: "loop-test".into(),
            protocol: "openai".into(),
            ..Default::default()
        },
    );
    loop_core::settings::save(&state.engine.paths.settings, &config)?;
    unsafe {
        std::env::set_var("LOOP_SETTINGS", &state.engine.paths.settings);
    }
    let answer = tokio::time::timeout(
        std::time::Duration::from_secs(90),
        chat_impl(
            &state,
            String::new(),
            None,
            "读取浏览器账号状态".into(),
            None,
            None,
            None,
            Some("browser-tool-call".into()),
            None,
            None,
        ),
    )
    .await?
    .map_err(anyhow::Error::msg)?;
    anyhow::ensure!(
        answer["text"] == "LOOP 浏览器状态已读取",
        "browser 工具回合回复错误 {}",
        answer["text"]
    );
    state.engine.agent.alma.shutdown().await;
    unsafe {
        std::env::remove_var("LOOP_SETTINGS");
    }
    drop(state);
    std::fs::remove_dir_all(home)?;
    Ok(())
}

#[tokio::test]
#[ignore = "requires a local Alma bundle, loopd and loopback"]
async fn alma_loop_computer_state_tool_call_acceptance() -> anyhow::Result<()> {
    let (state, home, _) = isolated_workspace(false).await?;
    let mut config = loop_core::settings::Settings::default();
    config.providers.insert(
        "fixture".into(),
        loop_core::settings::Provider {
            name: "Fixture".into(),
            base_url: alma_client::fixture::fixture_computer_tool_model().await?,
            api_key: "local-fixture-only".into(),
            ..Default::default()
        },
    );
    config.models.insert(
        "chat".into(),
        loop_core::settings::Route {
            provider: "fixture".into(),
            model: "loop-test".into(),
            protocol: "openai".into(),
            ..Default::default()
        },
    );
    loop_core::settings::save(&state.engine.paths.settings, &config)?;
    unsafe {
        std::env::set_var("LOOP_SETTINGS", &state.engine.paths.settings);
    }
    let answer = tokio::time::timeout(
        std::time::Duration::from_secs(90),
        chat_impl(
            &state,
            String::new(),
            None,
            "读取当前电脑任务状态".into(),
            None,
            None,
            None,
            Some("computer-tool-call".into()),
            None,
            None,
        ),
    )
    .await?
    .map_err(anyhow::Error::msg)?;
    anyhow::ensure!(
        answer["text"] == "LOOP 电脑任务状态已读取",
        "computer 工具回合回复错误 {}",
        answer["text"]
    );
    state.engine.agent.alma.shutdown().await;
    unsafe {
        std::env::remove_var("LOOP_SETTINGS");
    }
    drop(state);
    std::fs::remove_dir_all(home)?;
    Ok(())
}

#[tokio::test]
#[ignore = "requires loopd, a foreground Xiaohongshu or Douyin fixture and a connected test phone"]
async fn android_stdio_readonly_search() -> anyhow::Result<()> {
    use std::process::Stdio;
    use tokio::io::{AsyncBufReadExt, AsyncWriteExt, BufReader};
    let (state, home, _) = isolated_phones().await?;
    let phone = std::env::var("LOOP_ANDROID_TEST_PHONE")?;
    let douyin = std::env::var("LOOP_ANDROID_TEST_APP").as_deref() == Ok("douyin");
    let (app, keyword, category) = if douyin {
        ("com.ss.android.ugc.aweme", "狗狗", "视频")
    } else {
        ("com.xingin.xhs", "咖啡", "综合")
    };
    let token = format!("{:032x}", rand::random::<u128>());
    let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await?;
    let mut proc = tokio::process::Command::new(std::env::var("LOOP_ANDROID_TEST_CLI")?)
        .arg("android-mcp")
        .env("LOOP_ANDROID_TOKEN", &token)
        .env(
            "LOOP_ANDROID_PORT",
            listener.local_addr()?.port().to_string(),
        )
        .stdin(Stdio::piped())
        .stdout(Stdio::piped())
        .kill_on_drop(true)
        .spawn()?;
    let mut stdin = proc.stdin.take().unwrap();
    let mut lines = BufReader::new(proc.stdout.take().unwrap()).lines();
    for (i, method) in [
        "initialize",
        "tools/list",
        "devices",
        "observe",
        "wait",
        "navigate",
        "locate",
    ]
    .iter()
    .enumerate()
    {
        let mut args = json!({"phoneId":phone,"package":app});
        match *method {
            "devices" => args = json!({}),
            "wait" => {
                args["timeoutMs"] = json!(4000);
                args["condition"] = json!({"kind":"package","value":app});
            }
            "navigate" => {
                args["keyword"] = json!(keyword);
                if douyin {
                    args["category"] = json!(category);
                }
            }
            "locate" => args["selector"] = json!({"text":category}),
            _ => {}
        }
        let rpc = if i < 2 { *method } else { "tools/call" };
        let request = json!({"jsonrpc":"2.0","id":i,"method":rpc,"params":{"name":format!("loop_android_{method}"),"arguments":args}});
        stdin.write_all(format!("{request}\n").as_bytes()).await?;
        if i >= 2 {
            let (stream, _) =
                tokio::time::timeout(std::time::Duration::from_secs(5), listener.accept())
                    .await??;
            loop_core::android_bridge::serve_one(stream, &token, |args| {
                crate::android_bridge::call(&state, args)
            })
            .await?;
        }
        let raw = tokio::time::timeout(std::time::Duration::from_secs(5), lines.next_line())
            .await??
            .unwrap();
        let result: Value = serde_json::from_str(&raw)?;
        assert_eq!(result["id"], i);
        let reply = &result["result"];
        if reply["isError"] == true {
            anyhow::bail!("{method}: {}", reply["content"][0]["text"]);
        }
        if i < 2 {
            continue;
        }
        let value: Value = serde_json::from_str(reply["content"][0]["text"].as_str().unwrap())?;
        match *method {
            "devices" => assert!(
                value["devices"]
                    .as_array()
                    .unwrap()
                    .iter()
                    .any(|p| p["phoneId"] == phone)
            ),
            "wait" => assert_eq!(value["status"], "matched"),
            "locate" if douyin => assert!(
                value["elements"]
                    .as_array()
                    .unwrap()
                    .iter()
                    .any(|n| n["text"] == category && n["selected"] == true)
            ),
            _ => assert!(
                value["count"].as_u64().unwrap_or(0) > 0,
                "missing {method} result"
            ),
        }
        assert!(!state.engine.orch.is_reserved(&phone));
    }
    state.engine.orch.takeover(&phone).take();
    assert!(
        crate::android_bridge::call(
            &state,
            json!({"tool":"observe","phoneId":phone,"package":app})
        )
        .await
        .is_err()
    );
    let mut actions = 0;
    for entry in std::fs::read_dir(&state.engine.paths.runs)? {
        if let Ok(log) = std::fs::read_to_string(entry?.path().join("host-audit.jsonl")) {
            assert!(!log.contains(keyword));
            actions += log.matches("succeeded").count();
        }
    }
    if douyin {
        assert!(actions <= 2);
    } else {
        assert!((1..=3).contains(&actions));
    }
    eprintln!("{app} selected={category} audited={actions}");
    drop(stdin);
    proc.kill().await.ok();
    drop(state);
    std::fs::remove_dir_all(home)?;
    Ok(())
}

#[tokio::test]
#[ignore = "requires LOOP_ANDROID_TEST_PHONE on Xiaohongshu home or search, local one-shot exploration"]
async fn idle_search_exploration() -> anyhow::Result<()> {
    use anyhow::{Context, ensure};
    use loop_core::{engine_host, gateway::Gateway, idle};
    use loop_device::device::{Action, Device, ObserveMode};
    let (state, home, _) = isolated_phones().await?;
    let serial = std::env::var("LOOP_ANDROID_TEST_PHONE")?;
    let app = "com.xingin.xhs";
    let result = async {
        loop_core::settings::save(&state.engine.paths.settings, &Default::default())?;
        let phone = loop_core::view::phones(&state.store)?
            .into_iter()
            .find(|p| p.serial == serial)
            .context("测试手机未连接")?
            .id;
        let (part, _) = crate::app_knowledge::partition(&state, &phone, app, None)?;
        std::fs::create_dir_all(&part.dir)?;
        idle::write_scope_manifest(&part.dir, &phone, app, &[])?;
        let device = Device::new(serial.clone(), state.mgr.clone());
        let env = device.app_environment(app).await?;
        let gateway = Gateway::read_only(engine_host::single_dispatch(device), Default::default());
        for _ in 0..3 {
            let frame = gateway.observe(ObserveMode::Tree).await?;
            ensure!(frame.is_in_foreground(app), "需要小红书前台");
            let activity = frame.foreground.as_deref().unwrap_or_default();
            if activity.ends_with(".IndexActivityV2") {
                break;
            }
            ensure!(
                activity.ends_with(".GlobalSearchActivity"),
                "需要小红书首页或搜索页"
            );
            gateway.act(&Action::Back).await?;
            tokio::time::sleep(std::time::Duration::from_millis(1200)).await;
        }
        let takeover = state.engine.orch.takeover(&phone);
        takeover.take();
        let request = crate::idle::exploration::Request::Queue {
            scope: part.scope.clone(),
            request: "0".repeat(36),
        };
        crate::idle::exploration::change(&state, request).map_err(anyhow::Error::msg)?;
        crate::idle::tick(&state.engine).await?;
        ensure!(idle::pending_exploration(&state.store, loop_core::runlog::now_ms())?.is_some());
        takeover.release();
        crate::idle::tick(&state.engine).await?;
        let rows = idle::learned_since(&state.store, 0)?;
        ensure!(
            rows.len() == 1 && rows[0].outcome == "success",
            "探索未完成 {:?}",
            rows.first().map(|r| &r.change)
        );
        ensure!(!state.engine.orch.is_reserved(&phone));
        let root = crate::phone_engine_settings::default_root();
        let inventory = engine_host::knowledge_inventory(
            &root,
            &part.dir,
            &serial,
            app,
            &env.version,
            &env.locale,
        )
        .await?;
        let skill = &inventory["skills"][0];
        ensure!(
            skill["source"] == "exploration" && skill["verified"] == false && skill["steps"] == 1
        );
        ensure!(!part.dir.join("trajectory").exists() && !part.dir.join("outbox").exists());
        eprintln!(
            "idle exploration {} duration={}ms cost={} candidate=1 verified=0",
            env.version, rows[0].duration_ms, rows[0].cost_cny
        );
        Ok(())
    }
    .await;
    drop(state);
    std::fs::remove_dir_all(home)?;
    result
}

#[tokio::test]
#[ignore = "requires LOOP_ANDROID_TEST_PHONE on the Xiaohongshu home page, opens search twice"]
async fn demonstrated_search_trial() -> anyhow::Result<()> {
    use anyhow::{Context, ensure};
    use loop_core::{engine_host, gateway::Gateway, teach::TeachEvent};
    use loop_device::device::{Action, Device, ObserveMode};
    use std::time::Duration;
    let (state, home, _) = isolated_phones().await?;
    let phone = std::env::var("LOOP_ANDROID_TEST_PHONE")?;
    let app = "com.xingin.xhs";
    let result = async {
        loop_core::settings::save(&state.engine.paths.settings, &Default::default())?;
        let (part, serial) = crate::app_knowledge::partition(&state, &phone, app, None)?;
        let device = Device::new(serial.clone(), state.mgr.clone());
        let env = device.app_environment(app).await?;
        let gw = Gateway::read_only(engine_host::single_dispatch(device), Default::default());
        let restore = || async {
            for _ in 0..3 {
                let screen = gw.observe(ObserveMode::Tree).await?;
                ensure!(screen.is_in_foreground(app), "请先打开小红书");
                let activity = screen.foreground.as_deref().unwrap_or_default();
                if activity.ends_with(".IndexActivityV2") {
                    return Ok(());
                }
                ensure!(
                    activity.ends_with(".GlobalSearchActivity"),
                    "请先回到小红书首页"
                );
                gw.act(&Action::Back).await?;
                tokio::time::sleep(Duration::from_millis(1200)).await;
            }
            anyhow::bail!("返回小红书首页超时")
        };
        restore().await?;
        crate::teach_cmds::start_recording(&state, phone.clone(), Some(app), None)
            .await
            .map_err(anyhow::Error::msg)?;
        let frame = gw.observe(ObserveMode::Tree).await?;
        ensure!(
            frame.is_in_foreground(app)
                && frame
                    .foreground
                    .as_deref()
                    .is_some_and(|s| s.ends_with(".IndexActivityV2")),
            "请先回到小红书首页"
        );
        let tree = frame.tree.context("读屏失败")?;
        let targets: Vec<_> = tree
            .interesting()
            .filter(|n| {
                n.package == app
                    && n.enabled
                    && n.clickable
                    && (n.text == "搜索" || n.desc == "搜索")
            })
            .collect();
        ensure!(targets.len() == 1, "搜索入口不唯一");
        let (x, y) = targets[0].bounds.center();
        let bounds = tree.root_bounds();
        let event = TeachEvent::Tap {
            x: f64::from(x - bounds.left) / f64::from(bounds.width()),
            y: f64::from(y - bounds.top) / f64::from(bounds.height()),
            long: false,
        };
        crate::teach_cmds::teach_event_impl(event).map_err(anyhow::Error::msg)?;
        gw.act(&Action::Tap { x, y }).await?;
        tokio::time::sleep(Duration::from_secs(2)).await;
        crate::teach_cmds::save_search(&state).await?;
        let root = crate::phone_engine_settings::default_root();
        let inventory = || {
            engine_host::knowledge_inventory(
                &root,
                &part.dir,
                &serial,
                app,
                &env.version,
                &env.locale,
            )
        };
        let pending = inventory().await?;
        let skill = &pending["skills"][0];
        ensure!(
            skill["source"] == "demonstration" && skill["verified"] == false,
            "没有待复验的示范"
        );
        let request = serde_json::from_value(json!({
            "phoneId": phone, "package": app, "scope": part.scope, "version": env.version,
            "requestId": loop_core::runlog::new_id("demo"),
            "trial": {"skillId":skill["id"],"playbookId":skill["trial"],"version":skill["version"]}
        }))?;
        restore().await?;
        crate::takeover::end_setup(&state.engine, &phone).map_err(anyhow::Error::msg)?;
        let reply = crate::app_knowledge::verify(&state, request).await?;
        ensure!(
            inventory().await?["skills"][0]["verified"] == true,
            "{reply}"
        );
        ensure!(!state.engine.orch.is_reserved(&phone), "复验未释放设备");
        eprintln!("{} {reply}", env.version);
        Ok(())
    }
    .await;
    let _ = crate::teach_cmds::teach_cancel_impl();
    drop(state);
    std::fs::remove_dir_all(home)?;
    result
}

#[tokio::test]
#[ignore = "requires LOOP_ANDROID_TEST_PHONE on a Douyin video with a scrollable comments panel"]
async fn douyin_comment_panel() -> anyhow::Result<()> {
    use anyhow::{Context, ensure};
    use loop_core::{engine_host, gateway::Gateway};
    use loop_device::device::{Action, Device, ObserveMode};
    use std::time::Duration;
    let (state, home, _) = isolated_phones().await?;
    let serial = std::env::var("LOOP_ANDROID_TEST_PHONE")?;
    let app = "com.ss.android.ugc.aweme";
    let result = async {
        let phone = loop_core::view::phones(&state.store)?
            .into_iter()
            .find(|p| p.serial == serial)
            .context("测试手机未连接")?
            .id;
        let device = Device::new(serial, state.mgr.clone());
        let env = device.app_environment(app).await?;
        let gw = Gateway::read_only(
            engine_host::single_dispatch(device),
            state.engine.orch.takeover(&phone),
        );
        let entry = async || -> anyhow::Result<_> {
            let frame = gw.observe(ObserveMode::Tree).await?;
            ensure!(frame.is_in_foreground(app), "请先打开抖音推荐视频");
            let tree = frame.tree.context("读屏失败")?;
            ensure!(loop_core::popups::find(&tree, Some(app), &[], &[], true).is_none());
            ensure!(
                !tree
                    .nodes
                    .iter()
                    .any(|n| n.password || n.short_class() == "EditText" && n.focused)
            );
            let label = regex::Regex::new(r"^评论[0-9.万]+，按钮$")?;
            let candidates: Vec<_> = tree
                .interesting()
                .filter(|n| {
                    n.package == app
                        && n.enabled
                        && n.clickable
                        && label.is_match(&n.desc)
                        && n.bounds.left > tree.root_bounds().width() * 3 / 4
                })
                .collect();
            ensure!(candidates.len() == 1, "未找到唯一的评论计数按钮");
            let n = candidates[0];
            Ok((frame.foreground, n.id.clone(), n.bounds))
        };
        let initial = gw.observe(ObserveMode::Tree).await?;
        if initial
            .tree
            .as_ref()
            .and_then(loop_core::popups::comment_panel)
            .is_none()
        {
            let first = entry().await?;
            ensure!(entry().await? == first, "评论入口变化");
            let (x, y) = first.2.center();
            gw.act(&Action::Tap { x, y }).await?;
            tokio::time::sleep(Duration::from_millis(1400)).await;
        }
        let panel = async || -> anyhow::Result<_> {
            let frame = gw.observe(ObserveMode::Tree).await?;
            ensure!(frame.is_in_foreground(app), "前台已变化");
            let tree = frame.tree.context("读屏失败")?;
            let (list, _) = loop_core::popups::comment_panel(&tree).context("无法确认评论区")?;
            let b = list.bounds;
            let content: Vec<_> = tree
                .nodes
                .iter()
                .filter(|n| {
                    n.package == app
                        && n.bounds.top >= b.top
                        && n.bounds.bottom <= b.bottom
                        && !n.text.is_empty()
                })
                .map(|n| n.text.clone())
                .collect();
            ensure!(content.len() >= 3, "评论区内容不足");
            Ok((frame.foreground, list.id.clone(), b, content))
        };
        let (activity, id, b, before) = panel().await?;
        crate::android_bridge::call(
            &state,
            json!({"tool":"scroll","phoneId":phone,"package":app,
            "bounds":[b.left,b.top,b.right,b.bottom],"direction":"up"}),
        )
        .await?;
        tokio::time::sleep(Duration::from_millis(900)).await;
        let (after_activity, after_id, after_bounds, after) = panel().await?;
        ensure!(
            activity == after_activity && id == after_id && b == after_bounds && before != after,
            "评论列表未滚动或页面发生变化"
        );
        ensure!(!state.engine.orch.is_reserved(&phone));
        eprintln!(
            "douyin {} panel={b:?} text_count={}→{} released=true",
            env.version,
            before.len(),
            after.len()
        );
        Ok(())
    }
    .await;
    drop(state);
    std::fs::remove_dir_all(home)?;
    result
}

#[tokio::test]
#[ignore = "requires a foreground Meituan fixture with one visible scroll container"]
async fn android_meituan_scroll() -> anyhow::Result<()> {
    use anyhow::{Context, ensure};
    let (state, home, _) = isolated_phones().await?;
    let phone = std::env::var("LOOP_ANDROID_TEST_PHONE")?;
    let app = "com.sankuai.meituan";
    let result = async {
        let before = crate::android_bridge::call(
            &state,
            json!({"tool":"observe","phoneId":phone,"package":app}),
        )
        .await?;
        let rows = before["elements"].as_array().context("未取得应用控件")?;
        let containers: Vec<_> = rows
            .iter()
            .filter(|n| n["scrollable"] == true && n["enabled"] == true)
            .collect();
        ensure!(
            containers.len() == 1 && before["truncated"] == false,
            "首页需要唯一可见的滚动区"
        );
        let bounds = &containers[0]["bounds"];
        let after = crate::android_bridge::call(
            &state,
            json!({"tool":"scroll","phoneId":phone,
            "package":app,"bounds":bounds,"direction":"up"}),
        )
        .await?;
        ensure!(
            after["app"] == app && after["activity"] == before["activity"],
            "页面发生跳转"
        );
        ensure!(!state.engine.orch.is_reserved(&phone), "占用未释放");
        eprintln!(
            "scroll bounds={bounds} changed={}",
            before["elements"] != after["elements"]
        );
        Ok(())
    }
    .await;
    drop(state);
    std::fs::remove_dir_all(home)?;
    result
}

#[tokio::test]
#[ignore = "requires LOOP_ANDROID_TEST_PHONE and LOOP_APP_SCENE on a prepared Meituan or WeChat page"]
async fn android_app_page_acceptance() -> anyhow::Result<()> {
    use anyhow::{Context, ensure};
    use loop_core::{engine_host, gateway::Gateway};
    use loop_device::{
        device::{Device, ObserveMode},
        uitree::Rect,
    };
    use std::{process::Stdio, time::Duration};
    use tokio::io::AsyncWriteExt;

    let serial = std::env::var("LOOP_ANDROID_TEST_PHONE")?;
    let scene = std::env::var("LOOP_APP_SCENE")?;
    let app = match scene.as_str() {
        "left" | "right" | "bottom" => "com.sankuai.meituan",
        "search" | "chat" => "com.tencent.mm",
        _ => anyhow::bail!("场景须为 left、right、bottom、search 或 chat"),
    };
    let (state, home, _) = isolated_phones().await?;
    let result = async {
        let phone = loop_core::view::phones(&state.store)?
            .into_iter()
            .find(|p| p.serial == serial)
            .context("指定测试手机未连接")?
            .id;
        let device = Device::new(serial, state.mgr.clone());
        let env = device.app_environment(app).await?;
        let gw = Gateway::read_only(
            engine_host::single_dispatch(device),
            state.engine.orch.takeover(&phone),
        );
        let inspect = async || -> anyhow::Result<_> {
            let frame = gw.observe(ObserveMode::Tree).await?;
            ensure!(frame.is_in_foreground(app), "请先准备指定的应用页面");
            let tree = frame.tree.context("读屏失败")?;
            ensure!(!tree.nodes.iter().any(|n| n.password), "检测到密码控件");
            let activity = frame
                .foreground
                .as_deref()
                .and_then(|s| s.split_once('/'))
                .map(|(_, activity)| activity);
            let input = json!({"scene": scene, "frame": {"pkg": app, "activity": activity,
                "treeXml": tree.raw_xml().context("缺少控件树")?, "png": null, "screen": null }});
            let mut child = tokio::process::Command::new("node")
                .arg(
                    std::path::Path::new(env!("CARGO_MANIFEST_DIR"))
                        .join("../engine/scripts/eval/app-page.ts"),
                )
                .stdin(Stdio::piped())
                .stdout(Stdio::piped())
                .kill_on_drop(true)
                .spawn()?;
            child
                .stdin
                .take()
                .context("无法输入测试帧")?
                .write_all(&serde_json::to_vec(&input)?)
                .await?;
            let output =
                tokio::time::timeout(Duration::from_secs(10), child.wait_with_output()).await??;
            ensure!(output.status.success(), "引擎页面核验失败");
            let check: serde_json::Value = serde_json::from_slice(&output.stdout)?;
            ensure!(
                check["scene"] == scene,
                "当前页面与指定场景不符或无法唯一定位"
            );
            let mut content = Vec::new();
            let mut id = String::new();
            if app == "com.sankuai.meituan" {
                let [left, top, right, bottom]: [i32; 4] =
                    serde_json::from_value(check["bounds"].clone())?;
                let bounds = Rect {
                    left,
                    top,
                    right,
                    bottom,
                };
                let mut lists = tree.interesting().filter(|n| {
                    n.package == app && n.enabled && n.scrollable && n.bounds == bounds
                });
                id = lists.next().context("滚动容器不属于目标应用")?.id.clone();
                ensure!(lists.next().is_none(), "同一区域有多个列表");
                for item in tree
                    .interesting()
                    .filter(|n| n.package == app && n.has_label() && !n.scrollable)
                {
                    let (x, y) = item.bounds.center();
                    if (left..right).contains(&x) && (top..bottom).contains(&y) {
                        content.push((item.text.clone(), item.desc.clone()));
                    }
                }
                ensure!(!content.is_empty(), "容器内缺少可复查内容");
            }
            Ok((frame.foreground, check, id, content))
        };
        let (activity, check, id, before) = inspect().await?;
        let (current, second, current_id, stable) = inspect().await?;
        ensure!(
            activity == current && check == second && id == current_id && before == stable,
            "页面条件不稳定"
        );
        if app == "com.sankuai.meituan" {
            crate::android_bridge::call(
                &state,
                json!({"tool":"scroll", "phoneId":phone,
                "package":app,"bounds":check["bounds"],"direction":"up"}),
            )
            .await?;
            tokio::time::sleep(Duration::from_millis(900)).await;
            let (next, checked, after_id, after) = inspect().await?;
            ensure!(
                activity == next && check == checked && id == after_id && before != after,
                "目标容器内容未变化或发生了页面跳转"
            );
            eprintln!("items={}→{}", before.len(), after.len());
        }
        ensure!(!state.engine.orch.is_reserved(&phone), "占用未释放");
        eprintln!("{app} {} {check} released=true", env.version);
        Ok(())
    }
    .await;
    drop(state);
    std::fs::remove_dir_all(home)?;
    result
}

#[tokio::test]
#[ignore = "LOOP_LATENCY_PHONE selects a test phone for local app launch and a single list gesture"]
async fn instant_phone_chat_acceptance() -> anyhow::Result<()> {
    use anyhow::{Context, ensure};
    use std::time::{Duration, Instant};
    let serial = std::env::var("LOOP_LATENCY_PHONE")?;
    let (state, home, _) = isolated_phones().await?;
    let engine_root = std::path::Path::new(env!("CARGO_MANIFEST_DIR")).join("../engine");
    std::fs::write(
        &state.engine.paths.settings,
        json!({"engine":engine_root}).to_string(),
    )?;
    let mirrored = std::env::var_os("LOOP_TEST_MIRROR").is_some();
    if mirrored {
        state.mgr.ensure(&serial).await?;
    }
    let phone = loop_core::view::phones(&state.store)?
        .into_iter()
        .find(|p| p.serial == serial)
        .context("测试手机未连接")?;
    let result = async {
        let stale = chat_impl(
            &state,
            String::new(),
            None,
            "向上滑一次".into(),
            Some(vec![Mention {
                kind: "phone".into(),
                id: "removed-phone".into(),
            }]),
            None,
            None,
            None,
            None,
            None,
        )
        .await;
        ensure!(stale.is_err_and(|s| s.contains("重新选择")));
        let send = async |text: &str| -> anyhow::Result<_> {
            if mirrored {
                crate::desktop_voice::prepare_phone(&state, &phone.id).await?;
                tokio::time::sleep(Duration::from_millis(500)).await;
            }
            let started = Instant::now();
            // Exercise the desktop wire format and persisted card. Both marks
            // are synthetic here, so this test cannot measure ASR latency.
            let mark = loop_core::runlog::now_ms();
            let speech = json!({"speechEndMs":mark, "recognizedMs":mark});
            let request: ChatInput = serde_json::from_value(json!({
                "threadId":"", "text":text, "mentions":[{"kind":"phone", "id":phone.id}],
                "speech":speech,
            }))?;
            let response = timed_chat(
                &state,
                request.thread_id,
                request.project_id,
                request.text,
                request.mentions,
                request.skills,
                request.files,
                request.stream_key,
                request.thinking,
                request.modes,
                request.speech,
            )
            .await
            .map_err(anyhow::Error::msg)?;
            let registered = started.elapsed();
            let action = &response["action"];
            ensure!(
                action["instant"] == true && action["phoneId"] == phone.id,
                "没有命中选中的手机"
            );
            ensure!(
                action["timing"]["submittedMs"].as_i64()
                    <= action["timing"]["registeredMs"].as_i64()
            );
            let id = action["errandId"].as_str().context("没有登记任务")?;
            let task = tokio::time::timeout(Duration::from_secs(45), async {
                loop {
                    let task = loop_core::phone_task::get(&state.store, id)?;
                    if task.is_over() && !state.engine.orch.is_reserved(&phone.id) {
                        break Ok::<_, anyhow::Error>(task);
                    }
                    tokio::time::sleep(Duration::from_millis(25)).await;
                }
            })
            .await??;
            ensure!(crate::phone_tools::instant::registered(&state.store, &task));
            let (_, card) = loop_core::chat::message_action(&state.store, &task.message_id)?;
            let timing = &card["timing"];
            ensure!(timing["speech"] == speech, "语音计时未随任务卡保存");
            ensure!(timing["submittedMs"].as_i64().is_some_and(|at| at >= mark));
            ensure!(
                timing["finishedMs"].is_i64() && timing["verifiedMs"].is_i64(),
                "缺少结束计时"
            );
            eprintln!("timing={timing}");
            for entry in &task.history {
                let op = &entry["action"];
                eprintln!(
                    "{} via={} device_ms={} preflight_ms={} dispatched_ms={:?}",
                    op["kind"],
                    op["via"],
                    op["device_ms"],
                    op["preflight_ms"],
                    op["dispatch_at_ms"].as_i64().map(|ms| ms - task.created_at)
                );
                if mirrored
                    && matches!(op["kind"].as_str(), Some("swipe" | "home" | "back" | "tap"))
                {
                    ensure!(op["via"] == "scrcpy", "没有走投屏控制");
                    ensure!(
                        op["queue_ms"].is_u64() && op["write_ms"].is_u64(),
                        "缺少投屏写入计时"
                    );
                    eprintln!("queue_ms={} write_ms={}", op["queue_ms"], op["write_ms"]);
                }
            }
            eprintln!(
                "{text} registered_ms={} finished_ms={} status={} steps={} cost={}",
                registered.as_millis(),
                started.elapsed().as_millis(),
                task.status,
                task.steps.len(),
                task.cost_cny
            );
            ensure!(
                task.status == "done" && task.cost_cny == 0. && task.result.is_some(),
                "任务未通过核验 {:?}",
                task.error
            );
            Ok(task)
        };
        if std::env::var_os("LOOP_SEARCH_LATENCY").is_some() {
            for (goal, term) in [
                ("在小红书搜咖啡", "咖啡"),
                ("在抖音搜猫咪", "猫咪"),
                ("在小红书搜露营", "露营"),
                ("在抖音搜狗狗", "狗狗"),
            ] {
                let task = send(goal).await?;
                ensure!(task.result.as_deref().is_some_and(|s| s.contains(term)));
                let device = loop_device::device::Device::new(&serial, state.mgr.clone());
                let after = device.observe(loop_device::device::ObserveMode::Tree).await;
                ensure!(after.foreground_package() == task.app.as_deref());
                let nodes = after.tree.context("无法独立读取搜索结果")?.nodes;
                ensure!(nodes.iter().any(|n| n.text == term && n.bounds.top < 360));
                ensure!(nodes.iter().any(|n| n.text == "综合" && n.selected));
                if term == "咖啡" {
                    let same = send(goal).await?;
                    ensure!(
                        same.steps.is_empty(),
                        "同词已在综合结果页，不能重复输入或搜索"
                    );
                }
                if matches!(term, "露营" | "狗狗") {
                    ensure!(!task.steps.is_empty(), "不同关键词必须有新动作");
                }
            }
            send("回到手机桌面").await?;
            return Ok(());
        }
        let opened = send("只打开小红书").await?;
        ensure!(opened.app.as_deref() == Some("com.xingin.xhs"));
        let device = loop_device::device::Device::new(&serial, state.mgr.clone());
        for _ in 0..3 {
            let activity = device.foreground().await?.unwrap_or_default();
            if !activity.starts_with("com.xingin.xhs/")
                || !(activity.ends_with(".MsgCenterActivity")
                    || activity.ends_with(".GlobalSearchActivity"))
            {
                break;
            }
            let back = send("返回上一页").await?;
            ensure!(back.steps.len() == 1);
        }
        let before = device.observe(loop_device::device::ObserveMode::Tree).await;
        ensure!(
            before.is_in_foreground("com.xingin.xhs")
                && before
                    .foreground
                    .as_deref()
                    .is_some_and(|s| s.ends_with(".IndexActivityV2")),
            "请使用小红书首页测试手势"
        );
        let samples = std::env::var("LOOP_SWIPE_SAMPLES")
            .unwrap_or_else(|_| "1".into())
            .parse::<usize>()?;
        ensure!((1..=30).contains(&samples));
        for _ in 0..samples {
            let swiped = send("向上滑一次").await?;
            ensure!(swiped.steps.len() == 1 && swiped.result.unwrap().contains("滑动一次"));
        }
        let home = send("回到手机桌面").await?;
        ensure!(home.steps.len() == 1);
        Ok(())
    }
    .await;
    loop_device::reader::stop(&serial).await;
    state.mgr.stop_all();
    drop(state);
    std::fs::remove_dir_all(home)?;
    result
}

#[tokio::test]
#[ignore = "requires connected Android phones; read-only, isolated chat database"]
async fn device_query_chat_acceptance() -> anyhow::Result<()> {
    use loop_core::Store;
    let (state, home, count) = isolated_phones().await?;
    let store = state.store.clone();
    let engine = state.engine.clone();
    let orch = engine.orch.clone();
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
