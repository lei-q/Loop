//! 取用记忆的检索评测：一组固定的记忆和问法，算 recall@k 和 MRR。
//!
//! 每次改检索都跑它（`cargo test -p loop-core retrieval -- --nocapture` 会打印分数）。问法分三类：
//! - `lex`：问法和记忆原文有共同的字词，纯字面匹配应当找得到；
//! - `syn`：同义说法，原文里没有，要靠记忆带的 `aliases`（写入时生成的同义问法）；
//! - `none`：库里没有的事，应当什么都不返回。

use crate::Store;
use crate::memory::{self, NewMemory, Scope};
use serde_json::json;
use std::collections::{BTreeMap, HashMap};

struct Seed {
    key: &'static str,
    scope: Scope,
    subject: Option<&'static str>,
    kind: &'static str,
    source: &'static str,
    text: &'static str,
    aliases: &'static [&'static str],
}

const fn user(key: &'static str, text: &'static str, aliases: &'static [&'static str]) -> Seed {
    Seed {
        key,
        scope: Scope::User,
        subject: None,
        kind: "preference",
        source: "you",
        text,
        aliases,
    }
}
const fn lesson(key: &'static str, text: &'static str, aliases: &'static [&'static str]) -> Seed {
    Seed {
        key,
        scope: Scope::Loop,
        subject: None,
        kind: "lesson",
        source: "loop",
        text,
        aliases,
    }
}
const fn note(
    key: &'static str,
    app: &'static str,
    text: &'static str,
    aliases: &'static [&'static str],
) -> Seed {
    Seed {
        key,
        scope: Scope::App,
        subject: Some(app),
        kind: "lesson",
        source: "loop",
        text,
        aliases,
    }
}

fn seed(s: &Store, items: &[Seed]) -> HashMap<&'static str, String> {
    let mut ids = HashMap::new();
    for it in items {
        let meta = json!({ "ok": 0, "fail": 0, "aliases": it.aliases });
        let m = NewMemory {
            scope: it.scope,
            subject: it.subject,
            kind: it.kind,
            source: it.source,
            text: it.text,
            meta,
            ..Default::default()
        };
        ids.insert(it.key, memory::add_new(s, &m, "loop", "").unwrap().id);
    }
    ids
}

/// (category, how it was asked, the memories that answer it).
type Case = (&'static str, &'static str, &'static [&'static str]);

#[derive(Default, Debug, Clone, Copy)]
struct Metrics {
    n: usize,
    hit: usize,
    rr: f64,
}

impl Metrics {
    fn add(&mut self, rank: Option<usize>) {
        self.n += 1;
        if let Some(r) = rank {
            self.hit += 1;
            self.rr += 1.0 / r as f64;
        }
    }
    fn recall(&self) -> f64 {
        self.hit as f64 / self.n.max(1) as f64
    }
    fn mrr(&self) -> f64 {
        self.rr / self.n.max(1) as f64
    }
}

/// 1-based place of the first wanted id among what was found, when it is within `k`.
fn rank_of(found: &[String], want: &[String], k: usize) -> Option<usize> {
    found
        .iter()
        .take(k)
        .position(|f| want.contains(f))
        .map(|p| p + 1)
}

fn report(
    name: &str,
    k: usize,
    rows: &[(&'static str, Option<usize>)],
) -> BTreeMap<&'static str, Metrics> {
    let mut by: BTreeMap<&'static str, Metrics> = BTreeMap::new();
    for (cat, rank) in rows {
        by.entry(cat).or_default().add(*rank);
    }
    for (cat, m) in &by {
        eprintln!(
            "[{name}] {cat:<5} n={:<3} recall@{k}={:.2} MRR={:.2}",
            m.n,
            m.recall(),
            m.mrr()
        );
    }
    by
}

// ---- search_memory: every scope at once ----

const MT: &str = "com.sankuai.meituan";
const XHS: &str = "com.xingin.xhs";
const SET: &str = "com.android.settings";

fn search_memories() -> Vec<Seed> {
    vec![
        user(
            "milktea",
            "常点喜茶，少冰半糖，不加珍珠",
            &["点奶茶", "买饮品", "叫外卖喝的"],
        ),
        user(
            "notspicy",
            "不吃辣，点外卖备注微辣都不要",
            &["外卖口味", "吃饭忌口"],
        ),
        user(
            "address",
            "收货地址默认公司：杭州西湖区文三路 90 号",
            &["快递送到哪", "收货地点"],
        ),
        user("short", "回答尽量简短，别写长篇", &["回复风格", "说话长度"]),
        user("noemoji", "文案里不要 emoji", &["发帖不加表情", "表情符号"]),
        user(
            "morning",
            "习惯早上八点看数据日报",
            &["看数据的时间", "日报时间"],
        ),
        user(
            "xhs_title",
            "发小红书笔记时标题不要超过十五个字",
            &["发帖标题长度", "笔记标题"],
        ),
        user(
            "phone_dy",
            "抖音装在铭铭那部手机上，抖音的事默认用它",
            &["默认用哪部手机", "抖音在哪个手机"],
        ),
        user("notgreen", "不喜欢绿色的界面", &[]),
        user(
            "wechat",
            "微信转账一律先问我，不要自己点确认",
            &["付款确认", "转钱"],
        ),
        user("dinner", "晚饭一般在八点以后吃", &[]),
        user("cafe", "周末喜欢去咖啡店看书", &[]),
        user("kid", "孩子今年上小学三年级", &[]),
        lesson(
            "yun",
            "铭铭这部云机重启后要等 30 秒才连得上",
            &["手机重启后连不上", "云手机连接"],
        ),
        lesson(
            "popup",
            "抖音第一次打开会弹定位权限，点不允许",
            &["定位弹窗", "抖音开屏弹窗"],
        ),
        lesson("like", "小红书评论区点赞按钮在每条评论右侧", &[]),
        note(
            "mt1",
            MT,
            "点单：首页搜索框输店名，进店后底部购物车结算",
            &["点外卖", "下单", "买奶茶"],
        ),
        note(
            "mt2",
            MT,
            "优惠券在结算页「红包」里选，默认不会自动用",
            &["用优惠", "红包抵扣"],
        ),
        note("mt3", MT, "配送地址在首页左上角切换", &[]),
        note(
            "xhs1",
            XHS,
            "发布：首页底部加号 → 选图 → 下一步写标题正文",
            &["发笔记", "发帖"],
        ),
        note("xhs2", XHS, "搜索结果默认综合，点「筛选」可按最新排序", &[]),
        note("xhs3", XHS, "私信入口在消息页右上角", &[]),
        note(
            "set1",
            SET,
            "清理缓存：设置页下滑到底点清理缓存行",
            &["释放空间", "清缓存"],
        ),
        note(
            "set2",
            SET,
            "字体大小：Display → Display size and text",
            &["字号", "文字变大"],
        ),
        note("set3", SET, "飞行模式在下拉通知栏的第一页", &[]),
    ]
}

const SEARCH_CASES: &[Case] = &[
    ("lex", "喜茶", &["milktea"]),
    ("lex", "杭州西湖区", &["address"]),
    ("lex", "收货地址", &["address"]),
    ("lex", "早上八点", &["morning"]),
    ("lex", "标题不要超过", &["xhs_title"]),
    ("lex", "小红书 标题", &["xhs_title"]),
    ("lex", "不要 emoji", &["noemoji"]),
    ("lex", "emoji", &["noemoji"]),
    ("lex", "绿色", &["notgreen"]),
    ("lex", "不喜欢绿色界面", &["notgreen"]),
    ("lex", "云机重启", &["yun"]),
    ("lex", "手机重启后怎么办", &["yun"]),
    ("lex", "定位权限", &["popup"]),
    ("lex", "抖音弹窗", &["popup"]),
    ("lex", "优惠券", &["mt2"]),
    ("lex", "购物车结算", &["mt1"]),
    ("lex", "配送地址", &["mt3"]),
    ("lex", "发布 加号", &["xhs1"]),
    ("lex", "按最新排序", &["xhs2"]),
    ("lex", "私信入口", &["xhs3"]),
    ("lex", "清理缓存", &["set1"]),
    ("lex", "字体大小", &["set2"]),
    ("lex", "飞行模式", &["set3"]),
    ("lex", "微信转账", &["wechat"]),
    ("lex", "转账确认", &["wechat"]),
    ("lex", "抖音 手机", &["phone_dy"]),
    ("syn", "奶茶偏好", &["milktea"]),
    ("syn", "点饮品", &["milktea"]),
    ("syn", "吃饭忌口", &["notspicy"]),
    ("syn", "快递送到哪", &["address"]),
    ("syn", "字号调大", &["set2"]),
    ("syn", "释放空间", &["set1"]),
    ("syn", "发帖", &["xhs1"]),
    ("syn", "付款要先确认", &["wechat"]),
    ("syn", "日报什么时候看", &["morning"]),
    ("syn", "云手机连不上", &["yun"]),
    ("none", "保险理赔", &[]),
    ("none", "健身房办卡", &[]),
    ("none", "养猫注意事项", &[]),
];

fn eval_search() -> BTreeMap<&'static str, Metrics> {
    let s = Store::memory().unwrap();
    let ids = seed(&s, &search_memories());
    let mut rows = vec![];
    for (cat, q, want) in SEARCH_CASES {
        let found: Vec<String> = memory::search(&s, q, None, 5)
            .unwrap()
            .into_iter()
            .map(|m| m.id)
            .collect();
        let want: Vec<String> = want.iter().map(|k| ids[k].clone()).collect();
        let rank = if want.is_empty() {
            found.is_empty().then_some(1)
        } else {
            rank_of(&found, &want, 5)
        };
        if rank.is_none() {
            eprintln!("  miss [{cat}] {q:?}");
        }
        rows.push((*cat, rank));
    }
    report("search", 5, &rows)
}

// ---- reply_context: what the reply writer is told about the account ----

const REPLY_MEMORIES: &[(&str, &str, &str, &[&str])] = &[
    (
        "price",
        "pattern",
        "问价格的评论，引导私信，不在评论区报价",
        &["问多少钱", "报价", "多少钱"],
    ),
    (
        "oily",
        "lesson",
        "有人说太油了，要回应并给出少油做法，别辩解",
        &["嫌油腻", "太腻"],
    ),
    (
        "fans",
        "audience",
        "粉丝多是 25-35 岁的上班族女生，爱看平价好物",
        &["粉丝是谁", "受众"],
    ),
    (
        "praise",
        "lesson",
        "夸奖类评论回复要带一个追问，拉高互动",
        &["夸奖评论", "好评", "说好看"],
    ),
    (
        "weekend",
        "pattern",
        "周末发的笔记互动量比工作日高一倍",
        &["什么时候发", "发布时间"],
    ),
    (
        "medical",
        "lesson",
        "涉及医美、减肥药的评论一律不回",
        &["敏感话题", "不能回的"],
    ),
    (
        "where",
        "audience",
        "评论里常有同城的人问店在哪",
        &["问地址", "店的位置"],
    ),
    ("f1", "lesson", "封面用暖色调点击更高", &[]),
    ("f2", "lesson", "标题带数字更容易被点开", &[]),
    ("f3", "pattern", "晚上八点发布最合适", &[]),
    ("f4", "lesson", "别在评论里放外链", &[]),
    ("f5", "lesson", "回复控制在两句以内", &[]),
    ("f6", "lesson", "发图不超过九张", &[]),
    ("f7", "lesson", "话题标签放最后", &[]),
];

const REPLY_CASES: &[Case] = &[
    ("lex", "太油了吧", &["oily"]),
    ("lex", "请问这家店在哪里", &["where"]),
    ("lex", "有没有推荐的减肥药", &["medical"]),
    ("lex", "你们是做医美的吗", &["medical"]),
    ("lex", "周末去哪儿玩", &["weekend"]),
    ("lex", "价格能便宜点吗", &["price"]),
    ("syn", "这个多少钱呀", &["price"]),
    ("syn", "好看！太棒了", &["praise"]),
    ("syn", "吃着好腻", &["oily"]),
];

fn reply_store() -> (Store, HashMap<&'static str, String>) {
    let s = Store::memory().unwrap();
    s.conn()
        .execute_batch(
            "INSERT INTO persona(id, name, voice, rules) VALUES ('p', '树语', '温柔', '[]');
             INSERT INTO phone(id, name, region, endpoint, persona_id) VALUES ('B', '生活机', 'cn', 'adb:1.2.3.4:5555', 'p');
             INSERT INTO account(id, phone_id, persona_id, platform, handle, status) VALUES ('a1', 'B', 'p', 'xhs', '@树语', 'ok');",
        )
        .unwrap();
    let mut ids = HashMap::new();
    let base = crate::runlog::now_ms() - 1_000_000;
    for (i, (key, kind, text, aliases)) in REPLY_MEMORIES.iter().enumerate() {
        let m = NewMemory {
            scope: Scope::Account,
            account_id: Some("a1"),
            kind,
            source: "loop",
            text,
            meta: json!({ "aliases": aliases }),
            ..Default::default()
        };
        let id = memory::add_new(&s, &m, "loop", "").unwrap().id;
        // The answers are the oldest: what is simply the latest does not carry them.
        s.conn()
            .execute(
                "UPDATE memory SET created_at=?2, updated_at=?2 WHERE id=?1",
                rusqlite::params![id, base + i as i64 * 1000],
            )
            .unwrap();
        ids.insert(*key, id);
    }
    (s, ids)
}

fn eval_reply() -> BTreeMap<&'static str, Metrics> {
    let (s, ids) = reply_store();
    let by_text: HashMap<&str, &str> = REPLY_MEMORIES.iter().map(|(k, _, t, _)| (*t, *k)).collect();
    let mut rows = vec![];
    for (cat, q, want) in REPLY_CASES {
        let ctx = memory::reply_context(&s, "a1", q).unwrap();
        let found: Vec<String> = ctx
            .memories
            .iter()
            .map(|t| ids[by_text[t.as_str()]].clone())
            .collect();
        let want: Vec<String> = want.iter().map(|k| ids[k].clone()).collect();
        let rank = rank_of(&found, &want, 8);
        if rank.is_none() {
            eprintln!("  miss [{cat}] {q:?}");
        }
        rows.push((*cat, rank));
    }
    report("reply", 8, &rows)
}

// ---- an app's notes handed to an errand ----

fn app_notes() -> Vec<Seed> {
    vec![
        note(
            "t1",
            MT,
            "点单：首页搜索框输店名，进店后底部购物车结算",
            &["点外卖", "下单", "买奶茶", "叫外卖"],
        ),
        note(
            "t2",
            MT,
            "优惠券在结算页「红包」里选，默认不会自动用",
            &["用优惠", "红包抵扣"],
        ),
        note(
            "t3",
            MT,
            "配送地址在首页左上角切换",
            &["换送货地点", "改收货地址"],
        ),
        note(
            "t4",
            MT,
            "订单状态在底部「订单」页，点进去看骑手位置",
            &["查外卖到哪了", "催单"],
        ),
        note(
            "t5",
            MT,
            "退款：订单详情页右下角「申请售后」",
            &["退钱", "取消订单"],
        ),
        note("t6", MT, "会员红包每天首页弹一次，点「立即领取」", &[]),
        note(
            "t7",
            MT,
            "搜索店名后默认按综合排序，点「销量」按钮改排序",
            &[],
        ),
        note(
            "t8",
            MT,
            "规格弹窗里甜度冰量在最下面，要下滑",
            &["选糖度", "少冰半糖"],
        ),
        note("t9", MT, "开屏广告右上角「跳过」只有 3 秒", &[]),
        note(
            "t10",
            MT,
            "评价入口在订单完成后的订单详情里",
            &["写评价", "晒单"],
        ),
        note("t11", MT, "外卖和到店是两个入口，顶部切换", &["到店团购"]),
        note("t12", MT, "收藏的店在「我的」页的「收藏」里", &["常点的店"]),
        note(
            "t13",
            MT,
            "支付时默认勾选先用后付，不想用要手动取消",
            &["付款方式", "取消先用后付"],
        ),
        note("t14", MT, "地图选点要允许定位权限", &["定位弹窗"]),
        note(
            "t15",
            MT,
            "客服入口在订单详情页最底下「联系客服」",
            &["人工客服", "投诉"],
        ),
        note(
            "t16",
            MT,
            "发票在订单详情页「开发票」，只能开电子的",
            &["开票"],
        ),
    ]
}

const NOTE_CASES: &[Case] = &[
    ("lex", "用优惠券结算", &["t2"]),
    ("lex", "把送餐地址改成公司", &["t3"]),
    ("lex", "看看外卖骑手到哪了", &["t4"]),
    ("lex", "这单不想要了，退款", &["t5"]),
    ("lex", "把甜度选成半糖", &["t8"]),
    ("lex", "评价一下这单", &["t10"]),
    ("lex", "开张电子发票", &["t16"]),
    ("lex", "联系人工客服", &["t15"]),
    ("lex", "去我收藏的那家店", &["t12"]),
    ("lex", "支付时别用先用后付", &["t13"]),
    ("syn", "帮我点一杯奶茶", &["t1"]),
    ("syn", "团购券核销", &["t11"]),
    ("syn", "投诉骑手", &["t15"]),
    ("syn", "把这单钱退了", &["t5"]),
];

/// About eight of these notes fit.
const NOTES_BUDGET: usize = 280;

fn eval_notes() -> BTreeMap<&'static str, Metrics> {
    let s = Store::memory().unwrap();
    let ids = seed(&s, &app_notes());
    let all = crate::appnotes::for_app(&s, MT).unwrap();
    let mut rows = vec![];
    for (cat, goal, want) in NOTE_CASES {
        let found: Vec<String> =
            crate::appnotes::pick(all.clone(), goal, NOTES_BUDGET, crate::runlog::now_ms())
                .into_iter()
                .map(|m| m.id)
                .collect();
        let want: Vec<String> = want.iter().map(|k| ids[k].clone()).collect();
        let rank = rank_of(&found, &want, 16);
        if rank.is_none() {
            eprintln!("  miss [{cat}] {goal:?}");
        }
        rows.push((*cat, rank));
    }
    report("notes", 16, &rows)
}

// ---- the preferences a task is handed ----

const PREF_FILL: &[&str] = &[
    "养了一只叫豆豆的柴犬",
    "喜欢听周杰伦的歌",
    "每周三晚上打羽毛球",
    "不喜欢被打电话，有事发消息",
    "常用的邮箱是工作邮箱",
    "旅行爱订民宿不爱订酒店",
    "睡觉前会关掉所有通知",
    "喜欢深色模式的界面",
];

const PREF_CASES: &[Case] = &[
    (
        "lex",
        "在小红书发一条笔记，标题写周末去哪儿",
        &["xhs_title"],
    ),
    ("lex", "微信里给朋友转账", &["wechat"]),
    ("lex", "写一篇文案", &["noemoji"]),
    ("lex", "抖音发个视频", &["phone_dy"]),
    ("lex", "看下今天的数据", &["morning"]),
    ("lex", "晚上点外卖", &["notspicy"]),
    ("syn", "点杯奶茶", &["milktea"]),
    ("syn", "寄个快递给客户", &["address"]),
];

/// About ten of these preferences fit.
const PREFS_BUDGET: usize = 180;

fn eval_prefs() -> BTreeMap<&'static str, Metrics> {
    // Newest first, as `user_prefs` hands them over: the unrelated ones were written last.
    let users: Vec<Seed> = search_memories()
        .into_iter()
        .filter(|m| {
            m.scope == Scope::User
                && !["dinner", "cafe", "kid", "short", "notgreen"].contains(&m.key)
        })
        .collect();
    let mut specs: Vec<(&str, &[&str], Option<&str>)> =
        PREF_FILL.iter().map(|f| (*f, &[][..], None)).collect();
    specs.extend(users.iter().map(|u| (u.text, u.aliases, Some(u.key))));
    let s = Store::memory().unwrap();
    let base = crate::runlog::now_ms() - 1_000_000;
    for (i, (text, aliases, _)) in specs.iter().enumerate().rev() {
        let m = NewMemory {
            scope: Scope::User,
            kind: "preference",
            source: "you",
            text,
            meta: json!({ "aliases": aliases }),
            ..Default::default()
        };
        let id = memory::add_new(&s, &m, "you", "").unwrap().id;
        s.conn()
            .execute(
                "UPDATE memory SET updated_at=?2 WHERE id=?1",
                rusqlite::params![id, base - i as i64 * 1000],
            )
            .unwrap();
    }
    let prefs = memory::list(&s, Scope::User, &["active"]).unwrap();
    let key_of: HashMap<&str, Option<&str>> = specs.iter().map(|(t, _, k)| (*t, *k)).collect();
    let mut rows = vec![];
    for (cat, goal, want) in PREF_CASES {
        let (got, _) =
            crate::phone_task::prefs_within(goal, &prefs, PREFS_BUDGET, crate::runlog::now_ms());
        // What is handed over keeps its own order, so only whether it is there counts.
        let found: Vec<String> = got
            .iter()
            .filter_map(|t| key_of[t.as_str()])
            .map(String::from)
            .collect();
        let want: Vec<String> = want.iter().map(|k| String::from(*k)).collect();
        let rank = rank_of(&found, &want, 100);
        if rank.is_none() {
            eprintln!("  miss [{cat}] {goal:?}");
        }
        rows.push((*cat, rank));
    }
    report("prefs", 100, &rows)
}

/// The floors are what the retrieval reaches now (before it, by plain 3-character full-text search and character-pair
/// overlap: search lex 0.77 / syn 0, reply lex 0.50 / syn 0, notes lex 0.60 / syn 0.25, prefs lex 1.00 / syn 0.50).
/// A change that lowers one is a regression, whatever else it gains.
#[test]
fn retrieval_scores() {
    let floor = |by: &BTreeMap<&'static str, Metrics>, cat: &str, recall: f64, mrr: f64| {
        let m = by[cat];
        assert!(
            m.recall() >= recall && m.mrr() >= mrr,
            "{cat}: recall {:.2} (floor {recall}), MRR {:.2} (floor {mrr})",
            m.recall(),
            m.mrr()
        );
    };
    let search = eval_search();
    floor(&search, "lex", 1.0, 0.95);
    floor(&search, "syn", 0.9, 0.9);
    floor(&search, "none", 1.0, 1.0);
    let reply = eval_reply();
    floor(&reply, "lex", 1.0, 1.0);
    floor(&reply, "syn", 0.6, 0.6);
    let notes = eval_notes();
    floor(&notes, "lex", 1.0, 1.0);
    floor(&notes, "syn", 0.7, 0.7);
    let prefs = eval_prefs();
    floor(&prefs, "lex", 1.0, 0.0);
    floor(&prefs, "syn", 1.0, 0.0);
}

#[test]
fn a_two_character_word_is_found_in_a_longer_sentence_and_a_rare_pair_outweighs_a_common_one() {
    use super::{has_terms, relevance};
    let docs: Vec<String> = ["喝奶茶要少冰", "打开设置页面", "打开微信页面"]
        .iter()
        .map(|t| String::from(*t))
        .collect();
    let rel = relevance("奶茶偏好", &docs);
    assert!(rel[0] == 1.0 && rel[1] == 0.0 && rel[2] == 0.0, "{rel:?}");
    // 「打开」「页面」 are in two of the three, 「设置」 in one: the one about 设置 comes first.
    let rel = relevance("打开设置", &docs);
    assert!(
        rel[1] == 1.0 && rel[2] > 0.0 && rel[2] < rel[1] && rel[0] == 0.0,
        "{rel:?}"
    );
    // Nothing to match by: no relevance at all, and the caller is told.
    assert!(!has_terms("丙") && !has_terms("a b") && !has_terms("，。") && has_terms("ab"));
    assert_eq!(relevance("丙", &docs), vec![0.0; 3]);
}

#[test]
fn characters_on_either_side_of_a_space_or_punctuation_are_not_a_pair() {
    let docs = vec![String::from("理缓")];
    assert_eq!(super::relevance("清理 缓存", &docs), vec![0.0]);
    assert_eq!(super::relevance("清理，缓存", &docs), vec![0.0]);
    assert_eq!(
        super::relevance("清理缓存", &docs),
        vec![1.0],
        "written together, 理缓 is a pair"
    );
}

#[test]
fn the_user_s_own_words_and_the_recent_come_first_among_equals_but_never_lift_what_does_not_fit() {
    let s = Store::memory().unwrap();
    let add = |scope: Scope, source: &str, text: &str| {
        let m = NewMemory {
            scope,
            kind: "preference",
            source,
            text,
            ..Default::default()
        };
        memory::add_new(&s, &m, "loop", "").unwrap().id
    };
    let loop_said = add(Scope::Loop, "loop", "字号调大一点");
    let you_said = add(Scope::User, "you", "字号调大一点");
    let unrelated = add(Scope::User, "you", "晚饭八点以后吃");
    let all = memory::list(&s, Scope::User, &[])
        .unwrap()
        .into_iter()
        .chain(memory::list(&s, Scope::Loop, &[]).unwrap())
        .collect::<Vec<_>>();
    let ranked: Vec<&str> = super::rank("字号调大", &all, crate::runlog::now_ms())
        .into_iter()
        .map(|(i, _)| all[i].id.as_str())
        .collect();
    assert_eq!(
        ranked,
        [you_said.as_str(), loop_said.as_str(), unrelated.as_str()]
    );
}

#[test]
fn goals_are_alike_by_their_shared_character_pairs() {
    use super::similarity;
    let goal = "在小红书搜周末去哪儿";
    assert_eq!(similarity(goal, goal), 1.0);
    assert!(
        similarity(goal, "帮我在小红书搜一下周末去哪玩") > 0.5,
        "the same thing, asked differently"
    );
    assert!(
        similarity(goal, "在美团点一杯喜茶的奶茶") < 0.2
            && similarity(goal, "把手机字体调大一点") == 0.0
    );
    assert_eq!(similarity("丙", goal), 0.0, "nothing to compare by");
}
