//! The wire protocol (doc/MOBILE.md §3). One WebSocket per screen to the relay, JSON text frames
//! tagged by `t`.
//!
//! A **host** (the user's computer, later a box running `loopd`) connects out to the relay and
//! stays. A **device** (the phone app) connects and talks to one of its account's hosts:
//!
//! ```text
//! device ── req {id, host, cmd, args} ──▶ relay ── req {.., from} ──▶ host
//! device ◀── res {id, ok, result|error} ─ relay ◀── res {id, ..} ──── host
//! device ◀── evt {name, payload} ──────── relay ◀── evt {..} ──────── host   (to one device or all)
//! device ◀── presence {host, online} ──── relay                              (a host came or went)
//! ```
//!
//! This is protocol v0: frames are plain JSON. End-to-end encryption wraps `req` / `res` / `evt`
//! bodies later; the routing fields (ids, `host`, `from`, `to`) stay readable by the relay.

use serde::{Deserialize, Serialize};
use serde_json::Value;

pub mod client;

pub const PROTO_VERSION: u32 = 0;

#[derive(Serialize, Deserialize, Clone, Copy, PartialEq, Eq, Debug, Hash)]
#[serde(rename_all = "lowercase")]
pub enum Role {
    Host,
    Device,
}

/// A connected screen, as the other side is told about it.
#[derive(Serialize, Deserialize, Clone, PartialEq, Eq, Debug)]
pub struct Peer {
    pub id: String,
    /// 「电脑」, 「小林的 iPhone」.
    pub name: String,
}

#[derive(Serialize, Deserialize, Clone, PartialEq, Debug)]
#[serde(tag = "t", rename_all = "snake_case")]
pub enum Frame {
    /// First frame from a client. `token` proves the account (a shared dev token for now; the
    /// Loop account's JWT later).
    Hello { v: u32, role: Role, account: String, id: String, name: String, token: String },
    /// Reply to `Hello`. A device is told which of its account's hosts are online right now.
    Welcome { hosts: Vec<Peer> },
    /// Something was refused or went wrong; the connection may close after it.
    Error { message: String },
    /// A host of the device's account came online or went offline.
    Presence { host: Peer, online: bool },
    /// Run a command on a host. The relay fills `from` before handing it to the host.
    Req {
        id: String,
        host: String,
        cmd: String,
        #[serde(default)]
        args: Value,
        #[serde(default, skip_serializing_if = "Option::is_none")]
        from: Option<Peer>,
    },
    /// The answer. A host sends it with the request's `id`; the relay routes it to whoever asked.
    /// `error` is a short code or a message (`host-offline`, `host-only:<cmd>`, …).
    Res {
        id: String,
        ok: bool,
        #[serde(default)]
        result: Value,
        #[serde(default, skip_serializing_if = "Option::is_none")]
        error: Option<String>,
    },
    /// Something happened on the host (`changed`, `chat-delta`, `takeover`…). `to` = one device,
    /// none = every device of the account.
    Evt {
        name: String,
        #[serde(default)]
        payload: Value,
        #[serde(default, skip_serializing_if = "Option::is_none")]
        to: Option<String>,
    },
}

impl Frame {
    pub fn error(message: impl Into<String>) -> Frame {
        Frame::Error { message: message.into() }
    }
    pub fn fail(id: impl Into<String>, error: impl Into<String>) -> Frame {
        Frame::Res { id: id.into(), ok: false, result: Value::Null, error: Some(error.into()) }
    }
    pub fn ok(id: impl Into<String>, result: Value) -> Frame {
        Frame::Res { id: id.into(), ok: true, result, error: None }
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::json;

    #[test]
    fn frames_are_tagged_json() {
        let f = Frame::Req { id: "1".into(), host: "h".into(), cmd: "loop_today".into(), args: Value::Null, from: None };
        assert_eq!(serde_json::to_value(&f).unwrap(), json!({ "t": "req", "id": "1", "host": "h", "cmd": "loop_today", "args": null }));
        let back: Frame = serde_json::from_str(r#"{"t":"req","id":"1","host":"h","cmd":"loop_today"}"#).unwrap();
        assert_eq!(back, Frame::Req { id: "1".into(), host: "h".into(), cmd: "loop_today".into(), args: Value::Null, from: None });
    }

    #[test]
    fn a_reply_without_a_result_still_parses() {
        let f: Frame = serde_json::from_str(r#"{"t":"res","id":"1","ok":true}"#).unwrap();
        assert_eq!(f, Frame::ok("1", Value::Null));
        assert!(serde_json::from_str::<Frame>(r#"{"t":"nonsense"}"#).is_err());
    }

    #[test]
    fn roles_are_lowercase_words() {
        let f = Frame::Hello { v: PROTO_VERSION, role: Role::Device, account: "a".into(), id: "p".into(), name: "n".into(), token: "t".into() };
        assert_eq!(serde_json::to_value(&f).unwrap()["role"], "device");
    }
}
