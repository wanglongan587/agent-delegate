import { ChevronDown } from 'lucide-react';
import { type ReactElement, useEffect, useState } from 'react';

export interface TurnThinkingHeaderProps {
  readonly turnKey?: string | number;
  readonly isRunning?: boolean;
  readonly hasToolCalls?: boolean;
  readonly thinkingText?: string | null;
  readonly startedAt?: string | number;
  readonly durationMs?: number;
  readonly defaultOpen?: boolean;
}

function parseStartTimestamp(startedAt?: string | number): number {
  if (typeof startedAt === 'number' && Number.isFinite(startedAt)) {
    return startedAt;
  }
  if (typeof startedAt === 'string' && startedAt.trim().length > 0) {
    const parsed = Date.parse(startedAt);
    if (Number.isFinite(parsed)) {
      return parsed;
    }
  }
  return Date.now();
}

export function formatThinkingDuration(ms: number, isRunning: boolean): string {
  const safeMs = Math.max(0, ms);
  if (!isRunning && safeMs < 1000) {
    return '<1s';
  }
  const totalSec = Math.floor(safeMs / 1000);
  if (totalSec < 60) {
    return `${totalSec}s`;
  }
  const mins = Math.floor(totalSec / 60);
  const secs = totalSec % 60;
  if (mins < 60) {
    return secs === 0 ? `${mins}m` : `${mins}m ${String(secs).padStart(2, '0')}s`;
  }
  const hours = Math.floor(mins / 60);
  const remMins = mins % 60;
  return remMins === 0 ? `${hours}h` : `${hours}h ${remMins}m`;
}

export function TurnThinkingHeader({
  turnKey,
  isRunning = false,
  hasToolCalls = false,
  thinkingText,
  startedAt,
  durationMs,
  defaultOpen = false,
}: TurnThinkingHeaderProps): ReactElement | null {
  const [open, setOpen] = useState(defaultOpen);
  const [elapsedMs, setElapsedMs] = useState<number>(() =>
    durationMs !== undefined ? durationMs : Math.max(0, Date.now() - parseStartTimestamp(startedAt)),
  );

  useEffect(() => {
    setOpen(defaultOpen);
  }, [turnKey, defaultOpen]);

  useEffect(() => {
    if (!isRunning) {
      if (durationMs !== undefined) {
        setElapsedMs(durationMs);
      }
      return;
    }
    const startTs = parseStartTimestamp(startedAt);
    setElapsedMs(Math.max(0, Date.now() - startTs));
    const timer = setInterval(() => {
      setElapsedMs(Math.max(0, Date.now() - startTs));
    }, 1000);
    return () => {
      clearInterval(timer);
    };
  }, [isRunning, startedAt, durationMs]);

  const trimmedThinking = thinkingText?.trim() ?? '';
  const hasThinking = trimmedThinking.length > 0;
  const resolvedDurationMs = durationMs !== undefined ? durationMs : elapsedMs;

  if (!isRunning && !hasThinking && !(resolvedDurationMs >= 1000 && hasToolCalls)) {
    return null;
  }

  const formatted = formatThinkingDuration(resolvedDurationMs, isRunning);

  if (isRunning) {
    const label = hasThinking ? `思考中 · ${formatted}` : `执行中 · ${formatted}`;
    return (
      <div className="turn-thinking-wrap">
        <button
          type="button"
          className="turn-thinking-header"
          aria-expanded={open}
          onClick={() => setOpen((v) => !v)}
        >
          <span>{label}</span>
          <ChevronDown
            size={14}
            strokeWidth={1.5}
            style={open ? undefined : { transform: 'rotate(-90deg)' }}
          />
        </button>
        {open && hasThinking ? <div className="turn-thinking-body">{trimmedThinking}</div> : null}
      </div>
    );
  }

  const completedLabel = `用时 ${formatted}`;
  if (!hasThinking) {
    return (
      <div className="turn-thinking-wrap">
        <div className="turn-thinking-header">
          <span>{completedLabel}</span>
        </div>
      </div>
    );
  }

  return (
    <div className="turn-thinking-wrap">
      <button
        type="button"
        className="turn-thinking-header"
        aria-expanded={open}
        onClick={() => setOpen((v) => !v)}
      >
        <span>{completedLabel}</span>
        <ChevronDown
          size={14}
          strokeWidth={1.5}
          style={open ? undefined : { transform: 'rotate(-90deg)' }}
        />
      </button>
      {open ? <div className="turn-thinking-body">{trimmedThinking}</div> : null}
    </div>
  );
}
