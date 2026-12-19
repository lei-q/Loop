//! SMA 命中只看任务语义。检测环境、账号授权和执行属于宿主，不得改变命中结果。
use regex::Regex;
use serde::{Deserialize, Serialize};
use serde_json::Value;
use std::sync::LazyLock;

#[derive(Clone, Copy, Debug, Serialize, Deserialize, PartialEq, Eq)]
pub enum Script {
    #[serde(rename = "douyin/douyin_comment")]
    Comment,
    #[serde(rename = "xhs/base/xhs_ces_nurturing")]
    Browse,
    #[serde(rename = "douyin/douyin_nurturing")]
    DouyinBrowse,
    #[serde(rename = "ks/ks_nurturing")]
    KuaishouBrowse,
    #[serde(rename = "bilibili/bili_nurturing")]
    BilibiliBrowse,
    #[serde(rename = "weibo/weibo_nurturing")]
    WeiboBrowse,
}
#[derive(Debug, Clone, Deserialize, Serialize)]
#[serde(deny_unknown_fields)]
pub struct Route {
    pub id: Script,
    #[serde(skip_serializing)]
    aliases: Vec<String>,
    #[serde(skip_serializing)]
    keywords: Vec<String>,
    #[serde(skip_serializing)]
    exclude: Vec<String>,
    #[serde(skip_serializing)]
    require_any: Vec<String>,
}
static ROUTES: LazyLock<Vec<Route>> = LazyLock::new(|| {
    serde_norway::from_str(include_str!("sma_routes.yaml")).expect("内置 SMA 路由表")
});
#[derive(Debug, Clone, Deserialize, Serialize)]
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
}
static SPECS: LazyLock<Vec<ScriptSpec>> = LazyLock::new(|| {
    serde_json::from_str(include_str!("../../../sma_script_specs.json"))
        .expect("共享 SMA ScriptSpec")
});
pub fn all_specs() -> &'static [ScriptSpec] {
    &SPECS
}
impl Script {
    pub fn route(self) -> &'static Route {
        ROUTES
            .iter()
            .find(|r| r.id == self)
            .expect("SMA 脚本缺少路由")
    }
    pub fn spec(self) -> &'static ScriptSpec {
        SPECS.iter().find(|s| s.id == self.id()).expect("SMA 脚本缺少共享规格")
    }
    pub fn id(self) -> &'static str {
        match self {
            Self::Comment => "douyin/douyin_comment",
            Self::Browse => "xhs/base/xhs_ces_nurturing",
            Self::DouyinBrowse => "douyin/douyin_nurturing",
            Self::KuaishouBrowse => "ks/ks_nurturing",
            Self::BilibiliBrowse => "bilibili/bili_nurturing",
            Self::WeiboBrowse => "weibo/weibo_nurturing",
        }
    }
    /// 限时纯浏览类脚本共用时长参数和校验。
    pub fn is_browse(self) -> bool {
        matches!(
            self,
            Self::Browse
                | Self::DouyinBrowse
                | Self::KuaishouBrowse
                | Self::BilibiliBrowse
                | Self::WeiboBrowse
        )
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

/// app 为明确包名；前台指令由调用方标记，不能凭历史账号猜测应用。
pub fn goal(text: &str, app: Option<&str>) -> Option<Script> {
    let lower = text.trim().to_ascii_lowercase();
    let text = QUOTED.replace_all(&lower, "");
    if text.is_empty() || SKIP.is_match(&text) || text.matches("https://").count() > 1 {
        return None;
    }
    let named: Vec<&Route> = ROUTES
        .iter()
        .filter(|r| contains(&text, &r.aliases))
        .collect();
    // 提到多个平台就无法判断目标；同一平台的多条路由由下面的语义检查区分。
    if named.iter().any(|r| r.id.platform() != named[0].id.platform()) {
        return None;
    }
    let pool: Vec<&Route> = match app.filter(|a| !a.is_empty()) {
        Some(pkg) => ROUTES
            .iter()
            .filter(|r| r.id.app() == pkg && (named.is_empty() || named.iter().any(|n| n.id == r.id)))
            .collect(),
        None => named,
    };
    let action = NEGATIVE.replace_all(&text, "");
    let mut fit = pool.into_iter().filter(|route| {
        contains(&action, &route.keywords)
            && !contains(&action, &route.exclude)
            && (contains(&action, &route.require_any)
                || (route.id.is_browse() && DURATION.is_match(&action)))
            && !(route.id.is_browse() && COUNT.is_match(&action))
    });
    let route = fit.next()?;
    if fit.next().is_some() {
        return None;
    }
    Some(route.id)
}

/// 同一套规则处理手动、计划和日常。不能把用户启用的搜索或互动丢掉后冒充命中。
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
    fn routes_cover_exactly_the_reviewed_scripts() {
        assert_eq!(ROUTES.len(), 6);
        for s in [
            Script::Comment,
            Script::Browse,
            Script::DouyinBrowse,
            Script::KuaishouBrowse,
            Script::BilibiliBrowse,
            Script::WeiboBrowse,
        ] {
            assert_eq!(s.route().id, s);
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
            "抖音搜美食刷一分钟",
            "抖音刷视频并点赞",
            "抖音刷 5 个视频",
            "抖音养号，关注作者",
            "抖音刷直播",
            "只打开抖音",
        ] {
            assert_eq!(goal(text, None), None, "{text}");
        }
        for text in [
            "抖音视频评论",
            "给 https://v.douyin.com/abcd/ 点赞并留言「好看」",
            "在抖音给作品点赞并评论：好看",
        ] {
            assert_eq!(goal(text, None), Some(Script::Comment), "{text}");
        }
        for text in [
            "小红书搜美食养号",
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
