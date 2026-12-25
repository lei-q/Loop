//! Stage only explicitly selected images for the desktop chat's normal file draft.
use super::*;
use base64::{Engine as _, engine::general_purpose::STANDARD};
use tauri::Manager;

fn stage(dir: PathBuf, images: Vec<String>) -> Result<Vec<String>> {
    use std::fs;
    ensure!(
        !images.is_empty() && images.len() <= 10,
        "每条消息最多 10 个附件"
    );
    fs::create_dir_all(&dir)?;
    for file in fs::read_dir(&dir)?.flatten() {
        if file.file_name().to_string_lossy().starts_with("creative-")
            && file
                .metadata()?
                .modified()?
                .elapsed()
                .is_ok_and(|age| age.as_secs() > 7 * 86400)
        {
            let _ = fs::remove_file(file.path());
        }
    }
    images
        .into_iter()
        .enumerate()
        .map(|(i, data)| {
            ensure!(data.len() <= 3_000_000, "图片过大");
            let bytes = STANDARD.decode(
                data.strip_prefix("data:image/jpeg;base64,")
                    .ok_or_else(|| anyhow::anyhow!("引用需要 JPEG 图片"))?,
            )?;
            let (w, h) = image::ImageReader::with_format(
                std::io::Cursor::new(&bytes),
                image::ImageFormat::Jpeg,
            )
            .into_dimensions()?;
            ensure!(w > 0 && h > 0 && w <= 2048 && h <= 2048, "引用图片尺寸无效");
            let path = dir.join(format!(
                "creative-{:02}-{}.jpg",
                i + 1,
                &cache::key(&data)[..12]
            ));
            fs::write(&path, bytes)?;
            Ok(path.to_string_lossy().into_owned())
        })
        .collect()
}

#[tauri::command]
pub async fn creative_stage(
    app: tauri::AppHandle,
    images: Vec<String>,
) -> Result<Vec<String>, String> {
    let dir = app
        .path()
        .app_cache_dir()
        .map_err(|e| e.to_string())?
        .join("creative-references");
    tokio::task::spawn_blocking(move || stage(dir, images))
        .await
        .map_err(|e| e.to_string())?
        .map_err(|e| e.to_string())
}

#[test]
fn creative_stages_only_jpeg_images() {
    let dir = std::env::temp_dir().join(format!("creative-stage-test-{}", std::process::id()));
    assert!(stage(dir.clone(), vec!["data:image/jpeg;base64,YWJj".into()]).is_err());
    let mut jpeg = Vec::new();
    image::codecs::jpeg::JpegEncoder::new(&mut jpeg)
        .encode_image(&image::RgbImage::new(24, 24))
        .unwrap();
    let data = format!("data:image/jpeg;base64,{}", STANDARD.encode(&jpeg));
    let files = stage(dir.clone(), vec![data]).unwrap();
    assert_eq!(std::fs::read(&files[0]).unwrap(), jpeg);
    std::fs::remove_file(&files[0]).unwrap();
    std::fs::remove_dir(dir).unwrap();
}
