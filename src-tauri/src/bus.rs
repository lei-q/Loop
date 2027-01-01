//! The host's event bus: everything the UI is told as it happens goes through here.
//!
//! The desktop window listens through Tauri (`lib.rs` forwards each event as `loop://<name>`),
//! a paired phone through the relay (doc/MOBILE.md). Both subscribe to the same stream, so a
//! phone sees what the window sees, and a command emits once instead of once per kind of client.
//!
//! Event names are bare (`changed`, `chat-delta`, `approval`, `errand`, `errand-error`).

use serde::Serialize;
use serde_json::{Value, json};
use std::collections::HashMap;
use std::sync::{Arc, Mutex};
use tokio::sync::broadcast;

#[derive(Clone, Debug)]
pub struct HostEvent {
    pub name: String,
    pub payload: Value,
}

#[derive(Clone)]
pub struct EventBus {
    tx: broadcast::Sender<HostEvent>,
}

impl EventBus {
    pub fn new() -> Self {
        Self {
            tx: broadcast::channel(256).0,
        }
    }

    /// Tell every listener. `false` = nobody is listening (the answer to a question that needs a
    /// person is then a no: see `engine::ask_user`).
    pub fn emit(&self, name: &str, payload: impl Serialize) -> bool {
        let payload = serde_json::to_value(payload).unwrap_or(Value::Null);
        self.tx
            .send(HostEvent {
                name: name.to_string(),
                payload,
            })
            .is_ok()
    }

    pub fn subscribe(&self) -> broadcast::Receiver<HostEvent> {
        self.tx.subscribe()
    }
}

/// Per-topic settings live only for this app session. Stop is internal to the host.
#[derive(Clone, Copy, Default, Debug, Serialize, serde::Deserialize, PartialEq)]
#[serde(rename_all = "camelCase")]
pub struct ChatModes {
    pub goal: bool,
    pub full_access: bool,
    #[serde(skip)]
    pub stopped: bool,
}

#[derive(Default)]
pub struct Chats {
    pub queue: crate::chat_queue::Queue,
    modes: Mutex<HashMap<String, tokio::sync::watch::Sender<ChatModes>>>,
    runs: Mutex<HashMap<String, Run>>,
}

struct Run {
    thread_id: String,
    /// The answer so far (a `reset` starts it over: what came before was a step).
    text: String,
    /// Thinking and lookups in the order they came, like the window's timeline.
    timeline: Vec<Value>,
    /// How many deltas have been applied. Events carry it too: a client that fetched the snapshot
    /// ignores events up to this number, so nothing is counted twice.
    seq: u64,
}

/// Keeps the turn registered; dropping it (the answer arrived, or failed) takes it off the list
/// and, when it was started with a bus, tells everyone with `chat-done {key, threadId}`: a screen
/// that was watching someone else's turn reloads the thread then. The answer is stored before
/// this runs.
pub struct RunGuard {
    chats: Arc<Chats>,
    key: String,
    thread_id: String,
    bus: Option<EventBus>,
}

impl Drop for RunGuard {
    fn drop(&mut self) {
        self.chats.runs.lock().unwrap().remove(&self.key);
        if let Some(bus) = &self.bus {
            bus.emit(
                "chat-done",
                json!({ "key": self.key, "threadId": self.thread_id }),
            );
            bus.emit("changed", json!([]));
        }
    }
}

impl Chats {
    pub fn watch(&self, tid: &str) -> tokio::sync::watch::Receiver<ChatModes> {
        self.modes
            .lock()
            .unwrap()
            .entry(tid.to_owned())
            .or_insert_with(|| tokio::sync::watch::channel(ChatModes::default()).0)
            .subscribe()
    }

    pub fn modes(&self, tid: &str) -> ChatModes {
        *self.watch(tid).borrow()
    }

    pub fn update(&self, tid: &str, change: impl FnOnce(&mut ChatModes)) {
        self.modes
            .lock()
            .unwrap()
            .entry(tid.to_owned())
            .or_insert_with(|| tokio::sync::watch::channel(ChatModes::default()).0)
            .send_modify(change);
    }

    pub fn keys(&self, tid: &str) -> Vec<String> {
        self.runs
            .lock()
            .unwrap()
            .iter()
            .filter(|(_, r)| r.thread_id == tid)
            .map(|(key, _)| key.clone())
            .collect()
    }

    /// A turn starts in `thread_id`; its deltas arrive under `key` (the caller's stream key).
    pub fn begin(self: &Arc<Self>, key: &str, thread_id: &str) -> RunGuard {
        let run = Run {
            thread_id: thread_id.to_string(),
            text: String::new(),
            timeline: vec![],
            seq: 0,
        };
        self.runs.lock().unwrap().insert(key.to_string(), run);
        RunGuard {
            chats: self.clone(),
            key: key.to_string(),
            thread_id: thread_id.to_string(),
            bus: None,
        }
    }

    /// Like [`Chats::begin`], and announce the end on `bus` (`chat-done`).
    pub fn begin_notify(self: &Arc<Self>, key: &str, thread_id: &str, bus: &EventBus) -> RunGuard {
        let mut g = self.begin(key, thread_id);
        g.bus = Some(bus.clone());
        g
    }

    /// A `chat_delta` from the model process (`{key, delta, reset, thinking?, step?}`): fold it
    /// into the running turn and add `threadId` and `seq`, so any client can place it.
    pub fn apply(&self, delta: &mut Value) {
        let Some(key) = delta["key"].as_str().map(str::to_string) else {
            return;
        };
        let mut runs = self.runs.lock().unwrap();
        let Some(run) = runs.get_mut(&key) else {
            return;
        };
        if delta["reset"].as_bool().unwrap_or(false) {
            run.text.clear();
        }
        if let Some(d) = delta["delta"].as_str() {
            run.text.push_str(d);
        }
        if let Some(t) = delta["thinking"].as_str().filter(|t| !t.is_empty()) {
            match run.timeline.last_mut() {
                Some(last) if last["t"] == "think" => {
                    let prev = last["text"].as_str().unwrap_or_default().to_string();
                    last["text"] = json!(prev + t);
                }
                _ => run.timeline.push(json!({ "t": "think", "text": t })),
            }
        }
        if let Some(label) = delta["step"].as_str().filter(|l| !l.is_empty()) {
            run.timeline.push(json!({ "t": "step", "label": label }));
        }
        run.seq += 1;
        delta["threadId"] = json!(run.thread_id);
        delta["seq"] = json!(run.seq);
    }

    /// The turn being answered in this thread, if any.
    pub fn snapshot(&self, thread_id: &str) -> Option<Value> {
        let runs = self.runs.lock().unwrap();
        let (key, r) = runs.iter().find(|(_, r)| r.thread_id == thread_id)?;
        Some(
            json!({ "key": key, "threadId": r.thread_id, "text": r.text, "timeline": r.timeline, "seq": r.seq }),
        )
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn emit_reaches_every_listener_and_says_when_nobody_listens() {
        let bus = EventBus::new();
        assert!(!bus.emit("changed", json!([])), "no listener yet");
        let (mut a, mut b) = (bus.subscribe(), bus.subscribe());
        assert!(bus.emit("errand", json!({ "id": "e1" })));
        for rx in [&mut a, &mut b] {
            let ev = rx.try_recv().unwrap();
            assert_eq!(
                (ev.name.as_str(), ev.payload["id"].as_str()),
                ("errand", Some("e1"))
            );
        }
    }

    #[test]
    fn deltas_get_the_thread_and_a_counter_and_build_the_snapshot() {
        let chats = Arc::new(Chats::default());
        let _run = chats.begin("k1", "t1");
        let mut d = json!({ "key": "k1", "delta": "我先", "reset": false, "thinking": "想" });
        chats.apply(&mut d);
        assert_eq!(
            (d["threadId"].as_str(), d["seq"].as_u64()),
            (Some("t1"), Some(1))
        );
        chats.apply(&mut json!({ "key": "k1", "delta": "", "reset": false, "thinking": "想想" }));
        chats.apply(&mut json!({ "key": "k1", "delta": "", "reset": false, "step": "查看 @树语" }));
        // A reset: the text so far was a step.
        chats.apply(&mut json!({ "key": "k1", "delta": "", "reset": true }));
        let mut last = json!({ "key": "k1", "delta": "好了", "reset": false });
        chats.apply(&mut last);
        assert_eq!(last["seq"], 5);
        let snap = chats.snapshot("t1").unwrap();
        assert_eq!(snap["text"], "好了");
        assert_eq!(snap["seq"], 5);
        assert_eq!(snap["key"], "k1");
        // Thinking in a row joins into one item; the step is its own.
        assert_eq!(
            snap["timeline"],
            json!([{ "t": "think", "text": "想想想" }, { "t": "step", "label": "查看 @树语" }])
        );
    }

    #[test]
    fn the_end_of_a_turn_is_announced_even_when_it_fails() {
        let bus = EventBus::new();
        let mut rx = bus.subscribe();
        let chats = Arc::new(Chats::default());
        {
            let _run = chats.begin_notify("k1", "t1", &bus);
            assert!(rx.try_recv().is_err(), "nothing is said while it runs");
            // (an early `?` return in the command drops the guard just the same)
        }
        let done = rx.try_recv().unwrap();
        assert_eq!(
            (
                done.name.as_str(),
                done.payload["threadId"].as_str(),
                done.payload["key"].as_str()
            ),
            ("chat-done", Some("t1"), Some("k1"))
        );
        assert_eq!(rx.try_recv().unwrap().name, "changed");
        assert!(chats.snapshot("t1").is_none());
        // The plain `begin` stays quiet (tests, and callers with no one to tell).
        drop(chats.begin("k2", "t2"));
        assert!(rx.try_recv().is_err());
    }

    #[test]
    fn a_finished_turn_is_gone_and_other_keys_are_left_alone() {
        let chats = Arc::new(Chats::default());
        {
            let _run = chats.begin("k1", "t1");
            assert!(chats.snapshot("t1").is_some());
            assert!(chats.snapshot("t2").is_none());
            let mut other = json!({ "key": "someone-else", "delta": "x", "reset": false });
            chats.apply(&mut other);
            assert!(
                other.get("seq").is_none(),
                "not a registered turn: untouched"
            );
        }
        assert!(chats.snapshot("t1").is_none());
    }
}
