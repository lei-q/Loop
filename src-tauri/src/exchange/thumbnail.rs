//! Only the desktop may name a file. A paired phone can request its own transfer by id.
use super::*;
use image::{DynamicImage, ImageDecoder, ImageReader, codecs::jpeg::JpegEncoder};

fn decode(path: &Path) -> Result<DynamicImage> {
    let mut decoder = ImageReader::open(path)?.into_decoder()?;
    ensure!(decoder.total_bytes() <= 200 * 1024 * 1024, "图片过大");
    let orientation = decoder.orientation()?;
    let mut image = DynamicImage::from_decoder(decoder)?;
    image.apply_orientation(orientation);
    Ok(image)
}

fn render(path: &Path) -> Result<String> {
    ensure!(
        path.is_absolute() && fs::symlink_metadata(path)?.is_file(),
        "找不到原文件"
    );
    let ext = path
        .extension()
        .and_then(|s| s.to_str())
        .unwrap_or("")
        .to_ascii_lowercase();
    let image = match ext.as_str() {
        "jpeg" | "jpg" | "png" | "webp" | "gif" => decode(path)?,
        "bmp" | "avif" | "heic" | "heif" | "mp4" | "mov" | "m4v" | "webm" | "mkv" | "3gp" => {
            image::load_from_memory(&loop_core::video::still(path)?)?
        }
        _ => anyhow::bail!("不支持预览"),
    };
    let tile = if image.width().max(image.height()) > 256 {
        image.thumbnail(256, 256)
    } else {
        image
    };
    let mut jpeg = Vec::new();
    JpegEncoder::new_with_quality(&mut jpeg, 82).encode_image(&tile.to_rgb8())?;
    Ok(format!("data:image/jpeg;base64,{}", STANDARD.encode(jpeg)))
}

pub(super) async fn local(path: PathBuf) -> Result<Value> {
    static SLOTS: tokio::sync::Semaphore = tokio::sync::Semaphore::const_new(2);
    let permit = SLOTS.acquire().await?;
    tokio::task::spawn_blocking(move || {
        let _permit = permit;
        render(&path).map(Value::String)
    })
    .await?
}

fn authorized(h: &Hub, owner: &str, id: &str) -> Result<PathBuf> {
    let job = get(&h.db.lock().unwrap(), id, Some(owner))?;
    if job.outgoing {
        ensure!(
            matches!(job.status.as_str(), "waiting" | "running" | "done"),
            "已撤销"
        );
        ensure!(
            stamp(&job.path)? == job.modified && fs::metadata(&job.path)?.len() == job.size,
            "文件已变化"
        );
    } else {
        ensure!(job.status == "done", "还未收到");
    }
    Ok(job.path)
}

pub async fn mobile_request(who: &Client, op: &str, data: Value) -> Result<Value, String> {
    if op != "thumbnail" {
        return mobile(who, op, data);
    }
    let result: Result<_> = async {
        let id = text(&data, "id")?;
        let path = authorized(hub()?, &who.id, id)?;
        let image = local(path).await?;
        authorized(hub()?, &who.id, id)?;
        Ok(image)
    }
    .await;
    result.map_err(|_| "无法预览".into())
}

#[cfg(test)]
mod tests {
    use super::*;
    #[tokio::test]
    async fn scaled_and_scoped() -> Result<()> {
        let dir = std::env::temp_dir().join(nonce());
        let h = Hub::new(dir.clone())?;
        let file = dir.join("样片.png");
        image::RgbaImage::from_pixel(720, 360, image::Rgba([220, 20, 10, 255])).save(&file)?;
        let j = h.queue("A", "手机", &file)?;
        assert!(authorized(&h, "B", &j.id).is_err());
        let src = local(authorized(&h, "A", &j.id)?).await?;
        let img = image::load_from_memory(
            &STANDARD.decode(
                src.as_str()
                    .unwrap()
                    .strip_prefix("data:image/jpeg;base64,")
                    .unwrap(),
            )?,
        )?
        .to_rgb8();
        assert_eq!(img.dimensions(), (256, 128));
        assert!(img.get_pixel(42, 22).0[0] > 210);
        assert_eq!(h.list(Some("A"))?[0].done, 0);
        h.cancel(&j.id, None)?;
        assert!(authorized(&h, "A", &j.id).is_err());
        let j = h.queue("A", "手机", &file)?;
        fs::write(file, b"other")?;
        assert!(authorized(&h, "A", &j.id).is_err());
        drop(h);
        fs::remove_dir_all(dir)?;
        Ok(())
    }
    #[tokio::test]
    async fn video_poster() -> Result<()> {
        let file = std::env::temp_dir().join(format!("{}.mp4", nonce()));
        let Ok(result) = std::process::Command::new("ffmpeg")
            .args([
                "-loglevel",
                "error",
                "-f",
                "lavfi",
                "-i",
                "color=blue:s=320x240:d=1",
                "-c:v",
                "mpeg4",
            ])
            .arg(&file)
            .status()
        else {
            return Ok(());
        };
        assert!(result.success());
        let poster = local(file.clone()).await;
        fs::remove_file(file)?;
        let jpeg = STANDARD.decode(poster?.as_str().unwrap().split_once(',').unwrap().1)?;
        assert!(
            image::load_from_memory(&jpeg)?
                .to_rgb8()
                .get_pixel(20, 20)
                .0[2]
                > 220
        );
        Ok(())
    }
}
