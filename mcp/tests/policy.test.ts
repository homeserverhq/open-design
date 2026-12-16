import { describe, expect, it } from 'vitest';
import { evaluateTool, READONLY_TOOLS, SAFEWRITE_EXTRA_TOOLS, ALL_ONLY_TOOLS } from '../src/policy.js';

describe('policy', () => {
  it('defines the reviewed tool counts', () => {
    expect(READONLY_TOOLS.size).toBe(12);
    expect(SAFEWRITE_EXTRA_TOOLS.size).toBe(7);
    expect(ALL_ONLY_TOOLS.size).toBe(3);
  });

  it('allows only declared read-only tools for readonly', () => {
    expect(evaluateTool('readonly', {
      name: 'list_projects',
      annotations: { readOnlyHint: true },
    }).allowed).toBe(true);
    expect(evaluateTool('readonly', {
      name: 'create_project',
      annotations: { readOnlyHint: false, destructiveHint: false },
    }).allowed).toBe(false);
    expect(evaluateTool('readonly', {
      name: 'list_plugins',
      annotations: { readOnlyHint: false },
    }).reason).toBe('upstream_not_declared_readonly');
  });

  it('allows non-destructive writes for safewrite but not deletes', () => {
    expect(evaluateTool('safewrite', {
      name: 'write_file',
      annotations: { readOnlyHint: false, destructiveHint: false },
    }).allowed).toBe(true);
    expect(evaluateTool('safewrite', {
      name: 'delete_file',
      annotations: { readOnlyHint: false, destructiveHint: true },
    }).reason).toBe('not_safewrite_or_readonly_tool');
    expect(evaluateTool('safewrite', {
      name: 'start_vela_login',
      annotations: { readOnlyHint: false, destructiveHint: false, openWorldHint: true },
    }).reason).toBe('not_safewrite_or_readonly_tool');
  });

  it('fails closed when upstream annotations disappear or change', () => {
    expect(evaluateTool('safewrite', { name: 'write_file' }).reason)
      .toBe('upstream_missing_safe_annotation');
    expect(evaluateTool('safewrite', {
      name: 'write_file',
      annotations: { readOnlyHint: false, destructiveHint: true },
    }).reason).toBe('upstream_declared_destructive');
    expect(evaluateTool('readonly', { name: 'write_file' }).allowed).toBe(false);
  });

  it('hides unreviewed tools from restricted roles but exposes them to all', () => {
    const unknown = { name: 'future_tool', annotations: { readOnlyHint: true } };
    expect(evaluateTool('readonly', unknown).reason).toBe('tool_not_in_reviewed_policy');
    expect(evaluateTool('safewrite', unknown).reason).toBe('tool_not_in_reviewed_policy');
    expect(evaluateTool('all', unknown).allowed).toBe(true);
  });
});
