//! Persist the small, read-only identity snapshot collected from a platform app.

use anyhow::{Context, Result};
use base64::Engine as _;
use image::ImageFormat;
use rusqlite::params;
use serde_json::Value;
use std::io::Cursor;
use std::path::Path;

/// Apply a completed `*.profile_sync` run. `avatar_bounds` is produced by the skill from the
/// platform's avatar ImageView, so the crop follows the app's real layout instead of a desktop
/// approximation.
pub fn save_run(
    store: &crate::Store,
    run_id: &str,
    account_id: &str,
    result: &Value,
) -> Result<()> {
    let handle = result
        .get("handle")
        .and_then(Value::as_str)
        .map(str::trim)
        .filter(|s| !s.is_empty());
    let bio = result
        .get("bio")
        .and_then(Value::as_str)
        .map(str::trim)
        .unwrap_or("");
    let avatar = result
        .get("avatar_bounds")
        .and_then(Value::as_str)
        .and_then(|b| crop_avatar(store, run_id, b).ok());
    let at = crate::runlog::now_ms();
    let c = store.conn();
    if let Some(handle) = handle {
        c.execute(
            "UPDATE account SET handle=?2, profile_bio=?3, profile_updated_at=?4, profile_status='ok', profile_error=NULL WHERE id=?1",
            params![account_id, handle, bio, at],
        )?;
    } else {
        c.execute(
            "UPDATE account SET profile_bio=?2, profile_updated_at=?3, profile_status='ok', profile_error=NULL WHERE id=?1",
            params![account_id, bio, at],
        )?;
    }
    if let Some(data) = avatar {
        c.execute(
            "UPDATE account SET avatar_data=?2 WHERE id=?1",
            params![account_id, data],
        )?;
    }
    Ok(())
}

pub fn mark_pending(store: &crate::Store, account_id: &str) -> Result<()> {
    store.conn().execute(
        "UPDATE account SET profile_status='pending', profile_error=NULL WHERE id=?1 AND removed_at IS NULL",
        [account_id],
    )?;
    Ok(())
}

pub fn mark_failed(store: &crate::Store, account_id: &str, error: &str) -> Result<()> {
    store.conn().execute(
        "UPDATE account SET profile_status='error', profile_error=?2 WHERE id=?1 AND removed_at IS NULL",
        params![account_id, error.chars().take(300).collect::<String>()],
    )?;
    Ok(())
}

fn crop_avatar(store: &crate::Store, run_id: &str, bounds: &str) -> Result<String> {
    let screenshot: Option<String> = store.conn().query_row(
        "SELECT screenshot FROM run_step WHERE run_id=?1 AND screenshot IS NOT NULL ORDER BY seq DESC LIMIT 1",
        [run_id], |r| r.get(0),
    ).ok();
    let path = screenshot.context("资料流程没有保存头像截图")?;
    let raw = std::fs::read(Path::new(&path)).context("读取头像截图失败")?;
    let mut image = image::load_from_memory(&raw).context("解析头像截图失败")?;
    let nums: Vec<u32> = bounds
        .split(|c: char| !c.is_ascii_digit())
        .filter(|x| !x.is_empty())
        .filter_map(|x| x.parse().ok())
        .collect();
    if nums.len() != 4 {
        anyhow::bail!("头像控件边界无效")
    }
    let (w, h) = (image.width(), image.height());
    let l = nums[0].min(w);
    let t = nums[1].min(h);
    let r = nums[2].min(w);
    let b = nums[3].min(h);
    let side = (r.saturating_sub(l)).min(b.saturating_sub(t));
    if side < 12 {
        anyhow::bail!("头像控件太小")
    }
    let x = l + (r - l - side) / 2;
    let y = t + (b - t - side) / 2;
    let cropped =
        image
            .crop(x, y, side, side)
            .resize_exact(112, 112, image::imageops::FilterType::Lanczos3);
    let mut out = Vec::new();
    cropped
        .write_to(&mut Cursor::new(&mut out), ImageFormat::Png)
        .context("编码头像失败")?;
    Ok(format!(
        "data:image/png;base64,{}",
        base64::engine::general_purpose::STANDARD.encode(out)
    ))
}
