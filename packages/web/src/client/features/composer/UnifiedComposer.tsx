import type {
  AdapterId,
  Channel,
  ChannelMember,
  DriversModelsResponse,
  ReasoningEffort,
  RosterAgent,
  Skill,
  UpdateChannelRequest,
} from '@agent-delegate/contracts';
import { Plus } from 'lucide-react';
import {
  type ReactElement,
  type RefObject,
  useCallback,
  useEffect,
  useId,
  useMemo,
  useRef,
  useState,
} from 'react';
import { defaultEffortsForAdapter, shortModelLabel } from '../../shared/lib/composer-parser.js';
import {
  adapterDisplayName,
  defaultModelForEngine,
  getEngineAvailability,
  selectAvailableEngine,
} from '../../shared/lib/engine-availability.js';
import { formatModShortcut } from '../../shared/lib/platform.js';
import { getVocab } from '../../shared/lib/vocab.js';
import { useAppStore } from '../../shared/state/app-store.js';
import type { QueuedMessageItem, SettingsSection } from '../../shared/state/types.js';
import { ComposerShell } from '../../shared/ui/index.js';
import { type ChannelQueueKnowledge, useChatStore } from '../thread-stream/model.js';
import { QuickRoleDrawer } from '../roster-library/index.js';
import { ComposerAgentModelPopover } from './ComposerAgentModelPopover.js';
import { ComposerBannerStack, hasComposerBannerContent } from './ComposerBannerStack.js';
import { buildComposerFooterAndOverflowActions } from './ComposerFooterControls.js';
import {
  ComposerAutocompleteListbox,
  ComposerInlineAttachments,
  ComposerPrimaryCta,
  ComposerStopConfirmModal,
  ComposerTopStrips,
} from './ComposerModalsAndAutocomplete.js';
import { type SubmitMessage, useComposerSelection } from './composer-selection.js';
import { TaskPicker } from './TaskPicker.js';
import { ComposerSelectionTags } from './ComposerSelectionTags.js';
import { effortDisplayLabel } from './composer-picker-helpers.js';
import {
  collectChannelStopProgress,
  type ComposerSubmitOutcome,
  formatStopProgressCopy,
  IMAGE_FILE_ACCEPT,
} from './composer-stop-and-images.js';
import { useComposerMentionsAndImages } from './useComposerMentionsAndImages.js';
import { useComposerOverlayPlacement } from './useComposerOverlayPlacement.js';
import { useComposerSubmissionAndStop } from './useComposerSubmissionAndStop.js';

const EMPTY_QUEUED_ITEMS: readonly QueuedMessageItem[] = [];

interface UnifiedComposerProps {
  readonly channel: Channel;
  readonly branchLabel?: string;
  readonly activeRole: RosterAgent | undefined;
  readonly rosterAgents: readonly RosterAgent[];
  readonly members: readonly ChannelMember[];
  readonly skills: readonly Skill[];
  readonly driversModels: DriversModelsResponse | null;
  readonly draft: string;
  readonly hasActiveRun: boolean;
  readonly queueKnowledge?: ChannelQueueKnowledge;
  readonly queuedCount?: number;
  readonly queuedCountUnknown?: boolean;
  readonly submitting: boolean;
  readonly aborting?: boolean;
  readonly composerError: string | null;
  readonly composerNotice?: string | null;
  readonly composerRef: RefObject<HTMLTextAreaElement | null>;
  readonly onChangeDraft: (draft: string) => void;
  readonly onUpdateChannel: (patch: UpdateChannelRequest) => Promise<void>;
  readonly onOpenSettings: (
    section: SettingsSection,
    options?: { readonly adapterId?: AdapterId },
  ) => void;
  readonly onSendMessage: SubmitMessage;
  readonly onQueue: SubmitMessage;
  readonly onSteer: (prompt: string) => Promise<ComposerSubmitOutcome | void>;
  readonly onAbort: () => Promise<boolean | void | { clearedQueueCount: number }>;
}

export function UnifiedComposer({
  channel,
  branchLabel,
  activeRole,
  rosterAgents,
  members,
  skills,
  driversModels,
  draft,
  hasActiveRun,
  queueKnowledge,
  queuedCount = 0,
  queuedCountUnknown = false,
  submitting,
  aborting = false,
  composerError,
  composerNotice = null,
  composerRef,
  onChangeDraft,
  onUpdateChannel,
  onOpenSettings,
  onSendMessage,
  onQueue,
  onSteer,
  onAbort,
}: UnifiedComposerProps): ReactElement {
  const workspace = useAppStore(
    (s) => s.workspaces.find((w) => w.id === channel.workspaceId) ?? null,
  );
  const vocab = useMemo(() => getVocab(workspace), [workspace]);
  const resolvedBranchLabel = branchLabel ?? (workspace !== null ? vocab.branchBadgeLabel : 'main');
  const queuedItems = useChatStore((s) => s.queuedItemsByChannel[channel.id] ?? EMPTY_QUEUED_ITEMS);
  const pendingRoomMentionDraft = useChatStore(
    (s) => s.roomMentionDraftByChannelId[channel.id] ?? null,
  );

  const [rolePopOpen, setRolePopOpen] = useState(false);
  const [quickRoleDrawerOpen, setQuickRoleDrawerOpen] = useState(false);
  const [runActionsOpen, setRunActionsOpen] = useState(false);
  const [overflowMenuOpen, setOverflowMenuOpen] = useState(false);

  const frameRef = useRef<HTMLDivElement | null>(null);
  const roleTriggerRef = useRef<HTMLButtonElement | null>(null);
  const roleMenuRef = useRef<HTMLDivElement | null>(null);
  const autocompleteRef = useRef<HTMLDivElement | null>(null);
  const roleOpenFromKeyboardRef = useRef(false);
  const autocompleteOpenRef = useRef(false);
  const imageInputRef = useRef<HTMLInputElement | null>(null);
  const clearSteerErrorRef = useRef<() => void>(() => {});
  const imageInputId = useId();
  const autocompleteListboxId = useId();

  const closeAllPopovers = useCallback(() => {
    setRolePopOpen(false);
    setRunActionsOpen(false);
    setOverflowMenuOpen(false);
  }, []);
  const closeRolePop = useCallback(() => setRolePopOpen(false), []);
  const closeRunActions = useCallback(() => setRunActionsOpen(false), []);
  const clearSteerError = useCallback(() => clearSteerErrorRef.current(), []);

  useEffect(() => {
    closeAllPopovers();
  }, [channel.id, closeAllPopovers]);

  useEffect(() => {
    if (!hasActiveRun) setRunActionsOpen(false);
  }, [hasActiveRun]);

  const {
    enabledAgents,
    mentionCandidates,
    trigger,
    triggerKey,
    autocompleteItems,
    autocompleteOpen,
    activeAutocompleteIndex,
    setActiveAutocompleteIndex,
    setDismissedTriggerKey,
    pendingImages,
    imageErrors,
    dragOver,
    userEditSeqRef,
    hasStructuredRefs,
    resolvedMentionPreviewAgent,
    syncSelectionFromTextarea,
    applyAutocomplete,
    insertAutocompleteToken,
    insertGroupMention,
    handleRemovePendingImage,
    handleImageInputChange,
    handleComposerPaste,
    handleDragEnter,
    handleDragOver,
    handleDragLeave,
    handleDrop,
    buildFinalPayloadText,
    applyPostSubmitCleanup,
  } = useComposerMentionsAndImages({
    channel,
    draft,
    rosterAgents,
    members,
    skills,
    pendingRoomMentionDraft,
    composerRef,
    onChangeDraft,
    onClearSteerError: clearSteerError,
    onClosePopovers: closeAllPopovers,
  });

  autocompleteOpenRef.current = autocompleteOpen;

  useEffect(() => {
    if (autocompleteOpen) closeAllPopovers();
  }, [autocompleteOpen, closeAllPopovers]);

  const overlayPlacement = useComposerOverlayPlacement({
    frameRef,
    autocompleteRef,
    roleMenuRef,
    roleTriggerRef,
    composerRef,
    roleOpenFromKeyboardRef,
    autocompleteOpenRef,
    autocompleteOpen,
    autocompleteCount: autocompleteItems.length,
    rolePopOpen,
    isGroupChannel: channel.type === 'group',
    onCloseRolePop: closeRolePop,
  });

  const resolvedQueueKnowledge: ChannelQueueKnowledge = useMemo(() => {
    if (queueKnowledge !== undefined) return queueKnowledge;
    if (queuedCountUnknown) {
      return {
        kind: 'unknown',
        reason: 'missing',
        ...(queuedCount > 0 ? { minCount: queuedCount } : {}),
      };
    }
    return queuedCount > 0 ? { kind: 'known_count', count: queuedCount } : { kind: 'known_zero' };
  }, [queueKnowledge, queuedCount, queuedCountUnknown]);

  const { choice, changeChoice, submitWithChoice } = useComposerSelection(channel.id, () => {
    closeRolePop();
    composerRef.current?.focus();
  });
  const activeRoutingGroupByScope = useAppStore((s) => s.activeRoutingGroupByScope);
  const openRoutingStudio = useAppStore((s) => s.openRoutingStudio);
  const rawRoutingEntry =
    (workspace !== null ? activeRoutingGroupByScope[workspace.id] : undefined) ??
    activeRoutingGroupByScope['__global__'] ??
    null;
  const activeRoutingEntry =
    rawRoutingEntry !== null &&
    rawRoutingEntry.group !== undefined &&
    Array.isArray(rawRoutingEntry.group.rules)
      ? rawRoutingEntry
      : null;
  const routingGroupPersisted = activeRoutingEntry?.persisted === true;
  const routingGroupRulesEnabledCount =
    activeRoutingEntry?.group.rules.filter((r) => r.enabled).length ?? 0;
  const isAutoRoutingActive =
    routingGroupPersisted && channel.type === 'planner' && channel.defaultRoleId === null;
  const selectedRole = enabledAgents.find((a) => a.id === choice.role) ?? activeRole;
  const baseAdapter = choice.role
    ? (selectedRole?.adapterId ?? null)
    : isAutoRoutingActive
      ? null
      : (channel.sessionAdapterOverride ?? selectedRole?.adapterId ?? null);
  const activeAdapterId = choice.model?.adapterId ?? baseAdapter;
  const activeEngineProbe = useMemo(() => {
    if (activeAdapterId === null || !driversModels) return undefined;
    return driversModels.engines.find((e) => e.adapterId === activeAdapterId);
  }, [activeAdapterId, driversModels]);
  const activeAvailability =
    activeEngineProbe !== undefined ? getEngineAvailability(activeEngineProbe) : null;
  const allEnginesUnavailable =
    driversModels !== null &&
    driversModels.engines.length > 0 &&
    driversModels.engines.every((e) => !getEngineAvailability(e).usable);
  const engineUnavailable =
    (activeAvailability !== null && !activeAvailability.usable) || allEnginesUnavailable;
  const recoveryEngine =
    engineUnavailable && driversModels !== null
      ? selectAvailableEngine(driversModels.engines, activeAdapterId)
      : null;

  const supportedEfforts: readonly ReasoningEffort[] = useMemo(() => {
    if (activeEngineProbe !== undefined) return activeEngineProbe.supportedEfforts;
    if (activeRole !== undefined && activeAdapterId !== null) {
      return defaultEffortsForAdapter(activeAdapterId);
    }
    return ['low', 'medium', 'high'];
  }, [activeEngineProbe, activeRole, activeAdapterId]);

  const {
    stopConfirmOpen,
    setStopConfirmOpen,
    stopAttemptedInModal,
    setStopAttemptedInModal,
    postStopFeedback,
    setPostStopFeedback,
    configurationSaving,
    configurationError,
    steerGuidanceError,
    setSteerGuidanceError,
    hasSubmittableInput,
    primaryBlockedReason,
    steerBlockedReason,
    updateConfiguration,
    submitPrimaryOrQueue,
    handleSteerSubmit,
    handleStopButtonClick,
    handleConfirmStop,
    handleKeyDown,
  } = useComposerSubmissionAndStop({
    channel,
    hasActiveRun,
    submitting,
    aborting,
    engineUnavailable,
    hasDraftText: draft.trim().length > 0,
    hasPendingImages: pendingImages.length > 0,
    hasStructuredRefs,
    resolvedQueueKnowledge,
    userEditSeqRef,
    autocompleteOpen,
    autocompleteItems,
    activeAutocompleteIndex,
    triggerKey,
    setActiveAutocompleteIndex,
    setDismissedTriggerKey,
    applyAutocomplete,
    buildFinalPayloadText,
    applyPostSubmitCleanup,
    onCloseRunActions: closeRunActions,
    onCloseAllPopovers: closeAllPopovers,
    onUpdateChannel,
    onSendMessage: submitWithChoice(onSendMessage),
    onQueue: submitWithChoice(onQueue),
    onSteer,
    onAbort,
  });
  clearSteerErrorRef.current = () => setSteerGuidanceError(null);

  const setRoleMenuOpen = useCallback(
    (next: boolean | ((prev: boolean) => boolean)): void => {
      setRolePopOpen((prev) => {
        const resolved = typeof next === 'function' ? next(prev) : next;
        if (resolved) {
          setRunActionsOpen(false);
          setOverflowMenuOpen(false);
          if (triggerKey !== null) setDismissedTriggerKey(triggerKey);
        }
        return resolved;
      });
    },
    [triggerKey, setDismissedTriggerKey],
  );

  const handleRunActionsOpenChange = useCallback(
    (nextOpen: boolean): void => {
      if (nextOpen) {
        setRolePopOpen(false);
        setOverflowMenuOpen(false);
        if (triggerKey !== null) setDismissedTriggerKey(triggerKey);
      }
      setRunActionsOpen(nextOpen);
    },
    [triggerKey, setDismissedTriggerKey],
  );

  const handleOverflowOpenChange = useCallback(
    (nextOpen: boolean): void => {
      if (nextOpen) {
        setRolePopOpen(false);
        setRunActionsOpen(false);
        if (triggerKey !== null) setDismissedTriggerKey(triggerKey);
      }
      setOverflowMenuOpen(nextOpen);
    },
    [triggerKey, setDismissedTriggerKey],
  );

  useEffect(() => {
    const el = composerRef.current;
    if (el === null) return;
    const resize = () => {
      el.style.height = 'auto';
      if (el.scrollHeight > 0) el.style.height = Math.min(el.scrollHeight, 170) + 'px';
    };
    resize();
    let width = el.clientWidth;
    const observer =
      typeof ResizeObserver === 'undefined'
        ? null
        : new ResizeObserver(() => {
            if (width === el.clientWidth) return;
            width = el.clientWidth;
            resize();
          });
    observer?.observe(el);
    return () => observer?.disconnect();
  }, [draft, channel.id, composerRef]);

  const routingMainPlanner = useMemo(() => {
    if (!activeRoutingEntry) return undefined;
    return rosterAgents.find(
      (a) => a.enabled && a.id === activeRoutingEntry.group.mainPlannerRoleId,
    );
  }, [activeRoutingEntry, rosterAgents]);

  const effectiveModel =
    choice.model?.id ??
    channel.sessionModelOverride ??
    (selectedRole !== undefined && selectedRole.adapterId === activeAdapterId
      ? selectedRole.model
      : defaultModelForEngine(activeEngineProbe));
  const effectiveEffort =
    choice.effort ??
    (choice.model ? null : channel.sessionEffortOverride) ??
    (selectedRole !== undefined && selectedRole.adapterId === activeAdapterId
      ? selectedRole.reasoningEffort
      : (activeEngineProbe?.defaultEffort ?? null));
  const shortModel = shortModelLabel(effectiveModel);
  const modEnterLabel = formatModShortcut('Enter');
  const contextKindPrefix =
    channel.isolationMode === 'worktree'
      ? '工作树'
      : vocab.isVirtual
        ? '自由空间'
        : vocab.isFolder
          ? '本地目录'
          : '工作区';
  const effortText = effortDisplayLabel(effectiveEffort);
  const boundaryChipLabel =
    channel.type === 'group'
      ? vocab.isVirtual
        ? '纯讨论 · 无文件工具'
        : '群聊只读 · 禁改文件'
      : vocab.isVirtual
        ? '纯对话 · 无本地目录'
        : vocab.isFolder
          ? '本地目录 · 变更可对比'
          : channel.isolationMode === 'worktree'
            ? '工作树隔离'
            : '当前工作区';
  const effectiveTrustMode =
    selectedRole?.defaultTrustMode ?? workspace?.defaultTrustMode ?? 'sandbox_smart';
  const summaryEngineLabel =
    activeAdapterId !== null
      ? adapterDisplayName(activeAdapterId)
      : activeRole !== undefined
        ? adapterDisplayName(activeRole.adapterId)
        : '未绑定引擎';

  const placeholder =
    channel.type === 'group'
      ? hasActiveRun
        ? `运行中：Enter 排队，${modEnterLabel} 插话…`
        : '补充观点，或提出新的问题…'
      : hasActiveRun
        ? `运行中：Enter 排队，${modEnterLabel} 插话…`
        : '描述任务，或继续追问…';

  const activeOptionId =
    autocompleteOpen &&
    activeAutocompleteIndex >= 0 &&
    activeAutocompleteIndex < autocompleteItems.length
      ? `${autocompleteListboxId}-opt-${activeAutocompleteIndex}`
      : undefined;

  const inlineOverlayStyle = {
    maxHeight: `${overlayPlacement.maxHeight}px`,
    ...(overlayPlacement.offsetX !== 0
      ? { transform: `translateX(${overlayPlacement.offsetX}px)` }
      : {}),
  };

  const autocompleteOverlay =
    autocompleteOpen && trigger !== null ? (
      <ComposerAutocompleteListbox
        autocompleteRef={autocompleteRef}
        listboxId={autocompleteListboxId}
        trigger={trigger}
        items={autocompleteItems}
        activeIndex={activeAutocompleteIndex}
        side={overlayPlacement.side}
        style={inlineOverlayStyle}
        onApply={applyAutocomplete}
      />
    ) : null;

  const roleMenuOverlay =
    rolePopOpen && channel.type !== 'group' && !autocompleteOpen ? (
      <ComposerAgentModelPopover
        menuRef={roleMenuRef}
        side={overlayPlacement.side}
        align={overlayPlacement.align}
        style={inlineOverlayStyle}
        channel={channel}
        workspace={workspace}
        contextKindPrefix={contextKindPrefix}
        resolvedBranchLabel={resolvedBranchLabel}
        isHeadError={vocab.headInfo.isError}
        headDetail={vocab.headInfo.detail}
        boundaryChipLabel={boundaryChipLabel}
        effectiveTrustMode={effectiveTrustMode}
        activeRole={selectedRole}
        enabledAgents={enabledAgents}
        activeAdapterId={activeAdapterId}
        activeEngineProbe={activeEngineProbe}
        driversModels={driversModels}
        choice={choice}
        onChange={changeChoice}
        supportedEfforts={supportedEfforts}

        configurationSaving={configurationSaving || submitting}
        configurationError={configurationError}
        onUpdateConfiguration={updateConfiguration}
        onOpenRosterSettings={() => {
          setRolePopOpen(false);
          onOpenSettings('roster');
        }}
        routingGroupPersisted={routingGroupPersisted}
        isAutoRoutingActive={isAutoRoutingActive}
        routingGroupName={activeRoutingEntry?.group.name}
        hasActiveRun={hasActiveRun}
        {...(activeRoutingEntry?.group.classifierConfig.sources
          ? {
              leaders: [
                activeRoutingEntry.group.mainPlannerRoleId,
                ...activeRoutingEntry.group.fallbackPlannerRoleIds,
              ],
            }
          : {})}
        routingMainPlanner={routingMainPlanner}
        onOpenRoutingStudio={() => {
          setRolePopOpen(false);
          openRoutingStudio();
        }}
        onOpenQuickRoleDrawer={() => {
          setRolePopOpen(false);
          setQuickRoleDrawerOpen(true);
        }}
      />
    ) : null;

  const { footerActions, overflowActions } = buildComposerFooterAndOverflowActions({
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
    onGroupMentionPointerDown: () => {
      closeAllPopovers();
      if (triggerKey !== null) setDismissedTriggerKey(triggerKey);
    },
    onInsertGroupMention: insertGroupMention,
    pendingImagesCount: pendingImages.length,
    submitting,
    onOpenImagePicker: () => imageInputRef.current?.click(),
    onInsertAutocompleteToken: insertAutocompleteToken,
    hasActiveRun,
    runActionsOpen,
    onRunActionsOpenChange: handleRunActionsOpenChange,
    modEnterLabel,
    canSubmitRunAction: primaryBlockedReason === null,
    primaryBlockedReason,
    canSteerRunAction: hasActiveRun && steerBlockedReason === null,
    steerBlockedReason,
    hasPendingImages: pendingImages.length > 0,
    hasStructuredRefs,
    onQueueClick: () => submitPrimaryOrQueue(true),
    onSteerClick: handleSteerSubmit,
  });

  const latestQueuedPreview = queuedItems[queuedItems.length - 1]?.preview;
  const hasKnownPendingUnknown =
    resolvedQueueKnowledge.kind === 'unknown' &&
    ((resolvedQueueKnowledge.minCount ?? 0) > 0 || queuedItems.length > 0);
  const queueStripText =
    resolvedQueueKnowledge.kind === 'known_count'
      ? `已排队指令 (${resolvedQueueKnowledge.count})${latestQueuedPreview ? `：${latestQueuedPreview}` : ''}`
      : resolvedQueueKnowledge.kind === 'unknown' &&
          resolvedQueueKnowledge.reason === 'pending_queue'
        ? `正在同步排队指令${resolvedQueueKnowledge.minCount ? `（已确认 ${resolvedQueueKnowledge.minCount} 条）` : ''}…`
        : resolvedQueueKnowledge.kind === 'unknown' &&
            resolvedQueueKnowledge.reason === 'reconnected'
          ? `连接已恢复，正在同步待发队列状态${resolvedQueueKnowledge.minCount ? `（断线前 ${resolvedQueueKnowledge.minCount} 条）` : ''}…`
          : hasKnownPendingUnknown
            ? `待发队列状态未确认（本地可见 ${resolvedQueueKnowledge.minCount ?? queuedItems.length} 条），停止前将确认`
            : null;

  const stopConfirmProgressCopy = stopConfirmOpen
    ? formatStopProgressCopy(collectChannelStopProgress(channel.id, channel.workspaceId), 'confirm')
    : '';
  const showComposerBanner = hasComposerBannerContent({
    composerError,
    imageErrors,
    steerGuidanceError,
    composerNotice,
    postStopFeedback,
    engineUnavailable,
    activeEngineProbe,
    allEnginesUnavailable,
  });

  return (
    <div id="composer-mount" className="composer-wrap">
      <div
        ref={frameRef}
        className={`composer-frame${dragOver ? ' is-drag-over' : ''}`}
        onDragEnter={handleDragEnter}
        onDragOver={handleDragOver}
        onDragLeave={handleDragLeave}
        onDrop={handleDrop}
      >
        {((channel.type === 'planner' && routingGroupPersisted) ||
          queuedCount > 0 ||
          queuedItems.length > 0) && (
          <TaskPicker
            legacyOnly={channel.type !== 'planner' || !routingGroupPersisted}
            key={channel.id}
            channelId={channel.id}
            workspaceId={channel.workspaceId}
            disabled={submitting || configurationSaving}
          />
        )}
        <ComposerTopStrips
          resolvedMentionPreviewAgent={choice.role ? null : resolvedMentionPreviewAgent}
          queueStripText={queueStripText}
        />
        <input
          ref={imageInputRef}
          id={imageInputId}
          type="file"
          accept={IMAGE_FILE_ACCEPT}
          multiple
          className="visually-hidden"
          aria-label="选择要发送的图片文件"
          tabIndex={-1}
          onChange={handleImageInputChange}
        />
        <ComposerShell
          banner={
            showComposerBanner ? (
              <ComposerBannerStack
                composerError={composerError}
                imageErrors={imageErrors}
                steerGuidanceError={steerGuidanceError}
                composerNotice={composerNotice}
                postStopFeedback={postStopFeedback}
                engineUnavailable={engineUnavailable}
                activeEngineProbe={activeEngineProbe}
                allEnginesUnavailable={allEnginesUnavailable}
                recoveryEngine={recoveryEngine}
                configurationSaving={configurationSaving}
                onDismissPostStopFeedback={() => setPostStopFeedback(null)}
                onUpdateConfiguration={updateConfiguration}
                onOpenSettings={onOpenSettings}
              />
            ) : undefined
          }
          autocomplete={autocompleteOverlay ?? roleMenuOverlay ?? undefined}
          draftChips={
            channel.type === 'planner' && (
              <div className="composer-turn-choices">
                <ComposerSelectionTags
                  choice={choice}
                  roster={enabledAgents}
                  busy={configurationSaving || submitting}
                  onChange={changeChoice}
                  onSave={updateConfiguration}
                  error={rolePopOpen ? null : configurationError}
                />
              </div>
            )
          }
          actions={footerActions}
          overflowActions={overflowActions}
          overflowIcon={<Plus size={16} strokeWidth={1.75} aria-hidden="true" />}
          overflowBadge={pendingImages.length > 0 ? pendingImages.length : undefined}
          overflowPosition="end"
          overflowLabel="添加"
          overflowAriaLabel="添加内容或工具"
          overflowTriggerTitle="添加图片、技能或提及"
          overflowOpen={overflowMenuOpen}
          onOverflowOpenChange={handleOverflowOpenChange}
          primaryAnchorsRight={
            <span className="composer-key-hint" data-composer-readonly="true">
              {aborting
                ? '正在停止当前运行…'
                : submitting
                  ? '正在发送…'
                  : hasActiveRun
                    ? `Enter 排队 · ${modEnterLabel} 插话`
                    : 'Enter 发送'}
            </span>
          }
          primaryAction={
            <ComposerPrimaryCta
              hasActiveRun={hasActiveRun}
              aborting={aborting}
              submitting={submitting}
              hasSubmittableInput={hasSubmittableInput}
              engineUnavailable={engineUnavailable}
              resolvedQueueKnowledge={resolvedQueueKnowledge}
              onStopClick={handleStopButtonClick}
              onSendClick={() => {
                void submitPrimaryOrQueue(false);
              }}
            />
          }
          maxPersistentActions={4}
          streaming={hasActiveRun}
          className="composer-shell-main"
        >
          <ComposerInlineAttachments
            workspace={workspace}
            isGroupChannel={channel.type === 'group'}
            resolvedBranchLabel={resolvedBranchLabel}
            boundaryChipLabel={boundaryChipLabel}
            pendingImages={pendingImages}
            submitting={submitting}
            onRemovePendingImage={handleRemovePendingImage}
          />
          <textarea
            id="composer-input"
            ref={composerRef}
            role="combobox"
            aria-label="消息输入框"
            aria-autocomplete="list"
            aria-haspopup="listbox"
            aria-expanded={autocompleteOpen}
            aria-controls={autocompleteOpen ? autocompleteListboxId : undefined}
            aria-activedescendant={activeOptionId}
            aria-multiline="true"
            className="composer-textarea"
            rows={1}
            placeholder={placeholder}
            value={draft}
            onChange={(e) => {
              userEditSeqRef.current += 1;
              setSteerGuidanceError(null);
              onChangeDraft(e.target.value);
              syncSelectionFromTextarea(e.currentTarget);
            }}
            onClick={(e) => syncSelectionFromTextarea(e.currentTarget)}
            onKeyUp={(e) => {
              if (!e.nativeEvent.isComposing && e.keyCode !== 229) {
                syncSelectionFromTextarea(e.currentTarget);
              }
            }}
            onSelect={(e) => syncSelectionFromTextarea(e.currentTarget)}
            onPaste={handleComposerPaste}
            onKeyDown={handleKeyDown}
          />
          {choice.model && baseAdapter && choice.model.adapterId !== baseAdapter && (
            <div className="composer-switch-note">
              本次用 {adapterDisplayName(choice.model.adapterId)}，可能无法沿用原上下文
            </div>
          )}
        </ComposerShell>
      </div>

      <ComposerStopConfirmModal
        open={stopConfirmOpen}
        aborting={aborting}
        resolvedQueueKnowledge={resolvedQueueKnowledge}
        progressCopy={stopConfirmProgressCopy}
        stopAttemptedInModal={stopAttemptedInModal}
        composerError={composerError}
        onCancel={() => {
          setStopConfirmOpen(false);
          setStopAttemptedInModal(false);
        }}
        onConfirm={handleConfirmStop}
      />

      <QuickRoleDrawer open={quickRoleDrawerOpen} onClose={() => setQuickRoleDrawerOpen(false)} />
    </div>
  );
}
