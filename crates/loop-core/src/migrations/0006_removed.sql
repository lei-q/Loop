-- Removing a phone or an account without its data: the row stays (history, numbers, memory
-- and content still point at it) but is hidden and does nothing. Adding the same phone, or the
-- same account name on that phone, brings it back with its history. See manage.rs.
ALTER TABLE phone ADD COLUMN removed_at INTEGER;
ALTER TABLE account ADD COLUMN removed_at INTEGER;
