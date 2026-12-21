//! 命中信息不依赖环境；未安装也不能退回逐步操作。
use super::{catalog::Script, sma_setup};
use crate::phone_tools::PhoneHost;
use anyhow::{Result, ensure};
use loop_core::{Store, sma};
use serde_json::{Value, json};

pub(crate) fn hint(script: Script) -> Value {
    let state = sma_setup::loop_sma_env_state();
    let ready = state.ready() && state.scripts.iter().any(|s| s == script.id());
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
        "needs":spec.needs,"gates":spec.gates,"ready":ready,"required":true,
        "media":spec.media,"fields":fields})
}

pub(crate) fn redirect(script: Script) -> Value {
    let route = hint(script);
    let setup = route["ready"] != true;
    let note = if setup {
        "Loop 会自动准备 SMA 环境，请稍后重试，不能改用其他流程。"
    } else {
        "必须使用 run_sma；缺参数、账号或动作授权请先问用户，不要改用其他流程。"
    };
    json!({"sma":route,"needs_setup":setup,"error":format!("命中 SMA「{}」。{note}",script.title()),"next":[note]})
}

pub(crate) fn prepare(goal: &str, args: &Value) -> Option<Value> {
    if args.get("app").is_some_and(Value::is_null) {
        return None;
    }
    let script = sma::goal(goal, args["app"].as_str())?;
    let mut reply = redirect(script);
    reply.as_object_mut()?.remove("error");
    reply["targetApp"] = json!(script.app());
    reply["playbooks"] = json!([]);
    Some(reply)
}

/// 查询持久化的用户原话，而非模型提供的引用。重新措辞、research 或另一条技能不应绕过强制路由。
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
    let original = match args["_thread"].as_str() {
        Some(tid) => original(&host.store, tid)?,
        None => None,
    };
    // Saving a draft has no device side effects, including when the user requested a schedule.
    if name == "publish_post"
        && original
            .as_ref()
            .is_some_and(|(s, _)| s.is_publish() && s.platform() == "xhs")
    {
        return Ok(None);
    }
    if let Some((script, text)) = &original
        && repeating(text)
    {
        return Ok(Some(
            json!({"sma":hint(*script),"error":"这是重复任务，不得改成跑一次。纯浏览请安排日程，评论不能无人值守。"}),
        ));
    }
    if name == "run_sma" {
        let requested = args["script"]
            .as_str()
            .and_then(Script::find)
            .ok_or_else(|| anyhow::anyhow!("未登记的 SMA 脚本"))?;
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
        return Ok(Some(super::propose(host, args)?));
    }
    let app = args["app"].as_str();
    let goal = args["goal"].as_str().unwrap_or_default();
    let matched = original
        .as_ref()
        .map(|v| v.0)
        .or_else(|| sma::goal(goal, app));
    if name == "run_skill" && matched.is_none() {
        let params = &args["params"];
        match args["skill"].as_str() {
            Some("xhs.read_stats") => return Ok(Some(redirect(Script::Metrics))),
            Some("xhs.warmup") => {
                if let Some((script, _)) = sma::warmup(params) {
                    return Ok(Some(redirect(script)));
                }
            }
            _ => (),
        }
    }
    let warmup = name == "run_skill"
        && args["skill"] == "xhs.warmup"
        && sma::queued("xhs.warmup", args.get("params").unwrap_or(&json!({}))).is_some();
    let Some(script) = matched.or_else(|| warmup.then_some(Script::Browse)) else {
        return Ok(None);
    };
    // 旧工具永远不直接提交业务；未命中预选但由工具参数识别的目标，必须回到 run_sma 的授权检查。
    Ok(Some(redirect(script)))
}

/// 只有纯浏览的重复计划可变成定时动作；单次请求不接受模型额外附带的日程。
pub(crate) fn constrain_action(route: &Value, action: &mut Value) {
    if route["required"] != true || !matches!(action["kind"].as_str(), Some("assign" | "plan")) {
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
    fn recurring_actions_keep_duration_and_reject_unrelated_assignments() {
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
        assert!(wrong.is_null());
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
        let first = store
            .add_platform_account("P1", "cn", "甲", "douyin")
            .unwrap();
        let request = direct_browse(&store, "抖音刷一分钟", &[]).unwrap().unwrap();
        assert_eq!(request["script"], Script::DouyinBrowse.id());
        assert_eq!(request["account"], first);
    }

    #[test]
    fn kuaishou_browse_is_one_shot_and_uses_ks_account() {
        let store = Store::memory().unwrap();
        let account = store
            .add_platform_account("P1", "cn", "甲", "kuaishou")
            .unwrap();
        let request = direct_browse(&store, "快手刷一分钟", &[]).unwrap().unwrap();
        assert_eq!(request["script"], Script::KuaishouBrowse.id());
        assert_eq!(request["account"], account);
        assert_eq!(request["params"]["run_seconds"], 60);
        assert!(
            direct_browse(&store, "快手每天刷一分钟", &[])
                .unwrap()
                .is_none()
        );
    }

    #[test]
    fn bilibili_browse_is_one_shot_and_uses_bilibili_account() {
        let store = Store::memory().unwrap();
        let account = store
            .add_platform_account("P1", "cn", "甲", "bilibili")
            .unwrap();
        let request = direct_browse(&store, "B站刷一分钟", &[]).unwrap().unwrap();
        assert_eq!(request["script"], Script::BilibiliBrowse.id());
        assert_eq!(request["account"], account);
        assert_eq!(request["params"]["run_seconds"], 60);
        assert!(
            direct_browse(&store, "B站每天刷一分钟", &[])
                .unwrap()
                .is_none()
        );
    }

    #[test]
    fn weibo_browse_is_one_shot_and_uses_weibo_account() {
        let store = Store::memory().unwrap();
        let account = store
            .add_platform_account("P1", "cn", "甲", "weibo")
            .unwrap();
        let request = direct_browse(&store, "微博刷一分钟", &[]).unwrap().unwrap();
        assert_eq!(request["script"], Script::WeiboBrowse.id());
        assert_eq!(request["account"], account);
        assert_eq!(request["params"]["run_seconds"], 60);
        assert!(
            direct_browse(&store, "微博每天刷一分钟", &[])
                .unwrap()
                .is_none()
        );
    }

    #[test]
    fn direct_browse_does_not_guess_or_run_recurring_work_now() {
        let store = Store::memory().unwrap();
        let first = store.add_platform_account("P1", "cn", "甲", "xhs").unwrap();
        let goal = "在小红书浏览一分钟";
        let request = direct_browse(&store, goal, &[]).unwrap().unwrap();
        assert_eq!(request["account"], first);
        assert_eq!(request["params"]["run_seconds"], 60);
        for text in [
            "在小红书纯浏览",
            "每天在小红书浏览一分钟",
            "在小红书浏览一分钟并关注作者",
            "@乙 在小红书浏览一分钟",
        ] {
            assert!(direct_browse(&store, text, &[]).unwrap().is_none());
        }
        store.add_platform_account("P2", "cn", "乙", "xhs").unwrap();
        assert!(direct_browse(&store, goal, &[]).unwrap().is_none());
        let tagged = direct_browse(&store, goal, &[json!({"kind":"phone","id":"P2"})])
            .unwrap()
            .unwrap();
        assert_eq!(tagged["phone"], "P2");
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
            .unwrap()
            .unwrap();
            assert_eq!(reply["sma"]["id"], Script::Browse.id());
            assert_eq!(reply["needs_setup"], true);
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

    #[test]
    fn prepare_requires_sma_for_keywords_and_skips_foreground() {
        let value = prepare("小红书浏览60秒", &json!({})).unwrap();
        assert_eq!(value["sma"]["id"], Script::Browse.id());
        assert_eq!(value["sma"]["required"], true);
        assert_eq!(value["needs_setup"], true);
        assert_eq!(value["playbooks"], json!([]));
        assert_eq!(
            prepare("抖音作品评论", &json!({})).unwrap()["sma"]["gates"],
            json!(["点赞", "评论"])
        );
        assert!(prepare("抖音作品评论", &json!({"app":null})).is_none());
        assert_eq!(
            prepare("小红书搜美食养号", &json!({})).unwrap()["sma"]["id"],
            Script::Keyword.id()
        );
    }
}

/// 明确的一次性纯浏览无需等模型再选工具。其他情况由模型补参数，最终仍走 propose。
pub(crate) fn direct_browse(
    store: &Store,
    text: &str,
    mentions: &[Value],
) -> Result<Option<Value>> {
    let Some(script) = sma::goal(text, None).filter(|s| s.is_browse()) else {
        return Ok(None);
    };
    if repeating(text) || text.contains('@') && mentions.is_empty() {
        return Ok(None);
    }
    let Some(seconds) = sma::duration(text) else {
        return Ok(None);
    };
    let accounts: Vec<_> = loop_core::view::accounts(store)?
        .into_iter()
        .filter(|a| {
            a.platform == script.platform()
                && mentions.iter().all(|m| match m["kind"].as_str() {
                    Some("account") => m["id"] == a.id,
                    Some("phone") => m["id"] == a.phone_id,
                    _ => false,
                })
        })
        .collect();
    let [a] = accounts.as_slice() else {
        return Ok(None);
    };
    Ok(Some(
        json!({"script":script,"account":a.id,"phone":a.phone_id,"params":{"run_seconds":seconds}}),
    ))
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
