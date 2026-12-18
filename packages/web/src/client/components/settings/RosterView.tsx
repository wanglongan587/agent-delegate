import {
  ADAPTER_IDS,
  type AdapterId,
  type AgentStance,
  DEFAULT_AGENT_STANCE,
  type ReasoningEffort,
  type RosterAgent,
  TRUST_MODES,
  type TrustMode,
  getEngineAvailability,
  supportsPlannerMcp,
} from '@agent-delegate/shared';
import { AlertTriangle, ArrowLeft, Check, Plus, RotateCcw, Trash2, X } from 'lucide-react';
import {
  type FormEvent,
  type ReactElement,
  useEffect,
  useMemo,
  useRef,
  useState,
} from 'react';
import { useIsNarrowViewport } from '../../hooks/useStudioNavigation.js';
import {
  engineAvailabilityDetail,
  engineAvailabilityLabel,
  selectAvailableEngine,
} from '../../lib/engine-availability.js';
import { formatFullTimestamp, formatRelativeTime } from '../../lib/format-time.js';
import { getSharedApiClient, useAppStore } from '../../stores/app-store.js';
import { Badge, Button } from '../ui/index.js';

/**
 * M3 C7-A：信任档 radio 组（后端只有三档；「只读」是每次 run 的上下文标志，不是角色档位）。
 * 后果文案只写 permission-policy 的真实行为。
 */
const TRUST_MODE_SPECS: Readonly<
  Record<TrustMode, { readonly label: string; readonly effect: string; readonly when: string }>
> = {
  strict: {
    label: '严格',
    effect: '每个工具都要你批准',
    when: '评审、调研',
  },
  sandbox_smart: {
    label: '工作区内放行',
    effect: '工作区内的读写直接放行；工作区之外、敏感文件、OpenCode 外部目录会停下来问你',
    when: '默认档',
  },
  full_trust: {
    label: '完全信任',
    // 事实（permission-policy.ts）：full_trust 落到无条件 allow；daemon_token 只在只读/沙箱档被特殊处理；
    // OpenCode external_directory 在信任档矩阵之前就 ask。
    effect:
      '除硬性禁止项（.git 元数据写入、歧义路径参数）外全部放行；OpenCode 外部目录仍会停下来问你；守护进程令牌文件在这一档不再特殊保护',
    when: '不推荐',
  },
};

function adapterDisplayName(adapterId: AdapterId): string {
  switch (adapterId) {
    case 'claude-code':
      return 'Claude Code';
    case 'codex':
      return 'OpenAI Codex';
    case 'opencode':
      return 'OpenCode';
    case 'pi':
      return 'Pi Coding Agent';
  }
}

function plannerIncompatibleMessage(adapterId: AdapterId): string {
  return `${adapterDisplayName(adapterId)} 不支持 Planner MCP 工具，不能绑定到「可担任 Planner（可委派）」的角色。请改选 Claude Code / OpenAI Codex / OpenCode，或取消勾选「可担任 Planner」。`;
}

function defaultSupportedEfforts(adapterId: AdapterId): readonly ReasoningEffort[] {
  return adapterId === 'codex' || adapterId === 'pi'
    ? ['low', 'medium', 'high', 'xhigh']
    : ['low', 'medium', 'high'];
}

function deriveSpecialtySummary(personaPrompt: string): string {
  const firstLine = personaPrompt
    .split(/\r?\n/)
    .map((line) => line.trim())
    .find((line) => line.length > 0);
  if (!firstLine) {
    return '';
  }
  return firstLine.slice(0, 120);
}

function sameStringList(a: readonly string[], b: readonly string[]): boolean {
  if (a.length !== b.length) {
    return false;
  }
  for (let i = 0; i < a.length; i += 1) {
    if (a[i] !== b[i]) {
      return false;
    }
  }
  return true;
}

const CUSTOM_MODEL_OPTION = '__custom__';

export function RosterView(): ReactElement {
  const authStatus = useAppStore((s) => s.authStatus);
  const rosterAgents = useAppStore((s) => s.rosterAgents);
  const skills = useAppStore((s) => s.skills);
  const driversModels = useAppStore((s) => s.driversModels);
  const pendingRosterAgentId = useAppStore((s) => s.pendingRosterAgentId);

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
  const [rosterAdapter, setRosterAdapter] = useState<AdapterId>('claude-code');
  const [rosterCanDelegate, setRosterCanDelegate] = useState(true);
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
  const [memoError, setMemoError] = useState<string | null>(null);
  const [rosterEnabled, setRosterEnabled] = useState(true);
  const [confirmDeleteRosterId, setConfirmDeleteRosterId] = useState<string | null>(null);
  const [rosterBusy, setRosterBusy] = useState(false);
  const [rosterError, setRosterError] = useState<string | null>(null);
  const [savedFeedback, setSavedFeedback] = useState<string | null>(null);

  const listScrollerRef = useRef<HTMLDivElement | null>(null);
  const savedListScrollTopRef = useRef(0);
  const detailScrollerRef = useRef<HTMLDivElement | null>(null);

  useEffect(() => {
    if (driversModels === null && authStatus === 'authenticated') {
      void loadDriversModels(false).catch(() => {});
    }
  }, [driversModels, authStatus, loadDriversModels]);

  // Honor exact role.id target from Command Palette / external navigation (2C-2)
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
      setRosterMemo(memoOriginal);
      setPendingRosterAgentId(null);
      if (typeof globalThis.requestAnimationFrame === 'function') {
        globalThis.requestAnimationFrame(() => {
          const rowEl = listScrollerRef.current?.querySelector<HTMLElement>(
            `[data-agent-id="${matched.id}"]`,
          );
          rowEl?.scrollIntoView?.({ block: 'nearest' });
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

  const unboundSkills = useMemo(
    () => skills.filter((sk) => !rosterSkillIds.includes(sk.id)),
    [skills, rosterSkillIds],
  );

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
  // Planner-capable roles are driven with MCP tools; pi has no MCP transport, so binding it to
  // a delegating role would make every planner channel silently fall back to a direct run.
  const plannerIncompatible = rosterCanDelegate && !supportsPlannerMcp(rosterAdapter);
  const fallbackEngine = useMemo(() => {
    if (!boundEngineUnavailable || driversModels === null) {
      return null;
    }
    const picked = selectAvailableEngine(driversModels.engines, rosterAdapter);
    if (picked === null) {
      return null;
    }
    return driversModels.engines.find((e) => e.adapterId === picked.adapterId) ?? null;
  }, [boundEngineUnavailable, driversModels, rosterAdapter]);

  const supportedEfforts: readonly ReasoningEffort[] = useMemo(() => {
    if (engineProbe !== undefined) {
      return engineProbe.supportedEfforts;
    }
    return defaultSupportedEfforts(rosterAdapter);
  }, [engineProbe, rosterAdapter]);

  const probedModels: readonly string[] = engineProbe?.models ?? [];

  function hydrateFormFromAgent(agent: RosterAgent): void {
    const model = agent.model ?? '';
    setRosterName(agent.displayName);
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
    setConfirmDeleteRosterId(null);
    setRosterError(null);
    setSavedFeedback(null);
  }

  // 只在「选中的角色 id 变了」时重置表单：任何无关的 store 更新（例如 driversModels 迟到、
  // WS 事件）都不得冲掉用户正在编辑的字段（M3 C7-A/C8-A 引入的信任档、技能与备忘尤其不能被冲掉）。
  const selectedAgentId = selectedAgent?.id ?? null;
  useEffect(() => {
    if (creatingRoster || selectedAgent === null) {
      return;
    }
    hydrateFormFromAgent(selectedAgent);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [creatingRoster, selectedAgentId]);

  // driversModels 迟到时只更新「是否需要手动输入模型」这一项派生状态，不重置其它字段。
  useEffect(() => {
    if (creatingRoster || selectedAgent === null) {
      return;
    }
    const model = selectedAgent.model ?? '';
    const probe = driversModels?.engines.find((e) => e.adapterId === selectedAgent.adapterId);
    const modelsForAgent = probe?.models ?? [];
    setUseCustomModelInput(model.length > 0 && !modelsForAgent.includes(model));
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [creatingRoster, selectedAgentId, driversModels]);

  // M3 C8-A：备忘是独立契约（GET/PUT /api/roster-agents/:id/memo），与「系统提示词」拆成两个字段。
  useEffect(() => {
    if (creatingRoster || selectedAgentId === null) {
      setRosterMemo('');
      setMemoOriginal('');
      setMemoUpdatedAt(null);
      setMemoError(null);
      return;
    }
    let cancelled = false;
    setMemoError(null);
    void (async () => {
      try {
        const res = await getSharedApiClient().getAgentMemo(selectedAgentId);
        if (!cancelled) {
          setRosterMemo(res.memo.contentMarkdown);
          setMemoOriginal(res.memo.contentMarkdown);
          setMemoUpdatedAt(res.memo.updatedAt);
        }
      } catch (err) {
        if (!cancelled) {
          setMemoError(err instanceof Error ? err.message : '读取角色备忘失败。');
        }
      }
    })();
    return () => {
      cancelled = true;
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [creatingRoster, selectedAgentId]);

  useEffect(() => {
    if (supportedEfforts.length > 0 && !supportedEfforts.includes(rosterEffort)) {
      setRosterEffort(
        supportedEfforts.includes('high')
          ? 'high'
          : (supportedEfforts[supportedEfforts.length - 1] ?? 'medium'),
      );
    }
  }, [supportedEfforts, rosterEffort]);

  // Compute dirty state accurately so unsaved edits cannot be silently lost on Esc/tab/role switch
  const isDirty = useMemo(() => {
    if (creatingRoster) {
      return (
        rosterName.trim().length > 0 ||
        rosterModel.trim().length > 0 ||
        rosterPrompt.trim().length > 0 ||
        rosterMemo.trim().length > 0 ||
        rosterSkillIds.length > 0 ||
        rosterTrustMode !== 'sandbox_smart' ||
        rosterAdapter !== 'claude-code' ||
        !rosterCanDelegate
      );
    }
    if (selectedAgent === null) {
      return false;
    }
    return (
      rosterName !== selectedAgent.displayName ||
      rosterAdapter !== selectedAgent.adapterId ||
      rosterCanDelegate !== selectedAgent.canDelegate ||
      rosterModel.trim() !== (selectedAgent.model ?? '') ||
      rosterEffort !== (selectedAgent.reasoningEffort ?? 'medium') ||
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
    rosterAdapter,
    rosterCanDelegate,
    rosterModel,
    rosterEffort,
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

  // Clear stale saved feedback as soon as any field becomes dirty again (Codex R4 note)
  useEffect(() => {
    if (isDirty && savedFeedback !== null) {
      setSavedFeedback(null);
    }
  }, [isDirty, savedFeedback]);

  function openNewRosterFormUnchecked(): void {
    setCreatingRoster(true);
    setNarrowView('detail');
    setConfirmDeleteRosterId(null);
    setRosterError(null);
    setSavedFeedback(null);
    setRosterName('');
    setRosterAdapter('claude-code');
    setRosterCanDelegate(true);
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
    setRosterEnabled(true);
  }

  function startNewRosterForm(): void {
    requestGuardedAction(() => {
      openNewRosterFormUnchecked();
    });
  }

  function handleSelectRoleRow(agentId: string): void {
    if (!creatingRoster && selectedAgent?.id === agentId) {
      if (isNarrowViewport) {
        savedListScrollTopRef.current = listScrollerRef.current?.scrollTop ?? 0;
        setNarrowView('detail');
      }
      return;
    }
    const doSelect = (): void => {
      if (isNarrowViewport) {
        savedListScrollTopRef.current = listScrollerRef.current?.scrollTop ?? 0;
      }
      setCreatingRoster(false);
      setSelectedRosterId(agentId);
      setNarrowView('detail');
    };
    requestGuardedAction(doSelect);
  }

  function handleNarrowBackToList(): void {
    const doBack = (): void => {
      const targetId = selectedAgentId;
      setCreatingRoster(false);
      setNarrowView('list');
      const restore = (): void => {
        if (listScrollerRef.current !== null) {
          listScrollerRef.current.scrollTop = savedListScrollTopRef.current;
        }
        if (targetId !== null) {
          const rowBtn = listScrollerRef.current?.querySelector<HTMLElement>(
            `button[data-agent-id="${targetId}"]`,
          );
          rowBtn?.focus();
        }
      };
      if (typeof globalThis.requestAnimationFrame === 'function') {
        globalThis.requestAnimationFrame(restore);
      } else {
        setTimeout(restore, 0);
      }
    };
    requestGuardedAction(doBack);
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

  function handleBindSkill(skillId: string): void {
    if (skillId.length === 0 || rosterSkillIds.includes(skillId)) {
      return;
    }
    setRosterSkillIds((prev) => [...prev, skillId]);
  }

  function handleUnbindSkill(skillId: string): void {
    setRosterSkillIds((prev) => prev.filter((id) => id !== skillId));
  }

  async function saveRosterCore(): Promise<void> {
    const trimmedName = rosterName.trim();
    if (trimmedName.length === 0) {
      setRosterError('角色名称不能为空。');
      return;
    }
    if (plannerIncompatible) {
      setRosterError(plannerIncompatibleMessage(rosterAdapter));
      return;
    }
    setRosterBusy(true);
    setRosterError(null);
    setSavedFeedback(null);
    const derivedSummary = deriveSpecialtySummary(rosterPrompt);
    try {
      if (creatingRoster || selectedAgent === null) {
        const created = await createRosterAgent({
          displayName: trimmedName,
          adapterId: rosterAdapter,
          model: rosterModel.trim().length > 0 ? rosterModel.trim() : null,
          reasoningEffort: rosterEffort,
          personaPrompt: rosterPrompt,
          specialtySummary: derivedSummary,
          canDelegate: rosterCanDelegate,
          defaultTrustMode: rosterTrustMode,
          defaultStance: rosterStance,
          domain: 'engineering',
          skillIds: [...rosterSkillIds],
          enabled: rosterEnabled,
        });
        setCreatingRoster(false);
        setSelectedRosterId(created.id);
        setRosterSkillIds([...created.skillIds]);
        const trustLabel = TRUST_MODE_SPECS[created.defaultTrustMode].label;
        setSavedFeedback(
          `已创建「${created.displayName}」（${trustLabel} · 已绑定 ${created.skillIds.length} 项技能）`,
        );
        pushNotification('success', '已创建角色', `已添加智能体角色「${created.displayName}」。`);
        const createdMemoError = await saveMemoBestEffort(created.id, rosterMemo, true);
        if (createdMemoError !== null) {
          pushNotification('warning', '备忘未保存', createdMemoError);
        }
      } else {
        const updated = await updateRosterAgent(selectedAgent.id, {
          displayName: trimmedName,
          adapterId: rosterAdapter,
          model: rosterModel.trim().length > 0 ? rosterModel.trim() : null,
          reasoningEffort: rosterEffort,
          personaPrompt: rosterPrompt,
          specialtySummary: derivedSummary || selectedAgent.specialtySummary,
          canDelegate: rosterCanDelegate,
          defaultTrustMode: rosterTrustMode,
          defaultStance: rosterStance,
          domain: selectedAgent.domain,
          skillIds: [...rosterSkillIds],
          enabled: rosterEnabled,
        });
        setRosterSkillIds([...updated.skillIds]);
        const trustLabel = TRUST_MODE_SPECS[updated.defaultTrustMode].label;
        const memoSaveError = await saveMemoBestEffort(selectedAgent.id, rosterMemo, false);
        if (memoSaveError !== null) {
          setSavedFeedback(
            `已保存「${updated.displayName}」角色配置（${trustLabel} · 已绑定 ${updated.skillIds.length} 项技能），但备忘保存失败`,
          );
          pushNotification('warning', '备忘未保存', memoSaveError);
        } else {
          setSavedFeedback(
            `已保存「${updated.displayName}」配置（${trustLabel} · 已绑定 ${updated.skillIds.length} 项技能）`,
          );
          pushNotification('success', '角色已更新', `已保存「${updated.displayName}」的配置。`);
        }
      }
    } catch (err) {
      setRosterError(err instanceof Error ? err.message : '保存角色失败。');
    } finally {
      setRosterBusy(false);
    }
  }

  async function handleSaveRoster(event: FormEvent<HTMLFormElement>): Promise<void> {
    event.preventDefault();
    await saveRosterCore();
  }

  async function saveMemoBestEffort(
    agentId: string,
    content: string,
    force: boolean,
  ): Promise<string | null> {
    if (!force && content === memoOriginal) {
      return null;
    }
    try {
      const res = await getSharedApiClient().updateAgentMemo(agentId, { contentMarkdown: content });
      setRosterMemo(res.memo.contentMarkdown);
      setMemoOriginal(res.memo.contentMarkdown);
      setMemoUpdatedAt(res.memo.updatedAt);
      setMemoError(null);
      return null;
    } catch (err) {
      const message = err instanceof Error ? err.message : '保存角色备忘失败。';
      setMemoError(message);
      return message;
    }
  }

  async function handleToggleRosterEnabled(agent: RosterAgent): Promise<void> {
    setRosterBusy(true);
    setRosterError(null);
    try {
      const updated = await updateRosterAgent(agent.id, { enabled: !agent.enabled });
      setRosterEnabled(updated.enabled);
    } catch (err) {
      setRosterError(err instanceof Error ? err.message : '切换启用状态失败。');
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
      setRosterError(err instanceof Error ? err.message : '删除角色失败。');
    } finally {
      setRosterBusy(false);
    }
  }

  const selectValue = useCustomModelInput
    ? CUSTOM_MODEL_OPTION
    : probedModels.includes(rosterModel)
      ? rosterModel
      : '';

  const showListColumn = !isNarrowViewport || narrowView === 'list';
  const showDetailColumn = !isNarrowViewport || narrowView === 'detail';

  return (
    <div
      className={`full-view roster-shell${isNarrowViewport ? (narrowView === 'list' ? ' is-narrow-list' : ' is-narrow-detail') : ''}`}
      data-narrow-mode={isNarrowViewport ? narrowView : 'desktop'}
    >
      <div className="view-header">
        <div>
          <h2>智能体角色</h2>
          <div className="view-subtitle">
            配置可复用的协作角色，绑定本地 CLI 引擎、模型、技能、系统提示词与信任档位
          </div>
        </div>
        <div className="row-sm">
          <Button id="btn-roster-create" size="sm" variant="primary" onClick={startNewRosterForm}>
            <Plus size={14} strokeWidth={1.5} />
            <span>新建角色</span>
          </Button>
        </div>
      </div>

      <div className="split-view roster-split-view" style={{ flex: 1, minHeight: 0 }}>
        {showListColumn ? (
          <div className="list-column roster-list-column" aria-label="角色列表">
            <div ref={listScrollerRef} className="scroller roster-list-scroller" style={{ flex: 1 }}>
              {rosterAgents.length === 0 ? (
                <div className="muted text-base" style={{ padding: '24px 16px' }}>
                  当前角色列表为空，点击右上角「新建角色」创建智能体。
                </div>
              ) : (
                rosterAgents.map((agent) => {
                  const isActive = !creatingRoster && selectedAgent?.id === agent.id;
                  const probe = engineProbeByAdapter.get(agent.adapterId);
                  const avail = probe !== undefined ? getEngineAvailability(probe) : null;
                  const engineWarn =
                    avail !== null && !avail.usable
                      ? `引擎异常：${engineAvailabilityLabel(avail.reason)}`
                      : null;
                  const skillCount = (agent.skillIds ?? []).length;
                  // 列表里不截断：引擎 · 模型 · 推理强度 · 技能数整行可读，完整串同时挂 title。
                  const metaText = [
                    adapterDisplayName(agent.adapterId),
                    agent.model ?? '引擎默认',
                    ...(agent.reasoningEffort ? [agent.reasoningEffort] : []),
                    ...(skillCount > 0 ? [`${skillCount} 项技能`] : []),
                  ].join(' · ');
                  return (
                    <button
                      key={agent.id}
                      type="button"
                      data-agent-id={agent.id}
                      aria-current={isActive ? 'true' : undefined}
                      className={`session-row roster-role-row${isActive ? ' is-active' : ''}`}
                      onClick={() => handleSelectRoleRow(agent.id)}
                    >
                      <div className="v6-roster-row-body">
                        <span className="desk-mono-badge" aria-hidden="true">
                          {(agent.monogram ?? agent.displayName.slice(0, 2)).toUpperCase()}
                        </span>
                        <div className="min-w-0 grow">
                          <div className="flex-between">
                            <strong className="roster-role-row__name truncate">{agent.displayName}</strong>
                            {!agent.enabled ? <Badge variant="warning">已禁用</Badge> : null}
                          </div>
                          <div className="roster-role-row__meta mono" title={metaText}>
                            {metaText}
                          </div>
                        </div>
                      </div>
                      {engineWarn !== null ? (
                        <div className="roster-role-row__warn" role="status">
                          {engineWarn}
                        </div>
                      ) : null}
                    </button>
                  );
                })
              )}
            </div>
          </div>
        ) : null}

        {showDetailColumn ? (
          <div
            ref={detailScrollerRef}
            className="detail-column scroller roster-detail-column"
          >
            {isNarrowViewport ? (
              <div className="roster-narrow-bar">
                <Button
                  id="btn-roster-back-list"
                  size="sm"
                  variant="ghost"
                  onClick={handleNarrowBackToList}
                >
                  <ArrowLeft size={14} strokeWidth={1.5} />
                  <span>返回角色列表</span>
                </Button>
              </div>
            ) : null}

            {!creatingRoster && selectedAgent === null ? (
              <div className="muted text-base">请选择左侧角色，或点击「新建角色」。</div>
            ) : (
              <form
                id="roster-editor-form"
                className="stack-md roster-editor-form"
                onSubmit={(e) => {
                  void handleSaveRoster(e);
                }}
              >
                <div className="flex-between" style={{ flexWrap: 'wrap', gap: '10px' }}>
                  <div>
                    <h3 id="roster-editor-heading" style={{ margin: 0, fontSize: '17px', fontWeight: 600 }}>
                      {creatingRoster ? '新建智能体角色' : selectedAgent?.displayName}
                    </h3>
                    <div id="roster-editor-subtitle" className="secondary text-xs">
                      {creatingRoster
                        ? '填写角色名称、CLI 引擎、模型、技能、提示词与信任档位'
                        : `${selectedAgent?.isBuiltinPreset ? '内置预置角色' : '自定义智能体角色'} · 当前档位：${TRUST_MODE_SPECS[rosterTrustMode].label}${isDirty ? '（草稿未保存）' : ''}`}
                    </div>
                  </div>

                  {!creatingRoster && selectedAgent !== null ? (
                    <Button
                      size="sm"
                      disabled={rosterBusy}
                      onClick={() => {
                        void handleToggleRosterEnabled(selectedAgent);
                      }}
                    >
                      {selectedAgent.enabled ? '停用角色' : '启用角色'}
                    </Button>
                  ) : null}
                </div>

                {boundEngineUnavailable && engineProbe !== undefined ? (
                  <div className="roster-engine-alert" role="status">
                    <div className="stack-xs min-w-0">
                      <strong className="text-sm">
                        绑定引擎 {adapterDisplayName(engineProbe.adapterId)} 当前不可用（
                        {engineAvailabilityLabel(engineAvailability!.reason)}）
                      </strong>
                      <span className="secondary text-xs">
                        {engineAvailabilityDetail(engineProbe)}
                      </span>
                    </div>
                    <div className="row-xs shrink-0">
                      <Button
                        size="sm"
                        variant="ghost"
                        onClick={() => {
                          requestGuardedAction(() => {
                            openSettings('engines', { adapterId: engineProbe.adapterId });
                          });
                        }}
                      >
                        前往引擎管理
                      </Button>
                      {fallbackEngine !== null ? (
                        <Button
                          size="sm"
                          onClick={() => {
                            setRosterAdapter(fallbackEngine.adapterId);
                            setRosterModel(fallbackEngine.defaultModel ?? '');
                            setUseCustomModelInput(false);
                          }}
                        >
                          切至 {adapterDisplayName(fallbackEngine.adapterId)}
                        </Button>
                      ) : null}
                    </div>
                  </div>
                ) : null}

                {rosterError !== null ? (
                  <div role="alert" className="form-error roster-error-bar">
                    <AlertTriangle size={14} strokeWidth={1.6} aria-hidden="true" />
                    <span>{rosterError}</span>
                    <Button
                      id="btn-roster-retry-save"
                      size="sm"
                      variant="ghost"
                      disabled={rosterBusy}
                      onClick={() => {
                        void saveRosterCore();
                      }}
                    >
                      重试保存
                    </Button>
                  </div>
                ) : null}

                <div className="form-grid">
                  {/* 1. 角色名称 */}
                  <div className="field">
                    <label htmlFor="roster-name-input">角色名称</label>
                    <input
                      id="roster-name-input"
                      className="input"
                      placeholder="例如：架构师 / 前端工程师"
                      value={rosterName}
                      onChange={(e) => setRosterName(e.target.value)}
                      required
                    />
                  </div>

                  {/* 2. 绑定 CLI 引擎 */}
                  <div className="field">
                    <label htmlFor="roster-adapter-select">绑定 CLI 引擎</label>
                    <select
                      id="roster-adapter-select"
                      className="select"
                      value={rosterAdapter}
                      onChange={(e) => setRosterAdapter(e.target.value as AdapterId)}
                    >
                      {ADAPTER_IDS.map((id) => (
                        <option key={id} value={id}>
                          {adapterDisplayName(id)}
                        </option>
                      ))}
                    </select>
                    <label className="row-xs" htmlFor="roster-can-delegate" style={{ marginTop: 6 }}>
                      <input
                        id="roster-can-delegate"
                        type="checkbox"
                        checked={rosterCanDelegate}
                        onChange={(e) => setRosterCanDelegate(e.target.checked)}
                      />
                      <span>可担任 Planner（可委派）</span>
                    </label>
                    {plannerIncompatible ? (
                      <div
                        id="roster-planner-incompat-warning"
                        role="alert"
                        className="form-error"
                      >
                        {plannerIncompatibleMessage(rosterAdapter)}
                      </div>
                    ) : (
                      <div className="field-hint">
                        Planner 角色需要支持 MCP 工具的引擎（Claude Code / Codex / OpenCode）。取消勾选后该角色仅作为专家或群聊成员执行，可选任意引擎。
                      </div>
                    )}
                  </div>

                  {/* 3. 默认模型（支持下拉与手动输入） */}
                  <div className="field">
                    <label htmlFor="roster-model-select">默认模型</label>
                    <div className="stack-xs">
                      <select
                        id="roster-model-select"
                        className="select"
                        value={selectValue}
                        onChange={(e) => {
                          const val = e.target.value;
                          if (val === CUSTOM_MODEL_OPTION) {
                            setUseCustomModelInput(true);
                          } else {
                            setUseCustomModelInput(false);
                            setRosterModel(val);
                          }
                        }}
                      >
                        <option value="">
                          {engineProbe?.defaultModel
                            ? `跟随引擎默认 (${engineProbe.defaultModel})`
                            : '跟随引擎默认'}
                        </option>
                        {probedModels.map((modelId) => (
                          <option key={modelId} value={modelId}>
                            {modelId}
                          </option>
                        ))}
                        <option value={CUSTOM_MODEL_OPTION}>手动输入自定义模型 ID…</option>
                      </select>

                      {useCustomModelInput ? (
                        <input
                          id="roster-model-input"
                          aria-label="自定义模型 ID"
                          className="input mono"
                          placeholder="输入自定义模型 ID，例如 claude-sonnet-4-5"
                          value={rosterModel}
                          onChange={(e) => setRosterModel(e.target.value)}
                        />
                      ) : null}
                    </div>
                  </div>

                  {/* 4. 推理强度 */}
                  <div className="field">
                    <label>推理强度</label>
                    <div className="segmented" role="radiogroup" aria-label="推理强度">
                      {supportedEfforts.map((ef) => (
                        <button
                          key={ef}
                          type="button"
                          role="radio"
                          aria-checked={rosterEffort === ef}
                          aria-pressed={rosterEffort === ef}
                          className="segmented-btn"
                          onClick={() => setRosterEffort(ef)}
                        >
                          {ef}
                        </button>
                      ))}
                    </div>
                  </div>
                  {/* 4b. 圆桌默认立场 */}
                  <div className="field">
                    <label>圆桌默认立场</label>
                    <div
                      className="segmented"
                      role="group"
                      aria-label="圆桌默认立场"
                      style={{ justifySelf: 'start' }}
                    >
                      {(
                        [
                          ['pro', '正方'],
                          ['con', '反方'],
                          ['neutral', '中立'],
                        ] as const
                      ).map(([stanceValue, label]) => (
                        <button
                          key={stanceValue}
                          type="button"
                          className="segmented-btn"
                          data-stance-option={stanceValue}
                          aria-pressed={rosterStance === stanceValue}
                          onClick={() => setRosterStance(stanceValue)}
                        >
                          {label}
                        </button>
                      ))}
                    </div>
                  </div>
                </div>

                {/* 5. 已绑定技能（真实绑定与解除 skillIds） */}
                <div className="field" id="roster-skills-section">
                  <label htmlFor="roster-skill-add-select">已绑定技能（{rosterSkillIds.length}）</label>
                  <div className="roster-skill-row">
                    {rosterSkillIds.length === 0 ? (
                      <span className="muted text-xs">未绑定技能，可从右侧选择绑定。</span>
                    ) : (
                      rosterSkillIds.map((skillId) => {
                        const sk = skillById.get(skillId);
                        const label = sk?.name ?? skillId;
                        return (
                          <span
                            key={skillId}
                            className="roster-skill-chip"
                            data-bound-skill-id={skillId}
                          >
                            <span className="mono">{label}</span>
                            <button
                              type="button"
                              className="roster-skill-chip__remove"
                              data-unbind-skill-id={skillId}
                              aria-label={`解除绑定技能 ${label}`}
                              title={`解除绑定 ${label}`}
                              onClick={() => handleUnbindSkill(skillId)}
                            >
                              <X size={12} strokeWidth={1.7} />
                            </button>
                          </span>
                        );
                      })
                    )}

                    {skills.length > 0 ? (
                      <select
                        id="roster-skill-add-select"
                        aria-label="绑定技能"
                        className="select roster-skill-select"
                        value=""
                        disabled={unboundSkills.length === 0}
                        onChange={(e) => {
                          handleBindSkill(e.target.value);
                        }}
                      >
                        <option value="">
                          {unboundSkills.length > 0 ? '+ 绑定技能…' : '已绑定全部可用技能'}
                        </option>
                        {unboundSkills.map((sk) => (
                          <option key={sk.id} value={sk.id}>
                            {sk.name}
                          </option>
                        ))}
                      </select>
                    ) : (
                      <span className="muted text-xs">当前工作台还没有已登记的技能。</span>
                    )}
                  </div>
                </div>

                {/* 6. 系统提示词（含一句话职责简介） */}
                <div className="field">
                  <label htmlFor="roster-prompt-input">系统提示词</label>
                  <textarea
                    id="roster-prompt-input"
                    className="textarea textarea-tall"
                    placeholder="含一句话职责简介与协作指令，例如：资深全栈工程师，负责代码实现与单元测试，确保改动简洁可靠。"
                    value={rosterPrompt}
                    onChange={(e) => setRosterPrompt(e.target.value)}
                  />
                </div>

                {/* 7. 备忘（事实性偏好；独立契约，会注入每轮上下文） */}
                <div className="field">
                  <label htmlFor="roster-memo-input">备忘（事实性偏好，会注入每轮上下文）</label>
                  <textarea
                    id="roster-memo-input"
                    className="textarea"
                    placeholder="例如：任何网络写操作都必须显式授权。"
                    value={rosterMemo}
                    onChange={(e) => setRosterMemo(e.target.value)}
                  />
                  <div className="field-hint">
                    {memoError !== null ? (
                      <span className="text-danger">{memoError}</span>
                    ) : memoUpdatedAt !== null ? (
                      <span title={formatFullTimestamp(memoUpdatedAt)}>
                        最后修改：{formatRelativeTime(memoUpdatedAt)} · 保存后下一轮起生效
                      </span>
                    ) : (
                      <span>保存后下一轮起生效</span>
                    )}
                  </div>
                </div>

                {/* 8. 信任档 radio 组（M3 C7-A；三档后果并排可比较） */}
                <div className="field">
                  <label id="roster-trust-label">信任档位</label>
                  <div className="trust-radios" role="radiogroup" aria-labelledby="roster-trust-label">
                    {TRUST_MODES.map((mode) => {
                      const spec = TRUST_MODE_SPECS[mode];
                      return (
                        <label
                          key={mode}
                          className={`trust-radio${rosterTrustMode === mode ? ' is-on' : ''}`}
                        >
                          <input
                            type="radio"
                            name="roster-trust"
                            value={mode}
                            checked={rosterTrustMode === mode}
                            onChange={() => setRosterTrustMode(mode)}
                          />
                          <span className="trust-radio__name">{spec.label}</span>
                          <span className="trust-radio__effect">{spec.effect}</span>
                          <span className="trust-radio__when">{spec.when}</span>
                        </label>
                      );
                    })}
                  </div>
                  <div className="field-hint">
                    只读不是角色档位：它由任务或子任务决定。越界（超出子任务允许路径）不会在这里被拦，
                    四个引擎都在回合结束后校验。
                  </div>
                </div>

                {/* 9. 底部保存反馈与操作栏 */}
                <div className="roster-save-bar">
                  <div className="roster-save-bar__status">
                    {savedFeedback !== null && !isDirty ? (
                      <span
                        className="roster-save-feedback roster-save-feedback--saved"
                        role="status"
                        data-roster-save-status="saved"
                      >
                        <Check size={14} strokeWidth={1.8} aria-hidden="true" />
                        <span>{savedFeedback}</span>
                      </span>
                    ) : isDirty ? (
                      <span
                        className="roster-save-feedback roster-save-feedback--dirty"
                        role="status"
                        data-roster-save-status="dirty"
                      >
                        有未保存修改
                      </span>
                    ) : null}
                  </div>

                  <div className="row-between" style={{ width: '100%', flexWrap: 'wrap', gap: '10px' }}>
                    <div>
                      {!creatingRoster && selectedAgent !== null ? (
                        confirmDeleteRosterId === selectedAgent.id ? (
                          <div className="row-xs">
                            <span className="text-danger text-xs">
                              确认删除「{selectedAgent.displayName}」？
                            </span>
                            <Button
                              size="sm"
                              variant="ghost"
                              disabled={rosterBusy}
                              onClick={() => setConfirmDeleteRosterId(null)}
                            >
                              取消
                            </Button>
                            <Button
                              size="sm"
                              variant="danger"
                              loading={rosterBusy}
                              onClick={() => {
                                void handleConfirmDeleteRoster(selectedAgent);
                              }}
                            >
                              确认删除
                            </Button>
                          </div>
                        ) : (
                          <Button
                            size="sm"
                            variant="danger"
                            disabled={rosterBusy}
                            onClick={() => setConfirmDeleteRosterId(selectedAgent.id)}
                          >
                            <Trash2 size={14} strokeWidth={1.5} />
                            <span>删除角色</span>
                          </Button>
                        )
                      ) : null}
                    </div>

                    <div className="row-sm">
                      {isDirty ? (
                        <Button
                          id="btn-roster-reset-draft"
                          size="sm"
                          variant="ghost"
                          disabled={rosterBusy}
                          onClick={handleResetDraft}
                        >
                          <RotateCcw size={13} strokeWidth={1.5} />
                          <span>还原修改</span>
                        </Button>
                      ) : null}
                      {creatingRoster ? (
                        <Button
                          size="sm"
                          disabled={rosterBusy}
                          onClick={() => {
                            setCreatingRoster(false);
                            setRosterError(null);
                          }}
                        >
                          取消
                        </Button>
                      ) : null}
                      <Button
                        id="btn-roster-save"
                        type="submit"
                        size="sm"
                        variant="primary"
                        loading={rosterBusy}
                        disabled={rosterBusy || plannerIncompatible}
                      >
                        {creatingRoster ? '创建角色' : '保存修改'}
                      </Button>
                    </div>
                  </div>
                </div>
              </form>
            )}
          </div>
        ) : null}
      </div>
    </div>
  );
}
