import type { Role } from './tokens.js';

/** Reviewed against OpenDesign 0.27.4. */
export const POLICY_OPEN_DESIGN_VERSION = '0.27.4';

export interface ToolAnnotationsLike {
  title?: string;
  readOnlyHint?: boolean;
  destructiveHint?: boolean;
  idempotentHint?: boolean;
  openWorldHint?: boolean;
}

export interface ToolLike {
  name: string;
  annotations?: ToolAnnotationsLike;
}

/**
 * Read-only tools in OpenDesign 0.27.4. Restricted roles require the upstream
 * tool to still declare readOnlyHint: true in addition to appearing here.
 */
export const READONLY_TOOLS = new Set<string>([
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
]);

/**
 * Non-destructive writes added to the readonly set for safewrite.
 * start_vela_login is deliberately all-only because it starts an external
 * sign-in flow, and delete_file/delete_project are destructive.
 */
export const SAFEWRITE_EXTRA_TOOLS = new Set<string>([
  'collect_brief',
  'confirm_brief',
  'create_artifact',
  'write_file',
  'create_project',
  'start_run',
  'cancel_run',
]);

export const ALL_ONLY_TOOLS = new Set<string>([
  'delete_file',
  'delete_project',
  'start_vela_login',
]);

export const REVIEWED_TOOLS = new Set<string>([
  ...READONLY_TOOLS,
  ...SAFEWRITE_EXTRA_TOOLS,
  ...ALL_ONLY_TOOLS,
]);

export interface PolicyDecision {
  allowed: boolean;
  reason: string;
}

/**
 * Role enforcement is independent of tool annotations. The annotations narrow
 * restricted roles further so that a changed upstream hint fails closed.
 */
export function evaluateTool(role: Role, tool: ToolLike): PolicyDecision {
  if (role === 'all') {
    return { allowed: true, reason: 'role_all' };
  }
  if (!REVIEWED_TOOLS.has(tool.name)) {
    return { allowed: false, reason: 'tool_not_in_reviewed_policy' };
  }

  const annotations = tool.annotations;

  if (role === 'readonly') {
    if (!READONLY_TOOLS.has(tool.name)) {
      return { allowed: false, reason: 'not_readonly_tool' };
    }
    if (annotations?.readOnlyHint !== true) {
      return { allowed: false, reason: 'upstream_not_declared_readonly' };
    }
    return { allowed: true, reason: 'readonly_allowed' };
  }

  // safewrite
  if (!READONLY_TOOLS.has(tool.name) && !SAFEWRITE_EXTRA_TOOLS.has(tool.name)) {
    return { allowed: false, reason: 'not_safewrite_or_readonly_tool' };
  }
  if (annotations?.destructiveHint === true) {
    return { allowed: false, reason: 'upstream_declared_destructive' };
  }
  const declaredSafe =
    annotations?.readOnlyHint === true || annotations?.destructiveHint === false;
  if (!declaredSafe) {
    return { allowed: false, reason: 'upstream_missing_safe_annotation' };
  }
  return { allowed: true, reason: 'safewrite_allowed' };
}

export function isReviewedTool(name: string): boolean {
  return REVIEWED_TOOLS.has(name);
}
