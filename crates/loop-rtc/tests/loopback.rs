//! A real WebRTC viewer against `RtcHost` over this machine's own network, with a stand-in for the
//! phone's screen: video reaches the viewer with the config in front of the keyframe, input comes
//! back only when the viewer may control, and a lagging viewer is resynchronised on a keyframe.

use anyhow::Result;
use bytes::BytesMut;
use loop_rtc::{IceConfig, Input, MayControl, RtcHost, Screen};
use rtc::rtp_transceiver::rtp_sender::RtpCodecKind;
use std::sync::atomic::{AtomicBool, AtomicUsize, Ordering};
use std::sync::{Arc, Mutex};
use std::time::Duration;
use tokio::sync::{broadcast, mpsc, watch};
use webrtc::data_channel::{DataChannel, DataChannelEvent};
use webrtc::media_stream::track_remote::{TrackRemote, TrackRemoteEvent};
use webrtc::peer_connection::{
    MediaEngine, PeerConnection, PeerConnectionBuilder, PeerConnectionEventHandler,
    RTCConfigurationBuilder, RTCIceGatheringState, RTCSessionDescription, Registry,
    register_default_interceptors,
};
use webrtc::rtp_transceiver::{RTCRtpTransceiverDirection, RTCRtpTransceiverInit};
use webrtc::runtime::default_runtime;

use loop_device::scrcpy::Packet;

const SPS: &[u8] = &[0, 0, 0, 1, 0x67, 0x42, 0xe0, 0x1f, 0xda, 0x05, 0x07, 0xe8];
const PPS: &[u8] = &[0, 0, 0, 1, 0x68, 0xce, 0x3c, 0x80];

fn pkt(flags: u8, pts_us: u64, data: &[u8]) -> Packet {
    let mut v = vec![flags];
    v.extend_from_slice(&pts_us.to_be_bytes());
    v.extend_from_slice(data);
    Packet::from(v)
}
fn config() -> Packet {
    pkt(1, 0, &[SPS, PPS].concat())
}
fn frame(key: bool, size: usize) -> Packet {
    let mut nal = vec![0, 0, 0, 1, if key { 0x65 } else { 0x41 }];
    nal.extend((0..size).map(|i| (i % 251) as u8 | 1));
    pkt(if key { 2 } else { 0 }, 0, &nal)
}

struct FakeScreen {
    tx: broadcast::Sender<Packet>,
    snapshot: Mutex<Vec<Packet>>,
    inputs: Mutex<Vec<String>>,
    keyframes: AtomicUsize,
    gone: AtomicBool,
}

impl FakeScreen {
    fn new(capacity: usize) -> Arc<FakeScreen> {
        let (tx, _) = broadcast::channel(capacity);
        Arc::new(FakeScreen {
            tx,
            snapshot: Mutex::new(vec![config(), frame(true, 3000)]),
            inputs: Mutex::default(),
            keyframes: AtomicUsize::new(0),
            gone: AtomicBool::new(false),
        })
    }
}

#[async_trait::async_trait]
impl Screen for FakeScreen {
    fn name(&self) -> String {
        "fake".into()
    }
    fn subscribe(&self) -> (Vec<Packet>, broadcast::Receiver<Packet>) {
        (self.snapshot.lock().unwrap().clone(), self.tx.subscribe())
    }
    async fn request_keyframe(&self) -> Result<()> {
        self.keyframes.fetch_add(1, Ordering::SeqCst);
        Ok(())
    }
    async fn ended(&self) {
        while !self.gone.load(Ordering::SeqCst) {
            tokio::time::sleep(Duration::from_millis(20)).await;
        }
    }
    async fn input(&self, i: &Input) -> Result<()> {
        self.inputs.lock().unwrap().push(format!("{i:?}"));
        Ok(())
    }
}

struct ViewerHandler {
    gathered: watch::Sender<bool>,
    rtp: mpsc::UnboundedSender<Vec<u8>>,
}

#[async_trait::async_trait]
impl PeerConnectionEventHandler for ViewerHandler {
    async fn on_ice_gathering_state_change(&self, state: RTCIceGatheringState) {
        if state == RTCIceGatheringState::Complete {
            let _ = self.gathered.send(true);
        }
    }
    async fn on_track(&self, track: Arc<dyn TrackRemote>) {
        let tx = self.rtp.clone();
        tokio::spawn(async move {
            while let Some(evt) = track.poll().await {
                if let TrackRemoteEvent::OnRtpPacket(p) = evt {
                    let _ = tx.send(p.payload.to_vec());
                }
            }
        });
    }
}

struct Viewer {
    pc: Box<dyn PeerConnection>,
    dc: Arc<dyn DataChannel>,
    rtp: mpsc::UnboundedReceiver<Vec<u8>>,
    offer: String,
}

async fn viewer() -> Viewer {
    let mut media = MediaEngine::default();
    media.register_default_codecs().unwrap();
    let registry = register_default_interceptors(Registry::new(), &mut media).unwrap();
    let (gathered, mut gathered_rx) = watch::channel(false);
    let (rtp_tx, rtp) = mpsc::unbounded_channel();
    let pc = PeerConnectionBuilder::new()
        .with_configuration(RTCConfigurationBuilder::new().build())
        .with_media_engine(media)
        .with_interceptor_registry(registry)
        .with_handler(Arc::new(ViewerHandler {
            gathered,
            rtp: rtp_tx,
        }))
        .with_runtime(default_runtime().unwrap())
        .with_udp_addrs(vec!["0.0.0.0:0".to_string()])
        .build()
        .await
        .unwrap();
    pc.add_transceiver_from_kind(
        RtpCodecKind::Video,
        Some(RTCRtpTransceiverInit {
            direction: RTCRtpTransceiverDirection::Recvonly,
            ..Default::default()
        }),
    )
    .await
    .unwrap();
    let dc = pc.create_data_channel("input", None).await.unwrap();
    let offer = pc.create_offer(None).await.unwrap();
    pc.set_local_description(offer).await.unwrap();
    tokio::time::timeout(Duration::from_secs(5), async {
        gathered_rx.wait_for(|g| *g).await.is_ok()
    })
    .await
    .expect("the viewer gathered its addresses");
    let offer = serde_json::to_string(&pc.local_description().await.unwrap()).unwrap();
    Viewer {
        pc: Box::new(pc),
        dc,
        rtp,
        offer,
    }
}

async fn connect(
    host: &Arc<RtcHost>,
    screen: Arc<FakeScreen>,
    may: bool,
) -> (Viewer, Arc<AtomicBool>) {
    let allowed = Arc::new(AtomicBool::new(may));
    let a = allowed.clone();
    let may_control: MayControl = Arc::new(move || a.load(Ordering::SeqCst));
    let v = viewer().await;
    let answer = host
        .open("phone-1", screen, &v.offer, may_control)
        .await
        .expect("the computer answers");
    v.pc.set_remote_description(serde_json::from_str::<RTCSessionDescription>(&answer).unwrap())
        .await
        .unwrap();
    (v, allowed)
}

/// The data channel is open when its first event says so.
async fn open(dc: &Arc<dyn DataChannel>) {
    tokio::time::timeout(Duration::from_secs(15), async {
        loop {
            match dc.poll().await {
                Some(DataChannelEvent::OnOpen) => return,
                None => panic!("the data channel closed"),
                _ => {}
            }
        }
    })
    .await
    .expect("the data channel opened");
}

async fn first_rtp(v: &mut Viewer) -> Vec<u8> {
    tokio::time::timeout(Duration::from_secs(15), v.rtp.recv())
        .await
        .expect("video arrived")
        .expect("the track is open")
}

/// NAL type of an RTP payload: single NAL, STAP-A (24, which holds the parameter sets) or FU-A (28).
fn nal_type(payload: &[u8]) -> u8 {
    payload[0] & 0x1f
}

#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn the_viewer_gets_the_parameter_sets_first_then_the_picture() {
    let host = RtcHost::new(IceConfig::default());
    let screen = FakeScreen::new(256);
    let (mut v, _) = connect(&host, screen.clone(), false).await;

    let first = first_rtp(&mut v).await;
    assert!(
        matches!(nal_type(&first), 7 | 8 | 24),
        "SPS/PPS come before any picture data, got NAL type {}",
        nal_type(&first)
    );
    // Then the keyframe from the snapshot, in as many packets as it takes.
    let mut seen_picture = false;
    for _ in 0..20 {
        let p = first_rtp(&mut v).await;
        if matches!(nal_type(&p), 1 | 5 | 28) {
            seen_picture = true;
            break;
        }
    }
    assert!(seen_picture, "the picture followed the parameter sets");
    assert_eq!(host.viewers(), vec!["phone-1".to_string()]);
    host.close_all();
}

#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn input_acts_on_the_phone_only_while_the_viewer_may_control_it() {
    let host = RtcHost::new(IceConfig::default());
    let screen = FakeScreen::new(256);
    let (v, allowed) = connect(&host, screen.clone(), false).await;
    open(&v.dc).await;

    // Not holding the phone: a touch is dropped, asking for a keyframe still works.
    v.dc.send(BytesMut::from(
        &br#"{"t":"touch","a":0,"x":0.5,"y":0.5}"#[..],
    ))
    .await
    .unwrap();
    v.dc.send(BytesMut::from(&br#"{"t":"keyFrame"}"#[..]))
        .await
        .unwrap();
    tokio::time::sleep(Duration::from_millis(500)).await;
    assert_eq!(
        screen.inputs.lock().unwrap().clone(),
        vec!["KeyFrame".to_string()]
    );

    // Having taken it over: the touch goes through, garbage does not.
    allowed.store(true, Ordering::SeqCst);
    v.dc.send(BytesMut::from(&b"not json"[..])).await.unwrap();
    v.dc.send(BytesMut::from(&br#"{"t":"back"}"#[..]))
        .await
        .unwrap();
    tokio::time::sleep(Duration::from_millis(500)).await;
    assert_eq!(
        screen.inputs.lock().unwrap().clone(),
        vec!["KeyFrame".to_string(), "Back".to_string()]
    );
    host.close_all();
}

#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn a_viewer_that_falls_behind_is_resynchronised_on_a_keyframe_not_cut_off() {
    let host = RtcHost::new(IceConfig::default());
    // A queue of 4: a burst of frames overruns it while the host task is not reading.
    let screen = FakeScreen::new(4);
    let (mut v, _) = connect(&host, screen.clone(), false).await;
    open(&v.dc).await;
    first_rtp(&mut v).await;
    let before = screen.keyframes.load(Ordering::SeqCst);

    for i in 0..400 {
        let _ = screen.tx.send(frame(i % 60 == 0, 400));
    }
    // Overrun noticed: a keyframe was asked for, and the connection is still alive.
    tokio::time::timeout(Duration::from_secs(10), async {
        while screen.keyframes.load(Ordering::SeqCst) == before {
            tokio::time::sleep(Duration::from_millis(50)).await;
        }
    })
    .await
    .expect("a keyframe was requested after the lag");
    assert_eq!(
        host.viewers(),
        vec!["phone-1".to_string()],
        "the view survived the lag"
    );

    // And the picture goes on once the next keyframe arrives.
    let _ = screen.tx.send(frame(true, 400));
    let _ = screen.tx.send(frame(false, 400));
    let mut got = 0;
    while let Ok(Some(_)) = tokio::time::timeout(Duration::from_secs(3), v.rtp.recv()).await {
        got += 1;
        if got > 3 {
            break;
        }
    }
    assert!(got > 3, "video flows again");
    host.close_all();
}

#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn closing_a_view_ends_it_and_a_second_one_for_the_same_screen_replaces_the_first() {
    let host = RtcHost::new(IceConfig::default());
    let screen = FakeScreen::new(256);
    let (mut first, _) = connect(&host, screen.clone(), false).await;
    first_rtp(&mut first).await;
    let (mut second, _) = connect(&host, screen.clone(), false).await;
    first_rtp(&mut second).await;
    assert_eq!(
        host.viewers(),
        vec!["phone-1".to_string()],
        "one view per screen"
    );
    host.close("phone-1");
    assert!(host.viewers().is_empty());
    // An offer that is not SDP is refused without leaving a view behind.
    assert!(
        host.open("phone-2", screen, "not json", Arc::new(|| false))
            .await
            .is_err()
    );
    assert!(host.viewers().is_empty());
}
