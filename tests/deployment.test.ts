import fs from 'node:fs';
import http, { type Server } from 'node:http';
import path from 'node:path';
import type { Firestore } from 'firebase-admin/firestore';
import { FieldValue, Timestamp } from 'firebase-admin/firestore';
import { PDFDocument } from 'pdf-lib';
import { afterAll, afterEach, describe, expect, it } from 'vitest';
import handler from '../api/index.ts';
import catchAllHandler from '../api/[...route].ts';
import { resetRateLimiterForTesting } from '../server/auth.ts';
import {
  FirebaseConfigurationError,
  getFirebaseAdminDiagnostics,
  normalizePrivateKey,
  parseServiceAccountJsonString,
  resetFirebaseAdminForTesting,
  setFirebaseAuthGatewayForTesting,
} from '../server/firebaseAdmin.ts';
import { FirestoreSignFlowStore } from '../server/firestoreStore.ts';
import { createSyntheticSampleSignaturePng } from '../server/pdf.ts';
import { LEGACY_DEFAULT_AGENT_CODE_PATTERNS } from '../server/shared.ts';
import { resetStoreForTesting, setStoreForTesting } from '../server/store.ts';

function makeTestAuthHeader(payload: {
  uid: string;
  email: string;
  emailVerified: boolean;
  name?: string;
}): string {
  const encoded = Buffer.from(JSON.stringify(payload), 'utf8').toString('base64url');
  return `Bearer test-token:${encoded}`;
}

function resolveSentinelValues(obj: Record<string, unknown>): Record<string, unknown> {
  const out: Record<string, unknown> = {};
  for (const [k, v] of Object.entries(obj)) {
    if (v === FieldValue.serverTimestamp() || (v && typeof v === 'object' && v.constructor?.name === 'ServerTimestampTransform')) {
      out[k] = Timestamp.now();
    } else if (v && typeof v === 'object' && !Array.isArray(v) && !(v instanceof Timestamp) && !(v instanceof Date)) {
      out[k] = resolveSentinelValues(v as Record<string, unknown>);
    } else {
      out[k] = v;
    }
  }
  return out;
}

function createInMemoryFirestore() {
  const store = new Map<string, Map<string, Record<string, unknown>>>();

  const getCol = (name: string) => {
    let col = store.get(name);
    if (!col) {
      col = new Map();
      store.set(name, col);
    }
    return col;
  };

  const makeDocRef = (colName: string, docId: string) => ({
    id: docId,
    path: `${colName}/${docId}`,
    async get() {
      const data = getCol(colName).get(docId);
      return {
        id: docId,
        ref: this,
        exists: data !== undefined,
        data: () => (data ? { ...data } : undefined),
      };
    },
    async set(data: Record<string, unknown>, options?: { merge?: boolean }) {
      const col = getCol(colName);
      const clean = resolveSentinelValues(data);
      if (options?.merge && col.has(docId)) {
        col.set(docId, { ...col.get(docId)!, ...clean });
      } else {
        col.set(docId, clean);
      }
    },
    async update(data: Record<string, unknown>) {
      const col = getCol(colName);
      const existing = col.get(docId);
      if (!existing) throw new Error(`Document ${colName}/${docId} does not exist`);
      col.set(docId, { ...existing, ...resolveSentinelValues(data) });
    },
  });

  const makeQuery = (
    colName: string,
    filters: Array<{ field: string; op: string; value: unknown }> = [],
    order?: { field: string; dir: 'asc' | 'desc' },
    maxLimit?: number
  ) => ({
    where(field: string, op: string, value: unknown) {
      return makeQuery(colName, [...filters, { field, op, value }], order, maxLimit);
    },
    orderBy(field: string, dir: 'asc' | 'desc' = 'asc') {
      return makeQuery(colName, filters, { field, dir }, maxLimit);
    },
    limit(n: number) {
      return makeQuery(colName, filters, order, n);
    },
    async get() {
      const col = getCol(colName);
      let docs = Array.from(col.entries())
        .filter(([, data]) =>
          filters.every((f) => {
            const val = data[f.field];
            if (f.op === '==') return val === f.value;
            if (f.op === 'in' && Array.isArray(f.value)) return f.value.includes(val);
            return false;
          })
        )
        .map(([id, data]) => ({
          id,
          ref: makeDocRef(colName, id),
          exists: true,
          data: () => ({ ...data }),
        }));

      if (order) {
        docs.sort((a, b) => {
          const av = a.data()[order.field];
          const bv = b.data()[order.field];
          const aMs = av instanceof Timestamp ? av.toMillis() : String(av || '');
          const bMs = bv instanceof Timestamp ? bv.toMillis() : String(bv || '');
          if (aMs < bMs) return order.dir === 'asc' ? -1 : 1;
          if (aMs > bMs) return order.dir === 'asc' ? 1 : -1;
          return 0;
        });
      }
      if (typeof maxLimit === 'number') {
        docs = docs.slice(0, maxLimit);
      }
      return {
        empty: docs.length === 0,
        docs,
      };
    },
  });

  const db = {
    collection(colName: string) {
      return {
        doc: (docId: string) => makeDocRef(colName, docId),
        ...makeQuery(colName),
      };
    },
    batch() {
      const ops: Array<() => Promise<void>> = [];
      return {
        update(ref: ReturnType<typeof makeDocRef>, data: Record<string, unknown>) {
          ops.push(() => ref.update(data));
        },
        async commit() {
          for (const op of ops) await op();
        },
      };
    },
    async runTransaction<T>(fn: (tx: unknown) => Promise<T>): Promise<T> {
      const tx = {
        get: (target: { get: () => Promise<unknown> }) => target.get(),
        set: (ref: ReturnType<typeof makeDocRef>, data: Record<string, unknown>, options?: { merge?: boolean }) =>
          ref.set(data, options),
        update: (ref: ReturnType<typeof makeDocRef>, data: Record<string, unknown>) => ref.update(data),
      };
      return fn(tx);
    },
  };

  return db as unknown as Firestore;
}

function createInMemoryStorageBucket() {
  const objects = new Map<string, Buffer>();

  const bucket = {
    objects,
    async exists(): Promise<[boolean]> {
      return [true];
    },
    file(key: string) {
      return {
        async exists(): Promise<[boolean]> {
          return [objects.has(key)];
        },
        async save(buf: Buffer) {
          objects.set(key, Buffer.from(buf));
        },
        async download(): Promise<[Buffer]> {
          const buf = objects.get(key);
          if (!buf) throw new Error(`Missing bucket object: ${key}`);
          return [Buffer.from(buf)];
        },
        async delete() {
          objects.delete(key);
        },
      };
    },
  };

  return bucket;
}

describe('Janashakthi SignFlow — Vercel Serverless Routing, Firebase Store & Deployment Audit', () => {
  const originalEnv = { ...process.env };
  const servers: Server[] = [];

  async function startVercelHandlerServer(
    targetHandler: typeof handler = handler
  ): Promise<{ baseUrl: string }> {
    const server = http.createServer((req, res) => {
      void targetHandler(
        req as unknown as Parameters<typeof handler>[0],
        res as unknown as Parameters<typeof handler>[1]
      );
    });
    servers.push(server);
    await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', () => resolve()));
    const addr = server.address();
    if (!addr || typeof addr !== 'object') {
      throw new Error('Failed to bind test server');
    }
    return { baseUrl: `http://127.0.0.1:${addr.port}` };
  }

  afterEach(() => {
    setStoreForTesting(null);
    resetStoreForTesting();
    resetFirebaseAdminForTesting();
    resetRateLimiterForTesting();
    process.env = { ...originalEnv };
  });

  afterAll(async () => {
    for (const s of servers) {
      await new Promise<void>((resolve) => s.close(() => resolve()));
    }
  });

  it('1. vercel.json routes /api and /api/* to the Express serverless function and excludes /api from SPA index.html fallback', () => {
    const raw = fs.readFileSync(path.resolve(process.cwd(), 'vercel.json'), 'utf8');
    const config = JSON.parse(raw) as {
      outputDirectory: string;
      functions: Record<string, { includeFiles?: string }>;
      rewrites: Array<{ source: string; destination: string }>;
    };

    expect(config.outputDirectory).toBe('dist');
    expect(config.functions['api/**/*.ts']).toBeDefined();
    expect(config.functions['api/**/*.ts'].includeFiles).toContain('firebase-applet-config.json');
    expect(config.functions['api/**/*.ts'].includeFiles).toContain('public/assets/aistudio/**');

    const apiExact = config.rewrites.find((r) => r.source === '/api');
    const apiWildcard = config.rewrites.find((r) => r.source === '/api/(.*)');
    const spaFallback = config.rewrites.find((r) => r.destination === '/index.html');

    expect(apiExact?.destination).toBe('/api/index');
    expect(apiWildcard?.destination).toBe('/api/index');
    expect(spaFallback).toBeDefined();

    // Verify SPA rewrite negative lookahead does NOT match /api paths
    const spaRegex = new RegExp(`^${spaFallback!.source}$`);
    expect(spaRegex.test('/api')).toBe(false);
    expect(spaRegex.test('/api/auth/register-agent')).toBe(false);
    expect(spaRegex.test('/api/health')).toBe(false);
    expect(spaRegex.test('/register')).toBe(true);
    expect(spaRegex.test('/sign/abc123')).toBe(true);
  });

  it('2. Production mode enforces persistent Firebase + SIGNFLOW_TOKEN_PEPPER and returns safe degraded health + JSON 404 without secrets', async () => {
    process.env.NODE_ENV = 'test';
    process.env.VERCEL = '1';
    process.env.SIGNFLOW_TEST_AUTH = '1';
    delete process.env.SIGNFLOW_STORAGE_BACKEND;
    delete process.env.FIREBASE_SERVICE_ACCOUNT_JSON;
    delete process.env.FIREBASE_CLIENT_EMAIL;
    delete process.env.FIREBASE_PRIVATE_KEY;
    delete process.env.SIGNFLOW_TOKEN_PEPPER;

    resetStoreForTesting();
    resetFirebaseAdminForTesting();

    const { baseUrl } = await startVercelHandlerServer();

    const healthRes = await fetch(`${baseUrl}/api/health`);
    expect(healthRes.status).toBe(503);
    const healthText = await healthRes.text();
    const health = JSON.parse(healthText);
    expect(health.ok).toBe(false);
    expect(health.status).toBe('degraded');
    expect(health.backend).toBe('firebase');
    expect(health.checks.firebaseAdminConfigured).toBe(false);
    expect(health.checks.tokenPepperConfigured).toBe(false);
    expect(health.templateConfigured).toBe(false);
    expect(healthText).not.toContain('BEGIN PRIVATE KEY');

    // Unknown /api/* routes must return JSON 404, never HTML
    const missingApiRes = await fetch(`${baseUrl}/api/does-not-exist`);
    expect(missingApiRes.status).toBe(404);
    expect(missingApiRes.headers.get('content-type')).toContain('application/json');
    const missingPayload = await missingApiRes.json();
    expect(missingPayload.error).toBe('API endpoint not found.');

    // Authenticated register-agent without Firebase config fails cleanly with JSON 503 (never HTML 404)
    const regRes = await fetch(`${baseUrl}/api/auth/register-agent`, {
      method: 'POST',
      headers: {
        Authorization: makeTestAuthHeader({
          uid: 'agent-prod-1',
          email: 'prod.agent@janashakthi.test',
          emailVerified: true,
        }),
        'Content-Type': 'application/json',
      },
      body: JSON.stringify({
        fullName: 'Prod Agent',
        agentCode: 'AGL/L/9999',
        mobile: '+94770001122',
      }),
    });
    expect(regRes.status).toBe(503);
    const regPayload = await regRes.json();
    expect(regPayload.code).toBe('SERVER_CONFIGURATION_ERROR');
  });

  it('3. End-to-end Vercel handler + FirestoreSignFlowStore flow (register, approve, proxy signing URL, submit, PDF generation & download)', async () => {
    process.env.NODE_ENV = 'test';
    process.env.SIGNFLOW_TEST_AUTH = '1';
    process.env.ADMIN_BOOTSTRAP_EMAIL = 'foxvpninternet@gmail.com';
    process.env.SIGNFLOW_TOKEN_PEPPER = 'test-prod-pepper-0123456789abcdef0123456789';
    // Even if APP_URL has localhost, reverse-proxy headers on Vercel must win
    process.env.APP_URL = 'http://localhost:3000';

    const fakeDb = createInMemoryFirestore();
    const fakeBucket = createInMemoryStorageBucket();
    const firebaseStore = new FirestoreSignFlowStore({
      firestore: fakeDb,
      bucket: fakeBucket as unknown as ReturnType<
        typeof import('../server/firebaseAdmin.ts').getAdminStorageBucket
      >,
      firebaseConfiguredOverride: true,
    });
    await firebaseStore.init();
    setStoreForTesting(firebaseStore);

    const { baseUrl } = await startVercelHandlerServer();

    const adminAuth = makeTestAuthHeader({
      uid: 'admin-fs-1',
      email: 'foxvpninternet@gmail.com',
      emailVerified: true,
      name: 'Compliance Admin',
    });
    const agentAuth = makeTestAuthHeader({
      uid: 'agent-fs-1',
      email: 'kamal.fs@janashakthi.test',
      emailVerified: true,
      name: 'Kamal Perera',
    });
    const otherAgentAuth = makeTestAuthHeader({
      uid: 'agent-fs-2',
      email: 'nimali.fs@janashakthi.test',
      emailVerified: true,
      name: 'Nimali Silva',
    });

    // 1. Health check succeeds with firebase backend + active bootstrapped template
    const healthRes = await fetch(`${baseUrl}/api/health`);
    expect(healthRes.status).toBe(200);
    const health = await healthRes.json();
    expect(health.ok).toBe(true);
    expect(health.backend).toBe('firebase');
    expect(health.checks.database).toBe(true);
    expect(health.checks.storage).toBe(true);
    expect(health.checks.templateConfigured).toBe(true);
    expect(health.activeTemplateVersion).toBe(1);
    expect(fakeBucket.objects.has('private/templates/tpl_janashakthi_v1.pdf')).toBe(true);

    // 2. Register agent + verify duplicate code lock rejects second user
    const regRes = await fetch(`${baseUrl}/api/auth/register-agent`, {
      method: 'POST',
      headers: { Authorization: agentAuth, 'Content-Type': 'application/json' },
      body: JSON.stringify({
        fullName: 'Kamal Perera',
        agentCode: 'agl/l/2048',
        mobile: '+94771234567',
      }),
    });
    expect(regRes.status).toBe(201);
    const regJson = await regRes.json();
    expect(regJson.status).toBe('pending_approval');
    expect(regJson.agentCode).toBe('AGL/L/2048');

    const dupCodeRes = await fetch(`${baseUrl}/api/auth/register-agent`, {
      method: 'POST',
      headers: { Authorization: otherAgentAuth, 'Content-Type': 'application/json' },
      body: JSON.stringify({
        fullName: 'Nimali Silva',
        agentCode: 'AGL/L/2048',
        mobile: '+94779999999',
      }),
    });
    expect(dupCodeRes.status).toBe(409);

    // 3. Approve agent as admin
    const approveRes = await fetch(`${baseUrl}/api/admin/agents/agent-fs-1/status`, {
      method: 'POST',
      headers: { Authorization: adminAuth, 'Content-Type': 'application/json' },
      body: JSON.stringify({ status: 'active' }),
    });
    expect(approveRes.status).toBe(200);

    // 4. Verify /api/auth/me resolves active agent status
    const meRes = await fetch(`${baseUrl}/api/auth/me`, {
      headers: { Authorization: agentAuth },
    });
    expect(meRes.status).toBe(200);
    const meJson = await meRes.json();
    expect(meJson.actor.role).toBe('agent');
    expect(meJson.actor.agentStatus).toBe('active');

    // 5. Create signature request behind Vercel x-forwarded-* headers -> signing links use production domain, NOT localhost
    const createReqRes = await fetch(`${baseUrl}/api/agent/requests`, {
      method: 'POST',
      headers: {
        Authorization: agentAuth,
        'Content-Type': 'application/json',
        'x-forwarded-host': 'signflow-three-omega.vercel.app',
        'x-forwarded-proto': 'https',
      },
      body: JSON.stringify({
        customerName: 'Ruwan Wickramasinghe',
        signatureMode: 'principal_only',
        isTestRequest: true,
      }),
    });
    expect(createReqRes.status).toBe(201);
    const createdReq = await createReqRes.json();
    const requestId = createdReq.request.request_id as string;
    const signingUrl: string = createdReq.links[0].signingUrl;
    expect(signingUrl.startsWith('https://signflow-three-omega.vercel.app/sign/')).toBe(true);
    expect(signingUrl).not.toContain('localhost');
    const rawToken = signingUrl.split('/sign/')[1];

    // 6. Customer fetches signing metadata and official declaration document
    const metaRes = await fetch(`${baseUrl}/api/sign/${rawToken}`);
    expect(metaRes.status).toBe(200);
    const metaJson = await metaRes.json();
    expect(metaJson.role).toBe('principal');
    expect(metaJson.isTestRequest).toBe(true);

    const docViewRes = await fetch(`${baseUrl}/api/sign/${rawToken}/document`);
    expect(docViewRes.status).toBe(200);
    expect(docViewRes.headers.get('content-type')).toContain('application/pdf');

    // 7. Customer submits handwritten PNG signature -> atomic Firestore transaction + Cloud Storage PDF generation
    const pngBuf = createSyntheticSampleSignaturePng('principal');
    const submitRes = await fetch(`${baseUrl}/api/sign/${rawToken}`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        signatureDataUrl: `data:image/png;base64,${pngBuf.toString('base64')}`,
        consentAccepted: true,
        language: 'si',
      }),
    });
    expect(submitRes.status).toBe(201);
    const submitJson = await submitRes.json();
    expect(submitJson.ok).toBe(true);

    // Verify generated document exists in Firestore + private Cloud Storage via agent detail endpoint
    const detailRes = await fetch(`${baseUrl}/api/agent/requests/${requestId}`, {
      headers: { Authorization: agentAuth },
    });
    expect(detailRes.status).toBe(200);
    const detailJson = await detailRes.json();
    expect(detailJson.request.status).toBe('signatures_collected');
    expect(detailJson.document?.document_id).toBeTruthy();
    const documentId = detailJson.document.document_id as string;

    // 8. Replay submission using same single-use token is rejected
    const replayRes = await fetch(`${baseUrl}/api/sign/${rawToken}`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        signatureDataUrl: `data:image/png;base64,${pngBuf.toString('base64')}`,
        consentAccepted: true,
        language: 'en',
      }),
    });
    expect(replayRes.status).toBe(409);

    // 9. Agent obtains 60s HMAC download token and streams PDF from private Cloud Storage
    const dlTokenRes = await fetch(`${baseUrl}/api/documents/${documentId}/download-token`, {
      method: 'POST',
      headers: { Authorization: agentAuth },
    });
    expect(dlTokenRes.status).toBe(200);
    const dlTokenJson = await dlTokenRes.json();
    expect(dlTokenJson.url).toContain('/api/documents/stream/');

    const pdfDownloadRes = await fetch(`${baseUrl}${dlTokenJson.url}?download=1`);
    expect(pdfDownloadRes.status).toBe(200);
    expect(pdfDownloadRes.headers.get('content-type')).toContain('application/pdf');
    const pdfBytes = Buffer.from(await pdfDownloadRes.arrayBuffer());
    const loadedPdf = await PDFDocument.load(pdfBytes);
    expect(loadedPdf.getPageCount()).toBe(1);
    const size = loadedPdf.getPage(0).getSize();
    expect(Math.round(size.width)).toBe(595);
    expect(Math.round(size.height)).toBe(842);
  });

  it('4. Firebase Agent Code registration, login, custom token issuance, status checks, forgot-password, and legacy account migration', async () => {
    process.env.NODE_ENV = 'test';
    process.env.SIGNFLOW_TEST_AUTH = '1';
    process.env.ADMIN_BOOTSTRAP_EMAIL = 'foxvpninternet@gmail.com';
    process.env.SIGNFLOW_TOKEN_PEPPER = 'test-prod-pepper-0123456789abcdef0123456789';

    const fakeDb = createInMemoryFirestore();
    const fakeBucket = createInMemoryStorageBucket();
    const firebaseStore = new FirestoreSignFlowStore({
      firestore: fakeDb,
      bucket: fakeBucket as unknown as ReturnType<
        typeof import('../server/firebaseAdmin.ts').getAdminStorageBucket
      >,
      firebaseConfiguredOverride: true,
    });
    await firebaseStore.init();
    setStoreForTesting(firebaseStore);

    // Track Firebase Auth operations in-memory
    const authUsersByEmail = new Map<string, { uid: string; email: string; password: string }>();
    const authUsersByUid = new Map<string, { uid: string; email: string; password: string }>();
    const passwordResetEmailsSent: string[] = [];
    const customTokensIssued: string[] = [];
    let uidCounter = 100;

    setFirebaseAuthGatewayForTesting({
      async createUser({ email, password }) {
        const lower = email.toLowerCase();
        if (authUsersByEmail.has(lower)) {
          const err = new Error('Email exists') as Error & { code?: string };
          err.code = 'auth/email-already-exists';
          throw err;
        }
        const uid = `fb_uid_${++uidCounter}`;
        const rec = { uid, email: lower, password };
        authUsersByEmail.set(lower, rec);
        authUsersByUid.set(uid, rec);
        return { uid };
      },
      async deleteUser(uid) {
        const rec = authUsersByUid.get(uid);
        if (rec) {
          authUsersByUid.delete(uid);
          authUsersByEmail.delete(rec.email);
        }
      },
      async verifyPassword(email, password) {
        const rec = authUsersByEmail.get(email.toLowerCase());
        if (!rec || rec.password !== password) {
          const { FirebaseAuthError } = await import('../server/firebaseAdmin.ts');
          throw new FirebaseAuthError('INVALID_LOGIN_CREDENTIALS', 'Invalid credentials');
        }
        return { uid: rec.uid, email: rec.email, emailVerified: false };
      },
      async sendPasswordReset(email) {
        passwordResetEmailsSent.push(email.toLowerCase());
      },
      async createCustomToken(uid) {
        customTokensIssued.push(uid);
        const rec = authUsersByUid.get(uid);
        const payload = Buffer.from(
          JSON.stringify({ uid, email: rec?.email || '', emailVerified: false }),
          'utf8'
        ).toString('base64url');
        return `test-token:${payload}`;
      },
    });

    // Serve through the catch-all Vercel handler api/[...route].ts as well
    const { baseUrl } = await startVercelHandlerServer(catchAllHandler);

    // 1. Register Agent via /api/auth/agent-register (mixed case + spacing normalized)
    const regRes = await fetch(`${baseUrl}/api/auth/agent-register`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        fullName: 'Saman Kumara',
        agentCode: ' agl / l / 5501 ',
        email: 'Saman.Kumara@janashakthi.test',
        mobile: '+94771112233',
        password: 'StrongPassword123!',
        confirmPassword: 'StrongPassword123!',
      }),
    });
    expect(regRes.status).toBe(201);
    const regJson = await regRes.json();
    expect(regJson.agentCode).toBe('AGL/L/5501');
    expect(regJson.status).toBe('pending_approval');

    const registeredUid = authUsersByEmail.get('saman.kumara@janashakthi.test')!.uid;

    // 2. Duplicate agent code rejected + does not orphan Firebase Auth user
    const dupCodeRes = await fetch(`${baseUrl}/api/auth/agent-register`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        fullName: 'Other User',
        agentCode: 'agl/l/5501',
        email: 'other.agent@janashakthi.test',
        mobile: '+94770009988',
        password: 'StrongPassword123!',
        confirmPassword: 'StrongPassword123!',
      }),
    });
    expect(dupCodeRes.status).toBe(409);
    expect(authUsersByEmail.has('other.agent@janashakthi.test')).toBe(false);

    // 3. Pending agent cannot obtain a custom token even with right password
    const pendingLoginRes = await fetch(`${baseUrl}/api/auth/agent-login`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ agentCode: 'AGL/L/5501', password: 'StrongPassword123!' }),
    });
    expect(pendingLoginRes.status).toBe(403);
    const pendingLoginJson = await pendingLoginRes.json();
    expect(pendingLoginJson.code).toBe('AGENT_PENDING_APPROVAL');
    expect(pendingLoginJson.customToken).toBeUndefined();
    expect(customTokensIssued).toHaveLength(0);

    // 4. Wrong password & unknown agent code both return generic 401 and no email exposure
    const wrongPassRes = await fetch(`${baseUrl}/api/auth/agent-login`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ agentCode: 'AGL/L/5501', password: 'WrongPassword!' }),
    });
    expect(wrongPassRes.status).toBe(401);
    const wrongPassText = await wrongPassRes.text();
    expect(wrongPassText).toContain('Invalid agent code or password.');
    expect(wrongPassText).not.toContain('saman.kumara');

    const unknownCodeRes = await fetch(`${baseUrl}/api/auth/agent-login`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ agentCode: 'AGL/L/99999', password: 'StrongPassword123!' }),
    });
    expect(unknownCodeRes.status).toBe(401);
    const unknownText = await unknownCodeRes.text();
    expect(unknownText).toBe(wrongPassText);

    // 5. Admin approves agent -> agent logs in with normalized agent code + gets custom token
    const adminAuth = makeTestAuthHeader({
      uid: 'admin-fs-auth',
      email: 'foxvpninternet@gmail.com',
      emailVerified: true,
      name: 'Compliance Admin',
    });
    const approveRes = await fetch(`${baseUrl}/api/admin/agents/${registeredUid}/status`, {
      method: 'POST',
      headers: { Authorization: adminAuth, 'Content-Type': 'application/json' },
      body: JSON.stringify({ status: 'active' }),
    });
    expect(approveRes.status).toBe(200);

    const activeLoginRes = await fetch(`${baseUrl}/api/auth/agent-login`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ agentCode: ' agl / l / 5501 ', password: 'StrongPassword123!' }),
    });
    expect(activeLoginRes.status).toBe(200);
    const activeLoginJson = await activeLoginRes.json();
    expect(activeLoginJson.customToken).toBeTruthy();
    expect(activeLoginJson.actor.agentCode).toBe('AGL/L/5501');
    expect(activeLoginJson.actor.email).toBeUndefined();
    expect(customTokensIssued).toEqual([registeredUid]);

    // Approved agent with custom token (even emailVerified=false) accesses agent dashboard, denied admin overview
    const agentDashRes = await fetch(`${baseUrl}/api/agent/dashboard`, {
      headers: { Authorization: `Bearer ${activeLoginJson.customToken}` },
    });
    expect(agentDashRes.status).toBe(200);

    const agentAdminRes = await fetch(`${baseUrl}/api/admin/overview`, {
      headers: { Authorization: `Bearer ${activeLoginJson.customToken}` },
    });
    expect(agentAdminRes.status).toBe(403);

    // 6. Forgot password resolves email privately and never leaks email in response
    const forgotValidRes = await fetch(`${baseUrl}/api/auth/forgot-password`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ agentCode: 'AGL/L/5501' }),
    });
    expect(forgotValidRes.status).toBe(200);
    const forgotValidText = await forgotValidRes.text();
    expect(forgotValidText).not.toContain('saman.kumara');
    expect(passwordResetEmailsSent).toEqual(['saman.kumara@janashakthi.test']);

    const forgotInvalidRes = await fetch(`${baseUrl}/api/auth/forgot-password`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ agentCode: 'AGL/L/00000' }),
    });
    expect(forgotInvalidRes.status).toBe(200);
    expect(await forgotInvalidRes.text()).toBe(forgotValidText);

    // 7. Suspended & rejected agent logins blocked without minting custom tokens
    await fetch(`${baseUrl}/api/admin/agents/${registeredUid}/status`, {
      method: 'POST',
      headers: { Authorization: adminAuth, 'Content-Type': 'application/json' },
      body: JSON.stringify({ status: 'suspended' }),
    });
    const suspendedRes = await fetch(`${baseUrl}/api/auth/agent-login`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ agentCode: 'AGL/L/5501', password: 'StrongPassword123!' }),
    });
    expect(suspendedRes.status).toBe(403);
    expect((await suspendedRes.json()).code).toBe('AGENT_SUSPENDED');

    await fetch(`${baseUrl}/api/admin/agents/${registeredUid}/status`, {
      method: 'POST',
      headers: { Authorization: adminAuth, 'Content-Type': 'application/json' },
      body: JSON.stringify({ status: 'rejected', rejectionReason: 'Expired license' }),
    });
    const rejectedRes = await fetch(`${baseUrl}/api/auth/agent-login`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ agentCode: 'AGL/L/5501', password: 'StrongPassword123!' }),
    });
    expect(rejectedRes.status).toBe(403);
    expect((await rejectedRes.json()).code).toBe('AGENT_REJECTED');

    // 8. Legacy email-based Firestore agent account (missing agentCodeNormalized & lock docs) migrates on login
    const legacyUid = 'legacy-agent-uid-1';
    authUsersByEmail.set('legacy.agent@janashakthi.test', {
      uid: legacyUid,
      email: 'legacy.agent@janashakthi.test',
      password: 'LegacyPassword123!',
    });
    authUsersByUid.set(legacyUid, authUsersByEmail.get('legacy.agent@janashakthi.test')!);
    const nowTs = Timestamp.now();
    await fakeDb.collection('users').doc(legacyUid).set({
      uid: legacyUid,
      email: 'legacy.agent@janashakthi.test',
      fullName: 'Legacy Agent',
      role: 'agent',
      status: 'active',
      createdAt: nowTs,
      updatedAt: nowTs,
    });
    await fakeDb.collection('agents').doc(legacyUid).set({
      uid: legacyUid,
      fullName: 'Legacy Agent',
      agentCode: ' jli/wp/0777 ',
      email: 'legacy.agent@janashakthi.test',
      mobile: '+94772223344',
      status: 'active',
      createdAt: nowTs,
      updatedAt: nowTs,
    });

    const legacyLoginRes = await fetch(`${baseUrl}/api/auth/agent-login`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ agentCode: 'JLI/WP/0777', password: 'LegacyPassword123!' }),
    });
    expect(legacyLoginRes.status).toBe(200);
    const legacyLoginJson = await legacyLoginRes.json();
    expect(legacyLoginJson.actor.uid).toBe(legacyUid);
    expect(legacyLoginJson.actor.agentCode).toBe('JLI/WP/0777');

    // Verify backfill wrote agentCodeNormalized and lock doc
    const backfilledAgent = await fakeDb.collection('agents').doc(legacyUid).get();
    expect(backfilledAgent.data()?.agentCodeNormalized).toBe('JLI/WP/0777');
    const lockId = Buffer.from('JLI/WP/0777', 'utf8').toString('base64url');
    const lockDoc = await fakeDb.collection('agent_code_locks').doc(lockId).get();
    expect(lockDoc.exists).toBe(true);
    expect(lockDoc.data()?.uid).toBe(legacyUid);
  });

  it('5. Service account JSON parsing, private_key newline normalization, and safe /api/health diagnostics', async () => {
    const samplePem = '-----BEGIN PRIVATE KEY-----\nMIIEvQIBADANBgkqhkiG9w0BAQEFAASCBKcwggSjAgEAAoIBAQCtest\n-----END PRIVATE KEY-----';

    // Escaped \n inside JSON
    const escapedJson = JSON.stringify({
      project_id: 'wise-tine-gzp2g',
      client_email: 'firebase-adminsdk@wise-tine-gzp2g.iam.gserviceaccount.com',
      private_key: samplePem,
    });
    const parsedEscaped = parseServiceAccountJsonString(escapedJson);
    expect(parsedEscaped.projectId).toBe('wise-tine-gzp2g');
    expect(parsedEscaped.clientEmail).toBe('firebase-adminsdk@wise-tine-gzp2g.iam.gserviceaccount.com');
    expect(parsedEscaped.privateKey).toBe(samplePem);

    // Double-escaped \\n private key (common in Vercel dashboard pastes)
    const doubleEscaped = normalizePrivateKey(
      '"-----BEGIN PRIVATE KEY-----\\\\nMIIEvQIBADANBgkqhkiG9w0BAQEFAASCBKcwggSjAgEAAoIBAQCtest\\\\n-----END PRIVATE KEY-----"'
    );
    expect(doubleEscaped).toBe(samplePem);

    // Literal raw newlines inside JSON private_key string
    const rawNewlineJson = `{
  "project_id": "wise-tine-gzp2g",
  "client_email": "firebase-adminsdk@wise-tine-gzp2g.iam.gserviceaccount.com",
  "private_key": "-----BEGIN PRIVATE KEY-----
MIIEvQIBADANBgkqhkiG9w0BAQEFAASCBKcwggSjAgEAAoIBAQCtest
-----END PRIVATE KEY-----"
}`;
    const parsedRawNewlines = parseServiceAccountJsonString(rawNewlineJson);
    expect(parsedRawNewlines.privateKey).toBe(samplePem);

    // Base64-encoded service account JSON
    const base64Sa = Buffer.from(escapedJson, 'utf8').toString('base64');
    const parsedBase64 = parseServiceAccountJsonString(base64Sa);
    expect(parsedBase64.clientEmail).toBe('firebase-adminsdk@wise-tine-gzp2g.iam.gserviceaccount.com');
    expect(parsedBase64.privateKey).toBe(samplePem);

    // Malformed key / JSON throws FirebaseConfigurationError without leaking secret material
    expect(() => parseServiceAccountJsonString('{not valid json')).toThrow(FirebaseConfigurationError);
    expect(() =>
      parseServiceAccountJsonString(
        JSON.stringify({
          project_id: 'wise-tine-gzp2g',
          client_email: 'firebase-adminsdk@wise-tine-gzp2g.iam.gserviceaccount.com',
          private_key: 'not-a-pem-secret-value',
        })
      )
    ).toThrow(FirebaseConfigurationError);

    // Diagnostics surface projectId/databaseId/configError without private keys
    process.env.FIREBASE_SERVICE_ACCOUNT_JSON = '{bad-json-secret';
    resetFirebaseAdminForTesting();
    const diag = getFirebaseAdminDiagnostics();
    expect(diag.projectId).toBe('wise-tine-gzp2g');
    expect(diag.firestoreDatabaseId).toBe('ai-studio-8189e17b-4a93-4b50-81ca-04915dea04fa');
    expect(diag.credentialSource).toBe('service_account_json');
    expect(diag.credentialsValid).toBe(false);
    expect(diag.configError).toBeTruthy();
    expect(JSON.stringify(diag)).not.toContain('bad-json-secret');
  });

  it('6. Compact agent code (AGL00004545) supported on fresh and legacy Firestore settings, and survives Storage bootstrap errors', async () => {
    process.env.NODE_ENV = 'test';
    process.env.SIGNFLOW_TEST_AUTH = '1';
    process.env.SIGNFLOW_TOKEN_PEPPER = 'test-prod-pepper-0123456789abcdef0123456789';

    const fakeDb = createInMemoryFirestore();
    // Seed legacy 4-pattern system_bootstrap settings doc (without compact patterns)
    await fakeDb.collection('system_settings').doc('global').set({
      settingId: 'global',
      productionSigningEnabled: false,
      tokenExpiryHours: 24,
      dataRetentionDays: 365,
      agentCodePatterns: LEGACY_DEFAULT_AGENT_CODE_PATTERNS,
      updatedBy: 'system_bootstrap',
    });

    // Simulate Storage bucket outage during init() -> auth registration must still work!
    const brokenBucket = {
      async exists(): Promise<[boolean]> {
        return [false];
      },
      file() {
        return {
          async exists(): Promise<[boolean]> {
            return [false];
          },
          async save() {
            throw new Error('Bucket temporarily unavailable');
          },
          async download(): Promise<[Buffer]> {
            throw new Error('Bucket temporarily unavailable');
          },
        };
      },
    };

    const firebaseStore = new FirestoreSignFlowStore({
      firestore: fakeDb,
      bucket: brokenBucket as unknown as ReturnType<
        typeof import('../server/firebaseAdmin.ts').getAdminStorageBucket
      >,
      firebaseConfiguredOverride: true,
    });
    await firebaseStore.init();
    setStoreForTesting(firebaseStore);

    const authUsers = new Map<string, { uid: string; email: string; password: string }>();
    let seq = 0;
    setFirebaseAuthGatewayForTesting({
      async createUser({ email, password }) {
        const uid = `compact_uid_${++seq}`;
        authUsers.set(email.toLowerCase(), { uid, email: email.toLowerCase(), password });
        return { uid };
      },
      async deleteUser() {},
      async verifyPassword(email, password) {
        const rec = authUsers.get(email.toLowerCase());
        if (!rec || rec.password !== password) {
          const { FirebaseAuthError } = await import('../server/firebaseAdmin.ts');
          throw new FirebaseAuthError('INVALID_LOGIN_CREDENTIALS', 'Invalid credentials');
        }
        return { uid: rec.uid, email: rec.email, emailVerified: false };
      },
      async sendPasswordReset() {},
      async createCustomToken(uid) {
        return `test-token:${Buffer.from(JSON.stringify({ uid, emailVerified: false }), 'utf8').toString('base64url')}`;
      },
    });

    const { baseUrl } = await startVercelHandlerServer();

    // Verify compact code AGL00004545 registers cleanly (HTTP 201)
    const regCompact = await fetch(`${baseUrl}/api/auth/agent-register`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        fullName: 'sks tech lk',
        agentCode: ' agl00004545 ',
        email: 'kavindushankanatha@gmail.com',
        mobile: '0704303045',
        password: 'StrongPassword123!',
        confirmPassword: 'StrongPassword123!',
      }),
    });
    expect(regCompact.status).toBe(201);
    const compactPayload = await regCompact.json();
    expect(compactPayload.agentCode).toBe('AGL00004545');
    expect(compactPayload.status).toBe('pending_approval');

    // Invalid agent code returns 400 (never 500)
    const invalidCodeRes = await fetch(`${baseUrl}/api/auth/agent-register`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        fullName: 'Invalid Agent',
        agentCode: '!!INVALID!!',
        email: 'invalid.code@janashakthi.test',
        mobile: '0771234567',
        password: 'StrongPassword123!',
        confirmPassword: 'StrongPassword123!',
      }),
    });
    expect(invalidCodeRes.status).toBe(400);
    const invalidJson = await invalidCodeRes.json();
    expect(invalidJson.code).toBe('INVALID_AGENT_CODE');

    // Malformed JSON body returns 400 JSON (never 500)
    const badJsonRes = await fetch(`${baseUrl}/api/auth/agent-register`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: '{"fullName": ',
    });
    expect(badJsonRes.status).toBe(400);
    expect((await badJsonRes.json()).code).toBe('INVALID_JSON');

    // Approve & login with compact code AGL00004545
    const registeredUid = authUsers.get('kavindushankanatha@gmail.com')!.uid;
    const adminAuth = makeTestAuthHeader({
      uid: 'admin-compact-1',
      email: 'foxvpninternet@gmail.com',
      emailVerified: true,
    });
    await fetch(`${baseUrl}/api/admin/agents/${registeredUid}/status`, {
      method: 'POST',
      headers: { Authorization: adminAuth, 'Content-Type': 'application/json' },
      body: JSON.stringify({ status: 'active' }),
    });

    const loginRes = await fetch(`${baseUrl}/api/auth/agent-login`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ agentCode: 'agl00004545', password: 'StrongPassword123!' }),
    });
    expect(loginRes.status).toBe(200);
    const loginJson = await loginRes.json();
    expect(loginJson.actor.agentCode).toBe('AGL00004545');
  });

  it('7. Safely recovers orphaned Firebase Auth accounts on retry and never returns 500 for Firebase Auth/IAM errors', async () => {
    process.env.NODE_ENV = 'test';
    process.env.SIGNFLOW_TEST_AUTH = '1';
    process.env.SIGNFLOW_TOKEN_PEPPER = 'test-prod-pepper-0123456789abcdef0123456789';

    const fakeDb = createInMemoryFirestore();
    const fakeBucket = createInMemoryStorageBucket();
    const firebaseStore = new FirestoreSignFlowStore({
      firestore: fakeDb,
      bucket: fakeBucket as unknown as ReturnType<
        typeof import('../server/firebaseAdmin.ts').getAdminStorageBucket
      >,
      firebaseConfiguredOverride: true,
    });
    await firebaseStore.init();
    setStoreForTesting(firebaseStore);

    // Pre-existing orphaned unverified Firebase Auth user (no Firestore profile docs)
    const authUsers = new Map<
      string,
      { uid: string; email: string; password: string; emailVerified: boolean; disabled: boolean; providerIds: string[] }
    >([
      [
        'orphan@janashakthi.test',
        {
          uid: 'orphan-uid-1',
          email: 'orphan@janashakthi.test',
          password: 'OldTempPassword1!',
          emailVerified: false,
          disabled: false,
          providerIds: ['password'],
        },
      ],
      [
        'verified-no-profile@janashakthi.test',
        {
          uid: 'verified-uid-2',
          email: 'verified-no-profile@janashakthi.test',
          password: 'ExistingPassword1!',
          emailVerified: true,
          disabled: false,
          providerIds: ['password'],
        },
      ],
    ]);

    let simulateErrorCode: string | null = null;

    setFirebaseAuthGatewayForTesting({
      async createUser({ email, password }) {
        if (simulateErrorCode) {
          const err = new Error(`Simulated ${simulateErrorCode}`) as Error & { code?: string };
          err.code = simulateErrorCode;
          throw err;
        }
        const lower = email.toLowerCase();
        if (authUsers.has(lower)) {
          const err = new Error('Email exists') as Error & { code?: string };
          err.code = 'auth/email-already-exists';
          throw err;
        }
        const uid = `new_uid_${authUsers.size + 1}`;
        authUsers.set(lower, {
          uid,
          email: lower,
          password,
          emailVerified: false,
          disabled: false,
          providerIds: ['password'],
        });
        return { uid };
      },
      async getUserByEmail(email) {
        const rec = authUsers.get(email.toLowerCase());
        if (!rec) return null;
        return {
          uid: rec.uid,
          email: rec.email,
          emailVerified: rec.emailVerified,
          disabled: rec.disabled,
          providerIds: rec.providerIds,
        };
      },
      async updateUser(uid, params) {
        for (const rec of authUsers.values()) {
          if (rec.uid === uid && params.password) {
            rec.password = params.password;
          }
        }
      },
      async deleteUser(uid) {
        for (const [k, rec] of authUsers.entries()) {
          if (rec.uid === uid) authUsers.delete(k);
        }
      },
      async verifyPassword(email, password) {
        const rec = authUsers.get(email.toLowerCase());
        if (!rec || rec.password !== password) {
          const { FirebaseAuthError } = await import('../server/firebaseAdmin.ts');
          throw new FirebaseAuthError('INVALID_LOGIN_CREDENTIALS', 'Invalid credentials');
        }
        return { uid: rec.uid, email: rec.email, emailVerified: rec.emailVerified };
      },
      async sendPasswordReset() {},
      async createCustomToken(uid) {
        return `test-token:${Buffer.from(JSON.stringify({ uid, emailVerified: false }), 'utf8').toString('base64url')}`;
      },
    });

    const { baseUrl } = await startVercelHandlerServer();

    // 1. Orphan unverified Auth user recovers cleanly on retry with new password
    const recoverRes = await fetch(`${baseUrl}/api/auth/agent-register`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        fullName: 'Recovered Agent',
        agentCode: 'AGL00007788',
        email: 'orphan@janashakthi.test',
        mobile: '0771234567',
        password: 'RecoveredPassword99!',
        confirmPassword: 'RecoveredPassword99!',
      }),
    });
    expect(recoverRes.status).toBe(201);
    const recoverJson = await recoverRes.json();
    expect(recoverJson.agentCode).toBe('AGL00007788');
    expect(recoverJson.status).toBe('pending_approval');

    const agentDoc = await fakeDb.collection('agents').doc('orphan-uid-1').get();
    expect(agentDoc.exists).toBe(true);
    expect(authUsers.get('orphan@janashakthi.test')?.password).toBe('RecoveredPassword99!');

    // 2. Verified existing Auth user is NOT treated as orphan -> returns 409 EMAIL_EXISTS
    const verifiedRes = await fetch(`${baseUrl}/api/auth/agent-register`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        fullName: 'Verified Account',
        agentCode: 'AGL00007799',
        email: 'verified-no-profile@janashakthi.test',
        mobile: '0771234568',
        password: 'NewPassword99!',
        confirmPassword: 'NewPassword99!',
      }),
    });
    expect(verifiedRes.status).toBe(409);
    expect((await verifiedRes.json()).code).toBe('EMAIL_EXISTS');

    // 3. Firebase Auth provider disabled -> returns sanitized 503 EMAIL_PASSWORD_AUTH_DISABLED (never 500)
    simulateErrorCode = 'auth/operation-not-allowed';
    const disabledProviderRes = await fetch(`${baseUrl}/api/auth/agent-register`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        fullName: 'Provider Disabled',
        agentCode: 'AGL00008811',
        email: 'provider.disabled@janashakthi.test',
        mobile: '0771234569',
        password: 'StrongPassword123!',
        confirmPassword: 'StrongPassword123!',
      }),
    });
    expect(disabledProviderRes.status).toBe(503);
    expect((await disabledProviderRes.json()).code).toBe('EMAIL_PASSWORD_AUTH_DISABLED');

    // 4. Service account IAM permission denied -> returns sanitized 503 FIREBASE_PERMISSION_ERROR (never 500)
    simulateErrorCode = 'auth/insufficient-permission';
    const iamErrRes = await fetch(`${baseUrl}/api/auth/agent-register`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        fullName: 'IAM Denied',
        agentCode: 'AGL00008822',
        email: 'iam.denied@janashakthi.test',
        mobile: '0771234570',
        password: 'StrongPassword123!',
        confirmPassword: 'StrongPassword123!',
      }),
    });
    expect(iamErrRes.status).toBe(503);
    expect((await iamErrRes.json()).code).toBe('FIREBASE_PERMISSION_ERROR');
  });
});
