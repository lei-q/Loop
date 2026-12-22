//! A paired phone supplies image bytes, never host paths. Check revision for each chunk.
use super::*;
use base64::{Engine as _, engine::general_purpose::STANDARD};
#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
pub struct Chunk {
    pub id: String,
    pub revision: i64,
    pub token: Option<String>,
    pub offset: usize,
    pub size: usize,
    pub name: String,
    pub data: String,
}
pub fn upload(s: &Store, root: &Path, part: Chunk) -> Result<Value> {
    ensure!(
        (1..=8 * 1024 * 1024).contains(&part.size)
            && part.data.len() <= 131072
            && !part.data.is_empty()
            && part.name.len() <= 512,
        "每张图片最大 8 MB，请重新选择"
    );
    let bytes = STANDARD.decode(part.data)?;
    let end = part
        .offset
        .checked_add(bytes.len())
        .context("图片分片超出范围")?;
    ensure!(end <= part.size, "图片分片超出范围");
    let now = now_ms();
    let data = {
        let mut c = s.conn();
        let tx = c.transaction()?;
        let w = load(&tx, &part.id)?;
        w.check(&tx, part.revision, &["waiting"])?;
        ensure!(w.files.len() < 9, "最多 9 张图片");
        let token = match part.token {
            Some(t) => t,
            None => {
                ensure!(part.offset == 0, "请重新上传图片");
                tx.execute(
                    "DELETE FROM cycle_upload WHERE created_at<?1 OR (work_id=?2 AND revision<>?3)",
                    params![now - H, w.id, w.revision],
                )?;
                let n: i64 = tx.query_row(
                    "SELECT COUNT(*) FROM cycle_upload WHERE work_id=?1",
                    [&w.id],
                    |r| r.get(0),
                )?;
                ensure!(n < 12, "未完成的上传较多，请稍后再试");
                let t = new_id("pic");
                tx.execute(
                    "INSERT INTO cycle_upload VALUES(?1,?2,?3,?4,?5,X'',?6)",
                    params![t, w.id, w.revision, part.name, part.size, now],
                )?;
                t
            }
        };
        ensure!(tx.execute("UPDATE cycle_upload SET bytes=CAST(bytes||?1 AS BLOB) WHERE token=?2 AND work_id=?3 AND revision=?4 AND size=?5 AND name=?6 AND length(bytes)=?7 AND created_at>?8",params![bytes,token,w.id,w.revision,part.size,part.name,part.offset,now-H])?==1,"上传已过期或分片顺序错误，请重新上传");
        if end < part.size {
            tx.commit()?;
            return Ok(json!({"token":token}));
        }
        let data: Vec<u8> = tx.query_row(
            "DELETE FROM cycle_upload WHERE token=?1 RETURNING bytes",
            [&token],
            |r| r.get(0),
        )?;
        tx.commit()?;
        data
    };
    let format = image::guess_format(&data).context("请选择 JPG 或 PNG 图片")?;
    ensure!(
        matches!(format, image::ImageFormat::Jpeg | image::ImageFormat::Png),
        "请选择 JPG 或 PNG 图片"
    );
    let (width, height) =
        image::ImageReader::with_format(std::io::Cursor::new(&data), format).into_dimensions()?;
    ensure!(
        u64::from(width) * u64::from(height) <= 24_000_000,
        "图片尺寸过大，请压缩后再试"
    );
    use image::ImageDecoder;
    let mut decoder =
        image::ImageReader::with_format(std::io::Cursor::new(&data), format).into_decoder()?;
    let orientation = decoder.orientation()?;
    let mut decoded = image::DynamicImage::from_decoder(decoder)?;
    decoded.apply_orientation(orientation);
    let pic = decoded.into_rgb8();
    let name: String = part
        .name
        .split('.')
        .next()
        .unwrap_or("")
        .chars()
        .filter(|c| c.is_alphanumeric() || *c == '-')
        .take(36)
        .collect();
    std::fs::create_dir_all(root)?;
    let file = root.join(format!("{}-{}.jpg", name, new_id("img")));
    let saved = (|| -> Result<Value> {
        let mut f = std::fs::OpenOptions::new()
            .create_new(true)
            .write(true)
            .open(&file)?;
        image::codecs::jpeg::JpegEncoder::new_with_quality(&mut f, 93).encode_image(&pic)?;
        drop(f);
        let w = attach(
            s,
            &part.id,
            part.revision,
            file.to_string_lossy().into_owned(),
        )?;
        Ok(json!({"work":w.visible()}))
    })();
    if saved.is_err() {
        let _ = std::fs::remove_file(&file);
    }
    saved
}
pub fn preview(s: &Store, id: &str, index: usize) -> Result<String> {
    let w = get(s, id)?;
    preview_file(Path::new(w.material(index)?))
}
pub fn preview_file(path: &Path) -> Result<String> {
    ensure!(path.is_file(), "素材文件不可用");
    ensure!(
        path.metadata()?.len() < 40 * 1024 * 1024,
        "文件过大，请在本机查看"
    );
    let pic = crate::agent::model_image_any(&std::fs::read(path)?)?;
    Ok(format!("data:image/jpeg;base64,{}", STANDARD.encode(pic)))
}

/// Fast local preview for the desktop composer. It keeps the original bytes and
/// MIME type so the browser can render the real aspect ratio without invoking
/// the model-image conversion path. The model-normalized preview above remains
/// available for vision and historical work previews.
pub fn preview_file_fast(path: &Path) -> Result<String> {
    ensure!(path.is_file(), "素材文件不可用");
    let size = path.metadata()?.len();
    ensure!(size < 80 * 1024 * 1024, "文件过大，请在本机查看");
    let mime = match path
        .extension()
        .and_then(|x| x.to_str())
        .unwrap_or("")
        .to_ascii_lowercase()
        .as_str()
    {
        "jpg" | "jpeg" => "image/jpeg",
        "png" => "image/png",
        "webp" => "image/webp",
        "gif" => "image/gif",
        "mp4" => "video/mp4",
        "mov" => "video/quicktime",
        "webm" => "video/webm",
        _ => anyhow::bail!("不支持预览这种素材格式"),
    };
    Ok(format!(
        "data:{mime};base64,{}",
        STANDARD.encode(std::fs::read(path)?)
    ))
}

#[cfg(test)]
mod fast_preview_tests {
    use super::*;

    #[test]
    fn preserves_browser_mime_for_local_media() {
        let root = std::env::temp_dir().join(format!("loop-fast-preview-{}", new_id("test")));
        std::fs::create_dir_all(&root).unwrap();
        let image = root.join("sample.jpg");
        let video = root.join("sample.mp4");
        std::fs::write(&image, b"image bytes").unwrap();
        std::fs::write(&video, b"video bytes").unwrap();

        assert!(
            preview_file_fast(&image)
                .unwrap()
                .starts_with("data:image/jpeg;base64,")
        );
        assert!(
            preview_file_fast(&video)
                .unwrap()
                .starts_with("data:video/mp4;base64,")
        );

        let _ = std::fs::remove_dir_all(root);
    }
}
