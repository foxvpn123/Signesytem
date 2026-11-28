import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import type { Server } from 'node:http';
import { PDFDocument } from 'pdf-lib';
import { PNG } from 'pngjs';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { createApp } from '../server.ts';
import { resetRateLimiterForTesting } from '../server/auth.ts';
import { getDb, resetDbForTesting } from '../server/db.ts';
import { createSyntheticSampleSignaturePng } from '../server/pdf.ts';

function makeTestAuthHeader(payload: {
  uid: string;
  email: string;
  emailVerified: boolean;
  name?: string;
}): string {
  const encoded = Buffer.from(JSON.stringify(payload), 'utf8').toString('base64url');
  return `Bearer test-token:${encoded}`;
}

function pngBufferToDataUrl(buf: Buffer): string {
  return `data:image/png;base64,${buf.toString('base64')}`;
}

describe('Janashakthi SignFlow — End-to-End Security, Workflow & PDF Preservation Suite', () => {
  let tmpRoot: string;
  let server: Server;
  let baseUrl: string;

  const adminToken = makeTestAuthHeader({
    uid: 'admin-uid-1',
    email: 'foxvpninternet@gmail.com',
    emailVerified: true,
    name: 'Chief Compliance Admin',
  });
  const unverifiedAdminSpoofToken = makeTestAuthHeader({
    uid: 'spoof-uid-1',
    email: 'foxvpninternet@gmail.com',
    emailVerified: false,
  });
  const agentAToken = makeTestAuthHeader({
    uid: 'agent-uid-a',
    email: 'agent.a@janashakthi.test',
    emailVerified: true,
    name: 'Kamal Perera',
  });
  const agentBToken = makeTestAuthHeader({
    uid: 'agent-uid-b',
    email: 'agent.b@janashakthi.test',
    emailVerified: true,
    name: 'Nimali Silva',
  });

  beforeAll(async () => {
    tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'signflow-test-'));
    process.env.NODE_ENV = 'test';
    process.env.SIGNFLOW_TEST_AUTH = '1';
    process.env.SIGNFLOW_STORAGE_DIR = path.join(tmpRoot, 'storage');
    process.env.SIGNFLOW_DB_PATH = path.join(tmpRoot, 'storage', 'signflow.db');
    process.env.ADMIN_BOOTSTRAP_EMAIL = 'foxvpninternet@gmail.com';
    process.env.SIGNFLOW_TOKEN_PEPPER = 'test-pepper-256bit-key';

    resetDbForTesting();
    const app = createApp();
    await new Promise<void>((resolve) => {
      server = app.listen(0, '127.0.0.1', () => {
        const addr = server.address();
        if (addr && typeof addr === 'object') {
          baseUrl = `http://127.0.0.1:${addr.port}`;
        }
        resolve();
      });
    });
  });

  afterAll(async () => {
    await new Promise<void>((resolve) => server.close(() => resolve()));
    resetDbForTesting();
    fs.rmSync(tmpRoot, { recursive: true, force: true });
  });

  it('1. Production signing is disabled by default and blocks live production requests', async () => {
    const healthRes = await fetch(`${baseUrl}/api/health`);
    const health = await healthRes.json();
    expect(health.ok).toBe(true);
    expect(health.productionSigningEnabled).toBe(false);
    expect(health.templateConfigured).toBe(true);
  });

  it('2. Agent registration supports multiple code formats and rejects duplicates', async () => {
    // Register Agent A with AGL/L/1024
    const regA = await fetch(`${baseUrl}/api/auth/register-agent`, {
      method: 'POST',
      headers: { Authorization: agentAToken, 'Content-Type': 'application/json' },
      body: JSON.stringify({
        fullName: 'Kamal Perera',
        agentCode: ' agl/l/1024 ',
        mobile: '+94771234567',
      }),
    });
    expect(regA.status).toBe(201);
    const regAData = await regA.json();
    expect(regAData.status).toBe('pending_approval');
    expect(regAData.agentCode).toBe('AGL/L/1024');

    // Duplicate agent code rejected for Agent B
    const dupCode = await fetch(`${baseUrl}/api/auth/register-agent`, {
      method: 'POST',
      headers: { Authorization: agentBToken, 'Content-Type': 'application/json' },
      body: JSON.stringify({
        fullName: 'Nimali Silva',
        agentCode: 'AGL/L/1024',
        mobile: '+94779876543',
      }),
    });
    expect(dupCode.status).toBe(409);

    // Register Agent B with JLI/WP/0451
    const regB = await fetch(`${baseUrl}/api/auth/register-agent`, {
      method: 'POST',
      headers: { Authorization: agentBToken, 'Content-Type': 'application/json' },
      body: JSON.stringify({
        fullName: 'Nimali Silva',
        agentCode: 'JLI/WP/0451',
        mobile: '+94779876543',
      }),
    });
    expect(regB.status).toBe(201);
  });

  it('3. Unauthorized & pending agent access is prevented; spoofed unverified admin is denied', async () => {
    // Unauthenticated
    const unauth = await fetch(`${baseUrl}/api/agent/dashboard`);
    expect(unauth.status).toBe(401);

    // Pending agent cannot create signature requests
    const pendingCreate = await fetch(`${baseUrl}/api/agent/requests`, {
      method: 'POST',
      headers: { Authorization: agentAToken, 'Content-Type': 'application/json' },
      body: JSON.stringify({
        customerName: 'Test Customer',
        signatureMode: 'principal_only',
        isTestRequest: true,
      }),
    });
    expect(pendingCreate.status).toBe(403);

    // Unverified admin email spoof rejected
    const spoofAdmin = await fetch(`${baseUrl}/api/admin/overview`, {
      headers: { Authorization: unverifiedAdminSpoofToken },
    });
    expect(spoofAdmin.status).toBe(403);

    // Non-admin agent rejected from admin routes
    const agentAdmin = await fetch(`${baseUrl}/api/admin/overview`, {
      headers: { Authorization: agentAToken },
    });
    expect(agentAdmin.status).toBe(403);
  });

  it('4. Administrator approves both agents; live request still blocked until production signing enabled', async () => {
    for (const uid of ['agent-uid-a', 'agent-uid-b']) {
      const res = await fetch(`${baseUrl}/api/admin/agents/${uid}/status`, {
        method: 'POST',
        headers: { Authorization: adminToken, 'Content-Type': 'application/json' },
        body: JSON.stringify({ status: 'active' }),
      });
      expect(res.status).toBe(200);
    }

    // Live request (isTestRequest=false) blocked when productionSigningEnabled=false
    const blockedLive = await fetch(`${baseUrl}/api/agent/requests`, {
      method: 'POST',
      headers: { Authorization: agentAToken, 'Content-Type': 'application/json' },
      body: JSON.stringify({
        customerName: 'Real Customer',
        signatureMode: 'principal_only',
        isTestRequest: false,
      }),
    });
    expect(blockedLive.status).toBe(403);
    const errPayload = await blockedLive.json();
    expect(errPayload.code).toBe('PRODUCTION_SIGNING_DISABLED');
  });

  it('5. Single-signature workflow, agent data isolation, and unauthorized PDF download prevention', async () => {
    const createRes = await fetch(`${baseUrl}/api/agent/requests`, {
      method: 'POST',
      headers: { Authorization: agentAToken, 'Content-Type': 'application/json' },
      body: JSON.stringify({
        customerName: 'Synthetic Principal Only',
        signatureMode: 'principal_only',
        isTestRequest: true,
      }),
    });
    expect(createRes.status).toBe(201);
    const created = await createRes.json();
    expect(created.links).toHaveLength(1);
    expect(created.verificationPin).toBeUndefined();
    const requestId = created.request.request_id as string;
    const rawToken = created.links[0].signingUrl.split('/sign/')[1];

    // Agent B cannot access Agent A's request
    const crossAgent = await fetch(`${baseUrl}/api/agent/requests/${requestId}`, {
      headers: { Authorization: agentBToken },
    });
    expect(crossAgent.status).toBe(403);

    // Blank/missing signature rejected
    const blankPng = PNG.sync.write(new PNG({ width: 100, height: 40, colorType: 6 }));
    const blankRes = await fetch(`${baseUrl}/api/sign/${rawToken}`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        signatureDataUrl: pngBufferToDataUrl(blankPng),
        consentAccepted: true,
        language: 'si',
      }),
    });
    expect(blankRes.status).toBe(400);

    // Valid signature submission (without PIN)
    const sigPng = createSyntheticSampleSignaturePng('principal');
    const signRes = await fetch(`${baseUrl}/api/sign/${rawToken}`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        signatureDataUrl: pngBufferToDataUrl(sigPng),
        consentAccepted: true,
        language: 'si',
      }),
    });
    expect(signRes.status).toBe(201);
    const signBody = await signRes.json();
    expect(signBody.message).toBe('Thank you. Your signature has been submitted successfully.');

    // Link possession alone must not be recorded as verified customer identity
    const submissionRow = getDb()
      .prepare('SELECT identity_method FROM signature_submissions WHERE request_id = ?')
      .get(requestId) as { identity_method: string } | undefined;
    expect(submissionRow?.identity_method).toBe('single_use_link_unverified');

    // Duplicate submission prevented
    const dupRes = await fetch(`${baseUrl}/api/sign/${rawToken}`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        signatureDataUrl: pngBufferToDataUrl(sigPng),
        consentAccepted: true,
        language: 'en',
      }),
    });
    expect(dupRes.status).toBe(409);

    // Agent A sees signatures_collected & generated document; Agent B cannot authorize download
    const detailRes = await fetch(`${baseUrl}/api/agent/requests/${requestId}`, {
      headers: { Authorization: agentAToken },
    });
    const detail = await detailRes.json();
    expect(detail.request.status).toBe('signatures_collected');
    expect(detail.document).toBeTruthy();

    const docId = detail.document.document_id as string;
    const unauthDoc = await fetch(`${baseUrl}/api/documents/${docId}/download-token`, {
      method: 'POST',
      headers: { Authorization: agentBToken },
    });
    expect(unauthDoc.status).toBe(403);

    const authDoc = await fetch(`${baseUrl}/api/documents/${docId}/download-token`, {
      method: 'POST',
      headers: { Authorization: agentAToken },
    });
    expect(authDoc.status).toBe(200);
    const { url } = await authDoc.json();
    const pdfRes = await fetch(`${baseUrl}${url}`);
    expect(pdfRes.status).toBe(200);
    const pdfBytes = Buffer.from(await pdfRes.arrayBuffer());
    const loaded = await PDFDocument.load(pdfBytes);
    expect(loaded.getPageCount()).toBe(1);
    expect(loaded.getPage(0).getSize()).toEqual({ width: 595.28, height: 841.89 });
  });

  it('6. Dual-signature workflow, independent spouse signing, and pixel-by-pixel PDF visual preservation', async () => {
    const createRes = await fetch(`${baseUrl}/api/agent/requests`, {
      method: 'POST',
      headers: { Authorization: agentAToken, 'Content-Type': 'application/json' },
      body: JSON.stringify({
        customerName: 'Synthetic Principal & Spouse',
        signatureMode: 'principal_and_spouse',
        isTestRequest: true,
      }),
    });
    expect(createRes.status).toBe(201);
    const created = await createRes.json();
    expect(created.links).toHaveLength(2);

    const pToken = created.links.find((l: { role: string }) => l.role === 'principal').signingUrl.split('/sign/')[1];
    const sToken = created.links.find((l: { role: string }) => l.role === 'spouse').signingUrl.split('/sign/')[1];
    const requestId = created.request.request_id as string;

    // Submit Spouse first (independent order!) -> partially_signed
    const sRes = await fetch(`${baseUrl}/api/sign/${sToken}`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        signatureDataUrl: pngBufferToDataUrl(createSyntheticSampleSignaturePng('spouse')),
        consentAccepted: true,
        language: 'ta',
      }),
    });
    expect(sRes.status).toBe(201);

    const midDetail = await (
      await fetch(`${baseUrl}/api/agent/requests/${requestId}`, {
        headers: { Authorization: agentAToken },
      })
    ).json();
    expect(midDetail.request.status).toBe('partially_signed');
    expect(midDetail.document).toBeNull();

    // Submit Principal -> signatures_collected & PDF generated
    const pRes = await fetch(`${baseUrl}/api/sign/${pToken}`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        signatureDataUrl: pngBufferToDataUrl(createSyntheticSampleSignaturePng('principal')),
        consentAccepted: true,
        language: 'en',
      }),
    });
    expect(pRes.status).toBe(201);

    const finalDetail = await (
      await fetch(`${baseUrl}/api/agent/requests/${requestId}`, {
        headers: { Authorization: agentAToken },
      })
    ).json();
    expect(finalDetail.request.status).toBe('signatures_collected');
    expect(finalDetail.document).toBeTruthy();

    const dlTokenRes = await (
      await fetch(`${baseUrl}/api/documents/${finalDetail.document.document_id}/download-token`, {
        method: 'POST',
        headers: { Authorization: agentAToken },
      })
    ).json();
    const generatedPdfBytes = Buffer.from(
      await (await fetch(`${baseUrl}${dlTokenRes.url}`)).arrayBuffer()
    );

    // Visual pixel comparison via Ghostscript @ 150 DPI
    const genPdfPath = path.join(tmpRoot, 'generated_dual.pdf');
    const origPngPath = path.join(tmpRoot, 'orig_150.png');
    const genPngPath = path.join(tmpRoot, 'gen_150.png');
    fs.writeFileSync(genPdfPath, generatedPdfBytes);

    const origPdfPath = path.resolve(
      process.cwd(),
      'public/assets/aistudio/Signacher_card__b3f8d379.pdf'
    );
    execFileSync('gs', ['-dNOPAUSE', '-dBATCH', '-sDEVICE=png16m', '-r150', `-sOutputFile=${origPngPath}`, origPdfPath]);
    execFileSync('gs', ['-dNOPAUSE', '-dBATCH', '-sDEVICE=png16m', '-r150', `-sOutputFile=${genPngPath}`, genPdfPath]);

    const origPng = PNG.sync.read(fs.readFileSync(origPngPath));
    const genPng = PNG.sync.read(fs.readFileSync(genPngPath));
    expect(genPng.width).toBe(origPng.width);
    expect(genPng.height).toBe(origPng.height);

    // Normalized box bounds (+2px anti-aliasing padding)
    const inPrincipalBox = (x: number, y: number) =>
      x >= origPng.width * 0.125 &&
      x <= origPng.width * 0.367 &&
      y >= origPng.height * 0.79 &&
      y <= origPng.height * 0.845;

    const inSpouseBox = (x: number, y: number) =>
      x >= origPng.width * 0.687 &&
      x <= origPng.width * 0.885 &&
      y >= origPng.height * 0.79 &&
      y <= origPng.height * 0.845;

    let outsideChangedPixels = 0;
    let insidePrincipalChanged = 0;
    let insideSpouseChanged = 0;

    for (let y = 0; y < origPng.height; y++) {
      for (let x = 0; x < origPng.width; x++) {
        const idx = (y * origPng.width + x) * 4;
        const diff =
          Math.abs(origPng.data[idx] - genPng.data[idx]) +
          Math.abs(origPng.data[idx + 1] - genPng.data[idx + 1]) +
          Math.abs(origPng.data[idx + 2] - genPng.data[idx + 2]);

        if (diff > 15) {
          if (inPrincipalBox(x, y)) insidePrincipalChanged++;
          else if (inSpouseBox(x, y)) insideSpouseChanged++;
          else outsideChangedPixels++;
        }
      }
    }

    // Both signature placements rendered cleanly inside their target zones
    expect(insidePrincipalChanged).toBeGreaterThan(200);
    expect(insideSpouseChanged).toBeGreaterThan(200);
    // All pixels outside the two calibrated lower signature placement zones are unchanged
    expect(outsideChangedPixels).toBe(0);
  });

  it('7. Revoked and expired signing links are rejected', async () => {
    const createRes = await fetch(`${baseUrl}/api/agent/requests`, {
      method: 'POST',
      headers: { Authorization: agentAToken, 'Content-Type': 'application/json' },
      body: JSON.stringify({
        customerName: 'Revoke & Expire Test',
        signatureMode: 'principal_only',
        isTestRequest: true,
      }),
    });
    const created = await createRes.json();
    const requestId = created.request.request_id as string;
    const rawToken = created.links[0].signingUrl.split('/sign/')[1];

    // Revoke via agent
    const revRes = await fetch(`${baseUrl}/api/agent/requests/${requestId}/revoke`, {
      method: 'POST',
      headers: { Authorization: agentAToken },
    });
    expect(revRes.status).toBe(200);

    const getRevoked = await fetch(`${baseUrl}/api/sign/${rawToken}`);
    expect(getRevoked.status).toBe(410);

    // Create another request and force expiration in DB
    const expCreate = await (
      await fetch(`${baseUrl}/api/agent/requests`, {
        method: 'POST',
        headers: { Authorization: agentAToken, 'Content-Type': 'application/json' },
        body: JSON.stringify({
          customerName: 'Expired Test',
          signatureMode: 'principal_only',
          isTestRequest: true,
        }),
      })
    ).json();
    const expToken = expCreate.links[0].signingUrl.split('/sign/')[1];
    const pastIso = new Date(Date.now() - 3600_000).toISOString();
    getDb()
      .prepare('UPDATE signature_requests SET expires_at = ? WHERE request_id = ?')
      .run(pastIso, expCreate.request.request_id);
    getDb()
      .prepare('UPDATE signing_tokens SET expires_at = ? WHERE request_id = ?')
      .run(pastIso, expCreate.request.request_id);

    const getExpired = await fetch(`${baseUrl}/api/sign/${expToken}`);
    expect(getExpired.status).toBe(410);
  });

  it('8. Template calibration versioning & missing template configuration error handling', async () => {
    const templatesRes = await fetch(`${baseUrl}/api/admin/templates`, {
      headers: { Authorization: adminToken },
    });
    expect(templatesRes.status).toBe(200);
    const { templates } = await templatesRes.json();
    expect(templates.length).toBeGreaterThanOrEqual(1);
    const activeTpl = templates[0];

    // Save calibrated v2
    const calRes = await fetch(`${baseUrl}/api/admin/templates/${activeTpl.templateId}/calibrate`, {
      method: 'POST',
      headers: { Authorization: adminToken, 'Content-Type': 'application/json' },
      body: JSON.stringify({
        principalBox: activeTpl.principalBox,
        spouseBox: activeTpl.spouseBox,
        activate: true,
      }),
    });
    expect(calRes.status).toBe(201);
    const calBody = await calRes.json();
    expect(calBody.version).toBe(activeTpl.version + 1);

    // Generate test PDF from calibration tool
    const testPdfRes = await fetch(`${baseUrl}/api/admin/templates/${calBody.templateId}/test-pdf`, {
      method: 'POST',
      headers: { Authorization: adminToken, 'Content-Type': 'application/json' },
      body: JSON.stringify({ includeSpouse: true }),
    });
    expect(testPdfRes.status).toBe(200);
    expect(testPdfRes.headers.get('content-type')).toContain('application/pdf');

    // Simulate missing template file -> returns 503 TEMPLATE_CONFIGURATION_ERROR (never silent substitution)
    getDb()
      .prepare('UPDATE pdf_templates SET file_path = ? WHERE template_id = ?')
      .run('nonexistent_missing_template.pdf', calBody.templateId);

    const brokenReqRes = await fetch(`${baseUrl}/api/agent/requests`, {
      method: 'POST',
      headers: { Authorization: agentAToken, 'Content-Type': 'application/json' },
      body: JSON.stringify({
        customerName: 'Missing Template Check',
        signatureMode: 'principal_only',
        isTestRequest: true,
      }),
    });
    expect(brokenReqRes.status).toBe(503);
    const brokenErr = await brokenReqRes.json();
    expect(brokenErr.code).toBe('TEMPLATE_CONFIGURATION_ERROR');
  });

  it('9. Backward compatibility: migrates legacy DB with verification_code_hash and allows signing previously generated requests without PIN', async () => {
    const legacyDir = fs.mkdtempSync(path.join(os.tmpdir(), 'signflow-legacy-'));
    const prevStorage = process.env.SIGNFLOW_STORAGE_DIR;
    const prevDbPath = process.env.SIGNFLOW_DB_PATH;
    try {
      const legacyDbPath = path.join(legacyDir, 'legacy.db');
      const { default: Database } = await import('better-sqlite3');
      const crypto = await import('node:crypto');
      const legacyRawToken = crypto.randomBytes(32).toString('hex');
      const pepper = process.env.SIGNFLOW_TOKEN_PEPPER || 'test-pepper-256bit-key';
      const legacyTokenHash = crypto.createHash('sha256').update(`${legacyRawToken}:${pepper}`, 'utf8').digest('hex');
      const legacyPinHash = crypto.createHash('sha256').update(`4321:${pepper}`, 'utf8').digest('hex');
      const now = new Date().toISOString();
      const expiresAt = new Date(Date.now() + 24 * 3600 * 1000).toISOString();

      const rawDb = new Database(legacyDbPath);
      rawDb.exec(`
        CREATE TABLE signature_requests (
          request_id TEXT PRIMARY KEY,
          agent_uid TEXT NOT NULL,
          agent_code TEXT NOT NULL,
          customer_name TEXT NOT NULL,
          signature_mode TEXT NOT NULL,
          status TEXT NOT NULL,
          is_test_request INTEGER NOT NULL DEFAULT 0,
          template_id TEXT NOT NULL,
          template_version INTEGER NOT NULL,
          verification_code_hash TEXT NOT NULL,
          replaces_request_id TEXT,
          replaced_by_request_id TEXT,
          expires_at TEXT NOT NULL,
          created_at TEXT NOT NULL,
          updated_at TEXT NOT NULL
        );
        CREATE TABLE signer_assignments (
          assignment_id TEXT PRIMARY KEY,
          request_id TEXT NOT NULL,
          agent_uid TEXT NOT NULL,
          role TEXT NOT NULL,
          status TEXT NOT NULL,
          signed_at TEXT,
          created_at TEXT NOT NULL
        );
        CREATE TABLE signing_tokens (
          token_id TEXT PRIMARY KEY,
          token_hash TEXT NOT NULL UNIQUE,
          request_id TEXT NOT NULL,
          assignment_id TEXT NOT NULL,
          role TEXT NOT NULL,
          status TEXT NOT NULL,
          expires_at TEXT NOT NULL,
          used_at TEXT,
          revoked_at TEXT,
          created_at TEXT NOT NULL
        );
      `);
      rawDb.prepare(
        `INSERT INTO signature_requests (
          request_id, agent_uid, agent_code, customer_name, signature_mode, status,
          is_test_request, template_id, template_version, verification_code_hash,
          expires_at, created_at, updated_at
        ) VALUES ('REQ-LEGACY-001', 'agent-uid-a', 'AGL/L/1024', 'Legacy Customer', 'principal_only', 'pending', 1, 'tpl_janashakthi_v1', 1, ?, ?, ?, ?)`
      ).run(legacyPinHash, expiresAt, now, now);
      rawDb.prepare(
        `INSERT INTO signer_assignments (assignment_id, request_id, agent_uid, role, status, created_at)
         VALUES ('asg_legacy_1', 'REQ-LEGACY-001', 'agent-uid-a', 'principal', 'pending', ?)`
      ).run(now);
      rawDb.prepare(
        `INSERT INTO signing_tokens (token_id, token_hash, request_id, assignment_id, role, status, expires_at, created_at)
         VALUES ('tok_legacy_1', ?, 'REQ-LEGACY-001', 'asg_legacy_1', 'principal', 'active', ?, ?)`
      ).run(legacyTokenHash, expiresAt, now);
      rawDb.close();

      // Switch server DB to the legacy DB and verify migration + signing without PIN
      resetDbForTesting();
      process.env.SIGNFLOW_STORAGE_DIR = legacyDir;
      process.env.SIGNFLOW_DB_PATH = legacyDbPath;

      const migratedDb = getDb();
      const cols = migratedDb.prepare("PRAGMA table_info('signature_requests')").all() as Array<{ name: string }>;
      expect(cols.some((c) => c.name === 'verification_code_hash')).toBe(false);

      const getRes = await fetch(`${baseUrl}/api/sign/${legacyRawToken}`);
      expect(getRes.status).toBe(200);

      const postRes = await fetch(`${baseUrl}/api/sign/${legacyRawToken}`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          signatureDataUrl: pngBufferToDataUrl(createSyntheticSampleSignaturePng('principal')),
          consentAccepted: true,
          language: 'en',
        }),
      });
      expect(postRes.status).toBe(201);
    } finally {
      resetDbForTesting();
      process.env.SIGNFLOW_STORAGE_DIR = prevStorage;
      process.env.SIGNFLOW_DB_PATH = prevDbPath;
      fs.rmSync(legacyDir, { recursive: true, force: true });
    }
  });

  it('10. Agent Code + Password registration, login, admin isolation, forgot-password, and rate limiting', async () => {
    resetRateLimiterForTesting();

    // Register pending agent via public endpoint
    const regRes = await fetch(`${baseUrl}/api/auth/agent-register`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        fullName: 'Kasun Bandara',
        agentCode: ' agl / l / 7788 ',
        email: 'kasun.bandara@janashakthi.test',
        mobile: '+94775556677',
        password: 'KasunPassword99!',
        confirmPassword: 'KasunPassword99!',
      }),
    });
    expect(regRes.status).toBe(201);
    const regData = await regRes.json();
    expect(regData.agentCode).toBe('AGL/L/7788');
    expect(regData.status).toBe('pending_approval');

    // Duplicate email rejected
    const dupEmailRes = await fetch(`${baseUrl}/api/auth/agent-register`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        fullName: 'Another Name',
        agentCode: 'AGL/L/7789',
        email: 'kasun.bandara@janashakthi.test',
        mobile: '+94775550000',
        password: 'KasunPassword99!',
        confirmPassword: 'KasunPassword99!',
      }),
    });
    expect(dupEmailRes.status).toBe(409);

    // Pending account denied login
    const pendingLogin = await fetch(`${baseUrl}/api/auth/agent-login`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ agentCode: 'AGL/L/7788', password: 'KasunPassword99!' }),
    });
    expect(pendingLogin.status).toBe(403);
    expect((await pendingLogin.json()).code).toBe('AGENT_PENDING_APPROVAL');

    // Approve agent
    const agentRow = getDb()
      .prepare('SELECT uid FROM agents WHERE agent_code_normalized = ?')
      .get('AGL/L/7788') as { uid: string };
    const approveRes = await fetch(`${baseUrl}/api/admin/agents/${agentRow.uid}/status`, {
      method: 'POST',
      headers: { Authorization: adminToken, 'Content-Type': 'application/json' },
      body: JSON.stringify({ status: 'active' }),
    });
    expect(approveRes.status).toBe(200);

    // Successful agent code login -> accesses agent dashboard, blocked from admin dashboard
    const loginRes = await fetch(`${baseUrl}/api/auth/agent-login`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ agentCode: 'agl/l/7788', password: 'KasunPassword99!' }),
    });
    expect(loginRes.status).toBe(200);
    const loginData = await loginRes.json();
    expect(loginData.customToken).toBeTruthy();

    const dashRes = await fetch(`${baseUrl}/api/agent/dashboard`, {
      headers: { Authorization: `Bearer ${loginData.customToken}` },
    });
    expect(dashRes.status).toBe(200);

    const adminBlockRes = await fetch(`${baseUrl}/api/admin/overview`, {
      headers: { Authorization: `Bearer ${loginData.customToken}` },
    });
    expect(adminBlockRes.status).toBe(403);

    // Forgot password returns generic 200 without revealing email
    const forgotRes = await fetch(`${baseUrl}/api/auth/forgot-password`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ agentCode: 'AGL/L/7788' }),
    });
    expect(forgotRes.status).toBe(200);
    const forgotText = await forgotRes.text();
    expect(forgotText).not.toContain('kasun.bandara');

    // Repeated wrong-password attempts trigger 429 rate limiting
    let saw429 = false;
    for (let i = 0; i < 12; i++) {
      const attempt = await fetch(`${baseUrl}/api/auth/agent-login`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ agentCode: 'AGL/L/7788', password: 'WrongPassword!' }),
      });
      if (attempt.status === 429) {
        saw429 = true;
        break;
      }
      expect(attempt.status).toBe(401);
    }
    expect(saw429).toBe(true);
    resetRateLimiterForTesting();
  });

  it('11. Compact agent code (AGL00004545) and sanitized 400 error handling work on SQLite store', async () => {
    resetRateLimiterForTesting();

    const regCompact = await fetch(`${baseUrl}/api/auth/agent-register`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        fullName: 'Compact Code Agent',
        agentCode: ' agl00004545 ',
        email: 'compact.agent@janashakthi.test',
        mobile: '0704303045',
        password: 'CompactPassword123!',
        confirmPassword: 'CompactPassword123!',
      }),
    });
    expect(regCompact.status).toBe(201);
    const compactBody = await regCompact.json();
    expect(compactBody.agentCode).toBe('AGL00004545');
    expect(compactBody.status).toBe('pending_approval');

    const badCode = await fetch(`${baseUrl}/api/auth/agent-register`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        fullName: 'Bad Code Agent',
        agentCode: '$$bad$$',
        email: 'bad.code@janashakthi.test',
        mobile: '0704303046',
        password: 'CompactPassword123!',
        confirmPassword: 'CompactPassword123!',
      }),
    });
    expect(badCode.status).toBe(400);
    expect((await badCode.json()).code).toBe('INVALID_AGENT_CODE');

    resetRateLimiterForTesting();
  });
});
