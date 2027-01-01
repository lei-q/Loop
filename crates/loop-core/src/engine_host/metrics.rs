//! Per-run measurements from the same host event stream used by task cards.
use serde::Serialize;
use serde_json::{Value, json};
use std::collections::{HashMap, HashSet};

#[derive(Debug, Default, Serialize)]
#[serde(rename_all = "camelCase")]
pub(super) struct Metrics {
    screenshots: u64,
    decisions: u64,
    reviews: u64,
    model_calls: u64,
    retries: u64,
    input_tokens: u64,
    output_tokens: u64,
    missing_cost: bool,
    #[serde(skip)]
    cost_usd: f64,
    human: bool,
    uncertain: bool,
    guard_blocks: u64,
    duplicate_receipts: u64,
    executed_steps: u64,
    environment_failure: bool,
    wrong_navigation: u64,
    knowledge_recoveries: u64,
    duplicate_actions: u64,
    repeated_requests: u64,
    #[serde(skip)]
    issued: HashSet<String>,
    #[serde(skip)]
    last_dispatch: Option<Value>,
    #[serde(skip)]
    last_action_id: Option<String>,
    navigation_failures: u64,
    recovered: u64,
    replay_attempts: u64,
    #[serde(skip)]
    replay_steps: HashSet<String>,
    #[serde(skip)]
    sequences: HashMap<String, (u64, u64)>,
    #[serde(skip)]
    incomplete_replay: bool,
    #[serde(skip)]
    passed_steps: HashSet<String>,
    replay_deviations: u64,
    model_takeover: bool,
    first_page: Option<Value>,
    references: Vec<Value>,
    #[serde(skip)]
    seen: HashSet<String>,
    #[serde(skip)]
    receipts: HashSet<String>,
}

impl Metrics {
    /// 同一编号的重传走宿主缓存。不同编号连续成功派发相同动作、且前一次明确未改变页面时计为重复。
    /// 只在内存核对动作内容，报告中仅保留次数。滑动与等待本身允许连续使用。
    pub(super) fn dispatch(&mut self, params: &Value, result: &Value) {
        let Some(id) = params["actionId"].as_str() else {
            return;
        };
        if !self.issued.insert(id.to_owned()) {
            self.repeated_requests += 1;
            return;
        }
        let action = &params["action"];
        if result["ok"] != true
            || !matches!(
                action["kind"].as_str(),
                Some("tap" | "longPress" | "text" | "key" | "navigate" | "launch")
            )
        {
            self.last_dispatch = None;
            return;
        }
        if self.last_dispatch.as_ref() == Some(action) && self.last_action_id.is_none() {
            self.duplicate_actions += 1;
        }
        self.last_dispatch = Some(action.clone());
        self.last_action_id = Some(id.to_owned());
    }

    pub(super) fn report(&self) -> Value {
        let mut result = json!(self);
        result["allReplayStepsPassed"] = json!(
            self.replay_attempts > 0
                && self.replay_attempts == self.replay_steps.len() as u64
                && self.passed_steps == self.replay_steps
                && !self.incomplete_replay
                && self
                    .sequences
                    .values()
                    .all(|(total, observed)| total == observed)
        );
        result
    }

    pub(super) fn add(&mut self, event: &Value, roles: &Value) {
        if let Some(id) = event["event_id"].as_str()
            && !self.seen.insert(id.to_owned())
        {
            return;
        }
        let p = &event["payload"];
        match event["type"].as_str().unwrap_or_default() {
            "ObservationTaken" => {
                self.screenshots += u64::from(!p["frame"].is_null());
                self.first_page.get_or_insert_with(|| {
                    json!({
                        "package": p["package"], "activity": p["activity"],
                        "fingerprint": p["fingerprint"], "screen": p["screen"]
                    })
                });
            }
            "ModelCalled" => {
                self.model_calls += 1;
                self.retries = self
                    .retries
                    .saturating_add(p["attempts"].as_u64().unwrap_or(1).saturating_sub(1));
                self.missing_cost |= p["incomplete_usage"] == true;
                if let Some(cost) = p["cost"].as_f64().filter(|v| v.is_finite() && *v >= 0.) {
                    self.cost_usd += cost;
                } else {
                    self.missing_cost = true;
                }
                let role = p["role"].as_str().unwrap_or_default();
                let config = roles.get(role).unwrap_or(&roles["default"]);
                let price = &config["price"];
                self.missing_cost |= !p["cost"].is_number()
                    || (p["cost"].as_f64() == Some(0.)
                        && (!price["input"].is_number()
                            || !price["output"].is_number()
                            || p["tokens"]["input"].as_u64().unwrap_or(0) == 0));
                if matches!(role, "execution_decision" | "advisor" | "fallback") {
                    self.decisions += 1;
                    self.model_takeover |= self.replay_deviations > 0;
                }
                self.reviews += u64::from(role == "judging");
                self.input_tokens += p["tokens"]["input"].as_u64().unwrap_or_default();
                self.output_tokens += p["tokens"]["output"].as_u64().unwrap_or_default();
            }
            "ActionRequested" if p["replay"].is_object() => {
                self.replay_attempts += 1;
                if let Some(id) = event["event_id"].as_str() {
                    self.replay_steps.insert(id.to_owned());
                }
                let r = &p["replay"];
                let item = json!({"kind":r["kind"],"id":r["id"],"version":r["version"],"bundleId":r["bundle_id"]});
                let total = r["total"].as_u64().unwrap_or_default();
                let step = r["step"].as_u64().unwrap_or_default();
                let sequence = self.sequences.entry(item.to_string()).or_insert((total, 0));
                sequence.1 += 1;
                self.incomplete_replay |= total != sequence.0 || step != sequence.1 || step > total;
                if !self.references.contains(&item) {
                    self.references.push(item);
                }
            }
            "ActionExecuted" => {
                self.uncertain |= p["outcome_unknown"] == true;
                if let Some(id) = event["causation_id"].as_str() {
                    if !self.receipts.insert(id.to_owned()) {
                        self.duplicate_receipts += 1;
                        return;
                    }
                    if p["ok"] == true && self.replay_steps.contains(id) {
                        self.passed_steps.insert(id.to_owned());
                    }
                    if self.last_action_id.as_deref() == Some(id) {
                        self.last_action_id = None;
                        if p["screen_changed"] != false || p["ok"] != true {
                            self.last_dispatch = None;
                        }
                    }
                }
                self.executed_steps += 1;
                self.wrong_navigation += u64::from(p["error_code"] == "route_mismatch");
                self.environment_failure |= p["gate_id"].is_string()
                    || matches!(
                        p["error_code"].as_str(),
                        Some(
                            "device_offline"
                                | "device_unauthorized"
                                | "tree_timeout"
                                | "tree_unavailable"
                                | "app_not_installed"
                                | "app_crashed"
                                | "input_unavailable"
                        )
                    );
            }
            "Escalated" if p["replay"].is_object() => {
                self.replay_deviations += 1;
                self.wrong_navigation += u64::from(p["landing_mismatch"] == true);
            }
            "NavigationFallback" if p["ok"] == true => {
                self.recovered += 1;
                self.knowledge_recoveries += u64::from(matches!(p["level"].as_u64(), Some(2..=4)));
            }
            "NavigationFallback" => self.navigation_failures += 1,
            "GuardDecided" if p["verdict"] == "block" => self.guard_blocks += 1,
            "HumanActionObserved" | "AssistanceRequested" | "TakeoverStarted" => {
                self.human = true;
                self.last_dispatch = None;
            }
            _ => {}
        }
    }
}

/// Holds only metering events already received, including when the caller cancels the task.
#[derive(Debug, Default, Clone)]
pub struct RevalidationCost(std::sync::Arc<std::sync::Mutex<Metrics>>);

impl RevalidationCost {
    pub(super) fn add(&self, event: &Value, roles: &Value) {
        if event["type"] == "ModelCalled" {
            self.0.lock().unwrap().add(event, roles);
        }
    }
    pub fn observed(&self) -> (f64, bool) {
        let totals = self.0.lock().unwrap();
        (totals.cost_usd, totals.missing_cost)
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    #[test]
    fn partial_revalidation_cost_survives_cancel_without_double_counting() {
        let meter = RevalidationCost::default();
        let run = meter.clone();
        let event = json!({"event_id":"a","type":"ModelCalled","payload":{"cost":0.07}});
        run.add(&event, &json!({}));
        run.add(&event, &json!({}));
        run.add(
            &json!({"event_id":"b","type":"ModelCalled","payload":{"cost":0}}),
            &json!({}),
        );
        drop(run);
        assert_eq!(meter.observed(), (0.07, true));
    }
    #[test]
    fn separates_replayed_requests_receipts_and_actual_repeated_actions() {
        let mut metrics = Metrics::default();
        let tap =
            |id: &str| json!({"actionId":id,"action":{"kind":"tap","target":{"text":"private"}}});
        let receipt = |id: &str, changed: bool| json!({"type":"ActionExecuted","causation_id":id,"payload":{"ok":true,"screen_changed":changed}});
        let ok = json!({"ok":true});
        metrics.dispatch(&tap("a"), &ok);
        metrics.dispatch(&tap("a"), &ok);
        metrics.add(&receipt("a", false), &Value::Null);
        metrics.add(&receipt("a", false), &Value::Null);
        metrics.dispatch(&tap("b"), &ok);
        metrics.add(&receipt("b", true), &Value::Null);
        metrics.dispatch(&tap("c"), &ok);
        metrics.add(&receipt("c", false), &Value::Null);
        metrics.dispatch(&tap("d"), &json!({"ok":false}));
        metrics.add(
            &json!({"type":"ActionExecuted","payload":{"error_code":"route_mismatch"}}),
            &Value::Null,
        );
        metrics.add(
            &json!({"type":"Escalated","payload":{"replay":{},"landing_mismatch":true}}),
            &Value::Null,
        );
        for level in [1, 3] {
            metrics.add(
                &json!({"type":"NavigationFallback","payload":{"level":level,"ok":true}}),
                &Value::Null,
            );
        }
        assert_eq!(metrics.executed_steps, 4);
        assert_eq!(metrics.duplicate_receipts, 1);
        assert_eq!(metrics.repeated_requests, 1);
        assert_eq!(metrics.duplicate_actions, 1);
        assert_eq!(metrics.wrong_navigation, 2);
        assert_eq!(metrics.knowledge_recoveries, 1);
        assert_eq!(metrics.recovered, 2);
        assert!(!serde_json::to_string(&metrics).unwrap().contains("private"));
    }

    #[test]
    fn independent_completion_requires_the_whole_sequence() {
        let mut metrics = Metrics::default();
        for i in 1..=2 {
            let id = format!("event-{i}");
            let replay = json!({"kind":"skill","id":"demo","version":"v1","total":2,"step":i});
            metrics.add(
                &json!({"event_id":id,"type":"ActionRequested","payload":{"replay":replay}}),
                &Value::Null,
            );
            metrics.add(
                &json!({"type":"ActionExecuted","causation_id":id,"payload":{"ok":true}}),
                &Value::Null,
            );
            assert_eq!(metrics.report()["allReplayStepsPassed"], i == 2);
        }
    }

    #[test]
    fn retries_are_separate_from_decisions_and_missing_usage_is_reported() {
        let mut metrics = Metrics::default();
        metrics.add(&json!({"type":"ModelCalled","payload":{"role":"advisor","cost":0.01,"attempts":3,"incomplete_usage":true}}), &Value::Null);
        assert_eq!(metrics.report()["decisions"], 1);
        assert_eq!(metrics.report()["retries"], 2);
        assert_eq!(metrics.report()["missingCost"], true);
    }

    #[test]
    fn counts_distinct_events_not_repeated_delivery() {
        let mut metrics = Metrics::default();
        let replay = json!({"id":"test","kind":"skill","version":"1","bundle_id":"b"});
        for (kind, payload) in [
            ("ActionRequested", json!({"replay":replay})),
            ("Escalated", json!({"replay":replay})),
            (
                "ModelCalled",
                json!({"role":"execution_decision","cost":0,"tokens":{"input":10,"output":2},"output":"private"}),
            ),
            ("TakeoverStarted", json!({})),
        ] {
            let event = json!({"type":kind,"event_id":kind,"payload":payload});
            metrics.add(&event, &Value::Null);
            metrics.add(&event, &Value::Null);
        }
        assert!(metrics.human && metrics.model_takeover && metrics.missing_cost);
        assert_eq!(metrics.decisions, 1);
        assert_eq!(metrics.references.len(), 1);
        assert!(!serde_json::to_string(&metrics).unwrap().contains("private"));
    }
}
