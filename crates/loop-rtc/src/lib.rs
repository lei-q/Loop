//! A phone's live screen over WebRTC (doc/MOBILE.md P3).
//!
//! The computer answers a phone's offer with one H.264 video track fed straight from scrcpy's
//! packets (no re-encoding) and one data channel that carries touch, scroll, keys and text back.
//! Signaling (the offer and the answer) is the caller's: in the app it travels as sealed commands
//! through the relay, so the DTLS fingerprint in the SDP is authenticated end to end and the
//! relay cannot put itself in the middle. Media and input then go peer to peer, encrypted by DTLS.
//!
//! Two things keep a slow phone from hurting anything else. Video is dropped at the sender, up to
//! the next keyframe (never in a shared queue), and input needs the takeover lock, checked on every
//! message through `may_control`.

mod framer;
mod input;

pub use framer::{Framer, Unit};
pub use input::Input;

use anyhow::{Context, Result, anyhow, bail};
mod screen;
mod turn;
use rtc::media::Sample;
use rtc::media_stream::MediaStreamTrack;
use rtc::peer_connection::configuration::media_engine::MIME_TYPE_H264;
use rtc::rtp_transceiver::rtp_sender::{
    RTCRtpCodec, RTCRtpCodecParameters, RTCRtpCodingParameters, RTCRtpEncodingParameters,
    RtpCodecKind,
};
pub use screen::{Screen, SharedScreen};
use std::collections::HashMap;
use std::sync::{Arc, Mutex};
use std::time::{Duration, Instant};
use tokio::sync::{broadcast::error::RecvError, oneshot, watch};
use tokio_util::sync::CancellationToken;
pub use turn::{IceConfig, IceServer};
use webrtc::data_channel::{DataChannel, DataChannelEvent};

use webrtc::media_stream::track_local::TrackLocal;
use webrtc::media_stream::track_local::static_sample::TrackLocalStaticSample;
use webrtc::peer_connection::{
    MediaEngine, PeerConnection, PeerConnectionBuilder, PeerConnectionEventHandler,
    RTCConfigurationBuilder, RTCIceGatheringState, RTCIceServer, RTCIceTransportPolicy,
    RTCPeerConnectionState, RTCSessionDescription, Registry, register_default_interceptors,
};
use webrtc::runtime::default_runtime;

/// An offer or answer is a few kilobytes of SDP; much more is not one.
const MAX_SDP: usize = 64 * 1024;
/// How long to wait for the local network addresses to be gathered before answering with what there is.
const GATHER_WITHIN: Duration = Duration::from_secs(5);
/// How long a connection may take to come up once answered.
const CONNECT_WITHIN: Duration = Duration::from_secs(20);

/// Whether the phone the caller speaks for may act on the phone being shown. Asked per message.
pub type MayControl = Arc<dyn Fn() -> bool + Send + Sync>;

/// All the live views of one computer, one per viewing screen.
pub struct RtcHost {
    ice: IceConfig,
    views: Mutex<HashMap<String, CancellationToken>>,
}

fn now_s() -> i64 {
    std::time::SystemTime::now()
        .duration_since(std::time::UNIX_EPOCH)
        .map(|d| d.as_secs() as i64)
        .unwrap_or(0)
}

impl RtcHost {
    /// `ice`: the STUN / TURN servers. With none, only addresses on this network are used, which is
    /// enough when both screens are on it.
    pub fn new(ice: IceConfig) -> Arc<RtcHost> {
        Arc::new(RtcHost {
            ice,
            views: Mutex::default(),
        })
    }

    /// What the phone `who` is to put in its `RTCPeerConnection`, with credentials made for it now.
    pub fn ice_for(&self, who: &str) -> (Vec<IceServer>, bool) {
        (self.ice.servers_for(who, now_s()), self.ice.relay_only)
    }

    /// Show `session` to the screen `viewer`, answering its `offer` (a JSON session description, as
    /// `JSON.stringify(pc.localDescription)` makes it). Returns the answer in the same form.
    /// A viewer that already has a view gets a new one: the old one ends.
    pub async fn open(
        self: &Arc<Self>,
        viewer: &str,
        session: SharedScreen,
        offer: &str,
        may_control: MayControl,
    ) -> Result<String> {
        if offer.len() > MAX_SDP {
            bail!("offer too large");
        }
        let offer: RTCSessionDescription =
            serde_json::from_str(offer).context("not a session description")?;
        let cancel = CancellationToken::new();
        if let Some(old) = self
            .views
            .lock()
            .unwrap()
            .insert(viewer.to_string(), cancel.clone())
        {
            old.cancel();
        }
        let (answer_tx, answer_rx) = oneshot::channel();
        let (host, who, token) = (self.clone(), viewer.to_string(), cancel.clone());
        tokio::spawn(async move {
            let servers = host.ice.servers_for("host", now_s());
            let r = run(
                servers,
                host.ice.relay_only,
                session,
                offer,
                may_control,
                answer_tx,
                token.clone(),
            )
            .await;
            if let Err(e) = r {
                log::warn!("live view for {who} ended: {e:#}");
            }
            token.cancel();
            // Forget it, unless a newer view for the same screen took its place.
            let mut views = host.views.lock().unwrap();
            if views.get(&who).is_some_and(|t| t.is_cancelled()) {
                views.remove(&who);
            }
        });
        match answer_rx.await {
            Ok(Ok(answer)) => Ok(answer),
            Ok(Err(e)) => Err(e),
            Err(_) => Err(anyhow!("the view ended before it was answered")),
        }
    }

    /// End a screen's view (it asked, left, or lost the takeover lock).
    pub fn close(&self, viewer: &str) {
        if let Some(t) = self.views.lock().unwrap().remove(viewer) {
            t.cancel();
        }
    }

    pub fn close_all(&self) {
        for (_, t) in self.views.lock().unwrap().drain() {
            t.cancel();
        }
    }

    /// Screens that have a live view.
    pub fn viewers(&self) -> Vec<String> {
        let mut v: Vec<String> = self
            .views
            .lock()
            .unwrap()
            .iter()
            .filter(|(_, t)| !t.is_cancelled())
            .map(|(k, _)| k.clone())
            .collect();
        v.sort();
        v
    }
}

struct Handler {
    gathered: watch::Sender<bool>,
    state: watch::Sender<RTCPeerConnectionState>,
    session: SharedScreen,
    may_control: MayControl,
    cancel: CancellationToken,
}

#[async_trait::async_trait]
impl PeerConnectionEventHandler for Handler {
    async fn on_ice_gathering_state_change(&self, state: RTCIceGatheringState) {
        if state == RTCIceGatheringState::Complete {
            let _ = self.gathered.send(true);
        }
    }

    async fn on_connection_state_change(&self, state: RTCPeerConnectionState) {
        let _ = self.state.send(state);
    }

    async fn on_data_channel(&self, dc: Arc<dyn DataChannel>) {
        let (session, may_control, cancel) = (
            self.session.clone(),
            self.may_control.clone(),
            self.cancel.clone(),
        );
        tokio::spawn(async move {
            loop {
                let event = tokio::select! {
                    _ = cancel.cancelled() => return,
                    e = dc.poll() => e,
                };
                match event {
                    Some(DataChannelEvent::OnMessage(msg)) => {
                        let input = match Input::parse(&msg.data) {
                            Ok(i) => i,
                            Err(e) => {
                                log::debug!("bad input from a viewer: {e:#}");
                                continue;
                            }
                        };
                        if input.acts_on_phone() && !may_control() {
                            continue; // only whoever took the phone over may drive it
                        }
                        if let Err(e) = session.input(&input).await {
                            log::debug!("input to {} failed: {e:#}", session.name());
                        }
                    }
                    Some(DataChannelEvent::OnClose) | None => return,
                    _ => {}
                }
            }
        });
    }
}

/// Codecs to offer back: what scrcpy really sends first, then the profiles Chrome-based
/// viewers usually list, so a mismatch in `profile-level-id` does not end negotiation.
fn codecs(sps_profile: Option<String>) -> Vec<RTCRtpCodecParameters> {
    let mut ids: Vec<String> = sps_profile.into_iter().collect();
    for common in ["42e01f", "4d001f", "640c1f", "64001f"] {
        if !ids.iter().any(|i| i == common) {
            ids.push(common.to_string());
        }
    }
    ids.into_iter()
        .enumerate()
        .map(|(i, id)| RTCRtpCodecParameters {
            rtp_codec: RTCRtpCodec {
                mime_type: MIME_TYPE_H264.to_owned(),
                clock_rate: 90000,
                channels: 0,
                sdp_fmtp_line: format!(
                    "level-asymmetry-allowed=1;packetization-mode=1;profile-level-id={id}"
                ),
                rtcp_feedback: vec![],
            },
            payload_type: 102 + i as u8,
        })
        .collect()
}

async fn run(
    servers: Vec<IceServer>,
    relay_only: bool,
    session: SharedScreen,
    offer: RTCSessionDescription,
    may_control: MayControl,
    answer_tx: oneshot::Sender<Result<String>>,
    cancel: CancellationToken,
) -> Result<()> {
    // The config packet is in the snapshot a new subscriber gets: it says what profile is on the wire.
    let (snapshot, mut rx) = session.subscribe();
    let mut framer = Framer::default();
    let profile = snapshot
        .iter()
        .find_map(|p| p.get(9..).and_then(loop_device::h264::profile_level_id));
    let codecs = codecs(profile);

    let mut media = MediaEngine::default();
    for c in &codecs {
        media.register_codec(c.clone(), RtpCodecKind::Video)?;
    }
    let registry = register_default_interceptors(Registry::new(), &mut media)?;
    let config = RTCConfigurationBuilder::new()
        .with_ice_servers(
            servers
                .into_iter()
                .map(|s| RTCIceServer {
                    urls: s.urls,
                    username: s.username.unwrap_or_default(),
                    credential: s.credential.unwrap_or_default(),
                })
                .collect(),
        )
        .with_ice_transport_policy(if relay_only {
            RTCIceTransportPolicy::Relay
        } else {
            RTCIceTransportPolicy::All
        })
        .build();
    let (gathered, mut gathered_rx) = watch::channel(false);
    let (state_tx, mut state_rx) = watch::channel(RTCPeerConnectionState::New);
    let runtime = default_runtime().ok_or_else(|| anyhow!("no async runtime"))?;
    let pc = PeerConnectionBuilder::new()
        .with_configuration(config)
        .with_media_engine(media)
        .with_interceptor_registry(registry)
        .with_handler(Arc::new(Handler {
            gathered,
            state: state_tx,
            session: session.clone(),
            may_control,
            cancel: cancel.clone(),
        }))
        .with_runtime(runtime)
        .with_udp_addrs(vec!["0.0.0.0:0".to_string()])
        .build()
        .await?;

    let ssrc = rand_ssrc();
    let track = Arc::new(TrackLocalStaticSample::new(
        Instant::now(),
        MediaStreamTrack::new(
            "loop-screen".into(),
            "loop-screen-video".into(),
            "loop-screen".into(),
            RtpCodecKind::Video,
            vec![RTCRtpEncodingParameters {
                rtp_coding_parameters: RTCRtpCodingParameters {
                    ssrc: Some(ssrc),
                    ..Default::default()
                },
                codec: codecs[0].rtp_codec.clone(),
                ..Default::default()
            }],
        ),
    )?);
    let sender = pc.add_track(track.clone() as Arc<dyn TrackLocal>).await?;

    let negotiated = async {
        pc.set_remote_description(offer).await?;
        let answer = pc.create_answer(None).await?;
        pc.set_local_description(answer).await?;
        // No trickle: the answer carries every address, so signaling is one round trip.
        let _ = tokio::time::timeout(GATHER_WITHIN, until(&mut gathered_rx, |g| *g)).await;
        let local = pc
            .local_description()
            .await
            .ok_or_else(|| anyhow!("no local description"))?;
        anyhow::Ok(serde_json::to_string(&local)?)
    }
    .await;
    match negotiated {
        Ok(answer) => {
            let _ = answer_tx.send(Ok(answer));
        }
        Err(e) => {
            let _ = answer_tx.send(Err(anyhow!("{e:#}")));
            let _ = pc.close().await;
            return Err(e);
        }
    }

    // Connected, or gave up.
    let connected = tokio::select! {
        _ = cancel.cancelled() => false,
        r = tokio::time::timeout(CONNECT_WITHIN, until(&mut state_rx, |s| *s == RTCPeerConnectionState::Connected)) => matches!(r, Ok(true)),
    };
    if !connected {
        let _ = pc.close().await;
        bail!("the phone did not connect");
    }
    let payload_type = sender
        .get_parameters()
        .await?
        .rtp_parameters
        .codecs
        .first()
        .map(|c| c.payload_type)
        .ok_or_else(|| anyhow!("no codec was agreed"))?;

    // Start from the cached config + keyframe, then follow the live stream.
    for p in &snapshot {
        send(&track, ssrc, payload_type, framer.push(p)).await?;
    }
    let _ = session.request_keyframe().await;
    let mut asked = Instant::now();
    let result: Result<()> = loop {
        tokio::select! {
            _ = cancel.cancelled() => break Ok(()),
            _ = session.ended() => break Ok(()),
            _ = until(&mut state_rx, |s| matches!(s, RTCPeerConnectionState::Failed | RTCPeerConnectionState::Disconnected | RTCPeerConnectionState::Closed)) => break Ok(()),
            p = rx.recv() => match p {
                Ok(p) => {
                    if let Err(e) = send(&track, ssrc, payload_type, framer.push(&p)).await {
                        break Err(e);
                    }
                }
                Err(RecvError::Lagged(n)) => {
                    // Too slow: what was skipped broke the picture. Drop to the next keyframe, and ask for one.
                    log::warn!("viewer of {} lagged {n} packets", session.name());
                    framer.lost();
                    let _ = session.request_keyframe().await;
                    asked = Instant::now();
                }
                Err(RecvError::Closed) => break Ok(()),
            },
        }
        // The screen can stay still for a long time and send no keyframe: do not wait for one forever.
        if framer.needs_key() && asked.elapsed() > Duration::from_secs(2) {
            let _ = session.request_keyframe().await;
            asked = Instant::now();
        }
    };
    let _ = pc.close().await;
    result
}

async fn send(
    track: &TrackLocalStaticSample,
    ssrc: u32,
    payload_type: u8,
    unit: Option<Unit>,
) -> Result<()> {
    let Some(unit) = unit else { return Ok(()) };
    track
        .sample_writer(ssrc, payload_type)
        .write_sample(&Sample {
            data: unit.data,
            duration: unit.duration,
            ..Sample::new(Instant::now())
        })
        .await
        .map_err(|e| anyhow!("writing video: {e}"))
}

fn rand_ssrc() -> u32 {
    // Not a secret; only has to differ from the other side's.
    let n = std::time::SystemTime::now()
        .duration_since(std::time::UNIX_EPOCH)
        .map(|d| d.subsec_nanos())
        .unwrap_or(1);
    n | 1
}

/// Wait until the watched value satisfies `pred`; false if its sender is gone. (Not `wait_for`
/// itself: its guard is not `Send` and must not be held across a later await in a spawned task.)
async fn until<T>(rx: &mut watch::Receiver<T>, pred: impl FnMut(&T) -> bool) -> bool {
    rx.wait_for(pred).await.is_ok()
}

#[cfg(test)]
mod tests {
    use super::{MIME_TYPE_H264, codecs};

    fn assert_codecs(sps: Option<&str>, expected: &[(&str, u8)]) {
        let actual = codecs(sps.map(str::to_owned));
        assert_eq!(actual.len(), expected.len());
        for (params, &(id, payload_type)) in actual.iter().zip(expected) {
            assert_eq!(params.payload_type, payload_type);
            let codec = &params.rtp_codec;
            assert_eq!(codec.mime_type, MIME_TYPE_H264);
            assert_eq!(codec.clock_rate, 90000);
            assert_eq!(codec.channels, 0);
            assert!(codec.rtcp_feedback.is_empty());
            assert_eq!(
                codec.sdp_fmtp_line,
                format!("level-asymmetry-allowed=1;packetization-mode=1;profile-level-id={id}")
            );
        }
    }

    #[test]
    fn codecs_without_sps() {
        assert_codecs(
            None,
            &[
                ("42e01f", 102),
                ("4d001f", 103),
                ("640c1f", 104),
                ("64001f", 105),
            ],
        );
    }

    #[test]
    fn codecs_with_known_profile() {
        assert_codecs(
            Some("640c1f"),
            &[
                ("640c1f", 102),
                ("42e01f", 103),
                ("4d001f", 104),
                ("64001f", 105),
            ],
        );
    }

    #[test]
    fn codecs_with_new_profile() {
        assert_codecs(
            Some("640028"),
            &[
                ("640028", 102),
                ("42e01f", 103),
                ("4d001f", 104),
                ("640c1f", 105),
                ("64001f", 106),
            ],
        );
    }
}
