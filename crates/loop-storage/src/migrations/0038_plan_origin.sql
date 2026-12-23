-- Keep the scheduling conversation separate from run.thread_id, which triggers a chat wake.
ALTER TABLE job ADD COLUMN origin_thread TEXT REFERENCES thread(id) ON DELETE SET NULL;
ALTER TABLE run ADD COLUMN origin_thread TEXT REFERENCES thread(id) ON DELETE SET NULL;
CREATE TRIGGER run_origin AFTER INSERT ON run WHEN NEW.job_id IS NOT NULL AND NEW.origin_thread IS NULL
BEGIN
    UPDATE run SET origin_thread=(SELECT origin_thread FROM job WHERE id=NEW.job_id) WHERE id=NEW.id;
END;
