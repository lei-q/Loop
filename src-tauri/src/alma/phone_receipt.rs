use serde_json::{Value, json};

#[allow(dead_code)] // P4 phone TaskSession bridge consumes this receipt normalizer next.
pub fn read_only_android_receipt(tool: &str, result: &Value) -> Option<Value> {
    if !matches!(tool, "loop_android_devices" | "loop_android_observe" | "loop_android_locate" | "loop_android_wait" | "loop_android_diagnose") {
        return None;
    }
    Some(json!({
        "tool": "android",
        "operation": tool.strip_prefix("loop_android_").unwrap_or(tool),
        "readOnly": true,
        "evidence": result,
    }))
}

#[cfg(test)]
mod tests {
    use super::read_only_android_receipt;

    #[test]
    fn normalizes_android_read_only_tools_without_granting_actions() {
        let receipt = read_only_android_receipt("loop_android_devices", &serde_json::json!({"devices":[]})).unwrap();
        assert_eq!(receipt["tool"], "android");
        assert_eq!(receipt["operation"], "devices");
        assert_eq!(receipt["readOnly"], true);
        assert!(read_only_android_receipt("loop_android_navigate", &serde_json::json!({})).is_none());
    }
}
