//! From scrcpy's packets (`[flags u8][pts u64 BE][Annex-B data]`, see `loop_device::scrcpy`) to the
//! access units a WebRTC H.264 track wants. Pure: no sockets, so every rule is a plain test.
//!
//! A decoder that joins late needs SPS/PPS in front of an IDR frame, so the latest config is
//! glued to each keyframe. Delta frames are dropped until a keyframe has gone out, both at the
//! start and after frames were lost on the way: a P frame without its reference only smears.

use bytes::Bytes;
use loop_device::scrcpy::{FLAG_CONFIG, FLAG_KEY};
use std::time::Duration;

/// One access unit, ready for `write_sample`.
#[derive(Debug, PartialEq, Eq)]
pub struct Unit {
    pub data: Bytes,
    pub duration: Duration,
    pub key: bool,
}

pub struct Framer {
    config: Option<Bytes>,
    /// No keyframe has gone out since the start or the last loss.
    need_key: bool,
    last_pts: Option<u64>,
}

const DEFAULT_FRAME: Duration = Duration::from_millis(33);
const MIN_FRAME: Duration = Duration::from_millis(1);
/// A still screen sends nothing for a while; the gap is not the frame's length.
const MAX_FRAME: Duration = Duration::from_millis(250);

impl Default for Framer {
    fn default() -> Self {
        Framer {
            config: None,
            need_key: true,
            last_pts: None,
        }
    }
}

impl Framer {
    /// The latest SPS/PPS packet, as sent (Annex-B), once one has been seen.
    pub fn config(&self) -> Option<&[u8]> {
        self.config.as_deref()
    }

    /// Frames were dropped between the last one pushed and the next: wait for a keyframe.
    pub fn lost(&mut self) {
        self.need_key = true;
    }

    pub fn needs_key(&self) -> bool {
        self.need_key
    }

    /// Feed one scrcpy packet; the unit to send, if any.
    pub fn push(&mut self, packet: &[u8]) -> Option<Unit> {
        let (&flags, rest) = packet.split_first()?;
        let pts = u64::from_be_bytes(rest.get(..8)?.try_into().ok()?);
        let data = &rest[8..];
        if data.is_empty() {
            return None;
        }
        if flags & FLAG_CONFIG != 0 {
            // A new config (rotation) is followed by its own keyframe; nothing from the old picture may go on.
            self.config = Some(Bytes::copy_from_slice(data));
            self.need_key = true;
            return None;
        }
        let key = flags & FLAG_KEY != 0;
        let duration = match self.last_pts {
            Some(prev) if pts > prev => {
                Duration::from_micros(pts - prev).clamp(MIN_FRAME, MAX_FRAME)
            }
            _ => DEFAULT_FRAME,
        };
        self.last_pts = Some(pts);
        if key {
            let config = self.config.as_ref()?; // no SPS/PPS yet: a decoder could not start on it
            self.need_key = false;
            let mut v = Vec::with_capacity(config.len() + data.len());
            v.extend_from_slice(config);
            v.extend_from_slice(data);
            return Some(Unit {
                data: v.into(),
                duration,
                key: true,
            });
        }
        if self.need_key {
            return None;
        }
        Some(Unit {
            data: Bytes::copy_from_slice(data),
            duration,
            key: false,
        })
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn pkt(flags: u8, pts_us: u64, data: &[u8]) -> Vec<u8> {
        let mut v = vec![flags];
        v.extend_from_slice(&pts_us.to_be_bytes());
        v.extend_from_slice(data);
        v
    }
    const SPS: &[u8] = &[0, 0, 0, 1, 0x67, 1];
    const IDR: &[u8] = &[0, 0, 0, 1, 0x65, 2];
    const P: &[u8] = &[0, 0, 0, 1, 0x41, 3];

    #[test]
    fn a_keyframe_carries_the_config_and_p_frames_wait_for_it() {
        let mut f = Framer::default();
        assert_eq!(f.push(&pkt(0, 0, P)), None, "no keyframe yet");
        assert_eq!(
            f.push(&pkt(FLAG_CONFIG, 0, SPS)),
            None,
            "a config is not a picture"
        );
        let key = f.push(&pkt(FLAG_KEY, 1_000, IDR)).unwrap();
        assert!(key.key);
        assert_eq!(&key.data[..], [SPS, IDR].concat());
        assert_eq!(
            f.push(&pkt(0, 34_000, P)).unwrap().data,
            Bytes::from_static(P)
        );
    }

    #[test]
    fn a_keyframe_without_a_config_cannot_start_a_decoder() {
        let mut f = Framer::default();
        assert_eq!(f.push(&pkt(FLAG_KEY, 0, IDR)), None);
        assert!(f.needs_key());
    }

    #[test]
    fn after_a_loss_nothing_goes_out_until_the_next_keyframe() {
        let mut f = Framer::default();
        f.push(&pkt(FLAG_CONFIG, 0, SPS));
        f.push(&pkt(FLAG_KEY, 0, IDR)).unwrap();
        assert!(f.push(&pkt(0, 33_000, P)).is_some());
        f.lost();
        assert_eq!(f.push(&pkt(0, 66_000, P)), None);
        assert!(f.push(&pkt(FLAG_KEY, 99_000, IDR)).is_some());
        assert!(f.push(&pkt(0, 132_000, P)).is_some());
    }

    #[test]
    fn a_rotation_config_holds_frames_back_until_its_own_keyframe() {
        let mut f = Framer::default();
        f.push(&pkt(FLAG_CONFIG, 0, SPS));
        f.push(&pkt(FLAG_KEY, 0, IDR)).unwrap();
        f.push(&pkt(FLAG_CONFIG, 10, &[0, 0, 0, 1, 0x67, 9]));
        assert_eq!(f.push(&pkt(0, 20_000, P)), None);
        let key = f.push(&pkt(FLAG_KEY, 30_000, IDR)).unwrap();
        assert_eq!(
            &key.data[..6],
            [0, 0, 0, 1, 0x67, 9],
            "the new config, not the old one"
        );
    }

    #[test]
    fn durations_follow_the_timestamps_within_limits() {
        let mut f = Framer::default();
        f.push(&pkt(FLAG_CONFIG, 0, SPS));
        assert_eq!(
            f.push(&pkt(FLAG_KEY, 1_000_000, IDR)).unwrap().duration,
            DEFAULT_FRAME,
            "the first has nothing to compare with"
        );
        assert_eq!(
            f.push(&pkt(0, 1_016_000, P)).unwrap().duration,
            Duration::from_millis(16)
        );
        assert_eq!(
            f.push(&pkt(0, 6_016_000, P)).unwrap().duration,
            MAX_FRAME,
            "a still screen's gap is capped"
        );
        assert_eq!(
            f.push(&pkt(0, 6_016_000, P)).unwrap().duration,
            DEFAULT_FRAME,
            "a repeated timestamp is no length"
        );
    }

    #[test]
    fn a_truncated_packet_is_ignored() {
        let mut f = Framer::default();
        assert_eq!(f.push(&[]), None);
        assert_eq!(f.push(&[FLAG_KEY, 0, 0]), None);
        assert_eq!(f.push(&pkt(0, 0, &[])), None);
    }
}
