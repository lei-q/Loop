//! A paired phone watching (and, once it has taken one over, driving) a phone's screen
//! (doc/MOBILE.md P3). The offer and answer travel as sealed commands through the relay, so the
//! connection's DTLS fingerprint is authenticated end to end; the video and the input then go
//! peer to peer (`loop_rtc`).
//!
//! Watching needs a biometric confirmation (`loop_rtc_open` is `Confirm`): the screen is the most
//! private thing the computer can show. Driving also needs the takeover lock, checked per message.

use crate::commands::AppState;
use crate::takeover::Client;
use loop_rtc::{MayControl, SharedScreen};
use std::sync::Arc;

/// STUN / TURN servers for phones that are not on this computer's network, `LOOP_ICE_SERVERS`
/// comma separated (`stun:stun.example.com:3478,turn:turn.example.com:3478`). None = this network only.
pub fn ice_servers() -> Vec<String> {
    parse_servers(std::env::var("LOOP_ICE_SERVERS").ok().as_deref())
}

fn parse_servers(v: Option<&str>) -> Vec<String> {
    v.unwrap_or("").split(',').map(str::trim).filter(|s| !s.is_empty()).map(String::from).collect()
}

/// Show `phone_id`'s screen to `who`: answer its offer.
pub async fn open_impl(state: &AppState, phone_id: String, offer: String, who: &Client) -> Result<String, String> {
    let serial = loop_core::view::phones(&state.engine.store)
        .map_err(|e| format!("{e:#}"))?
        .into_iter()
        .find(|p| p.id == phone_id)
        .map(|p| p.serial)
        .ok_or_else(|| format!("没有这部手机（{phone_id}）"))?;
    let session = state.mgr.ensure(&serial).await.map_err(|e| format!("连不上这部手机的画面：{e:#}"))?;
    let (engine, phone, client) = (state.engine.clone(), phone_id, who.id.clone());
    // Whoever holds the phone now: asked per message, so a 抢回 takes effect at once.
    let may_control: MayControl = Arc::new(move || engine.holders.holder(&phone).is_some_and(|h| h.client.id == client));
    state.engine.rtc.open(&who.id, session as SharedScreen, &offer, may_control).await.map_err(|e| format!("{e:#}"))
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
        assert_eq!(parse_servers(Some("stun:a:3478, turn:b:3478,,")), vec!["stun:a:3478".to_string(), "turn:b:3478".to_string()]);
    }
}
