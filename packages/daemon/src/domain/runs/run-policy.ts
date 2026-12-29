import {
  type AdapterId,
  type CanonicalAgentEvent,
  EXECUTOR_MCP_TOOL_NAMES,
  type McpSessionRole,
  PERMISSION_MCP_TOOL_NAME,
  PLANNER_MCP_TOOL_NAMES,
} from '@agent-delegate/contracts';

export const INTERRUPTED_RUN_ERROR_MESSAGE = 'Daemon restarted while run was in progress.';

export const FILE_CITATION_RULE =
  'When referencing files or specific code lines from the workspace in your response, format them as Markdown links using workspace-relative forward-slash paths and #L<line> anchors (for example: [请求构造](internal/gateway/idaas.go#L118) or [App.tsx](packages/web/src/client/App.tsx#L46-L60)); keep non-file identifiers, CLI commands, and HTTP route paths (such as /api/health) as regular inline code.';

const FILE_WRITING_TOOL_NAMES: ReadonlySet<string> = new Set<string>([
  'edit',
  'write',
  'write_file',
  'write_to_file',
  'edit_file',
  'multi_edit',
  'multiedit',
  'replace_file_content',
  'multi_replace_file_content',
  'notebook_edit',
  'notebookedit',
  'apply_patch',
  'create_file',
  'delete_file',
  'str_replace_editor',
  'str_replace_based_edit_tool',
  'patch_file',
]);

const TOOL_INPUT_SINGLE_PATH_KEYS = [
  'file_path',
  'filePath',
  'FilePath',
  'path',
  'Path',
  'target_file',
  'targetFile',
  'TargetFile',
  'targetPath',
  'absolute_path',
  'absolutePath',
  'AbsolutePath',
  'filename',
  'notebook_path',
] as const;

const OPERATOR_BINARY_OVERRIDE_ENV_KEYS = [
  'AGENT_DELEGATE_CLAUDE_BIN',
  'AGENT_DELEGATE_CODEX_BIN',
  'AGENT_DELEGATE_OPENCODE_BIN',
  'AGENT_DELEGATE_PI_BIN',
  'AGENT_DELEGATE_ANTIGRAVITY_BIN',
  'AGENT_DELEGATE_AGY_BIN',
] as const;

export function isFileWritingTool(category: string, toolName: string | undefined): boolean {
  if (category === 'edit') {
    return true;
  }
  if (typeof toolName !== 'string') {
    return false;
  }
  const normalized = toolName.trim().toLowerCase();
  return normalized.length > 0 && FILE_WRITING_TOOL_NAMES.has(normalized);
}

export function extractPathsFromToolInput(input: unknown): string[] {
  if (input === null || input === undefined || typeof input !== 'object') {
    return [];
  }
  const obj = input as Record<string, unknown>;
  const found = new Set<string>();
  const addIfNonEmpty = (val: unknown): void => {
    if (typeof val === 'string') {
      const trimmed = val.trim();
      if (trimmed.length > 0) {
        found.add(trimmed);
      }
    }
  };
  for (const key of TOOL_INPUT_SINGLE_PATH_KEYS) {
    addIfNonEmpty(obj[key]);
  }
  if (Array.isArray(obj['paths'])) {
    for (const p of obj['paths']) {
      addIfNonEmpty(p);
    }
  }
  if (Array.isArray(obj['changes'])) {
    for (const item of obj['changes']) {
      if (item !== null && typeof item === 'object') {
        const rec = item as Record<string, unknown>;
        addIfNonEmpty(rec['path']);
        addIfNonEmpty(rec['filePath']);
      }
    }
  }
  return [...found];
}

export function mergeOperatorBinaryOverrides(
  sandboxEnv: NodeJS.ProcessEnv,
  processEnv: NodeJS.ProcessEnv,
  secrets: readonly string[],
): NodeJS.ProcessEnv {
  const merged: NodeJS.ProcessEnv = { ...sandboxEnv };
  for (const key of OPERATOR_BINARY_OVERRIDE_ENV_KEYS) {
    if (merged[key] !== undefined) {
      continue;
    }
    const value = processEnv[key];
    if (typeof value !== 'string' || value.length === 0 || value.includes('\0')) {
      continue;
    }
    if (secrets.some((secret) => secret.length > 0 && value.includes(secret))) {
      continue;
    }
    merged[key] = value;
  }
  return merged;
}

function expandMcpToolVariants(toolName: string): readonly string[] {
  return [
    toolName,
    `mcp__agent-delegate__${toolName}`,
    `mcp__agent_delegate__${toolName}`,
    `mcp_agent-delegate_${toolName}`,
    `mcp_agent_delegate_${toolName}`,
  ];
}

const PLANNER_RESTRICTED_MCP_TOOL_SET: ReadonlySet<string> = new Set<string>(
  PLANNER_MCP_TOOL_NAMES.flatMap((name) => expandMcpToolVariants(name).map((v) => v.toLowerCase())),
);

const EXECUTOR_RESTRICTED_MCP_TOOL_SET: ReadonlySet<string> = new Set<string>(
  EXECUTOR_MCP_TOOL_NAMES.flatMap((name) =>
    expandMcpToolVariants(name).map((v) => v.toLowerCase()),
  ),
);

export function resolveAllowedMcpToolsForRole(
  role: McpSessionRole,
  requestedAllowedMcpTools?: readonly string[],
): readonly string[] | undefined {
  if (role === 'planner') {
    const tools = new Set<string>();
    for (const name of [...PLANNER_MCP_TOOL_NAMES, PERMISSION_MCP_TOOL_NAME]) {
      for (const variant of expandMcpToolVariants(name)) {
        tools.add(variant);
      }
    }
    for (const extra of requestedAllowedMcpTools ?? []) {
      const trimmed = extra.trim();
      if (trimmed.length > 0 && !EXECUTOR_RESTRICTED_MCP_TOOL_SET.has(trimmed.toLowerCase())) {
        tools.add(trimmed);
      }
    }
    return [...tools];
  }

  if (role === 'executor') {
    const tools = new Set<string>();
    for (const name of EXECUTOR_MCP_TOOL_NAMES) {
      for (const variant of expandMcpToolVariants(name)) {
        tools.add(variant);
      }
    }
    for (const extra of requestedAllowedMcpTools ?? []) {
      const trimmed = extra.trim();
      if (trimmed.length > 0 && !PLANNER_RESTRICTED_MCP_TOOL_SET.has(trimmed.toLowerCase())) {
        tools.add(trimmed);
      }
    }
    return [...tools];
  }

  if (requestedAllowedMcpTools === undefined) {
    return undefined;
  }
  const filtered = requestedAllowedMcpTools
    .map((t) => t.trim())
    .filter(
      (t) =>
        t.length > 0 &&
        !PLANNER_RESTRICTED_MCP_TOOL_SET.has(t.toLowerCase()) &&
        !EXECUTOR_RESTRICTED_MCP_TOOL_SET.has(t.toLowerCase()),
    );
  return filtered.length > 0 ? [...new Set(filtered)] : undefined;
}

export function collectDeltaText(events: readonly CanonicalAgentEvent[]): string {
  let buf = '';
  for (const ev of events) {
    if (ev.type === 'text_delta') {
      buf += ev.delta;
    }
  }
  return buf;
}

export function buildProcessRunCandidateIds(
  runId: string,
  adapterId?: AdapterId,
): readonly string[] {
  if (adapterId === 'codex') {
    return [runId, `${runId}_appsrv`];
  }
  if (adapterId === 'opencode') {
    return [runId, `${runId}_serve`];
  }
  if (adapterId === 'antigravity') {
    return [runId, `${runId}_acp`];
  }
  if (adapterId !== undefined) {
    return [runId];
  }
  return [runId, `${runId}_appsrv`, `${runId}_serve`, `${runId}_acp`];
}
