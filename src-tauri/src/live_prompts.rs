//! Only repository-owned instruction templates can be changed. Page data, schemas
//! and user text are bound by the caller after selecting the template.
use sha2::{Digest, Sha256};

fn resolve<'a>(set: &'a serde_json::Value, id: &str, original: &'a str) -> &'a str {
    let entry = &set[id];
    if let Some(body) = entry["body"].as_str().filter(|s| !s.trim().is_empty()) {
        let hash = format!(
            "{:x}",
            Sha256::digest(original.replace("\r\n", "\n").as_bytes())
        );
        if entry["base"].as_str() == Some(&hash[..16]) {
            return body;
        }
    }
    original
}

pub(crate) fn template(id: &str, original: &str) -> String {
    #[cfg(debug_assertions)]
    let text = std::fs::read_to_string(concat!(
        env!("CARGO_MANIFEST_DIR"),
        "/../shared/loop-prompts.json"
    ))
    .unwrap_or_default();
    #[cfg(not(debug_assertions))]
    let text = include_str!("../../shared/loop-prompts.json");
    let set = serde_json::from_str(&text).unwrap_or_default();
    resolve(&set, id, original).to_owned()
}

#[test]
fn only_matching_templates_are_applied() {
    let set = serde_json::json!({"host.sma":{"base":"ba7816bf8f01cfea","body":"new"}});
    assert_eq!(resolve(&set, "host.sma", "abc"), "new");
    assert_eq!(resolve(&set, "host.sma", "updated"), "updated");
    assert_eq!(resolve(&set, "host.browser", "abc"), "abc");
}
