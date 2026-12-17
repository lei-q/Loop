//! 空闲复验：用户不用手机时，宿主向引擎要复验队列，以只读方式跑几条流程，并记入「今天学了什么」。

use crate::engine::Engine;
use loop_core::engine_host::{self, RevalidationJob};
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

async fn tick(engine: &Arc<Engine>) -> anyhow::Result<()> {
    let settings = match crate::phone_engine_settings::load(&engine.paths.settings) {
        Ok(s) => s,
        Err(e) => return Err(anyhow::anyhow!(e)),
    };
    let cfg = IdleLearning::from_settings(&settings);
    let config = match crate::phone_engine_settings::resolve(
        &settings,
        &crate::phone_engine_settings::default_root(),
    ) {
        Ok(Some(c)) => c,
        Ok(None) => return Ok(()),
        Err(e) => return Err(anyhow::anyhow!(e)),
    };
    let mut budget = if cfg.enabled {
        let day_start = loop_core::billing::day_start(now_ms(), crate::engine::BUDGET_TZ_MIN);
        let usage = idle::usage_since(&engine.store, day_start)?;
        cfg.batch_limit(&usage)
    } else {
        0
    };
    let partitions = idle::list_partitions(&engine.paths.runs.with_file_name("phone-engine"));
    for part in partitions {
        if !phone_idle(engine, &part.phone_id) {
            continue;
        }
        let Some(serial) = serial_of(engine, &part.phone_id) else {
            continue;
        };
        // 技能库维护（P3）：不占空闲学习预算；引擎侧的 curator 按自己的间隔决定是否真的流转。
        if let Err(e) =
            engine_host::run_skills_curator(&config.root, &config.routes, &part.dir, &serial, false)
                .await
        {
            log::warn!("skills curator ({}): {e:#}", part.scope);
        }
        // 失败研究（P4）：引擎侧按 24 小时间隔门控，每次最多研究 3 条；没配学习模型就跳过。
        if let Err(e) = engine_host::run_evolution_research(
            &config.root,
            &config.routes,
            &part.dir,
            &serial,
            3,
            false,
        )
        .await
        {
            log::warn!("evolution research ({}): {e:#}", part.scope);
        }
        if budget == 0 {
            continue;
        }
        let limit = u32::try_from(budget).unwrap_or(u32::MAX);
        let jobs = engine_host::fetch_revalidation_queue(
            &config.root,
            &config.routes,
            &part.dir,
            &serial,
            Some(limit),
            cfg.stale_days,
        )
        .await?;
        for job in jobs.into_iter().take(budget) {
            if !phone_idle(engine, &part.phone_id) {
                break; // 用户回来了：剩下的留给下一个空闲窗口
            }
            run_one(engine, &config, &part, &job).await;
            budget -= 1;
            if budget == 0 {
                break;
            }
        }
    }
    Ok(())
}

fn serial_of(engine: &Arc<Engine>, phone_id: &str) -> Option<String> {
    loop_core::view::phones(&engine.store)
        .ok()?
        .into_iter()
        .find(|p| p.id == phone_id)
        .map(|p| p.serial)
}

/// 手机现在能拿来空闲复验：没有计划任务在跑、没有被交代的事保留、也没有被用户接管。
fn phone_idle(engine: &Arc<Engine>, phone_id: &str) -> bool {
    engine.orch.is_idle()
        && !engine.orch.is_reserved(phone_id)
        && !engine.orch.takeover(phone_id).is_held()
}

async fn run_one(
    engine: &Arc<Engine>,
    config: &crate::phone_engine_settings::EngineConfig,
    part: &Partition,
    job: &RevalidationJob,
) {
    let started_at = now_ms();
    let gw = match crate::phone_task_cmds::take_phone(engine, &part.phone_id).await {
        Ok(gw) => gw,
        Err(why) => {
            log::info!("idle revalidation skipped {}: {why}", job.playbook_id);
            return;
        }
    };
    let serial = gw.serial().to_owned();
    let takeover = gw.takeover().clone();
    drop(gw);
    let out = engine
        .paths
        .runs
        .join(format!("engine-idle-{started_at}"))
        .join(loop_core::runlog::new_id("attempt"));
    let result = async {
        std::fs::create_dir_all(&out)?;
        let device = engine_host::single_dispatch(loop_device::device::Device::new(
            serial,
            engine.mirrors.clone(),
        ));
        engine_host::run_revalidation_task(
            device,
            takeover,
            &config.root,
            &out,
            config.routes.clone(),
            &job.task_text,
            &job.app,
            &job.playbook_id,
            MAX_STEPS,
            &part.scope,
            &part.dir,
            RUN_TIMEOUT,
        )
        .await
    }
    .await;
    engine.orch.unreserve(&part.phone_id);
    let (outcome, change, cost) = match &result {
        Ok(summary) => {
            let outcome = summary["outcome"].as_str().unwrap_or("fail").to_owned();
            let change = match outcome.as_str() {
                "success" => "复验通过",
                "aborted" => "已中止",
                _ => "复验失败",
            }
            .to_owned();
            (outcome, change, summary["cost"].as_f64().unwrap_or(0.0))
        }
        Err(e) => {
            log::warn!("idle revalidation {}: {e:#}", job.playbook_id);
            (String::from("fail"), String::from("复验出错"), 0.0)
        }
    };
    let entry = idle::NewLearned {
        at: started_at,
        phone_id: part.phone_id.clone(),
        app: job.app.clone(),
        playbook_id: job.playbook_id.clone(),
        task_text: job.task_text.clone(),
        reasons: job.reasons.clone(),
        outcome,
        change,
        cost_cny: cost,
        duration_ms: now_ms() - started_at,
    };
    if let Err(e) = idle::record_learned(&engine.store, &entry) {
        log::warn!("idle learning record: {e:#}");
    }
}
