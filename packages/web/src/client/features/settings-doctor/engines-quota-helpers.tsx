import type {
  AdapterId,
  ModelProbeEngineEntry,
  QuotaSnapshot,
  QuotaWindow,
} from '@agent-delegate/contracts';
import type { ReactElement } from 'react';
import { formatFullTimestamp, formatRelativeTime } from '../../shared/lib/format-time.js';

export function adapterMonogram(adapterId: string): string {
  switch (adapterId) {
    case 'claude-code':
    case 'claude':
      return 'CC';
    case 'codex':
      return 'CX';
    case 'opencode':
      return 'OC';
    case 'pi':
      return 'PI';
    case 'antigravity':
      return 'AG';
    default:
      return adapterId.slice(0, 2).toUpperCase();
  }
}

export function authLabel(status: ModelProbeEngineEntry['authStatus']): string {
  switch (status) {
    case 'authenticated':
      return '已登录';
    case 'unauthenticated':
      return '未登录或缺少凭证';
    case 'unknown':
      return '认证状态未知';
  }
}

export function formatCredentialSource(raw: string): string {
  const normalized = raw.replace(/\\/g, '/');
  const homeMatch = /^(?:\/Users\/[^/]+|\/home\/[^/]+|[A-Za-z]:\/Users\/[^/]+)(\/.*)$/.exec(
    normalized,
  );
  if (homeMatch !== null && homeMatch[1] !== undefined) {
    return `~${homeMatch[1]}`;
  }
  return raw;
}

function isValidQuotaSnapshot(quota: QuotaSnapshot | null | undefined): quota is QuotaSnapshot {
  return (
    quota !== null &&
    quota !== undefined &&
    quota.primary !== null &&
    typeof quota.primary.usedPercent === 'number' &&
    Number.isFinite(quota.primary.usedPercent)
  );
}

export function selectLatestValidQuota(
  adapterId: AdapterId,
  engineQuota: QuotaSnapshot | null | undefined,
  runtimeCodexQuota: QuotaSnapshot | null | undefined,
  lastValidCodexQuota: QuotaSnapshot | null,
  quotaRefreshFailed: boolean,
): { readonly quota: QuotaSnapshot | null; readonly stale: boolean } {
  const engineValid = isValidQuotaSnapshot(engineQuota) ? engineQuota : null;
  if (adapterId !== 'codex') {
    return { quota: engineValid, stale: false };
  }
  const runtimeValid = isValidQuotaSnapshot(runtimeCodexQuota) ? runtimeCodexQuota : null;

  let chosen: QuotaSnapshot | null;
  if (engineValid !== null && runtimeValid !== null) {
    const engineMs = Date.parse(engineValid.fetchedAt);
    const runtimeMs = Date.parse(runtimeValid.fetchedAt);
    if (Number.isFinite(runtimeMs) && Number.isFinite(engineMs)) {
      chosen = runtimeMs >= engineMs ? runtimeValid : engineValid;
    } else {
      chosen = runtimeValid;
    }
  } else {
    chosen = runtimeValid ?? engineValid;
  }

  if (chosen === null && quotaRefreshFailed && lastValidCodexQuota !== null) {
    return { quota: lastValidCodexQuota, stale: true };
  }
  return { quota: chosen, stale: quotaRefreshFailed && chosen !== null };
}

function formatQuotaWindowLabel(mins: number | null, fallback: string): string {
  if (mins === null || !Number.isFinite(mins) || mins <= 0) {
    return fallback;
  }
  if (mins === 300) {
    return '5 小时窗口';
  }
  if (mins === 10080) {
    return '周窗口';
  }
  if (mins % 1440 === 0) {
    return `${mins / 1440} 天窗口`;
  }
  if (mins % 60 === 0) {
    return `${mins / 60} 小时窗口`;
  }
  return `${mins} 分钟窗口`;
}

function formatQuotaResetLabel(resetsAt: string | null): string | null {
  if (resetsAt === null || resetsAt.trim().length === 0) {
    return null;
  }
  return formatRelativeTime(resetsAt);
}

function clampPercent(usedPercent: number): number {
  if (!Number.isFinite(usedPercent)) {
    return 0;
  }
  return Math.max(0, Math.min(100, Math.round(usedPercent)));
}

export function renderQuotaWindowRow(
  win: QuotaWindow,
  kind: 'primary' | 'secondary',
  fallbackLabel: string,
): ReactElement {
  const pct = clampPercent(win.usedPercent);
  const windowLabel = formatQuotaWindowLabel(win.windowDurationMins, fallbackLabel);
  const resetLabel = formatQuotaResetLabel(win.resetsAt);
  return (
    <div key={kind} className="engine-quota" data-quota={kind}>
      <div className="engine-quota__bar">
        <i style={{ width: `${pct}%` }} />
      </div>
      <div className="engine-quota__label tabular-nums">
        <span>{windowLabel}</span>
        <span className="mono">
          已用 {pct}%
          {resetLabel !== null ? (
            <span title={win.resetsAt ? formatFullTimestamp(win.resetsAt) : undefined}>
              {` · 重置 ${resetLabel}`}
            </span>
          ) : null}
        </span>
      </div>
    </div>
  );
}
