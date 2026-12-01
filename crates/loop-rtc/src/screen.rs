//! What the live view needs from a phone's screen: its video packets and a way to send input. A trait,
//! so the WebRTC side can be tested against a stand-in and the scrcpy side stays in `loop-device`.

use crate::input::Input;
use anyhow::Result;
use loop_device::scrcpy::{Packet, Session};
use std::sync::Arc;
use tokio::sync::broadcast;

#[async_trait::async_trait]
pub trait Screen: Send + Sync + 'static {
    fn name(&self) -> String;
    /// The packets needed to start decoding (config + the keyframe and what followed), and the live ones after.
    fn subscribe(&self) -> (Vec<Packet>, broadcast::Receiver<Packet>);
    async fn request_keyframe(&self) -> Result<()>;
    /// Resolves when the screen is gone.
    async fn ended(&self);
    async fn input(&self, i: &Input) -> Result<()>;
}

#[async_trait::async_trait]
impl Screen for Session {
    fn name(&self) -> String {
        self.info.serial.clone()
    }
    fn subscribe(&self) -> (Vec<Packet>, broadcast::Receiver<Packet>) {
        Session::subscribe(self)
    }
    async fn request_keyframe(&self) -> Result<()> {
        Session::request_keyframe(self).await
    }
    async fn ended(&self) {
        Session::ended(self).await
    }
    async fn input(&self, i: &Input) -> Result<()> {
        match i {
            Input::Touch { a, x, y } => self.touch(*a, *x, *y).await,
            Input::Scroll { x, y, dx, dy } => self.scroll(*x, *y, *dx, *dy).await,
            Input::Key { code, a } => self.key(*a, *code).await,
            Input::Back => self.back().await,
            Input::Text { text } => self.paste_text(text).await,
            Input::KeyFrame => self.request_keyframe().await,
        }
    }
}

/// Blanket for the shared handle the device layer hands out.
pub type SharedScreen = Arc<dyn Screen>;
