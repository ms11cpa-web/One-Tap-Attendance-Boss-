# Boss — native background notifications

This incremental update is for the Boss project after the annual-leave pool and backdated schedule patches. It reuses the existing PWA service worker and Web Push infrastructure, not a second app or service worker.

## Notifications and recipients

- Employee IN/OUT: Super Admin, HR Admin, and active team managers for the employee's own team. Manual corrections and historical recalculation are not new punches.
- Campus ambassadors and commission/freelance agents: new tasks, deadlines (7 AM Dhaka the day before and on the due date), review results and optional daily reminders (7 PM Dhaka). Authorised managers receive submission notifications.
- Leave, remote work, and attendance corrections: new requests go to authorised administrators/team managers; approval or rejection goes to the requester.
- Notification categories are configurable by each recipient. Popups can be enabled or disabled on each device, or disabled across all devices. Sound is a separate preference; in-app chime volume is local to the browser. A browser profile can receive notifications for one Boss account at a time. Explicit sign-out unregisters the current device; closing Boss does not.
- The notification inbox can be opened from the office, Campus or commission portal. Clicking a system notification opens the corresponding Boss section.
- A rejected/failed action does not create an attendance alert; old attendance and requests are not replayed. Delivery attempts are deduplicated and retried hourly when needed.

## Installation (Windows PowerShell in VS Code)

Download the ZIP, then open the existing Git clone and extract the ZIP contents directly into the project folder. This overwrites only listed project files. Do not copy a nested patch folder or the ZIP into Git.

```powershell
Set-Location "$HOME\Downloads\One-Tap-Attendance-Boss-GitHub"
Expand-Archive -LiteralPath "$HOME\Downloads\Boss-Background-Notifications-Patch.zip" -DestinationPath "." -Force
Test-Path .\migrations\0022_boss_background_notifications.sql
npm.cmd run typecheck
npm.cmd test
npm.cmd run test:smoke
npm.cmd run build
```

The first path test should show True. Existing dependencies are unchanged; if node_modules is missing, run npm.cmd ci first. No new package or lockfile is required. If any test fails, stop and inspect that error before proceeding.

Back up the production database to a secure location outside the Git project. It contains private records.

```powershell
npx.cmd wrangler d1 export boss-production-db --remote --output "$HOME\Downloads\boss-before-notifications.sql"
npx.cmd wrangler d1 migrations list boss-production-db --remote
```

Confirm only 0022_boss_background_notifications.sql is pending (0021 and earlier already applied). Then:

```powershell
npx.cmd wrangler d1 migrations apply boss-production-db --remote
npx.cmd wrangler d1 migrations list boss-production-db --remote
```

Migration 0022 preserves existing notification records, settings, subscriptions and attempts, expands their schema, and adds event triggers. It does not rewrite attendance, employee, annual leave, or CRM business records.

```powershell
git add src server.ts public/ambassador-push-sw.js migrations/0022_boss_background_notifications.sql tests/boss-background-notifications.test.mjs tests/agn_notifications_crypto.test.mjs BOSS_BACKGROUND_NOTIFICATIONS_UPDATE.md
git status
git diff --cached --stat
git commit -m "Add native background notifications for attendance, tasks and approvals"
git push origin main
git status
```

Wait for Cloudflare Workers Builds to complete successfully. Confirm the production deployment shows the latest commit. If deployment fails, check the build log; do not repeat database migrations or blindly force a push.

## Web Push configuration — only if missing

Open Boss after deployment. If Notifications says the administrator must configure Web Push keys, verify secret names:

```powershell
npx.cmd wrangler secret list
```

Existing matching VAPID_PUBLIC_KEY and VAPID_PRIVATE_KEY secrets should be retained. If this is a new configuration with no existing VAPID pair, generate one once locally:

```powershell
node .\scripts\generate-vapid-keys.mjs
npx.cmd wrangler secret put VAPID_PUBLIC_KEY
npx.cmd wrangler secret put VAPID_PRIVATE_KEY
npx.cmd wrangler secret put VAPID_SUBJECT
```

At each prompt, enter the corresponding generated value, or for the subject an administrative contact URI such as mailto:ms11.cpa@gmail.com. Do not copy the private key into Git, chat, code, or the browser. If only one existing key is missing, recover the matching pair from the original secure storage; rotating keys requires devices to subscribe again. Retain the existing hourly cron in wrangler.toml.

## One-time setup for each person and device

1. After deployment, open the latest Boss build on a private phone/computer. Reload or reopen the installed PWA to update its service worker.
2. Sign in using the correct account (staff, ambassador, or commission agent).
3. Open Notifications > View & preferences.
4. Select Enable popups on this device, and allow notifications when prompted.
5. Select Notification sound and desired event categories. The in-app chime volume controls only the in-app tone.
6. Select Send test notification. Look in the Android notification shade or desktop notification center.
7. Close or minimize Boss without explicitly signing out. From a separate device/account, submit a new real attendance punch, assign a test task, or submit a request. Check the intended recipient's notification tray, then tap the notification.
8. Turn sound off and repeat with a fresh test event; verify the device respects the silent preference. Turn popups off on this device and confirm fresh events remain in-app only. Do not use business records as artificial tests unless authorised.

On compatible Android browsers, the device can display notifications even when Boss is not open. On iPhone/iPad, add Boss to the Home Screen and use iOS/iPadOS 16.4 or later. On any platform, system notification permission, OS sound/vibration, Do Not Disturb, battery restrictions, browser background settings, and connectivity control actual delivery and appearance. The custom Boss chime cannot be forced from a closed web app; the OS provides the sound. The silent flag is supported on compatible browsers. Notifications do not guarantee instant delivery while the OS or push service is unavailable.

Test locally: all TypeScript checks, 80 automated tests (including migration, real Worker punch routes, simulated provider delivery, encryption, permission scope, queue and service worker), 18 smoke checks, production Vite build passed. This is not a live device or production Cloudflare deployment test.
