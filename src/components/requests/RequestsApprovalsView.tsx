import { useWorkforceRevision } from '../../api/workforce-refresh';
import React, { useState, useEffect, useCallback } from 'react';
import { useAuth } from '../../context/AuthContext';
import { apiRequest } from '../../api/client';
import { LeaveRequest, RemoteRequest, AttendanceCorrection, OvertimeRequest } from '../../types';
import { formatTime12FromHHMM } from '../../server/utils/time';
import { SuperAdminAttendanceAdjust } from './SuperAdminAttendanceAdjust';
import {
  FileCheck2,
  Palmtree,
  Laptop,
  AlertCircle,
  Check,
  X,
  Clock,
  Filter,
  Plus,
  RefreshCw,
  CheckCircle2,
  XCircle,
} from 'lucide-react';

interface RequestNoteDetails {
  heading: string;
  employee: string;
  date: string;
  text: string;
}

// Keep the table compact while always providing access to the complete note.
const RequestNotePreview: React.FC<{ text?: string | null; onView: () => void }> = ({ text, onView }) => {
  const hasText = Boolean(text?.trim());
  return (
    <div className="flex w-48 max-w-full items-center gap-2 sm:w-64">
      <span dir="auto" className="min-w-0 flex-1 truncate text-slate-600">
        {hasText ? text : <span className="italic text-slate-400">None</span>}
      </span>
      {hasText && (
        <button
          type="button"
          onClick={onView}
          className="shrink-0 rounded-lg border border-teal-200 bg-teal-50 px-2.5 py-1.5 font-semibold text-teal-800 hover:bg-teal-100 focus-visible:outline focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-teal-500 cursor-pointer"
          aria-label="View full request reason"
        >
          View
        </button>
      )}
    </div>
  );
};

interface RequestsApprovalsViewProps {
  initialSubTab?: 'leave' | 'remote' | 'corrections' | 'overtime';
  onOpenLeaveModal?: () => void;
  onOpenRemoteModal?: () => void;
  onOpenCorrectionModal?: () => void;
}

export const RequestsApprovalsView: React.FC<RequestsApprovalsViewProps> = ({
  initialSubTab = 'leave',
  onOpenLeaveModal,
  onOpenRemoteModal,
  onOpenCorrectionModal,
}) => {
  const { user } = useAuth();
  const workforceRevision=useWorkforceRevision();
  const [subTab, setSubTab] = useState<'leave' | 'remote' | 'corrections' | 'overtime'>(initialSubTab);
  const [loading, setLoading] = useState(true);

  const [leaveRequests, setLeaveRequests] = useState<LeaveRequest[]>([]);
  const [remoteRequests, setRemoteRequests] = useState<RemoteRequest[]>([]);
  const [corrections, setCorrections] = useState<AttendanceCorrection[]>([]);
  const [overtimeRequests,setOvertimeRequests]=useState<OvertimeRequest[]>([]);

  // Action modal
  const [selectedActionItem, setSelectedActionItem] = useState<{
    type: 'leave' | 'remote' | 'corrections' | 'overtime';
    id: string;
    action: 'approved' | 'rejected';
  } | null>(null);
  const [actionReason, setActionReason] = useState('');
  const [actionLoading, setActionLoading] = useState(false);
  const [actionError, setActionError] = useState('');
  const [selectedNote, setSelectedNote] = useState<RequestNoteDetails | null>(null);
  const [showAdminAdjust, setShowAdminAdjust] = useState(false);

  // The reader can be dismissed with Escape, just like a conventional dialog.
  useEffect(() => {
    if (!selectedNote) return;
    const closeOnEscape = (event: KeyboardEvent) => {
      if (event.key === 'Escape') setSelectedNote(null);
    };
    document.addEventListener('keydown', closeOnEscape);
    return () => document.removeEventListener('keydown', closeOnEscape);
  }, [selectedNote]);


  const isAdminOrManager = Boolean(user && user.role !== 'employee');
  const canReviewCorrections = user?.role === 'super_admin' || user?.role === 'hr_admin';

  const fetchAllRequests = useCallback(async () => {
    setLoading(true);
    try {
      const [lRes, rRes, cRes, oRes] = await Promise.all([
        apiRequest<{ requests: LeaveRequest[] }>('/api/leaves/requests'),
        apiRequest<{ requests: RemoteRequest[] }>('/api/remote-work'),
        apiRequest<{ corrections: AttendanceCorrection[] }>('/api/corrections'),
        apiRequest<{ requests: OvertimeRequest[] }>('/api/overtime'),
      ]);
      setLeaveRequests(lRes.requests || []);
      setRemoteRequests(rRes.requests || []);
      setCorrections(cRes.corrections || []);
      setOvertimeRequests(oRes.requests || []);
    } catch (err) {
      console.error('Failed to load requests:', err);
    } finally {
      setLoading(false);
    }
  }, []);

  useEffect(() => {
    fetchAllRequests();
  }, [fetchAllRequests,workforceRevision]);

  const handleExecuteAction = async () => {
    if (!selectedActionItem || actionLoading) return;
    if(selectedActionItem.action==='rejected'&&!actionReason.trim()){setActionError('A reason is required when rejecting a request.');return;}
    setActionLoading(true);setActionError('');

    try {
      const { type, id, action } = selectedActionItem;
      let endpoint = '';
      if (type === 'leave') endpoint = `/api/leaves/requests/${id}/action`;
      if (type === 'remote') endpoint = `/api/remote-work/${id}/action`;
      if (type === 'corrections') endpoint = `/api/corrections/${id}/action`;
      if (type === 'overtime') endpoint = `/api/overtime/${id}/action`;

      await apiRequest(endpoint, {
        method: 'PUT',
        body: JSON.stringify({
          status: action,
          action_reason: actionReason,
        }),
      });

      setSelectedActionItem(null);
      setActionReason('');
      await fetchAllRequests();
    } catch (err: unknown) {
      setActionError(err instanceof Error ? err.message : 'The request action failed.');
    } finally {
      setActionLoading(false);
    }
  };

  const handleCancelLeave = async (id:string) => {
    const request=leaveRequests.find(item=>item.id===id);
    const approved=request?.status==='approved';
    const reason=approved?window.prompt('Reason for cancelling this approved leave (minimum 5 characters):')||'':'';
    if(approved&&reason.trim().length<5)return;
    if(!window.confirm(approved?'Cancel this approved leave and restore the employee balance?':'Cancel this pending leave request?'))return;
    setActionError('');
    try{await apiRequest(`/api/leaves/requests/${id}/cancel`,{method:'PUT',body:JSON.stringify({reason})});await fetchAllRequests();}
    catch(err){setActionError(err instanceof Error?err.message:'Unable to cancel leave request.');}
  };

  const pendingLeaves = leaveRequests.filter(r => r.status === 'pending').length;
  const pendingRemotes = remoteRequests.filter(r => r.status === 'pending').length;
  const pendingCorrections = corrections.filter(r => r.status === 'pending').length;
  const pendingOvertime = overtimeRequests.filter(r => r.status === 'pending').length;

  return (
    <div className="space-y-6">
      {/* Header */}
      <div className="flex flex-col sm:flex-row items-start sm:items-center justify-between gap-4">
        <div>
          <h1 className="text-xl sm:text-2xl font-extrabold text-slate-900 tracking-tight">
            Requests & Approvals
          </h1>
          <p className="text-xs sm:text-sm text-slate-500">
            {isAdminOrManager
              ? 'Review and authorize employee leave, remote work days, and punch corrections.'
              : 'Submit and track the status of your workforce applications.'}
          </p>
        </div>

        {/* Quick New Request triggers */}
        <div className="flex items-center gap-2">
          {subTab === 'leave' && (
            <button
              onClick={onOpenLeaveModal}
              className="inline-flex items-center gap-1.5 px-4 py-2.5 rounded-2xl bg-teal-600 hover:bg-teal-700 text-white font-bold text-xs shadow-md transition cursor-pointer"
            >
              <Plus className="w-4 h-4" />
              <span>Apply for Leave</span>
            </button>
          )}

          {subTab === 'remote' && (
            <button
              onClick={onOpenRemoteModal}
              className="inline-flex items-center gap-1.5 px-4 py-2.5 rounded-2xl bg-teal-600 hover:bg-teal-700 text-white font-bold text-xs shadow-md transition cursor-pointer"
            >
              <Plus className="w-4 h-4" />
              <span>Request Remote Date</span>
            </button>
          )}

          {subTab === 'corrections' && user?.role === 'super_admin' && (
            <button type="button" onClick={() => setShowAdminAdjust(true)}
              className="inline-flex items-center gap-1.5 px-4 py-2.5 rounded-2xl border border-teal-500 bg-white text-teal-800 font-bold text-xs hover:bg-teal-50">
              <Plus className="w-4 h-4"/> Adjust Employee Attendance
            </button>
          )}
          {subTab === 'corrections' && (
            <button
              onClick={onOpenCorrectionModal}
              className="inline-flex items-center gap-1.5 px-4 py-2.5 rounded-2xl bg-teal-600 hover:bg-teal-700 text-white font-bold text-xs shadow-md transition cursor-pointer"
            >
              <Plus className="w-4 h-4" />
              <span>Request Correction</span>
            </button>
          )}
        </div>
      </div>

      {/* Sub-tab Navigation Pills */}
      <div className="flex items-center gap-2 p-1.5 bg-slate-200/60 rounded-2xl w-fit">
        <button
          onClick={() => setSubTab('leave')}
          className={`flex items-center gap-2 px-4 py-2 rounded-xl text-xs font-bold transition cursor-pointer ${
            subTab === 'leave'
              ? 'bg-white text-slate-900 shadow-xs'
              : 'text-slate-600 hover:text-slate-900'
          }`}
        >
          <Palmtree className="w-4 h-4 text-teal-600" />
          <span>Leave Requests</span>
          {isAdminOrManager && pendingLeaves > 0 && (
            <span className="px-1.5 py-0.2 rounded-full text-[10px] bg-amber-500 text-white">
              {pendingLeaves}
            </span>
          )}
        </button>

        <button
          onClick={() => setSubTab('remote')}
          className={`flex items-center gap-2 px-4 py-2 rounded-xl text-xs font-bold transition cursor-pointer ${
            subTab === 'remote'
              ? 'bg-white text-slate-900 shadow-xs'
              : 'text-slate-600 hover:text-slate-900'
          }`}
        >
          <Laptop className="w-4 h-4 text-cyan-600" />
          <span>Remote Work</span>
          {isAdminOrManager && pendingRemotes > 0 && (
            <span className="px-1.5 py-0.2 rounded-full text-[10px] bg-amber-500 text-white">
              {pendingRemotes}
            </span>
          )}
        </button>

        <button
          onClick={() => setSubTab('corrections')}
          className={`flex items-center gap-2 px-4 py-2 rounded-xl text-xs font-bold transition cursor-pointer ${
            subTab === 'corrections'
              ? 'bg-white text-slate-900 shadow-xs'
              : 'text-slate-600 hover:text-slate-900'
          }`}
        >
          <AlertCircle className="w-4 h-4 text-purple-600" />
          <span>Attendance Corrections</span>
          {isAdminOrManager && pendingCorrections > 0 && (
            <span className="px-1.5 py-0.2 rounded-full text-[10px] bg-amber-500 text-white">
              {pendingCorrections}
            </span>
          )}
        </button>
        <button onClick={()=>setSubTab('overtime')} className={`flex items-center gap-2 px-4 py-2 rounded-xl text-xs font-bold transition cursor-pointer ${subTab==='overtime'?'bg-white text-slate-900 shadow-xs':'text-slate-600 hover:text-slate-900'}`}>
          <Clock className="w-4 h-4 text-amber-600"/><span>Overtime</span>
          {isAdminOrManager&&pendingOvertime>0&&<span className="px-1.5 py-0.2 rounded-full text-[10px] bg-amber-500 text-white">{pendingOvertime}</span>}
        </button>
      </div>

      {actionError && <div role="alert" className="rounded-xl border border-rose-200 bg-rose-50 text-rose-700 p-3 text-xs">{actionError}</div>}
      {/* Main Content Area */}
      <div className="bg-white rounded-3xl border border-slate-200 shadow-sm overflow-hidden">
        {loading ? (
          <div className="p-12 text-center text-slate-500">
            <RefreshCw className="w-6 h-6 animate-spin text-teal-600 mx-auto mb-2" />
            <p className="text-xs">Loading requests...</p>
          </div>
        ) : (
          <>
            {/* 1. LEAVE REQUESTS TABLE */}
            {subTab === 'leave' && (
              <div className="overflow-x-auto">
                {leaveRequests.length === 0 ? (
                  <div className="p-12 text-center text-slate-400">
                    <Palmtree className="w-8 h-8 mx-auto mb-2 opacity-50" />
                    <p className="text-sm font-semibold text-slate-700">No leave requests found</p>
                  </div>
                ) : (
                  <table className="w-full text-left border-collapse text-xs">
                    <thead>
                      <tr className="bg-slate-50 border-b border-slate-200 text-slate-600 font-bold uppercase tracking-wider text-[10px]">
                        {isAdminOrManager && <th className="py-3.5 px-4">Employee</th>}
                        <th className="py-3.5 px-4">Category</th>
                        <th className="py-3.5 px-4">Period</th>
                        <th className="py-3.5 px-4">Duration</th>
                        <th className="py-3.5 px-4">Reason</th>
                        <th className="py-3.5 px-4">Status</th>
                        <th className="py-3.5 px-4">Approved By</th>
                        {isAdminOrManager && <th className="py-3.5 px-4 text-right">Actions</th>}
                      </tr>
                    </thead>
                    <tbody className="divide-y divide-slate-100">
                      {leaveRequests.map(item => (
                        <tr key={item.id} className="hover:bg-slate-50/80 transition">
                          {isAdminOrManager && (
                            <td className="py-3.5 px-4">
                              <div className="font-bold text-slate-900">{item.employee_name}</div>
                              <div className="text-[10px] text-slate-400 font-mono">
                                {item.employee_id} • {item.team}
                              </div>
                            </td>
                          )}

                          <td className="py-3.5 px-4 font-semibold text-slate-800">
                            {item.category_name}
                          </td>

                          <td className="py-3.5 px-4 font-mono font-medium text-slate-700 whitespace-nowrap">
                            {item.start_date === item.end_date
                              ? item.start_date
                              : `${item.start_date} to ${item.end_date}`}
                          </td>

                          <td className="py-3.5 px-4 whitespace-nowrap">
                            <span className="font-bold text-slate-900">{item.days_count} day(s)</span>
                            {item.is_half_day ? (
                              <span className="block text-[10px] text-amber-600 font-semibold">
                                Half Day ({item.half_day_type === 'first_half' ? 'Morning' : 'Afternoon'})
                              </span>
                            ) : null}
                          </td>

                          <td className="py-3.5 px-4">
                            <RequestNotePreview
                              text={item.reason}
                              onView={() => setSelectedNote({
                                heading: "Leave request reason",
                                employee: item.employee_name || item.employee_id || 'Employee',
                                date: item.start_date === item.end_date ? item.start_date : `${item.start_date} to ${item.end_date}`,
                                text: item.reason || '',
                              })}
                            />
                          </td>

                          <td className="py-3.5 px-4 whitespace-nowrap">
                            <span
                              className={`px-2.5 py-1 rounded-full text-[10px] font-bold capitalize ${
                                item.status === 'approved'
                                  ? 'bg-emerald-100 text-emerald-800'
                                  : item.status === 'rejected'
                                  ? 'bg-rose-100 text-rose-800'
                                  : 'bg-amber-100 text-amber-800'
                              }`}
                            >
                              {item.status}
                            </span>
                          </td>

                          <td className="py-3.5 px-4 text-slate-500 whitespace-nowrap">
                            {item.approved_by || '—'}
                          </td>

                          {isAdminOrManager && (
                            <td className="py-3.5 px-4 text-right whitespace-nowrap">
                              {item.status === 'pending' ? (
                                <div className="flex items-center justify-end gap-1.5">
                                  {item.user_id===user?.id ? <button onClick={()=>handleCancelLeave(item.id)} className="px-2 py-1.5 rounded-lg bg-slate-100 text-slate-700 hover:bg-slate-200 text-[10px] font-bold">Cancel request</button> : <>
                                  <button
                                    onClick={() => {setActionError('');setActionReason('');setSelectedActionItem({type:'leave',id:item.id,action:'approved'});}}
                                    className="p-1.5 rounded-lg bg-emerald-50 text-emerald-700 hover:bg-emerald-100 transition cursor-pointer"
                                    title="Approve Leave"
                                  ><Check className="w-4 h-4" /></button>
                                  <button
                                    onClick={() => {setActionError('');setActionReason('');setSelectedActionItem({type:'leave',id:item.id,action:'rejected'});}}
                                    className="p-1.5 rounded-lg bg-rose-50 text-rose-700 hover:bg-rose-100 transition cursor-pointer"
                                    title="Reject Leave"
                                  ><X className="w-4 h-4" /></button></>}
                                </div>
                              ) : item.status==='approved' && (user?.role==='super_admin'||user?.role==='hr_admin') ? (
                                <button onClick={()=>handleCancelLeave(item.id)} className="px-2 py-1.5 rounded-lg bg-amber-50 text-amber-800 hover:bg-amber-100 text-[10px] font-bold">Cancel approved</button>
                              ) : (
                                <span className="text-slate-400 text-[11px]">—</span>
                              )}
                            </td>
                          )}
                        </tr>
                      ))}
                    </tbody>
                  </table>
                )}
              </div>
            )}

            {/* 2. REMOTE WORK REQUESTS TABLE */}
            {subTab === 'remote' && (
              <div className="overflow-x-auto">
                {remoteRequests.length === 0 ? (
                  <div className="p-12 text-center text-slate-400">
                    <Laptop className="w-8 h-8 mx-auto mb-2 opacity-50" />
                    <p className="text-sm font-semibold text-slate-700">No remote work requests</p>
                  </div>
                ) : (
                  <table className="w-full text-left border-collapse text-xs">
                    <thead>
                      <tr className="bg-slate-50 border-b border-slate-200 text-slate-600 font-bold uppercase tracking-wider text-[10px]">
                        {isAdminOrManager && <th className="py-3.5 px-4">Employee</th>}
                        <th className="py-3.5 px-4">Requested Date</th>
                        <th className="py-3.5 px-4">Reason / Notes</th>
                        <th className="py-3.5 px-4">Status</th>
                        <th className="py-3.5 px-4">Reviewer</th>
                        {isAdminOrManager && <th className="py-3.5 px-4 text-right">Actions</th>}
                      </tr>
                    </thead>
                    <tbody className="divide-y divide-slate-100">
                      {remoteRequests.map(item => (
                        <tr key={item.id} className="hover:bg-slate-50/80 transition">
                          {isAdminOrManager && (
                            <td className="py-3.5 px-4">
                              <div className="font-bold text-slate-900">{item.employee_name}</div>
                              <div className="text-[10px] text-slate-400 font-mono">
                                {item.employee_id} • {item.team}
                              </div>
                            </td>
                          )}

                          <td className="py-3.5 px-4 font-mono font-bold text-slate-800 whitespace-nowrap">
                            {item.request_date}
                          </td>

                          <td className="py-3.5 px-4">
                            <RequestNotePreview
                              text={item.reason}
                              onView={() => setSelectedNote({
                                heading: "Remote work reason",
                                employee: item.employee_name || item.employee_id || 'Employee',
                                date: item.request_date,
                                text: item.reason || '',
                              })}
                            />
                          </td>

                          <td className="py-3.5 px-4 whitespace-nowrap">
                            <span
                              className={`px-2.5 py-1 rounded-full text-[10px] font-bold capitalize ${
                                item.status === 'approved'
                                  ? 'bg-emerald-100 text-emerald-800'
                                  : item.status === 'rejected'
                                  ? 'bg-rose-100 text-rose-800'
                                  : 'bg-amber-100 text-amber-800'
                              }`}
                            >
                              {item.status}
                            </span>
                          </td>

                          <td className="py-3.5 px-4 text-slate-500 whitespace-nowrap">
                            {item.approved_by || '—'}
                          </td>

                          {isAdminOrManager && (
                            <td className="py-3.5 px-4 text-right whitespace-nowrap">
                              {item.status === 'pending' ? (
                                <div className="flex items-center justify-end gap-1.5">
                                  {item.user_id===user?.id ? <span className="text-[10px] text-slate-400">Awaiting review</span> : <>
                                  <button onClick={()=>{setActionError('');setActionReason('');setSelectedActionItem({type:'remote',id:item.id,action:'approved'});}} className="p-1.5 rounded-lg bg-emerald-50 text-emerald-700 hover:bg-emerald-100 transition cursor-pointer" title="Approve Remote Date"><Check className="w-4 h-4"/></button>
                                  <button onClick={()=>{setActionError('');setActionReason('');setSelectedActionItem({type:'remote',id:item.id,action:'rejected'});}} className="p-1.5 rounded-lg bg-rose-50 text-rose-700 hover:bg-rose-100 transition cursor-pointer" title="Reject Remote Date"><X className="w-4 h-4"/></button></>}
                                </div>
                              ) : (
                                <span className="text-slate-400 text-[11px]">—</span>
                              )}
                            </td>
                          )}
                        </tr>
                      ))}
                    </tbody>
                  </table>
                )}
              </div>
            )}

            {/* 3. OVERTIME APPROVALS */}
            {subTab === 'overtime' && (
              <div className="overflow-x-auto">
                <div className="m-4 rounded-xl border border-amber-200 bg-amber-50 p-3 text-xs text-amber-900">
                  Calculated extra minutes are not payroll-eligible until approved. Managers cannot approve their own overtime; rejections require a reason.
                </div>
                {overtimeRequests.length===0 ? <div className="p-12 text-center text-slate-400"><Clock className="w-8 h-8 mx-auto mb-2 opacity-50"/><p className="text-sm font-semibold text-slate-700">No overtime requests</p></div> : (
                  <table className="w-full text-left border-collapse text-xs"><thead><tr className="bg-slate-50 border-b border-slate-200 text-slate-600 font-bold uppercase tracking-wider text-[10px]">
                    {isAdminOrManager&&<th className="py-3.5 px-4">Employee</th>}<th className="py-3.5 px-4">Date</th><th className="py-3.5 px-4">Requested</th><th className="py-3.5 px-4">Approved</th><th className="py-3.5 px-4">Status / Reason</th><th className="py-3.5 px-4 text-right">{isAdminOrManager?'Actions':'Your explanation'}</th>
                  </tr></thead><tbody className="divide-y divide-slate-100">
                    {overtimeRequests.map(item=><tr key={item.id} className="hover:bg-slate-50/80">
                      {isAdminOrManager&&<td className="py-3.5 px-4"><div className="font-bold text-slate-900">{item.employee_name}</div><div className="text-[10px] text-slate-400">{item.employee_id} · {item.team}</div></td>}
                      <td className="py-3.5 px-4 font-mono whitespace-nowrap">{item.attendance_date}</td>
                      <td className="py-3.5 px-4 font-semibold tabular-nums">{Math.floor(item.requested_minutes/60)}h {item.requested_minutes%60}m</td>
                      <td className="py-3.5 px-4 tabular-nums">{item.status==='approved'?`${Math.floor(item.approved_minutes/60)}h ${item.approved_minutes%60}m`:'—'}</td>
                      <td className="py-3.5 px-4"><span className={`px-2 py-1 rounded-full text-[10px] font-bold capitalize ${item.status==='approved'?'bg-emerald-100 text-emerald-800':item.status==='pending'?'bg-amber-100 text-amber-800':item.status==='rejected'?'bg-rose-100 text-rose-800':'bg-slate-100 text-slate-600'}`}>{item.status}</span><div className="mt-1 text-[10px] text-slate-500">{item.reason||'No employee explanation added.'}</div>{item.action_reason&&<div className="mt-1 text-[10px] text-slate-500">{item.action_reason}</div>}{item.reviewed_by&&<div className="text-[10px] text-slate-500">Reviewed by {item.reviewed_by}</div>}</td>
                      {isAdminOrManager&&<td className="py-3.5 px-4 text-right whitespace-nowrap">{item.status==='pending'&&item.user_id!==user?.id?<><button onClick={()=>{setActionError('');setActionReason('');setSelectedActionItem({type:'overtime',id:item.id,action:'approved'});}} className="p-1.5 rounded-lg bg-emerald-50 text-emerald-700 hover:bg-emerald-100 mr-1" title="Approve overtime"><Check className="w-4 h-4"/></button><button onClick={()=>{setActionError('');setActionReason('');setSelectedActionItem({type:'overtime',id:item.id,action:'rejected'});}} className="p-1.5 rounded-lg bg-rose-50 text-rose-700 hover:bg-rose-100" title="Reject overtime"><X className="w-4 h-4"/></button></>:<span className="text-[10px] text-slate-400">{item.reviewed_by||'Awaiting review'}</span>}</td>}
                      {!isAdminOrManager&&<td className="py-3.5 px-4 text-right">{item.status==='pending'?<button onClick={async()=>{const reason=window.prompt('Explain why overtime was required (minimum 5 characters).',item.reason||'');if(reason&&reason.trim().length>=5){try{await apiRequest(`/api/overtime/${item.id}/reason`,{method:'PUT',body:JSON.stringify({reason})});await fetchAllRequests();}catch(error){setActionError(error instanceof Error?error.message:'Unable to save overtime explanation.');}}}} className="text-xs font-semibold text-teal-700 hover:underline">{item.reason?'Edit reason':'Add reason'}</button>:<span className="text-xs text-slate-400">—</span>}</td>}
                    </tr>)}
                  </tbody></table>
                )}
              </div>
            )}

            {/* 3. ATTENDANCE CORRECTIONS TABLE */}
            {subTab === 'corrections' && (
              <div className="overflow-x-auto">
                {corrections.length === 0 ? (
                  <div className="p-12 text-center text-slate-400">
                    <AlertCircle className="w-8 h-8 mx-auto mb-2 opacity-50" />
                    <p className="text-sm font-semibold text-slate-700">No correction requests</p>
                  </div>
                ) : (
                  <table className="w-full text-left border-collapse text-xs">
                    <thead>
                      <tr className="bg-slate-50 border-b border-slate-200 text-slate-600 font-bold uppercase tracking-wider text-[10px]">
                        {isAdminOrManager && <th className="py-3.5 px-4">Employee</th>}
                        <th className="py-3.5 px-4">Attendance Date</th>
                        <th className="py-3.5 px-4">Original Recorded</th>
                        <th className="py-3.5 px-4">Requested Punch</th>
                        <th className="py-3.5 px-4">Explanation</th>
                        <th className="py-3.5 px-4">Status</th>
                        <th className="py-3.5 px-4">Reviewed By</th>
                        {isAdminOrManager && <th className="py-3.5 px-4 text-right">Actions</th>}
                      </tr>
                    </thead>
                    <tbody className="divide-y divide-slate-100">
                      {corrections.map(item => (
                        <tr key={item.id} className="hover:bg-slate-50/80 transition">
                          {isAdminOrManager && (
                            <td className="py-3.5 px-4">
                              <div className="font-bold text-slate-900">{item.employee_name}</div>
                              <div className="text-[10px] text-slate-400 font-mono">
                                {item.employee_id} • {item.team}
                              </div>
                            </td>
                          )}

                          <td className="py-3.5 px-4 font-mono font-bold text-slate-800 whitespace-nowrap">
                            {item.attendance_date}
                          </td>

                          <td className="py-3.5 px-4 text-slate-500 font-mono whitespace-nowrap">
                            {formatTime12FromHHMM(item.original_in_time)} - {formatTime12FromHHMM(item.original_out_time)}
                          </td>

                          <td className="py-3.5 px-4 font-bold text-teal-800 font-mono whitespace-nowrap">
                            {item.requested_in_time ? formatTime12FromHHMM(item.requested_in_time) : '—'} -{' '}
                            {item.requested_out_time ? formatTime12FromHHMM(item.requested_out_time) : '—'}
                          </td>

                          <td className="py-3.5 px-4">
                            <RequestNotePreview
                              text={item.explanation}
                              onView={() => setSelectedNote({
                                heading: 'Attendance correction explanation',
                                employee: item.employee_name || item.employee_id || 'Employee',
                                date: item.attendance_date,
                                text: item.explanation,
                              })}
                            />
                          </td>

                          <td className="py-3.5 px-4 whitespace-nowrap">
                            <span
                              className={`px-2.5 py-1 rounded-full text-[10px] font-bold capitalize ${
                                item.status === 'approved'
                                  ? 'bg-emerald-100 text-emerald-800'
                                  : item.status === 'rejected'
                                  ? 'bg-rose-100 text-rose-800'
                                  : 'bg-amber-100 text-amber-800'
                              }`}
                            >
                              {item.status}
                            </span>
                          </td>

                          <td className="py-3.5 px-4 text-slate-500 whitespace-nowrap">
                            {item.approved_by || '—'}
                          </td>

                          {isAdminOrManager && (
                            <td className="py-3.5 px-4 text-right whitespace-nowrap">
                              {item.status === 'pending' ? (
                                <div className="flex items-center justify-end gap-1.5">
                                  {item.user_id===user?.id ? <span className="text-[10px] text-slate-400">Awaiting review</span> : canReviewCorrections ? <>
                                  <button onClick={()=>{setActionError('');setActionReason('');setSelectedActionItem({type:'corrections',id:item.id,action:'approved'});}} className="p-1.5 rounded-lg bg-emerald-50 text-emerald-700 hover:bg-emerald-100 transition cursor-pointer" title="Approve Correction"><Check className="w-4 h-4"/></button>
                                  <button onClick={()=>{setActionError('');setActionReason('');setSelectedActionItem({type:'corrections',id:item.id,action:'rejected'});}} className="p-1.5 rounded-lg bg-rose-50 text-rose-700 hover:bg-rose-100 transition cursor-pointer" title="Reject Correction"><X className="w-4 h-4"/></button></> : <span className="text-[10px] text-slate-400">HR review required</span>}
                                </div>
                              ) : (
                                <span className="text-slate-400 text-[11px]">—</span>
                              )}
                            </td>
                          )}
                        </tr>
                      ))}
                    </tbody>
                  </table>
                )}
              </div>
            )}
          </>
        )}
      </div>

      {showAdminAdjust && user?.role === 'super_admin' && <SuperAdminAttendanceAdjust
        onClose={() => setShowAdminAdjust(false)} onSaved={fetchAllRequests} />}

      {/* Read-only full request reason / explanation dialog */}
      {selectedNote && (
        <div
          className="fixed inset-0 z-[80] flex items-center justify-center bg-slate-950/70 p-4 backdrop-blur-sm"
          onMouseDown={(event) => {
            if (event.target === event.currentTarget) setSelectedNote(null);
          }}
        >
          <section
            role="dialog"
            aria-modal="true"
            aria-labelledby="boss-request-note-title"
            className="flex max-h-[90vh] w-full max-w-lg flex-col overflow-hidden rounded-2xl border border-slate-200 bg-white text-slate-900 shadow-2xl"
          >
            <div className="flex items-start justify-between gap-4 border-b border-slate-200 px-5 py-4">
              <div>
                <h2 id="boss-request-note-title" className="text-base font-bold text-slate-900">
                  {selectedNote.heading}
                </h2>
                <p className="mt-1 text-xs text-slate-500">
                  {selectedNote.employee} • {selectedNote.date}
                </p>
              </div>
              <button
                type="button"
                onClick={() => setSelectedNote(null)}
                aria-label="Close full reason"
                className="rounded-lg p-2 text-slate-600 hover:bg-slate-100 focus-visible:outline focus-visible:outline-2 focus-visible:outline-teal-500 cursor-pointer"
              >
                <X className="h-5 w-5" />
              </button>
            </div>
            <div className="min-h-0 flex-1 overflow-y-auto px-5 py-5">
              <div dir="auto" className="whitespace-pre-wrap break-words [overflow-wrap:anywhere] rounded-xl bg-slate-50 p-4 text-sm leading-7 text-slate-800 select-text">
                {selectedNote.text}
              </div>
            </div>
            <div className="flex justify-end border-t border-slate-200 px-5 py-3">
              <button
                type="button"
                autoFocus
                onClick={() => setSelectedNote(null)}
                className="rounded-xl bg-teal-600 px-5 py-2 text-xs font-bold text-white hover:bg-teal-700 focus-visible:outline focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-teal-600 cursor-pointer"
              >
                Close
              </button>
            </div>
          </section>
        </div>
      )}

      {/* Action Confirmation Modal */}
      {selectedActionItem && (
        <div className="fixed inset-0 z-50 flex items-center justify-center bg-slate-900/60 backdrop-blur-xs p-4">
          <div className="w-full max-w-sm rounded-2xl bg-white p-6 shadow-2xl border border-slate-100">
            <h3 className="text-base font-bold text-slate-900 mb-2 capitalize">
              {selectedActionItem.action} Request
            </h3>
            <p className="text-xs text-slate-500 mb-4">
              Are you sure you want to mark this request as{' '}
              <strong className="text-slate-900">{selectedActionItem.action}</strong>?
            </p>

            {actionError && <div role="alert" className="mb-3 rounded-lg bg-rose-50 text-rose-700 p-2 text-xs">{actionError}</div>}
            <div className="mb-4">
              <label className="block text-xs font-semibold text-slate-700 mb-1">
                Remarks / Reason {selectedActionItem.action==='rejected'?'(Required)':'(Optional)'}
              </label>
              <textarea
                value={actionReason}
                onChange={e => setActionReason(e.target.value)}
                placeholder={selectedActionItem.action==='rejected'?'Enter the reason for rejection…':'Add optional notes for the audit trail…'}
                rows={3}
                className="w-full px-3 py-2 text-xs rounded-xl border border-slate-200 focus:outline-none focus:border-teal-500"
              />
            </div>

            <div className="flex items-center justify-end gap-2">
              <button
                type="button"
                onClick={() => setSelectedActionItem(null)}
                className="px-3 py-2 rounded-xl text-xs font-semibold text-slate-600 hover:bg-slate-100 cursor-pointer"
              >
                Cancel
              </button>
              <button
                type="button"
                onClick={handleExecuteAction}
                disabled={actionLoading}
                className={`px-4 py-2 rounded-xl text-xs font-semibold text-white shadow-sm transition cursor-pointer disabled:opacity-50 ${
                  selectedActionItem.action === 'approved'
                    ? 'bg-emerald-600 hover:bg-emerald-700'
                    : 'bg-rose-600 hover:bg-rose-700'
                }`}
              >
                {actionLoading ? 'Processing...' : `Confirm ${selectedActionItem.action}`}
              </button>
            </div>
          </div>
        </div>
      )}
    </div>
  );
};
