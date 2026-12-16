//! Which STUN / TURN servers a live view uses, and the short-lived credentials for the TURN ones.
//!
//! The TURN server (coturn) knows one shared secret and accepts "REST API" credentials: the user
//! name is `<expiry unix time>:<who>` and the password `base64(HMAC-SHA1(secret, user name))`. The
//! secret stays on the computer; it mints credentials for itself and, through the encrypted command
//! channel, for the phone, so nothing long-lived ever reaches a phone and a leaked credential stops
//! working by itself.

use base64::Engine as _;
use hmac::{Hmac, Mac};
use serde::Serialize;
use sha1::Sha1;

/// How long a minted credential works. A relayed view that lasts longer loses its relay when it
/// expires (the TURN server checks it again each time the allocation is refreshed).
pub const CREDENTIAL_TTL_S: i64 = 6 * 3600;

/// One entry of `RTCConfiguration.iceServers`, as a browser takes it as JSON.
#[derive(Clone, Debug, PartialEq, Eq, Serialize)]
pub struct IceServer {
    pub urls: Vec<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub username: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub credential: Option<String>,
}

/// What the computer is configured with.
#[derive(Clone, Debug, Default, PartialEq, Eq)]
pub struct IceConfig {
    /// `stun:host:3478`, `turn:host:3478?transport=udp`. Empty = only this network's addresses.
    pub urls: Vec<String>,
    /// The TURN server's shared secret. Without it the `turn:` urls cannot be used.
    pub secret: Option<String>,
    /// Use nothing but the relay: for trying the TURN path from a phone that could reach the
    /// computer directly.
    pub relay_only: bool,
}

/// `(user name, password)` for `who`, good for [`CREDENTIAL_TTL_S`] from `now_s`.
pub fn mint(secret: &str, who: &str, now_s: i64) -> (String, String) {
    let username = format!("{}:{}", now_s + CREDENTIAL_TTL_S, who);
    let mut mac =
        Hmac::<Sha1>::new_from_slice(secret.as_bytes()).expect("HMAC takes a key of any length");
    mac.update(username.as_bytes());
    let credential = base64::engine::general_purpose::STANDARD.encode(mac.finalize().into_bytes());
    (username, credential)
}

fn is_turn(url: &str) -> bool {
    url.starts_with("turn:") || url.starts_with("turns:")
}

impl IceConfig {
    /// The servers `who` is to use. STUN urls go as they are; TURN urls come with credentials.
    pub fn servers_for(&self, who: &str, now_s: i64) -> Vec<IceServer> {
        let (turn, plain): (Vec<String>, Vec<String>) =
            self.urls.iter().cloned().partition(|u| is_turn(u));
        let mut out = vec![];
        if !plain.is_empty() {
            out.push(IceServer {
                urls: plain,
                username: None,
                credential: None,
            });
        }
        if !turn.is_empty() {
            match &self.secret {
                Some(secret) => {
                    let (username, credential) = mint(secret, who, now_s);
                    out.push(IceServer {
                        urls: turn,
                        username: Some(username),
                        credential: Some(credential),
                    });
                }
                None => log::warn!(
                    "TURN servers are configured but there is no secret for them (LOOP_TURN_SECRET): not using {}",
                    turn.join(", ")
                ),
            }
        }
        out
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn a_credential_is_the_hmac_sha1_coturn_expects() {
        // The reference value comes from `openssl dgst -sha1 -hmac s3cret-key -binary | base64`.
        let (user, pass) = mint("s3cret-key", "phone-ab", 1_700_000_000);
        assert_eq!(user, "1700021600:phone-ab", "expires six hours on");
        assert_eq!(pass, "CRTg6SHo5wHfWI2T7kJr62sUm1E=");
    }

    fn cfg(urls: &[&str], secret: Option<&str>) -> IceConfig {
        IceConfig {
            urls: urls.iter().map(|s| s.to_string()).collect(),
            secret: secret.map(String::from),
            relay_only: false,
        }
    }

    #[test]
    fn stun_goes_plain_and_turn_gets_credentials() {
        let s = cfg(
            &["stun:a:3478", "turn:a:3478?transport=udp", "turns:a:5349"],
            Some("k"),
        )
        .servers_for("p", 0);
        assert_eq!(s.len(), 2);
        assert_eq!(
            s[0],
            IceServer {
                urls: vec!["stun:a:3478".into()],
                username: None,
                credential: None
            }
        );
        assert_eq!(
            s[1].urls,
            vec![
                "turn:a:3478?transport=udp".to_string(),
                "turns:a:5349".to_string()
            ]
        );
        assert!(s[1].username.as_deref().is_some_and(|u| u.ends_with(":p")));
        assert!(s[1].credential.is_some());
    }

    #[test]
    fn turn_without_a_secret_is_left_out_rather_than_offered_unauthenticated() {
        let s = cfg(&["stun:a:3478", "turn:a:3478"], None).servers_for("p", 0);
        assert_eq!(
            s,
            vec![IceServer {
                urls: vec!["stun:a:3478".into()],
                username: None,
                credential: None
            }]
        );
        assert!(cfg(&[], Some("k")).servers_for("p", 0).is_empty());
    }

    #[test]
    fn what_a_browser_gets_has_no_empty_fields() {
        let plain = serde_json::to_value(IceServer {
            urls: vec!["stun:a:1".into()],
            username: None,
            credential: None,
        })
        .unwrap();
        assert_eq!(plain, serde_json::json!({ "urls": ["stun:a:1"] }));
    }
}
