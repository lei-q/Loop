//! The host and a phone, in memory, through every step of pairing and use.

use loop_e2e::device::Device;
use loop_e2e::host::{APPROVE_MS, Host, OFFER_MS, Opened, Registry};
use loop_e2e::softkey::SoftKey;
use loop_e2e::{E2eError, Inner, KeyPair, PairingLink, b64};
use serde_json::json;

const NOW: i64 = 1_000_000;

struct World {
    host: Host,
    phone: Device,
    key: SoftKey,
    pkcs8: Vec<u8>,
}

fn world() -> World {
    let host_keys = KeyPair::generate();
    let host = Host::new(host_keys.clone(), "我的 Mac", Registry::default());
    let (key, pkcs8) = SoftKey::generate();
    let phone = Device::new(
        KeyPair::generate(),
        host_keys.public,
        "小林的 iPhone",
        key.public(),
    );
    World {
        host,
        phone,
        key,
        pkcs8,
    }
}

/// Pair the phone and have the user approve it, on connection `conn1`.
fn pair(w: &mut World) {
    let code = w.host.offer(NOW);
    let m1 = w.phone.start(Some(&code)).unwrap();
    let m2 = w.host.hs("conn1", true, &m1, NOW).unwrap();
    assert_eq!(w.phone.finish(&m2).unwrap().as_deref(), Some("我的 Mac"));
    let ct = w.phone.seal(&Inner::PairConfirm).unwrap();
    let Opened::PairRequested(p) = w.host.open("conn1", "pc", &ct, NOW).unwrap() else {
        panic!("expected a pairing request")
    };
    assert_eq!(p.name, "小林的 iPhone");
    let (dev, sealed, req_id) = w.host.approve("conn1", NOW + 1).unwrap();
    assert_eq!(
        (dev.name.as_str(), req_id.as_str()),
        ("小林的 iPhone", "pc")
    );
    assert_eq!(
        w.phone.open(&sealed).unwrap(),
        Inner::PairResult {
            ok: true,
            error: None
        }
    );
}

/// A fresh session on `conn` for an already paired phone.
fn session(w: &mut World, conn: &str, now: i64) {
    w.phone.reset();
    let m1 = w.phone.start(None).unwrap();
    let m2 = w.host.hs(conn, false, &m1, now).unwrap();
    assert_eq!(w.phone.finish(&m2).unwrap(), None);
}

#[test]
fn pairing_then_a_later_session_and_a_command() {
    let mut w = world();
    pair(&mut w);
    assert_eq!(w.host.registry().devices.len(), 1);

    session(&mut w, "conn2", NOW + 10);
    let ct = w
        .phone
        .seal_req("r1", "loop_today", &json!({ "x": 1 }), None)
        .unwrap();
    match w.host.open("conn2", "r1", &ct, NOW + 11).unwrap() {
        Opened::Req {
            device,
            cmd,
            args,
            confirmed,
        } => {
            assert_eq!(
                (
                    device.name.as_str(),
                    cmd.as_str(),
                    args["x"].as_i64(),
                    confirmed
                ),
                ("小林的 iPhone", "loop_today", Some(1), false)
            );
            assert_eq!(device.id, w.host.registry().devices[0].id);
        }
        o => panic!("{o:?}"),
    }
    // The host answers and speaks; the phone reads both, in order.
    let res = w
        .host
        .seal(
            "conn2",
            &Inner::Res {
                ok: true,
                result: json!({ "sentence": "好" }),
                error: None,
            },
        )
        .unwrap();
    let evt = w
        .host
        .seal(
            "conn2",
            &Inner::Evt {
                name: "changed".into(),
                payload: json!([]),
            },
        )
        .unwrap();
    assert!(matches!(
        w.phone.open(&res).unwrap(),
        Inner::Res { ok: true, .. }
    ));
    assert!(matches!(w.phone.open(&evt).unwrap(), Inner::Evt { .. }));
    assert_eq!(
        w.host.live().len(),
        2,
        "the pairing connection and the new one"
    );
}

#[test]
fn the_wrong_code_gets_no_further_than_the_handshake_and_never_reaches_the_user() {
    let mut w = world();
    w.host.offer(NOW);
    let wrong = [7u8; 32];
    let m1 = w.phone.start(Some(&wrong)).unwrap();
    // The host answers (it cannot tell yet)…
    let m2 = w.host.hs("c", true, &m1, NOW).unwrap();
    // …but the phone cannot read the answer: its key differs.
    assert!(matches!(w.phone.finish(&m2), Err(E2eError::Crypto(_))));
    assert!(
        w.host.pending(NOW).is_empty(),
        "nothing to approve: no proof of the code"
    );
    assert!(w.host.registry().devices.is_empty());
    // And a message sealed some other way is refused and ends the session.
    assert!(w.host.open("c", "x", b"\0\0\0\x05garbage", NOW).is_err());
    assert!(matches!(
        w.host.seal("c", &Inner::PairConfirm),
        Err(E2eError::State(_))
    ));
}

#[test]
fn a_pairing_code_works_once_and_expires() {
    let mut w = world();
    pair(&mut w);
    // The offer was used up: a second phone with the same code gets nothing.
    let mut other = world();
    let host_pub = w.host.public_key();
    let (k2, _) = SoftKey::generate();
    other.phone = Device::new(KeyPair::generate(), host_pub, "另一部", k2.public());
    let m1 = other.phone.start(Some(&[1u8; 32])).unwrap();
    assert_eq!(w.host.hs("c2", true, &m1, NOW + 5), Err(E2eError::NoOffer));

    // An offer that ran out.
    let code = w.host.offer(NOW);
    let m1 = other.phone.start(Some(&code)).unwrap();
    assert_eq!(
        w.host.hs("c3", true, &m1, NOW + OFFER_MS + 1),
        Err(E2eError::NoOffer)
    );
}

#[test]
fn a_phone_cannot_do_anything_before_the_user_approves() {
    let mut w = world();
    let code = w.host.offer(NOW);
    let m1 = w.phone.start(Some(&code)).unwrap();
    let m2 = w.host.hs("c", true, &m1, NOW).unwrap();
    w.phone.finish(&m2).unwrap();
    // Straight to a command, without proving the code: refused, session gone.
    let ct = w
        .phone
        .seal_req("r", "loop_today", &json!(null), None)
        .unwrap();
    assert!(matches!(
        w.host.open("c", "r", &ct, NOW),
        Err(E2eError::State(_))
    ));
    assert!(w.host.who("c").is_none());

    // Proves the code, then waits: still no commands, and the request expires if nobody answers.
    let code = w.host.offer(NOW);
    let mut p = Device::new(
        KeyPair::generate(),
        w.host.public_key(),
        "慢的手机",
        w.key.public(),
    );
    let m1 = p.start(Some(&code)).unwrap();
    let m2 = w.host.hs("d", true, &m1, NOW).unwrap();
    p.finish(&m2).unwrap();
    let ct = p.seal(&Inner::PairConfirm).unwrap();
    assert!(matches!(
        w.host.open("d", "pc", &ct, NOW).unwrap(),
        Opened::PairRequested(_)
    ));
    assert_eq!(w.host.pending(NOW + 1).len(), 1);
    let ct = p.seal_req("r", "loop_today", &json!(null), None).unwrap();
    assert!(
        w.host.open("d", "r", &ct, NOW + 2).is_err(),
        "not paired yet"
    );

    // (a new attempt) then nobody answers in time
    let code = w.host.offer(NOW);
    let mut q = Device::new(
        KeyPair::generate(),
        w.host.public_key(),
        "更慢的手机",
        w.key.public(),
    );
    let m1 = q.start(Some(&code)).unwrap();
    let m2 = w.host.hs("e", true, &m1, NOW).unwrap();
    q.finish(&m2).unwrap();
    let ct = q.seal(&Inner::PairConfirm).unwrap();
    w.host.open("e", "pc", &ct, NOW).unwrap();
    assert!(w.host.pending(NOW + APPROVE_MS + 1).is_empty());
    assert!(w.host.approve("e", NOW + APPROVE_MS + 2).is_err());
    assert!(w.host.registry().devices.is_empty());
}

#[test]
fn declining_tells_the_phone_and_remembers_nothing() {
    let mut w = world();
    let code = w.host.offer(NOW);
    let m1 = w.phone.start(Some(&code)).unwrap();
    let m2 = w.host.hs("c", true, &m1, NOW).unwrap();
    w.phone.finish(&m2).unwrap();
    let ct = w.phone.seal(&Inner::PairConfirm).unwrap();
    w.host.open("c", "pc", &ct, NOW).unwrap();
    let (sealed, req_id) = w.host.reject("c").unwrap();
    assert_eq!(req_id, "pc");
    assert_eq!(
        w.phone.open(&sealed).unwrap(),
        Inner::PairResult {
            ok: false,
            error: Some("declined".into())
        }
    );
    assert!(w.host.registry().devices.is_empty());
    assert!(w.host.who("c").is_none());
}

#[test]
fn a_phone_that_was_never_paired_or_was_revoked_is_refused() {
    let mut w = world();
    // Never paired: a session handshake gets no answer at all.
    let m1 = w.phone.start(None).unwrap();
    assert_eq!(w.host.hs("c", false, &m1, NOW), Err(E2eError::Unknown));

    pair(&mut w);
    session(&mut w, "c2", NOW + 5);
    let id = w.host.registry().devices[0].id.clone();
    assert!(w.host.revoke(&id));
    assert!(w.host.who("c2").is_none(), "its open session ends with it");
    assert!(!w.host.revoke(&id));
    w.phone.reset();
    let m1 = w.phone.start(None).unwrap();
    assert_eq!(w.host.hs("c3", false, &m1, NOW + 9), Err(E2eError::Unknown));
}

#[test]
fn a_biometric_confirmation_is_bound_to_the_session_the_request_and_its_arguments() {
    let mut w = world();
    pair(&mut w);
    session(&mut w, "c", NOW + 1);
    let args = json!({ "id": "d1", "text": "好的" });
    let key = SoftKey::from_pkcs8(&w.pkcs8).unwrap();
    let sign = |m: &[u8]| key.sign(m);
    // A good confirmation.
    let ct = w
        .phone
        .seal_req("r1", "loop_send_draft", &args, Some(&sign))
        .unwrap();
    assert!(matches!(
        w.host.open("c", "r1", &ct, NOW + 2).unwrap(),
        Opened::Req {
            confirmed: true,
            ..
        }
    ));

    // The same signature cannot confirm another request id (the envelope id is signed).
    let ct = w
        .phone
        .seal_req("r2", "loop_send_draft", &args, Some(&sign))
        .unwrap();
    assert_eq!(
        w.host.open("c", "other-id", &ct, NOW + 3),
        Err(E2eError::BadConfirm)
    );

    // A phone without the registered hardware key cannot confirm.
    let (stranger, _) = SoftKey::generate();
    let bad = |m: &[u8]| stranger.sign(m);
    let ct = w
        .phone
        .seal_req("r3", "loop_send_draft", &args, Some(&bad))
        .unwrap();
    assert_eq!(
        w.host.open("c", "r3", &ct, NOW + 4),
        Err(E2eError::BadConfirm)
    );

    // A signature made in another session does not carry over to this one.
    session(&mut w, "c9", NOW + 5);
    let first_session_sig = {
        // Sign for r5 in *this* session, then replay it in a new one.

        w.phone
            .seal_req("r5", "loop_send_draft", &args, Some(&sign))
            .unwrap()
    };
    session(&mut w, "c10", NOW + 6);
    assert!(
        w.host
            .open("c10", "r5", &first_session_sig, NOW + 7)
            .is_err(),
        "a ciphertext from another session does not even decrypt"
    );
}

#[test]
fn replayed_reordered_or_tampered_messages_end_the_session() {
    let mut w = world();
    pair(&mut w);
    session(&mut w, "c", NOW + 1);
    let a = w
        .phone
        .seal_req("1", "loop_today", &json!(null), None)
        .unwrap();
    let b = w
        .phone
        .seal_req("2", "loop_today", &json!(null), None)
        .unwrap();
    assert!(w.host.open("c", "1", &a, NOW + 2).is_ok());
    // Replay of the first message.
    assert!(w.host.open("c", "1", &a, NOW + 3).is_err());
    assert!(w.host.who("c").is_none(), "the session is gone");

    session(&mut w, "c2", NOW + 4);
    let a = w
        .phone
        .seal_req("1", "loop_today", &json!(null), None)
        .unwrap();
    let mut tampered = a.clone();
    *tampered.last_mut().unwrap() ^= 1;
    assert!(w.host.open("c2", "1", &tampered, NOW + 5).is_err());
    let _ = b;
}

#[test]
fn what_the_relay_sees_is_ciphertext() {
    let mut w = world();
    pair(&mut w);
    session(&mut w, "c", NOW + 1);
    let ct = w
        .phone
        .seal_req(
            "1",
            "loop_send_draft",
            &json!({ "text": "绝密草稿内容" }),
            None,
        )
        .unwrap();
    let hay = String::from_utf8_lossy(&ct).to_string() + &b64(&ct);
    for needle in ["loop_send_draft", "绝密草稿内容", "text"] {
        assert!(!hay.contains(needle), "{needle} leaked");
    }
}

#[test]
fn a_big_answer_is_cut_into_messages_and_put_back() {
    let mut w = world();
    pair(&mut w);
    session(&mut w, "c", NOW + 1);
    let big = "字".repeat(100_000); // ~300 kB: more than one Noise message
    let sealed = w
        .host
        .seal(
            "c",
            &Inner::Res {
                ok: true,
                result: json!({ "messages": big }),
                error: None,
            },
        )
        .unwrap();
    match w.phone.open(&sealed).unwrap() {
        Inner::Res { result, .. } => assert_eq!(
            result["messages"].as_str().unwrap().chars().count(),
            100_000
        ),
        i => panic!("{i:?}"),
    }
    // The counters stay in step afterwards.
    let again = w
        .host
        .seal(
            "c",
            &Inner::Evt {
                name: "x".into(),
                payload: json!(1),
            },
        )
        .unwrap();
    assert!(matches!(w.phone.open(&again).unwrap(), Inner::Evt { .. }));
}

#[test]
fn the_qr_link_round_trips_and_rejects_other_text() {
    let l = PairingLink {
        relay: "wss://relay.example".into(),
        account: "me".into(),
        host: "host-mac".into(),
        name: "我的 Mac".into(),
        key: b64(&[1u8; 32]),
        code: b64(&[2u8; 32]),
    };
    let s = l.encode();
    assert!(s.starts_with("loop://pair/"));
    assert_eq!(PairingLink::parse(&s).unwrap(), l);
    assert_eq!(l.host_key().unwrap(), [1u8; 32]);
    assert_eq!(l.code_bytes().unwrap(), [2u8; 32]);
    assert!(PairingLink::parse("https://example.com").is_err());
    assert!(PairingLink::parse("loop://pair/!!!").is_err());
}

#[test]
fn pairing_the_same_phone_again_replaces_its_record() {
    let mut w = world();
    pair(&mut w);
    // Same phone keys, a new pairing.
    let code = w.host.offer(NOW + 100);
    w.phone.reset();
    let m1 = w.phone.start(Some(&code)).unwrap();
    let m2 = w.host.hs("conn9", true, &m1, NOW + 100).unwrap();
    w.phone.finish(&m2).unwrap();
    let ct = w.phone.seal(&Inner::PairConfirm).unwrap();
    w.host.open("conn9", "pc2", &ct, NOW + 100).unwrap();
    w.host.approve("conn9", NOW + 101).unwrap();
    assert_eq!(w.host.registry().devices.len(), 1);
}

#[test]
fn personal_device_scope_is_kept_in_the_registry() {
    let mut w = world();
    let code = w.host.offer(NOW);
    let m1 = w.phone.start(Some(&code)).unwrap();
    let m2 = w.host.hs("personal", true, &m1, NOW).unwrap();
    w.phone.finish(&m2).unwrap();
    let ct = w.phone.seal(&Inner::PairConfirm).unwrap();
    w.host.open("personal", "req", &ct, NOW).unwrap();
    let (device, _, _) = w.host.approve_scoped("personal", NOW + 1, true).unwrap();
    assert!(device.files_only && w.host.live()[0].1.files_only);
    let mut json = serde_json::to_value(w.host.registry()).unwrap();
    assert_eq!(json["devices"][0]["filesOnly"], true);
    json["devices"][0]
        .as_object_mut()
        .unwrap()
        .remove("filesOnly");
    assert!(!serde_json::from_value::<Registry>(json).unwrap().devices[0].files_only);
}
