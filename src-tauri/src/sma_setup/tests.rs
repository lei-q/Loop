use super::*;
use crate::sma::catalog::ScriptFile;

#[test]
fn versions_are_numeric_and_not_just_executable_names() {
    assert!(!supported("python", "Python 3.9.15"));
    assert!(supported("python", "Python 3.12.0"));
    assert!(supported("node", "v24.12.0"));
    assert!(!supported("node", "v16.1.0"));
    assert!(!supported("npm", "7.9.0"));
    assert!(!supported("appium", "1.22.3"));
    assert!(!supported("python", "unknown"));
}

#[test]
fn fresh_install_fills_prerequisites_and_ready_install_is_idempotent() {
    let mut state = View::default();
    assert!(state.can_install());
    for key in ["node", "npm", "java", "python", "wheel", "adb"] {
        state.set(key, "ok", None);
    }
    assert!(state.need_driver() && state.need_sma());
    for key in ["appium", "driver", "sma"] {
        state.set(key, "ok", None);
    }
    assert!(state.ready());
    assert!(!state.can_install());
}

#[test]
fn name_alone_does_not_trust_a_wheel() {
    assert!(!trusted_wheel(b"not the P0 build"));
}

#[cfg(unix)]
#[tokio::test]
async fn cancellation_stops_child_processes() {
    let token = CancellationToken::new();
    let marker = std::env::temp_dir().join(format!("loop-cancel-{}", rand::random::<u64>()));
    let mut cmd = process::command(Path::new("/bin/sh"), None);
    cmd.args(["-c", "sleep 30 & echo $! > \"$1\"; wait", "test"])
        .arg(&marker);
    let stop = token.clone();
    let path = marker.clone();
    tokio::spawn(async move {
        for _ in 0..50 {
            if path.is_file() {
                break;
            }
            tokio::time::sleep(std::time::Duration::from_millis(20)).await;
        }
        stop.cancel();
    });
    assert_eq!(
        process::install(&mut cmd, &token).await.unwrap_err(),
        "已取消"
    );
    let pid = std::fs::read_to_string(&marker).unwrap();
    let _ = std::fs::remove_file(marker);
    for _ in 0..20 {
        let status = std::process::Command::new("/bin/kill")
            .args(["-0", pid.trim()])
            .output()
            .unwrap()
            .status;
        if !status.success() {
            return;
        }
        tokio::time::sleep(std::time::Duration::from_millis(50)).await;
    }
    panic!("取消后仍有进程在运行");
}

#[tokio::test]
#[ignore = "需要网络和本地运行时；安装到一次性目录，不启动 Appium"]
async fn isolated_install_and_recheck() {
    let assets = Path::new(env!("CARGO_MANIFEST_DIR")).join("resources/sma");
    let root = std::env::temp_dir().join(format!("loop-sma-test-{}", rand::random::<u64>()));
    std::fs::create_dir(&root).unwrap();
    let env = Environment {
        root: root.clone(),
        cancel: CancellationToken::new(),
    };
    env.prepare_bundle(&assets).await.unwrap();
    let mut before = env.scan().await;
    let python = before.path("python").unwrap().to_owned();
    env.choose("python", python.clone()).await.unwrap();
    assert_eq!(env.scan().await.path("python"), Some(python.as_path()));
    assert!(env.choose("wheel", python).await.is_err());
    if std::env::var_os("SMA_TEST_FRESH_APPIUM").is_some() {
        before.tools.remove("appium");
        before.tools.remove("driver");
    }
    eprintln!("before {:?}", before.tools.keys());
    assert!(before.need_sma());
    env.install(&before, |s| eprintln!("stage {s}"))
        .await
        .unwrap();
    let after = env.scan().await;
    eprintln!("after {:?}", after.tools.keys());
    assert!(after.ready());
    assert!(after.doctor.is_some());
    if std::env::var_os("SMA_TEST_FRESH_APPIUM").is_some() {
        assert!(after.path("appium").unwrap().starts_with(root.join("npm")));
        assert!(
            after
                .path("driver")
                .unwrap()
                .canonicalize()
                .unwrap()
                .starts_with(root.canonicalize().unwrap())
        );
    }
    env.install(&after, |_| panic!("不应重复安装"))
        .await
        .unwrap();
    std::fs::remove_dir_all(root).unwrap();
}

#[tokio::test]

async fn import_and_revalidate_scripts() {
    let root = std::env::temp_dir().join(format!("loop-sma-import-{}", rand::random::<u64>()));
    std::fs::create_dir(&root).unwrap();
    let env = Environment {
        root: root.clone(),
        cancel: CancellationToken::new(),
    };
    let assets = Path::new(env!("CARGO_MANIFEST_DIR")).join("resources/sma");
    env.prepare_bundle(&assets).await.unwrap();
    let dir = root.join("script");
    for s in crate::sma::catalog::SCRIPTS {
        assert!(s.source(&dir).is_ok());
        std::fs::write(dir.join(format!("{}.py", s.id())), "print('changed')").unwrap();
        assert!(s.source(&dir).is_err());
    }
    assert!(env.choose("scripts", dir.clone()).await.is_err());
    env.prepare_bundle(&assets).await.unwrap();
    assert!(
        crate::sma::catalog::SCRIPTS
            .iter()
            .all(|s| s.source(&dir).is_ok())
    );
    std::fs::remove_dir_all(root).unwrap();
}

/// 自然话术 → 桌面聊天 → 待确认卡 → 真实执行 → 结果与轨迹。
/// 单独运行此用例，LOOP_SETTINGS 必须指向预先装好组件的临时目录；默认止于确认前。
#[tokio::test]
#[ignore = "仅限明确授权的测试手机，单独运行，禁止在 CI 或正式配置中执行"]
async fn sma_natural_browse_acceptance() -> anyhow::Result<()> {
    use crate::{
        commands::AppState,
        engine::{AgentSlot, Engine, Paths},
        loop_cmds, phone_task_cmds,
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
    let view = Environment {
        root: root(),
        cancel: CancellationToken::new(),
    }
    .scan()
    .await;
    ensure!(
        view.ready()
            && view
                .scripts
                .iter()
                .any(|id| id == loop_core::sma::Script::Browse.id()),
        "SMA 环境或脚本未就绪"
    );
    eprintln!("环境扫描通过；Doctor={:?}", view.doctor);
    SETUP.lock().unwrap().view = view;
    let store = Arc::new(Store::memory()?);
    let account_id = store.add_platform_account(&serial, "cn", "验收账号", "xhs")?;
    let jar = PathBuf::from(env!("CARGO_MANIFEST_DIR")).join("resources/scrcpy-server");
    let mgr = SessionManager::new(jar.clone());
    let agent = Arc::new(AgentSlot::new(store.clone()));
    let mirrors = mgr.clone();
    let bound = serial.clone();
    let orch = Orchestrator::new(
        store.clone(),
        agent.clone(),
        Arc::new(move |endpoint| {
            assert_eq!(endpoint, format!("adb:{bound}"));
            Box::new(Device::new(&bound, mirrors.clone()))
        }),
        Default::default(),
    );
    // 不启动其他手机、日常调度、模型或后台学习；保留真实的执行器、设备、事件和数据库状态机。
    let engine = Arc::new(Engine {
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
    let text = "帮我在小红书浏览一分钟，不点赞、不关注。";
    let response = loop_cmds::chat_impl(
        &state,
        String::new(),
        None,
        text.into(),
        None,
        None,
        None,
        None,
        None,
    )
    .await
    .map_err(anyhow::Error::msg)?;
    eprintln!("输入：{text}；宿主回复：{}", response["text"]);
    let tid = response["threadId"].as_str().context("未建立话题")?;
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
    ensure!(response["action"]["errandId"] == card.id && response["messageId"] == card.message_id);
    let spec: Value = serde_json::from_str(card.brief.as_deref().context("未生成 SMA 请求")?)?;
    ensure!(
        spec["job"]["script"] == "xhs/base/xhs_ces_nurturing"
            && spec["job"]["params"] == serde_json::json!({"run_seconds":60})
            && spec["job"]["account"] == account_id
            && spec["job"]["allow"] == serde_json::json!([])
    );
    let q = card.question.as_ref().context("缺少确认卡")?;
    ensure!(
        q["text"]
            .as_str()
            .is_some_and(|s| s.contains("60 秒") && s.contains("不搜索、不点赞、不收藏、不关注"))
    );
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
    std::fs::File::create_new(home.join("confirmed.once"))?;
    let mut rx = engine.bus.subscribe();
    let start = Instant::now();
    phone_task_cmds::errand_answer_impl(&state, card.id.clone(), "确认执行".into())
        .map_err(anyhow::Error::msg)?;
    let mut guarded = false;
    let end = loop {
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
        end.status == "done"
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
    ensure!(
        start.elapsed() >= Duration::from_secs(60)
            && end.result.is_some_and(|s| s.contains("向上滑动"))
    );
    Ok(())
}

#[tokio::test]
#[ignore = "联网下载独立 Python、Node.js、JDK 到一次性目录"]
async fn portable_runtimes() {
    let root = std::env::temp_dir().join(format!("loop-portable-{}", rand::random::<u64>()));
    let env = Environment {
        root: root.clone(),
        cancel: CancellationToken::new(),
    };
    env.prepare_bundle(&Path::new(env!("CARGO_MANIFEST_DIR")).join("resources/sma"))
        .await
        .unwrap();
    let mut missing = View::default();
    missing.set("wheel", "1.5.0", None);
    env.install(&missing, |s| eprintln!("stage {s}"))
        .await
        .unwrap();
    let view = env.scan().await;
    assert!(view.has("sma") && view.has("driver"));
    for key in ["node", "python", "java"] {
        assert_eq!(view.path(key), Some(env.portable(key).as_path()));
    }
    assert!(view.path("npm").unwrap().starts_with(&root));
    std::fs::remove_dir_all(root).unwrap();
}
