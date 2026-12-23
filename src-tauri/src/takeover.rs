//! Who has a phone taken over. Taking over a phone makes the gateway refuse everything Loop does
//! on it (`loop_core::gateway::Takeover`, a flag). With a phone in the picture two screens can
//! both want the phone, so the lock also says **who** holds it: the holder can act, the other
//! screen only looks and may take it back (抢回), and everyone is told when it changes.

use crate::engine::Engine;
use serde::Serialize;
use serde_json::json;
use std::collections::HashMap;
use std::sync::Mutex;

/// A local window, a temporary local operation, or a paired phone.
#[derive(Clone, Debug, PartialEq, Eq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct Client {
    pub id: String,
    /// What the other screen is told: 「电脑」, 「小林的 iPhone」.
    pub name: String,
}

impl Client {
    const DESKTOP: &'static str = "desktop";
    const BUSINESS: &'static str = "business-write";

    /// This app's own window.
    pub fn desktop() -> Self {
        Client {
            id: Self::DESKTOP.into(),
            name: "电脑".into(),
        }
    }

    pub fn business() -> Self {
        Client {
            id: Self::BUSINESS.into(),
            name: "商务回复".into(),
        }
    }

    fn uses_relay(&self) -> bool {
        !matches!(self.id.as_str(), Self::DESKTOP | Self::BUSINESS)
    }
}

#[derive(Clone, Debug, PartialEq, Eq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct Holder {
    pub client: Client,
    /// ms since epoch.
    pub since: i64,
}

/// Held by someone else: its name, for the message.
#[derive(Debug, PartialEq, Eq)]
pub struct HeldBy(pub String);

impl HeldBy {
    pub fn message(&self) -> String {
        format!(
            "「{}」正在接管这部手机。要用的话先「抢回」，或等对方交还",
            self.0
        )
    }
}

/// Who holds which phone (by phone id). A phone that is not here is free.
#[derive(Default)]
pub struct Holders(Mutex<HashMap<String, Holder>>);

impl Holders {
    /// `who` takes the phone. Taking what you already hold is fine; someone else's needs `force`.
    pub fn acquire(&self, phone: &str, who: &Client, force: bool, now: i64) -> Result<(), HeldBy> {
        let mut m = self.0.lock().unwrap();
        if let Some(h) = m.get(phone) {
            if h.client.id != who.id && !force {
                return Err(HeldBy(h.client.name.clone()));
            }
            if h.client.id == who.id {
                return Ok(());
            }
        }
        m.insert(
            phone.to_string(),
            Holder {
                client: who.clone(),
                since: now,
            },
        );
        Ok(())
    }

    /// `who` hands the phone back. Only the holder can (a screen that wants it uses `acquire` with `force`).
    pub fn release(&self, phone: &str, who: &Client) -> Result<(), HeldBy> {
        let mut m = self.0.lock().unwrap();
        match m.get(phone) {
            Some(h) if h.client.id != who.id => Err(HeldBy(h.client.name.clone())),
            _ => {
                m.remove(phone);
                Ok(())
            }
        }
    }

    pub fn holder(&self, phone: &str) -> Option<Holder> {
        self.0.lock().unwrap().get(phone).cloned()
    }

    pub fn all(&self) -> Vec<(String, Holder)> {
        let mut v: Vec<_> = self
            .0
            .lock()
            .unwrap()
            .iter()
            .map(|(k, h)| (k.clone(), h.clone()))
            .collect();
        v.sort_by(|a, b| a.0.cmp(&b.0));
        v
    }

    /// A screen went away (a phone lost its connection): let go of every phone it held. Returns them.
    pub fn release_all(&self, client_id: &str) -> Vec<String> {
        self.release_where(|h| h.client.id == client_id)
    }

    /// Relay reconnects must not free a local operation between paste and send.
    pub fn release_remote(&self) -> Vec<String> {
        self.release_where(|h| h.client.uses_relay())
    }

    fn release_where(&self, gone: impl Fn(&Holder) -> bool) -> Vec<String> {
        let mut m = self.0.lock().unwrap();
        let phones: Vec<String> = m
            .iter()
            .filter(|(_, h)| gone(h))
            .map(|(k, _)| k.clone())
            .collect();
        for p in &phones {
            m.remove(p);
        }
        phones
    }
}

fn announce(engine: &Engine, phone: &str) {
    let holder = engine.holders.holder(phone);
    engine
        .bus
        .emit("takeover", json!({ "phoneId": phone, "holder": holder }));
    // Pages that only know `changed` refresh too.
    engine.bus.emit("changed", json!([]));
}

/// Take (`take`) or hand back a phone as `who`. `force` takes it from whoever holds it (抢回).
pub fn set(
    engine: &Engine,
    phone: &str,
    who: &Client,
    take: bool,
    force: bool,
) -> Result<(), String> {
    if take {
        engine
            .holders
            .acquire(phone, who, force, loop_core::runlog::now_ms())
            .map_err(|h| h.message())?;
        engine.orch.takeover(phone).take();
    } else {
        engine
            .holders
            .release(phone, who)
            .map_err(|h| h.message())?;
        engine.orch.takeover(phone).release();
        // Handing back clears any「只能由你」freeze the user just handled on that phone.
        engine
            .store
            .resolve_human_asks(phone)
            .map_err(|e| format!("{e:#}"))?;
        // Releasing a phone is the hand-off point for a run that was waiting on
        // this phone.  Kick the scheduler immediately instead of waiting for
        // the next periodic tick.
        engine
            .orch
            .tick(loop_core::runlog::now_ms())
            .map_err(|e| format!("{e:#}"))?;
    }
    announce(engine, phone);
    Ok(())
}

/// Closing setup or changing phones does not acknowledge pending human tasks.
pub fn end_setup(engine: &Engine, phone: &str) -> Result<(), String> {
    end_temporary(engine, phone, &Client::desktop())
}

pub fn end_temporary(engine: &Engine, phone: &str, client: &Client) -> Result<(), String> {
    engine
        .holders
        .release(phone, client)
        .map_err(|h| h.message())?;
    back_to_loop(engine, vec![phone.to_owned()]);
    Ok(())
}

/// A phone's screen went away (its connection ended, or it was forgotten): what it held goes back to Loop.
/// Unlike handing back by hand, this leaves the 「需要你」 items on those phones open: nobody handled them.
pub fn drop_client(engine: &Engine, client_id: &str) {
    engine.rtc.close(client_id);
    back_to_loop(engine, engine.holders.release_all(client_id));
}

/// The link to the phones is down: a phone cannot use what it holds, nor hand it back.
pub fn drop_remote(engine: &Engine) {
    engine.rtc.close_all();
    back_to_loop(engine, engine.holders.release_remote());
}

fn back_to_loop(engine: &Engine, phones: Vec<String>) {
    for phone in phones {
        // The window may have taken it since (抢回): then the gateway must keep refusing.
        if engine.holders.holder(&phone).is_none() {
            engine.orch.takeover(&phone).release();
        }
        announce(engine, &phone);
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn phone() -> Client {
        Client {
            id: "p1".into(),
            name: "小林的 iPhone".into(),
        }
    }

    #[test]
    fn a_free_phone_can_be_taken_and_handed_back_by_the_same_screen() {
        let h = Holders::default();
        assert_eq!(h.acquire("a", &Client::desktop(), false, 1), Ok(()));
        assert_eq!(h.holder("a").unwrap().client, Client::desktop());
        assert_eq!(
            h.acquire("a", &Client::desktop(), false, 2),
            Ok(()),
            "taking again is fine"
        );
        assert_eq!(
            h.holder("a").unwrap().since,
            1,
            "…and does not move the start time"
        );
        assert_eq!(h.release("a", &Client::desktop()), Ok(()));
        assert!(h.holder("a").is_none());
    }

    #[test]
    fn the_other_screen_cannot_take_or_release_until_it_takes_it_back() {
        let h = Holders::default();
        h.acquire("a", &phone(), false, 1).unwrap();
        assert_eq!(
            h.acquire("a", &Client::desktop(), false, 2),
            Err(HeldBy("小林的 iPhone".into()))
        );
        assert_eq!(
            h.release("a", &Client::desktop()),
            Err(HeldBy("小林的 iPhone".into()))
        );
        assert_eq!(h.holder("a").unwrap().client, phone(), "nothing changed");
        // 抢回
        assert_eq!(h.acquire("a", &Client::desktop(), true, 3), Ok(()));
        let now = h.holder("a").unwrap();
        assert_eq!((now.client, now.since), (Client::desktop(), 3));
        assert!(
            h.release("a", &phone()).is_err(),
            "the old holder no longer can"
        );
    }

    #[test]
    fn phones_are_independent() {
        let h = Holders::default();
        h.acquire("a", &phone(), false, 1).unwrap();
        assert_eq!(h.acquire("b", &Client::desktop(), false, 1), Ok(()));
        assert_eq!(
            h.all()
                .iter()
                .map(|(p, x)| (p.as_str(), x.client.id.as_str()))
                .collect::<Vec<_>>(),
            vec![("a", "p1"), ("b", "desktop")]
        );
    }

    #[test]
    fn a_dropped_screen_lets_go_of_everything_it_held() {
        let h = Holders::default();
        h.acquire("a", &phone(), false, 1).unwrap();
        h.acquire("b", &phone(), false, 1).unwrap();
        h.acquire("c", &Client::desktop(), false, 1).unwrap();
        let mut gone = h.release_all("p1");
        gone.sort();
        assert_eq!(gone, vec!["a", "b"]);
        assert_eq!(h.all().len(), 1);
        assert!(
            h.release("a", &Client::desktop()).is_ok(),
            "releasing a free phone is a no-op"
        );
    }

    #[test]
    fn losing_the_link_frees_what_phones_hold_but_not_what_the_window_holds() {
        let h = Holders::default();
        h.acquire("a", &phone(), false, 1).unwrap();
        h.acquire(
            "b",
            &Client {
                id: "p2".into(),
                name: "小周的 Pixel".into(),
            },
            false,
            1,
        )
        .unwrap();
        h.acquire("c", &Client::desktop(), false, 1).unwrap();
        let mut gone = h.release_remote();
        gone.sort();
        assert_eq!(gone, vec!["a", "b"]);
        assert_eq!(h.holder("c").unwrap().client, Client::desktop());
        assert!(h.release_remote().is_empty(), "nothing left to free");
    }

    #[test]
    fn relay_disconnect_during_business_write_keeps_the_same_local_holder() {
        let h = Holders::default();
        let business = Client::business();
        h.acquire("a", &business, false, 1).unwrap();
        let writing = h.holder("a").unwrap();
        h.acquire("b", &phone(), false, 2).unwrap();
        assert_eq!(h.release_remote(), vec!["b"]);
        assert!(h.release_remote().is_empty());
        assert_eq!(h.holder("a"), Some(writing));
        h.release("a", &business).unwrap();
        assert!(h.holder("a").is_none());
    }

    #[test]
    fn real_takeover_still_interrupts_business_and_survives_its_cleanup() {
        let h = Holders::default();
        let business = Client::business();
        h.acquire("a", &business, false, 1).unwrap();
        let writing = h.holder("a").unwrap();
        h.acquire("a", &Client::desktop(), true, 2).unwrap();
        assert_ne!(h.holder("a"), Some(writing));
        assert!(h.release("a", &business).is_err());
        assert_eq!(h.holder("a").unwrap().client, Client::desktop());
    }

    #[test]
    fn the_message_names_who_holds_it() {
        assert!(
            HeldBy("小林的 iPhone".into())
                .message()
                .contains("小林的 iPhone")
        );
    }
}
