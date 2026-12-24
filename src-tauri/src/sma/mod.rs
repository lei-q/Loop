mod business;
pub(crate) use sma_mcp::catalog;
pub(crate) mod recovery;
pub(crate) mod routes;
mod runner;
pub(crate) mod scheduled;
pub(crate) mod spec;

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
        (a.platform == r.script.platform()
            || (r.script.spec().kind == "send"
                && loop_core::social::platform(&a.platform).is_ok_and(|p| p.package == r.app())))
            && (a.id == r.account
                || a.handle.trim_start_matches('@') == r.account.trim_start_matches('@'))
    });
    let a = matched
        .next()
        .context("未找到该平台的绑定账号，请从 list_accounts 选择账号 ID")?;
    ensure!(matched.next().is_none(), "有多个同名账号，请指定账号 ID");
    ensure!(
        !matches!(a.status.as_str(), "paused" | "bad" | "need"),
        "请检查账号状态和登录"
    );
    let mut buttons = r.allow.clone();
    if r.allow.iter().any(|w| w == "修改资料" || w == "修改权限") {
        buttons.extend(["保存".into(), "确认".into()]);
    }
    if r.script.is_publish() {
        buttons.extend([
            "发笔记".into(),
            "发表".into(),
            "发布笔记".into(),
            "提交".into(),
        ]);
    }
    if r.allow.iter().any(|w| w == "评论") {
        buttons.extend(["发送".into(), "发表".into()]);
    }
    if r.allow.iter().any(|w| w == "点赞") {
        buttons.push("赞".into());
    }
    for button in buttons {
        if let Some((_, reason)) =
            loop_core::charter::refuses_button(store, &button, Some(r.app()))?
        {
            anyhow::bail!("SMA 已被公约阻止：{reason}");
        }
    }
    if !r.allow.is_empty() {
        let params = serde_json::to_value(&r.params)?;
        for word in loop_core::charter::words_for(store, &a.id)? {
            ensure!(
                !params
                    .as_object()
                    .unwrap()
                    .values()
                    .filter_map(Value::as_str)
                    .any(|v| v.contains(&word)),
                "内容包含账号公约禁用的词"
            );
        }
    }
    if let Some(phone) = &r.phone {
        ensure!(
            loop_core::assistant::resolve_phone(store, phone)?.id == a.phone_id,
            "手机与账号绑定不一致"
        );
    }
    Ok(a)
}

/// 先登记，回复落库后再按本次委托执行或等待用户决定。
pub fn propose(host: &PhoneHost, args: &Value) -> Result<Value> {
    propose_inner(host, args, None, false)
}

fn propose_inner(
    host: &PhoneHost,
    args: &Value,
    previous: Option<&str>,
    standalone: bool,
) -> Result<Value> {
    ensure!(sma_setup::for_chat(), "请先启用 SMA 插件的对话权限");
    let mut input = args.clone();
    let automatic = input.as_object_mut().and_then(|a| a.remove("_execute")) == Some(json!(true))
        && !standalone && previous.is_none();
    let (mut r, files) = business::proposal(host, &input)?;
    let hashes = business::fingerprints(&files)?;
    let a = account(&host.store, &r)?;
    ensure!(
        loop_core::chat::memory_account(&host.store, &r.thread)?.is_none_or(|id| id == a.id),
        "任务账号与当前话题不符，请另开话题"
    );
    let p = loop_core::assistant::resolve_phone(&host.store, &a.phone_id)?;
    ensure!(
        p.id == a.phone_id && catalog::safe_serial(&p.serial),
        "手机绑定无效"
    );
    crate::phone_tools::check_phone_in(&host.store, &host.orch, &p.id)?;
    if routes::hint(r.script)["ready"] != true {
        return Ok(json!({"error":"请在设置中安装、启用或检查 SMA 插件。","needs_setup":true}));
    }
    r.account = a.id;
    r.phone = Some(p.id.clone());
    let goal = format!("SMA · {} · {}", r.script.title(), a.handle);
    let mut details = format!(
        "手机：{}，请确认当前登录账号是 {}。\n{}\n缺少手机辅助组件时，Loop 会在启动任务时自动安装。",
        p.name,
        a.handle,
        r.details()
    );
    if !files.is_empty() {
        details.push_str("\n按顺序发布附件：");
        for path in &files {
            details.push_str(&format!(
                "\n{}",
                path.file_name().unwrap_or_default().to_string_lossy()
            ));
        }
    } else if r.script.id() == "xhs/base/xhs_text_publisher" {
        details.push_str("\n使用小红书「写文字」生成文字卡片，正文也会显示在卡片上。");
    }
    let mut pending = host.pending.lock().unwrap();
    if let Some(old_id) = previous {
        ensure!(
            phone_task::latest_in(&host.store, &r.thread)?
                .is_some_and(|t| t.id == old_id && t.retry_metrics),
            "任务状态已更新，请查看最新卡片"
        );
    }
    if r.script.is_metrics() {
        let busy: bool = host.store.conn().query_row(
            "SELECT EXISTS(SELECT 1 FROM errand WHERE thread_id=?1 AND phone_id=?2 AND status IN ('asking','running','need_you','paused'))",
            [&r.thread, &p.id], |row| row.get(0))?;
        ensure!(!busy, "当前手机还有待确认或执行中的任务，请先查看原任务卡");
    }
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
        r.app(),
        &goal,
        &details,
        &json!({"job":r,"serial":p.serial,"handle":a.handle,"files":files,"hashes":hashes,"automatic":automatic}),
    )?;
    if standalone {
        // A click on the failed card does not participate in another chat turn's pending queue.
        let attach = || -> Result<()> {
            let x = phone_task::get(&host.store, &id)?;
            let mid = loop_core::chat::add_message(
                &host.store,
                &r.thread,
                "loop",
                recovery::REVIEW,
                &crate::loop_cmds::task_card(&x),
            )?;
            phone_task::attach_message(&host.store, &id, &mid)
        };
        if let Err(error) = attach() {
            let _ = phone_task::stop(&host.store, &id);
            return Err(error);
        }
    } else {
        mine.push(id.clone());
    }
    if automatic {
        return Ok(json!({"ok":true,"errandId":id,"status":"queued","note":"已登记，回复后执行。"}));
    }
    Ok(
        json!({"ok":true,"errandId":id,"status":"asking","note":"只登记了 SMA 确认卡，用户点确认执行后才开始。不要再调用其他手机工具。"}),
    )
}

fn binding(store: &Store, task: &PhoneTask, serial: &str) -> Result<Request> {
    let spec: Value = serde_json::from_str(task.brief.as_deref().context("缺少 SMA 参数")?)?;
    let mut request: Request = serde_json::from_value(spec["job"].clone())?;
    request.validate()?;
    let a = account(store, &request)?;
    ensure!(
        a.id == request.account
            && a.phone_id == task.phone_id
            && request.thread == task.thread_id
            && task.app.as_deref() == Some(request.app())
            && spec["serial"] == serial
            && spec["handle"] == a.handle,
        "手机或账号绑定已变更，请重新登记 SMA 任务"
    );
    request.expected_handle = a.handle;
    Ok(request)
}

pub async fn drive(engine: &Arc<Engine>, task: &PhoneTask, serial: &str) -> Result<()> {
    let store = &engine.store;
    let job = binding(store, task, serial)?;
    let held = engine.orch.takeover(&task.phone_id);
    ensure!(!held.is_held(), "用户正在接管这部手机");
    ensure!(sma_setup::enabled(), "SMA 插件未启用");
    if task.origin == "chat" && job.script.is_publish() && job.script.spec().media != "text" {
        let spec: Value = serde_json::from_str(task.brief.as_deref().context("缺少发布信息")?)?;
        let files: Vec<std::path::PathBuf> = serde_json::from_value(spec["files"].clone())?;
        let folder = job.params.business["folder_name"]
            .as_str()
            .context("缺少相册")?;
        ensure!(
            files.len()
                == job.params.business["images_nums"]
                    .as_u64()
                    .unwrap_or_default() as usize
                && spec["hashes"] == json!(business::fingerprints(&files)?),
            "附件已变化，请重新确认"
        );
        let device = loop_device::device::Device::new(serial.to_owned(), engine.mirrors.clone());
        device
            .push_media(&format!("/sdcard/Pictures/{folder}"), &files)
            .await?;
        ensure!(
            spec["hashes"] == json!(business::fingerprints(&files)?),
            "上传期间附件有变化，请重新确认"
        );
        binding(store, task, serial)?;
    }

    ensure!(!held.is_held(), "用户正在接管这部手机");
    let mut session =
        TaskSession::begin(store, &task.id, job.app(), 0., crate::engine::BUDGET_TZ_MIN)?;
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
            &task.id,
            &job,
            serial,
            stop.clone(),
            task.origin == "chat",
            Some(engine.agent.clone()),
            || {
                binding(store, task, serial)?;
                let current = loop_core::assistant::resolve_phone(store, &task.phone_id)?;
                ensure!(
                    current.serial == serial
                        && !held.is_held()
                        && !engine.stop.load(Ordering::SeqCst),
                    "手机已变化或被接管"
                );
                Ok(())
            },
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
        Err(e) if e.is::<runner::Cancelled>() => Ok(json!({"outcome":"aborted"})),
        Ok(output) => business::save_snapshot(store, &output, session.run_id())
            .map(|_| json!({"outcome":"success","acceptedClaims":[output.summary]})),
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
