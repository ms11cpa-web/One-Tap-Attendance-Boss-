ALTER TABLE leave_requests ADD COLUMN calculation_snapshot TEXT;
CREATE TABLE IF NOT EXISTS leave_calculation_snapshot_marker(id INTEGER PRIMARY KEY CHECK(id=1));
INSERT OR IGNORE INTO leave_calculation_snapshot_marker(id) VALUES(1);
