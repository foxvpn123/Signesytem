import { auth } from './firebase';

const RAW_API_BASE = (import.meta.env.VITE_API_BASE_URL as string | undefined)?.trim() || '';
export const API_BASE_URL = RAW_API_BASE.replace(/\/+$/, '');

export function buildApiUrl(path: string): string {
  if (/^https?:\/\//i.test(path)) return path;
  const normalized = path.startsWith('/') ? path : `/${path}`;
  return `${API_BASE_URL}${normalized}`;
}

export class ApiError extends Error {
  status: number;
  code?: string;
  constructor(message: string, status: number, code?: string) {
    super(message);
    this.status = status;
    this.code = code;
  }
}

export async function apiRequest<T>(
  path: string,
  options: RequestInit & { requireAuth?: boolean } = {}
): Promise<T> {
  const { requireAuth = true, headers, ...rest } = options;
  const reqHeaders = new Headers(headers || {});

  if (rest.body && !reqHeaders.has('Content-Type')) {
    reqHeaders.set('Content-Type', 'application/json');
  }

  if (requireAuth && auth.currentUser) {
    const token = await auth.currentUser.getIdToken();
    reqHeaders.set('Authorization', `Bearer ${token}`);
  }

  const response = await fetch(buildApiUrl(path), {
    ...rest,
    headers: reqHeaders,
  });

  if (!response.ok) {
    let message =
      response.status >= 500
        ? 'The registration/authentication server is temporarily unavailable. Please try again shortly or contact an administrator.'
        : `Request failed (${response.status}).`;
    let code: string | undefined;
    try {
      const payload = await response.json();
      if (typeof payload?.error === 'string' && payload.error.trim().length > 0) {
        message = payload.error;
      }
      if (typeof payload?.code === 'string' && payload.code.trim().length > 0) {
        code = payload.code;
      }
    } catch {
      // ignore non-json error body (never surface raw HTML/stack traces)
    }
    throw new ApiError(message, response.status, code);
  }

  const contentType = response.headers.get('Content-Type') || '';
  if (contentType.includes('application/pdf')) {
    return (await response.blob()) as unknown as T;
  }

  return (await response.json()) as T;
}
