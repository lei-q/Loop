//! Real phone check for the 设备 page: `phone_ops <serial>` lists user apps, sets an HTTP proxy,
//! reads it back, turns it off again (leaves the phone as it was when it had none).
use loop_device::device::Device;

#[tokio::main]
async fn main() -> anyhow::Result<()> {
    let serial = std::env::args().nth(1).expect("serial");
    let jar = std::path::PathBuf::from(env!("CARGO_MANIFEST_DIR"))
        .join("../../src-tauri/resources/scrcpy-server");
    let d = Device::new(&serial, loop_device::scrcpy::SessionManager::new(jar));
    let t = std::time::Instant::now();
    let apps = d.user_apps().await?;
    println!(
        "{} user apps in {:.1}s, e.g. {:?}",
        apps.len(),
        t.elapsed().as_secs_f32(),
        apps.iter()
            .take(3)
            .map(|a| format!("{} {}", a.package, a.version))
            .collect::<Vec<_>>()
    );
    let get =
        || loop_device::adb::run_serial(&serial, &["shell", "settings get global http_proxy"]);
    let before = get().await?;
    println!("proxy before: {}", before.trim());
    if !before.trim().is_empty() && before.trim() != "null" && before.trim() != ":0" {
        println!("phone already has a proxy: not touching it");
        return Ok(());
    }
    d.set_proxy(Some("127.0.0.1:8888")).await?;
    println!("proxy set: {}", get().await?.trim());
    d.set_proxy(None).await?;
    println!("proxy off: {}", get().await?.trim());
    println!(
        "uninstall of a missing package: {:?}",
        d.uninstall("com.loop.not.installed")
            .await
            .err()
            .map(|e| e.to_string())
    );
    Ok(())
}
