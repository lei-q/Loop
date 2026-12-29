//! Opt-in hardware check. No content is logged or stored.
use anyhow::{Result, bail, ensure};
use futures_util::StreamExt;
use loop_device::{scrcpy::SessionManager, ws};
use std::{path::Path, time::Duration};
use tokio_tungstenite::{connect_async, tungstenite::Message};

#[tokio::test]
#[ignore = "requires consent to use a specific phone's camera, microphone and display"]
async fn record_inputs() -> Result<()> {
    let serial = std::env::var("LOOP_RECORD_TEST_SERIAL")?;
    let mgr = SessionManager::new(
        Path::new(env!("CARGO_MANIFEST_DIR")).join("../../src-tauri/resources/scrcpy-server"),
    );
    let host = ws::start(mgr.clone()).await?;
    let probe = |kind: &'static str, min: usize| {
        let url = format!(
            "ws://127.0.0.1:{}/{}/{}?token={}",
            host.port,
            kind,
            urlencoding::encode(&serial),
            host.token
        );
        async move {
            let (mut ws, _) = connect_async(url).await?;
            let mut frames = 0;
            let mut peak = 0;
            let mut angle = None;
            let mut config = false;
            let mut key = false;
            while let Some(message) = ws.next().await {
                match message? {
                    Message::Text(t) if t.contains("\"error\"") => bail!("{kind} {t}"),
                    Message::Text(t) if t.contains("\"orientation\"") => {
                        let metadata: serde_json::Value = serde_json::from_str(&t)?;
                        angle = metadata["degrees"].as_u64();
                        ensure!(matches!(angle, Some(0 | 90 | 180 | 270)));
                    }
                    Message::Binary(data) if kind == "record/mic" => {
                        for pair in data.chunks_exact(2) {
                            peak = peak.max(i16::from_le_bytes([pair[0], pair[1]]).unsigned_abs());
                        }
                        frames += 1;
                    }
                    Message::Binary(data) => {
                        ensure!(data.len() > 9);
                        config |= data[0] & 1 != 0;
                        key |= data[0] & 2 != 0;
                        if data[0] & 1 == 0 {
                            frames += 1
                        }
                    }
                    _ => {}
                }
                if frames >= min {
                    break;
                }
            }
            ws.close(None).await?;
            if matches!(kind, "record/front" | "record/back") {
                ensure!(angle.is_some(), "missing camera orientation");
            }
            eprintln!("{kind}: {frames} frames, peak {peak}");
            ensure!(
                frames >= min && (kind == "record/mic" || config && key),
                "{kind} incomplete"
            );
            Ok::<_, anyhow::Error>(())
        }
    };
    let result = tokio::time::timeout(Duration::from_secs(30), async {
        tokio::try_join!(
            probe("video", 1),
            probe("record/front", 24),
            probe("record/mic", 50)
        )?;
        tokio::time::sleep(Duration::from_millis(600)).await;
        probe("record/back", 24).await
    })
    .await;
    mgr.stop_all();
    tokio::time::sleep(Duration::from_millis(300)).await;
    result?
}
