import type { FileSearchEntry } from '@agent-delegate/contracts';
import { FileCode, FileText, Search, X } from 'lucide-react';
import { type KeyboardEvent, type ReactElement, useEffect, useMemo, useRef, useState } from 'react';
import { isMarkdownFilePath } from '../../../shared/lib/path-linkifier.js';
import { fileChangeStatusLabel } from '../../../shared/lib/status-dict.js';
import { getSharedApiClient } from '../../../shared/state/app-store.js';

interface QuickFilePickerPopoverProps {
  readonly workspaceId: string | null;
  readonly channelId: string | null;
  readonly workspaceKind: 'git' | 'folder' | 'virtual' | null;
  /** Session-referenced files (inspected/changed) shown when query is empty. */
  readonly recentFiles?: readonly string[];
  /** Inline mode renders directly in the empty-tab canvas rather than a floating popover. */
  readonly inline?: boolean;
  readonly onSelectFile: (filePath: string) => void;
  readonly onClose?: () => void;
}

export function QuickFilePickerPopover({
  workspaceId,
  channelId,
  workspaceKind,
  recentFiles = [],
  inline = false,
  onSelectFile,
  onClose,
}: QuickFilePickerPopoverProps): ReactElement {
  const [query, setQuery] = useState('');
  const [results, setResults] = useState<readonly FileSearchEntry[]>([]);
  const [loading, setLoading] = useState(false);
  const [searchError, setSearchError] = useState<string | null>(null);
  const [searchRetryNonce, setSearchRetryNonce] = useState(0);
  const [activeIndex, setActiveIndex] = useState(0);
  const inputRef = useRef<HTMLInputElement | null>(null);
  const searchSeqRef = useRef(0);

  useEffect(() => {
    inputRef.current?.focus();
  }, []);

  useEffect(() => {
    if (workspaceId === null || workspaceKind === 'virtual') {
      setResults([]);
      setLoading(false);
      setSearchError(null);
      return;
    }
    const controller = new AbortController();
    const seq = ++searchSeqRef.current;
    const timer = setTimeout(
      () => {
        if (controller.signal.aborted || searchSeqRef.current !== seq) {
          return;
        }
        setLoading(true);
        setSearchError(null);
        void getSharedApiClient()
          .searchWorkspaceFiles(
            workspaceId,
            {
              ...(channelId !== null ? { channelId } : {}),
              q: query.trim(),
              limit: 50,
            },
            { signal: controller.signal },
          )
          .then((res) => {
            if (!controller.signal.aborted && searchSeqRef.current === seq) {
              setResults(Array.isArray(res?.entries) ? res.entries : []);
              setSearchError(null);
              setActiveIndex(0);
            }
          })
          .catch((err) => {
            if (!controller.signal.aborted && searchSeqRef.current === seq) {
              setResults([]);
              setSearchError(
                err instanceof Error && err.message.trim().length > 0
                  ? err.message
                  : '文件检索失败，请重试。',
              );
            }
          })
          .finally(() => {
            if (!controller.signal.aborted && searchSeqRef.current === seq) {
              setLoading(false);
            }
          });
      },
      query.trim().length === 0 ? 0 : 120,
    );

    return () => {
      controller.abort();
      clearTimeout(timer);
    };
  }, [workspaceId, channelId, workspaceKind, query, searchRetryNonce]);

  const items = useMemo<
    readonly {
      readonly path: string;
      readonly label: string;
      readonly hint?: string;
      readonly status?: string | null;
    }[]
  >(() => {
    const trimmed = query.trim().toLowerCase();
    if (
      workspaceKind === 'virtual' ||
      (trimmed.length === 0 && results.length === 0 && recentFiles.length > 0)
    ) {
      return recentFiles
        .filter((p) => trimmed.length === 0 || p.toLowerCase().includes(trimmed))
        .slice(0, 30)
        .map((p) => {
          const idx = p.lastIndexOf('/');
          return {
            path: p,
            label: idx >= 0 ? p.slice(idx + 1) : p,
            hint: idx >= 0 ? p.slice(0, idx) : '会话文件',
          };
        });
    }

    const mapped = results.map((entry) => {
      const idx = entry.relativePath.lastIndexOf('/');
      return {
        path: entry.relativePath,
        label: entry.name,
        hint: idx >= 0 ? entry.relativePath.slice(0, idx) : '',
        status: entry.gitStatus,
      };
    });

    if (trimmed.length === 0 && recentFiles.length > 0) {
      const seen = new Set<string>();
      const combined: Array<{
        readonly path: string;
        readonly label: string;
        readonly hint?: string;
        readonly status?: string | null;
      }> = [];
      for (const recent of recentFiles.slice(0, 8)) {
        if (!seen.has(recent)) {
          seen.add(recent);
          const idx = recent.lastIndexOf('/');
          combined.push({
            path: recent,
            label: idx >= 0 ? recent.slice(idx + 1) : recent,
            hint: idx >= 0 ? `${recent.slice(0, idx)} · 最近` : '最近',
          });
        }
      }
      for (const item of mapped) {
        if (!seen.has(item.path)) {
          seen.add(item.path);
          combined.push(item);
        }
      }
      return combined.slice(0, 40);
    }

    return mapped;
  }, [query, results, recentFiles, workspaceKind]);

  function handleKeyDown(event: KeyboardEvent<HTMLInputElement>): void {
    if (event.nativeEvent.isComposing || event.keyCode === 229) {
      return;
    }
    if (event.key === 'Escape') {
      if (inline) {
        if (query.length > 0) {
          event.preventDefault();
          event.stopPropagation();
          setQuery('');
        }
        return;
      }
      event.preventDefault();
      event.stopPropagation();
      onClose?.();
      return;
    }
    if (event.key === 'ArrowDown') {
      event.preventDefault();
      setActiveIndex((prev) => (items.length > 0 ? (prev + 1) % items.length : 0));
      return;
    }
    if (event.key === 'ArrowUp') {
      event.preventDefault();
      setActiveIndex((prev) => (items.length > 0 ? (prev - 1 + items.length) % items.length : 0));
      return;
    }
    if (event.key === 'Enter' && items.length > 0) {
      event.preventDefault();
      const target = items[Math.min(activeIndex, items.length - 1)];
      if (target !== undefined) {
        onSelectFile(target.path);
      }
    }
  }

  return (
    <div
      className={inline ? 'quick-open-inline' : 'quick-open-popover'}
      role={inline ? 'region' : 'dialog'}
      aria-label="快速打开文件"
    >
      <div className="quick-open-input-row">
        <Search size={14} strokeWidth={1.5} className="muted shrink-0" aria-hidden="true" />
        <input
          ref={inputRef}
          type="text"
          className="quick-open-input"
          placeholder="搜索并打开工作区文件…"
          aria-label="搜索工作区文件"
          value={query}
          onChange={(ev) => setQuery(ev.target.value)}
          onKeyDown={handleKeyDown}
        />
        {query.length > 0 ? (
          <button
            type="button"
            className="wb-icon-btn"
            aria-label="清空搜索"
            onClick={() => {
              setQuery('');
              inputRef.current?.focus();
            }}
          >
            <X size={13} strokeWidth={1.5} />
          </button>
        ) : null}
        {!inline && onClose !== undefined ? (
          <button
            type="button"
            className="wb-icon-btn"
            aria-label="关闭快速打开弹窗"
            onClick={onClose}
          >
            <X size={13} strokeWidth={1.5} />
          </button>
        ) : null}
      </div>

      <div className="quick-open-list scroller" role="listbox" aria-label="匹配文件列表">
        {loading && items.length === 0 ? (
          <div className="quick-open-empty">正在检索文件…</div>
        ) : searchError !== null && items.length === 0 ? (
          <div className="quick-open-empty" role="alert">
            <div>{searchError}</div>
            <button
              type="button"
              className="btn btn--ghost btn--sm"
              onClick={() => setSearchRetryNonce((n) => n + 1)}
            >
              重试
            </button>
          </div>
        ) : items.length === 0 ? (
          <div className="quick-open-empty">
            {query.trim().length > 0
              ? '没有匹配的文件：换个关键词，或清空搜索框看全部。'
              : '这里会出现可以打开的文件；现在没有：可从右侧文件树浏览。'}
          </div>
        ) : (
          items.map((item, idx) => {
            const isSelected = idx === activeIndex;
            const isMd = isMarkdownFilePath(item.path);
            return (
              <button
                key={item.path}
                type="button"
                role="option"
                aria-selected={isSelected}
                className={`quick-open-item${isSelected ? ' is-active' : ''}`}
                onMouseEnter={() => setActiveIndex(idx)}
                onClick={() => onSelectFile(item.path)}
              >
                <span className="quick-open-item-left">
                  {isMd ? (
                    <FileText size={14} strokeWidth={1.5} className="shrink-0 muted" />
                  ) : (
                    <FileCode size={14} strokeWidth={1.5} className="shrink-0 muted" />
                  )}
                  <span className="quick-open-item-name truncate">{item.label}</span>
                  {item.hint ? (
                    <span className="quick-open-item-dir truncate mono">{item.hint}</span>
                  ) : null}
                </span>
                {item.status ? (
                  <span
                    className={`fe-status-box fe-status--${item.status}`}
                    aria-label={fileChangeStatusLabel(item.status)}
                  >
                    {item.status === 'added' || item.status === 'untracked'
                      ? '+'
                      : item.status === 'deleted'
                        ? '-'
                        : '•'}
                  </span>
                ) : null}
              </button>
            );
          })
        )}
      </div>
    </div>
  );
}
