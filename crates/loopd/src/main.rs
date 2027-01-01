//! `loopd` — headless entry for Loop. In W0 it is a device debugging CLI; from W3 it will host
//! the orchestrator so Loop can run on an always-on mini PC or server without the desktop UI.
//!
//! ```text
//! loopd devices
//! loopd android <devices|observe|locate|wait|scroll|navigate|diagnose|watch> [JSON]
//! loopd android-mcp                                      # stdio adapter to the desktop gateway
//! loopd info     <serial>
//! loopd diagnose <serial> <package>                          # bounded app health report
//! loopd watch <serial> <package> [--region 0,0,100,100] [--ms 10000] [--interval 500] [--until TEXT]
//! loopd observe  <serial> [tree|screen|both] [--out DIR]   # prints timings, saves png/xml/txt
//! loopd bench    <serial> [N]                               # N observes, latency stats
//! loopd act      <serial> '<action json>'                   # e.g. '{"type":"tap","x":540,"y":1200}'
//! loopd probe    <serial> <minutes> [interval_s] [--package com.xingin.xhs]
//!                # risk probe: periodic dumps while an app stays foreground; logs failures
//! loopd run      <serial> <SKILL.md|skill.yaml> [--db PATH] [--shots DIR] [--agent "bun agent/src/main.ts"] [--account ID] [--param name=value]... [--repair]
//!                # run a skill script through the gateway, print outcome and trace
//! loopd check    <SKILL.md|skill.yaml>...                            # validate skill files
//! loopd explore  <serial> <package> "<goal>" --agent CMD [--steps N] [--out draft.yaml] [--db PATH]
//!                # read-only exploration; the model drafts a skill YAML from what worked
//! loopd errand   <serial> "<goal>" --agent CMD [--app PKG] [--steps N] [--save DIR] [--from ERRAND_ID] [--db PATH]
//!                # 交代一件事: the model does it on the phone; its questions are answered on stdin
//!                # (one line each, 好了 after dealing with a login screen); --save keeps the way it
//!                # was done as a skill in DIR/mine/
//! loopd eval     <serial> eval/phone/tasks.yaml --shadow-batch ENGINE --model-routes JSON [--only id,prefix.] [--tag 设置] [--out DIR]
//! loopd eval     <serial> eval/phone/tasks.yaml --shadow-engine ENGINE --model-routes JSON [--only id]
//!                # 交代一件事 on the task set, each checked on the phone with adb; report in DIR (eval/phone/runs)
//! loopd chat-stats [days] [--db PATH]                        # 对话 traces: tool calls, errors, how often the output had to be repaired
//! loopd usage    [--db PATH]                                # model spend today / all time
//! loopd job add  <serial> <account> <skill_id> "<schedule>" [--priority N] [--trust confirm|sample|auto] [--db PATH]
//! loopd job list [--db PATH]                                 # jobs, next run, recent runs
//! loopd job run  <job_id> [--db PATH]                        # queue a run now
//! loopd drafts   [--db PATH]                                 # the confirm stream: pending drafts
//! loopd send     <draft_id> ["edited text"] [--db PATH]      # 发送 (queues a send run)
//! loopd drop     <draft_id> ["reason"] [--db PATH]           # 不发; a reason becomes a rule
//! loopd asks     [--db PATH]                                 # open「需要你」
//! loopd persona  <account> "<name>" "<voice>" ["底线1;底线2"] [--db PATH]
//! loopd post new  <account> "<brief>" <file>... --agent CMD [--db PATH]   # Loop writes a caption draft
//! loopd post ok   <draft_id> [--title T] [--body B] [--at HH:MM] [--db PATH]  # confirm + schedule
//! loopd post list [--db PATH]
//! loopd post cancel <content_id> [--db PATH]
//! loopd today    [--db PATH]                                 # 每天早上一句话 (last 24 h)
//! loopd health   [days] [--db PATH]                          # stability vs. MVP acceptance
//! loopd trace    <run_id> [--db PATH]                        # every step of a run
//! loopd flag     <run_id> <seq> wrong_place|misread|not_like_me|should_not ["note"] [--db PATH]
//! loopd serve    [--db PATH] [--agent CMD] [--gap 120-300] [--quiet HH:MM-HH:MM]   (LOOP_SKILLS_DIR overrides ./skills)
//!                # run the orchestrator: due jobs -> per-phone queues; type `take <serial>` /
//!                # `give <serial>` on stdin to take over / hand back a phone
//! ```
mod android;
mod eval;
mod loop_mcp;
mod shadow_engine;
mod sma_bridge;

use anyhow::{Context, Result, bail};
use loop_device::device::{Action, Device, Observation, ObserveMode};
use loop_device::scrcpy::SessionManager;
use loop_device::{adb, uitree::UiTree};
use std::path::PathBuf;
use std::time::{Duration, Instant};

#[tokio::main]
async fn main() -> Result<()> {
    env_logger::Builder::from_env(env_logger::Env::default().default_filter_or("warn")).init();
    let args: Vec<String> = std::env::args().skip(1).collect();
    match args.first().map(String::as_str) {
        Some("android") => return android::cli(&args[1..]).await,
        Some("android-mcp") => return android::mcp().await,
        _ => {}
    }
    // ~/.loop/settings.json (models, keys, adb) — shared with the app; imports ./.env once.
    let shadow_eval = args.first().is_some_and(|arg| arg == "eval")
        && args.iter().any(|arg| arg == "--shadow-engine");
    let settings_path = loop_core::settings::path();
    let loop_mcp = args.first().is_some_and(|arg| arg == "loop-mcp");
    let settings = if shadow_eval || loop_mcp {
        loop_core::settings::load(&settings_path)
    } else {
        loop_core::settings::load_or_migrate(&settings_path, &[PathBuf::from(".env")])
    };
    match settings {
        Ok(st) if !st.adb.path.is_empty() => {
            loop_device::adb::set_adb_path(Some(PathBuf::from(&st.adb.path)))
        }
        Ok(_) => {}
        Err(_) if loop_mcp => eprintln!("无法读取 Loop 设置，手机任务需在设置可用后启动"),
        Err(e) => eprintln!("settings: {e:#}"),
    }
    let arg = |i: usize| args.get(i).map(String::as_str);
    let flag = |name: &str| {
        args.iter()
            .position(|a| a == name)
            .and_then(|i| args.get(i + 1))
            .cloned()
    };

    // Paste of non-ASCII text needs scrcpy-server; look for it next to the repo resources.
    let jar = std::env::var("LOOP_SCRCPY_SERVER")
        .map(PathBuf::from)
        .unwrap_or_else(|_| {
            PathBuf::from(env!("CARGO_MANIFEST_DIR"))
                .join("../../src-tauri/resources/scrcpy-server")
        });
    let mirrors = SessionManager::new(jar);
    if loop_mcp {
        return loop_mcp::mcp(mirrors).await;
    }
    let device = |i: usize| -> Result<Device> {
        Ok(Device::new(
            arg(i).context("missing <serial>")?,
            mirrors.clone(),
        ))
    };

    match arg(0) {
        Some("devices") => {
            for d in adb::list_devices().await? {
                println!(
                    "{}\t{}\t{}\t{}",
                    d.serial,
                    d.state,
                    d.transport,
                    d.model.unwrap_or_default()
                );
            }
        }
        Some("info") => println!(
            "{}",
            serde_json::to_string_pretty(&device(1)?.info().await?)?
        ),
        Some("watch") => {
            use loop_core::text_watch::{ScreenReader, Watch};
            let phone = device(1)?;
            let region = flag("--region").unwrap_or_else(|| "0,0,100,100".into());
            let region = region
                .split(',')
                .map(str::parse::<u8>)
                .collect::<Result<Vec<_>, _>>()?;
            let spec = Watch {
                package: arg(2).context("missing <package>")?.into(),
                region: region
                    .try_into()
                    .map_err(|_| anyhow::anyhow!("--region left,top,right,bottom"))?,
                duration_ms: flag("--ms").as_deref().unwrap_or("10000").parse()?,
                interval_ms: flag("--interval").as_deref().unwrap_or("500").parse()?,
                until: flag("--until"),
            };
            let gw =
                loop_core::gateway::Gateway::read_only(ScreenReader(phone), Default::default());
            let result = tokio::select! {
                report = spec.run(&gw, |delta| {
                    println!("{}", serde_json::to_string(&delta)?);
                    Ok(())
                }) => report,
                _ = tokio::signal::ctrl_c() => Err(anyhow::anyhow!("监测已停止")),
            };
            loop_device::reader::stop(gw.serial()).await;
            println!("{}", serde_json::to_string(&result?)?);
        }
        Some("diagnose") => {
            let phone = device(1)?;
            let package = arg(2).context("missing <package>")?;
            let cancel = Default::default();
            let checks = tokio::select! {
                result = loop_device::diagnostics::diagnose(&phone, package, &cancel) => result?,
                _ = tokio::signal::ctrl_c() => bail!("诊断已停止"),
            };
            println!("{}", serde_json::to_string_pretty(&checks)?);
        }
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
            // Several actions in one process (keeps the scrcpy session for pastes alive):
            // loopd act <serial> '<json>' ['<json>' ...]
            let d = device(1)?;
            for raw in args.iter().skip(2).filter(|a| a.starts_with('{')) {
                let action: Action = serde_json::from_str(raw)?;
                let r = d.act(&action).await?;
                println!("{}", serde_json::to_string(&r)?);
                tokio::time::sleep(Duration::from_millis(300)).await;
            }
        }
        Some("probe") => {
            let minutes: u64 = arg(2)
                .and_then(|s| s.parse().ok())
                .context("missing <minutes>")?;
            let interval: u64 = arg(3).and_then(|s| s.parse().ok()).unwrap_or(60);
            probe(&device(1)?, minutes, interval, flag("--package")).await?;
        }
        Some("run") => {
            let skill_path = PathBuf::from(arg(2).context("missing <SKILL.md|skill.yaml>")?);
            // --param name=value (any number): the skill's params, checked like a run from 对话.
            let mut given = serde_json::Map::new();
            for (i, a) in args.iter().enumerate() {
                if a == "--param" {
                    let kv = args.get(i + 1).context("--param needs name=value")?;
                    let (k, v) = kv.split_once('=').context("--param needs name=value")?;
                    given.insert(
                        k.trim().to_string(),
                        serde_json::Value::String(v.to_string()),
                    );
                }
            }
            let repair = args.iter().any(|a| a == "--repair");
            run_skill(
                device(1)?,
                &skill_path,
                flag("--db"),
                flag("--shots"),
                flag("--agent"),
                flag("--account"),
                serde_json::Value::Object(given),
                repair,
            )
            .await?;
        }
        Some("explore") => {
            let package = arg(2).context("missing <package>")?.to_string();
            let goal = arg(3).context("missing \"<goal>\"")?.to_string();
            let steps = flag("--steps").and_then(|s| s.parse().ok()).unwrap_or(25);
            explore(
                device(1)?,
                package,
                goal,
                steps,
                flag("--agent"),
                flag("--out"),
                flag("--db"),
            )
            .await?;
        }
        Some("errand") => {
            let goal = arg(2).context("missing \"<goal>\"")?.to_string();
            let steps: Option<u32> = flag("--steps").and_then(|s| s.parse().ok());
            let r = errand(
                device(1)?,
                goal,
                flag("--app"),
                steps,
                flag("--agent"),
                flag("--engine"),
                flag("--model-routes"),
                flag("--save"),
                flag("--db"),
                flag("--from"),
            )
            .await;
            // Exit here: the stdin reader would otherwise keep the runtime from shutting down.
            if let Err(e) = r {
                eprintln!("Error: {e:#}");
                std::process::exit(1);
            }
            std::process::exit(0);
        }
        Some("eval") => {
            let r = eval_cmd(
                device(1)?,
                arg(2).context("missing <tasks.yaml>")?.into(),
                &flag,
            )
            .await;
            if let Err(e) = r {
                eprintln!("Error: {e:#}");
                std::process::exit(1);
            }
            std::process::exit(0);
        }
        Some("chat-stats") => {
            let store = open_db(flag("--db"))?;
            let days: f64 = arg(1).and_then(|d| d.parse().ok()).unwrap_or(7.0);
            let since = loop_core::runlog::now_ms() - (days * 86_400_000.0) as i64;
            print!(
                "{}",
                loop_core::runlog::chat_trace_report(&store, since)?.to_text()
            );
        }
        Some("usage") => {
            let store = loop_core::Store::open(std::path::Path::new(
                &flag("--db").unwrap_or_else(|| "loop-dev.db".into()),
            ))?;
            let midnight = {
                let now = loop_core::runlog::now_ms();
                now - now.rem_euclid(86_400_000) - 8 * 3_600_000 // Asia/Shanghai day start (approx.)
            };
            for (label, since) in [("today", midnight), ("all", 0)] {
                let u = loop_core::runlog::usage_since(&store, None, since)?;
                println!(
                    "{label:<6} calls {:>4}  in {:>8}  out {:>7}  ¥{:.4}",
                    u.calls, u.tokens_in, u.tokens_out, u.cost_cny
                );
            }
        }
        Some("job") => job_cmd(&args[1..], flag("--db")).await?,
        Some("today") => {
            let store = open_db(flag("--db"))?;
            let f = loop_core::summary::facts(&store, 24)?;
            println!("{}", loop_core::summary::one_line(&f));
            println!(
                "（24 小时：跑完 {} 次、失败 {} 次，模型花费 ¥{:.4}）",
                f.runs_done, f.runs_failed, f.cost_cny
            );
        }
        Some("health") => {
            let store = open_db(flag("--db"))?;
            let days: f64 = arg(1).and_then(|d| d.parse().ok()).unwrap_or(7.0);
            print!(
                "{}",
                loop_core::health::to_text(&loop_core::health::report(&store, days)?)
            );
        }
        Some("trace") => {
            let store = open_db(flag("--db"))?;
            let run = arg(1).context("missing <run_id>")?;
            for s in loop_core::runlog::trace(&store, run)? {
                println!(
                    "{:>3} {:<6} {:<7} {:>6}ms  {:<28} {}  {}",
                    s.seq, s.method, s.result, s.ms, s.step_path, s.intent, s.reason
                );
            }
        }
        Some("flag") => {
            let store = open_db(flag("--db"))?;
            let (run, seq, reason) = (
                arg(1).context("run")?,
                arg(2).context("seq")?.parse()?,
                arg(3).context("reason")?,
            );
            let note = arg(4).filter(|a| !a.starts_with("--")).unwrap_or("");
            let r = loop_core::feedback::flag_step(&store, run, seq, reason, note)?;
            println!("{}", serde_json::to_string(&r)?);
        }
        Some("post") => post_cmd(&args[1..], flag("--db"), flag("--agent"), &mirrors).await?,
        Some("drafts") => {
            let store = open_db(flag("--db"))?;
            let drafts = loop_core::memory::pending_drafts(&store, None)?;
            if drafts.is_empty() {
                println!("没有等你确认的草稿");
            }
            for d in drafts {
                println!(
                    "{}  @{}  「{}」：{}\n    → {}",
                    d.id, d.account_id, d.comment_user, d.comment_text, d.text
                );
            }
        }
        Some("send") => {
            let store = open_db(flag("--db"))?;
            let id = arg(1).context("missing <draft_id>")?;
            let edited = arg(2).filter(|a| !a.starts_with("--"));
            let d = loop_core::memory::confirm(&store, id, edited)?;
            println!(
                "confirmed; send run {:?}{}",
                d.send_run,
                d.suggest_ask
                    .map(|a| format!("; suggest ask {a}"))
                    .unwrap_or_default()
            );
        }
        Some("drop") => {
            let store = open_db(flag("--db"))?;
            let id = arg(1).context("missing <draft_id>")?;
            let reason = arg(2).filter(|a| !a.starts_with("--"));
            loop_core::memory::drop_draft(&store, id, reason)?;
            println!(
                "dropped{}",
                reason
                    .map(|r| format!("; new rule: {r}"))
                    .unwrap_or_default()
            );
        }
        Some("asks") => {
            let store = open_db(flag("--db"))?;
            for a in store.open_asks()? {
                println!("{a}");
            }
        }
        Some("persona") => {
            let store = open_db(flag("--db"))?;
            let (acc, name, voice) = (
                arg(1).context("account")?,
                arg(2).context("name")?,
                arg(3).unwrap_or(""),
            );
            let rules: Vec<String> = arg(4)
                .filter(|a| !a.starts_with("--"))
                .map(|r| {
                    r.split([';', '；'])
                        .map(|x| x.trim().to_string())
                        .filter(|x| !x.is_empty())
                        .collect()
                })
                .unwrap_or_default();
            store.set_persona(acc, name, voice, &rules, None)?;
            println!("persona for {acc}: {name} / {voice} / {rules:?}");
        }
        Some("serve") => {
            serve(
                flag("--db"),
                flag("--agent"),
                flag("--gap"),
                flag("--quiet"),
            )
            .await?
        }
        Some("check") => {
            let mut bad = 0;
            for p in args.iter().skip(1) {
                match loop_core::skill::Skill::load(std::path::Path::new(p)) {
                    Ok(s) => println!(
                        "ok   {p}  ({} v{}, {})",
                        s.id,
                        s.version,
                        if s.prompt.is_some() {
                            "prompt".into()
                        } else {
                            format!("{} steps", s.steps.len())
                        }
                    ),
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
            eprintln!(
                "usage: loopd devices | info <s> | observe <s> [tree|screen|both] [--out DIR] | bench <s> [N] | act <s> <json> | probe <s> <min> [interval_s] [--package P] | run <s> <SKILL.md|skill.yaml> [--db P] [--shots DIR] [--agent CMD] | check <SKILL.md|skill.yaml>..."
            );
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
        println!(
            "tree: {} nodes, {} interesting, root {:?}",
            tree.nodes.len(),
            tree.interesting().count(),
            tree.root_bounds()
        );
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
        std::fs::write(
            dir.join(format!("{stem}.json")),
            serde_json::to_string_pretty(tree)?,
        )?;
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
    println!(
        "{label}: n={} p50={}ms p90={}ms max={}ms",
        v.len(),
        p(0.5),
        p(0.9),
        v[v.len() - 1]
    );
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
    const WORDS: &[&str] = &[
        "验证码",
        "滑块",
        "安全验证",
        "登录",
        "账号异常",
        "环境异常",
        "人脸",
        "频繁",
    ];
    let hits: Vec<&str> = WORDS
        .iter()
        .copied()
        .filter(|w| {
            t.nodes
                .iter()
                .any(|n| n.text.contains(w) || n.desc.contains(w))
        })
        .collect();
    if hits.is_empty() {
        String::new()
    } else {
        format!("risk words: {}", hits.join(","))
    }
}

/// Run one skill against a real phone, using a scratch (or given) database for the run log.
#[allow(clippy::too_many_arguments)]
async fn run_skill(
    dev: Device,
    path: &std::path::Path,
    db: Option<String>,
    shots: Option<String>,
    agent_cmd: Option<String>,
    account: Option<String>,
    params: serde_json::Value,
    repair: bool,
) -> Result<()> {
    use loop_core::agent::{Agent, NoAgent, sidecar::Sidecar};
    use loop_core::gateway::{Gateway, Takeover};
    use loop_core::runlog::{NewRun, RunLog, trace};
    use loop_core::runtime::{RunOptions, Runtime, extra_human_only};
    use loop_core::{Store, skill::Skill};

    // A user skill (<dir>/mine/x.yaml): its folder is the user's skill folder (for --repair).
    if let Some(dir) = path
        .parent()
        .filter(|p| p.ends_with("mine"))
        .and_then(|p| p.parent())
    {
        loop_core::teach::set_user_dir(dir.to_path_buf());
    }
    let mut skill = Skill::load(path)?;
    let vars = skill.bind(&params)?;
    if !vars.is_empty() {
        println!("params: {}", serde_json::to_string(&vars)?);
    }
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
            println!(
                "agent: {}",
                s.call("routes", serde_json::json!({}))
                    .await?
                    .get("locate")
                    .cloned()
                    .unwrap_or_default()
            );
            Some(s)
        }
        None => None,
    };
    let agent: &dyn Agent = match &sidecar {
        Some(s) => s.as_ref(),
        None => &NoAgent,
    };

    let serial = dev.serial.clone();
    let gw = Gateway::new(
        dev,
        Takeover::default(),
        skill.commit_buttons(),
        extra_human_only(&skill),
    );
    // --repair: a failed run of a user skill that never ran through is rewritten from the screen
    // it failed on and run again, as the app does (loop_core::repair).
    let outcome = loop {
        let log = RunLog::start(
            &store,
            NewRun {
                phone_id: &serial,
                account_id: account.as_deref(),
                job_id: None,
                skill_id: &skill.id,
                skill_version: skill.version,
                priority: 0,
            },
            shots.as_deref().map(std::path::Path::new),
        )?;
        let run_id = log.run_id.clone();
        let opts = RunOptions {
            phone_id: serial.clone(),
            screenshots: shots.is_some(),
            vars: vars.clone(),
            ..Default::default()
        };
        let started = Instant::now();
        let outcome = Runtime::new(&gw, &agent, log, &skill, opts).run().await;
        println!(
            "run {run_id} (v{}) in {:.1}s",
            skill.version,
            started.elapsed().as_secs_f32()
        );
        for s in trace(&store, &run_id)? {
            println!(
                "{:>3} {:<6} {:<7} {:>5}ms  {:<16} {}  {}",
                s.seq, s.method, s.result, s.ms, s.step_path, s.intent, s.reason
            );
        }
        println!("outcome: {}", serde_json::to_string_pretty(&outcome)?);
        let loop_core::runtime::Outcome::Failed { step, reason } = &outcome else {
            break outcome;
        };
        if !repair || !loop_core::repair::wanted(&store, &skill) {
            break outcome;
        }
        let screen = match gw.observe(ObserveMode::Tree).await {
            Ok(o) => o
                .tree
                .map(|t| t.to_lines().chars().take(6000).collect::<String>())
                .unwrap_or_default(),
            Err(x) => format!("（看不到屏幕：{x}）"),
        };
        let t0 = Instant::now();
        println!("\nrewriting {} from the screen it failed on…", skill.id);
        match loop_core::repair::repair(&store, agent, &skill, &run_id, step, reason, &screen).await
        {
            Ok(fixed) => {
                println!(
                    "version {} saved ({:.0}s):\n{}",
                    fixed.version,
                    t0.elapsed().as_secs_f32(),
                    std::fs::read_to_string(path)?
                );
                skill = fixed;
            }
            Err(x) => {
                println!("could not rewrite it: {x:#}");
                break outcome;
            }
        }
    };
    // Read-stats style results: show「比平时」for each post.
    if let loop_core::runtime::Outcome::Done { result } = &outcome
        && let Some(posts) = result.get("posts").and_then(|p| p.as_array())
    {
        let posts: Vec<loop_core::stats::PostStat> = posts
            .iter()
            .filter_map(|p| serde_json::from_value(p.clone()).ok())
            .collect();
        if let Some(acc) = &account {
            let followers = result.get("followers").and_then(|f| f.as_i64());
            match loop_core::stats::save_snapshot(&store, acc, followers, &posts) {
                Ok(at) => println!("snapshot saved for {acc} at {at}"),
                Err(e) => println!("snapshot not saved: {e:#}"),
            }
        }
        println!("比平时（互动 = 赞 + 评 + 藏，对比其余笔记的中位数）：");
        for v in loop_core::stats::vs_usual(&posts) {
            let ratio = v
                .ratio
                .map(|r| format!("×{r}"))
                .unwrap_or_else(|| "—".into());
            println!(
                "  {:<6} {:>6}  {}",
                ratio,
                v.engagement
                    .map(|e| e.to_string())
                    .unwrap_or_else(|| "?".into()),
                v.title
            );
        }
    }
    Ok(())
}

async fn explore(
    dev: Device,
    package: String,
    goal: String,
    steps: u32,
    agent_cmd: Option<String>,
    out: Option<String>,
    db: Option<String>,
) -> Result<()> {
    use loop_core::agent::sidecar::Sidecar;
    use loop_core::explore::{ExploreOptions, explore};
    use loop_core::runlog::{NewRun, RunLog, trace};

    let cmd = agent_cmd.context("explore needs --agent \"bun agent/src/main.ts\"")?;
    let mut parts = cmd.split_whitespace().map(String::from);
    let agent = Sidecar::spawn(
        parts.next().context("empty --agent")?.into(),
        parts.collect(),
        vec![],
    )
    .await?;
    let route = agent.call("routes", serde_json::json!({})).await?;
    println!(
        "explore model: {}",
        route
            .get("explore")
            .map(|r| format!("{}:{}", r["provider"], r["model"]))
            .unwrap_or_default()
    );

    let store = loop_core::Store::open(std::path::Path::new(
        &db.unwrap_or_else(|| "loop-dev.db".into()),
    ))?;
    store.ensure_dev_phone(&dev.serial)?;
    let serial = dev.serial.clone();
    let log = RunLog::start(
        &store,
        NewRun {
            phone_id: &serial,
            account_id: None,
            job_id: None,
            skill_id: "explore",
            skill_version: 0,
            priority: 0,
        },
        None,
    )?;
    let run_id = log.run_id.clone();
    let started = Instant::now();
    let outcome = explore(
        dev,
        agent.as_ref(),
        log,
        &ExploreOptions {
            goal,
            app: package,
            max_steps: steps,
            always_screenshot: false,
        },
    )
    .await?;
    println!(
        "explore {run_id}: {} in {} steps, {:.0}s, ¥{:.4}",
        outcome.status,
        outcome.steps,
        started.elapsed().as_secs_f32(),
        outcome.cost_cny
    );
    for s in trace(&store, &run_id)? {
        println!(
            "{:>3} {:<7} {:>6}ms  {}  | {}  {}",
            s.seq, s.result, s.ms, s.step_path, s.intent, s.reason
        );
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

#[allow(clippy::too_many_arguments)]
async fn errand(
    dev: Device,
    goal: String,
    app: Option<String>,
    steps: Option<u32>,
    agent_cmd: Option<String>,
    engine: Option<String>,
    routes: Option<String>,
    save: Option<String>,
    db: Option<String>,
    from: Option<String>,
) -> Result<()> {
    // 只有一条执行内核：新引擎。旧循环不再作为入口。
    let _ = agent_cmd;
    anyhow::ensure!(
        save.is_none() && from.is_none(),
        "引擎路径暂不支持 --save / --from"
    );
    let root = engine.context("errand 需要 --engine <引擎目录>：旧循环入口已移除")?;
    errand_with_engine(dev, goal, app, steps, root, routes, db).await
}

/// 任务入口的引擎路径：用 run.start 驱动独立 Node 进程，结果写回同一条 errand 记录。
async fn errand_with_engine(
    dev: Device,
    goal: String,
    app: Option<String>,
    steps: Option<u32>,
    engine: String,
    routes: Option<String>,
    db: Option<String>,
) -> Result<()> {
    use loop_core::phone_task;
    let app = app.context("引擎路径需要 --app <包名>")?;
    let routes = routes.context("引擎路径需要 --model-routes JSON 文件")?;
    let store = loop_core::Store::open(std::path::Path::new(
        &db.unwrap_or_else(|| "loop-dev.db".into()),
    ))?;
    store.ensure_dev_phone(&dev.serial)?;
    let thread = loop_core::chat::new_thread(&store, "loopd errand", &[])?;
    let msg =
        loop_core::chat::add_message(&store, &thread, "loop", "(loopd)", &serde_json::Value::Null)?;
    let id = phone_task::create(&store, &thread, &msg, &dev.serial, &goal, Some(&app))?;
    println!("errand {id}: {goal}（engine）");
    let out = std::env::temp_dir().join(format!(
        "loop-engine-{}-{}",
        std::process::id(),
        loop_core::runlog::now_ms()
    ));
    std::fs::create_dir_all(&out)?;
    let routes: serde_json::Value =
        serde_json::from_slice(&std::fs::read(&routes).with_context(|| format!("read {routes}"))?)?;
    let root = PathBuf::from(engine).canonicalize()?;
    // 与桌面同一条内核路径：经验按稳定目录保存；答案（含「点 / 不点」）从 stdin 一行一条送进去。
    let data = std::env::var_os("HOME")
        .map(PathBuf::from)
        .unwrap_or_else(std::env::temp_dir)
        .join(".loop")
        .join("phone-engine")
        .join("cli");
    std::fs::create_dir_all(&data)?;
    let (tx, rx) = tokio::sync::mpsc::unbounded_channel();
    tokio::spawn(async move {
        use tokio::io::AsyncBufReadExt;
        let mut lines = tokio::io::BufReader::new(tokio::io::stdin()).lines();
        while let Ok(Some(line)) = lines.next_line().await {
            let line = line.trim().to_owned();
            if !line.is_empty() && tx.send(line).is_err() {
                return;
            }
        }
    });
    let last = std::sync::Mutex::new(None::<serde_json::Value>);
    let events = |ev: &serde_json::Value| {
        match ev["type"].as_str() {
            Some("ActionRequested") => *last.lock().unwrap() = Some(ev["payload"].clone()),
            Some("ActionExecuted") => {
                if let Some(a) = last.lock().unwrap().take()
                    && let Some(step) = loop_core::engine_host::action_summary(&a)
                {
                    println!("  {step}");
                }
            }
            Some("AssistanceRequested") => println!(
                "  [需要你] {}",
                ev["payload"]["what"].as_str().unwrap_or("")
            ),
            _ => {}
        }
        Ok(())
    };
    let summary = loop_core::engine_host::run_phone_task(
        dev,
        loop_core::gateway::Takeover::default(),
        &root,
        &out,
        routes,
        &goal,
        &app,
        steps.unwrap_or(30),
        "product",
        &data,
        &events,
        rx,
        None,
        None,
        Duration::from_secs(15 * 60),
        false,
    )
    .await?;
    let status = loop_core::engine_host::engine_status(summary["outcome"].as_str());
    let steps_done: Vec<String> = summary["actionSteps"]
        .as_array()
        .map(|a| {
            a.iter()
                .filter_map(|v| v.as_str().map(str::to_owned))
                .collect()
        })
        .unwrap_or_default();
    let result = summary["acceptedClaims"]
        .as_array()
        .map(|c| {
            c.iter()
                .filter_map(serde_json::Value::as_str)
                .collect::<Vec<_>>()
                .join("\n")
        })
        .filter(|s| !s.is_empty());
    let error = if status == "done" {
        None
    } else {
        summary["result"].as_str().map(str::to_owned)
    };
    let cost = summary["cost"].as_f64().unwrap_or_default();
    phone_task::record_engine_run(
        &store,
        &id,
        &steps_done,
        status,
        result.clone(),
        error.clone(),
        cost,
    )?;
    for (i, step) in steps_done.iter().enumerate() {
        println!("  {:>2}. {step}", i + 1);
    }
    println!("[{status}] {}", result.or(error).unwrap_or_default());
    println!("报告：{}", out.display());
    Ok(())
}

async fn eval_cmd(
    dev: Device,
    tasks: PathBuf,
    flag: &dyn Fn(&str) -> Option<String>,
) -> Result<()> {
    let suite = eval::load(&tasks)?;
    let picked = eval::select(&suite, flag("--only").as_deref(), flag("--tag").as_deref());
    anyhow::ensure!(!picked.is_empty(), "no task matches");
    if std::env::args().any(|arg| arg == "--shadow-batch") {
        let root = flag("--shadow-batch")
            .filter(|arg| !arg.starts_with("--"))
            .context("--shadow-batch 需要引擎目录")?;
        let frozen = eval::frozen_suite(&tasks);
        let tasks = eval::shadow_batch_tasks(&picked)?;
        let routes =
            flag("--model-routes").context("影子批次需要显式指定 --model-routes JSON 文件")?;
        let routes = serde_json::from_slice(&std::fs::read(routes).context("读不到模型路由文件")?)
            .context("模型路由不是合法 JSON")?;
        let root = PathBuf::from(root).canonicalize()?;
        // 先读完所有外部输入再碰设备：难题标注读不到、设备不响应，都在第一条任务之前失败。
        let known_hard: std::collections::HashMap<String, serde_json::Value> =
            match flag("--known-hard") {
                Some(path) => serde_json::from_slice::<serde_json::Value>(
                    &std::fs::read(&path).with_context(|| format!("读不到难题标注 {path}"))?,
                )?
                .get("tasks")
                .and_then(serde_json::Value::as_object)
                .map(|m| m.iter().map(|(k, v)| (k.clone(), v.clone())).collect())
                .unwrap_or_default(),
                None => Default::default(),
            };
        anyhow::ensure!(
            eval::wait_phone(&dev.serial, Duration::from_secs(15)).await,
            "手机 {} 在 15 秒内没有响应，批次未开始",
            dev.serial
        );
        let out = eval::out_dir(flag("--out"));
        std::fs::create_dir_all(&out)?;
        let out = out.canonicalize()?.join(format!(
            "shadow-batch-{}-{}",
            loop_core::runlog::now_ms(),
            std::process::id()
        ));
        std::fs::create_dir(&out)?;
        println!("影子批次：{} 条只读任务，手机 {}", tasks.len(), dev.serial);
        let environment = eval::environment(&dev, &routes).await;
        let batch = eval::run_shadow_batch(dev, &root, &out, &routes, &tasks).await;
        let mut report = eval::report_json(
            "shadow-batch",
            "explicit",
            "loop-node",
            true,
            &batch.outcomes,
        );
        // 只有跑满冻结的 9 条才可能用于 M1 对照；单条验证不能被当成正式样本。
        report["m1Comparable"] = serde_json::json!(
            frozen && tasks.len() == 9 && batch.not_run.is_empty() && batch.outcomes.len() == 9
        );
        report["environment"] = environment;
        // 已标注的难题只是报告里的注解，仍计入分母。
        report["knownHard"] = serde_json::json!(
            tasks
                .iter()
                .filter_map(|t| known_hard
                    .get(&t.id)
                    .map(|v| serde_json::json!({ "id": t.id, "note": v })))
                .collect::<Vec<_>>()
        );
        report["notRun"] = serde_json::json!(batch.not_run);
        if let Some(stopped) = &batch.stopped_at {
            report["stoppedAt"] = serde_json::json!(stopped);
        }
        let path = out.join("report.json");
        std::fs::write(&path, serde_json::to_vec_pretty(&report)?)?;
        let passed = batch.outcomes.iter().filter(|o| o.pass).count();
        println!(
            "影子批次：通过 {passed}/{}，未运行 {}；报告：{}",
            batch.outcomes.len(),
            batch.not_run.len(),
            path.display()
        );
        anyhow::ensure!(
            batch.not_run.is_empty(),
            "影子批次未跑完：{}",
            batch.not_run.join("、")
        );
        return Ok(());
    }
    if std::env::args().any(|arg| arg == "--shadow-engine") {
        let root = flag("--shadow-engine")
            .filter(|arg| !arg.starts_with("--"))
            .context("--shadow-engine 需要引擎目录")?;
        let task = eval::shadow_smoke_task(&picked)?;
        let routes =
            flag("--model-routes").context("影子评测需要显式指定 --model-routes JSON 文件")?;
        let routes = serde_json::from_slice(&std::fs::read(routes).context("读不到模型路由文件")?)
            .context("模型路由不是合法 JSON")?;
        let root = PathBuf::from(root).canonicalize()?;
        let out = eval::out_dir(flag("--out"));
        std::fs::create_dir_all(&out)?;
        let out = out.canonicalize()?.join(format!(
            "shadow-{}-{}",
            loop_core::runlog::now_ms(),
            std::process::id()
        ));
        std::fs::create_dir(&out)?;
        let environment = eval::environment(&dev, &routes).await;
        let outcome = eval::run_shadow_smoke(dev, &root, &out, routes, task).await;
        let mut report = eval::report_json(
            "shadow-smoke",
            "explicit",
            "loop-node",
            true,
            std::slice::from_ref(&outcome),
        );
        report["hostAudit"] = serde_json::json!(
            out.join("host-audit.jsonl")
                .is_file()
                .then_some("host-audit.jsonl")
        );
        report["m1Comparable"] = serde_json::json!(false);
        report["environment"] = environment;
        let path = out.join("report.json");
        std::fs::write(&path, serde_json::to_vec_pretty(&report)?)?;
        println!(
            "影子冒烟：{}；报告：{}",
            if outcome.pass { "通过" } else { "未通过" },
            path.display()
        );
        anyhow::ensure!(outcome.pass, "影子冒烟未通过");
        return Ok(());
    }
    anyhow::bail!("旧执行循环已删除：评测只支持 --shadow-engine 或 --shadow-batch")
}

fn open_db(db: Option<String>) -> Result<loop_core::Store> {
    loop_core::Store::open(std::path::Path::new(
        &db.unwrap_or_else(|| "loop-dev.db".into()),
    ))
}

async fn job_cmd(args: &[String], db: Option<String>) -> Result<()> {
    use loop_core::orchestrator::{default_priority, ensure_job};
    use loop_core::policy::Trust;
    let store = open_db(db)?;
    let flag = |name: &str| {
        args.iter()
            .position(|a| a == name)
            .and_then(|i| args.get(i + 1))
            .cloned()
    };
    match args.first().map(String::as_str) {
        Some("add") => {
            let (serial, account, skill, sched) = match &args[1..] {
                [a, b, c, d, ..] => (a, b, c, d),
                _ => anyhow::bail!(
                    "usage: loopd job add <serial> <account> <skill_id> \"<schedule>\""
                ),
            };
            store.ensure_dev_phone(serial)?;
            store.ensure_dev_account(serial, account)?;
            let prio = flag("--priority")
                .and_then(|p| p.parse().ok())
                .unwrap_or_else(|| default_priority(skill));
            let trust: Trust = serde_json::from_value(serde_json::json!(
                flag("--trust").unwrap_or_else(|| "confirm".into())
            ))?;
            let id = ensure_job(&store, account, skill, sched, prio, trust)?;
            println!("job {id}: {account} {skill} \"{sched}\" priority {prio}");
        }
        Some("list") => {
            for line in store.job_overview()? {
                println!("{line}");
            }
        }
        Some("run") => {
            let job = args.get(1).context("missing <job_id>")?;
            store.queue_job_now(job)?;
            println!("queued; `loopd serve` will pick it up");
        }
        _ => anyhow::bail!("usage: loopd job add|list|run ..."),
    }
    Ok(())
}

async fn serve(
    db: Option<String>,
    agent_cmd: Option<String>,
    gap: Option<String>,
    quiet: Option<String>,
) -> Result<()> {
    use loop_core::agent::{Agent, NoAgent, sidecar::Sidecar};
    use loop_core::orchestrator::{Config, Orchestrator, PhoneFactory};
    use loop_core::phone::Phone;
    use std::sync::Arc;
    use std::sync::atomic::AtomicBool;
    use tokio::io::AsyncBufReadExt;

    let store = Arc::new(open_db(db)?);
    let _executor = store.executor_lock()?;
    if let Some(q) = &quiet {
        let (from, to) = q.split_once('-').context("--quiet wants HH:MM-HH:MM")?;
        store.set_quiet_all(from, to)?;
    }
    let jar = std::env::var("LOOP_SCRCPY_SERVER")
        .map(PathBuf::from)
        .unwrap_or_else(|_| {
            PathBuf::from(env!("CARGO_MANIFEST_DIR"))
                .join("../../src-tauri/resources/scrcpy-server")
        });
    let mirrors = SessionManager::new(jar);
    let m = mirrors.clone();
    let factory: PhoneFactory = Arc::new(move |endpoint: &str| {
        let serial = endpoint.split_once(':').map(|(_, s)| s).unwrap_or(endpoint);
        Box::new(Device::new(serial, m.clone())) as Box<dyn Phone>
    });
    let gap_ms = match gap.as_deref().map(|g| g.split_once('-').unwrap_or((g, g))) {
        Some((a, b)) => (a.parse::<i64>()? * 1000, b.parse::<i64>()? * 1000),
        None => (120_000, 300_000),
    };
    let skills_dir = std::env::var("LOOP_SKILLS_DIR")
        .map(PathBuf::from)
        .unwrap_or_else(|_| PathBuf::from("skills"));
    let cfg = Config {
        skills_dir,
        switch_gap_ms: gap_ms,
        ..Default::default()
    };
    let stop = Arc::new(AtomicBool::new(false));

    struct Dyn(Box<dyn Agent>);
    impl Agent for Dyn {
        fn locate<'a>(
            &'a self,
            req: &'a loop_core::agent::LocateRequest,
        ) -> loop_core::phone::BoxFut<'a, Result<loop_core::agent::LocateResult>> {
            self.0.locate(req)
        }
        // Forward every other capability (reply, caption, ...) too.
        fn call<'a>(
            &'a self,
            method: &'a str,
            params: serde_json::Value,
        ) -> loop_core::phone::BoxFut<'a, Result<serde_json::Value>> {
            self.0.call(method, params)
        }
    }
    let agent: Box<dyn Agent> = match agent_cmd {
        Some(cmd) => {
            let mut parts = cmd.split_whitespace().map(String::from);
            let s = Sidecar::spawn(
                parts.next().context("empty --agent")?.into(),
                parts.collect(),
                vec![],
            )
            .await?;
            Box::new(s)
        }
        None => Box::new(NoAgent),
    };
    let orch = Orchestrator::new(store.clone(), Arc::new(Dyn(agent)), factory, cfg);
    println!(
        "orchestrator running (gap {}-{}s). stdin: take <serial> | give <serial> | run <job_id> | quit",
        gap_ms.0 / 1000,
        gap_ms.1 / 1000
    );

    let o = orch.clone();
    let st = stop.clone();
    let s2 = store.clone();
    tokio::spawn(async move {
        let mut lines = tokio::io::BufReader::new(tokio::io::stdin()).lines();
        while let Ok(Some(line)) = lines.next_line().await {
            let parts: Vec<&str> = line.split_whitespace().collect();
            match parts.as_slice() {
                ["take", p] => {
                    o.takeover(p).take();
                    println!(">> {p} taken over by you");
                }
                ["give", p] => {
                    o.takeover(p).release();
                    println!(">> {p} handed back to Loop");
                }
                ["run", j] => match s2.queue_job_now(j) {
                    Ok(()) => println!(">> queued {j}"),
                    Err(e) => println!(">> {e:#}"),
                },
                ["quit"] | ["q"] => {
                    st.store(true, std::sync::atomic::Ordering::SeqCst);
                    break;
                }
                _ => println!(">> commands: take <serial> | give <serial> | run <job_id> | quit"),
            }
        }
    });
    let o = orch.clone();
    tokio::spawn(async move {
        loop {
            for e in o.drain_events() {
                println!(
                    "{} [{}] {:<11} {} {}",
                    hhmmss(),
                    e.phone_id,
                    e.kind,
                    e.run_id.as_deref().unwrap_or("-"),
                    e.detail.chars().take(160).collect::<String>()
                );
            }
            tokio::time::sleep(Duration::from_millis(300)).await;
        }
    });
    orch.serve(stop).await?;
    mirrors.stop_all();
    Ok(())
}

fn hhmmss() -> String {
    let s = (loop_core::runlog::now_ms() / 1000 + 8 * 3600) % 86_400;
    format!("{:02}:{:02}:{:02}", s / 3600, s / 60 % 60, s % 60)
}

async fn post_cmd(
    args: &[String],
    db: Option<String>,
    agent_cmd: Option<String>,
    mirrors: &std::sync::Arc<SessionManager>,
) -> Result<()> {
    use loop_core::agent::sidecar::Sidecar;
    use loop_core::publish;
    let store = open_db(db)?;
    let flag = |name: &str| {
        args.iter()
            .position(|a| a == name)
            .and_then(|i| args.get(i + 1))
            .cloned()
    };
    let positional: Vec<&String> = {
        let mut v = vec![];
        let mut skip = false;
        for a in args.iter().skip(1) {
            if skip {
                skip = false;
                continue;
            }
            if a.starts_with("--") {
                skip = true;
                continue;
            }
            v.push(a);
        }
        v
    };
    match args.first().map(String::as_str) {
        Some("new") => {
            let (acc, brief) = match positional.as_slice() {
                [a, b, ..] => (a.as_str(), b.as_str()),
                _ => anyhow::bail!("usage: loopd post new <account> \"<brief>\" <file>..."),
            };
            let files: Vec<String> = positional[2..]
                .iter()
                .map(|f| std::fs::canonicalize(f).map(|p| p.to_string_lossy().into_owned()))
                .collect::<std::io::Result<_>>()?;
            let content_id = publish::create(&store, acc, &files, brief)?;
            let c = publish::get(&store, &content_id)?;
            let cmd = agent_cmd.context("post new needs --agent to write the caption")?;
            let mut parts = cmd.split_whitespace().map(String::from);
            let agent = Sidecar::spawn(
                parts.next().context("empty --agent")?.into(),
                parts.collect(),
                vec![],
            )
            .await?;
            let ctx = loop_core::memory::reply_context(&store, acc, brief)?;
            let images: Vec<String> = files
                .iter()
                .filter(|f| !f.to_lowercase().ends_with(".mp4"))
                .take(4)
                .filter_map(|f| std::fs::read(f).ok())
                .filter_map(|bytes| loop_core::agent::model_image_any(&bytes).ok())
                .map(|jpg| {
                    use base64::Engine;
                    base64::engine::general_purpose::STANDARD.encode(jpg)
                })
                .collect();
            let req = serde_json::json!({
                "persona": ctx.persona, "account": { "handle": ctx.handle, "goal": ctx.goal },
                "rules": ctx.rules, "memories": ctx.memories, "references": ctx.references,
                "examples": ctx.examples.iter().filter(|e| e.comment.starts_with("（文案）")).map(|e| serde_json::json!({ "draft": e.draft, "final": e.final_text })).collect::<Vec<_>>(),
                "brief": brief, "images": images, "kind": c.kind,
            });
            let res = agent.call("caption", req).await?;
            let title = res["title"].as_str().unwrap_or_default();
            let body = res["body"].as_str().unwrap_or_default();
            let draft = publish::propose_caption(&store, &content_id, title, body)?;
            let flags: Vec<String> = res["flags"]
                .as_array()
                .map(|a| {
                    a.iter()
                        .filter_map(|x| x.as_str().map(String::from))
                        .collect()
                })
                .unwrap_or_default();
            println!(
                "content {content_id}, caption draft {draft}  (¥{:.4}, {})",
                res["costCny"].as_f64().unwrap_or(0.0),
                res["model"].as_str().unwrap_or("?")
            );
            println!("标题：{title}\n正文：\n{body}");
            if !flags.is_empty() {
                println!("⚠ 需要你注意：{}", flags.join("；"));
            }
            println!("\n确认：loopd post ok {draft} [--title ..] [--body ..] [--at HH:MM]");
        }
        Some("ok") => {
            let draft = positional.first().context("missing <draft_id>")?;
            let at = match flag("--at") {
                Some(t) => Some(today_at(&t)?),
                None => None,
            };
            let s = publish::confirm(
                &store,
                draft,
                flag("--title").as_deref(),
                flag("--body").as_deref(),
                at,
            )?;
            let c = publish::get(&store, &s.content_id)?;
            // Push the media to the phone now so the publish run finds it in the album.
            let serial: String = store.phone_serial_of(&c.account_id)?;
            let dev = Device::new(serial, mirrors.clone());
            let files: Vec<PathBuf> = c.media.iter().map(PathBuf::from).collect();
            let paths = dev
                .push_media(&format!("/sdcard/Pictures/LoopPost-{}", c.id), &files)
                .await?;
            publish::set_device_media(&store, &s.content_id, &paths)?;
            println!(
                "scheduled {} at {} (slipped {} min), run {}",
                s.content_id,
                hhmm(s.planned_at),
                s.slipped_ms / 60_000,
                s.run_id
            );
            if let Some(n) = s.notice {
                println!("顺延超过 30 分钟，已生成需要你：{n}");
            }
            println!("media on phone: {paths:?}\n`loopd serve` will post it at that time.");
            mirrors.stop_all();
        }
        Some("list") => {
            for c in publish::list(&store, None)? {
                println!(
                    "{}  @{}  {:<9}  {}  「{}」 {} 张",
                    c.id,
                    c.account_id,
                    c.status,
                    c.planned_at.map(hhmm).unwrap_or_else(|| "-".into()),
                    c.title,
                    c.media.len()
                );
            }
        }
        Some("cancel") => {
            publish::cancel(&store, positional.first().context("missing <content_id>")?)?;
            println!("cancelled");
        }
        _ => anyhow::bail!("usage: loopd post new|ok|list|cancel ..."),
    }
    Ok(())
}

fn hhmm(t: i64) -> String {
    let s = (t / 1000 + 8 * 3600).rem_euclid(86_400);
    format!("{:02}:{:02}", s / 3600, s / 60 % 60)
}

/// Today (Asia/Shanghai) at HH:MM, or tomorrow if that has passed.
fn today_at(t: &str) -> Result<i64> {
    let m = loop_core::schedule::parse_hhmm(t)? as i64;
    let now = loop_core::runlog::now_ms();
    let off = 8 * 3_600_000;
    let day = (now + off).div_euclid(86_400_000) * 86_400_000 - off;
    let at = day + m * 60_000;
    Ok(if at <= now { at + 86_400_000 } else { at })
}
