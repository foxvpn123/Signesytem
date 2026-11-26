import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import express, { type Express, type Request, type Response } from 'express';
import { PDFDocument } from 'pdf-lib';
import { z } from 'zod';
import {
  createRateLimiter,
  createShortLivedDownloadToken,
  getBootstrapAdminEmail,
  getServerPepper,
  requireActiveAgent,
  requireAdmin,
  requireAuth,
  verifyShortLivedDownloadToken,
  type AuthenticatedRequest,
} from './auth.ts';
import {
  getDb,
  normalizeAgentCode,
  recordAuditEvent,
  sha256Buffer,
  sha256Text,
  validateAgentCodeAgainstRules,
  type PdfTemplateRecord,
  type SignatureBoxConfig,
  type SystemSettingsRecord,
} from './db.ts';
import {
  createSyntheticSampleSignaturePng,
  generateSignatureCardPdf,
  loadVerifiedTemplateBytes,
  resolvePrivateFilePath,
  TemplateConfigError,
  validatePngSignatureBuffer,
} from './pdf.ts';

const registerAgentSchema = z.object({
  fullName: z.string().trim().min(2).max(120),
  agentCode: z.string().trim().min(3).max(40),
  mobile: z.string().trim().min(7).max(20),
});

const createRequestSchema = z.object({
  customerName: z.string().trim().min(2).max(120),
  signatureMode: z.enum(['principal_only', 'principal_and_spouse']),
  isTestRequest: z.boolean().optional().default(false),
  replacesRequestId: z.string().trim().max(64).optional(),
});

const submitSignatureSchema = z.object({
  signatureDataUrl: z.string().min(50).max(900_000),
  consentAccepted: z.literal(true),
  language: z.enum(['en', 'si', 'ta']).default('en'),
});

const agentStatusUpdateSchema = z.object({
  status: z.enum(['active', 'rejected', 'suspended']),
  rejectionReason: z.string().trim().max(500).optional(),
});

const boxSchema = z.object({
  normX: z.number().min(0).max(0.95),
  normY: z.number().min(0).max(0.95),
  normWidth: z.number().min(0.03).max(0.9),
  normHeight: z.number().min(0.015).max(0.5),
});

const calibrateSchema = z.object({
  name: z.string().trim().min(2).max(120).optional(),
  principalBox: boxSchema,
  spouseBox: boxSchema,
  activate: z.boolean().optional().default(true),
});

const uploadTemplateSchema = z.object({
  name: z.string().trim().min(2).max(120),
  pdfBase64: z.string().min(100).max(15_000_000),
  principalBox: boxSchema.optional(),
  spouseBox: boxSchema.optional(),
});

const updateSettingsSchema = z.object({
  productionSigningEnabled: z.boolean(),
  tokenExpiryHours: z.number().int().min(1).max(168),
  dataRetentionDays: z.number().int().min(30).max(3650),
  agentCodePatterns: z.array(z.string().min(2).max(120)).min(1).max(20),
});

function getSettings(): SystemSettingsRecord {
  const db = getDb();
  return db.prepare('SELECT * FROM system_settings WHERE setting_id = ?').get('global') as SystemSettingsRecord;
}

function getActiveTemplate(): PdfTemplateRecord | undefined {
  const db = getDb();
  return db.prepare('SELECT * FROM pdf_templates WHERE is_active = 1 ORDER BY version DESC LIMIT 1').get() as
    | PdfTemplateRecord
    | undefined;
}

function expireStaleRequests(): void {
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

function getBaseUrl(req: Request): string {
  if (process.env.APP_URL && process.env.APP_URL !== 'MY_APP_URL') {
    return process.env.APP_URL.replace(/\/$/, '');
  }
  const proto = req.headers['x-forwarded-proto'] || req.protocol || 'http';
  const host = req.headers['x-forwarded-host'] || req.headers.host || 'localhost:3000';
  return `${proto}://${host}`;
}

export function registerApiRoutes(app: Express): void {
  app.use('/api', express.json({ limit: '16mb' }));

  const publicSignReadLimiter = createRateLimiter({ windowMs: 60_000, maxRequests: 45, keyPrefix: 'sign_get' });
  const publicSignPostLimiter = createRateLimiter({ windowMs: 60_000, maxRequests: 15, keyPrefix: 'sign_post' });
  const authApiLimiter = createRateLimiter({ windowMs: 60_000, maxRequests: 120, keyPrefix: 'auth_api' });

  // Public Health & Compliance Status (no secrets)
  app.get('/api/health', (_req: Request, res: Response) => {
    const db = getDb();
    const settings = getSettings();
    const template = getActiveTemplate();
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
    res.json({
      ok: row.ok === 1,
      productionSigningEnabled: settings.production_signing_enabled === 1,
      templateConfigured,
      activeTemplateVersion: template?.version ?? null,
    });
  });

  // Authenticated Identity & Profile
  app.get('/api/auth/me', authApiLimiter, requireAuth, (req: AuthenticatedRequest, res: Response) => {
    const actor = req.actor!;
    const settings = getSettings();
    const template = getActiveTemplate();
    res.json({
      actor,
      productionSigningEnabled: settings.production_signing_enabled === 1,
      tokenExpiryHours: settings.token_expiry_hours,
      activeTemplate: template
        ? {
            templateId: template.template_id,
            name: template.name,
            version: template.version,
          }
        : null,
    });
  });

  // Agent Registration (never allows self-registering as admin)
  app.post('/api/auth/register-agent', authApiLimiter, requireAuth, (req: AuthenticatedRequest, res: Response) => {
    const parsed = registerAgentSchema.safeParse(req.body);
    if (!parsed.success) {
      res.status(400).json({ error: parsed.error.issues[0]?.message || 'Invalid registration data.' });
      return;
    }

    const actor = req.actor!;
    const db = getDb();
    const settings = getSettings();
    const normalizedCode = normalizeAgentCode(parsed.data.agentCode);

    if (!validateAgentCodeAgainstRules(normalizedCode, settings.agent_code_patterns_json)) {
      res.status(400).json({
        error: 'Agent code format is invalid under current company validation rules (e.g., AGL/L/1024 or JLI/WP/0451).',
      });
      return;
    }

    if (actor.email === getBootstrapAdminEmail() && actor.emailVerified) {
      res.status(400).json({ error: 'Bootstrap administrator account cannot be registered as a pending agent.' });
      return;
    }

    const now = new Date().toISOString();
    try {
      const result = db.transaction(() => {
        const dupCode = db
          .prepare('SELECT uid FROM agents WHERE agent_code_normalized = ? AND uid != ?')
          .get(normalizedCode, actor.uid);
        if (dupCode) {
          throw new Error('DUPLICATE_AGENT_CODE');
        }
        const dupEmail = db
          .prepare('SELECT uid FROM agents WHERE email = ? AND uid != ?')
          .get(actor.email, actor.uid);
        if (dupEmail) {
          throw new Error('DUPLICATE_EMAIL');
        }

        const existingAgent = db.prepare('SELECT uid, status FROM agents WHERE uid = ?').get(actor.uid) as
          | { uid: string; status: string }
          | undefined;

        if (existingAgent) {
          return { alreadyRegistered: true, status: existingAgent.status };
        }

        db.prepare(
          `INSERT INTO users (uid, email, full_name, role, status, email_verified, created_at, updated_at)
           VALUES (?, ?, ?, 'agent', 'pending_approval', ?, ?, ?)
           ON CONFLICT(uid) DO UPDATE SET full_name = excluded.full_name, email_verified = excluded.email_verified, updated_at = excluded.updated_at`
        ).run(actor.uid, actor.email, parsed.data.fullName, actor.emailVerified ? 1 : 0, now, now);

        db.prepare(
          `INSERT INTO agents (uid, full_name, agent_code, agent_code_normalized, email, mobile, status, created_at, updated_at)
           VALUES (?, ?, ?, ?, ?, ?, 'pending_approval', ?, ?)`
        ).run(
          actor.uid,
          parsed.data.fullName,
          normalizedCode,
          normalizedCode,
          actor.email,
          parsed.data.mobile,
          now,
          now
        );

        return { alreadyRegistered: false, status: 'pending_approval' };
      })();

      if (!result.alreadyRegistered) {
        recordAuditEvent({
          actorUid: actor.uid,
          actorRole: 'agent',
          action: 'AGENT_REGISTERED',
          targetType: 'agent',
          targetId: actor.uid,
          details: { agentCode: normalizedCode },
        });
      }

      res.status(result.alreadyRegistered ? 200 : 201).json({
        status: result.status,
        agentCode: normalizedCode,
      });
    } catch (err) {
      const msg = err instanceof Error ? err.message : '';
      if (msg === 'DUPLICATE_AGENT_CODE') {
        res.status(409).json({ error: 'This agent code is already registered to another account.' });
        return;
      }
      if (msg === 'DUPLICATE_EMAIL') {
        res.status(409).json({ error: 'This email address is already registered.' });
        return;
      }
      res.status(500).json({ error: 'Unable to complete agent registration.' });
    }
  });

  // Agent Dashboard Metrics & Recent Activity
  app.get('/api/agent/dashboard', authApiLimiter, requireAuth, requireActiveAgent, (req: AuthenticatedRequest, res: Response) => {
    expireStaleRequests();
    const db = getDb();
    const uid = req.actor!.uid;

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
      .all(uid);

    const recentAudit = db
      .prepare(
        `SELECT event_id, action, target_type, target_id, created_at
         FROM audit_events
         WHERE actor_uid = ? OR target_id IN (SELECT request_id FROM signature_requests WHERE agent_uid = ?)
         ORDER BY created_at DESC LIMIT 8`
      )
      .all(uid, uid);

    res.json({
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
    });
  });

  // Agent Requests List (isolated to owning agent)
  app.get('/api/agent/requests', authApiLimiter, requireAuth, requireActiveAgent, (req: AuthenticatedRequest, res: Response) => {
    expireStaleRequests();
    const db = getDb();
    const uid = req.actor!.uid;
    const search = typeof req.query.search === 'string' ? req.query.search.trim() : '';
    const status = typeof req.query.status === 'string' ? req.query.status.trim() : '';
    const dateFrom = typeof req.query.dateFrom === 'string' ? req.query.dateFrom.trim() : '';
    const dateTo = typeof req.query.dateTo === 'string' ? req.query.dateTo.trim() : '';
    const page = Math.max(1, Number(req.query.page || 1));
    const pageSize = Math.min(50, Math.max(5, Number(req.query.pageSize || 10)));

    const where: string[] = ['agent_uid = ?'];
    const args: unknown[] = [uid];

    if (search) {
      where.push('(customer_name LIKE ? OR request_id LIKE ?)');
      args.push(`%${search}%`, `%${search}%`);
    }
    if (status && status !== 'all') {
      where.push('status = ?');
      args.push(status);
    }
    if (dateFrom) {
      where.push('created_at >= ?');
      args.push(dateFrom);
    }
    if (dateTo) {
      where.push('created_at <= ?');
      args.push(`${dateTo}T23:59:59.999Z`);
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
      .all(...args, pageSize, (page - 1) * pageSize);

    res.json({
      items: rows,
      total: totalRow.total,
      page,
      pageSize,
    });
  });

  // Agent Create Signature Request
  app.post('/api/agent/requests', authApiLimiter, requireAuth, requireActiveAgent, (req: AuthenticatedRequest, res: Response) => {
    const parsed = createRequestSchema.safeParse(req.body);
    if (!parsed.success) {
      res.status(400).json({ error: parsed.error.issues[0]?.message || 'Invalid request payload.' });
      return;
    }

    const actor = req.actor!;
    const db = getDb();
    const settings = getSettings();

    if (settings.production_signing_enabled !== 1 && !parsed.data.isTestRequest) {
      res.status(403).json({
        error:
          'Production customer signing is disabled pending Legal, Compliance, and Information Security approval. Use Synthetic Test mode or contact an Administrator.',
        code: 'PRODUCTION_SIGNING_DISABLED',
      });
      return;
    }

    const template = getActiveTemplate();
    if (!template) {
      res.status(503).json({
        error: 'Official PDF template is not configured. Contact an Administrator.',
        code: 'TEMPLATE_CONFIGURATION_ERROR',
      });
      return;
    }

    try {
      loadVerifiedTemplateBytes(template);
    } catch (err) {
      res.status(503).json({
        error: err instanceof Error ? err.message : 'Template configuration verification failed.',
        code: 'TEMPLATE_CONFIGURATION_ERROR',
      });
      return;
    }

    const now = new Date();
    const expiresAt = new Date(now.getTime() + settings.token_expiry_hours * 3600 * 1000).toISOString();
    const nowIso = now.toISOString();
    const dateStamp = nowIso.slice(0, 10).replace(/-/g, '');
    const requestId = `REQ-${dateStamp}-${crypto.randomBytes(3).toString('hex').toUpperCase()}`;

    const roles: Array<'principal' | 'spouse'> =
      parsed.data.signatureMode === 'principal_and_spouse' ? ['principal', 'spouse'] : ['principal'];

    const baseUrl = getBaseUrl(req);
    const createdLinks: Array<{ role: 'principal' | 'spouse'; assignmentId: string; signingUrl: string; expiresAt: string }> = [];

    try {
      db.transaction(() => {
        if (parsed.data.replacesRequestId) {
          const oldReq = db
            .prepare('SELECT request_id, agent_uid, status FROM signature_requests WHERE request_id = ?')
            .get(parsed.data.replacesRequestId) as
            | { request_id: string; agent_uid: string; status: string }
            | undefined;
          if (!oldReq || oldReq.agent_uid !== actor.uid) {
            throw new Error('REPLACE_TARGET_NOT_FOUND');
          }
          if (oldReq.status !== 'completed') {
            db.prepare(
              `UPDATE signature_requests SET status = 'revoked', replaced_by_request_id = ?, updated_at = ? WHERE request_id = ?`
            ).run(requestId, nowIso, oldReq.request_id);
            db.prepare(
              `UPDATE signer_assignments SET status = 'revoked' WHERE request_id = ? AND status = 'pending'`
            ).run(oldReq.request_id);
            db.prepare(
              `UPDATE signing_tokens SET status = 'revoked', revoked_at = ? WHERE request_id = ? AND status = 'active'`
            ).run(nowIso, oldReq.request_id);
          }
        }

        db.prepare(
          `INSERT INTO signature_requests (
            request_id, agent_uid, agent_code, customer_name, signature_mode, status,
            is_test_request, template_id, template_version,
            replaces_request_id, expires_at, created_at, updated_at
          ) VALUES (?, ?, ?, ?, ?, 'pending', ?, ?, ?, ?, ?, ?, ?)`
        ).run(
          requestId,
          actor.uid,
          actor.agentCode || 'AGENT',
          parsed.data.customerName,
          parsed.data.signatureMode,
          parsed.data.isTestRequest ? 1 : 0,
          template.template_id,
          template.version,
          parsed.data.replacesRequestId ?? null,
          expiresAt,
          nowIso,
          nowIso
        );

        for (const role of roles) {
          const assignmentId = `asg_${crypto.randomUUID().replace(/-/g, '')}`;
          const tokenId = `tok_${crypto.randomUUID().replace(/-/g, '')}`;
          const rawToken = crypto.randomBytes(32).toString('hex'); // 256-bit entropy
          const tokenHash = sha256Text(`${rawToken}:${getServerPepper()}`);

          db.prepare(
            `INSERT INTO signer_assignments (assignment_id, request_id, agent_uid, role, status, created_at)
             VALUES (?, ?, ?, ?, 'pending', ?)`
          ).run(assignmentId, requestId, actor.uid, role, nowIso);

          db.prepare(
            `INSERT INTO signing_tokens (token_id, token_hash, request_id, assignment_id, role, status, expires_at, created_at)
             VALUES (?, ?, ?, ?, ?, 'active', ?, ?)`
          ).run(tokenId, tokenHash, requestId, assignmentId, role, expiresAt, nowIso);

          createdLinks.push({
            role,
            assignmentId,
            signingUrl: `${baseUrl}/sign/${rawToken}`,
            expiresAt,
          });
        }
      })();

      recordAuditEvent({
        actorUid: actor.uid,
        actorRole: actor.role,
        action: 'REQUEST_CREATED',
        targetType: 'signature_request',
        targetId: requestId,
        details: {
          signatureMode: parsed.data.signatureMode,
          isTestRequest: parsed.data.isTestRequest,
          templateVersion: template.version,
        },
      });

      const createdRequest = db
        .prepare('SELECT * FROM signature_requests WHERE request_id = ?')
        .get(requestId);

      res.status(201).json({
        request: createdRequest,
        links: createdLinks,
      });
    } catch (err) {
      const msg = err instanceof Error ? err.message : '';
      if (msg === 'REPLACE_TARGET_NOT_FOUND') {
        res.status(404).json({ error: 'Original request to replace was not found.' });
        return;
      }
      res.status(500).json({ error: 'Failed to create signature request.' });
    }
  });

  // Agent Request Detail (strict isolation)
  app.get('/api/agent/requests/:id', authApiLimiter, requireAuth, requireActiveAgent, (req: AuthenticatedRequest, res: Response) => {
    expireStaleRequests();
    const db = getDb();
    const actor = req.actor!;
    const reqRow = db.prepare('SELECT * FROM signature_requests WHERE request_id = ?').get(req.params.id) as
      | Record<string, unknown>
      | undefined;

    if (!reqRow) {
      res.status(404).json({ error: 'Signature request not found.' });
      return;
    }
    if (reqRow.agent_uid !== actor.uid && actor.role !== 'admin') {
      res.status(403).json({ error: 'Access denied to another agent’s signature request.' });
      return;
    }

    const assignments = db
      .prepare('SELECT assignment_id, request_id, role, status, signed_at, created_at FROM signer_assignments WHERE request_id = ? ORDER BY role ASC')
      .all(req.params.id);

    const document = db
      .prepare(
        'SELECT document_id, request_id, template_id, template_version, checksum_sha256, filename, generated_at FROM generated_documents WHERE request_id = ? ORDER BY generated_at DESC LIMIT 1'
      )
      .get(req.params.id);

    const history = db
      .prepare(
        `SELECT event_id, actor_role, action, target_type, target_id, created_at
         FROM audit_events WHERE target_id = ? ORDER BY created_at DESC LIMIT 30`
      )
      .all(req.params.id);

    res.json({
      request: reqRow,
      assignments,
      document: document || null,
      history,
    });
  });

  // Agent Revoke Request
  app.post('/api/agent/requests/:id/revoke', authApiLimiter, requireAuth, requireActiveAgent, (req: AuthenticatedRequest, res: Response) => {
    const db = getDb();
    const actor = req.actor!;
    const reqRow = db.prepare('SELECT * FROM signature_requests WHERE request_id = ?').get(req.params.id) as
      | { request_id: string; agent_uid: string; status: string }
      | undefined;

    if (!reqRow) {
      res.status(404).json({ error: 'Signature request not found.' });
      return;
    }
    if (reqRow.agent_uid !== actor.uid && actor.role !== 'admin') {
      res.status(403).json({ error: 'Access denied.' });
      return;
    }
    if (reqRow.status === 'completed' || reqRow.status === 'revoked') {
      res.status(400).json({ error: `Cannot revoke a request in ${reqRow.status} status.` });
      return;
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

    recordAuditEvent({
      actorUid: actor.uid,
      actorRole: actor.role,
      action: 'REQUEST_REVOKED',
      targetType: 'signature_request',
      targetId: reqRow.request_id,
    });

    res.json({ ok: true, status: 'revoked' });
  });

  // Agent / Admin Short-Lived Authorized Download Token for Generated PDF
  app.post('/api/documents/:id/download-token', authApiLimiter, requireAuth, (req: AuthenticatedRequest, res: Response) => {
    const db = getDb();
    const actor = req.actor!;
    const docRow = db
      .prepare('SELECT document_id, request_id, agent_uid, filename FROM generated_documents WHERE document_id = ?')
      .get(req.params.id) as
      | { document_id: string; request_id: string; agent_uid: string; filename: string }
      | undefined;

    if (!docRow) {
      res.status(404).json({ error: 'Generated document not found.' });
      return;
    }
    if (docRow.agent_uid !== actor.uid && actor.role !== 'admin') {
      res.status(403).json({ error: 'Unauthorized document download attempt.' });
      return;
    }

    const signedToken = createShortLivedDownloadToken({
      documentId: docRow.document_id,
      actorUid: actor.uid,
      ttlSeconds: 60,
    });

    recordAuditEvent({
      actorUid: actor.uid,
      actorRole: actor.role,
      action: 'DOCUMENT_DOWNLOAD_AUTHORIZED',
      targetType: 'generated_document',
      targetId: docRow.document_id,
      details: { requestId: docRow.request_id },
    });

    res.json({
      url: `/api/documents/stream/${signedToken}`,
      filename: docRow.filename,
      expiresInSeconds: 60,
    });
  });

  // Short-lived Authorized PDF Stream (60s HMAC token)
  app.get('/api/documents/stream/:signedToken', (req: Request, res: Response) => {
    const rawSigned = String(req.params.signedToken || '');
    const verified = verifyShortLivedDownloadToken(rawSigned);
    if (!verified) {
      res.status(403).json({ error: 'Download link expired or invalid.' });
      return;
    }
    const db = getDb();
    const docRow = db
      .prepare('SELECT document_id, file_path, filename, checksum_sha256 FROM generated_documents WHERE document_id = ?')
      .get(verified.documentId) as
      | { document_id: string; file_path: string; filename: string; checksum_sha256: string }
      | undefined;

    if (!docRow) {
      res.status(404).json({ error: 'Document not found.' });
      return;
    }

    try {
      const fullPath = resolvePrivateFilePath('generated', docRow.file_path);
      if (!fs.existsSync(fullPath)) {
        res.status(404).json({ error: 'Generated PDF missing from private storage.' });
        return;
      }
      const bytes = fs.readFileSync(fullPath);
      if (sha256Buffer(bytes) !== docRow.checksum_sha256) {
        res.status(500).json({ error: 'Document integrity checksum mismatch.' });
        return;
      }
      const mode = req.query.download === '1' ? 'attachment' : 'inline';
      res.setHeader('Content-Type', 'application/pdf');
      res.setHeader('Content-Disposition', `${mode}; filename="${docRow.filename}"`);
      res.setHeader('Cache-Control', 'private, no-store');
      res.setHeader('X-Content-Type-Options', 'nosniff');
      res.send(bytes);
    } catch {
      res.status(500).json({ error: 'Unable to stream document.' });
    }
  });

  // Public Customer Signing Page — Fetch Signing Metadata (NO PII / NO previous signatures)
  app.get('/api/sign/:token', publicSignReadLimiter, (req: Request, res: Response) => {
    expireStaleRequests();
    const rawToken = String(req.params.token || '').trim();
    if (!rawToken || rawToken.length < 32 || rawToken.length > 128) {
      res.status(404).json({ error: 'Signing link is invalid.' });
      return;
    }

    const db = getDb();
    const tokenHash = sha256Text(`${rawToken}:${getServerPepper()}`);
    const tokenRow = db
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

    if (!tokenRow) {
      res.status(404).json({ error: 'Signing link not found.' });
      return;
    }
    if (tokenRow.token_status === 'used') {
      res.status(410).json({ error: 'This signature link has already been used.', code: 'ALREADY_SIGNED' });
      return;
    }
    if (tokenRow.token_status === 'revoked' || tokenRow.request_status === 'revoked') {
      res.status(410).json({ error: 'This signature link has been revoked by your agent.', code: 'REVOKED' });
      return;
    }
    if (tokenRow.token_status === 'expired' || tokenRow.request_status === 'expired' || new Date(tokenRow.expires_at).getTime() < Date.now()) {
      res.status(410).json({ error: 'This signature link has expired.', code: 'EXPIRED' });
      return;
    }

    const settings = getSettings();
    if (settings.production_signing_enabled !== 1 && tokenRow.is_test_request !== 1) {
      res.status(403).json({
        error: 'Live customer signing is currently disabled pending company compliance approval.',
        code: 'PRODUCTION_SIGNING_DISABLED',
      });
      return;
    }

    const template = db
      .prepare('SELECT * FROM pdf_templates WHERE template_id = ?')
      .get(tokenRow.template_id) as PdfTemplateRecord | undefined;

    if (!template) {
      res.status(503).json({ error: 'Official PDF template is unavailable.', code: 'TEMPLATE_CONFIGURATION_ERROR' });
      return;
    }
    try {
      loadVerifiedTemplateBytes(template);
    } catch {
      res.status(503).json({ error: 'Official PDF template verification failed.', code: 'TEMPLATE_CONFIGURATION_ERROR' });
      return;
    }

    res.json({
      requestId: tokenRow.request_id,
      role: tokenRow.role,
      isTestRequest: tokenRow.is_test_request === 1,
      templateName: template.name,
      templateVersion: tokenRow.template_version,
      expiresAt: tokenRow.expires_at,
      productionSigningEnabled: settings.production_signing_enabled === 1,
    });
  });

  // Public Customer Signing Page — View Original Declaration Document Before Signing
  app.get('/api/sign/:token/document', publicSignReadLimiter, (req: Request, res: Response) => {
    expireStaleRequests();
    const rawToken = String(req.params.token || '').trim();
    if (!rawToken || rawToken.length < 32) {
      res.status(404).json({ error: 'Invalid token.' });
      return;
    }
    const db = getDb();
    const tokenHash = sha256Text(`${rawToken}:${getServerPepper()}`);
    const row = db
      .prepare(
        `SELECT t.status as token_status, t.expires_at, r.status as request_status, r.template_id
         FROM signing_tokens t
         JOIN signature_requests r ON r.request_id = t.request_id
         WHERE t.token_hash = ?`
      )
      .get(tokenHash) as
      | { token_status: string; expires_at: string; request_status: string; template_id: string }
      | undefined;

    if (!row || row.token_status !== 'active' || row.request_status === 'revoked' || row.request_status === 'expired') {
      res.status(403).json({ error: 'Document preview unavailable for inactive link.' });
      return;
    }

    const template = db
      .prepare('SELECT * FROM pdf_templates WHERE template_id = ?')
      .get(row.template_id) as PdfTemplateRecord | undefined;
    if (!template) {
      res.status(503).json({ error: 'Template configuration missing.' });
      return;
    }

    try {
      const bytes = loadVerifiedTemplateBytes(template);
      res.setHeader('Content-Type', 'application/pdf');
      res.setHeader('Cache-Control', 'private, no-store');
      res.send(bytes);
    } catch {
      res.status(503).json({ error: 'Template verification failed.' });
    }
  });

  // Public Customer Signing Submission (Atomic single-use transaction + server PDF generation)
  app.post('/api/sign/:token', publicSignPostLimiter, async (req: Request, res: Response) => {
    expireStaleRequests();
    const rawToken = String(req.params.token || '').trim();
    if (!rawToken || rawToken.length < 32 || rawToken.length > 128) {
      res.status(404).json({ error: 'Invalid signing link.' });
      return;
    }

    const parsed = submitSignatureSchema.safeParse(req.body);
    if (!parsed.success) {
      res.status(400).json({ error: parsed.error.issues[0]?.message || 'Invalid submission data.' });
      return;
    }

    const prefix = 'data:image/png;base64,';
    if (!parsed.data.signatureDataUrl.startsWith(prefix)) {
      res.status(400).json({ error: 'Signature must be a transparent PNG image.' });
      return;
    }
    const pngBuffer = Buffer.from(parsed.data.signatureDataUrl.slice(prefix.length), 'base64');
    const pngCheck = validatePngSignatureBuffer(pngBuffer);
    if (!pngCheck.valid) {
      res.status(400).json({ error: pngCheck.reason || 'Invalid signature image.' });
      return;
    }

    const db = getDb();
    const settings = getSettings();
    const tokenHash = sha256Text(`${rawToken}:${getServerPepper()}`);
    const now = new Date().toISOString();
    const submissionId = `sub_${crypto.randomUUID().replace(/-/g, '')}`;
    const pngFilename = `${submissionId}.png`;
    const pngFullPath = resolvePrivateFilePath('signatures', pngFilename);
    const pngChecksum = sha256Buffer(pngBuffer);

    let txOutcome: {
      requestId: string;
      agentUid: string;
      templateId: string;
      role: 'principal' | 'spouse';
      allSigned: boolean;
      signatureMode: 'principal_only' | 'principal_and_spouse';
    };

    try {
      txOutcome = db.transaction(() => {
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
          .get(tokenHash) as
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
        if (row.token_status === 'expired' || row.request_status === 'expired' || new Date(row.expires_at).getTime() < Date.now()) {
          throw new Error('EXPIRED');
        }
        if (settings.production_signing_enabled !== 1 && row.is_test_request !== 1) {
          throw new Error('PRODUCTION_SIGNING_DISABLED');
        }

        // Write signature image to private storage
        fs.writeFileSync(pngFullPath, pngBuffer);

        db.prepare(`UPDATE signing_tokens SET status = 'used', used_at = ? WHERE token_id = ? AND status = 'active'`).run(
          now,
          row.token_id
        );
        db.prepare(`UPDATE signer_assignments SET status = 'signed', signed_at = ? WHERE assignment_id = ?`).run(
          now,
          row.assignment_id
        );

        const ipHash = sha256Text(`${req.ip || 'unknown'}:${getServerPepper()}`).slice(0, 32);
        const ua = String(req.headers['user-agent'] || '').slice(0, 200);

        db.prepare(
          `INSERT INTO signature_submissions (
            submission_id, request_id, assignment_id, agent_uid, role, file_path,
            checksum_sha256, consent_accepted, identity_method, language, template_version,
            signer_ip_hash, user_agent, submitted_at
          ) VALUES (?, ?, ?, ?, ?, ?, ?, 1, 'single_use_link_unverified', ?, ?, ?, ?, ?)`
        ).run(
          submissionId,
          row.request_id,
          row.assignment_id,
          row.agent_uid,
          row.role,
          pngFilename,
          pngChecksum,
          parsed.data.language,
          row.template_version,
          ipHash,
          ua,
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
      const code = err instanceof Error ? err.message : 'SUBMIT_FAILED';
      if (code === 'TOKEN_NOT_FOUND') {
        res.status(404).json({ error: 'Signing link not found.' });
        return;
      }
      if (code === 'ALREADY_SIGNED') {
        res.status(409).json({ error: 'This signature has already been submitted.' });
        return;
      }
      if (code === 'REVOKED') {
        res.status(410).json({ error: 'This signing link has been revoked.' });
        return;
      }
      if (code === 'EXPIRED') {
        res.status(410).json({ error: 'This signing link has expired.' });
        return;
      }
      if (code === 'PRODUCTION_SIGNING_DISABLED') {
        res.status(403).json({ error: 'Production customer signing is disabled pending compliance approval.' });
        return;
      }
      res.status(500).json({ error: 'Failed to submit signature.' });
      return;
    }

    recordAuditEvent({
      actorUid: null,
      actorRole: 'signer',
      action: 'SIGNATURE_SUBMITTED',
      targetType: 'signature_request',
      targetId: txOutcome.requestId,
      details: {
        role: txOutcome.role,
        submissionId,
        language: parsed.data.language,
        identityVerified: false,
        identityMethod: 'single_use_link_unverified',
      },
    });

    // When all required signatures are collected, generate the printable PDF card using the original PDF template
    if (txOutcome.allSigned) {
      try {
        const template = db
          .prepare('SELECT * FROM pdf_templates WHERE template_id = ?')
          .get(txOutcome.templateId) as PdfTemplateRecord;
        const submissions = db
          .prepare('SELECT role, file_path FROM signature_submissions WHERE request_id = ?')
          .all(txOutcome.requestId) as Array<{ role: 'principal' | 'spouse'; file_path: string }>;

        const principalSub = submissions.find((s) => s.role === 'principal');
        const spouseSub =
          txOutcome.signatureMode === 'principal_and_spouse'
            ? submissions.find((s) => s.role === 'spouse')
            : undefined;

        const principalPng = principalSub
          ? fs.readFileSync(resolvePrivateFilePath('signatures', principalSub.file_path))
          : null;
        const spousePng = spouseSub
          ? fs.readFileSync(resolvePrivateFilePath('signatures', spouseSub.file_path))
          : null;

        const { pdfBuffer, checksumSha256 } = await generateSignatureCardPdf({
          template,
          principalPng,
          spousePng,
        });

        const documentId = `doc_${crypto.randomUUID().replace(/-/g, '')}`;
        const filename = `SignatureCard_${txOutcome.requestId}.pdf`;
        const storedName = `${documentId}_${filename}`;
        fs.writeFileSync(resolvePrivateFilePath('generated', storedName), pdfBuffer);

        db.prepare(
          `INSERT INTO generated_documents (
            document_id, request_id, agent_uid, template_id, template_version,
            file_path, checksum_sha256, filename, generated_at
          ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`
        ).run(
          documentId,
          txOutcome.requestId,
          txOutcome.agentUid,
          template.template_id,
          template.version,
          storedName,
          checksumSha256,
          filename,
          new Date().toISOString()
        );

        recordAuditEvent({
          actorUid: 'system',
          actorRole: 'system',
          action: 'PDF_GENERATED',
          targetType: 'generated_document',
          targetId: documentId,
          details: { requestId: txOutcome.requestId, templateVersion: template.version, checksumSha256 },
        });
      } catch (pdfErr) {
        recordAuditEvent({
          actorUid: 'system',
          actorRole: 'system',
          action: 'PDF_GENERATION_FAILED',
          targetType: 'signature_request',
          targetId: txOutcome.requestId,
          details: { error: pdfErr instanceof Error ? pdfErr.message : 'PDF generation error' },
        });
      }
    }

    res.status(201).json({
      ok: true,
      message: 'Thank you. Your signature has been submitted successfully.',
    });
  });

  // ---------------- ADMIN PORTAL ROUTES ----------------

  app.get('/api/admin/overview', authApiLimiter, requireAuth, requireAdmin, (_req: AuthenticatedRequest, res: Response) => {
    expireStaleRequests();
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
      .all();

    const monthlyActivity = db
      .prepare(
        `SELECT substr(created_at, 1, 7) as month, COUNT(*) as count
         FROM signature_requests
         GROUP BY substr(created_at, 1, 7)
         ORDER BY month DESC LIMIT 6`
      )
      .all();

    res.json({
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
    });
  });

  app.get('/api/admin/agents', authApiLimiter, requireAuth, requireAdmin, (req: AuthenticatedRequest, res: Response) => {
    const db = getDb();
    const search = typeof req.query.search === 'string' ? req.query.search.trim() : '';
    const status = typeof req.query.status === 'string' ? req.query.status.trim() : '';

    const where: string[] = ['1=1'];
    const args: unknown[] = [];
    if (search) {
      where.push('(agent_code LIKE ? OR full_name LIKE ? OR email LIKE ?)');
      args.push(`%${search}%`, `%${search}%`, `%${search}%`);
    }
    if (status && status !== 'all') {
      where.push('status = ?');
      args.push(status);
    }

    const agents = db
      .prepare(
        `SELECT a.*,
          (SELECT COUNT(*) FROM signature_requests r WHERE r.agent_uid = a.uid) as request_count
         FROM agents a
         WHERE ${where.join(' AND ')}
         ORDER BY a.created_at DESC`
      )
      .all(...args);

    res.json({ agents });
  });

  app.post('/api/admin/agents/:uid/status', authApiLimiter, requireAuth, requireAdmin, (req: AuthenticatedRequest, res: Response) => {
    const parsed = agentStatusUpdateSchema.safeParse(req.body);
    if (!parsed.success) {
      res.status(400).json({ error: parsed.error.issues[0]?.message || 'Invalid status update.' });
      return;
    }

    const db = getDb();
    const actor = req.actor!;
    const targetUid = String(req.params.uid);
    const agent = db.prepare('SELECT uid, agent_code, status FROM agents WHERE uid = ?').get(targetUid) as
      | { uid: string; agent_code: string; status: string }
      | undefined;

    if (!agent) {
      res.status(404).json({ error: 'Agent not found.' });
      return;
    }

    const now = new Date().toISOString();
    db.transaction(() => {
      db.prepare(
        `UPDATE agents SET status = ?, reviewed_by = ?, reviewed_at = ?, rejection_reason = ?, updated_at = ? WHERE uid = ?`
      ).run(
        parsed.data.status,
        actor.uid,
        now,
        parsed.data.status === 'rejected' ? parsed.data.rejectionReason || null : null,
        now,
        targetUid
      );
      db.prepare(`UPDATE users SET status = ?, updated_at = ? WHERE uid = ?`).run(
        parsed.data.status,
        now,
        targetUid
      );
    })();

    recordAuditEvent({
      actorUid: actor.uid,
      actorRole: 'admin',
      action: `AGENT_${parsed.data.status.toUpperCase()}`,
      targetType: 'agent',
      targetId: targetUid,
      details: { agentCode: agent.agent_code, previousStatus: agent.status, newStatus: parsed.data.status },
    });

    res.json({ ok: true, uid: targetUid, status: parsed.data.status });
  });

  app.get('/api/admin/agents/:uid/requests', authApiLimiter, requireAuth, requireAdmin, (req: AuthenticatedRequest, res: Response) => {
    const db = getDb();
    const rows = db
      .prepare('SELECT * FROM signature_requests WHERE agent_uid = ? ORDER BY created_at DESC')
      .all(req.params.uid);
    res.json({ requests: rows });
  });

  app.get('/api/admin/requests', authApiLimiter, requireAuth, requireAdmin, (req: AuthenticatedRequest, res: Response) => {
    expireStaleRequests();
    const db = getDb();
    const search = typeof req.query.search === 'string' ? req.query.search.trim() : '';
    const agentCode = typeof req.query.agentCode === 'string' ? req.query.agentCode.trim() : '';
    const status = typeof req.query.status === 'string' ? req.query.status.trim() : '';

    const where: string[] = ['1=1'];
    const args: unknown[] = [];
    if (search) {
      where.push('(r.customer_name LIKE ? OR r.request_id LIKE ?)');
      args.push(`%${search}%`, `%${search}%`);
    }
    if (agentCode) {
      where.push('r.agent_code LIKE ?');
      args.push(`%${agentCode}%`);
    }
    if (status && status !== 'all') {
      where.push('r.status = ?');
      args.push(status);
    }

    const items = db
      .prepare(
        `SELECT r.*,
          (SELECT document_id FROM generated_documents gd WHERE gd.request_id = r.request_id ORDER BY gd.generated_at DESC LIMIT 1) as document_id
         FROM signature_requests r
         WHERE ${where.join(' AND ')}
         ORDER BY r.created_at DESC LIMIT 200`
      )
      .all(...args);

    res.json({ items });
  });

  app.post('/api/admin/requests/:id/status', authApiLimiter, requireAuth, requireAdmin, (req: AuthenticatedRequest, res: Response) => {
    const schema = z.object({
      status: z.enum(['ready_for_review', 'completed', 'revoked']),
    });
    const parsed = schema.safeParse(req.body);
    if (!parsed.success) {
      res.status(400).json({ error: 'Invalid status transition.' });
      return;
    }

    const db = getDb();
    const actor = req.actor!;
    const reqRow = db
      .prepare('SELECT request_id, status FROM signature_requests WHERE request_id = ?')
      .get(req.params.id) as { request_id: string; status: string } | undefined;

    if (!reqRow) {
      res.status(404).json({ error: 'Request not found.' });
      return;
    }

    if (
      (parsed.data.status === 'ready_for_review' || parsed.data.status === 'completed') &&
      !['signatures_collected', 'ready_for_review'].includes(reqRow.status)
    ) {
      res.status(400).json({ error: 'All required signatures must be collected before compliance review or completion.' });
      return;
    }

    const now = new Date().toISOString();
    db.transaction(() => {
      db.prepare('UPDATE signature_requests SET status = ?, updated_at = ? WHERE request_id = ?').run(
        parsed.data.status,
        now,
        reqRow.request_id
      );
      if (parsed.data.status === 'revoked') {
        db.prepare(`UPDATE signer_assignments SET status = 'revoked' WHERE request_id = ? AND status = 'pending'`).run(
          reqRow.request_id
        );
        db.prepare(`UPDATE signing_tokens SET status = 'revoked', revoked_at = ? WHERE request_id = ? AND status = 'active'`).run(
          now,
          reqRow.request_id
        );
      }
    })();

    recordAuditEvent({
      actorUid: actor.uid,
      actorRole: 'admin',
      action: `REQUEST_${parsed.data.status.toUpperCase()}`,
      targetType: 'signature_request',
      targetId: reqRow.request_id,
      details: { previousStatus: reqRow.status, newStatus: parsed.data.status },
    });

    res.json({ ok: true, status: parsed.data.status });
  });

  app.get('/api/admin/documents', authApiLimiter, requireAuth, requireAdmin, (req: AuthenticatedRequest, res: Response) => {
    const db = getDb();
    const search = typeof req.query.search === 'string' ? req.query.search.trim() : '';
    const agentCode = typeof req.query.agentCode === 'string' ? req.query.agentCode.trim() : '';
    const status = typeof req.query.status === 'string' ? req.query.status.trim() : '';
    const dateFrom = typeof req.query.dateFrom === 'string' ? req.query.dateFrom.trim() : '';
    const dateTo = typeof req.query.dateTo === 'string' ? req.query.dateTo.trim() : '';

    const where: string[] = ['1=1'];
    const args: unknown[] = [];
    if (search) {
      where.push('(r.customer_name LIKE ? OR r.request_id LIKE ? OR d.filename LIKE ?)');
      args.push(`%${search}%`, `%${search}%`, `%${search}%`);
    }
    if (agentCode) {
      where.push('r.agent_code LIKE ?');
      args.push(`%${agentCode}%`);
    }
    if (status && status !== 'all') {
      where.push('r.status = ?');
      args.push(status);
    }
    if (dateFrom) {
      where.push('d.generated_at >= ?');
      args.push(dateFrom);
    }
    if (dateTo) {
      where.push('d.generated_at <= ?');
      args.push(`${dateTo}T23:59:59.999Z`);
    }

    const documents = db
      .prepare(
        `SELECT d.document_id, d.request_id, d.agent_uid, d.template_id, d.template_version,
                d.checksum_sha256, d.filename, d.generated_at,
                r.customer_name, r.agent_code, r.signature_mode, r.status as request_status, r.is_test_request
         FROM generated_documents d
         JOIN signature_requests r ON r.request_id = d.request_id
         WHERE ${where.join(' AND ')}
         ORDER BY d.generated_at DESC LIMIT 200`
      )
      .all(...args);

    res.json({ documents });
  });

  // Admin PDF Templates & Calibration Tool
  app.get('/api/admin/templates', authApiLimiter, requireAuth, requireAdmin, (_req: AuthenticatedRequest, res: Response) => {
    const db = getDb();
    const templates = db.prepare('SELECT * FROM pdf_templates ORDER BY version DESC').all() as PdfTemplateRecord[];
    res.json({
      templates: templates.map((t) => ({
        templateId: t.template_id,
        name: t.name,
        version: t.version,
        checksumSha256: t.checksum_sha256,
        pageWidth: t.page_width,
        pageHeight: t.page_height,
        rotation: t.rotation,
        principalBox: JSON.parse(t.principal_box_json) as SignatureBoxConfig,
        spouseBox: JSON.parse(t.spouse_box_json) as SignatureBoxConfig,
        isActive: t.is_active === 1,
        updatedBy: t.updated_by,
        createdAt: t.created_at,
      })),
    });
  });

  app.get('/api/admin/templates/:id/pdf', authApiLimiter, requireAuth, requireAdmin, (req: AuthenticatedRequest, res: Response) => {
    const db = getDb();
    const template = db.prepare('SELECT * FROM pdf_templates WHERE template_id = ?').get(req.params.id) as
      | PdfTemplateRecord
      | undefined;
    if (!template) {
      res.status(404).json({ error: 'Template not found.' });
      return;
    }
    try {
      const bytes = loadVerifiedTemplateBytes(template);
      res.setHeader('Content-Type', 'application/pdf');
      res.setHeader('Cache-Control', 'private, no-store');
      res.send(bytes);
    } catch (err) {
      res.status(503).json({
        error: err instanceof TemplateConfigError ? err.message : 'Template PDF unavailable.',
      });
    }
  });

  app.post('/api/admin/templates/upload', authApiLimiter, requireAuth, requireAdmin, async (req: AuthenticatedRequest, res: Response) => {
    const parsed = uploadTemplateSchema.safeParse(req.body);
    if (!parsed.success) {
      res.status(400).json({ error: parsed.error.issues[0]?.message || 'Invalid template upload.' });
      return;
    }

    const base64Clean = parsed.data.pdfBase64.replace(/^data:application\/pdf;base64,/, '');
    const pdfBytes = Buffer.from(base64Clean, 'base64');
    if (pdfBytes.length > 10 * 1024 * 1024) {
      res.status(400).json({ error: 'PDF template exceeds 10MB size limit.' });
      return;
    }
    if (pdfBytes.subarray(0, 5).toString('ascii') !== '%PDF-') {
      res.status(400).json({ error: 'Invalid PDF file header.' });
      return;
    }

    try {
      const pdfDoc = await PDFDocument.load(pdfBytes);
      if (pdfDoc.getPageCount() < 1) {
        res.status(400).json({ error: 'Uploaded PDF has no pages.' });
        return;
      }
      const page = pdfDoc.getPage(0);
      const size = page.getSize();
      const rotation = page.getRotation().angle;
      const checksum = sha256Buffer(pdfBytes);

      const db = getDb();
      const actor = req.actor!;
      const maxVerRow = db.prepare('SELECT MAX(version) as maxVer FROM pdf_templates').get() as { maxVer: number | null };
      const nextVer = (maxVerRow.maxVer ?? 0) + 1;
      const templateId = `tpl_janashakthi_v${nextVer}`;
      const filename = `${templateId}.pdf`;
      fs.writeFileSync(resolvePrivateFilePath('templates', filename), pdfBytes);

      const currentActive = getActiveTemplate();
      const principalBox = parsed.data.principalBox ??
        (currentActive ? JSON.parse(currentActive.principal_box_json) : { normX: 0.1274, normY: 0.794, normWidth: 0.2371, normHeight: 0.048 });
      const spouseBox = parsed.data.spouseBox ??
        (currentActive ? JSON.parse(currentActive.spouse_box_json) : { normX: 0.6895, normY: 0.794, normWidth: 0.1927, normHeight: 0.048 });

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
          parsed.data.name,
          nextVer,
          filename,
          checksum,
          size.width,
          size.height,
          rotation,
          JSON.stringify(principalBox),
          JSON.stringify(spouseBox),
          actor.uid,
          now
        );
      })();

      recordAuditEvent({
        actorUid: actor.uid,
        actorRole: 'admin',
        action: 'TEMPLATE_UPLOADED',
        targetType: 'pdf_template',
        targetId: templateId,
        details: { version: nextVer, checksum },
      });

      res.status(201).json({ templateId, version: nextVer, checksumSha256: checksum });
    } catch {
      res.status(400).json({ error: 'Unable to parse uploaded PDF document.' });
    }
  });

  app.post('/api/admin/templates/:id/calibrate', authApiLimiter, requireAuth, requireAdmin, (req: AuthenticatedRequest, res: Response) => {
    const parsed = calibrateSchema.safeParse(req.body);
    if (!parsed.success) {
      res.status(400).json({ error: parsed.error.issues[0]?.message || 'Invalid calibration coordinates.' });
      return;
    }

    const db = getDb();
    const actor = req.actor!;
    const sourceTpl = db.prepare('SELECT * FROM pdf_templates WHERE template_id = ?').get(req.params.id) as
      | PdfTemplateRecord
      | undefined;

    if (!sourceTpl) {
      res.status(404).json({ error: 'Template not found.' });
      return;
    }

    try {
      const bytes = loadVerifiedTemplateBytes(sourceTpl);
      const maxVerRow = db.prepare('SELECT MAX(version) as maxVer FROM pdf_templates').get() as { maxVer: number | null };
      const nextVer = (maxVerRow.maxVer ?? 0) + 1;
      const newTemplateId = `tpl_janashakthi_v${nextVer}`;
      const newFilename = `${newTemplateId}.pdf`;
      fs.writeFileSync(resolvePrivateFilePath('templates', newFilename), bytes);
      const now = new Date().toISOString();

      db.transaction(() => {
        if (parsed.data.activate) {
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
          parsed.data.name || sourceTpl.name,
          nextVer,
          newFilename,
          sourceTpl.checksum_sha256,
          sourceTpl.page_width,
          sourceTpl.page_height,
          sourceTpl.rotation,
          JSON.stringify(parsed.data.principalBox),
          JSON.stringify(parsed.data.spouseBox),
          parsed.data.activate ? 1 : 0,
          actor.uid,
          now
        );
      })();

      recordAuditEvent({
        actorUid: actor.uid,
        actorRole: 'admin',
        action: 'TEMPLATE_CALIBRATED',
        targetType: 'pdf_template',
        targetId: newTemplateId,
        details: { version: nextVer, sourceTemplateId: sourceTpl.template_id },
      });

      res.status(201).json({ templateId: newTemplateId, version: nextVer });
    } catch (err) {
      res.status(503).json({
        error: err instanceof Error ? err.message : 'Unable to save template calibration.',
      });
    }
  });

  app.post('/api/admin/templates/:id/test-pdf', authApiLimiter, requireAuth, requireAdmin, async (req: AuthenticatedRequest, res: Response) => {
    const db = getDb();
    const sourceTpl = db.prepare('SELECT * FROM pdf_templates WHERE template_id = ?').get(req.params.id) as
      | PdfTemplateRecord
      | undefined;
    if (!sourceTpl) {
      res.status(404).json({ error: 'Template not found.' });
      return;
    }

    const bodyBoxes = z
      .object({
        principalBox: boxSchema.optional(),
        spouseBox: boxSchema.optional(),
        includeSpouse: z.boolean().optional().default(true),
      })
      .safeParse(req.body || {});

    if (!bodyBoxes.success) {
      res.status(400).json({ error: 'Invalid test box coordinates.' });
      return;
    }

    const effectiveTemplate: PdfTemplateRecord = {
      ...sourceTpl,
      principal_box_json: bodyBoxes.data.principalBox
        ? JSON.stringify(bodyBoxes.data.principalBox)
        : sourceTpl.principal_box_json,
      spouse_box_json: bodyBoxes.data.spouseBox
        ? JSON.stringify(bodyBoxes.data.spouseBox)
        : sourceTpl.spouse_box_json,
    };

    try {
      const principalPng = createSyntheticSampleSignaturePng('principal');
      const spousePng = bodyBoxes.data.includeSpouse ? createSyntheticSampleSignaturePng('spouse') : null;
      const { pdfBuffer } = await generateSignatureCardPdf({
        template: effectiveTemplate,
        principalPng,
        spousePng,
      });

      res.setHeader('Content-Type', 'application/pdf');
      res.setHeader('Content-Disposition', `inline; filename="TestCalibration_v${sourceTpl.version}.pdf"`);
      res.setHeader('Cache-Control', 'private, no-store');
      res.send(pdfBuffer);
    } catch (err) {
      res.status(503).json({
        error: err instanceof Error ? err.message : 'Unable to generate test PDF.',
      });
    }
  });

  app.post('/api/admin/templates/:id/activate', authApiLimiter, requireAuth, requireAdmin, (req: AuthenticatedRequest, res: Response) => {
    const db = getDb();
    const actor = req.actor!;
    const target = db.prepare('SELECT template_id, version FROM pdf_templates WHERE template_id = ?').get(req.params.id) as
      | { template_id: string; version: number }
      | undefined;
    if (!target) {
      res.status(404).json({ error: 'Template not found.' });
      return;
    }
    db.transaction(() => {
      db.prepare('UPDATE pdf_templates SET is_active = 0').run();
      db.prepare('UPDATE pdf_templates SET is_active = 1 WHERE template_id = ?').run(target.template_id);
    })();

    recordAuditEvent({
      actorUid: actor.uid,
      actorRole: 'admin',
      action: 'TEMPLATE_ACTIVATED',
      targetType: 'pdf_template',
      targetId: target.template_id,
      details: { version: target.version },
    });

    res.json({ ok: true });
  });

  app.get('/api/admin/audit-logs', authApiLimiter, requireAuth, requireAdmin, (req: AuthenticatedRequest, res: Response) => {
    const db = getDb();
    const action = typeof req.query.action === 'string' ? req.query.action.trim() : '';
    const role = typeof req.query.role === 'string' ? req.query.role.trim() : '';

    const where: string[] = ['1=1'];
    const args: unknown[] = [];
    if (action) {
      where.push('action LIKE ?');
      args.push(`%${action}%`);
    }
    if (role && role !== 'all') {
      where.push('actor_role = ?');
      args.push(role);
    }

    const events = db
      .prepare(`SELECT * FROM audit_events WHERE ${where.join(' AND ')} ORDER BY created_at DESC LIMIT 200`)
      .all(...args);
    res.json({ events });
  });

  app.get('/api/admin/settings', authApiLimiter, requireAuth, requireAdmin, (_req: AuthenticatedRequest, res: Response) => {
    const s = getSettings();
    res.json({
      productionSigningEnabled: s.production_signing_enabled === 1,
      tokenExpiryHours: s.token_expiry_hours,
      dataRetentionDays: s.data_retention_days,
      agentCodePatterns: JSON.parse(s.agent_code_patterns_json) as string[],
      updatedBy: s.updated_by,
      updatedAt: s.updated_at,
    });
  });

  app.put('/api/admin/settings', authApiLimiter, requireAuth, requireAdmin, (req: AuthenticatedRequest, res: Response) => {
    const parsed = updateSettingsSchema.safeParse(req.body);
    if (!parsed.success) {
      res.status(400).json({ error: parsed.error.issues[0]?.message || 'Invalid settings payload.' });
      return;
    }

    // Validate regex patterns compile cleanly
    for (const pattern of parsed.data.agentCodePatterns) {
      try {
        new RegExp(pattern);
      } catch {
        res.status(400).json({ error: `Invalid regular expression pattern: ${pattern}` });
        return;
      }
    }

    const db = getDb();
    const actor = req.actor!;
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
      parsed.data.productionSigningEnabled ? 1 : 0,
      parsed.data.tokenExpiryHours,
      parsed.data.dataRetentionDays,
      JSON.stringify(parsed.data.agentCodePatterns),
      actor.uid,
      now
    );

    recordAuditEvent({
      actorUid: actor.uid,
      actorRole: 'admin',
      action: 'SYSTEM_SETTINGS_UPDATED',
      targetType: 'system_settings',
      targetId: 'global',
      details: {
        productionSigningEnabled: parsed.data.productionSigningEnabled,
        tokenExpiryHours: parsed.data.tokenExpiryHours,
        dataRetentionDays: parsed.data.dataRetentionDays,
      },
    });

    res.json({ ok: true });
  });
}
