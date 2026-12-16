import React, { useCallback, useEffect, useState } from 'react';
import { apiRequest } from '../../api/client';
import { History, X, Save, RefreshCw } from 'lucide-react';
import type { User } from '../../types';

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
  scheduledDurationMinutes: number; halfDayHours: number; effectiveFrom?: string;
};
type LeaveManagementData = {
  employee: { id: string; employee_id: string; name: string };
  year: number;
  balances: LeaveBalanceRow[];
  history: LeaveHistoryRow[];
  transactions: Array<{ id: string; transaction_type: string; days_delta: number; reason: string; created_at: number; category_name: string }>;
  schedule: Schedule;
  policy: { excludeWeeklyHolidays: boolean; excludePublicHolidays: boolean };
};

interface Props { employee: User; onClose: () => void; onSaved: () => void; }
const daysOfWeek = ['Sunday','Monday','Tuesday','Wednesday','Thursday','Friday','Saturday'];
const today = () => new Intl.DateTimeFormat('en-CA', { timeZone: 'Asia/Dhaka', year: 'numeric', month: '2-digit', day: '2-digit' }).format(new Date());

export const EmployeeLeaveManager: React.FC<Props> = ({ employee, onClose, onSaved }) => {
  const [year, setYear] = useState(Number(today().slice(0, 4)));
  const [data, setData] = useState<LeaveManagementData | null>(null);
  const [tab, setTab] = useState<'balances'|'record'|'adjust'|'schedule'|'history'>('balances');
  const [loading, setLoading] = useState(true);
  const [saving, setSaving] = useState(false);
  const [error, setError] = useState('');
  const [notice, setNotice] = useState('');
  const [allowances, setAllowances] = useState<Record<string, string>>({});
  const [entitlementReason, setEntitlementReason] = useState('');
  const [categoryId, setCategoryId] = useState('');
  const [startDate, setStartDate] = useState(today());
  const [endDate, setEndDate] = useState(today());
  const [halfDay, setHalfDay] = useState(false);
  const [halfDayType, setHalfDayType] = useState<'first_half'|'second_half'>('first_half');
  const [reason, setReason] = useState('');
  const [adjustmentType, setAdjustmentType] = useState<'allocation'|'usage'>('usage');
  const [adjustmentDays, setAdjustmentDays] = useState('');
  const [adjustmentReason, setAdjustmentReason] = useState('');
  const [schedule, setSchedule] = useState<Schedule>({weeklyHolidays:['Friday','Saturday'],workStartTime:'11:00',workEndTime:'19:00',gracePeriodMinutes:15,scheduledDurationMinutes:480,halfDayHours:4,effectiveFrom:today()});

  const load = useCallback(async () => {
    setLoading(true); setError('');
    try {
      const result = await apiRequest<LeaveManagementData>(`/api/employees/${employee.id}/leave-management?year=${year}`);
      setData(result);
      setSchedule({...result.schedule,effectiveFrom:result.schedule.effectiveFrom||today()});
      setAllowances(Object.fromEntries((result.balances || []).map(b => [b.category_id, String(b.annual_entitlement_days)])));
      setCategoryId(current => current && result.balances?.some(b=>b.category_id===current) ? current : (result.balances?.[0]?.category_id || ''));
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Unable to load employee leave information.');
    } finally { setLoading(false); }
  }, [employee.id, year]);

  useEffect(() => { load(); }, [load]);

  const runSave = async (work: () => Promise<unknown>, successText: string) => {
    setSaving(true); setError(''); setNotice('');
    try { await work(); setNotice(successText); await load(); onSaved(); }
    catch (err) { setError(err instanceof Error ? err.message : 'The operation could not be completed.'); }
    finally { setSaving(false); }
  };

  const saveEntitlement = (balance: LeaveBalanceRow) => {
    const annualDays=Number(allowances[balance.category_id]);
    if(!entitlementReason.trim()||entitlementReason.trim().length<5||!Number.isFinite(annualDays)||annualDays<0||annualDays>366){setError('Enter an annual allowance between 0 and 366 days and a reason of at least 5 characters.');return;}
    return runSave(() => apiRequest(`/api/employees/${employee.id}/leave-entitlements`, {
      method: 'PUT', body: JSON.stringify({ category_id: balance.category_id, year, annual_days: annualDays, reason: entitlementReason.trim() }),
    }), `${balance.name} annual entitlement saved.`);
  };

  const recordLeave = (event: React.FormEvent) => {
    event.preventDefault();
    return runSave(() => apiRequest(`/api/employees/${employee.id}/leave-records`, {
      method: 'POST', body: JSON.stringify({ category_id: categoryId, start_date: startDate, end_date: halfDay ? startDate : endDate, is_half_day: halfDay, half_day_type: halfDayType, reason }),
    }), 'Leave record added and balance updated.').then(() => { setReason(''); setHalfDay(false); });
  };

  const adjustBalance = (event: React.FormEvent) => {
    event.preventDefault();
    return runSave(() => apiRequest(`/api/employees/${employee.id}/leave-adjustments`, {
      method: 'POST', body: JSON.stringify({ category_id: categoryId, year, adjustment_type: adjustmentType, days: Number(adjustmentDays), reason: adjustmentReason }),
    }), 'Leave balance adjustment saved.').then(() => { setAdjustmentDays(''); setAdjustmentReason(''); });
  };

  const saveSchedule = (event: React.FormEvent) => {
    event.preventDefault();
    return runSave(() => apiRequest(`/api/employees/${employee.id}/leave-schedule`, {
      method: 'PUT', body: JSON.stringify({ weekly_holidays: schedule.weeklyHolidays, effective_from: schedule.effectiveFrom || today(), work_start_time: schedule.workStartTime, work_end_time: schedule.workEndTime, grace_period_minutes: schedule.gracePeriodMinutes, scheduled_duration_minutes: schedule.scheduledDurationMinutes, half_day_hours: schedule.halfDayHours }),
    }), 'Employee work schedule saved.');
  };

  const toggleDay = (day: string) => setSchedule(current => ({ ...current, weeklyHolidays: current.weeklyHolidays.includes(day) ? current.weeklyHolidays.filter(d => d !== day) : [...current.weeklyHolidays, day] }));

  return <div className="fixed inset-0 z-[60] bg-slate-950/60 backdrop-blur-sm p-3 sm:p-6 flex items-center justify-center">
    <div className="w-full max-w-5xl max-h-[94vh] overflow-y-auto rounded-3xl bg-white shadow-2xl border border-slate-200">
      <div className="sticky top-0 z-10 bg-white border-b border-slate-100 p-5 flex items-center justify-between gap-3">
        <div><h2 className="text-lg font-extrabold text-slate-900">Leave & Schedule Management</h2><p className="text-xs text-slate-500">{employee.name} · {employee.employee_id}</p></div>
        <div className="flex items-center gap-2"><select value={year} onChange={e=>setYear(Number(e.target.value))} className="border rounded-xl px-3 py-2 text-xs">{[year-1,year,year+1].map(y=><option key={y} value={y}>{y}</option>)}</select><button onClick={onClose} className="p-2 rounded-xl hover:bg-slate-100" aria-label="Close"><X className="w-5 h-5"/></button></div>
      </div>
      <div className="p-5 space-y-4">
        {error && <div role="alert" className="rounded-xl bg-rose-50 border border-rose-200 text-rose-700 p-3 text-xs">{error}</div>}
        {notice && <div role="status" className="rounded-xl bg-emerald-50 border border-emerald-200 text-emerald-700 p-3 text-xs">{notice}</div>}
        <div className="flex flex-wrap gap-2">
          {([['balances','Balances'],['record','Record leave'],['adjust','Adjust balance'],['schedule','Work schedule'],['history','History']] as const).map(([key,label])=><button key={key} onClick={()=>setTab(key)} className={`px-3 py-2 rounded-xl text-xs font-semibold border ${tab===key?'bg-slate-900 text-white border-slate-900':'bg-white text-slate-600 border-slate-200 hover:bg-slate-50'}`}>{label}</button>)}
        </div>
        {loading ? <div className="p-12 text-center text-slate-500 text-sm"><RefreshCw className="w-5 h-5 animate-spin mx-auto mb-2"/>Loading employee leave records…</div> : data && <>
          {tab==='balances' && <div className="space-y-4">
            <div className="grid grid-cols-1 sm:grid-cols-3 gap-3">
              {data.balances.map(b=>{const remaining=Number(b.allocated_days)-Number(b.used_days)-Number(b.pending_days);return <div key={b.category_id} className="rounded-2xl border border-slate-200 p-4"><div className="font-bold text-sm" style={{color:b.color}}>{b.name}</div><div className="grid grid-cols-3 gap-2 mt-3 text-center"><div><div className="text-xl font-black">{b.requires_balance?b.allocated_days:'∞'}</div><div className="text-[10px] text-slate-500">Allocated</div></div><div><div className="text-xl font-black">{b.used_days}</div><div className="text-[10px] text-slate-500">Taken</div></div><div><div className="text-xl font-black text-teal-700">{b.requires_balance?Math.max(0,remaining).toFixed(2).replace(/\.00$/,''):'∞'}</div><div className="text-[10px] text-slate-500">Remaining</div></div></div><div className="text-[10px] text-slate-500 mt-2">Pending: {b.pending_days} days · {b.paid?'Paid':'Unpaid'}</div></div>;})}
            </div>
            <div className="rounded-2xl border border-slate-200 overflow-hidden"><div className="p-4 bg-slate-50 font-bold text-sm">Edit recurring annual entitlement · {year}<p className="mt-1 font-normal text-[11px] text-slate-500">The annual entitlement is inherited by future years until changed. Allocated balance may also include carry-forward or one-off adjustments.</p></div><div className="p-3 border-b border-slate-100"><label className="block text-xs font-semibold">Reason for changing entitlement<input required minLength={5} value={entitlementReason} onChange={e=>setEntitlementReason(e.target.value)} placeholder="e.g. Employment contract amendment" className="mt-1 w-full border border-slate-200 rounded-lg px-3 py-2"/></label></div><div className="divide-y divide-slate-100">{data.balances.map(b=><div key={b.category_id} className="p-3 flex flex-col sm:flex-row sm:items-center gap-3"><div className="flex-1"><div className="font-semibold text-sm">{b.name}</div><div className="text-[10px] text-slate-500">Allocated {b.allocated_days} · Used {b.used_days} · Pending {b.pending_days}</div></div><label className="w-full sm:w-32 text-[10px] font-semibold text-slate-500">Annual days<input type="number" min="0" max="366" step="0.5" disabled={!b.requires_balance} value={allowances[b.category_id]??'0'} onChange={e=>setAllowances(old=>({...old,[b.category_id]:e.target.value}))} className="mt-1 w-full border border-slate-200 rounded-lg px-3 py-2 text-xs disabled:bg-slate-100"/></label><button onClick={()=>saveEntitlement(b)} disabled={saving||!b.requires_balance} className="inline-flex items-center justify-center gap-1 rounded-lg bg-teal-700 text-white px-3 py-2 text-xs font-semibold disabled:opacity-40"><Save className="w-3.5 h-3.5"/>Save</button></div>)}</div></div>
            <p className="text-[11px] text-slate-500">Leave requests deduct working days only. Weekly offs and full-day company holidays are excluded according to the organisation policy. Unpaid leave is tracked without a quota.</p>
          </div>}
          {tab==='record' && <form onSubmit={recordLeave} className="max-w-2xl rounded-2xl border border-slate-200 p-4 space-y-3"><h3 className="font-bold text-sm">Record leave taken</h3><p className="text-xs text-slate-500">Use this when an employee took leave without submitting an application. This creates an approved, auditable record.</p><label className="block text-xs font-semibold">Leave category<select value={categoryId} onChange={e=>setCategoryId(e.target.value)} className="mt-1 w-full border rounded-xl p-2.5">{data.balances.map(b=><option key={b.category_id} value={b.category_id}>{b.name}</option>)}</select></label><div className="grid grid-cols-2 gap-3"><label className="text-xs font-semibold">Start date<input type="date" required value={startDate} onChange={e=>{setStartDate(e.target.value);if(endDate<e.target.value)setEndDate(e.target.value);}} className="mt-1 w-full border rounded-xl p-2.5"/></label><label className="text-xs font-semibold">End date<input type="date" required min={startDate} disabled={halfDay} value={halfDay?startDate:endDate} onChange={e=>setEndDate(e.target.value)} className="mt-1 w-full border rounded-xl p-2.5 disabled:bg-slate-100"/></label></div><label className="flex gap-2 items-center text-xs"><input type="checkbox" checked={halfDay} onChange={e=>setHalfDay(e.target.checked)}/> Half-day leave (0.5 working day)</label>{halfDay&&<select value={halfDayType} onChange={e=>setHalfDayType(e.target.value as 'first_half'|'second_half')} className="border rounded-xl p-2 text-xs"><option value="first_half">First half</option><option value="second_half">Second half</option></select>}<label className="block text-xs font-semibold">Reason / HR note<textarea required minLength={3} value={reason} onChange={e=>setReason(e.target.value)} rows={3} className="mt-1 w-full border rounded-xl p-2.5"/></label><button disabled={saving} className="bg-teal-700 text-white rounded-xl px-4 py-2.5 text-xs font-bold disabled:opacity-50">{saving?'Saving…':'Record leave and deduct balance'}</button></form>}
          {tab==='adjust' && <form onSubmit={adjustBalance} className="max-w-2xl rounded-2xl border border-slate-200 p-4 space-y-3"><h3 className="font-bold text-sm">Manual balance adjustment</h3><label className="block text-xs font-semibold">Leave category<select value={categoryId} onChange={e=>setCategoryId(e.target.value)} className="mt-1 w-full border rounded-xl p-2.5">{data.balances.map(b=><option key={b.category_id} value={b.category_id}>{b.name}</option>)}</select></label><label className="block text-xs font-semibold">Adjustment type<select value={adjustmentType} onChange={e=>setAdjustmentType(e.target.value as 'allocation'|'usage')} className="mt-1 w-full border rounded-xl p-2.5"><option value="usage">Correct leave used (taken / restored)</option><option value="allocation">Change allocated entitlement</option></select></label><label className="block text-xs font-semibold">Days (+ add, − subtract)<input type="number" required step="0.5" min="-366" max="366" value={adjustmentDays} onChange={e=>setAdjustmentDays(e.target.value)} className="mt-1 w-full border rounded-xl p-2.5"/></label><label className="block text-xs font-semibold">Reason<textarea required minLength={3} value={adjustmentReason} onChange={e=>setAdjustmentReason(e.target.value)} rows={3} className="mt-1 w-full border rounded-xl p-2.5"/></label><button disabled={saving} className="bg-teal-700 text-white rounded-xl px-4 py-2.5 text-xs font-bold disabled:opacity-50">{saving?'Saving…':'Save adjustment'}</button></form>}
          {tab==='schedule' && <form onSubmit={saveSchedule} className="max-w-3xl rounded-2xl border border-slate-200 p-4 space-y-4"><h3 className="font-bold text-sm">Employee-specific work schedule</h3><p className="text-xs text-slate-500">Overrides the organisation's weekly offs and working hours for this employee.</p><div className="flex flex-wrap gap-2">{daysOfWeek.map(day=><button type="button" key={day} onClick={()=>toggleDay(day)} className={`rounded-lg px-3 py-2 text-xs font-semibold border ${schedule.weeklyHolidays.includes(day)?'bg-slate-900 text-white border-slate-900':'bg-white border-slate-200 text-slate-600'}`}>{day}</button>)}</div><div className="grid grid-cols-2 sm:grid-cols-4 gap-3"><label className="text-xs font-semibold">Effective from<input type="date" required value={schedule.effectiveFrom||today()} onChange={e=>setSchedule({...schedule,effectiveFrom:e.target.value})} className="mt-1 w-full border rounded-lg p-2"/></label><label className="text-xs font-semibold">Start<input type="time" required value={schedule.workStartTime} onChange={e=>setSchedule({...schedule,workStartTime:e.target.value})} className="mt-1 w-full border rounded-lg p-2"/></label><label className="text-xs font-semibold">End<input type="time" required value={schedule.workEndTime} onChange={e=>setSchedule({...schedule,workEndTime:e.target.value})} className="mt-1 w-full border rounded-lg p-2"/></label><label className="text-xs font-semibold">Grace minutes<input type="number" min="0" max="240" required value={schedule.gracePeriodMinutes} onChange={e=>setSchedule({...schedule,gracePeriodMinutes:Number(e.target.value)})} className="mt-1 w-full border rounded-lg p-2"/></label><label className="text-xs font-semibold">Scheduled minutes<input type="number" min="60" max="1440" required value={schedule.scheduledDurationMinutes} onChange={e=>setSchedule({...schedule,scheduledDurationMinutes:Number(e.target.value)})} className="mt-1 w-full border rounded-lg p-2"/></label><label className="text-xs font-semibold">Half-day hours<input type="number" min="0.5" max="12" step="0.5" required value={schedule.halfDayHours} onChange={e=>setSchedule({...schedule,halfDayHours:Number(e.target.value)})} className="mt-1 w-full border rounded-lg p-2"/></label></div><button disabled={saving} className="bg-teal-700 text-white rounded-xl px-4 py-2.5 text-xs font-bold disabled:opacity-50">{saving?'Saving…':'Save employee schedule'}</button></form>}
          {tab==='history' && <div className="space-y-4"><div className="rounded-2xl border border-slate-200 overflow-hidden"><div className="p-3 bg-slate-50 font-bold text-sm flex items-center gap-2"><History className="w-4 h-4"/>Leave records</div>{data.history.length===0?<p className="p-5 text-xs text-slate-500">No leave records for this year.</p>:<div className="divide-y">{data.history.map(row=><div key={row.id} className="p-3 flex flex-wrap justify-between gap-2 text-xs"><div><div className="font-semibold">{row.category_name} · {row.days_count} day(s)</div><div className="text-slate-500">{row.start_date}{row.end_date!==row.start_date?` to ${row.end_date}`:''}{row.is_half_day?` · ${row.half_day_type==='second_half'?'Second half':'First half'}`:''} · {row.source==='admin_recorded'?'Recorded by HR':'Employee request'}</div><div className="text-slate-500">{row.reason}</div></div><span className={`h-fit rounded-full px-2 py-1 font-bold ${row.status==='approved'?'bg-emerald-50 text-emerald-700':row.status==='pending'?'bg-amber-50 text-amber-700':'bg-slate-100 text-slate-600'}`}>{row.status}</span></div>)}</div>}</div><div className="rounded-2xl border border-slate-200 overflow-hidden"><div className="p-3 bg-slate-50 font-bold text-sm">Balance transaction ledger</div>{data.transactions.length===0?<p className="p-5 text-xs text-slate-500">No balance transactions for this year.</p>:<div className="divide-y">{data.transactions.map(row=><div key={row.id} className="p-3 flex justify-between gap-3 text-xs"><div><div className="font-semibold">{row.category_name} · {row.transaction_type.replaceAll('_',' ')}</div><div className="text-slate-500">{row.reason} · {new Date(row.created_at).toLocaleDateString('en-GB',{timeZone:'Asia/Dhaka'})}</div></div><strong className={row.days_delta>=0?'text-emerald-700':'text-rose-700'}>{row.days_delta>0?'+':''}{row.days_delta} days</strong></div>)}</div>}</div></div>}
        </>}
      </div>
    </div>
  </div>;
};
