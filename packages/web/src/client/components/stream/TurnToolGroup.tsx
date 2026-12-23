import type { ToolCategory, TurnTimelineToolCallItem } from '@agent-delegate/shared';
import {
  Check,
  ChevronDown,
  ChevronRight,
  Copy,
  Terminal,
  X,
} from 'lucide-react';
import { type ReactElement, useEffect, useMemo, useRef, useState } from 'react';
import { ApiClientError } from '../../lib/api-client.js';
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
  readonly isRunning?: boolean;
  readonly hasError?: boolean;
  readonly hasPendingPermission?: boolean;
  readonly defaultOpen?: boolean;
  readonly durationMs?: number;
  readonly channelId?: string | null;
  readonly workspaceId?: string | null;
  readonly effectiveRoot?: string | null;
  readonly subtaskId?: string;
  readonly runId?: string;
  readonly messageId?: number;
  readonly onOpenFilePath?: (filePath: string) => void;
}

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
  const targetPaths = extractTargetPathsFromInput(tc.input);
  const cmdFirstLine = command
    ?.split(/\r?\n/)
    .map((l) => l.trim())
    .find((l) => l.length > 0)
    ?.slice(0, 160);
  const summary =
    cmdFirstLine ??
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

type SemanticKind = 'bash' | 'read' | 'search' | 'web' | 'mcp' | 'edit';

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
): string {
  const trimmed = summary.trim();
  if (
    trimmed.length === 0 ||
    trimmed.toLowerCase() === toolLabel.trim().toLowerCase() ||
    trimmed.toLowerCase() === toolName.trim().toLowerCase()
  ) {
    return '…';
  }
  return toDisplayToolPath(trimmed, effectiveRoot);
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

function buildGroupLabel(
  items: readonly TurnToolItem[],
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
    return isGroupRunning ? '正在执行工具…' : '已调用工具';
  }

  const kindsInOrder: SemanticKind[] = [];
  const byKind = new Map<SemanticKind, TurnToolItem[]>();
  for (const item of items) {
    const sk = classifySemanticKind(item);
    if (!byKind.has(sk)) {
      kindsInOrder.push(sk);
      byKind.set(sk, []);
    }
    byKind.get(sk)!.push(item);
  }

  const anyItemExplicitRunning = items.some((item) => item.status === 'running');
  const allItemsExplicitFinished =
    items.length > 0 && items.every((item) => item.status === 'finished');
  const labelForKind = (sk: SemanticKind, kindItems: readonly TurnToolItem[]): string => {
    const kindRunning =
      kindItems.some((item) => item.status === 'running') ||
      (isGroupRunning && !anyItemExplicitRunning && !allItemsExplicitFinished);
    const fileCount = countUniqueFilesForItems(kindItems);
    switch (sk) {
      case 'bash':
        return kindRunning ? '正在运行命令…' : '运行了命令';
      case 'read':
        return kindRunning
          ? fileCount > 0
            ? `正在读取 ${fileCount} 个文件…`
            : '正在读取文件…'
          : `已读取 ${fileCount} 个文件`;
      case 'search':
        return kindRunning ? '正在搜索代码…' : '已搜索代码';
      case 'web':
        return kindRunning ? '正在搜索网页…' : '已搜索网页';
      case 'mcp':
        return kindRunning ? '正在调用工具…' : '已调用工具';
      case 'edit':
        return kindRunning
          ? fileCount > 0
            ? `正在编辑 ${fileCount} 个文件…`
            : '正在编辑文件…'
          : `已编辑 ${fileCount} 个文件`;
    }
  };

  if (kindsInOrder.length === 1) {
    const only = kindsInOrder[0]!;
    return labelForKind(only, byKind.get(only)!);
  }

  const parts = kindsInOrder.map((sk) => labelForKind(sk, byKind.get(sk)!));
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
  readonly fallbackRunId?: string;
  readonly fallbackMessageId?: number;
}

function ShellItemRow({
  item,
  defaultCardOpen,
  fallbackRunId,
  fallbackMessageId,
}: ShellItemRowProps): ReactElement {
  const [cardOpen, setCardOpen] = useState(defaultCardOpen);
  const [copiedCmd, setCopiedCmd] = useState(false);
  const [fullOutput, setFullOutput] = useState<string | null>(null);
  const [loadingFull, setLoadingFull] = useState(false);
  const [evictedNotice, setEvictedNotice] = useState<string | null>(null);
  const [fetchError, setFetchError] = useState<string | null>(null);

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

  async function handleCopyCmd(): Promise<void> {
    const ok = await copyText(commandText);
    if (ok) {
      setCopiedCmd(true);
      setTimeout(() => setCopiedCmd(false), 1800);
    }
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
        className="turn-tool-row"
        aria-expanded={cardOpen}
        onClick={() => setCardOpen((v) => !v)}
      >
        <span className="turn-tool-row-left">
          <Terminal size={14} strokeWidth={1.5} className="shrink-0" />
          <span className="truncate mono">{item.summary}</span>
        </span>
        <ChevronDown
          size={14}
          strokeWidth={1.5}
          className="shrink-0"
          style={cardOpen ? undefined : { transform: 'rotate(-90deg)' }}
        />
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
              aria-label={copiedCmd ? '已复制命令' : '复制命令'}
              onClick={() => {
                void handleCopyCmd();
              }}
            >
              {copiedCmd ? (
                <Check size={14} strokeWidth={1.5} />
              ) : (
                <Copy size={14} strokeWidth={1.5} />
              )}
              <span>{copiedCmd ? '已复制' : '复制'}</span>
            </button>
          </div>

          <div className="codex-shell-card-cmd">$ {commandText}</div>

          {displayOutput.length > 0 ? (
            <pre className="codex-shell-card-output">{displayOutput}</pre>
          ) : null}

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
                <span>失败</span>
              </span>
            ) : (
              <span className="row-xs text-success">
                <Check size={14} strokeWidth={1.5} />
                <span>成功</span>
              </span>
            )}
          </div>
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
  isRunning = false,
  hasError = false,
  hasPendingPermission = false,
  defaultOpen = false,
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

  const anyItemRunning = normalizedItems.some((item) => item.status === 'running');
  const anyItemError = normalizedItems.some((item) => item.isError);
  const isGroupRunning = isRunning || anyItemRunning;
  const effectiveHasError = hasError || anyItemError;

  const [manualOpen, setManualOpen] = useState<boolean | null>(null);
  const prevTurnKeyRef = useRef(turnKey);
  const prevRunningRef = useRef(isGroupRunning);

  useEffect(() => {
    if (prevTurnKeyRef.current !== turnKey) {
      prevTurnKeyRef.current = turnKey;
      setManualOpen(null);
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
    isGroupRunning ||
    effectiveHasError ||
    hasPendingPermission;

  if (!hasContent) {
    return null;
  }

  // 4-state fold priority:
  // 1) manualOpen !== null
  // 2) hasError || hasPendingPermission
  // 3) isGroupRunning
  // 4) completed defaultOpen (false)
  const isOpen =
    manualOpen !== null
      ? manualOpen
      : effectiveHasError || hasPendingPermission
        ? true
        : isGroupRunning
          ? true
          : defaultOpen;

  const baseLabel = buildGroupLabel(
    normalizedItems,
    isGroupRunning,
    hasPendingPermission,
    effectiveHasError,
  );
  const label =
    !isGroupRunning && durationMs !== undefined && durationMs >= 1000
      ? `${baseLabel} · 用时 ${formatThinkingDuration(durationMs, false)}`
      : baseLabel;
  const bashCount = normalizedItems.filter((i) => i.category === 'bash').length;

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
      <button
        type="button"
        className="turn-tool-group-toggle"
        aria-expanded={isOpen}
        onClick={() => setManualOpen(!isOpen)}
      >
        <ChevronRight
          size={13}
          strokeWidth={1.6}
          className="turn-thinking-chev"
          aria-hidden="true"
        />
        <span>{label}</span>
      </button>

      {isOpen ? (
        <div className="turn-tool-group-body">
          {normalizedItems.map((item) => {
            if (item.category === 'bash') {
              return (
                <ShellItemRow
                  key={item.toolCallId}
                  item={item}
                  defaultCardOpen={
                    bashCount === 1 || item.status === 'running' || item.isError
                  }
                  fallbackRunId={runId}
                  fallbackMessageId={messageId}
                />
              );
            }

            const sk = classifySemanticKind(item);
            const toolLabel = (() => {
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
                case 'web':
                  return 'Web';
                default:
                  return 'Tool';
              }
            })();

            const previewBadge = (() => {
              const raw = item.outputPreview?.trim() ?? '';
              if (raw.length > 0 && raw.length <= 24 && !raw.includes('\n')) {
                return raw;
              }
              return item.isError ? 'error' : 'ok';
            })();

            const paths = item.targetPaths ?? [];
            const displaySummary = toDisplayToolSummary(
              item.summary,
              toolLabel,
              item.toolName,
              effectiveRoot,
            );
            return (
              <div key={item.toolCallId} className="turn-tool-row">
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
                            onClick={() => handleOpenFile(displayPath)}
                          >
                            {displayPath}
                          </button>
                        );
                      })}
                    </div>
                  ) : (
                    <span
                      className={`turn-tool-row-args${item.isError ? ' text-danger' : ''}`}
                      title={displaySummary}
                    >
                      {displaySummary}
                    </span>
                  )}
                </div>
                {item.status === 'running' ? (
                  <span className="turn-tool-row-state shrink-0">执行中…</span>
                ) : item.isError ? (
                  <span className="turn-tool-row-state is-err shrink-0" aria-label="执行失败">
                    {previewBadge}
                  </span>
                ) : (
                  <span className="turn-tool-row-state is-ok shrink-0">{previewBadge}</span>
                )}
              </div>
            );
          })}
        </div>
      ) : null}
    </div>
  );
}
