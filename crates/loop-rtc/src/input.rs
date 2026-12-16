//! What a phone sends on the data channel: the same JSON as the local `/control` socket
//! (`loop_device::ws`), without the list of target phones (the connection is for one phone).

use anyhow::{Context, Result};
use serde::Deserialize;

/// A data-channel message is a short JSON text; anything bigger is not one.
pub const MAX_MESSAGE: usize = 8 * 1024;

#[derive(Debug, PartialEq, Deserialize)]
#[serde(tag = "t", rename_all = "camelCase")]
pub enum Input {
    /// a: 0 down / 1 up / 2 move; x, y normalised 0..1
    Touch {
        a: u8,
        x: f32,
        y: f32,
    },
    Scroll {
        x: f32,
        y: f32,
        dx: f32,
        dy: f32,
    },
    Key {
        code: i32,
        a: Option<u8>,
    },
    Back,
    Text {
        text: String,
    },
    /// The viewer's decoder broke: send a new keyframe. Changes nothing on the phone.
    KeyFrame,
}

impl Input {
    pub fn parse(msg: &[u8]) -> Result<Input> {
        anyhow::ensure!(msg.len() <= MAX_MESSAGE, "message too long");
        serde_json::from_slice(msg).context("not an input message")
    }

    /// Whether it acts on the phone, so only whoever has taken it over may send it.
    pub fn acts_on_phone(&self) -> bool {
        !matches!(self, Input::KeyFrame)
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn the_messages_the_local_control_socket_takes_parse() {
        assert_eq!(
            Input::parse(br#"{"t":"touch","a":0,"x":0.5,"y":0.25}"#).unwrap(),
            Input::Touch {
                a: 0,
                x: 0.5,
                y: 0.25
            }
        );
        assert_eq!(
            Input::parse(br#"{"t":"scroll","x":0.5,"y":0.5,"dx":0,"dy":-1}"#).unwrap(),
            Input::Scroll {
                x: 0.5,
                y: 0.5,
                dx: 0.0,
                dy: -1.0
            }
        );
        assert_eq!(
            Input::parse(br#"{"t":"key","code":66}"#).unwrap(),
            Input::Key { code: 66, a: None }
        );
        assert_eq!(Input::parse(br#"{"t":"back"}"#).unwrap(), Input::Back);
        assert_eq!(
            Input::parse(r#"{"t":"text","text":"你好"}"#.as_bytes()).unwrap(),
            Input::Text {
                text: "你好".into()
            }
        );
        assert_eq!(
            Input::parse(br#"{"t":"keyFrame"}"#).unwrap(),
            Input::KeyFrame
        );
    }

    #[test]
    fn garbage_and_oversize_are_refused() {
        assert!(Input::parse(b"nope").is_err());
        assert!(Input::parse(br#"{"t":"reboot"}"#).is_err());
        assert!(Input::parse(&vec![b' '; MAX_MESSAGE + 1]).is_err());
    }

    #[test]
    fn only_asking_for_a_keyframe_is_open_to_a_viewer_who_has_not_taken_over() {
        assert!(!Input::KeyFrame.acts_on_phone());
        assert!(Input::Back.acts_on_phone());
        assert!(
            Input::Touch {
                a: 0,
                x: 0.0,
                y: 0.0
            }
            .acts_on_phone()
        );
    }
}
