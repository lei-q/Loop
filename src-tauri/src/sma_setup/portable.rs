//! 固定官方归档及校验值。Windows ARM64 用 x64 运行时以兼容 Python 二进制依赖。
use super::{environment::Environment, process};
use sha2::{Digest, Sha256};
use std::{
    fs,
    path::{Path, PathBuf},
    time::Duration,
};
use tokio::io::AsyncWriteExt;

fn archive(key: &str) -> Result<(&'static str, &'static str), String> {
    let mac = cfg!(target_os = "macos");
    if !mac && !cfg!(windows) {
        return Err("当前平台不支持自动下载运行时".into());
    }
    Ok(match (key, mac, mac && cfg!(target_arch = "aarch64")) {
        ("python", true, true) => (
            "https://github.com/astral-sh/python-build-standalone/releases/download/20250818/cpython-3.12.11%2B20250818-aarch64-apple-darwin-install_only_stripped.tar.gz",
            "bbf0c85d09a8173e50d18a0198f14d1de91eab17a593ccf9445f214fb0555547",
        ),
        ("node", true, true) => (
            "https://nodejs.org/dist/v24.12.0/node-v24.12.0-darwin-arm64.tar.gz",
            "319f221adc5e44ff0ed57e8a441b2284f02b8dc6fc87b8eb92a6a93643fd8080",
        ),
        ("java", true, true) => (
            "https://github.com/adoptium/temurin17-binaries/releases/download/jdk-17.0.21.1%2B2/OpenJDK17U-jdk_aarch64_mac_hotspot_17.0.21.1_2.tar.gz",
            "2a88ccb044a8fb00957be93245da6357c11b55717511509d147cbcc5d93b2109",
        ),
        ("python", true, false) => (
            "https://github.com/astral-sh/python-build-standalone/releases/download/20250818/cpython-3.12.11%2B20250818-x86_64-apple-darwin-install_only_stripped.tar.gz",
            "296af6b9dd16f16dca2503a9a1cfc8593e4cd79ed19ee20cb2557da0912cf6b2",
        ),
        ("node", true, false) => (
            "https://nodejs.org/dist/v24.12.0/node-v24.12.0-darwin-x64.tar.gz",
            "b82ea4c62fd08e250cab59d625e75d77cc5b0a3d60c6698ebee4545c88a169c5",
        ),
        ("java", true, false) => (
            "https://github.com/adoptium/temurin17-binaries/releases/download/jdk-17.0.21.1%2B2/OpenJDK17U-jdk_x64_mac_hotspot_17.0.21.1_2.tar.gz",
            "63a1469b52a8063a9f70e539f815093f3a33ef71e6f901b5f43545dbe4e72858",
        ),
        ("python", false, false) => (
            "https://github.com/astral-sh/python-build-standalone/releases/download/20250818/cpython-3.12.11%2B20250818-x86_64-pc-windows-msvc-install_only_stripped.tar.gz",
            "9624883ba5ad269282028e17db800f7ddfa8f57007742a868c2acab0eb3c91c2",
        ),
        ("node", false, false) => (
            "https://nodejs.org/dist/v24.12.0/node-v24.12.0-win-x64.zip",
            "9c125f61ae947b52e779095830f9cac267846a043ef7192183c84016aaad2812",
        ),
        ("java", false, false) => (
            "https://github.com/adoptium/temurin17-binaries/releases/download/jdk-17.0.21.1%2B2/OpenJDK17U-jdk_x64_windows_hotspot_17.0.21.1_2.zip",
            "eafba0944f777abdc74d5aad16049c9b5a1275b6ce99e2939ba9f7f3e6f08c87",
        ),
        _ => return Err("未知运行时".into()),
    })
}

impl Environment {
    pub(super) fn portable(&self, key: &str) -> PathBuf {
        let path = match key {
            "python" if cfg!(windows) => "python.exe",
            "python" => "bin/python3.12",
            "node" if cfg!(windows) => "node.exe",
            "node" => "bin/node",
            "java" if cfg!(windows) => "bin/java.exe",
            "java" => "Contents/Home/bin/java",
            _ => unreachable!(),
        };
        self.root.join("runtime").join(key).join(path)
    }

    pub(super) async fn provision(&self, key: &str) -> Result<(), String> {
        let (url, sha) = archive(key)?;
        let base = self.root.join("runtime");
        let staging = base.join(format!("{key}.next"));
        if staging.exists() {
            fs::remove_dir_all(&staging).map_err(|e| e.to_string())?;
        }
        fs::create_dir_all(&staging).map_err(|e| e.to_string())?;
        let result = tokio::select! {
            _ = self.cancel.cancelled() => Err("已取消".to_owned()),
            r = download_with_fallback(key, url, sha, &staging) => r.map_err(|e| e.to_string()),
        };
        let result = match result {
            Ok(file) => self
                .extract(&file, &staging, &base.join(key))
                .await
                .map_err(|e| e.to_string()),
            Err(e) => Err(e),
        };
        let _ = fs::remove_dir_all(staging);
        result
    }

    async fn extract(&self, file: &Path, staging: &Path, target: &Path) -> anyhow::Result<()> {
        let unpacked = staging.join("unpacked");
        fs::create_dir(&unpacked)?;
        #[cfg(windows)]
        let tar = PathBuf::from(std::env::var_os("SystemRoot").unwrap_or_default())
            .join("System32/tar.exe");
        #[cfg(not(windows))]
        let tar = PathBuf::from("/usr/bin/tar");
        process::install(
            process::command(&tar, None)
                .arg("-xf")
                .arg(file)
                .arg("-C")
                .arg(&unpacked),
            &self.cancel,
        )
        .await
        .map_err(anyhow::Error::msg)?;
        let mut dirs = fs::read_dir(unpacked)?;
        let dir = dirs
            .next()
            .ok_or_else(|| anyhow::anyhow!("运行时归档为空"))??
            .path();
        anyhow::ensure!(dir.is_dir() && dirs.next().is_none(), "运行时归档目录异常");
        let old = staging.join("previous");
        if target.exists() {
            fs::rename(target, &old)?;
        }
        if let Err(e) = fs::rename(dir, target) {
            if old.exists() {
                fs::rename(old, target)?;
            }
            return Err(e.into());
        }
        Ok(())
    }
}

async fn download_with_fallback(
    key: &str,
    url: &str,
    sha: &str,
    staging: &Path,
) -> anyhow::Result<PathBuf> {
    let mirror = match key {
        "node" => url.replace("nodejs.org/dist", "npmmirror.com/mirrors/node"),
        "java" => {
            let platform = if cfg!(windows) {
                "x64/windows"
            } else if cfg!(target_arch = "aarch64") {
                "aarch64/mac"
            } else {
                "x64/mac"
            };
            let file = url.rsplit('/').next().unwrap();
            format!("https://mirrors.tuna.tsinghua.edu.cn/Adoptium/17/jdk/{platform}/{file}")
        }
        _ => format!("https://gh-proxy.com/{url}"),
    };
    let (first, fallback) = if chrono::Local::now().offset().local_minus_utc() == 8 * 3600 {
        (mirror.as_str(), url)
    } else {
        (url, mirror.as_str())
    };
    match download(first, sha, staging).await {
        Ok(path) => Ok(path),
        Err(e) => {
            log::warn!("{key} 下载失败，尝试备用源：{e}");
            download(fallback, sha, staging).await
        }
    }
}

async fn download(url: &str, sha: &str, staging: &Path) -> anyhow::Result<PathBuf> {
    let _ = rustls::crypto::ring::default_provider().install_default();
    let mut response = reqwest::Client::builder()
        .connect_timeout(Duration::from_secs(15))
        .read_timeout(Duration::from_secs(45))
        .timeout(Duration::from_secs(3600))
        .build()?
        .get(url)
        .send()
        .await?
        .error_for_status()?;
    let path = staging.join("archive");
    let mut file = tokio::fs::File::create(&path).await?;
    let mut digest = Sha256::new();
    let mut total = 0;
    while let Some(chunk) = response.chunk().await? {
        total += chunk.len();
        anyhow::ensure!(total <= 350 * 1024 * 1024, "运行时归档过大");
        digest.update(&chunk);
        file.write_all(&chunk).await?;
    }
    file.flush().await?;
    anyhow::ensure!(
        format!("{:x}", digest.finalize()) == sha,
        "运行时归档校验失败"
    );
    Ok(path)
}
