//! One durable, coalesced review per account. Only the database worker claims jobs.
use super::*;
use crate::{research, spaces};

pub(crate) struct Job {
    pub account: String,
    batch: String,
    lease: String,
    facts: Value,
    web: bool,
}

// Only used to project waiting status to the JS client, never as a date.
const WAIT_FOR_NEW_DATA: i64 = 9_007_199_254_740_991;

// Include only inputs. A generated report must never cause an immediate new model call.
fn batch(c: &Connection, account: &str, now: i64) -> Result<Option<String>> {
    let Some(plan) = plan(c, account)?.filter(|p| p.enabled && p.research) else {
        return Ok(None);
    };
    if !spaces::has(c, "ops", "insights")? {
        return Ok(None);
    }
    Ok(c.query_row("SELECT json_array(a.research_epoch,?2,
        (SELECT max(at) FROM snapshot WHERE account_id=a.id),
        (SELECT max(created_at) FROM cycle_review WHERE account_id=a.id),
        (SELECT max(rowid) FROM experiment_event WHERE account_id=a.id),
        (SELECT max(updated_at) FROM cycle_work WHERE account_id=a.id AND state IN ('declined','reviewed','closed')),
        (SELECT max(updated_at) FROM memory WHERE account_id=a.id AND kind IN ('example','rule','audience')),
        (SELECT max(created_at) FROM draft WHERE account_id=a.id AND kind='reply'),
        (SELECT max(rowid) FROM account_research WHERE account_id=a.id),
        (SELECT group_concat(b.id || ':' || b.revision) FROM business_reference b JOIN reference_access ra ON ra.reference_id=b.id WHERE ra.account_id=a.id),
        (SELECT max(review_at) FROM account_research r WHERE r.account_id=a.id AND r.epoch=a.research_epoch AND r.review_at<=?3 AND r.origin<>'withdraw'
            AND NOT EXISTS(SELECT 1 FROM account_research n WHERE n.previous=r.id)))
        FROM account a WHERE a.id=?1 AND a.removed_at IS NULL AND a.status NOT IN ('paused','bad')
        AND a.goal=?4 AND a.handle=?5 AND a.phone_id=?6",
        params![account,plan.revision,now,plan.goal,plan.handle,plan.phone_id],|r|r.get(0)).optional()?)
}

pub(super) fn owned_topic(c: &Connection, account: &str, thread: &str) -> Result<bool> {
    Ok(c.query_row(
        "SELECT EXISTS(SELECT 1 FROM thread WHERE memory_account=?1 AND id=?2)",
        params![account, thread],
        |r| r.get(0),
    )?)
}

pub(super) fn valid(c: &Connection, account: &str, id: &str, now: i64) -> Result<bool> {
    Ok(c.query_row("SELECT EXISTS(SELECT 1 FROM account_research r JOIN account a ON a.id=r.account_id
        WHERE r.id=?1 AND r.account_id=?2 AND r.epoch=a.research_epoch AND r.review_at>?3 AND r.origin<>'withdraw'
        AND NOT EXISTS(SELECT 1 FROM account_research n WHERE n.previous=r.id))",params![id,account,now],|r|r.get(0))?)
}

pub(crate) fn retire_ideas(c: &Connection, account: &str, now: i64) -> Result<()> {
    let rows=c.prepare("SELECT data FROM cycle_work WHERE account_id=?1 AND state='idea' AND source LIKE 'research:%'")?
        .query_map([account],|row|row.get::<_,String>(0))?.collect::<rusqlite::Result<Vec<_>>>()?;
    for row in rows {
        let mut w = decode(row)?;
        if let Some(id) = &w.research_id
            && !valid(c, account, id, now)?
        {
            w.save(c, "closed", "研究依据已变化，原建议存入历史", now)?;
        }
    }
    Ok(())
}

pub(super) fn enqueue(c: &Connection, account: &str, now: i64) -> Result<()> {
    retire_ideas(c, account, now)?;
    if let Some(key) = batch(c, account, now)? {
        c.execute("INSERT INTO research_job(account_id,batch,due) VALUES(?1,?2,?3)
            ON CONFLICT(account_id) DO UPDATE SET batch=excluded.batch,due=excluded.due,lease=NULL,attempts=0,error=NULL
            WHERE research_job.batch<>excluded.batch AND (research_job.lease IS NULL OR research_job.due<=excluded.due)", params![account,key,now])?;
    } else {
        c.execute("DELETE FROM research_job WHERE account_id=?1", [account])?;
    }
    Ok(())
}

pub(crate) fn claim(store: &Store, now: i64) -> Result<Option<Job>> {
    let mut c = store.conn();
    let tx = c.transaction_with_behavior(rusqlite::TransactionBehavior::Immediate)?;
    let row: Option<(String, String)> = tx
        .query_row(
            "SELECT account_id,batch FROM research_job WHERE due<=?1 ORDER BY due LIMIT 1",
            [now],
            |r| Ok((r.get(0)?, r.get(1)?)),
        )
        .optional()?;
    let Some((account, key)) = row else {
        return Ok(None);
    };
    if batch(&tx, &account, now)?.as_ref() != Some(&key) {
        enqueue(&tx, &account, now)?;
        tx.commit()?;
        return Ok(None);
    }
    let p = plan(&tx, &account)?.context("复盘计划已移除")?;
    let mut facts = research::evidence(&tx, &account, now)?;
    let report:Option<String>=tx.query_row("SELECT id FROM cycle_review WHERE rowid=(SELECT rowid FROM cycle_review WHERE account_id=?1 AND created_at>=?2
        ORDER BY created_at DESC,rowid DESC LIMIT 1) AND json_extract(data,'$.analyzedAt') IS NULL",
        params![account,p.started_at],|r|r.get(0)).optional()?;
    facts["reviewId"] = json!(report);
    facts["operatingPlan"] = json!(operating_state(&tx, &account)?);
    facts["focus"] = json!(p.focus);
    facts["target"] = json!(p.target);
    let lease = new_id("review");
    tx.execute(
        "UPDATE research_job SET lease=?2,due=?3,attempts=attempts+1 WHERE account_id=?1",
        params![account, lease, now + 3 * 60_000],
    )?;
    tx.commit()?;
    Ok(Some(Job {
        account,
        batch: key,
        lease,
        facts,
        web: p.research_web && crate::settings::web_research_on(),
    }))
}

impl Job {
    pub(crate) fn request(&self, store: &Store, dir: &Path) -> Result<Value> {
        let mut methods = Vec::new();
        for skill in crate::chat::ai_skills(dir, false) {
            if skill.source != "builtin"
                || !["operations.", "learning.", "platforms."]
                    .iter()
                    .any(|prefix| skill.id.starts_with(prefix))
            {
                continue;
            }
            let skill = skill.load_instructions()?;
            let Some(root) = skill.dir() else { continue };
            let mut references = serde_json::Map::new();
            for path in crate::chat::skill_files(&root)
                .into_iter()
                .filter(|p| p.starts_with("references/"))
            {
                references.insert(
                    path.clone(),
                    json!(crate::chat::read_skill_file(&root, &path)?),
                );
            }
            methods.push(json!({"id":skill.id,"description":skill.description,"instructions":skill.instructions,"references":references}));
        }
        let context = crate::memory::reply_context(
            store,
            &self.account,
            self.facts["goal"].as_str().unwrap_or_default(),
        )?;
        Ok(json!({"facts":self.facts,"context":context,"web":self.web,"methods":methods}))
    }
}

pub(crate) fn retry(store: &Store, job: &Job, error: &str, now: i64) -> Result<()> {
    let c = store.conn();
    c.execute("UPDATE research_job SET error=?3,due=CASE WHEN attempts>=3 THEN ?5 ELSE ?4+CASE WHEN attempts=1 THEN 300000 ELSE 1800000 END END,lease=NULL
        WHERE account_id=?1 AND lease=?2",params![job.account,job.lease,error.chars().take(240).collect::<String>(),now,WAIT_FOR_NEW_DATA])?;
    Ok(())
}

pub(crate) fn finish(store: &Store, job: &Job, response: &Value, now: i64) -> Result<()> {
    let mut c = store.conn();
    let tx = c.transaction_with_behavior(rusqlite::TransactionBehavior::Immediate)?;
    let account = &job.account;
    let owned: bool = tx.query_row(
        "SELECT EXISTS(SELECT 1 FROM research_job WHERE account_id=?1 AND lease=?2)",
        params![account, job.lease],
        |r| r.get(0),
    )?;
    if !owned {
        return Ok(());
    }
    if batch(&tx, account, now)?.as_ref() != Some(&job.batch) {
        tx.execute(
            "DELETE FROM research_job WHERE account_id=?1 AND lease=?2",
            params![account, job.lease],
        )?;
        enqueue(&tx, account, now)?;
        tx.commit()?;
        return Ok(());
    }
    let mut p = plan(&tx, account)?.context("计划已移除")?;
    if let Some(reason) = response["error"].as_str() {
        tx.execute(
            "UPDATE research_job SET error=?2,due=?3,lease=NULL WHERE account_id=?1",
            params![account, reason, WAIT_FOR_NEW_DATA],
        )?;
        tx.commit()?;
        return Ok(());
    }
    ensure!(
        !job.web || crate::settings::web_research_on(),
        "联网设置已变化，重新分析"
    );
    let summary = response["summary"]
        .as_str()
        .map(str::trim)
        .context("缺少复盘结果")?;
    ensure!(
        !summary.is_empty() && summary.chars().count() <= 800,
        "复盘结果长度不符"
    );
    if !response["finding"].is_null() {
        let f: research::Finding = serde_json::from_value(response["finding"].clone())?;
        let at = research::observed_at(&f, &job.facts, job.web.then_some(&response["urls"]), now)?;
        let saved = research::append(&tx, account, &f, "background", &job.facts, at, now)?;
        retire_ideas(&tx, account, now)?;
        if let Some(topic) = response["idea"]
            .as_str()
            .map(str::trim)
            .filter(|t| !t.is_empty() && t.chars().count() <= 180)
        {
            let busy:bool=tx.query_row("SELECT EXISTS(SELECT 1 FROM cycle_work WHERE account_id=?1 AND (state IN ('idea','waiting','generating','review','approved') OR (state='declined' AND updated_at>?2)))",params![account,now-p.hours*H],|r|r.get(0))?;
            let id = saved["id"].as_str().context("缺少研究编号")?;
            let source = format!("research:{id}");
            if !busy && !monitor::exists(&tx, account, &source)? {
                let mut w = Work::new(
                    &tx,
                    account,
                    source,
                    "ops",
                    topic.into(),
                    format!(
                        "{}\n适用范围：{}\n其他解释：{}\n下一步：{}",
                        f.finding, f.scope, f.counter, f.next
                    ),
                )?;
                w.trial = saved["trial"].as_str().map(str::to_owned);
                w.research_id = Some(id.to_owned());
                w.save(&tx, "idea", "来自账号研究", now)?;
            }
        }
    }
    p.strategy = summary.into();
    planner::save(&tx, &p)?;
    tx.execute(
        "UPDATE cycle_review SET data=json_set(data,'$.strategy',?2,'$.analyzedAt',?3)
        WHERE account_id=?1 AND id=?4 AND json_extract(data,'$.analyzedAt') IS NULL",
        params![account, summary, now, job.facts["reviewId"].as_str()],
    )?;
    tx.execute("INSERT INTO research_analysis(account_id,at,summary,review_id,batch) VALUES(?1,?2,?3,?4,?5)",
        params![account,now,summary,job.facts["reviewId"].as_str(),job.batch])?;
    let key = batch(&tx, account, now)?.context("复盘已失效")?;
    tx.execute(
        "UPDATE research_job SET batch=?2,due=?3,lease=NULL,error=NULL WHERE account_id=?1",
        params![account, key, i64::MAX],
    )?;
    tx.commit()?;
    Ok(())
}
