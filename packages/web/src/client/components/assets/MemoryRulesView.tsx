import type { AgentMemo, McpServerRef, RosterAgent, Workspace, WorkspaceMemory } from '@agent-delegate/contracts';
import { AlertTriangle, BookOpen, Check, Copy, FileText, Pencil, RefreshCw, Save, Undo2 } from 'lucide-react';
import { type ReactElement, useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { formatFullTimestamp, formatRelativeTime } from '../../shared/lib/format-time.js';
import { formatMemoryByteCount, validateMemoryMarkdown } from '../../shared/lib/workspace-memory.js';
import { getSharedApiClient, useAppStore } from '../../shared/state/app-store.js';
import { usePaletteStore } from '../../shared/state/palette-store.js';
import { RoutingGroupEditor } from '../routing/RoutingGroupEditor.js';
import { Button, EmptyState, SegmentedTabs } from '../../shared/ui/index.js';

/**
 * M3 记忆与规则（07 §4 S6；M3-WORKNOTES §4 C5-A）。
 *
 * 诚实边界（每一条都由真实契约支撑）：
 * - 条目 = 三份真实文档：工作区记忆 / 各角色备忘 / 仓库文档同步状态。
 * - 可编辑：走既有 PUT 契约；保存后「下一轮起生效」（每轮 run 现读文件注入）。
 * - 审计字段**只显示真实存在的**：最后修改时间（updatedAt）、来源、谁在用（推导）。
 *   修改者 / 影响回合数 / 本轮是否注入**没有后端记录，因此不显示**（不假装）。
 * - 停用 / 启用 / 新增**不画**：没有规则实体契约（新增 = 直接在文档里写）。
 */

interface DocEntry {
  readonly key: string;
  readonly kind: 'workspace' | 'memo';
  readonly agentId?: string;
  readonly monogram?: string;
  readonly agentDisabled?: boolean;
  readonly title: string;
  readonly sourceLabel: string;
  readonly usedByLabel: string;
  readonly content: string;
  readonly updatedAt: string;
  readonly filePath: string;
  readonly save: (content: string) => Promise<void>;
}

interface EditingSnapshot {
  readonly key: string;
  readonly workspaceId: string;
  readonly baseContent: string;
  readonly baseUpdatedAt: string;
  readonly baseRevision: number;
}

interface ExternalConflict {
  readonly key: string;
  readonly latestContent: string;
  readonly latestUpdatedAt: string;
}

function formatShortDocPath(rawPath: string): string {
  const normalized = rawPath.replace(/\\/g, '/');
  const memoriesMarker = '/memories/';
  const idx = normalized.lastIndexOf(memoriesMarker);
  if (idx >= 0) {
    return normalized.slice(idx + memoriesMarker.length);
  }
  const parts = normalized.split('/').filter((p) => p.length > 0);
  if (parts.length >= 2) {
    return `${parts[parts.length - 2]}/${parts[parts.length - 1]}`;
  }
  return parts[parts.length - 1] ?? rawPath;
}

function editorDomId(key: string): string {
  return `assets-editor-${key.replace(/:/g, '-')}`;
}

function sanitizeMcpEndpoint(ref: McpServerRef): string {
  if (ref.transport === 'streamable_http') {
    try {
      const url = new URL(ref.url);
      return `${url.origin}${url.pathname}`;
    } catch {
      return ref.url;
    }
  }
  const cmdName = ref.command.replace(/\\/g, '/').split('/').pop() ?? ref.command;
  return cmdName;
}

function isModalOrPaletteOpen(): boolean {
  if (usePaletteStore.getState().open) {
    return true;
  }
  if (typeof globalThis.document === 'undefined') {
    return false;
  }
  return (
    globalThis.document.querySelector('[aria-modal="true"]') !== null ||
    globalThis.document.querySelector('dialog[open]') !== null
  );
}

export function MemoryRulesView(): ReactElement {
  const workspaces = useAppStore((s) => s.workspaces);
  const selectedWorkspaceId = useAppStore((s) => s.selectedWorkspaceId);
  const assetsInitialTab = useAppStore((s) => s.assetsInitialTab);
  const setAssetsInitialTab = useAppStore((s) => s.setAssetsInitialTab);
  const rosterAgents = useAppStore((s) => s.rosterAgents);
  const skills = useAppStore((s) => s.skills);
  const workspaceMemories = useAppStore((s) => s.workspaceMemories);
  const workspaceMemoryRevisionByWorkspaceId = useAppStore(
    (s) => s.workspaceMemoryRevisionByWorkspaceId,
  );
  const agentMemosByAgentId = useAppStore((s) => s.agentMemosByAgentId);
  const memoRevisionByAgentId = useAppStore((s) => s.memoRevisionByAgentId);
  const loadWorkspaceMemory = useAppStore((s) => s.loadWorkspaceMemory);
  const saveWorkspaceMemory = useAppStore((s) => s.saveWorkspaceMemory);
  const unsavedDraftSource = useAppStore((s) => s.unsavedDraftSource);
  const setUnsavedDraftSource = useAppStore((s) => s.setUnsavedDraftSource);
  const requestGuardedAction = useAppStore((s) => s.requestGuardedAction);
  const pushNotification = useAppStore((s) => s.pushNotification);

  const workspace: Workspace | null = useMemo(
    () => workspaces.find((w) => w.id === selectedWorkspaceId) ?? null,
    [workspaces, selectedWorkspaceId],
  );
  const workspaceId = workspace?.id ?? null;

  const [memos, setMemos] = useState<Readonly<Record<string, AgentMemo>>>({});
  const [memoErrors, setMemoErrors] = useState<Readonly<Record<string, string>>>({});
  const [memoryLoading, setMemoryLoading] = useState(false);
  const [memosLoading, setMemosLoading] = useState(false);
  const [editingKey, setEditingKey] = useState<string | null>(null);
  const [draft, setDraft] = useState<string>('');
  const [savingKey, setSavingKey] = useState<string | null>(null);
  const [savedKey, setSavedKey] = useState<string | null>(null);
  const [loadError, setLoadError] = useState<string | null>(null);
  const [copiedPathKey, setCopiedPathKey] = useState<string | null>(null);
  const [confirmEmptySaveKey, setConfirmEmptySaveKey] = useState<string | null>(null);
  const [externalConflict, setExternalConflict] = useState<ExternalConflict | null>(null);
  const [isRoutingDirty, setIsRoutingDirty] = useState(false);

  const isMountedRef = useRef(true);
  const workspaceIdRef = useRef<string | null>(workspaceId);
  workspaceIdRef.current = workspaceId;
  const editingKeyRef = useRef<string | null>(editingKey);
  editingKeyRef.current = editingKey;
  const isRoutingDirtyRef = useRef(isRoutingDirty);
  isRoutingDirtyRef.current = isRoutingDirty;
  const isMemoryDirtyRef = useRef(false);
  const editingSnapshotRef = useRef<EditingSnapshot | null>(null);
  const memoryReqSeqRef = useRef(0);
  const memoReqSeqRef = useRef(0);
  const memoSaveSeqByAgentRef = useRef<Record<string, number>>({});
  const saveReqSeqRef = useRef(0);
  const editorRef = useRef<HTMLTextAreaElement | null>(null);
  const rosterAgentsRef = useRef<readonly RosterAgent[]>(rosterAgents);
  rosterAgentsRef.current = rosterAgents;

  useEffect(() => {
    isMountedRef.current = true;
    return () => {
      isMountedRef.current = false;
    };
  }, []);

  const memory: WorkspaceMemory | null =
    workspaceId !== null ? (workspaceMemories[workspaceId] ?? null) : null;

  useEffect(() => {
    setEditingKey(null);
    setDraft('');
    setSavedKey(null);
    setMemoErrors({});
    setLoadError(null);
    setCopiedPathKey(null);
    setConfirmEmptySaveKey(null);
    setExternalConflict(null);
    editingSnapshotRef.current = null;
    setIsRoutingDirty(false);
  }, [workspaceId]);

  const fetchWorkspaceMemoryForId = useCallback(
    async (targetWorkspaceId: string): Promise<void> => {
      const seq = ++memoryReqSeqRef.current;
      setMemoryLoading(true);
      setLoadError(null);
      try {
        await loadWorkspaceMemory(targetWorkspaceId);
        if (
          isMountedRef.current &&
          seq === memoryReqSeqRef.current &&
          workspaceIdRef.current === targetWorkspaceId
        ) {
          setLoadError(null);
        }
      } catch (err) {
        if (
          isMountedRef.current &&
          seq === memoryReqSeqRef.current &&
          workspaceIdRef.current === targetWorkspaceId
        ) {
          setLoadError(err instanceof Error ? err.message : '读取工作区记忆失败。');
        }
      } finally {
        if (isMountedRef.current && seq === memoryReqSeqRef.current) {
          setMemoryLoading(false);
        }
      }
    },
    [loadWorkspaceMemory],
  );

  useEffect(() => {
    if (workspaceId === null) {
      setMemoryLoading(false);
      return;
    }
    void fetchWorkspaceMemoryForId(workspaceId);
  }, [workspaceId, fetchWorkspaceMemoryForId]);

  const fetchAgentMemos = useCallback(async (agents: readonly RosterAgent[]): Promise<void> => {
    const seq = ++memoReqSeqRef.current;
    const saveSeqSnapshot: Record<string, number> = {};
    for (const agent of agents) {
      saveSeqSnapshot[agent.id] = memoSaveSeqByAgentRef.current[agent.id] ?? 0;
    }
    if (agents.length === 0) {
      setMemosLoading(false);
      setMemoErrors({});
      return;
    }
    setMemosLoading(true);
    const api = getSharedApiClient();
    try {
      const results = await Promise.allSettled(
        agents.map(async (agent) => {
          const res = await api.getAgentMemo(agent.id);
          return { agentId: agent.id, memo: res.memo };
        }),
      );
      if (!isMountedRef.current || seq !== memoReqSeqRef.current) {
        return;
      }
      setMemos((prev) => {
        const next: Record<string, AgentMemo> = { ...prev };
        for (const r of results) {
          if (
            r.status === 'fulfilled' &&
            r.value.memo !== undefined &&
            (memoSaveSeqByAgentRef.current[r.value.agentId] ?? 0) ===
              (saveSeqSnapshot[r.value.agentId] ?? 0)
          ) {
            next[r.value.agentId] = r.value.memo;
          }
        }
        return next;
      });
      setMemoErrors((prev) => {
        const next: Record<string, string> = { ...prev };
        results.forEach((r, index) => {
          const agent = agents[index];
          if (agent === undefined) {
            return;
          }
          if (r.status === 'fulfilled') {
            delete next[agent.id];
          } else {
            next[agent.id] =
              r.reason instanceof Error ? r.reason.message : '读取角色备忘失败。';
          }
        });
        return next;
      });
    } finally {
      if (isMountedRef.current && seq === memoReqSeqRef.current) {
        setMemosLoading(false);
      }
    }
  }, []);

  const rosterAgentIdsKey = useMemo(
    () => rosterAgents.map((a) => a.id).join(','),
    [rosterAgents],
  );

  useEffect(() => {
    if (workspaceId === null) {
      setMemosLoading(false);
      return;
    }
    void fetchAgentMemos(rosterAgentsRef.current);
  }, [workspaceId, rosterAgentIdsKey, fetchAgentMemos]);

  // Subscribe to store WS updates for roster_agent.memo_updated
  useEffect(() => {
    const storeEntries = Object.entries(agentMemosByAgentId);
    if (storeEntries.length === 0) {
      return;
    }
    setMemos((prev) => {
      let changed = false;
      const next: Record<string, AgentMemo> = { ...prev };
      for (const [agentId, memo] of storeEntries) {
        const existing = next[agentId];
        if (
          existing === undefined ||
          existing.updatedAt !== memo.updatedAt ||
          existing.contentMarkdown !== memo.contentMarkdown
        ) {
          next[agentId] = memo;
          changed = true;
        }
      }
      return changed ? next : prev;
    });
    setMemoErrors((prev) => {
      let changed = false;
      const next: Record<string, string> = { ...prev };
      for (const [agentId] of storeEntries) {
        if (agentId in next) {
          delete next[agentId];
          changed = true;
        }
      }
      return changed ? next : prev;
    });
  }, [agentMemosByAgentId, memoRevisionByAgentId]);

  const entries: DocEntry[] = useMemo(() => {
    if (workspace === null) {
      return [];
    }
    const list: DocEntry[] = [];
    if (memory !== null) {
      list.push({
        key: `ws:${workspace.id}`,
        kind: 'workspace',
        title: `工作区记忆 · ${workspace.name}`,
        sourceLabel: '工作区记忆',
        // 复核 P2-3：没有「谁在用」的后端记录；这里只写**注入机制**本身（每轮 run 按 memoryPath 现读注入），
        // 不把全局名册说成「该工作区的角色」。
        usedByLabel: '在这个工作区里跑的每个回合都会注入（与具体角色无关）',
        content: memory.contentMarkdown,
        updatedAt: memory.updatedAt,
        filePath: memory.filePath,
        save: async (content: string) => {
          await saveWorkspaceMemory(workspace.id, { contentMarkdown: content });
        },
      });
    }
    for (const agent of rosterAgents) {
      const memo = memos[agent.id];
      if (memo === undefined) {
        continue;
      }
      list.push({
        key: `memo:${agent.id}`,
        kind: 'memo',
        agentId: agent.id,
        monogram: (agent.monogram ?? agent.displayName.slice(0, 2)).toUpperCase(),
        agentDisabled: !agent.enabled,
        title: `角色备忘 · ${agent.displayName}`,
        sourceLabel: '角色备忘',
        usedByLabel: agent.enabled
          ? `${agent.displayName} 的每个回合都会注入`
          : `${agent.displayName} 当前未启用（重新启用后会在其回合注入）`,
        content: memo.contentMarkdown,
        updatedAt: memo.updatedAt,
        filePath: memo.filePath,
        save: async (content: string) => {
          memoReqSeqRef.current += 1;
          memoSaveSeqByAgentRef.current[agent.id] =
            (memoSaveSeqByAgentRef.current[agent.id] ?? 0) + 1;
          const res = await getSharedApiClient().updateAgentMemo(agent.id, {
            contentMarkdown: content,
          });
          setMemos((prev) => ({ ...prev, [agent.id]: res.memo }));
          useAppStore.setState((s) => ({
            agentMemosByAgentId: { ...s.agentMemosByAgentId, [agent.id]: res.memo },
            memoRevisionByAgentId: {
              ...s.memoRevisionByAgentId,
              [agent.id]: (s.memoRevisionByAgentId[agent.id] ?? 0) + 1,
            },
          }));
        },
      });
    }
    return list;
  }, [workspace, memory, rosterAgents, memos, saveWorkspaceMemory]);

  const uniqueMcpRefs = useMemo(() => {
    const byKey = new Map<
      string,
      {
        readonly key: string;
        readonly id: string;
        readonly transport: McpServerRef['transport'];
        readonly endpoint: string;
        readonly agentNames: string[];
      }
    >();
    for (const agent of rosterAgents) {
      for (const ref of agent.mcpRefs ?? []) {
        const endpoint = sanitizeMcpEndpoint(ref);
        const dedupeKey = `${ref.id}:${ref.transport}:${endpoint}`;
        const existing = byKey.get(dedupeKey);
        if (existing !== undefined) {
          if (!existing.agentNames.includes(agent.displayName)) {
            existing.agentNames.push(agent.displayName);
          }
        } else {
          byKey.set(dedupeKey, {
            key: dedupeKey,
            id: ref.id,
            transport: ref.transport,
            endpoint,
            agentNames: [agent.displayName],
          });
        }
      }
    }
    return Array.from(byKey.values());
  }, [rosterAgents]);

  const currentRevisionForKey = useCallback(
    (key: string): number => {
      if (key.startsWith('ws:')) {
        const wsId = key.slice(3);
        return workspaceMemoryRevisionByWorkspaceId[wsId] ?? 0;
      }
      if (key.startsWith('memo:')) {
        const agId = key.slice(5);
        return memoRevisionByAgentId[agId] ?? 0;
      }
      return 0;
    },
    [workspaceMemoryRevisionByWorkspaceId, memoRevisionByAgentId],
  );

  // Detect external updates while editing without overwriting user's draft
  useEffect(() => {
    const snap = editingSnapshotRef.current;
    if (snap === null || editingKey === null || snap.key !== editingKey) {
      return;
    }
    if (savingKey === editingKey) {
      return;
    }
    const currentEntry = entries.find((e) => e.key === editingKey);
    if (currentEntry === undefined) {
      return;
    }
    const rev = currentRevisionForKey(editingKey);
    const revChanged = rev > snap.baseRevision;
    const contentOrTimeChanged =
      currentEntry.updatedAt !== snap.baseUpdatedAt ||
      currentEntry.content !== snap.baseContent;
    if (revChanged && contentOrTimeChanged) {
      setExternalConflict({
        key: editingKey,
        latestContent: currentEntry.content,
        latestUpdatedAt: currentEntry.updatedAt,
      });
    }
  }, [
    editingKey,
    savingKey,
    entries,
    currentRevisionForKey,
    workspaceMemoryRevisionByWorkspaceId,
    memoRevisionByAgentId,
  ]);

  const editingEntry = useMemo(
    () => (editingKey !== null ? (entries.find((e) => e.key === editingKey) ?? null) : null),
    [entries, editingKey],
  );
  const baseComparisonContent =
    editingSnapshotRef.current !== null && editingSnapshotRef.current.key === editingKey
      ? editingSnapshotRef.current.baseContent
      : (editingEntry?.content ?? '');
  const isMemoryDirty = editingEntry !== null && draft !== baseComparisonContent;
  isMemoryDirtyRef.current = isMemoryDirty;
  const isAssetsDirty = isMemoryDirty || isRoutingDirty;

  const showRoutingSection = assetsInitialTab === 'all' || assetsInitialTab === 'routing';
  const showMemorySection = assetsInitialTab === 'all' || assetsInitialTab === 'memory';

  const draftValidation = useMemo(() => validateMemoryMarkdown(draft), [draft]);
  const requiresEmptyConfirm =
    editingEntry !== null &&
    draftValidation.isBlank &&
    editingEntry.content.trim().length > 0;

  useEffect(() => {
    if (isAssetsDirty) {
      if (unsavedDraftSource === null) {
        setUnsavedDraftSource('assets');
      }
    } else if (unsavedDraftSource === 'assets') {
      setUnsavedDraftSource(null);
    }
  }, [isAssetsDirty, unsavedDraftSource, setUnsavedDraftSource]);

  useEffect(() => {
    return () => {
      if (useAppStore.getState().unsavedDraftSource === 'assets') {
        setUnsavedDraftSource(null);
      }
    };
  }, [setUnsavedDraftSource]);

  const resetMemoryDraftState = useCallback((): void => {
    setEditingKey(null);
    setDraft('');
    setExternalConflict(null);
    setConfirmEmptySaveKey(null);
    editingSnapshotRef.current = null;
  }, []);

  useEffect(() => {
    if (!showMemorySection && editingKey !== null) {
      resetMemoryDraftState();
    }
  }, [showMemorySection, editingKey, resetMemoryDraftState]);

  useEffect(() => {
    if (!showRoutingSection && isRoutingDirty) {
      setIsRoutingDirty(false);
    }
  }, [showRoutingSection, isRoutingDirty]);

  const handleTabChange = useCallback(
    (next: 'all' | 'routing' | 'memory'): void => {
      if (next === assetsInitialTab) {
        return;
      }
      const nextShowRouting = next === 'all' || next === 'routing';
      const nextShowMemory = next === 'all' || next === 'memory';
      const hidesDirtyRouting = showRoutingSection && !nextShowRouting && isRoutingDirty;
      const hidesDirtyMemory = showMemorySection && !nextShowMemory && isMemoryDirty;

      const applyTab = (): void => {
        if (showRoutingSection && !nextShowRouting) {
          setIsRoutingDirty(false);
        }
        if (showMemorySection && !nextShowMemory) {
          resetMemoryDraftState();
        }
        setAssetsInitialTab(next);
        const stillHasRoutingDirty = nextShowRouting && isRoutingDirtyRef.current;
        const stillHasMemoryDirty = nextShowMemory && isMemoryDirtyRef.current;
        if (stillHasRoutingDirty || stillHasMemoryDirty) {
          setUnsavedDraftSource('assets');
        }
      };

      if (hidesDirtyRouting || hidesDirtyMemory) {
        requestGuardedAction(applyTab);
      } else {
        applyTab();
      }
    },
    [
      assetsInitialTab,
      showRoutingSection,
      showMemorySection,
      isRoutingDirty,
      isMemoryDirty,
      resetMemoryDraftState,
      setAssetsInitialTab,
      setUnsavedDraftSource,
      requestGuardedAction,
    ],
  );

  // Auto-focus inline editor on entry
  useEffect(() => {
    if (editingKey !== null && editorRef.current !== null) {
      editorRef.current.focus();
    }
  }, [editingKey]);

  const restoreEditButtonFocus = useCallback((docKey: string | null): void => {
    if (docKey === null || typeof globalThis.document === 'undefined') {
      return;
    }
    const restore = (): void => {
      const btn = globalThis.document.querySelector<HTMLElement>(
        `button[data-edit-key="${docKey}"]`,
      );
      btn?.focus();
    };
    if (typeof globalThis.requestAnimationFrame === 'function') {
      globalThis.requestAnimationFrame(restore);
    } else {
      setTimeout(restore, 0);
    }
  }, []);

  const startEdit = useCallback(
    (entry: DocEntry) => {
      if (savingKey !== null || editingKey === entry.key || workspaceId === null) {
        return;
      }
      const openDoc = (): void => {
        editingSnapshotRef.current = {
          key: entry.key,
          workspaceId,
          baseContent: entry.content,
          baseUpdatedAt: entry.updatedAt,
          baseRevision: currentRevisionForKey(entry.key),
        };
        setEditingKey(entry.key);
        setDraft(entry.content);
        setSavedKey(null);
        setExternalConflict(null);
        setConfirmEmptySaveKey(null);
        if (isRoutingDirtyRef.current) {
          setUnsavedDraftSource('assets');
        }
      };
      if (isMemoryDirty) {
        requestGuardedAction(openDoc);
      } else {
        openDoc();
      }
    },
    [
      savingKey,
      editingKey,
      workspaceId,
      isMemoryDirty,
      requestGuardedAction,
      currentRevisionForKey,
      setUnsavedDraftSource,
    ],
  );

  const cancelEdit = useCallback(() => {
    if (savingKey !== null) {
      return;
    }
    const closingKey = editingKeyRef.current;
    const closeEditor = (): void => {
      resetMemoryDraftState();
      restoreEditButtonFocus(closingKey);
      if (isRoutingDirtyRef.current) {
        setUnsavedDraftSource('assets');
      }
    };
    if (isMemoryDirty) {
      requestGuardedAction(closeEditor);
    } else {
      closeEditor();
    }
  }, [
    savingKey,
    isMemoryDirty,
    requestGuardedAction,
    resetMemoryDraftState,
    restoreEditButtonFocus,
    setUnsavedDraftSource,
  ]);

  // Inline editor Esc closes editor before exiting assets view
  useEffect(() => {
    if (editingEntry === null || typeof globalThis.window === 'undefined') {
      return;
    }
    const onKeyDown = (event: KeyboardEvent): void => {
      if (event.defaultPrevented || event.isComposing || event.keyCode === 229) {
        return;
      }
      if (event.key !== 'Escape') {
        return;
      }
      if (isModalOrPaletteOpen()) {
        return;
      }
      if (useAppStore.getState().activeView !== 'assets') {
        return;
      }
      if (savingKey !== null) {
        return;
      }
      event.preventDefault();
      event.stopPropagation();
      event.stopImmediatePropagation();
      cancelEdit();
    };
    globalThis.window.addEventListener('keydown', onKeyDown, true);
    return () => {
      globalThis.window.removeEventListener('keydown', onKeyDown, true);
    };
  }, [editingEntry, savingKey, cancelEdit]);

  const handleSave = useCallback(
    async (entry: DocEntry) => {
      const validation = validateMemoryMarkdown(draft);
      if (validation.exceedsLimit) {
        pushNotification(
          'error',
          '超出长度上限',
          `内容为 ${formatMemoryByteCount(validation.bytes)}，超过 ${formatMemoryByteCount(validation.maxBytes)} 上限。`,
        );
        return;
      }
      if (validation.isBlank && entry.content.trim().length > 0 && confirmEmptySaveKey !== entry.key) {
        setConfirmEmptySaveKey(entry.key);
        return;
      }
      const targetWorkspaceId = workspaceIdRef.current;
      const saveSeq = ++saveReqSeqRef.current;
      setSavingKey(entry.key);
      // Update snapshot revision before save so our own store revision bump doesn't flag external conflict
      const prevBaseRevision =
        editingSnapshotRef.current !== null && editingSnapshotRef.current.key === entry.key
          ? editingSnapshotRef.current.baseRevision
          : null;
      if (editingSnapshotRef.current !== null && editingSnapshotRef.current.key === entry.key) {
        editingSnapshotRef.current = {
          ...editingSnapshotRef.current,
          baseRevision: currentRevisionForKey(entry.key) + 1,
        };
      }
      try {
        await entry.save(draft);
        if (
          !isMountedRef.current ||
          saveSeq !== saveReqSeqRef.current ||
          workspaceIdRef.current !== targetWorkspaceId
        ) {
          return;
        }
        if (editingKeyRef.current === entry.key) {
          setEditingKey(null);
          setDraft('');
          setExternalConflict(null);
          setConfirmEmptySaveKey(null);
          editingSnapshotRef.current = null;
        }
        setSavedKey(entry.key);
        pushNotification('success', '已保存', '下一轮起生效。');
      } catch (err) {
        if (
          prevBaseRevision !== null &&
          editingSnapshotRef.current !== null &&
          editingSnapshotRef.current.key === entry.key
        ) {
          editingSnapshotRef.current = {
            ...editingSnapshotRef.current,
            baseRevision: prevBaseRevision,
          };
        }
        if (!isMountedRef.current || saveSeq !== saveReqSeqRef.current) {
          return;
        }
        pushNotification(
          'error',
          '保存失败',
          err instanceof Error ? err.message : '保存失败，内容未改动。',
        );
      } finally {
        if (isMountedRef.current && saveSeq === saveReqSeqRef.current) {
          setSavingKey(null);
        }
      }
    },
    [draft, confirmEmptySaveKey, currentRevisionForKey, pushNotification],
  );

  const handleCopyPath = useCallback(async (entryKey: string, fullPath: string) => {
    try {
      await globalThis.navigator?.clipboard?.writeText(fullPath);
      setCopiedPathKey(entryKey);
      setTimeout(() => {
        if (isMountedRef.current) {
          setCopiedPathKey((prev) => (prev === entryKey ? null : prev));
        }
      }, 2000);
    } catch {
      // Clipboard may be unavailable in restricted/test environments.
    }
  }, []);

  if (workspace === null) {
    return (
      <div className="assets-view" id="assets-view">
        <div className="assets-head">
          <h1>记忆与规则</h1>
          <p className="assets-sub">
            改这里的任何一条，都会改变 agent 下一次的行为。全部是明文 Markdown，没有向量黑盒。
          </p>
        </div>
        <EmptyState
          title="先选择一个工作区"
          description="记忆与规则按工作区保存：左侧选中一个工作区后，这里会出现它的工作区记忆与角色备忘。"
        />
      </div>
    );
  }

  const isLoadingInitial = (memoryLoading || memosLoading) && entries.length === 0;

  return (
    <div className="assets-view" id="assets-view">
      <div className="assets-head">
        <h1>记忆与规则</h1>
        <p className="assets-sub">
          在这里配置跨引擎任务委派路由组，并编辑工作区记忆与角色备忘；所有规则立即或下一轮起生效。
        </p>
        <div className="assets-tabs-bar">
          <SegmentedTabs<'all' | 'routing' | 'memory'>
            value={assetsInitialTab}
            ariaLabel="记忆与规则视图切换"
            items={[
              { value: 'all', label: '路由与记忆' },
              { value: 'routing', label: '委派路由组' },
              { value: 'memory', label: '记忆与备忘' },
            ]}
            onChange={handleTabChange}
          />
        </div>
        {showMemorySection ? (
          <details className="assets-honesty-disclosure">
            <summary className="assets-honesty-summary">审计字段缺口说明</summary>
            <p className="assets-honesty" id="assets-audit-note">
              审计字段目前只有「最后修改时间」与来源文件：修改者、影响回合数、谁在用都还没有后端记录，
              所以不显示；「注入范围」只按注入机制推导，不是使用记录。
            </p>
          </details>
        ) : null}
      </div>

      {showRoutingSection ? (
        <RoutingGroupEditor workspaceId={workspaceId} onDirtyChange={setIsRoutingDirty} />
      ) : null}

      {showMemorySection ? (
        <>
          {loadError !== null ? (
        <div className="assets-error" role="alert">
          <span>{loadError}</span>
          <Button
            size="sm"
            variant="ghost"
            loading={memoryLoading}
            onClick={() => {
              if (workspaceId !== null) {
                void fetchWorkspaceMemoryForId(workspaceId);
              }
            }}
          >
            <RefreshCw size={13} strokeWidth={1.6} />
            <span>重试</span>
          </Button>
        </div>
      ) : null}

      <div className="assets-list" id="assets-list">
        {entries.map((entry) => {
          const isEditing = editingKey === entry.key;
          const isThisSaving = savingKey === entry.key;
          const otherSaving = savingKey !== null && savingKey !== entry.key;
          const conflictHere =
            isEditing && externalConflict !== null && externalConflict.key === entry.key
              ? externalConflict
              : null;
          const shortPath = formatShortDocPath(entry.filePath);

          return (
            <section
              key={entry.key}
              className={`assets-doc${entry.agentDisabled ? ' assets-doc--disabled' : ''}`}
              data-doc-key={entry.key}
              aria-label={entry.title}
            >
              <header className="assets-doc__head">
                {entry.monogram !== undefined ? (
                  <span className="desk-mono-badge" aria-hidden="true">
                    {entry.monogram}
                  </span>
                ) : (
                  <BookOpen size={14} strokeWidth={1.5} aria-hidden="true" />
                )}
                <span className="assets-doc__title">{entry.title}</span>
                {entry.title.startsWith(entry.sourceLabel) ? null : (
                  <span className="chip">{entry.sourceLabel}</span>
                )}
                {entry.agentDisabled ? <span className="chip">角色已禁用</span> : null}

                <div className="assets-doc__head-actions">
                  {isEditing ? (
                    <>
                      <Button
                        size="sm"
                        variant="primary"
                        data-save-key={entry.key}
                        loading={isThisSaving}
                        disabled={isThisSaving || draftValidation.exceedsLimit}
                        onClick={() => {
                          void handleSave(entry);
                        }}
                      >
                        <Save size={14} strokeWidth={1.5} />
                        <span>
                          {confirmEmptySaveKey === entry.key ? '确认清空并保存' : '保存'}
                        </span>
                      </Button>
                      <Button
                        size="sm"
                        variant="ghost"
                        disabled={isThisSaving}
                        onClick={cancelEdit}
                      >
                        <Undo2 size={14} strokeWidth={1.5} />
                        <span>取消</span>
                      </Button>
                    </>
                  ) : (
                    <Button
                      size="sm"
                      data-edit-key={entry.key}
                      disabled={otherSaving}
                      onClick={() => startEdit(entry)}
                    >
                      <Pencil size={14} strokeWidth={1.5} />
                      <span>编辑</span>
                    </Button>
                  )}
                </div>
              </header>

              {isEditing ? (
                <div className="stack-xs">
                  {conflictHere !== null ? (
                    <div className="assets-conflict" role="alert" data-assets-conflict={entry.key}>
                      <div className="row-xs">
                        <AlertTriangle size={14} strokeWidth={1.6} aria-hidden="true" />
                        <span>
                          外部已更新此文档（{formatRelativeTime(conflictHere.latestUpdatedAt)}），你的草稿已保留。
                        </span>
                      </div>
                      <div className="row-xs">
                        <Button
                          size="sm"
                          variant="ghost"
                          disabled={isThisSaving}
                          onClick={() => {
                            setDraft(conflictHere.latestContent);
                            setExternalConflict(null);
                            if (editingSnapshotRef.current !== null) {
                              editingSnapshotRef.current = {
                                ...editingSnapshotRef.current,
                                baseContent: conflictHere.latestContent,
                                baseUpdatedAt: conflictHere.latestUpdatedAt,
                                baseRevision: currentRevisionForKey(entry.key),
                              };
                            }
                          }}
                        >
                          加载最新版本（放弃草稿）
                        </Button>
                      </div>
                    </div>
                  ) : null}

                  <textarea
                    ref={editorRef}
                    className="assets-doc__editor"
                    id={editorDomId(entry.key)}
                    data-editor-key={entry.key}
                    aria-label={`编辑 ${entry.title}`}
                    value={draft}
                    onChange={(e) => {
                      setDraft(e.target.value);
                      if (confirmEmptySaveKey !== null) {
                        setConfirmEmptySaveKey(null);
                      }
                    }}
                    rows={8}
                  />

                  <div className="assets-doc__editor-meta">
                    <span
                      className={`mono text-xs${draftValidation.exceedsLimit ? ' text-danger' : ' muted'}`}
                      data-byte-count={draftValidation.bytes}
                    >
                      {formatMemoryByteCount(draftValidation.bytes)} / 1 MiB
                    </span>
                    {draftValidation.exceedsLimit ? (
                      <span className="text-danger text-xs" role="alert">
                        超出 1 MiB（{draftValidation.maxBytes} 字节）上限，请精简后再保存。
                      </span>
                    ) : requiresEmptyConfirm ? (
                      <span className="text-danger text-xs" role="status">
                        {confirmEmptySaveKey === entry.key
                          ? '再次点击「确认清空并保存」将覆盖并清空原文档。'
                          : '当前内容为空，保存后将清空原文档内容。'}
                      </span>
                    ) : null}
                  </div>
                </div>
              ) : entry.content.trim().length > 0 ? (
                <pre className="assets-doc__body">{entry.content}</pre>
              ) : (
                /* 空文档不画带边框的 <pre> 盒子（否则整页都是「卡里套框」）：只留一行静音文字。 */
                <p className="assets-doc__empty">（空）</p>
              )}

              <div className="assets-doc__meta">
                <span className="assets-doc__used" data-field="injection-scope">
                  注入范围（按注入机制推导，非使用记录）：{entry.usedByLabel}
                </span>
                <span
                  className="assets-doc__updated"
                  data-updated-at={entry.updatedAt}
                  title={formatFullTimestamp(entry.updatedAt)}
                >
                  最后修改：{formatRelativeTime(entry.updatedAt)}
                </span>
                <span className="assets-doc__path-wrap">
                  <span className="assets-doc__path mono" title={entry.filePath}>
                    来源：{shortPath}
                  </span>
                  <button
                    type="button"
                    className="assets-doc__copy-path"
                    title={`复制完整路径：${entry.filePath}`}
                    aria-label={`复制 ${entry.title} 的完整文件路径`}
                    onClick={() => {
                      void handleCopyPath(entry.key, entry.filePath);
                    }}
                  >
                    {copiedPathKey === entry.key ? (
                      <Check size={12} strokeWidth={1.8} aria-hidden="true" />
                    ) : (
                      <Copy size={12} strokeWidth={1.6} aria-hidden="true" />
                    )}
                    <span>{copiedPathKey === entry.key ? '已复制' : '复制路径'}</span>
                  </button>
                </span>
              </div>

              {savedKey === entry.key ? (
                <footer className="assets-doc__foot">
                  <span className="assets-doc__saved" data-saved-key={entry.key}>
                    已保存，下一轮起生效
                  </span>
                </footer>
              ) : null}
            </section>
          );
        })}

        {isLoadingInitial ? (
          <div className="assets-loading">正在读取记忆与备忘…</div>
        ) : entries.length === 0 && loadError === null ? (
          <EmptyState
            title="当前还没有可显示的记忆文档"
            description="未能获取到工作区记忆或角色备忘，可点击下方重新读取。"
            action={
              <Button
                size="sm"
                onClick={() => {
                  if (workspaceId !== null) {
                    void fetchWorkspaceMemoryForId(workspaceId);
                    void fetchAgentMemos(rosterAgents);
                  }
                }}
              >
                <RefreshCw size={13} strokeWidth={1.6} />
                <span>重新读取</span>
              </Button>
            }
          />
        ) : null}
      </div>

      {workspace.repoPath !== null ? (
        <section className="assets-doc assets-doc--readonly" aria-label="仓库文档同步">
          <header className="assets-doc__head">
            <FileText size={14} strokeWidth={1.5} aria-hidden="true" />
            <span className="assets-doc__title">仓库文档同步</span>
            <span className="chip">只读</span>
          </header>
          <p className="assets-doc__note">
            AGENTS.md / CLAUDE.md 通过记忆同步参与上下文，不在这里单独编辑。
          </p>
          <div className="assets-doc__meta">
            <span>
              已链接的仓库文档：
              {workspace.linkedRepoDocPaths.length > 0 ? (
                <span className="mono">{workspace.linkedRepoDocPaths.join('、')}</span>
              ) : (
                '（无）'
              )}
            </span>
            <span>
              记忆同步来源：
              {memory?.syncedRepoDocPath ? (
                <span className="mono">{memory.syncedRepoDocPath}</span>
              ) : (
                '（未同步）'
              )}
            </span>
          </div>
        </section>
      ) : null}

      <details className="assets-doc assets-doc--readonly">
        <summary className="assets-doc__summary">技能与 MCP（本轮只读，不做管理）</summary>
        <div className="assets-skills">
          <div className="assets-skills__group">
            <span className="assets-doc__note">技能包</span>
            {skills.length === 0 ? (
              <span className="assets-doc__note">当前没有已登记的技能。</span>
            ) : (
              skills.map((skill) => (
                <div key={skill.id} className="assets-skill">
                  <span className="assets-skill__name mono">{skill.name}</span>
                  <span className="assets-skill__desc">{skill.description}</span>
                </div>
              ))
            )}
          </div>
          <div className="assets-skills__group" data-assets-mcp-list>
            <span className="assets-doc__note">MCP 服务（按角色挂载汇总，只读）</span>
            {uniqueMcpRefs.length === 0 ? (
              <span className="assets-doc__note">当前没有任何角色挂载外部 MCP 服务。</span>
            ) : (
              uniqueMcpRefs.map((mcp) => (
                <div key={mcp.key} className="assets-skill">
                  <span className="assets-skill__name mono">{mcp.id}</span>
                  <span className="chip">{mcp.transport}</span>
                  <span className="assets-skill__desc mono">{mcp.endpoint}</span>
                  <span className="assets-doc__note">（{mcp.agentNames.join('、')}）</span>
                </div>
              ))
            )}
          </div>
        </div>
      </details>

      {Object.keys(memoErrors).length > 0 ? (
        <div className="assets-error" role="alert">
          <span>
            部分角色备忘读取失败：
            {Object.entries(memoErrors)
              .map(([agentId, message]) => `${rosterAgents.find((a) => a.id === agentId)?.displayName ?? agentId}：${message}`)
              .join('；')}
          </span>
          <Button
            size="sm"
            variant="ghost"
            loading={memosLoading}
            onClick={() => {
              const failedAgents = rosterAgents.filter((a) => a.id in memoErrors);
              void fetchAgentMemos(failedAgents.length > 0 ? failedAgents : rosterAgents);
            }}
          >
            <RefreshCw size={13} strokeWidth={1.6} />
            <span>重试</span>
          </Button>
        </div>
      ) : null}
        </>
      ) : null}
    </div>
  );
}

