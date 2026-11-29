//! Who is connected and where a frame goes. Pure bookkeeping over channels, no sockets, so every
//! rule is a plain unit test. One account never sees another's hosts or devices.

use loop_proto::{Frame, Peer, Role};
use std::collections::HashMap;
use tokio::sync::mpsc::{Sender, error::TrySendError};

/// Frames queued for one connection. A peer that falls this far behind is dropped, not waited for.
pub const QUEUE: usize = 1024;
/// Requests waiting for a host's answer, per account.
const MAX_PENDING: usize = 4096;

struct Conn {
    peer: Peer,
    tx: Sender<Frame>,
    /// Which connection this is, so a replaced one cannot remove its replacement when it leaves.
    epoch: u64,
}

#[derive(Default)]
struct Acct {
    hosts: HashMap<String, Conn>,
    devices: HashMap<String, Conn>,
    /// (host id, request id) → the device that asked.
    pending: HashMap<(String, String), String>,
}

/// A joined connection.
#[derive(Clone, Debug)]
pub struct Session {
    pub account: String,
    pub role: Role,
    pub id: String,
    epoch: u64,
}

#[derive(Default)]
pub struct Router {
    accounts: HashMap<String, Acct>,
    next_epoch: u64,
}

/// Queue a frame for a connection. `false` = it is gone or hopelessly behind.
fn push(c: &Conn, f: Frame) -> bool {
    match c.tx.try_send(f) {
        Ok(()) => true,
        Err(TrySendError::Full(_)) | Err(TrySendError::Closed(_)) => false,
    }
}

impl Router {
    pub fn new() -> Self {
        Self::default()
    }

    /// A screen joined. The same id joining again replaces the old connection (a phone that
    /// reconnected before the relay noticed it was gone).
    pub fn join(&mut self, account: &str, role: Role, peer: Peer, tx: Sender<Frame>) -> Session {
        self.next_epoch += 1;
        let epoch = self.next_epoch;
        let a = self.accounts.entry(account.to_string()).or_default();
        let session = Session { account: account.to_string(), role, id: peer.id.clone(), epoch };
        match role {
            Role::Host => {
                if let Some(old) = a.hosts.insert(peer.id.clone(), Conn { peer: peer.clone(), tx: tx.clone(), epoch }) {
                    let _ = push(&old, Frame::error("replaced by a newer connection"));
                } else {
                    for d in a.devices.values() {
                        push(d, Frame::Presence { host: peer.clone(), online: true });
                    }
                }
            }
            Role::Device => {
                if let Some(old) = a.devices.insert(peer.id.clone(), Conn { peer, tx, epoch }) {
                    let _ = push(&old, Frame::error("replaced by a newer connection"));
                }
            }
        }
        session
    }

    /// The hosts of an account that are online.
    pub fn hosts(&self, account: &str) -> Vec<Peer> {
        let mut v: Vec<Peer> = self.accounts.get(account).map(|a| a.hosts.values().map(|c| c.peer.clone()).collect()).unwrap_or_default();
        v.sort_by(|a, b| a.id.cmp(&b.id));
        v
    }

    /// A connection ended. Devices waiting on a host that left are told the host is offline.
    pub fn leave(&mut self, s: &Session) {
        let Some(a) = self.accounts.get_mut(&s.account) else { return };
        match s.role {
            Role::Host => {
                if a.hosts.get(&s.id).map(|c| c.epoch) != Some(s.epoch) {
                    return; // already replaced
                }
                let gone = a.hosts.remove(&s.id).unwrap();
                let waiting: Vec<(String, String)> = a.pending.keys().filter(|(h, _)| *h == s.id).cloned().collect();
                for key in waiting {
                    if let Some(device) = a.pending.remove(&key) {
                        if let Some(d) = a.devices.get(&device) {
                            push(d, Frame::fail(key.1, "host-offline"));
                        }
                    }
                }
                for d in a.devices.values() {
                    push(d, Frame::Presence { host: gone.peer.clone(), online: false });
                }
            }
            Role::Device => {
                if a.devices.get(&s.id).map(|c| c.epoch) != Some(s.epoch) {
                    return;
                }
                a.devices.remove(&s.id);
                a.pending.retain(|_, device| *device != s.id);
            }
        }
        if a.hosts.is_empty() && a.devices.is_empty() {
            self.accounts.remove(&s.account);
        }
    }

    /// Queue a frame for one joined connection (e.g. an `Error` for a frame that was refused).
    pub fn tell(&self, s: &Session, f: Frame) {
        let conn = self.accounts.get(&s.account).and_then(|a| match s.role {
            Role::Host => a.hosts.get(&s.id),
            Role::Device => a.devices.get(&s.id),
        });
        if let Some(c) = conn.filter(|c| c.epoch == s.epoch) {
            push(c, f);
        }
    }

    /// Route a frame from a joined connection. `Err` = refused; the caller tells the sender.
    pub fn route(&mut self, s: &Session, f: Frame) -> Result<(), String> {
        let Some(a) = self.accounts.get_mut(&s.account) else { return Err("not joined".into()) };
        match (s.role, f) {
            (Role::Device, Frame::Req { id, host, cmd, args, .. }) => {
                let key = (host.clone(), id.clone());
                if a.pending.contains_key(&key) {
                    return Err(format!("request id {id} is already waiting"));
                }
                if a.pending.len() >= MAX_PENDING {
                    return Err("too many requests waiting".into());
                }
                let from = a.devices.get(&s.id).map(|c| c.peer.clone()).ok_or("not joined")?;
                let delivered = a.hosts.get(&host).map(|h| push(h, Frame::Req { id: id.clone(), host: host.clone(), cmd, args, from: Some(from) })).unwrap_or(false);
                if delivered {
                    a.pending.insert(key, s.id.clone());
                } else if let Some(d) = a.devices.get(&s.id) {
                    push(d, Frame::fail(id, "host-offline"));
                }
                Ok(())
            }
            (Role::Host, Frame::Res { id, ok, result, error }) => {
                // The device that asked is whoever the relay recorded, whatever the host says.
                if let Some(device) = a.pending.remove(&(s.id.clone(), id.clone())) {
                    if let Some(d) = a.devices.get(&device) {
                        push(d, Frame::Res { id, ok, result, error });
                    }
                }
                Ok(()) // an answer nobody waits for (the device left) is dropped
            }
            (Role::Host, Frame::Evt { name, payload, to }) => {
                match to {
                    Some(id) => {
                        if let Some(d) = a.devices.get(&id) {
                            push(d, Frame::Evt { name, payload, to: Some(id) });
                        }
                    }
                    None => {
                        for d in a.devices.values() {
                            push(d, Frame::Evt { name: name.clone(), payload: payload.clone(), to: None });
                        }
                    }
                }
                Ok(())
            }
            (role, _) => Err(format!("a {role:?} cannot send that")),
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::{Value, json};
    use tokio::sync::mpsc::{Receiver, channel};

    fn peer(id: &str) -> Peer {
        Peer { id: id.into(), name: format!("name-{id}") }
    }
    fn conn() -> (Sender<Frame>, Receiver<Frame>) {
        channel(QUEUE)
    }
    fn req(id: &str, host: &str) -> Frame {
        Frame::Req { id: id.into(), host: host.into(), cmd: "loop_today".into(), args: Value::Null, from: None }
    }
    fn drain(rx: &mut Receiver<Frame>) -> Vec<Frame> {
        let mut v = vec![];
        while let Ok(f) = rx.try_recv() {
            v.push(f);
        }
        v
    }

    #[test]
    fn a_request_reaches_the_host_with_who_asked_and_the_answer_comes_back() {
        let mut r = Router::new();
        let (htx, mut hrx) = conn();
        let (dtx, mut drx) = conn();
        let h = r.join("acct", Role::Host, peer("mac"), htx);
        let d = r.join("acct", Role::Device, peer("phone"), dtx);
        r.route(&d, req("1", "mac")).unwrap();
        let got = drain(&mut hrx);
        assert_eq!(got, vec![Frame::Req { id: "1".into(), host: "mac".into(), cmd: "loop_today".into(), args: Value::Null, from: Some(peer("phone")) }]);
        // The host says who it is answering; the relay uses its own record instead.
        r.route(&h, Frame::ok("1", json!({ "sentence": "好" }))).unwrap();
        assert_eq!(drain(&mut drx), vec![Frame::ok("1", json!({ "sentence": "好" }))]);
        // Answering twice does nothing.
        r.route(&h, Frame::ok("1", Value::Null)).unwrap();
        assert!(drain(&mut drx).is_empty());
    }

    #[test]
    fn a_device_cannot_forge_where_a_request_came_from() {
        let mut r = Router::new();
        let (htx, mut hrx) = conn();
        let (dtx, _drx) = conn();
        r.join("acct", Role::Host, peer("mac"), htx);
        let d = r.join("acct", Role::Device, peer("phone"), dtx);
        let forged = Frame::Req { id: "1".into(), host: "mac".into(), cmd: "x".into(), args: Value::Null, from: Some(peer("someone-else")) };
        r.route(&d, forged).unwrap();
        match &drain(&mut hrx)[0] {
            Frame::Req { from, .. } => assert_eq!(from, &Some(peer("phone"))),
            f => panic!("{f:?}"),
        }
    }

    #[test]
    fn asking_an_offline_host_fails_at_once() {
        let mut r = Router::new();
        let (dtx, mut drx) = conn();
        let d = r.join("acct", Role::Device, peer("phone"), dtx);
        r.route(&d, req("1", "mac")).unwrap();
        assert_eq!(drain(&mut drx), vec![Frame::fail("1", "host-offline")]);
    }

    #[test]
    fn a_host_that_leaves_fails_what_was_waiting_and_tells_the_devices() {
        let mut r = Router::new();
        let (htx, _hrx) = conn();
        let (dtx, mut drx) = conn();
        let h = r.join("acct", Role::Host, peer("mac"), htx);
        let d = r.join("acct", Role::Device, peer("phone"), dtx);
        drain(&mut drx);
        r.route(&d, req("1", "mac")).unwrap();
        r.route(&d, req("2", "mac")).unwrap();
        r.leave(&h);
        let mut got = drain(&mut drx);
        got.sort_by_key(|f| format!("{f:?}"));
        assert!(got.contains(&Frame::fail("1", "host-offline")));
        assert!(got.contains(&Frame::fail("2", "host-offline")));
        assert!(got.contains(&Frame::Presence { host: peer("mac"), online: false }));
        assert!(r.hosts("acct").is_empty());
    }

    #[test]
    fn devices_are_told_when_a_host_comes_online() {
        let mut r = Router::new();
        let (dtx, mut drx) = conn();
        r.join("acct", Role::Device, peer("phone"), dtx);
        let (htx, _hrx) = conn();
        r.join("acct", Role::Host, peer("mac"), htx);
        assert_eq!(drain(&mut drx), vec![Frame::Presence { host: peer("mac"), online: true }]);
        assert_eq!(r.hosts("acct"), vec![peer("mac")]);
    }

    #[test]
    fn events_go_to_every_device_or_just_the_one_named() {
        let mut r = Router::new();
        let (htx, _hrx) = conn();
        let (d1, mut r1) = conn();
        let (d2, mut r2) = conn();
        let h = r.join("acct", Role::Host, peer("mac"), htx);
        r.join("acct", Role::Device, peer("p1"), d1);
        r.join("acct", Role::Device, peer("p2"), d2);
        drain(&mut r1);
        drain(&mut r2);
        let evt = |to: Option<&str>| Frame::Evt { name: "changed".into(), payload: json!([]), to: to.map(String::from) };
        r.route(&h, evt(None)).unwrap();
        assert_eq!((drain(&mut r1).len(), drain(&mut r2).len()), (1, 1));
        r.route(&h, evt(Some("p2"))).unwrap();
        assert_eq!((drain(&mut r1).len(), drain(&mut r2).len()), (0, 1));
    }

    #[test]
    fn accounts_never_see_each_other() {
        let mut r = Router::new();
        let (htx, mut hrx) = conn();
        let (dtx, mut drx) = conn();
        let h = r.join("alice", Role::Host, peer("mac"), htx);
        let d = r.join("bob", Role::Device, peer("phone"), dtx);
        // Bob names Alice's host id: it is not his host.
        r.route(&d, req("1", "mac")).unwrap();
        assert!(drain(&mut hrx).is_empty());
        assert_eq!(drain(&mut drx), vec![Frame::fail("1", "host-offline")]);
        r.route(&h, Frame::Evt { name: "changed".into(), payload: json!([]), to: None }).unwrap();
        assert!(drain(&mut drx).is_empty());
        assert!(r.hosts("bob").is_empty());
    }

    #[test]
    fn roles_cannot_send_each_others_frames() {
        let mut r = Router::new();
        let (htx, _h) = conn();
        let (dtx, _d) = conn();
        let h = r.join("a", Role::Host, peer("mac"), htx);
        let d = r.join("a", Role::Device, peer("phone"), dtx);
        assert!(r.route(&d, Frame::Evt { name: "x".into(), payload: Value::Null, to: None }).is_err(), "a phone cannot fake host events");
        assert!(r.route(&d, Frame::ok("1", Value::Null)).is_err());
        assert!(r.route(&h, req("1", "mac")).is_err(), "a host does not send requests");
    }

    #[test]
    fn a_reconnect_replaces_the_old_connection_and_the_old_one_leaving_changes_nothing() {
        let mut r = Router::new();
        let (a, mut arx) = conn();
        let (b, _brx) = conn();
        let old = r.join("acct", Role::Host, peer("mac"), a);
        let _new = r.join("acct", Role::Host, peer("mac"), b);
        assert!(matches!(drain(&mut arx)[0], Frame::Error { .. }));
        r.leave(&old);
        assert_eq!(r.hosts("acct"), vec![peer("mac")], "the new connection is still there");
    }

    #[test]
    fn a_duplicate_request_id_is_refused_and_a_slow_peer_does_not_block_others() {
        let mut r = Router::new();
        let (htx, _hrx) = conn();
        let (dtx, _drx) = conn();
        r.join("a", Role::Host, peer("mac"), htx);
        let d = r.join("a", Role::Device, peer("phone"), dtx);
        r.route(&d, req("1", "mac")).unwrap();
        assert!(r.route(&d, req("1", "mac")).is_err());
        // A host whose queue is full: the request fails as offline instead of piling up.
        let (full, _keep) = channel(1);
        let mut r2 = Router::new();
        let (dtx2, mut drx2) = conn();
        r2.join("a", Role::Host, peer("slow"), full.clone());
        full.try_send(Frame::error("fill")).unwrap();
        let d2 = r2.join("a", Role::Device, peer("phone"), dtx2);
        r2.route(&d2, req("9", "slow")).unwrap();
        assert_eq!(drain(&mut drx2), vec![Frame::fail("9", "host-offline")]);
    }
}
