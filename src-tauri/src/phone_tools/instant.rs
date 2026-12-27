//! Exact, self-contained user instructions. Registration still goes through the
//! normal phone task, thread card and device reservation paths.
use super::{PhoneHost, stop, task};
use loop_core::{devinfo, phone_task};
use regex::Regex;
use serde_json::{Value, json};
use std::{collections::BTreeSet, sync::LazyLock};

static GESTURE: LazyLock<Regex> = LazyLock::new(|| {
    Regex::new(r"^(?:请)?(?:帮我)?(?:在)?(?:手机上?|当前页面|当前屏幕)?(?:往|向)?([上下左右])滑动?\s*(?:一|1)(?:次|下)$").unwrap()
});
static OPEN: LazyLock<Regex> = LazyLock::new(|| {
    Regex::new(r"^(?:请)?(?:帮我)?(?:在手机上)?(?:只)?(?:打开|启动)\s*(?:手机的)?([^，,。！？?!\n；;]{1,48})$").unwrap()
});

static SEARCH: LazyLock<Regex> = LazyLock::new(|| {
    Regex::new(r#"^(?:请)?(?:帮我)?(?:打开|在|去)?(抖音|小红书)[，, ]*(?:搜索|搜一下|搜|查找)\s*(?:「([^」]+)」|“([^”]+)”|"([^"]+)"|([\p{L}\p{N}]{1,30}))(?:[，,]\s*(?:最后)?(?:让手机)?停在搜索结果页(?:[，,]不要点开任何(?:视频|笔记))?)?$"#).unwrap()
});

static MORE_ACTIONS: LazyLock<Regex> = LazyLock::new(|| {
    Regex::new(r"再|然后|接着|并|不要|别|打开|点|关注|收藏|读|发给|发送|转发|评论|前[一二三四五六七八九十\d]|整理|总结|搜|停在|进去|看|切换|返回|吗|呢|能否|如何|怎么|一下$").unwrap()
});

pub(crate) fn registered(store: &loop_core::Store, task: &phone_task::PhoneTask) -> bool {
    task.origin == "chat"
        && task.mode == "do"
        && !task.message_id.is_empty()
        && loop_core::chat::message_action(store, &task.message_id).is_ok_and(|(tid, card)| {
            tid == task.thread_id
                && card["instant"] == true
                && card["errandId"] == task.id
                && card["phoneId"] == task.phone_id
                && card["goal"] == task.goal
        })
}

fn command(req: &Value) -> Option<(&Value, &str)> {
    if req["goalMode"] == true
        || !req["wake"].is_null()
        || !req["sma"].is_null()
        || req["plan"].as_str().is_some_and(|s| !s.trim().is_empty())
        || ["hooks", "attachments", "aiSkills"]
            .iter()
            .any(|k| req[*k].as_array().is_some_and(|a| !a.is_empty()))
    {
        return None;
    }
    let last = req["messages"].as_array()?.last()?;
    if last["role"] != "user" {
        return None;
    }
    let mut text = last["text"]
        .as_str()?
        .trim()
        .trim_end_matches(['。', '！', '!'])
        .trim();
    if text.contains(['\n', '\r']) || text.contains("【关联资料") {
        return None;
    }
    let phones = req["phones"].as_array()?;
    let phone = match req["mentions"]
        .as_array()
        .map(Vec::as_slice)
        .unwrap_or_default()
    {
        [] if phones.len() == 1 => &phones[0],
        [mention] if mention["kind"] == "phone" => {
            let p = phones.iter().find(|p| p["id"] == mention["id"])?;
            if let Some(rest) = text.strip_prefix('@') {
                text = rest
                    .strip_prefix(p["name"].as_str()?)?
                    .strip_prefix(char::is_whitespace)?
                    .trim_start();
            }
            p
        }
        _ => return None,
    };
    Some((phone, text))
}

fn app(phone: &Value, name: &str) -> Option<String> {
    let installed = phone["apps"]
        .as_array()
        .into_iter()
        .flatten()
        .filter_map(|a| Some((a["package"].as_str()?, a["name"].as_str()?)));
    let mut matches = installed
        .chain(
            devinfo::KNOWN_APPS
                .iter()
                .map(|&(pkg, label, _)| (pkg, label)),
        )
        .chain(devinfo::APP_NAMES.iter().copied())
        .filter(|(pkg, label)| label.eq_ignore_ascii_case(name) || *pkg == name)
        .map(|(pkg, _)| pkg)
        .collect::<BTreeSet<_>>();
    if matches.len() != 1 {
        return None;
    }
    Some(matches.pop_first()?.to_owned())
}

fn plan(req: &Value) -> Option<Value> {
    let (phone, text) = command(req)?;
    let id = phone["id"].as_str()?;
    if let Some(parts) = SEARCH.captures(text) {
        let keyword = parts.iter().skip(2).flatten().next()?.as_str();
        let lower = keyword.to_ascii_lowercase();
        if keyword.trim().is_empty()
            || keyword.trim() != keyword
            || keyword.chars().count() > 100
            || keyword.chars().any(char::is_control)
            || keyword.contains("://")
            || lower.contains("xhslink.com")
            || lower.contains("xiaohongshu.com")
            || (parts.get(5).is_some() && MORE_ACTIONS.is_match(keyword))
        {
            return None;
        }
        let package = app(phone, &parts[1])?;
        return Some(json!({"goal":text, "app":package, "phone":id}));
    }
    if let Some(captures) = OPEN.captures(text) {
        let name = captures[1].trim();
        let package = app(phone, name)?;
        return Some(json!({"goal":format!("只打开{name}"), "app":package, "phone":id}));
    }
    let goal = match text {
        "返回上一页" | "手机返回上一页" => "返回上一页".to_owned(),
        "回到手机桌面" | "返回手机桌面" => "回到手机桌面".to_owned(),
        _ => format!("向{}滑一次", &GESTURE.captures(text)?[1]),
    };
    Some(json!({"goal":goal, "phone":id}))
}

pub(crate) fn answer(host: &PhoneHost, tid: &str, req: &Value) -> anyhow::Result<Option<Value>> {
    if command(req).is_none() || loop_core::chat::memory_account(&host.store, tid)?.is_some() {
        return Ok(None);
    }
    if let Some((phone, "停止操作" | "停止手机操作" | "停止手机任务")) = command(req)
    {
        let tasks = phone_task::in_thread(&host.store, tid)?;
        let mut active = tasks
            .iter()
            .filter(|t| !t.is_over() && t.phone_id == phone["id"] && t.mode == "do");
        let Some(current) = active.next() else {
            return Ok(None);
        };
        if active.next().is_some() {
            return Ok(None);
        }
        let receipt = stop(host, &json!({"id":current.id,"_thread":tid}))?;
        return Ok(Some(json!({"text":receipt["note"]})));
    }
    let Some(mut args) = plan(req) else {
        return Ok(None);
    };
    args["_thread"] = json!(tid);
    let receipt = match task(host, &args) {
        Ok(receipt) => receipt,
        Err(error) => return Ok(Some(json!({"text":error.to_string()}))),
    };
    Ok(Some(json!({
        "text":format!("已为「{}」登记任务。", receipt["phone"].as_str().unwrap_or("手机")),
        "instantTask":receipt["errandId"],
        "toolLog":[{"name":"phone_task", "args":args, "result":receipt.to_string(), "isError":false}]
    })))
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn whole_instructions_require_one_device_and_one_app() {
        let input = |text: &str| json!({"phones":[{"id":"p","name":"书桌"}],"messages":[{"role":"user","text":text}]});
        assert_eq!(
            plan(&input("打开小红书。")).unwrap()["app"],
            "com.xingin.xhs"
        );
        assert_eq!(
            plan(&input("请在手机上向上滑一次")).unwrap()["goal"],
            "向上滑一次"
        );
        assert_eq!(
            plan(&input("在抖音搜猫咪")).unwrap()["app"],
            "com.ss.android.ugc.aweme"
        );
        assert!(
            plan(&input(
                "打开小红书，搜「咖啡」，停在搜索结果页，不要点开任何笔记"
            ))
            .is_some()
        );
        assert!(plan(&input("在抖音搜猫咪再打开第一条")).is_none());
        assert!(plan(&input("在抖音搜猫咪，整理前五个视频")).is_none());
        assert!(plan(&input("小红书搜「XHSLINK.COM/a」")).is_none());
        for text in [
            "不要上滑一次",
            "向下滑两次",
            "上滑一次读出标题",
            "只打开微信朋友圈",
            "打开小红书再搜索",
            "打开小红书？",
        ] {
            assert!(plan(&input(text)).is_none(), "{text}");
        }
        let mut req = input("只打开小红书");
        req["phones"][0]["apps"] = json!([{"name":"小红书","package":"other.app"}]);
        assert!(plan(&req).is_none());
        let mut req = input("向下滑一下");
        req["phones"]
            .as_array_mut()
            .unwrap()
            .push(json!({"id":"q","name":"另一台"}));
        assert!(plan(&req).is_none());
        req["mentions"] = json!([{"id":"p","kind":"phone"}]);
        assert_eq!(plan(&req).unwrap()["phone"], "p");
        req["hooks"] = json!([{}]);
        assert!(plan(&req).is_none());
    }
}
