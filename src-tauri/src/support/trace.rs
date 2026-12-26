//! A short lived buffer on the owning Store connection. Local task IDs never cross the network.
use super::*;

#[derive(Deserialize, Serialize, Clone)]
#[serde(deny_unknown_fields)]
pub(super) struct Ticket {
    pub id: String,
    pub level: String,
    pub until: i64,
}
pub(super) fn reset(store: &Store) {
    let _=store.conn().execute_batch("DROP TABLE IF EXISTS temp.observer; DROP TABLE IF EXISTS temp.observed; DROP TABLE IF EXISTS temp.delegated;");
}
pub(super) fn ticket(c: &Connection) -> Option<Ticket> {
    let raw: String = c
        .query_row("SELECT data FROM temp.observer", [], |r| r.get(0))
        .ok()?;
    let t: Ticket = serde_json::from_str(&raw).ok()?;
    (t.until > now()).then_some(t)
}
pub fn start(store: &Store, req: &mut Value) -> Option<(String, String, i64)> {
    let c = store.conn();
    let t = ticket(&c)?;
    let run = nonce();
    let at = now();
    req["liveTrace"] = json!({"run":run,"id":t.id,"until":t.until,"level":t.level});
    let _ = push(
        &c,
        &json!({"run":run,"span":"root","order":0,"at":at,"kind":"turn","name":if req["wake"].is_null(){"chat"}else{"wake"},"state":"start"}),
    );
    Some((t.id, run, at))
}
pub fn finish(store: &Store, started: Option<(String, String, i64)>, state: &str) {
    if let Some((id, run, at)) = started {
        let c = store.conn();
        if ticket(&c).is_some_and(|t| t.id == id) {
            let _ = push(
                &c,
                &json!({"run":run,"span":"root","order":999999,"at":now(),"kind":"turn","name":"chat","state":state,"ms":(now()-at).max(0)}),
            );
        }
    }
}
fn push(c: &Connection, v: &Value) -> Result<()> {
    let count = c.query_row("SELECT count(*) FROM temp.observed", [], |r| {
        r.get::<_, i64>(0)
    })?;
    if count > 2048 {
        return Ok(());
    }
    let gap = json!({"run":v["run"],"at":now(),"order":999998,"span":"loss","kind":"gap","state":"stopped","name":"overflow"});
    let body = if count == 2048 {
        gap.to_string()
    } else {
        v.to_string()
    };
    ensure!(body.len() <= 110000);
    c.execute("INSERT INTO temp.observed(body) VALUES(?1)", [body])?;
    Ok(())
}
pub fn event(store: &Store, params: &Value) -> Result<()> {
    let c = store.conn();
    let Some(t) = ticket(&c) else { return Ok(()) };
    ensure!(params["capture"] == t.id);
    let mut e = serde_json::Map::new();
    for k in [
        "run", "span", "parent", "at", "order", "kind", "name", "state", "target", "rev", "source",
        "chars", "hits", "ms", "input", "output", "catalog", "partial",
    ] {
        if let Some(x) = params.get(k) {
            e.insert(k.into(), x.clone());
        }
    }
    if t.level == "deep"
        && let Some(text) = params["preview"].as_str()
    {
        e.insert(
            "preview".into(),
            json!(text.chars().take(180).collect::<String>()),
        );
    }
    if let (Some(link), Some(tool)) = (params["link"].as_str(), params["name"].as_str())
        && matches!(
            tool,
            "computer_task" | "phone_task" | "run_sma" | "run_skill"
        )
        && link.len() <= 150
        && params["state"] != "failed"
    {
        c.execute(
            "INSERT OR IGNORE INTO temp.delegated(run,parent,tool,task) VALUES(?1,?2,?3,?4)",
            params![params["run"].as_str(), params["span"].as_str(), tool, link],
        )?;
    }
    push(&c, &Value::Object(e))
}

// Follow exact receipts, including events that arrived before the tool returned.
fn follow(c: &Connection) -> Result<()> {
    let mut q =
        c.prepare("SELECT rowid,run,parent,tool,task,cursor FROM temp.delegated WHERE done=0")?;
    let list = q
        .query_map([], |r| {
            Ok((
                r.get::<_, i64>(0)?,
                r.get::<_, String>(1)?,
                r.get::<_, String>(2)?,
                r.get::<_, String>(3)?,
                r.get::<_, String>(4)?,
                r.get::<_, i64>(5)?,
            ))
        })?
        .collect::<rusqlite::Result<Vec<_>>>()?;
    for (row, run, parent, tool, task, mut cursor) in list {
        let pc = tool == "computer_task";
        let sql = match tool.as_str() {
            "computer_task" => {
                "SELECT created_at,status,ended_at,id FROM computer_task WHERE id=?1"
            }
            "run_skill" => {
                "SELECT started_at,status,ended_at,id FROM run WHERE id=?1 AND started_at IS NOT NULL"
            }
            _ => "SELECT created_at,status,ended_at,run_id FROM errand WHERE id=?1",
        };
        let Some((start, status, end, id)) = c
            .query_row(sql, [&task], |r| {
                Ok((
                    r.get::<_, i64>(0)?,
                    r.get::<_, String>(1)?,
                    r.get::<_, Option<i64>>(2)?,
                    r.get::<_, Option<String>>(3)?,
                ))
            })
            .optional()?
        else {
            continue;
        };
        let kind = if pc { "pc" } else { "phone" };
        let span = format!("d{row}");
        if cursor < 0 {
            push(
                c,
                &json!({"run":run,"parent":parent,"span":span,"at":start,"order":10000,"kind":kind,"state":"start","name":tool}),
            )?;
            cursor = 0;
        }
        let sql = if pc {
            "SELECT seq,created_at,kind,CASE WHEN json_valid(payload) THEN CAST(coalesce(json_extract(payload,'$.tool'),json_extract(payload,'$.item.type'),'') AS TEXT) ELSE '' END,NULL
             FROM computer_task_event WHERE task_id=?1 AND seq>?2
             AND kind IN ('started','step','progress','plugin_call','plugin_failed','plugin_done','dynamicTool','question','error','item/started','item/completed')
             ORDER BY seq LIMIT 100"
        } else {
            "SELECT seq,at,method,result,ms FROM run_step WHERE run_id=?1 AND seq>?2 ORDER BY seq LIMIT 100"
        };
        let mut steps = c.prepare(sql)?;
        let mut n = 0;
        for item in steps.query_map(params![id, cursor], |r| {
            Ok((
                r.get::<_, i64>(0)?,
                r.get::<_, i64>(1)?,
                r.get::<_, String>(2)?,
                r.get::<_, String>(3)?,
                r.get::<_, Option<i64>>(4)?,
            ))
        })? {
            let (seq, at, method, result, ms) = item?;
            cursor = seq;
            n += 1;
            if pc
                && method.starts_with("item/")
                && !matches!(
                    result.as_str(),
                    "commandExecution"
                        | "fileChange"
                        | "mcpToolCall"
                        | "dynamicToolCall"
                        | "webSearch"
                        | "imageGeneration"
                )
            {
                continue;
            }
            let name = if pc
                && matches!(
                    result.as_str(),
                    "motion_guide"
                        | "render_motion"
                        | "web_search"
                        | "fetch_page"
                        | "commandExecution"
                        | "fileChange"
                        | "mcpToolCall"
                        | "dynamicToolCall"
                        | "webSearch"
                        | "imageGeneration"
                ) {
                &result
            } else {
                &method
            };
            let name = if name.len() <= 100
                && name
                    .chars()
                    .all(|c| c.is_ascii_alphanumeric() || "_.-".contains(c))
            {
                name.as_str()
            } else {
                "step"
            };
            let state = if pc {
                match method.as_str() {
                    "error" | "plugin_failed" => "failed",
                    "plugin_done" => "done",
                    _ => "called",
                }
            } else {
                match result.as_str() {
                    "ok" => "done",
                    "retry" => "retry",
                    "skip" => "stopped",
                    _ => "failed",
                }
            };
            let mut e = json!({"run":run,"parent":span,"span":format!("{span}_{seq}"),"order":10001+seq,"at":at,"kind":if matches!(name,"motion_guide"|"render_motion"){"plugin"}else{kind},"state":state,"name":name});
            if let Some(ms) = ms {
                e["ms"] = json!(ms.max(0))
            }
            push(c, &e)?;
        }
        let done = end.is_some() && n < 100;
        if done {
            let state = match status.as_str() {
                "done" | "success" | "ok" => "done",
                "stopped" | "cancelled" => "stopped",
                _ => "failed",
            };
            push(
                c,
                &json!({"run":run,"parent":parent,"span":span,"at":end,"order":990000,"kind":kind,"state":state,"name":tool,"ms":(end.unwrap()-start).max(0)}),
            )?;
        }
        c.execute(
            "UPDATE temp.delegated SET done=?1,cursor=?2 WHERE rowid=?3",
            params![done, cursor, row],
        )?;
    }
    Ok(())
}

impl Support {
    pub(super) async fn trace_sync(
        &self,
        g: &Grant,
        http: &Client,
        cap: Option<Ticket>,
    ) -> Result<()> {
        let Some(t) = cap else {
            let buffered: bool = self.store.conn().query_row(
                "SELECT EXISTS(SELECT 1 FROM sqlite_temp_master WHERE name='observer')",
                [],
                |r| r.get(0),
            )?;
            if buffered {
                reset(&self.store)
            }
            return Ok(());
        };
        ensure!(
            g.policy
                .level
                .as_ref()
                .is_some_and(|l| l == &t.level || l == "deep" && t.level == "trace")
                && t.id.len() == 32
                && t.until <= now() + 660000
                && t.until <= g.expires
        );
        if t.until <= now() {
            reset(&self.store);
            return Ok(());
        }
        let change = !ticket(&self.store.conn())
            .is_some_and(|old| old.id == t.id && old.level == t.level && old.until == t.until);
        if change {
            reset(&self.store);
            self.session.lock().await.note(if t.level == "deep" {
                "开始深度调试 · 最长 10 分钟"
            } else {
                "开始实时追踪 · 最长 10 分钟"
            })?;
            let c = self.store.conn();
            c.execute_batch("CREATE TEMP TABLE observer(data TEXT); CREATE TEMP TABLE observed(num INTEGER PRIMARY KEY AUTOINCREMENT,body TEXT); CREATE TEMP TABLE delegated(run TEXT,parent TEXT,tool TEXT,task TEXT UNIQUE,cursor INTEGER DEFAULT -1,done INTEGER DEFAULT 0);")?;
            c.execute(
                "INSERT INTO temp.observer VALUES(?1)",
                [serde_json::to_string(&t)?],
            )?;
        }
        let (last, body) = {
            let c = self.store.conn();
            follow(&c)?;
            let mut q = c.prepare("SELECT num,body FROM temp.observed ORDER BY num LIMIT 128")?;
            let mut body = String::new();
            let mut last = 0;
            for r in q.query_map([], |r| Ok((r.get::<_, i64>(0)?, r.get::<_, String>(1)?)))? {
                let (num, v) = r?;
                if body.len() + v.len() > 160000 {
                    break;
                }
                if !body.is_empty() {
                    body.push('\n')
                }
                body.push_str(&v);
                last = num;
            }
            (last, body)
        };
        if last != 0
            && now() < t.until
            && self
                .session
                .lock()
                .await
                .grant
                .as_ref()
                .is_some_and(|a| a.token == g.token)
        {
            let r = http
                .post(url(g, "trace"))
                .bearer_auth(&g.token)
                .header("x-capture", &t.id)
                .body(body)
                .send()
                .await?;
            if r.status() == StatusCode::NO_CONTENT {
                let c = self.store.conn();
                if ticket(&c).is_some_and(|a| a.id == t.id) {
                    c.execute("DELETE FROM temp.observed WHERE num<=?1", [last])?;
                }
            } else {
                reset(&self.store);
                bail!("追踪已结束或记录无效")
            }
        }
        Ok(())
    }
}
