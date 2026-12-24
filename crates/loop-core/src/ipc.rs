//! Commands shared by the desktop and authorized paired clients. Only the
//! host can supply the runtime's skill directory and environment readiness.
use crate::{Store, billing, cycle, execution_plan, memory};
use anyhow::{Context, Result};
use serde::{Deserialize, Serialize};
use serde_json::{Value, json};
use std::path::Path;

#[derive(Serialize, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct MonitorPlan {
    account_id: String,
    revision: i64,
    goal: String,
    focus: String,
    hours: i64,
    collect: bool,
    research: Option<bool>,
    research_web: Option<bool>,
    enabled: bool,
    target: Option<i64>,
}

#[derive(Serialize, Deserialize)]
#[serde(tag = "type", rename_all = "snake_case", deny_unknown_fields)]
pub enum Command {
    RecoverHost,
    SaveReference {
        doc: crate::references::Reference,
        original: Option<String>,
    },
    RemoveReference {
        id: String,
        revision: i64,
    },
    SaveIdea {
        key: Option<String>,
        at: i64,
        links: Vec<String>,
        note: String,
    },
    ChangeIdea {
        id: i64,
        action: String,
        value: String,
    },
    CachePreview {
        id: i64,
        at: i64,
        cover: Option<String>,
    },
    CheckBudget {
        account: Option<String>,
    },
    Assistant {
        name: String,
        args: Value,
    },
    ConfirmPlan {
        plan: execution_plan::Confirmation,
        browse_ready: bool,
    },
    ThreadPlan {
        thread: String,
    },
    Monitor {
        settings: MonitorPlan,
    },
    AccountTopic {
        account: String,
        topic: String,
    },
    Budget {
        budget: billing::Budget,
    },
    Memories {
        scopes: Vec<String>,
        statuses: Vec<String>,
    },
    Remember {
        scope: String,
        kind: String,
        text: String,
        valid_until: Option<String>,
    },
    Delegate {
        thread: String,
        goal: String,
        agent: String,
        input: Value,
    },
    Drafts {
        revision: i64,
    },
    SaveDrafts {
        revision: i64,
        body: String,
    },
}

fn scope_of(scope: &str) -> Result<memory::Scope> {
    memory::Scope::parse(scope).with_context(|| format!("不认识的范围：{scope}"))
}

impl Command {
    pub fn changes_state(&self) -> bool {
        if let Self::Assistant { name, .. } = self {
            return matches!(
                name.as_str(),
                "plan_set"
                    | "plan_update"
                    | "run_skill"
                    | "update_job"
                    | "stop_job"
                    | "update_persona"
                    | "add_memory"
                    | "save_research"
                    | "delete_memory"
                    | "remember_about_user"
            );
        }
        !matches!(
            self,
            Self::CheckBudget { .. }
                | Self::ThreadPlan { .. }
                | Self::Memories { .. }
                | Self::Drafts { .. }
        )
    }

    pub fn execute(self, store: &Store, skills: &Path) -> Result<Value> {
        match self {
            // Only the host knows whether its physical executors have restarted.
            // A worker-only restart must leave active device sessions alone.
            Self::RecoverHost => {
                crate::phone_task::recover_for_dispatch(store)?;
                crate::computer_task::recover(store)?;
                let pending = crate::phone_task::pending_intents(store)?;
                Ok(json!(
                    pending.into_iter().map(|task| task.id).collect::<Vec<_>>()
                ))
            }
            Self::SaveReference { doc, original } => {
                use base64::{Engine as _, engine::general_purpose::STANDARD};
                let bytes = original.map(|data| STANDARD.decode(data)).transpose()?;
                Ok(json!(crate::references::save(store, doc, bytes)?))
            }
            Self::RemoveReference { id, revision } => {
                crate::references::remove(store, &id, revision)?;
                Ok(Value::Null)
            }
            Self::SaveIdea {
                key,
                at,
                links,
                note,
            } => Ok(json!(store.save_idea(key.as_deref(), at, &links, &note)?)),
            Self::ChangeIdea { id, action, value } => {
                store.change_idea(id, &action, &value)?;
                Ok(Value::Null)
            }
            Self::CachePreview { id, at, cover } => {
                Ok(json!(store.cache_idea_preview(id, at, cover.as_deref())?))
            }
            Self::CheckBudget { account } => {
                billing::check(store, account.as_deref(), billing::BUDGET_TZ_MIN)?;
                Ok(Value::Null)
            }
            Self::Assistant { name, args } => {
                crate::assistant::chat_tool(store, skills, &name, &args)
            }
            Self::ConfirmPlan { plan, browse_ready } => {
                execution_plan::submit(store, skills, plan, || browse_ready)
            }
            Self::ThreadPlan { thread } => Ok(json!(crate::plan::get(store, &thread)?)),
            Self::Monitor { settings: p } => Ok(json!(cycle::configure_research(
                store,
                &p.account_id,
                p.revision,
                &p.goal,
                &p.focus,
                p.hours,
                p.collect,
                p.enabled,
                p.target,
                p.research.map(|on| (on, p.research_web.unwrap_or(false)))
            )?)),
            Self::AccountTopic { account, topic } => {
                store.set_account_topic(&account, &topic)?;
                Ok(Value::Null)
            }
            Self::Budget { budget } => {
                billing::set_budget(store, &budget)?;
                Ok(Value::Null)
            }
            Self::Memories { scopes, statuses } => {
                let filters: Vec<_> = statuses.iter().map(String::as_str).collect();
                let mut out = Vec::new();
                for scope in scopes {
                    out.extend(memory::list(store, scope_of(&scope)?, &filters)?);
                }
                out.sort_by_key(|m| std::cmp::Reverse(m.updated_at));
                Ok(json!(out))
            }
            Self::Remember {
                scope,
                kind,
                text,
                valid_until,
            } => {
                let until = valid_until
                    .filter(|d| !d.trim().is_empty())
                    .map(|d| memory::date_end(&d, 480).context("日期要写成 YYYY-MM-DD"))
                    .transpose()?;
                let entry = memory::NewMemory {
                    scope: scope_of(&scope)?,
                    kind: &kind,
                    source: "you",
                    text: &text,
                    meta: json!({"via":"app"}),
                    valid_until: until,
                    ..Default::default()
                };
                let added = memory::add_new(store, &entry, "you", "")?;
                if added.existing.as_deref().is_some_and(|s| s != "active") {
                    memory::set_status(store, &added.id, "active", "you", "你又写了一遍", None)?;
                }
                Ok(json!(added.id))
            }
            Self::Delegate {
                thread,
                goal,
                agent,
                input,
            } => {
                let (intent, run) =
                    crate::agent_profile::delegate_from_chat(store, &thread, &goal, &agent, input)?;
                Ok(json!({"ok":true,"intentId":intent,"agentRunId":run,"status":"queued"}))
            }
            Self::Drafts { revision } => Ok(json!(crate::broadcast_drafts::read(store, revision)?)),
            Self::SaveDrafts { revision, body } => Ok(json!(crate::broadcast_drafts::save(
                store, revision, &body
            )?)),
        }
    }
}
