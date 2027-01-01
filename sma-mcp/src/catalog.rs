//! 首批已审阅脚本的白名单。目录和文件来自用户选择，绝不接受模型传路径或 CLI 参数。
use anyhow::{Context, Result, ensure};
use serde::{Deserialize, Serialize};
use serde_json::{Value, json};
use sha2::{Digest, Sha256};
use std::path::Path;

pub use loop_core::sma::Script;
pub fn scripts() -> impl Iterator<Item = Script> {
    loop_core::sma::scripts().filter(|s| s.source_id() == s.id())
}

#[derive(Debug, Clone, Deserialize, Serialize)]
#[serde(deny_unknown_fields)]
pub struct BundleManifest {
    pub schema: u32,
    pub bundle_version: String,
    pub scripts: std::collections::BTreeMap<String, String>,
}

pub fn read_manifest(dir: &Path) -> Result<Option<BundleManifest>> {
    let path = dir.join("sma_bundle.json");
    if !path.is_file() {
        return Ok(None);
    }
    let manifest: BundleManifest =
        serde_json::from_slice(&std::fs::read(&path)?).context("SMA bundle 清单格式错误")?;
    ensure!(manifest.schema == 1, "不支持的 SMA bundle 清单版本");
    ensure!(
        !manifest.bundle_version.trim().is_empty(),
        "SMA bundle 缺少版本"
    );
    ensure!(
        manifest.scripts.len() == scripts().count(),
        "SMA bundle 脚本清单不完整"
    );
    for script in scripts() {
        let id = script.id();
        let hash = manifest.scripts.get(id).context("SMA bundle 缺少脚本")?;
        ensure!(
            hash.len() == 64 && hash.bytes().all(|b| b.is_ascii_hexdigit()),
            "SMA bundle 哈希格式错误"
        );
        let data =
            std::fs::read(dir.join(format!("{id}.py"))).context("SMA bundle 缺少脚本文件")?;
        ensure!(
            format!("{:x}", Sha256::digest(data)) == hash.to_ascii_lowercase(),
            "SMA bundle 脚本哈希不匹配"
        );
        ensure!(script.source(dir).is_ok(), "SMA bundle 脚本不是已审阅版本");
    }
    Ok(Some(manifest))
}

/// Search by platform identity (including package aliases), never by a substring
/// of an arbitrary script id. For example X must not match XHS.
pub fn search(platform: &str, intent: &str) -> Vec<Value> {
    let platform = platform.trim().to_lowercase();
    let mut intent = intent.trim().to_lowercase();
    let platform = match platform.as_str() {
        "xiaohongshu" => "xhs",
        "哔哩哔哩" => "bilibili",
        "ks" => "kuaishou",
        "fb" => "facebook",
        "ins" => "instagram",
        "coolapk" => "app:com.coolapk.market",
        "doubao" => "app:com.larus.nova",
        id => id,
    };
    // Alma can supply several equivalent search terms in one catalog lookup.
    // Only collapse generic publishing terms. Keep media and action filters intact.
    let package = platform.strip_prefix("app:").unwrap_or(platform);
    if matches!(package, "xhs" | "小红书" | "com.xingin.xhs") {
        let query = intent.trim_start_matches("小红书").trim();
        if !query.is_empty()
            && query
                .split_whitespace()
                .all(|word| matches!(word, "发帖" | "发布" | "发笔记" | "发布笔记"))
        {
            intent = "publish".into();
        }
    }
    let apps: Vec<_> = loop_core::sma::scripts()
        .filter(|s| {
            s.platform() == platform
                || s.app() == package
                || (platform.chars().any(|c| !c.is_ascii())
                    && s.title().to_lowercase().starts_with(platform))
        })
        .map(|s| s.app())
        .collect();
    loop_core::sma::scripts()
        .filter(|s| platform.is_empty() || apps.contains(&s.app()))
        .map(|s| s.spec())
        .filter(|s| {
            intent.is_empty()
                || (s.kind == "nurture"
                    && matches!(s.flow.as_str(), "DouyinNurturing" | "XHSNurturing")
                    && matches!(
                        intent.as_str(),
                        "关键词" | "搜索" | "search" | "keyword" | "关键词养号"
                    ))
                || format!("{} {} {} {}", s.id, s.title, s.intent, s.kind)
                    .to_lowercase()
                    .contains(&intent)
        })
        .map(|s| {
            json!({"id":s.id,"title":s.title,"platform":s.platform,"kind":s.kind,
            "app":s.app,"media":s.media,"needs":s.needs,"gates":s.gates})
        })
        .collect()
}

/// Parameters accepted at the Loop chat boundary. The plugin runner still
/// consumes the unmodified Python spec and the host supplies internal fields.
pub fn chat_spec(script: Script) -> Value {
    let s = script.spec();
    let mut result = json!(s);
    let mut fields = s.fields.clone();
    let mut notes = Vec::new();
    if script.is_publish() {
        fields =
            json!({"title":{"type":"str","help":"标题"},"body":{"type":"str","help":"发布正文"}});
        if s.media != "text" {
            fields["files"] = json!({"type":"string[]","help":"按顺序传本话题附件名称，视频限一个，图片最多 18 张"});
        }
        if s.platform == "xhs" {
            notes.push("标题最多 20 字，正文最多 1000 字。");
        }
    } else if script.is_browse() {
        fields = json!({"run_seconds":{"type":"int","help":"纯浏览时长（秒），不搜索、不互动"}});
    } else {
        if let Some(map) = fields.as_object_mut() {
            map.retain(|k, _| {
                !super::business::host_only(&s.flow, k)
                    && !(s.kind == "article" && matches!(k.as_str(), "action" | "dispatch_content"))
                    && !(s.kind == "send" && k == "package")
            });
            if s.flow == "FacebookComment"
                && let Some(text) = map.remove("text")
            {
                map.insert("comment_list".into(), text);
            }
        }
        match s.kind.as_str() {
            "article" => notes.push("只读。按可用字段给出作品链接、搜索词或作者 ID 和作品标题。"),
            "profile" => notes.push("提供昵称或简介，头像不在本次范围内。"),
            "reply" => notes.push("最多回复一次。"),
            "privacy" => notes.push("明确要隐藏的作品数量，至少一条。"),
            "live_like" => notes.push("明确点赞次数，至少一次。"),
            _ => (),
        }
        if s.flow == "XHSContentCollect" {
            notes.push("非 feed 模式必须提供 search_keywords。");
        }
        if s.flow == "XHSPublicOpinion" {
            notes.push("已打开目标笔记时传 resume_current=true。只读核验当前页，在评论区从头逐屏采集主评和回复，尝试展开折叠项，不重新搜索。以回执原文、页头总数、到底证据和缺口为准。分析为空也要使用原文，样本不能当全量。用户限定只看当前屏、只读主评或不许回顶时改用按范围读屏。");
        }
        if script == Script::Comment {
            notes.push("先点赞再评论，需同时授权。提供单条规范抖音链接和不超过 200 字的单行评论。");
        }
        if s.kind == "nurture" && matches!(s.flow.as_str(), "DouyinNurturing" | "XHSNurturing") {
            notes.push("关键词入口不互动。需点赞时改用点赞养号入口，可同时传关键词。概率无法限定只赞相关内容、最低赞数或精确次数，有限定时用 smaGap 说明缺口，不得改成随机点赞。");
        }
        if s.flow == "DouyinNurturing" && !s.browse {
            notes.push("从抖音推荐页开始。search_keywords 每行一词，有词默认每轮 50% 搜索，无词不搜索。回执区分实际提交搜索和浏览轮数，不关注、不收藏。");
            if s.gates.iter().any(|g| g == "点赞") {
                notes.push(
                    "须明确允许点赞，默认概率 10%，推荐流与搜索结果均可能双击。回执仅证明双击。",
                );
            }
        }
        if s.flow == "XHSNurturing" {
            notes.push("未指定时，有关键词的搜索概率为 50%，无关键词为 0。热门采集可能覆盖搜索概率。搜索后仍会浏览列表，概率不保证次数或结果。");
            notes.push("点赞须明确授权，收藏和关注概率须设 0。only_follow_page 开启时不执行关键词搜索。score_threshold 是 CES 阈值，不能筛选点赞数。");
            if s.gates.iter().any(|g| g == "点赞") {
                notes.push("省略点赞概率时默认 15%。");
            }
        }
    }
    if let Some(map) = fields.as_object_mut() {
        for (key, f) in map {
            if matches!(key.as_str(), "run_seconds" | "duration")
                && matches!(s.kind.as_str(), "browse" | "nurture" | "live_browse")
            {
                f["min"] = json!(10);
                f["max"] = json!(1800);
            } else if key == "analyze_n_posts" {
                f["min"] = json!(f["min"].as_u64().unwrap_or(1).max(1));
                f["max"] = json!(f["max"].as_u64().unwrap_or(50).min(50));
            } else if key.ends_with("prob") && f.get("max").is_none() {
                f["min"] = json!(0);
                f["max"] = json!(100);
            }
            if key.contains("url") || key == "profile_links" {
                f["constraint"] = json!("单个本平台规范 HTTPS 链接");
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
                f["constraint"] = json!("一条单行原文，不要换行");
            }
        }
    }
    result["fields"] = fields;
    result["notes"] = json!(notes);
    result
}

pub trait ScriptFile {
    fn source(self, dir: &Path) -> Result<String>;
}
impl ScriptFile for Script {
    fn source(self, dir: &Path) -> Result<String> {
        let expected = &self.spec().sha256;
        let path = dir.join(format!("{}.py", self.source_id()));
        let err = "SMA 内置脚本缺失或校验失败";
        let meta = path.metadata().context(err)?;
        ensure!(meta.is_file() && meta.len() < 128 * 1024, "{err}");
        let data = std::fs::read(path).context(err)?;
        ensure!(
            format!("{:x}", Sha256::digest(&data)) == *expected,
            "脚本版本不匹配，{err}"
        );
        Ok(String::from_utf8(data)?)
    }
}

#[derive(Debug, Clone, Deserialize, Serialize)]
#[serde(deny_unknown_fields)]
pub struct Request {
    pub script: Script,
    pub account: String,
    pub phone: Option<String>,
    pub params: Params,
    #[serde(rename = "_thread")]
    pub thread: String,
    #[serde(default)]
    pub allow: Vec<String>,
    #[serde(skip)]
    pub expected_handle: String,
}
#[derive(Debug, Clone, Deserialize, Serialize)]
pub struct Params {
    #[serde(flatten)]
    pub business: serde_json::Map<String, serde_json::Value>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub target_url_list: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub comment_list: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub run_seconds: Option<u32>,
}

fn douyin_link(s: &str) -> bool {
    // 上游 BrowserManager 将链接交给 adb shell，P1b 只接受规范作品链接和短链接。
    if let Some(id) = s.strip_prefix("https://www.douyin.com/video/") {
        return (5..=24).contains(&id.len()) && id.bytes().all(|b| b.is_ascii_digit());
    }
    if let Some(code) = s.strip_prefix("https://v.douyin.com/") {
        let code = code.strip_suffix('/').unwrap_or(code);
        return (4..=64).contains(&code.len())
            && code
                .bytes()
                .all(|b| b.is_ascii_alphanumeric() || b == b'-' || b == b'_');
    }
    false
}
pub fn safe_serial(serial: &str) -> bool {
    !serial.is_empty()
        && serial.len() <= 160
        && !serial.starts_with('-')
        && serial
            .bytes()
            .all(|b| b.is_ascii_alphanumeric() || b"-_.:".contains(&b))
}
impl Request {
    pub fn app(&self) -> &str {
        if self.script.spec().kind == "send" {
            return self
                .params
                .business
                .get("package")
                .and_then(|v| v.as_str())
                .unwrap_or_default();
        }
        self.script.app()
    }
    pub fn validate(&self) -> Result<()> {
        ensure!(
            !self.thread.trim().is_empty() && !self.account.trim().is_empty(),
            "需要明确的话题和已绑定账号"
        );
        let p = &self.params;
        let spec = self.script.spec();
        let required_gates = spec.gates.join("、");
        let browse_like = spec.browse
            && !matches!(self.script, Script::DouyinBrowse | Script::Browse)
            && p.business.get("like_action_prob").is_some();
        ensure!(
            (browse_like && self.allow.iter().any(|gate| gate == "点赞"))
                || (self.allow.len() == spec.gates.len()
                    && spec.gates.iter().all(|gate| self.allow.contains(gate))),
            "请明确授权：{}",
            if browse_like {
                "点赞"
            } else {
                required_gates.as_str()
            }
        );
        if !spec.browse && self.script != Script::Comment {
            return super::business::validate(self);
        }
        let like_probability = p.business.get("like_action_prob").and_then(Value::as_u64);
        if let Some(probability) = like_probability {
            ensure!((1..=100).contains(&probability), "点赞概率须为 1 至 100");
            ensure!(
                self.allow.iter().any(|w| w == "点赞"),
                "启用点赞必须明确允许点赞"
            );
        }
        ensure!(
            p.business.keys().all(|key| key == "like_action_prob"),
            "不支持额外参数"
        );
        match self.script {
            Script::Comment => {
                ensure!(
                    self.allow.iter().any(|w| w == "点赞")
                        && self.allow.iter().any(|w| w == "评论"),
                    "此脚本会先点赞再评论，需明确允许两个动作"
                );
                ensure!(p.run_seconds.is_none(), "评论流程不接受浏览时长");
                ensure!(
                    p.target_url_list.as_deref().is_some_and(douyin_link),
                    "请提供单个规范抖音视频链接或 v.douyin.com 短链接，不含额外参数"
                );
                let text = p.comment_list.as_deref().unwrap_or_default();
                ensure!(
                    !text.is_empty()
                        && text.trim() == text
                        && text.chars().count() <= 200
                        && !text.chars().any(char::is_control)
                        && !text.contains("\\n"),
                    "请提供一条不超过 200 字的单行评论原文"
                );
            }
            _ => {
                ensure!(
                    self.allow.is_empty()
                        && p.target_url_list.is_none()
                        && p.comment_list.is_none(),
                    "只支持限时纯浏览，不含互动或搜索"
                );
                ensure!(
                    matches!(p.run_seconds, Some(10..=1800)),
                    "浏览时长须为 10 至 1800 秒"
                );
            }
        }
        Ok(())
    }
    pub fn details(&self) -> String {
        if self.script.is_metrics()
            && self.params.business.len() == 1
            && let Some(n) = self
                .params
                .business
                .get("analyze_n_posts")
                .and_then(Value::as_u64)
        {
            return format!(
                "{}，最多读取最近 {n} 条作品的指标。不会发布、评论或点赞。",
                self.script.title()
            );
        }
        if !self.script.is_browse() && self.script != Script::Comment {
            let params = serde_json::to_value(&self.params).unwrap_or_default();
            return format!(
                "{}\n授权动作：{}\n参数：{}",
                self.script.title(),
                self.allow.join("、"),
                params
            );
        }
        match self.script {
            Script::Comment => format!(
                "先点赞，再发送一条评论。\n作品：{}\n评论：{}",
                self.params.target_url_list.as_deref().unwrap_or_default(),
                self.params.comment_list.as_deref().unwrap_or_default()
            ),
            _ => format!(
                "浏览推荐页 {} 秒，不搜索、不点赞、不收藏、不关注。",
                self.params.run_seconds.unwrap_or_default()
            ),
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::json;
    #[test]
    fn search_handles_app_aliases_and_keeps_x_separate() {
        let x = search("X", "");
        assert!(!x.is_empty() && x.iter().all(|s| s["platform"] == "x"));
        assert_eq!(search("小红书", ""), search("xhs", ""));
        let publishers = search("xiaohongshu", "小红书 发帖 发布笔记");
        assert_eq!(publishers, search("xhs", "publish"));
        assert!(!publishers.is_empty() && publishers.iter().all(|s| s["kind"] == "publish"));
        assert!(search("xiaohongshu", "发布笔记 草稿箱").is_empty());
        assert_eq!(
            search("app:com.kuaishou.nebula", ""),
            search("kuaishou", "")
        );
        assert!(
            search("kuaishou", "")
                .iter()
                .any(|s| s["kind"] == "publish")
        );
        assert!(
            search("xhs", "关键词")
                .iter()
                .any(|s| s["id"] == Script::Keyword.id())
        );
        assert!(search("", "").iter().all(|s| s["kind"] != "manual"));
    }

    #[test]
    fn loop_fields_match_the_chat_boundary() {
        let browse = chat_spec(Script::Browse);
        assert_eq!(browse["fields"].as_object().unwrap().len(), 1);
        assert_eq!(browse["fields"]["run_seconds"]["min"], 10);
        let keyword = chat_spec(Script::Keyword);
        assert_eq!(keyword["fields"]["like_action_prob"]["max"], 100);
        assert!(keyword["fields"].get("score_threshold").is_some());
        let fb = chat_spec(Script::find("fb/base/fb_comment").unwrap());
        assert!(fb["fields"].get("comment_list").is_some() && fb["fields"].get("text").is_none());
        for script in loop_core::sma::scripts() {
            let spec = chat_spec(script);
            let fields = spec["fields"].as_object().unwrap();
            for k in &script.spec().needs {
                assert!(fields.contains_key(k), "{} missing {k}", script.id());
            }
            for k in fields.keys() {
                assert!(!super::super::business::host_only(&script.spec().flow, k));
            }
            if script.is_publish() {
                assert_eq!(fields.contains_key("files"), script.spec().media != "text");
            }
        }
    }

    // Keep behavior changes visible even when the generated parameter table stays identical.
    fn skill_inputs(root: &Path) -> std::collections::BTreeMap<String, String> {
        use std::{collections::BTreeMap, fs};
        let plugin = root.join("plugin");
        let dir = plugin.join("script");
        let bundle = read_manifest(&dir)
            .expect("先核对脚本、注册表和 bundle 指纹")
            .expect("缺少 SMA bundle 清单");
        let mut folders = vec![dir.clone()];
        while let Some(folder) = folders.pop() {
            for entry in fs::read_dir(folder).unwrap() {
                let entry = entry.unwrap();
                let path = entry.path();
                if entry.file_type().unwrap().is_dir() {
                    folders.push(path);
                } else if path.extension().is_some_and(|ext| ext == "py") {
                    let id = path
                        .strip_prefix(&dir)
                        .unwrap()
                        .with_extension("")
                        .to_string_lossy()
                        .replace('\\', "/");
                    assert!(
                        bundle.scripts.contains_key(&id),
                        "发现未纳入 SMA 清单的脚本 {id}，请检查技能"
                    );
                }
            }
        }

        // Include manual entries and routing phrases which are skipped in chat serialization.
        let specs: Vec<Value> =
            serde_json::from_slice(&fs::read(plugin.join("sma_script_specs.json")).unwrap())
                .unwrap();
        let mut platforms = BTreeMap::<String, BTreeMap<String, Value>>::new();
        for mut spec in specs {
            spec.sort_all_objects();
            let platform = spec["platform"].as_str().unwrap().to_owned();
            let id = spec["id"].as_str().unwrap().to_owned();
            assert!(
                platforms
                    .entry(platform)
                    .or_default()
                    .insert(id, spec)
                    .is_none(),
                "重复的 SMA 入口"
            );
        }
        let hash = |bytes: &[u8]| format!("{:x}", Sha256::digest(bytes));
        let mut inputs = BTreeMap::new();
        for (key, entries) in platforms {
            inputs.insert(
                format!("platform/{key}"),
                hash(&serde_json::to_vec(&entries).unwrap()),
            );
        }
        inputs.insert("bundle".into(), bundle.bundle_version);
        for file in ["bridge.py", "xhs_comments.py"] {
            let code = fs::read_to_string(root.join("src").join(file)).unwrap();
            inputs.insert(file.into(), hash(code.replace("\r\n", "\n").as_bytes()));
        }
        for entry in fs::read_dir(plugin).unwrap() {
            let path = entry.unwrap().path();
            if path.extension().is_some_and(|ext| ext == "whl") {
                inputs.insert(
                    path.file_name().unwrap().to_str().unwrap().to_owned(),
                    hash(&fs::read(path).unwrap()),
                );
            }
        }
        assert!(
            inputs.keys().any(|k| k.ends_with(".whl")),
            "缺少 SMA 运行库"
        );
        inputs
    }

    // Set UPDATE_SMA_REFERENCES=1 only after reviewing the upstream diff.
    #[test]
    fn skill_references_match_chat_catalog() {
        use std::fmt::Write;
        let root = Path::new(env!("CARGO_MANIFEST_DIR"));
        let dir = root.join("../skills/conversation/execution/phone-operation/references");
        let skill = std::fs::read_to_string(dir.parent().unwrap().join("SKILL.md")).unwrap();
        let update = std::env::var("UPDATE_SMA_REFERENCES").as_deref() == Ok("1");
        let inputs = skill_inputs(root);
        let baseline = root.join("skill-inputs.json");
        if !update {
            let previous: std::collections::BTreeMap<String, String> =
                serde_json::from_slice(&std::fs::read(&baseline).expect("缺少 SMA 技能基线"))
                    .unwrap();
            let changes: std::collections::BTreeSet<_> = inputs
                .keys()
                .chain(previous.keys())
                .filter(|k| previous.get(*k) != inputs.get(*k))
                .collect();
            assert!(
                changes.is_empty(),
                "SMA 有变动 {changes:?}，按 doc/SMA_INTEGRATION.md 核对并同步技能后刷新基线"
            );
        }
        let mut pages = std::collections::BTreeMap::new();
        for script in loop_core::sma::scripts() {
            let s = script.spec();
            let key = match s.platform.as_str() {
                "app:com.kuaishou.nebula" => "kuaishou",
                "app:com.coolapk.market" => "coolapk",
                "app:com.larus.nova" => "doubao",
                other => other.strip_prefix("app:").unwrap_or(other),
            };
            let page=pages.entry(key).or_insert_with(||format!("# SMA · {key} · {}\n\n按应用检索 `platform=app:{}`。这是随版本提供的索引，执行前查询本机 sma_search 和 sma_describe，核对 ready、字段范围、默认行为及授权。空白表示无固定要求，条件必填见说明。用户未授权的动作不得执行。\n\n| 用途 | 入口 | 必填 | 可选 | 需授权 | 使用说明 |\n|---|---|---|---|---|---|\n",s.app,s.app));
            let spec = chat_spec(script);
            let mut optional: Vec<_> = spec["fields"]
                .as_object()
                .unwrap()
                .keys()
                .filter(|k| !s.needs.contains(k))
                .map(|k| k.as_str())
                .collect();
            optional.sort();
            let mut notes: Vec<_> = spec["notes"]
                .as_array()
                .unwrap()
                .iter()
                .filter_map(Value::as_str)
                .collect();
            if !s.media.is_empty() {
                notes.insert(0, &s.media);
            }
            if let Some(source) = &s.source {
                notes.push("复用脚本");
                notes.push(source);
            }
            writeln!(
                page,
                "| {} | `{}` | {} | {} | {} | {} |",
                s.title,
                s.id,
                s.needs.join("、"),
                optional.join("、"),
                s.gates.join("、"),
                notes.join(" ")
            )
            .unwrap();
        }
        for entry in std::fs::read_dir(&dir).unwrap() {
            let name = entry.unwrap().file_name();
            if let Some(key) = name
                .to_str()
                .unwrap()
                .strip_prefix("sma-")
                .and_then(|s| s.strip_suffix(".md"))
            {
                assert!(
                    pages.contains_key(key),
                    "失效的平台参考 {name:?}，请核对后清理旧文件和技能索引"
                );
            }
        }
        for key in pages.keys() {
            assert!(
                key.chars()
                    .all(|c| c.is_ascii_alphanumeric() || ".-_".contains(c)),
                "无效平台名称 {key}"
            );
            assert!(
                skill.contains(&format!("references/sma-{key}.md")),
                "手机执行技能未索引平台 {key}"
            );
        }
        for (key, page) in pages {
            let file = dir.join(format!("sma-{key}.md"));
            if update {
                std::fs::create_dir_all(&dir).unwrap();
                std::fs::write(&file, &page).unwrap();
            }
            assert_eq!(
                std::fs::read_to_string(&file)
                    .unwrap_or_default()
                    .replace("\r\n", "\n"),
                page,
                "{} 与目录不一致",
                file.display()
            );
        }
        if update {
            std::fs::write(
                baseline,
                serde_json::to_string_pretty(&inputs).unwrap() + "\n",
            )
            .unwrap();
        }
    }

    #[test]
    fn douyin_browse_accepts_only_duration() {
        let ok = json!({"script":"douyin/douyin_nurturing","params":{"run_seconds":30},"account":"a","_thread":"t"});
        assert!(
            serde_json::from_value::<Request>(ok.clone())
                .unwrap()
                .validate()
                .is_ok()
        );
        for (k, v) in [
            ("allow", json!(["点赞"])),
            ("params", json!({"run_seconds":5})),
            ("params", json!({"run_seconds":30,"comment_list":"好"})),
            ("params", json!({"run_seconds":30,"search_keywords":"x"})),
        ] {
            let mut a = ok.clone();
            a[k] = v;
            assert!(
                serde_json::from_value::<Request>(a).map_or(true, |r| r.validate().is_err()),
                "{k}"
            );
        }
    }

    #[test]
    fn kuaishou_browse_accepts_only_duration() {
        let ok = json!({"script":"ks/ks_nurturing","params":{"run_seconds":30},"account":"a","_thread":"t"});
        assert!(
            serde_json::from_value::<Request>(ok.clone())
                .unwrap()
                .validate()
                .is_ok()
        );
        let mut bad = ok;
        bad["allow"] = json!(["关注"]);
        assert!(
            serde_json::from_value::<Request>(bad)
                .unwrap()
                .validate()
                .is_err()
        );
    }

    #[test]
    fn bilibili_browse_accepts_only_duration() {
        let ok = json!({"script":"bilibili/bili_nurturing","params":{"run_seconds":30},"account":"a","_thread":"t"});
        assert!(
            serde_json::from_value::<Request>(ok.clone())
                .unwrap()
                .validate()
                .is_ok()
        );
        let mut bad = ok;
        bad["allow"] = json!(["点赞"]);
        assert!(
            serde_json::from_value::<Request>(bad)
                .unwrap()
                .validate()
                .is_err()
        );
    }

    #[test]
    fn bundle_manifest_rejects_incomplete_or_bad_hashes_before_import() {
        let root =
            std::env::temp_dir().join(format!("loop-sma-manifest-{}", rand::random::<u64>()));
        std::fs::create_dir_all(&root).unwrap();
        std::fs::write(
            root.join("sma_bundle.json"),
            r#"{"schema":1,"bundle_version":"1.0.0","scripts":{}}"#,
        )
        .unwrap();
        assert!(read_manifest(&root).is_err());
        std::fs::write(
            root.join("sma_bundle.json"),
            r#"{"schema":2,"bundle_version":"1.0.0","scripts":{}}"#,
        )
        .unwrap();
        assert!(read_manifest(&root).is_err());
        let _ = std::fs::remove_dir_all(root);
    }

    #[test]
    fn weibo_browse_accepts_only_duration() {
        let ok = json!({"script":"weibo/weibo_nurturing","params":{"run_seconds":30},"account":"a","_thread":"t"});
        assert!(
            serde_json::from_value::<Request>(ok.clone())
                .unwrap()
                .validate()
                .is_ok()
        );
        let mut bad = ok;
        bad["allow"] = json!(["点赞"]);
        assert!(
            serde_json::from_value::<Request>(bad)
                .unwrap()
                .validate()
                .is_err()
        );
    }

    #[test]
    fn keyword_nurture_keeps_the_registered_nurturing_parameters() {
        let ok = json!({
            "script": "xhs/base/xhs_keyword_nurturing",
            "params": {"run_seconds": 600, "search_keywords": "AI工具", "search_action_prob": 100},
            "account": "a",
            "_thread": "t"
        });
        let job: Request = serde_json::from_value(ok).unwrap();
        job.validate().unwrap();
        assert!(job.details().contains("小红书关键词养号"));
        assert!(job.details().contains("AI工具"));
        let mut full = serde_json::to_value(&job).unwrap();
        full["params"]["like_action_prob"] = json!(0);
        full["params"]["collect_action_prob"] = json!(0);
        full["params"]["follow_action_prob"] = json!(0);
        full["params"]["score_threshold"] = json!(60);
        full["params"]["collect_hot_post"] = json!(0);
        full["params"]["enable_ai_agent"] = json!(0);
        full["params"]["only_follow_page"] = json!(0);
        let mut conflict = full.clone();
        conflict["params"]["only_follow_page"] = json!(1);
        let conflict: Request = serde_json::from_value(conflict).unwrap();
        assert!(
            conflict
                .validate()
                .unwrap_err()
                .to_string()
                .contains("跳过关键词")
        );
        let full: Request = serde_json::from_value(full).unwrap();
        full.validate().unwrap();
    }

    #[test]
    fn douyin_modes_check_keyword_and_consent() {
        for intent in ["搜索", "关键词", "养号", "search"] {
            let matches = search("抖音", intent);
            assert!(
                matches
                    .iter()
                    .any(|s| s["id"] == Script::DouyinKeyword.id())
            );
            assert!(matches.iter().any(|s| s["id"] == Script::DouyinLike.id()));
        }
        let mut args = json!({"script":Script::DouyinKeyword, "params":{"run_seconds":1200,
            "search_keywords":"潮玩","search_action_prob":80},"account":"a","_thread":"t"});
        let valid = |args: &Value| {
            serde_json::from_value::<Request>(args.clone())
                .unwrap()
                .validate()
                .is_ok()
        };
        assert!(valid(&args));
        args["params"]["like_action_prob"] = json!(15);
        assert!(!valid(&args));
        args["script"] = json!(Script::DouyinLike);
        assert!(!valid(&args));
        args["allow"] = json!(["点赞"]);
        assert!(valid(&args));
        args["params"]["collect_action_prob"] = json!(10);
        assert!(!valid(&args));
        args["params"]
            .as_object_mut()
            .unwrap()
            .remove("collect_action_prob");
        args["params"]
            .as_object_mut()
            .unwrap()
            .remove("search_keywords");
        assert!(!valid(&args));
    }
    #[test]
    fn rejects_unknown_script_or_runtime_arguments() {
        let mut a = json!({"script":"xhs/base/xhs_ces_nurturing","params":{"run_seconds":30},"account":"a","_thread":"t"});
        assert!(
            serde_json::from_value::<Request>(a.clone())
                .unwrap()
                .validate()
                .is_ok()
        );
        for k in [
            "deviceName",
            "appium_url",
            "like_action_prob",
            "search_keywords",
            "variables",
        ] {
            a["params"][k] = json!(1);
            assert!(
                serde_json::from_value::<Request>(a.clone())
                    .unwrap()
                    .validate()
                    .is_err()
            );
            a["params"].as_object_mut().unwrap().remove(k);
        }
        a["script"] = json!("../../other.py");
        assert!(serde_json::from_value::<Request>(a).is_err());
    }
    #[test]
    fn comment_is_one_explicit_pair() {
        let mut a:Request=serde_json::from_value(json!({"script":"douyin/douyin_comment","params":{"target_url_list":"https://v.douyin.com/Test_0123/","comment_list":"今天很棒"},"account":"a","_thread":"t","allow":["评论"]})).unwrap();
        assert!(a.validate().is_err());
        a.allow.push("点赞".into());
        assert!(a.validate().is_ok());
        for text in ["", "a\nb", "a\\nb"] {
            a.params.comment_list = Some(text.into());
            assert!(a.validate().is_err());
        }
        for link in [
            "https://v.douyin.com.evil/abcde",
            "https://v.douyin.com/12345/?x=abc",
            "https://v.douyin.com/12345/\nxxx",
        ] {
            assert!(!douyin_link(link));
        }
        assert!(safe_serial("emulator-5554"));
        assert!(safe_serial("127.0.0.1:5555"));
        assert!(!safe_serial("a; echo"));
    }
}
