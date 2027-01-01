//! Durable monitoring and submitted-post follow-up. All writes pin a binding generation.
use super::*;
use crate::runlog::now_ms;

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
pub struct ResultRow {
    #[serde(skip_serializing_if = "Option::is_none")]
    pub distribution: Option<crate::social::Distribution>,
    pub task: String,
    pub binding: String,
    pub platform: String,
    pub handle: String,
    pub title: String,
    pub submitted_at: i64,
    pub link: Option<String>,
    pub candidate: Option<String>,
    pub link_checked: Option<i64>,
}
pub fn results(s: &Store, owner: &str) -> Result<Vec<ResultRow>> {
    let c = s.conn();
    let mut stmt=c.prepare("SELECT p.task,p.binding,p.platform,p.handle,
 coalesce(nullif(json_extract(p.post,'$.title'),''),substr(json_extract(p.post,'$.body'),1,80)),e.ended_at,p.link,p.candidate,p.link_checked,json_extract(p.post,'$.distribution')
 FROM browser_post p JOIN errand e ON p.task=e.id
 WHERE p.platform IS NOT NULL AND p.owner=?1 AND e.status='done' ORDER BY e.ended_at DESC")?;
    Ok(stmt
        .query_map([owner], |r| {
            Ok(ResultRow {
                task: r.get(0)?,
                binding: r.get(1)?,
                platform: r.get(2)?,
                handle: r.get(3)?,
                title: r.get(4)?,
                submitted_at: r.get(5)?,
                link: r.get(6)?,
                candidate: r.get(7)?,
                link_checked: r.get(8)?,
                distribution: r
                    .get::<_, Option<String>>(9)?
                    .and_then(|d| serde_json::from_str(&d).ok()),
            })
        })?
        .collect::<rusqlite::Result<Vec<_>>>()?)
}
pub fn link_result(
    s: &Store,
    owner: &str,
    task: &str,
    url: Option<&str>,
    confirm: bool,
) -> Result<()> {
    ensure!(!confirm || url.is_some(), "请先核对作品链接");
    let n=s.conn().execute("UPDATE OR IGNORE browser_post SET link_checked=?4,
 link=CASE WHEN ?5 THEN ?3 ELSE NULL END, candidate=CASE WHEN ?5 THEN NULL ELSE coalesce(?3,candidate) END
 WHERE owner=?1 AND task=?2 AND link IS NULL AND EXISTS(SELECT 1 FROM errand e WHERE e.id=?2 AND e.status='done')
 AND EXISTS(SELECT 1 FROM browser_binding b WHERE b.id=browser_post.binding AND b.owner=?1)",
 params![owner,task,url,now_ms(),confirm])?;
    ensure!(n == 1, "链接已用于其他任务，或发布记录已变化");
    Ok(())
}

pub fn schedule(s: &Store, owner: &str, id: &str, minutes: i64) -> Result<()> {
    ensure!(
        matches!(minutes, 0 | 30 | 60 | 180 | 360 | 1440),
        "请选择有效检查间隔"
    );
    ensure!(
        s.conn().execute(
            "UPDATE browser_binding SET interval_min=?3,next_check=0 WHERE owner=?1 AND id=?2",
            params![owner, id, minutes]
        )? == 1,
        "绑定已变化"
    );
    Ok(())
}
pub fn acknowledge(s: &Store, owner: &str, id: &str, alert: &str) -> Result<()> {
    ensure!(
        s.conn().execute(
            "UPDATE browser_binding SET alert=NULL WHERE owner=?1 AND id=?2 AND alert=?3",
            params![owner, id, alert]
        )? == 1,
        "提醒已更新，请刷新"
    );
    Ok(())
}
pub fn alerts(s: &Store, owner: &str) -> Result<Vec<String>> {
    let c = s.conn();
    let mut q=c.prepare("SELECT alert FROM browser_binding WHERE owner=?1 AND alert IS NOT NULL ORDER BY checked_at DESC")?;
    Ok(q.query_map([owner], |r| r.get(0))?
        .collect::<rusqlite::Result<Vec<String>>>()?)
}
/// Acknowledging an incident suppresses repeats until state changes. A transient
/// network error must never be treated as a logged-out account.
pub fn record_check(s: &Store, owner: &str, b: &Binding, health: &str, detail: &str) -> Result<()> {
    ensure!(
        matches!(
            health,
            "online" | "unknown" | "expired" | "mismatch" | "network"
        ),
        "无效状态"
    );
    let message = format!(
        "{} · {} · {}",
        crate::social::platform(&b.platform)?.name,
        b.handle,
        detail
    );
    let n = s.conn().execute(
        "UPDATE browser_binding SET
 alert=CASE WHEN ?3='online' THEN NULL WHEN health<>?3 OR detail='' THEN ?5 ELSE alert END,
 health=?3,detail=?4,checked_at=?6 WHERE owner=?1 AND id=?2 AND identity=?7",
        params![owner, b.id, health, detail, message, now_ms(), b.identity],
    )?;
    ensure!(n == 1, "浏览器绑定已更改");
    Ok(())
}
pub fn due(s: &Store, owner: &str, at: i64) -> Result<bool> {
    Ok(s.conn().query_row("SELECT EXISTS(SELECT 1 FROM browser_binding WHERE owner=?1 AND interval_min>0 AND next_check<=?2)",params![owner,at],|r|r.get(0))?)
}
/// Reserve the next slot before network work, including on restart and failed loads.
pub fn reserve(s: &Store, owner: &str, b: &Binding, at: i64) -> Result<bool> {
    let c = s.conn();
    Ok(c.execute(
        "UPDATE browser_binding SET next_check=?3+interval_min*60000 WHERE owner=?1 AND id=?2
 AND interval_min>0 AND interval_min=?4 AND next_check<=?3",
        params![owner, b.id, at, b.interval_min],
    )? == 1)
}
pub fn auto_sample(
    s: &Store,
    owner: &str,
    b: &Binding,
    scope: &str,
    metrics: &BTreeMap<String, String>,
) -> Result<()> {
    let mut c = s.conn();
    let tx = c.transaction()?;
    ensure!(matches(&tx, &b.id, &b.account_id)?, "请核对关联账号");
    let at = now_ms();
    let saved = !metrics.is_empty();
    let note = if saved {
        "已采集"
    } else {
        "已核对账号，页面未显示可确认的指标，本次未保存"
    };
    ensure!(tx.execute("UPDATE browser_binding SET sample_note=?3,last_sample=CASE WHEN ?4 THEN ?5 ELSE last_sample END
 WHERE owner=?1 AND id=?2 AND health='online' AND interval_min>0",params![owner,b.id,note,saved,at])?==1,"采集已暂停");
    if saved {
        tx.execute("INSERT INTO browser_sample(id,binding,captured_at,scope,metrics,automatic) VALUES(?1,?2,?3,?4,?5,1)",params![new_id("obs"),b.id,at,scope,serde_json::to_string(metrics)?])?;
        tx.execute(
            "DELETE FROM browser_sample WHERE binding=?1 AND automatic=1 AND captured_at<?2",
            params![b.id, at - 90 * 86400000i64],
        )?;
    }
    tx.commit()?;
    Ok(())
}
