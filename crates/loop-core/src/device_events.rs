//! Durable local signals. Never store notification contents or execute instructions
//! from them. Existing enabled reply jobs are the only automatically advanced jobs.
use crate::{Store, runlog::now_ms};
use anyhow::{Result, ensure};
use loop_device::device::Notice;
use rusqlite::{OptionalExtension, params};
use serde_json::{Value, json};
use sha2::{Digest, Sha256};

pub fn allowed(store: &Store, phone: &str) -> Result<()> {
    let reason:Option<String>=store.conn().query_row(
        "SELECT reason FROM phone_link WHERE phone_id=?1 AND (mode='paused' OR state<>'online')",
        [phone],|r|r.get(0)).optional()?;
    if let Some(reason) = reason {
        anyhow::bail!("手机暂不可用，请检查设备连接。{reason}")
    }
    Ok(())
}

pub fn page(
    store: &Store,
    since: Option<i64>,
    phone: Option<&str>,
    account: Option<&str>,
    app: Option<&str>,
) -> Result<Value> {
    filtered_page(store, since, phone, account, app, None)
}
pub fn filtered_page(
    store: &Store,
    since: Option<i64>,
    phone: Option<&str>,
    account: Option<&str>,
    app: Option<&str>,
    kind: Option<&str>,
) -> Result<Value> {
    let c = store.conn();
    let (oldest, latest): (i64, i64) = c.query_row(
        "SELECT coalesce(min(seq),0),coalesce(max(seq),0) FROM device_event",
        [],
        |r| Ok((r.get(0)?, r.get(1)?)),
    )?;
    let mut stmt=c.prepare("SELECT seq,kind,phone_id,account_id,app,object_id,at,seen FROM device_event
        WHERE (?1 IS NULL OR seq>?1) AND (?2 IS NULL OR phone_id=?2) AND (?3 IS NULL OR account_id=?3)
        AND (?4 IS NULL OR app=?4) AND (?5 IS NULL OR kind=?5) ORDER BY CASE WHEN ?1 IS NULL THEN -seq ELSE seq END LIMIT 51")?;
    let mut items=stmt.query_map(params![since,phone,account,app,kind],|r|Ok(json!({
        "seq":r.get::<_,i64>(0)?, "kind":r.get::<_,String>(1)?, "phoneId":r.get::<_,Option<String>>(2)?,
        "accountId":r.get::<_,Option<String>>(3)?, "app":r.get::<_,Option<String>>(4)?,
        "objectId":r.get::<_,String>(5)?, "at":r.get::<_,i64>(6)?, "seen":r.get::<_,bool>(7)?
    })))?.collect::<rusqlite::Result<Vec<_>>>()?;
    let more = items.len() > 50;
    items.truncate(50);
    let next = if more && since.is_some() {
        items[49]["seq"].as_i64().unwrap()
    } else {
        latest
    };
    Ok(
        json!({"items":items,"next":next,"more":more,"missed":since.is_some_and(|n|n>latest || n<oldest-1)}),
    )
}

/// Find a new inbound social notification that has not yet been surfaced in
/// the conversation that launched a recent messaging task. Notification text
/// stays out of the desktop transcript, while the user still gets a durable
/// reminder to open the app and reply.
pub fn next_inbound_reminder(
    store: &Store,
    phone: &str,
    app: &str,
) -> Result<Option<(i64, String)>> {
    let row = store
        .conn()
        .query_row(
            "SELECT e.seq,
                (SELECT x.thread_id FROM errand x
                 WHERE x.phone_id=e.phone_id AND x.app=e.app AND x.thread_id<>''
                   AND x.status IN ('done','failed','stopped')
                   AND x.created_at>=?3
                   AND (x.goal LIKE '%发送%' OR x.goal LIKE '%回复%' OR x.goal LIKE '%评论%' OR x.goal LIKE '%私信%')
                 ORDER BY coalesce(x.ended_at,x.created_at) DESC LIMIT 1)
             FROM device_event e
             WHERE e.kind='comment.new' AND e.phone_id=?1 AND e.app=?2
               AND NOT EXISTS(
                 SELECT 1 FROM message m
                 WHERE json_extract(m.refs,'$.deviceEventSeq')=e.seq
               )
             ORDER BY e.seq LIMIT 1",
            params![phone, app, now_ms() - 24 * 60 * 60 * 1000],
            |r| Ok((r.get::<_, i64>(0)?, r.get::<_, Option<String>>(1)?)),
        )
        .optional()?;
    Ok(row.and_then(|(seq, thread)| thread.map(|thread| (seq, thread))))
}

pub fn watch_business(store: &Store, phone: &str, app: &str, on: bool) -> Result<()> {
    // Notification reading is a read-only phone capability. Accept any valid
    // Android package so a new social app does not need a separate hard-coded
    // branch before Loop can remind the user about an inbound message.
    ensure!(
        app.len() <= 255
            && app.contains('.')
            && app.split('.').all(|part| !part.is_empty()
                && part.chars().all(|c| c.is_ascii_alphanumeric() || c == '_')),
        "应用标识无效"
    );
    let mut c = store.conn();
    let tx = c.transaction()?;
    ensure!(tx.execute("INSERT INTO notice_source(phone_id,app,business)
        SELECT id,?2,?3 FROM phone WHERE id=?1 AND removed_at IS NULL
        ON CONFLICT(phone_id,app) DO UPDATE SET business=excluded.business,checked_at=NULL,available=NULL
        WHERE business<>excluded.business",params![phone,app,on])?==1
        || tx.query_row("SELECT EXISTS(SELECT 1 FROM notice_source WHERE phone_id=?1 AND app=?2 AND business=?3)",params![phone,app,on],|r|r.get::<_,bool>(0))?,"设备已移除");
    if !on {
        tx.execute(
            "DELETE FROM device_event WHERE phone_id=?1 AND app=?2 AND kind='business.lead'",
            [phone, app],
        )?;
    }
    tx.commit()?;
    Ok(())
}

pub struct Source {
    pub phone: String,
    pub endpoint: String,
    pub app: String,
    pub business: bool,
    pub jobs: Vec<(String, String)>,
}
pub fn sources(store: &Store) -> Result<Vec<Source>> {
    let c = store.conn();
    let mut stmt=c.prepare("WITH enabled AS (
        SELECT a.phone_id,a.platform app,0 business,j.id job,a.id account FROM job j JOIN account a ON a.id=j.account_id
        WHERE j.enabled=1 AND a.status NOT IN ('paused','bad','need') AND a.removed_at IS NULL
        AND j.skill_id=a.platform||'.reply_comments'
        UNION ALL SELECT phone_id,app,1,NULL,NULL FROM notice_source WHERE business=1)
        SELECT p.id,p.endpoint,e.app,e.business,e.job,e.account FROM enabled e JOIN phone p ON p.id=e.phone_id
        LEFT JOIN phone_link l ON l.phone_id=p.id WHERE p.removed_at IS NULL AND coalesce(l.state,'online')='online'
        AND coalesce(l.mode,'auto')='auto' ORDER BY p.id,e.app")?;
    let mut rows = stmt.query([])?;
    let mut sources: Vec<Source> = vec![];
    while let Some(r) = rows.next()? {
        let (phone, mut app): (String, String) = (r.get(0)?, r.get(2)?);
        if !r.get::<_, bool>(3)? {
            let Ok(platform) = crate::social::platform(&app) else {
                continue;
            };
            app = platform.package;
        }
        let s = if let Some(index) = sources
            .iter()
            .position(|s| s.phone == phone && s.app == app)
        {
            &mut sources[index]
        } else {
            sources.push(Source {
                phone,
                app,
                endpoint: r.get(1)?,
                business: false,
                jobs: vec![],
            });
            sources.last_mut().unwrap()
        };
        s.business |= r.get::<_, bool>(3)?;
        if let Some(job) = r.get::<_, Option<String>>(4)? {
            s.jobs.push((job, r.get(5)?));
        }
    }
    Ok(sources)
}

/// Establish a baseline on first access. Deduplicate per source across process
/// restarts, including updates that reuse a notification's key and timestamp.
pub fn ingest(store: &Store, source: &Source, notes: Option<&[Notice]>) -> Result<usize> {
    let Source {
        phone,
        app,
        endpoint,
        jobs,
        business,
    } = source;
    let mut c = store.conn();
    let tx = c.transaction()?;
    if !tx.query_row("SELECT EXISTS(SELECT 1 FROM phone p LEFT JOIN phone_link l ON l.phone_id=p.id
        WHERE p.id=?1 AND p.endpoint=?2 AND p.removed_at IS NULL AND coalesce(l.state,'online')='online' AND coalesce(l.mode,'auto')='auto')",
        [phone,endpoint], |r|r.get::<_,bool>(0))? {return Ok(0)}
    let mut current = Vec::new();
    for (job, account) in jobs {
        let counts:Option<i64>=tx.query_row("SELECT (SELECT count(*) FROM account b WHERE b.phone_id=a.phone_id AND b.platform=a.platform AND b.removed_at IS NULL)
            FROM job j JOIN account a ON a.id=j.account_id
            WHERE j.id=?1 AND j.account_id=?2 AND j.enabled=1 AND j.skill_id=a.platform||'.reply_comments'
            AND a.phone_id=?3 AND a.removed_at IS NULL AND a.status NOT IN ('bad','need','paused')",
            params![job,account,phone],|r|r.get(0)).optional()?;
        if counts == Some(1) {
            current.push((job, account));
        }
    }
    let jobs = current;
    let now = now_ms();
    let (baseline, enabled): (bool, bool) = tx
        .query_row(
            "SELECT checked_at IS NULL,business FROM notice_source WHERE phone_id=?1 AND app=?2",
            [phone, app],
            |r| Ok((r.get(0)?, r.get(1)?)),
        )
        .optional()?
        .unwrap_or((true, false));
    tx.execute("INSERT INTO notice_source(phone_id,app,checked_at,available) VALUES(?1,?2,?3,?4)
        ON CONFLICT(phone_id,app) DO UPDATE SET checked_at=coalesce(excluded.checked_at,checked_at),available=excluded.available",
        params![phone,app,notes.map(|_|now),notes.is_some()])?;
    let mut count = 0;
    let mut comment = false;
    for n in notes
        .unwrap_or_default()
        .iter()
        .filter(|n| n.package == *app)
    {
        let value = format!("{} {}", n.title, n.text).to_lowercase();
        if [
            "验证码",
            "口令",
            "密码",
            "支付",
            "登录",
            "转账",
            "otp",
            "verification code",
            "password",
        ]
        .iter()
        .any(|k| value.contains(k))
        {
            continue;
        }
        let inbound = (!jobs.is_empty() || *business)
            && crate::orchestrator::is_inbound_notice(&n.title, &n.text);
        let reply = !jobs.is_empty() && crate::orchestrator::is_comment_notice(&n.title, &n.text);
        let lead = *business
            && enabled
            && [
                "报价",
                "合作",
                "价格",
                "多少钱",
                "询价",
                "预算",
                "合同",
                "档期",
                "商务",
                "投放",
                "询盘",
            ]
            .iter()
            .any(|k| value.contains(k));
        if !inbound && !lead {
            continue;
        }
        let signature = format!(
            "{:x}",
            Sha256::digest(serde_json::to_vec(&(
                phone, app, &n.key, n.when, &n.title, &n.text
            ))?)
        );
        let known = tx.execute(
            "UPDATE notice_seen SET at=?4 WHERE phone_id=?1 AND app=?2 AND signature=?3",
            params![phone, app, signature, now],
        )? > 0;
        if known {
            continue;
        }
        tx.execute(
            "INSERT INTO notice_seen VALUES(?1,?2,?3,?4)",
            params![phone, app, signature, now],
        )?;
        if baseline {
            continue;
        }
        // Do not infer a recipient from an app shared by several accounts.
        let account = (jobs.len() == 1).then(|| &jobs[0].1);
        for (kind, active, owner) in [
            ("comment.new", inbound, account),
            ("business.lead", lead, None),
        ] {
            if active {
                count += tx.execute(
                    "INSERT OR IGNORE INTO device_event(kind,phone_id,account_id,app,object_id)
                    VALUES(?1,?2,?3,?4,?5)",
                    params![kind, phone, owner, app, signature],
                )?;
            }
        }
        comment |= reply;
    }
    if comment && jobs.len() == 1 {
        let (job, account) = &jobs[0];
        tx.execute("UPDATE job SET next_at=?1 WHERE id=?2 AND enabled=1 AND account_id=?3 AND (next_at IS NULL OR next_at>?1)
            AND EXISTS(SELECT 1 FROM account WHERE id=?3 AND phone_id=?4 AND removed_at IS NULL AND status NOT IN ('bad','need','paused'))
            AND NOT EXISTS(SELECT 1 FROM run WHERE job_id=?2 AND status IN ('queued','yielded','running','waiting'))",
            params![now,job,account,phone])?;
    }
    tx.execute(
        "DELETE FROM notice_seen WHERE phone_id=?1 AND app=?2 AND at<?3",
        params![phone, app, now - 7 * 86_400_000],
    )?;
    tx.commit()?;
    Ok(count)
}

#[cfg(test)]
mod tests {
    use super::*;
    fn setup() -> Store {
        let s = Store::memory().unwrap();
        s.conn().execute_batch("INSERT INTO phone(id,name,region,endpoint) VALUES('p','P','cn','adb:test');
            INSERT INTO persona(id,name) VALUES('x','x');
            INSERT INTO account(id,phone_id,persona_id,platform,handle) VALUES('a','p','x','xhs','@a');
            INSERT INTO skill(id,app) VALUES ('xhs.reply_comments','');
            INSERT INTO job(id,account_id,skill_id,schedule,priority,next_at) VALUES('j','a','xhs.reply_comments','every 2h',10,9999999999999);").unwrap();
        s
    }
    #[test]
    fn baseline_dedup_revoke_and_sensitive_text() -> Result<()> {
        let s = setup();
        let app = "com.xingin.xhs";
        watch_business(&s, "p", app, true)?;
        let list = sources(&s)?;
        assert_eq!(list.len(), 1);
        let source = &list[0];
        let mut n = Notice {
            key: "abc".into(),
            when: 123,
            title: "小王".into(),
            text: "评论了合作报价".into(),
            package: app.into(),
        };
        assert_eq!(ingest(&s, source, Some(&[n.clone()]))?, 0);
        n.text.push_str("多少钱");
        assert_eq!(ingest(&s, source, Some(&[n.clone()]))?, 2);
        assert_eq!(ingest(&s, &sources(&s)?[0], Some(&[n.clone()]))?, 0);
        assert!(
            s.conn()
                .query_row("SELECT next_at FROM job", [], |r| r.get::<_, i64>(0))?
                <= now_ms()
        );
        let p = page(&s, None, Some("p"), None, Some(app))?;
        assert!(!p.to_string().contains("小王") && !p.to_string().contains("多少钱"));
        assert_eq!(
            page(&s, None, None, Some("a"), None)?["items"]
                .as_array()
                .unwrap()
                .len(),
            1
        );
        n.text.push_str("验证码");
        assert_eq!(ingest(&s, source, Some(&[n.clone()]))?, 0);
        watch_business(&s, "p", app, false)?;
        n.text = "报价".into();
        assert_eq!(ingest(&s, source, Some(&[n]))?, 0);
        assert_eq!(
            page(&s, None, None, None, None)?["items"]
                .as_array()
                .unwrap()
                .len(),
            1
        );
        Ok(())
    }
    #[test]
    fn shared_app_or_revoked_job_never_advances_a_reply() -> Result<()> {
        let s = setup();
        let source = sources(&s)?.remove(0);
        ingest(&s, &source, Some(&[]))?;
        s.conn().execute_batch("INSERT INTO account(id,phone_id,persona_id,platform,handle) VALUES('b','p','x','xhs','@b');")?;
        let n = Notice {
            package: source.app.clone(),
            when: 1,
            key: "k".into(),
            title: "".into(),
            text: "评论了你的笔记".into(),
        };
        assert_eq!(ingest(&s, &source, Some(std::slice::from_ref(&n)))?, 0);
        s.conn().execute_batch(
            "UPDATE account SET removed_at=1 WHERE id='b';UPDATE job SET enabled=0;",
        )?;
        assert_eq!(ingest(&s, &source, Some(&[n]))?, 0);
        assert_eq!(
            s.conn()
                .query_row("SELECT next_at FROM job", [], |r| r.get::<_, i64>(0))?,
            9999999999999
        );
        Ok(())
    }

    #[test]
    fn inbound_notice_is_linked_once_to_the_recent_write_topic() -> Result<()> {
        let s = setup();
        let app = "com.xingin.xhs";
        watch_business(&s, "p", app, true)?;
        let source = sources(&s)?.remove(0);
        ingest(&s, &source, Some(&[]))?;
        let thread = crate::chat::new_thread(&s, "回复消息", &[])?;
        s.conn().execute(
            "INSERT INTO errand(id,thread_id,message_id,phone_id,goal,app,status,created_at,ended_at)
             VALUES('e1',?1,'m1','p','发送三条消息',?2,'done',?3,?3)",
            params![thread, app, now_ms()],
        )?;
        let notice = Notice {
            key: "new-reply".into(),
            when: now_ms(),
            title: "小王".into(),
            text: "回复了你".into(),
            package: app.into(),
        };
        assert_eq!(ingest(&s, &source, Some(&[notice]))?, 1);
        let (seq, linked) = next_inbound_reminder(&s, "p", app)?.unwrap();
        assert_eq!(linked, thread);
        crate::chat::add_message(
            &s,
            &linked,
            "loop",
            "请回复",
            &json!({"deviceEventSeq":seq}),
        )?;
        assert!(next_inbound_reminder(&s, "p", app)?.is_none());
        Ok(())
    }
    #[test]
    fn result_and_human_signals_are_transactional_and_paged() -> Result<()> {
        let s = setup();
        s.conn().execute_batch("INSERT INTO run(id,phone_id,account_id,skill_id,skill_version,priority,status) VALUES('r','p','a','xhs.reply_comments',1,1,'running');
          UPDATE run SET status='done'; UPDATE run SET status='done';
          INSERT INTO ask(id,kind,account_id,title) VALUES('v','login','a','不记录此内容');
          INSERT INTO transfer(id,batch,phone_id,direction,name,local_path,remote_path,created_at) VALUES('f','b','p','down','不记录此内容','x','x',1);
          UPDATE transfer SET status='done';")?;
        let first = page(&s, Some(0), Some("p"), None, None)?;
        assert_eq!(first["items"].as_array().unwrap().len(), 3);
        assert!(!first.to_string().contains("不记录此内容"));
        s.conn().execute_batch("WITH RECURSIVE numbers(i) AS (SELECT 1 UNION ALL SELECT i+1 FROM numbers WHERE i<120)
          INSERT INTO device_event(kind,object_id) SELECT 'task.done',i FROM numbers; DELETE FROM device_event WHERE seq<=3;")?;
        let batch = page(&s, Some(1), None, None, None)?;
        assert_eq!(batch["more"], true);
        assert_eq!(batch["missed"], true);
        assert_eq!(
            page(&s, batch["next"].as_i64(), None, None, None)?["items"][0]["seq"],
            54
        );
        Ok(())
    }
}
