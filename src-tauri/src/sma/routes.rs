//! 为对话提供可选脚本提示，仅在选择插件后核对用户授权。
use super::{catalog::Script, sma_setup};
use crate::phone_tools::PhoneHost;
use anyhow::{Result, ensure};
use loop_core::{Store, sma};
use serde_json::{Value, json};

pub(crate) fn hint(script: Script) -> Value {
    let state = sma_setup::loop_sma_env_state();
    let ready = sma_setup::enabled()
        && state["ready"] == true
        && state["scripts"]
            .as_array()
            .is_some_and(|ids| ids.iter().any(|s| s == script.id()));
    let spec = script.spec();
    let fields = if script.is_publish()
        || script.is_browse()
        || spec.kind == "comment"
        || spec.kind == "send"
    {
        json!({})
    } else {
        spec.fields.clone()
    };
    json!({"id":script,"app":spec.app,"title":spec.title,"intent":spec.intent,
        "needs":spec.needs,"gates":spec.gates,"ready":ready,
        "media":spec.media,"fields":fields})
}

/// 查询持久化的用户原话，而非模型提供的引用。用来核对目标与内容。
pub(crate) fn original(store: &Store, tid: &str) -> Result<Option<(Script, String)>> {
    let input = loop_core::chat::recent_user_texts(store, tid)?;
    let Some(text) = input.first() else {
        return Ok(None);
    };
    // 缺链接、文案或点赞授权时，只允许明确的补参句延续原评论请求，不能从任意上一轮借授权。
    if let Some(prev) = input.get(1)
        && sma::goal(prev, None) == Some(Script::Comment)
        && [
            "https://v.douyin.com/",
            "https://www.douyin.com/video/",
            "评论：",
            "评论内容：",
            "文案：",
            "允许点赞",
            "可以点赞",
            "同意点赞",
        ]
        .iter()
        .any(|v| text.trim().starts_with(v))
    {
        let combined = format!("{prev}，{text}");
        if sma::goal(&combined, None) == Some(Script::Comment) {
            return Ok(Some((Script::Comment, combined)));
        }
    }
    if let Some(script) = sma::goal(text, None) {
        return Ok(Some((script, text.clone())));
    }
    if sma::duration_only(text)
        && let Some(prev) = input.get(1)
        && let Some(script) = sma::goal(prev, None).filter(|s| s.is_browse())
        && sma::duration(prev).is_none()
    {
        return Ok(Some((script, format!("{prev}，{text}"))));
    }
    Ok(None)
}

pub(crate) fn dispatch(host: &PhoneHost, name: &str, args: &Value) -> Result<Option<Value>> {
    if name != "run_sma" {
        return Ok(None);
    }
    let original = match args["_thread"].as_str() {
        Some(tid) => original(&host.store, tid)?,
        None => None,
    };
    if let Some((script, text)) = &original
        && repeating(text)
    {
        return Ok(Some(
            json!({"sma":hint(*script),"error":"这是重复任务，不得改成跑一次。纯浏览请安排日程，评论不能无人值守。"}),
        ));
    }
    let requested = args["script"]
        .as_str()
        .and_then(Script::find)
        .ok_or_else(|| anyhow::anyhow!("未登记的 SMA 脚本"))?;
    if requested.is_metrics() {
        let tid = args["_thread"].as_str().unwrap_or_default();
        let input = loop_core::chat::recent_user_texts(&host.store, tid)?;
        if let Some((script, scope)) = super::recovery::metrics_scope(
            &host.store,
            tid,
            input.first().map_or("", String::as_str),
        )? {
            ensure!(
                script == requested
                    && args["params"] == json!({"analyze_n_posts":scope["count"]})
                    && args["account"] == scope["account"]
                    && args["phone"] == scope["phone"],
                "请保留本次采集的账号、手机和作品数量"
            );
        }
    }
    if matches!(
        requested.spec().kind.as_str(),
        "comment" | "reply" | "dm" | "live_comment" | "send"
    ) {
        let said = match &original {
            Some((_, text)) => text.clone(),
            None => loop_core::chat::recent_user_texts(
                &host.store,
                args["_thread"].as_str().unwrap_or_default(),
            )?
            .into_iter()
            .next()
            .unwrap_or_default(),
        };
        for field in [
            "target_url_list",
            "target_url",
            "comment_list",
            "message_list",
            "user_name_list",
            "user_id_list",
            "dispatch_content",
            "text",
            "recipient",
            "content",
        ] {
            if let Some(value) = args["params"][field].as_str() {
                ensure!(
                    !value.is_empty() && said.contains(value),
                    "请使用原话中的目标与原文"
                );
            }
        }
    }
    if let Some((script, text)) = original {
        ensure!(
            args["script"] == script.id()
                || (script.is_publish()
                    && script.spec().media == "text"
                    && !text.contains("纯文字")
                    && !text.contains("只发文字")
                    && args["script"]
                        .as_str()
                        .and_then(Script::find)
                        .is_some_and(|s| s.is_publish() && s.app() == script.app())),
            "请按用户原意使用 {}",
            script.id()
        );
        if script.is_browse()
            && let Some(seconds) = sma::duration(&text)
        {
            ensure!(
                args["params"]["run_seconds"] == seconds,
                "请保留用户指定的浏览时长：{seconds} 秒"
            );
        }
    }
    Ok(Some(super::propose(host, args)?))
}

/// 只有纯浏览的重复计划可变成定时动作；单次请求不接受模型额外附带的日程。
pub(crate) fn constrain_action(route: &Value, action: &mut Value) {
    if route["intent"] != "browse" || !matches!(action["kind"].as_str(), Some("assign" | "plan")) {
        return;
    }
    let is_warmup = |step: &Value| step["skillId"] == "xhs.warmup";
    let targets_browse = if action["kind"] == "plan" {
        action["steps"]
            .as_array()
            .is_some_and(|steps| steps.iter().all(is_warmup))
    } else {
        is_warmup(action)
    };
    if !targets_browse {
        return;
    }
    // 只有小红书纯浏览有对应的日程技能；抖音浏览不能借用它。
    if route["repeating"] != true || route["ready"] != true || route["id"] != Script::Browse.id() {
        *action = Value::Null;
        return;
    }
    let seconds = route["runSeconds"]
        .as_u64()
        .unwrap_or(sma::DEFAULT_SECONDS.into());
    let bind = |step: &mut Value| {
        if step["skillId"] != "xhs.warmup" || !(10..=1800).contains(&seconds) {
            return false;
        }
        step["skillId"] = json!(sma::BROWSE_JOB);
        step["runSeconds"] = json!(seconds);
        true
    };
    let valid = if action["kind"] == "plan" {
        action["steps"]
            .as_array_mut()
            .is_some_and(|steps| !steps.is_empty() && steps.iter_mut().all(bind))
    } else {
        bind(action)
    };
    if valid {
        action["label"] = json!(format!("安排 SMA 纯浏览 · 每次 {seconds} 秒"));
    } else {
        *action = Value::Null;
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    #[test]
    fn recurring_actions_keep_duration_and_leave_other_skills_alone() {
        let mut route = hint(Script::Browse);
        route["ready"] = json!(true);
        route["runSeconds"] = json!(75);
        let assign = json!({"kind":"assign","skillId":"xhs.warmup","schedule":"every 3h"});
        let mut action = assign.clone();
        constrain_action(&route, &mut action);
        assert!(action.is_null());
        route["repeating"] = json!(true);
        let mut action = json!({"kind":"plan","steps":[assign,assign]});
        constrain_action(&route, &mut action);
        assert_eq!(action["steps"][1]["runSeconds"], 75);
        assert_eq!(action["steps"][0]["skillId"], sma::BROWSE_JOB);
        assert_eq!(action["steps"][0]["schedule"], "every 3h");
        let mut wrong = json!({"kind":"assign","skillId":"xhs.reply_comments"});
        constrain_action(&route, &mut wrong);
        assert_eq!(wrong["skillId"], "xhs.reply_comments");
    }

    #[test]
    fn only_duration_can_complete_an_unfinished_browse_goal() {
        let store = Store::memory().unwrap();
        let t = loop_core::chat::new_thread(&store, "sma", &[]).unwrap();
        let add = |text| {
            loop_core::chat::add_message(&store, &t, "user", text, &Value::Null).unwrap();
        };
        add("小红书纯浏览");
        add("一分钟");
        let (script, text) = original(&store, &t).unwrap().unwrap();
        assert_eq!(script, Script::Browse);
        assert_eq!(sma::duration(&text), Some(60));
        add("给抖音视频点赞并评论「好看」");
        add("https://v.douyin.com/abcd/");
        let (script, text) = original(&store, &t).unwrap().unwrap();
        assert_eq!(script, Script::Comment);
        assert!(text.contains("好看"));
        add("在抖音看一分钟");
        assert!(original(&store, &t).unwrap().is_none());
        add("小红书纯浏览60秒");
        add("90秒");
        assert!(original(&store, &t).unwrap().is_none());
    }

    #[test]
    fn douyin_browse_is_routed_but_never_scheduled_or_confused_with_comment() {
        let store = Store::memory().unwrap();
        let t = loop_core::chat::new_thread(&store, "sma", &[]).unwrap();
        let add = |text| {
            loop_core::chat::add_message(&store, &t, "user", text, &Value::Null).unwrap();
        };
        add("抖音刷一分钟，不点赞不关注");
        let (script, text) = original(&store, &t).unwrap().unwrap();
        assert_eq!(script, Script::DouyinBrowse);
        assert_eq!(sma::duration(&text), Some(60));
        add("抖音纯浏览");
        add("两分钟");
        let (script, _) = original(&store, &t).unwrap().unwrap();
        assert_eq!(script, Script::DouyinBrowse);
        let mut route = hint(Script::DouyinBrowse);
        route["ready"] = json!(true);
        route["repeating"] = json!(true);
        let mut action = json!({"kind":"assign","skillId":"xhs.warmup","schedule":"every 3h"});
        constrain_action(&route, &mut action);
        assert!(action.is_null());
    }

    #[test]
    fn original_request_wins_even_when_model_rewrites_it() {
        let store = std::sync::Arc::new(Store::memory().unwrap());
        let thread = loop_core::chat::new_thread(&store, "测试", &[]).unwrap();
        loop_core::chat::add_message(&store, &thread, "user", "在小红书浏览60秒", &Value::Null)
            .unwrap();
        let orch = loop_core::orchestrator::Orchestrator::new(
            store.clone(),
            std::sync::Arc::new(crate::engine::AgentSlot::new(store.clone())),
            std::sync::Arc::new(|_| panic!("不能打开设备")),
            Default::default(),
        );
        let host = PhoneHost {
            store: store.clone(),
            orch,
            bus: crate::bus::EventBus::new(),
            skills: Default::default(),
            pending: Default::default(),
            files: Default::default(),
            mirrors: loop_device::scrcpy::SessionManager::new(Default::default()),
        };
        for name in ["phone_task", "run_skill", "publish_post"] {
            let reply = dispatch(
                &host,
                name,
                &json!({"_thread":thread,"goal":"打开应用","research":true,"skill":"mine.custom"}),
            )
            .unwrap();
            assert!(reply.is_none());
        }
        assert!(
            dispatch(
                &host,
                "run_sma",
                &json!({"_thread":thread,"script":Script::Browse,"params":{"run_seconds":20}})
            )
            .is_err()
        );
        assert!(
            loop_core::phone_task::in_thread(&store, &thread)
                .unwrap()
                .is_empty()
        );
        loop_core::chat::add_message(&store, &thread, "user", "在抖音搜猫咪", &Value::Null)
            .unwrap();
        assert!(
            dispatch(
                &host,
                "phone_task",
                &json!({"_thread":thread,"goal":"在抖音搜猫咪"})
            )
            .unwrap()
            .is_none()
        );
    }
}

pub(crate) fn repeating(text: &str) -> bool {
    [
        "每天",
        "每日",
        "每周",
        "每隔",
        "定时",
        "定期",
        "每个",
        "每小时",
        "每分钟",
    ]
    .iter()
    .any(|s| text.contains(s))
        || text
            .split('每')
            .skip(1)
            .any(|s| s.trim_start().starts_with(|c: char| c.is_ascii_digit()))
}
