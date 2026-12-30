//! Device layer for Loop. Nothing here depends on Tauri or on Loop's domain, so the same
//! crate serves the desktop app, the headless `loopd` daemon and tests.
//!
//! - [`adb`]: locating adb, running commands, device discovery and remote connect
//! - [`scrcpy`] / [`control`] / [`h264`]: live mirroring and low-latency input
//! - [`ws`]: local WebSocket that serves video and takeover input to the UI
//! - [`uitree`]: parse `uiautomator dump` XML into a flat node list
//! - [`device`]: `observe` (screenshot + UI tree) and `act` (tap / swipe / type / key / launch)
pub mod adb;
pub mod audio;
mod capture;
pub mod control;
pub mod device;
pub mod diagnostics;
pub mod h264;
pub mod reader;
pub mod scrcpy;
pub mod uitree;
pub mod vmaos;
pub mod ws;
