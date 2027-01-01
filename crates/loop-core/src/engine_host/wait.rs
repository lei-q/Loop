use super::{ShadowDevice, focused_editable, same_window};
use crate::{gateway::GateError, phone::Phone, popups};
use anyhow::{Context, Result, ensure};
use loop_device::{
    device::{Observation, ObserveMode},
    uitree::UiTree,
};
use serde::Deserialize;
use serde_json::{Value, json};
use std::time::Duration;
use tokio::time::{Instant, sleep_until, timeout_at};

#[derive(Deserialize)]
#[serde(tag = "kind", rename_all = "snake_case", deny_unknown_fields)]
enum Condition {
    Text {
        value: String,
        #[serde(default)]
        gone: bool,
    },
    Id {
        value: String,
        #[serde(default)]
        gone: bool,
    },
    Package {
        value: String,
    },
    Activity {
        value: String,
    },
    InputFocused,
    ListUpdated,
    Stable,
}

impl Condition {
    fn validate(&self) -> Result<()> {
        match self {
            Self::Text { value, .. }
            | Self::Id { value, .. }
            | Self::Package { value }
            | Self::Activity { value } => {
                ensure!(
                    !value.trim().is_empty() && value.len() <= 512,
                    "等待条件为空或过长"
                );
            }
            _ => {}
        }
        Ok(())
    }

    fn matches(&self, frame: &Observation, tree: &UiTree, reference: Option<&Observation>) -> bool {
        let visible = || {
            tree.nodes
                .iter()
                .filter(|n| !n.bounds.is_empty() && !n.password)
        };
        match self {
            Self::Text { value, gone } => {
                visible().any(|n| n.text == *value || n.desc == *value) != *gone
            }
            Self::Id { value, gone } => {
                visible().any(|n| n.id == *value || n.short_id() == value) != *gone
            }
            Self::Package { value } => frame.is_in_foreground(value),
            Self::Activity { value } => frame
                .foreground
                .as_deref()
                .and_then(|f| f.split_once('/'))
                .is_some_and(|(_, activity)| activity == value),
            Self::InputFocused => focused_editable(frame).is_some(),
            Self::ListUpdated | Self::Stable => {
                let Some(previous) = reference else {
                    return false;
                };
                let Some(old) = &previous.tree else {
                    return false;
                };
                if !same_window(previous, frame) {
                    return false;
                }
                if matches!(self, Self::Stable) {
                    // 时间、点赞数和视频标题会持续变化。稳定性只比较布局与交互状态。
                    return layout(old).eq(layout(tree));
                }
                let current = list_labels(tree);
                !current.is_empty() && current != list_labels(old)
            }
        }
    }
}

fn layout(
    tree: &UiTree,
) -> impl Iterator<Item = (&str, &str, loop_device::uitree::Rect, bool, bool)> {
    tree.nodes.iter().map(|n| {
        (
            n.class.as_str(),
            n.id.as_str(),
            n.bounds,
            n.focused,
            n.selected,
        )
    })
}

fn list_labels(tree: &UiTree) -> Vec<(&str, &str)> {
    let mut inside = vec![false; tree.nodes.len()];
    let mut labels = Vec::new();
    for n in &tree.nodes {
        inside[n.idx] = n.scrollable || n.parent.is_some_and(|i| inside[i]);
        if inside[n.idx] && n.has_label() && !n.password && !n.bounds.is_empty() {
            labels.push((n.text.as_str(), n.desc.as_str()));
        }
    }
    labels
}

impl<P: Phone> ShadowDevice<P> {
    pub(super) async fn wait_until(&mut self, params: &Value) -> Result<Value> {
        ensure!(
            !self.halted && params["runId"].as_str() == Some(self.run_id.as_str()),
            "等待请求不属于可用运行"
        );
        let ms = params["timeoutMs"]
            .as_u64()
            .filter(|v| (1..=10_000).contains(v))
            .context("无效的等待时限")?;
        let condition: Condition = serde_json::from_value(params["condition"].clone())?;
        condition.validate()?;
        let start = Instant::now();
        self.initial_frame = None;
        let include_frame = params["returnFrame"] == true;
        let generation = self.gateway.takeover().generation();
        let deadline = start + Duration::from_millis(ms);
        let mut polls = 0u32;
        // 等待开始后旧帧失效，下一次动作必须使用新观察。列表与初始帧比较，布局与前一帧比较。
        let mut reference = self.last_frame.take();
        if !matches!(condition, Condition::ListUpdated) {
            reference = None;
        }
        let status = loop {
            if Instant::now() >= deadline {
                break "timeout";
            }
            polls += 1;
            let frame = match timeout_at(deadline, self.gateway.observe(ObserveMode::Tree)).await {
                Err(_) => break "tree_timeout",
                Ok(Err(GateError::TakenOver)) => break "takeover",
                Ok(Err(GateError::HumanOnly(_))) => break "human_only",
                Ok(Err(e)) => return Err(e.into()),
                Ok(Ok(frame)) => frame,
            };
            if self.gateway.takeover().is_held()
                || self.gateway.takeover().generation() != generation
            {
                break "takeover";
            }
            let Some(tree) = &frame.tree else {
                break match frame.tree_error.as_deref() {
                    Some(err) if err.to_ascii_lowercase().contains("unauthorized") => {
                        "device_unauthorized"
                    }
                    Some(err) if err.contains("timed out") => "tree_timeout",
                    Some(err) if loop_device::adb::is_lost(err) => "device_offline",
                    _ => "tree_unavailable",
                };
            };
            let pkg = frame.foreground_package();
            if frame.tree_error.is_some()
                || tree.nodes.is_empty()
                || pkg.is_none()
                || tree.nodes.iter().any(|n| n.password)
            {
                break "tree_unavailable";
            }
            if popups::find(tree, pkg, &[], &[], true).is_some() {
                break "popup";
            }
            // During a cold start either the focus or the tree can still be
            // the launcher. Poll only across this specific transition.
            let launching = matches!(&condition, Condition::Package { value }
                if self.policy.as_ref().is_none_or(|p| p.matches_app(Some(value)))
                    && [pkg, tree.package()].into_iter().all(|part| part.is_some_and(|name|
                        name == value || (crate::teach::is_launcher(name) && name != "com.android.systemui"))));
            if !launching && self.policy.as_ref().is_some_and(|p| !p.matches_app(pkg)) {
                break "outside_target_app";
            }
            if !launching && tree.package() != pkg {
                break "tree_unavailable";
            }
            if tree.package() == pkg && condition.matches(&frame, tree, reference.as_ref()) {
                if include_frame && super::usable_tree_frame(&frame) {
                    let observation = super::observation_reply(&frame)?;
                    self.last_frame = Some(frame);
                    return Ok(json!({"status":"matched", "polls":polls,
                        "ms":start.elapsed().as_millis(), "observation":observation}));
                }
                break "matched";
            }
            if matches!(condition, Condition::Stable)
                || (matches!(condition, Condition::ListUpdated)
                    && reference
                        .as_ref()
                        .is_none_or(|previous| !same_window(previous, &frame)))
            {
                reference = Some(frame);
            }
            tokio::select! {
                biased;
                _ = self.gateway.takeover().interrupted() => break "takeover",
                _ = sleep_until(deadline.min(Instant::now() + Duration::from_millis(250))) => {}
            }
        };
        Ok(json!({"status":status, "polls":polls, "ms":start.elapsed().as_millis()}))
    }
}
