// M0 / Wave B8 系统日志停靠面板（07-FINAL-DESIGN S2 / §8.2 #14 / §11.1 #11）。
// 停靠 = 占据布局流，绝不遮挡输入框；内部事件只在这里出现。
// M4 / B8（07 §4 S2）：关键词搜索（含事件类型/标签）+ 类型过滤 + 「复制全部」（空结果禁用、真写剪贴板后才提示）+ 如实计数 + A6 同源 +N −M 统计 + 空态说明。
import { Copy, ScrollText, X } from 'lucide-react';
import { type ReactElement, useMemo, useState } from 'react';
import { INTERNAL_KIND_LABELS, type InternalTextKind } from '../../../shared/lib/internal-text.js';
import { computeRawDiffTotals } from '../../../shared/lib/merge-gate.js';
import { resolveChannelPlan } from '../../../shared/lib/plan-selector.js';
import { makeScopedDiffKey, useAppStore } from '../../../shared/state/app-store.js';
import { useChatStore } from '../model/chat-store.js';
import { usePlanStore } from '../../plan-dag/model.js';
import { useReviewStore } from '../../diff-review/model.js';
import {
  mergeSystemLogEntries,
  resolveTruthfulPlanStats,
  useSystemLogStore,
  type SystemLogDiffStats,
  type SystemLogEntry,
} from '../model/system-log-store.js';

const EMPTY_LOG_ENTRIES: readonly SystemLogEntry[] = [];

interface SystemLogDockProps {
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
  const textEntries = useSystemLogStore((s) => s.entriesByChannel[channelId] ?? EMPTY_LOG_ENTRIES);
  const domainEntries = useSystemLogStore(
    (s) => s.domainEntriesByChannel[channelId] ?? EMPTY_LOG_ENTRIES,
  );
  const closeDock = useSystemLogStore((s) => s.closeDock);
  const pushNotification = useAppStore((s) => s.pushNotification);
  const selectedWorkspaceId = useAppStore((s) => s.selectedWorkspaceId);
  const scopedDiffsByKey = useAppStore((s) => s.scopedDiffsByKey);
  const scopedDiffFullByKey = useAppStore((s) => s.scopedDiffFullByKey);
  const scopedDiffStatsByKey = useAppStore((s) => s.scopedDiffStatsByKey);
  const channelsByWorkspace = useChatStore((s) => s.channelsByWorkspace);
  const plansByWorkspace = usePlanStore((s) => s.plansByWorkspace);
  const planDetailsById = usePlanStore((s) => s.planDetailsById);
  const deliveryReceiptsByPlanId = usePlanStore((s) => s.deliveryReceiptsByPlanId);
  const planDiffsByKey = usePlanStore((s) => s.planDiffsByKey);
  const planDiffStatsByKey = usePlanStore((s) => s.planDiffStatsByKey);
  const reviewPlanId = useReviewStore((s) => s.planId);
  const reviewDiff = useReviewStore((s) => s.diff);
  const reviewDecisions = useReviewStore((s) => s.decisions);
  const reviewDelivery = useReviewStore((s) => s.delivery);

  const [search, setSearch] = useState('');
  const [kindFilter, setKindFilter] = useState<'all' | InternalTextKind>('all');

  const entries = useMemo(
    () => mergeSystemLogEntries(textEntries, domainEntries),
    [textEntries, domainEntries],
  );

  const channelDiffStats = useMemo<SystemLogDiffStats | null>(() => {
    let channelWsId = selectedWorkspaceId;
    for (const [wsId, list] of Object.entries(channelsByWorkspace)) {
      if (list.some((c) => c.id === channelId)) {
        channelWsId = wsId;
        break;
      }
    }
    const resolved = resolveChannelPlan({
      workspaceId: channelWsId,
      channelId,
      channelsByWorkspace,
      plansByWorkspace,
      planDetailsById,
    });
    if (resolved.planId !== null) {
      const planStats = resolveTruthfulPlanStats(resolved.planId);
      if (planStats !== null) {
        return planStats;
      }
      if (resolved.workspaceId !== null) {
        const planKey = makeScopedDiffKey(resolved.workspaceId, 'all_plan', channelId, {
          planId: resolved.planId,
        });
        const cachedPlan =
          scopedDiffFullByKey[planKey] ??
          scopedDiffsByKey[planKey] ??
          scopedDiffStatsByKey[planKey];
        if (cachedPlan !== undefined && Array.isArray(cachedPlan.files)) {
          const raw = computeRawDiffTotals(cachedPlan.files);
          return { add: raw.add, del: raw.del };
        }
      }
    }
    if (channelWsId !== null) {
      const chKey = makeScopedDiffKey(channelWsId, 'working_tree', channelId);
      const cachedCh =
        scopedDiffFullByKey[chKey] ?? scopedDiffsByKey[chKey] ?? scopedDiffStatsByKey[chKey];
      if (cachedCh !== undefined && Array.isArray(cachedCh.files)) {
        const raw = computeRawDiffTotals(cachedCh.files);
        return { add: raw.add, del: raw.del };
      }
    }
    return null;
  }, [
    channelId,
    channelsByWorkspace,
    deliveryReceiptsByPlanId,
    planDetailsById,
    planDiffStatsByKey,
    planDiffsByKey,
    plansByWorkspace,
    reviewDecisions,
    reviewDelivery,
    reviewDiff,
    reviewPlanId,
    scopedDiffFullByKey,
    scopedDiffStatsByKey,
    scopedDiffsByKey,
    selectedWorkspaceId,
  ]);

  const filtered = useMemo(() => {
    const needle = search.trim().toLowerCase();
    return entries.filter((e) => {
      if (kindFilter !== 'all' && e.kind !== kindFilter) {
        return false;
      }
      if (needle.length > 0) {
        const label = (INTERNAL_KIND_LABELS[e.kind] ?? e.kind).toLowerCase();
        const kindKey = e.kind.toLowerCase();
        const eventType = (e.eventType ?? '').toLowerCase();
        if (
          !e.text.toLowerCase().includes(needle) &&
          !label.includes(needle) &&
          !kindKey.includes(needle) &&
          !eventType.includes(needle)
        ) {
          return false;
        }
      }
      return true;
    });
  }, [entries, search, kindFilter]);

  const isFiltered = search.trim().length > 0 || kindFilter !== 'all';

  async function handleCopyAll(): Promise<void> {
    if (filtered.length === 0) {
      return;
    }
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
        {channelDiffStats !== null ? (
          <span
            id="system-log-diff-stat"
            className="badge shrink-0 mono tabular-nums"
            title={
              channelDiffStats.rawAdd !== undefined &&
              channelDiffStats.rawDel !== undefined &&
              (channelDiffStats.rawAdd !== channelDiffStats.add ||
                channelDiffStats.rawDel !== channelDiffStats.del)
                ? `原始 +${channelDiffStats.rawAdd} −${channelDiffStats.rawDel}`
                : undefined
            }
          >
            {channelDiffStats.label ? `${channelDiffStats.label} ` : ''}+{channelDiffStats.add} −
            {channelDiffStats.del}
          </span>
        ) : null}
        <span id="system-log-count" className="muted text-xs shrink-0">
          {isFiltered
            ? `显示 ${filtered.length} / 共 ${entries.length} 条`
            : `共 ${entries.length} 条`}
        </span>
        <button
          type="button"
          id="btn-system-log-copy"
          className="btn btn--ghost btn--sm"
          disabled={filtered.length === 0}
          title={filtered.length === 0 ? '没有可复制的内部事件' : undefined}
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
              这里会出现守护进程内部事件：唤醒、工具回执、计划回执、路由标记与原始
              JSON。它们不会进入对话流。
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
