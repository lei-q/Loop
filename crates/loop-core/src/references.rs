//! Rank only passages authorized for this account.
use crate::{Store, retrieval};
use anyhow::Result;
pub use loop_assets::references::{Reference, list, original, remove, save};

pub fn excerpts(store: &Store, account: &str, query: &str) -> Result<Vec<String>> {
    let parts = loop_assets::references::passages(store, account)?;
    if parts.is_empty() {
        return Ok(parts);
    }
    let query: String = query.chars().take(512).collect();
    let scores = retrieval::relevance(&query, &parts);
    let mut ranked: Vec<_> = parts.into_iter().zip(scores).collect();
    ranked.sort_by(|a, b| b.1.total_cmp(&a.1));
    Ok(ranked.into_iter().take(5).map(|(text, _)| text).collect())
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::{assistant, chat, memory};
    use serde_json::{Value, json};

    fn db() -> Store {
        let s = Store::memory().unwrap();
        s.conn().execute_batch("INSERT INTO persona(id,name,voice) VALUES ('p1','甲','活泼笑脸'),('p2','乙','正式冷静');
        INSERT INTO phone(id,name,region,endpoint,persona_id) VALUES ('B','设备','cn','adb:one','p2');
        INSERT INTO account(id,phone_id,persona_id,platform,handle,status) VALUES ('a','B','p1','xhs','甲','ok'),('b','B','p2','xhs','乙','ok');").unwrap();
        s
    }
    fn doc(ids: &[&str]) -> Reference {
        Reference {
            title: "本月报价".into(),
            body: "专属价格 399 元".into(),
            account_ids: ids.iter().map(|x| x.to_string()).collect(),
            source: "报价.txt".into(),
            ..Default::default()
        }
    }

    #[test]
    fn sharing_is_explicit_transactional_and_revocable() -> Result<()> {
        let s = db();
        assert!(save(&s, doc(&[]), None).is_err());
        let id = save(&s, doc(&["a"]), Some(vec![1, 2]))?;
        assert!(excerpts(&s, "b", "价格")?.is_empty());
        assert!(memory::reply_context(&s, "a", "价格")?.references[0].contains("399"));
        let mut d = list(&s)?.pop().unwrap();
        d.account_ids.push("b".into());
        save(&s, d, None)?;
        assert_eq!(original(&s, &id)?, [1, 2]);
        assert!(memory::reply_context(&s, "b", "价格")?.references[0].contains("399"));
        let mut bad = list(&s)?.pop().unwrap();
        bad.account_ids.push("missing".into());
        assert!(save(&s, bad, None).is_err());
        assert_eq!(list(&s)?[0].account_ids.len(), 2);
        let mut d = list(&s)?.pop().unwrap();
        d.account_ids = vec!["a".into()];
        save(&s, d, None)?;
        assert!(!chat::turn_context(&s, Some("b"), "价格")?.contains("399 元"));
        assert!(remove(&s, &id, 1).is_err());
        remove(&s, &id, 3)?;
        assert!(excerpts(&s, "a", "价格")?.is_empty());
        assert!(original(&s, &id).is_err());
        Ok(())
    }

    #[test]
    fn switching_topics_and_tools_do_not_cross_identities() -> Result<()> {
        let s = db();
        let project = chat::create_project(&s, "同一项目", "")?;
        let a = chat::select_topic(&s, "", "甲话题", Some("a"), Some(&project))?;
        chat::add_message(&s, &a, "user", "秘密甲客户", &Value::Null)?;
        let b = chat::select_topic(&s, &a, "乙话题", Some("b"), Some(&project))?;
        assert_ne!(a, b);
        assert_eq!(b, chat::select_topic(&s, &b, "续谈", None, None)?);
        assert!(chat::messages(&s, &b)?.is_empty());
        assert!(
            !chat::project_context(&s, Some(&project), &b)?
                .to_string()
                .contains("秘密甲客户")
        );
        let private = memory::add(&s, "a", "lesson", "you", "秘密甲订单", json!({}))?;
        memory::add(&s, "b", "lesson", "you", "秘密乙订单", json!({}))?;
        memory::add_new(
            &s,
            &memory::NewMemory {
                scope: memory::Scope::User,
                kind: "preference",
                text: "本人用敬语",
                ..Default::default()
            },
            "you",
            "",
        )?;
        let ctx = chat::turn_context(&s, Some("a"), "秘密")?;
        assert!(ctx.contains("活泼笑脸") && ctx.contains("秘密甲订单"));
        assert!(
            !ctx.contains("正式冷静") && !ctx.contains("秘密乙订单") && !ctx.contains("本人用敬语")
        );
        let general = chat::context(&s)?;
        assert!(!general.contains("秘密甲订单") && !general.contains("秘密乙订单"));
        let tool = |name: &str, mut args: Value| {
            args["_thread"] = json!(b);
            assistant::chat_tool(&s, std::path::Path::new("."), name, &args)
        };
        for name in ["search_memory", "recall"] {
            let result = tool(name, json!({"query":"秘密"}))?.to_string();
            assert!(
                !result.contains("秘密甲") && result.contains("秘密乙订单"),
                "{result}"
            );
        }
        for name in ["account", "search_memory", "add_memory", "update_persona"] {
            assert!(
                tool(
                    name,
                    json!({"account":"a","text":"串号","query":"秘密","voice":"串号"})
                )
                .is_err()
            );
        }
        assert!(tool("delete_memory", json!({"memory_id":private})).is_err());
        assert!(tool("remember_about_user", json!({"text":"串号","stated":true})).is_err());
        tool("add_memory", json!({"account":"b","text":"只在乙生效"}))?;
        assert!(
            memory::reply_context(&s, "b", "")?
                .rules
                .contains(&"只在乙生效".to_owned())
        );
        assert!(memory::reply_context(&s, "a", "")?.rules.is_empty());
        s.conn()
            .execute("UPDATE account SET persona_id='p1' WHERE id='b'", [])?;
        let shared = chat::turn_context(&s, Some("b"), "秘密")?;
        assert!(shared.contains("活泼笑脸") && !shared.contains("秘密甲订单"));
        Ok(())
    }

    #[test]
    fn raw_phone_traces_are_not_general_app_knowledge() -> Result<()> {
        let s = db();
        let t = chat::select_topic(&s, "", "甲的私信", Some("a"), None)?;
        let msg = chat::add_message(&s, &t, "loop", "任务", &Value::Null)?;
        let task = crate::phone_task::create_for_account(
            &s,
            &t,
            &msg,
            Some("a"),
            "B",
            "回复甲客户",
            Some("xhs"),
            &[],
        )?;
        let mut record = crate::phone_task::get(&s, &task)?;
        record.steps = vec!["查客户".into(), "甲报价".into()];
        assert!(crate::trace::record(&s, &record, &["xhs".into()])?);
        for (owner, n) in [(Some("a"), 1), (Some("b"), 0), (None, 0)] {
            assert_eq!(
                crate::trace::similar_for(&s, "回复甲客户", Some("xhs"), 2, owner)?.len(),
                n
            );
        }
        Ok(())
    }

    #[tokio::test]
    async fn nightly_calls_are_partitioned_before_generation_and_afterwards() -> Result<()> {
        use crate::agent::{Agent, LocateRequest, LocateResult};
        use crate::phone::BoxFut;
        struct Spy {
            seen: std::sync::Mutex<Vec<String>>,
            target: String,
        }
        impl Agent for Spy {
            fn locate<'a>(&'a self, _: &'a LocateRequest) -> BoxFut<'a, Result<LocateResult>> {
                unreachable!()
            }
            fn call<'a>(&'a self, method: &'a str, req: Value) -> BoxFut<'a, Result<Value>> {
                let text = req.to_string();
                self.seen.lock().unwrap().push(format!("{method} {text}"));
                Box::pin(async move {
                    if text.contains("甲专用") {
                        Ok(
                            json!({"ops":[{"op":"retire","id":self.target},{"op":"add","scope":"loop","text":"污染全局"}],"aliases":[{"id":self.target,"aliases":["污染乙"]}]}),
                        )
                    } else {
                        Ok(json!({}))
                    }
                })
            }
        }
        let s = db();
        memory::add(&s, "a", "lesson", "loop", "甲专用", json!({}))?;
        let target = memory::add(&s, "b", "lesson", "loop", "乙专用", json!({}))?;
        for id in ["a", "b"] {
            let t = chat::select_topic(&s, "", "同名主题", Some(id), None)?;
            chat::add_message(
                &s,
                &t,
                "user",
                if id == "a" {
                    "甲专用会话"
                } else {
                    "乙专用会话"
                },
                &Value::Null,
            )?;
        }
        let spy = Spy {
            seen: Default::default(),
            target: target.clone(),
        };
        let (_, stats) = crate::dream::run(&s, &spy).await?;
        let seen = spy.seen.lock().unwrap();
        assert!(
            seen.iter()
                .all(|q| !(q.contains("甲专用") && q.contains("乙专用")))
        );
        assert!(
            seen.iter().any(|q| q.contains("甲专用会话"))
                && seen.iter().any(|q| q.contains("乙专用会话"))
        );
        assert!(
            seen.iter()
                .any(|q| q.starts_with("aliases") && q.contains("甲专用"))
        );
        assert_eq!(stats.skipped, 2);
        let m = memory::get(&s, &target)?.unwrap();
        assert_eq!(m.status, "active");
        assert!(!m.meta.to_string().contains("污染乙"));
        Ok(())
    }
}
