//! Write chunks to a new file picked by the user. The webview cannot supply a path.
use std::{
    fs::{File, OpenOptions},
    io::Write,
    path::PathBuf,
    sync::Mutex,
};
use tauri::{
    State,
    ipc::{InvokeBody, Request},
};
use tauri_plugin_dialog::DialogExt;

#[derive(Default)]
pub struct RecordingSave(Mutex<Option<Output>>);

struct Output {
    file: Option<File>,
    path: PathBuf,
    remaining: u64,
}

impl Drop for Output {
    fn drop(&mut self) {
        if let Some(file) = self.file.take() {
            drop(file);
            let _ = std::fs::remove_file(&self.path);
        }
    }
}

#[tauri::command]
pub async fn recording_save(
    app: tauri::AppHandle,
    state: State<'_, RecordingSave>,
    name: String,
    size: u64,
    mp4: bool,
) -> Result<bool, String> {
    let ext = if mp4 { "mp4" } else { "webm" };
    let name: String = name
        .chars()
        .filter(|c| c.is_alphanumeric() || " -_".contains(*c))
        .take(80)
        .collect();
    let Some(target) = app
        .dialog()
        .file()
        .add_filter(ext, &[ext])
        .set_file_name(format!("{name}.{ext}"))
        .blocking_save_file()
    else {
        return Ok(false);
    };
    let path = target
        .into_path()
        .map_err(|e| e.to_string())?
        .with_extension(ext);
    state.begin(path, size)?;
    Ok(true)
}

impl RecordingSave {
    fn begin(&self, path: PathBuf, size: u64) -> Result<(), String> {
        let mut dest = self.0.lock().unwrap();
        if dest.is_some() {
            return Err("已有视频正在保存".into());
        }
        let file = OpenOptions::new()
            .write(true)
            .create_new(true)
            .open(&path)
            .map_err(|e| {
                if e.kind() == std::io::ErrorKind::AlreadyExists {
                    "文件已存在，请另选文件名".into()
                } else {
                    e.to_string()
                }
            })?;
        *dest = Some(Output {
            file: Some(file),
            path,
            remaining: size,
        });
        Ok(())
    }
    fn append(&self, bytes: &[u8]) -> Result<(), String> {
        let mut guard = self.0.lock().unwrap();
        let out = guard.as_mut().ok_or("尚未选择保存位置")?;
        let remaining = out
            .remaining
            .checked_sub(bytes.len() as u64)
            .ok_or("视频长度异常")?;
        out.file
            .as_mut()
            .unwrap()
            .write_all(bytes)
            .map_err(|e| e.to_string())?;
        out.remaining = remaining;
        Ok(())
    }
    fn finish(&self, commit: bool) -> Result<String, String> {
        let mut out = self.0.lock().unwrap().take().ok_or("没有待保存的视频")?;
        if !commit {
            return Ok(String::new());
        }
        if out.remaining != 0 {
            return Err("视频数据不完整".into());
        }
        out.file
            .as_ref()
            .unwrap()
            .sync_all()
            .map_err(|e| e.to_string())?;
        out.file.take();
        Ok(out.path.display().to_string())
    }
}

#[tauri::command]
pub async fn recording_chunk(
    state: State<'_, RecordingSave>,
    request: Request<'_>,
) -> Result<(), String> {
    let InvokeBody::Raw(bytes) = request.body() else {
        return Err("缺少视频数据".into());
    };
    state.append(bytes)
}

#[tauri::command]
pub async fn recording_finish(
    state: State<'_, RecordingSave>,
    commit: bool,
) -> Result<String, String> {
    state.finish(commit)
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn recording_output_is_complete_or_removed() {
        let path = std::env::temp_dir().join(format!("loop-record-{}.mp4", rand::random::<u64>()));
        let save = RecordingSave::default();
        assert!(save.append(&[0]).is_err());
        save.begin(path.clone(), 3).unwrap();
        assert!(save.append(&[1, 2, 3, 4]).is_err());
        save.append(&[1, 2]).unwrap();
        assert!(save.finish(true).is_err());
        assert!(!path.exists());
        save.begin(path.clone(), 1).unwrap();
        save.append(&[0]).unwrap();
        save.finish(false).unwrap();
        assert!(!path.exists());
        save.begin(path.clone(), 3).unwrap();
        save.append(&[1]).unwrap();
        save.append(&[2, 3]).unwrap();
        save.finish(true).unwrap();
        assert!(save.begin(path.clone(), 1).is_err());
        assert_eq!(std::fs::read(&path).unwrap(), [1, 2, 3]);
        std::fs::remove_file(path).unwrap();
    }
}
