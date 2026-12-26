import { ChevronRight } from 'lucide-react';
import { type ReactElement, useEffect, useRef, useState } from 'react';
import { prefersReducedMotion } from '../../shared/lib/motion.js';

export interface TurnThinkingHeaderProps {
  readonly turnKey?: string | number;
  readonly isRunning?: boolean;
  readonly hasToolCalls?: boolean;
  readonly thinkingText?: string | null;
  readonly startedAt?: string | number;
  readonly durationMs?: number;
  readonly defaultOpen?: boolean;
}

function parseExplicitTimestamp(startedAt?: string | number): number | null {
  if (typeof startedAt === 'number' && Number.isFinite(startedAt)) {
    return startedAt;
  }
  if (typeof startedAt === 'string' && startedAt.trim().length > 0) {
    const parsed = Date.parse(startedAt);
    if (Number.isFinite(parsed)) {
      return parsed;
    }
  }
  return null;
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
  const [bodyMounted, setBodyMounted] = useState(defaultOpen);
  const fallbackStartTsRef = useRef<{ readonly key: string | number | undefined; readonly ts: number }>({
    key: turnKey,
    ts: parseExplicitTimestamp(startedAt) ?? Date.now(),
  });
  if (fallbackStartTsRef.current.key !== turnKey) {
    fallbackStartTsRef.current = {
      key: turnKey,
      ts: parseExplicitTimestamp(startedAt) ?? Date.now(),
    };
  }
  const [elapsedMs, setElapsedMs] = useState<number>(() =>
    durationMs !== undefined
      ? durationMs
      : Math.max(0, Date.now() - (parseExplicitTimestamp(startedAt) ?? fallbackStartTsRef.current.ts)),
  );

  useEffect(() => {
    setOpen(defaultOpen);
    setBodyMounted(defaultOpen);
  }, [turnKey, defaultOpen]);

  useEffect(() => {
    if (open) {
      setBodyMounted(true);
      return;
    }
    if (!bodyMounted) {
      return;
    }
    if (prefersReducedMotion()) {
      setBodyMounted(false);
      return;
    }
    const timer = setTimeout(() => setBodyMounted(false), 190);
    return () => {
      clearTimeout(timer);
    };
  }, [open, bodyMounted]);

  useEffect(() => {
    if (!isRunning) {
      if (durationMs !== undefined) {
        setElapsedMs(durationMs);
      }
      return;
    }
    const startTs = parseExplicitTimestamp(startedAt) ?? fallbackStartTsRef.current.ts;
    setElapsedMs(Math.max(0, Date.now() - startTs));
    const timer = setInterval(() => {
      setElapsedMs(Math.max(0, Date.now() - startTs));
    }, 1000);
    return () => {
      clearInterval(timer);
    };
  }, [isRunning, startedAt, turnKey]);

  useEffect(() => {
    if (!isRunning && durationMs !== undefined) {
      setElapsedMs(durationMs);
    }
  }, [isRunning, durationMs]);

  const trimmedThinking = thinkingText?.trim() ?? '';
  const hasThinking = trimmedThinking.length > 0;
  const resolvedDurationMs = durationMs !== undefined ? durationMs : elapsedMs;

  if (!isRunning && !hasThinking && !(resolvedDurationMs >= 1000 && hasToolCalls)) {
    return null;
  }

  const formatted = formatThinkingDuration(resolvedDurationMs, isRunning);

  if (isRunning && !hasThinking) {
    return (
      <div className="turn-thinking-wrap">
        <div className="turn-thinking-header">
          <span>
            执行中 · <span className="mono tabular-nums">{formatted}</span>
          </span>
        </div>
      </div>
    );
  }

  if (isRunning) {
    return (
      <div className="turn-thinking-wrap">
        <button
          type="button"
          className="turn-thinking-header"
          aria-expanded={open}
          data-open={open ? 'true' : 'false'}
          onClick={() => setOpen((v) => !v)}
        >
          <ChevronRight
            size={12}
            strokeWidth={1.6}
            className="turn-thinking-chev"
            aria-hidden="true"
          />
          <span>
            思考中 · <span className="mono tabular-nums">{formatted}</span>
          </span>
        </button>
        <div
          className="v6-fold v6-thinking-fold"
          data-open={open ? 'true' : 'false'}
          aria-hidden={!open || undefined}
          inert={!open ? true : undefined}
        >
          <div className="v6-fold-inner">
            {open || bodyMounted ? (
              <div className="turn-thinking-body">{trimmedThinking}</div>
            ) : null}
          </div>
        </div>
      </div>
    );
  }

  if (!hasThinking) {
    return (
      <div className="turn-thinking-wrap">
        <div className="turn-thinking-header">
          <span>
            用时 <span className="tabular-nums">{formatted}</span>
          </span>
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
        data-open={open ? 'true' : 'false'}
        onClick={() => setOpen((v) => !v)}
      >
        <ChevronRight
          size={12}
          strokeWidth={1.6}
          className="turn-thinking-chev"
          aria-hidden="true"
        />
        <span>
          思考过程 · 用时 <span className="tabular-nums">{formatted}</span>
        </span>
      </button>
      <div
        className="v6-fold v6-thinking-fold"
        data-open={open ? 'true' : 'false'}
        aria-hidden={!open || undefined}
        inert={!open ? true : undefined}
      >
        <div className="v6-fold-inner">
          {open || bodyMounted ? <div className="turn-thinking-body">{trimmedThinking}</div> : null}
        </div>
      </div>
    </div>
  );
}
