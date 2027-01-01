//! 手机任务记录与生命周期。保留 errand 表和已发布的卡片、事件字段。
use crate::Store;
use crate::agent::{Agent, Usage};
use crate::runlog::{Method, NewRun, RunLog, StepRecord, StepResult, new_id, now_ms, record_call};
use crate::selector::Selector;
use crate::skill::Skill;
use anyhow::{Result, anyhow, bail};
use rusqlite::{OptionalExtension, params};
use serde::Serialize;
use serde_json::{Value, json};
use std::collections::HashMap;
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::{Arc, Mutex, OnceLock};
use std::time::Instant;
use tokio::sync::Notify;

pub mod decision;
mod session;
pub use session::TaskSession;

/// 只读探索和弹窗识别使用的提交标记。
pub const COMMIT_WORDS: &[&str] = &[
    "发送",
    "发布",
    "发表",
    "发笔记",
    "关注",
    "回关",
    "点赞",
    "赞",
    "收藏",
    "评论",
    "删除",
    "支付",
    "付款",
    "购买",
    "立即购买",
    "确认支付",
    "退出登录",
    "注销",
    "举报",
    "拉黑",
    "投诉",
    "分享",
    "转发",
    "提交",
    "确定删除",
    "提交订单",
    "立即支付",
    "去支付",
    "确认下单",
];

/// 无障碍描述常带「按钮」、标点、计数或状态。只匹配动作标签，不能把「关注我们的理由」当作按钮。
pub fn commit_buttons() -> Vec<(String, Selector)> {
    let mut buttons: Vec<_> = COMMIT_WORDS
        .iter()
        .map(|&word| {
            let prefix = match word {
                "关注" => r"(?:[+＋]\s*|未|点击|加|立即)?",
                "点赞" | "收藏" => r"(?:未|点击)?",
                _ => "",
            };
            let pattern = format!(
                r"^\s*{prefix}{}(?:按钮|按鈕|图标)?(?:[\s,，、:：。]|$)",
                regex::escape(word)
            );
            (
                word.to_owned(),
                Selector {
                    label_regex: Some(pattern),
                    ..Default::default()
                },
            )
        })
        .collect();
    // 不能用一次「关注」的许可反向取消关注，也不能因状态变化把第二次点按当成普通导航。
    // 点赞/收藏同理：「已点赞」再点一下就是取消，必须单独拦。
    for (kind, pattern) in [
        (
            "取消关注",
            r"^\s*(?:已关注|取消关注|互相关注|已互关)(?:按钮)?(?:[\s,，、:：。]|$)",
        ),
        (
            "取消点赞",
            r"^\s*(?:已点赞|已赞|取消点赞)(?:按钮)?(?:[\s,，、:：。]|$)",
        ),
        (
            "取消收藏",
            r"^\s*(?:已收藏|取消收藏)(?:按钮)?(?:[\s,，、:：。]|$)",
        ),
    ] {
        buttons.push((
            kind.into(),
            Selector {
                label_regex: Some(pattern.into()),
                ..Default::default()
            },
        ));
    }
    buttons
}

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct PhoneTask {
    pub id: String,
    pub thread_id: String,
    pub message_id: String,
    pub phone_id: String,
    pub account_id: Option<String>,
    pub intent_id: Option<String>,
    pub goal: String,
    pub app: Option<String>,
    /// `running` / `asking` / `need_you` / `paused` / `done` / `failed` / `stopped`.
    pub status: String,
    /// One short label per step taken: 打开 小红书, 点「搜索」, 输入「周末去哪儿」…
    pub steps: Vec<String>,
    /// What it waits for: `{kind: ask|need_you, text, options, word?, askId?}`.
    pub question: Option<Value>,
    pub result: Option<String>,
    pub error: Option<String>,
    pub run_id: Option<String>,
    pub cost_cny: f64,
    pub skill_id: Option<String>,
    pub skill_title: Option<String>,
    /// The skill is being written right now ([`begin_saving`]): the card keeps saying so wherever
    /// the user went in the meantime.
    pub saving: bool,
    /// The skill it was saved as has been deleted since. The card still says it was saved (and
    /// offers to save it again), instead of quietly looking as if it never was.
    pub skill_removed: bool,
    pub created_at: i64,
    pub ended_at: Option<i64>,
    /// What the model did and saw, as sent to it each step.
    #[serde(skip)]
    pub history: Vec<Value>,
    #[serde(skip)]
    pub answer: Option<String>,
    /// `card` (the user pressed 开始 on a task card) or `chat` (the 对话 started it itself, `phone_task`).
    pub origin: String,
    /// What the 对话 handed over with a task it started: background, what is known about the user, the skills.
    #[serde(skip)]
    pub brief: Option<String>,
    /// `do` (办事), or `explore` (摸索: only reads, keeps a map of the pages, and writes how it went as a playbook).
    pub mode: String,
    /// UI hint only. The host revalidates the stored job and binding before re-proposing.
    pub retry_metrics: bool,
}

impl PhoneTask {
    pub fn is_read_collection(&self) -> bool {
        // A read-only collection may be handled by the phone model when no SMA
        // script matches. Keep the depth checkpoint tied to the task's intent,
        // instead of tying it to the execution route.
        if self.mode == "explore" {
            return true;
        }
        let goal = self.goal.split("背景和限制").next().unwrap_or(&self.goal);
        let write_action = [
            "发表评论",
            "发送评论",
            "回复评论",
            "评论区留言",
            "给评论点赞",
            "评论用户",
            "发布",
            "发帖",
            "发送",
            "私信",
            "点赞",
            "收藏",
            "关注",
        ]
        .iter()
        .any(|word| goal.contains(word));
        let comment_read = goal.contains("评论")
            && [
                "读取", "查看", "核对", "抓取", "采集", "分析", "全部", "所有", "全量", "整个",
                "完整", "逐条", "抓全", "全都",
            ]
            .iter()
            .any(|word| goal.contains(word));
        if comment_read && !write_action {
            return true;
        }
        if self.mode != "sma" {
            return false;
        }
        let Some(data) = self
            .brief
            .as_deref()
            .and_then(|s| serde_json::from_str::<Value>(s).ok())
        else {
            return false;
        };
        let job = &data["job"];
        job["allow"].as_array().is_some_and(|a| a.is_empty())
            && job["script"]
                .as_str()
                .and_then(crate::sma::Script::find)
                .is_some_and(|s| s.is_read_collection() && !s.is_metrics())
    }

    pub fn is_write_task(&self) -> bool {
        if self.mode == "sma" {
            return self
                .brief
                .as_deref()
                .and_then(|s| serde_json::from_str::<Value>(s).ok())
                .and_then(|data| data["job"]["script"].as_str().map(str::to_owned))
                .and_then(|id| crate::sma::Script::find(&id))
                .is_some_and(crate::sma::Script::is_publish);
        }
        [
            "发布",
            "发帖",
            "发送",
            "发表评论",
            "回复评论",
            "评论区留言",
            "点赞",
            "收藏",
            "关注",
            "私信",
        ]
        .iter()
        .any(|word| self.goal.contains(word))
    }

    pub fn is_waiting(&self) -> bool {
        matches!(self.status.as_str(), "need_you" | "paused")
            || (self.status == "asking" && self.question.is_some())
    }
    pub fn is_over(&self) -> bool {
        matches!(self.status.as_str(), "done" | "failed" | "stopped")
    }

    pub fn has_partial_progress(&self) -> bool {
        self.status == "failed"
            && matches!(self.mode.as_str(), "do" | "explore")
            && self.result.is_some()
    }
}

const COLS: &str = "id, thread_id, message_id, phone_id, account_id, intent_id, goal, app, status, history, steps, question, answer, result, error, run_id, cost_cny, skill_id, skill_title, created_at, ended_at, origin, brief, mode";

fn from_row(r: &rusqlite::Row<'_>) -> rusqlite::Result<PhoneTask> {
    let j = |i: usize| -> rusqlite::Result<Value> {
        Ok(r.get::<_, Option<String>>(i)?
            .and_then(|s| serde_json::from_str(&s).ok())
            .unwrap_or(Value::Null))
    };
    let id: String = r.get(0)?;
    let skill_id: Option<String> = r.get(17)?;
    // Only when it can tell (the user's skill folder is known): a file that is no longer there.
    let skill_removed = skill_id
        .as_deref()
        .and_then(crate::teach::user_skill_path)
        .is_some_and(|p| !p.is_file());
    Ok(PhoneTask {
        retry_metrics: r.get::<_, String>(23)? == "sma"
            && r.get::<_, String>(8)? == "failed"
            && r.get::<_, String>(21)? == "chat"
            && j(22)?["job"]["script"]
                .as_str()
                .and_then(crate::sma::Script::find)
                .is_some_and(|s| s.is_metrics()),
        saving: is_saving(&id),
        skill_removed,
        id,
        thread_id: r.get(1)?,
        message_id: r.get(2)?,
        phone_id: r.get(3)?,
        account_id: r.get(4)?,
        intent_id: r.get(5)?,
        goal: r.get(6)?,
        app: r.get(7)?,
        status: r.get(8)?,
        history: serde_json::from_value(j(9)?).unwrap_or_default(),
        steps: serde_json::from_value(j(10)?).unwrap_or_default(),
        question: Some(j(11)?).filter(|v| !v.is_null()),
        answer: r.get(12)?,
        result: r.get(13)?,
        error: r.get(14)?,
        run_id: r.get(15)?,
        cost_cny: r.get(16)?,
        skill_id: r.get(17)?,
        skill_title: r.get(18)?,
        created_at: r.get(19)?,
        ended_at: r.get(20)?,
        origin: r.get(21)?,
        brief: r.get(22)?,
        mode: r.get(23)?,
    })
}

// ---- 存成流程 in progress ----

fn saving_now() -> &'static Mutex<std::collections::HashSet<String>> {
    static S: std::sync::OnceLock<Mutex<std::collections::HashSet<String>>> =
        std::sync::OnceLock::new();
    S.get_or_init(Default::default)
}

pub fn is_saving(id: &str) -> bool {
    saving_now().lock().unwrap().contains(id)
}

/// Held while an errand's skill is being written; one at a time per errand.
#[derive(Debug)]
pub struct Saving(String);

impl Drop for Saving {
    fn drop(&mut self) {
        saving_now().lock().unwrap().remove(&self.0);
    }
}

pub fn begin_saving(id: &str) -> Result<Saving> {
    if !saving_now().lock().unwrap().insert(id.to_string()) {
        bail!("正在存了，等它写完");
    }
    Ok(Saving(id.to_string()))
}

/// A new errand from a task card.
pub fn create(
    store: &Store,
    thread_id: &str,
    message_id: &str,
    phone_id: &str,
    goal: &str,
    app: Option<&str>,
) -> Result<String> {
    create_for_account(store, thread_id, message_id, None, phone_id, goal, app)
}

pub fn create_for_account(
    store: &Store,
    thread_id: &str,
    message_id: &str,
    account_id: Option<&str>,
    phone_id: &str,
    goal: &str,
    app: Option<&str>,
) -> Result<String> {
    insert_errand(
        &store.conn(),
        thread_id,
        message_id,
        account_id,
        phone_id,
        goal,
        app,
    )
}

fn insert_errand(
    c: &rusqlite::Connection,
    thread_id: &str,
    message_id: &str,
    account_id: Option<&str>,
    phone_id: &str,
    goal: &str,
    app: Option<&str>,
) -> Result<String> {
    if goal.trim().is_empty() {
        bail!("要做的事是空的");
    }
    let id = new_id("err");
    c.execute(
        "INSERT INTO errand(id, thread_id, message_id, phone_id, account_id, goal, app, allow, created_at) VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7, '[]', ?8)",
        params![id, thread_id, message_id, phone_id, account_id, goal.trim(), app.filter(|a| !a.trim().is_empty()), now_ms()],
    )?;
    Ok(id)
}

/// 对话里的资源选择由 LOOP 决定。模型可以省略唯一账号，不能换手机、换平台或替用户选同名账号。
pub fn chat_target(
    conn: &rusqlite::Connection,
    thread: &str,
    account: Option<&str>,
    phone: &str,
    app: Option<&str>,
) -> Result<Option<String>> {
    let selected = crate::chat::selected_resources(conn, thread)?;
    anyhow::ensure!(
        selected.phone_ids.is_empty() || selected.phone_ids.iter().any(|id| id == phone),
        "任务手机与本次 @ 的手机不符，请核对后重试"
    );
    let id = match (account, selected.account_ids.as_slice()) {
        (None, []) => return Ok(None),
        (None, [id]) => id.as_str(),
        (None, _) => bail!("本次指定了多个账号，请为每个任务明确指定其中一个账号 ID"),
        (Some(id), ids) if ids.is_empty() || ids.iter().any(|x| x == id) => id,
        _ => bail!("任务账号与当前话题或本次 @ 的账号不符，请重新选择"),
    };
    let (bound, platform): (String, String) = conn
        .query_row(
            "SELECT a.phone_id, a.platform FROM account a JOIN phone p ON p.id=a.phone_id
             WHERE a.id=?1 AND a.removed_at IS NULL AND p.removed_at IS NULL",
            [id],
            |r| Ok((r.get(0)?, r.get(1)?)),
        )
        .optional()?
        .ok_or_else(|| anyhow!("账号或绑定手机已移除，请重新选择"))?;
    let platform = crate::social::platform(&platform)?;
    anyhow::ensure!(
        phone == bound,
        "任务手机与账号绑定不一致，请使用手机 {bound}"
    );
    anyhow::ensure!(
        app.is_none_or(|pkg| pkg == platform.package),
        "该账号属于{}，请使用 {}，不能切换到其他平台",
        platform.name,
        platform.package
    );
    Ok(Some(id.to_owned()))
}

/// A new errand the 对话 started (`phone_task`). It has no card message yet: the reply that
/// shows it is stored after the turn ([`attach_message`]), and only then does the task start.
#[allow(clippy::too_many_arguments)]
pub fn create_from_chat(
    store: &Store,
    thread_id: &str,
    account_id: Option<&str>,
    phone_id: &str,
    goal: &str,
    app: Option<&str>,
    brief: &str,
    explore: bool,
) -> Result<String> {
    let mut conn = store.conn();
    let tx = conn.transaction()?;
    let id = create_from_chat_tx(
        &tx, thread_id, account_id, phone_id, goal, app, brief, explore,
    )?;
    tx.commit()?;
    Ok(id)
}

/// Create a chat phone task and bind its executor in one transaction. A runtime row without the
/// errand is unusable, and an errand without its runtime may be started by the wrong dispatcher.
pub fn create_from_chat_with_runtime(
    store: &Store,
    thread_id: &str,
    account_id: Option<&str>,
    phone_id: &str,
    goal: &str,
    app: Option<&str>,
    brief: &str,
    explore: bool,
    runtime: &str,
) -> Result<String> {
    anyhow::ensure!(
        matches!(runtime, "alma-mcp" | "legacy-engine"),
        "未知手机 runtime"
    );
    let mut conn = store.conn();
    let tx = conn.transaction()?;
    let id = create_from_chat_tx(
        &tx, thread_id, account_id, phone_id, goal, app, brief, explore,
    )?;
    tx.execute(
        "INSERT INTO alma_phone_task_runtime(phone_task_id,runtime,created_at) VALUES(?,?,?)",
        params![id, runtime, crate::runlog::now_ms()],
    )?;
    tx.commit()?;
    Ok(id)
}

fn create_from_chat_tx(
    tx: &rusqlite::Transaction<'_>,
    thread_id: &str,
    account_id: Option<&str>,
    phone_id: &str,
    goal: &str,
    app: Option<&str>,
    brief: &str,
    explore: bool,
) -> Result<String> {
    let target = chat_target(tx, thread_id, account_id, phone_id, app)?;
    let account_id = target.as_deref();
    let id = insert_errand(tx, thread_id, "", account_id, phone_id, goal, app)?;
    let intent_id =
        crate::task_intent::create_conn(tx, thread_id, goal, account_id, Some(phone_id), app)?;
    tx.execute(
        "UPDATE errand SET origin='chat', brief=?2, mode=?3, intent_id=?4 WHERE id=?1",
        params![
            id,
            Some(brief.trim()).filter(|b| !b.is_empty()),
            if explore { "explore" } else { "do" },
            intent_id
        ],
    )?;
    Ok(id)
}

/// 聊天回复挂载后执行脚本。绑定参数保存在不向前端序列化的 brief 中。
pub fn propose_sma(
    store: &Store,
    thread: &str,
    phone: &str,
    app: &str,
    goal: &str,
    request: &Value,
) -> Result<String> {
    let id = new_id("err");
    store.conn().execute(
        "INSERT INTO errand(id,thread_id,message_id,phone_id,goal,app,allow,created_at,origin,mode,status,brief)
         VALUES (?1,?2,'',?3,?4,?5,'[]',?6,'chat','sma','asking',?7)",
        params![id,thread,phone,goal,app,now_ms(),request.to_string()],
    )?;
    Ok(id)
}

/// 任务卡挂载后只允许一个执行者领取。
pub fn claim_sma(store: &Store, id: &str) -> Result<()> {
    let n = store.conn().execute(
        "UPDATE errand SET status='running',question=NULL
         WHERE id=?1 AND mode='sma' AND status='asking' AND message_id<>'' AND run_id IS NULL",
        params![id],
    )?;
    anyhow::ensure!(n == 1, "这条 SMA 请求已失效或已经开始");
    Ok(())
}

/// The message that shows an errand the 对话 started.
pub fn attach_message(store: &Store, id: &str, message_id: &str) -> Result<()> {
    store.conn().execute(
        "UPDATE errand SET message_id=?2 WHERE id=?1",
        params![id, message_id],
    )?;
    Ok(())
}

pub fn get(store: &Store, id: &str) -> Result<PhoneTask> {
    store
        .conn()
        .query_row(
            &format!("SELECT {COLS} FROM errand WHERE id=?1"),
            params![id],
            from_row,
        )
        .optional()?
        .ok_or_else(|| anyhow!("没有这件事（{id}）"))
}

/// Newest task in this topic, even if another kind of task superseded a failed one.
pub fn latest_in(store: &Store, thread: &str) -> Result<Option<PhoneTask>> {
    Ok(store.conn().query_row(
        &format!("SELECT {COLS} FROM errand WHERE thread_id=?1 ORDER BY created_at DESC, rowid DESC LIMIT 1"),
        [thread], from_row).optional()?)
}

/// The errands of a thread, oldest first.
pub fn in_thread(store: &Store, thread_id: &str) -> Result<Vec<PhoneTask>> {
    let c = store.conn();
    let mut st = c.prepare(&format!(
        "SELECT {COLS} FROM errand WHERE thread_id=?1 ORDER BY created_at, rowid"
    ))?;
    let rows = st.query_map(params![thread_id], from_row)?;
    Ok(rows.collect::<Result<_, _>>()?)
}

/// The errand of a thread waiting for the user's words, if any: it asked a question, or waits for
/// the user to deal with a screen (then「好了」says it is done). The user's next message in the
/// thread goes to it.
pub fn asking_in(store: &Store, thread_id: &str) -> Result<Option<PhoneTask>> {
    Ok(in_thread(store, thread_id)?
        .into_iter()
        .rev()
        .find(|e| (e.status == "asking" && e.question.is_some()) || e.status == "need_you"))
}

/// 引擎跑完一次任务后把步骤、终态与结果写回。卡片、续做和统计读的是同一份记录，
/// 与 errand 自己的循环共用状态机，不另造一套。
pub fn record_engine_run(
    store: &Store,
    id: &str,
    steps: &[String],
    status: &str,
    result: Option<String>,
    error: Option<String>,
    cost_cny: f64,
) -> Result<()> {
    let mut e = get(store, id)?;
    e.steps = steps.to_vec();
    e.status = status.to_owned();
    e.cost_cny = cost_cny;
    e.result = result;
    e.error = error;
    e.question = None;
    if matches!(status, "done" | "failed" | "stopped") {
        e.ended_at = Some(crate::runlog::now_ms());
    }
    save(store, &e)
}

fn save(store: &Store, e: &PhoneTask) -> Result<()> {
    let mut conn = store.conn();
    let tx = conn.transaction()?;
    let steps = serde_json::to_string(&e.steps)?;
    // Keep progress accurate even when the topic was closed during a phone task.
    tx.execute(
        "UPDATE plan_step SET updated_at=?1
         WHERE thread_id=?2 AND errand_id=?3 AND status='doing'
         AND EXISTS (SELECT 1 FROM errand WHERE id=?3 AND (status<>?4 OR steps<>?5))",
        params![now_ms(), e.thread_id, e.id, e.status, steps],
    )?;
    let updated = tx.execute(
        "UPDATE errand SET status=?2, history=?3, steps=?4, question=?5, answer=?6, result=?7, error=?8, run_id=?9, cost_cny=?10, skill_id=?11, skill_title=?12, ended_at=?13 WHERE id=?1",
        params![
            e.id,
            e.status,
            serde_json::to_string(&e.history)?,
            steps,
            e.question.as_ref().map(|q| q.to_string()),
            e.answer,
            e.result,
            e.error,
            e.run_id,
            e.cost_cny,
            e.skill_id,
            e.skill_title,
            e.ended_at,
        ],
    )?;
    anyhow::ensure!(updated == 1, "手机任务已移除");
    decision::sync(&tx, e)?;
    if e.is_over() {
        crate::plan::sync_errand_conn(&tx, e)?;
    }
    if let Some(intent_id) = e.intent_id.as_deref() {
        crate::task_intent::set_result_conn(
            &tx,
            intent_id,
            &e.status,
            e.result.as_deref(),
            e.error.as_deref(),
        )?;
    }
    tx.commit()?;
    Ok(())
}

/// The non-desktop host stops every interrupted session.
pub fn recover(store: &Store) -> Result<usize> {
    recover_sessions(store, false)
}

/// Only a chat request that never acquired a run can safely start automatically.
/// Replaying an in-flight operation could submit the same post or comment twice.
pub fn recover_for_dispatch(store: &Store) -> Result<usize> {
    recover_sessions(store, true)
}

/// SMA runs are resumable after a desktop restart. Clear the old in-flight run
/// binding so TaskSession can create a fresh verified attempt on the same task.
pub fn prepare_sma_recovery(store: &Store) -> Result<Vec<String>> {
    let mut conn = store.conn();
    let tx = conn.transaction_with_behavior(rusqlite::TransactionBehavior::Immediate)?;
    let ids = {
        let mut query = tx.prepare("UPDATE errand SET run_id=NULL,ended_at=NULL,error=NULL,question=NULL WHERE mode='sma' AND status='running' AND run_id IS NOT NULL RETURNING id")?;
        query
            .query_map([], |row| row.get::<_, String>(0))?
            .collect::<rusqlite::Result<Vec<_>>>()?
    };
    tx.commit()?;
    Ok(ids)
}

fn recover_sessions(store: &Store, keep_queued: bool) -> Result<usize> {
    let mut conn = store.conn();
    let tx = conn.transaction_with_behavior(rusqlite::TransactionBehavior::Immediate)?;
    let now = now_ms();
    let reason = "Loop 重启前任务中断，请核对手机上的进度后再继续";
    let interrupted = {
        let mut query = tx.prepare("UPDATE errand SET status='stopped', error=?1, ended_at=?2, question=NULL
            WHERE (status IN ('running','paused') OR (status='asking' AND (mode='sma' OR json_extract(question,'$.kind')='commit'))
                OR (mode!='browser' AND status IN ('need_you','asking') AND run_id IS NOT NULL))
            AND NOT (mode='sma' AND status='running')
            AND NOT (?3 AND origin='chat' AND mode!='sma' AND status='running' AND run_id IS NULL
                AND intent_id IS NOT NULL AND intent_id IN (SELECT id FROM task_intent WHERE status IN ('queued','planning')))
            RETURNING id,intent_id")?;
        query
            .query_map(params![reason, now, keep_queued], |r| {
                Ok((r.get::<_, String>(0)?, r.get::<_, Option<String>>(1)?))
            })?
            .collect::<rusqlite::Result<Vec<_>>>()?
    };
    for (id, intent) in &interrupted {
        if let Some((choice, progress)) = decision::refusal(&tx, id)? {
            let (answer, note) = if choice == "end" {
                ("end", "按你的决定结束本次，不再重试。".to_owned())
            } else {
                (
                    "skip",
                    format!("已跳过这一步，汇报中断。此前进展（未完整核实）：{progress}"),
                )
            };
            tx.execute(
                "UPDATE errand SET answer=?2,result=?3,error=NULL WHERE id=?1",
                params![id, answer, note],
            )?;
            if let Some(intent) = intent {
                crate::task_intent::set_result_conn(&tx, intent, "stopped", Some(&note), None)?;
            }
            continue;
        }
        if let Some(intent) = intent {
            crate::task_intent::set_result_conn(&tx, intent, "stopped", None, Some(reason))?;
        }
        tx.execute("UPDATE plan_step SET status='todo',note=?1,updated_at=?2 WHERE errand_id=?3 AND status='doing'",params![reason,now,id])?;
    }
    tx.execute("UPDATE run SET status='failed', error=?1, ended_at=?2 WHERE skill_id IN ('errand','explore') AND status='running'",params![reason,now])?;
    decision::recover(&tx)?;
    tx.commit()?;
    Ok(interrupted.len())
}

/// Durable dispatcher candidates.
pub fn pending_for_dispatch(store: &Store) -> Result<Vec<PhoneTask>> {
    let conn = store.conn();
    let mut st = conn.prepare(&format!(
        "SELECT {COLS} FROM errand WHERE status='running' AND run_id IS NULL ORDER BY created_at"
    ))?;
    Ok(st.query_map([], from_row)?.collect::<Result<Vec<_>, _>>()?)
}

/// Return only durable intents whose phone adapter has not been completed.
pub fn pending_intents(store: &Store) -> Result<Vec<PhoneTask>> {
    let conn = store.conn();
    let mut st = conn.prepare(&format!("SELECT {COLS} FROM errand WHERE origin='chat' AND mode!='sma' AND run_id IS NULL AND intent_id IN (SELECT id FROM task_intent WHERE status IN ('queued','planning')) AND status='running' ORDER BY created_at"))?;
    Ok(st.query_map([], from_row)?.collect::<Result<Vec<_>, _>>()?)
}

// ---- 和正在做的事说话 ----

#[derive(Default)]
pub struct Ctl {
    answer: Mutex<Option<String>>,
    stop: AtomicBool,
    stop_reason: OnceLock<&'static str>,
    notify: Notify,
}

fn active() -> &'static Mutex<HashMap<String, Arc<Ctl>>> {
    static A: OnceLock<Mutex<HashMap<String, Arc<Ctl>>>> = OnceLock::new();
    A.get_or_init(Mutex::default)
}

/// Is this errand being worked on right now (in this process)?
pub fn is_active(id: &str) -> bool {
    active().lock().unwrap().contains_key(id)
}

/// Hand the user's answer to the errand that is waiting for it. False when it is not running
/// (it let the phone go after waiting too long): then use [`resume_answer`] and start it again.
pub fn answer(id: &str, text: &str) -> bool {
    let Some(c) = active().lock().unwrap().get(id).cloned() else {
        return false;
    };
    *c.answer.lock().unwrap() = Some(text.to_string());
    c.notify.notify_waiters();
    true
}

/// Store the answer for an errand that is not running, so it picks it up when started again.
pub fn resume_answer(store: &Store, id: &str, text: &str) -> Result<()> {
    store
        .conn()
        .execute("UPDATE errand SET answer=?2 WHERE id=?1", params![id, text])?;
    Ok(())
}

/// Stop a running errand (it stops before its next step, or while waiting). Returns false when
/// it is not running; then it is marked stopped here.
pub fn stop(store: &Store, id: &str) -> Result<bool> {
    stop_with_reason(store, id, "已收到停止请求，任务未完成")
}

pub fn stop_with_reason(store: &Store, id: &str, reason: &'static str) -> Result<bool> {
    let active = active().lock().unwrap();
    if let Some(c) = active.get(id) {
        let _ = c.stop_reason.set(reason);
        c.stop.store(true, Ordering::SeqCst);
        c.notify.notify_waiters();
        return Ok(true);
    }
    let mut e = get(store, id)?;
    anyhow::ensure!(e.mode != "browser", "请在分发空间核实浏览器发布结果");
    if !e.is_over() {
        e.status = "stopped".into();
        e.error = Some(reason.into());
        e.question = None;
        e.ended_at = Some(now_ms());
        save(store, &e)?;
    }
    Ok(false)
}

/// Persist a stopped terminal state immediately, then signal an active executor.
/// Alma generations can outlive the local task future, so callers that need a
/// user-visible stop boundary use this instead of waiting for executor cleanup.
pub fn stop_and_persist(store: &Store, id: &str, reason: &'static str) -> Result<bool> {
    let active_run = stop_with_reason(store, id, reason)?;
    let mut task = get(store, id)?;
    if !task.is_over() {
        task.status = "stopped".into();
        task.error = Some(reason.into());
        task.question = None;
        task.ended_at = Some(now_ms());
        save(store, &task)?;
    }
    Ok(active_run)
}

/// It could not start (phone busy, unreachable …): mark it failed and say why in the thread.
pub fn fail(store: &Store, id: &str, reason: &str) -> Result<()> {
    let mut e = get(store, id)?;
    e.status = "failed".into();
    e.error = Some(reason.to_string());
    e.question = None;
    e.ended_at = Some(now_ms());
    save(store, &e)?;
    say(
        store,
        &e,
        &format!("没开始做：{reason}"),
        "failed",
        json!({}),
    )?;
    Ok(())
}

/// 执行期间注册，离开作用域即释放。
struct Active(String);
impl Active {
    fn new(id: &str) -> Result<(Active, Arc<Ctl>)> {
        let mut a = active().lock().unwrap();
        if a.contains_key(id) {
            bail!("这件事已经在做了");
        }
        let c = Arc::new(Ctl::default());
        a.insert(id.to_string(), c.clone());
        Ok((Active(id.to_string()), c))
    }
}
impl Drop for Active {
    fn drop(&mut self) {
        active().lock().unwrap().remove(&self.0);
    }
}

/// Exploration is bounded so it cannot wander forever. Ordinary phone tasks use
/// UNLIMITED_STEPS and stop on completion, cancellation, time, or another failure guard.
pub const EXPLORE_STEPS: u32 = 30;
pub const UNLIMITED_STEPS: u32 = u32::MAX;
/// Say something in the errand's thread. `stage`: what the message is about, for its buttons.
fn say(store: &Store, e: &PhoneTask, text: &str, stage: &str, extra: Value) -> Result<String> {
    let mut action =
        json!({ "kind": "errand", "errandId": e.id, "stage": stage, "phoneId": e.phone_id });
    if let (Value::Object(a), Value::Object(x)) = (&mut action, extra) {
        a.extend(x);
    }
    crate::chat::add_message(store, &e.thread_id, "loop", text, &action)
}

/// What the user calls an app, for the step labels (the package when unknown).
fn app_name(package: &str) -> &str {
    match package {
        "com.xingin.xhs" => "小红书",
        "com.tencent.mm" => "微信",
        "com.ss.android.ugc.aweme" => "抖音",
        "com.zhiliaoapp.musically" => "TikTok",
        "com.taobao.taobao" => "淘宝",
        "com.android.settings" => "设置",
        p => p,
    }
}

fn clip(s: &str, n: usize) -> String {
    if s.chars().count() <= n {
        s.to_string()
    } else {
        format!("{}…", s.chars().take(n).collect::<String>())
    }
}

/// Characters of what Loop knows about the user that a task is handed at most (what does not fit is counted, and the task is told).
pub const PREFS_BUDGET: usize = 1200;

/// What a preference takes up in the brief: its text and the line's dash.
fn pref_cost(m: &crate::memory::Mem) -> usize {
    m.text.trim().chars().count() + 3
}

/// What Loop knows about the user that this task is handed: all of it while it fits [`PREFS_BUDGET`], else the ones that fit
/// the goal best (what they say and the questions they were written to answer, `retrieval::rank`) until the budget is used.
/// `prefs` comes newest first and the lines keep that order. Returns the lines and how many were left out.
pub fn prefs_for(goal: &str, prefs: &[crate::memory::Mem], now: i64) -> (Vec<String>, usize) {
    prefs_within(goal, prefs, PREFS_BUDGET, now)
}

pub(crate) fn prefs_within(
    goal: &str,
    prefs: &[crate::memory::Mem],
    budget: usize,
    now: i64,
) -> (Vec<String>, usize) {
    let mut chosen = vec![true; prefs.len()];
    if prefs.iter().map(pref_cost).sum::<usize>() > budget {
        chosen.fill(false);
        let mut left = budget;
        for (i, _) in crate::retrieval::rank(goal, prefs, now) {
            let cost = pref_cost(&prefs[i]);
            if cost <= left {
                chosen[i] = true;
                left -= cost;
            }
        }
    }
    let out: Vec<String> = prefs
        .iter()
        .zip(&chosen)
        .filter(|(_, c)| **c)
        .map(|(m, _)| String::from(m.text.trim()))
        .collect();
    let left_out = prefs.len() - out.len();
    (out, left_out)
}

/// Characters of past examples a task is handed at most.
const TRACES_BUDGET: usize = 600;

/// 当前对话背景、偏好和同应用的参考轨迹。可执行技能由手机引擎按目标应用召回。
pub fn compose_brief(
    background: &str,
    prefs: &[String],
    left_out: usize,
    traces: &[crate::trace::Trace],
) -> String {
    let mut out: Vec<String> = vec![];
    let background = clip(background.trim(), 1500);
    if !background.is_empty() {
        out.push(format!("对话里的背景：{background}"));
    }
    if !prefs.is_empty() {
        out.push("关于用户（仅供参考，不改变本次目标应用、要求或授权）：".into());
        out.extend(prefs.iter().map(|p| format!("- {p}")));
        if left_out > 0 {
            out.push(format!("（还有 {left_out} 条关于用户的没有带上，和这件事关系不大；拿不准某件事该不该做，问用户。）"));
        }
    }
    if !traces.is_empty() {
        out.push(
            "以前办成过的类似的事（只供参考：界面可能变了，里面的具体内容属于那一次，别照搬）："
                .into(),
        );
        let mut left = TRACES_BUDGET;
        for t in traces {
            let apps: Vec<&str> = t.apps.iter().map(|a| app_name(a)).collect();
            let line = clip(
                &format!(
                    "- 「{}」（{}）：{}",
                    t.goal,
                    apps.join("、"),
                    t.steps.join(" → ")
                ),
                300,
            );
            let n = line.chars().count();
            if n > left {
                break;
            }
            left -= n;
            out.push(line);
        }
    }
    out.join("\n")
}

/// What the task last knew about the screen, from the notes it made as it went (what each screen was, in a few words),
/// oldest first. A task that fails after it already found something should not take that with it.
pub fn last_seen(e: &PhoneTask) -> Vec<String> {
    let mut out: Vec<String> = vec![];
    for h in e.history.iter().rev() {
        let Some(s) = h["screenSummary"]
            .as_str()
            .map(str::trim)
            .filter(|s| !s.is_empty())
        else {
            continue;
        };
        let s = clip(s, 100);
        if out.last() != Some(&s) {
            out.push(s);
        }
        if out.len() >= 4 {
            break;
        }
    }
    out.reverse();
    out
}

/// 引擎/宿主记下的失败原因，翻成给用户看的一句话：卡片和对话里不出现「宿主」「影子」、
/// `subgoal_failed` 这类内部叫法。认不出的原因原样留着，只把已知内部词换掉。
pub fn plain_failure(raw: &str) -> String {
    let t = raw.trim();
    if t.is_empty() {
        return "手机上的任务没成功".into();
    }
    let fixed: [(&str, &str); 12] = [
        ("宿主拒绝影子请求", "Loop 没能把这一步发到手机上"),
        ("宿主安全底线已拒绝动作", "Loop 的安全校验拦下了这一步"),
        (
            "宿主底线拦截：commit_denied",
            "这一步要在手机上确认后才能继续",
        ),
        (
            "capture_screen_blocked",
            "屏幕上像是输入密码的页面，没有继续",
        ),
        ("budget_exceeded", "时间、费用或步数到上限了，先停在这里"),
        (
            "model_quota_exhausted",
            "手机操作模型的额度用完了，先停在这里",
        ),
        ("cancelled", "任务被取消了"),
        ("assistance_timeout", "等你处理的事情超时了，先停在这里"),
        ("assistance_cancelled", "等你处理的事情被取消了"),
        ("navigation_failed", "想回到原来的页面没回成，先停在这里"),
        ("pending_action_not_confirmed", "这一步没有确认，没有执行"),
        ("content_mismatch", "提交前发现屏幕上的内容对不上，没有提交"),
    ];
    for (k, v) in fixed {
        if t == k {
            return v.into();
        }
    }
    if let Some(rest) = t.strip_prefix("subgoal_failed:") {
        let reason = rest.split_once('：').map(|(_, r)| r.trim()).unwrap_or("");
        return if reason.is_empty() {
            "手机上的任务没走完".into()
        } else {
            plain_failure(reason)
        };
    }
    if let Some(detail) = t.strip_prefix("模型输出无法使用：")
        && (detail.starts_with("屏幕上找不到「") || detail.starts_with("屏幕上有多个「"))
    {
        return format!("{}，未点击。请根据最新画面重新定位", clip(detail, 100));
    }
    for (prefix, plain) in [
        ("模型输出无法使用", "手机操作模型没能给出下一步操作"),
        ("模型调用失败", "手机操作模型没有响应"),
        ("模型判断做不下去", "手机操作模型判断做不下去了"),
    ] {
        if t.starts_with(prefix) {
            return plain.into();
        }
    }
    let mut out = t.to_owned();
    for (from, to) in [
        ("宿主底线拦截", "安全校验拦下了这一步"),
        ("宿主拒绝", "Loop 的安全校验拦下了这一步"),
        ("宿主", "Loop"),
        ("影子请求", "这次请求"),
        ("影子运行", "这次任务"),
        ("影子评测", "预演"),
        ("影子观察", "预演观察"),
        ("影子", "预演"),
        ("gateway", "安全校验"),
        ("subgoal_failed", "任务没走完"),
    ] {
        out = out.replace(from, to);
    }
    out.trim().to_owned()
}

/// The goal, short, for reasons and labels.
pub(crate) fn clip_goal(goal: &str) -> String {
    clip(goal, 20)
}

/// Tools of the model process that only read the web: what they bring is information, not something a skill could replay.
const WEB_TOOLS: [&str; 2] = ["web_search", "fetch_page"];

fn is_web_call(h: &Value) -> bool {
    h["action"]["kind"] == "mcp_call"
        && h["action"]["tool"]
            .as_str()
            .is_some_and(|t| WEB_TOOLS.contains(&t))
}

// ---- 存成流程 ----

/// The app most steps happened in (or the one the task named).
fn main_app(e: &PhoneTask) -> Option<String> {
    let mut n: HashMap<String, usize> = HashMap::new();
    for h in &e.history {
        if let Some(p) = h["package"]
            .as_str()
            .filter(|p| !crate::teach::is_launcher(p))
        {
            *n.entry(p.to_string()).or_default() += 1;
        }
    }
    n.into_iter()
        .max_by_key(|(_, c)| *c)
        .map(|(p, _)| p)
        .or_else(|| e.app.clone())
}

/// Give a drafted skill its real id and title, and a first comment line saying what it does
/// (the skill list shows it).
pub(crate) fn finish_yaml(yaml: &str, id: &str, title: &str, goal: &str) -> String {
    let mut out = vec![format!(
        "# {}（在对话里交代、Loop 自己做成后存下的）",
        clip(goal.lines().next().unwrap_or_default(), 60)
    )];
    let mut has_id = false;
    for line in yaml.lines() {
        if line.starts_with('#') && out.len() == 1 && !has_id {
            continue;
        } else if line.starts_with("id:") {
            out.push(format!("id: {id}"));
            out.push(format!("title: {}", crate::teach::scalar(title)));
            has_id = true;
        } else if line.starts_with("title:") {
            continue;
        } else {
            out.push(line.to_string());
        }
    }
    if !has_id {
        out.insert(1, format!("title: {}", crate::teach::scalar(title)));
        out.insert(1, format!("id: {id}"));
    }
    out.join("\n") + "\n"
}

/// How many drafts (the first and its fixes) a skill gets before giving up.
const DRAFTS: usize = 3;

/// Write the way a finished errand was done as a skill (`mine.<name>`) and save it with the
/// user's own skills. The model drafts it from the steps that worked; a draft that does not
/// parse, or whose params don't hold together ([`check_params`]), goes back to the model with what
/// is wrong, up to [`DRAFTS`] times. It is not tried on the phone first: that took minutes, held
/// the phone, and a skill that is off shows it the first time it runs (and says where).
pub async fn draft_skill<A: Agent + ?Sized>(store: &Store, agent: &A, id: &str) -> Result<Skill> {
    let mut e = get(store, id)?;
    if e.status != "done" {
        bail!("这件事还没做完，存不了流程");
    }
    // Saved before: only again when that skill was deleted since.
    if let Some(s) = e.skill_id.as_ref().filter(|_| !e.skill_removed) {
        bail!("已经存成流程了（{s}）");
    }
    // A skill replays screen steps; an external tool's call can't be replayed from one.
    if e.history
        .iter()
        .any(|h| h["action"]["kind"] == "mcp_call" && !is_web_call(h))
    {
        bail!(
            "这次用到了外部工具（MCP），流程里没法重放它们，存不了流程。想定期做的话，把用到外部工具的那部分去掉再交代一次"
        );
    }
    let app = main_app(&e).ok_or_else(|| anyhow!("不知道这件事是在哪个 App 里做的"))?;
    let skill_id = format!("mine.{}", crate::teach::new_name());
    let mut previous: Option<(String, String)> = None;
    for attempt in 0..DRAFTS {
        let mut req = json!({ "goal": e.goal, "app": app, "history": e.history, "result": e.result.clone().unwrap_or_default() });
        if let Some((y, err)) = &previous {
            req["previous"] = json!(y);
            req["error"] = json!(err);
        }
        let t0 = Instant::now();
        // A draft the model fails to write (cut off, nothing parseable) is one failed draft,
        // not the end: the next one gets another try.
        let r = match agent.call("errand_skill", req).await {
            Ok(r) => r,
            Err(err) => {
                log::warn!("errand skill draft {attempt}: {err:#}");
                let kept = previous
                    .as_ref()
                    .map(|(y, _)| y.clone())
                    .unwrap_or_default();
                previous = Some((kept, format!("上一次没写出来：{err:#}")));
                continue;
            }
        };
        if let Some(model) = r["model"].as_str() {
            let usage: Option<Usage> = serde_json::from_value(r["usage"].clone()).ok();
            record_call(
                store,
                None,
                e.run_id.as_deref(),
                None,
                "errand_skill",
                model,
                usage.as_ref(),
                r["costCny"].as_f64().unwrap_or(0.0),
                t0.elapsed().as_millis() as u64,
            )?;
        }
        let title = r["title"]
            .as_str()
            .map(str::trim)
            .filter(|t| !t.is_empty())
            .map(String::from)
            .unwrap_or_else(|| clip(&e.goal, 10));
        let yaml = finish_yaml(
            r["yaml"].as_str().unwrap_or_default(),
            &skill_id,
            &title,
            &e.goal,
        );
        let skill = match Skill::parse(&yaml) {
            Ok(s) => s,
            Err(err) => {
                log::warn!("errand skill draft {attempt} does not parse: {err:#}");
                previous = Some((yaml, format!("脚本格式不对：{err:#}")));
                continue;
            }
        };
        if let Err(why) = check_params(&skill, &yaml) {
            log::warn!("errand skill draft {attempt}: params: {why}");
            previous = Some((yaml, why));
            continue;
        }
        let skill = crate::teach::save(&yaml)?;
        e.skill_id = Some(skill.id.clone());
        e.skill_title = Some(skill.title.clone());
        save(store, &e)?;
        return Ok(skill);
    }
    bail!(
        "写了 {DRAFTS} 稿都不合格，先不存。最后一次：{}",
        previous.map(|(_, e)| clip(&e, 200)).unwrap_or_default()
    )
}

/// A drafted skill's params make sense: each is used in the steps as `{name}`, can be tried
/// (has an example or a default), and this run's value isn't still written into the steps.
/// `Err` says what to fix, for the next draft.
pub(crate) fn check_params(skill: &Skill, yaml: &str) -> std::result::Result<(), String> {
    // The steps part only: the params block itself holds the examples.
    let steps = yaml.find("\nsteps:").map(|i| &yaml[i..]).unwrap_or(yaml);
    let mut why = vec![];
    for p in &skill.params {
        let used = format!("{{{}}}", p.name);
        if !steps.contains(&used) {
            why.push(format!(
                "参数 {} 在步骤里没用到：要用的地方写 {used}，用不到就删掉这个参数",
                p.name
            ));
        }
        if p.example.is_none() && p.default.is_none() {
            why.push(format!(
                "参数 {} 没写 example：写上这次的值，试跑要用",
                p.name
            ));
        }
        if let Some(x) = p.example.as_deref().filter(|x| x.chars().count() >= 2) {
            let bare = steps.replace(&used, "");
            if bare.contains(x) {
                why.push(format!("步骤里还直接写着这次的值「{x}」：换成 {used}"));
            }
        }
    }
    if why.is_empty() {
        Ok(())
    } else {
        Err(why.join("；"))
    }
}

#[cfg(test)]
mod plain_failure_tests {
    use super::plain_failure;

    #[test]
    fn internal_failures_are_told_in_words_the_user_knows() {
        assert_eq!(
            plain_failure("宿主拒绝影子请求"),
            "Loop 没能把这一步发到手机上"
        );
        assert_eq!(plain_failure("subgoal_failed:task"), "手机上的任务没走完");
        assert_eq!(
            plain_failure("subgoal_failed:task：模型输出无法使用：格式不对"),
            "手机操作模型没能给出下一步操作"
        );
        assert_eq!(plain_failure("证据不足"), "证据不足");
        assert!(
            plain_failure("subgoal_failed:task：模型输出无法使用：屏幕上找不到「展开 1 条回复」")
                .contains("展开 1 条回复")
        );
        assert_eq!(
            plain_failure("宿主底线拦截：commit_denied"),
            "这一步要在手机上确认后才能继续"
        );
        for raw in [
            "宿主拒绝影子请求",
            "subgoal_failed:task：模型输出无法使用：x",
            "影子观察缺少截图，无法确认实际屏幕尺寸",
            "宿主底线拦截：commit_denied",
        ] {
            let out = plain_failure(raw);
            for bad in ["宿主", "影子", "subgoal_failed", "gateway"] {
                assert!(!out.contains(bad), "{raw} → {out} 不该带内部词 {bad}");
            }
        }
    }
}

/// Use only the path of a single note in the assigned goal. Do not use the
/// brief, screen text or any opaque share parameters as navigation commands.
pub fn xhs_note_goal(goal: &str) -> Option<(String, String)> {
    static LINK: OnceLock<regex::Regex> = OnceLock::new();
    let re = LINK.get_or_init(|| regex::Regex::new(
        r"https?://(?:www\.)?xiaohongshu\.com/(?:discovery/item|explore)/([0-9a-fA-F]{24})(?:[?#][a-zA-Z0-9_=&%+./?#~-]*)?"
    ).unwrap());
    let mut links = re.captures_iter(goal);
    let hit = links.next()?;
    let whole = hit.get(0)?;
    let requests_note = [
        "打开",
        "点开",
        "读取",
        "提取",
        "读出",
        "查看",
        "读一下",
        "看看",
    ]
    .iter()
    .any(|s| goal.contains(s));
    if (!requests_note && goal.trim() != whole.as_str())
        || links.next().is_some()
        || goal[..whole.start()].ends_with(['/', '=', '?', '&'])
        || goal[whole.end()..]
            .starts_with(|c: char| c.is_ascii_alphanumeric() || "/_%-".contains(c))
        || [
            "不要打开",
            "不打开",
            "只搜索",
            "直接搜索",
            "不要点开",
            "不用打开",
            "别打开",
            "禁止打开",
            "不要访问",
            "复制链接",
            "发送链接",
        ]
        .iter()
        .any(|s| goal.contains(s))
    {
        return None;
    }
    let id = hit[1].to_owned();
    let mut sanitized = goal.to_owned();
    sanitized.replace_range(whole.range(), &format!("笔记 ID {id}"));
    Some((id, sanitized))
}

#[test]
fn extract_note_target_without_forwarding_share_parameters() {
    let id = "6b28e5d70000000000d03092";
    let url = format!("https://www.xiaohongshu.com/discovery/item/{id}");
    let (target, text) = xhs_note_goal(&format!(
        "请打开笔记（{url}?xsec_token=opaque&source=share），提取字幕"
    ))
    .unwrap();
    assert_eq!(target, id);
    assert_eq!(text, format!("请打开笔记（笔记 ID {id}），提取字幕"));
    assert!(xhs_note_goal(&url.replace("discovery/item", "explore")).is_some());
    for bad in [
        format!("{url}f"),
        format!("{url} {url}"),
        format!("不要打开{url}"),
        format!("请复制{url}"),
        format!("直接搜索标题，参考{url}"),
        format!("https://other.invalid/?url={url}"),
        url.replace(".com/", ".com.example/"),
    ] {
        assert!(xhs_note_goal(&bad).is_none());
    }
}
