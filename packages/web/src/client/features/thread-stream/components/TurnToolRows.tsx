import { Check, ChevronDown, Copy, X } from 'lucide-react';
import { type ReactElement, useEffect, useRef, useState } from 'react';
import { ApiClientError } from '../../../shared/api/api-client.js';
import type { TurnToolItem } from '../../../shared/lib/turn-tool-item.js';
import { getSharedApiClient } from '../../../shared/state/app-store.js';
import {
  computeToolResultBadge,
  copyText,
  toDisplayToolPath,
  toDisplayToolSummary,
} from './turn-tool-helpers.js';

interface ShellItemRowProps {
  readonly item: TurnToolItem;
  readonly defaultCardOpen: boolean;
  readonly effectiveRoot?: string | null;
  readonly fallbackRunId?: string;
  readonly fallbackMessageId?: number;
}

export function ShellItemRow({
  item,
  defaultCardOpen,
  effectiveRoot,
  fallbackRunId,
  fallbackMessageId,
}: ShellItemRowProps): ReactElement {
  const [cardOpen, setCardOpen] = useState(defaultCardOpen);
  const [copyState, setCopyState] = useState<'idle' | 'copied' | 'failed'>('idle');
  const [fullOutput, setFullOutput] = useState<string | null>(null);
  const [loadingFull, setLoadingFull] = useState(false);
  const [evictedNotice, setEvictedNotice] = useState<string | null>(null);
  const [fetchError, setFetchError] = useState<string | null>(null);
  const copyTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);

  useEffect(() => {
    return () => {
      if (copyTimerRef.current !== null) {
        clearTimeout(copyTimerRef.current);
      }
    };
  }, []);

  useEffect(() => {
    if (item.status === 'running' || item.isError) {
      setCardOpen(true);
    }
  }, [item.status, item.isError]);

  const commandText =
    item.command !== undefined && item.command.trim().length > 0 ? item.command : item.summary;
  const displayOutput = fullOutput ?? item.outputPreview ?? '';
  const effectiveRunId = item.runId ?? fallbackRunId;
  const effectiveMessageId = item.messageId ?? fallbackMessageId;
  const badge = computeToolResultBadge(item);
  const summaryInfo = toDisplayToolSummary(commandText, 'Bash', item.toolName, effectiveRoot);

  async function handleCopyCmd(): Promise<void> {
    const ok = await copyText(commandText);
    setCopyState(ok ? 'copied' : 'failed');
    if (copyTimerRef.current !== null) {
      clearTimeout(copyTimerRef.current);
    }
    copyTimerRef.current = setTimeout(() => setCopyState('idle'), 1800);
  }

  async function handleLoadFullOutput(): Promise<void> {
    if (!effectiveRunId || loadingFull) {
      return;
    }
    setLoadingFull(true);
    setFetchError(null);
    setEvictedNotice(null);
    try {
      const res = await getSharedApiClient().getToolCallFullOutput(
        effectiveRunId,
        item.toolCallId,
        effectiveMessageId !== undefined ? { messageId: effectiveMessageId } : undefined,
      );
      setFullOutput(res.output);
    } catch (err) {
      if (err instanceof ApiClientError && (err.status === 410 || err.code === 'OUTPUT_EVICTED')) {
        setEvictedNotice('历史详细日志已过期清理，当前展示内联摘要');
      } else {
        setFetchError(err instanceof Error ? err.message : '加载完整输出失败');
      }
    } finally {
      setLoadingFull(false);
    }
  }

  return (
    <div className="stack-xs">
      <button
        type="button"
        className="turn-tool-row turn-tool-row--interactive"
        aria-expanded={cardOpen}
        onClick={() => setCardOpen((v) => !v)}
      >
        <div className="turn-tool-row-left">
          <span className="turn-tool-row-name">Bash</span>
          <span
            className={`turn-tool-row-args${summaryInfo.unavailable ? ' is-unavailable' : ''}${item.isError ? ' text-danger' : ''}`}
            data-args-unavailable={summaryInfo.unavailable ? 'true' : undefined}
            title={summaryInfo.text}
          >
            {summaryInfo.text}
          </span>
        </div>
        <span className="turn-tool-row-tail">
          <span
            className={`turn-tool-row-state shrink-0${
              badge.tone === 'ok' ? ' is-ok' : badge.tone === 'err' ? ' is-err' : ''
            }`}
          >
            {badge.label}
          </span>
          <ChevronDown
            size={12}
            strokeWidth={1.6}
            className="shrink-0 muted turn-tool-row-chev"
            style={cardOpen ? undefined : { transform: 'rotate(-90deg)' }}
            aria-hidden="true"
          />
        </span>
      </button>

      {cardOpen ? (
        <div className="codex-shell-card">
          <div className="codex-shell-card-head">
            <div className="row-sm">
              <span>Shell</span>
              {item.inputTruncated === true ? <span className="badge">参数过长已省略</span> : null}
            </div>
            <button
              type="button"
              className="md-code-card-copy"
              aria-label={
                copyState === 'copied'
                  ? '已复制命令'
                  : copyState === 'failed'
                    ? '复制失败'
                    : '复制命令'
              }
              onClick={() => {
                void handleCopyCmd();
              }}
            >
              {copyState === 'copied' ? (
                <Check size={14} strokeWidth={1.5} />
              ) : (
                <Copy size={14} strokeWidth={1.5} />
              )}
              <span>
                {copyState === 'copied' ? '已复制' : copyState === 'failed' ? '复制失败' : '复制'}
              </span>
            </button>
          </div>

          <div className="codex-shell-card-cmd">$ {commandText}</div>

          {displayOutput.length > 0 ? (
            <pre className="codex-shell-card-output">{displayOutput}</pre>
          ) : (
            <div className="codex-shell-card-empty muted">未采集到输出内容</div>
          )}

          <div className="codex-shell-card-foot">
            <div>
              {evictedNotice !== null ? (
                <span className="text-muted">{evictedNotice}</span>
              ) : fetchError !== null ? (
                <span className="text-danger">{fetchError}</span>
              ) : item.outputTruncated === true &&
                fullOutput === null &&
                effectiveRunId !== undefined ? (
                <button
                  type="button"
                  className="btn btn-ghost btn-sm"
                  disabled={loadingFull}
                  onClick={() => {
                    void handleLoadFullOutput();
                  }}
                >
                  {loadingFull ? '加载中…' : '查看完整输出'}
                </button>
              ) : null}
            </div>

            {item.status === 'running' ? (
              <span className="text-muted">执行中…</span>
            ) : item.isError ? (
              <span className="row-xs text-danger">
                <X size={14} strokeWidth={1.5} />
                <span>{badge.label.startsWith('exit ') ? badge.label : '失败'}</span>
              </span>
            ) : (
              <span className="row-xs text-success">
                <Check size={14} strokeWidth={1.5} />
                <span>{badge.label.startsWith('exit ') ? badge.label : '完成'}</span>
              </span>
            )}
          </div>
        </div>
      ) : null}
    </div>
  );
}

interface GenericToolItemRowProps {
  readonly item: TurnToolItem;
  readonly toolLabel: string;
  readonly effectiveRoot?: string | null;
  readonly fallbackRunId?: string;
  readonly fallbackMessageId?: number;
  readonly onOpenFile: (filePath: string) => void;
}

export function GenericToolItemRow({
  item,
  toolLabel,
  effectiveRoot,
  fallbackRunId,
  fallbackMessageId,
  onOpenFile,
}: GenericToolItemRowProps): ReactElement {
  const [expanded, setExpanded] = useState(false);
  const [copyState, setCopyState] = useState<'idle' | 'copied' | 'failed'>('idle');
  const [fullOutput, setFullOutput] = useState<string | null>(null);
  const [loadingFull, setLoadingFull] = useState(false);
  const [evictedNotice, setEvictedNotice] = useState<string | null>(null);
  const [fetchError, setFetchError] = useState<string | null>(null);
  const copyTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);

  useEffect(() => {
    return () => {
      if (copyTimerRef.current !== null) {
        clearTimeout(copyTimerRef.current);
      }
    };
  }, []);

  const badge = computeToolResultBadge(item);
  const paths = item.targetPaths ?? [];
  const summaryInfo = toDisplayToolSummary(item.summary, toolLabel, item.toolName, effectiveRoot);
  const effectiveRunId = item.runId ?? fallbackRunId;
  const effectiveMessageId = item.messageId ?? fallbackMessageId;
  const detailOutput = fullOutput ?? item.outputPreview ?? '';
  const hasArgs =
    item.inputPreview !== undefined ||
    item.command !== undefined ||
    paths.length > 0 ||
    !summaryInfo.unavailable;

  async function handleCopyDetail(): Promise<void> {
    const payload = detailOutput || item.inputPreview || summaryInfo.text;
    const ok = await copyText(payload);
    setCopyState(ok ? 'copied' : 'failed');
    if (copyTimerRef.current !== null) {
      clearTimeout(copyTimerRef.current);
    }
    copyTimerRef.current = setTimeout(() => setCopyState('idle'), 1800);
  }

  async function handleLoadFullOutput(): Promise<void> {
    if (!effectiveRunId || loadingFull) {
      return;
    }
    setLoadingFull(true);
    setFetchError(null);
    setEvictedNotice(null);
    try {
      const res = await getSharedApiClient().getToolCallFullOutput(
        effectiveRunId,
        item.toolCallId,
        effectiveMessageId !== undefined ? { messageId: effectiveMessageId } : undefined,
      );
      setFullOutput(res.output);
    } catch (err) {
      if (err instanceof ApiClientError && (err.status === 410 || err.code === 'OUTPUT_EVICTED')) {
        setEvictedNotice('历史详细日志已过期清理，当前展示内联摘要');
      } else {
        setFetchError(err instanceof Error ? err.message : '加载完整输出失败');
      }
    } finally {
      setLoadingFull(false);
    }
  }

  return (
    <div className="turn-tool-item-wrap">
      <div
        className="turn-tool-row turn-tool-row--interactive"
        role="button"
        tabIndex={0}
        aria-expanded={expanded}
        onClick={() => setExpanded((v) => !v)}
        onKeyDown={(ev) => {
          if (ev.key === 'Enter' || ev.key === ' ') {
            ev.preventDefault();
            setExpanded((v) => !v);
          }
        }}
      >
        <div className="turn-tool-row-left">
          <span className="turn-tool-row-name">{toolLabel}</span>
          {paths.length > 0 ? (
            <div className="row-wrap">
              {paths.map((p) => {
                const displayPath = toDisplayToolPath(p, effectiveRoot);
                return (
                  <button
                    key={p}
                    type="button"
                    className="codex-file-link turn-tool-row-file mono"
                    title={displayPath}
                    onClick={(ev) => {
                      ev.stopPropagation();
                      onOpenFile(displayPath);
                    }}
                  >
                    {displayPath}
                  </button>
                );
              })}
            </div>
          ) : (
            <span
              className={`turn-tool-row-args${summaryInfo.unavailable ? ' is-unavailable' : ''}${item.isError ? ' text-danger' : ''}`}
              data-args-unavailable={summaryInfo.unavailable ? 'true' : undefined}
              title={summaryInfo.text}
            >
              {summaryInfo.text}
            </span>
          )}
        </div>
        <span className="turn-tool-row-tail">
          {item.status === 'running' ? (
            <span className="turn-tool-row-state shrink-0">执行中…</span>
          ) : item.isError ? (
            <span className="turn-tool-row-state is-err shrink-0" aria-label="执行失败">
              {badge.label}
            </span>
          ) : (
            <span className={`turn-tool-row-state shrink-0${badge.tone === 'ok' ? ' is-ok' : ''}`}>
              {badge.label}
            </span>
          )}
          <ChevronDown
            size={12}
            strokeWidth={1.6}
            className="shrink-0 muted turn-tool-row-chev"
            style={expanded ? undefined : { transform: 'rotate(-90deg)' }}
            aria-hidden="true"
          />
        </span>
      </div>

      {expanded ? (
        <div className="turn-tool-detail" data-testid={`tool-detail-${item.toolCallId}`}>
          <div className="turn-tool-detail-meta">
            <span className="muted">参数：</span>
            {hasArgs ? (
              <span className="mono turn-tool-detail-args">
                {item.inputPreview ??
                  item.command ??
                  (paths.length > 0 ? paths.join(', ') : summaryInfo.text)}
              </span>
            ) : (
              <span className="muted">未记录原始调用参数</span>
            )}
            <button
              type="button"
              className="btn btn--ghost btn--sm turn-tool-detail-copy"
              onClick={() => {
                void handleCopyDetail();
              }}
            >
              {copyState === 'copied' ? <Check size={12} /> : <Copy size={12} />}
              <span>
                {copyState === 'copied' ? '已复制' : copyState === 'failed' ? '复制失败' : '复制'}
              </span>
            </button>
          </div>
          {detailOutput.length > 0 ? (
            <pre className="turn-tool-detail-output mono">{detailOutput}</pre>
          ) : (
            <div className="muted text-xs">未采集到输出内容</div>
          )}
          {evictedNotice !== null ? (
            <div className="muted text-xs">{evictedNotice}</div>
          ) : fetchError !== null ? (
            <div className="text-danger text-xs">{fetchError}</div>
          ) : item.outputTruncated === true &&
            fullOutput === null &&
            effectiveRunId !== undefined ? (
            <button
              type="button"
              className="btn btn-ghost btn-sm"
              disabled={loadingFull}
              onClick={() => {
                void handleLoadFullOutput();
              }}
            >
              {loadingFull ? '加载中…' : '查看完整输出'}
            </button>
          ) : null}
        </div>
      ) : null}
    </div>
  );
}
