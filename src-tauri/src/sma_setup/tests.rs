use super::*;

#[test]
fn sma_chat_access_preserves_plugin_failures_and_distinguishes_switches() -> Result<()> {
    let root = std::env::temp_dir().join(loop_core::runlog::new_id("sma-access"));
    let path = root.join("settings.json");
    let plugin = root.join("plugins/sma");
    let installing = json!({"phase":"installing", "stage":"driver", "ready":false});
    let blocked = || {
        check_access(&path, &installing, true)
            .unwrap_err()
            .to_string()
    };
    assert!(blocked().contains("未安装"));
    std::fs::create_dir_all(&plugin)?;
    let configure = |state: Value| {
        let mut s = settings::Settings::default();
        s.extra.insert("plugins".into(), json!({"sma":state}));
        settings::save(&path, &s)
    };
    configure(json!({"enabled":false}))?;
    assert!(blocked().contains("已停用"));
    configure(json!({"enabled":true}))?;
    assert!(blocked().contains("等待运行授权"));
    configure(json!({"enabled":true,"approvedAt":1}))?;
    assert!(blocked().contains("程序缺失"));
    std::fs::write(plugin.join(binary()), b"fixture")?;
    check_access(&path, &installing, true)?;

    let failed = json!({"phase":"error","stage":"plugin","error":"sma-mcp 超出单文件限制"});
    let reason = check_access(&path, &failed, true).unwrap_err().to_string();
    assert!(reason.contains("初始化失败") && reason.contains("超出单文件限制"));
    assert!(!reason.contains("对话权限"));
    configure(json!({"enabled":true,"approvedAt":1,"chat":false}))?;
    assert!(blocked().contains("对话权限已关闭"));
    check_access(&path, &installing, false)?;
    std::fs::remove_dir_all(root)?;
    Ok(())
}

/// 模型选定脚本 → 宿主工具 → 任务卡 → 真实执行 → 结果与轨迹。
/// 单独运行此用例，LOOP_SETTINGS 必须指向预先装好组件的临时目录；默认止于确认前。
/// SMA_INTERRUPT=stop 或 takeover 验证中断。接管时可用 SMA_PARALLEL_SERIAL
/// 指定另一台已打开抖音推荐流的设备，验证其 45 秒纯浏览独立完成。
#[tokio::test]
#[ignore = "仅限明确授权的测试手机，单独运行，禁止在 CI 或正式配置中执行"]
async fn sma_confirmed_browse_acceptance() -> anyhow::Result<()> {
    use crate::{
        commands::AppState,
        engine::{AgentSlot, Engine, Paths},
        phone_task_cmds,
    };
    use anyhow::{Context, ensure};
    use loop_core::{Store, orchestrator::Orchestrator, phone_task};
    use loop_device::{adb, device::Device, reader, scrcpy::SessionManager, uitree::UiTree};
    use serde_json::Value;
    use std::{
        sync::Arc,
        time::{Duration, Instant},
    };
    let settings =
        PathBuf::from(std::env::var_os("LOOP_SETTINGS").context("需独立 LOOP_SETTINGS")?);
    let home = settings.parent().unwrap().canonicalize()?;
    ensure!(
        home.starts_with(std::env::temp_dir().canonicalize()?)
            && home
                .file_name()
                .unwrap()
                .to_string_lossy()
                .starts_with("loop-natural.")
    );
    let serial = std::env::var("SMA_BROWSE_SERIAL")?;
    ensure!(crate::sma::catalog::safe_serial(&serial));
    let mut view = call("sma_setup", json!({})).await?;
    while matches!(view["phase"].as_str(), Some("checking" | "installing")) {
        tokio::time::sleep(Duration::from_millis(500)).await;
        view = call("sma_status", json!({})).await?;
    }
    ensure!(view["ready"] == true, "插件环境未就绪");
    *VIEW.lock().unwrap() = view;
    let store = Arc::new(Store::memory()?);
    let account_id = store.add_platform_account(&serial, "cn", "验收账号", "xhs")?;
    let jar = PathBuf::from(env!("CARGO_MANIFEST_DIR")).join("resources/scrcpy-server");
    let mgr = SessionManager::new(jar.clone());
    let agent = Arc::new(AgentSlot::new(store.clone()));
    let mirrors = mgr.clone();
    let bound = serial.clone();
    let second = std::env::var("SMA_PARALLEL_SERIAL").ok();
    let peer = second.clone();
    let orch = Orchestrator::new(
        store.clone(),
        agent.clone(),
        Arc::new(move |endpoint| {
            let target = endpoint.strip_prefix("adb:").unwrap();
            assert!(target == bound || peer.as_deref() == Some(target));
            Box::new(Device::new(target, mirrors.clone()))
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
    let text = "帮我在小红书浏览一分钟，不点赞、不关注。";
    let tid = loop_core::chat::new_thread(&store, "SMA", &[])?;
    let tid = tid.as_str();
    loop_core::chat::add_message(&store, tid, "user", text, &Value::Null)?;
    let response=crate::sma::routes::dispatch(&engine.phone_host(),"run_sma",&json!({
        "_thread":tid,"account":account_id,"script":"xhs/base/xhs_ces_nurturing","allow":[],"params":{"run_seconds":60}
    }))?.context("未登记任务")?;
    let message = loop_core::chat::add_message(&store, tid, "loop", "已安排浏览", &response)?;
    phone_task::attach_message(
        &store,
        response["errandId"].as_str().context("缺少卡片")?,
        &message,
    )?;
    let tasks = phone_task::in_thread(&store, tid)?;
    ensure!(tasks.len() == 1, "应只生成一个任务");
    let card = &tasks[0];
    ensure!(
        card.mode == "sma"
            && card.status == "asking"
            && card.run_id.is_none()
            && card.phone_id == serial
            && card.app.as_deref() == Some("com.xingin.xhs")
    );
    ensure!(response["errandId"] == card.id && message == card.message_id);
    let spec: Value = serde_json::from_str(card.brief.as_deref().context("未生成 SMA 请求")?)?;
    ensure!(
        spec["job"]["script"] == "xhs/base/xhs_ces_nurturing"
            && spec["job"]["params"] == serde_json::json!({"run_seconds":60})
            && spec["job"]["account"] == account_id
            && spec["job"]["allow"] == serde_json::json!([])
    );
    ensure!(card.question.is_none() && response["status"] == "queued");
    eprintln!(
        "模式={}，状态={}，脚本={}，参数={}，授权={}",
        card.mode, card.status, spec["job"]["script"], spec["job"]["params"], spec["job"]["allow"]
    );
    if std::env::var("SMA_BROWSE_CONFIRM").as_deref() != Ok("natural-once-60s") {
        return Ok(());
    }
    let packages = adb::run_serial(&serial, &["shell", "pm", "list", "packages", "-e"]).await?;
    for pkg in [
        "com.xingin.xhs",
        "io.appium.uiautomator2.server",
        "io.appium.uiautomator2.server.test",
    ] {
        ensure!(
            packages
                .lines()
                .any(|l| l.trim() == format!("package:{pkg}"))
        );
    }
    let inspect = |xml: &str| -> anyhow::Result<()> {
        let tree = UiTree::parse(xml)?;
        ensure!(
            tree.nodes
                .iter()
                .any(|n| n.package == "com.xingin.xhs" && (n.desc == "我" || n.text == "我"))
                && loop_core::policy::detect_human_only(&tree, &[]).is_none(),
            "小红书主界面未就绪或需人工处理"
        );
        Ok(())
    };
    let before = reader::dump(&serial).await?;
    reader::stop(&serial).await;
    inspect(&before)?;
    let mode = std::env::var("SMA_INTERRUPT").unwrap_or_default();
    ensure!(matches!(mode.as_str(), "" | "stop" | "takeover"));
    let parallel = if let Some(peer) = &second {
        ensure!(mode == "takeover" && peer != &serial && crate::sma::catalog::safe_serial(peer));
        let xml = reader::dump(peer).await?;
        reader::stop(peer).await;
        let tree = UiTree::parse(&xml)?;
        ensure!(
            tree.nodes
                .iter()
                .any(|node| node.package == "com.ss.android.ugc.aweme"
                    && node.desc.contains("已选中，推荐"))
                && loop_core::policy::detect_human_only(&tree, &[]).is_none(),
            "抖音推荐页未就绪"
        );
        let account = store.add_platform_account(peer, "cn", "并发验收", "douyin")?;
        let thread = loop_core::chat::new_thread(&store, "并发验收", &[])?;
        loop_core::chat::add_message(
            &store,
            &thread,
            "user",
            "抖音纯浏览45秒，不点赞、不关注",
            &Value::Null,
        )?;
        let proposal = crate::phone_tools::call(&engine.phone_host(),"run_sma",&json!({
            "_thread":thread,"account":account,"script":"douyin/douyin_nurturing","allow":[],"params":{"run_seconds":45}
        })).await?;
        let id = proposal["errandId"]
            .as_str()
            .context("抖音未登记")?
            .to_owned();
        let mid = loop_core::chat::add_message(&store, &thread, "loop", "并发验收", &proposal)?;
        phone_task::attach_message(&store, &id, &mid)?;
        Some(id)
    } else {
        None
    };
    std::fs::File::create_new(home.join("confirmed.once"))?;
    if let Some(id) = &parallel {
        phone_task_cmds::start_sma(engine.clone(), &phone_task::get(&store, id)?)
            .map_err(anyhow::Error::msg)?;
    }
    let mut interrupted = None;
    let mut rx = engine.bus.subscribe();
    let start = Instant::now();
    phone_task_cmds::start_sma(engine.clone(), card).map_err(anyhow::Error::msg)?;
    let mut guarded = false;
    let end = loop {
        if guarded && interrupted.is_none() && !mode.is_empty() {
            let both = match (&parallel, &second) {
                (Some(id), Some(peer)) => {
                    let other = phone_task::get(&store, id)?;
                    ensure!(
                        !other.is_over(),
                        "第二台提前结束 {:?} {:?}",
                        other.result,
                        other.error
                    );
                    orch.is_reserved(peer)
                        && reader::read_permit(peer).is_err()
                        && other.steps.iter().any(|s| s.contains("已连接"))
                }
                _ => true,
            };
            if both {
                ensure!(orch.is_reserved(&serial) && reader::read_permit(&serial).is_err());
                ensure!(phone_task_cmds::take_phone(&engine, &serial).await.is_err());
                eprintln!(
                    "同机重复占用被拒绝，双机同时连接={}，触发 {mode}",
                    parallel.is_some()
                );
                interrupted = Some(Instant::now());
                if mode == "stop" {
                    phone_task_cmds::errand_stop_impl(&state, card.id.clone())
                        .map_err(anyhow::Error::msg)?;
                } else {
                    crate::takeover::set(
                        &engine,
                        &serial,
                        &crate::takeover::Client::desktop(),
                        true,
                        false,
                    )
                    .map_err(anyhow::Error::msg)?;
                }
            }
        }
        if start.elapsed() > Duration::from_secs(180) {
            phone_task::stop(&store, &card.id)?;
        }
        ensure!(
            start.elapsed() < Duration::from_secs(240),
            "停止后未收到结束事件"
        );
        if let Ok(Ok(ev)) = tokio::time::timeout(Duration::from_secs(1), rx.recv()).await
            && ev.name == "errand"
            && ev.payload["id"] == card.id
        {
            let e = phone_task::get(&store, &card.id)?;
            eprintln!(
                "{:.2}s：{}，阶段={:?}",
                start.elapsed().as_secs_f64(),
                e.status,
                e.steps.last()
            );
            if e.is_over() {
                break e;
            }
            if e.steps.last().is_some_and(|s| s.contains("已连接")) {
                guarded = orch.is_reserved(&serial) && reader::read_permit(&serial).is_err();
            }
        }
    };
    eprintln!("结果={:?} 错误={:?} 互斥={guarded}", end.result, end.error);
    ensure!(
        end.status == if mode.is_empty() { "done" } else { "stopped" }
            && guarded
            && !orch.is_reserved(&serial)
            && !phone_task::is_active(&card.id)
    );
    let run = end.run_id.context("缺少运行记录")?;
    let trace = loop_core::runlog::trace(&store, &run)?;
    ensure!(
        !trace.is_empty()
            && trace.iter().all(|step| step.step_path.starts_with("sma.")
                && !step.used_ai
                && step.ai_calls == 0)
    );
    ensure!(
        engine.agent.get().is_none()
            && end.cost_cny == 0.
            && phone_task::in_thread(&store, tid)?.len() == 1
    );
    let t = Instant::now();
    let after = reader::dump(&serial).await?;
    eprintln!(
        "SMA 轨迹 {} 步；无模型进程；归还后读屏 {} ms，界面变化={}",
        trace.len(),
        t.elapsed().as_millis(),
        before != after
    );
    reader::stop(&serial).await;
    inspect(&after)?;
    if !mode.is_empty() {
        let elapsed = interrupted.context("没有触发中断")?.elapsed();
        ensure!(elapsed < Duration::from_secs(30) && end.result.is_none());
        if mode == "takeover" {
            ensure!(orch.takeover(&serial).is_held());
            ensure!(crate::phone_tools::check_phone_in(&store, &orch, &serial).is_err());
            crate::takeover::set(
                &engine,
                &serial,
                &crate::takeover::Client::desktop(),
                false,
                false,
            )
            .map_err(anyhow::Error::msg)?;
        }
        crate::phone_tools::check_phone_in(&store, &orch, &serial)?;
        eprintln!("{mode} 后已释放并可重新调度，含读屏耗时 {elapsed:?}");
        if let (Some(id), Some(peer)) = (parallel, second) {
            let other = tokio::time::timeout(Duration::from_secs(150), async {
                loop {
                    let task = phone_task::get(&store, &id)?;
                    if task.is_over() && !orch.is_reserved(&peer) {
                        return anyhow::Ok(task);
                    }
                    tokio::time::sleep(Duration::from_millis(200)).await;
                }
            })
            .await??;
            eprintln!(
                "第二台状态={} 回执={:?} 错误={:?}",
                other.status, other.result, other.error
            );
            ensure!(other.status == "done" && other.result.is_some_and(|s| s.contains("向上滑动")));
            ensure!(
                reader::dump(&peer)
                    .await?
                    .contains("com.ss.android.ugc.aweme")
            );
            reader::stop(&peer).await;
        }
        return Ok(());
    }
    ensure!(
        start.elapsed() >= Duration::from_secs(60)
            && end.result.is_some_and(|s| s.contains("向上滑动"))
    );
    Ok(())
}

#[tokio::test]
async fn bundled_plugin_installs_and_exposes_only_catalog_to_chat() -> anyhow::Result<()> {
    let root = std::env::temp_dir().join(loop_core::runlog::new_id("plugin-check"));
    std::fs::create_dir(&root)?;
    let path = root.join("settings.json");
    settings::save(&path, &settings::Settings::default())?;
    let src = PathBuf::from(env!("CARGO_MANIFEST_DIR")).join("../sma-mcp/plugin");
    if src.join(binary()).is_file() {
        // Use the desktop's actual install path. Debug builds can exceed the
        // per-file limit for user imports. Also simulate a previous install.
        assert!(bundled::prepare(&path, &src, false)?);
        let installed = root.join("plugins/sma").join(binary());
        let before = std::fs::read(&path)?;
        std::fs::write(&installed, b"old build")?;
        assert!(bundled::prepare(&path, &src, false)?);
        assert_eq!(std::fs::read(&path)?, before);
        assert!(std::fs::read(&installed)? == std::fs::read(src.join(binary()))?);
    } else {
        // Source-only checkouts still exercise the unapproved import path.
        let imported = ext_plugin::install_dir(&path, &src, false)?;
        assert!(imported.approved_at.is_none());
        ext_plugin::approve(&path, "sma")?;
    }
    let settings = settings::load(&path)?;
    let plugin = ext_plugin::plugins(&settings, &path).pop().unwrap();
    assert_eq!(plugin.skills.len(), 5);
    assert_eq!(plugin.servers.len(), 1);
    assert!(plugin.approved_at.is_some());
    let cfg = ext_plugin::for_chat(&settings, &path).0;
    let server = &cfg["servers"]["sma_catalog"];
    assert_eq!(server["args"], json!(["--catalog"]));
    if src.join(binary()).is_file() {
        let client = Client::new();
        let command = || {
            let mut cmd = Command::new(server["command"].as_str().unwrap());
            cmd.arg("--catalog").env("LOOP_SETTINGS", &path);
            cmd
        };
        let result = client
            .call(
                command(),
                "sma_search",
                json!({"platform":"xhs","intent":"browse"}),
            )
            .await?;
        assert_eq!(result["scripts"][0]["id"], "xhs/base/xhs_ces_nurturing");
        let publish = client
            .call(
                command(),
                "sma_search",
                json!({"platform":"xhs","intent":"publish"}),
            )
            .await?;
        assert!(
            publish["scripts"]
                .as_array()
                .unwrap()
                .iter()
                .any(|s| s["title"] == "小红书发布图文")
        );
        let denied = client
            .call(command(), "sma_run", json!({}))
            .await
            .unwrap_err();
        assert!(denied.to_string().contains("确认卡"));
        client.close().await?;
    }
    ext_plugin::set_enabled(&path, "sma", false)?;
    assert!(
        ext_plugin::for_chat(&settings::load(&path)?, &path).0["servers"]["sma_catalog"].is_null()
    );
    ext_plugin::remove(&path, "sma")?;
    std::fs::remove_dir_all(root)?;
    Ok(())
}
