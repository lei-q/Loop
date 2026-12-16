//! A paired phone watching (and, once it has taken one over, driving) a phone's screen
//! (doc/MOBILE.md P3). The offer and answer travel as sealed commands through the relay, so the
//! connection's DTLS fingerprint is authenticated end to end; the video and the input then go
//! peer to peer (`loop_rtc`).
//!
//! Watching needs a biometric confirmation (`loop_rtc_open` is `Confirm`): the screen is the most
//! private thing the computer can show. Driving also needs the takeover lock, checked per message.

use crate::commands::AppState;
use crate::takeover::Client;
use loop_rtc::{IceConfig, MayControl, SharedScreen};
use serde_json::{Value, json};
use std::sync::Arc;

/// The STUN / TURN servers, from the environment, else what the installer was built with
/// (`LOOP_DEFAULT_ICE_SERVERS`, `LOOP_DEFAULT_TURN_SECRET`):
/// - `LOOP_ICE_SERVERS`: comma separated (`stun:host:3478,turn:host:3478?transport=udp`). None = this network only.
/// - `LOOP_TURN_SECRET`: the TURN server's shared secret (coturn `static-auth-secret`); the `turn:` urls need it.
/// - `LOOP_ICE_RELAY_ONLY=1`: use nothing but the relay, to try the TURN path from a phone that could connect directly.
pub fn ice_config() -> IceConfig {
    from_env(|k| {
        std::env::var(k)
            .ok()
            .filter(|v| !v.trim().is_empty())
            .or_else(|| match k {
                "LOOP_ICE_SERVERS" => option_env!("LOOP_DEFAULT_ICE_SERVERS").map(String::from),
                "LOOP_TURN_SECRET" => option_env!("LOOP_DEFAULT_TURN_SECRET").map(String::from),
                _ => None,
            })
    })
}

fn from_env(get: impl Fn(&str) -> Option<String>) -> IceConfig {
    IceConfig {
        urls: parse_servers(get("LOOP_ICE_SERVERS").as_deref()),
        secret: get("LOOP_TURN_SECRET")
            .map(|s| s.trim().to_string())
            .filter(|s| !s.is_empty()),
        relay_only: get("LOOP_ICE_RELAY_ONLY")
            .is_some_and(|v| matches!(v.trim(), "1" | "true" | "yes")),
    }
}

fn parse_servers(v: Option<&str>) -> Vec<String> {
    v.unwrap_or("")
        .split(',')
        .map(str::trim)
        .filter(|s| !s.is_empty())
        .map(String::from)
        .collect()
}

/// What the phone `who` puts in its `RTCPeerConnection`, before it makes its offer: servers with
/// credentials made for it now (they stop working after a few hours), and whether to use only the relay.
pub fn ice_impl(state: &AppState, who: &Client) -> Result<Value, String> {
    let (servers, relay_only) = state.engine.rtc.ice_for(&who.id);
    Ok(json!({ "iceServers": servers, "relayOnly": relay_only }))
}

/// Show `phone_id`'s screen to `who`: answer its offer.
pub async fn open_impl(
    state: &AppState,
    phone_id: String,
    offer: String,
    who: &Client,
) -> Result<String, String> {
    let serial = loop_core::view::phones(&state.engine.store)
        .map_err(|e| format!("{e:#}"))?
        .into_iter()
        .find(|p| p.id == phone_id)
        .map(|p| p.serial)
        .ok_or_else(|| format!("没有这部手机（{phone_id}）"))?;
    let session = state
        .mgr
        .ensure(&serial)
        .await
        .map_err(|e| format!("连不上这部手机的画面：{e:#}"))?;
    let (engine, phone, client) = (state.engine.clone(), phone_id, who.id.clone());
    // Whoever holds the phone now: asked per message, so a 抢回 takes effect at once.
    let may_control: MayControl = Arc::new(move || {
        engine
            .holders
            .holder(&phone)
            .is_some_and(|h| h.client.id == client)
    });
    state
        .engine
        .rtc
        .open(&who.id, session as SharedScreen, &offer, may_control)
        .await
        .map_err(|e| format!("{e:#}"))
}

/// `who` stops watching.
pub fn close_impl(state: &AppState, who: &Client) -> Result<(), String> {
    state.engine.rtc.close(&who.id);
    Ok(())
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn ice_servers_come_from_a_comma_separated_list() {
        assert_eq!(parse_servers(None), Vec::<String>::new());
        assert_eq!(parse_servers(Some(" ")), Vec::<String>::new());
        assert_eq!(
            parse_servers(Some("stun:a:3478, turn:b:3478,,")),
            vec!["stun:a:3478".to_string(), "turn:b:3478".to_string()]
        );
    }
}

#[cfg(test)]
mod env_tests {
    use super::*;

    fn env(pairs: &[(&'static str, &'static str)]) -> impl Fn(&str) -> Option<String> {
        let m: std::collections::HashMap<&str, &str> = pairs.iter().copied().collect();
        move |k| m.get(k).map(|v| v.to_string())
    }

    #[test]
    fn nothing_set_means_this_network_only() {
        assert_eq!(from_env(env(&[])), IceConfig::default());
    }

    #[test]
    fn servers_secret_and_the_relay_only_switch_are_read() {
        let c = from_env(env(&[
            ("LOOP_ICE_SERVERS", "stun:a:1,turn:a:1"),
            ("LOOP_TURN_SECRET", " k \n"),
            ("LOOP_ICE_RELAY_ONLY", "1"),
        ]));
        assert_eq!(
            c,
            IceConfig {
                urls: vec!["stun:a:1".into(), "turn:a:1".into()],
                secret: Some("k".into()),
                relay_only: true
            }
        );
        assert!(!from_env(env(&[("LOOP_ICE_RELAY_ONLY", "0")])).relay_only);
        assert_eq!(from_env(env(&[("LOOP_TURN_SECRET", "  ")])).secret, None);
    }
}
