import type { D1DatabaseLike, D1PreparedStatementLike } from '../db/types.ts';
import { calculateLeaveDetails, ensureLeaveBalances, getEmployeeScheduleTimeline, getLeavePolicy, parseDaysByYear, type EmployeeSchedule, type DateBreakdown } from './workforce.ts';
import { getDhakaDateString } from './time.ts';

type HolidayRow = { id?:string; date:string; end_date?:string|null; is_full_day?:number; name?:string };
export type ScheduleChange={effectiveFrom:string; schedule:EmployeeSchedule; until?:string};
type Options={
  actorId:string; fromDate:string; throughDate?:string; userId?:string;
  schedules?:Map<string,ScheduleChange>;
  holidays?:HolidayRow[];
  policy?:{excludeWeeklyHolidays:boolean;excludePublicHolidays:boolean};
  policyEffectiveFrom?:string;
  reason:string;
};

/** Plan pending-only updates for the same atomic D1 batch as a policy change.
 * Preserve approved/cancelled/rejected requests and any chargeable dates before
 * the policy's effective date. Conditional snapshots guard concurrent reviews.
 * All releases precede extra reservations to enforce the pooled quota correctly.
 */
export async function planPendingLeaveRecalculations(db:D1DatabaseLike, options:Options):Promise<{statements:D1PreparedStatementLike[]; count:number}> {
  let sql="SELECT lr.*,u.joining_date FROM leave_requests lr JOIN users u ON u.id=lr.user_id WHERE lr.status='pending' AND lr.end_date>=?";
  const params:unknown[]=[options.fromDate];
  if(options.userId){sql+=' AND lr.user_id=?';params.push(options.userId);}
  if(options.throughDate){sql+=' AND lr.start_date<=?';params.push(options.throughDate);}
  const pending=(await db.prepare(sql).bind(...params).all<Record<string,unknown>>()).results||[];
  if(!pending.length)return {statements:[],count:0};
  const previousPolicy=await getLeavePolicy(db);
  const policy=options.policy??previousPolicy;
  const holidays=options.holidays??(await db.prepare('SELECT id,date,end_date,is_full_day,name FROM holidays').all<HolidayRow>()).results??[];
  const timelineCache=new Map<string,Awaited<ReturnType<typeof getEmployeeScheduleTimeline>>>();
  const updates:D1PreparedStatementLike[]=[],releases:D1PreparedStatementLike[]=[],reserves:D1PreparedStatementLike[]=[];
  let count=0;
  for(const req of pending){
    const userId=String(req.user_id),categoryId=String(req.category_id),id=String(req.id);
    let timeline=timelineCache.get(userId);
    if(!timeline){timeline=await getEmployeeScheduleTimeline(db,userId);timelineCache.set(userId,timeline);}
    const change=options.schedules?.get(userId);
    const scheduleFor=(date:string)=>change&&date>=change.effectiveFrom&&(!change.until||date<change.until)?change.schedule:timeline!.forDate(date);
    const start=String(req.start_date),end=String(req.end_date);
    const details=calculateLeaveDetails({startDate:start,endDate:end,isHalfDay:Number(req.is_half_day)===1,
      weeklyHolidays:scheduleFor(start).weeklyHolidays,weeklyHolidaysForDate:date=>scheduleFor(date).weeklyHolidays,
      holidays, ...policy,policyForDate:date=>options.policyEffectiveFrom&&date<options.policyEffectiveFrom?previousPolicy:policy,allowZero:true});
    let original:{chargeableDates?:Array<{date:string;days:number}>;excludedDates?:Array<{date:string;reason:string}>}|null=null;
    try{original=JSON.parse(String(req.calculation_snapshot||'null'));}catch{/* legacy row */}
    if(original&&Array.isArray(original.chargeableDates)&&Array.isArray(original.excludedDates)){
      details.chargeableDates=[...original.chargeableDates.filter(d=>d.date<options.fromDate),...details.chargeableDates.filter(d=>d.date>=options.fromDate)];
      details.excludedDates=[...original.excludedDates.filter(d=>d.date<options.fromDate),...details.excludedDates.filter(d=>d.date>=options.fromDate)];
      details.breakdown={};
      for(const d of details.chargeableDates)details.breakdown[d.date.slice(0,4)]=(details.breakdown[d.date.slice(0,4)]||0)+Number(d.days);
    }
    const previousDays=Number(req.days_count??0);
    const legacyYear=req.created_at?Number(getDhakaDateString(new Date(Number(req.created_at))).slice(0,4)):Number(start.slice(0,4));
    const old:DateBreakdown=parseDaysByYear(req.days_by_year,legacyYear,previousDays);
    const newDays=Object.values(details.breakdown).reduce((sum,n)=>sum+n,0);
    const years=[...new Set([...Object.keys(old),...Object.keys(details.breakdown)])].sort();
    const deltas=years.map(year=>[Number(year),Number(details.breakdown[year]||0)-Number(old[year]||0)] as const);
    const changed=deltas.some(([,delta])=>Math.abs(delta)>0.0001)||Math.abs(previousDays-newDays)>0.0001;
    const dateChanges=JSON.stringify(original?.chargeableDates??[])!==JSON.stringify(details.chargeableDates)||JSON.stringify(original?.excludedDates??[])!==JSON.stringify(details.excludedDates);
    if(!changed&&!dateChanges&&req.calculation_snapshot)continue;
    const token=crypto.randomUUID(),snapshot=JSON.stringify({version:1,policy,chargeableDates:details.chargeableDates,excludedDates:details.excludedDates,recalculatedAt:Date.now(),recalculationId:token});
    updates.push(db.prepare(`UPDATE leave_requests SET days_count=?,days_by_year=?,calculation_snapshot=?
      WHERE id=? AND status='pending' AND days_count=? AND COALESCE(calculation_snapshot,'')=? AND COALESCE(days_by_year,'')=?`)
      .bind(newDays,JSON.stringify(details.breakdown),snapshot,id,previousDays,String(req.calculation_snapshot||''),String(req.days_by_year||'')));
    for(const [year,delta] of deltas){
      if(Math.abs(delta)<0.0001)continue;
      await ensureLeaveBalances(db,userId,year,String(req.joining_date));
      const pair=delta<0?releases:reserves;
      pair.push(db.prepare(`UPDATE leave_balances SET pending_days=MAX(0,pending_days+?) WHERE user_id=? AND category_id=? AND year=?
        AND EXISTS(SELECT 1 FROM leave_requests WHERE id=? AND status='pending' AND calculation_snapshot=?)`)
        .bind(delta,userId,categoryId,year,id,snapshot));
      pair.push(db.prepare(`INSERT INTO leave_transactions(id,user_id,category_id,year,transaction_type,days_delta,reference_id,reason,created_by,created_at)
        SELECT ?,?,?,?,?,?,?,?,?,? WHERE EXISTS(SELECT 1 FROM leave_requests WHERE id=? AND status='pending' AND calculation_snapshot=?)`)
        .bind('ltx_'+crypto.randomUUID(),userId,categoryId,year,delta>0?'pending':'reversal',-delta,`policy-recalc:${id}:${token}:${year}`,options.reason,options.actorId,Date.now(),id,snapshot));
    }
    count++;
  }
  return {statements:[...updates,...releases,...reserves],count};
}
