import type { ToolCategory, TurnTimelineToolCallItem } from '@agent-delegate/contracts';
import {
  Check,
  ChevronDown,
  ChevronRight,
  Copy,
  X,
} from 'lucide-react';
import { type ReactElement, useEffect, useMemo, useRef, useState } from 'react';
import { ApiClientError } from '../../shared/api/api-client.js';
import { getSharedApiClient, useAppStore } from '../../stores/app-store.js';
import type { ToolCallEntry } from '../../stores/types.js';
import { useWorkbenchStore } from '../../stores/workbench-store.js';
import { formatThinkingDuration } from './TurnThinkingHeader.js';

export interface TurnToolItem {
  readonly toolCallId: string;
  readonly toolName: string;
  readonly category: ToolCategory;
  readonly summary: string;
  readonly command?: string;
  readonly targetPaths?: readonly string[];
  readonly inputPreview?: string;
  readonly outputPreview?: string;
  readonly outputTruncated?: boolean;
  readonly inputTruncated?: boolean;
  readonly isError: boolean;
  readonly status: 'running' | 'finished';
  readonly runId?: string;
  readonly messageId?: number;
}

export interface LegacyWorkTraceStep {
  readonly kind: string;
  readonly text: string;
  readonly status?: 'running' | 'finished';
  readonly isError?: boolean;
}

export interface TurnToolGroupProps {
  readonly turnKey?: string | number;
  readonly items?: readonly TurnToolItem[];
  readonly legacySteps?: readonly LegacyWorkTraceStep[];
  readonly inspectedFiles?: readonly string[];
  readonly thinkingText?: string | null;
  readonly isRunning?: boolean;
  readonly hasError?: boolean;
  readonly hasPendingPermission?: boolean;
  readonly defaultOpen?: boolean;
  /** The live turn already owns the disclosure control. */
  readonly embedded?: boolean;
  readonly durationMs?: number;
  readonly channelId?: string | null;
  readonly workspaceId?: string | null;
  readonly effectiveRoot?: string | null;
  readonly subtaskId?: string;
  readonly runId?: string;
  readonly messageId?: number;
  readonly onOpenFilePath?: (filePath: string) => void;
}

const TOOL_QUERY_KEYS = [
  'pattern',
  'query',
  'glob',
  'regex',
  'search',
  'q',
  'url',
  'uri',
  'symbol',
  'name',
  'prompt',
  'description',
] as const;

function isObjectRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function extractCommandFromInput(input: unknown): string | undefined {
  if (!isObjectRecord(input)) {
    return undefined;
  }
  const cmd = input['command'] ?? input['cmd'];
  if (typeof cmd === 'string' && cmd.trim().length > 0) {
    return cmd;
  }
  return undefined;
}

function extractQuerySummaryFromInput(input: unknown): string | undefined {
  if (!isObjectRecord(input)) {
    return undefined;
  }
  for (const key of TOOL_QUERY_KEYS) {
    const val = input[key];
    if (typeof val === 'string') {
      const collapsed = val.replace(/\s+/g, ' ').trim();
      if (collapsed.length > 0) {
        return collapsed.length > 160 ? `${collapsed.slice(0, 159)}…` : collapsed;
      }
    }
  }
  return undefined;
}

function formatCompactInputPreview(input: unknown): string | undefined {
  if (!isObjectRecord(input) || Object.keys(input).length === 0) {
    return undefined;
  }
  try {
    const text = JSON.stringify(input, null, 2);
    if (!text || text === '{}') {
      return undefined;
    }
    return text.length > 1200 ? `${text.slice(0, 1200)}\n…` : text;
  } catch {
    return undefined;
  }
}

function extractTargetPathsFromInput(input: unknown): string[] {
  if (!isObjectRecord(input)) {
    return [];
  }
  const out: string[] = [];
  const seen = new Set<string>();
  const push = (val: unknown): void => {
    if (typeof val === 'string') {
      const trimmed = val.trim();
      if (trimmed.length > 0 && !seen.has(trimmed)) {
        seen.add(trimmed);
        out.push(trimmed);
      }
    }
  };
  for (const key of ['file_path', 'path', 'file', 'target_file', 'targetPath']) {
    push(input[key]);
  }
  if (Array.isArray(input['paths'])) {
    for (const p of input['paths']) {
      push(p);
    }
  }
  return out;
}

function normalizeLiveOutput(output: unknown): string {
  if (typeof output === 'string') {
    return output;
  }
  if (output === null || output === undefined) {
    return '';
  }
  if (isObjectRecord(output) && typeof output['aggregatedOutput'] === 'string') {
    const base = output['aggregatedOutput'];
    const exitCode = output['exitCode'];
    if (typeof exitCode === 'number') {
      return base.length > 0 ? `${base}\n[exit ${exitCode}]` : `[exit ${exitCode}]`;
    }
    return base;
  }
  try {
    return JSON.stringify(output, null, 2) ?? '';
  } catch {
    return String(output);
  }
}

export function toolCallEntryToTurnToolItem(tc: ToolCallEntry, runId?: string): TurnToolItem {
  const command = extractCommandFromInput(tc.input);
  const querySummary = extractQuerySummaryFromInput(tc.input);
  const targetPaths = extractTargetPathsFromInput(tc.input);
  const inputPreview = formatCompactInputPreview(tc.input);
  const cmdFirstLine = command
    ?.split(/\r?\n/)
    .map((l) => l.trim())
    .find((l) => l.length > 0)
    ?.slice(0, 160);
  const summary =
    cmdFirstLine ??
    (querySummary !== undefined && targetPaths.length > 0
      ? `${querySummary} · ${targetPaths.slice(0, 2).join(', ')}`.slice(0, 160)
      : querySummary) ??
    (targetPaths.length > 0 ? targetPaths.slice(0, 4).join(', ') : undefined) ??
    (tc.toolName.trim() || 'tool');

  const normalizedOut = normalizeLiveOutput(tc.output);
  const outputPreview =
    tc.outputDelta.length >= normalizedOut.length ? tc.outputDelta : normalizedOut;

  return {
    toolCallId: tc.toolCallId,
    toolName: tc.toolName,
    category: tc.category,
    summary,
    ...(command !== undefined ? { command } : {}),
    ...(targetPaths.length > 0 ? { targetPaths } : {}),
    ...(inputPreview !== undefined ? { inputPreview } : {}),
    ...(outputPreview.length > 0 ? { outputPreview } : {}),
    ...(tc.inputTruncated === true ? { inputTruncated: true } : {}),
    isError: tc.isError,
    status: tc.status,
    ...(runId !== undefined ? { runId } : {}),
  };
}

export function timelineItemToTurnToolItem(
  item: TurnTimelineToolCallItem,
  runId?: string,
  messageId?: number,
): TurnToolItem {
  return {
    toolCallId: item.toolCallId,
    toolName: item.toolName,
    category: item.category,
    summary: item.summary,
    ...(item.command !== undefined ? { command: item.command } : {}),
    ...(item.targetPaths !== undefined ? { targetPaths: item.targetPaths } : {}),
    ...(item.outputPreview !== undefined ? { outputPreview: item.outputPreview } : {}),
    ...(item.outputTruncated !== undefined ? { outputTruncated: item.outputTruncated } : {}),
    ...(item.inputTruncated !== undefined ? { inputTruncated: item.inputTruncated } : {}),
    isError: item.isError,
    status: 'finished',
    ...(runId !== undefined ? { runId } : {}),
    ...(messageId !== undefined ? { messageId } : {}),
  };
}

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

function buildLegacyItems(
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

type SemanticKind = 'read' | 'edit' | 'search' | 'bash' | 'web' | 'mcp';
const SEMANTIC_ORDER: readonly SemanticKind[] = ['read', 'edit', 'search', 'bash', 'web', 'mcp'];
const SEMANTIC_FILTER_LABEL: Readonly<Record<SemanticKind, string>> = {
  read: '读取',
  edit: '编辑',
  search: '搜索',
  bash: '命令',
  web: '网页',
  mcp: '工具',
};

function classifySemanticKind(item: TurnToolItem): SemanticKind {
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

function toDisplayToolPath(rawPath: string, effectiveRoot?: string | null): string {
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

function toDisplayToolSummary(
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

function computeToolResultBadge(item: TurnToolItem): {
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

function buildToolLabel(item: TurnToolItem, sk: SemanticKind): string {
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

function buildGroupLabel(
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

function copyText(text: string): Promise<boolean> {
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

interface ShellItemRowProps {
  readonly item: TurnToolItem;
  readonly defaultCardOpen: boolean;
  readonly effectiveRoot?: string | null;
  readonly fallbackRunId?: string;
  readonly fallbackMessageId?: number;
}

function ShellItemRow({
  item,
  defaultCardOpen,
  effectiveRoot,
  fallbackRunId,
  fallbackMessageId,
}: ShellItemRowProps): ReactElement {
  const [cardOpen, setCardOpen] = useState(defaultCardOpen);
  const [copyState, setCopyState] = useState<'idle' | 'copied' | 'failed'>('idle');
  const [fullOutput, setFullOutput] = useState<string | null>(null);
  const [loadingFull, setLoadingFull] = useState(false);
  const [evictedNotice, setEvictedNotice] = useState<string | null>(null);
  const [fetchError, setFetchError] = useState<string | null>(null);
  const copyTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);

  useEffect(() => {
    return () => {
      if (copyTimerRef.current !== null) {
        clearTimeout(copyTimerRef.current);
      }
    };
  }, []);

  useEffect(() => {
    if (item.status === 'running' || item.isError) {
      setCardOpen(true);
    }
  }, [item.status, item.isError]);

  const commandText =
    item.command !== undefined && item.command.trim().length > 0
      ? item.command
      : item.summary;
  const displayOutput = fullOutput ?? item.outputPreview ?? '';
  const effectiveRunId = item.runId ?? fallbackRunId;
  const effectiveMessageId = item.messageId ?? fallbackMessageId;
  const badge = computeToolResultBadge(item);
  const summaryInfo = toDisplayToolSummary(
    commandText,
    'Bash',
    item.toolName,
    effectiveRoot,
  );

  async function handleCopyCmd(): Promise<void> {
    const ok = await copyText(commandText);
    setCopyState(ok ? 'copied' : 'failed');
    if (copyTimerRef.current !== null) {
      clearTimeout(copyTimerRef.current);
    }
    copyTimerRef.current = setTimeout(() => setCopyState('idle'), 1800);
  }

  async function handleLoadFullOutput(): Promise<void> {
    if (!effectiveRunId || loadingFull) {
      return;
    }
    setLoadingFull(true);
    setFetchError(null);
    setEvictedNotice(null);
    try {
      const res = await getSharedApiClient().getToolCallFullOutput(
        effectiveRunId,
        item.toolCallId,
        effectiveMessageId !== undefined ? { messageId: effectiveMessageId } : undefined,
      );
      setFullOutput(res.output);
    } catch (err) {
      if (err instanceof ApiClientError && (err.status === 410 || err.code === 'OUTPUT_EVICTED')) {
        setEvictedNotice('历史详细日志已过期清理，当前展示内联摘要');
      } else {
        setFetchError(err instanceof Error ? err.message : '加载完整输出失败');
      }
    } finally {
      setLoadingFull(false);
    }
  }

  return (
    <div className="stack-xs">
      <button
        type="button"
        className="turn-tool-row turn-tool-row--interactive"
        aria-expanded={cardOpen}
        onClick={() => setCardOpen((v) => !v)}
      >
        <div className="turn-tool-row-left">
          <span className="turn-tool-row-name">Bash</span>
          <span
            className={`turn-tool-row-args${summaryInfo.unavailable ? ' is-unavailable' : ''}${item.isError ? ' text-danger' : ''}`}
            data-args-unavailable={summaryInfo.unavailable ? 'true' : undefined}
            title={summaryInfo.text}
          >
            {summaryInfo.text}
          </span>
        </div>
        <span className="turn-tool-row-tail">
          <span
            className={`turn-tool-row-state shrink-0${
              badge.tone === 'ok' ? ' is-ok' : badge.tone === 'err' ? ' is-err' : ''
            }`}
          >
            {badge.label}
          </span>
          <ChevronDown
            size={12}
            strokeWidth={1.6}
            className="shrink-0 muted turn-tool-row-chev"
            style={cardOpen ? undefined : { transform: 'rotate(-90deg)' }}
            aria-hidden="true"
          />
        </span>
      </button>

      {cardOpen ? (
        <div className="codex-shell-card">
          <div className="codex-shell-card-head">
            <div className="row-sm">
              <span>Shell</span>
              {item.inputTruncated === true ? (
                <span className="badge">参数过长已省略</span>
              ) : null}
            </div>
            <button
              type="button"
              className="md-code-card-copy"
              aria-label={copyState === 'copied' ? '已复制命令' : copyState === 'failed' ? '复制失败' : '复制命令'}
              onClick={() => {
                void handleCopyCmd();
              }}
            >
              {copyState === 'copied' ? (
                <Check size={14} strokeWidth={1.5} />
              ) : (
                <Copy size={14} strokeWidth={1.5} />
              )}
              <span>{copyState === 'copied' ? '已复制' : copyState === 'failed' ? '复制失败' : '复制'}</span>
            </button>
          </div>

          <div className="codex-shell-card-cmd">$ {commandText}</div>

          {displayOutput.length > 0 ? (
            <pre className="codex-shell-card-output">{displayOutput}</pre>
          ) : (
            <div className="codex-shell-card-empty muted">未采集到输出内容</div>
          )}

          <div className="codex-shell-card-foot">
            <div>
              {evictedNotice !== null ? (
                <span className="text-muted">{evictedNotice}</span>
              ) : fetchError !== null ? (
                <span className="text-danger">{fetchError}</span>
              ) : item.outputTruncated === true &&
                fullOutput === null &&
                effectiveRunId !== undefined ? (
                <button
                  type="button"
                  className="btn btn-ghost btn-sm"
                  disabled={loadingFull}
                  onClick={() => {
                    void handleLoadFullOutput();
                  }}
                >
                  {loadingFull ? '加载中…' : '查看完整输出'}
                </button>
              ) : null}
            </div>

            {item.status === 'running' ? (
              <span className="text-muted">执行中…</span>
            ) : item.isError ? (
              <span className="row-xs text-danger">
                <X size={14} strokeWidth={1.5} />
                <span>{badge.label.startsWith('exit ') ? badge.label : '失败'}</span>
              </span>
            ) : (
              <span className="row-xs text-success">
                <Check size={14} strokeWidth={1.5} />
                <span>{badge.label.startsWith('exit ') ? badge.label : '完成'}</span>
              </span>
            )}
          </div>
        </div>
      ) : null}
    </div>
  );
}

interface GenericToolItemRowProps {
  readonly item: TurnToolItem;
  readonly toolLabel: string;
  readonly effectiveRoot?: string | null;
  readonly fallbackRunId?: string;
  readonly fallbackMessageId?: number;
  readonly onOpenFile: (filePath: string) => void;
}

function GenericToolItemRow({
  item,
  toolLabel,
  effectiveRoot,
  fallbackRunId,
  fallbackMessageId,
  onOpenFile,
}: GenericToolItemRowProps): ReactElement {
  const [expanded, setExpanded] = useState(false);
  const [copyState, setCopyState] = useState<'idle' | 'copied' | 'failed'>('idle');
  const [fullOutput, setFullOutput] = useState<string | null>(null);
  const [loadingFull, setLoadingFull] = useState(false);
  const [evictedNotice, setEvictedNotice] = useState<string | null>(null);
  const [fetchError, setFetchError] = useState<string | null>(null);
  const copyTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);

  useEffect(() => {
    return () => {
      if (copyTimerRef.current !== null) {
        clearTimeout(copyTimerRef.current);
      }
    };
  }, []);

  const badge = computeToolResultBadge(item);
  const paths = item.targetPaths ?? [];
  const summaryInfo = toDisplayToolSummary(
    item.summary,
    toolLabel,
    item.toolName,
    effectiveRoot,
  );
  const effectiveRunId = item.runId ?? fallbackRunId;
  const effectiveMessageId = item.messageId ?? fallbackMessageId;
  const detailOutput = fullOutput ?? item.outputPreview ?? '';
  const hasArgs =
    item.inputPreview !== undefined ||
    item.command !== undefined ||
    paths.length > 0 ||
    !summaryInfo.unavailable;

  async function handleCopyDetail(): Promise<void> {
    const payload = detailOutput || item.inputPreview || summaryInfo.text;
    const ok = await copyText(payload);
    setCopyState(ok ? 'copied' : 'failed');
    if (copyTimerRef.current !== null) {
      clearTimeout(copyTimerRef.current);
    }
    copyTimerRef.current = setTimeout(() => setCopyState('idle'), 1800);
  }

  async function handleLoadFullOutput(): Promise<void> {
    if (!effectiveRunId || loadingFull) {
      return;
    }
    setLoadingFull(true);
    setFetchError(null);
    setEvictedNotice(null);
    try {
      const res = await getSharedApiClient().getToolCallFullOutput(
        effectiveRunId,
        item.toolCallId,
        effectiveMessageId !== undefined ? { messageId: effectiveMessageId } : undefined,
      );
      setFullOutput(res.output);
    } catch (err) {
      if (err instanceof ApiClientError && (err.status === 410 || err.code === 'OUTPUT_EVICTED')) {
        setEvictedNotice('历史详细日志已过期清理，当前展示内联摘要');
      } else {
        setFetchError(err instanceof Error ? err.message : '加载完整输出失败');
      }
    } finally {
      setLoadingFull(false);
    }
  }

  return (
    <div className="turn-tool-item-wrap">
      <div
        className="turn-tool-row turn-tool-row--interactive"
        role="button"
        tabIndex={0}
        aria-expanded={expanded}
        onClick={() => setExpanded((v) => !v)}
        onKeyDown={(ev) => {
          if (ev.key === 'Enter' || ev.key === ' ') {
            ev.preventDefault();
            setExpanded((v) => !v);
          }
        }}
      >
        <div className="turn-tool-row-left">
          <span className="turn-tool-row-name">{toolLabel}</span>
          {paths.length > 0 ? (
            <div className="row-wrap">
              {paths.map((p) => {
                const displayPath = toDisplayToolPath(p, effectiveRoot);
                return (
                  <button
                    key={p}
                    type="button"
                    className="codex-file-link turn-tool-row-file mono"
                    title={displayPath}
                    onClick={(ev) => {
                      ev.stopPropagation();
                      onOpenFile(displayPath);
                    }}
                  >
                    {displayPath}
                  </button>
                );
              })}
            </div>
          ) : (
            <span
              className={`turn-tool-row-args${summaryInfo.unavailable ? ' is-unavailable' : ''}${item.isError ? ' text-danger' : ''}`}
              data-args-unavailable={summaryInfo.unavailable ? 'true' : undefined}
              title={summaryInfo.text}
            >
              {summaryInfo.text}
            </span>
          )}
        </div>
        <span className="turn-tool-row-tail">
          {item.status === 'running' ? (
            <span className="turn-tool-row-state shrink-0">执行中…</span>
          ) : item.isError ? (
            <span className="turn-tool-row-state is-err shrink-0" aria-label="执行失败">
              {badge.label}
            </span>
          ) : (
            <span
              className={`turn-tool-row-state shrink-0${badge.tone === 'ok' ? ' is-ok' : ''}`}
            >
              {badge.label}
            </span>
          )}
          <ChevronDown
            size={12}
            strokeWidth={1.6}
            className="shrink-0 muted turn-tool-row-chev"
            style={expanded ? undefined : { transform: 'rotate(-90deg)' }}
            aria-hidden="true"
          />
        </span>
      </div>

      {expanded ? (
        <div className="turn-tool-detail" data-testid={`tool-detail-${item.toolCallId}`}>
          <div className="turn-tool-detail-meta">
            <span className="muted">参数：</span>
            {hasArgs ? (
              <span className="mono turn-tool-detail-args">
                {item.inputPreview ?? item.command ?? (paths.length > 0 ? paths.join(', ') : summaryInfo.text)}
              </span>
            ) : (
              <span className="muted">未记录原始调用参数</span>
            )}
            <button
              type="button"
              className="btn btn--ghost btn--sm turn-tool-detail-copy"
              onClick={() => {
                void handleCopyDetail();
              }}
            >
              {copyState === 'copied' ? <Check size={12} /> : <Copy size={12} />}
              <span>
                {copyState === 'copied' ? '已复制' : copyState === 'failed' ? '复制失败' : '复制'}
              </span>
            </button>
          </div>
          {detailOutput.length > 0 ? (
            <pre className="turn-tool-detail-output mono">{detailOutput}</pre>
          ) : (
            <div className="muted text-xs">未采集到输出内容</div>
          )}
          {evictedNotice !== null ? (
            <div className="muted text-xs">{evictedNotice}</div>
          ) : fetchError !== null ? (
            <div className="text-danger text-xs">{fetchError}</div>
          ) : item.outputTruncated === true &&
            fullOutput === null &&
            effectiveRunId !== undefined ? (
            <button
              type="button"
              className="btn btn-ghost btn-sm"
              disabled={loadingFull}
              onClick={() => {
                void handleLoadFullOutput();
              }}
            >
              {loadingFull ? '加载中…' : '查看完整输出'}
            </button>
          ) : null}
        </div>
      ) : null}
    </div>
  );
}

export function TurnToolGroup({
  turnKey,
  items = [],
  legacySteps = [],
  inspectedFiles = [],
  thinkingText,
  isRunning = false,
  hasError = false,
  hasPendingPermission = false,
  defaultOpen = false,
  embedded = false,
  durationMs,
  channelId,
  workspaceId,
  effectiveRoot,
  subtaskId,
  runId,
  messageId,
  onOpenFilePath,
}: TurnToolGroupProps): ReactElement | null {
  const normalizedItems = useMemo<readonly TurnToolItem[]>(() => {
    if (items.length > 0) {
      return items;
    }
    return buildLegacyItems(legacySteps, inspectedFiles);
  }, [items, legacySteps, inspectedFiles]);

  const trimmedThinking = thinkingText?.trim() ?? '';
  const hasThinking = trimmedThinking.length > 0;
  const anyItemRunning = normalizedItems.some((item) => item.status === 'running');
  const anyItemError = normalizedItems.some((item) => item.isError);
  const isGroupRunning = isRunning || anyItemRunning;
  const effectiveHasError = hasError || anyItemError;

  const [manualOpen, setManualOpen] = useState<boolean | null>(null);
  const [activeFilter, setActiveFilter] = useState<'all' | 'error' | SemanticKind>('all');
  const prevTurnKeyRef = useRef(turnKey);
  const prevRunningRef = useRef(isGroupRunning);

  useEffect(() => {
    if (prevTurnKeyRef.current !== turnKey) {
      prevTurnKeyRef.current = turnKey;
      setManualOpen(null);
      setActiveFilter('all');
    }
  }, [turnKey]);

  useEffect(() => {
    if (prevRunningRef.current && !isGroupRunning) {
      setManualOpen(null);
    }
    prevRunningRef.current = isGroupRunning;
  }, [isGroupRunning]);

  const hasContent =
    normalizedItems.length > 0 ||
    hasThinking ||
    isGroupRunning ||
    effectiveHasError ||
    hasPendingPermission;

  // 4-state fold priority:
  // 1) manualOpen !== null
  // 2) hasError || hasPendingPermission
  // 3) isGroupRunning (keep collapsed if thinking-only with no tools)
  // 4) completed defaultOpen (false)
  const isOpen = embedded || (
    manualOpen !== null
      ? manualOpen
      : effectiveHasError || hasPendingPermission
        ? true
        : isGroupRunning && normalizedItems.length > 0
          ? true
          : defaultOpen
  );

  const baseLabel = buildGroupLabel(
    normalizedItems,
    hasThinking,
    isGroupRunning,
    hasPendingPermission,
    effectiveHasError,
  );
  const label =
    !isGroupRunning && durationMs !== undefined && durationMs >= 1000
      ? `${baseLabel} · 用时 ${formatThinkingDuration(durationMs, false)}`
      : baseLabel;

  const presentKinds = useMemo(() => {
    const set = new Set<SemanticKind>();
    for (const item of normalizedItems) {
      set.add(classifySemanticKind(item));
    }
    return SEMANTIC_ORDER.filter((sk) => set.has(sk));
  }, [normalizedItems]);

  const filteredItems = useMemo(() => {
    if (activeFilter === 'all') {
      return normalizedItems;
    }
    if (activeFilter === 'error') {
      return normalizedItems.filter((item) => item.isError);
    }
    return normalizedItems.filter((item) => classifySemanticKind(item) === activeFilter);
  }, [normalizedItems, activeFilter]);

  if (!hasContent) return null;

  function handleOpenFile(filePath: string): void {
    useAppStore.getState().setFocusedDiffFilePath(filePath);
    if (channelId) {
      useWorkbenchStore.getState().openFileTab({
        channelId,
        ...(workspaceId ? { workspaceId } : {}),
        path: filePath,
        intent: 'content',
        source: 'chat',
        pin: true,
        effectiveRoot,
        ...(subtaskId ? { subtaskId } : {}),
        ...(runId ? { runId } : {}),
      });
    }
    onOpenFilePath?.(filePath);
  }

  return (
    <div className="turn-tool-group">
      {!embedded ? (
        <button
          type="button"
          className="turn-tool-group-toggle"
          aria-expanded={isOpen}
          onClick={() => setManualOpen(!isOpen)}
        >
          <ChevronRight
            size={12}
            strokeWidth={1.6}
            className="turn-thinking-chev"
            aria-hidden="true"
          />
          <span>{label}</span>
        </button>
      ) : null}

      <div
        className="v6-fold v6-process-fold"
        data-open={isOpen ? 'true' : 'false'}
        aria-hidden={!isOpen || undefined}
        inert={!isOpen ? true : undefined}
      >
        <div className="v6-fold-inner">
          {isOpen ? (
            <div className="turn-tool-group-body">
              {hasThinking ? (
                <div className="v6-process-thinking">
                  {normalizedItems.length > 0 ? (
                    <div className="v6-process-section-label">思考过程</div>
                  ) : null}
                  <div className="turn-thinking-body v6-process-thinking-inline">
                    {trimmedThinking}
                  </div>
                </div>
              ) : null}

              {normalizedItems.length > 12 ? (
                <div className="turn-tool-filter-bar" role="group" aria-label="筛选工具记录">
                  <span className="muted text-xs">共 {normalizedItems.length} 项</span>
                  <button
                    type="button"
                    className={`turn-tool-filter-btn${activeFilter === 'all' ? ' is-active' : ''}`}
                    aria-pressed={activeFilter === 'all'}
                    onClick={() => setActiveFilter('all')}
                  >
                    全部
                  </button>
                  {presentKinds.map((sk) => (
                    <button
                      key={sk}
                      type="button"
                      className={`turn-tool-filter-btn${activeFilter === sk ? ' is-active' : ''}`}
                      aria-pressed={activeFilter === sk}
                      onClick={() => setActiveFilter(sk)}
                    >
                      {SEMANTIC_FILTER_LABEL[sk]}
                    </button>
                  ))}
                  {anyItemError ? (
                    <button
                      type="button"
                      className={`turn-tool-filter-btn${activeFilter === 'error' ? ' is-active' : ''}`}
                      aria-pressed={activeFilter === 'error'}
                      onClick={() => setActiveFilter('error')}
                    >
                      失败
                    </button>
                  ) : null}
                </div>
              ) : null}

              {filteredItems.length > 0 ? (
                <div className="turn-tool-list-scroll">
                  {filteredItems.map((item) => {
                    if (item.category === 'bash') {
                      return (
                        <ShellItemRow
                          key={item.toolCallId}
                          item={item}
                          defaultCardOpen={item.status === 'running' || item.isError}
                          effectiveRoot={effectiveRoot}
                          fallbackRunId={runId}
                          fallbackMessageId={messageId}
                        />
                      );
                    }
                    const sk = classifySemanticKind(item);
                    const toolLabel = buildToolLabel(item, sk);
                    return (
                      <GenericToolItemRow
                        key={item.toolCallId}
                        item={item}
                        toolLabel={toolLabel}
                        effectiveRoot={effectiveRoot}
                        fallbackRunId={runId}
                        fallbackMessageId={messageId}
                        onOpenFile={handleOpenFile}
                      />
                    );
                  })}
                </div>
              ) : null}
            </div>
          ) : null}
        </div>
      </div>
    </div>
  );
}
