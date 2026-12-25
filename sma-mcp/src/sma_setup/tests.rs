use super::*;
use sma_mcp::catalog::ScriptFile;

#[cfg(windows)]
#[tokio::test]
async fn terminate_stops_the_windows_child() {
    let mut child = process::command(Path::new("ping.exe"), None)
        .args(["-n", "60", "127.0.0.1"])
        .stdout(std::process::Stdio::null())
        .spawn()
        .unwrap();
    process::terminate(&mut child).await;
    assert!(child.try_wait().unwrap().is_some());
}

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
    let assets = Path::new(env!("CARGO_MANIFEST_DIR")).join("plugin");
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
    let assets = Path::new(env!("CARGO_MANIFEST_DIR")).join("plugin");
    env.prepare_bundle(&assets).await.unwrap();
    let dir = root.join("script");
    for s in sma_mcp::catalog::scripts() {
        assert!(s.source(&dir).is_ok());
        std::fs::write(dir.join(format!("{}.py", s.id())), "print('changed')").unwrap();
        assert!(s.source(&dir).is_err());
    }
    assert!(env.choose("scripts", dir.clone()).await.is_err());
    env.prepare_bundle(&assets).await.unwrap();
    assert!(sma_mcp::catalog::scripts().all(|s| s.source(&dir).is_ok()));
    std::fs::remove_dir_all(root).unwrap();
}

#[tokio::test]
#[ignore = "联网下载独立 Python、Node.js、JDK 到一次性目录"]
async fn portable_runtimes() {
    let root = std::env::temp_dir().join(format!("loop-portable-{}", rand::random::<u64>()));
    let env = Environment {
        root: root.clone(),
        cancel: CancellationToken::new(),
    };
    env.prepare_bundle(&Path::new(env!("CARGO_MANIFEST_DIR")).join("plugin"))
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
