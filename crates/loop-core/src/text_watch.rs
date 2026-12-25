//! Foreground-only text changes. Keep one frame in memory and never write screen text to logs.
use crate::{gateway::Gateway, phone::Phone, popups};
use anyhow::{Context, Result, bail, ensure};
use loop_device::{
    device::{Device, Observation, ObserveMode},
    uitree::{Rect, UiTree},
};
use serde::{Deserialize, Serialize};
use std::collections::BTreeMap;
use tokio::time::{Duration, Instant, sleep_until, timeout_at};

/// Percentages of the current app window, independent of density or wm size overrides.
#[derive(Debug, Clone, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct Watch {
    pub package: String,
    pub region: [u8; 4],
    pub duration_ms: u64,
    pub interval_ms: u64,
    pub until: Option<String>,
}

#[derive(Debug, Clone, Serialize, PartialEq)]
#[serde(rename_all = "camelCase")]
pub struct TextChange {
    pub at_ms: i64,
    pub kind: &'static str,
    pub text: String,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub previous: Option<String>,
}

#[derive(Debug, Serialize)]
pub struct Summary {
    pub frames: usize,
    pub changes: usize,
    pub matched: bool,
}

/// Avoid waking the phone, retrying lost connections, or changing any device state.
pub struct ScreenReader(pub Device);
impl Phone for ScreenReader {
    fn serial(&self) -> &str {
        &self.0.serial
    }
    fn observe(&self, _mode: ObserveMode) -> crate::phone::BoxFut<'_, Observation> {
        Box::pin(self.0.observe(ObserveMode::Tree))
    }
    fn act<'a>(
        &'a self,
        _: &'a loop_device::device::Action,
    ) -> crate::phone::BoxFut<'a, Result<loop_device::device::ActResult>> {
        Box::pin(async { bail!("监测期间只允许读屏") })
    }
}

type Frame = BTreeMap<String, (String, Rect)>;

impl Watch {
    pub fn validate(&self) -> Result<()> {
        let [l, t, r, b] = self.region;
        ensure!(
            l < r && t < b && r <= 100 && b <= 100,
            "监测区域需要左、上、右、下四个 0–100 的百分数"
        );
        ensure!(
            (250..=60_000).contains(&self.interval_ms)
                && (500..=3_600_000).contains(&self.duration_ms),
            "时限为 0.5 秒至 1 小时，间隔为 0.25 至 60 秒"
        );
        ensure!(
            self.until
                .as_ref()
                .is_none_or(|s| !s.trim().is_empty() && s.len() <= 512),
            "等待的文字为空或过长"
        );
        ensure!(
            self.package.contains('.')
                && self.package.len() <= 255
                && self
                    .package
                    .bytes()
                    .all(|c| c.is_ascii_alphanumeric() || b"._".contains(&c)),
            "应用包名无效"
        );
        Ok(())
    }

    fn frame(&self, tree: &UiTree) -> Result<Frame> {
        ensure!(
            tree.package() == Some(&self.package),
            "窗口已切换，监测结束"
        );
        ensure!(!tree.nodes.iter().any(|n| n.password), "敏感页面，监测结束");
        ensure!(
            popups::find(tree, Some(&self.package), &[], &[], true).is_none(),
            "遇到弹窗，监测结束"
        );
        let root = tree.root_bounds();
        ensure!(!root.is_empty(), "无法确定窗口边界");
        let [l, t, r, b] = self.region.map(i64::from);
        let mut frame = Frame::new();
        for n in tree
            .interesting()
            .filter(|n| n.has_label() && n.package == self.package && n.short_class() != "EditText")
        {
            let (x, y) = n.bounds.center();
            let (x, y) = (
                100 * (i64::from(x) - i64::from(root.left)),
                100 * (i64::from(y) - i64::from(root.top)),
            );
            let (w, h) = (i64::from(root.width()), i64::from(root.height()));
            if !(l * w..r * w).contains(&x) || !(t * h..b * h).contains(&y) {
                continue;
            }
            let label = if n.text.trim().is_empty() {
                n.desc.trim()
            } else {
                n.text.trim()
            };
            if label.is_empty() {
                continue;
            }
            ensure!(
                label.len() <= 4096 && frame.len() < 1024,
                "监测内容过多，请缩小区域"
            );
            frame
                .entry(label.into())
                .or_insert_with(|| (n.id.clone(), n.bounds));
        }
        Ok(frame)
    }

    pub async fn run<P: Phone>(
        &self,
        gateway: &Gateway<P>,
        mut emit: impl FnMut(Vec<TextChange>) -> Result<()>,
    ) -> Result<Summary> {
        self.validate()?;
        let start = Instant::now();
        let end = start + Duration::from_millis(self.duration_ms);
        let mut previous = Frame::new();
        let mut summary = Summary {
            frames: 0,
            changes: 0,
            matched: false,
        };
        while Instant::now() < end {
            let next = Instant::now() + Duration::from_millis(self.interval_ms);
            let read_limit = end.min(Instant::now() + Duration::from_secs(15));
            let obs = match timeout_at(read_limit, gateway.observe(ObserveMode::Tree)).await {
                Ok(result) => result?,
                Err(_) if read_limit == end && summary.frames > 0 => break,
                Err(_) => bail!("读屏超时"),
            };
            if let Some(err) = obs.tree_error {
                if loop_device::adb::is_lost(&err) {
                    bail!("手机已断开")
                }
                if err.contains("SMA") {
                    bail!("手机正在执行 SMA，监测结束")
                }
                bail!("读屏失败，监测结束");
            }
            ensure!(
                obs.is_in_foreground(&self.package),
                "应用已离开前台，监测结束"
            );
            let current = self.frame(obs.tree.as_ref().context("未取得控件树")?)?;
            let delta = changes(previous, &current, crate::runlog::now_ms());
            ensure!(!gateway.takeover().is_held(), "手机已被接管");
            summary.frames += 1;
            summary.changes += delta.len();
            if !delta.is_empty() {
                emit(delta)?;
            }
            if self.until.as_ref().is_some_and(|s| current.contains_key(s)) {
                summary.matched = true;
                break;
            }
            previous = current;
            tokio::select! {
                biased;
                _=gateway.takeover().interrupted()=>bail!("手机已被接管"),
                _=sleep_until(end.min(next))=>{}
            }
        }
        Ok(summary)
    }
}

/// Match by value first, so moving a list does not repeat every comment. Only associate
/// different values with a control if its identifier is unique or its bounds are unchanged.
fn changes(mut old: Frame, current: &Frame, at_ms: i64) -> Vec<TextChange> {
    let mut delta = Vec::new();
    let mut new = Vec::new();
    for (text, position) in current {
        if old.remove(text).is_none() {
            new.push((text, position));
        }
    }
    for (text, (id, bounds)) in new {
        let unique = !id.is_empty()
            && current.values().filter(|(k, _)| k == id).count() == 1
            && old.values().filter(|(k, _)| k == id).count() == 1;
        let previous = old
            .iter()
            .find(|(_, (k, b))| k == id && (unique || b == bounds))
            .map(|(s, _)| s.clone());
        if let Some(prior) = &previous {
            old.remove(prior);
        }
        delta.push(TextChange {
            at_ms,
            kind: if previous.is_some() {
                "changed"
            } else {
                "added"
            },
            text: text.clone(),
            previous,
        });
    }
    for text in old.into_keys() {
        delta.push(TextChange {
            at_ms,
            kind: "removed",
            text,
            previous: None,
        });
    }
    delta
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::gateway::{Takeover, tests::FakePhone};
    fn spec() -> Watch {
        Watch {
            package: "video.app".into(),
            region: [0, 50, 100, 100],
            interval_ms: 250,
            duration_ms: 1500,
            until: None,
        }
    }
    fn xml() -> String {
        r#"<hierarchy><node package="video.app" bounds="[0,0][1080,1920]">
        <node package="video.app" bounds="[100,50][200,100]" text="outside"/>
        <node package="video.app" bounds="[100,980][200,1050]" text="商品"/>
        <node package="video.app" bounds="[100,1100][200,1200]" text="商品"/>
        <node package="video.app" bounds="[100,1300][200,1350]" text="下载 30%" resource-id="progress"/>
        <node package="video.app" bounds="[100,1450][200,1550]" text="评论"/>
        <node package="other.app" bounds="[100,1550][200,1700]" text="other"/>
        </node></hierarchy>"#.into()
    }
    #[test]
    fn deltas_and_unchanged_frames() -> Result<()> {
        let options = spec();
        let first = options.frame(&UiTree::parse(&xml())?)?;
        assert_eq!(first.len(), 3);
        assert!(changes(first.clone(), &first, 1).is_empty());
        let updated = xml()
            .replace("下载 30%", "下载 50%")
            .replace("评论", "")
            .replace("outside", "人数 88")
            .replace("[100,50][200,100]", "[100,1600][200,1700]");
        let next = options.frame(&UiTree::parse(&updated)?)?;
        let delta = changes(first, &next, 2);
        assert_eq!(delta.len(), 3);
        assert!(
            delta
                .iter()
                .any(|d| d.kind == "changed" && d.previous.as_deref() == Some("下载 30%"))
        );
        assert!(
            delta
                .iter()
                .any(|d| d.kind == "added" && d.text == "人数 88")
        );
        assert!(
            delta
                .iter()
                .any(|d| d.kind == "removed" && d.text == "评论")
        );
        Ok(())
    }
    #[tokio::test]
    async fn stop_at_target_or_takeover() -> Result<()> {
        let phone = FakePhone::new(&[xml()]);
        phone.focus("video.app");
        let takeover = Takeover::default();
        let gw = Gateway::read_only(phone, takeover.clone());
        let mut options = spec();
        options.until = Some("商品".into());
        assert!(options.run(&gw, |_| Ok(())).await?.matched);
        options.until = None;
        let tick = async {
            tokio::time::sleep(Duration::from_millis(30)).await;
            takeover.take();
            takeover.release();
        };
        let (result, _) = tokio::join!(options.run(&gw, |_| Ok(())), tick);
        assert!(result.is_err());
        assert!(gw.phone_ref().actions.lock().unwrap().is_empty());
        Ok(())
    }
}
