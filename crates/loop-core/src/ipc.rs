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
    AddVideoIdea {
        at: i64,
        title: String,
        link: Option<String>,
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
        info: Option<crate::creative::PreviewInfo>,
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
                let mut pending: Vec<String> = crate::phone_task::pending_intents(store)?
                    .into_iter()
                    .map(|task| task.id)
                    .collect();
                pending.extend(crate::phone_task::prepare_sma_recovery(store)?);
                Ok(json!(pending))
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
            Self::AddVideoIdea { at, title, link } => {
                use rusqlite::OptionalExtension;
                anyhow::ensure!(
                    (link.is_some() || !title.trim().is_empty()) && title.len() <= 2048,
                    "视频名称无效"
                );
                let conn = store.conn();
                if let Some(url) = &link {
                    anyhow::ensure!(
                        url.len() <= 16384
                            && url
                                .split_once("://")
                                .is_some_and(|(scheme, _)| scheme.eq_ignore_ascii_case("https")
                                    || scheme.eq_ignore_ascii_case("http")),
                        "视频链接无效"
                    );
                    if let Some(id) = conn
                        .query_row(
                            "SELECT id FROM creative_items WHERE removed=0
                        AND EXISTS(SELECT 1 FROM json_each(creative_items.links) WHERE value=?)
                        ORDER BY created_at DESC,id DESC LIMIT 1",
                            [url],
                            |r| r.get::<_, i64>(0),
                        )
                        .optional()?
                    {
                        return Ok(json!(id));
                    }
                }
                conn.execute(
                    "INSERT INTO creative_items(created_at,links,note) VALUES(?1,?2,?3)",
                    rusqlite::params![at, serde_json::to_string(link.as_slice())?, title],
                )?;
                Ok(json!(conn.last_insert_rowid()))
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
            Self::CachePreview {
                id,
                at,
                cover,
                info,
            } => Ok(json!(store.cache_idea_preview(
                id,
                at,
                cover.as_deref(),
                info.as_ref()
            )?)),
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
            Self::Drafts { revision } => Ok(json!(crate::broadcast_drafts::read(store, revision)?)),
            Self::SaveDrafts { revision, body } => Ok(json!(crate::broadcast_drafts::save(
                store, revision, &body
            )?)),
        }
    }
}

#[test]
fn creative_local_video_creates_a_dedicated_card() {
    let db = Store::memory().unwrap();
    let add = || {
        Command::AddVideoIdea {
            at: 100,
            title: "演示.mp4".into(),
            link: None,
        }
        .execute(&db, Path::new("."))
        .unwrap()
        .as_i64()
        .unwrap()
    };
    let id = add();
    assert_ne!(id, add());
    let item = db.ideas_for(Some(id)).unwrap().pop().unwrap();
    assert_eq!(item.note, "演示.mp4");
    assert!(item.links.is_empty() && !item.feishu && !item.pending_cover);
}

#[test]
fn creative_video_reuses_existing_active_post() {
    let db = Store::memory().unwrap();
    let url = "https://example.org/video";
    db.save_idea(
        None,
        1,
        &[url.into(), "https://example.org/other".into()],
        "已有备注",
    )
    .unwrap();
    let add = || {
        Command::AddVideoIdea {
            at: 100,
            title: String::new(),
            link: Some(url.into()),
        }
        .execute(&db, Path::new("."))
        .unwrap()
        .as_i64()
        .unwrap()
    };
    let id = add();
    assert_eq!(db.ideas().unwrap().len(), 1);
    assert_eq!(db.ideas_for(Some(id)).unwrap()[0].note, "已有备注");
    db.change_idea(id, "remove", "").unwrap();
    let next = add();
    assert_ne!(id, next);
    assert_eq!(next, add());
    assert_eq!(db.ideas().unwrap()[0].links, [url]);
}
