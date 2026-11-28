import fs from 'node:fs';
import path from 'node:path';
import { cert, getApps, initializeApp, type App, type ServiceAccount } from 'firebase-admin/app';
import { getAuth, type Auth } from 'firebase-admin/auth';
import { getFirestore, type Firestore } from 'firebase-admin/firestore';
import { getStorage, type Storage } from 'firebase-admin/storage';

export interface FirebaseRuntimeConfig {
  projectId: string | null;
  firestoreDatabaseId: string | null;
  storageBucket: string | null;
  webApiKey: string | null;
}

export class FirebaseConfigurationError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'FirebaseConfigurationError';
  }
}

let cachedConfig: FirebaseRuntimeConfig | null = null;

function stripWrappingQuotes(value: string): string {
  const trimmed = value.trim();
  if (
    (trimmed.startsWith('"') && trimmed.endsWith('"')) ||
    (trimmed.startsWith("'") && trimmed.endsWith("'"))
  ) {
    return trimmed.slice(1, -1).trim();
  }
  return trimmed;
}

export function loadFirebaseRuntimeConfig(): FirebaseRuntimeConfig {
  if (cachedConfig) return cachedConfig;

  let fileProjectId: string | null = null;
  let fileDatabaseId: string | null = null;
  let fileStorageBucket: string | null = null;
  let fileApiKey: string | null = null;

  const candidatePaths = [
    path.resolve(process.cwd(), 'firebase-applet-config.json'),
    path.resolve('/var/task/firebase-applet-config.json'),
  ];
  try {
    if (typeof import.meta?.url === 'string' && import.meta.url) {
      const baseDir = path.dirname(new URL(import.meta.url).pathname);
      candidatePaths.push(
        path.resolve(baseDir, '..', 'firebase-applet-config.json'),
        path.resolve(baseDir, '..', '..', 'firebase-applet-config.json')
      );
    }
  } catch {
    // Ignore import.meta.url unavailability under CJS bundling
  }

  for (const configPath of candidatePaths) {
    if (fs.existsSync(configPath)) {
      try {
        const parsed = JSON.parse(fs.readFileSync(configPath, 'utf8')) as Record<string, unknown>;
        if (typeof parsed.projectId === 'string' && parsed.projectId !== 'remixed-project-id') {
          fileProjectId = parsed.projectId;
        }
        if (
          typeof parsed.firestoreDatabaseId === 'string' &&
          parsed.firestoreDatabaseId !== 'remixed-firestore-database-id' &&
          parsed.firestoreDatabaseId.trim().length > 0
        ) {
          fileDatabaseId = parsed.firestoreDatabaseId.trim();
        }
        if (typeof parsed.storageBucket === 'string' && parsed.storageBucket.trim().length > 0) {
          fileStorageBucket = parsed.storageBucket.trim();
        }
        if (typeof parsed.apiKey === 'string' && parsed.apiKey.trim().length > 0) {
          fileApiKey = parsed.apiKey.trim();
        }
        break;
      } catch {
        // Ignore unreadable config candidate
      }
    }
  }

  cachedConfig = {
    projectId: process.env.FIREBASE_PROJECT_ID?.trim() || fileProjectId,
    firestoreDatabaseId: process.env.FIREBASE_DATABASE_ID?.trim() || fileDatabaseId,
    storageBucket: process.env.FIREBASE_STORAGE_BUCKET?.trim() || fileStorageBucket,
    webApiKey: process.env.FIREBASE_WEB_API_KEY?.trim() || fileApiKey,
  };
  return cachedConfig;
}

function parseServiceAccountFromEnv(): (ServiceAccount & { project_id?: string }) | null {
  const rawJson = process.env.FIREBASE_SERVICE_ACCOUNT_JSON?.trim();
  if (rawJson) {
    try {
      const cleaned = stripWrappingQuotes(rawJson);
      const jsonText = cleaned.startsWith('{')
        ? cleaned
        : Buffer.from(cleaned, 'base64').toString('utf8');
      const parsed = JSON.parse(jsonText) as Record<string, unknown>;
      const clientEmail =
        typeof parsed.client_email === 'string'
          ? parsed.client_email
          : typeof parsed.clientEmail === 'string'
          ? parsed.clientEmail
          : '';
      const privateKeyRaw =
        typeof parsed.private_key === 'string'
          ? parsed.private_key
          : typeof parsed.privateKey === 'string'
          ? parsed.privateKey
          : '';
      const projectId =
        typeof parsed.project_id === 'string'
          ? parsed.project_id
          : typeof parsed.projectId === 'string'
          ? parsed.projectId
          : undefined;

      if (!clientEmail || !privateKeyRaw) {
        throw new FirebaseConfigurationError(
          'FIREBASE_SERVICE_ACCOUNT_JSON is missing client_email or private_key.'
        );
      }

      return {
        projectId,
        clientEmail,
        privateKey: privateKeyRaw.replace(/\\n/g, '\n'),
      };
    } catch (err) {
      if (err instanceof FirebaseConfigurationError) throw err;
      throw new FirebaseConfigurationError('FIREBASE_SERVICE_ACCOUNT_JSON is not valid JSON or base64 JSON.');
    }
  }

  const clientEmail = process.env.FIREBASE_CLIENT_EMAIL?.trim();
  const privateKey = process.env.FIREBASE_PRIVATE_KEY?.trim();
  if (clientEmail && privateKey) {
    return {
      projectId: process.env.FIREBASE_PROJECT_ID?.trim() || undefined,
      clientEmail: stripWrappingQuotes(clientEmail),
      privateKey: stripWrappingQuotes(privateKey).replace(/\\n/g, '\n'),
    };
  }

  return null;
}

export function hasExplicitServiceAccountEnv(): boolean {
  return Boolean(
    process.env.FIREBASE_SERVICE_ACCOUNT_JSON?.trim() ||
      (process.env.FIREBASE_CLIENT_EMAIL?.trim() && process.env.FIREBASE_PRIVATE_KEY?.trim())
  );
}

export function hasApplicationDefaultCredentialsEnv(): boolean {
  if (process.env.GOOGLE_APPLICATION_CREDENTIALS?.trim()) {
    return true;
  }
  if (process.env.VERCEL === '1') {
    return false;
  }
  return Boolean(process.env.K_SERVICE?.trim() || process.env.FUNCTION_TARGET?.trim());
}

export function isFirebaseAdminConfigured(): boolean {
  const cfg = loadFirebaseRuntimeConfig();
  if (!cfg.projectId) return false;
  return hasExplicitServiceAccountEnv() || hasApplicationDefaultCredentialsEnv();
}

export function isProductionEnvironment(): boolean {
  return process.env.VERCEL === '1' || process.env.NODE_ENV === 'production';
}

let cachedAdminApp: App | null = null;
let cachedVerifyApp: App | null = null;

export function getFirebaseAdminApp(): App {
  if (cachedAdminApp) return cachedAdminApp;

  const cfg = loadFirebaseRuntimeConfig();
  if (!cfg.projectId) {
    throw new FirebaseConfigurationError(
      'Firebase projectId is missing (set FIREBASE_PROJECT_ID or include firebase-applet-config.json).'
    );
  }

  const serviceAccount = parseServiceAccountFromEnv();
  const existing = getApps().find((a) => a.name === '[DEFAULT]');
  if (existing) {
    cachedAdminApp = existing;
    return cachedAdminApp;
  }

  if (serviceAccount) {
    cachedAdminApp = initializeApp({
      credential: cert(serviceAccount),
      projectId: serviceAccount.projectId || cfg.projectId,
      storageBucket: cfg.storageBucket || undefined,
    });
    return cachedAdminApp;
  }

  if (hasApplicationDefaultCredentialsEnv()) {
    cachedAdminApp = initializeApp({
      projectId: cfg.projectId,
      storageBucket: cfg.storageBucket || undefined,
    });
    return cachedAdminApp;
  }

  throw new FirebaseConfigurationError(
    'Firebase Admin credentials are not configured. Set FIREBASE_SERVICE_ACCOUNT_JSON (or FIREBASE_CLIENT_EMAIL and FIREBASE_PRIVATE_KEY) in environment variables.'
  );
}

export function getAdminAuthForTokenVerification(): Auth {
  if (isFirebaseAdminConfigured()) {
    return getAuth(getFirebaseAdminApp());
  }
  const cfg = loadFirebaseRuntimeConfig();
  if (!cfg.projectId) {
    throw new FirebaseConfigurationError('Firebase configuration missing (firebase-applet-config.json).');
  }
  if (!cachedVerifyApp) {
    const existing = getApps().find((a) => a.name === 'token-verify');
    cachedVerifyApp = existing ?? initializeApp({ projectId: cfg.projectId }, 'token-verify');
  }
  return getAuth(cachedVerifyApp);
}

export function getAdminAuthForUserManagement(): Auth {
  return getAuth(getFirebaseAdminApp());
}

export function getFirebaseWebApiKey(): string {
  const cfg = loadFirebaseRuntimeConfig();
  if (!cfg.webApiKey) {
    throw new FirebaseConfigurationError(
      'Firebase Web API key is missing (set FIREBASE_WEB_API_KEY or include apiKey in firebase-applet-config.json).'
    );
  }
  return cfg.webApiKey;
}

export interface FirebasePasswordVerificationResult {
  uid: string;
  email: string;
  emailVerified: boolean;
}

export interface FirebaseAuthGateway {
  verifyPassword(email: string, password: string): Promise<FirebasePasswordVerificationResult>;
  sendPasswordReset(email: string): Promise<void>;
  createUser(params: { email: string; password: string; displayName: string }): Promise<{ uid: string }>;
  deleteUser(uid: string): Promise<void>;
  createCustomToken(uid: string, claims?: Record<string, unknown>): Promise<string>;
}

let testAuthGatewayOverride: FirebaseAuthGateway | null = null;

export function setFirebaseAuthGatewayForTesting(gateway: FirebaseAuthGateway | null): void {
  if (process.env.NODE_ENV !== 'test' && process.env.VITEST !== 'true') {
    throw new Error('setFirebaseAuthGatewayForTesting can only be used in test mode.');
  }
  testAuthGatewayOverride = gateway;
}

export class FirebaseAuthError extends Error {
  code: string;
  constructor(code: string, message: string) {
    super(message);
    this.name = 'FirebaseAuthError';
    this.code = code;
  }
}

export async function verifyPasswordWithFirebaseAuth(
  email: string,
  password: string
): Promise<FirebasePasswordVerificationResult> {
  if (testAuthGatewayOverride) {
    return testAuthGatewayOverride.verifyPassword(email, password);
  }

  const apiKey = getFirebaseWebApiKey();
  const response = await fetch(
    `https://identitytoolkit.googleapis.com/v1/accounts:signInWithPassword?key=${encodeURIComponent(apiKey)}`,
    {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        email,
        password,
        returnSecureToken: true,
      }),
    }
  );

  const payload = (await response.json().catch(() => ({}))) as {
    localId?: string;
    email?: string;
    emailVerified?: boolean;
    error?: { message?: string };
  };

  if (!response.ok || !payload.localId) {
    const rawCode = String(payload.error?.message || 'INVALID_LOGIN_CREDENTIALS').split(':')[0].trim();
    throw new FirebaseAuthError(rawCode, 'Firebase password verification failed.');
  }

  return {
    uid: payload.localId,
    email: String(payload.email || email).toLowerCase(),
    emailVerified: Boolean(payload.emailVerified),
  };
}

export async function sendPasswordResetWithFirebaseAuth(email: string): Promise<void> {
  if (testAuthGatewayOverride) {
    return testAuthGatewayOverride.sendPasswordReset(email);
  }

  const apiKey = getFirebaseWebApiKey();
  const response = await fetch(
    `https://identitytoolkit.googleapis.com/v1/accounts:sendOobCode?key=${encodeURIComponent(apiKey)}`,
    {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        requestType: 'PASSWORD_RESET',
        email,
      }),
    }
  );

  if (!response.ok) {
    const payload = (await response.json().catch(() => ({}))) as { error?: { message?: string } };
    const rawCode = String(payload.error?.message || 'PASSWORD_RESET_FAILED').split(':')[0].trim();
    throw new FirebaseAuthError(rawCode, 'Unable to trigger Firebase password reset.');
  }
}

export async function createFirebaseAuthUser(params: {
  email: string;
  password: string;
  displayName: string;
}): Promise<{ uid: string }> {
  if (testAuthGatewayOverride) {
    return testAuthGatewayOverride.createUser(params);
  }
  const auth = getAdminAuthForUserManagement();
  const created = await auth.createUser({
    email: params.email,
    password: params.password,
    displayName: params.displayName,
    emailVerified: false,
  });
  return { uid: created.uid };
}

export async function deleteFirebaseAuthUser(uid: string): Promise<void> {
  if (testAuthGatewayOverride) {
    return testAuthGatewayOverride.deleteUser(uid);
  }
  const auth = getAdminAuthForUserManagement();
  await auth.deleteUser(uid);
}

export async function createFirebaseCustomToken(
  uid: string,
  claims?: Record<string, unknown>
): Promise<string> {
  if (testAuthGatewayOverride) {
    return testAuthGatewayOverride.createCustomToken(uid, claims);
  }
  const auth = getAdminAuthForUserManagement();
  return auth.createCustomToken(uid, claims);
}

let cachedFirestore: Firestore | null = null;

export function getAdminFirestore(): Firestore {
  if (cachedFirestore) return cachedFirestore;
  const app = getFirebaseAdminApp();
  const cfg = loadFirebaseRuntimeConfig();
  if (cfg.firestoreDatabaseId && cfg.firestoreDatabaseId !== '(default)') {
    cachedFirestore = getFirestore(app, cfg.firestoreDatabaseId);
  } else {
    cachedFirestore = getFirestore(app);
  }
  return cachedFirestore;
}

let cachedStorage: Storage | null = null;

export function getAdminStorageBucket() {
  const cfg = loadFirebaseRuntimeConfig();
  if (!cfg.storageBucket) {
    throw new FirebaseConfigurationError(
      'Firebase storageBucket is missing (set FIREBASE_STORAGE_BUCKET or include firebase-applet-config.json).'
    );
  }
  const app = getFirebaseAdminApp();
  if (!cachedStorage) {
    cachedStorage = getStorage(app);
  }
  return cachedStorage.bucket(cfg.storageBucket);
}

export function resetFirebaseAdminForTesting(): void {
  cachedConfig = null;
  cachedAdminApp = null;
  cachedVerifyApp = null;
  cachedFirestore = null;
  cachedStorage = null;
  testAuthGatewayOverride = null;
}
