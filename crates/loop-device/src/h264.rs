//! Minimal H.264 SPS parser: just enough to learn the frame size after a rotation,
//! so touch coordinates map correctly even for devices nobody is viewing.

struct Bits<'a> {
    d: &'a [u8],
    pos: usize,
}

impl<'a> Bits<'a> {
    fn bit(&mut self) -> Option<u32> {
        let byte = *self.d.get(self.pos / 8)?;
        let b = (byte >> (7 - (self.pos % 8))) & 1;
        self.pos += 1;
        Some(b as u32)
    }
    fn bits(&mut self, n: u32) -> Option<u32> {
        let mut v = 0;
        for _ in 0..n {
            v = (v << 1) | self.bit()?;
        }
        Some(v)
    }
    fn ue(&mut self) -> Option<u32> {
        let mut zeros = 0;
        while self.bit()? == 0 {
            zeros += 1;
            if zeros > 31 {
                return None;
            }
        }
        Some((1u32 << zeros) - 1 + self.bits(zeros)?)
    }
    fn se(&mut self) -> Option<i32> {
        let k = self.ue()?;
        Some(if k % 2 == 1 {
            k.div_ceil(2) as i32
        } else {
            -((k / 2) as i32)
        })
    }
}

fn unescape(nal: &[u8]) -> Vec<u8> {
    let mut out = Vec::with_capacity(nal.len());
    let mut zeros = 0;
    for &b in nal {
        if zeros >= 2 && b == 3 {
            zeros = 0;
            continue;
        }
        zeros = if b == 0 { zeros + 1 } else { 0 };
        out.push(b);
    }
    out
}

/// Iterate NAL units in an Annex-B byte stream.
pub fn nals(data: &[u8]) -> Vec<&[u8]> {
    let mut starts = Vec::new();
    let mut i = 0;
    while i + 3 <= data.len() {
        if data[i] == 0 && data[i + 1] == 0 && data[i + 2] == 1 {
            starts.push(i + 3);
            i += 3;
        } else {
            i += 1;
        }
    }
    starts
        .iter()
        .enumerate()
        .map(|(k, &s)| {
            let mut e = starts.get(k + 1).map(|n| n - 3).unwrap_or(data.len());
            while e > s && data[e - 1] == 0 {
                e -= 1;
            }
            &data[s..e]
        })
        .collect()
}

fn skip_scaling_list(b: &mut Bits, size: usize) -> Option<()> {
    let (mut last, mut next) = (8i32, 8i32);
    for _ in 0..size {
        if next != 0 {
            next = (last + b.se()? + 256) % 256;
        }
        last = if next == 0 { last } else { next };
    }
    Some(())
}

/// The `profile-level-id` (six hex digits: profile_idc, constraint flags, level_idc) of the first
/// SPS in an Annex-B config packet, as SDP wants it in `a=fmtp`.
pub fn profile_level_id(annexb: &[u8]) -> Option<String> {
    let nal = nals(annexb)
        .into_iter()
        .find(|n| n.len() >= 4 && n[0] & 0x1f == 7)?;
    Some(format!("{:02x}{:02x}{:02x}", nal[1], nal[2], nal[3]))
}

/// Return (width, height) from the first SPS in an Annex-B config packet.
pub fn sps_size(annexb: &[u8]) -> Option<(u32, u32)> {
    let nal = nals(annexb)
        .into_iter()
        .find(|n| !n.is_empty() && n[0] & 0x1f == 7)?;
    let rbsp = unescape(&nal[1..]);
    let mut b = Bits { d: &rbsp, pos: 0 };
    let profile = b.bits(8)?;
    b.bits(16)?; // constraint flags + level
    b.ue()?; // sps id
    let mut chroma_format = 1;
    if matches!(
        profile,
        100 | 110 | 122 | 244 | 44 | 83 | 86 | 118 | 128 | 138 | 139 | 134 | 135
    ) {
        chroma_format = b.ue()?;
        if chroma_format == 3 {
            b.bit()?;
        }
        b.ue()?;
        b.ue()?;
        b.bit()?;
        if b.bit()? == 1 {
            let n = if chroma_format != 3 { 8 } else { 12 };
            for i in 0..n {
                if b.bit()? == 1 {
                    skip_scaling_list(&mut b, if i < 6 { 16 } else { 64 })?;
                }
            }
        }
    }
    b.ue()?; // log2_max_frame_num
    let poc_type = b.ue()?;
    if poc_type == 0 {
        b.ue()?;
    } else if poc_type == 1 {
        b.bit()?;
        b.se()?;
        b.se()?;
        for _ in 0..b.ue()? {
            b.se()?;
        }
    }
    b.ue()?; // max_num_ref_frames
    b.bit()?;
    let w_mbs = b.ue()? + 1;
    let h_map = b.ue()? + 1;
    let frame_mbs_only = b.bit()?;
    if frame_mbs_only == 0 {
        b.bit()?;
    }
    b.bit()?;
    let (mut cl, mut cr, mut ct, mut cb) = (0, 0, 0, 0);
    if b.bit()? == 1 {
        cl = b.ue()?;
        cr = b.ue()?;
        ct = b.ue()?;
        cb = b.ue()?;
    }
    let (sub_w, sub_h) = match chroma_format {
        0 => (1, 1),
        1 => (2, 2),
        2 => (2, 1),
        _ => (1, 1),
    };
    let crop_x = if chroma_format == 0 { 1 } else { sub_w };
    let crop_y = (if chroma_format == 0 { 1 } else { sub_h }) * (2 - frame_mbs_only);
    let w = w_mbs * 16 - crop_x * (cl + cr);
    let h = (2 - frame_mbs_only) * h_map * 16 - crop_y * (ct + cb);
    Some((w, h))
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn parses_real_sps() {
        // Generated with ffmpeg/libx264.
        let high_1080x2340 = [
            0, 0, 1, 0x67, 0x64, 0x00, 0x32, 0xac, 0xd9, 0x40, 0x44, 0x01, 0x27, 0xe5, 0x9f, 0x01,
            0x10, 0x00, 0x00, 0x03, 0x00, 0x10, 0x00, 0x00, 0x03, 0x00, 0x20, 0xf1, 0x83, 0x19,
            0x60,
        ];
        assert_eq!(sps_size(&high_1080x2340), Some((1080, 2340)));
        let baseline_1280x720 = [
            0, 0, 1, 0x67, 0x42, 0xc0, 0x1f, 0xd9, 0x00, 0x50, 0x05, 0xbb, 0x01, 0x10, 0x00, 0x00,
            0x03, 0x00, 0x10, 0x00, 0x00, 0x03, 0x00, 0x20, 0xf1, 0x83, 0x24, 0x80,
        ];
        assert_eq!(sps_size(&baseline_1280x720), Some((1280, 720)));
    }
}

#[cfg(test)]
mod profile_tests {
    use super::*;

    #[test]
    fn the_profile_level_id_is_the_three_bytes_after_the_nal_header() {
        let high = [0, 0, 0, 1, 0x67, 0x64, 0x00, 0x32, 0xac, 0xd9, 0x40];
        assert_eq!(profile_level_id(&high).as_deref(), Some("640032"));
        // A config packet with PPS first and no SPS has none.
        assert_eq!(
            profile_level_id(&[0, 0, 0, 1, 0x68, 0xee, 0x3c, 0x80]),
            None
        );
    }
}
