import { Send } from 'lucide-react';
import { type ReactElement, useState } from 'react';

/** 就地停止（破坏性操作必须说明后果，07 §5.6）。 */
export interface StopInlineProps {
  readonly channelId: string;
  readonly onStop: (channelId: string) => Promise<void>;
}

export function StopInline({ channelId, onStop }: StopInlineProps): ReactElement {
  const [confirming, setConfirming] = useState(false);
  const [busy, setBusy] = useState(false);

  if (!confirming) {
    return (
      <button type="button" className="btn btn-sm btn-ghost" data-act="stop-open" onClick={() => setConfirming(true)}>
        停止
      </button>
    );
  }

  return (
    <span className="inbox-confirm" role="alert">
      <span>停止后回合中止；已产生的改动留在工作树，不会自动回滚。</span>
      <button
        type="button"
        className="btn btn-sm btn-danger"
        data-act="stop-confirm"
        disabled={busy}
        onClick={() => {
          if (busy) {
            return;
          }
          setBusy(true);
          void onStop(channelId)
            .then(() => setConfirming(false))
            .finally(() => setBusy(false));
        }}
      >
        确认停止
      </button>
      <button type="button" className="btn btn-sm btn-ghost" data-act="stop-abort" onClick={() => setConfirming(false)}>
        继续跑
      </button>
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
}

export function SteerInline({ channelId, onSteer, label = '插话' }: SteerInlineProps): ReactElement {
  const [open, setOpen] = useState(false);
  const [draft, setDraft] = useState('');
  const [busy, setBusy] = useState(false);

  if (!open) {
    return (
      <button
        type="button"
        className="btn btn-sm btn-ghost"
        data-act="steer-open"
        onClick={() => setOpen(true)}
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
        if (draft.trim().length === 0 || busy) {
          return;
        }
        setBusy(true);
        void onSteer(channelId, draft)
          .then(() => {
            setDraft('');
            setOpen(false);
          })
          .finally(() => setBusy(false));
      }}
    >
      <input
        className="input"
        data-act="steer-input"
        aria-label="插话内容"
        placeholder="插一句话（当前回合会收到）"
        value={draft}
        autoFocus
        onChange={(e) => setDraft(e.target.value)}
      />
      <button type="submit" className="btn btn-sm btn-primary" data-act="steer-send" disabled={busy || draft.trim().length === 0}>
        <Send size={13} strokeWidth={1.6} aria-hidden="true" />
        <span>{busy ? '发送中…' : '发送'}</span>
      </button>
      <button
        type="button"
        className="btn btn-sm btn-ghost"
        data-act="steer-cancel"
        onClick={() => {
          setOpen(false);
          setDraft('');
        }}
      >
        取消
      </button>
    </form>
  );
}
