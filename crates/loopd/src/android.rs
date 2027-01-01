//! CLI and stdio MCP use the same bounded desktop transport. Never replay a lost request.
use anyhow::{Context, Result, ensure};
use loop_core::android_bridge::request;
use serde_json::{Value, json};
use tokio::io::{AsyncBufReadExt, BufReader};

fn active_task_id(conn: &rusqlite::Connection, thread_id: &str, args: &Value) -> Option<String> {
    let requested_task = std::env::var("LOOP_PHONE_TASK_ID")
        .ok()
        .filter(|id| !id.is_empty());
    if let Some(task) = requested_task {
        return conn.query_row(
            "SELECT id FROM errand WHERE id=? AND thread_id=? AND status IN ('running','asking','need_you','paused')",
            rusqlite::params![task, thread_id],
            |row| row.get(0),
        ).ok();
    }
    let phone_id = args["phoneId"].as_str()?;
    let package = args["package"].as_str();
    conn.query_row(
        "SELECT id FROM errand WHERE thread_id=? AND phone_id=? AND status IN ('running','asking','need_you','paused') AND (? IS NULL OR app IS NULL OR app=?) ORDER BY created_at DESC LIMIT 1",
        rusqlite::params![thread_id, phone_id, package, package],
        |row| row.get(0),
    ).ok()
}

fn persist_android_receipt(tool: &str, args: &Value, result: &Value) {
    let Some(operation) = tool.strip_prefix("loop_android_") else {
        return;
    };
    if !matches!(
        operation,
        "devices" | "observe" | "locate" | "wait" | "diagnose" | "scroll" | "navigate"
    ) {
        return;
    }
    let (Some(path), Ok(thread_id)) = (
        std::env::var_os("LOOP_DB").map(std::path::PathBuf::from),
        std::env::var("LOOP_PHONE_RECEIPT_THREAD"),
    ) else {
        return;
    };
    let id = loop_core::runlog::new_id("alma-phone");
    let evidence = result.to_string();
    let Ok(conn) = rusqlite::Connection::open(path) else {
        return;
    };
    let task_id = active_task_id(&conn, &thread_id, args);
    let _ = record_task_evidence(&conn, task_id.as_deref(), operation, result);
    let _ = conn.execute(
        "INSERT INTO alma_phone_receipt(id,thread_id,tool,operation,evidence,created_at,phone_task_id) VALUES(?,?,?,?,?,?,?)",
        rusqlite::params![id, thread_id, "android", operation, evidence, loop_core::runlog::now_ms(), task_id],
    );
}

fn action_outcome_unknown(result: &Value) -> bool {
    result["outcome_unknown"] == true
        || result["outcomeUnknown"] == true
        || result["error_code"]
            .as_str()
            .is_some_and(|code| code.ends_with("_unknown") || code == "device_offline")
}

fn record_task_evidence(
    conn: &rusqlite::Connection,
    task_id: Option<&str>,
    operation: &str,
    result: &Value,
) -> rusqlite::Result<()> {
    let Some(task_id) = task_id else {
        return Ok(());
    };
    let (steps_raw, history_raw): (String, String) = conn.query_row(
        "SELECT steps,history FROM errand WHERE id=? AND status IN ('running','asking','need_you','paused')",
        [task_id],
        |row| Ok((row.get(0)?, row.get(1)?)),
    )?;
    let mut steps: Vec<String> = serde_json::from_str(&steps_raw).unwrap_or_default();
    let mut history: Vec<Value> = serde_json::from_str(&history_raw).unwrap_or_default();
    let action = matches!(operation, "scroll" | "navigate");
    let unknown = action_outcome_unknown(result);
    let label = if unknown {
        format!("{operation} 结果未知，请先核对手机")
    } else if action {
        format!("已执行 {operation}，结果待核验")
    } else {
        format!("已读取 {operation}")
    };
    steps.push(label.clone());
    history.push(json!({"package":result["package"],"action":{"kind":operation,"source":"alma-mcp","outcomeUnknown":unknown},"result":label,"evidence":result}));
    conn.execute(
        "UPDATE errand SET steps=?,history=? WHERE id=? AND status IN ('running','asking','need_you','paused')",
        rusqlite::params![serde_json::to_string(&steps).unwrap_or_else(|_| "[]".into()), serde_json::to_string(&history).unwrap_or_else(|_| "[]".into()), task_id],
    )?;
    Ok(())
}

fn tools() -> Vec<Value> {
    let mut result = Vec::new();
    let text = json!({"type":"string","minLength":1});
    let region = json!({"type":"array","items":{"type":"integer"},"minItems":4,"maxItems":4});
    let mut add = |name: &str, description: &str, extra: Value, mut required: Vec<&str>| {
        let mut properties = extra;
        if name != "devices" {
            properties["phoneId"] = text.clone();
            properties["package"] = text.clone();
            required.extend(["phoneId", "package"]);
        }
        result.push(json!({"name":format!("loop_android_{name}"),"description":description,
            "annotations":{"readOnlyHint":!matches!(name,"scroll"|"navigate"),"destructiveHint":matches!(name,"scroll"|"navigate")},
            "inputSchema":{"type":"object","additionalProperties":false,"properties":properties,"required":required}}));
    };
    add(
        "devices",
        "List registered Loop phones, task occupancy and takeover",
        json!({}),
        vec![],
    );
    add(
        "observe",
        "Read visible elements of the foreground app",
        json!({}),
        vec![],
    );
    add(
        "locate",
        "Find visible elements by resource ID, text or description",
        json!({"selector":{"type":"object","properties":{"id":text,"text":text,"desc":text,"text_contains":text,"scrollable":{"type":"boolean"}},"additionalProperties":false}}),
        vec!["selector"],
    );
    add(
        "wait",
        "Wait for text, id, package, activity, input_focused, stable or list_updated",
        json!({"condition":{"type":"object","properties":{"kind":text,"value":text,"gone":{"type":"boolean"}},"required":["kind"]},"timeoutMs":{"type":"integer","minimum":1,"maximum":10000}}),
        vec!["condition", "timeoutMs"],
    );
    add(
        "scroll",
        "Scroll one visible container identified by observed bounds",
        json!({"bounds":region,"direction":{"enum":["up","down","left","right"]}}),
        vec!["bounds", "direction"],
    );
    add(
        "navigate",
        "Open Xiaohongshu search, or search Xiaohongshu or Douyin. Optional category on Douyin only.",
        json!({"keyword":text,"category":{"enum":["综合","视频","用户","直播"]}}),
        vec![],
    );
    add(
        "diagnose",
        "Read app process, resources, exits and reader health",
        json!({}),
        vec![],
    );
    add(
        "watch",
        "Read text changes in [left,top,right,bottom] percent of current window",
        json!({"region":region,"durationMs":{"type":"integer","minimum":500,"maximum":60000},"intervalMs":{"type":"integer","minimum":250,"maximum":60000},"until":text}),
        vec!["region", "durationMs", "intervalMs"],
    );
    result
}

fn arguments(name: &str, mut args: Value) -> Result<Value> {
    let entry = tools()
        .into_iter()
        .find(|t| t["name"] == format!("loop_android_{name}"))
        .context("未知的 Android 工具")?;
    let schema = &entry["inputSchema"];
    let obj = args.as_object_mut().context("参数需要是 JSON 对象")?;
    ensure!(
        obj.keys().all(|k| schema["properties"].get(k).is_some()),
        "存在不支持的参数"
    );
    for field in schema["required"].as_array().unwrap() {
        ensure!(
            obj.contains_key(field.as_str().unwrap()),
            "缺少参数 {field}"
        );
    }
    obj.insert("tool".into(), json!(name));
    Ok(args)
}

pub async fn cli(args: &[String]) -> Result<()> {
    let name = args.first().context(
        "loopd android <devices|observe|locate|wait|scroll|navigate|diagnose|watch> [JSON]",
    )?;
    ensure!(args.len() <= 2, "请使用单个 JSON 参数对象");
    let raw = args.get(1).map(String::as_str).unwrap_or("{}");
    let value = request(arguments(name, serde_json::from_str(raw)?)?).await?;
    println!("{value}");
    Ok(())
}

async fn reply(r: Value) -> Option<Value> {
    let id = r.get("id")?;
    let result = match r["method"].as_str() {
        Some("initialize") => {
            json!({"protocolVersion":"2025-06-18","capabilities":{"tools":{}},"serverInfo":{"name":"loop-android","version":env!("CARGO_PKG_VERSION")}})
        }
        Some("ping") => json!({}),
        Some("tools/list") => json!({"tools":tools()}),
        Some("tools/call") => {
            let params = &r["params"];
            let result: anyhow::Result<Value> = async {
                let tool = params["name"]
                    .as_str()
                    .and_then(|s| s.strip_prefix("loop_android_"))
                    .context("未知的工具")?;
                let args = arguments(
                    tool,
                    params
                        .get("arguments")
                        .cloned()
                        .unwrap_or_else(|| json!({})),
                )?;
                let value = request(args).await?;
                let call_args = params
                    .get("arguments")
                    .cloned()
                    .unwrap_or_else(|| json!({}));
                persist_android_receipt(
                    params["name"].as_str().unwrap_or_default(),
                    &call_args,
                    &value,
                );
                Ok(value)
            }
            .await;
            match result {
                Ok(value) => json!({"content":[{"type":"text","text":value.to_string()}]}),
                Err(error) => {
                    json!({"isError":true,"content":[{"type":"text","text":error.to_string()}]})
                }
            }
        }
        _ => {
            return Some(
                json!({"jsonrpc":"2.0","id":id,"error":{"code":-32601,"message":"Method not found"}}),
            );
        }
    };
    Some(json!({"jsonrpc":"2.0","id":id,"result":result}))
}

pub async fn mcp() -> Result<()> {
    let mut lines = BufReader::new(tokio::io::stdin()).lines();
    let mut pending = tokio::task::JoinSet::<Option<Value>>::new();
    let mut calls = std::collections::HashMap::<Value, tokio::task::AbortHandle>::new();
    let mut eof = false;
    while !eof || !pending.is_empty() {
        tokio::select! {
            line = lines.next_line(), if !eof => {
                let Some(line) = line? else { eof = true; continue; };
                let Ok(msg) = serde_json::from_str::<Value>(&line) else {
                    println!("{}",json!({"jsonrpc":"2.0","id":null,"error":{"code":-32700,"message":"Parse error"}}));
                    continue;
                };
                if msg["method"] == "notifications/cancelled" {
                    if let Some(handle) = calls.remove(&msg["params"]["requestId"]) {
                        handle.abort();
                    }
                } else if let Some(id) = msg.get("id").cloned() {
                    if calls.contains_key(&id) || pending.len() >= 8 {
                        println!("{}",json!({"jsonrpc":"2.0","id":id,"error":{"code":-32600,"message":"Duplicate or busy"}}));
                        continue;
                    }
                    calls.insert(id, pending.spawn(reply(msg)));
                }
            },
            done = pending.join_next_with_id(), if !pending.is_empty() => {
                if let Some(Ok((task, Some(msg)))) = done {
                    if calls.get(&msg["id"]).is_some_and(|handle| handle.id() == task) {
                        calls.remove(&msg["id"]);
                        println!("{msg}");
                    }
                }
            }
        }
    }
    Ok(())
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn receipt_binding_requires_the_explicit_active_task() -> anyhow::Result<()> {
        let store = loop_core::Store::memory()?;
        let thread = loop_core::chat::new_thread(&store, "并发手机任务", &[])?;
        let first = loop_core::phone_task::create(&store, &thread, "m1", "usb", "读取一", None)?;
        let second = loop_core::phone_task::create(&store, &thread, "m2", "usb", "读取二", None)?;
        unsafe {
            std::env::set_var("LOOP_PHONE_TASK_ID", &second);
        }
        assert_eq!(
            active_task_id(
                &store.conn(),
                &thread,
                &json!({"phoneId":"usb","package":""})
            )
            .as_deref(),
            Some(second.as_str())
        );
        unsafe {
            std::env::set_var("LOOP_PHONE_TASK_ID", "forged");
        }
        assert_eq!(
            active_task_id(
                &store.conn(),
                &thread,
                &json!({"phoneId":"usb","package":""})
            ),
            None
        );
        unsafe {
            std::env::remove_var("LOOP_PHONE_TASK_ID");
        }
        assert_ne!(first, second);
        Ok(())
    }

    #[test]
    fn action_receipt_updates_task_evidence_without_finishing_task() -> anyhow::Result<()> {
        let store = loop_core::Store::memory()?;
        let thread = loop_core::chat::new_thread(&store, "动作回执", &[])?;
        let task = loop_core::phone_task::create(&store, &thread, "m", "usb", "滚动页面", None)?;
        record_task_evidence(
            &store.conn(),
            Some(&task),
            "scroll",
            &json!({"package":"com.example","ok":true}),
        )?;
        let current = loop_core::phone_task::get(&store, &task)?;
        assert_eq!(current.status, "running");
        assert!(current.steps[0].contains("结果待核验"));
        assert_eq!(current.history[0]["action"]["source"], "alma-mcp");
        Ok(())
    }

    #[test]
    fn unknown_action_receipt_is_explicitly_marked_for_verification() -> anyhow::Result<()> {
        let store = loop_core::Store::memory()?;
        let thread = loop_core::chat::new_thread(&store, "未知回执", &[])?;
        let task = loop_core::phone_task::create(&store, &thread, "m", "usb", "导航", None)?;
        record_task_evidence(
            &store.conn(),
            Some(&task),
            "navigate",
            &json!({"outcome_unknown":true,"error_code":"device_offline"}),
        )?;
        let current = loop_core::phone_task::get(&store, &task)?;
        assert!(current.steps[0].contains("结果未知"));
        assert_eq!(current.history[0]["action"]["outcomeUnknown"], true);
        assert_eq!(current.status, "running");
        Ok(())
    }

    #[test]
    fn restricted_action_unknown_outcomes_are_not_success_evidence() {
        assert!(action_outcome_unknown(&json!({"outcome_unknown":true})));
        assert!(action_outcome_unknown(
            &json!({"error_code":"device_offline"})
        ));
        assert!(!action_outcome_unknown(&json!({"ok":true})));
    }
    #[tokio::test]
    async fn tools_are_limited_to_the_read_only_surface() {
        let list = reply(json!({"id":1,"method":"tools/list"})).await.unwrap();
        assert_eq!(list["result"]["tools"].as_array().unwrap().len(), 8);
        assert!(
            arguments(
                "navigate",
                json!({"phoneId":"a","package":"com.xingin.xhs","uri":"anything"})
            )
            .is_err()
        );
        assert!(arguments("watch", json!({"package":"com.xingin.xhs"})).is_err());
        assert!(arguments("devices", json!({"tool":"tap"})).is_err());
        let denied =
            reply(json!({"id":2,"method":"tools/call","params":{"name":"loop_android_tap"}}))
                .await
                .unwrap();
        assert_eq!(denied["result"]["isError"], true);
        let list = tools();
        let scroll = list
            .iter()
            .find(|tool| tool["name"] == "loop_android_scroll")
            .unwrap();
        assert_eq!(scroll["annotations"]["readOnlyHint"], false);
        assert_eq!(scroll["annotations"]["destructiveHint"], true);
        let navigate = list
            .iter()
            .find(|tool| tool["name"] == "loop_android_navigate")
            .unwrap();
        assert_eq!(navigate["annotations"]["destructiveHint"], true);
    }
}
