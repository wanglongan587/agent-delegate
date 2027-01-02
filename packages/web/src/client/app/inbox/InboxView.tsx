import {
  ArrowUpDown,
  Folder,
  FolderGit2,
  GitBranch,
  Globe,
  Moon,
  Plus,
  RefreshCw,
  RotateCcw,
  Sun,
  Users,
} from 'lucide-react';
import { type ReactElement, useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { formatFullTimestamp, formatRelativeTime } from '../../shared/lib/format-time.js';
import { hasBroBriefContent } from '../../shared/lib/inbox-model.js';
import { getVocab } from '../../shared/lib/vocab.js';
import { useAppStore } from '../../shared/state/app-store.js';
import { rememberNavigationOrigin } from '../../shared/state/navigation-origin.js';
import { usePaletteStore } from '../../shared/state/palette-store.js';
import { Button } from '../../shared/ui/index.js';
import { SidebarToggleButton } from '../../shared/ui/StageHeaderChrome.js';
import { useChatStore } from '../../features/thread-stream/model.js';
import { createNewRoom, createNewThread } from '../ui-actions.js';
import { BroBriefSummary } from './BroBriefSummary.js';
import type { DeskGroup, DeskQueueItem } from './inbox-desk-helpers.js';
import { useInboxStore } from './inbox-store.js';
import type { ResolvedInboxEntry } from './inbox-store-types.js';
import { InboxConfirmDialog } from './InboxConfirmDialog.js';
import { InboxDecisionPanel } from './InboxDecisionPanel.js';
import { InboxEmptyState, InboxQueueList } from './InboxQueueList.js';
import { InboxRunningStrip } from './InboxRunningStrip.js';
import { useInboxDeskActions } from './useInboxDeskActions.js';

export function InboxView(): ReactElement {
  const workspaces = useAppStore((s) => s.workspaces);
  const selectedWorkspaceId = useAppStore((s) => s.selectedWorkspaceId);
  const rosterAgents = useAppStore((s) => s.rosterAgents);
  const effectiveTheme = useAppStore((s) => s.theme);
  const clockNowMs = useAppStore((s) => s.clockNowMs);
  const setThemePreference = useAppStore((s) => s.setThemePreference);
  const requestGuardedAction = useAppStore((s) => s.requestGuardedAction);
  const channelsByWorkspace = useChatStore((s) => s.channelsByWorkspace);

  const model = useInboxStore((s) => s.model);
  const resolvedHistory = useInboxStore((s) => s.resolvedHistory);
  const loading = useInboxStore((s) => s.loading);
  const error = useInboxStore((s) => s.error);
  const activeRunsCoverage = useInboxStore((s) => s.activeRunsCoverage);
  const loadingMoreCoverage = useInboxStore((s) => s.loadingMoreCoverage);
  const hasStaleData = useInboxStore((s) => s.hasStaleData);
  const lastRefreshedAt = useInboxStore((s) => s.lastRefreshedAt);
  const activeSnoozedCardIds = useInboxStore((s) => s.activeSnoozedCardIds);
  const brief = useInboxStore((s) => s.brief);
  const awayBannerOpen = useInboxStore((s) => s.awayBannerOpen);
  const awaySince = useInboxStore((s) => s.awaySince);
  const permissionLifecycleById = useInboxStore((s) => s.permissionLifecycleById);
  const refresh = useInboxStore((s) => s.refresh);
  const loadMoreCoverage = useInboxStore((s) => s.loadMoreCoverage);
  const dismiss = useInboxStore((s) => s.dismiss);
  const restoreSnoozed = useInboxStore((s) => s.restoreSnoozed);
  const dismissBrief = useInboxStore((s) => s.dismissBrief);
  const requestPlanAdjust = useInboxStore((s) => s.requestPlanAdjust);
  const steer = useInboxStore((s) => s.steer);
  const openThread = useInboxStore((s) => s.openThread);

  const [group, setGroup] = useState<DeskGroup>('now');
  const [selectedId, setSelectedId] = useState<string | null>(null);
  const [sortNewest, setSortNewest] = useState(false);
  const [activityFolded, setActivityFolded] = useState(false);
  const [stalledSteerOpen, setStalledSteerOpen] = useState(false);
  const [runningSteerId, setRunningSteerId] = useState<string | null>(null);
  const [selectionRequest, setSelectionRequest] = useState(0);

  const viewRef = useRef<HTMLElement>(null);
  const revealDecisionRef = useRef(false);
  const focusTicketIdRef = useRef<string | null>(null);

  const activeWorkspace = useMemo(
    () => workspaces.find((w) => w.id === selectedWorkspaceId) ?? workspaces[0] ?? null,
    [workspaces, selectedWorkspaceId],
  );
  const vocab = useMemo(() => getVocab(activeWorkspace), [activeWorkspace]);
  const workspaceNameById = useMemo(
    () => new Map(workspaces.map((w) => [w.id, w.name])),
    [workspaces],
  );
  const monogramByName = useMemo(() => {
    const map = new Map<string, string>();
    for (const agent of rosterAgents) {
      if (agent.monogram) map.set(agent.displayName.trim(), agent.monogram);
    }
    return map;
  }, [rosterAgents]);

  const clockDate = useMemo(() => {
    const wall = Date.now();
    return new Date(Math.abs(clockNowMs - wall) > 5000 ? clockNowMs : wall);
  }, [clockNowMs]);

  const autoApproveByChannelId = useMemo(() => {
    const map: Record<string, boolean> = {};
    for (const list of Object.values(channelsByWorkspace)) {
      for (const ch of list) map[ch.id] = Boolean(ch.autoApprovePlans);
    }
    return map;
  }, [channelsByWorkspace]);

  const visibleItems: readonly DeskQueueItem[] = useMemo(() => {
    if (group === 'history') {
      return resolvedHistory.map((entry: ResolvedInboxEntry) => ({
        id: `history:${entry.card.id}`,
        card: entry.card,
        outcome: entry.outcome,
        resolvedAt: entry.resolvedAt,
      }));
    }
    const source = group === 'now' ? model.blocking : model.later;
    const ordered = sortNewest
      ? [...source].sort((a, b) => Date.parse(b.createdAt) - Date.parse(a.createdAt))
      : source;
    return ordered.map((card) => ({ id: card.id, card }));
  }, [group, model.blocking, model.later, resolvedHistory, sortNewest]);

  const activeItem: DeskQueueItem | null = useMemo(() => {
    if (visibleItems.length === 0) return null;
    return visibleItems.find((item) => item.id === selectedId) ?? visibleItems[0] ?? null;
  }, [visibleItems, selectedId]);

  useEffect(() => {
    setStalledSteerOpen(false);
  }, [activeItem?.id]);

  const {
    confirmAction,
    setConfirmAction,
    busyKeys,
    errorByCardId,
    dirtyConflictByPlanId,
    copiedCardId,
    clearCardError,
    advanceSelectionAfter,
    navigateToThread,
    runPermissionDecision,
    runPlanApprove,
    runConflictDelegate,
    runOpenReview,
    runOpenDropDialog,
    runToggleAutoApprove,
    handleCopyCommand,
    handleConfirmAccept,
  } = useInboxDeskActions({
    visibleItems,
    activeItem,
    selectedId,
    setSelectedId,
  });

  const requestSelection = useCallback((id: string, focusTicket = false): void => {
    revealDecisionRef.current = true;
    focusTicketIdRef.current = focusTicket ? id : null;
    setSelectedId(id);
    setSelectionRequest((request) => request + 1);
  }, []);

  useEffect(() => {
    if (selectionRequest === 0) return;
    const shouldRevealDecision = revealDecisionRef.current;
    const focusTicketId = focusTicketIdRef.current;
    revealDecisionRef.current = false;
    focusTicketIdRef.current = null;
    const root = viewRef.current;
    if (root === null) return;
    const desk = root.querySelector<HTMLElement>('.desk');
    const deskWidth = desk?.getBoundingClientRect().width ?? 0;
    const usesSingleColumnQueue =
      deskWidth > 0
        ? deskWidth <= 760
        : typeof globalThis.window !== 'undefined' && globalThis.window.innerWidth < 768;
    if (shouldRevealDecision && usesSingleColumnQueue) {
      const decision = root.querySelector<HTMLElement>('.desk-decision');
      if (typeof decision?.scrollIntoView === 'function') {
        decision.scrollIntoView({ block: 'nearest' });
      }
    }
    if (focusTicketId !== null && focusTicketId === activeItem?.id) {
      const ticket = Array.from(root.querySelectorAll<HTMLButtonElement>('[data-ticket-id]')).find(
        (element) => element.dataset.ticketId === focusTicketId,
      );
      ticket?.focus({ preventScroll: true });
    }
  }, [activeItem?.id, selectionRequest]);

  useEffect(() => {
    if (typeof globalThis.document === 'undefined') return;
    const onKeyDown = (event: KeyboardEvent): void => {
      if (
        confirmAction !== null ||
        usePaletteStore.getState().open ||
        event.ctrlKey ||
        event.metaKey ||
        event.altKey ||
        event.isComposing ||
        event.keyCode === 229
      ) {
        return;
      }
      if (globalThis.document.querySelector('[aria-modal="true"], dialog[open]') !== null) return;
      const target = event.target;
      if (
        target instanceof HTMLElement &&
        target.closest('input, textarea, select, [contenteditable], dialog[open]') !== null
      ) {
        return;
      }
      if (event.key !== 'ArrowDown' && event.key !== 'ArrowUp') return;
      if (visibleItems.length === 0) return;
      event.preventDefault();
      const idx = activeItem !== null ? visibleItems.findIndex((x) => x.id === activeItem.id) : 0;
      const delta = event.key === 'ArrowDown' ? 1 : -1;
      const nextItem = visibleItems[(idx + delta + visibleItems.length) % visibleItems.length];
      if (nextItem !== undefined) requestSelection(nextItem.id, true);
    };
    globalThis.document.addEventListener('keydown', onKeyDown);
    return () => globalThis.document.removeEventListener('keydown', onKeyDown);
  }, [activeItem, confirmAction, requestSelection, visibleItems]);

  function handleToggleTheme(): void {
    const target = effectiveTheme === 'dark' ? 'light' : 'dark';
    const systemIsDark =
      typeof globalThis.window !== 'undefined' &&
      typeof globalThis.window.matchMedia === 'function' &&
      globalThis.window.matchMedia('(prefers-color-scheme: dark)').matches;
    const systemTheme = systemIsDark ? 'dark' : 'light';
    setThemePreference(target === systemTheme ? 'system' : target);
  }

  const hasCompletedInitialScan =
    lastRefreshedAt !== null || (activeRunsCoverage !== null && !loading);
  const isInitialLoading =
    (loading && lastRefreshedAt === null) || (!hasCompletedInitialScan && error === null);
  const scanIncomplete =
    error !== null || hasStaleData || (activeRunsCoverage !== null && !activeRunsCoverage.complete);
  const runningRows = useMemo(() => model.running.filter((r) => !r.stalled), [model.running]);

  return (
    <section
      ref={viewRef}
      id="view-inbox"
      className="view-panel inbox-desk-shell"
      aria-label="收件箱决策工作区"
    >
      <header className="desk-head">
        <div className="desk-head-left">
          <SidebarToggleButton />
          {activeWorkspace !== null ? (
            <span className="desk-repo" title={`${activeWorkspace.name} / ${vocab.envMeta}`}>
              {activeWorkspace.kind === 'virtual' ? (
                <Globe size={15} strokeWidth={1.6} aria-hidden="true" />
              ) : vocab.isFolder ? (
                <Folder size={15} strokeWidth={1.6} aria-hidden="true" />
              ) : (
                <FolderGit2 size={15} strokeWidth={1.6} aria-hidden="true" />
              )}
              <span>{activeWorkspace.name}</span>
              <span className="desk-sep" aria-hidden="true">
                /
              </span>
              {!vocab.isFolder && activeWorkspace.kind !== 'virtual' ? (
                <GitBranch size={14} strokeWidth={1.6} aria-hidden="true" />
              ) : null}
              <span
                className={vocab.headInfo.isError ? 'text-danger' : undefined}
                title={vocab.headInfo.detail}
              >
                {vocab.branchBadgeLabel}
              </span>
            </span>
          ) : null}
        </div>

        <div className="desk-head-actions">
          <button
            type="button"
            className="btn btn--ghost btn--icon"
            title={effectiveTheme === 'dark' ? '切换到浅色主题' : '切换到深色主题'}
            aria-label={effectiveTheme === 'dark' ? '切换到浅色主题' : '切换到深色主题'}
            onClick={handleToggleTheme}
          >
            {effectiveTheme === 'dark' ? (
              <Sun size={16} strokeWidth={1.6} />
            ) : (
              <Moon size={16} strokeWidth={1.6} />
            )}
          </button>
          <Button size="sm" data-act="desk-new-room" onClick={() => createNewRoom()}>
            <Users size={14} strokeWidth={1.6} />
            <span>新圆桌</span>
          </Button>
          <Button
            size="sm"
            variant="primary"
            data-act="desk-new-thread"
            onClick={() => createNewThread()}
          >
            <Plus size={14} strokeWidth={1.7} />
            <span>新对话</span>
          </Button>
        </div>
      </header>

      <div className="desk-scroll scroller">
        <div className="desk">
          <MemoryConflicts />
          {(brief !== null &&
            (brief.lines.length > 0 || brief.waitingCount > 0 || hasBroBriefContent(brief.bro))) ||
          (awayBannerOpen && model.attentionCount > 0) ? (
            <div className="desk-brief" role="status">
              <div className="desk-brief__main">
                <strong>
                  {brief !== null && brief.lines.length > 0
                    ? `离开 ${brief.awayMinutes} 分钟，${brief.lines.map((l) => l.text).join(' · ')}`
                    : brief !== null && hasBroBriefContent(brief.bro)
                      ? `离开 ${brief.awayMinutes} 分钟，/bro 晨会简报如下`
                      : brief !== null
                        ? `离开 ${brief.awayMinutes} 分钟，${brief.waitingCount} 件事等你处理`
                        : awaySince !== null
                          ? `离开期间没有新增变化，当前仍有 ${model.attentionCount} 项阻塞待办`
                          : `当前有 ${model.attentionCount} 项阻塞待办正在等你处理`}
                </strong>
                <BroBriefSummary
                  bro={brief?.bro}
                  onOpenLessons={(workspaceId, lessonId) => {
                    useAppStore.getState().openMemoryStudio({ workspaceId, lessonId });
                  }}
                />
              </div>
              <Button size="sm" variant="ghost" onClick={dismissBrief}>
                知道了
              </Button>
            </div>
          ) : null}

          {error !== null || hasStaleData ? (
            <div
              className="inbox-error"
              role="alert"
              data-testid="inbox-error-bar"
              style={{ marginBottom: 16 }}
            >
              <span>
                {error ?? '部分数据源上次刷新未完成，当前展示的是上次已知快照。'}
                {lastRefreshedAt !== null ? (
                  <span className="muted" title={formatFullTimestamp(lastRefreshedAt)}>
                    {' '}
                    · 上次同步 {formatRelativeTime(lastRefreshedAt, clockDate)}
                  </span>
                ) : null}
              </span>
              <Button
                size="sm"
                variant="ghost"
                data-act="inbox-retry"
                loading={loading}
                onClick={() => void refresh()}
              >
                <RefreshCw size={13} strokeWidth={1.6} />
                <span>重试</span>
              </Button>
            </div>
          ) : null}

          <div className="desk-bar">
            <h1>收件箱</h1>
            <div className="desk-groups" role="tablist" aria-label="收件箱分类">
              {(
                [
                  ['now', '需要你', model.blocking.length],
                  ['later', '稍后查看', model.later.length],
                  ['history', '已处理', resolvedHistory.length],
                ] as const
              ).map(([id, label, count]) => (
                <button
                  key={id}
                  type="button"
                  role="tab"
                  aria-selected={group === id}
                  data-desk-group={id}
                  className={`desk-group-btn${id === 'now' && count > 0 ? ' is-blocking' : ''}`}
                  onClick={() => {
                    setGroup(id);
                    setSelectedId(null);
                  }}
                >
                  <span>{label}</span>
                  <span
                    className={`desk-group-count mono${id === 'now' && group === 'now' ? ' attend-count-inline' : ''}`}
                    title={
                      id !== 'history' && isInitialLoading
                        ? '正在扫描待处理事项'
                        : id !== 'history' && scanIncomplete
                          ? `已扫描范围内 ${count} 项，扫描未完成`
                          : undefined
                    }
                    aria-label={
                      id !== 'history' && isInitialLoading
                        ? '正在扫描待处理事项'
                        : id !== 'history' && scanIncomplete
                          ? `已扫描范围内 ${count} 项，扫描未完成`
                          : `${count} 项`
                    }
                  >
                    {id !== 'history' && isInitialLoading && count === 0
                      ? '…'
                      : `${count}${id !== 'history' && scanIncomplete && count === 0 ? '?' : ''}`}
                  </span>
                </button>
              ))}
            </div>

            {group === 'later' && activeSnoozedCardIds.length > 0 ? (
              <button
                type="button"
                className="btn btn--ghost btn--sm"
                data-act="restore-snoozed"
                onClick={() => restoreSnoozed()}
              >
                <RotateCcw size={13} strokeWidth={1.6} aria-hidden="true" />
                <span>已暂缓 {activeSnoozedCardIds.length} 项 · 恢复</span>
              </button>
            ) : null}

            {group !== 'history' ? (
              <button
                type="button"
                className="btn btn--ghost btn--sm desk-sort"
                data-act="desk-sort"
                onClick={() => setSortNewest((prev) => !prev)}
              >
                <ArrowUpDown size={14} strokeWidth={1.6} aria-hidden="true" />
                <span>{sortNewest ? '最新优先' : '优先级'}</span>
              </button>
            ) : null}
          </div>

          {activeItem === null ? (
            <InboxEmptyState
              group={group}
              resolvedHistoryCount={resolvedHistory.length}
              activeSnoozedCount={activeSnoozedCardIds.length}
              coverage={activeRunsCoverage}
              error={error}
              hasStaleData={hasStaleData}
              loading={loading}
              initialLoading={isInitialLoading}
              loadingMoreCoverage={loadingMoreCoverage}
              onSelectGroup={(next) => {
                setGroup(next);
                setSelectedId(null);
              }}
              onRestoreSnoozed={() => restoreSnoozed()}
              onRetry={() => void refresh()}
              onLoadMoreCoverage={() => void loadMoreCoverage()}
              onNewThread={() => createNewThread()}
            />
          ) : (
            <div className="desk-split">
              <InboxQueueList
                items={visibleItems}
                activeItemId={activeItem.id}
                group={group}
                clockDate={clockDate}
                onSelectItem={requestSelection}
              />

              <InboxDecisionPanel
                item={activeItem}
                workspaces={workspaces}
                workspaceNameById={workspaceNameById}
                monogramByName={monogramByName}
                blockingCards={model.blocking}
                permissionLifecycleById={permissionLifecycleById}
                clockDate={clockDate}
                autoApproveByChannelId={autoApproveByChannelId}
                isBusy={Boolean(busyKeys[activeItem.card.id])}
                detailError={errorByCardId[activeItem.card.id] ?? null}
                dirtyConflictPlanId={
                  activeItem.card.kind === 'plan' &&
                  activeItem.card.planId !== null &&
                  dirtyConflictByPlanId[activeItem.card.planId] === true
                    ? activeItem.card.planId
                    : null
                }
                copiedCmd={copiedCardId === activeItem.card.id}
                stalledSteerOpen={stalledSteerOpen}
                onClearDetailErrorAndRefresh={() => {
                  clearCardError(activeItem.card.id);
                  void refresh();
                }}
                onCopyCommand={(cmd) => void handleCopyCommand(activeItem.card.id, cmd)}
                onNavigateToThread={navigateToThread}
                onRequestConfirm={setConfirmAction}
                onPermissionDecision={(card, decision) =>
                  void runPermissionDecision(card, decision)
                }
                onPlanApprove={(card, baselineMode) => void runPlanApprove(card, baselineMode)}
                onPlanAdjust={(card) => {
                  requestGuardedAction(() => {
                    rememberNavigationOrigin();
                    requestPlanAdjust(card);
                  });
                }}
                onToggleAutoApprove={(channelId, enabled) =>
                  void runToggleAutoApprove(activeItem.card.id, channelId, enabled)
                }
                onSelectItem={requestSelection}
                onOpenReview={(card) => requestGuardedAction(() => void runOpenReview(card))}
                onOpenDropDialog={(card) => void runOpenDropDialog(card)}
                onConflictDelegate={(card) => void runConflictDelegate(card)}
                onToggleStalledSteer={() => setStalledSteerOpen((v) => !v)}
                onCancelStalledSteer={() => setStalledSteerOpen(false)}
                onSteerChannel={async (chId, prompt) => {
                  await steer(chId, prompt);
                  setStalledSteerOpen(false);
                }}
                onDismissCard={(cardId) => {
                  dismiss(cardId);
                  advanceSelectionAfter(cardId);
                }}
              />
            </div>
          )}

          <InboxRunningStrip
            rows={runningRows}
            folded={activityFolded}
            steeringRowId={runningSteerId}
            monogramByName={monogramByName}
            coverage={activeRunsCoverage}
            loadingMoreCoverage={loadingMoreCoverage}
            onToggleFold={() => setActivityFolded((prev) => !prev)}
            onRetry={() => void refresh()}
            onLoadMoreCoverage={() => void loadMoreCoverage()}
            onOpenThread={(channelId, workspaceId) => {
              requestGuardedAction(() => {
                rememberNavigationOrigin();
                openThread(channelId, workspaceId);
              });
            }}
            onToggleSteerRow={(rowId) =>
              setRunningSteerId((prev) => (prev === rowId ? null : rowId))
            }
            onCancelSteerRow={() => setRunningSteerId(null)}
            onSteerRow={async (chId, prompt) => {
              await steer(chId, prompt);
              setRunningSteerId(null);
            }}
            onRequestStop={setConfirmAction}
          />
        </div>
      </div>

      <InboxConfirmDialog
        action={confirmAction}
        onCancel={() => setConfirmAction(null)}
        onAccept={handleConfirmAccept}
      />
    </section>
  );
}
function MemoryConflicts() {
  const conflicts = useAppStore((s) => s.memoryConflicts);
  const workspaces = useAppStore((s) => s.workspaces);
  return (
    <>
      {conflicts.map((c) => {
        const ws = workspaces.find((w) => w.id === c.workspaceId);
        return ws ? (
          <div className="routing-hint-bar" key={c.workspaceId + ':' + c.entryId}>
            <strong>{ws.name} · 长期约定有冲突</strong>
            <Button size="sm" onClick={() => useAppStore.getState().openMemoryStudio(c)}>
              查看并决定
            </Button>
          </div>
        ) : null;
      })}
    </>
  );
}
