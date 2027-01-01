use crate::gateway::{GateError, Gateway, Takeover};
use crate::phone::{BoxFut, Phone};
use anyhow::{Context, Result};
use base64::{Engine as _, engine::general_purpose::STANDARD};
use loop_device::device::{
    ActResult, Action, Device, Observation, ObserveMode, SearchRouteUnavailable,
    normalize_input_text, search_route,
};
use serde_json::{Value, json};
use std::{
    collections::{HashMap, HashSet},
    fs::{File, OpenOptions},
    io::Write,
    path::Path,
    time::Duration,
};
use tokio::sync::mpsc::UnboundedReceiver;

mod metrics;
mod stream;
mod target;
mod wait;
pub use metrics::RevalidationCost;
pub mod android;
#[cfg(test)]
mod first_use_test;

/// 读屏可以在重连后重试，已派发的动作则无论结果如何都不重发。
pub fn single_dispatch(device: Device) -> impl Phone {
    ShadowPhone {
        device,
        stream: stream::Sampler::default(),
        display: Default::default(),
    }
}

// 影子运行只恢复只读观察，动作遵循单次派发。
struct ShadowPhone {
    device: Device,
    stream: stream::Sampler,
    display: std::sync::Mutex<Option<MirrorDisplay>>,
}

struct MirrorDisplay {
    size: (u32, u32),
    observed_us: u64,
    requested_ms: u64,
    session: std::sync::Weak<loop_device::scrcpy::Session>,
}

impl Phone for ShadowPhone {
    fn app_environment<'a>(
        &'a self,
        package: &'a str,
    ) -> BoxFut<'a, Option<loop_device::device::AppEnvironment>> {
        Phone::app_environment(&self.device, package)
    }
    fn serial(&self) -> &str {
        &self.device.serial
    }

    fn observe(&self, mode: ObserveMode) -> BoxFut<'_, Observation> {
        Box::pin(async move {
            let session = self.device.mirror();
            if let Some(session) = &session
                && mode == ObserveMode::Tree
            {
                self.stream.watch(session);
            }
            let frame = match &session {
                Some(s) if mode == ObserveMode::Both => {
                    self.stream.observe(&self.device, s.clone()).await
                }
                _ => None,
            };
            let obs = match frame {
                Some(frame) => frame,
                None => Phone::observe(&self.device, mode).await,
            };
            *self.display.lock().unwrap() = session.and_then(|s| {
                let size = obs.tree.as_ref()?.display_size?;
                let observed_us = obs.tree.as_ref()?.observed_us?;
                usable_tree_frame(&obs).then(|| MirrorDisplay {
                    size,
                    observed_us,
                    requested_ms: obs.at,
                    session: std::sync::Arc::downgrade(&s),
                })
            });
            obs
        })
    }

    fn act<'a>(&'a self, action: &'a Action) -> BoxFut<'a, Result<ActResult>> {
        Box::pin(async move {
            self.stream.burst();
            let display = self.display.lock().unwrap().take();
            if let Some(previous) = display
                && let Some(session) = self.device.mirror()
                && previous
                    .session
                    .ptr_eq(&std::sync::Arc::downgrade(&session))
            {
                let start = std::time::Instant::now();
                let movement = self.stream.movement(&session, &previous, action);
                let mut first_change_ms = None;
                let sent = if let Some(movement) = movement {
                    let gesture = session.gesture(action, previous.size);
                    tokio::pin!(gesture);
                    tokio::select! {
                        written = &mut gesture => written?,
                        change = movement => {
                            first_change_ms = change;
                            gesture.await?
                        }
                    }
                } else {
                    session.gesture(action, previous.size).await?
                };
                if let Some(timing) = sent {
                    return Ok(ActResult {
                        ms: start.elapsed().as_millis() as u64,
                        via: Some("scrcpy"),
                        control: Some(timing),
                        first_change_ms,
                    });
                }
            }
            self.device.act(action).await
        })
    }
}

/// 同一次宿主观察的协议投影。不从控件树根节点猜屏幕尺寸。
pub fn observation_reply(obs: &Observation) -> Result<Value> {
    let (width, height) = screen_dims(obs).context("无法确认实际屏幕尺寸，请重新读屏")?;
    let (package, activity) = obs
        .foreground
        .as_deref()
        .unwrap_or_default()
        .split_once('/')
        .unwrap_or((obs.foreground_package().unwrap_or_default(), ""));
    let mut reply = json!({
        "at": obs.at.to_string(), "package": package, "activity": activity,
        "treeXml": obs.tree.as_ref().and_then(|tree| tree.raw_xml()), "treeError": obs.tree_error,
        "pngB64": obs.screenshot.as_deref().map(|png| STANDARD.encode(png)), "screenError": obs.screenshot_error,
        "screen": {"width": width, "height": height},
        "timings": {
            "screencapMs": obs.timings.screencap_ms.unwrap_or_default(),
            "dumpMs": obs.timings.dump_ms.unwrap_or_default(),
            "foregroundMs": obs.timings.foreground_ms.unwrap_or_default(),
            "totalMs": obs.timings.total_ms,
        },
    });
    if let Some(id) = obs.tree.as_ref().and_then(|tree| tree.window_id) {
        reply["windowId"] = json!(id);
    }
    if let Some(timing) = &obs.stream_timing {
        reply["stream"] = json!({"frameAtMs":timing.frame_at_ms,"skewMs":timing.skew_ms});
    }
    Ok(reply)
}

/// 影子评测限定起始应用，正式委托可以跨应用。
#[derive(Clone, Debug)]
pub struct ShadowPolicy {
    package: Option<String>,
    batch: bool,
}

impl ShadowPolicy {
    pub fn smoke(package: &str) -> Self {
        Self {
            package: Some(package.to_owned()),
            batch: false,
        }
    }
    pub fn batch(package: &str) -> Self {
        Self {
            package: Some(package.to_owned()),
            batch: true,
        }
    }

    fn delegated() -> Self {
        Self {
            package: None,
            batch: true,
        }
    }

    fn matches_app(&self, package: Option<&str>) -> bool {
        self.package
            .as_deref()
            .is_none_or(|target| Some(target) == package)
    }

    pub fn primitives(&self) -> &'static [&'static str] {
        if self.batch {
            &[
                "act.tap",
                "act.back",
                "act.home",
                "act.launch",
                "act.input",
                "act.clear_input",
                "act.swipe",
                "act.key",
                "device.waitUntil",
                "device.treeFrame",
                "device.prepareTap",
            ]
        } else {
            &["act.tap", "act.back"]
        }
    }
}

/// 单运行桥接：串行处理请求，重复 actionId 复用结果，不重放设备动作。
struct ShadowDevice<P: Phone> {
    gateway: Gateway<P>,
    run_id: String,
    last_frame: Option<Observation>,
    initial_frame: Option<(Observation, u64)>,
    tap_sample: Option<(Value, crate::gateway::TapSample)>,
    actions: HashMap<String, (Value, Value)>,
    accepted_run_ids: HashSet<String>,
    audit: File,
    halted: bool,
    policy: Option<ShadowPolicy>,
    search_app: Option<String>,
    revalidation_cost: Option<RevalidationCost>,
}

impl<P: Phone> ShadowDevice<P> {
    #[cfg(test)]
    fn new(phone: P, takeover: Takeover, run_id: String, audit_path: &Path) -> Result<Self> {
        Self::make(phone, takeover, run_id, audit_path, true)
    }

    /// `read_only`: 影子评测与探索不允许提交；正常任务由引擎判定按钮，不按重叠坐标二次审批。
    fn make(
        phone: P,
        takeover: Takeover,
        run_id: String,
        audit_path: &Path,
        read_only: bool,
    ) -> Result<Self> {
        let mut options = OpenOptions::new();
        options.write(true).create_new(true);
        #[cfg(unix)]
        {
            use std::os::unix::fs::OpenOptionsExt;
            options.mode(0o600);
        }
        let audit = options
            .open(audit_path)
            .context("无法新建宿主影子审计文件")?;
        // 动作前还要确保新建文件的目录项已写入磁盘。
        #[cfg(unix)]
        File::open(
            audit_path
                .parent()
                .filter(|p| !p.as_os_str().is_empty())
                .unwrap_or(Path::new(".")),
        )?
        .sync_all()?;
        let gateway = if read_only {
            Gateway::read_only(phone, takeover)
        } else {
            Gateway::new(phone, takeover, vec![], vec![])
        };
        let accepted_run_id = run_id.clone();
        Ok(Self {
            gateway,
            run_id,
            last_frame: None,
            initial_frame: None,
            tap_sample: None,
            actions: HashMap::new(),
            accepted_run_ids: HashSet::from([accepted_run_id]),
            audit,
            halted: false,
            policy: None,
            search_app: None,
            revalidation_cost: None,
        })
    }

    fn allow_run_id(&mut self, run_id: String) {
        self.accepted_run_ids.insert(run_id);
    }

    fn record(&mut self, sequence: usize, phase: &str, reason: Option<&str>) -> Result<()> {
        // 只记录宿主生成的序号和固定字段，不写入引擎提供的 ID 或动作内容。
        let mut line = serde_json::to_vec(&json!({
            "atMs": crate::runlog::now_ms(), "sequence": sequence, "phase": phase, "reason": reason,
        }))?;
        line.push(b'\n');
        self.audit.write_all(&line)?;
        self.audit.sync_all()?;
        Ok(())
    }

    async fn request(&mut self, method: &str, params: &Value) -> Result<Value> {
        anyhow::ensure!(
            params["deviceId"].as_str() == Some(self.gateway.serial()),
            "设备不属于当前影子运行"
        );
        let sample = self.tap_sample.take();
        match method {
            "device.prepareTap" => {
                anyhow::ensure!(
                    !self.halted && params["runId"] == self.run_id,
                    "候选点按不属于当前运行"
                );
                let raw = &params["action"];
                let eligible = raw["kind"] == "tap"
                    && raw.get("x").is_none()
                    && raw.get("y").is_none()
                    && (raw["target"]["text"].is_string() || raw["target"]["desc"].is_string())
                    && matches!(
                        shadow_action(raw, self.last_frame.as_ref(), self.policy.as_ref()),
                        Some(Action::Tap { .. })
                    );
                if eligible {
                    self.tap_sample = Some((raw.clone(), self.gateway.sample_tap().await?));
                }
                Ok(json!({"prepared":eligible}))
            }
            "device.waitUntil" => self.wait_until(params).await,
            "device.observe" => {
                self.last_frame = None;
                let mode: ObserveMode = serde_json::from_value(params["mode"].clone())?;
                let mut initial = self.initial_frame.take().filter(|(frame, generation)| {
                    mode == ObserveMode::Tree
                        && params.get("settleMs").is_none()
                        && usable_tree_frame(frame)
                        && self.gateway.takeover().generation() == *generation
                        && !self.gateway.takeover().is_held()
                        && (0..=500).contains(&(crate::runlog::now_ms() - frame.at as i64))
                });
                if let Some(settle) = params.get("settleMs") {
                    let ms = settle
                        .as_u64()
                        .filter(|ms| *ms <= 5_000)
                        .context("无效的 settleMs")?;
                    tokio::time::sleep(std::time::Duration::from_millis(ms)).await;
                }
                // 正式批次由预置停掉 App，引擎自己启动：启动后的过渡帧（空控件树、无截图）要等一等，
                // 在宿主侧有限重试，而不是让引擎在第 0 步就因读不到页面失败。冒烟则要求目标 App 已在前台。
                let batch = self.policy.as_ref().is_some_and(|p| p.batch);
                let attempts = if batch { 12 } else { 1 };
                let mut last = anyhow::anyhow!("观察失败");
                let mut ready = None;
                for attempt in 0..attempts {
                    if attempt > 0 {
                        tokio::time::sleep(std::time::Duration::from_millis(1_000)).await;
                    }
                    let mut frame = match initial.take() {
                        Some((frame, _)) => frame,
                        None => self.gateway.observe(mode).await?,
                    };
                    if mode == ObserveMode::Tree && !usable_tree_frame(&frame) {
                        frame = self.gateway.observe(ObserveMode::Both).await?;
                    }
                    if batch
                        && frame
                            .tree
                            .as_ref()
                            .and_then(|tree| tree.package())
                            .zip(frame.foreground_package())
                            .is_some_and(|(tree, focus)| {
                                tree != focus
                                    && (crate::teach::is_launcher(tree)
                                        || crate::teach::is_launcher(focus))
                            })
                    {
                        last = anyhow::anyhow!("桌面与应用正在切换，请重新读屏");
                        continue;
                    }
                    let usable = frame.tree.as_ref().is_some_and(|tree| {
                        !tree.nodes.is_empty() && tree.nodes.iter().all(|node| !node.password)
                    });
                    let in_app = self
                        .policy
                        .as_ref()
                        .is_none_or(|p| batch || p.matches_app(frame.foreground_package()));
                    match (self.policy.is_none() || (usable && in_app))
                        .then(|| observation_reply(&frame))
                    {
                        Some(Ok(reply)) => {
                            ready = Some((frame, reply));
                            break;
                        }
                        Some(Err(err)) => last = err,
                        None => last = anyhow::anyhow!("当前页面不适合影子评测"),
                    }
                }
                let Some((frame, reply)) = ready else {
                    eprintln!("影子观察被宿主拒绝（重试 {attempts} 次）：{last:#}");
                    return Err(last);
                };
                self.last_frame = Some(frame);
                Ok(reply)
            }
            "device.act" => {
                self.initial_frame = None;
                let run_id = params["runId"].as_str().unwrap_or_default();
                anyhow::ensure!(
                    self.accepted_run_ids.contains(run_id),
                    "动作不属于当前影子运行"
                );
                let id = params["actionId"]
                    .as_str()
                    .filter(|id| !id.is_empty())
                    .context("缺少 actionId")?;
                let raw = &params["action"];
                if let Some((prior, result)) = self.actions.get(id) {
                    anyhow::ensure!(prior == raw, "同一 actionId 不允许改变动作");
                    return Ok(result.clone());
                }
                anyhow::ensure!(!self.halted, "影子运行已因动作结果未知或审计失败停止");
                anyhow::ensure!(self.actions.len() < 1024, "影子运行达到动作记录上限");
                let sequence = self.actions.len() + 1;
                let frame = self.last_frame.take();
                // 在等待设备返回期间保持停止状态；即使 future 被取消，也不能继续派发。
                self.halted = true;
                self.record(sequence, "started", None)?;
                let checking = std::time::Instant::now();
                let generation = self.gateway.takeover().generation();
                if self.gateway.check_generation().is_err() {
                    return self.complete(
                        id,
                        raw,
                        sequence,
                        blocked("takeover"),
                        "blocked",
                        Some("takeover"),
                    );
                }
                // 清空输入框：宿主没有单独的清空原语，按 errand 的做法「移到末尾再逐字删除」。
                if raw["kind"] == "text" && raw["clear"] == true {
                    return self.clear_focused(id, raw, sequence, frame).await;
                }
                let action = if raw["kind"] == "navigate" {
                    search_action(raw, self.search_app.as_deref(), frame.as_ref())
                } else {
                    shadow_action(raw, frame.as_ref(), self.policy.as_ref())
                };
                // 点按依赖页面位置，派发前必须确认当前页与最后一次观察一致；
                // 输入只要求同一前台、聚焦输入框仍在（键盘弹出本身会改动控件树）。
                let mut search_enter = false;
                let action = match action {
                    Some(Action::Swipe { .. }) if raw.get("container").is_some() => {
                        let before = frame.as_ref().unwrap();
                        let current = self.gateway.observe(ObserveMode::Tree).await;
                        if !current.as_ref().is_ok_and(|now| {
                            same_window(before, now)
                                && scroll_container(raw, now)
                                    .is_some_and(|id| Some(id) == scroll_container(raw, before))
                        }) {
                            return self.complete(
                                id,
                                raw,
                                sequence,
                                json!({"ok":false,"error":"滚动区域已经变化，请重新观察"}),
                                "rejected",
                                Some("element_stale"),
                            );
                        }
                        action
                    }
                    Some(Action::Text { .. }) => match self.gateway.observe(ObserveMode::Tree).await
                    {
                        Ok(now) if frame.as_ref().is_some_and(|old| same_editor(old, &now)) => {
                            action
                        }
                        Err(GateError::TakenOver) => {
                            return self.complete(
                                id,
                                raw,
                                sequence,
                                blocked("takeover"),
                                "blocked",
                                Some("takeover"),
                            );
                        }
                        Err(GateError::HumanOnly(_)) => {
                            return self.complete(
                                id,
                                raw,
                                sequence,
                                blocked("human_only"),
                                "blocked",
                                Some("human_only"),
                            );
                        }
                        _ => return self.complete(
                            id,
                            raw,
                            sequence,
                            json!({"ok":false,"error":"输入框已不在前台或失去焦点，请重新观察"}),
                            "rejected",
                            Some("text_focus_lost"),
                        ),
                    },
                    Some(Action::Key { code: 66 })
                        if frame.as_ref().is_some_and(xhs_search_input) =>
                    {
                        let now = self.gateway.observe(ObserveMode::Tree).await;
                        if !now.as_ref().is_ok_and(|current| {
                            xhs_search_input(current)
                                && frame
                                    .as_ref()
                                    .is_some_and(|before| same_editor(before, current))
                        }) {
                            return self.complete(
                                id,
                                raw,
                                sequence,
                                json!({"ok":false,"error":"已离开搜索框，请重新观察"}),
                                "rejected",
                                Some("page_changed"),
                            );
                        }
                        search_enter = true;
                        action
                    }
                    other => other,
                };
                let takeover = self.gateway.takeover().clone();
                let prepared = match &action {
                    Some(tap @ (Action::Tap { .. } | Action::LongPress { .. })) => {
                        let before = frame.as_ref().unwrap();
                        let (x, y) = tap_target(raw).unwrap();
                        let sampled = sample
                            .filter(|(candidate, _)| candidate == raw)
                            .map(|(_, frame)| frame);
                        let pending = match self.gateway.prepare_tap(tap, sampled).await {
                            Ok(pending) => pending,
                            Err(GateError::TakenOver) => {
                                return self.complete(
                                    id,
                                    raw,
                                    sequence,
                                    blocked("takeover"),
                                    "blocked",
                                    Some("takeover"),
                                );
                            }
                            Err(GateError::HumanOnly(_)) => {
                                return self.complete(
                                    id,
                                    raw,
                                    sequence,
                                    blocked("human_only"),
                                    "blocked",
                                    Some("human_only"),
                                );
                            }
                            Err(_) => {
                                return self.complete(
                                    id,
                                    raw,
                                    sequence,
                                    json!({"ok":false,"error":"页面证据不可用，请重新观察"}),
                                    "rejected",
                                    Some("page_changed"),
                                );
                            }
                        };
                        let now = pending.frame();
                        if raw["searchSubmit"] == true && !same_editor(before, now) {
                            return self.complete(
                                id,
                                raw,
                                sequence,
                                json!({"ok":false,"error":"搜索框或关键词已变化，请重新观察"}),
                                "rejected",
                                Some("text_focus_lost"),
                            );
                        }
                        if before.foreground == now.foreground && !target::current(before, now, raw)
                        {
                            return self.complete(id, raw, sequence,
                                json!({"ok":false,"error":"目标控件已改变或无法唯一定位，请重新观察"}),
                                "rejected", Some("element_stale"));
                        }
                        if !same_target(before, now, x, y)
                            || !now.tree.as_ref().is_some_and(|live| {
                                live.display_size
                                    .is_none_or(|size| Some(size) == screen_dims(before))
                                    && any_tappable(live, now.foreground_package(), x, y)
                            })
                            || (raw["exploreSearch"] == true && !android::search_entry(now, raw))
                            || raw
                                .get("searchTab")
                                .is_some_and(|req| !android::category_action(now, req, raw))
                        {
                            return self.complete(
                                id,
                                raw,
                                sequence,
                                json!({"ok":false,"error":"页面证据已变化或不可用，请重新观察"}),
                                "rejected",
                                Some("page_changed"),
                            );
                        }
                        Some(pending)
                    }
                    _ => None,
                };
                if takeover.generation() != generation {
                    return self.complete(
                        id,
                        raw,
                        sequence,
                        blocked("takeover"),
                        "blocked",
                        Some("takeover"),
                    );
                }
                let preflight_ms = checking.elapsed().as_millis();
                let dispatch_at = crate::runlog::now_ms();
                let (result, phase, reason) = match &action {
                    Some(action) => match if let Some(tap) = prepared {
                        tap.dispatch().await
                    } else if search_enter {
                        self.gateway.search_enter().await
                    } else {
                        self.gateway.act(action).await
                    } {
                        Ok(result) => {
                            let mut reply = json!({"ok": true, "ms": result.ms,
                                "preflightMs": preflight_ms, "dispatchAtMs": dispatch_at});
                            if let Some(at) = result.first_change_ms {
                                reply["firstChangeMs"] = json!(at);
                            }
                            if let Some(timing) = result.control {
                                reply["control"] = json!(timing);
                            }
                            if let Some(via) = result.via {
                                reply["via"] = json!(via);
                            }
                            (reply, "succeeded", None)
                        }
                        Err(GateError::TakenOver) => {
                            (blocked("takeover"), "blocked", Some("takeover"))
                        }
                        Err(GateError::HumanOnly(_)) => {
                            (blocked("human_only"), "blocked", Some("human_only"))
                        }
                        Err(GateError::CommitDenied { kind, .. }) => (
                            json!({"ok":false,"blocked":{"reason":"commit_denied","word":kind}}),
                            "blocked",
                            Some("commit_denied"),
                        ),
                        Err(GateError::Device(error))
                            if error.to_string().contains("这部手机上没有安装") =>
                        {
                            (
                                json!({"ok":false, "error":"这部手机上没有安装目标应用"}),
                                "rejected",
                                Some("app_not_installed"),
                            )
                        }
                        Err(GateError::Device(error)) if error.is::<SearchRouteUnavailable>() => (
                            json!({"ok":false, "error":"当前版本未提供搜索路由，请从页面进入搜索"}),
                            "rejected",
                            Some("route_unavailable"),
                        ),
                        Err(GateError::Device(_)) if matches!(action, Action::Text { .. }) => (
                            json!({"ok":false,"error":"输入结果未确认，已停止重复输入，请核对手机上的文字","outcomeUnknown":true}),
                            "unknown",
                            Some("input_unconfirmed"),
                        ),
                        Err(GateError::Device(error)) => {
                            (unknown_action(&error), "unknown", Some("device_error"))
                        }
                    },
                    None => (
                        json!({"ok": false, "error": "影子模式不支持该动作或缺少同次页面证据"}),
                        "rejected",
                        Some(reject_reason(raw, frame.as_ref(), self.policy.as_ref())),
                    ),
                };
                self.complete(id, raw, sequence, result, phase, reason)
            }
            _ => anyhow::bail!("影子桥接不处理该请求"),
        }
    }

    fn complete(
        &mut self,
        id: &str,
        raw: &Value,
        sequence: usize,
        mut result: Value,
        phase: &str,
        reason: Option<&str>,
    ) -> Result<Value> {
        if phase == "blocked" {
            result["errorCode"] = json!(reason.unwrap_or("guard_blocked"));
            result["suggestion"] = json!(match reason {
                Some("takeover") => "用户已接管，等待交还手机",
                Some("human_only") => "请在手机上完成验证",
                _ => "请先核对提交内容和授权范围",
            });
        } else if phase == "unknown" && result.get("errorCode").is_none() {
            result["errorCode"] = json!(reason.unwrap_or("device_error"));
            result["suggestion"] = json!("请先核对手机上的实际结果，避免重复操作");
        } else if phase == "rejected" {
            let code = reason.unwrap_or("unsupported_kind");
            result["errorCode"] = json!(code);
            result["suggestion"] = json!(match code {
                "text_focus_lost" | "no_focused_field" => "请重新选中输入框",
                "app_not_installed" => "请在目标手机安装应用后重试",
                "unsupported_kind" | "clear_unsupported" => "请改用支持的操作",
                _ => "请重新读取当前页面并定位目标",
            });
        }
        self.record(sequence, phase, reason)?;
        self.actions
            .insert(id.to_owned(), (raw.clone(), result.clone()));
        self.halted = phase == "unknown";
        Ok(result)
    }

    /// 清空聚焦输入框：按 errand 的做法，光标移到末尾再逐字删除；长度取自同次读屏。
    async fn clear_focused(
        &mut self,
        id: &str,
        raw: &Value,
        sequence: usize,
        frame: Option<Observation>,
    ) -> Result<Value> {
        let Some(frame) = frame else {
            return self.complete(
                id,
                raw,
                sequence,
                json!({"ok":false,"error":"缺少同次页面证据"}),
                "rejected",
                Some("no_frame_evidence"),
            );
        };
        if !self
            .policy
            .as_ref()
            .is_some_and(|p| p.batch && p.matches_app(frame.foreground_package()))
            || raw["text"].as_str() != Some("")
        {
            return self.complete(
                id,
                raw,
                sequence,
                json!({"ok":false,"error":"当前任务不能清空该输入框"}),
                "rejected",
                Some("clear_unsupported"),
            );
        }
        let Some(field) = focused_editable(&frame) else {
            return self.complete(
                id,
                raw,
                sequence,
                json!({"ok":false,"error":"没有可清空的聚焦输入框"}),
                "rejected",
                Some("no_focused_field"),
            );
        };
        let count = field.text.chars().count();
        if count > CLEAR_MAX {
            return self.complete(
                id,
                raw,
                sequence,
                json!({"ok":false,"error":"输入框内容太长，未执行清空"}),
                "rejected",
                Some("field_too_long"),
            );
        }
        match self.gateway.observe(ObserveMode::Both).await {
            Ok(now) if same_editor(&frame, &now) => {}
            Err(GateError::TakenOver) => {
                return self.complete(
                    id,
                    raw,
                    sequence,
                    blocked("takeover"),
                    "blocked",
                    Some("takeover"),
                );
            }
            Err(GateError::HumanOnly(_)) => {
                return self.complete(
                    id,
                    raw,
                    sequence,
                    blocked("human_only"),
                    "blocked",
                    Some("human_only"),
                );
            }
            _ => {
                return self.complete(
                    id,
                    raw,
                    sequence,
                    json!({"ok":false,"error":"输入框已不在前台或失去焦点，请重新观察"}),
                    "rejected",
                    Some("text_focus_lost"),
                );
            }
        }
        if count == 0 {
            return self.complete(
                id,
                raw,
                sequence,
                json!({"ok":true,"ms":0}),
                "succeeded",
                None,
            );
        }
        let mut ms = 0;
        let mut pending = count;
        let keys =
            std::iter::once(Action::Key { code: KEY_MOVE_END }).chain(std::iter::from_fn(|| {
                if pending == 0 {
                    return None;
                }
                let n = if pending > 4 { pending.min(32) } else { 1 };
                pending -= n;
                Some(if n == 1 {
                    Action::Key { code: KEY_DEL }
                } else {
                    Action::DeleteCharacters { count: n }
                })
            }));
        for key in keys {
            match self.gateway.act(&key).await {
                Ok(result) => ms += result.ms,
                Err(GateError::TakenOver) => {
                    return self.complete(
                        id,
                        raw,
                        sequence,
                        blocked("takeover"),
                        "blocked",
                        Some("takeover"),
                    );
                }
                Err(GateError::HumanOnly(_)) => {
                    return self.complete(
                        id,
                        raw,
                        sequence,
                        blocked("human_only"),
                        "blocked",
                        Some("human_only"),
                    );
                }
                Err(GateError::CommitDenied { .. }) => {
                    return self.complete(
                        id,
                        raw,
                        sequence,
                        blocked("commit_denied"),
                        "blocked",
                        Some("commit_denied"),
                    );
                }
                Err(GateError::Device(error)) => {
                    return self.complete(
                        id,
                        raw,
                        sequence,
                        unknown_action(&error),
                        "unknown",
                        Some("device_error"),
                    );
                }
            }
        }
        let previously_written = self.actions.values().any(|(action, result)| {
            result["ok"] == true && action["kind"] == "text" && action["text"] == field.text
        });
        let cleared = self
            .gateway
            .observe(ObserveMode::Tree)
            .await
            .is_ok_and(|now| clear_confirmed(&frame, &now, previously_written));
        if !cleared {
            return self.complete(id, raw, sequence,
                json!({"ok":false,"error":"未能确认输入框已清空，已停止输入，请核对手机","outcomeUnknown":true}),
                "unknown", Some("clear_unconfirmed"));
        }
        let result = json!({"ok": true, "ms": ms, "notes": [format!("清空输入框：逐字删除 {count} 个字符")]});
        self.complete(id, raw, sequence, result, "succeeded", None)
    }
}

const KEY_MOVE_END: i32 = 123;
const KEY_DEL: i32 = 67;
const CLEAR_MAX: usize = 2048;

fn focused_editable(frame: &Observation) -> Option<&loop_device::uitree::Node> {
    let tree = frame.tree.as_ref()?;
    let package = frame.foreground_package()?;
    let mut fields = tree.nodes.iter().filter(|n| {
        n.focused
            && n.enabled
            && !n.password
            && n.package == package
            && n.class.contains("EditText")
    });
    let field = fields.next()?;
    fields.next().is_none().then_some(field)
}

pub(crate) fn xhs_search_input(frame: &Observation) -> bool {
    frame.foreground_package() == Some("com.xingin.xhs")
        && frame
            .foreground
            .as_deref()
            .is_some_and(|fg| fg.ends_with(".GlobalSearchActivity"))
        && focused_editable(frame).is_some()
}

fn same_window(before: &Observation, now: &Observation) -> bool {
    before.foreground.is_some()
        && before.foreground == now.foreground
        && before
            .tree
            .as_ref()
            .zip(now.tree.as_ref())
            .is_some_and(|(old, live)| {
                old.window_id == live.window_id && old.rotation == live.rotation
            })
}

fn same_editor(before: &Observation, now: &Observation) -> bool {
    same_window(before, now)
        && text_ready(now)
        && focused_editable(before)
            .zip(focused_editable(now))
            .is_some_and(|(a, b)| {
                a.id == b.id
                    && a.class == b.class
                    && a.text == b.text
                    && (!a.id.is_empty() || a.bounds == b.bounds)
            })
}

fn text_ready(frame: &Observation) -> bool {
    frame.foreground.is_some() && focused_editable(frame).is_some()
}

fn clear_confirmed(before: &Observation, now: &Observation, previously_written: bool) -> bool {
    let Some((old, field)) = focused_editable(before).zip(focused_editable(now)) else {
        return false;
    };
    if !same_window(before, now)
        || old.id != field.id
        || old.class != field.class
        || (old.id.is_empty() && old.bounds != field.bounds)
    {
        return false;
    }
    if field.text.is_empty() {
        return true;
    }
    // 小红书搜索框会显示轮换的推荐词。不能把残留前缀、清除按钮还在的
    // 搜索词，或本轮写入却没删掉的文字当作占位提示。
    xhs_search_input(now)
        && !field.text.contains("://")
        && (if old.text == field.text {
            !previously_written
        } else {
            !old.text.starts_with(&field.text)
        })
        && !now.tree.as_ref().is_some_and(|tree| {
            tree.nodes.iter().any(|n| {
                n.package == field.package && (n.desc == "全部删除" || n.text == "全部删除")
            })
        })
}

/// 点击前核对：前台一致，且点击点下的节点（文字、描述、类名、边界）与上次观察一致。
/// 整棵树逐字节比较会把键盘联想区、光标闪烁这类无关变化当成翻页，误伤正常提交。
fn same_target(before: &Observation, now: &Observation, x: i32, y: i32) -> bool {
    if !same_window(before, now) {
        return false;
    }
    let area = |n: &loop_device::uitree::Node| {
        let b = n.bounds;
        ((b.right - b.left).max(0) as i64) * ((b.bottom - b.top).max(0) as i64)
    };
    let screen = |frame: &Observation| {
        frame
            .tree
            .as_ref()
            .map(|t| t.nodes.iter().map(area).max().unwrap_or(0))
            .unwrap_or(0)
    };
    // 只看该点下的小控件（面积不到屏幕的 1/4）：那才是「点到什么」的决定者。
    // 全屏/半屏容器在持续刷新的页面上会被整体重建（抖音顶部栏、视频层），把容器算进签名，
    // 前台没变、位置没变，点击也会被判成 page_changed（真机：连点 9 次搜索图标全被拒）。
    let signature = |frame: &Observation, screen: i64| -> Option<Vec<(String, [i32; 4])>> {
        let tree = frame.tree.as_ref()?;
        let mut nodes: Vec<_> = tree
            .nodes
            .iter()
            .filter(|n| {
                let b = n.bounds;
                !b.is_empty()
                    && x >= b.left
                    && x < b.right
                    && y >= b.top
                    && y < b.bottom
                    && area(n) * 4 < screen.max(1)
            })
            .map(|n| {
                (
                    n.class.clone(),
                    [n.bounds.left, n.bounds.top, n.bounds.right, n.bounds.bottom],
                )
            })
            .collect();
        nodes.sort();
        Some(nodes)
    };
    match (
        signature(before, screen(before)),
        signature(now, screen(now)),
    ) {
        // 两边都只命中容器（没有小控件）：前台一致就够了，容器本来就不承载点击语义。
        (Some(a), Some(b)) => {
            if a == b {
                return true;
            }
            // 列表网格重排/刷新会让小控件的边界整体变化；同一位置还是同一个标题，就仍算同一目标。
            // 真机：搜索结果刷新后点开一条笔记被误判 page_changed，模型只能继续滑列表。
            let label_at = |frame: &Observation| -> Option<String> {
                let tree = frame.tree.as_ref()?;
                let mut hits: Vec<&loop_device::uitree::Node> = tree
                    .nodes
                    .iter()
                    .filter(|n| {
                        let b = n.bounds;
                        !b.is_empty()
                            && x >= b.left
                            && x < b.right
                            && y >= b.top
                            && y < b.bottom
                            && !(n.text.trim().is_empty() && n.desc.trim().is_empty())
                    })
                    .collect();
                hits.sort_by_key(|n| area(n));
                let n = hits.first()?;
                Some(
                    if n.text.trim().is_empty() {
                        n.desc.trim()
                    } else {
                        n.text.trim()
                    }
                    .to_owned(),
                )
            };
            matches!((label_at(before), label_at(now)), (Some(x), Some(y)) if x.chars().count() >= 2 && x == y)
        }
        _ => false,
    }
}

fn unknown_action(error: &anyhow::Error) -> Value {
    let detail = format!("{error:#}").to_ascii_lowercase();
    let code = if detail.contains("unauthorized") {
        "device_unauthorized"
    } else if loop_device::adb::is_lost(&detail) {
        "device_offline"
    } else if detail.contains("dump timed out") || detail.contains("reader timed out") {
        "tree_timeout"
    } else if detail.contains("input method") || detail.contains("输入法") {
        "input_unavailable"
    } else if detail.contains("has crashed") || detail.contains("process crashed") {
        "app_crashed"
    } else {
        "device_error"
    };
    json!({"ok": false, "error": "设备动作结果未知，宿主停止本轮", "outcomeUnknown": true,
        "errorCode": code, "suggestion": "请先核对手机上的实际结果，避免重复操作"})
}

fn blocked(reason: &str) -> Value {
    json!({"ok": false, "blocked": {"reason": reason}})
}

/// 一步动作的一句话摘要，给任务卡片的步骤列表用；不写入原始页面内容。
pub fn action_summary(payload: &Value) -> Option<String> {
    let primitive = payload["primitive"].as_str()?;
    let target = payload["target"].as_object();
    let label = |key: &str| {
        target
            .and_then(|t| t.get(key))
            .and_then(Value::as_str)
            .filter(|s| !s.trim().is_empty())
            .map(|s| s.chars().take(24).collect::<String>())
    };
    let args = &payload["args"];
    match primitive {
        "act.deeplink" if args["destination"].is_string() => Some("直达搜索页".into()),
        "act.tap" if args["longPress"] == true => Some("长按控件".into()),
        "act.tap" => Some(
            match label("text")
                .or_else(|| label("content_desc"))
                .or_else(|| label("label"))
            {
                Some(text) => format!("点「{text}」"),
                None => "点击".into(),
            },
        ),
        "act.input" => Some(
            args["text"]
                .as_str()
                .map(|t| format!("输入 {} 个字", t.chars().count()))
                .unwrap_or_else(|| "输入".into()),
        ),
        "act.clear_input" => Some("清空输入框".into()),
        "act.deeplink" => Some("请求小红书打开目标笔记".into()),
        "act.swipe" => Some("滑动".into()),
        "act.back" => Some("返回".into()),
        "act.home" => Some("回桌面".into()),
        "act.launch" => Some(
            args["package"]
                .as_str()
                .map(|p| format!("打开 {p}"))
                .unwrap_or_else(|| "打开应用".into()),
        ),
        "act.wait" => None,
        other => Some(other.to_owned()),
    }
}

/// 引擎交回的完成声明（每条一行）；没有时空串。
pub fn claims(result: &Value) -> String {
    result["acceptedClaims"]
        .as_array()
        .map(|claims| {
            claims
                .iter()
                .filter_map(Value::as_str)
                .collect::<Vec<_>>()
                .join("\n")
        })
        .unwrap_or_default()
}

/// 引擎交回的动作摘要，直接给任务卡片的步骤列表。
pub fn action_steps(result: &Value) -> Vec<String> {
    result["actionSteps"]
        .as_array()
        .map(|steps| {
            steps
                .iter()
                .filter_map(|v| v.as_str().map(str::to_owned))
                .collect()
        })
        .unwrap_or_default()
}

/// run.finished 的 outcome → errand 状态。
pub fn engine_status(outcome: Option<&str>) -> &'static str {
    match outcome {
        Some("success") => "done",
        Some("aborted") => "stopped",
        _ => "failed",
    }
}

/// 引擎发来的设备请求被宿主拒绝时用的 JSON-RPC 错误码。
/// 与 engine/src/shared/rpc.ts 的 `RPC_ERRORS.refused` 保持一致；不能复用 -32000，那是引擎侧的超时码。
pub const RPC_REFUSED: i64 = -32010;

/// 把拒绝的原因分成固定类别，并给一句用户能懂的话。原始错误链只写日志 / 放进 data.detail，
/// 不进给引擎和用户的文字（里面常有「宿主」「影子」这类内部叫法）。
pub fn refusal_reason(e: &anyhow::Error) -> (&'static str, String) {
    if let Some(gate) = e.downcast_ref::<GateError>() {
        return match gate {
            GateError::TakenOver => ("takeover", "你正在操作手机，这一步先没有做".into()),
            GateError::HumanOnly(hit) => (
                "human_only",
                format!("屏幕上出现「{}」，这需要你本人处理", hit.word),
            ),
            GateError::CommitDenied { .. } => {
                ("commit_denied", "这一步要在手机上确认后才能继续".into())
            }
            GateError::Device(_) => ("device", "手机没有响应或读不到屏幕，这一步没能继续".into()),
        };
    }
    let text = format!("{e:#}");
    if text.contains("当前页面不适合影子评测") {
        (
            "screen_unusable",
            "手机当前的画面没法继续操作（可能停在系统页面或还在加载）".into(),
        )
    } else if text.contains("影子观察") || text.contains("PNG") || text.contains("屏幕尺寸")
    {
        ("screen_unreadable", "手机画面没有读出来（截图失败）".into())
    } else {
        ("refused", "Loop 的安全校验拦下了这一步".into())
    }
}

/// 影子拒绝是「策略不接受」还是「缺同帧证据」要分开：审计里只写固定枚举，不写引擎内容。
fn reject_reason(
    raw: &Value,
    frame: Option<&Observation>,
    policy: Option<&ShadowPolicy>,
) -> &'static str {
    let Some(kind) = raw["kind"].as_str() else {
        return "malformed_action";
    };
    let batch = policy.is_some_and(|p| p.batch);
    if raw["clear"] == true {
        return if batch {
            "no_focused_field"
        } else {
            "clear_unsupported"
        };
    }
    let supported = matches!(kind, "back" | "tap" | "longPress")
        || (batch && matches!(kind, "home" | "launch" | "swipe" | "text" | "key"));
    if !supported {
        return "unsupported_kind";
    }
    let Some(frame) = frame else {
        return "no_frame_evidence";
    };
    if frame.tree.is_none() {
        return "no_tree_evidence";
    }
    if screen_dims(frame).is_none() {
        return "no_screen_evidence";
    }
    if matches!(kind, "tap" | "longPress")
        && batch
        && policy.is_some_and(|p| !p.matches_app(frame.foreground_package()))
    {
        // 系统权限框 / 无响应框会盖在目标 app 上面：前台包变成权限控制器，不是「跑到了别的 app」。
        // 引擎的弹窗规则可以点它上面的按钮，宿主认同一个按钮就放行；其余越界点击照旧拒绝。
        if !tap_on_system_dialog(frame, raw) {
            return "outside_target_app";
        }
    }
    if kind == "launch" && policy.is_some_and(|p| !p.matches_app(raw["package"].as_str())) {
        return "launch_other_app";
    }
    if matches!(kind, "tap" | "longPress") {
        let (Some((x, y)), Some((width, height))) = (tap_target(raw), screen_dims(frame)) else {
            return "malformed_action";
        };
        if x < 0 || y < 0 || x as u32 >= width || y as u32 >= height {
            return "tap_out_of_screen";
        }
        if !frame
            .tree
            .as_ref()
            .is_some_and(|tree| any_tappable(tree, frame.foreground_package(), x, y))
        {
            return "no_tappable_node";
        }
    }
    "policy_rejected"
}

/// 这一下点的是不是系统弹窗上的按钮（前台是系统包，且坐标落在要点的按钮上）。
fn tap_on_system_dialog(frame: &Observation, raw: &Value) -> bool {
    let Some(fg) = frame.foreground_package() else {
        return false;
    };
    if !crate::popups::is_system_package(fg) {
        return false;
    }
    let (Some((x, y)), Some(tree)) = (tap_target(raw), frame.tree.as_ref()) else {
        return false;
    };
    crate::popups::find(tree, Some(fg), &[], &[], false)
        .is_some_and(|hit| (hit.x - x).abs() <= 40 && (hit.y - y).abs() <= 40)
}

fn scroll_container<'a>(raw: &Value, frame: &'a Observation) -> Option<&'a str> {
    let tree = frame.tree.as_ref()?;
    let [left, top, right, bottom] =
        serde_json::from_value::<[i32; 4]>(raw["container"].clone()).ok()?;
    let panel = crate::popups::comment_panel(tree).map(|(list, _)| list.idx);
    if panel.is_some()
        && crate::popups::find(tree, frame.foreground_package(), &[], &[], true).is_some()
    {
        return None;
    }
    let mut hits = tree.nodes.iter().filter(|n| {
        let b = n.bounds;
        (n.scrollable || panel == Some(n.idx))
            && n.enabled
            && !n.password
            && frame.is_in_foreground(&n.package)
            && [b.left, b.top, b.right, b.bottom] == [left, top, right, bottom]
    });
    let node = hits.next()?;
    if hits.next().is_some() {
        return None;
    }
    let coord = |key: &str| i32::try_from(raw[key].as_i64()?).ok();
    let (x1, y1, x2, y2) = (coord("x1")?, coord("y1")?, coord("x2")?, coord("y2")?);
    if ![x1, x2].iter().all(|x| (left..right).contains(x))
        || ![y1, y2].iter().all(|y| (top..bottom).contains(y))
    {
        return None;
    }
    // 读屏和派发之间若展开了新的半屏列表，终止原列表上的手势。
    for other in tree
        .interesting()
        .filter(|n| (n.scrollable || panel == Some(n.idx)) && n.enabled && n.idx != node.idx)
    {
        let b = other.bounds;
        if b.left <= left && b.top <= top && b.right >= right && b.bottom >= bottom {
            continue;
        }
        if x1.max(x2) >= b.left
            && x1.min(x2) < b.right
            && y1.max(y2) >= b.top
            && y1.min(y2) < b.bottom
        {
            return None;
        }
    }
    Some(&node.id)
}

fn usable_tree_frame(frame: &Observation) -> bool {
    frame.tree_error.is_none()
        && frame.tree.as_ref().is_some_and(|tree| {
            tree.display_size.is_some()
                && tree.package().is_some()
                && tree.package() == frame.foreground_package()
                && !tree.nodes.iter().any(|n| n.password)
        })
}

fn screen_dims(frame: &Observation) -> Option<(u32, u32)> {
    let Some(png) = frame.screenshot.as_deref() else {
        if frame.screenshot_error.is_some() || !usable_tree_frame(frame) {
            return None;
        }
        return frame.tree.as_ref()?.display_size;
    };
    if png.get(..16)? != b"\x89PNG\r\n\x1a\n\0\0\0\x0dIHDR" {
        return None;
    }
    let size = (
        u32::from_be_bytes(png.get(16..20)?.try_into().ok()?),
        u32::from_be_bytes(png.get(20..24)?.try_into().ok()?),
    );
    if frame.stream_timing.is_some() {
        return frame.tree.as_ref()?.display_size;
    }
    if frame
        .tree
        .as_ref()
        .and_then(|t| t.display_size)
        .is_some_and(|live| live != size)
    {
        return None;
    }
    (size.0 > 0 && size.1 > 0).then_some(size)
}

/// 点按落点：优先用规划给的坐标，否则取目标控件边界中心。
fn tap_target(raw: &Value) -> Option<(i32, i32)> {
    let integer = |v: &Value| i32::try_from(v.as_i64()?).ok();
    if raw.get("x").is_some() || raw.get("y").is_some() {
        return Some((integer(&raw["x"])?, integer(&raw["y"])?));
    }
    let bounds = raw["target"]["bounds"].as_array()?;
    let [l, t, r, b] = bounds.as_slice() else {
        return None;
    };
    let (l, t, r, b) = (integer(l)?, integer(t)?, integer(r)?, integer(b)?);
    if l < 0 || t < 0 || l >= r || t >= b {
        return None;
    }
    Some((l + (r - l) / 2, t + (b - t) / 2))
}

/// 该点下是否有可接受的点击对象：同包、可用、非密码，且可点/有文字描述/是输入框。
fn any_tappable(
    tree: &loop_device::uitree::UiTree,
    foreground: Option<&str>,
    x: i32,
    y: i32,
) -> bool {
    let foreground = foreground.unwrap_or_default();
    tree.nodes.iter().any(|n| {
        let b = n.bounds;
        !b.is_empty()
            && x >= b.left
            && x < b.right
            && y >= b.top
            && y < b.bottom
            && n.enabled
            && !n.password
            && n.package == foreground
            && (n.clickable || n.long_clickable || n.has_label() || n.class.contains("EditText"))
    })
}

// 有同帧证据才放行；批次额外放行目标 App 内的输入、滑动与返回，不透传提交、任意键或跨 App 启动。
fn search_action(raw: &Value, target: Option<&str>, frame: Option<&Observation>) -> Option<Action> {
    let package = target?;
    if raw["package"] != package || !frame?.is_in_foreground(package) || raw.get("uri").is_some() {
        return None;
    }
    let keyword = match raw["destination"].as_str()? {
        "search" if raw.get("keyword").is_none() => None,
        "search_results" => Some(raw["keyword"].as_str()?),
        _ => return None,
    };
    search_route(package, keyword)?;
    Some(Action::OpenSearch {
        package: package.to_owned(),
        keyword: keyword.map(str::to_owned),
    })
}

fn shadow_action(
    raw: &Value,
    frame: Option<&Observation>,
    policy: Option<&ShadowPolicy>,
) -> Option<Action> {
    let batch = policy.is_some_and(|p| p.batch);
    match raw["kind"].as_str()? {
        "back" => Some(Action::Back),
        "home" if batch => Some(Action::Home),
        "launch" if batch => {
            let package = raw["package"].as_str()?;
            if !policy?.matches_app(Some(package)) {
                return None;
            }
            Some(Action::Launch {
                package: package.to_owned(),
            })
        }
        "swipe" if batch => {
            let frame = frame?;
            if raw.get("container").is_some() && scroll_container(raw, frame).is_none() {
                return None;
            }
            if !policy?.matches_app(frame.foreground_package()) {
                return None;
            }
            let (width, height) = screen_dims(frame)?;
            let integer = |v: &Value| i32::try_from(v.as_i64()?).ok();
            let (x1, y1, x2, y2) = (
                integer(&raw["x1"])?,
                integer(&raw["y1"])?,
                integer(&raw["x2"])?,
                integer(&raw["y2"])?,
            );
            if x1 < 0
                || y1 < 0
                || x2 < 0
                || y2 < 0
                || x1 as u32 >= width
                || x2 as u32 >= width
                || y1 as u32 >= height
                || y2 as u32 >= height
                || (x1 == x2 && y1 == y2)
            {
                return None;
            }
            let ms = raw.get("durationMs").and_then(Value::as_u64).unwrap_or(300);
            if ms == 0 || ms > 1_000 {
                return None;
            }
            Some(Action::Swipe {
                x1,
                y1,
                x2,
                y2,
                ms: Some(ms as u32),
            })
        }
        "text" if batch => {
            let frame = frame?;
            if !policy?.matches_app(frame.foreground_package()) {
                return None;
            }
            let focused = focused_editable(frame)?;
            let text = raw["text"].as_str()?;
            // 清空由 clear_focused 单独处理，不能派发空文本。
            if xhs_search_input(frame)
                && (text == normalize_input_text(&focused.text)
                    || text.to_ascii_lowercase().contains("xiaohongshu.com/")
                    || text.to_ascii_lowercase().contains("xhslink.com/"))
            {
                return None;
            }
            if raw["clear"] == true || text.is_empty() {
                return None;
            }
            if policy?.package.is_some()
                && (text.trim().is_empty()
                    || text.chars().count() > 200
                    || text.contains(['\n', '\r']))
            {
                return None;
            }
            Some(Action::Text {
                text: text.to_owned(),
            })
        }
        // 只放行回车与返回；派发前另行核对搜索页，其他回车仍走提交底线。
        "key" if batch => match raw["key"].as_str()? {
            "ENTER" => Some(Action::Key { code: 66 }),
            "BACK" => Some(Action::Key { code: 4 }),
            _ => None,
        },
        "tap" | "longPress" => {
            let frame = frame?;
            let (width, height) = screen_dims(frame)?;
            let tree = frame.tree.as_ref()?;
            let (x, y) = tap_target(raw)?;
            if x < 0 || y < 0 || x as u32 >= width || y as u32 >= height {
                return None;
            }
            let fg = frame.foreground_package();
            // 系统权限框 / 无响应框会盖在目标 app 上面（前台包变成权限控制器）。这类框只放行它自己的按钮，
            // 其余越界点按照旧拒绝；引擎侧的弹窗规则和这里认的是同一套判定。
            let on_dialog = fg.is_some_and(crate::popups::is_system_package)
                && crate::popups::find(tree, fg, &[], &[], false)
                    .is_some_and(|hit| (hit.x - x).abs() <= 40 && (hit.y - y).abs() <= 40);
            // 批次只在本 App 前台时点按；桌面或其他 App 上的点按一律不放行。
            if policy.is_some_and(|p| p.batch && !p.matches_app(fg)) && !on_dialog {
                return None;
            }
            // 真机：抖音搜索页的「搜索」是 clickable=false 的文字节点，而该点最外层命中的是无标签容器。
            // 所以检查该点下的全部节点，任一可用、同包、非密码且可点/有文字/是输入框就放行；全不满足按盲点拒绝。
            if !any_tappable(tree, fg, x, y) {
                return None;
            }
            let node = crate::selector::node_at(tree, x, y)?;
            // 冒烟只允许打开「我」页；批次按标签和白名单之外的可点控件都不放行。系统弹窗按钮不在此列。
            if !on_dialog
                && policy.is_some_and(|p| !p.batch)
                && !matches!(node.text.as_str(), "我" | "我的")
                && !matches!(node.desc.as_str(), "我" | "我的")
            {
                return None;
            }
            if raw["kind"] == "longPress" {
                if !batch || on_dialog || policy?.package.is_some() || !node.long_clickable {
                    return None;
                }
                return Some(Action::LongPress {
                    x,
                    y,
                    ms: Some(650),
                });
            }
            Some(Action::Tap { x, y })
        }
        _ => None,
    }
}

/// 任务入口：宿主把一句话交给独立引擎，引擎通过 run.start 自己跑 observe → 决策 → 执行。
#[allow(clippy::too_many_arguments)]
pub async fn run_task<P: Phone>(
    phone: P,
    takeover: Takeover,
    engine_root: &Path,
    output: &Path,
    routes: Value,
    goal: &str,
    package: &str,
    max_steps: u32,
    account: &str,
    policy: ShadowPolicy,
    timeout: std::time::Duration,
    reset_app: bool,
) -> Result<Value> {
    run_engine(
        phone,
        takeover,
        engine_root,
        output,
        routes,
        goal,
        package,
        max_steps,
        account,
        policy,
        timeout,
        reset_app,
        RunOrigin::Shadow,
        None,
        true,
    )
    .await
}

struct Desktop<'a> {
    data_dir: &'a Path,
    events: &'a (dyn Fn(&Value) -> Result<()> + Sync),
    control: UnboundedReceiver<String>,
}

/// 一次宿主发起运行的类别：决定 run.start 的 origin、数据目录与运行 id 前缀。
#[derive(Clone, Copy, Debug)]
pub enum RunOrigin<'a> {
    /// 影子评测与探索：origin=shadow，数据目录在 output/engine 下。
    Shadow,
    /// 桌面交互任务：origin=chat，数据目录取 Desktop::data_dir。
    Chat {
        brief: Option<&'a str>,
        errand_id: Option<&'a str>,
    },
    /// 空闲复验：origin=revalidation，数据目录是分区目录，带要复验的 playbookId。
    Revalidation {
        data_dir: &'a Path,
        playbook_id: &'a str,
        trial_skill_id: Option<&'a str>,
        manual_version: Option<&'a str>,
        cost: Option<&'a RevalidationCost>,
        max_cost: Option<f64>,
    },
}

/// 桌面交互任务。真机请传入 `single_dispatch(device)`；调用端丢弃 future 即停止子进程。
/// output 是本次运行的独立审计目录，data_dir 是已按设备和 App 分区的持久目录。
#[allow(clippy::too_many_arguments)]
pub async fn run_phone_task<P: Phone>(
    phone: P,
    takeover: Takeover,
    engine_root: &Path,
    output: &Path,
    routes: Value,
    goal: &str,
    package: &str,
    max_steps: u32,
    account: &str,
    data_dir: &Path,
    events: &(dyn Fn(&Value) -> Result<()> + Sync),
    control: UnboundedReceiver<String>,
    brief: Option<&str>,
    errand_id: Option<&str>,
    timeout: Duration,
    read_only: bool,
) -> Result<Value> {
    let desktop = Desktop {
        data_dir,
        events,
        control,
    };
    let mut summary = run_engine(
        phone,
        takeover,
        engine_root,
        output,
        routes,
        goal,
        package,
        max_steps,
        account,
        if read_only {
            ShadowPolicy::batch(package)
        } else {
            ShadowPolicy::delegated()
        },
        timeout,
        false,
        RunOrigin::Chat { brief, errand_id },
        Some(desktop),
        read_only,
    )
    .await?;
    // The host sends maxSteps only when a task has an explicit action-count budget.
    // Timeout is enforced separately.
    if max_steps != crate::phone_task::UNLIMITED_STEPS
        && (summary["result"] == "budget_exceeded"
            || (summary["outcome"] == "partial"
                && summary["steps"].as_u64() == Some(u64::from(max_steps))))
    {
        summary["phoneStepLimit"] = json!(max_steps);
    }
    Ok(summary)
}

/// 空闲复验：以只读路径重放一条流程，结果由引擎按复用回写记入该分区的知识库。
/// 入口停提交点前：引擎侧 `trigger=revalidation` 把守卫切到提交点拦截，宿主网关同样只读。
#[allow(clippy::too_many_arguments)]
pub async fn run_revalidation_task<P: Phone>(
    phone: P,
    takeover: Takeover,
    engine_root: &Path,
    output: &Path,
    routes: Value,
    task_text: &str,
    app: &str,
    playbook_id: &str,
    trial_skill_id: Option<&str>,
    max_steps: u32,
    scope: &str,
    data_dir: &Path,
    timeout: Duration,
) -> Result<Value> {
    run_budgeted_revalidation(
        phone,
        takeover,
        engine_root,
        output,
        routes,
        task_text,
        app,
        playbook_id,
        trial_skill_id,
        max_steps,
        scope,
        data_dir,
        timeout,
        None,
    )
    .await
}

#[allow(clippy::too_many_arguments)]
pub async fn run_budgeted_revalidation<P: Phone>(
    phone: P,
    takeover: Takeover,
    engine_root: &Path,
    output: &Path,
    routes: Value,
    task_text: &str,
    app: &str,
    playbook_id: &str,
    trial_skill_id: Option<&str>,
    max_steps: u32,
    scope: &str,
    data_dir: &Path,
    timeout: Duration,
    max_cost: Option<f64>,
) -> Result<Value> {
    run_metered_revalidation(
        phone,
        takeover,
        engine_root,
        output,
        routes,
        task_text,
        app,
        playbook_id,
        trial_skill_id,
        max_steps,
        scope,
        data_dir,
        timeout,
        max_cost,
        &RevalidationCost::default(),
    )
    .await
}

#[allow(clippy::too_many_arguments)]
pub async fn run_metered_revalidation<P: Phone>(
    phone: P,
    takeover: Takeover,
    engine_root: &Path,
    output: &Path,
    routes: Value,
    task_text: &str,
    app: &str,
    playbook_id: &str,
    trial_skill_id: Option<&str>,
    max_steps: u32,
    scope: &str,
    data_dir: &Path,
    timeout: Duration,
    max_cost: Option<f64>,
    cost: &RevalidationCost,
) -> Result<Value> {
    anyhow::ensure!(
        max_cost.is_none_or(|v| v.is_finite() && v > 0.),
        "本次复验费用预算无效"
    );
    run_engine(
        phone,
        takeover,
        engine_root,
        output,
        routes,
        task_text,
        app,
        max_steps,
        scope,
        ShadowPolicy::batch(app),
        timeout,
        false,
        RunOrigin::Revalidation {
            data_dir,
            playbook_id,
            trial_skill_id,
            manual_version: None,
            cost: Some(cost),
            max_cost,
        },
        None,
        true,
    )
    .await
}

/// 前台串是 `pkg/activity`：比包名时只看斜杠前那段。
fn package_of(foreground: &str) -> &str {
    foreground.split('/').next().unwrap_or(foreground)
}

/// 目标 App 在不在前台。`Unknown` 表示这份观察没读到前台，不能据此下结论。
#[derive(Debug, PartialEq, Eq)]
enum AtTarget {
    Yes,
    No,
    Unknown,
}

/// 已经停在目标 App 里就不启动。系统权限框盖在 App 上也算「在」——与下面等待循环
/// 把系统包当成「已经到了」的判定一致，弹窗交给引擎的规则去关。
fn at_target(foreground: Option<&str>, package: &str) -> AtTarget {
    match foreground {
        None => AtTarget::Unknown,
        Some(p) if p == package => AtTarget::Yes,
        Some(p) if crate::popups::is_system_package(p) => AtTarget::Yes,
        Some(_) => AtTarget::No,
    }
}

#[allow(clippy::too_many_arguments)]
async fn run_engine<P: Phone>(
    phone: P,
    takeover: Takeover,
    engine_root: &Path,
    output: &Path,
    routes: Value,
    goal: &str,
    package: &str,
    max_steps: u32,
    account: &str,
    policy: ShadowPolicy,
    timeout: Duration,
    reset_app: bool,
    origin: RunOrigin<'_>,
    desktop: Option<Desktop<'_>>,
    read_only: bool,
) -> Result<Value> {
    use tokio::io::BufReader;

    let (origin_name, data_dir) = match &origin {
        RunOrigin::Revalidation { data_dir, .. } => ("revalidation", (*data_dir).to_path_buf()),
        RunOrigin::Chat { .. } => (
            "chat",
            desktop
                .as_ref()
                .map(|chat| chat.data_dir.to_owned())
                .unwrap_or_else(|| output.join("engine")),
        ),
        RunOrigin::Shadow => ("shadow", output.join("engine")),
    };
    let run_id = match &origin {
        RunOrigin::Chat { .. } => format!(
            "chat-{}-{:016x}",
            crate::runlog::now_ms(),
            rand::random::<u64>()
        ),
        RunOrigin::Revalidation { .. } => format!(
            "reval-{}-{:016x}",
            crate::runlog::now_ms(),
            rand::random::<u64>()
        ),
        RunOrigin::Shadow => format!("shadow-{}-{}", std::process::id(), crate::runlog::now_ms()),
    };
    let mut device = ShadowDevice::make(
        phone,
        takeover,
        run_id.clone(),
        &output.join("host-audit.jsonl"),
        read_only,
    )?;
    device.policy = Some(policy.clone());
    if let RunOrigin::Revalidation { cost, .. } = origin {
        device.revalidation_cost = cost.cloned();
    }
    let mut primitives = policy.primitives().to_vec();
    if matches!(
        origin,
        RunOrigin::Chat {
            errand_id: Some(_),
            ..
        }
    ) {
        primitives.push("memory.reflectPending");
    }
    if matches!(origin, RunOrigin::Chat { .. }) && !read_only {
        primitives.push("act.longPress");
        if matches!(package, "com.xingin.xhs" | "com.ss.android.ugc.aweme")
            && !["输入", "键入", "打字", "搜索框", "不要搜索", "不搜索"]
                .iter()
                .any(|word| goal.contains(word))
            && (goal.contains("搜") || goal.contains("查找"))
        {
            device.search_app = Some(package.to_owned());
            primitives.push("act.deeplink");
            if package == "com.ss.android.ugc.aweme" {
                primitives.push("device.searchTab");
            }
        }
    }
    if reset_app {
        // 与任务集的 prelude 等价：回桌面，再停掉那三个 App；只做前台复位，不碰账号内容。
        let reset = async {
            device
                .gateway
                .act(&Action::Home)
                .await
                .map_err(|e| anyhow::anyhow!("{e}"))?;
            for app in [
                "com.ss.android.ugc.aweme",
                "com.xingin.xhs",
                "com.android.chrome",
            ] {
                device
                    .gateway
                    .act(&Action::Stop {
                        package: app.into(),
                    })
                    .await
                    .map_err(|e| anyhow::anyhow!("{e}"))?;
            }
            Ok::<(), anyhow::Error>(())
        };
        tokio::time::timeout(std::time::Duration::from_secs(30), reset)
            .await
            .context("复位设备超时")??;
        std::fs::write(
            output.join("reset.json"),
            serde_json::to_vec(
                &json!({"home": true, "stopped": ["com.ss.android.ugc.aweme", "com.xingin.xhs", "com.android.chrome"]}),
            )?,
        )?;
    }
    // 复位后的第一帧往往是读屏的冷启动：换一台新设备要先推 jar、再起 app_process 连 accessibility，
    // 15 秒不够（真机：新设备上九条里前八条全报「复位后读不到可用页面」，最后一条又正常）。
    // 多试几次并放宽单次时限；读屏起来之后是常驻的，后续任务不再付这笔时间。
    let interactive = matches!(origin, RunOrigin::Chat { .. });
    let local_command = interactive && routes == offline_routes() && max_steps == 1;
    let initial_mode = if interactive {
        ObserveMode::Tree
    } else {
        ObserveMode::Both
    };
    let mut child = if interactive {
        warm::take(engine_root, device.gateway.serial())
    } else {
        None
    }
    .map(Ok)
    .unwrap_or_else(|| warm::spawn(engine_root))?;
    let initial_generation = device.gateway.takeover().generation();
    let mut first: Option<loop_device::device::Observation> = None;
    let mut last_err: Option<anyhow::Error> = None;
    for _ in 0..3 {
        match tokio::time::timeout(
            std::time::Duration::from_secs(30),
            device.gateway.observe(initial_mode),
        )
        .await
        {
            Ok(Ok(frame)) => {
                first = Some(frame);
                break;
            }
            Ok(Err(e)) => last_err = Some(anyhow::anyhow!("{e}")),
            Err(_) => last_err = Some(anyhow::anyhow!("观察超时（30 秒）")),
        }
    }
    let frame = first.ok_or_else(|| last_err.unwrap_or_else(|| anyhow::anyhow!("观察失败")))?;
    if reset_app {
        anyhow::ensure!(
            frame.tree.as_ref().is_some_and(
                |tree| !tree.nodes.is_empty() && tree.nodes.iter().all(|node| !node.password)
            ),
            "复位后读不到可用页面"
        );
    } else {
        // 目标 app 还没在前台：经网关把它拉起来，不叫用户「先手动打开」。
        // Tauri 入口也是这么做的；loopd 这条路径以前漏了这一步。
        // 动作照常过宿主底线与审计，不是绕过安全层。
        //
        // 先看清前台再决定。读屏失败时前台是空的，那不等于「不在目标 app」：
        // 照旧启动就是一次多余的启动，会把用户正停着的页面重置掉（接管交还后最常见）。
        let mut foreground = frame
            .foreground
            .as_deref()
            .map(package_of)
            .map(str::to_owned);
        if at_target(foreground.as_deref(), package) == AtTarget::Unknown {
            for _ in 0..3 {
                tokio::time::sleep(std::time::Duration::from_millis(300)).await;
                if let Ok(f) = device.gateway.observe(ObserveMode::Tree).await {
                    foreground = f.foreground.as_deref().map(package_of).map(str::to_owned);
                    if at_target(foreground.as_deref(), package) != AtTarget::Unknown {
                        break;
                    }
                }
            }
        }
        if at_target(foreground.as_deref(), package) != AtTarget::Yes {
            anyhow::ensure!(
                !local_command || goal.starts_with("只打开"),
                "前台应用已经变化，请重新发出手势指令"
            );
            let dispatch_at = crate::runlog::now_ms();
            device
                .gateway
                .act(&Action::Launch {
                    package: package.to_owned(),
                })
                .await
                .map_err(|e| anyhow::anyhow!("{e}"))?;
            let wait = async {
                for attempt in 0..24 {
                    if attempt > 0 {
                        tokio::time::sleep(Duration::from_millis(if attempt < 5 {
                            100
                        } else {
                            600
                        }))
                        .await;
                    }
                    let generation = device.gateway.takeover().generation();
                    if let Ok(frame) = device.gateway.observe(initial_mode).await {
                        // 系统权限框会盖在 app 上面（前台包是权限控制器）：这已经算到了，
                        // 交给引擎的弹窗规则关掉，不要在这里判定「没启动成功」。
                        if frame
                            .foreground_package()
                            .is_some_and(|p| p == package || crate::popups::is_system_package(p))
                        {
                            if interactive {
                                device.initial_frame = Some((frame, generation));
                            }
                            return true;
                        }
                    }
                }
                false
            };
            anyhow::ensure!(
                tokio::time::timeout(std::time::Duration::from_secs(20), wait).await?,
                "启动 {package} 后仍没有停在前台"
            );
            if let Some(chat) = &desktop {
                (chat.events)(&json!({"type":"AppForeground", "payload":{
                    "dispatch_at_ms":dispatch_at, "observed_at_ms":crate::runlog::now_ms()
                }}))?;
            }
        } else if interactive
            && frame.is_in_foreground(package)
            && device.gateway.check_generation().is_ok()
        {
            device.initial_frame = Some((frame, initial_generation));
        }
    }
    let serial = device.gateway.serial();
    let hello = json!({
        "protocolVersion":"1", "hostVersion":env!("CARGO_PKG_VERSION"), "deviceIds":[serial], "primitiveManifest":primitives,
        "scope":{"kind":"account","account_id":account},
        "safetyFloor":{"commitWords":if read_only { crate::phone_task::COMMIT_WORDS } else { &[] },"humanOnlyKinds":[],"taintedPolicy":true},
        "modelRoutes":routes, "dataDir":data_dir,
    });
    let budget = if max_steps == crate::phone_task::UNLIMITED_STEPS {
        json!({})
    } else {
        json!({"maxSteps": max_steps})
    };
    let mut start = json!({"runId":run_id,"deviceId":serial,"scope":{"kind":"account","account_id":account},"taskText":goal,"targetApp":package,"origin":origin_name,"budget":budget});
    start["readOnly"] = json!(read_only);
    if !local_command
        && !package.is_empty()
        && let Ok(Some(env)) = tokio::time::timeout(
            Duration::from_secs(2),
            device.gateway.phone_ref().app_environment(package),
        )
        .await
    {
        start["appEnvironment"] = json!(env);
    }
    if let RunOrigin::Chat { brief, errand_id } = origin {
        if let Some(brief) = brief {
            start["brief"] = json!(brief);
        }
        if let Some(id) = errand_id {
            start["errandId"] = json!(id);
        }
    }
    if !account.is_empty() {
        start["accountId"] = json!(account);
    }
    if let RunOrigin::Revalidation {
        playbook_id,
        trial_skill_id,
        manual_version,
        max_cost,
        ..
    } = &origin
    {
        // 协议保留历史字段名，执行器与模型路由均按美元计价。
        if let Some(limit) = max_cost {
            start["budget"]["maxCostCny"] = json!(limit);
        }
        if let Some(id) = trial_skill_id {
            start["trialSkillId"] = json!(id);
        }
        if let Some(version) = manual_version {
            start["manualTrialVersion"] = json!(version);
        }
        start["playbookId"] = json!(playbook_id);
    }
    let result = run_stdio(
        &mut device,
        BufReader::new(child.stdout.take().context("缺少引擎 stdout")?),
        child.stdin.take().context("缺少引擎 stdin")?,
        hello,
        start,
        timeout,
        desktop,
    )
    .await;
    let _ = child.kill().await;
    result
}

mod warm;
pub use warm::prewarm;

/// 引擎进程：源码入口（需要 Node）或随安装包分发的单二进制（用户机器上不需要 Node）。
fn engine_command(engine_root: &Path) -> Result<tokio::process::Command> {
    let source = engine_root.join("scripts/host/engine-main.ts");
    let bundled = engine_root.join(if cfg!(windows) {
        "loop-engine.exe"
    } else {
        "loop-engine"
    });
    if source.is_file() {
        let mut c = tokio::process::Command::new("node");
        #[cfg(windows)]
        c.creation_flags(0x0800_0000); // CREATE_NO_WINDOW. The engine is an internal worker.
        c.env_remove("LOOP_ANDROID_TOKEN");
        // Node can fail with EISDIR on the verbatim drive path returned by
        // Windows canonicalize(). Keep the original path for filesystem checks.
        c.arg(dunce::simplified(&source));
        Ok(c)
    } else if bundled.is_file() {
        let mut c = tokio::process::Command::new(&bundled);
        #[cfg(windows)]
        c.creation_flags(0x0800_0000); // CREATE_NO_WINDOW. The engine is an internal worker.
        c.env_remove("LOOP_ANDROID_TOKEN");
        Ok(c)
    } else {
        anyhow::bail!(
            "找不到引擎：{} 与 {} 都不存在",
            source.display(),
            bundled.display()
        );
    }
}

/// 复验队列里的一条流程（引擎 `knowledge.revalidation_queue` 应答项）。
#[derive(Debug, Clone, PartialEq, Eq, serde::Serialize, serde::Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct RevalidationJob {
    #[serde(default)]
    pub trial_skill_id: Option<String>,
    pub playbook_id: String,
    pub task_text: String,
    pub app: String,
    #[serde(default)]
    pub reasons: Vec<String>,
    #[serde(default)]
    pub days_since_success: Option<i64>,
}

/// 起一个短生命周期的引擎进程：握手后发一次只读请求，拿到应答就关掉。不跑运行、不碰设备。
async fn ask_engine_once(
    engine_root: &Path,
    routes: &Value,
    data_dir: &Path,
    device_id: &str,
    method: &str,
    params: Value,
) -> Result<Value> {
    use std::process::Stdio;
    use tokio::io::{AsyncBufReadExt, AsyncWriteExt};

    async fn send(w: &mut (impl tokio::io::AsyncWrite + Unpin), v: Value) -> Result<()> {
        let mut data = serde_json::to_vec(&v)?;
        data.push(b'\n');
        w.write_all(&data).await?;
        w.flush().await?;
        Ok(())
    }

    let mut child = engine_command(engine_root)?
        .current_dir(engine_root)
        .stdin(Stdio::piped())
        .stdout(Stdio::piped())
        .stderr(Stdio::null())
        .kill_on_drop(true)
        .spawn()?;
    let mut stdin = child.stdin.take().context("缺少引擎 stdin")?;
    let stdout = child.stdout.take().context("缺少引擎 stdout")?;
    let mut lines = tokio::io::BufReader::new(stdout).lines();
    let result: Result<Value> = async {
        let hello = json!({
            "protocolVersion":"1", "hostVersion":env!("CARGO_PKG_VERSION"), "deviceIds":[device_id],
            "primitiveManifest":[], "safetyFloor":{"commitWords":crate::phone_task::COMMIT_WORDS,"humanOnlyKinds":[],"taintedPolicy":true},
            "modelRoutes":routes, "dataDir":data_dir,
        });
        send(
            &mut stdin,
            json!({"jsonrpc":"2.0", "id":1, "method":"engine.hello", "params":hello}),
        )
        .await?;
        let request = json!({"jsonrpc":"2.0", "id":2, "method": method, "params": params});
        while let Some(line) = lines.next_line().await? {
            if line.trim().is_empty() {
                continue;
            }
            let msg: Value = serde_json::from_str(&line).context("引擎 stdout 不是合法 JSON")?;
            if let Some(err) = msg.get("error") {
                anyhow::bail!("引擎拒绝：{}", err["message"].as_str().unwrap_or("未知错误"));
            }
            match msg.get("id").and_then(Value::as_u64) {
                Some(1) => {
                    if method == "memory.reflectPending" {
                        anyhow::ensure!(msg["result"]["capabilities"].as_array()
                            .is_some_and(|caps| caps.iter().any(|cap| cap == method)), "引擎不支持后台反思");
                    }
                    if method == "knowledge.inventory" {
                        anyhow::ensure!(supports_inventory(&msg), "请升级手机引擎后查看应用知识");
                    }
                    if method == "knowledge.demonstrateSearch" && request["params"]["exploration"] == true {
                        anyhow::ensure!(supports_android_plan(&msg, &json!({"operation":"explore_search"})), "手机引擎不支持空闲探索");
                    }
                    if method == "knowledge.demonstrateSearch" {
                        anyhow::ensure!(supports_inventory(&msg) && msg["result"]["capabilities"].as_array()
                            .is_some_and(|caps| caps.iter().any(|cap| cap == method)), "请升级手机引擎后保存导航示范");
                    }
                    if method == "android.plan" {
                        anyhow::ensure!(supports_android_plan(&msg, &request["params"]), "请升级手机引擎后使用此导航操作");
                    }
                    send(&mut stdin, request.clone()).await?;
                }
                Some(2) => return Ok(msg.get("result").cloned().unwrap_or(Value::Null)),
                _ => {}
            }
        }
        anyhow::bail!("引擎在应答 {method} 前关闭了输出")
    }
    .await;
    let _ = child.kill().await;
    result
}

fn supports_android_plan(hello: &Value, params: &Value) -> bool {
    hello["result"]["schemaVersion"] == 1
        && hello["result"]["capabilities"]
            .as_array()
            .is_some_and(|caps| {
                caps.iter().any(|cap| cap == "android.plan")
                    && (params["operation"] != "explore_search"
                        || caps.iter().any(|cap| cap == "android.exploreSearch"))
                    && (params["operation"] != "category"
                        || caps.iter().any(|cap| cap == "android.category"))
            })
}

#[derive(serde::Deserialize)]
#[serde(rename_all = "lowercase")]
pub enum LearningKind {
    Reflection,
    Research,
}

#[derive(serde::Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ReflectionCall {
    pub receipt_id: Option<String>,
    pub attempts: Option<u32>,
    #[serde(default)]
    pub incomplete_usage: bool,
    pub kind: LearningKind,
    pub model: String,
    pub cost: f64,
    pub input: u64,
    pub output: u64,
    pub ms: u64,
    pub ok: bool,
}

/// One queued reflection per invocation. This worker has no access to a device.
pub async fn reflect_pending(
    root: &Path,
    routes: &Value,
    data: &Path,
    account: &str,
) -> Result<Vec<ReflectionCall>> {
    let reply = tokio::time::timeout(
        Duration::from_secs(150),
        ask_engine_once(
            root,
            routes,
            data,
            "",
            "memory.reflectPending",
            json!({"account":account,"durable":true}),
        ),
    )
    .await
    .context("后台反思超时")??;
    let calls: Vec<ReflectionCall> = serde_json::from_value(reply["calls"].clone())?;
    anyhow::ensure!(
        calls.len() <= 1
            && calls.iter().all(|call| call.cost.is_finite()
                && call.cost >= 0.
                && call.input <= i64::MAX as u64
                && call.output <= i64::MAX as u64
                && call
                    .receipt_id
                    .as_ref()
                    .is_none_or(|id| !id.is_empty() && id.len() <= 128)
                && call.ms <= i64::MAX as u64),
        "后台模型用量无效"
    );
    Ok(calls)
}

pub async fn acknowledge_learning(
    root: &Path,
    routes: &Value,
    data: &Path,
    account: &str,
    receipt: &str,
) -> Result<()> {
    let reply = tokio::time::timeout(
        Duration::from_secs(15),
        ask_engine_once(
            root,
            routes,
            data,
            "",
            "memory.reflectPending",
            json!({"account":account,"durable":true,"ack":receipt}),
        ),
    )
    .await
    .context("后台费用回执确认超时")??;
    anyhow::ensure!(
        reply["calls"].as_array().is_some_and(Vec::is_empty),
        "确认费用时收到额外模型请求"
    );
    Ok(())
}

fn supports_inventory(hello: &Value) -> bool {
    hello["result"]["schemaVersion"] == 1
        && hello["result"]["capabilities"]
            .as_array()
            .is_some_and(|caps| caps.iter().any(|cap| cap == "knowledge.inventory"))
}

pub fn offline_routes() -> Value {
    json!({"consent":{"screenshots":false,"uiTree":false,"acknowledgedAt":"local"},"endpoints":{},"roles":{}})
}

pub async fn feedback_diagnostic(
    engine_root: &Path,
    data_dir: &Path,
    params: Value,
) -> Result<Value> {
    tokio::time::timeout(
        Duration::from_secs(15),
        ask_engine_once(
            engine_root,
            &offline_routes(),
            data_dir,
            "local",
            "feedback.diagnostic",
            params,
        ),
    )
    .await
    .context("读取诊断材料超时")?
}

pub async fn feedback_erasure_request(
    engine_root: &Path,
    data_dir: &Path,
    origin: &str,
    through_ms: i64,
) -> Result<Option<Value>> {
    let params = json!({"origin":origin, "throughMs":through_ms});
    let response = tokio::time::timeout(
        Duration::from_secs(15),
        ask_engine_once(
            engine_root,
            &offline_routes(),
            data_dir,
            "local",
            "feedback.eraseRequest",
            params,
        ),
    )
    .await
    .context("生成撤回请求超时")??;
    let request = response.get("request").context("当前引擎不支持材料撤回")?;
    Ok((!request.is_null()).then(|| request.clone()))
}

pub async fn demonstrate_search(
    engine_root: &Path,
    part: &crate::idle::Partition,
    serial: &str,
    env: &loop_device::device::AppEnvironment,
    from: &Observation,
    to: &Observation,
) -> Result<String> {
    save_search_route(engine_root, part, serial, env, from, to, false).await
}

async fn save_search_route(
    engine_root: &Path,
    part: &crate::idle::Partition,
    serial: &str,
    env: &loop_device::device::AppEnvironment,
    from: &Observation,
    to: &Observation,
    exploration: bool,
) -> Result<String> {
    let frame = |obs: &Observation| -> Result<Value> {
        let tree = obs.tree.as_ref().context("未取得示范控件树")?;
        anyhow::ensure!(
            obs.is_in_foreground(&part.app)
                && tree.package() == Some(&part.app)
                && !tree.nodes.iter().any(|n| n.password),
            "示范页面已变化，请重新核对"
        );
        let activity = obs
            .foreground
            .as_deref()
            .and_then(|s| s.split_once('/'))
            .context("前台页面未知")?
            .1;
        Ok(json!({"activity":activity,"treeXml":tree.raw_xml().context("示范缺少控件树")?}))
    };
    let mut params = json!({"app":part.app,"version":env.version,"locale":env.locale,"from":frame(from)?,"to":frame(to)?});
    if exploration {
        params["exploration"] = json!(true);
    }
    let reply = tokio::time::timeout(
        Duration::from_secs(15),
        ask_engine_once(
            engine_root,
            &offline_routes(),
            &part.dir,
            serial,
            "knowledge.demonstrateSearch",
            params,
        ),
    )
    .await
    .context("保存搜索示范超时")??;
    Ok(reply["id"]
        .as_str()
        .filter(|s| s.starts_with("fix.demo."))
        .context("保存示范应答无效")?
        .to_string())
}

pub async fn knowledge_inventory(
    engine_root: &Path,
    data_dir: &Path,
    serial: &str,
    app: &str,
    version: &str,
    locale: &str,
) -> Result<Value> {
    let params = json!({"app":app, "version":version, "locale":locale});
    let result = tokio::time::timeout(
        Duration::from_secs(20),
        ask_engine_once(
            engine_root,
            &offline_routes(),
            data_dir,
            serial,
            "knowledge.inventory",
            params,
        ),
    )
    .await
    .context("读取应用知识超时")??;
    anyhow::ensure!(
        result["app"] == app
            && result["version"] == version
            && result["skills"].is_array()
            && [
                "pages",
                "paths",
                "profiles",
                "templates",
                "covered",
                "attempts",
                "independent"
            ]
            .iter()
            .all(|key| result[*key].is_u64()),
        "应用知识应答不匹配"
    );
    if let Some(recent) = result.get("recent") {
        let total = recent["eligible"].as_u64().context("缺少近期任务总数")?;
        let completed = recent["completed"].as_u64().context("缺少独立完成数")?;
        let tasks = recent["tasks"].as_array().context("缺少代表任务")?;
        let mut remaining = total;
        anyhow::ensure!(completed <= total && tasks.len() <= 32, "近期统计不匹配");
        for row in tasks {
            let count = row["tasks"].as_u64().context("缺少代表任务总数")?;
            let passed = row["passed"].as_u64().context("缺少代表任务通过数")?;
            let independent = row["independent"]
                .as_u64()
                .context("缺少代表任务独立完成数")?;
            anyhow::ensure!(
                row["name"].is_string()
                    && independent <= passed
                    && passed <= count
                    && independent <= completed
                    && count <= remaining,
                "代表任务统计不匹配"
            );
            remaining -= count;
        }
    }
    Ok(result)
}

#[derive(serde::Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct LocalTrial {
    pub playbook_id: String,
    pub skill_id: String,
    pub version: String,
}

/// A user-selected, local-only trial. No model route or free-form operation is accepted.
pub async fn verify_local_skill<P: Phone>(
    phone: P,
    takeover: Takeover,
    root: &Path,
    out: &Path,
    part: &crate::idle::Partition,
    trial: &LocalTrial,
    limit: Duration,
) -> Result<Value> {
    anyhow::ensure!(
        trial.skill_id.starts_with("fix.") && !trial.version.is_empty(),
        "请选择本机导航技能"
    );
    let origin = RunOrigin::Revalidation {
        data_dir: &part.dir,
        playbook_id: &trial.playbook_id,
        trial_skill_id: Some(&trial.skill_id),
        manual_version: Some(&trial.version),
        cost: None,
        max_cost: None,
    };
    run_engine(
        phone,
        takeover,
        root,
        out,
        offline_routes(),
        "只读复验导航技能",
        &part.app,
        7,
        &part.scope,
        ShadowPolicy::batch(&part.app),
        limit,
        false,
        origin,
        None,
        true,
    )
    .await
}

/// 宿主取复验队列：起一个短生命周期的引擎进程，握手后问一次 `knowledge.revalidation_queue`，
/// 拿到应答就关掉。只读查询，不跑运行、不碰设备；队列为空返回空表。
pub async fn fetch_revalidation_queue(
    engine_root: &Path,
    routes: &Value,
    data_dir: &Path,
    device_id: &str,
    limit: Option<u32>,
    stale_days: Option<u32>,
) -> Result<Vec<RevalidationJob>> {
    let mut params = serde_json::Map::new();
    if let Some(limit) = limit {
        params.insert("limit".into(), json!(limit));
    }
    if let Some(days) = stale_days {
        params.insert("staleDays".into(), json!(days));
    }
    let result = tokio::time::timeout(
        Duration::from_secs(30),
        ask_engine_once(
            engine_root,
            routes,
            data_dir,
            device_id,
            "knowledge.revalidation_queue",
            Value::Object(params),
        ),
    )
    .await
    .context("取复验队列超时")??;
    let jobs = result.get("jobs").cloned().unwrap_or(Value::Null);
    serde_json::from_value::<Vec<RevalidationJob>>(jobs).context("复验队列应答格式不对")
}

/// 宿主在空闲窗口让引擎整理技能库（P3）：`dry_run` 只算计划不落盘；间隔与状态流转由引擎侧 curator 管。
/// 返回 `skills.curator.reply` 的 report。
pub async fn run_skills_curator(
    engine_root: &Path,
    routes: &Value,
    data_dir: &Path,
    device_id: &str,
    dry_run: bool,
) -> Result<Value> {
    tokio::time::timeout(
        Duration::from_secs(30),
        ask_engine_once(
            engine_root,
            routes,
            data_dir,
            device_id,
            "skills.curator",
            json!({ "dryRun": dry_run }),
        ),
    )
    .await
    .context("技能库整理超时")?
}

/// 宿主在空闲窗口让引擎研究未处理过的失败运行（P4）：`limit` 最多几条，`dry_run` 只算不落盘；
/// 间隔（默认 24 小时）与台账由引擎侧管。返回 `evolution.research.reply` 的 report。
pub async fn run_evolution_research(
    engine_root: &Path,
    routes: &Value,
    data_dir: &Path,
    device_id: &str,
    limit: u32,
    dry_run: bool,
) -> Result<Value> {
    tokio::time::timeout(
        Duration::from_secs(120),
        ask_engine_once(
            engine_root,
            routes,
            data_dir,
            device_id,
            "evolution.research",
            json!({ "limit": limit, "dryRun": dry_run }),
        ),
    )
    .await
    .context("失败研究超时")?
}

/// 一次空闲维护（P3+P4+复验队列+进化周期）的结果；每项独立成败，一项失败不影响其余。
pub struct IdleHousekeeping {
    pub curator: std::result::Result<Value, String>,
    pub research: std::result::Result<Value, String>,
    /// `None` 表示这一轮不需要复验队列（空闲学习关闭或预算用完）。
    pub jobs: Option<std::result::Result<Vec<RevalidationJob>, String>>,
    pub cycle: std::result::Result<Value, String>,
    pub sync: Option<std::result::Result<Value, String>>,
}

/// 上报包 ID 只允许安全字符，防止借包名写出 outbox 目录（路径穿越）。
pub fn safe_package_id(id: &str) -> bool {
    (8..=80).contains(&id.len())
        && id
            .chars()
            .all(|c| c.is_ascii_alphanumeric() || c == '-' || c == '_')
}

/// 把引擎交来的脱敏上报包写入引擎私有 outbox（`<dataDir>/outbox/pending/<packageId>.json`）。
/// 不写 SQLite、不发网络请求；同一 packageId 重复到达时幂等（内容相同就返回 accepted）。
fn store_feedback_package(data_dir: &Path, params: &Value) -> Value {
    let id = params["packageId"].as_str().unwrap_or_default();
    if !safe_package_id(id) {
        return json!({"accepted": false, "reason": "packageId 不合法"});
    }
    let Some(pkg) = params.get("package") else {
        return json!({"accepted": false, "reason": "缺少 package"});
    };
    let dir = data_dir.join("outbox").join("pending");
    if let Err(e) = std::fs::create_dir_all(&dir) {
        return json!({"accepted": false, "reason": format!("建 outbox 失败：{e}")});
    }
    let file = dir.join(format!("{id}.json"));
    let data = match serde_json::to_vec(pkg) {
        Ok(d) => d,
        Err(_) => return json!({"accepted": false, "reason": "包不是合法 JSON"}),
    };
    let tmp = dir.join(format!("{id}.json.tmp"));
    if std::fs::write(&tmp, &data).is_err() || std::fs::rename(&tmp, &file).is_err() {
        return json!({"accepted": false, "reason": "写 outbox 失败"});
    }
    json!({"accepted": true})
}

/// 只由桌面宿主在明确授权的空闲窗口提供。传递已签名的请求，网络和目标地址由宿主控制。
pub trait IdleFeedback: Sync {
    fn config(&self) -> Option<Value>;
    fn request(&self, params: Value) -> BoxFut<'_, Result<Value>>;
}

/// 空闲 tick 的合并调用：一个短生命周期的引擎进程里依次完成技能库整理、失败研究、取复验队列、
/// 进化周期（24 小时门控在引擎侧），不再为每件事各起一个进程。只读查询，不跑运行、不碰设备；
/// 引擎在周期里交来的 `feedback.evolution` 请求由这里写入私有 outbox（不发网络）。
pub async fn run_idle_housekeeping(
    engine_root: &Path,
    routes: &Value,
    data_dir: &Path,
    device_id: &str,
    research_limit: u32,
    queue_limit: Option<u32>,
    stale_days: Option<u32>,
) -> Result<IdleHousekeeping> {
    run_idle_with_feedback(
        engine_root,
        routes,
        data_dir,
        device_id,
        research_limit,
        queue_limit,
        stale_days,
        None,
    )
    .await
}

/// 前四项全部应答后再同步，确保同步超时或旧引擎不支持时不丢掉复验队列。
#[allow(clippy::too_many_arguments)]
pub async fn run_idle_with_feedback(
    engine_root: &Path,
    routes: &Value,
    data_dir: &Path,
    device_id: &str,
    research_limit: u32,
    queue_limit: Option<u32>,
    stale_days: Option<u32>,
    feedback: Option<&dyn IdleFeedback>,
) -> Result<IdleHousekeeping> {
    idle_session(
        engine_root,
        data_dir,
        device_id,
        feedback,
        Some(IdleMaintenance {
            routes,
            research_limit,
            queue_limit,
            stale_days,
        }),
    )
    .await
}

struct IdleMaintenance<'a> {
    routes: &'a Value,
    research_limit: u32,
    queue_limit: Option<u32>,
    stale_days: Option<u32>,
}

/// A selected partition may receive signed updates before any phone model has been configured.
pub async fn sync_feedback_only(
    engine_root: &Path,
    data_dir: &Path,
    feedback: &dyn IdleFeedback,
) -> Result<Value> {
    let house = tokio::time::timeout(
        Duration::from_secs(35),
        idle_session(engine_root, data_dir, "local", Some(feedback), None),
    )
    .await
    .context("反馈同步超时")??;
    house
        .sync
        .context("反馈授权已变更")?
        .map_err(anyhow::Error::msg)
}

async fn idle_session(
    engine_root: &Path,
    data_dir: &Path,
    device_id: &str,
    feedback: Option<&dyn IdleFeedback>,
    maintenance: Option<IdleMaintenance<'_>>,
) -> Result<IdleHousekeeping> {
    let standalone = maintenance.is_none();
    let offline = offline_routes();
    let IdleMaintenance {
        routes,
        research_limit,
        queue_limit,
        stale_days,
    } = maintenance.unwrap_or(IdleMaintenance {
        routes: &offline,
        research_limit: 0,
        queue_limit: None,
        stale_days: None,
    });
    use std::process::Stdio;
    use tokio::io::{AsyncBufReadExt, AsyncWriteExt};

    async fn send(w: &mut (impl tokio::io::AsyncWrite + Unpin), v: Value) -> Result<()> {
        let mut data = serde_json::to_vec(&v)?;
        data.push(b'\n');
        w.write_all(&data).await?;
        w.flush().await?;
        Ok(())
    }

    let mut child = engine_command(engine_root)?
        .current_dir(engine_root)
        .stdin(Stdio::piped())
        .stdout(Stdio::piped())
        .stderr(Stdio::null())
        .kill_on_drop(true)
        .spawn()?;
    let mut stdin = child.stdin.take().context("缺少引擎 stdin")?;
    let stdout = child.stdout.take().context("缺少引擎 stdout")?;
    let mut lines = tokio::io::BufReader::new(stdout).lines();
    let result: Result<IdleHousekeeping> = async {
        let hello = json!({
            "protocolVersion":"1", "hostVersion":env!("CARGO_PKG_VERSION"), "deviceIds":[device_id],
            "primitiveManifest":[], "safetyFloor":{"commitWords":crate::phone_task::COMMIT_WORDS,"humanOnlyKinds":[],"taintedPolicy":true},
            "modelRoutes":routes, "dataDir":data_dir,
        });
        send(
            &mut stdin,
            json!({"jsonrpc":"2.0", "id":1, "method":"engine.hello", "params":hello}),
        )
        .await?;
        let mut queue_params = serde_json::Map::new();
        if let Some(limit) = queue_limit {
            queue_params.insert("limit".into(), json!(limit));
            if limit > 0 {
                queue_params.insert("localTrials".into(), json!(true));
            }
        }
        if let Some(days) = stale_days {
            queue_params.insert("staleDays".into(), json!(days));
        }
        if feedback.and_then(|p| p.config()).is_some_and(|c| c["skillTrials"] == true) {
            queue_params.insert("skillTrials".into(), json!(true));
        }
        let want_queue = queue_limit.is_some();
        let calls: Vec<(u64, &str, Value)> = vec![
            (2, "skills.curator", json!({ "dryRun": false })),
            (3, "evolution.research", json!({ "limit": research_limit, "dryRun": false })),
            (4, "knowledge.revalidation_queue", Value::Object(queue_params)),
            (5, "evolution.cycle", json!({ "dryRun": false, "maxRuns": research_limit })),
        ];
        let mut curator: std::result::Result<Value, String> = Err("引擎没有应答".into());
        let mut research: std::result::Result<Value, String> = Err("引擎没有应答".into());
        let mut jobs: std::result::Result<Vec<RevalidationJob>, String> = Err("引擎没有应答".into());
        let mut cycle: std::result::Result<Value, String> = Err("引擎没有应答".into());
        let mut answered = HashSet::new();
        let total = if standalone { 0 } else if want_queue { 4 } else { 3 };
        while let Some(line) = lines.next_line().await? {
            if line.trim().is_empty() {
                continue;
            }
            let msg: Value = serde_json::from_str(&line).context("引擎 stdout 不是合法 JSON")?;
            // 引擎发来的请求（周期里的上报包）：写入私有 outbox 并应答；其余请求不认。
            if let Some(method) = msg.get("method").and_then(Value::as_str) {
                if let Some(id) = msg.get("id") {
                    let result = if !standalone && method == "feedback.evolution" {
                        store_feedback_package(data_dir, &msg["params"])
                    } else {
                        json!({"accepted": false, "reason": format!("空闲维护不支持 {method}")})
                    };
                    send(&mut stdin, json!({"jsonrpc":"2.0", "id": id, "result": result})).await?;
                }
                continue;
            }
            match msg.get("id").and_then(Value::as_u64) {
                Some(1) => {
                    anyhow::ensure!(msg["result"]["schemaVersion"] == 1, "引擎空闲握手失败");
                    if standalone { break; }
                    for (id, method, params) in &calls {
                        if *id == 4 && !want_queue {
                            continue;
                        }
                        send(
                            &mut stdin,
                            json!({"jsonrpc":"2.0", "id": id, "method": method, "params": params}),
                        )
                        .await?;
                    }
                }
                Some(id @ 2..=5) if !standalone => {
                    if id == 4 && !want_queue {
                        continue;
                    }
                    let outcome: std::result::Result<Value, String> = match msg.get("error") {
                        Some(err) => Err(err["message"].as_str().unwrap_or("未知错误").to_owned()),
                        None => Ok(msg.get("result").cloned().unwrap_or(Value::Null)),
                    };
                    match id {
                        2 => curator = outcome,
                        3 => research = outcome,
                        5 => cycle = outcome,
                        _ => {
                            jobs = outcome.and_then(|v| {
                                let raw = v.get("jobs").cloned().unwrap_or(Value::Null);
                                serde_json::from_value::<Vec<RevalidationJob>>(raw)
                                    .map_err(|_| "复验队列应答格式不对".to_owned())
                            });
                        }
                    }
                    answered.insert(id);
                    if answered.len() >= total {
                        break;
                    }
                }
                _ => {}
            }
        }
        anyhow::ensure!(answered.len() == total, "引擎在空闲维护应答前关闭了输出");
        let mut sync = None;
        if let Some(port) = feedback && let Some(params) = port.config() {
            let exchange = async {
                send(&mut stdin, json!({"jsonrpc":"2.0","id":6,"method":"feedback.sync","params":params})).await?;
                while let Some(line) = lines.next_line().await? {
                    if line.trim().is_empty() { continue; }
                    let msg: Value = serde_json::from_str(&line)?;
                    if let Some(method) = msg["method"].as_str() {
                        let Some(id) = msg.get("id") else { continue };
                        let result = if method == "feedback.http" && port.config().as_ref() == Some(&params) {
                            match port.request(msg["params"].clone()).await {
                                Ok(data) => json!({"ok":true,"data":data}),
                                Err(_) => json!({"ok":false}),
                            }
                        } else { json!({"ok":false}) };
                        send(&mut stdin, json!({"jsonrpc":"2.0","id":id,"result":result})).await?;
                    } else if msg["id"] == 6 {
                        anyhow::ensure!(msg["result"]["report"]["ran"].is_boolean(), "同步应答无效");
                        return Ok::<_,anyhow::Error>(msg["result"]["report"].clone());
                    }
                }
                anyhow::bail!("引擎同步中断")
            };
            sync = Some(match tokio::time::timeout(Duration::from_secs(25), exchange).await {
                Ok(Ok(report)) => Ok(report),
                Ok(Err(_)) => Err("引擎未完成云同步".into()),
                Err(_) => Err("云同步超时".into()),
            });
        }
        Ok(IdleHousekeeping { curator, research, jobs: want_queue.then_some(jobs), cycle, sync })
    }
    .await;
    let _ = child.kill().await;
    result
}

/// 用真机 Device 跑一次任务；动作不经过会重发动作的 Phone for Device。
#[allow(clippy::too_many_arguments)]
pub async fn run_device_task(
    dev: Device,
    takeover: Takeover,
    engine_root: &Path,
    output: &Path,
    routes: Value,
    goal: &str,
    package: &str,
    max_steps: u32,
    account: &str,
    policy: ShadowPolicy,
    timeout: std::time::Duration,
    reset_app: bool,
) -> Result<Value> {
    run_task(
        single_dispatch(dev),
        takeover,
        engine_root,
        output,
        routes,
        goal,
        package,
        max_steps,
        account,
        policy,
        timeout,
        reset_app,
    )
    .await
}

// requestId 标识具体问题，独立于双向 JSON-RPC 消息 id。
// 同时只开一个答复窗口，不能把提前、重复或已由规则解决的回答交给引擎排队。
#[derive(Default)]
struct Assistance {
    requests: HashSet<Value>,
    request_id: Option<String>,
    can_skip: bool,
    deadline: Option<tokio::time::Instant>,
    answer_id: Option<u64>,
}

impl Assistance {
    fn request(
        &mut self,
        chat: &mut Desktop<'_>,
        id: &Value,
        params: &Value,
        run_id: &str,
    ) -> Result<Value> {
        anyhow::ensure!(params["runId"] == run_id, "协助请求不属于本次运行");
        anyhow::ensure!(
            id.is_i64() || id.is_u64() || id.as_str().is_some_and(|s| !s.is_empty()),
            "无效的协助请求 id"
        );
        anyhow::ensure!(
            self.deadline.is_none() && self.answer_id.is_none() && !self.requests.contains(id),
            "重复或重叠的协助请求"
        );
        anyhow::ensure!(
            matches!(
                params["kind"].as_str(),
                Some("security" | "knowledge" | "clarify")
            ) && params["what"].is_string()
                && params["why"].is_string()
                && params["completionCondition"]
                    .as_str()
                    .is_some_and(|s| params["kind"] != "clarify" || !s.trim().is_empty())
                && params["notifyTargets"]
                    .as_array()
                    .is_some_and(|a| a.iter().all(Value::is_string)),
            "协助请求格式无效"
        );
        let deadline = params["timeoutS"]
            .as_f64()
            .filter(|s| *s > 0.0)
            .and_then(|s| Duration::try_from_secs_f64(s).ok())
            .and_then(|d| tokio::time::Instant::now().checked_add(d))
            .context("协助时限无效")?;
        while chat.control.try_recv().is_ok() {}
        self.deadline = Some(deadline);
        self.requests.insert(id.clone());
        self.request_id = params["requestId"].as_str().map(str::to_owned);
        self.can_skip = params["kind"] == "clarify";
        (chat.events)(&json!({"type":"AssistanceRequested", "payload":params}))?;
        Ok(json!({"targets":["host"]}))
    }
}

// 只接收当前运行的消息，不把引擎通知当成宿主审计。
async fn run_stdio<P, R, W>(
    device: &mut ShadowDevice<P>,
    reader: R,
    mut writer: W,
    hello: Value,
    start: Value,
    limit: Duration,
    mut desktop: Option<Desktop<'_>>,
) -> Result<Value>
where
    P: Phone,
    R: tokio::io::AsyncBufRead + Unpin,
    W: tokio::io::AsyncWrite + Unpin,
{
    use tokio::io::{AsyncBufReadExt, AsyncWriteExt};

    async fn send(w: &mut (impl tokio::io::AsyncWrite + Unpin), v: Value) -> Result<()> {
        let mut data = serde_json::to_vec(&v)?;
        data.push(b'\n');
        w.write_all(&data).await?;
        w.flush().await?;
        Ok(())
    }

    let mut stage = "启动手机引擎";
    let mut waiting_since = None;
    tokio::time::timeout(limit, async {
        send(&mut writer, json!({"jsonrpc":"2.0", "id":1, "method":"engine.hello", "params":hello})).await?;
        let mut lines = reader.lines();
        let mut ready = false;
        let mut accepted = false;
        let mut receipt_deadline = None;
        let mut claims = Vec::new();
        let mut action_steps: Vec<String> = Vec::new();
        let mut assistance = Assistance::default();
        let mut pending_action_id: Option<String> = None;
        let mut pending_request_id: Option<u64> = None;
        let mut pending_rejected = false;
        let mut submission_run_id: Option<String> = None;
        let mut pending_initial: Option<Value> = None;
        // 引擎对命中流程的复用回写（ReuseRecorded）：宿主据此判断流程是否真的走通了，
        // 不能只看 run.finished 的 outcome（复验时模型接手把任务做成，运行成功但流程记失败）。
        let mut reuse_feedback: Option<Value> = None;
        let mut metrics = metrics::Metrics::default();
        loop {
            // 协助期间引擎仍会观察，甚至自行判定完成。优先处理已到达的结束事件。
            let line = if let Some(deadline) = receipt_deadline {
                tokio::time::timeout_at(deadline, lines.next_line()).await
                    .context("动作结果未知，请先核对手机，避免重复操作")??
            } else if let (Some(chat), Some(deadline)) = (&mut desktop, assistance.deadline) {
                tokio::select! {
                    biased;
                    line = lines.next_line() => line?,
                    answer = tokio::time::timeout_at(deadline, chat.control.recv()) => {
                        assistance.deadline = None;
                        if let Ok(Some(answer)) = answer
                            && tokio::time::Instant::now() < deadline
                        {
                            let mut params = json!({"runId":device.run_id, "answer":answer});
                            if let Some(request) = assistance.request_id.as_deref() {
                                let scoped = serde_json::from_str::<Value>(&answer).ok();
                                let choice = match scoped.as_ref() {
                                    Some(v) if v["requestId"] == request => v["answer"].as_str().unwrap_or(""),
                                    Some(_) => "",
                                    None => answer.trim(), // interactive CLI
                                };
                                params["answer"] = match choice {
                                    "done" | "好了" | "继续" => json!("done"),
                                    "skip" | "跳过" if assistance.can_skip => json!("skip"),
                                    "cancel" | "取消" | "不需要" => json!("cancel"),
                                    _ => {
                                        assistance.deadline = Some(deadline);
                                        continue;
                                    }
                                };
                                params["requestId"] = json!(request);
                            }
                            let id = 2 + assistance.requests.len() as u64;
                            assistance.answer_id = Some(id);
                            send(&mut writer, json!({"jsonrpc":"2.0", "id":id, "method":"assistance.answer",
                                "params":params})).await?;
                        }
                        continue;
                    }
                }
            } else if let (Some(chat), Some(pending)) = (&mut desktop, pending_action_id.as_deref())
                && pending_request_id.is_none()
            {
                tokio::select! {
                    biased;
                    line = lines.next_line() => line?,
                    command = chat.control.recv() => {
                        let Some(command) = command else {
                            anyhow::bail!("确认通道已关闭，待确认动作没有处理");
                        };
                        let command = serde_json::from_str::<Value>(&command).ok();
                        let kind = command.as_ref().and_then(|v| v["kind"].as_str());
                        anyhow::ensure!(matches!(kind, Some("confirm" | "reject")), "当前运行等待确认或拒绝待确认动作");
                        anyhow::ensure!(command.as_ref().and_then(|v| v["pendingActionId"].as_str()) == Some(pending),
                            "待确认动作编号不匹配");
                        let request_id = 1000_u64;
                        let method = if kind == Some("confirm") { "pending.confirm" } else { "pending.reject" };
                        let mut params = json!({"pendingActionId":pending});
                        if let Some(edited) = command.as_ref().and_then(|v| v["editedText"].as_str()) {
                            params["editedText"] = json!(edited);
                        }
                        if method == "pending.confirm" {
                            let submit = format!("{}-submit", device.run_id);
                            device.allow_run_id(submit.clone());
                            submission_run_id = Some(submit);
                        } else {
                            pending_rejected = true;
                        }
                        pending_request_id = Some(request_id);
                        stage = if pending_rejected { "处理已拒绝的待确认动作" } else { "处理已确认的待确认动作" };
                        send(&mut writer, json!({"jsonrpc":"2.0", "id":request_id, "method":method, "params":params})).await?;
                        continue;
                    }
                }
            } else {
                lines.next_line().await?
            };
            let Some(line) = line else { break };
            let msg: Value = serde_json::from_str(&line).context("引擎 stdout 不是合法 JSON")?;
            anyhow::ensure!(msg["jsonrpc"] == "2.0", "引擎消息不是 JSON-RPC 2.0");
            if let Some(method) = msg["method"].as_str() {
                let params = &msg["params"];
                if device.halted {
                    anyhow::ensure!(matches!(method, "run.event" | "run.finished") && msg.get("id").is_none(),
                        "动作结果未知，请先核对手机，避免重复操作");
                }
                if let Some(id) = msg.get("id") {
                    anyhow::ensure!(ready, "握手前收到引擎请求");
                    anyhow::ensure!(accepted || !matches!(method, "device.act" | "device.waitUntil" | "device.prepareTap"), "引擎接受运行前不得请求设备动作");
                    if method == "assistance.request" && let Some(chat) = &mut desktop {
                        anyhow::ensure!(accepted, "引擎接受运行前不得请求协助");
                        let result = assistance.request(chat, id, params, &device.run_id)?;
                        stage = "等待你协助";
                        waiting_since = Some(tokio::time::Instant::now());
                        send(&mut writer, json!({"jsonrpc":"2.0", "id":id, "result":result})).await?;
                        continue;
                    }
                    let prior = stage;
                    stage = match method {
                        "device.observe" | "device.prepareTap" => "读取手机画面",
                        "device.waitUntil" => "等待手机页面就绪",
                        _ => "执行手机动作（结果未知，请先核对手机）",
                    };

                    let response = match device.request(method, params).await {
                        Ok(value) => json!({"jsonrpc":"2.0", "id":id, "result":value}),
                        Err(e) => {
                            let (kind, message) = refusal_reason(&e);
                            eprintln!("设备请求被拒 {method}（{kind}）：{e:#}");
                            json!({"jsonrpc":"2.0", "id":id, "error":{
                                "code":RPC_REFUSED, "message":message,
                                "data":{"kind":kind, "detail":format!("{e:#}")}
                            }})
                        }
                    };
                    if method == "device.act" && start["origin"] == "shadow" {
                        metrics.dispatch(params, &response["result"]);
                    }
                    stage = if assistance.deadline.is_some() {prior} else {"等待引擎下一步"};
                    if device.halted {
                        // 仅接收收尾事件，让引擎把本次回执落盘、任务卡记录核对提示。
                        anyhow::ensure!(response["result"]["outcomeUnknown"] == true,
                            "动作审计失败，请先核对手机，避免重复操作");
                        receipt_deadline = Some(tokio::time::Instant::now() + Duration::from_secs(5));
                    }
                    send(&mut writer, response).await?;
                } else if method == "run.finished" {
                    let rid = params["runId"].as_str().unwrap_or_default();
                    let initial_run = rid == device.run_id.as_str();
                    let submission_run = submission_run_id.as_deref() == Some(rid);
                    anyhow::ensure!(accepted && (initial_run || submission_run), "收到不匹配的结束通知");
                    let mut result = params.clone();
                    if start["origin"] == "shadow" {
                        result["metrics"] = metrics.report();
                        result["appEnvironment"] = start["appEnvironment"].clone();
                    }
                    if device.halted {
                        return Ok(json!({"runId":rid,"outcome":"fail","outcomeUnknown":true,
                            "metrics":result["metrics"],"appEnvironment":result["appEnvironment"],
                            "result":"手机动作结果未知，请先核对手机上的实际结果，避免重复操作",
                            "actionSteps":action_steps,"acceptedClaims":[]}));
                    }
                    if submission_run {
                        result["confirmedPendingActionId"] = json!(pending_action_id);
                        if let Some(initial) = pending_initial.take() {
                            result["initialRun"] = initial;
                        }
                        return Ok(result);
                    }
                    if let Some(pending) = params["pendingActionId"].as_str()
                        && desktop.is_some()
                        && pending_request_id.is_none()
                    {
                        pending_action_id = Some(pending.to_owned());
                        pending_initial = Some(result);
                        stage = "等待 IDE 确认";
                        continue;
                    }
                    result["acceptedClaims"] = json!(claims);
                    result["actionSteps"] = json!(action_steps);
                    if let Some(reuse) = &reuse_feedback {
                        result["reuseFeedback"] = reuse.clone();
                    }
                    return Ok(result);
                } else if method == "run.event" && {
                    let rid = params["runId"].as_str().unwrap_or_default();
                    rid == device.run_id.as_str() || submission_run_id.as_deref() == Some(rid)
                } {
                    let event = &params["event"];
                    if event.get("run_id").is_some_and(|id| id != &params["runId"]) { continue; }
                    if start["origin"] == "shadow" {
                        metrics.add(event, &hello["modelRoutes"]["roles"]);
                    }
                    if let Some(cost) = &device.revalidation_cost {
                        cost.add(event, &hello["modelRoutes"]["roles"]);
                    }
                    if let Some(chat) = &desktop {
                        if event["type"] == "AssistanceResolved" { assistance.deadline = None; waiting_since = None; stage = "等待引擎下一步"; }
                        (chat.events)(event)?;
                    }
                    if event["type"] == "ActionRequested"
                        && let Some(step) = action_summary(&event["payload"])
                        && action_steps.len() < 200
                    {
                        action_steps.push(step);
                    }
                    if event["type"] == "SubgoalAccepted"
                        && let Some(claim) = event["payload"]["claim"].as_str()
                    {
                        anyhow::ensure!(claims.len() < 64 && claim.len() <= 16_384, "完成证据超出宿主限制");
                        claims.push(claim.to_owned());
                    }
                    if event["type"] == "ReuseRecorded" {
                        reuse_feedback = Some(event.clone());
                    }
                }
            } else if msg["id"] == 1 && !ready {
                if let Some(error) = msg.get("error") {
                    anyhow::bail!("引擎握手被拒绝：{}", error["message"].as_str().unwrap_or("未知错误"));
                }
                anyhow::ensure!(msg["result"]["schemaVersion"] == 1, "引擎握手失败或协议版本不匹配");
                anyhow::ensure!(start.get("manualTrialVersion").is_none() || supports_inventory(&msg), "手机引擎不支持手动复验");
                ready = true;
                send(&mut writer, json!({"jsonrpc":"2.0", "id":2, "method":"run.start", "params":start})).await?;
            } else if msg["id"] == 2 && ready && !accepted {
                if let Some(error) = msg.get("error") {
                    // 旧引擎也能通过 schemaVersion 1 握手，但要求 run.start 带旧字段。
                    if error["message"].as_str().is_some_and(|s| s.starts_with("run.start 不符合契约")) {
                        anyhow::bail!("手机引擎版本不兼容，请切换到当前 Loop 自带的引擎后再试");
                    }
                    let code = error["code"].as_i64().context("手机引擎返回的启动错误格式无效")?;
                    anyhow::bail!("手机引擎拒绝启动任务（错误码 {code}）");
                }
                anyhow::ensure!(msg["result"]["accepted"] == true, "手机引擎未接受任务");
                anyhow::ensure!(msg["result"]["runId"].as_str() == Some(device.run_id.as_str()), "手机引擎返回的任务编号不匹配");
                accepted = true;
                stage = "等待引擎下一步";
            } else if pending_request_id.is_some_and(|id| msg["id"] == id) {
                if msg.get("error").is_some() {
                    anyhow::bail!("引擎未处理待确认动作：{}", msg["error"]["message"].as_str().unwrap_or("未知错误"));
                }
                if pending_rejected {
                    let mut result = pending_initial.take().unwrap_or_else(|| json!({"runId":device.run_id}));
                    result["outcome"] = json!("rejected");
                    result["pendingActionId"] = json!(pending_action_id);
                    result["rejected"] = json!(true);
                    return Ok(result);
                }
                if msg["result"]["replay"].is_object() {
                    let mut result = pending_initial.take().unwrap_or_else(|| json!({"runId":device.run_id}));
                    result["outcome"] = json!("confirmed_requires_host_replay");
                    result["pendingActionId"] = json!(pending_action_id);
                    result["replay"] = msg["result"]["replay"].clone();
                    return Ok(result);
                }
                pending_request_id = None;
                stage = "等待确认后的提交结果";
            } else if assistance.answer_id.is_some_and(|id| msg["id"] == id) {
                anyhow::ensure!(msg.get("error").is_none() && msg["result"]["received"] == true
                    && msg["result"].get("runId").is_none_or(|id| id == &device.run_id), "引擎未接受当前协助答复");
                assistance.answer_id = None;
            } else {
                anyhow::bail!("收到不匹配的 JSON-RPC 响应");
            }
        }
        anyhow::bail!("引擎在 run.finished 前关闭了输出");
    }).await.map_err(|_| {
        let waiting = waiting_since.map(|at| format!("，本次请求已等待 {} 秒", at.elapsed().as_secs())).unwrap_or_default();
        anyhow::anyhow!("任务总用时达到 {} 秒上限，停在：{stage}{waiting}", limit.as_secs())
    })?
}

#[cfg(test)]
mod tests {
    use super::*;
    use loop_device::uitree::UiTree;
    use std::sync::atomic::{AtomicUsize, Ordering};

    #[cfg(windows)]
    #[test]
    fn node_entry_uses_a_regular_windows_drive_path() -> Result<()> {
        let dir = TestDir::new();
        let root = dir.0.join("#Loop with spaces");
        let entry = root.join("scripts/host/engine-main.ts");
        std::fs::create_dir_all(entry.parent().unwrap())?;
        std::fs::write(&entry, "")?;
        let command = engine_command(&root.canonicalize()?)?;
        let arg = Path::new(command.as_std().get_args().next().unwrap());
        assert!(!arg.to_string_lossy().starts_with(r"\\?\"));
        assert_eq!(arg.canonicalize()?, entry.canonicalize()?);
        Ok(())
    }

    pub(super) struct TestDir(pub(super) std::path::PathBuf);

    impl TestDir {
        pub(super) fn new() -> Self {
            static NEXT: AtomicUsize = AtomicUsize::new(0);
            let path = std::env::temp_dir().join(format!(
                "loop-shadow-{}-{}-{}",
                std::process::id(),
                crate::runlog::now_ms(),
                NEXT.fetch_add(1, Ordering::Relaxed)
            ));
            std::fs::create_dir(&path).unwrap();
            Self(path)
        }
    }

    impl Drop for TestDir {
        fn drop(&mut self) {
            let _ = std::fs::remove_dir_all(&self.0);
        }
    }

    #[derive(Default)]
    struct FakePhone {
        calls: AtomicUsize,
        tree_reads: AtomicUsize,
        full_reads: AtomicUsize,
        slow_tree: bool,
        search_home: bool,
        disconnect: bool,
        changed: std::sync::atomic::AtomicBool,
        /// 模拟点击「设置」后真正进入另一个页面。
        navigate: bool,
        no_input_focus: bool,
        /// 模拟持续刷新的页面：同一控件位置不变，文字变了（抖音的点赞数、时间）。
        text_drift: std::sync::atomic::AtomicBool,
        /// 模拟容器被整体重建：全屏容器的边界变了，里面的小控件没变。
        container_drift: std::sync::atomic::AtomicBool,
        /// 模拟搜索网格重排：同一标题的控件边界整体微移（列表刷新/换行）。
        shift: std::sync::atomic::AtomicBool,
        actions: std::sync::Mutex<Vec<Action>>,
    }

    impl Phone for FakePhone {
        fn app_environment<'a>(
            &'a self,
            _: &'a str,
        ) -> BoxFut<'a, Option<loop_device::device::AppEnvironment>> {
            Box::pin(async {
                Some(loop_device::device::AppEnvironment {
                    version: "1.2.3".into(),
                    locale: "zh-CN".into(),
                })
            })
        }

        fn serial(&self) -> &str {
            "fixture"
        }

        fn observe(&self, mode: ObserveMode) -> BoxFut<'_, Observation> {
            Box::pin(async move {
                if matches!(mode, ObserveMode::Tree) {
                    self.tree_reads.fetch_add(1, Ordering::Relaxed);
                    if self.slow_tree {
                        tokio::time::sleep(Duration::from_secs(2)).await;
                    }
                } else {
                    self.full_reads.fetch_add(1, Ordering::Relaxed);
                }
                if self.search_home {
                    let (activity, content) = if self.changed.load(Ordering::Relaxed) {
                        (
                            ".GlobalSearchActivity",
                            r#"class="android.widget.EditText" focused="true""#,
                        )
                    } else {
                        (".IndexActivityV2", r#"text="搜索" clickable="true""#)
                    };
                    return Observation {
                        foreground: Some(format!("com.xingin.xhs/{activity}")),
                        tree: Some(UiTree::parse(&format!(r#"<hierarchy><node class="android.widget.FrameLayout" package="com.xingin.xhs" bounds="[0,0][1080,2400]"><node package="com.xingin.xhs" {content} bounds="[110,10][200,100]"/></node></hierarchy>"#)).unwrap()),
                        screenshot: Some(b"\x89PNG\r\n\x1a\n\0\0\0\x0dIHDR\0\0\x04\x38\0\0\x09\x60".to_vec()),
                        ..Default::default()
                    };
                }
                let page = if self.navigate && self.changed.load(Ordering::Relaxed) {
                    "账号与安全"
                } else {
                    "设置"
                };
                let activity = if self.changed.load(Ordering::Relaxed) {
                    ".Other"
                } else {
                    ".Main"
                };
                let label = if self.text_drift.load(Ordering::Relaxed) {
                    "发送中"
                } else {
                    "发送"
                };
                let h = if self.container_drift.load(Ordering::Relaxed) {
                    2410
                } else {
                    2400
                };
                let sx = if self.shift.load(Ordering::Relaxed) {
                    2
                } else {
                    0
                };
                let focused = !self.no_input_focus;
                let deleted = self.actions.lock().unwrap().iter().any(|a| {
                    matches!(
                        a,
                        Action::Key { code: KEY_DEL } | Action::DeleteCharacters { .. }
                    )
                });
                let editor = if deleted { "" } else { "旧词" };
                Observation {
                    foreground: Some(format!("com.example/{activity}")),
                    tree: Some(UiTree::parse(&format!(r#"<hierarchy><node class="android.widget.FrameLayout" package="com.example" bounds="[0,0][1080,{h}]"><node text="{label}" package="com.example" clickable="true" bounds="[10,10][100,100]"/><node text="{page}" package="com.example" clickable="true" bounds="[{},{}][{},{}]"/><node text="{editor}" class="android.widget.EditText" package="com.example" focused="{focused}" clickable="true" bounds="[0,2100][1080,2200]"/></node></hierarchy>"#, 110 + sx, 10 + sx, 200 + sx, 100 + sx)).unwrap()),
                    screenshot: Some(b"\x89PNG\r\n\x1a\n\0\0\0\x0dIHDR\0\0\x04\x38\0\0\x09\x60".to_vec()),
                    ..Default::default()
                }
            })
        }

        fn act<'a>(&'a self, action: &'a Action) -> BoxFut<'a, Result<ActResult>> {
            if self.navigate && matches!(action, Action::Tap { x: 155, y: 55 }) {
                self.changed.store(true, Ordering::Relaxed);
            }
            self.calls.fetch_add(1, Ordering::Relaxed);
            self.actions.lock().unwrap().push(action.clone());
            Box::pin(async {
                anyhow::ensure!(!self.disconnect, "device offline after dispatch");
                Ok(ActResult {
                    ms: 1,
                    via: None,
                    first_change_ms: None,
                    control: None,
                })
            })
        }
    }

    #[tokio::test]
    #[ignore = "需要 LOOP_ENGINE_ROOT 指向本地 engine/ 与 Node，模拟手机"]
    async fn offline_idle_exploration_records_only_an_unverified_route() -> Result<()> {
        let root = std::path::PathBuf::from(
            std::env::var_os("LOOP_ENGINE_ROOT").context("缺少 LOOP_ENGINE_ROOT")?,
        );
        let dir = TestDir::new();
        let part = crate::idle::Partition {
            scope: "test".into(),
            phone_id: "fixture".into(),
            app: "com.xingin.xhs".into(),
            dir: dir.0.join("data"),
        };
        std::fs::create_dir(&part.dir)?;
        crate::idle::write_scope_manifest(&part.dir, &part.phone_id, &part.app, &[])?;
        let phone = FakePhone {
            search_home: true,
            navigate: true,
            ..Default::default()
        };
        let stop = Takeover::default();
        stop.take();
        assert!(
            android::explore_search(&phone, stop, &root, &dir.0, &part)
                .await
                .is_err()
        );
        assert_eq!(phone.calls.load(Ordering::Relaxed), 0);
        let id = android::explore_search(&phone, Takeover::default(), &root, &dir.0, &part).await?;
        assert_eq!(phone.calls.load(Ordering::Relaxed), 1);
        let result =
            knowledge_inventory(&root, &part.dir, "fixture", &part.app, "1.2.3", "zh-CN").await?;
        let skill = &result["skills"][0];
        assert_eq!(skill["source"], "exploration");
        assert_eq!(skill["verified"], false);
        assert_eq!(skill["id"], id);
        assert!(!part.dir.join("trajectory").exists());
        let trial = LocalTrial {
            skill_id: id.clone(),
            playbook_id: id,
            version: skill["version"].as_str().unwrap().into(),
        };
        let phone = FakePhone {
            search_home: true,
            navigate: true,
            ..Default::default()
        };
        let out = TestDir::new();
        let report = verify_local_skill(
            &phone,
            Takeover::default(),
            &root,
            &out.0,
            &part,
            &trial,
            Duration::from_secs(15),
        )
        .await?;
        assert_eq!(report["reuseFeedback"]["recorded"], "success", "{report}");
        assert_eq!(phone.calls.load(Ordering::Relaxed), 1);
        Ok(())
    }

    #[tokio::test]
    async fn engine_approved_button_is_not_reclassified_by_host() -> Result<()> {
        for read_only in [false, true] {
            let dir = TestDir::new();
            let phone =
                crate::gateway::tests::FakePhone::new(&[crate::gateway::tests::screen(&[(
                    "提交",
                    "",
                    [50, 150, 150, 250],
                    true,
                )])]);
            phone.focus("com.xingin.xhs/.Main");
            *phone.screenshot.lock().unwrap() =
                Some(b"\x89PNG\r\n\x1a\n\0\0\0\x0dIHDR\0\0\x04\x38\0\0\x07\x80".to_vec());
            let mut bridge = ShadowDevice::make(
                phone,
                Takeover::default(),
                "r1".into(),
                &dir.0.join("audit"),
                read_only,
            )?;
            bridge.policy = Some(ShadowPolicy::batch("com.xingin.xhs"));
            bridge
                .request("device.observe", &json!({"deviceId":"fake","mode":"both"}))
                .await?;
            let tap = json!({"deviceId":"fake","runId":"r1","actionId":"a1","action":{"kind":"tap","x":100,"y":200}});
            let result = bridge.request("device.act", &tap).await?;
            assert_eq!(result["ok"], !read_only, "{result}");
            assert_eq!(bridge.request("device.act", &tap).await?, result);
            assert_eq!(
                bridge.gateway.phone_ref().actions.lock().unwrap().len(),
                usize::from(!read_only)
            );
        }
        Ok(())
    }

    #[tokio::test]
    async fn live_close_and_search_are_navigation_not_commits() -> Result<()> {
        let dir = TestDir::new();
        let live = r#"<hierarchy><node package="com.xingin.xhs" clickable="true" bounds="[0,0][1440,2560]">
            <node class="android.widget.RelativeLayout" content-desc="点赞" bounds="[0,0][1440,2560]"/>
            <node package="com.xingin.xhs" clickable="true" content-desc="关闭" bounds="[24,114][96,186]"/>
            <node package="com.xingin.xhs" clickable="true" text="关注" bounds="[601,114][721,186]"/>
        </node></hierarchy>"#;
        let phone = crate::gateway::tests::FakePhone::new(&[live.into()]);
        phone.focus("com.xingin.xhs/.AlphaAudienceActivityV2");
        *phone.screenshot.lock().unwrap() =
            Some(b"\x89PNG\r\n\x1a\n\0\0\0\x0dIHDR\0\0\x05\xa0\0\0\x0a\x00".to_vec());
        let mut bridge = ShadowDevice::make(
            phone,
            Takeover::default(),
            "r1".into(),
            &dir.0.join("audit"),
            true,
        )?;
        bridge.policy = Some(ShadowPolicy::batch("com.xingin.xhs"));
        // 只读桥接仍按坐标守护提交点；可写桥接不再有这道按钮审批。
        for (id, action, expected) in [
            ("background", json!({"kind":"tap","x":400,"y":500}), false),
            ("follow", json!({"kind":"tap","x":660,"y":150}), false),
            ("close", json!({"kind":"tap","x":60,"y":150}), true),
            ("back", json!({"kind":"back"}), true),
            ("unapproved", json!({"kind":"tap","x":100,"y":200}), false),
            ("unlike", json!({"kind":"tap","x":100,"y":200}), false),
            ("search", json!({"kind":"key","key":"ENTER"}), true),
            ("send", json!({"kind":"key","key":"ENTER"}), false),
        ] {
            if matches!(id, "unapproved" | "unlike") {
                let desc = if id == "unlike" {
                    "已点赞"
                } else {
                    "点赞 8"
                };
                bridge
                    .gateway
                    .phone_ref()
                    .show(crate::gateway::tests::screen(&[(
                        "",
                        desc,
                        [50, 150, 150, 250],
                        true,
                    )]));
            }
            if id == "search" {
                bridge
                    .gateway
                    .phone_ref()
                    .focus("com.xingin.xhs/.GlobalSearchActivity");
                bridge.gateway.phone_ref().show(r#"<hierarchy><node class="android.widget.EditText" package="com.xingin.xhs" focused="true" bounds="[0,10][500,90]"/></hierarchy>"#.into());
            } else if id == "send" {
                bridge
                    .gateway
                    .phone_ref()
                    .focus("com.xingin.xhs/.ChatActivity");
            }
            bridge
                .request("device.observe", &json!({"deviceId":"fake","mode":"both"}))
                .await?;
            let result = bridge
                .request(
                    "device.act",
                    &json!({"deviceId":"fake","runId":"r1","actionId":id,"action":action}),
                )
                .await?;
            assert_eq!(result["ok"], expected, "{id}: {result}");
            if id == "follow" {
                assert_eq!(result["blocked"]["word"], "关注");
                assert_eq!(result["blocked"]["reason"], "commit_denied");
            }
        }
        Ok(())
    }

    #[tokio::test]
    async fn profile_follow_is_blocked_on_the_host_even_for_a_coordinate_only_tap() {
        let dir = TestDir::new();
        let audit = dir.0.join("audit.jsonl");
        let phone = crate::gateway::tests::FakePhone::new(&[crate::gateway::tests::screen(&[
            ("", "关注按钮", [800, 520, 1040, 604], false),
            ("用户头像", "", [10, 500, 150, 640], true),
        ])]);
        phone.focus("com.xingin.xhs");
        *phone.screenshot.lock().unwrap() =
            Some(b"\x89PNG\r\n\x1a\n\0\0\0\x0dIHDR\0\0\x04\x38\0\0\x07\x80".to_vec());
        let mut bridge =
            ShadowDevice::new(phone, Takeover::default(), "r1".into(), &audit).unwrap();
        bridge.policy = Some(ShadowPolicy::batch("com.xingin.xhs"));
        let observe = json!({"deviceId":"fake", "mode":"both"});
        bridge.request("device.observe", &observe).await.unwrap();
        let tap = json!({"deviceId":"fake", "runId":"r1", "actionId":"follow", "action":{"kind":"tap","x":920,"y":562}});
        let result = bridge.request("device.act", &tap).await.unwrap();
        assert_eq!(result["blocked"]["reason"], "commit_denied", "{result}");
        assert!(
            bridge
                .gateway
                .phone_ref()
                .actions
                .lock()
                .unwrap()
                .is_empty()
        );
        bridge.request("device.observe", &observe).await.unwrap();
        let avatar = json!({"deviceId":"fake", "runId":"r1", "actionId":"avatar", "action":{"kind":"tap","x":80,"y":562}});
        assert_eq!(
            bridge.request("device.act", &avatar).await.unwrap()["ok"],
            true
        );
        assert_eq!(bridge.gateway.phone_ref().actions.lock().unwrap().len(), 1);
    }

    #[tokio::test]
    async fn chat_actions_stay_in_the_original_run() {
        let dir = TestDir::new();
        let mut device = ShadowDevice::make(
            FakePhone::default(),
            Takeover::default(),
            "chat-1".into(),
            &dir.0.join("audit.jsonl"),
            false,
        )
        .unwrap();
        device
            .request(
                "device.observe",
                &json!({"deviceId":"fixture","mode":"both"}),
            )
            .await
            .unwrap();
        let mut request =
            json!({"deviceId":"fixture","runId":"chat-1","actionId":"a1","action":{"kind":"back"}});
        device.request("device.act", &request).await.unwrap();
        for other in ["chat-1-submit", "chat-2"] {
            request["runId"] = json!(other);
            assert!(device.request("device.act", &request).await.is_err());
        }
    }

    #[tokio::test]
    async fn shadow_device_checks_host_floor_and_does_not_repeat_an_action() {
        let dir = TestDir::new();
        let mut bridge = ShadowDevice::new(
            FakePhone::default(),
            Takeover::default(),
            "r1".into(),
            &dir.0.join("audit.jsonl"),
        )
        .unwrap();
        let observe = json!({"deviceId":"fixture", "mode":"both"});
        let act = |id, action| json!({"deviceId":"fixture", "runId":"r1", "actionId":id, "action":action});
        assert!(
            bridge
                .request(
                    "device.observe",
                    &json!({"deviceId":"other", "mode":"both"})
                )
                .await
                .is_err()
        );
        let tap = act("blocked", json!({"kind":"tap", "x":50, "y":50}));
        assert_eq!(
            bridge.request("device.act", &tap).await.unwrap()["ok"],
            false
        );
        bridge.request("device.observe", &observe).await.unwrap();
        let tap = act("submit", json!({"kind":"tap", "x":50, "y":50}));
        let result = bridge.request("device.act", &tap).await.unwrap();
        assert_eq!(result["blocked"]["reason"], "commit_denied");
        assert_eq!(bridge.gateway.phone_ref().calls.load(Ordering::Relaxed), 0);
        bridge.request("device.observe", &observe).await.unwrap();
        let tap = act(
            "settings",
            json!({"kind":"tap", "target":{"bounds":[110,10,200,100]}}),
        );
        let result = bridge.request("device.act", &tap).await.unwrap();
        assert_eq!(result["ok"], true);
        assert_eq!(bridge.request("device.act", &tap).await.unwrap(), result);
        assert!(
            bridge
                .request("device.act", &act("settings", json!({"kind":"back"})))
                .await
                .is_err()
        );
        assert_eq!(bridge.gateway.phone_ref().calls.load(Ordering::Relaxed), 1);
        let text = std::fs::read_to_string(dir.0.join("audit.jsonl")).unwrap();
        let entries: Vec<Value> = text
            .lines()
            .map(|line| serde_json::from_str(line).unwrap())
            .collect();
        assert_eq!(entries.len(), 6); // 重复动作和冲突请求不产生新的派发记录。
        assert_eq!(entries[3]["phase"], "blocked");
        assert_eq!(entries[3]["reason"], "commit_denied");
        assert_eq!(entries[5]["phase"], "succeeded");
        // 每次点按的目标、人工关口与提交检查共用一次派发前新读树。
        assert_eq!(
            bridge
                .gateway
                .phone_ref()
                .full_reads
                .load(Ordering::Relaxed),
            2
        );
        assert_eq!(
            bridge
                .gateway
                .phone_ref()
                .tree_reads
                .load(Ordering::Relaxed),
            2
        );
        assert!(result["preflightMs"].is_u64());
        assert!(result["dispatchAtMs"].is_u64());
    }

    #[tokio::test]
    async fn streamed_candidate_only_reads_and_is_consumed_by_a_matching_dispatch() -> Result<()> {
        let dir = TestDir::new();
        let mut device = ShadowDevice::new(
            FakePhone::default(),
            Takeover::default(),
            "r1".into(),
            &dir.0.join("audit"),
        )?;
        let read = json!({"deviceId":"fixture","mode":"both"});
        let mut tap = json!({"deviceId":"fixture", "runId":"r1", "actionId":"a",
            "action":{"kind":"tap", "target":{"text":"设置", "bounds":[110,10,200,100]}}});
        device.request("device.observe", &read).await?;
        assert_eq!(
            device.request("device.prepareTap", &tap).await?["prepared"],
            true
        );
        assert!(device.actions.is_empty());
        assert_eq!(device.gateway.phone_ref().calls.load(Ordering::Relaxed), 0);
        assert_eq!(device.request("device.act", &tap).await?["ok"], true);
        assert_eq!(
            device
                .gateway
                .phone_ref()
                .tree_reads
                .load(Ordering::Relaxed),
            1
        );
        device.request("device.observe", &read).await?;
        device.request("device.prepareTap", &tap).await?;
        tap["actionId"] = json!("b");
        tap["action"]["target"] = json!({"text":"发送", "bounds":[10,10,100,100]});
        assert_eq!(
            device.request("device.act", &tap).await?["blocked"]["reason"],
            "commit_denied"
        );
        assert_eq!(
            device
                .gateway
                .phone_ref()
                .tree_reads
                .load(Ordering::Relaxed),
            3
        );
        assert_eq!(device.gateway.phone_ref().calls.load(Ordering::Relaxed), 1);
        Ok(())
    }

    #[tokio::test]
    async fn search_submit_rechecks_the_editor_even_if_the_button_is_unchanged() -> Result<()> {
        let dir = TestDir::new();
        let mut device = ShadowDevice::new(
            FakePhone::default(),
            Takeover::default(),
            "r1".into(),
            &dir.0.join("audit"),
        )?;
        device
            .request(
                "device.observe",
                &json!({"deviceId":"fixture","mode":"both"}),
            )
            .await?;
        device
            .gateway
            .phone_ref()
            .actions
            .lock()
            .unwrap()
            .push(Action::Key { code: KEY_DEL });
        let result = device
            .request(
                "device.act",
                &json!({"deviceId":"fixture","runId":"r1","actionId":"a",
            "action":{"kind":"tap","target":{"bounds":[110,10,200,100]},"searchSubmit":true}}),
            )
            .await?;
        assert_eq!(result["errorCode"], "text_focus_lost");
        assert_eq!(device.gateway.phone_ref().calls.load(Ordering::Relaxed), 0);
        Ok(())
    }

    #[tokio::test]
    async fn handback_invalidates_a_previously_planned_tap() -> Result<()> {
        let dir = TestDir::new();
        let takeover = Takeover::default();
        let mut device = ShadowDevice::new(
            FakePhone::default(),
            takeover.clone(),
            "r1".into(),
            &dir.0.join("audit"),
        )?;
        device
            .request(
                "device.observe",
                &json!({"deviceId":"fixture","mode":"both"}),
            )
            .await?;
        takeover.take();
        takeover.release();
        let result = device
            .request(
                "device.act",
                &json!({"deviceId":"fixture", "runId":"r1", "actionId":"a",
            "action":{"kind":"tap", "x":155,"y":55}}),
            )
            .await?;
        assert_eq!(result["blocked"]["reason"], "takeover");
        assert_eq!(device.gateway.phone_ref().calls.load(Ordering::Relaxed), 0);
        Ok(())
    }

    #[tokio::test]
    async fn shadow_tap_refuses_a_changed_foreground_even_with_identical_tree() {
        let dir = TestDir::new();
        let path = dir.0.join("audit.jsonl");
        let mut bridge = ShadowDevice::new(
            FakePhone::default(),
            Takeover::default(),
            "r1".into(),
            &path,
        )
        .unwrap();
        bridge
            .request(
                "device.observe",
                &json!({"deviceId":"fixture","mode":"both"}),
            )
            .await
            .unwrap();
        bridge
            .gateway
            .phone_ref()
            .changed
            .store(true, Ordering::Relaxed);
        let result = bridge.request("device.act", &json!({"deviceId":"fixture","runId":"r1","actionId":"tap","action":{"kind":"tap","x":150,"y":50}})).await.unwrap();
        assert_eq!(result["ok"], false);
        assert_eq!(bridge.gateway.phone_ref().calls.load(Ordering::Relaxed), 0);
        assert!(
            std::fs::read_to_string(path)
                .unwrap()
                .contains("page_changed")
        );
    }

    #[tokio::test]
    async fn locator_requires_unique_live_target_and_preserves_dispatch_identity() -> Result<()> {
        let dir = TestDir::new();
        let node = r#"<node text="选项" package="com.demo.app" resource-id="app:id/more" clickable="true" long-clickable="true" bounds="[10,100][100,160]"/>"#;
        let frame = |body: &str| format!("<hierarchy>{body}</hierarchy>");
        let phone = crate::gateway::tests::FakePhone::new(&[frame(node)]);
        phone.focus("com.demo.app/.Main");
        *phone.screenshot.lock().unwrap() =
            Some(b"\x89PNG\r\n\x1a\n\0\0\0\x0dIHDR\0\0\x04\x38\0\0\x07\x80".to_vec());
        let mut bridge = ShadowDevice::make(
            phone,
            Takeover::default(),
            "r1".into(),
            &dir.0.join("audit"),
            false,
        )?;
        bridge.policy = Some(ShadowPolicy::delegated());
        for (i, changed) in [
            node.replace("选项", "发送"),
            node.replace("more", "other"),
            node.replace("<node ", r#"<node enabled="false" "#),
            node.replace("long-clickable=\"true", "long-clickable=\"false"),
            format!("{node}{}", node.replace("100][100,160", "200][100,260")),
            node.to_string(),
        ]
        .iter()
        .enumerate()
        {
            *bridge.gateway.phone_ref().current.lock().unwrap() = frame(node);
            bridge
                .request("device.observe", &json!({"deviceId":"fake","mode":"both"}))
                .await?;
            *bridge.gateway.phone_ref().current.lock().unwrap() = frame(changed);
            let params = json!({"deviceId":"fake", "runId":"r1", "actionId":i.to_string(), "action":{
                "kind":"longPress", "target":{"text":"选项", "resource_id":"app:id/more",
                    "locator":{"resource_id":"app:id/more"}, "bounds":[10,100,100,160]}}});
            let result = bridge.request("device.act", &params).await?;
            assert_eq!(result, bridge.request("device.act", &params).await?);
            if changed == node {
                assert_eq!(result["ok"], true, "{result}");
            } else {
                assert_eq!(result["errorCode"], "element_stale", "{result}");
            }
        }
        let actions = bridge.gateway.phone_ref().actions.lock().unwrap();
        assert!(matches!(
            actions.as_slice(),
            [Action::LongPress {
                x: 55,
                y: 130,
                ms: Some(650)
            }]
        ));
        Ok(())
    }

    #[tokio::test]
    async fn shadow_tap_allows_a_relabelled_control_at_the_same_place() {
        // 真机：抖音首页的点赞数、时间每帧都在变，右下角/右上角同一个按钮不能因此被判成页面已变。
        let dir = TestDir::new();
        let path = dir.0.join("audit.jsonl");
        let mut bridge = ShadowDevice::new(
            FakePhone::default(),
            Takeover::default(),
            "r1".into(),
            &path,
        )
        .unwrap();
        bridge
            .request(
                "device.observe",
                &json!({"deviceId":"fixture","mode":"both"}),
            )
            .await
            .unwrap();
        bridge
            .gateway
            .phone_ref()
            .text_drift
            .store(true, Ordering::Relaxed);
        let result = bridge.request("device.act", &json!({"deviceId":"fixture","runId":"r1","actionId":"tap","action":{"kind":"tap","x":55,"y":55}})).await.unwrap();
        assert_eq!(result["ok"], true, "{result}");
        assert_eq!(bridge.gateway.phone_ref().calls.load(Ordering::Relaxed), 1);
    }

    #[tokio::test]
    async fn shadow_tap_allows_the_same_title_after_a_grid_reflow() {
        // 真机：搜索结果网格重排后，卡片标题没变，点击不该被判成 page_changed（否则点不进笔记详情）。
        let dir = TestDir::new();
        let path = dir.0.join("audit.jsonl");
        let mut bridge = ShadowDevice::new(
            FakePhone::default(),
            Takeover::default(),
            "r1".into(),
            &path,
        )
        .unwrap();
        bridge
            .request(
                "device.observe",
                &json!({"deviceId":"fixture","mode":"both"}),
            )
            .await
            .unwrap();
        bridge
            .gateway
            .phone_ref()
            .shift
            .store(true, Ordering::Relaxed);
        let result = bridge.request("device.act", &json!({"deviceId":"fixture","runId":"r1","actionId":"tap","action":{"kind":"tap","x":155,"y":55}})).await.unwrap();
        assert_eq!(result["ok"], true, "{result}");
        assert_eq!(bridge.gateway.phone_ref().calls.load(Ordering::Relaxed), 1);
    }

    #[tokio::test]
    async fn shadow_tap_ignores_a_rebuilt_container_at_the_same_place() {
        // 真机：抖音顶部栏、视频层这类全屏容器会被整体重建（bounds 微变），
        // 点击同一位置的小控件不该因此被判成 page_changed。
        let dir = TestDir::new();
        let path = dir.0.join("audit.jsonl");
        let mut bridge = ShadowDevice::new(
            FakePhone::default(),
            Takeover::default(),
            "r1".into(),
            &path,
        )
        .unwrap();
        bridge
            .request(
                "device.observe",
                &json!({"deviceId":"fixture","mode":"both"}),
            )
            .await
            .unwrap();
        bridge
            .gateway
            .phone_ref()
            .container_drift
            .store(true, Ordering::Relaxed);
        // 点「设置」而不是「发送」：「发送」会被宿主提交底线拦下，与本次要验的判定无关。
        let result = bridge.request("device.act", &json!({"deviceId":"fixture","runId":"r1","actionId":"tap","action":{"kind":"tap","x":155,"y":55}})).await.unwrap();
        assert_eq!(result["ok"], true, "{result}");
    }

    #[tokio::test]
    #[ignore = "LOOP_LATENCY_PHONE selects an idle test phone. Reads its current screen locally."]
    async fn device_tree_frame_latency() -> Result<()> {
        let serial = std::env::var("LOOP_LATENCY_PHONE")?;
        let jar =
            Path::new(env!("CARGO_MANIFEST_DIR")).join("../../src-tauri/resources/scrcpy-server");
        let phone = Device::new(&serial, loop_device::scrcpy::SessionManager::new(jar));
        let dir = TestDir::new();
        let mut device = ShadowDevice::new(
            single_dispatch(phone),
            Takeover::default(),
            "measure".into(),
            &dir.0.join("audit"),
        )?;
        let full = device
            .request("device.observe", &json!({"deviceId":serial,"mode":"both"}))
            .await?;
        let package = full["package"].as_str().context("no foreground")?;
        let mut samples = Vec::new();
        for _ in 0..5 {
            let start = std::time::Instant::now();
            let tree = device
                .request("device.observe", &json!({"deviceId":serial,"mode":"tree"}))
                .await?;
            samples.push(start.elapsed().as_millis());
            anyhow::ensure!(
                tree["pngB64"].is_null(),
                "tree request fell back to screenshot"
            );
            assert_eq!(tree["screen"], full["screen"]);
            assert_eq!(tree["package"], package);
        }
        let wait = device
            .request(
                "device.waitUntil",
                &json!({"deviceId":serial,"runId":"measure",
            "timeoutMs":5000,"condition":{"kind":"package","value":package},"returnFrame":true}),
            )
            .await?;
        assert_eq!(wait["status"], "matched");
        assert_eq!(wait["observation"]["screen"], full["screen"]);
        samples.sort_unstable();
        eprintln!(
            "display={} cold={} warm_tree_ms={samples:?} wait_ms={}",
            full["screen"], full["timings"], wait["ms"]
        );
        loop_device::reader::stop(&serial).await;
        Ok(())
    }

    #[tokio::test]
    async fn wait_returns_fresh_tree_with_display_geometry_only_when_requested() -> Result<()> {
        let dir = TestDir::new();
        let xml = r#"<hierarchy display-width="1080" display-height="1920" rotation="1" window-id="42"><node package="com.demo" text="就绪" bounds="[0,0][90,40]"/></hierarchy>"#;
        let phone = crate::gateway::tests::FakePhone::new(&[xml.to_owned()]);
        phone.focus("com.demo/.Main");
        let mut device = ShadowDevice::new(
            phone,
            Takeover::default(),
            "r1".into(),
            &dir.0.join("audit"),
        )?;
        let request = json!({"deviceId":"fake", "runId":"r1", "timeoutMs":1000,
            "condition":{"kind":"text", "value":"就绪"}, "returnFrame":true});
        let result = device.request("device.waitUntil", &request).await?;
        assert_eq!(result["status"], "matched");
        assert_eq!(
            result["observation"]["screen"],
            json!({"width":1080,"height":1920})
        );
        assert_eq!(result["observation"]["windowId"], 42);
        assert_eq!(result["observation"]["treeXml"], xml);
        assert!(result["observation"]["pngB64"].is_null());
        assert_eq!(
            screen_dims(device.last_frame.as_ref().unwrap()),
            Some((1080, 1920))
        );
        device.gateway.phone_ref().focus("com.other/.Main");
        let result = device.request("device.waitUntil", &request).await?;
        assert_eq!(result["status"], "tree_unavailable");
        assert!(device.last_frame.is_none());
        Ok(())
    }

    #[tokio::test]
    async fn launch_wait_requires_both_focus_and_tree_on_the_requested_app() -> Result<()> {
        let dir = TestDir::new();
        let tree = |pkg: &str| {
            format!(
                r#"<hierarchy display-width="720" display-height="1280"><node package="{pkg}" bounds="[0,0][720,1280]"/></hierarchy>"#
            )
        };
        let phone = crate::gateway::tests::FakePhone::new(&[tree("com.android.launcher3")]);
        phone.focus("com.android.launcher3/.Home");
        let mut device = ShadowDevice::new(
            &phone,
            Takeover::default(),
            "launch".into(),
            &dir.0.join("audit"),
        )?;
        device.policy = Some(ShadowPolicy::batch("com.example"));
        let request = json!({"deviceId":"fake","runId":"launch","timeoutMs":2000,"returnFrame":true,
            "condition":{"kind":"package","value":"com.example"}});
        let load = async {
            tokio::time::sleep(Duration::from_millis(60)).await;
            phone.focus("com.example/.Main");
            tokio::time::sleep(Duration::from_millis(300)).await;
            phone.show(tree("com.example"));
        };
        let (result, _) = tokio::join!(device.request("device.waitUntil", &request), load);
        let result = result?;
        assert_eq!(result["status"], "matched");
        assert_eq!(result["observation"]["treeXml"], tree("com.example"));
        phone.focus("com.other/.Main");
        assert_eq!(
            device.request("device.waitUntil", &request).await?["status"],
            "outside_target_app"
        );
        assert!(phone.actions.lock().unwrap().is_empty());
        Ok(())
    }

    #[tokio::test]
    async fn wait_until_uses_tree_only_and_invalidates_prior_frame() -> Result<()> {
        let dir = TestDir::new();
        let takeover = Takeover::default();
        let mut device = ShadowDevice::new(
            FakePhone::default(),
            takeover.clone(),
            "r1".into(),
            &dir.0.join("audit"),
        )?;
        device
            .request(
                "device.observe",
                &json!({"deviceId":"fixture","mode":"both"}),
            )
            .await?;
        let request = |condition| json!({"deviceId":"fixture","runId":"r1","timeoutMs":1000,"condition":condition});
        for condition in [
            json!({"kind":"text","value":"设置"}),
            json!({"kind":"text","value":"加载","gone":true}),
            json!({"kind":"package","value":"com.example"}),
            json!({"kind":"activity","value":".Main"}),
            json!({"kind":"input_focused"}),
        ] {
            let result = device
                .request("device.waitUntil", &request(condition))
                .await?;
            assert_eq!(result["status"], "matched", "{result}");
            assert_eq!(result["polls"], 1);
        }
        let stable = request(json!({"kind":"stable"}));
        let result = device.request("device.waitUntil", &stable).await?;
        assert_eq!(result["polls"], 2);
        assert_eq!(result["status"], "matched");
        assert!(device.last_frame.is_none());
        assert_eq!(
            device
                .gateway
                .phone_ref()
                .full_reads
                .load(Ordering::Relaxed),
            1
        );
        assert_eq!(
            device
                .gateway
                .phone_ref()
                .tree_reads
                .load(Ordering::Relaxed),
            7
        );
        takeover.take();
        let result = device.request("device.waitUntil", &stable).await?;
        assert_eq!(result["status"], "takeover");
        assert_eq!(device.gateway.phone_ref().calls.load(Ordering::Relaxed), 0);
        Ok(())
    }

    #[tokio::test]
    async fn wait_until_uses_first_valid_list_and_rejects_wrong_window() -> Result<()> {
        use crate::gateway::tests::FakePhone as ListPhone;
        let dir = TestDir::new();
        let list = |label: &str| {
            format!(
                r#"<hierarchy><node package="com.example" scrollable="true" bounds="[0,0][720,1280]">
            <node package="com.example" resource-id="com.example:id/item" text="{label}" bounds="[20,40][300,90]"/>
        </node></hierarchy>"#
            )
        };
        let phone = ListPhone::new(&[list("加载中")]);
        phone.focus("com.example/.Main");
        let mut device = ShadowDevice::new(
            &phone,
            Takeover::default(),
            "wait".into(),
            &dir.0.join("audit"),
        )?;
        let request = |condition| json!({"deviceId":"fake","runId":"wait","timeoutMs":1500,"condition":condition});
        let update = request(json!({"kind":"list_updated"}));
        let cancelled = tokio::time::timeout(
            Duration::from_millis(40),
            device.request("device.waitUntil", &update),
        )
        .await;
        assert!(cancelled.is_err());
        let change = async {
            tokio::time::sleep(Duration::from_millis(320)).await;
            phone.show(list("新商品"));
        };
        let (result, _) = tokio::join!(device.request("device.waitUntil", &update), change);
        let result = result?;
        assert_eq!(result["status"], "matched", "{result}");
        assert!(result["polls"].as_u64().unwrap() >= 2);
        let id = request(json!({"kind":"id","value":"item"}));
        assert_eq!(
            device.request("device.waitUntil", &id).await?["status"],
            "matched"
        );
        device.gateway.phone_ref().focus("other.app/.Main");
        let gone = request(json!({"kind":"id","value":"other","gone":true}));
        assert_eq!(
            device.request("device.waitUntil", &gone).await?["status"],
            "tree_unavailable"
        );
        assert!(
            device
                .gateway
                .phone_ref()
                .actions
                .lock()
                .unwrap()
                .is_empty()
        );
        Ok(())
    }

    #[tokio::test]
    async fn takeover_interrupts_a_pending_tree_read() -> Result<()> {
        let dir = TestDir::new();
        let phone = FakePhone {
            slow_tree: true,
            ..Default::default()
        };
        let takeover = Takeover::default();
        let mut device =
            ShadowDevice::new(phone, takeover.clone(), "r1".into(), &dir.0.join("audit"))?;
        let request = json!({"deviceId":"fixture","runId":"r1","timeoutMs":5000,
            "condition":{"kind":"id","value":"loader","gone":true}});
        let interrupt = async {
            tokio::time::sleep(Duration::from_millis(10)).await;
            takeover.take();
            takeover.release();
        };
        let (result, _) = tokio::join!(device.request("device.waitUntil", &request), interrupt);
        assert_eq!(result?["status"], "takeover");
        Ok(())
    }

    #[tokio::test]
    async fn wait_until_bounds_slow_reads_and_never_interprets_failure_as_gone() -> Result<()> {
        let dir = TestDir::new();
        let phone = FakePhone {
            slow_tree: true,
            ..Default::default()
        };
        let mut device = ShadowDevice::new(
            phone,
            Takeover::default(),
            "r1".into(),
            &dir.0.join("audit"),
        )?;
        let mut request = json!({"deviceId":"fixture","runId":"r1","timeoutMs":20,
            "condition":{"kind":"id","value":"loader","gone":true}});
        let result = device.request("device.waitUntil", &request).await?;
        assert_eq!(result["status"], "tree_timeout");
        request["timeoutMs"] = json!(10001);
        assert!(device.request("device.waitUntil", &request).await.is_err());
        assert_eq!(
            device
                .gateway
                .phone_ref()
                .tree_reads
                .load(Ordering::Relaxed),
            1
        );
        Ok(())
    }

    #[tokio::test]
    async fn shadow_disconnect_leaves_durable_unknown_and_never_dispatches_again() {
        let dir = TestDir::new();
        let path = dir.0.join("audit.jsonl");
        let mut bridge = ShadowDevice::new(
            FakePhone {
                disconnect: true,
                ..Default::default()
            },
            Takeover::default(),
            "r1".into(),
            &path,
        )
        .unwrap();
        let observe = json!({"deviceId":"fixture", "mode":"both"});
        let act = |id| json!({"deviceId":"fixture", "runId":"r1", "actionId":id, "action":{"kind":"back","ignored":"private-fixture"}});
        bridge.request("device.observe", &observe).await.unwrap();
        let first = bridge.request("device.act", &act("first")).await.unwrap();
        assert_eq!(first["outcomeUnknown"], true);
        assert_eq!(first["errorCode"], "device_offline");
        assert!(first["suggestion"].as_str().unwrap().contains("核对"));
        assert_eq!(
            bridge.request("device.act", &act("first")).await.unwrap(),
            first
        );
        assert!(bridge.request("device.act", &act("second")).await.is_err());
        assert_eq!(bridge.gateway.phone_ref().calls.load(Ordering::Relaxed), 1);
        drop(bridge);
        let text = std::fs::read_to_string(path).unwrap();
        assert!(!text.contains("private-fixture"));
        let phases: Vec<Value> = text
            .lines()
            .map(|line| serde_json::from_str::<Value>(line).unwrap()["phase"].clone())
            .collect();
        assert_eq!(phases, vec!["started", "unknown"]);
    }

    #[tokio::test]
    async fn revalidation_cost_retained_on_eof_for_current_run_only() -> Result<()> {
        let dir = TestDir::new();
        let mut device = ShadowDevice::new(
            FakePhone::default(),
            Takeover::default(),
            "r1".into(),
            &dir.0.join("audit"),
        )?;
        let meter = RevalidationCost::default();
        device.revalidation_cost = Some(meter.clone());
        let replies = r#"{"jsonrpc":"2.0","id":1,"result":{"schemaVersion":1}}
{"jsonrpc":"2.0","id":2,"result":{"accepted":true,"runId":"r1"}}
{"jsonrpc":"2.0","method":"run.event","params":{"runId":"r1","event":{"type":"ModelCalled","event_id":"a","payload":{"cost":0.12}}}}
{"jsonrpc":"2.0","method":"run.event","params":{"runId":"r1","event":{"type":"ModelCalled","event_id":"a","payload":{"cost":0.12}}}}
{"jsonrpc":"2.0","method":"run.event","params":{"runId":"r1","event":{"type":"ModelCalled","event_id":"b","run_id":"other","payload":{"cost":0.3}}}}
"#;
        let result = run_stdio(
            &mut device,
            replies.as_bytes(),
            tokio::io::sink(),
            json!({}),
            json!({"runId":"r1","origin":"revalidation"}),
            Duration::from_secs(5),
            None,
        )
        .await;
        assert!(result.is_err());
        assert_eq!(meter.observed(), (0.12, false));
        Ok(())
    }

    #[tokio::test]
    async fn unknown_receipt_drains_final_events_but_never_accepts_success() -> Result<()> {
        let dir = TestDir::new();
        let phone = FakePhone {
            disconnect: true,
            ..Default::default()
        };
        let mut device = ShadowDevice::new(
            phone,
            Takeover::default(),
            "r1".into(),
            &dir.0.join("audit"),
        )?;
        let replies = r#"{"jsonrpc":"2.0","id":1,"result":{"schemaVersion":1}}
{"jsonrpc":"2.0","id":2,"result":{"accepted":true,"runId":"r1"}}
{"jsonrpc":"2.0","id":"a","method":"device.act","params":{"deviceId":"fixture","runId":"r1","actionId":"step1","action":{"kind":"back"}}}
{"jsonrpc":"2.0","method":"run.event","params":{"runId":"r1","event":{"type":"ActionExecuted","payload":{"outcome_unknown":true,"ok":false}}}}
{"jsonrpc":"2.0","method":"run.finished","params":{"runId":"r1","outcome":"success"}}
"#;
        let received = AtomicUsize::new(0);
        let events = |event: &Value| {
            if event["payload"]["outcome_unknown"] == true {
                received.fetch_add(1, Ordering::Relaxed);
            }
            Ok(())
        };
        let desktop = Desktop {
            data_dir: &dir.0,
            events: &events,
            control: tokio::sync::mpsc::unbounded_channel().1,
        };
        let result = run_stdio(
            &mut device,
            replies.as_bytes(),
            tokio::io::sink(),
            json!({}),
            json!({"runId":"r1"}),
            Duration::from_secs(5),
            Some(desktop),
        )
        .await?;
        assert_eq!(result["outcome"], "fail");
        assert_eq!(result["outcomeUnknown"], true);
        assert_eq!(received.load(Ordering::Relaxed), 1);
        Ok(())
    }

    #[tokio::test]
    async fn run_start_reports_incompatible_engine_after_successful_hello() -> Result<()> {
        let dir = TestDir::new();
        let mut device = ShadowDevice::new(
            FakePhone::default(),
            Takeover::default(),
            "r1".into(),
            &dir.0.join("audit.jsonl"),
        )?;
        let replies = r#"{"jsonrpc":"2.0","id":1,"result":{"schemaVersion":1}}
{"jsonrpc":"2.0","id":2,"error":{"code":-32603,"message":"run.start 不符合契约：allow: 缺少必填字段"}}
"#;
        let error = run_stdio(
            &mut device,
            replies.as_bytes(),
            tokio::io::sink(),
            json!({}),
            json!({"runId":"r1", "origin":"chat", "readOnly":false}),
            Duration::from_secs(5),
            None,
        )
        .await
        .unwrap_err();
        assert!(error.to_string().contains("引擎版本不兼容"), "{error}");
        Ok(())
    }

    #[tokio::test]
    async fn shadow_stdio_services_device_requests_during_run_start() {
        use tokio::io::{AsyncBufReadExt, AsyncWriteExt, BufReader, duplex, split};

        let (host, engine) = duplex(8192);
        let (host_read, host_write) = split(host);
        let (engine_read, mut engine_write) = split(engine);
        let mut lines = BufReader::new(engine_read).lines();
        let exchange = async {
            for (expected, reply) in [
                (
                    "engine.hello",
                    json!({"id":1, "result":{"schemaVersion":1}}),
                ),
                (
                    "run.start",
                    json!({"id":"look", "method":"device.observe", "params":{"deviceId":"fixture", "mode":"both"}}),
                ),
                (
                    "look",
                    json!({"id":2, "result":{"accepted":true,"runId":"r1"}}),
                ),
            ] {
                let msg: Value =
                    serde_json::from_str(&lines.next_line().await.unwrap().unwrap()).unwrap();
                if expected == "look" {
                    assert_eq!(msg["id"], expected);
                    assert_eq!(msg["result"]["screen"]["width"], 1080);
                } else {
                    assert_eq!(msg["method"], expected);
                }
                let mut reply = reply;
                reply["jsonrpc"] = json!("2.0");
                engine_write
                    .write_all(format!("{reply}\n").as_bytes())
                    .await
                    .unwrap();
            }
            let done = json!({"jsonrpc":"2.0","method":"run.finished","params":{"runId":"r1","outcome":"success"}});
            engine_write
                .write_all(format!("{done}\n").as_bytes())
                .await
                .unwrap();
        };
        let dir = TestDir::new();
        let audit_path = dir.0.join("audit.jsonl");
        let mut device = ShadowDevice::new(
            FakePhone::default(),
            Takeover::default(),
            "r1".into(),
            &audit_path,
        )
        .unwrap();
        let (result, ()) = tokio::time::timeout(std::time::Duration::from_secs(5), async {
            tokio::join!(
                run_stdio(
                    &mut device,
                    BufReader::new(host_read),
                    host_write,
                    json!({}),
                    json!({}),
                    Duration::from_secs(5),
                    None
                ),
                exchange
            )
        })
        .await
        .unwrap();
        assert_eq!(result.unwrap()["outcome"], "success");
    }

    fn help(id: Value) -> Value {
        json!({"id":id, "method":"assistance.request", "params":{
            "runId":"r1", "kind":"knowledge", "what":"请示范", "why":"未找到入口",
            "completionCondition":"示范结束", "timeoutS":30, "notifyTargets":["host"]
        }})
    }

    #[tokio::test]
    async fn chat_stdio_answers_only_the_current_request_and_keeps_servicing_observations()
    -> Result<()> {
        use tokio::io::{AsyncBufReadExt, AsyncWriteExt, BufReader, duplex, split};
        let dir = TestDir::new();
        let mut device = ShadowDevice::new(
            FakePhone::default(),
            Takeover::default(),
            "r1".into(),
            &dir.0.join("audit"),
        )?;
        let (tx, control) = tokio::sync::mpsc::unbounded_channel();
        tx.send("提前回答".into())?;
        let seen = std::sync::Mutex::new(Vec::new());
        let events = |event: &Value| {
            seen.lock().unwrap().push(event.clone());
            if event["type"] == "AssistanceResolved" {
                tx.send("过期回答".into())?;
            }
            Ok(())
        };
        let chat = Desktop {
            data_dir: &dir.0,
            events: &events,
            control,
        };
        let (host, engine) = duplex(8192);
        let (read, write) = split(host);
        let (input, mut output) = split(engine);
        let mut lines = BufReader::new(input).lines();
        let exchange = async {
            async fn send(
                out: &mut (impl tokio::io::AsyncWrite + Unpin),
                mut msg: Value,
            ) -> Result<()> {
                msg["jsonrpc"] = json!("2.0");
                out.write_all(format!("{msg}\n").as_bytes()).await?;
                Ok(())
            }
            let next = |line: Option<String>| -> Result<Value> {
                Ok(serde_json::from_str(&line.context("宿主提前结束")?)?)
            };
            assert_eq!(next(lines.next_line().await?)?["method"], "engine.hello");
            send(&mut output, json!({"id":1,"result":{"schemaVersion":1}})).await?;
            assert_eq!(next(lines.next_line().await?)?["method"], "run.start");
            send(
                &mut output,
                json!({"id":2,"result":{"accepted":true,"runId":"r1"}}),
            )
            .await?;
            send(&mut output, json!({"method":"run.event","params":{"runId":"other","event":{"type":"ActionRequested"}}})).await?;
            send(&mut output, help(json!(7))).await?;
            assert_eq!(
                next(lines.next_line().await?)?,
                json!({"jsonrpc":"2.0","id":7,"result":{"targets":["host"]}})
            );
            send(&mut output, json!({"id":"look","method":"device.observe","params":{"deviceId":"fixture","mode":"both"}})).await?;
            assert_eq!(
                next(lines.next_line().await?)?["result"]["screen"]["width"],
                1080
            );
            let resolved = json!({"method":"run.event","params":{"runId":"r1","event":{"type":"AssistanceResolved"}}});
            send(&mut output, resolved.clone()).await?;
            let mut second = help(json!("second"));
            second["params"]["requestId"] = json!("r1:2");
            second["params"]["kind"] = json!("clarify");
            send(&mut output, second).await?;
            assert_eq!(next(lines.next_line().await?)?["id"], "second");
            tx.send(json!({"requestId":"r1:1","answer":"done"}).to_string())?;
            tx.send("为什么?".into())?;
            tx.send(json!({"requestId":"r1:2","answer":"skip"}).to_string())?;
            tx.send("重复回答".into())?;
            let answer = next(lines.next_line().await?)?;
            assert_eq!(answer["method"], "assistance.answer");
            assert_eq!(
                answer["params"],
                json!({"runId":"r1","requestId":"r1:2","answer":"skip"})
            );
            send(
                &mut output,
                json!({"id":answer["id"],"result":{"received":true}}),
            )
            .await?;
            send(&mut output, resolved).await?;
            send(
                &mut output,
                json!({"method":"run.finished","params":{"runId":"r1","outcome":"success"}}),
            )
            .await?;
            assert!(lines.next_line().await?.is_none());
            Ok::<_, anyhow::Error>(())
        };
        let limit = Duration::from_secs(5);
        let (result, ()) = tokio::try_join!(
            run_stdio(
                &mut device,
                BufReader::new(read),
                write,
                json!({}),
                json!({}),
                limit,
                Some(chat)
            ),
            exchange
        )?;
        assert_eq!(result["outcome"], "success");
        let seen = seen.into_inner().unwrap();
        assert_eq!(seen.len(), 4);
        assert_eq!(
            seen[0],
            json!({"type":"AssistanceRequested","payload":help(json!(7))["params"]})
        );
        assert_eq!(seen[1], json!({"type":"AssistanceResolved"}));
        Ok(())
    }

    #[tokio::test]
    async fn chat_rejects_wrong_run_replayed_request_and_mismatched_reply() -> Result<()> {
        let dir = TestDir::new();
        let mut device = ShadowDevice::new(
            FakePhone::default(),
            Takeover::default(),
            "r1".into(),
            &dir.0.join("audit"),
        )?;
        let (tx, control) = tokio::sync::mpsc::unbounded_channel();
        let events = |_: &Value| {
            tx.send("done".into())?;
            Ok(())
        };
        let mut chat = Desktop {
            data_dir: &dir.0,
            events: &events,
            control,
        };
        let mut state = Assistance::default();
        let req = help(json!(7));
        assert!(
            state
                .request(&mut chat, &req["id"], &req["params"], "other")
                .is_err()
        );
        assert!(
            state
                .request(&mut chat, &Value::Null, &req["params"], "r1")
                .is_err()
        );
        assert!(chat.control.is_empty());
        state.request(&mut chat, &req["id"], &req["params"], "r1")?;
        assert!(
            state
                .request(&mut chat, &json!(8), &req["params"], "r1")
                .is_err()
        );
        state.deadline = None;
        assert!(
            state
                .request(&mut chat, &req["id"], &req["params"], "r1")
                .is_err()
        );

        use tokio::io::{AsyncBufReadExt, AsyncWriteExt, BufReader, duplex};
        let (host, engine) = duplex(8192);
        let (read, write) = tokio::io::split(host);
        let mut engine = BufReader::new(engine);
        let exchange = async {
            for mut msg in [
                json!({"id":1,"result":{"schemaVersion":1}}),
                json!({"id":2,"result":{"accepted":true,"runId":"r1"}}),
                req,
            ] {
                msg["jsonrpc"] = json!("2.0");
                engine.write_all(format!("{msg}\n").as_bytes()).await?;
            }
            let mut line = String::new();
            for _ in 0..4 {
                line.clear();
                engine.read_line(&mut line).await?;
            }
            let answer: Value = serde_json::from_str(&line)?;
            assert_eq!(answer["method"], "assistance.answer");
            assert_ne!(answer["id"], 7);
            engine
                .write_all(b"{\"jsonrpc\":\"2.0\",\"id\":7,\"result\":{\"received\":true}}\n")
                .await?;
            Ok::<_, anyhow::Error>(())
        };
        let (result, sent) = tokio::join!(
            run_stdio(
                &mut device,
                BufReader::new(read),
                write,
                json!({}),
                json!({}),
                Duration::from_secs(5),
                Some(chat)
            ),
            exchange
        );
        sent?;
        assert!(format!("{:#}", result.unwrap_err()).contains("不匹配的 JSON-RPC"));
        Ok(())
    }

    // 指定 loop 项目目录时，使用真实 Node 引擎与假设备；不联网、不碰真机。
    #[tokio::test]
    #[ignore = "需要 LOOP_ENGINE_ROOT 指向本地 loop 项目及 Node ≥22.18"]
    async fn shadow_stdio_real_node_engine_with_fake_phone() -> Result<()> {
        use std::process::Stdio;
        use tokio::{io::BufReader, process::Command};

        let root = std::path::PathBuf::from(
            std::env::var_os("LOOP_ENGINE_ROOT").context("缺少 LOOP_ENGINE_ROOT")?,
        )
        .canonicalize()?;
        let data = std::env::temp_dir().join(format!(
            "loop-shadow-test-{}-{}",
            std::process::id(),
            crate::runlog::now_ms()
        ));
        std::fs::create_dir(&data)?;
        struct Cleanup(std::path::PathBuf);
        impl Drop for Cleanup {
            fn drop(&mut self) {
                let _ = std::fs::remove_dir_all(&self.0);
            }
        }
        let _cleanup = Cleanup(data.clone());
        let fixture = r#"
            import { createEngine } from './scripts/host/engine.ts';
            let n = 0;
            createEngine(process.stdin, process.stdout, {
              knowledgeHelp: false,
              plannerFactory: () => ({async next() {
                return ++n === 1
                  ? {kind:'act', action:{primitive:'act.tap',channel:'L1',args:{},target:{text:'设置',bounds:[110,10,200,100]},targetKey:'设置',inverse:null}}
                  : {kind:'claim_done',evidence:'已查看设置'};
              }}),
            });
        "#;
        let mut child = Command::new("node")
            .args(["--input-type=module", "--eval", fixture])
            .current_dir(root)
            .env_remove("LOOP_CONSTITUTION")
            .stdin(Stdio::piped())
            .stdout(Stdio::piped())
            .stderr(Stdio::inherit())
            .kill_on_drop(true)
            .spawn()?;
        let dir = TestDir::new();
        let audit_path = dir.0.join("audit.jsonl");
        let mut device = ShadowDevice::new(
            FakePhone::default(),
            Takeover::default(),
            "r1".into(),
            &audit_path,
        )
        .unwrap();
        let hello = json!({
            "protocolVersion":"1", "hostVersion":"test", "deviceIds":["fixture"], "primitiveManifest":["act.tap"],
            "safetyFloor":{"commitWords":["发送"],"humanOnlyKinds":[],"taintedPolicy":true},
            "modelRoutes":{
                "consent":{"screenshots":false,"uiTree":false,"acknowledgedAt":"2026-12-13"},
                "endpoints":{"local":{"baseUrl":"http://127.0.0.1:9","apiKey":"test"}},
                "roles":{"default":{"endpoint":"local","model":"test-model"}}
            }, "dataDir": data,
        });
        let start = json!({"runId":"r1","deviceId":"fixture","scope":{"kind":"account","account_id":"fixture"},"taskText":"查看设置","allow":[],"origin":"shadow","budget":{"maxSteps":4}});
        let result = run_stdio(
            &mut device,
            BufReader::new(child.stdout.take().unwrap()),
            child.stdin.take().unwrap(),
            hello,
            start,
            Duration::from_secs(30),
            None,
        )
        .await;
        let _ = child.kill().await;
        let result = result?;
        assert_eq!(result["outcome"], "success", "{result}");
        assert_eq!(result["acceptedClaims"], json!(["已查看设置"]));
        assert_eq!(device.gateway.phone_ref().calls.load(Ordering::Relaxed), 1);
        let audit = std::fs::read_to_string(audit_path)?;
        let phases: Vec<Value> = audit
            .lines()
            .map(|line| serde_json::from_str::<Value>(line).unwrap()["phase"].clone())
            .collect();
        assert_eq!(phases, vec!["started", "succeeded"]);
        Ok(())
    }

    #[cfg(unix)]
    #[tokio::test]
    async fn chat_stops_the_child_on_callback_error_or_future_drop() -> Result<()> {
        use std::os::unix::fs::PermissionsExt;
        let dir = TestDir::new();
        let engine = dir.0.join("loop-engine");
        std::fs::write(
            &engine,
            r##"#!/bin/sh
read -r hello
printf '%s\n' '{"jsonrpc":"2.0","id":1,"result":{"schemaVersion":1}}'
read -r start
case "$start" in *'"origin":"chat"'*'"runId":"'*) ;; *) exit 1;; esac
case "$start" in *'"targetApp":"com.example"'*) ;; *) exit 2;; esac
case "$start" in *'"errandId":"err-123"'*) ;; *) exit 3;; esac
run=${start#*'"runId":"'}
run=${run%%'"'*}
printf '{"jsonrpc":"2.0","id":2,"result":{"accepted":true,"runId":"%s"}}\n' "$run"
printf '{"jsonrpc":"2.0","method":"run.event","params":{"runId":"%s","event":{"type":"Running","pid":%s}}}\n' "$run" "$$"
exec sleep 15
"##,
        )?;
        std::fs::set_permissions(&engine, std::fs::Permissions::from_mode(0o700))?;
        for reject in [true, false] {
            let output = TestDir::new();
            let (_tx, control) = tokio::sync::mpsc::unbounded_channel();
            let (started, mut pid) = tokio::sync::mpsc::unbounded_channel();
            let events = |event: &Value| {
                started.send(event["pid"].as_u64().context("缺少 pid")?)?;
                anyhow::ensure!(!reject, "停止测试");
                Ok(())
            };
            let task = run_phone_task(
                FakePhone::default(),
                Takeover::default(),
                &dir.0,
                &output.0,
                json!({}),
                "查看设置",
                "com.example",
                5,
                "fixture",
                &dir.0,
                &events,
                control,
                None,
                Some("err-123"),
                Duration::from_secs(5),
                false,
            );
            let child = if reject {
                assert_eq!(format!("{}", task.await.unwrap_err()), "停止测试");
                pid.recv().await.unwrap()
            } else {
                tokio::select! {
                    result = task => panic!("任务提前结束：{result:?}"),
                    child = pid.recv() => child.unwrap(),
                }
            };
            tokio::time::timeout(Duration::from_secs(3), async {
                while tokio::process::Command::new("kill")
                    .arg("-0")
                    .arg(format!("{child}"))
                    .output()
                    .await?
                    .status
                    .success()
                {
                    tokio::time::sleep(Duration::from_millis(20)).await;
                }
                Ok::<_, anyhow::Error>(())
            })
            .await
            .context("子进程未退出")??;
        }
        Ok(())
    }

    #[tokio::test]
    #[ignore = "需要 LOOP_ENGINE_ROOT 指向本地 loop 项目及 Node ≥22.18"]
    async fn chat_real_engine_executes_without_button_grants() -> Result<()> {
        let root = std::path::PathBuf::from(
            std::env::var_os("LOOP_ENGINE_ROOT").context("缺少 LOOP_ENGINE_ROOT")?,
        )
        .canonicalize()?;
        for (read_only, expected) in [(false, 1), (true, 0)] {
            let dir = TestDir::new();
            let scripts = dir.0.join("scripts/host");
            std::fs::create_dir_all(&scripts)?;
            let fixture = r#"
                import { pathToFileURL } from 'node:url';
                const { createEngine } = await import(pathToFileURL(ENGINE));
                let tried = false;
                createEngine(process.stdin, process.stdout, {
                  knowledgeHelp: false,
                  plannerFactory: () => ({async next() {
                    if (tried) return {kind:'claim_done', evidence:'已浏览'};
                    tried = true;
                    return {kind:'act',action:{primitive:'act.tap',channel:'L1',args:{},target:{text:'点赞',bounds:[100,200,300,300]},targetKey:null,inverse:null,intent:{content:'点赞',target:'',location:'app'}}};
                  }}),
                });
            "#;
            std::fs::write(
                scripts.join("engine-main.ts"),
                fixture.replace(
                    "ENGINE",
                    &serde_json::to_string(&root.join("scripts/host/engine.ts"))?,
                ),
            )?;
            let phone =
                crate::gateway::tests::FakePhone::new(&[crate::gateway::tests::screen(&[(
                    "点赞",
                    "",
                    [100, 200, 300, 300],
                    true,
                )])]);
            phone.focus("com.xingin.xhs/.NoteActivity");
            *phone.screenshot.lock().unwrap() =
                Some(b"\x89PNG\r\n\x1a\n\0\0\0\x0dIHDR\0\0\x04\x38\0\0\x07\x80".to_vec());
            let (_tx, control) = tokio::sync::mpsc::unbounded_channel();
            let routes = json!({"consent":{"screenshots":false,"uiTree":false,"acknowledgedAt":"2026-12-13"},"endpoints":{"local":{"baseUrl":"http://127.0.0.1:9","apiKey":"test"}},"roles":{"default":{"endpoint":"local","model":"test-model"}}});
            let result = run_phone_task(
                &phone,
                Takeover::default(),
                &dir.0,
                &dir.0,
                routes,
                "浏览笔记并点赞",
                "com.xingin.xhs",
                5,
                "fixture",
                &dir.0.join("persistent"),
                &|ev| {
                    anyhow::ensure!(ev["type"] != "AwaitingConfirmation", "可选互动不能要求确认");
                    Ok(())
                },
                control,
                None,
                None,
                Duration::from_secs(10),
                read_only,
            )
            .await?;
            assert_eq!(result["acceptedClaims"], json!(["已浏览"]), "{result}");
            assert_eq!(phone.actions.lock().unwrap().len(), expected, "{result}");
        }
        Ok(())
    }

    #[tokio::test]
    #[ignore = "需要 LOOP_ENGINE_ROOT 指向本地 engine/ 及 Node ≥22.18，不联网"]
    async fn chat_real_engine_assistance_with_fake_phone() -> Result<()> {
        let root = std::path::PathBuf::from(
            std::env::var_os("LOOP_ENGINE_ROOT").context("缺少 LOOP_ENGINE_ROOT")?,
        )
        .canonicalize()?;
        let dir = TestDir::new();
        let output = dir.0.join("audit");
        let data = dir.0.join("persistent");
        std::fs::create_dir(&output)?;
        std::fs::create_dir_all(dir.0.join("scripts/host"))?;
        let fixture = r#"
            import { pathToFileURL } from 'node:url';
            const { createEngine } = await import(pathToFileURL(ENGINE));
            let asked = false;
            createEngine(process.stdin, process.stdout, {
              knowledgeHelp: false,
              plannerFactory: () => ({async next() {
                if (asked) return {kind:'claim_done', evidence:'已查看设置'};
                asked = true;
                return {kind:'request_assistance', request:{kind:'security',what:'请手动处理',why:'仅限用户',
                  completionCondition:'回到原页面',timeoutMs:5000,done:()=>false}};
              }}),
            });
        "#;
        std::fs::write(
            dir.0.join("scripts/host/engine-main.ts"),
            fixture.replace(
                "ENGINE",
                &serde_json::to_string(&root.join("scripts/host/engine.ts"))?,
            ),
        )?;
        let routes = json!({
            "consent":{"screenshots":false,"uiTree":false,"acknowledgedAt":"2026-12-13"},
            "endpoints":{"local":{"baseUrl":"http://127.0.0.1:9","apiKey":"test"}},
            "roles":{"default":{"endpoint":"local","model":"test-model"}}
        });
        let phone = FakePhone::default();
        let (tx, control) = tokio::sync::mpsc::unbounded_channel();
        let resolved = std::sync::atomic::AtomicBool::new(false);
        let events = |event: &Value| {
            if event["type"] == "AssistanceRequested" && event["payload"]["runId"].is_string() {
                tx.send("done".into())?;
            }
            if event["type"] == "AssistanceResolved" && event["payload"]["detected_by"] == "user" {
                resolved.store(true, Ordering::Relaxed);
            }
            Ok(())
        };
        let result = run_phone_task(
            &phone,
            Takeover::default(),
            &dir.0,
            &output,
            routes,
            "查看设置",
            "com.example",
            5,
            "fixture",
            &data,
            &events,
            control,
            None,
            None,
            Duration::from_secs(15),
            false,
        )
        .await?;
        // 没有给完成核验模型授予读屏权限；此处只验协助实际送达、引擎继续规划并返回声明。
        assert!(resolved.load(Ordering::Relaxed), "{result}");
        assert_eq!(result["acceptedClaims"], json!(["已查看设置"]), "{result}");
        assert_eq!(phone.calls.load(Ordering::Relaxed), 0);
        assert!(data.join("trajectory").is_dir());
        assert!(output.join("host-audit.jsonl").is_file());
        assert!(!output.join("engine").exists());
        Ok(())
    }

    #[tokio::test]
    #[ignore = "需要 LOOP_ENGINE_ROOT 指向本地 engine/ 及 Node ≥22.18，不联网"]
    async fn desktop_task_verifies_and_reuses_without_crossing_data_dirs() -> Result<()> {
        use crate::phone_task::{self, TaskSession};
        let root = std::path::PathBuf::from(
            std::env::var_os("LOOP_ENGINE_ROOT").context("缺少 LOOP_ENGINE_ROOT")?,
        )
        .canonicalize()?;
        let dir = TestDir::new();
        let store = crate::Store::memory()?;
        store.ensure_dev_phone("fixture")?;
        let thread = crate::chat::new_thread(&store, "本地测试", &[])?;
        let scripts = dir.0.join("scripts/host");
        std::fs::create_dir_all(&scripts)?;
        let fixture = r#"
            import { pathToFileURL } from 'node:url';
            const { createEngine } = await import(pathToFileURL(ENGINE));
            globalThis.fetch = async (url, init) => {
              const body = await new Request(url, init).text();
              if (body.includes('image_url')) throw new Error('未获截图授权');
              const content = JSON.stringify(answers.shift() ?? {action:'fail'});
              const chunk = {choices:[{delta:{content},finish_reason:'stop'}],usage:{prompt_tokens:1000,completion_tokens:100,total_tokens:1100}};
              return new Response(`data: ${JSON.stringify(chunk)}\n\ndata: [DONE]\n\n`, {headers:{'Content-Type':'text/event-stream'}});
            };
            const answers = ANSWERS;
            createEngine(process.stdin, process.stdout, {knowledgeHelp:false});
        "#;
        for (i, scope) in ["first", "first", "first", "first", "other"]
            .iter()
            .enumerate()
        {
            let output = dir.0.join(format!("audit-{i}"));
            std::fs::create_dir(&output)?;
            let data = dir.0.join(scope);
            let mut answers = vec![
                json!({"action":"done","reason":"看到了账号与安全"}),
                json!({"verdict":"pass","reason":"已进入设置"}),
            ];
            if i != 3 {
                answers.insert(0, json!({"action":"tap","element":1}));
            }
            std::fs::write(
                scripts.join("engine-main.ts"),
                fixture
                    .replace(
                        "ENGINE",
                        &serde_json::to_string(&root.join("scripts/host/engine.ts"))?,
                    )
                    .replace("ANSWERS", &serde_json::to_string(&answers)?),
            )?;
            let routes = json!({
                "consent":{"screenshots":false,"uiTree":true,"acknowledgedAt":"2026-12-14"},
                "endpoints":{"main":{"baseUrl":"http://127.0.0.1:9","apiKey":"fixture","protocol":"openai"}},
                "roles":{"execution_decision":{"endpoint":"main","model":"test-model","vision":false,"price":{"input":1,"output":0}}}
            });
            let id = phone_task::create(
                &store,
                &thread,
                "m1",
                "fixture",
                "打开设置",
                Some("com.example"),
            )?;
            let session =
                std::sync::Mutex::new(TaskSession::begin(&store, &id, "com.example", 7., 480)?);
            let phone = FakePhone {
                navigate: true,
                no_input_focus: true,
                ..Default::default()
            };
            let (_tx, control) = tokio::sync::mpsc::unbounded_channel();
            let events = |event: &Value| {
                if event["type"] == "ActionRequested" {
                    assert_eq!(event["payload"]["primitive"], "act.tap");
                }
                if event["type"] == "RunStarted" {
                    assert_eq!(event["payload"]["playbook_id"].is_string(), i == 3);
                }
                session.lock().unwrap().event(event)?;
                Ok(())
            };
            let result = run_phone_task(
                &phone,
                Takeover::default(),
                &dir.0,
                &output,
                routes,
                "打开设置",
                "com.example",
                6,
                scope,
                &data,
                &events,
                control,
                None,
                Some(&id),
                Duration::from_secs(15),
                false,
            )
            .await?;
            assert_eq!(result["outcome"], "success", "第 {i} 次：{result}");
            session.into_inner().unwrap().finish(Ok(result))?;
            let task = phone_task::get(&store, &id)?;
            assert_eq!(task.result.as_deref(), Some("看到了账号与安全"));
            assert_eq!(task.steps, ["点「设置」"]);
            assert_eq!(phone.calls.load(Ordering::Relaxed), 1);
            let expected = if i == 3 { 0.014 } else { 0.021 };
            assert!(
                (task.cost_cny - expected).abs() < 1e-8,
                "第 {i} 次：{}",
                task.cost_cny
            );
        }
        let part = crate::idle::Partition {
            scope: "first".into(),
            phone_id: "fixture".into(),
            app: "com.example".into(),
            dir: dir.0.join("first"),
        };
        ask_engine_once(
            &dir.0,
            &offline_routes(),
            &part.dir,
            "fixture",
            "knowledge.revalidation_queue",
            json!({"limit":1,"localTrials":true}),
        )
        .await?;
        let inventory =
            || knowledge_inventory(&dir.0, &part.dir, "fixture", &part.app, "1.2.3", "zh-CN");
        let before = inventory().await?;
        assert_eq!(before["attempts"], 1);
        assert_eq!(before["recent"]["eligible"], 4);
        assert_eq!(before["recent"]["completed"], 1);
        assert_eq!(before["independent"], 1);
        let skill = &before["skills"][0];
        assert_eq!(skill["verified"], false, "{before}");
        let trial = LocalTrial {
            skill_id: skill["id"].as_str().unwrap().into(),
            version: skill["version"].as_str().unwrap().into(),
            playbook_id: skill["trial"].as_str().unwrap().into(),
        };
        let input = FakePhone {
            navigate: true,
            ..Default::default()
        };
        let blocked = TestDir::new();
        let refused = verify_local_skill(
            &input,
            Takeover::default(),
            &dir.0,
            &blocked.0,
            &part,
            &trial,
            Duration::from_secs(15),
        )
        .await?;
        assert_eq!(refused["outcome"], "fail");
        assert_eq!(input.calls.load(Ordering::Relaxed), 0);
        let phone = FakePhone {
            navigate: true,
            no_input_focus: true,
            ..Default::default()
        };
        let report = verify_local_skill(
            &phone,
            Takeover::default(),
            &dir.0,
            &dir.0,
            &part,
            &trial,
            Duration::from_secs(15),
        )
        .await?;
        assert_eq!(report["reuseFeedback"]["recorded"], "success", "{report}");
        assert_eq!(phone.calls.load(Ordering::Relaxed), 1);
        let after = inventory().await?;
        assert_eq!(after["skills"][0]["verified"], true);
        assert_eq!(after["attempts"], 1);
        Ok(())
    }

    #[test]
    fn search_and_long_press_respect_application_and_target() {
        let search = json!({"kind":"navigate","package":"com.xingin.xhs","destination":"search"});
        let mut frame = Observation {
            foreground: Some("com.xingin.xhs/.Main".into()),
            ..Default::default()
        };
        assert!(matches!(
            search_action(&search, Some("com.xingin.xhs"), Some(&frame)),
            Some(Action::OpenSearch { .. })
        ));
        assert!(search_action(&search, None, Some(&frame)).is_none());
        let mut unsafe_route = search.clone();
        unsafe_route["uri"] = json!("other://page");
        assert!(search_action(&unsafe_route, Some("com.xingin.xhs"), Some(&frame)).is_none());
        frame.foreground = Some("com.example/.Main".into());
        assert!(search_action(&search, Some("com.xingin.xhs"), Some(&frame)).is_none());
        frame.screenshot =
            Some(b"\x89PNG\r\n\x1a\n\0\0\0\x0dIHDR\0\0\x04\x38\0\0\x09\x60".to_vec());
        frame.tree = Some(UiTree::parse(r#"<hierarchy><node text="选项" long-clickable="true" package="com.example" bounds="[0,10][200,110]"/></hierarchy>"#).unwrap());
        let hold = json!({"kind":"longPress","x":100,"y":60});
        assert!(matches!(
            shadow_action(&hold, Some(&frame), Some(&ShadowPolicy::delegated())),
            Some(Action::LongPress { .. })
        ));
        assert!(
            shadow_action(
                &hold,
                Some(&frame),
                Some(&ShadowPolicy::batch("com.example"))
            )
            .is_none()
        );
    }

    #[test]
    fn shadow_batch_actions_stay_inside_the_target_app() {
        let xml = r#"<hierarchy><node class="android.widget.FrameLayout" package="com.example" bounds="[0,0][1080,2400]"><node text="" class="android.widget.EditText" package="com.example" focused="true" clickable="true" bounds="[0,100][1080,200]"/></node></hierarchy>"#;
        let frame = Observation {
            foreground: Some("com.example/.Main".into()),
            tree: Some(UiTree::parse(xml).unwrap()),
            screenshot: Some(b"\x89PNG\r\n\x1a\n\0\0\0\x0dIHDR\0\0\x04\x38\0\0\x09\x60".to_vec()),
            ..Default::default()
        };
        let batch = ShadowPolicy::batch("com.example");
        let act = |raw: Value| shadow_action(&raw, Some(&frame), Some(&batch));
        let chat = ShadowPolicy::delegated();
        let launch = json!({"kind":"launch","package":"com.recipient"});
        assert!(shadow_action(&launch, Some(&frame), Some(&chat)).is_some());
        let message = json!({"kind":"text","text":"第一段\n第二段"});
        assert!(shadow_action(&message, Some(&frame), Some(&chat)).is_some());
        assert!(matches!(
            act(json!({"kind":"text","text":"狗狗"})),
            Some(Action::Text { .. })
        ));
        assert!(
            act(json!({"kind":"text","text":"x","clear":true})).is_none(),
            "不接清空"
        );
        assert!(
            act(json!({"kind":"text","text":"","clear":true})).is_none(),
            "宿主没有清空原语，空输入不下发"
        );
        assert!(
            act(json!({"kind":"text","text":""})).is_none(),
            "空文本不下发"
        );
        assert!(
            act(json!({"kind":"text","text":"a\nb"})).is_none(),
            "不接多行输入"
        );
        assert!(
            act(json!({"kind":"text","text":" ".repeat(201)})).is_none(),
            "输入长度有上限"
        );
        assert!(
            act(json!({"kind":"swipe","x1":0,"y1":2000,"x2":0,"y2":100,"durationMs":300}))
                .is_some()
        );
        assert!(
            act(json!({"kind":"swipe","x1":0,"y1":2600,"x2":0,"y2":100})).is_none(),
            "滑动不能越出屏幕"
        );
        assert!(
            act(json!({"kind":"swipe","x1":0,"y1":100,"x2":0,"y2":200,"durationMs":5000}))
                .is_none()
        );
        assert!(
            act(json!({"kind":"launch","package":"com.evil"})).is_none(),
            "只能启动目标应用"
        );
        assert!(act(json!({"kind":"launch","package":"com.example"})).is_some());
        assert!(act(json!({"kind":"key","key":"TAB"})).is_none());
        assert!(matches!(
            act(json!({"kind":"key","key":"ENTER"})),
            Some(Action::Key { code: 66 })
        ));
        // 冒烟策略不放行输入和任意点按。
        let smoke = ShadowPolicy::smoke("com.example");
        assert!(
            shadow_action(
                &json!({"kind":"text","text":"狗狗"}),
                Some(&frame),
                Some(&smoke)
            )
            .is_none()
        );
        assert!(
            shadow_action(
                &json!({"kind":"tap","x":540,"y":150}),
                Some(&frame),
                Some(&smoke)
            )
            .is_none()
        );
        // 没有聚焦输入框时不接受输入。
        let plain = Observation { foreground: Some("com.example/.Main".into()), tree: Some(UiTree::parse(r#"<hierarchy><node class="android.widget.FrameLayout" package="com.example" bounds="[0,0][1080,2400]"/></hierarchy>"#).unwrap()), ..Default::default() };
        assert!(
            shadow_action(
                &json!({"kind":"text","text":"狗狗"}),
                Some(&plain),
                Some(&batch)
            )
            .is_none()
        );
        // 预置停掉 App 后从桌面开始：只能启动目标 App，不能点、滑或输入桌面上的东西。
        let launcher = Observation {
            foreground: Some("com.android.launcher/.Launcher".into()),
            tree: Some(UiTree::parse(r#"<hierarchy><node class="android.widget.FrameLayout" package="com.android.launcher" bounds="[0,0][1080,2400]"><node text="设置" package="com.android.launcher" clickable="true" bounds="[0,0][200,200]"/></node></hierarchy>"#).unwrap()),
            screenshot: Some(b"\x89PNG\r\n\x1a\n\0\0\0\x0dIHDR\0\0\x04\x38\0\0\x09\x60".to_vec()),
            ..Default::default()
        };
        assert!(
            shadow_action(
                &json!({"kind":"tap","x":100,"y":100}),
                Some(&launcher),
                Some(&batch)
            )
            .is_none()
        );
        assert!(
            shadow_action(
                &json!({"kind":"text","text":"狗狗"}),
                Some(&launcher),
                Some(&batch)
            )
            .is_none()
        );
        assert!(
            shadow_action(
                &json!({"kind":"swipe","x1":0,"y1":2000,"x2":0,"y2":100}),
                Some(&launcher),
                Some(&batch)
            )
            .is_none()
        );
        assert!(
            shadow_action(
                &json!({"kind":"launch","package":"com.example"}),
                Some(&launcher),
                Some(&batch)
            )
            .is_some()
        );
    }

    #[test]
    fn scroll_container_stops_on_overlapping_sheet_and_replaced_list() {
        let frame = |id: &str, sheet: &str| {
            Observation {
            foreground: Some("com.sankuai.meituan/.Shop".into()),
            tree: Some(UiTree::parse(&format!(r#"<hierarchy><node package="com.sankuai.meituan" bounds="[0,0][720,1280]">
                <node package="com.sankuai.meituan" scrollable="true" resource-id="{id}" bounds="[180,200][720,1024]"/>
                {sheet}</node></hierarchy>"#)).unwrap()),
            ..Default::default()
        }
        };
        let swipe = json!({"container":[180,200,720,1024],"x1":400,"y1":800,"x2":400,"y2":300});
        assert_eq!(scroll_container(&swipe, &frame("list", "")), Some("list"));
        assert_ne!(
            scroll_container(&swipe, &frame("replacement", "")),
            Some("list")
        );
        let sheet =
            r#"<node package="com.sankuai.meituan" scrollable="true" bounds="[0,600][720,1200]"/>"#;
        assert_eq!(scroll_container(&swipe, &frame("list", sheet)), None);
    }

    #[test]
    fn shadow_batch_taps_a_labelled_node_that_is_not_marked_clickable_but_not_blind_areas() {
        let xml = r#"<hierarchy><node class="android.widget.FrameLayout" package="com.example" bounds="[0,0][1080,2400]"><node text="搜索" class="android.widget.TextView" package="com.example" clickable="false" bounds="[596,48][720,136]"/><node text="" class="android.view.View" package="com.example" clickable="false" bounds="[0,500][1080,900]"/></node></hierarchy>"#;
        let frame = Observation {
            foreground: Some("com.example/.Main".into()),
            tree: Some(UiTree::parse(xml).unwrap()),
            screenshot: Some(b"\x89PNG\r\n\x1a\n\0\0\0\x0dIHDR\0\0\x04\x38\0\0\x09\x60".to_vec()),
            ..Default::default()
        };
        let batch = ShadowPolicy::batch("com.example");
        assert!(matches!(
            shadow_action(
                &json!({"kind":"tap","target":{"bounds":[596,48,720,136]}}),
                Some(&frame),
                Some(&batch)
            ),
            Some(Action::Tap { .. })
        ));
        assert!(
            shadow_action(
                &json!({"kind":"tap","x":500,"y":700}),
                Some(&frame),
                Some(&batch)
            )
            .is_none(),
            "无标签且不可点的区域不放行"
        );
        // 冒烟策略仍只允许「我」。
        let smoke = ShadowPolicy::smoke("com.example");
        assert!(
            shadow_action(
                &json!({"kind":"tap","x":650,"y":90}),
                Some(&frame),
                Some(&smoke)
            )
            .is_none()
        );
    }

    #[test]
    fn search_clear_never_learns_a_partial_link_or_written_word_as_a_hint() {
        let frame = |text: &str| {
            Observation {
            foreground: Some("com.xingin.xhs/.GlobalSearchActivity".into()),
            tree: Some(UiTree::parse(&format!(r#"<hierarchy><node text="{text}" class="android.widget.EditText" package="com.xingin.xhs" focused="true" enabled="true" bounds="[0,10][300,110]"/></hierarchy>"#)).unwrap()),
            ..Default::default()
        }
        };
        let link = frame(&"a".repeat(178));
        assert!(!clear_confirmed(&link, &frame(&"a".repeat(58)), false));
        let word = frame("标题🎀");
        assert!(same_editor(&word, &word));
        let mut previous = word.clone();
        previous.tree.as_mut().unwrap().window_id = Some(7);
        let mut next = previous.clone();
        next.tree.as_mut().unwrap().window_id = Some(8);
        assert!(!same_target(&previous, &next, 150, 60));
        assert!(!same_editor(&previous, &next));
        assert!(!same_editor(&previous, &word));
        assert!(!same_editor(&word, &link));
        assert!(!clear_confirmed(&word, &word, true));
        assert!(clear_confirmed(&word, &frame(""), true));
        assert!(clear_confirmed(&word, &frame("推荐词"), true));
    }

    #[tokio::test]
    async fn shadow_batch_clears_the_focused_box_by_backspaces() {
        let dir = TestDir::new();
        let path = dir.0.join("audit.jsonl");
        let mut bridge = ShadowDevice::new(
            FakePhone::default(),
            Takeover::default(),
            "r1".into(),
            &path,
        )
        .unwrap();
        bridge.policy = Some(ShadowPolicy::batch("com.example"));
        bridge
            .request(
                "device.observe",
                &json!({"deviceId":"fixture","mode":"both"}),
            )
            .await
            .unwrap();
        let result = bridge.request("device.act", &json!({"deviceId":"fixture","runId":"r1","actionId":"clear","action":{"kind":"text","text":"","clear":true}})).await.unwrap();
        assert_eq!(result["ok"], true);
        assert_eq!(result["notes"][0], "清空输入框：逐字删除 2 个字符");
        let keys: Vec<i32> = bridge
            .gateway
            .phone_ref()
            .actions
            .lock()
            .unwrap()
            .iter()
            .filter_map(|a| match a {
                Action::Key { code } => Some(*code),
                _ => None,
            })
            .collect();
        assert_eq!(
            keys,
            vec![KEY_MOVE_END, KEY_DEL, KEY_DEL],
            "先移到末尾，再按字数逐字删除"
        );
        assert!(
            std::fs::read_to_string(path)
                .unwrap()
                .contains("\"succeeded\"")
        );
        // 没有聚焦输入框时不发送任何按键。
        let mut plain = ShadowDevice::new(
            FakePhone::default(),
            Takeover::default(),
            "r2".into(),
            &dir.0.join("plain.jsonl"),
        )
        .unwrap();
        plain.policy = Some(ShadowPolicy::batch("com.example"));
        plain.last_frame = Some(Observation { foreground: Some("com.example/.Main".into()), tree: Some(UiTree::parse(r#"<hierarchy><node class="x" package="com.example" bounds="[0,0][1,1]"/></hierarchy>"#).unwrap()), ..Default::default() });
        let refused = plain.request("device.act", &json!({"deviceId":"fixture","runId":"r2","actionId":"c","action":{"kind":"text","text":"","clear":true}})).await.unwrap();
        assert_eq!(refused["ok"], false);
        assert!(plain.gateway.phone_ref().actions.lock().unwrap().is_empty());
    }

    #[test]
    fn action_summaries_and_status_mapping_stay_short_and_fixed() {
        assert_eq!(
            action_summary(
                &json!({"primitive":"act.tap","target":{"text":"搜索","content_desc":""}})
            )
            .as_deref(),
            Some("点「搜索」")
        );
        assert_eq!(
            action_summary(&json!({"primitive":"act.tap","target":{"content_desc":"我"}}))
                .as_deref(),
            Some("点「我」")
        );
        assert_eq!(
            action_summary(&json!({"primitive":"act.input","args":{"text":"狗狗"}})).as_deref(),
            Some("输入 2 个字")
        );
        assert_eq!(
            action_summary(&json!({"primitive":"act.launch","args":{"package":"com.xingin.xhs"}}))
                .as_deref(),
            Some("打开 com.xingin.xhs")
        );
        assert_eq!(
            action_summary(&json!({"primitive":"act.wait","args":{"ms":1500}})),
            None,
            "等待不占步骤"
        );
        assert_eq!(engine_status(Some("success")), "done");
        assert_eq!(engine_status(Some("aborted")), "stopped");
        assert_eq!(engine_status(Some("fail")), "failed");
        assert_eq!(engine_status(None), "failed");
    }

    #[test]
    fn shadow_rejections_name_a_fixed_reason_without_echoing_engine_content() {
        let batch = ShadowPolicy::batch("com.example");
        let smoke = ShadowPolicy::smoke("com.example");
        let frame = Observation { foreground: Some("com.other/.Main".into()), tree: Some(UiTree::parse(r#"<hierarchy><node class="x" package="com.other" bounds="[0,0][1,1]"/></hierarchy>"#).unwrap()), screenshot: Some(b"\x89PNG\r\n\x1a\n\0\0\0\x0dIHDR\0\0\x04\x38\0\0\x09\x60".to_vec()), ..Default::default() };
        assert_eq!(
            reject_reason(&json!({"kind":"hover"}), Some(&frame), Some(&batch)),
            "unsupported_kind"
        );
        assert_eq!(
            reject_reason(
                &json!({"kind":"text","text":"","clear":true}),
                Some(&frame),
                Some(&batch)
            ),
            "no_focused_field",
            "批次的清空由桥接另走逐字删除，这里只表示没有聚焦框"
        );
        assert_eq!(
            reject_reason(
                &json!({"kind":"text","text":"","clear":true}),
                Some(&frame),
                Some(&smoke)
            ),
            "clear_unsupported"
        );
        assert_eq!(
            reject_reason(&json!({"kind":"tap","x":0,"y":0}), None, Some(&batch)),
            "no_frame_evidence"
        );
        assert_eq!(
            reject_reason(
                &json!({"kind":"tap","x":0,"y":0}),
                Some(&frame),
                Some(&batch)
            ),
            "outside_target_app"
        );
        assert_eq!(
            reject_reason(
                &json!({"kind":"launch","package":"com.evil"}),
                Some(&frame),
                Some(&batch)
            ),
            "launch_other_app"
        );
        assert_eq!(
            reject_reason(&json!({"kind":"swipe"}), Some(&frame), Some(&smoke)),
            "unsupported_kind",
            "冒烟策略不放行滑动"
        );
        assert_eq!(reject_reason(&json!({}), None, None), "malformed_action");
    }

    #[test]
    fn allows_tapping_a_system_dialog_button_over_the_target_app() {
        // 真机：引擎识别到通知权限框并点「允许」，前台是权限控制器，宿主曾以 outside_target_app 拒绝。
        let batch = ShadowPolicy::batch("com.example");
        let xml = r#"<hierarchy>
            <node class="android.widget.FrameLayout" package="com.android.permissioncontroller" bounds="[0,0][1080,1920]">
              <node class="android.widget.Button" package="com.android.permissioncontroller" text="允许" bounds="[100,1000][980,1100]" clickable="true" enabled="true"/>
            </node>
          </hierarchy>"#;
        let frame = Observation {
            foreground: Some("com.android.permissioncontroller/.GrantPermissionsActivity".into()),
            tree: Some(UiTree::parse(xml).unwrap()),
            screenshot: Some(b"\x89PNG\r\n\x1a\n\0\0\0\x0dIHDR\0\0\x04\x38\0\0\x09\x60".to_vec()),
            ..Default::default()
        };
        // 正中「允许」：放行
        assert_eq!(
            reject_reason(
                &json!({"kind":"tap","x":540,"y":1050}),
                Some(&frame),
                Some(&batch)
            ),
            "policy_rejected"
        );
        // 弹窗上的别处：照旧算越界
        assert_eq!(
            reject_reason(
                &json!({"kind":"tap","x":540,"y":300}),
                Some(&frame),
                Some(&batch)
            ),
            "outside_target_app"
        );
    }

    #[test]
    fn a_task_on_the_target_app_is_not_relaunched_by_its_foreground_check() {
        // 已经在目标 App 里：不再启动，页面原样留给下一步。
        assert_eq!(at_target(Some("com.example"), "com.example"), AtTarget::Yes);
        // 系统权限框盖在 App 上：人就在那个 App 里，弹窗交给引擎关，不能当成「没启动」。
        assert_eq!(
            at_target(Some("com.android.permissioncontroller"), "com.example"),
            AtTarget::Yes
        );
        // 前台是别的 App：该启动。
        assert_eq!(at_target(Some("com.other"), "com.example"), AtTarget::No);
        // 读不到前台（读屏失败）不能当成「不在」：据它启动就会重置用户在的页面。
        assert_eq!(at_target(None, "com.example"), AtTarget::Unknown);
        // 桌面不是目标 App，照旧要启动。
        assert_eq!(
            at_target(Some("com.miui.home"), "com.example"),
            AtTarget::No
        );
        // 前台串带 activity 时只比包名。
        assert_eq!(package_of("com.example/.Main"), "com.example");
        assert_eq!(
            at_target(Some(package_of("com.example/.Main")), "com.example"),
            AtTarget::Yes
        );
    }

    #[test]
    fn shadow_observation_reply_uses_the_frame_and_not_the_dialog_bounds() {
        let xml = r#"<hierarchy><node package="dialog" bounds="[0,0][12,19]" /></hierarchy>"#;
        let mut frame = Observation {
            at: 123,
            foreground: Some("com.example/.Main".into()),
            tree: Some(UiTree::parse(xml).unwrap()),
            screenshot: Some(b"\x89PNG\r\n\x1a\n\0\0\0\x0dIHDR\0\0\x04\x38\0\0\x09\x60".to_vec()),
            ..Default::default()
        };
        let reply = observation_reply(&frame).unwrap();
        assert_eq!(reply["screen"], json!({"width": 1080, "height": 2400}));
        assert_eq!(reply["treeXml"], xml);
        assert_eq!(reply["package"], "com.example");
        assert_eq!(reply["activity"], ".Main");
        frame.tree = None;
        frame.tree_error = Some("dump failed".into());
        let reply = observation_reply(&frame).unwrap();
        assert!(reply["treeXml"].is_null());
        assert_eq!(reply["treeError"], "dump failed");
        frame.screenshot = None;
        assert!(observation_reply(&frame).is_err());
    }

    #[test]
    fn a_refused_request_tells_the_user_what_happened_without_internal_words() {
        let hit = crate::policy::HumanOnlyHit {
            kind: crate::policy::AskKind::Verify,
            word: "安全验证".into(),
        };
        let cases: Vec<anyhow::Error> = vec![
            anyhow::Error::new(GateError::TakenOver),
            anyhow::Error::new(GateError::HumanOnly(hit)),
            anyhow::anyhow!("当前页面不适合影子评测"),
            anyhow::anyhow!("影子观察缺少截图，无法确认实际屏幕尺寸"),
            anyhow::anyhow!("动作不属于当前影子运行"),
        ];
        assert_eq!(
            RPC_REFUSED, -32010,
            "与 engine/src/shared/rpc.ts 的 refused 保持一致"
        );
        let kinds: Vec<&str> = cases.iter().map(|e| refusal_reason(e).0).collect();
        assert_eq!(
            kinds,
            vec![
                "takeover",
                "human_only",
                "screen_unusable",
                "screen_unreadable",
                "refused"
            ]
        );
        for e in &cases {
            let (_, msg) = refusal_reason(e);
            for word in ["宿主", "影子", "subgoal", "gateway", "commit"] {
                assert!(!msg.contains(word), "「{msg}」不该带内部词 {word}");
            }
        }
        assert!(refusal_reason(&cases[1]).1.contains("安全验证"));
    }

    #[tokio::test]
    async fn a_refused_device_request_comes_back_with_a_code_and_plain_words() {
        use tokio::io::{AsyncBufReadExt, AsyncWriteExt, BufReader, duplex, split};
        let (host, engine) = duplex(8192);
        let (host_read, host_write) = split(host);
        let (engine_read, mut engine_write) = split(engine);
        let mut lines = BufReader::new(engine_read).lines();
        let exchange = async {
            let hello: Value =
                serde_json::from_str(&lines.next_line().await.unwrap().unwrap()).unwrap();
            assert_eq!(hello["method"], "engine.hello");
            engine_write
                .write_all(b"{\"jsonrpc\":\"2.0\",\"id\":1,\"result\":{\"schemaVersion\":1}}\n")
                .await
                .unwrap();
            let start: Value =
                serde_json::from_str(&lines.next_line().await.unwrap().unwrap()).unwrap();
            assert_eq!(start["method"], "run.start");
            engine_write
                .write_all(b"{\"jsonrpc\":\"2.0\",\"id\":2,\"result\":{\"accepted\":true,\"runId\":\"r1\"}}\n")
                .await
                .unwrap();
            let look = json!({"jsonrpc":"2.0", "id":"l1", "method":"device.observe", "params":{"deviceId":"other", "mode":"both"}});
            engine_write
                .write_all(format!("{look}\n").as_bytes())
                .await
                .unwrap();
            let got: Value =
                serde_json::from_str(&lines.next_line().await.unwrap().unwrap()).unwrap();
            assert_eq!(got["id"], "l1");
            assert_eq!(got["error"]["code"], json!(RPC_REFUSED));
            let msg = got["error"]["message"].as_str().unwrap();
            for word in ["宿主", "影子", "subgoal", "gateway"] {
                assert!(
                    !msg.contains(word),
                    "给引擎的拒绝原因不该带内部词 {word}：{msg}"
                );
            }
            assert!(!got["error"]["data"]["kind"].as_str().unwrap().is_empty());
            assert!(
                !got["error"]["data"]["detail"].as_str().unwrap().is_empty(),
                "技术细节要留一份给排障"
            );
            let done = json!({"jsonrpc":"2.0","method":"run.finished","params":{"runId":"r1","outcome":"success"}});
            engine_write
                .write_all(format!("{done}\n").as_bytes())
                .await
                .unwrap();
        };
        let dir = TestDir::new();
        let mut device = ShadowDevice::new(
            FakePhone::default(),
            Takeover::default(),
            "r1".into(),
            &dir.0.join("audit"),
        )
        .unwrap();
        let (result, ()) = tokio::time::timeout(std::time::Duration::from_secs(5), async {
            tokio::join!(
                run_stdio(
                    &mut device,
                    BufReader::new(host_read),
                    host_write,
                    json!({}),
                    json!({}),
                    Duration::from_secs(5),
                    None
                ),
                exchange
            )
        })
        .await
        .unwrap();
        assert_eq!(result.unwrap()["outcome"], "success");
    }

    #[cfg(unix)]
    #[tokio::test]
    async fn host_reads_inventory_without_model_credentials_and_checks_app() -> Result<()> {
        use std::os::unix::fs::PermissionsExt;
        let dir = TestDir::new();
        let engine = dir.0.join("loop-engine");
        std::fs::write(
            &engine,
            r##"#!/bin/sh
read -r hello
case "$hello" in *'"endpoints":{}'*'"roles":{}'*) ;; *) exit 3;; esac
printf '%s\n' '{"jsonrpc":"2.0","id":1,"result":{"capabilities":["knowledge.inventory"],"schemaVersion":1}}'
read -r req
case "$req" in *'"method":"knowledge.inventory"'*) ;; *) exit 4;; esac
printf '%s\n' '{"jsonrpc":"2.0","id":2,"result":{"app":"com.example","version":"1.2.3","skills":[],"pages":2,"profiles":1,"paths":1,"covered":0,"templates":1,"attempts":0,"independent":0}}'
"##,
        )?;
        std::fs::set_permissions(&engine, std::fs::Permissions::from_mode(0o700))?;
        let data = dir.0.join("data");
        let result =
            knowledge_inventory(&dir.0, &data, "test", "com.example", "1.2.3", "zh-CN").await?;
        assert_eq!(result["pages"], 2);
        assert!(
            knowledge_inventory(&dir.0, &data, "test", "com.other", "1.2.3", "zh-CN")
                .await
                .is_err()
        );
        assert!(!supports_inventory(&json!({"result":{"schemaVersion":1}})));
        Ok(())
    }

    #[cfg(unix)]
    #[tokio::test]
    async fn host_fetches_the_revalidation_queue_from_a_short_lived_engine() -> Result<()> {
        use std::os::unix::fs::PermissionsExt;
        let dir = TestDir::new();
        let engine = dir.0.join("loop-engine");
        std::fs::write(
            &engine,
            r##"#!/bin/sh
read -r hello
case "$hello" in *'"method":"engine.hello"'*'"dataDir":"'*) ;; *) exit 3;; esac
printf '%s\n' '{"jsonrpc":"2.0","id":1,"result":{"kernelVersion":"fixture","capabilities":[],"schemaVersion":1}}'
read -r req
case "$req" in *'"method":"knowledge.revalidation_queue"'*) ;; *) exit 4;; esac
case "$req" in *'"limit":2'*) ;; *) exit 5;; esac
case "$req" in *'"staleDays":9'*) ;; *) exit 6;; esac
printf '%s\n' '{"jsonrpc":"2.0","id":2,"result":{"jobs":[{"playbookId":"pb-1","taskText":"搜索“测试”","app":"com.x.example","reasons":["stale"],"daysSinceSuccess":9},{"playbookId":"pb-2","taskText":"看设置","app":"com.x.example","reasons":["suspect"],"daysSinceSuccess":null}]}}'
exec sleep 15
"##,
        )?;
        std::fs::set_permissions(&engine, std::fs::Permissions::from_mode(0o700))?;
        let data = dir.0.join("data");
        std::fs::create_dir(&data)?;
        let jobs = fetch_revalidation_queue(&dir.0, &json!({}), &data, "fixture", Some(2), Some(9))
            .await?;
        assert_eq!(
            jobs,
            vec![
                RevalidationJob {
                    trial_skill_id: None,
                    playbook_id: "pb-1".into(),
                    task_text: "搜索“测试”".into(),
                    app: "com.x.example".into(),
                    reasons: vec!["stale".into()],
                    days_since_success: Some(9),
                },
                RevalidationJob {
                    trial_skill_id: None,
                    playbook_id: "pb-2".into(),
                    task_text: "看设置".into(),
                    app: "com.x.example".into(),
                    reasons: vec!["suspect".into()],
                    days_since_success: None,
                },
            ]
        );
        Ok(())
    }

    #[cfg(unix)]
    #[tokio::test]
    async fn a_refused_revalidation_queue_is_reported_not_swallowed() -> Result<()> {
        use std::os::unix::fs::PermissionsExt;
        let dir = TestDir::new();
        let engine = dir.0.join("loop-engine");
        std::fs::write(
            &engine,
            r##"#!/bin/sh
read -r hello
printf '%s\n' '{"jsonrpc":"2.0","id":1,"result":{"schemaVersion":1}}'
read -r req
printf '%s\n' '{"jsonrpc":"2.0","id":2,"error":{"code":-32000,"message":"知识库损坏"}}'
exec sleep 15
"##,
        )?;
        std::fs::set_permissions(&engine, std::fs::Permissions::from_mode(0o700))?;
        let err = fetch_revalidation_queue(&dir.0, &json!({}), &dir.0, "fixture", None, None)
            .await
            .unwrap_err();
        assert!(format!("{err:#}").contains("知识库损坏"), "{err:#}");
        Ok(())
    }

    #[cfg(unix)]
    #[tokio::test]
    async fn revalidation_run_starts_with_its_origin_playbook_and_data_dir() -> Result<()> {
        use std::os::unix::fs::PermissionsExt;
        let dir = TestDir::new();
        let engine = dir.0.join("loop-engine");
        std::fs::write(
            &engine,
            r##"#!/bin/sh
read -r hello
printf '%s\n' '{"jsonrpc":"2.0","id":1,"result":{"schemaVersion":1}}'
read -r start
case "$start" in *'"origin":"revalidation"'*) ;; *) exit 3;; esac
case "$start" in *'"maxCostCny":0.25'*) ;; *) exit 7;; esac
case "$start" in *'"appEnvironment"'*'"locale":"zh-CN"'*'"version":"1.2.3"'*) ;; *) exit 6;; esac
case "$start" in *'"playbookId":"pb-1"'*) ;; *) exit 4;; esac
case "$start" in *'"taskText":"搜索“测试”"'*) ;; *) exit 5;; esac
run=${start#*'"runId":"'}
run=${run%%'"'*}
printf '{"jsonrpc":"2.0","id":2,"result":{"accepted":true,"runId":"%s"}}\n' "$run"
printf '{"jsonrpc":"2.0","method":"run.event","params":{"runId":"%s","event":{"type":"ReuseRecorded","playbookId":"pb-1","recorded":"success","reason":"走完全部步骤，终点核对通过"}}}\n' "$run"
printf '{"jsonrpc":"2.0","method":"run.finished","params":{"runId":"%s","outcome":"success","result":"复验通过","cost":0.12}}\n' "$run"
exec sleep 15
"##,
        )?;
        std::fs::set_permissions(&engine, std::fs::Permissions::from_mode(0o700))?;
        let output = TestDir::new();
        let data = TestDir::new();
        let phone = FakePhone::default();
        let summary = run_budgeted_revalidation(
            &phone,
            Takeover::default(),
            &dir.0,
            &output.0,
            json!({}),
            "搜索“测试”",
            "com.example",
            "pb-1",
            None,
            5,
            "scope-1",
            &data.0,
            Duration::from_secs(5),
            Some(0.25),
        )
        .await?;
        assert_eq!(summary["outcome"], "success", "{summary}");
        assert_eq!(summary["cost"], json!(0.12));
        assert_eq!(summary["reuseFeedback"]["recorded"], "success", "{summary}");
        assert_eq!(summary["reuseFeedback"]["playbookId"], "pb-1");
        assert!(output.0.join("host-audit.jsonl").is_file());
        Ok(())
    }

    #[cfg(unix)]
    #[tokio::test]
    async fn background_reflection_reports_separate_usage() -> Result<()> {
        use std::os::unix::fs::PermissionsExt;
        let dir = TestDir::new();
        let engine = dir.0.join("loop-engine");
        std::fs::write(
            &engine,
            r##"#!/bin/sh
read -r hello
printf '%s\n' '{"jsonrpc":"2.0","id":1,"result":{"schemaVersion":1,"capabilities":["memory.reflectPending"]}}'
read -r req
case "$req" in *'"method":"memory.reflectPending"'*) ;; *) exit 3;; esac
case "$req" in *'"account":"fixture"'*) ;; *) exit 4;; esac
case "$req" in *'"durable":true'*) ;; *) exit 5;; esac
case "$req" in *'"ack":"paid"'*) printf '%s\n' '{"jsonrpc":"2.0","id":2,"result":{"calls":[]}}'; exit 0;; esac
printf '%s\n' '{"jsonrpc":"2.0","id":2,"result":{"calls":[{"kind":"reflection","runId":"r","model":"learner","cost":0.02,"input":10,"output":5,"ms":20,"ok":true,"receiptId":"paid","attempts":2,"incompleteUsage":true}]}}'
"##,
        )?;
        std::fs::set_permissions(&engine, std::fs::Permissions::from_mode(0o700))?;
        let calls = reflect_pending(&dir.0, &json!({}), &dir.0, "fixture").await?;
        assert_eq!(calls.len(), 1);
        assert!(matches!(calls[0].kind, LearningKind::Reflection));
        assert_eq!(calls[0].attempts, Some(2));
        assert!(calls[0].incomplete_usage);
        acknowledge_learning(
            &dir.0,
            &json!({}),
            &dir.0,
            "fixture",
            calls[0].receipt_id.as_deref().unwrap(),
        )
        .await?;
        assert_eq!(
            (calls[0].cost, calls[0].input, calls[0].output),
            (0.02, 10, 5)
        );
        Ok(())
    }

    #[cfg(unix)]
    #[tokio::test]
    async fn host_asks_the_engine_to_research_failed_runs() -> Result<()> {
        use std::os::unix::fs::PermissionsExt;
        let dir = TestDir::new();
        let engine = dir.0.join("loop-engine");
        std::fs::write(
            &engine,
            r##"#!/bin/sh
read -r hello
printf '%s\n' '{"jsonrpc":"2.0","id":1,"result":{"schemaVersion":1}}'
read -r req
case "$req" in *'"method":"evolution.research"'*) ;; *) exit 3;; esac
case "$req" in *'"limit":3'*) ;; *) exit 4;; esac
case "$req" in *'"dryRun":false'*) ;; *) exit 5;; esac
printf '%s\n' '{"jsonrpc":"2.0","id":2,"result":{"report":{"at":1,"ran":true,"dryRun":false,"processed":1,"failed":0,"remaining":0,"results":[{"runId":"r1","ok":true,"layer":"execution"}]}}}'
exec sleep 15
"##,
        )?;
        std::fs::set_permissions(&engine, std::fs::Permissions::from_mode(0o700))?;
        let reply = run_evolution_research(&dir.0, &json!({}), &dir.0, "fixture", 3, false).await?;
        assert_eq!(reply["report"]["processed"], 1);
        assert_eq!(reply["report"]["results"][0]["layer"], "execution");
        Ok(())
    }

    #[cfg(unix)]
    #[tokio::test]
    async fn host_asks_the_engine_to_curate_skills() -> Result<()> {
        use std::os::unix::fs::PermissionsExt;
        let dir = TestDir::new();
        let engine = dir.0.join("loop-engine");
        std::fs::write(
            &engine,
            r##"#!/bin/sh
read -r hello
printf '%s\n' '{"jsonrpc":"2.0","id":1,"result":{"schemaVersion":1}}'
read -r req
case "$req" in *'"method":"skills.curator"'*) ;; *) exit 3;; esac
case "$req" in *'"dryRun":false'*) ;; *) exit 4;; esac
printf '%s\n' '{"jsonrpc":"2.0","id":2,"result":{"report":{"at":1,"dryRun":false,"ran":true,"transitions":[{"id":"xhs.old","from":"candidate","to":"archived","reason":"no_activity"}],"skills":1}}}'
exec sleep 15
"##,
        )?;
        std::fs::set_permissions(&engine, std::fs::Permissions::from_mode(0o700))?;
        let reply = run_skills_curator(&dir.0, &json!({}), &dir.0, "fixture", false).await?;
        assert_eq!(reply["report"]["ran"], true);
        assert_eq!(reply["report"]["transitions"][0]["id"], "xhs.old");
        Ok(())
    }

    #[cfg(unix)]
    #[tokio::test]
    async fn idle_housekeeping_merges_curator_research_and_queue_into_one_engine_process()
    -> Result<()> {
        use std::os::unix::fs::PermissionsExt;
        let dir = TestDir::new();
        let engine = dir.0.join("loop-engine");
        std::fs::write(
            &engine,
            r##"#!/bin/sh
read -r hello
printf '%s\n' '{"jsonrpc":"2.0","id":1,"result":{"schemaVersion":1}}'
while read -r line; do
  case "$line" in
    *'"id":2'*) printf '%s\n' '{"jsonrpc":"2.0","id":2,"result":{"report":{"ran":true,"skills":1}}}' ;;
    *'"id":3'*) printf '%s\n' '{"jsonrpc":"2.0","id":3,"result":{"report":{"processed":1,"cost":0.05,"results":[{"runId":"r1","ok":true,"model":"m1"}]}}}' ;;
    *'"id":4'*'"skillTrials":true'*) printf '%s\n' '{"jsonrpc":"2.0","id":4,"result":{"jobs":[{"trialSkillId":"cloud.flow.0123456789ab","playbookId":"pb-local","taskText":"复验导航","app":"com.example.demo","reasons":["skill_trial"]}]}}' ;;
    *'"id":6'*) printf '%s\n' '{"jsonrpc":"2.0","id":6,"result":{"report":{"ran":false}}}' ;;
    *'"id":4'*) printf '%s\n' '{"jsonrpc":"2.0","id":4,"result":{"jobs":[{"playbookId":"pb-1","taskText":"搜索“测试”","app":"com.xingin.xhs","reasons":["stale"]}]}}' ;;
    *'"id":5'*)
      case "$line" in *'"maxRuns":3'*) ;; *) exit 5;; esac
      printf '%s\n' '{"jsonrpc":"2.0","id":90,"method":"feedback.evolution","params":{"packageId":"pkg-0123456789abcdef","createdAt":"2026-12-17T02:00:00.000Z","schema":1,"package":{"schema":1,"kind":"evolution_cycle"}}}'
      printf '%s\n' '{"jsonrpc":"2.0","id":5,"result":{"report":{"cycleId":"cyc-1","processed":0,"reportQueued":true}}}' ;;
  esac
done
"##,
        )?;
        std::fs::set_permissions(&engine, std::fs::Permissions::from_mode(0o700))?;
        let house =
            run_idle_housekeeping(&dir.0, &json!({}), &dir.0, "fixture", 3, Some(2), Some(7))
                .await?;
        assert_eq!(house.curator.as_ref().unwrap()["report"]["ran"], true);
        assert_eq!(
            house.research.as_ref().unwrap()["report"]["cost"],
            json!(0.05)
        );
        let jobs = house.jobs.unwrap().unwrap();
        assert_eq!(jobs.len(), 1);
        assert_eq!(jobs[0].playbook_id, "pb-1");
        assert_eq!(house.cycle.as_ref().unwrap()["report"]["cycleId"], "cyc-1");
        let pkg = dir
            .0
            .join("outbox")
            .join("pending")
            .join("pkg-0123456789abcdef.json");
        assert!(pkg.is_file(), "引擎交来的上报包写入引擎私有 outbox");
        let stored: Value = serde_json::from_slice(&std::fs::read(&pkg)?)?;
        assert_eq!(stored["kind"], "evolution_cycle");
        // 不需要复验队列时不发队列请求，jobs 为 None
        let house =
            run_idle_housekeeping(&dir.0, &json!({}), &dir.0, "fixture", 3, None, None).await?;
        assert!(house.jobs.is_none());
        struct Trials;
        impl IdleFeedback for Trials {
            fn config(&self) -> Option<Value> {
                Some(json!({"skillTrials":true}))
            }
            fn request(&self, _: Value) -> BoxFut<'_, Result<Value>> {
                panic!("模拟队列不应发网络请求")
            }
        }
        std::fs::remove_file(&pkg)?;
        let report = sync_feedback_only(&dir.0, &dir.0, &Trials).await?;
        assert_eq!(report["ran"], false);
        assert!(!pkg.exists(), "单独同步不运行进化周期");
        let house = run_idle_with_feedback(
            &dir.0,
            &json!({}),
            &dir.0,
            "fixture",
            3,
            Some(1),
            None,
            Some(&Trials),
        )
        .await?;
        let jobs = house.jobs.unwrap().unwrap();
        assert_eq!(
            jobs[0].trial_skill_id.as_deref(),
            Some("cloud.flow.0123456789ab")
        );
        assert_eq!(jobs[0].playbook_id, "pb-local");
        Ok(())
    }

    #[test]
    fn feedback_packages_only_land_in_the_private_outbox_with_safe_ids() {
        assert!(safe_package_id("pkg-0123456789abcdef"));
        assert!(!safe_package_id("../etc/passwd"));
        assert!(!safe_package_id("short"));
        assert!(!safe_package_id("pkg/../../x"));
        let dir = TestDir::new();
        let bad = store_feedback_package(
            &dir.0,
            &json!({"packageId": "../../escape", "package": {"x": 1}}),
        );
        assert_eq!(bad["accepted"], false);
        assert!(!dir.0.join("escape.json").exists());
        let ok = store_feedback_package(
            &dir.0,
            &json!({"packageId": "pkg-0123456789abcdef", "package": {"schema": 1}}),
        );
        assert_eq!(ok["accepted"], true);
        assert!(
            dir.0
                .join("outbox/pending/pkg-0123456789abcdef.json")
                .is_file()
        );
    }
}
