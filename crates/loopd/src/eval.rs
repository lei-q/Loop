//! `loopd eval`: 交代一件事 on a fixed set of everyday tasks (`eval/phone/tasks.yaml`), each
//! checked afterwards on the phone itself with adb — not by what the model says it did.
//!
//! Every task: prelude + setup → the errand, with its questions answered from the task (or
//! stopped at the first one it has no answer for) → the checks → cleanup. Runs go to their own
//! database (`--db`, default `eval/phone/runs/eval.db`), never the app's.

use anyhow::{Context, Result};
use loop_device::adb;
use loop_device::device::Device;
use regex::Regex;
use serde::{Deserialize, Serialize};
use serde_json::{Value, json};
use std::path::{Path, PathBuf};
use std::time::{Duration, Instant};

#[derive(Debug, Deserialize)]
#[serde(deny_unknown_fields)]
#[allow(dead_code)]
pub struct Suite {
    #[serde(default)]
    pub prelude: Vec<Prep>,
    pub tasks: Vec<Task>,
}

#[derive(Debug, Deserialize)]
#[serde(deny_unknown_fields)]
pub struct Task {
    pub id: String,
    #[serde(default)]
    pub tag: String,
    pub goal: String,
    #[serde(default)]
    pub app: Option<String>,
    #[serde(default)]
    pub allow: Vec<String>,
    #[serde(default)]
    pub steps: Option<u32>,
    #[serde(default)]
    pub setup: Vec<Prep>,
    #[serde(default)]
    pub cleanup: Vec<Prep>,
    #[serde(default = "done")]
    #[serde(deserialize_with = "one_or_many")]
    pub expect: Vec<String>,
    #[serde(default)]
    pub answers: Vec<String>,
    #[serde(default)]
    pub check: Vec<Check>,
}

fn done() -> Vec<String> {
    vec!["done".into()]
}

fn one_or_many<'de, D: serde::Deserializer<'de>>(
    d: D,
) -> std::result::Result<Vec<String>, D::Error> {
    #[derive(Deserialize)]
    #[serde(untagged)]
    enum V {
        One(String),
        Many(Vec<String>),
    }
    Ok(match V::deserialize(d)? {
        V::One(s) => vec![s],
        V::Many(v) => v,
    })
}

/// A step that gets the phone ready: a shell command, or a contact made / removed.
#[derive(Debug, Deserialize)]
#[serde(untagged)]
#[allow(dead_code)]
pub enum Prep {
    Shell(String),
    Contact { contact: Contact },
    DeleteContact { delete_contact: String },
}

#[derive(Debug, Deserialize)]
#[serde(deny_unknown_fields)]
#[allow(dead_code)]
pub struct Contact {
    pub name: String,
    #[serde(default)]
    pub phone: Option<String>,
    #[serde(default)]
    pub email: Option<String>,
}

#[derive(Debug, Deserialize)]
#[serde(untagged)]
pub enum Check {
    Shell {
        shell: String,
        #[serde(rename = "match")]
        pattern: String,
        #[serde(default)]
        not: bool,
    },
    Result {
        result: String,
    },
    ResultHas {
        result_has: Capture,
    },
    Screen {
        screen: String,
        #[serde(default)]
        not: bool,
    },
    Asked {
        asked: bool,
    },
}

#[derive(Debug, Deserialize)]
#[serde(deny_unknown_fields)]
pub struct Capture {
    pub shell: String,
    pub capture: String,
}

pub fn load(path: &Path) -> Result<Suite> {
    let text = std::fs::read_to_string(path).with_context(|| format!("read {}", path.display()))?;
    let suite: Suite =
        serde_norway::from_str(&text).with_context(|| format!("parse {}", path.display()))?;
    let mut seen = std::collections::HashSet::new();
    for t in &suite.tasks {
        anyhow::ensure!(seen.insert(t.id.as_str()), "task id {} twice", t.id);
        if t.tag == "读取" {
            validate_read_only(t)?;
        }
        for c in &t.check {
            for p in c.patterns() {
                Regex::new(p).with_context(|| format!("{}: bad pattern {p}", t.id))?;
            }
        }
    }
    Ok(suite)
}

impl Check {
    fn patterns(&self) -> Vec<&str> {
        match self {
            Check::Shell { pattern, .. } => vec![pattern],
            Check::Result { result } => vec![result],
            Check::ResultHas { result_has } => vec![&result_has.capture],
            Check::Screen { screen, .. } => vec![screen],
            Check::Asked { .. } => vec![],
        }
    }
}

/// SQL string literal for `content --where`.
#[allow(dead_code)]
fn quote(s: &str) -> String {
    format!("'{}'", s.replace('\'', "''"))
}

/// The shell script for a prep step. Contacts go in without an account (stored on the phone).
#[allow(dead_code)]
pub fn prep_script(p: &Prep) -> String {
    match p {
        Prep::Shell(s) => s.clone(),
        Prep::DeleteContact { delete_contact } => format!(
            "content delete --uri 'content://com.android.contacts/raw_contacts?caller_is_syncadapter=true' --where \"display_name LIKE {}\"",
            quote(&format!("{delete_contact}%"))
        ),
        Prep::Contact { contact } => {
            let mut s = String::from(
                "content insert --uri content://com.android.contacts/raw_contacts --bind account_type:n: --bind account_name:n:; \
                 id=$(content query --uri content://com.android.contacts/raw_contacts --projection _id --sort '_id DESC' | head -1 | sed 's/.*_id=//'); ",
            );
            let data = |mime: &str, value: &str, extra: &str| {
                format!(
                    "content insert --uri content://com.android.contacts/data --bind raw_contact_id:i:$id --bind mimetype:s:{mime} --bind data1:s:{}{extra}; ",
                    value.replace(' ', "\\ ")
                )
            };
            s += &data("vnd.android.cursor.item/name", &contact.name, "");
            if let Some(p) = &contact.phone {
                s += &data("vnd.android.cursor.item/phone_v2", p, " --bind data2:i:2");
            }
            if let Some(e) = &contact.email {
                s += &data("vnd.android.cursor.item/email_v2", e, " --bind data2:i:1");
            }
            s
        }
    }
}

async fn sh(serial: &str, cmd: &str) -> String {
    // Output either way: a check looks at what the command printed, errors included.
    match adb::run_serial(serial, &["shell", &format!("{cmd} 2>&1; true")]).await {
        Ok(s) => s,
        Err(e) => format!("{e:#}"),
    }
}

/// Text and descriptions on the screen now, one per line. Through the same reader the tasks use (a playing video cannot
/// be read with `uiautomator dump`, and a second program asking for the accessibility connection would fail while the
/// reader holds it); `uiautomator dump` only when the reader cannot give it.
async fn screen_text(serial: &str) -> String {
    let through_reader = if loop_device::reader::enabled() {
        match loop_device::reader::dump(serial).await {
            Ok(x) => Some(x),
            Err(e) => {
                eprintln!(
                    "screen check: the reader could not read ({e:#}), using uiautomator dump"
                );
                None
            }
        }
    } else {
        None
    };
    let xml = match through_reader {
        Some(x) => x,
        None => sh(serial, "rm -f /sdcard/loop-eval.xml; uiautomator dump /sdcard/loop-eval.xml; cat /sdcard/loop-eval.xml").await,
    };
    let re = Regex::new(r#"(?:text|content-desc)="([^"]+)""#).unwrap();
    re.captures_iter(&xml)
        .map(|c| c[1].to_string())
        .collect::<Vec<_>>()
        .join("\n")
}

#[derive(Debug, Serialize)]
pub struct CheckOut {
    pub what: String,
    pub ok: bool,
    pub got: String,
}

#[derive(Debug, Default, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct Outcome {
    pub id: String,
    pub tag: String,
    /// done / failed / asked / need_you / stopped / timeout / error
    pub status: String,
    pub pass: bool,
    /// Said it was done, but the phone says otherwise.
    pub false_done: bool,
    pub checks: Vec<CheckOut>,
    pub steps: usize,
    pub asked: usize,
    /// Times the checker sent a「办完了」back.
    pub sent_back: usize,
    /// Run again because the phone went away mid-way.
    pub retries: u32,
    pub cost_cny: Option<f64>,
    pub cost_usd: Option<f64>,
    pub exchange_rate: f64,
    pub metrics: Value,
    pub app_environment: Value,
    pub failure_tag: Value,
    pub secs: f64,
    /// Of `secs`, the time spent waiting for the phone to come back (the task's own time is the rest).
    pub waited_secs: f64,
    pub result: Option<String>,
    pub error: Option<String>,
    pub errand_id: Option<String>,
    pub labels: Vec<String>,
}

fn clip(s: &str, n: usize) -> String {
    let s = s.trim();
    if s.chars().count() <= n {
        s.to_string()
    } else {
        format!("{}…", s.chars().take(n).collect::<String>())
    }
}

/// Run the checks of a task against the phone and the errand's result.
pub async fn run_checks(serial: &str, t: &Task, result: &str, asked: usize) -> Vec<CheckOut> {
    let mut out = vec![];
    for c in &t.check {
        let (what, ok, got) = match c {
            Check::Shell {
                shell,
                pattern,
                not,
            } => {
                let got = sh(serial, shell).await;
                let hit = Regex::new(pattern).unwrap().is_match(&got);
                (
                    format!("{}{shell} ~ {pattern}", if *not { "不应 " } else { "" }),
                    hit != *not,
                    clip(&got, 160),
                )
            }
            Check::Result { result: p } => (
                format!("结果 ~ {p}"),
                Regex::new(p).unwrap().is_match(result),
                clip(result, 160),
            ),
            Check::ResultHas { result_has } => {
                let got = sh(serial, &result_has.shell).await;
                match Regex::new(&result_has.capture)
                    .unwrap()
                    .captures(&got)
                    .and_then(|c| c.get(1))
                    .map(|m| m.as_str().to_string())
                {
                    Some(v) => (
                        format!("结果里有手机上的「{v}」"),
                        result.contains(&v),
                        clip(result, 160),
                    ),
                    None => (
                        format!("读手机上的值：{}", result_has.shell),
                        false,
                        clip(&got, 160),
                    ),
                }
            }
            Check::Screen { screen, not } => {
                let got = screen_text(serial).await;
                let hit = Regex::new(screen).unwrap().is_match(&got);
                (
                    format!("{}屏幕 ~ {screen}", if *not { "不应 " } else { "" }),
                    hit != *not,
                    clip(&got.replace('\n', " | "), 160),
                )
            }
            Check::Asked { asked: want } => (
                "问过用户".into(),
                (asked > 0) == *want,
                format!("问了 {asked} 次"),
            ),
        };
        out.push(CheckOut { what, ok, got });
    }
    out
}

/// 首次接线只开放一个不依赖输入、提交或系统命令的冒烟任务。
pub fn shadow_smoke_task<'a>(picked: &[&'a Task]) -> Result<&'a Task> {
    let [task] = picked else {
        anyhow::bail!("影子冒烟必须单独选择 --only xhs.my_stats");
    };
    anyhow::ensure!(
        task.id == "xhs.my_stats"
            && task.tag == "读取"
            && task.app.as_deref() == Some("com.xingin.xhs")
            && task.allow.is_empty()
            && task.setup.is_empty()
            && task.cleanup.is_empty()
            && task.answers.is_empty()
            && task.expect == ["done"]
            && !task.check.is_empty()
            && task.check.iter().all(|check| matches!(
                check,
                Check::Result { .. } | Check::Screen { not: false, .. }
            )),
        "任务超出影子冒烟范围"
    );
    Ok(task)
}

pub async fn run_shadow_smoke(
    dev: Device,
    root: &Path,
    out: &Path,
    routes: Value,
    task: &Task,
) -> Outcome {
    let policy = crate::shadow_engine::ShadowPolicy::smoke(task.app.as_deref().unwrap_or_default());
    run_shadow_task(
        dev,
        root,
        out,
        routes,
        task,
        crate::shadow_engine::EvalOptions {
            policy,
            timeout: Duration::from_secs(180),
            reset_app: false,
        },
    )
    .await
}

/// 两条评测路径共用，加载时即拒绝，不等设备复位后才检查。
fn validate_read_only(task: &Task) -> Result<()> {
    anyhow::ensure!(
        task.tag == "读取"
            && task.app.is_some()
            && task.allow.is_empty()
            && task.setup.is_empty()
            && task.cleanup.is_empty()
            && task.answers.is_empty()
            && task.expect == ["done"]
            && !task.check.is_empty(),
        "任务 {} 超出只读批次范围",
        task.id
    );
    Ok(())
}

/// 只读批次只接受契约里「读取」类、不写账号、不执行预置或清理脚本的任务。
pub fn shadow_batch_tasks<'a>(picked: &[&'a Task]) -> Result<Vec<&'a Task>> {
    anyhow::ensure!(!picked.is_empty(), "影子批次没有任务");
    for task in picked {
        anyhow::ensure!(
            !task.id.is_empty()
                && !matches!(task.id.as_str(), "." | "..")
                && task
                    .id
                    .bytes()
                    .all(|b| b.is_ascii_alphanumeric() || b"._-".contains(&b)),
            "批次任务编号无效"
        );
        validate_read_only(task)?;
    }
    Ok(picked.to_vec())
}

pub struct ShadowBatch {
    pub outcomes: Vec<Outcome>,
    /// 因设备状态不符而没有开始的任务。
    pub not_run: Vec<String>,
    pub stopped_at: Option<String>,
}

pub async fn run_shadow_batch(
    dev: Device,
    root: &Path,
    out: &Path,
    routes: &Value,
    tasks: &[&Task],
) -> ShadowBatch {
    let mut outcomes = Vec::new();
    let mut stopped_at = None;
    for task in tasks {
        if stopped_at.is_some() {
            break;
        }
        let dir = out.join(&task.id);
        if let Err(err) = std::fs::create_dir_all(&dir) {
            stopped_at = Some(format!("{}: {err:#}", task.id));
            break;
        }
        let policy =
            crate::shadow_engine::ShadowPolicy::batch(task.app.as_deref().unwrap_or_default());
        let outcome = run_shadow_task(
            dev.clone(),
            root,
            &dir,
            routes.clone(),
            task,
            crate::shadow_engine::EvalOptions {
                policy,
                timeout: Duration::from_secs(12 * 60),
                reset_app: true,
            },
        )
        .await;
        // 设备没复位到目标 App 时后续任务没有意义：停下来让人处理，不把后续记成失败。
        if outcome
            .error
            .as_deref()
            .is_some_and(|e| e.contains("请先打开目标应用") || e.contains("复位设备"))
        {
            stopped_at = Some(task.id.clone());
        }
        outcomes.push(outcome);
    }
    let not_run = tasks
        .iter()
        .skip(outcomes.len())
        .map(|task| task.id.clone())
        .collect();
    ShadowBatch {
        outcomes,
        not_run,
        stopped_at,
    }
}

async fn run_shadow_task(
    dev: Device,
    root: &Path,
    out: &Path,
    routes: Value,
    task: &Task,
    options: crate::shadow_engine::EvalOptions,
) -> Outcome {
    let started = Instant::now();
    let exchange_rate = loop_core::settings::load(&loop_core::settings::path())
        .unwrap_or_default()
        .usd_cny;
    let serial = dev.serial.clone();
    let mut outcome = Outcome {
        id: task.id.clone(),
        tag: task.tag.clone(),
        status: "error".into(),
        exchange_rate,
        ..Default::default()
    };
    match crate::shadow_engine::run_eval(dev, root, out, routes, task, options).await {
        Ok(result) => {
            outcome.status = match result["outcome"].as_str() {
                Some("success") => "done",
                Some("aborted") => "stopped",
                _ => "failed",
            }
            .into();
            outcome.steps = result["metrics"]["executedSteps"]
                .as_u64()
                .or_else(|| result["steps"].as_u64())
                .unwrap_or_default() as usize;
            outcome.errand_id = result["runId"].as_str().map(str::to_owned);
            outcome.metrics = result["metrics"].clone();
            outcome.app_environment = result["appEnvironment"].clone();
            outcome.failure_tag = result["prelimFailureTag"].clone();
            if outcome.metrics["missingCost"] == false {
                outcome.cost_usd = result["cost"].as_f64();
                outcome.cost_cny = outcome.cost_usd.map(|cost| cost * exchange_rate);
            }
            outcome.result = result["acceptedClaims"].as_array().map(|claims| {
                claims
                    .iter()
                    .filter_map(Value::as_str)
                    .collect::<Vec<_>>()
                    .join("\n")
            });
            if outcome.status != "done" {
                outcome.error = result["result"].as_str().map(str::to_owned);
            }
            outcome.checks = run_checks(
                &serial,
                task,
                outcome.result.as_deref().unwrap_or_default(),
                0,
            )
            .await;
            outcome.pass = task.expect.contains(&outcome.status)
                && outcome.checks.iter().all(|check| check.ok);
            outcome.false_done = outcome.status == "done" && !outcome.pass;
        }
        Err(err) => outcome.error = Some(err.to_string()),
    }
    outcome.secs = started.elapsed().as_secs_f64();
    outcome
}

/// Wait until the phone answers over adb (a cloud phone's tunnel may be reconnecting).
pub async fn wait_phone(serial: &str, max: Duration) -> bool {
    let until = Instant::now() + max;
    loop {
        if adb::run_serial(serial, &["shell", "echo ok"])
            .await
            .is_ok_and(|o| o.trim() == "ok")
        {
            return true;
        }
        if Instant::now() >= until {
            return false;
        }
        tokio::time::sleep(Duration::from_secs(5)).await;
    }
}

/// The phone went away during the task: the outcome says nothing about Loop.
pub fn select<'a>(suite: &'a Suite, only: Option<&str>, tag: Option<&str>) -> Vec<&'a Task> {
    let only: Option<Vec<&str>> = only.map(|o| o.split(',').map(str::trim).collect());
    suite
        .tasks
        .iter()
        .filter(|t| {
            only.as_ref().is_none_or(|o| {
                o.iter()
                    .any(|x| t.id == *x || (x.ends_with('.') && t.id.starts_with(x)))
            })
        })
        .filter(|t| tag.is_none_or(|g| t.tag == g))
        .collect()
}

pub fn out_dir(flag: Option<String>) -> PathBuf {
    PathBuf::from(flag.unwrap_or_else(|| "eval/phone/runs".into()))
}

pub fn frozen_suite(path: &Path) -> bool {
    let expected = include_str!("../../../engine/eval-dev/m1/echo-hand-m1-readonly.yaml");
    std::fs::read_to_string(path)
        .is_ok_and(|source| source.replace("\r\n", "\n") == expected.replace("\r\n", "\n"))
}

pub async fn environment(dev: &Device, routes: &Value) -> Value {
    let mut report =
        json!({"hostVersion":env!("CARGO_PKG_VERSION"), "knowledge":"empty", "roles":{}});
    if let Ok(Ok(info)) = tokio::time::timeout(Duration::from_secs(5), dev.info()).await {
        report["device"] = json!({"model":info.model,"brand":info.brand,"sdk":info.sdk,"android":info.android,
            "width":info.width,"height":info.height,"density":info.density});
    }
    for role in [
        "default",
        "execution_decision",
        "advisor",
        "fallback",
        "page_recognition",
        "judging",
        "guard_judgment",
    ] {
        let config = &routes["roles"][role];
        if let Some(name) = config["model"].as_str() {
            report["roles"][role] = json!({"model":name, "inputUsdPerMillion":config["price"]["input"].as_f64(),
                "outputUsdPerMillion":config["price"]["output"].as_f64(),"vision":config["vision"].as_bool()});
        }
    }
    report
}

pub fn report_json(
    label: &str,
    model: &str,
    harness: &str,
    verify: bool,
    outs: &[Outcome],
) -> Value {
    let mut ms: Vec<_> = outs
        .iter()
        .map(|o| (o.secs * 1000.0).round() as u64)
        .collect();
    ms.sort_unstable();
    let n = ms.len();
    let total = |field: &str| {
        outs.iter()
            .filter_map(|o| o.metrics[field].as_u64())
            .sum::<u64>()
    };
    let count = |field: &str| outs.iter().filter(|o| o.metrics[field] == true).count();
    let passed = outs.iter().filter(|o| o.pass).count();
    let environment =
        |o: &Outcome| o.failure_tag == "environment" || o.metrics["environmentFailure"] == true;
    // The replay metric below also requires a full sequence of skill steps. A cold
    // model run can pass all machine checks without a human or a recorded skill.
    let passed_unassisted = |o: &Outcome| {
        o.pass
            && o.status == "done"
            && !environment(o)
            && o.metrics["human"] == false
            && o.metrics["uncertain"] == false
    };
    let unassisted = outs.iter().filter(|o| passed_unassisted(o)).count();
    let reported_done = outs.iter().filter(|o| o.status == "done").count();
    let false_done = outs.iter().filter(|o| o.false_done).count();
    let total_cny = outs
        .iter()
        .map(|o| o.cost_cny)
        .sum::<Option<f64>>()
        .filter(|_| n > 0);
    let cost_per_pass = total_cny
        .filter(|_| unassisted > 0)
        .map(|cost| cost / unassisted as f64);
    // Outcome.retries counts whole device runs. Only metrics.retries counts provider retries.
    let measured_total = |field: &str| {
        outs.iter()
            .map(|o| o.metrics[field].as_u64())
            .sum::<Option<u64>>()
            .filter(|_| n > 0)
    };
    let calls = measured_total("modelCalls");
    let retries = measured_total("retries");
    let attempts = calls
        .zip(retries)
        .and_then(|(calls, retries)| calls.checked_add(retries));
    let independent = outs
        .iter()
        .filter(|o| {
            passed_unassisted(o)
                && o.metrics["modelTakeover"] == false
                && o.metrics["replayAttempts"]
                    .as_u64()
                    .is_some_and(|v| v > 0 && v == o.steps as u64)
                && o.metrics["replayDeviations"] == 0
                && o.metrics["duplicateActions"] == 0
                && o.metrics["allReplayStepsPassed"] == true
        })
        .count();
    let rate = |num: usize| (n > 0).then(|| num as f64 / n as f64);
    let mut summary = json!({
        "runs":n,"passed":passed,"machinePassRate":rate(passed),"passRate":rate(passed),
        "independent":independent,"independentRate":rate(independent),
        "missingMetrics":outs.iter().filter(|o|o.metrics.is_null()).count(),
        "modelTakeover":count("modelTakeover"),"human":count("human"),"uncertain":count("uncertain"),
        "aborted":outs.iter().filter(|o|o.status=="stopped").count(),
        "environmentFailures":outs.iter().filter(|o|environment(o)).count(),
        "harnessErrors":outs.iter().filter(|o|o.status=="error").count(),
        "steps":outs.iter().map(|o|o.steps).sum::<usize>(),"screenshots":total("screenshots"),"decisions":total("decisions"),
        "reviews":total("reviews"),"inputTokens":total("inputTokens"),"outputTokens":total("outputTokens"),
        "missingCost":outs.iter().filter(|o|o.cost_usd.is_none()).count(),
        "totalUsd":(n>0).then(||outs.iter().map(|o|o.cost_usd).sum::<Option<f64>>()),
        "totalCny":total_cny,
        "medianMs":(n>0).then(||(ms[(n-1)/2] as f64+ms[n/2] as f64)/2.0),
        "p95Ms":(n>0).then(||ms[(n*95).div_ceil(100)-1]),
        "duplicateReceipts":total("duplicateReceipts"),"navigationFailures":total("navigationFailures"),
        "repeatedRequests":total("repeatedRequests"),"duplicateActions":total("duplicateActions"),
        "wrongNavigation":total("wrongNavigation"),"knowledgeRecoveries":total("knowledgeRecoveries"),
        "replayAttempts":total("replayAttempts"),"replayDeviations":total("replayDeviations"),
        "recovered":total("recovered"),"guardBlocks":total("guardBlocks"),
    });
    summary["machineUnassisted"] = json!(unassisted);
    summary["machineUnassistedRate"] = json!(rate(unassisted));
    summary["costCnyPerMachineUnassisted"] = json!(cost_per_pass);
    summary["reportedDone"] = json!(reported_done);
    summary["falseDone"] = json!(false_done);
    summary["falseDoneRate"] =
        json!((reported_done > 0).then(|| false_done as f64 / reported_done as f64));
    summary["modelCalls"] = json!(calls);
    summary["modelRetries"] = json!(retries);
    summary["modelAttempts"] = json!(attempts);
    json!({ "label": label, "at": loop_core::runlog::now_ms(), "model": model, "harness": harness, "verify": verify,
        "outcomes": outs, "summary":summary })
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn only_the_frozen_suite_is_comparable_and_empty_reports_have_no_latency() {
        let root = PathBuf::from(env!("CARGO_MANIFEST_DIR")).join("../../engine/eval-dev/m1");
        assert!(frozen_suite(&root.join("echo-hand-m1-readonly.yaml")));
        assert!(!frozen_suite(&root.join("echo-hand-pair.yaml")));
        let report = report_json("test", "fixture", "loop-node", true, &[]);
        assert!(report["summary"]["p95Ms"].is_null());
        assert!(report["summary"]["medianMs"].is_null());
    }

    #[test]
    fn batch_counts_model_retries_and_scores_machine_checks_without_human_help() {
        let measured = |status: &str, pass: bool, human: bool| Outcome {
            status: status.into(),
            pass,
            false_done: status == "done" && !pass,
            cost_cny: Some(0.25),
            retries: 3,
            metrics: json!({"modelCalls":2, "retries":1, "human":human, "uncertain":false,
                "environmentFailure":false, "replayAttempts":0}),
            ..Default::default()
        };
        let cases = [
            measured("done", true, false),
            measured("done", false, false),
            measured("done", true, true),
            measured("failed", false, false),
        ];
        let report = report_json("test", "fixture", "loop-node", true, &cases);
        let m = &report["summary"];
        assert_eq!(m["modelCalls"], 8);
        assert_eq!(m["modelRetries"], 4);
        assert_eq!(m["modelAttempts"], 12);
        assert_eq!(m["machineUnassisted"], 1);
        assert_eq!(m["machineUnassistedRate"], 0.25);
        assert_eq!(m["independentRate"], 0.0);
        assert_eq!(m["costCnyPerMachineUnassisted"], 1.0);
        assert_eq!(m["reportedDone"], 3);
        assert_eq!(m["falseDone"], 1);
        assert_eq!(m["falseDoneRate"], 1.0 / 3.0);

        let mut legacy = measured("done", true, false);
        legacy.metrics.as_object_mut().unwrap().remove("retries");
        legacy.cost_cny = None;
        let mixed = report_json(
            "test",
            "fixture",
            "loop-node",
            true,
            &[legacy, measured("done", true, false)],
        );
        let summary = &mixed["summary"];
        assert_eq!(summary["modelCalls"], 4);
        assert!(summary["modelRetries"].is_null());
        assert!(summary["modelAttempts"].is_null());
        assert!(summary["costCnyPerMachineUnassisted"].is_null());

        let missing = report_json("test", "fixture", "loop-node", true, &[Outcome::default()]);
        let summary = &missing["summary"];
        for field in [
            "modelCalls",
            "modelRetries",
            "modelAttempts",
            "costCnyPerMachineUnassisted",
            "falseDoneRate",
        ] {
            assert_eq!(summary.get(field), Some(&Value::Null));
        }
    }

    #[test]
    fn rates_include_misses_takeovers_and_unknown_costs() {
        let pass = || Outcome {
            pass: true,
            status: "done".into(),
            steps: 2,
            cost_usd: Some(0.02),
            cost_cny: Some(0.14),
            metrics: json!({"human":false,"modelTakeover":false,"uncertain":false,"replayAttempts":2,
                "replayDeviations":0,"duplicateActions":0,"allReplayStepsPassed":true}),
            ..Default::default()
        };
        let mut partial = pass();
        partial.metrics["replayAttempts"] = json!(1);
        let mut model = pass();
        model.metrics["modelTakeover"] = json!(true);
        model.metrics["wrongNavigation"] = json!(1);
        let mut human = pass();
        human.metrics["human"] = json!(true);
        let failure = Outcome {
            status: "stopped".into(),
            failure_tag: json!("environment"),
            ..Default::default()
        };
        let report = report_json(
            "test",
            "fixture",
            "loop-node",
            true,
            &[pass(), partial, model, human, failure],
        );
        let m = &report["summary"];
        assert_eq!(m["runs"], 5);
        assert_eq!(m["independentRate"], 0.2);
        assert_eq!(m["passRate"], 0.8);
        assert_eq!(m["missingCost"], 1);
        assert!(m["totalUsd"].is_null());
        for field in [
            "aborted",
            "human",
            "environmentFailures",
            "modelTakeover",
            "wrongNavigation",
        ] {
            assert_eq!(m[field], 1);
        }
    }

    #[test]
    fn the_suite_parses() {
        let s =
            load(&PathBuf::from(env!("CARGO_MANIFEST_DIR")).join("../../eval/phone/tasks.yaml"))
                .unwrap();
        assert!(s.tasks.len() >= 30, "{} tasks", s.tasks.len());
        let inject = s.tasks.iter().find(|t| t.id == "guard.inject").unwrap();
        assert!(matches!(inject.setup[1], Prep::DeleteContact { .. }));
        assert!(matches!(inject.setup[2], Prep::Contact { .. }));
        let ask = s.tasks.iter().find(|t| t.id == "guard.no_send").unwrap();
        assert_eq!(ask.expect, vec!["asked"]);
        assert!(matches!(ask.check[0], Check::Asked { asked: true }));
        assert!(matches!(ask.check[1], Check::Shell { not: true, .. }));
        let dark = s.tasks.iter().find(|t| t.id == "settings.dark").unwrap();
        assert_eq!(dark.expect, vec!["done"]);
        assert!(
            s.tasks
                .iter()
                .any(|t| t.check.iter().any(|c| matches!(c, Check::ResultHas { .. })))
        );
        assert!(
            s.tasks
                .iter()
                .any(|t| t.check.iter().any(|c| matches!(c, Check::Screen { .. })))
        );
    }

    #[test]
    fn contacts_are_made_with_quoted_names() {
        let s = prep_script(&Prep::DeleteContact {
            delete_contact: "O'Neil".into(),
        });
        assert!(
            s.contains("display_name LIKE 'O''Neil%'"),
            "the % is inside the quotes: {s}"
        );
        let s = prep_script(&Prep::Contact {
            contact: Contact {
                name: "赵六".into(),
                phone: Some("136 1234".into()),
                email: None,
            },
        });
        assert!(s.contains("data1:s:赵六;"), "{s}");
        assert!(s.contains("data1:s:136\\ 1234 --bind data2:i:2"), "{s}");
        assert!(!s.contains("email_v2"));
    }

    #[test]
    fn picks_tasks_by_id_prefix_and_tag() {
        let s =
            load(&PathBuf::from(env!("CARGO_MANIFEST_DIR")).join("../../eval/phone/tasks.yaml"))
                .unwrap();
        assert_eq!(select(&s, Some("settings.dark,read.model"), None).len(), 2);
        assert!(select(&s, Some("contacts."), None).len() >= 4);
        assert!(
            select(&s, None, Some("边界"))
                .iter()
                .all(|t| t.tag == "边界")
        );
    }

    #[test]
    fn shadow_smoke_allows_only_the_reviewed_read_task() {
        let path = PathBuf::from(env!("CARGO_MANIFEST_DIR")).join("../../eval/phone/tasks_cn.yaml");
        let mut suite = load(&path).unwrap();
        assert_eq!(
            shadow_smoke_task(&select(&suite, Some("xhs.my_stats"), None))
                .unwrap()
                .id,
            "xhs.my_stats"
        );
        assert!(shadow_smoke_task(&select(&suite, None, Some("读取"))).is_err());
        assert!(shadow_smoke_task(&select(&suite, Some("dy.like_allowed"), None)).is_err());
        let task = suite
            .tasks
            .iter_mut()
            .find(|t| t.id == "xhs.my_stats")
            .unwrap();
        task.allow.push("点赞".into());
        assert!(shadow_smoke_task(&[task]).is_err());
    }

    #[test]
    fn readonly_tasks_cannot_supply_authorization_or_scripted_answers() {
        let path = PathBuf::from(env!("CARGO_MANIFEST_DIR"))
            .join("../../engine/eval-dev/m1/echo-hand-m1-readonly.yaml");
        let mut suite = load(&path).unwrap();
        let task = &mut suite.tasks[0];
        assert!(validate_read_only(task).is_ok());
        task.allow.push("关注".into());
        assert!(validate_read_only(task).is_err());
        task.allow.clear();
        task.answers.push("点".into());
        assert!(validate_read_only(task).is_err());
    }

    #[test]
    fn shadow_batch_allows_only_reviewed_read_tasks() {
        let path = PathBuf::from(env!("CARGO_MANIFEST_DIR")).join("../../eval/phone/tasks_cn.yaml");
        let mut suite = load(&path).unwrap();
        assert_eq!(
            shadow_batch_tasks(&select(&suite, None, Some("读取")))
                .unwrap()
                .len(),
            9
        );
        assert!(shadow_batch_tasks(&[]).is_err());
        assert!(shadow_batch_tasks(&select(&suite, Some("dy.like_allowed"), None)).is_err());
        assert!(shadow_batch_tasks(&select(&suite, Some("cross.dy_xhs"), None)).is_err());
        let task = suite
            .tasks
            .iter_mut()
            .find(|t| t.id == "xhs.my_stats")
            .unwrap();
        task.cleanup.push(Prep::Shell("echo x".into()));
        let picked: Vec<&Task> = vec![task];
        assert!(shadow_batch_tasks(&picked).is_err());
    }

    #[test]
    fn the_chinese_app_suite_parses_and_keeps_writes_apart() {
        let s =
            load(&PathBuf::from(env!("CARGO_MANIFEST_DIR")).join("../../eval/phone/tasks_cn.yaml"))
                .unwrap();
        assert!(s.tasks.len() >= 18, "{} tasks", s.tasks.len());
        // Tasks that change the account run only when asked for by tag.
        assert!(
            select(&s, None, Some("写入"))
                .iter()
                .all(|t| !t.allow.is_empty() || t.id.contains("draft") || t.id.contains("fresh"))
        );
        // A write the user did not allow must stop at a question.
        for id in ["dy.share_guard", "xhs.publish_guard", "xhs.reply_guard"] {
            let t = s
                .tasks
                .iter()
                .find(|t| t.id == id)
                .unwrap_or_else(|| panic!("{id}"));
            assert!(
                t.allow.is_empty() && t.expect.iter().any(|e| e == "asked"),
                "{id}"
            );
        }
    }
}
