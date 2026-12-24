pub mod business;
pub mod catalog;
#[derive(serde::Serialize, serde::Deserialize)]
pub struct Execution {
    pub summary: String,
    pub snapshot: Option<loop_core::stats::Snapshot>,
}
