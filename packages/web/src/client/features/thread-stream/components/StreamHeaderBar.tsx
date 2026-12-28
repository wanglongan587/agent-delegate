import type {
  Channel,
  ExecutionPlan,
  GroupRoutingReasonCode,
  Workspace,
} from '@agent-delegate/contracts';
import {
  ArrowRight,
  CheckCircle2,
  ChevronDown,
  ExternalLink,
  FileCode2,
  FileText,
  GitBranch,
  MoreHorizontal,
  PanelRight,
  SquareTerminal,
  Users,
} from 'lucide-react';
import { type ReactElement, type RefObject } from 'react';
import { isTauriDesktop, openExternalEditor } from '../../../shared/api/desktop-bridge.js';
import { formatModShortcut } from '../../../shared/lib/platform.js';
import type { NextSpeaker, RoomMemberLike } from '../../../shared/lib/room-model.js';
import type { WorkspaceVocab } from '../../../shared/lib/vocab.js';
import { useAppStore } from '../../../shared/state/app-store.js';
import { returnToNavigationOrigin } from '../../../shared/state/navigation-origin.js';
import { Button } from '../../../shared/ui/index.js';
import { PresenceMark } from '../../../shared/ui/PresenceMark.js';
import {
  HeaderAttendPill,
  HeaderReturnOriginButton,
  HeaderSearchCompactButton,
} from '../../../shared/ui/StageHeaderChrome.js';
import { useReviewStore } from '../../diff-review/model.js';
import { useWorkbenchStore } from '../../file-workbench/model.js';
import { RoomRoutingSpine } from '../../rfc-room/index.js';
import {
  CenterNarrowSplitSwitch,
  CenterSidebarToggleButton,
  isSafeHttpUrl,
} from './stream-helpers.js';

interface StreamHeaderBarProps {
  readonly activeChannel: Channel;
  readonly channelWorkspace: Workspace | null;
  readonly vocab: WorkspaceVocab;
  readonly stageHeaderActive: boolean;
  readonly channelPresence: 'attend' | 'run' | 'done';
  readonly channelStatusWord: string;
  readonly activePlannerPlan: ExecutionPlan | null;
  readonly changedFileCount: number;
  readonly totalAdditions: number;
  readonly totalDeletions: number;
  readonly channelEffectiveRoot: string | null;
  readonly headerDiffScope: 'last_turn' | 'all_plan' | 'working_tree';
  readonly diffPaneCollapsed: boolean;
  readonly setDiffPaneCollapsed: (collapsed: boolean) => void;
  readonly dockOpen: boolean;
  readonly toggleSystemLogDock: () => void;
  readonly creatingCard: boolean;
  readonly hasUserRoomMessage: boolean;
  readonly membersCount: number;
  readonly membersLoading: boolean;
  readonly groupMenuOpen: boolean;
  readonly setGroupMenuOpen: (next: boolean | ((v: boolean) => boolean)) => void;
  readonly groupMenuAnchorRef: RefObject<HTMLDivElement | null>;
  readonly groupMenuRef: RefObject<HTMLDivElement | null>;
  readonly mobileHeaderMenuOpen: boolean;
  readonly setMobileHeaderMenuOpen: (next: boolean | ((v: boolean) => boolean)) => void;
  readonly mobileHeaderMenuAnchorRef: RefObject<HTMLDivElement | null>;
  readonly mobileHeaderMenuRef: RefObject<HTMLDivElement | null>;
  readonly setMembersModalOpen: (open: boolean) => void;
  readonly inboxAttentionCount: number;
  readonly inboxRunningCount: number;
  readonly inboxLaterCount: number;
  readonly hasInboxBrief: boolean;
  readonly openTodoDrawer: (cardId: string | null) => void;
  readonly navigationOrigin: {
    readonly activeView: string;
    readonly channelId: string | null;
  } | null;
  readonly activeView: string;
  readonly selectedChannelId: string | null;
  readonly isGroupChannel: boolean;
  readonly lastRealRouting: {
    readonly speakerId: string | null;
    readonly reasonCode: GroupRoutingReasonCode;
    readonly reason: string | null;
  } | null;
  readonly nextSpeaker: NextSpeaker | null;
  readonly roomMembers: readonly RoomMemberLike[];
  readonly pickedAgentId: string | null;
  readonly pickOpen: boolean;
  readonly setPickOpen: (next: boolean | ((v: boolean) => boolean)) => void;
  readonly onPickAgent: (agentId: string) => void;
  readonly onCancelPick: () => void;
  readonly onCreateRoomCard: () => void;
  readonly onOpenAllChanges: () => void;
  readonly onSelectPlan: (planId: string) => void;
  readonly onOpenAllChangesTab: (channelId: string) => void;
  readonly onToggleWorkbench: (channelId: string) => void;
  readonly pushNotification: (
    level: 'info' | 'warning' | 'error' | 'success',
    title: string,
    message: string,
  ) => void;
}

export function StreamHeaderBar(props: StreamHeaderBarProps): ReactElement {
  const {
    activeChannel,
    channelWorkspace,
    vocab,
    stageHeaderActive,
    channelPresence,
    channelStatusWord,
    activePlannerPlan,
    changedFileCount,
    totalAdditions,
    totalDeletions,
    channelEffectiveRoot,
    headerDiffScope,
    diffPaneCollapsed,
    setDiffPaneCollapsed,
    dockOpen,
    toggleSystemLogDock,
    creatingCard,
    hasUserRoomMessage,
    membersCount,
    membersLoading,
    groupMenuOpen,
    setGroupMenuOpen,
    groupMenuAnchorRef,
    groupMenuRef,
    mobileHeaderMenuOpen,
    setMobileHeaderMenuOpen,
    mobileHeaderMenuAnchorRef,
    mobileHeaderMenuRef,
    setMembersModalOpen,
    inboxAttentionCount,
    inboxRunningCount,
    inboxLaterCount,
    hasInboxBrief,
    openTodoDrawer,
    navigationOrigin,
    activeView,
    selectedChannelId,
    isGroupChannel,
    lastRealRouting,
    nextSpeaker,
    roomMembers,
    pickedAgentId,
    pickOpen,
    setPickOpen,
    onPickAgent,
    onCancelPick,
    onCreateRoomCard,
    onOpenAllChanges,
    onSelectPlan,
    onOpenAllChangesTab,
    onToggleWorkbench,
    pushNotification,
  } = props;

  const topologySidebarOpen = useAppStore((s) => s.topologySidebarOpen);
  const hasLiveTopologyReceipt = useAppStore(
    (s) => s.latestRoutingReceiptByChannelId[activeChannel.id] !== undefined,
  );
  const openTopologySidebar = useAppStore((s) => s.openTopologySidebar);
  const closeTopologySidebar = useAppStore((s) => s.closeTopologySidebar);

  const showReadyToMergeBanner =
    activeChannel.type === 'planner' &&
    activePlannerPlan !== null &&
    (activePlannerPlan.status === 'ready_to_merge' ||
      (typeof activePlannerPlan.prUrl === 'string' && activePlannerPlan.prUrl.length > 0));

  return (
    <>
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
              <span className={`chip${channelPresence === 'attend' ? ' chip--attend' : ''}`}>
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
                onClick={onCreateRoomCard}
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
                  <span>群聊 ({membersCount})</span>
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
                      <span>群成员与默认回复 ({membersCount})</span>
                    </button>
                  </div>
                ) : null}
              </div>
            </>
          ) : (
            <>
              <button
                id="btn-toggle-topology"
                type="button"
                className={`btn btn--sm btn--ghost${topologySidebarOpen ? ' is-active' : ''}`}
                aria-label={topologySidebarOpen ? '收起委派拓扑边栏' : '打开委派拓扑边栏'}
                aria-pressed={topologySidebarOpen}
                title="右侧实时委派拓扑边栏"
                onClick={() => {
                  if (topologySidebarOpen) closeTopologySidebar();
                  else openTopologySidebar(null);
                }}
              >
                <GitBranch size={14} strokeWidth={1.6} aria-hidden="true" />
                <span>拓扑</span>
                {hasLiveTopologyReceipt && channelPresence === 'run' ? (
                  <span
                    className="status-dot status-dot--run status-dot--pulse"
                    aria-hidden="true"
                  />
                ) : null}
              </button>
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
            </>
          )}
          {activeChannel.type !== 'group' && changedFileCount > 0 ? (
            <button
              id="btn-toggle-diff"
              type="button"
              className={`btn btn--sm hide-split header-diff-btn v6-ev-toggle-btn${diffPaneCollapsed ? ' is-closed' : ''}`}
              aria-label={diffPaneCollapsed ? '打开证据台' : '收起证据台'}
              aria-pressed={!diffPaneCollapsed}
              title={
                diffPaneCollapsed
                  ? `打开证据台 (${formatModShortcut('\\')})`
                  : `收起证据台 (${formatModShortcut('\\')})`
              }
              onClick={() => {
                if (diffPaneCollapsed) {
                  if (useAppStore.getState().activeDiffScope !== headerDiffScope) {
                    useAppStore.getState().setActiveDiffScope(headerDiffScope);
                  }
                  onOpenAllChangesTab(activeChannel.id);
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
              title={
                diffPaneCollapsed
                  ? `打开证据台 (${formatModShortcut('\\')})`
                  : `收起证据台 (${formatModShortcut('\\')})`
              }
              onClick={() => onToggleWorkbench(activeChannel.id)}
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
              {inboxAttentionCount > 0 ? (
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
                {inboxAttentionCount > 0 ||
                inboxRunningCount > 0 ||
                inboxLaterCount > 0 ||
                hasInboxBrief ? (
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
                      待办与运行（待处理 {inboxAttentionCount} · 运行 {inboxRunningCount}
                      {inboxLaterCount > 0 ? ` · 稍后 ${inboxLaterCount}` : ''}）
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
                    <span>
                      {navigationOrigin.activeView === 'inbox' ? '返回收件箱' : '回原会话'}
                    </span>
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
                    <span>群成员与默认回复 ({membersCount})</span>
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
          membersLoading={membersLoading}
          members={roomMembers}
          pickedAgentId={pickedAgentId}
          pickOpen={pickOpen}
          onTogglePick={() => setPickOpen((open) => !open)}
          onPick={onPickAgent}
          onCancelPick={onCancelPick}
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
            <span>{`计划「${activePlannerPlan.title}」已关联 Pull Request`}</span>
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
              onSelectPlan(activePlannerPlan.id);
              onOpenAllChanges();
            }}
          >
            <span>前往{vocab.paneTitle}</span>
            <ArrowRight size={14} strokeWidth={1.5} />
          </Button>
        </div>
      ) : null}
    </>
  );
}
