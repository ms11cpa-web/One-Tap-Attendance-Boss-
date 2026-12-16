-- One shared annual paid-leave quota per employee. Leave categories continue
-- to identify requests and usage; they no longer independently cap paid leave.
CREATE TABLE IF NOT EXISTS employee_annual_leave_pools (
  user_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  year INTEGER NOT NULL CHECK(year BETWEEN 2000 AND 2100),
  allocated_days REAL NOT NULL CHECK(allocated_days >= 0),
  PRIMARY KEY(user_id, year)
);
CREATE TABLE IF NOT EXISTS employee_annual_leave_policy (
  user_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  effective_from_year INTEGER NOT NULL CHECK(effective_from_year BETWEEN 2000 AND 2100),
  annual_days REAL NOT NULL CHECK(annual_days BETWEEN 0 AND 366),
  reason TEXT NOT NULL,
  updated_by TEXT NOT NULL,
  updated_at INTEGER NOT NULL,
  PRIMARY KEY(user_id, effective_from_year)
);
CREATE TABLE IF NOT EXISTS employee_annual_leave_changes (
  id TEXT PRIMARY KEY,
  user_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  year INTEGER NOT NULL,
  previous_days REAL NOT NULL,
  allocated_days REAL NOT NULL,
  reason TEXT NOT NULL,
  updated_by TEXT NOT NULL,
  updated_at INTEGER NOT NULL
);

-- Preserve all existing allocations, usage, historical leave and adjustments.
INSERT OR IGNORE INTO employee_annual_leave_pools(user_id,year,allocated_days)
SELECT lb.user_id,lb.year,MAX(0,SUM(CASE WHEN lc.requires_balance=1 THEN lb.allocated_days ELSE 0 END))
FROM leave_balances lb JOIN leave_categories lc ON lc.id=lb.category_id
GROUP BY lb.user_id,lb.year;

CREATE VIEW IF NOT EXISTS employee_annual_leave_summary AS
SELECT p.user_id,p.year,p.allocated_days,
  COALESCE(SUM(CASE WHEN c.requires_balance=1 THEN b.used_days ELSE 0 END),0) AS used_days,
  COALESCE(SUM(CASE WHEN c.requires_balance=1 THEN b.pending_days ELSE 0 END),0) AS pending_days,
  MAX(0,p.allocated_days-COALESCE(SUM(CASE WHEN c.requires_balance=1 THEN b.used_days+b.pending_days ELSE 0 END),0)) AS remaining_days,
  COALESCE(SUM(CASE WHEN c.requires_balance=0 THEN b.used_days ELSE 0 END),0) AS unpaid_used_days
FROM employee_annual_leave_pools p
LEFT JOIN leave_balances b ON b.user_id=p.user_id AND b.year=p.year
LEFT JOIN leave_categories c ON c.id=b.category_id
GROUP BY p.user_id,p.year,p.allocated_days;

-- Keep old guards for rows without a pool (e.g. direct legacy inserts), but
-- enforce the shared quota atomically once the employee/year has a pool.
DROP TRIGGER IF EXISTS trg_leave_balance_not_overdrawn;
DROP TRIGGER IF EXISTS trg_leave_balance_not_overdrawn_insert;
CREATE TRIGGER trg_leave_balance_not_overdrawn_insert
BEFORE INSERT ON leave_balances
BEGIN
  SELECT CASE WHEN NEW.allocated_days<0 OR NEW.used_days<0 OR NEW.pending_days<0
    THEN RAISE(ABORT,'Leave balance cannot be negative or exceed the allocated entitlement.') END;
  SELECT CASE WHEN (SELECT requires_balance FROM leave_categories WHERE id=NEW.category_id)=1 AND
    NEW.used_days+NEW.pending_days > COALESCE((
      SELECT allocated_days-used_days-pending_days FROM employee_annual_leave_summary WHERE user_id=NEW.user_id AND year=NEW.year
    ),NEW.allocated_days)+0.0001 AND NEW.used_days+NEW.pending_days>0
    THEN RAISE(ABORT,'Leave balance cannot be negative or exceed the allocated entitlement.') END;
END;
CREATE TRIGGER trg_leave_balance_not_overdrawn
BEFORE UPDATE OF allocated_days,used_days,pending_days,user_id,category_id,year ON leave_balances
BEGIN
  SELECT CASE WHEN NEW.user_id<>OLD.user_id OR NEW.category_id<>OLD.category_id OR NEW.year<>OLD.year
    THEN RAISE(ABORT,'Leave balance identity cannot be changed.') END;
  SELECT CASE WHEN NEW.allocated_days<0 OR NEW.used_days<0 OR NEW.pending_days<0
    THEN RAISE(ABORT,'Leave balance cannot be negative or exceed the allocated entitlement.') END;
  SELECT CASE WHEN (SELECT requires_balance FROM leave_categories WHERE id=NEW.category_id)=1 AND
    CASE WHEN EXISTS(SELECT 1 FROM employee_annual_leave_pools WHERE user_id=NEW.user_id AND year=NEW.year)
      THEN NEW.used_days+NEW.pending_days>OLD.used_days+OLD.pending_days AND
        NEW.used_days+NEW.pending_days-OLD.used_days-OLD.pending_days >
        (SELECT allocated_days-used_days-pending_days FROM employee_annual_leave_summary WHERE user_id=NEW.user_id AND year=NEW.year)+0.0001
      ELSE NEW.used_days+NEW.pending_days>NEW.allocated_days+0.0001 END
    THEN RAISE(ABORT,'Leave balance cannot be negative or exceed the allocated entitlement.') END;
END;
CREATE TRIGGER IF NOT EXISTS trg_annual_leave_pool_update
BEFORE UPDATE OF allocated_days ON employee_annual_leave_pools
WHEN NEW.allocated_days+0.0001 < (SELECT used_days+pending_days FROM employee_annual_leave_summary WHERE user_id=OLD.user_id AND year=OLD.year)
BEGIN
  SELECT RAISE(ABORT,'Annual allowance cannot be lower than paid leave already taken and pending.');
END;
CREATE TRIGGER IF NOT EXISTS trg_annual_leave_pool_insert
BEFORE INSERT ON employee_annual_leave_pools
WHEN NEW.allocated_days+0.0001 < COALESCE((
  SELECT SUM(b.used_days+b.pending_days) FROM leave_balances b
    JOIN leave_categories c ON c.id=b.category_id
    WHERE b.user_id=NEW.user_id AND b.year=NEW.year AND c.requires_balance=1
),0)
BEGIN
  SELECT RAISE(ABORT,'Annual allowance cannot be lower than paid leave already taken and pending.');
END;
