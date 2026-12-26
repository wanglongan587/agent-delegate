import {
  type AdapterId,
  type Channel,
  type ChannelMember,
  type ExecutionPlan,
  IMAGE_ONLY_FALLBACK_CONTENT,
  type Message,
  type PermissionDecision,
  type PermissionRequestRecord,
  type RosterAgent,
  type TurnTimelineItem,
} from '@agent-delegate/contracts';
import {
  AlertTriangle,
  Check,
  CheckCircle2,
  ChevronDown,
  CircleAlert,
  Copy,
  ExternalLink,
  FileCode2,
  FileText,
  Gauge,
  GitBranch,
  KeyRound,
  Lock,
  Menu,
  MoreHorizontal,
  PanelRight,
  RotateCcw,
  ShieldAlert,
  Square,
  SquareTerminal,
  Timer,
  Users,
  WifiOff,
  ArrowDown,
  ArrowRight,
} from 'lucide-react';
import { Fragment, type ReactElement, useEffect, useMemo, useRef, useState } from 'react';
import { formatFullTimestamp, formatRelativeTime } from '../../shared/lib/format-time.js';
import {
  type ExecutionFailurePresentation,
  adapterDisplayName,
  defaultModelForEngine,
  formatEngineDisplayName,
  isUserStoppedReason,
  presentExecutionFailure,
  selectAlternativeEngine,
  selectAvailableEngine,
} from '../../shared/lib/engine-availability.js';

function toKnownAdapterId(id: string | null | undefined): AdapterId | null {
  switch (id) {
    case 'claude-code':
    case 'codex':
    case 'opencode':
    case 'pi':
    case 'antigravity':
      return id;
    default:
      return null;
  }
}

function FailureDiagnosticIcon({
  icon,
}: {
  readonly icon: ExecutionFailurePresentation['icon'];
}): ReactElement {
  switch (icon) {
    case 'key':
      return <KeyRound size={16} strokeWidth={1.5} aria-hidden="true" />;
    case 'gauge':
      return <Gauge size={16} strokeWidth={1.5} aria-hidden="true" />;
    case 'lock':
      return <Lock size={16} strokeWidth={1.5} aria-hidden="true" />;
    case 'shield':
      return <ShieldAlert size={16} strokeWidth={1.5} aria-hidden="true" />;
    case 'timer':
      return <Timer size={16} strokeWidth={1.5} aria-hidden="true" />;
    case 'wifi':
      return <WifiOff size={16} strokeWidth={1.5} aria-hidden="true" />;
    default:
      return <CircleAlert size={16} strokeWidth={1.5} aria-hidden="true" />;
  }
}

function FailureDiagnosticCard({
  presentation,
  rawError,
}: {
  readonly presentation: ExecutionFailurePresentation;
  readonly rawError: string;
}): ReactElement {
  return (
    <div className="execution-failure-card" role="alert" data-failure-category={presentation.category}>
      <strong className="row-sm">
        <FailureDiagnosticIcon icon={presentation.icon} />
        <span>{presentation.title}</span>
      </strong>
      <p>{presentation.guidance}</p>
      <details className="execution-failure-details">
        <summary>查看原始错误</summary>
        <div className="execution-failure-raw mono text-xs">{rawError}</div>
      </details>
    </div>
  );
}

function TurnStoppedNotice({
  toolCallCount,
  editedFileCount,
}: {
  readonly toolCallCount: number;
  readonly editedFileCount: number;
}): ReactElement {
  const parts: string[] = [];
  if (toolCallCount > 0) {
    parts.push(`已执行 ${toolCallCount} 次工具调用`);
  }
  if (editedFileCount > 0) {
    parts.push(`已记录改动 ${editedFileCount} 个文件`);
  } else {
    parts.push('已保留当前输出，可在右侧「变更」核对文件改动');
  }
  return (
    <div className="turn-stopped-notice" role="status" data-turn-stopped="true">
      <Square size={12} strokeWidth={1.8} className="shrink-0" aria-hidden="true" />
      <strong>已停止</strong>
      <span className="turn-stopped-notice__summary">{parts.join(' · ')}</span>
    </div>
  );
}
import {
  derivePermissionImpact,
  derivePermissionPathCheck,
  formatTrustModeLabel,
} from '../../shared/lib/inbox-model.js';
import { getVocab } from '../../shared/lib/vocab.js';
import { isTauriDesktop, openExternalEditor } from '../../shared/api/desktop-bridge.js';
import { formatModShortcut } from '../../shared/lib/platform.js';
import { permissionCategoryLabel, planStatusWord } from '../../shared/lib/status-dict.js';
import { classifyInternalText } from '../../shared/lib/internal-text.js';
import { getSharedApiClient, makeScopedDiffKey, useAppStore } from '../../shared/state/app-store.js';
import { focusInboxStreamCard, isExpiredOrStaleError, openInboxTodoDrawer, requestInboxRefresh, resolveInboxPermissionViaBridge, useInboxBridgeStore } from '../../shared/state/inbox-bridge.js';
import { resolveChannelQueueKnowledge, useChatStore } from '../../stores/chat-store.js';
import { usePlanStore } from '../../stores/plan-store.js';
import { useReviewStore } from '../../stores/review-store.js';
import { useSystemLogStore, type SystemLogEntry } from '../../stores/system-log-store.js';
import type { RunStreamBuffer } from '../../shared/state/types.js';
import {
  consumePendingScrollRestore,
  rememberNavigationOrigin,
  returnToNavigationOrigin,
} from '../../stores/ui-actions.js';
import { useWorkbenchStore } from '../../stores/workbench-store.js';
import { resolveChannelPlan } from '../../shared/lib/plan-selector.js';
import { isNarrowViewportNow, useIsNarrowViewport } from '../../shared/lib/viewport-focus.js';
import {
  HeaderAttendPill,
  HeaderReturnOriginButton,
  HeaderSearchCompactButton,
} from '../layout/StageHeader.js';
import {
  buildLiveStreamSegments,
  groupPersistedTimeline,
  messageThinkingText,
  selectChannelLiveStreams,
  splitThinkingBlocks,
} from '../../lib/stream-model.js';
import { RoomMembersModal } from '../modals/RoomMembersModal.js';
import { RoomRoutingSpine } from '../room/RoomRoutingSpine.js';
import {
  RoomCardErrorBanner,
  RoomHandoffCardStatus,
  RoomRequirementCard,
  RoomUnresolvedBlock,
} from '../room/RoomRequirementCard.js';
import {
  deriveNextSpeaker,
  derivePickedAgentFromDraft,
  deriveUnansweredMentions,
  deriveUnresolvedLines,
  formatRoomMentionToken,
  isSpeakableMember,
  pickDefaultRoomMembers,
  replaceOrRemoveAutoMentionToken,
  toRoomMembers,
  type RoomMemberLike,
} from '../../shared/lib/room-model.js';
import { useRoomCardsStore } from '../../stores/room-store.js';
import { Button, MarkdownView } from '../../shared/ui/index.js';
import { isNodeLike, registerOverlayLayer } from '../../shared/ui/dialog-a11y.js';
import { PresenceMark } from '../../shared/ui/PresenceMark.js';
import type { MarkdownLocalImageRenderProps } from '../../shared/ui/MarkdownView.js';
import { type ChangedFileItem, ChangedFilesStrip } from './ChangedFilesStrip.js';
import { DelegationList } from './DelegationList.js';
import { EmptyThreadStarter } from './EmptyThreadStarter.js';
import { LiveTurnExecutionSpine } from './LiveTurnExecutionSpine.js';
import { PlanApprovalCard } from './PlanApprovalCard.js';
import { PlanDeliveryCard } from './PlanDeliveryCard.js';
import { PlanDock } from './PlanDock.js';
import { PlanProposalRejectedCard } from './PlanProposalRejectedCard.js';
import { SubtaskDetailDrawer } from './SubtaskDetailDrawer.js';
import { SystemLogDock } from './SystemLogDock.js';
import { TaskRoutingReceiptBar } from '../../features/roster-library/index.js';
import { TurnThinkingHeader } from './TurnThinkingHeader.js';
import {
  type LegacyWorkTraceStep,
  toolCallEntryToTurnToolItem,
  TurnToolGroup,
} from './TurnToolGroup.js';
import {
  type ComposerSubmitOutcome,
  type PendingComposerImage,
  UnifiedComposer,
} from './UnifiedComposer.js';
import { ChannelAttachmentImage } from './ChannelAttachmentImage.js';
import { WorkspaceMarkdownImage } from '../../shared/ui/WorkspaceMarkdownImage.js';

async function fileToBase64(file: File): Promise<string> {
  const buf = await file.arrayBuffer();
  const bytes = new Uint8Array(buf);
  let binary = '';
  const chunkSize = 0x8000;
  for (let i = 0; i < bytes.length; i += chunkSize) {
    binary += String.fromCharCode(...bytes.subarray(i, i + chunkSize));
  }
  return globalThis.btoa(binary);
}

async function uploadPendingImages(
  channelId: string,
  images: readonly PendingComposerImage[] | undefined,
): Promise<string[]> {
  if (images === undefined || images.length === 0) {
    return [];
  }
  const api = getSharedApiClient();
  const uploadedIds: string[] = [];
  for (const img of images) {
    const dataBase64 = await fileToBase64(img.file);
    const res = await api.uploadChannelAttachment(channelId, {
      name: img.name,
      mimeType: img.mimeType,
      dataBase64,
    });
    uploadedIds.push(res.attachment.id);
  }
  return uploadedIds;
}

function renderWorkspaceMarkdownImage(props: MarkdownLocalImageRenderProps): ReactElement | null {
  if (!props.workspaceId) {
    return null;
  }
  return (
    <WorkspaceMarkdownImage
      workspaceId={props.workspaceId}
      channelId={props.channelId}
      subtaskId={props.subtaskId}
      runId={props.runId}
      filePath={props.filePath}
      alt={props.alt}
    />
  );
}

export interface CenterEditorialStreamProps {
  readonly className?: string;
}

function resolveSenderClass(senderType: Message['senderType']): string {
  switch (senderType) {
    case 'user':
      return 'turn-entry turn-entry--user';
    case 'system':
      return 'turn-entry turn-entry--system';
    default:
      return 'turn-entry';
  }
}

function isSafeHttpUrl(rawUrl: string): boolean {
  try {
    const parsed = new URL(rawUrl);
    return parsed.protocol === 'http:' || parsed.protocol === 'https:';
  } catch {
    return false;
  }
}

function isSystemFailureMessage(msg: Message): boolean {
  if (isUserStoppedReason(msg.metadata.failureReason, msg.content)) {
    return false;
  }
  const meta = msg.metadata as Readonly<Record<string, unknown>>;
  if (
    msg.metadata.failureReason !== undefined ||
    meta['isError'] === true ||
    meta['failed'] === true
  ) {
    return true;
  }
  if (msg.senderType !== 'system') {
    return false;
  }
  if (
    /(?:无|没有|未发现|已修复|已解决|已恢复)(?:任何)?(?:失败|错误|异常)/.test(msg.content)
  ) {
    return false;
  }
  return /^(?:Error|Failed|Aborted|Timeout|执行失败|运行失败|请求失败|连接失败|权限被拒|超时)[:：\s]|(?:Driver\s+reported\s+a\s+failed|timed\s+out|Unauthorized|rate[_ ]?limit|ECONNREFUSED|status\s+[45]\d\d|(?:^|\s)(?:failed|aborted|error)\b(?!\s+(?:free|resolved|fixed)))/i.test(
    msg.content,
  );
}

function TurnCopyButton({ text }: { readonly text: string }): ReactElement {
  const [copyState, setCopyState] = useState<'idle' | 'copied' | 'failed'>('idle');
  const timerRef = useRef<ReturnType<typeof setTimeout> | null>(null);

  useEffect(() => {
    return () => {
      if (timerRef.current !== null) {
        clearTimeout(timerRef.current);
      }
    };
  }, []);

  function scheduleReset(next: 'copied' | 'failed'): void {
    setCopyState(next);
    if (timerRef.current !== null) {
      clearTimeout(timerRef.current);
    }
    timerRef.current = setTimeout(() => setCopyState('idle'), 1800);
  }

  function handleCopy(): void {
    if (
      typeof globalThis.navigator !== 'undefined' &&
      globalThis.navigator.clipboard !== undefined &&
      typeof globalThis.navigator.clipboard.writeText === 'function'
    ) {
      void globalThis.navigator.clipboard.writeText(text).then(
        () => scheduleReset('copied'),
        () => {
          scheduleReset(fallbackExecCopy(text) ? 'copied' : 'failed');
        },
      );
      return;
    }
    scheduleReset(fallbackExecCopy(text) ? 'copied' : 'failed');
  }

  return (
    <button
      type="button"
      className="turn-hover-action"
      aria-label={
        copyState === 'copied'
          ? '已复制 Markdown'
          : copyState === 'failed'
            ? '复制失败'
            : '复制 Markdown'
      }
      aria-live="polite"
      onClick={handleCopy}
    >
      {copyState === 'copied' ? <Check size={14} strokeWidth={1.5} /> : <Copy size={14} strokeWidth={1.5} />}
      <span>{copyState === 'copied' ? '已复制' : copyState === 'failed' ? '复制失败' : '复制'}</span>
    </button>
  );
}

function fallbackExecCopy(text: string): boolean {
  if (typeof globalThis.document === 'undefined' || typeof globalThis.document.execCommand !== 'function') {
    return false;
  }
  try {
    const el = globalThis.document.createElement('textarea');
    el.value = text;
    el.setAttribute('readonly', 'true');
    el.style.position = 'fixed';
    el.style.opacity = '0';
    globalThis.document.body.appendChild(el);
    el.select();
    const ok = globalThis.document.execCommand('copy');
    el.remove();
    return ok;
  } catch {
    return false;
  }
}

const AUTO_SCROLL_THRESHOLD_PX = 64;

function CenterSidebarToggleButton({ id }: { readonly id?: string }): ReactElement {
  const sidebarCollapsed = useAppStore((s) => s.sidebarCollapsed);
  const mobileDrawerOpen = useAppStore((s) => s.mobileDrawerOpen);
  const setSidebarCollapsed = useAppStore((s) => s.setSidebarCollapsed);
  const setMobileDrawerOpen = useAppStore((s) => s.setMobileDrawerOpen);
  const isNarrow = useIsNarrowViewport();

  function handleToggleSidebar(): void {
    if (isNarrowViewportNow()) {
      setMobileDrawerOpen(!mobileDrawerOpen);
    } else {
      setSidebarCollapsed(!sidebarCollapsed);
    }
  }

  const isExpanded = isNarrow ? mobileDrawerOpen : !sidebarCollapsed;
  const label = isExpanded ? '切换左侧导航栏' : '展开左侧导航栏';

  return (
    <button
      id={id}
      type="button"
      className="btn btn--ghost btn--icon stage-nav-toggle"
      title={`${label} (${formatModShortcut('B')})`}
      aria-label={label}
      aria-controls="left-sidebar"
      aria-expanded={isExpanded}
      onClick={handleToggleSidebar}
    >
      <Menu size={19} strokeWidth={1.6} aria-hidden="true" />
    </button>
  );
}

function CenterNarrowSplitSwitch({
  id,
  channelId,
  workspaceKind,
  splitTabLabel,
  changedFileCount,
}: {
  readonly id?: string;
  readonly channelId: string | null;
  readonly workspaceKind: string | null;
  readonly splitTabLabel: string;
  readonly changedFileCount: number;
}): ReactElement | null {
  const splitActivePane = useAppStore((s) => s.splitActivePane);
  const setSplitActivePane = useAppStore((s) => s.setSplitActivePane);

  if (channelId === null || workspaceKind === 'virtual') {
    return null;
  }

  function handleSelectDiffPane(): void {
    if (channelId !== null) {
      const wb = useWorkbenchStore.getState();
      const chState = wb.getChannelState(channelId);
      if (changedFileCount > 0 && chState.tabs.length === 0) {
        wb.openAllChangesTab(channelId);
      } else {
        wb.setChannelOpen(channelId, true);
      }
    }
    setSplitActivePane('diff');
  }

  return (
    <div
      id={id}
      className="segmented split-only"
      role="group"
      aria-label="窄窗视图切换"
    >
      <button
        type="button"
        className="segmented-btn"
        aria-pressed={splitActivePane === 'stream'}
        onClick={() => setSplitActivePane('stream')}
      >
        对话
      </button>
      <button
        type="button"
        className="segmented-btn"
        aria-pressed={splitActivePane === 'diff'}
        title={
          changedFileCount > 0
            ? `${splitTabLabel}（${changedFileCount} 个改动文件）`
            : `打开文件与${splitTabLabel}面板`
        }
        onClick={handleSelectDiffPane}
      >
        {splitTabLabel}
      </button>
    </div>
  );
}

export function CenterEditorialStream({ className }: CenterEditorialStreamProps): ReactElement {
  const selectedWorkspaceId = useAppStore((s) => s.selectedWorkspaceId);
  const workspaces = useAppStore((s) => s.workspaces);
  const initialDataLoaded = useAppStore((s) => s.initialDataLoaded);
  const driversModels = useAppStore((s) => s.driversModels);
  const rosterAgents = useAppStore((s) => s.rosterAgents);
  const activeRoutingGroupByScope = useAppStore((s) => s.activeRoutingGroupByScope);
  const latestRoutingReceiptByChannelId = useAppStore((s) => s.latestRoutingReceiptByChannelId);
  const clearChannelRoutingReceipt = useAppStore((s) => s.clearChannelRoutingReceipt);
  const skills = useAppStore((s) => s.skills);
  const composerDraft = useAppStore((s) => s.composerDraft);
  const focusedDiffFilePath = useAppStore((s) => s.focusedDiffFilePath);
  const activeDiffScope = useAppStore((s) => s.activeDiffScope);
  const activeDiffSnapshotId = useAppStore((s) => s.activeDiffSnapshotId);
  const scopedDiffsByKey = useAppStore((s) => s.scopedDiffsByKey);
  const scopedDiffStatsByKey = useAppStore((s) => s.scopedDiffStatsByKey);
  const scopedDiffFullByKey = useAppStore((s) => s.scopedDiffFullByKey);
  const pendingPermissions = useAppStore((s) => s.pendingPermissions);

  const activeView = useAppStore((s) => s.activeView);
  const splitActivePane = useAppStore((s) => s.splitActivePane);
  const isNarrowViewport = useIsNarrowViewport();
  const stageHeaderActive =
    activeView !== 'workspaces' || (isNarrowViewport && splitActivePane === 'diff');

  const setComposerDraft = useAppStore((s) => s.setComposerDraft);
  const setFocusedDiffFilePath = useAppStore((s) => s.setFocusedDiffFilePath);
  const setWorkspaceImportOpen = useAppStore((s) => s.setWorkspaceImportOpen);
  const openSettings = useAppStore((s) => s.openSettings);
  const membersModalOpen = useAppStore((s) => s.roomMembersModalOpen);
  const setMembersModalOpen = useAppStore((s) => s.setRoomMembersModalOpen);
  const pushNotification = useAppStore((s) => s.pushNotification);
  const requestGuardedAction = useAppStore((s) => s.requestGuardedAction);
  const findOrCreatePlannerAgent = useAppStore((s) => s.findOrCreatePlannerAgent);
  const targetStreamCard = useInboxBridgeStore((s) => s.targetStreamCard);
  const focusStreamCard = focusInboxStreamCard;
  const inboxModel = useInboxBridgeStore((s) => s.model);
  const inboxBrief = useInboxBridgeStore((s) => s.brief);
  const openTodoDrawer = openInboxTodoDrawer;
  const navigationOrigin = useAppStore((s) => s.navigationOrigin);
  const permissionLifecycleById = useInboxBridgeStore((s) => s.permissionLifecycleById);
  const resolveInboxPermission = resolveInboxPermissionViaBridge;

  const channelsByWorkspace = useChatStore((s) => s.channelsByWorkspace);
  const selectedChannelId = useChatStore((s) => s.selectedChannelId);
  const channelMembers = useChatStore((s) => s.channelMembers);
  const messagesByChannel = useChatStore((s) => s.messagesByChannel);
  const draftByChannelId = useChatStore((s) => s.draftByChannelId);
  const pendingSubmissionByChannelId = useChatStore((s) => s.pendingSubmissionByChannelId);
  const pendingQueueRequestsByChannelId = useChatStore((s) => s.pendingQueueRequestsByChannelId);
  const queueUnknownAfterReconnectByChannelId = useChatStore(
    (s) => s.queueUnknownAfterReconnectByChannelId,
  );
  const abortingByChannelId = useChatStore((s) => s.abortingByChannelId);
  const composerErrorByChannelId = useChatStore((s) => s.composerErrorByChannelId);
  const composerNoticeByChannelId = useChatStore((s) => s.composerNoticeByChannelId);
  const setChannelDraft = useChatStore((s) => s.setChannelDraft);
  const beginChannelSubmission = useChatStore((s) => s.beginChannelSubmission);
  const completeChannelSubmission = useChatStore((s) => s.completeChannelSubmission);
  const beginChannelAbort = useChatStore((s) => s.beginChannelAbort);
  const finishChannelAbort = useChatStore((s) => s.finishChannelAbort);
  const setChannelComposerError = useChatStore((s) => s.setChannelComposerError);
  const setChannelComposerNotice = useChatStore((s) => s.setChannelComposerNotice);
  const liveStreamsByRunId = useChatStore((s) => s.liveStreamsByRunId);
  const subtaskDriverRunMetaByRunId = useChatStore((s) => s.subtaskDriverRunMetaByRunId);
  const activeRunIdsByChannel = useChatStore((s) => s.activeRunIdsByChannel);
  const routingStatusByChannel = useChatStore((s) => s.routingStatusByChannel);
  const queuedCountByChannel = useChatStore((s) => s.queuedCountByChannel);
  const queuedItemsByChannel = useChatStore((s) => s.queuedItemsByChannel);
  const subtaskDrawerId = useChatStore((s) => s.subtaskDrawerId);
  const subtaskDrawerFocusIntent = useChatStore((s) => s.subtaskDrawerFocusIntent);
  const subtaskDrawerFocusNonce = useChatStore((s) => s.subtaskDrawerFocusNonce);

  const createChannel = useChatStore((s) => s.createChannel);
  const updateChannel = useChatStore((s) => s.updateChannel);
  const sendMessage = useChatStore((s) => s.sendMessage);
  const selectChannel = useChatStore((s) => s.selectChannel);
  const queueChannelMessage = useChatStore((s) => s.queueChannelMessage);
  const steerChannel = useChatStore((s) => s.steerChannel);
  const abortChannel = useChatStore((s) => s.abortChannel);
  const openSubtaskDrawer = useChatStore((s) => s.openSubtaskDrawer);

  const plansByWorkspace = usePlanStore((s) => s.plansByWorkspace);
  const planDetailsById = usePlanStore((s) => s.planDetailsById);
  const planDiffsByKey = usePlanStore((s) => s.planDiffsByKey);
  const planDiffStatsByKey = usePlanStore((s) => s.planDiffStatsByKey);
  const selectedSubtaskId = usePlanStore((s) => s.selectedSubtaskId);
  const loadPlanDiff = usePlanStore((s) => s.loadPlanDiff);
  const dirtyTreeConflictPlanId = usePlanStore((s) => s.dirtyTreeConflictPlanId);
  const mutatingPlan = usePlanStore((s) => s.mutatingPlan);
  const pendingSubtaskActionById = usePlanStore((s) => s.pendingSubtaskActionById);
  const subtaskActionErrorById = usePlanStore((s) => s.subtaskActionErrorById);
  const approvePlan = usePlanStore((s) => s.approvePlan);
  const cancelPlan = usePlanStore((s) => s.cancelPlan);
  const clearDirtyTreeConflict = usePlanStore((s) => s.clearDirtyTreeConflict);
  const selectPlan = usePlanStore((s) => s.selectPlan);
  const selectSubtask = usePlanStore((s) => s.selectSubtask);
  const pauseSubtask = usePlanStore((s) => s.pauseSubtask);
  const continueSubtask = usePlanStore((s) => s.continueSubtask);

  const [groupMenuOpen, setGroupMenuOpen] = useState(false);
  const groupMenuAnchorRef = useRef<HTMLDivElement | null>(null);
  const groupMenuRef = useRef<HTMLDivElement | null>(null);
  const [mobileHeaderMenuOpen, setMobileHeaderMenuOpen] = useState(false);
  const mobileHeaderMenuAnchorRef = useRef<HTMLDivElement | null>(null);
  const mobileHeaderMenuRef = useRef<HTMLDivElement | null>(null);

  useEffect(() => {
    if (!mobileHeaderMenuOpen || typeof globalThis.document === 'undefined') {
      return;
    }
    const doc = mobileHeaderMenuRef.current?.ownerDocument ?? globalThis.document;
    const layer = registerOverlayLayer(doc, {
      kind: 'popover',
      getRootElement: () => mobileHeaderMenuRef.current,
      baseZIndex: 45,
    });
    const onKeyDown = (event: KeyboardEvent): void => {
      if (event.isComposing || event.keyCode === 229) {
        return;
      }
      if (!layer.isTopmost()) {
        return;
      }
      if (event.key === 'Escape') {
        event.preventDefault();
        event.stopPropagation();
        event.stopImmediatePropagation();
        setMobileHeaderMenuOpen(false);
        doc.getElementById('btn-header-mobile-more')?.focus();
        return;
      }
      if (event.key === 'ArrowDown' || event.key === 'ArrowUp' || event.key === 'Home' || event.key === 'End') {
        const items = Array.from(
          mobileHeaderMenuRef.current?.querySelectorAll<HTMLElement>('[role="menuitem"]:not(:disabled)') ?? [],
        );
        if (items.length === 0) return;
        event.preventDefault();
        const cur = items.indexOf(doc.activeElement as HTMLElement);
        const next =
          event.key === 'Home'
            ? 0
            : event.key === 'End'
              ? items.length - 1
              : cur < 0
                ? event.key === 'ArrowUp'
                  ? items.length - 1
                  : 0
                : (cur + (event.key === 'ArrowUp' ? -1 : 1) + items.length) % items.length;
        items[next]?.focus();
      }
    };
    const onPointerDown = (event: PointerEvent | MouseEvent): void => {
      if (!layer.isTopmost()) {
        return;
      }
      const target = isNodeLike(event.target) ? event.target : null;
      if (target === null || mobileHeaderMenuAnchorRef.current?.contains(target)) {
        return;
      }
      setMobileHeaderMenuOpen(false);
    };
    const keyTarget = doc.defaultView ?? globalThis.window ?? doc;
    keyTarget.addEventListener('keydown', onKeyDown, true);
    doc.addEventListener('mousedown', onPointerDown);
    return () => {
      keyTarget.removeEventListener('keydown', onKeyDown, true);
      doc.removeEventListener('mousedown', onPointerDown);
      layer.dispose();
    };
  }, [mobileHeaderMenuOpen]);

  useEffect(() => {
    if (!groupMenuOpen || typeof globalThis.document === 'undefined') {
      return;
    }
    const doc = groupMenuRef.current?.ownerDocument ?? globalThis.document;
    const layer = registerOverlayLayer(doc, {
      kind: 'popover',
      getRootElement: () => groupMenuRef.current,
      baseZIndex: 45,
    });
    const onKeyDown = (event: KeyboardEvent): void => {
      if (event.isComposing || event.keyCode === 229) {
        return;
      }
      if (!layer.isTopmost()) {
        return;
      }
      if (event.key === 'Escape') {
        event.preventDefault();
        event.stopPropagation();
        event.stopImmediatePropagation();
        setGroupMenuOpen(false);
        const btn = doc.getElementById('btn-group-menu');
        btn?.focus();
        return;
      }
      if (event.key === 'ArrowDown' || event.key === 'ArrowUp' || event.key === 'Home' || event.key === 'End') {
        const items = Array.from(
          groupMenuRef.current?.querySelectorAll<HTMLElement>('[role="menuitem"]:not(:disabled)') ?? [],
        );
        if (items.length === 0) return;
        event.preventDefault();
        const cur = items.indexOf(doc.activeElement as HTMLElement);
        const next =
          event.key === 'Home'
            ? 0
            : event.key === 'End'
              ? items.length - 1
              : cur < 0
                ? event.key === 'ArrowUp'
                  ? items.length - 1
                  : 0
                : (cur + (event.key === 'ArrowUp' ? -1 : 1) + items.length) % items.length;
        items[next]?.focus();
      }
    };
    const onPointerDown = (event: PointerEvent | MouseEvent): void => {
      if (!layer.isTopmost()) {
        return;
      }
      const target = isNodeLike(event.target) ? event.target : null;
      if (target === null) {
        return;
      }
      if (groupMenuAnchorRef.current?.contains(target)) {
        return;
      }
      setGroupMenuOpen(false);
    };
    const keyTarget = doc.defaultView ?? globalThis.window ?? doc;
    keyTarget.addEventListener('keydown', onKeyDown, true);
    doc.addEventListener('mousedown', onPointerDown);
    return () => {
      keyTarget.removeEventListener('keydown', onKeyDown, true);
      doc.removeEventListener('mousedown', onPointerDown);
      layer.dispose();
    };
  }, [groupMenuOpen]);
  const [resolvingPermIds, setResolvingPermIds] = useState<ReadonlySet<string>>(new Set());
  const [permStateById, setPermStateById] = useState<
    Readonly<Record<string, { readonly message: string; readonly expired: boolean }>>
  >({});
  const [highlightedPermissionId, setHighlightedPermissionId] = useState<string | null>(null);
  const [showScrollBottom, setShowScrollBottom] = useState(false);
  const [creatingStarterChannel, setCreatingStarterChannel] = useState(false);
  const [autoApproveSaving, setAutoApproveSaving] = useState(false);
  const [autoApproveErrorByChannel, setAutoApproveErrorByChannel] = useState<
    Readonly<Record<string, string | null>>
  >({});

  const messageListRef = useRef<HTMLDivElement | null>(null);
  const composerRef = useRef<HTMLTextAreaElement | null>(null);
  const inFlightPermIdsRef = useRef<Set<string>>(new Set());
  const inFlightPlanActionRef = useRef<Set<string>>(new Set());
  const prevChannelIdRef = useRef<string | null>(null);
  const isNearBottomRef = useRef<boolean>(true);
  const permissionCardRefs = useRef<Map<string, HTMLElement>>(new Map());
  const seenPermissionKeysRef = useRef<Set<string>>(new Set());

  const selectedWorkspace = useMemo(
    () => workspaces.find((w) => w.id === selectedWorkspaceId) ?? null,
    [workspaces, selectedWorkspaceId],
  );

  const activeChannel: Channel | null = useMemo(() => {
    if (selectedChannelId === null) {
      return null;
    }
    for (const channels of Object.values(channelsByWorkspace)) {
      const found = channels.find((c) => c.id === selectedChannelId);
      if (found !== undefined) {
        return found;
      }
    }
    return null;
  }, [channelsByWorkspace, selectedChannelId]);

  const channelWorkspace = useMemo(() => {
    if (activeChannel !== null) {
      return workspaces.find((w) => w.id === activeChannel.workspaceId) ?? selectedWorkspace;
    }
    return selectedWorkspace;
  }, [activeChannel, workspaces, selectedWorkspace]);

  const vocab = useMemo(() => getVocab(channelWorkspace), [channelWorkspace]);

  const suppressAutoScrollRef = useRef(false);
  const pendingAsyncScrollRef = useRef<{ readonly channelId: string; readonly scrollTop: number } | null>(null);
  const hasSelectedAnyChannelRef = useRef(false);

  useEffect(() => {
    const nextId = activeChannel?.id ?? null;
    const restoredScrollTop = nextId !== null ? consumePendingScrollRestore(nextId) : null;
    if (restoredScrollTop !== null && messageListRef.current !== null && nextId !== null) {
      const el = messageListRef.current;
      el.scrollTop = restoredScrollTop;
      suppressAutoScrollRef.current = true;
      const hasOverflow = el.scrollHeight > el.clientHeight;
      if (hasOverflow) {
        pendingAsyncScrollRef.current = null;
      } else if (restoredScrollTop > 0) {
        // Real browsers clamp scrollTop to 0 until async messages populate overflow height;
        // retain the target scrollTop so it is applied once messages render.
        pendingAsyncScrollRef.current = { channelId: nextId, scrollTop: restoredScrollTop };
      } else {
        pendingAsyncScrollRef.current = null;
      }
      const distanceFromBottom = el.scrollHeight - restoredScrollTop - el.clientHeight;
      const nearBottom = hasOverflow
        ? distanceFromBottom <= AUTO_SCROLL_THRESHOLD_PX
        : restoredScrollTop === 0;
      isNearBottomRef.current = nearBottom;
      setShowScrollBottom(!nearBottom);
    } else {
      pendingAsyncScrollRef.current = null;
      suppressAutoScrollRef.current = false;
      isNearBottomRef.current = true;
      setShowScrollBottom(false);
    }

    if (nextId !== null) {
      const storedByChannel = useChatStore.getState().draftByChannelId;
      if (!hasSelectedAnyChannelRef.current && prevChannelIdRef.current === null && !(nextId in storedByChannel)) {
        const initialDraft = useAppStore.getState().composerDraft;
        if (initialDraft.length > 0) {
          setChannelDraft(nextId, initialDraft);
        }
      } else {
        setComposerDraft(storedByChannel[nextId] ?? '');
      }
      hasSelectedAnyChannelRef.current = true;
    }
    prevChannelIdRef.current = nextId;
  }, [activeChannel?.id, setChannelDraft, setComposerDraft]);

  const activeChannelDraft =
    activeChannel !== null ? (draftByChannelId[activeChannel.id] ?? '') : composerDraft;
  const activeComposerError =
    activeChannel !== null ? (composerErrorByChannelId[activeChannel.id] ?? null) : null;
  const activeComposerNotice =
    activeChannel !== null ? (composerNoticeByChannelId[activeChannel.id] ?? null) : null;
  const activeComposerSubmitting =
    activeChannel !== null ? pendingSubmissionByChannelId[activeChannel.id] !== undefined : false;
  const activeComposerAborting =
    activeChannel !== null ? abortingByChannelId[activeChannel.id] === true : false;

  function formatSubmissionError(err: unknown, fallback: string): string {
    const raw = err instanceof Error && err.message.trim().length > 0 ? err.message : fallback;
    const isNetwork =
      err instanceof TypeError ||
      /failed to fetch|network|disconnect|timeout|ECONNREFUSED|aborted/i.test(raw);
    return isNetwork
      ? `${raw}（网络连接中断或结果未确认，草稿与引用已保留，请核对后重试）`
      : `${raw}（草稿与引用已保留）`;
  }

  function handleChangeChannelDraft(nextDraft: string): void {
    if (activeChannel !== null) {
      setChannelDraft(activeChannel.id, nextDraft);
      if (composerNoticeByChannelId[activeChannel.id] !== null) {
        setChannelComposerNotice(activeChannel.id, null);
      }
    }
    setComposerDraft(nextDraft);
  }

  const rosterMap = useMemo(() => {
    const map = new Map<string, RosterAgent>();
    for (const agent of rosterAgents) {
      map.set(agent.id, agent);
    }
    return map;
  }, [rosterAgents]);

  const plannerAgent =
    activeChannel?.type === 'planner' && activeChannel.plannerAgentId !== null
      ? rosterMap.get(activeChannel.plannerAgentId)
      : undefined;

  const activeRole =
    activeChannel !== null
      ? (activeChannel.defaultRoleId !== null
          ? rosterMap.get(activeChannel.defaultRoleId)
          : plannerAgent) ?? rosterAgents.find((a) => a.enabled)
      : rosterAgents.find((a) => a.enabled);

  const workspaceId = activeChannel?.workspaceId ?? selectedWorkspaceId;

  const allMessages = activeChannel !== null ? (messagesByChannel[activeChannel.id] ?? []) : [];
  // M0 内部文本收口（07 P5 / §8.2 #14）：agent/system 消息里的内部视角文本
  // 整条移入系统日志停靠面板；用户消息永远不过分类器。
  const { messages, internalMessageEntries, suppressedThinkingMsgIds } = useMemo(() => {
    const visible: Message[] = [];
    const internal: SystemLogEntry[] = [];
    const suppressedThinking = new Set<number>();
    for (const m of allMessages) {
      if (m.senderType === 'user') {
        visible.push(m);
        continue;
      }
      const kind = classifyInternalText(m.content);
      if (kind !== null) {
        internal.push({
          id: `msg:${m.id}`,
          channelId: m.channelId,
          kind,
          text: m.content,
          createdAt: m.createdAt,
        });
      } else {
        visible.push(m);
      }
      // 思考流同样收口（复核 F6）：命中分类器的 thinking 不上屏，进系统日志。
      const thinking = messageThinkingText(m);
      const thinkingKind = thinking !== null ? classifyInternalText(thinking) : null;
      if (thinking !== null && thinkingKind !== null) {
        suppressedThinking.add(m.id);
        // 内容与 thinking 同文时不重复入 dock（复核 N3/N5：trim 对称比较）
        if (thinking.trim() !== m.content.trim()) {
          internal.push({
            id: `thinking:msg:${m.id}`,
            channelId: m.channelId,
            kind: thinkingKind,
            text: thinking,
            createdAt: m.createdAt,
          });
        }
      }
      // timeline 内的 text 切片也要过内部文本分类器（M08-023），避免混杂消息漏出内部切片
      if (kind === null && Array.isArray(m.metadata.timeline)) {
        for (let idx = 0; idx < m.metadata.timeline.length; idx += 1) {
          const item = m.metadata.timeline[idx];
          if (item?.kind === 'text') {
            const sliceKind = classifyInternalText(item.text);
            if (sliceKind !== null && item.text.trim() !== m.content.trim()) {
              internal.push({
                id: `timeline:msg:${m.id}:${idx}`,
                channelId: m.channelId,
                kind: sliceKind,
                text: item.text,
                createdAt: m.createdAt,
              });
            }
          }
        }
      }
    }
    return {
      messages: visible,
      internalMessageEntries: internal,
      suppressedThinkingMsgIds: suppressedThinking,
    };
  }, [allMessages]);
  const members: readonly ChannelMember[] =
    activeChannel !== null ? (channelMembers[activeChannel.id] ?? []) : [];
  const activeRunIds =
    activeChannel !== null ? (activeRunIdsByChannel[activeChannel.id] ?? []) : [];
  const queuedCount =
    activeChannel !== null ? (queuedCountByChannel[activeChannel.id] ?? 0) : 0;
  const queuedItems =
    activeChannel !== null ? (queuedItemsByChannel[activeChannel.id] ?? []) : [];

  // ── M3 圆桌（07 §4 S5）：下一位 + 理由 / 未回应 / 未决 / 需求卡 ──────────────
  const isGroupRoom = activeChannel?.type === 'group';
  const roomMembers: readonly RoomMemberLike[] = useMemo(() => {
    if (!isGroupRoom) {
      return [];
    }
    return toRoomMembers(members, rosterAgents, driversModels);
  }, [isGroupRoom, members, rosterAgents, driversModels]);

  const [pickOpen, setPickOpen] = useState(false);
  const autoPickedTokenRef = useRef<string | null>(null);
  useEffect(() => {
    setPickOpen(false);
    setMobileHeaderMenuOpen(false);
    autoPickedTokenRef.current = null;
  }, [activeChannel?.id]);

  // M14-009 / M14-010：从草稿内容派生已点名成员，收到任意新消息不擦除草稿里的有效点名意图；
  // 发送消息清空草稿后自动归零。
  const pickedAgentId = useMemo(
    () => (isGroupRoom ? derivePickedAgentFromDraft(activeChannelDraft, roomMembers) : null),
    [isGroupRoom, activeChannelDraft, roomMembers],
  );
  useEffect(() => {
    if (pickedAgentId === null) {
      autoPickedTokenRef.current = null;
    }
  }, [pickedAgentId]);

  const roomUnanswered = useMemo(
    () => (isGroupRoom ? deriveUnansweredMentions(roomMembers, messages) : []),
    [isGroupRoom, roomMembers, messages],
  );
  const unansweredByMessageId = useMemo(() => {
    const map = new Map<number, string[]>();
    for (const item of roomUnanswered) {
      const list = map.get(item.messageId) ?? [];
      list.push(`点名了${item.targetName}，${item.targetName}此后还没有发言`);
      map.set(item.messageId, list);
    }
    return map;
  }, [roomUnanswered]);
  const unresolvedLines = useMemo(() => deriveUnresolvedLines(roomUnanswered), [roomUnanswered]);
  const nextSpeaker = useMemo(
    () =>
      isGroupRoom
        ? deriveNextSpeaker({ members: roomMembers, messages, pickedAgentId })
        : null,
    [isGroupRoom, roomMembers, messages, pickedAgentId],
  );

  const cardsByChannelId = useRoomCardsStore((s) => s.cardsByChannelId);
  const cardsLoadingByChannelId = useRoomCardsStore((s) => s.loadingByChannelId);
  const cardsErrorByChannelId = useRoomCardsStore((s) => s.errorByChannelId);
  const creatingCardByChannelId = useRoomCardsStore((s) => s.creatingByChannelId);
  const handingOffCardId = useRoomCardsStore((s) => s.handingOffCardId);
  const loadRoomCards = useRoomCardsStore((s) => s.loadCards);
  const createRoomCard = useRoomCardsStore((s) => s.createCard);
  const handoffRoomCard = useRoomCardsStore((s) => s.handoffCard);
  const clearRoomCardError = useRoomCardsStore((s) => s.clearError);

  const activeChannelId = activeChannel?.id ?? null;
  // M3 C2-A：真实路由理由上屏（复核 P2-1）。数据来自 daemon 的 group.turn_state /
  // group.routing_decision；刷新后内存态丢失 → 不显示（不编造）。
  const lastRealRouting = useMemo(() => {
    if (!isGroupRoom || activeChannelId === null) {
      return null;
    }
    const status = routingStatusByChannel[activeChannelId];
    if (status === undefined) {
      return null;
    }
    const turnState = status.turnState;
    if (turnState !== undefined && turnState.reasonCode !== undefined && turnState.reasonCode !== null) {
      return {
        speakerId: turnState.speakerId ?? turnState.rosterAgentId ?? null,
        reasonCode: turnState.reasonCode,
        reason: turnState.reason ?? null,
      };
    }
    const decision = status.lastDecision?.decision;
    if (decision !== undefined && decision.reasonCode !== undefined) {
      return {
        speakerId: decision.nextSpeakerIds[0] ?? null,
        reasonCode: decision.reasonCode,
        reason: decision.reason,
      };
    }
    return null;
  }, [isGroupRoom, activeChannelId, routingStatusByChannel]);

  const activeChannelType = activeChannel?.type ?? null;
  const handoffCardMessage = useMemo(
    () => allMessages.find((m) => m.metadata.requirementCardId !== undefined) ?? null,
    [allMessages],
  );
  const hasHandoffCardMessage = handoffCardMessage !== null;
  useEffect(() => {
    if (activeChannelId === null || activeChannelType === null) {
      return;
    }
    if (activeChannelType === 'planner' && !hasHandoffCardMessage) {
      return;
    }
    void loadRoomCards(activeChannelId, activeChannelType === 'group' ? 'source' : 'target');
  }, [activeChannelId, activeChannelType, hasHandoffCardMessage, loadRoomCards]);

  const channelCards = activeChannelId !== null ? (cardsByChannelId[activeChannelId] ?? []) : [];
  const latestRoomCard =
    activeChannelType === 'group' && channelCards.length > 0
      ? channelCards[channelCards.length - 1]!
      : null;
  const latestHandoffCard =
    activeChannelType === 'planner' && channelCards.length > 0
      ? channelCards[channelCards.length - 1]!
      : null;
  const cardsLoading = activeChannelId !== null ? (cardsLoadingByChannelId[activeChannelId] ?? false) : false;
  const cardError = activeChannelId !== null ? (cardsErrorByChannelId[activeChannelId] ?? null) : null;
  const creatingCard = activeChannelId !== null ? (creatingCardByChannelId[activeChannelId] ?? false) : false;
  const hasUserRoomMessage = useMemo(
    () => messages.some((m) => m.senderType === 'user'),
    [messages],
  );

  function navigateToChannelSafely(targetChannelId: string, failureTitle: string): void {
    requestGuardedAction(() => {
      void selectChannel(targetChannelId).catch((err) => {
        pushNotification(
          'warning',
          failureTitle,
          err instanceof Error ? err.message : '目标频道可能已被删除或暂不可用。',
        );
      });
    });
  }

  async function handleHandoffRoomCard(cardId: string): Promise<void> {
    const result = await handoffRoomCard(cardId);
    if (result === null) {
      return;
    }
    pushNotification(
      'success',
      '已转交规划',
      '新建了一条干净的规划频道，只带这张需求卡。',
    );
    navigateToChannelSafely(result.channel.id, '无法自动打开转交后的频道');
  }

  function handlePickAgent(agentId: string): void {
    const member = roomMembers.find((m) => m.id === agentId);
    if (member === undefined || !isSpeakableMember(member) || activeChannel === null) {
      return;
    }
    setPickOpen(false);
    const nextToken = formatRoomMentionToken(member.displayName);
    let nextDraft = activeChannelDraft;
    if (autoPickedTokenRef.current !== null) {
      const { nextDraft: replacedDraft, replaced } = replaceOrRemoveAutoMentionToken(
        activeChannelDraft,
        autoPickedTokenRef.current,
        nextToken,
      );
      if (replaced) {
        nextDraft = replacedDraft;
      } else if (derivePickedAgentFromDraft(activeChannelDraft, roomMembers) !== agentId) {
        nextDraft =
          activeChannelDraft.length > 0 ? `${nextToken} ${activeChannelDraft}` : `${nextToken} `;
      }
    } else if (derivePickedAgentFromDraft(activeChannelDraft, roomMembers) !== agentId) {
      nextDraft =
        activeChannelDraft.length > 0 ? `${nextToken} ${activeChannelDraft}` : `${nextToken} `;
    }
    autoPickedTokenRef.current = nextToken;
    if (nextDraft !== activeChannelDraft) {
      handleChangeChannelDraft(nextDraft);
    }
    composerRef.current?.focus();
  }

  const { channelLiveStreams, runningChannelStreamCount, activeSubtaskStreamCount } = useMemo(() => {
    if (activeChannel === null) {
      return {
        channelLiveStreams: [] as RunStreamBuffer[],
        runningChannelStreamCount: 0,
        activeSubtaskStreamCount: 0,
      };
    }
    const candidateStreams: RunStreamBuffer[] = [];
    let runningCount = 0;
    let subtaskStreamCount = 0;
    for (const stream of Object.values(liveStreamsByRunId)) {
      if (stream.channelId !== activeChannel.id) {
        continue;
      }
      const isSubtaskStream =
        stream.subtaskId !== undefined ||
        stream.sessionId.startsWith('sub_') ||
        subtaskDriverRunMetaByRunId[stream.runId] !== undefined;
      if (isSubtaskStream) {
        if (stream.status === 'running') {
          subtaskStreamCount += 1;
        }
        continue;
      }
      if (stream.status === 'running' || stream.status === 'completed_pending_persist') {
        if (stream.status === 'running') {
          runningCount += 1;
        }
        candidateStreams.push(stream);
        continue;
      }
      if (stream.status === 'failed') {
        const superseded = messages.some(
          (m) =>
            (m.senderType === 'user' &&
              m.metadata.steered !== true &&
              m.createdAt > stream.startedAt) ||
            (m.senderType === 'system' &&
              m.createdAt >= stream.startedAt &&
              (isSystemFailureMessage(m) ||
                isUserStoppedReason(m.metadata.failureReason, m.content))),
        );
        if (!superseded) {
          candidateStreams.push(stream);
        }
      }
    }
    const deduped = selectChannelLiveStreams(candidateStreams, activeChannel.id, messages);
    return {
      channelLiveStreams: deduped,
      runningChannelStreamCount: runningCount,
      activeSubtaskStreamCount: subtaskStreamCount,
    };
  }, [liveStreamsByRunId, subtaskDriverRunMetaByRunId, activeChannel, messages]);

  const hasActiveChannelRun = activeRunIds.length > 0 || runningChannelStreamCount > 0;

  // M5 ①：历史提案被拦卡降级（07 §4 S2「历史计划卡不得永远写待你批准」同理）。
  // 一张卡之后只要出现过新的计划提案或新的被拦卡，它就不再声称「需要你」。
  const supersededProposalCardIds = useMemo(() => {
    const ids = new Set<number>();
    let seenNewer = false;
    for (let i = messages.length - 1; i >= 0; i -= 1) {
      const m = messages[i];
      if (m === undefined) continue;
      if (m.metadata.planProposalRejected !== undefined) {
        if (seenNewer) ids.add(m.id);
        seenNewer = true;
        continue;
      }
      if (m.senderType === 'system' && m.metadata.planId !== undefined) {
        seenNewer = true;
      }
    }
    return ids;
  }, [messages]);

  // 实时流里的内部文本同样收口：整段文本命中分类器时，流正文换成一行提示，
  // 原文进系统日志（不遮挡、不丢失）。
  const internalStreamRunIds = useMemo(() => {
    const ids = new Set<string>();
    for (const stream of channelLiveStreams) {
      if (classifyInternalText(stream.text) !== null) {
        ids.add(stream.runId);
      }
    }
    return ids;
  }, [channelLiveStreams]);

  const internalStreamThinkingRunIds = useMemo(() => {
    const ids = new Set<string>();
    for (const stream of channelLiveStreams) {
      if (stream.thinking.length > 0 && classifyInternalText(stream.thinking) !== null) {
        ids.add(stream.runId);
      }
    }
    return ids;
  }, [channelLiveStreams]);

  const dockOpen = useSystemLogStore((s) => s.dockOpen);
  const openSystemLogDockFromStream = useSystemLogStore((s) => s.openDock);
  const toggleSystemLogDock = useSystemLogStore((s) => s.toggleDock);
  const syncSystemLogEntries = useSystemLogStore((s) => s.syncEntries);

  const resolvedPlannerPlan = useMemo(
    () =>
      resolveChannelPlan({
        workspaceId: activeChannel?.workspaceId ?? null,
        channelId: activeChannel?.id ?? null,
        channelsByWorkspace,
        plansByWorkspace,
        planDetailsById,
      }),
    [activeChannel?.workspaceId, activeChannel?.id, channelsByWorkspace, plansByWorkspace, planDetailsById],
  );

  const activePlannerPlan: ExecutionPlan | null = resolvedPlannerPlan.plan;
  const activePlannerPlanDetail = resolvedPlannerPlan.detail;

  const awaitingPlan: ExecutionPlan | null = useMemo(() => {
    if (activeChannel === null || activeChannel.type !== 'planner') {
      return null;
    }
    if (activePlannerPlan?.status === 'awaiting_approval') {
      return activePlannerPlan;
    }
    const plans = plansByWorkspace[activeChannel.workspaceId] ?? [];
    const ownedAwaiting = plans.filter(
      (p) =>
        p.workspaceId === activeChannel.workspaceId &&
        p.plannerChannelId === activeChannel.id &&
        p.status === 'awaiting_approval',
    );
    return ownedAwaiting[ownedAwaiting.length - 1] ?? null;
  }, [activeChannel, activePlannerPlan, plansByWorkspace]);

  const awaitingPlanDetail =
    awaitingPlan !== null ? planDetailsById[awaitingPlan.id] : undefined;

  useEffect(() => {
    if (awaitingPlan !== null && awaitingPlanDetail === undefined) {
      void selectPlan(awaitingPlan.id).catch(() => {});
    }
  }, [awaitingPlan?.id, awaitingPlanDetail, selectPlan]);

  useEffect(() => {
    if (
      activePlannerPlan !== null &&
      activePlannerPlan.status !== 'awaiting_approval' &&
      activePlannerPlanDetail === undefined
    ) {
      void selectPlan(activePlannerPlan.id).catch(() => {});
    }
  }, [activePlannerPlan?.id, activePlannerPlan?.status, activePlannerPlanDetail, selectPlan]);

  const { channelPendingPermissions, awaitingPermissionAnomalies } = useMemo(() => {
    if (activeChannel === null) {
      return {
        channelPendingPermissions: [] as readonly PermissionRequestRecord[],
        awaitingPermissionAnomalies: [] as SystemLogEntry[],
      };
    }
    const awaitingSubtaskIds = new Set<string>(
      awaitingPlanDetail?.subtasks.map((s) => s.id) ?? [],
    );
    for (const detail of Object.values(planDetailsById)) {
      if (
        detail.plan.workspaceId === activeChannel.workspaceId &&
        detail.plan.plannerChannelId === activeChannel.id &&
        detail.plan.status === 'awaiting_approval'
      ) {
        for (const st of detail.subtasks) {
          awaitingSubtaskIds.add(st.id);
        }
      }
    }
    const activeSubtaskIds = new Set<string>();
    if (activePlannerPlanDetail !== undefined && activePlannerPlanDetail.plan.status !== 'awaiting_approval') {
      for (const st of activePlannerPlanDetail.subtasks) {
        activeSubtaskIds.add(st.id);
      }
    }
    for (const detail of Object.values(planDetailsById)) {
      if (
        detail.plan.workspaceId === activeChannel.workspaceId &&
        detail.plan.plannerChannelId === activeChannel.id &&
        detail.plan.status !== 'awaiting_approval'
      ) {
        for (const st of detail.subtasks) {
          activeSubtaskIds.add(st.id);
        }
      }
    }

    const visiblePerms: PermissionRequestRecord[] = [];
    const anomalies: SystemLogEntry[] = [];
    for (const perm of pendingPermissions ?? []) {
      if (permissionLifecycleById[perm.requestId]?.status === 'resolved') {
        continue;
      }
      const belongsByChannel = perm.channelId === activeChannel.id;
      const belongsBySubtask =
        perm.subtaskId !== null &&
        perm.subtaskId !== undefined &&
        activeSubtaskIds.has(perm.subtaskId);
      const belongsToAwaitingSubtask =
        perm.subtaskId !== null &&
        perm.subtaskId !== undefined &&
        awaitingSubtaskIds.has(perm.subtaskId);
      if (!belongsByChannel && !belongsBySubtask) {
        if (belongsToAwaitingSubtask) {
          anomalies.push({
            id: `perm-awaiting:${perm.requestId}`,
            channelId: activeChannel.id,
            kind: 'permission_receipt',
            text: `异常：未批准计划子任务 ${perm.subtaskId} 收到跨频道/无频道权限请求 (${perm.toolName})`,
            createdAt: perm.createdAt,
          });
        }
        // 契约 3.6 & M09-005：无 channelId 的孤立或仅绑定未批准子任务的权限请求严禁借用当前会话。
        continue;
      }
      visiblePerms.push(perm);
    }
    return {
      channelPendingPermissions: visiblePerms,
      awaitingPermissionAnomalies: anomalies,
    };
  }, [
    activeChannel,
    pendingPermissions,
    permissionLifecycleById,
    awaitingPlan,
    awaitingPlanDetail,
    activePlannerPlan?.id,
    activePlannerPlanDetail,
    planDetailsById,
  ]);

  const combinedInternalEntries = useMemo(() => {
    const persistedTexts = new Set(internalMessageEntries.map((e) => e.text.trim()));
    const streamEntries: SystemLogEntry[] = [];
    for (const stream of channelLiveStreams) {
      const kind = classifyInternalText(stream.text);
      const trimmedText = stream.text.trim();
      if (kind === null || persistedTexts.has(trimmedText)) {
        continue;
      }
      streamEntries.push({
        id: `stream:${stream.runId}`,
        channelId: stream.channelId ?? '',
        kind,
        text: stream.text,
        createdAt: stream.startedAt,
      });
    }
    for (const stream of channelLiveStreams) {
      const thinkingKind =
        stream.thinking.length > 0 ? classifyInternalText(stream.thinking) : null;
      const trimmedThinking = stream.thinking.trim();
      if (thinkingKind === null || persistedTexts.has(trimmedThinking)) {
        continue;
      }
      streamEntries.push({
        id: `thinking:stream:${stream.runId}`,
        channelId: stream.channelId ?? '',
        kind: thinkingKind,
        text: stream.thinking,
        createdAt: stream.startedAt,
      });
    }
    return [
      ...internalMessageEntries,
      ...streamEntries,
      ...awaitingPermissionAnomalies,
    ].sort((a, b) =>
      a.createdAt < b.createdAt ? -1 : a.createdAt > b.createdAt ? 1 : 0,
    );
  }, [internalMessageEntries, channelLiveStreams, awaitingPermissionAnomalies]);
  useEffect(() => {
    if (activeChannel !== null) {
      syncSystemLogEntries(activeChannel.id, combinedInternalEntries);
    }
  }, [activeChannel?.id, combinedInternalEntries, syncSystemLogEntries]);

  useEffect(() => {
    setHighlightedPermissionId(null);
  }, [activeChannel?.id]);

  // B-07：携带 card.id 精准定位到目标权限卡（滚动 + 聚焦 + 视觉高亮），支持同会话重复选择与跨区首次加载
  useEffect(() => {
    if (
      activeChannel === null ||
      targetStreamCard === null ||
      targetStreamCard.channelId !== activeChannel.id ||
      targetStreamCard.requestId === null
    ) {
      return;
    }
    const targetReqId = targetStreamCard.requestId;
    const el = permissionCardRefs.current.get(targetReqId) ?? null;
    if (el === null) {
      return;
    }
    seenPermissionKeysRef.current.add(`${activeChannel.id}:${targetReqId}`);
    suppressAutoScrollRef.current = true;
    isNearBottomRef.current = false;
    setHighlightedPermissionId(targetReqId);
    if (typeof el.scrollIntoView === 'function') {
      el.scrollIntoView({ block: 'center' });
    }
    if (typeof el.focus === 'function') {
      el.focus({ preventScroll: true });
    }
    focusStreamCard(null);
  }, [activeChannel?.id, channelPendingPermissions, targetStreamCard, focusStreamCard]);

  useEffect(() => {
    if (activeChannel === null) {
      return;
    }
    if (
      targetStreamCard !== null &&
      targetStreamCard.channelId === activeChannel.id &&
      targetStreamCard.requestId !== null
    ) {
      return;
    }
    let newestUnseenEl: HTMLElement | null = null;
    for (const req of channelPendingPermissions) {
      const key = `${activeChannel.id}:${req.requestId}`;
      if (!seenPermissionKeysRef.current.has(key)) {
        seenPermissionKeysRef.current.add(key);
        const el = permissionCardRefs.current.get(req.requestId) ?? null;
        if (el !== null) {
          newestUnseenEl = el;
        }
      }
    }
    if (newestUnseenEl !== null && typeof newestUnseenEl.scrollIntoView === 'function') {
      newestUnseenEl.scrollIntoView({ block: 'nearest' });
    }
  }, [activeChannel?.id, channelPendingPermissions, targetStreamCard]);

  const liveStreamSignature = channelLiveStreams
    .map((s) => `${s.runId}:${s.text.length}:${s.thinking.length}:${s.toolCalls.length}:${s.markers?.length ?? 0}`)
    .join('|');

  useEffect(() => {
    const el = messageListRef.current;
    if (el === null) {
      return;
    }
    const pendingAsync = pendingAsyncScrollRef.current;
    if (pendingAsync !== null && activeChannel?.id === pendingAsync.channelId) {
      if (el.scrollHeight > el.clientHeight || messages.length > 0) {
        el.scrollTop = pendingAsync.scrollTop;
        pendingAsyncScrollRef.current = null;
        suppressAutoScrollRef.current = false;
        const distanceFromBottom = el.scrollHeight - el.scrollTop - el.clientHeight;
        const nearBottom =
          el.scrollHeight > el.clientHeight
            ? distanceFromBottom <= AUTO_SCROLL_THRESHOLD_PX
            : pendingAsync.scrollTop === 0;
        isNearBottomRef.current = nearBottom;
        setShowScrollBottom(!nearBottom);
        return;
      }
      suppressAutoScrollRef.current = false;
      return;
    }
    if (suppressAutoScrollRef.current) {
      suppressAutoScrollRef.current = false;
      return;
    }
    if (isNearBottomRef.current) {
      el.scrollTop = el.scrollHeight;
    }
  }, [activeChannel?.id, messages.length, liveStreamSignature, awaitingPlan?.id, latestRoomCard?.id]);

  const prevRevealedCardIdRef = useRef<string | null>(latestRoomCard?.id ?? null);
  useEffect(() => {
    const currentId = latestRoomCard?.id ?? null;
    if (currentId !== null && currentId !== prevRevealedCardIdRef.current) {
      prevRevealedCardIdRef.current = currentId;
      const el = messageListRef.current;
      if (el !== null) {
        const cardEl = el.querySelector<HTMLElement>('#room-req-card');
        if (cardEl !== null && typeof cardEl.scrollIntoView === 'function') {
          cardEl.scrollIntoView({ block: 'nearest' });
        } else {
          el.scrollTop = el.scrollHeight;
        }
      }
      return;
    }
    prevRevealedCardIdRef.current = currentId;
  }, [latestRoomCard?.id]);

  function handleMessageListScroll(): void {
    const el = messageListRef.current;
    if (el === null) {
      return;
    }
    pendingAsyncScrollRef.current = null;
    const distanceFromBottom = el.scrollHeight - el.scrollTop - el.clientHeight;
    const nearBottom = distanceFromBottom <= AUTO_SCROLL_THRESHOLD_PX;
    isNearBottomRef.current = nearBottom;
    setShowScrollBottom(!nearBottom);
  }

  function scrollToBottom(): void {
    const el = messageListRef.current;
    if (el !== null) {
      el.scrollTop = el.scrollHeight;
    }
    isNearBottomRef.current = true;
    setShowScrollBottom(false);
  }

  function scrollToTop(): void {
    const el = messageListRef.current;
    if (el !== null) {
      el.scrollTop = 0;
      const hasMoreBelow = el.scrollHeight - el.clientHeight > AUTO_SCROLL_THRESHOLD_PX;
      isNearBottomRef.current = !hasMoreBelow;
      setShowScrollBottom(hasMoreBelow);
    }
  }

  function focusComposerWithPrefix(prefix?: string): void {
    if (prefix !== undefined) {
      if (activeChannel !== null) {
        setChannelDraft(activeChannel.id, prefix);
      }
      setComposerDraft(prefix);
    }
    composerRef.current?.focus();
  }

  function handleSelectStarterPrompt(prompt: string): void {
    const currentDraft =
      activeChannel !== null
        ? (useChatStore.getState().draftByChannelId[activeChannel.id] ?? '')
        : useAppStore.getState().composerDraft;
    if (currentDraft.trim().length > 0) {
      if (activeChannel !== null) {
        setChannelComposerNotice(
          activeChannel.id,
          '草稿已有内容，未覆盖示例；如需使用示例请先清空草稿。',
        );
      }
      composerRef.current?.focus();
      return;
    }
    focusComposerWithPrefix(prompt);
  }

  function handleRequestPlanAdjust(plan: ExecutionPlan): void {
    const prefix = `请调整执行计划「${plan.title}」：\n`;
    const currentDraft =
      activeChannel !== null
        ? (useChatStore.getState().draftByChannelId[activeChannel.id] ?? '')
        : useAppStore.getState().composerDraft;
    if (currentDraft.trim().length > 0) {
      if (activeChannel !== null) {
        setChannelComposerNotice(
          activeChannel.id,
          `草稿已有内容，未覆盖；请直接补充对计划「${plan.title}」的调整要求。`,
        );
      }
      composerRef.current?.focus();
      return;
    }
    focusComposerWithPrefix(prefix);
  }

  const openFileTab = useWorkbenchStore((s) => s.openFileTab);
  const openAllChangesTab = useWorkbenchStore((s) => s.openAllChangesTab);
  const toggleWorkbenchForChannel = useWorkbenchStore((s) => s.toggleWorkbenchForChannel);
  const workbenchMaximized = useWorkbenchStore((s) => s.workbenchMaximized);
  const rootEntriesByScope = useWorkbenchStore((s) => s.rootEntriesByScope);
  const setDiffPaneCollapsed = useAppStore((s) => s.setDiffPaneCollapsed);
  const diffPaneCollapsed = useAppStore((s) => s.diffPaneCollapsed);

  const hasActiveChannelPlan =
    activeChannel !== null &&
    activeChannel.type === 'planner' &&
    activePlannerPlan !== null &&
    activePlannerPlan.status !== 'cancelled';

  const headerDiffScope =
    activeDiffScope === 'last_turn'
      ? 'last_turn'
      : activeDiffScope === 'all_plan' && hasActiveChannelPlan
        ? 'all_plan'
        : hasActiveChannelPlan && diffPaneCollapsed
          ? 'all_plan'
          : 'working_tree';

  // When a planner channel has an active plan and workbench is collapsed, fetch statOnly summary
  // so the header badge matches the plan diff scope without populating or overwriting full diff cache.
  useEffect(() => {
    if (
      !hasActiveChannelPlan ||
      activePlannerPlan === null ||
      channelWorkspace === null ||
      channelWorkspace.kind === 'virtual' ||
      !diffPaneCollapsed
    ) {
      return;
    }
    if (
      planDiffsByKey[activePlannerPlan.id] !== undefined ||
      planDiffStatsByKey[activePlannerPlan.id] !== undefined
    ) {
      return;
    }
    void loadPlanDiff(activePlannerPlan.id, { statOnly: true }).catch(() => {});
  }, [
    hasActiveChannelPlan,
    activePlannerPlan,
    channelWorkspace,
    diffPaneCollapsed,
    planDiffsByKey,
    planDiffStatsByKey,
    loadPlanDiff,
  ]);

  const activeHeaderDiffStat = useMemo(() => {
    if (
      channelWorkspace === null ||
      channelWorkspace.kind === 'virtual' ||
      activeChannel === null
    ) {
      return { fileCount: 0, additions: 0, deletions: 0, scopeLabel: '' };
    }
    if (
      hasActiveChannelPlan &&
      activePlannerPlan !== null &&
      headerDiffScope === 'all_plan'
    ) {
      if (selectedSubtaskId !== null) {
        const subKey = `${activePlannerPlan.id}:${selectedSubtaskId}`;
        const subDiff = planDiffsByKey[subKey] ?? planDiffStatsByKey[subKey];
        if (subDiff !== undefined) {
          return {
            fileCount: subDiff.files.length,
            additions: subDiff.files.reduce((s, f) => s + f.additions, 0),
            deletions: subDiff.files.reduce((s, f) => s + f.deletions, 0),
            scopeLabel: '子任务',
          };
        }
      }
      const planScopedKey = makeScopedDiffKey(channelWorkspace.id, 'all_plan', activeChannel.id, {
        planId: activePlannerPlan.id,
      });
      const fullPlan =
        scopedDiffFullByKey[planScopedKey] ??
        scopedDiffStatsByKey[planScopedKey] ??
        scopedDiffsByKey[planScopedKey];
      if (fullPlan !== undefined) {
        return {
          fileCount: Array.isArray(fullPlan.files) ? fullPlan.files.length : 0,
          additions: fullPlan.totalAdditions,
          deletions: fullPlan.totalDeletions,
          scopeLabel: '计划总计',
        };
      }
      const rawPlan = planDiffsByKey[activePlannerPlan.id] ?? planDiffStatsByKey[activePlannerPlan.id];
      if (rawPlan !== undefined) {
        return {
          fileCount: rawPlan.files.length,
          additions: rawPlan.files.reduce((s, f) => s + f.additions, 0),
          deletions: rawPlan.files.reduce((s, f) => s + f.deletions, 0),
          scopeLabel: '计划总计',
        };
      }
    }
    const extra =
      !hasActiveChannelPlan && activeDiffSnapshotId !== null
        ? { snapshotId: activeDiffSnapshotId }
        : undefined;
    const key = makeScopedDiffKey(channelWorkspace.id, headerDiffScope, activeChannel.id, extra);
    const scoped =
      scopedDiffFullByKey[key] ??
      scopedDiffStatsByKey[key] ??
      scopedDiffsByKey[key] ??
      null;
    return {
      fileCount: Array.isArray(scoped?.files) ? scoped.files.length : 0,
      additions: scoped?.totalAdditions ?? 0,
      deletions: scoped?.totalDeletions ?? 0,
      scopeLabel:
        activeDiffSnapshotId !== null
          ? '快照'
          : headerDiffScope === 'last_turn'
            ? '本轮'
            : '工作区',
    };
  }, [
    channelWorkspace,
    activeChannel,
    hasActiveChannelPlan,
    activePlannerPlan,
    headerDiffScope,
    selectedSubtaskId,
    activeDiffSnapshotId,
    scopedDiffFullByKey,
    scopedDiffStatsByKey,
    scopedDiffsByKey,
    planDiffsByKey,
    planDiffStatsByKey,
  ]);

  const changedFileCount = activeHeaderDiffStat.fileCount;
  const totalAdditions = activeHeaderDiffStat.additions;
  const totalDeletions = activeHeaderDiffStat.deletions;

  const channelEffectiveRoot = useMemo(() => {
    const chScoped =
      workspaceId !== null && activeChannel !== null
        ? scopedDiffsByKey[makeScopedDiffKey(workspaceId, 'working_tree', activeChannel.id)]
        : undefined;
    return chScoped?.targetPath ?? channelWorkspace?.repoPath ?? null;
  }, [workspaceId, activeChannel, scopedDiffsByKey, channelWorkspace?.repoPath]);

  const { knownFiles, knownTopLevelDirs } = useMemo(() => {
    const known = new Set<string>();
    const topDirs = new Set<string>();
    const scopeKey = `${workspaceId ?? ''}:${activeChannel?.id ?? ''}`;
    const root = rootEntriesByScope[scopeKey];
    if (root !== undefined) {
      for (const f of root.files) {
        known.add(f);
        known.add(f.toLowerCase());
      }
      for (const d of root.dirs) {
        topDirs.add(d);
      }
    }
    const chScoped =
      workspaceId !== null && activeChannel !== null
        ? scopedDiffsByKey[makeScopedDiffKey(workspaceId, 'working_tree', activeChannel.id)]
        : undefined;
    for (const f of chScoped?.files ?? []) {
      known.add(f.filePath);
      known.add(f.filePath.toLowerCase());
    }
    for (const msg of messages) {
      for (const inf of msg.metadata.inspectedFiles ?? []) {
        known.add(inf);
        known.add(inf.toLowerCase());
      }
      for (const cf of msg.metadata.changedFiles ?? []) {
        known.add(cf.path);
        known.add(cf.path.toLowerCase());
      }
      for (const item of msg.metadata.timeline ?? []) {
        if (item.kind === 'tool_call') {
          for (const tp of item.targetPaths ?? []) {
            known.add(tp);
            known.add(tp.toLowerCase());
          }
        }
      }
    }
    for (const stream of channelLiveStreams) {
      for (const inf of stream.inspectedFiles) {
        known.add(inf);
        known.add(inf.toLowerCase());
      }
      for (const ef of stream.editedFiles ?? []) {
        known.add(ef);
        known.add(ef.toLowerCase());
      }
      for (const tc of stream.toolCalls) {
        const item = toolCallEntryToTurnToolItem(tc, stream.runId);
        for (const tp of item.targetPaths ?? []) {
          known.add(tp);
          known.add(tp.toLowerCase());
        }
      }
    }
    return { knownFiles: known, knownTopLevelDirs: topDirs };
  }, [workspaceId, activeChannel?.id, rootEntriesByScope, scopedDiffsByKey, messages, channelLiveStreams]);

  const messageById = useMemo(() => {
    const map = new Map<number, Message>();
    for (const msg of messages) {
      map.set(msg.id, msg);
    }
    return map;
  }, [messages]);

  const steeredInlineMessageIds = useMemo(() => {
    const ids = new Set<number>();
    for (const stream of channelLiveStreams) {
      for (const marker of stream.markers ?? []) {
        if (marker.kind === 'steer' && messageById.has(marker.messageId)) {
          ids.add(marker.messageId);
        }
      }
    }
    return ids;
  }, [channelLiveStreams, messageById]);

  function handleOpenContentFile(rawPath: string): void {
    const chKey = activeChannel?.id ?? '__default__';
    setFocusedDiffFilePath(rawPath);
    openFileTab({
      channelId: chKey,
      workspaceId: workspaceId ?? undefined,
      path: rawPath,
      intent: 'content',
      source: 'chat',
      pin: true,
      effectiveRoot: channelEffectiveRoot,
    });
  }

  function handleFocusDiffFile(
    filePath: string,
    context?: { readonly runId?: string; readonly subtaskId?: string },
  ): void {
    const chKey = activeChannel?.id ?? '__default__';
    setFocusedDiffFilePath(filePath);
    openFileTab({
      channelId: chKey,
      workspaceId: workspaceId ?? undefined,
      path: filePath,
      intent: 'diff',
      source: 'chat',
      pin: true,
      effectiveRoot: channelEffectiveRoot,
      ...(context?.subtaskId !== undefined ? { subtaskId: context.subtaskId } : {}),
      ...(context?.runId !== undefined ? { runId: context.runId } : {}),
    });
  }

  function handleOpenAllChanges(): void {
    const chKey = activeChannel?.id ?? '__default__';
    openAllChangesTab(chKey);
  }

  async function handleSendRegular(
    content: string,
    mentionedAgentIds: readonly string[],
    mentionedSkillIds: readonly string[],
    images?: readonly PendingComposerImage[],
    options?: {
      readonly clearDraftOnSuccess?: boolean;
      readonly existingAttachmentIds?: readonly string[];
    },
  ): Promise<ComposerSubmitOutcome> {
    if (activeChannel === null) {
      return { ok: false, shouldClearReferences: false };
    }
    const targetChannel = activeChannel;
    const targetChannelId = targetChannel.id;
    const submission = beginChannelSubmission(targetChannelId, 'send');
    if (submission === null) {
      return { ok: false, shouldClearReferences: false };
    }
    isNearBottomRef.current = true;
    try {
      clearChannelRoutingReceipt(targetChannelId);
      await ensureExecutionDefaults(targetChannel);
      const routingEntry =
        activeRoutingGroupByScope[targetChannel.workspaceId] ??
        activeRoutingGroupByScope['__global__'] ??
        null;
      if (targetChannel.type === 'planner' && activeRole === undefined) {
        const agent = await findOrCreatePlannerAgent();
        await updateChannel(
          targetChannelId,
          routingEntry?.persisted === true
            ? { plannerAgentId: agent.id }
            : { defaultRoleId: agent.id, plannerAgentId: agent.id },
        );
      }
      const uploadedAttachmentIds = await uploadPendingImages(targetChannelId, images);
      const attachmentIds = [
        ...(options?.existingAttachmentIds ?? []),
        ...uploadedAttachmentIds,
      ];
      await sendMessage(targetChannelId, {
        content,
        senderType: 'user',
        ...(mentionedAgentIds.length > 0 ? { mentionedAgentIds: [...mentionedAgentIds] } : {}),
        ...(mentionedSkillIds.length > 0 ? { mentionedSkillIds: [...mentionedSkillIds] } : {}),
        ...(attachmentIds.length > 0 ? { attachmentIds } : {}),
      });
      const { cleared } = completeChannelSubmission(targetChannelId, submission.token, {
        ok: true,
        clearDraftOnSuccess: options?.clearDraftOnSuccess ?? true,
      });
      return { ok: true, shouldClearReferences: cleared };
    } catch (err) {
      completeChannelSubmission(targetChannelId, submission.token, {
        ok: false,
        error: formatSubmissionError(err, '发送消息失败'),
      });
      return { ok: false, shouldClearReferences: false };
    }
  }

  async function handleQueueMessage(
    content: string,
    mentionedAgentIds: readonly string[],
    mentionedSkillIds: readonly string[],
    images?: readonly PendingComposerImage[],
  ): Promise<ComposerSubmitOutcome> {
    if (activeChannel === null) {
      return { ok: false, shouldClearReferences: false };
    }
    const targetChannel = activeChannel;
    const targetChannelId = targetChannel.id;
    const submission = beginChannelSubmission(targetChannelId, 'queue');
    if (submission === null) {
      return { ok: false, shouldClearReferences: false };
    }
    try {
      await ensureExecutionDefaults(targetChannel);
      const attachmentIds = await uploadPendingImages(targetChannelId, images);
      const routingEntry =
        activeRoutingGroupByScope[targetChannel.workspaceId] ??
        activeRoutingGroupByScope['__global__'] ??
        null;
      const isAutoRoutingThread =
        routingEntry?.persisted === true &&
        targetChannel.type === 'planner' &&
        targetChannel.defaultRoleId === null;
      const shouldPassDefaultRoleId =
        mentionedAgentIds.length === 0 && !isAutoRoutingThread && activeRole !== undefined;
      const shouldPassChannelModelEffort = mentionedAgentIds.length === 0 && !isAutoRoutingThread;
      await queueChannelMessage(targetChannelId, {
        content,
        ...(mentionedAgentIds.length > 0 ? { mentionedAgentIds: [...mentionedAgentIds] } : {}),
        ...(mentionedSkillIds.length > 0 ? { mentionedSkillIds: [...mentionedSkillIds] } : {}),
        ...(attachmentIds.length > 0 ? { attachmentIds } : {}),
        ...(shouldPassDefaultRoleId ? { roleId: activeRole.id } : {}),
        ...(shouldPassChannelModelEffort && targetChannel.sessionModelOverride !== null
          ? { modelOverride: targetChannel.sessionModelOverride }
          : {}),
        ...(shouldPassChannelModelEffort && targetChannel.sessionEffortOverride !== null
          ? { effortOverride: targetChannel.sessionEffortOverride }
          : {}),
      });
      const { cleared } = completeChannelSubmission(targetChannelId, submission.token, {
        ok: true,
      });
      return { ok: true, shouldClearReferences: cleared };
    } catch (err) {
      completeChannelSubmission(targetChannelId, submission.token, {
        ok: false,
        error: formatSubmissionError(err, '排队消息失败'),
      });
      return { ok: false, shouldClearReferences: false };
    }
  }

  /** 运行中 Mod+Enter 插话（steer）；失败如实保留草稿，abort_resume 如实说明。 */
  async function handleSteerMessage(prompt: string): Promise<ComposerSubmitOutcome> {
    if (activeChannel === null) {
      return { ok: false, shouldClearReferences: false };
    }
    const targetChannelId = activeChannel.id;
    const trimmed = prompt.trim();
    if (trimmed.length === 0) {
      return { ok: false, shouldClearReferences: false };
    }
    const submission = beginChannelSubmission(targetChannelId, 'steer');
    if (submission === null) {
      return { ok: false, shouldClearReferences: false };
    }
    try {
      const res = await steerChannel(targetChannelId, { prompt: trimmed });
      const notice =
        res.mode === 'abort_resume'
          ? '已中止原回合并续跑（当前引擎不支持回合内直接插话）。'
          : undefined;
      const { cleared } = completeChannelSubmission(targetChannelId, submission.token, {
        ok: true,
        ...(notice !== undefined ? { notice } : {}),
      });
      if (notice !== undefined) {
        pushNotification('info', '已插话（已中止原回合并续跑）', notice);
      }
      return { ok: true, shouldClearReferences: cleared };
    } catch (err) {
      completeChannelSubmission(targetChannelId, submission.token, {
        ok: false,
        error: formatSubmissionError(err, '插话失败'),
      });
      return { ok: false, shouldClearReferences: false };
    }
  }

  async function handleAbortRun(): Promise<false | { clearedQueueCount: number }> {
    if (activeChannel === null) {
      return false;
    }
    const targetChannelId = activeChannel.id;
    if (!beginChannelAbort(targetChannelId)) {
      return false;
    }
    try {
      const res = await abortChannel(targetChannelId);
      finishChannelAbort(targetChannelId);
      // The active composer shows the receipt inline. A second toast covers its controls.
      if (useChatStore.getState().selectedChannelId !== targetChannelId ||
          useAppStore.getState().activeView !== 'workspaces') {
        const cleared = res.clearedQueueCount > 0 ? `，已清空 ${res.clearedQueueCount} 条待发消息` : '';
        pushNotification('info', '运行已停止', `${activeChannel.title}${cleared}。`);
      }
      return { clearedQueueCount: res.clearedQueueCount };
    } catch (err) {
      finishChannelAbort(
        targetChannelId,
        err instanceof Error ? `${err.message}（状态已保留，可重试停止）` : '停止运行失败，请重试。',
      );
      return false;
    }
  }

  async function ensureExecutionDefaults(targetChannel: Channel | null = activeChannel): Promise<void> {
    if (
      targetChannel === null ||
      targetChannel.type !== 'planner' ||
      targetChannel.sessionAdapterOverride === null ||
      targetChannel.sessionModelOverride !== null ||
      driversModels === null
    ) {
      return;
    }
    const engine = driversModels.engines.find(
      (entry) => entry.adapterId === targetChannel.sessionAdapterOverride,
    );
    const model = defaultModelForEngine(engine);
    if (engine !== undefined && model !== null) {
      await updateChannel(targetChannel.id, {
        sessionModelOverride: model,
        sessionEffortOverride: engine.defaultEffort,
      });
    }
  }

  async function handleRetryWithEngine(
    message: Message,
    adapterId: import('@agent-delegate/contracts').AdapterId,
  ): Promise<void> {
    if (activeChannel === null) {
      return;
    }
    const targetChannelId = activeChannel.id;
    const submission = beginChannelSubmission(targetChannelId, 'send');
    if (submission === null) {
      return;
    }
    try {
      const engine = driversModels?.engines.find((entry) => entry.adapterId === adapterId);
      await updateChannel(targetChannelId, {
        sessionAdapterOverride: adapterId,
        sessionModelOverride: defaultModelForEngine(engine),
        sessionEffortOverride: engine?.defaultEffort ?? null,
      });
      const retryAttachmentIds = (message.metadata.attachments ?? []).map((att) => att.id);
      await sendMessage(targetChannelId, {
        content: message.content,
        senderType: 'user',
        ...(message.metadata.mentionedAgentIds && message.metadata.mentionedAgentIds.length > 0
          ? { mentionedAgentIds: [...message.metadata.mentionedAgentIds] }
          : {}),
        ...(message.metadata.mentionedSkillIds && message.metadata.mentionedSkillIds.length > 0
          ? { mentionedSkillIds: [...message.metadata.mentionedSkillIds] }
          : {}),
        ...(retryAttachmentIds.length > 0 ? { attachmentIds: retryAttachmentIds } : {}),
      });
      completeChannelSubmission(targetChannelId, submission.token, {
        ok: true,
        clearDraftOnSuccess: false,
      });
    } catch (err) {
      completeChannelSubmission(targetChannelId, submission.token, {
        ok: false,
        error: err instanceof Error ? err.message : '切换引擎并重试失败。',
      });
    }
  }

  async function handleQuickCreateChannel(
    type: 'planner' | 'group',
    isolationMode: 'local' | 'worktree' = 'local',
  ): Promise<void> {
    if (channelWorkspace === null || creatingStarterChannel) {
      return;
    }
    setCreatingStarterChannel(true);
    try {
      const enabled = rosterAgents.filter((a) => a.enabled);
      const defaultAgent = enabled.find((a) => a.canDelegate) ?? enabled[0];
      const defaultAgentId = defaultAgent?.id ?? null;
      const recoveryEngine =
        driversModels !== null && defaultAgent !== undefined
          ? selectAvailableEngine(driversModels.engines, defaultAgent.adapterId)
          : null;
      const defaultAdapterOverride =
        recoveryEngine !== null && defaultAgent !== undefined && recoveryEngine.adapterId !== defaultAgent.adapterId
          ? recoveryEngine.adapterId
          : null;
      const title =
        type === 'group'
          ? '群聊'
          : isolationMode === 'worktree'
            ? '工作树对话'
            : '新对话';
      const ch = await createChannel(
        channelWorkspace.id,
        type === 'group'
          ? {
              type: 'group',
              title,
              isolationMode: 'local',
              defaultResponderMode: 'auto',
              members: pickDefaultRoomMembers(rosterAgents, driversModels, 3).members.map((a) => ({
                rosterAgentId: a.id,
              })),
            }
          : {
              type: 'planner',
              title,
              isolationMode: channelWorkspace.kind === 'git' ? isolationMode : 'local',
              ...(defaultAgentId !== null ? { plannerAgentId: defaultAgentId } : {}),
              ...(defaultAdapterOverride !== null
                ? { sessionAdapterOverride: defaultAdapterOverride }
                : {}),
              ...(recoveryEngine !== null && defaultAdapterOverride !== null
                ? {
                    sessionModelOverride: defaultModelForEngine(recoveryEngine),
                    sessionEffortOverride: recoveryEngine.defaultEffort,
                  }
                : {}),
            },
      );
      await selectChannel(ch.id);
    } catch (err) {
      pushNotification(
        'error',
        '创建对话失败',
        err instanceof Error ? err.message : '无法创建对话。',
      );
    } finally {
      setCreatingStarterChannel(false);
    }
  }

  async function handleApprovePlan(
    planId: string,
    baselineMode?: 'clean_head' | 'dirty_snapshot',
  ): Promise<void> {
    if (inFlightPlanActionRef.current.has(planId)) {
      return;
    }
    inFlightPlanActionRef.current.add(planId);
    try {
      const outcome = await approvePlan(
        planId,
        baselineMode !== undefined ? { baselineMode } : undefined,
      );
      if (outcome.ok) {
        pushNotification('success', '执行计划已批准', '正在派发执行子任务。');
      }
      void requestInboxRefresh().catch(() => {});
    } catch (err) {
      const expired = isExpiredOrStaleError(err);
      pushNotification(
        'error',
        expired ? '执行计划状态已变化' : '批准执行计划失败',
        expired
          ? '该计划已处理或已失效，请刷新同步最新状态。'
          : err instanceof Error
            ? err.message
            : '无法批准当前执行计划。',
      );
      if (expired) {
        void requestInboxRefresh().catch(() => {});
      }
    } finally {
      inFlightPlanActionRef.current.delete(planId);
    }
  }

  async function handleCancelAwaitingPlan(plan: ExecutionPlan): Promise<void> {
    if (inFlightPlanActionRef.current.has(plan.id)) {
      return;
    }
    inFlightPlanActionRef.current.add(plan.id);
    try {
      await cancelPlan(plan.id, { cleanupWorktrees: true });
      pushNotification('warning', '执行计划已取消', `已取消计划「${plan.title}」。`);
      void requestInboxRefresh().catch(() => {});
    } catch (err) {
      const expired = isExpiredOrStaleError(err);
      pushNotification(
        'error',
        expired ? '执行计划状态已变化' : '取消执行计划失败',
        expired
          ? '该计划已处理或已失效，请刷新同步最新状态。'
          : err instanceof Error
            ? err.message
            : '无法取消该执行计划。',
      );
      if (expired) {
        void requestInboxRefresh().catch(() => {});
      }
    } finally {
      inFlightPlanActionRef.current.delete(plan.id);
    }
  }

  async function handleResolvePermission(
    requestId: string,
    decision: PermissionDecision,
  ): Promise<void> {
    const sharedLifecycle = useInboxBridgeStore.getState().permissionLifecycleById[requestId];
    if (
      inFlightPermIdsRef.current.has(requestId) ||
      permStateById[requestId]?.expired === true ||
      sharedLifecycle?.status === 'pending_submit' ||
      sharedLifecycle?.status === 'resolved' ||
      sharedLifecycle?.status === 'expired'
    ) {
      return;
    }
    inFlightPermIdsRef.current.add(requestId);
    setResolvingPermIds((prev) => new Set([...prev, requestId]));
    setPermStateById((prev) => {
      if (!(requestId in prev)) {
        return prev;
      }
      const next = { ...prev };
      delete next[requestId];
      return next;
    });
    try {
      await resolveInboxPermission(requestId, decision);
    } catch (err) {
      const expired = isExpiredOrStaleError(err);
      const message = expired
        ? '该权限请求已过期或已处理，不可重复操作。请刷新同步状态。'
        : err instanceof Error
          ? err.message
          : '无法处理该权限请求。';
      setPermStateById((prev) => ({
        ...prev,
        [requestId]: { message, expired },
      }));
      pushNotification('error', expired ? '权限请求已失效' : '权限审批失败', message);
    } finally {
      inFlightPermIdsRef.current.delete(requestId);
      setResolvingPermIds((prev) => {
        const next = new Set(prev);
        next.delete(requestId);
        return next;
      });
    }
  }

  const channelNeedsActionItems = useMemo(() => {
    if (activeChannel === null) {
      return [];
    }
    return inboxModel.blocking.filter(
      (card) =>
        card.channelId === activeChannel.id &&
        card.kind !== 'permission' &&
        card.kind !== 'plan' &&
        card.kind !== 'delivery',
    );
  }, [inboxModel.blocking, activeChannel]);

  const centerPaneInert = workbenchMaximized && !diffPaneCollapsed;

  if (workspaces.length === 0 || activeChannel === null) {
    return (
      <main
        id="center-pane"
        className={className ? `center-pane center-stream ${className}` : 'center-pane center-stream'}
        aria-hidden={centerPaneInert ? 'true' : undefined}
        inert={centerPaneInert ? true : undefined}
      >
        <header id="center-header" className="center-header" aria-label="频道页头">
          <div className="center-header-title">
            <CenterSidebarToggleButton id={stageHeaderActive ? undefined : 'btn-toggle-sidebar'} />
            <HeaderSearchCompactButton />
            <HeaderAttendPill />
            <HeaderReturnOriginButton />
            <div
              id={stageHeaderActive ? undefined : 'topbar-breadcrumb'}
              className="center-header-context"
            >
              {channelWorkspace !== null ? (
                <span
                  className="center-header-repo mono"
                  title={`${channelWorkspace.name} / ${vocab.envMeta}`}
                >
                  {channelWorkspace.name} / {vocab.envMeta}
                </span>
              ) : null}
              <h1>
                {workspaces.length === 0
                  ? initialDataLoaded
                    ? '工作台准备就绪'
                    : '正在加载工作空间…'
                  : (channelWorkspace?.name ?? '选择或新建对话')}
              </h1>
            </div>
          </div>
        </header>
        <div id="center-stream" className="stream-scroll scroller">
          <div className="stream-inner">
            {workspaces.length === 0 && !initialDataLoaded ? (
              <div className="muted text-sm" style={{ padding: '32px 8px', textAlign: 'center' }}>
                正在加载工作空间，请稍候…
              </div>
            ) : (
              <EmptyThreadStarter
                workspace={channelWorkspace}
                channel={null}
                creatingChannel={creatingStarterChannel}
                onOpenWorkspaceImport={() => setWorkspaceImportOpen(true)}
                onOpenEnginesSettings={() => openSettings('engines')}
                onQuickCreateChannel={(type, iso) => {
                  void handleQuickCreateChannel(type, iso);
                }}
                onSelectStarterPrompt={(prompt) => focusComposerWithPrefix(prompt)}
              />
            )}
          </div>
        </div>
      </main>
    );
  }

  const isGroupChannel = activeChannel.type === 'group';

  function renderUserBubble(msg: Message, asRoomSpeech = false): ReactElement {
    const unansweredNotes = unansweredByMessageId.get(msg.id);
    const attachments = msg.metadata.attachments ?? [];
    const hasAttachments = attachments.length > 0;
    const showBodyText =
      !hasAttachments || msg.content.trim() !== IMAGE_ONLY_FALLBACK_CONTENT;
    const userContent = (
      <>
        {unansweredNotes !== undefined ? (
          <div className="room-unanswered">
            <span className="chip">未回应</span>
            <span className="room-unanswered__note">{unansweredNotes.join('；')}</span>
          </div>
        ) : null}
        {hasAttachments ? (
          <div className="turn-user-attachments" role="list" aria-label="已发送的图片">
            {attachments.map((att) => (
              <div key={att.id} className="turn-user-attachment-item" role="listitem">
                <ChannelAttachmentImage channelId={activeChannel!.id} attachment={att} />
              </div>
            ))}
          </div>
        ) : null}
        {showBodyText ? (
          <div className={`turn-body${hasAttachments ? ' turn-user-text-bubble' : ''}`}>
            <MarkdownView
              content={msg.content}
              workspaceId={workspaceId}
              channelId={activeChannel!.id}
              knownFiles={knownFiles}
              knownTopLevelDirs={knownTopLevelDirs}
              renderImage={renderWorkspaceMarkdownImage}
              onOpenFilePath={handleOpenContentFile}
            />
          </div>
        ) : null}
        <div className="turn-hover-toolbar">
          <TurnCopyButton text={msg.content} />
          <time
            className="muted mono"
            dateTime={msg.createdAt}
            title={formatFullTimestamp(msg.createdAt)}
          >
            {formatRelativeTime(msg.createdAt)}
          </time>
        </div>
      </>
    );
    return (
      <article
        key={msg.id}
        className={`${resolveSenderClass('user')}${asRoomSpeech ? ' turn-entry--room-user' : ''}${hasAttachments ? ' turn-entry--has-attachments' : ''}`}
      >
        {asRoomSpeech ? (
          <div className="v6-speech-layout">
            <span
              className="desk-mono-badge v6-byline-mono v6-speech-mono"
              aria-hidden="true"
            >
              我
            </span>
            <div className="v6-speech-body">
              <div className="turn-header turn-header--group">
                <span className="turn-author">
                  <span>你</span>
                </span>
              </div>
              {userContent}
            </div>
          </div>
        ) : (
          <>
            <div className="turn-user-label">
              <span className="turn-author">你</span>
            </div>
            {userContent}
          </>
        )}
      </article>
    );
  }

  const showReadyToMergeBanner =
    activeChannel.type === 'planner' &&
    activePlannerPlan !== null &&
    (activePlannerPlan.status === 'ready_to_merge' ||
      (typeof activePlannerPlan.prUrl === 'string' && activePlannerPlan.prUrl.length > 0));

  const derivedChannelPresence = inboxModel.presenceByChannelId[activeChannel.id];
  const channelPresence: 'attend' | 'run' | 'done' =
    derivedChannelPresence === 'attend' ||
    channelPendingPermissions.length > 0 ||
    awaitingPlan !== null ||
    activePlannerPlan?.status === 'ready_to_merge'
      ? 'attend'
      : hasActiveChannelRun ||
          activeSubtaskStreamCount > 0 ||
          activePlannerPlan?.status === 'running' ||
          derivedChannelPresence === 'run'
        ? 'run'
        : 'done';
  const channelStatusWord =
    channelPresence === 'attend' ? '需要你' : channelPresence === 'run' ? '进行中' : '已完成';

  return (
    <main
      id="center-pane"
      className={className ? `center-pane center-stream ${className}` : 'center-pane center-stream'}
      data-channel-type={activeChannel.type}
      aria-hidden={centerPaneInert ? 'true' : undefined}
      inert={centerPaneInert ? true : undefined}
    >
      <header id="center-header" className="center-header" aria-label="频道页头">
        <div className="center-header-title">
          <CenterSidebarToggleButton id={stageHeaderActive ? undefined : 'btn-toggle-sidebar'} />
          <HeaderSearchCompactButton />
          <HeaderAttendPill />
          <HeaderReturnOriginButton />
          <div
            id={stageHeaderActive ? undefined : 'topbar-breadcrumb'}
            className="center-header-context"
          >
            {channelWorkspace !== null ? (
              <>
                <span
                  className="center-header-repo"
                  title={`${channelWorkspace.name} / ${
                    activeChannel.type === 'planner' && activeChannel.isolationMode === 'worktree'
                      ? `工作树 · ${vocab.headInfo.detail}`
                      : vocab.headInfo.detail
                  }`}
                >
                  {channelWorkspace.name}
                </span>
                <span className="center-header-sep" aria-hidden="true">
                  /
                </span>
              </>
            ) : activeChannel.type === 'planner' && activeChannel.isolationMode === 'worktree' ? (
              <>
                <span className="center-header-repo" title="工作树">
                  工作树
                </span>
                <span className="center-header-sep" aria-hidden="true">
                  /
                </span>
              </>
            ) : null}
            <h1 title={activeChannel.title}>{activeChannel.title}</h1>
          </div>
        </div>

        <div className="center-header-actions">
          {channelPresence !== 'done' || activePlannerPlan !== null ? (
            <span className="v6-header-status" aria-label={`当前状态：${channelStatusWord}`}>
              <PresenceMark state={channelPresence} showDone />
              <span
                className={`chip${channelPresence === 'attend' ? ' chip--attend' : ''}`}
              >
                {channelStatusWord}
              </span>
            </span>
          ) : null}
          <CenterNarrowSplitSwitch
            id={stageHeaderActive ? undefined : 'split-pane-switch'}
            channelId={activeChannel.id}
            workspaceKind={channelWorkspace?.kind ?? null}
            splitTabLabel={vocab.splitTabLabel}
            changedFileCount={changedFileCount}
          />
          {isTauriDesktop() &&
          channelWorkspace?.kind !== 'virtual' &&
          channelEffectiveRoot !== null ? (
            <button
              id="btn-header-open-editor"
              type="button"
              className="btn btn--sm btn--icon btn--ghost"
              aria-label="在编辑器打开工作目录"
              title="在编辑器打开工作目录"
              onClick={() => {
                void openExternalEditor('cursor', channelEffectiveRoot).catch((err) => {
                  pushNotification(
                    'error',
                    '打开外部编辑器失败',
                    err instanceof Error ? err.message : '无法唤起外部编辑器。',
                  );
                });
              }}
            >
              <FileCode2 size={14} strokeWidth={1.6} aria-hidden="true" />
            </button>
          ) : null}
          {activeChannel.type === 'group' ? (
            <>
              <button
                id="room-req-create"
                type="button"
                className="btn btn--sm"
                disabled={creatingCard || !hasUserRoomMessage}
                title={
                  !hasUserRoomMessage
                    ? '请先发送至少一条用户讨论消息后再提炼需求卡'
                    : '从本房间讨论提炼结构化需求卡'
                }
                onClick={() => {
                  isNearBottomRef.current = true;
                  void createRoomCard(activeChannel.id);
                }}
              >
                <FileText size={14} strokeWidth={1.6} aria-hidden="true" />
                <span>{creatingCard ? '正在提炼…' : '收敛提炼'}</span>
              </button>
              <div ref={groupMenuAnchorRef} className="group-header-menu-anchor">
                <Button
                  id="btn-group-menu"
                  size="sm"
                  variant="ghost"
                  aria-haspopup="menu"
                  aria-expanded={groupMenuOpen}
                  onClick={() => setGroupMenuOpen((v) => !v)}
                >
                  <Users size={14} strokeWidth={1.5} />
                  <span>群聊 ({members.length})</span>
                  <ChevronDown size={13} strokeWidth={1.5} />
                </Button>
                {groupMenuOpen ? (
                  <div
                    ref={groupMenuRef}
                    id="group-header-menu"
                    className="studio-popover group-header-menu"
                    role="menu"
                    aria-label="群聊菜单"
                  >
                    <button
                      id="menu-item-group-members"
                      type="button"
                      role="menuitem"
                      className="pop-item"
                      onClick={() => {
                        setGroupMenuOpen(false);
                        setMembersModalOpen(true);
                      }}
                    >
                      <Users size={14} strokeWidth={1.5} />
                      <span>群成员与默认回复 ({members.length})</span>
                    </button>
                  </div>
                ) : null}
              </div>
            </>
          ) : (
            <button
              id="btn-toggle-syslog"
              type="button"
              className={`btn btn--sm btn--icon btn--ghost${dockOpen ? ' is-active' : ''}`}
              aria-label="系统日志"
              aria-pressed={dockOpen}
              title="系统日志（内部事件，不进对话流）"
              onClick={toggleSystemLogDock}
            >
              <SquareTerminal size={14} strokeWidth={1.6} aria-hidden="true" />
            </button>
          )}
          {activeChannel.type !== 'group' && changedFileCount > 0 ? (
            <button
              id="btn-toggle-diff"
              type="button"
              className={`btn btn--sm hide-split header-diff-btn v6-ev-toggle-btn${diffPaneCollapsed ? ' is-closed' : ''}`}
              aria-label={diffPaneCollapsed ? '打开证据台' : '收起证据台'}
              aria-pressed={!diffPaneCollapsed}
              title={diffPaneCollapsed ? `打开证据台 (${formatModShortcut('\\')})` : `收起证据台 (${formatModShortcut('\\')})`}
              onClick={() => {
                if (diffPaneCollapsed) {
                  if (useAppStore.getState().activeDiffScope !== headerDiffScope) {
                    useAppStore.getState().setActiveDiffScope(headerDiffScope);
                  }
                  openAllChangesTab(activeChannel.id);
                } else {
                  if (useReviewStore.getState().open) {
                    useReviewStore.getState().closeReview();
                  }
                  useWorkbenchStore.getState().setChannelOpen(activeChannel.id, false);
                  setDiffPaneCollapsed(true);
                  useAppStore.getState().setSplitActivePane('stream');
                }
              }}
            >
              <PanelRight size={14} strokeWidth={1.6} aria-hidden="true" />
              <span>{diffPaneCollapsed ? '证据台' : '收起证据台'}</span>
              <span className="diffnum mono">
                <span className="diff-stat-add">+{totalAdditions}</span>{' '}
                <span className="diff-stat-del">−{totalDeletions}</span>
              </span>
              <span className="sr-only"> 查看变更</span>
              <kbd className="kbd">{formatModShortcut('\\')}</kbd>
            </button>
          ) : channelWorkspace?.kind !== 'virtual' || !diffPaneCollapsed ? (
            <button
              id="btn-toggle-workbench"
              type="button"
              className={`btn btn--sm hide-split v6-ev-toggle-btn${diffPaneCollapsed ? ' is-closed' : ''}`}
              aria-pressed={!diffPaneCollapsed}
              title={diffPaneCollapsed ? `打开证据台 (${formatModShortcut('\\')})` : `收起证据台 (${formatModShortcut('\\')})`}
              onClick={() => toggleWorkbenchForChannel(activeChannel.id)}
            >
              <PanelRight size={14} strokeWidth={1.6} aria-hidden="true" />
              <span>{diffPaneCollapsed ? '证据台' : '收起证据台'}</span>
              {activeChannel.type !== 'group' ? (
                <kbd className="kbd">{formatModShortcut('\\')}</kbd>
              ) : null}
            </button>
          ) : null}
          <div ref={mobileHeaderMenuAnchorRef} className="center-header-mobile-more">
            <button
              id="btn-header-mobile-more"
              type="button"
              className="btn btn--sm btn--icon btn--ghost center-header-mobile-more-btn"
              aria-label="更多频道操作"
              aria-haspopup="menu"
              aria-expanded={mobileHeaderMenuOpen}
              aria-controls={mobileHeaderMenuOpen ? 'center-header-mobile-menu' : undefined}
              title="更多频道操作"
              onClick={() => setMobileHeaderMenuOpen((v) => !v)}
            >
              <MoreHorizontal size={16} strokeWidth={1.6} aria-hidden="true" />
              {inboxModel.attentionCount > 0 ? (
                <span className="mark mark--attend center-header-mobile-dot" aria-hidden="true" />
              ) : null}
            </button>
            {mobileHeaderMenuOpen ? (
              <div
                ref={mobileHeaderMenuRef}
                id="center-header-mobile-menu"
                className="studio-popover center-header-mobile-menu"
                role="menu"
                aria-label="更多频道操作"
              >
                {inboxModel.attentionCount > 0 ||
                inboxModel.running.length > 0 ||
                inboxModel.later.length > 0 ||
                inboxBrief !== null ? (
                  <button
                    type="button"
                    role="menuitem"
                    className="pop-item"
                    onClick={() => {
                      setMobileHeaderMenuOpen(false);
                      openTodoDrawer(null);
                    }}
                  >
                    <span>
                      待办与运行（待处理 {inboxModel.attentionCount} · 运行 {inboxModel.running.length}
                      {inboxModel.later.length > 0 ? ` · 稍后 ${inboxModel.later.length}` : ''}）
                    </span>
                  </button>
                ) : null}
                {navigationOrigin !== null &&
                !(
                  activeView === navigationOrigin.activeView &&
                  (navigationOrigin.activeView === 'inbox' ||
                    selectedChannelId === navigationOrigin.channelId)
                ) ? (
                  <button
                    type="button"
                    role="menuitem"
                    className="pop-item"
                    onClick={() => {
                      setMobileHeaderMenuOpen(false);
                      returnToNavigationOrigin();
                    }}
                  >
                    <span>{navigationOrigin.activeView === 'inbox' ? '返回收件箱' : '回原会话'}</span>
                  </button>
                ) : null}
                {activeChannel.type === 'group' ? (
                  <button
                    type="button"
                    role="menuitem"
                    className="pop-item"
                    onClick={() => {
                      setMobileHeaderMenuOpen(false);
                      setMembersModalOpen(true);
                    }}
                  >
                    <Users size={14} strokeWidth={1.5} />
                    <span>群成员与默认回复 ({members.length})</span>
                  </button>
                ) : (
                  <button
                    type="button"
                    role="menuitem"
                    className="pop-item"
                    onClick={() => {
                      setMobileHeaderMenuOpen(false);
                      toggleSystemLogDock();
                    }}
                  >
                    <SquareTerminal size={14} strokeWidth={1.5} />
                    <span>{dockOpen ? '收起系统日志' : '系统日志'}</span>
                  </button>
                )}
                {isTauriDesktop() &&
                channelWorkspace?.kind !== 'virtual' &&
                channelEffectiveRoot !== null ? (
                  <button
                    type="button"
                    role="menuitem"
                    className="pop-item"
                    onClick={() => {
                      setMobileHeaderMenuOpen(false);
                      void openExternalEditor('cursor', channelEffectiveRoot).catch((err) => {
                        pushNotification(
                          'error',
                          '打开外部编辑器失败',
                          err instanceof Error ? err.message : '无法唤起外部编辑器。',
                        );
                      });
                    }}
                  >
                    <FileCode2 size={14} strokeWidth={1.5} />
                    <span>在编辑器打开工作目录</span>
                  </button>
                ) : null}
              </div>
            ) : null}
          </div>
        </div>
      </header>

      {isGroupChannel ? (
        <RoomRoutingSpine
          key={activeChannel.id}
          channelId={activeChannel.id}
          lastRealRouting={lastRealRouting}
          next={nextSpeaker}
          membersLoading={channelMembers[activeChannel.id] === undefined || (!initialDataLoaded && rosterAgents.length === 0)}
          members={roomMembers}
          pickedAgentId={pickedAgentId}
          pickOpen={pickOpen}
          onTogglePick={() => setPickOpen((open) => !open)}
          onPick={handlePickAgent}
          onCancelPick={() => {
            setPickOpen(false);
            if (autoPickedTokenRef.current !== null) {
              const { nextDraft, replaced } = replaceOrRemoveAutoMentionToken(
                activeChannelDraft,
                autoPickedTokenRef.current,
                null,
              );
              if (replaced && nextDraft !== activeChannelDraft) {
                handleChangeChannelDraft(nextDraft);
              }
              autoPickedTokenRef.current = null;
            }
          }}
          onClosePick={() => setPickOpen(false)}
        />
      ) : null}

      {showReadyToMergeBanner &&
      activePlannerPlan !== null &&
      !(
        activePlannerPlan.status === 'ready_to_merge' ||
        activePlannerPlan.status === 'merged' ||
        (activePlannerPlan.status === 'cancelled' && activePlannerPlan.approvedAt !== null)
      ) ? (
        <div className="stream-subbar" role="status" aria-label="执行计划验收提示">
          <div className="row-wrap">
            <CheckCircle2 size={14} strokeWidth={1.5} className="text-success shrink-0" />
            <span>
              {`计划「${activePlannerPlan.title}」已关联 Pull Request`}
            </span>
            {activePlannerPlan.prUrl && isSafeHttpUrl(activePlannerPlan.prUrl) ? (
              <a
                href={activePlannerPlan.prUrl}
                target="_blank"
                rel="noopener noreferrer"
                className="badge badge-success badge-interactive"
              >
                <ExternalLink size={14} strokeWidth={1.5} />
                <span>
                  查看 PR{activePlannerPlan.prNumber ? ` #${activePlannerPlan.prNumber}` : ''}
                </span>
              </a>
            ) : null}
          </div>
          <Button
            size="sm"
            variant="primary"
            onClick={() => {
              void selectPlan(activePlannerPlan.id);
              handleOpenAllChanges();
            }}
          >
            <span>前往{vocab.paneTitle}</span>
            <ArrowRight size={14} strokeWidth={1.5} />
          </Button>
        </div>
      ) : null}

      <div className="stream-scroll-wrap">
        <div
          id="center-stream"
          ref={messageListRef}
          className="stream-scroll scroller"
          aria-label="频道消息列表"
          onScroll={handleMessageListScroll}
        >
          <div
            className={`stream-inner${messages.length === 0 && channelLiveStreams.length === 0 ? ' stream-inner--empty' : ''}`}
          >
            {messages.length === 0 &&
            channelLiveStreams.length === 0 &&
            latestHandoffCard === null &&
            !(activeChannel.type === 'planner' && hasHandoffCardMessage) ? (
              <EmptyThreadStarter
                workspace={channelWorkspace}
                channel={activeChannel}
                creatingChannel={creatingStarterChannel}
                hasExistingDraft={activeChannelDraft.trim().length > 0}
                onOpenWorkspaceImport={() => setWorkspaceImportOpen(true)}
                onOpenEnginesSettings={() => openSettings('engines')}
                onQuickCreateChannel={(type, iso) => {
                  void handleQuickCreateChannel(type, iso);
                }}
                onSelectStarterPrompt={handleSelectStarterPrompt}
              />
            ) : null}

            {latestHandoffCard !== null ? (
              <RoomRequirementCard
                card={latestHandoffCard}
                variant="handoff"
                onContinueDiscussion={() => {
                  composerRef.current?.focus();
                }}
                onBackToRoom={() => {
                  navigateToChannelSafely(
                    latestHandoffCard.sourceGroupRoomId,
                    '无法回到原圆桌频道',
                  );
                }}
              />
            ) : activeChannel.type === 'planner' && hasHandoffCardMessage ? (
              <RoomHandoffCardStatus
                loading={cardsLoading}
                error={cardError}
                fallbackContent={handoffCardMessage?.content ?? null}
                onRetry={() => {
                  void loadRoomCards(activeChannel.id, 'target');
                }}
              />
            ) : null}

            {messages.map((msg, msgIndex) => {
              if (steeredInlineMessageIds.has(msg.id)) {
                return null;
              }
              // 转交卡由上面的交接单渲染；这条消息是它的载体，不再重复渲染正文。
              if (msg.metadata.requirementCardId !== undefined) {
                return null;
              }
              if (isGroupChannel && msg.senderType === 'user') {
                return renderUserBubble(msg, true);
              }
              if (msg.senderType === 'user') {
                return renderUserBubble(msg);
              }
              // M5 ①（07 §6）：提案被拦卡。数据来自持久化的 system 消息（重载不丢），
              // 正文不渲染（07 P5：内部文本不上屏）。
              if (msg.metadata.planProposalRejected !== undefined) {
                return (
                  <article
                    key={msg.id}
                    className={resolveSenderClass(msg.senderType)}
                    data-proposal-superseded={supersededProposalCardIds.has(msg.id) ? 'true' : undefined}
                  >
                    <div className="turn-header">
                      <span className="turn-author">
                        <ShieldAlert size={14} strokeWidth={1.5} />
                        <span>系统通知</span>
                      </span>
                      <time
                        className="muted mono text-xs"
                        dateTime={msg.createdAt}
                        title={formatFullTimestamp(msg.createdAt)}
                      >
                        {formatRelativeTime(msg.createdAt)}
                      </time>
                    </div>
                    <PlanProposalRejectedCard
                      rejected={msg.metadata.planProposalRejected}
                      superseded={supersededProposalCardIds.has(msg.id)}
                      onSendInstruction={async (instruction) => {
                        await sendMessage(activeChannel.id, {
                          content: instruction,
                          senderType: 'user',
                        });
                      }}
                    />
                  </article>
                );
              }

              const agent =
                msg.senderType === 'agent' && msg.senderAgentId !== null
                  ? rosterMap.get(msg.senderAgentId)
                  : undefined;
              const parsed = splitThinkingBlocks(msg.content);
              const thinkingText = suppressedThinkingMsgIds.has(msg.id)
                ? null
                : messageThinkingText(msg);
              const inspectedFiles = msg.metadata.inspectedFiles ?? [];
              const traceSteps: readonly LegacyWorkTraceStep[] = (
                msg.metadata.workTraceSteps ?? []
              ).map((s) => ({ kind: s.kind, text: s.text, status: 'finished' }));
              const changedFiles: readonly ChangedFileItem[] = (msg.metadata.changedFiles ?? []).map(
                (f) => ({
                  path: f.path,
                  status: f.status,
                  added: f.added,
                  removed: f.removed,
                  roleCode: f.roleCode,
                }),
              );
              const isStoppedMessage = isUserStoppedReason(
                msg.metadata.failureReason,
                msg.content,
              );
              const isFailureCard = !isStoppedMessage && isSystemFailureMessage(msg);

              let prevUserMessage: Message | null = null;
              const failurePresentation = isFailureCard
                ? presentExecutionFailure(
                    msg.content,
                    msg.metadata.adapterId,
                    msg.metadata.failureReason,
                  )
                : null;
              const recoveryEngine = isFailureCard && driversModels !== null
                ? selectAlternativeEngine(driversModels.engines, msg.metadata.adapterId ?? null)
                : null;
              if (isFailureCard || isStoppedMessage) {
                for (let idx = msgIndex - 1; idx >= 0; idx -= 1) {
                  const candidate = messages[idx];
                  if (candidate?.senderType === 'user') {
                    prevUserMessage = candidate;
                    break;
                  }
                }
              }

              const timeline = msg.metadata.timeline;
              const hasTimeline = timeline !== undefined && timeline.length > 0;
              const timelineChunks = hasTimeline
                ? groupPersistedTimeline(timeline, msg.metadata.runId, msg.id)
                : [];
              const hasToolCalls = hasTimeline
                ? timeline.some((t) => t.kind === 'tool_call')
                : traceSteps.length > 0 || inspectedFiles.length > 0;
              const bodyMarkdown =
                parsed.thinking !== null ? parsed.body : parsed.body || msg.content;
              const engineLabel = msg.metadata.adapterId
                ? adapterDisplayName(msg.metadata.adapterId)
                : null;
              const modelLabel = [engineLabel, msg.metadata.model, msg.metadata.effort]
                .filter(Boolean)
                .join(' · ');

              const isSoloAgentTurn = !isGroupChannel && msg.senderType === 'agent';
              const leadingTimelineToolsChunk =
                isSoloAgentTurn && hasTimeline && timelineChunks[0]?.kind === 'tools'
                  ? timelineChunks[0]
                  : null;
              const hasLeadingLegacyTools =
                isSoloAgentTurn && !hasTimeline && (traceSteps.length > 0 || inspectedFiles.length > 0);
              const mergeProcessIntoLeadingTools =
                isSoloAgentTurn &&
                (leadingTimelineToolsChunk !== null || hasLeadingLegacyTools);
              const remainingTimelineChunks =
                leadingTimelineToolsChunk !== null ? timelineChunks.slice(1) : timelineChunks;

              const isGroupSpeech = isGroupChannel && msg.senderType === 'agent';
              const groupSpeechMono = isGroupSpeech
                ? (agent?.monogram ?? (agent?.displayName ?? msg.senderAgentId ?? 'AG').slice(0, 2)).toUpperCase()
                : '';

              const turnContent = (
                <>
                  {msg.senderType === 'system' ? (
                    <div className="turn-header">
                      <span className="turn-author">
                        <ShieldAlert size={14} strokeWidth={1.5} />
                        <span>系统通知</span>
                      </span>
                      <time
                        className="muted mono text-xs"
                        dateTime={msg.createdAt}
                        title={formatFullTimestamp(msg.createdAt)}
                      >
                        {formatRelativeTime(msg.createdAt)}
                      </time>
                    </div>
                  ) : isGroupChannel ? (
                    <div className="turn-header turn-header--group">
                      <span className="turn-author">
                        <span>{agent?.displayName ?? msg.senderAgentId ?? '智能体'}</span>
                        {agent?.defaultStance !== undefined ? (
                          <span
                            className="v6-speech-stance"
                            data-stance={agent.defaultStance}
                          >
                            {agent.defaultStance === 'pro'
                              ? '正方'
                              : agent.defaultStance === 'con'
                                ? '反方'
                                : '中立'}
                          </span>
                        ) : null}
                      </span>
                    </div>
                  ) : isSoloAgentTurn ? (
                    <div className="v6-agent-turn-head">
                      {msg.metadata.routingReceipt !== undefined ? (
                        <TaskRoutingReceiptBar receipt={msg.metadata.routingReceipt} />
                      ) : null}
                      <div className="v6-agent-byline">
                        <span className="desk-mono-badge v6-byline-mono" aria-hidden="true">
                          {(agent?.monogram ?? (agent?.displayName ?? msg.senderAgentId ?? 'AG').slice(0, 2)).toUpperCase()}
                        </span>
                        <strong className="v6-byline-name">
                          {agent?.displayName ?? msg.senderAgentId ?? '智能体'}
                        </strong>
                      </div>
                      {!mergeProcessIntoLeadingTools ? (
                        <TurnThinkingHeader
                          turnKey={`msg-${msg.id}`}
                          isRunning={false}
                          hasToolCalls={hasToolCalls}
                          thinkingText={thinkingText}
                          durationMs={msg.metadata.durationMs}
                        />
                      ) : null}
                      {leadingTimelineToolsChunk !== null ? (
                        <TurnToolGroup
                          turnKey={`msg-${msg.id}-tg-0`}
                          items={leadingTimelineToolsChunk.items}
                          thinkingText={thinkingText}
                          isRunning={false}
                          hasError={leadingTimelineToolsChunk.items.some((i) => i.isError)}
                          durationMs={msg.metadata.durationMs}
                          channelId={activeChannel.id}
                          workspaceId={workspaceId}
                          effectiveRoot={channelEffectiveRoot}
                          subtaskId={msg.metadata.subtaskId}
                          runId={msg.metadata.runId}
                          messageId={msg.id}
                          onOpenFilePath={handleOpenContentFile}
                        />
                      ) : hasLeadingLegacyTools ? (
                        <TurnToolGroup
                          turnKey={`msg-${msg.id}`}
                          legacySteps={traceSteps}
                          inspectedFiles={inspectedFiles}
                          thinkingText={thinkingText}
                          isRunning={false}
                          hasError={isFailureCard}
                          durationMs={msg.metadata.durationMs}
                          channelId={activeChannel.id}
                          workspaceId={workspaceId}
                          effectiveRoot={channelEffectiveRoot}
                          subtaskId={msg.metadata.subtaskId}
                          runId={msg.metadata.runId}
                          messageId={msg.id}
                          onOpenFilePath={handleOpenContentFile}
                        />
                      ) : null}
                    </div>
                  ) : null}

                  {unansweredByMessageId.has(msg.id) ? (
                    <div className="room-unanswered">
                      <span className="chip">未回应</span>
                      <span className="room-unanswered__note">
                        {unansweredByMessageId.get(msg.id)!.join('；')}
                      </span>
                    </div>
                  ) : null}

                  {msg.senderType !== 'system' && !isSoloAgentTurn ? (
                    <TurnThinkingHeader
                      turnKey={`msg-${msg.id}`}
                      isRunning={false}
                      hasToolCalls={hasToolCalls}
                      thinkingText={thinkingText}
                      durationMs={msg.metadata.durationMs}
                    />
                  ) : null}

                  {hasTimeline ? (
                    <>
                      {remainingTimelineChunks.map((chunk, idx) => {
                        const chunkIdx = leadingTimelineToolsChunk !== null ? idx + 1 : idx;
                        if (chunk.kind === 'text') {
                          if (classifyInternalText(chunk.text) !== null) {
                            return null;
                          }
                          return (
                            <div key={`tl-txt-${chunkIdx}`} className="turn-body">
                              <MarkdownView
                                content={chunk.text}
                                workspaceId={workspaceId}
                                channelId={activeChannel.id}
                                subtaskId={msg.metadata.subtaskId}
                                runId={msg.metadata.runId}
                                knownFiles={knownFiles}
                                knownTopLevelDirs={knownTopLevelDirs}
                                renderImage={renderWorkspaceMarkdownImage}
                                onOpenFilePath={handleOpenContentFile}
                              />
                            </div>
                          );
                        }
                        return (
                          <TurnToolGroup
                            key={`tl-tools-${chunkIdx}`}
                            turnKey={`msg-${msg.id}-tg-${chunkIdx}`}
                            items={chunk.items}
                            isRunning={false}
                            hasError={chunk.items.some((i) => i.isError)}
                            channelId={activeChannel.id}
                            workspaceId={workspaceId}
                            effectiveRoot={channelEffectiveRoot}
                            subtaskId={msg.metadata.subtaskId}
                            runId={msg.metadata.runId}
                            messageId={msg.id}
                            onOpenFilePath={handleOpenContentFile}
                          />
                        );
                      })}
                      {!timelineChunks.some(
                        (c) => c.kind === 'text' && classifyInternalText(c.text) === null,
                      ) &&
                      msg.metadata.toolOnlyTurn !== true &&
                      bodyMarkdown.trim().length > 0 ? (
                        <div className="turn-body">
                          <MarkdownView
                            content={bodyMarkdown}
                            workspaceId={workspaceId}
                            channelId={activeChannel.id}
                            subtaskId={msg.metadata.subtaskId}
                            runId={msg.metadata.runId}
                            knownFiles={knownFiles}
                            knownTopLevelDirs={knownTopLevelDirs}
                            renderImage={renderWorkspaceMarkdownImage}
                            onOpenFilePath={handleOpenContentFile}
                          />
                        </div>
                      ) : null}
                    </>
                  ) : (
                    <>
                      {!hasLeadingLegacyTools && (traceSteps.length > 0 || inspectedFiles.length > 0) ? (
                        <TurnToolGroup
                          turnKey={`msg-${msg.id}`}
                          legacySteps={traceSteps}
                          inspectedFiles={inspectedFiles}
                          isRunning={false}
                          hasError={isFailureCard}
                          channelId={activeChannel.id}
                          workspaceId={workspaceId}
                          effectiveRoot={channelEffectiveRoot}
                          subtaskId={msg.metadata.subtaskId}
                          runId={msg.metadata.runId}
                          messageId={msg.id}
                          onOpenFilePath={handleOpenContentFile}
                        />
                      ) : null}
                      {msg.metadata.toolOnlyTurn !== true &&
                      (bodyMarkdown.trim().length > 0 ||
                        isStoppedMessage ||
                        (isFailureCard && failurePresentation !== null)) ? (
                        <div className="turn-body">
                          {isStoppedMessage ? (
                            <TurnStoppedNotice
                              toolCallCount={
                                hasTimeline
                                  ? timeline.filter((t) => t.kind === 'tool_call').length
                                  : traceSteps.length
                              }
                              editedFileCount={changedFiles.length}
                            />
                          ) : isFailureCard && failurePresentation !== null ? (
                            <FailureDiagnosticCard
                              presentation={failurePresentation}
                              rawError={msg.content}
                            />
                          ) : (
                            <MarkdownView
                              content={bodyMarkdown}
                              workspaceId={workspaceId}
                              channelId={activeChannel.id}
                              subtaskId={msg.metadata.subtaskId}
                              runId={msg.metadata.runId}
                              knownFiles={knownFiles}
                              knownTopLevelDirs={knownTopLevelDirs}
                              renderImage={renderWorkspaceMarkdownImage}
                              onOpenFilePath={handleOpenContentFile}
                            />
                          )}
                        </div>
                      ) : null}
                    </>
                  )}

                  {(isFailureCard || isStoppedMessage) && prevUserMessage !== null ? (
                    <div className="row-end">
                      {isFailureCard && recoveryEngine !== null ? (
                        <Button
                          size="sm"
                          variant="primary"
                          disabled={activeComposerSubmitting || hasActiveChannelRun}
                          onClick={() => {
                            if (prevUserMessage !== null) {
                              void handleRetryWithEngine(prevUserMessage, recoveryEngine.adapterId);
                            }
                          }}
                        >
                          <RotateCcw size={14} strokeWidth={1.5} />
                          <span>使用 {adapterDisplayName(recoveryEngine.adapterId)} 重试</span>
                        </Button>
                      ) : null}
                      <Button
                        size="sm"
                        variant="ghost"
                        disabled={activeComposerSubmitting || hasActiveChannelRun}
                        onClick={() => {
                          if (prevUserMessage !== null) {
                            void handleSendRegular(
                              prevUserMessage.content,
                              prevUserMessage.metadata.mentionedAgentIds ?? [],
                              prevUserMessage.metadata.mentionedSkillIds ?? [],
                              undefined,
                              {
                                existingAttachmentIds: (
                                  prevUserMessage.metadata.attachments ?? []
                                ).map((att) => att.id),
                              },
                            );
                          }
                        }}
                      >
                        <RotateCcw size={14} strokeWidth={1.5} />
                        <span>重试</span>
                      </Button>
                    </div>
                  ) : null}

                  {changedFiles.length > 0 ? (
                    <ChangedFilesStrip
                      files={changedFiles}
                      focusedPath={focusedDiffFilePath}
                      onSelectFile={(filePath) =>
                        handleFocusDiffFile(filePath, {
                          ...(msg.metadata.runId !== undefined ? { runId: msg.metadata.runId } : {}),
                          ...(msg.metadata.subtaskId !== undefined
                            ? { subtaskId: msg.metadata.subtaskId }
                            : {}),
                        })
                      }
                    />
                  ) : null}

                  <div className="turn-hover-toolbar">
                    {bodyMarkdown.trim().length > 0 ? <TurnCopyButton text={bodyMarkdown} /> : null}
                    <time
                      className="muted mono"
                      dateTime={msg.createdAt}
                      title={
                        modelLabel
                          ? `${formatFullTimestamp(msg.createdAt)} · ${modelLabel}`
                          : formatFullTimestamp(msg.createdAt)
                      }
                    >
                      {formatRelativeTime(msg.createdAt)}
                    </time>
                  </div>
                </>
              );

              return (
                <article key={msg.id} className={resolveSenderClass(msg.senderType)}>
                  {isGroupSpeech ? (
                    <div className="v6-speech-layout">
                      <span
                        className="desk-mono-badge v6-byline-mono v6-speech-mono"
                        aria-hidden="true"
                      >
                        {groupSpeechMono}
                      </span>
                      <div className="v6-speech-body">{turnContent}</div>
                    </div>
                  ) : (
                    turnContent
                  )}
                </article>
              );
            })}

            {channelLiveStreams.map((stream) => {
              const isStreamStopped =
                stream.status === 'failed' &&
                isUserStoppedReason(stream.failureReason, stream.errorMessage);
              const isStreamFailure = stream.status === 'failed' && !isStreamStopped;
              const streamPhase = isStreamStopped
                ? 'stopped'
                : isStreamFailure
                  ? 'failed'
                  : stream.status === 'completed_pending_persist'
                    ? 'settling'
                    : 'running';
              const phaseLabel =
                streamPhase === 'stopped'
                  ? '已停止'
                  : streamPhase === 'failed'
                    ? '执行失败'
                    : streamPhase === 'settling'
                      ? '正在保存'
                      : '生成中';
              const dotClass =
                streamPhase === 'stopped'
                  ? 'status-dot--idle'
                  : streamPhase === 'failed'
                    ? 'status-dot--err'
                    : streamPhase === 'settling'
                      ? 'status-dot--idle'
                      : 'status-dot--run status-dot--pulse';

              const segments = buildLiveStreamSegments(stream, messageById);
              const streamFailurePresentation = isStreamFailure
                ? presentExecutionFailure(
                    stream.errorMessage ?? '',
                    stream.adapterId,
                    stream.failureReason,
                  )
                : null;
              const showSettleWarning =
                isStreamFailure &&
                (stream.failureReason === 'not_persisted' || stream.text.length > 0) &&
                Boolean(stream.errorMessage);
              const finishedMs =
                stream.finishedAt !== null
                  ? Math.max(0, Date.parse(stream.finishedAt) - Date.parse(stream.startedAt))
                  : undefined;

              let latestUserMsg: Message | null = null;
              if (isStreamFailure || isStreamStopped) {
                for (let idx = messages.length - 1; idx >= 0; idx -= 1) {
                  const candidate = messages[idx];
                  if (candidate?.senderType === 'user') {
                    latestUserMsg = candidate;
                    break;
                  }
                }
              }

              // P1：实时回合与已落定回合共用同一条 byline，身份不随落定跳变。
              const liveBylineName = activeRole?.displayName ?? '智能体';
              const liveBylineMono = (
                activeRole?.monogram ?? liveBylineName.slice(0, 2)
              ).toUpperCase();

              const turnState = isGroupChannel
                ? routingStatusByChannel[activeChannel.id]?.turnState
                : undefined;
              const matchedTurnSpeakerId =
                turnState !== undefined &&
                (turnState.runId === undefined || turnState.runId === stream.runId)
                  ? (turnState.speakerId ?? turnState.rosterAgentId ?? null)
                  : null;
              const liveGroupSpeaker =
                matchedTurnSpeakerId !== null ? rosterMap.get(matchedTurnSpeakerId) : undefined;
              const liveGroupSpeakerName = liveGroupSpeaker?.displayName ?? '待确认';
              const liveGroupSpeakerMono = liveGroupSpeaker
                ? (liveGroupSpeaker.monogram ?? liveGroupSpeaker.displayName.slice(0, 2)).toUpperCase()
                : '??';
              const streamRecoveryEngine =
                isStreamFailure && driversModels !== null
                  ? selectAlternativeEngine(driversModels.engines, toKnownAdapterId(stream.adapterId))
                  : null;

              // Keep the timeline in order. Only the leading group belongs in the
              // disclosure. Failed and approval-blocked groups remain visible inline.
              const firstChunk = segments[0]?.chunks[0];
              const leadingTools =
                firstChunk?.kind === 'tools' &&
                !firstChunk.items.some((item) => item.isError) &&
                !channelPendingPermissions.some((p) =>
                  p.runId === stream.runId ||
                  (stream.subtaskId !== undefined && p.subtaskId === stream.subtaskId),
                )
                  ? firstChunk
                  : null;
              const liveSpine = (
                <LiveTurnExecutionSpine
                  stream={stream}
                  leadingTools={leadingTools?.items}
                  effectiveRoot={channelEffectiveRoot}
                  onOpenFilePath={handleOpenContentFile}
                  thinkingText={
                    internalStreamThinkingRunIds.has(stream.runId)
                      ? null
                      : stream.thinking.length > 0
                        ? stream.thinking
                        : null
                  }
                  onOpenSystemLog={openSystemLogDockFromStream}
                />
              );

              return (
                <Fragment key={stream.runId}>
                  {segments.map((seg, segIdx) => {
                    const isFirst = segIdx === 0;
                    const isLast = segIdx === segments.length - 1;
                    const segContent = (
                      <>
                          {isFirst ? (
                            <>
                              {isGroupChannel ? (
                                <>
                                  <div className="turn-header turn-header--group">
                                    <span className="turn-author">
                                      <span>{liveGroupSpeakerName}</span>
                                      <span className={`status-dot ${dotClass}`} aria-hidden="true" />
                                      <span className="muted">{phaseLabel}</span>
                                      {stream.adapterId ? (
                                        <span className="turn-meta">
                                          {formatEngineDisplayName(stream.adapterId)}
                                        </span>
                                      ) : null}
                                    </span>
                                  </div>
                                  {liveSpine}
                                </>
                              ) : (
                                <div className="v6-agent-turn-head">
                                  {latestRoutingReceiptByChannelId[activeChannel.id] !== undefined ? (
                                    <TaskRoutingReceiptBar
                                      receipt={latestRoutingReceiptByChannelId[activeChannel.id]!}
                                    />
                                  ) : null}
                                  <div className="v6-agent-byline">
                                    <span className="desk-mono-badge v6-byline-mono" aria-hidden="true">
                                      {liveBylineMono}
                                    </span>
                                    <strong className="v6-byline-name">{liveBylineName}</strong>
                                  </div>
                                  {liveSpine}
                                </div>
                              )}

                              {showSettleWarning ? (
                                <div className="stream-settle-warning" role="alert">
                                  {stream.errorMessage}
                                </div>
                              ) : null}
                            </>
                          ) : null}

                          {seg.chunks.map((chunk, chunkIdx) =>
                            chunk === leadingTools ? null : chunk.kind === 'text' ? (
                              internalStreamRunIds.has(stream.runId) ? (
                                <div key={`live-txt-${segIdx}-${chunkIdx}`} className="turn-body">
                                  <button
              type="button"
              className="muted internal-stream-note"
              onClick={openSystemLogDockFromStream}
            >
              内部过程输出已记录到系统日志（点击查看）。
            </button>
                                </div>
                              ) : (
                              <div key={`live-txt-${segIdx}-${chunkIdx}`} className="turn-body">
                                <MarkdownView
                                  content={chunk.text}
                                  workspaceId={workspaceId}
                                  channelId={activeChannel.id}
                                  subtaskId={stream.subtaskId}
                                  runId={stream.runId}
                                  isStreaming={stream.status === 'running'}
                                  knownFiles={knownFiles}
                                  knownTopLevelDirs={knownTopLevelDirs}
                                  renderImage={renderWorkspaceMarkdownImage}
                                  onOpenFilePath={handleOpenContentFile}
                                />
                              </div>
                              )
                            ) : (
                              (() => {
                                const chunkHasRunning = chunk.items.some(
                                  (i) => i.status === 'running',
                                );
                                const chunkHasError = chunk.items.some((i) => i.isError);
                                const chunkHasPerm =
                                  chunkHasRunning &&
                                  channelPendingPermissions.some(
                                    (p) =>
                                      p.runId === stream.runId ||
                                      (stream.subtaskId !== undefined &&
                                        p.subtaskId === stream.subtaskId),
                                  );
                                return (
                                  <TurnToolGroup
                                    key={`live-tools-${segIdx}-${chunkIdx}`}
                                    turnKey={`run-${stream.runId}-s${segIdx}-tg${chunkIdx}`}
                                    items={chunk.items}
                                    isRunning={chunkHasRunning}
                                    hasError={chunkHasError}
                                    hasPendingPermission={chunkHasPerm}
                                    channelId={activeChannel.id}
                                    workspaceId={workspaceId}
                                    effectiveRoot={channelEffectiveRoot}
                                    subtaskId={stream.subtaskId}
                                    runId={stream.runId}
                                    onOpenFilePath={handleOpenContentFile}
                                  />
                                );
                              })()
                            ),
                          )}

                          {isLast && isStreamStopped ? (
                            <div className="turn-body">
                              <TurnStoppedNotice
                                toolCallCount={stream.toolCalls.length}
                                editedFileCount={stream.editedFiles?.length ?? 0}
                              />
                            </div>
                          ) : isLast && isStreamFailure && streamFailurePresentation !== null && seg.chunks.length > 0 ? (
                            <div className="turn-body">
                              <FailureDiagnosticCard
                                presentation={streamFailurePresentation}
                                rawError={stream.errorMessage ?? '本轮执行失败，请重试。'}
                              />
                            </div>
                          ) : null}

                          {isLast && seg.chunks.length === 0 ? (
                            isStreamFailure && streamFailurePresentation !== null ? (
                              <div className="turn-body">
                                <FailureDiagnosticCard
                                  presentation={streamFailurePresentation}
                                  rawError={stream.errorMessage ?? '本轮执行失败，请重试。'}
                                />
                              </div>
                            ) : stream.status === 'running' ? (
                              <div className="skeleton-block" aria-label="智能体正在生成响应">
                                <div className="skeleton-line" style={{ width: '92%' }} />
                                <div className="skeleton-line" style={{ width: '76%' }} />
                                <div className="skeleton-line" style={{ width: '54%' }} />
                              </div>
                            ) : null
                          ) : null}

                          {isLast && (isStreamFailure || isStreamStopped) ? (
                            <div className="row-end">
                              {stream.text.trim().length > 0 && !internalStreamRunIds.has(stream.runId) ? (
                                <TurnCopyButton text={stream.text} />
                              ) : null}
                              {isStreamFailure && latestUserMsg !== null && streamRecoveryEngine !== null ? (
                                <Button
                                  size="sm"
                                  variant="primary"
                                  disabled={activeComposerSubmitting || hasActiveChannelRun}
                                  onClick={() => {
                                    if (latestUserMsg !== null) {
                                      void handleRetryWithEngine(
                                        latestUserMsg,
                                        streamRecoveryEngine.adapterId,
                                      );
                                    }
                                  }}
                                >
                                  <RotateCcw size={14} strokeWidth={1.5} />
                                  <span>
                                    使用 {adapterDisplayName(streamRecoveryEngine.adapterId)} 重试
                                  </span>
                                </Button>
                              ) : null}
                              {latestUserMsg !== null ? (
                                <Button
                                  size="sm"
                                  variant="ghost"
                                  disabled={activeComposerSubmitting || hasActiveChannelRun}
                                  onClick={() => {
                                    if (latestUserMsg !== null) {
                                      void handleSendRegular(
                                        latestUserMsg.content,
                                        latestUserMsg.metadata.mentionedAgentIds ?? [],
                                        latestUserMsg.metadata.mentionedSkillIds ?? [],
                                        undefined,
                                        {
                                          clearDraftOnSuccess: false,
                                          existingAttachmentIds: (
                                            latestUserMsg.metadata.attachments ?? []
                                          ).map((att) => att.id),
                                        },
                                      );
                                    }
                                  }}
                                >
                                  <RotateCcw size={14} strokeWidth={1.5} />
                                  <span>重试</span>
                                </Button>
                              ) : null}
                            </div>
                          ) : null}
                      </>
                    );

                    return (
                      <Fragment key={`${stream.runId}-seg-${segIdx}`}>
                        {seg.steeredMessage !== undefined
                          ? renderUserBubble(seg.steeredMessage, isGroupChannel)
                          : null}

                        <article
                          className="turn-entry"
                          data-stream-phase={streamPhase}
                          aria-label={
                            isFirst
                              ? `实时输出流 ${stream.runId}`
                              : `实时输出流 ${stream.runId} 续段 ${segIdx}`
                          }
                        >
                          {isGroupChannel ? (
                            <div className="v6-speech-layout">
                              {isFirst ? (
                                <span
                                  className="desk-mono-badge v6-byline-mono v6-speech-mono"
                                  aria-hidden="true"
                                >
                                  {liveGroupSpeakerMono}
                                </span>
                              ) : (
                                <span aria-hidden="true" />
                              )}
                              <div className="v6-speech-body">{segContent}</div>
                            </div>
                          ) : (
                            segContent
                          )}
                        </article>
                      </Fragment>
                    );
                  })}
                </Fragment>
              );
            })}

            {activePlannerPlan !== null && activePlannerPlan.status !== 'awaiting_approval' ? (
              <PlanApprovalCard
                plan={activePlannerPlan}
                subtasks={activePlannerPlanDetail?.subtasks ?? []}
                rosterMap={rosterMap}
                autoApprovePlans={activeChannel.autoApprovePlans}
                isDirtyTreeConflict={false}
                mutating={false}
                readOnly
                onToggleAutoApprove={() => {}}
                onApprove={() => {}}
                onRequestAdjust={() => {}}
                onCancel={() => {}}
                onClearDirtyConflict={() => {}}
                onInspectRight={(planId) => {
                  void useReviewStore
                    .getState()
                    .openReview(planId, activeChannel.workspaceId, activeChannel.id);
                }}
              />
            ) : null}

            {activePlannerPlan !== null &&
            activePlannerPlan.status !== 'awaiting_approval' &&
            activePlannerPlan.status !== 'cancelled' &&
            activePlannerPlan.status !== 'ready_to_merge' &&
            activePlannerPlan.status !== 'merged' &&
            activePlannerPlanDetail !== undefined &&
            activePlannerPlanDetail.subtasks.length > 0 ? (
              <DelegationList
                plan={activePlannerPlan}
                subtasks={activePlannerPlanDetail.subtasks}
                runs={activePlannerPlanDetail.runs}
                rosterMap={rosterMap}
                selectedSubtaskId={selectedSubtaskId}
                pendingSubtaskActionById={pendingSubtaskActionById}
                subtaskActionErrorById={subtaskActionErrorById}
                onPauseSubtask={async (subId) => {
                  try {
                    await pauseSubtask(subId);
                  } catch {
                    // Error surfaced inline on the subtask row via subtaskActionErrorById
                  }
                }}
                onContinueSubtask={async (subId) => {
                  try {
                    await continueSubtask(subId);
                  } catch {
                    // Error surfaced inline on the subtask row via subtaskActionErrorById
                  }
                }}
                onFocusSubtaskDiff={(subId) => {
                  useAppStore.getState().setActiveDiffScope('all_plan');
                  selectSubtask(subId);
                  handleOpenAllChanges();
                }}
                onOpenSubtaskDrawer={(subId) => openSubtaskDrawer(subId)}
              />
            ) : activeChannel.type === 'planner' &&
              activePlannerPlan?.status !== 'ready_to_merge' &&
              activePlannerPlan?.status !== 'merged' &&
              Math.max(
                activePlannerPlanDetail?.subtasks.filter((st) => st.status === 'running').length ?? 0,
                activeSubtaskStreamCount,
              ) > 0 ? (
              <div className="delegation-orphan-status" role="status" aria-label="后台子任务执行状态">
                <span>
                  {Math.max(
                    activePlannerPlanDetail?.subtasks.filter((st) => st.status === 'running').length ?? 0,
                    activeSubtaskStreamCount,
                  )}{' '}
                  个子任务执行中
                </span>
                <Button
                  size="sm"
                  variant="ghost"
                  onClick={() => {
                    if (activePlannerPlan !== null) {
                      void selectPlan(activePlannerPlan.id);
                    }
                    handleOpenAllChanges();
                  }}
                >
                  <span>查看变更</span>
                  <ArrowRight size={14} strokeWidth={1.5} />
                </Button>
              </div>
            ) : null}

            {activePlannerPlan !== null &&
            (activePlannerPlan.status === 'ready_to_merge' ||
              activePlannerPlan.status === 'merged' ||
              (activePlannerPlan.status === 'cancelled' && activePlannerPlan.approvedAt !== null)) ? (
              <PlanDeliveryCard
                plan={activePlannerPlan}
                detail={activePlannerPlanDetail}
                workspaceId={activePlannerPlan.workspaceId}
                channelId={activePlannerPlan.plannerChannelId}
                onOpenReview={() => {
                  void useReviewStore
                    .getState()
                    .openReview(
                      activePlannerPlan.id,
                      activePlannerPlan.workspaceId,
                      activePlannerPlan.plannerChannelId,
                      { maximize: true },
                    );
                }}
                onOpenSubtaskDrawer={(subId, intent) => openSubtaskDrawer(subId, intent)}
              />
            ) : null}

            {awaitingPlan !== null ? (
              <PlanApprovalCard
                plan={awaitingPlan}
                subtasks={awaitingPlanDetail?.subtasks ?? []}
                rosterMap={rosterMap}
                autoApprovePlans={activeChannel.autoApprovePlans}
                autoApproveSaving={autoApproveSaving}
                autoApproveError={autoApproveErrorByChannel[activeChannel.id] ?? null}
                isDirtyTreeConflict={dirtyTreeConflictPlanId === awaitingPlan.id}
                mutating={mutatingPlan}
                onToggleAutoApprove={(enabled) => {
                  if (autoApproveSaving) {
                    return;
                  }
                  const targetChannelId = activeChannel.id;
                  setAutoApproveSaving(true);
                  setAutoApproveErrorByChannel((prev) => ({ ...prev, [targetChannelId]: null }));
                  void updateChannel(targetChannelId, { autoApprovePlans: enabled })
                    .catch((err) => {
                      const msg =
                        err instanceof Error && err.message.trim().length > 0
                          ? err.message
                          : '更新自动批准设置失败，请重试。';
                      setAutoApproveErrorByChannel((prev) => ({ ...prev, [targetChannelId]: msg }));
                      pushNotification('error', '更新自动批准设置失败', msg);
                    })
                    .finally(() => {
                      setAutoApproveSaving(false);
                    });
                }}
                onApprove={(planId, baselineMode) => {
                  void handleApprovePlan(planId, baselineMode);
                }}
                onRequestAdjust={handleRequestPlanAdjust}
                onCancel={(plan) => {
                  void handleCancelAwaitingPlan(plan);
                }}
                onClearDirtyConflict={clearDirtyTreeConflict}
                onInspectRight={(planId) => {
                  void useReviewStore
                    .getState()
                    .openReview(planId, activeChannel.workspaceId, activeChannel.id);
                }}
              />
            ) : null}

            {channelPendingPermissions.map((req, permIdx) => {
              const reqId =
                typeof req.requestId === 'string' && req.requestId.length > 0
                  ? req.requestId
                  : typeof (req as unknown as { readonly id?: unknown }).id === 'string' &&
                      ((req as unknown as { readonly id: string }).id).length > 0
                    ? (req as unknown as { readonly id: string }).id
                    : `perm-fallback-${permIdx}`;
              const sharedLifecycle = permissionLifecycleById[reqId];
              const isResolving =
                resolvingPermIds.has(reqId) ||
                sharedLifecycle?.status === 'pending_submit';
              const isResolved = sharedLifecycle?.status === 'resolved';
              const permFeedback = permStateById[reqId];
              const isExpired =
                permFeedback?.expired === true || sharedLifecycle?.status === 'expired';
              const feedbackMessage =
                permFeedback?.message ??
                (sharedLifecycle?.status === 'expired'
                  ? (sharedLifecycle.message ??
                    '该权限请求已过期或已处理，不可重复操作。请刷新同步状态。')
                  : null);
              const linkedAgent =
                req.agentId !== null && req.agentId !== undefined
                  ? rosterMap.get(req.agentId)
                  : undefined;
              const agentLabel =
                req.agentId !== null && req.agentId !== undefined
                  ? (linkedAgent?.displayName ?? req.agentId)
                  : null;
              const trustModeLabel = formatTrustModeLabel(
                linkedAgent?.defaultTrustMode ?? channelWorkspace?.defaultTrustMode,
              );
              let linkedSubtask =
                req.subtaskId !== null && req.subtaskId !== undefined
                  ? activePlannerPlanDetail?.subtasks.find((s) => s.id === req.subtaskId)
                  : undefined;
              let linkedPlan: ExecutionPlan | undefined =
                linkedSubtask !== undefined && activePlannerPlan !== null
                  ? activePlannerPlan
                  : undefined;
              if (
                linkedSubtask === undefined &&
                req.subtaskId !== null &&
                req.subtaskId !== undefined
              ) {
                for (const detail of Object.values(planDetailsById)) {
                  const found = detail.subtasks.find((s) => s.id === req.subtaskId);
                  if (found !== undefined) {
                    linkedSubtask = found;
                    linkedPlan = detail.plan;
                    break;
                  }
                }
              }
              const targetPaths = req.targetPaths ?? [];
              const allowPaths = linkedSubtask !== undefined ? linkedSubtask.allowPaths : null;
              const pathCheck = derivePermissionPathCheck(
                targetPaths,
                allowPaths,
                channelWorkspace?.repoPath ?? null,
              );
              const impactText = derivePermissionImpact({
                targetPaths,
                command: req.command ?? null,
                repoPath: channelWorkspace?.repoPath ?? null,
              });
              const isTargeted = highlightedPermissionId === reqId;
              const disabledActions = isResolving || isExpired || isResolved;
              return (
                <section
                  key={reqId}
                  ref={(el) => {
                    if (el !== null) {
                      permissionCardRefs.current.set(reqId, el);
                    } else {
                      permissionCardRefs.current.delete(reqId);
                    }
                  }}
                  tabIndex={-1}
                  className={`perm-surface${isTargeted ? ' is-targeted' : ''}`}
                  data-request-id={reqId}
                  data-card-id={`permission:${reqId}`}
                  data-targeted={isTargeted ? 'true' : undefined}
                  aria-label={`权限请求：${req.toolName}`}
                >
                  <div className="row-between-wrap">
                    <div className="row-wrap">
                      <PresenceMark state="attend" />
                      <ShieldAlert size={14} strokeWidth={1.5} className="text-warning" />
                      <strong>需要权限审批：{req.toolName}</strong>
                      <span className="chip chip--attend">{permissionCategoryLabel(req.category)}</span>
                      {agentLabel ? <span className="chip">{agentLabel}</span> : null}
                      {isResolved ? <span className="chip">已处理</span> : null}
                      {isExpired ? <span className="chip">已失效</span> : null}
                    </div>
                    <time
                      className="muted mono text-xs"
                      dateTime={req.createdAt}
                      title={formatFullTimestamp(req.createdAt)}
                    >
                      {formatRelativeTime(req.createdAt)}
                    </time>
                  </div>
                  <div className="inbox-kv">
                    <span>实际请求</span>
                    <b>{req.description}</b>
                  </div>
                  <div className="inbox-kv">
                    <span>请求方</span>
                    <b>
                      {agentLabel !== null
                        ? trustModeLabel
                          ? `${agentLabel} · ${trustModeLabel}`
                          : agentLabel
                        : trustModeLabel
                          ? `未提供（工作区默认：${trustModeLabel}）`
                          : '未提供（后端未附带请求方标识）'}
                    </b>
                  </div>
                  {req.command ? <div className="perm-cmd">{req.command}</div> : null}
                  {targetPaths.length > 0 ? (
                    <div className="inbox-kv">
                      <span>目标路径</span>
                      <b className="mono">{targetPaths.join('、')}</b>
                    </div>
                  ) : null}
                  <div className="inbox-kv">
                    <span>影响范围</span>
                    <b>{impactText}</b>
                  </div>
                  {allowPaths !== null && allowPaths.length > 0 ? (
                    <div className="inbox-kv">
                      <span>子任务允许范围</span>
                      <b className="mono">{allowPaths.join('、')}</b>
                    </div>
                  ) : null}
                  {pathCheck !== null ? (
                    <div
                      className="why"
                      role="note"
                      data-outside={pathCheck.relation === 'outside_allow_paths' ? 'true' : 'false'}
                    >
                      路径检查：{pathCheck.summary}
                    </div>
                  ) : null}
                  {linkedPlan !== undefined ? (
                    <div className="inbox-note">
                      所属计划「{linkedPlan.title}」· {planStatusWord(linkedPlan.status)}
                    </div>
                  ) : null}
                  <div className="inbox-note">
                    授权后果：「仅允许本次」只批准当前这一项请求；「本会话允许」在本会话内可复用与本次授权范围匹配的请求，其他文件或操作仍可能需要确认，且不扩大子任务允许路径。
                  </div>
                  {feedbackMessage !== null ? (
                    <div className="fail-line" role="alert">
                      <span>{feedbackMessage}</span>
                      {isExpired ? (
                        <Button
                          size="sm"
                          variant="ghost"
                          onClick={() => {
                            void useAppStore.getState().refreshPendingPermissions();
                            void requestInboxRefresh();
                          }}
                        >
                          刷新
                        </Button>
                      ) : null}
                    </div>
                  ) : null}
                  <div className="row-end">
                    <Button
                      size="sm"
                      variant="danger"
                      disabled={disabledActions}
                      onClick={() => {
                        void handleResolvePermission(reqId, 'deny');
                      }}
                    >
                      拒绝
                    </Button>
                    {/* M2 D6（07 §4 S1 / §11.2 #18）：默认选择是「仅允许本次」；三选一保留（K6）。 */}
                    <Button
                      size="sm"
                      variant="primary"
                      disabled={disabledActions}
                      loading={isResolving}
                      onClick={() => {
                        void handleResolvePermission(reqId, 'allow_once');
                      }}
                    >
                      仅允许本次
                    </Button>
                    <Button
                      size="sm"
                      disabled={disabledActions}
                      onClick={() => {
                        void handleResolvePermission(reqId, 'allow_session');
                      }}
                    >
                      本会话允许（后续同类不再问）
                    </Button>
                  </div>
                </section>
              );
            })}

            {channelNeedsActionItems.map((card) => {
              const label =
                card.kind === 'conflict'
                  ? `合并冲突 · ${card.title}`
                  : card.kind === 'stalled'
                    ? `无进展 · ${card.threadTitle ?? '当前会话'}`
                    : card.kind === 'escape'
                      ? `越界写入 · ${card.subtaskTitle}`
                      : '需要你处理';
              return (
                <button
                  key={card.id}
                  type="button"
                  className="btn needs-action inbox-card--needs-action"
                  data-needs-action-kind={card.kind}
                  onClick={() => openTodoDrawer(card.id)}
                >
                  {card.kind === 'conflict' ? (
                    <GitBranch size={16} strokeWidth={1.6} className="shrink-0" aria-hidden="true" />
                  ) : (
                    <AlertTriangle size={16} strokeWidth={1.6} className="shrink-0" aria-hidden="true" />
                  )}
                  <span className="v6-needs-action-label">{label}</span>
                  <ArrowRight
                    size={15}
                    strokeWidth={1.7}
                    className="v6-needs-action-arrow"
                    aria-hidden="true"
                  />
                </button>
              );
            })}

            {isGroupChannel ? (
              <>
                <RoomUnresolvedBlock lines={unresolvedLines} />
                <RoomCardErrorBanner
                  error={cardError}
                  loading={cardsLoading}
                  onRetry={() => {
                    void loadRoomCards(activeChannel.id, 'source');
                  }}
                  onDismiss={() => {
                    clearRoomCardError(activeChannel.id);
                  }}
                />
                {latestRoomCard !== null ? (
                  <>
                    <RoomRequirementCard
                      card={latestRoomCard}
                      variant="room"
                      busy={handingOffCardId === latestRoomCard.id}
                      reextracting={creatingCard}
                      onReextract={() => {
                        isNearBottomRef.current = true;
                        void createRoomCard(activeChannel.id);
                      }}
                      onContinueDiscussion={() => {
                        composerRef.current?.focus();
                      }}
                      onHandoff={() => {
                        void handleHandoffRoomCard(latestRoomCard.id);
                      }}
                      onOpenTargetChannel={(channelId) => {
                        navigateToChannelSafely(channelId, '无法打开转交后的频道');
                      }}
                    />
                    {channelCards.length > 1 ? (
                      <div className="room-card__note" id="room-card-older">
                        另有 {channelCards.length - 1} 张更早的需求卡未显示（只显示最新一张）。
                      </div>
                    ) : null}
                  </>
                ) : null}
              </>
            ) : null}
          </div>
        </div>

      </div>

      {/* 07 §8.2 #18：输入框/计划停靠条上沿的细条提示（放在 center-pane 的布局流里，不打断 PlanDock 与输入框贴合） */}
      {showScrollBottom ? (
        <div id="composer-new-messages" className="composer-hint-bar" role="status">
          <button type="button" className="composer-hint-btn" onClick={scrollToBottom}>
            <ArrowDown size={13} strokeWidth={1.5} aria-hidden="true" />
            <span>下方有新内容 · 回到最新</span>
          </button>
        </div>
      ) : null}

      {dockOpen ? <SystemLogDock channelId={activeChannel.id} /> : null}

      {activeChannel.type === 'planner' && activePlannerPlan !== null ? (
        <PlanDock
          plan={activePlannerPlan}
          detail={activePlannerPlanDetail}
          rosterMap={rosterMap}
          streamContainerRef={messageListRef}
          onOpenReview={() => {
            void useReviewStore
              .getState()
              .openReview(
                activePlannerPlan.id,
                activePlannerPlan.workspaceId,
                activePlannerPlan.plannerChannelId,
                { maximize: true },
              );
          }}
          onOpenSubtask={(subId) => openSubtaskDrawer(subId)}
          onJumpToDelivery={() => {
            const cardEl = messageListRef.current?.querySelector<HTMLElement>(
              '.delivery-card, .delivery-receipt',
            );
            cardEl?.scrollIntoView({ block: 'start' });
          }}
          onJumpToTop={scrollToTop}
        />
      ) : null}

      <UnifiedComposer
        channel={activeChannel}
        branchLabel={vocab.branchBadgeLabel}
        activeRole={activeRole}
        rosterAgents={rosterAgents}
        members={members}
        skills={skills}
        driversModels={driversModels}
        draft={activeChannelDraft}
        hasActiveRun={hasActiveChannelRun}
        queueKnowledge={resolveChannelQueueKnowledge(
          {
            queuedCountByChannel,
            queuedItemsByChannel,
            pendingSubmissionByChannelId,
            pendingQueueRequestsByChannelId,
            queueUnknownAfterReconnectByChannelId,
          },
          activeChannel.id,
        )}
        queuedCount={queuedCount}
        submitting={activeComposerSubmitting}
        aborting={activeComposerAborting}
        composerError={activeComposerError}
        composerNotice={activeComposerNotice}
        composerRef={composerRef}
        onChangeDraft={handleChangeChannelDraft}
        onUpdateChannel={(patch) => updateChannel(activeChannel.id, patch).then(() => undefined)}
        onOpenSettings={(section, opts) => {
          rememberNavigationOrigin();
          openSettings(section, opts);
        }}
        onSendMessage={handleSendRegular}
        onQueue={handleQueueMessage}
        onSteer={handleSteerMessage}
        onAbort={handleAbortRun}
      />

      <SubtaskDetailDrawer
        open={subtaskDrawerId !== null}
        subtaskId={subtaskDrawerId}
        planId={activePlannerPlan?.id ?? null}
        focusIntent={subtaskDrawerFocusIntent}
        focusNonce={subtaskDrawerFocusNonce}
        onClose={() => openSubtaskDrawer(null)}
      />

      {activeChannel.type === 'group' ? (
        <RoomMembersModal
          open={membersModalOpen}
          onClose={() => setMembersModalOpen(false)}
          channelId={activeChannel.id}
          channelTitle={activeChannel.title}
        />
      ) : null}
    </main>
  );
}
