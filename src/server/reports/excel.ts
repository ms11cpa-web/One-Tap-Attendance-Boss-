import * as XLSX from 'xlsx';
import type { D1DatabaseLike } from '../db/types.ts';
import { formatMinutesToHumanDuration, formatTime12FromHHMM, getDhakaDateString, getDhakaDayOfWeek } from '../utils/time.ts';
import { calculateLeaveBreakdown, dateRange, ensureLeaveBalances, getEmployeeScheduleTimeline, getLeavePolicy, getHolidaysInRange } from '../utils/workforce.ts';

interface ExportFilterParams { startDate?: string; endDate?: string; team?: string; userId?: string; status?: string; }

export async function generateBossExcelWorkbook(db: D1DatabaseLike, filters: ExportFilterParams): Promise<Uint8Array> {
  const today=getDhakaDateString();
  const startDate=filters.startDate||`${today.slice(0,7)}-01`;
  const endDate=filters.endDate||today;
  if(!/^\d{4}-\d{2}-\d{2}$/.test(startDate)||!/^\d{4}-\d{2}-\d{2}$/.test(endDate)||startDate>endDate)
    throw new Error('Select a valid report date range.');
  const reportDates=dateRange(startDate,endDate);
  if(!reportDates.length||reportDates.length>366)throw new Error('Reports are limited to a maximum of 366 calendar days.');

  const wb=XLSX.utils.book_new();
  let employeeSql='SELECT id,employee_id,name,email,role,team,designation,status,joining_date,employment_end_date FROM users WHERE 1=1';
  const employeeParams:unknown[]=[];
  if(filters.userId){employeeSql+=' AND id=?';employeeParams.push(filters.userId);}
  if(filters.team){employeeSql+=' AND team=?';employeeParams.push(filters.team);}
  employeeSql+=' ORDER BY employee_id COLLATE NOCASE';
  const usersRes=await db.prepare(employeeSql).bind(...employeeParams).all<Record<string,unknown>>();
  const users=(usersRes.results||[]).sort((a,b)=>String(a.employee_id).localeCompare(String(b.employee_id),'en',{numeric:true,sensitivity:'base'}));
  const userMap=new Map(users.map(u=>[String(u.id),u]));
  const visibleIds=new Set(users.map(u=>String(u.id)));
  const settings=await db.prepare("SELECT work_start_time,work_end_time,weekly_holidays FROM office_settings WHERE id='default'")
    .first<{work_start_time:string;work_end_time:string;weekly_holidays:string}>();
  const policy=await getLeavePolicy(db);
  const holidayRows=(await db.prepare('SELECT * FROM holidays WHERE date<=? AND COALESCE(end_date,date)>=? ORDER BY date ASC')
    .bind(endDate,startDate).all<Record<string,unknown>>()).results||[];
  const holidayCalc=await getHolidaysInRange(db,startDate,endDate);
  const scheduleTimelineMap=new Map<string,Awaited<ReturnType<typeof getEmployeeScheduleTimeline>>>();
  const currentYear=Number(today.slice(0,4));
  for(const u of users){
    scheduleTimelineMap.set(String(u.id),await getEmployeeScheduleTimeline(db,String(u.id)));
    for(let year=Number(startDate.slice(0,4));year<=Number(endDate.slice(0,4));year++)if(year>=currentYear)await ensureLeaveBalances(db,String(u.id),year,String(u.joining_date));
  }

  const attParams:unknown[]=[startDate,endDate];
  let attQuery='SELECT * FROM attendance_records WHERE attendance_date>=? AND attendance_date<=?';
  if(filters.userId){attQuery+=' AND user_id=?';attParams.push(filters.userId);}
  attQuery+=' ORDER BY attendance_date DESC,in_time ASC';
  const attendanceRecords=((await db.prepare(attQuery).bind(...attParams).all<Record<string,unknown>>()).results||[])
    .filter(r=>visibleIds.has(String(r.user_id)));
  const dailyAttendanceRecords=filters.status?attendanceRecords.filter(r=>String(r.status)===filters.status):attendanceRecords;

  let leaveQuery=`SELECT lr.*,u.employee_id,u.name AS employee_name,u.team,lc.name AS leave_type_name,lc.requires_balance
    FROM leave_requests lr JOIN users u ON lr.user_id=u.id JOIN leave_categories lc ON lr.category_id=lc.id
    WHERE lr.end_date>=? AND lr.start_date<=?`;
  const leaveParams:unknown[]=[startDate,endDate];
  if(filters.userId){leaveQuery+=' AND lr.user_id=?';leaveParams.push(filters.userId);}
  if(filters.team){leaveQuery+=' AND u.team=?';leaveParams.push(filters.team);}
  leaveQuery+=' ORDER BY lr.created_at DESC';
  const leaveRecords=((await db.prepare(leaveQuery).bind(...leaveParams).all<Record<string,unknown>>()).results||[])
    .filter(r=>visibleIds.has(String(r.user_id)));

  let remoteQuery=`SELECT rr.*,u.employee_id,u.name AS employee_name,u.team FROM remote_requests rr JOIN users u ON rr.user_id=u.id
    WHERE rr.request_date>=? AND rr.request_date<=?`;
  const remoteParams:unknown[]=[startDate,endDate];
  if(filters.userId){remoteQuery+=' AND rr.user_id=?';remoteParams.push(filters.userId);}
  if(filters.team){remoteQuery+=' AND u.team=?';remoteParams.push(filters.team);}
  remoteQuery+=' ORDER BY rr.request_date DESC';
  const remoteRecords=((await db.prepare(remoteQuery).bind(...remoteParams).all<Record<string,unknown>>()).results||[]).filter(r=>visibleIds.has(String(r.user_id)));
  const approvedHalfDayLeaveKeys=new Set(leaveRecords.filter(r=>r.status==='approved'&&Number(r.is_half_day)===1&&String(r.start_date)===String(r.end_date)).map(r=>`${r.user_id}|${r.start_date}`));

  let correctionQuery=`SELECT ac.*,u.employee_id,u.name AS employee_name,u.team FROM attendance_corrections ac JOIN users u ON ac.user_id=u.id
    WHERE ac.attendance_date>=? AND ac.attendance_date<=?`;
  const correctionParams:unknown[]=[startDate,endDate];
  if(filters.userId){correctionQuery+=' AND ac.user_id=?';correctionParams.push(filters.userId);}
  if(filters.team){correctionQuery+=' AND u.team=?';correctionParams.push(filters.team);}
  correctionQuery+=' ORDER BY ac.attendance_date DESC';
  const correctionRecords=((await db.prepare(correctionQuery).bind(...correctionParams).all<Record<string,unknown>>()).results||[]).filter(r=>visibleIds.has(String(r.user_id)));

  let overtimeQuery=`SELECT o.*,u.employee_id,u.name AS employee_name,u.team FROM overtime_requests o JOIN users u ON o.user_id=u.id WHERE o.attendance_date>=? AND o.attendance_date<=?`;
  const overtimeParams:unknown[]=[startDate,endDate];
  if(filters.userId){overtimeQuery+=' AND o.user_id=?';overtimeParams.push(filters.userId);}
  if(filters.team){overtimeQuery+=' AND u.team=?';overtimeParams.push(filters.team);}
  overtimeQuery+=' ORDER BY o.attendance_date DESC';
  const overtimeRequests=((await db.prepare(overtimeQuery).bind(...overtimeParams).all<Record<string,unknown>>()).results||[]).filter(r=>visibleIds.has(String(r.user_id)));
  const overtimeByAttendance=new Map(overtimeRequests.map(row=>[String(row.attendance_record_id),row]));

  // Daily attendance uses the schedule captured at clock-in, not today's office policy.
  const dailyRows=dailyAttendanceRecords.map(rec=>{
    const employee=userMap.get(String(rec.user_id));
    let snapshot:Record<string,unknown>={};
    try{snapshot=JSON.parse(String(rec.schedule_snapshot||'{}'));}catch{snapshot={};}
    const schedule=scheduleTimelineMap.get(String(rec.user_id))?.forDate(String(rec.attendance_date));
    const scheduledStart=String(snapshot.attendance_start_time||snapshot.work_start_time||schedule?.workStartTime||settings?.work_start_time||'11:00');
    const scheduledEnd=String(snapshot.attendance_end_time||snapshot.work_end_time||schedule?.workEndTime||settings?.work_end_time||'19:00');
    const hasHalfDayLeave=approvedHalfDayLeaveKeys.has(`${rec.user_id}|${rec.attendance_date}`);
    const gps=rec.work_mode==='office'?(rec.in_verified?`Verified (${rec.in_distance_meters||0}m)`:'Failed geofence'):'N/A (Remote)';
    return {
      'Date':rec.attendance_date,'Employee ID':employee?.employee_id||rec.user_id,'Employee Name':employee?.name||'Unknown','Department':employee?.team||'General',
      'Work Mode':String(rec.work_mode).toUpperCase(),'Status':hasHalfDayLeave?'HALF_DAY LEAVE + ATTENDANCE':String(rec.status).toUpperCase(),
      'Scheduled IN':formatTime12FromHHMM(scheduledStart),'Scheduled OUT':formatTime12FromHHMM(scheduledEnd),
      'Actual IN':formatTime12FromHHMM(rec.in_time as string),'Actual OUT':formatTime12FromHHMM(rec.out_time as string),
      'Total Elapsed':formatMinutesToHumanDuration(Number(rec.total_duration_minutes)||0),'Late Minutes':Number(rec.late_minutes)||0,
      'Calculated Extra Minutes':Number(rec.extra_minutes)||0,'Approved Overtime Minutes':Number(overtimeByAttendance.get(String(rec.id))?.approved_minutes||0),
      'Overtime Approval Status':String(overtimeByAttendance.get(String(rec.id))?.status||'not_requested'),'Shortfall Minutes':Number(rec.shortfall_minutes)||0,'GPS Verification':gps,
    };
  });
  const wsDaily=XLSX.utils.json_to_sheet(dailyRows);
  wsDaily['!cols']=[{wch:12},{wch:14},{wch:22},{wch:20},{wch:12},{wch:14},{wch:14},{wch:14},{wch:14},{wch:14},{wch:18},{wch:16},{wch:18},{wch:14},{wch:16},{wch:22}];
  XLSX.utils.book_append_sheet(wb,wsDaily,'Daily Attendance');

  // Period summary: only scheduled working days enter the absence denominator.
  const summaryRows:Record<string,unknown>[]=[];
  for(const u of users){
    const id=String(u.id);const scheduleTimeline=scheduleTimelineMap.get(id)!;
    const employmentStart=String(u.joining_date||'0000-01-01');
    const employmentEnd=u.employment_end_date?String(u.employment_end_date):(u.status==='inactive'?today:'9999-12-31');
    const employedDates=reportDates.filter(date=>date>=employmentStart&&date<=employmentEnd);
    const scheduledDayUnits=employedDates.flatMap(date=>{
      const weeklyOff=scheduleTimeline.forDate(date).weeklyHolidays.includes(getDhakaDayOfWeek(date));
      const companyHoliday=holidayRows.find(h=>date>=String(h.date)&&date<=String(h.end_date||h.date));
      if(weeklyOff||(companyHoliday&&Number(companyHoliday.is_full_day??1)===1))return [];
      return [{date,days:companyHoliday&&Number(companyHoliday.is_full_day??1)===0?0.5:1}];
    });
    const scheduledDates=scheduledDayUnits.map(item=>item.date);
    const scheduledWorkdayUnits=scheduledDayUnits.reduce((sum,item)=>sum+item.days,0);
    const employeeAttendance=attendanceRecords.filter(r=>String(r.user_id)===id);
    const employeeLeaves=leaveRecords.filter(r=>String(r.user_id)===id&&r.status==='approved');
    const halfDayLeaveDates=new Set(employeeLeaves.filter(r=>Number(r.is_half_day)===1&&String(r.start_date)===String(r.end_date)).map(r=>String(r.start_date)));
    const attendanceOnScheduled=employeeAttendance.filter(r=>scheduledDates.includes(String(r.attendance_date)));
    const attendanceUnits=attendanceOnScheduled.reduce((sum,r)=>sum+(halfDayLeaveDates.has(String(r.attendance_date))||r.status==='half_day'?0.5:1),0);
    let leaveDays=0;
    for(const leave of employeeLeaves){
      const clippedStart=String(leave.start_date)>startDate?String(leave.start_date):startDate;
      const clippedEnd=String(leave.end_date)<endDate?String(leave.end_date):endDate;
      if(clippedStart>clippedEnd)continue;
      try{
        let snapshot:Record<string,unknown>={};
        try{snapshot=JSON.parse(String(leave.calculation_snapshot||'{}'));}catch{snapshot={};}
        const savedDates=Array.isArray(snapshot.chargeableDates)?snapshot.chargeableDates as Array<{date?:string;days?:number}>:null;
        if(savedDates){
          leaveDays+=savedDates.filter(item=>String(item.date)>=clippedStart&&String(item.date)<=clippedEnd).reduce((sum,item)=>sum+(Number(item.days)||0),0);
        }else if(clippedStart===String(leave.start_date)&&clippedEnd===String(leave.end_date)){
          let legacyBreakdown:Record<string,number>={};try{legacyBreakdown=JSON.parse(String(leave.days_by_year||'{}'));}catch{legacyBreakdown={};}
          leaveDays+=Object.values(legacyBreakdown).reduce((sum,n)=>sum+(Number(n)||0),0)||Number(leave.days_count)||0;
        }else{
          const breakdown=calculateLeaveBreakdown({startDate:clippedStart,endDate:clippedEnd,isHalfDay:Number(leave.is_half_day)===1,
            weeklyHolidays:scheduleTimeline.forDate(clippedStart).weeklyHolidays,weeklyHolidaysForDate:date=>scheduleTimeline.forDate(date).weeklyHolidays,holidays:holidayCalc,excludeWeeklyHolidays:policy.excludeWeeklyHolidays,excludePublicHolidays:policy.excludePublicHolidays});
          leaveDays+=Object.values(breakdown).reduce((sum,n)=>sum+n,0);
        }
      }catch{/* A range containing only non-chargeable days contributes zero. */}
    }
    const officeDays=attendanceOnScheduled.filter(r=>r.work_mode==='office').reduce((sum,r)=>sum+(halfDayLeaveDates.has(String(r.attendance_date))||r.status==='half_day'?0.5:1),0);
    const remoteDays=attendanceOnScheduled.filter(r=>r.work_mode==='remote').reduce((sum,r)=>sum+(halfDayLeaveDates.has(String(r.attendance_date))||r.status==='half_day'?0.5:1),0);
    const absentDays=Math.max(0,scheduledWorkdayUnits-attendanceUnits-leaveDays);
    const calculatedExtra=employeeAttendance.reduce((sum,r)=>sum+(Number(r.extra_minutes)||0),0);
    const approvedOvertime=employeeAttendance.reduce((sum,r)=>sum+Number(overtimeByAttendance.get(String(r.id))?.approved_minutes||0),0);
    summaryRows.push({
      'Employee ID':u.employee_id,'Employee Name':u.name,'Department':u.team,'Employment Status':u.status,
      'Scheduled Workdays':Number(scheduledWorkdayUnits.toFixed(2)),'Office Attendance Days':officeDays,'Remote Attendance Days':remoteDays,
      'Approved Leave Days':Number(leaveDays.toFixed(2)),'Unexcused Absence Days':Number(absentDays.toFixed(2)),
      'Attendance Half Days':employeeAttendance.filter(r=>r.status==='half_day').length,
      'Late Days':employeeAttendance.filter(r=>Number(r.late_minutes)>0).length,
      'Late Minutes':employeeAttendance.reduce((sum,r)=>sum+(Number(r.late_minutes)||0),0),
      'Calculated Extra Minutes':calculatedExtra,'Approved Overtime Minutes':approvedOvertime,
      'Missing OUT':employeeAttendance.filter(r=>r.in_time&&!r.out_time).length,
      'Total Attendance Time':formatMinutesToHumanDuration(employeeAttendance.reduce((sum,r)=>sum+(Number(r.total_duration_minutes)||0),0)),
    });
  }
  const wsSummary=XLSX.utils.json_to_sheet(summaryRows);
  wsSummary['!cols']=[{wch:14},{wch:22},{wch:20},{wch:14},{wch:16},{wch:18},{wch:18},{wch:18},{wch:20},{wch:18},{wch:12},{wch:14},{wch:18},{wch:18},{wch:14},{wch:22}];
  XLSX.utils.book_append_sheet(wb,wsSummary,'Period Summary');

  const leaveRows=leaveRecords.map(r=>({
    'Employee ID':r.employee_id,'Employee Name':r.employee_name,'Department':r.team,'Leave Category':r.leave_type_name,
    'Start Date':r.start_date,'End Date':r.end_date,'Requested Days':r.days_count,'Days by Year':r.days_by_year||'',
    'Half Day':Number(r.is_half_day)?String(r.half_day_type||'Yes'):'No','Reason':r.reason||'None provided',
    'Status':String(r.status).toUpperCase(),'Source':r.source||'employee_request','Approved By':r.approved_by||'Pending','Decision Reason':r.action_reason||'',
  }));
  XLSX.utils.book_append_sheet(wb,XLSX.utils.json_to_sheet(leaveRows),'Leave Requests');

  const remoteRows=remoteRecords.map(r=>({'Employee ID':r.employee_id,'Employee Name':r.employee_name,'Department':r.team,'Date':r.request_date,
    'Reason':r.reason||'None provided','Status':String(r.status).toUpperCase(),'Approved By':r.approved_by||'Pending','Decision Reason':r.action_reason||''}));
  XLSX.utils.book_append_sheet(wb,XLSX.utils.json_to_sheet(remoteRows),'Remote Work');

  const correctionRows=correctionRecords.map(r=>({'Employee ID':r.employee_id,'Employee Name':r.employee_name,'Department':r.team,'Date':r.attendance_date,
    'Correction Type':r.correction_type,'Requested IN':formatTime12FromHHMM(r.requested_in_time as string),'Requested OUT':formatTime12FromHHMM(r.requested_out_time as string),
    'Explanation':r.explanation,'Status':String(r.status).toUpperCase(),'Approved By':r.approved_by||'Pending','Decision Reason':r.action_reason||''}));
  XLSX.utils.book_append_sheet(wb,XLSX.utils.json_to_sheet(correctionRows),'Corrections');

  const holRows=holidayRows.map(h=>({'Holiday Name':h.name,'Start Date':h.date,'End Date':h.end_date||h.date,'Category':h.description||'Company Holiday',
    'Full Day':Number(h.is_full_day??1)===1?'Yes':'No — half day'}));
  XLSX.utils.book_append_sheet(wb,XLSX.utils.json_to_sheet(holRows),'Holiday Calendar');

  // One authoritative annual allocation per employee/year, with category usage
  // available separately. Apply the same employee/team scope to both sheets.
  let balanceSql=`SELECT p.*,u.employee_id,u.name AS employee_name,u.team FROM employee_annual_leave_summary p
    JOIN users u ON u.id=p.user_id WHERE p.year BETWEEN ? AND ?`;
  const balanceParams:unknown[]=[Number(startDate.slice(0,4)),Number(endDate.slice(0,4))];
  if(filters.userId){balanceSql+=' AND p.user_id=?';balanceParams.push(filters.userId);}
  if(filters.team){balanceSql+=' AND u.team=?';balanceParams.push(filters.team);}
  balanceSql+=' ORDER BY u.employee_id,p.year';
  const balances=(await db.prepare(balanceSql).bind(...balanceParams).all<Record<string,unknown>>()).results||[];
  const balanceRows=balances.filter(r=>visibleIds.has(String(r.user_id))).map(r=>({
    'Employee ID':r.employee_id,'Employee Name':r.employee_name,'Department':r.team,'Leave Year':r.year,
    'Total Allocated':r.allocated_days,'Paid Leave Taken':r.used_days,'Paid Leave Pending':r.pending_days,'Available':r.remaining_days,'Unpaid Leave Taken':r.unpaid_used_days,
  }));
  XLSX.utils.book_append_sheet(wb,XLSX.utils.json_to_sheet(balanceRows),'Leave Balances');

  let usageSql=`SELECT lb.user_id,lb.year,lb.used_days,lb.pending_days,lc.name AS category_name,lc.requires_balance,u.employee_id,u.name AS employee_name,u.team
    FROM leave_balances lb JOIN leave_categories lc ON lc.id=lb.category_id JOIN users u ON u.id=lb.user_id WHERE lb.year BETWEEN ? AND ?`;
  const usageParams:unknown[]=[Number(startDate.slice(0,4)),Number(endDate.slice(0,4))];
  if(filters.userId){usageSql+=' AND lb.user_id=?';usageParams.push(filters.userId);}
  if(filters.team){usageSql+=' AND u.team=?';usageParams.push(filters.team);}
  const usage=(await db.prepare(usageSql).bind(...usageParams).all<Record<string,unknown>>()).results||[];
  XLSX.utils.book_append_sheet(wb,XLSX.utils.json_to_sheet(usage.filter(r=>visibleIds.has(String(r.user_id))).map(r=>({
    'Employee ID':r.employee_id,'Employee Name':r.employee_name,'Department':r.team,'Leave Year':r.year,'Leave Category':r.category_name,
    'Uses Shared Allowance':Number(r.requires_balance)===1?'Yes':'No','Taken':r.used_days,'Pending':r.pending_days,
  }))),'Leave Category Usage');

  let ledgerSql=`SELECT lt.*,lc.name AS category_name,u.employee_id,u.name AS employee_name,u.team FROM leave_transactions lt
    JOIN leave_categories lc ON lc.id=lt.category_id JOIN users u ON u.id=lt.user_id WHERE lt.year BETWEEN ? AND ?`;
  const ledgerParams:unknown[]=[Number(startDate.slice(0,4)),Number(endDate.slice(0,4))];
  if(filters.userId){ledgerSql+=' AND lt.user_id=?';ledgerParams.push(filters.userId);}
  if(filters.team){ledgerSql+=' AND u.team=?';ledgerParams.push(filters.team);}
  ledgerSql+=' ORDER BY lt.created_at DESC';
  const ledger=(await db.prepare(ledgerSql).bind(...ledgerParams).all<Record<string,unknown>>()).results||[];
  const ledgerRows=ledger.filter(r=>visibleIds.has(String(r.user_id))).map(r=>({
    'Employee ID':r.employee_id,'Employee Name':r.employee_name,'Department':r.team,'Year':r.year,'Category':r.category_name,
    'Transaction':r.transaction_type,'Days Delta':r.days_delta,'Reference':r.reference_id,'Reason':r.reason,
    'Recorded By':r.created_by,'Recorded At':new Date(Number(r.created_at)).toISOString(),
  }));
  XLSX.utils.book_append_sheet(wb,XLSX.utils.json_to_sheet(ledgerRows),'Leave Transactions');

  const overtimeRows=overtimeRequests.map(o=>({
    'Date':o.attendance_date,'Employee ID':o.employee_id,'Employee Name':o.employee_name,'Department':o.team,
    'Requested Minutes':o.requested_minutes,'Approved Minutes':o.approved_minutes,'Status':o.status,'Reason':o.reason,
    'Reviewed By':o.reviewed_by||'','Review Reason':o.action_reason||'',
    'Submitted At':new Date(Number(o.submitted_at)).toISOString(),'Reviewed At':o.reviewed_at?new Date(Number(o.reviewed_at)).toISOString():''
  }));
  XLSX.utils.book_append_sheet(wb,XLSX.utils.json_to_sheet(overtimeRows),'Overtime Approvals');

  const out=XLSX.write(wb,{bookType:'xlsx',type:'array'});
  return out instanceof Uint8Array ? out : new Uint8Array(out);
}
