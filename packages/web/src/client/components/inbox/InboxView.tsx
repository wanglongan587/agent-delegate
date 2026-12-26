import type { PermissionDecision } from '@agent-delegate/contracts';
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
import {
  type ReactElement,
  useCallback,
  useEffect,
  useMemo,
  useRef,
  useState,
} from 'react';
import { formatFullTimestamp, formatRelativeTime } from '../../shared/lib/format-time.js';
import type {
  ConflictInboxCard,
  DeliveryInboxCard,
  InboxCard,
  PermissionInboxCard,
  PlanInboxCard,
} from '../../shared/lib/inbox-model.js';
import { getVocab } from '../../shared/lib/vocab.js';
import { useAppStore } from '../../shared/state/app-store.js';
import { useChatStore } from '../../stores/chat-store.js';
import {
  isExpiredOrStaleError,
  useInboxStore,
  type ResolvedInboxEntry,
} from '../../stores/inbox-store.js';
import { usePaletteStore } from '../../shared/state/palette-store.js';
import {
  createNewRoom,
  createNewThread,
  rememberNavigationOrigin,
} from '../../stores/ui-actions.js';
import { SidebarToggleButton } from '../layout/StageHeader.js';
import { Button } from '../../shared/ui/index.js';
import {
  type ConfirmAction,
  type DeskGroup,
  type DeskQueueItem,
} from './inbox-desk-helpers.js';
import { InboxConfirmDialog } from './InboxConfirmDialog.js';
import { InboxDecisionPanel } from './InboxDecisionPanel.js';
import { InboxEmptyState, InboxQueueList } from './InboxQueueList.js';
import { InboxRunningStrip } from './InboxRunningStrip.js';

/**
 * 方案 A 双栏队列收件箱（v6 定稿设计）。
 * 100% 绑定真实 store 与后端契约：左栏待办队列，右栏单事项决策详情，底部可折叠「正在运行」单行条。
 */
export function InboxView(): ReactElement {
  const workspaces = useAppStore((s) => s.workspaces);
  const selectedWorkspaceId = useAppStore((s) => s.selectedWorkspaceId);
  const rosterAgents = useAppStore((s) => s.rosterAgents);
  const effectiveTheme = useAppStore((s) => s.theme);
  const clockNowMs = useAppStore((s) => s.clockNowMs);
  const setThemePreference = useAppStore((s) => s.setThemePreference);
  const pushNotification = useAppStore((s) => s.pushNotification);
  const requestGuardedAction = useAppStore((s) => s.requestGuardedAction);
  const channelsByWorkspace = useChatStore((s) => s.channelsByWorkspace);
  const updateChannel = useChatStore((s) => s.updateChannel);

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
  const resolvePermission = useInboxStore((s) => s.resolvePermission);
  const approvePlan = useInboxStore((s) => s.approvePlan);
  const cancelPlan = useInboxStore((s) => s.cancelPlan);
  const requestPlanAdjust = useInboxStore((s) => s.requestPlanAdjust);
  const askAgentResolveConflict = useInboxStore((s) => s.askAgentResolveConflict);
  const openReview = useInboxStore((s) => s.openReview);
  const openDropDialog = useInboxStore((s) => s.openDropDialog);
  const steer = useInboxStore((s) => s.steer);
  const stop = useInboxStore((s) => s.stop);
  const openThread = useInboxStore((s) => s.openThread);
  const focusStreamCard = useInboxStore((s) => s.focusStreamCard);

  const [group, setGroup] = useState<DeskGroup>('now');
  const [selectedId, setSelectedId] = useState<string | null>(null);
  const [sortNewest, setSortNewest] = useState(false);
  const [activityFolded, setActivityFolded] = useState(false);
  const [confirmAction, setConfirmAction] = useState<ConfirmAction | null>(null);
  const [busyKeys, setBusyKeys] = useState<Readonly<Record<string, boolean>>>({});
  const [errorByCardId, setErrorByCardId] = useState<Readonly<Record<string, string>>>({});
  const [dirtyConflictByPlanId, setDirtyConflictByPlanId] = useState<Readonly<Record<string, boolean>>>({});
  const [copiedCardId, setCopiedCardId] = useState<string | null>(null);
  const [stalledSteerOpen, setStalledSteerOpen] = useState(false);
  const [runningSteerId, setRunningSteerId] = useState<string | null>(null);
  const [selectionRequest, setSelectionRequest] = useState(0);

  const inFlightByKeyRef = useRef<Map<string, number>>(new Map());
  const reqSeqRef = useRef(0);
  const activeCardIdRef = useRef<string | null>(null);
  const selectedIdRef = useRef<string | null>(null);
  const copyTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  const viewRef = useRef<HTMLElement>(null);
  const revealDecisionRef = useRef(false);
  const focusTicketIdRef = useRef<string | null>(null);

  useEffect(() => {
    return () => {
      if (copyTimerRef.current !== null) {
        clearTimeout(copyTimerRef.current);
      }
    };
  }, []);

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
      if (agent.monogram) {
        map.set(agent.displayName.trim(), agent.monogram);
      }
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
      for (const ch of list) {
        map[ch.id] = Boolean(ch.autoApprovePlans);
      }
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
    if (visibleItems.length === 0) {
      return null;
    }
    return visibleItems.find((item) => item.id === selectedId) ?? visibleItems[0] ?? null;
  }, [visibleItems, selectedId]);

  activeCardIdRef.current = activeItem?.card.id ?? null;
  selectedIdRef.current = selectedId;

  useEffect(() => {
    setStalledSteerOpen(false);
  }, [activeItem?.id]);

  const beginCardRequest = useCallback((key: string): number | null => {
    if (inFlightByKeyRef.current.has(key)) {
      return null;
    }
    const seq = ++reqSeqRef.current;
    inFlightByKeyRef.current.set(key, seq);
    setBusyKeys((prev) => ({ ...prev, [key]: true }));
    return seq;
  }, []);

  const isLatestCardRequest = useCallback((key: string, seq: number): boolean => {
    return inFlightByKeyRef.current.get(key) === seq;
  }, []);

  const finishCardRequest = useCallback((key: string, seq: number): void => {
    if (inFlightByKeyRef.current.get(key) === seq) {
      inFlightByKeyRef.current.delete(key);
      setBusyKeys((prev) => {
        if (!(key in prev)) {
          return prev;
        }
        const next = { ...prev };
        delete next[key];
        return next;
      });
    }
  }, []);

  const clearCardError = useCallback((cardId: string): void => {
    setErrorByCardId((prev) => {
      if (!(cardId in prev)) {
        return prev;
      }
      const next = { ...prev };
      delete next[cardId];
      return next;
    });
  }, []);

  const setCardError = useCallback((cardId: string, message: string): void => {
    setErrorByCardId((prev) => ({ ...prev, [cardId]: message }));
  }, []);

  const requestSelection = useCallback((id: string, focusTicket = false): void => {
    revealDecisionRef.current = true;
    focusTicketIdRef.current = focusTicket ? id : null;
    setSelectedId(id);
    setSelectionRequest((request) => request + 1);
  }, []);

  useEffect(() => {
    if (selectionRequest === 0) {
      return;
    }
    const shouldRevealDecision = revealDecisionRef.current;
    const focusTicketId = focusTicketIdRef.current;
    revealDecisionRef.current = false;
    focusTicketIdRef.current = null;
    const root = viewRef.current;
    if (root === null) {
      return;
    }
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
      const ticket = Array.from(
        root.querySelectorAll<HTMLButtonElement>('[data-ticket-id]'),
      ).find((element) => element.dataset.ticketId === focusTicketId);
      ticket?.focus({ preventScroll: true });
    }
  }, [activeItem?.id, selectionRequest]);

  // Keyboard ↑ / ↓ navigation across queue items
  useEffect(() => {
    if (typeof globalThis.document === 'undefined') {
      return;
    }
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
      if (globalThis.document.querySelector('[aria-modal="true"], dialog[open]') !== null) {
        return;
      }
      const target = event.target;
      if (
        target instanceof HTMLElement &&
        target.closest('input, textarea, select, [contenteditable], dialog[open]') !== null
      ) {
        return;
      }
      if (event.key !== 'ArrowDown' && event.key !== 'ArrowUp') {
        return;
      }
      if (visibleItems.length === 0) {
        return;
      }
      event.preventDefault();
      const idx = activeItem !== null ? visibleItems.findIndex((x) => x.id === activeItem.id) : 0;
      const delta = event.key === 'ArrowDown' ? 1 : -1;
      const nextItem = visibleItems[(idx + delta + visibleItems.length) % visibleItems.length];
      if (nextItem !== undefined) {
        requestSelection(nextItem.id, true);
      }
    };
    globalThis.document.addEventListener('keydown', onKeyDown);
    return () => globalThis.document.removeEventListener('keydown', onKeyDown);
  }, [activeItem, confirmAction, requestSelection, visibleItems]);

  const advanceSelectionAfter = useCallback(
    (resolvedCardId: string) => {
      const idx = visibleItems.findIndex((item) => item.id === resolvedCardId);
      if (idx === -1) {
        return;
      }
      const next = visibleItems[idx + 1] ?? visibleItems[idx - 1] ?? null;
      setSelectedId(next?.id ?? null);
    },
    [visibleItems],
  );

  function handleToggleTheme(): void {
    const target = effectiveTheme === 'dark' ? 'light' : 'dark';
    const systemIsDark =
      typeof globalThis.window !== 'undefined' &&
      typeof globalThis.window.matchMedia === 'function' &&
      globalThis.window.matchMedia('(prefers-color-scheme: dark)').matches;
    const systemTheme = systemIsDark ? 'dark' : 'light';
    setThemePreference(target === systemTheme ? 'system' : target);
  }

  function navigateToThread(card: InboxCard): void {
    if (card.channelId === null) {
      return;
    }
    requestGuardedAction(() => {
      rememberNavigationOrigin();
      if (card.kind === 'permission') {
        focusStreamCard({
          cardId: card.id,
          requestId: card.requestId,
          channelId: card.channelId!,
        });
      }
      openThread(card.channelId, card.workspaceId);
    });
  }

  async function runPermissionDecision(
    card: PermissionInboxCard,
    decision: PermissionDecision,
  ): Promise<void> {
    const seq = beginCardRequest(card.id);
    if (seq === null) {
      return;
    }
    clearCardError(card.id);
    try {
      await resolvePermission(card.requestId, decision);
      if (activeCardIdRef.current === card.id || selectedIdRef.current === card.id) {
        advanceSelectionAfter(card.id);
      }
    } catch (err) {
      if (isLatestCardRequest(card.id, seq)) {
        setCardError(
          card.id,
          isExpiredOrStaleError(err)
            ? '该权限请求已过期或已在其他位置处理，不可重复操作。请刷新同步状态。'
            : err instanceof Error
              ? err.message
              : '权限审批失败，请稍后重试。',
        );
      }
    } finally {
      finishCardRequest(card.id, seq);
    }
  }

  async function runPlanApprove(
    card: PlanInboxCard,
    baselineMode?: 'clean_head' | 'dirty_snapshot',
  ): Promise<void> {
    if (card.planId === null) {
      return;
    }
    const planId = card.planId;
    const seq = beginCardRequest(card.id);
    if (seq === null) {
      return;
    }
    clearCardError(card.id);
    try {
      const outcome = await approvePlan(planId, baselineMode);
      if (!outcome.ok) {
        if (isLatestCardRequest(card.id, seq)) {
          setDirtyConflictByPlanId((prev) => ({ ...prev, [planId]: true }));
        }
      } else {
        setDirtyConflictByPlanId((prev) => {
          if (!(planId in prev)) return prev;
          const next = { ...prev };
          delete next[planId];
          return next;
        });
        if (activeCardIdRef.current === card.id || selectedIdRef.current === card.id) {
          advanceSelectionAfter(card.id);
        }
      }
    } catch (err) {
      if (isLatestCardRequest(card.id, seq)) {
        setCardError(
          card.id,
          isExpiredOrStaleError(err)
            ? '该计划状态已变化或已处理，不可重复审批。请刷新同步状态。'
            : err instanceof Error
              ? err.message
              : '批准计划失败，请重试。',
        );
      }
    } finally {
      finishCardRequest(card.id, seq);
    }
  }

  async function runPlanCancel(card: PlanInboxCard): Promise<void> {
    if (card.planId === null) {
      return;
    }
    const seq = beginCardRequest(card.id);
    if (seq === null) {
      return;
    }
    clearCardError(card.id);
    try {
      await cancelPlan(card.planId);
      if (activeCardIdRef.current === card.id || selectedIdRef.current === card.id) {
        advanceSelectionAfter(card.id);
      }
    } catch (err) {
      if (isLatestCardRequest(card.id, seq)) {
        setCardError(card.id, err instanceof Error ? err.message : '取消计划失败，请重试。');
      }
    } finally {
      finishCardRequest(card.id, seq);
    }
  }

  async function runConflictDelegate(card: ConflictInboxCard): Promise<void> {
    const seq = beginCardRequest(card.id);
    if (seq === null) {
      return;
    }
    clearCardError(card.id);
    try {
      await askAgentResolveConflict(card);
      if (activeCardIdRef.current === card.id || selectedIdRef.current === card.id) {
        advanceSelectionAfter(card.id);
      }
    } catch (err) {
      if (isLatestCardRequest(card.id, seq)) {
        setCardError(card.id, err instanceof Error ? err.message : '委派解决冲突失败，请重试。');
      }
    } finally {
      finishCardRequest(card.id, seq);
    }
  }

  async function runOpenReview(card: DeliveryInboxCard | ConflictInboxCard): Promise<void> {
    const seq = beginCardRequest(card.id);
    if (seq === null) {
      return;
    }
    clearCardError(card.id);
    try {
      rememberNavigationOrigin();
      await openReview(card);
    } catch (err) {
      if (isLatestCardRequest(card.id, seq)) {
        setCardError(
          card.id,
          isExpiredOrStaleError(err)
            ? '该交付目标已不存在或状态已变化，请刷新同步最新状态。'
            : err instanceof Error
              ? err.message
              : '无法打开全宽审阅，请刷新后重试。',
        );
      }
    } finally {
      finishCardRequest(card.id, seq);
    }
  }

  async function runOpenDropDialog(card: DeliveryInboxCard | ConflictInboxCard): Promise<void> {
    const seq = beginCardRequest(card.id);
    if (seq === null) {
      return;
    }
    clearCardError(card.id);
    try {
      await openDropDialog(card);
    } catch (err) {
      if (isLatestCardRequest(card.id, seq)) {
        setCardError(
          card.id,
          isExpiredOrStaleError(err)
            ? '该交付目标已不存在或状态已变化，请刷新同步最新状态。'
            : err instanceof Error
              ? err.message
              : '无法打开放弃确认，请刷新后重试。',
        );
      }
    } finally {
      finishCardRequest(card.id, seq);
    }
  }

  async function runToggleAutoApprove(
    cardId: string,
    channelId: string,
    enabled: boolean,
  ): Promise<void> {
    clearCardError(cardId);
    try {
      await updateChannel(channelId, { autoApprovePlans: enabled });
    } catch (err) {
      const msg = err instanceof Error ? err.message : '更新自动批准设置失败，请重试。';
      setCardError(cardId, msg);
      pushNotification('error', '更新自动批准失败', msg);
    }
  }

  async function runStopChannel(channelId: string): Promise<void> {
    const key = `stop:${channelId}`;
    const seq = beginCardRequest(key);
    if (seq === null) {
      return;
    }
    try {
      await stop(channelId);
    } catch (err) {
      if (isLatestCardRequest(key, seq)) {
        const msg = err instanceof Error ? err.message : '停止回合失败，请重试。';
        pushNotification('error', '停止回合失败', msg);
      }
    } finally {
      finishCardRequest(key, seq);
    }
  }

  async function handleCopyCommand(cardId: string, cmd: string): Promise<void> {
    try {
      if (globalThis.navigator?.clipboard?.writeText !== undefined) {
        await globalThis.navigator.clipboard.writeText(cmd);
        if (copyTimerRef.current !== null) {
          clearTimeout(copyTimerRef.current);
        }
        setCopiedCardId(cardId);
        pushNotification('info', '命令已复制', '仅复制文本，未执行命令。');
        copyTimerRef.current = setTimeout(() => {
          setCopiedCardId((curr) => (curr === cardId ? null : curr));
          copyTimerRef.current = null;
        }, 1800);
      }
    } catch {
      pushNotification('warning', '无法访问剪贴板', '请选中命令文本后手动复制。');
    }
  }

  function handleConfirmAccept(): void {
    const action = confirmAction;
    setConfirmAction(null);
    if (action === null) {
      return;
    }
    if (action.kind === 'session') {
      void runPermissionDecision(action.card, 'allow_session');
    } else if (action.kind === 'cancel-plan') {
      void runPlanCancel(action.card);
    } else if (action.kind === 'stop-run') {
      void runStopChannel(action.channelId);
    }
  }

  const hasCompletedInitialScan =
    lastRefreshedAt !== null || (activeRunsCoverage !== null && !loading);
  const isInitialLoading =
    (loading && lastRefreshedAt === null) || (!hasCompletedInitialScan && error === null);

  const scanIncomplete =
    error !== null ||
    hasStaleData ||
    (activeRunsCoverage !== null && !activeRunsCoverage.complete);

  const runningRows = useMemo(
    () => model.running.filter((r) => !r.stalled),
    [model.running],
  );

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
              <span
                className="desk-repo"
                title={`${activeWorkspace.name} / ${vocab.envMeta}`}
              >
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
          {(brief !== null && (brief.lines.length > 0 || brief.waitingCount > 0)) ||
          (awayBannerOpen && model.attentionCount > 0) ? (
            <div className="desk-brief" role="status">
              <strong>
                {brief !== null && brief.lines.length > 0
                  ? `离开 ${brief.awayMinutes} 分钟，${brief.lines.map((l) => l.text).join(' · ')}`
                  : brief !== null
                    ? `离开 ${brief.awayMinutes} 分钟，${brief.waitingCount} 件事等你处理`
                    : awaySince !== null
                      ? `离开期间没有新增变化，当前仍有 ${model.attentionCount} 项阻塞待办`
                      : `当前有 ${model.attentionCount} 项阻塞待办正在等你处理`}
              </strong>
              <Button size="sm" variant="ghost" onClick={dismissBrief}>
                知道了
              </Button>
            </div>
          ) : null}

          {error !== null || hasStaleData ? (
            <div className="inbox-error" role="alert" data-testid="inbox-error-bar" style={{ marginBottom: 16 }}>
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
                onClick={() => {
                  void refresh();
                }}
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
              onRetry={() => {
                void refresh();
              }}
              onLoadMoreCoverage={() => {
                void loadMoreCoverage();
              }}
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
                onCopyCommand={(cmd) => {
                  void handleCopyCommand(activeItem.card.id, cmd);
                }}
                onNavigateToThread={navigateToThread}
                onRequestConfirm={setConfirmAction}
                onPermissionDecision={(card, decision) => {
                  void runPermissionDecision(card, decision);
                }}
                onPlanApprove={(card, baselineMode) => {
                  void runPlanApprove(card, baselineMode);
                }}
                onPlanAdjust={(card) => {
                  requestGuardedAction(() => {
                    rememberNavigationOrigin();
                    requestPlanAdjust(card);
                  });
                }}
                onToggleAutoApprove={(channelId, enabled) => {
                  void runToggleAutoApprove(activeItem.card.id, channelId, enabled);
                }}
                onSelectItem={requestSelection}
                onOpenReview={(card) => {
                  requestGuardedAction(() => {
                    void runOpenReview(card);
                  });
                }}
                onOpenDropDialog={(card) => {
                  void runOpenDropDialog(card);
                }}
                onConflictDelegate={(card) => {
                  void runConflictDelegate(card);
                }}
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
            onRetry={() => {
              void refresh();
            }}
            onLoadMoreCoverage={() => {
              void loadMoreCoverage();
            }}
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
