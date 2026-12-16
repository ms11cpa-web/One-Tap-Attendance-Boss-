# Workforce and CRM hardening release

This release keeps the existing product structure and adds the following corrections.

## Employee leave and holiday accounting

- Employee-wise annual entitlements, used/pending/remaining balances, manual leave records, balance adjustments, leave history, and an auditable transaction ledger. Individual annual entitlements persist into future years until a later effective-year override replaces them; already-created future balances are recalculated while preserving one-off adjustments and carry-forward.
- Paid leave categories enforce quotas; unpaid leave is tracked without an annual quota.
- Half-day leave is restricted to one date and deducts 0.5 day. Employees can still record attendance for the working half; the expected start/end window is adjusted for first-half or second-half leave. If leave is recorded after attendance, only a completed shift within the configured half-day threshold is accepted.
- Leave deductions are calculated from working days, employee-specific weekly offs, full-day company holidays, and half-day holidays according to the configured policy.
- Requests are split across calendar years and each year's balance is validated independently. Pending leave can be cancelled by the requester; approved leave can be cancelled by HR/Super Admin with a reason and balance restoration, unless attendance is already recorded for that date.
- Missing annual balances are initialized idempotently; an annual-rollover marker makes the hourly Worker cron initialize eligible employees once per leave year even if a midnight invocation is delayed. New and reactivated employees are initialized immediately.
- Effective-dated employee schedules preserve historical weekly offs and shift settings; global office-schedule changes create effective-dated history for employees without individual overrides.
- Past holiday dates and full/half-day classification are immutable; historical holiday records cannot be deleted.
- Overlapping leave requests, duplicate active remote requests, leave/remote conflicts, full-day attendance/leave conflicts, and duplicate pending corrections are blocked at both API and database levels. Half-day leave is the explicit exception and can coexist with a completed half-day attendance record.
- Legacy pending leave requests without a calculation snapshot are recalculated under the working-day policy at approval; pending reservations and ledger entries are reconciled in the same transaction.

## Attendance, calendar, and reporting

- Punch-in/out, corrections, and direct Super Admin adjustments use the applicable employee schedule; attendance snapshots preserve the shift used at clock-in.
- Absence counts use scheduled working days and exclude weekly offs, company holidays, and dates outside employment.
- Today's unpunched calendar state is `Awaiting Punch-in`, not `Present`. Half-day leave/attendance is shown separately in the calendar and company dashboard; full-day Present and On Leave counts no longer double-count partial days.
- Remote attendance is not marked as GPS-verified. Dashboard labels no longer claim all office records are GPS-verified or hardcode an obsolete arrival time.
- Excel exports include a period summary, leave balances, leave transactions, and overtime approval records; calculated extra minutes are distinguished from approved overtime. Schedule columns use the saved schedule snapshot.
- Report date ranges are validated and limited to 366 days.

## Employee access and approval integrity

- Employment dates are enforced in authentication, attendance, leave, remote work, and correction workflows. Inactive employees without a legacy end date are treated as employed only through the current date in calendar/reporting views.
- Deactivation, role changes, and employment-date changes revoke sessions; the scheduled Worker deactivates expired employees and revokes sessions.
- Self-approval is blocked for leave, remote work, attendance corrections, and overtime. Administrators cannot change their own leave entitlement, balance, manual leave record, or attendance adjustment. Rejections require reasons.
- Overtime is generated from attendance, can require manager approval or follow the configured auto-approval policy, and only approved minutes are payroll-eligible. Employees can add an explanation to pending overtime.
- Manager assignment cycles are rejected; employee deletion checks HR, leave-ledger, schedule, CRM, and Campus Hub attribution before allowing permanent deletion. Employee creation/reset passwords are masked by default with per-field visibility controls.

## CRM and Campus Ambassador Hub

- Shared parent/guardian phone numbers can be used for multiple student leads only with an explicit shared-contact confirmation and relationship label.
- Imported CRM contacts are unverified and cannot enter follow-up until individual consent source and evidence are recorded.
- Legacy consent flags without evidence are reset to unverified during migration.
- Lead pipeline stages are separated from individual application and visa statuses.
- CRM referral reviews, follow-ups, and commission-task transitions record history atomically; task transitions are validated. Joined CRM lead/contact queries qualify shared timestamps to avoid ambiguous-column failures.
- Campus Ambassador review decisions and review-event history are committed atomically; inactive ambassadors are excluded from rankings. The XLSX dependency is upgraded from the previously flagged 0.18.5 release to SheetJS 0.20.3.

## Migrations

New migrations: `0010_workforce_integrity.sql` through `0020_half_day_leave_attendance.sql`.

Apply all migrations to the correct D1 database before deploying the Worker:

```bash
npx wrangler d1 migrations apply boss-production-db --remote
```

Back up the production D1 database before applying migrations. Existing per-year allocations are deliberately not auto-rewritten because they may include legacy opening balances, carry-forward, or HR adjustments; HR should review current-year employee entitlements in Employee Management after migration. Seeded category defaults are standardized to Casual 10, Sick 10, Annual 14, Emergency 5, and Unpaid 0 (no quota). New requests use working-day snapshots; legacy pending requests are recalculated at approval. Historical partial-period reports without a snapshot use a current-policy estimate. Legacy CRM contacts without source evidence become unverified, and legacy calculated overtime enters pending review. Review these queues and confirm the company leave policy before go-live.

## Verification performed in this environment

- All 20 SQL migrations applied successfully to a fresh SQLite database.
- All 62 Node regression/workforce/schema tests passed in this environment.
- All TypeScript/TSX source files passed TypeScript transpilation syntax checks.
- SQLite migration/integrity tests cover employee entitlement overrides, half-day/full-day attendance conflicts, and leave-balance overdraw protection; the CRM, consent, Campus Hub, and overtime regression suites also pass.

A full dependency install, TypeScript project typecheck, Vite production build, the SQL.js-backed local smoke suite, live Cloudflare D1 test, and authenticated browser end-to-end test were not run because package registry/CDN access was unavailable in this environment. Install dependencies and run `npm test`, `npm run test:smoke`, `npm run typecheck`, and `npm run build` before production deployment.
