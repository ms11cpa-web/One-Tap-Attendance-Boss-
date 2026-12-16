# VS Code / Windows repair notes

This repair addresses the errors reported while preparing the project in Windows PowerShell.

## Changes made

- Updated the declared `esbuild` development dependency to `^0.28.0` so it satisfies the Vite 8.4 peer dependency range reported by npm.
- Changed SQL.js `Database` and `Statement` imports to type-only imports. They are TypeScript types, not runtime exports; this fixes the Node.js smoke-test import failure.
- Changed D1 interface imports to type-only imports in the Node D1 adapter, API handler, and Cloudflare Worker entry point. This prevents Node's native TypeScript stripping from trying to load interfaces at runtime.
- Added the optional `notes` field to the ambassador task response type.
- Added the `upcoming` CRM tab to the CRM tab state union.
- Made the Web Push HKDF intermediate block use an explicit `Uint8Array<ArrayBuffer>` return type to resolve the typed-array generic mismatch.
- Typed the employee query result before removing private email and phone fields.
- Unified the Express API response shape for optional headers and binary responses.
- Replaced the Unix-only clean command with a Node-based cross-platform clean script.
- Expanded `.gitignore` for local environment secrets and SQLite files.
- Added `README_GITHUB_PUSH.md` with Windows PowerShell / VS Code instructions.

## Checks performed for this repair

- Existing automated test suite: 62 passed, 0 failed.
- TypeScript/TSX source parsing: 65 files parsed, 0 syntax errors.
- `package.json`: valid JSON.

## Checks still required on the target Windows machine

Run these from the directory that directly contains `package.json`:

```powershell
npm.cmd install
npm.cmd run typecheck
npm.cmd test
npm.cmd run test:smoke
npm.cmd run build
```

The complete dependency installation, full TypeScript typecheck, SQL.js smoke test, and production build were not rerun in the repair environment because package installation could not complete there. The earlier Windows build reported by the project owner succeeded before these source-level fixes. Do not treat this note as a claim of a fresh production build.

The five npm audit advisories previously reported by npm were not automatically changed. Review the detailed output from `npm.cmd audit`; do not use `npm.cmd audit fix --force` without reviewing its breaking dependency changes.
