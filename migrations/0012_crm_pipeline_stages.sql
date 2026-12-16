-- Keep the lead pipeline distinct from the status of individual applications and visas.
UPDATE crm_leads SET stage=CASE stage
  WHEN 'Application Started' THEN 'Application Planning'
  WHEN 'Offer Letter Received' THEN 'Application In Progress'
  WHEN 'On Board' THEN 'Application In Progress'
  WHEN 'Documents Submitted to VFS' THEN 'Application In Progress'
  WHEN 'VFS Appointment Waiting' THEN 'Application In Progress'
  WHEN 'Embassy Waiting' THEN 'Application In Progress'
  WHEN 'Visa Approved' THEN 'Application Completed'
  WHEN 'Visa Refused' THEN 'Application Review'
  WHEN 'Closed - Not Interested' THEN 'On Hold'
  ELSE stage END;
CREATE TABLE IF NOT EXISTS crm_stage_migration_marker(id INTEGER PRIMARY KEY CHECK(id=1));
INSERT OR IGNORE INTO crm_stage_migration_marker(id) VALUES(1);
