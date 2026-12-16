//! End-to-end encryption, pairing and biometric confirmation (doc/MOBILE.md §6).
//!
//! The relay carries everything but reads nothing: a phone and its computer talk through a Noise
//! channel the relay cannot open.
//!
//! * **Session** — `Noise_IK_25519_ChaChaPoly_BLAKE2s`. The phone knows the computer's public key
//!   (from pairing) and the computer knows the phone's, so each side is sure who it talks to, and
//!   nobody else can join. One handshake per connection; every message after it is a Noise
//!   transport message with its own counter (replays and reordering fail to decrypt).
//! * **Pairing** — `Noise_IKpsk2_…`. The QR code on the computer holds its public key and a
//!   one-time 32-byte code, used as the pre-shared key: only someone who saw the QR can finish
//!   the handshake. The computer then asks the user to approve the phone's name on screen; only
//!   after that is the phone's key remembered. A code works once and expires.
//! * **Biometric confirmation** — the phone has a second, hardware-held P-256 key that only
//!   unlocks after Face ID / fingerprint (Secure Enclave / Android Keystore). Its public half is
//!   registered at pairing. A command that needs confirmation carries a signature over
//!   (session handshake hash, request id, command, arguments): bound to this session and this
//!   request, so it cannot be replayed or moved.

use base64::Engine as _;
use base64::engine::general_purpose::{STANDARD, URL_SAFE_NO_PAD};
use serde::{Deserialize, Serialize};
use serde_json::Value;

pub mod device;
pub mod driver;
pub mod host;
pub mod phone;

pub const NOISE_SESSION: &str = "Noise_IK_25519_ChaChaPoly_BLAKE2s";
pub const NOISE_PAIR: &str = "Noise_IKpsk2_25519_ChaChaPoly_BLAKE2s";
/// A Noise message holds at most 65535 bytes (16 of them the tag): longer bodies are cut.
const CHUNK: usize = 60_000;

#[derive(Debug, PartialEq, Eq)]
pub enum E2eError {
    /// A phone this computer has not paired with (or has revoked).
    Unknown,
    /// No pairing offer is open, or the code ran out.
    NoOffer,
    /// The handshake or a message did not check out (wrong key, wrong code, tampered, replayed).
    Crypto(String),
    /// A session that has not been set up, or a message not allowed in its state.
    State(String),
    /// A confirmation signature that does not match the request.
    BadConfirm,
}

impl std::fmt::Display for E2eError {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        match self {
            E2eError::Unknown => write!(f, "unknown-device"),
            E2eError::NoOffer => write!(f, "no-pairing-offer"),
            E2eError::Crypto(m) => write!(f, "crypto: {m}"),
            E2eError::State(m) => write!(f, "state: {m}"),
            E2eError::BadConfirm => write!(f, "confirm-invalid"),
        }
    }
}
impl std::error::Error for E2eError {}

impl From<snow::Error> for E2eError {
    fn from(e: snow::Error) -> Self {
        E2eError::Crypto(e.to_string())
    }
}

pub type Result<T> = std::result::Result<T, E2eError>;

/// An X25519 key pair.
#[derive(Clone, Serialize, Deserialize)]
pub struct KeyPair {
    pub private: [u8; 32],
    pub public: [u8; 32],
}

impl KeyPair {
    pub fn generate() -> KeyPair {
        let k = snow::Builder::new(NOISE_SESSION.parse().unwrap())
            .generate_keypair()
            .expect("a key pair");
        KeyPair {
            private: k.private.try_into().unwrap(),
            public: k.public.try_into().unwrap(),
        }
    }
}

/// What is inside a sealed body.
#[derive(Serialize, Deserialize, Clone, PartialEq, Debug)]
#[serde(tag = "t", rename_all = "snake_case")]
pub enum Inner {
    /// Run a command. `args` is JSON *text*, so the confirmation signature covers exactly the
    /// bytes the phone sent. `confirm` = base64 signature (only for commands that need one).
    Req {
        cmd: String,
        args: String,
        #[serde(default, skip_serializing_if = "Option::is_none")]
        confirm: Option<String>,
    },
    Res {
        ok: bool,
        #[serde(default)]
        result: Value,
        #[serde(default, skip_serializing_if = "Option::is_none")]
        error: Option<String>,
    },
    Evt {
        name: String,
        payload: Value,
    },
    /// First message of a pairing, phone → computer: proves the phone has the QR's code.
    PairConfirm,
    /// Computer → phone: the user approved (or refused) the pairing.
    PairResult {
        ok: bool,
        #[serde(default, skip_serializing_if = "Option::is_none")]
        error: Option<String>,
    },
}

/// Carried in the first handshake message of a pairing (phone → computer).
#[derive(Serialize, Deserialize)]
pub(crate) struct PairHello {
    pub name: String,
    /// The hardware-held P-256 public key (uncompressed point, base64).
    pub confirm_pub: String,
}

/// The computer's answer (second handshake message).
#[derive(Serialize, Deserialize)]
pub(crate) struct HostHello {
    pub name: String,
}

/// The bytes a phone signs to confirm one request.
pub fn confirm_message(handshake_hash: &[u8], req_id: &str, cmd: &str, args_json: &str) -> Vec<u8> {
    let mut m = b"loop-confirm-v1".to_vec();
    for part in [
        handshake_hash,
        req_id.as_bytes(),
        cmd.as_bytes(),
        args_json.as_bytes(),
    ] {
        m.extend_from_slice(&(part.len() as u32).to_be_bytes());
        m.extend_from_slice(part);
    }
    m
}

/// A stable id for a phone, from its public key (not from anything the relay says).
pub fn device_id(static_pub: &[u8]) -> String {
    let h = ring::digest::digest(&ring::digest::SHA256, static_pub);
    h.as_ref()[..8].iter().map(|b| format!("{b:02x}")).collect()
}

pub fn b64(b: &[u8]) -> String {
    STANDARD.encode(b)
}
pub fn unb64(s: &str) -> Result<Vec<u8>> {
    STANDARD
        .decode(s)
        .map_err(|e| E2eError::Crypto(format!("not base64: {e}")))
}

/// Encrypt `plain` as a series of Noise messages, each length-prefixed (4 bytes, big endian).
pub(crate) fn seal_with(t: &mut snow::TransportState, plain: &[u8]) -> Result<Vec<u8>> {
    let mut out = vec![];
    let mut buf = vec![0u8; CHUNK + 64];
    // An empty body still sends one (empty) message.
    let chunks: Vec<&[u8]> = if plain.is_empty() {
        vec![&[][..]]
    } else {
        plain.chunks(CHUNK).collect()
    };
    for c in chunks {
        let n = t.write_message(c, &mut buf)?;
        out.extend_from_slice(&(n as u32).to_be_bytes());
        out.extend_from_slice(&buf[..n]);
    }
    Ok(out)
}

pub(crate) fn open_with(t: &mut snow::TransportState, mut ct: &[u8]) -> Result<Vec<u8>> {
    let mut plain = vec![];
    let mut buf = vec![0u8; 65_535];
    if ct.is_empty() {
        return Err(E2eError::Crypto("empty body".into()));
    }
    while !ct.is_empty() {
        if ct.len() < 4 {
            return Err(E2eError::Crypto("truncated".into()));
        }
        let n = u32::from_be_bytes(ct[..4].try_into().unwrap()) as usize;
        if n > 65_535 || ct.len() < 4 + n {
            return Err(E2eError::Crypto("truncated".into()));
        }
        let m = t.read_message(&ct[4..4 + n], &mut buf)?;
        plain.extend_from_slice(&buf[..m]);
        ct = &ct[4 + n..];
    }
    Ok(plain)
}

pub(crate) fn encode_inner(i: &Inner) -> Vec<u8> {
    serde_json::to_vec(i).expect("an Inner serializes")
}
pub(crate) fn decode_inner(b: &[u8]) -> Result<Inner> {
    serde_json::from_slice(b).map_err(|e| E2eError::Crypto(format!("not a message: {e}")))
}

/// What the QR code on the computer says.
#[derive(Serialize, Deserialize, Clone, PartialEq, Debug)]
pub struct PairingLink {
    pub relay: String,
    pub account: String,
    pub host: String,
    /// The computer's name, to show before the phone confirms.
    pub name: String,
    /// The computer's public key (base64).
    pub key: String,
    /// The one-time code (base64).
    pub code: String,
}

impl PairingLink {
    pub fn encode(&self) -> String {
        format!(
            "loop://pair/{}",
            URL_SAFE_NO_PAD.encode(serde_json::to_vec(self).unwrap())
        )
    }
    pub fn parse(s: &str) -> Result<PairingLink> {
        let body = s
            .trim()
            .strip_prefix("loop://pair/")
            .ok_or_else(|| E2eError::State("not a Loop pairing code".into()))?;
        let raw = URL_SAFE_NO_PAD
            .decode(body)
            .map_err(|_| E2eError::State("not a Loop pairing code".into()))?;
        serde_json::from_slice(&raw).map_err(|_| E2eError::State("not a Loop pairing code".into()))
    }
    pub fn host_key(&self) -> Result<[u8; 32]> {
        unb64(&self.key)?
            .try_into()
            .map_err(|_| E2eError::State("bad key length".into()))
    }
    pub fn code_bytes(&self) -> Result<[u8; 32]> {
        unb64(&self.code)?
            .try_into()
            .map_err(|_| E2eError::State("bad code length".into()))
    }
}

/// A software P-256 confirmation key. On a phone the real one lives in the Secure Enclave /
/// Android Keystore and signs only after Face ID; this stand-in is for tests and the `loop-phone`
/// command-line phone.
pub mod softkey {
    use ring::rand::SystemRandom;
    use ring::signature::{ECDSA_P256_SHA256_FIXED_SIGNING, EcdsaKeyPair, KeyPair as _};

    pub struct SoftKey(EcdsaKeyPair);

    impl SoftKey {
        pub fn generate() -> (SoftKey, Vec<u8>) {
            let rng = SystemRandom::new();
            let pkcs8 = EcdsaKeyPair::generate_pkcs8(&ECDSA_P256_SHA256_FIXED_SIGNING, &rng)
                .expect("a key");
            (
                Self::from_pkcs8(pkcs8.as_ref()).unwrap(),
                pkcs8.as_ref().to_vec(),
            )
        }
        pub fn from_pkcs8(pkcs8: &[u8]) -> Option<SoftKey> {
            EcdsaKeyPair::from_pkcs8(
                &ECDSA_P256_SHA256_FIXED_SIGNING,
                pkcs8,
                &SystemRandom::new(),
            )
            .ok()
            .map(SoftKey)
        }
        /// Uncompressed point, 65 bytes.
        pub fn public(&self) -> Vec<u8> {
            self.0.public_key().as_ref().to_vec()
        }
        pub fn sign(&self, msg: &[u8]) -> Vec<u8> {
            self.0
                .sign(&SystemRandom::new(), msg)
                .expect("a signature")
                .as_ref()
                .to_vec()
        }
    }
}
