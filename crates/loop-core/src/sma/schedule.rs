//! Translate historical job IDs into validated MCP calls. Never accept a tool name from model params.
use super::{BROWSE_JOB, Script, queued};
use crate::{Store, orchestrator::McpCall};
use anyhow::{Context, Result};
use rusqlite::params;
use serde_json::{Value, json};

fn select(
    skill_id: &str,
    params: &Value,
    checkpoint: Option<&Value>,
) -> Option<Result<(Script, Value)>> {
    if skill_id == "xhs.publish" {
        let kind = checkpoint.and_then(|cp| cp["send"]["content"]["kind"].as_str());
        let script = kind.and_then(|k| Script::publisher("com.xingin.xhs", k));
        return Some(
            script
                .map(|s| (s, Value::Null))
                .context("发布缺少已确认素材类型"),
        );
    }
    if checkpoint.is_some() {
        return None;
    }
    if skill_id == "xhs.read_stats" {
        let notes = params
            .get("notes")
            .map(|n| n.as_u64().or_else(|| n.as_str()?.parse().ok()).unwrap_or(0))
            .unwrap_or(10);
        return Some(
            (1..=50)
                .contains(&notes)
                .then(|| (Script::Metrics, json!({"analyze_n_posts":notes})))
                .context("请指定 1–50 条笔记"),
        );
    }
    if skill_id == "xhs.warmup"
        && let Some(job) = crate::sma::warmup(params)
    {
        return Some(Ok(job));
    }
    if skill_id.starts_with("sma.") && skill_id != BROWSE_JOB {
        return Some(Err(anyhow::anyhow!("该 SMA 流程不支持无人值守执行")));
    }
    queued(skill_id, params)
        .map(|seconds| seconds.map(|n| (Script::Browse, json!({"run_seconds":n}))))
}

pub fn resolve(
    store: &Store,
    id: &str,
    account: &str,
    skill_id: &str,
    values: &Value,
    checkpoint: Option<&Value>,
) -> Option<Result<McpCall>> {
    select(skill_id, values, checkpoint).map(|matched| {
        let (script, params) = matched?;
        if !script.is_publish() {
            return Ok(descriptor(script, params));
        }
        let post = &checkpoint.context("缺少已确认发布内容")?["send"]["content"];
        let content_id = post["id"].as_str().context("缺少发布内容编号")?;
        let content = crate::publish::get(store, content_id)?;
        let linked: bool = store.conn().query_row(
            "SELECT EXISTS(SELECT 1 FROM content WHERE id=?1 AND run_id=?2 AND status='scheduled')",
            params![content_id, id],
            |row| row.get(0),
        )?;
        anyhow::ensure!(
            linked
                && content.account_id == account
                && content.kind == script.spec().media
                && post["title"] == content.title
                && post["body"] == content.body
                && post["count"] == content.media.len()
                && !content.media.is_empty()
                && content.device_media.len() == content.media.len()
                && post["device_media"] == json!(content.device_media),
            "发布授权、素材或内容已变化，请重新确认"
        );
        let folder = format!("LoopPost-{content_id}");
        let prefix = format!("/sdcard/Pictures/{folder}/");
        anyhow::ensure!(
            content.device_media.iter().all(|f| f.starts_with(&prefix)),
            "旧排期未隔离素材，请重新确认素材"
        );
        let params = super::publication(
            script,
            &content.title,
            &content.body,
            content.media.len(),
            &folder,
        );
        let mut call = descriptor(script, params);
        call.publication = Some(content_id.to_owned());
        Ok(call)
    })
}

fn descriptor(script: Script, params: Value) -> McpCall {
    McpCall {
        server: "sma".into(),
        tool: "sma_run".into(),
        arguments: json!({"script":script,"params":params,"allow":script.spec().gates}),
        title: script.title().into(),
        platform: script.platform().into(),
        publication: None,
    }
}

pub(crate) fn planned(skill: &str, params: &Value) -> Result<Option<McpCall>> {
    if !matches!(skill, "xhs.warmup" | "xhs.read_stats" | BROWSE_JOB) {
        return Ok(None);
    }
    select(skill, params, None)
        .map(|v| v.map(|(script, args)| descriptor(script, args)))
        .transpose()
}

pub(crate) fn confirmed_post(post: &crate::publish::Content) -> Option<McpCall> {
    let script = Script::publisher("com.xingin.xhs", &post.kind)?;
    let params = super::publication(
        script,
        &post.title,
        &post.body,
        post.media.len(),
        &format!("LoopPost-{}", post.id),
    );
    let mut call = descriptor(script, params);
    call.publication = Some(post.id.clone());
    Some(call)
}
