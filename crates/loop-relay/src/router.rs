//! Who is connected and where a frame goes. Pure bookkeeping over channels, no sockets, so every
//! rule is a plain unit test. One account never sees another's hosts or devices.

use loop_proto::{Frame, Kind, Peer, Role};
use std::collections::HashMap;
use tokio::sync::mpsc::{Sender, error::TrySendError};

/// Frames queued for one connection. A peer that falls this far behind is cut off, never skipped: a
/// lost sealed frame leaves a gap in the receiver's session counter and every later frame fails.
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
    /// What each online host last said about its next work (`Status`).
    status: HashMap<String, Option<i64>>,
    /// Hosts that dropped, by id, until they come back.
    offline: HashMap<String, Offline>,
}

struct Offline {
    peer: Peer,
    since: i64,
    next_task_at: Option<i64>,
    alerted: bool,
}

/// When an offline computer is worth telling the user about.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub struct AlertPolicy {
    /// Offline at least this long (ms)…
    pub offline_after: i64,
    /// …with work due within this long from now (or already overdue).
    pub horizon: i64,
    /// Forget a computer that never came back after this long.
    pub forget_after: i64,
}

impl Default for AlertPolicy {
    fn default() -> Self {
        AlertPolicy {
            offline_after: 5 * 60_000,
            horizon: 30 * 60_000,
            forget_after: 14 * 86_400_000,
        }
    }
}

/// A computer that dropped with work about to be missed.
#[derive(Clone, Debug, PartialEq, Eq)]
pub struct Alert {
    pub account: String,
    pub host: Peer,
    pub since: i64,
    pub next_task_at: Option<i64>,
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

/// What happened to a frame offered to a connection.
#[derive(Clone, Copy, PartialEq, Eq, Debug)]
enum Push {
    Sent,
    /// The connection is ending.
    Closed,
    /// Its queue is full: it is hopelessly behind and the frame was not queued.
    Behind,
}

fn try_push(c: &Conn, f: Frame) -> Push {
    match c.tx.try_send(f) {
        Ok(()) => Push::Sent,
        Err(TrySendError::Full(_)) => Push::Behind,
        Err(TrySendError::Closed(_)) => Push::Closed,
    }
}

/// Queue a frame for a connection. `false` = it is gone or hopelessly behind.
fn push(c: &Conn, f: Frame) -> bool {
    try_push(c, f) == Push::Sent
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
        let session = Session {
            account: account.to_string(),
            role,
            id: peer.id.clone(),
            epoch,
        };
        match role {
            Role::Host => {
                a.offline.remove(&peer.id); // it is back
                if let Some(old) = a.hosts.insert(
                    peer.id.clone(),
                    Conn {
                        peer: peer.clone(),
                        tx: tx.clone(),
                        epoch,
                    },
                ) {
                    let _ = push(&old, Frame::error("replaced by a newer connection"));
                } else {
                    for d in a.devices.values() {
                        push(
                            d,
                            Frame::Presence {
                                host: peer.clone(),
                                online: true,
                            },
                        );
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
        let mut v: Vec<Peer> = self
            .accounts
            .get(account)
            .map(|a| a.hosts.values().map(|c| c.peer.clone()).collect())
            .unwrap_or_default();
        v.sort_by(|a, b| a.id.cmp(&b.id));
        v
    }

    /// A connection ended. Devices waiting on a host that left are told the host is offline.
    pub fn leave(&mut self, s: &Session, now: i64) {
        let Some(a) = self.accounts.get_mut(&s.account) else {
            return;
        };
        match s.role {
            Role::Host => {
                if a.hosts.get(&s.id).map(|c| c.epoch) != Some(s.epoch) {
                    return; // already replaced
                }
                let gone = a.hosts.remove(&s.id).unwrap();
                // Remember it dropped, with what it last said about its next work: `due_alerts` decides.
                let next_task_at = a.status.remove(&s.id).flatten();
                a.offline.insert(
                    s.id.clone(),
                    Offline {
                        peer: gone.peer.clone(),
                        since: now,
                        next_task_at,
                        alerted: false,
                    },
                );
                let waiting: Vec<(String, String)> = a
                    .pending
                    .keys()
                    .filter(|(h, _)| *h == s.id)
                    .cloned()
                    .collect();
                for key in waiting {
                    if let Some(device) = a.pending.remove(&key) {
                        if let Some(d) = a.devices.get(&device) {
                            push(d, Frame::nack(key.1, "host-offline"));
                        }
                    }
                }
                for d in a.devices.values() {
                    push(
                        d,
                        Frame::Presence {
                            host: gone.peer.clone(),
                            online: false,
                        },
                    );
                }
            }
            Role::Device => {
                if a.devices.get(&s.id).map(|c| c.epoch) != Some(s.epoch) {
                    return;
                }
                Self::forget_device(a, &s.id);
            }
        }
        if a.hosts.is_empty() && a.devices.is_empty() && a.offline.is_empty() {
            self.accounts.remove(&s.account);
        }
    }

    /// A device is gone (it left, or was cut off): requests waiting on it are void and the hosts are
    /// told, so they end its session.
    fn forget_device(a: &mut Acct, id: &str) {
        a.devices.remove(id);
        a.pending.retain(|_, device| device.as_str() != id);
        for h in a.hosts.values() {
            push(
                h,
                Frame::Gone {
                    device: id.to_string(),
                },
            );
        }
    }

    /// Close a phone's connection because a sealed frame for it, or from it, could not be queued.
    /// Skipping the frame would break its session for good; closing makes it reconnect and start
    /// a new one.
    fn cut_device(&mut self, account: &str, id: &str) {
        let Some(a) = self.accounts.get_mut(account) else {
            return;
        };
        if !a.devices.contains_key(id) {
            return;
        }
        log::warn!("cutting {id} off: a connection too far behind to keep its session in order");
        Self::forget_device(a, id);
    }

    /// Computers that have been offline long enough, with work about to be missed, and have not
    /// been reported yet. Each is reported once per outage: connected phones get an `Alert` frame
    /// and the caller gets the list (to push to phones that are not connected). Also forgets
    /// computers that never came back.
    pub fn due_alerts(&mut self, now: i64, p: &AlertPolicy) -> Vec<Alert> {
        let mut out = vec![];
        for (account, a) in self.accounts.iter_mut() {
            a.offline.retain(|_, o| now - o.since < p.forget_after);
            for o in a.offline.values_mut() {
                let overdue_soon = o
                    .next_task_at
                    .map(|t| t <= now + p.horizon)
                    .unwrap_or(false);
                if !o.alerted && now - o.since >= p.offline_after && overdue_soon {
                    o.alerted = true;
                    let f = Frame::Alert {
                        kind: "host-offline".into(),
                        host: o.peer.clone(),
                        since: o.since,
                        next_task_at: o.next_task_at,
                    };
                    for d in a.devices.values() {
                        push(d, f.clone());
                    }
                    out.push(Alert {
                        account: account.clone(),
                        host: o.peer.clone(),
                        since: o.since,
                        next_task_at: o.next_task_at,
                    });
                }
            }
        }
        self.accounts
            .retain(|_, a| !(a.hosts.is_empty() && a.devices.is_empty() && a.offline.is_empty()));
        out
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
        let mut cut = vec![];
        let r = self.route_frame(s, f, &mut cut);
        for id in cut {
            self.cut_device(&s.account, &id);
        }
        r
    }

    /// `cut` collects the phones to close once the routing is done.
    fn route_frame(&mut self, s: &Session, f: Frame, cut: &mut Vec<String>) -> Result<(), String> {
        let Some(a) = self.accounts.get_mut(&s.account) else {
            return Err("not joined".into());
        };
        // A host says when it next has work (kept for the offline alert; not forwarded).
        if let (Role::Host, Frame::Status { next_task_at }) = (s.role, &f) {
            a.status.insert(s.id.clone(), *next_task_at);
            return Ok(());
        }
        // A host can refuse a phone's request or handshake; the refusal goes to that phone.
        if let (
            Role::Host,
            Frame::Nack {
                id,
                error,
                to: Some(to),
            },
        ) = (s.role, &f)
        {
            if let Some(d) = a.devices.get(to) {
                push(
                    d,
                    Frame::Nack {
                        id: id.clone(),
                        error: error.clone(),
                        to: None,
                    },
                );
            }
            return Ok(());
        }
        let Frame::Sealed {
            kind,
            id,
            host,
            from: _,
            to,
            body,
        } = f
        else {
            return Err(format!("a {:?} cannot send that", s.role));
        };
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
                let from = a
                    .devices
                    .get(&s.id)
                    .map(|c| c.peer.clone())
                    .ok_or("not joined")?;
                // `from` is whoever this connection really is, whatever the frame says.
                let out = Frame::Sealed {
                    kind,
                    id: id.clone(),
                    host: host.clone(),
                    from: Some(from),
                    to: None,
                    body,
                };
                let sent = a.hosts.get(&host).map(|h| try_push(h, out));
                if sent == Some(Push::Sent) {
                    if tracked {
                        a.pending.insert(key, s.id.clone());
                    }
                } else {
                    if let Some(d) = a.devices.get(&s.id) {
                        push(d, Frame::nack(id, "host-offline"));
                    }
                    // A request the host never got used up a number in this phone's session: the host would
                    // refuse everything after it. Start over.
                    if tracked && sent == Some(Push::Behind) {
                        cut.push(s.id.clone());
                    }
                }
                Ok(())
            }
            // The answer goes to whoever the relay recorded as asking, whatever the host says.
            (Role::Host, Kind::Res) => {
                if let Some(device) = a.pending.remove(&(s.id.clone(), id.clone())) {
                    if let Some(d) = a.devices.get(&device) {
                        let f = Frame::Sealed {
                            kind,
                            id,
                            host: s.id.clone(),
                            from: None,
                            to: Some(device.clone()),
                            body,
                        };
                        if try_push(d, f) == Push::Behind {
                            cut.push(device);
                        }
                    }
                }
                Ok(()) // an answer nobody waits for (the device left) is dropped
            }
            // Handshake replies and events are encrypted for one phone's session: they name it.
            (Role::Host, Kind::Hs2 | Kind::Evt) => {
                let Some(to) = to else {
                    return Err("hs2 and evt must name a device".into());
                };
                if let Some(d) = a.devices.get(&to) {
                    let f = Frame::Sealed {
                        kind,
                        id,
                        host: s.id.clone(),
                        from: None,
                        to: Some(to.clone()),
                        body,
                    };
                    // Events and answers carry a number in the phone's session: one lost frame breaks every later one.
                    if try_push(d, f) == Push::Behind && kind == Kind::Evt {
                        cut.push(to);
                    }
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
    use tokio::sync::mpsc::{Receiver, channel, error::TryRecvError};

    fn peer(id: &str) -> Peer {
        Peer {
            id: id.into(),
            name: format!("name-{id}"),
        }
    }
    fn conn() -> (Sender<Frame>, Receiver<Frame>) {
        channel(QUEUE)
    }
    fn sealed(kind: Kind, id: &str, host: &str, to: Option<&str>) -> Frame {
        Frame::Sealed {
            kind,
            id: id.into(),
            host: host.into(),
            from: None,
            to: to.map(String::from),
            body: "c2VjcmV0".into(),
        }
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
            [
                Frame::Sealed {
                    kind: Kind::Req,
                    id,
                    from,
                    body,
                    ..
                },
            ] => assert_eq!(
                (id.as_str(), from.clone(), body.as_str()),
                ("1", Some(peer("phone")), "c2VjcmV0")
            ),
            f => panic!("{f:?}"),
        }
        // The host says nothing about who it answers; the relay uses its own record.
        r.route(&h, sealed(Kind::Res, "1", "mac", None)).unwrap();
        assert!(
            matches!(&drain(&mut drx)[..], [Frame::Sealed { kind: Kind::Res, to: Some(t), .. }] if t == "phone")
        );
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
        let forged = Frame::Sealed {
            kind: Kind::Hs1,
            id: "1".into(),
            host: "mac".into(),
            from: Some(peer("someone-else")),
            to: None,
            body: "x".into(),
        };
        r.route(&d, forged).unwrap();
        assert!(
            matches!(&drain(&mut hrx)[..], [Frame::Sealed { from: Some(p), .. }] if p.id == "phone")
        );
    }

    #[test]
    fn asking_an_offline_host_fails_at_once_for_a_request_and_a_handshake() {
        let mut r = Router::new();
        let (dtx, mut drx) = conn();
        let d = r.join("acct", Role::Device, peer("phone"), dtx);
        r.route(&d, sealed(Kind::Req, "1", "mac", None)).unwrap();
        r.route(&d, sealed(Kind::Hs1, "2", "mac", None)).unwrap();
        assert_eq!(
            drain(&mut drx),
            vec![
                Frame::nack("1", "host-offline"),
                Frame::nack("2", "host-offline")
            ]
        );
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
        r.leave(&h, 0);
        let got = drain(&mut drx);
        assert!(got.contains(&Frame::nack("1", "host-offline")));
        assert!(got.contains(&Frame::nack("2", "host-offline")));
        assert!(got.contains(&Frame::Presence {
            host: peer("mac"),
            online: false
        }));
        assert!(r.hosts("acct").is_empty());
    }

    #[test]
    fn devices_are_told_when_a_host_comes_online() {
        let mut r = Router::new();
        let (dtx, mut drx) = conn();
        r.join("acct", Role::Device, peer("phone"), dtx);
        let (htx, _hrx) = conn();
        r.join("acct", Role::Host, peer("mac"), htx);
        assert_eq!(
            drain(&mut drx),
            vec![Frame::Presence {
                host: peer("mac"),
                online: true
            }]
        );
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
        r.route(&h, sealed(Kind::Evt, "e", "mac", Some("p2")))
            .unwrap();
        r.route(&h, sealed(Kind::Hs2, "h", "mac", Some("p1")))
            .unwrap();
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
        assert!(
            r.route(&d, sealed(Kind::Evt, "x", "mac", Some("phone")))
                .is_err(),
            "a phone cannot fake host events"
        );
        assert!(r.route(&d, sealed(Kind::Res, "1", "mac", None)).is_err());
        assert!(
            r.route(&d, sealed(Kind::Hs2, "1", "mac", Some("phone")))
                .is_err()
        );
        assert!(
            r.route(&h, sealed(Kind::Req, "1", "mac", None)).is_err(),
            "a host does not send requests"
        );
        assert!(r.route(&h, sealed(Kind::Hs1, "1", "mac", None)).is_err());
        assert!(
            r.route(
                &d,
                Frame::Presence {
                    host: peer("x"),
                    online: true
                }
            )
            .is_err(),
            "only sealed frames are routed"
        );
        assert!(
            r.route(
                &d,
                Frame::Nack {
                    id: "1".into(),
                    error: "x".into(),
                    to: Some("phone".into())
                }
            )
            .is_err(),
            "a phone cannot refuse on the host's behalf"
        );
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
        r.leave(&old, 0);
        assert!(
            drain(&mut hrx).is_empty(),
            "the phone is still there on its new connection"
        );
        r.leave(&new, 0);
        assert_eq!(
            drain(&mut hrx),
            vec![Frame::Gone {
                device: "phone".into()
            }]
        );
    }

    #[test]
    fn a_reconnect_replaces_the_old_connection_and_the_old_one_leaving_changes_nothing() {
        let mut r = Router::new();
        let (a, mut arx) = conn();
        let (b, _brx) = conn();
        let old = r.join("acct", Role::Host, peer("mac"), a);
        let _new = r.join("acct", Role::Host, peer("mac"), b);
        assert!(matches!(drain(&mut arx)[0], Frame::Error { .. }));
        r.leave(&old, 0);
        assert_eq!(
            r.hosts("acct"),
            vec![peer("mac")],
            "the new connection is still there"
        );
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

    #[test]
    fn a_phone_that_falls_behind_is_cut_off_instead_of_skipping_frames() {
        let mut r = Router::new();
        let (htx, mut hrx) = conn();
        let (dtx, mut drx) = channel(2);
        let h = r.join("a", Role::Host, peer("mac"), htx);
        r.join("a", Role::Device, peer("phone"), dtx);
        drain(&mut hrx);
        for i in 0..5 {
            r.route(&h, sealed(Kind::Evt, &i.to_string(), "mac", Some("phone")))
                .unwrap();
        }
        // It got the first two, in order, nothing after: its session is valid up to there.
        let ids: Vec<String> = drain(&mut drx)
            .into_iter()
            .map(|f| match f {
                Frame::Sealed { id, .. } => id,
                other => panic!("{other:?}"),
            })
            .collect();
        assert_eq!(ids, vec!["0", "1"]);
        assert!(
            matches!(drx.try_recv(), Err(TryRecvError::Disconnected)),
            "its connection was closed"
        );
        // The computer is told once, so it drops that session.
        assert_eq!(
            drain(&mut hrx),
            vec![Frame::Gone {
                device: "phone".into()
            }]
        );
        // Coming back is a fresh join, not a replacement.
        let (dtx2, mut drx2) = conn();
        r.join("a", Role::Device, peer("phone"), dtx2);
        assert!(drain(&mut drx2).is_empty());
    }

    #[test]
    fn a_request_a_stuck_host_never_got_cuts_the_phone_off_but_a_lost_handshake_does_not() {
        let mut r = Router::new();
        let (full, _keep) = channel(1);
        r.join("a", Role::Host, peer("slow"), full.clone());
        full.try_send(Frame::error("fill")).unwrap();
        let (dtx, mut drx) = conn();
        let d = r.join("a", Role::Device, peer("phone"), dtx);
        r.route(&d, sealed(Kind::Hs1, "h", "slow", None)).unwrap();
        assert_eq!(drain(&mut drx), vec![Frame::nack("h", "host-offline")]);
        assert!(
            matches!(drx.try_recv(), Err(TryRecvError::Empty)),
            "a handshake can simply be retried"
        );
        r.route(&d, sealed(Kind::Req, "9", "slow", None)).unwrap();
        assert_eq!(drain(&mut drx), vec![Frame::nack("9", "host-offline")]);
        assert!(
            matches!(drx.try_recv(), Err(TryRecvError::Disconnected)),
            "the request used a number in its session"
        );
    }

    fn status(next: Option<i64>) -> Frame {
        Frame::Status { next_task_at: next }
    }
    const MIN: i64 = 60_000;
    fn policy() -> AlertPolicy {
        AlertPolicy {
            offline_after: 5 * MIN,
            horizon: 30 * MIN,
            forget_after: 14 * 86_400_000,
        }
    }

    #[test]
    fn a_host_that_drops_with_work_coming_is_reported_once_after_the_wait() {
        let mut r = Router::new();
        let (htx, _hrx) = conn();
        let (dtx, mut drx) = conn();
        let h = r.join("acct", Role::Host, peer("mac"), htx);
        r.join("acct", Role::Device, peer("phone"), dtx);
        drain(&mut drx);
        r.route(&h, status(Some(100 * MIN))).unwrap();
        r.leave(&h, 90 * MIN); // drops 10 minutes before its next work
        drain(&mut drx);
        // Not yet: it may just be reconnecting.
        assert!(r.due_alerts(92 * MIN, &policy()).is_empty());
        assert!(drain(&mut drx).is_empty());
        // Five minutes on: report it, to the caller and to the phones that are connected.
        let got = r.due_alerts(95 * MIN, &policy());
        assert_eq!(
            got,
            vec![Alert {
                account: "acct".into(),
                host: peer("mac"),
                since: 90 * MIN,
                next_task_at: Some(100 * MIN)
            }]
        );
        assert_eq!(
            drain(&mut drx),
            vec![Frame::Alert {
                kind: "host-offline".into(),
                host: peer("mac"),
                since: 90 * MIN,
                next_task_at: Some(100 * MIN)
            }]
        );
        // …once per outage.
        assert!(r.due_alerts(200 * MIN, &policy()).is_empty());
    }

    #[test]
    fn no_alert_when_nothing_is_planned_or_the_work_is_far_off() {
        let mut r = Router::new();
        for (id, next) in [("idle", None), ("later", Some(10_000 * MIN))] {
            let (htx, _hrx) = conn();
            let h = r.join("acct", Role::Host, peer(id), htx);
            r.route(&h, status(next)).unwrap();
            r.leave(&h, 0);
        }
        assert!(r.due_alerts(60 * MIN, &policy()).is_empty());
    }

    #[test]
    fn work_that_is_already_overdue_counts() {
        let mut r = Router::new();
        let (htx, _hrx) = conn();
        let h = r.join("acct", Role::Host, peer("mac"), htx);
        r.route(&h, status(Some(MIN))).unwrap();
        r.leave(&h, 10 * MIN);
        assert_eq!(r.due_alerts(16 * MIN, &policy()).len(), 1);
    }

    #[test]
    fn a_host_that_comes_back_is_not_reported_and_a_new_outage_starts_over() {
        let mut r = Router::new();
        let (htx, _hrx) = conn();
        let h = r.join("acct", Role::Host, peer("mac"), htx);
        r.route(&h, status(Some(10 * MIN))).unwrap();
        r.leave(&h, 5 * MIN);
        let (htx2, _hrx2) = conn();
        let h2 = r.join("acct", Role::Host, peer("mac"), htx2);
        assert!(
            r.due_alerts(20 * MIN, &policy()).is_empty(),
            "back before the wait ran out"
        );
        r.route(&h2, status(Some(30 * MIN))).unwrap();
        r.leave(&h2, 40 * MIN);
        assert_eq!(
            r.due_alerts(46 * MIN, &policy()).len(),
            1,
            "a second outage is reported on its own"
        );
    }

    #[test]
    fn a_status_from_a_phone_is_refused_and_one_host_does_not_borrow_anothers_time() {
        let mut r = Router::new();
        let (htx, _h) = conn();
        let (dtx, _d) = conn();
        let h = r.join("a", Role::Host, peer("mac"), htx);
        let d = r.join("a", Role::Device, peer("phone"), dtx);
        assert!(r.route(&d, status(Some(1))).is_err());
        let (h2tx, _h2) = conn();
        let h2 = r.join("a", Role::Host, peer("box"), h2tx);
        r.route(&h, status(Some(5 * MIN))).unwrap();
        r.route(&h2, status(None)).unwrap();
        r.leave(&h2, 0);
        assert!(
            r.due_alerts(10 * MIN, &policy()).is_empty(),
            "box had nothing planned; mac is still online"
        );
    }

    #[test]
    fn a_computer_that_never_comes_back_is_forgotten() {
        let mut r = Router::new();
        let (htx, _hrx) = conn();
        let h = r.join("acct", Role::Host, peer("mac"), htx);
        r.route(&h, status(Some(MIN))).unwrap();
        r.leave(&h, 0);
        let p = AlertPolicy {
            offline_after: 365 * 86_400_000,
            ..policy()
        };
        assert!(r.due_alerts(15 * 86_400_000, &p).is_empty());
        assert!(r.accounts.is_empty(), "nothing left to remember");
    }
}
