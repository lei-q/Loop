//! Native staging for the share sheet and incremental saves. The webview only names opaque ids.
use anyhow::{Context, Result, ensure};
use base64::{Engine as _, engine::general_purpose::STANDARD};
use serde_json::{Value, json};
use std::{
    fs,
    io::{Read, Seek, SeekFrom, Write},
    path::{Path, PathBuf},
};
use tauri::{AppHandle, Manager};

#[path = "../../../shared/file_manifest.rs"]
mod file_manifest;

fn key(s: &str) -> Result<&str> {
    ensure!(
        s.len() == 32 && s.bytes().all(|b| b.is_ascii_hexdigit()),
        "无效标识"
    );
    Ok(s)
}
fn name(s: &str) -> Result<&str> {
    ensure!(
        !s.starts_with('.')
            && !s.contains(['/', '\\', ':'])
            && !s.is_empty()
            && !s.chars().any(char::is_control),
        "文件名不可用"
    );
    Ok(s)
}
fn entry(dir: &Path) -> Result<PathBuf> {
    ensure!(fs::symlink_metadata(dir)?.is_dir(), "无效目录");
    for item in fs::read_dir(dir)? {
        let f = item?;
        if f.file_type()?.is_file() {
            return Ok(f.path());
        }
    }
    anyhow::bail!("找不到文件")
}
fn local(app: &AppHandle, op: &str, v: &Value) -> Result<Value> {
    let root = app.path().app_data_dir()?;
    let share = root.join("loop-shared");
    let downloads = root.join("loop-downloads");
    if matches!(op, "library" | "cover" | "stage") {
        if op == "stage" {
            key(v["id"].as_str().context("文件标识")?)?;
        }
        #[cfg(target_os = "android")]
        return app
            .state::<tauri::plugin::PluginHandle<tauri::Wry>>()
            .run_mobile_plugin::<Value>(op, v)
            .map_err(|e| anyhow::anyhow!(e.to_string()));
        #[cfg(target_os = "ios")]
        {
            let dir = root.join("loop-native");
            fs::create_dir_all(&dir)?;
            let request = std::ffi::CString::new(serde_json::to_string(
                &json!({"op":op,"dir":dir,"key":v["key"],"id":v["id"]}),
            )?)?;
            let ptr = unsafe { loop_gallery(request.as_ptr()) };
            ensure!(!ptr.is_null(), "无法打开相册");
            let result =
                unsafe { serde_json::from_slice(std::ffi::CStr::from_ptr(ptr).to_bytes()) };
            unsafe { loop_gallery_free(ptr) };
            let value: Value = result?;
            ensure!(!value.is_null(), "无法读取相册");
            return Ok(value);
        }
        #[cfg(not(any(target_os = "ios", target_os = "android")))]
        anyhow::bail!("请在手机端打开");
    }
    if op == "list" {
        fs::create_dir_all(&share)?;
        #[cfg(target_os = "ios")]
        import_ios(app, &share)?;
        let mut list = vec![];
        for dir in fs::read_dir(share)?.flatten() {
            let id = dir.file_name().to_string_lossy().to_string();
            if key(&id).is_err() {
                continue;
            }
            if let Ok(p) = entry(&dir.path()) {
                list.push(json!({"id":id,"name":p.file_name().unwrap().to_string_lossy(),"size":fs::metadata(&p)?.len()}));
            }
        }
        return Ok(json!(list));
    }
    let id = key(v["id"].as_str().context("文件标识")?)?;
    let offset = || v["offset"].as_u64().context("进度错误");
    if matches!(op, "read" | "discard" | "preview") {
        let dir = if v["library"] == true {
            root.join("loop-native").join(id)
        } else {
            share.join(id)
        };
        let path = entry(&dir)?;
        if op == "preview" {
            let extension = path
                .extension()
                .and_then(|s| s.to_str())
                .unwrap_or_default()
                .to_ascii_lowercase();
            ensure!(
                matches!(
                    extension.as_str(),
                    "png"
                        | "jpeg"
                        | "jpg"
                        | "gif"
                        | "webp"
                        | "avif"
                        | "bmp"
                        | "heic"
                        | "heif"
                        | "mp4"
                        | "webm"
                        | "mov"
                        | "mkv"
                        | "m4v"
                        | "3gp"
                ),
                "无法预览"
            );
            app.asset_protocol_scope().allow_file(&path)?;
            return Ok(json!(path));
        }
        if op == "discard" {
            fs::remove_file(path)?;
            fs::remove_dir(dir)?;
            return Ok(Value::Null);
        }
        let mut f = fs::File::open(path)?;
        f.seek(SeekFrom::Start(offset()?))?;
        let mut bytes = vec![];
        f.take(262144).read_to_end(&mut bytes)?;
        return Ok(json!(STANDARD.encode(bytes)));
    }
    fs::create_dir_all(&downloads)?;
    let path = downloads.join(id);
    let mut f = fs::OpenOptions::new()
        .create(true)
        .append(true)
        .open(&path)?;
    let len = f.metadata()?.len();
    match op {
        "offset" => Ok(json!(len)),
        "append" => {
            ensure!(offset()? == len, "偏移量错误");
            let bytes = STANDARD.decode(v["data"].as_str().context("分块")?)?;
            ensure!(bytes.len() <= 262144, "分块过大");
            if let Err(e) = f.write_all(&bytes) {
                f.set_len(len)?;
                return Err(e.into());
            }
            Ok(json!(len + bytes.len() as u64))
        }
        "save" => {
            ensure!(Some(len) == v["size"].as_u64(), "尚未完成");
            f.sync_all()?;
            drop(f);
            if let Some(d) = v["digest"].as_str().filter(|d| !d.is_empty()) {
                if file_manifest::manifest(&path)? != d {
                    fs::remove_file(&path)?;
                    anyhow::bail!("文件校验失败，请重新接收");
                }
            }
            let filename = name(v["name"].as_str().context("文件名")?)?;
            #[cfg(target_os = "android")]
            app.state::<tauri::plugin::PluginHandle<tauri::Wry>>()
                .run_mobile_plugin::<()>("publish", json!({"id":id,"name":filename}))
                .map_err(|e| anyhow::anyhow!(e.to_string()))?;
            #[cfg(target_os = "ios")]
            if save_photo(&path, filename)? {
                fs::remove_file(path)?;
                return Ok(json!("相册"));
            }
            #[cfg(not(target_os = "android"))]
            {
                let dir = app.path().document_dir()?.join("Loop");
                fs::create_dir_all(&dir)?;
                let mut dest = dir.join(filename);
                if dest.exists() {
                    dest = dir.join(format!("{}-{filename}", &id[..8]));
                }
                let mut out = fs::File::create_new(&dest)?;
                std::io::copy(&mut fs::File::open(&path)?, &mut out)?;
                out.sync_all()?;
            }
            fs::remove_file(path)?;
            Ok(Value::Null)
        }
        _ => anyhow::bail!("无效操作"),
    }
}

#[cfg(target_os = "ios")]
fn import_ios(app: &AppHandle, dir: &Path) -> Result<()> {
    let target = std::ffi::CString::new(dir.to_string_lossy().as_bytes())?;
    // The native call consumes the path synchronously.
    unsafe {
        loop_import_shared(target.as_ptr());
    }
    // iOS delivers Open In copies to the sandbox Inbox. Never scan other Documents.
    let inbox = app.path().document_dir()?.join("Inbox");
    if let Ok(entries) = fs::read_dir(inbox) {
        for item in entries.flatten() {
            if !item.file_type()?.is_file() {
                continue;
            }
            let stage = dir.join(format!("{:032x}", rand::random::<u128>()));
            fs::create_dir(&stage)?;
            fs::rename(item.path(), stage.join(item.file_name()))?;
        }
    }
    Ok(())
}

#[tauri::command]
pub async fn mobile_files(app: AppHandle, op: String, data: Value) -> Result<Value, String> {
    tauri::async_runtime::spawn_blocking(move || local(&app, &op, &data).map_err(|e| e.to_string()))
        .await
        .map_err(|e| e.to_string())?
}
#[cfg(test)]
mod tests {
    #[test]
    fn rejects_paths() {
        assert!(super::key("../shared").is_err());
        assert!(super::name("a/b").is_err());
        assert!(super::name("头像.jpg").is_ok());
    }
}

#[cfg(target_os = "ios")]
unsafe extern "C" {
    fn loop_gallery(request: *const std::ffi::c_char) -> *mut std::ffi::c_char;
    fn loop_gallery_free(p: *mut std::ffi::c_char);
    fn loop_import_shared(dir: *const std::ffi::c_char);
    fn loop_save_photo(
        path: *const std::ffi::c_char,
        name: *const std::ffi::c_char,
        video: i32,
    ) -> i32;
}
#[cfg(target_os = "ios")]
fn save_photo(path: &Path, name: &str) -> Result<bool> {
    let video = match name
        .rsplit('.')
        .next()
        .unwrap_or("")
        .to_ascii_lowercase()
        .as_str()
    {
        "mp4" | "mov" | "m4v" => 1,
        "jpg" | "jpeg" | "heic" | "heif" | "png" | "gif" => 0,
        _ => return Ok(false),
    };
    let src = std::ffi::CString::new(path.to_string_lossy().as_bytes())?;
    let filename = std::ffi::CString::new(name)?;
    Ok(unsafe { loop_save_photo(src.as_ptr(), filename.as_ptr(), video) } == 1)
}
