//! SMA 插件的脚本契约、可选意图提示和旧日程兼容。
use regex::Regex;
use serde::{Deserialize, Serialize};
use serde_json::Value;
use std::sync::LazyLock;

#[derive(Clone, Copy, Debug, Serialize, PartialEq, Eq)]
#[serde(transparent)]
pub struct Script(&'static str);

impl<'de> Deserialize<'de> for Script {
    fn deserialize<D: serde::Deserializer<'de>>(d: D) -> Result<Self, D::Error> {
        let id = String::deserialize(d)?;
        Self::find(&id).ok_or_else(|| serde::de::Error::custom("未登记或仅限人工处理的 SMA 脚本"))
    }
}
#[derive(Debug, Clone, Deserialize, Serialize, PartialEq)]
#[serde(deny_unknown_fields)]
pub struct Route {
    #[serde(skip_serializing)]
    aliases: Vec<String>,
    #[serde(skip_serializing)]
    keywords: Vec<String>,
    #[serde(skip_serializing)]
    exclude: Vec<String>,
    #[serde(skip_serializing)]
    require_any: Vec<String>,
}
static ROUTES: LazyLock<Vec<(Script, &'static Route)>> = LazyLock::new(|| {
    scripts()
        .filter_map(|script| Some((script, script.spec().phrases.as_ref()?)))
        .collect()
});
#[derive(Debug, Clone, Deserialize, Serialize, PartialEq)]
pub struct ScriptSpec {
    pub id: String,
    pub title: String,
    pub app: String,
    pub platform: String,
    pub intent: String,
    pub needs: Vec<String>,
    pub gates: Vec<String>,
    pub browse: bool,
    pub kind: String,
    pub label: String,
    pub media: String,
    pub flow: String,
    pub fields: Value,
    pub sha256: String,
    pub source: Option<String>,
    #[serde(skip_serializing)]
    phrases: Option<Route>,
}
// Script handles borrow the catalog for the process lifetime. A desktop loads
// its approved plugin at startup. The server and legacy clients use their own build.
static SPECS: std::sync::OnceLock<Vec<ScriptSpec>> = std::sync::OnceLock::new();
fn bundled_specs() -> Vec<ScriptSpec> {
    serde_json::from_str(include_str!(
        "../../../sma-mcp/plugin/sma_script_specs.json"
    ))
    .expect("共享 SMA ScriptSpec")
}

pub fn load_catalog(path: &std::path::Path) -> anyhow::Result<()> {
    let specs: Vec<ScriptSpec> = serde_json::from_slice(&std::fs::read(path)?)?;
    let mut ids = std::collections::HashSet::new();
    for spec in &specs {
        anyhow::ensure!(
            ids.insert(&spec.id) && !spec.id.is_empty(),
            "脚本编号重复或为空"
        );
    }
    // A compatible update can add scripts or change implementations, but cannot
    // reinterpret a confirmed job's platform or silently expand its authority.
    for old in bundled_specs().iter().filter(|s| s.kind != "manual") {
        anyhow::ensure!(
            specs.iter().any(|s| s.id == old.id
                && s.app == old.app
                && s.platform == old.platform
                && s.kind == old.kind
                && s.media == old.media
                && s.gates == old.gates
                && s.browse == old.browse),
            "脚本 {} 的授权契约不兼容",
            old.id
        );
    }
    // Re-enabling the same plugin can reuse the existing static handles.
    if let Err(next) = SPECS.set(specs) {
        anyhow::ensure!(
            SPECS.get() == Some(&next),
            "脚本目录已载入，更新后请重启 Loop"
        );
    }
    Ok(())
}

pub fn all_specs() -> &'static [ScriptSpec] {
    SPECS.get_or_init(bundled_specs)
}
pub fn scripts() -> impl Iterator<Item = Script> {
    all_specs()
        .iter()
        .filter(|s| s.kind != "manual")
        .map(|s| Script(&s.id))
}

#[allow(non_upper_case_globals)]
impl Script {
    pub const Comment: Self = Self("douyin/douyin_comment");
    pub const Browse: Self = Self("xhs/base/xhs_ces_nurturing");
    pub const DouyinKeyword: Self = Self("douyin/douyin_keyword_nurturing");
    pub const DouyinLike: Self = Self("douyin/douyin_like_nurturing");
    pub const DouyinBrowse: Self = Self("douyin/douyin_nurturing");
    pub const KuaishouBrowse: Self = Self("ks/ks_nurturing");
    pub const BilibiliBrowse: Self = Self("bilibili/bili_nurturing");
    pub const WeiboBrowse: Self = Self("weibo/weibo_nurturing");
    pub fn find(id: &str) -> Option<Self> {
        scripts().find(|s| s.id() == id)
    }
    pub fn publisher(app: &str, media: &str) -> Option<Self> {
        scripts().find(|s| {
            s.app() == app
                && s.spec().kind == "publish"
                && s.spec().media == media
                && !s.id().ends_with("coolapk_image_publisher")
        })
    }
    pub fn source_id(self) -> &'static str {
        self.spec().source.as_deref().unwrap_or(self.id())
    }
    pub fn is_publish(self) -> bool {
        self.spec().kind == "publish"
    }
    /// Only catalogued data readers. No inference from a task title, an
    /// empty allow list alone, or the fact that a script returned rows.
    pub fn is_read_collection(self) -> bool {
        let spec = self.spec();
        spec.gates.is_empty() && matches!(spec.kind.as_str(), "collect" | "analysis" | "lead")
    }
    pub const Metrics: Self = Self("xhs/collect/xhs_metrics_tsdb_scraper");
    pub const Keyword: Self = Self("xhs/base/xhs_keyword_nurturing");
    pub const Like: Self = Self("xhs/base/xhs_like_nurturing");
    pub fn spec(self) -> &'static ScriptSpec {
        all_specs()
            .iter()
            .find(|s| s.id == self.id())
            .expect("SMA 脚本缺少共享规格")
    }
    pub fn id(self) -> &'static str {
        self.0
    }
    /// Only reviewed account metrics, never searches, exports or interactions.
    pub fn is_metrics(self) -> bool {
        self.spec().kind == "collect"
            && self.spec().gates.is_empty()
            && matches!(
                self.id(),
                "xhs/collect/xhs_metrics_tsdb_scraper"
                    | "fb/collect/fb_metrics_tsdb_scraper"
                    | "threads/collect/threads_metrics_tsdb_scraper"
                    | "weibo/collect/weibo_metrics_tsdb_scraper"
                    | "ins/collect/ins_metrics_tsdb_scraper"
                    | "tiktok/collect/tiktok_metrics_tsdb_scraper"
                    | "coolapk/collect/coolapk_metrics_tsdb_scraper"
            )
    }
    pub fn is_browse(self) -> bool {
        self.spec().browse
    }
    pub fn app(self) -> &'static str {
        &self.spec().app
    }
    pub fn platform(self) -> &'static str {
        &self.spec().platform
    }
    pub fn title(self) -> &'static str {
        &self.spec().title
    }
}

pub const BROWSE_JOB: &str = "sma.xhs/base/xhs_ces_nurturing";
/// 原有养号任务没有时长参数时，沿用 SMA 脚本的 600 秒默认；对话缺时长则先问。
pub const DEFAULT_SECONDS: u32 = 600;
// 日程管理、只打开、限定前台、只问方法和否定句都不是开始执行。
static SKIP: LazyLock<Regex> = LazyLock::new(|| {
    Regex::new(concat!(
        r"停下|停止|停掉|停了|取消|暂停|关掉|恢复|禁用|删除|修改|改成|改到|调整|查看任务|查一下|检查|上次|是否|能不能|如何|怎么|为什么|记录|进度|失败|教程|",
        r"只打开|只启动|摸索|探索一下|极速版|国际版|当前(应用|页面|界面|软件|\s*app|屏幕)|这个页面|前台应用|现在的应用|不要切换|",
        r"(?:不(?:要|用|想|许)?|别|禁止)\s*(?:养号|刷|浏览|在|给)|(?:打开|切到|在)微信"
    )).unwrap()
});
static DURATION: LazyLock<Regex> = LazyLock::new(|| {
    Regex::new(r"([0-9]+|[一二两三四五六七八九十]+)\s*(分钟|分|秒钟|秒)").unwrap()
});
static QUOTED: LazyLock<Regex> =
    LazyLock::new(|| Regex::new(r#"「[^」]*」|“[^”]*”|"[^"]*""#).unwrap());
static NEGATIVE: LazyLock<Regex> = LazyLock::new(|| {
    Regex::new(r"(?:不(?:要|用|许|需要|允许)?|禁止|别|无需)\s*(?:点赞|点个赞|关注|收藏|评论|互动|搜索)(?:[、和及或](?:点赞|关注|收藏|评论|互动|搜索))*").unwrap()
});
static COUNT: LazyLock<Regex> = LazyLock::new(|| {
    Regex::new(r"(?:[0-9一二三四五六七八九十两]+)\s*(?:篇|条|个视频|个笔记|个作品|次滑动)").unwrap()
});

/// 仅允许用纯时长补全上一条缺时长的浏览请求，不能拿上轮的平台解释新任务。
pub fn duration_only(text: &str) -> bool {
    let text = text.trim().trim_end_matches(['。', '！', '!']);
    DURATION.find(text).is_some_and(|m| m.as_str() == text) && duration(text).is_some()
}

pub fn duration(text: &str) -> Option<u32> {
    let mut it = DURATION.captures_iter(text).filter(|c| {
        let prefix = text[..c.get(0).unwrap().start()].trim_end();
        !prefix.ends_with(['每', '隔', '.', ':', '：', '-'])
    });
    let c = it.next()?;
    if it.next().is_some() {
        return None;
    }
    let digit = |s: &str| match s {
        "两" => Some(2),
        _ => ["一", "二", "三", "四", "五", "六", "七", "八", "九"]
            .iter()
            .position(|v| *v == s)
            .map(|i| i as u32 + 1),
    };
    let n = c[1].parse::<u32>().ok().or_else(|| {
        if let Some((tens, units)) = c[1].split_once('十') {
            let tens = if tens.is_empty() { 1 } else { digit(tens)? };
            let units = if units.is_empty() { 0 } else { digit(units)? };
            Some(tens * 10 + units)
        } else {
            digit(&c[1])
        }
    })?;
    if c[2].starts_with('分') {
        n.checked_mul(60)
    } else {
        Some(n)
    }
}

fn contains(text: &str, words: &[String]) -> bool {
    words.iter().any(|w| text.contains(w.as_str()))
}

mod business;
pub mod schedule;
pub use business::{media_kind, publication};

/// app 为明确包名；前台指令由调用方标记，不能凭历史账号猜测应用。
pub fn goal(text: &str, app: Option<&str>) -> Option<Script> {
    let lower = text.trim().to_ascii_lowercase();
    let text = QUOTED.replace_all(&lower, "");
    let command = text
        .replace("修改昵称", "编辑资料")
        .replace("修改简介", "编辑资料")
        .replace("修改资料", "编辑资料")
        .replace("健康检查", "健康检测")
        .replace("快手极速版", "快手");
    if text.is_empty() || SKIP.is_match(&command) || text.matches("https://").count() > 1 {
        return None;
    }
    // Strip exclusions only for identifying nurturing modes. Never strip a veto on another task.
    let action = NEGATIVE.replace_all(&text, "");
    if action != text
        && let Some(hit) = business::business_goal(&action, app)
        && matches!(
            hit,
            Script::Keyword | Script::DouyinKeyword | Script::Like | Script::DouyinLike
        )
        && !(matches!(hit, Script::Like | Script::DouyinLike)
            && NEGATIVE
                .find_iter(&text)
                .any(|m| m.as_str().contains(['赞', '互'])))
    {
        return Some(hit);
    }
    if let Some(hit) = business::business_goal(&text, app) {
        return Some(hit);
    }
    if text.contains("极速版") {
        return None;
    }
    let named: Vec<_> = ROUTES
        .iter()
        .filter(|(_, r)| contains(&text, &r.aliases))
        .collect();
    if named
        .iter()
        .any(|(s, _)| s.platform() != named[0].0.platform())
    {
        return None;
    }
    let mut fit = ROUTES.iter().filter(|(script, route)| {
        let selected = named.iter().any(|(s, _)| s == script);
        let target = match app.filter(|a| !a.is_empty()) {
            Some(pkg) => script.app() == pkg && (named.is_empty() || selected),
            None => selected,
        };
        target
            && contains(&action, &route.keywords)
            && !contains(&action, &route.exclude)
            && (contains(&action, &route.require_any)
                || (script.is_browse() && DURATION.is_match(&action)))
            && !(script.is_browse() && COUNT.is_match(&action))
    });
    let (script, _) = fit.next()?;
    fit.next().is_none().then_some(*script)
}

/// 同一套规则处理手动、计划和日常。不能把用户启用的搜索或互动丢掉后冒充命中。
pub fn warmup(params: &Value) -> Option<(Script, Value)> {
    let map = params.as_object()?;
    if map
        .keys()
        .any(|k| !matches!(k.as_str(), "topics" | "like" | "follow" | "run_seconds"))
    {
        return None;
    }
    let flag = |value: &Value| match value {
        Value::Null => Some(false),
        Value::Bool(b) => Some(*b),
        _ => match value
            .as_str()
            .map(str::to_lowercase)
            .unwrap_or_else(|| value.to_string())
            .trim()
        {
            "true" | "yes" | "y" | "on" | "1" | "是" | "开" | "开启" => Some(true),
            "false" | "no" | "n" | "off" | "0" | "否" | "不" | "不要" | "关" | "关闭" | "" => {
                Some(false)
            }
            _ => None,
        },
    };
    // The upstream flow has no follow action. Keep that workflow intact.
    if flag(&params["follow"])? {
        return None;
    }
    let like = flag(&params["like"])?;
    let topics: Vec<_> = match &params["topics"] {
        Value::String(s) => s.split(['、', ',', '，']).collect(),
        Value::Array(items) => items.iter().map(Value::as_str).collect::<Option<_>>()?,
        Value::Null => vec![],
        _ => return None,
    };
    let keywords = topics
        .into_iter()
        .map(str::trim)
        .filter(|s| !s.is_empty())
        .collect::<Vec<_>>();
    if keywords.len() > 3
        || keywords
            .iter()
            .any(|word| word.chars().count() > 100 || word.contains(['\n', '\r']))
    {
        return None;
    }
    let keywords = keywords.join("\n");
    if keywords.is_empty() && !like {
        return None;
    }
    let seconds = match params.get("run_seconds") {
        Some(Value::String(s)) => serde_json::json!(s.parse::<u32>().unwrap_or(0)),
        Some(v) => v.clone(),
        None => serde_json::json!(DEFAULT_SECONDS),
    };
    if !seconds.as_u64().is_some_and(|n| (10..=1800).contains(&n)) {
        return None;
    }
    Some((
        if like { Script::Like } else { Script::Keyword },
        serde_json::json!({"run_seconds":seconds,"search_keywords":keywords}),
    ))
}

pub fn queued(skill: &str, params: &Value) -> Option<anyhow::Result<u32>> {
    if skill != BROWSE_JOB && skill != "xhs.warmup" {
        return None;
    }
    let Some(map) = params.as_object() else {
        return Some(Err(anyhow::anyhow!("SMA 参数格式错误")));
    };
    let pure = map.iter().all(|(k, v)| match k.as_str() {
        "topics" => {
            v.is_null()
                || v.as_str().is_some_and(|s| s.trim().is_empty())
                || v.as_array().is_some_and(|a| a.is_empty())
        }
        "like" | "follow" => {
            v.is_null()
                || v == false
                || v == 0
                || v.as_str().is_some_and(|s| {
                    matches!(
                        s.trim().to_lowercase().as_str(),
                        "" | "false"
                            | "no"
                            | "n"
                            | "off"
                            | "0"
                            | "否"
                            | "不"
                            | "不要"
                            | "关"
                            | "关闭"
                    )
                })
        }
        "run_seconds" => true,
        _ => false,
    });
    if !pure {
        return (skill == BROWSE_JOB)
            .then(|| Err(anyhow::anyhow!("SMA 纯浏览不支持搜索或互动参数")));
    }
    let seconds = match map.get("run_seconds") {
        None => Some(DEFAULT_SECONDS),
        Some(v) => v
            .as_u64()
            .and_then(|n| n.try_into().ok())
            .or_else(|| v.as_str()?.parse::<u32>().ok()),
    };
    Some(
        seconds
            .filter(|v| (10..=1800).contains(v))
            .ok_or_else(|| anyhow::anyhow!("SMA 浏览时长须为 10 至 1800 秒")),
    )
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::json;
    #[test]
    fn legacy_phrase_rules_bind_to_registered_scripts() {
        assert_eq!(ROUTES.len(), 6);
        for s in [
            Script::Comment,
            Script::Browse,
            Script::DouyinBrowse,
            Script::KuaishouBrowse,
            Script::BilibiliBrowse,
            Script::WeiboBrowse,
        ] {
            assert!(ROUTES.iter().any(|(script, _)| *script == s));
            assert_eq!(json!(s), s.id());
        }
        assert_eq!(Script::Comment.spec().gates, ["点赞", "评论"]);
    }
    #[test]
    fn matches_only_supported_business_intents() {
        for text in [
            "小红书浏览 60 秒，不点赞、不关注",
            "小红书刷一分钟",
            "小红书浏览60秒，不用点赞，不做其他操作",
            "刷小红书 3 分钟",
            "用小红书养号",
            "小红书纯浏览，不搜索、点赞、收藏或关注",
        ] {
            assert_eq!(goal(text, None), Some(Script::Browse), "{text}");
        }
        for text in [
            "微博刷一分钟，不点赞不关注",
            "微博纯浏览60秒",
            "微博养号十分钟",
            "B站刷一分钟，不点赞不关注",
            "哔哩哔哩纯浏览60秒",
            "B站养号十分钟",
            "快手刷一分钟，不点赞不关注",
            "快手纯浏览60秒",
            "快手养号十分钟",
            "抖音刷一分钟，不点赞不关注",
            "抖音纯浏览60秒",
            "刷抖音 3 分钟",
            "抖音养号十分钟",
        ] {
            let expected = if text.contains("快手") {
                Script::KuaishouBrowse
            } else if text.contains("B站") || text.contains("哔哩") {
                Script::BilibiliBrowse
            } else if text.contains("微博") {
                Script::WeiboBrowse
            } else {
                Script::DouyinBrowse
            };
            assert_eq!(goal(text, None), Some(expected), "{text}");
        }
        for text in [
            "微博搜科技刷一分钟",
            "微博刷视频并点赞",
            "微博刷 5 个视频",
            "微博养号，点赞",
            "微博刷直播",
            "B站搜科技刷一分钟",
            "B站刷视频并点赞",
            "B站刷 5 个视频",
            "B站养号，关注作者",
            "B站刷直播",
            "快手搜美食刷一分钟",
            "快手刷视频并点赞",
            "快手刷 5 个视频",
            "快手养号，关注作者",
            "快手刷直播",
            "抖音刷 5 个视频",
            "抖音养号，关注作者",
            "抖音刷直播",
            "只打开抖音",
        ] {
            assert_eq!(goal(text, None), None, "{text}");
        }
        for text in [
            "抖音搜美食刷一分钟",
            "抖音按关键词养号，不点赞、不关注",
            "抖音养号，方向是潮玩，不互动",
        ] {
            assert_eq!(goal(text, None), Some(Script::DouyinKeyword), "{text}");
        }
        for text in ["抖音刷视频并点赞", "抖音关键词养号，点赞，不关注、不评论"]
        {
            assert_eq!(goal(text, None), Some(Script::DouyinLike), "{text}");
        }
        assert_eq!(goal("抖音养号，搜美食并点赞", Some("com.xingin.xhs")), None);
        assert_eq!(goal("抖音养号，搜美食并关注", None), None);
        for text in [
            "抖音视频评论",
            "给 https://v.douyin.com/abcd/ 点赞并留言「好看」",
            "在抖音给作品点赞并评论：好看",
        ] {
            assert_eq!(goal(text, None), Some(Script::Comment), "{text}");
        }
        for text in [
            "小红书搜美食养号并关注",
            "小红书养号，关注作者",
            "小红书浏览 5 篇笔记",
            "小红书刷首页并点赞",
            "只打开小红书",
            "抖音查看视频评论",
            "抖音回复评论",
            "抖音视频不要评论",
            "抖音极速版视频评论",
            "用小红书搜抖音视频评论",
            "浏览60秒",
            "当前页面刷一分钟",
            "把小红书养号暂停",
            "取消小红书养号任务",
            "小红书养号改到下午三点",
            "不要在小红书浏览60秒",
            "小红书养号怎么做",
            "查看抖音视频评论数据",
            "在微信里分享抖音视频评论",
            "在小红书看某个作者的主页60秒",
        ] {
            assert_eq!(goal(text, None), None, "{text}");
        }
        assert_eq!(goal("抖音视频评论", Some("com.xingin.xhs")), None);
        assert_eq!(goal("纯浏览", Some("com.xingin.xhs")), Some(Script::Browse));
        assert_eq!(duration("浏览 2 分钟"), Some(120));
        assert_eq!(duration("浏览一分钟"), Some(60));
        assert_eq!(duration("小红书刷十五分钟"), Some(900));
        assert_eq!(duration("每隔30分钟浏览60秒"), Some(60));
        assert_eq!(duration("浏览1.5分钟"), None);
    }
    #[test]
    fn scheduled_scope_preserves_topics_and_permissions() {
        assert_eq!(
            goal("每天小红书养号，方向是 AI 工具，不点赞、不关注", None),
            Some(Script::Keyword)
        );
        assert!(warmup(&json!({"topics":["1","2","3","4"]})).is_none());
        assert!(warmup(&json!({"topics":["1"],"run_seconds":1})).is_none());
        assert_eq!(
            queued(
                "xhs.warmup",
                &json!({"like":"否","follow":false,"topics":[]})
            )
            .unwrap()
            .unwrap(),
            DEFAULT_SECONDS
        );
        for params in [
            json!({"topics":["咖啡"]}),
            json!({"like":"是"}),
            json!({"follow":true}),
            json!({"other":"yes"}),
        ] {
            assert!(queued("xhs.warmup", &params).is_none());
            assert!(queued(BROWSE_JOB, &params).unwrap().is_err());
        }
        assert!(queued("xhs.read_stats", &json!({})).is_none());
        assert!(
            queued(BROWSE_JOB, &json!({"run_seconds":1}))
                .unwrap()
                .is_err()
        );
    }
}
