import type {
  DiffFileEntry,
  DiffHunk,
  DiffHunkLine,
  DiffScope,
  PlanDiffResponse,
  ScopedDiffResponse,
} from '@agent-delegate/shared';
import { PlanDiffResponseSchema } from '@agent-delegate/shared';
import {
  FileCode,
  FileDiff,
  FileText,
  Layers,
  Maximize2,
  Minimize2,
  PanelRight,
  Plus,
  X,
} from 'lucide-react';
import {
  type MouseEvent as ReactMouseEvent,
  type PointerEvent as ReactPointerEvent,
  type ReactElement,
  useEffect,
  useMemo,
  useRef,
  useState,
} from 'react';
import { ApiClientError } from '../../lib/api-client.js';
import { resolveDefaultDiffScope, resolvePlanMergeGate } from '../../lib/diff-scope.js';
import { isMarkdownFilePath } from '../../lib/path-linkifier.js';
import { getVocab } from '../../lib/vocab.js';
import {
  InvalidScopedDiffError,
  isValidScopedDiffResponse,
  makeScopedDiffKey,
  useAppStore,
} from '../../stores/app-store.js';
import { useChatStore } from '../../stores/chat-store.js';
import { usePlanStore } from '../../stores/plan-store.js';
import { useSystemLogStore } from '../../stores/system-log-store.js';
import {
  EMPTY_CHANNEL_WORKBENCH,
  type FileWorkbenchTab,
  useWorkbenchStore,
} from '../../stores/workbench-store.js';
import { RoomProductsPanel } from '../room/RoomProductsPanel.js';
import { FileExplorerSidebar } from '../workbench/FileExplorerSidebar.js';
import { FileWorkbenchViewer } from '../workbench/FileWorkbenchViewer.js';
import { QuickFilePickerPopover } from '../workbench/QuickFilePickerPopover.js';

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

function isValidPlanDiff(value: unknown): value is PlanDiffResponse {
  return PlanDiffResponseSchema.safeParse(value).success;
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
  const candidate = planState.planDiffsByKey[key] ?? planState.planDiffsByKey[effectivePlanId];
  return isValidPlanDiff(candidate) ? candidate : undefined;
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
      const scopedKey = makeScopedDiffKey(wsId, scope, '');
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
        throw new InvalidScopedDiffError('实时增量对比返回了无效数据格式，请重试。', diff);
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
            const channelKey = opts?.channelId ?? '';
            const wsKind = appState.workspaces.find((w) => w.id === workspaceId)?.kind ?? 'git';
            const converted = planDiffToScopedDiff(workspaceId, wsKind, scope, legacy);
            useAppStore.setState((state) => ({
              scopedDiffsByKey: {
                ...state.scopedDiffsByKey,
                [makeScopedDiffKey(workspaceId, scope, channelKey)]: converted,
              },
              scopedDiffStatOnlyByKey: {
                ...state.scopedDiffStatOnlyByKey,
                [makeScopedDiffKey(workspaceId, scope, channelKey)]: false,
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

function basenameOf(filePath: string): string {
  const clean = filePath.replace(/\\/g, '/').replace(/\/+$/, '');
  const idx = clean.lastIndexOf('/');
  return idx >= 0 ? clean.slice(idx + 1) : clean;
}

// M0 P0（07 §7）：计划作用域 diff 走 /api/plans/:id/diff（plan-store.loadPlanDiff），
// 解析成 ScopedDiffResponse 后写入 all_plan 作用域键。返回 cleaned 表示工作树已回收。
async function loadPlanDiffIntoStore(
  workspaceId: string,
  workspaceKind: 'git' | 'folder' | 'virtual',
  planId: string,
  scopedKey: string,
): Promise<'loaded' | 'cleaned'> {
  const planDiff = await usePlanStore.getState().loadPlanDiff(planId);
  if (planDiff === null) {
    return 'cleaned';
  }
  if (!PlanDiffResponseSchema.safeParse(planDiff).success) {
    throw new Error('计划对比返回了无效数据格式，请重试。');
  }
  const converted = planDiffToScopedDiff(workspaceId, workspaceKind, 'all_plan', planDiff);
  useAppStore.setState((state) => ({
    scopedDiffsByKey: { ...state.scopedDiffsByKey, [scopedKey]: converted },
    scopedDiffStatOnlyByKey: { ...state.scopedDiffStatOnlyByKey, [scopedKey]: false },
  }));
  return 'loaded';
}

function cleanedPlanNotice(status: string | undefined): string {
  if (status === 'merged') {
    return '计划已合入 main，工作树已回收。';
  }
  if (status === 'cancelled') {
    return '计划已取消，工作树已回收。';
  }
  return '计划工作树已回收，改动以 main 为准。';
}

export function RightWorkbench({ className }: RightWorkbenchProps): ReactElement {
  ensureSafeLoadWorkspaceDiff();

  const diffPaneCollapsed = useAppStore((s) => s.diffPaneCollapsed);
  const diffPaneWidth = useAppStore((s) => s.diffPaneWidth);
  const focusedDiffFilePath = useAppStore((s) => s.focusedDiffFilePath);
  const workspaces = useAppStore((s) => s.workspaces);
  const selectedWorkspaceId = useAppStore((s) => s.selectedWorkspaceId);
  const activeDiffScope = useAppStore((s) => s.activeDiffScope);
  const scopedDiffsByKey = useAppStore((s) => s.scopedDiffsByKey);
  const scopedDiffStatOnlyByKey = useAppStore((s) => s.scopedDiffStatOnlyByKey);
  const diffViewMode = useAppStore((s) => s.diffViewMode);

  const setDiffPaneWidth = useAppStore((s) => s.setDiffPaneWidth);
  const setDiffPaneCollapsed = useAppStore((s) => s.setDiffPaneCollapsed);
  const setActiveDiffScope = useAppStore((s) => s.setActiveDiffScope);
  const setDiffViewMode = useAppStore((s) => s.setDiffViewMode);
  const loadWorkspaceDiff = useAppStore((s) => s.loadWorkspaceDiff);
  const revertDiff = useAppStore((s) => s.revertDiff);
  const undoDiff = useAppStore((s) => s.undoDiff);
  const applyWorkspace = useAppStore((s) => s.applyWorkspace);
  const discardChannelWorktree = useAppStore((s) => s.discardChannelWorktree);
  const pushNotification = useAppStore((s) => s.pushNotification);

  const channelsByWorkspace = useChatStore((s) => s.channelsByWorkspace);
  const selectedChannelId = useChatStore((s) => s.selectedChannelId);
  const messagesByChannel = useChatStore((s) => s.messagesByChannel);
  const liveStreamsByRunId = useChatStore((s) => s.liveStreamsByRunId);

  const plansByWorkspace = usePlanStore((s) => s.plansByWorkspace);
  const planDetailsById = usePlanStore((s) => s.planDetailsById);
  const selectedPlanId = usePlanStore((s) => s.selectedPlanId);
  const selectedSubtaskId = usePlanStore((s) => s.selectedSubtaskId);
  const planDiffsByKey = usePlanStore((s) => s.planDiffsByKey);
  const mutatingPlan = usePlanStore((s) => s.mutatingPlan);
  const pauseSubtask = usePlanStore((s) => s.pauseSubtask);
  const continueSubtask = usePlanStore((s) => s.continueSubtask);

  const channelWbMap = useWorkbenchStore((s) => s.channels);
  const explorerOpen = useWorkbenchStore((s) => s.explorerOpen);
  const explorerWidth = useWorkbenchStore((s) => s.explorerWidth);
  const workbenchMaximized = useWorkbenchStore((s) => s.workbenchMaximized);
  const quickOpenPopoverOpen = useWorkbenchStore((s) => s.quickOpenPopoverOpen);
  const rootEntriesByScope = useWorkbenchStore((s) => s.rootEntriesByScope);

  const openFileTab = useWorkbenchStore((s) => s.openFileTab);
  const openAllChangesTab = useWorkbenchStore((s) => s.openAllChangesTab);
  const activateTab = useWorkbenchStore((s) => s.activateTab);
  const pinTab = useWorkbenchStore((s) => s.pinTab);
  const closeTab = useWorkbenchStore((s) => s.closeTab);
  const setChannelOpen = useWorkbenchStore((s) => s.setChannelOpen);
  const setExplorerOpen = useWorkbenchStore((s) => s.setExplorerOpen);
  const setExplorerWidth = useWorkbenchStore((s) => s.setExplorerWidth);
  const setWorkbenchMaximized = useWorkbenchStore((s) => s.setWorkbenchMaximized);
  const setQuickOpenPopoverOpen = useWorkbenchStore((s) => s.setQuickOpenPopoverOpen);
  const migrateTabsAfterWorktreeMerge = useWorkbenchStore((s) => s.migrateTabsAfterWorktreeMerge);
  const reconcileTabsAfterWorktreeDiscard = useWorkbenchStore(
    (s) => s.reconcileTabsAfterWorktreeDiscard,
  );

  const [applying, setApplying] = useState(false);
  const [discarding, setDiscarding] = useState(false);
  const [pendingMarkKey, setPendingMarkKey] = useState<string | null>(null);
  const [loadingDiff, setLoadingDiff] = useState(false);
  const [diffError, setDiffError] = useState<string | null>(null);
  const [planDiffNotice, setPlanDiffNotice] = useState<string | null>(null);
  const userScopeChoiceRef = useRef<Record<string, DiffScope>>({});

  const [draggingOuter, setDraggingOuter] = useState(false);
  const [draggingInner, setDraggingInner] = useState(false);
  const [hasCustomWidth, setHasCustomWidth] = useState(false);
  const activeTabBtnRef = useRef<HTMLButtonElement | null>(null);
  const prevCompactExplorerRef = useRef<boolean | null>(null);

  // On viewports <= 1279px, default explorer to collapsed overlay drawer (Section 2.2)
  useEffect(() => {
    if (
      typeof globalThis.window === 'undefined' ||
      typeof globalThis.window.matchMedia !== 'function'
    ) {
      return;
    }
    const mql = globalThis.window.matchMedia('(max-width: 1279px)');
    const syncCompact = (isCompact: boolean): void => {
      if (prevCompactExplorerRef.current === isCompact) {
        return;
      }
      prevCompactExplorerRef.current = isCompact;
      if (isCompact) {
        useWorkbenchStore.setState({ explorerOpen: false });
      }
    };
    syncCompact(mql.matches);
    const onChange = (ev: MediaQueryListEvent): void => syncCompact(ev.matches);
    const onResize = (): void => syncCompact(mql.matches);
    mql.addEventListener?.('change', onChange);
    globalThis.window.addEventListener('resize', onResize);
    return () => {
      mql.removeEventListener?.('change', onChange);
      globalThis.window.removeEventListener('resize', onResize);
    };
  }, []);

  const selectedWorkspace = useMemo(
    () => workspaces.find((w) => w.id === selectedWorkspaceId) ?? null,
    [workspaces, selectedWorkspaceId],
  );
  const vocab = useMemo(() => getVocab(selectedWorkspace), [selectedWorkspace]);

  const activeChannel = useMemo(() => {
    if (selectedWorkspaceId === null || selectedChannelId === null) {
      return null;
    }
    return (
      (channelsByWorkspace[selectedWorkspaceId] ?? []).find((c) => c.id === selectedChannelId) ??
      null
    );
  }, [channelsByWorkspace, selectedWorkspaceId, selectedChannelId]);

  const effectiveChannelId = activeChannel?.id ?? null;
  const channelKey = effectiveChannelId ?? '__default__';
  const channelWb = channelWbMap[channelKey] ?? EMPTY_CHANNEL_WORKBENCH;
  const activeTab = useMemo(
    () => channelWb.tabs.find((t) => t.id === channelWb.activeTabId) ?? channelWb.tabs[0] ?? null,
    [channelWb.tabs, channelWb.activeTabId],
  );

  // Scroll newly selected tab into view inside horizontal tablist
  useEffect(() => {
    const el = activeTabBtnRef.current;
    if (el !== null && typeof el.scrollIntoView === 'function') {
      el.scrollIntoView({ block: 'nearest', inline: 'nearest' });
    }
  }, [activeTab?.id]);

  const workspacePlans =
    selectedWorkspaceId !== null ? (plansByWorkspace[selectedWorkspaceId] ?? []) : [];
  const channelOwnedPlan =
    activeChannel !== null && activeChannel.type === 'planner'
      ? (() => {
          // 复核 P2（二轮）：与 CenterEditorialStream 一致取「最后一个」计划，避免多计划频道
          // 侧栏选 plan1、stream 加载 plan2 导致 detail 永不到达。
          const owned = workspacePlans.filter((p) => p.plannerChannelId === activeChannel.id);
          return owned[owned.length - 1] ?? null;
        })()
      : null;
  const effectivePlanId =
    activeChannel !== null && activeChannel.type === 'planner'
      ? (activeChannel.activePlanId ?? channelOwnedPlan?.id ?? null)
      : null;
  const activeDetail = effectivePlanId !== null ? planDetailsById[effectivePlanId] : undefined;
  const activePlan =
    effectivePlanId !== null
      ? (activeDetail?.plan ??
        workspacePlans.find((p) => p.id === effectivePlanId) ??
        channelOwnedPlan)
      : null;

  const legacyPlanId = effectivePlanId ?? selectedPlanId ?? workspacePlans[0]?.id ?? null;
  const planDiffKey =
    legacyPlanId !== null
      ? selectedSubtaskId !== null
        ? `${legacyPlanId}:${selectedSubtaskId}`
        : legacyPlanId
      : null;
  const legacyPlanDiff =
    planDiffKey !== null && isValidPlanDiff(planDiffsByKey[planDiffKey])
      ? planDiffsByKey[planDiffKey]
      : undefined;

  // M0：存在活跃计划时默认作用域 = 计划总计；用户显式选过的频道切回时恢复其选择（复核 N1）。
  const hasChannelPlan =
    effectivePlanId !== null && activePlan !== null && activePlan.status !== 'cancelled';
  useEffect(() => {
    if (selectedChannelId === null) {
      return;
    }
    const choice = userScopeChoiceRef.current[selectedChannelId];
    const desired = choice ?? resolveDefaultDiffScope(hasChannelPlan);
    if (activeDiffScope !== desired) {
      setActiveDiffScope(desired);
    }
  }, [selectedChannelId, hasChannelPlan, activeDiffScope, setActiveDiffScope]);

  const effectiveScope: DiffScope =
    activeDiffScope === 'last_turn'
      ? 'last_turn'
      : activeDiffScope === 'all_plan' && hasChannelPlan
        ? 'all_plan'
        : 'working_tree';
  const scopedKey =
    selectedWorkspaceId !== null
      ? makeScopedDiffKey(selectedWorkspaceId, effectiveScope, selectedChannelId ?? '')
      : null;
  const workingTreeKey =
    selectedWorkspaceId !== null
      ? makeScopedDiffKey(selectedWorkspaceId, 'working_tree', selectedChannelId ?? '')
      : null;

  const currentScopedDiff = scopedKey !== null ? scopedDiffsByKey[scopedKey] : undefined;
  const workingTreeDiff = workingTreeKey !== null ? scopedDiffsByKey[workingTreeKey] : undefined;
  const isCurrentDiffStatOnly =
    scopedKey !== null ? scopedDiffStatOnlyByKey[scopedKey] === true : false;

  // Hydrate legacy plan diff if needed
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
      effectiveScope,
      legacyPlanDiff,
    );
    useAppStore.setState((state) => ({
      scopedDiffsByKey: {
        ...state.scopedDiffsByKey,
        [scopedKey]: hydrated,
      },
      scopedDiffStatOnlyByKey: {
        ...state.scopedDiffStatOnlyByKey,
        [scopedKey]: false,
      },
    }));
  }, [
    selectedWorkspaceId,
    selectedWorkspace?.kind,
    scopedKey,
    effectiveScope,
    currentScopedDiff,
    legacyPlanDiff,
  ]);

  const needsFullDiffHunks =
    !diffPaneCollapsed &&
    (activeTab === null ||
      activeTab.kind === 'all_changes' ||
      (activeTab.kind === 'file' && activeTab.mode === 'diff'));

  // Load full diff (statOnly: false) whenever workbench is open & showing diff, or upgrading from statOnly
  useEffect(() => {
    if (
      diffPaneCollapsed ||
      selectedWorkspaceId === null ||
      selectedWorkspace?.kind === 'virtual'
    ) {
      return;
    }
    if (!needsFullDiffHunks && currentScopedDiff !== undefined) {
      return;
    }
    let cancelled = false;
    setDiffError(null);
    setLoadingDiff(true);
    if (effectiveScope === 'all_plan' && effectivePlanId !== null && scopedKey !== null) {
      // M0 P0：计划总计 → /api/plans/:id/diff；失败显示错误态+重试，绝不显示「暂无文件变更」。
      void loadPlanDiffIntoStore(
        selectedWorkspaceId,
        selectedWorkspace?.kind ?? 'git',
        effectivePlanId,
        scopedKey,
      )
        .then((outcome) => {
          if (cancelled) {
            return;
          }
          setPlanDiffNotice(outcome === 'cleaned' ? cleanedPlanNotice(activePlan?.status) : null);
        })
        .catch((err) => {
          if (!cancelled) {
            setDiffError(err instanceof Error ? err.message : '无法加载计划代码变更。');
          }
        })
        .finally(() => {
          if (!cancelled) {
            setLoadingDiff(false);
          }
        });
    } else {
      setPlanDiffNotice(null);
      void loadWorkspaceDiff(selectedWorkspaceId, {
        scope: effectiveScope,
        ...(selectedChannelId !== null ? { channelId: selectedChannelId } : {}),
        statOnly: false,
      })
        .catch((err) => {
          if (!cancelled) {
            setDiffError(err instanceof Error ? err.message : '无法加载实时代码变更。');
          }
        })
        .finally(() => {
          if (!cancelled) {
            setLoadingDiff(false);
          }
        });
    }
    return () => {
      cancelled = true;
    };
  }, [
    diffPaneCollapsed,
    selectedWorkspaceId,
    selectedWorkspace?.kind,
    selectedChannelId,
    effectiveScope,
    effectivePlanId,
    activePlan?.status,
    needsFullDiffHunks,
    isCurrentDiffStatOnly,
    loadWorkspaceDiff,
  ]);

  const isWorktreeChannel = useMemo(() => {
    if (selectedWorkspace?.kind !== 'git') {
      return false;
    }
    if (activeChannel?.isolationMode === 'worktree') {
      return true;
    }
    if (
      activePlan !== null &&
      activePlan.integrationWorktreePath !== null &&
      activePlan.status !== 'merged' &&
      activePlan.status !== 'cancelled'
    ) {
      return true;
    }
    return false;
  }, [selectedWorkspace?.kind, activeChannel?.isolationMode, activePlan]);

  const files = currentScopedDiff?.files ?? [];
  const workingTreeFiles =
    effectiveScope === 'all_plan' ? files : (workingTreeDiff?.files ?? files);
  const effectiveRoot = currentScopedDiff?.targetPath ?? selectedWorkspace?.repoPath ?? null;

  // Session files for Quick Open & virtual workspace external files list & backtick chip knownFiles
  const { recentFiles, externalSessionFiles, knownFiles, knownTopLevelDirs } = useMemo(() => {
    const recent: string[] = [];
    const extList: string[] = [];
    const known = new Set<string>();
    const topDirs = new Set<string>();
    const seenRecent = new Set<string>();
    const seenExt = new Set<string>();

    const scopeKey = `${selectedWorkspaceId ?? ''}:${selectedChannelId ?? ''}`;
    const rootEntries = rootEntriesByScope[scopeKey];
    if (rootEntries !== undefined) {
      for (const f of rootEntries.files) {
        known.add(f);
        known.add(f.toLowerCase());
      }
      for (const d of rootEntries.dirs) {
        topDirs.add(d);
      }
    }

    const pushRecent = (p: string): void => {
      const clean = p.replace(/\\/g, '/').replace(/^\.\//, '');
      if (clean.length === 0) return;
      known.add(clean);
      known.add(clean.toLowerCase());
      if (!seenRecent.has(clean)) {
        seenRecent.add(clean);
        recent.push(clean);
      }
      if ((clean.startsWith('/') || /^[A-Za-z]:\//.test(clean)) && !seenExt.has(clean)) {
        seenExt.add(clean);
        extList.push(clean);
      }
    };

    for (const f of workingTreeFiles) {
      pushRecent(f.filePath);
    }
    const msgs = selectedChannelId !== null ? (messagesByChannel[selectedChannelId] ?? []) : [];
    for (let i = msgs.length - 1; i >= 0; i -= 1) {
      const msg = msgs[i]!;
      if (msg.senderType !== 'agent') continue;
      for (const cf of msg.metadata.changedFiles ?? []) {
        pushRecent(cf.path);
      }
      for (const inf of msg.metadata.inspectedFiles ?? []) {
        pushRecent(inf);
      }
      for (const item of msg.metadata.timeline ?? []) {
        if (item.kind === 'tool_call') {
          for (const tp of item.targetPaths ?? []) {
            pushRecent(tp);
          }
        }
      }
    }
    for (const stream of Object.values(liveStreamsByRunId)) {
      if (stream.channelId !== selectedChannelId) continue;
      for (const ef of stream.editedFiles ?? []) {
        pushRecent(ef);
      }
      for (const inf of stream.inspectedFiles) {
        pushRecent(inf);
      }
    }

    return {
      recentFiles: recent,
      externalSessionFiles: extList,
      knownFiles: known,
      knownTopLevelDirs: topDirs,
    };
  }, [
    selectedWorkspaceId,
    selectedChannelId,
    rootEntriesByScope,
    workingTreeFiles,
    messagesByChannel,
    liveStreamsByRunId,
  ]);

  // M0 合入 gate（计划状态道）：与显示作用域解耦——只要频道有活跃计划，
  // 任何作用域下都按真实计划状态把关（复核 F1：防止切作用域绕过 gate）。
  const planMergeGate = hasChannelPlan
    ? resolvePlanMergeGate(activePlan?.status ?? null, files.length)
    : null;
  const planLifecycleNotice =
    activePlan?.status === 'merged'
      ? '计划已合入 main，工作树已回收。'
      : activePlan?.status === 'cancelled'
        ? '计划已取消，工作树已回收。'
        : null;
  const canMergeWorktree =
    isWorktreeChannel &&
    !applying &&
    !discarding &&
    !mutatingPlan &&
    (planMergeGate !== null ? planMergeGate.canMerge : workingTreeFiles.length > 0);
  const canDiscardWorktree =
    isWorktreeChannel &&
    activeChannel !== null &&
    !applying &&
    !discarding &&
    !mutatingPlan &&
    workingTreeFiles.length > 0;

  function handleOuterPointerDown(event: ReactPointerEvent<HTMLDivElement>): void {
    setDraggingOuter(true);
    event.currentTarget.setPointerCapture?.(event.pointerId);
  }

  function handleOuterPointerMove(event: ReactPointerEvent<HTMLDivElement>): void {
    if (!draggingOuter || typeof globalThis.window === 'undefined') {
      return;
    }
    const nextWidth = globalThis.window.innerWidth - event.clientX;
    setHasCustomWidth(true);
    setDiffPaneWidth(nextWidth);
  }

  function handleOuterPointerUp(): void {
    setDraggingOuter(false);
  }

  function handleInnerPointerDown(event: ReactPointerEvent<HTMLDivElement>): void {
    setDraggingInner(true);
    event.currentTarget.setPointerCapture?.(event.pointerId);
  }

  function handleInnerPointerMove(event: ReactPointerEvent<HTMLDivElement>): void {
    if (!draggingInner || typeof globalThis.window === 'undefined') {
      return;
    }
    const nextWidth = globalThis.window.innerWidth - event.clientX;
    setExplorerWidth(nextWidth);
  }

  function handleInnerPointerUp(): void {
    setDraggingInner(false);
  }

  function handleCollapseWorkbench(): void {
    setWorkbenchMaximized(false);
    setQuickOpenPopoverOpen(false);
    if (selectedChannelId !== null) {
      setChannelOpen(selectedChannelId, false);
    }
    setDiffPaneCollapsed(true);
  }

  async function handleMergeWorktree(): Promise<void> {
    if (selectedWorkspaceId === null || applying || discarding) {
      return;
    }
    setApplying(true);
    setDiffError(null);
    try {
      const res = await applyWorkspace(selectedWorkspaceId, {
        mode: 'merge_commit',
        ...(effectivePlanId !== null ? { planId: effectivePlanId } : {}),
        ...(selectedChannelId !== null ? { channelId: selectedChannelId } : {}),
        cleanupWorktrees: true,
      });
      if (selectedChannelId !== null) {
        migrateTabsAfterWorktreeMerge(selectedChannelId);
      }
      pushNotification(
        'success',
        vocab.applyDone,
        res.mergedCommit
          ? `提交 ${res.mergedCommit.slice(0, 7)} 已合入 ${res.targetBranch ?? 'main'}`
          : '已合入主分支。',
      );
    } catch (err) {
      const msg = err instanceof Error ? err.message : '合入主分支失败。';
      setDiffError(msg);
      pushNotification('error', '合入主分支失败', msg);
    } finally {
      setApplying(false);
    }
  }

  async function handleDiscardWorktree(): Promise<void> {
    if (activeChannel === null || selectedWorkspaceId === null || discarding || applying) {
      return;
    }
    setDiscarding(true);
    setDiffError(null);
    try {
      await discardChannelWorktree(activeChannel.id);
      await reconcileTabsAfterWorktreeDiscard(activeChannel.id, selectedWorkspaceId);
      pushNotification('info', '已丢弃变更', '工作树修改已重置为初始基线。');
    } catch (err) {
      const msg = err instanceof Error ? err.message : '丢弃工作树变更失败。';
      setDiffError(msg);
      pushNotification('error', '丢弃变更失败', msg);
    } finally {
      setDiscarding(false);
    }
  }

  function handleRetryLoadDiff(): void {
    if (selectedWorkspaceId === null || selectedWorkspace?.kind === 'virtual' || loadingDiff) {
      return;
    }
    setDiffError(null);
    setLoadingDiff(true);
    if (effectiveScope === 'all_plan' && effectivePlanId !== null && scopedKey !== null) {
      void loadPlanDiffIntoStore(
        selectedWorkspaceId,
        selectedWorkspace?.kind ?? 'git',
        effectivePlanId,
        scopedKey,
      )
        .then((outcome) => {
          setPlanDiffNotice(outcome === 'cleaned' ? cleanedPlanNotice(activePlan?.status) : null);
        })
        .catch((err) => {
          setDiffError(err instanceof Error ? err.message : '无法加载计划代码变更。');
        })
        .finally(() => {
          setLoadingDiff(false);
        });
      return;
    }
    void loadWorkspaceDiff(selectedWorkspaceId, {
      scope: effectiveScope,
      ...(selectedChannelId !== null ? { channelId: selectedChannelId } : {}),
      statOnly: false,
    })
      .catch((err) => {
        setDiffError(err instanceof Error ? err.message : '无法加载实时代码变更。');
      })
      .finally(() => {
        setLoadingDiff(false);
      });
  }

  async function handleRevert(filePath: string): Promise<void> {
    if (selectedWorkspaceId === null) {
      return;
    }
    const key = `${filePath}:__file__`;
    const targetEntry = files.find((f) => f.filePath === filePath);
    const rawExpectedSha = (targetEntry as { readonly diskSha256?: string | null } | undefined)
      ?.diskSha256;
    const expectedSha =
      typeof rawExpectedSha === 'string' && rawExpectedSha.length > 0 ? rawExpectedSha : undefined;

    setPendingMarkKey(key);
    setDiffError(null);
    try {
      await revertDiff(selectedWorkspaceId, {
        diffScope: effectiveScope,
        filePath,
        hunkKey: '__file__',
        ...(expectedSha !== undefined ? { expectedSha } : {}),
        ...(selectedChannelId !== null ? { channelId: selectedChannelId } : {}),
        ...(effectivePlanId !== null ? { planId: effectivePlanId } : {}),
      });
      if (selectedChannelId !== null) {
        void reconcileTabsAfterWorktreeDiscard(selectedChannelId, selectedWorkspaceId);
      }
      pushNotification('info', `已${vocab.revertLabel}`, filePath);
    } catch (err) {
      const isRevertConflict =
        err instanceof ApiClientError && (err.code === 'REVERT_CONFLICT' || err.status === 409);
      if (isRevertConflict) {
        const conflictMsg =
          err.message && err.message.trim().length > 0
            ? `文件已在外部修改，${vocab.revertLabel}冲突（已刷新最新差异）：${err.message}`
            : `文件已在外部修改，${vocab.revertLabel}冲突（已刷新最新差异）。`;
        setDiffError(conflictMsg);
        pushNotification('error', `${vocab.revertLabel}冲突`, conflictMsg);
        void loadWorkspaceDiff(selectedWorkspaceId, {
          scope: effectiveScope,
          ...(selectedChannelId !== null ? { channelId: selectedChannelId } : {}),
          statOnly: false,
        }).catch(() => {});
      } else {
        const msg = err instanceof Error ? err.message : `${vocab.revertLabel}失败。`;
        setDiffError(msg);
        pushNotification('error', `${vocab.revertLabel}失败`, msg);
      }
    } finally {
      setPendingMarkKey(null);
    }
  }

  async function handleUndo(filePath: string): Promise<void> {
    if (selectedWorkspaceId === null) {
      return;
    }
    const key = `${filePath}:__file__`;
    setPendingMarkKey(key);
    setDiffError(null);
    try {
      await undoDiff(selectedWorkspaceId, {
        diffScope: effectiveScope,
        filePath,
        hunkKey: '__file__',
        ...(selectedChannelId !== null ? { channelId: selectedChannelId } : {}),
        ...(effectivePlanId !== null ? { planId: effectivePlanId } : {}),
      });
      useWorkbenchStore.getState().bumpRefreshNonce();
      pushNotification('info', '已撤销还原', filePath);
    } catch (err) {
      const msg = err instanceof Error ? err.message : '撤销还原失败。';
      setDiffError(msg);
      pushNotification('error', '撤销失败', msg);
    } finally {
      setPendingMarkKey(null);
    }
  }

  const totalAdd = currentScopedDiff?.totalAdditions ?? 0;
  const totalDel = currentScopedDiff?.totalDeletions ?? 0;
  const activeFilePath =
    activeTab !== null && activeTab.kind === 'file' ? activeTab.path : null;

  // Show empty Quick Open only when user explicitly opened workbench with 0 tabs on a clean channel
  const forceEmptyQuickOpen = channelWb.open && channelWb.tabs.length === 0;

  return (
    <>
      <div
        id="pane-resizer"
        className={`pane-resizer${diffPaneCollapsed || workbenchMaximized ? ' is-hidden' : ''}${draggingOuter ? ' is-dragging' : ''}`}
        role="separator"
        aria-orientation="vertical"
        aria-label="拖拽调整右侧文件工作台宽度"
        tabIndex={0}
        onPointerDown={handleOuterPointerDown}
        onPointerMove={handleOuterPointerMove}
        onPointerUp={handleOuterPointerUp}
      />

      <aside
        id="diff-pane"
        className={`diff-pane right-workbench${diffPaneCollapsed ? ' is-collapsed' : ''}${workbenchMaximized ? ' is-maximized' : ''}${explorerOpen ? ' has-explorer' : ''}${className ? ` ${className}` : ''}`}
        style={
          hasCustomWidth && !workbenchMaximized
            ? ({
                width: `${diffPaneWidth}px`,
                '--diff-pane-w': `${diffPaneWidth}px`,
              } as Record<string, string>)
            : undefined
        }
        aria-label="右侧文件与代码审阅工作台"
      >
        {/* Independent Workbench Topbar (Section 2.1) */}
        <div className="wb-topbar">
          <div className="wb-tabs-strip">
            <div className="wb-tablist" role="tablist" aria-label="已打开的工作台标签">
              {channelWb.tabs.map((tab) => {
                const isSelected = activeTab?.id === tab.id;
                const isPreview = tab.kind === 'file' && !tab.pinned;
                const label =
                  tab.kind === 'all_changes'
                    ? `全部更改 (+${totalAdd} -${totalDel})`
                    : basenameOf(tab.displayPath);
                return (
                  <div
                    key={tab.id}
                    className={`wb-tab-shell${isSelected ? ' is-selected' : ''}${isPreview ? ' is-preview' : ''}`}
                  >
                    <button
                      ref={isSelected ? activeTabBtnRef : null}
                      type="button"
                      role="tab"
                      aria-selected={isSelected}
                      className="wb-tab-btn"
                      title={tab.kind === 'all_changes' ? '全部更改汇总' : tab.displayPath}
                      onClick={() => activateTab(channelKey, tab.id)}
                      onDoubleClick={() => {
                        if (tab.kind === 'file' && !tab.pinned) {
                          pinTab(channelKey, tab.id);
                        }
                      }}
                      onAuxClick={(ev: ReactMouseEvent<HTMLButtonElement>) => {
                        if (ev.button === 1) {
                          ev.preventDefault();
                          closeTab(channelKey, tab.id);
                        }
                      }}
                    >
                      {tab.kind === 'all_changes' ? (
                        <Layers size={13} strokeWidth={1.6} className="shrink-0" aria-hidden="true" />
                      ) : tab.mode === 'diff' ? (
                        <FileDiff size={13} strokeWidth={1.6} className="shrink-0" aria-hidden="true" />
                      ) : isMarkdownFilePath(tab.path) ? (
                        <FileText size={13} strokeWidth={1.6} className="shrink-0" aria-hidden="true" />
                      ) : (
                        <FileCode size={13} strokeWidth={1.6} className="shrink-0" aria-hidden="true" />
                      )}
                      <span className="wb-tab-label">{label}</span>
                    </button>
                    <button
                      type="button"
                      className="wb-tab-close"
                      aria-label={`关闭标签 ${label}`}
                      title="关闭标签"
                      onClick={(ev) => {
                        ev.stopPropagation();
                        closeTab(channelKey, tab.id);
                      }}
                    >
                      <X size={12} strokeWidth={1.6} />
                    </button>
                  </div>
                );
              })}
            </div>

            <div className="wb-quick-open-anchor">
              <button
                id="btn-wb-quick-open"
                type="button"
                className={`wb-icon-btn${quickOpenPopoverOpen ? ' is-active' : ''}`}
                title="快速打开文件"
                aria-label="快速打开文件"
                aria-expanded={quickOpenPopoverOpen}
                onClick={() => setQuickOpenPopoverOpen(!quickOpenPopoverOpen)}
              >
                <Plus size={14} strokeWidth={1.7} />
              </button>

              {quickOpenPopoverOpen ? (
                <QuickFilePickerPopover
                  workspaceId={selectedWorkspaceId}
                  channelId={selectedChannelId}
                  workspaceKind={selectedWorkspace?.kind ?? null}
                  recentFiles={recentFiles}
                  onSelectFile={(filePath) => {
                    openFileTab({
                      channelId: channelKey,
                      workspaceId: selectedWorkspaceId ?? undefined,
                      path: filePath,
                      intent: 'content',
                      source: 'quick_open',
                      pin: true,
                      effectiveRoot,
                    });
                  }}
                  onClose={() => setQuickOpenPopoverOpen(false)}
                />
              ) : null}
            </div>
          </div>

          <div className="wb-window-controls">
            <button
              id="btn-wb-maximize"
              type="button"
              className={`wb-icon-btn${workbenchMaximized ? ' is-active' : ''}`}
              title={workbenchMaximized ? '还原查看器 (Esc)' : '最大化查看器'}
              aria-label={workbenchMaximized ? '还原查看器' : '最大化查看器'}
              aria-pressed={workbenchMaximized}
              onClick={() => setWorkbenchMaximized(!workbenchMaximized)}
            >
              {workbenchMaximized ? (
                <Minimize2 size={14} strokeWidth={1.6} />
              ) : (
                <Maximize2 size={14} strokeWidth={1.6} />
              )}
            </button>

            <button
              id="btn-wb-toggle-explorer"
              type="button"
              className={`wb-icon-btn${explorerOpen ? ' is-active' : ''}`}
              title={explorerOpen ? '收起文件树侧栏' : '展开文件树侧栏'}
              aria-label={explorerOpen ? '收起文件树侧栏' : '展开文件树侧栏'}
              aria-pressed={explorerOpen}
              onClick={() => setExplorerOpen(!explorerOpen)}
            >
              <PanelRight size={14} strokeWidth={1.6} />
            </button>

            <button
              id="btn-wb-close"
              type="button"
              className="wb-icon-btn"
              title="收起文件工作台"
              aria-label="收起代码变更面板"
              onClick={handleCollapseWorkbench}
            >
              <X size={14} strokeWidth={1.6} />
            </button>
          </div>
        </div>

        {/* Dual-Column Body: Main Viewer + Subordinate File Explorer Sidebar */}
        <div className="wb-body">
          <div className="wb-viewer-col">
            {activeChannel?.type === 'group' ? (
              <RoomProductsPanel channelId={activeChannel.id} />
            ) : null}
            <FileWorkbenchViewer
              workspace={selectedWorkspace}
              channelId={effectiveChannelId}
              vocab={vocab}
              activeTab={activeTab}
              forceEmptyQuickOpen={forceEmptyQuickOpen}
              recentFiles={recentFiles}
              knownFiles={knownFiles}
              knownTopLevelDirs={knownTopLevelDirs}
              scopedDiff={currentScopedDiff}
              activeDiffScope={effectiveScope}
              diffViewMode={diffViewMode}
              focusedDiffFilePath={focusedDiffFilePath}
              loadingDiff={loadingDiff}
              diffError={diffError}
              hasActivePlan={hasChannelPlan}
              planDiffNotice={planDiffNotice ?? planLifecycleNotice}
              mergeGateReason={planMergeGate?.reason ?? null}
              onOpenSystemLog={() => useSystemLogStore.getState().openDock()}
              pendingMarkKey={pendingMarkKey}
              activePlanDetail={activeDetail}
              activePlanId={effectivePlanId}
              isWorktreeChannel={isWorktreeChannel}
              canMergeWorktree={canMergeWorktree}
              canDiscardWorktree={canDiscardWorktree}
              applyingWorktree={applying}
              discardingWorktree={discarding}
              mutatingPlan={mutatingPlan}
              onChangeDiffScope={(nextScope) => {
                if (selectedChannelId !== null) {
                  userScopeChoiceRef.current[selectedChannelId] = nextScope;
                }
                setActiveDiffScope(nextScope);
              }}
              onChangeDiffViewMode={(nextMode) => setDiffViewMode(nextMode)}
              onRetryLoadDiff={handleRetryLoadDiff}
              onRevertFile={(fp) => {
                void handleRevert(fp);
              }}
              onUndoFile={(fp) => {
                void handleUndo(fp);
              }}
              onMergeWorktree={() => {
                void handleMergeWorktree();
              }}
              onDiscardWorktree={() => {
                void handleDiscardWorktree();
              }}
              onPauseSubtask={(subId) => {
                void pauseSubtask(subId);
              }}
              onContinueSubtask={(subId) => {
                void continueSubtask(subId);
              }}
              onOpenFilePath={(rawPath, source) => {
                openFileTab({
                  channelId: channelKey,
                  workspaceId: selectedWorkspaceId ?? undefined,
                  path: rawPath,
                  intent: 'content',
                  source,
                  pin: true,
                  effectiveRoot,
                  ...(source === 'markdown_link' && activeTab?.kind === 'file'
                    ? {
                        ...(activeTab.subtaskId ? { subtaskId: activeTab.subtaskId } : {}),
                        ...(activeTab.runId ? { runId: activeTab.runId } : {}),
                      }
                    : {}),
                });
              }}
              onNotify={pushNotification}
            />
          </div>

          {explorerOpen ? (
            <>
              <div
                id="explorer-resizer"
                className={`wb-inner-resizer${draggingInner ? ' is-dragging' : ''}`}
                role="separator"
                aria-orientation="vertical"
                aria-label="拖拽调整文件树侧栏宽度"
                tabIndex={0}
                onPointerDown={handleInnerPointerDown}
                onPointerMove={handleInnerPointerMove}
                onPointerUp={handleInnerPointerUp}
              />
              <FileExplorerSidebar
                workspaceId={selectedWorkspaceId}
                workspaceKind={selectedWorkspace?.kind ?? null}
                channelId={effectiveChannelId}
                changedFiles={workingTreeFiles}
                activeTabId={activeTab?.id ?? null}
                activeFilePath={activeFilePath}
                externalSessionFiles={externalSessionFiles}
                isWorktreeChannel={isWorktreeChannel}
                hasActivePlan={hasChannelPlan}
                canMergeWorktree={canMergeWorktree}
                canDiscardWorktree={canDiscardWorktree}
                applyingWorktree={applying}
                discardingWorktree={discarding}
                width={explorerWidth}
                onOpenAllChanges={() => openAllChangesTab(channelKey)}
                onSelectChangedFile={(fp, isDoubleClick, isDeleted) => {
                  openFileTab({
                    channelId: channelKey,
                    workspaceId: selectedWorkspaceId ?? undefined,
                    path: fp,
                    intent: 'diff',
                    source: 'tree',
                    pin: isDoubleClick,
                    effectiveRoot,
                    isDeleted,
                  });
                }}
                onSelectWorkspaceFile={(fp, isDoubleClick) => {
                  openFileTab({
                    channelId: channelKey,
                    workspaceId: selectedWorkspaceId ?? undefined,
                    path: fp,
                    intent: 'content',
                    source: 'tree',
                    pin: isDoubleClick,
                    effectiveRoot,
                  });
                }}
                onMergeWorktree={() => {
                  void handleMergeWorktree();
                }}
                onDiscardWorktree={() => {
                  void handleDiscardWorktree();
                }}
              />
            </>
          ) : null}
        </div>
      </aside>
    </>
  );
}
