//! Line-delimited messages on the private host ↔ worker pipes.
use serde::{Deserialize, Serialize};
use serde_json::Value;

#[derive(Serialize, Deserialize)]
#[serde(deny_unknown_fields)]
pub struct Request<T> {
    pub id: u64,
    pub command: T,
}

#[derive(Serialize, Deserialize)]
pub struct Response {
    pub id: u64,
    pub result: Result<Value, String>,
}
