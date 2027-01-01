//! The model selects one action against a fresh frame. Only the host reads values,
//! builds commit payloads, and decides what constitutes a completed account task.
use super::*;
use anyhow::{Context, ensure};
use std::path::Path;

// Some providers quote JSON integer references. Never infer an index from a label or coordinate.
fn node_index(index: &Value) -> Option<usize> {
    match index {
        Value::String(s) if s.bytes().all(|b| b.is_ascii_digit()) => s.parse().ok(),
        _ => usize::try_from(index.as_u64()?).ok(),
    }
}

#[test]
fn node_references_accept_decimal_strings_but_not_arbitrary_input() {
    for value in [json!(7), json!("7")] {
        assert_eq!(node_index(&value), Some(7));
    }
    for value in [
        json!(null),
        json!(false),
        json!("-1"),
        json!(""),
        json!("+7"),
        json!("7.0"),
        json!(7.1),
        json!("[7]"),
        json!("18446744073709551616"),
    ] {
        assert_eq!(node_index(&value), None);
    }
}

fn node<'t>(tree: &'t UiTree, index: &Value) -> Option<&'t Node> {
    let n = tree.nodes.get(node_index(index)?)?;
    (!n.password && !n.bounds.is_empty()).then_some(n)
}

fn label(n: &Node) -> &str {
    if n.text.trim().is_empty() {
        n.desc.trim()
    } else {
        n.text.trim()
    }
}

fn fields(tree: &UiTree, refs: &Value, names: &[&str]) -> Value {
    let mut result = json!({});
    for &key in names {
        let Some(n) = node(tree, &refs[key]) else {
            continue;
        };
        let text = label(n);
        result[key] = match key {
            "handle" | "title" | "bio" => json!(text),
            "avatar_bounds" => {
                let b = n.bounds;
                json!(format!("[{},{}][{},{}]", b.left, b.top, b.right, b.bottom))
            }
            _ => json!(metric(n, key)),
        };
    }
    result
}

fn metric(n: &Node, key: &str) -> Option<i64> {
    if note_title(n).is_some() {
        // Card titles and author names can themselves contain numbers.
        let tail = n.desc.split_once(",来自")?.1.split_once(',')?.1;
        let suffix = match key {
            "likes" => "赞",
            "views" => "阅读",
            _ => return None,
        };
        return tail
            .split('，')
            .find_map(|part| parse_count(part.strip_suffix(suffix)?));
    }
    crate::selector::count_in(label(n))
}

fn note_title(n: &Node) -> Option<&str> {
    let desc = n
        .desc
        .strip_prefix("笔记,")
        .or_else(|| n.desc.strip_prefix("视频,"))?;
    Some(desc.split_once(",来自")?.0)
}

fn verified_handle(reason: &str) -> Option<String> {
    for marker in ["当前账号为「", "显示昵称 「", "显示昵称「"] {
        if let Some((_, rest)) = reason.split_once(marker) {
            if let Some((name, _)) = rest.split_once('」') {
                let name = name.trim();
                if !name.is_empty() {
                    return Some(name.to_string());
                }
            }
        }
    }
    None
}

fn results(
    skill: &str,
    tree: &UiTree,
    refs: &Value,
    progress: &Value,
    reason: &str,
) -> Result<Value> {
    match skill {
        "xhs.morning_check" => {
            let data = fields(tree, refs, &["followers", "following", "likes", "handle"]);
            ensure!(data["followers"].is_i64(), "没有读到粉丝数");
            Ok(data)
        }
        id if id.ends_with(".profile_sync") => {
            let data = fields(tree, refs, &["handle", "bio", "avatar_bounds"]);
            ensure!(
                data["handle"].as_str().is_some_and(|s| !s.is_empty()),
                "没有读到账号名"
            );
            Ok(data)
        }
        "xhs.read_stats" => {
            ensure!(progress["followers"].is_i64(), "缺少本号粉丝数");
            Ok(
                json!({"followers":progress["followers"],"likes_total":progress["likes_total"],"posts":progress["posts"]}),
            )
        }
        "xhs.publish" => anyhow::bail!("未取得发布回执"),
        _ => Ok(json!({"说明":reason})),
    }
}

impl<P: Phone, A: Agent> Runtime<'_, P, A> {
    pub(super) async fn run_prompt(&mut self, path: &Path) -> Result<Outcome, StepError> {
        let id = self.skill.id.as_str();
        if crate::chat::disabled_skill_ids().contains(&self.skill.id) {
            return Err(anyhow!("技能已停用：{}", self.skill.title).into());
        }
        let text = std::fs::read_to_string(path).context("读取技能提示词")?;
        let prompt = crate::chat::parse_ai_skill(id, &text)
            .filter(|k| !k.instructions.is_empty())
            .context("技能提示词为空")?;
        let (platform_id, _) = id.split_once('.').context("技能缺少平台标识")?;
        let platform = crate::social::platform(platform_id)?;
        let handle: Option<String> = self.log.account_id.as_ref().map(|account| {
            self.log.store().conn().query_row(
                "SELECT handle FROM account WHERE id=?1 AND phone_id=?2 AND platform=?3 AND removed_at IS NULL",
                rusqlite::params![account, self.opts.phone_id, platform_id],
                |row| row.get(0),
            )
        }).transpose().context("请核对任务绑定的账号和手机")?;
        if id == "xhs.publish" {
            self.checked_publication()?;
        }
        let mut params = json!({});
        for param in &self.skill.params {
            if let Some(value) = self.vars.get(&param.name) {
                params[&param.name] = value.clone();
            }
        }
        let mut params = json!(self.skill.bind(&params)?);
        if id == "xhs.warmup" && params["topics"].is_null() {
            params["topics"] = json!([]);
        }
        if id == "xhs.publish" {
            params["post"] = self.vars["post"].clone();
        }
        let mut checkpoint = self.opts.resume.clone().unwrap_or(json!({}));
        if checkpoint.get("inFlight").is_some() {
            return Err(anyhow!("上次提交结果未知，请先核对记录").into());
        }
        let mut progress = checkpoint
            .get("progress")
            .cloned()
            .unwrap_or(json!({"posts":[],"seen":[]}));
        if !progress["seen"].is_array() || !progress["posts"].is_array() {
            return Err(anyhow!("无法恢复本次技能进度").into());
        }
        let mut history = vec![];
        let mut current_note = None;
        let mut card: Option<Node> = None;
        let mut outside = 0;
        let feed_only =
            id == "xhs.warmup" && params["topics"].as_array().is_some_and(Vec::is_empty);
        let mut reminded_feed = false;
        let mut retried_profile = false;
        let mut consecutive_waits = 0;
        let yield_flag = self.opts.yield_flag.clone();
        let should_yield = || {
            yield_flag
                .as_ref()
                .is_some_and(|flag| flag.load(std::sync::atomic::Ordering::SeqCst))
        };
        crate::chat::usage::record(self.log.store(), id);
        loop {
            if self.log.steps_logged() >= self.skill.budget.steps || self.out_of_time() {
                return Err(anyhow!("本次技能执行已达上限").into());
            }
            if should_yield() {
                return Ok(Outcome::Yielded { checkpoint });
            }
            self.fresh = false;
            let tree = self.look_retry().await?;
            let frame = self.obs.as_ref().unwrap();
            if !frame.is_in_foreground(&self.skill.app) {
                if outside >= 3 {
                    return Err(anyhow!("无法进入目标应用，请检查手机").into());
                }
                if outside == 0 {
                    self.act(&Action::Launch {
                        package: self.skill.app.clone(),
                    })
                    .await?;
                }
                outside += 1;
                tokio::time::sleep(Duration::from_secs(1)).await;
                continue;
            }
            outside = 0;
            let (mut cards, visible) = self.visible_progress(&tree, &progress);
            let frame = self.obs.as_ref().unwrap();
            let mut lines = tree.to_lines();
            if id.ends_with(".profile_sync") {
                for n in tree
                    .nodes
                    .iter()
                    .filter(|n| n.class.ends_with("ImageView") && !n.has_label())
                {
                    lines.push_str(&format!("[{}] ImageView {:?}\n", n.idx, n.bounds));
                }
            }
            let mut request = json!({
                "skill": id, "instructions": prompt.instructions, "app": self.skill.app,
                "accountId": self.log.account_id, "account": handle,
                "tree": clip(&lines, 16000), "params": params,
                "history": history, "progress": visible,
                "stepsLeft": self.skill.budget.steps - self.log.steps_logged(),
            });
            if id != "xhs.reply_comments"
                && let Some(png) = frame.screenshot.as_deref()
                && let Ok((jpg, _)) = crate::agent::model_image(png)
            {
                request["screenshotB64"] =
                    json!(base64::engine::general_purpose::STANDARD.encode(jpg));
                request["screenshotMime"] = json!("image/jpeg");
            }
            let path = format!("skill[{}]", self.log.steps_logged());
            let action = self.decide(request, &path).await?;
            let kind = action["kind"].as_str().context("技能动作不完整")?;
            let reason = clip(action["reason"].as_str().unwrap_or_default(), 240);
            if self.out_of_time() {
                return Err(anyhow!("已到本次浏览时限").into());
            }
            if self.gw.takeover().is_held() {
                return Ok(Outcome::Interrupted);
            }
            if should_yield() {
                return Ok(Outcome::Yielded { checkpoint });
            }
            if kind != "wait" {
                consecutive_waits = 0;
            }
            let refs = &action["fields"];
            let target = || {
                node(&tree, &action["node"])
                    .filter(|n| n.enabled)
                    .context("找不到指定控件")
            };
            match kind {
                "done" => {
                    // A visible creator on the recommended feed is not the signed-in user.
                    if id == "douyin.profile_sync"
                        && tree
                            .nodes
                            .iter()
                            .any(|n| n.selected && matches!(label(n), "推荐" | "首页"))
                        && !tree.nodes.iter().any(|n| n.selected && label(n) == "我")
                    {
                        if retried_profile {
                            return Err(anyhow!(
                                "仍在抖音推荐页，未能核实本人主页，未更新账号资料"
                            )
                            .into());
                        }
                        retried_profile = true;
                        history.push(json!({"kind":"rejected","reason":"当前选中首页或推荐，未进入本人主页"}));
                        continue;
                    }
                    if id == "xhs.reply_comments" && checkpoint.get("send").is_some() {
                        self.restore_unsent()?;
                        return Err(anyhow!("没找到与审核记录一致的原评论，未发送").into());
                    }
                    let result = results(id, &tree, refs, &progress, &reason)?;
                    return Ok(Outcome::Done { result });
                }
                "fail"
                    if feed_only
                        && !reminded_feed
                        && (reason.contains("topics")
                            || reason.contains("缺少话题")
                            || reason.contains("未指定话题")) =>
                {
                    // A legacy model can treat the optional filter as required.
                    // Give it one fresh observation, without granting any new actions.
                    reminded_feed = true;
                    history.push(json!({"kind":"instruction","reason":"当前任务是首页推荐浏览。话题可选，选普通推荐笔记阅读，不要搜索。"}));
                    continue;
                }
                "fail" => return Err(anyhow!("技能未完成：{reason}").into()),
                "help" => {
                    let kind = if reason.contains("登录") {
                        AskKind::Login
                    } else {
                        AskKind::Verify
                    };
                    let title = format!("请核对{}页面", platform.name);
                    let mut details = json!({});
                    if id.ends_with(".profile_sync")
                        && (reason.contains("身份不符") || reason.contains("身份不一致"))
                    {
                        details["issue"] = json!("identity_mismatch");
                        if let Some(name) = verified_handle(&reason) {
                            details["verifiedHandle"] = json!(name);
                        }
                        if let Some(expected) = handle.as_deref() {
                            details["expectedHandle"] = json!(expected);
                        }
                    }
                    let ask_id = self.log.ask_with_details(
                        &self.opts.phone_id,
                        kind,
                        &title,
                        &reason,
                        None,
                        &details,
                    )?;
                    return Ok(Outcome::Waiting {
                        ask_id,
                        kind,
                        reason,
                    });
                }
                "wait" => {
                    consecutive_waits += 1;
                    if id == "xhs.reply_comments" && consecutive_waits >= 4 {
                        return Err(anyhow!(
                            "小红书连续等待后仍未识别可操作的页面，请核对当前页面"
                        )
                        .into());
                    }
                    tokio::time::sleep(Duration::from_secs(1)).await;
                }
                "back" => {
                    card = None;
                    self.act(&Action::Back).await?;
                    current_note = None;
                }
                "swipe" => {
                    let dir =
                        serde_json::from_value(action["dir"].clone()).context("滑动方向无效")?;
                    self.swipe(dir, None, None, &path).await?;
                }
                "tap" | "note" => {
                    let n = target()?;
                    let (x, y) = n.bounds.center();
                    if !n.has_label() && !n.clickable {
                        return Err(anyhow!("控件无法核对").into());
                    }
                    self.look().await?;
                    let fresh_frame = self.obs.as_ref().context("未能复核屏幕")?;
                    if !fresh_frame.is_in_foreground(&self.skill.app) {
                        continue;
                    }
                    let fresh = fresh_frame.tree.as_ref().context("未能复核控件")?;
                    if !fresh.nodes.iter().any(|f| {
                        f.enabled
                            && !f.password
                            && f.bounds == n.bounds
                            && f.class == n.class
                            && f.text == n.text
                            && f.desc == n.desc
                    }) {
                        history.push(json!({"kind":kind,"reason":"页面已变化，重新选择"}));
                        continue;
                    }
                    if kind == "note" {
                        if id != "xhs.warmup"
                            || label(n).contains("直播")
                            || progress["seen"].as_array().unwrap().len() >= 30
                        {
                            return Err(anyhow!("超出本次浏览范围").into());
                        }
                        if label(n).is_empty() || self.gw.commit_hit(fresh, x, y).is_some() {
                            return Err(anyhow!("无法确认当前笔记").into());
                        }
                        current_note = Some(label(n).to_owned());
                        progress["seen"]
                            .as_array_mut()
                            .unwrap()
                            .push(json!(label(n)));
                    } else {
                        current_note = None;
                    }
                    if id == "xhs.read_stats" && note_title(n).is_some() {
                        card = Some(n.clone());
                    }
                    self.act(&Action::Tap { x, y }).await?;
                }
                "account" if id == "xhs.read_stats" => {
                    let data = fields(&tree, refs, &["followers", "likes_total"]);
                    progress["followers"] = data["followers"].clone();
                    progress["likes_total"] = data["likes_total"].clone();
                }
                "post" if id == "xhs.read_stats" => {
                    let mut row = fields(
                        &tree,
                        refs,
                        &["title", "likes", "comments", "saves", "views"],
                    );
                    if let Some(title) = node(&tree, &refs["title"]).and_then(note_title) {
                        row["title"] = json!(title);
                    }
                    if let Some(item) = card.as_ref() {
                        if row["title"].is_null() {
                            row["title"] = json!(note_title(item));
                        }
                        if row["title"].as_str() == note_title(item) {
                            for key in ["likes", "views"] {
                                if row[key].is_null() {
                                    row[key] = json!(metric(item, key));
                                }
                            }
                        }
                    }
                    let posts = progress["posts"].as_array_mut().unwrap();
                    let target = params["notes"].as_u64().unwrap_or_default() as usize;
                    if posts.len() >= target {
                        return Err(anyhow!(
                            "已采集 {target} 条作品，请用 done 汇报，不要继续点下一条"
                        )
                        .into());
                    }
                    if !row["title"].as_str().is_some_and(|s| !s.trim().is_empty()) {
                        return Err(
                            anyhow!("当前作品标题未核实，请回到作品卡片或详情页补读标题").into(),
                        );
                    }
                    if !posts.iter().any(|p| p["title"] == row["title"]) {
                        posts.push(row);
                    }
                    card = None;
                }
                "reply" if id == "xhs.reply_comments" => {
                    let n = target()?;
                    let notification = cards.remove(&n.idx).context("无法核对原评论")?;
                    let seen = progress["seen"].as_array_mut().unwrap();
                    if seen.len() >= params["limit"].as_u64().unwrap_or_default() as usize {
                        return Err(anyhow!("已达到评论处理上限").into());
                    }
                    if !seen.contains(&notification["target"]) {
                        seen.push(notification["target"].clone());
                        if let Flow::Stop(outcome) =
                            self.process_reply(n, notification, &path).await?
                        {
                            return Ok(outcome);
                        }
                    }
                }
                "like" | "follow" if id == "xhs.warmup" && params[kind] == true => {
                    let note = current_note.as_ref().context("未定位到当前笔记")?;
                    if !lines.contains("直播") && self.skill.commits.contains_key(kind) {
                        self.vars
                            .insert("interaction".into(), json!(format!("{kind}|{note}")));
                        let commit = CommitStep {
                            kind: kind.into(),
                            target: "{interaction}".into(),
                            payload: Value::Null,
                            intent: kind.into(),
                            prepare: vec![],
                            assert: None,
                            confirmable: false,
                        };
                        if let Flow::Stop(outcome) =
                            self.commit(&commit, &path, Instant::now()).await?
                        {
                            return Ok(outcome);
                        }
                    }
                }
                "search"
                    if id == "xhs.warmup"
                        && params["topics"]
                            .as_array()
                            .is_some_and(|topics| topics.contains(&action["text"])) =>
                {
                    self.type_field(action["text"].as_str().context("缺少话题")?, true, &path)
                        .await?;
                }
                "input" if id == "xhs.publish" => {
                    let field = action["field"]
                        .as_str()
                        .filter(|s| matches!(*s, "title" | "body"))
                        .context("只能输入已确认文案")?;
                    self.type_field(
                        params["post"][field].as_str().context("文案缺失")?,
                        false,
                        &path,
                    )
                    .await?;
                }
                "publish" if id == "xhs.publish" => return self.publish_post(&path).await,
                _ => return Err(anyhow!("技能未授权该动作：{kind}").into()),
            }
            history.push(json!({"kind":kind,"node":action["node"],"reason":reason}));
            if history.len() > 12 {
                history.remove(0);
            }
            checkpoint["progress"] = progress.clone();
            self.log.checkpoint(&checkpoint)?;
        }
    }

    fn visible_progress(
        &mut self,
        tree: &UiTree,
        progress: &Value,
    ) -> (BTreeMap<usize, Value>, Value) {
        let mut cards = BTreeMap::new();
        if self.skill.id == "xhs.reply_comments" {
            self.comment_frame = self
                .obs
                .as_ref()
                .and_then(|o| o.screenshot.as_deref())
                .and_then(|png| image::load_from_memory(png).ok());
            for n in tree
                .nodes
                .iter()
                .filter(|n| n.text == "回复" && !n.clickable)
            {
                if let Some(c) = comments::notification(tree, n, self.comment_frame.as_ref()) {
                    cards.insert(n.idx, c);
                }
            }
        }
        let mut visible = progress.clone();
        if self.skill.id == "xhs.reply_comments" {
            visible.as_object_mut().unwrap().remove("seen");
            let seen = progress["seen"].as_array().unwrap();
            visible["handled"] = json!(
                cards
                    .iter()
                    .filter(|(_, c)| seen.contains(&c["target"]))
                    .map(|(idx, _)| idx)
                    .collect::<Vec<_>>()
            );
            visible["processed"] = json!(seen.len());
            if let Some(send) = self.opts.resume.as_ref().and_then(|cp| cp.get("send")) {
                visible["approvedNode"] = json!(
                    cards
                        .iter()
                        .find(|(_, c)| c["target"] == send["target"])
                        .map(|(idx, _)| idx)
                );
                visible["singleReply"] = json!(true);
            }
        }
        (cards, visible)
    }

    async fn decide(&mut self, request: Value, path: &str) -> Result<Value, StepError> {
        let started = Instant::now();
        let reply = self
            .agent
            .call("skill_step", request)
            .await
            .map_err(|error| {
                self.log.ai_failed(started.elapsed().as_millis() as u64);
                error
            })?;
        let ms = started.elapsed().as_millis() as u64;
        let cost = reply["costCny"].as_f64().unwrap_or_default();
        if let Some(model) = reply["model"].as_str() {
            let usage: Option<crate::agent::Usage> =
                serde_json::from_value(reply["usage"].clone()).ok();
            self.log.ledger("phone", model, usage.as_ref(), cost, ms)?;
        }
        let action = reply["action"].clone();
        let kind = action["kind"].as_str().context("模型未返回动作")?;
        let reason = clip(action["reason"].as_str().unwrap_or_default(), 240);
        let mut record = step_record(
            path,
            &self.skill.title,
            Method::Ai,
            json!({"kind":kind,"node":action["node"]}),
            StepResult::Ok,
            &reason,
            ms,
        );
        record.cost_cny = cost;
        self.record(record);
        Ok(action)
    }

    async fn type_field(&mut self, text: &str, search: bool, path: &str) -> Result<(), StepError> {
        self.step(&Step::Keyboard("adb".into()), path).await?;
        self.look().await?;
        let frame = self.obs.as_ref().unwrap();
        let editor = frame.tree.as_ref().is_some_and(|tree| {
            tree.nodes.iter().any(|n| n.text == "发笔记")
                && tree.nodes.iter().any(|n| {
                    n.focused
                        && n.enabled
                        && !n.password
                        && n.class.ends_with("EditText")
                        && n.package == self.skill.app
                })
        });
        if !frame.is_in_foreground(&self.skill.app)
            || (search && !crate::engine_host::xhs_search_input(frame))
            || (!search && !editor)
        {
            return Err(anyhow!("无法确认输入框").into());
        }
        self.act(&Action::Text { text: text.into() }).await?;
        self.step(&Step::Keyboard("restore".into()), path).await?;
        Ok(())
    }

    fn checked_publication(&self) -> Result<crate::publish::Content> {
        crate::publish::checked_post(
            self.log.store(),
            self.run_id(),
            self.log.account_id.as_deref().context("发布需要账号")?,
            self.opts.resume.as_ref(),
        )
    }

    async fn publish_post(&mut self, path: &str) -> Result<Outcome, StepError> {
        let post = self.checked_publication()?;
        let tree = self.look().await?;
        let visible = |text: &str| {
            tree.nodes
                .iter()
                .any(|n| !n.password && !n.bounds.is_empty() && label(n) == text)
        };
        if !visible("公开可见")
            || !visible(&post.title)
            || !visible(&post.body)
            || !visible("发笔记")
        {
            return Err(anyhow!("无法核对发布页的文案或可见范围").into());
        }
        let commit = CommitStep {
            kind: "publish".into(),
            target: "{post.id}".into(),
            payload: json!({"title":"{post.title}"}),
            intent: "发布已确认笔记".into(),
            prepare: vec![],
            confirmable: true,
            assert: Some(WaitStep {
                sel: Some(Selector {
                    label_regex: Some("^(发布成功|笔记已发布)".into()),
                    ..Default::default()
                }),
                timeout: Some(Duration::from_secs(30)),
                ..Default::default()
            }),
        };
        match self.commit(&commit, path, Instant::now()).await? {
            Flow::Stop(outcome) => Ok(outcome),
            _ => Err(anyhow!("未取得发布回执，请核对记录").into()),
        }
    }

    /// One host operation bound to a verified notification. The model never supplies
    /// a recipient, reply text, approval, or a send selector.
    async fn process_reply(
        &mut self,
        button: &Node,
        notification: Value,
        path: &str,
    ) -> Result<Flow, StepError> {
        self.item = Some(button.clone());
        self.vars.insert("notification".into(), notification);
        let write = Step::Llm(LlmStep {
            cap: "reply".into(),
            input: json!("{notification.comment}"),
            into: "r".into(),
            target: "{notification.target}".into(),
        });
        let flow = self.step(&write, path).await?;
        if !matches!(flow, Flow::Next) || self.vars["r"]["action"] == "skip" {
            return Ok(flow);
        }
        let commit = CommitStep {
            kind: "reply".into(),
            target: "{notification.target}".into(),
            intent: "回复已核对的评论".into(),
            confirmable: true,
            payload: json!({"text":"{r.text}","comment":"{notification.comment}","reason":"{r.reason}","sensitive":"{r.sensitive}","action":"{r.action}","ruleChecked":"{r.ruleChecked}"}),
            prepare: vec![
                Step::Keyboard("adb".into()),
                Step::TapItem(TapItemStep::default()),
                Step::Wait(WaitStep {
                    sel: Some(Selector {
                        class: Some("EditText".into()),
                        ..Default::default()
                    }),
                    intent: "回复输入框".into(),
                    ..Default::default()
                }),
                Step::Input(InputStep {
                    text: "{r.text}".into(),
                    sel: None,
                    intent: "核对回复原文".into(),
                    verify: true,
                }),
            ],
            assert: Some(WaitStep {
                any: Some(vec![
                    Selector::text("收到的评论和@"),
                    Selector {
                        text_contains: Some("{r.text|head:6}".into()),
                        ..Default::default()
                    },
                ]),
                ..Default::default()
            }),
        };
        let result = self.commit(&commit, path, Instant::now()).await?;
        if self.keyboard_switched && matches!(result, Flow::Next) {
            self.step(&Step::Keyboard("restore".into()), path).await?;
        }
        Ok(result)
    }
}
