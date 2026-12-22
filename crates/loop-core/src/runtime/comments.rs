//! 小红书「收到的评论和@」只从当前通知取证，不把相邻通知或截图交给模型。
use super::*;
use image::{DynamicImage, ImageFormat, imageops::FilterType};
use std::io::Cursor;

const KINDS: [&str; 4] = ["评论了你的笔记", "回复了你的评论", "在评论中@了你", "@了你"];

pub(super) fn notification(
    tree: &UiTree,
    button: &Node,
    frame: Option<&DynamicImage>,
) -> Option<Value> {
    let width = tree.root_bounds().width();
    if width <= 0 {
        return None;
    }
    let bottom = button.bounds.bottom;
    let last = tree
        .nodes
        .iter()
        .filter(|n| {
            n.text == "回复"
                && n.bounds.bottom < button.bounds.top
                && !n.clickable
                && (n.bounds.left - button.bounds.left).abs() < width / 24
        })
        .map(|n| n.bounds.bottom)
        .max()
        .unwrap_or(0);
    let labels = crate::selector::labels_above(tree, button, button.bounds.top - last);
    let header = labels.iter().rev().find(|n| {
        KINDS.iter().any(|k| n.text.trim().starts_with(k)) && n.bounds.left < width / 2
    })?;
    let kind = KINDS.iter().find(|k| header.text.trim().starts_with(**k))?;
    let author = labels.iter().find(|n| {
        n.clickable
            && n.bounds.bottom <= header.bounds.top + 4
            && (n.bounds.left - header.bounds.left).abs() < width / 8
            && header.bounds.top - n.bounds.bottom < width / 6
    })?;
    let mut body = labels
        .iter()
        .filter(|n| n.bounds.top >= header.bounds.bottom - 4 && n.bounds.left < width * 4 / 5)
        .collect::<Vec<_>>();
    body.sort_by_key(|n| (n.bounds.top, n.bounds.left));
    let text = body.first()?.text.trim();
    let user = author.text.trim();
    if text.is_empty() || user.is_empty() {
        return None;
    }
    let quote = body
        .iter()
        .skip(1)
        .map(|n| n.text.trim())
        .collect::<Vec<_>>()
        .join(" ");
    let when = labels
        .iter()
        .find(|n| {
            n.bounds.left >= header.bounds.right
                && (n.bounds.center().1 - header.bounds.center().1).abs()
                    < header.bounds.height() / 2
        })
        .map(|n| n.text.as_str())
        .unwrap_or_else(|| header.text.trim().trim_start_matches(kind).trim());
    let cover = tree.nodes.iter().find(|n| {
        let b = n.bounds;
        b.left >= width * 3 / 4
            && b.right <= width
            && b.width() >= width / 14
            && (b.width() - b.height()).abs() < b.width() / 3
            && (b.top - author.bounds.top).abs() < width / 14
            && b.bottom <= bottom
    });
    let title = cover
        .map(|n| {
            if n.desc.is_empty() {
                n.text.trim()
            } else {
                n.desc.trim()
            }
        })
        .and_then(|s| {
            ["笔记标题：", "笔记：", "笔记 ", "视频：", "视频 "]
                .iter()
                .find_map(|p| s.strip_prefix(p))
        })
        .unwrap_or("")
        .trim();
    let top = (author.bounds.top - width / 36).max(last).max(0);
    let frame = frame.filter(|f| f.width() == width as u32 && f.height() >= bottom as u32);
    // Some versions omit the image node. Keep the full card even then. Use the right
    // column as a visual identifier only if it actually contains an image.
    let (x, y, size) = cover
        .map(|n| {
            (
                n.bounds.left,
                n.bounds.top,
                n.bounds.width().min(n.bounds.height()),
            )
        })
        .unwrap_or((width * 85 / 100, author.bounds.top, width * 10 / 100));
    let mut fingerprint = String::new();
    if let Some(f) = frame
        && size > 0
        && x + size <= width
        && y >= top
        && y + size <= bottom
    {
        let tile = f
            .crop_imm(x as u32, y as u32, size as u32, size as u32)
            .resize_exact(6, 6, FilterType::Triangle)
            .to_rgb8();
        if (0..3).any(|c| {
            let levels = tile.pixels().map(|p| p[c]);
            levels
                .clone()
                .max()
                .unwrap_or(0)
                .saturating_sub(levels.min().unwrap_or(0))
                > 24
        }) {
            fingerprint = base64::engine::general_purpose::URL_SAFE_NO_PAD.encode(tile.as_raw());
        }
    }
    let key = json!([kind, user, text, quote, title, fingerprint]).to_string();
    Some(json!({
        "target":key, "top":top,"bottom":bottom,"width":width,
        "cover": (!fingerprint.is_empty()).then(||json!({"x":x,"y":y-top,"size":size,"width":width})),
        "comment":{"user":user,"text":text,"note":kind,"quote":quote,"postTitle":title,"time":when,
            "hasCover":!fingerprint.is_empty(),"hasPost":!fingerprint.is_empty() || !title.is_empty()}
    }))
}

pub(super) fn crop(frame: &DynamicImage, card: &Value) -> Option<Vec<u8>> {
    let top = card["top"].as_u64()? as u32;
    let bottom = card["bottom"].as_u64()? as u32;
    if top >= bottom || bottom > frame.height() || card["width"] != frame.width() {
        return None;
    }
    let mut png = Cursor::new(vec![]);
    frame
        .crop_imm(0, top, frame.width(), bottom - top)
        .write_to(&mut png, ImageFormat::Png)
        .ok()?;
    Some(png.into_inner())
}

pub(super) fn eligible(c: &Value) -> bool {
    c["note"] == "评论了你的笔记"
        && c["hasPost"] == true
        && c["quote"] == ""
        && c["text"].as_str().is_some_and(|s| {
            !s.is_empty() && !s.contains('@') && !s.ends_with('…') && !s.ends_with("...")
        })
}

pub(super) fn review(payload: &Value, approved: Option<&str>) -> Option<String> {
    let c = &payload["comment"];
    if payload["action"] != "reply" || !payload["sensitive"].is_null() {
        return Some(
            payload["sensitive"]
                .as_str()
                .or_else(|| payload["reason"].as_str())
                .filter(|s| !s.is_empty())
                .unwrap_or("需要本人判断")
                .into(),
        );
    }
    if !eligible(c) {
        return Some(
            if c["hasPost"] != true {
                "未识别到原笔记"
            } else {
                "需要核对对话上下文"
            }
            .into(),
        );
    }
    if payload["ruleChecked"] != true || approved.is_none() || approved != payload["text"].as_str()
    {
        return Some("未匹配已设置的问答".into());
    }
    None
}

impl<P: Phone, A: Agent> Runtime<'_, P, A> {
    pub(super) fn restore_unsent(&self) -> Result<()> {
        if let Some(send) = self.opts.resume.as_ref().and_then(|r| r.get("send"))
            && let Some(id) = send["draftId"].as_str()
        {
            self.log.store().conn().execute(
                "UPDATE draft SET status='pending',text=final_text,final_text=NULL,
                 context=json_set(context,'$.reviewReason','未找到原评论，未发送，请核对来源')
                 WHERE id=?1 AND account_id=?2 AND kind='reply' AND status IN ('sent','edited')",
                rusqlite::params![id, self.log.account_id],
            )?;
        }
        Ok(())
    }

    pub(super) fn attach_card(&self, payload: &mut Value) {
        if let Some(frame) = &self.comment_frame
            && let Some(card) = self.vars.get("notification")
            && let Some(png) = crop(frame, card)
            && let Some(path) = self.log.save_comment(&png)
        {
            payload["shot"] = json!(path);
            payload["cover"] = card["cover"].clone();
            payload["shotAt"] = json!(self.obs.as_ref().map(|o| o.at));
        }
    }

    /// v4 only stored user|first 20 chars. Match the full original text before updating
    /// pending drafts. Never let a normal scan race an already queued manual send.
    pub(super) fn prior_reply(&self, target: &str, input: &Value) -> Result<bool> {
        use rusqlite::{OptionalExtension, params};
        let user = input["user"].as_str().unwrap_or_default();
        let text = input["text"].as_str().unwrap_or_default();
        let old = format!("{user}|{}", text.chars().take(20).collect::<String>());
        let mut db = self.log.store().conn();
        let acc = &self.log.account_id;
        let prior: Option<(String, String, String, String)> = db.query_row(
            "SELECT d.id,d.status,c.id,c.target FROM draft d JOIN commit_log c ON c.id=d.commit_id
             WHERE d.account_id=?1 AND d.kind='reply' AND (c.target=?2 OR (c.target=?3
               AND json_extract(d.context,'$.comment.user')=?4 AND json_extract(d.context,'$.comment.text')=?5))
             ORDER BY c.target=?2 DESC,d.created_at DESC LIMIT 1",
            params![acc, target, old, user, text],
            |r| Ok((r.get(0)?, r.get(1)?, r.get(2)?, r.get(3)?)),
        ).optional()?;
        if let Some((id, status, cid, key)) = prior {
            if status == "pending" && key == old {
                let mut source = json!({"comment":input,"reviewReason":"已补充原评论，请核对笔记"});
                self.attach_card(&mut source);
                let tx = db.transaction()?;
                if tx.execute(
                    "UPDATE draft SET context=json_patch(context,?2) WHERE id=?1 AND status='pending'",
                    params![id,source.to_string()],
                )? == 1 {
                    tx.execute(
                        "UPDATE commit_log SET target=?2,payload=json_patch(payload,?3) WHERE id=?1",
                        params![cid,target,source.to_string()],
                    )?;
                }
                tx.commit()?;
            }
            return Ok(true);
        }
        Ok(db.query_row(
            "SELECT EXISTS(SELECT 1 FROM progress WHERE account_id=?1 AND skill_id='xhs.reply_comments'
             AND key=?2 AND json_extract(data,'$.comment.user')=?3 AND json_extract(data,'$.comment.text')=?4)",
            params![acc,old,user,text], |r|r.get(0)
        )?)
    }
}
