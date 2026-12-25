import {
  ADAPTER_IDS,
  type AdapterId,
  type AgentStance,
  DEFAULT_AGENT_STANCE,
  type ReasoningEffort,
  type RoleExecutionTarget,
  type RolePermissionMode,
  type RosterAgent,
  TRUST_MODES,
  type TrustMode,
  getEngineAvailability,
  supportsPlannerMcp,
} from '@agent-delegate/shared';
import { AlertTriangle, ArrowLeft, Check, Plus, RotateCcw, Search, Trash2, X } from 'lucide-react';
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
import { engineDisplayName } from '../../lib/engine-consequences.js';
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

function plannerIncompatibleMessage(adapterId: AdapterId): string {
  if (adapterId === 'pi') {
    return 'Pi Coding Agent 当前版本不支持 Planner MCP 工具，不能绑定到「可担任 Planner（可委派）」的角色。请升级至支持内置 MCP 的 Pi Coding Agent（@earendil-works/pi-coding-agent），改选 Claude Code / OpenAI Codex / OpenCode，或取消勾选「可担任 Planner」。';
  }
  return `${engineDisplayName(adapterId)} 不支持 Planner MCP 工具，不能绑定到「可担任 Planner（可委派）」的角色。请改选 Claude Code / OpenAI Codex / OpenCode，或取消勾选「可担任 Planner」。`;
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

interface RosterErrorState {
  readonly message: string;
  readonly retryable: boolean;
}

export function RosterView(): ReactElement {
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

  const [roleFilter, setRoleFilter] = useState('');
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

  const filteredRosterAgents = useMemo(() => {
    const q = roleFilter.trim().toLowerCase();
    if (q.length === 0) {
      return rosterAgents;
    }
    return rosterAgents.filter((agent) => {
      const haystack = [
        agent.displayName,
        agent.monogram ?? '',
        engineDisplayName(agent.adapterId),
        agent.model ?? '',
        agent.specialtySummary ?? '',
      ]
        .join(' ')
        .toLowerCase();
      return haystack.includes(q);
    });
  }, [rosterAgents, roleFilter]);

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
  // Planner-capable roles are driven with MCP tools; use the live doctor capability report so
  // Pi Coding Agent builds with built-in MCP (builtin:mcp) are allowed as Planner while legacy
  // binaries without MCP remain blocked.
  const plannerMcpSupported = supportsPlannerMcp(rosterAdapter, doctorReport);
  const plannerCapabilityChecking =
    rosterCanDelegate && !plannerMcpSupported && doctorReport === null && doctorScanning;
  const plannerIncompatible =
    rosterCanDelegate && !plannerMcpSupported && !plannerCapabilityChecking;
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

  const supportedEfforts: readonly ReasoningEffort[] = useMemo(() => {
    if (engineProbe !== undefined) {
      return engineProbe.supportedEfforts;
    }
    return defaultSupportedEfforts(rosterAdapter);
  }, [engineProbe, rosterAdapter]);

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
        if (
          !cancelled &&
          reqSeq === memoReqSeqRef.current &&
          memoTargetAgentIdRef.current === selectedAgentId
        ) {
          setMemoError(err instanceof Error ? err.message : '读取角色备忘失败。');
        }
      } finally {
        if (!cancelled && reqSeq === memoReqSeqRef.current) {
          setMemoLoading(false);
        }
      }
    })();
    return () => {
      cancelled = true;
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [creatingRoster, selectedAgentId]);

  // Sync external WS roster_agent.memo_updated into RosterView without clobbering unsaved memo draft
  const selectedAgentMemoRev =
    selectedAgentId !== null ? (memoRevisionByAgentId[selectedAgentId] ?? 0) : 0;
  useEffect(() => {
    if (creatingRoster || selectedAgentId === null || selectedAgentMemoRev === 0) {
      return;
    }
    const storeMemo = agentMemosByAgentId[selectedAgentId];
    if (storeMemo === undefined) {
      return;
    }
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

  // Compute dirty state accurately so unsaved edits cannot be silently lost on Esc/tab/role switch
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
    if (selectedAgent === null) {
      return false;
    }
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

  // Clear stale saved feedback as soon as any field becomes dirty again (Codex R4 note)
  useEffect(() => {
    if (isDirty && savedFeedback !== null) {
      setSavedFeedback(null);
    }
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
  }

  function startNewRosterForm(): void {
    if (rosterBusy) {
      return;
    }
    requestGuardedAction(() => {
      openNewRosterFormUnchecked();
    });
  }

  function handleSelectRoleRow(agentId: string): void {
    if (rosterBusy) {
      return;
    }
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
    if (rosterBusy) {
      return;
    }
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

  async function saveMemoBestEffort(
    agentId: string,
    content: string,
    force: boolean,
  ): Promise<string | null> {
    if (!force && content === memoOriginal) {
      return null;
    }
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
      if (reqSeq === memoReqSeqRef.current && memoTargetAgentIdRef.current === agentId) {
        setMemoError(message);
      }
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
        if (saveSeq !== saveReqSeqRef.current) {
          return;
        }
        // Save memo BEFORE switching creatingRoster/selectedRosterId so GET /memo cannot race PUT /memo
        skipInitialMemoGetForAgentIdRef.current = created.id;
        memoTargetAgentIdRef.current = created.id;
        const createdMemoError = await saveMemoBestEffort(created.id, rosterMemo, true);
        if (saveSeq !== saveReqSeqRef.current) {
          return;
        }
        preservePostCreateFeedbackRef.current = true;
        setCreatingRoster(false);
        setSelectedRosterId(created.id);
        setRosterSkillIds([...created.skillIds]);
        const trustLabel = TRUST_MODE_SPECS[created.defaultTrustMode].label;
        if (createdMemoError !== null) {
          setPartialMemoWarning(
            `已创建「${created.displayName}」（${trustLabel} · 已绑定 ${created.skillIds.length} 项技能），但备忘保存失败：${createdMemoError}`,
          );
          pushNotification('warning', '备忘未保存', createdMemoError);
        } else {
          setSavedFeedback(
            `已创建「${created.displayName}」（${trustLabel} · 已绑定 ${created.skillIds.length} 项技能）`,
          );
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
        if (saveSeq !== saveReqSeqRef.current) {
          return;
        }
        setRosterSkillIds([...updated.skillIds]);
        const trustLabel = TRUST_MODE_SPECS[updated.defaultTrustMode].label;
        const memoSaveError = await saveMemoBestEffort(targetAgentId, rosterMemo, false);
        if (saveSeq !== saveReqSeqRef.current) {
          return;
        }
        if (memoSaveError !== null) {
          setPartialMemoWarning(
            `已保存「${updated.displayName}」角色配置（${trustLabel} · 已绑定 ${updated.skillIds.length} 项技能），但备忘保存失败：${memoSaveError}`,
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
      if (saveSeq === saveReqSeqRef.current) {
        setRosterError({
          message: err instanceof Error ? err.message : '保存角色失败。',
          retryable: true,
        });
      }
    } finally {
      if (saveSeq === saveReqSeqRef.current) {
        setRosterBusy(false);
      }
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
      setRosterError({
        message: err instanceof Error ? err.message : '切换启用状态失败。',
        retryable: false,
      });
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
      setRosterError({
        message: err instanceof Error ? err.message : '删除角色失败。',
        retryable: false,
      });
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
      <div className="view-header v6-settings-view-header">
        <div className="v6-settings-head-row">
          <h2>角色工坊</h2>
          <div className="v6-settings-head-actions">
            <Button
              id="btn-roster-create"
              size="sm"
              variant="primary"
              disabled={rosterBusy}
              onClick={startNewRosterForm}
            >
              <Plus size={14} strokeWidth={1.6} aria-hidden="true" />
              <span>新建角色</span>
            </Button>
          </div>
        </div>
        <p className="view-subtitle">
          角色 = 人设（怎么说话、干什么）+ 备忘（事实性偏好）+ 引擎 + 技能 + 信任档 + 默认立场。
        </p>
      </div>

      <div className="split-view roster-split-view">
        {showListColumn ? (
          <div className="list-column roster-list-column" aria-label="角色列表">
            <div className="roster-filter">
              <Search size={14} strokeWidth={1.6} aria-hidden="true" />
              <input
                id="roster-filter-input"
                className="input"
                type="search"
                aria-label="搜索角色"
                placeholder="搜索角色、引擎或模型"
                value={roleFilter}
                onChange={(e) => setRoleFilter(e.target.value)}
              />
            </div>
            <div ref={listScrollerRef} className="scroller roster-list-scroller">
              {rosterAgents.length === 0 ? (
                <div className="v6-set-note" style={{ padding: '12px' }}>
                  还没有角色：点右上角「新建角色」，这里就会列出可委派的智能体。
                </div>
              ) : filteredRosterAgents.length === 0 ? (
                <div className="v6-set-note" style={{ padding: '12px' }}>
                  没有符合「{roleFilter}」的角色，清空搜索框可恢复完整列表。
                </div>
              ) : (
                filteredRosterAgents.map((agent) => {
                  const isActive = !creatingRoster && selectedAgent?.id === agent.id;
                  const probe = engineProbeByAdapter.get(agent.adapterId);
                  const avail = probe !== undefined ? getEngineAvailability(probe) : null;
                  const engineWarn =
                    avail !== null && !avail.usable
                      ? `引擎异常：${engineAvailabilityLabel(avail.reason)}`
                      : null;
                  const skillCount = (agent.skillIds ?? []).length;
                  const primaryMeta = [
                    engineDisplayName(agent.adapterId),
                    agent.model ?? '引擎默认',
                  ].join(' · ');
                  const fullTitle = [
                    primaryMeta,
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
                            {!agent.enabled ? <Badge>已禁用</Badge> : null}
                          </div>
                          <div className="roster-role-row__meta" title={fullTitle}>
                            {primaryMeta}
                          </div>
                        </div>
                      </div>
                      {engineWarn !== null ? (
                        <div className="roster-role-row__warn" role="status">
                          <span className="status-dot status-dot--err" aria-hidden="true" />
                          <span>{engineWarn}</span>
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
          <div ref={detailScrollerRef} className="detail-column roster-detail-column">
            {isNarrowViewport ? (
              <div className="roster-narrow-bar">
                <Button
                  id="btn-roster-back-list"
                  size="sm"
                  variant="ghost"
                  disabled={rosterBusy}
                  onClick={handleNarrowBackToList}
                >
                  <ArrowLeft size={14} strokeWidth={1.6} aria-hidden="true" />
                  <span>返回角色列表</span>
                </Button>
              </div>
            ) : null}

            {!creatingRoster && selectedAgent === null ? (
              <div className="v6-set-group">
                <div className="v6-set-row">
                  <div className="v6-set-row__label">
                    <span className="v6-set-row__title">还没有选中角色</span>
                    <span className="v6-set-row__hint">
                      从左侧选择一个角色开始编辑，或点右上角「新建角色」。
                    </span>
                  </div>
                  <div className="v6-set-row__control" />
                </div>
              </div>
            ) : (
              <form
                id="roster-editor-form"
                className="roster-editor-form"
                onSubmit={(e) => {
                  void handleSaveRoster(e);
                }}
              >
                <div className="roster-editor-head">
                  <div>
                    <h3 id="roster-editor-heading">
                      {creatingRoster ? '新建智能体角色' : selectedAgent?.displayName}
                    </h3>
                    <div id="roster-editor-subtitle" className="v6-set-row__hint">
                      {creatingRoster
                        ? '填写角色名称、CLI 引擎、模型、技能、提示词与信任档位'
                        : `${selectedAgent?.isBuiltinPreset ? '内置预置角色' : '自定义智能体角色'} · 当前档位：${TRUST_MODE_SPECS[rosterTrustMode].label}${isDirty ? '（草稿未保存）' : ''}`}
                    </div>
                  </div>

                  {!creatingRoster && selectedAgent !== null ? (
                    <Button
                      size="sm"
                      variant={selectedAgent.enabled ? 'danger' : 'secondary'}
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
                    <div className="roster-engine-alert__body">
                      <AlertTriangle size={16} strokeWidth={1.8} aria-hidden="true" />
                      <span className="min-w-0">
                        <strong className="roster-engine-alert__title">
                          绑定引擎 {engineDisplayName(engineProbe.adapterId)} 当前不可用（
                          {engineAvailabilityLabel(engineAvailability!.reason)}）
                        </strong>
                        <span className="roster-engine-alert__detail">
                          {engineAvailabilityDetail(engineProbe)}
                        </span>
                      </span>
                    </div>
                    <div className="v6-settings-head-actions">
                      <Button
                        size="sm"
                        variant="ghost"
                        onClick={() => {
                          requestGuardedAction(() => {
                            openSettings('engines', { adapterId: engineProbe.adapterId });
                          });
                        }}
                      >
                        前往引擎
                      </Button>
                      {fallbackEngine !== null ? (
                        <Button
                          size="sm"
                          variant="secondary"
                          onClick={() => {
                            setRosterAdapter(fallbackEngine.adapterId);
                            setRosterModel('');
                            setUseCustomModelInput(false);
                          }}
                        >
                          切至 {engineDisplayName(fallbackEngine.adapterId)}
                        </Button>
                      ) : null}
                    </div>
                  </div>
                ) : null}

                {rosterError !== null ? (
                  <div role="alert" className="form-error roster-error-bar">
                    <AlertTriangle size={14} strokeWidth={1.6} aria-hidden="true" />
                    <span>{rosterError.message}</span>
                    {rosterError.retryable ? (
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
                    ) : null}
                  </div>
                ) : null}

                {/* 1. 身份与引擎 */}
                <section className="v6-set-section" data-settings-group="identity" aria-label="身份与引擎">
                  <div className="v6-set-section__head">
                    <h4 className="v6-set-section__title">身份与引擎</h4>
                  </div>
                  <div className="v6-set-group">
                    <div className="v6-set-row">
                      <div className="v6-set-row__label">
                        <label htmlFor="roster-name-input">角色名称</label>
                        <span className="v6-set-row__hint">在对话、圆桌与委派列表里显示的名字。</span>
                      </div>
                      <div className="v6-set-row__control">
                        <input
                          id="roster-name-input"
                          className="input"
                          placeholder="例如：架构师 / 前端工程师"
                          value={rosterName}
                          onChange={(e) => setRosterName(e.target.value)}
                          required
                        />
                      </div>
                    </div>

                    <div className="v6-set-row">
                      <div className="v6-set-row__label">
                        <label htmlFor="roster-adapter-select">绑定 CLI 引擎</label>
                        <span className="v6-set-row__hint">切换引擎会清空下方已选模型。</span>
                      </div>
                      <div className="v6-set-row__control">
                        <select
                          id="roster-adapter-select"
                          className="select"
                          value={rosterAdapter}
                          onChange={(e) => {
                            const nextAdapter = e.target.value as AdapterId;
                            if (nextAdapter !== rosterAdapter) {
                              setRosterAdapter(nextAdapter);
                              setRosterModel('');
                              setUseCustomModelInput(false);
                            }
                          }}
                        >
                          {ADAPTER_IDS.map((id) => (
                            <option key={id} value={id}>
                              {engineDisplayName(id)}
                            </option>
                          ))}
                        </select>
                      </div>
                    </div>

                    <div className="v6-set-row">
                      <div className="v6-set-row__label">
                        <label htmlFor="roster-model-select">默认模型</label>
                        <span className="v6-set-row__hint">留空跟随引擎默认，也可手动输入模型 ID。</span>
                      </div>
                      <div className="v6-set-row__control">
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

                    <div className="v6-set-row">
                      <div className="v6-set-row__label">
                        <span className="v6-set-row__title">推理强度</span>
                        <span className="v6-set-row__hint">只列出当前引擎真实支持的档位。</span>
                      </div>
                      <div className="v6-set-row__control">
                        <div className="segmented" role="radiogroup" aria-label="推理强度">
                          {supportedEfforts.map((ef) => (
                            <button
                              key={ef}
                              type="button"
                              role="radio"
                              aria-checked={effectiveRosterEffort === ef}
                              className="segmented-btn"
                              onClick={() => setRosterEffort(ef)}
                            >
                              {ef}
                            </button>
                          ))}
                        </div>
                      </div>
                    </div>

                    <div className="v6-set-row roster-planner-field">
                      <div className="v6-set-row__label">
                        <span className="v6-set-row__title">可担任 Planner</span>
                        <span className="v6-set-row__hint">勾选后该角色可以接收并委派子任务。</span>
                      </div>
                      <div className="v6-set-row__control">
                        <label className="checkbox-label roster-checkbox-label" htmlFor="roster-can-delegate">
                          <input
                            id="roster-can-delegate"
                            type="checkbox"
                            checked={rosterCanDelegate}
                            onChange={(e) => setRosterCanDelegate(e.target.checked)}
                          />
                          <span>可担任 Planner（可委派）</span>
                        </label>
                        {plannerCapabilityChecking ? (
                          <div className="v6-set-row__hint" role="status">
                            正在检测本地引擎的 Planner MCP 能力…
                          </div>
                        ) : plannerIncompatible ? (
                          <div
                            id="roster-planner-incompat-warning"
                            role="alert"
                            className="form-error"
                          >
                            {plannerIncompatibleMessage(rosterAdapter)}
                          </div>
                        ) : (
                          <div className="v6-set-row__hint">
                            Planner 角色需要支持 MCP 工具的引擎（Claude Code / OpenAI Codex / OpenCode / 支持内置 MCP 的 Pi Coding Agent）。取消勾选后该角色仅作为专家或群聊成员执行，可选任意引擎。
                          </div>
                        )}
                      </div>
                    </div>
                  </div>
                </section>

                {/* 2. 能力与范围 */}
                <section className="v6-set-section" data-settings-group="capability" aria-label="能力与范围">
                  <div className="v6-set-section__head">
                    <h4 className="v6-set-section__title">能力与范围</h4>
                  </div>
                  <div className="v6-set-group">
                    <div className="v6-set-row">
                      <div className="v6-set-row__label">
                        <label htmlFor="roster-specialty-input">适用任务范围</label>
                        <span className="v6-set-row__hint">（whenToUse）委派与路由时用来判断该把什么活交给这个角色。</span>
                      </div>
                      <div className="v6-set-row__control">
                        <textarea
                          id="roster-specialty-input"
                          className="textarea"
                          rows={2}
                          placeholder="例如：负责前端页面开发、组件样式与交互体验，或高难方案审核"
                          value={rosterSpecialty}
                          onChange={(e) => setRosterSpecialty(e.target.value)}
                        />
                      </div>
                    </div>

                    <div className="v6-set-row">
                      <div className="v6-set-row__label">
                        <span className="v6-set-row__title">权限模式</span>
                        <span className="v6-set-row__hint">决定这个角色默认能读还是能写代码。</span>
                      </div>
                      <div className="v6-set-row__control">
                        <div className="segmented" role="radiogroup" aria-label="角色权限模式">
                          <button
                            type="button"
                            role="radio"
                            aria-checked={rosterPermissionMode === 'readonly_review'}
                            className="segmented-btn"
                            onClick={() => setRosterPermissionMode('readonly_review')}
                          >
                            只读设计 / 审核
                          </button>
                          <button
                            type="button"
                            role="radio"
                            aria-checked={rosterPermissionMode === 'workspace_write'}
                            className="segmented-btn"
                            onClick={() => setRosterPermissionMode('workspace_write')}
                          >
                            代码读写开发
                          </button>
                        </div>
                      </div>
                    </div>

                    <div className="v6-set-row">
                      <div className="v6-set-row__label">
                        <label htmlFor="roster-exec-target-select">执行通道</label>
                        <span className="v6-set-row__hint">无头 CLI 适合并发工作树；IDE 伴生窗口适合观察过程。</span>
                      </div>
                      <div className="v6-set-row__control">
                        <select
                          id="roster-exec-target-select"
                          className="select"
                          value={rosterExecutionTarget}
                          onChange={(e) =>
                            setRosterExecutionTarget(e.target.value as RoleExecutionTarget)
                          }
                        >
                          <option value="headless_cli">无头 CLI 模型执行（支持并发工作树）</option>
                          <option value="antigravity_ide">唤起 Antigravity IDE 伴生窗口</option>
                        </select>
                      </div>
                    </div>

                    <div className="v6-set-row">
                      <div className="v6-set-row__label">
                        <span className="v6-set-row__title">圆桌默认立场</span>
                        <span className="v6-set-row__hint">被点名参与圆桌讨论时的默认立场。</span>
                      </div>
                      <div className="v6-set-row__control">
                        <div className="segmented" role="group" aria-label="圆桌默认立场">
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

                    <div className="v6-set-row" id="roster-skills-section">
                      <div className="v6-set-row__label">
                        <label htmlFor="roster-skill-add-select">已绑定技能（{rosterSkillIds.length}）</label>
                        <span className="v6-set-row__hint">绑定后角色执行时会加载这些技能。</span>
                      </div>
                      <div className="v6-set-row__control">
                        <div className="roster-skill-row">
                          {rosterSkillIds.length === 0 ? (
                            <span className="v6-set-row__hint">还没有绑定技能，可从右侧下拉选择。</span>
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
                                    <X size={12} strokeWidth={1.7} aria-hidden="true" />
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
                            <span className="v6-set-row__hint">当前工作台还没有已登记的技能。</span>
                          )}
                        </div>
                      </div>
                    </div>
                  </div>
                </section>

                {/* 3. 人设与备忘 */}
                <section className="v6-set-section" data-settings-group="persona" aria-label="人设与备忘">
                  <div className="v6-set-section__head">
                    <h4 className="v6-set-section__title">人设与备忘</h4>
                  </div>
                  <div className="v6-set-group">
                    <div className="v6-set-row">
                      <div className="v6-set-row__label">
                        <label htmlFor="roster-prompt-input">人设与系统提示词</label>
                        <span className="v6-set-row__hint">含一句话职责简介与协作指令，决定怎么说话、干什么。</span>
                      </div>
                      <div className="v6-set-row__control">
                        <textarea
                          id="roster-prompt-input"
                          className="textarea textarea-tall"
                          placeholder="含一句话职责简介与协作指令，例如：资深全栈工程师，负责代码实现与单元测试，确保改动简洁可靠。"
                          value={rosterPrompt}
                          onChange={(e) => setRosterPrompt(e.target.value)}
                        />
                      </div>
                    </div>

                    <div className="v6-set-row">
                      <div className="v6-set-row__label">
                        <label htmlFor="roster-memo-input">备忘</label>
                        <span className="v6-set-row__hint">事实性偏好，会注入每轮上下文。</span>
                      </div>
                      <div className="v6-set-row__control">
                        <textarea
                          id="roster-memo-input"
                          className="textarea"
                          readOnly={memoLoading}
                          placeholder={memoLoading ? '正在读取角色备忘…' : '例如：任何网络写操作都必须显式授权。'}
                          value={rosterMemo}
                          onChange={(e) => setRosterMemo(e.target.value)}
                        />
                        <div className="v6-set-row__hint">
                          {memoLoading ? (
                            <span>正在读取备忘…</span>
                          ) : memoError !== null ? (
                            <span className="text-danger">{memoError}</span>
                          ) : memoExternalNotice !== null ? (
                            <span className="text-secondary">{memoExternalNotice}</span>
                          ) : memoUpdatedAt !== null ? (
                            <span title={formatFullTimestamp(memoUpdatedAt)}>
                              最后修改：{formatRelativeTime(memoUpdatedAt)} · 保存后下一轮起生效
                            </span>
                          ) : (
                            <span>保存后下一轮起生效</span>
                          )}
                        </div>
                      </div>
                    </div>
                  </div>
                </section>

                {/* 4. 信任档位 */}
                <section className="v6-set-section" data-settings-group="trust" aria-label="信任档位">
                  <div className="v6-set-section__head">
                    <h4 className="v6-set-section__title">信任档位</h4>
                  </div>
                  <div className="v6-set-group">
                    <div className="v6-set-row">
                      <div className="v6-set-row__label">
                        <span className="v6-set-row__title" id="roster-trust-label">信任档位</span>
                        <span className="v6-set-row__hint">三档后果并排可比较，选中后保存生效。</span>
                      </div>
                      <div className="v6-set-row__control">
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
                        <div className="v6-set-row__hint">
                          只读不是角色档位：它由任务或子任务决定。越界（超出子任务允许路径）不会在这里被拦，四个引擎都在回合结束后校验。
                        </div>
                      </div>
                    </div>
                  </div>
                </section>

                {/* 5. 底部粘性动作条 */}
                <div className="roster-save-bar">
                  <div className="roster-save-bar__row">
                    <div className="roster-save-bar__left">
                      {!creatingRoster && selectedAgent !== null && confirmDeleteRosterId !== selectedAgent.id ? (
                        <Button
                          size="sm"
                          variant="danger"
                          disabled={rosterBusy}
                          onClick={() => setConfirmDeleteRosterId(selectedAgent.id)}
                        >
                          <Trash2 size={14} strokeWidth={1.6} aria-hidden="true" />
                          <span>删除角色</span>
                        </Button>
                      ) : null}
                      <div className="roster-save-bar__status">
                        {partialMemoWarning !== null ? (
                          <div
                            className="roster-partial-warning"
                            role="alert"
                            data-roster-save-status="partial"
                          >
                            <AlertTriangle size={14} strokeWidth={1.6} aria-hidden="true" />
                            <span>{partialMemoWarning}</span>
                            {selectedAgent !== null ? (
                              <Button
                                id="btn-roster-retry-memo"
                                size="sm"
                                variant="ghost"
                                loading={memoRetrying}
                                disabled={rosterBusy || memoRetrying}
                                onClick={() => {
                                  void handleRetryMemoOnly(selectedAgent.id);
                                }}
                              >
                                仅重试保存备忘
                              </Button>
                            ) : null}
                          </div>
                        ) : savedFeedback !== null && !isDirty ? (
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
                        ) : (
                          <span className="v6-set-row__hint">修改会保存在本地，保存后立即生效。</span>
                        )}
                      </div>
                    </div>

                    <div className="v6-settings-head-actions">
                      {isDirty ? (
                        <Button
                          id="btn-roster-reset-draft"
                          size="sm"
                          variant="ghost"
                          disabled={rosterBusy}
                          onClick={handleResetDraft}
                        >
                          <RotateCcw size={13} strokeWidth={1.6} aria-hidden="true" />
                          <span>还原修改</span>
                        </Button>
                      ) : null}
                      {creatingRoster ? (
                        <Button
                          id="btn-roster-cancel-create"
                          size="sm"
                          disabled={rosterBusy}
                          onClick={() => {
                            requestGuardedAction(() => {
                              setCreatingRoster(false);
                              setRosterError(null);
                              setSavedFeedback(null);
                              setPartialMemoWarning(null);
                              if (selectedAgent !== null) {
                                hydrateFormFromAgent(selectedAgent);
                              } else {
                                openNewRosterFormUnchecked();
                                setCreatingRoster(false);
                              }
                            });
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
                        disabled={rosterBusy || plannerIncompatible || plannerCapabilityChecking}
                      >
                        {creatingRoster ? '创建角色' : '保存修改'}
                      </Button>
                    </div>
                  </div>

                  {!creatingRoster && selectedAgent !== null && confirmDeleteRosterId === selectedAgent.id ? (
                    <div className="roster-delete-confirm">
                      <span>
                        确认删除「{selectedAgent.displayName}」？角色配置与备忘文件将永久移除且不可恢复（若仍被历史对话、计划或子任务引用则无法删除，可改用停用）。
                      </span>
                      <div className="v6-settings-head-actions">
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
                    </div>
                  ) : null}
                </div>
              </form>
            )}
          </div>
        ) : null}
      </div>
    </div>
  );
}
