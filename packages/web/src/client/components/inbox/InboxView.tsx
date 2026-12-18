import type { PermissionDecision } from '@agent-delegate/shared';
import {
  Activity,
  AlertTriangle,
  ArrowUpDown,
  Check,
  ChevronDown,
  Clock,
  Copy,
  Expand,
  ExternalLink,
  FileWarning,
  FolderGit2,
  GitBranch,
  Inbox,
  ListChecks,
  Lock,
  MessageSquare,
  Moon,
  Package,
  Plus,
  RefreshCw,
  ShieldAlert,
  Square,
  Sun,
  Terminal,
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
import { formatRelativeTime } from '../../lib/format-time.js';
import { INBOX_PROMISES } from '../../lib/inbox-kinds.js';
import {
  derivePermissionPathCheck,
  formatTrustModeLabel,
  type ConflictInboxCard,
  type DeliveryInboxCard,
  type EscapeInboxCard,
  type InboxCard,
  type PermissionInboxCard,
  type PlanInboxCard,
  type RunningRow,
  type StalledInboxCard,
} from '../../lib/inbox-model.js';
import { getVocab } from '../../lib/vocab.js';
import { resolveEffectiveTheme, useAppStore } from '../../stores/app-store.js';
import { resolveChannelQueueKnowledge, useChatStore } from '../../stores/chat-store.js';
import {
  isExpiredOrStaleError,
  useInboxStore,
  type ResolvedInboxEntry,
} from '../../stores/inbox-store.js';
import { usePaletteStore } from '../../stores/palette-store.js';
import { createNewRoom, createNewThread, rememberNavigationOrigin } from '../../stores/ui-actions.js';
import { SidebarToggleButton } from '../layout/StageHeader.js';
import { Button } from '../ui/index.js';
import { PresenceMark } from '../ui/PresenceMark.js';
import { SteerInline } from './SteerInline.js';

type DeskGroup = 'now' | 'later' | 'history';

type ConfirmAction =
  | { readonly kind: 'session'; readonly card: PermissionInboxCard }
  | { readonly kind: 'cancel-plan'; readonly card: PlanInboxCard }
  | { readonly kind: 'stop-run'; readonly channelId: string; readonly title: string };

interface DeskQueueItem {
  readonly id: string;
  readonly card: InboxCard;
  readonly outcome?: string;
  readonly resolvedAt?: string;
}

function monogramFor(
  label: string | null | undefined,
  monogramByName?: ReadonlyMap<string, string>,
): string {
  const clean = (label ?? '').trim();
  if (clean.length === 0) {
    return 'AG';
  }
  const exact = monogramByName?.get(clean);
  if (exact !== undefined && exact.length > 0) {
    return exact.toUpperCase();
  }
  const asciiWords = clean.match(/[A-Za-z]+/g);
  if (asciiWords !== null && asciiWords.length >= 2) {
    return `${asciiWords[0]![0] ?? ''}${asciiWords[1]![0] ?? ''}`.toUpperCase();
  }
  if (asciiWords !== null && asciiWords[0]!.length >= 2) {
    return asciiWords[0]!.slice(0, 2).toUpperCase();
  }
  return clean.slice(0, 2).toUpperCase();
}

function formatElapsedCompact(ms: number): string {
  const sec = Math.max(0, Math.floor(ms / 1000));
  if (sec < 60) {
    return `${sec} 秒`;
  }
  const min = Math.floor(sec / 60);
  if (min < 60) {
    return `${min} 分钟`;
  }
  const hr = Math.floor(min / 60);
  const rem = min % 60;
  return rem === 0 ? `${hr} 小时` : `${hr} 小时 ${rem} 分`;
}

function cardKindLabel(kind: InboxCard['kind']): string {
  switch (kind) {
    case 'permission':
      return '权限请求';
    case 'plan':
      return '计划审批';
    case 'delivery':
      return '交付验收';
    case 'conflict':
      return '合并冲突';
    case 'stalled':
      return '长时间无进展';
    case 'escape':
      return '越界已放行';
  }
}

function cardQueueSubject(card: InboxCard): string {
  switch (card.kind) {
    case 'permission':
      return card.command ?? card.what ?? card.toolName;
    case 'plan':
      return card.title;
    case 'delivery':
      return card.title;
    case 'conflict':
      return card.conflictFiles.length > 0
        ? `解决 ${card.conflictFiles[0]} 冲突`
        : `解决 ${card.title} 冲突`;
    case 'stalled':
      return `${card.agentLabel ?? '执行者'} 长时间未输出`;
    case 'escape':
      return card.paths.length > 0 ? `检查 ${card.paths[0]}` : card.subtaskTitle;
  }
}

function cardDecisionQuestion(card: InboxCard): string {
  switch (card.kind) {
    case 'permission': {
      const summary = card.what.trim();
      if (summary.length > 0 && summary.length <= 36) {
        return `允许${summary}吗？`;
      }
      return `允许执行这项${card.categoryLabel}操作吗？`;
    }
    case 'plan':
      return `批准「${card.title}」执行计划吗？`;
    case 'delivery':
      return `审阅「${card.title}」交付改动`;
    case 'conflict':
      return `「${card.title}」与主分支存在冲突`;
    case 'stalled':
      return `已有 ${card.idleMinutes} 分钟没有新输出`;
    case 'escape':
      return `${card.agentLabel ?? '执行者'} 已写入范围外文件`;
  }
}

function CardKindIcon({ kind }: { readonly kind: InboxCard['kind'] }): ReactElement {
  switch (kind) {
    case 'permission':
      return <ShieldAlert size={18} strokeWidth={1.6} aria-hidden="true" />;
    case 'plan':
      return <ListChecks size={18} strokeWidth={1.6} aria-hidden="true" />;
    case 'delivery':
      return <Package size={18} strokeWidth={1.6} aria-hidden="true" />;
    case 'conflict':
      return <GitBranch size={18} strokeWidth={1.6} aria-hidden="true" />;
    case 'stalled':
      return <Clock size={18} strokeWidth={1.6} aria-hidden="true" />;
    case 'escape':
      return <FileWarning size={18} strokeWidth={1.6} aria-hidden="true" />;
  }
}

function PermissionGuardIllustration(): ReactElement {
  return (
    <svg
      className="desk-guard-art"
      viewBox="0 0 220 148"
      aria-hidden="true"
      fill="none"
      strokeLinejoin="round"
    >
      <g stroke="currentColor" strokeWidth="1.2" strokeLinecap="round">
        <path
          d="m16 97 38 22 104-60 34 20M41 53l36 21m81 28 38 22M135 43l40-23"
          strokeDasharray="3 4"
          opacity="0.45"
        />
        <path d="m48 94 63-35 63 35v8l-63 35-63-35Z" fill="var(--bg-surface)" />
        <path d="m48 94 63 35 63-35m-63 35v8" />
        <path d="m48 81 63-35 63 35v8l-63 35-63-35Z" fill="var(--sig-attend-soft)" />
        <path d="m48 81 63 35 63-35-63-35Z" fill="var(--bg-surface)" />
        <path d="M111 116v8" />
        <path d="m63 81 48-27 48 27-48 27Z" strokeDasharray="2 3" opacity="0.55" />
        <g fill="var(--bg-surface)">
          <circle cx="41" cy="53" r="3" />
          <circle cx="192" cy="79" r="3" />
          <circle cx="175" cy="20" r="3" />
        </g>
        <path
          d="M86 30 112 19l6 3 22 18v20q0 24-32 39l-6-3q-19-17-16-46Z"
          fill="var(--sig-attend-soft)"
        />
        <path
          d="M95 36q12-1 22-9 6 10 17 15v15q0 20-25 32-15-14-14-38Z"
          fill="var(--sig-attend)"
          stroke="none"
        />
        <path d="m106 59 6 7 13-15" stroke="var(--bg-surface)" strokeWidth="3" />
      </g>
    </svg>
  );
}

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

  const queuedCountByChannel = useChatStore((s) => s.queuedCountByChannel);
  const queuedItemsByChannel = useChatStore((s) => s.queuedItemsByChannel);
  const pendingSubmissionByChannelId = useChatStore((s) => s.pendingSubmissionByChannelId);
  const pendingQueueRequestsByChannelId = useChatStore((s) => s.pendingQueueRequestsByChannelId);
  const queueUnknownAfterReconnectByChannelId = useChatStore(
    (s) => s.queueUnknownAfterReconnectByChannelId,
  );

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

  const confirmDialogRef = useRef<HTMLDialogElement | null>(null);
  const decisionRef = useRef<HTMLElement | null>(null);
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

  // Refresh elapsed timestamps every 30s while on InboxView
  useEffect(() => {
    const timer = setInterval(() => {
      tick();
    }, 30_000);
    return () => clearInterval(timer);
  }, [tick]);

  // Manage native <dialog> modal lifecycle (per modern-web-guidance dialog guide)
  useEffect(() => {
    const dialog = confirmDialogRef.current;
    if (dialog === null) {
      return;
    }
    if (confirmAction !== null) {
      if (!dialog.open && typeof dialog.showModal === 'function') {
        dialog.showModal();
      }
    } else if (dialog.open && typeof dialog.close === 'function') {
      dialog.close();
    }
  }, [confirmAction]);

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
      if (
        globalThis.document.querySelector('[aria-modal="true"], dialog[open]') !== null
      ) {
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

  // Two-state quick theme toggle following modern-web-guidance dark-mode-toggle:
  // Target opposite of rendered scheme; remove override when target matches OS default.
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

  function renderDetail(item: DeskQueueItem): ReactElement {
    const { card, outcome } = item;
    const isBusy = busyId === card.id;
    const wsName = card.workspaceId !== null ? workspaceNameById.get(card.workspaceId) : undefined;
    const threadLabel = card.threadTitle ?? (card.channelId === null ? '后台独立任务' : '所属线程');

    const renderPermissionBody = (perm: PermissionInboxCard): { body: ReactElement; footer: ReactElement } => {
      const lifecycle = permissionLifecycleById[perm.requestId];
      const expired = lifecycle?.status === 'expired';
      const resolved = lifecycle?.status === 'resolved';
      const disabled = isBusy || expired || resolved;
      const linkedWs = workspaces.find((w) => w.id === perm.workspaceId) ?? null;
      const trustLabel = perm.trustModeLabel ?? formatTrustModeLabel(linkedWs?.defaultTrustMode);
      const pathCheck = derivePermissionPathCheck(
        perm.targetPaths,
        perm.allowPaths,
        linkedWs?.repoPath ?? null,
      );

      return {
        body: (
          <>
            {perm.command !== null ? (
              <div className="desk-shell">
                <Terminal size={17} strokeWidth={1.7} className="desk-shell-icon" aria-hidden="true" />
                <code className="mono">{perm.command}</code>
                <button
                  type="button"
                  className="desk-shell-copy"
                  title={copiedCmd ? '已复制命令' : '复制命令'}
                  aria-label={copiedCmd ? '已复制命令' : '复制命令'}
                  onClick={() => {
                    void handleCopyCommand(perm.command!);
                  }}
                >
                  {copiedCmd ? <Check size={15} strokeWidth={1.7} /> : <Copy size={15} strokeWidth={1.7} />}
                </button>
              </div>
            ) : null}

            <dl className="desk-risks">
              <dt>
                <Lock size={14} strokeWidth={1.6} aria-hidden="true" />
                <span>请求内容</span>
              </dt>
              <dd>{perm.what}</dd>

              {perm.targetPaths.length > 0 ? (
                <>
                  <dt>
                    <FolderGit2 size={14} strokeWidth={1.6} aria-hidden="true" />
                    <span>目标路径</span>
                  </dt>
                  <dd>
                    {perm.targetPaths.map((p) => (
                      <code key={p} className="mono">
                        {p}
                      </code>
                    ))}
                  </dd>
                </>
              ) : null}

              {perm.allowPaths !== null && perm.allowPaths.length > 0 ? (
                <>
                  <dt>
                    <ShieldAlert size={14} strokeWidth={1.6} aria-hidden="true" />
                    <span>允许范围</span>
                  </dt>
                  <dd>
                    {perm.allowPaths.map((p) => (
                      <code key={p} className="mono">
                        {p}
                      </code>
                    ))}
                  </dd>
                </>
              ) : null}

              <dt>
                <GitBranch size={14} strokeWidth={1.6} aria-hidden="true" />
                <span>影响范围</span>
              </dt>
              <dd>
                <strong>{perm.impact}</strong>
                {trustLabel ? <span className="muted">（当前策略：{trustLabel}）</span> : null}
              </dd>
            </dl>

            {pathCheck !== null ? (
              <div className="why desk-path-why" role="note">
                路径检查：{pathCheck.summary}
              </div>
            ) : null}

            <p className="desk-consequence">
              「仅允许本次」只批准当前这一项请求；「本会话允许」在当前会话内对同类授权范围不再逐次询问，会话结束后恢复询问，且不扩大子任务允许路径。
            </p>
          </>
        ),
        footer: (
          <>
            <button
              type="button"
              className="btn btn--ghost desk-minor"
              data-act="desk-perm-allow-session"
              disabled={disabled}
              onClick={() => setConfirmAction({ kind: 'session', card: perm })}
            >
              本会话允许…
            </button>
            <Button
              size="sm"
              data-act="desk-perm-deny"
              disabled={disabled}
              onClick={() => {
                void runPermissionDecision(perm, 'deny');
              }}
            >
              拒绝
            </Button>
            <Button
              size="sm"
              variant="primary"
              data-act="desk-perm-allow-once"
              disabled={disabled}
              loading={isBusy}
              onClick={() => {
                void runPermissionDecision(perm, 'allow_once');
              }}
            >
              <Check size={14} strokeWidth={1.8} />
              <span>仅允许本次</span>
            </Button>
          </>
        ),
      };
    };

    const renderPlanBody = (planCard: PlanInboxCard): { body: ReactElement; footer: ReactElement } => {
      const hasDirtyConflict =
        planCard.planId !== null && dirtyConflictPlanId === planCard.planId;
      return {
        body: (
          <>
            {planCard.summary ? <p className="desk-lead">{planCard.summary}</p> : null}
            {planCard.steps.length > 0 ? (
              <div className="desk-steps">
                {planCard.steps.map((step) => (
                  <div key={step.subtaskId} className="desk-step-row">
                    <span className="desk-mono-badge">{monogramFor(step.agentLabel, monogramByName)}</span>
                    <div className="desk-step-info">
                      <strong>{step.title}</strong>
                      <code className="mono">
                        {step.allowPaths.length > 0 ? step.allowPaths.join(' · ') : '未限定路径'}
                      </code>
                      <code className="mono muted">
                        {step.verifyCommand ?? '未设验证命令'}
                      </code>
                    </div>
                  </div>
                ))}
              </div>
            ) : null}
            <p className="desk-consequence">
              批准后才会按分工创建隔离工作树并派发子任务；取消会回收工作树，main 不会被改动。
            </p>
            {hasDirtyConflict ? (
              <div className="why desk-path-why" role="alert">
                <div>工作区存在未提交改动，请选择工作树基线：</div>
                <div className="row-wrap" style={{ marginTop: 8 }}>
                  <Button
                    size="sm"
                    disabled={isBusy}
                    onClick={() => {
                      void runPlanApprove(planCard, 'clean_head');
                    }}
                  >
                    使用纯净 HEAD 基线
                  </Button>
                  <Button
                    size="sm"
                    variant="primary"
                    disabled={isBusy}
                    onClick={() => {
                      void runPlanApprove(planCard, 'dirty_snapshot');
                    }}
                  >
                    继承未提交改动快照
                  </Button>
                </div>
              </div>
            ) : null}
          </>
        ),
        footer: (
          <>
            <button
              type="button"
              className="btn btn--ghost desk-minor"
              data-act="desk-plan-cancel"
              disabled={isBusy}
              onClick={() => setConfirmAction({ kind: 'cancel-plan', card: planCard })}
            >
              取消计划…
            </button>
            <Button
              size="sm"
              data-act="desk-plan-adjust"
              disabled={isBusy || planCard.channelId === null}
              onClick={() => {
                rememberNavigationOrigin();
                requestPlanAdjust(planCard);
              }}
            >
              要求调整
            </Button>
            <Button
              size="sm"
              variant="primary"
              data-act="desk-plan-approve"
              disabled={isBusy}
              loading={isBusy}
              onClick={() => {
                void runPlanApprove(planCard);
              }}
            >
              批准执行
            </Button>
          </>
        ),
      };
    };

    const renderDeliveryBody = (
      deliv: DeliveryInboxCard,
    ): { body: ReactElement; footer: ReactElement } => {
      const matchingConflict = model.blocking.find(
        (c) => c.kind === 'conflict' && c.planId === deliv.planId,
      );
      return {
        body: (
          <>
            <div className="desk-outcome-bar">
              {deliv.evidenceReady ? (
                <>
                  <span className="diff-stat-add">+{deliv.totals.add}</span>
                  <span className="diff-stat-del">−{deliv.totals.del}</span>
                  <span className="muted">·</span>
                  <span>{deliv.totals.pending} 个改动块待审</span>
                  <span className="muted">·</span>
                </>
              ) : (
                <span>正在读取改动统计 · </span>
              )}
              <span>
                {deliv.subtaskDone}/{deliv.subtaskTotal} 子任务完成
              </span>
              <span className="muted">·</span>
              <span>{deliv.verifyLabel}</span>
            </div>
            <p className="desk-lead">
              {deliv.conflictFiles.length > 0
                ? `与目标分支存在冲突（${deliv.conflictFiles.join('、')}），需先解决冲突。`
                : '分支改动已汇流至集成工作树。'}
              {deliv.verifyFailedCount > 0
                ? ` 有 ${deliv.verifyFailedCount} 个子任务验证失败。`
                : ''}
            </p>
            <p className="desk-consequence">
              只有在全宽审阅中逐项确认后，才能合入 main。本次协作共叫你 {deliv.calledCount} 次。
            </p>
          </>
        ),
        footer: (
          <>
            {matchingConflict !== undefined ? (
              <Button
                size="sm"
                onClick={() => setSelectedId(matchingConflict.id)}
              >
                处理冲突
              </Button>
            ) : null}
            <button
              type="button"
              className="btn btn--verify"
              data-act="desk-delivery-review"
              disabled={isBusy}
              onClick={() => {
                rememberNavigationOrigin();
                void openReview(deliv);
              }}
            >
              <Expand size={14} strokeWidth={1.7} />
              <span>全宽审阅</span>
            </button>
          </>
        ),
      };
    };

    const renderConflictBody = (
      conf: ConflictInboxCard,
    ): { body: ReactElement; footer: ReactElement } => ({
      body: (
        <>
          <p className="desk-lead">
            集成工作树 <code className="mono">{conf.integrationBranch}</code> 与主分支存在冲突
            {conf.mainAhead > 0 ? `（main 已前进 ${conf.mainAhead} 次提交）` : ''}。
          </p>
          {conf.conflictFiles.length > 0 ? (
            <div className="desk-changes-box">
              {conf.conflictFiles.map((file) => (
                <code key={file} className="mono">
                  {file}
                </code>
              ))}
            </div>
          ) : null}
          <p className="desk-consequence">
            委派解决后仍需在全宽审阅中逐项确认，修改不会自动合入 main。
          </p>
        </>
      ),
      footer: (
        <>
          <button
            type="button"
            className="btn btn--ghost desk-minor"
            data-act="desk-conflict-drop"
            disabled={isBusy}
            onClick={() => {
              void openDropDialog(conf);
            }}
          >
            放弃交付…
          </button>
          <Button
            size="sm"
            data-act="desk-conflict-review"
            disabled={isBusy}
            onClick={() => {
              rememberNavigationOrigin();
              void openReview(conf);
            }}
          >
            查看改动
          </Button>
          <Button
            size="sm"
            variant="primary"
            data-act="desk-conflict-delegate"
            disabled={isBusy || conf.channelId === null}
            loading={isBusy}
            onClick={() => {
              void runConflictDelegate(conf);
            }}
          >
            委派解决冲突
          </Button>
        </>
      ),
    });

    const renderStalledBody = (
      stalled: StalledInboxCard,
    ): { body: ReactElement; footer: ReactElement } => ({
      body: (
        <>
          <p className="desk-lead">
            {stalled.agentLabel ?? '当前执行者'} 已连续 {stalled.idleMinutes}{' '}
            分钟没有新的输出。可以补充指引继续推进，或停止本轮并保留工作树中已完成的改动。
          </p>
          {stalledSteerOpen && stalled.channelId !== null ? (
            <div style={{ marginTop: 12 }}>
              <SteerInline
                channelId={stalled.channelId}
                defaultOpen
                onCancel={() => setStalledSteerOpen(false)}
                onSteer={async (chId, prompt) => {
                  await steer(chId, prompt);
                  setStalledSteerOpen(false);
                }}
              />
            </div>
          ) : null}
        </>
      ),
      footer: (
        <>
          {stalled.channelId !== null ? (
            <button
              type="button"
              className="btn btn--ghost desk-minor"
              onClick={() =>
                setConfirmAction({
                  kind: 'stop-run',
                  channelId: stalled.channelId!,
                  title: threadLabel,
                })
              }
            >
              停止…
            </button>
          ) : null}
          <Button
            size="sm"
            onClick={() => {
              dismiss(stalled.id);
              advanceSelectionAfter(stalled.id);
            }}
          >
            知道了
          </Button>
          {stalled.channelId !== null ? (
            <Button
              size="sm"
              variant="primary"
              onClick={() => setStalledSteerOpen((v) => !v)}
            >
              插话
            </Button>
          ) : null}
        </>
      ),
    });

    const renderEscapeBody = (
      esc: EscapeInboxCard,
    ): { body: ReactElement; footer: ReactElement } => ({
      body: (
        <>
          <p className="desk-lead">
            事后事实：当前引擎不支持运行期挂起等待审批，越界写入已经发生。请在交付验收时重点核查以下文件。
          </p>
          <div className="desk-changes-box">
            {esc.paths.map((p) => (
              <code key={p} className="mono">
                {p}
              </code>
            ))}
          </div>
          <p className="desk-consequence">
            所属计划：{esc.planTitle} · 子任务：{esc.subtaskTitle}
          </p>
        </>
      ),
      footer: (
        <>
          {esc.channelId !== null ? (
            <Button size="sm" onClick={() => navigateToThread(esc)}>
              查看线程
            </Button>
          ) : null}
          <Button
            size="sm"
            variant="primary"
            onClick={() => {
              dismiss(esc.id);
              advanceSelectionAfter(esc.id);
            }}
          >
            知道了
          </Button>
        </>
      ),
    });

    let body: ReactElement;
    let footer: ReactElement;

    if (outcome !== undefined) {
      body = (
        <>
          <div className="desk-outcome-bar desk-outcome-bar--done">
            <Check size={15} strokeWidth={1.8} aria-hidden="true" />
            <strong>{outcome}</strong>
          </div>
          <p className="desk-lead">{cardQueueSubject(card)}</p>
        </>
      );
      footer =
        card.channelId !== null ? (
          <Button size="sm" onClick={() => navigateToThread(card)}>
            打开线程
          </Button>
        ) : (
          <span className="muted text-xs">已记录本次会话的处理结果</span>
        );
    } else if (card.kind === 'permission') {
      ({ body, footer } = renderPermissionBody(card));
    } else if (card.kind === 'plan') {
      ({ body, footer } = renderPlanBody(card));
    } else if (card.kind === 'delivery') {
      ({ body, footer } = renderDeliveryBody(card));
    } else if (card.kind === 'conflict') {
      ({ body, footer } = renderConflictBody(card));
    } else if (card.kind === 'stalled') {
      ({ body, footer } = renderStalledBody(card));
    } else {
      ({ body, footer } = renderEscapeBody(card));
    }

    return (
      <article
        ref={decisionRef}
        className="desk-decision inbox-card"
        data-kind={card.kind}
        data-card-id={card.id}
        aria-label={cardKindLabel(card.kind)}
      >
        <div className="desk-decision-top">
          <div className="desk-decision-title">
            <div className="desk-eyebrow">
              <span
                className={`chip${card.blocking && outcome === undefined ? ' chip--attend' : ''}`}
              >
                <CardKindIcon kind={card.kind} />
                <span>{cardKindLabel(card.kind)}</span>
              </span>
              <span className="muted text-xs">
                {outcome !== undefined
                  ? `已处理 · ${formatRelativeTime(item.resolvedAt ?? card.createdAt)}`
                  : formatRelativeTime(card.createdAt)}
              </span>
            </div>
            <h2>{cardDecisionQuestion(card)}</h2>
            <div className="desk-origin">
              <span className="desk-mono-badge">{monogramFor(card.agentLabel, monogramByName)}</span>
              <span>{card.agentLabel ?? '系统编排'}</span>
              <span className="desk-sep" aria-hidden="true">
                /
              </span>
              {card.channelId !== null ? (
                <button
                  type="button"
                  className="desk-origin-link"
                  onClick={() => navigateToThread(card)}
                >
                  <span>
                    {wsName ? `${wsName} · ` : ''}
                    {threadLabel}
                  </span>
                  <ExternalLink size={13} strokeWidth={1.6} aria-hidden="true" />
                </button>
              ) : (
                <span className="muted">{threadLabel}</span>
              )}
            </div>
          </div>
          {card.kind === 'permission' && outcome === undefined ? (
            <PermissionGuardIllustration />
          ) : null}
        </div>

        <div className="desk-decision-body">
          {body}
          {detailError !== null ? (
            <div className="fail-line" role="alert" style={{ marginTop: 12 }}>
              <AlertTriangle size={14} strokeWidth={1.6} aria-hidden="true" />
              <span>{detailError}</span>
              <Button
                size="sm"
                variant="ghost"
                onClick={() => {
                  setDetailError(null);
                  void refresh();
                }}
              >
                <RefreshCw size={13} strokeWidth={1.6} />
                <span>刷新</span>
              </Button>
            </div>
          ) : null}
        </div>

        <footer className="desk-decision-foot">{footer}</footer>
      </article>
    );
  }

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
          <Button
            size="sm"
            data-act="desk-new-room"
            onClick={() => createNewRoom()}
          >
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
                  <span className={`desk-group-count mono${id === 'now' && group === 'now' ? ' attend-count-inline' : ''}`}>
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
            <section className="desk-clear" aria-label="收件箱空状态">
              <Inbox size={36} strokeWidth={1.4} className="muted" aria-hidden="true" />
              <h2>
                {group === 'now'
                  ? '需要你的事都处理完了'
                  : group === 'later'
                    ? '目前没有需要稍后查看的提醒'
                    : '本次会话还没有处理记录'}
              </h2>
              <p className="muted text-sm">
                {group === 'now'
                  ? '这里只会在真正需要你拍板或介入时提醒你：'
                  : group === 'later'
                    ? '长时间无进展或越界事后提醒会出现在这里，不会打断当前工作。'
                    : '你在收件箱中批准、拒绝或委派处理过的事项会记录在这里。'}
              </p>
              {group === 'now' ? (
                <ul className="desk-clear-promises">
                  {INBOX_PROMISES.map((item) => (
                    <li key={item.kind}>{item.text}</li>
                  ))}
                </ul>
              ) : null}
              <div className="row-wrap">
                {group === 'now' && resolvedHistory.length > 0 ? (
                  <Button size="sm" onClick={() => setGroup('history')}>
                    查看处理记录
                  </Button>
                ) : group !== 'now' ? (
                  <Button size="sm" onClick={() => setGroup('now')}>
                    返回需要你
                  </Button>
                ) : null}
                <Button size="sm" variant="primary" onClick={() => createNewThread()}>
                  <Plus size={14} strokeWidth={1.6} />
                  <span>新对话</span>
                </Button>
              </div>
            </section>
          ) : (
            <div className="desk-split">
              <select
                id="mobile-items"
                className="desk-mobile-select"
                aria-label="切换待办事项"
                value={activeItem.id}
                onChange={(e) => setSelectedId(e.target.value)}
              >
                {visibleItems.map((item, idx) => (
                  <option key={item.id} value={item.id}>
                    {idx + 1} / {visibleItems.length} · {cardKindLabel(item.card.kind)} ·{' '}
                    {cardQueueSubject(item.card)}
                  </option>
                ))}
              </select>

              <div className="desk-tickets" role="listbox" aria-label="待办事项队列">
                {visibleItems.map((item) => {
                  const selected = item.id === activeItem.id;
                  const isAttendSelected = selected && group === 'now';
                  return (
                    <button
                      key={item.id}
                      type="button"
                      role="option"
                      aria-selected={selected}
                      data-ticket-id={item.id}
                      className={`desk-ticket${selected ? ' is-selected' : ''}${isAttendSelected ? ' inbox-card--attend' : ''}`}
                      onClick={() => setSelectedId(item.id)}
                    >
                      <span
                        className={`desk-ticket-symbol${isAttendSelected ? ' chip--attend' : ''}`}
                      >
                        <CardKindIcon kind={item.card.kind} />
                      </span>
                      <span className="desk-ticket-text">
                        <strong>{cardQueueSubject(item.card)}</strong>
                        <span>
                          {cardKindLabel(item.card.kind)}
                          {item.card.threadTitle ? ` · ${item.card.threadTitle}` : ''}
                        </span>
                      </span>
                      <time className="desk-ticket-time">
                        {item.outcome !== undefined ? (
                          <Check size={14} strokeWidth={1.8} aria-label="已处理" />
                        ) : (
                          formatRelativeTime(item.card.createdAt)
                        )}
                      </time>
                    </button>
                  );
                })}
              </div>

              {renderDetail(activeItem)}
            </div>
          )}

          {runningRows.length > 0 ? (
            <section className="desk-activity" aria-label="正在运行的智能体">
              <button
                type="button"
                className="desk-activity-head"
                aria-expanded={!activityFolded}
                onClick={() => setActivityFolded((prev) => !prev)}
              >
                <Activity size={17} strokeWidth={1.7} aria-hidden="true" />
                <span>正在运行</span>
                <span className="mono muted">{runningRows.length}</span>
                <ChevronDown
                  size={15}
                  strokeWidth={1.7}
                  className={`desk-activity-chev${activityFolded ? ' is-folded' : ''}`}
                  aria-hidden="true"
                />
              </button>

              {!activityFolded ? (
                <div className="desk-activity-list">
                  {runningRows.map((row: RunningRow) => {
                    const isSteering = runningSteerId === row.id;
                    return (
                      <div key={row.id} className="desk-active-row" data-running-id={row.id}>
                        <span className="desk-mono-badge">{monogramFor(row.agentLabel, monogramByName)}</span>
                        <b className="desk-active-agent">{row.agentLabel}</b>
                        <span className="desk-active-work">{row.verb}</span>
                        {row.channelId !== null ? (
                          <button
                            type="button"
                            className="desk-active-source"
                            onClick={() => {
                              rememberNavigationOrigin();
                              openThread(row.channelId, null);
                            }}
                          >
                            <span>{row.threadTitle}</span>
                            <ExternalLink size={13} strokeWidth={1.6} aria-hidden="true" />
                          </button>
                        ) : (
                          <span className="desk-active-source muted">{row.threadTitle}</span>
                        )}
                        <time className="desk-active-time mono">
                          <PresenceMark state="run" />
                          <span>{formatElapsedCompact(row.elapsedMs)}</span>
                        </time>
                        {row.channelId !== null ? (
                          <>
                            <button
                              type="button"
                              className="btn btn--ghost btn--sm desk-interrupt"
                              onClick={() =>
                                setRunningSteerId((prev) => (prev === row.id ? null : row.id))
                              }
                            >
                              <MessageSquare size={13} strokeWidth={1.6} aria-hidden="true" />
                              <span>插话</span>
                            </button>
                            <button
                              type="button"
                              className="desk-halt"
                              aria-label={`停止 ${row.threadTitle}`}
                              title="停止本轮"
                              onClick={() =>
                                setConfirmAction({
                                  kind: 'stop-run',
                                  channelId: row.channelId!,
                                  title: row.threadTitle,
                                })
                              }
                            >
                              <Square size={13} strokeWidth={1.7} />
                            </button>
                          </>
                        ) : null}
                        {isSteering && row.channelId !== null ? (
                          <div className="desk-active-steer">
                            <SteerInline
                              channelId={row.channelId}
                              defaultOpen
                              onCancel={() => setRunningSteerId(null)}
                              onSteer={async (chId, prompt) => {
                                await steer(chId, prompt);
                                setRunningSteerId(null);
                              }}
                            />
                          </div>
                        ) : null}
                      </div>
                    );
                  })}
                </div>
              ) : null}
            </section>
          ) : null}
        </div>
      </div>

      {/* 原生模态确认框（遵循 modern-web-guidance dialog 规范：showModal、取消项默认聚焦） */}
      <dialog
        ref={confirmDialogRef}
        className="desk-confirm-dialog"
        aria-labelledby="desk-confirm-title"
        onCancel={(ev) => {
          ev.preventDefault();
          setConfirmAction(null);
        }}
      >
        {confirmAction !== null ? (() => {
          const stopQueueKnowledge =
            confirmAction.kind === 'stop-run'
              ? resolveChannelQueueKnowledge(
                  {
                    queuedCountByChannel,
                    queuedItemsByChannel,
                    pendingSubmissionByChannelId,
                    pendingQueueRequestsByChannelId,
                    queueUnknownAfterReconnectByChannelId,
                  },
                  confirmAction.channelId,
                )
              : null;
          const stopDesc =
            stopQueueKnowledge?.kind === 'known_count'
              ? `停止后回合中止，并将清空当前会话的 ${stopQueueKnowledge.count} 条待发排队消息；已产生的改动留在工作树，不会自动回滚。`
              : stopQueueKnowledge?.kind === 'unknown'
                ? stopQueueKnowledge.reason === 'pending_queue'
                  ? `当前有排队请求尚未回执${stopQueueKnowledge.minCount ? `（已确认 ${stopQueueKnowledge.minCount} 条）` : ''}，停止后回合中止并可能清空待发队列中的消息；已产生的改动留在工作树，不会自动回滚。`
                  : stopQueueKnowledge.reason === 'reconnected'
                    ? '连接恢复后待发队列数量尚未重新同步，停止后回合中止并可能清空待发队列中的消息；已产生的改动留在工作树，不会自动回滚。'
                    : '当前待发队列数量尚未确认，停止后回合中止并可能清空待发队列中的消息；已产生的改动留在工作树，不会自动回滚。'
                : '停止后回合中止；当前无待发排队消息，已产生的改动留在工作树，不会自动回滚。';
          const stopAcceptLabel =
            stopQueueKnowledge?.kind === 'known_count'
              ? `停止并清空 ${stopQueueKnowledge.count} 条待发消息`
              : stopQueueKnowledge?.kind === 'unknown'
                ? '停止并可能清空待发队列'
                : '停止本轮';
          return (
            <>
              <h2 id="desk-confirm-title">
                {confirmAction.kind === 'session'
                  ? '允许本会话的后续同类操作？'
                  : confirmAction.kind === 'cancel-plan'
                    ? `取消「${confirmAction.card.title}」执行计划？`
                    : `停止「${confirmAction.title}」这一轮？`}
              </h2>
              <p className="desk-confirm-desc">
                {confirmAction.kind === 'session'
                  ? '本次及当前会话内与该授权范围匹配的同类操作将自动放行，不再逐次询问。会话结束后自动恢复询问，且不会扩大子任务允许路径。'
                  : confirmAction.kind === 'cancel-plan'
                    ? '待执行的子任务将被取消，隔离工作树将被回收。main 分支不会被改动。'
                    : stopDesc}
              </p>
              <div className="desk-confirm-actions">
                <Button
                  size="sm"
                  autoFocus
                  onClick={() => setConfirmAction(null)}
                >
                  取消
                </Button>
                <Button
                  size="sm"
                  variant={confirmAction.kind === 'session' ? 'primary' : 'danger'}
                  data-act="desk-confirm-accept"
                  onClick={handleConfirmAccept}
                >
                  {confirmAction.kind === 'session'
                    ? '本会话允许'
                    : confirmAction.kind === 'cancel-plan'
                      ? '确认取消计划'
                      : stopAcceptLabel}
                </Button>
              </div>
            </>
          );
        })() : null}
      </dialog>
    </section>
  );
}
