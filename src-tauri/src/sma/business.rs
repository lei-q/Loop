use super::catalog::Request;
use anyhow::{Context, Result, ensure};
use serde_json::Value;

pub fn proposal(
    host: &crate::phone_tools::PhoneHost,
    args: &Value,
) -> Result<(Request, Vec<std::path::PathBuf>)> {
    let mut args = args.clone();
    let script: super::catalog::Script = serde_json::from_value(args["script"].clone())?;
    // 插件协议用脚本清单校验调用参数，模型只提交目标与业务数据。
    args["allow"] = serde_json::json!(script.spec().gates);
    let mut files = Vec::new();
    if script.is_publish() {
        let input = args["params"].as_object().context("缺少发布内容")?;
        ensure!(
            input
                .keys()
                .all(|k| matches!(k.as_str(), "title" | "body" | "files")),
            "只允许提供标题、正文和附件名称"
        );
        ensure!(
            input.get("title").is_none_or(Value::is_string),
            "标题格式有误"
        );
        let title = args["params"]["title"].as_str().unwrap_or_default();
        let body = args["params"]["body"].as_str().context("缺少发布正文")?;
        if script.spec().media != "text" {
            let names: Vec<String> = serde_json::from_value(args["params"]["files"].clone())
                .context("请指定附件名称")?;
            ensure!(!names.is_empty(), "请指定本次发布附件");
            files = crate::phone_tools::files_of(
                host,
                &serde_json::json!({"_thread":args["_thread"],"files":names}),
            )?;
            ensure!(
                files.iter().all(|f| f.is_file()
                    && loop_core::sma::media_kind(std::slice::from_ref(f)) == script.spec().media),
                "附件与发布格式不一致"
            );
        } else {
            ensure!(!input.contains_key("files"), "文字帖不能指定附件");
        }
        let folder = loop_core::runlog::new_id("LoopPost-chat");
        args["params"] = loop_core::sma::publication(script, title, body, files.len(), &folder);
    }
    if script.spec().kind == "send" {
        ensure!(
            args["params"].as_object().is_some_and(|p| p
                .keys()
                .all(|k| matches!(k.as_str(), "content" | "recipient"))),
            "发送只接受收件人和原文"
        );
        let account = loop_core::assistant::resolve_account(
            &host.store,
            args["account"].as_str().context("请指定账号")?,
        )?;
        args["params"]["package"] =
            serde_json::json!(loop_core::social::platform(&account.platform)?.package);
    }
    let job: Request = serde_json::from_value(args).context("SMA 参数不匹配")?;
    job.validate()?;
    Ok((job, files))
}

pub fn fingerprints(files: &[std::path::PathBuf]) -> Result<Vec<String>> {
    use sha2::{Digest, Sha256};
    files
        .iter()
        .map(|path| {
            let mut hash = Sha256::new();
            std::io::copy(&mut std::fs::File::open(path)?, &mut hash)?;
            Ok(format!("{:x}", hash.finalize()))
        })
        .collect()
}

pub fn save_snapshot(
    store: &loop_core::Store,
    output: &super::runner::Execution,
    run_id: &str,
) -> Result<()> {
    if let Some(snapshot) = &output.snapshot {
        loop_core::stats::save_observation(
            store,
            &snapshot.account_id,
            snapshot.followers,
            &snapshot.posts,
            Some(run_id),
        )?;
        loop_core::publish::check_hot(store, &snapshot.account_id)?;
    }
    Ok(())
}
