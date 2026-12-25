//! 检测和安装只运行宿主构造的命令。不要向前端返回 pip/npm 原始日志（可能含私有源凭据）。
use std::{
    path::{Path, PathBuf},
    process::Stdio,
    time::Duration,
};
use tokio::{io::AsyncReadExt, process::Command};
use tokio_util::sync::CancellationToken;

pub(super) fn command(exe: &Path, node: Option<&Path>) -> Command {
    let mut cmd = Command::new(exe);
    if let Some(bin) = node.and_then(Path::parent) {
        let path = std::env::var_os("PATH").unwrap_or_default();
        let dirs = std::iter::once(bin.to_owned()).chain(std::env::split_paths(&path));
        if let Ok(path) = std::env::join_paths(dirs) {
            cmd.env("PATH", path);
        }
    }
    // 避免项目目录的依赖、npm 配置以及 Python 用户环境改变探测结果。
    cmd.current_dir(std::env::temp_dir())
        .env_remove("NODE_OPTIONS")
        .env_remove("NODE_PATH")
        .env_remove("PYTHONPATH")
        .env_remove("PYTHONHOME")
        .env_remove("PIP_TARGET")
        .env_remove("PIP_PREFIX")
        .env_remove("PIP_USER")
        .env_remove("NPM_CONFIG_PREFIX")
        .env("PIP_DISABLE_PIP_VERSION_CHECK", "1")
        .env("NO_COLOR", "1")
        .env("npm_config_update_notifier", "false")
        .env("npm_config_fund", "false")
        .env("npm_config_audit", "false")
        .env("npm_config_prefer_offline", "true")
        .stdin(Stdio::null())
        .kill_on_drop(true);
    #[cfg(windows)]
    cmd.creation_flags(0x0800_0000);
    #[cfg(unix)]
    cmd.process_group(0);
    cmd
}

pub(super) async fn probe(cmd: &mut Command, cancel: &CancellationToken) -> Option<String> {
    run(cmd, 20, cancel, true).await.ok()
}

pub(super) async fn install(cmd: &mut Command, cancel: &CancellationToken) -> Result<(), String> {
    run(cmd, 3600, cancel, false).await.map(|_| ())
}

async fn run(
    cmd: &mut Command,
    seconds: u64,
    cancel: &CancellationToken,
    capture: bool,
) -> Result<String, String> {
    if cancel.is_cancelled() {
        return Err("已取消".into());
    }
    cmd.stderr(Stdio::null()).stdout(if capture {
        Stdio::piped()
    } else {
        Stdio::null()
    });
    let mut child = cmd.spawn().map_err(|e| format!("无法启动程序：{e}"))?;
    let mut output = Vec::new();
    let mut stdout = child.stdout.take();
    let wait = async {
        if let Some(stream) = stdout.take() {
            stream.take(256 * 1024).read_to_end(&mut output).await?;
        }
        child.wait().await
    };
    let error = tokio::select! {
        _ = cancel.cancelled() => "已取消",
        _ = tokio::time::sleep(Duration::from_secs(seconds)) => "运行超时",
        result = wait => {
            let status = result.map_err(|e|e.to_string())?;
            return if status.success() { Ok(String::from_utf8_lossy(&output).trim().to_owned()) }
            else { Err(format!("命令未成功（{status}）")) };
        }
    };
    // npm 和 pip 可能还有后代进程，先结束本次启动的进程树。
    terminate(&mut child).await;
    Err(error.into())
}

pub(crate) async fn terminate(child: &mut tokio::process::Child) {
    if let Some(pid) = child.id() {
        #[cfg(unix)]
        let _ = Command::new("/bin/kill")
            .args(["-KILL", "--", &format!("-{pid}")])
            .status()
            .await;
        #[cfg(windows)]
        let _ = Command::new("taskkill.exe")
            .creation_flags(0x0800_0000)
            .args(["/PID", &pid.to_string(), "/T", "/F"])
            // stdout belongs exclusively to the MCP JSON-RPC stream.
            .stdout(Stdio::null())
            .stderr(Stdio::null())
            .status()
            .await;
    }
    let _ = child.kill().await;
}

pub(super) fn home() -> Option<PathBuf> {
    std::env::var_os(if cfg!(windows) { "USERPROFILE" } else { "HOME" }).map(PathBuf::from)
}

pub(super) fn candidates(name: &str, preferred: Option<&Path>) -> Vec<PathBuf> {
    let mut dirs = vec![];
    if let Some(dir) = preferred {
        dirs.push(dir.to_owned());
    }
    if let Some(path) = std::env::var_os("PATH") {
        dirs.extend(std::env::split_paths(&path));
    }
    dirs.extend(["/opt/homebrew/bin", "/usr/local/bin", "/usr/bin"].map(PathBuf::from));
    if let Some(h) = home() {
        dirs.extend([
            h.join(".local/bin"),
            h.join(".pyenv/shims"),
            h.join(".volta/bin"),
        ]);
        if matches!(name, "node" | "npm" | "appium") {
            let mut versions: Vec<_> = std::fs::read_dir(h.join(".nvm/versions/node"))
                .into_iter()
                .flatten()
                .flatten()
                .map(|e| e.path().join("bin"))
                .collect();
            versions.sort();
            dirs.extend(versions.into_iter().rev());
        }
    }
    #[cfg(windows)]
    for (key, sub) in [
        ("ProgramFiles", "nodejs"),
        ("APPDATA", "npm"),
        ("LOCALAPPDATA", "Programs/Python/Python312"),
        ("LOCALAPPDATA", "Programs/Python/Python313"),
        ("LOCALAPPDATA", "Programs/Python/Python314"),
    ] {
        if let Some(dir) = std::env::var_os(key) {
            dirs.push(PathBuf::from(dir).join(sub));
        }
    }
    let names: &[&str] = match name {
        "python" if cfg!(windows) => &["python.exe", "python3.exe"],
        "python" => &[
            "python3.12",
            "python3.13",
            "python3.14",
            "python3",
            "python",
        ],
        "npm" if cfg!(windows) => &["npm.cmd"],
        "appium" if cfg!(windows) => &["appium.cmd"],
        "node" if cfg!(windows) => &["node.exe"],
        "java" if cfg!(windows) => &["java.exe"],
        _ => &[name],
    };
    let mut out = vec![];
    for n in names {
        for dir in &dirs {
            let path = dir.join(n);
            if !path.is_absolute() || out.contains(&path) || !path.is_file() {
                continue;
            }
            // 不触发 Windows 商店、macOS 命令行工具的系统安装弹窗。
            if (cfg!(windows) && dir.ends_with("WindowsApps"))
                || (cfg!(target_os = "macos") && path == Path::new("/usr/bin/python3"))
            {
                continue;
            }
            out.push(path);
        }
    }
    out
}
