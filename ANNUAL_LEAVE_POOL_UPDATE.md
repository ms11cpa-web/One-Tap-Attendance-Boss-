# Boss — shared employee annual leave allowance

This is a patch for the already-connected One-Tap-Attendance-Boss-GitHub folder.
Extract at its root (the same folder containing package.json and wrangler.toml).
It changes source files, adds a regression test, and adds one new D1 migration.
It does not change package.json, bun.lock, package-lock.json, Git credentials,
existing migrations, or Cloudflare configuration.

## Behavior
- One paid-leave pool per employee and calendar year. Annual, Casual, Sick and Emergency categories only identify request types; paid leave uses the same pool.
- Unpaid leave does not consume the paid allocation. Existing category usage/history is retained.
- Existing allocations are summed on migration, not reset or increased. The administrator chooses a full annual allowance for each employee; the number entered is not prorated. Existing taken/pending days are retained and the new amount cannot be below them.
- The individual allowance persists in future years until explicitly changed. Already initialized future years without a later override are recalculated, respecting carry-forward policy. New default balances without individual overrides use existing organization settings, including optional proration. Turn proration off in Office Settings if undesired.
- Administrators may change other employees' allowances; self-adjustment is deliberately prevented. A second HR/Super Admin must edit an administrator's own allowance.
- Employees > Annual leave column opens the new single allowance editor; the employee dashboard, leave application, and Excel Leave Balances report use the pooled summary.
- Note is optional on allowance edits; a default audit reason is recorded if blank.

## Installation (Windows PowerShell)

1. In the existing Git clone, check git status. Save/commit unrelated work before replacing files.
2. Extract the patch ZIP directly into the existing project root, overwriting the nine source files.
3. Run:
   npm.cmd run typecheck
   npm.cmd test
   npm.cmd run test:smoke
   npm.cmd run build
4. Check pending production migrations:
   npx.cmd wrangler d1 migrations list boss-production-db --remote
   Expected: only 0021_employee_annual_leave_pool.sql. If earlier migrations also appear, stop and investigate.
5. During a quiet maintenance window, take and verify a private backup outside the Git repo:
   $backupFolder = "$HOME\Boss-Private-Backups"
   New-Item -ItemType Directory -Force $backupFolder
   $backup = "$backupFolder\boss-before-annual-pool-$(Get-Date -Format 'yyyyMMdd-HHmmss').sql"
   npx.cmd wrangler d1 export boss-production-db --remote --output "$backup"
   Get-Item $backup
   Do not proceed if export failed or the file is empty. The export temporarily blocks database requests.
6. Avoid allowance changes/leave submissions during the update; apply before the new Worker deploy:
   npx.cmd wrangler d1 migrations apply boss-production-db --remote
   npx.cmd wrangler d1 migrations list boss-production-db --remote
7. Review Git changes, commit and push:
   git add .
   git status
   git commit -m "Use a single annual leave allowance per employee"
   git push origin main
8. Confirm successful Cloudflare deployment. Reload the app. In Employees, select the Annual leave column for an employee, enter the full agreed annual allowance, and save.

## Verification
In a fresh local dependency installation: TypeScript check passed, 66 automated tests passed, 18 smoke checks passed, Vite build passed (existing bundle-size warning). The four new tests exercise migration preservation, real entitlement and request routes, cross-category enforcement, pending/approval/cancellation, and unpaid leave. Production D1 and live browser functionality were not tested in this environment.
