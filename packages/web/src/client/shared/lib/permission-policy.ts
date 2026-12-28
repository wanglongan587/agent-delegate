import { permissionCategoryLabel } from './status-dict.js';

export { permissionCategoryLabel };

function normalizeRepoPath(value: string, repoPath: string | null): string | null {
  const trimmed = value.trim();
  if (trimmed.length === 0) {
    return null;
  }
  let candidate = trimmed;
  if (repoPath !== null && repoPath.length > 0) {
    const root = repoPath.replace(/\\/g, '/').replace(/\/+$/, '');
    const normalizedValue = trimmed.replace(/\\/g, '/');
    if (normalizedValue.startsWith(`${root}/`)) {
      candidate = normalizedValue.slice(root.length + 1);
    }
  }
  if (candidate.startsWith('/') || candidate.startsWith('\\') || /^[A-Za-z]:/.test(candidate)) {
    return null;
  }
  const normalized = candidate.replace(/\\/g, '/').replace(/^\.\//, '');
  if (normalized.split('/').some((seg) => seg === '..')) {
    return null;
  }
  return normalized;
}

function allowPatternToRegExp(allowNorm: string): RegExp {
  let out = '^';
  for (let i = 0; i < allowNorm.length; i += 1) {
    const ch = allowNorm[i]!;
    if (ch === '*') {
      if (allowNorm[i + 1] === '*') {
        if (allowNorm[i + 2] === '/') {
          out += '(?:.*/)?';
          i += 2;
        } else if (i > 0 && allowNorm[i - 1] === '/' && i + 2 === allowNorm.length) {
          out = out.slice(0, -1) + '(?:/.*)?';
          i += 1;
        } else {
          out += '.*';
          i += 1;
        }
      } else {
        out += '[^/]*';
      }
    } else if (ch === '?') {
      out += '[^/]';
    } else if (/[.+^${}()|[\]\\]/.test(ch)) {
      out += `\\${ch}`;
    } else {
      out += ch;
    }
  }
  out += '$';
  return new RegExp(out);
}

function pathInsideAllowPaths(
  target: string,
  allowPaths: readonly string[],
  repoPath: string | null,
): boolean {
  const normalized = normalizeRepoPath(target, repoPath);
  if (normalized === null) {
    return false;
  }
  return allowPaths.some((allow) => {
    const allowNorm = normalizeRepoPath(allow, repoPath);
    if (allowNorm === null) {
      return false;
    }
    if (allowNorm.includes('*') || allowNorm.includes('?')) {
      return allowPatternToRegExp(allowNorm).test(normalized);
    }
    const base = allowNorm.replace(/\/+$/, '');
    if (base.length === 0) {
      return false;
    }
    if (normalized === base) {
      return true;
    }
    return normalized.startsWith(`${base}/`);
  });
}

export function formatTrustModeLabel(mode: string | null | undefined): string | null {
  switch (mode) {
    case 'strict':
      return '严格模式（写入与命令需确认）';
    case 'sandbox_smart':
      return '工作区内放行（越出工作区需确认）';
    case 'full_trust':
    case 'full_auto':
      return '完全信任';
    default:
      return null;
  }
}

export interface PermissionPathCheckFact {
  readonly relation: 'outside_allow_paths' | 'inside_allow_paths' | 'uncomparable';
  readonly summary: string;
}

export function derivePermissionPathCheck(
  targetPaths: readonly string[],
  allowPaths: readonly string[] | null,
  repoPath: string | null = null,
): PermissionPathCheckFact | null {
  if (allowPaths === null || allowPaths.length === 0) {
    return null;
  }
  if (targetPaths.length === 0) {
    return {
      relation: 'uncomparable',
      summary: '未提供目标路径，不推断触发原因；任务结束后仍会按子任务允许路径复核改动范围。',
    };
  }
  const comparable = targetPaths.map((p) => normalizeRepoPath(p, repoPath));
  if (comparable.some((p) => p === null)) {
    return {
      relation: 'uncomparable',
      summary:
        '目标路径无法与子任务允许路径直接比对，未推断触发原因；任务结束后会按允许路径复核改动范围。',
    };
  }
  const outsidePaths = targetPaths.filter((p) => !pathInsideAllowPaths(p, allowPaths, repoPath));
  if (outsidePaths.length === targetPaths.length) {
    return {
      relation: 'outside_allow_paths',
      summary:
        '目标路径不在当前子任务允许路径内；是否触发确认取决于执行者信任档位与工作区策略，批准本次请求不会扩大子任务允许路径，任务结束后仍会检查改动范围。',
    };
  }
  if (outsidePaths.length > 0) {
    return {
      relation: 'outside_allow_paths',
      summary: `部分目标路径（${outsidePaths.join('、')}）不在当前子任务允许路径内；是否触发确认取决于执行者信任档位与工作区策略，批准本次请求不会扩大子任务允许路径，任务结束后仍会检查改动范围。`,
    };
  }
  return {
    relation: 'inside_allow_paths',
    summary:
      '目标路径位于当前子任务允许路径内；是否需要确认仍取决于执行者信任档位与工作区策略，任务结束后会复核改动范围。',
  };
}

export function deriveBlockedReason(
  targetPaths: readonly string[],
  allowPaths: readonly string[] | null,
  repoPath: string | null = null,
): string | null {
  if (allowPaths === null || allowPaths.length === 0 || targetPaths.length === 0) {
    return null;
  }
  const comparable = targetPaths.map((p) => normalizeRepoPath(p, repoPath));
  if (comparable.some((p) => p === null)) {
    return null;
  }
  if (targetPaths.some((p) => pathInsideAllowPaths(p, allowPaths, repoPath))) {
    return null;
  }
  return '目标路径不在本子任务的允许路径内';
}

function networkWriteScope(command: string): string | null {
  if (/(^|[\s;&|(])git\s+push\b/.test(command)) {
    return '远程仓库';
  }
  if (/(^|[\s;&|(])(npm|pnpm|yarn)\s+publish\b/.test(command)) {
    return '包注册表';
  }
  return null;
}

function gitPushBranch(command: string): string | null {
  const match = /(?:^|[\s;&|(])git\s+push\b([^;&|]*)/.exec(command);
  if (match === null) {
    return null;
  }
  const args = (match[1] ?? '')
    .trim()
    .split(/\s+/)
    .filter((arg) => arg.length > 0 && !arg.startsWith('-'));
  if (args.length < 2) {
    return null;
  }
  const refspec = args[1]!;
  const target = refspec.includes(':') ? refspec.slice(refspec.indexOf(':') + 1) : refspec;
  const clean = target.replace(/^refs\/heads\//, '').trim();
  return clean.length > 0 ? clean : null;
}

function isDestructiveDelete(command: string): boolean {
  return (
    /(^|[\s;&|(])(sudo\s+)?rm\s+\S/.test(command) ||
    /\bRemove-Item\b/i.test(command) ||
    /(^|[\s;&|(])del\s+\/[a-z]/i.test(command)
  );
}

function outsideWorkspaceTokens(command: string, repoPath: string | null): readonly string[] {
  if (repoPath === null || repoPath.trim().length === 0) {
    return [];
  }
  const root = repoPath.replace(/\\/g, '/').replace(/\/+$/, '');
  const found: string[] = [];
  for (const raw of command.split(/\s+/)) {
    const token = raw.replace(/^['"]|['"]$/g, '');
    if (!/^(\/|[A-Za-z]:[\\/])/.test(token)) {
      continue;
    }
    const normalized = token.replace(/\\/g, '/');
    if (normalized === root || normalized.startsWith(`${root}/`)) {
      continue;
    }
    if (!found.includes(token)) {
      found.push(token);
    }
  }
  return found;
}

export function derivePermissionImpact(args: {
  readonly targetPaths: readonly string[];
  readonly command: string | null;
  readonly repoPath: string | null;
}): string {
  const parts: string[] = [];
  if (args.targetPaths.length > 0) {
    parts.push(`目标路径：${args.targetPaths.join('、')}`);
  }
  const command = args.command ?? '';
  const networkScope = networkWriteScope(command);
  if (networkScope !== null) {
    parts.push(`网络写入：${networkScope}`);
  }
  const outside = outsideWorkspaceTokens(command, args.repoPath);
  if (outside.length > 0) {
    parts.push(`工作区外：${outside.join('、')}`);
  }
  return parts.length > 0 ? parts.join('；') : '未提供可核对的影响范围';
}

export function deriveBlockedReasonFallback(args: {
  readonly command: string | null;
  readonly repoPath: string | null;
}): string {
  const command = args.command ?? '';
  const networkScope = networkWriteScope(command);
  if (networkScope === '远程仓库') {
    return '推送需要网络写入权限';
  }
  if (networkScope === '包注册表') {
    return '发布需要网络写入权限';
  }
  if (outsideWorkspaceTokens(command, args.repoPath).length > 0) {
    return '该命令会改动工作区外的路径';
  }
  return '该操作越出当前子任务的允许范围';
}

export function derivePermissionConsequence(args: { readonly command: string | null }): string {
  const command = args.command ?? '';
  if (/(?:^|[\s;&|(])git\s+push\b/.test(command)) {
    const branch = gitPushBranch(command);
    return branch !== null
      ? `将更新远程 ${branch}，推送后无法撤回。`
      : '将更新远程仓库，推送后无法撤回。';
  }
  if (networkWriteScope(command) !== null) {
    return '将发布到包注册表，发布后无法撤回。';
  }
  if (isDestructiveDelete(command)) {
    return '删除后无法恢复。';
  }
  return '执行后无法自动撤销。';
}

const RAW_TOOL_PREFIX = /^(?:execute\s+)?[A-Za-z][A-Za-z0-9 ._-]{0,23}:\s*/i;

export function permissionWhatRepeatsCommand(what: string, command: string | null): boolean {
  if (command === null) {
    return false;
  }
  const cleanCommand = command.trim();
  const cleanWhat = what.trim();
  if (cleanCommand.length === 0 || cleanWhat.length === 0) {
    return false;
  }
  if (cleanWhat === cleanCommand) {
    return true;
  }
  return cleanWhat.replace(RAW_TOOL_PREFIX, '').trim() === cleanCommand;
}

export function describePermissionCommand(command: string | null): string | null {
  if (command === null) {
    return null;
  }
  const clean = command.trim();
  if (clean.length === 0) {
    return null;
  }
  if (/(?:^|[\s;&|(])git\s+push\b/.test(clean)) {
    const branch = gitPushBranch(clean);
    const verb = /(--force\b|(?:^|\s)-f(?:\s|$))/.test(clean) ? '强制推送' : '推送';
    return branch !== null ? `${verb}到 ${branch} 分支` : `${verb}到远程仓库`;
  }
  if (networkWriteScope(clean) !== null) {
    return '发布到包注册表';
  }
  if (isDestructiveDelete(clean)) {
    const target = clean
      .split(/\s+/)
      .find(
        (token) =>
          token.length > 0 && !token.startsWith('-') && !/^(sudo|rm|remove-item|del)$/i.test(token),
      );
    return target !== undefined ? `删除 ${target}` : '删除文件';
  }
  return null;
}
