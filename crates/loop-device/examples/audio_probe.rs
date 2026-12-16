//! `audio_probe <serial> [seconds]`: play a phone's sound on this computer for a while.
use loop_device::audio::AudioPlayer;

#[tokio::main]
async fn main() -> anyhow::Result<()> {
    env_logger::init();
    let mut a = std::env::args().skip(1);
    let serial = a.next().expect("serial");
    let secs: u64 = a.next().and_then(|s| s.parse().ok()).unwrap_or(5);
    let jar = std::path::PathBuf::from(env!("CARGO_MANIFEST_DIR"))
        .join("../../src-tauri/resources/scrcpy-server");
    let p = AudioPlayer::new(jar);
    let t = std::time::Instant::now();
    match p.start(&serial).await {
        Ok(()) => println!("sound on after {:.1}s", t.elapsed().as_secs_f32()),
        Err(e) => {
            println!("could not start: {e:#}");
            return Ok(());
        }
    }
    // Something to hear: the phone's volume key plays a click on most phones.
    let _ = loop_device::adb::run_serial(
        &serial,
        &["shell", "input keyevent 24; sleep 0.3; input keyevent 25"],
    )
    .await;
    tokio::time::sleep(std::time::Duration::from_secs(secs)).await;
    let (b, loud) = p.stats();
    println!(
        "received {} KB ({:.1}s of audio), {loud} samples above the noise floor",
        b / 1024,
        b as f64 / (48_000.0 * 4.0)
    );
    println!(
        "still playing: {:?}, error: {:?}",
        p.current(),
        p.take_error()
    );
    p.stop();
    tokio::time::sleep(std::time::Duration::from_millis(500)).await;
    println!("stopped: {:?}", p.current());
    Ok(())
}
