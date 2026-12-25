use super::tap_target;
use loop_device::device::Observation;
use loop_device::uitree::Node;
use serde_json::Value;

fn unique<'a>(frame: &'a Observation, raw: &Value) -> Option<&'a Node> {
    let locator = raw["target"]["locator"].as_object()?;
    if locator.is_empty() || raw.get("x").is_some() || raw.get("y").is_some() {
        return None;
    }
    let tree = frame.tree.as_ref()?;
    let package = frame.foreground_package()?;
    let mut matches = tree.nodes.iter().filter(|n| {
        !n.bounds.is_empty()
            && n.bounds.right > 0
            && n.bounds.bottom > 0
            && locator.iter().all(|(key, value)| {
                let actual = match key.as_str() {
                    "text" => n.text.trim(),
                    "content_desc" => n.desc.trim(),
                    "resource_id" => n.id.as_str(),
                    _ => return false,
                };
                !actual.is_empty() && value.as_str() == Some(actual)
            })
    });
    let hit = matches.next()?;
    if matches.next().is_some() || hit.package != package || !hit.enabled || hit.password {
        return None;
    }
    let b = hit.bounds;
    if raw["target"]["bounds"] != serde_json::json!([b.left, b.top, b.right, b.bottom]) {
        return None;
    }
    if raw["kind"] == "longPress" && !hit.long_clickable {
        return None;
    }
    Some(hit)
}

fn unchanged(a: &Node, b: &Node) -> bool {
    a.enabled
        && b.enabled
        && !a.password
        && !b.password
        && a.package == b.package
        && a.id == b.id
        && a.class == b.class
        && a.text == b.text
        && a.desc == b.desc
        && a.clickable == b.clickable
        && a.checked == b.checked
        && a.selected == b.selected
}

/// 编号与旧动作按落点核对。明确的文字或资源 ID 还要在两次完整观察中各唯一命中。
pub(super) fn current(before: &Observation, now: &Observation, raw: &Value) -> bool {
    let Some((x, y)) = tap_target(raw) else {
        return false;
    };
    let (Some(old), Some(new)) = (before.tree.as_ref(), now.tree.as_ref()) else {
        return false;
    };
    if raw["target"].get("locator").is_some() {
        let (Some(a), Some(b)) = (unique(before, raw), unique(now, raw)) else {
            return false;
        };
        if !unchanged(a, b) {
            return false;
        }
    }
    let (Some(a), Some(b)) = (
        crate::selector::node_at(old, x, y),
        crate::selector::node_at(new, x, y),
    ) else {
        return false;
    };
    if !a.enabled || !b.enabled || a.password || b.password || a.package != b.package {
        return false;
    }
    if raw["kind"] == "longPress" && (!b.long_clickable || !unchanged(a, b)) {
        return false;
    }
    let target = &raw["target"];
    if target.get("locator").is_none()
        && ["text", "desc", "resource_id"]
            .iter()
            .all(|key| target[*key].as_str().is_none_or(str::is_empty))
    {
        return true;
    }
    // 可点击容器的子节点也可能承载按钮文字，例如列表刷新后同一格已换成另一个项目。
    let labels = |tree: &loop_device::uitree::UiTree, hit: &Node| {
        let mut labels: Vec<_> = crate::selector::nodes_at(tree, x, y)
            .into_iter()
            .filter(|n| {
                n.has_label()
                    && n.bounds.width() as i64 * n.bounds.height() as i64
                        <= i64::from(hit.bounds.width()) * i64::from(hit.bounds.height())
            })
            .map(|n| {
                (
                    n.id.clone(),
                    n.text.clone(),
                    n.desc.clone(),
                    n.enabled,
                    n.password,
                )
            })
            .collect();
        labels.sort();
        labels
    };
    unchanged(a, b) && labels(old, a) == labels(new, b)
}
