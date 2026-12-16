# Workforce save, synchronization and effective-date correction

This cumulative patch supersedes the earlier Workforce Save Sync patch. It requires the earlier Annual Leave Pool release and migration 0021. It has no new migrations, dependency/lockfile changes, Cloudflare configuration changes, or secrets.

## Behavior
- Schedule saves reload the requested effective date, and display the active version separately.
- Office Settings now offers an effective date of today or an earlier date. On confirmation, the office default is corrected from that date through the present (including any later office-default copies in that range). Explicit individual overrides continue to take precedence. Unrelated settings, such as GPS and leave policy flags, apply today.
- Employee Work Schedule accepts earlier, current and future dates. Later distinct personal schedule versions are preserved. The employee schedule still overrides office defaults.
- A Super Admin may select recalculation of completed attendance for a backdated schedule. Calculated lateness, shortfall, total elapsed duration, status, overtime and schedule snapshots are recomputed from existing IN/OUT timestamps; punch times, GPS, and verification are never overwritten. Approved leave and reviewed overtime are preserved. Pending overtime is updated/cancelled or created for review. Incomplete or invalid shifts and records conflicting with approved full-day leave are skipped; reviewed overtime differences are reported for manual review. Audit records contain before/after metrics.
- Existing pending leave reservations are recalculated transactionally; revisions that overdraw a pooled allowance are rejected. Approved leave is not modified. The backdated schedule may also affect calculated absence/working-day summaries.
- Workforce views refresh locally on successful mutation and remotely on focus or an approximately 30-second visible-tab revision check. Requests bypass stale API caching. Unchanged office settings saves do not reset the recorded schedule effective date.

## Install from existing VS Code repository
Download Boss-Backdated-Schedule-Patch.zip first. Check the working tree. Keep any other changes safe. Run the following in PowerShell:

```powershell
cd "$HOME\Downloads\One-Tap-Attendance-Boss-GitHub"
git status
Test-Path .\migrations\0021_employee_annual_leave_pool.sql
Test-Path "$HOME\Downloads\Boss-Backdated-Schedule-Patch.zip"
```

Both path checks should be True. Then run:

```powershell
Expand-Archive -LiteralPath "$HOME\Downloads\Boss-Backdated-Schedule-Patch.zip" -DestinationPath "." -Force
npm.cmd run typecheck
npm.cmd test
npm.cmd run test:smoke
npm.cmd run build
```

Stop if any verification fails. Otherwise:

```powershell
git add src server.ts tests/workforce-save-sync.test.mjs WORKFORCE_SAVE_SYNC_UPDATE.md
git diff --cached --stat
git status
git commit -m "Support backdated work schedules and audited attendance recalculation"
git push origin main
```

Wait for Cloudflare to deploy successfully. Back up the production D1 database before applying a retroactive policy correction; the patch itself does not change data on deployment.

```powershell
npx.cmd wrangler d1 export boss-production-db --remote --output "$HOME\Downloads\boss-before-schedule-correction.sql"
```

Keep this database export private; do not commit it. Do not upload ZIP archives, node_modules, or extracted duplicate directories.

## Apply the December 1 correction
As Super Admin, open Office Settings > Working Hours & Lateness Calculation. Select Effective from 2026-12-01, Office Start 10:00, Office End 18:30, leave the intended grace and weekly off days intact, and check Recalculate completed attendance from original punches. Confirm the retroactive operation and review the result. The active office period should read 2026-12-01 after reopening. If an employee has intentional individual hours, use their Work Schedule individually rather than overwriting personal overrides. Review the audit history and a few December 1–15 attendance records. Check previously reviewed overtime flagged by the save separately; their decisions remain unchanged. Incomplete shifts remain unchanged.

## Verification
Local TypeScript check, 73 automated tests, 18 smoke checks, and production build passed. Two additional in-memory route tests exercise backdating by 15 days, exact 10:00–18:30 office schedule, completed punch recalculation, GPS and timestamps preservation, later personal versions, previous days, approved leave and reviewed overtime, pending overtime synchronization, idempotent retries, persistence on reload and unrelated settings saves. The build's existing large-chunk warning remains nonfatal. This patch has not been deployed or tested against the live Cloudflare database. Large batch sizes and simultaneous multi-device writes have not been production-tested.
