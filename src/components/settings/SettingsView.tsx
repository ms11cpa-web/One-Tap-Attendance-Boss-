import { useWorkforceRevision } from '../../api/workforce-refresh';
import React, { useState, useEffect, useRef } from 'react';
import { AccountSecurity } from './AccountSecurity';
import { useAuth } from '../../context/AuthContext';
import { apiRequest } from '../../api/client';
import { OfficeSettings, Holiday } from '../../types';
import {
  Settings,
  MapPin,
  Clock,
  Calendar,
  Save,
  CheckCircle2,
  AlertCircle,
  Plus,
  Trash2,
  RefreshCw,
} from 'lucide-react';

const todayDhaka=()=>new Intl.DateTimeFormat('en-CA',{timeZone:'Asia/Dhaka',year:'numeric',month:'2-digit',day:'2-digit'}).format(new Date());

export const SettingsView: React.FC = () => {
  const { user } = useAuth();
  const workforceRevision=useWorkforceRevision();
  const lastRevision=useRef(workforceRevision);
  const settingsDirty=useRef(false);
  const savingRef=useRef(false);
  const [loading, setLoading] = useState(true);
  const [saving, setSaving] = useState(false);
  const [statusMsg, setStatusMsg] = useState<{ type: 'success' | 'error'; text: string } | null>(null);

  // Office settings
  const [companyName, setCompanyName] = useState('Boss Technologies Ltd');
  const [officeName, setOfficeName] = useState('Dhaka Headquarters — Gulshan 2');
  const [latitude, setLatitude] = useState(23.7925);
  const [longitude, setLongitude] = useState(90.4078);
  const [permittedRadius, setPermittedRadius] = useState(300);
  const [maxAccuracy, setMaxAccuracy] = useState(100);
  const [scheduleEffectiveDate,setScheduleEffectiveDate]=useState(todayDhaka);
  const [activeEffectiveDate,setActiveEffectiveDate]=useState<string|null>(null);
  const [recalculateAttendance,setRecalculateAttendance]=useState(true);
  const [workStartTime, setWorkStartTime] = useState('11:00');
  const [workEndTime, setWorkEndTime] = useState('19:00');
  const [gracePeriod, setGracePeriod] = useState(15);
  const [weeklyHolidays, setWeeklyHolidays] = useState<string[]>(['Friday', 'Saturday']);
  const [excludeWeeklyLeave, setExcludeWeeklyLeave] = useState(true);
  const [excludePublicLeave, setExcludePublicLeave] = useState(true);
  const [carryForwardEnabled, setCarryForwardEnabled] = useState(false);
  const [carryForwardLimit, setCarryForwardLimit] = useState(0);
  const [prorateNewJoiners, setProrateNewJoiners] = useState(true);
  const [halfDayHours, setHalfDayHours] = useState(4);
  const [overtimePolicy,setOvertimePolicy]=useState<'approval_required'|'auto_approve'>('approval_required');
  const [newHolFullDay, setNewHolFullDay] = useState(true);

  // Holidays
  const [holidays, setHolidays] = useState<Holiday[]>([]);
  const [newHolName, setNewHolName] = useState('');
  const [newHolStartDate, setNewHolStartDate] = useState('');
  const [newHolEndDate, setNewHolEndDate] = useState('');
  const [newHolDesc, setNewHolDesc] = useState('');
  const [addingHol, setAddingHol] = useState(false);
  const [editingHoliday,setEditingHoliday] = useState<Holiday|null>(null);

  const fetchSettingsAndHolidays = async () => {
    setLoading(true);
    try {
      const [sRes, hRes] = await Promise.all([
        apiRequest<{ settings: OfficeSettings }>('/api/settings'),
        apiRequest<{ holidays: Holiday[] }>('/api/holidays'),
      ]);

      if (sRes.settings) {
        setCompanyName(sRes.settings.company_name);
        setOfficeName(sRes.settings.office_name);
        setLatitude(sRes.settings.office_latitude);
        setLongitude(sRes.settings.office_longitude);
        setPermittedRadius(sRes.settings.permitted_radius_meters);
        setMaxAccuracy(sRes.settings.max_gps_accuracy_meters);
        setActiveEffectiveDate(sRes.settings.schedule_effective_from??null);
        setWorkStartTime(sRes.settings.work_start_time);
        setWorkEndTime(sRes.settings.work_end_time);
        setGracePeriod(sRes.settings.grace_period_minutes);
        setExcludeWeeklyLeave(Number(sRes.settings.exclude_weekly_holidays_from_leave ?? 1) === 1);
        setExcludePublicLeave(Number(sRes.settings.exclude_public_holidays_from_leave ?? 1) === 1);
        setCarryForwardEnabled(Number(sRes.settings.carry_forward_enabled ?? 0) === 1);
        setCarryForwardLimit(Number(sRes.settings.carry_forward_limit ?? 0));
        setProrateNewJoiners(Number(sRes.settings.prorate_new_joiners ?? 1) === 1);
        setHalfDayHours(Number(sRes.settings.half_day_hours ?? 4));
        setOvertimePolicy(sRes.settings.overtime_policy==='auto_approve'?'auto_approve':'approval_required');
        try {
          const arr = JSON.parse(sRes.settings.weekly_holidays);
          if (Array.isArray(arr)) setWeeklyHolidays(arr);
        } catch {
          // fallback
        }
      }

      setHolidays(hRes.holidays || []);
      return true;
    } catch (err) {
      setStatusMsg({type:'error',text:err instanceof Error?err.message:'Failed to load settings.'});
      return false;
    } finally {
      setLoading(false);
    }
  };

  useEffect(() => {
    fetchSettingsAndHolidays();
  }, []);

  const reloadHolidays=async()=>{
    try{const result=await apiRequest<{holidays:Holiday[]}>('/api/holidays');setHolidays(result.holidays||[]);return true;}
    catch(error){setStatusMsg({type:'error',text:error instanceof Error?error.message:'Unable to refresh holidays.'});return false;}
  };
  useEffect(()=>{
    if(lastRevision.current===workforceRevision)return;
    lastRevision.current=workforceRevision;
    if(savingRef.current)return;
    if(settingsDirty.current)void reloadHolidays();else void fetchSettingsAndHolidays();
  },[workforceRevision]);
  const handleSaveSettings = async (e: React.FormEvent) => {
    e.preventDefault();
    if(!scheduleEffectiveDate||scheduleEffectiveDate>todayDhaka()){
      setStatusMsg({type:'error',text:'Choose today or an earlier effective date for office working hours.'});return;
    }
    const backdated=scheduleEffectiveDate<todayDhaka();
    if(backdated&&!window.confirm(`Apply this office schedule from ${scheduleEffectiveDate} through today? Later office-default versions in this period will be corrected; personal overrides and approved leave remain unchanged. ${recalculateAttendance?'Completed attendance metrics will be recalculated using original punches.':'Completed attendance metrics will remain unchanged.'}`))return;
    savingRef.current=true;setSaving(true);
    setStatusMsg(null);

    try {
      const saved=await apiRequest<{recalculated_pending?:number;recalculated_attendance?:number;skipped_attendance?:number;reviewed_overtime?:number;schedule_effective_from?:string|null}>('/api/settings', {
        method: 'PUT',
        body: JSON.stringify({
          company_name: companyName,
          office_name: officeName,
          office_latitude: latitude,
          office_longitude: longitude,
          permitted_radius_meters: permittedRadius,
          max_gps_accuracy_meters: maxAccuracy,
          schedule_effective_from:scheduleEffectiveDate,
          recalculate_attendance:backdated&&recalculateAttendance,
          work_start_time: workStartTime,
          work_end_time: workEndTime,
          grace_period_minutes: gracePeriod,
          weekly_holidays: weeklyHolidays,
          exclude_weekly_holidays_from_leave: excludeWeeklyLeave,
          exclude_public_holidays_from_leave: excludePublicLeave,
          carry_forward_enabled: carryForwardEnabled,
          carry_forward_limit: carryForwardLimit,
          prorate_new_joiners: prorateNewJoiners,
          half_day_hours: halfDayHours,
          overtime_policy: overtimePolicy,
        }),
      });

      settingsDirty.current=false;
      setScheduleEffectiveDate(todayDhaka());
      const refreshed=await fetchSettingsAndHolidays();
      const count=Number(saved.recalculated_pending??0);
      setStatusMsg({type:refreshed?'success':'error',text:`Office policies saved.${saved.schedule_effective_from? ` Schedule effective from ${saved.schedule_effective_from}.`:''}${count? ` ${count} pending leave request(s) recalculated.`:''}${backdated&&recalculateAttendance? ` ${saved.recalculated_attendance??0} attendance record(s) recalculated.`:''}${saved.skipped_attendance? ` ${saved.skipped_attendance} incomplete or invalid attendance record(s) left unchanged.`:''}${saved.reviewed_overtime? ` Review ${saved.reviewed_overtime} previously reviewed overtime record(s); decisions were preserved.`:''}${refreshed?'':' Refresh failed; reload before editing again.'}`});
    } catch (err: unknown) {
      setStatusMsg({
        type: 'error',
        text: err instanceof Error ? err.message : 'Failed to save settings.',
      });
    } finally {
      savingRef.current=false;setSaving(false);
    }
  };

  const toggleDay = (day: string) => {
    settingsDirty.current=true;
    if (weeklyHolidays.includes(day)) {
      setWeeklyHolidays(weeklyHolidays.filter(d => d !== day));
    } else {
      setWeeklyHolidays([...weeklyHolidays, day]);
    }
  };

  const handleAddHoliday = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!newHolName || !newHolStartDate) return;
    setAddingHol(true);
    try {
      const result=await apiRequest<{recalculated_pending?:number}>('/api/holidays', {
        method: 'POST',
        body: JSON.stringify({
          name: newHolName,
          start_date: newHolStartDate,
          end_date: newHolEndDate || newHolStartDate,
          description: newHolDesc,
          is_full_day: newHolFullDay,
        }),
      });
      setNewHolName('');
      setNewHolStartDate('');
      setNewHolEndDate('');
      setNewHolDesc('');
      setNewHolFullDay(true);
      if(await reloadHolidays())setStatusMsg({type:'success',text:`Holiday added. ${Number(result.recalculated_pending??0)} pending leave request(s) recalculated.`});
    } catch (err) {
      setStatusMsg({type:'error',text:err instanceof Error?err.message:'Failed to add holiday.'});
    } finally {
      setAddingHol(false);
    }
  };

  const handleDeleteHoliday = async (id: string) => {
    if (!window.confirm('Delete this future holiday and recalculate affected pending leave requests?')) return;
    try {
      const result=await apiRequest<{recalculated_pending?:number}>(`/api/holidays/${id}`, { method: 'DELETE' });
      if(await reloadHolidays())setStatusMsg({type:'success',text:`Holiday deleted. ${Number(result.recalculated_pending??0)} pending leave request(s) recalculated.`});
    } catch (err) {
      setStatusMsg({type:'error',text:err instanceof Error?err.message:'Unable to delete holiday.'});
    }
  };

  if (loading) {
    return (
      <div className="flex flex-col items-center justify-center p-16 text-slate-500">
        <RefreshCw className="w-8 h-8 animate-spin text-teal-600 mb-3" />
        <p className="text-sm font-medium">Loading office policies...</p>
      </div>
    );
  }

  const allDays = ['Friday', 'Saturday', 'Sunday', 'Monday', 'Tuesday', 'Wednesday', 'Thursday'];
  const radiusPresets = [100, 150, 250, 300, 500];

  return (
    <div className="space-y-6 max-w-4xl">
      {/* Header */}
      <div>
        <h1 className="text-xl sm:text-2xl font-extrabold text-slate-900 tracking-tight">
          Office Policies & Geofencing Settings
        </h1>
        <p className="text-xs sm:text-sm text-slate-500">
          Super Admin configuration for GPS radius, working schedules, grace time, and weekly holidays.
        </p>
      </div>

      {(user?.role === 'super_admin' || user?.role === 'hr_admin') && <AccountSecurity />}

      {statusMsg && (
        <div
          className={`p-4 rounded-2xl text-xs font-semibold flex items-center gap-2.5 ${
            statusMsg.type === 'success'
              ? 'bg-emerald-50 text-emerald-800 border border-emerald-200'
              : 'bg-rose-50 text-rose-800 border border-rose-200'
          }`}
        >
          {statusMsg.type === 'success' ? (
            <CheckCircle2 className="w-4 h-4 text-emerald-600 flex-shrink-0" />
          ) : (
            <AlertCircle className="w-4 h-4 text-rose-600 flex-shrink-0" />
          )}
          <span>{statusMsg.text}</span>
        </div>
      )}

      <form onSubmit={handleSaveSettings} onChangeCapture={()=>{settingsDirty.current=true;}} className="space-y-6">
        {/* Section 1: Office & Geofencing */}
        <div className="bg-white rounded-3xl p-6 border border-slate-200 shadow-sm space-y-4">
          <div className="flex items-center gap-2.5 pb-3 border-b border-slate-100">
            <div className="w-8 h-8 rounded-xl bg-teal-50 text-teal-700 flex items-center justify-center">
              <MapPin className="w-4 h-4 text-teal-600" />
            </div>
            <h2 className="text-sm font-bold text-slate-900">Office Location & GPS Geofence</h2>
          </div>

          <div className="grid grid-cols-1 sm:grid-cols-2 gap-4 text-xs">
            <div>
              <label className="block font-semibold text-slate-700 mb-1">Company Legal Name</label>
              <input
                type="text"
                required
                value={companyName}
                onChange={e => setCompanyName(e.target.value)}
                className="w-full px-3 py-2 rounded-xl border border-slate-200 focus:outline-none focus:border-teal-500"
              />
            </div>
            <div>
              <label className="block font-semibold text-slate-700 mb-1">Office Name / Branch</label>
              <input
                type="text"
                required
                value={officeName}
                onChange={e => setOfficeName(e.target.value)}
                className="w-full px-3 py-2 rounded-xl border border-slate-200 focus:outline-none focus:border-teal-500"
              />
            </div>
          </div>

          <div className="grid grid-cols-1 sm:grid-cols-2 gap-4 text-xs">
            <div>
              <label className="block font-semibold text-slate-700 mb-1">Office Latitude</label>
              <input
                type="number"
                step="any"
                required
                value={latitude}
                onChange={e => setLatitude(parseFloat(e.target.value))}
                className="w-full px-3 py-2 rounded-xl border border-slate-200 focus:outline-none focus:border-teal-500 font-mono"
              />
              <span className="text-[10px] text-slate-400 mt-0.5 block">e.g. 23.7925 (Gulshan 2, Dhaka)</span>
            </div>
            <div>
              <label className="block font-semibold text-slate-700 mb-1">Office Longitude</label>
              <input
                type="number"
                step="any"
                required
                value={longitude}
                onChange={e => setLongitude(parseFloat(e.target.value))}
                className="w-full px-3 py-2 rounded-xl border border-slate-200 focus:outline-none focus:border-teal-500 font-mono"
              />
              <span className="text-[10px] text-slate-400 mt-0.5 block">e.g. 90.4078</span>
            </div>
          </div>

          {/* Permitted Radius Presets */}
          <div>
            <label className="block text-xs font-semibold text-slate-700 mb-1.5">
              Permitted Attendance Radius: <span className="text-teal-700 font-bold">{permittedRadius} metres</span>
            </label>
            <div className="flex flex-wrap items-center gap-2 mb-2">
              {radiusPresets.map(preset => (
                <button
                  type="button"
                  key={preset}
                  onClick={() => setPermittedRadius(preset)}
                  className={`px-3 py-1.5 rounded-xl text-xs font-bold transition cursor-pointer ${
                    permittedRadius === preset
                      ? 'bg-teal-600 text-white shadow-xs'
                      : 'bg-slate-100 text-slate-700 hover:bg-slate-200'
                  }`}
                >
                  {preset} m
                </button>
              ))}
            </div>
            <input
              type="range"
              min="50"
              max="1000"
              step="25"
              value={permittedRadius}
              onChange={e => setPermittedRadius(parseInt(e.target.value, 10))}
              className="w-full accent-teal-600"
            />
          </div>

          <div>
            <label className="block text-xs font-semibold text-slate-700 mb-1">
              Max Permitted Device GPS Accuracy: <span className="text-teal-700 font-bold">±{maxAccuracy} metres</span>
            </label>
            <input
              type="number"
              min="20"
              max="300"
              value={maxAccuracy}
              onChange={e => setMaxAccuracy(parseInt(e.target.value, 10))}
              className="w-36 px-3 py-2 text-xs rounded-xl border border-slate-200 focus:outline-none focus:border-teal-500"
            />
            <span className="text-[10px] text-slate-400 mt-1 block">
              Punches with accuracy margin worse than this threshold will be rejected to prevent spoofing.
            </span>
          </div>
        </div>

        {/* Section 2: Working Hours & Grace Period */}
        <div className="bg-white rounded-3xl p-6 border border-slate-200 shadow-sm space-y-4">
          <div className="flex items-center gap-2.5 pb-3 border-b border-slate-100">
            <div className="w-8 h-8 rounded-xl bg-teal-50 text-teal-700 flex items-center justify-center">
              <Clock className="w-4 h-4 text-teal-600" />
            </div>
            <h2 className="text-sm font-bold text-slate-900">Working Hours & Lateness Calculation</h2>
          </div>

          <div className="rounded-xl border border-teal-200 bg-teal-50 p-3 text-xs space-y-2">
            <p className="font-semibold text-slate-800">Current office schedule{activeEffectiveDate?` · Effective from ${activeEffectiveDate}`:''}</p>
            <label className="block font-semibold text-slate-700">Effective from
              <input type="date" required min="1970-01-02" max={todayDhaka()} value={scheduleEffectiveDate} onChange={e=>setScheduleEffectiveDate(e.target.value)} className="mt-1 block w-full sm:w-56 px-3 py-2 rounded-xl border border-slate-200"/>
            </label>
            <p className="text-slate-600">Select an earlier date to correct office working hours, grace, weekly off days and half-day hours retrospectively. Other office policies take effect today. Personal employee overrides remain in force.</p>
            {scheduleEffectiveDate&&scheduleEffectiveDate<todayDhaka()&&<label className="flex items-start gap-2 text-slate-800"><input type="checkbox" checked={recalculateAttendance} onChange={e=>setRecalculateAttendance(e.target.checked)} className="mt-0.5"/><span><strong>Recalculate completed attendance from original punches</strong><span className="block text-slate-600">Correct late, shortfall, status and calculated overtime. Original IN/OUT, GPS, approved leave and reviewed overtime are preserved.</span></span></label>}
          </div>
          <div className="grid grid-cols-1 sm:grid-cols-3 gap-4 text-xs">
            <div>
              <label className="block font-semibold text-slate-700 mb-1">Office Start Time</label>
              <input
                type="time"
                required
                value={workStartTime}
                onChange={e => setWorkStartTime(e.target.value)}
                className="w-full px-3 py-2 rounded-xl border border-slate-200 focus:outline-none focus:border-teal-500 font-mono"
              />
              <span className="text-[10px] text-slate-400 mt-0.5 block">Default: 11:00 AM</span>
            </div>

            <div>
              <label className="block font-semibold text-slate-700 mb-1">Office End Time</label>
              <input
                type="time"
                required
                value={workEndTime}
                onChange={e => setWorkEndTime(e.target.value)}
                className="w-full px-3 py-2 rounded-xl border border-slate-200 focus:outline-none focus:border-teal-500 font-mono"
              />
              <span className="text-[10px] text-slate-400 mt-0.5 block">Default: 07:00 PM (8 hours)</span>
            </div>

            <div>
              <label className="block font-semibold text-slate-700 mb-1">Grace Period (Minutes)</label>
              <input
                type="number"
                min="0"
                max="60"
                required
                value={gracePeriod}
                onChange={e => setGracePeriod(parseInt(e.target.value, 10))}
                className="w-full px-3 py-2 rounded-xl border border-slate-200 focus:outline-none focus:border-teal-500 font-mono"
              />
              <span className="text-[10px] text-slate-400 mt-0.5 block">
                Arrival up to {gracePeriod} mins past start is not late
              </span>
            </div>
          </div>
        </div>

        {/* Section 3: Weekly Holidays (Weekends) */}
        <div className="bg-white rounded-3xl p-6 border border-slate-200 shadow-sm space-y-4">
          <div className="flex items-center gap-2.5 pb-3 border-b border-slate-100">
            <div className="w-8 h-8 rounded-xl bg-teal-50 text-teal-700 flex items-center justify-center">
              <Calendar className="w-4 h-4 text-teal-600" />
            </div>
            <div>
              <h2 className="text-sm font-bold text-slate-900">Weekly Off Days (Non-Working Days)</h2>
              <p className="text-xs text-slate-500">Days selected below will never be marked as absences.</p>
            </div>
          </div>

          <div className="flex flex-wrap items-center gap-2">
            {allDays.map(day => {
              const active = weeklyHolidays.includes(day);
              return (
                <button
                  type="button"
                  key={day}
                  onClick={() => toggleDay(day)}
                  className={`px-4 py-2 rounded-xl text-xs font-bold transition cursor-pointer border ${
                    active
                      ? 'bg-slate-900 text-white border-slate-900 shadow-sm'
                      : 'bg-white text-slate-600 border-slate-200 hover:bg-slate-50'
                  }`}
                >
                  {day}
                </button>
              );
            })}
          </div>
          <div className="grid grid-cols-1 sm:grid-cols-2 gap-3 pt-2 border-t border-slate-100">
            <label className="flex items-start gap-2 text-xs text-slate-700"><input type="checkbox" checked={excludeWeeklyLeave} onChange={e=>setExcludeWeeklyLeave(e.target.checked)} className="mt-0.5"/><span><strong>Exclude weekly off days from leave deductions</strong><span className="block text-[10px] text-slate-500">Friday/Saturday (or configured days) do not consume leave allowance.</span></span></label>
            <label className="flex items-start gap-2 text-xs text-slate-700"><input type="checkbox" checked={excludePublicLeave} onChange={e=>setExcludePublicLeave(e.target.checked)} className="mt-0.5"/><span><strong>Exclude full-day company holidays from leave deductions</strong><span className="block text-[10px] text-slate-500">Half-day company holidays remain chargeable for the working half.</span></span></label>
            <label className="flex items-start gap-2 text-xs text-slate-700"><input type="checkbox" checked={carryForwardEnabled} onChange={e=>setCarryForwardEnabled(e.target.checked)} className="mt-0.5"/><span><strong>Carry forward unused leave</strong><span className="block text-[10px] text-slate-500">Applied when the next leave-year balance is first initialized.</span></span></label>
            <label className="flex items-start gap-2 text-xs text-slate-700"><input type="checkbox" checked={prorateNewJoiners} onChange={e=>setProrateNewJoiners(e.target.checked)} className="mt-0.5"/><span><strong>Prorate default allowance for mid-year joiners</strong><span className="block text-[10px] text-slate-500">Only affects a newly initialized balance for that year.</span></span></label>
          </div>
          <div className="grid grid-cols-1 sm:grid-cols-3 gap-3 pt-1">
            <label className="text-xs font-semibold text-slate-700">Overtime policy<select value={overtimePolicy} onChange={e=>setOvertimePolicy(e.target.value as 'approval_required'|'auto_approve')} className="mt-1 w-full px-3 py-2 rounded-xl border border-slate-200"><option value="approval_required">Manager approval required</option><option value="auto_approve">Automatically approve calculated overtime</option></select><span className="block text-[10px] text-slate-500">Only approved minutes are included as payroll-eligible overtime.</span></label>
            <label className="text-xs font-semibold text-slate-700">Half-day threshold (hours)<input type="number" min="0.5" max="12" step="0.5" value={halfDayHours} onChange={e=>setHalfDayHours(Number(e.target.value))} className="mt-1 w-full px-3 py-2 rounded-xl border border-slate-200"/></label>
            <label className="text-xs font-semibold text-slate-700">Carry-forward cap (days)<input type="number" min="0" max="366" step="0.5" value={carryForwardLimit} onChange={e=>setCarryForwardLimit(Number(e.target.value))} disabled={!carryForwardEnabled} className="mt-1 w-full px-3 py-2 rounded-xl border border-slate-200 disabled:opacity-50"/><span className="block text-[10px] text-slate-500">0 means no cap.</span></label>
          </div>
        </div>

        <div className="flex items-center justify-end">
          <button
            type="submit"
            disabled={saving}
            className="inline-flex items-center gap-2 px-6 py-2.5 rounded-2xl bg-teal-600 hover:bg-teal-700 text-white font-bold text-xs sm:text-sm shadow-md transition cursor-pointer disabled:opacity-50"
          >
            <Save className="w-4 h-4" />
            <span>{saving ? 'Saving...' : 'Save Office Settings'}</span>
          </button>
        </div>
      </form>

      {/* Section 4: Public & Company Holidays Manager */}
      <div className="bg-white rounded-3xl p-6 border border-slate-200 shadow-sm space-y-4">
        <div className="flex items-center justify-between pb-3 border-b border-slate-100">
          <div>
            <h2 className="text-sm font-bold text-slate-900">Public & Company Holidays</h2>
            <p className="text-xs text-slate-500">Official scheduled holidays excluded from absence counts.</p>
          </div>
        </div>

        {/* Add Holiday Form */}
        <form onSubmit={handleAddHoliday} className="grid grid-cols-1 sm:grid-cols-5 gap-3 text-xs bg-slate-50 p-4 rounded-2xl border border-slate-100">
          <div>
            <label className="block font-semibold text-slate-700 mb-1">Holiday Name</label>
            <input
              type="text"
              required
              placeholder="e.g. Shab-e-Barat"
              value={newHolName}
              onChange={e => setNewHolName(e.target.value)}
              className="w-full px-3 py-2 rounded-xl border border-slate-200 focus:outline-none focus:border-teal-500 bg-white"
            />
          </div>
          <div>
            <label className="block font-semibold text-slate-700 mb-1">Start date</label>
            <input
              type="date"
              required
              value={newHolStartDate}
              onChange={e => setNewHolStartDate(e.target.value)}
              className="w-full px-3 py-2 rounded-xl border border-slate-200 focus:outline-none focus:border-teal-500 bg-white"
            />
          </div>
          <div>
            <label className="block font-semibold text-slate-700 mb-1">End date (optional)</label>
            <input
              type="date"
              min={newHolStartDate || undefined}
              value={newHolEndDate}
              onChange={e => setNewHolEndDate(e.target.value)}
              className="w-full px-3 py-2 rounded-xl border border-slate-200 focus:outline-none focus:border-teal-500 bg-white"
            />
          </div>
          <div>
            <label className="block font-semibold text-slate-700 mb-1">Description (Optional)</label>
            <input
              type="text"
              placeholder="e.g. Religious festival"
              value={newHolDesc}
              onChange={e => setNewHolDesc(e.target.value)}
              className="w-full px-3 py-2 rounded-xl border border-slate-200 focus:outline-none focus:border-teal-500 bg-white"
            />
          </div>
          <label className="flex items-center gap-2 text-[11px] font-semibold text-slate-700 sm:col-span-4"><input type="checkbox" checked={newHolFullDay} onChange={e=>setNewHolFullDay(e.target.checked)}/> Full-day holiday (untick for a half-day holiday)</label>
          <div className="flex items-end">
            <button
              type="submit"
              disabled={addingHol}
              className="w-full py-2 rounded-xl bg-slate-900 hover:bg-slate-800 text-white font-bold text-xs transition cursor-pointer"
            >
              {addingHol ? 'Adding...' : '+ Add Holiday'}
            </button>
          </div>
        </form>

        {editingHoliday && <form onSubmit={async e=>{e.preventDefault();try{await apiRequest(`/api/holidays/${editingHoliday.id}`,{method:'PUT',body:JSON.stringify({name:editingHoliday.name,start_date:editingHoliday.date,end_date:editingHoliday.end_date||editingHoliday.date,description:editingHoliday.description,is_full_day:editingHoliday.is_full_day})});setEditingHoliday(null);await reloadHolidays();}catch(error){window.alert(error instanceof Error?error.message:'Holiday edit failed');}}} className="rounded-xl border border-teal-200 bg-teal-50 p-4 space-y-3 text-xs">
          <h3 className="font-bold text-teal-900">Edit holiday range</h3><div className="grid sm:grid-cols-2 gap-3">
          <label className="font-semibold">Holiday name<input className="w-full px-3 py-2 rounded-lg bg-white border" required value={editingHoliday.name} onChange={e=>setEditingHoliday({...editingHoliday,name:e.target.value})}/></label>
          <label className="font-semibold">Start date<input type="date" className="w-full px-3 py-2 rounded-lg bg-white border" required value={editingHoliday.date} onChange={e=>setEditingHoliday({...editingHoliday,date:e.target.value})}/></label>
          <label className="font-semibold">End date<input type="date" className="w-full px-3 py-2 rounded-lg bg-white border" min={editingHoliday.date} value={editingHoliday.end_date||''} onChange={e=>setEditingHoliday({...editingHoliday,end_date:e.target.value})}/></label>
          <label className="font-semibold">Description<input className="w-full px-3 py-2 rounded-lg bg-white border" value={editingHoliday.description||''} onChange={e=>setEditingHoliday({...editingHoliday,description:e.target.value})}/></label><label className="font-semibold flex items-center gap-2"><input type="checkbox" checked={Number(editingHoliday.is_full_day??1)===1} onChange={e=>setEditingHoliday({...editingHoliday,is_full_day:e.target.checked?1:0})}/> Full-day holiday</label></div>
          <button className="bg-teal-700 text-white rounded-lg px-4 py-2 font-semibold">Save holiday</button> <button type="button" className="underline" onClick={()=>setEditingHoliday(null)}>Cancel</button>
        </form>}
        {/* Holidays List */}
        <div className="divide-y divide-slate-100 text-xs">
          {holidays.map(h => (
            <div key={h.id} className="py-2.5 flex items-center justify-between">
              <div>
                <span className="font-bold text-slate-900">{h.name}</span>
                <span className="text-slate-400 font-mono text-[11px] ml-2">
                  ({h.date}{h.end_date && h.end_date !== h.date ? ` to ${h.end_date}` : ''})
                </span>
                <span className="text-slate-400 text-[10px] ml-2">{Number(h.is_full_day??1)===1?'Full day':'Half day'}</span>{h.description && <span className="text-slate-500 text-[11px] ml-2">• {h.description}</span>}
              </div>
              <div className="flex gap-2"><button type="button" onClick={()=>setEditingHoliday({...h})} className="text-teal-700 underline px-2">Edit</button><button
                onClick={() => handleDeleteHoliday(h.id)}
                className="p-1 rounded-lg text-slate-400 hover:text-rose-600 transition cursor-pointer"
                title="Remove Holiday"
              >
                <Trash2 className="w-4 h-4" />
              </button></div>
            </div>
          ))}
        </div>
      </div>
    </div>
  );
};
