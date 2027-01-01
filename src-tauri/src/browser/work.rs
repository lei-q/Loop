//! A task keeps its original binding across pauses and across process restarts.
//! State transitions invalidate plans already in flight. No live DOM ref is durable.
use super::*;
use loop_core::{
    Store, chat,
    runlog::{new_id, now_ms},
    view,
};
use route::{Channel, Purpose};
use rusqlite::{OptionalExtension, params};

#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
pub struct Request {
    pub account: String,
    pub goal: String,
    pub purpose: Purpose,
    pub channel: Option<Channel>,
}
#[derive(Deserialize, Debug, PartialEq, Clone, Copy)]
#[serde(rename_all = "camelCase")]
pub enum Control {
    View,
    Pause,
    Hold,
    Resume,
    Stop,
}
#[derive(Clone)]
pub(super) struct Work {
    pub id: String,
    pub user: String,
    pub account: String,
    pub binding: String,
    pub source: Option<String>,
    pub overseas: bool,
    pub goal: String,
    pub purpose: Purpose,
    pub revision: i64,
    pub thread: Option<String>,
}
fn purpose_name(p: Purpose) -> String {
    serde_json::to_value(p)
        .unwrap()
        .as_str()
        .unwrap()
        .to_owned()
}

fn browser_work_is_read_only(purpose: Purpose) -> bool {
    matches!(
        purpose,
        Purpose::Analytics | Purpose::Overview | Purpose::Research
    )
}

pub fn recover(store: &Store) -> Result<usize> {
    Ok(store.conn().execute(
        "UPDATE web_work SET state='paused',revision=revision+1,updated=?1,
        summary='应用已重启，继续前将重新核对账号和页面' WHERE state IN ('queued','running')",
        [now_ms()],
    )?)
}

pub fn pause_region(state: &AppState, user: &str, global: bool) -> Result<()> {
    let ids=state.store.conn().prepare("SELECT id FROM web_work WHERE owner=?1 AND overseas=?2 AND state IN ('queued','running')")?
        .query_map(params![user,global],|r|r.get::<_,String>(0))?.collect::<rusqlite::Result<Vec<_>>>()?;
    for id in ids {
        let (w, status) = lookup_work(&state.store, user, &id)?;
        if matches!(status.as_str(), "queued" | "running") {
            w.transition(
                state,
                "paused",
                "浏览器已关闭或网络设置已变化，继续时将重新核对页面",
            )?;
        }
    }
    Ok(())
}

pub fn list(store: &Store, user: &str) -> Result<Vec<Value>> {
    let c = store.conn();
    let mut q = c.prepare(
        "SELECT w.id,w.account,coalesce(b.platform,'web'),coalesce(b.handle,substr(w.source,1,instr(w.source||'?','?')-1)),w.goal,w.purpose,w.state,w.revision,w.created,
        w.updated,w.active_ms,w.cost,w.summary,w.route_reason,w.thread,coalesce(w.binding,''),
        (SELECT label FROM web_step WHERE work=w.id ORDER BY seq DESC LIMIT 1),
        (SELECT count(*) FROM web_step WHERE work=w.id)
        FROM web_work w LEFT JOIN browser_binding b ON b.id=w.binding AND b.owner=w.owner
        WHERE w.owner=?1 AND (w.source IS NOT NULL OR w.account=coalesce(b.account_id,b.id))
        ORDER BY (w.state IN ('done','failed','stopped')),w.updated DESC LIMIT 100",
    )?;
    let rows=q.query_map([user],|r|Ok(json!({
        "id":r.get::<_,String>(0)?,"account":r.get::<_,String>(1)?,"platform":r.get::<_,String>(2)?,
        "handle":r.get::<_,String>(3)?,"goal":r.get::<_,String>(4)?,"purpose":r.get::<_,String>(5)?,
        "state":r.get::<_,String>(6)?,"revision":r.get::<_,i64>(7)?,"created":r.get::<_,i64>(8)?,
        "updated":r.get::<_,i64>(9)?,"activeMs":r.get::<_,i64>(10)?,"cost":r.get::<_,f64>(11)?,
        "summary":r.get::<_,String>(12)?,"reason":r.get::<_,String>(13)?,"thread":r.get::<_,Option<String>>(14)?,
        "binding":r.get::<_,String>(15)?,"lastStep":r.get::<_,Option<String>>(16)?,"stepCount":r.get::<_,i64>(17)?
    })))?.collect::<rusqlite::Result<Vec<_>>>()?;
    Ok(rows)
}
pub fn steps(store: &Store, user: &str, id: &str) -> Result<Vec<Value>> {
    let c = store.conn();
    let mut q = c.prepare(
        "SELECT s.at,s.label,s.detail FROM web_step s JOIN web_work w ON w.id=s.work
       LEFT JOIN browser_binding b ON b.id=w.binding AND w.account=coalesce(b.account_id,b.id)
       WHERE w.id=?1 AND w.owner=?2 AND (w.source IS NOT NULL OR b.owner=?2) ORDER BY s.seq",
    )?;
    let rows=q.query_map([id,user],|r|Ok(json!({"at":r.get::<_,i64>(0)?,"label":r.get::<_,String>(1)?,"detail":r.get::<_,String>(2)?})))?
        .collect::<rusqlite::Result<Vec<_>>>()?;
    Ok(rows)
}

pub(super) fn lookup_work(store: &Store, user: &str, id: &str) -> Result<(Work, String)> {
    let (account,binding,goal,purpose,revision,thread,state,source,overseas)=store.conn().query_row(
        "SELECT account,coalesce(binding,''),goal,purpose,revision,thread,state,source,overseas FROM web_work WHERE id=?1 AND owner=?2",
        [id,user],|r|Ok((r.get(0)?,r.get(1)?,r.get(2)?,r.get::<_,String>(3)?,r.get(4)?,r.get(5)?,r.get(6)?,r.get(7)?,r.get(8)?)))?;
    Ok((
        Work {
            id: id.into(),
            user: user.into(),
            account,
            binding,
            source,
            overseas,
            goal,
            purpose: serde_json::from_value(json!(purpose))?,
            revision,
            thread,
        },
        state,
    ))
}

pub(crate) fn thread_matches(store: &Store, user: &str, id: &str, thread: &str) -> Result<bool> {
    let row: Option<String> = store
        .conn()
        .query_row(
            "SELECT thread FROM web_work WHERE id=?1 AND owner=?2",
            params![id, user],
            |r| r.get(0),
        )
        .optional()?;
    Ok(row.as_deref() == Some(thread))
}

#[cfg(test)]
mod control_scope_tests {
    use super::*;

    #[test]
    fn thread_match_rejects_cross_owner_and_cross_thread() -> Result<()> {
        let store = Store::memory()?;
        let thread_a = chat::new_thread(&store, "A", &[])?;
        let thread_b = chat::new_thread(&store, "B", &[])?;
        store.conn().execute(
            "INSERT INTO web_work(id,owner,account,source,goal,purpose,route_reason,state,created,updated,thread) VALUES('w','owner-a','acct','https://example.com','goal','research','test','paused',1,1,?1)",
            [thread_a.as_str()],
        )?;
        assert!(thread_matches(&store, "owner-a", "w", &thread_a)?);
        assert!(!thread_matches(&store, "owner-a", "w", &thread_b)?);
        assert!(!thread_matches(&store, "owner-b", "w", &thread_a)?);
        Ok(())
    }

    #[test]
    fn recovery_pauses_only_queued_and_running_work_and_bumps_revision() -> Result<()> {
        let store = Store::memory()?;
        for (id, state, revision) in [
            ("queued", "queued", 0_i64),
            ("running", "running", 2_i64),
            ("done", "done", 4_i64),
        ] {
            store.conn().execute(
                "INSERT INTO web_work(id,owner,account,source,goal,purpose,route_reason,state,revision,created,updated,thread) VALUES(?1,'owner',?1,'https://example.com','goal','research','test',?2,?3,1,1,NULL)",
                params![id, state, revision],
            )?;
        }
        assert_eq!(recover(&store)?, 2);
        let rows: Vec<(String, i64)> = store
            .conn()
            .prepare("SELECT state,revision FROM web_work ORDER BY id")?
            .query_map([], |row| Ok((row.get(0)?, row.get(1)?)))?
            .collect::<rusqlite::Result<_>>()?;
        assert_eq!(
            rows,
            vec![
                ("done".into(), 4),
                ("paused".into(), 1),
                ("paused".into(), 3)
            ]
        );
        Ok(())
    }

    #[test]
    fn browser_work_rejects_write_purposes() {
        assert!(browser_work_is_read_only(Purpose::Analytics));
        assert!(browser_work_is_read_only(Purpose::Overview));
        assert!(browser_work_is_read_only(Purpose::Research));
        assert!(!browser_work_is_read_only(Purpose::Interaction));
        assert!(!browser_work_is_read_only(Purpose::Native));
        assert!(!browser_work_is_read_only(Purpose::Publish));
    }
}

impl Work {
    pub fn bound(&self, state: &AppState) -> Result<db::Binding> {
        ensure!(
            owner(state) == self.user
                && !state.engine.stop.load(std::sync::atomic::Ordering::Relaxed),
            "当前用户或运行状态已改变"
        );
        let b = db::bindings(&state.engine.store, &self.user)?
            .into_iter()
            .find(|b| b.valid && b.id == self.binding && b.account_id == self.account)
            .ok_or_else(|| anyhow!("绑定已变化，请从原账号重新发起"))?;
        ensure!(
            db::matches_account(&state.engine.store, &b)?,
            "账号状态已变化"
        );
        Ok(b)
    }
    fn valid(&self, state: &AppState) -> Result<()> {
        if self.source.is_none() {
            self.bound(state)?;
        } else {
            ensure!(
                owner(state) == self.user
                    && !state.engine.stop.load(std::sync::atomic::Ordering::Relaxed),
                "当前用户或运行状态已改变"
            );
        }
        Ok(())
    }
    pub fn current(&self, state: &AppState) -> Result<()> {
        self.valid(state)?;
        let running:bool=state.store.conn().query_row(
            "SELECT EXISTS(SELECT 1 FROM web_work WHERE id=?1 AND owner=?2 AND state='running' AND revision=?3)",
            params![self.id,self.user,self.revision],|r|r.get(0))?;
        ensure!(running, "任务已暂停或控制权已变化");
        Ok(())
    }
    pub fn log(&self, state: &AppState, label: &str, detail: &str) -> Result<()> {
        let n = state.store.conn().execute(
            "INSERT INTO web_step(work,seq,at,label,detail)
            SELECT id,(SELECT count(*) FROM web_step WHERE work=?1),?2,?3,?4 FROM web_work
            WHERE id=?1 AND revision=?5 AND state='running'",
            params![self.id, now_ms(), label, detail, self.revision],
        )?;
        ensure!(n == 1, "任务已暂停");
        state.engine.bus.emit("changed", ());
        Ok(())
    }
    pub(super) fn transition(&self, state: &AppState, next: &str, summary: &str) -> Result<()> {
        let mut c = state.store.conn();
        let tx = c.transaction()?;
        let now = now_ms();
        // Store one comparable sample per actual attempt, excluding pauses,
        // handoffs, cancellations, queue time and stale model responses.
        let label = match next {
            "queued" => "等待执行",
            "held" => "你已接管",
            "running" => "开始执行",
            "done" => "已完成",
            "stopped" => "已停止",
            "failed" => "执行失败",
            "waiting" => "等你处理",
            _ => "已暂停",
        };
        tx.execute(
            "INSERT INTO web_step(work,seq,at,label,detail,completed,elapsed_ms,cost)
              SELECT id,(SELECT count(*) FROM web_step WHERE work=?1),?2,?3,?4,
                CASE WHEN state='running' AND ?5 IN ('done','waiting','failed') THEN ?5='done' END,
                max(0,?2-updated),max(0,cost-start_cost) FROM web_work WHERE id=?1",
            params![self.id, now, label, summary, next],
        )?;
        let n=tx.execute("UPDATE web_work SET revision=revision+1,state=?1,summary=?2,
           start_cost=CASE WHEN ?1='running' THEN cost ELSE start_cost END,
           active_ms=active_ms+CASE WHEN state='running' THEN max(0,?3-updated) ELSE 0 END,updated=?3
           WHERE id=?4 AND owner=?5 AND revision=?6 AND state NOT IN ('done','failed','stopped')",
            params![next,summary,now,self.id,self.user,self.revision])?;
        ensure!(n == 1, "任务状态已变化，请刷新后核实");
        tx.commit()?;
        drop(c);
        if matches!(next, "running" | "waiting" | "done" | "failed") {
            state.engine.bus.emit(
                "web-task",
                json!({"id":self.id, "threadId":self.thread, "status":next, "revision":self.revision+1}),
            );
        }
        state.engine.bus.emit("changed", ());
        Ok(())
    }
    async fn release(&self, state: &AppState) {
        if self.source.is_some() {
            super::public::release(self).await;
        } else if let Ok(b) = self.bound(state) {
            let mut guard = lease(self.overseas, b.profile).await;
            if let Some(browser) = guard.browser.as_mut().filter(|b| b.owner == self.user) {
                browser.finish_read(&self.id).await;
            }
        }
    }
    pub(super) fn launch(self, state: &AppState) -> Result<()> {
        self.launch_in(state, SITES)
    }
    fn launch_in(mut self, state: &AppState, sites: &[Site]) -> Result<()> {
        let site = if self.source.is_some() {
            self.valid(state)?;
            super::public::PUBLIC
        } else {
            let b = self.bound(state)?;
            *sites
                .iter()
                .find(|s| s.id == b.platform && s.global == self.overseas)
                .ok_or_else(|| anyhow!("平台或网络环境已变化"))?
        };
        self.transition(state, "queued", "等待空闲的浏览器")?;
        self.revision += 1;
        let state = state.clone();
        tauri::async_runtime::spawn(async move {
            static LIMIT: tokio::sync::Semaphore = tokio::sync::Semaphore::const_new(4);
            let Ok(_permit) = LIMIT.acquire().await else {
                return;
            };
            if self
                .transition(&state, "running", "正在核对账号和当前页面")
                .is_err()
            {
                return;
            }
            self.revision += 1;
            let result = Box::pin(super::planner::run_at(&state, &self, &site)).await;
            let (status, message) = match result {
                Ok(text) => ("done", text),
                Err(e) => ("waiting", e.to_string()),
            };
            if self.transition(&state, status, &message).is_err() {
                return;
            }
            if status == "done" {
                self.release(&state).await;
            }
            if owner(&state) == self.user
                && let Some(t) = &self.thread
            {
                let heading = if status == "done" {
                    "网页任务已完成"
                } else {
                    "网页任务需要你处理"
                };
                let source = self
                    .source
                    .as_deref()
                    .map(|u| u.split('?').next().unwrap_or_default().to_string())
                    .or_else(|| self.bound(&state).ok().map(|b| b.handle))
                    .unwrap_or_default();
                let _ = chat::add_message(
                    &state.store,
                    t,
                    "loop",
                    &format!("{heading} · {source}\n{}\n{message}", self.goal),
                    &json!({"kind":"webWork","id":self.id}),
                );
                state.engine.bus.emit("changed", ());
            }
        });
        Ok(())
    }
}

pub async fn control(
    state: &AppState,
    user: &str,
    id: &str,
    revision: i64,
    op: Control,
) -> Result<Value> {
    let (w, status) = lookup_work(&state.store, user, id)?;
    ensure!(w.revision == revision, "任务已变化，请刷新后核实");
    match op {
        Control::Pause => {
            ensure!(status == "running", "当前任务没有运行");
            w.transition(state, "paused", "已保留页面和进度")?;
        }
        Control::Stop => {
            w.transition(state, "stopped", "已停止执行，保留已有记录")?;
            w.release(state).await;
        }
        Control::Resume => {
            ensure!(
                matches!(status.as_str(), "waiting" | "held" | "paused"),
                "当前任务不能继续"
            );
            w.launch(state)?;
        }
        Control::Hold | Control::View => {
            ensure!(
                matches!(status.as_str(), "waiting" | "running" | "paused" | "held"),
                "当前任务没有可查看的现场"
            );
            w.valid(state)?;
            if op == Control::Hold {
                ensure!(
                    matches!(status.as_str(), "waiting" | "running" | "paused"),
                    "当前任务不能接管"
                );
                w.transition(state, "held", "网页交由你操作，交还后重新核对")?;
            }
            if w.source.is_some() {
                return super::public::view(state, &w, op == Control::Hold || status == "held")
                    .await;
            }
            let b = w.bound(state)?;
            let site = lookup(&b.platform)?;
            let mut guard = lease(site.global, b.profile).await;
            let browser = instance(state, user, site.global, b.profile, &mut guard).await?;
            if !browser.focus(&w.id).await? {
                ensure!(
                    op == Control::Hold || status == "held",
                    "原页面已关闭。接管后可重新打开入口。"
                );
                browser.open(&w.id, &metrics_url(site, &b)).await?;
                return Ok(json!("原页面已关闭，已重新打开后台，请先核对账号和页面。"));
            }
        }
    }
    Ok(Value::Null)
}

/// Discovery is separate from execution. Only identifiers and currently usable
/// channels are shared with chat, never the profile directory or raw login ID.
pub fn inventory(state: &AppState, thread: &str) -> Result<Value> {
    let user = owner(state);
    let store = &state.engine.store;
    let pinned = chat::memory_account(store, thread)?;
    let bindings = db::bindings(store, &user)?;
    let accounts = view::accounts(store)?;
    let mut list = Vec::new();
    for (id, handle, platform) in accounts
        .iter()
        .map(|a| (&a.id, &a.handle, &a.platform))
        .chain(
            bindings
                .iter()
                .filter(|b| b.valid && b.standalone)
                .map(|b| (&b.account_id, &b.handle, &b.platform)),
        )
    {
        if pinned.as_ref().is_some_and(|p| p != id) {
            continue;
        }
        let a = accounts.iter().find(|a| a.id == *id);
        let b = bindings.iter().find(|b| b.valid && b.account_id == *id);
        let choice = route::decide(state, &user, a, b, Purpose::Analytics, None);
        let publish = route::decide(state, &user, a, b, Purpose::Publish, None);
        list.push(json!({"id":id,"publish":publish.map(|r|json!({"channel":r.channel,"reason":r.reason})).unwrap_or_else(|e|json!({"channel":null,"reason":e.to_string()})),"handle":handle,"platform":platform,"phone":a.is_some(),"browser":b.is_some(),
            "preferred":choice.as_ref().ok().and_then(|r|r.channel),
            "reason":choice.map(|r|r.reason).unwrap_or_else(|e|e.to_string())}));
    }
    Ok(json!(list))
}

pub async fn start(state: &AppState, req: Request, thread: Option<&str>) -> Result<Value> {
    let user = owner(state);
    let store = &state.engine.store;
    let goal = req.goal.trim();
    ensure!(
        !goal.is_empty() && goal.chars().count() <= 1200,
        "请用 1 至 1200 字描述任务"
    );
    ensure!(
        browser_work_is_read_only(req.purpose),
        "仅支持只读分析。互动走手机，发布请使用分发的预检与确认流程"
    );
    let bindings = db::bindings(store, &user)?;
    let accounts = view::accounts(store)?;
    let ids = accounts.iter().map(|a| (&a.id, &a.handle)).chain(
        bindings
            .iter()
            .filter(|b| b.standalone)
            .map(|b| (&b.id, &b.handle)),
    );
    let key = req.account.trim();
    let exact = ids.clone().find(|(id, _)| id.as_str() == key);
    let account = if let Some((id, _)) = exact {
        id.clone()
    } else {
        let candidates: Vec<_> = ids
            .filter(|(_, h)| h.trim_start_matches('@') == key.trim_start_matches('@'))
            .collect();
        ensure!(candidates.len() == 1, "请明确指定唯一账号");
        candidates[0].0.clone()
    };
    if let Some(t) = thread
        && let Some(pinned) = chat::memory_account(store, t)?
    {
        ensure!(pinned == account, "任务账号与当前话题不符");
    }
    let a = accounts.iter().find(|a| a.id == account);
    let b = bindings.iter().find(|b| b.valid && b.account_id == account);
    let in_progress:bool=store.conn().query_row("SELECT EXISTS(SELECT 1 FROM web_work WHERE owner=?1 AND account=?2 AND state IN ('queued','running','held','paused','waiting'))",params![user,account],|r|r.get(0))?;
    ensure!(!in_progress, "此账号已有网页任务，请查看原任务进度");
    let mut d = route::decide(state, &user, a, b, req.purpose, req.channel)?;
    // Only try another channel before a read starts. Do not use another device
    // to get past an ambiguous identity, verification prompt or explicit pin.
    if req.channel.is_none()
        && d.alternatives
        && d.channel == Some(Channel::Browser)
        && matches!(req.purpose, Purpose::Overview | Purpose::Analytics)
        && let Some(bound) = b
        && now_ms().saturating_sub(bound.checked_at) > 300_000
    {
        if let Err(error) =
            check::check_now(state, &user, bound, lookup(&bound.platform)?, false).await
        {
            let latest = db::bindings(store, &user)?;
            let current = latest
                .iter()
                .find(|v| v.id == bound.id && v.valid && v.account_id == account)
                .ok_or_else(|| anyhow!("账号已变化，请重新核实"))?;
            if !matches!(current.health.as_str(), "expired" | "network") {
                return Err(error);
            }
            d = route::decide(state, &user, a, Some(current), req.purpose, None)?;
        }
    }
    ensure!(owner(state) == user, "当前 LOOP 用户已变化");
    ensure!(d.channel.is_some(), "{}", d.reason);
    if d.channel == Some(Channel::Phone) {
        let a = a.ok_or_else(|| anyhow!("没有关联手机"))?;
        let app = loop_core::social::platform(&a.platform)?;
        let tid = thread.ok_or_else(|| anyhow!("请从对话安排手机任务"))?;
        let mut receipt = crate::phone_tools::call(
            &state.engine.phone_host(),
            "phone_task",
            &json!({
               "_thread":tid,"goal":goal,"app":app.package,"phone":a.phone_id,"account":account,
               "explore":true,"accountRead":true
            }),
        )
        .await?;
        if let Some(id) = receipt["errandId"].as_str() {
            store.conn().execute(
                "INSERT INTO phone_route(errand,owner,purpose,reason) VALUES(?1,?2,?3,?4)",
                params![id, user, purpose_name(req.purpose), d.reason],
            )?;
        }
        receipt["route"] = json!(d);
        return Ok(receipt);
    }
    let binding = d
        .binding
        .as_deref()
        .ok_or_else(|| anyhow!("缺少网页账号"))?;
    let id = new_id("web");
    let overseas = lookup(&b.ok_or_else(|| anyhow!("缺少网页账号"))?.platform)?.global;
    let n=store.conn().execute("INSERT OR IGNORE INTO web_work(id,owner,account,binding,thread,goal,purpose,route_reason,state,created,updated,overseas)
       VALUES (?1,?2,?3,?4,?5,?6,?7,?8,'queued',?9,?9,?10)",params![id,user,account,binding,thread,goal,purpose_name(req.purpose),d.reason,now_ms(),overseas])?;
    ensure!(n == 1, "此账号已有网页任务，请查看原任务进度");
    if thread.is_none() {
        lookup_work(store, &user, &id)?.0.launch(state)?;
    }
    state.engine.bus.emit("changed", ());
    Ok(
        json!({"ok":true,"workId":id,"route":d,"note":"已登记，结果会返回原任务。不要重复启动或编造结果。"}),
    )
}

pub fn dispatch(state: &AppState, thread: &str, stopped: bool) -> Result<()> {
    dispatch_in(state, thread, stopped, SITES)
}

pub(super) fn dispatch_in(
    state: &AppState,
    thread: &str,
    stopped: bool,
    sites: &[Site],
) -> Result<()> {
    let user = owner(state);
    let ids = state
        .store
        .conn()
        .prepare("SELECT id FROM web_work WHERE owner=?1 AND thread=?2 AND state='queued' AND revision=0")?
        .query_map(params![user, thread], |r| r.get::<_, String>(0))?
        .collect::<rusqlite::Result<Vec<_>>>()?;
    for id in ids {
        let (w, _) = lookup_work(&state.store, &user, &id)?;
        if stopped {
            w.transition(state, "stopped", "对话已停止")?
        } else if let Err(e) = w.clone().launch_in(state, sites) {
            w.transition(state, "waiting", &e.to_string())?;
        }
    }
    Ok(())
}
