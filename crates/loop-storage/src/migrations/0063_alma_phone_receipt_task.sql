ALTER TABLE alma_phone_receipt ADD COLUMN phone_task_id TEXT REFERENCES errand(id) ON DELETE SET NULL;
CREATE INDEX alma_phone_receipt_task ON alma_phone_receipt(phone_task_id, created_at);
