import {
  FirebaseConfigurationError,
  hasExplicitServiceAccountEnv,
  isProductionEnvironment,
} from './firebaseAdmin.ts';
import { logServerError } from './logger.ts';
import type { PdfTemplateRecord, SignatureBoxConfig, SystemSettingsRecord } from './shared.ts';

export interface ActorIdentityInput {
  uid: string;
  email: string;
  emailVerified: boolean;
  name?: string;
}

export interface VerifiedActorRecord {
  uid: string;
  email: string;
  emailVerified: boolean;
  role: 'admin' | 'agent';
  agentStatus: 'pending_approval' | 'active' | 'rejected' | 'suspended' | null;
  agentCode: string | null;
  fullName: string;
}

export interface AgentAuthRecord {
  uid: string;
  email: string;
  agentCode: string;
  fullName: string;
  status: 'pending_approval' | 'active' | 'rejected' | 'suspended';
  role: 'admin' | 'agent';
}

export interface SignFlowHealthStatus {
  ok: boolean;
  backend: 'firebase' | 'sqlite';
  database: boolean;
  storage: boolean;
  firebaseAdminConfigured: boolean;
  templateConfigured: boolean;
  productionSigningEnabled: boolean;
  activeTemplateVersion: number | null;
}

export interface RequestDetailPayload {
  request: Record<string, unknown>;
  assignments: Array<Record<string, unknown>>;
  document: Record<string, unknown> | null;
  history: Array<Record<string, unknown>>;
}

export interface SignFlowStore {
  readonly backendName: 'firebase' | 'sqlite';
  init(): Promise<void>;
  healthCheck(): Promise<SignFlowHealthStatus>;
  resolveActor(verified: ActorIdentityInput, bootstrapAdminEmail: string): Promise<VerifiedActorRecord>;
  lookupAgentByCode(normalizedCode: string): Promise<AgentAuthRecord | null>;
  findAgentConflict(normalizedCode: string, email: string): Promise<'CODE_EXISTS' | 'EMAIL_EXISTS' | null>;
  hasAnyProfileForUidOrEmail(uid: string, email: string): Promise<boolean>;
  setLocalPasswordHash?(uid: string, password: string): Promise<void>;
  verifyLocalPassword?(uid: string, password: string): Promise<boolean>;
  getSettings(): Promise<SystemSettingsRecord>;
  updateSettings(params: {
    productionSigningEnabled: boolean;
    tokenExpiryHours: number;
    dataRetentionDays: number;
    agentCodePatterns: string[];
    actorUid: string;
  }): Promise<void>;

  getActiveTemplate(): Promise<PdfTemplateRecord | undefined>;
  getTemplateById(templateId: string): Promise<PdfTemplateRecord | undefined>;
  listTemplates(): Promise<PdfTemplateRecord[]>;
  readTemplateBytes(template: PdfTemplateRecord): Promise<Buffer>;
  uploadTemplate(params: {
    name: string;
    pdfBytes: Buffer;
    checksumSha256: string;
    pageWidth: number;
    pageHeight: number;
    rotation: number;
    principalBox: SignatureBoxConfig;
    spouseBox: SignatureBoxConfig;
    actorUid: string;
  }): Promise<{ templateId: string; version: number; checksumSha256: string }>;
  calibrateTemplate(params: {
    sourceTemplate: PdfTemplateRecord;
    name?: string;
    principalBox: SignatureBoxConfig;
    spouseBox: SignatureBoxConfig;
    activate: boolean;
    actorUid: string;
  }): Promise<{ templateId: string; version: number }>;
  activateTemplate(templateId: string, actorUid: string): Promise<{ version: number } | null>;

  registerAgent(params: {
    uid: string;
    email: string;
    emailVerified: boolean;
    fullName: string;
    normalizedCode: string;
    mobile: string;
  }): Promise<{ alreadyRegistered: boolean; status: string }>;

  expireStaleRequests(): Promise<void>;

  getAgentDashboard(uid: string): Promise<{
    metrics: {
      total: number;
      pending: number;
      partiallySigned: number;
      collected: number;
      completed: number;
      expired: number;
    };
    recentRequests: Array<Record<string, unknown>>;
    recentActivity: Array<Record<string, unknown>>;
  }>;

  listAgentRequests(params: {
    uid: string;
    search: string;
    status: string;
    dateFrom: string;
    dateTo: string;
    page: number;
    pageSize: number;
  }): Promise<{ items: Array<Record<string, unknown>>; total: number; page: number; pageSize: number }>;

  createSignatureRequest(params: {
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
  }): Promise<Record<string, unknown>>;

  getRequestDetail(requestId: string): Promise<RequestDetailPayload | null>;
  revokeRequest(params: {
    requestId: string;
    actorUid: string;
    actorRole: 'admin' | 'agent';
  }): Promise<
    | { ok: true }
    | { error: 'NOT_FOUND' | 'FORBIDDEN' | 'INVALID_STATE'; currentStatus?: string }
  >;

  getSigningLinkMetadata(tokenHash: string): Promise<{
    tokenId: string;
    requestId: string;
    assignmentId: string;
    role: 'principal' | 'spouse';
    tokenStatus: string;
    expiresAt: string;
    requestStatus: string;
    isTestRequest: number;
    templateId: string;
    templateVersion: number;
  } | null>;

  submitSignature(params: {
    tokenHash: string;
    submissionId: string;
    pngFilename: string;
    pngBuffer: Buffer;
    pngChecksum: string;
    language: 'en' | 'si' | 'ta';
    ipHash: string;
    userAgent: string;
    productionSigningEnabled: boolean;
  }): Promise<{
    requestId: string;
    agentUid: string;
    templateId: string;
    role: 'principal' | 'spouse';
    allSigned: boolean;
    signatureMode: 'principal_only' | 'principal_and_spouse';
  }>;

  getSubmissionsForRequest(requestId: string): Promise<Array<{ role: 'principal' | 'spouse'; filePath: string }>>;
  readPrivateFile(subDir: 'templates' | 'signatures' | 'generated', filePath: string): Promise<Buffer>;
  saveGeneratedDocument(params: {
    documentId: string;
    requestId: string;
    agentUid: string;
    templateId: string;
    templateVersion: number;
    storedName: string;
    pdfBuffer: Buffer;
    checksumSha256: string;
    filename: string;
  }): Promise<void>;

  getDocumentMetaForDownload(documentId: string): Promise<{
    documentId: string;
    requestId: string;
    agentUid: string;
    filename: string;
  } | null>;

  getDocumentForStream(documentId: string): Promise<{
    documentId: string;
    filePath: string;
    filename: string;
    checksumSha256: string;
  } | null>;

  getAdminOverview(): Promise<{
    metrics: {
      totalAgents: number;
      activeAgents: number;
      pendingApprovals: number;
      totalRequests: number;
      pendingSignatures: number;
      signaturesCollected: number;
      completedRequests: number;
      expiredRequests: number;
    };
    dailyActivity: Array<{ day: string; count: number }>;
    monthlyActivity: Array<{ month: string; count: number }>;
  }>;

  listAdminAgents(params: { search: string; status: string }): Promise<Array<Record<string, unknown>>>;
  updateAgentStatus(params: {
    uid: string;
    status: 'active' | 'rejected' | 'suspended';
    rejectionReason?: string;
    actorUid: string;
  }): Promise<boolean>;
  listAgentRequestsAdmin(uid: string): Promise<Array<Record<string, unknown>>>;

  listAdminRequests(params: {
    search: string;
    agentCode: string;
    status: string;
  }): Promise<Array<Record<string, unknown>>>;

  updateAdminRequestStatus(params: {
    requestId: string;
    status: 'ready_for_review' | 'completed' | 'revoked';
    actorUid: string;
  }): Promise<{ ok: true } | { error: 'NOT_FOUND' | 'SIGNATURES_INCOMPLETE' }>;

  listAdminDocuments(params: {
    search: string;
    agentCode: string;
    status: string;
    dateFrom: string;
    dateTo: string;
  }): Promise<Array<Record<string, unknown>>>;

  listAuditLogs(params: { action: string; role: string }): Promise<Array<Record<string, unknown>>>;

  recordAuditEvent(params: {
    actorUid?: string | null;
    actorRole: 'admin' | 'agent' | 'signer' | 'system';
    action: string;
    targetType: string;
    targetId: string;
    details?: Record<string, unknown>;
  }): Promise<void>;
}

let activeStorePromise: Promise<SignFlowStore> | null = null;

export function shouldUseFirebaseStore(): boolean {
  if (process.env.SIGNFLOW_STORAGE_BACKEND === 'sqlite') {
    return false;
  }
  if (process.env.SIGNFLOW_STORAGE_BACKEND === 'firebase') {
    return true;
  }
  if (isProductionEnvironment()) {
    return true;
  }
  return hasExplicitServiceAccountEnv();
}

export async function getStore(): Promise<SignFlowStore> {
  const useFirebase = shouldUseFirebaseStore();
  if (!useFirebase && isProductionEnvironment()) {
    throw new FirebaseConfigurationError(
      'SQLite fallback is disabled in production. Configure Firebase Admin credentials.'
    );
  }

  if (!activeStorePromise) {
    activeStorePromise = (async () => {
      if (useFirebase) {
        const { FirestoreSignFlowStore } = await import('./firestoreStore.ts');
        const store = new FirestoreSignFlowStore();
        await store.init();
        return store;
      }
      const { SqliteSignFlowStore } = await import('./sqliteStore.ts');
      const store = new SqliteSignFlowStore();
      await store.init();
      return store;
    })();
  }
  try {
    return await activeStorePromise;
  } catch (err) {
    activeStorePromise = null;
    logServerError('STORE_INIT_FAILED', err, { backend: useFirebase ? 'firebase' : 'sqlite' });
    throw err;
  }
}

export function resetStoreForTesting(): void {
  activeStorePromise = null;
}

export function setStoreForTesting(store: SignFlowStore | null): void {
  if (process.env.NODE_ENV !== 'test' && process.env.VITEST !== 'true') {
    throw new Error('setStoreForTesting can only be used in test mode.');
  }
  activeStorePromise = store ? Promise.resolve(store) : null;
}
