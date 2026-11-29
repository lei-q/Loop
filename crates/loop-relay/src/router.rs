//! Who is connected and where a frame goes. Pure bookkeeping over channels, no sockets, so every
//! rule is a plain unit test. One account never sees another's hosts or devices.

use loop_proto::{Frame, Kind, Peer, Role};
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
                            push(d, Frame::nack(key.1, "host-offline"));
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
                for h in a.hosts.values() {
                    push(h, Frame::Gone { device: s.id.clone() });
                }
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

    /// Route a frame from a joined connection. `Err` = refused; the caller tells the sender and
    /// closes the connection. The relay reads only the envelope: `kind`, `id`, `host`, `to`.
    pub fn route(&mut self, s: &Session, f: Frame) -> Result<(), String> {
        let Some(a) = self.accounts.get_mut(&s.account) else { return Err("not joined".into()) };
        // A host can refuse a phone's request or handshake; the refusal goes to that phone.
        if let (Role::Host, Frame::Nack { id, error, to: Some(to) }) = (s.role, &f) {
            if let Some(d) = a.devices.get(to) {
                push(d, Frame::Nack { id: id.clone(), error: error.clone(), to: None });
            }
            return Ok(());
        }
        let Frame::Sealed { kind, id, host, from: _, to, body } = f else { return Err(format!("a {:?} cannot send that", s.role)) };
        match (s.role, kind) {
            // A phone talks to one of its account's hosts.
            (Role::Device, Kind::Hs1 | Kind::Hs1Pair | Kind::Req) => {
                let tracked = kind == Kind::Req;
                let key = (host.clone(), id.clone());
                if tracked {
                    if a.pending.contains_key(&key) {
                        return Err(format!("request id {id} is already waiting"));
                    }
                    if a.pending.len() >= MAX_PENDING {
                        return Err("too many requests waiting".into());
                    }
                }
                let from = a.devices.get(&s.id).map(|c| c.peer.clone()).ok_or("not joined")?;
                // `from` is whoever this connection really is, whatever the frame says.
                let out = Frame::Sealed { kind, id: id.clone(), host: host.clone(), from: Some(from), to: None, body };
                let delivered = a.hosts.get(&host).map(|h| push(h, out)).unwrap_or(false);
                if delivered {
                    if tracked {
                        a.pending.insert(key, s.id.clone());
                    }
                } else if let Some(d) = a.devices.get(&s.id) {
                    push(d, Frame::nack(id, "host-offline"));
                }
                Ok(())
            }
            // The answer goes to whoever the relay recorded as asking, whatever the host says.
            (Role::Host, Kind::Res) => {
                if let Some(device) = a.pending.remove(&(s.id.clone(), id.clone())) {
                    if let Some(d) = a.devices.get(&device) {
                        push(d, Frame::Sealed { kind, id, host: s.id.clone(), from: None, to: Some(device), body });
                    }
                }
                Ok(()) // an answer nobody waits for (the device left) is dropped
            }
            // Handshake replies and events are encrypted for one phone's session: they name it.
            (Role::Host, Kind::Hs2 | Kind::Evt) => {
                let Some(to) = to else { return Err("hs2 and evt must name a device".into()) };
                if let Some(d) = a.devices.get(&to) {
                    push(d, Frame::Sealed { kind, id, host: s.id.clone(), from: None, to: Some(to), body });
                }
                Ok(())
            }
            (role, kind) => Err(format!("a {role:?} cannot send {kind:?}")),
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use tokio::sync::mpsc::{Receiver, channel};

    fn peer(id: &str) -> Peer {
        Peer { id: id.into(), name: format!("name-{id}") }
    }
    fn conn() -> (Sender<Frame>, Receiver<Frame>) {
        channel(QUEUE)
    }
    fn sealed(kind: Kind, id: &str, host: &str, to: Option<&str>) -> Frame {
        Frame::Sealed { kind, id: id.into(), host: host.into(), from: None, to: to.map(String::from), body: "c2VjcmV0".into() }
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
        r.route(&d, sealed(Kind::Req, "1", "mac", None)).unwrap();
        match &drain(&mut hrx)[..] {
            [Frame::Sealed { kind: Kind::Req, id, from, body, .. }] => assert_eq!((id.as_str(), from.clone(), body.as_str()), ("1", Some(peer("phone")), "c2VjcmV0")),
            f => panic!("{f:?}"),
        }
        // The host says nothing about who it answers; the relay uses its own record.
        r.route(&h, sealed(Kind::Res, "1", "mac", None)).unwrap();
        assert!(matches!(&drain(&mut drx)[..], [Frame::Sealed { kind: Kind::Res, to: Some(t), .. }] if t == "phone"));
        // Answering twice does nothing.
        r.route(&h, sealed(Kind::Res, "1", "mac", None)).unwrap();
        assert!(drain(&mut drx).is_empty());
    }

    #[test]
    fn a_device_cannot_forge_where_a_request_came_from() {
        let mut r = Router::new();
        let (htx, mut hrx) = conn();
        let (dtx, _drx) = conn();
        r.join("acct", Role::Host, peer("mac"), htx);
        let d = r.join("acct", Role::Device, peer("phone"), dtx);
        let forged = Frame::Sealed { kind: Kind::Hs1, id: "1".into(), host: "mac".into(), from: Some(peer("someone-else")), to: None, body: "x".into() };
        r.route(&d, forged).unwrap();
        assert!(matches!(&drain(&mut hrx)[..], [Frame::Sealed { from: Some(p), .. }] if p.id == "phone"));
    }

    #[test]
    fn asking_an_offline_host_fails_at_once_for_a_request_and_a_handshake() {
        let mut r = Router::new();
        let (dtx, mut drx) = conn();
        let d = r.join("acct", Role::Device, peer("phone"), dtx);
        r.route(&d, sealed(Kind::Req, "1", "mac", None)).unwrap();
        r.route(&d, sealed(Kind::Hs1, "2", "mac", None)).unwrap();
        assert_eq!(drain(&mut drx), vec![Frame::nack("1", "host-offline"), Frame::nack("2", "host-offline")]);
    }

    #[test]
    fn a_host_that_leaves_fails_what_was_waiting_and_tells_the_devices() {
        let mut r = Router::new();
        let (htx, _hrx) = conn();
        let (dtx, mut drx) = conn();
        let h = r.join("acct", Role::Host, peer("mac"), htx);
        let d = r.join("acct", Role::Device, peer("phone"), dtx);
        drain(&mut drx);
        r.route(&d, sealed(Kind::Req, "1", "mac", None)).unwrap();
        r.route(&d, sealed(Kind::Req, "2", "mac", None)).unwrap();
        r.leave(&h);
        let got = drain(&mut drx);
        assert!(got.contains(&Frame::nack("1", "host-offline")));
        assert!(got.contains(&Frame::nack("2", "host-offline")));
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
    fn events_and_handshake_replies_go_to_the_one_device_they_name() {
        let mut r = Router::new();
        let (htx, _hrx) = conn();
        let (d1, mut r1) = conn();
        let (d2, mut r2) = conn();
        let h = r.join("acct", Role::Host, peer("mac"), htx);
        r.join("acct", Role::Device, peer("p1"), d1);
        r.join("acct", Role::Device, peer("p2"), d2);
        drain(&mut r1);
        drain(&mut r2);
        r.route(&h, sealed(Kind::Evt, "e", "mac", Some("p2"))).unwrap();
        r.route(&h, sealed(Kind::Hs2, "h", "mac", Some("p1"))).unwrap();
        assert_eq!((drain(&mut r1).len(), drain(&mut r2).len()), (1, 1));
        // An event for "everyone" cannot exist: each phone has its own key.
        assert!(r.route(&h, sealed(Kind::Evt, "e", "mac", None)).is_err());
    }

    #[test]
    fn accounts_never_see_each_other() {
        let mut r = Router::new();
        let (htx, mut hrx) = conn();
        let (dtx, mut drx) = conn();
        r.join("alice", Role::Host, peer("mac"), htx);
        let d = r.join("bob", Role::Device, peer("phone"), dtx);
        // Bob names Alice's host id: it is not his host.
        r.route(&d, sealed(Kind::Req, "1", "mac", None)).unwrap();
        assert!(drain(&mut hrx).is_empty());
        assert_eq!(drain(&mut drx), vec![Frame::nack("1", "host-offline")]);
        assert!(r.hosts("bob").is_empty());
    }

    #[test]
    fn roles_cannot_send_each_others_kinds() {
        let mut r = Router::new();
        let (htx, _h) = conn();
        let (dtx, _d) = conn();
        let h = r.join("a", Role::Host, peer("mac"), htx);
        let d = r.join("a", Role::Device, peer("phone"), dtx);
        assert!(r.route(&d, sealed(Kind::Evt, "x", "mac", Some("phone"))).is_err(), "a phone cannot fake host events");
        assert!(r.route(&d, sealed(Kind::Res, "1", "mac", None)).is_err());
        assert!(r.route(&d, sealed(Kind::Hs2, "1", "mac", Some("phone"))).is_err());
        assert!(r.route(&h, sealed(Kind::Req, "1", "mac", None)).is_err(), "a host does not send requests");
        assert!(r.route(&h, sealed(Kind::Hs1, "1", "mac", None)).is_err());
        assert!(r.route(&d, Frame::Presence { host: peer("x"), online: true }).is_err(), "only sealed frames are routed");
        assert!(r.route(&d, Frame::Nack { id: "1".into(), error: "x".into(), to: Some("phone".into()) }).is_err(), "a phone cannot refuse on the host's behalf");
    }

    #[test]
    fn a_host_is_told_when_a_device_leaves_but_not_when_one_is_replaced() {
        let mut r = Router::new();
        let (htx, mut hrx) = conn();
        let (a, _arx) = conn();
        let (b, _brx) = conn();
        r.join("acct", Role::Host, peer("mac"), htx);
        let old = r.join("acct", Role::Device, peer("phone"), a);
        let new = r.join("acct", Role::Device, peer("phone"), b);
        r.leave(&old);
        assert!(drain(&mut hrx).is_empty(), "the phone is still there on its new connection");
        r.leave(&new);
        assert_eq!(drain(&mut hrx), vec![Frame::Gone { device: "phone".into() }]);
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
    fn a_duplicate_request_id_is_refused_and_a_slow_host_fails_requests_instead_of_piling_up() {
        let mut r = Router::new();
        let (htx, _hrx) = conn();
        let (dtx, _drx) = conn();
        r.join("a", Role::Host, peer("mac"), htx);
        let d = r.join("a", Role::Device, peer("phone"), dtx);
        r.route(&d, sealed(Kind::Req, "1", "mac", None)).unwrap();
        assert!(r.route(&d, sealed(Kind::Req, "1", "mac", None)).is_err());
        let (full, _keep) = channel(1);
        let mut r2 = Router::new();
        let (dtx2, mut drx2) = conn();
        r2.join("a", Role::Host, peer("slow"), full.clone());
        full.try_send(Frame::error("fill")).unwrap();
        let d2 = r2.join("a", Role::Device, peer("phone"), dtx2);
        r2.route(&d2, sealed(Kind::Req, "9", "slow", None)).unwrap();
        assert_eq!(drain(&mut drx2), vec![Frame::nack("9", "host-offline")]);
    }
}
