import type { PermissionDecision } from '@agent-delegate/shared';
import {
  ArrowUpDown,
  FolderGit2,
  GitBranch,
  Moon,
  Plus,
  RefreshCw,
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
import type {
  ConflictInboxCard,
  InboxCard,
  PermissionInboxCard,
  PlanInboxCard,
} from '../../lib/inbox-model.js';
import { getVocab } from '../../lib/vocab.js';
import { resolveEffectiveTheme, useAppStore } from '../../stores/app-store.js';
import {
  isExpiredOrStaleError,
  useInboxStore,
  type ResolvedInboxEntry,
} from '../../stores/inbox-store.js';
import { usePaletteStore } from '../../stores/palette-store.js';
import {
  createNewRoom,
  createNewThread,
  rememberNavigationOrigin,
} from '../../stores/ui-actions.js';
import { SidebarToggleButton } from '../layout/StageHeader.js';
import { Button } from '../ui/index.js';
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
  const themePreference = useAppStore((s) => s.themePreference);
  const setThemePreference = useAppStore((s) => s.setThemePreference);
  const pushNotification = useAppStore((s) => s.pushNotification);
  const requestGuardedAction = useAppStore((s) => s.requestGuardedAction);

  const model = useInboxStore((s) => s.model);
  const resolvedHistory = useInboxStore((s) => s.resolvedHistory);
  const loading = useInboxStore((s) => s.loading);
  const error = useInboxStore((s) => s.error);
  const brief = useInboxStore((s) => s.brief);
  const permissionLifecycleById = useInboxStore((s) => s.permissionLifecycleById);
  const refresh = useInboxStore((s) => s.refresh);
  const tick = useInboxStore((s) => s.tick);
  const dismiss = useInboxStore((s) => s.dismiss);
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
  const [busyId, setBusyId] = useState<string | null>(null);
  const [detailError, setDetailError] = useState<string | null>(null);
  const [dirtyConflictPlanId, setDirtyConflictPlanId] = useState<string | null>(null);
  const [copiedCmd, setCopiedCmd] = useState(false);
  const [stalledSteerOpen, setStalledSteerOpen] = useState(false);
  const [runningSteerId, setRunningSteerId] = useState<string | null>(null);

  const inFlightRef = useRef(false);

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

  useEffect(() => {
    const timer = setInterval(() => {
      tick();
    }, 30_000);
    return () => clearInterval(timer);
  }, [tick]);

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

  useEffect(() => {
    setDetailError(null);
    setDirtyConflictPlanId(null);
    setCopiedCmd(false);
    setStalledSteerOpen(false);
  }, [activeItem?.id]);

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
        setSelectedId(nextItem.id);
      }
    };
    globalThis.document.addEventListener('keydown', onKeyDown);
    return () => globalThis.document.removeEventListener('keydown', onKeyDown);
  }, [activeItem, confirmAction, visibleItems]);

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
    const rendered = resolveEffectiveTheme(themePreference);
    const target = rendered === 'dark' ? 'light' : 'dark';
    const systemIsDark =
      typeof globalThis.window !== 'undefined' &&
      typeof globalThis.window.matchMedia === 'function' &&
      globalThis.window.matchMedia('(prefers-color-scheme: dark)').matches;
    const systemTheme = systemIsDark ? 'dark' : 'light';
    setThemePreference(target === systemTheme ? 'system' : target);
  }

  const effectiveTheme = resolveEffectiveTheme(themePreference);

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
    if (inFlightRef.current) {
      return;
    }
    inFlightRef.current = true;
    setBusyId(card.id);
    setDetailError(null);
    try {
      await resolvePermission(card.requestId, decision);
      advanceSelectionAfter(card.id);
    } catch (err) {
      setDetailError(
        isExpiredOrStaleError(err)
          ? '该权限请求已过期或已在其他位置处理，不可重复操作。请刷新同步状态。'
          : err instanceof Error
            ? err.message
            : '权限审批失败，请稍后重试。',
      );
    } finally {
      inFlightRef.current = false;
      setBusyId(null);
    }
  }

  async function runPlanApprove(
    card: PlanInboxCard,
    baselineMode?: 'clean_head' | 'dirty_snapshot',
  ): Promise<void> {
    if (card.planId === null || inFlightRef.current) {
      return;
    }
    inFlightRef.current = true;
    setBusyId(card.id);
    setDetailError(null);
    try {
      const outcome = await approvePlan(card.planId, baselineMode);
      if (!outcome.ok) {
        setDirtyConflictPlanId(card.planId);
      } else {
        setDirtyConflictPlanId(null);
        advanceSelectionAfter(card.id);
      }
    } catch (err) {
      setDetailError(
        isExpiredOrStaleError(err)
          ? '该计划状态已变化或已处理，不可重复审批。请刷新同步状态。'
          : err instanceof Error
            ? err.message
            : '批准计划失败，请重试。',
      );
    } finally {
      inFlightRef.current = false;
      setBusyId(null);
    }
  }

  async function runPlanCancel(card: PlanInboxCard): Promise<void> {
    if (card.planId === null || inFlightRef.current) {
      return;
    }
    inFlightRef.current = true;
    setBusyId(card.id);
    setDetailError(null);
    try {
      await cancelPlan(card.planId);
      advanceSelectionAfter(card.id);
    } catch (err) {
      setDetailError(err instanceof Error ? err.message : '取消计划失败，请重试。');
    } finally {
      inFlightRef.current = false;
      setBusyId(null);
    }
  }

  async function runConflictDelegate(card: ConflictInboxCard): Promise<void> {
    if (inFlightRef.current) {
      return;
    }
    inFlightRef.current = true;
    setBusyId(card.id);
    setDetailError(null);
    try {
      await askAgentResolveConflict(card);
      advanceSelectionAfter(card.id);
    } catch (err) {
      setDetailError(err instanceof Error ? err.message : '委派解决冲突失败，请重试。');
    } finally {
      inFlightRef.current = false;
      setBusyId(null);
    }
  }

  async function runStopChannel(channelId: string): Promise<void> {
    if (inFlightRef.current) {
      return;
    }
    inFlightRef.current = true;
    setBusyId(`stop:${channelId}`);
    setDetailError(null);
    try {
      await stop(channelId);
    } catch (err) {
      setDetailError(err instanceof Error ? err.message : '停止回合失败，请重试。');
    } finally {
      inFlightRef.current = false;
      setBusyId(null);
    }
  }

  async function handleCopyCommand(cmd: string): Promise<void> {
    try {
      if (globalThis.navigator?.clipboard?.writeText !== undefined) {
        await globalThis.navigator.clipboard.writeText(cmd);
        setCopiedCmd(true);
        pushNotification('info', '命令已复制', '仅复制文本，未执行命令。');
        setTimeout(() => setCopiedCmd(false), 1800);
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

  const runningRows = useMemo(
    () => model.running.filter((r) => !r.stalled),
    [model.running],
  );

  return (
    <section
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
              <FolderGit2 size={15} strokeWidth={1.6} aria-hidden="true" />
              <span>{activeWorkspace.name}</span>
              <span className="desk-sep" aria-hidden="true">
                /
              </span>
              <GitBranch size={14} strokeWidth={1.6} aria-hidden="true" />
              <span>{activeWorkspace.defaultBranch ?? vocab.envMeta}</span>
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
          {brief !== null && brief.waitingCount > 0 ? (
            <div className="desk-brief" role="status">
              <strong>
                离开 {brief.awayMinutes} 分钟，{brief.waitingCount} 件事等你处理
              </strong>
              <Button size="sm" variant="ghost" onClick={dismissBrief}>
                知道了
              </Button>
            </div>
          ) : null}

          {error !== null ? (
            <div className="inbox-error" role="alert" style={{ marginBottom: 16 }}>
              <span>{error}</span>
              <Button
                size="sm"
                variant="ghost"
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
                  >
                    {count}
                  </span>
                </button>
              ))}
            </div>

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
              onSelectGroup={(next) => {
                setGroup(next);
                setSelectedId(null);
              }}
              onNewThread={() => createNewThread()}
            />
          ) : (
            <div className="desk-split">
              <InboxQueueList
                items={visibleItems}
                activeItemId={activeItem.id}
                group={group}
                onSelectItem={setSelectedId}
              />

              <InboxDecisionPanel
                item={activeItem}
                workspaces={workspaces}
                workspaceNameById={workspaceNameById}
                monogramByName={monogramByName}
                blockingCards={model.blocking}
                permissionLifecycleById={permissionLifecycleById}
                isBusy={busyId === activeItem.card.id}
                detailError={detailError}
                dirtyConflictPlanId={dirtyConflictPlanId}
                copiedCmd={copiedCmd}
                stalledSteerOpen={stalledSteerOpen}
                onClearDetailErrorAndRefresh={() => {
                  setDetailError(null);
                  void refresh();
                }}
                onCopyCommand={(cmd) => {
                  void handleCopyCommand(cmd);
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
                  rememberNavigationOrigin();
                  requestPlanAdjust(card);
                }}
                onSelectItem={setSelectedId}
                onOpenReview={(card) => {
                  rememberNavigationOrigin();
                  void openReview(card);
                }}
                onOpenDropDialog={(card) => {
                  void openDropDialog(card);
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
            onToggleFold={() => setActivityFolded((prev) => !prev)}
            onOpenThread={(channelId) => {
              rememberNavigationOrigin();
              openThread(channelId, null);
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
