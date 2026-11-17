//! UI-agnostic device-node logic. Nothing in here depends on Tauri, so it can later be
//! moved into a standalone node process for multi-host management.
pub mod adb;
pub mod control;
pub mod h264;
pub mod scrcpy;
pub mod store;
