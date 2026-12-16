//! The phone's side (its Rust part; the app wraps it). Holds the phone's keys, runs the
//! handshake and seals / opens messages. The biometric signature is made by the platform (the
//! hardware key); `seal_req` takes it as a callback.

use crate::*;

enum State {
    Idle,
    Handshaking(Box<snow::HandshakeState>, bool),
    Ready {
        t: snow::TransportState,
        hash: Vec<u8>,
    },
}

pub struct Device {
    keys: KeyPair,
    host_pub: [u8; 32],
    name: String,
    /// The hardware key's public half (P-256, uncompressed, 65 bytes).
    confirm_pub: Vec<u8>,
    state: State,
}

impl Device {
    pub fn new(
        keys: KeyPair,
        host_pub: [u8; 32],
        name: impl Into<String>,
        confirm_pub: Vec<u8>,
    ) -> Device {
        Device {
            keys,
            host_pub,
            name: name.into(),
            confirm_pub,
            state: State::Idle,
        }
    }

    /// Start a handshake. With the QR's `code` it is a pairing, without it a session with a host
    /// that already knows this phone. Returns the message to send.
    pub fn start(&mut self, code: Option<&[u8; 32]>) -> Result<Vec<u8>> {
        let pair = code.is_some();
        let params = if pair { NOISE_PAIR } else { NOISE_SESSION };
        let mut b = snow::Builder::new(
            params
                .parse()
                .map_err(|_| E2eError::Crypto("bad pattern".into()))?,
        )
        .local_private_key(&self.keys.private)?
        .remote_public_key(&self.host_pub)?;
        if let Some(c) = code {
            b = b.psk(2, c)?;
        }
        let mut hs = b.build_initiator()?;
        let payload = if pair {
            serde_json::to_vec(&PairHello {
                name: self.name.clone(),
                confirm_pub: b64(&self.confirm_pub),
            })
            .unwrap()
        } else {
            vec![]
        };
        let mut buf = vec![0u8; 65_535];
        let n = hs.write_message(&payload, &mut buf)?;
        self.state = State::Handshaking(Box::new(hs), pair);
        Ok(buf[..n].to_vec())
    }

    /// The host's answer. After this the session is ready. For a pairing, returns the computer's
    /// name (so the phone can show what it paired with).
    pub fn finish(&mut self, msg: &[u8]) -> Result<Option<String>> {
        let State::Handshaking(mut hs, pair) = std::mem::replace(&mut self.state, State::Idle)
        else {
            return Err(E2eError::State("no handshake in progress".into()));
        };
        let mut buf = vec![0u8; 65_535];
        let n = hs.read_message(msg, &mut buf)?;
        let host_name = if pair {
            Some(
                serde_json::from_slice::<HostHello>(&buf[..n])
                    .map_err(|_| E2eError::Crypto("bad host hello".into()))?
                    .name,
            )
        } else {
            None
        };
        let hash = hs.get_handshake_hash().to_vec();
        let t = hs.into_transport_mode()?;
        self.state = State::Ready { t, hash };
        Ok(host_name)
    }

    pub fn is_ready(&self) -> bool {
        matches!(self.state, State::Ready { .. })
    }

    /// Forget the session (the connection dropped): the next message needs a new handshake.
    pub fn reset(&mut self) {
        self.state = State::Idle;
    }

    pub fn seal(&mut self, inner: &Inner) -> Result<Vec<u8>> {
        let State::Ready { t, .. } = &mut self.state else {
            return Err(E2eError::State("no session".into()));
        };
        seal_with(t, &encode_inner(inner))
    }

    /// Seal a command. `sign` makes the biometric signature (it is called with the exact bytes to
    /// sign; the platform asks for Face ID / fingerprint and signs with the hardware key). Pass
    /// `None` for commands that need no confirmation.
    /// 签名回调直接写在参数位置上，是因为它借用调用方栈上的闭包；抽成 type alias 会让
    /// `dyn Fn` 带上 `'static` 默认约束，把借用型闭包挡在外面。
    #[allow(clippy::type_complexity)]
    pub fn seal_req(
        &mut self,
        req_id: &str,
        cmd: &str,
        args: &Value,
        sign: Option<&dyn Fn(&[u8]) -> Vec<u8>>,
    ) -> Result<Vec<u8>> {
        let State::Ready { t, hash } = &mut self.state else {
            return Err(E2eError::State("no session".into()));
        };
        let args_json = serde_json::to_string(args).map_err(|e| E2eError::State(e.to_string()))?;
        let confirm = sign.map(|f| b64(&f(&confirm_message(hash, req_id, cmd, &args_json))));
        seal_with(
            t,
            &encode_inner(&Inner::Req {
                cmd: cmd.into(),
                args: args_json,
                confirm,
            }),
        )
    }

    pub fn open(&mut self, ct: &[u8]) -> Result<Inner> {
        let State::Ready { t, .. } = &mut self.state else {
            return Err(E2eError::State("no session".into()));
        };
        decode_inner(&open_with(t, ct)?)
    }
}
