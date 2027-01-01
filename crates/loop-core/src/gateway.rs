//! The gateway: the only way the runtime (and later the vision fallback and explore) touches a
//! phone. It enforces, in code and outside any model:
//!
//! 1. **Takeover** — while the user holds the phone, every automated action is refused.
//! 2. **Only you** — every observation is screened for verification / payment / face / login
//!    screens; when one shows up the phone is frozen until a human resolves it.
//! 3. **Commit tokens** — a tap that would hit a declared submit button (or an Enter key while
//!    the skill has submit buttons) is refused unless the runtime was granted a one-shot token
//!    for that kind. A wrong model guess or prompt-injected comment cannot send anything.

use crate::phone::Phone;
use crate::policy::{AskKind, HumanOnlyHit, detect_human_only};
use crate::selector::{Selector, nodes_at, tap_target};
use loop_device::device::{ActResult, Action, Observation, ObserveMode};
use loop_device::uitree::UiTree;
use std::sync::Mutex;
use std::time::Duration;
use tokio::sync::watch;

const KEYCODE_ENTER: i32 = 66;
const KEYCODE_NUMPAD_ENTER: i32 = 160;

/// Shared per-phone switch flipped by the UI's 接管 / 交还给 Loop.
#[derive(Debug, Clone)]
pub struct Takeover(watch::Sender<(bool, u64)>);

impl Default for Takeover {
    fn default() -> Self {
        Self(watch::channel((false, 0)).0)
    }
}

impl Takeover {
    pub fn take(&self) {
        self.0.send_modify(|state| {
            state.0 = true;
            state.1 = state.1.wrapping_add(1);
        });
    }
    pub fn invalidate_observation(&self) {
        self.0
            .send_modify(|state| state.1 = state.1.wrapping_add(1));
    }
    pub fn release(&self) {
        self.0.send_modify(|state| state.0 = false);
    }
    pub fn is_held(&self) -> bool {
        self.0.borrow().0
    }

    pub(crate) fn generation(&self) -> u64 {
        self.0.borrow().1
    }

    /// Only an existing device worker subscribes. Releasing an idle phone
    /// has no consumer and cannot create a new task.
    pub async fn wait_for(&self, held: bool) {
        let mut state = self.0.subscribe();
        let _ = state.wait_for(|value| value.0 == held).await;
    }

    /// 接管后快速交还或连接变化也会使读屏失效。
    pub async fn interrupted(&self) {
        self.interrupted_since(self.generation()).await;
    }

    async fn interrupted_since(&self, generation: u64) {
        let mut state = self.0.subscribe();
        let _ = state
            .wait_for(|(held, current)| *held || *current != generation)
            .await;
    }
}

#[derive(Debug)]
pub enum GateError {
    TakenOver,
    HumanOnly(HumanOnlyHit),
    CommitDenied { kind: String, button: String },
    Device(anyhow::Error),
}

impl std::fmt::Display for GateError {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        match self {
            GateError::TakenOver => write!(f, "the user has taken over this phone"),
            GateError::HumanOnly(h) => write!(f, "only-you screen ({:?}): {}", h.kind, h.word),
            GateError::CommitDenied { kind, button } => {
                write!(
                    f,
                    "refused: tap on `{kind}` submit button {button} without a commit token"
                )
            }
            GateError::Device(e) => write!(f, "{e:#}"),
        }
    }
}

impl std::error::Error for GateError {}

impl From<anyhow::Error> for GateError {
    fn from(e: anyhow::Error) -> Self {
        GateError::Device(e)
    }
}

pub struct Gateway<P: Phone> {
    phone: P,
    takeover: Takeover,
    commit_buttons: Vec<(String, Selector)>,
    extra_human_only: Vec<(AskKind, Vec<String>)>,
    token: Mutex<Option<String>>,
    observed_generation: Mutex<u64>,
    /// 只读运行不能升级为允许提交，即使上层误给了一次性许可。
    read_only: bool,
    /// Latest UI tree, used to see what a tap is about to hit.
    last_tree: Mutex<Option<UiTree>>,
    /// Set once an only-you screen is seen; cleared only by `resolve_human_only`.
    frozen: Mutex<Option<HumanOnlyHit>>,
}

/// The bridge and the gateway check the same freshly sampled tree. Exclusive access
/// prevents another observation or dispatch from replacing it before consumption.
pub(crate) struct PendingTap<'a, P: Phone> {
    gateway: &'a mut Gateway<P>,
    action: &'a Action,
    frame: Observation,
}

pub(crate) struct TapSample {
    frame: Observation,
    generation: u64,
    sampled: std::time::Instant,
}

impl<P: Phone> PendingTap<'_, P> {
    pub(crate) fn frame(&self) -> &Observation {
        &self.frame
    }

    pub(crate) async fn dispatch(self) -> Result<ActResult, GateError> {
        self.gateway
            .act_checked(self.action, false, Some(&self.frame))
            .await
    }
}

impl<P: Phone> Gateway<P> {
    pub fn new(
        phone: P,
        takeover: Takeover,
        commit_buttons: Vec<(String, Selector)>,
        extra_human_only: Vec<(AskKind, Vec<String>)>,
    ) -> Self {
        Self {
            phone,
            observed_generation: Mutex::new(takeover.generation()),
            takeover,
            commit_buttons,
            extra_human_only,
            token: Mutex::new(None),
            read_only: false,
            last_tree: Mutex::new(None),
            frozen: Mutex::new(None),
        }
    }

    pub fn read_only(phone: P, takeover: Takeover) -> Self {
        Self {
            read_only: true,
            ..Self::new(phone, takeover, crate::phone_task::commit_buttons(), vec![])
        }
    }

    pub fn is_read_only(&self) -> bool {
        self.read_only
    }

    pub fn serial(&self) -> &str {
        self.phone.serial()
    }

    pub fn phone_ref(&self) -> &P {
        &self.phone
    }

    pub fn takeover(&self) -> &Takeover {
        &self.takeover
    }

    fn check_open(&self) -> Result<(), GateError> {
        if self.takeover.is_held() {
            return Err(GateError::TakenOver);
        }
        if let Some(hit) = self.frozen.lock().unwrap().clone() {
            return Err(GateError::HumanOnly(hit));
        }
        Ok(())
    }

    /// Observe and screen for only-you pages. A screen with a failed UI dump is returned as is
    /// (the caller decides); the next successful dump is screened again.
    pub async fn observe(&self, mode: ObserveMode) -> Result<Observation, GateError> {
        self.check_open()?;
        let generation = self.takeover.generation();
        let obs = tokio::select! {
            biased;
            _ = self.takeover.interrupted_since(generation) => return Err(GateError::TakenOver),
            obs = self.phone.observe(mode) => obs,
        };
        self.check_open()?;
        if generation != self.takeover.generation() {
            return Err(GateError::TakenOver);
        }
        let mut previous = self.observed_generation.lock().unwrap();
        if *previous != generation {
            self.revoke();
            *previous = generation;
        }
        // 读屏失败时不能拿上一页的控件树给下一次点击放行。
        *self.last_tree.lock().unwrap() = obs.tree.clone();
        if let Some(tree) = &obs.tree
            && let Some(hit) = detect_human_only(tree, &self.extra_human_only)
        {
            *self.frozen.lock().unwrap() = Some(hit.clone());
            return Err(GateError::HumanOnly(hit));
        }
        Ok(obs)
    }

    /// The user handled the only-you screen (e.g. typed the code and pressed 交还给 Loop).
    pub fn resolve_human_only(&self) {
        *self.frozen.lock().unwrap() = None;
    }

    /// One-shot permission for the next tap on this kind's submit button.
    pub fn grant(&self, kind: &str) {
        *self.token.lock().unwrap() = Some(kind.to_string());
    }

    pub fn revoke(&self) {
        *self.token.lock().unwrap() = None;
    }

    /// Which declared submit button (if any) a tap at (x, y) would press, per the latest tree.
    pub(crate) fn commit_hit(&self, tree: &UiTree, x: i32, y: i32) -> Option<(String, Selector)> {
        let under: Vec<usize> = nodes_at(tree, x, y).iter().map(|n| n.idx).collect();
        // 直播间的「点赞」可能是整屏背景。独立的关闭、搜索、关注等控件不属于这个热区。
        // 没有独立控件的背景仍受保护；其他提交按钮也仍按实际标签和可点击父级核对。
        let screen = tree.root_bounds();
        let separate_control = under.iter().any(|&i| {
            let n = &tree.nodes[i];
            n.clickable && n.enabled && n.has_label() && n.bounds.height() < screen.height() / 2
        });
        self.commit_buttons
            .iter()
            .filter(|(kind, sel)| {
                // 标签本身可能不可点击；与按编号选择控件时使用相同的点击区域。
                let hit = sel.find_all(tree).iter().any(|n| {
                    let covered_like = |b: &loop_device::uitree::Rect| {
                        matches!(kind.as_str(), "like" | "点赞" | "赞")
                            && separate_control
                            && b.width() >= screen.width() * 9 / 10
                            && b.height() >= screen.height() * 9 / 10
                    };
                    (under.contains(&n.idx) && !covered_like(&n.bounds))
                        || tap_target(tree, n.idx).is_some_and(|target| {
                            under.contains(&target.idx) && !covered_like(&target.bounds)
                        })
                });
                // On the XHS home tab bar the central “发布” opens the editor. The
                // final editor submit and any overlapping protected control stay gated.
                if kind == "发布"
                    && hit
                    && self.commit_buttons.iter().any(|(k, _)| k == "publish")
                    && under.iter().any(|&i| {
                        let n = &tree.nodes[i];
                        n.desc == "发布"
                            && n.text.is_empty()
                            && n.bounds.top > screen.height() * 3 / 4
                    })
                    && tree.nodes.iter().any(|n| n.desc.starts_with("首页"))
                    && tree.nodes.iter().any(|n| n.desc == "我")
                    && !tree
                        .nodes
                        .iter()
                        .any(|n| n.class.ends_with("EditText") || n.text == "发笔记")
                {
                    return false;
                }
                // 「评论 12」是打开评论区的按钮，不是提交；真正提交评论时输入框在焦点里（提交键通常是「发送」）。
                hit && !(kind == "评论"
                    && !tree
                        .nodes
                        .iter()
                        .any(|n| n.focused && n.class.ends_with("EditText")))
            })
            // 严格操作优先，点赞权限不能覆盖同一位置的发送、关注或反向操作。
            .min_by_key(|(kind, _)| matches!(kind.as_str(), "like" | "点赞" | "赞"))
            .cloned()
    }

    pub async fn act(&self, action: &Action) -> Result<ActResult, GateError> {
        self.act_checked(action, false, None).await
    }

    pub(crate) async fn sample_tap(&self) -> Result<TapSample, GateError> {
        self.check_generation()?;
        let generation = self.takeover.generation();
        let frame = self.observe(ObserveMode::Tree).await?;
        Ok(TapSample {
            frame,
            generation,
            sampled: std::time::Instant::now(),
        })
    }

    pub(crate) async fn prepare_tap<'a>(
        &'a mut self,
        action: &'a Action,
        sample: Option<TapSample>,
    ) -> Result<PendingTap<'a, P>, GateError> {
        self.check_open()?;
        self.check_generation()?;
        let frame = match sample {
            Some(s)
                if s.generation == self.takeover.generation()
                    && s.sampled.elapsed() <= Duration::from_millis(120)
                    && s.frame.timings.total_ms <= 350 =>
            {
                s.frame
            }
            _ => self.observe(ObserveMode::Tree).await?,
        };
        Ok(PendingTap {
            gateway: self,
            action,
            frame,
        })
    }

    // 只由宿主核对前后两帧的搜索页和聚焦输入框后调用，不借用提交令牌。
    pub(crate) async fn search_enter(&self) -> Result<ActResult, GateError> {
        self.act_checked(
            &Action::Key {
                code: KEYCODE_ENTER,
            },
            true,
            None,
        )
        .await
    }

    pub(crate) fn check_generation(&self) -> Result<(), GateError> {
        if *self.observed_generation.lock().unwrap() != self.takeover.generation() {
            self.revoke();
            *self.last_tree.lock().unwrap() = None;
            return Err(GateError::TakenOver);
        }
        Ok(())
    }

    async fn act_checked(
        &self,
        action: &Action,
        search_enter: bool,
        fresh: Option<&Observation>,
    ) -> Result<ActResult, GateError> {
        self.check_open()?;
        self.check_generation()?;
        let guarded: Option<(String, String)> = match action {
            Action::Tap { x, y } | Action::LongPress { x, y, .. } => {
                // 只读任务不能依赖模型推理前的旧画面，也不能在控件树缺失时盲点。
                if self.read_only
                    || (self.last_tree.lock().unwrap().is_none() && !self.commit_buttons.is_empty())
                {
                    let sampled;
                    let obs = match fresh {
                        Some(frame) => frame,
                        None => {
                            sampled = self.observe(ObserveMode::Tree).await?;
                            &sampled
                        }
                    };
                    self.check_open()?;
                    if self.read_only
                        && !obs.tree.as_ref().is_some_and(|tree| {
                            nodes_at(tree, *x, *y).iter().any(|n| {
                                n.enabled
                                    && !n.password
                                    && (n.clickable
                                        || n.has_label()
                                        || n.class.ends_with("EditText"))
                            })
                        })
                    {
                        return Err(GateError::Device(anyhow::anyhow!(
                            "没有可核对的点击目标，未派发动作"
                        )));
                    }
                }
                self.last_tree
                    .lock()
                    .unwrap()
                    .as_ref()
                    .and_then(|tree| self.commit_hit(tree, *x, *y))
                    .map(|(k, s)| (k, s.describe()))
            }
            Action::Key { code }
                if !search_enter && (*code == KEYCODE_ENTER || *code == KEYCODE_NUMPAD_ENTER) =>
            {
                self.commit_buttons
                    .first()
                    .map(|(k, _)| (k.clone(), "<enter key>".into()))
            }
            _ => None,
        };
        if let Some((kind, button)) = guarded {
            let mut token = self.token.lock().unwrap();
            let allowed = token.as_deref() == Some(kind.as_str());
            if self.read_only || !allowed {
                log::warn!("gateway refused {kind} submit on {}", self.phone.serial());
                return Err(GateError::CommitDenied { kind, button });
            }
            *token = None; // consumed
        }
        // An observation above can span both takeover and release.
        self.check_open()?;
        let generation = self.takeover.generation();
        self.check_generation()?;
        *self.last_tree.lock().unwrap() = None;
        if matches!(
            action,
            Action::Swipe { .. } | Action::Tap { .. } | Action::Home | Action::Back
        ) {
            // Dropping the pending receipt cancels queued scrcpy gestures. A
            // write already in progress may have reached the phone.
            return tokio::select! {
                biased;
                _ = self.takeover.interrupted_since(generation) => Err(GateError::Device(
                    anyhow::anyhow!("手机已接管或连接已变化，请核对动作结果"))),
                result = self.phone.act(action) => result.map_err(GateError::Device),
            };
        }
        self.phone.act(action).await.map_err(GateError::Device)
    }

    /// Wait for the user to give the phone back. Polls; used by callers that choose to block.
    pub async fn wait_released(&self, poll: Duration) {
        while self.takeover.is_held() {
            tokio::time::sleep(poll).await;
        }
    }
}

#[cfg(test)]
pub(crate) mod tests {
    use super::*;
    use crate::phone::BoxFut;
    use std::collections::VecDeque;

    /// Fake phone. Shows `screens[0]` until the first action, then each action advances to the
    /// next screen (staying on the last one), like a real phone that changes only when touched.
    pub struct FakePhone {
        pub screens: Mutex<VecDeque<String>>,
        pub current: Mutex<String>,
        pub actions: Mutex<Vec<Action>>,
        /// The focused window's package, as the phone reports it (none: unknown).
        pub foreground: Mutex<Option<String>>,
        /// A screenshot that comes with every look (none: the screencap failed). A dump that does not parse next to a screenshot is a phone whose UI dump hangs.
        pub screenshot: Mutex<Option<Vec<u8>>>,
        /// The screen is off: the next `wake` lights it (once) and says so.
        pub asleep: Mutex<bool>,
    }

    impl FakePhone {
        pub fn new(screens: &[String]) -> Self {
            let mut q: VecDeque<String> = screens.iter().cloned().collect();
            let current = q.pop_front().unwrap_or_default();
            FakePhone {
                screens: Mutex::new(q),
                current: Mutex::new(current),
                actions: Mutex::new(vec![]),
                foreground: Mutex::new(None),
                screenshot: Mutex::new(None),
                asleep: Mutex::new(false),
            }
        }
        pub fn show(&self, xml: String) {
            *self.current.lock().unwrap() = xml;
        }
        /// The phone reports this app as the focused window from now on.
        pub fn focus(&self, package: &str) {
            *self.foreground.lock().unwrap() = Some(package.to_string());
        }
        /// Every look from now on comes with a screenshot.
        pub fn show_screenshot(&self) {
            *self.screenshot.lock().unwrap() = Some(vec![0x89, b'P', b'N', b'G']);
        }
    }

    impl Phone for FakePhone {
        fn serial(&self) -> &str {
            "fake"
        }
        fn observe(&self, _mode: ObserveMode) -> BoxFut<'_, Observation> {
            let xml = self.current.lock().unwrap().clone();
            let foreground = self.foreground.lock().unwrap().clone();
            let screenshot = self.screenshot.lock().unwrap().clone();
            Box::pin(async move {
                let mut o = Observation {
                    serial: "fake".into(),
                    foreground,
                    screenshot,
                    ..Default::default()
                };
                match UiTree::parse(&xml) {
                    Ok(t) => o.tree = Some(t),
                    Err(e) => o.tree_error = Some(e.to_string()),
                }
                o
            })
        }
        fn act<'a>(&'a self, action: &'a Action) -> BoxFut<'a, anyhow::Result<ActResult>> {
            self.actions.lock().unwrap().push(action.clone());
            if let Some(next) = self.screens.lock().unwrap().pop_front() {
                *self.current.lock().unwrap() = next;
            }
            Box::pin(async {
                Ok(ActResult {
                    ms: 1,
                    via: None,
                    first_change_ms: None,
                    control: None,
                })
            })
        }
        fn wake<'a>(&'a self) -> BoxFut<'a, anyhow::Result<bool>> {
            let was = std::mem::replace(&mut *self.asleep.lock().unwrap(), false);
            Box::pin(async move { Ok(was) })
        }
    }

    /// Build a dump from `(text, desc, [l,t,r,b], clickable)` nodes under a full-screen root.
    pub fn screen(nodes: &[(&str, &str, [i32; 4], bool)]) -> String {
        let mut s = String::from(
            r#"<?xml version='1.0' ?><hierarchy rotation="0"><node text="" class="android.widget.FrameLayout" package="com.xingin.xhs" content-desc="" bounds="[0,0][1080,1920]">"#,
        );
        for (text, desc, b, click) in nodes {
            s.push_str(&format!(
                r#"<node text="{text}" class="android.widget.TextView" package="com.xingin.xhs" content-desc="{desc}" clickable="{click}" bounds="[{},{}][{},{}]" />"#,
                b[0], b[1], b[2], b[3]
            ));
        }
        s.push_str("</node></hierarchy>");
        s
    }

    fn gateway(screens: &[String]) -> Gateway<FakePhone> {
        Gateway::new(
            FakePhone::new(screens),
            Takeover::default(),
            vec![(
                "reply".into(),
                Selector {
                    text_any: Some(vec!["发送".into()]),
                    ..Default::default()
                },
            )],
            vec![],
        )
    }

    #[tokio::test]
    async fn failed_tree_dump_keeps_the_screenshot_and_does_not_hide_the_next_gate() {
        let g = gateway(&[String::new()]);
        g.phone_ref().show_screenshot();
        let obs = g.observe(ObserveMode::Both).await.unwrap();
        assert!(obs.tree.is_none() && obs.tree_error.is_some());
        assert_eq!(obs.screenshot.as_deref(), Some(&b"\x89PNG"[..]));
        g.phone_ref()
            .show(screen(&[("验证码", "", [0, 0, 80, 40], false)]));
        assert!(matches!(
            g.observe(ObserveMode::Both).await,
            Err(GateError::HumanOnly(_))
        ));
    }

    #[tokio::test]
    async fn profile_follow_description_variants_need_the_same_permission() {
        for desc in [
            "关注",
            "关注按钮",
            "关注，按钮",
            "＋关注",
            " 关注 按钮 ",
            "关注,按钮",
            "关注按钮，双击即可关注",
        ] {
            let xml = screen(&[("", desc, [100, 500, 340, 584], false)]);
            let g = Gateway::new(
                FakePhone::new(&[xml]),
                Takeover::default(),
                crate::phone_task::commit_buttons(),
                vec![],
            );
            let tap = Action::Tap { x: 220, y: 542 };
            let result = g.act(&tap).await;
            assert!(
                matches!(result, Err(GateError::CommitDenied { ref kind, .. }) if kind == "关注"),
                "{desc}: {result:?}"
            );
            assert!(g.phone.actions.lock().unwrap().is_empty());
            g.grant("关注");
            g.act(&tap).await.unwrap();
            assert!(matches!(
                g.act(&tap).await,
                Err(GateError::CommitDenied { .. })
            ));
            assert_eq!(g.phone.actions.lock().unwrap().len(), 1);
        }
    }

    #[tokio::test]
    async fn profile_follow_guards_the_clickable_parent_but_not_the_next_card() {
        let xml = r#"<hierarchy><node class="FrameLayout" bounds="[0,0][1080,1920]">
            <node clickable="true" bounds="[100,500][340,584]">
                <node text="关注" bounds="[180,520][260,560]"/>
            </node>
            <node clickable="true" text="关注我们的理由" bounds="[350,500][880,584]"/>
        </node></hierarchy>"#;
        let g = Gateway::new(
            FakePhone::new(&[xml.into()]),
            Takeover::default(),
            crate::phone_task::commit_buttons(),
            vec![],
        );
        for action in [
            Action::Tap { x: 105, y: 542 },
            Action::LongPress {
                x: 320,
                y: 542,
                ms: None,
            },
        ] {
            assert!(
                matches!(g.act(&action).await, Err(GateError::CommitDenied { ref kind, .. }) if kind == "关注")
            );
        }
        assert!(g.phone.actions.lock().unwrap().is_empty());
        g.act(&Action::Tap { x: 400, y: 542 }).await.unwrap();
        assert_eq!(g.phone.actions.lock().unwrap().len(), 1);
    }

    #[tokio::test]
    async fn readonly_taps_recheck_the_screen_and_refuse_missing_evidence() {
        let g = Gateway::read_only(
            FakePhone::new(&[screen(&[("头像", "", [0, 0, 240, 84], true)])]),
            Takeover::default(),
        );
        let tap = Action::Tap { x: 120, y: 42 };
        g.observe(ObserveMode::Tree).await.unwrap();
        g.phone
            .show(screen(&[("", "关注按钮", [0, 0, 240, 84], false)]));
        assert!(matches!(
            g.act(&tap).await,
            Err(GateError::CommitDenied { .. })
        ));
        g.phone.show("无法读屏".into());
        assert!(g.act(&tap).await.is_err());
        g.phone.show(screen(&[]));
        assert!(g.act(&tap).await.is_err());
        assert!(g.phone.actions.lock().unwrap().is_empty());
    }

    #[tokio::test]
    async fn readonly_reverse_state_buttons_are_guarded_too() {
        for label in ["已关注", "已点赞", "已收藏", "已赞", "互相关注"] {
            let g = Gateway::read_only(
                FakePhone::new(&[screen(&[(label, "", [0, 0, 240, 84], true)])]),
                Takeover::default(),
            );
            let err = g.act(&Action::Tap { x: 120, y: 42 }).await.unwrap_err();
            assert!(
                matches!(err, GateError::CommitDenied { .. }),
                "{label}: {err:?}"
            );
            assert!(g.phone.actions.lock().unwrap().is_empty(), "{label}");
        }
    }

    #[tokio::test]
    async fn follow_permission_does_not_allow_unfollow() {
        let g = Gateway::new(
            FakePhone::new(&[screen(&[("已关注", "已关注按钮", [0, 0, 240, 84], true)])]),
            Takeover::default(),
            crate::phone_task::commit_buttons(),
            vec![],
        );
        g.grant("关注");
        assert!(
            matches!(g.act(&Action::Tap { x: 120, y: 42 }).await, Err(GateError::CommitDenied { ref kind, .. }) if kind == "取消关注")
        );
        assert!(g.phone.actions.lock().unwrap().is_empty());
    }

    #[tokio::test]
    async fn opening_the_comment_panel_is_not_a_commit_but_submitting_is() {
        // 「评论 0」只是打开评论区：没有焦点输入框，放行（真机 xhs 发送验证被误拦）。
        let s = screen(&[("评论 0", "", [0, 1500, 200, 1600], true)]);
        let g = Gateway::new(
            FakePhone::new(&[s]),
            Takeover::default(),
            crate::phone_task::commit_buttons(),
            vec![],
        );
        g.act(&Action::Tap { x: 100, y: 1550 }).await.unwrap();
        // 输入框在焦点里时，「评论」作为提交键仍要许可。
        let xml = r#"<hierarchy><node class="FrameLayout" bounds="[0,0][1080,1920]"><node class="android.widget.EditText" focused="true" text="" bounds="[0,1700][900,1800]"/><node text="评论" clickable="true" bounds="[900,1700][1080,1800]"/></node></hierarchy>"#;
        let g = Gateway::new(
            FakePhone::new(&[xml.into()]),
            Takeover::default(),
            crate::phone_task::commit_buttons(),
            vec![],
        );
        assert!(
            matches!(g.act(&Action::Tap { x: 990, y: 1750 }).await, Err(GateError::CommitDenied { ref kind, .. }) if kind == "评论")
        );
    }

    #[tokio::test]
    async fn a_confirmed_commit_is_allowed_once_then_denied_again() {
        let s = screen(&[("发送", "", [900, 1800, 1060, 1900], true)]);
        let g = gateway(&[s.clone(), s.clone(), s]);
        g.observe(ObserveMode::Tree).await.unwrap();
        g.grant("reply");
        g.act(&Action::Tap { x: 980, y: 1850 }).await.unwrap();
        g.observe(ObserveMode::Tree).await.unwrap();
        assert!(matches!(
            g.act(&Action::Tap { x: 980, y: 1850 }).await,
            Err(GateError::CommitDenied { .. })
        ));
        assert_eq!(g.phone.actions.lock().unwrap().len(), 1);
    }

    #[tokio::test]
    async fn refuses_submit_without_token_and_consumes_token() {
        let s = screen(&[
            ("发送", "", [900, 1800, 1060, 1900], true),
            ("取消", "", [0, 1800, 200, 1900], true),
        ]);
        let g = gateway(&[s.clone(), s.clone(), s.clone()]);
        g.observe(ObserveMode::Tree).await.unwrap();
        // tap on 取消 is fine
        g.act(&Action::Tap { x: 100, y: 1850 }).await.unwrap();
        // tap on 发送 without token is refused, and nothing reaches the phone
        g.observe(ObserveMode::Tree).await.unwrap();
        let err = g.act(&Action::Tap { x: 980, y: 1850 }).await.unwrap_err();
        assert!(matches!(err, GateError::CommitDenied { ref kind, .. } if kind == "reply"));
        assert_eq!(g.phone.actions.lock().unwrap().len(), 1);
        // with a token it goes through once
        g.grant("reply");
        g.act(&Action::Tap { x: 980, y: 1850 }).await.unwrap();
        g.observe(ObserveMode::Tree).await.unwrap();
        assert!(matches!(
            g.act(&Action::Tap { x: 980, y: 1850 }).await,
            Err(GateError::CommitDenied { .. })
        ));
        // Enter key counts as a submit when the skill has submit buttons
        assert!(matches!(
            g.act(&Action::Key { code: 66 }).await,
            Err(GateError::CommitDenied { .. })
        ));
    }

    #[tokio::test]
    async fn shadow_observation_preserves_the_same_xml_and_does_not_reuse_it_on_failure() {
        let xml = format!(
            "{}<!-- raw-only-marker -->",
            screen(&[("设置", "", [0, 0, 100, 100], true)])
        );
        let g = gateway(std::slice::from_ref(&xml));
        let obs = g.observe(ObserveMode::Tree).await.unwrap();
        let tree = obs.tree.unwrap();
        assert_eq!(tree.raw_xml(), Some(xml.as_str()));
        assert!(tree.nodes.iter().any(|node| node.text == "设置"));
        assert!(serde_json::to_value(&tree).unwrap().get("rawXml").is_none());
        assert!(!format!("{tree:?}").contains("raw-only-marker"));
        g.phone_ref().show("读屏失败".to_owned());
        let obs = g.observe(ObserveMode::Both).await.unwrap();
        assert!(obs.tree.is_none());
        assert!(obs.tree_error.is_some());
    }

    #[tokio::test]
    async fn taps_blind_trigger_a_look_first() {
        let s = screen(&[("发送", "", [900, 1800, 1060, 1900], true)]);
        let g = gateway(&[s]);
        assert!(matches!(
            g.act(&Action::Tap { x: 980, y: 1850 }).await,
            Err(GateError::CommitDenied { .. })
        ));
    }

    #[tokio::test]
    async fn freezes_on_only_you_screen_until_resolved() {
        let verify = screen(&[("请输入验证码", "", [0, 500, 1080, 600], false)]);
        let home = screen(&[("首页", "", [0, 1800, 200, 1900], true)]);
        let g = gateway(&[verify]);
        assert!(matches!(
            g.observe(ObserveMode::Tree).await,
            Err(GateError::HumanOnly(_))
        ));
        assert!(matches!(
            g.act(&Action::Back).await,
            Err(GateError::HumanOnly(_))
        ));
        assert!(g.phone.actions.lock().unwrap().is_empty());
        // the user enters the code by hand, then gives the phone back
        g.phone.show(home);
        g.resolve_human_only();
        g.observe(ObserveMode::Tree).await.unwrap();
        g.act(&Action::Back).await.unwrap();
    }

    #[tokio::test]
    async fn takeover_revokes_even_when_released_between_observations() {
        let g = gateway(&[screen(&[("发送", "", [900, 1800, 1080, 1900], true)])]);
        g.observe(ObserveMode::Tree).await.unwrap();
        g.grant("reply");
        g.takeover.take();
        g.takeover.release();
        g.observe(ObserveMode::Tree).await.unwrap();
        assert!(g.token.lock().unwrap().is_none());
        assert!(g.phone.actions.lock().unwrap().is_empty());
    }

    #[tokio::test]
    async fn handback_cancels_an_inflight_gesture_even_without_a_poll_while_held() {
        struct Queued;
        impl Phone for Queued {
            fn serial(&self) -> &str {
                "queued"
            }
            fn observe(&self, _: ObserveMode) -> BoxFut<'_, Observation> {
                unreachable!()
            }
            fn act<'a>(&'a self, _: &'a Action) -> BoxFut<'a, anyhow::Result<ActResult>> {
                Box::pin(std::future::pending())
            }
        }
        let g = Gateway::read_only(Queued, Takeover::default());
        let gesture = g.act(&Action::Back);
        tokio::pin!(gesture);
        assert!(
            tokio::time::timeout(Duration::from_millis(10), &mut gesture)
                .await
                .is_err()
        );
        g.takeover.take();
        g.takeover.release();
        assert!(matches!(
            tokio::time::timeout(Duration::from_secs(1), gesture).await,
            Ok(Err(GateError::Device(_)))
        ));
    }

    #[tokio::test]
    async fn takeover_blocks_everything() {
        let g = gateway(&[screen(&[])]);
        g.takeover.take();
        assert!(matches!(
            g.observe(ObserveMode::Tree).await,
            Err(GateError::TakenOver)
        ));
        assert!(matches!(
            g.act(&Action::Home).await,
            Err(GateError::TakenOver)
        ));
        g.takeover.release();
        assert!(matches!(
            g.act(&Action::Home).await,
            Err(GateError::TakenOver)
        ));
        g.observe(ObserveMode::Tree).await.unwrap();
        g.act(&Action::Home).await.unwrap();
    }
}
