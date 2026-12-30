import {
  type AdapterId,
  type Channel,
  MAX_MESSAGE_ATTACHMENTS,
  type RosterAgent,
  type Workspace,
} from '@agent-delegate/contracts';
import {
  AtSign,
  ChevronDown,
  CornerDownLeft,
  Pin,
  Shuffle,
  ImagePlus,
  ListPlus,
  SlidersHorizontal,
  Sparkles,
  Users,
} from 'lucide-react';
import type { ReactElement, RefObject } from 'react';
import { adapterDisplayName } from '../../shared/lib/engine-availability.js';
import type { WorkspaceVocab } from '../../shared/lib/vocab.js';
import type { ComposerActionItem } from '../../shared/ui/ComposerShell.js';
import { PillSelect, Popover } from '../../shared/ui/index.js';

import { effortDisplayLabel } from './composer-picker-helpers.js';
import { shortModelLabel } from '../../shared/lib/composer-parser.js';
import { hasPinnedModel } from './composer-selection.js';

interface BuildComposerActionsArgs {
  readonly channel: Channel;
  readonly workspace: Workspace | null;
  readonly vocab: WorkspaceVocab;
  readonly resolvedBranchLabel: string;
  readonly contextKindPrefix: string;
  readonly boundaryChipLabel: string;
  readonly activeRole: RosterAgent | undefined;
  readonly activeAdapterId: AdapterId | null;
  readonly mentionCandidates: readonly RosterAgent[];
  readonly isAutoRoutingActive: boolean;
  readonly routingGroupPersisted: boolean;
  readonly routingMainPlanner: RosterAgent | undefined;
  readonly routingGroupRulesEnabledCount: number;
  readonly summaryEngineLabel: string;
  readonly shortModel: string | null;
  readonly effortText: string;
  readonly engineUnavailable: boolean;
  readonly rolePopOpen: boolean;
  readonly roleTriggerRef: RefObject<HTMLButtonElement | null>;
  readonly roleOpenFromKeyboardRef: RefObject<boolean>;
  readonly setRoleMenuOpen: (next: boolean | ((prev: boolean) => boolean)) => void;
  readonly onGroupMentionPointerDown: () => void;
  readonly onInsertGroupMention: (agentId: string) => void;
  readonly pendingImagesCount: number;
  readonly submitting: boolean;
  readonly onOpenImagePicker: () => void;
  readonly onInsertAutocompleteToken: (symbol: '@' | '/') => void;
  readonly hasActiveRun: boolean;
  readonly runActionsOpen: boolean;
  readonly onRunActionsOpenChange: (open: boolean) => void;
  readonly modEnterLabel: string;
  readonly canSubmitRunAction: boolean;
  readonly primaryBlockedReason: string | null;
  readonly canSteerRunAction: boolean;
  readonly steerBlockedReason: string | null;
  readonly hasPendingImages: boolean;
  readonly hasStructuredRefs: boolean;
  readonly onQueueClick: () => Promise<void>;
  readonly onSteerClick: () => Promise<void>;
}

export function buildComposerFooterAndOverflowActions({
  channel,
  workspace,
  vocab,
  resolvedBranchLabel,
  contextKindPrefix,
  boundaryChipLabel,
  activeRole,
  activeAdapterId,
  mentionCandidates,
  isAutoRoutingActive,
  routingGroupPersisted,
  routingMainPlanner,
  routingGroupRulesEnabledCount,
  summaryEngineLabel,
  shortModel,
  effortText,
  engineUnavailable,
  rolePopOpen,
  roleTriggerRef,
  roleOpenFromKeyboardRef,
  setRoleMenuOpen,
  onGroupMentionPointerDown,
  onInsertGroupMention,
  pendingImagesCount,
  submitting,
  onOpenImagePicker,
  onInsertAutocompleteToken,
  hasActiveRun,
  runActionsOpen,
  onRunActionsOpenChange,
  modEnterLabel,
  canSubmitRunAction,
  primaryBlockedReason,
  canSteerRunAction,
  steerBlockedReason,
  hasPendingImages,
  hasStructuredRefs,
  onQueueClick,
  onSteerClick,
}: BuildComposerActionsArgs): {
  readonly footerActions: readonly ComposerActionItem[];
  readonly overflowActions: readonly ComposerActionItem[];
} {
  const footerActions: ComposerActionItem[] = [];
  const overflowActions: ComposerActionItem[] = [];

  let leftContextTrigger: ReactElement | null = null;
  if (channel.type !== 'group') {
    const roleLabel = channel.recoveryHold
      ? '等待核对现场'
      : channel.pendingLead
        ? channel.pendingLead.waitingReason
          ? '交接待确认'
          : channel.pendingLead.timing === 'now'
            ? '正在接管'
            : '等待交接'
        : isAutoRoutingActive
          ? '自动派工'
          : (activeRole?.displayName ??
            (activeAdapterId !== null ? adapterDisplayName(activeAdapterId) : '选择智能体'));
    const fullRoleTitlePrefix = isAutoRoutingActive
      ? `自动派工 · ${routingMainPlanner?.displayName ?? activeRole?.displayName ?? '主规划器'} (${routingGroupRulesEnabledCount} 条规则)`
      : routingGroupPersisted && activeRole !== undefined
        ? channel.type === 'planner' &&
          channel.defaultRoleId === channel.plannerAgentId &&
          activeRole.canDelegate
          ? `主导 · ${activeRole.displayName}`
          : `直连 · ${activeRole.displayName}`
        : roleLabel;
    const fullRoleTitle = `${contextKindPrefix} · ${resolvedBranchLabel} · ${fullRoleTitlePrefix} · ${summaryEngineLabel}${shortModel ? ` · ${shortModel}` : ''}${effortText ? ` · 推理强度:${effortText}` : ''}`;
    const pinned = channel.defaultRoleId !== null || hasPinnedModel(channel);
    const pinnedEngine = channel.sessionAdapterOverride
      ? adapterDisplayName(channel.sessionAdapterOverride)
      : null;
    const pinnedModel = [
      shortModelLabel(channel.sessionModelOverride),
      channel.sessionEffortOverride ? effortDisplayLabel(channel.sessionEffortOverride) : null,
    ]
      .filter(Boolean)
      .join(' · ');
    leftContextTrigger = (
      <button
        ref={roleTriggerRef}
        type="button"
        className={`capsule-btn composer-context-trigger composer-role-trigger composer-agent-pill${engineUnavailable ? ' is-unavailable' : ''}${vocab.headInfo.isError ? ' text-danger' : ''}`}
        aria-haspopup="menu"
        aria-expanded={rolePopOpen}
        title={fullRoleTitle}
        onKeyDown={(event) => {
          if (event.nativeEvent.isComposing || event.keyCode === 229) return;
          if (event.key === 'ArrowDown' || event.key === 'ArrowUp') {
            event.preventDefault();
            roleOpenFromKeyboardRef.current = true;
            setRoleMenuOpen(true);
          }
        }}
        onClick={(event) => {
          roleOpenFromKeyboardRef.current = event.detail === 0;
          setRoleMenuOpen((p) => !p);
        }}
      >
        {pinned ? (
          <Pin size={15} aria-label="已固定" />
        ) : isAutoRoutingActive ? (
          <Shuffle size={15} aria-hidden="true" />
        ) : null}
        <span className="visually-hidden">
          <span className="composer-context-branch">{resolvedBranchLabel}</span>
        </span>
        {channel.isolationMode === 'worktree' ? (
          <span className="composer-env-worktree">工作树 ·</span>
        ) : null}
        <span className="capsule-role-label">{roleLabel}</span>
        {pinnedEngine || pinnedModel ? (
          <span className="capsule-engine-override-label">
            ·{' '}
            {pinnedEngine && pinnedModel ? (
              <span className="capsule-engine-prefix">{pinnedEngine} · </span>
            ) : null}
            {pinnedModel || pinnedEngine}
          </span>
        ) : null}
        {engineUnavailable ? (
          <span className="composer-agent-pill__alert-dot" aria-hidden="true" />
        ) : null}
        <ChevronDown
          size={13}
          strokeWidth={1.6}
          className="composer-agent-pill__chevron shrink-0"
          aria-hidden="true"
        />
      </button>
    );
  } else if (mentionCandidates.length > 0) {
    const groupMentionOptions = [
      { value: '__pick__', label: '圆桌成员', disabled: true },
      { value: '__everyone__', label: '@所有人', meta: '通知全部成员' },
      ...mentionCandidates.map((a) => ({
        value: a.id,
        label: `@${a.displayName}`,
        meta: adapterDisplayName(a.adapterId),
      })),
    ];
    leftContextTrigger = (
      <div
        className="composer-pill-wrap composer-group-mention-pill"
        title={`${workspace !== null ? `${workspace.name} · ` : ''}${resolvedBranchLabel} · ${boundaryChipLabel}`}
        onMouseDown={onGroupMentionPointerDown}
      >
        <PillSelect
          ariaLabel="群聊点名"
          value="__pick__"
          prefixIcon={<Users size={14} strokeWidth={1.6} />}
          options={groupMentionOptions}
          onChange={(picked) => {
            if (picked !== '__pick__') {
              onInsertGroupMention(picked);
            }
          }}
        />
      </div>
    );
  }

  if (leftContextTrigger !== null) {
    footerActions.push({
      id: channel.type === 'group' ? 'group-mention' : 'context-role',
      label: channel.type === 'group' ? '圆桌成员' : '分支与角色',
      priority: 'high',
      renderInline: () => leftContextTrigger,
    });
  }

  const imageLimitReached = pendingImagesCount >= MAX_MESSAGE_ATTACHMENTS;
  overflowActions.push({
    id: 'attach-image',
    label: pendingImagesCount > 0 ? `添加图片 (${pendingImagesCount})` : '添加图片',
    priority: 'overflow',
    icon: <ImagePlus size={14} strokeWidth={1.5} />,
    disabled: submitting || imageLimitReached,
    title: imageLimitReached
      ? `单条消息最多附加 ${MAX_MESSAGE_ATTACHMENTS} 张图片`
      : '添加图片（支持选择文件、粘贴或拖拽）',
    ariaLabel: '添加图片',
    renderOverflow: ({ close }) => (
      <button
        type="button"
        id="btn-composer-attach-image"
        role="menuitem"
        className="ui-composer-shell__overflow-item"
        data-composer-action-id="attach-image"
        disabled={submitting || imageLimitReached}
        aria-disabled={submitting || imageLimitReached || undefined}
        title={
          imageLimitReached
            ? `单条消息最多附加 ${MAX_MESSAGE_ATTACHMENTS} 张图片`
            : '添加图片（支持选择文件、粘贴或拖拽）'
        }
        aria-label={
          pendingImagesCount > 0 ? `添加图片（已选 ${pendingImagesCount} 张）` : '添加图片'
        }
        onClick={() => {
          if (!submitting && !imageLimitReached) {
            onOpenImagePicker();
            close();
          }
        }}
      >
        <span className="ui-composer-shell__overflow-item-main">
          <span className="ui-composer-shell__action-icon" aria-hidden="true">
            <ImagePlus size={14} strokeWidth={1.5} />
          </span>
          <span className="ui-composer-shell__overflow-item-label">
            {pendingImagesCount > 0 ? `添加图片 (${pendingImagesCount})` : '添加图片'}
          </span>
        </span>
        <span className="ui-composer-shell__overflow-item-meta">
          {pendingImagesCount > 0
            ? `${pendingImagesCount}/${MAX_MESSAGE_ATTACHMENTS}`
            : '粘贴/拖拽'}
        </span>
      </button>
    ),
  });

  if (channel.type === 'group') {
    overflowActions.push({
      id: 'group-context-info',
      label: '会话上下文',
      priority: 'overflow',
      renderOverflow: () => (
        <div
          className="composer-context-summary composer-context-summary--overflow"
          data-composer-readonly="true"
          aria-label="当前圆桌上下文详情"
        >
          {workspace !== null ? (
            <div className="composer-context-summary__row">
              <span className="composer-context-summary__label">工作区</span>
              <span className="composer-context-summary__value">{workspace.name}</span>
            </div>
          ) : null}
          <div className="composer-context-summary__row">
            <span className="composer-context-summary__label">环境</span>
            <span className="composer-context-summary__value">{resolvedBranchLabel}</span>
          </div>
          <div className="composer-context-summary__row">
            <span className="composer-context-summary__label">边界</span>
            <span className="composer-context-summary__value">{boundaryChipLabel}</span>
          </div>
        </div>
      ),
    });
  }

  overflowActions.push(
    {
      id: 'trigger-skill',
      label: '插入技能',
      meta: '/',
      icon: <Sparkles size={14} strokeWidth={1.5} />,
      disabled: submitting,
      title: '插入技能命令 (/)',
      ariaLabel: '插入技能命令',
      onSelect: () => onInsertAutocompleteToken('/'),
    },
    {
      id: 'trigger-mention',
      label: '提及成员',
      meta: '@',
      icon: <AtSign size={14} strokeWidth={1.5} />,
      disabled: submitting,
      title: '提及智能体成员 (@)',
      ariaLabel: '提及成员',
      onSelect: () => onInsertAutocompleteToken('@'),
    },
  );

  if (hasActiveRun) {
    footerActions.push({
      id: 'run-actions',
      label: '运行操作',
      priority: 'high',
      renderInline: () => (
        <Popover
          open={runActionsOpen}
          onOpenChange={onRunActionsOpenChange}
          side="top"
          align="end"
          className="composer-run-popover"
          trigger={
            <button
              type="button"
              id="btn-composer-run-actions"
              className="btn btn--sm btn--ghost composer-run-actions-btn"
              aria-haspopup="menu"
              aria-expanded={runActionsOpen}
              title={`排队（Enter）或插话（${modEnterLabel}）`}
              onClick={() => onRunActionsOpenChange(!runActionsOpen)}
            >
              <SlidersHorizontal size={14} strokeWidth={1.5} />
              <span>运行操作</span>
            </button>
          }
        >
          <div className="composer-run-menu" role="menu" aria-label="运行中操作">
            <button
              type="button"
              role="menuitem"
              className="pop-item"
              disabled={!canSubmitRunAction}
              title={
                canSubmitRunAction
                  ? '本轮结束后顺序执行 (Enter)'
                  : (primaryBlockedReason ?? '请输入指令内容或添加图片')
              }
              onClick={() => {
                void onQueueClick();
              }}
            >
              <span className="composer-run-menu__item">
                <ListPlus size={14} strokeWidth={1.5} />
                <span>
                  <span className="composer-run-menu__label">排队</span>
                  <span className="composer-run-menu__meta muted">本轮结束后执行</span>
                </span>
              </span>
              <span className="kbd">Enter</span>
            </button>
            <button
              type="button"
              role="menuitem"
              className="pop-item"
              disabled={!canSteerRunAction}
              title={
                canSteerRunAction
                  ? `立即向当前回合插话 (${modEnterLabel})`
                  : (steerBlockedReason ?? '请先输入插话内容')
              }
              onClick={() => {
                void onSteerClick();
              }}
            >
              <span className="composer-run-menu__item">
                <CornerDownLeft size={14} strokeWidth={1.5} />
                <span>
                  <span className="composer-run-menu__label">插话</span>
                  <span className="composer-run-menu__meta muted">
                    {hasPendingImages || hasStructuredRefs
                      ? '纯文本可用，当前请用排队'
                      : '立即插入当前回合'}
                  </span>
                </span>
              </span>
              <span className="kbd">{modEnterLabel}</span>
            </button>
          </div>
        </Popover>
      ),
    });
  }

  return { footerActions, overflowActions };
}
