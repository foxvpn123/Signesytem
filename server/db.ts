import Database from 'better-sqlite3';
import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';

export interface SignatureBoxConfig {
  normX: number;
  normY: number;
  normWidth: number;
  normHeight: number;
}

export interface PdfTemplateRecord {
  template_id: string;
  name: string;
  version: number;
  file_path: string;
  checksum_sha256: string;
  page_width: number;
  page_height: number;
  rotation: number;
  principal_box_json: string;
  spouse_box_json: string;
  is_active: number;
  updated_by: string | null;
  created_at: string;
}

export interface SystemSettingsRecord {
  setting_id: string;
  production_signing_enabled: number;
  token_expiry_hours: number;
  data_retention_days: number;
  agent_code_patterns_json: string;
  require_admin_mfa_notice: number;
  updated_by: string | null;
  updated_at: string;
}

export const DEFAULT_AGENT_CODE_PATTERNS = [
  '^AGL/[A-Z]/[0-9]{3,8}$',
  '^AGL/[A-Z0-9]{1,6}(/[0-9]{2,8})?$',
  '^JLI/[A-Z0-9]{2,8}/[0-9]{2,8}$',
  '^[A-Z]{2,6}/[A-Z0-9]{1,6}(/[A-Z0-9]{1,8})?$',
];

export const DEFAULT_PRINCIPAL_BOX: SignatureBoxConfig = {
  normX: 0.1274,
  normY: 0.794,
  normWidth: 0.2371,
  normHeight: 0.048,
};

export const DEFAULT_SPOUSE_BOX: SignatureBoxConfig = {
  normX: 0.6895,
  normY: 0.794,
  normWidth: 0.1927,
  normHeight: 0.048,
};

export function getStorageRoot(): string {
  return process.env.SIGNFLOW_STORAGE_DIR
    ? path.resolve(process.env.SIGNFLOW_STORAGE_DIR)
    : path.resolve(process.cwd(), 'storage');
}

export function getPrivateDir(subDir: 'templates' | 'signatures' | 'generated'): string {
  const dir = path.join(getStorageRoot(), 'private', subDir);
  fs.mkdirSync(dir, { recursive: true });
  return dir;
}

export function sha256Buffer(buf: Buffer): string {
  return crypto.createHash('sha256').update(buf).digest('hex');
}

export function sha256Text(val: string): string {
  return crypto.createHash('sha256').update(val, 'utf8').digest('hex');
}

export function normalizeAgentCode(raw: string): string {
  return raw.trim().toUpperCase().replace(/\s+/g, '');
}

export function validateAgentCodeAgainstRules(code: string, patternsJson: string): boolean {
  const normalized = normalizeAgentCode(code);
  if (normalized.length < 3 || normalized.length > 40) return false;
  let patterns: string[] = DEFAULT_AGENT_CODE_PATTERNS;
  try {
    const parsed = JSON.parse(patternsJson);
    if (Array.isArray(parsed) && parsed.length > 0) {
      patterns = parsed.filter((p): p is string => typeof p === 'string');
    }
  } catch {
    patterns = DEFAULT_AGENT_CODE_PATTERNS;
  }
  return patterns.some((pattern) => {
    try {
      return new RegExp(pattern).test(normalized);
    } catch {
      return false;
    }
  });
}

let dbInstance: Database.Database | null = null;
let currentDbPath: string | null = null;

export function getDb(): Database.Database {
  const targetDbPath = process.env.SIGNFLOW_DB_PATH
    ? path.resolve(process.env.SIGNFLOW_DB_PATH)
    : path.join(getStorageRoot(), 'signflow.db');

  if (dbInstance && currentDbPath === targetDbPath) {
    return dbInstance;
  }
  if (dbInstance) {
    dbInstance.close();
  }

  fs.mkdirSync(path.dirname(targetDbPath), { recursive: true });
  getPrivateDir('templates');
  getPrivateDir('signatures');
  getPrivateDir('generated');

  const db = new Database(targetDbPath);
  db.pragma('journal_mode = WAL');
  db.pragma('foreign_keys = ON');

  db.exec(`
    CREATE TABLE IF NOT EXISTS users (
      uid TEXT PRIMARY KEY,
      email TEXT NOT NULL UNIQUE,
      full_name TEXT NOT NULL,
      role TEXT NOT NULL CHECK(role IN ('admin', 'agent')),
      status TEXT NOT NULL CHECK(status IN ('pending_approval', 'active', 'rejected', 'suspended')),
      email_verified INTEGER NOT NULL DEFAULT 0,
      created_at TEXT NOT NULL,
      updated_at TEXT NOT NULL
    );

    CREATE TABLE IF NOT EXISTS agents (
      uid TEXT PRIMARY KEY,
      full_name TEXT NOT NULL,
      agent_code TEXT NOT NULL,
      agent_code_normalized TEXT NOT NULL UNIQUE,
      email TEXT NOT NULL UNIQUE,
      mobile TEXT NOT NULL,
      status TEXT NOT NULL CHECK(status IN ('pending_approval', 'active', 'rejected', 'suspended')),
      reviewed_by TEXT,
      reviewed_at TEXT,
      rejection_reason TEXT,
      created_at TEXT NOT NULL,
      updated_at TEXT NOT NULL
    );

    CREATE TABLE IF NOT EXISTS pdf_templates (
      template_id TEXT PRIMARY KEY,
      name TEXT NOT NULL,
      version INTEGER NOT NULL,
      file_path TEXT NOT NULL,
      checksum_sha256 TEXT NOT NULL,
      page_width REAL NOT NULL,
      page_height REAL NOT NULL,
      rotation INTEGER NOT NULL DEFAULT 0,
      principal_box_json TEXT NOT NULL,
      spouse_box_json TEXT NOT NULL,
      is_active INTEGER NOT NULL DEFAULT 0,
      updated_by TEXT,
      created_at TEXT NOT NULL
    );

    CREATE TABLE IF NOT EXISTS signature_requests (
      request_id TEXT PRIMARY KEY,
      agent_uid TEXT NOT NULL,
      agent_code TEXT NOT NULL,
      customer_name TEXT NOT NULL,
      signature_mode TEXT NOT NULL CHECK(signature_mode IN ('principal_only', 'principal_and_spouse')),
      status TEXT NOT NULL CHECK(status IN ('pending', 'partially_signed', 'signatures_collected', 'ready_for_review', 'completed', 'expired', 'revoked')),
      is_test_request INTEGER NOT NULL DEFAULT 0,
      template_id TEXT NOT NULL,
      template_version INTEGER NOT NULL,
      replaces_request_id TEXT,
      replaced_by_request_id TEXT,
      expires_at TEXT NOT NULL,
      created_at TEXT NOT NULL,
      updated_at TEXT NOT NULL
    );

    CREATE TABLE IF NOT EXISTS signer_assignments (
      assignment_id TEXT PRIMARY KEY,
      request_id TEXT NOT NULL REFERENCES signature_requests(request_id),
      agent_uid TEXT NOT NULL,
      role TEXT NOT NULL CHECK(role IN ('principal', 'spouse')),
      status TEXT NOT NULL CHECK(status IN ('pending', 'signed', 'expired', 'revoked')),
      signed_at TEXT,
      created_at TEXT NOT NULL
    );

    CREATE TABLE IF NOT EXISTS signing_tokens (
      token_id TEXT PRIMARY KEY,
      token_hash TEXT NOT NULL UNIQUE,
      request_id TEXT NOT NULL REFERENCES signature_requests(request_id),
      assignment_id TEXT NOT NULL REFERENCES signer_assignments(assignment_id),
      role TEXT NOT NULL CHECK(role IN ('principal', 'spouse')),
      status TEXT NOT NULL CHECK(status IN ('active', 'used', 'revoked', 'expired')),
      expires_at TEXT NOT NULL,
      used_at TEXT,
      revoked_at TEXT,
      created_at TEXT NOT NULL
    );

    CREATE TABLE IF NOT EXISTS signature_submissions (
      submission_id TEXT PRIMARY KEY,
      request_id TEXT NOT NULL REFERENCES signature_requests(request_id),
      assignment_id TEXT NOT NULL UNIQUE REFERENCES signer_assignments(assignment_id),
      agent_uid TEXT NOT NULL,
      role TEXT NOT NULL CHECK(role IN ('principal', 'spouse')),
      file_path TEXT NOT NULL,
      checksum_sha256 TEXT NOT NULL,
      consent_accepted INTEGER NOT NULL CHECK(consent_accepted = 1),
      identity_method TEXT NOT NULL,
      language TEXT NOT NULL CHECK(language IN ('en', 'si', 'ta')),
      template_version INTEGER NOT NULL,
      signer_ip_hash TEXT,
      user_agent TEXT,
      submitted_at TEXT NOT NULL
    );

    CREATE TABLE IF NOT EXISTS generated_documents (
      document_id TEXT PRIMARY KEY,
      request_id TEXT NOT NULL REFERENCES signature_requests(request_id),
      agent_uid TEXT NOT NULL,
      template_id TEXT NOT NULL,
      template_version INTEGER NOT NULL,
      file_path TEXT NOT NULL,
      checksum_sha256 TEXT NOT NULL,
      filename TEXT NOT NULL,
      generated_at TEXT NOT NULL
    );

    CREATE TABLE IF NOT EXISTS audit_events (
      event_id TEXT PRIMARY KEY,
      actor_uid TEXT,
      actor_role TEXT NOT NULL CHECK(actor_role IN ('admin', 'agent', 'signer', 'system')),
      action TEXT NOT NULL,
      target_type TEXT NOT NULL,
      target_id TEXT NOT NULL,
      details_json TEXT,
      created_at TEXT NOT NULL
    );

    CREATE TABLE IF NOT EXISTS system_settings (
      setting_id TEXT PRIMARY KEY,
      production_signing_enabled INTEGER NOT NULL DEFAULT 0,
      token_expiry_hours INTEGER NOT NULL DEFAULT 24,
      data_retention_days INTEGER NOT NULL DEFAULT 365,
      agent_code_patterns_json TEXT NOT NULL,
      require_admin_mfa_notice INTEGER NOT NULL DEFAULT 1,
      updated_by TEXT,
      updated_at TEXT NOT NULL
    );

    CREATE INDEX IF NOT EXISTS idx_requests_agent ON signature_requests(agent_uid, created_at DESC);
    CREATE INDEX IF NOT EXISTS idx_assignments_req ON signer_assignments(request_id);
    CREATE INDEX IF NOT EXISTS idx_tokens_hash ON signing_tokens(token_hash);
    CREATE INDEX IF NOT EXISTS idx_docs_req ON generated_documents(request_id);
    CREATE INDEX IF NOT EXISTS idx_audit_created ON audit_events(created_at DESC);
  `);

  const reqColumns = db
    .prepare("PRAGMA table_info('signature_requests')")
    .all() as Array<{ name: string; notnull: number }>;
  if (reqColumns.some((col) => col.name === 'verification_code_hash')) {
    db.exec('ALTER TABLE signature_requests DROP COLUMN verification_code_hash');
  }

  bootstrapDefaults(db);
  dbInstance = db;
  currentDbPath = targetDbPath;
  return db;
}

export function resetDbForTesting(): void {
  if (dbInstance) {
    dbInstance.close();
    dbInstance = null;
    currentDbPath = null;
  }
}

function bootstrapDefaults(db: Database.Database): void {
  const now = new Date().toISOString();

  const existingSettings = db
    .prepare('SELECT setting_id FROM system_settings WHERE setting_id = ?')
    .get('global');
  if (!existingSettings) {
    db.prepare(
      `INSERT INTO system_settings (
        setting_id, production_signing_enabled, token_expiry_hours,
        data_retention_days, agent_code_patterns_json, require_admin_mfa_notice,
        updated_by, updated_at
      ) VALUES (?, 0, 24, 365, ?, 1, ?, ?)`
    ).run(
      'global',
      JSON.stringify(DEFAULT_AGENT_CODE_PATTERNS),
      'system_bootstrap',
      now
    );
  }

  const existingTemplate = db
    .prepare('SELECT template_id FROM pdf_templates WHERE is_active = 1 LIMIT 1')
    .get();
  if (!existingTemplate) {
    const sourcePdfPath = process.env.SIGNFLOW_SOURCE_PDF
      ? path.resolve(process.env.SIGNFLOW_SOURCE_PDF)
      : path.resolve(process.cwd(), 'public', 'assets', 'aistudio', 'Signacher_card__b3f8d379.pdf');

    if (fs.existsSync(sourcePdfPath)) {
      const pdfBytes = fs.readFileSync(sourcePdfPath);
      const checksum = sha256Buffer(pdfBytes);
      const privatePdfPath = path.join(getPrivateDir('templates'), 'tpl_janashakthi_v1.pdf');
      fs.writeFileSync(privatePdfPath, pdfBytes);

      db.prepare(
        `INSERT INTO pdf_templates (
          template_id, name, version, file_path, checksum_sha256,
          page_width, page_height, rotation, principal_box_json, spouse_box_json,
          is_active, updated_by, created_at
        ) VALUES (?, ?, 1, ?, ?, 595.28, 841.89, 0, ?, ?, 1, ?, ?)`
      ).run(
        'tpl_janashakthi_v1',
        'Janashakthi Official Signature Card (Signacher card .pdf)',
        'tpl_janashakthi_v1.pdf',
        checksum,
        JSON.stringify(DEFAULT_PRINCIPAL_BOX),
        JSON.stringify(DEFAULT_SPOUSE_BOX),
        'system_bootstrap',
        now
      );

      db.prepare(
        `INSERT INTO audit_events (event_id, actor_uid, actor_role, action, target_type, target_id, details_json, created_at)
         VALUES (?, ?, 'system', 'TEMPLATE_BOOTSTRAPPED', 'pdf_template', 'tpl_janashakthi_v1', ?, ?)`
      ).run(
        `evt_${crypto.randomUUID().replace(/-/g, '')}`,
        'system',
        JSON.stringify({ checksum, version: 1 }),
        now
      );
    }
  }
}

export function recordAuditEvent(params: {
  actorUid?: string | null;
  actorRole: 'admin' | 'agent' | 'signer' | 'system';
  action: string;
  targetType: string;
  targetId: string;
  details?: Record<string, unknown>;
}): void {
  const db = getDb();
  const eventId = `evt_${crypto.randomUUID().replace(/-/g, '')}`;
  db.prepare(
    `INSERT INTO audit_events (event_id, actor_uid, actor_role, action, target_type, target_id, details_json, created_at)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?)`
  ).run(
    eventId,
    params.actorUid ?? null,
    params.actorRole,
    params.action,
    params.targetType,
    params.targetId,
    params.details ? JSON.stringify(params.details) : null,
    new Date().toISOString()
  );
}
