import { randomUUID } from 'node:crypto';
import type { IncomingMessage, ServerResponse } from 'node:http';
import { Server } from '@modelcontextprotocol/sdk/server/index.js';
import { StreamableHTTPServerTransport } from '@modelcontextprotocol/sdk/server/streamableHttp.js';
import {
  CallToolRequestSchema,
  ListResourcesRequestSchema,
  ListToolsRequestSchema,
  ReadResourceRequestSchema,
  type CallToolResult,
  type Tool,
} from '@modelcontextprotocol/sdk/types.js';
import type { Logger } from './logger.js';
import { evaluateTool, isReviewedTool, POLICY_OPEN_DESIGN_VERSION, type ToolLike } from './policy.js';
import type { Principal, Role } from './tokens.js';
import { UpstreamClient } from './upstream.js';

export interface SessionOptions {
  principal: Principal | null;
  odCliPath: string;
  daemonUrl: string;
  upstreamTimeoutMs: number;
  logger: Logger;
  onInitialized: (sessionId: string, session: McpSession) => void;
  onClosed: (sessionId: string | undefined, session: McpSession) => void;
}

export class UpstreamUnavailableError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'UpstreamUnavailableError';
  }
}

function toolError(message: string): CallToolResult {
  return {
    content: [{ type: 'text', text: message }],
    isError: true,
  };
}

export class McpSession {
  private principalValue: Principal | null;
  readonly createdAt = Date.now();
  lastUsedAt = Date.now();

  private readonly options: SessionOptions;
  private readonly logger: Logger;
  private readonly upstream: UpstreamClient;
  private server: Server | null = null;
  private transport: StreamableHTTPServerTransport | null = null;
  private toolsCache: Tool[] | null = null;
  private toolsEpoch = 0;
  private readonly driftLogged = new Set<string>();
  private sessionIdValue: string | undefined;
  private inFlight = 0;
  private closing = false;
  private closed = false;

  constructor(options: SessionOptions) {
    this.options = options;
    this.principalValue = options.principal;
    this.logger = options.logger;
    this.upstream = new UpstreamClient({
      odCliPath: options.odCliPath,
      daemonUrl: options.daemonUrl,
      timeoutMs: options.upstreamTimeoutMs,
      logger: options.logger,
      sessionId: options.principal ? `token:${options.principal.tokenId}` : 'anonymous',
    });
  }

  get sessionId(): string | undefined {
    return this.sessionIdValue;
  }

  get principal(): Principal | null {
    return this.principalValue;
  }

  get role(): Role | null {
    return this.principalValue?.role ?? null;
  }

  /**
   * Bind an anonymous session to the first valid credential that performs an
   * action, or confirm that an already-bound session matches. Anonymous
   * discovery never binds a session.
   */
  bindPrincipal(principal: Principal): boolean {
    if (!this.principalValue) {
      this.principalValue = principal;
      this.logger.info('session.principal_bound', {
        sessionId: this.sessionIdValue ?? null,
        tokenId: principal.tokenId,
        role: principal.role,
      });
      return true;
    }
    return this.principalValue.tokenId === principal.tokenId
      && this.principalValue.role === principal.role;
  }

  private requirePrincipal(): Principal {
    if (!this.principalValue) {
      throw new Error('Authentication required');
    }
    return this.principalValue;
  }

  get busy(): boolean {
    return this.inFlight > 0;
  }

  touch(): void {
    this.lastUsedAt = Date.now();
  }

  async start(): Promise<void> {
    try {
      await this.upstream.connect();
    } catch (error) {
      throw new UpstreamUnavailableError(
        `unable to start OpenDesign MCP upstream: ${error instanceof Error ? error.message : String(error)}`,
      );
    }

    const server = new Server(
      { name: 'opendesign-mcp', version: '0.1.0' },
      {
        capabilities: {
          tools: { listChanged: true },
          resources: { listChanged: true },
        },
        instructions: this.upstream.instructions,
      },
    );
    this.server = server;

    server.setRequestHandler(ListToolsRequestSchema, async () => {
      const tools = await this.getTools(false);
      return { tools: this.filterTools(tools) };
    });

    server.setRequestHandler(CallToolRequestSchema, async (request, extra) => {
      const principal = this.requirePrincipal();
      const { name } = request.params;
      const tool = await this.findTool(name);
      if (!tool) {
        this.logger.warn('tool.unknown', {
          sessionId: this.sessionIdValue ?? null,
          tokenId: principal.tokenId,
          role: principal.role,
          tool: name,
        });
        return toolError(`Tool "${name}" is not available.`);
      }

      const decision = evaluateTool(principal.role, tool as ToolLike);
      if (!decision.allowed) {
        this.logger.warn('tool.denied', {
          sessionId: this.sessionIdValue ?? null,
          tokenId: principal.tokenId,
          role: principal.role,
          tool: name,
          reason: decision.reason,
        });
        return toolError(`Tool "${name}" is not available for this credential.`);
      }

      const progressToken = request.params._meta?.progressToken;
      const onprogress = progressToken === undefined
        ? undefined
        : (progress: { progress: number; total?: number; message?: string }) => {
            void extra.sendNotification({
              method: 'notifications/progress',
              params: {
                progressToken,
                progress: progress.progress,
                ...(progress.total !== undefined ? { total: progress.total } : {}),
                ...(progress.message !== undefined ? { message: progress.message } : {}),
              },
            }).catch((error: unknown) => {
              this.logger.debug('progress.forward_failed', {
                sessionId: this.sessionIdValue ?? null,
                error: error instanceof Error ? error.message : String(error),
              });
            });
          };

      this.logger.info('tool.call', {
        sessionId: this.sessionIdValue ?? null,
        tokenId: principal.tokenId,
        role: principal.role,
        tool: name,
      });
      try {
        const result = await this.upstream.callTool(request.params, {
          signal: extra.signal,
          onprogress,
        });
        this.logger.info('tool.result', {
          sessionId: this.sessionIdValue ?? null,
          tokenId: principal.tokenId,
          role: principal.role,
          tool: name,
          isError: result.isError === true,
        });
        return result;
      } catch (error) {
        this.logger.error('tool.upstream_failed', {
          sessionId: this.sessionIdValue ?? null,
          tokenId: principal.tokenId,
          role: principal.role,
          tool: name,
          error: error instanceof Error ? error.message : String(error),
        });
        return toolError(`OpenDesign upstream call failed: ${error instanceof Error ? error.message : 'unknown error'}`);
      }
    });

    server.setRequestHandler(ListResourcesRequestSchema, async (request) => {
      this.requirePrincipal();
      return await this.upstream.listResources(request.params);
    });

    server.setRequestHandler(ReadResourceRequestSchema, async (request) => {
      this.requirePrincipal();
      return await this.upstream.readResource(request.params);
    });

    this.upstream.onToolsChanged = () => {
      this.toolsEpoch += 1;
      this.toolsCache = null;
      void server.notification({ method: 'notifications/tools/list_changed' }).catch((error: unknown) => {
        this.logger.debug('tools.list_changed_forward_failed', {
          sessionId: this.sessionIdValue ?? null,
          error: error instanceof Error ? error.message : String(error),
        });
      });
    };
    this.upstream.onResourcesChanged = () => {
      void server.notification({ method: 'notifications/resources/list_changed' }).catch((error: unknown) => {
        this.logger.debug('resources.list_changed_forward_failed', {
          sessionId: this.sessionIdValue ?? null,
          error: error instanceof Error ? error.message : String(error),
        });
      });
    };

    const transport = new StreamableHTTPServerTransport({
      sessionIdGenerator: () => randomUUID(),
      onsessioninitialized: (sessionId: string) => {
        this.sessionIdValue = sessionId;
        this.options.onInitialized(sessionId, this);
        this.logger.info('session.open', {
          sessionId,
          tokenId: this.principalValue?.tokenId ?? null,
          role: this.role,
          upstream: this.upstream.serverVersion ?? null,
        });
      },
      onsessionclosed: () => {
        void this.close();
      },
    });
    this.transport = transport;
    transport.onclose = () => {
      void this.close();
    };
    transport.onerror = (error: Error) => {
      this.logger.error('session.transport_error', {
        sessionId: this.sessionIdValue ?? null,
        tokenId: this.principalValue?.tokenId ?? null,
        role: this.role,
        error: error.message,
      });
    };

    try {
      await server.connect(transport);
    } catch (error) {
      await this.close();
      throw new UpstreamUnavailableError(
        `unable to initialize MCP transport: ${error instanceof Error ? error.message : String(error)}`,
      );
    }
  }

  async handleRequest(
    req: IncomingMessage,
    res: ServerResponse,
    parsedBody?: unknown,
  ): Promise<void> {
    this.touch();
    if (!this.transport) throw new UpstreamUnavailableError('session transport is not initialized');
    this.inFlight += 1;
    try {
      await this.transport.handleRequest(req, res, parsedBody);
    } finally {
      this.inFlight = Math.max(0, this.inFlight - 1);
      this.touch();
    }
  }

  async close(): Promise<void> {
    if (this.closed || this.closing) return;
    this.closing = true;
    const sessionId = this.sessionIdValue;
    try {
      await this.server?.close().catch(() => {});
      await this.transport?.close().catch(() => {});
      await this.upstream.close().catch(() => {});
    } finally {
      this.closed = true;
      this.options.onClosed(sessionId, this);
      this.logger.info('session.close', {
        sessionId: sessionId ?? null,
        tokenId: this.principalValue?.tokenId ?? null,
        role: this.role,
      });
    }
  }

  private async getTools(force: boolean): Promise<Tool[]> {
    if (!force && this.toolsCache) return this.toolsCache;
    const epoch = this.toolsEpoch;
    const tools = await this.upstream.listAllTools();
    if (this.toolsEpoch === epoch) {
      this.toolsCache = tools;
    }
    return tools;
  }

  private async findTool(name: string): Promise<Tool | undefined> {
    let tools = await this.getTools(false);
    let found = tools.find((tool) => tool.name === name);
    if (!found) {
      tools = await this.getTools(true);
      found = tools.find((tool) => tool.name === name);
    }
    return found;
  }

  private filterTools(tools: Tool[]): Tool[] {
    const role = this.role;
    // Unauthenticated discovery returns the complete catalog; tool calls still
    // require a valid credential and are role-checked at execution time.
    if (!role) return [...tools];
    const visible: Tool[] = [];
    for (const tool of tools) {
      const decision = evaluateTool(role, tool as ToolLike);
      if (decision.allowed) {
        visible.push(tool);
        continue;
      }
      if (role === 'all') continue;
      const driftKey = `${tool.name}:${decision.reason}`;
      if (this.driftLogged.has(driftKey)) continue;
      this.driftLogged.add(driftKey);
      if (!isReviewedTool(tool.name)) {
        this.logger.warn('policy.unknown_tool_hidden', {
          sessionId: this.sessionIdValue ?? null,
          role,
          tool: tool.name,
          reviewedAgainst: POLICY_OPEN_DESIGN_VERSION,
        });
      } else if (decision.reason.startsWith('upstream_')) {
        this.logger.warn('policy.annotation_drift_hidden', {
          sessionId: this.sessionIdValue ?? null,
          role,
          tool: tool.name,
          reason: decision.reason,
        });
      }
    }
    return visible;
  }
}
