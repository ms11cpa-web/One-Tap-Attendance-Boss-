import type { D1DatabaseLike } from '../db/types.ts';
import { hashPassword, verifyPassword, generateSessionToken } from '../auth/crypto.ts';
import { generateRecoveryCodes, hashRecoveryCode, normalizeRecoveryCode } from '../auth/recovery.ts';
import {
  getDhakaNow,
  getDhakaDateString,
  getDhakaTimeString,
  getDhakaDayOfWeek,
  calculateLateness,
  calculateExtraMinutes,
  calculateElapsedMinutes,
  parseHHMMToMinutes,
} from '../utils/time.ts';
import { verifyLocationGeofence } from '../utils/geo.ts';
import { generateBossExcelWorkbook } from '../reports/excel.ts';
import { closePreviousOpenShifts } from '../utils/attendance-rollover.ts';
import { applyManualAttendanceUpdate, validateAttendanceAdjustment, type ManualAttendanceInput } from '../utils/manual-attendance.ts';
import { planPendingLeaveRecalculations, type ScheduleChange } from '../utils/pending-leave-recalculation.ts';
import { planScheduleAttendanceRecalculation } from '../utils/schedule-attendance-recalculation.ts';
import { calculateLeaveBreakdown, calculateLeaveDetails, ensureLeaveBalances, getAnnualLeaveSummary, getEmployeeSchedule, getHolidaysInRange, getLeavePolicy, isValidDateString, parseDaysByYear, parseWeeklyHolidays, getEmployeeScheduleTimeline, getHalfDaySchedule, isCustomScheduleVersion, sameEmployeeSchedule, scheduleFromRow, type DateBreakdown } from '../utils/workforce.ts';

export const REMEMBER_IDLE_MS = 20 * 24 * 60 * 60 * 1000;
export const SHORT_SESSION_MS = 12 * 60 * 60 * 1000;

export interface RequestContext {
  token?: string;
  ip?: string;
}

export interface UserSession {
  id: string;
  employee_id: string;
  name: string;
  email: string | null;
  phone: string | null;
  role: 'super_admin' | 'hr_admin' | 'team_manager' | 'employee';
  team: string;
  designation: string;
  manager_id: string | null;
  status: string;
  joining_date: string;
  employment_end_date?: string | null;
}

export async function getUserFromSession(
  db: D1DatabaseLike,
  token?: string
): Promise<UserSession | null> {
  if (!token) return null;

  const storedTokenHash = await hashRecoveryCode(token);
  const sessionRow = await db
    .prepare(
      `SELECT s.user_id, s.expires_at, u.id, u.employee_id, u.name, u.email,
              u.phone, u.role, u.team, u.designation, u.manager_id, u.status, u.joining_date, u.employment_end_date
       FROM sessions s
       JOIN users u ON s.user_id = u.id
       WHERE (s.id = ? OR s.id = ?) AND s.expires_at > ?`
    )
    .bind(storedTokenHash, token, Date.now())
    .first<Record<string, unknown>>();

  if (!sessionRow || sessionRow.status !== 'active') {
    return null;
  }
  const currentDate = getDhakaDateString();
  if (String(sessionRow.joining_date) > currentDate || (sessionRow.employment_end_date && String(sessionRow.employment_end_date) < currentDate)) return null;

  return {
    id: String(sessionRow.id),
    employee_id: String(sessionRow.employee_id),
    name: String(sessionRow.name),
    email: sessionRow.email ? String(sessionRow.email) : null,
    phone: sessionRow.phone ? String(sessionRow.phone) : null,
    role: sessionRow.role as UserSession['role'],
    team: String(sessionRow.team),
    designation: String(sessionRow.designation),
    manager_id: sessionRow.manager_id ? String(sessionRow.manager_id) : null,
    status: String(sessionRow.status),
    joining_date: String(sessionRow.joining_date),
    employment_end_date: sessionRow.employment_end_date ? String(sessionRow.employment_end_date) : null,
  };
}

function prepareAudit(db:D1DatabaseLike,user:UserSession|null,action:string,resourceType:string,resourceId:string|null,details:Record<string,unknown>,ip='127.0.0.1'){
  return db.prepare(`INSERT INTO audit_logs (id,user_id,user_name,action,resource_type,resource_id,details,ip_address,timestamp)
    VALUES (?,?,?,?,?,?,?,?,?)`).bind('aud_'+crypto.randomUUID(),user?.id??'system',user?.name??'System',action,resourceType,resourceId,JSON.stringify(details),ip,Date.now());
}

export async function logAudit(
  db: D1DatabaseLike, user: UserSession | null, action: string, resourceType: string,
  resourceId: string | null, details: Record<string, unknown>, ip = '127.0.0.1'
) {
  await prepareAudit(db,user,action,resourceType,resourceId,details,ip).run();
}

// The effective date belongs to the audited settings change, not the day
// the editor happens to reopen. Existing deployments need no schema change.
async function getOfficeScheduleEffectiveFrom(db:D1DatabaseLike):Promise<string|null>{
  const prior=await db.prepare("SELECT details,timestamp FROM audit_logs WHERE action='UPDATE_OFFICE_SETTINGS' ORDER BY timestamp DESC,rowid DESC LIMIT 1").first<{details:string;timestamp:number}>();
  if(!prior)return null;
  try{
    const details=JSON.parse(prior.details);
    if(Object.hasOwn(details,'scheduleEffectiveFrom')){
      const date=details.scheduleEffectiveFrom;
      return typeof date==='string'&&isValidDateString(date)?date:null;
    }
  }catch{/* older audit row */}
  return Number.isFinite(prior.timestamp)?getDhakaDateString(new Date(prior.timestamp)):null;
}

/**
 * Main Universal API Request Router
 */
export async function handleApiRequest(
  method: string,
  urlPath: string,
  query: Record<string, string>,
  body: Record<string, unknown>,
  context: RequestContext,
  db: D1DatabaseLike
): Promise<{ status: number; data?: unknown; headers?: Record<string, string>; binary?: Uint8Array }> {
  const normalizedMethod = method.toUpperCase() === 'HEAD' ? 'GET' : method.toUpperCase();
  const user = await getUserFromSession(db, context.token);

  // -------------------------------------------------------------
  // AUTH ROUTES (PUBLIC & ME)
  // -------------------------------------------------------------
  if (urlPath === '/api/auth/login' && normalizedMethod === 'POST') {
    const employeeId = String(body.employee_id || '').trim().toUpperCase();
    const password = String(body.password || '');

    if (!employeeId || !password) {
      return { status: 400, data: { error: 'Please enter both Employee ID and password.' } };
    }

    // Separate per-account login throttling. Never put untrusted IDs into SQL text.
    const loginKey = employeeId.slice(0, 60);
    const nowAttempt = Date.now();
    const attempts = await db.prepare('SELECT failures,locked_until,last_attempt FROM office_login_attempts WHERE employee_id=?')
      .bind(loginKey).first<{failures:number;locked_until:number;last_attempt:number}>();
    if (attempts && Number(attempts.locked_until) > nowAttempt)
      return {status:429,data:{error:'Too many sign-in attempts. Please retry later.'}};
    const recordFailure = async () => {
      const count = (attempts && nowAttempt - Number(attempts.last_attempt) < 15*60_000 ? Number(attempts.failures) : 0) + 1;
      await db.prepare(`INSERT INTO office_login_attempts (employee_id,failures,locked_until,last_attempt) VALUES(?,?,?,?)
        ON CONFLICT(employee_id) DO UPDATE SET failures=excluded.failures,locked_until=excluded.locked_until,last_attempt=excluded.last_attempt`)
        .bind(loginKey,count,count>=8?nowAttempt+15*60_000:0,nowAttempt).run();
    };

    const userRow = await db
      .prepare('SELECT * FROM users WHERE UPPER(employee_id) = ?')
      .bind(employeeId)
      .first<Record<string, unknown>>();

    if (!userRow) {
      await recordFailure();
      return { status: 401, data: { error: 'Invalid Employee ID or password.' } };
    }

    if (userRow.status !== 'active') {
      return { status: 403, data: { error: 'Account is deactivated. Please contact your administrator.' } };
    }

    const isValid = await verifyPassword(password, String(userRow.password_hash));
    if (!isValid) {
      await recordFailure();
      return { status: 401, data: { error: 'Invalid Employee ID or password.' } };
    }
    const loginDate = getDhakaDateString();
    if (String(userRow.joining_date || '0000-00-00') > loginDate || (userRow.employment_end_date && String(userRow.employment_end_date) < loginDate)) {
      return { status: 403, data: { error: 'This account is outside its active employment dates. Contact HR.' } };
    }

    await db.prepare('DELETE FROM office_login_attempts WHERE employee_id=?').bind(loginKey).run();
    const rememberDevice = body.remember_device === true;
    const token = generateSessionToken();
    const now = Date.now();
    const expiresAt = now + (rememberDevice ? REMEMBER_IDLE_MS : SHORT_SESSION_MS);
    await db.prepare('DELETE FROM sessions WHERE expires_at <= ?').bind(now).run();
    await db
      .prepare('INSERT INTO sessions (id, user_id, expires_at, created_at, last_activity_at, remember_device) VALUES (?, ?, ?, ?, ?, ?)')
      .bind(await hashRecoveryCode(token), userRow.id, expiresAt, now, now, rememberDevice ? 1 : 0)
      .run();

    await logAudit(
      db,
      {
        id: String(userRow.id),
        employee_id: String(userRow.employee_id),
        name: String(userRow.name),
        email: userRow.email ? String(userRow.email) : null,
        phone: userRow.phone ? String(userRow.phone) : null,
        role: userRow.role as UserSession['role'],
        team: String(userRow.team),
        designation: String(userRow.designation),
        manager_id: null,
        status: 'active',
        joining_date: String(userRow.joining_date),
        employment_end_date: userRow.employment_end_date ? String(userRow.employment_end_date) : null,
      },
      'LOGIN',
      'auth',
      String(userRow.id),
      { employee_id: userRow.employee_id },
      context.ip
    );

    const settings = await db.prepare(`SELECT * FROM office_settings WHERE id = 'default'`).first();

    return {
      status: 200,
      headers: {
        'Set-Cookie': `boss_session=${token}; Path=/; HttpOnly; SameSite=Lax; Secure; Max-Age=${Math.floor((expiresAt - now) / 1000)}`,
      },
      data: {
        success: true,
        settings,
        user: {
          id: userRow.id,
          employee_id: userRow.employee_id,
          name: userRow.name,
          email: userRow.email,
          phone: userRow.phone,
          role: userRow.role,
          team: userRow.team,
          designation: userRow.designation,
          joining_date: userRow.joining_date,
          employment_end_date: userRow.employment_end_date || null,
        },
      },
    };
  }

  if (urlPath === '/api/auth/logout' && normalizedMethod === 'POST') {
    if (context.token) {
      const hashed=await hashRecoveryCode(context.token);
      const session=await db.prepare('SELECT user_id FROM sessions WHERE id=? OR id=?').bind(hashed,context.token).first<{user_id:string}>();
      if(session&&typeof body.push_endpoint==='string')await db.prepare("DELETE FROM amb_push_subscriptions WHERE owner_type='manager' AND owner_id=? AND endpoint=?").bind(session.user_id,body.push_endpoint.slice(0,2100)).run();
      await db.prepare('DELETE FROM sessions WHERE id=? OR id=?').bind(hashed,context.token).run();
    }
    return {
      status: 200,
      headers: {
        'Set-Cookie': 'boss_session=; Path=/; HttpOnly; SameSite=Lax; Secure; Max-Age=0',
      },
      data: { success: true },
    };
  }

  if (urlPath === '/api/auth/me' && normalizedMethod === 'GET') {
    if (!user) {
      return { status: 401, data: { error: 'Unauthenticated' } };
    }

    const settings = await db.prepare(`SELECT * FROM office_settings WHERE id = 'default'`).first();

    return {
      status: 200,
      data: {
        user,
        settings,
      },
    };
  }

  if (urlPath === '/api/auth/change-password' && normalizedMethod === 'POST') {
    if (!user) return { status: 401, data: { error: 'Unauthenticated' } };

    const currentPassword = String(body.current_password || '');
    const newPassword = String(body.new_password || '');

    if (!currentPassword || !newPassword || newPassword.length < 12) {
      return { status: 400, data: { error: 'New password must be at least 12 characters long.' } };
    }

    const userRow = await db.prepare('SELECT password_hash FROM users WHERE id = ?').bind(user.id).first<{ password_hash: string }>();
    if (!userRow) return { status: 404, data: { error: 'User not found' } };

    const isMatch = await verifyPassword(currentPassword, userRow.password_hash);
    if (!isMatch) {
      return { status: 400, data: { error: 'Current password does not match.' } };
    }

    const newHash = await hashPassword(newPassword);
    await db.prepare('UPDATE users SET password_hash = ?, updated_at = ? WHERE id = ?')
      .bind(newHash, Date.now(), user.id)
      .run();

    await db.prepare('DELETE FROM sessions WHERE user_id = ?').bind(user.id).run();
    await db.prepare("DELETE FROM amb_push_subscriptions WHERE owner_type='manager' AND owner_id=?").bind(user.id).run();
    await logAudit(db, user, 'PASSWORD_CHANGE', 'user', user.id, { employee_id: user.employee_id }, context.ip);

    return { status: 200, data: { success: true, message: 'Password updated successfully.' } };
  }

  // Admin password recovery uses separately issued, single-use offline codes.
  // Unknown accounts and incorrect codes receive the same response.
  if (urlPath === '/api/auth/recovery/reset' && normalizedMethod === 'POST') {
    const employeeId = String(body.employee_id || '').trim().toUpperCase();
    const code = normalizeRecoveryCode(String(body.recovery_code || ''));
    const newPassword = String(body.new_password || '');
    if (!employeeId || code.length < 20 || newPassword.length < 12 || newPassword.length > 256) {
      return { status: 400, data: { error: 'Enter your admin ID, recovery code and a new password of at least 12 characters.' } };
    }
    const target = await db.prepare(`SELECT id, role, status FROM users WHERE UPPER(employee_id) = ?`)
      .bind(employeeId).first<{ id: string; role: string; status: string }>();
    const invalid = { status: 400, data: { error: 'Recovery failed. Check the code or contact another Super Admin.' } };
    if (!target || target.status !== 'active' || !['super_admin', 'hr_admin'].includes(target.role)) return invalid;

    const now = Date.now();
    const attempt = await db.prepare('SELECT attempts, locked_until FROM admin_recovery_attempts WHERE user_id = ?')
      .bind(target.id).first<{attempts:number;locked_until:number}>();
    if (attempt && Number(attempt.locked_until) > now) {
      return { status: 429, data: { error: 'Too many attempts. Wait 15 minutes before trying again.' } };
    }
    const codeHash = await hashRecoveryCode(code);
    const found = await db.prepare('SELECT id FROM admin_recovery_codes WHERE user_id = ? AND code_hash = ? AND used_at IS NULL')
      .bind(target.id, codeHash).first<{ id: string }>();
    if (!found) {
      const next = (attempt && Number(attempt.locked_until) > 0 && Number(attempt.locked_until) <= now)
        ? 1 : (Number(attempt?.attempts || 0) + 1);
      await db.prepare(`INSERT INTO admin_recovery_attempts (user_id, attempts, locked_until) VALUES (?, ?, ?)
        ON CONFLICT(user_id) DO UPDATE SET attempts = excluded.attempts, locked_until = excluded.locked_until`)
        .bind(target.id, next, next >= 5 ? now + 15 * 60 * 1000 : 0).run();
      return invalid;
    }
    const passwordHash = await hashPassword(newPassword);
    // Conditional code consumption prevents two concurrent requests using the same code.
    const updated = await db.prepare(`UPDATE admin_recovery_codes SET used_at = ? WHERE id = ? AND used_at IS NULL`)
      .bind(now, found.id).run();
    if (updated.meta?.changes !== undefined && Number(updated.meta.changes) !== 1) return invalid;
    await db.prepare('UPDATE users SET password_hash = ?, updated_at = ? WHERE id = ?')
      .bind(passwordHash, now, target.id).run();
    await db.prepare('DELETE FROM sessions WHERE user_id = ?').bind(target.id).run();
    await db.prepare("DELETE FROM amb_push_subscriptions WHERE owner_type='manager' AND owner_id=?").bind(target.id).run();
    await db.prepare('DELETE FROM admin_recovery_attempts WHERE user_id = ?').bind(target.id).run();
    await logAudit(db, null, 'ADMIN_RECOVERY_RESET', 'user', target.id, { employee_id: employeeId }, context.ip);
    return { status: 200, data: { success: true, message: 'Password updated. Sign in with your new password.' } };
  }

  // From here down, require valid user session
  if (!user) {
    return { status: 401, data: { error: 'Authentication required' } };
  }

  if (urlPath === '/api/auth/activity' && normalizedMethod === 'POST') {
    return { status: 200, data: { success: true } };
  }

  if (urlPath === '/api/auth/recovery/status' && normalizedMethod === 'GET') {
    if (!['super_admin', 'hr_admin'].includes(user.role)) return { status: 403, data: { error: 'Only administrators have recovery codes.' } };
    const count = await db.prepare('SELECT COUNT(*) AS count FROM admin_recovery_codes WHERE user_id = ? AND used_at IS NULL')
      .bind(user.id).first<{ count: number }>();
    return { status: 200, data: { remaining: Number(count?.count || 0) } };
  }

  if (urlPath === '/api/auth/recovery/generate' && normalizedMethod === 'POST') {
    if (!['super_admin', 'hr_admin'].includes(user.role)) return { status: 403, data: { error: 'Only administrators have recovery codes.' } };
    const password = String(body.current_password || '');
    const row = await db.prepare('SELECT password_hash FROM users WHERE id = ?').bind(user.id).first<{ password_hash: string }>();
    if (!row || !await verifyPassword(password, row.password_hash)) return { status: 403, data: { error: 'Current password is incorrect.' } };
    const codes = generateRecoveryCodes(10);
    const statements = [db.prepare('DELETE FROM admin_recovery_codes WHERE user_id = ?').bind(user.id)];
    for (const code of codes) {
      statements.push(db.prepare('INSERT INTO admin_recovery_codes (id, user_id, code_hash, created_at) VALUES (?, ?, ?, ?)')
        .bind('rec_' + crypto.randomUUID(), user.id, await hashRecoveryCode(normalizeRecoveryCode(code)), Date.now()));
    }
    await db.batch(statements);
    await logAudit(db, user, 'RECOVERY_CODES_REGENERATED', 'user', user.id, { count: codes.length }, context.ip);
    return { status: 200, data: { codes, message: 'Store these codes safely. They will not be displayed again.' } };
  }

  if (urlPath === '/api/auth/logout-all' && normalizedMethod === 'POST') {
    await db.prepare('DELETE FROM sessions WHERE user_id = ?').bind(user.id).run();
    await db.prepare("DELETE FROM amb_push_subscriptions WHERE owner_type='manager' AND owner_id=?").bind(user.id).run();
    await logAudit(db, user, 'LOGOUT_ALL_DEVICES', 'user', user.id, {}, context.ip);
    return { status: 200, headers: { 'Set-Cookie': 'boss_session=; Path=/; HttpOnly; SameSite=Lax; Secure; Max-Age=0' }, data: { success: true } };
  }

  // -------------------------------------------------------------
  // ATTENDANCE: TODAY & PUNCH IN / OUT
  // -------------------------------------------------------------
  const todayDateStr = getDhakaDateString();
  const dayOfWeek = getDhakaDayOfWeek(todayDateStr);

  if(urlPath==='/api/workforce/revision'&&normalizedMethod==='GET'){
    const last=await db.prepare(`SELECT id,timestamp FROM audit_logs WHERE resource_type IN
      ('attendance','attendance_correction','employee_schedule','employee_annual_leave','leave_balance','leave','remote_work','overtime','settings','holiday')
      OR action IN ('CREATE_EMPLOYEE','UPDATE_EMPLOYEE','DELETE_EMPLOYEE') ORDER BY timestamp DESC,id DESC LIMIT 1`).first<{id:string;timestamp:number}>();
    return {status:200,data:{revision:`${todayDateStr}:${last?.timestamp??0}:${last?.id??''}`}};
  }

  if (urlPath === '/api/attendance/today' && normalizedMethod === 'GET') {
    // Calendar-day rollover is server-side, using Asia/Dhaka rather than the phone clock.
    await closePreviousOpenShifts(db, todayDateStr, user.id);
    const settings = (await db.prepare(`SELECT * FROM office_settings WHERE id = 'default'`).first<Record<string, unknown>>()) || {
      office_latitude: 23.7925,
      office_longitude: 90.4078,
      permitted_radius_meters: 300,
      max_gps_accuracy_meters: 100,
      work_start_time: '11:00',
      work_end_time: '19:00',
      grace_period_minutes: 15,
      weekly_holidays: '["Friday","Saturday"]',
    };

    // Check if user has approved remote work for today
    const remoteReq = await db
      .prepare(`SELECT id, status FROM remote_requests WHERE user_id = ? AND request_date = ? AND status = 'approved'`)
      .bind(user.id, todayDateStr)
      .first();

    const isRemoteApproved = !!remoteReq;

    // Check today's attendance record
    const attendance = await db
      .prepare('SELECT * FROM attendance_records WHERE user_id = ? AND attendance_date = ?')
      .bind(user.id, todayDateStr)
      .first<Record<string, unknown>>();

    // Historical missing-OUT entries remain visible as unresolved notices,
    // but they are never substituted for today's attendance.
    const previousMissingOut = await db.prepare(`SELECT attendance_date FROM attendance_records
      WHERE user_id=? AND attendance_date < ? AND status='missing_out'
        AND out_time IS NULL AND in_time IS NOT NULL
      ORDER BY attendance_date DESC LIMIT 1`).bind(user.id,todayDateStr).first<{attendance_date:string}>();

    // Check if today is a holiday
    const holiday = await db
      .prepare('SELECT * FROM holidays WHERE date <= ? AND COALESCE(end_date, date) >= ? ORDER BY date ASC LIMIT 1')
      .bind(todayDateStr, todayDateStr)
      .first();

    // Check the employee's assigned weekly schedule (falling back to office policy).
    const employeeSchedule = await getEmployeeSchedule(db,user.id);
    const isWeeklyOff = employeeSchedule.weeklyHolidays.includes(dayOfWeek);

    return {
      status: 200,
      data: {
        date: todayDateStr,
        dayName: dayOfWeek,
        isRemoteApproved,
        isHoliday: !!holiday,
        holidayName: holiday ? (holiday as { name: string }).name : null,
        isWeeklyOff,
        attendance: attendance || null,
        previousMissingOutDate: previousMissingOut?.attendance_date || null,
        settings: {
          office_name: settings.office_name,
          office_latitude: settings.office_latitude,
          office_longitude: settings.office_longitude,
          permitted_radius_meters: settings.permitted_radius_meters,
          max_gps_accuracy_meters: settings.max_gps_accuracy_meters,
          work_start_time: employeeSchedule.workStartTime,
          work_end_time: employeeSchedule.workEndTime,
          grace_period_minutes: employeeSchedule.gracePeriodMinutes,
        },
      },
    };
  }

  // PUNCH IN
  if (urlPath === '/api/attendance/punch-in' && normalizedMethod === 'POST') {
    if (user.role === 'super_admin') return {status:403,data:{error:'Super Admin accounts manage attendance but do not punch in.'}};
    const settings = (await db.prepare(`SELECT * FROM office_settings WHERE id = 'default'`).first<Record<string, unknown>>()) || {
      office_latitude: 23.7925,
      office_longitude: 90.4078,
      permitted_radius_meters: 300,
      max_gps_accuracy_meters: 100,
      work_start_time: '11:00',
      work_end_time: '19:00',
      grace_period_minutes: 15,
    };

    const schedule = await getEmployeeSchedule(db, user.id);
    if (todayDateStr < user.joining_date || (user.employment_end_date && todayDateStr > user.employment_end_date)) {
      return { status: 403, data: { error: 'Attendance is unavailable outside your employment dates.' } };
    }
    const approvedLeave=await db.prepare(`SELECT id,is_half_day,half_day_type FROM leave_requests WHERE user_id=? AND status='approved' AND start_date<=? AND end_date>=? LIMIT 1`)
      .bind(user.id,todayDateStr,todayDateStr).first<{id:string;is_half_day:number;half_day_type?:'first_half'|'second_half'|null}>();
    if(approvedLeave&&Number(approvedLeave.is_half_day)!==1)return {status:409,data:{error:'You have full-day approved leave for today and cannot punch in. Contact HR if the leave record is incorrect.'}};
    const halfDayWindow=approvedLeave?getHalfDaySchedule(schedule,approvedLeave.half_day_type==='second_half'?'second_half':'first_half'):null;
    const attendanceStart=halfDayWindow?.startTime||schedule.workStartTime;
    const attendanceEnd=halfDayWindow?.endTime||schedule.workEndTime;
    const attendanceScheduledMinutes=halfDayWindow?.scheduledMinutes||schedule.scheduledDurationMinutes;

    // A forgotten OUT from a previous date is recorded as missing_out, not
    // treated as an active shift on the new calendar day.
    await closePreviousOpenShifts(db, todayDateStr, user.id);

    // Check for existing punch-in today
    const existing = await db
      .prepare('SELECT * FROM attendance_records WHERE user_id = ? AND attendance_date = ?')
      .bind(user.id, todayDateStr)
      .first<Record<string, unknown>>();

    if (existing) {
      return {
        status: 400,
        data: {
          error: `An attendance record already exists for today${existing.in_time ? ` at ${existing.in_time}` : ''}. Ask HR to correct it instead of creating a duplicate.`,
        },
      };
    }

    const workMode = (body.work_mode === 'remote') ? 'remote' : 'office';
    let distanceMeters = 0;
    let accuracyMeters = Number(body.accuracy);
    const userLat = Number(body.latitude);
    const userLon = Number(body.longitude);

    if (workMode === 'office') {
      const officeLat = Number(settings.office_latitude);
      const officeLon = Number(settings.office_longitude);
      const maxRadius = Number(settings.permitted_radius_meters) || 300;
      const maxAccuracy = Number(settings.max_gps_accuracy_meters) || 100;

      const geoCheck = verifyLocationGeofence(
        userLat,
        userLon,
        accuracyMeters,
        officeLat,
        officeLon,
        maxRadius,
        maxAccuracy
      );

      if (!geoCheck.allowed) {
        return {
          status: 400,
          data: {
            error: geoCheck.message || 'Geofence check failed.',
            distanceMeters: geoCheck.distanceMeters,
            permittedRadius: maxRadius,
          },
        };
      }
      distanceMeters = geoCheck.distanceMeters;
    } else {
      // Must have approved remote request
      const approvedRemote = await db
        .prepare(`SELECT id FROM remote_requests WHERE user_id = ? AND request_date = ? AND status = 'approved'`)
        .bind(user.id, todayDateStr)
        .first();

      if (!approvedRemote) {
        return {
          status: 403,
          data: {
            error: 'Remote attendance requires an approved remote work request for today.',
          },
        };
      }
    }

    // Trusted server time in Asia/Dhaka
    const inTime = getDhakaTimeString();
    const inTimestamp = Date.now();
    const lateMinutes = calculateLateness(inTime, attendanceStart, schedule.gracePeriodMinutes);

    const initialStatus = lateMinutes > 0 ? 'late' : 'present';
    const recordId = 'att_' + user.id + '_' + todayDateStr.replace(/-/g, '');

    const scheduleSnapshot = JSON.stringify({
      work_start_time: schedule.workStartTime,
      work_end_time: schedule.workEndTime,
      grace_period_minutes: schedule.gracePeriodMinutes,
      scheduled_duration_minutes: schedule.scheduledDurationMinutes,
      half_day_hours: schedule.halfDayHours,
      weekly_holidays: schedule.weeklyHolidays,
      attendance_start_time: attendanceStart,
      attendance_end_time: attendanceEnd,
      attendance_scheduled_duration_minutes: attendanceScheduledMinutes,
      half_day_leave_type: approvedLeave ? String(approvedLeave.half_day_type||'first_half') : null,
    });

    try {
      await db
        .prepare(
          `INSERT INTO attendance_records (
            id, user_id, attendance_date, work_mode, in_time, in_timestamp,
            in_latitude, in_longitude, in_distance_meters, in_accuracy_meters,
            in_verified, late_minutes, status, schedule_snapshot, created_at, updated_at
          ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`
        )
        .bind(
          recordId,
          user.id,
          todayDateStr,
          workMode,
          inTime,
          inTimestamp,
          workMode === 'office' ? userLat : null,
          workMode === 'office' ? userLon : null,
          workMode === 'office' ? distanceMeters : null,
          workMode === 'office' ? accuracyMeters : null,
          workMode === 'office' ? 1 : 0,
          lateMinutes,
          initialStatus,
          scheduleSnapshot,
          Date.now(),
          Date.now()
        )
        .run();

      await logAudit(
        db,
        user,
        'PUNCH_IN',
        'attendance',
        recordId,
        { in_time: inTime, work_mode: workMode, distanceMeters, lateMinutes },
        context.ip
      );

      return {
        status: 200,
        data: {
          success: true,
          message: `${workMode === 'remote' ? 'Remote' : 'Office'} IN successful — ${inTime}`,
          inTime,
          distanceMeters,
          lateMinutes,
          status: initialStatus,
        },
      };
    } catch (err: unknown) {
      console.error('Punch in insert error:', err);
      return {
        status: 400,
        data: { error: 'Attendance punch-in could not be recorded or already recorded for today.' },
      };
    }
  }

  // PUNCH OUT
  if (urlPath === '/api/attendance/punch-out' && normalizedMethod === 'POST') {
    if (user.role === 'super_admin') return {status:403,data:{error:'Super Admin accounts manage attendance but do not punch out.'}};
    const settings = (await db.prepare(`SELECT * FROM office_settings WHERE id = 'default'`).first<Record<string, unknown>>()) || {
      office_latitude: 23.7925,
      office_longitude: 90.4078,
      permitted_radius_meters: 300,
      max_gps_accuracy_meters: 100,
      work_start_time: '11:00',
      work_end_time: '19:00',
      scheduled_duration_minutes: 480,
    };

    // OUT is allowed for today's shift only. Previous dates require a
    // correction, preventing invented multi-day durations after a missed OUT.
    const existing = await db
      .prepare("SELECT * FROM attendance_records WHERE user_id=? AND attendance_date=? AND out_timestamp IS NULL AND in_time IS NOT NULL LIMIT 1")
      .bind(user.id, todayDateStr)
      .first<Record<string, unknown>>();

    if (!existing || !existing.in_time) {
      return {
        status: 400,
        data: { error: 'Cannot mark Office OUT without marking Office IN first.' },
      };
    }

    if (existing.out_time) {
      return {
        status: 400,
        data: { error: `Office OUT has already been marked for today at ${existing.out_time}.` },
      };
    }

    const workMode = existing.work_mode as string;
    let distanceMeters = 0;
    const accuracyMeters = Number(body.accuracy);
    const userLat = Number(body.latitude);
    const userLon = Number(body.longitude);

    if (workMode === 'office') {
      const officeLat = Number(settings.office_latitude);
      const officeLon = Number(settings.office_longitude);
      const maxRadius = Number(settings.permitted_radius_meters) || 300;
      const maxAccuracy = Number(settings.max_gps_accuracy_meters) || 100;

      const geoCheck = verifyLocationGeofence(
        userLat,
        userLon,
        accuracyMeters,
        officeLat,
        officeLon,
        maxRadius,
        maxAccuracy
      );

      if (!geoCheck.allowed) {
        return {
          status: 400,
          data: {
            error: geoCheck.message || 'Geofence verification failed.',
            distanceMeters: geoCheck.distanceMeters,
          },
        };
      }
      distanceMeters = geoCheck.distanceMeters;
    }

    const outTime = getDhakaTimeString();
    const outTimestamp = Date.now();
    const inTime = String(existing.in_time);

    const elapsedMs = outTimestamp - Number(existing.in_timestamp);
    if (!Number.isFinite(elapsedMs) || elapsedMs < 0 || elapsedMs > 24 * 3600_000)
      return {status:400,data:{error:'This shift needs an attendance correction: missing or invalid IN timestamp, or more than 24 hours elapsed.'}};
    const totalDurationMinutes = Math.floor(elapsedMs / 60_000);
    const currentSchedule = await getEmployeeSchedule(db, user.id);
    let savedSchedule: Record<string, unknown> = {};
    try { savedSchedule = JSON.parse(String(existing.schedule_snapshot || '{}')); } catch { savedSchedule = {}; }
    const scheduledEnd = String(savedSchedule.attendance_end_time || savedSchedule.work_end_time || currentSchedule.workEndTime);
    const scheduledTotal = Number(savedSchedule.attendance_scheduled_duration_minutes ?? savedSchedule.scheduled_duration_minutes ?? currentSchedule.scheduledDurationMinutes);
    const hasApprovedHalfDayLeave=Boolean(savedSchedule.half_day_leave_type);
    const halfDayThreshold = Math.max(0.5, Number(savedSchedule.half_day_hours ?? currentSchedule.halfDayHours)) * 60;
    const extraMinutes = outTime < String(existing.in_time) ? Math.max(0,totalDurationMinutes-scheduledTotal) : calculateExtraMinutes(outTime, scheduledEnd);
    const shortfallMinutes = Math.max(0, scheduledTotal - totalDurationMinutes);

    // Use the schedule snapshot captured at clock-in, not policy settings that
    // may have changed during the employee's shift.
    let finalStatus = existing.status;
    if (hasApprovedHalfDayLeave || totalDurationMinutes < halfDayThreshold) {
      finalStatus = 'half_day';
    } else if (existing.late_minutes && Number(existing.late_minutes) > 0) {
      finalStatus = 'late';
    } else {
      finalStatus = 'present';
    }

    const punchOutNow=Date.now();
    const overtimePolicyRow=await db.prepare("SELECT overtime_policy FROM office_settings WHERE id='default'").first<{overtime_policy:string}>();
    const autoApproveOvertime=overtimePolicyRow?.overtime_policy==='auto_approve';
    const overtimeStatement=extraMinutes>0
      ? db.prepare(`INSERT INTO overtime_requests(id,user_id,attendance_record_id,attendance_date,requested_minutes,approved_minutes,reason,status,reviewed_by,action_reason,submitted_at,reviewed_at,created_at,updated_at)
          VALUES(?,?,?,?,?,?,?,?,?,?,?,?,?,?) ON CONFLICT(attendance_record_id) DO UPDATE SET requested_minutes=excluded.requested_minutes,
          approved_minutes=excluded.approved_minutes,status=excluded.status,reviewed_by=excluded.reviewed_by,action_reason=excluded.action_reason,reviewed_at=excluded.reviewed_at,updated_at=excluded.updated_at`)
          .bind('ot_'+crypto.randomUUID(),user.id,existing.id,todayDateStr,extraMinutes,autoApproveOvertime?extraMinutes:0,'',autoApproveOvertime?'approved':'pending',autoApproveOvertime?'System':null,autoApproveOvertime?'Automatically approved by office overtime policy.':null,punchOutNow,autoApproveOvertime?punchOutNow:null,punchOutNow,punchOutNow)
      : db.prepare("UPDATE overtime_requests SET status='cancelled',approved_minutes=0,action_reason='No overtime remains after attendance calculation.',updated_at=? WHERE attendance_record_id=? AND status IN ('pending','approved')")
          .bind(punchOutNow,existing.id);
    try{await db.batch([
      db.prepare(`UPDATE attendance_records SET out_time = ?, out_timestamp = ?, out_latitude = ?, out_longitude = ?,
        out_distance_meters = ?, out_accuracy_meters = ?, out_verified = ?, total_duration_minutes = ?, extra_minutes = ?, shortfall_minutes = ?,
        status = ?, updated_at = ? WHERE id = ?`)
        .bind(outTime,outTimestamp,workMode==='office'?userLat:null,workMode==='office'?userLon:null,
          workMode==='office'?distanceMeters:null,workMode==='office'?accuracyMeters:null,workMode==='office'?1:0,
          totalDurationMinutes,extraMinutes,shortfallMinutes,finalStatus,punchOutNow,existing.id),
      overtimeStatement,
    ]);}catch(error){return {status:409,data:{error:error instanceof Error?error.message:'Unable to finalize attendance and overtime.'}};}


    await logAudit(
      db,
      user,
      'PUNCH_OUT',
      'attendance',
      String(existing.id),
      { out_time: outTime, totalDurationMinutes, extraMinutes },
      context.ip
    );

    return {
      status: 200,
      data: {
        success: true,
        message: `${workMode === 'remote' ? 'Remote' : 'Office'} OUT successful — ${outTime}`,
        outTime,
        totalDurationMinutes,
        extraMinutes,
        status: finalStatus,
      },
    };
  }

  // -------------------------------------------------------------
  // ATTENDANCE: HISTORY & CALENDAR
  // -------------------------------------------------------------
  if (urlPath === '/api/attendance/history' && normalizedMethod === 'GET') {
    let sql = `
      SELECT a.*, u.employee_id, u.name as employee_name, u.team, u.designation
      FROM attendance_records a
      JOIN users u ON a.user_id = u.id
      WHERE 1=1
    `;
    const params: unknown[] = [];

    // Role restrictions
    if (user.role === 'employee') {
      sql += ' AND a.user_id = ?';
      params.push(user.id);
    } else if (user.role === 'team_manager') {
      sql += ' AND (u.team = ? OR a.user_id = ?)';
      params.push(user.team, user.id);
    } else {
      // Super admin & HR Admin can filter by userId or team
      if (query.userId) {
        sql += ' AND a.user_id = ?';
        params.push(query.userId);
      }
      if (query.team) {
        sql += ' AND u.team = ?';
        params.push(query.team);
      }
    }

    if (query.startDate) {
      sql += ' AND a.attendance_date >= ?';
      params.push(query.startDate);
    }
    if (query.endDate) {
      sql += ' AND a.attendance_date <= ?';
      params.push(query.endDate);
    }
    if (query.status) {
      sql += ' AND a.status = ?';
      params.push(query.status);
    }

    sql += ' ORDER BY a.attendance_date DESC, a.in_time DESC LIMIT 100';

    const records = await db.prepare(sql).bind(...params).all();

    return {
      status: 200,
      data: { records: records.results || [] },
    };
  }

  if (urlPath === '/api/attendance/calendar' && normalizedMethod === 'GET') {
    const targetUserId = (user.role === 'super_admin' || user.role === 'hr_admin' || user.role === 'team_manager') && query.userId
      ? query.userId
      : user.id;

    const targetUser = await db.prepare('SELECT * FROM users WHERE id = ?').bind(targetUserId).first<Record<string, unknown>>();
    if (!targetUser) {
      return { status: 404, data: { error: 'Employee not found' } };
    }
    if (user.role === 'team_manager' && targetUserId !== user.id && targetUser.team !== user.team) {
      return { status: 403, data: { error: 'Calendar access is limited to your team.' } };
    }

    const yearMonth = query.month || todayDateStr.substring(0, 7);
    if(!/^\d{4}-(0[1-9]|1[0-2])$/.test(yearMonth))return {status:400,data:{error:'Invalid calendar month.'}};
    const startDate = `${yearMonth}-01`;
    const [y, m] = yearMonth.split('-').map(Number);
    const lastDayOfMonth = new Date(Date.UTC(y, m, 0)).getUTCDate();
    const endDate = `${yearMonth}-${String(lastDayOfMonth).padStart(2, '0')}`;

    const employeeScheduleTimeline = await getEmployeeScheduleTimeline(db,targetUserId);

    // Fetch attendance for month
    const attList = (await db
      .prepare('SELECT * FROM attendance_records WHERE user_id = ? AND attendance_date >= ? AND attendance_date <= ?')
      .bind(targetUserId, startDate, endDate)
      .all<Record<string, unknown>>()).results || [];
    const attMap = new Map<string, Record<string, unknown>>(attList.map(r => [String(r.attendance_date), r]));

    // Fetch approved leaves
    const leaveList = (await db
      .prepare(`
        SELECT lr.*, lc.name as category_name, lc.color
        FROM leave_requests lr
        JOIN leave_categories lc ON lr.category_id = lc.id
        WHERE lr.user_id = ? AND lr.status = 'approved'
          AND ((lr.start_date <= ? AND lr.end_date >= ?) OR (lr.start_date >= ? AND lr.start_date <= ?))
      `)
      .bind(targetUserId, endDate, startDate, startDate, endDate)
      .all<Record<string, unknown>>()).results || [];

    // Fetch holidays
    const holidayList = (await db
      .prepare('SELECT * FROM holidays WHERE date <= ? AND COALESCE(end_date, date) >= ? ORDER BY date ASC')
      .bind(endDate, startDate)
      .all<Record<string, unknown>>()).results || [];

    const days = [];
    const joiningDate = String(targetUser.joining_date);

    for (let d = 1; d <= lastDayOfMonth; d++) {
      const dayDateStr = `${yearMonth}-${String(d).padStart(2, '0')}`;
      const dayName = getDhakaDayOfWeek(dayDateStr);
      const isPast = dayDateStr < todayDateStr;
      const isToday = dayDateStr === todayDateStr;
      const isFuture = dayDateStr > todayDateStr;
      const employmentEndDate = targetUser.employment_end_date ? String(targetUser.employment_end_date) : targetUser.status === 'inactive' ? todayDateStr : null;
      const isEmployed = dayDateStr >= joiningDate && (!employmentEndDate || dayDateStr <= employmentEndDate);

      const att = attMap.get(dayDateStr);
      const hol = holidayList.find(h =>
        dayDateStr >= String(h.date) && dayDateStr <= String(h.end_date || h.date)
      );
      const isWeeklyOff = employeeScheduleTimeline.forDate(dayDateStr).weeklyHolidays.includes(dayName);

      // Check leave
      const leave = leaveList.find(l => dayDateStr >= String(l.start_date) && dayDateStr <= String(l.end_date));

      let dayStatus: 'present' | 'late' | 'remote' | 'half_day' | 'leave' | 'holiday' | 'weekly_off' | 'missing_out' | 'absent' | 'future' | 'pending' | 'not_employed' = 'future';
      let title = '';

      if (!isEmployed) {
        dayStatus = 'not_employed';
        title = dayDateStr < joiningDate ? 'Before Joining Date' : 'After Employment End Date';
      } else if (att) {
        if (att.out_time === null && !isToday) {
          dayStatus = 'missing_out';
          title = leave&&Number(leave.is_half_day)===1 ? `Missing OUT · ${leave.category_name} half-day leave` : 'Missing OUT';
        } else if (leave&&Number(leave.is_half_day)===1) {
          dayStatus = 'half_day';
          title = `${att.work_mode==='remote'?'Remote work':'Attendance'} + ${leave.category_name} (Half Day Leave)`;
        } else if (att.work_mode === 'remote') {
          dayStatus = 'remote';
          title = 'Remote Work';
        } else if (att.status === 'half_day') {
          dayStatus = 'half_day';
          title = 'Half Day';
        } else if (att.status === 'late') {
          dayStatus = 'late';
          title = `Late (${att.late_minutes}m)`;
        } else {
          dayStatus = 'present';
          title = 'Present';
        }
      } else if (leave) {
        dayStatus = Number(leave.is_half_day)===1 ? 'half_day' : 'leave';
        title = `${leave.category_name} (${leave.is_half_day ? 'Half Day' : 'Full Day'})`;
      } else if (hol) {
        dayStatus = Number(hol.is_full_day ?? 1) === 1 ? 'holiday' : 'half_day';
        title = Number(hol.is_full_day ?? 1) === 1 ? String(hol.name) : `Half-day holiday: ${String(hol.name)}`;
      } else if (isWeeklyOff) {
        dayStatus = 'weekly_off';
        title = 'Weekly Off';
      } else if (isFuture) {
        dayStatus = 'future';
        title = 'Upcoming Working Day';
      } else {
        // Active employee, past date, no attendance, no leave, not holiday, not weekly off.
        dayStatus = isToday ? 'pending' : 'absent';
        title = isToday ? 'Awaiting Punch-in' : 'Absent';
      }

      days.push({
        date: dayDateStr,
        dayNumber: d,
        dayName,
        status: dayStatus,
        title,
        attendance: att || null,
        holiday: hol || null,
        leave: leave || null,
      });
    }

    return {
      status: 200,
      data: {
        month: yearMonth,
        employee: { id: targetUser.id, name: targetUser.name, employee_id: targetUser.employee_id },
        days,
      },
    };
  }

  if(urlPath==='/api/attendance/policy'&&normalizedMethod==='GET'){
    const [schedule,settings]=await Promise.all([
      getEmployeeSchedule(db,user.id),
      db.prepare("SELECT permitted_radius_meters AS gps_radius_meters,max_gps_accuracy_meters FROM office_settings WHERE id='default'").first<{gps_radius_meters:number;max_gps_accuracy_meters:number}>(),
    ]);
    return {status:200,data:{schedule,gps_radius_meters:Number(settings?.gps_radius_meters??300),max_gps_accuracy_meters:Number(settings?.max_gps_accuracy_meters??100)}};
  }

  // -------------------------------------------------------------
  // DASHBOARD SUMMARY
  // -------------------------------------------------------------
  if (urlPath === '/api/dashboard/summary' && normalizedMethod === 'GET') {
    // 1. Employee personal monthly stats
    const monthPrefix = todayDateStr.substring(0, 7);
    const personalAtt = (await db
      .prepare('SELECT * FROM attendance_records WHERE user_id = ? AND attendance_date LIKE ?')
      .bind(user.id, `${monthPrefix}%`)
      .all<Record<string, unknown>>()).results || [];

    let personalOfficeDays = 0;
    let personalRemoteDays = 0;
    let personalLateDays = 0;
    let personalMinutes = 0;

    for (const p of personalAtt) {
      if (p.work_mode === 'office') personalOfficeDays++;
      if (p.work_mode === 'remote') personalRemoteDays++;
      if (Number(p.late_minutes) > 0) personalLateDays++;
      personalMinutes += Number(p.total_duration_minutes) || 0;
    }

    // Ensure the current year's balances exist before showing them. This also
    // makes the first January visit initialize balances for existing employees.
    await ensureLeaveBalances(db,user.id,Number(todayDateStr.slice(0,4)),user.joining_date);
    const annualLeave=await getAnnualLeaveSummary(db,user.id,Number(todayDateStr.slice(0,4)));
    // Leave balances for current user
    const leaveBalances = (await db
      .prepare(`
        SELECT lb.*, lc.name, lc.color, lc.default_days_per_year
        FROM leave_balances lb
        JOIN leave_categories lc ON lb.category_id = lc.id
        WHERE lb.user_id = ? AND lb.year = ?
      `)
      .bind(user.id, Number(todayDateStr.slice(0,4)))
      .all<Record<string, unknown>>()).results || [];

    // Admin / Manager Company-wide Stats
    let companySummary = null;
    if (user.role !== 'employee') {
      const managerView = user.role === 'team_manager';
      const employeeRows = (await db.prepare(`SELECT u.id,u.team,u.joining_date,u.employment_end_date,ews.weekly_holidays_json
        FROM users u LEFT JOIN employee_work_schedules ews ON ews.user_id=u.id
        WHERE u.status='active' AND u.role<>'super_admin' ${managerView?'AND u.team=?':''}`)
        .bind(...(managerView?[user.team]:[])).all<Record<string,unknown>>()).results || [];
      const eligibleEmployees=employeeRows.filter(row=>String(row.joining_date)<=todayDateStr&&(!row.employment_end_date||String(row.employment_end_date)>=todayDateStr));
      const todayAtt = (await db.prepare(`SELECT ar.* FROM attendance_records ar JOIN users u ON u.id=ar.user_id
        WHERE ar.attendance_date=? AND u.role<>'super_admin' AND u.status='active' AND u.joining_date<=? AND (u.employment_end_date IS NULL OR u.employment_end_date>=?) ${managerView?'AND u.team=?':''}`)
        .bind(todayDateStr,todayDateStr,todayDateStr,...(managerView?[user.team]:[])).all<Record<string,unknown>>()).results || [];
      const attendanceByUser=new Map(todayAtt.map(row=>[String(row.user_id),row]));
      const todayLeaves=(await db.prepare(`SELECT lr.user_id,lr.is_half_day FROM leave_requests lr JOIN users u ON u.id=lr.user_id
        WHERE lr.status='approved' AND lr.start_date<=? AND lr.end_date>=? AND u.role<>'super_admin' AND u.status='active' AND u.joining_date<=? AND (u.employment_end_date IS NULL OR u.employment_end_date>=?) ${managerView?'AND u.team=?':''}`)
        .bind(todayDateStr,todayDateStr,todayDateStr,todayDateStr,...(managerView?[user.team]:[])).all<Record<string,unknown>>()).results || [];
      const leaveByUser=new Map(todayLeaves.map(row=>[String(row.user_id),row]));
      const todayHoliday=await db.prepare(`SELECT id,is_full_day FROM holidays WHERE date<=? AND COALESCE(end_date,date)>=? LIMIT 1`)
        .bind(todayDateStr,todayDateStr).first<{id:string;is_full_day:number}>();
      const fullDayHoliday=Boolean(todayHoliday&&Number(todayHoliday.is_full_day)===1);
      const workingEmployeeIds:string[]=[];
      for(const row of eligibleEmployees){
        const schedule=await getEmployeeSchedule(db,String(row.id),todayDateStr);
        if(!fullDayHoliday&&!schedule.weeklyHolidays.includes(dayOfWeek))workingEmployeeIds.push(String(row.id));
      }
      const officeToday=todayAtt.filter(row=>row.work_mode==='office').length;
      const remoteToday=todayAtt.filter(row=>row.work_mode==='remote').length;
      const lateToday=todayAtt.filter(row=>Number(row.late_minutes)>0).length;
      const missingCheckout=todayAtt.filter(row=>row.in_time&&!row.out_time).length;
      const halfDayLeaveIds=new Set(todayLeaves.filter(row=>Number(row.is_half_day)===1).map(row=>String(row.user_id)));
      const halfDayAttendanceIds=new Set(todayAtt.filter(row=>String(row.status)==='half_day'||halfDayLeaveIds.has(String(row.user_id))).map(row=>String(row.user_id)));
      const halfDayIds=new Set([...halfDayLeaveIds,...halfDayAttendanceIds]);
      const onLeaveCount=todayLeaves.filter(row=>Number(row.is_half_day)!==1).length;
      const presentCount=todayAtt.filter(row=>!halfDayAttendanceIds.has(String(row.user_id))).length;
      const workingIdSet=new Set(workingEmployeeIds);
      const fullDayLeaveUnits=todayLeaves.filter(row=>Number(row.is_half_day)!==1&&workingIdSet.has(String(row.user_id))).length;
      const halfDayLeaveUnits=[...halfDayLeaveIds].filter(id=>workingIdSet.has(id)).length*0.5;
      const scheduledUnits=Math.max(0,workingEmployeeIds.length*(todayHoliday&&Number(todayHoliday.is_full_day)===0?0.5:1)-fullDayLeaveUnits-halfDayLeaveUnits);
      const absentCount=workingEmployeeIds.filter(id=>!attendanceByUser.has(id)&&!leaveByUser.has(id)).length;
      const pendingParams=managerView?[user.team,user.id]:[];
      const teamScope=managerView?"JOIN users u ON u.id=r.user_id WHERE r.status='pending' AND u.team=? AND u.id<>?":"WHERE r.status='pending'";
      const pendingLeave=await db.prepare(`SELECT COUNT(*) AS count FROM leave_requests r ${teamScope}`).bind(...pendingParams).first<{count:number}>();
      const pendingRemote=await db.prepare(`SELECT COUNT(*) AS count FROM remote_requests r ${teamScope}`).bind(...pendingParams).first<{count:number}>();
      const pendingCorrections=await db.prepare(`SELECT COUNT(*) AS count FROM attendance_corrections r ${teamScope}`).bind(...pendingParams).first<{count:number}>();
      const totalActive=eligibleEmployees.length;
      const leaveCount=onLeaveCount;
      const attendanceRate=scheduledUnits>0?Math.min(100,Math.round(((presentCount+halfDayAttendanceIds.size*0.5)/scheduledUnits)*100)):0;

      companySummary = {
        totalEmployees: totalActive,
        presentToday: presentCount,
        halfDayToday: halfDayIds.size,
        attendanceRate,
        officeAttendees: officeToday,
        remoteAttendees: remoteToday,
        lateArrivals: lateToday,
        onLeave: leaveCount,
        absentToday: fullDayHoliday ? 0 : absentCount,
        missingCheckouts: missingCheckout,
        pendingApprovals: {
          leave: pendingLeave ? pendingLeave.count : 0,
          remote: pendingRemote ? pendingRemote.count : 0,
          corrections: pendingCorrections ? pendingCorrections.count : 0,
          total: (pendingLeave?.count || 0) + (pendingRemote?.count || 0) + (pendingCorrections?.count || 0),
        },
      };
    }

    return {
      status: 200,
      data: {
        personal: {
          officeDays: personalOfficeDays,
          remoteDays: personalRemoteDays,
          lateDays: personalLateDays,
          totalMinutes: personalMinutes,
          leaveBalances, annualLeave,
        },
        company: companySummary,
      },
    };
  }

  // -------------------------------------------------------------
  // REMOTE WORK REQUESTS
  // -------------------------------------------------------------
  if (urlPath === '/api/remote-work' && normalizedMethod === 'GET') {
    let sql = `
      SELECT r.*, u.employee_id, u.name as employee_name, u.team
      FROM remote_requests r
      JOIN users u ON r.user_id = u.id
      WHERE 1=1
    `;
    const params: unknown[] = [];

    if (user.role === 'employee') {
      sql += ' AND r.user_id = ?';
      params.push(user.id);
    } else if (user.role === 'team_manager') {
      sql += ' AND (u.team = ? OR r.user_id = ?)';
      params.push(user.team, user.id);
    }

    sql += ' ORDER BY r.request_date DESC LIMIT 100';
    const list = await db.prepare(sql).bind(...params).all<Record<string, unknown>>();

    return { status: 200, data: { requests: list.results || [] } };
  }

  if (urlPath === '/api/remote-work' && normalizedMethod === 'POST') {
    const requestDate = String(body.request_date || '').trim();
    const reason = String(body.reason || '').trim();

    if (!isValidDateString(requestDate) || requestDate < todayDateStr || reason.length < 3) {
      return { status: 400, data: { error: 'Choose today or a future remote-work date and provide a reason of at least 3 characters.' } };
    }
    const employee = await db.prepare('SELECT status,joining_date,employment_end_date FROM users WHERE id=?').bind(user.id)
      .first<{status:string;joining_date:string;employment_end_date?:string|null}>();
    if (!employee || employee.status !== 'active' || requestDate < employee.joining_date || (employee.employment_end_date && requestDate > employee.employment_end_date))
      return { status: 400, data: { error: 'Remote-work date must fall within your active employment period.' } };
    const leaveConflict = await db.prepare(`SELECT id FROM leave_requests WHERE user_id=? AND status IN ('pending','approved')
      AND start_date<=? AND end_date>=? LIMIT 1`).bind(user.id,requestDate,requestDate).first();
    if (leaveConflict) return { status: 409, data: { error: 'A pending or approved leave request already exists for this date.' } };
    const attendanceConflict=await db.prepare('SELECT id FROM attendance_records WHERE user_id=? AND attendance_date=? LIMIT 1').bind(user.id,requestDate).first();
    if(attendanceConflict)return {status:409,data:{error:'Attendance is already recorded for this date. Remote work must be approved before clock-in.'}};

    // Check duplicate
    const existing = await db
      .prepare(`SELECT id, status FROM remote_requests WHERE user_id = ? AND request_date = ? AND status IN ('pending', 'approved')`)
      .bind(user.id, requestDate)
      .first();

    if (existing) {
      return { status: 400, data: { error: 'A remote work request already exists for this date.' } };
    }

    const reqId = 'rem_' + Math.random().toString(36).substring(2, 11);
    await db
      .prepare(
        `INSERT INTO remote_requests (id, user_id, request_date, reason, status, created_at) VALUES (?, ?, ?, ?, 'pending', ?)`
      )
      .bind(reqId, user.id, requestDate, reason, Date.now())
      .run();

    await logAudit(db, user, 'CREATE_REMOTE_REQUEST', 'remote_work', reqId, { requestDate, reason }, context.ip);

    return { status: 200, data: { success: true, message: 'Remote work request submitted for approval.' } };
  }

  if (urlPath.startsWith('/api/remote-work/') && urlPath.endsWith('/action') && normalizedMethod === 'PUT') {
    if (user.role === 'employee') {
      return { status: 403, data: { error: 'Not authorized to approve remote work requests.' } };
    }

    const id = urlPath.replace('/api/remote-work/', '').replace('/action', '');
    const action = String(body.status); // 'approved' | 'rejected'
    const actionReason = String(body.action_reason || '');

    if (action !== 'approved' && action !== 'rejected') {
      return { status: 400, data: { error: 'Invalid action.' } };
    }
    if (action === 'rejected' && !actionReason.trim()) return {status:400,data:{error:'Provide a reason when rejecting a remote-work request.'}};

    const request = await db.prepare(`SELECT r.status,r.user_id,r.request_date,u.team,u.status AS employee_status,u.joining_date,u.employment_end_date
      FROM remote_requests r JOIN users u ON u.id=r.user_id WHERE r.id=?`).bind(id).first<{status:string;user_id:string;request_date:string;team:string;employee_status:string;joining_date:string;employment_end_date?:string|null}>();
    if (!request) return {status:404,data:{error:'Remote work request not found.'}};
    if (request.user_id === user.id) return {status:403,data:{error:'You cannot approve or reject your own remote-work request.'}};
    if (user.role === 'team_manager' && request.team !== user.team)
      return {status:403,data:{error:'Managers can approve other employees in their own team only.'}};
    if (request.status !== 'pending') return {status:409,data:{error:'This remote request has already been reviewed.'}};
    if(action==='approved'&&(request.employee_status!=='active'||request.request_date<request.joining_date||(request.employment_end_date&&request.request_date>request.employment_end_date)))
      return {status:409,data:{error:'The remote-work date is no longer within the employee’s active employment period.'}};
    if(action==='approved'){
      const leaveConflict=await db.prepare(`SELECT id FROM leave_requests WHERE user_id=? AND status IN ('pending','approved')
        AND start_date<=? AND end_date>=? LIMIT 1`).bind(request.user_id,request.request_date,request.request_date).first();
      if(leaveConflict)return {status:409,data:{error:'A pending or approved leave request conflicts with this remote-work date.'}};
      const attendanceConflict=await db.prepare('SELECT id FROM attendance_records WHERE user_id=? AND attendance_date=? LIMIT 1').bind(request.user_id,request.request_date).first();
      if(attendanceConflict)return {status:409,data:{error:'Attendance is already recorded for this date. Remote work must be approved before clock-in.'}};
    }
    const updated = await db.prepare('UPDATE remote_requests SET status = ?, approved_by = ?, action_reason = ?, action_timestamp = ? WHERE id = ? AND status = ?')
      .bind(action,user.name,actionReason,Date.now(),id,'pending').run();
    if (updated.meta?.changes === 0) return {status:409,data:{error:'This remote request has already been reviewed.'}};

    await logAudit(db, user, `REMOTE_REQUEST_${action.toUpperCase()}`, 'remote_work', id, { actionReason }, context.ip);

    return { status: 200, data: { success: true, message: `Remote request ${action}.` } };
  }

  // -------------------------------------------------------------
  if(urlPath==='/api/overtime'&&normalizedMethod==='GET'){
    let sql=`SELECT o.*,u.employee_id,u.name AS employee_name,u.team FROM overtime_requests o JOIN users u ON u.id=o.user_id WHERE 1=1`;
    const params:unknown[]=[];
    if(user.role==='employee'){sql+=' AND o.user_id=?';params.push(user.id);}
    else if(user.role==='team_manager'){sql+=' AND (u.team=? OR o.user_id=?)';params.push(user.team,user.id);}
    sql+=` ORDER BY CASE o.status WHEN 'pending' THEN 0 ELSE 1 END,o.attendance_date DESC LIMIT 500`;
    const requests=await db.prepare(sql).bind(...params).all<Record<string,unknown>>();
    return {status:200,data:{requests:requests.results||[]}};
  }
  const overtimeReasonMatch=urlPath.match(/^\/api\/overtime\/([^/]+)\/reason$/);
  if(overtimeReasonMatch&&normalizedMethod==='PUT'){
    const id=overtimeReasonMatch[1];const reason=String(body.reason||'').trim().slice(0,500);
    if(reason.length<5)return {status:400,data:{error:'Provide at least 5 characters explaining the overtime.'}};
    const request=await db.prepare('SELECT user_id,status FROM overtime_requests WHERE id=?').bind(id).first<{user_id:string;status:string}>();
    if(!request)return {status:404,data:{error:'Overtime request not found.'}};
    if(request.user_id!==user.id)return {status:403,data:{error:'You can only explain your own overtime request.'}};
    if(request.status!=='pending')return {status:409,data:{error:'Only pending overtime requests can be updated.'}};
    const updated=await db.prepare("UPDATE overtime_requests SET reason=?,updated_at=? WHERE id=? AND user_id=? AND status='pending'").bind(reason,Date.now(),id,user.id).run();
    if(Number(updated.meta?.changes||0)!==1)return {status:409,data:{error:'Overtime request changed. Reload and retry.'}};
    return {status:200,data:{success:true,message:'Overtime explanation saved.'}};
  }
  const overtimeActionMatch=urlPath.match(/^\/api\/overtime\/([^/]+)\/action$/);
  if(overtimeActionMatch&&normalizedMethod==='PUT'){
    if(user.role==='employee')return {status:403,data:{error:'Only a manager or HR can review overtime.'}};
    const id=overtimeActionMatch[1];const action=String(body.status||'');const actionReason=String(body.action_reason||'').trim().slice(0,500);
    if(!['approved','rejected'].includes(action))return {status:400,data:{error:'Choose approve or reject.'}};
    if(action==='rejected'&&actionReason.length<5)return {status:400,data:{error:'Provide a reason of at least 5 characters when rejecting overtime.'}};
    const request=await db.prepare(`SELECT o.*,u.team FROM overtime_requests o JOIN users u ON u.id=o.user_id WHERE o.id=?`).bind(id).first<Record<string,unknown>>();
    if(!request)return {status:404,data:{error:'Overtime request not found.'}};
    if(String(request.user_id)===user.id)return {status:403,data:{error:'You cannot approve your own overtime.'}};
    if(user.role==='team_manager'&&String(request.team)!==user.team)return {status:403,data:{error:'Managers can review overtime for their own team only.'}};
    if(request.status!=='pending')return {status:409,data:{error:'This overtime request has already been reviewed.'}};
    const approvedMinutes=action==='approved'?Number(body.approved_minutes??request.requested_minutes):0;
    if(action==='approved'&&(!Number.isInteger(approvedMinutes)||approvedMinutes<1||approvedMinutes>Number(request.requested_minutes)))return {status:400,data:{error:'Approved overtime must be a whole number between 1 and the requested minutes.'}};
    const now=Date.now();
    const updated=await db.prepare(`UPDATE overtime_requests SET status=?,approved_minutes=?,reviewed_by=?,action_reason=?,reviewed_at=?,updated_at=? WHERE id=? AND status='pending'`)
      .bind(action,approvedMinutes,user.name,actionReason,now,now,id).run();
    if(Number(updated.meta?.changes||0)!==1)return {status:409,data:{error:'Overtime request changed. Reload and retry.'}};
    await logAudit(db,user,`OVERTIME_${action.toUpperCase()}`,'overtime',id,{approvedMinutes,actionReason},context.ip);
    return {status:200,data:{success:true,message:`Overtime ${action}.`}};
  }

  // LEAVE MANAGEMENT — one working-day policy and auditable balances
  // -------------------------------------------------------------
  if (urlPath === '/api/leaves/categories' && normalizedMethod === 'GET') {
    const currentYear=Number(getDhakaDateString().slice(0,4));
    const list = await db.prepare(`SELECT lc.*,
      COALESCE((SELECT ee.annual_days FROM employee_leave_entitlements ee WHERE ee.user_id=? AND ee.category_id=lc.id AND ee.effective_from_year<=? ORDER BY ee.effective_from_year DESC LIMIT 1),lc.default_days_per_year) AS annual_entitlement_days
      FROM leave_categories lc ORDER BY lc.name`).bind(user.id,currentYear).all();
    return { status: 200, data: { categories: list.results || [] } };
  }

  if (urlPath === '/api/leaves/balances' && normalizedMethod === 'GET') {
    const targetUserId = query.userId && ['super_admin', 'hr_admin'].includes(user.role) ? query.userId : user.id;
    const target = await db.prepare('SELECT id,joining_date,team FROM users WHERE id=?').bind(targetUserId)
      .first<{id:string;joining_date:string;team:string}>();
    if (!target) return { status: 404, data: { error: 'Employee not found.' } };
    if (user.role === 'team_manager' && targetUserId !== user.id && target.team !== user.team)
      return { status: 403, data: { error: 'Leave balances are limited to your own team.' } };
    if (user.role === 'employee' && targetUserId !== user.id)
      return { status: 403, data: { error: 'You can only view your own leave balances.' } };
    const currentYear = Number(getDhakaDateString().slice(0, 4));
    const year = Number(query.year || currentYear);
    if (!Number.isInteger(year) || year < 2000 || year > 2100) return { status: 400, data: { error: 'Invalid leave year.' } };
    if (year >= currentYear) await ensureLeaveBalances(db, targetUserId, year, target.joining_date);
    const list = await db.prepare(`SELECT lc.id AS category_id,lc.name,lc.color,lc.paid,lc.requires_balance,lc.default_days_per_year,
      COALESCE(lb.id,'') AS id,COALESCE(lb.year,?) AS year,COALESCE(lb.allocated_days,0) AS allocated_days,
      COALESCE(lb.used_days,0) AS used_days,COALESCE(lb.pending_days,0) AS pending_days
      FROM leave_categories lc LEFT JOIN leave_balances lb ON lb.category_id=lc.id AND lb.user_id=? AND lb.year=? ORDER BY lc.name`)
      .bind(year,targetUserId,year).all();
    return { status: 200, data: { year, balances: list.results || [], annualLeave:await getAnnualLeaveSummary(db,targetUserId,year) } };
  }

  if (urlPath === '/api/leaves/estimate' && normalizedMethod === 'POST') {
    const startDate=String(body.start_date||'');const endDate=String(body.end_date||'');
    const isHalfDay=body.is_half_day===true||Number(body.is_half_day)===1;
    if(!isValidDateString(startDate)||!isValidDateString(endDate)||endDate<startDate)return {status:400,data:{error:'Enter a valid leave date range.'}};
    if(startDate<user.joining_date||(user.employment_end_date&&endDate>user.employment_end_date))return {status:400,data:{error:'Leave dates must fall within your employment dates.'}};
    const timeline=await getEmployeeScheduleTimeline(db,user.id);const schedule=timeline.forDate(startDate);const policy=await getLeavePolicy(db);const holidays=await getHolidaysInRange(db,startDate,endDate);
    try{
      const details=calculateLeaveDetails({startDate,endDate,isHalfDay,weeklyHolidays:schedule.weeklyHolidays,weeklyHolidaysForDate:date=>timeline.forDate(date).weeklyHolidays,holidays,
        excludeWeeklyHolidays:policy.excludeWeeklyHolidays,excludePublicHolidays:policy.excludePublicHolidays});
      return {status:200,data:{days_count:Object.values(details.breakdown).reduce((sum,n)=>sum+n,0),days_by_year:details.breakdown,
        chargeable_dates:details.chargeableDates,excluded_dates:details.excludedDates,policy}};
    }catch(error){return {status:400,data:{error:error instanceof Error?error.message:'Unable to estimate leave.'}};}
  }

  if (urlPath === '/api/leaves/requests' && normalizedMethod === 'GET') {
    let sql = `SELECT lr.*,u.employee_id,u.name AS employee_name,u.team,lc.name AS category_name,lc.color,lc.paid,lc.requires_balance
      FROM leave_requests lr JOIN users u ON lr.user_id=u.id JOIN leave_categories lc ON lr.category_id=lc.id WHERE 1=1`;
    const params: unknown[] = [];
    if (user.role === 'employee') { sql += ' AND lr.user_id=?'; params.push(user.id); }
    else if (user.role === 'team_manager') { sql += ' AND (u.team=? OR lr.user_id=?)'; params.push(user.team,user.id); }
    if (query.userId && ['super_admin','hr_admin'].includes(user.role)) { sql += ' AND lr.user_id=?'; params.push(query.userId); }
    if (query.status) { sql += ' AND lr.status=?'; params.push(query.status); }
    if (query.startDate) { sql += ' AND lr.end_date>=?'; params.push(query.startDate); }
    if (query.endDate) { sql += ' AND lr.start_date<=?'; params.push(query.endDate); }
    sql += ' ORDER BY lr.created_at DESC LIMIT 250';
    const list = await db.prepare(sql).bind(...params).all();
    return { status: 200, data: { requests: list.results || [] } };
  }

  if (urlPath === '/api/leaves/requests' && normalizedMethod === 'POST') {
    const categoryId = String(body.category_id || '').trim();
    const startDate = String(body.start_date || '').trim();
    const endDate = String(body.end_date || '').trim();
    const isHalfDay = body.is_half_day === true || Number(body.is_half_day) === 1;
    const halfDayType = isHalfDay ? String(body.half_day_type || 'first_half') : null;
    const reason = String(body.reason || '').trim().slice(0, 1000);
    if (!categoryId || !startDate || !endDate || reason.length < 3) return { status: 400, data: { error: 'Choose a leave type and date range, and provide a reason of at least 3 characters.' } };
    if (isHalfDay && !['first_half','second_half'].includes(String(halfDayType))) return { status: 400, data: { error: 'Choose a valid half-day period.' } };
    if (!isValidDateString(startDate) || !isValidDateString(endDate) || endDate < startDate) return { status: 400, data: { error: 'Enter a valid date range.' } };
    const employee = await db.prepare('SELECT status,joining_date,employment_end_date FROM users WHERE id=?').bind(user.id)
      .first<{status:string;joining_date:string;employment_end_date?:string|null}>();
    if (!employee || employee.status !== 'active' || startDate < employee.joining_date || (employee.employment_end_date && endDate > employee.employment_end_date))
      return { status: 400, data: { error: 'Leave dates must fall within your active employment period.' } };
    const attendanceConflict=await db.prepare('SELECT attendance_date,total_duration_minutes,out_time FROM attendance_records WHERE user_id=? AND attendance_date BETWEEN ? AND ? LIMIT 1')
      .bind(user.id,startDate,endDate).first<{attendance_date:string;total_duration_minutes:number;out_time?:string|null}>();
    if(attendanceConflict){
      if(!isHalfDay||attendanceConflict.attendance_date!==startDate||!attendanceConflict.out_time)
        return {status:409,data:{error:`Attendance is already recorded on ${attendanceConflict.attendance_date}. Only a completed half-day shift can be paired with half-day leave.`}};
      const daySchedule=await getEmployeeSchedule(db,user.id,startDate);
      if(Number(attendanceConflict.total_duration_minutes||0)>daySchedule.halfDayHours*60)
        return {status:409,data:{error:'The recorded work duration exceeds the configured half-day threshold; this date cannot be submitted as half-day leave.'}};
    }
    const remoteConflict=await db.prepare(`SELECT request_date FROM remote_requests WHERE user_id=? AND status IN ('pending','approved') AND request_date BETWEEN ? AND ? LIMIT 1`)
      .bind(user.id,startDate,endDate).first<{request_date:string}>();
    if(remoteConflict)return {status:409,data:{error:`A pending or approved remote-work request already exists on ${remoteConflict.request_date}.`}};
    const category = await db.prepare('SELECT * FROM leave_categories WHERE id=?').bind(categoryId).first<Record<string,unknown>>();
    if (!category) return { status: 404, data: { error: 'Leave category not found.' } };
    const scheduleTimeline = await getEmployeeScheduleTimeline(db,user.id);
    const schedule = scheduleTimeline.forDate(startDate);
    const policy = await getLeavePolicy(db);
    const holidays = await getHolidaysInRange(db,startDate,endDate);
    let daysByYear: DateBreakdown;let calculationSnapshot='';
    try {
      const calculation=calculateLeaveDetails({startDate,endDate,isHalfDay,weeklyHolidays:schedule.weeklyHolidays,weeklyHolidaysForDate:date=>scheduleTimeline.forDate(date).weeklyHolidays,holidays,
        excludeWeeklyHolidays:policy.excludeWeeklyHolidays,excludePublicHolidays:policy.excludePublicHolidays});
      daysByYear=calculation.breakdown;
      calculationSnapshot=JSON.stringify({version:1,policy:{excludeWeeklyHolidays:policy.excludeWeeklyHolidays,excludePublicHolidays:policy.excludePublicHolidays},
        chargeableDates:calculation.chargeableDates,excludedDates:calculation.excludedDates});
    } catch (error) {
      return { status: 400, data: { error: error instanceof Error ? error.message : 'Unable to calculate leave days.' } };
    }
    const daysCount = Object.values(daysByYear).reduce((sum,days)=>sum+days,0);
    if(daysCount<=0)return {status:400,data:{error:'The selected dates contain no chargeable working days under the current holiday and weekly-off policy.'}};
    const overlap = await db.prepare(`SELECT id FROM leave_requests WHERE user_id=? AND status IN ('pending','approved')
      AND start_date<=? AND end_date>=? LIMIT 1`).bind(user.id,endDate,startDate).first();
    if (overlap) return { status: 409, data: { error: 'You already have a pending or approved leave request overlapping these dates.' } };
    for (const [yearText,days] of Object.entries(daysByYear)) {
      const year = Number(yearText);
      await ensureLeaveBalances(db,user.id,year,employee.joining_date);
      if (Number(category.requires_balance ?? 1) === 1) {
        const balance=await getAnnualLeaveSummary(db,user.id,year);
        const remaining = Number(balance?.allocated_days||0)-Number(balance?.used_days||0)-Number(balance?.pending_days||0);
        if (!balance || days > remaining + 0.0001)
          return { status: 400, data: { error: `Insufficient total annual leave balance for ${year}. Available: ${Math.max(0,remaining)} days; requested: ${days} days.` } };
      }
    }

    const reqId = 'lvr_' + crypto.randomUUID();
    const statements = [db.prepare(`INSERT INTO leave_requests
      (id,user_id,category_id,start_date,end_date,is_half_day,half_day_type,days_count,days_by_year,reason,status,source,created_by,created_at,calculation_snapshot)
      VALUES(?,?,?,?,?,?,?,?,?,?,'pending','employee_request',?,?,?)`)
      .bind(reqId,user.id,categoryId,startDate,endDate,isHalfDay?1:0,halfDayType,daysCount,JSON.stringify(daysByYear),reason,user.id,Date.now(),calculationSnapshot)];
    for (const [yearText,days] of Object.entries(daysByYear)) {
      const year=Number(yearText);
      statements.push(db.prepare('UPDATE leave_balances SET pending_days=pending_days+? WHERE user_id=? AND category_id=? AND year=?')
        .bind(days,user.id,categoryId,year));
      statements.push(db.prepare(`INSERT INTO leave_transactions
        (id,user_id,category_id,year,transaction_type,days_delta,reference_id,reason,created_by,created_at)
        VALUES(?,?,?,?, 'pending', ?, ?, ?, ?, ?)`)
        .bind('ltx_'+crypto.randomUUID(),user.id,categoryId,year,-days,reqId,`Pending leave request ${startDate} to ${endDate}`,user.id,Date.now()));
    }
    try { await db.batch(statements); }
    catch (error) { return { status: 409, data: { error: error instanceof Error ? error.message : 'Leave request conflicts with another active request or balance.' } }; }
    await logAudit(db,user,'APPLY_LEAVE','leave',reqId,{categoryId,startDate,endDate,daysCount,daysByYear},context.ip);
    return { status: 201, data: { success:true,message:'Leave application submitted successfully.',days_count:daysCount,days_by_year:daysByYear } };
  }

  if (urlPath.startsWith('/api/leaves/requests/') && urlPath.endsWith('/cancel') && normalizedMethod === 'PUT') {
    const id=urlPath.slice('/api/leaves/requests/'.length,-'/cancel'.length);
    const req=await db.prepare('SELECT * FROM leave_requests WHERE id=?').bind(id).first<Record<string,unknown>>();
    if (!req) return {status:404,data:{error:'Leave request not found.'}};
    const isAdmin=['super_admin','hr_admin'].includes(user.role);
    if (req.user_id!==user.id && !isAdmin) return {status:403,data:{error:'You cannot cancel this request.'}};
    if (!['pending','approved'].includes(String(req.status))) return {status:409,data:{error:'Only pending or approved leave can be cancelled.'}};
    if(req.status==='approved'&&!isAdmin)return {status:403,data:{error:'Only HR Admin or Super Admin can cancel approved leave. Ask HR to review a cancellation request.'}};
    if(req.status==='approved'&&req.user_id===user.id)return {status:403,data:{error:'You cannot cancel your own approved leave. Another HR Admin or Super Admin must review it.'}};
    if(req.status==='approved'){
      const attendance=await db.prepare('SELECT attendance_date FROM attendance_records WHERE user_id=? AND attendance_date BETWEEN ? AND ? LIMIT 1')
        .bind(req.user_id,req.start_date,req.end_date).first<{attendance_date:string}>();
      if(attendance)return {status:409,data:{error:`Attendance is recorded on ${attendance.attendance_date}. This approved leave cannot be cancelled automatically; use a documented HR balance/attendance adjustment.`}};
    }
    const reason=String(body.reason||'').trim().slice(0,1000);
    if(req.status==='approved'&&reason.length<5)return {status:400,data:{error:'Provide a reason of at least 5 characters when cancelling approved leave.'}};
    const token=crypto.randomUUID(); const now=Date.now();
    const breakdown=parseDaysByYear(req.days_by_year,Number(String(req.start_date).slice(0,4)),Number(req.days_count??1));
    const wasApproved=req.status==='approved';
    const cancellationReason=reason||'Cancelled by requester';
    const statements=[db.prepare(`UPDATE leave_requests SET status='cancelled',action_token=?,approved_by=?,action_reason=?,action_timestamp=? WHERE id=? AND status=? AND days_count=? AND COALESCE(calculation_snapshot,'')=?`)
      .bind(token,user.name,cancellationReason,now,id,req.status,Number(req.days_count),String(req.calculation_snapshot||''))];
    for(const [yearText,days] of Object.entries(breakdown)){
      if(wasApproved){
        statements.push(db.prepare(`UPDATE leave_balances SET used_days=MAX(0,used_days-?) WHERE user_id=? AND category_id=? AND year=?
          AND EXISTS(SELECT 1 FROM leave_requests WHERE id=? AND status='cancelled' AND action_token=?)`)
          .bind(days,req.user_id,req.category_id,Number(yearText),id,token));
      }else{
        statements.push(db.prepare(`UPDATE leave_balances SET pending_days=MAX(0,pending_days-?) WHERE user_id=? AND category_id=? AND year=?
          AND EXISTS(SELECT 1 FROM leave_requests WHERE id=? AND status='cancelled' AND action_token=?)`)
          .bind(days,req.user_id,req.category_id,Number(yearText),id,token));
      }
      statements.push(db.prepare(`INSERT INTO leave_transactions(id,user_id,category_id,year,transaction_type,days_delta,reference_id,reason,created_by,created_at)
        SELECT ?,?,?,?,?,?,?,?,?,? WHERE EXISTS(SELECT 1 FROM leave_requests WHERE id=? AND status='cancelled' AND action_token=?)`)
        .bind('ltx_'+crypto.randomUUID(),req.user_id,req.category_id,Number(yearText),'reversal',days,token,wasApproved?'Approved leave cancelled — usage restored':'Pending leave cancelled — reservation released',user.id,now,id,token));
    }
    const results=await db.batch(statements);
    if(Number(results[0]?.meta?.changes||0)!==1)return {status:409,data:{error:'Leave request was already processed.'}};
    await logAudit(db,user,wasApproved?'CANCEL_APPROVED_LEAVE':'CANCEL_LEAVE','leave',id,{reason:cancellationReason,restoredDays:breakdown},context.ip);
    return {status:200,data:{success:true,message:wasApproved?'Approved leave cancelled and balance restored.':'Pending leave request cancelled.'}};
  }

  if (urlPath.startsWith('/api/leaves/requests/') && urlPath.endsWith('/action') && normalizedMethod === 'PUT') {
    if (!['super_admin','hr_admin','team_manager'].includes(user.role)) return {status:403,data:{error:'Not authorized to review leave applications.'}};
    const id=urlPath.slice('/api/leaves/requests/'.length,-'/action'.length);
    const action=String(body.status||''); const actionReason=String(body.action_reason||'').trim().slice(0,1000);
    if(!['approved','rejected'].includes(action))return {status:400,data:{error:'Invalid leave decision.'}};
    if(action==='rejected'&&!actionReason)return {status:400,data:{error:'Provide a reason when rejecting a leave request.'}};
    const req=await db.prepare('SELECT * FROM leave_requests WHERE id=?').bind(id).first<Record<string,unknown>>();
    if(!req)return {status:404,data:{error:'Leave request not found.'}};
    if(String(req.user_id)===user.id)return {status:403,data:{error:'You cannot approve or reject your own leave request. Another authorized administrator must review it.'}};
    if(user.role==='team_manager'){
      const requester=await db.prepare('SELECT team FROM users WHERE id=?').bind(req.user_id).first<{team:string}>();
      if(!requester||requester.team!==user.team)return {status:403,data:{error:'Managers can review other employees in their own team only.'}};
    }
    if(req.status!=='pending')return {status:409,data:{error:`Request is already ${String(req.status)}.`}};
    const requester=await db.prepare('SELECT joining_date,employment_end_date,status FROM users WHERE id=?').bind(req.user_id).first<{joining_date:string;employment_end_date?:string|null;status:string}>();
    if(action==='approved'&&(!requester||requester.status!=='active'||String(req.start_date)<requester.joining_date||(requester.employment_end_date&&String(req.end_date)>requester.employment_end_date)))
      return {status:409,data:{error:'The leave dates are no longer within the employee’s active employment period.'}};
    if(action==='approved'){
      const attendanceConflict=await db.prepare('SELECT attendance_date,total_duration_minutes,out_time FROM attendance_records WHERE user_id=? AND attendance_date BETWEEN ? AND ? LIMIT 1')
        .bind(req.user_id,req.start_date,req.end_date).first<{attendance_date:string;total_duration_minutes:number;out_time?:string|null}>();
      if(attendanceConflict){
        if(Number(req.is_half_day)!==1||attendanceConflict.attendance_date!==String(req.start_date)||!attendanceConflict.out_time)
          return {status:409,data:{error:`Attendance is already recorded on ${attendanceConflict.attendance_date}. Only a completed half-day shift can be paired with half-day leave.`}};
        const daySchedule=await getEmployeeSchedule(db,String(req.user_id),String(req.start_date));
        if(Number(attendanceConflict.total_duration_minutes||0)>daySchedule.halfDayHours*60)
          return {status:409,data:{error:'The recorded work duration exceeds the configured half-day threshold; this request cannot be approved as half-day leave.'}};
      }
      const remoteConflict=await db.prepare(`SELECT request_date FROM remote_requests WHERE user_id=? AND status IN ('pending','approved') AND request_date BETWEEN ? AND ? LIMIT 1`)
        .bind(req.user_id,req.start_date,req.end_date).first<{request_date:string}>();
      if(remoteConflict)return {status:409,data:{error:`A pending or approved remote-work request conflicts with ${remoteConflict.request_date}.`}};
    }
    const category=await db.prepare('SELECT requires_balance FROM leave_categories WHERE id=?').bind(req.category_id).first<{requires_balance:number}>();
    if(!category)return {status:404,data:{error:'Leave category no longer exists.'}};
    const legacyReservationYear=req.created_at?Number(getDhakaDateString(new Date(Number(req.created_at))).slice(0,4)):Number(String(req.start_date).slice(0,4));
    let breakdown=parseDaysByYear(req.days_by_year,legacyReservationYear,Number(req.days_count??1));
    let calculationSnapshot=String(req.calculation_snapshot||'');
    let daysCount=Number(req.days_count??Object.values(breakdown).reduce((sum,n)=>sum+n,0));
    if(action==='approved'&&daysCount<=0)return {status:409,data:{error:'This request now has no chargeable working days. Cancel or reject it instead.'}};
    const token=crypto.randomUUID();const now=Date.now();
    const reconciliationStatements:ReturnType<typeof db.prepare>[]=[];
    if(action==='approved'){
      try{
        const timeline=await getEmployeeScheduleTimeline(db,String(req.user_id));
        const schedule=timeline.forDate(String(req.start_date));
        const policy=await getLeavePolicy(db);
        const holidays=await getHolidaysInRange(db,String(req.start_date),String(req.end_date));
        const calculation=calculateLeaveDetails({startDate:String(req.start_date),endDate:String(req.end_date),isHalfDay:Number(req.is_half_day)===1,
          weeklyHolidays:schedule.weeklyHolidays,weeklyHolidaysForDate:date=>timeline.forDate(date).weeklyHolidays,holidays,
          excludeWeeklyHolidays:policy.excludeWeeklyHolidays,excludePublicHolidays:policy.excludePublicHolidays,allowZero:true});
        // A concurrent policy change may have happened after the pending request
        // was submitted. Recheck future dates on approval, keeping recorded past
        // working-day calculations intact.
        if(calculationSnapshot){
          try{
            const old=JSON.parse(calculationSnapshot);
            if(Array.isArray(old.chargeableDates)&&Array.isArray(old.excludedDates)){
              calculation.chargeableDates=[...old.chargeableDates.filter((d:{date:string})=>d.date<todayDateStr),...calculation.chargeableDates.filter(d=>d.date>=todayDateStr)];
              calculation.excludedDates=[...old.excludedDates.filter((d:{date:string})=>d.date<todayDateStr),...calculation.excludedDates.filter(d=>d.date>=todayDateStr)];
              calculation.breakdown={};
              for(const d of calculation.chargeableDates)calculation.breakdown[d.date.slice(0,4)]=(calculation.breakdown[d.date.slice(0,4)]||0)+Number(d.days);
            }
          }catch{/* legacy malformed snapshot */}
        }
        const newBreakdown=calculation.breakdown;
        const newDaysCount=Object.values(newBreakdown).reduce((sum,n)=>sum+n,0);
        if(newDaysCount<=0)return {status:409,data:{error:'This request has no chargeable working days under the current policy. Reject or cancel it and submit a corrected request if needed.'}};
        const oldBreakdown=breakdown;
        const years=[...new Set([...Object.keys(oldBreakdown),...Object.keys(newBreakdown)])].sort();
        for(const yearText of years){
          const year=Number(yearText),oldDays=Number(oldBreakdown[yearText]||0),newDays=Number(newBreakdown[yearText]||0);
          await ensureLeaveBalances(db,String(req.user_id),year,requester?.joining_date);
          if(Math.abs(oldDays-newDays)>0.0001){
            reconciliationStatements.push(db.prepare(`UPDATE leave_balances SET pending_days=MAX(0,pending_days-?)+? WHERE user_id=? AND category_id=? AND year=?
              AND EXISTS(SELECT 1 FROM leave_requests WHERE id=? AND status='approved' AND action_token=?)`)
              .bind(oldDays,newDays,req.user_id,req.category_id,year,id,token));
            if(oldDays>0)reconciliationStatements.push(db.prepare(`INSERT INTO leave_transactions(id,user_id,category_id,year,transaction_type,days_delta,reference_id,reason,created_by,created_at)
              SELECT ?,?,?,?,?,?,?,?,?,? WHERE EXISTS(SELECT 1 FROM leave_requests WHERE id=? AND status='approved' AND action_token=?)`)
              .bind('ltx_'+crypto.randomUUID(),req.user_id,req.category_id,year,'reversal',oldDays,`legacy-reconcile-release:${id}:${year}`,'Release old calendar-day reservation during working-day reconciliation',user.id,Date.now(),id,token));
            if(newDays>0)reconciliationStatements.push(db.prepare(`INSERT INTO leave_transactions(id,user_id,category_id,year,transaction_type,days_delta,reference_id,reason,created_by,created_at)
              SELECT ?,?,?,?,?,?,?,?,?,? WHERE EXISTS(SELECT 1 FROM leave_requests WHERE id=? AND status='approved' AND action_token=?)`)
              .bind('ltx_'+crypto.randomUUID(),req.user_id,req.category_id,year,'pending',-newDays,`legacy-reconcile-reserve:${id}:${year}`,'Reserve recalculated working-day leave',user.id,Date.now(),id,token));
          }
        }
        breakdown=newBreakdown;daysCount=newDaysCount;
        calculationSnapshot=JSON.stringify({version:1,policy:{excludeWeeklyHolidays:policy.excludeWeeklyHolidays,excludePublicHolidays:policy.excludePublicHolidays},
          chargeableDates:calculation.chargeableDates,excludedDates:calculation.excludedDates,legacyReconciledAt:Date.now()});
      }catch(error){return {status:409,data:{error:error instanceof Error?error.message:'Unable to recalculate this pending leave request.'}};}
    }
    for(const yearText of Object.keys(breakdown))await ensureLeaveBalances(db,String(req.user_id),Number(yearText),requester?.joining_date);
    const statements=[db.prepare(`UPDATE leave_requests SET status=?,days_count=?,days_by_year=?,calculation_snapshot=?,approved_by=?,action_reason=?,action_timestamp=?,action_token=? WHERE id=? AND status='pending' AND days_count=? AND COALESCE(calculation_snapshot,'')=?`)
      .bind(action,daysCount,JSON.stringify(breakdown),calculationSnapshot||null,user.name,actionReason,now,token,id,Number(req.days_count),String(req.calculation_snapshot||'')),...reconciliationStatements];
    for(const [yearText,days] of Object.entries(breakdown)){
      const year=Number(yearText);
      statements.push(db.prepare(`UPDATE leave_balances SET pending_days=MAX(0,pending_days-?),used_days=used_days+? WHERE user_id=? AND category_id=? AND year=?
        AND EXISTS(SELECT 1 FROM leave_requests WHERE id=? AND status=? AND action_token=?)`)
        .bind(days,action==='approved'?days:0,req.user_id,req.category_id,year,id,action,token));
      if(action==='approved'){
        statements.push(db.prepare(`INSERT INTO leave_transactions(id,user_id,category_id,year,transaction_type,days_delta,reference_id,reason,created_by,created_at)
          SELECT ?,?,?,?,?,?,?,?,?,? WHERE EXISTS(SELECT 1 FROM leave_requests WHERE id=? AND status='approved' AND action_token=?)`)
          .bind('ltx_'+crypto.randomUUID(),req.user_id,req.category_id,year,'reversal',days,token,'Release pending leave reservation',user.id,now,id,token));
        statements.push(db.prepare(`INSERT INTO leave_transactions(id,user_id,category_id,year,transaction_type,days_delta,reference_id,reason,created_by,created_at)
          SELECT ?,?,?,?,?,?,?,?,?,? WHERE EXISTS(SELECT 1 FROM leave_requests WHERE id=? AND status='approved' AND action_token=?)`)
          .bind('ltx_'+crypto.randomUUID(),req.user_id,req.category_id,year,'leave_taken',-days,token,actionReason||'Approved leave',user.id,now,id,token));
      } else {
        statements.push(db.prepare(`INSERT INTO leave_transactions(id,user_id,category_id,year,transaction_type,days_delta,reference_id,reason,created_by,created_at)
          SELECT ?,?,?,?,?,?,?,?,?,? WHERE EXISTS(SELECT 1 FROM leave_requests WHERE id=? AND status='rejected' AND action_token=?)`)
          .bind('ltx_'+crypto.randomUUID(),req.user_id,req.category_id,year,'reversal',days,token,actionReason,user.id,now,id,token));
      }
    }
    let results;
    try{results=await db.batch(statements);}catch(error){return {status:409,data:{error:error instanceof Error?error.message:'Leave balance changed or the request conflicts with attendance. Refresh and retry.'}};}
    if(Number(results[0]?.meta?.changes||0)!==1)return {status:409,data:{error:'Leave request was reviewed by another administrator. Refresh and retry.'}};
    await logAudit(db,user,`LEAVE_${action.toUpperCase()}`,'leave',id,{actionReason,daysByYear:breakdown,requiresBalance:Number(category?.requires_balance??1)===1},context.ip);
    return {status:200,data:{success:true,message:`Leave request has been ${action}.`}};
  }

  // -------------------------------------------------------------
  // SUPER ADMIN: DIRECT ATTENDANCE ADJUSTMENT, WITH AUDIT TRAIL
  // -------------------------------------------------------------
  if (urlPath === '/api/admin/attendance/record' && normalizedMethod === 'GET') {
    if (user.role !== 'super_admin') return {status:403,data:{error:'Super Admin only.'}};
    const employeeId = String(query.employee_id || '').trim().toUpperCase();
    const date = String(query.date || '');
    if (!/^[A-Z0-9_-]{1,60}$/.test(employeeId) || !isValidDateString(date))
      return {status:400,data:{error:'Valid employee ID and attendance date are required.'}};
    const target = await db.prepare(`SELECT id,employee_id,name,role,joining_date,employment_end_date FROM users WHERE UPPER(employee_id)=?`)
      .bind(employeeId).first<Record<string,unknown>>();
    if (!target || target.role === 'super_admin') return {status:404,data:{error:'Employee not found.'}};
    const record = await db.prepare('SELECT * FROM attendance_records WHERE user_id=? AND attendance_date=?')
      .bind(target.id,date).first<Record<string,unknown>>();
    return {status:200,data:{employee:target,record:record || null}};
  }

  if (urlPath === '/api/admin/attendance/adjust' && normalizedMethod === 'PUT') {
    if (user.role !== 'super_admin') return {status:403,data:{error:'Only Super Admin can directly adjust attendance.'}};
    const employeeId = String(body.employee_id || '').trim().toUpperCase();
    const date = String(body.attendance_date || '');
    const input: ManualAttendanceInput = {
      inTime: String(body.in_time || ''),
      outTime: body.out_time ? String(body.out_time) : null,
      reason: String(body.reason || '').trim(),
    };
    const validationError = validateAttendanceAdjustment(date,todayDateStr,input);
    if (!/^[A-Z0-9_-]{1,60}$/.test(employeeId) || validationError)
      return {status:400,data:{error:validationError || 'Invalid Employee ID.'}};
    const target = await db.prepare(`SELECT id,employee_id,name,role,joining_date,employment_end_date FROM users WHERE UPPER(employee_id)=?`)
      .bind(employeeId).first<Record<string,unknown>>();
    if (!target || target.role === 'super_admin') return {status:404,data:{error:'Employee not found or ineligible.'}};
    if(String(target.id)===user.id)return {status:403,data:{error:'You cannot manually adjust your own attendance. Another Super Admin must review it.'}};
    if (date < String(target.joining_date) || (target.employment_end_date && date > String(target.employment_end_date))) return {status:400,data:{error:'Attendance date must fall within employment.'}};
    const approvedLeave=await db.prepare(`SELECT id,is_half_day FROM leave_requests WHERE user_id=? AND status='approved' AND start_date<=? AND end_date>=? LIMIT 1`)
      .bind(String(target.id),date,date).first<{id:string;is_half_day:number}>();
    if(approvedLeave&&Number(approvedLeave.is_half_day)!==1)return {status:409,data:{error:'Attendance cannot be adjusted on a full-day approved leave date. Correct the leave record first.'}};
    const approvedRemote=await db.prepare(`SELECT id FROM remote_requests WHERE user_id=? AND request_date=? AND status='approved' LIMIT 1`).bind(String(target.id),date).first();
    const schedule = await getEmployeeSchedule(db,String(target.id),date);
    try {
      const outcome = await applyManualAttendanceUpdate(db,{
        targetUserId:String(target.id),date,input,actor:user,ip:context.ip || '127.0.0.1',
        scheduledStart:schedule.workStartTime,
        scheduledEnd:schedule.workEndTime,
        graceMinutes:schedule.gracePeriodMinutes,
        scheduledMinutes:schedule.scheduledDurationMinutes,
        halfDayHours:schedule.halfDayHours,
        weeklyHolidays:schedule.weeklyHolidays,
        workMode:approvedRemote?'remote':'office',
      });
      return {status:200,data:{success:true,message:'Attendance adjusted and logged for audit.',recordId:outcome}};
    } catch (error) {
      return {status:400,data:{error:error instanceof Error ? error.message : 'Could not adjust attendance.'}};
    }
  }

  // -------------------------------------------------------------
  // ATTENDANCE CORRECTIONS
  // -------------------------------------------------------------
  if (urlPath === '/api/corrections' && normalizedMethod === 'GET') {
    let sql = `
      SELECT ac.*, u.employee_id, u.name as employee_name, u.team
      FROM attendance_corrections ac
      JOIN users u ON ac.user_id = u.id
      WHERE 1=1
    `;
    const params: unknown[] = [];

    if (user.role === 'employee') {
      sql += ' AND ac.user_id = ?';
      params.push(user.id);
    } else if (user.role === 'team_manager') {
      sql += ' AND (u.team = ? OR ac.user_id = ?)';
      params.push(user.team, user.id);
    }

    sql += ' ORDER BY ac.created_at DESC LIMIT 100';
    const list = await db.prepare(sql).bind(...params).all();

    return { status: 200, data: { corrections: list.results || [] } };
  }

  if (urlPath === '/api/corrections' && normalizedMethod === 'POST') {
    const attendanceDate = String(body.attendance_date || '');
    const correctionType = String(body.correction_type || 'both');
    const requestedInTime = body.requested_in_time ? String(body.requested_in_time) : null;
    const requestedOutTime = body.requested_out_time ? String(body.requested_out_time) : null;
    const explanation = String(body.explanation || '').trim();

    if (!isValidDateString(attendanceDate) || explanation.length < 3) {
      return { status: 400, data: { error: 'Please specify a valid date and an explanation of at least 3 characters.' } };
    }
    if (attendanceDate > todayDateStr || attendanceDate < user.joining_date || (user.employment_end_date && attendanceDate > user.employment_end_date))
      return {status:400,data:{error:'Correction date must be a past or current date during employment.'}};
    const approvedLeave=await db.prepare(`SELECT id,is_half_day FROM leave_requests WHERE user_id=? AND status='approved' AND start_date<=? AND end_date>=? LIMIT 1`)
      .bind(user.id,attendanceDate,attendanceDate).first<{id:string;is_half_day:number}>();
    if(approvedLeave&&Number(approvedLeave.is_half_day)!==1)return {status:409,data:{error:'An attendance correction cannot be requested for a full-day approved leave date.'}};
    if (!['in_time','out_time','both'].includes(correctionType))
      return {status:400,data:{error:'Invalid correction type.'}};
    // Never substitute a default time for a one-sided request.
    if ((correctionType === 'in_time' || correctionType === 'both') && !requestedInTime)
      return {status:400,data:{error:'Specify the requested IN time.'}};
    if ((correctionType === 'out_time' || correctionType === 'both') && !requestedOutTime)
      return {status:400,data:{error:'Specify the requested OUT time.'}};
    if ((correctionType === 'in_time' && requestedOutTime) || (correctionType === 'out_time' && requestedInTime))
      return {status:400,data:{error:'A one-sided correction may not change the other punch.'}};
    if (requestedInTime && !/^(?:[01]\d|2[0-3]):[0-5]\d$/.test(requestedInTime))
      return {status:400,data:{error:'Invalid requested IN time.'}};
    if (requestedOutTime && !/^(?:[01]\d|2[0-3]):[0-5]\d$/.test(requestedOutTime))
      return {status:400,data:{error:'Invalid requested OUT time.'}};

    const duplicateCorrection=await db.prepare(`SELECT id FROM attendance_corrections WHERE user_id=? AND attendance_date=? AND status='pending' LIMIT 1`)
      .bind(user.id,attendanceDate).first();
    if(duplicateCorrection)return {status:409,data:{error:'A pending attendance correction already exists for this date.'}};

    // Fetch existing attendance record if any
    const existing = await db
      .prepare('SELECT * FROM attendance_records WHERE user_id = ? AND attendance_date = ?')
      .bind(user.id, attendanceDate)
      .first<Record<string, unknown>>();

    const corrId = 'cor_' + Math.random().toString(36).substring(2, 11);

    await db
      .prepare(
        `INSERT INTO attendance_corrections (
          id, user_id, attendance_date, correction_type, original_in_time,
          original_out_time, requested_in_time, requested_out_time, explanation,
          status, created_at
        ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, 'pending', ?)`
      )
      .bind(
        corrId,
        user.id,
        attendanceDate,
        correctionType,
        existing ? existing.in_time : null,
        existing ? existing.out_time : null,
        requestedInTime,
        requestedOutTime,
        explanation,
        Date.now()
      )
      .run();

    await logAudit(db, user, 'SUBMIT_CORRECTION', 'attendance_correction', corrId, { attendanceDate, explanation }, context.ip);

    return { status: 200, data: { success: true, message: 'Correction request submitted for administrative review.' } };
  }

  if (urlPath.startsWith('/api/corrections/') && urlPath.endsWith('/action') && normalizedMethod === 'PUT') {
    if (user.role !== 'super_admin' && user.role !== 'hr_admin') return { status: 403, data: { error: 'Only administrators can approve attendance corrections.' } };
    const id=urlPath.replace('/api/corrections/','').replace('/action','');
    const action=String(body.status||'');const actionReason=String(body.action_reason||'').trim().slice(0,1000);
    if(!['approved','rejected'].includes(action))return {status:400,data:{error:'Invalid correction decision.'}};
    if(action==='rejected'&&!actionReason)return {status:400,data:{error:'Provide a reason when rejecting a correction.'}};
    const corr=await db.prepare('SELECT * FROM attendance_corrections WHERE id=?').bind(id).first<Record<string,unknown>>();
    if(!corr)return {status:404,data:{error:'Correction request not found.'}};
    if(String(corr.user_id)===user.id)return {status:403,data:{error:'You cannot approve or reject your own attendance correction.'}};
    if(corr.status!=='pending')return {status:409,data:{error:'This correction request has already been processed.'}};
    const token=crypto.randomUUID();const now=Date.now();
    const statements=[db.prepare(`UPDATE attendance_corrections SET status=?,approved_by=?,action_reason=?,action_timestamp=?,action_token=? WHERE id=? AND status='pending'`)
      .bind(action,user.name,actionReason,now,token,id)];
    if(action==='approved'){
      const attDate=String(corr.attendance_date);const targetUserId=String(corr.user_id);
      const existing=await db.prepare('SELECT * FROM attendance_records WHERE user_id=? AND attendance_date=?').bind(targetUserId,attDate).first<Record<string,unknown>>();
      const kind=String(corr.correction_type);const changeIn=kind==='in_time'||kind==='both';const changeOut=kind==='out_time'||kind==='both';
      const newIn=changeIn?String(corr.requested_in_time||''):String(existing?.in_time||'');
      const newOut=changeOut?String(corr.requested_out_time||''):String(existing?.out_time||'');
      if((changeIn&&!newIn)||(changeOut&&!newOut))return {status:400,data:{error:'The requested punch time is missing.'}};
      if(changeOut&&!newIn)return {status:409,data:{error:'No clock IN exists for this date. Record IN first or request a Super Admin adjustment.'}};
      const validationError=validateAttendanceAdjustment(attDate,todayDateStr,{inTime:newIn,outTime:newOut||null,reason:String(corr.explanation||'')},false);
      if(validationError)return {status:400,data:{error:validationError}};
      const employee=await db.prepare('SELECT joining_date,employment_end_date FROM users WHERE id=?').bind(targetUserId).first<{joining_date:string;employment_end_date?:string|null}>();
      if(!employee||attDate<employee.joining_date||(employee.employment_end_date&&attDate>employee.employment_end_date))return {status:400,data:{error:'Correction date is outside the employee’s employment period.'}};
      const approvedLeave=await db.prepare(`SELECT id,is_half_day,half_day_type FROM leave_requests WHERE user_id=? AND status='approved' AND start_date<=? AND end_date>=? LIMIT 1`)
        .bind(targetUserId,attDate,attDate).first<{id:string;is_half_day:number;half_day_type?:'first_half'|'second_half'|null}>();
      if(approvedLeave&&Number(approvedLeave.is_half_day)!==1)return {status:409,data:{error:'This date has full-day approved leave and cannot receive an attendance correction.'}};
      const approvedRemote=await db.prepare(`SELECT id FROM remote_requests WHERE user_id=? AND request_date=? AND status='approved' LIMIT 1`).bind(targetUserId,attDate).first();
      const correctionWorkMode=String(existing?.work_mode||(approvedRemote?'remote':'office'));
      const schedule=await getEmployeeSchedule(db,targetUserId,attDate);let saved:Record<string,unknown>={};
      try{saved=JSON.parse(String(existing?.schedule_snapshot||'{}'));}catch{saved={};}
      const leaveWindow=approvedLeave?getHalfDaySchedule(schedule,approvedLeave.half_day_type==='second_half'?'second_half':'first_half'):null;
      const workStart=String(saved.attendance_start_time||leaveWindow?.startTime||saved.work_start_time||schedule.workStartTime);
      const workEnd=String(saved.attendance_end_time||leaveWindow?.endTime||saved.work_end_time||schedule.workEndTime);
      const grace=Number(saved.grace_period_minutes??schedule.gracePeriodMinutes);
      const scheduled=Number(saved.attendance_scheduled_duration_minutes??leaveWindow?.scheduledMinutes??saved.scheduled_duration_minutes??schedule.scheduledDurationMinutes);
      const halfThreshold=Number(saved.half_day_hours??schedule.halfDayHours)*60;
      const inTs=newIn?Date.parse(`${attDate}T${newIn}:00+06:00`):null;
      const outTs=newOut?Date.parse(`${attDate}T${newOut}:00+06:00`)+(newIn&&newOut<newIn?86400000:0):null;
      const total=(inTs!==null&&outTs!==null)?Math.floor((outTs-inTs)/60000):0;
      if(total<0||total>1440)return {status:400,data:{error:'Attendance duration must be within 24 hours.'}};
      const late=newIn?calculateLateness(newIn,workStart,grace):0;const extra=newOut?(newOut<newIn?Math.max(0,total-scheduled):calculateExtraMinutes(newOut,workEnd)):0;
      const finalStatus=!newOut?'missing_out':approvedLeave||total<halfThreshold?'half_day':late>0?'late':'present';
      const snapshot=JSON.stringify({...saved,work_start_time:schedule.workStartTime,work_end_time:schedule.workEndTime,grace_period_minutes:grace,scheduled_duration_minutes:schedule.scheduledDurationMinutes,half_day_hours:schedule.halfDayHours,weekly_holidays:schedule.weeklyHolidays,attendance_start_time:workStart,attendance_end_time:workEnd,attendance_scheduled_duration_minutes:scheduled,half_day_leave_type:approvedLeave?String(approvedLeave.half_day_type||'first_half'):null});
      let attendanceRecordId=String(existing?.id||'');
      if(existing){
        statements.push(db.prepare(`UPDATE attendance_records SET in_time=?,out_time=?,schedule_snapshot=?,
          in_timestamp=CASE WHEN ?=1 THEN ? ELSE in_timestamp END,out_timestamp=CASE WHEN ?=1 THEN ? ELSE out_timestamp END,
          in_verified=CASE WHEN ?=1 THEN 0 ELSE in_verified END,out_verified=CASE WHEN ?=1 THEN 0 ELSE out_verified END,
          in_latitude=CASE WHEN ?=1 THEN NULL ELSE in_latitude END,in_longitude=CASE WHEN ?=1 THEN NULL ELSE in_longitude END,
          in_accuracy_meters=CASE WHEN ?=1 THEN NULL ELSE in_accuracy_meters END,in_distance_meters=CASE WHEN ?=1 THEN NULL ELSE in_distance_meters END,
          out_latitude=CASE WHEN ?=1 THEN NULL ELSE out_latitude END,out_longitude=CASE WHEN ?=1 THEN NULL ELSE out_longitude END,
          out_accuracy_meters=CASE WHEN ?=1 THEN NULL ELSE out_accuracy_meters END,out_distance_meters=CASE WHEN ?=1 THEN NULL ELSE out_distance_meters END,
          total_duration_minutes=?,late_minutes=?,extra_minutes=?,shortfall_minutes=?,status=?,updated_at=?
          WHERE id=? AND EXISTS(SELECT 1 FROM attendance_corrections WHERE id=? AND status='approved' AND action_token=?)`)
          .bind(newIn||null,newOut||null,snapshot,changeIn?1:0,inTs,changeOut?1:0,outTs,changeIn?1:0,changeOut?1:0,
            ...Array(4).fill(changeIn?1:0),...Array(4).fill(changeOut?1:0),total,late,extra,Math.max(0,scheduled-total),finalStatus,now,existing.id,id,token));
      }else{
        const newAttId='att_'+targetUserId+'_'+attDate.replace(/-/g,'');
        attendanceRecordId=newAttId;
        statements.push(db.prepare(`INSERT INTO attendance_records(id,user_id,attendance_date,work_mode,in_time,out_time,in_timestamp,out_timestamp,
          in_verified,out_verified,total_duration_minutes,late_minutes,extra_minutes,shortfall_minutes,status,schedule_snapshot,created_at,updated_at)
          SELECT ?,?,?,?,?,?,?,?,0,0,?,?,?,?,?,?,?,? WHERE EXISTS(SELECT 1 FROM attendance_corrections WHERE id=? AND status='approved' AND action_token=?)`)
          .bind(newAttId,targetUserId,attDate,correctionWorkMode,newIn||null,newOut||null,inTs,outTs,total,late,extra,Math.max(0,scheduled-total),finalStatus,snapshot,now,now,id,token));
      }
      const overtimeNow=Date.now();
      const overtimePolicyRow=await db.prepare("SELECT overtime_policy FROM office_settings WHERE id='default'").first<{overtime_policy:string}>();
      const autoApproveOvertime=overtimePolicyRow?.overtime_policy==='auto_approve';
      statements.push(extra>0
        ? db.prepare(`INSERT INTO overtime_requests(id,user_id,attendance_record_id,attendance_date,requested_minutes,approved_minutes,reason,status,reviewed_by,action_reason,submitted_at,reviewed_at,created_at,updated_at)
            VALUES(?,?,?,?,?,?,?,?,?,?,?,?,?,?) ON CONFLICT(attendance_record_id) DO UPDATE SET requested_minutes=excluded.requested_minutes,approved_minutes=excluded.approved_minutes,status=excluded.status,
            reviewed_by=excluded.reviewed_by,action_reason=excluded.action_reason,reviewed_at=excluded.reviewed_at,updated_at=excluded.updated_at`)
            .bind('ot_'+crypto.randomUUID(),targetUserId,attendanceRecordId,attDate,extra,autoApproveOvertime?extra:0,'',autoApproveOvertime?'approved':'pending',autoApproveOvertime?'System':null,
              autoApproveOvertime?'Automatically approved by office overtime policy.':'Attendance correction changed the overtime calculation; fresh review required.',overtimeNow,autoApproveOvertime?overtimeNow:null,overtimeNow,overtimeNow)
        : db.prepare("UPDATE overtime_requests SET status='cancelled',approved_minutes=0,action_reason='Attendance correction removed calculated overtime.',updated_at=? WHERE attendance_record_id=? AND status IN ('pending','approved')")
            .bind(overtimeNow,attendanceRecordId));
    }
    const results=await db.batch(statements);
    if(Number(results[0]?.meta?.changes||0)!==1)return {status:409,data:{error:'Correction was reviewed by another administrator. Refresh and try again.'}};
    await logAudit(db,user,`CORRECTION_${action.toUpperCase()}`,'attendance_correction',id,{actionReason},context.ip);
    return {status:200,data:{success:true,message:`Correction request ${action}.`}};
  }

  // -------------------------------------------------------------
  // EMPLOYEES MANAGEMENT
  // -------------------------------------------------------------
  if (urlPath === '/api/employees' && normalizedMethod === 'GET') {
    let sql = `SELECT id, employee_id, name, email, phone, role, team, designation, manager_id, status, joining_date, employment_end_date, created_at,
      pool.allocated_days AS annual_leave_allocated,pool.used_days AS annual_leave_used,pool.pending_days AS annual_leave_pending,pool.remaining_days AS annual_leave_remaining
      FROM users LEFT JOIN employee_annual_leave_summary pool ON pool.user_id=users.id AND pool.year=? WHERE 1=1`;
    const params: unknown[] = [Number(getDhakaDateString().slice(0,4))];

    if (user.role === 'employee') {
      sql += ' AND id = ?'; params.push(user.id);
    } else if (user.role === 'team_manager') {
      sql += ' AND (team = ? OR id = ?)'; params.push(user.team, user.id);
    }
    if (query.team) {
      sql += ' AND team = ?';
      params.push(query.team);
    }
    if (query.role) {
      sql += ' AND role = ?';
      params.push(query.role);
    }
    if (query.status) {
      sql += ' AND status = ?';
      params.push(query.status);
    }
    if (query.search) {
      sql += ' AND (name LIKE ? OR employee_id LIKE ? OR email LIKE ?)';
      params.push(`%${query.search}%`, `%${query.search}%`, `%${query.search}%`);
    }

    sql += ' ORDER BY employee_id ASC';
    const list = await db.prepare(sql).bind(...params).all<Record<string,unknown>>();

    const employees = user.role === 'super_admin' || user.role === 'hr_admin' ? (list.results || []) :
      (list.results || []).map(({ email, phone, ...safe }) => safe);
    return { status: 200, data: { employees } };
  }

  if (urlPath === '/api/employees' && normalizedMethod === 'POST') {
    if (user.role !== 'super_admin' && user.role !== 'hr_admin') {
      return { status: 403, data: { error: 'Only Administrators can create new employee records.' } };
    }

    const employeeId = String(body.employee_id || '').trim().toUpperCase();
    const name = String(body.name || '').trim();
    const email = body.email ? String(body.email).trim() : null;
    const phone = body.phone ? String(body.phone).trim() : null;
    const role = String(body.role || 'employee');
    const team = String(body.team || 'General');
    const designation = String(body.designation || 'Staff');
    const managerId = body.manager_id ? String(body.manager_id) : null;
    const joiningDate = String(body.joining_date || todayDateStr);
    const password = String(body.password || '');

    // Only Super Admin can assign super_admin or hr_admin roles
    if ((role === 'super_admin' || role === 'hr_admin') && user.role !== 'super_admin') {
      return { status: 403, data: { error: 'Only Super Admin can create administrator accounts.' } };
    }

    if (!employeeId || !name) {
      return { status: 400, data: { error: 'Employee ID and Name are required.' } };
    }
    if (password.length < 12) return { status: 400, data: { error: 'Set a unique employee password of at least 12 characters.' } };
    if (!/^[A-Z0-9_-]{2,32}$/.test(employeeId) || name.length < 2 || name.length > 120 || !isValidDateString(joiningDate))
      return {status:400,data:{error:'Enter a valid employee ID, full name and joining date.'}};
    if (!['employee','team_manager','hr_admin','super_admin'].includes(role)) return {status:400,data:{error:'Invalid employee role.'}};
    if (managerId) {
      const manager=await db.prepare("SELECT id,role,status FROM users WHERE id=?").bind(managerId).first<{id:string;role:string;status:string}>();
      if(!manager||manager.status!=='active'||!['team_manager','hr_admin','super_admin'].includes(manager.role))return {status:400,data:{error:'Choose an active manager or administrator.'}};
    }

    // Check duplicate employee_id
    const existing = await db.prepare('SELECT id FROM users WHERE employee_id = ?').bind(employeeId).first();
    if (existing) {
      return { status: 400, data: { error: `Employee ID ${employeeId} already exists.` } };
    }

    const newId = 'usr_' + Math.random().toString(36).substring(2, 11);
    const passHash = await hashPassword(password);

    await db
      .prepare(`
        INSERT INTO users (
          id, employee_id, name, email, phone, role, team,
          designation, manager_id, status, joining_date, password_hash, created_at, updated_at
        ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, 'active', ?, ?, ?, ?)
      `)
      .bind(
        newId,
        employeeId,
        name,
        email,
        phone,
        role,
        team,
        designation,
        managerId,
        joiningDate,
        passHash,
        Date.now(),
        Date.now()
      )
      .run();

    // Initialize all current-year balances (including unlimited unpaid-leave tracking).
    await ensureLeaveBalances(db,newId,Number(todayDateStr.slice(0,4)),joiningDate);

    await logAudit(db, user, 'CREATE_EMPLOYEE', 'user', newId, { employeeId, name, role, team }, context.ip);

    return { status: 200, data: { success: true, message: `Employee ${name} (${employeeId}) created successfully.` } };
  }

  // Employee-specific HR leave controls. These routes are deliberately
  // matched before the generic /api/employees/:id PUT/DELETE handlers.
  const leaveManagementMatch = urlPath.match(/^\/api\/employees\/([^/]+)\/leave-management$/);
  if (leaveManagementMatch && normalizedMethod === 'GET') {
    const targetId=leaveManagementMatch[1];
    const target=await db.prepare('SELECT id,employee_id,name,team,joining_date,employment_end_date,status FROM users WHERE id=?').bind(targetId)
      .first<Record<string,unknown>>();
    if(!target)return {status:404,data:{error:'Employee not found.'}};
    if(user.role==='employee'&&targetId!==user.id)return {status:403,data:{error:'You can only view your own leave records.'}};
    if(user.role==='team_manager'&&targetId!==user.id&&target.team!==user.team)return {status:403,data:{error:'Employee is outside your team.'}};
    const currentYear=Number(getDhakaDateString().slice(0,4));
    const year=Number(query.year||currentYear);
    if(!Number.isInteger(year)||year<2000||year>2100)return {status:400,data:{error:'Invalid leave year.'}};
    const scheduleDate=String(query.schedule_date||getDhakaDateString());
    if(!isValidDateString(scheduleDate))return {status:400,data:{error:'Choose a valid schedule date.'}};
    if(year>=currentYear)await ensureLeaveBalances(db,targetId,year,String(target.joining_date));
    const [balances,history,transactions,timeline,policy]=await Promise.all([
      db.prepare(`SELECT lc.id AS category_id,lc.name,lc.color,lc.paid,lc.requires_balance,lc.default_days_per_year,
        COALESCE((SELECT ee.annual_days FROM employee_leave_entitlements ee WHERE ee.user_id=? AND ee.category_id=lc.id AND ee.effective_from_year<=? ORDER BY ee.effective_from_year DESC LIMIT 1),lc.default_days_per_year) AS annual_entitlement_days,
        COALESCE(lb.id,'') AS id,COALESCE(lb.year,?) AS year,COALESCE(lb.allocated_days,0) AS allocated_days,
        COALESCE(lb.used_days,0) AS used_days,COALESCE(lb.pending_days,0) AS pending_days
        FROM leave_categories lc LEFT JOIN leave_balances lb ON lb.category_id=lc.id AND lb.user_id=? AND lb.year=? ORDER BY lc.name`)
        .bind(targetId,year,year,targetId,year).all(),
      db.prepare(`SELECT lr.*,lc.name AS category_name,lc.color FROM leave_requests lr JOIN leave_categories lc ON lc.id=lr.category_id
        WHERE lr.user_id=? AND lr.start_date<=? AND lr.end_date>=? ORDER BY lr.start_date DESC LIMIT 100`)
        .bind(targetId,`${year}-12-31`,`${year}-01-01`).all(),
      db.prepare(`SELECT lt.*,lc.name AS category_name FROM leave_transactions lt JOIN leave_categories lc ON lc.id=lt.category_id
        WHERE lt.user_id=? AND lt.year=? ORDER BY lt.created_at DESC LIMIT 100`).bind(targetId,year).all(),
      getEmployeeScheduleTimeline(db,targetId),getLeavePolicy(db),
    ]);
    const [annualLeave, allowanceChanges]=await Promise.all([
      getAnnualLeaveSummary(db,targetId,year),
      db.prepare('SELECT id,previous_days,allocated_days,reason,updated_at FROM employee_annual_leave_changes WHERE user_id=? AND year=? ORDER BY updated_at DESC LIMIT 100').bind(targetId,year).all(),
    ]);
    return {status:200,data:{employee:target,year,annualLeave,allowanceChanges:allowanceChanges.results||[],balances:balances.results||[],history:history.results||[],transactions:transactions.results||[],schedule:{...timeline.forDate(scheduleDate),effectiveFrom:scheduleDate},activeSchedule:{...timeline.forDate(getDhakaDateString()),effectiveFrom:timeline.effectiveFromFor(getDhakaDateString())},scheduleVersions:timeline.versions,policy}};
  }

  const leaveEntitlementMatch=urlPath.match(/^\/api\/employees\/([^/]+)\/leave-entitlements$/);
  if(leaveEntitlementMatch&&normalizedMethod==='PUT'){
    if(!['super_admin','hr_admin'].includes(user.role))return {status:403,data:{error:'Only HR Admin or Super Admin can change leave entitlements.'}};
    const targetId=leaveEntitlementMatch[1];
    if(targetId===user.id)return {status:403,data:{error:'An administrator cannot change their own leave entitlement. Another HR Admin or Super Admin must make the change.'}};
    const target=await db.prepare('SELECT id,joining_date FROM users WHERE id=?').bind(targetId).first<{id:string;joining_date:string}>();
    if(!target)return {status:404,data:{error:'Employee not found.'}};
    if(body.category_id)return {status:409,data:{error:'Leave categories share one annual allowance. Refresh the application and edit the total allowance.'}};
    const currentYear=Number(getDhakaDateString().slice(0,4));
    const year=Number(body.year??currentYear), annualDays=Number(body.annual_days);
    const reason=String(body.reason||'Annual allowance updated by administrator').trim().slice(0,500)||'Annual allowance updated by administrator';
    if(body.annual_days===null||body.annual_days===undefined||String(body.annual_days).trim()===''||!Number.isInteger(year)||year<currentYear||year>2100||!Number.isFinite(annualDays)||annualDays<0||annualDays>366||!Number.isInteger(annualDays*2))
      return {status:400,data:{error:'Enter a valid current or future year and a total allowance from 0 to 366 days, in half-day increments.'}};
    if(target.joining_date>`${year}-12-31`)return {status:400,data:{error:'The employee has not joined in the selected year.'}};
    await ensureLeaveBalances(db,targetId,year,target.joining_date);
    const [poolRows,nextOverride,settings]=await Promise.all([
      db.prepare('SELECT * FROM employee_annual_leave_summary WHERE user_id=? AND year>=? ORDER BY year').bind(targetId,year)
        .all<{year:number;allocated_days:number;used_days:number;pending_days:number}>(),
      db.prepare('SELECT MIN(effective_from_year) AS year FROM employee_annual_leave_policy WHERE user_id=? AND effective_from_year>?').bind(targetId,year).first<{year:number|null}>(),
      db.prepare("SELECT carry_forward_enabled,carry_forward_limit FROM office_settings WHERE id='default'").first<{carry_forward_enabled:number;carry_forward_limit:number}>(),
    ]);
    const affected=(poolRows.results||[]).filter(p=>!nextOverride?.year||p.year<nextOverride.year);
    if(!affected.length)return {status:409,data:{error:'Could not initialize the annual leave balance.'}};
    const computed=new Map<number,{allocation:number;remaining:number}>();
    for(const p of affected){
      let carry=0;
      if(p.year>year&&Number(settings?.carry_forward_enabled??0)===1){
        const previous=computed.get(p.year-1)?.remaining??(await getAnnualLeaveSummary(db,targetId,p.year-1)).remaining_days;
        const limit=Number(settings?.carry_forward_limit??0);
        carry=limit>0?Math.min(previous,limit):previous;
      }
      const allocation=Math.round((annualDays+carry)*100)/100;
      const committed=Number(p.used_days)+Number(p.pending_days);
      if(allocation+0.0001<committed)return {status:409,data:{error:`The allowance for ${p.year} cannot be lower than paid leave already taken and pending (${committed} days).`}};
      computed.set(p.year,{allocation,remaining:Math.max(0,allocation-committed)});
    }
    const now=Date.now();
    const statements=[db.prepare(`INSERT INTO employee_annual_leave_policy(user_id,effective_from_year,annual_days,reason,updated_by,updated_at)
      VALUES(?,?,?,?,?,?) ON CONFLICT(user_id,effective_from_year) DO UPDATE SET annual_days=excluded.annual_days,reason=excluded.reason,updated_by=excluded.updated_by,updated_at=excluded.updated_at`).bind(targetId,year,annualDays,reason,user.id,now)];
    for(const p of affected){
      const allocation=computed.get(p.year)!.allocation;
      statements.push(db.prepare('UPDATE employee_annual_leave_pools SET allocated_days=? WHERE user_id=? AND year=?').bind(allocation,targetId,p.year));
      statements.push(db.prepare(`INSERT INTO employee_annual_leave_changes(id,user_id,year,previous_days,allocated_days,reason,updated_by,updated_at)
        VALUES(?,?,?,?,?,?,?,?)`).bind(crypto.randomUUID(),targetId,p.year,p.allocated_days,allocation,reason,user.id,now));
    }
    try{await db.batch(statements);}catch(error){return {status:409,data:{error:error instanceof Error?error.message:'Allowance changed concurrently. Refresh and retry.'}};}
    await logAudit(db,user,'SET_LEAVE_ENTITLEMENT','employee_annual_leave',targetId,{year,annualDays,reason,affectedYears:affected.map(p=>p.year)},context.ip);
    return {status:200,data:{success:true,annual_days:annualDays,annualLeave:await getAnnualLeaveSummary(db,targetId,year)}};
  }

  const leaveAdjustmentMatch=urlPath.match(/^\/api\/employees\/([^/]+)\/leave-adjustments$/);
  if(leaveAdjustmentMatch&&normalizedMethod==='POST'){
    if(!['super_admin','hr_admin'].includes(user.role))return {status:403,data:{error:'Only HR Admin or Super Admin can adjust leave balances.'}};
    const targetId=leaveAdjustmentMatch[1];if(targetId===user.id)return {status:403,data:{error:'An administrator cannot adjust their own leave balance. Another administrator must review the adjustment.'}};const target=await db.prepare('SELECT id,joining_date FROM users WHERE id=?').bind(targetId).first<{id:string;joining_date:string}>();
    if(!target)return {status:404,data:{error:'Employee not found.'}};
    const categoryId=String(body.category_id||'');const year=Number(body.year||getDhakaDateString().slice(0,4));
    const days=Number(body.days);const type=String(body.adjustment_type||'');const reason=String(body.reason||'').trim().slice(0,500);
    if(!categoryId||!Number.isInteger(year)||year<2000||year>2100||!Number.isFinite(days)||days===0||Math.abs(days)>366||type!=='usage'||reason.length<3)
      return {status:400,data:{error:'Provide a valid category, year, non-zero usage adjustment and reason. Change the total allowance from Balances.'}};
    await ensureLeaveBalances(db,targetId,year,target.joining_date);
    const balance=await db.prepare('SELECT * FROM leave_balances WHERE user_id=? AND category_id=? AND year=?').bind(targetId,categoryId,year)
      .first<Record<string,unknown>>();
    if(!balance)return {status:404,data:{error:'Leave balance not found.'}};
    const category=await db.prepare('SELECT requires_balance FROM leave_categories WHERE id=?').bind(categoryId).first<{requires_balance:number}>();
    if(!category)return {status:404,data:{error:'Leave category not found.'}};
    const nextAllocated=Number(balance.allocated_days);
    const nextUsed=Number(balance.used_days)+days;
    if(nextUsed<0)return {status:400,data:{error:'Adjustment cannot make used leave negative.'}};
    const pool=await getAnnualLeaveSummary(db,targetId,year);
    if(Number(category.requires_balance)===1&&days>0&&days>pool.remaining_days+0.0001)
      return {status:409,data:{error:'Adjustment would exceed the employee’s total available annual leave.'}};
    const now=Date.now();const ref=`adjustment:${type}:${crypto.randomUUID()}`;
    try{await db.batch([
      db.prepare('UPDATE leave_balances SET allocated_days=?,used_days=? WHERE id=?').bind(nextAllocated,nextUsed,balance.id),
      db.prepare(`INSERT INTO leave_transactions(id,user_id,category_id,year,transaction_type,days_delta,reference_id,reason,created_by,created_at)
        VALUES(?,?,?,?, 'adjustment', ?, ?, ?, ?, ?)`)
        .bind('ltx_'+crypto.randomUUID(),targetId,categoryId,year,days,ref,reason,user.id,now),
    ]);}catch(error){return {status:409,data:{error:error instanceof Error?error.message:'Balance changed concurrently. Refresh and retry.'}};}
    await logAudit(db,user,'ADJUST_LEAVE_BALANCE','leave_balance',String(balance.id),{targetId,categoryId,year,type,days,reason},context.ip);
    return {status:200,data:{success:true,allocated_days:nextAllocated,used_days:nextUsed}};
  }

  const leaveRecordMatch=urlPath.match(/^\/api\/employees\/([^/]+)\/leave-records$/);
  if(leaveRecordMatch&&normalizedMethod==='POST'){
    if(!['super_admin','hr_admin'].includes(user.role))return {status:403,data:{error:'Only HR Admin or Super Admin can record leave for an employee.'}};
    const targetId=leaveRecordMatch[1];if(targetId===user.id)return {status:403,data:{error:'An administrator cannot record their own leave. Another administrator must record it.'}};const employee=await db.prepare('SELECT id,joining_date,employment_end_date,status FROM users WHERE id=?').bind(targetId)
      .first<Record<string,unknown>>();
    if(!employee)return {status:404,data:{error:'Employee not found.'}};
    const categoryId=String(body.category_id||'');const startDate=String(body.start_date||'');const endDate=String(body.end_date||'');
    const isHalfDay=body.is_half_day===true||Number(body.is_half_day)===1;const reason=String(body.reason||'').trim().slice(0,1000);
    if(!categoryId||!isValidDateString(startDate)||!isValidDateString(endDate)||endDate<startDate||reason.length<3||
      (isHalfDay&&(!['first_half','second_half'].includes(String(body.half_day_type||'first_half')))))
      return {status:400,data:{error:'Provide a valid category, date range, half-day period and reason for the recorded leave.'}};
    if(endDate>todayDateStr)return {status:400,data:{error:'Manual leave records are for leave already taken. Use a normal leave request for future dates.'}};
    if(startDate<String(employee.joining_date)||(employee.employment_end_date&&endDate>String(employee.employment_end_date)))
      return {status:400,data:{error:'Leave dates must fall within the employee’s employment dates.'}};
    const category=await db.prepare('SELECT * FROM leave_categories WHERE id=?').bind(categoryId).first<Record<string,unknown>>();
    if(!category)return {status:404,data:{error:'Leave category not found.'}};
    const scheduleTimeline=await getEmployeeScheduleTimeline(db,targetId);const schedule=scheduleTimeline.forDate(startDate);const policy=await getLeavePolicy(db);const holidays=await getHolidaysInRange(db,startDate,endDate);
    let breakdown:DateBreakdown;let calculationSnapshot='';
    try{const calculation=calculateLeaveDetails({startDate,endDate,isHalfDay,weeklyHolidays:schedule.weeklyHolidays,weeklyHolidaysForDate:date=>scheduleTimeline.forDate(date).weeklyHolidays,holidays,
      excludeWeeklyHolidays:policy.excludeWeeklyHolidays,excludePublicHolidays:policy.excludePublicHolidays});breakdown=calculation.breakdown;
      calculationSnapshot=JSON.stringify({version:1,policy:{excludeWeeklyHolidays:policy.excludeWeeklyHolidays,excludePublicHolidays:policy.excludePublicHolidays},
        chargeableDates:calculation.chargeableDates,excludedDates:calculation.excludedDates});}
    catch(error){return {status:400,data:{error:error instanceof Error?error.message:'Invalid leave range.'}};}
    const daysCount=Object.values(breakdown).reduce((sum,n)=>sum+n,0);
    if(daysCount<=0)return {status:400,data:{error:'The selected dates contain no chargeable working days under the current holiday and weekly-off policy.'}};
    const attendanceConflict=await db.prepare('SELECT attendance_date,total_duration_minutes,out_time FROM attendance_records WHERE user_id=? AND attendance_date BETWEEN ? AND ? LIMIT 1')
      .bind(targetId,startDate,endDate).first<{attendance_date:string;total_duration_minutes:number;out_time?:string|null}>();
    if(attendanceConflict){
      if(!isHalfDay||attendanceConflict.attendance_date!==startDate||!attendanceConflict.out_time)
        return {status:409,data:{error:`Attendance is already recorded on ${attendanceConflict.attendance_date}. Only a completed half-day shift can be paired with half-day leave.`}};
      const daySchedule=await getEmployeeSchedule(db,targetId,startDate);
      if(Number(attendanceConflict.total_duration_minutes||0)>daySchedule.halfDayHours*60)
        return {status:409,data:{error:'The recorded work duration exceeds the configured half-day threshold; this date cannot be recorded as half-day leave.'}};
    }
    const overlap=await db.prepare(`SELECT id FROM leave_requests WHERE user_id=? AND status IN ('pending','approved') AND start_date<=? AND end_date>=? LIMIT 1`)
      .bind(targetId,endDate,startDate).first();
    if(overlap)return {status:409,data:{error:'An active leave request already overlaps these dates.'}};
    const remote=await db.prepare(`SELECT id FROM remote_requests WHERE user_id=? AND status IN ('pending','approved') AND request_date BETWEEN ? AND ? LIMIT 1`)
      .bind(targetId,startDate,endDate).first();
    if(remote)return {status:409,data:{error:'An active remote-work request conflicts with these dates.'}};
    for(const [yearText,days] of Object.entries(breakdown)){
      const year=Number(yearText);await ensureLeaveBalances(db,targetId,year,String(employee.joining_date));
      if(Number(category.requires_balance??1)===1){
        const balance=await getAnnualLeaveSummary(db,targetId,year);
        const remaining=Number(balance?.allocated_days||0)-Number(balance?.used_days||0)-Number(balance?.pending_days||0);
        if(!balance||days>remaining+0.0001)return {status:409,data:{error:`Insufficient total annual leave balance for ${year}. Adjust entitlement or record this as unpaid leave.`}};
      }
    }
    const id='lvr_'+crypto.randomUUID();const token=crypto.randomUUID();const now=Date.now();
    const statements=[db.prepare(`INSERT INTO leave_requests(id,user_id,category_id,start_date,end_date,is_half_day,half_day_type,days_count,days_by_year,reason,status,approved_by,action_reason,action_timestamp,action_token,source,created_by,created_at,calculation_snapshot)
      VALUES(?,?,?,?,?,?,?,?,?,?,'approved',?,?,?,?,'admin_recorded',?,?,?)`)
      .bind(id,targetId,categoryId,startDate,endDate,isHalfDay?1:0,isHalfDay?String(body.half_day_type||'first_half'):null,daysCount,JSON.stringify(breakdown),reason,user.name,reason,now,token,user.id,now,calculationSnapshot)];
    for(const [yearText,days] of Object.entries(breakdown)){
      const year=Number(yearText);
      statements.push(db.prepare('UPDATE leave_balances SET used_days=used_days+? WHERE user_id=? AND category_id=? AND year=?').bind(days,targetId,categoryId,year));
      statements.push(db.prepare(`INSERT INTO leave_transactions(id,user_id,category_id,year,transaction_type,days_delta,reference_id,reason,created_by,created_at)
        VALUES(?,?,?,?, 'leave_taken', ?, ?, ?, ?, ?)`)
        .bind('ltx_'+crypto.randomUUID(),targetId,categoryId,year,-days,id,reason,user.id,now));
    }
    try{await db.batch(statements);}catch(error){return {status:409,data:{error:error instanceof Error?error.message:'Could not record leave.'}};}
    await logAudit(db,user,'RECORD_EMPLOYEE_LEAVE','leave',id,{targetId,categoryId,startDate,endDate,daysCount,breakdown,reason},context.ip);
    return {status:201,data:{success:true,days_count:daysCount,days_by_year:breakdown}};
  }

  const leaveScheduleMatch=urlPath.match(/^\/api\/employees\/([^/]+)\/leave-schedule$/);
  if(leaveScheduleMatch&&normalizedMethod==='PUT'){
    if(!['super_admin','hr_admin'].includes(user.role))return {status:403,data:{error:'Only HR Admin or Super Admin can change employee schedules.'}};
    const targetId=leaveScheduleMatch[1];const target=await db.prepare('SELECT id FROM users WHERE id=?').bind(targetId).first();
    if(!target)return {status:404,data:{error:'Employee not found.'}};
    const effectiveFrom=String(body.effective_from||getDhakaDateString());
    if(!isValidDateString(effectiveFrom)||effectiveFrom<'1970-01-02')return {status:400,data:{error:'Choose a valid effective date after 1 January 1970.'}};
    const recalculateAttendance=body.recalculate_attendance===true;
    if(recalculateAttendance&&user.role!=='super_admin')return {status:403,data:{error:'Only Super Admin can recalculate completed attendance.'}};
    const existingHistory=await db.prepare('SELECT id FROM employee_work_schedule_history WHERE user_id=? LIMIT 1').bind(targetId).first();
    const existingTimeline=await getEmployeeScheduleTimeline(db,targetId);
    const current=existingTimeline.forDate(effectiveFrom);
    const weekly=Array.isArray(body.weekly_holidays)?body.weekly_holidays:current.weeklyHolidays;
    const validDays=['Sunday','Monday','Tuesday','Wednesday','Thursday','Friday','Saturday'];
    if(!Array.isArray(weekly)||weekly.some(day=>!validDays.includes(String(day))))return {status:400,data:{error:'Choose valid weekly holiday days.'}};
    const start=String(body.work_start_time||current.workStartTime);const end=String(body.work_end_time||current.workEndTime);
    const grace=body.grace_period_minutes===undefined?current.gracePeriodMinutes:Number(body.grace_period_minutes);
    const half=body.half_day_hours===undefined?current.halfDayHours:Number(body.half_day_hours);
    const explicitDuration=body.scheduled_duration_minutes===undefined?undefined:Number(body.scheduled_duration_minutes);
    const startMinutes=Number(start.slice(0,2))*60+Number(start.slice(3));const endMinutes=Number(end.slice(0,2))*60+Number(end.slice(3));
    const shiftMinutes=endMinutes-startMinutes;
    if(!/^([01]\d|2[0-3]):[0-5]\d$/.test(start)||!/^([01]\d|2[0-3]):[0-5]\d$/.test(end)||shiftMinutes<60)
      return {status:400,data:{error:'End time must be at least 60 minutes after start time; overnight shifts are not supported.'}};
    const duration=explicitDuration??((start!==current.workStartTime||end!==current.workEndTime)?shiftMinutes:current.scheduledDurationMinutes);
    if(!Number.isInteger(duration)||duration<60||duration>shiftMinutes)return {status:400,data:{error:`Scheduled minutes must be between 60 and ${shiftMinutes} for these shift times.`}};
    if(!Number.isInteger(grace)||grace<0||grace>240)return {status:400,data:{error:'Grace period must be 0–240 whole minutes.'}};
    if(!Number.isFinite(half)||half<=0||half*60>=duration)return {status:400,data:{error:'Half-day hours must be greater than zero and shorter than the scheduled shift.'}};
    if(new Set(weekly).size===7)return {status:400,data:{error:'At least one day must be a working day.'}};
    const weeklyJson=JSON.stringify([...new Set(weekly)]);const now=Date.now();
    const statements=[db.prepare(`INSERT INTO employee_work_schedules(user_id,weekly_holidays_json,work_start_time,work_end_time,grace_period_minutes,scheduled_duration_minutes,half_day_hours,updated_by,updated_at)
      VALUES(?,?,?,?,?,?,?,?,?) ON CONFLICT(user_id) DO UPDATE SET weekly_holidays_json=excluded.weekly_holidays_json,
      work_start_time=excluded.work_start_time,work_end_time=excluded.work_end_time,grace_period_minutes=excluded.grace_period_minutes,
      scheduled_duration_minutes=excluded.scheduled_duration_minutes,half_day_hours=excluded.half_day_hours,updated_by=excluded.updated_by,updated_at=excluded.updated_at`)
      .bind(targetId,weeklyJson,start,end,grace,duration,half,user.id,now)];
    if(!existingHistory&&effectiveFrom>'1970-01-01'){
      statements.push(db.prepare(`INSERT OR IGNORE INTO employee_work_schedule_history(id,user_id,effective_from,weekly_holidays_json,work_start_time,work_end_time,grace_period_minutes,scheduled_duration_minutes,half_day_hours,updated_by,updated_at)
        VALUES(?,?,?,?,?,?,?,?,?,?,?)`).bind('sch_base_'+targetId,targetId,'1970-01-01',JSON.stringify(current.weeklyHolidays),current.workStartTime,current.workEndTime,current.gracePeriodMinutes,current.scheduledDurationMinutes,current.halfDayHours,user.id,now));
    }
    statements.push(db.prepare(`INSERT INTO employee_work_schedule_history(id,user_id,effective_from,weekly_holidays_json,work_start_time,work_end_time,grace_period_minutes,scheduled_duration_minutes,half_day_hours,updated_by,updated_at)
      VALUES(?,?,?,?,?,?,?,?,?,?,?) ON CONFLICT(user_id,effective_from) DO UPDATE SET id=excluded.id,weekly_holidays_json=excluded.weekly_holidays_json,
      work_start_time=excluded.work_start_time,work_end_time=excluded.work_end_time,grace_period_minutes=excluded.grace_period_minutes,
      scheduled_duration_minutes=excluded.scheduled_duration_minutes,half_day_hours=excluded.half_day_hours,updated_by=excluded.updated_by,updated_at=excluded.updated_at`)
       .bind('sch_custom_'+crypto.randomUUID(),targetId,effectiveFrom,weeklyJson,start,end,grace,duration,half,user.id,now));
    const proposed={weeklyHolidays:[...new Set(weekly.map(String))],workStartTime:start,workEndTime:end,gracePeriodMinutes:grace,scheduledDurationMinutes:duration,halfDayHours:half};
    // An existing future personal override wins at its effective date. An
    // inherited office version must not terminate the new personal override.
    const next=existingTimeline.versions.find(v=>v.effectiveFrom>effectiveFrom&&isCustomScheduleVersion(v.id)&&!sameEmployeeSchedule(v,proposed));
    const changes=new Map([[targetId,{effectiveFrom,schedule:proposed,until:next?.effectiveFrom}]]);
    let recalculated=0;
    let attendance={recalculated:0,skipped:0,reviewedOvertime:0};
    try{
      const plan=await planPendingLeaveRecalculations(db,{actorId:user.id,userId:targetId,fromDate:effectiveFrom,
        schedules:changes,reason:'Employee work schedule changed'});
      statements.push(...plan.statements);recalculated=plan.count;
      if(recalculateAttendance){
        const result=await planScheduleAttendanceRecalculation(db,{schedules:changes,fromDate:effectiveFrom,today:todayDateStr,actor:user,ip:context.ip||'127.0.0.1'});
        statements.push(...result.statements);attendance=result.counts;
      }
      statements.push(prepareAudit(db,user,'UPDATE_EMPLOYEE_SCHEDULE','employee_schedule',targetId,{effectiveFrom,weeklyHolidays:weekly,start,end,grace,duration,half,recalculated,attendance,previous:current,until:next?.effectiveFrom??null},context.ip));
      await db.batch(statements);
    }catch(error){return {status:409,data:{error:error instanceof Error?error.message:'Unable to save employee schedule and reconcile affected records.'}};}
    return {status:200,data:{success:true,schedule:{...proposed,effectiveFrom},recalculated_pending:recalculated,recalculated_attendance:attendance.recalculated,skipped_attendance:attendance.skipped,reviewed_overtime:attendance.reviewedOvertime}};
  }

  // Permanent deletion is only available for ordinary employees with no
  // business records. The D1 database preserves historical records otherwise.
  if (/^\/api\/employees\/[^/]+$/.test(urlPath) && normalizedMethod === 'DELETE') {
    if (user.role !== 'super_admin') return { status: 403, data: { error: 'Only the Super Admin can delete employees.' } };
    const targetId = urlPath.slice('/api/employees/'.length);
    const target = await db.prepare('SELECT id, employee_id, name, role FROM users WHERE id = ?')
      .bind(targetId).first<{ id:string; employee_id:string; name:string; role:string }>();
    if (!target) return { status: 404, data: { error: 'Employee not found.' } };
    if (target.role !== 'employee' || target.id === user.id) {
      return { status: 403, data: { error: 'Administrator/manager accounts cannot be permanently deleted here. Deactivate them or manage roles instead.' } };
    }
    const adminPassword = String(body.current_password || '');
    const adminHash = await db.prepare('SELECT password_hash FROM users WHERE id = ?').bind(user.id).first<{password_hash:string}>();
    if (!adminHash || !await verifyPassword(adminPassword, adminHash.password_hash)) {
      return { status: 403, data: { error: 'Confirm your Super Admin password before deleting an employee.' } };
    }
    if (String(body.confirm_employee_id || '').trim().toUpperCase() !== target.employee_id.toUpperCase()) {
      return { status: 400, data: { error: 'Type the exact Employee ID to confirm deletion.' } };
    }
    const blockerQuery = `SELECT
      (SELECT COUNT(*) FROM attendance_records WHERE user_id=?) AS attendance,
      (SELECT COUNT(*) FROM leave_requests WHERE user_id=?) AS leaves,
      (SELECT COUNT(*) FROM remote_requests WHERE user_id=?) AS remote,
      (SELECT COUNT(*) FROM attendance_corrections WHERE user_id=?) AS corrections,
      (SELECT COUNT(*) FROM users WHERE manager_id=?) AS reports,
      (SELECT COUNT(*) FROM leave_balances WHERE user_id=? AND (used_days>0 OR pending_days>0)) AS leave_usage,
      (SELECT COUNT(*) FROM leave_transactions WHERE created_by=?) AS leave_transaction_audit,
      (SELECT COUNT(*) FROM leave_transactions WHERE user_id=? AND transaction_type<>'allocation') AS employee_leave_ledger,
      (SELECT COUNT(*) FROM employee_leave_entitlements WHERE user_id=?) AS employee_leave_entitlements,
      (SELECT COUNT(*) FROM employee_annual_leave_changes WHERE user_id=? OR updated_by=?) AS annual_leave_audit,
      (SELECT COUNT(*) FROM employee_work_schedules WHERE user_id=?) AS employee_schedule_records,
      (SELECT COUNT(*) FROM employee_work_schedule_history WHERE user_id=?) AS employee_schedule_history_records,
      (SELECT COUNT(*) FROM employee_work_schedules WHERE updated_by=?) AS employee_schedule_audit,
      (SELECT COUNT(*) FROM employee_work_schedule_history WHERE updated_by=?) AS schedule_history_audit,
      (SELECT COUNT(*) FROM crm_leads WHERE assigned_to_user_id=? OR (created_by_type='office' AND created_by_id=?) OR (referrer_type='office' AND referrer_id=?) OR referral_reviewed_by=?) AS crm_leads,
      (SELECT COUNT(*) FROM crm_lead_profiles WHERE last_reviewed_by=?) AS crm_profile_reviews,
      (SELECT COUNT(*) FROM crm_lead_history WHERE actor_id=?) AS crm_lead_history,
      (SELECT COUNT(*) FROM crm_lead_followups WHERE created_by_id=?) AS crm_followups,
      (SELECT COUNT(*) FROM crm_lead_contacts WHERE confirmed_by=?) AS crm_contact_verifications,
      (SELECT COUNT(*) FROM crm_leads WHERE consent_verified_by=?) AS crm_consent_verifications,
      (SELECT COUNT(*) FROM crm_agent_task_history WHERE actor_id=?) AS crm_task_history,
      (SELECT COUNT(*) FROM crm_lead_followups WHERE created_by_type='office' AND created_by_id=?) AS crm_followups,
      (SELECT COUNT(*) FROM crm_lead_history WHERE actor_type='office' AND actor_id=?) AS crm_history,
      (SELECT COUNT(*) FROM crm_delegations WHERE user_id=?) AS crm_delegations,
      (SELECT COUNT(*) FROM crm_agent_tasks WHERE assigned_by=?) AS crm_tasks,
      (SELECT COUNT(*) FROM crm_agent_task_history WHERE actor_type='office' AND actor_id=?) AS crm_task_history,
      (SELECT COUNT(*) FROM crm_applications WHERE created_by=? OR updated_by=?) AS crm_applications,
      (SELECT COUNT(*) FROM crm_import_batches WHERE imported_by=?) AS crm_imports,
      (SELECT COUNT(*) FROM crm_application_history WHERE actor_id=?) AS crm_application_history,
      (SELECT COUNT(*) FROM amb_program_managers WHERE user_id=?) AS ambassador_manager,
      (SELECT COUNT(*) FROM amb_campaigns WHERE created_by=?) AS ambassador_campaigns,
      (SELECT COUNT(*) FROM amb_submissions WHERE reviewed_by=?) AS ambassador_reviews,
      (SELECT COUNT(*) FROM amb_review_events WHERE reviewer_id=?) AS ambassador_review_events,
      (SELECT COUNT(*) FROM amb_recognition_awards WHERE awarded_by=?) AS ambassador_awards,
      (SELECT COUNT(*) FROM amb_notification_preferences WHERE owner_type='manager' AND owner_id=?) AS manager_notification_preferences,
      (SELECT COUNT(*) FROM amb_notifications WHERE owner_type='manager' AND owner_id=?) AS manager_notifications,
      (SELECT COUNT(*) FROM amb_push_subscriptions WHERE owner_type='manager' AND owner_id=?) AS manager_push_subscriptions,
      (SELECT COUNT(*) FROM audit_logs WHERE user_id=?) AS audit_history`;
    const blockers = await db.prepare(blockerQuery).bind(...Array(43).fill(target.id)).first<Record<string, number>>();
    if (blockers && Object.values(blockers).some(x => Number(x) > 0)) {
      return { status: 409, data: { error: 'Employee has records or references in attendance, leave, CRM, Campus Hub, notifications or audit history. Deactivate instead to preserve history.', blockers } };
    }
    // Recheck every blocker in the DELETE itself to avoid a race with a new punch/request.
    const deleteSql = `DELETE FROM users WHERE id=? AND role='employee'
      AND NOT EXISTS(SELECT 1 FROM attendance_records WHERE user_id=?)
      AND NOT EXISTS(SELECT 1 FROM leave_requests WHERE user_id=?)
      AND NOT EXISTS(SELECT 1 FROM remote_requests WHERE user_id=?)
      AND NOT EXISTS(SELECT 1 FROM attendance_corrections WHERE user_id=?)
      AND NOT EXISTS(SELECT 1 FROM users WHERE manager_id=?)
      AND NOT EXISTS(SELECT 1 FROM leave_balances WHERE user_id=? AND (used_days>0 OR pending_days>0))
      AND NOT EXISTS(SELECT 1 FROM leave_transactions WHERE created_by=?)
      AND NOT EXISTS(SELECT 1 FROM leave_transactions WHERE user_id=? AND transaction_type<>'allocation')
      AND NOT EXISTS(SELECT 1 FROM employee_leave_entitlements WHERE user_id=?)
      AND NOT EXISTS(SELECT 1 FROM employee_annual_leave_changes WHERE user_id=? OR updated_by=?)
      AND NOT EXISTS(SELECT 1 FROM employee_work_schedules WHERE user_id=?)
      AND NOT EXISTS(SELECT 1 FROM employee_work_schedule_history WHERE user_id=?)
      AND NOT EXISTS(SELECT 1 FROM employee_work_schedules WHERE updated_by=?)
      AND NOT EXISTS(SELECT 1 FROM employee_work_schedule_history WHERE updated_by=?)
      AND NOT EXISTS(SELECT 1 FROM crm_leads WHERE assigned_to_user_id=? OR (created_by_type='office' AND created_by_id=?) OR (referrer_type='office' AND referrer_id=?) OR referral_reviewed_by=?)
      AND NOT EXISTS(SELECT 1 FROM crm_lead_profiles WHERE last_reviewed_by=?)
      AND NOT EXISTS(SELECT 1 FROM crm_lead_history WHERE actor_id=?)
      AND NOT EXISTS(SELECT 1 FROM crm_lead_followups WHERE created_by_id=?)
      AND NOT EXISTS(SELECT 1 FROM crm_lead_contacts WHERE confirmed_by=?)
      AND NOT EXISTS(SELECT 1 FROM crm_leads WHERE consent_verified_by=?)
      AND NOT EXISTS(SELECT 1 FROM crm_agent_task_history WHERE actor_id=?)
      AND NOT EXISTS(SELECT 1 FROM crm_lead_followups WHERE created_by_type='office' AND created_by_id=?)
      AND NOT EXISTS(SELECT 1 FROM crm_lead_history WHERE actor_type='office' AND actor_id=?)
      AND NOT EXISTS(SELECT 1 FROM crm_delegations WHERE user_id=?)
      AND NOT EXISTS(SELECT 1 FROM crm_agent_tasks WHERE assigned_by=?)
      AND NOT EXISTS(SELECT 1 FROM crm_agent_task_history WHERE actor_type='office' AND actor_id=?)
      AND NOT EXISTS(SELECT 1 FROM crm_applications WHERE created_by=? OR updated_by=?)
      AND NOT EXISTS(SELECT 1 FROM crm_import_batches WHERE imported_by=?)
      AND NOT EXISTS(SELECT 1 FROM crm_application_history WHERE actor_id=?)
      AND NOT EXISTS(SELECT 1 FROM amb_program_managers WHERE user_id=?)
      AND NOT EXISTS(SELECT 1 FROM amb_campaigns WHERE created_by=?)
      AND NOT EXISTS(SELECT 1 FROM amb_submissions WHERE reviewed_by=?)
      AND NOT EXISTS(SELECT 1 FROM amb_review_events WHERE reviewer_id=?)
      AND NOT EXISTS(SELECT 1 FROM amb_recognition_awards WHERE awarded_by=?)
      AND NOT EXISTS(SELECT 1 FROM amb_notification_preferences WHERE owner_type='manager' AND owner_id=?)
      AND NOT EXISTS(SELECT 1 FROM amb_notifications WHERE owner_type='manager' AND owner_id=?)
      AND NOT EXISTS(SELECT 1 FROM amb_push_subscriptions WHERE owner_type='manager' AND owner_id=?)
      AND NOT EXISTS(SELECT 1 FROM audit_logs WHERE user_id=?)`;
    const result = await db.prepare(deleteSql).bind(...Array(44).fill(target.id)).run();

    if (result.meta?.changes !== undefined && Number(result.meta.changes) !== 1) {
      return { status: 409, data: { error: 'Employee data changed. Please refresh and try again.' } };
    }
    await logAudit(db, user, 'DELETE_EMPLOYEE', 'user', target.id, { deleted_employee_id: target.employee_id, deleted_name: target.name }, context.ip);
    return { status: 200, data: { success: true, message: `Employee ${target.employee_id} permanently deleted.` } };
  }

  if (/^\/api\/employees\/[^/]+$/.test(urlPath) && normalizedMethod === 'PUT') {
    if (user.role !== 'super_admin' && user.role !== 'hr_admin') {
      return { status: 403, data: { error: 'Unauthorized.' } };
    }

    const targetId = urlPath.replace('/api/employees/', '');
    const targetUser = await db.prepare('SELECT * FROM users WHERE id = ?').bind(targetId).first<Record<string, unknown>>();
    if (!targetUser) return { status: 404, data: { error: 'Employee not found.' } };
    if (user.role !== 'super_admin' && (targetUser.role === 'super_admin' || targetUser.role === 'hr_admin')) {
      return { status: 403, data: { error: 'Only Super Admin can modify administrator accounts.' } };
    }

    // Prevent demoting or deactivating the last active super_admin
    if (targetUser.role === 'super_admin' && (body.role !== 'super_admin' || body.status === 'inactive')) {
      const activeSuperAdmins = await db
        .prepare(`SELECT COUNT(*) as count FROM users WHERE role = 'super_admin' AND status = 'active'`)
        .first<{ count: number }>();

      if ((activeSuperAdmins?.count || 0) <= 1) {
        return { status: 400, data: { error: 'Cannot deactivate or demote the last remaining active Super Admin.' } };
      }
    }

    // Only Super Admin can change someone to super_admin or hr_admin
    if (body.role && (body.role === 'super_admin' || body.role === 'hr_admin') && user.role !== 'super_admin') {
      return { status: 403, data: { error: 'Only Super Admin can grant administrative privileges.' } };
    }

    const name = body.name !== undefined ? String(body.name).trim() : String(targetUser.name);
    const email = body.email !== undefined ? (body.email ? String(body.email).trim() : null) : targetUser.email;
    const phone = body.phone !== undefined ? (body.phone ? String(body.phone).trim() : null) : targetUser.phone;
    const team = body.team !== undefined ? String(body.team).trim() : String(targetUser.team);
    const designation = body.designation !== undefined ? String(body.designation).trim() : String(targetUser.designation);
    const role = (user.role === 'super_admin' && body.role) ? String(body.role) : String(targetUser.role);
    const status = body.status ? String(body.status) : String(targetUser.status);
    const joiningDate = body.joining_date ? String(body.joining_date) : String(targetUser.joining_date);
    let employmentEndDate = body.employment_end_date !== undefined ? (body.employment_end_date ? String(body.employment_end_date) : null) : (targetUser.employment_end_date ? String(targetUser.employment_end_date) : null);
    if(status==='inactive'&&!employmentEndDate)employmentEndDate=todayDateStr;
    if(status==='active'&&String(targetUser.status)==='inactive'&&body.employment_end_date===undefined)employmentEndDate=null;
    const managerId = body.manager_id !== undefined ? (body.manager_id ? String(body.manager_id) : null) : targetUser.manager_id;
    if(name.length<2||name.length>120||!isValidDateString(joiningDate)||!['active','inactive'].includes(status)||!['super_admin','hr_admin','team_manager','employee'].includes(role))
      return {status:400,data:{error:'Enter valid employee details, role and employment status.'}};
    if(employmentEndDate&&(!isValidDateString(String(employmentEndDate))||String(employmentEndDate)<joiningDate))
      return {status:400,data:{error:'Employment end date must be a valid date on or after joining date.'}};
    if(managerId===targetId)return {status:400,data:{error:'An employee cannot report to themselves.'}};
    if(managerId){
      if(managerId===targetId)return {status:400,data:{error:'An employee cannot be their own reporting manager.'}};
      const manager=await db.prepare('SELECT id,role,status FROM users WHERE id=?').bind(managerId).first<{id:string;role:string;status:string}>();
      if(!manager||manager.status!=='active'||!['team_manager','hr_admin','super_admin'].includes(manager.role))return {status:400,data:{error:'Choose an active manager or administrator.'}};
      const cycle=await db.prepare(`WITH RECURSIVE descendants(id) AS (
        SELECT id FROM users WHERE manager_id=? UNION SELECT u.id FROM users u JOIN descendants d ON u.manager_id=d.id
      ) SELECT id FROM descendants WHERE id=? LIMIT 1`).bind(targetId,managerId).first();
      if(cycle)return {status:400,data:{error:'This reporting assignment would create a manager hierarchy cycle.'}};
    }

    await db.prepare(`UPDATE users SET name=?,email=?,phone=?,team=?,designation=?,role=?,status=?,joining_date=?,employment_end_date=?,manager_id=?,updated_at=? WHERE id=?`)
      .bind(name,email,phone,team,designation,role,status,joiningDate,employmentEndDate,managerId,Date.now(),targetId).run();
    // Account status, role or employment-boundary changes revoke all existing sessions.
    if(status!=='active'||role!==String(targetUser.role)||joiningDate!==String(targetUser.joining_date)||String(employmentEndDate||'')!==String(targetUser.employment_end_date||''))
      await db.prepare('DELETE FROM sessions WHERE user_id=?').bind(targetId).run();

    if (status !== 'active' || role === 'employee') {
      await db.prepare('DELETE FROM amb_program_managers WHERE user_id=?').bind(targetId).run();
    }
    if(status!=='active'||role!==String(targetUser.role)||joiningDate!==String(targetUser.joining_date)||String(employmentEndDate||'')!==String(targetUser.employment_end_date||''))
      await db.prepare("DELETE FROM amb_push_subscriptions WHERE owner_type='manager' AND owner_id=?").bind(targetId).run();
    if(status==='active'&&String(targetUser.status)!=='active'&&(!employmentEndDate||employmentEndDate>=todayDateStr))
      await ensureLeaveBalances(db,targetId,Number(todayDateStr.slice(0,4)),joiningDate);
    await logAudit(db, user, 'UPDATE_EMPLOYEE', 'user', targetId, { name, role, status, team, joiningDate, employmentEndDate, managerId }, context.ip);

    return { status: 200, data: { success: true, message: 'Employee updated successfully.' } };
  }

  if (urlPath.startsWith('/api/employees/') && urlPath.endsWith('/reset-password') && normalizedMethod === 'POST') {
    if (user.role !== 'super_admin' && user.role !== 'hr_admin') {
      return { status: 403, data: { error: 'Unauthorized.' } };
    }

    const targetId = urlPath.replace('/api/employees/', '').replace('/reset-password', '');
    const newPassword = String(body.new_password || '');
    const targetAccount = await db.prepare('SELECT role FROM users WHERE id = ?').bind(targetId).first<{ role: string }>();
    if (!targetAccount) return { status: 404, data: { error: 'Employee not found.' } };
    if (user.role !== 'super_admin' && (targetAccount.role === 'super_admin' || targetAccount.role === 'hr_admin')) {
      return { status: 403, data: { error: 'Only Super Admin can reset administrator passwords.' } };
    }
    if (newPassword.length < 12) return { status: 400, data: { error: 'New password must be at least 12 characters.' } };

    const newHash = await hashPassword(newPassword);
    await db.prepare('UPDATE users SET password_hash = ?, updated_at = ? WHERE id = ?')
      .bind(newHash, Date.now(), targetId)
      .run();

    await db.prepare('DELETE FROM sessions WHERE user_id = ?').bind(targetId).run();
    await db.prepare("DELETE FROM amb_push_subscriptions WHERE owner_type='manager' AND owner_id=?").bind(targetId).run();
    await logAudit(db, user, 'ADMIN_RESET_PASSWORD', 'user', targetId, {}, context.ip);

    return { status: 200, data: { success: true, message: 'Employee password reset successfully.' } };
  }

  // -------------------------------------------------------------
  // SETTINGS & HOLIDAYS
  // -------------------------------------------------------------
  if (urlPath === '/api/settings' && normalizedMethod === 'GET') {
    const settings = await db.prepare(`SELECT * FROM office_settings WHERE id = 'default'`).first<Record<string,unknown>>();
    const schedule_effective_from=await getOfficeScheduleEffectiveFrom(db);
    return { status: 200, data: { settings:settings?{...settings,schedule_effective_from}:null } };
  }

  if (urlPath === '/api/settings' && normalizedMethod === 'PUT') {
    if (user.role !== 'super_admin') return { status: 403, data: { error: 'Only Super Admin can modify organization and office policies.' } };
    const companyName=String(body.company_name||'Boss Technologies Ltd').trim();
    const officeName=String(body.office_name||'Dhaka Headquarters').trim();
    const officeLatitude=Number(body.office_latitude);const officeLongitude=Number(body.office_longitude);
    const permittedRadius=Number(body.permitted_radius_meters);const maxGpsAccuracy=Number(body.max_gps_accuracy_meters);
    const workStartTime=String(body.work_start_time||'11:00');const workEndTime=String(body.work_end_time||'19:00');
    const graceMinutes=body.grace_period_minutes===undefined?15:Number(body.grace_period_minutes);
    const weekly=Array.isArray(body.weekly_holidays)?body.weekly_holidays:parseWeeklyHolidays(body.weekly_holidays);
    const validDays=['Sunday','Monday','Tuesday','Wednesday','Thursday','Friday','Saturday'];
    const excludeWeekly=body.exclude_weekly_holidays_from_leave===undefined?1:(body.exclude_weekly_holidays_from_leave?1:0);
    const excludePublic=body.exclude_public_holidays_from_leave===undefined?1:(body.exclude_public_holidays_from_leave?1:0);
    const carryForward=body.carry_forward_enabled?1:0;const carryLimit=body.carry_forward_limit===undefined?0:Number(body.carry_forward_limit);
    const prorate=body.prorate_new_joiners===undefined?1:(body.prorate_new_joiners?1:0);
    const halfDayHours=body.half_day_hours===undefined?4:Number(body.half_day_hours);
    const overtimePolicy=body.overtime_policy===undefined?'approval_required':String(body.overtime_policy);
    if(companyName.length<2||officeName.length<2||!Number.isFinite(officeLatitude)||Math.abs(officeLatitude)>90||!Number.isFinite(officeLongitude)||Math.abs(officeLongitude)>180||
      !Number.isInteger(permittedRadius)||permittedRadius<50||permittedRadius>5000||!Number.isInteger(maxGpsAccuracy)||maxGpsAccuracy<1||maxGpsAccuracy>1000||
      !/^([01]\d|2[0-3]):[0-5]\d$/.test(workStartTime)||!/^([01]\d|2[0-3]):[0-5]\d$/.test(workEndTime)||workStartTime===workEndTime||
      !Number.isInteger(graceMinutes)||graceMinutes<0||graceMinutes>240||!Array.isArray(weekly)||weekly.some(day=>!validDays.includes(String(day)))||new Set(weekly).size===7||
      !Number.isFinite(halfDayHours)||halfDayHours<=0||halfDayHours>12||!['approval_required','auto_approve'].includes(overtimePolicy)||!Number.isFinite(carryLimit)||carryLimit<0||carryLimit>366)
      return {status:400,data:{error:'One or more office or leave policy values are invalid. Grace period may be zero; GPS radius must be 50–5000m.'}};
    const startMinutes=Number(workStartTime.slice(0,2))*60+Number(workStartTime.slice(3));
    const endMinutes=Number(workEndTime.slice(0,2))*60+Number(workEndTime.slice(3));
    if(endMinutes<=startMinutes)return {status:400,data:{error:'End time must be later than start time. Overnight shifts are not supported in this attendance policy.'}};
    const duration=endMinutes-startMinutes;
    if(halfDayHours*60>=duration)return {status:400,data:{error:'Half-day threshold must be shorter than the scheduled working day.'}};
    const settingsNow=Date.now();
    const effectiveDate=String(body.schedule_effective_from||body.effective_from||todayDateStr);
    if(!isValidDateString(effectiveDate)||effectiveDate<'1970-01-02'||effectiveDate>todayDateStr)
      return {status:400,data:{error:'Choose today or an earlier valid office schedule effective date.'}};
    const weeklyJson=JSON.stringify([...new Set(weekly)]);
    const oldSchedule=await db.prepare("SELECT work_start_time,work_end_time,scheduled_duration_minutes,grace_period_minutes,weekly_holidays,half_day_hours FROM office_settings WHERE id='default'")
      .first<Record<string,unknown>>();
    const previousEffective=await getOfficeScheduleEffectiveFrom(db);
    const proposed={weeklyHolidays:[...new Set(weekly.map(String))],workStartTime,workEndTime,gracePeriodMinutes:graceMinutes,scheduledDurationMinutes:duration,halfDayHours};
    const previousSchedule=oldSchedule?scheduleFromRow(oldSchedule,'weekly_holidays'):null;
    const applySchedule=!previousSchedule||!sameEmployeeSchedule(previousSchedule,proposed)||effectiveDate<todayDateStr;
    const recordedEffective=applySchedule?effectiveDate:previousEffective;
    const scheduleStatements:ReturnType<typeof db.prepare>[]=[];
    const scheduleChanges=new Map<string,ScheduleChange>();
    if(applySchedule){
      const usersForGlobalSchedule=(await db.prepare("SELECT id FROM users WHERE role<>'super_admin'").all<{id:string}>()).results||[];
      const customSchedules=(await db.prepare('SELECT user_id FROM employee_work_schedules').all<{user_id:string}>()).results||[];
      const customScheduleIds=new Set(customSchedules.map(row=>String(row.user_id)));
      for(const employee of usersForGlobalSchedule){
        const timeline=await getEmployeeScheduleTimeline(db,employee.id);
        const customVersions=timeline.versions.filter(v=>isCustomScheduleVersion(v.id));
        // A personal schedule is never replaced by a backdated office default.
        if(customScheduleIds.has(String(employee.id))&&(!customVersions.length||customVersions.some(v=>v.effectiveFrom<=effectiveDate)))continue;
        if(customVersions.some(v=>v.effectiveFrom<=effectiveDate))continue;
        const nextCustom=customVersions.find(v=>v.effectiveFrom>effectiveDate);
        const nextFutureGlobal=timeline.versions.find(v=>v.id.startsWith('sch_global_')&&v.effectiveFrom>todayDateStr);
        const until=[nextCustom?.effectiveFrom,nextFutureGlobal?.effectiveFrom].filter((v):v is string=>Boolean(v)).sort()[0];
        scheduleChanges.set(employee.id,{effectiveFrom:effectiveDate,until,schedule:proposed});
        if(!timeline.versions.length&&oldSchedule){
          scheduleStatements.push(db.prepare(`INSERT OR IGNORE INTO employee_work_schedule_history(id,user_id,effective_from,weekly_holidays_json,work_start_time,work_end_time,grace_period_minutes,scheduled_duration_minutes,half_day_hours,updated_by,updated_at)
            VALUES(?,?,?,?,?,?,?,?,?,?,?)`)
            .bind('sch_base_'+employee.id,employee.id,'1970-01-01',oldSchedule.weekly_holidays,oldSchedule.work_start_time,oldSchedule.work_end_time,oldSchedule.grace_period_minutes,oldSchedule.scheduled_duration_minutes,oldSchedule.half_day_hours,user.id,settingsNow));
        }
        scheduleStatements.push(db.prepare(`INSERT INTO employee_work_schedule_history(id,user_id,effective_from,weekly_holidays_json,work_start_time,work_end_time,grace_period_minutes,scheduled_duration_minutes,half_day_hours,updated_by,updated_at)
          VALUES(?,?,?,?,?,?,?,?,?,?,?) ON CONFLICT(user_id,effective_from) DO UPDATE SET id=excluded.id,weekly_holidays_json=excluded.weekly_holidays_json,work_start_time=excluded.work_start_time,
          work_end_time=excluded.work_end_time,grace_period_minutes=excluded.grace_period_minutes,scheduled_duration_minutes=excluded.scheduled_duration_minutes,
          half_day_hours=excluded.half_day_hours,updated_by=excluded.updated_by,updated_at=excluded.updated_at`)
          .bind('sch_global_'+employee.id+'_'+effectiveDate.replace(/-/g,''),employee.id,effectiveDate,weeklyJson,workStartTime,workEndTime,graceMinutes,duration,halfDayHours,user.id,settingsNow));
        // Correct later office copies through TODAY only. Retain their IDs and
        // dates as audit history; the effective period collapses equal versions.
        if(effectiveDate<todayDateStr)scheduleStatements.push(db.prepare(`UPDATE employee_work_schedule_history SET weekly_holidays_json=?,work_start_time=?,work_end_time=?,
          grace_period_minutes=?,scheduled_duration_minutes=?,half_day_hours=?,updated_by=?,updated_at=?
          WHERE user_id=? AND substr(id,1,11)='sch_global_' AND effective_from>? AND effective_from<=?
          AND (? IS NULL OR effective_from<?)`)
          .bind(weeklyJson,workStartTime,workEndTime,graceMinutes,duration,halfDayHours,user.id,settingsNow,employee.id,effectiveDate,todayDateStr,until??null,until??null));
      }
    }
    let revised=0;
    let attendance={recalculated:0,skipped:0,reviewedOvertime:0};
    try{
      const plan=await planPendingLeaveRecalculations(db,{actorId:user.id,fromDate:applySchedule?effectiveDate:todayDateStr,schedules:scheduleChanges,policy:{excludeWeeklyHolidays:excludeWeekly===1,excludePublicHolidays:excludePublic===1},policyEffectiveFrom:todayDateStr,reason:'Office schedule or leave policy changed'});
      revised=plan.count;
      const attendancePlan=body.recalculate_attendance===true?await planScheduleAttendanceRecalculation(db,{schedules:scheduleChanges,fromDate:effectiveDate,today:todayDateStr,actor:user,ip:context.ip||'127.0.0.1'}):{statements:[],counts:attendance};
      attendance=attendancePlan.counts;
      await db.batch([
      db.prepare(`UPDATE office_settings SET company_name=?,office_name=?,office_latitude=?,office_longitude=?,
        permitted_radius_meters=?,max_gps_accuracy_meters=?,work_start_time=?,work_end_time=?,scheduled_duration_minutes=?,
        grace_period_minutes=?,weekly_holidays=?,exclude_weekly_holidays_from_leave=?,exclude_public_holidays_from_leave=?,
        carry_forward_enabled=?,carry_forward_limit=?,prorate_new_joiners=?,half_day_hours=?,overtime_policy=?,updated_at=? WHERE id='default'`)
        .bind(companyName,officeName,officeLatitude,officeLongitude,permittedRadius,maxGpsAccuracy,workStartTime,workEndTime,duration,
          graceMinutes,weeklyJson,excludeWeekly,excludePublic,carryForward,carryLimit,prorate,halfDayHours,overtimePolicy,settingsNow),
      ...scheduleStatements,...plan.statements,...attendancePlan.statements,
      prepareAudit(db,user,'UPDATE_OFFICE_SETTINGS','settings','default',{officeName,permittedRadius,workStartTime,workEndTime,graceMinutes,weekly,excludeWeekly,excludePublic,carryForward,carryLimit,prorate,halfDayHours,overtimePolicy,scheduleEffectiveFrom:recordedEffective,previousSchedule,previousEffective,recalculated_pending:revised,attendance,affectedEmployees:scheduleChanges.size},context.ip)
    ]);
    }catch(error){return {status:409,data:{error:`Office settings were not saved. ${error instanceof Error?error.message:'Unable to reconcile affected records.'}`}};}
    return {status:200,data:{success:true,message:'Office and leave policies saved.',schedule_effective_from:recordedEffective,recalculated_pending:revised,recalculated_attendance:attendance.recalculated,skipped_attendance:attendance.skipped,reviewed_overtime:attendance.reviewedOvertime}};
  }

  if (urlPath === '/api/holidays' && normalizedMethod === 'GET') {
    const list = await db.prepare('SELECT * FROM holidays ORDER BY date ASC').all();
    return { status: 200, data: { holidays: list.results || [] } };
  }

  if (urlPath === '/api/holidays' && normalizedMethod === 'POST') {
    if (user.role !== 'super_admin' && user.role !== 'hr_admin') {
      return { status: 403, data: { error: 'Unauthorized.' } };
    }

    const name = String(body.name || '').trim();
    const date = String(body.start_date || body.date || '').trim();
    const endDate = String(body.end_date || date).trim();
    const desc = body.description ? String(body.description).trim() : null;
    const isFullDay = body.is_full_day === false || Number(body.is_full_day) === 0 ? 0 : 1;

    if (!name || !date) {
      return { status: 400, data: { error: 'Holiday name and date are required.' } };
    }
    const isValidDate = (value: string) => {
      if (!/^\d{4}-\d{2}-\d{2}$/.test(value)) return false;
      const parsed = new Date(`${value}T00:00:00.000Z`);
      return !Number.isNaN(parsed.getTime()) && parsed.toISOString().slice(0, 10) === value;
    };
    if (!isValidDate(date) || !isValidDate(endDate) || endDate < date) {
      return { status: 400, data: { error: 'Enter a valid holiday date range with the end date on or after the start date.' } };
    }

    const conflict=await db.prepare(`SELECT id,name FROM holidays WHERE date<=? AND COALESCE(end_date,date)>=? LIMIT 1`).bind(endDate,date).first<{id:string;name:string}>();
    if(conflict)return {status:409,data:{error:`This date range overlaps the existing holiday “${conflict.name}”. Edit the existing holiday instead.`}};
    const holId = 'hol_' + crypto.randomUUID();
    let revised=0;
    try{
      const holidays=(await db.prepare('SELECT id,date,end_date,is_full_day,name FROM holidays').all<{id:string;date:string;end_date:string|null;is_full_day:number;name:string}>()).results||[];
      const plan=await planPendingLeaveRecalculations(db,{actorId:user.id,fromDate:date,throughDate:endDate,holidays:[...holidays,{id:holId,date,end_date:endDate,is_full_day:isFullDay,name}],reason:'Company holiday added'});
      await db.batch([db.prepare(`INSERT INTO holidays (id,name,date,end_date,is_full_day,applicable_office,description,created_at) VALUES(?,?,?,?,?,'all',?,?)`).bind(holId,name,date,endDate,isFullDay,desc,Date.now()),...plan.statements]);revised=plan.count;
    }catch(error){return {status:409,data:{error:`Holiday was not saved. ${error instanceof Error?error.message:'Unable to reconcile pending leave.'}`}};}

    await logAudit(db, user, 'ADD_HOLIDAY', 'holiday', holId, { name, date, end_date: endDate }, context.ip);

    return { status: 200, data: { success: true, message: 'Holiday added.', recalculated_pending:revised } };
  }

  if (urlPath.startsWith('/api/holidays/') && normalizedMethod === 'PUT') {
    if (user.role !== 'super_admin' && user.role !== 'hr_admin') return {status:403,data:{error:'Admin access required.'}};
    const id=urlPath.slice('/api/holidays/'.length);
    const existing=await db.prepare('SELECT id,date,end_date,is_full_day FROM holidays WHERE id=?').bind(id).first<{id:string;date:string;end_date?:string|null;is_full_day:number}>();
    if(!existing)return {status:404,data:{error:'Holiday not found.'}};
    const name=String(body.name||'').trim().slice(0,140),date=String(body.start_date||'').trim(),end=String(body.end_date||date).trim(),description=String(body.description||'').trim().slice(0,500);
    const isFullDay=body.is_full_day===false||Number(body.is_full_day)===0?0:1;
    if(!name||!isValidDateString(date)||!isValidDateString(end)||end<date)return {status:400,data:{error:'Provide a name and a valid inclusive start/end date range.'}};
    const existingEnd=String(existing.end_date||existing.date);
    if(existingEnd<=todayDateStr||String(existing.date)<=todayDateStr){
      if(date!==String(existing.date)||end!==existingEnd||isFullDay!==Number(existing.is_full_day))
        return {status:409,data:{error:'Past holiday dates and full/half-day classification are historical records and cannot be changed. You may update the name or description only.'}};
    }else if(date<todayDateStr)return {status:400,data:{error:'A future holiday cannot be moved into the past. Add a separately audited historical holiday if required.'}};
    const conflict=await db.prepare('SELECT id,name FROM holidays WHERE id<>? AND date<=? AND COALESCE(end_date,date)>=? LIMIT 1').bind(id,end,date).first<{id:string;name:string}>();
    if(conflict)return {status:409,data:{error:`This date range overlaps “${conflict.name}”.`}};
    let revised=0;
    try{
      const holidays=(await db.prepare('SELECT id,date,end_date,is_full_day,name FROM holidays').all<{id:string;date:string;end_date:string|null;is_full_day:number;name:string}>()).results||[];
      const fromDate=date<String(existing.date)?date:String(existing.date),throughDate=end>existingEnd?end:existingEnd;
      const changed=date!==String(existing.date)||end!==existingEnd||isFullDay!==Number(existing.is_full_day);
      const plan=changed?await planPendingLeaveRecalculations(db,{actorId:user.id,fromDate,throughDate,holidays:[...holidays.filter(h=>h.id!==id),{id,date,end_date:end,is_full_day:isFullDay,name}],reason:'Company holiday edited'}):{statements:[],count:0};
      await db.batch([db.prepare('UPDATE holidays SET name=?,date=?,end_date=?,description=?,is_full_day=? WHERE id=?').bind(name,date,end,description,isFullDay,id),...plan.statements]);revised=plan.count;
    }catch(error){return {status:409,data:{error:`Holiday was not saved. ${error instanceof Error?error.message:'Unable to reconcile pending leave.'}`}};}
    await logAudit(db,user,'EDIT_HOLIDAY','holiday',id,{name,date,end,revised},context.ip);
    return {status:200,data:{success:true,recalculated_pending:revised}};
  }
  if (urlPath.startsWith('/api/holidays/') && normalizedMethod === 'DELETE') {
    if (user.role !== 'super_admin' && user.role !== 'hr_admin') {
      return { status: 403, data: { error: 'Unauthorized.' } };
    }

    const holId = urlPath.replace('/api/holidays/', '');
    const holiday=await db.prepare('SELECT date,end_date FROM holidays WHERE id=?').bind(holId).first<{date:string;end_date?:string|null}>();
    if(!holiday)return {status:404,data:{error:'Holiday not found.'}};
    if(String(holiday.end_date||holiday.date)<=todayDateStr||String(holiday.date)<=todayDateStr)
      return {status:409,data:{error:'Past holidays are retained as historical records and cannot be deleted.'}};
    let revised=0;
    try{
      const holidays=(await db.prepare('SELECT id,date,end_date,is_full_day,name FROM holidays').all<{id:string;date:string;end_date:string|null;is_full_day:number;name:string}>()).results||[];
      const plan=await planPendingLeaveRecalculations(db,{actorId:user.id,fromDate:holiday.date,throughDate:String(holiday.end_date||holiday.date),holidays:holidays.filter(h=>h.id!==holId),reason:'Company holiday removed'});
      await db.batch([db.prepare('DELETE FROM holidays WHERE id=?').bind(holId),...plan.statements]);revised=plan.count;
    }catch(error){return {status:409,data:{error:`Holiday was not deleted. ${error instanceof Error?error.message:'Unable to reconcile pending leave.'}`}};}

    await logAudit(db, user, 'DELETE_HOLIDAY', 'holiday', holId, {revised}, context.ip);

    return { status: 200, data: { success: true,recalculated_pending:revised } };
  }

  // -------------------------------------------------------------
  // AUDIT LOGS
  // -------------------------------------------------------------
  if (urlPath === '/api/audit-logs' && normalizedMethod === 'GET') {
    if (user.role !== 'super_admin' && user.role !== 'hr_admin') {
      return { status: 403, data: { error: 'Unauthorized.' } };
    }

    const logs = await db.prepare('SELECT * FROM audit_logs ORDER BY timestamp DESC LIMIT 100').all();
    return { status: 200, data: { logs: logs.results || [] } };
  }

  // -------------------------------------------------------------
  // EXCEL REPORT EXPORT
  // -------------------------------------------------------------
  if (urlPath === '/api/reports/export-xlsx' && normalizedMethod === 'GET') {
    if (user.role === 'employee' && query.userId && query.userId !== user.id) {
      return { status: 403, data: { error: 'Unauthorized' } };
    }

    if (user.role === 'team_manager' && query.team && query.team !== user.team)
      return {status:403,data:{error:'Reports are limited to your own team.'}};
    if (user.role === 'employee' && query.team && query.team !== user.team)
      return {status:403,data:{error:'Reports are limited to your own records.'}};
    if (user.role === 'team_manager' && query.userId && query.userId !== user.id) {
      const target = await db.prepare('SELECT team FROM users WHERE id=?').bind(query.userId).first<{team:string}>();
      if (!target || target.team !== user.team) return {status:403,data:{error:'Reports are limited to your own team.'}};
    }
    if ((query.startDate && !isValidDateString(query.startDate)) || (query.endDate && !isValidDateString(query.endDate)) ||
      (query.startDate && query.endDate && query.startDate > query.endDate))
      return {status:400,data:{error:'Select a valid report date range.'}};
    const filters = {
      startDate: query.startDate,
      endDate: query.endDate,
      team: user.role === 'team_manager' ? user.team : user.role === 'employee' ? undefined : query.team,
      userId: user.role === 'employee' ? user.id : query.userId,
      status: ['present','late','half_day','missing_out'].includes(query.status||'') ? query.status : undefined,
    };

    const binaryBuffer = await generateBossExcelWorkbook(db, filters);

    return {
      status: 200,
      headers: {
        'Content-Type': 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet',
        'Content-Disposition': `attachment; filename="Boss_Attendance_Report_${todayDateStr}.xlsx"`,
      },
      binary: binaryBuffer,
    };
  }

  return { status: 404, data: { error: `Route not found: ${method} ${urlPath}` } };
}
