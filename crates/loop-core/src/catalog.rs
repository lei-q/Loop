//! App 清单: what the apps people have on a phone are for, so that "点一杯奶茶" can be matched to the apps that do it.
//!
//! A task names a thing (奶茶, 导航, 发消息), not an app. Which app to use is a choice between the apps that can do it
//! and are on this phone, made with what the user prefers. This table is the first half: package, name, what it does
//! and the words a task says when it is about that. The second half (which of them is on the phone) is the phone's own
//! app list ([`crate::devinfo`]); the third (which one the user likes) is memory.
//!
//! The words are plain substrings of the goal: no scoring of near misses. An app that is not here is still found when
//! the goal names it ([`candidates`] matches the names of installed apps too).

use serde::Serialize;

pub struct Entry {
    pub package: &'static str,
    pub name: &'static str,
    /// What it can do, for the model and the user.
    pub about: &'static str,
    /// Words a goal that is about this app says.
    pub words: &'static [&'static str],
}

pub const APPS: &[Entry] = &[
    Entry {
        package: "com.sankuai.meituan",
        name: "美团",
        about: "外卖、到店团购、酒店、买菜、电影票",
        words: &[
            "外卖",
            "奶茶",
            "咖啡",
            "点餐",
            "餐厅",
            "团购",
            "美食",
            "买菜",
            "酒店",
            "电影票",
            "饮品",
            "夜宵",
            "早餐",
        ],
    },
    Entry {
        package: "me.ele",
        name: "饿了么",
        about: "外卖、超市和药品配送（淘宝闪购）",
        words: &[
            "外卖", "奶茶", "咖啡", "点餐", "夜宵", "早餐", "闪购", "饮品", "跑腿", "买药",
        ],
    },
    Entry {
        package: "com.taobao.taobao",
        name: "淘宝",
        about: "网购、淘宝闪购、查物流",
        words: &[
            "淘宝", "购物", "网购", "商品", "加购", "下单", "物流", "快递", "闪购",
        ],
    },
    Entry {
        package: "com.jingdong.app.mall",
        name: "京东",
        about: "网购、京东到家、查物流",
        words: &[
            "京东", "购物", "网购", "商品", "加购", "物流", "快递", "到家",
        ],
    },
    Entry {
        package: "com.xunmeng.pinduoduo",
        name: "拼多多",
        about: "网购、拼单、砍价",
        words: &["拼多多", "拼单", "砍价", "百亿补贴"],
    },
    Entry {
        package: "com.xingin.xhs",
        name: "小红书",
        about: "笔记、种草、搜攻略和探店、发笔记",
        words: &["小红书", "笔记", "种草", "攻略", "探店", "测评"],
    },
    Entry {
        package: "com.ss.android.ugc.aweme",
        name: "抖音",
        about: "短视频、直播、抖音团购、发视频",
        words: &["抖音", "短视频", "视频", "直播", "刷视频"],
    },
    Entry {
        package: "com.tencent.mm",
        name: "微信",
        about: "聊天、朋友圈、转账、小程序（喜茶、瑞幸等品牌点单多在这里）",
        words: &[
            "微信",
            "发消息",
            "朋友圈",
            "转账",
            "小程序",
            "喜茶",
            "瑞幸",
            "霸王茶姬",
            "蜜雪冰城",
            "库迪",
            "奈雪",
        ],
    },
    Entry {
        package: "com.eg.android.AlipayGphone",
        name: "支付宝",
        about: "付款、缴费、转账、小程序",
        words: &["支付宝", "缴费", "话费", "水电", "转账", "小程序"],
    },
    Entry {
        package: "com.autonavi.minimap",
        name: "高德地图",
        about: "导航、路线、附近的店、打车",
        words: &["导航", "路线", "怎么走", "附近", "地图", "打车"],
    },
    Entry {
        package: "com.dianping.v1",
        name: "大众点评",
        about: "找餐厅、看评价、排队、团购",
        words: &["点评", "探店", "餐厅", "评价", "排队", "团购"],
    },
    Entry {
        package: "com.sdu.didi.psnger",
        name: "滴滴出行",
        about: "打车、代驾",
        words: &["滴滴", "打车", "叫车", "代驾"],
    },
    Entry {
        package: "ctrip.android.view",
        name: "携程旅行",
        about: "机票、酒店、火车票、景点门票",
        words: &["携程", "机票", "酒店", "火车票", "景点", "门票", "订房"],
    },
    Entry {
        package: "com.MobileTicket",
        name: "铁路12306",
        about: "火车票购买和改签",
        words: &["12306", "火车票", "高铁", "动车", "改签"],
    },
    Entry {
        package: "tv.danmaku.bili",
        name: "哔哩哔哩",
        about: "视频、番剧、直播",
        words: &["哔哩哔哩", "B站", "b站", "番剧", "弹幕"],
    },
    Entry {
        package: "com.sina.weibo",
        name: "微博",
        about: "资讯、热搜、发微博",
        words: &["微博", "热搜"],
    },
    Entry {
        package: "com.android.settings",
        name: "设置",
        about: "系统设置：显示、声音、网络、权限",
        words: &[
            "设置",
            "亮度",
            "音量",
            "字体",
            "权限",
            "蓝牙",
            "飞行模式",
            "壁纸",
        ],
    },
];

/// An app on the phone, as the app list gives it.
pub struct Installed<'a> {
    pub package: &'a str,
    pub name: &'a str,
}

/// An app that may do what the goal says.
#[derive(Debug, Clone, Serialize, PartialEq)]
#[serde(rename_all = "camelCase")]
pub struct Candidate {
    pub package: String,
    pub name: String,
    pub about: String,
    /// On the phone? `None`: the phone's app list is not known.
    pub installed: Option<bool>,
    /// Why it was picked: the words of the goal it answers to.
    pub matched: Vec<String>,
}

/// The apps that can do what `goal` says, those on the phone first. `installed` is `None` when the phone's app list is
/// not known (then every app of the table that fits is offered, and the answer says it does not know).
///
/// A goal that names an app (「用美团点」) matches it by its name too; an installed app the table does not know is found
/// by its name alone.
pub fn candidates(goal: &str, installed: Option<&[Installed<'_>]>) -> Vec<Candidate> {
    // The app list may be only what the user installed: the phone's own apps are there whatever it says.
    let on = |package: &str| {
        installed
            .map(|v| v.iter().any(|i| i.package == package) || package.starts_with("com.android."))
    };
    let mut out: Vec<(usize, Candidate)> = vec![];
    for e in APPS {
        let mut matched: Vec<String> = e
            .words
            .iter()
            .filter(|w| goal.contains(*w))
            .map(|w| String::from(*w))
            .collect();
        if goal.contains(e.name) && !matched.iter().any(|m| m == e.name) {
            matched.insert(0, String::from(e.name));
        }
        if matched.is_empty() {
            continue;
        }
        // Several words of one app are better evidence than one; naming the app is the best.
        let score = matched.len() + if goal.contains(e.name) { 5 } else { 0 };
        out.push((
            score,
            Candidate {
                package: String::from(e.package),
                name: String::from(e.name),
                about: String::from(e.about),
                installed: on(e.package),
                matched,
            },
        ));
    }
    if let Some(list) = installed {
        for i in list {
            let known = APPS.iter().any(|e| e.package == i.package);
            if !known && i.name.chars().count() >= 2 && goal.contains(i.name) {
                out.push((
                    5,
                    Candidate {
                        package: String::from(i.package),
                        name: String::from(i.name),
                        about: String::new(),
                        installed: Some(true),
                        matched: vec![String::from(i.name)],
                    },
                ));
            }
        }
    }
    // On the phone first (an app that is not there cannot be used), then by evidence; the table's order breaks ties.
    out.sort_by(|a, b| {
        (b.1.installed != Some(false))
            .cmp(&(a.1.installed != Some(false)))
            .then(b.0.cmp(&a.0))
    });
    out.into_iter().map(|(_, c)| c).collect()
}

#[cfg(test)]
mod tests {
    use super::*;

    fn phone() -> Vec<Installed<'static>> {
        vec![
            Installed {
                package: "com.sankuai.meituan",
                name: "美团",
            },
            Installed {
                package: "com.xingin.xhs",
                name: "小红书",
            },
            Installed {
                package: "com.example.diary",
                name: "日记本",
            },
        ]
    }

    #[test]
    fn a_task_that_names_a_thing_finds_the_apps_that_do_it_and_the_installed_one_comes_first() {
        let p = phone();
        let c = candidates("给我点一杯奶茶", Some(&p));
        let names: Vec<&str> = c.iter().map(|c| c.name.as_str()).collect();
        // 饿了么 fits too but is not on this phone: it comes after 美团, marked as not installed.
        assert_eq!(names[0], "美团");
        assert_eq!(c[0].installed, Some(true));
        assert!(
            c.iter()
                .filter(|c| c.name == "饿了么")
                .all(|c| c.installed == Some(false))
        );
        assert!(c.iter().position(|c| c.name == "饿了么") > Some(0));
    }

    #[test]
    fn naming_the_app_outweighs_a_thing_it_could_also_do() {
        let c = candidates("用饿了么点一杯奶茶", None);
        assert_eq!(c[0].name, "饿了么");
        // The phone's list is not known: nothing is said about whether the app is there.
        assert!(c.iter().all(|c| c.installed.is_none()));
    }

    #[test]
    fn an_installed_app_the_table_does_not_know_is_found_by_its_name() {
        let p = phone();
        let c = candidates("在日记本里写一条今天的记录", Some(&p));
        assert_eq!(c.len(), 1);
        assert_eq!(
            (c[0].package.as_str(), c[0].installed),
            ("com.example.diary", Some(true))
        );
    }

    #[test]
    fn a_goal_about_nothing_in_the_table_finds_nothing() {
        assert!(candidates("把今天的心情写成一首诗", None).is_empty());
    }
}
