//! Loop core: domain data and the local SQLite store. From W1 this crate also hosts the
//! skill runtime, gateway, run log, orchestrator, policy and ledger (see doc/TECH_DESIGN.md).
pub mod devices;
pub mod store;

pub use store::Store;
