//! Keep this computer from going to sleep while phones depend on it (doc/MOBILE.md §8).
//!
//! A sleeping computer drops the relay connection: the phone sees「电脑离线」and scheduled work is
//! missed. So while the relay is configured and at least one phone is paired, Loop asks the system
//! not to idle-sleep. The display may still turn off, and **closing a laptop's lid still puts it to
//! sleep** (macOS lets a lid-closed Mac stay awake only with a power adapter and an external display).
//!
//! macOS: `caffeinate -i -s -w <our pid>` as a child (idle-sleep and, on AC power, system-sleep
//! assertions; it ends by itself if we do). Windows: `SetThreadExecutionState` from a thread that
//! stays alive. Elsewhere: nothing (reported as unsupported).

use std::sync::Mutex;

/// Holds the "stay awake" request; dropping it lets the computer sleep again.
pub struct Guard(Inner);

#[cfg(target_os = "macos")]
struct Inner(std::process::Child);
#[cfg(target_os = "macos")]
impl Drop for Guard {
    fn drop(&mut self) {
        let _ = self.0.0.kill();
        let _ = self.0.0.wait();
    }
}

#[cfg(target_os = "windows")]
struct Inner(std::sync::mpsc::Sender<()>);
#[cfg(target_os = "windows")]
impl Drop for Guard {
    fn drop(&mut self) {
        let _ = self.0.0.send(()); // the thread clears the request and ends
    }
}

#[cfg(not(any(target_os = "macos", target_os = "windows")))]
struct Inner;

#[cfg(target_os = "macos")]
fn acquire() -> Result<Guard, String> {
    std::process::Command::new("caffeinate")
        .args(["-i", "-s", "-w", &std::process::id().to_string()])
        .stdin(std::process::Stdio::null())
        .stdout(std::process::Stdio::null())
        .stderr(std::process::Stdio::null())
        .spawn()
        .map(|c| Guard(Inner(c)))
        .map_err(|e| format!("caffeinate: {e}"))
}

#[cfg(target_os = "windows")]
fn acquire() -> Result<Guard, String> {
    // ES_CONTINUOUS | ES_SYSTEM_REQUIRED: stay awake until this thread clears it or ends.
    const ES_CONTINUOUS: u32 = 0x8000_0000;
    const ES_SYSTEM_REQUIRED: u32 = 0x0000_0001;
    unsafe extern "system" {
        fn SetThreadExecutionState(flags: u32) -> u32;
    }
    let (tx, rx) = std::sync::mpsc::channel::<()>();
    let (ready_tx, ready_rx) = std::sync::mpsc::channel::<bool>();
    std::thread::spawn(move || {
        // The request belongs to the thread that made it, so this one waits here for as long as it is needed.
        let ok = unsafe { SetThreadExecutionState(ES_CONTINUOUS | ES_SYSTEM_REQUIRED) } != 0;
        let _ = ready_tx.send(ok);
        if ok {
            let _ = rx.recv();
            unsafe { SetThreadExecutionState(ES_CONTINUOUS) };
        }
    });
    match ready_rx.recv() {
        Ok(true) => Ok(Guard(Inner(tx))),
        _ => Err("SetThreadExecutionState failed".into()),
    }
}

#[cfg(not(any(target_os = "macos", target_os = "windows")))]
fn acquire() -> Result<Guard, String> {
    Err("this system has no stay-awake support in Loop yet".into())
}

#[derive(Clone, Debug, PartialEq, Eq, serde::Serialize)]
#[serde(rename_all = "camelCase")]
pub struct State {
    /// Holding the request right now.
    pub on: bool,
    /// Why not, when it is wanted but could not be done.
    pub error: Option<String>,
}

static HELD: Mutex<Option<Guard>> = Mutex::new(None);
static LAST_ERROR: Mutex<Option<String>> = Mutex::new(None);

/// Hold the request (`want`) or let go. Asking again for what is already so does nothing.
pub fn set(want: bool) {
    let mut held = HELD.lock().unwrap();
    match (want, held.is_some()) {
        (true, false) => match acquire() {
            Ok(g) => {
                log::info!("keep awake: on");
                *held = Some(g);
                *LAST_ERROR.lock().unwrap() = None;
            }
            Err(e) => {
                log::warn!("keep awake: {e}");
                *LAST_ERROR.lock().unwrap() = Some(e);
            }
        },
        (false, true) => {
            log::info!("keep awake: off");
            *held = None;
            *LAST_ERROR.lock().unwrap() = None;
        }
        _ => {}
    }
}

pub fn state() -> State {
    State {
        on: HELD.lock().unwrap().is_some(),
        error: LAST_ERROR.lock().unwrap().clone(),
    }
}

/// Should the computer stay awake? Only for phones that can reach it.
pub fn wanted(relay_configured: bool, paired_phones: usize) -> bool {
    relay_configured && paired_phones > 0
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn only_a_configured_relay_with_a_paired_phone_needs_the_computer_awake() {
        assert!(!wanted(false, 3), "no relay: nobody can reach it anyway");
        assert!(
            !wanted(true, 0),
            "no phone paired: nothing to stay awake for"
        );
        assert!(wanted(true, 1));
    }

    #[cfg(target_os = "macos")]
    #[test]
    fn caffeinate_runs_while_held_and_is_gone_after() {
        // One test for the shared global: turning it on, repeating, and off.
        set(false);
        set(true);
        let s = state();
        assert!(s.on, "{s:?}");
        set(true); // already on: no second process
        let pid = HELD.lock().unwrap().as_ref().map(|g| g.0.0.id()).unwrap();
        let alive = |pid: u32| {
            std::process::Command::new("kill")
                .args(["-0", &pid.to_string()])
                .status()
                .map(|s| s.success())
                .unwrap_or(false)
        };
        assert!(alive(pid), "caffeinate should be running");
        set(false);
        assert!(!state().on);
        assert!(!alive(pid), "…and gone once released");
    }
}
