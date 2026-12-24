//! Business references are local snapshots. Only explicit account grants enter generation.
use anyhow::{Result, ensure};
use loop_storage::{Store, new_id, now_ms};
use rusqlite::params;
use serde::{Deserialize, Serialize};

#[derive(Serialize, Deserialize, Debug, Default)]
#[serde(default, rename_all = "camelCase")]
pub struct Reference {
    pub id: String,
    pub title: String,
    pub body: String,
    pub source: String,
    pub account_ids: Vec<String>,
    pub updated_at: i64,
    pub revision: i64,
}

/// Management only. Original bytes never enter the model or list response.
pub fn list(store: &Store) -> Result<Vec<Reference>> {
    let c = store.conn();
    let mut q = c.prepare(
        "SELECT id,title,body,source,updated_at,revision,
        (SELECT json_group_array(account_id) FROM reference_access WHERE reference_id=r.id)
        FROM business_reference r ORDER BY updated_at DESC,id",
    )?;
    Ok(q.query_map([], |r| {
        Ok(Reference {
            id: r.get(0)?,
            title: r.get(1)?,
            body: r.get(2)?,
            source: r.get(3)?,
            updated_at: r.get(4)?,
            revision: r.get(5)?,
            account_ids: serde_json::from_str(&r.get::<_, String>(6)?).unwrap_or_default(),
        })
    })?
    .collect::<rusqlite::Result<_>>()?)
}

pub fn save(store: &Store, doc: Reference, original: Option<Vec<u8>>) -> Result<String> {
    let title = doc.title.trim();
    let body = doc.body.trim();
    ensure!(
        !title.is_empty() && title.chars().count() <= 120,
        "标题需要 1 到 120 个字"
    );
    ensure!(
        !body.is_empty() && body.len() <= 1048576,
        "资料正文不能为空，最多 1 MB"
    );
    ensure!(!doc.account_ids.is_empty(), "请选择可以使用这份资料的账号");
    ensure!(
        original
            .as_ref()
            .is_none_or(|b| b.len() <= 20 * 1024 * 1024),
        "原文件过大"
    );
    let mut db = store.conn();
    let tx = db.transaction()?;
    let mut id = doc.id;
    if id.is_empty() {
        id = new_id("ref");
        tx.execute("INSERT INTO business_reference(id,title,body,source,original,updated_at) VALUES(?1,?2,?3,?4,?5,?6)",
            params![id,title,body,doc.source,original,now_ms()])?;
    } else {
        ensure!(original.is_none(), "请新建资料以导入新文件");
        let n=tx.execute("UPDATE business_reference SET title=?2,body=?3,updated_at=?4,revision=revision+1 WHERE id=?1 AND revision=?5",
            params![id,title,body,now_ms(),doc.revision])?;
        ensure!(n == 1, "资料已被修改或删除，请重新打开");
        tx.execute("DELETE FROM reference_access WHERE reference_id=?1", [&id])?;
    }
    for account in doc.account_ids {
        let n=tx.execute("INSERT INTO reference_access(reference_id,account_id) SELECT ?1,id FROM account WHERE id=?2 AND removed_at IS NULL",params![id,account])?;
        ensure!(n == 1, "关联账号不存在，请刷新后重试");
    }
    tx.commit()?;
    Ok(id)
}

pub fn remove(store: &Store, id: &str, revision: i64) -> Result<()> {
    let n = store.conn().execute(
        "DELETE FROM business_reference WHERE id=?1 AND revision=?2",
        params![id, revision],
    )?;
    ensure!(n == 1, "资料已被修改或删除，请重新打开");
    Ok(())
}

pub fn original(store: &Store, id: &str) -> Result<Vec<u8>> {
    Ok(store.conn().query_row(
        "SELECT original FROM business_reference WHERE id=?1",
        [id],
        |r| r.get(0),
    )?)
}

/// Filter in SQL before ranking; keep the source with each excerpt.
pub fn passages(store: &Store, account: &str) -> Result<Vec<String>> {
    let c = store.conn();
    let mut q = c.prepare(
        "SELECT title,body FROM business_reference r JOIN reference_access a ON a.reference_id=r.id
        WHERE a.account_id=?1 AND EXISTS (SELECT 1 FROM account WHERE id=?1 AND removed_at IS NULL) ORDER BY updated_at DESC,r.id",
    )?;
    let mut parts = vec![];
    for row in q.query_map([account], |r| {
        Ok((r.get::<_, String>(0)?, r.get::<_, String>(1)?))
    })? {
        let (title, body) = row?;
        let chars: Vec<_> = body.chars().collect();
        for start in (0..chars.len()).step_by(640) {
            let end = (start + 720).min(chars.len());
            parts.push(format!(
                "《{title}》{}",
                chars[start..end].iter().collect::<String>()
            ));
            if end == chars.len() {
                break;
            }
        }
    }
    drop(q);
    drop(c);
    Ok(parts)
}
