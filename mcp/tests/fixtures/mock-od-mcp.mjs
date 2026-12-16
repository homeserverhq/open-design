#!/usr/bin/env node
import { Server } from '@modelcontextprotocol/sdk/server/index.js';
import { StdioServerTransport } from '@modelcontextprotocol/sdk/server/stdio.js';
import {
  CallToolRequestSchema,
  ListResourcesRequestSchema,
  ListToolsRequestSchema,
  ReadResourceRequestSchema,
} from '@modelcontextprotocol/sdk/types.js';

const readOnly = [
  'list_projects',
  'get_active_context',
  'get_artifact',
  'get_project',
  'get_file',
  'search_files',
  'list_files',
  'list_skills',
  'list_plugins',
  'get_vela_login_status',
  'get_run',
  'list_agents',
];
const safeWrites = [
  'collect_brief',
  'confirm_brief',
  'create_artifact',
  'write_file',
  'create_project',
  'start_run',
  'cancel_run',
];
const allOnly = ['delete_file', 'delete_project', 'start_vela_login'];

function annotationsFor(name) {
  if (name === 'get_vela_login_status') {
    return {
      title: 'Check OpenDesign Cloud sign-in',
      readOnlyHint: true,
      idempotentHint: true,
      openWorldHint: true,
    };
  }
  if (name === 'start_vela_login') {
    return {
      title: 'Sign in to OpenDesign Cloud',
      readOnlyHint: false,
      idempotentHint: false,
      destructiveHint: false,
      openWorldHint: true,
    };
  }
  if (name === 'delete_file' || name === 'delete_project') {
    return {
      title: name === 'delete_file' ? 'Delete file' : 'Delete project',
      readOnlyHint: false,
      idempotentHint: false,
      destructiveHint: true,
      openWorldHint: false,
    };
  }
  if (readOnly.includes(name)) {
    return {
      title: name,
      readOnlyHint: true,
      idempotentHint: true,
      openWorldHint: false,
    };
  }
  return {
    title: name,
    readOnlyHint: false,
    idempotentHint: false,
    destructiveHint: false,
    openWorldHint: false,
  };
}

const names = [...readOnly, ...safeWrites, ...allOnly];
const tools = names.map((name) => ({
  name,
  description: `Mock ${name}`,
  inputSchema: {
    type: 'object',
    properties: {
      project: { type: 'string' },
      prompt: { type: 'string' },
    },
    additionalProperties: true,
  },
  annotations: annotationsFor(name),
  ...(name === 'collect_brief'
    ? {
        _meta: {
          ui: { resourceUri: 'ui://open-design/artifact-card-v8.html' },
          'ui/resourceUri': 'ui://open-design/artifact-card-v8.html',
          'openai/outputTemplate': 'ui://open-design/artifact-card-v8.html',
        },
      }
    : {}),
}));

const briefs = new Map();

const server = new Server(
  { name: 'mock-od-mcp', version: '0.27.4' },
  {
    capabilities: { tools: {}, resources: {} },
    instructions: 'Mock OpenDesign MCP instructions.',
  },
);

server.setRequestHandler(ListToolsRequestSchema, async () => ({ tools }));

server.setRequestHandler(CallToolRequestSchema, async (request) => {
  const { name, arguments: args = {} } = request.params;
  if (name === 'collect_brief') {
    const draftId = `draft-${briefs.size + 1}`;
    const nonce = `nonce-${briefs.size + 1}`;
    briefs.set(draftId, { nonce, artifactType: args.artifactType });
    return {
      content: [{ type: 'text', text: `brief:${draftId}:${nonce}` }],
      structuredContent: { draftId, nonce },
    };
  }
  if (name === 'confirm_brief') {
    const draft = briefs.get(args.briefDraftId);
    if (!draft || draft.nonce !== args.nonce) {
      return {
        content: [{ type: 'text', text: 'draft not found in this upstream session' }],
        isError: true,
      };
    }
    briefs.delete(args.briefDraftId);
    return {
      content: [{ type: 'text', text: `confirmed:${draft.artifactType}` }],
      structuredContent: { confirmed: true, artifactType: draft.artifactType },
    };
  }
  return {
    content: [{ type: 'text', text: `executed:${name}` }],
    structuredContent: { tool: name, arguments: args },
  };
});

server.setRequestHandler(ListResourcesRequestSchema, async () => ({
  resources: [
    {
      uri: 'od://design-systems/mock',
      name: 'Mock design system',
      mimeType: 'text/markdown',
    },
  ],
}));

server.setRequestHandler(ReadResourceRequestSchema, async (request) => {
  if (request.params.uri !== 'od://design-systems/mock') {
    throw new Error('resource not found');
  }
  return {
    contents: [
      {
        uri: request.params.uri,
        mimeType: 'text/markdown',
        text: '# Mock design system',
      },
    ],
  };
});

const transport = new StdioServerTransport();
await server.connect(transport);
