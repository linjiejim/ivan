-- D1 stores the SQLite application image in immutable 32 KiB blocks. A row in
-- live selects one matched application/market manifest. Never publish a partial copy.
CREATE TABLE IF NOT EXISTS app_blocks (
  hash TEXT PRIMARY KEY,
  data BLOB NOT NULL CHECK(length(data) BETWEEN 1 AND 32768)
);
CREATE TABLE IF NOT EXISTS live (
  id INTEGER PRIMARY KEY CHECK(id = 1),
  revision TEXT NOT NULL,
  wake_at INTEGER,
  activated_at INTEGER NOT NULL DEFAULT (unixepoch() * 1000),
  updated_at INTEGER NOT NULL
);
CREATE TABLE IF NOT EXISTS releases (
  revision TEXT PRIMARY KEY,
  created_at INTEGER NOT NULL
);
CREATE TRIGGER IF NOT EXISTS live_insert AFTER INSERT ON live BEGIN
  INSERT OR IGNORE INTO releases VALUES (new.revision, new.updated_at);
END;
CREATE TRIGGER IF NOT EXISTS live_update AFTER UPDATE ON live BEGIN
  INSERT OR IGNORE INTO releases VALUES (new.revision, new.updated_at);
END;
CREATE TABLE IF NOT EXISTS schedules (
  slot INTEGER PRIMARY KEY,
  task TEXT NOT NULL,
  attempts INTEGER NOT NULL DEFAULT 0,
  delivered INTEGER
);
CREATE INDEX IF NOT EXISTS pending ON schedules(delivered, attempts, slot);
