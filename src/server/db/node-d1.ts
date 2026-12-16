import fs from 'node:fs';
import path from 'node:path';
import initSqlJs from 'sql.js';
import type { Database, Statement } from 'sql.js';
import type { D1DatabaseLike, D1PreparedStatementLike, D1Result } from './types.ts';
import { hashPassword } from '../auth/crypto.ts';
import { getDhakaDateString } from '../utils/time.ts';

class SqlJsPreparedStatement implements D1PreparedStatementLike {
  private query: string;
  private params: unknown[] = [];
  private db: Database;
  private onMutate?: () => void;

  constructor(query: string, db: Database, onMutate?: () => void) {
    this.query = query;
    this.db = db;
    this.onMutate = onMutate;
  }

  bind(...values: unknown[]): D1PreparedStatementLike {
    this.params = values;
    return this;
  }

  async first<T = unknown>(colName?: string): Promise<T | null> {
    const res = await this.all<T>();
    if (!res.results || res.results.length === 0) return null;
    const firstRow = res.results[0] as Record<string, unknown>;
    if (colName && typeof firstRow === 'object') {
      return (firstRow[colName] as T) ?? null;
    }
    return firstRow as T;
  }

  async all<T = unknown>(): Promise<D1Result<T>> {
    try {
      const stmt: Statement = this.db.prepare(this.query);
      if (this.params && this.params.length > 0) {
        stmt.bind(this.params as (number | string | null | Uint8Array)[]);
      }

      const results: T[] = [];
      while (stmt.step()) {
        results.push(stmt.getAsObject() as unknown as T);
      }
      stmt.free();

      return {
        results,
        success: true,
      };
    } catch (err: unknown) {
      const errorMsg = err instanceof Error ? err.message : String(err);
      console.error('SQL Query Error:', this.query, this.params, errorMsg);
      throw err;
    }
  }

  async run<T = unknown>(): Promise<D1Result<T>> {
    try {
      this.db.run(this.query, this.params as (number | string | null | Uint8Array)[]);
      if (this.onMutate) {
        this.onMutate();
      }
      return {
        success: true,
        meta: { changes: this.db.getRowsModified() },
      };
    } catch (err: unknown) {
      // Cloudflare D1 rejects failed statements. Silently returning success:false
      // here let route handlers report success after a failed database mutation.
      console.error('SQL Run Error:', this.query, this.params, err);
      throw err;
    }
  }

  async raw<T = unknown>(): Promise<T[]> {
    const res = await this.all<T>();
    return res.results || [];
  }
}

export class NodeD1Database implements D1DatabaseLike {
  private db: Database;
  private filePath: string;
  private saveTimeout: NodeJS.Timeout | null = null;

  constructor(db: Database, filePath: string) {
    this.db = db;
    this.filePath = filePath;
  }

  saveToFile(): void {
    if (this.saveTimeout) clearTimeout(this.saveTimeout);
    this.saveTimeout = null;
    try {
      const data = this.db.export();
      const buffer = Buffer.from(data);
      fs.mkdirSync(path.dirname(this.filePath), { recursive: true });
      fs.writeFileSync(this.filePath, buffer);
    } catch (e) {
      console.error('Failed to persist database to disk:', e);
      throw e;
    }
  }

  private scheduleSave() {
    if (this.saveTimeout) clearTimeout(this.saveTimeout);
    this.saveTimeout = setTimeout(() => { try { this.saveToFile(); } catch { /* error already logged by saveToFile */ } }, 200);
  }

  prepare(query: string): D1PreparedStatementLike {
    return new SqlJsPreparedStatement(query, this.db, () => this.scheduleSave());
  }

  async batch<T = unknown>(statements: D1PreparedStatementLike[]): Promise<D1Result<T>[]> {
    // Emulate Cloudflare D1 batch atomicity for campus-wide campaign creation.
    this.db.run('BEGIN TRANSACTION');
    try {
      const results: D1Result<T>[] = [];
      for (const stmt of statements) results.push(await stmt.run<T>());
      this.db.run('COMMIT');
      this.scheduleSave();
      return results;
    } catch (e) {
      this.db.run('ROLLBACK');
      throw e;
    }
  }

  async exec(query: string): Promise<{ count: number; duration: number }> {
    const start = Date.now();
    this.db.exec(query);
    this.scheduleSave();
    return { count: 1, duration: Date.now() - start };
  }
}

let dbInstance: NodeD1Database | null = null;

function applyLocalMigration(db: Database, migrationPath: string): void {
  if (!fs.existsSync(migrationPath)) throw new Error(`Required local migration is missing: ${migrationPath}`);
  db.run('BEGIN TRANSACTION');
  try {
    db.exec(fs.readFileSync(migrationPath, 'utf8'));
    db.run('COMMIT');
  } catch (error) {
    try { db.run('ROLLBACK'); } catch { /* preserve the original migration error */ }
    throw error;
  }
}

function hasLocalMigrationMarker(db: Database, tableName: string): boolean {
  // Marker names are fixed by this source file, never supplied by a request.
  const result = db.exec(`SELECT id FROM ${tableName} WHERE id=1`);
  return Boolean(result[0]?.values.length);
}

export async function getOrCreateNodeD1Database(): Promise<NodeD1Database> {
  if (dbInstance) return dbInstance;

  const SQL = await initSqlJs();
  const dataDir = path.resolve('data');
  if (!fs.existsSync(dataDir)) {
    fs.mkdirSync(dataDir, { recursive: true });
  }

  const dbPath = path.join(dataDir, 'boss.sqlite');
  let db: Database;

  if (fs.existsSync(dbPath)) {
    try {
      const fileBuffer = fs.readFileSync(dbPath);
      db = new SQL.Database(fileBuffer);
    } catch {
      db = new SQL.Database();
    }
  } else {
    db = new SQL.Database();
  }

  const nodeDb = new NodeD1Database(db, dbPath);

  // Apply migrations
  const migrationFile = path.resolve('migrations/0001_initial.sql');
  if (fs.existsSync(migrationFile)) {
    const migrationSql = fs.readFileSync(migrationFile, 'utf8');
    db.exec(migrationSql);
  }

  // Apply the optional account-security migration only once for local development.
  const colNames = db.exec('PRAGMA table_info(sessions)');
  const hasLastActivity = colNames[0]?.values.some(v => v[1] === 'last_activity_at');
  if (!hasLastActivity) {
    const securityMigration = path.resolve('migrations/0002_account_security.sql');
    if (fs.existsSync(securityMigration)) {
      db.exec(fs.readFileSync(securityMigration, 'utf8'));
    }
  }

  // Apply holiday-range migration to existing local SQLite databases without wiping users.
  const holidayColumns = db.exec('PRAGMA table_info(holidays)');
  const hasHolidayEndDate = holidayColumns[0]?.values.some(v => v[1] === 'end_date');
  if (!hasHolidayEndDate) {
    const holidayMigration = path.resolve('migrations/0003_holiday_date_ranges.sql');
    if (fs.existsSync(holidayMigration)) db.exec(fs.readFileSync(holidayMigration, 'utf8'));
  }

  // Separate campus ambassador tables (safe on existing office databases).
  const hasAmbassadorTables = db.exec("SELECT name FROM sqlite_master WHERE type='table' AND name='amb_module_settings'");
  if (!hasAmbassadorTables[0]?.values.length) {
    const ambassadorMigration = path.resolve('migrations/0004_campus_ambassadors.sql');
    if (fs.existsSync(ambassadorMigration)) db.exec(fs.readFileSync(ambassadorMigration, 'utf8'));
  }

  // AGN notifications v3 (additive, isolated tables).
  const hasNotificationTables = db.exec("SELECT name FROM sqlite_master WHERE type='table' AND name='amb_notification_preferences'");
  if (!hasNotificationTables[0]?.values.length) {
    const notificationMigration = path.resolve('migrations/0005_ambassador_notifications.sql');
    if (fs.existsSync(notificationMigration)) db.exec(fs.readFileSync(notificationMigration, 'utf8'));
  }

  // Security and non-monetary recognition tables v5; keep local emulator in sync with remote D1.
  const hasSecurityTables = db.exec("SELECT name FROM sqlite_master WHERE type='table' AND name='office_login_attempts'");
  if (!hasSecurityTables[0]?.values.length) {
    const hardeningMigration = path.resolve('migrations/0006_boss_security_hardening.sql');
    if (fs.existsSync(hardeningMigration)) db.exec(fs.readFileSync(hardeningMigration, 'utf8'));
  }

  // CRM v6 additive tables — same schema locally and on production D1.
  const crmTables = db.exec("SELECT name FROM sqlite_master WHERE type='table' AND name='crm_leads'");
  if (!crmTables[0]?.values.length) {
    const crmMigration = path.resolve('migrations/0007_crm_leads_commission.sql');
    if (fs.existsSync(crmMigration)) db.exec(fs.readFileSync(crmMigration,'utf8'));
  }

  // CRM v7: additive student profiles and application cases.
  const hasCrmCases = db.exec("SELECT name FROM sqlite_master WHERE type='table' AND name='crm_applications'");
  if (!hasCrmCases[0]?.values.length) {
    const casesMigration = path.resolve('migrations/0008_crm_cases_workflow.sql');
    if (fs.existsSync(casesMigration)) db.exec(fs.readFileSync(casesMigration,'utf8'));
  }

  // CRM v7.1: preserve existing data; apply the optional additive import/outcome upgrade.
  const columns = db.exec("PRAGMA table_info(crm_lead_followups)");
  const hasOutcome = columns[0]?.values.some((r: unknown[]) => r[1] === 'contact_outcome');
  if (!hasOutcome) {
    const file = path.resolve('migrations/0009_crm_smart_followups_import.sql');
    if (fs.existsSync(file)) db.exec(fs.readFileSync(file, 'utf8'));
  }

  // Additive workforce and CRM upgrades. Each migration is applied in a
  // transaction and records a completion marker only after every statement
  // succeeds, so a failed local startup cannot leave a half-applied schema.
  const additiveMigrations: Array<[string,string]> = [
    ['workforce_integrity_migration_marker','0010_workforce_integrity.sql'],
    ['crm_shared_family_contacts_migration_marker','0011_crm_shared_family_contacts.sql'],
    ['crm_stage_migration_marker','0012_crm_pipeline_stages.sql'],
    ['crm_consent_migration_marker','0013_crm_consent_evidence.sql'],
    ['leave_calculation_snapshot_marker','0014_leave_calculation_snapshot.sql'],
    ['overtime_approval_migration_marker','0015_overtime_approval.sql'],
    ['legacy_leave_reconciliation_marker','0016_legacy_leave_reconciliation.sql'],
    ['standard_leave_categories_migration_marker','0017_standardize_default_leave_categories.sql'],
    ['leave_remote_conflicts_migration_marker','0018_leave_remote_conflicts.sql'],
    ['persistent_employee_leave_entitlements_migration_marker','0019_persistent_employee_leave_entitlements.sql'],
    ['half_day_leave_attendance_migration_marker','0020_half_day_leave_attendance.sql'],
  ];
  for (const [marker,file] of additiveMigrations) {
    const markerTable=db.exec(`SELECT name FROM sqlite_master WHERE type='table' AND name='${marker}'`);
    if(!markerTable[0]?.values.length) applyLocalMigration(db,path.resolve('migrations',file));
    else if(!hasLocalMigrationMarker(db,marker)) throw new Error(`Local migration marker ${marker} is incomplete.`);
  }

  // 0021 predates the local marker convention. Its pool table is the
  // existence guard, and the migration runs transactionally before 0022.
  const poolExists=db.exec("SELECT name FROM sqlite_master WHERE type='table' AND name='employee_annual_leave_pools'");
  if(!poolExists[0]?.values.length)applyLocalMigration(db,path.resolve('migrations/0021_employee_annual_leave_pool.sql'));
  const pushMarker='boss_background_notifications_migration_marker';
  const pushExists=db.exec(`SELECT name FROM sqlite_master WHERE type='table' AND name='${pushMarker}'`);
  if(!pushExists[0]?.values.length)applyLocalMigration(db,path.resolve('migrations/0022_boss_background_notifications.sql'));
  else if(!hasLocalMigrationMarker(db,pushMarker))throw new Error('Local notification migration is incomplete.');

  // Seed default data if users table is empty
  await seedInitialData(nodeDb);

  dbInstance = nodeDb;
  return nodeDb;
}

async function seedInitialData(db: D1DatabaseLike) {
  const existingUser = await db.prepare('SELECT id FROM users LIMIT 1').first();
  if (existingUser) {
    return; // Already seeded
  }

  console.log('[Boss] Seeding initial database records...');

  // 1. Office Settings
  await db
    .prepare(
      `INSERT OR REPLACE INTO office_settings (
        id, company_name, office_name, office_latitude, office_longitude,
        permitted_radius_meters, max_gps_accuracy_meters, work_start_time,
        work_end_time, scheduled_duration_minutes, grace_period_minutes,
        weekly_holidays, timezone, overtime_policy, half_day_hours
      ) VALUES (
        'default', 'Boss Technologies Ltd', 'Dhaka Headquarters — Gulshan 2',
        23.7925, 90.4078, 300, 100, '11:00', '19:00', 480, 15,
        '["Friday","Saturday"]', 'Asia/Dhaka', 'approval_required', 4.0
      )`
    )
    .run();

  // 2. Leave Categories
  const leaveCategories = [
    { id: 'cat_casual', name: 'Casual Leave', days: 10, paid: 1, color: '#0d9488' },
    { id: 'cat_sick', name: 'Sick Leave', days: 10, paid: 1, color: '#7c3aed' },
    { id: 'cat_annual', name: 'Annual Leave', days: 14, paid: 1, color: '#2563eb' },
    { id: 'cat_emergency', name: 'Emergency Leave', days: 5, paid: 1, color: '#ea580c' },
    { id: 'cat_unpaid', name: 'Unpaid Leave', days: 0, paid: 0, color: '#64748b' },
  ];

  for (const cat of leaveCategories) {
    await db
      .prepare(
        `INSERT OR IGNORE INTO leave_categories (id, name, default_days_per_year, paid, color, requires_balance)
         VALUES (?, ?, ?, ?, ?, ?)`
      )
      .bind(cat.id, cat.name, cat.days, cat.paid, cat.color, cat.paid ? 1 : 0)
      .run();
  }

  // 3. Default Users (Pass: "Password@123")
  const defaultPasswordHash = await hashPassword('Password@123');

  const users = [
    {
      id: 'usr_001',
      employee_id: 'EMP001',
      name: 'Md. Rafiqul Islam',
      email: 'admin@boss.internal',
      phone: '+880 1711-000001',
      role: 'super_admin',
      team: 'Executive Leadership',
      designation: 'Chief Operations Officer',
      manager_id: null,
      status: 'active',
      joining_date: '2023-01-01',
    },
    {
      id: 'usr_002',
      employee_id: 'EMP002',
      name: 'Nusrat Jahan',
      email: 'hr@boss.internal',
      phone: '+880 1711-000002',
      role: 'hr_admin',
      team: 'Human Resources',
      designation: 'Senior HR Manager',
      manager_id: 'usr_001',
      status: 'active',
      joining_date: '2023-03-15',
    },
    {
      id: 'usr_003',
      employee_id: 'EMP003',
      name: 'Tanvir Ahmed',
      email: 'manager@boss.internal',
      phone: '+880 1711-000003',
      role: 'team_manager',
      team: 'Software Engineering',
      designation: 'Engineering Lead',
      manager_id: 'usr_001',
      status: 'active',
      joining_date: '2023-06-01',
    },
    {
      id: 'usr_004',
      employee_id: 'EMP004',
      name: 'Farhan Kabir',
      email: 'farhan@boss.internal',
      phone: '+880 1711-000004',
      role: 'employee',
      team: 'Software Engineering',
      designation: 'Frontend Developer',
      manager_id: 'usr_003',
      status: 'active',
      joining_date: '2024-01-10',
    },
    {
      id: 'usr_005',
      employee_id: 'EMP005',
      name: 'Sabrina Yasmin',
      email: 'sabrina@boss.internal',
      phone: '+880 1711-000005',
      role: 'employee',
      team: 'Product & Design',
      designation: 'UI/UX Designer',
      manager_id: 'usr_003',
      status: 'active',
      joining_date: '2024-02-01',
    },
  ];

  const currentYear = Number(getDhakaDateString().slice(0, 4));

  for (const u of users) {
    await db
      .prepare(
        `INSERT INTO users (
          id, employee_id, name, email, phone, role, team,
          designation, manager_id, status, joining_date, password_hash
        ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`
      )
      .bind(
        u.id,
        u.employee_id,
        u.name,
        u.email,
        u.phone,
        u.role,
        u.team,
        u.designation,
        u.manager_id,
        u.status,
        u.joining_date,
        defaultPasswordHash
      )
      .run();

    // Assign initial leave balances for 2026
    for (const cat of leaveCategories) {
      await db
        .prepare(
          `INSERT OR IGNORE INTO leave_balances (id, user_id, category_id, year, allocated_days, used_days, pending_days)
           VALUES (?, ?, ?, ?, ?, 0, 0)`
        )
        .bind(`bal_${u.id}_${cat.id}_${currentYear}`, u.id, cat.id, currentYear, cat.days)
        .run();
      await db.prepare(`INSERT OR IGNORE INTO leave_transactions
        (id,user_id,category_id,year,transaction_type,days_delta,reference_id,reason,created_by,created_at)
        VALUES(?,?,?,?, 'allocation', ?, ?, 'Initial demo entitlement', 'system', ?)`)
        .bind(`ltx_seed_${u.id}_${cat.id}_${currentYear}`,u.id,cat.id,currentYear,cat.days,`seed:${currentYear}`,Date.now()).run();
    }
  }

  // 4. Bangladesh Public & National Holidays (2026)
  const holidays = [
    { id: 'hol_01', name: 'International Mother Language Day (Shaheed Dibosh)', date: '2026-02-21', desc: 'National Holiday' },
    { id: 'hol_02', name: 'Independence & National Day', date: '2026-03-26', desc: 'National Holiday' },
    { id: 'hol_03', name: 'Eid-ul-Fitr (Day 1)', date: '2026-03-20', desc: 'Islamic Holiday' },
    { id: 'hol_04', name: 'Eid-ul-Fitr (Day 2)', date: '2026-03-21', desc: 'Islamic Holiday' },
    { id: 'hol_05', name: 'Pohela Boishakh (Bengali New Year)', date: '2026-04-14', desc: 'Traditional Cultural Festival' },
    { id: 'hol_06', name: 'May Day (Labor Day)', date: '2026-05-01', desc: 'International Workers Day' },
    { id: 'hol_07', name: 'Eid-ul-Adha (Day 1)', date: '2026-05-27', desc: 'Islamic Holiday' },
    { id: 'hol_08', name: 'Eid-ul-Adha (Day 2)', date: '2026-05-28', desc: 'Islamic Holiday' },
    { id: 'hol_09', name: 'Ashura', date: '2026-06-26', desc: 'Religious Holiday' },
    { id: 'hol_10', name: 'National Mourning Day', date: '2026-08-15', desc: 'National Observance' },
    { id: 'hol_11', name: 'Durga Puja (Bijoya Dashami)', date: '2026-10-21', desc: 'Hindu Festival' },
    { id: 'hol_12', name: 'Victory Day (Bijoy Dibosh)', date: '2026-12-16', desc: 'National Holiday' },
    { id: 'hol_13', name: 'Christmas Day', date: '2026-12-25', desc: 'Christian Holiday' },
  ];

  for (const h of holidays) {
    await db
      .prepare(
        `INSERT OR IGNORE INTO holidays (id, name, date, is_full_day, applicable_office, description)
         VALUES (?, ?, ?, 1, 'all', ?)`
      )
      .bind(h.id, h.name, h.date, h.desc)
      .run();
  }

  console.log('[Boss] Seeding completed successfully!');
}
