//! Build a local, content-free view of how the user writes to Loop.
//! Recompute from retained chat rows so deletes and new messages take effect immediately.
use crate::Store;

pub fn personal_style(store: &Store) -> anyhow::Result<Option<String>> {
    let db = store.conn();
    let mut query = db.prepare(
        "SELECT m.text FROM message m JOIN thread t ON t.id=m.thread_id
         WHERE m.role='user' AND t.memory_account IS NULL AND t.project_id IS NULL
         AND length(trim(m.text)) BETWEEN 2 AND 400
         AND m.text NOT LIKE '（系统通知%' AND m.text NOT LIKE '%```%'
         AND m.text NOT LIKE '%://%'
         AND NOT EXISTS (SELECT 1 FROM message b WHERE b.thread_id=t.id
             AND b.role='loop' AND b.refs LIKE '%\"guidedDetail\"%')
         ORDER BY m.at DESC,m.rowid DESC LIMIT 120",
    )?;
    let mut lines = query
        .query_map([], |r| r.get::<_, String>(0))?
        .collect::<Result<Vec<_>, _>>()?;
    if lines.len() < 3 {
        return Ok(None);
    }
    let n = lines.len();
    lines.sort_by_key(|l| l.chars().count());
    let typical = lines[n / 2].trim().chars().count();
    let count = |term: &str| lines.iter().filter(|l| l.contains(term)).count();
    let mut cues = vec![
        match typical {
            0..=12 => "习惯用短句，一次说一个意思",
            13..=36 => "通常一两句话说清楚",
            _ => "常把几个相关细节放在一句里",
        }
        .to_string(),
    ];
    if count("您") > count("你") {
        cues.push("多用“您”".into())
    } else if count("你") > count("您") {
        cues.push("常用“你”".into())
    }
    if lines
        .iter()
        .filter(|l| l.trim_end().ends_with('。'))
        .count()
        * 3
        >= n * 2
    {
        cues.push("陈述句常带句号".into());
    } else if lines
        .iter()
        .filter(|l| l.trim_end().ends_with(['。', '？', '！', '?', '!', '.']))
        .count()
        * 2
        < n
    {
        cues.push("句尾常省略标点".into());
    }
    if count("\n") * 3 >= n {
        cues.push("偏好分点、短分句".into())
    }
    let mut frequent: Vec<_> = [
        "能不能",
        "要不",
        "我想",
        "我希望",
        "可以吗",
        "方便吗",
        "麻烦",
        "辛苦了",
        "谢谢",
        "你好",
        "好的",
        "好呀",
        "嗯嗯",
        "哈哈",
        "咱们",
        "这边",
        "就是",
        "一下",
        "呀",
        "啦",
        "呢",
        "嘛",
        "哈",
    ]
    .into_iter()
    .map(|term| (term, count(term)))
    .filter(|(_, hits)| *hits >= 2 && *hits * 12 >= n)
    .collect();
    frequent.sort_by_key(|(_, hits)| std::cmp::Reverse(*hits));
    let mut phrases: Vec<&str> = Vec::new();
    for (word, _) in frequent {
        if !phrases.iter().any(|s| s.contains(word)) {
            phrases.push(word)
        }
        if phrases.len() == 4 {
            break;
        }
    }
    if !phrases.is_empty() {
        cues.push(format!("常用“{}”，合适时才用", phrases.join("”“")))
    }
    Ok(Some(cues.join("，")))
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::chat::{add_message, new_thread};
    #[test]
    fn style_tracks_only_personal_chat_without_returning_content() {
        let store = Store::memory().unwrap();
        let t = new_thread(&store, "chat", &[]).unwrap();
        let add = |role: &str, s: &str| {
            add_message(&store, &t, role, s, &serde_json::Value::Null).unwrap();
        };
        for _ in 0..5 {
            add("loop", "辛苦了，您说得对。");
            add("user", "（系统通知）辛苦了");
        }
        add("user", "要不明天聊");
        add("user", "要不你看下");
        assert_eq!(personal_style(&store).unwrap(), None);
        add("user", "你问下小王 123456");
        let s = personal_style(&store).unwrap().unwrap();
        assert!(
            s.contains("要不") && s.contains("短句") && s.contains("省略标点") && s.contains("你")
        );
        assert!(!s.contains("辛苦了") && !s.contains("小王") && !s.contains("123456"));
        store.conn().execute("DELETE FROM message", []).unwrap();
        assert_eq!(personal_style(&store).unwrap(), None);
    }
}
