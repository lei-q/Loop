//! Per-task screen sampler. ADB and the encoder are on different transports.
//! Compare the encoder PTS against the Android reader's monotonic clock, never
//! the host's packet arrival order. A static, late or undecodable stream falls
//! back to a new ADB observation.
use loop_device::device::{Device, Observation, ObserveMode, StreamTiming};
use loop_device::scrcpy::{FLAG_CONFIG, FLAG_KEY, Session};
use openh264::{decoder::Decoder, formats::YUVSource};
use std::sync::{Arc, Mutex};
use std::time::{Duration, Instant};
use tokio::sync::watch;

use crate::phone::Phone;

#[derive(Default)]
pub(super) struct Sampler {
    active: Mutex<Option<Feed>>,
}

struct Feed {
    session: Arc<Session>,
    latest: watch::Receiver<Option<Arc<Frame>>>,
    burst: watch::Sender<Instant>,
    color_until: watch::Sender<Instant>,
    worker: tokio::task::JoinHandle<()>,
}

impl Drop for Feed {
    fn drop(&mut self) {
        self.worker.abort();
    }
}

struct Frame {
    received_ms: i64,
    pts: u64,
    width: u32,
    height: u32,
    luma: Vec<u8>,
    rgb: Option<Vec<u8>>,
}

impl Frame {
    fn translated(&self, other: &Self, direction: (i32, i32)) -> bool {
        let w = self.width as usize;
        let h = self.height as usize;
        if w < 96 || h < 96 || self.width != other.width || self.height != other.height {
            return false;
        }
        // Compare the same texture at zero offset and several displacements in
        // the requested direction. An unrelated animation is not a scroll.
        let mut costs = [[0u64; 19]; 4];
        let mut samples = 0;
        for y in (h / 4..h * 3 / 4).step_by((h / 32).max(1)) {
            for x in (w / 4..w * 3 / 4).step_by((w / 32).max(1)) {
                let value = self.luma[y * w + x];
                let (dx, dy) = direction;
                for (dir, scores) in [(dx, dy), (-dx, -dy), (-dy, dx), (dy, -dx)]
                    .iter()
                    .zip(&mut costs)
                {
                    for (i, cost) in scores.iter_mut().enumerate() {
                        // The first frame after network and encoder delay can
                        // already be hundreds of video pixels into a fling.
                        let offset = (i * i + i) as i32;
                        let shift_x = (dir.0 * offset).clamp(-(w as i32) / 4, w as i32 / 4);
                        let shift_y = (dir.1 * offset).clamp(-(h as i32) / 4, h as i32 / 4);
                        let next =
                            (y as i32 + shift_y) as usize * w + (x as i32 + shift_x) as usize;
                        *cost += u64::from(value.abs_diff(other.luma[next]));
                    }
                }
                samples += 1;
            }
        }
        let best = costs[0].iter().min().unwrap();
        let other = costs[1..].iter().flatten().min().unwrap();
        costs[0][0] > samples * 5 && best * 5 < costs[0][0] * 4 && best < other
    }

    fn validate(&self, display: (u32, u32), observed_us: u64) -> Option<u64> {
        let skew = self.pts.checked_sub(observed_us)?;
        if skew > 200_000 || display.0 == 0 || display.1 == 0 {
            return None;
        }
        let ratio = f64::from(self.width) * f64::from(display.1)
            / (f64::from(self.height) * f64::from(display.0));
        ((ratio - 1.).abs() < 0.015).then_some(skew / 1000)
    }

    fn encode(&self) -> Option<Vec<u8>> {
        use image::{
            ExtendedColorType, ImageEncoder,
            codecs::png::{CompressionType, FilterType, PngEncoder},
        };
        let mut data = Vec::new();
        PngEncoder::new_with_quality(&mut data, CompressionType::Fast, FilterType::Sub)
            .write_image(
                self.rgb.as_deref()?,
                self.width,
                self.height,
                ExtendedColorType::Rgb8,
            )
            .ok()?;
        Some(data)
    }
}

impl Feed {
    fn start(session: Arc<Session>) -> Self {
        let (tx, latest) = watch::channel(None);
        let (burst, active_until) = watch::channel(Instant::now() + Duration::from_secs(1));
        let (color_until, color) = watch::channel(Instant::now());
        let source = session.clone();
        let worker = tokio::spawn(async move {
            let (initial, mut rx) = source.subscribe();
            let mut initial = initial.into_iter();
            let mut config = None;
            let mut decoder = None;
            let mut last = None;
            let mut last_sample = None;
            loop {
                let packet = if let Some(packet) = initial.next() {
                    packet
                } else {
                    tokio::select! {
                        _ = source.ended() => break,
                        packet = rx.recv() => match packet {
                            Ok(packet) => packet,
                            Err(tokio::sync::broadcast::error::RecvError::Lagged(_)) => {
                                decoder = None;
                                tx.send_replace(None);
                                let _ = source.request_keyframe().await;
                                continue;
                            }
                            Err(_) => break,
                        }
                    }
                };
                if packet.len() <= 9 {
                    continue;
                }
                if packet[0] & FLAG_CONFIG != 0 {
                    config = Some(packet);
                    decoder = None;
                    last = None;
                    tx.send_replace(None);
                    continue;
                }
                let pts = u64::from_be_bytes(packet[1..9].try_into().unwrap());
                if last.is_some_and(|t| pts <= t) {
                    decoder = None;
                    tx.send_replace(None);
                }
                last = Some(pts);
                if decoder.is_none() && packet[0] & FLAG_KEY != 0 {
                    let Some(header) = &config else { continue };
                    let Ok(mut next) = Decoder::new() else { break };
                    if next.decode(&header[9..]).is_err() {
                        continue;
                    }
                    decoder = Some(next);
                }
                let Some(current) = decoder.as_mut() else {
                    continue;
                };
                let image = match current.decode(&packet[9..]) {
                    Ok(Some(image)) => image,
                    _ => {
                        decoder = None;
                        tx.send_replace(None);
                        continue;
                    }
                };
                let busy = Instant::now() < *active_until.borrow();
                let interval = Duration::from_millis(if busy { 32 } else { 350 });
                if initial.len() != 0
                    || last_sample.is_some_and(|t: Instant| t.elapsed() < interval)
                {
                    continue;
                }
                let (w, h) = image.dimensions();
                if w == 0 || h == 0 || w > 4096 || h > 4096 {
                    break;
                }
                // Tree-only gestures only need luminance. Respect the decoder's
                // padded row stride, and convert to RGB only for an actual PNG.
                let mut luma = Vec::with_capacity(w * h);
                for row in image.y().chunks_exact(image.strides().0).take(h) {
                    luma.extend_from_slice(&row[..w]);
                }
                let rgb = (Instant::now() < *color.borrow()).then(|| {
                    let mut pixels = vec![0; image.rgb8_len()];
                    image.write_rgb8(&mut pixels);
                    pixels
                });
                tx.send_replace(Some(Arc::new(Frame {
                    received_ms: crate::runlog::now_ms(),
                    pts,
                    width: w as u32,
                    height: h as u32,
                    luma,
                    rgb,
                })));
                last_sample = Some(Instant::now());
                tokio::task::yield_now().await;
            }
        });
        Self {
            session,
            latest,
            burst,
            color_until,
            worker,
        }
    }
}

impl Sampler {
    pub(super) fn watch(&self, session: &Arc<Session>) {
        let starting = self.active.lock().unwrap().is_none();
        self.subscribe(session);
        // A static display may have no recent frame in its GOP. Refresh it
        // during the first read, before the user command is dispatched.
        if starting && session.idle_ms() > 350 {
            let source = session.clone();
            tokio::spawn(async move {
                let _ = source.request_keyframe().await;
            });
        }
    }

    // Measure the first substantial pixel change independently from the tree
    // verification. Ignore system bars and require a fresh pre-action image.
    pub(super) fn movement(
        &self,
        session: &Arc<Session>,
        display: &super::MirrorDisplay,
        action: &loop_device::device::Action,
    ) -> Option<impl std::future::Future<Output = Option<i64>> + use<>> {
        let loop_device::device::Action::Swipe { x1, y1, x2, y2, .. } = *action else {
            return None;
        };
        let direction = ((x2 - x1).signum(), (y2 - y1).signum());
        let mut frames = self.subscribe(session);
        let before = frames.borrow_and_update().clone()?;
        let dispatched = crate::runlog::now_ms();
        // The dump begins on Android after the host requested it. Adding the
        // elapsed host time gives a conservative upper bound at dispatch.
        let elapsed = dispatched.checked_sub_unsigned(display.requested_ms)?;
        if !(0..=1000).contains(&elapsed) || !(0..=500).contains(&(dispatched - before.received_ms))
        {
            return None;
        }
        let barrier = display
            .observed_us
            .checked_add((elapsed as u64 + 1) * 1000)?;
        if before.pts > barrier || barrier - before.pts > 500_000 {
            return None;
        }
        Some(async move {
            loop {
                frames.changed().await.ok()?;
                let after = frames.borrow_and_update().clone()?;
                if after.width != before.width || after.height != before.height {
                    return None;
                }
                if after.pts <= barrier || after.received_ms < dispatched {
                    continue;
                }
                if before.translated(&after, direction) {
                    return Some(after.received_ms);
                }
            }
        })
    }

    fn subscribe(&self, session: &Arc<Session>) -> watch::Receiver<Option<Arc<Frame>>> {
        let mut active = self.active.lock().unwrap();
        if active
            .as_ref()
            .is_some_and(|f| !Arc::ptr_eq(&f.session, session) || f.worker.is_finished())
        {
            active.take();
        }
        let feed = active.get_or_insert_with(|| Feed::start(session.clone()));
        feed.burst
            .send_replace(Instant::now() + Duration::from_millis(650));
        feed.latest.clone()
    }

    pub(super) fn burst(&self) {
        if let Some(feed) = self.active.lock().unwrap().as_ref() {
            feed.burst
                .send_replace(Instant::now() + Duration::from_millis(900));
        }
    }

    pub(super) async fn observe(
        &self,
        device: &Device,
        session: Arc<Session>,
    ) -> Option<Observation> {
        let mut latest = self.subscribe(&session);
        if let Some(feed) = self.active.lock().unwrap().as_ref() {
            feed.color_until
                .send_replace(Instant::now() + Duration::from_millis(750));
        }
        let mut obs = Phone::observe(device, ObserveMode::Tree).await;
        if !super::usable_tree_frame(&obs) {
            return None;
        }
        let tree = obs.tree.as_ref()?;
        let display = tree.display_size?;
        let observed = tree.observed_us?;
        let started = Instant::now();
        let candidate = tokio::time::timeout(Duration::from_millis(115), async {
            loop {
                if let Some(frame) = latest.borrow_and_update().clone()
                    && frame.rgb.is_some()
                    && let Some(skew) = frame.validate(display, observed)
                {
                    return Some((frame, skew));
                }
                latest.changed().await.ok()?;
            }
        })
        .await
        .ok()
        .flatten();
        let (frame, skew) = candidate?;
        let frame_at_ms = obs.at + skew;
        let bytes = tokio::task::spawn_blocking(move || frame.encode())
            .await
            .ok()??;
        if !session.is_alive() || !device.mirror().is_some_and(|s| Arc::ptr_eq(&session, &s)) {
            return None;
        }
        let elapsed = started.elapsed().as_millis() as u64;
        obs.timings.screencap_ms = Some(elapsed);
        obs.timings.total_ms += elapsed;
        obs.screenshot = Some(bytes);
        obs.stream_timing = Some(StreamTiming {
            frame_at_ms,
            skew_ms: skew,
        });
        Some(obs)
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    #[test]
    fn movement_requires_translation_in_the_requested_direction() {
        let sample = |offset: usize| Frame {
            received_ms: 0,
            pts: 0,
            width: 240,
            height: 240,
            rgb: None,
            luma: (0..240 * 240)
                .map(|i| (((i / 240 + offset) * 37 + i % 240) % 251) as u8)
                .collect(),
        };
        let before = sample(0);
        assert!(before.translated(&sample(6), (0, -1)));
        assert!(before.translated(&sample(56), (0, -1)));
        assert!(!before.translated(&before, (0, -1)));
        assert!(!before.translated(&sample(6), (1, 0)));
    }
    #[tokio::test(flavor = "multi_thread", worker_threads = 2)]
    #[ignore = "LOOP_LATENCY_PHONE on an idle test display; decode locally and compare device clocks"]
    async fn live_frame_and_tree() -> anyhow::Result<()> {
        let serial = std::env::var("LOOP_LATENCY_PHONE")?;
        let jar = std::path::Path::new(env!("CARGO_MANIFEST_DIR"))
            .join("../../src-tauri/resources/scrcpy-server");
        let manager = loop_device::scrcpy::SessionManager::new(jar);
        let device = Device::new(&serial, manager.clone());
        let session = manager.ensure(&serial).await?;
        let sampler = Sampler::default();
        let latest = sampler.subscribe(&session);
        let mut matched = 0;
        for _ in 0..5 {
            let frame = async {
                tokio::time::sleep(Duration::from_millis(130)).await;
                session.request_keyframe().await
            };
            let (observed, requested) =
                tokio::join!(sampler.observe(&device, session.clone()), frame);
            requested?;
            if let Some(obs) = observed {
                matched += 1;
                let reply = super::super::observation_reply(&obs)?;
                assert!(reply["stream"]["skewMs"].as_u64().unwrap() <= 200);
                assert!(reply["pngB64"].is_string());
                eprintln!(
                    "stream timing={} ms={}",
                    reply["stream"], obs.timings.total_ms
                );
            } else {
                let tree = device.ui_dump().await?;
                eprintln!(
                    "reader_us={:?}, pts={:?}",
                    tree.observed_us,
                    latest.borrow().as_ref().map(|f| f.pts)
                );
            }
        }
        manager.stop_all();
        loop_device::reader::stop(&serial).await;
        anyhow::ensure!(matched > 0, "no stream frame matched the tree");
        Ok(())
    }
    #[test]
    fn late_delivery_cannot_turn_an_old_frame_into_fresh_evidence() {
        let frame = Frame {
            received_ms: 42,
            pts: 1_000_000,
            width: 576,
            height: 1024,
            luma: vec![],
            rgb: None,
        };
        assert_eq!(frame.validate((1440, 2560), 1_000_001), None);
        assert_eq!(frame.validate((1440, 2560), 920_000), Some(80));
        assert_eq!(frame.validate((2560, 1440), 920_000), None);
        assert_eq!(frame.validate((1440, 2560), 700_000), None);
    }
}
