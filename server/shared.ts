import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';

export interface SignatureBoxConfig {
  normX: number;
  normY: number;
  normWidth: number;
  normHeight: number;
}

export function getStorageRoot(): string {
  return process.env.SIGNFLOW_STORAGE_DIR
    ? path.resolve(process.env.SIGNFLOW_STORAGE_DIR)
    : path.resolve(process.cwd(), 'storage');
}

export function getPrivateDir(subDir: 'templates' | 'signatures' | 'generated'): string {
  const dir = path.join(getStorageRoot(), 'private', subDir);
  fs.mkdirSync(dir, { recursive: true });
  return dir;
}

export interface PdfTemplateRecord {
  template_id: string;
  name: string;
  version: number;
  file_path: string;
  checksum_sha256: string;
  page_width: number;
  page_height: number;
  rotation: number;
  principal_box_json: string;
  spouse_box_json: string;
  is_active: number;
  updated_by: string | null;
  created_at: string;
}

export interface SystemSettingsRecord {
  setting_id: string;
  production_signing_enabled: number;
  token_expiry_hours: number;
  data_retention_days: number;
  agent_code_patterns_json: string;
  require_admin_mfa_notice: number;
  updated_by: string | null;
  updated_at: string;
}

export const DEFAULT_AGENT_CODE_PATTERNS = [
  '^AGL/[A-Z]/[0-9]{3,8}$',
  '^AGL/[A-Z0-9]{1,6}(/[0-9]{2,8})?$',
  '^JLI/[A-Z0-9]{2,8}/[0-9]{2,8}$',
  '^[A-Z]{2,6}/[A-Z0-9]{1,6}(/[A-Z0-9]{1,8})?$',
];

export const DEFAULT_PRINCIPAL_BOX: SignatureBoxConfig = {
  normX: 0.1274,
  normY: 0.794,
  normWidth: 0.2371,
  normHeight: 0.048,
};

export const DEFAULT_SPOUSE_BOX: SignatureBoxConfig = {
  normX: 0.6895,
  normY: 0.794,
  normWidth: 0.1927,
  normHeight: 0.048,
};

export function sha256Buffer(buf: Buffer): string {
  return crypto.createHash('sha256').update(buf).digest('hex');
}

export function sha256Text(val: string): string {
  return crypto.createHash('sha256').update(val, 'utf8').digest('hex');
}

export function normalizeAgentCode(raw: string): string {
  return raw.trim().toUpperCase().replace(/\s+/g, '');
}

export function validateAgentCodeAgainstRules(code: string, patternsJson: string): boolean {
  const normalized = normalizeAgentCode(code);
  if (normalized.length < 3 || normalized.length > 40) return false;
  let patterns: string[] = DEFAULT_AGENT_CODE_PATTERNS;
  try {
    const parsed = JSON.parse(patternsJson);
    if (Array.isArray(parsed) && parsed.length > 0) {
      patterns = parsed.filter((p): p is string => typeof p === 'string');
    }
  } catch {
    patterns = DEFAULT_AGENT_CODE_PATTERNS;
  }
  return patterns.some((pattern) => {
    try {
      return new RegExp(pattern).test(normalized);
    } catch {
      return false;
    }
  });
}
