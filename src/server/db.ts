import fs from 'node:fs';
import path from 'node:path';
import Database from 'better-sqlite3';

export type Db = Database.Database;

const SCHEMA = `
CREATE TABLE IF NOT EXISTS users (
  id TEXT PRIMARY KEY,
  username TEXT NOT NULL UNIQUE COLLATE NOCASE,
  password_hash TEXT NOT NULL,
  totp_secret_ct TEXT,
  totp_secret_iv TEXT,
  totp_secret_tag TEXT,
  totp_enabled INTEGER NOT NULL DEFAULT 0,
  totp_last_step INTEGER NOT NULL DEFAULT 0,
  created_at INTEGER NOT NULL,
  password_changed_at INTEGER NOT NULL
);

CREATE TABLE IF NOT EXISTS recovery_codes (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  user_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  code_hash TEXT NOT NULL,
  used_at INTEGER
);

CREATE TABLE IF NOT EXISTS sessions (
  token_hash TEXT PRIMARY KEY,
  user_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  csrf_token TEXT NOT NULL,
  created_at INTEGER NOT NULL,
  last_seen_at INTEGER NOT NULL,
  expires_at INTEGER NOT NULL,
  ip TEXT,
  user_agent TEXT
);
CREATE INDEX IF NOT EXISTS idx_sessions_user ON sessions(user_id);

CREATE TABLE IF NOT EXISTS mfa_challenges (
  token_hash TEXT PRIMARY KEY,
  user_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  purpose TEXT NOT NULL,
  created_at INTEGER NOT NULL,
  expires_at INTEGER NOT NULL,
  attempts INTEGER NOT NULL DEFAULT 0,
  consumed_at INTEGER
);
CREATE INDEX IF NOT EXISTS idx_challenges_user ON mfa_challenges(user_id);

CREATE TABLE IF NOT EXISTS integrations (
  id TEXT PRIMARY KEY,
  name TEXT NOT NULL UNIQUE,
  token_ct TEXT NOT NULL,
  token_iv TEXT NOT NULL,
  token_tag TEXT NOT NULL,
  token_last4 TEXT NOT NULL,
  created_at INTEGER NOT NULL,
  updated_at INTEGER NOT NULL
);

CREATE TABLE IF NOT EXISTS targets (
  id TEXT PRIMARY KEY,
  name TEXT NOT NULL,
  integration_id TEXT NOT NULL REFERENCES integrations(id) ON DELETE RESTRICT,
  zone_id TEXT NOT NULL,
  zone_name TEXT,
  record_id TEXT NOT NULL,
  record_name TEXT NOT NULL,
  record_type TEXT NOT NULL,
  timezone TEXT NOT NULL,
  default_value TEXT NOT NULL,
  ttl INTEGER NOT NULL DEFAULT 60,
  proxied INTEGER NOT NULL DEFAULT 0,
  enabled INTEGER NOT NULL DEFAULT 1,
  last_value TEXT,
  last_checked_at INTEGER,
  last_applied_at INTEGER,
  last_error TEXT,
  failure_count INTEGER NOT NULL DEFAULT 0,
  next_retry_at INTEGER NOT NULL DEFAULT 0,
  created_at INTEGER NOT NULL,
  updated_at INTEGER NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_targets_integration ON targets(integration_id);

CREATE TABLE IF NOT EXISTS rules (
  id TEXT PRIMARY KEY,
  target_id TEXT NOT NULL REFERENCES targets(id) ON DELETE CASCADE,
  label TEXT NOT NULL DEFAULT '',
  value TEXT NOT NULL,
  start_minutes INTEGER NOT NULL,
  end_minutes INTEGER NOT NULL,
  weekdays INTEGER NOT NULL,
  enabled INTEGER NOT NULL DEFAULT 1,
  sort_order INTEGER NOT NULL DEFAULT 0,
  created_at INTEGER NOT NULL,
  updated_at INTEGER NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_rules_target ON rules(target_id, sort_order);

CREATE TABLE IF NOT EXISTS settings (
  key TEXT PRIMARY KEY,
  value TEXT NOT NULL
);

CREATE TABLE IF NOT EXISTS audit_logs (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  ts INTEGER NOT NULL,
  actor TEXT NOT NULL,
  action TEXT NOT NULL,
  resource_type TEXT,
  resource_id TEXT,
  summary TEXT NOT NULL,
  metadata TEXT,
  ip TEXT
);
CREATE INDEX IF NOT EXISTS idx_audit_ts ON audit_logs(ts DESC);
CREATE INDEX IF NOT EXISTS idx_audit_action_ts ON audit_logs(action, ts DESC);

CREATE TABLE IF NOT EXISTS bark_config (
  id INTEGER PRIMARY KEY CHECK (id = 1),
  enabled INTEGER NOT NULL DEFAULT 0,
  server_url TEXT NOT NULL,
  device_key_ct TEXT NOT NULL,
  device_key_iv TEXT NOT NULL,
  device_key_tag TEXT NOT NULL,
  device_key_last4 TEXT NOT NULL,
  group_name TEXT NOT NULL DEFAULT 'TempoDNS',
  level TEXT NOT NULL DEFAULT 'active',
  success_level TEXT NOT NULL DEFAULT 'active',
  failure_level TEXT NOT NULL DEFAULT 'timeSensitive',
  updated_at INTEGER NOT NULL
);

CREATE TABLE IF NOT EXISTS switch_logs (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  target_id TEXT NOT NULL,
  target_name TEXT NOT NULL,
  record_name TEXT NOT NULL,
  record_type TEXT NOT NULL,
  proxied INTEGER NOT NULL DEFAULT 0,
  trigger TEXT NOT NULL,
  previous_value TEXT,
  desired_value TEXT NOT NULL,
  final_value TEXT,
  update_status TEXT NOT NULL,
  error_message TEXT,
  created_at INTEGER NOT NULL,
  verify_status TEXT NOT NULL DEFAULT 'skipped',
  verify_due_at INTEGER,
  verified_at INTEGER,
  verify_detail TEXT,
  bark_status TEXT,
  bark_error TEXT,
  updated_at INTEGER NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_switch_logs_created ON switch_logs(created_at DESC, id DESC);
CREATE INDEX IF NOT EXISTS idx_switch_logs_target ON switch_logs(target_id, created_at DESC);
CREATE INDEX IF NOT EXISTS idx_switch_logs_verify ON switch_logs(verify_status, verify_due_at);
`;

function migrateBarkConfigLevels(db: Db): void {
  const columns = db.prepare('PRAGMA table_info(bark_config)').all() as Array<{ name: string }>;
  const names = new Set(columns.map((column) => column.name));
  if (!names.has('success_level')) {
    db.exec("ALTER TABLE bark_config ADD COLUMN success_level TEXT NOT NULL DEFAULT 'active'");
  }
  if (!names.has('failure_level')) {
    db.exec("ALTER TABLE bark_config ADD COLUMN failure_level TEXT NOT NULL DEFAULT 'timeSensitive'");
    // One-time carry-over for existing installs: preserve the legacy single level as the failure level.
    db.exec("UPDATE bark_config SET failure_level = level WHERE id = 1");
  }
}

export function openDatabase(dbPath: string, options: { memory?: boolean } = {}): Db {
  const memory = options.memory || dbPath === ':memory:';
  if (!memory) {
    fs.mkdirSync(path.dirname(dbPath), { recursive: true });
    // Ensure the database file is only accessible to the process owner.
    const db = new Database(dbPath);
    db.pragma('journal_mode = WAL');
    db.pragma('synchronous = NORMAL');
    db.pragma('foreign_keys = ON');
    db.pragma('busy_timeout = 5000');
    db.exec(SCHEMA);
    migrateBarkConfigLevels(db);
    try {
      fs.chmodSync(dbPath, 0o600);
    } catch {
      /* best effort on filesystems that do not support chmod */
    }
    return db;
  }
  const db = new Database(':memory:');
  db.pragma('foreign_keys = ON');
  db.exec(SCHEMA);
  migrateBarkConfigLevels(db);
  return db;
}

export function weekdaysToMask(weekdays: readonly number[]): number {
  return weekdays.reduce((mask, day) => mask | (1 << day), 0);
}

export function maskToWeekdays(mask: number): number[] {
  const days: number[] = [];
  for (let day = 0; day < 7; day++) if (mask & (1 << day)) days.push(day);
  return days;
}
