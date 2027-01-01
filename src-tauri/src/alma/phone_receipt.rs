use serde_json::{Value, json};

#[allow(dead_code)] // P4 phone TaskSession bridge consumes this receipt normalizer next.
pub fn read_only_android_receipt(tool: &str, result: &Value) -> Option<Value> {
    if !matches!(
        tool,
        "loop_android_devices"
            | "loop_android_observe"
            | "loop_android_locate"
            | "loop_android_wait"
            | "loop_android_diagnose"
    ) {
        return None;
    }
    Some(json!({
        "tool": "android",
        "operation": tool.strip_prefix("loop_android_").unwrap_or(tool),
        "readOnly": true,
        "evidence": result,
    }))
}

#[allow(dead_code)] // P4 Alma MCP event bridge consumes this persistence helper next.
pub fn save_receipt(
    store: &loop_core::Store,
    thread_id: &str,
    receipt: &Value,
) -> anyhow::Result<String> {
    save_receipt_for_task(store, thread_id, None, receipt)
}

pub fn save_receipt_for_task(
    store: &loop_core::Store,
    thread_id: &str,
    phone_task_id: Option<&str>,
    receipt: &Value,
) -> anyhow::Result<String> {
    let id = loop_core::runlog::new_id("alma-phone");
    store.conn().execute(
        "INSERT INTO alma_phone_receipt(id,thread_id,tool,operation,evidence,created_at,phone_task_id) VALUES(?,?,?,?,?,?,?)",
        rusqlite::params![id, thread_id, receipt["tool"].as_str().unwrap_or("android"), receipt["operation"].as_str().unwrap_or("unknown"), receipt["evidence"].to_string(), loop_core::runlog::now_ms(), phone_task_id],
    )?;
    Ok(id)
}

pub fn receipts(store: &loop_core::Store, thread_id: &str) -> anyhow::Result<Vec<Value>> {
    let conn = store.conn();
    let mut stmt = conn.prepare("SELECT id,tool,operation,evidence,created_at,phone_task_id FROM alma_phone_receipt WHERE thread_id=? ORDER BY created_at,id")?;
    let rows = stmt.query_map([thread_id], |row| {
        let evidence: String = row.get(3)?;
        Ok(json!({"id":row.get::<_,String>(0)?,"tool":row.get::<_,String>(1)?,"operation":row.get::<_,String>(2)?,"evidence":serde_json::from_str::<Value>(&evidence).unwrap_or(Value::Null),"createdAt":row.get::<_,i64>(4)?,"phoneTaskId":row.get::<_,Option<String>>(5)?}))
    })?.collect::<rusqlite::Result<Vec<_>>>()?;
    Ok(rows)
}

#[cfg(test)]
mod tests {
    use super::{read_only_android_receipt, receipts, save_receipt_for_task};

    #[test]
    fn normalizes_android_read_only_tools_without_granting_actions() {
        let receipt =
            read_only_android_receipt("loop_android_devices", &serde_json::json!({"devices":[]}))
                .unwrap();
        assert_eq!(receipt["tool"], "android");
        assert_eq!(receipt["operation"], "devices");
        assert_eq!(receipt["readOnly"], true);
        assert!(
            read_only_android_receipt("loop_android_navigate", &serde_json::json!({})).is_none()
        );
    }

    #[test]
    fn saves_a_read_only_receipt_without_marking_a_phone_task_done() -> anyhow::Result<()> {
        let store = loop_core::Store::memory()?;
        let thread = loop_core::chat::new_thread(&store, "手机只读", &[])?;
        let task = loop_core::phone_task::create(&store, &thread, "m", "usb", "读取设备", None)?;
        let receipt =
            read_only_android_receipt("loop_android_devices", &serde_json::json!({"devices":[]}))
                .unwrap();
        let id = save_receipt_for_task(&store, &thread, Some(&task), &receipt)?;
        let operation: String = store.conn().query_row(
            "SELECT operation FROM alma_phone_receipt WHERE id=?",
            [&id],
            |row| row.get(0),
        )?;
        assert_eq!(operation, "devices");
        let rows = receipts(&store, &thread)?;
        assert_eq!(rows.len(), 1);
        assert_eq!(rows[0]["phoneTaskId"], task);
        assert_eq!(loop_core::phone_task::get(&store, &task)?.status, "running");
        Ok(())
    }
}
