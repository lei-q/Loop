-- What each phone looked like when Loop last checked: battery, storage, network, system and the
-- apps on it (devinfo::probe_script, every ~15 min while the phone is reachable). One row per
-- phone per clock hour, 7 days kept: the latest row is "now", the time of the latest row is
-- when the phone was last seen, and the rest answers "how was it earlier".
CREATE TABLE phone_state (
  phone_id      TEXT NOT NULL REFERENCES phone(id) ON DELETE CASCADE,
  at            INTEGER NOT NULL,
  battery       INTEGER,
  charging      INTEGER NOT NULL DEFAULT 0,
  storage_total INTEGER,
  storage_free  INTEGER,
  info          TEXT NOT NULL DEFAULT '{}',          -- devinfo::DeviceInfo (JSON)
  apps          TEXT,                                -- [{package, name, version}] (JSON), NULL = not read
  apps_at       INTEGER,                             -- when `apps` was read (it is carried forward)
  PRIMARY KEY (phone_id, at)
);
