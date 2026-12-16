import { useWorkforceRevision } from '../../api/workforce-refresh';
import React, { useState, useEffect } from 'react';
import { apiRequest } from '../../api/client';
import { LeaveCategory, AnnualLeaveSummary } from '../../types';
import { Palmtree, X, Check, AlertCircle } from 'lucide-react';

interface ApplyLeaveModalProps {
  isOpen: boolean;
  onClose: () => void;
  onSuccess: () => void;
}

export const ApplyLeaveModal: React.FC<ApplyLeaveModalProps> = ({ isOpen, onClose, onSuccess }) => {
  const workforceRevision=useWorkforceRevision();
  const [categories, setCategories] = useState<LeaveCategory[]>([]);
  const [annualLeave, setAnnualLeave] = useState<AnnualLeaveSummary|null>(null);
  const [selectedCat, setSelectedCat] = useState('');
  const [startDate, setStartDate] = useState('');
  const [endDate, setEndDate] = useState('');
  const [isHalfDay, setIsHalfDay] = useState(false);
  const [halfDayType, setHalfDayType] = useState<'first_half' | 'second_half'>('first_half');
  const [reason, setReason] = useState('');

  const [loading, setLoading] = useState(false);
  const [error, setError] = useState('');
  const [success, setSuccess] = useState('');
  const [estimate, setEstimate] = useState<{days_count:number;days_by_year:Record<string,number>;chargeable_dates:Array<{date:string;days:number}>;excluded_dates:Array<{date:string;reason:string}>}|null>(null);
  const [estimateError, setEstimateError] = useState('');
  const [estimateLoading, setEstimateLoading] = useState(false);

  useEffect(() => {
    if (isOpen) {
      apiRequest<{ categories: LeaveCategory[] }>('/api/leaves/categories')
        .then(res => {
          setCategories(res.categories || []);
          setSelectedCat(current=>res.categories?.some(c=>c.id===current)?current:(res.categories?.[0]?.id||''));
        })
        .catch(console.error);

      apiRequest<{ annualLeave: AnnualLeaveSummary }>('/api/leaves/balances')
        .then(res => setAnnualLeave(res.annualLeave))
        .catch(console.error);

    }
  }, [isOpen,workforceRevision]);

  useEffect(()=>{
    if(!isOpen)return;
    const today=new Intl.DateTimeFormat('en-CA',{timeZone:'Asia/Dhaka',year:'numeric',month:'2-digit',day:'2-digit'}).format(new Date());
    setStartDate(today);setEndDate(today);
  },[isOpen]);

  useEffect(() => {
    if (!isOpen || !startDate || !endDate) return;
    let active = true;
    setEstimateLoading(true);
    setEstimate(null);
    setEstimateError('');
    apiRequest<{days_count:number;days_by_year:Record<string,number>;chargeable_dates:Array<{date:string;days:number}>;excluded_dates:Array<{date:string;reason:string}>}>('/api/leaves/estimate', {
      method: 'POST', body: JSON.stringify({ start_date: startDate, end_date: isHalfDay ? startDate : endDate, is_half_day: isHalfDay }),
    }).then(result => { if (active) setEstimate(result); })
      .catch(err => { if (active) { setEstimate(null); setEstimateError(err instanceof Error ? err.message : 'Unable to estimate working days.'); } })
      .finally(() => { if (active) setEstimateLoading(false); });
    return () => { active = false; };
  }, [isOpen, startDate, endDate, isHalfDay,workforceRevision]);

  if (!isOpen) return null;

  const category=categories.find(c=>c.id===selectedCat);
  const remainingDays=category&&Number(category.requires_balance??1)===1&&annualLeave
    ? Number(Number(annualLeave.remaining_days).toFixed(2)):null;

  const handleSubmit = async (e: React.FormEvent) => {
    e.preventDefault();
    setError('');
    setSuccess('');
    setLoading(true);

    try {
      await apiRequest('/api/leaves/requests', {
        method: 'POST',
        body: JSON.stringify({
          category_id: selectedCat,
          start_date: startDate,
          end_date: isHalfDay ? startDate : endDate,
          is_half_day: isHalfDay,
          half_day_type: isHalfDay ? halfDayType : null,
          reason,
        }),
      });

      setSuccess('Leave request submitted successfully.');
      setTimeout(() => {
        onSuccess();
        onClose();
      }, 1000);
    } catch (err: unknown) {
      setError(err instanceof Error ? err.message : 'Failed to submit leave request');
    } finally {
      setLoading(false);
    }
  };

  return (
    <div className="fixed inset-0 z-50 flex items-center justify-center bg-slate-900/60 backdrop-blur-xs p-4">
      <div className="w-full max-w-md rounded-3xl bg-white p-6 shadow-2xl border border-slate-100 max-h-[90vh] overflow-y-auto">
        <div className="flex items-center justify-between pb-3 border-b border-slate-100 mb-4">
          <div className="flex items-center gap-2">
            <div className="w-8 h-8 rounded-xl bg-teal-50 text-teal-700 flex items-center justify-center">
              <Palmtree className="w-4 h-4 text-teal-600" />
            </div>
            <h3 className="text-base font-bold text-slate-900">Apply for Leave</h3>
          </div>
          <button
            onClick={onClose}
            className="text-slate-400 hover:text-slate-600 p-1 rounded-lg cursor-pointer"
          >
            <X className="w-5 h-5" />
          </button>
        </div>

        {error && (
          <div className="mb-3 p-3 rounded-xl bg-rose-50 text-rose-700 text-xs font-medium flex items-center gap-2">
            <AlertCircle className="w-4 h-4 flex-shrink-0" />
            <span>{error}</span>
          </div>
        )}
        {success && (
          <div className="mb-3 p-3 rounded-xl bg-emerald-50 text-emerald-700 text-xs font-medium flex items-center gap-2">
            <Check className="w-4 h-4 flex-shrink-0" />
            <span>{success}</span>
          </div>
        )}

        <form onSubmit={handleSubmit} className="space-y-4 text-xs">
          {/* Category */}
          <div>
            <div className="flex items-center justify-between mb-1">
              <label className="font-semibold text-slate-700">Leave Category</label>
              {remainingDays !== null && (
                <span className="text-[11px] font-bold text-teal-700">
                  {remainingDays} days remaining this year
                </span>
              )}
            </div>
            <select
              value={selectedCat}
              onChange={e => setSelectedCat(e.target.value)}
              className="w-full px-3 py-2 rounded-xl border border-slate-200 focus:outline-none focus:border-teal-500 font-medium"
            >
              {categories.map(c => (
                <option key={c.id} value={c.id}>
                  {c.name}{Number(c.requires_balance??1)===0?' (unpaid)':''}
                </option>
              ))}
            </select>
          </div>

          {/* Half day toggle */}
          <div className="p-3 rounded-2xl bg-slate-50 border border-slate-100 space-y-2">
            <label className="flex items-center gap-2 cursor-pointer font-semibold text-slate-800">
              <input
                type="checkbox"
                checked={isHalfDay}
                onChange={e => setIsHalfDay(e.target.checked)}
                className="w-4 h-4 text-teal-600 rounded focus:ring-teal-500"
              />
              <span>Apply for Half-Day (0.5 day deduction)</span>
            </label>

            {isHalfDay && (
              <div className="grid grid-cols-2 gap-2 pt-1">
                <button
                  type="button"
                  onClick={() => setHalfDayType('first_half')}
                  className={`py-1.5 px-3 rounded-xl text-xs font-bold transition cursor-pointer border ${
                    halfDayType === 'first_half'
                      ? 'bg-teal-600 text-white border-teal-600 shadow-xs'
                      : 'bg-white text-slate-700 border-slate-200'
                  }`}
                >
                  First Half (Morning)
                </button>
                <button
                  type="button"
                  onClick={() => setHalfDayType('second_half')}
                  className={`py-1.5 px-3 rounded-xl text-xs font-bold transition cursor-pointer border ${
                    halfDayType === 'second_half'
                      ? 'bg-teal-600 text-white border-teal-600 shadow-xs'
                      : 'bg-white text-slate-700 border-slate-200'
                  }`}
                >
                  Second Half (Afternoon)
                </button>
              </div>
            )}
          </div>

          {/* Dates */}
          <div className="grid grid-cols-2 gap-3">
            <div>
              <label className="block font-semibold text-slate-700 mb-1">
                {isHalfDay ? 'Date' : 'Start Date'}
              </label>
              <input
                type="date"
                required
                value={startDate}
                onChange={e => {
                  setStartDate(e.target.value);
                  if (isHalfDay || endDate < e.target.value) {
                    setEndDate(e.target.value);
                  }
                }}
                className="w-full px-3 py-2 rounded-xl border border-slate-200 focus:outline-none focus:border-teal-500"
              />
            </div>

            {!isHalfDay && (
              <div>
                <label className="block font-semibold text-slate-700 mb-1">End Date</label>
                <input
                  type="date"
                  required
                  value={endDate}
                  min={startDate}
                  onChange={e => setEndDate(e.target.value)}
                  className="w-full px-3 py-2 rounded-xl border border-slate-200 focus:outline-none focus:border-teal-500"
                />
              </div>
            )}
          </div>

          <div className="rounded-2xl border border-slate-200 bg-slate-50 p-3 space-y-2">
            <div className="flex items-center justify-between gap-2"><span className="text-xs font-bold text-slate-800">Working-day deduction preview</span>{estimateLoading ? <span className="text-[10px] text-slate-500">Calculating…</span> : estimate && <span className="text-sm font-black text-teal-700">{estimate.days_count} day(s)</span>}</div>
            {estimateError && <p className="text-[11px] text-rose-700">{estimateError}</p>}
            {estimate && <><p className="text-[10px] text-slate-500">Year breakdown: {Object.entries(estimate.days_by_year).map(([year,days])=>`${year}: ${days}`).join(' · ')}. Only chargeable working days are deducted. Weekly offs and full-day company holidays are excluded under the current policy.</p><div className="flex flex-wrap gap-1">{estimate.chargeable_dates.slice(0,14).map(item=><span key={item.date} className="rounded-md bg-white border px-2 py-1 text-[10px] text-slate-700">{item.date}{item.days===0.5?' · ½ day':''}</span>)}{estimate.chargeable_dates.length>14&&<span className="text-[10px] text-slate-500">+{estimate.chargeable_dates.length-14} more</span>}</div>{estimate.excluded_dates.length>0&&<div className="text-[10px] text-slate-500">Excluded ({estimate.excluded_dates.length}): {estimate.excluded_dates.slice(0,8).map(item=>`${item.date} (${item.reason})`).join(' · ')}{estimate.excluded_dates.length>8?' · …':''}</div>}</>}
          </div>

          {/* Reason */}
          <div>
            <label className="block font-semibold text-slate-700 mb-1">Reason / Notes</label>
            <textarea
              rows={3}
              value={reason}
              onChange={e => setReason(e.target.value)}
              placeholder="Brief explanation for records..."
              className="w-full px-3 py-2 rounded-xl border border-slate-200 focus:outline-none focus:border-teal-500"
            />
          </div>

          <div className="pt-2 flex items-center justify-end gap-2 border-t border-slate-100">
            <button
              type="button"
              onClick={onClose}
              className="px-4 py-2 rounded-xl font-semibold text-slate-600 hover:bg-slate-100 cursor-pointer"
            >
              Cancel
            </button>
            <button
              type="submit"
              disabled={loading}
              className="px-5 py-2 rounded-xl font-bold text-white bg-teal-600 hover:bg-teal-700 transition cursor-pointer disabled:opacity-50"
            >
              {loading ? 'Submitting...' : 'Submit Request'}
            </button>
          </div>
        </form>
      </div>
    </div>
  );
};
