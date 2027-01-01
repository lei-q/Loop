//! 为对话提供可选脚本和参数提示。
use super::{catalog::Script, sma_setup};
use crate::phone_tools::PhoneHost;
use anyhow::{Result, ensure};
use loop_core::{Store, sma};
use serde_json::{Value, json};
use std::sync::LazyLock;

static SMA_DENIAL: LazyLock<regex::Regex> = LazyLock::new(|| {
    regex::Regex::new(r"(?i)(?:不用|不要用|别用|不走|不使用)\s*SMA|(?:without|no)\s+SMA")
        .expect("SMA denial expression is valid")
});

fn explicitly_declines_sma(text: &str) -> bool {
    SMA_DENIAL.is_match(text)
}

fn goal(text: &str, app: Option<&str>) -> Option<Script> {
    if explicitly_declines_sma(text) {
        None
    } else {
        sma::goal(text, app)
    }
}

fn check_ready(state: &Value, script: Script) -> Result<()> {
    ensure!(
        state["ready"] == true,
        "{}",
        sma_setup::environment_error(state)
    );
    ensure!(
        state["scripts"]
            .as_array()
            .is_some_and(|ids| ids.iter().any(|s| s == script.id())),
        "SMA 未加载脚本「{}」，请到「设置 → 设备与云机 → 查看环境」重新检查",
        script.title()
    );
    Ok(())
}

pub(crate) fn require_ready(script: Script) -> Result<()> {
    check_ready(&sma_setup::loop_sma_env_state(), script)
}

fn annotate_readiness(row: &mut Value, state: &Value, script: Script) {
    let result = check_ready(state, script);
    row["ready"] = json!(result.is_ok());
    if let Err(error) = result {
        row["unavailableReason"] = json!(error.to_string());
    }
}

pub(crate) fn hint(script: Script) -> Value {
    let state = sma_setup::loop_sma_env_state();
    let spec = script.spec();
    let chat = super::catalog::chat_spec(script);
    let mut hint = json!({"id":script,"app":spec.app,"title":spec.title,"intent":spec.intent,
        "needs":spec.needs,"gates":spec.gates,
        "media":spec.media,"fields":chat["fields"],"notes":chat["notes"]});
    annotate_readiness(&mut hint, &state, script);
    hint
}

/// Whether the user says the target page is already open. The SMA script still
/// verifies the page before acting, so this is only a handoff hint.
pub(crate) fn resume_current(text: &str) -> bool {
    let current = [
        "当前",
        "已经打开",
        "已打开",
        "现在打开",
        "这个帖子",
        "当前帖子",
        "当前笔记",
    ];
    let target = ["帖子", "笔记", "评论区", "评论"];
    current.iter().any(|word| text.contains(word)) && target.iter().any(|word| text.contains(word))
}

/// Older plugins search by substring. Intersect their actual inventory with
/// the approved catalog, using the same package matching as newer plugins.
pub(crate) async fn discover(name: &str, args: &Value) -> Result<Value> {
    if name == "sma_search" {
        let inventory = sma_setup::call(name, json!({})).await?;
        let ids = inventory["scripts"]
            .as_array()
            .ok_or_else(|| anyhow::anyhow!("SMA 未返回脚本目录"))?
            .iter()
            .filter_map(|s| s["id"].as_str())
            .collect::<std::collections::HashSet<_>>();
        let state = sma_setup::loop_sma_env_state();
        let mut scripts = super::catalog::search(
            args["platform"].as_str().unwrap_or(""),
            args["intent"].as_str().unwrap_or(""),
        );
        scripts.retain_mut(|row| {
            let Some(id) = row["id"].as_str().filter(|id| ids.contains(id)) else {
                return false;
            };
            let Some(script) = Script::find(id) else {
                return false;
            };
            annotate_readiness(row, &state, script);
            true
        });
        return Ok(json!({"scripts":scripts}));
    }
    let script = args["script"]
        .as_str()
        .and_then(Script::find)
        .ok_or_else(|| anyhow::anyhow!("脚本未登记或仅限人工处理"))?;
    let current = sma_setup::call(name, args.clone()).await?;
    let expected = json!(script.spec());
    for key in [
        "id", "app", "kind", "platform", "media", "needs", "gates", "fields", "sha256", "flow",
        "browse",
    ] {
        ensure!(
            current[key] == expected[key],
            "本机 SMA 脚本与已加载目录不一致，请刷新插件后核对 {key}"
        );
    }
    let mut result = super::catalog::chat_spec(script);
    annotate_readiness(&mut result, &sma_setup::loop_sma_env_state(), script);
    Ok(result)
}

fn timed_browse(script: Script) -> bool {
    script.is_browse()
        || matches!(
            script,
            Script::Keyword | Script::Like | Script::DouyinKeyword | Script::DouyinLike
        )
}

/// 查询持久化的用户原话，用来核对目标与内容。
pub(crate) fn original(store: &Store, tid: &str) -> Result<Option<(Script, String)>> {
    let input = loop_core::chat::recent_user_texts(store, tid)?;
    let Some(text) = input.first() else {
        return Ok(None);
    };
    // 识别对先前评论任务的补参。
    if let Some(prev) = input.get(1)
        && goal(prev, None) == Some(Script::Comment)
        && [
            "https://v.douyin.com/",
            "https://www.douyin.com/video/",
            "评论：",
            "评论内容：",
            "文案：",
        ]
        .iter()
        .any(|v| text.trim().starts_with(v))
    {
        let combined = format!("{prev}，{text}");
        if goal(&combined, None) == Some(Script::Comment) {
            return Ok(Some((Script::Comment, combined)));
        }
    }
    if let Some(script) = goal(text, None) {
        return Ok(Some((script, text.clone())));
    }
    // 单次浏览可能只写了 @账号 和时长。只使用固定话题的当前绑定，不能借用上轮的平台。
    if !repeating(text)
        && sma::duration(text).is_some()
        && let Some(owner) = loop_core::chat::memory_account(store, tid)?
    {
        let platform: String = store.conn().query_row(
            "SELECT platform FROM account WHERE id=?1 AND removed_at IS NULL",
            [owner],
            |row| row.get(0),
        )?;
        let app = loop_core::social::platform(&platform)?.package;
        if let Some(script) = goal(text, Some(&app)).filter(|s| timed_browse(*s)) {
            return Ok(Some((script, text.clone())));
        }
    }
    // A short answer can supply the missing daily time, never a new target or consent.
    static DAILY_TIME: std::sync::LazyLock<regex::Regex> = std::sync::LazyLock::new(|| {
        regex::Regex::new(r"^(?:每天|每日|每晚|每早)?(?:上午|下午|早上|晚上|中午)?\s*(?:\d{1,2}[:：]\d\d|[零一二两三四五六七八九十\d]{1,3}点(?:半|\d{1,2}分?)?)[。！!]?$").unwrap()
    });
    let daily = DAILY_TIME.is_match(text.trim());
    if let Some(prev) = input.get(1).filter(|s| repeating(s) && s.contains("养号"))
        && (daily || (sma::duration_only(text) && sma::duration(prev).is_none()))
    {
        let combined = format!("{prev}，{text}");
        if let Some(script) = warmup_route(store, tid, &combined)? {
            return Ok(Some((script, combined)));
        }
    }
    if repeating(text)
        && text.contains("养号")
        && let Some(script) = warmup_route(store, tid, text)?
    {
        return Ok(Some((script, text.clone())));
    }
    if sma::duration_only(text)
        && let Some(prev) = input.get(1)
        && let Some(script) = goal(prev, None).filter(|s| timed_browse(*s))
        && sma::duration(prev).is_none()
    {
        return Ok(Some((script, format!("{prev}，{text}"))));
    }
    Ok(None)
}

// Bind an unnamed platform only inside the account topic itself.
fn warmup_route(store: &Store, tid: &str, text: &str) -> Result<Option<Script>> {
    let script = if let Some(owner) = loop_core::chat::memory_account(store, tid)? {
        let platform: String =
            store
                .conn()
                .query_row("SELECT platform FROM account WHERE id=?1", [&owner], |r| {
                    r.get(0)
                })?;
        if platform != "xhs" {
            return Ok(None);
        }
        goal(text, Some(Script::Keyword.app()))
    } else {
        goal(text, None)
    };
    Ok(script.filter(|s| matches!(*s, Script::Browse | Script::Keyword)))
}

pub(crate) fn dispatch(host: &PhoneHost, name: &str, args: &Value) -> Result<Option<Value>> {
    dispatch_inner(host, name, args, false)
}

pub(crate) fn dispatch_standalone(host: &PhoneHost, args: &Value) -> Result<Option<Value>> {
    dispatch_inner(host, "run_sma", args, true)
}

fn dispatch_inner(
    host: &PhoneHost,
    name: &str,
    args: &Value,
    standalone: bool,
) -> Result<Option<Value>> {
    if name != "run_sma" {
        return Ok(None);
    }
    let original = match args["_thread"].as_str() {
        Some(tid) => original(&host.store, tid)?,
        None => None,
    };
    if let Some(tid) = args["_thread"].as_str()
        && loop_core::chat::recent_user_texts(&host.store, tid)?
            .into_iter()
            .any(|text| explicitly_declines_sma(&text))
    {
        return Err(anyhow::anyhow!(
            "用户明确要求不使用 SMA（例如“不用 SMA”或 “without SMA”），已拒绝 SMA 登记；请改用通用手机任务"
        ));
    }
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
    if matches!(requested, Script::Like | Script::DouyinLike) {
        // A search probability does not constrain which posts get double-tapped.
        static LIMITED: std::sync::LazyLock<regex::Regex> = std::sync::LazyLock::new(|| {
            regex::Regex::new(concat!(
                r"(?:只|仅)(?:给|对|赞|点)(?:相关|符合|匹配|命中|含有|带有)|相关.{0,12}(?:才|再|就|的).{0,6}(?:点|赞)|",
                r"(?:赞数?|获赞|点赞量)\s*(?:超过?|过|大于|至少|>=?|≥|达到)\s*\d|",
                r"\d+\s*(?:个赞以上|赞以上|以上的赞)|(?:点|赞)\s*[一二两三四五六七八九十0-9]+\s*(?:次|个赞|条)"
            )).unwrap()
        });
        let inputs = loop_core::chat::recent_user_texts(
            &host.store,
            args["_thread"].as_str().unwrap_or_default(),
        )?;
        let mut text = inputs.first().map_or("", String::as_str);
        if sma::duration_only(text)
            || matches!(text.trim(), "重跑" | "重试" | "再试一次" | "继续执行")
        {
            text = inputs.get(1).map_or(text, String::as_str);
        }
        if LIMITED.is_match(text) {
            return Ok(Some(
                json!({"error":"概率点赞无法保证内容相关、赞数门槛或指定次数。请保留原条件，逐条核验后再操作。",
                "code":"UNSUPPORTED_SCOPE","executed":false,"recoverable":true}),
            ));
        }
    }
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
        if timed_browse(script)
            && let Some(seconds) = sma::duration(&text)
        {
            ensure!(
                args["params"]["run_seconds"] == seconds,
                "请保留用户指定的浏览时长：{seconds} 秒"
            );
        }
    }
    Ok(Some(if standalone {
        super::propose_standalone(host, args)?
    } else {
        super::propose(host, args)?
    }))
}

pub(crate) fn plan_ready(plan: &loop_core::execution_plan::Confirmation) -> bool {
    hint(Script::Browse)["ready"] == true
        && (!plan.needs_keyword_script() || hint(Script::Keyword)["ready"] == true)
}

/// 保留已识别的浏览方式、日程和时长，不允许把定向浏览降级成首页纯浏览。
pub(crate) fn constrain_action(route: &Value, action: &mut Value) {
    let keyword = route["id"] == Script::Keyword.id();
    if (!keyword && route["intent"] != "browse")
        || !matches!(action["kind"].as_str(), Some("assign" | "plan"))
    {
        return;
    }
    let is_warmup =
        |step: &Value| step["skillId"] == "xhs.warmup" || step["skillId"] == sma::BROWSE_JOB;
    let targets_browse = if action["kind"] == "plan" {
        action["steps"]
            .as_array()
            .is_some_and(|steps| steps.iter().any(is_warmup))
    } else {
        is_warmup(action)
    };
    if !targets_browse {
        return;
    }
    if route["repeating"] != true
        || route["ready"] != true
        || (!keyword && route["id"] != Script::Browse.id())
    {
        *action = Value::Null;
        return;
    }
    let seconds = route["runSeconds"]
        .as_u64()
        .unwrap_or(sma::DEFAULT_SECONDS.into());
    let bind = |step: &mut Value| {
        if !is_warmup(step) {
            return true;
        }
        let detail = step["guidedDetail"].as_str().unwrap_or("").trim();
        if !(10..=1800).contains(&seconds)
            || step["schedule"] == "manual"
            || keyword == detail.is_empty()
            || (keyword && step["skillId"] != "xhs.warmup")
        {
            return false;
        }
        if !keyword {
            step["skillId"] = json!(sma::BROWSE_JOB);
        }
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
        if action["kind"] == "assign"
            || action["steps"]
                .as_array()
                .is_some_and(|s| s.iter().all(is_warmup))
        {
            let mode = if keyword {
                "关键词浏览"
            } else {
                "纯浏览"
            };
            action["label"] = json!(format!("安排 SMA {mode} · 每次 {seconds} 秒"));
        }
    } else {
        *action = Value::Null;
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn sma_readiness_explains_environment_and_script_failures() {
        let script = Script::Browse;
        for (state, reason) in [
            (
                json!({"ready":false,"phase":"error","stage":"driver","error":"驱动安装失败"}),
                "驱动安装失败",
            ),
            (
                json!({"ready":false,"phase":"checking"}),
                "正在检查运行环境",
            ),
            (json!({"ready":true,"scripts":[]}), "未加载脚本"),
        ] {
            let mut row = json!({});
            annotate_readiness(&mut row, &state, script);
            assert_eq!(row["ready"], false);
            assert!(row["unavailableReason"].as_str().unwrap().contains(reason));
            assert_eq!(
                row["unavailableReason"],
                check_ready(&state, script).unwrap_err().to_string()
            );
        }
        let mut row = json!({});
        annotate_readiness(
            &mut row,
            &json!({"ready":true,"scripts":[script.id()]}),
            script,
        );
        assert_eq!(row, json!({"ready":true}));
    }

    #[test]
    fn explicit_sma_denials_do_not_match_regular_goals() {
        for text in [
            "不用SMA，在小红书浏览60秒",
            "不要用 SMA，在小红书浏览60秒",
            "别用SMA，抖音刷一分钟",
            "不走 SMA，小红书纯浏览60秒",
            "不使用 SMA，在抖音刷一分钟",
            "without SMA, browse Xiaohongshu for 60 seconds",
            "no SMA, browse Xiaohongshu for 60 seconds",
        ] {
            assert!(explicitly_declines_sma(text), "{text}");
            assert_eq!(goal(text, None), None, "{text}");
        }
        for text in ["小红书浏览60秒", "不用点赞的小红书浏览60秒"] {
            assert!(!explicitly_declines_sma(text), "{text}");
            assert!(goal(text, None).is_some(), "{text}");
        }
    }

    #[test]
    fn dispatch_rejects_explicit_sma_denial_with_clear_error() -> Result<()> {
        let store = std::sync::Arc::new(Store::memory()?);
        let thread = loop_core::chat::new_thread(&store, "测试", &[])?;
        loop_core::chat::add_message(
            &store,
            &thread,
            "user",
            "不用SMA，在小红书浏览60秒",
            &Value::Null,
        )?;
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
        let error = dispatch(
            &host,
            "run_sma",
            &json!({"_thread":thread,"script":Script::Browse,"params":{"run_seconds":60}}),
        )
        .expect_err("explicit SMA denial must reject dispatch");
        let message = format!("{error:#}");
        assert!(message.contains("不使用 SMA"), "{message}");
        assert!(message.contains("通用手机任务"), "{message}");
        Ok(())
    }

    #[test]
    fn standalone_dispatch_also_rejects_explicit_sma_denial() -> Result<()> {
        let store = std::sync::Arc::new(Store::memory()?);
        let thread = loop_core::chat::new_thread(&store, "测试", &[])?;
        loop_core::chat::add_message(
            &store,
            &thread,
            "user",
            "no SMA, browse for 60 seconds",
            &Value::Null,
        )?;
        let orch = loop_core::orchestrator::Orchestrator::new(
            store.clone(),
            std::sync::Arc::new(crate::engine::AgentSlot::new(store.clone())),
            std::sync::Arc::new(|_| panic!("不能打开设备")),
            Default::default(),
        );
        let host = PhoneHost {
            store,
            orch,
            bus: crate::bus::EventBus::new(),
            skills: Default::default(),
            pending: Default::default(),
            files: Default::default(),
            mirrors: loop_device::scrcpy::SessionManager::new(Default::default()),
        };
        let error = dispatch_standalone(
            &host,
            &json!({"_thread":thread,"script":Script::Browse,"params":{"run_seconds":60}}),
        )
        .expect_err("explicit SMA denial must reject standalone dispatch");
        assert!(format!("{error:#}").contains("不使用 SMA"));
        Ok(())
    }

    #[test]
    fn account_topic_binds_browsing_without_platform_to_the_selected_account() -> Result<()> {
        let store = Store::memory()?;
        let account = store.add_platform_account("P1", "cn", "绵绵", "xhs")?;
        let tid = loop_core::chat::select_topic(&store, "", "浏览", Some(&account), None)?;
        let text = "@绵绵 浏览10 分钟";
        loop_core::chat::add_message(&store, &tid, "user", text, &Value::Null)?;
        assert_eq!(original(&store, &tid)?, Some((Script::Browse, text.into())));
        assert_eq!(sma::duration(text), Some(600));
        let general = loop_core::chat::new_thread(&store, "通用", &[])?;
        loop_core::chat::add_message(&store, &general, "user", "浏览10 分钟", &Value::Null)?;
        assert!(original(&store, &general)?.is_none());
        Ok(())
    }

    #[test]
    fn account_topic_keeps_the_direction_when_the_user_supplies_a_time() -> Result<()> {
        let store = Store::memory()?;
        let account = store.add_platform_account("P1", "cn", "甲", "xhs")?;
        let tid = loop_core::chat::select_topic(&store, "", "日常", Some(&account), None)?;
        for text in ["我要建立长期养号，方向是 AI 工具，每次三分钟", "每晚9点"]
        {
            loop_core::chat::add_message(&store, &tid, "user", text, &Value::Null)?;
            let (script, request) = original(&store, &tid)?.unwrap();
            assert_eq!(script, Script::Keyword);
            assert_eq!(sma::duration(&request), Some(180));
            assert!(request.contains("AI 工具"));
        }
        loop_core::chat::add_message(&store, &tid, "user", "不用了", &Value::Null)?;
        assert!(original(&store, &tid)?.is_none());
        Ok(())
    }

    #[test]
    fn recurring_directional_browsing_preserves_scope() {
        for text in ["长期养号", "每晚养号", "持续养号", "每月复盘"] {
            assert!(repeating(text));
        }
        for text in ["不用长期养号，只跑一次", "立即养号", "持续浏览三分钟"] {
            assert!(!repeating(text));
        }
        let text = "小红书长期养号，方向是 AI 工具，每晚九点浏览 90 秒";
        assert!(repeating(text));
        assert_eq!(sma::goal(text, None), Some(Script::Keyword));
        let route = json!({"id":Script::Keyword,"ready":true,"repeating":true,"runSeconds":90});
        let mut action = json!({"kind":"assign","skillId":"xhs.warmup","guidedDetail":"AI 工具","schedule":"at 21:00"});
        constrain_action(&route, &mut action);
        assert_eq!(action["runSeconds"], 90);
        assert_eq!(action["guidedDetail"], "AI 工具");
        assert_eq!(action["skillId"], "xhs.warmup");
        let mut wrong = json!({"kind":"assign","skillId":sma::BROWSE_JOB,"schedule":"at 21:00"});
        constrain_action(&route, &mut wrong);
        assert!(wrong.is_null());
        action["schedule"] = json!("manual");
        constrain_action(&route, &mut action);
        assert!(action.is_null());
    }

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
        add("抖音按关键词潮玩养号，不点赞");
        add("二十分钟");
        let (script, text) = original(&store, &t).unwrap().unwrap();
        assert_eq!(script, Script::DouyinKeyword);
        assert_eq!(sma::duration(&text), Some(1200));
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
        for script in [Script::Like, Script::DouyinLike] {
            loop_core::chat::add_message(
                &store,
                &thread,
                "user",
                "只给潮玩相关、赞过 100 的点一个",
                &Value::Null,
            )
            .unwrap();
            let args = json!({"_thread":thread,"script":script,"params":{"run_seconds":1200,"like_action_prob":15}});
            let denied = dispatch(&host, "run_sma", &args).unwrap().unwrap();
            assert_eq!(denied["executed"], false);
            assert_eq!(denied["code"], "UNSUPPORTED_SCOPE");
        }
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
    use std::sync::LazyLock;
    static NEGATED: LazyLock<regex::Regex> = LazyLock::new(|| {
        regex::Regex::new(r"(?:不用|不要|无需|取消|别)\s*(?:长期|持续|定期|定时|自动养号)").unwrap()
    });
    static REPEAT: LazyLock<regex::Regex> = LazyLock::new(|| {
        regex::Regex::new(r"每(?:早|晚|月|天|日|周|隔|个|小时|分钟|\s*\d)|定时|定期|自动养号|持续养号|持续运营|长期.{0,12}(?:养号|浏览|运营|养护)|(?:养号|浏览|运营|养护).{0,6}长期").unwrap()
    });
    let text = NEGATED.replace_all(text, "");
    REPEAT.is_match(&text)
}
