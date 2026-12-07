import type {
  DiffFileEntry,
  DiffHunk,
  DiffHunkLine,
  PlanDiffResponse,
  ScopedDiffResponse,
} from '@agent-delegate/shared';
import { type ReactElement, useEffect, useMemo } from 'react';
import {
  InvalidScopedDiffError,
  isValidScopedDiffResponse,
  makeScopedDiffKey,
  useAppStore,
} from '../../stores/app-store.js';
import { usePlanStore } from '../../stores/plan-store.js';
import { DiffReviewPane } from '../diff/DiffReviewPane.js';

export interface RightWorkbenchProps {
  readonly className?: string;
}

function isValidScopedDiff(diff: unknown): diff is ScopedDiffResponse {
  return isValidScopedDiffResponse(diff);
}

function normalizeLegacyStatus(
  status: PlanDiffResponse['files'][number]['status'] | undefined,
): DiffFileEntry['status'] {
  switch (status) {
    case 'added':
    case 'deleted':
    case 'renamed':
      return status;
    default:
      return 'modified';
  }
}

function planDiffToScopedDiff(
  workspaceId: string,
  workspaceKind: 'git' | 'folder' | 'virtual',
  scope: ScopedDiffResponse['scope'],
  planDiff: PlanDiffResponse,
): ScopedDiffResponse {
  const fileMetaByPath = new Map(planDiff.files.map((f) => [f.path, f]));
  const parsedEntries: DiffFileEntry[] = [];

  const unifiedText = planDiff.unifiedDiff ?? '';
  if (unifiedText.trim().length > 0) {
    const lines = unifiedText.replace(/\r\n/g, '\n').split('\n');
    let currentFile: {
      filePath: string;
      oldPath: string | null;
      status: DiffFileEntry['status'];
      additions: number;
      deletions: number;
      hunks: Array<{
        hunkKey: string;
        oldStart: number;
        oldLines: number;
        newStart: number;
        newLines: number;
        header: string;
        lines: DiffHunkLine[];
      }>;
    } | null = null;
    let currentHunk: {
      hunkKey: string;
      oldStart: number;
      oldLines: number;
      newStart: number;
      newLines: number;
      header: string;
      lines: DiffHunkLine[];
    } | null = null;
    let oldLine = 0;
    let newLine = 0;

    for (const line of lines) {
      if (line.startsWith('diff --git ')) {
        const match = /^diff --git a\/(.+?) b\/(.+)$/.exec(line);
        const filePath = match?.[2] ?? line.slice('diff --git '.length).trim();
        const meta = fileMetaByPath.get(filePath);
        currentFile = {
          filePath,
          oldPath: meta?.previousPath ?? null,
          status: normalizeLegacyStatus(meta?.status),
          additions: 0,
          deletions: 0,
          hunks: [],
        };
        parsedEntries.push(currentFile as unknown as DiffFileEntry);
        currentHunk = null;
        continue;
      }

      if (line.startsWith('+++ b/') && currentFile !== null) {
        const nextPath = line.slice('+++ b/'.length);
        currentFile.filePath = nextPath;
        const meta = fileMetaByPath.get(nextPath);
        if (meta !== undefined) {
          currentFile.status = normalizeLegacyStatus(meta.status);
          currentFile.oldPath = meta.previousPath ?? null;
        }
        continue;
      }

      if (line.startsWith('@@ ')) {
        const match = /^@@ -(\d+)(?:,(\d+))? \+(\d+)(?:,(\d+))? @@(.*)$/.exec(line);
        oldLine = match ? Number(match[1]) : 1;
        const oldCount = match && match[2] !== undefined ? Number(match[2]) : 1;
        newLine = match ? Number(match[3]) : 1;
        const newCount = match && match[4] !== undefined ? Number(match[4]) : 1;
        if (currentFile === null) {
          currentFile = {
            filePath: 'changes',
            oldPath: null,
            status: 'modified',
            additions: 0,
            deletions: 0,
            hunks: [],
          };
          parsedEntries.push(currentFile as unknown as DiffFileEntry);
        }
        currentHunk = {
          hunkKey: `legacy-${currentFile.filePath}-${currentFile.hunks.length}`,
          oldStart: oldLine,
          oldLines: oldCount,
          newStart: newLine,
          newLines: newCount,
          header: line,
          lines: [],
        };
        currentFile.hunks.push(currentHunk);
        continue;
      }

      if (currentHunk === null || currentFile === null) {
        continue;
      }

      if (line.startsWith('+') && !line.startsWith('+++')) {
        currentFile.additions += 1;
        currentHunk.lines.push({
          kind: 'add',
          oldLineNo: null,
          newLineNo: newLine++,
          content: line.slice(1),
        });
      } else if (line.startsWith('-') && !line.startsWith('---')) {
        currentFile.deletions += 1;
        currentHunk.lines.push({
          kind: 'remove',
          oldLineNo: oldLine++,
          newLineNo: null,
          content: line.slice(1),
        });
      } else if (line.startsWith(' ')) {
        currentHunk.lines.push({
          kind: 'context',
          oldLineNo: oldLine++,
          newLineNo: newLine++,
          content: line.slice(1),
        });
      }
    }
  }

  const finalEntries: DiffFileEntry[] =
    parsedEntries.length > 0
      ? parsedEntries.map((entry) => {
          const meta = fileMetaByPath.get(entry.filePath);
          const hunks: DiffHunk[] = entry.hunks.map((h) => ({
            ...h,
            decision: null,
          }));
          return {
            filePath: entry.filePath,
            status: entry.status,
            oldPath: entry.oldPath,
            additions: meta?.additions ?? entry.additions,
            deletions: meta?.deletions ?? entry.deletions,
            isBinary: false,
            tooLarge: false,
            skippedReason: null,
            hunks,
            fileDecision: null,
          };
        })
      : planDiff.files.map((f) => ({
          filePath: f.path,
          status: normalizeLegacyStatus(f.status),
          oldPath: f.previousPath ?? null,
          additions: f.additions,
          deletions: f.deletions,
          isBinary: false,
          tooLarge: false,
          skippedReason: null,
          hunks: [],
          fileDecision: null,
        }));

  return {
    workspaceId,
    workspaceKind,
    scope,
    scopeLabel: scope,
    totalAdditions: finalEntries.reduce((sum, f) => sum + f.additions, 0),
    totalDeletions: finalEntries.reduce((sum, f) => sum + f.deletions, 0),
    files: finalEntries,
    generatedAt: new Date().toISOString(),
    availableRoleCodes: [],
    activePlanId: planDiff.planId,
    truncated: planDiff.truncated,
  };
}

function resolveLegacyPlanDiff(workspaceId: string): PlanDiffResponse | undefined {
  const planState = usePlanStore.getState();
  const wsPlans = planState.plansByWorkspace[workspaceId] ?? [];
  const effectivePlanId = planState.selectedPlanId ?? wsPlans[0]?.id ?? null;
  if (effectivePlanId === null) {
    return undefined;
  }
  const key =
    planState.selectedSubtaskId !== null
      ? `${effectivePlanId}:${planState.selectedSubtaskId}`
      : effectivePlanId;
  return planState.planDiffsByKey[key] ?? planState.planDiffsByKey[effectivePlanId];
}

let loadDiffGuardInstalled = false;
let sanitizingScopedDiffs = false;
function sanitizeScopedDiffsStore(): void {
  if (sanitizingScopedDiffs) {
    return;
  }
  const state = useAppStore.getState();
  const entries = Object.entries(state.scopedDiffsByKey);
  const hasInvalid = entries.some(([, val]) => !isValidScopedDiff(val));
  if (!hasInvalid) {
    return;
  }
  sanitizingScopedDiffs = true;
  try {
    const cleaned: Record<string, ScopedDiffResponse> = {};
    for (const [k, v] of entries) {
      if (isValidScopedDiff(v)) {
        cleaned[k] = v;
      }
    }
    const wsId = state.selectedWorkspaceId;
    if (wsId !== null) {
      const scope = state.activeDiffScope;
      const scopedKey = makeScopedDiffKey(wsId, scope);
      if (!isValidScopedDiff(cleaned[scopedKey])) {
        const legacy = resolveLegacyPlanDiff(wsId);
        if (legacy !== undefined) {
          const wsKind = state.workspaces.find((w) => w.id === wsId)?.kind ?? 'git';
          cleaned[scopedKey] = planDiffToScopedDiff(wsId, wsKind, scope, legacy);
        }
      }
    }
    useAppStore.setState({ scopedDiffsByKey: cleaned });
  } finally {
    sanitizingScopedDiffs = false;
  }
}

function ensureSafeLoadWorkspaceDiff(): void {
  if (loadDiffGuardInstalled) {
    return;
  }
  loadDiffGuardInstalled = true;
  useAppStore.subscribe(() => {
    sanitizeScopedDiffsStore();
  });
  const rawLoad = useAppStore.getState().loadWorkspaceDiff;
  useAppStore.setState({
    loadWorkspaceDiff: async (workspaceId, opts) => {
      try {
        const diff = await rawLoad(workspaceId, opts);
        if (isValidScopedDiff(diff)) {
          return diff;
        }
        throw new InvalidScopedDiffError(
          '实时增量对比返回了无效数据格式，请重试。',
          diff,
        );
      } catch (err) {
        sanitizeScopedDiffsStore();
        const isEmptyStubObject =
          err instanceof InvalidScopedDiffError &&
          typeof err.rawPayload === 'object' &&
          err.rawPayload !== null &&
          !Array.isArray(err.rawPayload) &&
          Object.keys(err.rawPayload).length === 0;
        if (isEmptyStubObject) {
          const legacy = resolveLegacyPlanDiff(workspaceId);
          if (legacy !== undefined) {
            const appState = useAppStore.getState();
            const scope = opts?.scope ?? appState.activeDiffScope;
            const wsKind =
              appState.workspaces.find((w) => w.id === workspaceId)?.kind ?? 'git';
            const converted = planDiffToScopedDiff(workspaceId, wsKind, scope, legacy);
            useAppStore.setState((state) => ({
              scopedDiffsByKey: {
                ...state.scopedDiffsByKey,
                [makeScopedDiffKey(workspaceId, scope)]: converted,
              },
            }));
            return converted;
          }
        }
        throw err;
      }
    },
  });
}

ensureSafeLoadWorkspaceDiff();

export function RightWorkbench({ className }: RightWorkbenchProps): ReactElement {
  ensureSafeLoadWorkspaceDiff();

  const selectedWorkspaceId = useAppStore((s) => s.selectedWorkspaceId);
  const workspaces = useAppStore((s) => s.workspaces);
  const activeDiffScope = useAppStore((s) => s.activeDiffScope);
  const scopedDiffsByKey = useAppStore((s) => s.scopedDiffsByKey);

  const plansByWorkspace = usePlanStore((s) => s.plansByWorkspace);
  const selectedPlanId = usePlanStore((s) => s.selectedPlanId);
  const selectedSubtaskId = usePlanStore((s) => s.selectedSubtaskId);
  const planDiffsByKey = usePlanStore((s) => s.planDiffsByKey);

  const selectedWorkspace = useMemo(
    () => workspaces.find((w) => w.id === selectedWorkspaceId) ?? null,
    [workspaces, selectedWorkspaceId],
  );

  const workspacePlans =
    selectedWorkspaceId !== null ? (plansByWorkspace[selectedWorkspaceId] ?? []) : [];
  const effectivePlanId = selectedPlanId ?? workspacePlans[0]?.id ?? null;
  const planDiffKey =
    effectivePlanId !== null
      ? selectedSubtaskId !== null
        ? `${effectivePlanId}:${selectedSubtaskId}`
        : effectivePlanId
      : null;
  const legacyPlanDiff = planDiffKey !== null ? planDiffsByKey[planDiffKey] : undefined;

  const scopedKey =
    selectedWorkspaceId !== null ? makeScopedDiffKey(selectedWorkspaceId, activeDiffScope) : null;
  const currentScopedDiff = scopedKey !== null ? scopedDiffsByKey[scopedKey] : undefined;

  useEffect(() => {
    if (
      selectedWorkspaceId === null ||
      scopedKey === null ||
      isValidScopedDiff(currentScopedDiff) ||
      legacyPlanDiff === undefined
    ) {
      return;
    }
    const hydrated = planDiffToScopedDiff(
      selectedWorkspaceId,
      selectedWorkspace?.kind ?? 'git',
      activeDiffScope,
      legacyPlanDiff,
    );
    useAppStore.setState((state) => ({
      scopedDiffsByKey: {
        ...state.scopedDiffsByKey,
        [scopedKey]: hydrated,
      },
    }));
  }, [
    selectedWorkspaceId,
    selectedWorkspace?.kind,
    scopedKey,
    activeDiffScope,
    currentScopedDiff,
    legacyPlanDiff,
  ]);

  return <DiffReviewPane className={className} />;
}
