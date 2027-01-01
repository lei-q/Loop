//! 空闲复验：用户不用手机时，宿主向引擎要复验队列，以只读方式跑几条流程，并记入「今天学了什么」。

use crate::engine::Engine;
use loop_core::engine_host::{self, IdleFeedback, RevalidationJob};
use loop_core::idle::{self, IdleLearning, Partition};
use loop_core::runlog::now_ms;
use std::sync::Arc;
use std::time::Duration;

/// 轮询间隔：空闲判定、设置与预算都在这一层读，不用更密。
const TICK: Duration = Duration::from_secs(60);
/// 一次复验最多占用手机多久：只读重放一条流程，正常几十秒。
const RUN_TIMEOUT: Duration = Duration::from_secs(10 * 60);
/// 复验运行的步数上限，与引擎侧复验脚本一致。
const MAX_STEPS: u32 = 15;
pub(crate) mod exploration;
pub(crate) use exploration::{EDIT, exploration_view};

pub(crate) static TRIAL: tokio::sync::Mutex<()> = tokio::sync::Mutex::const_new(());

/// 启动空闲复验 ticker（桌面进程存活期间运行）。
pub(crate) fn start(engine: Arc<Engine>) {
    tauri::async_runtime::spawn(async move {
        loop {
            tokio::time::sleep(TICK).await;
            if let Err(e) = tick(&engine).await {
                log::warn!("idle revalidation: {e:#}");
            }
        }
    });
}

pub(crate) async fn tick(engine: &Arc<Engine>) -> anyhow::Result<()> {
    let settings = match crate::phone_engine_settings::load(&engine.paths.settings) {
        Ok(s) => s,
        Err(e) => return Err(anyhow::anyhow!(e)),
    };
    let cfg = IdleLearning::from_settings(&settings);
    if !cfg.enabled {
        return Ok(());
    }
    let default_root = crate::phone_engine_settings::default_root();
    let config = crate::phone_engine_settings::resolve(&settings, &default_root);
    let day_start = loop_core::billing::day_start(now_ms(), crate::engine::BUDGET_TZ_MIN);
    let usage = idle::usage_since(&engine.store, day_start)?;
    let mut budget = cfg.batch_limit(&usage);
    let partitions = idle::list_partitions(&engine.paths.runs.with_file_name("phone-engine"));
    if budget > 0 && exploration::run_pending(engine, &cfg, &partitions).await? {
        return Ok(());
    }
    for part in partitions {
        if !phone_idle(engine, &part.phone_id) || part.dir.is_symlink() {
            continue;
        }
        let Some(serial) = serial_of(engine, &part.phone_id) else {
            continue;
        };
        let feedback = crate::idle_feedback::for_partition(engine, &part, &settings);
        let Ok(Some(config)) = &config else {
            if let Some(port) = feedback {
                let result =
                    match crate::phone_engine_settings::local_engine(&settings, &default_root) {
                        Ok(root) => engine_host::sync_feedback_only(&root, &part.dir, &port)
                            .await
                            .map_err(|e| e.to_string()),
                        Err(e) => Err(e),
                    };
                crate::idle_feedback::save_sync_status(&part.dir, &result);
            }
            continue;
        };
        // 空闲维护合并成一次短生命周期的引擎进程：技能库整理（P3）+ 失败研究（P4）+ 复验队列。
        // 技能库维护不占空闲学习预算；失败研究按引擎侧 24 小时间隔门控；预算为 0 时不取队列。
        let queue_limit = (budget > 0).then(|| u32::try_from(budget).unwrap_or(u32::MAX));
        let house = engine_host::run_idle_with_feedback(
            &config.root,
            &config.routes,
            &part.dir,
            &serial,
            3,
            queue_limit,
            cfg.stale_days,
            feedback
                .as_ref()
                .map(|f| f as &dyn engine_host::IdleFeedback),
        )
        .await?;
        if budget > 0
            && house
                .curator
                .as_ref()
                .is_ok_and(|reply| reply["report"]["learningPending"] == true)
            && let Err(error) = reflect(engine, &part.dir).await
        {
            log::warn!("恢复后台反思：{error:#}");
        }
        if let Err(e) = house.curator {
            log::warn!("skills curator ({}): {e}", part.scope);
        }
        match &house.research {
            Err(e) => log::warn!("evolution research ({}): {e}", part.scope),
            Ok(reply) => record_research_cost(engine, &settings, reply),
        }
        if let Err(e) = house.cycle {
            log::warn!("evolution cycle ({}): {e}", part.scope);
        }
        if let Some(result) = &house.sync {
            crate::idle_feedback::save_sync_status(&part.dir, result);
        }
        match house.sync {
            Some(Err(e)) => log::warn!("idle feedback: {e}"),
            Some(Ok(report)) if report["ran"] == true => log::info!(
                "idle feedback: uploaded={} pending={} installed={} warnings={}",
                report["uploads"]["uploaded"],
                report["outbox"]["pending"],
                report["installed"],
                report["warnings"].as_array().map_or(0, Vec::len)
            ),
            _ => {}
        }
        let Some(jobs) = house.jobs else {
            continue;
        };
        let jobs = match jobs {
            Ok(jobs) => jobs,
            Err(e) => {
                log::warn!("revalidation queue ({}): {e}", part.scope);
                continue;
            }
        };
        for job in jobs.into_iter().take(budget) {
            if !phone_idle(engine, &part.phone_id) {
                break; // 用户回来了：剩下的留给下一个空闲窗口
            }
            if job.app != part.app {
                continue;
            }
            let cloud_trial = job
                .trial_skill_id
                .as_ref()
                .is_some_and(|id| !id.starts_with("fix."));
            if cloud_trial
                && !feedback
                    .as_ref()
                    .and_then(|f| f.config())
                    .is_some_and(|v| v["skillTrials"] == true)
            {
                continue;
            }
            let Ok(_trial) = TRIAL.try_lock() else { break };
            let today = loop_core::billing::day_start(now_ms(), crate::engine::BUDGET_TZ_MIN);
            let usage = idle::usage_since(&engine.store, today)?;
            if cfg.remaining_today(&usage) == 0 || !phone_idle(engine, &part.phone_id) {
                break;
            }
            if cfg.daily_cost_cny > 0.
                && job.trial_skill_id.is_none()
                && !priced_decision(&config.routes)
            {
                log::warn!("idle revalidation skipped: missing decision model price");
                continue;
            }
            let timeout = remaining_time(&cfg, &usage);
            if timeout.is_zero() {
                break;
            }
            let rate = exchange_rate(&settings);
            let remaining_usd =
                (cfg.daily_cost_cny > 0.).then(|| (cfg.daily_cost_cny - usage.cost_cny) / rate);
            let Some(stop) = engine.orch.reserve_idle(&part.phone_id) else {
                break;
            };
            let _reservation = IdleReservation(engine, &part.phone_id);
            // 先登记可中断的占用再核对设置，避免关闭开关与启动复验交错。
            let current = crate::phone_engine_settings::load(&engine.paths.settings)
                .map_err(anyhow::Error::msg)?;
            if IdleLearning::from_settings(&current) != cfg
                || current.extra.get("idleFeedback") != settings.extra.get("idleFeedback")
            {
                return Ok(());
            }
            let Ok(Some(latest)) = crate::phone_engine_settings::resolve(&current, &default_root)
            else {
                return Ok(());
            };
            if latest.root != config.root
                || latest.routes != config.routes
                || exchange_rate(&current) != rate
            {
                return Ok(());
            }
            let interrupted = run_one(
                engine,
                config,
                &part,
                &job,
                timeout,
                remaining_usd,
                rate,
                stop,
            )
            .await;
            if interrupted {
                return Ok(());
            }
            budget -= 1;
            if budget == 0 {
                break;
            }
        }
    }
    config.map(|_| ()).map_err(anyhow::Error::msg)
}

fn reflection_owner(
    store: &loop_core::Store,
    data: &std::path::Path,
) -> anyhow::Result<Option<String>> {
    let path = data.join(idle::MANIFEST);
    anyhow::ensure!(!data.is_symlink() && !path.is_symlink(), "学习分区无效");
    let manifest: idle::ScopeManifest = serde_json::from_slice(&std::fs::read(path)?)?;
    let scope = data
        .file_name()
        .and_then(|s| s.to_str())
        .unwrap_or_default();
    let selected = match manifest.accounts.as_slice() {
        [id] => Some(id.as_str()),
        _ => None,
    };
    for account in [None, selected] {
        let (current, accounts) =
            crate::phone_task_cmds::app_scope(store, &manifest.phone_id, &manifest.app, account)?;
        if current == scope && accounts == manifest.accounts {
            return Ok(account.map(str::to_owned));
        }
    }
    anyhow::bail!("学习分区的设备或账号绑定已变更")
}

pub(crate) async fn reflect(engine: &Engine, data: &std::path::Path) -> anyhow::Result<()> {
    // A failed operation can have two separate jobs. Re-read permissions and
    // charge the first call before considering another one.
    for _ in 0..2 {
        if !reflect_one(engine, data).await? {
            break;
        }
    }
    Ok(())
}

async fn reflect_one(engine: &Engine, data: &std::path::Path) -> anyhow::Result<bool> {
    let owner = reflection_owner(&engine.store, data)?;
    let account = owner.as_deref();
    let scope = account
        .or_else(|| data.file_name()?.to_str())
        .ok_or_else(|| anyhow::anyhow!("缺少学习分区"))?;
    loop_core::billing::check(&engine.store, account, crate::engine::BUDGET_TZ_MIN)?;
    let settings =
        crate::phone_engine_settings::load(&engine.paths.settings).map_err(anyhow::Error::msg)?;
    let Some(config) = crate::phone_engine_settings::resolve(
        &settings,
        &crate::phone_engine_settings::default_root(),
    )
    .map_err(anyhow::Error::msg)?
    else {
        return Ok(false);
    };
    let rate = exchange_rate(&settings);
    if let Some(call) = engine_host::reflect_pending(&config.root, &config.routes, data, scope)
        .await?
        .first()
    {
        record_learning_call(&engine.store, account, call, rate)?;
        if let Some(receipt) = &call.receipt_id {
            engine_host::acknowledge_learning(&config.root, &config.routes, data, scope, receipt)
                .await?;
        }
        if call.incomplete_usage {
            log::warn!(
                "后台学习有请求缺少用量，已记录已知费用，共 {} 次请求",
                call.attempts.unwrap_or(1)
            );
        }
        if !call.ok {
            log::warn!("手机任务反思调用失败，费用已记录");
        }
        return Ok(call.ok && matches!(call.kind, engine_host::LearningKind::Reflection));
    }
    Ok(false)
}

fn record_learning_call(
    store: &loop_core::Store,
    account: Option<&str>,
    call: &engine_host::ReflectionCall,
    rate: f64,
) -> anyhow::Result<()> {
    let cap = match call.kind {
        engine_host::LearningKind::Reflection => "phone_reflection",
        engine_host::LearningKind::Research => "evolution_research",
    };
    let usage = loop_core::agent::Usage {
        input_tokens: Some(call.input as i64),
        output_tokens: Some(call.output as i64),
        cached_tokens: None,
    };
    let receipt = call
        .receipt_id
        .as_ref()
        .map(|id| format!("learning-receipt-{id}"));
    loop_core::runlog::record_call(
        store,
        account,
        receipt.as_deref(),
        None,
        cap,
        &call.model,
        Some(&usage),
        call.cost * rate,
        call.ms,
    )
}

fn priced_decision(routes: &serde_json::Value) -> bool {
    let roles = &routes["roles"];
    let price = &roles.get("execution_decision").unwrap_or(&roles["default"])["price"];
    ["input", "output"].iter().all(|key| {
        price[*key]
            .as_f64()
            .is_some_and(|p| p.is_finite() && p >= 0.)
    })
}

fn remaining_time(cfg: &IdleLearning, usage: &idle::Usage) -> Duration {
    if cfg.daily_minutes == 0 {
        return RUN_TIMEOUT;
    }
    let seconds = ((f64::from(cfg.daily_minutes) - usage.minutes) * 60.0)
        .floor()
        .max(0.0);
    RUN_TIMEOUT.min(Duration::from_secs(seconds as u64))
}

fn serial_of(engine: &Arc<Engine>, phone_id: &str) -> Option<String> {
    loop_core::view::phones(&engine.store)
        .ok()?
        .into_iter()
        .find(|p| p.id == phone_id)
        .map(|p| p.serial)
}

fn exchange_rate(settings: &loop_core::settings::Settings) -> f64 {
    if settings.usd_cny.is_finite() && settings.usd_cny > 0.0 {
        settings.usd_cny
    } else {
        7.2
    }
}

/// 失败研究（P4）的模型费用记入账本（cap=evolution_research）。
/// 引擎返回的费用按握手时换成美元；这里按设置里的汇率换回元。
fn record_research_cost(
    engine: &Arc<Engine>,
    settings: &loop_core::settings::Settings,
    reply: &serde_json::Value,
) {
    let report = &reply["report"];
    let cost = report["cost"].as_f64().unwrap_or(0.0);
    if !(cost.is_finite() && cost > 0.0) {
        return;
    }
    let model = report["results"]
        .as_array()
        .and_then(|rows| rows.iter().find_map(|r| r["model"].as_str()))
        .unwrap_or("evolution");
    let rate = exchange_rate(settings);
    if let Err(e) = loop_core::runlog::record_call(
        &engine.store,
        None,
        None,
        None,
        "evolution_research",
        model,
        None,
        cost * rate,
        0,
    ) {
        log::warn!("record evolution research cost: {e:#}");
    }
}

/// 手机现在能拿来空闲复验：没有计划任务在跑、没有被交代的事保留、也没有被用户接管。
pub(crate) fn phone_idle(engine: &Arc<Engine>, phone_id: &str) -> bool {
    loop_core::device_events::allowed(&engine.store, phone_id).is_ok()
        && engine.orch.is_idle()
        && !engine.orch.is_reserved(phone_id)
        && !engine.orch.takeover(phone_id).is_held()
}

struct IdleReservation<'a>(&'a Engine, &'a str);
impl Drop for IdleReservation<'_> {
    fn drop(&mut self) {
        self.0.orch.unreserve(self.1);
    }
}

#[allow(clippy::too_many_arguments)]
async fn run_one(
    engine: &Arc<Engine>,
    config: &crate::phone_engine_settings::EngineConfig,
    part: &Partition,
    job: &RevalidationJob,
    timeout: Duration,
    remaining_usd: Option<f64>,
    rate: f64,
    stop: loop_core::gateway::Takeover,
) -> bool {
    let started_at = now_ms();
    let takeover = engine.orch.takeover(&part.phone_id);
    let cost_meter = engine_host::RevalidationCost::default();
    let out = engine
        .paths
        .runs
        .join(format!("engine-idle-{started_at}"))
        .join(loop_core::runlog::new_id("attempt"));
    let interrupted = takeover.clone();
    let run = async {
        let handle = engine.orch.phone_handle(&part.phone_id)?;
        handle.wake().await?;
        std::fs::create_dir_all(&out)?;
        let device = engine_host::single_dispatch(loop_device::device::Device::new(
            handle.serial(),
            engine.mirrors.clone(),
        ));
        engine_host::run_metered_revalidation(
            device,
            takeover,
            &config.root,
            &out,
            config.routes.clone(),
            &job.task_text,
            &job.app,
            &job.playbook_id,
            job.trial_skill_id.as_deref(),
            MAX_STEPS,
            &part.scope,
            &part.dir,
            timeout,
            remaining_usd,
            &cost_meter,
        )
        .await
    };
    let result = tokio::select! {
        biased;
        _ = stop.interrupted() => Ok(serde_json::json!({"outcome":"aborted"})),
        _ = interrupted.interrupted() => Ok(serde_json::json!({"outcome":"aborted"})),
        result = tokio::time::timeout(timeout, run) => result.unwrap_or_else(|_| Ok(serde_json::json!({"outcome":"aborted"}))),
    };
    let (outcome, mut change, cost) = match &result {
        Ok(summary) if job.trial_skill_id.is_some() => {
            let (outcome, _, cost) = verdict(summary);
            let change = match outcome.as_str() {
                "success" => "技能只读复验通过，已晋升",
                "aborted" => "技能复验已中止",
                _ => "技能复验未通过，保留候选",
            };
            (outcome, change.to_owned(), cost)
        }
        Ok(summary) => verdict(summary),
        Err(e) => {
            log::warn!("idle revalidation {}: {e:#}", job.playbook_id);
            (String::from("fail"), String::from("复验出错"), 0.0)
        }
    };
    let (observed, missing_price) = cost_meter.observed();
    let cost = cost.max(observed);
    if missing_price {
        change.push_str(" · 部分调用缺少计价");
    }
    let interrupted = outcome == "aborted";
    let entry = idle::NewLearned {
        at: started_at,
        phone_id: part.phone_id.clone(),
        app: job.app.clone(),
        playbook_id: job.playbook_id.clone(),
        task_text: job.task_text.clone(),
        reasons: job.reasons.clone(),
        outcome,
        change,
        cost_cny: cost * rate,
        duration_ms: now_ms() - started_at,
    };
    if let Err(e) = idle::record_learned(&engine.store, &entry) {
        log::warn!("idle learning record: {e:#}");
        return true;
    }
    interrupted || (missing_price && remaining_usd.is_some())
}

/// 复验的结论要同时看运行结果和引擎的复用回写（`ReuseRecorded`）。
/// 复验时流程没走通、模型接手把任务做成，`run.finished` 仍是 success，但流程记的是失败；
/// 「今天学了什么」应以流程是否真的走通为准，否则会把一次降级显示成「复验通过」。
fn verdict(summary: &serde_json::Value) -> (String, String, f64) {
    let run = summary["outcome"].as_str().unwrap_or("fail");
    let cost = summary["cost"].as_f64().unwrap_or(0.0);
    if run == "aborted" {
        return (String::from("aborted"), String::from("已中止"), cost);
    }
    let recorded = summary.get("reuseFeedback").and_then(|r| r.get("recorded"));
    let (outcome, change) = match recorded {
        Some(serde_json::Value::String(s)) if s == "success" => ("success", "复验通过"),
        Some(serde_json::Value::String(s)) if s == "failure" => ("fail", "复验失败"),
        Some(serde_json::Value::String(_)) => (run, "复验结果未知"),
        Some(serde_json::Value::Bool(false)) => (
            run,
            if run == "success" {
                "跑完，未计入流程"
            } else {
                "复验失败"
            },
        ),
        _ => (
            run,
            if run == "success" {
                "运行成功，未回写流程"
            } else {
                "复验失败"
            },
        ),
    };
    (outcome.to_owned(), change.to_owned(), cost)
}

#[cfg(test)]
mod tests {
    use super::{Duration, IdleLearning, RUN_TIMEOUT, idle, remaining_time, verdict};
    use serde_json::json;

    #[test]
    fn replaying_an_unacknowledged_charge_only_bills_once() -> anyhow::Result<()> {
        let store = loop_core::Store::memory()?;
        let call: loop_core::engine_host::ReflectionCall = serde_json::from_value(json!({
            "kind":"research", "model":"m", "cost":0.25, "input":30,"output":10,"ms":100,
            "ok":true, "receiptId":"fixture-charge", "attempts":2
        }))?;
        super::record_learning_call(&store, None, &call, 7.)?;
        super::record_learning_call(&store, None, &call, 7.)?;
        let total = store
            .conn()
            .query_row("SELECT sum(cost_cny) FROM ledger", [], |r| {
                r.get::<_, f64>(0)
            })?;
        assert_eq!(total, 1.75);
        Ok(())
    }

    #[test]
    fn reflection_preserves_account_scope_and_rejects_stale_binding() -> anyhow::Result<()> {
        let store = loop_core::Store::memory()?;
        store.ensure_dev_phone("usb")?;
        store.ensure_dev_account("usb", "a")?;
        let root = std::env::temp_dir().join(loop_core::runlog::new_id("reflect-scope"));
        for owner in [None, Some("a")] {
            let (scope, accounts) =
                crate::phone_task_cmds::app_scope(&store, "usb", "demo", owner)?;
            let data = root.join(scope);
            std::fs::create_dir_all(&data)?;
            idle::write_scope_manifest(&data, "usb", "demo", &accounts)?;
            assert_eq!(super::reflection_owner(&store, &data)?.as_deref(), owner);
            idle::write_scope_manifest(&data, "usb", "other", &accounts)?;
            assert!(super::reflection_owner(&store, &data).is_err());
        }
        std::fs::remove_dir_all(root)?;
        Ok(())
    }

    #[test]
    fn budgeted_trials_require_prices_for_the_selected_model() {
        let valid = json!({"price":{"input":1,"output":0}});
        assert!(super::priced_decision(&json!({"roles":{"default":valid}})));
        assert!(!super::priced_decision(
            &json!({"roles":{"default":valid,"execution_decision":{}}})
        ));
        assert!(!super::priced_decision(
            &json!({"roles":{"execution_decision":{"price":{"input":1}}}})
        ));
    }

    #[test]
    fn remaining_daily_time_bounds_each_trial() {
        let cfg = IdleLearning {
            daily_minutes: 3,
            ..Default::default()
        };
        let mut usage = idle::Usage {
            minutes: 2.5,
            ..Default::default()
        };
        assert_eq!(remaining_time(&cfg, &usage), Duration::from_secs(30));
        usage.minutes = 3.0;
        assert!(remaining_time(&cfg, &usage).is_zero());
        assert_eq!(
            remaining_time(&IdleLearning::default(), &usage),
            RUN_TIMEOUT
        );
    }

    #[test]
    fn verdict_uses_reuse_feedback_not_run_outcome() {
        // 任务做成了，但流程没走通（模型接手）：以流程失败为准
        let (o, c, cost) = verdict(&json!({
            "outcome": "success", "cost": 0.01,
            "reuseFeedback": { "playbookId": "pb-1", "recorded": "failure", "reason": "按流程只走了 0/1 步" }
        }));
        assert_eq!((o.as_str(), c.as_str()), ("fail", "复验失败"));
        assert_eq!(cost, 0.01);
        // 流程真的走通了
        let (o, c, _) = verdict(&json!({
            "outcome": "success",
            "reuseFeedback": { "playbookId": "pb-1", "recorded": "success", "reason": "走完全部步骤" }
        }));
        assert_eq!((o.as_str(), c.as_str()), ("success", "复验通过"));
        // 结果没算在流程头上（环境问题、中途降级）
        let (o, c, _) = verdict(&json!({
            "outcome": "success",
            "reuseFeedback": { "playbookId": "pb-1", "recorded": false, "reason": "有环境问题" }
        }));
        assert_eq!((o.as_str(), c.as_str()), ("success", "跑完，未计入流程"));
        // 中止不记在流程头上
        let (o, c, _) =
            verdict(&json!({ "outcome": "aborted", "reuseFeedback": { "recorded": "failure" } }));
        assert_eq!((o.as_str(), c.as_str()), ("aborted", "已中止"));
        // 旧引擎没有回写事件：运行成功也不能说成复验通过
        let (o, c, _) = verdict(&json!({ "outcome": "success" }));
        assert_eq!(
            (o.as_str(), c.as_str()),
            ("success", "运行成功，未回写流程")
        );
        let (o, c, _) = verdict(&json!({ "outcome": "fail" }));
        assert_eq!((o.as_str(), c.as_str()), ("fail", "复验失败"));
    }
}
