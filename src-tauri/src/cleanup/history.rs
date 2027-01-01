//! Batch cleanup for completed task history.
use crate::{AppState, Store};
use anyhow::{Result, ensure};
use rusqlite::{Connection, OptionalExtension, TransactionBehavior, params};
use serde::{Deserialize, Serialize};
use sha2::{Digest, Sha256};
use std::collections::HashSet;
use tauri::State;

#[derive(Serialize)]
struct Entry {
    key: String,
    label: String,
    status: String,
    at: Option<i64>,
    #[serde(skip)]
    kind: String,
    #[serde(skip)]
    id: String,
    #[serde(skip)]
    run: Option<String>,
}
#[derive(Serialize)]
struct Undo {
    token: String,
    count: usize,
}
#[derive(Serialize)]
pub struct Preview {
    entries: Vec<Entry>,
    protected: usize,
    undo: Option<Undo>,
}
#[derive(Deserialize)]
#[serde(tag = "op", rename_all = "camelCase")]
pub enum Action {
    Preview,
    Clear {
        keys: HashSet<String>,
        previous: Option<String>,
    },
    Undo {
        token: String,
    },
}

const LIST: &str = r#"
WITH tasks(kind,id,label,status,at,linked,blocked) AS (
 SELECT 'run',r.id,r.skill_id,r.status,r.ended_at,r.id,0 FROM run r
 WHERE NOT EXISTS(SELECT 1 FROM errand e WHERE e.run_id=r.id)
 UNION ALL SELECT 'errand',e.id,e.goal,e.status,e.ended_at,e.run_id,
  EXISTS(SELECT 1 FROM browser_post b WHERE b.task=e.id)
  OR EXISTS(SELECT 1 FROM cycle_work w WHERE w.task_id=e.id)
  OR EXISTS(SELECT 1 FROM plan_step p WHERE p.errand_id=e.id AND p.status IN ('todo','doing'))
  OR EXISTS(SELECT 1 FROM errand x WHERE x.run_id=e.run_id AND x.id<>e.id)
  OR EXISTS(SELECT 1 FROM task_intent i WHERE i.id=e.intent_id AND i.status IN ('queued','planning','running','waiting'))
 FROM errand e
 UNION ALL SELECT 'computer_task',c.id,c.goal,c.status,c.ended_at,NULL,
  EXISTS(SELECT 1 FROM task_intent i WHERE i.id=c.intent_id AND i.status IN ('queued','planning','running','waiting'))
 FROM computer_task c
 UNION ALL SELECT 'web_work',w.id,w.goal,w.state,w.updated,NULL,0 FROM web_work w WHERE w.owner=?1
)
SELECT kind,id,label,status,at,linked,blocked OR (linked IS NOT NULL AND (
 EXISTS(SELECT 1 FROM run r WHERE r.id=linked AND r.status NOT IN ('done','failed','cancelled','stopped'))
 OR EXISTS(SELECT 1 FROM skill_patch WHERE evidence_run=linked)
 OR EXISTS(SELECT 1 FROM ask WHERE run_id=linked AND status='open')
 OR EXISTS(SELECT 1 FROM commit_log WHERE run_id=linked AND status='pending')))
FROM tasks WHERE status IN ('done','failed','cancelled','stopped')"#;

fn preview(db: &Connection, owner: &str) -> Result<Preview> {
    let mut statement = db.prepare(LIST)?;
    let mut rows = statement.query([owner])?;
    let mut entries = Vec::new();
    let mut protected = 0;
    while let Some(row) = rows.next()? {
        if row.get::<_, bool>(6)? {
            protected += 1;
            continue;
        }
        let kind: String = row.get(0)?;
        let id: String = row.get(1)?;
        let label: String = row.get(2)?;
        let status: String = row.get(3)?;
        let at: Option<i64> = row.get(4)?;
        let run: Option<String> = row.get(5)?;
        let key = format!(
            "{:x}",
            Sha256::digest(serde_json::to_vec(&(owner, &kind, &id, &status, at, &run))?)
        );
        entries.push(Entry {
            key,
            label,
            status,
            at,
            kind,
            id,
            run,
        });
    }
    let undo = db
        .query_row(
            "SELECT token,count FROM temp.cleanup_batch WHERE owner=?1",
            [owner],
            |r| {
                Ok(Undo {
                    token: r.get(0)?,
                    count: r.get(1)?,
                })
            },
        )
        .optional()?;
    Ok(Preview {
        entries,
        protected,
        undo,
    })
}

const TABLES: &[(&str, &str)] = &[
    ("run", "id IN (SELECT run FROM cleanup_ids)"),
    (
        "errand",
        "id IN (SELECT id FROM cleanup_ids WHERE kind='errand')",
    ),
    (
        "computer_task",
        "id IN (SELECT id FROM cleanup_ids WHERE kind='computer_task')",
    ),
    (
        "web_work",
        "id IN (SELECT id FROM cleanup_ids WHERE kind='web_work')",
    ),
    ("run_step", "run_id IN (SELECT id FROM cleanup_run)"),
    (
        "errand_trace",
        "errand_id IN (SELECT id FROM cleanup_errand)",
    ),
    ("plan_step", "errand_id IN (SELECT id FROM cleanup_errand)"),
    ("phone_route", "errand IN (SELECT id FROM cleanup_errand)"),
    (
        "computer_task_event",
        "task_id IN (SELECT id FROM cleanup_computer_task)",
    ),
    ("web_step", "work IN (SELECT id FROM cleanup_web_work)"),
];

fn clear(
    db: &Connection,
    owner: &str,
    keys: HashSet<String>,
    previous: Option<String>,
) -> Result<()> {
    let current = preview(db, owner)?;
    ensure!(!keys.is_empty(), "请选择要清除的任务");
    ensure!(
        current.undo.map(|u| u.token) == previous,
        "上次清理已变化，请刷新后再试"
    );
    db.execute_batch(
        "CREATE TEMP TABLE cleanup_ids(kind TEXT,id TEXT,run TEXT,PRIMARY KEY(kind,id))",
    )?;
    let mut added = 0;
    let mut insert = db.prepare("INSERT INTO cleanup_ids VALUES(?1,?2,?3)")?;
    for e in current.entries {
        if keys.contains(&e.key) {
            added += insert.execute(params![e.kind, e.id, e.run])?;
        }
    }
    ensure!(added == keys.len(), "任务状态已变化，请刷新后重新选择");
    for (table, filter) in TABLES {
        db.execute_batch(&format!("DROP TABLE IF EXISTS temp.cleanup_{table}; CREATE TEMP TABLE cleanup_{table} AS SELECT * FROM main.{table} WHERE {filter};"))?;
    }
    db.execute_batch("DELETE FROM main.plan_step WHERE EXISTS (SELECT 1 FROM temp.cleanup_plan_step p WHERE p.thread_id=main.plan_step.thread_id AND p.seq=main.plan_step.seq);")?;
    for table in ["run", "errand", "computer_task", "web_work"] {
        db.execute_batch(&format!(
            "DELETE FROM main.{table} WHERE id IN (SELECT id FROM temp.cleanup_{table});"
        ))?;
    }
    db.execute_batch("DROP TABLE temp.cleanup_ids; DELETE FROM temp.cleanup_batch;")?;
    db.execute(
        "INSERT INTO temp.cleanup_batch VALUES(?1,?2,?3)",
        params![owner, loop_core::runlog::new_id("cleanup"), added],
    )?;
    Ok(())
}

fn undo(db: &Connection, owner: &str, token: &str) -> Result<()> {
    ensure!(
        db.execute(
            "DELETE FROM temp.cleanup_batch WHERE owner=?1 AND token=?2",
            params![owner, token]
        )? == 1,
        "可恢复的记录已变化，请刷新后再试"
    );
    for table in [
        "run",
        "errand",
        "computer_task",
        "web_work",
        "run_step",
        "errand_trace",
        "plan_step",
        "phone_route",
        "computer_task_event",
        "web_step",
    ] {
        db.execute_batch(&format!("INSERT INTO main.{table} SELECT * FROM temp.cleanup_{table}; DROP TABLE temp.cleanup_{table};"))?;
    }
    Ok(())
}

fn apply(store: &Store, owner: &str, action: Action) -> Result<Preview> {
    let mut db = store.conn();
    let behavior = if matches!(action, Action::Preview) {
        TransactionBehavior::Deferred
    } else {
        TransactionBehavior::Immediate
    };
    let tx = db.transaction_with_behavior(behavior)?;
    tx.execute_batch(
        "CREATE TEMP TABLE IF NOT EXISTS cleanup_batch(owner TEXT,token TEXT,count INTEGER);",
    )?;
    match action {
        Action::Preview => {}
        Action::Clear { keys, previous } => clear(&tx, owner, keys, previous)?,
        Action::Undo { token } => undo(&tx, owner, &token)?,
    }
    let result = preview(&tx, owner)?;
    tx.commit()?;
    Ok(result)
}

#[tauri::command]
pub async fn loop_cleanup_history(
    state: State<'_, AppState>,
    action: Action,
) -> Result<Preview, String> {
    let owner = crate::browser::owner(&state);
    let engine = state.engine.clone();
    tokio::task::spawn_blocking(move || {
        let changed = !matches!(action, Action::Preview);
        let result = apply(&engine.store, &owner, action).map_err(|e| e.to_string())?;
        if changed {
            engine.bus.emit("changed", ());
        }
        Ok(result)
    })
    .await
    .map_err(|e| e.to_string())?
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn clear_then_undo_restores_a_run_and_its_steps() -> Result<()> {
        let store = Store::memory()?;
        {
            let db = store.conn();
            db.execute(
                "INSERT INTO phone(id,name,region,endpoint) VALUES('p1','测试手机','cn','usb:p1')",
                [],
            )?;
            db.execute("INSERT INTO run(id,phone_id,skill_id,skill_version,priority,status,ended_at) VALUES('r1','p1','skill',1,0,'done',100)", [])?;
            db.execute("INSERT INTO run_step(run_id,seq,at,step_path,method,action,result) VALUES('r1',1,100,'steps[0]','auto','{}','ok')", [])?;
        }

        let owner = "local";
        let first = apply(&store, owner, Action::Preview)?;
        assert_eq!(first.entries.len(), 1);
        let key = first.entries[0].key.clone();
        let cleared = apply(
            &store,
            owner,
            Action::Clear {
                keys: HashSet::from([key]),
                previous: None,
            },
        )?;
        assert!(cleared.entries.is_empty());
        let token = cleared
            .undo
            .as_ref()
            .expect("clear creates an undo token")
            .token
            .clone();
        let restored = apply(&store, owner, Action::Undo { token })?;
        assert_eq!(restored.entries.len(), 1);

        let db = store.conn();
        let run_count: i64 = db.query_row("SELECT count(*) FROM run WHERE id='r1'", [], |row| {
            row.get(0)
        })?;
        let step_count: i64 = db.query_row(
            "SELECT count(*) FROM run_step WHERE run_id='r1'",
            [],
            |row| row.get(0),
        )?;
        assert_eq!(run_count, 1);
        assert_eq!(step_count, 1);
        Ok(())
    }
}
