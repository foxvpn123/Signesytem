import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import type { NextFunction, Request, Response } from 'express';
import { getApp, getApps, initializeApp } from 'firebase-admin/app';
import { getAuth } from 'firebase-admin/auth';
import { getDb } from './db.ts';

export interface VerifiedActor {
  uid: string;
  email: string;
  emailVerified: boolean;
  role: 'admin' | 'agent';
  agentStatus: 'pending_approval' | 'active' | 'rejected' | 'suspended' | null;
  agentCode: string | null;
  fullName: string;
}

export type AuthenticatedRequest = Request & { actor?: VerifiedActor };

let cachedProjectId: string | null = null;
function loadFirebaseProjectId(): string | null {
  if (cachedProjectId) return cachedProjectId;
  if (process.env.FIREBASE_PROJECT_ID) {
    cachedProjectId = process.env.FIREBASE_PROJECT_ID;
    return cachedProjectId;
  }
  const configPath = path.resolve(process.cwd(), 'firebase-applet-config.json');
  if (fs.existsSync(configPath)) {
    try {
      const parsed = JSON.parse(fs.readFileSync(configPath, 'utf8'));
      if (parsed && typeof parsed.projectId === 'string' && parsed.projectId !== 'remixed-project-id') {
        cachedProjectId = parsed.projectId;
        return cachedProjectId;
      }
    } catch {
      return null;
    }
  }
  return null;
}

function getAdminAuth() {
  const projectId = loadFirebaseProjectId();
  if (!projectId) {
    throw new Error('Firebase configuration missing (firebase-applet-config.json).');
  }
  // Initialize ONLY with projectId; verifyIdToken(token) needs no IAM roles.
  const app = getApps().length ? getApp() : initializeApp({ projectId });
  return getAuth(app);
}

const EPHEMERAL_PEPPER = crypto.randomBytes(32).toString('hex');
export function getServerPepper(): string {
  return process.env.SIGNFLOW_TOKEN_PEPPER || EPHEMERAL_PEPPER;
}

export function getBootstrapAdminEmail(): string {
  return (process.env.ADMIN_BOOTSTRAP_EMAIL || 'foxvpninternet@gmail.com').trim().toLowerCase();
}

export async function verifyCallerToken(
  token: string
): Promise<{ uid: string; email: string; emailVerified: boolean; name?: string }> {
  // Optional test-only verifier hook when running automated integration tests without live Firebase tokens
  if (process.env.NODE_ENV === 'test' && process.env.SIGNFLOW_TEST_AUTH === '1' && token.startsWith('test-token:')) {
    const raw = token.slice('test-token:'.length);
    const parsed = JSON.parse(Buffer.from(raw, 'base64url').toString('utf8'));
    return {
      uid: String(parsed.uid),
      email: String(parsed.email).toLowerCase(),
      emailVerified: Boolean(parsed.emailVerified),
      name: parsed.name ? String(parsed.name) : undefined,
    };
  }

  const decoded = await getAdminAuth().verifyIdToken(token);
  if (!decoded.uid || !decoded.email) {
    throw new Error('Invalid authentication token payload.');
  }
  return {
    uid: decoded.uid,
    email: decoded.email.toLowerCase(),
    emailVerified: Boolean(decoded.email_verified),
    name: typeof decoded.name === 'string' ? decoded.name : undefined,
  };
}

export function resolveActorFromDb(verified: {
  uid: string;
  email: string;
  emailVerified: boolean;
  name?: string;
}): VerifiedActor {
  const db = getDb();
  const bootstrapEmail = getBootstrapAdminEmail();
  const isBootstrappedAdmin = verified.emailVerified && verified.email === bootstrapEmail;

  const userRow = db
    .prepare('SELECT uid, email, full_name, role, status FROM users WHERE uid = ?')
    .get(verified.uid) as
    | { uid: string; email: string; full_name: string; role: 'admin' | 'agent'; status: VerifiedActor['agentStatus'] }
    | undefined;

  const agentRow = db
    .prepare('SELECT uid, full_name, agent_code, status FROM agents WHERE uid = ?')
    .get(verified.uid) as
    | { uid: string; full_name: string; agent_code: string; status: VerifiedActor['agentStatus'] }
    | undefined;

  if (isBootstrappedAdmin) {
    const now = new Date().toISOString();
    if (!userRow) {
      db.prepare(
        `INSERT INTO users (uid, email, full_name, role, status, email_verified, created_at, updated_at)
         VALUES (?, ?, ?, 'admin', 'active', 1, ?, ?)`
      ).run(verified.uid, verified.email, verified.name || 'System Administrator', now, now);
    } else if (userRow.role !== 'admin' || userRow.status !== 'active') {
      db.prepare(
        `UPDATE users SET role = 'admin', status = 'active', email_verified = 1, updated_at = ? WHERE uid = ?`
      ).run(now, verified.uid);
    }
    return {
      uid: verified.uid,
      email: verified.email,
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
      email: verified.email,
      emailVerified: true,
      role: 'admin',
      agentStatus: 'active',
      agentCode: agentRow?.agent_code ?? 'ADMIN',
      fullName: userRow.full_name,
    };
  }

  return {
    uid: verified.uid,
    email: verified.email,
    emailVerified: verified.emailVerified,
    role: 'agent',
    agentStatus: agentRow?.status ?? userRow?.status ?? null,
    agentCode: agentRow?.agent_code ?? null,
    fullName: agentRow?.full_name || userRow?.full_name || verified.name || verified.email,
  };
}

export function requireAuth(req: AuthenticatedRequest, res: Response, next: NextFunction): void {
  const authHeader = req.headers.authorization;
  if (!authHeader || !authHeader.startsWith('Bearer ')) {
    res.status(401).json({ error: 'Authentication required.' });
    return;
  }
  const token = authHeader.slice('Bearer '.length).trim();
  verifyCallerToken(token)
    .then((verified) => {
      req.actor = resolveActorFromDb(verified);
      next();
    })
    .catch(() => {
      res.status(401).json({ error: 'Invalid or expired authentication token.' });
    });
}

export function requireActiveAgent(req: AuthenticatedRequest, res: Response, next: NextFunction): void {
  if (!req.actor) {
    res.status(401).json({ error: 'Authentication required.' });
    return;
  }
  if (req.actor.role === 'admin') {
    next();
    return;
  }
  if (!req.actor.emailVerified) {
    res.status(403).json({ error: 'Please verify your email address before continuing.' });
    return;
  }
  if (req.actor.agentStatus !== 'active') {
    res.status(403).json({
      error: 'Agent account is not active.',
      agentStatus: req.actor.agentStatus || 'unregistered',
    });
    return;
  }
  next();
}

export function requireAdmin(req: AuthenticatedRequest, res: Response, next: NextFunction): void {
  if (!req.actor) {
    res.status(401).json({ error: 'Authentication required.' });
    return;
  }
  if (req.actor.role !== 'admin' || !req.actor.emailVerified) {
    res.status(403).json({ error: 'Administrator privileges required.' });
    return;
  }
  next();
}

// Sliding window rate limiter
const rateBuckets = new Map<string, number[]>();

export function createRateLimiter(options: { windowMs: number; maxRequests: number; keyPrefix: string }) {
  return (req: Request, res: Response, next: NextFunction): void => {
    const ip = req.ip || req.socket.remoteAddress || 'unknown';
    const key = `${options.keyPrefix}:${ip}`;
    const now = Date.now();
    const windowStart = now - options.windowMs;
    const timestamps = (rateBuckets.get(key) || []).filter((t) => t > windowStart);
    if (timestamps.length >= options.maxRequests) {
      res.status(429).json({ error: 'Too many requests. Please try again shortly.' });
      return;
    }
    timestamps.push(now);
    rateBuckets.set(key, timestamps);
    next();
  };
}

export function createShortLivedDownloadToken(params: {
  documentId: string;
  actorUid: string;
  ttlSeconds?: number;
}): string {
  const exp = Math.floor(Date.now() / 1000) + (params.ttlSeconds ?? 60);
  const payload = Buffer.from(
    JSON.stringify({ documentId: params.documentId, actorUid: params.actorUid, exp }),
    'utf8'
  ).toString('base64url');
  const sig = crypto
    .createHmac('sha256', getServerPepper())
    .update(payload)
    .digest('base64url');
  return `${payload}.${sig}`;
}

export function verifyShortLivedDownloadToken(
  signedToken: string
): { documentId: string; actorUid: string; exp: number } | null {
  const parts = signedToken.split('.');
  if (parts.length !== 2) return null;
  const [payload, sig] = parts;
  const expectedSig = crypto
    .createHmac('sha256', getServerPepper())
    .update(payload)
    .digest('base64url');
  const sigBuf = Buffer.from(sig);
  const expectedBuf = Buffer.from(expectedSig);
  if (sigBuf.length !== expectedBuf.length || !crypto.timingSafeEqual(sigBuf, expectedBuf)) {
    return null;
  }
  try {
    const parsed = JSON.parse(Buffer.from(payload, 'base64url').toString('utf8'));
    if (
      !parsed ||
      typeof parsed.documentId !== 'string' ||
      typeof parsed.actorUid !== 'string' ||
      typeof parsed.exp !== 'number'
    ) {
      return null;
    }
    if (Math.floor(Date.now() / 1000) > parsed.exp) {
      return null;
    }
    return parsed;
  } catch {
    return null;
  }
}
