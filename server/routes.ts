import crypto from 'node:crypto';
import express, { type Express, type NextFunction, type Request, type Response } from 'express';
import { PDFDocument } from 'pdf-lib';
import { z } from 'zod';
import {
  createRateLimiter,
  createShortLivedDownloadToken,
  getBootstrapAdminEmail,
  getServerPepper,
  isTokenPepperConfigured,
  requireActiveAgent,
  requireAdmin,
  requireAuth,
  verifyShortLivedDownloadToken,
  type AuthenticatedRequest,
} from './auth.ts';
import {
  DEFAULT_PRINCIPAL_BOX,
  DEFAULT_SPOUSE_BOX,
  normalizeAgentCode,
  sha256Buffer,
  sha256Text,
  validateAgentCodeAgainstRules,
  type SignatureBoxConfig,
} from './shared.ts';
import {
  classifyFirebaseError,
  createFirebaseAuthUser,
  createFirebaseCustomToken,
  deleteFirebaseAuthUser,
  FirebaseAuthError,
  FirebaseConfigurationError,
  getFirebaseAdminDiagnostics,
  getFirebaseAuthUserByEmail,
  isFirebaseAdminConfigured,
  isProductionEnvironment,
  sendPasswordResetWithFirebaseAuth,
  updateFirebaseAuthUser,
  verifyPasswordWithFirebaseAuth,
} from './firebaseAdmin.ts';
import { logServerError, logServerInfo, logServerWarn } from './logger.ts';
import {
  createSyntheticSampleSignaturePng,
  generateSignatureCardPdfFromBytes,
  TemplateConfigError,
  validatePngSignatureBuffer,
} from './pdf.ts';
import { getStore } from './store.ts';

const registerAgentSchema = z.object({
  fullName: z.string().trim().min(2).max(120),
  agentCode: z.string().trim().min(3).max(40),
  mobile: z.string().trim().min(7).max(20),
});

const fullAgentRegisterSchema = z
  .object({
    fullName: z.string().trim().min(2).max(120),
    agentCode: z.string().trim().min(3).max(40),
    email: z.string().trim().email().max(254),
    mobile: z.string().trim().min(7).max(20),
    password: z.string().min(8).max(128),
    confirmPassword: z.string().min(8).max(128),
  })
  .refine((data) => data.password === data.confirmPassword, {
    message: 'Passwords do not match.',
    path: ['confirmPassword'],
  });

const agentLoginSchema = z.object({
  agentCode: z.string().trim().min(1, 'Agent Code is required.').max(40),
  password: z.string().min(1, 'Password is required.').max(256),
});

const forgotPasswordSchema = z.object({
  agentCode: z.string().trim().min(1, 'Agent Code is required.').max(40),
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

function asyncHandler(
  fn: (req: Request, res: Response, next: NextFunction) => Promise<void> | void
) {
  return (req: Request, res: Response, next: NextFunction): void => {
    Promise.resolve(fn(req, res, next)).catch(next);
  };
}

function getBaseUrl(req: Request): string {
  const configuredAppUrl = process.env.APP_URL?.trim();
  const forwardedHostRaw = req.headers['x-forwarded-host'] || req.headers.host || '';
  const requestHost = Array.isArray(forwardedHostRaw) ? forwardedHostRaw[0] : forwardedHostRaw;
  const isLocalHost = requestHost.startsWith('localhost') || requestHost.startsWith('127.0.0.1');

  if (
    configuredAppUrl &&
    configuredAppUrl !== 'MY_APP_URL' &&
    (!configuredAppUrl.includes('localhost') || isLocalHost)
  ) {
    return configuredAppUrl.replace(/\/$/, '');
  }

  if (requestHost) {
    const protoRaw = req.headers['x-forwarded-proto'] || req.protocol || (isLocalHost ? 'http' : 'https');
    const proto = Array.isArray(protoRaw) ? protoRaw[0].split(',')[0].trim() : String(protoRaw).split(',')[0].trim();
    return `${proto}://${requestHost}`;
  }

  if (process.env.VERCEL_PROJECT_PRODUCTION_URL) {
    return `https://${process.env.VERCEL_PROJECT_PRODUCTION_URL.replace(/\/$/, '')}`;
  }
  if (process.env.VERCEL_URL) {
    return `https://${process.env.VERCEL_URL.replace(/\/$/, '')}`;
  }
  return 'http://localhost:3000';
}

export function registerApiRoutes(app: Express): void {
  app.use('/api', express.json({ limit: '16mb' }));

  const publicSignReadLimiter = createRateLimiter({ windowMs: 60_000, maxRequests: 45, keyPrefix: 'sign_get' });
  const publicSignPostLimiter = createRateLimiter({ windowMs: 60_000, maxRequests: 15, keyPrefix: 'sign_post' });
  const authApiLimiter = createRateLimiter({ windowMs: 60_000, maxRequests: 120, keyPrefix: 'auth_api' });
  const agentRegisterLimiter = createRateLimiter({ windowMs: 15 * 60_000, maxRequests: 20, keyPrefix: 'agent_reg' });
  const agentLoginIpLimiter = createRateLimiter({ windowMs: 5 * 60_000, maxRequests: 25, keyPrefix: 'agent_login_ip' });
  const agentLoginCodeLimiter = createRateLimiter({
    windowMs: 5 * 60_000,
    maxRequests: 10,
    keyPrefix: 'agent_login_code',
    keySuffix: (req) =>
      typeof req.body?.agentCode === 'string' ? normalizeAgentCode(req.body.agentCode).slice(0, 40) : 'none',
  });
  const forgotPasswordIpLimiter = createRateLimiter({ windowMs: 15 * 60_000, maxRequests: 10, keyPrefix: 'forgot_ip' });
  const forgotPasswordCodeLimiter = createRateLimiter({
    windowMs: 15 * 60_000,
    maxRequests: 5,
    keyPrefix: 'forgot_code',
    keySuffix: (req) =>
      typeof req.body?.agentCode === 'string' ? normalizeAgentCode(req.body.agentCode).slice(0, 40) : 'none',
  });

  // Public Health & Compliance Status (strictly safe diagnostics; zero secrets)
  app.get(
    '/api/health',
    asyncHandler(async (_req: Request, res: Response) => {
      const pepperOk = isTokenPepperConfigured();
      const firebaseConfigured = isFirebaseAdminConfigured();
      const firebaseDiagnostics = getFirebaseAdminDiagnostics();
      const envName = isProductionEnvironment() ? 'production' : process.env.NODE_ENV || 'development';

      try {
        const store = await getStore();
        const health = await store.healthCheck();
        const overallOk = health.ok && pepperOk;

        res.status(overallOk ? 200 : 503).json({
          ok: overallOk,
          status: overallOk ? 'healthy' : 'degraded',
          backend: health.backend,
          environment: envName,
          checks: {
            database: health.database,
            storage: health.storage,
            firebaseAdminConfigured: health.firebaseAdminConfigured,
            tokenPepperConfigured: pepperOk,
            templateConfigured: health.templateConfigured,
          },
          firebase: firebaseDiagnostics,
          templateConfigured: health.templateConfigured,
          productionSigningEnabled: health.productionSigningEnabled,
          activeTemplateVersion: health.activeTemplateVersion,
          timestamp: new Date().toISOString(),
        });
      } catch (err) {
        logServerError('HEALTH_CHECK_FAILED', err, {
          backend: isProductionEnvironment() ? 'firebase' : 'unknown',
          firebaseConfigured,
        });
        const classified = classifyFirebaseError(err);
        res.status(503).json({
          ok: false,
          status: 'degraded',
          backend: isProductionEnvironment() ? 'firebase' : 'unknown',
          environment: envName,
          ...(classified ? { code: classified.code, error: classified.message } : {}),
          checks: {
            database: false,
            storage: false,
            firebaseAdminConfigured: firebaseConfigured,
            tokenPepperConfigured: pepperOk,
            templateConfigured: false,
          },
          firebase: firebaseDiagnostics,
          templateConfigured: false,
          productionSigningEnabled: false,
          activeTemplateVersion: null,
          timestamp: new Date().toISOString(),
        });
      }
    })
  );

  // Authenticated Identity & Profile
  app.get(
    '/api/auth/me',
    authApiLimiter,
    requireAuth,
    asyncHandler(async (req: AuthenticatedRequest, res: Response) => {
      const actor = req.actor!;
      const store = await getStore();
      const [settings, template] = await Promise.all([store.getSettings(), store.getActiveTemplate()]);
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
    })
  );

  // Public Agent Registration with Agent Code + Email + Password (pending admin approval)
  app.post(
    '/api/auth/agent-register',
    agentRegisterLimiter,
    asyncHandler(async (req: Request, res: Response) => {
      const parsed = fullAgentRegisterSchema.safeParse(req.body);
      if (!parsed.success) {
        res.status(400).json({
          error: parsed.error.issues[0]?.message || 'Invalid registration data.',
          code: 'INVALID_REGISTRATION_INPUT',
        });
        return;
      }

      const normalizedCode = normalizeAgentCode(parsed.data.agentCode);
      const normalizedEmail = parsed.data.email.trim().toLowerCase();
      const fullName = parsed.data.fullName.trim();
      const mobile = parsed.data.mobile.trim();

      if (normalizedEmail === getBootstrapAdminEmail()) {
        res.status(400).json({
          error: 'Administrator email cannot be registered as a pending agent.',
          code: 'ADMIN_EMAIL_RESERVED',
        });
        return;
      }

      let createdUid: string | null = null;
      let createdFirebaseUser = false;

      try {
        const store = await getStore();
        const settings = await store.getSettings();
        if (!validateAgentCodeAgainstRules(normalizedCode, settings.agent_code_patterns_json)) {
          res.status(400).json({
            error:
              'Agent code format is invalid under current company validation rules (e.g., AGL00004545, AGL/L/12345, or JLI/WP/0451).',
            code: 'INVALID_AGENT_CODE',
          });
          return;
        }

        const conflict = await store.findAgentConflict(normalizedCode, normalizedEmail);
        if (conflict === 'CODE_EXISTS') {
          res.status(409).json({
            error: 'This agent code is already registered to another account.',
            code: 'AGENT_CODE_EXISTS',
          });
          return;
        }
        if (conflict === 'EMAIL_EXISTS') {
          res.status(409).json({
            error: 'This email address is already registered.',
            code: 'EMAIL_EXISTS',
          });
          return;
        }

        let recoveredOrphanAuth = false;
        if (store.backendName === 'firebase') {
          try {
            const created = await createFirebaseAuthUser({
              email: normalizedEmail,
              password: parsed.data.password,
              displayName: fullName,
            });
            createdUid = created.uid;
            createdFirebaseUser = true;
          } catch (createErr) {
            const createCode =
              createErr && typeof createErr === 'object' && 'code' in createErr
                ? String((createErr as { code: unknown }).code)
                : '';

            if (createCode === 'auth/email-already-exists') {
              // Safely recover orphaned Firebase Authentication accounts left behind by prior failed registrations
              const existingAuth = await getFirebaseAuthUserByEmail(normalizedEmail).catch((lookupErr) => {
                logServerWarn('AGENT_ORPHAN_AUTH_LOOKUP_FAILED', { agentCode: normalizedCode, email: normalizedEmail }, lookupErr);
                return null;
              });

              const hasProfile = existingAuth
                ? await store.hasAnyProfileForUidOrEmail(existingAuth.uid, normalizedEmail)
                : true;
              const passwordProviderOnly = existingAuth
                ? existingAuth.providerIds.every((p) => p === 'password')
                : false;

              if (
                existingAuth &&
                !hasProfile &&
                !existingAuth.emailVerified &&
                !existingAuth.disabled &&
                passwordProviderOnly &&
                normalizedEmail !== getBootstrapAdminEmail()
              ) {
                let passwordMatches = false;
                try {
                  const verified = await verifyPasswordWithFirebaseAuth(normalizedEmail, parsed.data.password);
                  passwordMatches = verified.uid === existingAuth.uid;
                } catch (verifyErr) {
                  if (verifyErr instanceof FirebaseConfigurationError) {
                    throw verifyErr;
                  }
                  passwordMatches = false;
                }

                await updateFirebaseAuthUser(
                  existingAuth.uid,
                  passwordMatches
                    ? { displayName: fullName }
                    : { password: parsed.data.password, displayName: fullName }
                );
                createdUid = existingAuth.uid;
                recoveredOrphanAuth = true;
                logServerInfo('AGENT_ORPHAN_AUTH_RECOVERED', {
                  uid: existingAuth.uid,
                  agentCode: normalizedCode,
                  email: normalizedEmail,
                });
              } else {
                res.status(409).json({
                  error: 'This email address is already registered.',
                  code: 'EMAIL_EXISTS',
                });
                return;
              }
            } else {
              throw createErr;
            }
          }
        } else {
          createdUid = `agent_${crypto.randomUUID().replace(/-/g, '')}`;
        }

        const result = await store.registerAgent({
          uid: createdUid,
          email: normalizedEmail,
          emailVerified: false,
          fullName,
          normalizedCode,
          mobile,
        });

        if (store.backendName === 'sqlite' && store.setLocalPasswordHash) {
          await store.setLocalPasswordHash(createdUid, parsed.data.password);
        }

        if (!result.alreadyRegistered) {
          await store.recordAuditEvent({
            actorUid: createdUid,
            actorRole: 'agent',
            action: recoveredOrphanAuth ? 'AGENT_ORPHAN_AUTH_RECOVERED' : 'AGENT_REGISTERED',
            targetType: 'agent',
            targetId: createdUid,
            details: { agentCode: normalizedCode },
          });
        }

        res.status(201).json({
          ok: true,
          status: result.status,
          agentCode: normalizedCode,
          message: 'Registration submitted. Your account is pending administrator approval.',
        });
      } catch (err) {
        if (createdFirebaseUser && createdUid) {
          await deleteFirebaseAuthUser(createdUid).catch((delErr) => {
            logServerWarn('AGENT_AUTH_ROLLBACK_FAILED', { uid: createdUid, agentCode: normalizedCode }, delErr);
          });
        }

        logServerError('AGENT_REGISTER_FAILED', err, {
          agentCode: normalizedCode,
          email: normalizedEmail,
        });

        const msg = err instanceof Error ? err.message : '';
        if (msg === 'DUPLICATE_AGENT_CODE') {
          res.status(409).json({
            error: 'This agent code is already registered to another account.',
            code: 'AGENT_CODE_EXISTS',
          });
          return;
        }
        if (msg === 'DUPLICATE_EMAIL') {
          res.status(409).json({
            error: 'This email address is already registered.',
            code: 'EMAIL_EXISTS',
          });
          return;
        }

        const classified = classifyFirebaseError(err);
        if (classified) {
          res.status(classified.status).json({
            error: classified.message,
            code: classified.code,
          });
          return;
        }

        res.status(500).json({
          error: 'Unable to complete agent registration due to an unexpected server error. Please try again.',
          code: 'AGENT_REGISTRATION_FAILED',
        });
      }
    })
  );

  // Server-Side Agent Code + Password Authentication (never exposes email, verifies password before minting custom token)
  app.post(
    '/api/auth/agent-login',
    agentLoginIpLimiter,
    agentLoginCodeLimiter,
    asyncHandler(async (req: Request, res: Response) => {
      const parsed = agentLoginSchema.safeParse(req.body);
      if (!parsed.success) {
        res.status(400).json({ error: parsed.error.issues[0]?.message || 'Agent Code and Password are required.' });
        return;
      }

      const normalizedCode = normalizeAgentCode(parsed.data.agentCode);
      const password = parsed.data.password;

      let store;
      let agent;
      try {
        store = await getStore();
        agent = await store.lookupAgentByCode(normalizedCode);
      } catch (err) {
        logServerError('AGENT_LOGIN_LOOKUP_FAILED', err, { agentCode: normalizedCode });
        const classified = classifyFirebaseError(err);
        if (classified) {
          res.status(classified.status).json({ error: classified.message, code: classified.code });
          return;
        }
        throw err;
      }

      if (!agent) {
        res.status(401).json({ error: 'Invalid agent code or password.' });
        return;
      }

      if (store.backendName === 'firebase') {
        try {
          const verifiedAuth = await verifyPasswordWithFirebaseAuth(agent.email, password);
          if (verifiedAuth.uid !== agent.uid) {
            await store.recordAuditEvent({
              actorUid: agent.uid,
              actorRole: 'system',
              action: 'AGENT_LOGIN_UID_MISMATCH',
              targetType: 'agent',
              targetId: agent.uid,
              details: { agentCode: agent.agentCode },
            });
            res.status(401).json({ error: 'Invalid agent code or password.' });
            return;
          }
        } catch (err) {
          if (err instanceof FirebaseConfigurationError) {
            logServerError('AGENT_LOGIN_CONFIG_ERROR', err, { agentCode: agent.agentCode });
            res.status(503).json({ error: err.message, code: 'SERVER_CONFIGURATION_ERROR' });
            return;
          }
          if (err instanceof FirebaseAuthError) {
            if (err.code === 'OPERATION_NOT_ALLOWED') {
              res.status(503).json({
                error: 'Email/Password authentication is not enabled in Firebase Authentication. Contact an administrator.',
                code: 'EMAIL_PASSWORD_AUTH_DISABLED',
              });
              return;
            }
            if (err.code === 'USER_DISABLED') {
              res.status(403).json({
                error: 'Your agent account is disabled or suspended. Please contact an administrator.',
                code: 'AGENT_SUSPENDED',
                agentStatus: 'suspended',
              });
              return;
            }
            if (err.code === 'TOO_MANY_ATTEMPTS_TRY_LATER') {
              res.status(429).json({ error: 'Too many failed login attempts. Please try again later.' });
              return;
            }
          }
          res.status(401).json({ error: 'Invalid agent code or password.' });
          return;
        }
      } else {
        const ok = store.verifyLocalPassword ? await store.verifyLocalPassword(agent.uid, password) : false;
        if (!ok) {
          res.status(401).json({ error: 'Invalid agent code or password.' });
          return;
        }
      }

      if (agent.role === 'admin') {
        res.status(403).json({
          error: 'Administrator accounts must sign in through the Administrator Login page.',
          code: 'ADMIN_LOGIN_REQUIRED',
        });
        return;
      }

      if (agent.status === 'pending_approval') {
        await store.recordAuditEvent({
          actorUid: agent.uid,
          actorRole: 'agent',
          action: 'AGENT_LOGIN_BLOCKED_PENDING',
          targetType: 'agent',
          targetId: agent.uid,
          details: { agentCode: agent.agentCode },
        });
        res.status(403).json({
          error: 'Your agent account is pending administrator approval. Please wait for an administrator to activate your account.',
          code: 'AGENT_PENDING_APPROVAL',
          agentStatus: 'pending_approval',
        });
        return;
      }

      if (agent.status === 'suspended') {
        await store.recordAuditEvent({
          actorUid: agent.uid,
          actorRole: 'agent',
          action: 'AGENT_LOGIN_BLOCKED_SUSPENDED',
          targetType: 'agent',
          targetId: agent.uid,
          details: { agentCode: agent.agentCode },
        });
        res.status(403).json({
          error: 'Your agent account has been suspended. Please contact an administrator.',
          code: 'AGENT_SUSPENDED',
          agentStatus: 'suspended',
        });
        return;
      }

      if (agent.status === 'rejected') {
        await store.recordAuditEvent({
          actorUid: agent.uid,
          actorRole: 'agent',
          action: 'AGENT_LOGIN_BLOCKED_REJECTED',
          targetType: 'agent',
          targetId: agent.uid,
          details: { agentCode: agent.agentCode },
        });
        res.status(403).json({
          error: 'Your agent registration was not approved. Please contact your branch administrator.',
          code: 'AGENT_REJECTED',
          agentStatus: 'rejected',
        });
        return;
      }

      if (agent.status !== 'active') {
        res.status(403).json({ error: 'Agent account is not active.', code: 'AGENT_INACTIVE' });
        return;
      }

      let customToken: string;
      if (store.backendName === 'firebase') {
        customToken = await createFirebaseCustomToken(agent.uid, { authMethod: 'agent_code' });
      } else if (process.env.NODE_ENV === 'test' && process.env.SIGNFLOW_TEST_AUTH === '1') {
        const encoded = Buffer.from(
          JSON.stringify({
            uid: agent.uid,
            email: agent.email,
            emailVerified: true,
            name: agent.fullName,
          }),
          'utf8'
        ).toString('base64url');
        customToken = `test-token:${encoded}`;
      } else {
        throw new FirebaseConfigurationError(
          'Firebase Admin credentials are required to issue session tokens.'
        );
      }

      await store.recordAuditEvent({
        actorUid: agent.uid,
        actorRole: 'agent',
        action: 'AGENT_LOGIN_SUCCESS',
        targetType: 'agent',
        targetId: agent.uid,
        details: { agentCode: agent.agentCode, method: 'agent_code' },
      });

      res.json({
        customToken,
        actor: {
          uid: agent.uid,
          role: 'agent',
          agentStatus: 'active',
          agentCode: agent.agentCode,
          fullName: agent.fullName,
        },
      });
    })
  );

  // Agent Forgot Password by Agent Code (never exposes email address)
  app.post(
    '/api/auth/forgot-password',
    forgotPasswordIpLimiter,
    forgotPasswordCodeLimiter,
    asyncHandler(async (req: Request, res: Response) => {
      const parsed = forgotPasswordSchema.safeParse(req.body);
      if (!parsed.success) {
        res.status(400).json({ error: parsed.error.issues[0]?.message || 'Agent Code is required.' });
        return;
      }

      const normalizedCode = normalizeAgentCode(parsed.data.agentCode);
      const store = await getStore();
      const agent = await store.lookupAgentByCode(normalizedCode);

      if (agent && agent.email) {
        if (store.backendName === 'firebase') {
          await sendPasswordResetWithFirebaseAuth(agent.email).catch((err) => {
            if (err instanceof FirebaseConfigurationError) throw err;
          });
        }
        await store.recordAuditEvent({
          actorUid: agent.uid,
          actorRole: 'agent',
          action: 'AGENT_PASSWORD_RESET_REQUESTED',
          targetType: 'agent',
          targetId: agent.uid,
          details: { agentCode: agent.agentCode },
        });
      }

      res.json({
        ok: true,
        message:
          'If an agent account matches the provided Agent Code, password reset instructions have been sent to the registered email address.',
      });
    })
  );

  // Legacy authenticated Agent Registration endpoint (preserved for backward compatibility)
  app.post(
    '/api/auth/register-agent',
    authApiLimiter,
    requireAuth,
    asyncHandler(async (req: AuthenticatedRequest, res: Response) => {
      const parsed = registerAgentSchema.safeParse(req.body);
      if (!parsed.success) {
        res.status(400).json({ error: parsed.error.issues[0]?.message || 'Invalid registration data.' });
        return;
      }

      const actor = req.actor!;
      const normalizedCode = normalizeAgentCode(parsed.data.agentCode);

      if (actor.email === getBootstrapAdminEmail() && actor.emailVerified) {
        res.status(400).json({ error: 'Bootstrap administrator account cannot be registered as a pending agent.' });
        return;
      }

      try {
        const store = await getStore();
        const settings = await store.getSettings();

        if (!validateAgentCodeAgainstRules(normalizedCode, settings.agent_code_patterns_json)) {
          res.status(400).json({
            error:
              'Agent code format is invalid under current company validation rules (e.g., AGL00004545, AGL/L/12345, or JLI/WP/0451).',
            code: 'INVALID_AGENT_CODE',
          });
          return;
        }

        const result = await store.registerAgent({
          uid: actor.uid,
          email: actor.email,
          emailVerified: actor.emailVerified,
          fullName: parsed.data.fullName,
          normalizedCode,
          mobile: parsed.data.mobile,
        });

        if (!result.alreadyRegistered) {
          await store.recordAuditEvent({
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
        logServerError('LEGACY_AGENT_REGISTER_FAILED', err, { agentCode: normalizedCode });
        const msg = err instanceof Error ? err.message : '';
        if (msg === 'DUPLICATE_AGENT_CODE') {
          res.status(409).json({ error: 'This agent code is already registered to another account.', code: 'AGENT_CODE_EXISTS' });
          return;
        }
        if (msg === 'DUPLICATE_EMAIL') {
          res.status(409).json({ error: 'This email address is already registered.', code: 'EMAIL_EXISTS' });
          return;
        }
        const classified = classifyFirebaseError(err);
        if (classified) {
          res.status(classified.status).json({ error: classified.message, code: classified.code });
          return;
        }
        res.status(500).json({
          error: 'Unable to complete agent registration due to an unexpected server error.',
          code: 'AGENT_REGISTRATION_FAILED',
        });
      }
    })
  );

  // Agent Dashboard Metrics & Recent Activity
  app.get(
    '/api/agent/dashboard',
    authApiLimiter,
    requireAuth,
    requireActiveAgent,
    asyncHandler(async (req: AuthenticatedRequest, res: Response) => {
      const store = await getStore();
      await store.expireStaleRequests();
      const dashboard = await store.getAgentDashboard(req.actor!.uid);
      res.json(dashboard);
    })
  );

  // Agent Requests List (isolated to owning agent)
  app.get(
    '/api/agent/requests',
    authApiLimiter,
    requireAuth,
    requireActiveAgent,
    asyncHandler(async (req: AuthenticatedRequest, res: Response) => {
      const store = await getStore();
      await store.expireStaleRequests();

      const search = typeof req.query.search === 'string' ? req.query.search.trim() : '';
      const status = typeof req.query.status === 'string' ? req.query.status.trim() : '';
      const dateFrom = typeof req.query.dateFrom === 'string' ? req.query.dateFrom.trim() : '';
      const dateTo = typeof req.query.dateTo === 'string' ? req.query.dateTo.trim() : '';
      const page = Math.max(1, Number(req.query.page || 1));
      const pageSize = Math.min(50, Math.max(5, Number(req.query.pageSize || 10)));

      const result = await store.listAgentRequests({
        uid: req.actor!.uid,
        search,
        status,
        dateFrom,
        dateTo,
        page,
        pageSize,
      });
      res.json(result);
    })
  );

  // Agent Create Signature Request
  app.post(
    '/api/agent/requests',
    authApiLimiter,
    requireAuth,
    requireActiveAgent,
    asyncHandler(async (req: AuthenticatedRequest, res: Response) => {
      const parsed = createRequestSchema.safeParse(req.body);
      if (!parsed.success) {
        res.status(400).json({ error: parsed.error.issues[0]?.message || 'Invalid request payload.' });
        return;
      }

      const actor = req.actor!;
      const store = await getStore();
      const settings = await store.getSettings();

      if (settings.production_signing_enabled !== 1 && !parsed.data.isTestRequest) {
        res.status(403).json({
          error:
            'Production customer signing is disabled pending Legal, Compliance, and Information Security approval. Use Synthetic Test mode or contact an Administrator.',
          code: 'PRODUCTION_SIGNING_DISABLED',
        });
        return;
      }

      const template = await store.getActiveTemplate();
      if (!template) {
        res.status(503).json({
          error: 'Official PDF template is not configured. Contact an Administrator.',
          code: 'TEMPLATE_CONFIGURATION_ERROR',
        });
        return;
      }

      try {
        await store.readTemplateBytes(template);
      } catch (err) {
        res.status(503).json({
          error: err instanceof Error ? err.message : 'Template configuration verification failed.',
          code: 'TEMPLATE_CONFIGURATION_ERROR',
        });
        return;
      }

      const pepper = getServerPepper();
      const now = new Date();
      const expiresAt = new Date(now.getTime() + settings.token_expiry_hours * 3600 * 1000).toISOString();
      const dateStamp = now.toISOString().slice(0, 10).replace(/-/g, '');
      const requestId = `REQ-${dateStamp}-${crypto.randomBytes(3).toString('hex').toUpperCase()}`;

      const roles: Array<'principal' | 'spouse'> =
        parsed.data.signatureMode === 'principal_and_spouse' ? ['principal', 'spouse'] : ['principal'];

      const baseUrl = getBaseUrl(req);
      const assignments: Array<{
        assignmentId: string;
        tokenId: string;
        tokenHash: string;
        role: 'principal' | 'spouse';
      }> = [];
      const createdLinks: Array<{ role: 'principal' | 'spouse'; assignmentId: string; signingUrl: string; expiresAt: string }> = [];

      for (const role of roles) {
        const assignmentId = `asg_${crypto.randomUUID().replace(/-/g, '')}`;
        const tokenId = `tok_${crypto.randomUUID().replace(/-/g, '')}`;
        const rawToken = crypto.randomBytes(32).toString('hex'); // 256-bit entropy
        const tokenHash = sha256Text(`${rawToken}:${pepper}`);
        assignments.push({ assignmentId, tokenId, tokenHash, role });
        createdLinks.push({
          role,
          assignmentId,
          signingUrl: `${baseUrl}/sign/${rawToken}`,
          expiresAt,
        });
      }

      try {
        const createdRequest = await store.createSignatureRequest({
          requestId,
          agentUid: actor.uid,
          agentCode: actor.agentCode || 'AGENT',
          actorRole: actor.role,
          customerName: parsed.data.customerName,
          signatureMode: parsed.data.signatureMode,
          isTestRequest: parsed.data.isTestRequest,
          templateId: template.template_id,
          templateVersion: template.version,
          replacesRequestId: parsed.data.replacesRequestId,
          expiresAt,
          assignments,
        });

        await store.recordAuditEvent({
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
    })
  );

  // Agent Request Detail (strict isolation)
  app.get(
    '/api/agent/requests/:id',
    authApiLimiter,
    requireAuth,
    requireActiveAgent,
    asyncHandler(async (req: AuthenticatedRequest, res: Response) => {
      const store = await getStore();
      await store.expireStaleRequests();
      const actor = req.actor!;
      const detail = await store.getRequestDetail(String(req.params.id));

      if (!detail) {
        res.status(404).json({ error: 'Signature request not found.' });
        return;
      }
      if (detail.request.agent_uid !== actor.uid && actor.role !== 'admin') {
        res.status(403).json({ error: 'Access denied to another agent’s signature request.' });
        return;
      }

      res.json(detail);
    })
  );

  // Agent Revoke Request
  app.post(
    '/api/agent/requests/:id/revoke',
    authApiLimiter,
    requireAuth,
    requireActiveAgent,
    asyncHandler(async (req: AuthenticatedRequest, res: Response) => {
      const store = await getStore();
      const actor = req.actor!;
      const result = await store.revokeRequest({
        requestId: String(req.params.id),
        actorUid: actor.uid,
        actorRole: actor.role,
      });

      if ('error' in result) {
        if (result.error === 'NOT_FOUND') {
          res.status(404).json({ error: 'Signature request not found.' });
          return;
        }
        if (result.error === 'FORBIDDEN') {
          res.status(403).json({ error: 'Access denied.' });
          return;
        }
        res.status(400).json({ error: `Cannot revoke a request in ${result.currentStatus} status.` });
        return;
      }

      await store.recordAuditEvent({
        actorUid: actor.uid,
        actorRole: actor.role,
        action: 'REQUEST_REVOKED',
        targetType: 'signature_request',
        targetId: String(req.params.id),
      });

      res.json({ ok: true, status: 'revoked' });
    })
  );

  // Agent / Admin Short-Lived Authorized Download Token for Generated PDF
  app.post(
    '/api/documents/:id/download-token',
    authApiLimiter,
    requireAuth,
    asyncHandler(async (req: AuthenticatedRequest, res: Response) => {
      const store = await getStore();
      const actor = req.actor!;
      const docRow = await store.getDocumentMetaForDownload(String(req.params.id));

      if (!docRow) {
        res.status(404).json({ error: 'Generated document not found.' });
        return;
      }
      if (docRow.agentUid !== actor.uid && actor.role !== 'admin') {
        res.status(403).json({ error: 'Unauthorized document download attempt.' });
        return;
      }

      const signedToken = createShortLivedDownloadToken({
        documentId: docRow.documentId,
        actorUid: actor.uid,
        ttlSeconds: 60,
      });

      await store.recordAuditEvent({
        actorUid: actor.uid,
        actorRole: actor.role,
        action: 'DOCUMENT_DOWNLOAD_AUTHORIZED',
        targetType: 'generated_document',
        targetId: docRow.documentId,
        details: { requestId: docRow.requestId },
      });

      res.json({
        url: `/api/documents/stream/${signedToken}`,
        filename: docRow.filename,
        expiresInSeconds: 60,
      });
    })
  );

  // Short-lived Authorized PDF Stream (60s HMAC token)
  app.get(
    '/api/documents/stream/:signedToken',
    asyncHandler(async (req: Request, res: Response) => {
      const rawSigned = String(req.params.signedToken || '');
      const verified = verifyShortLivedDownloadToken(rawSigned);
      if (!verified) {
        res.status(403).json({ error: 'Download link expired or invalid.' });
        return;
      }
      const store = await getStore();
      const docRow = await store.getDocumentForStream(verified.documentId);

      if (!docRow) {
        res.status(404).json({ error: 'Document not found.' });
        return;
      }

      try {
        const bytes = await store.readPrivateFile('generated', docRow.filePath);
        if (sha256Buffer(bytes) !== docRow.checksumSha256) {
          res.status(500).json({ error: 'Document integrity checksum mismatch.' });
          return;
        }
        const mode = req.query.download === '1' ? 'attachment' : 'inline';
        res.setHeader('Content-Type', 'application/pdf');
        res.setHeader('Content-Disposition', `${mode}; filename="${docRow.filename}"`);
        res.setHeader('Cache-Control', 'private, no-store');
        res.setHeader('X-Content-Type-Options', 'nosniff');
        res.send(bytes);
      } catch (err) {
        const msg = err instanceof Error ? err.message : '';
        if (msg === 'FILE_NOT_FOUND') {
          res.status(404).json({ error: 'Generated PDF missing from private storage.' });
          return;
        }
        res.status(500).json({ error: 'Unable to stream document.' });
      }
    })
  );

  // Public Customer Signing Page — Fetch Signing Metadata (NO PII / NO previous signatures)
  app.get(
    '/api/sign/:token',
    publicSignReadLimiter,
    asyncHandler(async (req: Request, res: Response) => {
      const store = await getStore();
      await store.expireStaleRequests();
      const rawToken = String(req.params.token || '').trim();
      if (!rawToken || rawToken.length < 32 || rawToken.length > 128) {
        res.status(404).json({ error: 'Signing link is invalid.' });
        return;
      }

      const tokenHash = sha256Text(`${rawToken}:${getServerPepper()}`);
      const tokenRow = await store.getSigningLinkMetadata(tokenHash);

      if (!tokenRow) {
        res.status(404).json({ error: 'Signing link not found.' });
        return;
      }
      if (tokenRow.tokenStatus === 'used') {
        res.status(410).json({ error: 'This signature link has already been used.', code: 'ALREADY_SIGNED' });
        return;
      }
      if (tokenRow.tokenStatus === 'revoked' || tokenRow.requestStatus === 'revoked') {
        res.status(410).json({ error: 'This signature link has been revoked by your agent.', code: 'REVOKED' });
        return;
      }
      if (
        tokenRow.tokenStatus === 'expired' ||
        tokenRow.requestStatus === 'expired' ||
        new Date(tokenRow.expiresAt).getTime() < Date.now()
      ) {
        res.status(410).json({ error: 'This signature link has expired.', code: 'EXPIRED' });
        return;
      }

      const settings = await store.getSettings();
      if (settings.production_signing_enabled !== 1 && tokenRow.isTestRequest !== 1) {
        res.status(403).json({
          error: 'Live customer signing is currently disabled pending company compliance approval.',
          code: 'PRODUCTION_SIGNING_DISABLED',
        });
        return;
      }

      const template = await store.getTemplateById(tokenRow.templateId);
      if (!template) {
        res.status(503).json({ error: 'Official PDF template is unavailable.', code: 'TEMPLATE_CONFIGURATION_ERROR' });
        return;
      }
      try {
        await store.readTemplateBytes(template);
      } catch {
        res.status(503).json({ error: 'Official PDF template verification failed.', code: 'TEMPLATE_CONFIGURATION_ERROR' });
        return;
      }

      res.json({
        requestId: tokenRow.requestId,
        role: tokenRow.role,
        isTestRequest: tokenRow.isTestRequest === 1,
        templateName: template.name,
        templateVersion: tokenRow.templateVersion,
        expiresAt: tokenRow.expiresAt,
        productionSigningEnabled: settings.production_signing_enabled === 1,
      });
    })
  );

  // Public Customer Signing Page — View Original Declaration Document Before Signing
  app.get(
    '/api/sign/:token/document',
    publicSignReadLimiter,
    asyncHandler(async (req: Request, res: Response) => {
      const store = await getStore();
      await store.expireStaleRequests();
      const rawToken = String(req.params.token || '').trim();
      if (!rawToken || rawToken.length < 32) {
        res.status(404).json({ error: 'Invalid token.' });
        return;
      }
      const tokenHash = sha256Text(`${rawToken}:${getServerPepper()}`);
      const row = await store.getSigningLinkMetadata(tokenHash);

      if (!row || row.tokenStatus !== 'active' || row.requestStatus === 'revoked' || row.requestStatus === 'expired') {
        res.status(403).json({ error: 'Document preview unavailable for inactive link.' });
        return;
      }

      const template = await store.getTemplateById(row.templateId);
      if (!template) {
        res.status(503).json({ error: 'Template configuration missing.' });
        return;
      }

      try {
        const bytes = await store.readTemplateBytes(template);
        res.setHeader('Content-Type', 'application/pdf');
        res.setHeader('Cache-Control', 'private, no-store');
        res.send(bytes);
      } catch {
        res.status(503).json({ error: 'Template verification failed.' });
      }
    })
  );

  // Public Customer Signing Submission (Atomic single-use transaction + server PDF generation)
  app.post(
    '/api/sign/:token',
    publicSignPostLimiter,
    asyncHandler(async (req: Request, res: Response) => {
      const store = await getStore();
      await store.expireStaleRequests();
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

      const pepper = getServerPepper();
      const settings = await store.getSettings();
      const tokenHash = sha256Text(`${rawToken}:${pepper}`);
      const submissionId = `sub_${crypto.randomUUID().replace(/-/g, '')}`;
      const pngFilename = `${submissionId}.png`;
      const pngChecksum = sha256Buffer(pngBuffer);
      const ipHash = sha256Text(`${req.ip || 'unknown'}:${pepper}`).slice(0, 32);
      const ua = String(req.headers['user-agent'] || '').slice(0, 200);

      let txOutcome: {
        requestId: string;
        agentUid: string;
        templateId: string;
        role: 'principal' | 'spouse';
        allSigned: boolean;
        signatureMode: 'principal_only' | 'principal_and_spouse';
      };

      try {
        txOutcome = await store.submitSignature({
          tokenHash,
          submissionId,
          pngFilename,
          pngBuffer,
          pngChecksum,
          language: parsed.data.language,
          ipHash,
          userAgent: ua,
          productionSigningEnabled: settings.production_signing_enabled === 1,
        });
      } catch (err) {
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

      await store.recordAuditEvent({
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
          const template = await store.getTemplateById(txOutcome.templateId);
          if (!template) throw new TemplateConfigError('Official PDF template missing.');

          const templateBytes = await store.readTemplateBytes(template);
          const submissions = await store.getSubmissionsForRequest(txOutcome.requestId);
          const principalSub = submissions.find((s) => s.role === 'principal');
          const spouseSub =
            txOutcome.signatureMode === 'principal_and_spouse'
              ? submissions.find((s) => s.role === 'spouse')
              : undefined;

          const principalPng = principalSub
            ? await store.readPrivateFile('signatures', principalSub.filePath)
            : null;
          const spousePng = spouseSub
            ? await store.readPrivateFile('signatures', spouseSub.filePath)
            : null;

          const { pdfBuffer, checksumSha256 } = await generateSignatureCardPdfFromBytes({
            templateBytes,
            principalBox: JSON.parse(template.principal_box_json) as SignatureBoxConfig,
            spouseBox: JSON.parse(template.spouse_box_json) as SignatureBoxConfig,
            principalPng,
            spousePng,
          });

          const documentId = `doc_${crypto.randomUUID().replace(/-/g, '')}`;
          const filename = `SignatureCard_${txOutcome.requestId}.pdf`;
          const storedName = `${documentId}_${filename}`;

          await store.saveGeneratedDocument({
            documentId,
            requestId: txOutcome.requestId,
            agentUid: txOutcome.agentUid,
            templateId: template.template_id,
            templateVersion: template.version,
            storedName,
            pdfBuffer,
            checksumSha256,
            filename,
          });

          await store.recordAuditEvent({
            actorUid: 'system',
            actorRole: 'system',
            action: 'PDF_GENERATED',
            targetType: 'generated_document',
            targetId: documentId,
            details: { requestId: txOutcome.requestId, templateVersion: template.version, checksumSha256 },
          });
        } catch (pdfErr) {
          await store.recordAuditEvent({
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
    })
  );

  // ---------------- ADMIN PORTAL ROUTES ----------------

  app.get(
    '/api/admin/overview',
    authApiLimiter,
    requireAuth,
    requireAdmin,
    asyncHandler(async (_req: AuthenticatedRequest, res: Response) => {
      const store = await getStore();
      await store.expireStaleRequests();
      const overview = await store.getAdminOverview();
      res.json(overview);
    })
  );

  app.get(
    '/api/admin/agents',
    authApiLimiter,
    requireAuth,
    requireAdmin,
    asyncHandler(async (req: AuthenticatedRequest, res: Response) => {
      const store = await getStore();
      const search = typeof req.query.search === 'string' ? req.query.search.trim() : '';
      const status = typeof req.query.status === 'string' ? req.query.status.trim() : '';
      const agents = await store.listAdminAgents({ search, status });
      res.json({ agents });
    })
  );

  app.post(
    '/api/admin/agents/:uid/status',
    authApiLimiter,
    requireAuth,
    requireAdmin,
    asyncHandler(async (req: AuthenticatedRequest, res: Response) => {
      const parsed = agentStatusUpdateSchema.safeParse(req.body);
      if (!parsed.success) {
        res.status(400).json({ error: parsed.error.issues[0]?.message || 'Invalid status update.' });
        return;
      }

      const store = await getStore();
      const targetUid = String(req.params.uid);
      const updated = await store.updateAgentStatus({
        uid: targetUid,
        status: parsed.data.status,
        rejectionReason: parsed.data.rejectionReason,
        actorUid: req.actor!.uid,
      });

      if (!updated) {
        res.status(404).json({ error: 'Agent not found.' });
        return;
      }

      res.json({ ok: true, uid: targetUid, status: parsed.data.status });
    })
  );

  app.get(
    '/api/admin/agents/:uid/requests',
    authApiLimiter,
    requireAuth,
    requireAdmin,
    asyncHandler(async (req: AuthenticatedRequest, res: Response) => {
      const store = await getStore();
      const rows = await store.listAgentRequestsAdmin(String(req.params.uid));
      res.json({ requests: rows });
    })
  );

  app.get(
    '/api/admin/requests',
    authApiLimiter,
    requireAuth,
    requireAdmin,
    asyncHandler(async (req: AuthenticatedRequest, res: Response) => {
      const store = await getStore();
      await store.expireStaleRequests();
      const search = typeof req.query.search === 'string' ? req.query.search.trim() : '';
      const agentCode = typeof req.query.agentCode === 'string' ? req.query.agentCode.trim() : '';
      const status = typeof req.query.status === 'string' ? req.query.status.trim() : '';
      const items = await store.listAdminRequests({ search, agentCode, status });
      res.json({ items });
    })
  );

  app.post(
    '/api/admin/requests/:id/status',
    authApiLimiter,
    requireAuth,
    requireAdmin,
    asyncHandler(async (req: AuthenticatedRequest, res: Response) => {
      const schema = z.object({
        status: z.enum(['ready_for_review', 'completed', 'revoked']),
      });
      const parsed = schema.safeParse(req.body);
      if (!parsed.success) {
        res.status(400).json({ error: 'Invalid status transition.' });
        return;
      }

      const store = await getStore();
      const result = await store.updateAdminRequestStatus({
        requestId: String(req.params.id),
        status: parsed.data.status,
        actorUid: req.actor!.uid,
      });

      if ('error' in result) {
        if (result.error === 'NOT_FOUND') {
          res.status(404).json({ error: 'Request not found.' });
          return;
        }
        res.status(400).json({ error: 'All required signatures must be collected before compliance review or completion.' });
        return;
      }

      res.json({ ok: true, status: parsed.data.status });
    })
  );

  app.get(
    '/api/admin/documents',
    authApiLimiter,
    requireAuth,
    requireAdmin,
    asyncHandler(async (req: AuthenticatedRequest, res: Response) => {
      const store = await getStore();
      const search = typeof req.query.search === 'string' ? req.query.search.trim() : '';
      const agentCode = typeof req.query.agentCode === 'string' ? req.query.agentCode.trim() : '';
      const status = typeof req.query.status === 'string' ? req.query.status.trim() : '';
      const dateFrom = typeof req.query.dateFrom === 'string' ? req.query.dateFrom.trim() : '';
      const dateTo = typeof req.query.dateTo === 'string' ? req.query.dateTo.trim() : '';
      const documents = await store.listAdminDocuments({ search, agentCode, status, dateFrom, dateTo });
      res.json({ documents });
    })
  );

  // Admin PDF Templates & Calibration Tool
  app.get(
    '/api/admin/templates',
    authApiLimiter,
    requireAuth,
    requireAdmin,
    asyncHandler(async (_req: AuthenticatedRequest, res: Response) => {
      const store = await getStore();
      const templates = await store.listTemplates();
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
    })
  );

  app.get(
    '/api/admin/templates/:id/pdf',
    authApiLimiter,
    requireAuth,
    requireAdmin,
    asyncHandler(async (req: AuthenticatedRequest, res: Response) => {
      const store = await getStore();
      const template = await store.getTemplateById(String(req.params.id));
      if (!template) {
        res.status(404).json({ error: 'Template not found.' });
        return;
      }
      try {
        const bytes = await store.readTemplateBytes(template);
        res.setHeader('Content-Type', 'application/pdf');
        res.setHeader('Cache-Control', 'private, no-store');
        res.send(bytes);
      } catch (err) {
        res.status(503).json({
          error: err instanceof TemplateConfigError ? err.message : 'Template PDF unavailable.',
        });
      }
    })
  );

  app.post(
    '/api/admin/templates/upload',
    authApiLimiter,
    requireAuth,
    requireAdmin,
    asyncHandler(async (req: AuthenticatedRequest, res: Response) => {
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

        const store = await getStore();
        const actor = req.actor!;
        const currentActive = await store.getActiveTemplate();
        const principalBox =
          parsed.data.principalBox ??
          (currentActive ? (JSON.parse(currentActive.principal_box_json) as SignatureBoxConfig) : DEFAULT_PRINCIPAL_BOX);
        const spouseBox =
          parsed.data.spouseBox ??
          (currentActive ? (JSON.parse(currentActive.spouse_box_json) as SignatureBoxConfig) : DEFAULT_SPOUSE_BOX);

        const result = await store.uploadTemplate({
          name: parsed.data.name,
          pdfBytes,
          checksumSha256: checksum,
          pageWidth: size.width,
          pageHeight: size.height,
          rotation,
          principalBox,
          spouseBox,
          actorUid: actor.uid,
        });

        await store.recordAuditEvent({
          actorUid: actor.uid,
          actorRole: 'admin',
          action: 'TEMPLATE_UPLOADED',
          targetType: 'pdf_template',
          targetId: result.templateId,
          details: { version: result.version, checksum },
        });

        res.status(201).json(result);
      } catch {
        res.status(400).json({ error: 'Unable to parse uploaded PDF document.' });
      }
    })
  );

  app.post(
    '/api/admin/templates/:id/calibrate',
    authApiLimiter,
    requireAuth,
    requireAdmin,
    asyncHandler(async (req: AuthenticatedRequest, res: Response) => {
      const parsed = calibrateSchema.safeParse(req.body);
      if (!parsed.success) {
        res.status(400).json({ error: parsed.error.issues[0]?.message || 'Invalid calibration coordinates.' });
        return;
      }

      const store = await getStore();
      const actor = req.actor!;
      const sourceTpl = await store.getTemplateById(String(req.params.id));

      if (!sourceTpl) {
        res.status(404).json({ error: 'Template not found.' });
        return;
      }

      try {
        const result = await store.calibrateTemplate({
          sourceTemplate: sourceTpl,
          name: parsed.data.name,
          principalBox: parsed.data.principalBox,
          spouseBox: parsed.data.spouseBox,
          activate: parsed.data.activate,
          actorUid: actor.uid,
        });

        await store.recordAuditEvent({
          actorUid: actor.uid,
          actorRole: 'admin',
          action: 'TEMPLATE_CALIBRATED',
          targetType: 'pdf_template',
          targetId: result.templateId,
          details: { version: result.version, sourceTemplateId: sourceTpl.template_id },
        });

        res.status(201).json(result);
      } catch (err) {
        res.status(503).json({
          error: err instanceof Error ? err.message : 'Unable to save template calibration.',
        });
      }
    })
  );

  app.post(
    '/api/admin/templates/:id/test-pdf',
    authApiLimiter,
    requireAuth,
    requireAdmin,
    asyncHandler(async (req: AuthenticatedRequest, res: Response) => {
      const store = await getStore();
      const sourceTpl = await store.getTemplateById(String(req.params.id));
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

      try {
        const templateBytes = await store.readTemplateBytes(sourceTpl);
        const principalBox = bodyBoxes.data.principalBox ?? (JSON.parse(sourceTpl.principal_box_json) as SignatureBoxConfig);
        const spouseBox = bodyBoxes.data.spouseBox ?? (JSON.parse(sourceTpl.spouse_box_json) as SignatureBoxConfig);

        const principalPng = createSyntheticSampleSignaturePng('principal');
        const spousePng = bodyBoxes.data.includeSpouse ? createSyntheticSampleSignaturePng('spouse') : null;
        const { pdfBuffer } = await generateSignatureCardPdfFromBytes({
          templateBytes,
          principalBox,
          spouseBox,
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
    })
  );

  app.post(
    '/api/admin/templates/:id/activate',
    authApiLimiter,
    requireAuth,
    requireAdmin,
    asyncHandler(async (req: AuthenticatedRequest, res: Response) => {
      const store = await getStore();
      const actor = req.actor!;
      const targetId = String(req.params.id);
      const activated = await store.activateTemplate(targetId, actor.uid);
      if (!activated) {
        res.status(404).json({ error: 'Template not found.' });
        return;
      }

      await store.recordAuditEvent({
        actorUid: actor.uid,
        actorRole: 'admin',
        action: 'TEMPLATE_ACTIVATED',
        targetType: 'pdf_template',
        targetId,
        details: { version: activated.version },
      });

      res.json({ ok: true });
    })
  );

  app.get(
    '/api/admin/audit-logs',
    authApiLimiter,
    requireAuth,
    requireAdmin,
    asyncHandler(async (req: AuthenticatedRequest, res: Response) => {
      const store = await getStore();
      const action = typeof req.query.action === 'string' ? req.query.action.trim() : '';
      const role = typeof req.query.role === 'string' ? req.query.role.trim() : '';
      const events = await store.listAuditLogs({ action, role });
      res.json({ events });
    })
  );

  app.get(
    '/api/admin/settings',
    authApiLimiter,
    requireAuth,
    requireAdmin,
    asyncHandler(async (_req: AuthenticatedRequest, res: Response) => {
      const store = await getStore();
      const s = await store.getSettings();
      res.json({
        productionSigningEnabled: s.production_signing_enabled === 1,
        tokenExpiryHours: s.token_expiry_hours,
        dataRetentionDays: s.data_retention_days,
        agentCodePatterns: JSON.parse(s.agent_code_patterns_json) as string[],
        updatedBy: s.updated_by,
        updatedAt: s.updated_at,
      });
    })
  );

  app.put(
    '/api/admin/settings',
    authApiLimiter,
    requireAuth,
    requireAdmin,
    asyncHandler(async (req: AuthenticatedRequest, res: Response) => {
      const parsed = updateSettingsSchema.safeParse(req.body);
      if (!parsed.success) {
        res.status(400).json({ error: parsed.error.issues[0]?.message || 'Invalid settings payload.' });
        return;
      }

      for (const pattern of parsed.data.agentCodePatterns) {
        try {
          new RegExp(pattern);
        } catch {
          res.status(400).json({ error: `Invalid regular expression pattern: ${pattern}` });
          return;
        }
      }

      const store = await getStore();
      const actor = req.actor!;
      await store.updateSettings({
        productionSigningEnabled: parsed.data.productionSigningEnabled,
        tokenExpiryHours: parsed.data.tokenExpiryHours,
        dataRetentionDays: parsed.data.dataRetentionDays,
        agentCodePatterns: parsed.data.agentCodePatterns,
        actorUid: actor.uid,
      });

      await store.recordAuditEvent({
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
    })
  );

  // Explicit JSON 404 for unmatched /api/* routes (never fall through to SPA index.html)
  app.use('/api', (_req: Request, res: Response) => {
    res.status(404).json({ error: 'API endpoint not found.' });
  });

  // Safe error handler for /api/* routes
  app.use('/api', (err: unknown, req: Request, res: Response, _next: NextFunction) => {
    if (err instanceof SyntaxError && 'status' in err && (err as { status?: number }).status === 400) {
      res.status(400).json({ error: 'Invalid JSON request body.', code: 'INVALID_JSON' });
      return;
    }
    if (err && typeof err === 'object' && 'type' in err && (err as { type?: unknown }).type === 'entity.too.large') {
      res.status(413).json({ error: 'Request payload is too large.', code: 'PAYLOAD_TOO_LARGE' });
      return;
    }
    if (err instanceof TemplateConfigError) {
      res.status(503).json({ error: err.message, code: 'TEMPLATE_CONFIGURATION_ERROR' });
      return;
    }
    const classified = classifyFirebaseError(err);
    if (classified) {
      logServerError('API_FIREBASE_ERROR', err, { method: req.method, path: req.path, code: classified.code });
      res.status(classified.status).json({ error: classified.message, code: classified.code });
      return;
    }
    logServerError('API_UNHANDLED_ERROR', err, { method: req.method, path: req.path });
    res.status(500).json({
      error: 'An unexpected server error occurred. Please try again.',
      code: 'INTERNAL_SERVER_ERROR',
    });
  });
}
