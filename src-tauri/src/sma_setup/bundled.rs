//! Only the desktop's own SMA distribution follows app updates. An imported
//! plugin has a separate approval, even if it uses the same id and version.
use super::binary;
use anyhow::{Context, Result, ensure};
use loop_core::{ext_install, ext_plugin, settings};
use std::{fs, path::Path};

const CATALOG: &str = "sma_script_specs.json";

pub fn remember_removal(path: &Path) -> Result<()> {
    let root = path.with_file_name("sma");
    fs::create_dir_all(&root)?;
    fs::write(root.join("plugin-migrated"), "removed")?;
    Ok(())
}

fn managed(marker: &Path, approval: i64) -> bool {
    match fs::read_to_string(marker) {
        // Older desktops wrote an empty file immediately after approving
        // the bundled copy. A later import invalidates that approval.
        Ok(s) if s.is_empty() => marker
            .metadata()
            .and_then(|m| m.modified())
            .ok()
            .and_then(|t| t.duration_since(std::time::UNIX_EPOCH).ok())
            .is_some_and(|t| (0..=5000).contains(&(t.as_millis() as i128 - approval as i128))),
        Ok(s) => s.parse::<i64>() == Ok(approval),
        Err(_) => false,
    }
}

fn validate(src: &Path) -> Result<()> {
    let manifest = ext_plugin::read_plugin(src).context("SMA 插件清单缺失")?;
    ensure!(
        manifest.id == "sma" && manifest.servers.len() == 1 && manifest.hooks.is_empty(),
        "SMA 插件清单无效"
    );
    ensure!(src.join(binary()).is_file(), "缺少随 LOOP 分发的 SMA 程序");
    ensure!(
        fs::read(src.join(CATALOG))?
            == include_bytes!("../../../sma-mcp/plugin/sma_script_specs.json"),
        "内置 SMA 脚本清单与 LOOP 版本不符"
    );
    Ok(())
}

fn matches_bundle(src: &Path, dest: &Path) -> Result<bool> {
    for entry in walkdir::WalkDir::new(src) {
        let entry = entry?;
        if entry.file_type().is_file() {
            let target = dest.join(entry.path().strip_prefix(src)?);
            if !target.is_file() || fs::read(target)? != fs::read(entry.path())? {
                return Ok(false);
            }
        }
    }
    Ok(true)
}

fn refresh(src: &Path, dest: &Path) -> Result<()> {
    // Stage first, including on Windows where another process can hold the
    // executable open. Keep all existing switches and the original approval.
    let staging = dest.with_file_name(format!(".sma-next-{}", rand::random::<u64>()));
    let backup = dest.with_file_name(format!(".sma-old-{}", rand::random::<u64>()));
    let swap = || -> Result<()> {
        ext_install::copy_dir_limited(src, &staging)?;
        validate(&staging)?;
        fs::rename(dest, &backup)?;
        if let Err(e) = fs::rename(&staging, dest) {
            fs::rename(&backup, dest)?;
            return Err(e.into());
        }
        let _ = fs::remove_dir_all(&backup);
        Ok(())
    };
    let result = swap();
    if result.is_err() {
        let _ = fs::remove_dir_all(staging);
    }
    result
}

/// Return whether the plugin may start. Explicit install overrides removal
/// only, never a disabled switch or an outstanding approval.
pub fn prepare(path: &Path, src: &Path, explicit: bool) -> Result<bool> {
    let dest = ext_plugin::plugins_dir(path)?.join("sma");
    let marker = path.with_file_name("sma").join("plugin-migrated");
    let settings = settings::load(path)?;
    let state = settings.extra.get("plugins").and_then(|v| v.get("sma"));
    if !dest.try_exists()? && state.is_none() {
        if !explicit && marker.try_exists()? {
            return Ok(false);
        }
        validate(src)?;
        fs::create_dir_all(marker.parent().unwrap())?;
        ext_plugin::install_dir(path, src, false)?;
        ext_plugin::approve(path, "sma")?;
        let approved = &settings::load(path)?.extra["plugins"]["sma"]["approvedAt"];
        fs::write(marker, approved.to_string())?;
        return Ok(true);
    }
    let Some(approval) = state
        .filter(|s| s["enabled"] == true)
        .and_then(|s| s["approvedAt"].as_i64())
    else {
        return Ok(false);
    };
    if managed(&marker, approval) {
        validate(src)?;
        if !dest.try_exists()? {
            // An interrupted directory swap can leave only the approval.
            ext_install::copy_dir_limited(src, &dest)?;
        } else if !matches_bundle(src, &dest)? {
            refresh(src, &dest)?;
            log::info!("已同步随 LOOP 分发的 SMA 插件");
        }
        if marker.metadata()?.len() == 0 {
            fs::write(marker, approval.to_string())?;
        }
    }
    ensure!(
        dest.join(binary()).is_file(),
        "SMA 插件程序缺失，请在插件设置中重新安装"
    );
    Ok(true)
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::path::PathBuf;

    // A real manifest and catalog, with a harmless stand-in for the platform binary.
    fn fixture() -> Result<(PathBuf, PathBuf, PathBuf)> {
        let home = std::env::temp_dir().join(format!("loop-sma-install-{}", rand::random::<u64>()));
        let path = home.join("settings.json");
        let src = home.join("resources/sma");
        let assets = Path::new(env!("CARGO_MANIFEST_DIR")).join("../sma-mcp/plugin");
        fs::create_dir_all(src.join(".claude-plugin"))?;
        for file in [".claude-plugin/plugin.json", ".mcp.json", CATALOG] {
            fs::copy(assets.join(file), src.join(file))?;
        }
        fs::write(src.join(binary()), b"first")?;
        settings::load_or_migrate(&path, &[])?;
        Ok((home, path, src))
    }

    #[test]
    fn install_once_refresh_and_respect_switches() -> Result<()> {
        let (home, path, src) = fixture()?;
        let dest = home.join("plugins/sma");
        assert!(prepare(&path, &src, false)?);
        let marker = home.join("sma/plugin-migrated");
        let approval = fs::read_to_string(&marker)?;
        assert!(managed(&marker, approval.parse()?));
        ext_plugin::set_chat(&path, "sma", false)?;
        ext_plugin::set_errand(&path, "sma", true)?;
        let before = fs::read(&path)?;
        // Simulate the old empty migration marker and an obsolete catalog.
        fs::write(&marker, [])?;
        fs::write(dest.join(CATALOG), b"[]")?;
        assert!(prepare(&path, &src, false)?);
        assert!(matches_bundle(&src, &dest)?);
        assert_eq!(fs::read_to_string(&marker)?, approval);
        assert_eq!(fs::read(&path)?, before);
        let catalog = dest.join(CATALOG);
        loop_core::sma::load_catalog(&catalog)?;
        loop_core::sma::load_catalog(&catalog)?;
        fs::write(src.join(binary()), b"second")?;
        ext_plugin::set_enabled(&path, "sma", false)?;
        assert!(!prepare(&path, &src, false)?);
        assert_eq!(fs::read(dest.join(binary()))?, b"first");
        ext_plugin::set_enabled(&path, "sma", true)?;
        assert!(prepare(&path, &src, false)?);
        assert_eq!(fs::read(dest.join(binary()))?, b"second");
        remember_removal(&path)?;
        ext_plugin::remove(&path, "sma")?;
        assert!(!prepare(&path, &src, false)?);
        assert!(!dest.exists());
        assert!(prepare(&path, &src, true)?);
        fs::remove_dir_all(home)?;
        Ok(())
    }

    #[test]
    fn failed_update_preserves_copy_and_import_requires_approval() -> Result<()> {
        let (home, path, src) = fixture()?;
        assert!(prepare(&path, &src, false)?);
        let dest = home.join("plugins/sma");
        fs::write(src.join(CATALOG), b"[]")?;
        assert!(prepare(&path, &src, false).is_err());
        assert_ne!(fs::read(dest.join(CATALOG))?, b"[]");
        ext_plugin::install_dir(&path, &src, true)?;
        assert!(!prepare(&path, &src, false)?);
        assert!(!prepare(&path, &src, true)?);
        fs::write(home.join("sma/plugin-migrated"), "1")?;
        ext_plugin::approve(&path, "sma")?;
        fs::write(src.join(binary()), b"new")?;
        assert!(prepare(&path, &src, false)?);
        assert_eq!(fs::read(dest.join(binary()))?, b"first");
        assert!(loop_core::sma::load_catalog(&dest.join(CATALOG)).is_err());
        fs::remove_dir_all(home)?;
        Ok(())
    }
}
