//! Per-run measurements from the same host event stream used by task cards.
use serde::Serialize;
use serde_json::{Value, json};
use std::collections::HashSet;

#[derive(Default, Serialize)]
#[serde(rename_all = "camelCase")]
pub(super) struct Metrics {
    screenshots: u64,
    decisions: u64,
    reviews: u64,
    model_calls: u64,
    input_tokens: u64,
    output_tokens: u64,
    missing_cost: bool,
    human: bool,
    uncertain: bool,
    guard_blocks: u64,
    duplicate_receipts: u64,
    navigation_failures: u64,
    recovered: u64,
    replay_attempts: u64,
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
                self.first_page.get_or_insert_with(|| json!({
                    "package": p["package"], "activity": p["activity"],
                    "fingerprint": p["fingerprint"], "screen": p["screen"]
                }));
            }
            "ModelCalled" => {
                self.model_calls += 1;
                let role = p["role"].as_str().unwrap_or_default();
                let config = roles.get(role).unwrap_or(&roles["default"]);
                let price = &config["price"];
                self.missing_cost |= !p["cost"].is_number()
                    || (p["cost"].as_f64() == Some(0.)
                        && (!price["input"].is_number()
                            || !price["output"].is_number()
                            || p["tokens"]["input"].as_u64().unwrap_or(0) == 0));
                if role == "execution_decision" {
                    self.decisions += 1;
                    self.model_takeover |= self.replay_deviations > 0;
                }
                self.reviews += u64::from(role == "judging");
                self.input_tokens += p["tokens"]["input"].as_u64().unwrap_or_default();
                self.output_tokens += p["tokens"]["output"].as_u64().unwrap_or_default();
            }
            "ActionRequested" if p["replay"].is_object() => {
                self.replay_attempts += 1;
                let r = &p["replay"];
                let item = json!({"kind":r["kind"],"id":r["id"],"version":r["version"],"bundleId":r["bundle_id"]});
                if !self.references.contains(&item) {
                    self.references.push(item);
                }
            }
            "ActionExecuted" => {
                self.uncertain |= p["outcome_unknown"] == true;
                if let Some(id) = event["causation_id"].as_str()
                    && !self.receipts.insert(id.to_owned())
                {
                    self.duplicate_receipts += 1;
                }
            }
            "Escalated" if p["replay"].is_object() => self.replay_deviations += 1,
            "NavigationFallback" if p["ok"] == true => self.recovered += 1,
            "NavigationFallback" => self.navigation_failures += 1,
            "GuardDecided" if p["verdict"] == "block" => self.guard_blocks += 1,
            "HumanActionObserved" | "AssistanceRequested" | "TakeoverStarted" => self.human = true,
            _ => {}
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;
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
