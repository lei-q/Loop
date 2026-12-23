//! The wire protocol (doc/MOBILE.md §3, §6). One WebSocket per screen to the relay, JSON text frames
//! tagged by `t`.
//!
//! A **host** (the user's computer, later a box running `loopd`) connects out to the relay and
//! stays. A **device** (the phone app) connects and talks to one of its account's hosts. Everything
//! they say to each other is `sealed`: the body is encrypted end to end (the `loop-e2e` crate), the
//! relay only reads the envelope around it.
//!
//! ```text
//! device ── sealed{hs1|hs1_pair, host} ──▶ relay ──▶ host      handshake (who is this phone?)
//! device ◀─ sealed{hs2, to} ────────────── relay ◀── host
//! device ── sealed{req, id, host} ───────▶ relay ──▶ host      run a command
//! device ◀─ sealed{res, id} ────────────── relay ◀── host      its answer
//! device ◀─ sealed{evt, to} ────────────── relay ◀── host      something happened (one frame per phone)
//! device ◀─ presence{host, online} ─────── relay               a host came or went
//! device ◀─ nack{id, error} ────────────── relay               the relay itself failed a request (host offline)
//! ```
//!
//! The relay needs `kind`, `id`, `host`, `from` and `to` to route, and nothing else.

use serde::{Deserialize, Serialize};

pub mod client;
pub mod core;

/// 1 = sealed bodies (v0 sent commands in the clear).
pub const PROTO_VERSION: u32 = 1;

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

/// What a sealed frame is. Decides where the relay sends it.
#[derive(Serialize, Deserialize, Clone, Copy, PartialEq, Eq, Debug)]
#[serde(rename_all = "snake_case")]
pub enum Kind {
    /// A paired phone opens an encrypted session (device → host).
    Hs1,
    /// A new phone opens one using the pairing code from the QR (device → host).
    Hs1Pair,
    /// The host's half of the handshake (host → one device, `to`).
    Hs2,
    /// A command (device → host). `id` pairs it with its `res`.
    Req,
    /// The answer (host → the device that asked).
    Res,
    /// Something happened on the host (host → one device, `to`).
    Evt,
}

#[derive(Serialize, Deserialize, Clone, PartialEq, Debug)]
#[serde(tag = "t", rename_all = "snake_case")]
pub enum Frame {
    /// First frame from a client. `token` proves the account (a shared dev token for now; the
    /// Loop account's JWT later).
    Hello {
        v: u32,
        role: Role,
        account: String,
        id: String,
        name: String,
        token: String,
    },
    /// Reply to `Hello`. A device is told which of its account's hosts are online right now.
    Welcome { hosts: Vec<Peer> },
    /// Something was refused or went wrong; the connection closes after it.
    Error { message: String },
    /// A host of the device's account came online or went offline.
    Presence { host: Peer, online: bool },
    /// To a host: a device of its account disconnected (so it can end that session and let go of
    /// what the phone held, e.g. a taken-over phone). `device` is the relay's id for it.
    Gone { device: String },
    /// Host → relay, now and then: when the computer next has work to do (ms since epoch, none = nothing
    /// planned). Not forwarded. If the computer drops off with work about to be missed, the relay alerts.
    Status {
        #[serde(default)]
        next_task_at: Option<i64>,
    },
    /// Relay → device: the computer is offline and work will be missed. `kind` = `host-offline`.
    Alert {
        kind: String,
        host: Peer,
        /// When the computer dropped (ms since epoch).
        since: i64,
        #[serde(default)]
        next_task_at: Option<i64>,
    },
    /// A request or handshake `id` failed: the relay could not deliver it (`host-offline`), or the
    /// host refused it (`unknown-device`, `confirm-invalid`…; then `to` names the device).
    Nack {
        id: String,
        error: String,
        #[serde(default, skip_serializing_if = "Option::is_none")]
        to: Option<String>,
    },
    /// An end-to-end encrypted message. `body` is base64 of the ciphertext (for `hs1`/`hs2`, the
    /// Noise handshake message). The relay fills `from` on the way to the host.
    Sealed {
        kind: Kind,
        id: String,
        host: String,
        #[serde(default, skip_serializing_if = "Option::is_none")]
        from: Option<Peer>,
        #[serde(default, skip_serializing_if = "Option::is_none")]
        to: Option<String>,
        body: String,
    },
}

impl Frame {
    pub fn error(message: impl Into<String>) -> Frame {
        Frame::Error {
            message: message.into(),
        }
    }
    pub fn nack(id: impl Into<String>, error: impl Into<String>) -> Frame {
        Frame::Nack {
            id: id.into(),
            error: error.into(),
            to: None,
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::json;

    #[test]
    fn frames_are_tagged_json() {
        let f = Frame::Sealed {
            kind: Kind::Req,
            id: "1".into(),
            host: "h".into(),
            from: None,
            to: None,
            body: "AAAA".into(),
        };
        assert_eq!(
            serde_json::to_value(&f).unwrap(),
            json!({ "t": "sealed", "kind": "req", "id": "1", "host": "h", "body": "AAAA" })
        );
        let back: Frame = serde_json::from_str(
            r#"{"t":"sealed","kind":"hs1_pair","id":"1","host":"h","body":"x"}"#,
        )
        .unwrap();
        assert!(matches!(
            back,
            Frame::Sealed {
                kind: Kind::Hs1Pair,
                ..
            }
        ));
        assert!(serde_json::from_str::<Frame>(r#"{"t":"nonsense"}"#).is_err());
    }

    #[test]
    fn the_relay_cannot_be_asked_to_route_a_plain_command() {
        // v0's `req` carried `cmd` and `args` in the clear. It is gone: there is no frame left that has them.
        assert!(
            serde_json::from_str::<Frame>(r#"{"t":"req","id":"1","host":"h","cmd":"loop_today"}"#)
                .is_err()
        );
    }

    #[test]
    fn roles_are_lowercase_words() {
        let f = Frame::Hello {
            v: PROTO_VERSION,
            role: Role::Device,
            account: "a".into(),
            id: "p".into(),
            name: "n".into(),
            token: "t".into(),
        };
        assert_eq!(serde_json::to_value(&f).unwrap()["role"], "device");
    }
}
