//! A single unused process may overlap dictation. It receives no handshake,
//! credentials, account or screen until claimed by a task for this device.
use super::engine_command;
use anyhow::Result;
use std::path::{Path, PathBuf};
use std::process::Stdio;
use std::sync::Mutex;
use std::time::{Duration, Instant};
use tokio::process::Child;

struct IdleEngine {
    root: PathBuf,
    serial: String,
    created: Instant,
    child: Child,
}

static IDLE: Mutex<Option<IdleEngine>> = Mutex::new(None);
const TTL: Duration = Duration::from_secs(12);

pub(super) fn spawn(root: &Path) -> Result<Child> {
    Ok(engine_command(root)?
        .current_dir(root)
        .stdin(Stdio::piped())
        .stdout(Stdio::piped())
        .stderr(Stdio::inherit())
        .kill_on_drop(true)
        .spawn()?)
}

pub fn prewarm(root: &Path, serial: &str) -> Result<()> {
    let mut idle = IDLE.lock().unwrap();
    if idle.as_ref().is_some_and(|slot| {
        slot.root == root && slot.serial == serial && slot.created.elapsed() < TTL
    }) {
        return Ok(());
    }
    let created = Instant::now();
    *idle = Some(IdleEngine {
        root: root.into(),
        serial: serial.into(),
        created,
        child: spawn(root)?,
    });
    tokio::spawn(async move {
        tokio::time::sleep(TTL).await;
        let mut idle = IDLE.lock().unwrap();
        if idle.as_ref().is_some_and(|slot| slot.created == created) {
            idle.take();
        }
    });
    Ok(())
}

pub(super) fn take(root: &Path, serial: &str) -> Option<Child> {
    let mut idle = IDLE.lock().unwrap();
    let slot = idle.as_mut()?;
    if slot.root != root || slot.serial != serial {
        return None;
    }
    let mut slot = idle.take()?;
    if slot.created.elapsed() >= TTL || slot.child.try_wait().ok()?.is_some() {
        return None;
    }
    Some(slot.child)
}
