import type { ToolCategory } from '@agent-delegate/contracts';
import { extractToolTargets } from '../../../domain/tools/tool-categorizer.js';

function isRecord(v: unknown): v is Record<string, unknown> {
  return typeof v === 'object' && v !== null && !Array.isArray(v);
}

function str(v: unknown, fallback = ''): string {
  return typeof v === 'string' ? v : fallback;
}

interface CodexApprovalRequestParams {
  readonly threadId: string;
  readonly turnId: string;
  readonly itemId: string;
  readonly command: string;
  readonly reason: string;
}

export function parseCodexApprovalParams(
  params: Record<string, unknown>,
): CodexApprovalRequestParams | null {
  const command = str(params['command']).trim();
  if (command.length === 0) {
    return null;
  }
  return {
    threadId: str(params['threadId']),
    turnId: str(params['turnId']),
    itemId: str(params['itemId']),
    command,
    reason: str(params['reason']),
  };
}

interface CodexParsedApprovalRequest {
  readonly method: string;
  readonly threadId: string;
  readonly turnId: string;
  readonly itemId: string;
  readonly toolName: string;
  readonly category: ToolCategory;
  readonly reason: string;
  readonly command?: string;
  readonly targetPaths: readonly string[];
  readonly rawInput: Record<string, unknown>;
  readonly requestedPermissions?: Record<string, unknown>;
  readonly permissionCategories?: readonly ToolCategory[];
  readonly mcpServerName?: string;
  readonly mcpToolName?: string;
  readonly mcpElicitationMode?: string;
  readonly mcpApprovalKind?: string;
}

export const CODEX_APP_SERVER_MCP_ELICITATION_METHOD = 'mcpServer/elicitation/request';

const CHANGE_ENTRY_PATH_KEYS = [
  'path',
  'filePath',
  'file_path',
  'old_path',
  'new_path',
  'oldPath',
  'newPath',
  'move_path',
  'movePath',
] as const;

const MAX_CHANGE_ENTRY_DEPTH = 4;

const DIFF_PATCH_BEGIN_HEADER_REGEX =
  /^\*\*\*\s+(?:Update File|Add File|Delete File|Move to):(?: (.*))?$/;
const DIFF_UNIFIED_NEW_HEADER_REGEX = /^\+\+\+[ \t]+(.*?)(?:\t.*)?$/;
const DIFF_UNIFIED_OLD_HEADER_REGEX = /^---[ \t]+(.*?)(?:\t.*)?$/;
const DIFF_GIT_HEADER_REGEX = /^diff --git[ \t]+(.*)$/;
const DIFF_GIT_RENAME_HEADER_REGEX = /^(?:rename|copy)\s+(?:from|to) (.*)$/;
const GIT_OCTAL_ESCAPE_REGEX = /^[0-7]{1,3}/;

function unquoteGitPath(rawToken: string): string {
  if (rawToken.length < 2 || !rawToken.startsWith('"') || !rawToken.endsWith('"')) {
    return rawToken;
  }
  const inner = rawToken.slice(1, -1);
  const bytes: number[] = [];
  for (let i = 0; i < inner.length; i += 1) {
    const ch = inner[i]!;
    if (ch === '"') {
      return rawToken;
    }
    if (ch !== '\\') {
      const cp = inner.codePointAt(i)!;
      const charStr = String.fromCodePoint(cp);
      const encoded = Buffer.from(charStr, 'utf8');
      for (const b of encoded) {
        bytes.push(b);
      }
      if (cp > 0xffff) {
        i += 1;
      }
      continue;
    }
    if (i + 1 >= inner.length) {
      return rawToken;
    }
    const next = inner[i + 1]!;
    switch (next) {
      case '"':
        bytes.push(0x22);
        i += 1;
        break;
      case '\\':
        bytes.push(0x5c);
        i += 1;
        break;
      case 't':
        bytes.push(0x09);
        i += 1;
        break;
      case 'n':
        bytes.push(0x0a);
        i += 1;
        break;
      case 'r':
        bytes.push(0x0d);
        i += 1;
        break;
      case 'a':
        bytes.push(0x07);
        i += 1;
        break;
      case 'b':
        bytes.push(0x08);
        i += 1;
        break;
      case 'f':
        bytes.push(0x0c);
        i += 1;
        break;
      case 'v':
        bytes.push(0x0b);
        i += 1;
        break;
      default: {
        const octMatch = GIT_OCTAL_ESCAPE_REGEX.exec(inner.slice(i + 1));
        if (octMatch !== null) {
          let octStr = octMatch[0];
          let code = Number.parseInt(octStr, 8);
          if (code > 0xff && octStr.length === 3) {
            octStr = octStr.slice(0, 2);
            code = Number.parseInt(octStr, 8);
          }
          bytes.push(code);
          i += octStr.length;
        } else {
          return rawToken;
        }
        break;
      }
    }
  }
  return Buffer.from(bytes).toString('utf8');
}

function parseDiffGitHeaderTokens(rest: string): [string, string] | null {
  if (rest.length === 0) {
    return null;
  }

  if (rest.startsWith('"')) {
    let end1 = -1;
    for (let i = 1; i < rest.length; i += 1) {
      const ch = rest[i]!;
      if (ch === '\\') {
        if (i + 1 >= rest.length) {
          break;
        }
        i += 1;
        continue;
      }
      if (ch === '"') {
        end1 = i;
        break;
      }
    }
    if (end1 !== -1) {
      const tok1 = rest.slice(0, end1 + 1);
      const after1 = rest.slice(end1 + 1);
      const sepMatch = /^[ \t]+(.*)$/.exec(after1);
      if (sepMatch?.[1] !== undefined && sepMatch[1].length > 0) {
        return [tok1, sepMatch[1]];
      }
      return null;
    }
  }

  const quotedSecondIdx = rest.search(/[ \t]+"/);
  if (quotedSecondIdx !== -1) {
    const tok1 = rest.slice(0, quotedSecondIdx);
    const tok2 = rest.slice(quotedSecondIdx).replace(/^[ \t]+/, '');
    if (tok1.length > 0 && tok2.length > 0) {
      return [tok1, tok2];
    }
  }

  if (rest.startsWith('/dev/null')) {
    const m = /^(\/dev\/null)[ \t]+(.+)$/.exec(rest);
    if (m?.[1] && m[2]) {
      return [m[1], m[2]];
    }
  }
  const devNullEnd = /^(.+?)[ \t]+(\/dev\/null)$/.exec(rest);
  if (devNullEnd?.[1] && devNullEnd[2]) {
    return [devNullEnd[1], devNullEnd[2]];
  }

  if (rest.startsWith('a/')) {
    const splitPoints: number[] = [];
    const sepRegex = /[ \t]+(?=b\/)/g;
    let m: RegExpExecArray | null;
    while ((m = sepRegex.exec(rest)) !== null) {
      splitPoints.push(m.index);
    }
    if (splitPoints.length === 1) {
      const idx = splitPoints[0]!;
      return [rest.slice(0, idx), rest.slice(idx).replace(/^[ \t]+/, '')];
    }
    if (splitPoints.length > 1) {
      for (const idx of splitPoints) {
        const tok1 = rest.slice(0, idx);
        const tok2 = rest.slice(idx).replace(/^[ \t]+/, '');
        if (tok1.slice(2) === tok2.slice(2)) {
          return [tok1, tok2];
        }
      }
      const lastIdx = splitPoints[splitPoints.length - 1]!;
      return [rest.slice(0, lastIdx), rest.slice(lastIdx).replace(/^[ \t]+/, '')];
    }
  }

  const fallback = /^(\S+)[ \t]+(.+)$/.exec(rest);
  if (fallback?.[1] && fallback[2]) {
    return [fallback[1], fallback[2]];
  }
  return null;
}

function collectRawStrings(val: unknown): string[] {
  if (typeof val === 'string') {
    return [val];
  }
  if (Array.isArray(val)) {
    return val.filter((item): item is string => typeof item === 'string');
  }
  return [];
}

function addNonEmptyTrimmed(out: Set<string>, rawValues: readonly string[]): void {
  for (const raw of rawValues) {
    const trimmed = raw.trim();
    if (trimmed.length > 0) {
      out.add(trimmed);
    }
  }
}

function pushDiffHeaderPath(rawToken: string, rawOut: string[], targetSet: Set<string>): void {
  const unquoted = unquoteGitPath(rawToken);
  if (unquoted.length === 0 || unquoted === '/dev/null') {
    return;
  }
  const stripped = unquoted.replace(/^[ab]\//, '');
  if (stripped.length === 0) {
    return;
  }
  rawOut.push(stripped);
  addNonEmptyTrimmed(targetSet, [stripped]);
}

function collectDiffHeaderPaths(diffText: string, rawOut: string[], targetSet: Set<string>): void {
  const extracted = extractToolTargets('fileChange', { diff: diffText });
  for (const tp of extracted.targetPaths) {
    targetSet.add(tp);
  }
  const lines = diffText.split(/\r?\n/);
  for (let i = 0; i < lines.length; i += 1) {
    const line = lines[i]!;
    const begin = DIFF_PATCH_BEGIN_HEADER_REGEX.exec(line);
    if (begin?.[1] !== undefined) {
      pushDiffHeaderPath(begin[1], rawOut, targetSet);
      continue;
    }
    const diffGit = DIFF_GIT_HEADER_REGEX.exec(line);
    if (diffGit?.[1] !== undefined) {
      const tokens = parseDiffGitHeaderTokens(diffGit[1]);
      if (tokens !== null) {
        pushDiffHeaderPath(tokens[0], rawOut, targetSet);
        pushDiffHeaderPath(tokens[1], rawOut, targetSet);
      }
      continue;
    }
    const newHeader = DIFF_UNIFIED_NEW_HEADER_REGEX.exec(line);
    if (newHeader?.[1] !== undefined) {
      pushDiffHeaderPath(newHeader[1], rawOut, targetSet);
      continue;
    }
    const oldHeader = DIFF_UNIFIED_OLD_HEADER_REGEX.exec(line);
    if (oldHeader?.[1] !== undefined && DIFF_UNIFIED_NEW_HEADER_REGEX.test(lines[i + 1] ?? '')) {
      pushDiffHeaderPath(oldHeader[1], rawOut, targetSet);
      continue;
    }
    const renameHeader = DIFF_GIT_RENAME_HEADER_REGEX.exec(line);
    if (renameHeader?.[1] !== undefined) {
      pushDiffHeaderPath(renameHeader[1], rawOut, targetSet);
    }
  }
}

function collectChangeEntryPaths(
  entry: unknown,
  rawOut: string[],
  targetSet: Set<string>,
  depth = 0,
  seen = new WeakSet<object>(),
): void {
  if (depth === 0 && typeof entry === 'string') {
    rawOut.push(entry);
    addNonEmptyTrimmed(targetSet, [entry]);
    return;
  }
  if (Array.isArray(entry)) {
    if (depth >= MAX_CHANGE_ENTRY_DEPTH || seen.has(entry)) {
      return;
    }
    seen.add(entry);
    for (const item of entry) {
      if (isRecord(item) || Array.isArray(item)) {
        collectChangeEntryPaths(item, rawOut, targetSet, depth + 1, seen);
      }
    }
    return;
  }
  if (!isRecord(entry)) {
    return;
  }
  if (seen.has(entry)) {
    return;
  }
  seen.add(entry);

  for (const key of CHANGE_ENTRY_PATH_KEYS) {
    const rawVals = collectRawStrings(entry[key]);
    if (rawVals.length > 0) {
      rawOut.push(...rawVals);
      addNonEmptyTrimmed(targetSet, rawVals);
    }
  }
  for (const diffKey of ['diff', 'patch'] as const) {
    const diffVal = entry[diffKey];
    if (typeof diffVal === 'string' && diffVal.length > 0) {
      collectDiffHeaderPaths(diffVal, rawOut, targetSet);
    }
  }
  if (depth >= MAX_CHANGE_ENTRY_DEPTH) {
    return;
  }
  for (const val of Object.values(entry)) {
    if (isRecord(val) || Array.isArray(val)) {
      collectChangeEntryPaths(val, rawOut, targetSet, depth + 1, seen);
    }
  }
}

export function parseCodexServerApprovalRequest(
  method: string,
  params: Record<string, unknown>,
): CodexParsedApprovalRequest | null {
  const threadId = str(params['threadId']);
  const turnId = str(params['turnId']);
  const itemId = str(params['itemId']);
  const reason = str(params['reason']);

  if (method === 'item/commandExecution/requestApproval') {
    const rawCommand = str(params['command']);
    const command = rawCommand.trim();
    if (command.length === 0) {
      return null;
    }
    const rawCwd = str(params['cwd']);
    const rawInput: Record<string, unknown> = {
      command: rawCommand,
      ...(rawCwd.length > 0 ? { cwd: rawCwd } : {}),
    };
    const extracted = extractToolTargets('commandExecution', rawInput);
    return {
      method,
      threadId,
      turnId,
      itemId,
      toolName: 'commandExecution',
      category: 'bash',
      reason,
      command,
      targetPaths: extracted.targetPaths,
      rawInput,
    };
  }

  if (method === 'item/fileChange/requestApproval') {
    const rawPathOperands: string[] = [];
    for (const key of ['grantRoot', 'path', 'filePath', 'file_path', 'paths'] as const) {
      rawPathOperands.push(...collectRawStrings(params[key]));
    }
    const targetSet = new Set<string>();
    const changes = params['changes'];
    if (isRecord(changes)) {
      for (const [changeKey, changeVal] of Object.entries(changes)) {
        rawPathOperands.push(changeKey);
        addNonEmptyTrimmed(targetSet, [changeKey]);
        collectChangeEntryPaths(changeVal, rawPathOperands, targetSet);
      }
    } else if (Array.isArray(changes)) {
      for (const entry of changes) {
        collectChangeEntryPaths(entry, rawPathOperands, targetSet);
      }
    } else if (typeof changes === 'string' && changes.length > 0) {
      collectDiffHeaderPaths(changes, rawPathOperands, targetSet);
    }

    for (const diffKey of ['diff', 'patch'] as const) {
      const diffVal = params[diffKey];
      if (typeof diffVal === 'string' && diffVal.length > 0) {
        collectDiffHeaderPaths(diffVal, rawPathOperands, targetSet);
      }
    }

    const rawInput: Record<string, unknown> = {};
    if (typeof params['grantRoot'] === 'string') {
      rawInput['grantRoot'] = params['grantRoot'];
      rawInput['path'] = params['grantRoot'];
    }
    for (const key of [
      'path',
      'filePath',
      'file_path',
      'paths',
      'changes',
      'diff',
      'patch',
    ] as const) {
      if (params[key] !== undefined) {
        rawInput[key] = params[key];
      }
    }
    if (rawPathOperands.length > 0) {
      rawInput['paths'] = rawPathOperands;
    }
    const extracted = extractToolTargets('fileChange', rawInput);
    for (const tp of extracted.targetPaths) {
      targetSet.add(tp);
    }
    addNonEmptyTrimmed(targetSet, collectRawStrings(params['grantRoot']));
    return {
      method,
      threadId,
      turnId,
      itemId,
      toolName: 'fileChange',
      category: 'edit',
      reason,
      targetPaths: [...targetSet],
      rawInput,
    };
  }

  if (method === 'item/permissions/requestApproval') {
    const permissions = isRecord(params['permissions']) ? params['permissions'] : null;
    if (permissions === null) {
      return null;
    }
    const fileSystem = isRecord(permissions['fileSystem']) ? permissions['fileSystem'] : null;
    const writePaths = fileSystem !== null ? collectRawStrings(fileSystem['write']) : [];
    const readPaths = fileSystem !== null ? collectRawStrings(fileSystem['read']) : [];
    const grantRoots = collectRawStrings(params['grantRoot']);
    const extraParamPaths = [
      ...collectRawStrings(params['path']),
      ...collectRawStrings(params['filePath']),
      ...collectRawStrings(params['file_path']),
      ...collectRawStrings(params['paths']),
    ];

    const rawPaths = [...grantRoots, ...writePaths, ...readPaths, ...extraParamPaths];
    const targetSet = new Set<string>();
    addNonEmptyTrimmed(targetSet, [...grantRoots, ...writePaths, ...readPaths]);
    const targetPaths = [...targetSet];

    const rawInput: Record<string, unknown> = { permissions };
    if (typeof params['grantRoot'] === 'string') {
      rawInput['grantRoot'] = params['grantRoot'];
    }
    if (rawPaths.length > 0) {
      rawInput['paths'] = rawPaths;
    }

    const hasNonFs = Object.entries(permissions).some(
      ([k, v]) => k !== 'fileSystem' && v !== null && v !== undefined && v !== false,
    );
    const hasWrite =
      writePaths.some((p) => p.trim().length > 0) || grantRoots.some((p) => p.trim().length > 0);
    const hasRead = readPaths.some((p) => p.trim().length > 0);
    const category: ToolCategory = hasWrite
      ? 'edit'
      : hasNonFs
        ? 'other'
        : hasRead
          ? 'read'
          : 'other';
    const permissionCategories: ToolCategory[] = [];
    if (hasNonFs) {
      permissionCategories.push('other');
    }
    if (hasWrite) {
      permissionCategories.push('edit');
    }
    if (hasRead) {
      permissionCategories.push('read');
    }
    if (permissionCategories.length === 0) {
      permissionCategories.push('other');
    }

    return {
      method,
      threadId,
      turnId,
      itemId,
      toolName: 'permissions',
      category,
      reason,
      targetPaths,
      rawInput,
      requestedPermissions: permissions,
      permissionCategories,
    };
  }

  if (method === CODEX_APP_SERVER_MCP_ELICITATION_METHOD) {
    const serverName = str(params['serverName']).trim();
    if (serverName.length === 0) {
      return null;
    }
    const mode = str(params['mode']).trim();
    const meta = isRecord(params['_meta']) ? params['_meta'] : null;
    const codexApprovalKind = meta !== null ? str(meta['codex_approval_kind']).trim() : '';
    const mcpToolName = meta !== null ? str(meta['tool_name']).trim() : '';
    const toolParams =
      meta !== null && isRecord(meta['tool_params']) ? meta['tool_params'] : undefined;
    const toolName =
      mcpToolName.length > 0
        ? mcpToolName.startsWith('mcp__')
          ? mcpToolName
          : `mcp__${serverName}__${mcpToolName}`
        : `mcp__${serverName}__elicitation`;
    const message = str(params['message']).trim();
    const effectiveReason = message.length > 0 ? message : reason;
    const rawInput: Record<string, unknown> = {
      serverName,
      ...(mode.length > 0 ? { mode } : {}),
      ...(codexApprovalKind.length > 0 ? { codexApprovalKind } : {}),
      ...(mcpToolName.length > 0 ? { toolName: mcpToolName } : {}),
      ...(toolParams !== undefined ? { arguments: toolParams } : {}),
      ...(typeof params['url'] === 'string' && params['url'].length > 0
        ? { url: params['url'] }
        : {}),
      ...(typeof params['elicitationId'] === 'string' && params['elicitationId'].length > 0
        ? { elicitationId: params['elicitationId'] }
        : {}),
    };
    const targetPaths =
      toolParams !== undefined ? [...extractToolTargets(toolName, toolParams).targetPaths] : [];
    return {
      method,
      threadId,
      turnId,
      itemId,
      toolName,
      category: 'mcp',
      reason: effectiveReason,
      targetPaths,
      rawInput,
      mcpServerName: serverName,
      ...(mcpToolName.length > 0 ? { mcpToolName } : {}),
      ...(mode.length > 0 ? { mcpElicitationMode: mode } : {}),
      ...(codexApprovalKind.length > 0 ? { mcpApprovalKind: codexApprovalKind } : {}),
    };
  }

  return null;
}

export function toCodexApprovalDecision(
  decision: 'allow_once' | 'allow_session' | 'deny',
): 'accept' | 'acceptForSession' | 'decline' {
  switch (decision) {
    case 'allow_once':
      return 'accept';
    case 'allow_session':
      return 'acceptForSession';
    default:
      return 'decline';
  }
}
