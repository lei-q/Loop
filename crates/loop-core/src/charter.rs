//! 公约: rules the user sets for Loop that the code holds it to, not only the model.
//!
//! A 公约 is a memory (`scope = user`, `kind = rule`, `source = you`) whose `meta.charter` says, in fields the code can check, what
//! it forbids and where:
//!
//! ```json
//! { "scope": { "kind": "all" | "account" | "app", "value": "<account id>|<package>" },
//!   "denyButtons": ["关注"], "denyWords": ["最低价"] }
//! ```
//!
//! - `denyButtons`: a task on the phone never taps these, whatever its `allow` says: the answer is refused before the gateway's
//!   one-shot permission is looked at (`phone_task/mod.rs`). Only the buttons the gateway knows as submits ([`COMMIT_WORDS`]).
//! - `denyWords`: a reply or a caption that has one is not sent by itself, it goes to the user (the model process checks after it
//!   writes, `reply.ts`; the words come with `reply_context`).
//!
//! What cannot be checked by a machine (tone, 「别太油腻」) is not a 公约: it stays an ordinary rule, which only the model reads.
//! A 公约 can be written by the user in 设置 → 边界, not by the model: a rule that stops tasks must not come from a guess.
//! Every change is a version of the memory, so a 公约 that blocks too much can be switched off (archived) and put back.

use crate::memory::{self, Mem, NewMemory, Scope};
use crate::phone_task::COMMIT_WORDS;
use crate::store::Store;
use anyhow::{Result, bail, ensure};
use serde::{Deserialize, Serialize};
use serde_json::{Value, json};

/// 公约 at most (every one is looked at before every tap and every reply).
pub const MAX: usize = 20;
/// Words one 公约 forbids at most, and how long one may be.
pub const MAX_WORDS: usize = 12;
pub const MAX_WORD_CHARS: usize = 20;

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", tag = "kind", content = "value")]
pub enum Where {
    /// Everywhere.
    All,
    /// One account (its id): its replies and captions, and the tasks that post for it.
    Account(String),
    /// One app (its package): the tasks on the phone that are in it.
    App(String),
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct Charter {
    pub scope: Where,
    #[serde(default)]
    pub deny_buttons: Vec<String>,
    #[serde(default)]
    pub deny_words: Vec<String>,
}

/// A 公约 as the page shows it.
#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct View {
    pub id: String,
    pub text: String,
    pub on: bool,
    pub charter: Charter,
    pub hits: i64,
}

fn parse(m: &Mem) -> Option<Charter> {
    serde_json::from_value(m.meta.get("charter")?.clone()).ok()
}

/// Whether this memory is a 公约. Everything that would change its words or take it away (a chat tool, the memory page, the
/// nightly tidy-up) leaves it alone: its words and what is enforced are one thing, and only 设置 → 边界 changes them.
pub fn is_charter(m: &Mem) -> bool {
    m.kind == "rule" && m.scope == "user" && parse(m).is_some()
}

/// What a 公约 can say: some of the buttons the gateway holds back, and some words. Words are kept as they are written, one
/// to a line, without spaces inside.
pub fn check(c: &Charter) -> Result<Charter> {
    let buttons: Vec<String> = c
        .deny_buttons
        .iter()
        .map(|b| b.trim().to_string())
        .filter(|b| !b.is_empty())
        .collect();
    for b in &buttons {
        ensure!(
            COMMIT_WORDS.contains(&b.as_str()),
            "「{b}」不是手机网关拦着的按钮：能禁的有 {}",
            COMMIT_WORDS.join("、")
        );
    }
    let mut words: Vec<String> = vec![];
    for w in &c.deny_words {
        let w = w.trim();
        if w.is_empty() {
            continue;
        }
        ensure!(
            w.chars().count() <= MAX_WORD_CHARS,
            "「{w}」太长了（最多 {MAX_WORD_CHARS} 个字）：写关键的词就行"
        );
        // One or two characters match half of everything people say.
        ensure!(
            w.chars().count() >= 2,
            "「{w}」太短了：一个字会误拦很多正常的话"
        );
        if !words.iter().any(|x| x == w) {
            words.push(w.to_string());
        }
    }
    ensure!(words.len() <= MAX_WORDS, "一条公约最多禁 {MAX_WORDS} 个词");
    if buttons.is_empty() && words.is_empty() {
        bail!("公约要么禁一个按钮，要么禁一些词。语气、风格这类机器判不了的，写成账号的规矩就好");
    }
    if let Where::Account(v) | Where::App(v) = &c.scope {
        ensure!(!v.trim().is_empty(), "范围里的账号或 App 不能是空的");
    }
    // A task on the phone has no account (it is the phone's, not an account's): a button can be forbidden everywhere or in an app.
    if !buttons.is_empty() && matches!(c.scope, Where::Account(_)) {
        bail!("手机任务不属于某个账号，所以禁按钮只能选「所有」或某个 App；账号范围只能用来禁词");
    }
    let mut dedup: Vec<String> = vec![];
    for b in buttons {
        if !dedup.contains(&b) {
            dedup.push(b);
        }
    }
    Ok(Charter {
        scope: c.scope.clone(),
        deny_buttons: dedup,
        deny_words: words,
    })
}

/// One line that says what a 公约 forbids, for the list and for the refusal that names it. `account`: what an account's id is called.
pub fn describe(c: &Charter, account: &dyn Fn(&str) -> String) -> String {
    let at = match &c.scope {
        Where::All => "所有账号、所有 App".to_string(),
        Where::Account(a) => format!("账号 {}", account(a)),
        Where::App(p) => format!("App {p}"),
    };
    let mut parts = vec![];
    if !c.deny_buttons.is_empty() {
        parts.push(format!("不点「{}」", c.deny_buttons.join("」「")));
    }
    if !c.deny_words.is_empty() {
        parts.push(format!(
            "回复和文案里不出现「{}」",
            c.deny_words.join("」「")
        ));
    }
    format!("{at}：{}", parts.join("；"))
}

/// The handle of an account (`@树语`), else what was given.
fn handle_of(store: &Store, id: &str) -> String {
    crate::view::accounts(store)
        .ok()
        .and_then(|v| v.into_iter().find(|a| a.id == id).map(|a| a.handle))
        .unwrap_or_else(|| id.to_string())
}

/// Write one (the user's own, from the page). Returns its id.
pub fn add(store: &Store, c: &Charter) -> Result<String> {
    let c = check(c)?;
    ensure!(
        list(store)?.len() < MAX,
        "公约已经有 {MAX} 条了：先停用或删掉不用的"
    );
    if let Where::Account(a) = &c.scope {
        ensure!(
            crate::view::accounts(store)?.iter().any(|x| &x.id == a),
            "没有这个账号"
        );
    }
    let text = describe(&c, &|id| handle_of(store, id));
    let meta = json!({ "via": "page", "charter": c });
    let m = NewMemory {
        scope: Scope::User,
        kind: "rule",
        source: "you",
        status: "active",
        text: &text,
        meta,
        ..Default::default()
    };
    let added = memory::add_new(store, &m, "you", "你在「边界」里立的公约")?;
    ensure!(added.existing.is_none(), "已经有一条一样的公约了");
    Ok(added.id)
}

/// Switch one off or on (kept either way, with its versions).
pub fn set_on(store: &Store, id: &str, on: bool) -> Result<()> {
    let m = memory::get(store, id)?.ok_or_else(|| anyhow::anyhow!("没有这条公约"))?;
    ensure!(parse(&m).is_some(), "这不是一条公约");
    memory::set_status(
        store,
        id,
        if on { "active" } else { "archived" },
        "you",
        if on {
            "你重新启用了这条公约"
        } else {
            "你停用了这条公约"
        },
        None,
    )?;
    Ok(())
}

/// Every 公约 (on and off), newest first.
pub fn list(store: &Store) -> Result<Vec<Mem>> {
    Ok(memory::list(store, Scope::User, &["active", "archived"])?
        .into_iter()
        .filter(|m| m.kind == "rule" && parse(m).is_some())
        .collect())
}

pub fn views(store: &Store) -> Result<Vec<View>> {
    Ok(list(store)?
        .into_iter()
        .filter_map(|m| {
            Some(View {
                charter: parse(&m)?,
                on: m.status == "active",
                id: m.id,
                text: m.text,
                hits: m.hits,
            })
        })
        .collect())
}

/// The 公约 in force (on) that apply to this place.
fn in_force(store: &Store, applies: impl Fn(&Where) -> bool) -> Result<Vec<(String, Charter)>> {
    Ok(list(store)?
        .into_iter()
        .filter(|m| m.status == "active")
        .filter_map(|m| parse(&m).map(|c| (m.id, c)))
        .filter(|(_, c)| applies(&c.scope))
        .collect())
}

/// A tap on one of the gateway's submit buttons (`button`: the word it is held back as) in this app: the 公约 that forbids it, if
/// any. A button cannot be forbidden for one account (a task on the phone belongs to none), so only "everywhere" and the app count.
/// Counts the refusal on the 公约.
pub fn refuses_button(
    store: &Store,
    button: &str,
    package: Option<&str>,
) -> Result<Option<(String, String)>> {
    let hit = in_force(store, |w| match w {
        Where::All => true,
        Where::App(p) => Some(p.as_str()) == package,
        Where::Account(_) => false,
    })?
    .into_iter()
    .find(|(_, c)| c.deny_buttons.iter().any(|b| b == button));
    let Some((id, c)) = hit else { return Ok(None) };
    memory::touch(store, std::slice::from_ref(&id))?;
    Ok(Some((id, describe(&c, &|a| a.to_string()))))
}

/// The words forbidden in what is written for this account (everywhere, and for it).
pub fn words_for(store: &Store, account: &str) -> Result<Vec<String>> {
    let mut out: Vec<String> = vec![];
    for (_, c) in in_force(store, |w| {
        matches!(w, Where::All) || matches!(w, Where::Account(a) if a == account)
    })? {
        for w in c.deny_words {
            if !out.contains(&w) {
                out.push(w);
            }
        }
    }
    Ok(out)
}

/// For a hit by the model process's check: count it on every 公约 that has the word.
pub fn count_word_hit(store: &Store, account: &str, word: &str) -> Result<()> {
    let ids: Vec<String> = in_force(store, |w| {
        matches!(w, Where::All) || matches!(w, Where::Account(a) if a == account)
    })?
    .into_iter()
    .filter(|(_, c)| c.deny_words.iter().any(|x| x == word))
    .map(|(id, _)| id)
    .collect();
    memory::touch(store, &ids)
}

/// What the page needs to offer when a 公约 is written: the buttons that can be forbidden.
pub fn choices() -> Value {
    json!({ "buttons": COMMIT_WORDS })
}

#[cfg(test)]
mod tests {
    use super::*;

    fn all(buttons: &[&str], words: &[&str]) -> Charter {
        Charter {
            scope: Where::All,
            deny_buttons: buttons.iter().map(|s| s.to_string()).collect(),
            deny_words: words.iter().map(|s| s.to_string()).collect(),
        }
    }

    fn store_with_accounts() -> Store {
        let s = Store::memory().unwrap();
        s.conn()
            .execute_batch(
                "INSERT INTO persona(id, name, voice, rules) VALUES ('p', '树语', '温柔', '[]');
                 INSERT INTO phone(id, name, region, endpoint, persona_id) VALUES ('B', '生活机', 'cn', 'adb:1.2.3.4:5555', 'p');
                 INSERT INTO account(id, phone_id, persona_id, platform, handle, status) VALUES ('a1', 'B', 'p', 'xhs', '@树语', 'ok');
                 INSERT INTO account(id, phone_id, persona_id, platform, handle, status) VALUES ('a2', 'B', 'p', 'xhs', '@LSY', 'ok');",
            )
            .unwrap();
        s
    }

    #[test]
    fn what_can_be_written_is_checked_before_it_is_kept() {
        let s = Store::memory().unwrap();
        // A button the gateway does not hold back, a word of one character, nothing at all, a long word.
        assert!(
            add(&s, &all(&["飞起来"], &[]))
                .unwrap_err()
                .to_string()
                .contains("不是手机网关拦着的按钮")
        );
        assert!(
            add(&s, &all(&[], &["赞"]))
                .unwrap_err()
                .to_string()
                .contains("太短")
        );
        assert!(
            add(&s, &all(&[], &[]))
                .unwrap_err()
                .to_string()
                .contains("机器判不了")
        );
        assert!(add(&s, &all(&[], &[&"字".repeat(MAX_WORD_CHARS + 1)])).is_err());
        assert!(
            add(
                &s,
                &Charter {
                    scope: Where::App("  ".into()),
                    deny_buttons: vec!["关注".into()],
                    deny_words: vec![]
                }
            )
            .is_err()
        );
        assert!(list(&s).unwrap().is_empty(), "nothing was kept");
        // A good one is the user's own rule, in force at once, and says what it forbids.
        let id = add(&s, &all(&["关注", "关注"], &["最低价", " 全网最 "])).unwrap();
        let m = memory::get(&s, &id).unwrap().unwrap();
        assert_eq!(
            (
                m.scope.as_str(),
                m.kind.as_str(),
                m.source.as_str(),
                m.status.as_str()
            ),
            ("user", "rule", "you", "active")
        );
        assert_eq!(m.meta["charter"]["denyButtons"], json!(["关注"]));
        assert_eq!(m.meta["charter"]["denyWords"], json!(["最低价", "全网最"]));
        assert!(
            m.text.contains("不点「关注」") && m.text.contains("最低价"),
            "{}",
            m.text
        );
        assert!(
            add(&s, &all(&["关注"], &["最低价", "全网最"]))
                .unwrap_err()
                .to_string()
                .contains("一样")
        );
    }

    #[test]
    fn a_button_is_refused_only_where_the_charter_applies_and_the_refusal_names_it() {
        let s = store_with_accounts();
        let douyin = add(
            &s,
            &Charter {
                scope: Where::App("com.ss.android.ugc.aweme".into()),
                deny_buttons: vec!["点赞".into(), "关注".into()],
                deny_words: vec![],
            },
        )
        .unwrap();
        let (id, why) = refuses_button(&s, "点赞", Some("com.ss.android.ugc.aweme"))
            .unwrap()
            .expect("refused in 抖音");
        assert_eq!(id, douyin);
        assert!(
            why.contains("App com.ss.android.ugc.aweme") && why.contains("不点"),
            "{why}"
        );
        assert!(
            refuses_button(&s, "点赞", Some("com.xingin.xhs"))
                .unwrap()
                .is_none(),
            "not in another app"
        );
        assert!(
            refuses_button(&s, "点赞", None).unwrap().is_none(),
            "no app known: not guessed"
        );
        assert!(
            refuses_button(&s, "发布", Some("com.ss.android.ugc.aweme"))
                .unwrap()
                .is_none(),
            "a button it does not name"
        );
        assert_eq!(
            memory::get(&s, &douyin).unwrap().unwrap().hits,
            1,
            "a refusal is counted"
        );
        // Everywhere. A button cannot be forbidden for one account (a task on the phone has none); words can.
        add(&s, &all(&["支付"], &[])).unwrap();
        assert!(refuses_button(&s, "支付", Some("any")).unwrap().is_some());
        let err = add(
            &s,
            &Charter {
                scope: Where::Account("a1".into()),
                deny_buttons: vec!["评论".into()],
                deny_words: vec![],
            },
        )
        .unwrap_err()
        .to_string();
        assert!(err.contains("手机任务不属于某个账号"), "{err}");
        assert!(
            add(
                &s,
                &Charter {
                    scope: Where::Account("a1".into()),
                    deny_buttons: vec![],
                    deny_words: vec!["闺蜜价".into()]
                }
            )
            .is_ok()
        );
        // Switched off: it forbids nothing; back on: it does again. Both stay in the versions.
        set_on(&s, &douyin, false).unwrap();
        assert!(
            refuses_button(&s, "点赞", Some("com.ss.android.ugc.aweme"))
                .unwrap()
                .is_none()
        );
        assert!(
            !views(&s)
                .unwrap()
                .iter()
                .find(|v| v.id == douyin)
                .unwrap()
                .on
        );
        set_on(&s, &douyin, true).unwrap();
        assert!(
            refuses_button(&s, "点赞", Some("com.ss.android.ugc.aweme"))
                .unwrap()
                .is_some()
        );
        assert!(
            memory::history(&s, &douyin)
                .unwrap()
                .iter()
                .filter(|h| h.2 == "status")
                .count()
                >= 2
        );
    }

    #[test]
    fn the_words_for_an_account_are_the_ones_for_everyone_and_for_it() {
        let s = store_with_accounts();
        add(&s, &all(&[], &["最低价"])).unwrap();
        let for_a1 = add(
            &s,
            &Charter {
                scope: Where::Account("a1".into()),
                deny_buttons: vec![],
                deny_words: vec!["闺蜜价".into(), "最低价".into()],
            },
        )
        .unwrap();
        // What the list says is the account's handle, not its id.
        let said = memory::get(&s, &for_a1).unwrap().unwrap().text;
        assert!(
            said.starts_with("账号 @树语：") && !said.contains("a1"),
            "{said}"
        );
        assert!(
            add(
                &s,
                &Charter {
                    scope: Where::Account("nobody".into()),
                    deny_buttons: vec![],
                    deny_words: vec!["别的词".into()]
                }
            )
            .unwrap_err()
            .to_string()
            .contains("没有这个账号")
        );
        add(
            &s,
            &Charter {
                scope: Where::Account("a2".into()),
                deny_buttons: vec![],
                deny_words: vec!["别人的词".into()],
            },
        )
        .unwrap();
        add(
            &s,
            &Charter {
                scope: Where::App("com.x".into()),
                deny_buttons: vec!["关注".into()],
                deny_words: vec![],
            },
        )
        .unwrap();
        let w = words_for(&s, "a1").unwrap();
        assert_eq!(w.len(), 2, "{w:?}");
        assert!(
            w.contains(&"最低价".to_string())
                && w.contains(&"闺蜜价".to_string())
                && !w.contains(&"别人的词".to_string())
        );
        assert_eq!(words_for(&s, "a3").unwrap(), vec!["最低价".to_string()]);
        count_word_hit(&s, "a1", "最低价").unwrap();
        assert_eq!(
            list(&s).unwrap().iter().filter(|m| m.hits == 1).count(),
            2,
            "every one that has the word"
        );
    }

    #[test]
    fn an_ordinary_rule_or_a_memory_without_a_charter_is_not_one() {
        let s = Store::memory().unwrap();
        memory::add_new(
            &s,
            &NewMemory {
                scope: Scope::User,
                kind: "rule",
                source: "you",
                text: "别太油腻",
                ..Default::default()
            },
            "you",
            "",
        )
        .unwrap();
        let id = add(&s, &all(&["关注"], &[])).unwrap();
        assert_eq!(list(&s).unwrap().len(), 1);
        assert!(set_on(&s, "nope", false).is_err());
        let plain = memory::list(&s, Scope::User, &["active"])
            .unwrap()
            .into_iter()
            .find(|m| m.text == "别太油腻")
            .unwrap()
            .id;
        assert!(
            set_on(&s, &plain, false)
                .unwrap_err()
                .to_string()
                .contains("不是一条公约")
        );
        assert_eq!(views(&s).unwrap().len(), 1);
        assert_eq!(views(&s).unwrap()[0].id, id);
    }
}
