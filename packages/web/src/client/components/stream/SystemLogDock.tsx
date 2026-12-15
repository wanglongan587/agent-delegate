// M0 系统日志停靠面板（07-FINAL-DESIGN S2 / §8.2 #14 / §11.1 #11）。
// 停靠 = 占据布局流，绝不遮挡输入框；内部事件只在这里出现。
// M4（07 §4 S2）：关键词搜索 + 类型过滤 + 「复制全部」（真写剪贴板）+ 如实计数 + 空态说明。
import { Copy, ScrollText, X } from 'lucide-react';
import { type ReactElement, useMemo, useState } from 'react';
import { INTERNAL_KIND_LABELS, type InternalTextKind } from '../../lib/internal-text.js';
import { useAppStore } from '../../stores/app-store.js';
import { useSystemLogStore, type SystemLogEntry } from '../../stores/system-log-store.js';

const EMPTY_LOG_ENTRIES: readonly SystemLogEntry[] = [];

export interface SystemLogDockProps {
  readonly channelId: string;
}

function formatClock(iso: string): string {
  const d = new Date(iso);
  if (Number.isNaN(d.getTime())) {
    return '--:--:--';
  }
  const pad = (n: number): string => String(n).padStart(2, '0');
  return `${pad(d.getHours())}:${pad(d.getMinutes())}:${pad(d.getSeconds())}`;
}

async function copyText(text: string): Promise<boolean> {
  try {
    if (typeof navigator !== 'undefined' && navigator.clipboard?.writeText) {
      await navigator.clipboard.writeText(text);
      return true;
    }
  } catch {
    // fall through to legacy path
  }
  try {
    const ta = document.createElement('textarea');
    ta.value = text;
    ta.style.position = 'fixed';
    ta.style.opacity = '0';
    document.body.appendChild(ta);
    ta.select();
    const ok = document.execCommand('copy');
    document.body.removeChild(ta);
    return ok;
  } catch {
    return false;
  }
}

export function SystemLogDock({ channelId }: SystemLogDockProps): ReactElement {
  const entries = useSystemLogStore((s) => s.entriesByChannel[channelId] ?? EMPTY_LOG_ENTRIES);
  const closeDock = useSystemLogStore((s) => s.closeDock);
  const pushNotification = useAppStore((s) => s.pushNotification);
  const [search, setSearch] = useState('');
  const [kindFilter, setKindFilter] = useState<'all' | InternalTextKind>('all');

  const filtered = useMemo(() => {
    const needle = search.trim().toLowerCase();
    return entries.filter((e) => {
      if (kindFilter !== 'all' && e.kind !== kindFilter) {
        return false;
      }
      if (needle.length > 0 && !e.text.toLowerCase().includes(needle)) {
        return false;
      }
      return true;
    });
  }, [entries, search, kindFilter]);

  const isFiltered = search.trim().length > 0 || kindFilter !== 'all';

  async function handleCopyAll(): Promise<void> {
    const text = filtered
      .map((e) => `[${formatClock(e.createdAt)}] ${INTERNAL_KIND_LABELS[e.kind]} ${e.text}`)
      .join('\n');
    const ok = await copyText(text);
    if (ok) {
      pushNotification(
        'success',
        isFiltered ? '已复制当前筛选结果' : '已复制系统日志',
        `共 ${filtered.length} 条内部事件已写入剪贴板。`,
      );
    } else {
      pushNotification('error', '复制失败', '当前环境不允许写入剪贴板。');
    }
  }

  return (
    <section id="system-log-dock" className="system-log-dock" aria-label="系统日志停靠面板">
      <div className="system-log-head">
        <span className="row-sm shrink-0">
          <ScrollText size={14} strokeWidth={1.5} aria-hidden="true" />
          <strong>系统日志</strong>
        </span>
        <input
          type="search"
          className="system-log-search"
          placeholder="搜索内部事件…"
          aria-label="搜索系统日志"
          value={search}
          onChange={(ev) => setSearch(ev.target.value)}
        />
        <select
          className="select select-compact"
          aria-label="按类型过滤系统日志"
          value={kindFilter}
          onChange={(ev) => setKindFilter(ev.target.value as 'all' | InternalTextKind)}
        >
          <option value="all">全部类型</option>
          {(Object.keys(INTERNAL_KIND_LABELS) as InternalTextKind[]).map((kind) => (
            <option key={kind} value={kind}>
              {INTERNAL_KIND_LABELS[kind]}
            </option>
          ))}
        </select>
        <span id="system-log-count" className="muted text-xs shrink-0">
          {isFiltered ? `显示 ${filtered.length} / 共 ${entries.length} 条` : `共 ${entries.length} 条`}
        </span>
        <button
          type="button"
          id="btn-system-log-copy"
          className="btn btn--ghost btn--sm"
          onClick={() => void handleCopyAll()}
        >
          <Copy size={13} strokeWidth={1.5} aria-hidden="true" />
          <span>{isFiltered ? `复制当前 ${filtered.length} 条` : '复制全部'}</span>
        </button>
        <button
          type="button"
          className="btn btn--ghost btn--icon"
          aria-label="关闭系统日志"
          title="关闭系统日志"
          onClick={closeDock}
        >
          <X size={14} strokeWidth={1.5} />
        </button>
      </div>
      <div className="system-log-body scroller">
        {filtered.length === 0 ? (
          <div className="system-log-empty">
            <p className="system-log-empty-title">
              {isFiltered ? '没有匹配的内部事件' : '这个线程还没有内部事件'}
            </p>
            <p className="muted">
              这里会出现守护进程内部事件：唤醒、工具回执、计划回执、路由标记与原始 JSON。它们不会进入对话流。
            </p>
            {isFiltered ? (
              <button
                type="button"
                className="btn btn--sm"
                onClick={() => {
                  setSearch('');
                  setKindFilter('all');
                }}
              >
                清除筛选
              </button>
            ) : (
              <p className="muted">等 agent 跑一轮，这里就会有记录。</p>
            )}
          </div>
        ) : (
          filtered.map((entry) => (
            <div key={entry.id} className="system-log-row">
              <span className="system-log-time mono">{formatClock(entry.createdAt)}</span>
              <span className="badge shrink-0">{INTERNAL_KIND_LABELS[entry.kind]}</span>
              <span className="system-log-text">{entry.text}</span>
            </div>
          ))
        )}
      </div>
    </section>
  );
}
