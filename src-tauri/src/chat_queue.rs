//! A waiting request owns its input (including temporary mobile files). Only
//! its position and controls live here. Dropping the request releases its slot.
use crate::{commands::AppState, engine::Engine, wake_run::TurnGuard};
use serde_json::json;
use std::{
    collections::HashMap,
    sync::{Arc, Mutex},
    time::Duration,
};
use tokio::sync::watch;

#[derive(Clone, Copy, PartialEq, serde::Deserialize)]
#[serde(rename_all = "camelCase")]
pub enum Action {
    Wait,
    Insert,
    Remove,
}

struct Slot {
    key: String,
    action: watch::Sender<Action>,
}

#[derive(Default)]
pub struct Queue(Mutex<HashMap<String, Vec<Slot>>>);

pub struct Ticket<'a> {
    queue: &'a Queue,
    tid: &'a str,
    key: String,
    action: watch::Receiver<Action>,
}

pub enum Delivery {
    Turn {
        guard: TurnGuard,
        queued: bool,
        inserting: bool,
    },
    Insert(tokio::sync::mpsc::Sender<alma_client::Steering>),
    Removed,
}

impl Queue {
    pub fn join<'a>(&'a self, tid: &'a str, key: Option<&str>) -> Result<Ticket<'a>, String> {
        let key = key
            .map(str::to_owned)
            .unwrap_or_else(|| loop_core::runlog::new_id("chat"));
        let (tx, action) = watch::channel(Action::Wait);
        let mut queues = self.0.lock().unwrap();
        let slots = queues.entry(tid.to_owned()).or_default();
        if slots.iter().any(|slot| slot.key == key) {
            return Err("这条消息已在队列中".into());
        }
        slots.push(Slot {
            key: key.clone(),
            action: tx,
        });
        Ok(Ticket {
            queue: self,
            tid,
            key,
            action,
        })
    }

    pub fn contains(&self, tid: &str) -> bool {
        self.0.lock().unwrap().contains_key(tid)
    }

    pub fn change(&self, tid: &str, key: &str, action: Action) -> Result<(), String> {
        let queues = self.0.lock().unwrap();
        let slot = queues
            .get(tid)
            .and_then(|slots| slots.iter().find(|s| s.key == key))
            .ok_or("消息已离开队列，请查看话题记录")?;
        if action == Action::Wait || *slot.action.borrow() != Action::Wait {
            return Err("消息正在处理".into());
        }
        slot.action.send_replace(action);
        Ok(())
    }
}

impl Ticket<'_> {
    fn first(&self) -> bool {
        self.queue
            .0
            .lock()
            .unwrap()
            .get(self.tid)
            .and_then(|q| q.first())
            .is_some_and(|s| s.key == self.key)
    }

    pub async fn wait(mut self, engine: &Arc<Engine>) -> anyhow::Result<Delivery> {
        let tid = self.tid;
        let mut announced = false;
        loop {
            let action = *self.action.borrow_and_update();
            if action == Action::Remove {
                return Ok(Delivery::Removed);
            }
            let inserting = action == Action::Insert;
            if inserting && let Some(sender) = engine.agent.alma.steering(tid) {
                return Ok(Delivery::Insert(sender));
            }
            if (inserting || self.first())
                && !engine.turns.busy(tid)
                && (inserting || !tasks_active(engine, tid)?)
                && !engine
                    .agent
                    .alma
                    .busy(&engine.store, tid, inserting)
                    .await?
                && let Some(guard) = TurnGuard::try_begin(engine, tid)
            {
                // An action can race the async status check. Close the slot
                // before committing to a new turn so a late removal cannot win.
                self.close();
                let action = *self.action.borrow();
                if action == Action::Remove {
                    return Ok(Delivery::Removed);
                }
                return Ok(Delivery::Turn {
                    guard,
                    queued: announced,
                    inserting: action == Action::Insert,
                });
            }
            if !announced {
                engine
                    .bus
                    .emit("chat-queued", json!({"key": self.key, "threadId": tid}));
                announced = true;
            }
            tokio::select! {
                _ = self.action.changed() => {},
                _ = tokio::time::sleep(Duration::from_millis(if inserting { 50 } else { 300 })) => {},
            }
        }
    }

    fn close(&mut self) {
        let mut queues = self.queue.0.lock().unwrap();
        if let Some(slots) = queues.get_mut(self.tid) {
            slots.retain(|slot| slot.key != self.key);
            if slots.is_empty() {
                queues.remove(self.tid);
            }
        }
    }
}

impl Drop for Ticket<'_> {
    fn drop(&mut self) {
        self.close();
    }
}

pub fn tasks_active(engine: &Engine, tid: &str) -> anyhow::Result<bool> {
    // This runs while the head waits. Avoid loading task histories or media.
    Ok(engine.store.conn().query_row(
        "SELECT EXISTS(SELECT 1 FROM run WHERE thread_id=?1 AND status IN ('queued','yielded','waiting','running'))
             OR EXISTS(SELECT 1 FROM errand WHERE thread_id=?1 AND (
                 status IN ('running','need_you','paused')
                 OR (status='asking' AND mode!='sma' AND question IS NOT NULL)
             ))
             OR EXISTS(SELECT 1 FROM computer_task WHERE thread_id=?1 AND status IN ('queued','running','waiting'))
             OR EXISTS(SELECT 1 FROM web_work WHERE thread=?1 AND state IN ('queued','running'))",
        [tid], |row| row.get(0),
    )?)
}

#[tauri::command]
pub fn loop_chat_queue_action(
    state: tauri::State<'_, AppState>,
    thread_id: String,
    key: String,
    action: Action,
) -> Result<(), String> {
    state.engine.chats.queue.change(&thread_id, &key, action)
}
