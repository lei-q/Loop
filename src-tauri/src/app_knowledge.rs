//! App details derive the same phone/account scope as chat. The UI supplies no paths or actions.
use crate::{AppState, phone_engine_settings as config, phone_task_cmds::app_scope};
use anyhow::{Context, Result, ensure};
use loop_core::{
    engine_host::{self, LocalTrial},
    idle::{self, IdleLearning, Partition},
    runlog::now_ms,
};
use loop_device::device::Device;
use serde_json::{Value, json};
use std::time::Duration;
use tauri::State;

pub(crate) fn partition(
    state: &AppState,
    phone_id: &str,
    app: &str,
    account: Option<&str>,
) -> Result<(Partition, String)> {
    let phone = loop_core::view::phones(&state.store)?
        .into_iter()
        .find(|p| p.id == phone_id)
        .context("手机已移除")?;
    let (scope, accounts) = app_scope(&state.store, phone_id, app, account)?;
    let dir = state
        .engine
        .paths
        .runs
        .with_file_name("phone-engine")
        .join(&scope);
    if dir.exists() {
        ensure!(!dir.is_symlink(), "知识目录异常");
        let metadata: idle::ScopeManifest = serde_json::from_slice(
            &std::fs::read(dir.join(idle::MANIFEST)).context("知识分区清单不可用")?,
        )?;
        ensure!(
            metadata.app == app && metadata.phone_id == phone_id && metadata.accounts == accounts,
            "知识范围已变化，请重新选择"
        );
    }
    Ok((
        Partition {
            scope,
            dir,
            app: app.to_owned(),
            phone_id: phone_id.to_owned(),
        },
        phone.serial,
    ))
}

fn saved_skills(app: &str) -> Vec<Value> {
    loop_core::teach::all_titles()
        .into_iter()
        .filter(|(_, _, removed)| !removed)
        .filter_map(|(id, name, _)| {
            let path = loop_core::teach::user_skill_path(&id)?;
            let skill = loop_core::skill::Skill::load(&path).ok()?;
            if skill.app != app {
                return None;
            }
            Some(json!({
                "id": id, "name": name, "steps": skill.steps.len(), "version": skill.version.to_string(),
                "source": "saved", "verified": false, "verifiedAt": null, "verifiedApp": null, "trial": null
            }))
        })
        .collect()
}

#[tauri::command]
pub async fn loop_app_knowledge(
    state: State<'_, AppState>,
    phone_id: String,
    package: String,
    account_id: Option<String>,
    version: String,
    locale: String,
) -> Result<Value, String> {
    let (part, serial) =
        partition(&state, &phone_id, &package, account_id.as_deref()).map_err(|e| e.to_string())?;
    let mut result = if part.dir.is_dir() {
        let settings = config::load(&state.engine.paths.settings)?;
        let root = config::local_engine(&settings, &config::default_root())?;
        engine_host::knowledge_inventory(&root, &part.dir, &serial, &package, &version, &locale)
            .await
            .map_err(|e| e.to_string())?
    } else {
        json!({"app":package,"version":version,"pages":0,"paths":0,"profiles":0,"covered":0,"templates":0,"attempts":0,"independent":0,"skills":[]})
    };
    result["skills"]
        .as_array_mut()
        .ok_or("技能列表异常")?
        .extend(saved_skills(&package));
    result["scope"] = json!(part.scope);
    Ok(result)
}

#[derive(serde::Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub(crate) struct TrialRequest {
    phone_id: String,
    account_id: Option<String>,
    package: String,
    scope: String,
    version: String,
    request_id: String,
    trial: LocalTrial,
}

#[tauri::command]
pub async fn loop_verify_navigation(
    state: State<'_, AppState>,
    request: TrialRequest,
) -> Result<String, String> {
    verify(&state, request).await.map_err(|e| e.to_string())
}

pub(crate) async fn verify(state: &AppState, request: TrialRequest) -> Result<String> {
    let (_session, stop) =
        crate::diagnose::Inspection::start(request.request_id).map_err(anyhow::Error::msg)?;
    let _guard = crate::idle::TRIAL
        .try_lock()
        .context("另一项复验正在进行，请稍后再试")?;
    loop_core::device_events::allowed(&state.store, &request.phone_id)?;
    let engine = &state.engine;
    let (part, serial) = partition(
        state,
        &request.phone_id,
        &request.package,
        request.account_id.as_deref(),
    )?;
    ensure!(
        part.scope == request.scope && part.dir.is_dir(),
        "手机或账号已变化，请重新读取"
    );
    let settings = config::load(&engine.paths.settings).map_err(anyhow::Error::msg)?;
    let root =
        config::local_engine(&settings, &config::default_root()).map_err(anyhow::Error::msg)?;
    let cfg = IdleLearning::from_settings(&settings);
    let started = now_ms();
    let day = loop_core::billing::day_start(started, crate::engine::BUDGET_TZ_MIN);
    let usage = idle::usage_since(&state.store, day)?;
    ensure!(cfg.remaining_today(&usage) > 0, "今天的复验预算已用完");
    let secs = if cfg.daily_minutes > 0 {
        ((cfg.daily_minutes as f64 - usage.minutes) * 60.0).floor() as u64
    } else {
        60
    };
    ensure!(secs >= 1, "今天的复验时长已用完");
    let limit = Duration::from_secs(secs.min(60));
    let takeover = engine.orch.takeover(&part.phone_id);
    ensure!(
        !takeover.is_held()
            && !loop_core::manage::phone_footprint(&state.store, &part.phone_id)?.busy
            && engine.orch.reserve(&part.phone_id),
        "手机正在使用，请先交还手机或等待任务完成"
    );
    struct Reservation<'a>(&'a crate::engine::Engine, &'a str);
    impl Drop for Reservation<'_> {
        fn drop(&mut self) {
            self.0.orch.unreserve(self.1);
        }
    }
    let _reservation = Reservation(engine, &part.phone_id);
    let trial = &request.trial;
    let execute = async {
        let device = Device::new(&serial, engine.mirrors.clone());
        let env = device.app_environment(&part.app).await?;
        ensure!(
            env.version == request.version,
            "应用版本已变化，请刷新安装状态"
        );
        let report = engine_host::knowledge_inventory(
            &root,
            &part.dir,
            &serial,
            &part.app,
            &env.version,
            &env.locale,
        )
        .await?;
        let selected = report["skills"]
            .as_array()
            .and_then(|rows| {
                rows.iter().find(|s| {
                    s["id"] == trial.skill_id
                        && s["version"] == trial.version
                        && s["trial"] == trial.playbook_id
                        && (s["source"] == "local"
                            || s["source"] == "demonstration"
                            || s["source"] == "exploration")
                })
            })
            .context("该技能已变更，请刷新后再试")?;
        ensure!(
            selected["steps"]
                .as_u64()
                .is_some_and(|steps| (1..=5).contains(&steps)),
            "仅支持短导航复验"
        );
        let data = engine
            .paths
            .runs
            .join(loop_core::runlog::new_id("manual-trial"));
        std::fs::create_dir_all(&data)?;
        engine_host::verify_local_skill(
            engine_host::single_dispatch(device),
            takeover.clone(),
            &root,
            &data,
            &part,
            trial,
            limit,
        )
        .await
    };
    let completion = tokio::select! {
        biased;
        _ = stop.cancelled() => Ok(("aborted", "复验已停止，请核对当前页面")),
        _ = takeover.interrupted() => Ok(("aborted", "手机已被接管，复验已停止")),
        result = tokio::time::timeout(limit, execute) => match result {
            Err(_) => Ok(("aborted", "复验超时，请核对当前页面")),
            Ok(Err(e)) => Err(e),
            Ok(Ok(summary)) if summary["outcome"] == "success" && summary["reuseFeedback"]["recorded"] == "success" =>
                Ok(("success", "复验通过，已更新验证版本")),
            Ok(Ok(_)) => Ok(("fail", "复验未通过，请检查应用起始页")),
        }
    };
    let (outcome, change) = completion.as_ref().copied().unwrap_or(("fail", "复验出错"));
    idle::record_learned(
        &state.store,
        &idle::NewLearned {
            at: started,
            phone_id: part.phone_id.clone(),
            app: part.app.clone(),
            playbook_id: trial.playbook_id.clone(),
            task_text: "手动复验导航技能".into(),
            reasons: vec!["manual".into()],
            outcome: outcome.into(),
            change: change.into(),
            cost_cny: 0.0,
            duration_ms: now_ms() - started,
        },
    )?;
    completion.map(|(_, change)| change.into())
}
