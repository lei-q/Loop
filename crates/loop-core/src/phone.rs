//! What the runtime and gateway need from a phone. `loop-device` implements it for real
//! phones; tests use a scripted fake, so the runtime is testable without hardware.

use anyhow::Result;
use loop_device::device::{
    ActResult, Action, AppEnvironment, Device, Notice, Observation, ObserveMode,
};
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

/// A queued job may outlive a transport. Recheck the logical binding on
/// dispatch, including after a delayed observation or a screen handoff.
pub(crate) struct BoundPhone {
    pub store: std::sync::Arc<crate::Store>,
    pub id: String,
    pub endpoint: String,
    pub inner: Box<dyn Phone>,
}
impl BoundPhone {
    fn check(&self) -> Result<()> {
        let ok:bool=self.store.conn().query_row(
            "SELECT EXISTS(SELECT 1 FROM phone p LEFT JOIN phone_link l ON l.phone_id=p.id
            WHERE p.id=?1 AND p.endpoint=?2 AND p.removed_at IS NULL AND coalesce(l.mode,'auto')='auto'
              AND coalesce(l.state,'online')='online')",
            [&self.id,&self.endpoint],|r|r.get(0))?;
        anyhow::ensure!(ok, "设备连接已变化，请重新检查手机现场");
        Ok(())
    }
}
impl Phone for BoundPhone {
    fn serial(&self) -> &str {
        self.inner.serial()
    }
    fn observe(&self, mode: ObserveMode) -> BoxFut<'_, Observation> {
        Box::pin(async move {
            if self.check().is_ok() {
                let obs = self.inner.observe(mode).await;
                if self.check().is_ok() {
                    return obs;
                }
            }
            let error = Some("设备连接已变化，请重新检查手机现场".to_string());
            Observation {
                serial: self.serial().into(),
                tree_error: error.clone(),
                screenshot_error: error,
                ..Default::default()
            }
        })
    }
    fn act<'a>(&'a self, action: &'a Action) -> BoxFut<'a, Result<ActResult>> {
        Box::pin(async move {
            self.check()?;
            self.inner.act(action).await
        })
    }
    fn notifications<'a>(&'a self, package: &'a str) -> BoxFut<'a, Result<Vec<Notice>>> {
        Box::pin(async move {
            self.check()?;
            self.inner.notifications(package).await
        })
    }
    fn wake(&self) -> BoxFut<'_, Result<bool>> {
        Box::pin(async move {
            self.check()?;
            self.inner.wake().await
        })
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

/// A lost observation may be read again. An action may already have reached
/// Android when the transport fails. Only a new observation may justify another action.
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
            Device::act(self, action).await.map_err(|e| {
                if loop_device::adb::is_lost(&format!("{e:#}")) {
                    e.context("连接中断，操作结果未知，请先核对手机现场，未自动重试")
                } else {
                    e
                }
            })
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
            stream_timing: None,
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
