//! Local SQLite store (WAL) with forward-only, versioned migrations.
//!
//! Each file in `migrations/` is applied once, in order, inside a transaction, and recorded
//! in `PRAGMA user_version`. Never edit a migration that has shipped; add a new one.

use anyhow::{Context, Result};
use rusqlite::Connection;
use std::path::Path;
use std::sync::{Mutex, MutexGuard};

use std::time::{SystemTime, UNIX_EPOCH};

pub fn now_ms() -> i64 {
    SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .map(|d| d.as_millis() as i64)
        .unwrap_or(0)
}

pub fn new_id(prefix: &str) -> String {
    format!(
        "{prefix}_{:x}{:06x}",
        now_ms(),
        rand::random::<u32>() & 0xff_ffff
    )
}

/// Ordered migrations. Index + 1 is the schema version after applying it.
const MIGRATIONS: &[(&str, &str)] = &[
    ("0001_devices", include_str!("migrations/0001_devices.sql")),
    (
        "0002_loop_schema",
        include_str!("migrations/0002_loop_schema.sql"),
    ),
    (
        "0003_orchestrator",
        include_str!("migrations/0003_orchestrator.sql"),
    ),
    ("0004_publish", include_str!("migrations/0004_publish.sql")),
    (
        "0005_manual_runs",
        include_str!("migrations/0005_manual_runs.sql"),
    ),
    ("0006_removed", include_str!("migrations/0006_removed.sql")),
    (
        "0007_transfer",
        include_str!("migrations/0007_transfer.sql"),
    ),
    (
        "0008_held_runs",
        include_str!("migrations/0008_held_runs.sql"),
    ),
    (
        "0009_transfer_folders",
        include_str!("migrations/0009_transfer_folders.sql"),
    ),
    (
        "0010_persona_bio",
        include_str!("migrations/0010_persona_bio.sql"),
    ),
    ("0011_step_ai", include_str!("migrations/0011_step_ai.sql")),
    (
        "0012_step_ai_backfill",
        include_str!("migrations/0012_step_ai_backfill.sql"),
    ),
    ("0013_errand", include_str!("migrations/0013_errand.sql")),
    (
        "0014_phone_state",
        include_str!("migrations/0014_phone_state.sql"),
    ),
    (
        "0015_memory_scope",
        include_str!("migrations/0015_memory_scope.sql"),
    ),
    (
        "0016_run_params",
        include_str!("migrations/0016_run_params.sql"),
    ),
    (
        "0017_chat_trace",
        include_str!("migrations/0017_chat_trace.sql"),
    ),
    (
        "0018_chat_errand",
        include_str!("migrations/0018_chat_errand.sql"),
    ),
    (
        "0019_thread_plan",
        include_str!("migrations/0019_thread_plan.sql"),
    ),
    (
        "0020_errand_mode",
        include_str!("migrations/0020_errand_mode.sql"),
    ),
    (
        "0021_retrieval",
        include_str!("migrations/0021_retrieval.sql"),
    ),
    ("0022_learned", include_str!("migrations/0022_learned.sql")),
    (
        "0023_sma_route",
        include_str!("migrations/0023_sma_route.sql"),
    ),
    (
        "0023_computer_task",
        include_str!("migrations/0023_computer_task.sql"),
    ),
    ("0023_cycle", include_str!("migrations/0023_cycle.sql")),
    (
        "0024_chat_projects",
        include_str!("migrations/0024_chat_projects.sql"),
    ),
    (
        "0025_account_topic",
        include_str!("migrations/0025_account_topic.sql"),
    ),
    (
        "0026_broadcast_queue",
        include_str!("migrations/0026_broadcast_queue.sql"),
    ),
    (
        "0027_experiments",
        include_str!("migrations/0027_experiments.sql"),
    ),
    (
        "0028_errand_account",
        include_str!("migrations/0028_errand_account.sql"),
    ),
    (
        "0029_task_intent",
        include_str!("migrations/0029_task_intent.sql"),
    ),
    (
        "0030_task_summary",
        include_str!("migrations/0030_task_summary.sql"),
    ),
    (
        "0031_task_events",
        include_str!("migrations/0031_task_events.sql"),
    ),
    (
        "0032_computer_intent",
        include_str!("migrations/0032_computer_intent.sql"),
    ),
    (
        "0033_cycle_intent",
        include_str!("migrations/0033_cycle_intent.sql"),
    ),
    (
        "0034_agent_profiles",
        include_str!("migrations/0034_agent_profiles.sql"),
    ),
    (
        "0035_account_profile",
        include_str!("migrations/0035_account_profile.sql"),
    ),
    (
        "0036_reply_rules",
        include_str!("migrations/0036_reply_rules.sql"),
    ),
    (
        "0037_snapshot_run",
        include_str!("migrations/0037_snapshot_run.sql"),
    ),
    (
        "0038_plan_origin",
        include_str!("migrations/0038_plan_origin.sql"),
    ),
    (
        "0039_publish_zone",
        include_str!("migrations/0039_publish_zone.sql"),
    ),
    ("0040_browser", include_str!("migrations/0040_browser.sql")),
    (
        "0041_preference_observation",
        include_str!("migrations/0041_preference_observation.sql"),
    ),
    (
        "0042_browser_monitor",
        include_str!("migrations/0042_browser_monitor.sql"),
    ),
    (
        "0043_chat_skill_usage",
        include_str!("migrations/0043_chat_skill_usage.sql"),
    ),
    (
        "0044_browser_accounts",
        include_str!("migrations/0044_browser_accounts.sql"),
    ),
    (
        "0045_creative",
        include_str!("migrations/0045_creative.sql"),
    ),
    (
        "0046_creative_preview",
        include_str!("migrations/0046_creative_preview.sql"),
    ),
    (
        "0047_account_references",
        include_str!("migrations/0047_account_references.sql"),
    ),
    (
        "0048_message_search",
        include_str!("migrations/0048_message_search.sql"),
    ),
    (
        "0049_mcp_call",
        include_str!("migrations/0049_mcp_call.sql"),
    ),
    (
        "0050_run_grants",
        include_str!("migrations/0050_run_grants.sql"),
    ),
    (
        "0051_account_research",
        include_str!("migrations/0051_account_research.sql"),
    ),
    (
        "0052_research_analysis",
        include_str!("migrations/0052_research_analysis.sql"),
    ),
    (
        "0053_idea_info",
        include_str!("migrations/0053_idea_info.sql"),
    ),
    (
        "0054_browser_profiles",
        include_str!("migrations/0054_browser_profiles.sql"),
    ),
    (
        "0055_device_events",
        include_str!("migrations/0055_device_events.sql"),
    ),
    (
        "0056_transfer_check",
        include_str!("migrations/0056_transfer_check.sql"),
    ),
    (
        "0057_web_work",
        include_str!("migrations/0057_web_work.sql"),
    ),
    (
        "0058_thread_list",
        include_str!("migrations/0058_thread_list.sql"),
    ),
    ("0059_alma", include_str!("migrations/0059_alma.sql")),
    (
        "0060_alma_scope",
        include_str!("migrations/0060_alma_scope.sql"),
    ),
    (
        "0061_alma_history_sync",
        include_str!("migrations/0061_alma_history_sync.sql"),
    ),
    (
        "0062_alma_phone_receipt",
        include_str!("migrations/0062_alma_phone_receipt.sql"),
    ),
    (
        "0063_alma_phone_receipt_task",
        include_str!("migrations/0063_alma_phone_receipt_task.sql"),
    ),
    (
        "0064_alma_history_project",
        include_str!("migrations/0064_alma_history_project.sql"),
    ),
    (
        "0065_alma_history_attachments",
        include_str!("migrations/0065_alma_history_attachments.sql"),
    ),
    (
        "0066_alma_phone_task_runtime",
        include_str!("migrations/0066_alma_phone_task_runtime.sql"),
    ),
    (
        "0067_alma_history_memory",
        include_str!("migrations/0067_alma_history_memory.sql"),
    ),
    (
        "0068_alma_history_migration",
        include_str!("migrations/0068_alma_history_migration.sql"),
    ),
    (
        "0069_alma_attachment_sync",
        include_str!("migrations/0069_alma_attachment_sync.sql"),
    ),
];

pub const SCHEMA_VERSION: u32 = MIGRATIONS.len() as u32;

pub struct Store {
    conn: Mutex<Connection>,
}

impl Store {
    /// Only the live desktop or loopd executor may recover interrupted device work.
    /// Inspectors and the scheduling worker can still open the database normally.
    pub fn executor_lock(&self) -> Result<Option<std::fs::File>> {
        let Some(path) = self.conn().path().map(std::path::PathBuf::from) else {
            return Ok(None);
        };
        if path.as_os_str().is_empty() {
            return Ok(None);
        }
        let lock = std::fs::OpenOptions::new()
            .create(true)
            .truncate(false)
            .write(true)
            .open(path.with_added_extension("executor.lock"))?;
        lock.try_lock().context("这份工作库已有 Loop 在执行任务")?;
        Ok(Some(lock))
    }

    pub fn open(path: &Path) -> Result<Self> {
        if let Some(dir) = path.parent() {
            std::fs::create_dir_all(dir)?;
        }
        let conn = Connection::open(path).with_context(|| format!("open {}", path.display()))?;
        conn.execute_batch("PRAGMA journal_mode=WAL; PRAGMA synchronous=NORMAL;")?;
        Self::init(conn)
    }

    pub fn memory() -> Result<Self> {
        Self::init(Connection::open_in_memory()?)
    }

    fn init(mut conn: Connection) -> Result<Self> {
        conn.execute_batch("PRAGMA foreign_keys=ON; PRAGMA busy_timeout=5000;")?;
        migrate(&mut conn)?;
        Ok(Self {
            conn: Mutex::new(conn),
        })
    }

    pub fn conn(&self) -> MutexGuard<'_, Connection> {
        self.conn.lock().unwrap_or_else(|e| e.into_inner())
    }

    pub fn schema_version(&self) -> Result<u32> {
        Ok(self
            .conn()
            .query_row("PRAGMA user_version", [], |r| r.get(0))?)
    }
}

fn migrate(conn: &mut Connection) -> Result<()> {
    let mut current: u32 = conn.query_row("PRAGMA user_version", [], |r| r.get(0))?;
    // 本地运营工作区开发版从 v23 开始建 cycle_work，缺少正式版的两次迁移。
    if (23..=SCHEMA_VERSION - 2).contains(&current)
        && conn.table_exists(None, "cycle_work")?
        && !conn.table_exists(None, "computer_task")?
    {
        let tx = conn.transaction()?;
        tx.execute_batch(include_str!("migrations/0023_sma_route.sql"))?;
        tx.execute_batch(include_str!("migrations/0023_computer_task.sql"))?;
        current += 2;
        tx.pragma_update(None, "user_version", current)?;
        tx.commit()?;
    }
    // Some pre-release builds advanced user_version to 31 without applying
    // the task_intent migration. Recreate the missing base tables before the
    // next numbered migration tries to add task_intent.summary.
    if current >= 31 && !conn.table_exists(None, "task_intent")? {
        conn.execute_batch(
            "CREATE TABLE task_intent (
                id TEXT PRIMARY KEY,
                thread_id TEXT NOT NULL REFERENCES thread(id) ON DELETE CASCADE,
                goal TEXT NOT NULL,
                account_id TEXT REFERENCES account(id) ON DELETE SET NULL,
                phone_id TEXT REFERENCES phone(id) ON DELETE SET NULL,
                app TEXT,
                status TEXT NOT NULL DEFAULT 'queued' CHECK(status IN ('queued','planning','running','waiting','completed','failed','cancelled')),
                created_at INTEGER NOT NULL,
                updated_at INTEGER NOT NULL,
                result TEXT,
                error TEXT
            );
            CREATE INDEX task_intent_queue ON task_intent(status, created_at);
            CREATE TABLE task_plan_step (
                id TEXT PRIMARY KEY,
                intent_id TEXT NOT NULL REFERENCES task_intent(id) ON DELETE CASCADE,
                seq INTEGER NOT NULL,
                description TEXT NOT NULL,
                status TEXT NOT NULL DEFAULT 'todo' CHECK(status IN ('todo','running','completed','failed','blocked')),
                evidence TEXT,
                updated_at INTEGER NOT NULL,
                UNIQUE(intent_id, seq)
            );",
        )?;
        if conn.table_exists(None, "errand")? {
            let cols = conn
                .prepare("PRAGMA table_info(errand)")?
                .query_map([], |r| r.get::<_, String>(1))?
                .collect::<Result<Vec<_>, _>>()?;
            if !cols.iter().any(|x| x == "intent_id") {
                conn.execute_batch("ALTER TABLE errand ADD COLUMN intent_id TEXT REFERENCES task_intent(id) ON DELETE SET NULL; CREATE INDEX IF NOT EXISTS errand_intent ON errand(intent_id);")?;
            }
        }
    }
    if current >= 32 && conn.table_exists(None, "task_intent")? {
        let cols = conn
            .prepare("PRAGMA table_info(task_intent)")?
            .query_map([], |r| r.get::<_, String>(1))?
            .collect::<Result<Vec<_>, _>>()?;
        if !cols.iter().any(|x| x == "summary") {
            conn.execute_batch("ALTER TABLE task_intent ADD COLUMN summary TEXT; CREATE INDEX IF NOT EXISTS task_intent_summary ON task_intent(updated_at);")?;
        }
    }
    // Older pre-release databases may lack the queue that the zone migration extends.
    if current >= 28 && !conn.table_exists(None, "broadcast_queue")? {
        conn.execute_batch(include_str!("migrations/0026_broadcast_queue.sql"))?;
    }
    // Browser previews applied the five publish migrations directly after v38,
    // before main added snapshot_run and plan_origin at versions 39 and 40.
    if (39..=43).contains(&current)
        && conn.prepare("SELECT publish_zone FROM account").is_ok()
        && conn.prepare("SELECT run_id FROM snapshot").is_err()
    {
        let tx = conn.transaction()?;
        tx.execute_batch(include_str!("migrations/0037_snapshot_run.sql"))?;
        tx.execute_batch(include_str!("migrations/0038_plan_origin.sql"))?;
        current += 2;
        tx.pragma_update(None, "user_version", current)?;
        tx.commit()?;
    }
    // The pre-merge Core build used version 46 for the FTS index. The released
    // browser migration instead made account_id nullable at this same version.
    // Discard only the derived index and replay from the last common schema.
    if current == 46
        && conn.table_exists(None, "message_search")?
        && conn.query_row(
            "SELECT [notnull] FROM pragma_table_info('browser_binding') WHERE name='account_id'",
            [],
            |r| r.get::<_, bool>(0),
        )?
    {
        let tx = conn.transaction()?;
        tx.execute_batch(
            "DROP TRIGGER IF EXISTS message_search_insert;
            DROP TRIGGER IF EXISTS message_search_delete;
            DROP TRIGGER IF EXISTS message_search_update;
            DROP TABLE message_search;",
        )?;
        current = 45;
        tx.pragma_update(None, "user_version", current)?;
        tx.commit()?;
    }
    for (i, (name, sql)) in MIGRATIONS.iter().enumerate().skip(current as usize) {
        let version = i as u32 + 1;
        if version == 37 && conn.table_exists(None, "account")? {
            let cols = conn
                .prepare("PRAGMA table_info(account)")?
                .query_map([], |r| r.get::<_, String>(1))?
                .collect::<Result<Vec<_>, _>>()?;
            if cols.iter().any(|x| x == "profile_bio") {
                conn.pragma_update(None, "user_version", version)?;
                continue;
            }
        }
        if version == 38 && conn.table_exists(None, "job")? {
            let cols = conn
                .prepare("PRAGMA table_info(job)")?
                .query_map([], |r| r.get::<_, String>(1))?
                .collect::<Result<Vec<_>, _>>()?;
            if cols.iter().any(|x| x == "reply_rules") {
                conn.pragma_update(None, "user_version", version)?;
                continue;
            }
        }
        let tx = conn.transaction()?;
        tx.execute_batch(sql)
            .with_context(|| format!("migration {name}"))?;
        tx.pragma_update(None, "user_version", version)?;
        tx.commit()?;
        log::info!("store migrated to v{version} ({name})");
    }
    // Early browser monitor builds recorded the same user_version without the
    // two publication snapshots. Check the schema, even at the latest version.
    if conn.table_exists(None, "browser_post")? {
        let tx = conn.transaction()?;
        let mut changed = false;
        for field in ["platform", "handle"] {
            let exists: bool = tx.query_row(
                "SELECT EXISTS(SELECT 1 FROM pragma_table_info('browser_post') WHERE name=?1)",
                [field],
                |r| r.get(0),
            )?;
            if !exists {
                tx.execute(
                    &format!("ALTER TABLE browser_post ADD COLUMN {field} TEXT"),
                    [],
                )?;
                changed = true;
            }
        }
        if changed {
            tx.execute_batch(include_str!("migrations/browser_post_backfill.sql"))?;
        }
        tx.commit()?;
    }
    // Older development databases may have advanced the schema version before
    // the corresponding columns and tables were added to the release migrations.
    if conn.table_exists(None, "errand")? {
        let cols = conn
            .prepare("PRAGMA table_info(errand)")?
            .query_map([], |r| r.get::<_, String>(1))?
            .collect::<Result<Vec<_>, _>>()?;
        if !cols.iter().any(|x| x == "account_id") {
            conn.execute_batch("ALTER TABLE errand ADD COLUMN account_id TEXT REFERENCES account(id) ON DELETE SET NULL; CREATE INDEX IF NOT EXISTS errand_account ON errand(account_id, created_at);")?;
        }
    }
    if conn.table_exists(None, "computer_task")? {
        let cols = conn
            .prepare("PRAGMA table_info(computer_task)")?
            .query_map([], |r| r.get::<_, String>(1))?
            .collect::<Result<Vec<_>, _>>()?;
        if !cols.iter().any(|x| x == "intent_id") {
            conn.execute_batch("ALTER TABLE computer_task ADD COLUMN intent_id TEXT REFERENCES task_intent(id) ON DELETE SET NULL; CREATE INDEX IF NOT EXISTS computer_task_intent ON computer_task(intent_id);")?;
        }
    }
    if conn.table_exists(None, "cycle_work")? {
        let cols = conn
            .prepare("PRAGMA table_info(cycle_work)")?
            .query_map([], |r| r.get::<_, String>(1))?
            .collect::<Result<Vec<_>, _>>()?;
        if !cols.iter().any(|x| x == "intent_id") {
            conn.execute_batch("ALTER TABLE cycle_work ADD COLUMN intent_id TEXT REFERENCES task_intent(id) ON DELETE SET NULL; CREATE INDEX IF NOT EXISTS cycle_work_intent ON cycle_work(intent_id);")?;
        }
    }
    if !conn.table_exists(None, "agent_profile")? {
        conn.execute_batch(include_str!("migrations/0034_agent_profiles.sql"))?;
    }
    Ok(())
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn both_version_46_histories_and_released_023_converge() -> Result<()> {
        for (version, refactored) in [(46, true), (46, false), (49, false)] {
            let mut db = Connection::open_in_memory()?;
            db.execute_batch("PRAGMA foreign_keys=ON")?;
            for (_, sql) in &MIGRATIONS[..if refactored { 45 } else { version }] {
                db.execute_batch(sql)?;
            }
            if refactored {
                db.execute_batch(include_str!("migrations/0048_message_search.sql"))?;
            }
            db.pragma_update(None, "user_version", version)?;
            db.execute_batch(
                "INSERT INTO thread(id,title) VALUES('t','话题');
                INSERT INTO message(id,thread_id,role,text) VALUES('m','t','user','独立账号记忆');",
            )?;
            if version == 49 {
                db.execute_batch("INSERT INTO creative_items(message_key,created_at,links,note) VALUES('m',1,'[]','创意');
                    INSERT INTO business_reference(id,title,body,source,updated_at) VALUES('r','价格','399','csv',1);")?;
            }
            migrate(&mut db)?;
            migrate(&mut db)?;
            assert_eq!(
                db.query_row("PRAGMA user_version", [], |r| r.get::<_, u32>(0))?,
                SCHEMA_VERSION
            );
            assert!(
                db.prepare("SELECT 1 FROM message_search WHERE text LIKE '%账号记忆%'")?
                    .exists([])?
            );
            db.execute_batch("INSERT INTO message_search(message_search,rank) VALUES('integrity-check',1);
                INSERT INTO browser_binding(id,owner,platform,handle,identity,checked_at) VALUES('b','u','xhs','demo','test',1);")?;
            db.prepare("SELECT memory_account FROM thread")?;
            if version == 49 {
                assert!(
                    db.prepare("SELECT 1 FROM creative_items WHERE note='创意'")?
                        .exists([])?
                );
                assert!(
                    db.prepare("SELECT 1 FROM business_reference WHERE body='399'")?
                        .exists([])?
                );
            }
            assert!(!db.prepare("PRAGMA foreign_key_check")?.exists([])?);
        }
        Ok(())
    }

    #[test]
    fn memory_upgrade_keeps_only_unambiguous_account_links() -> Result<()> {
        let mut db = Connection::open_in_memory()?;
        let index = MIGRATIONS
            .iter()
            .position(|(name, _)| *name == "0047_account_references")
            .unwrap();
        for (_, sql) in &MIGRATIONS[..index] {
            db.execute_batch(sql)?;
        }
        db.pragma_update(None, "user_version", index)?;
        db.execute_batch(r#"INSERT INTO persona(id,name) VALUES('test','人设');
            INSERT INTO phone(id,name,region,endpoint,persona_id) VALUES('ph','手机','cn','adb:demo','test');
            INSERT INTO account(id,phone_id,platform,handle,persona_id) VALUES('a','ph','xhs','测试','test');
            INSERT INTO thread(id,title,refs,created_at) VALUES
            ('t1','旧的账号讨论','["a"]',1),('t2','多人讨论','["a","b"]',2),('t3','普通讨论','[]',3);"#)?;
        migrate(&mut db)?;
        migrate(&mut db)?;
        let rows = db
            .prepare("SELECT memory_account FROM thread ORDER BY id")?
            .query_map([], |r| r.get(0))?
            .collect::<rusqlite::Result<Vec<Option<String>>>>()?;
        assert_eq!(rows, vec![Some("a".to_owned()), None, None]);
        Ok(())
    }

    #[test]
    fn browser_upgrade_preserves_phone_bindings_and_samples() -> Result<()> {
        let mut db = Connection::open_in_memory()?;
        let index = MIGRATIONS
            .iter()
            .position(|(name, _)| *name == "0044_browser_accounts")
            .unwrap();
        for (_, sql) in &MIGRATIONS[..index] {
            db.execute_batch(sql)?;
        }
        db.pragma_update(None, "user_version", index as u32)?;
        db.execute_batch("PRAGMA foreign_keys=ON;
            INSERT INTO phone(id,name,region,endpoint) VALUES('test','test','cn','usb:test');
            INSERT INTO persona(id,name) VALUES('test','test');
            INSERT INTO account(id,phone_id,persona_id,platform,handle) VALUES('a','test','test','weibo','demo');
            INSERT INTO browser_binding(id,owner,platform,account_id,handle,identity,checked_at,interval_min)
                VALUES('b','user','weibo','a','demo','456',0,30);
            INSERT INTO browser_sample(id,binding,captured_at,scope,metrics,automatic) VALUES('s','b',10,'sample','{}',1);")?;
        migrate(&mut db)?;
        migrate(&mut db)?;
        assert!(db.query_row("SELECT EXISTS(SELECT 1 FROM browser_binding b JOIN browser_sample s ON b.id=s.binding
            WHERE b.account_id='a' AND b.profile=0 AND b.interval_min=30 AND s.id='s' AND s.automatic=1)",[],|r|r.get::<_,bool>(0))?);
        assert!(!db.prepare("PRAGMA foreign_key_check")?.exists([])?);
        Ok(())
    }

    #[test]
    fn transcript_search_backfills_then_tracks_edits_and_cascade_deletes() -> Result<()> {
        let mut db = Connection::open_in_memory()?;
        db.execute_batch("PRAGMA foreign_keys=ON")?;
        for (_, sql) in &MIGRATIONS[..45] {
            db.execute_batch(sql)?;
        }
        db.execute_batch(
            "PRAGMA user_version=45;
            INSERT INTO thread(id,title) VALUES('t','历史');
            INSERT INTO message(id,thread_id,role,text) VALUES('m','t','user','蓝莓手机电量');",
        )?;
        migrate(&mut db)?;
        let hits = |word: &str| {
            db.query_row(
                "SELECT count(*) FROM message_search WHERE text LIKE ?1",
                [format!("%{word}%")],
                |r| r.get::<_, i64>(0),
            )
        };
        assert_eq!(hits("蓝莓手机")?, 1);
        assert_eq!(hits("电量")?, 1);
        db.execute("UPDATE message SET text='柚子手机'", [])?;
        assert_eq!(hits("蓝莓手机")?, 0);
        assert_eq!(hits("柚子手机")?, 1);
        db.execute("DELETE FROM thread", [])?;
        assert_eq!(hits("柚子手机")?, 0);
        db.execute_batch(
            "INSERT INTO message_search(message_search,rank) VALUES('integrity-check',1)",
        )?;
        Ok(())
    }

    #[test]
    fn upgrades_released_and_workspace_databases() {
        for workspace in [false, true] {
            let mut db = Connection::open_in_memory().unwrap();
            let mut version = 0;
            for (i, (_, sql)) in MIGRATIONS.iter().enumerate() {
                if (i < 24 && !workspace) || (workspace && !(22..24).contains(&i)) {
                    db.execute_batch(sql).unwrap();
                    version += 1;
                }
            }
            db.pragma_update(None, "user_version", version).unwrap();
            migrate(&mut db).unwrap();
            for table in [
                "computer_task",
                "cycle_work",
                "chat_project",
                "experiment_event",
            ] {
                assert!(db.table_exists(None, table).unwrap());
            }
            db.prepare("SELECT sma_script FROM run").unwrap();
            db.prepare("SELECT reply_rules FROM job").unwrap();
        }
    }

    #[test]
    fn repairs_version_31_database_missing_task_intent() {
        let mut db = Connection::open_in_memory().unwrap();
        for (_, sql) in MIGRATIONS.iter().take(29) {
            db.execute_batch(sql).unwrap();
        }
        db.execute_batch(MIGRATIONS[36].1).unwrap();
        db.execute_batch(MIGRATIONS[37].1).unwrap();
        db.pragma_update(None, "user_version", 31).unwrap();
        migrate(&mut db).unwrap();
        assert!(db.table_exists(None, "task_intent").unwrap());
        assert!(db.table_exists(None, "task_event").unwrap());
        assert!(db.prepare("SELECT summary FROM task_intent").is_ok());
        assert_eq!(
            db.query_row("PRAGMA user_version", [], |r| r.get::<_, u32>(0))
                .unwrap(),
            SCHEMA_VERSION
        );
    }

    #[test]
    fn upgrades_main_and_browser_preview_databases() -> Result<()> {
        for (start, count) in [
            (38, 0),
            (38, 1),
            (38, 2),
            (40, 1),
            (40, 2),
            (40, 3),
            (40, 4),
            (40, 5),
        ] {
            let mut db = Connection::open_in_memory()?;
            for (_, sql) in MIGRATIONS[..38]
                .iter()
                .chain(&MIGRATIONS[start..start + count])
            {
                db.execute_batch(sql)?;
            }
            db.pragma_update(None, "user_version", 38 + count)?;
            migrate(&mut db)?;
            migrate(&mut db)?;
            db.prepare("SELECT run_id FROM snapshot")?;
            db.prepare("SELECT origin_thread FROM job")?;
            db.prepare("SELECT origin_thread FROM run")?;
            db.prepare("SELECT publish_zone FROM account")?;
            db.prepare("SELECT platform, handle FROM browser_post")?;
            db.prepare("SELECT skill_id FROM chat_skill_usage")?;
            assert_eq!(
                db.query_row("PRAGMA user_version", [], |r| r.get::<_, u32>(0))?,
                SCHEMA_VERSION
            );
        }
        Ok(())
    }

    #[test]
    fn repairs_early_browser_monitor_without_advancing_version() -> Result<()> {
        for missing in [&["platform", "handle"][..], &["platform"], &["handle"]] {
            let mut db = Connection::open_in_memory()?;
            migrate(&mut db)?;
            db.execute_batch(
                "PRAGMA foreign_keys=OFF;
                INSERT INTO browser_binding(id,owner,platform,account_id,handle,identity,checked_at)
                    VALUES('b','u','xhs','a','creator','uid',0);
                INSERT INTO browser_post(task,owner,binding,post,handle,link) VALUES
                    ('t','u','b','{}','original','https://example.test/work'),
                    ('old','u','unbound','{}',NULL,NULL),
                    ('other','else','b','{}',NULL,NULL);",
            )?;
            for field in missing {
                db.execute(&format!("ALTER TABLE browser_post DROP COLUMN {field}"), [])?;
            }
            assert!(
                db.prepare("SELECT p.platform,p.handle FROM browser_post p")
                    .is_err()
            );
            migrate(&mut db)?;
            migrate(&mut db)?;
            let row: (String, String, String) = db.query_row(
                "SELECT p.platform,p.handle,p.link FROM browser_post p WHERE task='t'",
                [],
                |r| Ok((r.get(0)?, r.get(1)?, r.get(2)?)),
            )?;
            let expected = if missing.contains(&"handle") {
                "creator"
            } else {
                "original"
            };
            assert_eq!(
                row,
                (
                    "xhs".into(),
                    expected.into(),
                    "https://example.test/work".into()
                )
            );
            assert_eq!(db.query_row("SELECT count(*) FROM browser_post WHERE task!='t' AND platform IS NULL AND handle IS NULL",[], |r| r.get::<_,i64>(0))?,2);
            assert_eq!(
                db.query_row("PRAGMA user_version", [], |r| r.get::<_, u32>(0))?,
                SCHEMA_VERSION
            );
        }
        Ok(())
    }

    #[test]
    fn migrates_fresh_db_to_latest() {
        let s = Store::memory().unwrap();
        assert_eq!(s.schema_version().unwrap(), SCHEMA_VERSION);
        let tables: Vec<String> = s
            .conn()
            .prepare("SELECT name FROM sqlite_master WHERE type='table' ORDER BY name")
            .unwrap()
            .query_map([], |r| r.get(0))
            .unwrap()
            .collect::<Result<_, _>>()
            .unwrap();
        for t in [
            "devices",
            "phone",
            "persona",
            "account",
            "memory",
            "errand_trace",
            "skill",
            "skill_version",
            "skill_patch",
            "job",
            "run",
            "run_step",
            "progress",
            "commit_log",
            "ask",
            "draft",
            "content",
            "snapshot",
            "thread",
            "message",
            "ledger",
            "setting",
        ] {
            assert!(tables.iter().any(|x| x == t), "missing table {t}");
        }
    }

    #[test]
    fn reopening_is_idempotent_and_keeps_data() {
        let dir = std::env::temp_dir().join(format!("loop-store-{}", std::process::id()));
        let path = dir.join("t.db");
        {
            let s = Store::open(&path).unwrap();
            s.conn()
                .execute(
                    "INSERT INTO setting(key, value) VALUES ('theme', '\"dark\"')",
                    [],
                )
                .unwrap();
        }
        let s = Store::open(&path).unwrap();
        assert_eq!(s.schema_version().unwrap(), SCHEMA_VERSION);
        let v: String = s
            .conn()
            .query_row("SELECT value FROM setting WHERE key='theme'", [], |r| {
                r.get(0)
            })
            .unwrap();
        let owner = s.executor_lock().unwrap().unwrap();
        let other = Store::open(&path).unwrap();
        assert!(other.executor_lock().is_err());
        drop(owner);
        assert!(other.executor_lock().unwrap().is_some());
        drop(other);
        assert_eq!(v, "\"dark\"");
        drop(s);
        std::fs::remove_dir_all(dir).ok();
    }

    #[test]
    fn upgrades_prototype_db_without_losing_devices() {
        // A database created by the echo-hand prototype: devices table, user_version 0.
        let conn = Connection::open_in_memory().unwrap();
        conn.execute_batch(
            "CREATE TABLE devices (serial TEXT PRIMARY KEY, alias TEXT NOT NULL DEFAULT '',
             group_name TEXT NOT NULL DEFAULT '', tags TEXT NOT NULL DEFAULT '[]', note TEXT NOT NULL DEFAULT '',
             remote_addr TEXT, updated_at INTEGER NOT NULL DEFAULT (strftime('%s','now')));
             INSERT INTO devices(serial, alias) VALUES ('10.0.0.2:5555', '一号机');",
        )
        .unwrap();
        let s = Store::init(conn).unwrap();
        assert_eq!(s.schema_version().unwrap(), SCHEMA_VERSION);
        let alias: String = s
            .conn()
            .query_row(
                "SELECT alias FROM devices WHERE serial=?1",
                ["10.0.0.2:5555"],
                |row| row.get(0),
            )
            .unwrap();
        assert_eq!(alias, "一号机");
    }
}
