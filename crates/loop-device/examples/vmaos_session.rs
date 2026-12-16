//! Cloud phone ADB sessions, with Loop's own settings (~/.loop/settings.json; AK/SK never printed):
//!   vmaos_session <phoneCode>            list the phone's sessions and their state
//!   vmaos_session <phoneCode> ensure     open (or renew) the tunnel as Loop does, check adb, close
use loop_device::vmaos::{BASE_URL, Client, Credentials, Tunnels, parse_time};

#[tokio::main]
async fn main() -> anyhow::Result<()> {
    env_logger::init();
    let mut a = std::env::args().skip(1);
    let code = a.next().expect("phone code");
    let what = a.next().unwrap_or_else(|| "list".into());
    let home = std::env::var("HOME")?;
    let s: serde_json::Value = serde_json::from_str(&std::fs::read_to_string(format!(
        "{home}/.loop/settings.json"
    ))?)?;
    let v = &s["vmaos"];
    let c = Client::new(Credentials {
        access_key: v["accessKey"].as_str().unwrap_or_default().into(),
        secret_key: v["secretKey"].as_str().unwrap_or_default().into(),
        base_url: v["baseUrl"]
            .as_str()
            .filter(|x| !x.is_empty())
            .unwrap_or(BASE_URL)
            .into(),
    })?;
    let now = std::time::SystemTime::now()
        .duration_since(std::time::UNIX_EPOCH)?
        .as_millis() as i64;
    for x in c.adb_sessions(&code).await? {
        let left = x
            .ends_at()
            .map(|e| format!("{} min", (e - now) / 60_000))
            .unwrap_or("-".into());
        println!(
            "session {} status {} control {} channel {:?} hard {:?} first {:?} terminated {:?} → over {} left {left}",
            x.id,
            x.status,
            x.control_state,
            x.channel_expires_at,
            x.hard_expires_at,
            x.first_connected_at,
            x.terminated_at,
            x.over(now)
        );
        let _ = parse_time;
    }
    if what == "ensure" {
        let t = Tunnels::default();
        let t0 = std::time::Instant::now();
        match t.ensure(&c, &code, None).await {
            Ok(serial) => {
                println!(
                    "adb OK: {serial} in {:.1}s, info {:?}",
                    t0.elapsed().as_secs_f32(),
                    t.info(&code)
                );
                let out =
                    loop_device::adb::run_serial(&serial, &["shell", "getprop ro.product.model"])
                        .await;
                println!("device: {out:?}");
                // Second call: healthy tunnel, same serial, no new session.
                println!("again: {:?}", t.ensure(&c, &code, None).await);
            }
            Err(e) => println!("ensure FAILED: {e:#}"),
        }
        if std::env::var("KEEP").is_err() {
            t.close(Some(&c), &code).await;
            println!("closed");
        }
    }
    Ok(())
}
