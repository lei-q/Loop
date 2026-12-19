pub(crate) mod catalog;
pub(crate) mod routes;
mod runner;
pub(crate) mod scheduled;
pub(crate) mod spec;

use crate::sma::catalog::ScriptFile;
use crate::{engine::Engine, phone_tools::PhoneHost, sma_setup};
use anyhow::{Context, Result, ensure};
use catalog::Request;
use loop_core::{
    Store,
    phone_task::{self, PhoneTask, TaskSession},
    view::AccountView,
};
use serde_json::{Value, json};
use std::{
    sync::{Arc, atomic::Ordering},
    time::Duration,
};
use tokio_util::sync::CancellationToken;

fn account(store: &Store, r: &Request) -> Result<AccountView> {
    let accounts = loop_core::view::accounts(store)?;
    let mut matched = accounts.into_iter().filter(|a| {
        a.platform == r.script.platform()
            && (a.id == r.account
                || a.handle.trim_start_matches('@') == r.account.trim_start_matches('@'))
    });
    let a = matched
        .next()
        .context("未找到该平台的绑定账号，请从 list_accounts 选择账号 ID")?;
    ensure!(matched.next().is_none(), "有多个同名账号，请指定账号 ID");
    ensure!(a.status != "paused", "账号已暂停，不能执行 SMA");
    if let Some(phone) = &r.phone {
        ensure!(
            loop_core::assistant::resolve_phone(store, phone)?.id == a.phone_id,
            "手机与账号绑定不一致"
        );
    }
    if r.script == catalog::Script::Comment {
        for button in ["点赞", "赞", "评论", "发送", "发表"] {
            if let Some((_, reason)) =
                loop_core::charter::refuses_button(store, button, Some(r.script.app()))?
            {
                anyhow::bail!("SMA 已被公约阻止：{reason}");
            }
        }
        let text = r.params.comment_list.as_deref().unwrap_or_default();
        for word in loop_core::charter::words_for(store, &a.id)? {
            ensure!(!text.contains(&word), "评论包含账号公约禁用的词");
        }
    }
    Ok(a)
}

/// 这里只提议。回复落库并且用户确认后，才可申请手机使用权。
pub fn propose(host: &PhoneHost, args: &Value) -> Result<Value> {
    let mut r: Request = serde_json::from_value(args.clone()).context("SMA 参数不匹配")?;
    r.validate()?;
    let a = account(&host.store, &r)?;
    let p = loop_core::assistant::resolve_phone(&host.store, &a.phone_id)?;
    ensure!(
        p.id == a.phone_id && catalog::safe_serial(&p.serial),
        "手机绑定无效"
    );
    crate::phone_tools::check_phone_in(&host.store, &host.orch, &p.id)?;
    let state = sma_setup::loop_sma_env_state();
    if !state.ready() || !state.scripts.iter().any(|id| id == r.script.id()) {
        return Ok(
            json!({"error":"请先在电脑的设置 → 环境与云机 → SMA 流程配置环境并导入 script 目录。不要改用其他执行器。","needs_setup":true}),
        );
    }
    r.account = a.id;
    r.phone = Some(p.id.clone());
    let goal = format!("SMA · {} · {}", r.script.title(), a.handle);
    let details = format!(
        "手机：{}，请确认当前登录账号是 {}。\n{}\n本次允许 Appium 在缺失时安装手机辅助组件。",
        p.name,
        a.handle,
        r.details()
    );
    let mut pending = host.pending.lock().unwrap();
    let mine = pending.entry(r.thread.clone()).or_default();
    ensure!(
        !mine
            .iter()
            .any(|id| phone_task::get(&host.store, id).is_ok_and(|x| x.phone_id == p.id)),
        "本轮已为该手机登记任务"
    );
    let id = phone_task::propose_sma(
        &host.store,
        &r.thread,
        &p.id,
        r.script.app(),
        &goal,
        &details,
        &json!({"job":r,"serial":p.serial,"handle":a.handle}),
    )?;
    mine.push(id.clone());
    Ok(
        json!({"ok":true,"errandId":id,"status":"asking","note":"只登记了 SMA 确认卡，用户点确认执行后才开始。不要再调用其他手机工具。"}),
    )
}

fn binding(store: &Store, task: &PhoneTask, serial: &str) -> Result<Request> {
    let spec: Value = serde_json::from_str(task.brief.as_deref().context("缺少 SMA 参数")?)?;
    let request: Request = serde_json::from_value(spec["job"].clone())?;
    request.validate()?;
    let a = account(store, &request)?;
    ensure!(
        a.id == request.account
            && a.phone_id == task.phone_id
            && request.thread == task.thread_id
            && task.app.as_deref() == Some(request.script.app())
            && spec["serial"] == serial
            && spec["handle"] == a.handle,
        "手机或账号绑定已变更，请重新登记 SMA 任务"
    );
    Ok(request)
}

pub async fn drive(engine: &Arc<Engine>, task: &PhoneTask, serial: &str) -> Result<()> {
    let store = &engine.store;
    let job = binding(store, task, serial)?;
    let source = job.script.source(&sma_setup::root().join("script"))?;
    let rt = sma_setup::runtime()?;
    let held = engine.orch.takeover(&task.phone_id);
    ensure!(!held.is_held(), "用户正在接管这部手机");
    let mut session = TaskSession::begin(
        store,
        &task.id,
        job.script.app(),
        0.,
        crate::engine::BUDGET_TZ_MIN,
    )?;
    let (tx, _rx) = tokio::sync::mpsc::unbounded_channel();
    let control = session.control(tx);
    let stop = CancellationToken::new();
    let progress = |text: &str| {
        if let Err(e) = session.sma_step(text) {
            log::warn!("SMA 阶段写入失败：{e}");
        }
        crate::phone_task_cmds::refresh(&engine.bus, store, &task.id);
    };
    let watch = async {
        while !held.is_held() && !engine.stop.load(Ordering::SeqCst) {
            tokio::time::sleep(Duration::from_millis(100)).await;
        }
    };
    let result = {
        let run = runner::execute_with_agent(
            rt,
            &job,
            serial,
            &source,
            stop.clone(),
            true,
            Some(engine.agent.clone()),
            progress,
        );
        tokio::pin!(run);
        tokio::select! {
            biased;
            _=control=>{stop.cancel();run.await},
            _=watch=>{stop.cancel();run.await},
            r=&mut run=>r,
        }
    };
    let outcome = match result {
        Err(e) if e.is::<runner::CleanupFailed>() => Err(e),
        _ if stop.is_cancelled() => Ok(json!({"outcome":"aborted"})),
        Ok(summary) => Ok(json!({"outcome":"success","acceptedClaims":[summary]})),
        Err(e) => Err(e),
    };
    session.finish(outcome)
}

#[cfg(test)]
mod tests {
    use super::*;
    use loop_core::charter::{self, Charter, Where};
    #[test]
    fn rechecks_binding_and_charter_after_confirmation() {
        let store = Store::memory().unwrap();
        let account_id = store
            .add_platform_account("P1", "cn", "测试", "douyin")
            .unwrap();
        let thread = loop_core::chat::new_thread(&store, "sma", &[]).unwrap();
        let job = json!({"script":"douyin/douyin_comment","_thread":thread,"account":account_id,"phone":"P1","allow":["点赞","评论"],"params":{"target_url_list":"https://v.douyin.com/testlink/","comment_list":"好看"}});
        let id = phone_task::propose_sma(
            &store,
            &thread,
            "P1",
            "com.ss.android.ugc.aweme",
            "goal",
            "details",
            &json!({"job":job,"handle":"测试","serial":"P1"}),
        )
        .unwrap();
        let task = phone_task::get(&store, &id).unwrap();
        binding(&store, &task, "P1").unwrap();
        assert!(binding(&store, &task, "P2").is_err());
        let rule = charter::add(
            &store,
            &Charter {
                scope: Where::All,
                deny_buttons: vec!["点赞".into()],
                deny_words: vec![],
            },
        )
        .unwrap();
        assert!(
            binding(&store, &task, "P1")
                .unwrap_err()
                .to_string()
                .contains("公约")
        );
        charter::set_on(&store, &rule, false).unwrap();
        loop_core::manage::rename_account(&store, &account_id, "其他").unwrap();
        assert!(binding(&store, &task, "P1").is_err());
    }
}
