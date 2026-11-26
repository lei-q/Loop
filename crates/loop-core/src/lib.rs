//! Loop core: domain data, the local SQLite store, and the skill execution base
//! (see doc/TECH_DESIGN.md §3).
pub mod agent;
pub mod assistant;
pub mod billing;
pub mod chat;
pub mod devinfo;
pub mod dream;
pub mod devices;
pub mod errand;
pub mod explore;
pub mod feedback;
pub mod gateway;
pub mod health;
pub mod manage;
pub mod memory;
pub mod orchestrator;
pub mod phone;
pub mod policy;
pub mod popups;
pub mod publish;
pub mod runlog;
pub mod runtime;
pub mod schedule;
pub mod settings;
pub mod selector;
pub mod skill;
pub mod spaces;
pub mod stats;
pub mod summary;
pub mod tasks;
pub mod teach;
pub mod transfer;
pub mod view;
pub mod store;

pub use store::Store;
