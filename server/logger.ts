const SENSITIVE_KEY_PATTERN =
  /^(password|confirmPassword|privateKey|private_key|token|customToken|idToken|refreshToken|accessToken|pepper|secret|authorization|cookie|signatureDataUrl|FIREBASE_SERVICE_ACCOUNT_JSON|FIREBASE_PRIVATE_KEY|SIGNFLOW_TOKEN_PEPPER)$/i;

const PEM_BLOCK_REGEX = /-----BEGIN [A-Z0-9 ]*PRIVATE KEY-----[\s\S]*?-----END [A-Z0-9 ]*PRIVATE KEY-----/g;
const BEARER_REGEX = /Bearer\s+[A-Za-z0-9\-._~+/]+=*/gi;

export function maskEmail(email: string | null | undefined): string | undefined {
  if (!email || typeof email !== 'string') return undefined;
  const trimmed = email.trim().toLowerCase();
  const at = trimmed.indexOf('@');
  if (at <= 1) return '***';
  return `${trimmed[0]}***${trimmed.slice(at)}`;
}

export function sanitizeErrorText(text: string): string {
  return text
    .replace(PEM_BLOCK_REGEX, '[REDACTED_PRIVATE_KEY]')
    .replace(BEARER_REGEX, 'Bearer [REDACTED_TOKEN]')
    .replace(/AIza[0-9A-Za-z\-_]{20,}/g, '[REDACTED_API_KEY]')
    .slice(0, 500);
}

function sanitizeMetaValue(key: string, value: unknown, depth = 0): unknown {
  if (SENSITIVE_KEY_PATTERN.test(key)) {
    return '[REDACTED]';
  }
  if (key.toLowerCase().includes('email') && typeof value === 'string') {
    return maskEmail(value);
  }
  if (value === null || value === undefined) {
    return value;
  }
  if (typeof value === 'string') {
    return sanitizeErrorText(value);
  }
  if (typeof value === 'number' || typeof value === 'boolean') {
    return value;
  }
  if (depth >= 3) {
    return '[TRUNCATED]';
  }
  if (Array.isArray(value)) {
    return value.slice(0, 20).map((item) => sanitizeMetaValue(key, item, depth + 1));
  }
  if (typeof value === 'object') {
    const out: Record<string, unknown> = {};
    for (const [k, v] of Object.entries(value as Record<string, unknown>)) {
      out[k] = sanitizeMetaValue(k, v, depth + 1);
    }
    return out;
  }
  return String(value);
}

export function extractSafeErrorDetails(err: unknown): {
  errorName: string;
  errorCode?: string;
  errorMessage: string;
} {
  if (err instanceof Error) {
    const code =
      'code' in err && (err as { code?: unknown }).code !== undefined
        ? String((err as { code: unknown }).code)
        : undefined;
    return {
      errorName: err.name || 'Error',
      ...(code ? { errorCode: sanitizeErrorText(code) } : {}),
      errorMessage: sanitizeErrorText(err.message || 'Unknown error'),
    };
  }
  if (err && typeof err === 'object') {
    const rec = err as Record<string, unknown>;
    return {
      errorName: typeof rec.name === 'string' ? rec.name : 'ObjectError',
      ...(rec.code !== undefined ? { errorCode: sanitizeErrorText(String(rec.code)) } : {}),
      errorMessage: sanitizeErrorText(
        typeof rec.message === 'string' ? rec.message : 'Unknown non-Error failure'
      ),
    };
  }
  return {
    errorName: typeof err,
    errorMessage: sanitizeErrorText(String(err || 'Unknown failure')),
  };
}

function writeLog(
  level: 'info' | 'warn' | 'error',
  event: string,
  meta?: Record<string, unknown>,
  err?: unknown
): void {
  const entry: Record<string, unknown> = {
    timestamp: new Date().toISOString(),
    level,
    service: 'janashakthi-signflow',
    event,
  };
  if (meta) {
    for (const [k, v] of Object.entries(meta)) {
      entry[k] = sanitizeMetaValue(k, v);
    }
  }
  if (err !== undefined) {
    entry.error = extractSafeErrorDetails(err);
  }
  const line = JSON.stringify(entry);
  if (level === 'error') {
    console.error(line);
  } else if (level === 'warn') {
    console.warn(line);
  } else {
    console.info(line);
  }
}

export function logServerInfo(event: string, meta?: Record<string, unknown>): void {
  writeLog('info', event, meta);
}

export function logServerWarn(event: string, meta?: Record<string, unknown>, err?: unknown): void {
  writeLog('warn', event, meta, err);
}

export function logServerError(event: string, err: unknown, meta?: Record<string, unknown>): void {
  writeLog('error', event, meta, err);
}
