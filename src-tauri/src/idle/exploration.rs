use super::{
    Engine, IdleLearning, IdleReservation, Partition, TRIAL, idle, now_ms, phone_idle,
    remaining_time, serial_of,
};
use crate::{AppState, phone_engine_settings as config};
use anyhow::{Context, Result, ensure};
use loop_core::engine_host::{android, single_dispatch};
use loop_device::device::Device;
use serde_json::{Value, json};
use std::{
    sync::{Arc, Mutex},
    time::Duration,
};

pub(crate) static EDIT: Mutex<()> = Mutex::new(());
struct Active {
    id: i64,
    scope: String,
    stop: loop_core::gateway::Takeover,
}
static ACTIVE: Mutex<Option<Active>> = Mutex::new(None);

fn valid_scope(engine: &Engine, part: &Partition) -> bool {
    if part.app != "com.xingin.xhs" || part.dir.is_symlink() {
        return false;
    }
    let Ok((scope, accounts)) =
        crate::phone_task_cmds::app_scope(&engine.store, &part.phone_id, &part.app, None)
    else {
        return false;
    };
    let manifest = part.dir.join(idle::MANIFEST);
    scope == part.scope
        && !manifest.is_symlink()
        && std::fs::read(manifest)
            .ok()
            .and_then(|data| serde_json::from_slice::<idle::ScopeManifest>(&data).ok())
            .is_some_and(|m| {
                m.phone_id == part.phone_id && m.app == part.app && m.accounts == accounts
            })
}

pub(crate) fn exploration_view(engine: &Engine) -> Result<Value> {
    let parts = idle::list_partitions(&engine.paths.runs.with_file_name("phone-engine"));
    let phones = loop_core::view::phones(&engine.store)?;
    let choices: Vec<_> = parts
        .iter()
        .filter(|p| valid_scope(engine, p))
        .filter_map(|p| {
            let phone = phones.iter().find(|ph| ph.id == p.phone_id)?;
            Some(json!({"scope":p.scope,"label":format!("{} · 小红书",phone.name)}))
        })
        .collect();
    let active = ACTIVE.lock().unwrap();
    let mut pending = Value::Null;
    if let Some(task) = active.as_ref() {
        pending = json!({"id":task.id,"scope":task.scope,"running":true});
    } else if let Some(row) = idle::pending_exploration(&engine.store, now_ms())? {
        let scope = row.playbook_id.split(':').nth(1).unwrap_or_default();
        pending = json!({"id":row.id,"scope":scope,"running":false,"expires":row.at+idle::EXPLORATION_WINDOW});
    }
    Ok(json!({"choices":choices,"pending":pending}))
}

#[derive(serde::Deserialize)]
#[serde(tag = "action", rename_all = "camelCase", deny_unknown_fields)]
pub(crate) enum Request {
    Queue { scope: String, request: String },
    Cancel { id: i64 },
}

#[tauri::command]
pub(crate) fn loop_idle_explore(
    state: tauri::State<'_, AppState>,
    request: Request,
) -> Result<crate::settings_cmds::IdleLearningView, String> {
    change(&state, request)
}

pub(crate) fn change(
    state: &AppState,
    request: Request,
) -> Result<crate::settings_cmds::IdleLearningView, String> {
    let _lock = EDIT.lock().map_err(|_| "空闲设置暂不可用")?;
    let engine = &state.engine;
    match request {
        Request::Cancel { id } => {
            let active = ACTIVE.lock().unwrap();
            if let Some(task) = active.as_ref().filter(|task| task.id == id) {
                task.stop.take();
            }
            idle::cancel_exploration(&engine.store, Some(id)).map_err(|e| e.to_string())?;
        }
        Request::Queue { scope, request } => {
            let settings = config::load(&engine.paths.settings)?;
            if !IdleLearning::from_settings(&settings).enabled {
                return Err("请先开启空闲检查".into());
            }
            config::local_engine(&settings, &config::default_root())?;
            let part = idle::list_partitions(&engine.paths.runs.with_file_name("phone-engine"))
                .into_iter()
                .find(|p| {
                    p.scope == scope
                        && valid_scope(engine, p)
                        && serial_of(engine, &p.phone_id).is_some()
                })
                .ok_or("手机或账号范围已变化，请刷新")?;
            if ACTIVE.lock().unwrap().is_some() {
                return Err("请等待本次探索结束".into());
            }
            idle::queue_exploration(&engine.store, &part, &request, now_ms())
                .map_err(|e| e.to_string())?;
        }
    }
    crate::settings_cmds::idle_learning_impl(state)
}

struct ActiveGuard;
impl Drop for ActiveGuard {
    fn drop(&mut self) {
        ACTIVE.lock().unwrap().take();
    }
}

pub(super) async fn run_pending(
    engine: &Arc<Engine>,
    cfg: &IdleLearning,
    parts: &[Partition],
) -> Result<bool> {
    let Some(row) = idle::pending_exploration(&engine.store, now_ms())? else {
        return Ok(false);
    };
    let Some(part) = parts.iter().find(|p| {
        row.playbook_id
            .starts_with(&format!("explore:{}:", p.scope))
            && valid_scope(engine, p)
    }) else {
        idle::cancel_exploration(&engine.store, Some(row.id))?;
        return Ok(false);
    };
    let phone = &part.phone_id;
    if !phone_idle(engine, phone) {
        return Ok(false);
    }
    let Ok(_trial) = TRIAL.try_lock() else {
        return Ok(false);
    };
    let Some(stop) = engine.orch.reserve_idle(phone) else {
        return Ok(false);
    };
    let _reservation = IdleReservation(engine, phone);
    let now = now_ms();
    let today = loop_core::billing::day_start(now, crate::engine::BUDGET_TZ_MIN);
    let usage = idle::usage_since(&engine.store, today)?;
    let timeout = remaining_time(cfg, &usage).min(Duration::from_secs(30));
    if timeout.is_zero() || cfg.batch_limit(&usage) == 0 {
        return Ok(false);
    }
    let settings = config::load(&engine.paths.settings).map_err(anyhow::Error::msg)?;
    if IdleLearning::from_settings(&settings) != *cfg {
        return Ok(true);
    }
    let root =
        config::local_engine(&settings, &config::default_root()).map_err(anyhow::Error::msg)?;
    let takeover = engine.orch.takeover(phone);
    {
        let mut active = ACTIVE.lock().unwrap();
        if !idle::claim_exploration(&engine.store, part, &row, now_ms())? {
            return Ok(false);
        }
        *active = Some(Active {
            id: row.id,
            scope: part.scope.clone(),
            stop: stop.clone(),
        });
    }
    let _active = ActiveGuard;
    let run = async {
        let serial = serial_of(engine, phone).context("手机已移除")?;
        let handle = engine.orch.phone_handle(phone)?;
        ensure!(
            handle.serial() == serial && valid_scope(engine, part),
            "手机或账号已变化"
        );
        let device = Device::new(serial, engine.mirrors.clone());
        ensure!(
            device.foreground().await?.is_some_and(
                |s| s.starts_with("com.xingin.xhs/") && s.ends_with(".IndexActivityV2")
            ),
            "请先打开小红书首页"
        );
        let out = engine.paths.runs.join(loop_core::runlog::new_id("explore"));
        std::fs::create_dir_all(&out)?;
        android::explore_search(single_dispatch(device), takeover.clone(), &root, &out, part).await
    };
    let (outcome, change) = tokio::select! {
        biased;
        _ = stop.interrupted() => ("aborted", "已停止探索，请核对手机"),
        _ = takeover.interrupted() => ("aborted", "用户接管，已停止探索"),
        result = tokio::time::timeout(timeout, run) => match result {
            Ok(Ok(_)) => ("success", "已识别入口，可在应用详情中复验"),
            Ok(Err(_)) => ("fail", "未确认搜索入口，请检查手机连接和小红书首页"),
            Err(_) => ("aborted", "探索超时，请核对手机"),
        }
    };
    idle::finish_exploration(&engine.store, row.id, outcome, change, now_ms() - now)?;
    Ok(true)
}
