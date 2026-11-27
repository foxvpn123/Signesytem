import fs from 'node:fs';
import path from 'node:path';
import { cert, getApp, getApps, initializeApp, type App, type ServiceAccount } from 'firebase-admin/app';
import { getAuth, type Auth } from 'firebase-admin/auth';
import { getFirestore, type Firestore } from 'firebase-admin/firestore';
import { getStorage, type Storage } from 'firebase-admin/storage';

export interface FirebaseRuntimeConfig {
  projectId: string | null;
  firestoreDatabaseId: string | null;
  storageBucket: string | null;
}

export class FirebaseConfigurationError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'FirebaseConfigurationError';
  }
}

let cachedConfig: FirebaseRuntimeConfig | null = null;

export function loadFirebaseRuntimeConfig(): FirebaseRuntimeConfig {
  if (cachedConfig) return cachedConfig;

  let fileProjectId: string | null = null;
  let fileDatabaseId: string | null = null;
  let fileStorageBucket: string | null = null;

  const candidatePaths = [
    path.resolve(process.cwd(), 'firebase-applet-config.json'),
  ];
  try {
    if (typeof import.meta?.url === 'string' && import.meta.url) {
      candidatePaths.push(
        path.resolve(path.dirname(new URL(import.meta.url).pathname), '..', 'firebase-applet-config.json')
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
  };
  return cachedConfig;
}

function parseServiceAccountFromEnv(): (ServiceAccount & { project_id?: string }) | null {
  const rawJson = process.env.FIREBASE_SERVICE_ACCOUNT_JSON?.trim();
  if (rawJson) {
    try {
      const jsonText = rawJson.startsWith('{')
        ? rawJson
        : Buffer.from(rawJson, 'base64').toString('utf8');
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
      clientEmail,
      privateKey: privateKey.replace(/\\n/g, '\n'),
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
}
