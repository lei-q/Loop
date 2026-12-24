ALTER TABLE run ADD COLUMN mcp_call TEXT;
ALTER TABLE job ADD COLUMN mcp_call TEXT;
-- Edits made by older clients must never leave an approved call with stale parameters.
CREATE TRIGGER invalidate_mcp_call AFTER UPDATE OF params, skill_id ON job
WHEN NEW.params IS NOT OLD.params OR NEW.skill_id IS NOT OLD.skill_id
BEGIN
    UPDATE job SET mcp_call=CASE WHEN OLD.mcp_call='null' THEN 'null' END WHERE id=NEW.id;
END;
