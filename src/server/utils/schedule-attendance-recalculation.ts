import type { D1DatabaseLike, D1PreparedStatementLike } from '../db/types.ts';
import { calculateExtraMinutes, calculateLateness, getDhakaDateString, getDhakaTimeString } from './time.ts';
import { getHalfDaySchedule } from './workforce.ts';
import type { ScheduleChange } from './pending-leave-recalculation.ts';

type Actor={id:string;name:string};
type Counts={recalculated:number;skipped:number;reviewedOvertime:number};

/** Change only computed attendance values and the policy snapshot. The source
 * punches (including GPS/verification), approved leave and reviewed overtime
 * remain untouched. Statements run atomically with the policy change. */
export async function planScheduleAttendanceRecalculation(db:D1DatabaseLike, args:{
  schedules:Map<string,ScheduleChange>; fromDate:string; today:string; actor:Actor; ip:string;
}):Promise<{statements:D1PreparedStatementLike[];counts:Counts}> {
  const counts:Counts={recalculated:0,skipped:0,reviewedOvertime:0};
  const statements:D1PreparedStatementLike[]=[];
  if(!args.schedules.size||args.fromDate>args.today)return {statements,counts};
  const rows=(await db.prepare(`SELECT a.*,o.id AS overtime_id,o.status AS overtime_status,
    o.requested_minutes AS overtime_requested,o.approved_minutes AS overtime_approved
    FROM attendance_records a LEFT JOIN overtime_requests o ON o.attendance_record_id=a.id
    WHERE a.attendance_date>=? AND a.attendance_date<=? ORDER BY a.attendance_date,a.id`)
    .bind(args.fromDate,args.today).all<Record<string,unknown>>()).results||[];
  const approvedRows=(await db.prepare(`SELECT user_id,start_date,end_date,is_half_day,half_day_type
    FROM leave_requests WHERE status='approved' AND end_date>=? AND start_date<=?`)
    .bind(args.fromDate,args.today).all<{user_id:string;start_date:string;end_date:string;is_half_day:number;half_day_type:string|null}>()).results||[];
  const approvedByUser=new Map<string,typeof approvedRows>();
  for(const row of approvedRows){const list=approvedByUser.get(row.user_id)||[];list.push(row);approvedByUser.set(row.user_id,list);}
  const now=Date.now();
  for(const r of rows){
    const userId=String(r.user_id), date=String(r.attendance_date), change=args.schedules.get(userId);
    if(!change||date<change.effectiveFrom||(change.until&&date>=change.until))continue;
    const inStamp=Number(r.in_timestamp),outStamp=Number(r.out_timestamp);
    if(!r.in_timestamp||!r.out_timestamp||!r.in_time||!r.out_time||
      !Number.isFinite(inStamp)||!Number.isFinite(outStamp)||outStamp<=inStamp||outStamp-inStamp>86400000||
      getDhakaDateString(new Date(inStamp))!==date){counts.skipped++;continue;}
    const schedule=change.schedule;
    let saved:Record<string,unknown>={};
    try{const parsed=JSON.parse(String(r.schedule_snapshot||'{}'));if(parsed&&typeof parsed==='object'&&!Array.isArray(parsed))saved=parsed;}catch{/* old snapshot */}
    const approved=approvedByUser.get(userId)?.find(leave=>leave.start_date<=date&&leave.end_date>=date);
    if(approved&&Number(approved.is_half_day)!==1){counts.skipped++;continue;}
    const halfType=approved?(approved.half_day_type==='second_half'?'second_half':'first_half'):
      saved.half_day_leave_type==='first_half'||saved.half_day_leave_type==='second_half'?saved.half_day_leave_type:null;
    const half=halfType?getHalfDaySchedule(schedule,halfType):null;
    const start=half?.startTime??schedule.workStartTime,end=half?.endTime??schedule.workEndTime,
      duration=half?.scheduledMinutes??schedule.scheduledDurationMinutes;
    const inTime=getDhakaTimeString(new Date(inStamp)),outTime=getDhakaTimeString(new Date(outStamp));
    const total=Math.floor((outStamp-inStamp)/60000);
    const late=calculateLateness(inTime,start,schedule.gracePeriodMinutes);
    const shortfall=Math.max(0,duration-total);
    const extra=getDhakaDateString(new Date(outStamp))!==date?Math.max(0,total-duration):calculateExtraMinutes(outTime,end);
    const status=halfType||total<Math.max(0.5,schedule.halfDayHours)*60?'half_day':late>0?'late':'present';
    const newPolicy={work_start_time:schedule.workStartTime,work_end_time:schedule.workEndTime,
      grace_period_minutes:schedule.gracePeriodMinutes,scheduled_duration_minutes:schedule.scheduledDurationMinutes,
      half_day_hours:schedule.halfDayHours,weekly_holidays:schedule.weeklyHolidays,
      attendance_start_time:start,attendance_end_time:end,attendance_scheduled_duration_minutes:duration,
      half_day_leave_type:halfType};
    const oldComparable=Object.fromEntries(Object.keys(newPolicy).map(key=>[key,saved[key]]));
    if(JSON.stringify(oldComparable)===JSON.stringify(newPolicy)&&Number(r.late_minutes)===late&&
      Number(r.shortfall_minutes)===shortfall&&Number(r.extra_minutes)===extra&&
      Number(r.total_duration_minutes)===total&&r.status===status)continue;
    const id=String(r.id),token=crypto.randomUUID();
    const snapshot=JSON.stringify({...saved,...newPolicy,schedule_recalculated_at:now,schedule_recalculation_id:token});
    statements.push(db.prepare(`UPDATE attendance_records SET total_duration_minutes=?,late_minutes=?,shortfall_minutes=?,
      extra_minutes=?,status=?,schedule_snapshot=?,updated_at=? WHERE id=? AND in_timestamp=? AND out_timestamp=?
      AND updated_at=? AND COALESCE(schedule_snapshot,'')=?`)
      .bind(total,late,shortfall,extra,status,snapshot,now,id,inStamp,outStamp,r.updated_at,String(r.schedule_snapshot||'')));
    // Conditional ledger/audit statements cannot act on a concurrently corrected punch.
    const exists='EXISTS(SELECT 1 FROM attendance_records WHERE id=? AND schedule_snapshot=?)';
    const reviewed=Boolean(r.overtime_id&&r.overtime_status!=='pending');
    if(reviewed&&Number(r.overtime_requested)!==extra)counts.reviewedOvertime++;
    if(!reviewed&&extra>0){
      statements.push(db.prepare(`INSERT INTO overtime_requests(id,user_id,attendance_record_id,attendance_date,requested_minutes,approved_minutes,reason,status,submitted_at,created_at,updated_at)
        SELECT ?,?,?,?,?,0,'Recalculated after effective-dated schedule correction.','pending',?,?,?
        WHERE ${exists}
        ON CONFLICT(attendance_record_id) DO UPDATE SET requested_minutes=excluded.requested_minutes,updated_at=excluded.updated_at
        WHERE overtime_requests.status='pending'`)
        .bind('ot_'+crypto.randomUUID(),userId,id,date,extra,now,now,now,id,snapshot));
    }else if(!reviewed&&r.overtime_id&&extra===0){
      statements.push(db.prepare(`UPDATE overtime_requests SET status='cancelled',approved_minutes=0,
        action_reason='No overtime remains after schedule correction.',updated_at=? WHERE attendance_record_id=?
        AND status='pending' AND ${exists}`).bind(now,id,id,snapshot));
    }
    statements.push(db.prepare(`INSERT INTO audit_logs(id,user_id,user_name,action,resource_type,resource_id,details,ip_address,timestamp)
      SELECT ?,?,?, 'RECALCULATE_ATTENDANCE_SCHEDULE','attendance',?,?,?,? WHERE ${exists}`)
      .bind('aud_'+crypto.randomUUID(),args.actor.id,args.actor.name,id,JSON.stringify({
        date,userId,effectiveFrom:change.effectiveFrom,originalInTimestamp:inStamp,originalOutTimestamp:outStamp,
        previous:{late:r.late_minutes,shortfall:r.shortfall_minutes,extra:r.extra_minutes,total:r.total_duration_minutes,status:r.status,schedule_snapshot:r.schedule_snapshot},
        updated:{late,shortfall,extra,total,status,schedule:newPolicy},
        reviewedOvertimePreserved:reviewed
      }),args.ip,now,id,snapshot));
    counts.recalculated++;
  }
  return {statements,counts};
}
