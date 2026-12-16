import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StdioClientTransport } from '@modelcontextprotocol/sdk/client/stdio.js';
import {
  ResourceListChangedNotificationSchema,
  ToolListChangedNotificationSchema,
  type CallToolRequest,
  type CallToolResult,
  type ListResourcesRequest,
  type ListResourcesResult,
  type ReadResourceRequest,
  type ReadResourceResult,
  type Tool,
} from '@modelcontextprotocol/sdk/types.js';
import type { Logger } from './logger.js';

export interface UpstreamOptions {
  odCliPath: string;
  daemonUrl: string;
  timeoutMs: number;
  logger: Logger;
  sessionId: string;
}

export interface UpstreamCallOptions {
  signal?: AbortSignal;
  onprogress?: (progress: { progress: number; total?: number; message?: string }) => void;
}

function childEnvironment(): Record<string, string> {
  const env: Record<string, string> = {};
  for (const key of ['PATH', 'LANG', 'LC_ALL', 'TZ']) {
    const value = process.env[key];
    if (value) env[key] = value;
  }
  env.HOME = process.env.OD_MCP_CHILD_HOME || '/tmp';
  env.TMPDIR = process.env.OD_MCP_CHILD_TMPDIR || '/tmp';
  env.NODE_ENV = process.env.NODE_ENV || 'production';
  return env;
}

export class UpstreamClient {
  private readonly client = new Client(
    { name: 'opendesign-mcp-sidecar', version: '0.1.0' },
    { capabilities: {} },
  );
  private readonly transport: StdioClientTransport;
  private readonly options: UpstreamOptions;
  private closed = false;
  onToolsChanged?: () => void;
  onResourcesChanged?: () => void;

  constructor(options: UpstreamOptions) {
    this.options = options;
    this.transport = new StdioClientTransport({
      command: process.execPath,
      args: [options.odCliPath, 'mcp', '--daemon-url', options.daemonUrl],
      env: childEnvironment(),
      cwd: process.env.OD_MCP_CHILD_CWD || '/tmp',
      stderr: 'pipe',
    });
  }

  async connect(): Promise<void> {
    this.client.setNotificationHandler(ToolListChangedNotificationSchema, () => {
      this.onToolsChanged?.();
    });
    this.client.setNotificationHandler(ResourceListChangedNotificationSchema, () => {
      this.onResourcesChanged?.();
    });

    const stderr = this.transport.stderr;
    stderr?.on('data', (chunk: Buffer | string) => {
      const line = String(chunk).trim().slice(0, 1000);
      if (line) {
        this.options.logger.warn('upstream.stderr', {
          sessionId: this.options.sessionId,
          line,
        });
      }
    });

    let timer: NodeJS.Timeout | undefined;
    try {
      await Promise.race([
        this.client.connect(this.transport),
        new Promise<never>((_, reject) => {
          timer = setTimeout(() => {
            reject(new Error(`timed out connecting to upstream after ${this.options.timeoutMs}ms`));
          }, this.options.timeoutMs);
          timer.unref?.();
        }),
      ]);
    } catch (error) {
      await this.close().catch(() => {});
      throw error;
    } finally {
      if (timer) clearTimeout(timer);
    }
  }

  get instructions(): string | undefined {
    return this.client.getInstructions();
  }

  get serverVersion(): { name: string; version: string } | undefined {
    const version = this.client.getServerVersion();
    return version ? { name: version.name, version: version.version } : undefined;
  }

  async listAllTools(): Promise<Tool[]> {
    if (this.closed) throw new Error('upstream is closed');
    const tools: Tool[] = [];
    let cursor: string | undefined;
    const seenCursors = new Set<string>();
    for (;;) {
      const result = await this.client.listTools(
        cursor === undefined ? undefined : { cursor },
        { timeout: this.options.timeoutMs },
      );
      tools.push(...(result.tools as Tool[]));
      const next = result.nextCursor;
      if (!next) break;
      if (seenCursors.has(next)) {
        throw new Error('upstream returned a repeated tools/list cursor');
      }
      seenCursors.add(next);
      cursor = next;
    }
    return tools;
  }

  async callTool(
    params: CallToolRequest['params'],
    options: UpstreamCallOptions = {},
  ): Promise<CallToolResult> {
    if (this.closed) throw new Error('upstream is closed');
    return await this.client.callTool(params, undefined, {
      signal: options.signal,
      onprogress: options.onprogress,
    }) as CallToolResult;
  }

  async listResources(
    params?: ListResourcesRequest['params'],
  ): Promise<ListResourcesResult> {
    if (this.closed) throw new Error('upstream is closed');
    return await this.client.listResources(params, { timeout: this.options.timeoutMs });
  }

  async readResource(params: ReadResourceRequest['params']): Promise<ReadResourceResult> {
    if (this.closed) throw new Error('upstream is closed');
    return await this.client.readResource(params, { timeout: this.options.timeoutMs });
  }

  async close(): Promise<void> {
    if (this.closed) return;
    this.closed = true;
    try {
      await this.client.close();
    } finally {
      await this.transport.close().catch(() => {});
    }
  }
}
