-- External content keeps the transcript authoritative. LIKE also supports
-- one- and two-character queries, falling back to a scan for those terms.
CREATE VIRTUAL TABLE message_search USING fts5(
    text, content='message', content_rowid='rowid', tokenize='trigram'
);
INSERT INTO message_search(message_search) VALUES('rebuild');
CREATE TRIGGER message_search_insert AFTER INSERT ON message BEGIN
    INSERT INTO message_search(rowid,text) VALUES(new.rowid,new.text);
END;
CREATE TRIGGER message_search_delete AFTER DELETE ON message BEGIN
    INSERT INTO message_search(message_search,rowid,text) VALUES('delete',old.rowid,old.text);
END;
CREATE TRIGGER message_search_update AFTER UPDATE OF text ON message BEGIN
    INSERT INTO message_search(message_search,rowid,text) VALUES('delete',old.rowid,old.text);
    INSERT INTO message_search(rowid,text) VALUES(new.rowid,new.text);
END;
