//! Keep the Feishu message key after removal so retries and offline replay cannot resurrect an idea.
use crate::Store;
use anyhow::{Result, ensure};
use rusqlite::{OptionalExtension, params};
use serde::{Deserialize, Serialize};

#[derive(Default, Debug, Serialize, Deserialize)]
pub struct PreviewInfo {
    pub title: String,
    pub skill: bool,
    pub repository: Option<String>,
}

#[derive(Serialize, Debug)]
#[serde(rename_all = "camelCase")]
pub struct Idea {
    pub id: i64,
    pub created_at: i64,
    pub links: Vec<String>,
    pub note: String,
    pub feishu: bool,
    pub favorite: bool,
    pub cover: Option<String>,
    pub custom_cover: bool,
    pub pending_cover: bool,
    pub info: Option<PreviewInfo>,
}

impl Store {
    pub fn save_idea(
        &self,
        key: Option<&str>,
        at: i64,
        links: &[String],
        note: &str,
    ) -> Result<bool> {
        ensure!(
            !links.is_empty() || !note.trim().is_empty(),
            "请填写链接或想法"
        );
        let changed = self.conn().execute(
            "INSERT INTO creative_items(message_key,created_at,links,note)
            VALUES(?1,?2,?3,?4) ON CONFLICT(message_key) DO NOTHING",
            params![key, at, serde_json::to_string(links)?, note],
        )?;
        Ok(changed > 0)
    }

    pub fn idea_link(&self, id: i64, index: usize) -> Result<(String, bool)> {
        let (links, preview): (String,bool) = self.conn().query_row(
            "SELECT links, preview IS NOT NULL AND cover IS NULL FROM creative_items WHERE id=?1 AND removed=0",
            [id], |r| Ok((r.get(0)?,r.get(1)?)))?;
        let url = serde_json::from_str::<Vec<String>>(&links)?
            .into_iter()
            .nth(index)
            .ok_or_else(|| anyhow::anyhow!("链接不存在"))?;
        Ok((url, index == 0 && preview))
    }

    pub fn ideas(&self) -> Result<Vec<Idea>> {
        self.ideas_for(None)
    }

    pub fn ideas_for(&self, id: Option<i64>) -> Result<Vec<Idea>> {
        let c = self.conn();
        let mut q = c.prepare(
            "SELECT id,created_at,links,note,message_key IS NOT NULL,favorite,coalesce(cover,preview),
                cover IS NOT NULL, links!='[]' AND cover IS NULL AND preview_at IS NULL, preview_info
            FROM creative_items WHERE removed=0 AND (?1 IS NULL OR id=?1) ORDER BY created_at DESC,id DESC",
        )?;
        let mut rows = q.query([id])?;
        let mut ideas = vec![];
        while let Some(r) = rows.next()? {
            ideas.push(Idea {
                id: r.get(0)?,
                created_at: r.get(1)?,
                links: serde_json::from_str(&r.get::<_, String>(2)?)?,
                note: r.get(3)?,
                feishu: r.get(4)?,
                favorite: r.get(5)?,
                cover: r.get(6)?,
                custom_cover: r.get(7)?,
                pending_cover: r.get(8)?,
                info: r
                    .get::<_, Option<String>>(9)?
                    .and_then(|s| serde_json::from_str(&s).ok()),
            });
        }
        Ok(ideas)
    }

    /// Older previews cached the Xiaohongshu sign-in banner or missed gzip pages.
    /// Keep existing images until a replacement has actually been downloaded.
    pub(crate) fn refresh_social_previews_once(&self) -> Result<()> {
        let mut conn = self.conn();
        let tx = conn.transaction()?;
        if tx.execute(
            "INSERT OR IGNORE INTO setting(key,value) VALUES('creative.social_previews_v2','1')",
            [],
        )? == 1
        {
            tx.execute(
                "UPDATE creative_items SET preview_at=NULL
                 WHERE removed=0 AND cover IS NULL AND preview_at IS NOT NULL
                 AND (links LIKE '%xiaohongshu.com/%' OR links LIKE '%xhslink.com/%'
                      OR (preview IS NULL AND (links LIKE '%b23.tv/%' OR links LIKE '%bilibili.com/%')))",
                [],
            )?;
        }
        tx.commit()?;
        Ok(())
    }

    pub fn pending_idea(&self) -> Result<Option<(i64, Vec<String>)>> {
        let row = self
            .conn()
            .query_row(
                "SELECT id,links FROM creative_items
            WHERE removed=0 AND links!='[]' AND cover IS NULL AND preview_at IS NULL
            ORDER BY created_at DESC,id DESC LIMIT 1",
                [],
                |r| Ok((r.get(0)?, r.get::<_, String>(1)?)),
            )
            .optional()?;
        row.map(|(id, links)| Ok((id, serde_json::from_str(&links)?)))
            .transpose()
    }

    pub fn cache_idea_preview(
        &self,
        id: i64,
        at: i64,
        cover: Option<&str>,
        info: Option<&PreviewInfo>,
    ) -> Result<bool> {
        let metadata = info.map(serde_json::to_string).transpose()?;
        Ok(self.conn().execute(
            "UPDATE creative_items SET preview=coalesce(?2,preview), preview_at=?3, preview_info=coalesce(?4,preview_info)
            WHERE id=?1 AND removed=0 AND preview_at IS NULL",
            params![id, cover, at, metadata],
        )? == 1)
    }

    pub fn change_idea(&self, id: i64, action: &str, value: &str) -> Result<()> {
        let sql = match action {
            "note" => {
                "UPDATE creative_items SET note=?2 WHERE id=?1 AND (links!='[]' OR length(trim(?2))>0)"
            }
            "favorite" => "UPDATE creative_items SET favorite=(?2='true') WHERE id=?1",
            "cover" => {
                ensure!(
                    value.is_empty()
                        || (value.starts_with("data:image/jpeg;base64,") && value.len() <= 300_000),
                    "封面仅支持压缩后的 JPEG"
                );
                "UPDATE creative_items SET cover=nullif(?2,'') WHERE id=?1"
            }
            "retry" => {
                "UPDATE creative_items SET preview_at=NULL WHERE id=?1 AND ?2='' AND cover IS NULL AND links!='[]'"
            }
            "remove" => {
                "UPDATE creative_items SET removed=1, note='', links='[]', cover=NULL, preview=NULL, preview_info=NULL WHERE id=?1 AND ?2=''"
            }
            _ => anyhow::bail!("未知操作"),
        };
        ensure!(
            self.conn()
                .execute(&format!("{sql} AND removed=0"), params![id, value])?
                == 1,
            "内容为空或已移除"
        );
        Ok(())
    }
}

#[test]
fn creative_refreshes_social_previews_once() {
    let db = Store::memory().unwrap();
    for (host, cached) in [
        ("xhslink.com", Some("banner")),
        ("b23.tv", None),
        ("www.bilibili.com", Some("video")),
        ("www.xiaohongshu.com", None),
        ("example.com", None),
    ] {
        db.save_idea(None, 1, &[format!("https://{host}/post")], host)
            .unwrap();
        let (id, _) = db.pending_idea().unwrap().unwrap();
        db.cache_idea_preview(id, 2, cached, None).unwrap();
        if host == "www.xiaohongshu.com" {
            db.change_idea(id, "cover", "data:image/jpeg;base64,dGVzdA==")
                .unwrap();
        }
    }
    db.refresh_social_previews_once().unwrap();
    let items = db.ideas().unwrap();
    let queued: Vec<_> = items
        .iter()
        .filter(|i| i.pending_cover)
        .map(|i| i.note.as_str())
        .collect();
    assert_eq!(queued, ["b23.tv", "xhslink.com"]);
    assert_eq!(items.last().unwrap().cover.as_deref(), Some("banner"));
    while let Some((id, _)) = db.pending_idea().unwrap() {
        db.cache_idea_preview(id, 3, Some("post"), None).unwrap();
    }
    db.refresh_social_previews_once().unwrap();
    assert!(db.pending_idea().unwrap().is_none());
}

#[test]
fn creative_original_cover_and_override() {
    let db = Store::memory().unwrap();
    db.save_idea(None, 12, &["https://example.org/1".into()], "")
        .unwrap();
    let (id, links) = db.pending_idea().unwrap().unwrap();
    assert_eq!(db.idea_link(id, 0).unwrap().0, links[0]);
    assert_eq!(db.ideas_for(Some(id)).unwrap()[0].id, id);
    assert!(db.ideas_for(Some(id + 1)).unwrap().is_empty());
    assert!(db.idea_link(id, 1).is_err());
    assert_eq!(links, ["https://example.org/1"]);
    let info = PreviewInfo {
        title: "Original".into(),
        skill: true,
        repository: Some("org/repo".into()),
    };
    db.cache_idea_preview(id, 13, None, Some(&info)).unwrap();
    assert!(db.pending_idea().unwrap().is_none());
    db.change_idea(id, "retry", "").unwrap();
    let manual = "data:image/jpeg;base64,dGVzdA==";
    db.change_idea(id, "cover", manual).unwrap();
    db.cache_idea_preview(id, 14, Some("from-post"), None)
        .unwrap();
    assert_eq!(db.ideas().unwrap()[0].cover.as_deref(), Some(manual));
    db.change_idea(id, "cover", "").unwrap();
    let item = &db.ideas().unwrap()[0];
    assert!(!item.pending_cover && !item.custom_cover);
    assert_eq!(item.cover.as_deref(), Some("from-post"));
    assert_eq!(item.info.as_ref().unwrap().title, "Original");
    assert!(item.note.is_empty());
    db.change_idea(id, "remove", "").unwrap();
    assert!(db.idea_link(id, 0).is_err());
    assert!(db.ideas_for(Some(id)).unwrap().is_empty());
    assert!(!db.cache_idea_preview(id, 15, Some("late"), None).unwrap());
}

#[test]
fn creative_replay_and_removal() {
    let db = Store::memory().unwrap();
    let receive = || {
        db.save_idea(Some("cli/om"), 100, &["https://x.com/a".into()], "看开头")
            .unwrap()
    };
    assert!(receive());
    assert!(!receive());
    let row = &db.ideas().unwrap()[0];
    assert!(row.feishu);
    db.change_idea(row.id, "note", "补一句").unwrap();
    db.change_idea(row.id, "favorite", "true").unwrap();
    let edited = &db.ideas().unwrap()[0];
    assert!(edited.favorite);
    assert_eq!(edited.note, "补一句");
    db.change_idea(row.id, "remove", "").unwrap();
    assert!(!receive());
    assert!(db.ideas().unwrap().is_empty());
}
