import assert from 'node:assert/strict';
import test from 'node:test';
import fs from 'node:fs';
import { DatabaseSync } from 'node:sqlite';
import { registerHooks } from 'node:module';
import { ensureLeaveBalances, getAnnualLeaveSummary } from '../src/server/utils/workforce.ts';
import { getDhakaDateString } from '../src/server/utils/time.ts';

// Excel is not exercised here; substitute only the external workbook import.
const hooks=registerHooks({resolve(specifier,context,next){return specifier==='xlsx'?{url:'data:text/javascript,export const utils={};',shortCircuit:true}:next(specifier,context);}});
const {handleApiRequest}=await import('../src/server/routes/api-handler.ts');
hooks.deregister();

const migrations=fs.readdirSync(new URL('../migrations/',import.meta.url)).filter(f=>/^\d{4}_.*\.sql$/.test(f)).sort();
const year=Number(getDhakaDateString().slice(0,4));
function setup(){
 const sqlite=new DatabaseSync(':memory:');sqlite.exec('PRAGMA foreign_keys=ON;');
 for(const f of migrations.filter(f=>!f.startsWith('0021_')))sqlite.exec(fs.readFileSync(new URL('../migrations/'+f,import.meta.url),'utf8'));
 sqlite.exec("INSERT INTO office_settings(id,prorate_new_joiners) VALUES('default',1);");
 for(const [id,role] of [['emp','employee'],['hr','hr_admin'],['boss','super_admin']]) {
  sqlite.prepare('INSERT INTO users(id,employee_id,name,role,joining_date,password_hash) VALUES(?,?,?,?,?,?)').run(id,id,id,role,`${year-1}-10-18`,'test');
  sqlite.prepare('INSERT INTO sessions(id,user_id,expires_at,last_activity_at) VALUES(?,?,?,?)').run(id,id,Date.now()+3600000,Date.now());
 }
 for(const [id,days,paid] of [['annual',14,1],['casual',10,1],['unpaid',0,0]]) sqlite.prepare('INSERT INTO leave_categories(id,name,default_days_per_year,paid,color,requires_balance) VALUES(?,?,?,?,?,?)').run(id,id,days,paid,'#000000',paid);
 sqlite.prepare('INSERT INTO leave_balances(id,user_id,category_id,year,allocated_days,used_days,pending_days) VALUES(?,?,?,?,?,?,?)').run('ba','emp','annual',year,2.88,1,0.5);
 sqlite.prepare('INSERT INTO leave_balances(id,user_id,category_id,year,allocated_days,used_days,pending_days) VALUES(?,?,?,?,?,?,?)').run('bc','emp','casual',year,2.05,0,0);
 sqlite.prepare('INSERT INTO leave_balances(id,user_id,category_id,year,allocated_days,used_days,pending_days) VALUES(?,?,?,?,?,?,?)').run('bu','emp','unpaid',year,0,3,0);
 sqlite.exec(fs.readFileSync(new URL('../migrations/'+migrations.find(f=>f.startsWith('0021_')),import.meta.url),'utf8'));
 const db={prepare(sql){let args=[];return {bind(...values){args=values;return this;},async first(){return sqlite.prepare(sql).get(...args)??null;},async all(){return {success:true,results:sqlite.prepare(sql).all(...args)};},async run(){return {success:true,meta:{changes:sqlite.prepare(sql).run(...args).changes}};}}},async batch(items){sqlite.exec('BEGIN');try{const out=[];for(const i of items)out.push(await i.run());sqlite.exec('COMMIT');return out;}catch(e){sqlite.exec('ROLLBACK');throw e;}}};
 const request=(method,url,body={},token='boss',query={})=>handleApiRequest(method,url,query,body,{token},db);
 return {db,sqlite,request};
}
test('existing allocation, leave taken, reservations and unpaid leave survive the migration',async()=>{
 const {db,sqlite}=setup();
 const summary=await getAnnualLeaveSummary(db,'emp',year);
 assert.equal(Number(summary.allocated_days.toFixed(2)),4.93);
 assert.equal(summary.used_days,1);
 assert.equal(summary.pending_days,0.5);
 assert.equal(summary.unpaid_used_days,3);
 assert.equal(Number(summary.remaining_days.toFixed(2)),3.43);
 sqlite.close();
});
test('real allowance route sets an exact full total and inherits it into future years; protects HR roles',async()=>{
 const {db,sqlite,request}=setup();
 sqlite.prepare('UPDATE users SET joining_date=? WHERE id=?').run(getDhakaDateString(),'emp');
 const route='/api/employees/emp/leave-entitlements';
 assert.equal((await request('PUT',route,{annual_days:20,year},'emp')).status,403);
 assert.equal((await request('PUT','/api/employees/boss/leave-entitlements',{annual_days:20,year})).status,403);
 assert.equal((await request('PUT',route,{annual_days:0,year})).status,409);
 assert.equal((await request('PUT',route,{annual_days:20,year,category_id:'annual'})).status,409);
 const res=await request('PUT',route,{annual_days:20,year});
 assert.equal(res.status,200,JSON.stringify(res.data));
 assert.equal((await getAnnualLeaveSummary(db,'emp',year)).allocated_days,20);
 await ensureLeaveBalances(db,'emp',year+1,`${year-1}-10-18`);
 assert.equal((await getAnnualLeaveSummary(db,'emp',year+1)).allocated_days,20);
 const listed=await request('GET','/api/employees');
 assert.equal(listed.status,200,JSON.stringify(listed.data));
 assert.equal(listed.data.employees.find(e=>e.id==='emp').annual_leave_allocated,20);
 const detail=await request('GET','/api/employees/emp/leave-management');
 assert.equal(detail.status,200,JSON.stringify(detail.data));
 assert.equal(detail.data.annualLeave.allocated_days,20);
 assert.equal(detail.data.allowanceChanges.length,1);
 sqlite.close();
});
test('all paid categories use the same limit, approval keeps availability, and unpaid does not affect it',async()=>{
 const {db,sqlite,request}=setup();
 assert.equal((await request('PUT','/api/employees/emp/leave-entitlements',{annual_days:6,year})).status,200);
 // The annual category originally had only 2.88 allocated. It can now draw from the shared six.
 sqlite.exec("UPDATE leave_balances SET pending_days=4 WHERE id='ba'");
 assert.equal((await getAnnualLeaveSummary(db,'emp',year)).remaining_days,1);
 assert.throws(()=>sqlite.exec("UPDATE leave_balances SET pending_days=2 WHERE id='bc'"),/exceed the allocated entitlement/);
 sqlite.exec("UPDATE leave_balances SET pending_days=1 WHERE id='bc'");
 assert.equal((await getAnnualLeaveSummary(db,'emp',year)).remaining_days,0);
 sqlite.exec("UPDATE leave_balances SET used_days=5,pending_days=0 WHERE id='ba'");
 assert.equal((await getAnnualLeaveSummary(db,'emp',year)).remaining_days,0);
 sqlite.exec("UPDATE leave_balances SET used_days=100 WHERE id='bu'");
 assert.equal((await getAnnualLeaveSummary(db,'emp',year)).used_days,5);
 assert.equal((await getAnnualLeaveSummary(db,'emp',year)).unpaid_used_days,100);
 assert.throws(()=>sqlite.exec("UPDATE employee_annual_leave_pools SET allocated_days=5 WHERE user_id='emp'"),/cannot be lower/);
 sqlite.exec("UPDATE leave_balances SET pending_days=0 WHERE id='bc'");
 assert.equal((await getAnnualLeaveSummary(db,'emp',year)).remaining_days,1);
 sqlite.close();
});
test('real employee requests share one reservation pool and cancellation restores available days',async()=>{
 const {db,sqlite,request}=setup();
 const set=await request('PUT','/api/employees/emp/leave-entitlements',{annual_days:3,year});
 assert.equal(set.status,200);
 const working=[];
 for(let day=1;day<=15;day++){const date=new Date(Date.UTC(year,0,day));if(![5,6].includes(date.getUTCDay()))working.push(date.toISOString().slice(0,10));}
 const leave=(category_id,date,is_half_day=false)=>request('POST','/api/leaves/requests',{category_id,start_date:date,end_date:date,is_half_day,half_day_type:'first_half',reason:'Test leave'},'emp');
 const first=await leave('annual',working[0],true);assert.equal(first.status,201,JSON.stringify(first.data));
 const second=await leave('casual',working[1]);assert.equal(second.status,201,JSON.stringify(second.data));
 assert.equal((await getAnnualLeaveSummary(db,'emp',year)).remaining_days,0);
 const firstId=sqlite.prepare("SELECT id FROM leave_requests WHERE category_id='annual'").get().id;
 const approved=await request('PUT','/api/leaves/requests/'+firstId+'/action',{status:'approved'});
 assert.equal(approved.status,200,JSON.stringify(approved.data));
 assert.equal((await getAnnualLeaveSummary(db,'emp',year)).used_days,1.5);
 assert.equal((await getAnnualLeaveSummary(db,'emp',year)).remaining_days,0);
 const denied=await leave('annual',working[2]);assert.equal(denied.status,400,JSON.stringify(denied.data));
 const unpaid=await leave('unpaid',working[3]);assert.equal(unpaid.status,201,JSON.stringify(unpaid.data));
 const id=sqlite.prepare("SELECT id FROM leave_requests WHERE category_id='casual'").get().id;
 const cancelled=await request('PUT','/api/leaves/requests/'+id+'/cancel',{reason:'No longer needed'},'emp');
 assert.equal(cancelled.status,200,JSON.stringify(cancelled.data));
 assert.equal((await getAnnualLeaveSummary(db,'emp',year)).remaining_days,1);
 sqlite.close();
});
