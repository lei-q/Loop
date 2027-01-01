//! Explicitly enabled, local-only adapter for loopd and its stdio MCP interface.
use crate::AppState;
use anyhow::{Context, Result, ensure};
use loop_core::{
    android_bridge::{endpoint, serve_one},
    engine_host::android::{self, Operation},
    view,
};
use serde_json::{Value, json};
use std::sync::Arc;

fn use_native_phone_executor(settings: &loop_core::settings::Settings) -> bool {
    crate::phone_task_runtime(settings) == "alma-mcp"
}

pub(crate) fn start(state: AppState) {
    if std::env::var_os("LOOP_ANDROID_TOKEN").is_none() {
        let token = format!("{:032x}", rand::random::<u128>());
        unsafe {
            std::env::set_var("LOOP_ANDROID_TOKEN", token);
        }
    }
    let Ok((address, token)) = endpoint() else {
        log::warn!("本机 Android 工具配置无效");
        return;
    };
    let slots = Arc::new(tokio::sync::Semaphore::new(8));
    tauri::async_runtime::spawn(async move {
        let Ok(listener) = tokio::net::TcpListener::bind(address).await else {
            log::warn!("无法启动本机 Android 工具端口");
            return;
        };
        while let Ok((stream, _)) = listener.accept().await {
            let Ok(permit) = slots.clone().try_acquire_owned() else {
                continue;
            };
            let state = state.clone();
            let token = token.clone();
            tauri::async_runtime::spawn(async move {
                let _permit = permit;
                let _ = serve_one(stream, &token, |args| call(&state, args)).await;
            });
        }
    });
}

pub(crate) async fn call(state: &AppState, mut args: Value) -> Result<Value> {
    let engine = &state.engine;
    let phones = view::phones(&state.store)?;
    if args["tool"] == "devices" {
        let devices = loop_device::adb::list_devices().await?;
        let list: Vec<_> = phones
            .iter()
            .map(|p| {
                json!({
                    "phoneId": p.id, "name": p.name,
                    "online": devices.iter().any(|d| d.serial == p.serial && d.state == "device"),
                    "taken": engine.orch.takeover(&p.id).is_held(),
                    "busy": p.running.is_some() || engine.orch.is_reserved(&p.id)
                })
            })
            .collect();
        return Ok(json!({"devices":list}));
    }
    let fields = args.as_object_mut().context("缺少工具参数")?;
    let phone_id = fields.remove("phoneId").context("请指定手机")?;
    let app = fields
        .get("package")
        .and_then(Value::as_str)
        .context("请指定应用")?
        .to_owned();
    // launch 动作要自己带上包名，其余动作只认任务绑定的应用。
    let is_launch = fields.get("tool").and_then(Value::as_str) == Some("launch");
    if !is_launch {
        fields.remove("package");
    }
    let operation: Operation = serde_json::from_value(args).context("工具参数无效")?;
    let phone = phones
        .into_iter()
        .find(|p| phone_id == p.id)
        .context("请从设备列表选择一部已登记的手机")?;
    loop_core::device_events::allowed(&state.store, &phone.id)?;
    let takeover = engine.orch.takeover(&phone.id);
    ensure!(
        !takeover.is_held() && phone.running.is_none() && engine.orch.reserve(&phone.id),
        "手机正在使用，请等任务结束或交还控制"
    );
    struct Reserved<'a>(&'a crate::engine::Engine, &'a str);
    impl Drop for Reserved<'_> {
        fn drop(&mut self) {
            self.0.orch.unreserve(self.1);
        }
    }
    let _reservation = Reserved(engine, &phone.id);
    let current = view::phones(&state.store)?
        .into_iter()
        .find(|p| p.id == phone.id)
        .context("手机已移除")?;
    ensure!(
        current.serial == phone.serial && current.running.is_none(),
        "手机状态已变化，请重新核对"
    );
    let device = loop_device::device::Device::new(&phone.serial, state.mgr.clone());
    let out = engine.paths.runs.join(loop_core::runlog::new_id("android"));
    std::fs::create_dir_all(&engine.paths.runs)?;
    std::fs::create_dir(&out)?;
    let root = crate::phone_engine_settings::default_root();
    let kind = operation.kind();
    let log = |phase: &str| {
        std::fs::write(
            out.join(phase),
            json!({"operation":kind,"at":loop_core::runlog::now_ms()}).to_string(),
        )
    };
    log("request.json")?;
    let alma_runtime = use_native_phone_executor(&engine.settings());
    let result = if alma_runtime {
        android::execute_native(device, takeover, &app, operation).await
    } else {
        android::execute(device, takeover, &root, &out, &app, operation).await
    };
    log(if result.is_ok() {
        "finished.json"
    } else {
        "failed.json"
    })?;
    let mut result = result?;
    if let Some(object) = result.as_object_mut() {
        object.insert(
            "executor".into(),
            json!(if alma_runtime {
                "loop-native"
            } else {
                "loop-engine-host"
            }),
        );
        object.insert(
            "runtime".into(),
            json!(if alma_runtime {
                "alma-mcp"
            } else {
                "legacy-engine"
            }),
        );
    }
    Ok(result)
}

#[cfg(test)]
mod tests {
    use super::use_native_phone_executor;
    use serde_json::json;

    #[test]
    fn alma_runtime_selects_native_executor() {
        let mut settings = loop_core::settings::Settings::default();
        // 与设置页、宿主登记一致：只有显式选择旧引擎才走 legacy。
        assert!(use_native_phone_executor(&settings));
        settings
            .extra
            .insert("phoneAgentRuntime".into(), json!("unknown"));
        assert!(use_native_phone_executor(&settings));
        settings
            .extra
            .insert("phoneAgentRuntime".into(), json!("alma-mcp"));
        assert!(use_native_phone_executor(&settings));
        settings
            .extra
            .insert("phoneAgentRuntime".into(), json!("legacy-engine"));
        assert!(!use_native_phone_executor(&settings));
    }
}
