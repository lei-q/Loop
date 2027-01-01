use super::sma_register_request;
use loop_core::host_bridge::{issue_capability, validate_signed_capability};
use serde_json::{Value, json};
use sma_mcp::catalog::Request;

// loopd::sma_register_host sends phone: null when the MCP caller omits it.
fn host_args() -> Value {
    json!({
        "op": "sma_register", "threadId": "t1",
        "script": "douyin/douyin_nurturing", "account": "a1",
        "phone": null, "params": {"run_seconds": 30}
    })
}

#[test]
fn mcp_registration_consumes_transport_fields_after_authorization() -> anyhow::Result<()> {
    let mut args = host_args();
    // serve_one injects the signed envelope capability into the Host arguments.
    args["_capability"] = issue_capability("test", "t1", None, 1000, 60_000);
    let thread = args["threadId"].as_str().unwrap();
    validate_signed_capability(&args["_capability"], "test", thread, 1500)?;
    let request = sma_register_request(&args, thread)?;
    let job: Request = serde_json::from_value(request)?;
    job.validate()?;
    assert_eq!(job.thread, "t1");
    assert_eq!(job.account, "a1");
    assert_eq!(job.phone, None);
    assert_eq!(job.params.run_seconds, Some(30));
    Ok(())
}

#[test]
fn legacy_host_registration_overrides_external_thread() -> anyhow::Result<()> {
    let mut args = host_args();
    args["phone"] = json!("p1");
    args["_thread"] = json!("other");
    let request = sma_register_request(&args, "t1")?;
    let job: Request = serde_json::from_value(request)?;
    job.validate()?;
    assert_eq!(job.thread, "t1");
    assert_eq!(job.phone.as_deref(), Some("p1"));
    Ok(())
}

#[test]
fn registration_keeps_unknown_fields_for_strict_validation() -> anyhow::Result<()> {
    let mut args = host_args();
    args["_unexpected"] = json!(true);
    let request = sma_register_request(&args, "t1")?;
    let error = serde_json::from_value::<Request>(request).unwrap_err();
    assert!(error.to_string().contains("_unexpected"));

    let mut args = host_args();
    args["params"]["op"] = json!("unexpected");
    let request = sma_register_request(&args, "t1")?;
    assert_eq!(request["params"], args["params"]);
    let job: Request = serde_json::from_value(request)?;
    assert!(job.validate().is_err());
    Ok(())
}
