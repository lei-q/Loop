use crate::{commands::AppState, engine::AgentSlot};
use loop_core::{agent::Agent, computer_task};
use serde_json::{Value, json};
use std::{
    path::{Path, PathBuf},
    sync::Arc,
};

type R<T> = Result<T, String>;

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn video_sfx_uses_only_the_enabled_bundled_skill() {
        let root = Path::new(env!("CARGO_MANIFEST_DIR")).join("../skills");
        let dir = video_sfx_dir(&root, None).unwrap();
        assert!(dir.join("scripts/synth/whoosh_sfx_synth.py").is_file());
        let off = json!({"disabled":["conversation.execution.shouzhuo-sfx"]});
        assert!(video_sfx_dir(&root, Some(&off)).is_none());
        assert!(video_sfx_dir(&root.join("missing"), None).is_none());
    }

    #[test]
    fn only_verified_phone_rows_from_this_topic_can_be_exported() -> anyhow::Result<()> {
        let store = loop_core::Store::memory()?;
        store.ensure_dev_phone("usb")?;
        let topic = loop_core::chat::new_thread(&store, "采集", &[])?;
        let id = loop_core::phone_task::create_from_chat(
            &store,
            &topic,
            None,
            "usb",
            "读取标题",
            None,
            "",
            false,
        )?;
        let files = json!([{"sourceTaskId":id,"path":"a.csv"}]);
        assert!(source_receipts(&store, &topic, &files).is_err());
        let rows = "1. 标题 · 作者 · 100";
        loop_core::phone_task::record_engine_run(
            &store,
            &id,
            &[],
            "done",
            Some(rows.into()),
            None,
            0.,
        )?;
        assert!(source_receipts(&store, &topic, &files).is_err());
        loop_core::chat::add_message(&store, &topic, "user", "不要导出 CSV", &Value::Null)?;
        assert!(source_receipts(&store, &topic, &files).is_err());
        loop_core::chat::add_message(&store, &topic, "user", "把手机清单导出 CSV", &Value::Null)?;
        assert!(source_receipts(&store, "another", &files).is_err());
        assert_eq!(source_receipts(&store, &topic, &files)?[&id], rows);
        Ok(())
    }
}

/// Tell chat whether the managed program and route exist, without disclosing
/// settings, file paths or credentials. No model is called by this check.
pub fn readiness(path: &Path) -> anyhow::Result<Value> {
    let st = loop_core::settings::load(path)?;
    let configured = st.configured("computer")
        && st.route("computer").is_some_and(|route| {
            route.protocol == "openai"
                && (route.provider == loop_core::settings::LOCAL_MODEL_ID
                    || st
                        .providers
                        .get(&route.provider)
                        .is_some_and(|p| p.base_url.starts_with("https://")))
        });
    let runtime = crate::codex_setup::current();
    Ok(
        json!({"installed": runtime.path.is_some() && runtime.phase == "ready", "configured":configured}),
    )
}

fn source_receipts(store: &loop_core::Store, thread: &str, files: &Value) -> anyhow::Result<Value> {
    let mut sources = json!({});
    for file in files.as_array().into_iter().flatten() {
        let Some(id) = file["sourceTaskId"].as_str() else {
            continue;
        };
        let messages = loop_core::chat::recent_user_texts(store, thread)?;
        let instruction = messages.first().map(String::as_str).unwrap_or_default();
        let table = regex::Regex::new(r"(?i)表格|excel|xlsx|csv|tsv")?;
        let decline = regex::Regex::new(
            r"(?i)(?:不要|不用|无需|禁止|别|不必|不需要|do not|don't).{0,8}(?:导出|生成|保存|写入|表格|excel|csv|tsv|export)",
        )?;
        anyhow::ensure!(
            table.is_match(instruction) && !decline.is_match(instruction),
            "请核对本次手机清单的导出要求"
        );
        let task = loop_core::phone_task::get(store, id)?;
        let account = loop_core::chat::memory_account(store, thread)?;
        anyhow::ensure!(
            task.thread_id == thread
                && task.status == "done"
                && task.origin == "chat"
                && task.account_id == account
                && loop_core::phone_task::latest_in(store, thread)?.is_some_and(|t| t.id == id),
            "请使用本话题中已完成的手机清单"
        );
        let result = task
            .result
            .filter(|s| !s.trim().is_empty())
            .ok_or_else(|| anyhow::anyhow!("手机清单缺少结果"))?;
        sources[id] = json!(result);
    }
    Ok(sources)
}

// Only the host selects the bundled script directory. A task's goal and
// working folder must never determine which copy of the skill Codex reads.
fn video_sfx_dir(skills: &Path, settings: Option<&Value>) -> Option<PathBuf> {
    let disabled = settings
        .and_then(|s| s["disabled"].as_array())
        .is_some_and(|ids| {
            ids.iter()
                .any(|id| id == "conversation.execution.shouzhuo-sfx")
        });
    if disabled {
        return None;
    }
    let dir = skills.join("conversation/execution/shouzhuo-sfx");
    (dir.join("SKILL.md").is_file() && dir.join("scripts/render_sfx.py").is_file()).then_some(dir)
}

pub fn create_and_start(
    agent: Arc<AgentSlot>,
    store: Arc<loop_core::Store>,
    settings_path: PathBuf,
    skills: &Path,
    thread: &str,
    goal: &str,
    workdir: Option<&str>,
    read_only: bool,
    network: bool,
    video: bool,
    deliverables: Value,
    bus: crate::bus::EventBus,
) -> anyhow::Result<Value> {
    let st = loop_core::settings::load(&settings_path)?;
    let route = st
        .route("computer")
        .ok_or_else(|| anyhow::anyhow!("电脑任务模型还没配置（设置 → 模型 → 电脑任务）"))?;
    let provider = st
        .providers
        .get(&route.provider)
        .ok_or_else(|| anyhow::anyhow!("电脑任务服务商不存在"))?;
    anyhow::ensure!(
        route.protocol == "openai",
        "电脑任务需要支持 Responses API 的 OpenAI 兼容服务商"
    );
    let local = route.provider == loop_core::settings::LOCAL_MODEL_ID;
    if local {
        anyhow::ensure!(st.configured("computer"), "请检查本机 llama.cpp 服务地址");
    } else {
        anyhow::ensure!(
            provider.base_url.starts_with("https://"),
            "电脑任务需要 HTTPS 接口"
        );
        anyhow::ensure!(!provider.api_key.is_empty(), "电脑任务服务商还没有 API Key");
    }
    // Computer tasks must use the managed Codex runtime. Falling back to a bare
    // `codex` lookup works in a developer shell but fails in the packaged app,
    // where PATH usually does not contain the CLI and the browser task exits
    // before it can do any work.
    let runtime = crate::codex_setup::current();
    if matches!(
        runtime.phase.as_str(),
        "downloading" | "extracting" | "verifying"
    ) {
        anyhow::bail!("电脑任务运行程序 Codex 正在安装，请等待安装完成后重试");
    }
    let executable = crate::codex_setup::task_executable().map_err(anyhow::Error::msg)?;
    let sources = source_receipts(&store, thread, &deliverables)?;
    let id = computer_task::create(
        &store,
        thread,
        goal,
        workdir.unwrap_or(""),
        if read_only {
            "read-only"
        } else {
            "workspace-write"
        },
        network,
        Some(&route.model),
    )?;
    let base = provider.base_url.clone();
    let key = if local && provider.api_key.is_empty() {
        "local".to_owned()
    } else {
        provider.api_key.clone()
    };
    let model = route.model.clone();
    let ctx = route.context_window;
    let web_research = st.web_research();
    let sfx_dir = if video && !read_only {
        video_sfx_dir(skills, st.extra.get("skills"))
    } else {
        None
    };
    let dir = if workdir.unwrap_or("").trim().is_empty() {
        settings_path
            .parent()
            .unwrap_or_else(|| Path::new("."))
            .join("workspace")
            .join(&id)
    } else {
        PathBuf::from(workdir.unwrap())
    };
    std::fs::create_dir_all(&dir)?;
    bus.emit("computer-task", computer_task::get(&store, &id)?);
    let task_id = id.clone();
    let task_goal = goal.to_owned();
    let task_store = store.clone();
    let task_bus = bus.clone();
    tauri::async_runtime::spawn(async move {
        let params = json!({"taskId":task_id,"goal":task_goal,"workdir":dir,"executable":executable,"model":model,"baseUrl":base,"apiKey":key,"localLlama":local,"contextWindow":ctx,"video":video && !read_only,"sfxDir":sfx_dir,"readOnly":read_only,"network":network,"webResearch":web_research,"deliverables":deliverables,"sources":sources});
        if let Err(err) = agent.call("computer_task_start", params).await {
            let _ = computer_task::set_status(
                &task_store,
                &task_id,
                "failed",
                None,
                Some(&err.to_string()),
            );
            if let Ok(t) = computer_task::get(&task_store, &task_id) {
                task_bus.emit("computer-task", t);
            }
        }
    });
    Ok(json!({"ok":true,"computerTaskId":id,"goal":goal,"status":"queued"}))
}

pub fn event(
    store: &loop_core::Store,
    bus: &crate::bus::EventBus,
    params: &Value,
) -> anyhow::Result<Value> {
    let id = params["taskId"]
        .as_str()
        .ok_or_else(|| anyhow::anyhow!("电脑任务事件缺少 taskId"))?;
    let kind = params["kind"].as_str().unwrap_or("event");
    let payload = params.get("payload").cloned().unwrap_or(Value::Null);
    if !computer_task::append_event(store, id, kind, &payload)? {
        return Ok(Value::Null);
    }
    if kind == "finished" {
        let task = computer_task::get(store, id)?;
        if task.status != "stopped" {
            let _ = loop_core::wake::add_cost(store, &task.thread_id, task.cost_cny);
            bus.emit("computer-task-finished", &task);
        }
    }
    bus.emit("computer-task", computer_task::get(store, id)?);
    Ok(Value::Null)
}

pub async fn stop(
    agent: Arc<AgentSlot>,
    store: Arc<loop_core::Store>,
    bus: crate::bus::EventBus,
    id: &str,
) -> anyhow::Result<()> {
    computer_task::stop(&store, id)?;
    let _ = agent.call("computer_task_stop", json!({"taskId":id})).await;
    bus.emit("computer-task", computer_task::get(&store, id)?);
    Ok(())
}

#[tauri::command]
pub fn loop_computer_tasks(
    state: tauri::State<'_, AppState>,
    thread_id: String,
) -> R<Vec<computer_task::ComputerTask>> {
    computer_task::in_thread(&state.engine.store, &thread_id).map_err(|e| e.to_string())
}
#[tauri::command]
pub async fn loop_computer_task_stop(state: tauri::State<'_, AppState>, id: String) -> R<()> {
    stop(
        state.engine.agent.clone(),
        state.engine.store.clone(),
        state.engine.bus.clone(),
        &id,
    )
    .await
    .map_err(|e| e.to_string())
}
#[tauri::command]
pub fn loop_computer_question_answer(
    state: tauri::State<'_, AppState>,
    id: String,
    text: String,
) -> R<()> {
    let tx = state
        .engine
        .computer_questions
        .lock()
        .unwrap()
        .remove(&id)
        .ok_or_else(|| "这个问题已经过期了".to_string())?;
    tx.send(text).map_err(|_| "电脑任务已经结束".to_string())
}
