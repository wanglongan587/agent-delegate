import type { Channel, PermissionRequestRecord } from '@agent-delegate/contracts';
import { type MutableRefObject, type RefObject, useEffect, useRef } from 'react';
import { useAppStore } from '../../../shared/state/app-store.js';
import { consumePendingScrollRestore } from '../../../shared/state/navigation-origin.js';
import { useChatStore } from '../model/chat-store.js';
import type { SystemLogEntry } from '../model/system-log-store.js';
import { AUTO_SCROLL_THRESHOLD_PX } from './stream-helpers.js';

interface UseCenterStreamEffectsInput {
  readonly activeChannel: Channel | null;
  readonly pickedAgentId: string | null;
  readonly combinedInternalEntries: readonly SystemLogEntry[];
  readonly channelPendingPermissions: readonly PermissionRequestRecord[];
  readonly channelLiveStreamsSignature: string;
  readonly messagesLength: number;
  readonly awaitingPlanId: string | undefined;
  readonly latestRoomCardId: string | null;
  readonly targetStreamCard: {
    readonly channelId: string;
    readonly requestId: string | null;
  } | null;
  readonly messageListRef: RefObject<HTMLDivElement | null>;
  readonly permissionCardRefs: MutableRefObject<Map<string, HTMLElement>>;
  readonly seenPermissionKeysRef: MutableRefObject<Set<string>>;
  readonly suppressAutoScrollRef: MutableRefObject<boolean>;
  readonly pendingAsyncScrollRef: MutableRefObject<{
    readonly channelId: string;
    readonly scrollTop: number;
  } | null>;
  readonly isNearBottomRef: MutableRefObject<boolean>;
  readonly prevChannelIdRef: MutableRefObject<string | null>;
  readonly hasSelectedAnyChannelRef: MutableRefObject<boolean>;
  readonly autoPickedTokenRef: MutableRefObject<string | null>;
  readonly setShowScrollBottom: (show: boolean) => void;
  readonly setPickOpen: (open: boolean) => void;
  readonly setMobileHeaderMenuOpen: (open: boolean) => void;
  readonly setHighlightedPermissionId: (id: string | null) => void;
  readonly setChannelDraft: (channelId: string, draft: string) => void;
  readonly setComposerDraft: (draft: string) => void;
  readonly syncSystemLogEntries: (channelId: string, entries: readonly SystemLogEntry[]) => void;
  readonly focusInboxStreamCard: (card: null) => void;
}

export function useCenterStreamEffects(input: UseCenterStreamEffectsInput): void {
  const {
    activeChannel,
    pickedAgentId,
    combinedInternalEntries,
    channelPendingPermissions,
    channelLiveStreamsSignature,
    messagesLength,
    awaitingPlanId,
    latestRoomCardId,
    targetStreamCard,
    messageListRef,
    permissionCardRefs,
    seenPermissionKeysRef,
    suppressAutoScrollRef,
    pendingAsyncScrollRef,
    isNearBottomRef,
    prevChannelIdRef,
    hasSelectedAnyChannelRef,
    autoPickedTokenRef,
    setShowScrollBottom,
    setPickOpen,
    setMobileHeaderMenuOpen,
    setHighlightedPermissionId,
    setChannelDraft,
    setComposerDraft,
    syncSystemLogEntries,
    focusInboxStreamCard,
  } = input;

  useEffect(() => {
    const nextId = activeChannel?.id ?? null;
    const restoredScrollTop = nextId !== null ? consumePendingScrollRestore(nextId) : null;
    if (restoredScrollTop !== null && messageListRef.current !== null && nextId !== null) {
      const el = messageListRef.current;
      el.scrollTop = restoredScrollTop;
      suppressAutoScrollRef.current = true;
      const hasOverflow = el.scrollHeight > el.clientHeight;
      pendingAsyncScrollRef.current =
        !hasOverflow && restoredScrollTop > 0
          ? { channelId: nextId, scrollTop: restoredScrollTop }
          : null;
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
      if (
        !hasSelectedAnyChannelRef.current &&
        prevChannelIdRef.current === null &&
        !(nextId in storedByChannel)
      ) {
        const initialDraft = useAppStore.getState().composerDraft;
        if (initialDraft.length > 0) setChannelDraft(nextId, initialDraft);
      } else {
        setComposerDraft(storedByChannel[nextId] ?? '');
      }
      hasSelectedAnyChannelRef.current = true;
    }
    prevChannelIdRef.current = nextId;
  }, [activeChannel?.id, setChannelDraft, setComposerDraft]);

  useEffect(() => {
    setPickOpen(false);
    setMobileHeaderMenuOpen(false);
    autoPickedTokenRef.current = null;
  }, [activeChannel?.id]);

  useEffect(() => {
    if (pickedAgentId === null) autoPickedTokenRef.current = null;
  }, [pickedAgentId]);

  useEffect(() => {
    if (activeChannel !== null) {
      syncSystemLogEntries(activeChannel.id, combinedInternalEntries);
    }
  }, [activeChannel?.id, combinedInternalEntries, syncSystemLogEntries]);

  useEffect(() => {
    setHighlightedPermissionId(null);
  }, [activeChannel?.id]);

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
    if (el === null) return;
    seenPermissionKeysRef.current.add(`${activeChannel.id}:${targetReqId}`);
    suppressAutoScrollRef.current = true;
    isNearBottomRef.current = false;
    setHighlightedPermissionId(targetReqId);
    el.scrollIntoView?.({ block: 'center' });
    el.focus?.({ preventScroll: true });
    focusInboxStreamCard(null);
  }, [activeChannel?.id, channelPendingPermissions, targetStreamCard]);

  useEffect(() => {
    if (activeChannel === null) return;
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
        if (el !== null) newestUnseenEl = el;
      }
    }
    newestUnseenEl?.scrollIntoView?.({ block: 'nearest' });
  }, [activeChannel?.id, channelPendingPermissions, targetStreamCard]);

  useEffect(() => {
    const el = messageListRef.current;
    if (el === null) return;
    const pendingAsync = pendingAsyncScrollRef.current;
    if (pendingAsync !== null && activeChannel?.id === pendingAsync.channelId) {
      if (el.scrollHeight > el.clientHeight || messagesLength > 0) {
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
    if (isNearBottomRef.current) el.scrollTop = el.scrollHeight;
  }, [
    activeChannel?.id,
    messagesLength,
    channelLiveStreamsSignature,
    awaitingPlanId,
    latestRoomCardId,
  ]);

  const prevRevealedCardIdRef = useRef<string | null>(latestRoomCardId);
  useEffect(() => {
    if (latestRoomCardId !== null && latestRoomCardId !== prevRevealedCardIdRef.current) {
      prevRevealedCardIdRef.current = latestRoomCardId;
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
    prevRevealedCardIdRef.current = latestRoomCardId;
  }, [latestRoomCardId]);
}
