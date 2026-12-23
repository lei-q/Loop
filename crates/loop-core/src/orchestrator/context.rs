//! The single read seam for planning. Executors may keep their own storage, but
//! planners read assets and active work through this module.

use crate::{Store, memory, view};
use anyhow::Result;
use serde::Serialize;

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct AccountSnapshot {
    pub account: view::AccountView,
    pub memories: Vec<memory::Mem>,
    pub recent_runs: Vec<view::RunView>,
}

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct ActiveWork {
    pub id: String,
    pub thread_id: String,
    pub phone_id: String,
    pub goal: String,
    pub status: String,
    pub account_id: Option<String>,
}

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct OrchestratorContext {
    pub phones: Vec<view::PhoneView>,
    pub accounts: Vec<AccountSnapshot>,
    pub active_work: Vec<ActiveWork>,
    pub user_memories: Vec<memory::Mem>,
    pub loop_memories: Vec<memory::Mem>,
}

/// Build the planner snapshot in one place. `account_id` narrows account state
/// without hiding the inventory of available phones.
pub fn read(store: &Store, account_id: Option<&str>) -> Result<OrchestratorContext> {
    let mut phones = view::phones(store)?;
    for phone in &mut phones {
        phone.persona = None;
        if account_id.is_some() {
            phone.accounts.clear();
            phone.running = None;
            phone.next = None;
        }
    }
    let all = view::accounts(store)?;
    let since = crate::runlog::now_ms() - 30 * 86_400_000;
    let accounts = all
        .into_iter()
        .filter(|a| account_id == Some(a.id.as_str()))
        .map(|account| {
            Ok(AccountSnapshot {
                memories: memory::account_rows(store, &account.id)?
                    .into_iter()
                    .take(32)
                    .collect(),
                recent_runs: view::runs(store, None, Some(&account.id), since)?,
                account,
            })
        })
        .collect::<Result<Vec<_>>>()?;
    let user_memories = if account_id.is_none() {
        memory::list(store, memory::Scope::User, &["active"])?
            .into_iter()
            .filter(|m| {
                m.account_id.is_none()
                    && m.persona_id.is_none()
                    && m.valid_until.is_none_or(|t| t > crate::runlog::now_ms())
            })
            .collect()
    } else {
        vec![]
    };
    let loop_memories = if account_id.is_none() {
        memory::list(store, memory::Scope::Loop, &["active"])?
            .into_iter()
            .filter(|m| {
                m.account_id.is_none()
                    && m.persona_id.is_none()
                    && m.valid_until.is_none_or(|t| t > crate::runlog::now_ms())
            })
            .collect()
    } else {
        vec![]
    };
    let conn = store.conn();
    let mut st = conn.prepare(
        "SELECT id, thread_id, phone_id, goal, status, account_id FROM errand WHERE account_id IS ?1 AND status IN ('running','asking','need_you','paused') ORDER BY created_at",
    )?;
    let active_work = st
        .query_map([account_id], |r| {
            Ok(ActiveWork {
                id: r.get(0)?,
                thread_id: r.get(1)?,
                phone_id: r.get(2)?,
                goal: r.get(3)?,
                status: r.get(4)?,
                account_id: r.get(5)?,
            })
        })?
        .collect::<Result<Vec<_>, _>>()?;
    Ok(OrchestratorContext {
        phones,
        accounts,
        active_work,
        user_memories,
        loop_memories,
    })
}

pub fn prompt_block(store: &Store, account_id: Option<&str>) -> Result<String> {
    let context = read(store, account_id)?;
    Ok(serde_json::to_string(&context)?)
}

#[cfg(test)]
mod tests {
    use super::*;
    #[test]
    fn empty_store_has_a_stable_snapshot() {
        let store = Store::memory().unwrap();
        let snapshot = read(&store, None).unwrap();
        assert!(snapshot.phones.is_empty());
        assert!(snapshot.accounts.is_empty());
        assert!(snapshot.active_work.is_empty());
    }
}
