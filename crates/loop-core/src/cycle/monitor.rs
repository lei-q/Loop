use super::*;
use crate::spaces;
use crate::stats::{PostStat, Snapshot};

pub(super) fn snapshot(c: &Connection, id: &str) -> Result<Option<Snapshot>> {
    let row: Option<(i64, Option<i64>, String)> = c
        .query_row(
            "SELECT at, followers,posts FROM snapshot WHERE account_id=?1 ORDER BY at DESC LIMIT 1",
            [id],
            |r| Ok((r.get(0)?, r.get(1)?, r.get(2)?)),
        )
        .optional()?;
    row.map(|(at, followers, posts)| {
        Ok(Snapshot {
            account_id: id.into(),
            at,
            followers,
            posts: serde_json::from_str(&posts)?,
        })
    })
    .transpose()
}
pub(super) fn exists(c: &Connection, account: &str, source: &str) -> Result<bool> {
    Ok(c.query_row(
        "SELECT EXISTS(SELECT 1 FROM cycle_work WHERE account_id=?1 AND source=?2)",
        params![account, source],
        |r| r.get(0),
    )?)
}
pub(super) fn signal(
    c: &Connection,
    space: &str,
    account: &str,
    source: &str,
    kind: &str,
    title: &str,
    evidence: &str,
    now: i64,
) -> Result<Option<Work>> {
    if exists(c, account, source)? {
        return Ok(None);
    }
    let mut w = Work::new(
        c,
        account,
        source.into(),
        space,
        title.into(),
        evidence.into(),
    )?;
    w.save(c, kind, "空间提交发现", now)?;
    Ok(Some(w))
}
pub fn submit_signal(
    s: &Store,
    space: &str,
    account: &str,
    key: &str,
    kind: &str,
    title: &str,
    evidence: &str,
) -> Result<Work> {
    ensure!(
        spaces::available(s, space, "insights")?,
        "空间未安装或没有汇报能力"
    );
    ensure!(
        matches!(kind, "idea" | "alert" | "strategy") && (space == "ops" || kind != "idea"),
        "不支持此类汇报"
    );
    ensure!(
        !title.trim().is_empty()
            && !evidence.trim().is_empty()
            && key.len() <= 400
            && !key.is_empty()
            && title.chars().count() <= 180
            && evidence.chars().count() <= 3000,
        "请提供完整、简明的建议与依据"
    );
    let mut conn = s.conn();
    let tx = conn.transaction_with_behavior(rusqlite::TransactionBehavior::Immediate)?;
    ensure!(spaces::has(&tx, space, "insights")?, "空间已移除");
    let source = format!("space:{space}:{key}");
    let w = match signal(
        &tx,
        space,
        account,
        &source,
        kind,
        title,
        evidence,
        now_ms(),
    )? {
        Some(w) => w,
        None => decode(tx.query_row(
            "SELECT data FROM cycle_work WHERE account_id=?1 AND source=?2",
            params![account, source],
            |r| r.get(0),
        )?)?,
    };
    tx.commit()?;
    Ok(w)
}

// Import captions from Chat / NewTask, and reconnect the new review after cancelling a schedule.
pub fn sync_drafts(s: &Store) -> Result<()> {
    let mut conn = s.conn();
    let tx = conn.transaction_with_behavior(rusqlite::TransactionBehavior::Immediate)?;
    let items = tx
        .prepare(
            "SELECT d.id,p.id,p.account_id,p.title,p.body,p.media,p.brief,w.data FROM draft d
    JOIN content p ON p.id=json_extract(d.context,'$.content_id') AND p.account_id=d.account_id
    JOIN account a ON a.id=p.account_id LEFT JOIN cycle_work w ON w.content_id=p.id
    WHERE p.status='draft' AND a.removed_at IS NULL AND d.status='pending' AND d.kind='caption'
    AND (w.id IS NULL OR coalesce(json_extract(w.data,'$.draftId'),'')<>d.id)",
        )?
        .query_map([], |r| {
            Ok((
                r.get::<_, String>(0)?,
                r.get::<_, String>(1)?,
                r.get::<_, String>(2)?,
                r.get::<_, String>(3)?,
                r.get::<_, String>(4)?,
                r.get::<_, String>(5)?,
                r.get::<_, String>(6)?,
                r.get::<_, Option<String>>(7)?,
            ))
        })?
        .collect::<rusqlite::Result<Vec<_>>>()?;
    for (draft, cid, account, title, body, files, brief, record) in items {
        let mut w = if let Some(data) = record {
            decode(data)?
        } else {
            Work::new(
                &tx,
                &account,
                format!("content:{cid}"),
                "core",
                title.clone(),
                brief.clone(),
            )?
        };
        w.files = serde_json::from_str(&files)?;
        w.title = title;
        split_caption(&mut w, &body);
        if w.brief.is_empty() {
            w.brief = brief;
        }
        w.content_id = Some(cid);
        w.draft_id = Some(draft);
        w.planned_at = None;
        if let Some(intent) = w.intent_id.take() {
            if tx.query_row("SELECT EXISTS(SELECT 1 FROM task_intent WHERE id=?1)", [&intent], |r|r.get::<_,bool>(0))? {
                crate::task_intent::set_result_conn(&tx, &intent, "cancelled", None, Some("发布排期已取消"))?;
            }
        }
        w.run_id.clear();
        w.error.clear();
        w.save(&tx, "review", "文案与素材已进入统一审核", now_ms())?;
    }
    tx.commit()?;
    Ok(())
}

fn submitted(c: &Connection, w: &mut Work, at: i64, now: i64) -> Result<()> {
    w.submitted_at = Some(at);
    w.draft_id = None;
    w.error.clear();
    w.save(
        c,
        "verify",
        "发布流程执行结束。需要核实账号、作品与公开范围",
        now,
    )
}
fn reconcile(c: &Connection, w: &mut Work, now: i64, ops: bool) -> Result<()> {
    if w.snooze_until > 0 && w.snooze_until <= now {
        w.snooze_until = 0;
        w.save(c, &w.state.clone(), "提醒时间已到", now)?;
    }
    if w.state == "generating" && now - w.updated_at > 15 * 60_000 {
        w.error = "上次起草中断，素材已保留，请重试".into();
        w.save(c, "waiting", "生成超时", now)?;
    }
    if w.state == "queued" || (w.state == "preparing" && now - w.updated_at > 15 * 60_000) {
        if let Some(task) = &w.task_id {
            let status: Option<(String, Option<i64>, String)> = c
                .query_row(
                    "SELECT status,ended_at,coalesce(error,result,'') FROM errand WHERE id=?1",
                    [task],
                    |r| Ok((r.get(0)?, r.get(1)?, r.get(2)?)),
                )
                .optional()?;
            match status {
                Some((state, at, note)) if state == "done" => {
                    w.candidate = note.chars().take(500).collect();
                    submitted(c, w, at.unwrap_or(now), now)?;
                }
                Some((state, _, error)) if state == "failed" || state == "stopped" => {
                    w.error = error;
                    w.save(c, "failed", "分发未完成，请先核对原任务", now)?;
                }
                None => {
                    w.error = "原任务已移除，公开状态未知".into();
                    w.save(c, "failed", "无法核实执行状态", now)?;
                }
                _ => {}
            }
        } else if let Some(cid) = &w.content_id {
            let (status,run,at,err,planned,rid):(String,String,Option<i64>,String,Option<i64>,String)=c.query_row(
        "SELECT p.status,coalesce(r.status,''),coalesce(p.published_at,r.ended_at),coalesce(r.error,''),coalesce(r.planned_at,p.planned_at),coalesce(p.run_id,'')
         FROM content p LEFT JOIN run r ON r.id=p.run_id WHERE p.id=?1",[cid],|r|Ok((r.get(0)?,r.get(1)?,r.get(2)?,r.get(3)?,r.get(4)?,r.get(5)?)))?;
            w.run_id = rid;
            if status == "published" || run == "done" {
                submitted(c, w, at.unwrap_or(now), now)?;
            } else if status == "failed" || matches!(run.as_str(), "failed" | "cancelled") {
                w.error = err;
                w.save(c, "failed", "发布执行未完成，请核对后处理", now)?;
            } else if status == "scheduled" && (planned != w.planned_at || w.state == "preparing") {
                w.planned_at = planned;
                w.draft_id = None;
                w.save(c, "queued", "排期已更新", now)?;
            } else if status == "draft" && w.state == "preparing" {
                w.error = "上次授权未完成，请核实设备后再次确认".into();
                w.save(c, "approved", "未执行，等待重新授权", now)?;
            }
        }
    }
    if !matches!(
        w.state.as_str(),
        "verify" | "tracking" | "reviewed" | "followup"
    ) {
        return Ok(());
    }
    let start = w.submitted_at.unwrap_or(w.updated_at);
    if ops
        && !w.title.trim().is_empty()
        && let Some(snap) = snapshot(c, &w.account_id)?
    {
        let matches: Vec<_> = snap
            .posts
            .iter()
            .filter(|p| p.title.trim() == w.title.trim() && p.read_at.unwrap_or(snap.at) > start)
            .collect();
        if let [post] = matches.as_slice() {
            let at = post.read_at.unwrap_or(snap.at);
            let ambiguous:bool=c.query_row("SELECT EXISTS(SELECT 1 FROM cycle_work WHERE account_id=?1 AND id<>?2 AND trim(json_extract(data,'$.title'))=?3 AND json_extract(data,'$.submittedAt') IS NOT NULL)
          OR EXISTS(SELECT 1 FROM snapshot s, json_each(s.posts) p WHERE s.account_id=?1 AND s.at<=?4 AND trim(json_extract(p.value,'$.title'))=?3)",params![w.account_id,w.id,w.title.trim(),start],|r|r.get(0))?;
            if !ambiguous && w.state == "verify" && !w.candidate.starts_with("采集到同名") {
                w.candidate = "采集到同名作品，仍需核实公开范围。".into();
                w.save(c, "verify", "主页出现同名内容", now)?;
            } else if !ambiguous
                && w.state != "verify"
                && w.metrics.last().is_none_or(|last| last.at < at)
                && let (Some(likes), Some(saves), Some(comments)) =
                    (post.likes, post.saves, post.comments)
            {
                learn(
                    c,
                    w,
                    Outcome {
                        at,
                        likes,
                        saves,
                        comments,
                        source: "账号主页快照".into(),
                    },
                )?;
            }
        }
    }
    if w.state == "tracking" && now - start >= 24 * H {
        w.error = "尚未找到可以可靠匹配的完整数据。可在核实后手动补充赞、藏、评论。".into();
        w.save(c, "followup", "已到复盘时间，缺少可归因数据", now)?;
    }
    Ok(())
}

pub(super) fn learn(c: &Connection, w: &mut Work, m: Outcome) -> Result<()> {
    let now = now_ms();
    let sum = m.sum();
    let base = snapshot(c, &w.account_id)?.and_then(|s| {
        crate::stats::median(
            s.posts
                .iter()
                .filter(|p| p.title.trim() != w.title.trim())
                .filter_map(total)
                .collect(),
        )
    });
    let comparison = match base.filter(|b| *b > 0.0) {
        Some(b) => format!("为其余作品互动中位数的 {:.1} 倍", sum as f64 / b),
        _ => "可比作品不足，暂不判断相对表现".into(),
    };
    let angle = "对照相似作品，验证下一篇的切入点";
    let trend = w
        .metrics
        .last()
        .map(|last| format!("，较上次 {:+}", sum - last.sum()))
        .unwrap_or_default();
    w.lesson = format!(
        "赞评藏合计 {sum}{trend}，{comparison}。赞 {}、藏 {}、评论 {}。",
        m.likes, m.saves, m.comments
    );
    w.metrics.push(m);
    w.error.clear();
    if w.metrics.len() > 90 {
        w.metrics.remove(0);
    }
    w.save(c, "reviewed", "已记录表现，更新下一轮选题依据", now)?;
    if w.platform == "xhs"
        && spaces::has(c, "ops", "insights")?
        && planner::suggestions_enabled(c, &w.account_id)?
    {
        let key = format!("result:{}", w.id);
        let other:bool=c.query_row("SELECT EXISTS(SELECT 1 FROM cycle_work WHERE account_id=?1 AND state IN ('idea','waiting','generating','review','approved'))",[&w.account_id],|r|r.get(0))?;
        if !other && !exists(c, &w.account_id, &key)? {
            let mut next = Work::new(
                c,
                &w.account_id,
                key,
                "ops",
                format!("{} · {angle}", w.title),
                format!("上篇《{}》复盘：{}", w.title, w.lesson),
            )?;
            next.parent = w.id.clone();
            next.save(c, "idea", "来自已核实公开作品的效果反馈", now)?;
        }
    }
    Ok(())
}

pub(super) fn total(p: &PostStat) -> Option<i64> {
    Some(p.likes? + p.comments? + p.saves?)
}
pub(super) fn propose(
    c: &Connection,
    account: &str,
    now: i64,
    focus: &str,
    goal: &str,
    cadence: i64,
) -> Result<()> {
    let Some(snap) = snapshot(c, account)? else {
        return Ok(());
    };
    if now - snap.at > 7 * 24 * H {
        return Ok(());
    }
    let pending:bool=c.query_row("SELECT EXISTS(SELECT 1 FROM cycle_work WHERE account_id=?1 AND
   (state IN ('idea','waiting','generating','review','approved') OR (state='declined' AND updated_at>?2)))",params![account,now-cadence],|r|r.get(0))?;
    if pending {
        return Ok(());
    }
    let feedback:Option<(String,String,String)>=c.query_row("SELECT json_extract(data,'$.topic'),json_extract(data,'$.feedback'),json_extract(data,'$.state') FROM cycle_work WHERE account_id=?1 AND state IN ('declined','reviewed') ORDER BY updated_at DESC LIMIT 1",[account],|r| Ok((r.get(0)?,r.get(1)?,r.get(2)?))).optional()?;
    let score = |p: &PostStat| match focus {
        "saves" => p.saves,
        "comments" => p.comments,
        _ => total(p),
    };
    let label = match focus {
        "saves" => "收藏",
        "comments" => "评论",
        _ => "赞评藏",
    };
    let mut candidates = snap
        .posts
        .iter()
        .filter(|p| {
            !p.title.trim().is_empty()
                && score(p).is_some_and(|v| v > 0)
                && p.read_at.unwrap_or(snap.at) == snap.at
        })
        .collect::<Vec<_>>();
    candidates.sort_by_key(|p| {
        let repeat = feedback
            .as_ref()
            .is_some_and(|(topic, _, state)| state == "declined" && topic.contains(p.title.trim()));
        (repeat, std::cmp::Reverse(score(p)))
    });
    let Some(p) = candidates.first() else {
        return Ok(());
    };
    let Some(base) = crate::stats::median(
        snap.posts
            .iter()
            .filter(|q| q.title != p.title && q.read_at.unwrap_or(snap.at) == snap.at)
            .filter_map(score)
            .collect(),
    ) else {
        return Ok(());
    };
    let value = score(p).unwrap_or_default();
    if (value as f64) <= base || (goal.is_empty() && (value as f64) < base * 1.5) {
        return Ok(());
    }
    let source = format!("stats:{}:{}", snap.at, p.title);
    if exists(c, account, &source)? || c.query_row("SELECT EXISTS(SELECT 1 FROM cycle_work WHERE account_id=?1 AND source LIKE 'stats:%' AND updated_at>?2 AND state NOT IN ('declined','closed'))",params![account,now-cadence],|r|r.get::<_,bool>(0))? {
        return Ok(());
    }
    let angular = match focus {
        "comments" => "什么问题值得读者参与？",
        "saves" => "哪些细节值得保留复用？",
        "followers" => "如何验证读者愿意持续关注？",
        _ => "下一篇值得验证什么？",
    };
    let mut evidence = format!(
        "《{}》{label} {value}，其余作品中位数 {base:.1}。同一账号的最新采集结果，不代表因果。",
        p.title
    );
    if !goal.is_empty() {
        evidence.push_str(&format!(" 目标：{goal}。"));
    }
    let recent:Option<String>=c.query_row("SELECT json_extract(data,'$.strategy') FROM cycle_review WHERE account_id=?1 AND json_extract(data,'$.goal')=?2 AND json_extract(data,'$.fresh')=1 ORDER BY created_at DESC LIMIT 1",params![account,goal],|r|r.get(0)).optional()?;
    if let Some(strategy) = recent {
        evidence.push_str(&format!(" 当前策略：{strategy}"));
    }
    let mut topic = format!("{} · {angular}", p.title);
    if let Some((previous, why, state)) = feedback
        && state == "declined"
    {
        if previous.contains(p.title.trim()) {
            topic = format!("{} · 换一个角度，先收集读者最关心的细节", p.title);
        }
        if !why.is_empty() {
            evidence.push_str(&format!(" 上次反馈（本轮参考）：{why}"));
        }
    }
    let comment:Option<String>=c.query_row("SELECT json_extract(context,'$.comment.text') FROM draft WHERE account_id=?1 AND kind='reply' AND created_at>=?2 AND json_extract(context,'$.comment.text') IS NOT NULL ORDER BY created_at DESC LIMIT 1",params![account,now-7*24*H],|r|r.get(0)).optional()?;
    if let Some(text) = comment {
        evidence.push_str(&format!(
            " 账号近期评论（未确认属于本篇）：{}",
            text.chars().take(140).collect::<String>()
        ));
    }
    let mut w = Work::new(c, account, source, "ops", topic, evidence)?;
    w.history.push(Event {
        at: snap.at,
        state: "observation".into(),
        note: format!(
            "采集到《{}》，赞 {:?}、藏 {:?}、评论 {:?}",
            p.title, p.likes, p.saves, p.comments
        )
        .replace("Some(", "")
        .replace(')', "")
        .replace("None", "未知"),
    });
    w.save(c, "idea", "基于实际作品对比提出选题", now)?;
    Ok(())
}

pub fn tick(s: &Store, now: i64) -> Result<bool> {
    let before = s.conn().total_changes();
    sync_drafts(s)?;
    let mut conn = s.conn();
    let tx = conn.transaction_with_behavior(rusqlite::TransactionBehavior::Immediate)?;
    let ops = spaces::has(&tx, "ops", "insights")?;
    tx.execute(
        "DELETE FROM cycle_upload WHERE created_at<?1",
        [now - 2 * H],
    )?;
    tx.execute("UPDATE ask SET status='dismissed',resolved_at=?1 WHERE status='open' AND id IN
 (SELECT w.id FROM cycle_work w JOIN account a ON w.account_id=a.id WHERE a.removed_at IS NOT NULL)",[now])?;
    let work=tx.prepare("SELECT w.data FROM cycle_work w JOIN account a ON w.account_id=a.id WHERE a.removed_at IS NULL AND
 (w.state IN ('queued','preparing','generating','tracking','verify','followup') OR (w.state='reviewed' AND w.updated_at>?1) OR json_extract(w.data,'$.snoozeUntil')>0)")?
 .query_map([now-30*24*H],|r|r.get::<_,String>(0))?.collect::<rusqlite::Result<Vec<_>>>()?;
    for row in work {
        let mut w = decode(row)?;
        reconcile(&tx, &mut w, now, ops)?;
    }
    if ops {
        let accounts=tx.prepare("SELECT id,coalesce(goal,''),status,status_note FROM account WHERE removed_at IS NULL AND platform='xhs'")?
     .query_map([],|r| Ok((r.get::<_,String>(0)?,r.get::<_,String>(1)?,r.get::<_,String>(2)?,r.get::<_,String>(3)?)))?.collect::<rusqlite::Result<Vec<_>>>()?;
        for (id, goal, status, note) in accounts {
            let now_ok = !matches!(status.as_str(), "paused" | "bad");
            if !now_ok {
                let alert:bool=tx.query_row("SELECT EXISTS(SELECT 1 FROM ask WHERE account_id=?1 AND status='open' AND kind IN ('verify','login','face','pay'))",[&id],|r|r.get(0))?;
                if !alert {
                    signal(
                        &tx,
                        "ops",
                        &id,
                        &format!("account:{status}:{}", &note),
                        "alert",
                        "账号需要检查",
                        &note,
                        now,
                    )?;
                }
            } else {
                let mut st=tx.prepare("SELECT data FROM cycle_work WHERE account_id=?1 AND state='alert' AND source LIKE 'account:%'")?;
                let alerts = st
                    .query_map([&id], |r| r.get::<_, String>(0))?
                    .collect::<rusqlite::Result<Vec<_>>>()?;
                for data in alerts {
                    let mut alert = decode(data)?;
                    alert.save(&tx, "closed", "账号状态已恢复", now)?;
                }
            }
            planner::advance(&tx, &id, &goal, now_ok, now)?;
        }
    }
    tx.commit()?;
    Ok(conn.total_changes() != before)
}
