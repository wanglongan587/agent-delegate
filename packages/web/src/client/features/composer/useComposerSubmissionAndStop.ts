import type { Channel, UpdateChannelRequest } from '@agent-delegate/contracts';
import { type KeyboardEvent, type RefObject, useEffect, useRef, useState } from 'react';
import type { AutocompleteItem } from '../../shared/lib/composer-parser.js';
import { isElementFocusable } from '../../shared/ui/dialog-a11y.js';
import type { ChannelQueueKnowledge } from '../../stores/chat-store.js';
import {
  collectChannelStopProgress,
  type ComposerSubmitOutcome,
  formatStopProgressCopy,
  type PendingComposerImage,
  type PostStopFeedback,
  type StopProgressSnapshot,
} from './composer-stop-and-images.js';

interface FinalPayloadText {
  readonly content: string;
  readonly resolvedMentionIds: readonly string[];
  readonly resolvedSkillIds: readonly string[];
  readonly images: readonly PendingComposerImage[];
}

interface UseComposerSubmissionAndStopArgs {
  readonly channel: Channel;
  readonly hasActiveRun: boolean;
  readonly submitting: boolean;
  readonly aborting: boolean;
  readonly engineUnavailable: boolean;
  readonly hasDraftText: boolean;
  readonly hasPendingImages: boolean;
  readonly hasStructuredRefs: boolean;
  readonly resolvedQueueKnowledge: ChannelQueueKnowledge;
  readonly userEditSeqRef: RefObject<number>;
  readonly roleTriggerRef: RefObject<HTMLButtonElement | null>;
  readonly autocompleteOpen: boolean;
  readonly autocompleteItems: readonly AutocompleteItem[];
  readonly activeAutocompleteIndex: number;
  readonly triggerKey: string | null;
  readonly setActiveAutocompleteIndex: (updater: (prev: number) => number) => void;
  readonly setDismissedTriggerKey: (key: string | null) => void;
  readonly applyAutocomplete: (item: AutocompleteItem) => void;
  readonly buildFinalPayloadText: () => FinalPayloadText | null;
  readonly applyPostSubmitCleanup: (outcome: ComposerSubmitOutcome | void) => void;
  readonly onCloseRolePop: () => void;
  readonly onCloseRunActions: () => void;
  readonly onCloseAllPopovers: () => void;
  readonly onUpdateChannel: (patch: UpdateChannelRequest) => Promise<void>;
  readonly onSendMessage: (
    content: string,
    mentionedAgentIds: readonly string[],
    mentionedSkillIds: readonly string[],
    images?: readonly PendingComposerImage[],
  ) => Promise<ComposerSubmitOutcome | void>;
  readonly onQueue: (
    content: string,
    mentionedAgentIds: readonly string[],
    mentionedSkillIds: readonly string[],
    images?: readonly PendingComposerImage[],
  ) => Promise<ComposerSubmitOutcome | void>;
  readonly onSteer: (prompt: string) => Promise<ComposerSubmitOutcome | void>;
  readonly onAbort: () => Promise<boolean | void | { clearedQueueCount: number }>;
}

export function useComposerSubmissionAndStop({
  channel,
  hasActiveRun,
  submitting,
  aborting,
  engineUnavailable,
  hasDraftText,
  hasPendingImages,
  hasStructuredRefs,
  resolvedQueueKnowledge,
  userEditSeqRef,
  roleTriggerRef,
  autocompleteOpen,
  autocompleteItems,
  activeAutocompleteIndex,
  triggerKey,
  setActiveAutocompleteIndex,
  setDismissedTriggerKey,
  applyAutocomplete,
  buildFinalPayloadText,
  applyPostSubmitCleanup,
  onCloseRolePop,
  onCloseRunActions,
  onCloseAllPopovers,
  onUpdateChannel,
  onSendMessage,
  onQueue,
  onSteer,
  onAbort,
}: UseComposerSubmissionAndStopArgs) {
  const [stopConfirmOpen, setStopConfirmOpen] = useState(false);
  const [stopAttemptedInModal, setStopAttemptedInModal] = useState(false);
  const [postStopFeedback, setPostStopFeedback] = useState<PostStopFeedback | null>(null);
  const [configurationSaving, setConfigurationSaving] = useState(false);
  const [configurationError, setConfigurationError] = useState<string | null>(null);
  const [steerGuidanceError, setSteerGuidanceError] = useState<string | null>(null);

  const mountedRef = useRef(true);
  const channelIdRef = useRef(channel.id);
  channelIdRef.current = channel.id;

  useEffect(() => {
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
    };
  }, []);

  useEffect(() => {
    setStopConfirmOpen(false);
    setStopAttemptedInModal(false);
    setPostStopFeedback(null);
    setSteerGuidanceError(null);
  }, [channel.id]);

  useEffect(() => {
    if (!hasActiveRun) {
      setStopConfirmOpen(false);
      setStopAttemptedInModal(false);
      setSteerGuidanceError(null);
    }
  }, [hasActiveRun]);

  useEffect(() => {
    if (stopConfirmOpen) {
      onCloseAllPopovers();
      if (triggerKey !== null) setDismissedTriggerKey(triggerKey);
    }
  }, [stopConfirmOpen, triggerKey, onCloseAllPopovers, setDismissedTriggerKey]);

  const hasSubmittableInput = hasDraftText || hasPendingImages;
  const primaryBlockedReason = engineUnavailable
    ? '当前引擎不可用，请先切换引擎'
    : submitting
      ? '正在提交上一条操作'
      : !hasSubmittableInput
        ? '请输入指令内容或添加图片'
        : null;
  const steerBlockedReason = engineUnavailable
    ? '当前引擎不可用，请先切换引擎'
    : submitting
      ? '正在提交上一条操作'
      : hasPendingImages
        ? '插话仅支持纯文本，当前包含图片附件；请按 Enter 或使用「排队」发送。'
        : hasStructuredRefs
          ? '插话仅支持纯文本，当前包含 @成员 或 /技能 引用；请按 Enter 或使用「排队」发送。'
          : !hasDraftText
            ? '请先输入插话内容'
            : null;

  async function updateConfiguration(
    patch: UpdateChannelRequest,
    options?: { readonly closeAfter?: boolean },
  ): Promise<boolean> {
    if (configurationSaving) return false;
    setConfigurationSaving(true);
    setConfigurationError(null);
    try {
      await onUpdateChannel(patch);
      if (options?.closeAfter === true) {
        onCloseRolePop();
        globalThis.queueMicrotask?.(() => {
          if (isElementFocusable(roleTriggerRef.current)) roleTriggerRef.current.focus();
        });
      }
      return true;
    } catch (error) {
      setConfigurationError(error instanceof Error ? error.message : '会话配置保存失败，请重试。');
      return false;
    } finally {
      setConfigurationSaving(false);
    }
  }

  async function submitPrimaryOrQueue(forceQueue: boolean): Promise<void> {
    if (primaryBlockedReason !== null) return;
    const payload = buildFinalPayloadText();
    if (payload === null) return;
    setSteerGuidanceError(null);
    setPostStopFeedback(null);
    if (forceQueue) onCloseRunActions();
    const submitChannelId = channel.id;
    const submitEditSeq = userEditSeqRef.current;
    try {
      const fn = forceQueue || hasActiveRun ? onQueue : onSendMessage;
      const outcome = await fn(
        payload.content,
        payload.resolvedMentionIds,
        payload.resolvedSkillIds,
        payload.images.length > 0 ? payload.images : undefined,
      );
      if (
        mountedRef.current &&
        channelIdRef.current === submitChannelId &&
        userEditSeqRef.current === submitEditSeq
      ) {
        applyPostSubmitCleanup(outcome);
      }
    } catch {
      // Preserve draft, previews & references on failure
    }
  }

  async function handleSteerSubmit(): Promise<void> {
    if (submitting || engineUnavailable) return;
    if (!hasActiveRun) {
      await submitPrimaryOrQueue(false);
      return;
    }
    if (steerBlockedReason !== null) {
      if (hasPendingImages || hasStructuredRefs) setSteerGuidanceError(steerBlockedReason);
      onCloseRunActions();
      return;
    }
    const payload = buildFinalPayloadText();
    if (
      payload === null ||
      payload.images.length > 0 ||
      payload.resolvedMentionIds.length > 0 ||
      payload.resolvedSkillIds.length > 0
    ) {
      return;
    }
    setSteerGuidanceError(null);
    setPostStopFeedback(null);
    onCloseRunActions();
    const submitChannelId = channel.id;
    const submitEditSeq = userEditSeqRef.current;
    try {
      const outcome = await onSteer(payload.content);
      if (
        mountedRef.current &&
        channelIdRef.current === submitChannelId &&
        userEditSeqRef.current === submitEditSeq
      ) {
        applyPostSubmitCleanup(outcome);
      }
    } catch {
      // Preserve draft & references on failure
    }
  }

  async function executeStopAbort(): Promise<boolean> {
    const stopChannelId = channel.id;
    const stopWorkspaceId = channel.workspaceId;
    const queueBeforeStop = resolvedQueueKnowledge;
    const preStopProgress = collectChannelStopProgress(stopChannelId, stopWorkspaceId);
    try {
      const result = await onAbort();
      if (result === false) return false;
      if (mountedRef.current && channelIdRef.current === stopChannelId) {
        const postProgress = collectChannelStopProgress(stopChannelId, stopWorkspaceId);
        const mergedSnapshot: StopProgressSnapshot = {
          toolCallCount: Math.max(preStopProgress.toolCallCount, postProgress.toolCallCount),
          inspectedFiles: Array.from(
            new Set([...preStopProgress.inspectedFiles, ...postProgress.inspectedFiles]),
          ),
          editedFiles: Array.from(
            new Set([...preStopProgress.editedFiles, ...postProgress.editedFiles]),
          ),
          hasTextOutput: preStopProgress.hasTextOutput || postProgress.hasTextOutput,
        };
        const clearedQueueCount =
          typeof result === 'object' ? result.clearedQueueCount : undefined;
        const queueSummary =
          clearedQueueCount !== undefined
            ? clearedQueueCount > 0
              ? `已清空 ${clearedQueueCount} 条待发消息`
              : '当前无待发排队消息'
            : queueBeforeStop.kind === 'known_count'
              ? `已请求清空 ${queueBeforeStop.count} 条待发消息`
              : queueBeforeStop.kind === 'unknown'
                ? '待发队列已按服务端状态一并中止清空'
                : '当前无待发排队消息';
        setPostStopFeedback({
          queueSummary,
          progressSummary: formatStopProgressCopy(mergedSnapshot, 'post'),
        });
      }
      return true;
    } catch {
      return false;
    }
  }

  function handleStopButtonClick(): void {
    if (aborting) return;
    onCloseAllPopovers();
    if (resolvedQueueKnowledge.kind !== 'known_zero') {
      setStopAttemptedInModal(false);
      setStopConfirmOpen(true);
      return;
    }
    void executeStopAbort();
  }

  async function handleConfirmStop(): Promise<void> {
    if (aborting) return;
    setStopAttemptedInModal(true);
    const ok = await executeStopAbort();
    if (ok && mountedRef.current) {
      setStopConfirmOpen(false);
      setStopAttemptedInModal(false);
    }
  }

  function handleKeyDown(event: KeyboardEvent<HTMLTextAreaElement>): void {
    if (event.nativeEvent.isComposing || event.keyCode === 229 || event.key === 'Process') {
      return;
    }
    const hasMod = event.ctrlKey || event.metaKey;
    const hasPlainEnterModifiers = !hasMod && !event.shiftKey && !event.altKey;
    const hasModEnterOnly = hasMod && !event.shiftKey && !event.altKey;

    if (autocompleteOpen) {
      if (event.key === 'ArrowDown') {
        event.preventDefault();
        event.stopPropagation();
        setActiveAutocompleteIndex((prev) => (prev + 1) % autocompleteItems.length);
        return;
      }
      if (event.key === 'ArrowUp') {
        event.preventDefault();
        event.stopPropagation();
        setActiveAutocompleteIndex(
          (prev) => (prev - 1 + autocompleteItems.length) % autocompleteItems.length,
        );
        return;
      }
      if (
        (event.key === 'Enter' && hasPlainEnterModifiers) ||
        (event.key === 'Tab' && !hasMod && !event.altKey)
      ) {
        event.preventDefault();
        event.stopPropagation();
        const picked = autocompleteItems[activeAutocompleteIndex];
        if (picked !== undefined) applyAutocomplete(picked);
        return;
      }
      if (event.key === 'Enter' && (hasMod || event.altKey)) {
        event.preventDefault();
        event.stopPropagation();
        return;
      }
      if (event.key === 'Escape') {
        event.preventDefault();
        event.stopPropagation();
        if (triggerKey !== null) setDismissedTriggerKey(triggerKey);
        return;
      }
    }

    if (event.key === 'Enter' && hasModEnterOnly) {
      event.preventDefault();
      void handleSteerSubmit();
      return;
    }
    if (event.key === 'Enter' && hasPlainEnterModifiers) {
      event.preventDefault();
      void submitPrimaryOrQueue(false);
    }
  }

  return {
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
  };
}
