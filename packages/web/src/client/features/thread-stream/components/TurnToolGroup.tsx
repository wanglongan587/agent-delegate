import { ChevronRight } from 'lucide-react';
import { type ReactElement, useEffect, useMemo, useRef, useState } from 'react';
import { formatThinkingDuration } from '../../../shared/lib/format-time.js';
import {
  type LegacyWorkTraceStep,
  toolCallEntryToTurnToolItem,
  type TurnToolItem,
} from '../../../shared/lib/turn-tool-item.js';
import { useAppStore } from '../../../shared/state/app-store.js';
import { useWorkbenchStore } from '../../file-workbench/model.js';
import {
  buildGroupLabel,
  buildLegacyItems,
  buildToolLabel,
  classifySemanticKind,
  SEMANTIC_FILTER_LABEL,
  SEMANTIC_ORDER,
  type SemanticKind,
} from './turn-tool-helpers.js';
import { GenericToolItemRow, ShellItemRow } from './TurnToolRows.js';

export { type LegacyWorkTraceStep, toolCallEntryToTurnToolItem, type TurnToolItem };

interface TurnToolGroupProps {
  readonly turnKey?: string | number;
  readonly items?: readonly TurnToolItem[];
  readonly legacySteps?: readonly LegacyWorkTraceStep[];
  readonly inspectedFiles?: readonly string[];
  readonly thinkingText?: string | null;
  readonly isRunning?: boolean;
  readonly hasError?: boolean;
  readonly hasPendingPermission?: boolean;
  readonly defaultOpen?: boolean;
  readonly potetoMode?: boolean;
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
  potetoMode = false,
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
  // 3) potetoMode keeps routine running tool groups collapsed until expanded
  // 4) isGroupRunning (keep collapsed if thinking-only with no tools)
  // 5) completed defaultOpen (false)
  const isOpen =
    embedded ||
    (manualOpen !== null
      ? manualOpen
      : effectiveHasError || hasPendingPermission
        ? true
        : potetoMode
          ? false
          : isGroupRunning && normalizedItems.length > 0
            ? true
            : defaultOpen);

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
    <div className="turn-tool-group" data-poteto-mode={potetoMode ? 'true' : undefined}>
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
