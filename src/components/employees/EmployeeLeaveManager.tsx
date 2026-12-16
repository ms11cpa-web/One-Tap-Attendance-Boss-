import React, { useCallback, useEffect, useRef, useState } from 'react';
import { apiRequest } from '../../api/client';
import { History, X, Save, RefreshCw } from 'lucide-react';
import type { User, AnnualLeaveSummary } from '../../types';
import { useAuth } from '../../context/AuthContext';
import { useWorkforceRevision } from '../../api/workforce-refresh';

type LeaveBalanceRow = {
  category_id: string; name: string; color: string; paid: number; requires_balance: number;
  default_days_per_year: number; annual_entitlement_days: number; year: number; allocated_days: number; used_days: number; pending_days: number;
};
type LeaveHistoryRow = {
  id: string; category_name: string; start_date: string; end_date: string; days_count: number;
  status: string; reason: string; source?: string; approved_by?: string; is_half_day?: number; half_day_type?: string | null;
};
type Schedule = {
  weeklyHolidays: string[]; workStartTime: string; workEndTime: string; gracePeriodMinutes: number;
  scheduledDurationMinutes: number; halfDayHours: number; effectiveFrom?: string | null;
};
type LeaveManagementData = {
  employee: { id: string; employee_id: string; name: string };
  year: number;
  balances: LeaveBalanceRow[];
  annualLeave: AnnualLeaveSummary;
  allowanceChanges: Array<{id:string;previous_days:number;allocated_days:number;reason:string;updated_at:number}>;
  history: LeaveHistoryRow[];
  transactions: Array<{ id: string; transaction_type: string; days_delta: number; reason: string; created_at: number; category_name: string }>;
  schedule: Schedule;
  activeSchedule: Schedule;
  scheduleVersions: Array<Schedule & {id:string;effectiveFrom:string}>;
  policy: { excludeWeeklyHolidays: boolean; excludePublicHolidays: boolean };
};

interface Props { employee: User; onClose: () => void; onSaved: () => void; }
const daysOfWeek = ['Sunday','Monday','Tuesday','Wednesday','Thursday','Friday','Saturday'];
const today = () => new Intl.DateTimeFormat('en-CA', { timeZone: 'Asia/Dhaka', year: 'numeric', month: '2-digit', day: '2-digit' }).format(new Date());

export const EmployeeLeaveManager: React.FC<Props> = ({ employee, onClose, onSaved }) => {
  const { user: currentUser } = useAuth();
  const isOwnRecord=employee.id===currentUser?.id;
  const workforceRevision=useWorkforceRevision();
  const lastRevision=useRef(workforceRevision);
  const savingRef=useRef(false);
  const dirty=useRef({schedule:false,allowance:false});
  const shownDate=useRef(today());
  const loadSequence=useRef(0);
  const [year, setYear] = useState(Number(today().slice(0, 4)));
  const [data, setData] = useState<LeaveManagementData | null>(null);
  const [tab, setTab] = useState<'balances'|'record'|'adjust'|'schedule'|'history'>('balances');
  const [loading, setLoading] = useState(true);
  const [saving, setSaving] = useState(false);
  const [error, setError] = useState('');
  const [notice, setNotice] = useState('');
  const [annualAllowance, setAnnualAllowance] = useState('');
  const [entitlementReason, setEntitlementReason] = useState('');
  const [categoryId, setCategoryId] = useState('');
  const [startDate, setStartDate] = useState(today());
  const [endDate, setEndDate] = useState(today());
  const [halfDay, setHalfDay] = useState(false);
  const [halfDayType, setHalfDayType] = useState<'first_half'|'second_half'>('first_half');
  const [reason, setReason] = useState('');
  const [adjustmentDays, setAdjustmentDays] = useState('');
  const [adjustmentReason, setAdjustmentReason] = useState('');
  const [recalculateAttendance,setRecalculateAttendance]=useState(true);
  const [schedule, setSchedule] = useState<Schedule>({weeklyHolidays:['Friday','Saturday'],workStartTime:'11:00',workEndTime:'19:00',gracePeriodMinutes:15,scheduledDurationMinutes:480,halfDayHours:4,effectiveFrom:today()});

  const load = useCallback(async (scheduleDate=today(),preserveDraft=false) => {
    const request=++loadSequence.current;
    if(!preserveDraft){setLoading(true);setError('');}
    try {
      const result = await apiRequest<LeaveManagementData>(`/api/employees/${employee.id}/leave-management?year=${year}&schedule_date=${encodeURIComponent(scheduleDate)}`);
      if(request!==loadSequence.current)return false;
      setData(result);shownDate.current=scheduleDate;
      if(!preserveDraft||!dirty.current.schedule)setSchedule({...result.schedule,effectiveFrom:scheduleDate});
      if(!preserveDraft||!dirty.current.allowance)setAnnualAllowance(String(result.annualLeave.allocated_days));
      setCategoryId(current => current && result.balances?.some(b=>b.category_id===current) ? current : (result.balances?.[0]?.category_id || ''));
      return true;
    } catch (err) {
      if(request===loadSequence.current&&!preserveDraft)setError(err instanceof Error ? err.message : 'Unable to load employee leave information.');
      return false;
    } finally { if(request===loadSequence.current)setLoading(false); }
  }, [employee.id, year]);

  useEffect(() => { dirty.current={schedule:false,allowance:false};void load(); }, [load]);
  useEffect(()=>{
    if(lastRevision.current===workforceRevision)return;
    lastRevision.current=workforceRevision;
    if(!savingRef.current)void load(shownDate.current,true);
  },[workforceRevision,load]);

  const runSave = async (work: () => Promise<unknown>, successText: string, savedDate=shownDate.current, field?:'schedule'|'allowance') => {
    if(savingRef.current)return false;
    savingRef.current=true;setSaving(true);setError('');setNotice('');
    try {
      const response=await work() as {recalculated_pending?:number;recalculated_attendance?:number;skipped_attendance?:number;reviewed_overtime?:number}|undefined;
      if(field)dirty.current[field]=false;
      const readBack=await load(savedDate,true);
      const count=Number(response?.recalculated_pending??0);
      setNotice(`${successText}${count? ` ${count} pending leave request(s) recalculated.`:''}${response?.recalculated_attendance? ` ${response.recalculated_attendance} attendance record(s) recalculated.`:''}${response?.skipped_attendance? ` ${response.skipped_attendance} incomplete or invalid record(s) left unchanged.`:''}${response?.reviewed_overtime? ` Review ${response.reviewed_overtime} previously reviewed overtime record(s); approvals were preserved.`:''}${readBack?'':' Saved on the server, but the refresh failed. Use Refresh before editing again.'}`);
      onSaved();return true;
    }
    catch (err) { setError(err instanceof Error ? err.message : 'The operation could not be completed.');return false; }
    finally { savingRef.current=false;setSaving(false); }
  };

  const saveEntitlement = (event: React.FormEvent) => {
    event.preventDefault();
    const annualDays=Number(annualAllowance);
    if(!annualAllowance.trim()||!Number.isFinite(annualDays)||annualDays<0||annualDays>366||!Number.isInteger(annualDays*2)){setError('Enter a total annual allowance from 0 to 366 days, in half-day increments.');return;}
    return runSave(() => apiRequest(`/api/employees/${employee.id}/leave-entitlements`, {
      method: 'PUT', body: JSON.stringify({year, annual_days: annualDays, reason: entitlementReason.trim() }),
    }), 'Total annual leave allowance saved.',shownDate.current,'allowance');
  };

  const recordLeave = (event: React.FormEvent) => {
    event.preventDefault();
    return runSave(() => apiRequest(`/api/employees/${employee.id}/leave-records`, {
      method: 'POST', body: JSON.stringify({ category_id: categoryId, start_date: startDate, end_date: halfDay ? startDate : endDate, is_half_day: halfDay, half_day_type: halfDayType, reason }),
    }), 'Leave record added and balance updated.').then(saved => { if(saved){setReason('');setHalfDay(false);} });
  };

  const adjustBalance = (event: React.FormEvent) => {
    event.preventDefault();
    return runSave(() => apiRequest(`/api/employees/${employee.id}/leave-adjustments`, {
      method: 'POST', body: JSON.stringify({ category_id: categoryId, year, adjustment_type: 'usage', days: Number(adjustmentDays), reason: adjustmentReason }),
    }), 'Leave balance adjustment saved.').then(saved => { if(saved){setAdjustmentDays('');setAdjustmentReason('');} });
  };

  const clockMinutes=(value:string)=>/^\d{2}:\d{2}$/.test(value)?Number(value.slice(0,2))*60+Number(value.slice(3)):NaN;
  const updateSchedule=(values:Partial<Schedule>)=>{
    dirty.current.schedule=true;
    setSchedule(current=>({...current,...values}));
  };
  const updateClock=(key:'workStartTime'|'workEndTime',value:string)=>{
    dirty.current.schedule=true;
    setSchedule(current=>{
      const next={...current,[key]:value};
      const length=clockMinutes(next.workEndTime)-clockMinutes(next.workStartTime);
      return length>=60?{...next,scheduledDurationMinutes:length,halfDayHours:Number((length/120).toFixed(2))}:next;
    });
  };
  const saveSchedule = (event: React.FormEvent) => {
    event.preventDefault();setError('');setNotice('');
    const date=schedule.effectiveFrom||today(),shift=clockMinutes(schedule.workEndTime)-clockMinutes(schedule.workStartTime);
    if(!date||date<'1970-01-02'){setError('Choose a valid effective date.');return;}
    if(!Number.isFinite(shift)||shift<60){setError('End time must be at least one hour after start time.');return;}
    if(!Number.isInteger(schedule.scheduledDurationMinutes)||schedule.scheduledDurationMinutes<60||schedule.scheduledDurationMinutes>shift){setError(`Scheduled minutes must fit within the ${shift}-minute shift.`);return;}
    if(!Number.isFinite(schedule.halfDayHours)||schedule.halfDayHours<=0||schedule.halfDayHours*60>=schedule.scheduledDurationMinutes){setError('Half-day hours must be shorter than the scheduled working day.');return;}
    if(!Number.isInteger(schedule.gracePeriodMinutes)||schedule.gracePeriodMinutes<0||schedule.gracePeriodMinutes>240){setError('Grace minutes must be a whole number between 0 and 240.');return;}
    if(schedule.weeklyHolidays.length===7){setError('Select at least one working day.');return;}
    const reviseAttendance=date<today()&&currentUser?.role==='super_admin'&&recalculateAttendance;
    if(date<today()&&!window.confirm(`Correct this employee's work schedule from ${date}? Later personal schedule versions are preserved. ${reviseAttendance?'Completed attendance metrics will be recalculated from original punches.':'Completed attendance metrics will not change.'} Approved leave is preserved.`))return;
    return runSave(() => apiRequest(`/api/employees/${employee.id}/leave-schedule`, {
      method: 'PUT', body: JSON.stringify({ weekly_holidays: schedule.weeklyHolidays, effective_from: date,recalculate_attendance:reviseAttendance, work_start_time: schedule.workStartTime, work_end_time: schedule.workEndTime, grace_period_minutes: schedule.gracePeriodMinutes, scheduled_duration_minutes: schedule.scheduledDurationMinutes, half_day_hours: schedule.halfDayHours }),
    }), date>today()?`Schedule saved for ${date}. Current hours remain active until that date.`: `Employee schedule version saved from ${date}. Later personal versions remain effective on their own dates.`,date,'schedule');
  };

  const toggleDay = (day: string) => {dirty.current.schedule=true;setSchedule(current => ({ ...current, weeklyHolidays: current.weeklyHolidays.includes(day) ? current.weeklyHolidays.filter(d => d !== day) : [...current.weeklyHolidays, day] }));};
  const openSavedSchedule=(date:string)=>{
    if(dirty.current.schedule&&!window.confirm('Discard unsaved schedule changes?'))return;
    dirty.current.schedule=false;setError('');void load(date,true);
  };

  return <div className="fixed inset-0 z-[60] bg-slate-950/60 backdrop-blur-sm p-3 sm:p-6 flex items-center justify-center">
    <div className="w-full max-w-5xl max-h-[94vh] overflow-y-auto rounded-3xl bg-white shadow-2xl border border-slate-200">
      <div className="sticky top-0 z-10 bg-white border-b border-slate-100 p-5 space-y-2"><div className="flex items-center justify-between gap-3">
        <div><h2 className="text-lg font-extrabold text-slate-900">Leave & Schedule Management</h2><p className="text-xs text-slate-500">{employee.name} · {employee.employee_id}</p></div>
        <div className="flex items-center gap-2"><select disabled={saving} value={year} onChange={e=>setYear(Number(e.target.value))} className="border rounded-xl px-3 py-2 text-xs">{[year-1,year,year+1].map(y=><option key={y} value={y}>{y}</option>)}</select><button onClick={onClose} className="p-2 rounded-xl hover:bg-slate-100" aria-label="Close"><X className="w-5 h-5"/></button></div>
      </div>
        {error && <div role="alert" className="rounded-xl bg-rose-50 border border-rose-200 text-rose-700 p-3 text-xs">{error}</div>}
        {notice && <div role="status" className="rounded-xl bg-emerald-50 border border-emerald-200 text-emerald-700 p-3 text-xs">{notice}</div>}
        <button type="button" disabled={saving} onClick={()=>void load(shownDate.current,true)} className="inline-flex items-center gap-1 text-xs font-semibold text-teal-700"><RefreshCw className="w-3.5 h-3.5"/>Refresh saved data</button>
      </div>
      <div className="p-5 space-y-4">
        <div className="flex flex-wrap gap-2">
          {([['balances','Balances'],['record','Record leave'],['adjust','Adjust balance'],['schedule','Work schedule'],['history','History']] as const).map(([key,label])=><button key={key} onClick={()=>setTab(key)} className={`px-3 py-2 rounded-xl text-xs font-semibold border ${tab===key?'bg-slate-900 text-white border-slate-900':'bg-white text-slate-600 border-slate-200 hover:bg-slate-50'}`}>{label}</button>)}
        </div>
        {loading ? <div className="p-12 text-center text-slate-500 text-sm"><RefreshCw className="w-5 h-5 animate-spin mx-auto mb-2"/>Loading employee leave records…</div> : data && <>
          {tab==='balances' && <div className="space-y-4">
            <div className="grid grid-cols-2 sm:grid-cols-4 gap-3">
              {([['Total allocated',data.annualLeave.allocated_days],['Taken',data.annualLeave.used_days],['Pending',data.annualLeave.pending_days],['Available',data.annualLeave.remaining_days]] as const).map(([label,value])=>
                <div key={label} className="rounded-2xl border border-slate-200 bg-slate-50 p-4"><div className="text-xs font-semibold text-slate-600">{label}</div><div className={`mt-1 text-2xl font-black ${label==='Available'?'text-teal-700':'text-slate-900'}`}>{Number(Number(value).toFixed(2))}<span className="ml-1 text-xs font-medium">days</span></div></div>)}
            </div>
            {isOwnRecord ? <p role="status" className="text-xs rounded-xl bg-amber-50 p-3 text-amber-800">Your own allowance is read-only. Another HR or Super Admin must make changes.</p> :
            <form onSubmit={saveEntitlement} className="rounded-2xl border border-slate-200 p-4 space-y-3">
              <h3 className="font-bold text-sm">Set total annual leave · {year}</h3>
              {year<Number(today().slice(0,4))?<p className="text-xs text-slate-500">Historical allowances are read-only.</p>:<>
              <div className="flex flex-col sm:flex-row sm:items-end gap-3"><label className="block text-xs font-semibold flex-1">Annual leave days<input required type="number" min="0" max="366" step="0.5" value={annualAllowance} onChange={e=>{dirty.current.allowance=true;setAnnualAllowance(e.target.value);}} className="mt-1 w-full border border-slate-200 rounded-xl px-3 py-2.5 text-base"/></label><button disabled={saving} className="inline-flex items-center justify-center gap-2 rounded-xl bg-teal-700 text-white px-5 py-3 text-xs font-semibold disabled:opacity-40"><Save className="w-4 h-4"/>Save allowance</button></div>
              <label className="block text-xs text-slate-600">Note (optional)<input value={entitlementReason} onChange={e=>setEntitlementReason(e.target.value)} placeholder="e.g. Annual leave agreement" className="mt-1 w-full border border-slate-200 rounded-xl px-3 py-2"/></label>
              <p className="text-xs text-slate-500">One shared allowance for all paid leave. Your entered number is used as the full allocation for this year and inherited by later years until changed. Existing taken and pending leave is preserved. Unused leave carries forward only if enabled in Office Settings.</p></>}
            </form>}
            <div className="rounded-2xl border border-slate-200 overflow-hidden"><div className="p-3 bg-slate-50 text-sm font-bold">Leave usage by category</div>
              <div className="divide-y divide-slate-100">{data.balances.map(b=><div key={b.category_id} className="flex items-center justify-between gap-2 p-3 text-xs"><strong style={{color:b.color}}>{b.name}</strong><span>{b.used_days} taken · {b.pending_days} pending{Number(b.requires_balance)===0?' · no paid-leave deduction':''}</span></div>)}</div>
            </div>
            <p className="text-xs text-slate-500">Weekly offs and holidays follow Office Settings. Half-day leave deducts 0.5 day. Unpaid leave is recorded separately and does not reduce the paid allowance.</p>
          </div>}
          {tab==='record' && <form onSubmit={recordLeave} className="max-w-2xl rounded-2xl border border-slate-200 p-4 space-y-3"><h3 className="font-bold text-sm">Record leave taken</h3><p className="text-xs text-slate-500">Use this when an employee took leave without submitting an application. This creates an approved, auditable record.</p><label className="block text-xs font-semibold">Leave category<select value={categoryId} onChange={e=>setCategoryId(e.target.value)} className="mt-1 w-full border rounded-xl p-2.5">{data.balances.map(b=><option key={b.category_id} value={b.category_id}>{b.name}</option>)}</select></label><div className="grid grid-cols-2 gap-3"><label className="text-xs font-semibold">Start date<input type="date" required value={startDate} onChange={e=>{setStartDate(e.target.value);if(endDate<e.target.value)setEndDate(e.target.value);}} className="mt-1 w-full border rounded-xl p-2.5"/></label><label className="text-xs font-semibold">End date<input type="date" required min={startDate} disabled={halfDay} value={halfDay?startDate:endDate} onChange={e=>setEndDate(e.target.value)} className="mt-1 w-full border rounded-xl p-2.5 disabled:bg-slate-100"/></label></div><label className="flex gap-2 items-center text-xs"><input type="checkbox" checked={halfDay} onChange={e=>setHalfDay(e.target.checked)}/> Half-day leave (0.5 working day)</label>{halfDay&&<select value={halfDayType} onChange={e=>setHalfDayType(e.target.value as 'first_half'|'second_half')} className="border rounded-xl p-2 text-xs"><option value="first_half">First half</option><option value="second_half">Second half</option></select>}<label className="block text-xs font-semibold">Reason / HR note<textarea required minLength={3} value={reason} onChange={e=>setReason(e.target.value)} rows={3} className="mt-1 w-full border rounded-xl p-2.5"/></label><button disabled={saving||isOwnRecord} className="bg-teal-700 text-white rounded-xl px-4 py-2.5 text-xs font-bold disabled:opacity-50">{saving?'Saving…':'Record leave and deduct balance'}</button></form>}
          {tab==='adjust' && <form onSubmit={adjustBalance} className="max-w-2xl rounded-2xl border border-slate-200 p-4 space-y-3"><h3 className="font-bold text-sm">Manual balance adjustment</h3><label className="block text-xs font-semibold">Leave category<select value={categoryId} onChange={e=>setCategoryId(e.target.value)} className="mt-1 w-full border rounded-xl p-2.5">{data.balances.map(b=><option key={b.category_id} value={b.category_id}>{b.name}</option>)}</select></label><p className="text-xs text-slate-500">Correct recorded leave used. To change the total quota, use Balances.</p><label className="block text-xs font-semibold">Days (+ add, − subtract)<input type="number" required step="0.5" min="-366" max="366" value={adjustmentDays} onChange={e=>setAdjustmentDays(e.target.value)} className="mt-1 w-full border rounded-xl p-2.5"/></label><label className="block text-xs font-semibold">Reason<textarea required minLength={3} value={adjustmentReason} onChange={e=>setAdjustmentReason(e.target.value)} rows={3} className="mt-1 w-full border rounded-xl p-2.5"/></label><button disabled={saving||isOwnRecord} className="bg-teal-700 text-white rounded-xl px-4 py-2.5 text-xs font-bold disabled:opacity-50">{saving?'Saving…':'Save adjustment'}</button></form>}
          {tab==='schedule' && <div className="max-w-3xl space-y-4">
            <div className="rounded-2xl border border-teal-200 bg-teal-50 p-3 text-xs"><strong>Active today: {data.activeSchedule.workStartTime}–{data.activeSchedule.workEndTime}{data.activeSchedule.effectiveFrom?` · Effective from ${data.activeSchedule.effectiveFrom}`:''}</strong><p className="mt-1">Weekly off: {data.activeSchedule.weeklyHolidays.join(', ')||'None'} · {data.activeSchedule.scheduledDurationMinutes} minutes · {data.activeSchedule.halfDayHours}h half-day</p></div>
            <form noValidate onSubmit={saveSchedule} className="rounded-2xl border border-slate-200 p-4 space-y-4">
              <h3 className="font-bold text-sm">Employee-specific work schedule</h3>
              <p className="text-xs text-slate-500">Changes apply from the effective date. Pending requests are recalculated; approved leave and historical attendance are preserved.</p>
              <div className="flex flex-wrap gap-2">{daysOfWeek.map(day=><button type="button" key={day} aria-pressed={schedule.weeklyHolidays.includes(day)} onClick={()=>toggleDay(day)} className={`rounded-lg px-3 py-2 text-xs font-semibold border ${schedule.weeklyHolidays.includes(day)?'bg-slate-900 text-white border-slate-900':'bg-white text-slate-600 border-slate-200'}`}>{day}</button>)}</div>
              <p className="text-xs text-slate-500">Selected days are weekly days off.</p>
              <div className="grid grid-cols-2 sm:grid-cols-3 gap-3">
                <label className="text-xs font-semibold">Effective from<input type="date" required min="1970-01-02" value={schedule.effectiveFrom||today()} onChange={e=>updateSchedule({effectiveFrom:e.target.value})} className="mt-1 w-full border rounded-lg p-2"/></label>
                <label className="text-xs font-semibold">Start<input type="time" required value={schedule.workStartTime} onChange={e=>updateClock('workStartTime',e.target.value)} className="mt-1 w-full border rounded-lg p-2"/></label>
                <label className="text-xs font-semibold">End<input type="time" required value={schedule.workEndTime} onChange={e=>updateClock('workEndTime',e.target.value)} className="mt-1 w-full border rounded-lg p-2"/></label>
                <label className="text-xs font-semibold">Grace minutes<input type="number" min="0" max="240" required value={schedule.gracePeriodMinutes} onChange={e=>updateSchedule({gracePeriodMinutes:Number(e.target.value)})} className="mt-1 w-full border rounded-lg p-2"/></label>
                <label className="text-xs font-semibold">Scheduled minutes<input type="number" min="60" required value={schedule.scheduledDurationMinutes} onChange={e=>{const n=Number(e.target.value);updateSchedule({scheduledDurationMinutes:n,halfDayHours:Number((n/120).toFixed(2))});}} className="mt-1 w-full border rounded-lg p-2"/><span className="text-[10px] text-slate-500 font-normal">Automatically calculated; edit for breaks.</span></label>
                <label className="text-xs font-semibold">Half-day hours<input type="number" min="0.01" step="0.01" required value={schedule.halfDayHours} onChange={e=>updateSchedule({halfDayHours:Number(e.target.value)})} className="mt-1 w-full border rounded-lg p-2"/></label>
              </div>
              <button disabled={saving} className="bg-teal-700 text-white rounded-xl px-4 py-2.5 text-xs font-bold disabled:opacity-50">{saving?'Saving…':'Save employee schedule'}</button>
              {schedule.effectiveFrom&&schedule.effectiveFrom<today()&&<div className="space-y-1 text-xs"><p className="text-slate-600">Backdated correction. Later personal schedule versions are kept; approved leave and original punches never change.</p>{currentUser?.role==='super_admin'&&<label className="flex items-start gap-2 font-semibold"><input type="checkbox" checked={recalculateAttendance} onChange={e=>setRecalculateAttendance(e.target.checked)}/>Recalculate completed attendance metrics from original punches</label>}</div>}
            </form>
            <div className="rounded-2xl border border-slate-200 p-4"><h3 className="font-bold text-sm mb-2">Saved schedule versions</h3>{data.scheduleVersions.filter(v=>v.effectiveFrom!=='1970-01-01').length===0?<p className="text-xs text-slate-500">No dated schedule overrides yet.</p>:<div className="divide-y">{[...data.scheduleVersions].reverse().filter(v=>v.effectiveFrom!=='1970-01-01').map(v=><div key={v.id} className="flex items-center justify-between gap-2 py-2 text-xs"><div><strong>{v.effectiveFrom} · {v.workStartTime}–{v.workEndTime}</strong><p className="text-slate-500">{v.effectiveFrom>today()?'Scheduled for future':v.effectiveFrom===data.activeSchedule.effectiveFrom?'Current policy effective from this date':v.effectiveFrom===today()?'Saved today':'Earlier saved version'} · Off: {v.weeklyHolidays.join(', ')||'None'}</p></div><button type="button" disabled={saving} onClick={()=>openSavedSchedule(v.effectiveFrom)} className="font-semibold text-teal-700 hover:underline">View</button></div>)}</div>}</div>
          </div>}
          {tab==='history' && <div className="space-y-4"><div className="rounded-2xl border border-slate-200 overflow-hidden"><div className="p-3 bg-slate-50 font-bold text-sm">Annual allowance changes</div>{data.allowanceChanges.length===0?<p className="p-3 text-xs text-slate-500">No changes recorded.</p>:data.allowanceChanges.map(c=><div key={c.id} className="p-3 text-xs border-t border-slate-100"><strong>{c.previous_days} → {c.allocated_days} days</strong><p className="text-slate-500">{c.reason} · {new Date(c.updated_at).toLocaleDateString('en-GB',{timeZone:'Asia/Dhaka'})}</p></div>)}</div><div className="rounded-2xl border border-slate-200 overflow-hidden"><div className="p-3 bg-slate-50 font-bold text-sm flex items-center gap-2"><History className="w-4 h-4"/>Leave records</div>{data.history.length===0?<p className="p-5 text-xs text-slate-500">No leave records for this year.</p>:<div className="divide-y">{data.history.map(row=><div key={row.id} className="p-3 flex flex-wrap justify-between gap-2 text-xs"><div><div className="font-semibold">{row.category_name} · {row.days_count} day(s)</div><div className="text-slate-500">{row.start_date}{row.end_date!==row.start_date?` to ${row.end_date}`:''}{row.is_half_day?` · ${row.half_day_type==='second_half'?'Second half':'First half'}`:''} · {row.source==='admin_recorded'?'Recorded by HR':'Employee request'}</div><div className="text-slate-500">{row.reason}</div></div><span className={`h-fit rounded-full px-2 py-1 font-bold ${row.status==='approved'?'bg-emerald-50 text-emerald-700':row.status==='pending'?'bg-amber-50 text-amber-700':'bg-slate-100 text-slate-600'}`}>{row.status}</span></div>)}</div>}</div><div className="rounded-2xl border border-slate-200 overflow-hidden"><div className="p-3 bg-slate-50 font-bold text-sm">Balance transaction ledger</div>{data.transactions.length===0?<p className="p-5 text-xs text-slate-500">No balance transactions for this year.</p>:<div className="divide-y">{data.transactions.map(row=><div key={row.id} className="p-3 flex justify-between gap-3 text-xs"><div><div className="font-semibold">{row.category_name} · {row.transaction_type.replaceAll('_',' ')}</div><div className="text-slate-500">{row.reason} · {new Date(row.created_at).toLocaleDateString('en-GB',{timeZone:'Asia/Dhaka'})}</div></div><strong className={row.days_delta>=0?'text-emerald-700':'text-rose-700'}>{row.days_delta>0?'+':''}{row.days_delta} days</strong></div>)}</div>}</div></div>}
        </>}
      </div>
    </div>
  </div>;
};
