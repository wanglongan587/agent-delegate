import type { AgentMemo, RosterAgent, Workspace, WorkspaceMemory } from '@agent-delegate/contracts';
import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import {
  formatMemoryByteCount,
  validateMemoryMarkdown,
} from '../../shared/lib/workspace-memory.js';
import { getSharedApiClient, useAppStore } from '../../shared/state/app-store.js';
import {
  collectUniqueMcpRefs,
  type DocEntry,
  type EditingSnapshot,
  type ExternalConflict,
  isModalOrPaletteOpen,
} from './memory-rules-helpers.js';

export function useMemoryRulesController() {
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
        if (isMountedRef.current && seq === memoryReqSeqRef.current) setMemoryLoading(false);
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
      if (!isMountedRef.current || seq !== memoReqSeqRef.current) return;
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
          if (agent === undefined) return;
          if (r.status === 'fulfilled') delete next[agent.id];
          else next[agent.id] = r.reason instanceof Error ? r.reason.message : '读取角色备忘失败。';
        });
        return next;
      });
    } finally {
      if (isMountedRef.current && seq === memoReqSeqRef.current) setMemosLoading(false);
    }
  }, []);

  const rosterAgentIdsKey = useMemo(() => rosterAgents.map((a) => a.id).join(','), [rosterAgents]);

  useEffect(() => {
    if (workspaceId === null) {
      setMemosLoading(false);
      return;
    }
    void fetchAgentMemos(rosterAgentsRef.current);
  }, [workspaceId, rosterAgentIdsKey, fetchAgentMemos]);

  useEffect(() => {
    const storeEntries = Object.entries(agentMemosByAgentId);
    if (storeEntries.length === 0) return;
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
    if (workspace === null) return [];
    const list: DocEntry[] = [];
    if (memory !== null) {
      list.push({
        key: `ws:${workspace.id}`,
        kind: 'workspace',
        title: `工作区记忆 · ${workspace.name}`,
        sourceLabel: '工作区记忆',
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
      if (memo === undefined) continue;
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

  const uniqueMcpRefs = useMemo(() => collectUniqueMcpRefs(rosterAgents), [rosterAgents]);

  const currentRevisionForKey = useCallback(
    (key: string): number => {
      if (key.startsWith('ws:')) return workspaceMemoryRevisionByWorkspaceId[key.slice(3)] ?? 0;
      if (key.startsWith('memo:')) return memoRevisionByAgentId[key.slice(5)] ?? 0;
      return 0;
    },
    [workspaceMemoryRevisionByWorkspaceId, memoRevisionByAgentId],
  );

  useEffect(() => {
    const snap = editingSnapshotRef.current;
    if (
      snap === null ||
      editingKey === null ||
      snap.key !== editingKey ||
      savingKey === editingKey
    ) {
      return;
    }
    const currentEntry = entries.find((e) => e.key === editingKey);
    if (currentEntry === undefined) return;
    const revChanged = currentRevisionForKey(editingKey) > snap.baseRevision;
    const contentOrTimeChanged =
      currentEntry.updatedAt !== snap.baseUpdatedAt || currentEntry.content !== snap.baseContent;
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
  const showLessonsSection = assetsInitialTab === 'all' || assetsInitialTab === 'lessons';

  const draftValidation = useMemo(() => validateMemoryMarkdown(draft), [draft]);
  const requiresEmptyConfirm =
    editingEntry !== null && draftValidation.isBlank && editingEntry.content.trim().length > 0;

  useEffect(() => {
    if (isAssetsDirty) {
      if (unsavedDraftSource === null) setUnsavedDraftSource('assets');
    } else if (unsavedDraftSource === 'assets') {
      setUnsavedDraftSource(null);
    }
  }, [isAssetsDirty, unsavedDraftSource, setUnsavedDraftSource]);

  useEffect(() => {
    return () => {
      if (useAppStore.getState().unsavedDraftSource === 'assets') setUnsavedDraftSource(null);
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
    if (!showMemorySection && editingKey !== null) resetMemoryDraftState();
  }, [showMemorySection, editingKey, resetMemoryDraftState]);

  useEffect(() => {
    if (!showRoutingSection && isRoutingDirty) setIsRoutingDirty(false);
  }, [showRoutingSection, isRoutingDirty]);

  const handleTabChange = useCallback(
    (next: 'all' | 'routing' | 'memory' | 'lessons'): void => {
      if (next === assetsInitialTab) return;
      const nextShowRouting = next === 'all' || next === 'routing';
      const nextShowMemory = next === 'all' || next === 'memory';
      const hidesDirtyRouting = showRoutingSection && !nextShowRouting && isRoutingDirty;
      const hidesDirtyMemory = showMemorySection && !nextShowMemory && isMemoryDirty;

      const applyTab = (): void => {
        if (showRoutingSection && !nextShowRouting) setIsRoutingDirty(false);
        if (showMemorySection && !nextShowMemory) resetMemoryDraftState();
        setAssetsInitialTab(next);
        if (
          (nextShowRouting && isRoutingDirtyRef.current) ||
          (nextShowMemory && isMemoryDirtyRef.current)
        ) {
          setUnsavedDraftSource('assets');
        }
      };

      if (hidesDirtyRouting || hidesDirtyMemory) requestGuardedAction(applyTab);
      else applyTab();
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

  useEffect(() => {
    if (editingKey !== null && editorRef.current !== null) editorRef.current.focus();
  }, [editingKey]);

  const restoreEditButtonFocus = useCallback((docKey: string | null): void => {
    if (docKey === null || typeof globalThis.document === 'undefined') return;
    const restore = (): void => {
      globalThis.document.querySelector<HTMLElement>(`button[data-edit-key="${docKey}"]`)?.focus();
    };
    if (typeof globalThis.requestAnimationFrame === 'function')
      globalThis.requestAnimationFrame(restore);
    else setTimeout(restore, 0);
  }, []);

  const startEdit = useCallback(
    (entry: DocEntry) => {
      if (savingKey !== null || editingKey === entry.key || workspaceId === null) return;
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
        if (isRoutingDirtyRef.current) setUnsavedDraftSource('assets');
      };
      if (isMemoryDirty) requestGuardedAction(openDoc);
      else openDoc();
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
    if (savingKey !== null) return;
    const closingKey = editingKeyRef.current;
    const closeEditor = (): void => {
      resetMemoryDraftState();
      restoreEditButtonFocus(closingKey);
      if (isRoutingDirtyRef.current) setUnsavedDraftSource('assets');
    };
    if (isMemoryDirty) requestGuardedAction(closeEditor);
    else closeEditor();
  }, [
    savingKey,
    isMemoryDirty,
    requestGuardedAction,
    resetMemoryDraftState,
    restoreEditButtonFocus,
    setUnsavedDraftSource,
  ]);

  useEffect(() => {
    if (editingEntry === null || typeof globalThis.window === 'undefined') return;
    const onKeyDown = (event: KeyboardEvent): void => {
      if (event.defaultPrevented || event.isComposing || event.keyCode === 229) return;
      if (event.key !== 'Escape' || isModalOrPaletteOpen()) return;
      if (useAppStore.getState().activeView !== 'assets' || savingKey !== null) return;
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
      if (
        validation.isBlank &&
        entry.content.trim().length > 0 &&
        confirmEmptySaveKey !== entry.key
      ) {
        setConfirmEmptySaveKey(entry.key);
        return;
      }
      const targetWorkspaceId = workspaceIdRef.current;
      const saveSeq = ++saveReqSeqRef.current;
      setSavingKey(entry.key);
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
        if (!isMountedRef.current || saveSeq !== saveReqSeqRef.current) return;
        pushNotification(
          'error',
          '保存失败',
          err instanceof Error ? err.message : '保存失败，内容未改动。',
        );
      } finally {
        if (isMountedRef.current && saveSeq === saveReqSeqRef.current) setSavingKey(null);
      }
    },
    [draft, confirmEmptySaveKey, currentRevisionForKey, pushNotification],
  );

  const handleCopyPath = useCallback(async (entryKey: string, fullPath: string) => {
    try {
      await globalThis.navigator?.clipboard?.writeText(fullPath);
      setCopiedPathKey(entryKey);
      setTimeout(() => {
        if (isMountedRef.current) setCopiedPathKey((prev) => (prev === entryKey ? null : prev));
      }, 2000);
    } catch {
      // Clipboard may be unavailable in restricted/test environments.
    }
  }, []);

  const acceptExternalConflict = useCallback(
    (conflict: ExternalConflict) => {
      setDraft(conflict.latestContent);
      setExternalConflict(null);
      if (editingSnapshotRef.current !== null) {
        editingSnapshotRef.current = {
          ...editingSnapshotRef.current,
          baseContent: conflict.latestContent,
          baseUpdatedAt: conflict.latestUpdatedAt,
          baseRevision: currentRevisionForKey(conflict.key),
        };
      }
    },
    [currentRevisionForKey],
  );

  return {
    workspace,
    workspaceId,
    memory,
    assetsInitialTab,
    rosterAgents,
    skills,
    entries,
    uniqueMcpRefs,
    memoErrors,
    memoryLoading,
    memosLoading,
    editingKey,
    draft,
    setDraft,
    savingKey,
    savedKey,
    loadError,
    copiedPathKey,
    confirmEmptySaveKey,
    setConfirmEmptySaveKey,
    externalConflict,
    setIsRoutingDirty,
    showRoutingSection,
    showMemorySection,
    showLessonsSection,
    draftValidation,
    requiresEmptyConfirm,
    editorRef,
    fetchWorkspaceMemoryForId,
    fetchAgentMemos,
    handleTabChange,
    startEdit,
    cancelEdit,
    handleSave,
    handleCopyPath,
    acceptExternalConflict,
  };
}
