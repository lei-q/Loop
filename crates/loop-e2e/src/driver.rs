//! Glue between the relay's frames and [`Host`]: what the computer does with each frame that
//! arrives, and how it seals what it sends. No sockets and no clock: the relay link (in the app)
//! and the tests both drive it.

use crate::host::{Host, Opened, PairedDevice, Pending};
use crate::{E2eError, Inner, b64, unb64};
use loop_protocol::{Frame, Kind};
use serde_json::Value;

/// What the caller should do next.
#[derive(Debug, PartialEq)]
pub enum Action {
    /// Put this frame on the wire.
    Send(Frame),
    /// Run a command as `device`, then call [`HostDriver::reply`] with `(conn, id)`.
    Run {
        conn: String,
        id: String,
        device: PairedDevice,
        cmd: String,
        args: Value,
        confirmed: bool,
    },
    /// A new phone proved the pairing code: ask the user, then `approve` or `reject`.
    PairRequest(Pending),
    /// A phone's connection ended. `device` is who was on it, if a paired phone: let go of what it held.
    Left {
        conn: String,
        device: Option<PairedDevice>,
    },
}

pub struct HostDriver {
    pub host: Host,
    /// This computer's id at the relay.
    pub host_id: String,
}

impl HostDriver {
    pub fn new(host: Host, host_id: impl Into<String>) -> Self {
        HostDriver {
            host,
            host_id: host_id.into(),
        }
    }

    fn sealed(&self, kind: Kind, id: &str, to: &str, body: &[u8]) -> Frame {
        Frame::Sealed {
            kind,
            id: id.into(),
            host: self.host_id.clone(),
            from: None,
            to: Some(to.into()),
            body: b64(body),
        }
    }

    fn refuse(&self, id: &str, to: &str, e: &E2eError) -> Action {
        Action::Send(Frame::Nack {
            id: id.into(),
            error: e.to_string(),
            to: Some(to.into()),
        })
    }

    /// A frame from the relay.
    pub fn on_frame(&mut self, f: Frame, now: i64) -> Vec<Action> {
        if let Frame::Gone { device } = f {
            let who = self.host.who(&device);
            self.host.drop_session(&device);
            return vec![Action::Left {
                conn: device,
                device: who,
            }];
        }
        let Frame::Sealed {
            kind,
            id,
            from: Some(from),
            body,
            ..
        } = f
        else {
            return vec![];
        };
        let Ok(body) = unb64(&body) else {
            return vec![self.refuse(&id, &from.id, &E2eError::Crypto("not base64".into()))];
        };
        match kind {
            Kind::Hs1 | Kind::Hs1Pair => {
                match self.host.hs(&from.id, kind == Kind::Hs1Pair, &body, now) {
                    Ok(reply) => vec![Action::Send(self.sealed(Kind::Hs2, &id, &from.id, &reply))],
                    Err(e) => vec![self.refuse(&id, &from.id, &e)],
                }
            }
            Kind::Req => match self.host.open(&from.id, &id, &body, now) {
                Ok(Opened::Req {
                    device,
                    cmd,
                    args,
                    confirmed,
                }) => vec![Action::Run {
                    conn: from.id,
                    id,
                    device,
                    cmd,
                    args,
                    confirmed,
                }],
                Ok(Opened::PairRequested(p)) => vec![Action::PairRequest(p)],
                Err(e) => vec![self.refuse(&id, &from.id, &e)],
            },
            // Hosts do not receive these; the relay never sends them.
            _ => vec![],
        }
    }

    /// The answer to a command that `Action::Run` asked for.
    pub fn reply(&mut self, conn: &str, id: &str, result: Result<Value, String>) -> Option<Frame> {
        let inner = match result {
            Ok(v) => Inner::Res {
                ok: true,
                result: v,
                error: None,
            },
            Err(e) => Inner::Res {
                ok: false,
                result: Value::Null,
                error: Some(e),
            },
        };
        let ct = self.host.seal(conn, &inner).ok()?;
        Some(self.sealed(Kind::Res, id, conn, &ct))
    }

    /// Something happened: one sealed frame per phone with a live session (each has its own key).
    pub fn events(&mut self, name: &str, payload: &Value) -> Vec<Frame> {
        let live = self.host.live();
        let mut out = vec![];
        for (conn, device) in live {
            if device.files_only {
                continue;
            }
            let inner = Inner::Evt {
                name: name.into(),
                payload: payload.clone(),
            };
            if let Ok(ct) = self.host.seal(&conn, &inner) {
                out.push(self.sealed(Kind::Evt, "evt", &conn, &ct));
            }
        }
        out
    }

    /// The user approved the pairing on `conn`. The caller saves `self.host.registry()`.
    pub fn approve(&mut self, conn: &str, now: i64) -> Result<(PairedDevice, Frame), E2eError> {
        self.approve_scoped(conn, now, false)
    }

    pub fn approve_scoped(
        &mut self,
        conn: &str,
        now: i64,
        files_only: bool,
    ) -> Result<(PairedDevice, Frame), E2eError> {
        let (dev, ct, req_id) = self.host.approve_scoped(conn, now, files_only)?;
        let f = self.sealed(Kind::Res, &req_id, conn, &ct);
        Ok((dev, f))
    }

    pub fn reject(&mut self, conn: &str) -> Result<Frame, E2eError> {
        let (ct, req_id) = self.host.reject(conn)?;
        Ok(self.sealed(Kind::Res, &req_id, conn, &ct))
    }
}
