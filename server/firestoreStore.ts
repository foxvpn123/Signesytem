import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { FieldValue, Timestamp, type Firestore } from 'firebase-admin/firestore';
import {
  DEFAULT_AGENT_CODE_PATTERNS,
  DEFAULT_PRINCIPAL_BOX,
  DEFAULT_SPOUSE_BOX,
  mergeCompactDefaultsIfLegacy,
  normalizeAgentCode,
  sha256Buffer,
  type PdfTemplateRecord,
  type SignatureBoxConfig,
  type SystemSettingsRecord,
} from './shared.ts';
import {
  getAdminFirestore,
  getAdminStorageBucket,
  isFirebaseAdminConfigured,
} from './firebaseAdmin.ts';
import { logServerWarn } from './logger.ts';
import { TemplateConfigError } from './pdf.ts';
import type {
  ActorIdentityInput,
  AgentAuthRecord,
  RequestDetailPayload,
  SignFlowHealthStatus,
  SignFlowStore,
  VerifiedActorRecord,
} from './store.ts';

function toIso(val: unknown): string {
  if (!val) return new Date(0).toISOString();
  if (val instanceof Timestamp) return val.toDate().toISOString();
  if (typeof val === 'object' && val !== null && 'toDate' in val && typeof (val as { toDate: () => Date }).toDate === 'function') {
    return (val as { toDate: () => Date }).toDate().toISOString();
  }
  if (typeof val === 'string') return val;
  if (val instanceof Date) return val.toISOString();
  return new Date(0).toISOString();
}

function resolveBundledTemplatePath(): string | null {
  const candidates: string[] = [];
  if (process.env.SIGNFLOW_SOURCE_PDF) {
    candidates.push(path.resolve(process.env.SIGNFLOW_SOURCE_PDF));
  }
  candidates.push(
    path.resolve(process.cwd(), 'public', 'assets', 'aistudio', 'Signacher_card__b3f8d379.pdf')
  );
  try {
    if (typeof import.meta?.url === 'string' && import.meta.url) {
      candidates.push(
        path.resolve(
          path.dirname(new URL(import.meta.url).pathname),
          '..',
          'public',
          'assets',
          'aistudio',
          'Signacher_card__b3f8d379.pdf'
        )
      );
    }
  } catch {
    // Ignore import.meta.url unavailability under CJS bundling
  }

  for (const p of candidates) {
    if (fs.existsSync(p)) return p;
  }
  return null;
}

function encodeLockId(value: string): string {
  return Buffer.from(value, 'utf8').toString('base64url');
}

function mapTemplateDoc(data: FirebaseFirestore.DocumentData): PdfTemplateRecord {
  const principalBox = (data.principalBox as SignatureBoxConfig | undefined) ?? DEFAULT_PRINCIPAL_BOX;
  const spouseBox = (data.spouseBox as SignatureBoxConfig | undefined) ?? DEFAULT_SPOUSE_BOX;
  return {
    template_id: String(data.templateId),
    name: String(data.name),
    version: Number(data.version),
    file_path: String(data.storagePath || data.filePath || `${data.templateId}.pdf`),
    checksum_sha256: String(data.checksumSha256),
    page_width: Number(data.pageWidth ?? 595.28),
    page_height: Number(data.pageHeight ?? 841.89),
    rotation: Number(data.rotation ?? 0),
    principal_box_json: JSON.stringify(principalBox),
    spouse_box_json: JSON.stringify(spouseBox),
    is_active: data.isActive ? 1 : 0,
    updated_by: data.updatedBy ? String(data.updatedBy) : null,
    created_at: toIso(data.createdAt),
  };
}

function mapRequestDoc(data: FirebaseFirestore.DocumentData) {
  return {
    request_id: String(data.requestId),
    agent_uid: String(data.agentUid),
    agent_code: String(data.agentCode),
    customer_name: String(data.customerName),
    signature_mode: String(data.signatureMode) as 'principal_only' | 'principal_and_spouse',
    status: String(data.status),
    is_test_request: data.isTestRequest ? 1 : 0,
    template_id: String(data.templateId),
    template_version: Number(data.templateVersion),
    replaces_request_id: data.replacesRequestId ? String(data.replacesRequestId) : null,
    replaced_by_request_id: data.replacedByRequestId ? String(data.replacedByRequestId) : null,
    expires_at: toIso(data.expiresAt),
    created_at: toIso(data.createdAt),
    updated_at: toIso(data.updatedAt),
  };
}

export class FirestoreSignFlowStore implements SignFlowStore {
  readonly backendName = 'firebase' as const;
  private initialized = false;

  constructor(
    private readonly deps?: {
      firestore?: Firestore;
      bucket?: ReturnType<typeof getAdminStorageBucket>;
      firebaseConfiguredOverride?: boolean;
    }
  ) {}

  private get firestore(): Firestore {
    return this.deps?.firestore ?? getAdminFirestore();
  }

  private get bucket() {
    return this.deps?.bucket ?? getAdminStorageBucket();
  }

  private privateObjectKey(subDir: 'templates' | 'signatures' | 'generated', filePath: string): string {
    const clean = path.posix.basename(filePath.replace(/\\/g, '/'));
    if (!clean || clean === '.' || clean === '..' || filePath.includes('..')) {
      throw new Error('Invalid storage object path.');
    }
    if (filePath.startsWith(`private/${subDir}/`)) {
      return filePath;
    }
    return `private/${subDir}/${clean}`;
  }

  async init(): Promise<void> {
    if (this.initialized) return;
    const db = this.firestore;

    // 1. Ensure global system_settings document exists (and transparently upgrade legacy bootstrap patterns)
    const settingsRef = db.collection('system_settings').doc('global');
    const settingsSnap = await settingsRef.get();
    if (!settingsSnap.exists) {
      await settingsRef.set({
        settingId: 'global',
        productionSigningEnabled: false,
        tokenExpiryHours: 24,
        dataRetentionDays: 365,
        agentCodePatterns: DEFAULT_AGENT_CODE_PATTERNS,
        requireAdminMfaNotice: true,
        updatedBy: 'system_bootstrap',
        updatedAt: FieldValue.serverTimestamp(),
      });
    } else {
      const existingData = settingsSnap.data() || {};
      const existingPatterns = Array.isArray(existingData.agentCodePatterns)
        ? existingData.agentCodePatterns.filter((p): p is string => typeof p === 'string')
        : [];
      const merged = mergeCompactDefaultsIfLegacy(
        existingPatterns,
        typeof existingData.updatedBy === 'string' ? existingData.updatedBy : null
      );
      if (merged.upgraded) {
        await settingsRef.set(
          {
            agentCodePatterns: merged.patterns,
            updatedAt: FieldValue.serverTimestamp(),
          },
          { merge: true }
        );
      }
    }

    // 2. Ensure at least one active template exists (isolate Storage failure so auth routes remain available)
    try {
      const templatesSnap = await db.collection('pdf_templates').limit(20).get();
      const hasActive = templatesSnap.docs.some((d) => Boolean(d.data().isActive));
      if (!hasActive && templatesSnap.empty) {
        const sourcePath = resolveBundledTemplatePath();
        if (sourcePath) {
          const pdfBytes = fs.readFileSync(sourcePath);
          const checksum = sha256Buffer(pdfBytes);
          const storagePath = 'private/templates/tpl_janashakthi_v1.pdf';
          await this.bucket.file(storagePath).save(pdfBytes, {
            contentType: 'application/pdf',
            resumable: false,
            metadata: {
              cacheControl: 'private, no-store',
              metadata: { checksumSha256: checksum, templateId: 'tpl_janashakthi_v1' },
            },
          });

          await db.collection('pdf_templates').doc('tpl_janashakthi_v1').set({
            templateId: 'tpl_janashakthi_v1',
            name: 'Janashakthi Official Signature Card (Signacher card .pdf)',
            version: 1,
            storagePath,
            checksumSha256: checksum,
            pageWidth: 595.28,
            pageHeight: 841.89,
            rotation: 0,
            principalBox: DEFAULT_PRINCIPAL_BOX,
            spouseBox: DEFAULT_SPOUSE_BOX,
            isActive: true,
            updatedBy: 'system_bootstrap',
            createdAt: FieldValue.serverTimestamp(),
          });

          await this.recordAuditEvent({
            actorUid: 'system',
            actorRole: 'system',
            action: 'TEMPLATE_BOOTSTRAPPED',
            targetType: 'pdf_template',
            targetId: 'tpl_janashakthi_v1',
            details: { checksum, version: 1 },
          });
        }
      }
    } catch (err) {
      logServerWarn('TEMPLATE_STORAGE_BOOTSTRAP_FAILED', { templateId: 'tpl_janashakthi_v1' }, err);
    }

    this.initialized = true;
  }

  async healthCheck(): Promise<SignFlowHealthStatus> {
    const firebaseConfigured = this.deps?.firebaseConfiguredOverride ?? isFirebaseAdminConfigured();
    let databaseOk = false;
    let storageOk = false;
    let templateConfigured = false;
    let productionSigningEnabled = false;
    let activeTemplateVersion: number | null = null;

    if (firebaseConfigured) {
      try {
        await this.init();
        const settings = await this.getSettings();
        productionSigningEnabled = settings.production_signing_enabled === 1;
        databaseOk = true;

        try {
          const [bucketExists] = await this.bucket.exists();
          storageOk = Boolean(bucketExists);
        } catch (err) {
          storageOk = false;
          logServerWarn('HEALTHCHECK_STORAGE_FAILED', undefined, err);
        }

        const tpl = await this.getActiveTemplate();
        if (tpl) {
          activeTemplateVersion = tpl.version;
          try {
            await this.readTemplateBytes(tpl);
            templateConfigured = true;
          } catch (err) {
            templateConfigured = false;
            logServerWarn('HEALTHCHECK_TEMPLATE_FAILED', { templateId: tpl.template_id }, err);
          }
        }
      } catch (err) {
        databaseOk = false;
        logServerWarn('HEALTHCHECK_FIRESTORE_FAILED', undefined, err);
      }
    }

    return {
      ok: firebaseConfigured && databaseOk && storageOk && templateConfigured,
      backend: 'firebase',
      database: databaseOk,
      storage: storageOk,
      firebaseAdminConfigured: firebaseConfigured,
      templateConfigured,
      productionSigningEnabled,
      activeTemplateVersion,
    };
  }

  async resolveActor(verified: ActorIdentityInput, bootstrapAdminEmail: string): Promise<VerifiedActorRecord> {
    const db = this.firestore;
    const isBootstrappedAdmin = verified.emailVerified && verified.email === bootstrapAdminEmail;

    const [userSnap, agentSnap, adminSnap] = await Promise.all([
      db.collection('users').doc(verified.uid).get(),
      db.collection('agents').doc(verified.uid).get(),
      db.collection('admins').doc(verified.uid).get(),
    ]);

    const userData = userSnap.exists ? userSnap.data() : undefined;
    const agentData = agentSnap.exists ? agentSnap.data() : undefined;

    const resolvedEmail = String(verified.email || userData?.email || agentData?.email || '').toLowerCase();

    if (isBootstrappedAdmin) {
      if (!userSnap.exists) {
        await db.collection('users').doc(verified.uid).set({
          uid: verified.uid,
          email: resolvedEmail,
          fullName: verified.name || 'System Administrator',
          role: 'admin',
          status: 'active',
          createdAt: FieldValue.serverTimestamp(),
          updatedAt: FieldValue.serverTimestamp(),
        });
      } else if (userData?.role !== 'admin' || userData?.status !== 'active') {
        await db.collection('users').doc(verified.uid).update({
          role: 'admin',
          status: 'active',
          updatedAt: FieldValue.serverTimestamp(),
        });
      }

      if (!adminSnap.exists) {
        await db.collection('admins').doc(verified.uid).set({
          uid: verified.uid,
          email: resolvedEmail,
          createdAt: FieldValue.serverTimestamp(),
        });
      }

      return {
        uid: verified.uid,
        email: resolvedEmail,
        emailVerified: true,
        role: 'admin',
        agentStatus: 'active',
        agentCode: agentData?.agentCode ? String(agentData.agentCode) : 'ADMIN',
        fullName: userData?.fullName ? String(userData.fullName) : verified.name || 'System Administrator',
      };
    }

    if ((adminSnap.exists || (userData?.role === 'admin' && userData?.status === 'active')) && verified.emailVerified) {
      return {
        uid: verified.uid,
        email: resolvedEmail,
        emailVerified: true,
        role: 'admin',
        agentStatus: 'active',
        agentCode: agentData?.agentCode ? String(agentData.agentCode) : 'ADMIN',
        fullName: userData?.fullName ? String(userData.fullName) : verified.name || resolvedEmail,
      };
    }

    return {
      uid: verified.uid,
      email: resolvedEmail,
      emailVerified: verified.emailVerified,
      role: 'agent',
      agentStatus: (agentData?.status ?? userData?.status ?? null) as VerifiedActorRecord['agentStatus'],
      agentCode: agentData?.agentCode ? String(agentData.agentCode) : null,
      fullName: String(agentData?.fullName || userData?.fullName || verified.name || resolvedEmail),
    };
  }

  async lookupAgentByCode(normalizedCode: string): Promise<AgentAuthRecord | null> {
    const db = this.firestore;
    const codeLockRef = db.collection('agent_code_locks').doc(encodeLockId(normalizedCode));
    const lockSnap = await codeLockRef.get();

    let agentDoc: FirebaseFirestore.DocumentSnapshot | null = null;
    let needsMigration = false;

    if (lockSnap.exists && lockSnap.data()?.uid) {
      const uid = String(lockSnap.data()!.uid);
      const snap = await db.collection('agents').doc(uid).get();
      if (snap.exists && snap.data()) {
        agentDoc = snap;
      }
    }

    if (!agentDoc) {
      const byNorm = await db
        .collection('agents')
        .where('agentCodeNormalized', '==', normalizedCode)
        .limit(1)
        .get();
      if (!byNorm.empty) {
        agentDoc = byNorm.docs[0];
        needsMigration = true;
      }
    }

    if (!agentDoc) {
      const byRaw = await db
        .collection('agents')
        .where('agentCode', '==', normalizedCode)
        .limit(1)
        .get();
      if (!byRaw.empty) {
        agentDoc = byRaw.docs[0];
        needsMigration = true;
      }
    }

    // Legacy fallback: scan bounded agents collection for un-normalized legacy agentCode values (e.g., mixed case/spaces)
    if (!agentDoc) {
      const allAgents = await db.collection('agents').limit(1000).get();
      const matched = allAgents.docs.find((d) => {
        const rawCode = d.data()?.agentCode;
        return typeof rawCode === 'string' && normalizeAgentCode(rawCode) === normalizedCode;
      });
      if (matched) {
        agentDoc = matched;
        needsMigration = true;
      }
    }

    if (!agentDoc || !agentDoc.exists || !agentDoc.data()) {
      return null;
    }

    const data = agentDoc.data()!;
    const uid = String(data.uid || agentDoc.id);
    const email = String(data.email || '').trim().toLowerCase();
    if (!email) return null;

    if (needsMigration) {
      const emailLockRef = db.collection('agent_email_locks').doc(encodeLockId(email));
      await db
        .runTransaction(async (tx) => {
          const [curLock, curEmailLock] = await Promise.all([tx.get(codeLockRef), tx.get(emailLockRef)]);
          if (!curLock.exists) {
            tx.set(codeLockRef, {
              uid,
              agentCode: normalizedCode,
              createdAt: FieldValue.serverTimestamp(),
            });
          }
          if (!curEmailLock.exists) {
            tx.set(emailLockRef, {
              uid,
              email,
              createdAt: FieldValue.serverTimestamp(),
            });
          }
          if (data.agentCodeNormalized !== normalizedCode || data.agentCode !== normalizedCode) {
            tx.update(agentDoc!.ref, {
              agentCode: normalizedCode,
              agentCodeNormalized: normalizedCode,
              updatedAt: FieldValue.serverTimestamp(),
            });
          }
        })
        .catch(() => {});
    }

    const userSnap = await db.collection('users').doc(uid).get();
    const userRole = userSnap.exists && userSnap.data()?.role === 'admin' ? 'admin' : 'agent';

    return {
      uid,
      email,
      agentCode: normalizeAgentCode(String(data.agentCode || normalizedCode)),
      fullName: String(data.fullName || ''),
      status: (data.status || 'pending_approval') as AgentAuthRecord['status'],
      role: userRole,
    };
  }

  async findAgentConflict(normalizedCode: string, email: string): Promise<'CODE_EXISTS' | 'EMAIL_EXISTS' | null> {
    const db = this.firestore;
    const normalizedEmail = email.trim().toLowerCase();
    const codeLockRef = db.collection('agent_code_locks').doc(encodeLockId(normalizedCode));
    const emailLockRef = db.collection('agent_email_locks').doc(encodeLockId(normalizedEmail));

    const [codeLock, emailLock, dupCodeSnap, dupEmailSnap] = await Promise.all([
      codeLockRef.get(),
      emailLockRef.get(),
      db.collection('agents').where('agentCodeNormalized', '==', normalizedCode).limit(1).get(),
      db.collection('agents').where('email', '==', normalizedEmail).limit(1).get(),
    ]);

    if (codeLock.exists || !dupCodeSnap.empty) return 'CODE_EXISTS';
    if (emailLock.exists || !dupEmailSnap.empty) return 'EMAIL_EXISTS';

    const existingLegacy = await this.lookupAgentByCode(normalizedCode);
    if (existingLegacy) return 'CODE_EXISTS';

    return null;
  }

  async hasAnyProfileForUidOrEmail(uid: string, email: string): Promise<boolean> {
    const db = this.firestore;
    const normalizedEmail = email.trim().toLowerCase();
    const emailLockRef = db.collection('agent_email_locks').doc(encodeLockId(normalizedEmail));
    const [userSnap, agentSnap, adminSnap, emailLockSnap, agentsByEmailSnap] = await Promise.all([
      db.collection('users').doc(uid).get(),
      db.collection('agents').doc(uid).get(),
      db.collection('admins').doc(uid).get(),
      emailLockRef.get(),
      db.collection('agents').where('email', '==', normalizedEmail).limit(1).get(),
    ]);
    return (
      userSnap.exists ||
      agentSnap.exists ||
      adminSnap.exists ||
      emailLockSnap.exists ||
      !agentsByEmailSnap.empty
    );
  }

  async getSettings(): Promise<SystemSettingsRecord> {
    const snap = await this.firestore.collection('system_settings').doc('global').get();
    const d = snap.data() || {};
    const rawPatterns = Array.isArray(d.agentCodePatterns)
      ? d.agentCodePatterns.filter((p): p is string => typeof p === 'string')
      : DEFAULT_AGENT_CODE_PATTERNS;
    const { patterns } = mergeCompactDefaultsIfLegacy(
      rawPatterns,
      typeof d.updatedBy === 'string' ? d.updatedBy : null
    );

    return {
      setting_id: 'global',
      production_signing_enabled: d.productionSigningEnabled ? 1 : 0,
      token_expiry_hours: Number(d.tokenExpiryHours ?? 24),
      data_retention_days: Number(d.dataRetentionDays ?? 365),
      agent_code_patterns_json: JSON.stringify(patterns),
      require_admin_mfa_notice: d.requireAdminMfaNotice === false ? 0 : 1,
      updated_by: d.updatedBy ? String(d.updatedBy) : null,
      updated_at: toIso(d.updatedAt),
    };
  }

  async updateSettings(params: {
    productionSigningEnabled: boolean;
    tokenExpiryHours: number;
    dataRetentionDays: number;
    agentCodePatterns: string[];
    actorUid: string;
  }): Promise<void> {
    await this.firestore.collection('system_settings').doc('global').set(
      {
        settingId: 'global',
        productionSigningEnabled: params.productionSigningEnabled,
        tokenExpiryHours: params.tokenExpiryHours,
        dataRetentionDays: params.dataRetentionDays,
        agentCodePatterns: params.agentCodePatterns,
        updatedBy: params.actorUid,
        updatedAt: FieldValue.serverTimestamp(),
      },
      { merge: true }
    );
  }

  async getActiveTemplate(): Promise<PdfTemplateRecord | undefined> {
    const snap = await this.firestore.collection('pdf_templates').where('isActive', '==', true).get();
    if (snap.empty) return undefined;
    const mapped = snap.docs.map((d) => mapTemplateDoc(d.data()));
    mapped.sort((a, b) => b.version - a.version);
    return mapped[0];
  }

  async getTemplateById(templateId: string): Promise<PdfTemplateRecord | undefined> {
    const snap = await this.firestore.collection('pdf_templates').doc(templateId).get();
    if (!snap.exists || !snap.data()) return undefined;
    return mapTemplateDoc(snap.data()!);
  }

  async listTemplates(): Promise<PdfTemplateRecord[]> {
    const snap = await this.firestore.collection('pdf_templates').get();
    return snap.docs.map((d) => mapTemplateDoc(d.data())).sort((a, b) => b.version - a.version);
  }

  async readTemplateBytes(template: PdfTemplateRecord): Promise<Buffer> {
    if (!template || !template.file_path) {
      throw new TemplateConfigError('Official PDF template is not configured.');
    }
    const key = this.privateObjectKey('templates', template.file_path);
    const file = this.bucket.file(key);
    const [exists] = await file.exists();

    let bytes: Buffer;
    if (exists) {
      const [downloaded] = await file.download();
      bytes = downloaded;
    } else if (template.template_id === 'tpl_janashakthi_v1') {
      // Self-heal bundled initial template into Cloud Storage if bucket object is absent and checksum matches
      const sourcePath = resolveBundledTemplatePath();
      if (!sourcePath) {
        throw new TemplateConfigError(
          `Official PDF template file missing (${template.template_id} v${template.version}). Never substituting generated layout.`
        );
      }
      const bundled = fs.readFileSync(sourcePath);
      if (sha256Buffer(bundled) !== template.checksum_sha256) {
        throw new TemplateConfigError(
          `Template checksum verification failed for ${template.template_id} v${template.version}.`
        );
      }
      await file.save(bundled, {
        contentType: 'application/pdf',
        resumable: false,
        metadata: { cacheControl: 'private, no-store' },
      });
      bytes = bundled;
    } else {
      throw new TemplateConfigError(
        `Official PDF template file missing (${template.template_id} v${template.version}). Never substituting generated layout.`
      );
    }

    const actualChecksum = sha256Buffer(bytes);
    if (actualChecksum !== template.checksum_sha256) {
      throw new TemplateConfigError(
        `Template checksum verification failed for ${template.template_id} v${template.version}.`
      );
    }
    return bytes;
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
    const existing = await this.listTemplates();
    const maxVer = existing.reduce((acc, t) => Math.max(acc, t.version), 0);
    const nextVer = maxVer + 1;
    const templateId = `tpl_janashakthi_v${nextVer}`;
    const storagePath = `private/templates/${templateId}.pdf`;

    await this.bucket.file(storagePath).save(params.pdfBytes, {
      contentType: 'application/pdf',
      resumable: false,
      metadata: {
        cacheControl: 'private, no-store',
        metadata: { checksumSha256: params.checksumSha256, templateId },
      },
    });

    await this.firestore.runTransaction(async (tx) => {
      const snap = await tx.get(this.firestore.collection('pdf_templates'));
      for (const docSnap of snap.docs) {
        if (docSnap.data().isActive) {
          tx.update(docSnap.ref, { isActive: false });
        }
      }
      tx.set(this.firestore.collection('pdf_templates').doc(templateId), {
        templateId,
        name: params.name,
        version: nextVer,
        storagePath,
        checksumSha256: params.checksumSha256,
        pageWidth: params.pageWidth,
        pageHeight: params.pageHeight,
        rotation: params.rotation,
        principalBox: params.principalBox,
        spouseBox: params.spouseBox,
        isActive: true,
        updatedBy: params.actorUid,
        createdAt: FieldValue.serverTimestamp(),
      });
    });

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
    const bytes = await this.readTemplateBytes(params.sourceTemplate);
    const existing = await this.listTemplates();
    const maxVer = existing.reduce((acc, t) => Math.max(acc, t.version), 0);
    const nextVer = maxVer + 1;
    const newTemplateId = `tpl_janashakthi_v${nextVer}`;
    const storagePath = `private/templates/${newTemplateId}.pdf`;

    await this.bucket.file(storagePath).save(bytes, {
      contentType: 'application/pdf',
      resumable: false,
      metadata: { cacheControl: 'private, no-store' },
    });

    await this.firestore.runTransaction(async (tx) => {
      const snap = await tx.get(this.firestore.collection('pdf_templates'));
      if (params.activate) {
        for (const docSnap of snap.docs) {
          if (docSnap.data().isActive) {
            tx.update(docSnap.ref, { isActive: false });
          }
        }
      }
      tx.set(this.firestore.collection('pdf_templates').doc(newTemplateId), {
        templateId: newTemplateId,
        name: params.name || params.sourceTemplate.name,
        version: nextVer,
        storagePath,
        checksumSha256: params.sourceTemplate.checksum_sha256,
        pageWidth: params.sourceTemplate.page_width,
        pageHeight: params.sourceTemplate.page_height,
        rotation: params.sourceTemplate.rotation,
        principalBox: params.principalBox,
        spouseBox: params.spouseBox,
        isActive: params.activate,
        updatedBy: params.actorUid,
        createdAt: FieldValue.serverTimestamp(),
      });
    });

    return { templateId: newTemplateId, version: nextVer };
  }

  async activateTemplate(templateId: string, actorUid: string): Promise<{ version: number } | null> {
    const targetRef = this.firestore.collection('pdf_templates').doc(templateId);
    const targetSnap = await targetRef.get();
    if (!targetSnap.exists || !targetSnap.data()) return null;

    const version = Number(targetSnap.data()!.version);
    await this.firestore.runTransaction(async (tx) => {
      const snap = await tx.get(this.firestore.collection('pdf_templates'));
      for (const docSnap of snap.docs) {
        if (docSnap.id !== templateId && docSnap.data().isActive) {
          tx.update(docSnap.ref, { isActive: false });
        }
      }
      tx.update(targetRef, { isActive: true, updatedBy: actorUid });
    });

    return { version };
  }

  async registerAgent(params: {
    uid: string;
    email: string;
    emailVerified: boolean;
    fullName: string;
    normalizedCode: string;
    mobile: string;
  }): Promise<{ alreadyRegistered: boolean; status: string }> {
    const db = this.firestore;
    const codeLockRef = db.collection('agent_code_locks').doc(encodeLockId(params.normalizedCode));
    const emailLockRef = db.collection('agent_email_locks').doc(encodeLockId(params.email.toLowerCase()));
    const agentRef = db.collection('agents').doc(params.uid);
    const userRef = db.collection('users').doc(params.uid);

    return db.runTransaction(async (tx) => {
      const [existingAgentSnap, codeLockSnap, emailLockSnap, dupCodeQuery, dupEmailQuery] = await Promise.all([
        tx.get(agentRef),
        tx.get(codeLockRef),
        tx.get(emailLockRef),
        tx.get(db.collection('agents').where('agentCodeNormalized', '==', params.normalizedCode).limit(2)),
        tx.get(db.collection('agents').where('email', '==', params.email).limit(2)),
      ]);

      if (codeLockSnap.exists && codeLockSnap.data()?.uid !== params.uid) {
        throw new Error('DUPLICATE_AGENT_CODE');
      }
      if (dupCodeQuery.docs.some((d) => d.id !== params.uid)) {
        throw new Error('DUPLICATE_AGENT_CODE');
      }
      if (emailLockSnap.exists && emailLockSnap.data()?.uid !== params.uid) {
        throw new Error('DUPLICATE_EMAIL');
      }
      if (dupEmailQuery.docs.some((d) => d.id !== params.uid)) {
        throw new Error('DUPLICATE_EMAIL');
      }

      if (existingAgentSnap.exists) {
        return {
          alreadyRegistered: true,
          status: String(existingAgentSnap.data()?.status || 'pending_approval'),
        };
      }

      tx.set(codeLockRef, { uid: params.uid, agentCode: params.normalizedCode, createdAt: FieldValue.serverTimestamp() });
      tx.set(emailLockRef, { uid: params.uid, email: params.email, createdAt: FieldValue.serverTimestamp() });

      tx.set(userRef, {
        uid: params.uid,
        email: params.email,
        fullName: params.fullName,
        role: 'agent',
        status: 'pending_approval',
        createdAt: FieldValue.serverTimestamp(),
        updatedAt: FieldValue.serverTimestamp(),
      });

      tx.set(agentRef, {
        uid: params.uid,
        fullName: params.fullName,
        agentCode: params.normalizedCode,
        agentCodeNormalized: params.normalizedCode,
        email: params.email,
        mobile: params.mobile,
        status: 'pending_approval',
        createdAt: FieldValue.serverTimestamp(),
        updatedAt: FieldValue.serverTimestamp(),
      });

      return { alreadyRegistered: false, status: 'pending_approval' };
    });
  }

  async expireStaleRequests(): Promise<void> {
    const db = this.firestore;
    const nowMs = Date.now();

    const activeReqSnap = await db
      .collection('signature_requests')
      .where('status', 'in', ['pending', 'partially_signed'])
      .get();

    const staleRequestIds: string[] = [];
    const batch = db.batch();
    let ops = 0;

    for (const docSnap of activeReqSnap.docs) {
      const expiresAtIso = toIso(docSnap.data().expiresAt);
      if (new Date(expiresAtIso).getTime() < nowMs) {
        staleRequestIds.push(docSnap.id);
        batch.update(docSnap.ref, {
          status: 'expired',
          updatedAt: FieldValue.serverTimestamp(),
        });
        ops++;
      }
    }

    if (staleRequestIds.length > 0) {
      const activeTokensSnap = await db.collection('signing_tokens').where('status', '==', 'active').get();
      for (const tokSnap of activeTokensSnap.docs) {
        const expIso = toIso(tokSnap.data().expiresAt);
        if (new Date(expIso).getTime() < nowMs || staleRequestIds.includes(String(tokSnap.data().requestId))) {
          batch.update(tokSnap.ref, { status: 'expired' });
          ops++;
        }
      }

      const pendingAsgSnap = await db.collection('signer_assignments').where('status', '==', 'pending').get();
      for (const asgSnap of pendingAsgSnap.docs) {
        if (staleRequestIds.includes(String(asgSnap.data().requestId))) {
          batch.update(asgSnap.ref, { status: 'expired' });
          ops++;
        }
      }
    }

    if (ops > 0) {
      await batch.commit();
    }
  }

  async getAgentDashboard(uid: string) {
    const db = this.firestore;
    const reqSnap = await db.collection('signature_requests').where('agentUid', '==', uid).get();
    const requests = reqSnap.docs.map((d) => mapRequestDoc(d.data()));
    requests.sort((a, b) => b.created_at.localeCompare(a.created_at));

    const metrics = {
      total: requests.length,
      pending: requests.filter((r) => r.status === 'pending').length,
      partiallySigned: requests.filter((r) => r.status === 'partially_signed').length,
      collected: requests.filter((r) => r.status === 'signatures_collected' || r.status === 'ready_for_review').length,
      completed: requests.filter((r) => r.status === 'completed').length,
      expired: requests.filter((r) => r.status === 'expired').length,
    };

    const reqIdSet = new Set(requests.map((r) => r.request_id));
    const auditSnap = await db.collection('audit_events').orderBy('createdAt', 'desc').limit(150).get();
    const recentActivity = auditSnap.docs
      .map((d) => d.data())
      .filter((d) => d.actorUid === uid || reqIdSet.has(String(d.targetId)))
      .slice(0, 8)
      .map((d) => ({
        event_id: String(d.eventId),
        action: String(d.action),
        target_type: String(d.targetType),
        target_id: String(d.targetId),
        created_at: toIso(d.createdAt),
      }));

    return {
      metrics,
      recentRequests: requests.slice(0, 6),
      recentActivity,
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
    const db = this.firestore;
    const [reqSnap, asgSnap, docSnap] = await Promise.all([
      db.collection('signature_requests').where('agentUid', '==', params.uid).get(),
      db.collection('signer_assignments').where('agentUid', '==', params.uid).get(),
      db.collection('generated_documents').where('agentUid', '==', params.uid).get(),
    ]);

    const assignmentsByReq = new Map<string, Array<{ status: string }>>();
    for (const d of asgSnap.docs) {
      const data = d.data();
      const rid = String(data.requestId);
      const list = assignmentsByReq.get(rid) || [];
      list.push({ status: String(data.status) });
      assignmentsByReq.set(rid, list);
    }

    const latestDocByReq = new Map<string, { documentId: string; generatedAt: string }>();
    for (const d of docSnap.docs) {
      const data = d.data();
      const rid = String(data.requestId);
      const genAt = toIso(data.generatedAt);
      const prev = latestDocByReq.get(rid);
      if (!prev || genAt > prev.generatedAt) {
        latestDocByReq.set(rid, { documentId: String(data.documentId), generatedAt: genAt });
      }
    }

    const searchLower = params.search.toLowerCase();
    const filtered = reqSnap.docs
      .map((d) => mapRequestDoc(d.data()))
      .filter((r) => {
        if (searchLower && !r.customer_name.toLowerCase().includes(searchLower) && !r.request_id.toLowerCase().includes(searchLower)) {
          return false;
        }
        if (params.status && params.status !== 'all' && r.status !== params.status) {
          return false;
        }
        if (params.dateFrom && r.created_at < params.dateFrom) return false;
        if (params.dateTo && r.created_at > `${params.dateTo}T23:59:59.999Z`) return false;
        return true;
      })
      .sort((a, b) => b.created_at.localeCompare(a.created_at));

    const total = filtered.length;
    const offset = (params.page - 1) * params.pageSize;
    const items = filtered.slice(offset, offset + params.pageSize).map((r) => {
      const asgs = assignmentsByReq.get(r.request_id) || [];
      return {
        ...r,
        signed_count: asgs.filter((a) => a.status === 'signed').length,
        required_count: asgs.length,
        document_id: latestDocByReq.get(r.request_id)?.documentId ?? null,
      };
    });

    return { items, total, page: params.page, pageSize: params.pageSize };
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
    const db = this.firestore;
    const expiresTs = Timestamp.fromDate(new Date(params.expiresAt));

    await db.runTransaction(async (tx) => {
      let oldReqSnap: FirebaseFirestore.DocumentSnapshot | null = null;
      let oldAssignmentsSnap: FirebaseFirestore.QuerySnapshot | null = null;
      let oldTokensSnap: FirebaseFirestore.QuerySnapshot | null = null;

      if (params.replacesRequestId) {
        const oldRef = db.collection('signature_requests').doc(params.replacesRequestId);
        oldReqSnap = await tx.get(oldRef);
        if (!oldReqSnap.exists || oldReqSnap.data()?.agentUid !== params.agentUid) {
          throw new Error('REPLACE_TARGET_NOT_FOUND');
        }
        if (oldReqSnap.data()?.status !== 'completed') {
          oldAssignmentsSnap = await tx.get(
            db.collection('signer_assignments').where('requestId', '==', params.replacesRequestId)
          );
          oldTokensSnap = await tx.get(
            db.collection('signing_tokens').where('requestId', '==', params.replacesRequestId)
          );
        }
      }

      if (oldReqSnap && oldReqSnap.exists && oldReqSnap.data()?.status !== 'completed') {
        tx.update(oldReqSnap.ref, {
          status: 'revoked',
          replacedByRequestId: params.requestId,
          updatedAt: FieldValue.serverTimestamp(),
        });
        for (const asg of oldAssignmentsSnap?.docs || []) {
          if (asg.data().status === 'pending') {
            tx.update(asg.ref, { status: 'revoked' });
          }
        }
        for (const tok of oldTokensSnap?.docs || []) {
          if (tok.data().status === 'active') {
            tx.update(tok.ref, { status: 'revoked', revokedAt: FieldValue.serverTimestamp() });
          }
        }
      }

      tx.set(db.collection('signature_requests').doc(params.requestId), {
        requestId: params.requestId,
        agentUid: params.agentUid,
        agentCode: params.agentCode,
        customerName: params.customerName,
        signatureMode: params.signatureMode,
        status: 'pending',
        isTestRequest: params.isTestRequest,
        templateId: params.templateId,
        templateVersion: params.templateVersion,
        replacesRequestId: params.replacesRequestId ?? null,
        replacedByRequestId: null,
        expiresAt: expiresTs,
        createdAt: FieldValue.serverTimestamp(),
        updatedAt: FieldValue.serverTimestamp(),
      });

      for (const item of params.assignments) {
        tx.set(db.collection('signer_assignments').doc(item.assignmentId), {
          assignmentId: item.assignmentId,
          requestId: params.requestId,
          agentUid: params.agentUid,
          role: item.role,
          status: 'pending',
          createdAt: FieldValue.serverTimestamp(),
        });

        tx.set(db.collection('signing_tokens').doc(item.tokenId), {
          tokenId: item.tokenId,
          tokenHash: item.tokenHash,
          requestId: params.requestId,
          assignmentId: item.assignmentId,
          role: item.role,
          status: 'active',
          expiresAt: expiresTs,
          createdAt: FieldValue.serverTimestamp(),
        });
      }
    });

    const createdSnap = await db.collection('signature_requests').doc(params.requestId).get();
    return mapRequestDoc(createdSnap.data()!);
  }

  async getRequestDetail(requestId: string): Promise<RequestDetailPayload | null> {
    const db = this.firestore;
    const reqSnap = await db.collection('signature_requests').doc(requestId).get();
    if (!reqSnap.exists || !reqSnap.data()) return null;

    const [asgSnap, docSnap, auditSnap] = await Promise.all([
      db.collection('signer_assignments').where('requestId', '==', requestId).get(),
      db.collection('generated_documents').where('requestId', '==', requestId).get(),
      db.collection('audit_events').where('targetId', '==', requestId).get(),
    ]);

    const assignments = asgSnap.docs
      .map((d) => {
        const data = d.data();
        return {
          assignment_id: String(data.assignmentId),
          request_id: String(data.requestId),
          role: String(data.role),
          status: String(data.status),
          signed_at: data.signedAt ? toIso(data.signedAt) : null,
          created_at: toIso(data.createdAt),
        };
      })
      .sort((a, b) => a.role.localeCompare(b.role));

    const docs = docSnap.docs
      .map((d) => {
        const data = d.data();
        return {
          document_id: String(data.documentId),
          request_id: String(data.requestId),
          template_id: String(data.templateId),
          template_version: Number(data.templateVersion),
          checksum_sha256: String(data.checksumSha256),
          filename: String(data.filename),
          generated_at: toIso(data.generatedAt),
        };
      })
      .sort((a, b) => b.generated_at.localeCompare(a.generated_at));

    const history = auditSnap.docs
      .map((d) => {
        const data = d.data();
        return {
          event_id: String(data.eventId),
          actor_role: String(data.actorRole),
          action: String(data.action),
          target_type: String(data.targetType),
          target_id: String(data.targetId),
          created_at: toIso(data.createdAt),
        };
      })
      .sort((a, b) => b.created_at.localeCompare(a.created_at))
      .slice(0, 30);

    return {
      request: mapRequestDoc(reqSnap.data()!),
      assignments,
      document: docs[0] ?? null,
      history,
    };
  }

  async revokeRequest(params: {
    requestId: string;
    actorUid: string;
    actorRole: 'admin' | 'agent';
  }): Promise<{ ok: true } | { error: 'NOT_FOUND' | 'FORBIDDEN' | 'INVALID_STATE'; currentStatus?: string }> {
    const db = this.firestore;
    const reqRef = db.collection('signature_requests').doc(params.requestId);
    const reqSnap = await reqRef.get();
    if (!reqSnap.exists || !reqSnap.data()) return { error: 'NOT_FOUND' };

    const reqData = reqSnap.data()!;
    if (reqData.agentUid !== params.actorUid && params.actorRole !== 'admin') {
      return { error: 'FORBIDDEN' };
    }
    const status = String(reqData.status);
    if (status === 'completed' || status === 'revoked') {
      return { error: 'INVALID_STATE', currentStatus: status };
    }

    await db.runTransaction(async (tx) => {
      const [asgSnap, tokSnap] = await Promise.all([
        tx.get(db.collection('signer_assignments').where('requestId', '==', params.requestId)),
        tx.get(db.collection('signing_tokens').where('requestId', '==', params.requestId)),
      ]);
      tx.update(reqRef, { status: 'revoked', updatedAt: FieldValue.serverTimestamp() });
      for (const d of asgSnap.docs) {
        if (d.data().status === 'pending') {
          tx.update(d.ref, { status: 'revoked' });
        }
      }
      for (const d of tokSnap.docs) {
        if (d.data().status === 'active') {
          tx.update(d.ref, { status: 'revoked', revokedAt: FieldValue.serverTimestamp() });
        }
      }
    });

    return { ok: true };
  }

  async getSigningLinkMetadata(tokenHash: string) {
    const db = this.firestore;
    const tokSnap = await db.collection('signing_tokens').where('tokenHash', '==', tokenHash).limit(1).get();
    if (tokSnap.empty) return null;

    const t = tokSnap.docs[0].data();
    const reqSnap = await db.collection('signature_requests').doc(String(t.requestId)).get();
    if (!reqSnap.exists || !reqSnap.data()) return null;
    const r = reqSnap.data()!;

    return {
      tokenId: String(t.tokenId),
      requestId: String(t.requestId),
      assignmentId: String(t.assignmentId),
      role: String(t.role) as 'principal' | 'spouse',
      tokenStatus: String(t.status),
      expiresAt: toIso(t.expiresAt),
      requestStatus: String(r.status),
      isTestRequest: r.isTestRequest ? 1 : 0,
      templateId: String(r.templateId),
      templateVersion: Number(r.templateVersion),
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
    const db = this.firestore;
    const storagePath = `private/signatures/${params.pngFilename}`;
    const fileRef = this.bucket.file(storagePath);

    // Upload PNG to private Cloud Storage before committing atomic Firestore transaction
    await fileRef.save(params.pngBuffer, {
      contentType: 'image/png',
      resumable: false,
      metadata: {
        cacheControl: 'private, no-store',
        metadata: { checksumSha256: params.pngChecksum, submissionId: params.submissionId },
      },
    });

    try {
      return await db.runTransaction(async (tx) => {
        const tokSnap = await tx.get(
          db.collection('signing_tokens').where('tokenHash', '==', params.tokenHash).limit(1)
        );
        if (tokSnap.empty) throw new Error('TOKEN_NOT_FOUND');

        const tokDoc = tokSnap.docs[0];
        const t = tokDoc.data();
        const requestId = String(t.requestId);
        const assignmentId = String(t.assignmentId);

        const reqRef = db.collection('signature_requests').doc(requestId);
        const asgRef = db.collection('signer_assignments').doc(assignmentId);
        const [reqSnap, asgSnap, allAsgSnap] = await Promise.all([
          tx.get(reqRef),
          tx.get(asgRef),
          tx.get(db.collection('signer_assignments').where('requestId', '==', requestId)),
        ]);

        if (!reqSnap.exists || !asgSnap.exists) throw new Error('TOKEN_NOT_FOUND');
        const r = reqSnap.data()!;
        const a = asgSnap.data()!;

        if (t.status === 'used' || a.status === 'signed') throw new Error('ALREADY_SIGNED');
        if (t.status === 'revoked' || r.status === 'revoked') throw new Error('REVOKED');
        const expMs = new Date(toIso(t.expiresAt)).getTime();
        if (t.status === 'expired' || r.status === 'expired' || expMs < Date.now()) {
          throw new Error('EXPIRED');
        }
        if (!params.productionSigningEnabled && !r.isTestRequest) {
          throw new Error('PRODUCTION_SIGNING_DISABLED');
        }

        tx.update(tokDoc.ref, { status: 'used', usedAt: FieldValue.serverTimestamp() });
        tx.update(asgRef, { status: 'signed', signedAt: FieldValue.serverTimestamp() });

        tx.set(db.collection('signature_submissions').doc(params.submissionId), {
          submissionId: params.submissionId,
          requestId,
          assignmentId,
          agentUid: String(r.agentUid),
          role: String(t.role),
          storagePath,
          checksumSha256: params.pngChecksum,
          consentAccepted: true,
          identityMethod: 'single_use_link_unverified',
          language: params.language,
          templateVersion: Number(r.templateVersion),
          signerIpHash: params.ipHash,
          userAgent: params.userAgent,
          submittedAt: FieldValue.serverTimestamp(),
        });

        const remaining = allAsgSnap.docs.filter(
          (d) => d.id !== assignmentId && d.data().status !== 'signed'
        ).length;
        const allSigned = remaining === 0;
        const nextStatus = allSigned ? 'signatures_collected' : 'partially_signed';

        tx.update(reqRef, {
          status: nextStatus,
          updatedAt: FieldValue.serverTimestamp(),
        });

        return {
          requestId,
          agentUid: String(r.agentUid),
          templateId: String(r.templateId),
          role: String(t.role) as 'principal' | 'spouse',
          allSigned,
          signatureMode: String(r.signatureMode) as 'principal_only' | 'principal_and_spouse',
        };
      });
    } catch (err) {
      await fileRef.delete({ ignoreNotFound: true }).catch(() => {});
      throw err;
    }
  }

  async getSubmissionsForRequest(requestId: string) {
    const snap = await this.firestore
      .collection('signature_submissions')
      .where('requestId', '==', requestId)
      .get();
    return snap.docs.map((d) => {
      const data = d.data();
      return {
        role: String(data.role) as 'principal' | 'spouse',
        filePath: String(data.storagePath || data.filePath),
      };
    });
  }

  async readPrivateFile(subDir: 'templates' | 'signatures' | 'generated', filePath: string): Promise<Buffer> {
    const key = this.privateObjectKey(subDir, filePath);
    const [bytes] = await this.bucket.file(key).download();
    return bytes;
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
    const storagePath = `private/generated/${params.storedName}`;
    await this.bucket.file(storagePath).save(params.pdfBuffer, {
      contentType: 'application/pdf',
      resumable: false,
      metadata: {
        cacheControl: 'private, no-store',
        metadata: { checksumSha256: params.checksumSha256, documentId: params.documentId },
      },
    });

    await this.firestore.collection('generated_documents').doc(params.documentId).set({
      documentId: params.documentId,
      requestId: params.requestId,
      agentUid: params.agentUid,
      templateId: params.templateId,
      templateVersion: params.templateVersion,
      storagePath,
      checksumSha256: params.checksumSha256,
      filename: params.filename,
      generatedAt: FieldValue.serverTimestamp(),
    });
  }

  async getDocumentMetaForDownload(documentId: string) {
    const snap = await this.firestore.collection('generated_documents').doc(documentId).get();
    if (!snap.exists || !snap.data()) return null;
    const d = snap.data()!;
    return {
      documentId: String(d.documentId),
      requestId: String(d.requestId),
      agentUid: String(d.agentUid),
      filename: String(d.filename),
    };
  }

  async getDocumentForStream(documentId: string) {
    const snap = await this.firestore.collection('generated_documents').doc(documentId).get();
    if (!snap.exists || !snap.data()) return null;
    const d = snap.data()!;
    return {
      documentId: String(d.documentId),
      filePath: String(d.storagePath || d.filePath),
      filename: String(d.filename),
      checksumSha256: String(d.checksumSha256),
    };
  }

  async getAdminOverview() {
    const db = this.firestore;
    const [agentSnap, reqSnap] = await Promise.all([
      db.collection('agents').get(),
      db.collection('signature_requests').get(),
    ]);

    const agents = agentSnap.docs.map((d) => d.data());
    const requests = reqSnap.docs.map((d) => mapRequestDoc(d.data()));

    const dayMap = new Map<string, number>();
    const monthMap = new Map<string, number>();
    for (const r of requests) {
      const day = r.created_at.slice(0, 10);
      const month = r.created_at.slice(0, 7);
      dayMap.set(day, (dayMap.get(day) || 0) + 1);
      monthMap.set(month, (monthMap.get(month) || 0) + 1);
    }

    const dailyActivity = Array.from(dayMap.entries())
      .map(([day, count]) => ({ day, count }))
      .sort((a, b) => b.day.localeCompare(a.day))
      .slice(0, 14);

    const monthlyActivity = Array.from(monthMap.entries())
      .map(([month, count]) => ({ month, count }))
      .sort((a, b) => b.month.localeCompare(a.month))
      .slice(0, 6);

    return {
      metrics: {
        totalAgents: agents.length,
        activeAgents: agents.filter((a) => a.status === 'active').length,
        pendingApprovals: agents.filter((a) => a.status === 'pending_approval').length,
        totalRequests: requests.length,
        pendingSignatures: requests.filter((r) => r.status === 'pending' || r.status === 'partially_signed').length,
        signaturesCollected: requests.filter(
          (r) => r.status === 'signatures_collected' || r.status === 'ready_for_review'
        ).length,
        completedRequests: requests.filter((r) => r.status === 'completed').length,
        expiredRequests: requests.filter((r) => r.status === 'expired').length,
      },
      dailyActivity,
      monthlyActivity,
    };
  }

  async listAdminAgents(params: { search: string; status: string }) {
    const db = this.firestore;
    const [agentSnap, reqSnap] = await Promise.all([
      db.collection('agents').orderBy('createdAt', 'desc').get(),
      db.collection('signature_requests').get(),
    ]);

    const reqCountByAgent = new Map<string, number>();
    for (const r of reqSnap.docs) {
      const uid = String(r.data().agentUid);
      reqCountByAgent.set(uid, (reqCountByAgent.get(uid) || 0) + 1);
    }

    const searchLower = params.search.toLowerCase();
    return agentSnap.docs
      .map((d) => {
        const a = d.data();
        return {
          uid: String(a.uid),
          full_name: String(a.fullName),
          agent_code: String(a.agentCode),
          email: String(a.email),
          mobile: String(a.mobile),
          status: String(a.status),
          rejection_reason: a.rejectionReason ? String(a.rejectionReason) : null,
          request_count: reqCountByAgent.get(String(a.uid)) || 0,
          created_at: toIso(a.createdAt),
        };
      })
      .filter((a) => {
        if (params.status && params.status !== 'all' && a.status !== params.status) return false;
        if (
          searchLower &&
          !a.agent_code.toLowerCase().includes(searchLower) &&
          !a.full_name.toLowerCase().includes(searchLower) &&
          !a.email.toLowerCase().includes(searchLower)
        ) {
          return false;
        }
        return true;
      });
  }

  async updateAgentStatus(params: {
    uid: string;
    status: 'active' | 'rejected' | 'suspended';
    rejectionReason?: string;
    actorUid: string;
  }): Promise<boolean> {
    const db = this.firestore;
    const agentRef = db.collection('agents').doc(params.uid);
    const agentSnap = await agentRef.get();
    if (!agentSnap.exists || !agentSnap.data()) return false;

    const prev = agentSnap.data()!;
    await db.runTransaction(async (tx) => {
      const userRef = db.collection('users').doc(params.uid);
      const userSnap = await tx.get(userRef);

      tx.update(agentRef, {
        status: params.status,
        reviewedBy: params.actorUid,
        reviewedAt: FieldValue.serverTimestamp(),
        rejectionReason: params.status === 'rejected' ? params.rejectionReason || null : null,
        updatedAt: FieldValue.serverTimestamp(),
      });

      if (userSnap.exists) {
        tx.update(userRef, {
          status: params.status,
          updatedAt: FieldValue.serverTimestamp(),
        });
      }
    });

    await this.recordAuditEvent({
      actorUid: params.actorUid,
      actorRole: 'admin',
      action: `AGENT_${params.status.toUpperCase()}`,
      targetType: 'agent',
      targetId: params.uid,
      details: {
        agentCode: prev.agentCode,
        previousStatus: prev.status,
        newStatus: params.status,
      },
    });

    return true;
  }

  async listAgentRequestsAdmin(uid: string) {
    const snap = await this.firestore.collection('signature_requests').where('agentUid', '==', uid).get();
    return snap.docs
      .map((d) => mapRequestDoc(d.data()))
      .sort((a, b) => b.created_at.localeCompare(a.created_at));
  }

  async listAdminRequests(params: { search: string; agentCode: string; status: string }) {
    const db = this.firestore;
    const [reqSnap, docSnap] = await Promise.all([
      db.collection('signature_requests').orderBy('createdAt', 'desc').limit(300).get(),
      db.collection('generated_documents').get(),
    ]);

    const latestDocByReq = new Map<string, { documentId: string; generatedAt: string }>();
    for (const d of docSnap.docs) {
      const data = d.data();
      const rid = String(data.requestId);
      const genAt = toIso(data.generatedAt);
      const prev = latestDocByReq.get(rid);
      if (!prev || genAt > prev.generatedAt) {
        latestDocByReq.set(rid, { documentId: String(data.documentId), generatedAt: genAt });
      }
    }

    const searchLower = params.search.toLowerCase();
    const agentLower = params.agentCode.toLowerCase();

    return reqSnap.docs
      .map((d) => mapRequestDoc(d.data()))
      .filter((r) => {
        if (searchLower && !r.customer_name.toLowerCase().includes(searchLower) && !r.request_id.toLowerCase().includes(searchLower)) {
          return false;
        }
        if (agentLower && !r.agent_code.toLowerCase().includes(agentLower)) return false;
        if (params.status && params.status !== 'all' && r.status !== params.status) return false;
        return true;
      })
      .slice(0, 200)
      .map((r) => ({
        ...r,
        document_id: latestDocByReq.get(r.request_id)?.documentId ?? null,
      }));
  }

  async updateAdminRequestStatus(params: {
    requestId: string;
    status: 'ready_for_review' | 'completed' | 'revoked';
    actorUid: string;
  }): Promise<{ ok: true } | { error: 'NOT_FOUND' | 'SIGNATURES_INCOMPLETE' }> {
    const db = this.firestore;
    const reqRef = db.collection('signature_requests').doc(params.requestId);
    const reqSnap = await reqRef.get();
    if (!reqSnap.exists || !reqSnap.data()) return { error: 'NOT_FOUND' };

    const prevStatus = String(reqSnap.data()!.status);
    if (
      (params.status === 'ready_for_review' || params.status === 'completed') &&
      !['signatures_collected', 'ready_for_review'].includes(prevStatus)
    ) {
      return { error: 'SIGNATURES_INCOMPLETE' };
    }

    await db.runTransaction(async (tx) => {
      const [asgSnap, tokSnap] =
        params.status === 'revoked'
          ? await Promise.all([
              tx.get(db.collection('signer_assignments').where('requestId', '==', params.requestId)),
              tx.get(db.collection('signing_tokens').where('requestId', '==', params.requestId)),
            ])
          : [null, null];

      tx.update(reqRef, { status: params.status, updatedAt: FieldValue.serverTimestamp() });
      if (params.status === 'revoked') {
        for (const d of asgSnap?.docs || []) {
          if (d.data().status === 'pending') {
            tx.update(d.ref, { status: 'revoked' });
          }
        }
        for (const d of tokSnap?.docs || []) {
          if (d.data().status === 'active') {
            tx.update(d.ref, { status: 'revoked', revokedAt: FieldValue.serverTimestamp() });
          }
        }
      }
    });

    await this.recordAuditEvent({
      actorUid: params.actorUid,
      actorRole: 'admin',
      action: `REQUEST_${params.status.toUpperCase()}`,
      targetType: 'signature_request',
      targetId: params.requestId,
      details: { previousStatus: prevStatus, newStatus: params.status },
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
    const db = this.firestore;
    const [docSnap, reqSnap] = await Promise.all([
      db.collection('generated_documents').orderBy('generatedAt', 'desc').limit(300).get(),
      db.collection('signature_requests').get(),
    ]);

    const reqById = new Map<string, ReturnType<typeof mapRequestDoc>>();
    for (const r of reqSnap.docs) {
      const mapped = mapRequestDoc(r.data());
      reqById.set(mapped.request_id, mapped);
    }

    const searchLower = params.search.toLowerCase();
    const agentLower = params.agentCode.toLowerCase();

    return docSnap.docs
      .map((d) => {
        const data = d.data();
        const req = reqById.get(String(data.requestId));
        if (!req) return null;
        return {
          document_id: String(data.documentId),
          request_id: String(data.requestId),
          agent_uid: String(data.agentUid),
          template_id: String(data.templateId),
          template_version: Number(data.templateVersion),
          checksum_sha256: String(data.checksumSha256),
          filename: String(data.filename),
          generated_at: toIso(data.generatedAt),
          customer_name: req.customer_name,
          agent_code: req.agent_code,
          signature_mode: req.signature_mode,
          request_status: req.status,
          is_test_request: req.is_test_request,
        };
      })
      .filter((row): row is NonNullable<typeof row> => Boolean(row))
      .filter((row) => {
        if (
          searchLower &&
          !row.customer_name.toLowerCase().includes(searchLower) &&
          !row.request_id.toLowerCase().includes(searchLower) &&
          !row.filename.toLowerCase().includes(searchLower)
        ) {
          return false;
        }
        if (agentLower && !row.agent_code.toLowerCase().includes(agentLower)) return false;
        if (params.status && params.status !== 'all' && row.request_status !== params.status) return false;
        if (params.dateFrom && row.generated_at < params.dateFrom) return false;
        if (params.dateTo && row.generated_at > `${params.dateTo}T23:59:59.999Z`) return false;
        return true;
      })
      .slice(0, 200);
  }

  async listAuditLogs(params: { action: string; role: string }) {
    const snap = await this.firestore.collection('audit_events').orderBy('createdAt', 'desc').limit(300).get();
    const actionLower = params.action.toLowerCase();

    return snap.docs
      .map((d) => {
        const data = d.data();
        return {
          event_id: String(data.eventId),
          actor_uid: data.actorUid ? String(data.actorUid) : null,
          actor_role: String(data.actorRole),
          action: String(data.action),
          target_type: String(data.targetType),
          target_id: String(data.targetId),
          details_json: data.details ? JSON.stringify(data.details) : null,
          created_at: toIso(data.createdAt),
        };
      })
      .filter((e) => {
        if (actionLower && !e.action.toLowerCase().includes(actionLower)) return false;
        if (params.role && params.role !== 'all' && e.actor_role !== params.role) return false;
        return true;
      })
      .slice(0, 200);
  }

  async recordAuditEvent(params: {
    actorUid?: string | null;
    actorRole: 'admin' | 'agent' | 'signer' | 'system';
    action: string;
    targetType: string;
    targetId: string;
    details?: Record<string, unknown>;
  }): Promise<void> {
    const eventId = `evt_${crypto.randomUUID().replace(/-/g, '')}`;
    await this.firestore.collection('audit_events').doc(eventId).set({
      eventId,
      ...(params.actorUid ? { actorUid: params.actorUid } : {}),
      actorRole: params.actorRole,
      action: params.action,
      targetType: params.targetType,
      targetId: params.targetId,
      ...(params.details ? { details: params.details } : {}),
      createdAt: FieldValue.serverTimestamp(),
    });
  }
}
