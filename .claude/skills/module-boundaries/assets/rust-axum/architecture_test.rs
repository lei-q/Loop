//! Workspace 架构守卫：放到某个 crate 的 tests/architecture.rs（建议单独一个 `xtask` 或根 crate）。
//! 依赖：[dev-dependencies] serde_json = "1"
//! 作用：workspace 内 crate 之间的依赖方向必须在 ALLOWED 白名单内；存量违规登记在 KNOWN_VIOLATIONS（冻结，只减不增）。
use std::collections::{HashMap, HashSet};
use std::process::Command;

/// crate -> 允许依赖的 workspace 内 crate（从上层到下层）。按你的项目修改。
fn allowed() -> HashMap<&'static str, Vec<&'static str>> {
    HashMap::from([
        ("api", vec!["orders", "payments", "inventory", "shared"]),
        ("orders", vec!["payments_api", "shared"]),
        ("payments", vec!["shared"]),
        ("inventory", vec!["shared"]),
        ("shared", vec![]),
    ])
}

/// 冻结的存量违规 (from, to)。治理掉一条就删一条，不得新增。
const KNOWN_VIOLATIONS: &[(&str, &str)] = &[
    // ("payments", "orders"),
];

#[test]
fn workspace_dependency_direction() {
    let out = Command::new(env!("CARGO"))
        .args(["metadata", "--format-version", "1", "--no-deps"])
        .output()
        .expect("cargo metadata failed");
    let meta: serde_json::Value = serde_json::from_slice(&out.stdout).unwrap();
    let pkgs = meta["packages"].as_array().unwrap();
    let members: HashSet<&str> = pkgs.iter().map(|p| p["name"].as_str().unwrap()).collect();
    let allow = allowed();
    let known: HashSet<(&str, &str)> = KNOWN_VIOLATIONS.iter().copied().collect();

    let mut violations = vec![];
    for p in pkgs {
        let from = p["name"].as_str().unwrap();
        for d in p["dependencies"].as_array().unwrap() {
            let to = d["name"].as_str().unwrap();
            if !members.contains(to) || d["kind"].as_str() == Some("dev") {
                continue; // 只看 workspace 内的正式依赖
            }
            let ok = allow.get(from).map_or(false, |v| v.contains(&to));
            if !ok && !known.contains(&(from, to)) {
                violations.push(format!("{from} -> {to}"));
            }
        }
    }
    assert!(
        violations.is_empty(),
        "不允许的 crate 依赖（如确需，走范围变更请求并更新 allowed()）:\n  {}",
        violations.join("\n  ")
    );
}
