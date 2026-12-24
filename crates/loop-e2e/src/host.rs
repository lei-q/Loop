//! The computer's side: who is paired, open sessions, pairing offers and approvals.
//! Pure state over bytes: the caller (the relay link) moves bytes to and from the network and
//! saves the registry. Time is passed in (ms) so expiry is testable.

use crate::*;
use ring::signature::{ECDSA_P256_SHA256_FIXED, UnparsedPublicKey};
use serde::{Deserialize, Serialize};
use std::collections::HashMap;

/// A pairing code works for this long.
pub const OFFER_MS: i64 = 5 * 60_000;
/// A phone that proved the code waits this long for the user's yes.
pub const APPROVE_MS: i64 = 2 * 60_000;

#[derive(Clone, Serialize, Deserialize, PartialEq, Eq, Debug)]
#[serde(rename_all = "camelCase")]
pub struct PairedDevice {
    /// From the phone's public key (`device_id`).
    pub id: String,
    pub name: String,
    pub static_pub: String,
    /// P-256 public key that signs biometric confirmations (base64, uncompressed point).
    pub confirm_pub: String,
    pub paired_at: i64,
    #[serde(default)]
    pub files_only: bool,
}

/// Who this computer has paired with.
#[derive(Clone, Default, Serialize, Deserialize, PartialEq, Debug)]
pub struct Registry {
    pub devices: Vec<PairedDevice>,
}

pub struct Offer {
    pub code: [u8; 32],
    pub expires_at: i64,
}

/// A phone that has the code and waits for the user to say yes.
#[derive(Clone, PartialEq, Eq, Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct Pending {
    /// The relay's id for the connection (where to send the answer).
    pub from: String,
    pub name: String,
    pub device_id: String,
    pub since: i64,
}

#[derive(Clone)]
struct Candidate {
    name: String,
    static_pub: Vec<u8>,
    confirm_pub: String,
}

enum State {
    /// A phone we know.
    Paired(PairedDevice),
    /// Handshake with the code done; waiting for the phone's first message proving it.
    Unproven(Candidate),
    /// The phone proved the code; the user has not answered. `req_id` is what the answer replies to.
    Awaiting {
        cand: Candidate,
        req_id: String,
        since: i64,
    },
}

struct Session {
    t: snow::TransportState,
    hash: Vec<u8>,
    state: State,
}

/// What a message from a phone turned out to be.
#[derive(Debug, PartialEq)]
pub enum Opened {
    /// Run a command for `device`. `confirmed` = it carries a valid biometric signature.
    Req {
        device: PairedDevice,
        cmd: String,
        args: Value,
        confirmed: bool,
    },
    /// A new phone proved the code: show `Pending` to the user.
    PairRequested(Pending),
}

pub struct Host {
    keys: KeyPair,
    name: String,
    registry: Registry,
    offer: Option<Offer>,
    /// By the relay's id for the connection.
    sessions: HashMap<String, Session>,
}

impl Host {
    pub fn new(keys: KeyPair, name: impl Into<String>, registry: Registry) -> Host {
        Host {
            keys,
            name: name.into(),
            registry,
            offer: None,
            sessions: HashMap::new(),
        }
    }

    pub fn public_key(&self) -> [u8; 32] {
        self.keys.public
    }
    pub fn registry(&self) -> &Registry {
        &self.registry
    }

    /// A fresh pairing code (replaces any open one).
    pub fn offer(&mut self, now: i64) -> [u8; 32] {
        let code: [u8; 32] = rand::random();
        self.offer = Some(Offer {
            code,
            expires_at: now + OFFER_MS,
        });
        code
    }
    pub fn cancel_offer(&mut self) {
        self.offer = None;
    }

    /// First handshake message from a phone (`pair` = it came with the QR's code).
    /// Returns the answer to send back. A phone that is not paired gets nothing.
    pub fn hs(&mut self, from: &str, pair: bool, msg: &[u8], now: i64) -> Result<Vec<u8>> {
        // A new handshake replaces whatever session this connection had.
        self.sessions.remove(from);
        let mut buf = vec![0u8; 65_535];
        let (params, psk) = if pair {
            let offer = self.offer.as_ref().ok_or(E2eError::NoOffer)?;
            if now > offer.expires_at {
                self.offer = None;
                return Err(E2eError::NoOffer);
            }
            (NOISE_PAIR, Some(offer.code))
        } else {
            (NOISE_SESSION, None)
        };
        let mut b = snow::Builder::new(
            params
                .parse()
                .map_err(|_| E2eError::Crypto("bad pattern".into()))?,
        )
        .local_private_key(&self.keys.private)?;
        if let Some(code) = &psk {
            b = b.psk(2, code)?;
        }
        let mut hs = b.build_responder()?;
        let n = hs.read_message(msg, &mut buf)?;
        let payload = buf[..n].to_vec();
        let remote = hs
            .get_remote_static()
            .ok_or_else(|| E2eError::Crypto("no phone key".into()))?
            .to_vec();

        let (reply_payload, state) = if pair {
            let hello: PairHello = serde_json::from_slice(&payload)
                .map_err(|_| E2eError::Crypto("bad pairing hello".into()))?;
            unb64(&hello.confirm_pub).and_then(|k| {
                if k.len() == 65 {
                    Ok(())
                } else {
                    Err(E2eError::Crypto("bad confirmation key".into()))
                }
            })?;
            (
                serde_json::to_vec(&HostHello {
                    name: self.name.clone(),
                })
                .unwrap(),
                State::Unproven(Candidate {
                    name: clean_name(&hello.name),
                    static_pub: remote,
                    confirm_pub: hello.confirm_pub,
                }),
            )
        } else {
            let dev = self
                .registry
                .devices
                .iter()
                .find(|d| unb64(&d.static_pub).map(|k| k == remote).unwrap_or(false))
                .cloned()
                .ok_or(E2eError::Unknown)?;
            (vec![], State::Paired(dev))
        };
        let m = hs.write_message(&reply_payload, &mut buf)?;
        let reply = buf[..m].to_vec();
        let hash = hs.get_handshake_hash().to_vec();
        let t = hs.into_transport_mode()?;
        self.sessions
            .insert(from.to_string(), Session { t, hash, state });
        Ok(reply)
    }

    /// A message from a phone on an open session. `req_id` is the envelope's id (it is part of
    /// what a confirmation signs).
    pub fn open(&mut self, from: &str, req_id: &str, ct: &[u8], now: i64) -> Result<Opened> {
        let s = self
            .sessions
            .get_mut(from)
            .ok_or_else(|| E2eError::State("no session".into()))?;
        let inner = match open_with(&mut s.t, ct).and_then(|p| decode_inner(&p)) {
            Ok(i) => i,
            Err(e) => {
                // A message that does not decrypt: the session is broken (or someone is guessing).
                self.sessions.remove(from);
                return Err(e);
            }
        };
        match (&s.state, inner) {
            (State::Paired(dev), Inner::Req { cmd, args, confirm }) => {
                let dev = dev.clone();
                let confirmed = match confirm {
                    None => false,
                    Some(sig) => {
                        verify(
                            &dev.confirm_pub,
                            &confirm_message(&s.hash, req_id, &cmd, &args),
                            &sig,
                        )?;
                        true
                    }
                };
                let args: Value = if args.trim().is_empty() {
                    Value::Null
                } else {
                    serde_json::from_str(&args)
                        .map_err(|e| E2eError::State(format!("bad arguments: {e}")))?
                };
                Ok(Opened::Req {
                    device: dev,
                    cmd,
                    args,
                    confirmed,
                })
            }
            (State::Unproven(c), Inner::PairConfirm) => {
                // The phone has the code. It cannot be used again.
                self.offer = None;
                let cand = c.clone();
                let pending = Pending {
                    from: from.to_string(),
                    name: cand.name.clone(),
                    device_id: device_id(&cand.static_pub),
                    since: now,
                };
                s.state = State::Awaiting {
                    cand,
                    req_id: req_id.to_string(),
                    since: now,
                };
                Ok(Opened::PairRequested(pending))
            }
            (_, other) => {
                self.sessions.remove(from);
                Err(E2eError::State(format!(
                    "not allowed in this state: {other:?}"
                )))
            }
        }
    }

    /// Encrypt a message for the phone on this connection.
    pub fn seal(&mut self, from: &str, inner: &Inner) -> Result<Vec<u8>> {
        let s = self
            .sessions
            .get_mut(from)
            .ok_or_else(|| E2eError::State("no session".into()))?;
        if !matches!(s.state, State::Paired(_)) {
            return Err(E2eError::State("not paired".into()));
        }
        seal_with(&mut s.t, &encode_inner(inner))
    }

    /// Phones that proved the code and wait for a yes (older than `APPROVE_MS` are dropped).
    pub fn pending(&mut self, now: i64) -> Vec<Pending> {
        self.sessions.retain(
            |_, s| !matches!(&s.state, State::Awaiting { since, .. } if now - since > APPROVE_MS),
        );
        let mut v: Vec<Pending> = self
            .sessions
            .iter()
            .filter_map(|(from, s)| match &s.state {
                State::Awaiting { cand, since, .. } => Some(Pending {
                    from: from.clone(),
                    name: cand.name.clone(),
                    device_id: device_id(&cand.static_pub),
                    since: *since,
                }),
                _ => None,
            })
            .collect();
        v.sort_by_key(|p| p.since);
        v
    }

    /// The user said yes: remember the phone. Returns it, the sealed `PairResult`, and the request
    /// id to answer.
    pub fn approve(&mut self, from: &str, now: i64) -> Result<(PairedDevice, Vec<u8>, String)> {
        self.approve_scoped(from, now, false)
    }

    pub fn approve_scoped(
        &mut self,
        from: &str,
        now: i64,
        files_only: bool,
    ) -> Result<(PairedDevice, Vec<u8>, String)> {
        let s = self
            .sessions
            .get_mut(from)
            .ok_or_else(|| E2eError::State("no such pairing".into()))?;
        let State::Awaiting {
            cand,
            req_id,
            since,
        } = &s.state
        else {
            return Err(E2eError::State("not waiting for approval".into()));
        };
        if now - *since > APPROVE_MS {
            self.sessions.remove(from);
            return Err(E2eError::State("the request expired".into()));
        }
        let dev = PairedDevice {
            id: device_id(&cand.static_pub),
            name: cand.name.clone(),
            static_pub: b64(&cand.static_pub),
            confirm_pub: cand.confirm_pub.clone(),
            paired_at: now,
            files_only,
        };
        let req_id = req_id.clone();
        s.state = State::Paired(dev.clone());
        // Pairing the same phone again replaces its old record.
        self.registry.devices.retain(|d| d.id != dev.id);
        self.registry.devices.push(dev.clone());
        let sealed = seal_with(
            &mut s.t,
            &encode_inner(&Inner::PairResult {
                ok: true,
                error: None,
            }),
        )?;
        self.sessions.retain(|conn, session| {
            conn == from || !matches!(&session.state,State::Paired(d) if d.id==dev.id)
        });
        Ok((dev, sealed, req_id))
    }

    /// The user said no. Returns the sealed refusal and the request id to answer; the session ends.
    pub fn reject(&mut self, from: &str) -> Result<(Vec<u8>, String)> {
        let mut s = self
            .sessions
            .remove(from)
            .ok_or_else(|| E2eError::State("no such pairing".into()))?;
        let State::Awaiting { req_id, .. } = &s.state else {
            return Err(E2eError::State("not waiting for approval".into()));
        };
        let req_id = req_id.clone();
        let sealed = seal_with(
            &mut s.t,
            &encode_inner(&Inner::PairResult {
                ok: false,
                error: Some("declined".into()),
            }),
        )?;
        Ok((sealed, req_id))
    }

    /// Forget a phone and end its sessions. `false` = it was not paired.
    pub fn revoke(&mut self, device_id: &str) -> bool {
        let before = self.registry.devices.len();
        self.registry.devices.retain(|d| d.id != device_id);
        self.sessions
            .retain(|_, s| !matches!(&s.state, State::Paired(d) if d.id == device_id));
        self.registry.devices.len() != before
    }

    pub fn drop_session(&mut self, from: &str) {
        self.sessions.remove(from);
    }

    /// Connections with a paired phone on the other end, for sending events: (relay id, phone).
    pub fn live(&self) -> Vec<(String, PairedDevice)> {
        let mut v: Vec<_> = self
            .sessions
            .iter()
            .filter_map(|(from, s)| {
                if let State::Paired(d) = &s.state {
                    Some((from.clone(), d.clone()))
                } else {
                    None
                }
            })
            .collect();
        v.sort_by(|a, b| a.0.cmp(&b.0));
        v
    }

    /// Who is on this connection, if a paired phone.
    pub fn who(&self, from: &str) -> Option<PairedDevice> {
        match &self.sessions.get(from)?.state {
            State::Paired(d) => Some(d.clone()),
            _ => None,
        }
    }
}

fn verify(confirm_pub_b64: &str, msg: &[u8], sig_b64: &str) -> Result<()> {
    let key = unb64(confirm_pub_b64)?;
    let sig = unb64(sig_b64).map_err(|_| E2eError::BadConfirm)?;
    UnparsedPublicKey::new(&ECDSA_P256_SHA256_FIXED, key)
        .verify(msg, &sig)
        .map_err(|_| E2eError::BadConfirm)
}

/// A phone's name is shown to the user to approve: keep it short and free of control characters.
fn clean_name(s: &str) -> String {
    let n: String = s.chars().filter(|c| !c.is_control()).take(40).collect();
    if n.trim().is_empty() {
        "未命名的手机".into()
    } else {
        n.trim().to_string()
    }
}
