//! Encoders for the scrcpy v3 control protocol (client -> device).
//! Reference: scrcpy app/src/control_msg.c

pub const TYPE_INJECT_KEYCODE: u8 = 0;
pub const TYPE_INJECT_TEXT: u8 = 1;
pub const TYPE_INJECT_TOUCH: u8 = 2;
pub const TYPE_INJECT_SCROLL: u8 = 3;
pub const TYPE_BACK_OR_SCREEN_ON: u8 = 4;
pub const TYPE_GET_CLIPBOARD: u8 = 8;
pub const TYPE_SET_CLIPBOARD: u8 = 9;
/// scrcpy ≥ 3.0: restart the encoder, which sends a new config + keyframe.
pub const TYPE_RESET_VIDEO: u8 = 17;

pub const ACTION_DOWN: u8 = 0;
pub const ACTION_UP: u8 = 1;
#[allow(dead_code)]
pub const ACTION_MOVE: u8 = 2;

/// scrcpy's "generic finger" pointer id: injected as a touchscreen finger, not a mouse.
pub const POINTER_ID_GENERIC_FINGER: i64 = -2;

#[allow(dead_code)]
pub mod keycode {
    pub const HOME: i32 = 3;
    pub const BACK: i32 = 4;
    pub const VOLUME_UP: i32 = 24;
    pub const VOLUME_DOWN: i32 = 25;
    pub const POWER: i32 = 26;
    pub const DEL: i32 = 67;
    pub const ENTER: i32 = 66;
    pub const APP_SWITCH: i32 = 187;
}

fn float_to_u16fp(f: f32) -> u16 {
    let f = f.clamp(0.0, 1.0);
    let v = (f * 65536.0) as u32;
    v.min(0xffff) as u16
}

fn float_to_i16fp(f: f32) -> i16 {
    let f = f.clamp(-1.0, 1.0);
    let v = (f * 32768.0) as i32;
    v.clamp(-0x8000, 0x7fff) as i16
}

pub fn touch(action: u8, x: i32, y: i32, w: u16, h: u16) -> Vec<u8> {
    let mut b = Vec::with_capacity(32);
    b.push(TYPE_INJECT_TOUCH);
    b.push(action);
    b.extend_from_slice(&POINTER_ID_GENERIC_FINGER.to_be_bytes());
    b.extend_from_slice(&x.to_be_bytes());
    b.extend_from_slice(&y.to_be_bytes());
    b.extend_from_slice(&w.to_be_bytes());
    b.extend_from_slice(&h.to_be_bytes());
    let pressure = if action == ACTION_UP { 0.0 } else { 1.0 };
    b.extend_from_slice(&float_to_u16fp(pressure).to_be_bytes());
    b.extend_from_slice(&0i32.to_be_bytes()); // action button
    b.extend_from_slice(&0i32.to_be_bytes()); // buttons
    b
}

/// hscroll/vscroll in "notches", clamped to [-16, 16] then normalised as scrcpy does.
pub fn scroll(x: i32, y: i32, w: u16, h: u16, hscroll: f32, vscroll: f32) -> Vec<u8> {
    let mut b = Vec::with_capacity(21);
    b.push(TYPE_INJECT_SCROLL);
    b.extend_from_slice(&x.to_be_bytes());
    b.extend_from_slice(&y.to_be_bytes());
    b.extend_from_slice(&w.to_be_bytes());
    b.extend_from_slice(&h.to_be_bytes());
    b.extend_from_slice(&float_to_i16fp(hscroll / 16.0).to_be_bytes());
    b.extend_from_slice(&float_to_i16fp(vscroll / 16.0).to_be_bytes());
    b.extend_from_slice(&0i32.to_be_bytes());
    b
}

pub fn keycode(action: u8, code: i32) -> Vec<u8> {
    keycode_with_meta(action, code, 0)
}

pub fn keycode_with_meta(action: u8, code: i32, meta: i32) -> Vec<u8> {
    let mut b = Vec::with_capacity(14);
    b.push(TYPE_INJECT_KEYCODE);
    b.push(action);
    b.extend_from_slice(&code.to_be_bytes());
    b.extend_from_slice(&0i32.to_be_bytes()); // repeat
    b.extend_from_slice(&meta.to_be_bytes());
    b
}

/// Only reliable for ASCII; use `set_clipboard_paste` for CJK and other text.
#[allow(dead_code)]
pub fn text(s: &str) -> Vec<u8> {
    let bytes = s.as_bytes();
    let mut b = Vec::with_capacity(5 + bytes.len());
    b.push(TYPE_INJECT_TEXT);
    b.extend_from_slice(&(bytes.len() as u32).to_be_bytes());
    b.extend_from_slice(bytes);
    b
}

/// Set device clipboard and paste it into the focused field — works for any Unicode text.
pub fn set_clipboard_paste(sequence: u64, s: &str) -> Vec<u8> {
    let bytes = s.as_bytes();
    let mut b = Vec::with_capacity(14 + bytes.len());
    b.push(TYPE_SET_CLIPBOARD);
    b.extend_from_slice(&sequence.to_be_bytes());
    b.push(1); // paste
    b.extend_from_slice(&(bytes.len() as u32).to_be_bytes());
    b.extend_from_slice(bytes);
    b
}

/// Set the device clipboard without pasting (computer → phone copy).
pub fn set_clipboard(sequence: u64, s: &str) -> Vec<u8> {
    let mut b = set_clipboard_paste(sequence, s);
    b[9] = 0;
    b
}

/// Ask the phone for its clipboard (answered with a clipboard device message while autosync
/// is off). `press_copy` presses COPY first (copy_key 1).
pub fn get_clipboard(press_copy: bool) -> Vec<u8> {
    vec![TYPE_GET_CLIPBOARD, press_copy as u8]
}

pub fn reset_video() -> Vec<u8> {
    vec![TYPE_RESET_VIDEO]
}

pub fn back_or_screen_on(action: u8) -> Vec<u8> {
    vec![TYPE_BACK_OR_SCREEN_ON, action]
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn message_sizes_match_protocol() {
        assert_eq!(touch(ACTION_DOWN, 1, 2, 3, 4).len(), 32);
        assert_eq!(scroll(1, 2, 3, 4, 0.0, 1.0).len(), 21);
        assert_eq!(keycode(ACTION_DOWN, keycode::HOME).len(), 14);
        assert_eq!(
            &keycode_with_meta(ACTION_DOWN, 29, 0x3000)[10..],
            &[0, 0, 48, 0]
        );
        assert_eq!(text("ab").len(), 7);
        assert_eq!(set_clipboard_paste(1, "你好").len(), 14 + 6);
        assert_eq!(set_clipboard(1, "a")[9], 0);
        assert_eq!(set_clipboard_paste(1, "a")[9], 1);
    }

    #[test]
    fn touch_layout() {
        let m = touch(ACTION_DOWN, 100, 200, 720, 1600);
        assert_eq!(m[0], TYPE_INJECT_TOUCH);
        assert_eq!(&m[2..10], &(-2i64).to_be_bytes());
        assert_eq!(&m[10..14], &100i32.to_be_bytes());
        assert_eq!(&m[18..20], &720u16.to_be_bytes());
        assert_eq!(&m[22..24], &0xffffu16.to_be_bytes());
    }
}

/// Device → computer messages (scrcpy v3: app/src/device_msg.c).
#[derive(Debug, Clone, PartialEq)]
pub enum DeviceMsg {
    Clipboard(String),
    AckClipboard(u64),
    Other,
}

/// Parse one device message from the front of `buf`. Returns the message and its length, or
/// `None` if more bytes are needed.
pub fn parse_device_msg(buf: &[u8]) -> Option<(DeviceMsg, usize)> {
    let t = *buf.first()?;
    match t {
        0 => {
            let len = u32::from_be_bytes(buf.get(1..5)?.try_into().ok()?) as usize;
            let text = buf.get(5..5 + len)?;
            Some((
                DeviceMsg::Clipboard(String::from_utf8_lossy(text).into_owned()),
                5 + len,
            ))
        }
        1 => {
            let seq = u64::from_be_bytes(buf.get(1..9)?.try_into().ok()?);
            Some((DeviceMsg::AckClipboard(seq), 9))
        }
        2 => {
            // UHID output: id u16, size u16, data
            let size = u16::from_be_bytes(buf.get(3..5)?.try_into().ok()?) as usize;
            buf.get(5..5 + size)?;
            Some((DeviceMsg::Other, 5 + size))
        }
        _ => Some((DeviceMsg::Other, buf.len())),
    }
}

#[cfg(test)]
mod device_msg_tests {
    use super::*;

    #[test]
    fn clipboard_message() {
        let mut b = vec![0u8];
        b.extend_from_slice(&6u32.to_be_bytes());
        b.extend_from_slice("你好".as_bytes());
        b.push(1);
        assert_eq!(
            parse_device_msg(&b),
            Some((DeviceMsg::Clipboard("你好".into()), 11))
        );
        assert_eq!(parse_device_msg(&b[..7]), None, "incomplete");
        let mut a = vec![1u8];
        a.extend_from_slice(&7u64.to_be_bytes());
        assert_eq!(parse_device_msg(&a), Some((DeviceMsg::AckClipboard(7), 9)));
    }
}
