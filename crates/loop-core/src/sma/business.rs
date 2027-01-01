use super::{Script, scripts};
use serde_json::{Value, json};
use std::path::PathBuf;

pub fn media_kind(files: &[PathBuf]) -> &'static str {
    match files.first() {
        None => "text",
        Some(file)
            if file
                .extension()
                .and_then(|v| v.to_str())
                .is_some_and(|ext| {
                    matches!(
                        ext.to_ascii_lowercase().as_str(),
                        "mp4" | "mov" | "m4v" | "3gp" | "webm"
                    )
                }) =>
        {
            "video"
        }
        _ => "image",
    }
}

/// Construct only from a confirmed post. The model cannot supply an album path.
pub fn publication(script: Script, title: &str, body: &str, count: usize, folder: &str) -> Value {
    let mut params = json!({"title":title, "body":body});
    if script.spec().media != "text" {
        params["images_nums"] = json!(count);
        params["folder_name"] = json!(folder);
    }
    params
}

const APPS: &[(&str, &[&str])] = &[
    ("com.xingin.xhs", &["小红书", "xhs"]),
    ("com.ss.android.ugc.aweme", &["抖音", "douyin"]),
    ("com.kuaishou.nebula", &["快手极速版"]),
    ("tv.danmaku.bili", &["b站", "哔哩哔哩", "bilibili"]),
    ("com.sina.weibo", &["微博", "weibo"]),
    ("com.coolapk.market", &["酷安", "coolapk"]),
    ("com.facebook.katana", &["facebook", "脸书"]),
    ("com.instagram.android", &["instagram", "ins发"]),
    ("com.instagram.barcelona", &["threads"]),
    ("com.zhiliaoapp.musically", &["tiktok"]),
    ("com.twitter.android", &["twitter", "推特"]),
    ("com.reddit.frontpage", &["reddit"]),
    ("com.larus.nova", &["豆包"]),
];

pub(super) fn business_goal(text: &str, app: Option<&str>) -> Option<Script> {
    let has = |words: &[&str]| words.iter().any(|w| text.contains(w));
    if has(&[
        "不要发",
        "别发",
        "不发",
        "禁止",
        "不要执行",
        "仅起草",
        "只写",
        "先给我看",
        "停在",
        "草稿",
        "取消",
        "不要评论",
        "不评论",
        "不要点赞",
    ]) {
        return None;
    }
    let mut names = APPS.iter().filter(|(_, aliases)| has(aliases));
    let named = names.next().map(|(pkg, _)| *pkg);
    let bound = app.filter(|a| !a.is_empty());
    if names.next().is_some() || named.zip(bound).is_some_and(|(a, b)| a != b) {
        return None;
    }
    let package = bound.or(named);
    let eligible = |s: &Script| package.is_none_or(|pkg| s.app() == pkg);
    let ids = text
        .split(|c: char| !(c.is_ascii_alphanumeric() || matches!(c, '_' | '/')))
        .collect::<Vec<_>>();
    let mut exact = scripts()
        .filter(eligible)
        .filter(|s| ids.contains(&s.id()) || text == s.title().to_ascii_lowercase());
    if let Some(script) = exact.next() {
        return exact.next().is_none().then_some(script);
    }
    let pkg = package?;
    let find = |suffix: &str| {
        scripts()
            .filter(eligible)
            .find(|s| s.id().ends_with(suffix))
    };
    if has(&[
        "发布",
        "发帖",
        "发笔记",
        "发一篇",
        "发一条",
        "发个帖子",
        "发图文",
        "发视频",
        "发文字",
        "投稿",
    ]) && !has(&[
        "评论",
        "留言",
        "私信",
        "发布页",
        "已发布",
        "发布前",
        "发布后",
        "发布记录",
    ]) {
        if has(&["酷图"]) {
            return find("coolapk_image_publisher");
        }
        let media = if has(&["视频", "reel"]) {
            "video"
        } else if has(&["图片", "图文", "配图", "照片", "相册"]) {
            "image"
        } else {
            "text"
        };
        return Script::publisher(pkg, media);
    }
    if pkg == "com.ss.android.ugc.aweme"
        && (has(&["养号", "养护", "刷视频", "刷抖音", "浏览"])
            || (has(&["刷"]) && super::DURATION.is_match(text)))
        && !super::COUNT.is_match(text)
        && !has(&[
            "关注",
            "收藏",
            "评论",
            "智能",
            "直播",
            "私信",
            "转发",
            "分享",
            "不点赞",
            "不搜索",
            "http",
            "采集",
            "作者",
        ])
    {
        if has(&["点赞", "点个赞"]) {
            return Some(Script::DouyinLike);
        }
        if has(&[
            "关键词",
            "话题",
            "搜",
            "方向是",
            "方向为",
            "方向：",
            "方向:",
        ]) {
            return Some(Script::DouyinKeyword);
        }
    }
    if pkg == "com.xingin.xhs"
        && has(&["养号", "养护"])
        && !has(&["关注", "收藏", "评论", "智能", "直播", "不点赞", "不搜索"])
    {
        if has(&["点赞", "点个赞"]) {
            return Some(Script::Like);
        }
        if has(&[
            "关键词",
            "话题",
            "搜索",
            "搜",
            "方向是",
            "方向为",
            "方向：",
            "方向:",
        ]) {
            return Some(Script::Keyword);
        }
    }
    if has(&[
        "读数据",
        "读账号数据",
        "读取账号数据",
        "更新作品数据",
        "查看作品数据",
    ]) {
        return find("metrics_tsdb_scraper");
    }
    if pkg == "com.xingin.xhs"
        && has(&["评论"])
        && (has(&["分析"])
            || (has(&["抓取", "抓全", "采集", "收集", "抓整个", "抓全部", "抓所有"])
                && has(&[
                    "帖子",
                    "笔记",
                    "评论区",
                    "评论内容",
                    "全部评论",
                    "所有评论",
                    "整个评论",
                ])
                && !has(&["用户", "意向", "直播", "发评论", "评论者"])))
        && !has(&[
            "只看当前屏",
            "只看主评",
            "只读主评",
            "顶级评论",
            "不展开",
            "不要展开",
            "不要回顶",
        ])
    {
        return find("public_opinion");
    }
    let rules: &[(&[&str], &str)] = &[
        (
            &["搜索联想词", "采集联想词", "搜索建议词"],
            "search_suggest_collect",
        ),
        (&["采集热榜"], "hot_rank_leads"),
        (&["采集评论用户"], "commit_user_collect"),
        (&["采集公共主页"], "page_search_collect"),
        (&["采集主页帖子"], "profile_posts_collect"),
        (&["采集短视频"], "reels_search_collect"),
        (&["采集直播评论"], "live_comment_leads"),
        (&["直播在线观众", "采集在线观众"], "live_online_user_leads"),
        (&["监测直播人数"], "realtime_viewer_monitor"),
        (&["直播养号"], "live_nurturing"),
        (&["进入直播间"], "join_live"),
        (&["采集意向评论"], "intent_comment_leads"),
        (&["挖掘线索"], "lead_mining"),
        (&["查找指定作品", "查找指定笔记"], "article_search"),
        (&["品牌问答分析"], "geo_search"),
        (&["楼中楼", "二级评论"], "nested_comment"),
        (&["查验评论", "核查评论", "口碑查验"], "comments_check"),
        (&["舆情"], "public_opinion"),
        (&["采集作者笔记", "采集作者作品"], "author_notes_collect"),
        (
            &["创作者热点", "采集热点", "热门话题榜"],
            "creator_hot_topics",
        ),
        (&["采集群聊", "采集群消息"], "group_chat_scraper"),
        (
            &["采集作品数据", "采集作品指标", "采集指标"],
            "metrics_tsdb_scraper",
        ),
        (
            &["采集笔记", "采集小红书笔记", "笔记采集"],
            "content_collect",
        ),
        (
            &["修改昵称", "修改简介", "编辑资料", "修改资料"],
            "profile_editor",
        ),
        (&["设为仅自己可见", "隐藏最近"], "permission_setter"),
        (&["智能养号"], "smart_nurturing"),
        (&["直播间点赞"], "live_like"),
        (
            &["直播间评论"],
            if pkg == "com.xingin.xhs" {
                "live_commit"
            } else {
                "live_comment"
            },
        ),
        (&["批量私信"], "bulk_dm"),
        (&["账号体检", "账号健康"], "account_health_check"),
        (&["搜索采集"], "search_collect"),
        (&["冷启动养号"], "cold_start"),
    ];
    for (words, suffix) in rules {
        if has(words) {
            return find(suffix);
        }
    }
    if has(&["评论", "留言"])
        && has(&["https://", "发评论", "发表评论"])
        && !has(&[
            "评论区",
            "回复",
            "查看",
            "读取",
            "采集",
            "评论数",
            "分析",
            "抖音",
        ])
    {
        return scripts()
            .filter(eligible)
            .find(|s| s.spec().kind == "comment" && *s != Script::Comment);
    }
    if !matches!(pkg, "com.xingin.xhs" | "com.ss.android.ugc.aweme")
        && has(&["养号"])
        && !has(&["冷启动", "智能"])
        && !has(&["直播", "搜索", "点赞", "收藏", "关注"])
    {
        return scripts()
            .filter(eligible)
            .find(|s| s.spec().kind == "nurture" && !s.id().contains("smart_"));
    }
    None
}

#[test]
fn all_registered_ids_route_to_their_own_package() {
    for script in scripts() {
        assert_eq!(
            super::goal(script.id(), Some(script.app())),
            Some(script),
            "{}",
            script.id()
        );
        let source = Script::find(script.source_id()).unwrap();
        assert_eq!(source.spec().sha256, script.spec().sha256);
    }
}

#[test]
fn publish_routes_match_confirmed_media_and_exclude_drafts() {
    for (goal, kind) in [
        ("小红书发帖", "text"),
        ("小红书发图文", "image"),
        ("小红书发视频", "video"),
    ] {
        let s = super::goal(goal, None).unwrap();
        assert_eq!(s.spec().media, kind);
        assert_eq!(Some(s), Script::publisher("com.xingin.xhs", kind));
    }
    assert!(super::goal("小红书不要发布图文", None).is_none());
    assert!(super::goal("小红书发帖", Some("com.sina.weibo")).is_none());
    assert!(
        super::goal("小红书采集作者笔记", None)
            .unwrap()
            .id()
            .ends_with("author_notes_collect")
    );
}

#[test]
fn xhs_comment_analysis_routes_to_public_opinion() {
    for text in [
        "小红书抓整个评论的内容",
        "采集小红书当前帖子的全部评论",
        "小红书号：123 分析一下我打开的这个帖子的评论内容",
    ] {
        assert_eq!(
            super::goal(text, None).map(|s| s.id()),
            Some("xhs/base/xhs_public_opinion")
        );
    }
    assert_ne!(
        super::goal("小红书采集评论用户", None).map(|s| s.id()),
        Some("xhs/base/xhs_public_opinion")
    );
    let script = super::goal("收集当前已经打开的小红书帖子评论，并进行分析", None);
    assert_eq!(script.map(|s| s.id()), Some("xhs/base/xhs_public_opinion"));
    let script = super::goal(
        "收集当前已经打开的小红书帖子中的评论，并进行分析",
        Some("com.xingin.xhs"),
    );
    assert_eq!(script.map(|s| s.id()), Some("xhs/base/xhs_public_opinion"));
    assert_eq!(super::goal("看看小红书评论", None), None);
}
