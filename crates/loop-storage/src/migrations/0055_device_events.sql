-- One logical phone survives transport changes. Only enrolled physical devices
-- have a fingerprint. Provider-managed endpoints always stay with the provider.
CREATE TABLE phone_link (
  phone_id TEXT PRIMARY KEY REFERENCES phone(id) ON DELETE CASCADE,
  fingerprint TEXT,
  mode TEXT NOT NULL DEFAULT 'auto' CHECK(mode IN ('auto','paused')),
  state TEXT NOT NULL DEFAULT 'checking',
  checked_at INTEGER NOT NULL DEFAULT 0,
  last_seen INTEGER,
  failures INTEGER NOT NULL DEFAULT 0,
  reason TEXT NOT NULL DEFAULT ''
);
CREATE INDEX phone_link_identity ON phone_link(fingerprint) WHERE fingerprint IS NOT NULL;

-- No notification names, bodies, paths or credentials. Monotonic seq supports
-- resuming readers even when a record has been removed or aged out.
CREATE TABLE device_event (
  seq INTEGER PRIMARY KEY AUTOINCREMENT,
  kind TEXT NOT NULL,
  phone_id TEXT,
  account_id TEXT,
  app TEXT,
  object_id TEXT NOT NULL,
  at INTEGER NOT NULL DEFAULT (unixepoch('subsec')*1000),
  seen INTEGER NOT NULL DEFAULT 0,
  UNIQUE(kind,object_id)
);
CREATE INDEX device_event_phone ON device_event(phone_id,seq);
CREATE INDEX device_event_account ON device_event(account_id,seq);
CREATE TRIGGER device_event_bound AFTER INSERT ON device_event WHEN new.seq % 128=0 BEGIN
  DELETE FROM device_event WHERE seq <= new.seq-4096;
END;
CREATE TRIGGER device_run_result AFTER UPDATE OF status ON run
WHEN new.status IN ('done','failed') AND old.status<>new.status BEGIN
  INSERT INTO device_event(kind,phone_id,account_id,app,object_id)
  VALUES('task.'||new.status,new.phone_id,new.account_id,
    (SELECT app FROM skill WHERE id=new.skill_id),new.id) ON CONFLICT DO NOTHING;
END;
CREATE TRIGGER device_ask AFTER INSERT ON ask
WHEN new.status='open' AND new.kind IN ('login','verify','face','pay') BEGIN
  INSERT INTO device_event(kind,phone_id,account_id,object_id)
  VALUES('human.'||new.kind,coalesce(new.phone_id,(SELECT phone_id FROM account WHERE id=new.account_id)),new.account_id,new.id)
  ON CONFLICT DO NOTHING;
END;
CREATE TRIGGER device_file AFTER UPDATE OF status ON transfer
WHEN new.status='done' AND old.status<>'done' BEGIN
  INSERT INTO device_event(kind,phone_id,object_id) VALUES(
    CASE WHEN new.direction='down' THEN 'material.received' ELSE 'transfer.sent' END,
    new.phone_id,'adb:'||new.id) ON CONFLICT DO NOTHING;
END;
CREATE TABLE notice_source(
  phone_id TEXT NOT NULL REFERENCES phone(id) ON DELETE CASCADE,
  app TEXT NOT NULL,
  business INTEGER NOT NULL DEFAULT 0,
  checked_at INTEGER,
  available INTEGER,
  PRIMARY KEY(phone_id,app)
);
CREATE TABLE notice_seen(
  phone_id TEXT NOT NULL,
  app TEXT NOT NULL,
  signature TEXT NOT NULL,
  at INTEGER NOT NULL,
  PRIMARY KEY(phone_id,app,signature),
  FOREIGN KEY(phone_id,app) REFERENCES notice_source(phone_id,app) ON DELETE CASCADE
);
CREATE TRIGGER device_remove AFTER UPDATE OF removed_at ON phone WHEN new.removed_at IS NOT NULL BEGIN
  DELETE FROM notice_source WHERE phone_id=new.id;
  DELETE FROM phone_link WHERE phone_id=new.id;
  DELETE FROM device_event WHERE phone_id=new.id;
END;
