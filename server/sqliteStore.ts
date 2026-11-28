import crypto from 'node:crypto';
import fs from 'node:fs';
import {
  getDb,
  normalizeAgentCode,
  recordAuditEvent as recordSqliteAudit,
  type PdfTemplateRecord,
  type SignatureBoxConfig,
  type SystemSettingsRecord,
} from './db.ts';
import { loadVerifiedTemplateBytes, resolvePrivateFilePath } from './pdf.ts';
import { mergeCompactDefaultsIfLegacy } from './shared.ts';
import type {
  ActorIdentityInput,
  AgentAuthRecord,
  RequestDetailPayload,
  SignFlowHealthStatus,
  SignFlowStore,
  VerifiedActorRecord,
} from './store.ts';

export class SqliteSignFlowStore implements SignFlowStore {
  readonly backendName = 'sqlite' as const;

  async init(): Promise<void> {
    getDb();
  }

  async healthCheck(): Promise<SignFlowHealthStatus> {
    const db = getDb();
    const settings = await this.getSettings();
    const template = await this.getActiveTemplate();
    let templateConfigured = false;
    if (template) {
      try {
        loadVerifiedTemplateBytes(template);
        templateConfigured = true;
      } catch {
        templateConfigured = false;
      }
    }
    const row = db.prepare('SELECT 1 AS ok').get() as { ok: number };
    return {
      ok: row.ok === 1,
      backend: 'sqlite',
      database: row.ok === 1,
      storage: true,
      firebaseAdminConfigured: false,
      templateConfigured,
      productionSigningEnabled: settings.production_signing_enabled === 1,
      activeTemplateVersion: template?.version ?? null,
    };
  }

  async resolveActor(verified: ActorIdentityInput, bootstrapAdminEmail: string): Promise<VerifiedActorRecord> {
    const db = getDb();
    const isBootstrappedAdmin = verified.emailVerified && verified.email === bootstrapAdminEmail;

    const userRow = db
      .prepare('SELECT uid, email, full_name, role, status FROM users WHERE uid = ?')
      .get(verified.uid) as
      | { uid: string; email: string; full_name: string; role: 'admin' | 'agent'; status: VerifiedActorRecord['agentStatus'] }
      | undefined;

    const agentRow = db
      .prepare('SELECT uid, full_name, agent_code, status FROM agents WHERE uid = ?')
      .get(verified.uid) as
      | { uid: string; full_name: string; agent_code: string; status: VerifiedActorRecord['agentStatus'] }
      | undefined;

    const resolvedEmail = (verified.email || userRow?.email || '').toLowerCase();

    if (isBootstrappedAdmin) {
      const now = new Date().toISOString();
      if (!userRow) {
        db.prepare(
          `INSERT INTO users (uid, email, full_name, role, status, email_verified, created_at, updated_at)
           VALUES (?, ?, ?, 'admin', 'active', 1, ?, ?)`
        ).run(verified.uid, resolvedEmail, verified.name || 'System Administrator', now, now);
      } else if (userRow.role !== 'admin' || userRow.status !== 'active') {
        db.prepare(
          `UPDATE users SET role = 'admin', status = 'active', email_verified = 1, updated_at = ? WHERE uid = ?`
        ).run(now, verified.uid);
      }
      return {
        uid: verified.uid,
        email: resolvedEmail,
        emailVerified: true,
        role: 'admin',
        agentStatus: 'active',
        agentCode: agentRow?.agent_code ?? 'ADMIN',
        fullName: userRow?.full_name || verified.name || 'System Administrator',
      };
    }

    if (userRow?.role === 'admin' && userRow.status === 'active' && verified.emailVerified) {
      return {
        uid: verified.uid,
        email: resolvedEmail,
        emailVerified: true,
        role: 'admin',
        agentStatus: 'active',
        agentCode: agentRow?.agent_code ?? 'ADMIN',
        fullName: userRow.full_name,
      };
    }

    return {
      uid: verified.uid,
      email: resolvedEmail,
      emailVerified: verified.emailVerified,
      role: 'agent',
      agentStatus: agentRow?.status ?? userRow?.status ?? null,
      agentCode: agentRow?.agent_code ?? null,
      fullName: agentRow?.full_name || userRow?.full_name || verified.name || resolvedEmail,
    };
  }

  async lookupAgentByCode(normalizedCode: string): Promise<AgentAuthRecord | null> {
    const db = getDb();
    let row = db
      .prepare(
        `SELECT a.uid, a.email, a.agent_code, a.full_name, a.status, COALESCE(u.role, 'agent') as role
         FROM agents a
         LEFT JOIN users u ON u.uid = a.uid
         WHERE a.agent_code_normalized = ?
         LIMIT 1`
      )
      .get(normalizedCode) as
      | {
          uid: string;
          email: string;
          agent_code: string;
          full_name: string;
          status: AgentAuthRecord['status'];
          role: 'admin' | 'agent';
        }
      | undefined;

    if (!row) {
      const allRows = db
        .prepare(
          `SELECT a.uid, a.email, a.agent_code, a.full_name, a.status, COALESCE(u.role, 'agent') as role
           FROM agents a
           LEFT JOIN users u ON u.uid = a.uid`
        )
        .all() as Array<{
        uid: string;
        email: string;
        agent_code: string;
        full_name: string;
        status: AgentAuthRecord['status'];
        role: 'admin' | 'agent';
      }>;
      row = allRows.find((r) => normalizeAgentCode(r.agent_code) === normalizedCode);
      if (row) {
        db.prepare(`UPDATE agents SET agent_code_normalized = ? WHERE uid = ?`).run(normalizedCode, row.uid);
      }
    }

    if (!row) return null;
    return {
      uid: row.uid,
      email: row.email.toLowerCase(),
      agentCode: row.agent_code,
      fullName: row.full_name,
      status: row.status,
      role: row.role,
    };
  }

  async findAgentConflict(normalizedCode: string, email: string): Promise<'CODE_EXISTS' | 'EMAIL_EXISTS' | null> {
    const db = getDb();
    const normalizedEmail = email.trim().toLowerCase();
    const dupCode = db
      .prepare('SELECT uid FROM agents WHERE agent_code_normalized = ? LIMIT 1')
      .get(normalizedCode);
    if (dupCode) return 'CODE_EXISTS';

    const dupEmail = db
      .prepare('SELECT uid FROM agents WHERE LOWER(email) = ? LIMIT 1')
      .get(normalizedEmail);
    if (dupEmail) return 'EMAIL_EXISTS';

    const legacy = await this.lookupAgentByCode(normalizedCode);
    if (legacy) return 'CODE_EXISTS';

    return null;
  }

  async hasAnyProfileForUidOrEmail(uid: string, email: string): Promise<boolean> {
    const db = getDb();
    const normalizedEmail = email.trim().toLowerCase();
    const u = db.prepare('SELECT uid FROM users WHERE uid = ? OR LOWER(email) = ? LIMIT 1').get(uid, normalizedEmail);
    if (u) return true;
    const a = db.prepare('SELECT uid FROM agents WHERE uid = ? OR LOWER(email) = ? LIMIT 1').get(uid, normalizedEmail);
    return Boolean(a);
  }

  async setLocalPasswordHash(uid: string, password: string): Promise<void> {
    const db = getDb();
    const salt = crypto.randomBytes(16).toString('hex');
    const derived = crypto.scryptSync(password, salt, 64).toString('hex');
    const hash = `${salt}:${derived}`;
    db.prepare('UPDATE users SET password_hash = ? WHERE uid = ?').run(hash, uid);
  }

  async verifyLocalPassword(uid: string, password: string): Promise<boolean> {
    const db = getDb();
    const row = db.prepare('SELECT password_hash FROM users WHERE uid = ?').get(uid) as
      | { password_hash: string | null }
      | undefined;
    if (!row?.password_hash) return false;
    const parts = row.password_hash.split(':');
    if (parts.length !== 2) return false;
    const [salt, storedHex] = parts;
    const derived = crypto.scryptSync(password, salt, 64);
    const storedBuf = Buffer.from(storedHex, 'hex');
    if (derived.length !== storedBuf.length) return false;
    return crypto.timingSafeEqual(derived, storedBuf);
  }

  async getSettings(): Promise<SystemSettingsRecord> {
    const db = getDb();
    const row = db.prepare('SELECT * FROM system_settings WHERE setting_id = ?').get('global') as SystemSettingsRecord;
    let parsed: string[] = [];
    try {
      const json = JSON.parse(row.agent_code_patterns_json);
      if (Array.isArray(json)) parsed = json.filter((p): p is string => typeof p === 'string');
    } catch {
      parsed = [];
    }
    const { patterns } = mergeCompactDefaultsIfLegacy(parsed, row.updated_by);
    return {
      ...row,
      agent_code_patterns_json: JSON.stringify(patterns),
    };
  }

  async updateSettings(params: {
    productionSigningEnabled: boolean;
    tokenExpiryHours: number;
    dataRetentionDays: number;
    agentCodePatterns: string[];
    actorUid: string;
  }): Promise<void> {
    const db = getDb();
    const now = new Date().toISOString();
    db.prepare(
      `UPDATE system_settings SET
        production_signing_enabled = ?,
        token_expiry_hours = ?,
        data_retention_days = ?,
        agent_code_patterns_json = ?,
        updated_by = ?,
        updated_at = ?
       WHERE setting_id = 'global'`
    ).run(
      params.productionSigningEnabled ? 1 : 0,
      params.tokenExpiryHours,
      params.dataRetentionDays,
      JSON.stringify(params.agentCodePatterns),
      params.actorUid,
      now
    );
  }

  async getActiveTemplate(): Promise<PdfTemplateRecord | undefined> {
    const db = getDb();
    return db.prepare('SELECT * FROM pdf_templates WHERE is_active = 1 ORDER BY version DESC LIMIT 1').get() as
      | PdfTemplateRecord
      | undefined;
  }

  async getTemplateById(templateId: string): Promise<PdfTemplateRecord | undefined> {
    const db = getDb();
    return db.prepare('SELECT * FROM pdf_templates WHERE template_id = ?').get(templateId) as
      | PdfTemplateRecord
      | undefined;
  }

  async listTemplates(): Promise<PdfTemplateRecord[]> {
    const db = getDb();
    return db.prepare('SELECT * FROM pdf_templates ORDER BY version DESC').all() as PdfTemplateRecord[];
  }

  async readTemplateBytes(template: PdfTemplateRecord): Promise<Buffer> {
    return loadVerifiedTemplateBytes(template);
  }

  async uploadTemplate(params: {
    name: string;
    pdfBytes: Buffer;
    checksumSha256: string;
    pageWidth: number;
    pageHeight: number;
    rotation: number;
    principalBox: SignatureBoxConfig;
    spouseBox: SignatureBoxConfig;
    actorUid: string;
  }): Promise<{ templateId: string; version: number; checksumSha256: string }> {
    const db = getDb();
    const maxVerRow = db.prepare('SELECT MAX(version) as maxVer FROM pdf_templates').get() as { maxVer: number | null };
    const nextVer = (maxVerRow.maxVer ?? 0) + 1;
    const templateId = `tpl_janashakthi_v${nextVer}`;
    const filename = `${templateId}.pdf`;
    fs.writeFileSync(resolvePrivateFilePath('templates', filename), params.pdfBytes);
    const now = new Date().toISOString();

    db.transaction(() => {
      db.prepare('UPDATE pdf_templates SET is_active = 0').run();
      db.prepare(
        `INSERT INTO pdf_templates (
          template_id, name, version, file_path, checksum_sha256,
          page_width, page_height, rotation, principal_box_json, spouse_box_json,
          is_active, updated_by, created_at
        ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 1, ?, ?)`
      ).run(
        templateId,
        params.name,
        nextVer,
        filename,
        params.checksumSha256,
        params.pageWidth,
        params.pageHeight,
        params.rotation,
        JSON.stringify(params.principalBox),
        JSON.stringify(params.spouseBox),
        params.actorUid,
        now
      );
    })();

    return { templateId, version: nextVer, checksumSha256: params.checksumSha256 };
  }

  async calibrateTemplate(params: {
    sourceTemplate: PdfTemplateRecord;
    name?: string;
    principalBox: SignatureBoxConfig;
    spouseBox: SignatureBoxConfig;
    activate: boolean;
    actorUid: string;
  }): Promise<{ templateId: string; version: number }> {
    const db = getDb();
    const bytes = loadVerifiedTemplateBytes(params.sourceTemplate);
    const maxVerRow = db.prepare('SELECT MAX(version) as maxVer FROM pdf_templates').get() as { maxVer: number | null };
    const nextVer = (maxVerRow.maxVer ?? 0) + 1;
    const newTemplateId = `tpl_janashakthi_v${nextVer}`;
    const newFilename = `${newTemplateId}.pdf`;
    fs.writeFileSync(resolvePrivateFilePath('templates', newFilename), bytes);
    const now = new Date().toISOString();

    db.transaction(() => {
      if (params.activate) {
        db.prepare('UPDATE pdf_templates SET is_active = 0').run();
      }
      db.prepare(
        `INSERT INTO pdf_templates (
          template_id, name, version, file_path, checksum_sha256,
          page_width, page_height, rotation, principal_box_json, spouse_box_json,
          is_active, updated_by, created_at
        ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`
      ).run(
        newTemplateId,
        params.name || params.sourceTemplate.name,
        nextVer,
        newFilename,
        params.sourceTemplate.checksum_sha256,
        params.sourceTemplate.page_width,
        params.sourceTemplate.page_height,
        params.sourceTemplate.rotation,
        JSON.stringify(params.principalBox),
        JSON.stringify(params.spouseBox),
        params.activate ? 1 : 0,
        params.actorUid,
        now
      );
    })();

    return { templateId: newTemplateId, version: nextVer };
  }

  async activateTemplate(templateId: string, _actorUid: string): Promise<{ version: number } | null> {
    const db = getDb();
    const target = db.prepare('SELECT template_id, version FROM pdf_templates WHERE template_id = ?').get(templateId) as
      | { template_id: string; version: number }
      | undefined;
    if (!target) return null;
    db.transaction(() => {
      db.prepare('UPDATE pdf_templates SET is_active = 0').run();
      db.prepare('UPDATE pdf_templates SET is_active = 1 WHERE template_id = ?').run(target.template_id);
    })();
    return { version: target.version };
  }

  async registerAgent(params: {
    uid: string;
    email: string;
    emailVerified: boolean;
    fullName: string;
    normalizedCode: string;
    mobile: string;
  }): Promise<{ alreadyRegistered: boolean; status: string }> {
    const db = getDb();
    const now = new Date().toISOString();
    return db.transaction(() => {
      const dupCode = db
        .prepare('SELECT uid FROM agents WHERE agent_code_normalized = ? AND uid != ?')
        .get(params.normalizedCode, params.uid);
      if (dupCode) throw new Error('DUPLICATE_AGENT_CODE');

      const dupEmail = db
        .prepare('SELECT uid FROM agents WHERE email = ? AND uid != ?')
        .get(params.email, params.uid);
      if (dupEmail) throw new Error('DUPLICATE_EMAIL');

      const existingAgent = db.prepare('SELECT uid, status FROM agents WHERE uid = ?').get(params.uid) as
        | { uid: string; status: string }
        | undefined;
      if (existingAgent) {
        return { alreadyRegistered: true, status: existingAgent.status };
      }

      db.prepare(
        `INSERT INTO users (uid, email, full_name, role, status, email_verified, created_at, updated_at)
         VALUES (?, ?, ?, 'agent', 'pending_approval', ?, ?, ?)
         ON CONFLICT(uid) DO UPDATE SET full_name = excluded.full_name, email_verified = excluded.email_verified, updated_at = excluded.updated_at`
      ).run(params.uid, params.email, params.fullName, params.emailVerified ? 1 : 0, now, now);

      db.prepare(
        `INSERT INTO agents (uid, full_name, agent_code, agent_code_normalized, email, mobile, status, created_at, updated_at)
         VALUES (?, ?, ?, ?, ?, ?, 'pending_approval', ?, ?)`
      ).run(params.uid, params.fullName, params.normalizedCode, params.normalizedCode, params.email, params.mobile, now, now);

      return { alreadyRegistered: false, status: 'pending_approval' };
    })();
  }

  async expireStaleRequests(): Promise<void> {
    const db = getDb();
    const now = new Date().toISOString();
    db.transaction(() => {
      db.prepare(
        `UPDATE signing_tokens SET status = 'expired'
         WHERE status = 'active' AND expires_at < ?`
      ).run(now);
      db.prepare(
        `UPDATE signer_assignments SET status = 'expired'
         WHERE status = 'pending' AND request_id IN (
           SELECT request_id FROM signature_requests WHERE status IN ('pending', 'partially_signed') AND expires_at < ?
         )`
      ).run(now);
      db.prepare(
        `UPDATE signature_requests SET status = 'expired', updated_at = ?
         WHERE status IN ('pending', 'partially_signed') AND expires_at < ?`
      ).run(now, now);
    })();
  }

  async getAgentDashboard(uid: string) {
    const db = getDb();
    const counts = db
      .prepare(
        `SELECT
          COUNT(*) as total,
          SUM(CASE WHEN status = 'pending' THEN 1 ELSE 0 END) as pending,
          SUM(CASE WHEN status = 'partially_signed' THEN 1 ELSE 0 END) as partiallySigned,
          SUM(CASE WHEN status IN ('signatures_collected', 'ready_for_review') THEN 1 ELSE 0 END) as collected,
          SUM(CASE WHEN status = 'completed' THEN 1 ELSE 0 END) as completed,
          SUM(CASE WHEN status = 'expired' THEN 1 ELSE 0 END) as expired
        FROM signature_requests WHERE agent_uid = ?`
      )
      .get(uid) as Record<string, number | null>;

    const recentRequests = db
      .prepare(
        `SELECT request_id, customer_name, signature_mode, status, is_test_request, expires_at, created_at, updated_at
         FROM signature_requests WHERE agent_uid = ? ORDER BY created_at DESC LIMIT 6`
      )
      .all(uid) as Array<Record<string, unknown>>;

    const recentAudit = db
      .prepare(
        `SELECT event_id, action, target_type, target_id, created_at
         FROM audit_events
         WHERE actor_uid = ? OR target_id IN (SELECT request_id FROM signature_requests WHERE agent_uid = ?)
         ORDER BY created_at DESC LIMIT 8`
      )
      .all(uid, uid) as Array<Record<string, unknown>>;

    return {
      metrics: {
        total: counts.total ?? 0,
        pending: counts.pending ?? 0,
        partiallySigned: counts.partiallySigned ?? 0,
        collected: counts.collected ?? 0,
        completed: counts.completed ?? 0,
        expired: counts.expired ?? 0,
      },
      recentRequests,
      recentActivity: recentAudit,
    };
  }

  async listAgentRequests(params: {
    uid: string;
    search: string;
    status: string;
    dateFrom: string;
    dateTo: string;
    page: number;
    pageSize: number;
  }) {
    const db = getDb();
    const where: string[] = ['agent_uid = ?'];
    const args: unknown[] = [params.uid];

    if (params.search) {
      where.push('(customer_name LIKE ? OR request_id LIKE ?)');
      args.push(`%${params.search}%`, `%${params.search}%`);
    }
    if (params.status && params.status !== 'all') {
      where.push('status = ?');
      args.push(params.status);
    }
    if (params.dateFrom) {
      where.push('created_at >= ?');
      args.push(params.dateFrom);
    }
    if (params.dateTo) {
      where.push('created_at <= ?');
      args.push(`${params.dateTo}T23:59:59.999Z`);
    }

    const whereSql = where.join(' AND ');
    const totalRow = db.prepare(`SELECT COUNT(*) as total FROM signature_requests WHERE ${whereSql}`).get(...args) as {
      total: number;
    };
    const rows = db
      .prepare(
        `SELECT r.*,
          (SELECT COUNT(*) FROM signer_assignments sa WHERE sa.request_id = r.request_id AND sa.status = 'signed') as signed_count,
          (SELECT COUNT(*) FROM signer_assignments sa WHERE sa.request_id = r.request_id) as required_count,
          (SELECT document_id FROM generated_documents gd WHERE gd.request_id = r.request_id ORDER BY gd.generated_at DESC LIMIT 1) as document_id
         FROM signature_requests r
         WHERE ${whereSql}
         ORDER BY r.created_at DESC
         LIMIT ? OFFSET ?`
      )
      .all(...args, params.pageSize, (params.page - 1) * params.pageSize) as Array<Record<string, unknown>>;

    return { items: rows, total: totalRow.total, page: params.page, pageSize: params.pageSize };
  }

  async createSignatureRequest(params: {
    requestId: string;
    agentUid: string;
    agentCode: string;
    actorRole: 'admin' | 'agent';
    customerName: string;
    signatureMode: 'principal_only' | 'principal_and_spouse';
    isTestRequest: boolean;
    templateId: string;
    templateVersion: number;
    replacesRequestId?: string;
    expiresAt: string;
    assignments: Array<{
      assignmentId: string;
      tokenId: string;
      tokenHash: string;
      role: 'principal' | 'spouse';
    }>;
  }): Promise<Record<string, unknown>> {
    const db = getDb();
    const nowIso = new Date().toISOString();

    db.transaction(() => {
      if (params.replacesRequestId) {
        const oldReq = db
          .prepare('SELECT request_id, agent_uid, status FROM signature_requests WHERE request_id = ?')
          .get(params.replacesRequestId) as
          | { request_id: string; agent_uid: string; status: string }
          | undefined;
        if (!oldReq || oldReq.agent_uid !== params.agentUid) {
          throw new Error('REPLACE_TARGET_NOT_FOUND');
        }
        if (oldReq.status !== 'completed') {
          db.prepare(
            `UPDATE signature_requests SET status = 'revoked', replaced_by_request_id = ?, updated_at = ? WHERE request_id = ?`
          ).run(params.requestId, nowIso, oldReq.request_id);
          db.prepare(`UPDATE signer_assignments SET status = 'revoked' WHERE request_id = ? AND status = 'pending'`).run(
            oldReq.request_id
          );
          db.prepare(`UPDATE signing_tokens SET status = 'revoked', revoked_at = ? WHERE request_id = ? AND status = 'active'`).run(
            nowIso,
            oldReq.request_id
          );
        }
      }

      db.prepare(
        `INSERT INTO signature_requests (
          request_id, agent_uid, agent_code, customer_name, signature_mode, status,
          is_test_request, template_id, template_version,
          replaces_request_id, expires_at, created_at, updated_at
        ) VALUES (?, ?, ?, ?, ?, 'pending', ?, ?, ?, ?, ?, ?, ?)`
      ).run(
        params.requestId,
        params.agentUid,
        params.agentCode,
        params.customerName,
        params.signatureMode,
        params.isTestRequest ? 1 : 0,
        params.templateId,
        params.templateVersion,
        params.replacesRequestId ?? null,
        params.expiresAt,
        nowIso,
        nowIso
      );

      for (const item of params.assignments) {
        db.prepare(
          `INSERT INTO signer_assignments (assignment_id, request_id, agent_uid, role, status, created_at)
           VALUES (?, ?, ?, ?, 'pending', ?)`
        ).run(item.assignmentId, params.requestId, params.agentUid, item.role, nowIso);

        db.prepare(
          `INSERT INTO signing_tokens (token_id, token_hash, request_id, assignment_id, role, status, expires_at, created_at)
           VALUES (?, ?, ?, ?, ?, 'active', ?, ?)`
        ).run(item.tokenId, item.tokenHash, params.requestId, item.assignmentId, item.role, params.expiresAt, nowIso);
      }
    })();

    return db.prepare('SELECT * FROM signature_requests WHERE request_id = ?').get(params.requestId) as Record<
      string,
      unknown
    >;
  }

  async getRequestDetail(requestId: string): Promise<RequestDetailPayload | null> {
    const db = getDb();
    const reqRow = db.prepare('SELECT * FROM signature_requests WHERE request_id = ?').get(requestId) as
      | Record<string, unknown>
      | undefined;
    if (!reqRow) return null;

    const assignments = db
      .prepare('SELECT assignment_id, request_id, role, status, signed_at, created_at FROM signer_assignments WHERE request_id = ? ORDER BY role ASC')
      .all(requestId) as Array<Record<string, unknown>>;

    const document = db
      .prepare(
        'SELECT document_id, request_id, template_id, template_version, checksum_sha256, filename, generated_at FROM generated_documents WHERE request_id = ? ORDER BY generated_at DESC LIMIT 1'
      )
      .get(requestId) as Record<string, unknown> | undefined;

    const history = db
      .prepare(
        `SELECT event_id, actor_role, action, target_type, target_id, created_at
         FROM audit_events WHERE target_id = ? ORDER BY created_at DESC LIMIT 30`
      )
      .all(requestId) as Array<Record<string, unknown>>;

    return { request: reqRow, assignments, document: document || null, history };
  }

  async revokeRequest(params: {
    requestId: string;
    actorUid: string;
    actorRole: 'admin' | 'agent';
  }): Promise<{ ok: true } | { error: 'NOT_FOUND' | 'FORBIDDEN' | 'INVALID_STATE'; currentStatus?: string }> {
    const db = getDb();
    const reqRow = db.prepare('SELECT * FROM signature_requests WHERE request_id = ?').get(params.requestId) as
      | { request_id: string; agent_uid: string; status: string }
      | undefined;
    if (!reqRow) return { error: 'NOT_FOUND' };
    if (reqRow.agent_uid !== params.actorUid && params.actorRole !== 'admin') return { error: 'FORBIDDEN' };
    if (reqRow.status === 'completed' || reqRow.status === 'revoked') {
      return { error: 'INVALID_STATE', currentStatus: reqRow.status };
    }

    const now = new Date().toISOString();
    db.transaction(() => {
      db.prepare(`UPDATE signature_requests SET status = 'revoked', updated_at = ? WHERE request_id = ?`).run(
        now,
        reqRow.request_id
      );
      db.prepare(`UPDATE signer_assignments SET status = 'revoked' WHERE request_id = ? AND status = 'pending'`).run(
        reqRow.request_id
      );
      db.prepare(`UPDATE signing_tokens SET status = 'revoked', revoked_at = ? WHERE request_id = ? AND status = 'active'`).run(
        now,
        reqRow.request_id
      );
    })();
    return { ok: true };
  }

  async getSigningLinkMetadata(tokenHash: string) {
    const db = getDb();
    const row = db
      .prepare(
        `SELECT t.token_id, t.request_id, t.assignment_id, t.role, t.status as token_status, t.expires_at,
                r.status as request_status, r.is_test_request, r.template_id, r.template_version
         FROM signing_tokens t
         JOIN signature_requests r ON r.request_id = t.request_id
         WHERE t.token_hash = ?`
      )
      .get(tokenHash) as
      | {
          token_id: string;
          request_id: string;
          assignment_id: string;
          role: 'principal' | 'spouse';
          token_status: string;
          expires_at: string;
          request_status: string;
          is_test_request: number;
          template_id: string;
          template_version: number;
        }
      | undefined;

    if (!row) return null;
    return {
      tokenId: row.token_id,
      requestId: row.request_id,
      assignmentId: row.assignment_id,
      role: row.role,
      tokenStatus: row.token_status,
      expiresAt: row.expires_at,
      requestStatus: row.request_status,
      isTestRequest: row.is_test_request,
      templateId: row.template_id,
      templateVersion: row.template_version,
    };
  }

  async submitSignature(params: {
    tokenHash: string;
    submissionId: string;
    pngFilename: string;
    pngBuffer: Buffer;
    pngChecksum: string;
    language: 'en' | 'si' | 'ta';
    ipHash: string;
    userAgent: string;
    productionSigningEnabled: boolean;
  }) {
    const db = getDb();
    const now = new Date().toISOString();
    const pngFullPath = resolvePrivateFilePath('signatures', params.pngFilename);

    try {
      return db.transaction(() => {
        const row = db
          .prepare(
            `SELECT t.token_id, t.request_id, t.assignment_id, t.role, t.status as token_status, t.expires_at,
                    r.agent_uid, r.signature_mode, r.status as request_status, r.is_test_request,
                    r.template_id, r.template_version,
                    a.status as assignment_status
             FROM signing_tokens t
             JOIN signature_requests r ON r.request_id = t.request_id
             JOIN signer_assignments a ON a.assignment_id = t.assignment_id
             WHERE t.token_hash = ?`
          )
          .get(params.tokenHash) as
          | {
              token_id: string;
              request_id: string;
              assignment_id: string;
              role: 'principal' | 'spouse';
              token_status: string;
              expires_at: string;
              agent_uid: string;
              signature_mode: 'principal_only' | 'principal_and_spouse';
              request_status: string;
              is_test_request: number;
              template_id: string;
              template_version: number;
              assignment_status: string;
            }
          | undefined;

        if (!row) throw new Error('TOKEN_NOT_FOUND');
        if (row.token_status === 'used' || row.assignment_status === 'signed') throw new Error('ALREADY_SIGNED');
        if (row.token_status === 'revoked' || row.request_status === 'revoked') throw new Error('REVOKED');
        if (
          row.token_status === 'expired' ||
          row.request_status === 'expired' ||
          new Date(row.expires_at).getTime() < Date.now()
        ) {
          throw new Error('EXPIRED');
        }
        if (!params.productionSigningEnabled && row.is_test_request !== 1) {
          throw new Error('PRODUCTION_SIGNING_DISABLED');
        }

        fs.writeFileSync(pngFullPath, params.pngBuffer);
        db.prepare(`UPDATE signing_tokens SET status = 'used', used_at = ? WHERE token_id = ? AND status = 'active'`).run(
          now,
          row.token_id
        );
        db.prepare(`UPDATE signer_assignments SET status = 'signed', signed_at = ? WHERE assignment_id = ?`).run(
          now,
          row.assignment_id
        );

        db.prepare(
          `INSERT INTO signature_submissions (
            submission_id, request_id, assignment_id, agent_uid, role, file_path,
            checksum_sha256, consent_accepted, identity_method, language, template_version,
            signer_ip_hash, user_agent, submitted_at
          ) VALUES (?, ?, ?, ?, ?, ?, ?, 1, 'single_use_link_unverified', ?, ?, ?, ?, ?)`
        ).run(
          params.submissionId,
          row.request_id,
          row.assignment_id,
          row.agent_uid,
          row.role,
          params.pngFilename,
          params.pngChecksum,
          params.language,
          row.template_version,
          params.ipHash,
          params.userAgent,
          now
        );

        const pendingRemaining = db
          .prepare(`SELECT COUNT(*) as cnt FROM signer_assignments WHERE request_id = ? AND status != 'signed'`)
          .get(row.request_id) as { cnt: number };

        const allSigned = pendingRemaining.cnt === 0;
        const nextReqStatus = allSigned ? 'signatures_collected' : 'partially_signed';

        db.prepare(`UPDATE signature_requests SET status = ?, updated_at = ? WHERE request_id = ?`).run(
          nextReqStatus,
          now,
          row.request_id
        );

        return {
          requestId: row.request_id,
          agentUid: row.agent_uid,
          templateId: row.template_id,
          role: row.role,
          allSigned,
          signatureMode: row.signature_mode,
        };
      })();
    } catch (err) {
      if (fs.existsSync(pngFullPath)) {
        try {
          fs.unlinkSync(pngFullPath);
        } catch {
          // ignore cleanup failure
        }
      }
      throw err;
    }
  }

  async getSubmissionsForRequest(requestId: string) {
    const db = getDb();
    const rows = db
      .prepare('SELECT role, file_path FROM signature_submissions WHERE request_id = ?')
      .all(requestId) as Array<{ role: 'principal' | 'spouse'; file_path: string }>;
    return rows.map((r) => ({ role: r.role, filePath: r.file_path }));
  }

  async readPrivateFile(subDir: 'templates' | 'signatures' | 'generated', filePath: string): Promise<Buffer> {
    const full = resolvePrivateFilePath(subDir, filePath);
    if (!fs.existsSync(full)) {
      throw new Error('FILE_NOT_FOUND');
    }
    return fs.readFileSync(full);
  }

  async saveGeneratedDocument(params: {
    documentId: string;
    requestId: string;
    agentUid: string;
    templateId: string;
    templateVersion: number;
    storedName: string;
    pdfBuffer: Buffer;
    checksumSha256: string;
    filename: string;
  }): Promise<void> {
    const db = getDb();
    fs.writeFileSync(resolvePrivateFilePath('generated', params.storedName), params.pdfBuffer);
    db.prepare(
      `INSERT INTO generated_documents (
        document_id, request_id, agent_uid, template_id, template_version,
        file_path, checksum_sha256, filename, generated_at
      ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`
    ).run(
      params.documentId,
      params.requestId,
      params.agentUid,
      params.templateId,
      params.templateVersion,
      params.storedName,
      params.checksumSha256,
      params.filename,
      new Date().toISOString()
    );
  }

  async getDocumentMetaForDownload(documentId: string) {
    const db = getDb();
    const docRow = db
      .prepare('SELECT document_id, request_id, agent_uid, filename FROM generated_documents WHERE document_id = ?')
      .get(documentId) as
      | { document_id: string; request_id: string; agent_uid: string; filename: string }
      | undefined;
    if (!docRow) return null;
    return {
      documentId: docRow.document_id,
      requestId: docRow.request_id,
      agentUid: docRow.agent_uid,
      filename: docRow.filename,
    };
  }

  async getDocumentForStream(documentId: string) {
    const db = getDb();
    const docRow = db
      .prepare('SELECT document_id, file_path, filename, checksum_sha256 FROM generated_documents WHERE document_id = ?')
      .get(documentId) as
      | { document_id: string; file_path: string; filename: string; checksum_sha256: string }
      | undefined;
    if (!docRow) return null;
    return {
      documentId: docRow.document_id,
      filePath: docRow.file_path,
      filename: docRow.filename,
      checksumSha256: docRow.checksum_sha256,
    };
  }

  async getAdminOverview() {
    const db = getDb();
    const agentStats = db
      .prepare(
        `SELECT
          COUNT(*) as totalAgents,
          SUM(CASE WHEN status = 'active' THEN 1 ELSE 0 END) as activeAgents,
          SUM(CASE WHEN status = 'pending_approval' THEN 1 ELSE 0 END) as pendingApprovals
        FROM agents`
      )
      .get() as Record<string, number | null>;

    const reqStats = db
      .prepare(
        `SELECT
          COUNT(*) as totalRequests,
          SUM(CASE WHEN status IN ('pending', 'partially_signed') THEN 1 ELSE 0 END) as pendingSignatures,
          SUM(CASE WHEN status IN ('signatures_collected', 'ready_for_review') THEN 1 ELSE 0 END) as signaturesCollected,
          SUM(CASE WHEN status = 'completed' THEN 1 ELSE 0 END) as completedRequests,
          SUM(CASE WHEN status = 'expired' THEN 1 ELSE 0 END) as expiredRequests
        FROM signature_requests`
      )
      .get() as Record<string, number | null>;

    const dailyActivity = db
      .prepare(
        `SELECT substr(created_at, 1, 10) as day, COUNT(*) as count
         FROM signature_requests
         GROUP BY substr(created_at, 1, 10)
         ORDER BY day DESC LIMIT 14`
      )
      .all() as Array<{ day: string; count: number }>;

    const monthlyActivity = db
      .prepare(
        `SELECT substr(created_at, 1, 7) as month, COUNT(*) as count
         FROM signature_requests
         GROUP BY substr(created_at, 1, 7)
         ORDER BY month DESC LIMIT 6`
      )
      .all() as Array<{ month: string; count: number }>;

    return {
      metrics: {
        totalAgents: agentStats.totalAgents ?? 0,
        activeAgents: agentStats.activeAgents ?? 0,
        pendingApprovals: agentStats.pendingApprovals ?? 0,
        totalRequests: reqStats.totalRequests ?? 0,
        pendingSignatures: reqStats.pendingSignatures ?? 0,
        signaturesCollected: reqStats.signaturesCollected ?? 0,
        completedRequests: reqStats.completedRequests ?? 0,
        expiredRequests: reqStats.expiredRequests ?? 0,
      },
      dailyActivity,
      monthlyActivity,
    };
  }

  async listAdminAgents(params: { search: string; status: string }) {
    const db = getDb();
    const where: string[] = ['1=1'];
    const args: unknown[] = [];
    if (params.search) {
      where.push('(agent_code LIKE ? OR full_name LIKE ? OR email LIKE ?)');
      args.push(`%${params.search}%`, `%${params.search}%`, `%${params.search}%`);
    }
    if (params.status && params.status !== 'all') {
      where.push('status = ?');
      args.push(params.status);
    }

    return db
      .prepare(
        `SELECT a.*,
          (SELECT COUNT(*) FROM signature_requests r WHERE r.agent_uid = a.uid) as request_count
         FROM agents a
         WHERE ${where.join(' AND ')}
         ORDER BY a.created_at DESC`
      )
      .all(...args) as Array<Record<string, unknown>>;
  }

  async updateAgentStatus(params: {
    uid: string;
    status: 'active' | 'rejected' | 'suspended';
    rejectionReason?: string;
    actorUid: string;
  }): Promise<boolean> {
    const db = getDb();
    const agent = db.prepare('SELECT uid, agent_code, status FROM agents WHERE uid = ?').get(params.uid) as
      | { uid: string; agent_code: string; status: string }
      | undefined;
    if (!agent) return false;

    const now = new Date().toISOString();
    db.transaction(() => {
      db.prepare(
        `UPDATE agents SET status = ?, reviewed_by = ?, reviewed_at = ?, rejection_reason = ?, updated_at = ? WHERE uid = ?`
      ).run(
        params.status,
        params.actorUid,
        now,
        params.status === 'rejected' ? params.rejectionReason || null : null,
        now,
        params.uid
      );
      db.prepare(`UPDATE users SET status = ?, updated_at = ? WHERE uid = ?`).run(params.status, now, params.uid);
    })();

    recordSqliteAudit({
      actorUid: params.actorUid,
      actorRole: 'admin',
      action: `AGENT_${params.status.toUpperCase()}`,
      targetType: 'agent',
      targetId: params.uid,
      details: { agentCode: agent.agent_code, previousStatus: agent.status, newStatus: params.status },
    });

    return true;
  }

  async listAgentRequestsAdmin(uid: string) {
    const db = getDb();
    return db
      .prepare('SELECT * FROM signature_requests WHERE agent_uid = ? ORDER BY created_at DESC')
      .all(uid) as Array<Record<string, unknown>>;
  }

  async listAdminRequests(params: { search: string; agentCode: string; status: string }) {
    const db = getDb();
    const where: string[] = ['1=1'];
    const args: unknown[] = [];
    if (params.search) {
      where.push('(r.customer_name LIKE ? OR r.request_id LIKE ?)');
      args.push(`%${params.search}%`, `%${params.search}%`);
    }
    if (params.agentCode) {
      where.push('r.agent_code LIKE ?');
      args.push(`%${params.agentCode}%`);
    }
    if (params.status && params.status !== 'all') {
      where.push('r.status = ?');
      args.push(params.status);
    }

    return db
      .prepare(
        `SELECT r.*,
          (SELECT document_id FROM generated_documents gd WHERE gd.request_id = r.request_id ORDER BY gd.generated_at DESC LIMIT 1) as document_id
         FROM signature_requests r
         WHERE ${where.join(' AND ')}
         ORDER BY r.created_at DESC LIMIT 200`
      )
      .all(...args) as Array<Record<string, unknown>>;
  }

  async updateAdminRequestStatus(params: {
    requestId: string;
    status: 'ready_for_review' | 'completed' | 'revoked';
    actorUid: string;
  }): Promise<{ ok: true } | { error: 'NOT_FOUND' | 'SIGNATURES_INCOMPLETE' }> {
    const db = getDb();
    const reqRow = db
      .prepare('SELECT request_id, status FROM signature_requests WHERE request_id = ?')
      .get(params.requestId) as { request_id: string; status: string } | undefined;
    if (!reqRow) return { error: 'NOT_FOUND' };

    if (
      (params.status === 'ready_for_review' || params.status === 'completed') &&
      !['signatures_collected', 'ready_for_review'].includes(reqRow.status)
    ) {
      return { error: 'SIGNATURES_INCOMPLETE' };
    }

    const now = new Date().toISOString();
    db.transaction(() => {
      db.prepare('UPDATE signature_requests SET status = ?, updated_at = ? WHERE request_id = ?').run(
        params.status,
        now,
        reqRow.request_id
      );
      if (params.status === 'revoked') {
        db.prepare(`UPDATE signer_assignments SET status = 'revoked' WHERE request_id = ? AND status = 'pending'`).run(
          reqRow.request_id
        );
        db.prepare(`UPDATE signing_tokens SET status = 'revoked', revoked_at = ? WHERE request_id = ? AND status = 'active'`).run(
          now,
          reqRow.request_id
        );
      }
    })();

    recordSqliteAudit({
      actorUid: params.actorUid,
      actorRole: 'admin',
      action: `REQUEST_${params.status.toUpperCase()}`,
      targetType: 'signature_request',
      targetId: reqRow.request_id,
      details: { previousStatus: reqRow.status, newStatus: params.status },
    });

    return { ok: true };
  }

  async listAdminDocuments(params: {
    search: string;
    agentCode: string;
    status: string;
    dateFrom: string;
    dateTo: string;
  }) {
    const db = getDb();
    const where: string[] = ['1=1'];
    const args: unknown[] = [];
    if (params.search) {
      where.push('(r.customer_name LIKE ? OR r.request_id LIKE ? OR d.filename LIKE ?)');
      args.push(`%${params.search}%`, `%${params.search}%`, `%${params.search}%`);
    }
    if (params.agentCode) {
      where.push('r.agent_code LIKE ?');
      args.push(`%${params.agentCode}%`);
    }
    if (params.status && params.status !== 'all') {
      where.push('r.status = ?');
      args.push(params.status);
    }
    if (params.dateFrom) {
      where.push('d.generated_at >= ?');
      args.push(params.dateFrom);
    }
    if (params.dateTo) {
      where.push('d.generated_at <= ?');
      args.push(`${params.dateTo}T23:59:59.999Z`);
    }

    return db
      .prepare(
        `SELECT d.document_id, d.request_id, d.agent_uid, d.template_id, d.template_version,
                d.checksum_sha256, d.filename, d.generated_at,
                r.customer_name, r.agent_code, r.signature_mode, r.status as request_status, r.is_test_request
         FROM generated_documents d
         JOIN signature_requests r ON r.request_id = d.request_id
         WHERE ${where.join(' AND ')}
         ORDER BY d.generated_at DESC LIMIT 200`
      )
      .all(...args) as Array<Record<string, unknown>>;
  }

  async listAuditLogs(params: { action: string; role: string }) {
    const db = getDb();
    const where: string[] = ['1=1'];
    const args: unknown[] = [];
    if (params.action) {
      where.push('action LIKE ?');
      args.push(`%${params.action}%`);
    }
    if (params.role && params.role !== 'all') {
      where.push('actor_role = ?');
      args.push(params.role);
    }
    return db
      .prepare(`SELECT * FROM audit_events WHERE ${where.join(' AND ')} ORDER BY created_at DESC LIMIT 200`)
      .all(...args) as Array<Record<string, unknown>>;
  }

  async recordAuditEvent(params: {
    actorUid?: string | null;
    actorRole: 'admin' | 'agent' | 'signer' | 'system';
    action: string;
    targetType: string;
    targetId: string;
    details?: Record<string, unknown>;
  }): Promise<void> {
    recordSqliteAudit(params);
  }
}
