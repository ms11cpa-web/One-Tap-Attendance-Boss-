import assert from 'node:assert/strict';
import test from 'node:test';
import fs from 'node:fs';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';

const root=path.resolve(import.meta.dirname,'..');
const migrationFiles=fs.readdirSync(path.join(root,'migrations')).filter(name=>/^\d{4}_.*\.sql$/.test(name)).sort();

function makeDb(){
  const db=new DatabaseSync(':memory:');
  db.exec('PRAGMA foreign_keys=ON;');
  for(const file of migrationFiles)db.exec(fs.readFileSync(path.join(root,'migrations',file),'utf8'));
  return db;
}

test('all database migrations apply cleanly to a fresh SQLite database',()=>{
  const db=makeDb();
  const count=db.prepare("SELECT COUNT(*) AS count FROM sqlite_master WHERE type='table'").get().count;
  assert.ok(count>=50);
  assert.ok(db.prepare("SELECT name FROM sqlite_master WHERE type='table' AND name='employee_leave_entitlements'").get());
  assert.ok(db.prepare("SELECT name FROM sqlite_master WHERE type='table' AND name='workforce_annual_rollover'").get());
  db.close();
});

test('half-day leave may coexist with attendance, while full-day leave cannot',()=>{
  const db=makeDb();
  db.exec("INSERT INTO users(id,employee_id,name,role,team,joining_date,password_hash) VALUES('u1','E1','Employee','employee','Team','2026-01-01','hash')");
  db.exec("INSERT INTO leave_categories(id,name,default_days_per_year,paid,color,requires_balance) VALUES('annual','Annual Leave',14,1,'#0d9488',1)");
  db.exec("INSERT INTO leave_balances(id,user_id,category_id,year,allocated_days,used_days,pending_days) VALUES('b1','u1','annual',2026,14,0,0)");
  db.exec("INSERT INTO leave_requests(id,user_id,category_id,start_date,end_date,is_half_day,half_day_type,days_count,reason,status,created_at) VALUES('half','u1','annual','2026-12-15','2026-12-15',1,'first_half',0.5,'Half-day leave','approved',1)");
  db.exec("INSERT INTO attendance_records(id,user_id,attendance_date,work_mode,in_time,created_at,updated_at) VALUES('a1','u1','2026-12-15','office','15:00',1,1)");
  assert.equal(db.prepare("SELECT COUNT(*) AS count FROM attendance_records WHERE attendance_date='2026-12-15'").get().count,1);
  db.exec("INSERT INTO attendance_records(id,user_id,attendance_date,work_mode,in_time,out_time,total_duration_minutes,created_at,updated_at) VALUES('a3','u1','2026-12-17','office','11:00','15:00',240,1,1)");
  db.exec("INSERT INTO leave_requests(id,user_id,category_id,start_date,end_date,is_half_day,half_day_type,days_count,reason,status,created_at) VALUES('half-after','u1','annual','2026-12-17','2026-12-17',1,'second_half',0.5,'Half-day after attendance','approved',1)");
  db.exec("INSERT INTO leave_requests(id,user_id,category_id,start_date,end_date,is_half_day,days_count,reason,status,created_at) VALUES('full','u1','annual','2026-12-16','2026-12-16',0,1,'Full-day leave','approved',1)");
  assert.throws(()=>db.exec("INSERT INTO attendance_records(id,user_id,attendance_date,work_mode,in_time,created_at,updated_at) VALUES('a2','u1','2026-12-16','office','11:00',1,1)"),/full-day approved leave/i);
  db.close();
});

test('leave balance insert trigger prevents overdrawn allocations',()=>{
  const db=makeDb();
  db.exec("INSERT INTO users(id,employee_id,name,role,team,joining_date,password_hash) VALUES('u1','E1','Employee','employee','Team','2026-01-01','hash')");
  db.exec("INSERT INTO leave_categories(id,name,default_days_per_year,paid,color,requires_balance) VALUES('annual','Annual Leave',14,1,'#0d9488',1)");
  assert.throws(()=>db.exec("INSERT INTO leave_balances(id,user_id,category_id,year,allocated_days,used_days,pending_days) VALUES('bad','u1','annual',2026,2,2,1)"),/leave balance cannot be negative or exceed/i);
  db.exec("INSERT INTO leave_balances(id,user_id,category_id,year,allocated_days,used_days,pending_days) VALUES('good','u1','annual',2026,4,1,0)");
  assert.throws(()=>db.exec("UPDATE leave_balances SET allocated_days=0 WHERE id='good'"),/leave balance cannot be negative or exceed/i);
  db.close();
});

test('employee annual entitlement overrides persist into future years until superseded',()=>{
  const db=makeDb();
  db.exec("INSERT INTO users(id,employee_id,name,role,team,joining_date,password_hash) VALUES('u1','E1','Employee','employee','Team','2026-01-01','hash')");
  db.exec("INSERT INTO leave_categories(id,name,default_days_per_year,paid,color,requires_balance) VALUES('annual','Annual Leave',14,1,'#0d9488',1)");
  db.prepare(`INSERT INTO employee_leave_entitlements(user_id,category_id,effective_from_year,annual_days,reason,updated_by,updated_at) VALUES(?,?,?,?,?,?,?)`).run('u1','annual',2026,20,'Contract update','hr1',1);
  db.prepare(`INSERT INTO employee_leave_entitlements(user_id,category_id,effective_from_year,annual_days,reason,updated_by,updated_at) VALUES(?,?,?,?,?,?,?)`).run('u1','annual',2029,18,'Policy update','hr1',2);
  const annualFor=(year)=>db.prepare(`SELECT annual_days FROM employee_leave_entitlements WHERE user_id='u1' AND category_id='annual' AND effective_from_year<=? ORDER BY effective_from_year DESC LIMIT 1`).get(year)?.annual_days??14;
  assert.equal(annualFor(2026),20);
  assert.equal(annualFor(2028),20);
  assert.equal(annualFor(2029),18);
  assert.equal(annualFor(2030),18);
  db.close();
});
