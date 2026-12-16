//! Files both ways: `files_probe <serial> <local file>...`
use loop_device::{device::Device, scrcpy::SessionManager};
#[tokio::main]
async fn main() -> anyhow::Result<()> {
    let mut a = std::env::args().skip(1);
    let serial = a.next().expect("serial");
    let files: Vec<std::path::PathBuf> = a.map(Into::into).collect();
    let jar = std::path::PathBuf::from(env!("CARGO_MANIFEST_DIR"))
        .join("../../src-tauri/resources/scrcpy-server");
    let d = Device::new(&serial, SessionManager::new(jar));
    let sent = d.send_files(&files).await?;
    println!("sent: {sent:?}");
    let recent = d.recent_files(8).await?;
    for f in &recent {
        println!("recent: {} {} {}B {}", f.kind, f.name, f.size, f.path);
    }
    let tmp = std::env::temp_dir().join("loop-pull-test");
    for p in &sent {
        let local = d.pull_file(p, &tmp).await?;
        println!(
            "pulled back: {} ({} bytes)",
            local.display(),
            std::fs::metadata(&local)?.len()
        );
    }
    Ok(())
}
