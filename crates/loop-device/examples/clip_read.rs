//! Read the phone's clipboard once: `cargo run --example clip_read -- <serial>`
use loop_device::scrcpy::SessionManager;
use std::time::Duration;
#[tokio::main]
async fn main() -> anyhow::Result<()> {
    let serial = std::env::args().nth(1).expect("serial");
    let jar = std::path::PathBuf::from(env!("CARGO_MANIFEST_DIR"))
        .join("../../src-tauri/resources/scrcpy-server");
    let mgr = SessionManager::new(jar);
    let s = mgr.ensure(&serial).await?;
    let mut rx = s.clipboard_changes();
    for press in [false, true] {
        s.request_clipboard(press).await?;
        match tokio::time::timeout(Duration::from_secs(3), rx.recv()).await {
            Ok(Ok(t)) => println!("read(press_copy={press}): {t:?}"),
            other => println!("read(press_copy={press}): nothing ({other:?})"),
        }
    }
    mgr.stop_all();
    Ok(())
}
