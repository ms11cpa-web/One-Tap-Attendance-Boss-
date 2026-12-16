CREATE TABLE IF NOT EXISTS overtime_requests (
  id TEXT PRIMARY KEY,
  user_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  attendance_record_id TEXT NOT NULL UNIQUE REFERENCES attendance_records(id) ON DELETE CASCADE,
  attendance_date TEXT NOT NULL,
  requested_minutes INTEGER NOT NULL CHECK(requested_minutes>0),
  approved_minutes INTEGER NOT NULL DEFAULT 0 CHECK(approved_minutes>=0 AND approved_minutes<=requested_minutes),
  reason TEXT NOT NULL DEFAULT '',
  status TEXT NOT NULL DEFAULT 'pending' CHECK(status IN ('pending','approved','rejected','cancelled')),
  reviewed_by TEXT,
  action_reason TEXT,
  submitted_at INTEGER NOT NULL,
  reviewed_at INTEGER,
  created_at INTEGER NOT NULL,
  updated_at INTEGER NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_overtime_user_date ON overtime_requests(user_id,attendance_date DESC);
CREATE INDEX IF NOT EXISTS idx_overtime_status_date ON overtime_requests(status,attendance_date DESC);
-- Historical calculated overtime is not automatically payroll-approved. It enters review as pending.
INSERT OR IGNORE INTO overtime_requests(id,user_id,attendance_record_id,attendance_date,requested_minutes,approved_minutes,reason,status,submitted_at,created_at,updated_at)
SELECT 'ot_legacy_'||id,user_id,id,attendance_date,extra_minutes,0,'Historical calculated overtime requires HR review.','pending',created_at,created_at,updated_at
FROM attendance_records WHERE COALESCE(extra_minutes,0)>0;
CREATE TABLE IF NOT EXISTS overtime_approval_migration_marker(id INTEGER PRIMARY KEY CHECK(id=1));
INSERT OR IGNORE INTO overtime_approval_migration_marker(id) VALUES(1);
