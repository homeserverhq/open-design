import express, { type NextFunction, type Request, type Response } from 'express';
import type { Server } from 'node:http';
import type { SidecarConfig } from './config.js';
import type { Logger } from './logger.js';
import { McpSession, UpstreamUnavailableError } from './session.js';
import type { Principal, TokenStore } from './tokens.js';

export interface AppDependencies {
  config: SidecarConfig;
  tokenStore: TokenStore;
  logger: Logger;
  fetchImpl?: typeof fetch;
}

const SESSION_HEADER = 'mcp-session-id';

/**
 * MCP requests that only discover the server/tool catalog. They may be served
 * anonymously; every action request still requires a valid bearer token.
 */
const DISCOVERY_METHODS = new Set([
  'initialize',
  'notifications/initialized',
  'ping',
  'tools/list',
]);

function requestRequiresAuth(req: Request): boolean {
  if (req.method !== 'POST') return false;
  const messages: unknown[] = Array.isArray(req.body) ? req.body : [req.body];
  return messages.some((message) => {
    if (!message || typeof message !== 'object') return true;
    const method = (message as { method?: unknown }).method;
    return typeof method !== 'string' || !DISCOVERY_METHODS.has(method);
  });
}

function bearerToken(header: string | undefined): string | null {
  if (!header) return null;
  const match = /^Bearer[\t ]+(\S+)[\t ]*$/i.exec(header);
  return match?.[1] ?? null;
}

function jsonRpcError(message: string, code = -32000): { jsonrpc: '2.0'; error: { code: number; message: string }; id: null } {
  return { jsonrpc: '2.0', error: { code, message }, id: null };
}

export class SessionManager {
  private readonly sessions = new Map<string, McpSession>();
  private readonly pending = new Set<McpSession>();
  private sweepTimer: NodeJS.Timeout | null = null;

  constructor(
    private readonly config: SidecarConfig,
    private readonly tokenStore: TokenStore,
    private readonly logger: Logger,
  ) {}

  start(): void {
    if (this.sweepTimer) return;
    const interval = Math.max(1000, Math.min(this.config.sessionIdleMs, 60_000));
    this.sweepTimer = setInterval(() => {
      void this.sweepIdle();
    }, interval);
    this.sweepTimer.unref?.();
  }

  async stop(): Promise<void> {
    if (this.sweepTimer) {
      clearInterval(this.sweepTimer);
      this.sweepTimer = null;
    }
    await this.closeAll();
  }

  get size(): number {
    return this.sessions.size;
  }

  get(sessionId: string): McpSession | undefined {
    return this.sessions.get(sessionId);
  }

  canCreateSession(): boolean {
    return this.sessions.size + this.pending.size < this.config.maxSessions;
  }

  async createSession(principal: Principal | null): Promise<McpSession> {
    if (!this.canCreateSession()) {
      throw new SessionCapacityError('MCP session capacity reached');
    }
    const session = new McpSession({
      principal,
      odCliPath: this.config.odCliPath,
      daemonUrl: this.config.daemonUrl,
      upstreamTimeoutMs: this.config.upstreamTimeoutMs,
      logger: this.logger,
      onInitialized: (sessionId, initialized) => {
        this.pending.delete(initialized);
        this.sessions.set(sessionId, initialized);
      },
      onClosed: (sessionId, closed) => {
        this.pending.delete(closed);
        if (sessionId && this.sessions.get(sessionId) === closed) {
          this.sessions.delete(sessionId);
        }
      },
    });
    this.pending.add(session);
    try {
      await session.start();
      return session;
    } catch (error) {
      this.pending.delete(session);
      await session.close().catch(() => {});
      throw error;
    }
  }

  async closeSession(sessionId: string): Promise<void> {
    const session = this.sessions.get(sessionId);
    if (!session) return;
    await session.close();
    if (this.sessions.get(sessionId) === session) {
      this.sessions.delete(sessionId);
    }
  }

  async closeRevoked(revoked: Principal[]): Promise<void> {
    if (revoked.length === 0) return;
    const revokedKeys = new Set(revoked.map((principal) => `${principal.tokenId}\u0000${principal.role}`));
    const targets = [...this.sessions.values(), ...this.pending].filter((session) => {
      const principal = session.principal;
      return principal !== null
        && revokedKeys.has(`${principal.tokenId}\u0000${principal.role}`);
    });
    await Promise.allSettled(targets.map((session) => session.close()));
  }

  async closeAll(): Promise<void> {
    const targets = [...this.sessions.values(), ...this.pending];
    await Promise.allSettled(targets.map((session) => session.close()));
    this.sessions.clear();
    this.pending.clear();
  }

  private async sweepIdle(): Promise<void> {
    const cutoff = Date.now() - this.config.sessionIdleMs;
    const idle = [...this.sessions.values()].filter(
      (session) => !session.busy && session.lastUsedAt < cutoff,
    );
    if (idle.length === 0) return;
    this.logger.info('sessions.idle_sweep', { count: idle.length });
    await Promise.allSettled(idle.map((session) => session.close()));
  }
}

export class SessionCapacityError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'SessionCapacityError';
  }
}

export interface StartedApp {
  app: express.Express;
  sessions: SessionManager;
  close(): Promise<void>;
}

export function createApp(deps: AppDependencies): StartedApp {
  const { config, tokenStore, logger } = deps;
  const fetchImpl = deps.fetchImpl ?? fetch;
  const sessions = new SessionManager(config, tokenStore, logger);
  sessions.start();

  const app = express();
  app.disable('x-powered-by');

  app.get('/healthz', (_req, res) => {
    res.status(200).json({ status: 'ok' });
  });

  app.get('/readyz', async (_req, res) => {
    const counts = tokenStore.roleCounts();
    const tokensReady = counts.readonly > 0 && counts.safewrite > 0 && counts.all > 0;
    let daemonReachable = false;
    try {
      const response = await fetchImpl(`${config.daemonUrl}/api/health`, {
        signal: AbortSignal.timeout(1500),
      });
      daemonReachable = response.ok;
    } catch {
      daemonReachable = false;
    }
    const ready = tokensReady && daemonReachable;
    res.status(ready ? 200 : 503).json({
      status: ready ? 'ready' : 'not_ready',
      tokensConfigured: {
        readonly: counts.readonly > 0,
        safewrite: counts.safewrite > 0,
        all: counts.all > 0,
      },
      daemonReachable,
    });
  });

  // Parse the JSON-RPC body before authorizing so discovery methods can be
  // distinguished from action methods. Malformed JSON still fails with 400.
  app.use('/mcp', express.json({ limit: config.maxBodyBytes }));

  // Discovery (initialize/ping/tools/list) works anonymously. Actions require
  // a valid bearer token; an invalid token is treated as anonymous for
  // discovery so passthrough indexers can still enumerate the catalog.
  app.use('/mcp', (req: Request, res: Response, next: NextFunction) => {
    const rawToken = bearerToken(req.headers.authorization);
    const principal = rawToken ? tokenStore.validate(rawToken) : null;
    if (requestRequiresAuth(req) && !principal) {
      if (rawToken) {
        logger.warn('auth.fail', { reason: 'invalid_token', method: req.method });
        res.setHeader('WWW-Authenticate', 'Bearer realm="opendesign-mcp", error="invalid_token"');
        res.status(401).json(jsonRpcError('Invalid or expired token'));
      } else {
        logger.warn('auth.fail', { reason: 'missing_bearer', method: req.method });
        res.setHeader('WWW-Authenticate', 'Bearer realm="opendesign-mcp"');
        res.status(401).json(jsonRpcError('Authentication required'));
      }
      return;
    }
    if (!principal && rawToken) {
      logger.debug('auth.ignored', { reason: 'invalid_token', method: req.method });
    }
    res.locals.principal = principal;
    next();
  });

  const principalFor = (res: Response): Principal | null =>
    (res.locals.principal as Principal | null | undefined) ?? null;

  const requireExistingSession = (req: Request, res: Response): McpSession | null => {
    const sessionId = req.headers[SESSION_HEADER];
    if (typeof sessionId !== 'string' || !sessionId) {
      res.status(400).json(jsonRpcError('Mcp-Session-Id header is required', -32600));
      return null;
    }
    const session = sessions.get(sessionId);
    if (!session) {
      res.status(404).json(jsonRpcError('MCP session not found', -32001));
      return null;
    }
    const principal = principalFor(res);
    if (principal) {
      if (!session.bindPrincipal(principal)) {
        logger.warn('session.principal_mismatch', {
          sessionId,
          tokenId: principal.tokenId,
          role: principal.role,
        });
        res.status(403).json(jsonRpcError('MCP session belongs to a different credential', -32001));
        return null;
      }
    } else if (session.principal && req.method !== 'POST') {
      res.setHeader('WWW-Authenticate', 'Bearer realm="opendesign-mcp"');
      res.status(401).json(jsonRpcError('Authentication required'));
      return null;
    }
    return session;
  };

  app.post('/mcp', async (req: Request, res: Response, next: NextFunction) => {
    try {
      const headerSessionId = req.headers[SESSION_HEADER];
      if (typeof headerSessionId === 'string' && headerSessionId) {
        const session = requireExistingSession(req, res);
        if (!session) return;
        await session.handleRequest(req, res, req.body);
        return;
      }

      const principal = principalFor(res);
      let session: McpSession;
      try {
        session = await sessions.createSession(principal);
      } catch (error) {
        if (error instanceof SessionCapacityError) {
          res.status(503).json(jsonRpcError(error.message));
          return;
        }
        if (error instanceof UpstreamUnavailableError) {
          logger.error('session.upstream_unavailable', {
            tokenId: principal?.tokenId ?? null,
            role: principal?.role ?? null,
            error: error.message,
          });
          res.status(503).json(jsonRpcError('OpenDesign MCP upstream is unavailable'));
          return;
        }
        throw error;
      }

      try {
        await session.handleRequest(req, res, req.body);
      } finally {
        // An uninitialized transport has no session to clean up asynchronously.
        if (!session.sessionId) {
          await session.close().catch(() => {});
        }
      }
    } catch (error) {
      next(error);
    }
  });

  app.get('/mcp', async (req: Request, res: Response, next: NextFunction) => {
    try {
      const session = requireExistingSession(req, res);
      if (!session) return;
      await session.handleRequest(req, res);
    } catch (error) {
      next(error);
    }
  });

  app.delete('/mcp', async (req: Request, res: Response, next: NextFunction) => {
    try {
      const session = requireExistingSession(req, res);
      if (!session) return;
      try {
        await session.handleRequest(req, res);
      } finally {
        await session.close().catch(() => {});
      }
    } catch (error) {
      next(error);
    }
  });

  app.use((_req: Request, res: Response) => {
    res.status(404).json({ error: 'Not found' });
  });

  app.use((error: unknown, _req: Request, res: Response, _next: NextFunction) => {
    if (res.headersSent) return;
    const status = typeof (error as { status?: unknown })?.status === 'number'
      ? (error as { status: number }).status
      : 500;
    if (status === 400 || status === 413) {
      res.status(status).json(jsonRpcError(
        status === 413 ? 'Request body too large' : 'Invalid JSON request body',
        status === 413 ? -32002 : -32700,
      ));
      return;
    }
    logger.error('http.error', {
      error: error instanceof Error ? error.message : String(error),
    });
    res.status(500).json(jsonRpcError('Internal server error'));
  });

  return {
    app,
    sessions,
    close: async () => {
      await sessions.stop();
    },
  };
}

export function listen(app: express.Express, host: string, port: number): Promise<Server> {
  return new Promise((resolve, reject) => {
    const server = app.listen(port, host, () => resolve(server));
    server.on('error', reject);
  });
}
