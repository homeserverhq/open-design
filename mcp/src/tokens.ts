import { createHash, timingSafeEqual } from 'node:crypto';
import { readFileSync } from 'node:fs';
import type { Logger } from './logger.js';

export const ROLES = ['readonly', 'safewrite', 'all'] as const;
export type Role = (typeof ROLES)[number];

export interface Principal {
  tokenId: string;
  role: Role;
}

interface TokenRecord extends Principal {
  sha256: string;
  expiresAtMs: number | null;
  disabled: boolean;
}

interface TokenFile {
  tokens?: unknown;
}

export class TokenConfigError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'TokenConfigError';
  }
}

function isRole(value: unknown): value is Role {
  return typeof value === 'string' && (ROLES as readonly string[]).includes(value);
}

function parseExpiry(value: unknown, index: number): number | null {
  if (value === undefined || value === null || value === '') return null;
  if (typeof value !== 'string') {
    throw new TokenConfigError(`tokens[${index}].expiresAt must be an ISO-8601 string`);
  }
  const parsed = Date.parse(value);
  if (!Number.isFinite(parsed)) {
    throw new TokenConfigError(`tokens[${index}].expiresAt must be a valid ISO-8601 date`);
  }
  return parsed;
}

function parseTokenFile(raw: string): TokenRecord[] {
  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch {
    throw new TokenConfigError('token file must contain valid JSON');
  }
  if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
    throw new TokenConfigError('token file must be a JSON object with a tokens array');
  }
  const file = parsed as TokenFile;
  if (!Array.isArray(file.tokens)) {
    throw new TokenConfigError('token file must contain a tokens array');
  }

  const records: TokenRecord[] = [];
  const ids = new Set<string>();
  for (let index = 0; index < file.tokens.length; index += 1) {
    const item = file.tokens[index];
    if (!item || typeof item !== 'object' || Array.isArray(item)) {
      throw new TokenConfigError(`tokens[${index}] must be an object`);
    }
    const entry = item as Record<string, unknown>;
    const id = typeof entry.id === 'string' ? entry.id.trim() : '';
    if (!/^[A-Za-z0-9][A-Za-z0-9._-]{0,63}$/.test(id)) {
      throw new TokenConfigError(
        `tokens[${index}].id must be 1-64 characters of letters, digits, dot, underscore, or hyphen`,
      );
    }
    if (ids.has(id)) {
      throw new TokenConfigError(`duplicate token id: ${id}`);
    }
    ids.add(id);
    if (!isRole(entry.role)) {
      throw new TokenConfigError(`tokens[${index}].role must be one of ${ROLES.join(', ')}`);
    }
    const sha256 = typeof entry.sha256 === 'string' ? entry.sha256.trim().toLowerCase() : '';
    if (!/^[a-f0-9]{64}$/.test(sha256)) {
      throw new TokenConfigError(`tokens[${index}].sha256 must be a 64-character hex digest`);
    }
    if (entry.disabled !== undefined && typeof entry.disabled !== 'boolean') {
      throw new TokenConfigError(`tokens[${index}].disabled must be a boolean`);
    }
    records.push({
      tokenId: id,
      role: entry.role,
      sha256,
      expiresAtMs: parseExpiry(entry.expiresAt, index),
      disabled: entry.disabled === true,
    });
  }
  return records;
}

function isActive(record: TokenRecord, now: number): boolean {
  return !record.disabled && (record.expiresAtMs === null || record.expiresAtMs > now);
}

function fingerprint(record: TokenRecord): string {
  return `${record.tokenId}\u0000${record.role}\u0000${record.sha256}`;
}

export class TokenStore {
  private records: TokenRecord[] = [];
  private readonly filePath: string;
  private readonly logger: Logger;

  constructor(filePath: string, logger: Logger) {
    this.filePath = filePath;
    this.logger = logger;
    this.loadInitial();
  }

  private readValidated(): TokenRecord[] {
    let raw: string;
    try {
      raw = readFileSync(this.filePath, 'utf8');
    } catch (error) {
      const detail = error instanceof Error ? error.message : String(error);
      throw new TokenConfigError(`unable to read token file ${this.filePath}: ${detail}`);
    }
    const records = parseTokenFile(raw);
    const now = Date.now();
    for (const role of ROLES) {
      if (!records.some((record) => record.role === role && isActive(record, now))) {
        throw new TokenConfigError(`token file must contain at least one active token for role ${role}`);
      }
    }
    return records;
  }

  private loadInitial(): void {
    this.records = this.readValidated();
    const counts = this.roleCounts();
    this.logger.info('tokens.loaded', {
      file: this.filePath,
      readonly: counts.readonly,
      safewrite: counts.safewrite,
      all: counts.all,
    });
  }

  /**
   * Reload the token file. Invalid files leave the previous configuration in
   * place. Returns the identities whose credentials were removed or rotated,
   * so the HTTP layer can close their sessions.
   */
  reload(): Principal[] {
    let nextRecords: TokenRecord[];
    try {
      nextRecords = this.readValidated();
    } catch (error) {
      this.logger.error('tokens.reload_failed', {
        error: error instanceof Error ? error.message : String(error),
      });
      throw error;
    }
    const now = Date.now();
    const nextActive = new Set(
      nextRecords.filter((record) => isActive(record, now)).map(fingerprint),
    );
    const revoked = this.records
      .filter((record) => isActive(record, now) && !nextActive.has(fingerprint(record)))
      .map((record) => ({ tokenId: record.tokenId, role: record.role }));
    this.records = nextRecords;
    this.logger.info('tokens.reloaded', {
      revoked: revoked.length,
      readonly: nextRecords.filter((r) => r.role === 'readonly' && isActive(r, now)).length,
      safewrite: nextRecords.filter((r) => r.role === 'safewrite' && isActive(r, now)).length,
      all: nextRecords.filter((r) => r.role === 'all' && isActive(r, now)).length,
    });
    return revoked;
  }

  validate(bearerToken: string): Principal | null {
    if (!bearerToken) return null;
    const digest = createHash('sha256').update(bearerToken, 'utf8').digest();
    const now = Date.now();
    let match: TokenRecord | null = null;
    for (const record of this.records) {
      const expected = Buffer.from(record.sha256, 'hex');
      const equal = expected.length === digest.length && timingSafeEqual(expected, digest);
      if (equal && isActive(record, now)) {
        match = record;
      }
    }
    return match ? { tokenId: match.tokenId, role: match.role } : null;
  }

  hasPrincipal(principal: Principal): boolean {
    const now = Date.now();
    return this.records.some(
      (record) =>
        record.tokenId === principal.tokenId
        && record.role === principal.role
        && isActive(record, now),
    );
  }

  roleCounts(): Record<Role, number> {
    const counts: Record<Role, number> = { readonly: 0, safewrite: 0, all: 0 };
    const now = Date.now();
    for (const record of this.records) {
      if (isActive(record, now)) counts[record.role] += 1;
    }
    return counts;
  }
}
