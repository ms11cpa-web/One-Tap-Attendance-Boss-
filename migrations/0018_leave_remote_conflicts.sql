CREATE TRIGGER IF NOT EXISTS trg_leave_no_remote_conflict_insert
BEFORE INSERT ON leave_requests
WHEN NEW.status IN ('pending','approved')
BEGIN
  SELECT CASE WHEN EXISTS(
    SELECT 1 FROM remote_requests r WHERE r.user_id=NEW.user_id AND r.status IN ('pending','approved')
      AND r.request_date BETWEEN NEW.start_date AND NEW.end_date
  ) THEN RAISE(ABORT,'Leave request conflicts with a pending or approved remote-work request.') END;
END;
CREATE TRIGGER IF NOT EXISTS trg_leave_no_remote_conflict_update
BEFORE UPDATE OF status,user_id,start_date,end_date ON leave_requests
WHEN NEW.status IN ('pending','approved')
BEGIN
  SELECT CASE WHEN EXISTS(
    SELECT 1 FROM remote_requests r WHERE r.user_id=NEW.user_id AND r.status IN ('pending','approved')
      AND r.request_date BETWEEN NEW.start_date AND NEW.end_date
  ) THEN RAISE(ABORT,'Leave request conflicts with a pending or approved remote-work request.') END;
END;
CREATE TRIGGER IF NOT EXISTS trg_remote_no_leave_conflict_insert
BEFORE INSERT ON remote_requests
WHEN NEW.status IN ('pending','approved')
BEGIN
  SELECT CASE WHEN EXISTS(
    SELECT 1 FROM leave_requests l WHERE l.user_id=NEW.user_id AND l.status IN ('pending','approved')
      AND l.start_date<=NEW.request_date AND l.end_date>=NEW.request_date
  ) THEN RAISE(ABORT,'Remote-work request conflicts with a pending or approved leave request.') END;
END;
CREATE TRIGGER IF NOT EXISTS trg_remote_no_leave_conflict_update
BEFORE UPDATE OF status,user_id,request_date ON remote_requests
WHEN NEW.status IN ('pending','approved')
BEGIN
  SELECT CASE WHEN EXISTS(
    SELECT 1 FROM leave_requests l WHERE l.user_id=NEW.user_id AND l.status IN ('pending','approved')
      AND l.start_date<=NEW.request_date AND l.end_date>=NEW.request_date
  ) THEN RAISE(ABORT,'Remote-work request conflicts with a pending or approved leave request.') END;
END;
CREATE TABLE IF NOT EXISTS leave_remote_conflicts_migration_marker(id INTEGER PRIMARY KEY CHECK(id=1));
INSERT OR IGNORE INTO leave_remote_conflicts_migration_marker(id) VALUES(1);
