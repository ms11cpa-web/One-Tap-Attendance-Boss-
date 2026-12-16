-- Align seeded category defaults across local and production environments.
-- Existing employee leave_balances are deliberately untouched.
UPDATE leave_categories SET default_days_per_year=10 WHERE id='cat_casual';
UPDATE leave_categories SET default_days_per_year=10 WHERE id='cat_sick';
UPDATE leave_categories SET default_days_per_year=14 WHERE id='cat_annual';
UPDATE leave_categories SET default_days_per_year=5 WHERE id='cat_emergency';
UPDATE leave_categories SET default_days_per_year=0,paid=0,requires_balance=0 WHERE id='cat_unpaid';
CREATE TABLE IF NOT EXISTS standard_leave_categories_migration_marker(id INTEGER PRIMARY KEY CHECK(id=1));
INSERT OR IGNORE INTO standard_leave_categories_migration_marker(id) VALUES(1);
