# Push One-Tap Attendance Boss to GitHub from VS Code (Windows)

## 1. Open the correct project folder

In VS Code choose **File → Open Folder** and select the folder that directly contains `package.json`, `src/`, `migrations/`, and `tests/`. Do not open an outer folder that only contains another project folder.

In the integrated PowerShell terminal, verify:

```powershell
Test-Path .\package.json
```

It must return `True`.

## 2. Install and verify

If PowerShell blocks `npm.ps1`, use `npm.cmd` in the commands below. This avoids changing the Windows execution policy.

```powershell
node --version
npm.cmd --version
npm.cmd install
npm.cmd run typecheck
npm.cmd test
npm.cmd run test:smoke
npm.cmd run build
```

Fix any failing check before pushing. `npm audit` can be used to review dependency advisories; do not use `npm audit fix --force` without reviewing the proposed breaking updates.

## 3. Protect secrets

Review `.gitignore` and make sure `.env` files, `.dev.vars`, Cloudflare credentials, local databases, and backups are not staged. Never commit production secrets or database exports.

## 4. Initialize Git if needed

```powershell
git status
```

If Git reports that this is not a repository, run:

```powershell
git init
git branch -M main
```

If it is already a repository, do not reinitialize it.

## 5. Create an empty GitHub repository

At https://github.com/new create a **Private** repository named `One-Tap-Attendance-Boss`. Do not add a README, `.gitignore`, or license during creation.

## 6. Commit and push

```powershell
git add .
git status
git commit -m "Prepare One-Tap Attendance Boss release"
```

Copy the repository's HTTPS URL from GitHub. Then add it as the remote (replace the example URL):

```powershell
git remote -v
```

If no `origin` is listed:

```powershell
git remote add origin https://github.com/YOUR_USERNAME/One-Tap-Attendance-Boss.git
```

If `origin` already exists:

```powershell
git remote set-url origin https://github.com/YOUR_USERNAME/One-Tap-Attendance-Boss.git
```

Finally:

```powershell
git push -u origin main
```

Authenticate in the browser if GitHub asks. Refresh the repository page to verify the files.

## 7. Later updates

```powershell
git add .
git status
git commit -m "Describe the change"
git push
```
