-- A guardian/parent may legitimately be the contact for multiple student applicants.
-- Keep the raw normalized contact number in this non-unique relation table; crm_leads.phone_normalized
-- remains unique for backward compatibility and uses a per-lead suffix for confirmed shared numbers.
CREATE TABLE IF NOT EXISTS crm_lead_contacts (
  lead_id TEXT PRIMARY KEY REFERENCES crm_leads(id) ON DELETE CASCADE,
  phone_normalized TEXT NOT NULL,
  shared_phone_confirmed INTEGER NOT NULL DEFAULT 0,
  relationship_label TEXT,
  confirmed_by TEXT,
  confirmed_at INTEGER,
  created_at INTEGER NOT NULL,
  updated_at INTEGER NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_crm_lead_contacts_phone ON crm_lead_contacts(phone_normalized);
INSERT OR IGNORE INTO crm_lead_contacts(lead_id,phone_normalized,shared_phone_confirmed,relationship_label,confirmed_by,confirmed_at,created_at,updated_at)
SELECT id,phone_normalized,0,NULL,NULL,NULL,created_at,updated_at FROM crm_leads;

CREATE TABLE IF NOT EXISTS crm_shared_family_contacts_migration_marker (
  id INTEGER PRIMARY KEY CHECK(id=1)
);
INSERT OR IGNORE INTO crm_shared_family_contacts_migration_marker(id) VALUES(1);
