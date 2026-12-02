//! The relay (doc/MOBILE.md §3): a host and its phones both connect out to it; it routes their
//! frames and says who is online. It holds no Loop data of its own.
mod accounts;
mod router;
pub mod server;

pub use router::{Alert, AlertPolicy, Router};
