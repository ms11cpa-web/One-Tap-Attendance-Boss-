import type { D1DatabaseLike } from '../db/types.ts';
import { calculateLateness, calculateExtraMinutes } from './time.ts';
import { getHalfDaySchedule } from './workforce.ts';
import type { UserSession } from '../routes/api-handler.ts';

export interface ManualAttendanceInput {
  inTime: string;
  outTime: string | null;
  reason: string;
}

const VALID_CLOCK = /^(?:[01]\d|2[0-3]):[0-5]\d$/;
const VALID_DATE = /^\d{4}-\d{2}-\d{2}$/;
const dhakaTimestamp = (date: string, time: string) => Date.parse(`${date}T${time}:00+06:00`);

export function validateAttendanceAdjustment(date: string, today: string, input: ManualAttendanceInput, requireReason = true): string | null {
  if (!VALID_DATE.test(date) || Number.isNaN(Date.parse(date)) || new Date(`${date}T00:00:00Z`).toISOString().slice(0,10) !== date || date > today)
    return 'Select a valid attendance date, not in the future.';
  if (!VALID_CLOCK.test(input.inTime)) return 'A valid IN time (HH:mm) is required.';
  if (input.outTime !== null && (!VALID_CLOCK.test(input.outTime) || input.outTime === input.inTime))
    return 'OUT time must be valid and different from IN.';
  if (requireReason && (input.reason.trim().length < 10 || input.reason.length > 2000))
    return 'Provide a reason between 10 and 2000 characters.';
  const inStamp = dhakaTimestamp(date,input.inTime);
  const outStamp = input.outTime ? dhakaTimestamp(date,input.outTime)+(input.outTime < input.inTime ? 86_400_000:0) : null;
  if (!Number.isFinite(inStamp) || (outStamp !== null && (outStamp-inStamp<=0 || outStamp-inStamp > 24*3600_000)))
    return 'The attendance times must form a valid shift no longer than 24 hours.';
  return null;
}

export async function applyManualAttendanceUpdate(db: D1DatabaseLike, args: {
  targetUserId:string; date:string; input:ManualAttendanceInput; actor:UserSession; ip:string;
  scheduledStart:string; scheduledEnd:string; graceMinutes:number; scheduledMinutes:number; halfDayHours:number; weeklyHolidays:string[]; workMode?:string;
}): Promise<string> {
  const {targetUserId,date,input,actor,ip,scheduledStart,scheduledEnd,graceMinutes,scheduledMinutes,halfDayHours,weeklyHolidays}=args;
  const existing = await db.prepare('SELECT * FROM attendance_records WHERE user_id=? AND attendance_date=?')
    .bind(targetUserId,date).first<Record<string,unknown>>();
  const now = Date.now();
  let savedSchedule:Record<string,unknown>={};
  try{savedSchedule=JSON.parse(String(existing?.schedule_snapshot||'{}'));}catch{savedSchedule={};}
  const baseSchedule={weeklyHolidays,workStartTime:String(savedSchedule.work_start_time||scheduledStart),workEndTime:String(savedSchedule.work_end_time||scheduledEnd),
    gracePeriodMinutes:Number(savedSchedule.grace_period_minutes??graceMinutes),scheduledDurationMinutes:Number(savedSchedule.scheduled_duration_minutes??scheduledMinutes),
    halfDayHours:Number(savedSchedule.half_day_hours??halfDayHours)};
  const approvedHalfDay=await db.prepare(`SELECT half_day_type FROM leave_requests WHERE user_id=? AND status='approved' AND is_half_day=1
    AND start_date<=? AND end_date>=? LIMIT 1`).bind(targetUserId,date,date).first<{half_day_type?:'first_half'|'second_half'|null}>();
  const halfWindow=approvedHalfDay?getHalfDaySchedule(baseSchedule,approvedHalfDay.half_day_type==='second_half'?'second_half':'first_half'):null;
  const effectiveStart=String(savedSchedule.attendance_start_time||halfWindow?.startTime||baseSchedule.workStartTime);
  const effectiveEnd=String(savedSchedule.attendance_end_time||halfWindow?.endTime||baseSchedule.workEndTime);
  const effectiveGrace=baseSchedule.gracePeriodMinutes;
  const effectiveScheduled=Number(savedSchedule.attendance_scheduled_duration_minutes??halfWindow?.scheduledMinutes??baseSchedule.scheduledDurationMinutes);
  const effectiveHalfDayHours=baseSchedule.halfDayHours;
  const snapshot=JSON.stringify({...savedSchedule,work_start_time:baseSchedule.workStartTime,work_end_time:baseSchedule.workEndTime,grace_period_minutes:effectiveGrace,
    scheduled_duration_minutes:baseSchedule.scheduledDurationMinutes,half_day_hours:effectiveHalfDayHours,weekly_holidays:weeklyHolidays,
    attendance_start_time:effectiveStart,attendance_end_time:effectiveEnd,attendance_scheduled_duration_minutes:effectiveScheduled,
    half_day_leave_type:approvedHalfDay?String(approvedHalfDay.half_day_type||'first_half'):null});
  const inTimestamp=dhakaTimestamp(date,input.inTime);
  const outTimestamp=input.outTime ? dhakaTimestamp(date,input.outTime)+(input.outTime<input.inTime?86_400_000:0):null;
  const minutes=outTimestamp===null ? 0 : Math.floor((outTimestamp-inTimestamp)/60_000);
  const late=calculateLateness(input.inTime,effectiveStart,effectiveGrace);
  const extra=outTimestamp===null ? 0 : (input.outTime! < input.inTime
    ? Math.max(0,minutes-effectiveScheduled) : calculateExtraMinutes(input.outTime!,effectiveEnd));
  const shortfall=outTimestamp===null ? 0 : Math.max(0,effectiveScheduled-minutes);
  const status=outTimestamp===null?'missing_out':approvedHalfDay||minutes<effectiveHalfDayHours*60?'half_day':late>0?'late':'present';
  const recordId=existing ? String(existing.id) : 'att_'+targetUserId+'_'+date.replace(/-/g,'');
  const workMode=String(existing?.work_mode||args.workMode||'office');
  const previous = existing ? {
    in_time:existing.in_time, out_time:existing.out_time,
    in_timestamp:existing.in_timestamp, out_timestamp:existing.out_timestamp,
    status:existing.status
  } : null;
  const note={date,targetUserId,reason:input.reason,previous,updated:{in_time:input.inTime,out_time:input.outTime,status}};
  const statements = existing ? [
    db.prepare(`UPDATE attendance_records SET in_time=?,out_time=?,in_timestamp=?,out_timestamp=?,schedule_snapshot=?,
      in_verified=0,out_verified=0,in_latitude=NULL,in_longitude=NULL,out_latitude=NULL,out_longitude=NULL,
      in_accuracy_meters=NULL,out_accuracy_meters=NULL,in_distance_meters=NULL,out_distance_meters=NULL,
      total_duration_minutes=?,late_minutes=?,extra_minutes=?,shortfall_minutes=?,status=?,updated_at=? WHERE id=?`)
      .bind(input.inTime,input.outTime,inTimestamp,outTimestamp,snapshot,minutes,late,extra,shortfall,status,now,recordId)
  ] : [
    db.prepare(`INSERT INTO attendance_records
      (id,user_id,attendance_date,work_mode,in_time,out_time,in_timestamp,out_timestamp,schedule_snapshot,
      in_verified,out_verified,total_duration_minutes,late_minutes,extra_minutes,shortfall_minutes,status,created_at,updated_at)
      VALUES(?,?,?,?,?,?,?,?,?,0,0,?,?,?,?,?,?,?)`)
      .bind(recordId,targetUserId,date,workMode,input.inTime,input.outTime,inTimestamp,outTimestamp,snapshot,minutes,late,extra,shortfall,status,now,now)
  ];
  statements.push(extra>0
    ? db.prepare(`INSERT INTO overtime_requests(id,user_id,attendance_record_id,attendance_date,requested_minutes,approved_minutes,reason,status,reviewed_by,action_reason,submitted_at,reviewed_at,created_at,updated_at)
        VALUES(?,?,?,?,?,?,?,'approved',?,?,?,?,?,?) ON CONFLICT(attendance_record_id) DO UPDATE SET requested_minutes=excluded.requested_minutes,approved_minutes=excluded.approved_minutes,
        status='approved',reviewed_by=excluded.reviewed_by,action_reason=excluded.action_reason,reviewed_at=excluded.reviewed_at,updated_at=excluded.updated_at`)
        .bind('ot_'+crypto.randomUUID(),targetUserId,recordId,date,extra,extra,'Super Admin direct attendance adjustment.',actor.name,'Approved by Super Admin during the audited attendance adjustment.',now,now,now,now)
    : db.prepare("UPDATE overtime_requests SET status='cancelled',approved_minutes=0,action_reason='Super Admin adjustment removed calculated overtime.',updated_at=? WHERE attendance_record_id=? AND status IN ('pending','approved')")
        .bind(now,recordId));
  statements.push(db.prepare(`INSERT INTO audit_logs
    (id,user_id,user_name,action,resource_type,resource_id,details,ip_address,timestamp)
    VALUES(?,?,?,?,?,?,?,?,?)`)
    .bind('aud_'+crypto.randomUUID(),actor.id,actor.name,'SUPER_ADMIN_ATTENDANCE_ADJUST','attendance',recordId,JSON.stringify(note),ip,now));
  await db.batch(statements);
  return recordId;
}
