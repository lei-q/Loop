//! The host's command table: every command the UI can run, by name, with who may run it.
//!
//! The desktop UI reaches the engine through Tauri (`invoke`), the phone through the relay
//! (doc/MOBILE.md). Both end up here, so there is one command surface and one place that decides
//! what a phone may do. A command that is not in this table does not exist for the phone.
//!
//! Migrating a command: split its `#[tauri::command]` into a thin wrapper plus a plain
//! `fn x_impl(state: &AppState, ..)` (see `loop_cmds::today_impl`), then add one `cmd!` line below
//! with an explicit `Remote` level. There is no default level on purpose.

use crate::commands::AppState;
use crate::takeover::Client;
use serde::{Serialize, de::DeserializeOwned};
use serde_json::Value;
use std::{future::Future, pin::Pin, sync::LazyLock};

/// What a phone may do with a command.
#[derive(Clone, Copy, PartialEq, Eq, Debug)]
pub enum Remote {
    /// Run it.
    Allow,
    /// Run it only after the user passed Face ID / fingerprint on the phone.
    Confirm,
    /// Computer only: the phone shows 「请在电脑上完成」. (No migrated command uses it yet.)
    #[allow(dead_code)]
    Deny,
}

/// Who is calling.
#[derive(Clone, Copy, PartialEq, Eq, Debug)]
pub enum Origin {
    /// This app's own window.
    Local,
    /// A paired phone (built by the relay link, which is not wired in yet). `confirmed` is set by the relay link once the phone proved a biometric check.
    #[allow(dead_code)]
    Remote { confirmed: bool },
}

type Fut = Pin<Box<dyn Future<Output = Result<Value, String>> + Send>>;

pub struct Cmd {
    pub name: &'static str,
    pub remote: Remote,
    run: fn(AppState, Client, Value) -> Fut,
}

fn ok<T: Serialize>(r: Result<T, String>) -> Result<Value, String> {
    r.and_then(|v| serde_json::to_value(v).map_err(|e| format!("{e}")))
}

fn parse<T: DeserializeOwned>(args: Value) -> Result<T, String> {
    // A missing `args` and `{}` both mean「no arguments」.
    let args = if args.is_null() {
        Value::Object(Default::default())
    } else {
        args
    };
    serde_json::from_value(args).map_err(|e| format!("bad arguments: {e}"))
}

/// `cmd!("loop_x", Allow, |h| expr)` or `cmd!("loop_x", Allow, |h, a { field: Type, .. }| expr)`.
/// Fields are the camelCase JSON keys the UI already sends, written in snake_case.
macro_rules! cmd {
    ($name:literal, $lvl:ident, |$h:ident| $body:expr) => {
        Cmd { name: $name, remote: Remote::$lvl, run: |$h, _who, _a| Box::pin(async move { ok($body) }) }
    };
    ($name:literal, $lvl:ident, |$h:ident, $a:ident { $($f:ident : $t:ty),* $(,)? }| $body:expr) => {
        Cmd {
            name: $name,
            remote: Remote::$lvl,
            run: |$h, _who, args| {
                Box::pin(async move {
                    #[derive(serde::Deserialize)]
                    #[serde(rename_all = "camelCase")]
                    struct A { $($f: $t),* }
                    let $a: A = parse(args)?;
                    ok($body)
                })
            },
        }
    };
    // The same, for a command that needs to know which screen asked (`who`).
    ($name:literal, $lvl:ident, |$h:ident, $who:ident, $a:ident { $($f:ident : $t:ty),* $(,)? }| $body:expr) => {
        Cmd {
            name: $name,
            remote: Remote::$lvl,
            run: |$h, $who, args| {
                Box::pin(async move {
                    #[derive(serde::Deserialize)]
                    #[serde(rename_all = "camelCase")]
                    struct A { $($f: $t),* }
                    let $a: A = parse(args)?;
                    ok($body)
                })
            },
        }
    };
}

use crate::cycle_cmds as cy;
use crate::loop_cmds as c;
use crate::phone_task_cmds as phone_task;
use crate::{account_cmds, ext_cmds, memory_cmds, settings_cmds};

static TABLE: LazyLock<Vec<Cmd>> = LazyLock::new(|| {
    vec![
        // 今天
        cmd!(
            "loop_cycle_act",
            Allow,
            |h,
             a {
                 change: loop_core::cycle::Change,
             }| cy::act(&h, a.change)
        ),
        cmd!(
            "loop_cycle_plan",
            Confirm,
            |h,
             a {
                 settings: cy::Settings,
             }| cy::plan(&h, a.settings).await
        ),
        cmd!(
            "loop_cycle_upload",
            Allow,
            |h,
             a {
                 part: loop_core::cycle::media::Chunk,
             }| cy::upload(&h, a.part).await
        ),
        cmd!(
            "loop_cycle_preview",
            Allow,
            |h,
             a {
                 id: String,
                 index: usize,
             }| cy::preview(&h, a.id, a.index).await
        ),
        cmd!(
            "loop_cycle_generate",
            Confirm,
            |h,
             a {
                 id: String,
                 revision: i64,
             }| cy::generate(&h, a.id, a.revision).await
        ),
        cmd!("loop_cycle_schedule", Confirm, |h, a {id:String,revision:i64,at:Option<i64>}| cy::schedule(&h,a.id,a.revision,a.at).await),
        cmd!(
            "loop_desktop_bookmark",
            Allow,
            |h,
             a {
                 id: String,
                 mark: bool,
             }| c::desktop_bookmark_impl(&h, a.id, a.mark)
        ),
        cmd!("loop_today", Allow, |h| c::today_impl(&h)),
        cmd!("loop_phones", Allow, |h| c::phones_impl(&h)),
        cmd!("loop_accounts", Allow, |h| c::accounts_impl(&h)),
        cmd!(
            "loop_set_account_topic",
            Allow,
            |h,
             a {
                 account_id: String,
                 topic: String,
             }| { c::set_account_topic_impl(&h, a.account_id, a.topic).await }
        ),
        cmd!(
            "loop_account",
            Allow,
            |h, a { id: String }| c::account_impl(&h, a.id)
        ),
        // 草稿 / 需要你: sending speaks as the user, so a phone must confirm it.
        cmd!("loop_send_draft", Confirm, |h, a { id: String, text: Option<String>, reviewed: Option<loop_core::memory::ReviewedDraft> }| c::send_draft_impl(&h, a.id, a.text, a.reviewed)),
        cmd!("loop_drop_draft", Allow, |h, a { id: String, reason: Option<String>, reviewed: Option<loop_core::memory::ReviewedDraft> }| c::drop_draft_impl(&h, a.id, a.reason, a.reviewed)),
        cmd!(
            "loop_close_ask",
            Allow,
            |h,
             a {
                 id: String,
                 done: bool,
             }| c::close_ask_impl(&h, a.id, a.done)
        ),
        // 接管
        cmd!(
            "loop_takeover",
            Allow,
            |h,
             who,
             a {
                 phone_id: String,
                 take: bool,
             }| c::takeover_impl(&h, a.phone_id, a.take, &who)
        ),
        cmd!(
            "loop_takeover_steal",
            Allow,
            |h, who, a { phone_id: String }| c::takeover_steal_impl(&h, a.phone_id, &who)
        ),
        cmd!(
            "loop_takeover_holders",
            Allow,
            |h| c::takeover_holders_impl(&h)
        ),
        // 看画面: the offer goes in, the answer comes out; video and touch then go peer to peer. A phone confirms first.
        cmd!(
            "loop_rtc_open",
            Confirm,
            |h,
             who,
             a {
                 phone_id: String,
                 offer: String,
             }| crate::live::open_impl(&h, a.phone_id, a.offer, &who).await
        ),
        // The STUN / TURN servers (with credentials made for this phone) to build its connection with.
        cmd!(
            "loop_rtc_ice",
            Allow,
            |h, who, _a {}| crate::live::ice_impl(&h, &who)
        ),
        cmd!("loop_rtc_close", Allow, |h, who, _a {}| {
            crate::live::close_impl(&h, &who)
        }),
        cmd!("loop_takeover_state", Allow, |h| c::takeover_state_impl(&h)),
        // 对话
        cmd!("loop_threads", Allow, |h| c::threads_impl(&h)),
        cmd!("loop_projects", Allow, |h| c::projects_impl(&h)),
        cmd!(
            "loop_project_create",
            Allow,
            |h,
             a {
                 name: String,
                 description: String,
             }| c::project_create_impl(&h, a.name, a.description)
        ),
        cmd!(
            "loop_project_update",
            Allow,
            |h,
             a {
                 id: String,
                 name: String,
                 description: String,
             }| c::project_update_impl(&h, a.id, a.name, a.description)
        ),
        cmd!("loop_project_delete", Allow, |h, a { id: String }| {
            c::project_delete_impl(&h, a.id)
        }),
        cmd!("loop_thread_project", Allow, |h, a { thread_id: String, project_id: Option<String> }| c::thread_project_impl(&h, a.thread_id, a.project_id)),
        cmd!(
            "loop_thread_flag",
            Allow,
            |h,
             a {
                 thread_id: String,
                 flag: String,
                 value: bool,
             }| c::thread_flag_impl(&h, a.thread_id, a.flag, a.value)
        ),
        cmd!("loop_messages", Allow, |h, a { thread_id: String }| {
            c::messages_impl(&h, a.thread_id)
        }),
        // ---- 对话 and 交代的事 (needs the event bus) ----
        cmd!(
            "loop_chat_queue_action",
            Allow,
            |h,
             a {
                 thread_id: String,
                 key: String,
                 action: crate::chat_queue::Action,
             }| h.engine.chats.queue.change(&a.thread_id, &a.key, a.action)
        ),
        cmd!("loop_chat", Allow, |h, a { thread_id: String, project_id: Option<String>, text: String, mentions: Option<Vec<c::Mention>>, skills: Option<Vec<String>>, files: Option<Vec<String>>, stream_key: Option<String>, thinking: Option<String> }| c::chat_impl(&h, a.thread_id, a.project_id, a.text, a.mentions, a.skills, a.files, a.stream_key, a.thinking, None).await),
        cmd!(
            "loop_exchange_mobile",
            Allow,
            |_h,
             who,
             a {
                 op: String,
                 data: Value,
             }| crate::exchange::mobile_request(&who, &a.op, a.data).await
        ),
        cmd!("loop_chat_upload", Allow, |h, who, a { thread_id: String, project_id: Option<String>, text: String, mentions: Option<Vec<c::Mention>>, skills: Option<Vec<String>>, uploads: Vec<c::ChatUpload>, stream_key: Option<String>, thinking: Option<String> }| c::chat_upload_impl(&h, &who.id, a.thread_id, a.project_id, a.text, a.mentions, a.skills, a.uploads, a.stream_key, a.thinking).await),
        cmd!("loop_chat_inflight", Allow, |h, a { thread_id: String }| {
            c::chat_inflight_impl(&h, a.thread_id)
        }),
        cmd!("loop_errands", Allow, |h, a { thread_id: String }| {
            phone_task::errands_impl(&h, a.thread_id)
        }),
        cmd!("loop_thread_plan", Allow, |h, a { thread_id: String }| {
            phone_task::thread_plan_impl(&h, a.thread_id).await
        }),
        cmd!("loop_errand_start", Allow, |h, a { message_id: String }| {
            phone_task::errand_start_impl(&h, a.message_id)
        }),
        cmd!(
            "loop_errand_answer",
            Allow,
            |h,
             a {
                 id: String,
                 text: String,
             }| phone_task::errand_answer_impl(&h, a.id, a.text)
        ),
        cmd!(
            "loop_decide",
            Allow,
            |h,
             a {
                 ask_id: String,
                 thread_id: String,
                 text: String,
             }| {
                crate::phone_decision::decide_impl(&h, a.ask_id, a.thread_id, a.text).await
            }
        ),
        cmd!("loop_errand_continue", Allow, |h, a { id: String }| {
            phone_task::errand_continue_impl(&h, a.id)
        }),
        cmd!("loop_errand_stop", Allow, |h, a { id: String }| {
            phone_task::errand_stop_impl(&h, a.id)
        }),
        cmd!("loop_errand_save_skill", Allow, |h, a { id: String, message_id: Option<String> }| phone_task::errand_save_skill_impl(&h, a.id, a.message_id).await),
        // Answering a tool's approval card: 「始终允许」 is saved for good, so a phone confirms first.
        cmd!(
            "loop_ext_approve",
            Confirm,
            |h,
             a {
                 id: String,
                 decision: String,
             }| ext_cmds::ext_approve_impl(&h, a.id, a.decision)
        ),
        // ---- memory_cmds ----
        cmd!("loop_memory_policy", Allow, |h, a { change: Option<loop_core::memory::LearningPolicy> }| {
            loop_core::memory::configure_learning(&h.engine.store, a.change).map_err(|e| e.to_string())
        }),
        cmd!("loop_memories", Allow, |h, a { scopes: Vec<String>, statuses: Vec<String> }| memory_cmds::memories_impl(&h, a.scopes, a.statuses).await),
        cmd!("loop_memory_add", Allow, |h, a { scope: String, kind: String, text: String, valid_until: Option<String> }| memory_cmds::memory_add_impl(&h, a.scope, a.kind, a.text, a.valid_until).await),
        cmd!(
            "loop_memory_update",
            Allow,
            |h,
             a {
                 id: String,
                 text: String,
             }| memory_cmds::memory_update_impl(&h, a.id, a.text)
        ),
        cmd!("loop_memory_confirm", Allow, |h, a { id: String }| {
            memory_cmds::memory_confirm_impl(&h, a.id)
        }),
        cmd!("loop_memory_reject", Allow, |h, a { id: String }| {
            memory_cmds::memory_reject_impl(&h, a.id)
        }),
        cmd!("loop_memory_history", Allow, |h, a { id: String }| {
            memory_cmds::memory_history_impl(&h, a.id)
        }),
        cmd!("loop_dream_latest", Allow, |h| {
            memory_cmds::dream_latest_impl(&h)
        }),
        cmd!("loop_dream_undo", Allow, |h, a { id: String }| {
            memory_cmds::dream_undo_impl(&h, a.id)
        }),
        cmd!("loop_dream_now", Confirm, |h| memory_cmds::dream_now_impl(
            &h
        )
        .await),
        // ---- settings_cmds ----
        cmd!("loop_settings", Allow, |h| settings_cmds::settings_impl(&h)),
        cmd!("loop_cloud_status", Allow, |h| {
            settings_cmds::cloud_status_impl(&h)
        }),
        cmd!("loop_set_harness", Confirm, |h, a { harness: String }| {
            settings_cmds::set_harness_impl(&h, a.harness)
        }),
        // Lets a task on the phone reach out to the web: from the phone it needs the same yes as the model and the engine.
        cmd!(
            "loop_set_web_research",
            Confirm,
            |h, a { enabled: bool }| settings_cmds::set_web_research_impl(&h, a.enabled)
        ),
        cmd!(
            "loop_save_model",
            Confirm,
            |h,
             a {
                 cap: String,
                 route: loop_core::settings::Route,
                 provider: crate::settings_cmds::ProviderInput,
             }| settings_cmds::save_model_impl(&h, a.cap, a.route, a.provider)
        ),
        cmd!("loop_list_models", Confirm, |h, a { provider_id: String, base_url: String, protocol: String, api_key: Option<String> }| settings_cmds::list_models_impl(&h, a.provider_id, a.base_url, a.protocol, a.api_key).await),
        // ---- ext_cmds ----
        cmd!("loop_skills_all", Allow, |h, a { summary_only: Option<bool> }| ext_cmds::skills_all_impl(&h, a.summary_only)),
        cmd!(
            "loop_skill_set_enabled",
            Allow,
            |_h,
             a {
                 id: String,
                 enabled: bool,
             }| ext_cmds::skill_set_enabled_impl(a.id, a.enabled)
        ),
        cmd!("loop_mcp_list", Allow, |h| ext_cmds::mcp_list_impl(&h)
            .await),
        cmd!("loop_mcp_parse", Allow, |_h, a { text: String }| {
            ext_cmds::mcp_parse_impl(a.text)
        }),
        cmd!(
            "loop_mcp_set_enabled",
            Allow,
            |h,
             a {
                 name: String,
                 enabled: bool,
             }| ext_cmds::mcp_set_enabled_impl(&h, a.name, a.enabled).await
        ),
        cmd!(
            "loop_mcp_set_scope",
            Allow,
            |h,
             a {
                 name: String,
                 scope: String,
                 on: bool,
             }| ext_cmds::mcp_set_scope_impl(&h, a.name, a.scope, a.on).await
        ),
        cmd!("loop_mcp_test", Allow, |h, a { name: String }| {
            ext_cmds::mcp_test_impl(&h, a.name).await
        }),
        cmd!("loop_mcp_restart", Allow, |h, a { name: String }| {
            ext_cmds::mcp_restart_impl(&h, a.name).await
        }),
        cmd!(
            "loop_permission_remove",
            Allow,
            |h,
             a {
                 server: String,
                 tool: String,
             }| ext_cmds::permission_remove_impl(&h, a.server, a.tool)
        ),
        cmd!("loop_audit_tail", Allow, |h, a { n: Option<usize> }| ext_cmds::audit_tail_impl(&h, a.n)),
        cmd!("loop_plugins_list", Allow, |h| ext_cmds::plugins_list_impl(
            &h
        )
        .await),
        cmd!(
            "loop_plugin_set_enabled",
            Allow,
            |h,
             a {
                 id: String,
                 enabled: bool,
             }| ext_cmds::plugin_set_enabled_impl(&h, a.id, a.enabled).await
        ),
        cmd!(
            "loop_plugin_set_chat",
            Allow,
            |h,
             a {
                 id: String,
                 on: bool,
             }| ext_cmds::plugin_set_chat_impl(&h, a.id, a.on)
        ),
        cmd!(
            "loop_plugin_set_errand",
            Allow,
            |h,
             a {
                 id: String,
                 on: bool,
             }| ext_cmds::plugin_set_errand_impl(&h, a.id, a.on)
        ),
        cmd!("loop_hooks_list", Allow, |h| ext_cmds::hooks_list_impl(&h)),
        cmd!(
            "loop_hook_set_enabled",
            Allow,
            |h,
             a {
                 id: String,
                 enabled: bool,
             }| ext_cmds::hook_set_enabled_impl(&h, a.id, a.enabled)
        ),
        cmd!("loop_skill_delete", Confirm, |h, a { id: String }| {
            ext_cmds::skill_delete_impl(&h, a.id)
        }),
        cmd!("loop_mcp_remove", Confirm, |h, a { name: String }| {
            ext_cmds::mcp_remove_impl(&h, a.name).await
        }),
        cmd!("loop_mcp_approve", Confirm, |h, a { name: String }| {
            ext_cmds::mcp_approve_impl(&h, a.name)
        }),
        cmd!(
            "loop_mcp_set_tool_level",
            Confirm,
            |h,
             a {
                 name: String,
                 tool: String,
                 level: String,
             }| ext_cmds::mcp_set_tool_level_impl(&h, a.name, a.tool, a.level)
        ),
        cmd!("loop_audit_clear", Confirm, |h| ext_cmds::audit_clear_impl(
            &h
        )),
        cmd!("loop_plugin_approve", Confirm, |h, a { id: String }| {
            ext_cmds::plugin_approve_impl(&h, a.id)
        }),
        cmd!("loop_plugin_remove", Confirm, |h, a { id: String }| {
            ext_cmds::plugin_remove_impl(&h, a.id).await
        }),
        cmd!("loop_hook_remove", Confirm, |h, a { id: String }| {
            ext_cmds::hook_remove_impl(&h, a.id)
        }),
        cmd!("loop_hook_approve", Confirm, |h, a { id: String }| {
            ext_cmds::hook_approve_impl(&h, a.id)
        }),
        // ---- account_cmds ----
        cmd!("loop_me", Allow, |h| account_cmds::me_impl(&h)),
        cmd!("loop_account_documents", Allow, |h| {
            account_cmds::account_documents_impl(&h).await
        }),
        cmd!("loop_credits", Allow, |h| account_cmds::credits_impl(&h)
            .await),
        cmd!("loop_credit_ledger", Allow, |h, a { limit: Option<u32> }| account_cmds::credit_ledger_impl(&h, a.limit).await),
        cmd!("loop_checkin_enabled", Allow, |h| {
            account_cmds::checkin_enabled_impl(&h).await
        }),
        cmd!("loop_checkin", Allow, |h| account_cmds::checkin_impl(&h)
            .await),
        cmd!("loop_recharge_options", Allow, |h| {
            account_cmds::recharge_options_impl(&h).await
        }),
        cmd!("loop_recharge_close", Allow, |h, a { id: String }| {
            account_cmds::recharge_close_impl(&h, a.id).await
        }),
        cmd!("loop_recharge_orders", Allow, |h| {
            account_cmds::recharge_orders_impl(&h).await
        }),
        cmd!(
            "loop_recharge",
            Confirm,
            |h,
             a {
                 credits: i64,
                 channel: String,
             }| account_cmds::recharge_impl(&h, a.credits, a.channel).await
        ),
        // ---- loop_cmds ----
        cmd!("loop_skill_titles", Allow, |_h| Ok::<_, String>(
            c::skill_titles_impl()
        )),
        // ---- second batch (generated from the level lists; edit freely) ----
        cmd!("loop_phone_runs", Allow, |h, a { phone_id: Option<String>, since: i64 }| c::phone_runs_impl(&h, a.phone_id, a.since)),
        cmd!(
            "loop_trace",
            Allow,
            |h, a { run_id: String }| c::trace_impl(&h, a.run_id)
        ),
        cmd!("loop_step_shot", Allow, |h, a { path: String }| {
            c::step_shot_impl(&h, a.path)
        }),
        cmd!("loop_health", Allow, |h, a { days: f64 }| c::health_impl(
            &h, a.days
        )),
        cmd!("loop_spaces", Allow, |h| c::spaces_impl(&h)),
        cmd!("loop_skills", Allow, |h, a { space: String }| {
            c::skills_impl(&h, a.space)
        }),
        cmd!("loop_live", Allow, |h| c::live_impl(&h)),
        cmd!("loop_posts", Allow, |h| c::posts_impl(&h)),
        cmd!("loop_calendar", Allow, |h, a { from: i64 }| {
            c::calendar_impl(&h, a.from)
        }),
        cmd!("loop_billing", Allow, |h| c::billing_impl(&h)),
        cmd!("loop_routines", Allow, |h| c::routines_impl(&h)),
        cmd!("loop_apply_routines", Confirm, |h, a {changes: Vec<loop_core::routines::Change>}| c::apply_routines_impl(&h, a.changes)),
        cmd!("loop_assigned", Allow, |h, a { account_id: Option<String>, phone_id: Option<String> }| c::assigned_impl(&h, a.account_id, a.phone_id)),
        cmd!("loop_chat_skills", Allow, |h| c::chat_skills_impl(&h)),
        cmd!("loop_chat_thinking", Allow, |h| c::chat_thinking_impl(&h)
            .await),
        cmd!("loop_phone_info", Allow, |h, a { phone_id: String }| {
            c::phone_info_impl(&h, a.phone_id).await
        }),
        cmd!("loop_phone_apps", Allow, |h, a { phone_id: String }| {
            c::phone_apps_impl(&h, a.phone_id).await
        }),
        cmd!(
            "loop_phone_ls",
            Allow,
            |h,
             a {
                 phone_id: String,
                 path: String,
             }| c::phone_ls_impl(&h, a.phone_id, a.path).await
        ),
        cmd!("loop_transfers", Allow, |h, a { phone_id: Option<String>, limit: Option<usize> }| c::transfers_impl(&h, a.phone_id, a.limit)),
        cmd!("loop_usage", Allow, |h| c::usage_impl(&h).await),
        cmd!("loop_cloud_ticket", Allow, |h, a { phone_code: String }| {
            c::cloud_ticket_impl(&h, a.phone_code).await
        }),
        cmd!(
            "loop_footprint",
            Allow,
            |h,
             a {
                 kind: String,
                 id: String,
             }| c::footprint_impl(&h, a.kind, a.id)
        ),
        cmd!("loop_diagnose", Allow, |h, a { serial: String }| {
            c::diagnose_impl(&h, a.serial).await
        }),
        cmd!("loop_delete_memory", Allow, |h, a { id: String }| {
            c::delete_memory_impl(&h, a.id)
        }),
        cmd!(
            "loop_add_memory",
            Allow,
            |h,
             a {
                 account_id: String,
                 kind: String,
                 text: String,
             }| c::add_memory_impl(&h, a.account_id, a.kind, a.text)
        ),
        cmd!(
            "loop_flag_step",
            Allow,
            |h,
             a {
                 run_id: String,
                 seq: u32,
                 reason: String,
                 note: String,
             }| c::flag_step_impl(&h, a.run_id, a.seq, a.reason, a.note)
        ),
        cmd!(
            "loop_set_account_goal",
            Allow,
            |h,
             a {
                 account_id: String,
                 goal: String,
             }| c::set_account_goal_impl(&h, a.account_id, a.goal)
        ),
        cmd!("loop_set_persona", Allow, |h, a { account_id: String, name: String, voice: String, rules: Vec<String>, bio: Option<String>, goal: Option<String> }| c::set_persona_impl(&h, a.account_id, a.name, a.voice, a.rules, a.bio, a.goal)),
        cmd!("loop_change_persona_links", Allow, |h, a { account_id: String, persona_id: String, changes: Vec<(String, String)> }| c::change_persona_links_impl(&h, a.account_id, a.persona_id, a.changes)),
        cmd!(
            "loop_assign_persona",
            Allow,
            |h,
             a {
                 account_id: String,
                 persona_id: String,
             }| c::assign_persona_impl(&h, a.account_id, a.persona_id)
        ),
        cmd!(
            "loop_rename_phone",
            Allow,
            |h,
             a {
                 phone_id: String,
                 name: String,
             }| c::rename_phone_impl(&h, a.phone_id, a.name)
        ),
        cmd!(
            "loop_rename_account",
            Allow,
            |h,
             a {
                 account_id: String,
                 handle: String,
             }| c::rename_account_impl(&h, a.account_id, a.handle)
        ),
        cmd!(
            "loop_set_space",
            Allow,
            |h,
             a {
                 id: String,
                 on: bool,
             }| c::set_space_impl(&h, a.id, a.on)
        ),
        cmd!(
            "loop_set_quality",
            Allow,
            |h,
             a {
                 phone_id: String,
                 quality: String,
             }| c::set_quality_impl(&h, a.phone_id, a.quality)
        ),
        cmd!("loop_cancel_post", Allow, |h, a { content_id: String }| {
            c::cancel_post_impl(&h, a.content_id)
        }),
        cmd!(
            "loop_hold_run",
            Allow,
            |h,
             a {
                 run_id: String,
                 held: bool,
             }| c::hold_run_impl(&h, a.run_id, a.held)
        ),
        cmd!("loop_cancel_run", Allow, |h, a { run_id: String }| {
            c::cancel_run_impl(&h, a.run_id)
        }),
        cmd!(
            "loop_delay_run",
            Allow,
            |h,
             a {
                 run_id: String,
                 at: i64,
             }| c::delay_run_impl(&h, a.run_id, a.at)
        ),
        cmd!(
            "loop_set_job_enabled",
            Allow,
            |h,
             a {
                 job_id: String,
                 enabled: bool,
             }| c::set_job_enabled_impl(&h, a.job_id, a.enabled)
        ),
        cmd!(
            "loop_set_job_schedule",
            Allow,
            |h,
             a {
                 job_id: String,
                 schedule: String,
             }| c::set_job_schedule_impl(&h, a.job_id, a.schedule)
        ),
        cmd!("loop_run_job", Allow, |h, a { job_id: String }| {
            c::run_job_impl(&h, a.job_id)
        }),
        cmd!("loop_run_skill_now", Allow, |h, a { skill_id: String, phone_id: String, account_id: Option<String>, params: Option<Value> }| c::run_skill_now_impl(&h, a.skill_id, a.phone_id, a.account_id, a.params)),
        cmd!(
            "loop_plan_run",
            Allow,
            |h,
             a {
                 account_id: String,
                 skill_id: String,
                 at: i64,
             }| c::plan_run_impl(&h, a.account_id, a.skill_id, a.at)
        ),
        cmd!("loop_assign", Allow, |h, a { account_id: String, skill_id: String, schedule: String, trust: Option<String>, params: Value, now: bool }| c::assign_impl(&h, a.account_id, a.skill_id, a.schedule, a.trust, a.params, a.now)),
        cmd!(
            "loop_resume_account",
            Allow,
            |h, a { account_id: String }| c::resume_account_impl(&h, a.account_id)
        ),
        cmd!("loop_new_thread", Allow, |h, a { title: String, refs: Vec<String> }| c::new_thread_impl(&h, a.title, a.refs)),
        cmd!(
            "loop_merge_threads",
            Confirm,
            |h,
             a {
                 source: String,
                 target: String,
             }| { c::merge_threads_impl(&h, a.source, a.target) }
        ),
        cmd!("loop_delete_thread", Allow, |h, a { thread_id: String }| {
            c::delete_thread_impl(&h, a.thread_id)
        }),
        cmd!(
            "loop_confirm_plan",
            Confirm,
            |h,
             a {
                 plan: loop_core::execution_plan::Confirmation,
             }| c::confirm_plan_impl(&h, a.plan).await
        ),
        cmd!("loop_action_done", Allow, |h, a { message_id: String }| {
            c::action_done_impl(&h, a.message_id)
        }),
        cmd!(
            "loop_chat_undo",
            Allow,
            |h,
             a {
                 message_id: String,
                 index: usize,
             }| c::chat_undo_impl(&h, a.message_id, a.index)
        ),
        cmd!("loop_transfer_cancel", Allow, |h, a { id: String }| {
            c::transfer_cancel_impl(&h, a.id)
        }),
        cmd!("loop_transfer_clear", Allow, |h, a { phone_id: Option<String> }| c::transfer_clear_impl(&h, a.phone_id)),
        cmd!("loop_new_post", Deny, |h, a { account_id: String, brief: String, files: Vec<String> }| c::new_post_impl(&h, a.account_id, a.brief, a.files).await),
        cmd!("loop_phone_power", Allow, |h, a { serial: String, long: Option<bool> }| c::phone_power_impl(&h, a.serial, a.long).await),
        cmd!("loop_confirm_post", Confirm, |h, a { draft_id: String, title: Option<String>, body: Option<String>, at: Option<i64> }| c::confirm_post_impl(&h, a.draft_id, a.title, a.body, a.at).await),
        cmd!("loop_set_reply_rules", Confirm, |h, a { job_id: String, rules: Vec<loop_core::tasks::ReplyRule> }| {
            loop_core::tasks::set_reply_rules(&h.engine.store, &a.job_id, a.rules).map_err(|e| e.to_string())
        }),
        cmd!(
            "loop_set_trust",
            Confirm,
            |h,
             a {
                 job_id: String,
                 trust: String,
             }| c::set_trust_impl(&h, a.job_id, a.trust)
        ),
        cmd!(
            "loop_patch_set",
            Confirm,
            |h,
             a {
                 id: String,
                 status: String,
             }| c::patch_set_impl(&h, a.id, a.status)
        ),
        cmd!("loop_delete_job", Confirm, |h, a { job_id: String }| {
            c::delete_job_impl(&h, a.job_id)
        }),
        cmd!("loop_delete_skill", Confirm, |h, a { skill_id: String }| {
            c::delete_skill_impl(&h, a.skill_id)
        }),
        cmd!(
            "loop_remove_account",
            Confirm,
            |h,
             a {
                 account_id: String,
                 purge: bool,
             }| c::remove_account_impl(&h, a.account_id, a.purge)
        ),
        cmd!(
            "loop_remove_phone",
            Confirm,
            |h,
             a {
                 phone_id: String,
                 purge: bool,
             }| c::remove_phone_impl(&h, a.phone_id, a.purge).await
        ),
        cmd!(
            "loop_set_budget",
            Confirm,
            |h,
             a {
                 budget: loop_core::billing::Budget,
             }| c::set_budget_impl(&h, a.budget).await
        ),
        cmd!("loop_add_account", Confirm, |h, a { serial: String, region: String, handle: String, persona: String, voice: String, rules: Vec<String>, platform: Option<String>, persona_id: Option<String>, defer_routines: Option<bool> }| c::add_account_impl(&h, a.serial, a.region, a.handle, a.persona, a.voice, a.rules, a.platform, a.persona_id, a.defer_routines)),
        cmd!(
            "loop_refresh_account_profile",
            Allow,
            |h, a { account_id: String }| c::refresh_account_profile_impl(&h, a.account_id)
        ),
        cmd!(
            "loop_add_phone",
            Confirm,
            |h,
             a {
                 serial: String,
                 region: String,
                 name: String,
             }| c::add_phone_impl(&h, a.serial, a.region, a.name).await
        ),
        cmd!(
            "loop_add_cloud_phone",
            Confirm,
            |h,
             a {
                 phone_code: String,
                 region: String,
                 name: String,
             }| c::add_cloud_phone_impl(&h, a.phone_code, a.region, a.name).await
        ),
        cmd!(
            "loop_close_cloud_phone",
            Confirm,
            |h, a { phone_code: String }| c::close_cloud_phone_impl(&h, a.phone_code).await
        ),
        cmd!("loop_set_phone_proxy", Confirm, |h, a { phone_id: String, host: Option<String>, port: Option<u16> }| c::set_phone_proxy_impl(&h, a.phone_id, a.host, a.port).await),
        cmd!(
            "loop_uninstall_app",
            Confirm,
            |h,
             a {
                 phone_id: String,
                 package: String,
             }| c::uninstall_app_impl(&h, a.phone_id, a.package).await
        ),
        cmd!("loop_reboot_phone", Confirm, |h, a { phone_id: String }| {
            c::reboot_phone_impl(&h, a.phone_id).await
        }),
        cmd!(
            "loop_clip_to_phone",
            Confirm,
            |h,
             a {
                 serial: String,
                 text: String,
                 paste: bool,
             }| c::clip_to_phone_impl(&h, a.serial, a.text, a.paste).await
        ),
        cmd!(
            "loop_clip_from_phone",
            Confirm,
            |h,
             a {
                 serial: String,
                 press_copy: bool,
             }| c::clip_from_phone_impl(&h, a.serial, a.press_copy).await
        ),
        cmd!("loop_restart_agent", Confirm, |h| c::restart_agent_impl(&h)
            .await),
        cmd!("loop_test_vision", Confirm, |h| c::test_vision_impl(&h)
            .await),
        cmd!(
            "loop_install_apk",
            Deny,
            |h,
             a {
                 phone_id: String,
                 path: String,
             }| c::install_apk_impl(&h, a.phone_id, a.path).await
        ),
        cmd!("loop_files_to_phone", Deny, |h, a { serial: String, files: Vec<String> }| c::files_to_phone_impl(&h, a.serial, a.files).await),
        cmd!("loop_transfer_send", Deny, |h, a { phone_id: String, files: Vec<String> }| c::transfer_send_impl(&h, a.phone_id, a.files).await),
        cmd!("loop_audio", Deny, |h, a { serial: Option<String> }| c::audio_impl(&h, a.serial).await),
        cmd!("loop_audio_state", Deny, |h| c::audio_state_impl(&h)),
    ]
});

pub fn find(name: &str) -> Option<&'static Cmd> {
    TABLE.iter().find(|c| c.name == name)
}

/// May `origin` run `cmd`? Errors are short codes the phone UI turns into words:
/// `host-only:<cmd>` (do it on the computer), `confirm-required:<cmd>` (ask for Face ID first).
pub fn authorize(origin: Origin, cmd: &Cmd) -> Result<(), String> {
    match (origin, cmd.remote) {
        (Origin::Local, _) | (Origin::Remote { .. }, Remote::Allow) => Ok(()),
        (Origin::Remote { .. }, Remote::Deny) => Err(format!("host-only:{}", cmd.name)),
        (Origin::Remote { confirmed: true }, Remote::Confirm) => Ok(()),
        (Origin::Remote { confirmed: false }, Remote::Confirm) => {
            Err(format!("confirm-required:{}", cmd.name))
        }
    }
}

/// Arguments that name files on the computer. A phone may not send them (it uploads through a
/// staging folder instead, doc/MOBILE.md), or it could make the computer read any file it names.
fn host_path_args(cmd: &str) -> &'static [&'static str] {
    match cmd {
        "loop_chat" => &["files"],
        _ => &[],
    }
}

/// A phone sending a computer path: `host-only:<cmd>.<arg>`.
pub fn check_args(origin: Origin, cmd: &str, args: &Value) -> Result<(), String> {
    if matches!(origin, Origin::Local) {
        return Ok(());
    }
    for arg in host_path_args(cmd) {
        let present = match &args[*arg] {
            Value::Null => false,
            Value::Array(a) => !a.is_empty(),
            Value::String(s) => !s.is_empty(),
            _ => true,
        };
        if present {
            return Err(format!("host-only:{cmd}.{arg}"));
        }
    }
    Ok(())
}

/// Run a command by name, for the screen `who` (this window, or a paired phone). A name that is not in the table is refused for a phone
/// (`unavailable:<cmd>`) and reported as unknown for the local window.
pub async fn call(
    host: AppState,
    who: Client,
    origin: Origin,
    name: &str,
    args: Value,
) -> Result<Value, String> {
    let Some(cmd) = find(name) else {
        return Err(match origin {
            Origin::Local => format!("unknown command: {name}"),
            Origin::Remote { .. } => format!("unavailable:{name}"),
        });
    };
    authorize(origin, cmd)?;
    check_args(origin, name, &args)?;
    (cmd.run)(host, who, args).await
}

/// The Tauri entry point for the desktop window: same table, full rights.
#[tauri::command]
pub async fn loop_rpc(
    state: tauri::State<'_, AppState>,
    cmd: String,
    args: Option<Value>,
) -> Result<Value, String> {
    call(
        state.inner().clone(),
        Client::desktop(),
        Origin::Local,
        &cmd,
        args.unwrap_or(Value::Null),
    )
    .await
}

#[cfg(test)]
mod tests {
    use super::*;

    const REMOTE: Origin = Origin::Remote { confirmed: false };

    #[test]
    fn names_are_unique_and_namespaced() {
        let mut seen = std::collections::HashSet::new();
        for c in TABLE.iter() {
            assert!(c.name.starts_with("loop_"), "{}", c.name);
            assert!(seen.insert(c.name), "duplicate {}", c.name);
        }
        assert!(!TABLE.is_empty());
    }

    #[test]
    fn a_command_not_in_the_table_is_refused_for_a_phone() {
        // Not migrated (or host-only by nature): the phone cannot reach it.
        for name in [
            "loop_adb_install",
            "loop_sma_env_state",
            "loop_sma_env_check",
            "loop_sma_env_install",
            "loop_sma_env_cancel",
            "loop_sma_env_use",
            "loop_update_now",
            "definitely_not_a_command",
            "",
            // Adding something the computer will run, or reading the computer's files and secrets.
            "loop_mcp_save",
            "loop_hook_save",
            "loop_import_scan",
            "loop_import_commit",
            "loop_skill_install_preview",
            "loop_skill_install_commit",
            "loop_plugin_install_commit",
            "loop_set_cloud_keys",
            "loop_login",
            "loop_remember_login_credentials",
            "loop_logout",
            // A phone must never pair, approve or remove phones.
            "loop_mobile_status",
            "loop_pair_start",
            "loop_pair_cancel",
            "loop_pair_pending",
            "loop_pair_answer",
            "loop_paired_devices",
            "loop_pair_revoke",
        ] {
            assert!(find(name).is_none(), "{name} must not be in the table");
        }
    }

    #[test]
    fn deny_is_refused_for_a_phone_and_allowed_locally() {
        let c = Cmd {
            name: "loop_x",
            remote: Remote::Deny,
            run: |_, _, _| Box::pin(async { Ok(Value::Null) }),
        };
        assert_eq!(authorize(REMOTE, &c), Err("host-only:loop_x".into()));
        assert_eq!(
            authorize(Origin::Remote { confirmed: true }, &c),
            Err("host-only:loop_x".into())
        );
        assert_eq!(authorize(Origin::Local, &c), Ok(()));
    }

    #[test]
    fn confirm_needs_the_biometric_proof_from_a_phone() {
        let c = find("loop_send_draft").expect("registered");
        assert_eq!(c.remote, Remote::Confirm);
        assert_eq!(
            authorize(REMOTE, c),
            Err("confirm-required:loop_send_draft".into())
        );
        assert_eq!(authorize(Origin::Remote { confirmed: true }, c), Ok(()));
        assert_eq!(authorize(Origin::Local, c), Ok(()));
    }

    fn level(name: &str) -> Remote {
        find(name)
            .unwrap_or_else(|| panic!("{name} is not registered"))
            .remote
    }

    #[test]
    fn commands_that_take_computer_paths_or_use_computer_hardware_are_deny() {
        // A phone must never name a file on the computer; uploads get their own staged path later.
        for n in [
            "loop_install_apk",
            "loop_files_to_phone",
            "loop_transfer_send",
            "loop_audio",
            "loop_audio_state",
        ] {
            assert_eq!(level(n), Remote::Deny, "{n}");
            assert_eq!(
                authorize(Origin::Remote { confirmed: true }, find(n).unwrap()),
                Err(format!("host-only:{n}"))
            );
        }
    }

    #[test]
    fn publishing_spending_deleting_and_changing_autonomy_need_a_biometric_check() {
        for n in [
            "loop_send_draft",
            "loop_confirm_post",
            "loop_cycle_generate",
            "loop_cycle_schedule",
            "loop_cycle_plan",
            "loop_apply_routines",
            "loop_set_trust",
            "loop_set_reply_rules",
            "loop_patch_set",
            "loop_set_budget",
            "loop_delete_job",
            "loop_delete_skill",
            "loop_remove_account",
            "loop_remove_phone",
            "loop_uninstall_app",
            "loop_reboot_phone",
            "loop_set_phone_proxy",
            "loop_clip_from_phone",
            "loop_clip_to_phone",
            // Money, the model and its keys, what programs may run, and wiping the record of what they did.
            "loop_recharge",
            "loop_set_harness",
            "loop_set_web_research",
            "loop_save_model",
            "loop_list_models",
            "loop_dream_now",
            "loop_mcp_approve",
            "loop_mcp_set_tool_level",
            "loop_mcp_remove",
            "loop_plugin_approve",
            "loop_plugin_remove",
            "loop_hook_approve",
            "loop_hook_remove",
            "loop_audit_clear",
            "loop_skill_delete",
            "loop_merge_threads",
            // A rule that stops tasks and replies, and switching one off.
        ] {
            assert_eq!(level(n), Remote::Confirm, "{n}");
        }
    }

    #[test]
    fn nothing_that_can_destroy_or_publish_is_plain_allow() {
        // Catch a future `cmd!(.., Allow, ..)` on a verb that should have asked first.
        for c in TABLE.iter().filter(|c| c.remote == Remote::Allow) {
            assert_ne!(c.name, "loop_recharge", "paying is Confirm");
            for bad in [
                "remove_",
                "delete_job",
                "delete_skill",
                "uninstall",
                "reboot",
                "install_",
                "budget",
                "trust",
                "confirm_post",
                "send_draft",
                "proxy",
                "clip_",
                "approve",
                "audit_clear",
                "save_model",
                "harness",
            ] {
                assert!(
                    !c.name.contains(bad),
                    "{} is Allow but looks sensitive ({bad})",
                    c.name
                );
            }
        }
    }

    #[test]
    fn a_phone_cannot_name_files_on_the_computer() {
        assert_eq!(level("loop_new_post"), Remote::Deny);
        assert!(serde_json::from_value::<loop_core::cycle::media::Chunk>(serde_json::json!({
            "id":"w","revision":1,"offset":0,"size":4,"name":"photo.jpg","data":"YWJjZA==","path":"C:/file"
        })).is_err());
        let with_files =
            serde_json::json!({ "threadId": "t", "text": "hi", "files": ["/etc/passwd"] });
        let no_files = serde_json::json!({ "threadId": "t", "text": "hi", "files": [] });
        let missing = serde_json::json!({ "threadId": "t", "text": "hi" });
        assert_eq!(
            check_args(REMOTE, "loop_chat", &with_files),
            Err("host-only:loop_chat.files".into())
        );
        assert_eq!(
            check_args(Origin::Remote { confirmed: true }, "loop_chat", &with_files),
            Err("host-only:loop_chat.files".into())
        );
        assert_eq!(check_args(REMOTE, "loop_chat", &no_files), Ok(()));
        assert_eq!(check_args(REMOTE, "loop_chat", &missing), Ok(()));
        // The computer's own window may attach its own files.
        assert_eq!(check_args(Origin::Local, "loop_chat", &with_files), Ok(()));
    }

    #[test]
    fn chat_and_errand_commands_are_registered() {
        for n in [
            "loop_chat",
            "loop_chat_inflight",
            "loop_errands",
            "loop_thread_plan",
            "loop_errand_start",
            "loop_errand_answer",
            "loop_decide",
            "loop_errand_continue",
            "loop_errand_stop",
            "loop_errand_save_skill",
        ] {
            assert_eq!(level(n), Remote::Allow, "{n}");
        }
        // 「始终允许」 is for good: a phone confirms it.
        assert_eq!(level("loop_ext_approve"), Remote::Confirm);
    }

    #[test]
    fn takeover_commands_are_registered() {
        for n in [
            "loop_takeover",
            "loop_takeover_steal",
            "loop_takeover_holders",
            "loop_takeover_state",
        ] {
            assert_eq!(level(n), Remote::Allow, "{n}");
        }
    }

    #[test]
    fn watching_a_phone_needs_a_biometric_check_and_stopping_does_not() {
        assert_eq!(level("loop_rtc_open"), Remote::Confirm);
        assert_eq!(level("loop_rtc_ice"), Remote::Allow);
        assert_eq!(level("loop_rtc_close"), Remote::Allow);
    }

    #[test]
    fn allow_runs_for_everyone() {
        let c = find("loop_today").expect("registered");
        assert_eq!(authorize(REMOTE, c), Ok(()));
        assert_eq!(authorize(Origin::Local, c), Ok(()));
    }

    #[test]
    fn arguments_use_the_camel_case_keys_the_ui_sends() {
        #[derive(serde::Deserialize, Debug, PartialEq)]
        #[serde(rename_all = "camelCase")]
        struct A {
            thread_id: String,
            reason: Option<String>,
        }
        let a: A = parse(serde_json::json!({ "threadId": "t1" })).unwrap();
        assert_eq!(
            a,
            A {
                thread_id: "t1".into(),
                reason: None
            }
        );
        assert!(parse::<A>(serde_json::json!({ "thread_id": "t1" })).is_err());
        assert!(parse::<A>(Value::Null).is_err()); // a required field is still required
    }
}
