import {
  type AdapterId,
  type AgentStance,
  DEFAULT_AGENT_STANCE,
  getEngineAvailability,
  type ReasoningEffort,
  type RoleExecutionTarget,
  type RolePermissionMode,
  type RosterAgent,
  supportsPlannerMcp,
  type TrustMode,
} from '@agent-delegate/contracts';
import { type FormEvent, useEffect, useMemo, useRef, useState } from 'react';
import { selectAvailableEngine } from '../../shared/lib/engine-availability.js';
import { useIsNarrowViewport } from '../../shared/lib/viewport-focus.js';
import { getSharedApiClient, useAppStore } from '../../shared/state/app-store.js';
import {
  CUSTOM_MODEL_OPTION,
  defaultSupportedEfforts,
  deriveSpecialtySummary,
  plannerIncompatibleMessage,
  type RosterErrorState,
  sameStringList,
  TRUST_MODE_SPECS,
} from './roster-specs.js';

export function useRosterEditorController() {
  const authStatus = useAppStore((s) => s.authStatus);
  const rosterAgents = useAppStore((s) => s.rosterAgents);
  const skills = useAppStore((s) => s.skills);
  const driversModels = useAppStore((s) => s.driversModels);
  const doctorReport = useAppStore((s) => s.doctorReport);
  const doctorScanning = useAppStore((s) => s.doctorScanning);
  const pendingRosterAgentId = useAppStore((s) => s.pendingRosterAgentId);
  const agentMemosByAgentId = useAppStore((s) => s.agentMemosByAgentId);
  const memoRevisionByAgentId = useAppStore((s) => s.memoRevisionByAgentId);

  const loadDriversModels = useAppStore((s) => s.loadDriversModels);
  const createRosterAgent = useAppStore((s) => s.createRosterAgent);
  const updateRosterAgent = useAppStore((s) => s.updateRosterAgent);
  const deleteRosterAgent = useAppStore((s) => s.deleteRosterAgent);
  const setPendingRosterAgentId = useAppStore((s) => s.setPendingRosterAgentId);
  const setUnsavedDraftSource = useAppStore((s) => s.setUnsavedDraftSource);
  const requestGuardedAction = useAppStore((s) => s.requestGuardedAction);
  const openSettings = useAppStore((s) => s.openSettings);
  const pushNotification = useAppStore((s) => s.pushNotification);

  const isNarrowViewport = useIsNarrowViewport();

  const [selectedRosterId, setSelectedRosterId] = useState<string | null>(
    () => pendingRosterAgentId,
  );
  const [creatingRoster, setCreatingRoster] = useState(false);
  const [narrowView, setNarrowView] = useState<'list' | 'detail'>(() =>
    pendingRosterAgentId !== null ? 'detail' : 'list',
  );
  const [rosterName, setRosterName] = useState('');
  const [rosterSpecialty, setRosterSpecialty] = useState('');
  const [rosterPermissionMode, setRosterPermissionMode] =
    useState<RolePermissionMode>('workspace_write');
  const [rosterExecutionTarget, setRosterExecutionTarget] =
    useState<RoleExecutionTarget>('headless_cli');
  const [rosterAdapter, setRosterAdapter] = useState<AdapterId>('claude-code');
  const [rosterCanDelegate, setRosterCanDelegate] = useState(false);
  const [rosterModel, setRosterModel] = useState('');
  const [useCustomModelInput, setUseCustomModelInput] = useState(false);
  const [rosterEffort, setRosterEffort] = useState<ReasoningEffort>('medium');
  const [rosterPrompt, setRosterPrompt] = useState('');
  const [rosterTrustMode, setRosterTrustMode] = useState<TrustMode>('sandbox_smart');
  const [rosterStance, setRosterStance] = useState<AgentStance>(DEFAULT_AGENT_STANCE);
  const [rosterSkillIds, setRosterSkillIds] = useState<readonly string[]>([]);
  const [rosterMemo, setRosterMemo] = useState('');
  const [memoOriginal, setMemoOriginal] = useState('');
  const [memoUpdatedAt, setMemoUpdatedAt] = useState<string | null>(null);
  const [memoLoading, setMemoLoading] = useState(false);
  const [memoError, setMemoError] = useState<string | null>(null);
  const [memoExternalNotice, setMemoExternalNotice] = useState<string | null>(null);
  const [rosterEnabled, setRosterEnabled] = useState(true);
  const [advancedOpen, setAdvancedOpen] = useState(false);
  const [confirmDeleteRosterId, setConfirmDeleteRosterId] = useState<string | null>(null);
  const [rosterBusy, setRosterBusy] = useState(false);
  const [rosterError, setRosterError] = useState<RosterErrorState | null>(null);
  const [savedFeedback, setSavedFeedback] = useState<string | null>(null);
  const [partialMemoWarning, setPartialMemoWarning] = useState<string | null>(null);
  const [memoRetrying, setMemoRetrying] = useState(false);

  const listScrollerRef = useRef<HTMLDivElement | null>(null);
  const savedListScrollTopRef = useRef(0);
  const detailScrollerRef = useRef<HTMLDivElement | null>(null);
  const memoReqSeqRef = useRef(0);
  const memoTargetAgentIdRef = useRef<string | null>(null);
  const skipInitialMemoGetForAgentIdRef = useRef<string | null>(null);
  const preservePostCreateFeedbackRef = useRef(false);
  const saveReqSeqRef = useRef(0);

  useEffect(() => {
    if (driversModels === null && authStatus === 'authenticated') {
      void loadDriversModels(false).catch(() => {});
    }
  }, [driversModels, authStatus, loadDriversModels]);

  const doctorFetchAttemptedRef = useRef(false);
  useEffect(() => {
    if (
      doctorReport !== null ||
      doctorScanning ||
      authStatus !== 'authenticated' ||
      doctorFetchAttemptedRef.current
    ) {
      return;
    }
    doctorFetchAttemptedRef.current = true;
    const api = getSharedApiClient();
    if (typeof api.getDoctor !== 'function') {
      return;
    }
    void api
      .getDoctor()
      .then((report) => {
        if (
          report !== undefined &&
          report !== null &&
          Array.isArray(report.adapters) &&
          useAppStore.getState().doctorReport === null
        ) {
          useAppStore.setState({ doctorReport: report });
        }
      })
      .catch(() => {});
  }, [doctorReport, doctorScanning, authStatus]);

  useEffect(() => {
    if (pendingRosterAgentId === null) {
      return;
    }
    const matched = rosterAgents.find((a) => a.id === pendingRosterAgentId);
    if (matched !== undefined) {
      setCreatingRoster(false);
      setSelectedRosterId(matched.id);
      setNarrowView('detail');
      hydrateFormFromAgent(matched);
      setPendingRosterAgentId(null);
      if (typeof globalThis.requestAnimationFrame === 'function') {
        globalThis.requestAnimationFrame(() => {
          listScrollerRef.current
            ?.querySelector<HTMLElement>(`[data-agent-id="${matched.id}"]`)
            ?.scrollIntoView?.({ block: 'nearest' });
        });
      }
    } else if (rosterAgents.length > 0) {
      setPendingRosterAgentId(null);
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [pendingRosterAgentId, rosterAgents, setPendingRosterAgentId]);

  const selectedAgent: RosterAgent | null = useMemo(
    () => rosterAgents.find((a) => a.id === selectedRosterId) ?? rosterAgents[0] ?? null,
    [rosterAgents, selectedRosterId],
  );

  const skillById = useMemo(() => {
    const map = new Map<string, (typeof skills)[number]>();
    for (const sk of skills) {
      map.set(sk.id, sk);
    }
    return map;
  }, [skills]);

  const displaySkillItems = useMemo(() => {
    const items = skills.map((sk) => ({
      id: sk.id,
      name: sk.name,
      bound: rosterSkillIds.includes(sk.id),
    }));
    for (const skillId of rosterSkillIds) {
      if (!skillById.has(skillId)) {
        items.push({ id: skillId, name: skillId, bound: true });
      }
    }
    return items;
  }, [skills, rosterSkillIds, skillById]);

  const engineProbeByAdapter = useMemo(() => {
    const map = new Map<AdapterId, NonNullable<typeof driversModels>['engines'][number]>();
    for (const eng of driversModels?.engines ?? []) {
      map.set(eng.adapterId, eng);
    }
    return map;
  }, [driversModels]);

  const engineProbe = engineProbeByAdapter.get(rosterAdapter);
  const engineAvailability =
    engineProbe !== undefined ? getEngineAvailability(engineProbe) : null;
  const boundEngineUnavailable = engineAvailability !== null && !engineAvailability.usable;
  const plannerMcpSupported = supportsPlannerMcp(rosterAdapter, doctorReport);
  const plannerCapabilityChecking =
    rosterCanDelegate && !plannerMcpSupported && doctorReport === null && doctorScanning;
  const plannerIncompatible =
    rosterCanDelegate && !plannerMcpSupported && !plannerCapabilityChecking;
  const forceAdvancedOpen = plannerIncompatible || plannerCapabilityChecking;
  const effectiveAdvancedOpen = advancedOpen || forceAdvancedOpen;
  const fallbackEngine = useMemo(() => {
    if (!boundEngineUnavailable || driversModels === null) {
      return null;
    }
    const candidates = rosterCanDelegate
      ? driversModels.engines.filter((e) => supportsPlannerMcp(e.adapterId, doctorReport))
      : driversModels.engines;
    const picked = selectAvailableEngine(candidates, rosterAdapter);
    if (picked === null) {
      return null;
    }
    return driversModels.engines.find((e) => e.adapterId === picked.adapterId) ?? null;
  }, [boundEngineUnavailable, driversModels, doctorReport, rosterAdapter, rosterCanDelegate]);

  const supportedEfforts: readonly ReasoningEffort[] = useMemo(
    () => (engineProbe !== undefined ? engineProbe.supportedEfforts : defaultSupportedEfforts(rosterAdapter)),
    [engineProbe, rosterAdapter],
  );

  const effectiveRosterEffort: ReasoningEffort = useMemo(() => {
    if (supportedEfforts.length === 0 || supportedEfforts.includes(rosterEffort)) {
      return rosterEffort;
    }
    return supportedEfforts.includes('high')
      ? 'high'
      : (supportedEfforts[supportedEfforts.length - 1] ?? 'medium');
  }, [supportedEfforts, rosterEffort]);

  const probedModels: readonly string[] = engineProbe?.models ?? [];

  function hydrateFormFromAgent(agent: RosterAgent): void {
    const model = agent.model ?? '';
    setRosterName(agent.displayName);
    setRosterSpecialty(agent.specialtySummary ?? '');
    setRosterPermissionMode(agent.permissionMode ?? 'workspace_write');
    setRosterExecutionTarget(agent.executionTarget ?? 'headless_cli');
    setRosterAdapter(agent.adapterId);
    setRosterCanDelegate(agent.canDelegate);
    setRosterModel(model);
    const probe = driversModels?.engines.find((e) => e.adapterId === agent.adapterId);
    const modelsForAgent = probe?.models ?? [];
    setUseCustomModelInput(model.length > 0 && !modelsForAgent.includes(model));
    setRosterEffort(agent.reasoningEffort ?? 'medium');
    setRosterPrompt(agent.personaPrompt ?? '');
    setRosterTrustMode(agent.defaultTrustMode ?? 'sandbox_smart');
    setRosterStance(agent.defaultStance ?? DEFAULT_AGENT_STANCE);
    setRosterSkillIds([...(agent.skillIds ?? [])]);
    setRosterEnabled(agent.enabled);
    setAdvancedOpen(false);
    setConfirmDeleteRosterId(null);
    setRosterError(null);
    if (preservePostCreateFeedbackRef.current) {
      preservePostCreateFeedbackRef.current = false;
    } else {
      setSavedFeedback(null);
      setPartialMemoWarning(null);
    }
    setMemoExternalNotice(null);
  }

  const selectedAgentId = selectedAgent?.id ?? null;
  useEffect(() => {
    if (creatingRoster || selectedAgent === null) return;
    hydrateFormFromAgent(selectedAgent);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [creatingRoster, selectedAgentId]);

  useEffect(() => {
    if (creatingRoster || selectedAgent === null) return;
    const model = selectedAgent.model ?? '';
    const probe = driversModels?.engines.find((e) => e.adapterId === selectedAgent.adapterId);
    const modelsForAgent = probe?.models ?? [];
    setUseCustomModelInput(model.length > 0 && !modelsForAgent.includes(model));
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [creatingRoster, selectedAgentId, driversModels]);

  useEffect(() => {
    if (creatingRoster || selectedAgentId === null) {
      memoReqSeqRef.current += 1;
      memoTargetAgentIdRef.current = null;
      setRosterMemo('');
      setMemoOriginal('');
      setMemoUpdatedAt(null);
      setMemoError(null);
      setMemoExternalNotice(null);
      setMemoLoading(false);
      return;
    }
    if (skipInitialMemoGetForAgentIdRef.current === selectedAgentId) {
      skipInitialMemoGetForAgentIdRef.current = null;
      memoTargetAgentIdRef.current = selectedAgentId;
      setMemoLoading(false);
      return;
    }
    let cancelled = false;
    const reqSeq = ++memoReqSeqRef.current;
    memoTargetAgentIdRef.current = selectedAgentId;
    setRosterMemo('');
    setMemoOriginal('');
    setMemoUpdatedAt(null);
    setMemoError(null);
    setMemoExternalNotice(null);
    setMemoLoading(true);
    void (async () => {
      try {
        const res = await getSharedApiClient().getAgentMemo(selectedAgentId);
        if (
          !cancelled &&
          reqSeq === memoReqSeqRef.current &&
          memoTargetAgentIdRef.current === selectedAgentId &&
          res?.memo !== undefined
        ) {
          setRosterMemo(res.memo.contentMarkdown);
          setMemoOriginal(res.memo.contentMarkdown);
          setMemoUpdatedAt(res.memo.updatedAt);
        }
      } catch (err) {
        if (!cancelled && reqSeq === memoReqSeqRef.current && memoTargetAgentIdRef.current === selectedAgentId) {
          setMemoError(err instanceof Error ? err.message : '读取角色备忘失败。');
        }
      } finally {
        if (!cancelled && reqSeq === memoReqSeqRef.current) setMemoLoading(false);
      }
    })();
    return () => {
      cancelled = true;
    };
  }, [creatingRoster, selectedAgentId]);

  const selectedAgentMemoRev =
    selectedAgentId !== null ? (memoRevisionByAgentId[selectedAgentId] ?? 0) : 0;
  useEffect(() => {
    if (creatingRoster || selectedAgentId === null || selectedAgentMemoRev === 0) return;
    const storeMemo = agentMemosByAgentId[selectedAgentId];
    if (storeMemo === undefined) return;
    if (rosterMemo === memoOriginal) {
      setRosterMemo(storeMemo.contentMarkdown);
      setMemoOriginal(storeMemo.contentMarkdown);
      setMemoUpdatedAt(storeMemo.updatedAt);
      setMemoExternalNotice(null);
    } else if (storeMemo.contentMarkdown !== rosterMemo) {
      setMemoOriginal(storeMemo.contentMarkdown);
      setMemoUpdatedAt(storeMemo.updatedAt);
      setMemoExternalNotice('该角色备忘已被外部更新，你当前的编辑草稿已保留。');
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [creatingRoster, selectedAgentId, selectedAgentMemoRev]);

  const isDirty = useMemo(() => {
    if (creatingRoster) {
      return (
        rosterName.trim().length > 0 ||
        rosterSpecialty.trim().length > 0 ||
        rosterPermissionMode !== 'workspace_write' ||
        rosterExecutionTarget !== 'headless_cli' ||
        rosterModel.trim().length > 0 ||
        rosterPrompt.trim().length > 0 ||
        rosterMemo.trim().length > 0 ||
        rosterSkillIds.length > 0 ||
        rosterTrustMode !== 'sandbox_smart' ||
        rosterAdapter !== 'claude-code' ||
        rosterStance !== DEFAULT_AGENT_STANCE ||
        effectiveRosterEffort !== 'medium' ||
        !rosterEnabled ||
        rosterCanDelegate !== false
      );
    }
    if (selectedAgent === null) return false;
    return (
      rosterName !== selectedAgent.displayName ||
      rosterSpecialty !== (selectedAgent.specialtySummary ?? '') ||
      rosterPermissionMode !== (selectedAgent.permissionMode ?? 'workspace_write') ||
      rosterExecutionTarget !== (selectedAgent.executionTarget ?? 'headless_cli') ||
      rosterAdapter !== selectedAgent.adapterId ||
      rosterCanDelegate !== selectedAgent.canDelegate ||
      rosterModel.trim() !== (selectedAgent.model ?? '') ||
      effectiveRosterEffort !== (selectedAgent.reasoningEffort ?? 'medium') ||
      rosterPrompt !== selectedAgent.personaPrompt ||
      rosterTrustMode !== selectedAgent.defaultTrustMode ||
      rosterStance !== (selectedAgent.defaultStance ?? DEFAULT_AGENT_STANCE) ||
      rosterEnabled !== selectedAgent.enabled ||
      !sameStringList(rosterSkillIds, selectedAgent.skillIds) ||
      rosterMemo !== memoOriginal
    );
  }, [
    creatingRoster,
    selectedAgent,
    rosterName,
    rosterSpecialty,
    rosterPermissionMode,
    rosterExecutionTarget,
    rosterAdapter,
    rosterCanDelegate,
    rosterModel,
    effectiveRosterEffort,
    rosterPrompt,
    rosterTrustMode,
    rosterStance,
    rosterEnabled,
    rosterSkillIds,
    rosterMemo,
    memoOriginal,
  ]);

  useEffect(() => {
    setUnsavedDraftSource(isDirty ? 'roster' : null);
    return () => {
      setUnsavedDraftSource(null);
    };
  }, [isDirty, setUnsavedDraftSource]);

  useEffect(() => {
    if (isDirty && savedFeedback !== null) setSavedFeedback(null);
  }, [isDirty, savedFeedback]);

  function openNewRosterFormUnchecked(): void {
    memoReqSeqRef.current += 1;
    memoTargetAgentIdRef.current = null;
    setCreatingRoster(true);
    setNarrowView('detail');
    setConfirmDeleteRosterId(null);
    setRosterError(null);
    setSavedFeedback(null);
    setPartialMemoWarning(null);
    setRosterName('');
    setRosterSpecialty('');
    setRosterPermissionMode('workspace_write');
    setRosterExecutionTarget('headless_cli');
    setRosterAdapter('claude-code');
    setRosterCanDelegate(false);
    setRosterModel('');
    setUseCustomModelInput(false);
    setRosterEffort('medium');
    setRosterPrompt('');
    setRosterTrustMode('sandbox_smart');
    setRosterStance(DEFAULT_AGENT_STANCE);
    setRosterSkillIds([]);
    setRosterMemo('');
    setMemoOriginal('');
    setMemoUpdatedAt(null);
    setMemoError(null);
    setMemoExternalNotice(null);
    setMemoLoading(false);
    setRosterEnabled(true);
    setAdvancedOpen(false);
  }

  function startNewRosterForm(): void {
    if (rosterBusy) return;
    requestGuardedAction(openNewRosterFormUnchecked);
  }

  function handleSelectRoleRow(agentId: string): void {
    if (rosterBusy) return;
    if (!creatingRoster && selectedAgent?.id === agentId) {
      if (isNarrowViewport) {
        savedListScrollTopRef.current = listScrollerRef.current?.scrollTop ?? 0;
        setNarrowView('detail');
      }
      return;
    }
    requestGuardedAction(() => {
      if (isNarrowViewport) savedListScrollTopRef.current = listScrollerRef.current?.scrollTop ?? 0;
      setCreatingRoster(false);
      setSelectedRosterId(agentId);
      setNarrowView('detail');
      if (!isNarrowViewport) {
        const scrollToDetailIfAbove = (): void => {
          const detailEl = detailScrollerRef.current;
          const shellEl = detailEl?.closest('.settings-shell');
          if (detailEl && shellEl && detailEl.getBoundingClientRect().top < shellEl.getBoundingClientRect().top) {
            detailEl.scrollIntoView?.({ block: 'nearest' });
          }
        };
        if (typeof globalThis.requestAnimationFrame === 'function') globalThis.requestAnimationFrame(scrollToDetailIfAbove);
        else setTimeout(scrollToDetailIfAbove, 0);
      }
    });
  }

  function handleNarrowBackToList(): void {
    if (rosterBusy) return;
    requestGuardedAction(() => {
      const targetId = selectedAgentId;
      setCreatingRoster(false);
      setNarrowView('list');
      const restore = (): void => {
        if (listScrollerRef.current !== null) listScrollerRef.current.scrollTop = savedListScrollTopRef.current;
        if (targetId !== null) {
          listScrollerRef.current?.querySelector<HTMLElement>(`button[data-agent-id="${targetId}"]`)?.focus();
        }
      };
      if (typeof globalThis.requestAnimationFrame === 'function') globalThis.requestAnimationFrame(restore);
      else setTimeout(restore, 0);
    });
  }

  function handleResetDraft(): void {
    if (creatingRoster) {
      openNewRosterFormUnchecked();
      return;
    }
    if (selectedAgent !== null) {
      hydrateFormFromAgent(selectedAgent);
      setRosterMemo(memoOriginal);
    }
  }

  function handleToggleSkill(skillId: string): void {
    if (skillId.length === 0) return;
    setRosterSkillIds((prev) => (prev.includes(skillId) ? prev.filter((id) => id !== skillId) : [...prev, skillId]));
  }

  async function saveMemoBestEffort(agentId: string, content: string, force: boolean): Promise<string | null> {
    if (!force && content === memoOriginal) return null;
    const reqSeq = ++memoReqSeqRef.current;
    memoTargetAgentIdRef.current = agentId;
    try {
      const res = await getSharedApiClient().updateAgentMemo(agentId, { contentMarkdown: content });
      if (reqSeq === memoReqSeqRef.current && memoTargetAgentIdRef.current === agentId) {
        setRosterMemo(res.memo.contentMarkdown);
        setMemoOriginal(res.memo.contentMarkdown);
        setMemoUpdatedAt(res.memo.updatedAt);
        setMemoError(null);
        setMemoExternalNotice(null);
        setPartialMemoWarning(null);
      }
      return null;
    } catch (err) {
      const message = err instanceof Error ? err.message : '保存角色备忘失败。';
      if (reqSeq === memoReqSeqRef.current && memoTargetAgentIdRef.current === agentId) setMemoError(message);
      return message;
    }
  }

  async function handleRetryMemoOnly(agentId: string): Promise<void> {
    setMemoRetrying(true);
    try {
      const err = await saveMemoBestEffort(agentId, rosterMemo, true);
      if (err === null) {
        setPartialMemoWarning(null);
        setSavedFeedback('备忘已保存，下一轮起生效');
        pushNotification('success', '备忘已保存', '角色备忘已保存，下一轮起生效。');
      } else {
        pushNotification('warning', '备忘未保存', err);
      }
    } finally {
      setMemoRetrying(false);
    }
  }

  async function saveRosterCore(): Promise<void> {
    const trimmedName = rosterName.trim();
    if (trimmedName.length === 0) {
      setRosterError({ message: '角色名称不能为空。', retryable: false });
      return;
    }
    if (plannerCapabilityChecking) {
      setRosterError({ message: '正在检测本地引擎的 Planner MCP 能力，请稍候。', retryable: false });
      return;
    }
    if (plannerIncompatible) {
      setRosterError({ message: plannerIncompatibleMessage(rosterAdapter), retryable: false });
      return;
    }
    const saveSeq = ++saveReqSeqRef.current;
    const isCreating = creatingRoster || selectedAgent === null;
    const targetAgentId = selectedAgent?.id ?? null;
    setRosterBusy(true);
    setRosterError(null);
    setSavedFeedback(null);
    setPartialMemoWarning(null);
    const derivedSummary = rosterSpecialty.trim() || deriveSpecialtySummary(rosterPrompt);
    try {
      if (isCreating) {
        const created = await createRosterAgent({
          displayName: trimmedName,
          adapterId: rosterAdapter,
          model: rosterModel.trim().length > 0 ? rosterModel.trim() : null,
          reasoningEffort: effectiveRosterEffort,
          personaPrompt: rosterPrompt,
          specialtySummary: derivedSummary,
          permissionMode: rosterPermissionMode,
          executionTarget: rosterExecutionTarget,
          canDelegate: rosterCanDelegate,
          defaultTrustMode: rosterTrustMode,
          defaultStance: rosterStance,
          domain: 'engineering',
          skillIds: [...rosterSkillIds],
          enabled: rosterEnabled,
        });
        if (saveSeq !== saveReqSeqRef.current) return;
        skipInitialMemoGetForAgentIdRef.current = created.id;
        memoTargetAgentIdRef.current = created.id;
        const createdMemoError = await saveMemoBestEffort(created.id, rosterMemo, true);
        if (saveSeq !== saveReqSeqRef.current) return;
        preservePostCreateFeedbackRef.current = true;
        setCreatingRoster(false);
        setSelectedRosterId(created.id);
        setRosterSkillIds([...created.skillIds]);
        const trustLabel = TRUST_MODE_SPECS[created.defaultTrustMode].label;
        if (createdMemoError !== null) {
          setPartialMemoWarning(`已创建「${created.displayName}」（${trustLabel} · 已绑定 ${created.skillIds.length} 项技能），但备忘保存失败：${createdMemoError}`);
          pushNotification('warning', '备忘未保存', createdMemoError);
        } else {
          setSavedFeedback(`已创建「${created.displayName}」（${trustLabel} · 已绑定 ${created.skillIds.length} 项技能）`);
          pushNotification('success', '已创建角色', `已添加智能体角色「${created.displayName}」。`);
        }
      } else if (targetAgentId !== null && selectedAgent !== null) {
        const updated = await updateRosterAgent(targetAgentId, {
          displayName: trimmedName,
          adapterId: rosterAdapter,
          model: rosterModel.trim().length > 0 ? rosterModel.trim() : null,
          reasoningEffort: effectiveRosterEffort,
          personaPrompt: rosterPrompt,
          specialtySummary: derivedSummary || selectedAgent.specialtySummary,
          permissionMode: rosterPermissionMode,
          executionTarget: rosterExecutionTarget,
          canDelegate: rosterCanDelegate,
          defaultTrustMode: rosterTrustMode,
          defaultStance: rosterStance,
          domain: selectedAgent.domain,
          skillIds: [...rosterSkillIds],
          enabled: rosterEnabled,
        });
        if (saveSeq !== saveReqSeqRef.current) return;
        setRosterSkillIds([...updated.skillIds]);
        const trustLabel = TRUST_MODE_SPECS[updated.defaultTrustMode].label;
        const memoSaveError = await saveMemoBestEffort(targetAgentId, rosterMemo, false);
        if (saveSeq !== saveReqSeqRef.current) return;
        if (memoSaveError !== null) {
          setPartialMemoWarning(`已保存「${updated.displayName}」角色配置（${trustLabel} · 已绑定 ${updated.skillIds.length} 项技能），但备忘保存失败：${memoSaveError}`);
          pushNotification('warning', '备忘未保存', memoSaveError);
        } else {
          setSavedFeedback(`已保存「${updated.displayName}」配置（${trustLabel} · 已绑定 ${updated.skillIds.length} 项技能）`);
          pushNotification('success', '角色已更新', `已保存「${updated.displayName}」的配置。`);
        }
      }
    } catch (err) {
      if (saveSeq === saveReqSeqRef.current) {
        setRosterError({ message: err instanceof Error ? err.message : '保存角色失败。', retryable: true });
      }
    } finally {
      if (saveSeq === saveReqSeqRef.current) setRosterBusy(false);
    }
  }

  async function handleSaveRoster(event: FormEvent<HTMLFormElement>): Promise<void> {
    event.preventDefault();
    await saveRosterCore();
  }

  async function handleToggleRosterEnabled(agent: RosterAgent): Promise<void> {
    setRosterBusy(true);
    setRosterError(null);
    try {
      const updated = await updateRosterAgent(agent.id, { enabled: !agent.enabled });
      setRosterEnabled(updated.enabled);
    } catch (err) {
      setRosterError({ message: err instanceof Error ? err.message : '切换启用状态失败。', retryable: false });
    } finally {
      setRosterBusy(false);
    }
  }

  async function handleConfirmDeleteRoster(agent: RosterAgent): Promise<void> {
    setRosterBusy(true);
    setRosterError(null);
    try {
      await deleteRosterAgent(agent.id);
      setConfirmDeleteRosterId(null);
      setSelectedRosterId(null);
      setNarrowView('list');
      pushNotification('info', '角色已删除', `已移除角色「${agent.displayName}」。`);
    } catch (err) {
      setRosterError({ message: err instanceof Error ? err.message : '删除角色失败。', retryable: false });
    } finally {
      setRosterBusy(false);
    }
  }

  const selectValue = useCustomModelInput ? CUSTOM_MODEL_OPTION : probedModels.includes(rosterModel) ? rosterModel : '';

  return {
    rosterAgents,
    selectedAgent,
    creatingRoster,
    setCreatingRoster,
    narrowView,
    isNarrowViewport,
    rosterName,
    setRosterName,
    rosterSpecialty,
    setRosterSpecialty,
    rosterPermissionMode,
    setRosterPermissionMode,
    rosterExecutionTarget,
    setRosterExecutionTarget,
    rosterAdapter,
    setRosterAdapter,
    rosterCanDelegate,
    setRosterCanDelegate,
    rosterModel,
    setRosterModel,
    useCustomModelInput,
    setUseCustomModelInput,
    setRosterEffort,
    effectiveRosterEffort,
    supportedEfforts,
    probedModels,
    selectValue,
    rosterPrompt,
    setRosterPrompt,
    rosterTrustMode,
    setRosterTrustMode,
    rosterStance,
    setRosterStance,
    displaySkillItems,
    rosterMemo,
    setRosterMemo,
    memoUpdatedAt,
    memoLoading,
    memoError,
    memoExternalNotice,
    advancedOpen,
    setAdvancedOpen,
    effectiveAdvancedOpen,
    forceAdvancedOpen,
    confirmDeleteRosterId,
    setConfirmDeleteRosterId,
    rosterBusy,
    rosterError,
    setRosterError,
    savedFeedback,
    setSavedFeedback,
    partialMemoWarning,
    setPartialMemoWarning,
    memoRetrying,
    isDirty,
    engineProbeByAdapter,
    engineProbe,
    engineAvailability,
    boundEngineUnavailable,
    fallbackEngine,
    plannerCapabilityChecking,
    plannerIncompatible,
    listScrollerRef,
    detailScrollerRef,
    requestGuardedAction,
    openSettings,
    hydrateFormFromAgent,
    openNewRosterFormUnchecked,
    startNewRosterForm,
    handleSelectRoleRow,
    handleNarrowBackToList,
    handleResetDraft,
    handleToggleSkill,
    handleRetryMemoOnly,
    saveRosterCore,
    handleSaveRoster,
    handleToggleRosterEnabled,
    handleConfirmDeleteRoster,
  };
}

export type RosterEditorController = ReturnType<typeof useRosterEditorController>;
