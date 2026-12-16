//! Two-way clipboard check on a real phone: `cargo run --example clip_probe -- <serial>`
//! 1. computer → phone: set the clipboard, paste it into a text field on the phone.
//! 2. phone → computer: select all in that field and press COPY on the phone; the text must
//!    come back as a clipboard message.
use loop_device::scrcpy::SessionManager;
use std::time::Duration;

#[tokio::main]
async fn main() -> anyhow::Result<()> {
    let serial = std::env::args().nth(1).expect("serial");
    let adb = loop_device::adb::adb_path().to_string_lossy().to_string();
    let sh = |cmd: &str| {
        let (adb, serial, cmd) = (adb.clone(), serial.clone(), cmd.to_string());
        async move {
            tokio::process::Command::new(&adb)
                .args(["-s", &serial, "shell", &cmd])
                .output()
                .await
                .ok();
        }
    };
    let jar = std::path::PathBuf::from(env!("CARGO_MANIFEST_DIR"))
        .join("../../src-tauri/resources/scrcpy-server");
    let mgr = SessionManager::new(jar);
    let s = mgr.ensure(&serial).await?;
    let mut rx = s.clipboard_changes();
    // A text field: 小红书 search (xhsdiscover://search opens the search page with the input focused).
    sh("am start -a android.intent.action.VIEW -d 'xhsdiscover://search/recommend' >/dev/null")
        .await;
    tokio::time::sleep(Duration::from_millis(3000)).await;
    let sent = format!("电脑到手机{}", std::process::id() % 1000);
    s.paste_text(&sent).await?;
    tokio::time::sleep(Duration::from_millis(800)).await;
    println!("pasted {sent:?} into the phone");
    // Select all + COPY on the phone.
    sh("input keycombination 113 29").await; // CTRL+A
    tokio::time::sleep(Duration::from_millis(400)).await;
    s.request_clipboard(true).await?;
    match tokio::time::timeout(Duration::from_secs(4), rx.recv()).await {
        Ok(Ok(t)) => println!(
            "phone → computer: {t:?} {}",
            if t == sent { "OK" } else { "MISMATCH" }
        ),
        other => println!("phone → computer: nothing ({other:?})"),
    }
    // Plain read of whatever is on the phone's clipboard now.
    s.request_clipboard(false).await?;
    match tokio::time::timeout(Duration::from_secs(3), rx.recv()).await {
        Ok(Ok(t)) => println!("plain read: {t:?}"),
        other => println!("plain read: nothing ({other:?})"),
    }
    sh("input keyevent 4; input keyevent 4; input keyevent 3").await;
    mgr.stop_all();
    Ok(())
}
