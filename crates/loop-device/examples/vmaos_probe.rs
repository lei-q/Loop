//! Real cloud phone check: `vmaos_probe <env file> <phoneCode> [ticket|adb|all]`
//! Reads LOOP_VMAOS_AK / LOOP_VMAOS_SK from the env file; never prints them.
use loop_device::vmaos::{BASE_URL, Client, Credentials, Tunnels};

fn env(path: &str, key: &str) -> Option<String> {
    std::fs::read_to_string(path).ok()?.lines().find_map(|l| {
        l.trim()
            .strip_prefix(&format!("{key}="))
            .map(|v| v.trim().trim_matches('"').to_string())
    })
}

#[tokio::main]
async fn main() -> anyhow::Result<()> {
    env_logger::init();
    let mut a = std::env::args().skip(1);
    let (file, code) = (a.next().expect("env file"), a.next().expect("phone code"));
    let what = a.next().unwrap_or_else(|| "all".into());
    let c = Client::new(Credentials {
        access_key: env(&file, "LOOP_VMAOS_AK").expect("AK"),
        secret_key: env(&file, "LOOP_VMAOS_SK").expect("SK"),
        base_url: env(&file, "LOOP_VMAOS_URL").unwrap_or_else(|| BASE_URL.into()),
    })?;
    if what == "ticket" || what == "all" {
        match c.connection_ticket(&code).await {
            Ok(t) => {
                let keys: Vec<&String> = t
                    .as_object()
                    .map(|o| o.keys().collect())
                    .unwrap_or_default();
                println!("ticket OK, fields: {keys:?}");
            }
            Err(e) => println!("ticket FAILED: {e:#}"),
        }
    }
    if what == "adb" || what == "all" {
        let t = Tunnels::default();
        match t.ensure(&c, &code, None).await {
            Ok(serial) => {
                println!("adb OK: {serial}");
                let out = loop_device::adb::run_serial(
                    &serial,
                    &[
                        "shell",
                        "getprop ro.product.model; getprop ro.build.version.release; wm size",
                    ],
                )
                .await;
                println!("device: {:?}", out.map(|s| s.replace('\n', " | ")));
                let jar = std::path::PathBuf::from(env!("CARGO_MANIFEST_DIR"))
                    .join("../../src-tauri/resources/scrcpy-server");
                let mgr = loop_device::scrcpy::SessionManager::new(jar);
                let d = loop_device::device::Device::new(&serial, mgr.clone());
                {
                    let o = d.observe(loop_device::device::ObserveMode::Both).await;
                    println!(
                        "observe: {} nodes, screenshot {} bytes, errors {:?} {:?}",
                        o.tree.as_ref().map(|t| t.nodes.len()).unwrap_or(0),
                        o.screenshot.as_ref().map(|s| s.len()).unwrap_or(0),
                        o.tree_error,
                        o.screenshot_error
                    );
                }
                match mgr.ensure(&serial).await {
                    Ok(s) => {
                        let (_snap, mut rx) = s.subscribe();
                        s.request_keyframe().await.ok();
                        let mut n = 0;
                        let t0 = std::time::Instant::now();
                        while t0.elapsed() < std::time::Duration::from_secs(5) {
                            if let Ok(Ok(_)) = tokio::time::timeout(
                                std::time::Duration::from_millis(500),
                                rx.recv(),
                            )
                            .await
                            {
                                n += 1;
                            }
                        }
                        println!("mirror OK: {n} packets in 5 s");
                        let mut cr = s.clipboard_changes();
                        s.set_clipboard("云机剪贴板 测试").await.ok();
                        tokio::time::sleep(std::time::Duration::from_millis(500)).await;
                        s.request_clipboard(false).await.ok();
                        println!(
                            "clipboard read back: {:?}",
                            tokio::time::timeout(std::time::Duration::from_secs(3), cr.recv())
                                .await
                                .ok()
                                .and_then(|r| r.ok())
                        );
                    }
                    Err(e) => println!("mirror FAILED: {e:#}"),
                }
                mgr.stop_all();
                t.close(Some(&c), &code).await;
                println!("closed");
            }
            Err(e) => println!("adb FAILED: {e:#}"),
        }
    }
    Ok(())
}
