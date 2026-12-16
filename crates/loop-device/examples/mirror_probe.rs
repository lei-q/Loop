//! Watch one phone's mirror stream for a while and report packets per 5 s, session ends and
//! restart errors (diagnosing black / offline screens). `cargo run --example mirror_probe -- <serial> [secs]`
use loop_device::scrcpy::SessionManager;
use std::time::{Duration, Instant};

#[tokio::main]
async fn main() -> anyhow::Result<()> {
    let mut a = std::env::args().skip(1);
    let serial = a.next().expect("serial");
    let secs: u64 = a.next().and_then(|s| s.parse().ok()).unwrap_or(150);
    let jar = std::path::PathBuf::from(env!("CARGO_MANIFEST_DIR"))
        .join("../../src-tauri/resources/scrcpy-server");
    let mgr = SessionManager::new(jar);
    {
        let mut o = mgr.options.lock().unwrap();
        o.max_size = 720;
        o.bit_rate = 1_500_000;
        o.max_fps = 15;
    }
    let t0 = Instant::now();
    while t0.elapsed() < Duration::from_secs(secs) {
        let s = match mgr.ensure(&serial).await {
            Ok(s) => s,
            Err(e) => {
                println!("{:>4}s ensure failed: {e:#}", t0.elapsed().as_secs());
                tokio::time::sleep(Duration::from_secs(3)).await;
                continue;
            }
        };
        println!("{:>4}s session up", t0.elapsed().as_secs());
        let (_snap, mut rx) = s.subscribe();
        s.request_keyframe().await.ok();
        let (mut n, mut keys, mut win) = (0, 0, Instant::now());
        loop {
            tokio::select! {
                _ = s.ended() => { println!("{:>4}s session ENDED", t0.elapsed().as_secs()); break; }
                p = rx.recv() => if let Ok(p) = p { n += 1; if p[0] & 2 != 0 { keys += 1; } },
                _ = tokio::time::sleep(Duration::from_millis(200)) => {}
            }
            if win.elapsed() >= Duration::from_secs(5) {
                println!(
                    "{:>4}s packets {n} keyframes {keys}",
                    t0.elapsed().as_secs()
                );
                n = 0;
                keys = 0;
                win = Instant::now();
            }
            if t0.elapsed() >= Duration::from_secs(secs) {
                break;
            }
        }
    }
    mgr.stop_all();
    Ok(())
}
