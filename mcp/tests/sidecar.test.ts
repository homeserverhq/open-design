import { createHash, randomBytes, randomUUID } from 'node:crypto';
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { AddressInfo } from 'node:net';
import { fileURLToPath } from 'node:url';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StreamableHTTPClientTransport } from '@modelcontextprotocol/sdk/client/streamableHttp.js';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import type { SidecarConfig } from '../src/config.js';
import { createLogger } from '../src/logger.js';
import { createApp, listen, type StartedApp } from '../src/server.js';
import { TokenStore, type Role } from '../src/tokens.js';

const mockOdCli = fileURLToPath(new URL('./fixtures/mock-od-mcp.mjs', import.meta.url));

type TokenSpec = { id: string; role: Role; token: string; expiresAt?: string };

function sha256(value: string): string {
  return createHash('sha256').update(value, 'utf8').digest('hex');
}

interface Harness {
  dir: string;
  tokenFile: string;
  tokens: Record<Role, string>;
  tokenSpecs: TokenSpec[];
  tokenStore: TokenStore;
  config: SidecarConfig;
  started: StartedApp;
  server: Awaited<ReturnType<typeof listen>>;
  port: number;
  clients: Client[];
  url: string;
}

const harnesses: Harness[] = [];

async function createHarness(overrides: Partial<SidecarConfig> = {}): Promise<Harness> {
  const dir = await mkdtemp(join(tmpdir(), 'opendesign-mcp-test-'));
  const tokenFile = join(dir, 'tokens.json');
  const tokenSpecs: TokenSpec[] = (['readonly', 'safewrite', 'all'] as Role[]).map((role) => ({
    id: `test-${role}`,
    role,
    token: `${role}-${randomBytes(16).toString('hex')}`,
  }));
  await writeFile(tokenFile, JSON.stringify({
    tokens: tokenSpecs.map((spec) => ({
      id: spec.id,
      role: spec.role,
      sha256: sha256(spec.token),
      ...(spec.expiresAt ? { expiresAt: spec.expiresAt } : {}),
    })),
  }));
  const config: SidecarConfig = {
    host: '127.0.0.1',
    port: 0,
    daemonUrl: 'http://127.0.0.1:1',
    odCliPath: mockOdCli,
    tokensFile: tokenFile,
    sessionIdleMs: 60_000,
    maxSessions: 10,
    maxBodyBytes: 1024 * 1024,
    upstreamTimeoutMs: 10_000,
    logLevel: 'error',
    ...overrides,
  };
  const logger = createLogger(config.logLevel);
  const tokenStore = new TokenStore(tokenFile, logger);
  const started = createApp({ config, tokenStore, logger });
  const server = await listen(started.app, '127.0.0.1', 0);
  const port = (server.address() as AddressInfo).port;
  const tokens = Object.fromEntries(tokenSpecs.map((spec) => [spec.role, spec.token])) as Record<Role, string>;
  const harness: Harness = {
    dir,
    tokenFile,
    tokens,
    tokenSpecs,
    tokenStore,
    config,
    started,
    server,
    port,
    clients: [],
    url: `http://127.0.0.1:${port}/mcp`,
  };
  harnesses.push(harness);
  return harness;
}

async function connectClient(harness: Harness, token: string): Promise<{
  client: Client;
  transport: StreamableHTTPClientTransport;
}> {
  const transport = new StreamableHTTPClientTransport(new URL(harness.url), {
    requestInit: { headers: { Authorization: `Bearer ${token}` } },
  });
  const client = new Client({ name: 'sidecar-test-client', version: '1.0.0' });
  await client.connect(transport);
  harness.clients.push(client);
  return { client, transport };
}

function textOf(result: Awaited<ReturnType<Client['callTool']>>): string {
  return result.content
    .filter((item): item is { type: 'text'; text: string } => item.type === 'text')
    .map((item) => item.text)
    .join('\n');
}

beforeEach(() => {
  harnesses.length = 0;
});

afterEach(async () => {
  for (const harness of harnesses) {
    await Promise.allSettled(harness.clients.map((client) => client.close()));
    await harness.started.close();
    harness.server.closeAllConnections?.();
    await new Promise<void>((resolve) => harness.server.close(() => resolve()));
    await rm(harness.dir, { recursive: true, force: true });
  }
});

describe('streamable HTTP sidecar', () => {
  it('serves liveness and rejects missing or invalid tokens', async () => {
    const h = await createHarness();
    const health = await fetch(`http://127.0.0.1:${h.port}/healthz`);
    expect(health.status).toBe(200);

    const missing = await fetch(h.url, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'initialize', params: {} }),
    });
    expect(missing.status).toBe(401);
    expect(missing.headers.get('www-authenticate')).toContain('Bearer');

    const wrong = await fetch(h.url, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        Authorization: 'Bearer not-a-real-token',
      },
      body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'initialize', params: {} }),
    });
    expect(wrong.status).toBe(401);
  });

  it('filters tools by role and preserves annotations and _meta', async () => {
    const h = await createHarness();
    const readonly = await connectClient(h, h.tokens.readonly);
    const safewrite = await connectClient(h, h.tokens.safewrite);
    const all = await connectClient(h, h.tokens.all);

    const roTools = (await readonly.client.listTools()).tools;
    const swTools = (await safewrite.client.listTools()).tools;
    const allTools = (await all.client.listTools()).tools;

    expect(roTools).toHaveLength(12);
    expect(swTools).toHaveLength(19);
    expect(allTools).toHaveLength(22);
    expect(roTools.some((tool) => tool.name === 'list_projects')).toBe(true);
    expect(roTools.some((tool) => tool.name === 'write_file')).toBe(false);
    expect(swTools.some((tool) => tool.name === 'write_file')).toBe(true);
    expect(swTools.some((tool) => tool.name === 'delete_project')).toBe(false);
    expect(swTools.some((tool) => tool.name === 'start_vela_login')).toBe(false);
    expect(allTools.some((tool) => tool.name === 'delete_project')).toBe(true);
    expect(allTools.some((tool) => tool.name === 'start_vela_login')).toBe(true);

    const deleteProject = allTools.find((tool) => tool.name === 'delete_project');
    expect(deleteProject?.annotations?.destructiveHint).toBe(true);
    expect(deleteProject?.annotations?.readOnlyHint).toBe(false);
    expect(deleteProject?.annotations?.openWorldHint).toBe(false);

    const collectBrief = allTools.find((tool) => tool.name === 'collect_brief');
    expect((collectBrief?._meta as Record<string, unknown> | undefined)?.ui).toEqual({
      resourceUri: 'ui://open-design/artifact-card-v8.html',
    });
  });

  it('enforces role policy on direct tools/call requests', async () => {
    const h = await createHarness();
    const readonly = await connectClient(h, h.tokens.readonly);
    const safewrite = await connectClient(h, h.tokens.safewrite);
    const all = await connectClient(h, h.tokens.all);

    const roList = await readonly.client.callTool({ name: 'list_projects', arguments: {} });
    expect(roList.isError).not.toBe(true);
    expect(textOf(roList)).toBe('executed:list_projects');

    const roWrite = await readonly.client.callTool({ name: 'write_file', arguments: {} });
    expect(roWrite.isError).toBe(true);

    const swWrite = await safewrite.client.callTool({ name: 'write_file', arguments: {} });
    expect(swWrite.isError).not.toBe(true);
    expect(textOf(swWrite)).toBe('executed:write_file');

    const swDelete = await safewrite.client.callTool({
      name: 'delete_project',
      arguments: { project: 'demo', confirm: true },
    });
    expect(swDelete.isError).toBe(true);
    expect(textOf(swDelete)).toContain('not available for this credential');

    const allDelete = await all.client.callTool({
      name: 'delete_project',
      arguments: { project: 'demo', confirm: true },
    });
    expect(allDelete.isError).not.toBe(true);
    expect(textOf(allDelete)).toBe('executed:delete_project');
  });

  it('proxies read-only resources for restricted roles', async () => {
    const h = await createHarness();
    const readonly = await connectClient(h, h.tokens.readonly);
    const resources = await readonly.client.listResources();
    expect(resources.resources.map((resource) => resource.uri)).toContain('od://design-systems/mock');
    const read = await readonly.client.readResource({ uri: 'od://design-systems/mock' });
    expect(read.contents[0]).toMatchObject({
      uri: 'od://design-systems/mock',
      text: '# Mock design system',
    });
  });

  it('keeps stateful brief state isolated per downstream session', async () => {
    const h = await createHarness();
    const first = await connectClient(h, h.tokens.safewrite);
    const second = await connectClient(h, h.tokens.safewrite);

    const collect = await first.client.callTool({
      name: 'collect_brief',
      arguments: { artifactType: 'website' },
    });
    const collected = collect.structuredContent as { draftId: string; nonce: string } | undefined;
    expect(collected?.draftId).toBeTruthy();
    expect(collected?.nonce).toBeTruthy();

    const crossSession = await second.client.callTool({
      name: 'confirm_brief',
      arguments: {
        briefDraftId: collected!.draftId,
        nonce: collected!.nonce,
        answers: {},
      },
    });
    expect(crossSession.isError).toBe(true);

    const sameSession = await first.client.callTool({
      name: 'confirm_brief',
      arguments: {
        briefDraftId: collected!.draftId,
        nonce: collected!.nonce,
        answers: {},
      },
    });
    expect(sameSession.isError).not.toBe(true);
    expect(textOf(sameSession)).toBe('confirmed:website');
  });

  it('binds a session to the token identity that created it', async () => {
    const h = await createHarness();
    const owner = await connectClient(h, h.tokens.safewrite);
    expect(owner.transport.sessionId).toBeTruthy();

    const hijack = await fetch(h.url, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        Accept: 'application/json, text/event-stream',
        Authorization: `Bearer ${h.tokens.all}`,
        'mcp-session-id': owner.transport.sessionId!,
      },
      body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'tools/list', params: {} }),
    });
    expect(hijack.status).toBe(403);

    const missingSession = await fetch(h.url, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        Accept: 'application/json, text/event-stream',
        Authorization: `Bearer ${h.tokens.safewrite}`,
        'mcp-session-id': randomUUID(),
      },
      body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'tools/list', params: {} }),
    });
    expect(missingSession.status).toBe(404);
  });

  it('closes sessions when a token is rotated or revoked', async () => {
    const h = await createHarness();
    const client = await connectClient(h, h.tokens.safewrite);
    expect((await client.client.listTools()).tools.length).toBe(19);

    const replacement = `safewrite-${randomBytes(16).toString('hex')}`;
    const nextSpecs = h.tokenSpecs.map((spec) =>
      spec.role === 'safewrite' ? { ...spec, token: replacement } : spec,
    );
    await writeFile(h.tokenFile, JSON.stringify({
      tokens: nextSpecs.map((spec) => ({
        id: spec.id,
        role: spec.role,
        sha256: sha256(spec.token),
      })),
    }));
    const revoked = h.tokenStore.reload();
    expect(revoked).toEqual([{ tokenId: 'test-safewrite', role: 'safewrite' }]);
    await h.started.sessions.closeRevoked(revoked);

    const oldTokenResponse = await fetch(h.url, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        Authorization: `Bearer ${h.tokens.safewrite}`,
      },
      body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'initialize', params: {} }),
    });
    expect(oldTokenResponse.status).toBe(401);

    const nextClient = await connectClient(h, replacement);
    expect((await nextClient.client.listTools()).tools).toHaveLength(19);
  });

  it('fails initialization when the OpenDesign upstream cannot start', async () => {
    const h = await createHarness({ odCliPath: '/definitely/not/here/cli.js' });
    const response = await fetch(h.url, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        Accept: 'application/json, text/event-stream',
        Authorization: `Bearer ${h.tokens.all}`,
      },
      body: JSON.stringify({
        jsonrpc: '2.0',
        id: 1,
        method: 'initialize',
        params: {
          protocolVersion: '2025-06-18',
          capabilities: {},
          clientInfo: { name: 'test', version: '1.0.0' },
        },
      }),
    });
    expect(response.status).toBe(503);
  });
});
