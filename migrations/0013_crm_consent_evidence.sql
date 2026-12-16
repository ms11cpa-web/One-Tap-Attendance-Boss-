ALTER TABLE crm_leads ADD COLUMN consent_source TEXT;
ALTER TABLE crm_leads ADD COLUMN consent_evidence TEXT;
ALTER TABLE crm_leads ADD COLUMN consent_verified_by TEXT;
-- Legacy flags had no verifiable source evidence. Keep the records, but pause outreach until verified.
UPDATE crm_leads SET consent_source='legacy_unverified',
  consent_evidence='Legacy consent flag had no source evidence; verify permission before outreach.',
  consent_verified_by=NULL,consent_confirmed_at=0,next_followup_at=NULL
WHERE consent_confirmed_at>0;
CREATE TABLE IF NOT EXISTS crm_consent_migration_marker(id INTEGER PRIMARY KEY CHECK(id=1));
INSERT OR IGNORE INTO crm_consent_migration_marker(id) VALUES(1);
