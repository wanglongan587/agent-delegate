import type { ToolCategory } from '@agent-delegate/contracts';
import type { LegacyWorkTraceStep, TurnToolItem } from '../../../shared/lib/turn-tool-item.js';

export type SemanticKind = 'read' | 'edit' | 'search' | 'bash' | 'web' | 'mcp';
export const SEMANTIC_ORDER: readonly SemanticKind[] = ['read', 'edit', 'search', 'bash', 'web', 'mcp'];
export const SEMANTIC_FILTER_LABEL: Readonly<Record<SemanticKind, string>> = {
  read: '读取',
  edit: '编辑',
  search: '搜索',
  bash: '命令',
  web: '网页',
  mcp: '工具',
};

function mapLegacyKindToCategory(kind: string): ToolCategory {
  const lower = kind.trim().toLowerCase();
  switch (lower) {
    case 'bash':
    case 'shell':
      return 'bash';
    case 'read':
    case 'file':
      return 'read';
    case 'edit':
    case 'write':
      return 'edit';
    case 'search':
    case 'grep':
    case 'glob':
      return 'search';
    case 'mcp':
    case 'web':
      return 'mcp';
    default:
      return 'other';
  }
}

export function buildLegacyItems(
  legacySteps: readonly LegacyWorkTraceStep[],
  inspectedFiles: readonly string[],
): TurnToolItem[] {
  const filtered = legacySteps.filter((s) => {
    const k = s.kind.trim().toLowerCase();
    return k !== 'think' && k !== 'thought';
  });
  const coveredPaths = new Set<string>();
  const out: TurnToolItem[] = filtered.map((step, idx) => {
    const category = mapLegacyKindToCategory(step.kind);
    const matchedPaths: string[] = [];
    for (const f of inspectedFiles) {
      if (step.text.includes(f)) {
        matchedPaths.push(f);
        coveredPaths.add(f);
      }
    }
    return {
      toolCallId: `legacy_${idx}`,
      toolName: step.kind,
      category,
      summary: step.text,
      ...(category === 'bash' ? { command: step.text } : {}),
      ...(matchedPaths.length > 0 ? { targetPaths: matchedPaths } : {}),
      isError: step.isError === true,
      status: step.status ?? 'finished',
    };
  });

  for (let i = 0; i < inspectedFiles.length; i += 1) {
    const f = inspectedFiles[i]!;
    if (!coveredPaths.has(f)) {
      out.push({
        toolCallId: `legacy_insp_${i}`,
        toolName: 'read',
        category: 'read',
        summary: f,
        targetPaths: [f],
        isError: false,
        status: 'finished',
      });
    }
  }
  return out;
}





export function classifySemanticKind(item: TurnToolItem): SemanticKind {
  if (item.category === 'bash') {
    return 'bash';
  }
  if (item.category === 'read') {
    return 'read';
  }
  if (item.category === 'search') {
    return 'search';
  }
  if (item.category === 'edit') {
    return 'edit';
  }
  if (/web|fetch/i.test(item.toolName)) {
    return 'web';
  }
  return 'mcp';
}

function normalizeToolPath(p: string): string {
  return p.trim().replace(/\\/g, '/').replace(/^\.\//, '');
}

export function toDisplayToolPath(rawPath: string, effectiveRoot?: string | null): string {
  const normalized = normalizeToolPath(rawPath);
  if (!effectiveRoot) {
    return normalized;
  }
  const rootNorm = normalizeToolPath(effectiveRoot).replace(/\/+$/, '');
  if (rootNorm.length === 0) {
    return normalized;
  }
  const isWindowsRoot = /^[a-z]:\//i.test(rootNorm);
  const cmpPath = isWindowsRoot ? normalized.toLowerCase() : normalized;
  const cmpRoot = isWindowsRoot ? rootNorm.toLowerCase() : rootNorm;
  if (cmpPath === cmpRoot) {
    return '.';
  }
  if (cmpPath.startsWith(`${cmpRoot}/`)) {
    return normalized.slice(rootNorm.length + 1);
  }
  return normalized;
}

export function toDisplayToolSummary(
  summary: string,
  toolLabel: string,
  toolName: string,
  effectiveRoot?: string | null,
): { readonly text: string; readonly unavailable: boolean } {
  const trimmed = summary.trim();
  if (
    trimmed.length === 0 ||
    trimmed === '…' ||
    trimmed.toLowerCase() === toolLabel.trim().toLowerCase() ||
    trimmed.toLowerCase() === toolName.trim().toLowerCase()
  ) {
    return { text: '参数不可用', unavailable: true };
  }
  return { text: toDisplayToolPath(trimmed, effectiveRoot), unavailable: false };
}

function countUniqueFilesForItems(items: readonly TurnToolItem[]): number {
  const paths = new Set<string>();
  let itemsWithoutPath = 0;
  for (const item of items) {
    let itemHasPath = false;
    for (const p of item.targetPaths ?? []) {
      const normalized = normalizeToolPath(p);
      if (normalized.length > 0) {
        paths.add(normalized);
        itemHasPath = true;
      }
    }
    if (!itemHasPath) {
      itemsWithoutPath += 1;
    }
  }
  return paths.size + itemsWithoutPath;
}

function extractExitCodeFromOutput(output: string | undefined): number | null {
  if (!output) {
    return null;
  }
  const match = /\[exit\s+(-?\d+)\]/i.exec(output);
  if (match?.[1] === undefined) {
    return null;
  }
  const parsed = Number.parseInt(match[1], 10);
  return Number.isFinite(parsed) ? parsed : null;
}

export function computeToolResultBadge(item: TurnToolItem): {
  readonly label: string;
  readonly tone: 'ok' | 'err' | 'neutral';
} {
  if (item.status === 'running') {
    return { label: '执行中…', tone: 'neutral' };
  }
  const raw = item.outputPreview?.trim() ?? '';
  if (item.category === 'bash') {
    const code = extractExitCodeFromOutput(raw);
    if (code !== null) {
      return { label: `exit ${code}`, tone: code === 0 ? 'ok' : 'err' };
    }
    return item.isError
      ? { label: '失败', tone: 'err' }
      : { label: '完成', tone: 'neutral' };
  }
  if (item.isError) {
    if (raw.length > 0 && raw.length <= 24 && !raw.includes('\n')) {
      return { label: raw, tone: 'err' };
    }
    return { label: 'error', tone: 'err' };
  }
  if (item.category === 'search' && raw.length > 0) {
    const lines = raw
      .split(/\r?\n/)
      .map((l) => l.trim())
      .filter((l) => l.length > 0 && !/^\[(?:exit|truncated)\b/i.test(l));
    const reported = lines.length === 1 ? /^(\d+)\s+(?:hits?|match(?:es)?)$/i.exec(lines[0]!) : null;
    if (reported) {
      return { label: reported[1] === '1' ? '1 hit' : `${reported[1]} hits`, tone: 'ok' };
    }
    if (lines.length === 1 && /\b(?:no matches|0 matches|not found)\b/i.test(lines[0]!)) {
      return { label: '0 hits', tone: 'ok' };
    }
    if (lines.length > 0) {
      return { label: lines.length === 1 ? '1 hit' : `${lines.length} hits`, tone: 'ok' };
    }
  }
  if (item.category === 'read' && raw.length > 0) {
    const lines = raw.split(/\r?\n/);
    if (lines.length > 1) {
      return { label: `${lines.length} lines`, tone: 'ok' };
    }
  }
  if (raw.length > 0 && raw.length <= 24 && !raw.includes('\n')) {
    return { label: raw, tone: 'ok' };
  }
  return { label: 'ok', tone: 'ok' };
}

export function buildToolLabel(item: TurnToolItem, sk: SemanticKind): string {
  const raw = item.toolName?.trim();
  if (raw && raw.length > 0) {
    let display = raw;
    let isMcpStripped = false;
    if (raw.startsWith('mcp__')) {
      const parts = raw.split('__').filter((p) => p.length > 0);
      if (parts.length >= 3) {
        display = parts.slice(2).join('__');
        isMcpStripped = true;
      }
    }
    if (display.length > 0 && display.length <= 36) {
      return isMcpStripped
        ? display
        : display.charAt(0).toUpperCase() + display.slice(1);
    }
  }
  switch (sk) {
    case 'read':
      return 'Read';
    case 'edit':
      return 'Edit';
    case 'search':
      return 'Grep';
    case 'bash':
      return 'Bash';
    case 'web':
      return 'Web';
    default:
      return 'Tool';
  }
}

export function buildGroupLabel(
  items: readonly TurnToolItem[],
  hasThinking: boolean,
  isGroupRunning: boolean,
  hasPendingPermission: boolean,
  hasError: boolean,
): string {
  if (items.length === 0) {
    if (hasPendingPermission) {
      return '等待权限审批';
    }
    if (hasError) {
      return '执行遇到异常';
    }
    if (hasThinking) {
      return isGroupRunning ? '正在思考…' : '思考过程';
    }
    return isGroupRunning ? '正在执行工具…' : '已调用工具';
  }

  const byKind = new Map<SemanticKind, TurnToolItem[]>();
  for (const item of items) {
    const sk = classifySemanticKind(item);
    const list = byKind.get(sk);
    if (list !== undefined) {
      list.push(item);
    } else {
      byKind.set(sk, [item]);
    }
  }

  const anyItemExplicitRunning = items.some((item) => item.status === 'running');
  const allItemsExplicitFinished =
    items.length > 0 && items.every((item) => item.status === 'finished');
  const labelForKind = (sk: SemanticKind, kindItems: readonly TurnToolItem[]): string => {
    const kindRunning =
      kindItems.some((item) => item.status === 'running') ||
      (isGroupRunning && !anyItemExplicitRunning && !allItemsExplicitFinished);
    const fileCount = countUniqueFilesForItems(kindItems);
    const count = kindItems.length;
    switch (sk) {
      case 'read':
        return kindRunning
          ? fileCount > 0
            ? `正在读取 ${fileCount} 个文件…`
            : '正在读取文件…'
          : `已读取 ${fileCount} 个文件`;
      case 'edit':
        return kindRunning
          ? fileCount > 0
            ? `正在编辑 ${fileCount} 个文件…`
            : '正在编辑文件…'
          : `已编辑 ${fileCount} 个文件`;
      case 'search':
        return kindRunning ? `正在搜索代码 (${count})…` : `${count} 次搜索`;
      case 'bash':
        return kindRunning ? `正在运行命令 (${count})…` : `${count} 条命令`;
      case 'web':
        return kindRunning ? `正在搜索网页 (${count})…` : `${count} 次网页查询`;
      case 'mcp':
        return kindRunning ? `正在调用工具 (${count})…` : `${count} 次工具调用`;
    }
  };

  const parts: string[] = [];
  for (const sk of SEMANTIC_ORDER) {
    const kindItems = byKind.get(sk);
    if (kindItems !== undefined && kindItems.length > 0) {
      parts.push(labelForKind(sk, kindItems));
    }
  }
  return parts.join(' · ');
}

export function copyText(text: string): Promise<boolean> {
  if (
    typeof globalThis.navigator !== 'undefined' &&
    globalThis.navigator.clipboard !== undefined &&
    typeof globalThis.navigator.clipboard.writeText === 'function'
  ) {
    return globalThis.navigator.clipboard.writeText(text).then(
      () => true,
      () => false,
    );
  }
  return Promise.resolve(false);
}

