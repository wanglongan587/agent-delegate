import {
  PERMISSION_MCP_TOOL_NAME,
  PLANNER_MCP_TOOL_NAMES,
  READONLY_MCP_TOOL_NAMES,
  type ToolCategory,
} from '@agent-delegate/contracts';

const BUILTIN_MCP_TOOL_SET: ReadonlySet<string> = new Set<string>([
  ...PLANNER_MCP_TOOL_NAMES,
  ...READONLY_MCP_TOOL_NAMES,
  PERMISSION_MCP_TOOL_NAME,
  'mcp',
  'mcptoolcall',
  'use_mcp_tool',
  'call_mcp_tool',
  'access_mcp_resource',
  'list_mcp_resources',
  'read_mcp_resource',
]);

const READ_TOOLS: ReadonlySet<string> = new Set<string>([
  'read',
  'read_file',
  'read_resource',
  'list_resources',
  'view',
  'view_file',
  'cat',
  'notebook_read',
  'ls',
  'list',
  'list_dir',
  'list_directory',
  'stat',
  'tree',
  'read_many_files',
]);

const EDIT_TOOLS: ReadonlySet<string> = new Set<string>([
  'edit',
  'multi_edit',
  'multiedit',
  'write',
  'write_to_file',
  'replace_file_content',
  'multi_replace_file_content',
  'notebook_edit',
  'file_change',
  'file_edit',
  'file_write',
  'patch',
  'apply_patch',
  'patch_file',
  'write_file',
  'edit_file',
  'create_file',
  'delete',
  'delete_file',
  'remove_file',
  'move_file',
  'rename_file',
  'str_replace',
  'replace_in_file',
  'insert_file',
]);

const BASH_TOOLS: ReadonlySet<string> = new Set<string>([
  'bash',
  'bash_output',
  'kill_bash',
  'kill_shell',
  'shell',
  'shell_command',
  'local_shell',
  'local_shell_call',
  'exec',
  'exec_command',
  'execute',
  'run',
  'run_command',
  'run_shell_command',
  'command_execution',
  'command_status',
  'send_command_input',
  'read_terminal',
  'container_exec',
  'terminal',
  'write_stdin',
]);

const SEARCH_TOOLS: ReadonlySet<string> = new Set<string>([
  'grep',
  'grep_files',
  'grep_search',
  'glob',
  'find',
  'find_files',
  'find_by_name',
  'search',
  'search_files',
  'search_code',
  'code_search',
  'codesearch',
  'codebase_search',
  'file_search',
  'list_files',
  'ripgrep',
  'rg',
  'fd',
  'web_search',
  'websearch',
  'web_search_call',
  'symbol_search',
  'semantic_search',
]);

function toSnakeCaseToolName(trimmed: string): string {
  return trimmed
    .replace(/([a-z0-9])([A-Z])/g, '$1_$2')
    .replace(/([A-Z]+)([A-Z][a-z])/g, '$1_$2')
    .replace(/[-./:\s]+/g, '_')
    .replace(/_+/g, '_')
    .replace(/^_|_$/g, '')
    .toLowerCase();
}

/**
 * Classifies any tool name emitted by Claude Code, Codex, OpenCode, Pi, or Antigravity
 * into a canonical `ToolCategory` (`'read' | 'edit' | 'bash' | 'search' | 'mcp' | 'other'`).
 */
export function categorizeTool(toolName: string): ToolCategory {
  if (typeof toolName !== 'string') {
    return 'other';
  }
  const trimmed = toolName.trim();
  if (trimmed.length === 0) {
    return 'other';
  }

  const lower = trimmed.toLowerCase();
  if (/^mcp(?:__|_|:|\/|\.|-)/.test(lower) || BUILTIN_MCP_TOOL_SET.has(lower)) {
    return 'mcp';
  }

  const normalized = toSnakeCaseToolName(trimmed);
  if (BUILTIN_MCP_TOOL_SET.has(normalized)) {
    return 'mcp';
  }
  if (READ_TOOLS.has(normalized)) {
    return 'read';
  }
  if (EDIT_TOOLS.has(normalized)) {
    return 'edit';
  }
  if (BASH_TOOLS.has(normalized)) {
    return 'bash';
  }
  if (SEARCH_TOOLS.has(normalized)) {
    return 'search';
  }

  return 'other';
}

export const PATH_INPUT_KEYS = [
  'file_path',
  'filePath',
  'FilePath',
  'path',
  'Path',
  'paths',
  'Paths',
  'target_file',
  'targetFile',
  'TargetFile',
  'target_path',
  'targetPath',
  'TargetPath',
  'absolute_path',
  'absolutePath',
  'AbsolutePath',
  'directory_path',
  'directoryPath',
  'DirectoryPath',
  'search_path',
  'searchPath',
  'SearchPath',
  'notebook_path',
  'notebookPath',
  'old_path',
  'new_path',
  'oldPath',
  'newPath',
  'OldPath',
  'NewPath',
  'source',
  'destination',
  'dest',
  'directory',
  'dir',
] as const;

export const CWD_INPUT_KEYS = [
  'cwd',
  'Cwd',
  'workdir',
  'working_directory',
  'workingDirectory',
] as const;

export const COMMAND_INPUT_KEYS = [
  'command',
  'CommandLine',
  'cmd',
  'script',
  'shell_command',
  'shellCommand',
] as const;

const DIFF_INPUT_KEYS = ['patch', 'diff', 'input', 'changes'] as const;

export function extractCwdPathsFromRawInput(rawInput: unknown): string[] {
  if (typeof rawInput !== 'object' || rawInput === null || Array.isArray(rawInput)) {
    return [];
  }
  const record = rawInput as Record<string, unknown>;
  const cwdSet = new Set<string>();
  for (const key of CWD_INPUT_KEYS) {
    const val = record[key];
    if (typeof val === 'string') {
      const trimmed = val.trim();
      if (trimmed.length > 0) {
        cwdSet.add(trimmed);
      }
    }
  }
  return [...cwdSet];
}

export function extractPathsFromDiffText(text: string, out: Set<string>): void {
  const lines = text.split(/\r?\n/);
  for (const line of lines) {
    const patchHeader = /^\*\*\*\s+(?:Update File|Add File|Delete File|Move to):\s+(.+?)\s*$/.exec(
      line,
    );
    if (patchHeader?.[1]) {
      const p = patchHeader[1].trim();
      if (p.length > 0 && p !== '/dev/null') {
        out.add(p);
      }
      continue;
    }

    const unifiedHeader = /^(?:\+\+\+|---)\s+(?:[ab]\/)?(.+?)(?:\t.*)?$/.exec(line);
    if (unifiedHeader?.[1]) {
      const p = unifiedHeader[1].trim();
      if (p.length > 0 && p !== '/dev/null') {
        out.add(p);
      }
    }
  }
}

export interface ExtractedToolTargets {
  readonly targetPaths: readonly string[];
  readonly cwdPaths: readonly string[];
  readonly command?: string;
}

export function extractToolTargets(_toolName: string, rawInput: unknown): ExtractedToolTargets {
  const pathSet = new Set<string>();
  const cwdSet = new Set<string>();
  let command: string | undefined;

  if (typeof rawInput === 'string') {
    extractPathsFromDiffText(rawInput, pathSet);
    return {
      targetPaths: [...pathSet],
      cwdPaths: [],
    };
  }

  if (typeof rawInput !== 'object' || rawInput === null || Array.isArray(rawInput)) {
    return { targetPaths: [], cwdPaths: [] };
  }

  const record = rawInput as Record<string, unknown>;

  for (const key of PATH_INPUT_KEYS) {
    const val = record[key];
    if (typeof val === 'string') {
      const trimmed = val.trim();
      if (trimmed.length > 0) {
        pathSet.add(trimmed);
      }
    } else if (Array.isArray(val)) {
      for (const item of val) {
        if (typeof item === 'string') {
          const trimmed = item.trim();
          if (trimmed.length > 0) {
            pathSet.add(trimmed);
          }
        }
      }
    }
  }

  for (const key of CWD_INPUT_KEYS) {
    const val = record[key];
    if (typeof val === 'string') {
      const trimmed = val.trim();
      if (trimmed.length > 0) {
        cwdSet.add(trimmed);
      }
    }
  }

  for (const key of DIFF_INPUT_KEYS) {
    const val = record[key];
    if (typeof val === 'string') {
      extractPathsFromDiffText(val, pathSet);
    } else if (Array.isArray(val)) {
      for (const item of val) {
        if (typeof item === 'object' && item !== null) {
          const itemRec = item as Record<string, unknown>;
          for (const subKey of ['path', 'file_path', 'filePath', 'old_path', 'new_path']) {
            if (typeof itemRec[subKey] === 'string' && itemRec[subKey]!.trim().length > 0) {
              pathSet.add(itemRec[subKey]!.trim());
            }
          }
        }
      }
    }
  }

  for (const key of COMMAND_INPUT_KEYS) {
    const val = record[key];
    if (typeof val === 'string' && val.trim().length > 0) {
      command = val.trim();
      break;
    }
    if (Array.isArray(val) && val.every((x) => typeof x === 'string')) {
      const joined = (val as string[]).join(' ').trim();
      if (joined.length > 0) {
        command = joined;
        break;
      }
    }
  }

  return {
    targetPaths: [...pathSet],
    cwdPaths: [...cwdSet],
    ...(command !== undefined ? { command } : {}),
  };
}
