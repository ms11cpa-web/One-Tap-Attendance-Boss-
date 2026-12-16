# Workforce save and synchronization update

## Prerequisite
Install the annual leave pool update first (migration 0021 must already exist and have been applied to the production D1 database). This is an incremental patch for that version. It adds no migrations and changes no dependency manifests, lockfiles, Cloudflare resource IDs, or secrets.

## Changes
- Schedule changes are stored with an effective date. The employee editor reads that date back after saving and lists saved versions; today's active schedule is displayed separately. Hours, duration, grace period and half-day fields are validated.
- Attendance and the employee policy use the employee's active schedule, not blindly the office default.
- Office and employee schedule changes and company holiday changes recalculate affected pending leave requests and pooled reservations in the same D1 batch. Approved requests and completed attendance are not rewritten. If the new pending reservations would exceed the available allowance, the policy change is rejected rather than silently overdraw the pool. A pending request reduced to zero days can be cancelled or rejected, but cannot be approved as paid leave.
- Affected workforce views refresh following a successful edit. Same-origin tabs receive a refresh notification; other visible browser sessions check the workforce revision about every 30 seconds and on focus. Refreshes retain unsaved schedule/allowance drafts.
- API reads are not cached. Current leave summaries and attendance displays refresh without changing historical records.

## Install (Windows PowerShell in VS Code)
Open the existing cloned One-Tap-Attendance-Boss-GitHub directory, not a new directory. Before extracting, check git status and keep any other work safe. Download the patch ZIP to Downloads first, then:

```powershell
Test-Path .\migrations\0021_employee_annual_leave_pool.sql
Test-Path "$HOME\Downloads\Boss-Workforce-Save-Sync-Patch.zip"
Expand-Archive -LiteralPath "$HOME\Downloads\Boss-Workforce-Save-Sync-Patch.zip" -DestinationPath "." -Force
npm.cmd run typecheck
npm.cmd test
npm.cmd run test:smoke
npm.cmd run build
```

Both Test-Path checks should be True. Stop if any check fails. With the prior update deployed, no new remote D1 migration is required. If unsure, use:
```powershell
npx.cmd wrangler d1 migrations list boss-production-db --remote
```

Then, after successful checks and reviewing the diff, stage and push only the affected source and new documentation/test:
```powershell
git add src server.ts tests/workforce-save-sync.test.mjs WORKFORCE_SAVE_SYNC_UPDATE.md
git status
git diff --cached --stat
git commit -m "Fix employee schedule persistence and workforce synchronization"
git push origin main
```

Wait for the Cloudflare Workers build to complete successfully. Reload the app and close/reopen any installed PWA if necessary. Do not change bun.lock or package-lock.json for this patch, and do not upload ZIP files, node_modules, or extracted duplicate directories to GitHub.

## Deployment acceptance
As Super Admin, open an employee's Work schedule, choose today's date, change the times/day offs, save and close/reopen. Confirm the current active schedule, saved version, and same date's values match. Save a future dated version; it must appear in saved versions without changing today's active hours. Review employee attendance policy, dashboard, leave balances and pending requests; on another signed-in device refresh or wait for the next revision check. Check a pending request changed by a weekly off/holiday and compare its reserved days. Confirm an approved leave and a completed attendance record remain unchanged. Use a test employee where practical.

## Verification
Local source TypeScript check, 71 automated tests, 18 smoke checks, and production build passed. Five additional route/database tests use in-memory SQLite and exercise effective-dated schedules and attendance settings, pending and approved leave, holiday add/delete, rollback on quota overdraw, office rules before a future employee override, and completed attendance preservation. The production bundle still reports an existing large-chunk warning; the build succeeds. Live production authentication and Cloudflare deployment were not available for verification, and cross-device refresh was not tested in a signed-in production browser.
