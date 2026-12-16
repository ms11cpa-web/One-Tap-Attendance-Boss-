-- A half-day leave is a partial absence, not a full-day attendance conflict.
-- The API validates the employee's half-day window and the database enforces
-- the full-day conflict rule as a final safeguard.
DROP TRIGGER IF EXISTS trg_attendance_not_on_approved_leave;
CREATE TRIGGER trg_attendance_not_on_approved_leave
BEFORE INSERT ON attendance_records
BEGIN
  SELECT CASE WHEN EXISTS(
    SELECT 1 FROM leave_requests lr
    WHERE lr.user_id=NEW.user_id AND lr.status='approved' AND lr.is_half_day=0
      AND lr.start_date<=NEW.attendance_date AND lr.end_date>=NEW.attendance_date
  ) THEN RAISE(ABORT, 'Attendance cannot be recorded on a full-day approved leave date.') END;
END;

DROP TRIGGER IF EXISTS trg_attendance_not_on_approved_leave_update;
CREATE TRIGGER trg_attendance_not_on_approved_leave_update
BEFORE UPDATE OF user_id, attendance_date ON attendance_records
BEGIN
  SELECT CASE WHEN EXISTS(
    SELECT 1 FROM leave_requests lr
    WHERE lr.user_id=NEW.user_id AND lr.status='approved' AND lr.is_half_day=0
      AND lr.start_date<=NEW.attendance_date AND lr.end_date>=NEW.attendance_date
  ) THEN RAISE(ABORT, 'Attendance cannot be moved onto a full-day approved leave date.') END;
END;

DROP TRIGGER IF EXISTS trg_leave_not_on_attendance_insert;
CREATE TRIGGER trg_leave_not_on_attendance_insert
BEFORE INSERT ON leave_requests
WHEN NEW.status IN ('pending','approved') AND NEW.is_half_day=0
BEGIN
  SELECT CASE WHEN EXISTS(
    SELECT 1 FROM attendance_records ar
    WHERE ar.user_id=NEW.user_id AND ar.attendance_date BETWEEN NEW.start_date AND NEW.end_date
  ) THEN RAISE(ABORT, 'Full-day leave cannot overlap a recorded attendance date.') END;
END;

DROP TRIGGER IF EXISTS trg_leave_not_on_attendance_update;
CREATE TRIGGER trg_leave_not_on_attendance_update
BEFORE UPDATE OF user_id,start_date,end_date,status,is_half_day ON leave_requests
WHEN NEW.status IN ('pending','approved') AND NEW.is_half_day=0
BEGIN
  SELECT CASE WHEN EXISTS(
    SELECT 1 FROM attendance_records ar
    WHERE ar.user_id=NEW.user_id AND ar.attendance_date BETWEEN NEW.start_date AND NEW.end_date
  ) THEN RAISE(ABORT, 'Full-day leave cannot overlap a recorded attendance date.') END;
END;

CREATE TABLE IF NOT EXISTS half_day_leave_attendance_migration_marker (
  id INTEGER PRIMARY KEY CHECK(id=1)
);
INSERT OR IGNORE INTO half_day_leave_attendance_migration_marker(id) VALUES(1);
