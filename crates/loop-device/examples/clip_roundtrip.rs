//! Set then read back the phone clipboard over one session: `clip_roundtrip <serial>`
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
    s.set_clipboard("回读测试 roundtrip").await?;
    tokio::time::sleep(Duration::from_millis(500)).await;
    s.request_clipboard(false).await?;
    match tokio::time::timeout(Duration::from_secs(3), rx.recv()).await {
        Ok(Ok(t)) => println!("read back: {t:?}"),
        other => println!("read back: nothing ({other:?})"),
    }
    mgr.stop_all();
    Ok(())
}
