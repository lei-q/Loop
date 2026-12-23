//! Check a live business chat without launching, selecting, typing or sending.
//! cargo run -p loop-core --example business_read -- SERIAL EXPECTED_TITLE
use loop_core::business::{inspect_editor, phone::screen};
use loop_device::{device::Device, scrcpy::SessionManager};

#[tokio::main]
async fn main() -> anyhow::Result<()> {
    let mut args = std::env::args().skip(1);
    let serial = args.next().expect("serial");
    let expected = args.next().expect("expected title");
    let jar = std::path::PathBuf::from(env!("CARGO_MANIFEST_DIR"))
        .join("../../src-tauri/resources/scrcpy-server");
    let dev = Device::new(&serial, SessionManager::new(jar));
    let samples = args
        .next()
        .map(|s| s.parse::<usize>())
        .transpose()?
        .unwrap_or(1);
    for _ in 0..samples {
        let start = std::time::Instant::now();
        let tree = screen(&dev).await.map_err(anyhow::Error::msg)?;
        let (chat, _) = inspect_editor(&tree, "probe").map_err(anyhow::Error::msg)?;
        anyhow::ensure!(chat.title == expected, "recipient mismatch");
        let snapshot = serde_json::to_value(&chat)?;
        let lines = snapshot["lines"].as_array().unwrap();
        println!(
            "{} title matched in {} ms, {} messages, last side={}, editor empty={}",
            chat.package,
            start.elapsed().as_millis(),
            lines.len(),
            lines
                .last()
                .map_or("none", |v| v["side"].as_str().unwrap_or("unknown")),
            chat.empty
        );
    }
    Ok(())
}
