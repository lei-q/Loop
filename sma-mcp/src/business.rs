use super::catalog::Request;
use anyhow::{Context, Result, ensure};
use serde_json::Value;

fn valid_link(platform: &str, input: &str) -> bool {
    let hosts: &[&str] = match platform {
        "xhs" => &["xiaohongshu.com", "xhslink.com"],
        "douyin" => &["douyin.com"],
        "facebook" => &["facebook.com", "fb.watch"],
        "threads" => &["threads.com", "threads.net"],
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
        && path.bytes().all(|b| {
            b.is_ascii_alphanumeric()
                || b"-._/~%?=".contains(&b)
                || (platform == "threads" && b == b'@')
        })
}

pub(crate) fn host_only(flow: &str, key: &str) -> bool {
    matches!(
        key,
        "file"
            | "folder_name"
            | "meme_folder"
            | "images_nums"
            | "deep_parse"
            | "enable_like_collect"
            | "max_repeat"
            | "comment_max_retries"
            | "max_reply_count"
            | "meme_prob"
    ) || (key == "enable_ai_agent" && flow != "XHSNurturing")
}

pub fn validate(job: &Request) -> Result<()> {
    let spec = job.script.spec();
    let p = serde_json::to_value(&job.params)?;
    if job.script.is_read_collection() {
        for key in [
            "like_action_prob",
            "follow_action_prob",
            "collect_action_prob",
            "comment_action_prob",
        ] {
            ensure!(
                p.get(key).is_none_or(|n| n.as_f64() == Some(0.)),
                "只读采集不允许互动：{key}"
            );
        }
    }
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
    if matches!(spec.flow.as_str(), "XHSNurturing" | "DouyinNurturing") {
        for key in [
            "collect_action_prob",
            "follow_action_prob",
            "like_action_prob",
        ] {
            if key != "like_action_prob" || !spec.gates.iter().any(|g| g == "点赞") {
                ensure!(
                    p.get(key).is_none_or(|n| n.as_u64() == Some(0)),
                    "此入口未授权互动：{key}"
                );
            }
        }
        ensure!(
            present("search_keywords") || p["search_action_prob"].as_u64().unwrap_or(0) == 0,
            "搜索需要关键词"
        );
        ensure!(
            !present("search_keywords") || p["search_action_prob"] != 0,
            "已指定关键词，搜索概率不能为零"
        );
        ensure!(
            p.get("search_keywords").is_none_or(Value::is_string),
            "搜索词格式有误"
        );
        if job.script == super::catalog::Script::Keyword {
            ensure!(
                p["only_follow_page"] != 1,
                "开启 only_follow_page 会跳过关键词搜索，请核对浏览目标"
            );
        }
    }
    if spec.flow == "XHSContentCollect" && p["mode"] != "feed" {
        ensure!(present("search_keywords"), "关键词采集需要搜索词");
    }
    if spec.flow == "XHSPublicOpinion" {
        let resume = p["resume_current"] == true;
        ensure!(
            resume
                || present("target_url")
                || (present("author_user_id") && present("article_title")),
            "舆情分析需要目标链接、作者与标题，或 resume_current=true"
        );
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
        ensure!(!host_only(&spec.flow, key), "该参数由宿主设置：{key}");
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
        let source_url = row["source_url"]
            .as_str()
            .and_then(|s| s.split(['?', '#']).next())
            .filter(|url| valid_link(job.script.platform(), url));
        // Facebook returns a permalink and metrics, without a separate title.
        let title = row["title"]
            .as_str()
            .filter(|s| !s.trim().is_empty())
            .or(source_url.filter(|_| job.script.platform() == "facebook"));
        let item = PostStat {
            title: title.unwrap_or_default().into(),
            likes: count("like_count"),
            comments: count("comment_count"),
            saves: count("favorite_count"),
            views: count("view_count"),
            exposure: count("exposure"),
            followers_gained: count("followers_gained"),
            source_url: source_url.map(str::to_owned),
            ..Default::default()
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

/// The analysis is optional. Only the rows themselves are evidence of collection.
pub fn opinion(records: &[Value]) -> Result<(String, bool)> {
    use std::fmt::Write;
    let error = "只读采集未返回可核对的评论原文，请核对当前笔记后补读";
    let [report] = records else {
        anyhow::bail!(error)
    };
    ensure!(report["flow"] == "XHSPublicOpinion", "{error}");
    let rows = report["comments"].as_array().context(error)?;
    ensure!(!rows.is_empty(), "{error}");
    let mut seen = std::collections::HashSet::new();
    let mut replies = 0;
    let mut lines = String::new();
    let mut truncated = false;
    for (i, row) in rows.iter().enumerate() {
        let field = |key: &str| {
            row[key]
                .as_str()
                .filter(|s| !s.trim().is_empty())
                .context(error)
        };
        let author = field("author")?;
        let text = field("text")?;
        let reply = row["reply"].as_bool().context(error)?;
        let screen = row["screen"].as_u64().filter(|n| *n > 0).context(error)?;
        let meta = row["meta"].as_str().unwrap_or_default();
        ensure!(seen.insert((author, text, reply, meta)), "{error}");
        replies += usize::from(reply);
        truncated |= text.ends_with("完整回答") || text.ends_with("…展开");
        let kind = if reply { "回复" } else { "主评" };
        let owner = if row["owner"] == true { "·作者" } else { "" };
        let liked = if row["owner_liked"] == true {
            "·作者赞过"
        } else {
            ""
        };
        let likes = field("likes").unwrap_or("未显示");
        writeln!(
            lines,
            "{}. 第{screen}屏 {kind}{owner}{liked} {author}（{meta}，赞{likes}）{text}",
            i + 1
        )?;
    }
    let total = report["total"].as_u64();
    let start = report["start"] == true;
    let bottom = report["bottom"] == true;
    let partial = !start
        || !bottom
        || report["gaps"] != false
        || truncated
        || total != Some(rows.len() as u64);
    let mut summary = format!(
        "小红书评论原文 {} 条（主评 {}，回复 {}），页面总数 {}。{}。{}，{}。\n",
        rows.len(),
        rows.len() - replies,
        replies,
        total.map_or_else(|| "未显示".into(), |n| n.to_string()),
        if partial {
            "部分采集，不能作为全量"
        } else {
            "已从头到底，条数与页面一致"
        },
        if start {
            "已见开头"
        } else {
            "未见开头"
        },
        report["stop"].as_str().unwrap_or("停止原因未知"),
    );
    if report["gaps"] == true {
        summary.push_str("存在未展开的内容、无法识别的行或相邻屏之间的缺口。\n");
    }
    if truncated {
        summary.push_str("部分行仅显示片段，未取得全文。\n");
    }
    if let Some(analysis) = report["analysis"].as_str().filter(|s| !s.trim().is_empty()) {
        writeln!(
            summary,
            "分析（输入 {} 条）\n{analysis}",
            report["analyzed"].as_u64().unwrap_or(0)
        )?;
    } else {
        summary.push_str("脚本未生成分析，可直接依据下列原文分析。\n");
    }
    summary.push_str(&lines);
    Ok((summary, partial))
}

pub fn verify(job: &Request, records: &[Value], error: &str) -> Result<String> {
    let spec = job.script.spec();
    if spec.flow == "XHSPublicOpinion" {
        return opinion(records).map(|r| r.0);
    }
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
        "collect" if spec.flow == "XHSSearchSuggestCollector" => {
            let keywords = p["search_keywords"]
                .as_str()
                .context(error.to_owned())?
                .replace("\\n", "\n");
            records.iter().all(|row| {
                populated(row, "keyword")
                    && populated(row, "suggestions")
                    && keywords.lines().any(|word| row["keyword"] == word.trim())
            })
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
        let collection = job.script.is_read_collection();
        for row in records
            .iter()
            .take(if collection { records.len() } else { 10 })
        {
            let fields = [
                "title",
                "topic",
                "keyword",
                "suggestions",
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
            if collection {
                summary.push_str(&line);
                if let Some(url) = row["source_url"]
                    .as_str()
                    .and_then(|url| url.split(['?', '#']).next())
                    .filter(|url| valid_link(&spec.platform, url))
                {
                    summary.push_str(" · ");
                    summary.push_str(url);
                }
            } else {
                summary.extend(line.chars().take(500));
            }
        }
    }
    if matches!(spec.flow.as_str(), "XHSNurturing" | "DouyinNurturing") {
        let planned_text = p["search_keywords"]
            .as_str()
            .unwrap_or_default()
            .replace("\\n", "\n");
        let planned = planned_text
            .lines()
            .map(str::trim)
            .filter(|word| !word.is_empty())
            .collect::<Vec<_>>();
        let searched = record["searches"]
            .as_object()
            .map(|words| {
                words
                    .iter()
                    .map(|(word, count)| format!("{}（{}次）", word, count.as_u64().unwrap_or(0)))
                    .collect::<Vec<_>>()
            })
            .unwrap_or_default();
        let searched_text = if searched.is_empty() {
            "未记录".to_owned()
        } else {
            searched.join("、")
        };
        let details =
            record["notes"].as_u64().unwrap_or(0) + record["videos"].as_u64().unwrap_or(0);
        let likes = record["likes"].as_u64().unwrap_or(0);
        let saves = record["saves"].as_u64().unwrap_or(0);
        let follows = record["follows"].as_u64().unwrap_or(0);
        let comments = record["comments"].as_u64().unwrap_or(0);
        let duration = if record["reached"] == true {
            "已达到设定时长"
        } else {
            "未记录达到设定时长"
        };
        if spec.flow == "DouyinNurturing" {
            let rounds = record["rounds"].as_u64().unwrap_or(0);
            ensure!(
                record["reached"] == true
                    && rounds > 0
                    && record["follows"] == 0
                    && record["likes"].is_u64()
                    && (likes == 0 || spec.gates.iter().any(|g| g == "点赞")),
                "抖音养号缺少匹配回执"
            );
            summary.push_str(&format!(
                "\n任务简报\n时长：{duration}\n实际提交搜索：{searched_text}\n浏览轮数：{rounds}\n点赞双击：{likes} 次（未核实平台状态）"
            ));
            return Ok(summary);
        }
        summary.push_str(&format!(
            "\n任务简报\n时长：{}\n计划搜索：{}\n实际提交搜索：{}\n浏览轮数：{}\n进入内容：{} 篇\n互动：点赞 {}、收藏 {}、关注 {}、评论 {}",
            duration,
            if planned.is_empty() { "未指定".to_owned() } else { planned.join("、") },
            searched_text,
            record["rounds"].as_u64().unwrap_or(0),
            details,
            likes,
            saves,
            follows,
            comments,
        ));
    }
    Ok(summary)
}

#[test]
fn preserves_note_identity_and_attributed_growth_without_tracking_parameters() -> Result<()> {
    let job: Request = serde_json::from_value(serde_json::json!({
        "script":"xhs/collect/xhs_metrics_tsdb_scraper","account":"a","params":{},"_thread":"t"
    }))?;
    let metrics = serde_json::json!({"view_count":30,"exposure":60,"followers_gained":2});
    let result = snapshot(
        &job,
        &serde_json::json!({"records":[{
            "title":"雨天客片","source_url":"https://www.xiaohongshu.com/explore/123?share=example",
            "metrics_text":metrics.to_string()
        }]}),
    )?;
    let post = serde_json::to_value(&result.posts[0])?;
    assert_eq!(
        post["source_url"],
        "https://www.xiaohongshu.com/explore/123"
    );
    assert_eq!(post["followers_gained"], 2);
    assert_eq!(post["exposure"], 60);
    assert!(post["published_at"].is_null());
    Ok(())
}
