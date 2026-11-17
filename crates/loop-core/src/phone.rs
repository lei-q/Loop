//! What the runtime and gateway need from a phone. `loop-device` implements it for real
//! phones; tests use a scripted fake, so the runtime is testable without hardware.

use anyhow::Result;
use loop_device::device::{ActResult, Action, Device, Notice, ObserveMode, Observation};
use std::future::Future;
use std::pin::Pin;

pub type BoxFut<'a, T> = Pin<Box<dyn Future<Output = T> + Send + 'a>>;

pub trait Phone: Send + Sync {
    fn serial(&self) -> &str;
    fn observe(&self, mode: ObserveMode) -> BoxFut<'_, Observation>;
    fn act<'a>(&'a self, action: &'a Action) -> BoxFut<'a, Result<ActResult>>;
    /// Posted notifications for an app. Read-only, does not touch the screen.
    fn notifications<'a>(&'a self, _package: &'a str) -> BoxFut<'a, Result<Vec<Notice>>> {
        Box::pin(async { Ok(vec![]) })
    }
}

impl Phone for Device {
    fn serial(&self) -> &str {
        &self.serial
    }
    fn observe(&self, mode: ObserveMode) -> BoxFut<'_, Observation> {
        Box::pin(Device::observe(self, mode))
    }
    fn act<'a>(&'a self, action: &'a Action) -> BoxFut<'a, Result<ActResult>> {
        Box::pin(Device::act(self, action))
    }
    fn notifications<'a>(&'a self, package: &'a str) -> BoxFut<'a, Result<Vec<Notice>>> {
        Box::pin(Device::notifications(self, Some(package)))
    }
}

impl Phone for Box<dyn Phone> {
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
}
