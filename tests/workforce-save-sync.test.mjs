import assert from 'node:assert/strict';
import test from 'node:test';
import fs from 'node:fs';
import { DatabaseSync } from 'node:sqlite';
import { registerHooks } from 'node:module';
import { ensureLeaveBalances, getAnnualLeaveSummary } from '../src/server/utils/workforce.ts';
import { getDhakaDateString, getDhakaDayOfWeek } from '../src/server/utils/time.ts';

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
 sqlite.prepare('INSERT INTO leave_balances(id,user_id,category_id,year,allocated_days,used_days,pending_days) VALUES(?,?,?,?,?,?,?)').run('ba','emp','annual',year,2.88,1,0);
 sqlite.prepare('INSERT INTO leave_balances(id,user_id,category_id,year,allocated_days,used_days,pending_days) VALUES(?,?,?,?,?,?,?)').run('bc','emp','casual',year,2.05,0,0);
 sqlite.prepare('INSERT INTO leave_balances(id,user_id,category_id,year,allocated_days,used_days,pending_days) VALUES(?,?,?,?,?,?,?)').run('bu','emp','unpaid',year,0,3,0);
 sqlite.exec(fs.readFileSync(new URL('../migrations/'+migrations.find(f=>f.startsWith('0021_')),import.meta.url),'utf8'));
 const db={prepare(sql){let args=[];return {bind(...values){args=values;return this;},async first(){return sqlite.prepare(sql).get(...args)??null;},async all(){return {success:true,results:sqlite.prepare(sql).all(...args)};},async run(){return {success:true,meta:{changes:sqlite.prepare(sql).run(...args).changes}};}}},async batch(items){sqlite.exec('BEGIN');try{const out=[];for(const i of items)out.push(await i.run());sqlite.exec('COMMIT');return out;}catch(e){sqlite.exec('ROLLBACK');throw e;}}};
 const request=(method,url,body={},token='boss',query={})=>handleApiRequest(method,url,query,body,{token},db);
 return {db,sqlite,request};
}
const today=getDhakaDateString();
function offset(n){const d=new Date(today+'T00:00:00Z');d.setUTCDate(d.getUTCDate()+n);return d.toISOString().slice(0,10);}
function workingDates(n=3){const days=[];for(let i=2;i<35&&days.length<n;i++){const date=offset(i);if(!['Friday','Saturday'].includes(getDhakaDayOfWeek(date)))days.push(date);}return days;}
const scheduleRoute='/api/employees/emp/leave-schedule';
const scheme=(effective_from,weekly_holidays=['Friday','Saturday'],work_start_time='09:00',work_end_time='15:00')=>({effective_from,weekly_holidays,work_start_time,work_end_time,grace_period_minutes:10,half_day_hours:3});
const makeLeave=(request,date,category_id='annual',end_date=date)=>request('POST','/api/leaves/requests',{category_id,start_date:date,end_date,reason:'Test pending leave'},'emp');
const sum=(db,date=today)=>getAnnualLeaveSummary(db,'emp',Number(date.slice(0,4)));
const find=(sqlite,date)=>sqlite.prepare('SELECT * FROM leave_requests WHERE start_date=?').get(date);
const saveQuota=(request,date=today,annual_days=20)=>request('PUT','/api/employees/emp/leave-entitlements',{year:Number(date.slice(0,4)),annual_days});
test("schedule saves/readbacks match the selected effective date; today's attendance and policy use active employee hours",async()=>{
 const {db,sqlite,request}=setup();
 const revision=(await request('GET','/api/workforce/revision')).data.revision;
 const now=await request('PUT',scheduleRoute,scheme(today));assert.equal(now.status,200,JSON.stringify(now.data));
 assert.equal(now.data.schedule.scheduledDurationMinutes,360);
 const futureDate=offset(7),future=await request('PUT',scheduleRoute,scheme(futureDate,['Sunday'],'10:00','17:00'));
 assert.equal(future.status,200,JSON.stringify(future.data));
 const detail=await request('GET','/api/employees/emp/leave-management',{},'boss',{schedule_date:futureDate});
 assert.equal(detail.status,200,JSON.stringify(detail.data));
 assert.equal(detail.data.schedule.workStartTime,'10:00');
 assert.equal(detail.data.schedule.effectiveFrom,futureDate);
 assert.equal(detail.data.schedule.scheduledDurationMinutes,420);
 assert.equal(detail.data.activeSchedule.workStartTime,'09:00');
 assert.ok(detail.data.scheduleVersions.some(v=>v.effectiveFrom===futureDate));
 const policy=await request('GET','/api/attendance/policy',{},'emp');
 assert.equal(policy.data.schedule.workStartTime,'09:00');
 const attendance=await request('GET','/api/attendance/today',{},'emp');
 assert.equal(attendance.data.settings.work_start_time,'09:00');
 assert.notEqual((await request('GET','/api/workforce/revision')).data.revision,revision);
 sqlite.close();
});
test('changing weekly off days recalculates pending reservations, leaves approved requests unchanged, and allows cancelling zero days',async()=>{
 const {db,sqlite,request}=setup();
 const dates=workingDates(3),pendingDate=dates[0];
 const approvedDate=dates[2];
 assert.equal((await saveQuota(request,pendingDate)).status,200);
 assert.equal((await makeLeave(request,pendingDate)).status,201);
 assert.equal((await makeLeave(request,approvedDate,'casual')).status,201);
 const approvedId=find(sqlite,approvedDate).id;
 assert.equal((await request('PUT','/api/leaves/requests/'+approvedId+'/action',{status:'approved'})).status,200);
 const initial=await sum(db,pendingDate);
 const newOff=[...new Set(['Friday','Saturday',getDhakaDayOfWeek(pendingDate),getDhakaDayOfWeek(approvedDate)])];
 const saved=await request('PUT',scheduleRoute,scheme(today,newOff));
 assert.equal(saved.status,200,JSON.stringify(saved.data));
 assert.equal(saved.data.recalculated_pending,1);
 assert.equal(find(sqlite,pendingDate).days_count,0);
 assert.equal(find(sqlite,approvedDate).days_count,1);
 const after=await sum(db,pendingDate);assert.equal(after.pending_days,initial.pending_days-1);assert.equal(after.used_days,initial.used_days);
 const denied=await request('PUT','/api/leaves/requests/'+find(sqlite,pendingDate).id+'/action',{status:'approved'});
 assert.equal(denied.status,409);
 const cancel=await request('PUT','/api/leaves/requests/'+find(sqlite,pendingDate).id+'/cancel',{},'emp');assert.equal(cancel.status,200,JSON.stringify(cancel.data));
 assert.equal((await sum(db,pendingDate)).pending_days,after.pending_days);
 sqlite.close();
});
test('new holiday releases pending shared quota; deletion re-reserves it; approval remains untouched',async()=>{
 const {db,sqlite,request}=setup();
 const date=workingDates(1)[0];
 assert.equal((await saveQuota(request,date)).status,200);
 assert.equal((await makeLeave(request,date)).status,201);
 let before=await sum(db,date);
 const holiday=await request('POST','/api/holidays',{name:'Test new holiday',start_date:date,end_date:date,is_full_day:true});
 assert.equal(holiday.status,200,JSON.stringify(holiday.data));assert.equal(holiday.data.recalculated_pending,1);
 assert.equal(find(sqlite,date).days_count,0);assert.equal((await sum(db,date)).remaining_days,before.remaining_days+1);
 const id=sqlite.prepare('SELECT id FROM holidays WHERE date=?').get(date).id;
 const deleted=await request('DELETE','/api/holidays/'+id);
 assert.equal(deleted.status,200,JSON.stringify(deleted.data));assert.equal(find(sqlite,date).days_count,1);
 assert.equal((await sum(db,date)).remaining_days,before.remaining_days);
 sqlite.close();
});
test('a change that would overdraw the pooled allowance rolls back schedule/holiday and all pending deltas',async()=>{
 const {db,sqlite,request}=setup();
 const dates=workingDates(4);
 // Pick consecutive dates with no weekly off between.
 const i=dates.findIndex((date,i)=>i+1<dates.length&&(new Date(dates[i+1])-new Date(date))/86400000===1);
 assert.ok(i>=0);
 const a=dates[i],b=dates[i+1];
 const h=await request('POST','/api/holidays',{name:'Existing holiday',start_date:b,end_date:b,is_full_day:true});assert.equal(h.status,200);
 assert.equal((await saveQuota(request,a)).status,200);
 assert.equal((await makeLeave(request,a,'annual',b)).status,201);
 const current=await sum(db,a);assert.equal((await saveQuota(request,a,current.used_days+current.pending_days)).status,200);
 const holId=sqlite.prepare('SELECT id FROM holidays WHERE date=?').get(b).id;
 const denied=await request('DELETE','/api/holidays/'+holId);
 assert.equal(denied.status,409,JSON.stringify(denied.data));
 assert.equal(find(sqlite,a).days_count,1);
 assert.ok(sqlite.prepare('SELECT id FROM holidays WHERE id=?').get(holId));
 sqlite.close();
});
test('office settings apply before a future personal override and update pending leave without rewriting completed attendance',async()=>{
 const {db,sqlite,request}=setup();
 const date=workingDates(1)[0],future=offset(14);
 assert.equal((await saveQuota(request,date)).status,200);
 assert.equal((await makeLeave(request,date)).status,201);
 assert.equal((await request('PUT',scheduleRoute,scheme(future,['Sunday'],'10:00','17:00'))).status,200);
 const yesterday=offset(-1);
 sqlite.prepare("INSERT INTO attendance_records(id,user_id,attendance_date,in_timestamp,out_timestamp,status,schedule_snapshot) VALUES(?,?,?,?,?,?,?)").run('historic','emp',yesterday,Date.now()-90000000,Date.now()-60000000,'present','{"workStartTime":"11:00","workEndTime":"19:00"}');
 const historic=sqlite.prepare("SELECT * FROM attendance_records WHERE id='historic'").get();
 const before=(await request('GET','/api/settings')).data.settings;
 const newWeekly=[...new Set(['Friday','Saturday',getDhakaDayOfWeek(date)])];
 const updated=await request('PUT','/api/settings',{...before,work_start_time:'08:00',work_end_time:'16:00',weekly_holidays:newWeekly});
 assert.equal(updated.status,200,JSON.stringify(updated.data));
 assert.equal(updated.data.recalculated_pending,1);
 assert.equal(find(sqlite,date).days_count,0);
 const detail=await request('GET','/api/employees/emp/leave-management',{},'boss',{schedule_date:future});
 assert.equal(detail.data.activeSchedule.workStartTime,'08:00');
 assert.equal(detail.data.schedule.workStartTime,'10:00');
 assert.deepEqual(sqlite.prepare("SELECT * FROM attendance_records WHERE id='historic'").get(),historic);
 assert.equal((await request('GET','/api/attendance/today',{},'emp')).data.settings.work_start_time,'08:00');
 sqlite.close();
});

function insertCompleted(sqlite,id,user,date,start,end,extra=0){
 const inStamp=Date.parse(date+'T'+start+':00+06:00'),outStamp=Date.parse(date+'T'+end+':00+06:00');
 sqlite.prepare(`INSERT INTO attendance_records(id,user_id,attendance_date,in_time,out_time,in_timestamp,out_timestamp,in_latitude,out_latitude,in_verified,out_verified,total_duration_minutes,late_minutes,shortfall_minutes,extra_minutes,status,schedule_snapshot)
 VALUES(?,?,?,?,?,?,?,?,?,1,1,?,0,0,?,'present',?)`).run(id,user,date,start,end,inStamp,outStamp,23.7,23.7,(outStamp-inStamp)/60000,extra,JSON.stringify({work_start_time:'11:00',work_end_time:'19:00',scheduled_duration_minutes:480,grace_period_minutes:15,half_day_hours:4}));
 return sqlite.prepare('SELECT * FROM attendance_records WHERE id=?').get(id);
}
const savedOffice=async(request,fields={})=>{
 const settings=(await request('GET','/api/settings')).data.settings;
 return request('PUT','/api/settings',{...settings,...fields});
};
test('backdated office correction survives reload, recalculates completed punches without GPS/time changes, and leaves earlier and custom records unchanged',async()=>{
 const {db,sqlite,request}=setup();
 const {getEmployeeSchedule,getEmployeeScheduleTimeline}=await import('../src/server/utils/workforce.ts');
 const from=offset(-15),priorDate=offset(-16),workDate=offset(-12),overtimeDate=offset(-10),reviewedDate=offset(-9),pendingDate=offset(-8);
 const before=insertCompleted(sqlite,'prior','emp',priorDate,'10:20','18:20');
 const original=insertCompleted(sqlite,'correct','emp',workDate,'10:20','18:20');
 insertCompleted(sqlite,'newOT','emp',overtimeDate,'10:00','19:00');
 insertCompleted(sqlite,'approvedOT','emp',reviewedDate,'10:00','19:20',20);
 insertCompleted(sqlite,'pendingOT','emp',pendingDate,'10:00','19:10',10);
 const addOT=(id,status,minutes,approved)=>sqlite.prepare(`INSERT INTO overtime_requests(id,user_id,attendance_record_id,attendance_date,requested_minutes,approved_minutes,status,submitted_at,created_at,updated_at)
 VALUES(?,?,?,?,?,?,?,?,?,?)`).run('ot_'+id,'emp',id,id==='approvedOT'?reviewedDate:pendingDate,minutes,approved,status,1,1,1);
 addOT('approvedOT','approved',20,20);addOT('pendingOT','pending',10,0);
 const approvedOT=sqlite.prepare("SELECT * FROM overtime_requests WHERE id='ot_approvedOT'").get();
 const own=await request('PUT','/api/employees/hr/leave-schedule',scheme(offset(-20),['Friday','Saturday'],'09:00','15:00'));
 assert.equal(own.status,200,JSON.stringify(own.data));
 const custom=insertCompleted(sqlite,'custom','hr',workDate,'09:15','15:00');
 const approvedDate=workingDates(1)[0];
 assert.equal((await saveQuota(request,approvedDate)).status,200);
 assert.equal((await makeLeave(request,approvedDate)).status,201);
 assert.equal((await request('PUT','/api/leaves/requests/'+find(sqlite,approvedDate).id+'/action',{status:'approved'})).status,200);
 const approved=find(sqlite,approvedDate);
 const initial=await savedOffice(request,{work_start_time:'10:00',work_end_time:'18:30',schedule_effective_from:today});
 assert.equal(initial.status,200,JSON.stringify(initial.data));
 assert.equal((await getEmployeeSchedule(db,'emp',workDate)).workStartTime,'11:00');
 const corrected=await savedOffice(request,{schedule_effective_from:from,recalculate_attendance:true});
 assert.equal(corrected.status,200,JSON.stringify(corrected.data));
 assert.equal(corrected.data.recalculated_attendance,4);assert.equal(corrected.data.reviewed_overtime,1);
 assert.equal(corrected.data.schedule_effective_from,from);
 const result=sqlite.prepare("SELECT * FROM attendance_records WHERE id='correct'").get();
 for(const key of ['in_timestamp','out_timestamp','in_time','out_time','in_latitude','out_latitude','in_verified','out_verified'])assert.equal(result[key],original[key]);
 assert.equal(result.late_minutes,20);assert.equal(result.shortfall_minutes,30);assert.equal(result.extra_minutes,0);assert.equal(result.status,'late');
 assert.equal(JSON.parse(result.schedule_snapshot).work_start_time,'10:00');
 assert.equal(JSON.parse(result.schedule_snapshot).scheduled_duration_minutes,510);
 assert.deepEqual(sqlite.prepare("SELECT * FROM attendance_records WHERE id='prior'").get(),before);
 assert.deepEqual(sqlite.prepare("SELECT * FROM attendance_records WHERE id='custom'").get(),custom);
 assert.deepEqual(find(sqlite,approvedDate),approved);
 assert.deepEqual(sqlite.prepare("SELECT * FROM overtime_requests WHERE id='ot_approvedOT'").get(),approvedOT);
 assert.equal(sqlite.prepare("SELECT requested_minutes FROM overtime_requests WHERE attendance_record_id='newOT'").get().requested_minutes,30);
 assert.equal(sqlite.prepare("SELECT requested_minutes FROM overtime_requests WHERE attendance_record_id='pendingOT'").get().requested_minutes,40);
 assert.equal(sqlite.prepare("SELECT COUNT(*) AS n FROM audit_logs WHERE action='RECALCULATE_ATTENDANCE_SCHEDULE'").get().n,4);
 assert.equal((await getEmployeeSchedule(db,'emp',priorDate)).workStartTime,'11:00');
 assert.equal((await getEmployeeSchedule(db,'emp',workDate)).workStartTime,'10:00');
 assert.equal((await getEmployeeSchedule(db,'emp',today)).workEndTime,'18:30');
 assert.equal((await getEmployeeScheduleTimeline(db,'emp')).effectiveFromFor(today),from);
 const read=await request('GET','/api/settings');assert.equal(read.data.settings.schedule_effective_from,from);
 const unchangedSave=await savedOffice(request,{schedule_effective_from:today,company_name:'New company name'});
 assert.equal(unchangedSave.status,200,JSON.stringify(unchangedSave.data));assert.equal(unchangedSave.data.schedule_effective_from,from);
 assert.equal((await request('GET','/api/settings')).data.settings.schedule_effective_from,from);
 // Retrying the same correction does not recalculate already corrected punches.
 const retry=await savedOffice(request,{schedule_effective_from:from,recalculate_attendance:true});
 assert.equal(retry.status,200,JSON.stringify(retry.data));assert.equal(retry.data.recalculated_attendance,0);
 sqlite.close();
});
test('backdated personal correction overrides later office defaults but preserves a distinct future personal version; HR cannot recalculate completed punches',async()=>{
 const {db,sqlite,request}=setup();
 const {getEmployeeSchedule}=await import('../src/server/utils/workforce.ts');
 const from=offset(-12),date=offset(-10),future=offset(7);
 insertCompleted(sqlite,'personal','emp',date,'10:20','18:20');
 assert.equal((await savedOffice(request,{work_start_time:'12:00',work_end_time:'20:00'})).status,200);
 assert.equal((await request('PUT',scheduleRoute,scheme(future,['Sunday'],'09:00','17:00'))).status,200);
 const denied=await request('PUT',scheduleRoute,{...scheme(from,['Friday','Saturday'],'10:00','18:30'),recalculate_attendance:true},'hr');
 assert.equal(denied.status,403);
 const saved=await request('PUT',scheduleRoute,{...scheme(from,['Friday','Saturday'],'10:00','18:30'),recalculate_attendance:true});
 assert.equal(saved.status,200,JSON.stringify(saved.data));
 assert.equal(saved.data.recalculated_attendance,1);
 assert.equal((await getEmployeeSchedule(db,'emp',date)).workStartTime,'10:00');
 assert.equal((await getEmployeeSchedule(db,'emp',today)).workStartTime,'10:00');
 assert.equal((await getEmployeeSchedule(db,'emp',future)).workStartTime,'09:00');
 assert.equal(sqlite.prepare("SELECT late_minutes FROM attendance_records WHERE id='personal'").get().late_minutes,20);
 assert.equal(sqlite.prepare("SELECT shortfall_minutes FROM attendance_records WHERE id='personal'").get().shortfall_minutes,30);
 sqlite.close();
});
