import crypto from 'node:crypto';
import type { NextFunction, Request, Response } from 'express';
import {
  classifyFirebaseError,
  FirebaseConfigurationError,
  getAdminAuthForTokenVerification,
  isProductionEnvironment,
} from './firebaseAdmin.ts';
import { logServerError, logServerWarn } from './logger.ts';
import { getStore, type VerifiedActorRecord } from './store.ts';

export type VerifiedActor = VerifiedActorRecord;
export type AuthenticatedRequest = Request & { actor?: VerifiedActor };

const DEV_EPHEMERAL_PEPPER = crypto.randomBytes(32).toString('hex');

export function isTokenPepperConfigured(): boolean {
  const configured = process.env.SIGNFLOW_TOKEN_PEPPER?.trim();
  if (configured && configured.length >= 16) return true;
  return !isProductionEnvironment();
}

export function getServerPepper(): string {
  const configured = process.env.SIGNFLOW_TOKEN_PEPPER?.trim();
  if (configured) {
    return configured;
  }
  if (isProductionEnvironment()) {
    throw new FirebaseConfigurationError(
      'SIGNFLOW_TOKEN_PEPPER environment variable is required in production so signing links and download tokens remain valid across serverless invocations.'
    );
  }
  return DEV_EPHEMERAL_PEPPER;
}

export function getBootstrapAdminEmail(): string {
  return (process.env.ADMIN_BOOTSTRAP_EMAIL || 'foxvpninternet@gmail.com').trim().toLowerCase();
}

export async function verifyCallerToken(
  token: string
): Promise<{ uid: string; email: string; emailVerified: boolean; name?: string }> {
  // Test-only verifier hook when running automated integration tests without live Firebase tokens
  if (process.env.NODE_ENV === 'test' && process.env.SIGNFLOW_TEST_AUTH === '1' && token.startsWith('test-token:')) {
    const raw = token.slice('test-token:'.length);
    const parsed = JSON.parse(Buffer.from(raw, 'base64url').toString('utf8'));
    return {
      uid: String(parsed.uid),
      email: parsed.email ? String(parsed.email).toLowerCase() : '',
      emailVerified: Boolean(parsed.emailVerified),
      name: parsed.name ? String(parsed.name) : undefined,
    };
  }

  const decoded = await getAdminAuthForTokenVerification().verifyIdToken(token);
  if (!decoded.uid) {
    throw new Error('Invalid authentication token payload.');
  }
  return {
    uid: decoded.uid,
    email: typeof decoded.email === 'string' ? decoded.email.toLowerCase() : '',
    emailVerified: Boolean(decoded.email_verified),
    name: typeof decoded.name === 'string' ? decoded.name : undefined,
  };
}

export async function resolveActorFromStore(verified: {
  uid: string;
  email: string;
  emailVerified: boolean;
  name?: string;
}): Promise<VerifiedActor> {
  const store = await getStore();
  return store.resolveActor(verified, getBootstrapAdminEmail());
}

export function requireAuth(req: AuthenticatedRequest, res: Response, next: NextFunction): void {
  const authHeader = req.headers.authorization;
  if (!authHeader || !authHeader.startsWith('Bearer ')) {
    res.status(401).json({ error: 'Authentication required.' });
    return;
  }
  const token = authHeader.slice('Bearer '.length).trim();
  if (!token) {
    res.status(401).json({ error: 'Authentication required.' });
    return;
  }

  verifyCallerToken(token)
    .then(async (verified) => {
      try {
        req.actor = await resolveActorFromStore(verified);
        next();
      } catch (err) {
        logServerError('AUTH_PROFILE_RESOLUTION_FAILED', err, { path: req.path });
        if (err instanceof FirebaseConfigurationError) {
          res.status(503).json({ error: err.message, code: 'SERVER_CONFIGURATION_ERROR' });
          return;
        }
        const classified = classifyFirebaseError(err);
        if (classified) {
          res.status(classified.status).json({ error: classified.message, code: classified.code });
          return;
        }
        res.status(500).json({ error: 'Unable to resolve authenticated user profile.' });
      }
    })
    .catch((err) => {
      logServerWarn('AUTH_TOKEN_VERIFICATION_FAILED', { path: req.path }, err);
      res.status(401).json({ error: 'Invalid or expired authentication token.' });
    });
}

export function requireActiveAgent(req: AuthenticatedRequest, res: Response, next: NextFunction): void {
  if (!req.actor) {
    res.status(401).json({ error: 'Authentication required.' });
    return;
  }
  if (req.actor.role === 'admin' && req.actor.emailVerified) {
    next();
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

// Sliding window rate limiter with bounded bucket cleanup
const rateBuckets = new Map<string, number[]>();

export function resetRateLimiterForTesting(): void {
  if (process.env.NODE_ENV === 'test' || process.env.VITEST === 'true') {
    rateBuckets.clear();
  }
}

export function createRateLimiter(options: {
  windowMs: number;
  maxRequests: number;
  keyPrefix: string;
  keySuffix?: (req: Request) => string | null | undefined;
}) {
  return (req: Request, res: Response, next: NextFunction): void => {
    const ip = req.ip || req.socket.remoteAddress || 'unknown';
    const suffix = options.keySuffix ? options.keySuffix(req) : null;
    const key = suffix ? `${options.keyPrefix}:${ip}:${suffix}` : `${options.keyPrefix}:${ip}`;
    const now = Date.now();
    const windowStart = now - options.windowMs;
    const timestamps = (rateBuckets.get(key) || []).filter((t) => t > windowStart);
    if (timestamps.length >= options.maxRequests) {
      res.status(429).json({ error: 'Too many requests. Please try again shortly.' });
      return;
    }
    timestamps.push(now);
    rateBuckets.set(key, timestamps);
    if (rateBuckets.size > 2000) {
      for (const [k, vals] of rateBuckets.entries()) {
        const fresh = vals.filter((t) => t > windowStart);
        if (fresh.length === 0) rateBuckets.delete(k);
      }
    }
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
  let expectedSig: string;
  try {
    expectedSig = crypto
      .createHmac('sha256', getServerPepper())
      .update(payload)
      .digest('base64url');
  } catch {
    return null;
  }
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
