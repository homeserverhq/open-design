export interface SidecarConfig {
  host: string;
  port: number;
  daemonUrl: string;
  odCliPath: string;
  tokensFile: string;
  sessionIdleMs: number;
  maxSessions: number;
  maxBodyBytes: number;
  upstreamTimeoutMs: number;
  logLevel: LogLevel;
}

export type LogLevel = 'debug' | 'info' | 'warn' | 'error';

const DEFAULT_HOST = '0.0.0.0';
const DEFAULT_PORT = 7457;
const DEFAULT_DAEMON_URL = 'http://127.0.0.1:7456';
const DEFAULT_OD_CLI_PATH = '/app/apps/daemon/dist/cli.js';
const DEFAULT_TOKENS_FILE = '/run/secrets/opendesign-mcp-tokens.json';
const DEFAULT_SESSION_IDLE_MS = 30 * 60 * 1000;
const DEFAULT_MAX_SESSIONS = 64;
const DEFAULT_MAX_BODY_BYTES = 16 * 1024 * 1024;
const DEFAULT_UPSTREAM_TIMEOUT_MS = 30_000;

export class ConfigError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'ConfigError';
  }
}

function readPositiveInt(
  env: NodeJS.ProcessEnv,
  name: string,
  fallback: number,
): number {
  const raw = env[name]?.trim();
  if (!raw) return fallback;
  if (!/^\d+$/.test(raw)) {
    throw new ConfigError(`${name} must be a positive integer`);
  }
  const value = Number(raw);
  if (!Number.isSafeInteger(value) || value <= 0) {
    throw new ConfigError(`${name} must be a positive integer`);
  }
  return value;
}

function readLogLevel(env: NodeJS.ProcessEnv): LogLevel {
  const raw = (env.OD_MCP_LOG_LEVEL ?? 'info').trim().toLowerCase();
  if (raw === 'debug' || raw === 'info' || raw === 'warn' || raw === 'error') {
    return raw;
  }
  throw new ConfigError('OD_MCP_LOG_LEVEL must be one of debug, info, warn, error');
}

function readHttpUrl(env: NodeJS.ProcessEnv, name: string, fallback: string): string {
  const raw = (env[name] ?? fallback).trim().replace(/\/+$/, '');
  let parsed: URL;
  try {
    parsed = new URL(raw);
  } catch {
    throw new ConfigError(`${name} must be an absolute HTTP(S) URL`);
  }
  if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') {
    throw new ConfigError(`${name} must use http:// or https://`);
  }
  return raw;
}

export function loadConfig(env: NodeJS.ProcessEnv = process.env): SidecarConfig {
  const host = (env.MCP_HOST ?? DEFAULT_HOST).trim();
  if (!host) throw new ConfigError('MCP_HOST must not be empty');

  return {
    host,
    port: readPositiveInt(env, 'MCP_PORT', DEFAULT_PORT),
    daemonUrl: readHttpUrl(env, 'OD_DAEMON_URL', DEFAULT_DAEMON_URL),
    odCliPath: (env.OD_CLI_PATH ?? DEFAULT_OD_CLI_PATH).trim(),
    tokensFile: (env.OD_MCP_TOKENS_FILE ?? DEFAULT_TOKENS_FILE).trim(),
    sessionIdleMs: readPositiveInt(env, 'OD_MCP_SESSION_IDLE_MS', DEFAULT_SESSION_IDLE_MS),
    maxSessions: readPositiveInt(env, 'OD_MCP_MAX_SESSIONS', DEFAULT_MAX_SESSIONS),
    maxBodyBytes: readPositiveInt(env, 'OD_MCP_MAX_BODY_BYTES', DEFAULT_MAX_BODY_BYTES),
    upstreamTimeoutMs: readPositiveInt(
      env,
      'OD_MCP_UPSTREAM_TIMEOUT_MS',
      DEFAULT_UPSTREAM_TIMEOUT_MS,
    ),
    logLevel: readLogLevel(env),
  };
}
