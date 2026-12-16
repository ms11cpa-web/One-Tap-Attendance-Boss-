-- Workforce integrity and employee leave accounting. Additive migration; preserves all existing records.
ALTER TABLE leave_categories ADD COLUMN requires_balance INTEGER NOT NULL DEFAULT 1;
UPDATE leave_categories SET requires_balance = CASE WHEN paid = 0 THEN 0 ELSE 1 END;

ALTER TABLE leave_requests ADD COLUMN days_by_year TEXT NOT NULL DEFAULT '{}';
ALTER TABLE leave_requests ADD COLUMN action_token TEXT;
ALTER TABLE leave_requests ADD COLUMN source TEXT NOT NULL DEFAULT 'employee_request';
ALTER TABLE leave_requests ADD COLUMN created_by TEXT;

ALTER TABLE office_settings ADD COLUMN exclude_weekly_holidays_from_leave INTEGER NOT NULL DEFAULT 1;
ALTER TABLE office_settings ADD COLUMN exclude_public_holidays_from_leave INTEGER NOT NULL DEFAULT 1;
ALTER TABLE office_settings ADD COLUMN carry_forward_enabled INTEGER NOT NULL DEFAULT 0;
ALTER TABLE office_settings ADD COLUMN carry_forward_limit REAL NOT NULL DEFAULT 0;
ALTER TABLE office_settings ADD COLUMN prorate_new_joiners INTEGER NOT NULL DEFAULT 1;

CREATE TABLE IF NOT EXISTS employee_work_schedules (
  user_id TEXT PRIMARY KEY REFERENCES users(id) ON DELETE CASCADE,
  weekly_holidays_json TEXT NOT NULL,
  work_start_time TEXT,
  work_end_time TEXT,
  grace_period_minutes INTEGER,
  scheduled_duration_minutes INTEGER,
  half_day_hours REAL,
  updated_by TEXT NOT NULL,
  updated_at INTEGER NOT NULL
);

CREATE TABLE IF NOT EXISTS leave_transactions (
  id TEXT PRIMARY KEY,
  user_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  category_id TEXT NOT NULL REFERENCES leave_categories(id),
  year INTEGER NOT NULL,
  transaction_type TEXT NOT NULL CHECK(transaction_type IN ('allocation','pending','leave_taken','adjustment','reversal','carry_forward')),
  days_delta REAL NOT NULL,
  reference_id TEXT NOT NULL,
  reason TEXT NOT NULL DEFAULT '',
  created_by TEXT NOT NULL,
  created_at INTEGER NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_leave_transactions_employee_year ON leave_transactions(user_id, year, created_at);
CREATE UNIQUE INDEX IF NOT EXISTS idx_leave_transactions_reference ON leave_transactions(user_id, category_id, year, transaction_type, reference_id);

-- Prevent duplicate overlapping active leave requests, including concurrent submissions.
CREATE TRIGGER IF NOT EXISTS trg_leave_no_overlap_insert
BEFORE INSERT ON leave_requests
WHEN NEW.status IN ('pending','approved')
BEGIN
  SELECT CASE WHEN EXISTS (
    SELECT 1 FROM leave_requests r
    WHERE r.user_id = NEW.user_id AND r.status IN ('pending','approved')
      AND r.start_date <= NEW.end_date AND r.end_date >= NEW.start_date
  ) THEN RAISE(ABORT, 'An active leave request already overlaps these dates.') END;
  SELECT CASE WHEN EXISTS (
    SELECT 1 FROM remote_requests r
    WHERE r.user_id = NEW.user_id AND r.status IN ('pending','approved')
      AND r.request_date BETWEEN NEW.start_date AND NEW.end_date
  ) THEN RAISE(ABORT, 'A remote-work request already exists within these leave dates.') END;
END;

CREATE TRIGGER IF NOT EXISTS trg_leave_no_overlap_update
BEFORE UPDATE OF user_id, start_date, end_date, status ON leave_requests
WHEN NEW.status IN ('pending','approved')
BEGIN
  SELECT CASE WHEN EXISTS (
    SELECT 1 FROM leave_requests r
    WHERE r.id <> NEW.id AND r.user_id = NEW.user_id AND r.status IN ('pending','approved')
      AND r.start_date <= NEW.end_date AND r.end_date >= NEW.start_date
  ) THEN RAISE(ABORT, 'An active leave request already overlaps these dates.') END;
  SELECT CASE WHEN EXISTS (
    SELECT 1 FROM remote_requests r
    WHERE r.user_id = NEW.user_id AND r.status IN ('pending','approved')
      AND r.request_date BETWEEN NEW.start_date AND NEW.end_date
  ) THEN RAISE(ABORT, 'A remote-work request already exists within these leave dates.') END;
END;

CREATE TRIGGER IF NOT EXISTS trg_remote_no_leave_insert
BEFORE INSERT ON remote_requests
WHEN NEW.status IN ('pending','approved')
BEGIN
  SELECT CASE WHEN EXISTS (
    SELECT 1 FROM leave_requests r
    WHERE r.user_id = NEW.user_id AND r.status IN ('pending','approved')
      AND NEW.request_date BETWEEN r.start_date AND r.end_date
  ) THEN RAISE(ABORT, 'A leave request already exists for this date.') END;
END;

CREATE TRIGGER IF NOT EXISTS trg_remote_no_leave_update
BEFORE UPDATE OF user_id, request_date, status ON remote_requests
WHEN NEW.status IN ('pending','approved')
BEGIN
  SELECT CASE WHEN EXISTS (
    SELECT 1 FROM leave_requests r
    WHERE r.user_id = NEW.user_id AND r.status IN ('pending','approved')
      AND NEW.request_date BETWEEN r.start_date AND r.end_date
  ) THEN RAISE(ABORT, 'A leave request already exists for this date.') END;
END;

-- Preserve legacy data in the new ledger without changing the existing balances.
INSERT OR IGNORE INTO leave_transactions
  (id,user_id,category_id,year,transaction_type,days_delta,reference_id,reason,created_by,created_at)
SELECT 'legacy_alloc_' || lb.id, lb.user_id, lb.category_id, lb.year, 'allocation', lb.allocated_days,
       'legacy:' || lb.id, 'Imported opening balance', 'system', CAST(strftime('%s','now') AS INTEGER)*1000
FROM leave_balances lb WHERE lb.allocated_days <> 0;
INSERT OR IGNORE INTO leave_transactions
  (id,user_id,category_id,year,transaction_type,days_delta,reference_id,reason,created_by,created_at)
SELECT 'legacy_used_' || lb.id, lb.user_id, lb.category_id, lb.year, 'leave_taken', -lb.used_days,
       'legacy-used:' || lb.id, 'Imported historical usage', 'system', CAST(strftime('%s','now') AS INTEGER)*1000
FROM leave_balances lb WHERE lb.used_days <> 0;

CREATE TRIGGER IF NOT EXISTS trg_leave_balance_not_overdrawn
BEFORE UPDATE OF allocated_days, used_days, pending_days ON leave_balances
WHEN NEW.allocated_days < 0 OR NEW.used_days < 0 OR NEW.pending_days < 0
  OR (SELECT requires_balance FROM leave_categories WHERE id=NEW.category_id)=1
     AND (NEW.used_days + NEW.pending_days) > NEW.allocated_days + 0.0001
BEGIN
  SELECT RAISE(ABORT, 'Leave balance cannot be negative or exceed the allocated entitlement.');
END;
ALTER TABLE attendance_corrections ADD COLUMN action_reason TEXT NOT NULL DEFAULT '';
ALTER TABLE attendance_corrections ADD COLUMN action_token TEXT;

CREATE TRIGGER IF NOT EXISTS trg_remote_no_duplicate_active_insert
BEFORE INSERT ON remote_requests
WHEN NEW.status IN ('pending','approved')
BEGIN
  SELECT CASE WHEN EXISTS(SELECT 1 FROM remote_requests r WHERE r.user_id=NEW.user_id AND r.request_date=NEW.request_date AND r.status IN ('pending','approved'))
    THEN RAISE(ABORT, 'An active remote-work request already exists for this date.') END;
END;
CREATE TRIGGER IF NOT EXISTS trg_remote_no_duplicate_active_update
BEFORE UPDATE OF user_id,request_date,status ON remote_requests
WHEN NEW.status IN ('pending','approved')
BEGIN
  SELECT CASE WHEN EXISTS(SELECT 1 FROM remote_requests r WHERE r.id<>NEW.id AND r.user_id=NEW.user_id AND r.request_date=NEW.request_date AND r.status IN ('pending','approved'))
    THEN RAISE(ABORT, 'An active remote-work request already exists for this date.') END;
END;
CREATE TRIGGER IF NOT EXISTS trg_correction_no_duplicate_pending_insert
BEFORE INSERT ON attendance_corrections
WHEN NEW.status='pending'
BEGIN
  SELECT CASE WHEN EXISTS(SELECT 1 FROM attendance_corrections c WHERE c.user_id=NEW.user_id AND c.attendance_date=NEW.attendance_date AND c.status='pending')
    THEN RAISE(ABORT, 'A pending attendance correction already exists for this date.') END;
END;
CREATE TRIGGER IF NOT EXISTS trg_correction_no_duplicate_pending_update
BEFORE UPDATE OF user_id,attendance_date,status ON attendance_corrections
WHEN NEW.status='pending'
BEGIN
  SELECT CASE WHEN EXISTS(SELECT 1 FROM attendance_corrections c WHERE c.id<>NEW.id AND c.user_id=NEW.user_id AND c.attendance_date=NEW.attendance_date AND c.status='pending')
    THEN RAISE(ABORT, 'A pending attendance correction already exists for this date.') END;
END;

-- Effective-dated employee schedules prevent later policy edits rewriting history.
CREATE TABLE IF NOT EXISTS employee_work_schedule_history (
  id TEXT PRIMARY KEY,
  user_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  effective_from TEXT NOT NULL,
  weekly_holidays_json TEXT NOT NULL,
  work_start_time TEXT NOT NULL,
  work_end_time TEXT NOT NULL,
  grace_period_minutes INTEGER NOT NULL,
  scheduled_duration_minutes INTEGER NOT NULL,
  half_day_hours REAL NOT NULL,
  updated_by TEXT NOT NULL,
  updated_at INTEGER NOT NULL,
  UNIQUE(user_id,effective_from)
);
CREATE INDEX IF NOT EXISTS idx_employee_schedule_history ON employee_work_schedule_history(user_id,effective_from);
INSERT OR IGNORE INTO employee_work_schedule_history(id,user_id,effective_from,weekly_holidays_json,work_start_time,work_end_time,grace_period_minutes,scheduled_duration_minutes,half_day_hours,updated_by,updated_at)
SELECT 'sch_base_'||user_id,user_id,'1970-01-01',weekly_holidays_json,work_start_time,work_end_time,grace_period_minutes,scheduled_duration_minutes,half_day_hours,updated_by,updated_at
FROM employee_work_schedules;

-- Invalidate sessions for accounts that were already inactive or outside employment at upgrade time.
DELETE FROM sessions WHERE user_id IN (SELECT id FROM users WHERE status<>'active' OR employment_end_date IS NOT NULL AND employment_end_date<date('now','+6 hours'));

CREATE TRIGGER IF NOT EXISTS trg_attendance_not_on_approved_leave
BEFORE INSERT ON attendance_records
BEGIN
  SELECT CASE WHEN EXISTS(SELECT 1 FROM leave_requests lr WHERE lr.user_id=NEW.user_id AND lr.status='approved'
    AND lr.start_date<=NEW.attendance_date AND lr.end_date>=NEW.attendance_date)
    THEN RAISE(ABORT, 'Attendance cannot be recorded on an approved leave date.') END;
END;
CREATE TRIGGER IF NOT EXISTS trg_leave_not_on_attendance_insert
BEFORE INSERT ON leave_requests
WHEN NEW.status IN ('pending','approved')
BEGIN
  SELECT CASE WHEN EXISTS(SELECT 1 FROM attendance_records ar WHERE ar.user_id=NEW.user_id AND ar.attendance_date BETWEEN NEW.start_date AND NEW.end_date)
    THEN RAISE(ABORT, 'Leave cannot overlap a recorded attendance date.') END;
END;
CREATE TRIGGER IF NOT EXISTS trg_leave_not_on_attendance_update
BEFORE UPDATE OF user_id,start_date,end_date,status ON leave_requests
WHEN NEW.status IN ('pending','approved')
BEGIN
  SELECT CASE WHEN EXISTS(SELECT 1 FROM attendance_records ar WHERE ar.user_id=NEW.user_id AND ar.attendance_date BETWEEN NEW.start_date AND NEW.end_date)
    THEN RAISE(ABORT, 'Leave cannot overlap a recorded attendance date.') END;
END;
CREATE TRIGGER IF NOT EXISTS trg_remote_not_on_attendance_insert
BEFORE INSERT ON remote_requests
WHEN NEW.status IN ('pending','approved')
BEGIN
  SELECT CASE WHEN EXISTS(SELECT 1 FROM attendance_records ar WHERE ar.user_id=NEW.user_id AND ar.attendance_date=NEW.request_date)
    THEN RAISE(ABORT, 'Remote-work request cannot overlap an existing attendance record.') END;
END;
CREATE TRIGGER IF NOT EXISTS trg_remote_not_on_attendance_update
BEFORE UPDATE OF user_id,request_date,status ON remote_requests
WHEN NEW.status IN ('pending','approved')
BEGIN
  SELECT CASE WHEN EXISTS(SELECT 1 FROM attendance_records ar WHERE ar.user_id=NEW.user_id AND ar.attendance_date=NEW.request_date)
    THEN RAISE(ABORT, 'Remote-work request cannot overlap an existing attendance record.') END;
END;
CREATE TRIGGER IF NOT EXISTS trg_attendance_unique_employee_date
BEFORE INSERT ON attendance_records
BEGIN
  SELECT CASE WHEN EXISTS(SELECT 1 FROM attendance_records ar WHERE ar.user_id=NEW.user_id AND ar.attendance_date=NEW.attendance_date)
    THEN RAISE(ABORT, 'Attendance for this employee and date already exists.') END;
END;

CREATE TABLE IF NOT EXISTS workforce_integrity_migration_marker (
  id INTEGER PRIMARY KEY CHECK(id=1)
);
INSERT OR IGNORE INTO workforce_integrity_migration_marker(id) VALUES(1);
