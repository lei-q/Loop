use super::catalog::Request;
use anyhow::{Context, Result, ensure};
use serde_json::Value;

pub fn proposal(
    host: &crate::phone_tools::PhoneHost,
    args: &Value,
) -> Result<(Request, Vec<std::path::PathBuf>)> {
    let mut args = args.clone();
    let script: super::catalog::Script = serde_json::from_value(args["script"].clone())?;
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

fn valid_link(platform: &str, input: &str) -> bool {
    let hosts: &[&str] = match platform {
        "xhs" => &["xiaohongshu.com", "xhslink.com"],
        "douyin" => &["douyin.com"],
        "facebook" => &["facebook.com", "fb.watch"],
        "instagram" => &["instagram.com"],
        "tiktok" => &["tiktok.com"],
        "weibo" => &["weibo.com", "weibo.cn"],
        "app:com.coolapk.market" => &["coolapk.com"],
        _ => return false,
    };
    let Some((host, path)) = input
        .strip_prefix("https://")
        .and_then(|v| v.split_once('/'))
    else {
        return false;
    };
    hosts
        .iter()
        .any(|h| host == *h || host.ends_with(&format!(".{h}")))
        && host
            .bytes()
            .all(|b| b.is_ascii_alphanumeric() || b".-".contains(&b))
        && !path.is_empty()
        && path
            .bytes()
            .all(|b| b.is_ascii_alphanumeric() || b"-._/~%?=".contains(&b))
}

pub fn validate(job: &Request) -> Result<()> {
    let spec = job.script.spec();
    let p = serde_json::to_value(&job.params)?;
    let present = |k: &str| {
        p.get(k)
            .is_some_and(|v| !v.is_null() && v.as_str().is_none_or(|s| !s.trim().is_empty()))
    };
    if job.script.is_publish() {
        ensure!(
            p.as_object()
                .unwrap()
                .keys()
                .all(|k| matches!(k.as_str(), "title" | "body" | "folder_name" | "images_nums")),
            "发布参数有误"
        );
        let title = p["title"].as_str().unwrap_or_default();
        let body = p["body"].as_str().context("缺少正文")?;
        ensure!(
            !body.trim().is_empty()
                && body.len() <= 32000
                && !body.contains('\0')
                && title.len() <= 1000,
            "请核对标题正文"
        );
        ensure!(p.get("title").is_none_or(Value::is_string), "标题格式有误");
        if spec.platform == "xhs" {
            ensure!(
                title.chars().count() <= 20 && body.chars().count() <= 1000,
                "小红书标题或正文过长"
            );
        }
        if spec.needs.iter().any(|k| k == "title") {
            ensure!(!title.trim().is_empty(), "发布需要标题");
        }
        if spec.media == "text" {
            ensure!(
                !present("folder_name") && !present("images_nums"),
                "文字帖不能选择素材"
            );
        } else {
            let folder = p["folder_name"]
                .as_str()
                .and_then(|s| s.strip_prefix("LoopPost-"))
                .context("缺少本次发布的独立相册")?;
            ensure!(
                folder.len() <= 80
                    && !folder.is_empty()
                    && folder
                        .bytes()
                        .all(|b| b.is_ascii_alphanumeric() || b == b'_'),
                "相册编号无效"
            );
            let max = if spec.media == "video" { 1 } else { 18 };
            ensure!(
                p["images_nums"]
                    .as_u64()
                    .is_some_and(|n| (1..=max).contains(&n)),
                "素材数量有误"
            );
        }
        return Ok(());
    }
    if spec.flow == "FacebookComment" {
        ensure!(!present("text"), "请只提供 comment_list 原文");
    }
    if spec.kind == "send" {
        ensure!(
            p.as_object()
                .unwrap()
                .keys()
                .all(|k| matches!(k.as_str(), "content" | "recipient" | "package"))
                && present("package"),
            "请核实目标应用"
        );
        let content = p["content"].as_str().context("缺少发送原文")?;
        ensure!(
            !content.contains('|')
                && !content.contains("\\n")
                && !content.chars().any(char::is_control),
            "每次仅可发送一条原文"
        );
    }
    if spec.flow == "XHSNurturing" {
        ensure!(
            p.get("search_keywords").is_none_or(Value::is_string),
            "搜索词格式有误"
        );
        ensure!(
            p.as_object()
                .unwrap()
                .keys()
                .all(|k| matches!(k.as_str(), "run_seconds" | "search_keywords")),
            "养号参数有误"
        );
    }
    if spec.flow == "XHSContentCollect" && p["mode"] != "feed" {
        ensure!(present("search_keywords"), "关键词采集需要搜索词");
    }
    if spec.kind == "live_comment" {
        ensure!(
            !p["dispatch_content"]
                .as_str()
                .is_some_and(|s| s.contains('|')),
            "只允许一条直播评论"
        );
    }
    if spec.kind == "live_like" {
        ensure!(
            p["like_count"].as_u64().is_some_and(|n| n > 0),
            "请明确点赞次数"
        );
    }
    if spec.kind == "live_browse" {
        ensure!(
            p["run_seconds"]
                .as_u64()
                .is_some_and(|n| (10..=1800).contains(&n)),
            "请给出 10–1800 秒的时长"
        );
    }
    for key in &spec.needs {
        ensure!(present(key), "缺少 SMA 参数 {key}");
    }
    for (key, value) in p.as_object().context("业务参数格式异常")? {
        ensure!(
            !matches!(
                key.as_str(),
                "file"
                    | "folder_name"
                    | "meme_folder"
                    | "images_nums"
                    | "enable_ai_agent"
                    | "deep_parse"
                    | "enable_like_collect"
                    | "max_repeat"
                    | "comment_max_retries"
                    | "max_reply_count"
                    | "meme_prob"
            ),
            "该参数由宿主设置：{key}"
        );
        if key == "analyze_n_posts" {
            ensure!(
                value.as_u64().is_some_and(|n| (1..=50).contains(&n)),
                "请指定 1–50 条作品"
            );
        }
        let mapped = if spec.flow == "FacebookComment" && key == "comment_list" {
            "text"
        } else {
            key.as_str()
        };
        let field = spec
            .fields
            .get(mapped)
            .with_context(|| format!("未登记参数 {key}"))?;
        let valid = match field["type"].as_str() {
            Some("str" | "Optional[str]") => value
                .as_str()
                .is_some_and(|s| s.len() <= 4000 && !s.contains('\0')),
            Some("bool") => value.is_boolean(),
            Some("int" | "float") => {
                let n = value.as_f64().context("需要数字")?;
                let max = if key.ends_with("prob") { 100. } else { 1800. };
                (field["type"] == "float" || value.is_u64())
                    && n >= field["min"].as_f64().unwrap_or(0.)
                    && n <= field["max"].as_f64().unwrap_or(max)
            }
            _ => false,
        };
        ensure!(valid, "参数类型或范围有误：{key}");
        if let Some(options) = field["choices"].as_object() {
            ensure!(
                options.contains_key(value.as_str().unwrap_or(&value.to_string())),
                "选项无效：{key}"
            );
        }
        if key.contains("url") || key == "profile_links" {
            ensure!(
                valid_link(&spec.platform, value.as_str().unwrap_or_default()),
                "需要单个本平台规范链接"
            );
        }
        if matches!(
            key.as_str(),
            "comment_list"
                | "dispatch_content"
                | "message_list"
                | "text"
                | "user_id_list"
                | "user_name_list"
        ) {
            let text = value.as_str().context("请使用原文")?;
            ensure!(
                !text.contains("\\n") && !text.chars().any(char::is_control),
                "每次只允许一条原文及一个目标"
            );
        }
    }
    match spec.kind.as_str() {
        "article" => {
            ensure!(
                p.get("action").is_none_or(|a| a == 0) && !present("dispatch_content"),
                "作品查看只允许只读操作"
            );
            ensure!(
                present("target_url")
                    || present("target_url_list")
                    || present("search_keywords")
                    || (present("author_user_id") && present("article_title")),
                "请指定要看的作品"
            );
        }
        "profile" => ensure!(
            present("text") || present("introduce") || present("bio"),
            "请指定昵称或简介"
        ),
        "privacy" => ensure!(
            p["hide_recent_n_posts"].as_u64().is_some_and(|n| n > 0),
            "需要明确作品数量"
        ),
        "nurture" => ensure!(
            p["run_seconds"]
                .as_u64()
                .or_else(|| p["duration"].as_u64())
                .is_some_and(|n| (10..=1800).contains(&n)),
            "请给出 10–1800 秒的时长"
        ),
        _ => (),
    }
    Ok(())
}

pub fn snapshot(job: &Request, data: &Value) -> Result<loop_core::stats::Snapshot> {
    use loop_core::stats::{PostStat, Snapshot};
    let mut posts = Vec::new();
    for row in data["records"].as_array().context("未采集到作品")? {
        let metrics: Value =
            serde_json::from_str(row["metrics_text"].as_str().context("缺少作品指标")?)?;
        let count = |key: &str| {
            metrics[key]
                .as_f64()
                .filter(|n| *n >= 0. && n.fract() == 0. && *n < i64::MAX as f64)
                .map(|n| n as i64)
        };
        let item = PostStat {
            title: row["title"].as_str().unwrap_or_default().into(),
            likes: count("like_count"),
            comments: count("comment_count"),
            saves: count("favorite_count"),
            views: count("view_count"),
            read_at: None,
        };
        if !item.title.trim().is_empty() && (item.views.is_some() || item.engagement().is_some()) {
            posts.push(item);
        }
    }
    ensure!(!posts.is_empty(), "SMA 未读到有效作品指标");
    Ok(Snapshot {
        account_id: job.account.clone(),
        at: loop_core::runlog::now_ms(),
        followers: data["followers"].as_i64().filter(|n| *n >= 0),
        posts,
    })
}

pub fn save_snapshot(store: &loop_core::Store, output: &super::runner::Execution, run_id: &str) -> Result<()> {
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

pub fn verify(job: &Request, records: &[Value], error: &str) -> Result<String> {
    let spec = job.script.spec();
    let p = serde_json::to_value(&job.params)?;
    let record = records.first().context(error.to_owned())?;
    let populated = |row: &Value, k: &str| row[k].as_str().is_some_and(|s| !s.trim().is_empty());
    if job.script.is_publish() {
        ensure!(records.len() == 1, "{error}");
        let title = p["title"].as_str().unwrap_or_default();
        let body = p["body"].as_str().context(error.to_owned())?;
        let separate = spec.fields.get("post_title").is_some()
            || spec.fields.get("description").is_some()
            || (spec.fields.get("content").is_some() && spec.fields.get("text").is_some());
        let content = if !separate && !title.is_empty() {
            format!("{title}\n{body}")
        } else {
            body.into()
        };
        let field = if spec.platform == "bilibili" {
            "description"
        } else {
            "content"
        };
        ensure!(
            record[field] == content && (!separate || record["title"] == title),
            "{error}"
        );
        if spec.platform == "threads" {
            ensure!(record["published"] == true, "{error}");
        } else {
            let kind = match spec.media.as_str() {
                "video" => "视频",
                "image" => "图文",
                "text" if spec.platform == "xhs" => "文字",
                _ => "文章",
            };
            ensure!(
                record["action"] == "publish"
                    && record["result"] == "发布成功"
                    && record["content_type"] == kind,
                "{error}"
            );
        }
        return Ok("SMA 已记录本次发布提交，平台公开状态待核实。".into());
    }
    let valid = match spec.kind.as_str() {
        "comment" | "reply" => {
            records.len() == 1
                && record["action"] == "comment"
                && record["result"] == "已发送评论"
                && record["comment_text"] == p.get("comment_list").unwrap_or(&p["text"]).clone()
                && record
                    .get("source_url")
                    .is_none_or(|url| url == &p["target_url_list"])
        }
        "collect" | "lead" => records.iter().all(|row| {
            row.get("action").is_none_or(|a| a == &spec.kind)
                && [
                    "title",
                    "content",
                    "nickname",
                    "topic",
                    "source_url",
                    "metrics_text",
                    "comment_text",
                    "author",
                ]
                .iter()
                .any(|k| populated(row, k))
        }),
        "question" => records
            .iter()
            .all(|r| populated(r, "question") && populated(r, "answer")),
        "check" => records
            .iter()
            .any(|r| r["comment_text"] == p["comment_text"]),
        "analysis" => populated(record, "analysis"),
        _ => records.len() == 1 && record["flow"] == spec.flow && record["verified"] == true,
    };
    ensure!(valid, "{error}");
    let mut summary = format!(
        "SMA · {}，已核对 {} 条执行记录。",
        spec.title,
        records.len()
    );
    if matches!(
        spec.kind.as_str(),
        "collect" | "analysis" | "question" | "lead"
    ) {
        for row in records.iter().take(10) {
            let fields = [
                "title",
                "topic",
                "heat",
                "author",
                "nickname",
                "content",
                "analysis",
                "question",
                "answer",
                "metrics_text",
                "comment_text",
            ];
            let line = fields
                .iter()
                .filter_map(|key| row[*key].as_str())
                .collect::<Vec<_>>()
                .join(" · ");
            summary.push('\n');
            summary.extend(line.chars().take(500));
        }
    }
    Ok(summary)
}
