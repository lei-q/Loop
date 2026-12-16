//! 示范 on a real phone, without the app window:
//!   teach_probe <serial> <out.yaml> "<title>" <gesture>...
//! Gestures stand in for the user's hand: `tap:<text or desc>`, `long:<text>`, `at:<x>,<y>` (0..1),
//! `swipe:up|down`, `text:<words>`, `back`, `home`. Like the app, the recorder reads the screen
//! ~0.7 s after each gesture and matches the next gesture against that screen; the gesture
//! itself is made with `adb input` at the element's centre.
use std::time::Duration;

use loop_core::selector::Selector;
use loop_core::teach::{Recording, TeachEvent};
use loop_device::device::Device;

#[tokio::main]
async fn main() -> anyhow::Result<()> {
    let a: Vec<String> = std::env::args().skip(1).collect();
    let (serial, out, title) = (&a[0], &a[1], &a[2]);
    let jar = std::path::PathBuf::from(env!("CARGO_MANIFEST_DIR"))
        .join("../../src-tauri/resources/scrcpy-server");
    let d = Device::new(
        serial.as_str(),
        loop_device::scrcpy::SessionManager::new(jar),
    );
    let sh = |c: String| {
        let s = serial.clone();
        async move { loop_device::adb::run_serial(&s, &["shell", &c]).await }
    };

    let mut tree = d.ui_dump().await?;
    let mut rec = Recording::new(Some(&tree));
    println!("start: {:?}", rec.start_package);
    for g in &a[3..] {
        let r = tree.root_bounds();
        let (w, h) = (r.width() as f64, r.height() as f64);
        let (verb, arg) = g.split_once(':').unwrap_or((g.as_str(), ""));
        // Where the "user" puts the finger (found by eye = by label on the same screen).
        let at = |label: &str| -> anyhow::Result<(f64, f64)> {
            let n = Selector {
                label_regex: Some(format!("^{}$", regex_escape(label))),
                ..Default::default()
            }
            .find(&tree)
            .ok_or_else(|| anyhow::anyhow!("「{label}」不在屏幕上"))?;
            let (x, y) = n.bounds.center();
            Ok(((x - r.left) as f64 / w, (y - r.top) as f64 / h))
        };
        let ev = match verb {
            "tap" | "long" => {
                let (x, y) = at(arg)?;
                TeachEvent::Tap {
                    x,
                    y,
                    long: verb == "long",
                }
            }
            "at" => {
                let (x, y) = arg.split_once(',').unwrap();
                TeachEvent::Tap {
                    x: x.parse()?,
                    y: y.parse()?,
                    long: false,
                }
            }
            "swipe" => {
                if arg == "down" {
                    TeachEvent::Swipe {
                        x1: 0.5,
                        y1: 0.3,
                        x2: 0.5,
                        y2: 0.7,
                    }
                } else {
                    TeachEvent::Swipe {
                        x1: 0.5,
                        y1: 0.75,
                        x2: 0.5,
                        y2: 0.3,
                    }
                }
            }
            "text" => TeachEvent::Text { text: arg.into() },
            other => TeachEvent::Key { key: other.into() },
        };
        // Record first (against the screen the user saw), then do it on the phone.
        let step = rec.push(&ev, Some(&tree), true).cloned();
        match &ev {
            TeachEvent::Tap { x, y, long } => {
                let (px, py) = ((x * w) as i32 + r.left, (y * h) as i32 + r.top);
                if *long {
                    sh(format!("input swipe {px} {py} {px} {py} 700")).await?;
                } else {
                    sh(format!("input tap {px} {py}")).await?;
                }
            }
            TeachEvent::Swipe { x1, y1, x2, y2 } => {
                sh(format!(
                    "input swipe {} {} {} {} 300",
                    (x1 * w) as i32,
                    (y1 * h) as i32,
                    (x2 * w) as i32,
                    (y2 * h) as i32
                ))
                .await?;
            }
            TeachEvent::Text { text } => {
                sh(format!("input text {}", text.replace(' ', "%s"))).await?;
            }
            TeachEvent::Key { key } => {
                sh(format!(
                    "input keyevent {}",
                    match key.as_str() {
                        "back" => 4,
                        "home" => 3,
                        _ => 66,
                    }
                ))
                .await?;
            }
        }
        if let Some(s) = step {
            println!(
                "{:<12} → {:<28} sure={} sel={}",
                g,
                s.label,
                s.sure,
                s.sel.map(|x| x.describe()).unwrap_or_default()
            );
        }
        tokio::time::sleep(Duration::from_millis(700)).await;
        tree = d.ui_dump().await?;
        rec.seen(&tree);
    }
    let yaml = rec.compile("probe", title);
    std::fs::write(out, &yaml)?;
    println!("---\n{yaml}");
    Ok(())
}

fn regex_escape(s: &str) -> String {
    s.chars()
        .map(|c| {
            if "\\.+*?()|[]{}^$".contains(c) {
                format!("\\{c}")
            } else {
                c.to_string()
            }
        })
        .collect()
}
