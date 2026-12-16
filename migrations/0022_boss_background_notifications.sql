-- Unified Boss Web Push: preserves existing notification IDs, preferences,
-- subscriptions and delivery attempts; expands roles and event categories only.
-- No attendance, leave, commission task or employee record is rewritten.
CREATE TABLE amb_notification_preferences_v22 (
  owner_type TEXT NOT NULL CHECK(owner_type IN ('ambassador','manager','agent')),
  owner_id TEXT NOT NULL,
  daily_reminder INTEGER NOT NULL DEFAULT 0 CHECK(daily_reminder IN (0,1)),
  push_enabled INTEGER NOT NULL DEFAULT 0 CHECK(push_enabled IN (0,1)),
  sound_enabled INTEGER NOT NULL DEFAULT 0 CHECK(sound_enabled IN (0,1)),
  task_enabled INTEGER NOT NULL DEFAULT 1 CHECK(task_enabled IN (0,1)),
  deadline_enabled INTEGER NOT NULL DEFAULT 1 CHECK(deadline_enabled IN (0,1)),
  review_enabled INTEGER NOT NULL DEFAULT 1 CHECK(review_enabled IN (0,1)),
  attendance_enabled INTEGER NOT NULL DEFAULT 1 CHECK(attendance_enabled IN (0,1)),
  request_enabled INTEGER NOT NULL DEFAULT 1 CHECK(request_enabled IN (0,1)),
  decision_enabled INTEGER NOT NULL DEFAULT 1 CHECK(decision_enabled IN (0,1)),
  updated_at INTEGER NOT NULL DEFAULT 0,
  PRIMARY KEY(owner_type,owner_id)
);
CREATE TABLE amb_notifications_v22 (
  id TEXT PRIMARY KEY,
  owner_type TEXT NOT NULL CHECK(owner_type IN ('ambassador','manager','agent')),
  owner_id TEXT NOT NULL,
  category TEXT NOT NULL CHECK(category IN ('task','deadline','review','daily','attendance','request','decision','test')),
  title TEXT NOT NULL,
  body TEXT NOT NULL,
  target_url TEXT NOT NULL,
  dedupe_key TEXT NOT NULL UNIQUE,
  created_at INTEGER NOT NULL,
  read_at INTEGER,
  push_processed_at INTEGER,
  push_attempts INTEGER NOT NULL DEFAULT 0,
  subject_user_id TEXT
);
CREATE TABLE amb_push_subscriptions_v22 (
  id TEXT PRIMARY KEY,
  owner_type TEXT NOT NULL CHECK(owner_type IN ('ambassador','manager','agent')),
  owner_id TEXT NOT NULL,
  endpoint TEXT NOT NULL UNIQUE,
  p256dh TEXT NOT NULL,
  auth TEXT NOT NULL,
  created_at INTEGER NOT NULL,
  updated_at INTEGER NOT NULL
);
CREATE TABLE amb_notification_deliveries_v22 (
  notification_id TEXT NOT NULL REFERENCES amb_notifications_v22(id) ON DELETE CASCADE,
  subscription_id TEXT NOT NULL REFERENCES amb_push_subscriptions_v22(id) ON DELETE CASCADE,
  status TEXT NOT NULL DEFAULT 'pending' CHECK(status IN ('pending','sending','retry','sent','failed')),
  attempts INTEGER NOT NULL DEFAULT 0,
  next_attempt_at INTEGER NOT NULL DEFAULT 0,
  PRIMARY KEY(notification_id,subscription_id)
);
INSERT INTO amb_notification_preferences_v22(owner_type,owner_id,daily_reminder,push_enabled,sound_enabled,task_enabled,deadline_enabled,review_enabled,updated_at)
 SELECT owner_type,owner_id,daily_reminder,push_enabled,sound_enabled,task_enabled,deadline_enabled,review_enabled,updated_at FROM amb_notification_preferences;
INSERT INTO amb_notifications_v22(id,owner_type,owner_id,category,title,body,target_url,dedupe_key,created_at,read_at,push_processed_at,push_attempts)
 SELECT id,owner_type,owner_id,category,title,body,target_url,dedupe_key,created_at,read_at,push_processed_at,push_attempts FROM amb_notifications;
INSERT INTO amb_push_subscriptions_v22 SELECT * FROM amb_push_subscriptions;
INSERT INTO amb_notification_deliveries_v22 SELECT * FROM amb_notification_deliveries;
DROP TABLE amb_notification_deliveries;
DROP TABLE amb_notifications;
DROP TABLE amb_push_subscriptions;
DROP TABLE amb_notification_preferences;
ALTER TABLE amb_notification_preferences_v22 RENAME TO amb_notification_preferences;
ALTER TABLE amb_notifications_v22 RENAME TO amb_notifications;
ALTER TABLE amb_push_subscriptions_v22 RENAME TO amb_push_subscriptions;
ALTER TABLE amb_notification_deliveries_v22 RENAME TO amb_notification_deliveries;
CREATE INDEX idx_amb_notif_owner ON amb_notifications(owner_type,owner_id,created_at DESC);
CREATE INDEX idx_amb_notif_delivery ON amb_notifications(push_processed_at,created_at);
CREATE INDEX idx_amb_push_owner ON amb_push_subscriptions(owner_type,owner_id);
CREATE INDEX idx_amb_notification_delivery_due ON amb_notification_deliveries(status,next_attempt_at);

-- Every new notification atomically creates delivery rows only for opted-in
-- devices. Retried/duplicate events cannot multiply inbox or delivery rows.
CREATE TRIGGER boss_queue_push_delivery AFTER INSERT ON amb_notifications
BEGIN
 INSERT OR IGNORE INTO amb_notification_deliveries(notification_id,subscription_id)
 SELECT NEW.id,s.id FROM amb_push_subscriptions s JOIN amb_notification_preferences p
 ON p.owner_type=s.owner_type AND p.owner_id=s.owner_id
 WHERE s.owner_type=NEW.owner_type AND s.owner_id=NEW.owner_id AND p.push_enabled=1;
END;

-- Real punches only (the application's successful PUNCH_IN/PUNCH_OUT audit
-- entries). Manual corrections, imports and retroactive recalculations do not
-- masquerade as fresh punches.
CREATE TRIGGER boss_notify_attendance AFTER INSERT ON audit_logs
WHEN NEW.action IN ('PUNCH_IN','PUNCH_OUT') AND NEW.resource_type='attendance'
BEGIN
 INSERT OR IGNORE INTO amb_notifications(id,owner_type,owner_id,category,title,body,target_url,dedupe_key,created_at,subject_user_id)
 SELECT lower(hex(randomblob(16))),'manager',u.id,'attendance',
   CASE NEW.action WHEN 'PUNCH_IN' THEN 'Employee punched IN' ELSE 'Employee punched OUT' END,
   substr(COALESCE(NEW.user_name,'Employee'),1,100)||' · '||
     CASE NEW.action WHEN 'PUNCH_IN' THEN 'IN ' ELSE 'OUT ' END||
     COALESCE(CASE WHEN json_valid(NEW.details) THEN json_extract(NEW.details,CASE NEW.action WHEN 'PUNCH_IN' THEN '$.in_time' ELSE '$.out_time' END) END,
       strftime('%H:%M',NEW.timestamp/1000,'unixepoch','+6 hours'))||' (Dhaka)',
   '/?hub=attendance','attendance:'||NEW.action||':'||NEW.resource_id||':'||u.id,NEW.timestamp,r.id
 FROM users u JOIN users r ON r.id=NEW.user_id LEFT JOIN amb_notification_preferences p ON p.owner_type='manager' AND p.owner_id=u.id
 WHERE u.status='active' AND u.id<>NEW.user_id
 AND (u.role IN ('super_admin','hr_admin') OR (u.role='team_manager' AND COALESCE(r.team,'')<>'' AND u.team=r.team))
 AND (u.employment_end_date IS NULL OR u.employment_end_date>=date('now','+6 hours'))
 AND COALESCE(p.attendance_enabled,1)=1;
END;

-- Commission/freelance assignment and result notifications. Keep the lock
-- screen free of lead names, contact details, task proof and reviewer notes.
CREATE TRIGGER boss_notify_agent_assignment AFTER INSERT ON crm_agent_tasks
WHEN NEW.status='assigned'
BEGIN
 INSERT OR IGNORE INTO amb_notifications(id,owner_type,owner_id,category,title,body,target_url,dedupe_key,created_at)
 SELECT lower(hex(randomblob(16))),'agent',a.id,'task','New AGN task assigned',
   'Open Boss to view your new commission task.','/commission','agent-task:'||NEW.id,NEW.created_at
 FROM crm_commission_agents a LEFT JOIN amb_notification_preferences p ON p.owner_type='agent' AND p.owner_id=a.id
 WHERE a.id=NEW.agent_id AND a.status='active' AND COALESCE(p.task_enabled,1)=1;
END;
CREATE TRIGGER boss_notify_agent_review AFTER UPDATE OF status ON crm_agent_tasks
WHEN OLD.status<>NEW.status AND NEW.status IN ('approved','revision_requested','cancelled')
BEGIN
 INSERT OR IGNORE INTO amb_notifications(id,owner_type,owner_id,category,title,body,target_url,dedupe_key,created_at)
 SELECT lower(hex(randomblob(16))),'agent',a.id,'review',
   CASE NEW.status WHEN 'approved' THEN 'AGN task approved' WHEN 'revision_requested' THEN 'AGN task revision requested' ELSE 'AGN task cancelled' END,
   'Open Boss to view the task update.','/commission','agent-review:'||NEW.id||':'||NEW.status||':'||NEW.updated_at,NEW.updated_at
 FROM crm_commission_agents a LEFT JOIN amb_notification_preferences p ON p.owner_type='agent' AND p.owner_id=a.id
 WHERE a.id=NEW.agent_id AND a.status='active' AND COALESCE(p.review_enabled,1)=1;
END;
CREATE TRIGGER boss_notify_agent_submission AFTER UPDATE OF status ON crm_agent_tasks
WHEN OLD.status<>NEW.status AND NEW.status='submitted'
BEGIN
 INSERT OR IGNORE INTO amb_notifications(id,owner_type,owner_id,category,title,body,target_url,dedupe_key,created_at)
 SELECT lower(hex(randomblob(16))),'manager',u.id,'task','Commission task submitted',
   'An AGN commission task is waiting for review.','/?hub=commission','agent-submission:'||NEW.id||':'||NEW.updated_at||':'||u.id,NEW.updated_at
 FROM users u LEFT JOIN amb_notification_preferences p ON p.owner_type='manager' AND p.owner_id=u.id
 WHERE u.status='active' AND (u.role IN ('super_admin','hr_admin') OR
   (u.role='team_manager' AND EXISTS(SELECT 1 FROM crm_delegations d WHERE d.user_id=u.id AND d.can_manage_agents=1)))
 AND COALESCE(p.task_enabled,1)=1;
END;

CREATE TRIGGER boss_notify_leave_requests_request AFTER INSERT ON leave_requests
WHEN NEW.status='pending'
BEGIN
 INSERT OR IGNORE INTO amb_notifications(id,owner_type,owner_id,category,title,body,target_url,dedupe_key,created_at,subject_user_id)
 SELECT lower(hex(randomblob(16))),'manager',u.id,'request','New leave request',
   substr(r.name,1,100)||' submitted a request. Open Boss to review.','/?hub=requests','request:leave_requests:'||NEW.id||':'||u.id,NEW.created_at,r.id
 FROM users u JOIN users r ON r.id=NEW.user_id
 LEFT JOIN amb_notification_preferences p ON p.owner_type='manager' AND p.owner_id=u.id
 WHERE u.status='active' AND u.id<>r.id AND (u.role IN ('super_admin','hr_admin') OR (u.role='team_manager' AND COALESCE(r.team,'')<>'' AND u.team=r.team))
 AND (u.employment_end_date IS NULL OR u.employment_end_date>=date('now','+6 hours'))
 AND COALESCE(p.request_enabled,1)=1;
END;
CREATE TRIGGER boss_notify_leave_requests_decision AFTER UPDATE OF status ON leave_requests
WHEN OLD.status='pending' AND NEW.status IN ('approved','rejected')
BEGIN
 INSERT OR IGNORE INTO amb_notifications(id,owner_type,owner_id,category,title,body,target_url,dedupe_key,created_at)
 SELECT lower(hex(randomblob(16))),'manager',u.id,'decision',
   'Leave request '||NEW.status,'Open Boss to see the decision.','/?hub=requests','decision:leave_requests:'||NEW.id||':'||NEW.status,COALESCE(NEW.action_timestamp,CAST(strftime('%s','now') AS INTEGER)*1000)
 FROM users u LEFT JOIN amb_notification_preferences p ON p.owner_type='manager' AND p.owner_id=u.id
 WHERE u.id=NEW.user_id AND u.status='active' AND COALESCE(p.decision_enabled,1)=1;
END;

CREATE TRIGGER boss_notify_remote_requests_request AFTER INSERT ON remote_requests
WHEN NEW.status='pending'
BEGIN
 INSERT OR IGNORE INTO amb_notifications(id,owner_type,owner_id,category,title,body,target_url,dedupe_key,created_at,subject_user_id)
 SELECT lower(hex(randomblob(16))),'manager',u.id,'request','New remote work request',
   substr(r.name,1,100)||' submitted a request. Open Boss to review.','/?hub=requests','request:remote_requests:'||NEW.id||':'||u.id,NEW.created_at,r.id
 FROM users u JOIN users r ON r.id=NEW.user_id
 LEFT JOIN amb_notification_preferences p ON p.owner_type='manager' AND p.owner_id=u.id
 WHERE u.status='active' AND u.id<>r.id AND (u.role IN ('super_admin','hr_admin') OR (u.role='team_manager' AND COALESCE(r.team,'')<>'' AND u.team=r.team))
 AND (u.employment_end_date IS NULL OR u.employment_end_date>=date('now','+6 hours'))
 AND COALESCE(p.request_enabled,1)=1;
END;
CREATE TRIGGER boss_notify_remote_requests_decision AFTER UPDATE OF status ON remote_requests
WHEN OLD.status='pending' AND NEW.status IN ('approved','rejected')
BEGIN
 INSERT OR IGNORE INTO amb_notifications(id,owner_type,owner_id,category,title,body,target_url,dedupe_key,created_at)
 SELECT lower(hex(randomblob(16))),'manager',u.id,'decision',
   'Remote work request '||NEW.status,'Open Boss to see the decision.','/?hub=requests','decision:remote_requests:'||NEW.id||':'||NEW.status,COALESCE(NEW.action_timestamp,CAST(strftime('%s','now') AS INTEGER)*1000)
 FROM users u LEFT JOIN amb_notification_preferences p ON p.owner_type='manager' AND p.owner_id=u.id
 WHERE u.id=NEW.user_id AND u.status='active' AND COALESCE(p.decision_enabled,1)=1;
END;

CREATE TRIGGER boss_notify_attendance_corrections_request AFTER INSERT ON attendance_corrections
WHEN NEW.status='pending'
BEGIN
 INSERT OR IGNORE INTO amb_notifications(id,owner_type,owner_id,category,title,body,target_url,dedupe_key,created_at,subject_user_id)
 SELECT lower(hex(randomblob(16))),'manager',u.id,'request','New attendance correction request',
   substr(r.name,1,100)||' submitted a request. Open Boss to review.','/?hub=requests','request:attendance_corrections:'||NEW.id||':'||u.id,NEW.created_at,r.id
 FROM users u JOIN users r ON r.id=NEW.user_id
 LEFT JOIN amb_notification_preferences p ON p.owner_type='manager' AND p.owner_id=u.id
 WHERE u.status='active' AND u.id<>r.id AND (u.role IN ('super_admin','hr_admin') OR (u.role='team_manager' AND COALESCE(r.team,'')<>'' AND u.team=r.team))
 AND (u.employment_end_date IS NULL OR u.employment_end_date>=date('now','+6 hours'))
 AND COALESCE(p.request_enabled,1)=1;
END;
CREATE TRIGGER boss_notify_attendance_corrections_decision AFTER UPDATE OF status ON attendance_corrections
WHEN OLD.status='pending' AND NEW.status IN ('approved','rejected')
BEGIN
 INSERT OR IGNORE INTO amb_notifications(id,owner_type,owner_id,category,title,body,target_url,dedupe_key,created_at)
 SELECT lower(hex(randomblob(16))),'manager',u.id,'decision',
   'Attendance correction request '||NEW.status,'Open Boss to see the decision.','/?hub=requests','decision:attendance_corrections:'||NEW.id||':'||NEW.status,COALESCE(NEW.action_timestamp,CAST(strftime('%s','now') AS INTEGER)*1000)
 FROM users u LEFT JOIN amb_notification_preferences p ON p.owner_type='manager' AND p.owner_id=u.id
 WHERE u.id=NEW.user_id AND u.status='active' AND COALESCE(p.decision_enabled,1)=1;
END;

CREATE TABLE IF NOT EXISTS boss_background_notifications_migration_marker(id INTEGER PRIMARY KEY CHECK(id=1));
INSERT OR IGNORE INTO boss_background_notifications_migration_marker(id) VALUES(1);
