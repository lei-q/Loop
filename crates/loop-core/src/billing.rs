pub use loop_policy::billing::*;

#[cfg(test)]
mod tests {
    use super::*;
    use crate::runlog::record_call;
    use crate::{Store, runlog::now_ms};
    use rusqlite::params;

    #[test]
    fn view_and_budget() {
        let s = Store::memory().unwrap();
        s.conn()
            .execute_batch(
                "INSERT INTO persona(id, name) VALUES ('p', 'p');
                 INSERT INTO phone(id, name, region, endpoint) VALUES ('B', 'B', 'cn', 'adb:x');
                 INSERT INTO account(id, phone_id, persona_id, platform, handle) VALUES ('a1', 'B', 'p', 'xhs', '@树语');",
            )
            .unwrap();
        record_call(
            &s,
            Some("a1"),
            Some("r1"),
            Some(1),
            "locate",
            "qwen-vl",
            None,
            0.02,
            1500,
        )
        .unwrap();
        record_call(
            &s,
            Some("a1"),
            Some("r1"),
            Some(2),
            "reply",
            "deepseek",
            None,
            0.01,
            800,
        )
        .unwrap();
        record_call(&s, None, None, None, "chat", "claude", None, 0.30, 9000).unwrap();
        s.conn().execute(
            "INSERT INTO run(id,account_id,phone_id,skill_id,skill_version,priority,status,ended_at)
             VALUES ('ok','a1','B','xhs.read_stats',1,1,'done',?1),
                    ('fail','a1','B','xhs.read_stats',1,1,'failed',?1)",
            params![now_ms()],
        ).unwrap();
        let v = view(&s, 480).unwrap();
        assert_eq!(v.completed.get("xhs.read_stats"), Some(&1));
        assert!((v.month.cost_cny - 0.33).abs() < 1e-9 && v.month.calls == 3);
        assert_eq!(v.by_cap[0].key, "chat");
        assert_eq!(v.by_cap[0].label, "对话");
        assert_eq!(
            v.by_account.iter().find(|r| r.key == "a1").unwrap().label,
            "@树语"
        );
        assert_eq!(
            v.by_account
                .iter()
                .find(|r| r.key.is_empty())
                .unwrap()
                .calls,
            1
        );
        assert_eq!(v.daily.len(), 30);
        assert!((v.daily[29].cost_cny - 0.33).abs() < 1e-9);
        assert!(check(&s, Some("a1"), 480).is_ok(), "no budget = no limit");
        set_budget(
            &s,
            &Budget {
                monthly_cny: 1.0,
                account_daily_cny: 0.03,
                alert_ratio: 1.5,
            },
        )
        .unwrap();
        assert!(check(&s, None, 480).is_ok());
        assert!(
            check(&s, Some("a1"), 480)
                .unwrap_err()
                .to_string()
                .contains("今天的模型预算")
        );
        assert_eq!(view(&s, 480).unwrap().capped_accounts, vec!["@树语"]);
        set_budget(
            &s,
            &Budget {
                monthly_cny: 0.3,
                account_daily_cny: 0.0,
                alert_ratio: 0.0,
            },
        )
        .unwrap();
        assert!(
            check(&s, None, 480)
                .unwrap_err()
                .to_string()
                .contains("本月模型预算")
        );
        assert!(
            set_budget(
                &s,
                &Budget {
                    monthly_cny: -1.0,
                    ..Default::default()
                }
            )
            .is_err()
        );
    }
}
