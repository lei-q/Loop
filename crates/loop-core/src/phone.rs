//! What the runtime and gateway need from a phone. `loop-device` implements it for real
//! phones; tests use a scripted fake, so the runtime is testable without hardware.

use anyhow::Result;
use loop_device::device::{ActResult, Action, AppEnvironment, Device, Notice, Observation, ObserveMode};
use std::future::Future;
use std::pin::Pin;

pub type BoxFut<'a, T> = Pin<Box<dyn Future<Output = T> + Send + 'a>>;

pub trait Phone: Send + Sync {
    fn app_environment<'a>(&'a self, _package: &'a str) -> BoxFut<'a, Option<AppEnvironment>> {
        Box::pin(async { None })
    }
    fn serial(&self) -> &str;
    fn observe(&self, mode: ObserveMode) -> BoxFut<'_, Observation>;
    fn act<'a>(&'a self, action: &'a Action) -> BoxFut<'a, Result<ActResult>>;
    /// Posted notifications for an app. Read-only, does not touch the screen.
    fn notifications<'a>(&'a self, _package: &'a str) -> BoxFut<'a, Result<Vec<Notice>>> {
        Box::pin(async { Ok(vec![]) })
    }
    /// Turn the screen on if it is off, and clear a lock screen that has no password. Whether it was off.
    fn wake<'a>(&'a self) -> BoxFut<'a, Result<bool>> {
        Box::pin(async { Ok(false) })
    }
}

/// Did this look at the phone fail because the phone went away (every part that was asked for)?
pub fn observation_lost(o: &Observation, mode: ObserveMode) -> bool {
    let lost = |e: &Option<String>| e.as_deref().is_some_and(loop_device::adb::is_lost);
    match mode {
        ObserveMode::Tree => o.tree.is_none() && lost(&o.tree_error),
        ObserveMode::Screen => o.screenshot.is_none() && lost(&o.screenshot_error),
        ObserveMode::Both => {
            o.tree.is_none()
                && o.screenshot.is_none()
                && (lost(&o.tree_error) || lost(&o.screenshot_error))
        }
    }
}

/// Real phones ride out a drop: a cloud phone's tunnel reconnecting, a cable or Wi-Fi hiccup.
/// When a look or an action fails because the phone went away, wait for it to answer again
/// (up to [`loop_device::adb::wait_back_limit`], reconnecting meanwhile) and do it once more.
/// An action that failed that way did not happen, so doing it again is safe.
impl Phone for Device {
    fn app_environment<'a>(&'a self, package: &'a str) -> BoxFut<'a, Option<AppEnvironment>> {
        Box::pin(async move { Device::app_environment(self, package).await.ok() })
    }
    fn serial(&self) -> &str {
        &self.serial
    }
    fn observe(&self, mode: ObserveMode) -> BoxFut<'_, Observation> {
        Box::pin(async move {
            // A phone can go dark again while a task is running. Wake it before the
            // first read so an ordinary, unsecured keyguard never becomes a false
            // "reader did not respond" failure.
            let _ = Device::wake_screen(self).await;
            let o = Device::observe(self, mode).await;
            if observation_lost(&o, mode) && loop_device::adb::wait_back(&self.serial).await {
                return Device::observe(self, mode).await;
            }
            o
        })
    }
    fn act<'a>(&'a self, action: &'a Action) -> BoxFut<'a, Result<ActResult>> {
        Box::pin(async move {
            match Device::act(self, action).await {
                Err(e)
                    if loop_device::adb::is_lost(&format!("{e:#}"))
                        && loop_device::adb::wait_back(&self.serial).await =>
                {
                    Device::act(self, action).await
                }
                r => r,
            }
        })
    }
    fn notifications<'a>(&'a self, package: &'a str) -> BoxFut<'a, Result<Vec<Notice>>> {
        Box::pin(Device::notifications(self, Some(package)))
    }
    fn wake<'a>(&'a self) -> BoxFut<'a, Result<bool>> {
        Box::pin(Device::wake_screen(self))
    }
}

impl Phone for Box<dyn Phone> {
    fn app_environment<'a>(&'a self, package: &'a str) -> BoxFut<'a, Option<AppEnvironment>> {
        (**self).app_environment(package)
    }
    fn serial(&self) -> &str {
        (**self).serial()
    }
    fn observe(&self, mode: ObserveMode) -> BoxFut<'_, Observation> {
        (**self).observe(mode)
    }
    fn act<'a>(&'a self, action: &'a Action) -> BoxFut<'a, Result<ActResult>> {
        (**self).act(action)
    }
    fn notifications<'a>(&'a self, package: &'a str) -> BoxFut<'a, Result<Vec<Notice>>> {
        (**self).notifications(package)
    }
    fn wake<'a>(&'a self) -> BoxFut<'a, Result<bool>> {
        (**self).wake()
    }
}

impl<T: Phone + ?Sized> Phone for &T {
    fn app_environment<'a>(&'a self, package: &'a str) -> BoxFut<'a, Option<AppEnvironment>> {
        (**self).app_environment(package)
    }
    fn serial(&self) -> &str {
        (**self).serial()
    }
    fn observe(&self, mode: ObserveMode) -> BoxFut<'_, Observation> {
        (**self).observe(mode)
    }
    fn act<'a>(&'a self, action: &'a Action) -> BoxFut<'a, Result<ActResult>> {
        (**self).act(action)
    }
    fn notifications<'a>(&'a self, package: &'a str) -> BoxFut<'a, Result<Vec<Notice>>> {
        (**self).notifications(package)
    }
    fn wake<'a>(&'a self) -> BoxFut<'a, Result<bool>> {
        (**self).wake()
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn obs(tree_err: Option<&str>, shot_err: Option<&str>) -> Observation {
        Observation {
            serial: "s".into(),
            at: 0,
            screenshot: None,
            screenshot_error: shot_err.map(String::from),
            tree: None,
            tree_error: tree_err.map(String::from),
            foreground: None,
            timings: Default::default(),
        }
    }

    #[test]
    fn a_look_that_failed_because_the_phone_went_away_is_told_apart() {
        let gone = "adb: device '127.0.0.1:62002' not found";
        assert!(observation_lost(&obs(Some(gone), None), ObserveMode::Tree));
        assert!(observation_lost(
            &obs(Some(gone), Some(gone)),
            ObserveMode::Both
        ));
        // The screen came, the tree did not (a dump hiccup): not a lost phone.
        let mut half = obs(Some(gone), None);
        half.screenshot = Some(vec![1]);
        assert!(!observation_lost(&half, ObserveMode::Both));
        // Failed for another reason.
        assert!(!observation_lost(
            &obs(Some("ERROR: could not get idle state"), None),
            ObserveMode::Tree
        ));
    }
}
