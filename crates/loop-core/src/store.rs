//! Domain entry point. The asset store owns the underlying SQLite handle.
pub use loop_storage::SCHEMA_VERSION;
use std::path::Path;

pub struct Store(loop_assets::Assets);

impl Store {
    pub fn open(path: &Path) -> anyhow::Result<Self> {
        Ok(Self(loop_assets::Assets::new(loop_storage::Store::open(
            path,
        )?)))
    }

    pub fn memory() -> anyhow::Result<Self> {
        Ok(Self(loop_assets::Assets::new(
            loop_storage::Store::memory()?
        )))
    }
}

impl std::ops::Deref for Store {
    type Target = loop_assets::Assets;
    fn deref(&self) -> &Self::Target {
        &self.0
    }
}
