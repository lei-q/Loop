//! Read-only Android tool surface. Device IDs, reservations and takeover belong to the host.
use super::{
    ShadowDevice, ShadowPolicy, ask_engine_once, focused_editable, offline_routes, screen_dims,
    single_dispatch, xhs_search_input,
};
use crate::{
    gateway::{Gateway, Takeover},
    phone::Phone,
    text_watch::{ScreenReader, Watch},
};
use anyhow::{Context, Result, bail, ensure};
use loop_device::{
    device::{Device, Observation, ObserveMode, normalize_input_text},
    uitree::{Node, UiTree},
};
use serde::Deserialize;
use serde_json::{Value, json};
use std::{path::Path, time::Duration};

#[derive(Deserialize, Debug)]
#[serde(tag = "tool", rename_all = "snake_case", deny_unknown_fields)]
pub enum Operation {
    Observe,
    Locate {
        selector: crate::selector::Selector,
    },
    Wait {
        condition: Value,
        #[serde(rename = "timeoutMs")]
        timeout_ms: u64,
    },
    Scroll {
        bounds: [i32; 4],
        direction: String,
    },
    Tap {
        x: i32,
        y: i32,
    },
    Text {
        text: String,
    },
    Key {
        code: i32,
    },
    Home,
    Launch {
        package: String,
    },
    Navigate {
        keyword: Option<String>,
        category: Option<String>,
    },
    Diagnose,
    Watch {
        region: [u8; 4],
        #[serde(rename = "durationMs")]
        duration_ms: u64,
        #[serde(rename = "intervalMs")]
        interval_ms: u64,
        until: Option<String>,
    },
}

impl Operation {
    pub fn kind(&self) -> &'static str {
        match self {
            Self::Observe => "observe",
            Self::Locate { .. } => "locate",
            Self::Wait { .. } => "wait",
            Self::Scroll { .. } => "scroll",
            Self::Tap { .. } => "tap",
            Self::Text { .. } => "text",
            Self::Key { .. } => "key",
            Self::Home => "home",
            Self::Launch { .. } => "launch",
            Self::Navigate { .. } => "navigate",
            Self::Diagnose => "diagnose",
            Self::Watch { .. } => "watch",
        }
    }
}

fn checked<'a>(frame: &'a Observation, app: &str) -> Result<&'a UiTree> {
    let tree = frame.tree.as_ref().context("读屏失败")?;
    ensure!(
        frame.is_in_foreground(app) && tree.package() == Some(app),
        "请先在指定手机上打开目标应用"
    );
    ensure!(
        !tree.nodes.iter().any(|n| n.password) && !crate::popups::is_system_package(app),
        "当前页面不能由外部工具读取"
    );
    ensure!(
        crate::popups::find(tree, Some(app), &[], &[], true).is_none(),
        "请先处理手机弹窗"
    );
    Ok(tree)
}

fn describe(
    frame: &Observation,
    app: &str,
    selector: Option<&crate::selector::Selector>,
) -> Result<Value> {
    let tree = checked(frame, app)?;
    let nodes = if let Some(selector) = selector {
        selector.validate()?;
        selector.find_all(tree)
    } else {
        tree.interesting().collect()
    };
    let panel = crate::popups::comment_panel(tree).map(|(list, _)| list.idx);
    let visible: Vec<&Node> = nodes
        .into_iter()
        .filter(|n| {
            n.package == app && !n.bounds.is_empty() && !n.password && n.short_class() != "EditText"
        })
        .collect();
    let clip = |text: &str| text.chars().take(128).collect::<String>();
    let rows: Vec<_> = visible.iter().take(120).map(|n| {
        let b = n.bounds;
        json!({
            "text": clip(&n.text), "desc": clip(&n.desc), "id": clip(&n.id),
            "enabled": n.enabled, "selected": n.selected, "scrollable": n.scrollable || panel == Some(n.idx), "bounds": [b.left,b.top,b.right,b.bottom]
        })
    }).collect();
    Ok(
        json!({"app":app,"activity":frame.foreground,"count":visible.len(),"truncated":visible.len()>rows.len(),"elements":rows,
            "scrollTargets": tree.nodes.iter().filter(|n| n.package == app && n.scrollable && !n.bounds.is_empty()).map(|n| { let b=n.bounds; json!({"bounds":[b.left,b.top,b.right,b.bottom],"class":n.short_class()}) }).collect::<Vec<_>>() }),
    )
}

const DOUYIN: &str = "com.ss.android.ugc.aweme";
const CATEGORIES: [&str; 4] = ["综合", "视频", "用户", "直播"];

fn category_tab<'a>(frame: &'a Observation, keyword: &str, category: &str) -> Option<&'a Node> {
    let tree = checked(frame, DOUYIN).ok()?;
    if !frame
        .foreground
        .as_deref()?
        .ends_with(".SearchResultActivity")
        || focused_editable(frame).is_some()
    {
        return None;
    }
    let root = tree.root_bounds();
    let mut fields = tree.interesting().filter(|n| {
        n.package == DOUYIN
            && n.enabled
            && n.short_class() == "EditText"
            && n.text == keyword
            && n.bounds.top < root.height() / 5
    });
    let field = fields.next()?;
    if fields.next().is_some() {
        return None;
    }
    let mut tabs: Vec<_> = tree
        .interesting()
        .filter(|n| {
            n.package == DOUYIN
                && n.enabled
                && !n.checked
                && CATEGORIES.contains(&n.text.as_str())
                && (n.desc.is_empty() || n.desc == n.text)
                && n.bounds.top >= field.bounds.bottom
                && n.bounds.bottom <= root.height() / 4
        })
        .collect();
    let bottom = tabs.iter().min_by_key(|n| n.bounds.top)?.bounds.bottom;
    tabs.retain(|n| n.bounds.top < bottom);
    let mut unique = std::collections::HashSet::new();
    if tabs.len() < 2
        || tabs.iter().any(|n| !unique.insert(&n.text))
        || tabs.iter().filter(|n| n.selected).count() != 1
    {
        return None;
    }
    tabs.into_iter().find(|n| n.text == category)
}

pub(super) fn category_action(frame: &Observation, request: &Value, action: &Value) -> bool {
    let (Some(word), Some(category)) = (request["keyword"].as_str(), request["category"].as_str())
    else {
        return false;
    };
    let Some(tab) = category_tab(frame, word, category) else {
        return false;
    };
    let b = tab.bounds;
    !tab.selected
        && action["kind"] == "tap"
        && action["target"]["text"] == category
        && action.get("x").is_none()
        && action.get("y").is_none()
        && action["target"]["bounds"] == json!([b.left, b.top, b.right, b.bottom])
}

const XHS: &str = "com.xingin.xhs";

pub(super) fn search_entry(frame: &Observation, action: &Value) -> bool {
    let Ok(tree) = checked(frame, XHS) else {
        return false;
    };
    if !frame
        .foreground
        .as_deref()
        .is_some_and(|fg| fg.ends_with(".IndexActivityV2"))
        || tree
            .nodes
            .iter()
            .any(|n| n.short_class() == "EditText" || (!n.package.is_empty() && n.package != XHS))
    {
        return false;
    }
    let mut matches = tree
        .nodes
        .iter()
        .filter(|n| n.text == "搜索" || n.desc == "搜索");
    let Some(n) = matches.next() else {
        return false;
    };
    let b = n.bounds;
    matches.next().is_none()
        && n.package == XHS
        && n.clickable
        && n.enabled
        && !n.checked
        && !n.selected
        && (n.text.is_empty() || n.text == "搜索")
        && (n.desc.is_empty() || n.desc == "搜索")
        && action["kind"] == "tap"
        && action.get("x").is_none()
        && action.get("y").is_none()
        && action["target"][if n.text == "搜索" { "text" } else { "desc" }] == "搜索"
        && action["target"]["bounds"] == json!([b.left, b.top, b.right, b.bottom])
}

/// 一次授权只允许从当前首页点一次搜索。使用离线引擎并核对操作前后的应用版本。
pub async fn explore_search<P: Phone>(
    phone: P,
    takeover: Takeover,
    root: &Path,
    out: &Path,
    part: &crate::idle::Partition,
) -> Result<String> {
    ensure!(part.app == XHS && !takeover.is_held(), "当前分区不可探索");
    let env = phone
        .app_environment(XHS)
        .await
        .context("无法核对应用版本")?;
    let mut bridge = ShadowDevice::make(
        phone,
        takeover,
        crate::runlog::new_id("explore"),
        &out.join("host-audit.jsonl"),
        true,
    )?;
    bridge.policy = Some(ShadowPolicy::batch(XHS));
    let start = dispatch(
        &mut bridge,
        root,
        out,
        XHS,
        json!({"operation":"explore_search"}),
    )
    .await?
    .context("缺少起点")?;
    let end = landing(&bridge, XHS, None, None).await?;
    ensure!(
        focused_editable(&end).is_some_and(|field| field.text.is_empty()),
        "搜索框内有内容"
    );
    let current = bridge
        .gateway
        .phone_ref()
        .app_environment(XHS)
        .await
        .context("无法核对落点版本")?;
    ensure!(
        current == env && !bridge.gateway.takeover().is_held(),
        "探索环境已变化"
    );
    super::save_search_route(
        root,
        part,
        bridge.gateway.serial(),
        &env,
        &start,
        &end,
        true,
    )
    .await
}

async fn dispatch<P: Phone>(
    bridge: &mut ShadowDevice<P>,
    root: &Path,
    dir: &Path,
    app: &str,
    mut request: Value,
) -> Result<Option<Observation>> {
    let frame = bridge.gateway.observe(ObserveMode::Both).await?;
    let tree = checked(&frame, app)?;
    let (width, height) = screen_dims(&frame).context("无法读取实际屏幕尺寸")?;
    request["app"] = json!(app);
    request["activity"] = json!(
        frame
            .foreground
            .as_deref()
            .and_then(|s| s.split_once('/'))
            .context("前台页面未知")?
            .1
    );
    request["treeXml"] = json!(tree.raw_xml().context("缺少同帧结构")?);
    request["screen"] = json!({"width":width,"height":height});
    let serial = bridge.gateway.serial().to_owned();
    let reply = ask_engine_once(
        root,
        &offline_routes(),
        dir,
        &serial,
        "android.plan",
        request.clone(),
    )
    .await?;
    let mut action = reply["action"].clone();
    if request["operation"] == "search" {
        let current = bridge.gateway.observe(ObserveMode::Tree).await?;
        checked(&current, app)?;
        ensure!(
            frame.foreground == current.foreground && focused_editable(&current).is_none(),
            "页面已经变化，请重新观察"
        );
    }
    let expected = match request["operation"].as_str() {
        Some("explore_search") => app == XHS && search_entry(&frame, &action),
        Some("category") => app == DOUYIN && category_action(&frame, &request, &action),
        Some("scroll") => action["kind"] == "swipe" && action["container"] == request["bounds"],
        Some("search") => {
            action["kind"] == "navigate"
                && action["package"] == app
                && action["keyword"] == request["keyword"]
        }
        Some("input") => {
            action["kind"] == "text"
                && action["text"] == request["keyword"]
                && action.get("clear").is_none()
                && xhs_search_input(&frame)
        }
        Some("enter") => {
            action["kind"] == "key"
                && action["key"] == "ENTER"
                && xhs_search_input(&frame)
                && focused_editable(&frame)
                    .is_some_and(|n| request["keyword"] == normalize_input_text(&n.text))
        }
        _ => false,
    };
    ensure!(expected, "当前页面、搜索框或滚动容器不符合只读操作要求");
    if request["operation"] == "category" {
        action["searchTab"] = json!({"keyword":request["keyword"], "category":request["category"]});
    }
    let start = (request["operation"] == "explore_search").then(|| frame.clone());
    if start.is_some() {
        action["exploreSearch"] = json!(true);
    }
    bridge.last_frame = Some(frame);
    let params = json!({"runId":bridge.run_id,"deviceId":serial,"actionId":request["operation"],"action":action});
    let result = bridge.request("device.act", &params).await?;
    ensure!(
        result["outcomeUnknown"] != true,
        "动作结果未知，请人工核对，避免重复操作"
    );
    ensure!(result["ok"] == true, "操作被拦截或页面已变化，请重新观察");
    Ok(start)
}

async fn landing<P: Phone>(
    bridge: &ShadowDevice<P>,
    app: &str,
    keyword: Option<&str>,
    category: Option<&str>,
) -> Result<Observation> {
    let deadline = tokio::time::Instant::now() + Duration::from_secs(8);
    loop {
        let frame = tokio::time::timeout_at(deadline, bridge.gateway.observe(ObserveMode::Tree))
            .await
            .context("搜索落点核对超时")??;
        let tree = checked(&frame, app)?;
        let found = if let (Some(word), Some(tab)) = (keyword, category) {
            category_tab(&frame, word, tab).is_some_and(|n| n.selected)
        } else if let Some(word) = keyword {
            let labels = |text: &str| {
                tree.interesting()
                    .any(|n| n.package == app && (n.text == text || n.desc == text))
            };
            let tabs = ["综合", "视频", "用户", "直播", "笔记", "商品"]
                .into_iter()
                .filter(|s| labels(s))
                .count();
            tabs >= 2
                && tree.interesting().any(|n| {
                    n.package == app
                        && n.text == word
                        && (n.short_class() == "EditText"
                            || n.bounds.top < tree.root_bounds().height() / 5)
                })
        } else {
            xhs_search_input(&frame)
        };
        if found {
            return Ok(frame);
        }
        ensure!(
            tokio::time::Instant::now() < deadline,
            "搜索页面与预期不符，请重新观察"
        );
        tokio::time::sleep(Duration::from_millis(250)).await;
    }
}

pub async fn execute(
    device: Device,
    takeover: Takeover,
    root: &Path,
    out: &Path,
    app: &str,
    op: Operation,
) -> Result<Value> {
    ensure!(!takeover.is_held(), "手机已被接管");
    let result = tokio::select! {
        biased;
        _ = takeover.interrupted() => bail!("手机已被接管，请核对当前页面"),
        result = tokio::time::timeout(Duration::from_secs(75), run(device, takeover.clone(), root, out, app, op)) => result,
    };
    result.context("设备请求超时，结果待核对，避免重复操作")?
}

/// Alma MCP 的底层手机适配器。它只执行已经由 LOOP 工具 schema 限制的
/// observe/locate/wait/diagnose/scroll/navigate，不启动旧的模型规划循环。
pub async fn execute_native(
    device: Device,
    takeover: Takeover,
    app: &str,
    op: Operation,
) -> Result<Value> {
    ensure!(!takeover.is_held(), "手机已被接管");
    ensure!(
        app.len() <= 255
            && app.contains('.')
            && app
                .bytes()
                .all(|b| b.is_ascii_alphanumeric() || b"._".contains(&b)),
        "请提供有效的包名"
    );
    let result = tokio::select! {
        biased;
        _ = takeover.interrupted() => bail!("手机已被接管，请核对当前页面"),
        result = tokio::time::timeout(Duration::from_secs(75), run_native(device, takeover.clone(), app, op)) => result,
    };
    result.context("设备请求超时，结果待核对，避免重复操作")?
}

async fn run_native(device: Device, takeover: Takeover, app: &str, op: Operation) -> Result<Value> {
    if matches!(op, Operation::Diagnose) {
        let checks = loop_device::diagnostics::diagnose(&device, app, &Default::default()).await?;
        return Ok(serde_json::to_value(checks)?);
    }
    // 启动和回到桌面不要求目标应用已经在前台，否则任务永远迈不出第一步。
    if let Operation::Launch { package } = &op {
        ensure!(package == app, "只能启动当前绑定应用");
        let result = device
            .act(&loop_device::device::Action::Launch {
                package: package.clone(),
            })
            .await?;
        let mut after = device.observe(ObserveMode::Tree).await;
        for _ in 0..6 {
            let ready = after.is_in_foreground(app)
                && after
                    .tree
                    .as_ref()
                    .is_some_and(|tree| tree.package() == Some(app));
            if ready {
                break;
            }
            tokio::time::sleep(Duration::from_millis(800)).await;
            after = device.observe(ObserveMode::Tree).await;
        }
        checked(&after, app)?;
        return Ok(
            json!({"operation":"launch","action":result,"observation":describe(&after, app, None)?}),
        );
    }
    if matches!(op, Operation::Home) {
        let result = device.act(&loop_device::device::Action::Home).await?;
        tokio::time::sleep(Duration::from_millis(300)).await;
        return Ok(
            json!({"operation":"home","action":result,"foreground":device.foreground().await.ok().flatten()}),
        );
    }
    let before = device.observe(ObserveMode::Tree).await;
    checked(&before, app)?;
    match op {
        Operation::Observe => describe(&before, app, None),
        Operation::Locate { selector } => describe(&before, app, Some(&selector)),
        Operation::Wait {
            condition,
            timeout_ms,
        } => {
            let root = std::env::temp_dir();
            let out = root.join(crate::runlog::new_id("alma-native"));
            std::fs::create_dir_all(&out)?;
            let mut bridge = ShadowDevice::make(
                single_dispatch(device),
                takeover,
                crate::runlog::new_id("alma-native"),
                &out.join("host-audit.jsonl"),
                true,
            )?;
            bridge.policy = Some(ShadowPolicy::batch(app));
            bridge.last_frame = Some(before);
            let serial = bridge.gateway.serial().to_owned();
            bridge.request("device.waitUntil", &json!({"runId":bridge.run_id,"deviceId":serial,"timeoutMs":timeout_ms,"condition":condition})).await
        }
        Operation::Scroll { bounds, direction } => {
            ensure!(
                matches!(direction.as_str(), "up" | "down" | "left" | "right"),
                "不支持的滚动方向"
            );
            let [left, top, right, bottom] = bounds;
            ensure!(right > left && bottom > top, "滚动区域无效");
            let observed_panel = before
                .tree
                .as_ref()
                .and_then(|tree| crate::popups::comment_panel(tree).map(|(node, _)| node.idx));
            let scroll_node = before.tree.as_ref().and_then(|tree| {
                tree.nodes.iter().find(|node| {
                    node.package == app
                        && (node.scrollable || observed_panel == Some(node.idx))
                        && node.bounds.left == left
                        && node.bounds.top == top
                        && node.bounds.right == right
                        && node.bounds.bottom == bottom
                })
            });
            ensure!(
                scroll_node.is_some(),
                "滚动区域不是当前页面已观察到的可滚动容器，请先重新读取页面。请使用最近 observe 返回的 scrollTargets.bounds"
            );
            let x = (left + right) / 2;
            let y = (top + bottom) / 2;
            let dx = ((right - left) / 3).max(80);
            let dy = ((bottom - top) / 3).max(120);
            let (x1, y1, x2, y2) = match direction.as_str() {
                "up" => (x, y + dy, x, y - dy),
                "down" => (x, y - dy, x, y + dy),
                "left" => (x + dx, y, x - dx, y),
                _ => (x - dx, y, x + dx, y),
            };
            let result = device
                .act(&loop_device::device::Action::Swipe {
                    x1,
                    y1,
                    x2,
                    y2,
                    ms: Some(300),
                })
                .await?;
            tokio::time::sleep(Duration::from_millis(400)).await;
            let after = device.observe(ObserveMode::Tree).await;
            checked(&after, app)?;
            Ok(
                json!({"operation":"scroll","action":result,"observation":describe(&after, app, None)?}),
            )
        }
        Operation::Tap { x, y } => {
            ensure!(
                before
                    .tree
                    .as_ref()
                    .is_some_and(|tree| tree.nodes.iter().any(|node| {
                        node.package == app
                            && node.clickable
                            && node.enabled
                            && x >= node.bounds.left
                            && x <= node.bounds.right
                            && y >= node.bounds.top
                            && y <= node.bounds.bottom
                    })),
                "点击位置不是当前页面已观察到的可点击控件，请先重新读取页面"
            );
            let result = device
                .act(&loop_device::device::Action::Tap { x, y })
                .await?;
            tokio::time::sleep(Duration::from_millis(300)).await;
            let after = device.observe(ObserveMode::Tree).await;
            checked(&after, app)?;
            Ok(
                json!({"operation":"tap","action":result,"observation":describe(&after, app, None)?}),
            )
        }
        Operation::Text { text } => {
            ensure!(
                !text.is_empty()
                    && text.chars().count() <= 200
                    && !text.chars().any(char::is_control),
                "输入文本无效"
            );
            ensure!(
                focused_editable(&before).is_some(),
                "当前页面没有已聚焦输入框，请先重新读取页面"
            );
            let result = device
                .act(&loop_device::device::Action::Text { text })
                .await?;
            let after = device.observe(ObserveMode::Tree).await;
            checked(&after, app)?;
            Ok(
                json!({"operation":"text","action":result,"observation":describe(&after, app, None)?}),
            )
        }
        Operation::Key { code } => {
            ensure!(matches!(code, 4 | 66 | 67), "仅支持返回、回车和删除按键");
            let result = device
                .act(&loop_device::device::Action::Key { code })
                .await?;
            tokio::time::sleep(Duration::from_millis(250)).await;
            let after = device.observe(ObserveMode::Tree).await;
            checked(&after, app)?;
            Ok(
                json!({"operation":"key","action":result,"observation":describe(&after, app, None)?}),
            )
        }
        Operation::Home | Operation::Launch { .. } => bail!("内部错误：启动和桌面动作应已提前处理"),
        Operation::Navigate { keyword, category } => {
            if let Some(tab) = category.as_deref() {
                ensure!(
                    app == DOUYIN && keyword.is_some() && CATEGORIES.contains(&tab),
                    "分类仅适用于抖音关键词搜索"
                );
            }
            if let Some(word) = keyword.as_deref() {
                ensure!(
                    !word.trim().is_empty()
                        && word.chars().count() <= 100
                        && !word.chars().any(char::is_control),
                    "无效搜索词"
                );
            }
            if app == "com.xingin.xhs" {
                device
                    .act(&loop_device::device::Action::OpenSearch {
                        package: app.to_owned(),
                        keyword: None,
                    })
                    .await?;
                tokio::time::sleep(Duration::from_millis(500)).await;
                let page = device.observe(ObserveMode::Tree).await;
                checked(&page, app)?;
                if let Some(word) = keyword.as_deref() {
                    let field = focused_editable(&page).context("搜索输入框已变化")?;
                    let current = normalize_input_text(&field.text);
                    ensure!(
                        current.is_empty() || current == word,
                        "搜索框已有其他文字，请手动清空后再试"
                    );
                    if current.is_empty() {
                        device
                            .act(&loop_device::device::Action::Text {
                                text: word.to_owned(),
                            })
                            .await?;
                    }
                    device
                        .act(&loop_device::device::Action::Key { code: 66 })
                        .await?;
                }
            } else if app == DOUYIN {
                device
                    .act(&loop_device::device::Action::OpenSearch {
                        package: app.to_owned(),
                        keyword: keyword.clone(),
                    })
                    .await?;
                tokio::time::sleep(Duration::from_millis(500)).await;
                if let (Some(word), Some(tab)) = (keyword.as_deref(), category.as_deref()) {
                    let page = device.observe(ObserveMode::Tree).await;
                    let target = category_tab(&page, word, tab)
                        .context("无法唯一识别搜索分类，请重新观察")?;
                    if !target.selected {
                        let b = target.bounds;
                        device
                            .act(&loop_device::device::Action::Tap {
                                x: (b.left + b.right) / 2,
                                y: (b.top + b.bottom) / 2,
                            })
                            .await?;
                    }
                }
            } else {
                bail!("仅支持小红书搜索入口、小红书和抖音关键词搜索");
            }
            tokio::time::sleep(Duration::from_millis(400)).await;
            let after = device.observe(ObserveMode::Tree).await;
            checked(&after, app)?;
            Ok(json!({"operation":"navigate","observation":describe(&after, app, None)?}))
        }
        Operation::Diagnose | Operation::Watch { .. } => unreachable!(),
    }
}

async fn run(
    device: Device,
    takeover: Takeover,
    root: &Path,
    out: &Path,
    app: &str,
    op: Operation,
) -> Result<Value> {
    ensure!(
        app.len() <= 255
            && app.contains('.')
            && app
                .bytes()
                .all(|b| b.is_ascii_alphanumeric() || b"._".contains(&b)),
        "请提供有效的包名"
    );
    if matches!(op, Operation::Diagnose) {
        let checks = loop_device::diagnostics::diagnose(&device, app, &Default::default()).await?;
        return Ok(serde_json::to_value(checks)?);
    }
    if let Operation::Watch {
        region,
        duration_ms,
        interval_ms,
        until,
    } = op
    {
        ensure!(duration_ms <= 60_000, "外部监测每次最多 60 秒");
        let gw = Gateway::read_only(ScreenReader(device), takeover);
        let watch = Watch {
            package: app.into(),
            region,
            duration_ms,
            interval_ms,
            until,
        };
        let mut rows = std::collections::VecDeque::new();
        let stats = watch
            .run(&gw, |delta| {
                for item in delta {
                    if rows.len() >= 80 {
                        rows.pop_front();
                    }
                    rows.push_back(item);
                }
                Ok(())
            })
            .await?;
        return Ok(json!({"summary":stats,"recent":rows}));
    }
    let serial = device.serial.clone();
    let mut bridge = ShadowDevice::make(
        single_dispatch(device),
        takeover,
        crate::runlog::new_id("android"),
        &out.join("host-audit.jsonl"),
        true,
    )?;
    bridge.policy = Some(ShadowPolicy::batch(app));
    bridge.search_app = Some(app.into());
    let before = bridge.gateway.observe(ObserveMode::Tree).await?;
    checked(&before, app)?;
    match op {
        Operation::Observe => describe(&before, app, None),
        Operation::Locate { selector } => describe(&before, app, Some(&selector)),
        Operation::Wait {
            condition,
            timeout_ms,
        } => {
            bridge.last_frame = Some(before);
            let params = json!({"runId":bridge.run_id,"deviceId":serial,"timeoutMs":timeout_ms,"condition":condition});
            bridge.request("device.waitUntil", &params).await
        }
        Operation::Scroll { bounds, direction } => {
            ensure!(
                matches!(direction.as_str(), "up" | "down" | "left" | "right"),
                "不支持的滚动方向"
            );
            dispatch(
                &mut bridge,
                root,
                out,
                app,
                json!({"operation":"scroll","bounds":bounds,"direction":direction}),
            )
            .await?;
            tokio::time::sleep(Duration::from_millis(400)).await;
            let after = bridge.gateway.observe(ObserveMode::Tree).await?;
            describe(&after, app, None)
        }
        Operation::Navigate { keyword, category } => {
            if let Some(tab) = category.as_deref() {
                ensure!(
                    app == DOUYIN && keyword.is_some() && CATEGORIES.contains(&tab),
                    "分类仅适用于抖音关键词搜索"
                );
            }
            if let Some(word) = keyword.as_deref() {
                ensure!(
                    !word.trim().is_empty()
                        && word.chars().count() <= 100
                        && !word.chars().any(char::is_control),
                    "无效搜索词"
                );
            }
            match app {
                "com.xingin.xhs" => {
                    if !xhs_search_input(&before) {
                        dispatch(&mut bridge, root, out, app, json!({"operation":"search"}))
                            .await?;
                    }
                    let page = landing(&bridge, app, None, None).await?;
                    let Some(word) = keyword.as_deref() else {
                        return Ok(json!({"app":app,"destination":"search"}));
                    };
                    let field = focused_editable(&page).context("搜索输入框已变化")?;
                    let current = normalize_input_text(&field.text);
                    ensure!(
                        current.is_empty() || current == word,
                        "搜索框已有其他文字，请手动清空后再试"
                    );
                    if current.is_empty() {
                        dispatch(
                            &mut bridge,
                            root,
                            out,
                            app,
                            json!({"operation":"input","keyword":word}),
                        )
                        .await?;
                    }
                    dispatch(
                        &mut bridge,
                        root,
                        out,
                        app,
                        json!({"operation":"enter","keyword":word}),
                    )
                    .await?;
                }
                DOUYIN if keyword.is_some() => {
                    let word = keyword.as_deref().unwrap();
                    let mut page = before;
                    let ready = page
                        .foreground
                        .as_deref()
                        .is_some_and(|s| s.ends_with(".SearchResultActivity"))
                        && checked(&page, app)?.interesting().any(|n| {
                            n.package == app && n.short_class() == "EditText" && n.text == word
                        });
                    if !ready {
                        dispatch(
                            &mut bridge,
                            root,
                            out,
                            app,
                            json!({"operation":"search","keyword":word}),
                        )
                        .await?;
                        page = landing(&bridge, app, Some(word), None).await?;
                    }
                    if let Some(tab) = category.as_deref() {
                        let target = category_tab(&page, word, tab)
                            .context("无法唯一识别搜索分类，请重新观察")?;
                        if target.selected {
                            return describe(&page, app, None);
                        }
                        dispatch(
                            &mut bridge,
                            root,
                            out,
                            app,
                            json!({"operation":"category","keyword":word,"category":tab}),
                        )
                        .await?;
                    } else if !ready {
                        return describe(&page, app, None);
                    }
                }
                _ => bail!("仅支持小红书搜索入口、小红书和抖音关键词搜索"),
            }
            let page = landing(&bridge, app, keyword.as_deref(), category.as_deref()).await?;
            describe(&page, app, None)
        }
        Operation::Watch { .. } | Operation::Diagnose => unreachable!(),
        Operation::Tap { .. }
        | Operation::Text { .. }
        | Operation::Key { .. }
        | Operation::Home
        | Operation::Launch { .. } => {
            bail!("legacy engine 不支持该手机写动作，请使用 Alma MCP runtime")
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    #[test]
    fn category_only_accepts_the_current_query_and_top_tab() {
        let old = json!({"result":{"schemaVersion":1,"capabilities":["android.plan"]}});
        assert!(super::super::supports_android_plan(
            &old,
            &json!({"operation":"search"})
        ));
        assert!(!super::super::supports_android_plan(
            &old,
            &json!({"operation":"category"})
        ));
        let xml = r#"<hierarchy><node package="com.ss.android.ugc.aweme" bounds="[0,0][720,1280]">
            <node package="com.ss.android.ugc.aweme" class="android.widget.EditText" text="狗狗" bounds="[96,56][596,128]"/>
            <node package="com.ss.android.ugc.aweme" text="综合" selected="true" bounds="[54,158][114,202]"/>
            <node package="com.ss.android.ugc.aweme" text="视频" bounds="[159,158][219,202]"/>
            <node package="com.ss.android.ugc.aweme" text="视频" selected="true" bounds="[100,220][240,260]"/>
        </node></hierarchy>"#;
        let mut frame = Observation {
            foreground: Some(format!("{DOUYIN}/.SearchResultActivity")),
            tree: Some(UiTree::parse(xml).unwrap()),
            ..Default::default()
        };
        let request = json!({"keyword":"狗狗","category":"视频"});
        let tap = json!({"kind":"tap","target":{"text":"视频","bounds":[159,158,219,202]}});
        assert!(category_action(&frame, &request, &tap));
        assert!(category_tab(&frame, "狗狗", "综合").unwrap().selected);
        let mut wrong = tap.clone();
        wrong["target"]["bounds"] = json!([100, 220, 240, 260]);
        assert!(!category_action(&frame, &request, &wrong));
        for updated in [
            xml.replace("狗狗", "书桌"),
            xml.replace("视频", "发送"),
            xml.replace("220", "158"),
        ] {
            frame.tree = Some(UiTree::parse(&updated).unwrap());
            assert!(!category_action(&frame, &request, &tap));
        }
    }
    #[test]
    fn external_calls_reject_unlisted_operations_and_sensitive_screens() {
        assert!(serde_json::from_value::<Operation>(json!({"tool":"tap","text":"发送"})).is_err());
        assert!(
            serde_json::from_value::<Operation>(json!({"tool":"navigate","uri":"unknown"}))
                .is_err()
        );
        let mut frame = Observation {
            foreground: Some("a.app/.Main".into()),
            ..Default::default()
        };
        let xml = r#"<hierarchy><node package="a.app" bounds="[0,0][1080,2400]"><node package="a.app" text="搜索" bounds="[10,10][100,100]"/></node></hierarchy>"#;
        frame.tree = Some(UiTree::parse(xml).unwrap());
        assert_eq!(describe(&frame, "a.app", None).unwrap()["count"], 1);
        assert!(describe(&frame, "b.app", None).is_err());
        frame.tree = Some(UiTree::parse(&xml.replace("text=", "password=\"true\" text=")).unwrap());
        assert!(describe(&frame, "a.app", None).is_err());
    }
}
