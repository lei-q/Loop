use super::{MANUAL, Request, deployment, erase_path, now_ms, send_request};
use crate::phone_engine_settings;
use anyhow::{Result, ensure};
use serde::Deserialize;
use serde_json::{Value, json};

#[derive(Deserialize)]
#[serde(tag = "op", rename_all = "camelCase", deny_unknown_fields)]
pub(crate) enum Operation {
    List {
        scope: String,
    },
    Preview {
        scope: String,
        key: String,
    },
    Submit {
        scope: String,
        key: String,
        preview: Value,
        training: bool,
    },
    History,
    Withdraw {
        id: String,
    },
}

fn validate_requests(op: &Operation, register: &Request, request: &Request) -> Result<()> {
    let registration: Value = serde_json::from_str(&register.body)?;
    let body: Value = serde_json::from_str(&request.body)?;
    let installation = registration["installationId"].as_str().unwrap_or_default();
    ensure!(
        register.path == "/v1/evolution/installations"
            && register.body.len() <= 512
            && registration.as_object().is_some_and(|obj| obj.len() == 2)
            && registration["publicKey"]
                .as_str()
                .is_some_and(|s| s.starts_with("-----BEGIN PUBLIC KEY-----"))
            && installation.len() == 29
            && installation.starts_with("anon-")
            && installation[5..].bytes().all(|c| c.is_ascii_hexdigit())
            && register.key_id == format!("inst-{}", &installation[5..])
            && request.key_id == register.key_id
            && body["installationId"] == installation
            && request.body.len() <= 32 * 1024,
        "诊断身份无效"
    );
    let mut expected = json!({"installationId":installation});
    let action = match op {
        Operation::History => "history",
        Operation::Withdraw { id } => {
            ensure!(
                id.len() == 29
                    && id.starts_with("diag-")
                    && id[5..].bytes().all(|b| b.is_ascii_hexdigit()),
                "诊断编号无效"
            );
            expected["id"] = json!(id);
            "withdraw"
        }
        Operation::Submit {
            preview, training, ..
        } => {
            let confirmed = body["approval"]["confirmedAt"].as_i64().unwrap_or_default();
            let viewed = preview["previewedAt"].as_i64().unwrap_or_default();
            let now = now_ms();
            ensure!(
                viewed >= now - 900000 && confirmed >= viewed && confirmed <= now + 5000,
                "请重新预览"
            );
            expected["report"] = preview["report"].clone();
            expected["approval"] = json!({"digest":preview["digest"],"previewedAt":viewed,"confirmedAt":confirmed,"training":training});
            "submit"
        }
        _ => anyhow::bail!("预览不能联网"),
    };
    ensure!(
        request.path == format!("/v1/evolution/diagnostics/{action}") && body == expected,
        "诊断内容或授权已变化"
    );
    Ok(())
}

#[tauri::command]
pub(crate) async fn loop_task_diagnostic(
    state: tauri::State<'_, crate::AppState>,
    destination: String,
    operation: Operation,
) -> Result<Value, String> {
    let _guard = MANUAL.try_lock().map_err(|_| "正在处理反馈，请稍后重试")?;
    let (origin, _) = deployment().ok_or("尚未配置进化服务")?;
    let path = &state.engine.paths.settings;
    if origin != destination || erase_path(path).exists() {
        return Err("服务已变化或正在撤回反馈，请重新读取".into());
    }
    let root = state.engine.paths.runs.with_file_name("phone-engine");
    let settings = phone_engine_settings::load(path)?;
    let engine =
        phone_engine_settings::local_engine(&settings, &phone_engine_settings::default_root())?;
    let (scope, mut query) = match &operation {
        Operation::List { scope } => (Some(scope), json!({"op":"list"})),
        Operation::Preview { scope, key } => (Some(scope), json!({"op":"preview","key":key})),
        Operation::Submit {
            scope,
            key,
            preview,
            training,
        } => (
            Some(scope),
            json!({"op":"submit","key":key,
            "previewedAt":preview["previewedAt"],"digest":preview["digest"],"training":training}),
        ),
        Operation::History => (None, json!({"op":"history"})),
        Operation::Withdraw { id } => (None, json!({"op":"withdraw","id":id})),
    };
    query["origin"] = json!(origin);
    let dir = if let Some(scope) = scope {
        let part = loop_core::idle::list_partitions(&root)
            .into_iter()
            .find(|p| {
                p.scope == *scope && !p.dir.is_symlink() && !p.dir.join("scope.json").is_symlink()
            });
        let Some(part) = part else {
            if matches!(operation, Operation::List { .. }) {
                return Ok(json!({"recent":[]}));
            }
            return Err("应用分区已变化，请重新选择".into());
        };
        query["app"] = json!(part.app);
        part.dir
    } else {
        query["app"] = json!("");
        root.join(".diagnostic")
    };
    let reply = loop_core::engine_host::feedback_diagnostic(&engine, &dir, query)
        .await
        .map_err(|_| "诊断材料已变化、不可用或已过期，请重新预览")?;
    match operation {
        Operation::List { .. } => return Ok(json!({"recent":reply["recent"]})),
        Operation::Preview { .. } => return Ok(json!({"preview":reply["preview"]})),
        _ => {}
    }
    let register: Request =
        serde_json::from_value(reply["registration"].clone()).map_err(|_| "无法校验匿名身份")?;
    let request: Request =
        serde_json::from_value(reply["request"].clone()).map_err(|_| "无法校验诊断请求")?;
    validate_requests(&operation, &register, &request).map_err(|_| "诊断授权不匹配，请重新预览")?;
    let registered = send_request(&origin, register)
        .await
        .map_err(|_| "无法连接诊断服务，请重试")?;
    if registered["ok"] != true {
        return Err("匿名安装登记失败".into());
    }
    let response = send_request(&origin, request)
        .await
        .map_err(|_| "操作未确认，请查看已提交材料后重试")?;
    if response["ok"] != true {
        return Err("服务暂时不可用，请重试".into());
    }
    Ok(response)
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn submission_is_bound_to_preview_and_training_choice() {
        let who = "anon-0123456789abcdef01234567";
        let now = now_ms();
        let report = json!({"schema":1,"steps":[]});
        let preview = json!({"previewedAt":now,"digest":"test","report":report});
        let request = |path: &str, body: Value| Request {
            path: path.into(),
            body: body.to_string(),
            key_id: format!("inst-{}", &who[5..]),
            at: now.to_string(),
            signature: String::new(),
        };
        let registration = request(
            "/v1/evolution/installations",
            json!({"installationId":who,"publicKey":"-----BEGIN PUBLIC KEY-----"}),
        );
        let operation = Operation::Submit {
            scope: "test".into(),
            key: "id".into(),
            preview,
            training: false,
        };
        let body = json!({"installationId":who,"approval":{"training":false,"digest":"test","previewedAt":now,"confirmedAt":now},"report":report});
        let valid = |body| {
            validate_requests(
                &operation,
                &registration,
                &request("/v1/evolution/diagnostics/submit", body),
            )
            .is_ok()
        };
        assert!(valid(body.clone()));
        let mut training = body.clone();
        training["approval"]["training"] = json!(true);
        assert!(!valid(training));
        let mut hidden = body;
        hidden["report"]["extra"] = json!("unseen");
        assert!(!valid(hidden));
    }
}
