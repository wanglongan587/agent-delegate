import {
  type DiffScope,
  type PlanDiffResponse,
  PlanDiffResponseSchema,
  type ScopedDiffResponse,
  type WorkspaceKind,
  parsePlanDiffToScopedDiff,
} from '@agent-delegate/contracts';

export type FileTabMode = 'rendered' | 'source' | 'diff' | 'image';

export interface AllChangesWorkbenchTab {
  readonly id: 'all_changes';
  readonly kind: 'all_changes';
  readonly pinned: true;
}

export interface FileWorkbenchTab {
  readonly id: string;
  readonly kind: 'file';
  readonly path: string;
  readonly displayPath: string;
  readonly pinned: boolean;
  readonly mode: FileTabMode;
  readonly isExternal: boolean;
  readonly lineStart?: number;
  readonly lineEnd?: number;
  readonly column?: number;
  readonly workspaceId?: string;
  readonly channelId?: string;
  readonly subtaskId?: string;
  readonly runId?: string;
  readonly notice?: string | null;
}

export type WorkbenchTab = AllChangesWorkbenchTab | FileWorkbenchTab;

export type DiffGranularity = 'stat' | 'full';

export interface ScopedDiffKeyExtras {
  readonly planId?: string | null;
  readonly subtaskId?: string | null;
  readonly snapshotId?: string | null;
  readonly runId?: string | null;
}

export interface DiffRequestIdentity extends ScopedDiffKeyExtras {
  readonly workspaceId: string;
  readonly scope: DiffScope;
  readonly channelId?: string | null;
  readonly granularity: DiffGranularity;
}

function isObjectRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

/**
 * Pure validator for ScopedDiffResponse payloads.
 * Rejects malformed objects such as `{ files: null }` so UI shows an explicit error + retry
 * instead of silently coercing to an empty `+0/-0` state.
 */
export function isValidScopedDiffPayload(diff: unknown): diff is ScopedDiffResponse {
  if (!isObjectRecord(diff)) {
    return false;
  }
  if (typeof diff['workspaceId'] !== 'string' || diff['workspaceId'].length === 0) {
    return false;
  }
  if (typeof diff['scope'] !== 'string' || diff['scope'].length === 0) {
    return false;
  }
  if (
    typeof diff['totalAdditions'] !== 'number' ||
    !Number.isFinite(diff['totalAdditions']) ||
    typeof diff['totalDeletions'] !== 'number' ||
    !Number.isFinite(diff['totalDeletions'])
  ) {
    return false;
  }
  if (!Array.isArray(diff['files'])) {
    return false;
  }
  for (const entry of diff['files']) {
    if (!isObjectRecord(entry) || typeof entry['filePath'] !== 'string' || !Array.isArray(entry['hunks'])) {
      return false;
    }
  }
  return true;
}

export function isValidPlanDiffPayload(value: unknown): value is PlanDiffResponse {
  return PlanDiffResponseSchema.safeParse(value).success;
}

/**
 * Matches ONLY `{}` (empty stub object returned by legacy unmocked endpoints).
 * Deliberately rejects `{ files: null }` or any malformed object with keys.
 */
export function isEmptyStubObject(value: unknown): boolean {
  return isObjectRecord(value) && Object.keys(value).length === 0;
}

/**
 * Explicit compatibility adapter converting a legacy PlanDiffResponse into ScopedDiffResponse
 * using the shared canonical hunk parser so hunk keys stay consistent across workbench and review.
 */
export function adaptPlanDiffToScopedDiff(
  workspaceId: string,
  workspaceKind: WorkspaceKind,
  scope: DiffScope,
  planDiff: PlanDiffResponse,
  overrides?: {
    readonly scopeLabel?: string;
    readonly targetPath?: string | null;
    readonly targetBranch?: string | null;
  },
): ScopedDiffResponse {
  const base = parsePlanDiffToScopedDiff(workspaceId, workspaceKind, scope, planDiff);
  return {
    ...base,
    ...(overrides?.scopeLabel !== undefined ? { scopeLabel: overrides.scopeLabel } : {}),
    ...(overrides?.targetPath !== undefined ? { targetPath: overrides.targetPath } : {}),
    ...(overrides?.targetBranch !== undefined ? { targetBranch: overrides.targetBranch } : {}),
  };
}

/**
 * Storage key for scoped diff caches.
 * Backward compatible: when `extra` has no planId/subtaskId/snapshotId, returns
 * `${workspaceId}:${scope}:${channelId}`.
 */
export function makeScopedDiffCacheKey(
  workspaceId: string,
  scope: DiffScope,
  channelId: string = '',
  extra?: ScopedDiffKeyExtras,
): string {
  const base = `${workspaceId}:${scope}:${channelId}`;
  const parts = [base];
  if (extra?.planId) {
    parts.push(`plan=${extra.planId}`);
  }
  if (extra?.subtaskId) {
    parts.push(`sub=${extra.subtaskId}`);
  }
  if (extra?.snapshotId) {
    parts.push(`snap=${extra.snapshotId}`);
  }
  if (extra?.runId) {
    parts.push(`run=${extra.runId}`);
  }
  return parts.join(':');
}

/**
 * Request deduplication key separating workspace, channel, plan, subtask, scope, snapshot, run, and
 * granularity (`stat` vs `full`). Stat and full requests never coalesce or serve each other's cache.
 */
export function makeDiffInFlightKey(id: DiffRequestIdentity): string {
  return [
    id.granularity,
    id.workspaceId,
    id.scope,
    id.channelId ?? '',
    id.planId ?? '',
    id.subtaskId ?? '',
    id.snapshotId ?? '',
    id.runId ?? '',
  ].join('|');
}

const inFlightDiffRequests = new Map<string, Promise<unknown>>();

export function dedupeInFlightDiffRequest<T>(
  key: string,
  loader: () => Promise<T>,
): Promise<T> {
  const existing = inFlightDiffRequests.get(key);
  if (existing !== undefined) {
    return existing as Promise<T>;
  }
  let raw: Promise<T>;
  try {
    raw = loader();
  } catch (err) {
    return Promise.reject(err);
  }
  const promise = raw.finally(() => {
    if (inFlightDiffRequests.get(key) === promise) {
      inFlightDiffRequests.delete(key);
    }
  });
  inFlightDiffRequests.set(key, promise);
  return promise;
}

export function clearInFlightDiffRequests(): void {
  inFlightDiffRequests.clear();
}

export function sanitizeScopedDiffMap(
  map: Readonly<Record<string, ScopedDiffResponse>>,
): Record<string, ScopedDiffResponse> {
  const cleaned: Record<string, ScopedDiffResponse> = {};
  for (const [k, v] of Object.entries(map)) {
    if (isValidScopedDiffPayload(v)) {
      cleaned[k] = v;
    }
  }
  return cleaned;
}

export function formatScopeTabTitle(params: {
  readonly scope: DiffScope;
  readonly totalAdditions: number;
  readonly totalDeletions: number;
  readonly subtaskTitle?: string | null;
  readonly snapshotId?: string | null;
  readonly status?: 'ready' | 'loading' | 'error';
  readonly rawAdditions?: number;
  readonly rawDeletions?: number;
  readonly rejectedCount?: number;
  readonly planReviewBasis?: boolean;
}): { readonly label: string; readonly title: string; readonly scopeName: string } {
  const {
    scope,
    totalAdditions,
    totalDeletions,
    subtaskTitle,
    snapshotId,
    status = 'ready',
    rawAdditions,
    rawDeletions,
    rejectedCount = 0,
    planReviewBasis = false,
  } = params;
  const stat = `(+${totalAdditions} -${totalDeletions})`;
  const labelSuffix =
    status === 'error' ? ' (加载异常)' : status === 'loading' ? '' : ` ${stat}`;

  let scopeName: string;
  let baseTitle: string;
  if (subtaskTitle) {
    scopeName = '子任务变更';
    baseTitle = `子任务「${subtaskTitle}」变更`;
  } else if (snapshotId) {
    scopeName = '快照变更';
    baseTitle = `快照 ${snapshotId} 变更`;
  } else if (scope === 'all_plan') {
    scopeName = '计划变更';
    baseTitle = '计划总计变更';
  } else if (scope === 'last_turn') {
    scopeName = '本轮变更';
    baseTitle = '上一轮变更';
  } else if (scope.startsWith('role:')) {
    const roleCode = scope.slice('role:'.length);
    scopeName = `角色 ${roleCode} 变更`;
    baseTitle = `角色「${roleCode}」变更`;
  } else {
    scopeName = '全部更改';
    baseTitle = '工作区全部更改汇总';
  }

  let title: string;
  if (status === 'error') {
    title = `${baseTitle}（加载异常）`;
  } else if (status === 'loading') {
    title = `${baseTitle}（加载中）`;
  } else if (rejectedCount > 0) {
    const rawAdd = rawAdditions ?? totalAdditions;
    const rawDel = rawDeletions ?? totalDeletions;
    title = `${baseTitle} ${stat}（已排除 ${rejectedCount} 处拒绝；原始总量 +${rawAdd} -${rawDel}）`;
  } else if (planReviewBasis) {
    title = `${baseTitle} ${stat}（按当前审阅决定口径）`;
  } else {
    title = `${baseTitle} ${stat}`;
  }

  return {
    scopeName,
    label: `${scopeName}${labelSuffix}`,
    title,
  };
}

function splitSegments(filePath: string): string[] {
  return filePath
    .replace(/\\/g, '/')
    .replace(/\/+$/, '')
    .split('/')
    .filter((s) => s.length > 0);
}

/**
 * Computes unambiguous short tab labels for open file tabs.
 * When two open tabs share the same basename (e.g. `packages/a/index.ts` and `packages/b/index.ts`),
 * expands parent path segments until every tab label is unique.
 */
export function disambiguateFileTabLabels(
  tabs: readonly WorkbenchTab[],
): ReadonlyMap<string, string> {
  const result = new Map<string, string>();
  const fileTabs = tabs.filter((t) => t.kind === 'file');
  const byBase = new Map<string, typeof fileTabs>();

  for (const tab of fileTabs) {
    const segs = splitSegments(tab.displayPath);
    const base = segs[segs.length - 1] ?? tab.displayPath;
    const list = byBase.get(base);
    if (list !== undefined) {
      list.push(tab);
    } else {
      byBase.set(base, [tab]);
    }
  }

  for (const [base, group] of byBase.entries()) {
    if (group.length === 1) {
      result.set(group[0]!.id, base);
      continue;
    }
    const segLists = group.map((tab) => ({
      id: tab.id,
      displayPath: tab.displayPath,
      subtaskId: tab.subtaskId,
      runId: tab.runId,
      workspaceId: tab.workspaceId,
      segs: splitSegments(tab.displayPath),
    }));
    const uniquePaths = new Set(segLists.map((item) => item.displayPath));
    if (uniquePaths.size === segLists.length) {
      const maxDepth = Math.max(...segLists.map((item) => item.segs.length));
      let depth = 2;
      while (depth <= maxDepth) {
        const candidateLabels = segLists.map((item) =>
          item.segs.slice(Math.max(0, item.segs.length - depth)).join('/'),
        );
        if (new Set(candidateLabels).size === segLists.length) {
          segLists.forEach((item, idx) => {
            result.set(item.id, candidateLabels[idx]!);
          });
          break;
        }
        depth += 1;
      }
      for (const item of segLists) {
        if (!result.has(item.id)) {
          result.set(item.id, item.displayPath);
        }
      }
    } else {
      // Cross-subtask / cross-run tabs sharing the exact same relative path
      for (const item of segLists) {
        const scopeBits = [item.subtaskId, item.runId, item.workspaceId].filter(
          (v): v is string => typeof v === 'string' && v.length > 0,
        );
        const suffix = scopeBits.length > 0 ? ` (${scopeBits.join('·')})` : '';
        result.set(item.id, `${base}${suffix}`);
      }
    }
  }

  return result;
}
