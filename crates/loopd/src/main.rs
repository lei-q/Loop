//! `loopd` — headless entry for Loop. In W0 it is a device debugging CLI; from W3 it will host
//! the orchestrator so Loop can run on an always-on mini PC or server without the desktop UI.
//!
//! ```text
//! loopd devices
//! loopd info     <serial>
//! loopd observe  <serial> [tree|screen|both] [--out DIR]   # prints timings, saves png/xml/txt
//! loopd bench    <serial> [N]                               # N observes, latency stats
//! loopd act      <serial> '<action json>'                   # e.g. '{"type":"tap","x":540,"y":1200}'
//! loopd probe    <serial> <minutes> [interval_s] [--package com.xingin.xhs]
//!                # risk probe: periodic dumps while an app stays foreground; logs failures
//! loopd run      <serial> <skill.yaml> [--db PATH] [--shots DIR] [--agent "bun agent/src/main.ts"] [--account ID]
//!                # run a skill script through the gateway, print outcome and trace
//! loopd check    <skill.yaml>...                            # validate skill files
//! loopd explore  <serial> <package> "<goal>" --agent CMD [--steps N] [--out draft.yaml] [--db PATH]
//!                # read-only exploration; the model drafts a skill YAML from what worked
//! loopd usage    [--db PATH]                                # model spend today / all time
//! ```
use anyhow::{Context, Result, bail};
use loop_device::device::{Action, Device, ObserveMode, Observation};
use loop_device::scrcpy::SessionManager;
use loop_device::{adb, uitree::UiTree};
use std::path::PathBuf;
use std::time::{Duration, Instant};

#[tokio::main]
async fn main() -> Result<()> {
    env_logger::Builder::from_env(env_logger::Env::default().default_filter_or("warn")).init();
    let args: Vec<String> = std::env::args().skip(1).collect();
    let arg = |i: usize| args.get(i).map(String::as_str);
    let flag = |name: &str| args.iter().position(|a| a == name).and_then(|i| args.get(i + 1)).cloned();

    // Paste of non-ASCII text needs scrcpy-server; look for it next to the repo resources.
    let jar = std::env::var("LOOP_SCRCPY_SERVER")
        .map(PathBuf::from)
        .unwrap_or_else(|_| PathBuf::from(env!("CARGO_MANIFEST_DIR")).join("../../src-tauri/resources/scrcpy-server"));
    let mirrors = SessionManager::new(jar);
    let device = |i: usize| -> Result<Device> {
        Ok(Device::new(arg(i).context("missing <serial>")?, mirrors.clone()))
    };

    match arg(0) {
        Some("devices") => {
            for d in adb::list_devices().await? {
                println!("{}\t{}\t{}\t{}", d.serial, d.state, d.transport, d.model.unwrap_or_default());
            }
        }
        Some("info") => println!("{}", serde_json::to_string_pretty(&device(1)?.info().await?)?),
        Some("observe") => {
            let mode = parse_mode(arg(2))?;
            let obs = device(1)?.observe(mode).await;
            print_obs(&obs);
            let out = PathBuf::from(flag("--out").unwrap_or_else(|| "loop-observe".into()));
            save_obs(&obs, &out)?;
            println!("saved to {}", out.display());
        }
        Some("bench") => {
            let n: usize = arg(2).and_then(|s| s.parse().ok()).unwrap_or(10);
            bench(&device(1)?, n).await;
        }
        Some("act") => {
            let action: Action = serde_json::from_str(arg(2).context("missing action json")?)?;
            let r = device(1)?.act(&action).await?;
            println!("{}", serde_json::to_string(&r)?);
        }
        Some("probe") => {
            let minutes: u64 = arg(2).and_then(|s| s.parse().ok()).context("missing <minutes>")?;
            let interval: u64 = arg(3).and_then(|s| s.parse().ok()).unwrap_or(60);
            probe(&device(1)?, minutes, interval, flag("--package")).await?;
        }
        Some("run") => {
            let skill_path = PathBuf::from(arg(2).context("missing <skill.yaml>")?);
            run_skill(device(1)?, &skill_path, flag("--db"), flag("--shots"), flag("--agent"), flag("--account")).await?;
        }
        Some("explore") => {
            let package = arg(2).context("missing <package>")?.to_string();
            let goal = arg(3).context("missing \"<goal>\"")?.to_string();
            let steps = flag("--steps").and_then(|s| s.parse().ok()).unwrap_or(25);
            explore(device(1)?, package, goal, steps, flag("--agent"), flag("--out"), flag("--db")).await?;
        }
        Some("usage") => {
            let store = loop_core::Store::open(std::path::Path::new(&flag("--db").unwrap_or_else(|| "loop-dev.db".into())))?;
            let midnight = {
                let now = loop_core::runlog::now_ms();
                now - now.rem_euclid(86_400_000) - 8 * 3_600_000 // Asia/Shanghai day start (approx.)
            };
            for (label, since) in [("today", midnight), ("all", 0)] {
                let u = loop_core::runlog::usage_since(&store, None, since)?;
                println!("{label:<6} calls {:>4}  in {:>8}  out {:>7}  ¥{:.4}", u.calls, u.tokens_in, u.tokens_out, u.cost_cny);
            }
        }
        Some("check") => {
            let mut bad = 0;
            for p in args.iter().skip(1) {
                match loop_core::skill::Skill::load(std::path::Path::new(p)) {
                    Ok(s) => println!("ok   {p}  ({} v{}, {} steps)", s.id, s.version, s.steps.len()),
                    Err(e) => {
                        bad += 1;
                        println!("FAIL {p}: {e:#}");
                    }
                }
            }
            if bad > 0 {
                std::process::exit(1);
            }
        }
        _ => {
            eprintln!("usage: loopd devices | info <s> | observe <s> [tree|screen|both] [--out DIR] | bench <s> [N] | act <s> <json> | probe <s> <min> [interval_s] [--package P] | run <s> <skill.yaml> [--db P] [--shots DIR] [--agent CMD] | check <skill.yaml>...");
            std::process::exit(2);
        }
    }
    mirrors.stop_all();
    Ok(())
}

fn parse_mode(s: Option<&str>) -> Result<ObserveMode> {
    Ok(match s {
        None | Some("both") => ObserveMode::Both,
        Some("tree") => ObserveMode::Tree,
        Some("screen") => ObserveMode::Screen,
        Some(o) => bail!("unknown mode {o}"),
    })
}

fn print_obs(o: &Observation) {
    let t = &o.timings;
    println!(
        "{}  total {}ms | screencap {:?}ms | dump {:?}ms | foreground {:?}ms",
        o.serial, t.total_ms, t.screencap_ms, t.dump_ms, t.foreground_ms
    );
    println!("foreground: {}", o.foreground.as_deref().unwrap_or("?"));
    if let Some(png) = &o.screenshot {
        println!("screenshot: {} KB", png.len() / 1024);
    }
    if let Some(e) = &o.screenshot_error {
        println!("screenshot error: {e}");
    }
    if let Some(tree) = &o.tree {
        println!("tree: {} nodes, {} interesting, root {:?}", tree.nodes.len(), tree.interesting().count(), tree.root_bounds());
    }
    if let Some(e) = &o.tree_error {
        println!("tree error: {e}");
    }
}

fn save_obs(o: &Observation, dir: &PathBuf) -> Result<()> {
    std::fs::create_dir_all(dir)?;
    let stem = format!("{}-{}", o.serial.replace([':', '.'], "_"), o.at);
    if let Some(png) = &o.screenshot {
        std::fs::write(dir.join(format!("{stem}.png")), png)?;
    }
    if let Some(tree) = &o.tree {
        std::fs::write(dir.join(format!("{stem}.txt")), tree.to_lines())?;
        std::fs::write(dir.join(format!("{stem}.json")), serde_json::to_string_pretty(tree)?)?;
    }
    Ok(())
}

fn stats(label: &str, mut v: Vec<u64>) {
    if v.is_empty() {
        println!("{label}: no samples");
        return;
    }
    v.sort_unstable();
    let p = |q: f64| v[((v.len() - 1) as f64 * q).round() as usize];
    println!("{label}: n={} p50={}ms p90={}ms max={}ms", v.len(), p(0.5), p(0.9), v[v.len() - 1]);
}

async fn bench(d: &Device, n: usize) {
    let (mut total, mut shot, mut dump) = (vec![], vec![], vec![]);
    let mut dump_fail = 0;
    for i in 0..n {
        let o = d.observe(ObserveMode::Both).await;
        total.push(o.timings.total_ms);
        shot.extend(o.timings.screencap_ms.filter(|_| o.screenshot.is_some()));
        if o.tree.is_some() {
            dump.extend(o.timings.dump_ms);
        } else {
            dump_fail += 1;
            eprintln!("#{i} dump failed: {}", o.tree_error.unwrap_or_default());
        }
    }
    stats("observe(both)", total);
    stats("screencap", shot);
    stats("ui dump", dump);
    println!("ui dump failures: {dump_fail}/{n}");
}

/// Keep an app in the foreground and dump its UI periodically, the way skills will.
/// Records whether dumps keep working and whether the app gets kicked out (logout, risk page).
async fn probe(d: &Device, minutes: u64, interval: u64, package: Option<String>) -> Result<()> {
    let deadline = Instant::now() + Duration::from_secs(minutes * 60);
    let (mut ok, mut fail, mut left) = (0u32, 0u32, 0u32);
    let mut dumps = vec![];
    if let Some(p) = &package {
        d.act(&Action::Launch { package: p.clone() }).await?;
        tokio::time::sleep(Duration::from_secs(5)).await;
    }
    println!("time\tresult\tms\tforeground\tnote");
    while Instant::now() < deadline {
        let o = d.observe(ObserveMode::Tree).await;
        let fg = o.foreground_package().unwrap_or("?").to_string();
        let off_app = package.as_deref().is_some_and(|p| fg != p);
        let note = o.tree.as_ref().map(risk_hint).unwrap_or_default();
        match &o.tree {
            Some(_) => {
                ok += 1;
                dumps.extend(o.timings.dump_ms);
            }
            None => fail += 1,
        }
        if off_app {
            left += 1;
        }
        println!(
            "{}\t{}\t{}\t{}\t{}",
            o.at,
            if o.tree.is_some() { "ok" } else { "FAIL" },
            o.timings.dump_ms.unwrap_or(0),
            fg,
            o.tree_error.as_deref().unwrap_or(&note)
        );
        tokio::time::sleep(Duration::from_secs(interval)).await;
    }
    println!("--\ndumps ok {ok}, failed {fail}, samples outside app {left}");
    stats("ui dump", dumps);
    Ok(())
}

/// Flag screens that look like login / verification / risk-control pages.
fn risk_hint(t: &UiTree) -> String {
    const WORDS: &[&str] = &["验证码", "滑块", "安全验证", "登录", "账号异常", "环境异常", "人脸", "频繁"];
    let hits: Vec<&str> = WORDS
        .iter()
        .copied()
        .filter(|w| t.nodes.iter().any(|n| n.text.contains(w) || n.desc.contains(w)))
        .collect();
    if hits.is_empty() { String::new() } else { format!("risk words: {}", hits.join(",")) }
}

/// Run one skill against a real phone, using a scratch (or given) database for the run log.
async fn run_skill(dev: Device, path: &std::path::Path, db: Option<String>, shots: Option<String>, agent_cmd: Option<String>, account: Option<String>) -> Result<()> {
    use loop_core::agent::{Agent, NoAgent, sidecar::Sidecar};
    use loop_core::gateway::{Gateway, Takeover};
    use loop_core::runlog::{NewRun, RunLog, trace};
    use loop_core::runtime::{RunOptions, Runtime, extra_human_only};
    use loop_core::{Store, skill::Skill};

    let skill = Skill::load(path)?;
    let db = PathBuf::from(db.unwrap_or_else(|| "loop-dev.db".into()));
    let store = Store::open(&db)?;
    // A phone row is needed for the run log; register the serial on first use.
    store.ensure_dev_phone(&dev.serial)?;
    if let Some(acc) = &account {
        store.ensure_dev_account(&dev.serial, acc)?;
    }

    let sidecar = match &agent_cmd {
        Some(cmd) => {
            let mut parts = cmd.split_whitespace().map(String::from);
            let prog = parts.next().context("empty --agent")?;
            let s = Sidecar::spawn(prog.into(), parts.collect(), vec![]).await?;
            println!("agent: {}", s.call("routes", serde_json::json!({})).await?.get("locate").cloned().unwrap_or_default());
            Some(s)
        }
        None => None,
    };
    let agent: &dyn Agent = match &sidecar {
        Some(s) => s.as_ref(),
        None => &NoAgent,
    };

    let serial = dev.serial.clone();
    let gw = Gateway::new(dev, Takeover::default(), skill.commit_buttons(), extra_human_only(&skill));
    let log = RunLog::start(
        &store,
        NewRun { phone_id: &serial, account_id: account.as_deref(), job_id: None, skill_id: &skill.id, skill_version: skill.version, priority: 0 },
        shots.as_deref().map(std::path::Path::new),
    )?;
    let run_id = log.run_id.clone();
    let opts = RunOptions { phone_id: serial, screenshots: shots.is_some(), ..Default::default() };
    let started = Instant::now();
    let outcome = Runtime::new(&gw, &agent, log, &skill, opts).run().await;
    println!("run {run_id} in {:.1}s", started.elapsed().as_secs_f32());
    for s in trace(&store, &run_id)? {
        println!("{:>3} {:<6} {:<7} {:>5}ms  {:<16} {}  {}", s.seq, s.method, s.result, s.ms, s.step_path, s.intent, s.reason);
    }
    println!("outcome: {}", serde_json::to_string_pretty(&outcome)?);
    // Read-stats style results: show「比平时」for each post.
    if let loop_core::runtime::Outcome::Done { result } = &outcome {
        if let Some(posts) = result.get("posts").and_then(|p| p.as_array()) {
            let posts: Vec<loop_core::stats::PostStat> = posts.iter().filter_map(|p| serde_json::from_value(p.clone()).ok()).collect();
            if let Some(acc) = &account {
                let followers = result.get("followers").and_then(|f| f.as_i64());
                match loop_core::stats::save_snapshot(&store, acc, followers, &posts) {
                    Ok(at) => println!("snapshot saved for {acc} at {at}"),
                    Err(e) => println!("snapshot not saved: {e:#}"),
                }
            }
            println!("比平时（互动 = 赞 + 评 + 藏，对比其余笔记的中位数）：");
            for v in loop_core::stats::vs_usual(&posts) {
                let ratio = v.ratio.map(|r| format!("×{r}")).unwrap_or_else(|| "—".into());
                println!("  {:<6} {:>6}  {}", ratio, v.engagement.map(|e| e.to_string()).unwrap_or_else(|| "?".into()), v.title);
            }
        }
    }
    Ok(())
}

async fn explore(dev: Device, package: String, goal: String, steps: u32, agent_cmd: Option<String>, out: Option<String>, db: Option<String>) -> Result<()> {
    use loop_core::agent::sidecar::Sidecar;
    use loop_core::explore::{ExploreOptions, explore};
    use loop_core::runlog::{NewRun, RunLog, trace};

    let cmd = agent_cmd.context("explore needs --agent \"bun --env-file=.env agent/src/main.ts\"")?;
    let mut parts = cmd.split_whitespace().map(String::from);
    let agent = Sidecar::spawn(parts.next().context("empty --agent")?.into(), parts.collect(), vec![]).await?;
    let route = agent.call("routes", serde_json::json!({})).await?;
    println!("explore model: {}", route.get("explore").map(|r| format!("{}:{}", r["provider"], r["model"])).unwrap_or_default());

    let store = loop_core::Store::open(std::path::Path::new(&db.unwrap_or_else(|| "loop-dev.db".into())))?;
    store.ensure_dev_phone(&dev.serial)?;
    let serial = dev.serial.clone();
    let log = RunLog::start(&store, NewRun { phone_id: &serial, account_id: None, job_id: None, skill_id: "explore", skill_version: 0, priority: 0 }, None)?;
    let run_id = log.run_id.clone();
    let started = Instant::now();
    let outcome = explore(dev, agent.as_ref(), log, &ExploreOptions { goal, app: package, max_steps: steps, always_screenshot: false }).await?;
    println!("explore {run_id}: {} in {} steps, {:.0}s, ¥{:.4}", outcome.status, outcome.steps, started.elapsed().as_secs_f32(), outcome.cost_cny);
    for s in trace(&store, &run_id)? {
        println!("{:>3} {:<7} {:>6}ms  {}  | {}  {}", s.seq, s.result, s.ms, s.step_path, s.intent, s.reason);
    }
    println!("reason: {}", outcome.reason);
    if let Some(e) = &outcome.draft_error {
        println!("draft does not validate: {e}");
    }
    if let Some(y) = &outcome.skill_yaml {
        let path = out.unwrap_or_else(|| "explore-draft.yaml".into());
        std::fs::write(&path, y)?;
        println!("draft written to {path}");
    }
    Ok(())
}
