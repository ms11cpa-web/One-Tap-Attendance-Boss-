-- Persistent employee-specific annual leave allowances and final integrity guards.
-- Existing leave_balances remain the historical source of truth for each year;
-- this table stores the annual policy that should be inherited by later years.
CREATE TABLE IF NOT EXISTS employee_leave_entitlements (
  user_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  category_id TEXT NOT NULL REFERENCES leave_categories(id) ON DELETE CASCADE,
  effective_from_year INTEGER NOT NULL CHECK(effective_from_year BETWEEN 2000 AND 2100),
  annual_days REAL NOT NULL CHECK(annual_days >= 0 AND annual_days <= 366),
  reason TEXT NOT NULL,
  updated_by TEXT NOT NULL,
  updated_at INTEGER NOT NULL,
  PRIMARY KEY(user_id, category_id, effective_from_year)
);
CREATE INDEX IF NOT EXISTS idx_employee_leave_entitlements_lookup
  ON employee_leave_entitlements(user_id, category_id, effective_from_year);

-- Protect legacy/direct SQL inserts as well as API balance updates.
CREATE TRIGGER IF NOT EXISTS trg_leave_balance_not_overdrawn_insert
BEFORE INSERT ON leave_balances
WHEN NEW.allocated_days < 0 OR NEW.used_days < 0 OR NEW.pending_days < 0
  OR (SELECT requires_balance FROM leave_categories WHERE id=NEW.category_id)=1
     AND (NEW.used_days + NEW.pending_days) > NEW.allocated_days + 0.0001
BEGIN
  SELECT RAISE(ABORT, 'Leave balance cannot be negative or exceed the allocated entitlement.');
END;

-- A date/user change must not move an attendance row onto an approved leave day.
CREATE TRIGGER IF NOT EXISTS trg_attendance_not_on_approved_leave_update
BEFORE UPDATE OF user_id, attendance_date ON attendance_records
BEGIN
  SELECT CASE WHEN EXISTS(
    SELECT 1 FROM leave_requests lr
    WHERE lr.user_id=NEW.user_id AND lr.status='approved'
      AND lr.start_date<=NEW.attendance_date AND lr.end_date>=NEW.attendance_date
  ) THEN RAISE(ABORT, 'Attendance cannot be moved onto an approved leave date.') END;
END;

CREATE TABLE IF NOT EXISTS workforce_annual_rollover (
  year INTEGER PRIMARY KEY CHECK(year BETWEEN 2000 AND 2100),
  initialized_at INTEGER NOT NULL,
  employee_count INTEGER NOT NULL DEFAULT 0
);

CREATE TABLE IF NOT EXISTS persistent_employee_leave_entitlements_migration_marker (
  id INTEGER PRIMARY KEY CHECK(id=1)
);
INSERT OR IGNORE INTO persistent_employee_leave_entitlements_migration_marker(id) VALUES(1);
