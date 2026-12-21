import { AlertTriangle, Send } from 'lucide-react';
import { type ReactElement, useEffect, useRef, useState } from 'react';
import { resolveChannelQueueKnowledge, useChatStore } from '../../stores/chat-store.js';

/** 就地停止（破坏性操作必须说明后果，07 §5.6；按目标会话区分已知零 / 已知 N / 未知队列态，B-05）。 */
export interface StopInlineProps {
  readonly channelId: string;
  readonly onStop: (channelId: string) => Promise<void>;
}

export function StopInline({ channelId, onStop }: StopInlineProps): ReactElement {
  const inFlightRef = useRef(false);
  const [confirming, setConfirming] = useState(false);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);

  const queuedCountByChannel = useChatStore((s) => s.queuedCountByChannel);
  const queuedItemsByChannel = useChatStore((s) => s.queuedItemsByChannel);
  const pendingSubmissionByChannelId = useChatStore((s) => s.pendingSubmissionByChannelId);
  const pendingQueueRequestsByChannelId = useChatStore((s) => s.pendingQueueRequestsByChannelId);
  const queueUnknownAfterReconnectByChannelId = useChatStore(
    (s) => s.queueUnknownAfterReconnectByChannelId,
  );

  const queueKnowledge = resolveChannelQueueKnowledge(
    {
      queuedCountByChannel,
      queuedItemsByChannel,
      pendingSubmissionByChannelId,
      pendingQueueRequestsByChannelId,
      queueUnknownAfterReconnectByChannelId,
    },
    channelId,
  );

  const stopWarningCopy =
    queueKnowledge.kind === 'known_count'
      ? `停止后回合中止，并将清空当前会话的 ${queueKnowledge.count} 条待发排队消息；已产生的改动留在工作树，不会自动回滚。`
      : queueKnowledge.kind === 'unknown'
        ? queueKnowledge.reason === 'pending_queue'
          ? `当前有排队请求尚未回执${queueKnowledge.minCount ? `（已确认 ${queueKnowledge.minCount} 条）` : ''}，停止后回合中止并可能清空待发队列中的消息；已产生的改动留在工作树，不会自动回滚。`
          : queueKnowledge.reason === 'reconnected'
            ? '连接恢复后待发队列数量尚未重新同步，停止后回合中止并可能清空待发队列中的消息；已产生的改动留在工作树，不会自动回滚。'
            : '当前待发队列数量尚未确认，停止后回合中止并可能清空待发队列中的消息；已产生的改动留在工作树，不会自动回滚。'
        : '停止后回合中止；当前无待发排队消息，已产生的改动留在工作树，不会自动回滚。';

  const confirmActionLabel =
    queueKnowledge.kind === 'known_count'
      ? `停止并清空 ${queueKnowledge.count} 条待发消息`
      : queueKnowledge.kind === 'unknown'
        ? '停止并可能清空待发队列'
        : '确认停止';

  if (!confirming) {
    return (
      <button
        type="button"
        className="btn btn-sm btn-ghost"
        data-act="stop-open"
        onClick={() => {
          setError(null);
          setConfirming(true);
        }}
      >
        停止
      </button>
    );
  }

  return (
    <span className="inbox-confirm" role="alert">
      <span>{stopWarningCopy}</span>
      <button
        type="button"
        className="btn btn-sm btn-danger"
        data-act="stop-confirm"
        disabled={busy}
        onClick={() => {
          if (inFlightRef.current || busy) {
            return;
          }
          inFlightRef.current = true;
          setBusy(true);
          setError(null);
          void onStop(channelId)
            .then(() => {
              setConfirming(false);
            })
            .catch((err) => {
              setError(err instanceof Error ? err.message : '停止回合失败，请重试。');
            })
            .finally(() => {
              inFlightRef.current = false;
              setBusy(false);
            });
        }}
      >
        {busy ? '停止中…' : confirmActionLabel}
      </button>
      <button
        type="button"
        className="btn btn-sm btn-ghost"
        data-act="stop-abort"
        disabled={busy}
        onClick={() => {
          setError(null);
          setConfirming(false);
        }}
      >
        继续跑
      </button>
      {error !== null ? (
        <span className="fail-line" data-testid="stop-inline-error">
          <AlertTriangle size={13} strokeWidth={1.6} aria-hidden="true" />
          <span>{error}</span>
        </span>
      ) : null}
    </span>
  );
}

/**
 * 就地插话（07 §4 S1「无进展卡：插话」/「正在跑」条：插话）。
 * 不跳转：输入一句话直接走 POST /api/channels/:id/steer（真实契约）。
 */
export interface SteerInlineProps {
  readonly channelId: string;
  readonly onSteer: (channelId: string, prompt: string) => Promise<void>;
  readonly label?: string;
  readonly defaultOpen?: boolean;
  readonly onCancel?: () => void;
}

export function SteerInline({
  channelId,
  onSteer,
  label = '插话',
  defaultOpen = false,
  onCancel,
}: SteerInlineProps): ReactElement {
  const inFlightRef = useRef(false);
  const channelIdRef = useRef(channelId);
  const mountedRef = useRef(true);
  channelIdRef.current = channelId;
  useEffect(() => {
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
    };
  }, []);
  const [open, setOpen] = useState(defaultOpen);
  const [draft, setDraft] = useState('');
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);

  if (!open) {
    return (
      <button
        type="button"
        className="btn btn-sm btn-ghost"
        data-act="steer-open"
        onClick={() => {
          setError(null);
          setOpen(true);
        }}
      >
        {label}
      </button>
    );
  }

  return (
    <form
      className="inbox-steer"
      data-act="steer-form"
      onSubmit={(e) => {
        e.preventDefault();
        if (draft.trim().length === 0 || inFlightRef.current || busy) {
          return;
        }
        const targetChannelId = channelId;
        const submittedDraft = draft;
        inFlightRef.current = true;
        setBusy(true);
        setError(null);
        void onSteer(targetChannelId, submittedDraft)
          .then(() => {
            if (!mountedRef.current || channelIdRef.current !== targetChannelId) {
              return;
            }
            setDraft((cur) => (cur === submittedDraft ? '' : cur));
            setOpen(false);
          })
          .catch((err) => {
            if (!mountedRef.current || channelIdRef.current !== targetChannelId) {
              return;
            }
            setError(err instanceof Error ? err.message : '插话发送失败，草稿已保留，请重试。');
          })
          .finally(() => {
            inFlightRef.current = false;
            if (mountedRef.current) {
              setBusy(false);
            }
          });
      }}
    >
      <input
        className="input"
        data-act="steer-input"
        aria-label="插话内容"
        placeholder="补充指令（回合内插话或中止后带着说明续跑）"
        value={draft}
        disabled={busy}
        autoFocus
        onChange={(e) => {
          setDraft(e.target.value);
          if (error !== null) {
            setError(null);
          }
        }}
        onKeyDown={(e) => {
          if (e.key === 'Enter' && (e.nativeEvent.isComposing || e.keyCode === 229)) {
            e.preventDefault();
          } else if (e.key === 'Escape' && !e.nativeEvent.isComposing && e.keyCode !== 229) {
            e.preventDefault();
            e.stopPropagation();
            setError(null);
            setOpen(false);
            setDraft('');
            onCancel?.();
          }
        }}
      />
      <button type="submit" className="btn btn-sm btn-primary" data-act="steer-send" disabled={busy || draft.trim().length === 0}>
        <Send size={13} strokeWidth={1.6} aria-hidden="true" />
        <span>{busy ? '发送中…' : '发送'}</span>
      </button>
      <button
        type="button"
        className="btn btn-sm btn-ghost"
        data-act="steer-cancel"
        disabled={busy}
        onClick={() => {
          setError(null);
          setOpen(false);
          setDraft('');
          onCancel?.();
        }}
      >
        取消
      </button>
      {error !== null ? (
        <span className="fail-line" role="alert" data-testid="steer-inline-error">
          <AlertTriangle size={13} strokeWidth={1.6} aria-hidden="true" />
          <span>{error}</span>
        </span>
      ) : null}
    </form>
  );
}
