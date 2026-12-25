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
    device::{Device, Observation, ObserveMode},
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
    Navigate {
        keyword: Option<String>,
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
            "enabled": n.enabled, "scrollable": n.scrollable, "bounds": [b.left,b.top,b.right,b.bottom]
        })
    }).collect();
    Ok(
        json!({"app":app,"activity":frame.foreground,"count":visible.len(),"truncated":visible.len()>rows.len(),"elements":rows}),
    )
}

async fn dispatch<P: Phone>(
    bridge: &mut ShadowDevice<P>,
    root: &Path,
    dir: &Path,
    app: &str,
    mut request: Value,
) -> Result<()> {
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
    let action = &reply["action"];
    if request["operation"] == "search" {
        let current = bridge.gateway.observe(ObserveMode::Tree).await?;
        checked(&current, app)?;
        ensure!(
            frame.foreground == current.foreground && focused_editable(&current).is_none(),
            "页面已经变化，请重新观察"
        );
    }
    let expected = match request["operation"].as_str() {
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
                && focused_editable(&frame).is_some_and(|n| request["keyword"] == n.text)
        }
        _ => false,
    };
    ensure!(expected, "当前页面、搜索框或滚动容器不符合只读操作要求");
    bridge.last_frame = Some(frame);
    let params = json!({"runId":bridge.run_id,"deviceId":serial,"actionId":request["operation"],"action":action});
    let result = bridge.request("device.act", &params).await?;
    ensure!(
        result["outcomeUnknown"] != true,
        "动作结果未知，请人工核对，避免重复操作"
    );
    ensure!(result["ok"] == true, "操作被拦截或页面已变化，请重新观察");
    Ok(())
}

async fn landing<P: Phone>(
    bridge: &ShadowDevice<P>,
    app: &str,
    keyword: Option<&str>,
) -> Result<Observation> {
    let deadline = tokio::time::Instant::now() + Duration::from_secs(8);
    loop {
        let frame = tokio::time::timeout_at(deadline, bridge.gateway.observe(ObserveMode::Tree))
            .await
            .context("搜索落点核对超时")??;
        let tree = checked(&frame, app)?;
        let found = if let Some(word) = keyword {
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
        Operation::Navigate { keyword } => {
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
                    let page = landing(&bridge, app, None).await?;
                    let Some(word) = keyword.as_deref() else {
                        return Ok(json!({"app":app,"destination":"search"}));
                    };
                    let field = focused_editable(&page).context("搜索输入框已变化")?;
                    ensure!(
                        field.text.is_empty() || field.text == word,
                        "搜索框已有其他文字，请手动清空后再试"
                    );
                    if field.text.is_empty() {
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
                "com.ss.android.ugc.aweme" if keyword.is_some() => {
                    dispatch(
                        &mut bridge,
                        root,
                        out,
                        app,
                        json!({"operation":"search","keyword":keyword}),
                    )
                    .await?;
                }
                _ => bail!("仅支持小红书搜索入口、小红书和抖音关键词搜索"),
            }
            let page = landing(&bridge, app, keyword.as_deref()).await?;
            describe(&page, app, None)
        }
        Operation::Watch { .. } | Operation::Diagnose => unreachable!(),
    }
}

#[cfg(test)]
mod tests {
    use super::*;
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
