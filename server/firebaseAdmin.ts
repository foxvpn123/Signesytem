import fs from 'node:fs';
import path from 'node:path';
import { cert, getApps, initializeApp, type App, type ServiceAccount } from 'firebase-admin/app';
import { getAuth, type Auth } from 'firebase-admin/auth';
import { getFirestore, type Firestore } from 'firebase-admin/firestore';
import { getStorage, type Storage } from 'firebase-admin/storage';
import { logServerError, logServerWarn, sanitizeErrorText } from './logger.ts';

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
  let trimmed = value.trim();
  while (
    trimmed.length >= 2 &&
    ((trimmed.startsWith('"') && trimmed.endsWith('"')) ||
      (trimmed.startsWith("'") && trimmed.endsWith("'")))
  ) {
    // Only strip outer quotes if it doesn't look like a JSON string object that needs JSON.parse
    if (trimmed.startsWith('"') && trimmed.includes('\\"')) {
      break;
    }
    trimmed = trimmed.slice(1, -1).trim();
  }
  return trimmed;
}

function escapeRawNewlinesInJsonStrings(input: string): string {
  let out = '';
  let inString = false;
  let escaped = false;
  for (let i = 0; i < input.length; i++) {
    const ch = input[i];
    if (escaped) {
      out += ch;
      escaped = false;
      continue;
    }
    if (ch === '\\') {
      out += ch;
      escaped = true;
      continue;
    }
    if (ch === '"') {
      inString = !inString;
      out += ch;
      continue;
    }
    if (inString && ch === '\n') {
      out += '\\n';
      continue;
    }
    if (inString && ch === '\r') {
      out += '\\r';
      continue;
    }
    out += ch;
  }
  return out;
}

export function normalizePrivateKey(raw: string): string {
  let key = stripWrappingQuotes(raw);
  key = key
    .replace(/\\\\r\\\\n/g, '\n')
    .replace(/\\\\n/g, '\n')
    .replace(/\\r\\n/g, '\n')
    .replace(/\\n/g, '\n')
    .replace(/\r\n/g, '\n')
    .replace(/\r/g, '\n')
    .trim();

  if (!key.includes('-----BEGIN') || !key.includes('PRIVATE KEY-----')) {
    throw new FirebaseConfigurationError(
      'Firebase service account private_key is malformed or missing PEM headers.'
    );
  }
  return key;
}

export function parseServiceAccountJsonString(
  rawJson: string
): ServiceAccount & { projectId?: string } {
  const cleaned = stripWrappingQuotes(rawJson);
  if (!cleaned) {
    throw new FirebaseConfigurationError('FIREBASE_SERVICE_ACCOUNT_JSON is empty.');
  }

  let candidate = cleaned;
  if (!candidate.startsWith('{') && !candidate.startsWith('"')) {
    try {
      const decoded = Buffer.from(candidate, 'base64').toString('utf8').trim();
      if (decoded.startsWith('{') || decoded.startsWith('"')) {
        candidate = decoded;
      }
    } catch {
      // fall through to JSON.parse validation
    }
  }

  let parsedUnknown: unknown;
  try {
    parsedUnknown = JSON.parse(candidate);
  } catch {
    try {
      parsedUnknown = JSON.parse(escapeRawNewlinesInJsonStrings(candidate));
    } catch {
      throw new FirebaseConfigurationError(
        'FIREBASE_SERVICE_ACCOUNT_JSON is not valid JSON or base64-encoded JSON.'
      );
    }
  }

  // Handle double-encoded JSON strings (e.g. "\"{...}\"")
  if (typeof parsedUnknown === 'string') {
    const inner = parsedUnknown.trim();
    try {
      parsedUnknown = JSON.parse(inner);
    } catch {
      try {
        parsedUnknown = JSON.parse(escapeRawNewlinesInJsonStrings(inner));
      } catch {
        throw new FirebaseConfigurationError(
          'FIREBASE_SERVICE_ACCOUNT_JSON contains a malformed nested JSON string.'
        );
      }
    }
  }

  if (!parsedUnknown || typeof parsedUnknown !== 'object' || Array.isArray(parsedUnknown)) {
    throw new FirebaseConfigurationError('FIREBASE_SERVICE_ACCOUNT_JSON must parse to a JSON object.');
  }

  const parsed = parsedUnknown as Record<string, unknown>;
  const clientEmail = (
    typeof parsed.client_email === 'string'
      ? parsed.client_email
      : typeof parsed.clientEmail === 'string'
      ? parsed.clientEmail
      : ''
  ).trim();
  const privateKeyRaw =
    typeof parsed.private_key === 'string'
      ? parsed.private_key
      : typeof parsed.privateKey === 'string'
      ? parsed.privateKey
      : '';
  const projectId = (
    typeof parsed.project_id === 'string'
      ? parsed.project_id
      : typeof parsed.projectId === 'string'
      ? parsed.projectId
      : ''
  ).trim();

  if (!clientEmail || !clientEmail.includes('@')) {
    throw new FirebaseConfigurationError(
      'FIREBASE_SERVICE_ACCOUNT_JSON is missing a valid client_email.'
    );
  }
  if (!privateKeyRaw) {
    throw new FirebaseConfigurationError(
      'FIREBASE_SERVICE_ACCOUNT_JSON is missing private_key.'
    );
  }

  return {
    projectId: projectId || undefined,
    clientEmail,
    privateKey: normalizePrivateKey(privateKeyRaw),
  };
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

export function parseServiceAccountFromEnv(): (ServiceAccount & { projectId?: string }) | null {
  const rawJson = process.env.FIREBASE_SERVICE_ACCOUNT_JSON?.trim();
  if (rawJson) {
    return parseServiceAccountJsonString(rawJson);
  }

  const clientEmail = process.env.FIREBASE_CLIENT_EMAIL?.trim();
  const privateKey = process.env.FIREBASE_PRIVATE_KEY?.trim();
  if (clientEmail && privateKey) {
    const cleanEmail = stripWrappingQuotes(clientEmail);
    if (!cleanEmail.includes('@')) {
      throw new FirebaseConfigurationError('FIREBASE_CLIENT_EMAIL is invalid.');
    }
    return {
      projectId: process.env.FIREBASE_PROJECT_ID?.trim() || undefined,
      clientEmail: cleanEmail,
      privateKey: normalizePrivateKey(privateKey),
    };
  }

  if (clientEmail || privateKey) {
    throw new FirebaseConfigurationError(
      'Both FIREBASE_CLIENT_EMAIL and FIREBASE_PRIVATE_KEY must be set together, or provide FIREBASE_SERVICE_ACCOUNT_JSON.'
    );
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

export function getFirebaseAdminDiagnostics(): {
  projectId: string | null;
  firestoreDatabaseId: string | null;
  storageBucketConfigured: boolean;
  webApiKeyConfigured: boolean;
  credentialSource: 'service_account_json' | 'individual_env' | 'adc' | 'none';
  credentialsValid: boolean;
  configError?: string;
} {
  const cfg = loadFirebaseRuntimeConfig();
  let credentialSource: 'service_account_json' | 'individual_env' | 'adc' | 'none' = 'none';
  if (process.env.FIREBASE_SERVICE_ACCOUNT_JSON?.trim()) {
    credentialSource = 'service_account_json';
  } else if (process.env.FIREBASE_CLIENT_EMAIL?.trim() || process.env.FIREBASE_PRIVATE_KEY?.trim()) {
    credentialSource = 'individual_env';
  } else if (hasApplicationDefaultCredentialsEnv()) {
    credentialSource = 'adc';
  }

  let credentialsValid = false;
  let configError: string | undefined;
  try {
    const sa = parseServiceAccountFromEnv();
    credentialsValid = Boolean(cfg.projectId && (sa || hasApplicationDefaultCredentialsEnv()));
  } catch (err) {
    configError = err instanceof Error ? sanitizeErrorText(err.message) : 'Invalid Firebase credentials.';
  }

  return {
    projectId: cfg.projectId,
    firestoreDatabaseId: cfg.firestoreDatabaseId,
    storageBucketConfigured: Boolean(cfg.storageBucket),
    webApiKeyConfigured: Boolean(cfg.webApiKey),
    credentialSource,
    credentialsValid,
    ...(configError ? { configError } : {}),
  };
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
    if (serviceAccount.projectId && cfg.projectId && serviceAccount.projectId !== cfg.projectId) {
      logServerWarn('FIREBASE_PROJECT_ID_MISMATCH', {
        configuredProjectId: cfg.projectId,
        serviceAccountProjectId: serviceAccount.projectId,
      });
    }
    try {
      cachedAdminApp = initializeApp({
        credential: cert(serviceAccount),
        projectId: serviceAccount.projectId || cfg.projectId,
        storageBucket: cfg.storageBucket || undefined,
      });
      return cachedAdminApp;
    } catch (err) {
      logServerError('FIREBASE_ADMIN_INIT_FAILED', err, {
        projectId: serviceAccount.projectId || cfg.projectId,
        credentialSource: process.env.FIREBASE_SERVICE_ACCOUNT_JSON ? 'service_account_json' : 'individual_env',
      });
      throw new FirebaseConfigurationError(
        'Firebase Admin SDK failed to initialize with the configured service account credentials. Verify FIREBASE_SERVICE_ACCOUNT_JSON or private key formatting.'
      );
    }
  }

  if (hasApplicationDefaultCredentialsEnv()) {
    try {
      cachedAdminApp = initializeApp({
        projectId: cfg.projectId,
        storageBucket: cfg.storageBucket || undefined,
      });
      return cachedAdminApp;
    } catch (err) {
      logServerError('FIREBASE_ADMIN_ADC_INIT_FAILED', err, { projectId: cfg.projectId });
      throw new FirebaseConfigurationError(
        'Firebase Admin SDK failed to initialize via Application Default Credentials.'
      );
    }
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

export interface FirebaseAuthUserRecord {
  uid: string;
  email: string;
  emailVerified: boolean;
  disabled: boolean;
  providerIds: string[];
}

export interface FirebaseAuthGateway {
  verifyPassword(email: string, password: string): Promise<FirebasePasswordVerificationResult>;
  sendPasswordReset(email: string): Promise<void>;
  createUser(params: { email: string; password: string; displayName: string }): Promise<{ uid: string }>;
  deleteUser(uid: string): Promise<void>;
  createCustomToken(uid: string, claims?: Record<string, unknown>): Promise<string>;
  getUserByEmail?(email: string): Promise<FirebaseAuthUserRecord | null>;
  updateUser?(uid: string, params: { password?: string; displayName?: string }): Promise<void>;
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

export async function getFirebaseAuthUserByEmail(
  email: string
): Promise<FirebaseAuthUserRecord | null> {
  if (testAuthGatewayOverride) {
    if (testAuthGatewayOverride.getUserByEmail) {
      return testAuthGatewayOverride.getUserByEmail(email);
    }
    return null;
  }
  const auth = getAdminAuthForUserManagement();
  try {
    const user = await auth.getUserByEmail(email);
    return {
      uid: user.uid,
      email: (user.email || email).toLowerCase(),
      emailVerified: Boolean(user.emailVerified),
      disabled: Boolean(user.disabled),
      providerIds: (user.providerData || []).map((p) => p.providerId).filter(Boolean),
    };
  } catch (err) {
    const code =
      err && typeof err === 'object' && 'code' in err ? String((err as { code: unknown }).code) : '';
    if (code === 'auth/user-not-found') {
      return null;
    }
    throw err;
  }
}

export async function updateFirebaseAuthUser(
  uid: string,
  params: { password?: string; displayName?: string }
): Promise<void> {
  if (testAuthGatewayOverride) {
    if (testAuthGatewayOverride.updateUser) {
      return testAuthGatewayOverride.updateUser(uid, params);
    }
    return;
  }
  const auth = getAdminAuthForUserManagement();
  await auth.updateUser(uid, params);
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

export function classifyFirebaseError(err: unknown): {
  status: number;
  code: string;
  message: string;
} | null {
  if (err instanceof FirebaseConfigurationError) {
    return {
      status: 503,
      code: 'SERVER_CONFIGURATION_ERROR',
      message: err.message,
    };
  }

  const fbCode =
    err && typeof err === 'object' && 'code' in err ? String((err as { code: unknown }).code) : '';
  const rawMessage = err instanceof Error ? err.message : '';
  const lowerMsg = rawMessage.toLowerCase();

  if (fbCode === 'auth/email-already-exists') {
    return {
      status: 409,
      code: 'EMAIL_EXISTS',
      message: 'This email address is already registered.',
    };
  }
  if (fbCode === 'auth/invalid-email') {
    return {
      status: 400,
      code: 'INVALID_EMAIL',
      message: 'Please enter a valid email address.',
    };
  }
  if (fbCode === 'auth/invalid-password' || fbCode === 'auth/weak-password') {
    return {
      status: 400,
      code: 'INVALID_PASSWORD',
      message: 'Password must be at least 6 characters.',
    };
  }
  if (fbCode === 'auth/invalid-phone-number') {
    return {
      status: 400,
      code: 'INVALID_MOBILE',
      message: 'Please enter a valid mobile number.',
    };
  }
  if (fbCode === 'auth/operation-not-allowed' || rawMessage.includes('OPERATION_NOT_ALLOWED')) {
    return {
      status: 503,
      code: 'EMAIL_PASSWORD_AUTH_DISABLED',
      message:
        'Email/Password authentication is not enabled in Firebase Authentication. Contact an administrator.',
    };
  }
  if (
    fbCode === 'auth/too-many-requests' ||
    fbCode === '8' ||
    fbCode === 'resource-exhausted' ||
    lowerMsg.includes('quota exceeded')
  ) {
    return {
      status: 429,
      code: 'SERVICE_RATE_LIMITED',
      message: 'Authentication service is temporarily busy. Please wait a moment and try again.',
    };
  }
  if (
    fbCode === 'app/invalid-credential' ||
    fbCode === 'auth/invalid-credential' ||
    fbCode === '16' ||
    fbCode === 'unauthenticated' ||
    lowerMsg.includes('invalid_grant') ||
    lowerMsg.includes('could not load the default credentials') ||
    lowerMsg.includes('decoder routines') ||
    lowerMsg.includes('private key')
  ) {
    return {
      status: 503,
      code: 'SERVER_CONFIGURATION_ERROR',
      message:
        'Server Firebase credentials are invalid or misconfigured. Contact an administrator.',
    };
  }
  if (
    fbCode === 'auth/insufficient-permission' ||
    fbCode === '7' ||
    fbCode === 'permission-denied' ||
    lowerMsg.includes('permission_denied') ||
    lowerMsg.includes('missing or insufficient permissions')
  ) {
    return {
      status: 503,
      code: 'FIREBASE_PERMISSION_ERROR',
      message:
        'Firebase service account lacks required IAM permissions for Firestore or Authentication.',
    };
  }
  if (
    fbCode === '5' ||
    fbCode === 'not-found' ||
    (lowerMsg.includes('database') && lowerMsg.includes('not found'))
  ) {
    return {
      status: 503,
      code: 'FIREBASE_DATABASE_NOT_FOUND',
      message:
        'Configured Firestore database was not found. Verify FIREBASE_PROJECT_ID and FIREBASE_DATABASE_ID.',
    };
  }

  return null;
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
