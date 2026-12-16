import type { D1DatabaseLike } from '../db/types.ts';
import { getDhakaDayOfWeek, getDhakaDateString } from './time.ts';

export type DateBreakdown = Record<string, number>;

export interface EmployeeSchedule {
  weeklyHolidays: string[];
  workStartTime: string;
  workEndTime: string;
  gracePeriodMinutes: number;
  scheduledDurationMinutes: number;
  halfDayHours: number;
}

export function isValidDateString(value: string): boolean {
  if (!/^\d{4}-\d{2}-\d{2}$/.test(value)) return false;
  const date = new Date(`${value}T00:00:00.000Z`);
  return Number.isFinite(date.getTime()) && date.toISOString().slice(0, 10) === value;
}

export function dateRange(start: string, end: string): string[] {
  if (!isValidDateString(start) || !isValidDateString(end) || end < start) return [];
  const dates: string[] = [];
  const cursor = new Date(`${start}T00:00:00.000Z`);
  const last = new Date(`${end}T00:00:00.000Z`);
  while (cursor <= last && dates.length <= 366) {
    dates.push(cursor.toISOString().slice(0, 10));
    cursor.setUTCDate(cursor.getUTCDate() + 1);
  }
  return dates;
}

export function parseWeeklyHolidays(value: unknown, fallback: string[] = ['Friday', 'Saturday']): string[] {
  try {
    const parsed = Array.isArray(value) ? value : JSON.parse(String(value ?? ''));
    if (!Array.isArray(parsed)) return fallback;
    const valid = parsed.filter((day): day is string =>
      typeof day === 'string' && ['Sunday','Monday','Tuesday','Wednesday','Thursday','Friday','Saturday'].includes(day)
    );
    return [...new Set(valid)];
  } catch {
    return fallback;
  }
}

export interface EmployeeScheduleTimeline {
  versions: Array<EmployeeSchedule & {effectiveFrom:string; id:string}>;
  forDate(date: string): EmployeeSchedule;
  effectiveFromFor(date: string): string | null;
}

export function scheduleFromRow(row: Record<string, unknown>, weeklyField: string): EmployeeSchedule {
  const start=String(row.work_start_time||'11:00');
  const end=String(row.work_end_time||'19:00');
  const startMinutes=hhmmMinutes(start);const endMinutes=hhmmMinutes(end);
  const derivedDuration=endMinutes>startMinutes?endMinutes-startMinutes:1440-startMinutes+endMinutes;
  return {
    weeklyHolidays:parseWeeklyHolidays(row[weeklyField]),
    workStartTime:start,
    workEndTime:end,
    gracePeriodMinutes:finiteNumber(row.grace_period_minutes,15),
    scheduledDurationMinutes:finiteNumber(row.scheduled_duration_minutes,derivedDuration||480),
    halfDayHours:finiteNumber(row.half_day_hours,4),
  };
}

export function isCustomScheduleVersion(id:string):boolean {
  return !id.startsWith('sch_base_')&&!id.startsWith('sch_global_');
}

export function sameEmployeeSchedule(a:EmployeeSchedule,b:EmployeeSchedule):boolean {
  return a.workStartTime===b.workStartTime&&a.workEndTime===b.workEndTime&&
    a.gracePeriodMinutes===b.gracePeriodMinutes&&a.scheduledDurationMinutes===b.scheduledDurationMinutes&&
    a.halfDayHours===b.halfDayHours&&JSON.stringify([...a.weeklyHolidays].sort())===JSON.stringify([...b.weeklyHolidays].sort());
}

export async function getEmployeeScheduleTimeline(db: D1DatabaseLike, userId: string): Promise<EmployeeScheduleTimeline> {
  const [office,custom,history]=await Promise.all([
    db.prepare("SELECT work_start_time,work_end_time,grace_period_minutes,scheduled_duration_minutes,half_day_hours,weekly_holidays FROM office_settings WHERE id='default'")
      .first<Record<string,unknown>>(),
    db.prepare('SELECT * FROM employee_work_schedules WHERE user_id=?').bind(userId).first<Record<string,unknown>>(),
    db.prepare('SELECT * FROM employee_work_schedule_history WHERE user_id=? ORDER BY effective_from ASC').bind(userId).all<Record<string,unknown>>(),
  ]);
  const officeSchedule=scheduleFromRow(office||{work_start_time:'11:00',work_end_time:'19:00',grace_period_minutes:15,scheduled_duration_minutes:480,half_day_hours:4,weekly_holidays:'["Friday","Saturday"]'},'weekly_holidays');
  const legacySchedule=custom?scheduleFromRow(custom,'weekly_holidays_json'):officeSchedule;
  const allRows=history.results||[];
  // Once an explicit personal override starts, office copies must not supersede it.
  const firstCustom=allRows.find(row=>isCustomScheduleVersion(String(row.id)));
  const historyRows=allRows.filter(row=>!firstCustom||!String(row.id).startsWith('sch_global_')||String(row.effective_from)<String(firstCustom.effective_from));
  const versions=historyRows.map(row=>({...scheduleFromRow(row,'weekly_holidays_json'),effectiveFrom:String(row.effective_from),id:String(row.id)}));
  const selectedIndex=(date:string)=>{for(let i=versions.length-1;i>=0;i--)if(versions[i].effectiveFrom<=date)return i;return -1;};
  return {
    versions,
    forDate(date:string):EmployeeSchedule{
      const selected=selectedIndex(date);
      if(selected>=0)return scheduleFromRow(historyRows[selected],'weekly_holidays_json');
      return historyRows.length?officeSchedule:legacySchedule;
    },
    effectiveFromFor(date:string):string|null {
      let i=selectedIndex(date);
      if(i<0)return null;
      // Adjacent versions with identical policy represent one continuous period.
      while(i>0&&sameEmployeeSchedule(versions[i-1],versions[i]))i--;
      return versions[i].effectiveFrom==='1970-01-01'?null:versions[i].effectiveFrom;
    }
  };
}

export async function getEmployeeSchedule(db: D1DatabaseLike, userId: string, date: string = getDhakaDateString()): Promise<EmployeeSchedule> {
  const timeline=await getEmployeeScheduleTimeline(db,userId);
  return timeline.forDate(date);
}

export function finiteNumber(value: unknown, fallback: number): number {
  if(value===null||value===undefined||value==='')return fallback;
  const n = Number(value);
  return Number.isFinite(n) ? n : fallback;
}

export function hhmmMinutes(value: string): number {
  const match = /^(\d{2}):(\d{2})$/.exec(value);
  if (!match) return 0;
  return Number(match[1]) * 60 + Number(match[2]);
}


export function getHalfDaySchedule(schedule: EmployeeSchedule, halfDayType: 'first_half'|'second_half'):
  { startTime: string; endTime: string; scheduledMinutes: number } {
  const halfMinutes=Math.min(schedule.scheduledDurationMinutes,Math.round(schedule.halfDayHours*60));
  const startMinutes=hhmmMinutes(schedule.workStartTime);
  const endMinutes=startMinutes+halfMinutes;
  const clock=(minutes:number)=>`${String(Math.floor(minutes/60)%24).padStart(2,'0')}:${String(minutes%60).padStart(2,'0')}`;
  return halfDayType==='first_half'
    ? {startTime:clock(endMinutes),endTime:schedule.workEndTime,scheduledMinutes:halfMinutes}
    : {startTime:schedule.workStartTime,endTime:clock(endMinutes),scheduledMinutes:halfMinutes};
}

export function calculateLeaveDetails(input: {
  startDate: string;
  endDate: string;
  isHalfDay: boolean;
  weeklyHolidays: string[];
  weeklyHolidaysForDate?: (date: string) => string[];
  holidays: Array<{ date: string; end_date?: string | null; is_full_day?: number; name?: string }>;
  excludeWeeklyHolidays: boolean;
  excludePublicHolidays: boolean;
  allowZero?: boolean;
  policyForDate?: (date:string)=>{excludeWeeklyHolidays:boolean;excludePublicHolidays:boolean};
}): { breakdown: DateBreakdown; chargeableDates: Array<{date:string;days:number}>; excludedDates: Array<{date:string;reason:string}> } {
  const { startDate, endDate, isHalfDay, weeklyHolidays, weeklyHolidaysForDate, holidays, excludeWeeklyHolidays, excludePublicHolidays } = input;
  if (!isValidDateString(startDate) || !isValidDateString(endDate) || endDate < startDate) {
    throw new Error('Enter a valid date range with the end date on or after the start date.');
  }
  if (isHalfDay && startDate !== endDate) throw new Error('Half-day leave must be for a single date.');
  const dates = dateRange(startDate, endDate);
  if (!dates.length || dates.length > 366) throw new Error('Leave requests must be between 1 and 366 calendar days.');
  const breakdown: DateBreakdown = {};
  const chargeableDates: Array<{date:string;days:number}> = [];
  const excludedDates: Array<{date:string;reason:string}> = [];
  for (const date of dates) {
    const dayWeeklyHolidays = weeklyHolidaysForDate ? weeklyHolidaysForDate(date) : weeklyHolidays;
    const dayPolicy=input.policyForDate?.(date)??{excludeWeeklyHolidays,excludePublicHolidays};
    const weekdayOff = dayWeeklyHolidays.includes(getDhakaDayOfWeek(date));
    const holiday = holidays.find(h => date >= h.date && date <= String(h.end_date || h.date));
    if (dayPolicy.excludeWeeklyHolidays && weekdayOff) {
      excludedDates.push({date,reason:'Weekly day off'});
      continue;
    }
    if (dayPolicy.excludePublicHolidays && holiday && Number(holiday.is_full_day ?? 1) === 1) {
      excludedDates.push({date,reason:`Company holiday${holiday.name?`: ${holiday.name}`:''}`});
      continue;
    }
    const year = date.slice(0, 4);
    const partialHolidayFactor = dayPolicy.excludePublicHolidays && holiday && Number(holiday.is_full_day ?? 1) === 0 ? 0.5 : 1;
    const dayCharge = isHalfDay ? 0.5 : partialHolidayFactor;
    breakdown[year] = (breakdown[year] || 0) + dayCharge;
    chargeableDates.push({date,days:dayCharge});
  }
  const total = Object.values(breakdown).reduce((sum, days) => sum + days, 0);
  if (total <= 0 && !input.allowZero) throw new Error('The selected dates contain no chargeable working days under the current holiday policy.');
  return {breakdown,chargeableDates,excludedDates};
}

export function calculateLeaveBreakdown(input: Parameters<typeof calculateLeaveDetails>[0]): DateBreakdown {
  return calculateLeaveDetails(input).breakdown;
}

export function calculateProratedEntitlement(entitlement:number,joiningDate:string|undefined,year:number):number{
  if(!Number.isFinite(entitlement)||entitlement<=0)return 0;
  if(!joiningDate||!isValidDateString(joiningDate)||joiningDate<=`${year}-01-01`)return entitlement;
  if(joiningDate>`${year}-12-31`)return 0;
  const yearStart=Date.UTC(year,0,1),yearEnd=Date.UTC(year+1,0,1);
  const daysInYear=(yearEnd-yearStart)/86400000;
  const daysRemaining=(yearEnd-new Date(`${joiningDate}T00:00:00.000Z`).getTime())/86400000;
  return Math.round(entitlement*Math.max(0,daysRemaining/daysInYear)*100)/100;
}

export function parseDaysByYear(value: unknown, fallbackYear: number, fallbackDays: number): DateBreakdown {
  try {
    const parsed = typeof value === 'string' ? JSON.parse(value) : value;
    if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) {
      const result: DateBreakdown = {};
      for (const [year, days] of Object.entries(parsed)) {
        if (/^\d{4}$/.test(year) && Number.isFinite(Number(days)) && Number(days) > 0) result[year] = Number(days);
      }
      if (Object.keys(result).length || fallbackDays===0) return result;
    }
  } catch { /* legacy rows use the start year */ }
  return { [String(fallbackYear)]: fallbackDays };
}

export async function ensureLeaveBalances(db: D1DatabaseLike, userId: string, year: number, joiningDate?: string): Promise<void> {
  const [categoriesRes, previousRes, settings, entitlementRes] = await Promise.all([
    db.prepare('SELECT id,default_days_per_year,requires_balance FROM leave_categories').all<Record<string, unknown>>(),
    db.prepare('SELECT category_id,allocated_days,used_days,pending_days FROM leave_balances WHERE user_id=? AND year=?').bind(userId, year - 1).all<Record<string, unknown>>(),
    db.prepare("SELECT carry_forward_enabled,carry_forward_limit,prorate_new_joiners FROM office_settings WHERE id='default'").first<Record<string, unknown>>(),
    db.prepare('SELECT category_id,annual_days FROM employee_leave_entitlements WHERE user_id=? AND effective_from_year<=? ORDER BY effective_from_year DESC')
      .bind(userId,year).all<Record<string, unknown>>(),
  ]);
  const previous = new Map((previousRes.results || []).map(row => [String(row.category_id), row]));
  const annualOverrides = new Map<string, number>();
  for (const row of entitlementRes.results || []) {
    const categoryId=String(row.category_id);
    if(!annualOverrides.has(categoryId))annualOverrides.set(categoryId,finiteNumber(row.annual_days,0));
  }
  const categories = categoriesRes.results || [];
  for (const category of categories) {
    const id = `bal_${userId}_${category.id}_${year}`;
    const existing = await db.prepare('SELECT id FROM leave_balances WHERE user_id=? AND category_id=? AND year=?')
      .bind(userId, category.id, year).first();
    if (existing) continue;
    const annualEntitlement=annualOverrides.has(String(category.id))
      ? annualOverrides.get(String(category.id))!
      : finiteNumber(category.default_days_per_year,0);
    let baseAllocation = Number(category.requires_balance ?? 1) === 1 ? annualEntitlement : 0;
    if(Number(settings?.prorate_new_joiners ?? 1)===1)baseAllocation=calculateProratedEntitlement(baseAllocation,joiningDate,year);
    else if(joiningDate&&joiningDate>`${year}-12-31`)baseAllocation=0;
    let carry = 0;
    const prev = previous.get(String(category.id));
    if (prev && Number(settings?.carry_forward_enabled ?? 0) === 1) {
      const remaining = Math.max(0, Number(prev.allocated_days) - Number(prev.used_days) - Number(prev.pending_days));
      const limit = finiteNumber(settings?.carry_forward_limit, 0);
      carry = limit > 0 ? Math.min(remaining, limit) : remaining;
    }
    const allocated = baseAllocation + carry;
    const inserted = await db.prepare(`INSERT OR IGNORE INTO leave_balances (id,user_id,category_id,year,allocated_days,used_days,pending_days)
      VALUES(?,?,?,?,?,0,0)`).bind(id,userId,category.id,year,allocated).run();
    if (Number(inserted.meta?.changes || 0) > 0) {
      await db.prepare(`INSERT OR IGNORE INTO leave_transactions
        (id,user_id,category_id,year,transaction_type,days_delta,reference_id,reason,created_by,created_at)
        VALUES(?,?,?,?, 'allocation', ?, ?, ?, 'system', ?)`)
        .bind(`ltx_alloc_${userId}_${category.id}_${year}`,userId,category.id,year,baseAllocation,`opening:${year}`,'Annual entitlement initialized',Date.now()).run();
      if (carry > 0) {
        await db.prepare(`INSERT OR IGNORE INTO leave_transactions
          (id,user_id,category_id,year,transaction_type,days_delta,reference_id,reason,created_by,created_at)
          VALUES(?,?,?,?, 'carry_forward', ?, ?, ?, 'system', ?)`)
          .bind(`ltx_carry_${userId}_${category.id}_${year}`,userId,category.id,year,carry,`carry:${year - 1}`,'Unused leave carried forward',Date.now()).run();
      }
    }
  }
  // Existing employee/year pools are initialized once by migration or by this
  // function. The explicit employee policy is never prorated; default policy
  // still honours the organization's existing optional new-joiner setting.
  const existingPool=await db.prepare('SELECT 1 FROM employee_annual_leave_pools WHERE user_id=? AND year=?').bind(userId,year).first();
  if(!existingPool){
    const [override, previousPool]=await Promise.all([
      db.prepare('SELECT annual_days FROM employee_annual_leave_policy WHERE user_id=? AND effective_from_year<=? ORDER BY effective_from_year DESC LIMIT 1')
        .bind(userId,year).first<{annual_days:number}>(),
      db.prepare('SELECT remaining_days FROM employee_annual_leave_summary WHERE user_id=? AND year=?').bind(userId,year-1).first<{remaining_days:number}>(),
    ]);
    let base=override ? Number(override.annual_days) : categories.reduce((sum,c)=>sum+(Number(c.requires_balance)===1?(annualOverrides.get(String(c.id))??finiteNumber(c.default_days_per_year,0)):0),0);
    if(joiningDate&&joiningDate>`${year}-12-31`)base=0;
    else if(!override&&Number(settings?.prorate_new_joiners??1)===1)base=calculateProratedEntitlement(base,joiningDate,year);
    const limit=finiteNumber(settings?.carry_forward_limit,0);
    const remaining=Number(previousPool?.remaining_days??0);
    const carry=Number(settings?.carry_forward_enabled??0)===1?(limit>0?Math.min(remaining,limit):remaining):0;
    await db.prepare('INSERT OR IGNORE INTO employee_annual_leave_pools(user_id,year,allocated_days) VALUES(?,?,?)')
      .bind(userId,year,Math.round((base+carry)*100)/100).run();
  }
}

export interface AnnualLeaveSummary {
  allocated_days:number; used_days:number; pending_days:number; remaining_days:number; unpaid_used_days:number;
}
export async function getAnnualLeaveSummary(db:D1DatabaseLike,userId:string,year:number):Promise<AnnualLeaveSummary>{
  const row=await db.prepare('SELECT allocated_days,used_days,pending_days,remaining_days,unpaid_used_days FROM employee_annual_leave_summary WHERE user_id=? AND year=?')
    .bind(userId,year).first<AnnualLeaveSummary>();
  return row??{allocated_days:0,used_days:0,pending_days:0,remaining_days:0,unpaid_used_days:0};
}

export async function getLeavePolicy(db: D1DatabaseLike): Promise<{ excludeWeeklyHolidays: boolean; excludePublicHolidays: boolean }> {
  const row = await db.prepare("SELECT exclude_weekly_holidays_from_leave,exclude_public_holidays_from_leave FROM office_settings WHERE id='default'")
    .first<Record<string, unknown>>();
  return {
    excludeWeeklyHolidays: Number(row?.exclude_weekly_holidays_from_leave ?? 1) === 1,
    excludePublicHolidays: Number(row?.exclude_public_holidays_from_leave ?? 1) === 1,
  };
}

export async function getHolidaysInRange(db: D1DatabaseLike, start: string, end: string): Promise<Array<{date:string;end_date?:string|null;is_full_day?:number}>> {
  const rows = await db.prepare('SELECT date,end_date,is_full_day FROM holidays WHERE date<=? AND COALESCE(end_date,date)>=?')
    .bind(end,start).all<{date:string;end_date?:string|null;is_full_day?:number}>();
  return rows.results || [];
}


export async function initializeActiveEmployeeBalances(db: D1DatabaseLike, date: string): Promise<number> {
  const year=Number(date.slice(0,4));
  const completed=await db.prepare('SELECT year FROM workforce_annual_rollover WHERE year=?').bind(year).first();
  if(completed)return 0;
  const employees=(await db.prepare(`SELECT id,joining_date FROM users WHERE status='active' AND role<>'super_admin'
    AND joining_date<=? AND (employment_end_date IS NULL OR employment_end_date>=?)`)
    .bind(date,date).all<{id:string;joining_date:string}>()).results||[];
  for(const employee of employees) await ensureLeaveBalances(db,employee.id,year,employee.joining_date);
  await db.prepare('INSERT OR IGNORE INTO workforce_annual_rollover(year,initialized_at,employee_count) VALUES(?,?,?)')
    .bind(year,Date.now(),employees.length).run();
  return employees.length;
}


export async function deactivateExpiredEmployees(db: D1DatabaseLike, date: string): Promise<number> {
  const expired=(await db.prepare(`SELECT id FROM users WHERE status='active' AND employment_end_date IS NOT NULL AND employment_end_date<?`)
    .bind(date).all<{id:string}>()).results||[];
  if(!expired.length)return 0;
  const ids=expired.map(row=>String(row.id));
  for(const id of ids){
    await db.batch([
      db.prepare("UPDATE users SET status='inactive',updated_at=? WHERE id=? AND status='active' AND employment_end_date<?").bind(Date.now(),id,date),
      db.prepare(`DELETE FROM sessions WHERE user_id=? AND EXISTS(SELECT 1 FROM users WHERE id=? AND (status<>'active' OR employment_end_date<?))`).bind(id,id,date),
    ]);
  }
  return ids.length;
}
