import { type ReactElement, useEffect, useRef } from 'react';
import { resolveChannelQueueKnowledge, useChatStore } from '../../stores/chat-store.js';
import {
  isHtmlElementLike,
  type OverlayLayerHandle,
  registerOverlayLayer,
  restoreFocusAfterOverlayClose,
} from '../../shared/ui/dialog-a11y.js';
import { Button } from '../../shared/ui/index.js';
import type { ConfirmAction } from './inbox-desk-helpers.js';

export interface InboxConfirmDialogProps {
  readonly action: ConfirmAction | null;
  readonly onCancel: () => void;
  readonly onAccept: () => void;
}

export function InboxConfirmDialog({
  action,
  onCancel,
  onAccept,
}: InboxConfirmDialogProps): ReactElement {
  const dialogRef = useRef<HTMLDialogElement | null>(null);
  const previouslyFocusedRef = useRef<HTMLElement | null>(null);
  const layerRef = useRef<OverlayLayerHandle | null>(null);
  const onCancelRef = useRef(onCancel);
  onCancelRef.current = onCancel;

  const queuedCountByChannel = useChatStore((s) => s.queuedCountByChannel);
  const queuedItemsByChannel = useChatStore((s) => s.queuedItemsByChannel);
  const pendingSubmissionByChannelId = useChatStore((s) => s.pendingSubmissionByChannelId);
  const pendingQueueRequestsByChannelId = useChatStore((s) => s.pendingQueueRequestsByChannelId);
  const queueUnknownAfterReconnectByChannelId = useChatStore(
    (s) => s.queueUnknownAfterReconnectByChannelId,
  );

  const isOpen = action !== null;

  useEffect(() => {
    const dialog = dialogRef.current;
    if (dialog === null || typeof globalThis.document === 'undefined') {
      return;
    }
    const doc = dialog.ownerDocument ?? globalThis.document;
    if (!isOpen) {
      return;
    }

    const rawActive = doc.activeElement;
    const previouslyFocused =
      isHtmlElementLike(rawActive) &&
      rawActive !== doc.body &&
      rawActive !== doc.documentElement &&
      !dialog.contains(rawActive)
        ? rawActive
        : null;
    previouslyFocusedRef.current = previouslyFocused;

    const layer = registerOverlayLayer(doc, {
      kind: 'dialog',
      getRootElement: () => dialogRef.current,
      baseZIndex: 85,
    });
    layerRef.current = layer;

    if (!dialog.open) {
      if (typeof dialog.showModal === 'function') {
        try {
          dialog.showModal();
        } catch {
          dialog.setAttribute('open', '');
        }
      } else {
        dialog.setAttribute('open', '');
      }
    }

    dialog.querySelector<HTMLButtonElement>('[data-act="desk-confirm-cancel"]')?.focus();

    const onKeyDown = (event: KeyboardEvent): void => {
      if (event.defaultPrevented || event.isComposing || event.keyCode === 229) {
        return;
      }
      if (!layer.isTopmost()) {
        return;
      }
      if (event.key === 'Escape') {
        event.preventDefault();
        event.stopPropagation();
        event.stopImmediatePropagation();
        onCancelRef.current();
      }
    };

    const win = doc.defaultView ?? globalThis.window;
    win?.addEventListener('keydown', onKeyDown, true);

    return () => {
      win?.removeEventListener('keydown', onKeyDown, true);
      if (dialog.open) {
        if (typeof dialog.close === 'function') {
          try {
            dialog.close();
          } catch {
            dialog.removeAttribute('open');
          }
        } else {
          dialog.removeAttribute('open');
        }
      } else if (dialog.hasAttribute('open')) {
        dialog.removeAttribute('open');
      }
      layer.dispose();
      layerRef.current = null;
      const restoreTarget = previouslyFocusedRef.current;
      previouslyFocusedRef.current = null;
      restoreFocusAfterOverlayClose(doc, dialog, restoreTarget);
    };
  }, [isOpen]);

  const stopQueueKnowledge =
    action?.kind === 'stop-run'
      ? resolveChannelQueueKnowledge(
          {
            queuedCountByChannel,
            queuedItemsByChannel,
            pendingSubmissionByChannelId,
            pendingQueueRequestsByChannelId,
            queueUnknownAfterReconnectByChannelId,
          },
          action.channelId,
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
    <dialog
      ref={dialogRef}
      className="desk-confirm-dialog"
      aria-modal={isOpen ? 'true' : undefined}
      aria-labelledby="desk-confirm-title"
      onCancel={(ev) => {
        ev.preventDefault();
        ev.stopPropagation();
        onCancel();
      }}
    >
      {action !== null ? (
        <>
          <h2 id="desk-confirm-title">
            {action.kind === 'session'
              ? '允许本会话的后续同类操作？'
              : action.kind === 'cancel-plan'
                ? `取消「${action.card.title}」执行计划？`
                : `停止「${action.title}」这一轮？`}
          </h2>
          <p className="desk-confirm-desc">
            {action.kind === 'session'
              ? '本次及当前会话内与该授权范围匹配的同类操作将自动放行，不再逐次询问。会话结束后自动恢复询问，且不会扩大子任务允许路径。'
              : action.kind === 'cancel-plan'
                ? '待执行的子任务将被取消，隔离工作树将被回收。main 分支不会被改动。'
                : stopDesc}
          </p>
          <div className="desk-confirm-actions">
            <Button size="sm" data-act="desk-confirm-cancel" onClick={onCancel}>
              取消
            </Button>
            <Button
              size="sm"
              variant={action.kind === 'session' ? 'primary' : 'danger'}
              data-act="desk-confirm-accept"
              onClick={onAccept}
            >
              {action.kind === 'session'
                ? '本会话允许'
                : action.kind === 'cancel-plan'
                  ? '确认取消计划'
                  : stopAcceptLabel}
            </Button>
          </div>
        </>
      ) : null}
    </dialog>
  );
}
