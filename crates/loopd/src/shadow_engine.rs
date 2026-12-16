//! 评测用的引擎入口：任务来自评测集，桥接实现已移到 `loop_core::engine_host`。

pub(crate) use loop_core::engine_host::ShadowPolicy;

pub(crate) struct EvalOptions {
    pub policy: ShadowPolicy,
    pub timeout: std::time::Duration,
    pub reset_app: bool,
}

/// 启动独立引擎跑一条评测任务；冒烟只操作已经打开的目标应用。
pub(crate) async fn run_eval(
    dev: loop_device::device::Device,
    engine_root: &std::path::Path,
    output: &std::path::Path,
    routes: serde_json::Value,
    task: &crate::eval::Task,
    options: EvalOptions,
) -> anyhow::Result<serde_json::Value> {
    let package = task
        .app
        .as_deref()
        .ok_or_else(|| anyhow::anyhow!("影子任务缺少目标应用"))?;
    loop_core::engine_host::run_device_task(
        dev,
        loop_core::gateway::Takeover::default(),
        engine_root,
        output,
        routes,
        &task.goal,
        package,
        task.steps.unwrap_or(30),
        "shadow-eval",
        options.policy,
        options.timeout,
        options.reset_app,
    )
    .await
}
