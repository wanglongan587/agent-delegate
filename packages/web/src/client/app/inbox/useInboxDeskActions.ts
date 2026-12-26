import type { PermissionDecision } from '@agent-delegate/contracts';
import { useCallback, useEffect, useRef, useState } from 'react';
import type {
  ConflictInboxCard,
  DeliveryInboxCard,
  InboxCard,
  PermissionInboxCard,
  PlanInboxCard,
} from '../../shared/lib/inbox-model.js';
import { useAppStore } from '../../shared/state/app-store.js';
import { rememberNavigationOrigin } from '../../shared/state/navigation-origin.js';
import { useChatStore } from '../../features/thread-stream/model.js';
import type { ConfirmAction, DeskQueueItem } from './inbox-desk-helpers.js';
import { isExpiredOrStaleError, useInboxStore } from './inbox-store.js';

interface UseInboxDeskActionsArgs {
  readonly visibleItems: readonly DeskQueueItem[];
  readonly activeItem: DeskQueueItem | null;
  readonly selectedId: string | null;
  readonly setSelectedId: (id: string | null) => void;
}

export function useInboxDeskActions({
  visibleItems,
  activeItem,
  selectedId,
  setSelectedId,
}: UseInboxDeskActionsArgs) {
  const pushNotification = useAppStore((s) => s.pushNotification);
  const requestGuardedAction = useAppStore((s) => s.requestGuardedAction);
  const updateChannel = useChatStore((s) => s.updateChannel);

  const resolvePermission = useInboxStore((s) => s.resolvePermission);
  const approvePlan = useInboxStore((s) => s.approvePlan);
  const cancelPlan = useInboxStore((s) => s.cancelPlan);
  const askAgentResolveConflict = useInboxStore((s) => s.askAgentResolveConflict);
  const openReview = useInboxStore((s) => s.openReview);
  const openDropDialog = useInboxStore((s) => s.openDropDialog);
  const stop = useInboxStore((s) => s.stop);
  const openThread = useInboxStore((s) => s.openThread);
  const focusStreamCard = useInboxStore((s) => s.focusStreamCard);

  const [confirmAction, setConfirmAction] = useState<ConfirmAction | null>(null);
  const [busyKeys, setBusyKeys] = useState<Readonly<Record<string, boolean>>>({});
  const [errorByCardId, setErrorByCardId] = useState<Readonly<Record<string, string>>>({});
  const [dirtyConflictByPlanId, setDirtyConflictByPlanId] = useState<
    Readonly<Record<string, boolean>>
  >({});
  const [copiedCardId, setCopiedCardId] = useState<string | null>(null);

  const inFlightByKeyRef = useRef<Map<string, number>>(new Map());
  const reqSeqRef = useRef(0);
  const activeCardIdRef = useRef<string | null>(null);
  const selectedIdRef = useRef<string | null>(null);
  const copyTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);

  activeCardIdRef.current = activeItem?.card.id ?? null;
  selectedIdRef.current = selectedId;

  useEffect(() => {
    return () => {
      if (copyTimerRef.current !== null) clearTimeout(copyTimerRef.current);
    };
  }, []);

  const beginCardRequest = useCallback((key: string): number | null => {
    if (inFlightByKeyRef.current.has(key)) return null;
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
        if (!(key in prev)) return prev;
        const next = { ...prev };
        delete next[key];
        return next;
      });
    }
  }, []);

  const clearCardError = useCallback((cardId: string): void => {
    setErrorByCardId((prev) => {
      if (!(cardId in prev)) return prev;
      const next = { ...prev };
      delete next[cardId];
      return next;
    });
  }, []);

  const setCardError = useCallback((cardId: string, message: string): void => {
    setErrorByCardId((prev) => ({ ...prev, [cardId]: message }));
  }, []);

  const advanceSelectionAfter = useCallback(
    (resolvedCardId: string) => {
      const idx = visibleItems.findIndex((item) => item.id === resolvedCardId);
      if (idx === -1) return;
      const next = visibleItems[idx + 1] ?? visibleItems[idx - 1] ?? null;
      setSelectedId(next?.id ?? null);
    },
    [visibleItems, setSelectedId],
  );

  function navigateToThread(card: InboxCard): void {
    if (card.channelId === null) return;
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
    if (seq === null) return;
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
    if (card.planId === null) return;
    const planId = card.planId;
    const seq = beginCardRequest(card.id);
    if (seq === null) return;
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
    if (card.planId === null) return;
    const seq = beginCardRequest(card.id);
    if (seq === null) return;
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
    if (seq === null) return;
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
    if (seq === null) return;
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
    if (seq === null) return;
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
    if (seq === null) return;
    try {
      await stop(channelId);
    } catch (err) {
      if (isLatestCardRequest(key, seq)) {
        pushNotification(
          'error',
          '停止回合失败',
          err instanceof Error ? err.message : '停止回合失败，请重试。',
        );
      }
    } finally {
      finishCardRequest(key, seq);
    }
  }

  async function handleCopyCommand(cardId: string, cmd: string): Promise<void> {
    try {
      if (globalThis.navigator?.clipboard?.writeText !== undefined) {
        await globalThis.navigator.clipboard.writeText(cmd);
        if (copyTimerRef.current !== null) clearTimeout(copyTimerRef.current);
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
    if (action === null) return;
    if (action.kind === 'session') {
      void runPermissionDecision(action.card, 'allow_session');
    } else if (action.kind === 'cancel-plan') {
      void runPlanCancel(action.card);
    } else if (action.kind === 'stop-run') {
      void runStopChannel(action.channelId);
    }
  }

  return {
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
  };
}
