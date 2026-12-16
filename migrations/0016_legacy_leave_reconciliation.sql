-- Backfill the pending reservation ledger for legacy requests so approval/rejection can release it accurately.
INSERT OR IGNORE INTO leave_transactions(id,user_id,category_id,year,transaction_type,days_delta,reference_id,reason,created_by,created_at)
SELECT 'legacy_pending_'||id,user_id,category_id,COALESCE(CAST(strftime('%Y',created_at/1000,'unixepoch','+6 hours') AS INTEGER),CAST(substr(start_date,1,4) AS INTEGER)),'pending',-days_count,
  'legacy-pending:'||id,'Imported pending leave reservation','system',created_at
FROM leave_requests WHERE status='pending' AND COALESCE(days_count,0)>0 AND COALESCE(calculation_snapshot,'')='';
CREATE TABLE IF NOT EXISTS legacy_leave_reconciliation_marker(id INTEGER PRIMARY KEY CHECK(id=1));
INSERT OR IGNORE INTO legacy_leave_reconciliation_marker(id) VALUES(1);
