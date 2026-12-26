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
} from '@agent-delegate/contracts';
import { AlertTriangle, ArrowLeft, Check, ChevronRight, Plus, RotateCcw, Trash2 } from 'lucide-react';
import {
  type FormEvent,
  type ReactElement,
  useEffect,
  useMemo,
  useRef,
  useState,
} from 'react';
import { useIsNarrowViewport } from '../../shared/lib/viewport-focus.js';
import {
  engineAvailabilityDetail,
  engineAvailabilityLabel,
  selectAvailableEngine,
} from '../../shared/lib/engine-availability.js';
import { engineDisplayName } from '../../shared/lib/engine-consequences.js';
import { formatFullTimestamp, formatRelativeTime } from '../../shared/lib/format-time.js';
import { getSharedApiClient, useAppStore } from '../../shared/state/app-store.js';
import { Badge, Button } from '../../shared/ui/index.js';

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
    return 'Pi Coding Agent 当前版本不支持 Planner MCP 工具，不能绑定到「可担任 Planner（可委派）」的角色。请升级至支持内置 MCP 的 Pi Coding Agent（@earendil-works/pi-coding-agent），改选 Google Antigravity / Claude Code / OpenAI Codex / OpenCode，或取消勾选「可担任 Planner」。';
  }
  return `${engineDisplayName(adapterId)} 不支持 Planner MCP 工具，不能绑定到「可担任 Planner（可委派）」的角色。请改选 Google Antigravity / Claude Code / OpenAI Codex / OpenCode，或取消勾选「可担任 Planner」。`;
}

function defaultSupportedEfforts(adapterId: AdapterId): readonly ReasoningEffort[] {
  if (adapterId === 'antigravity') {
    return ['low', 'medium', 'high', 'xhigh', 'max'];
  }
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
  // Planner-capable roles are driven with MCP tools; use the live doctor capability report so
  // Pi Coding Agent builds with built-in MCP (builtin:mcp) are allowed as Planner while legacy
  // binaries without MCP remain blocked.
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
    setAdvancedOpen(false);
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
      if (!isNarrowViewport) {
        const scrollToDetailIfAbove = (): void => {
          const detailEl = detailScrollerRef.current;
          const shellEl = detailEl?.closest('.settings-shell');
          if (detailEl && shellEl) {
            const detailRect = detailEl.getBoundingClientRect();
            const shellRect = shellEl.getBoundingClientRect();
            if (detailRect.top < shellRect.top) {
              detailEl.scrollIntoView?.({ block: 'nearest' });
            }
          }
        };
        if (typeof globalThis.requestAnimationFrame === 'function') {
          globalThis.requestAnimationFrame(scrollToDetailIfAbove);
        } else {
          setTimeout(scrollToDetailIfAbove, 0);
        }
      }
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

  function handleToggleSkill(skillId: string): void {
    if (skillId.length === 0) {
      return;
    }
    setRosterSkillIds((prev) =>
      prev.includes(skillId) ? prev.filter((id) => id !== skillId) : [...prev, skillId],
    );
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
          <div className="row-sm shrink-0">
            <Button
              id="btn-roster-create"
              size="sm"
              variant="primary"
              disabled={rosterBusy}
              onClick={startNewRosterForm}
            >
              <Plus size={14} strokeWidth={1.5} />
              <span>新建角色</span>
            </Button>
          </div>
        </div>
        <div className="view-subtitle">
          角色 = 人设（怎么说话、干什么）+ 备忘（事实性偏好）+ 引擎 + 技能 + 信任档 + 默认立场。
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
                          {engineWarn !== null ? (
                            <div className="roster-role-row__warn" role="status">
                              {engineWarn}
                            </div>
                          ) : null}
                        </div>
                      </div>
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
                  disabled={rosterBusy}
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
                aria-labelledby="roster-editor-heading"
                onSubmit={(e) => {
                  void handleSaveRoster(e);
                }}
              >
                <div className="roster-editor-head">
                  <div className="roster-editor-head__meta min-w-0">
                    <h3 id="roster-editor-heading" className="roster-editor-head__title truncate">
                      {creatingRoster ? '新建智能体角色' : selectedAgent?.displayName}
                    </h3>
                    <span id="roster-editor-subtitle" className="roster-editor-head__sub">
                      {creatingRoster
                        ? '填写角色配置与信任档位'
                        : `${selectedAgent?.isBuiltinPreset ? '内置预置角色' : '自定义智能体角色'} · 当前档位：${TRUST_MODE_SPECS[rosterTrustMode].label}${isDirty ? '（草稿未保存）' : ''}`}
                    </span>
                  </div>

                  {!creatingRoster && selectedAgent !== null ? (
                    <Button
                      size="sm"
                      variant="ghost"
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
                        绑定引擎 {engineDisplayName(engineProbe.adapterId)} 当前不可用（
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
                        前往引擎
                      </Button>
                      {fallbackEngine !== null ? (
                        <Button
                          size="sm"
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

                  {/* 4. 推理强度（对齐原型下拉框，避免半栏多档位横向溢出） */}
                  <div className="field">
                    <label htmlFor="roster-effort-select">推理强度</label>
                    <select
                      id="roster-effort-select"
                      className="select roster-effort-select"
                      value={effectiveRosterEffort}
                      onChange={(e) => setRosterEffort(e.target.value as ReasoningEffort)}
                    >
                      {supportedEfforts.map((ef) => (
                        <option key={ef} value={ef}>
                          {ef}
                        </option>
                      ))}
                    </select>
                  </div>
                </div>

                {/* 5. 圆桌默认立场 */}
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

                {/* 6. 信任档位（M3 C7-A；三档后果并排可比较，紧接圆桌立场） */}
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
                    只读由权限模式或子任务决定；越界统一在回合结束后校验。
                  </div>
                </div>

                {/* 7. 人设（怎么说话、干什么） */}
                <div className="field">
                  <label htmlFor="roster-prompt-input">人设（怎么说话、干什么）</label>
                  <textarea
                    id="roster-prompt-input"
                    className="textarea textarea-tall"
                    placeholder="含一句话职责简介与协作指令，例如：资深全栈工程师，负责代码实现与单元测试，确保改动简洁可靠。"
                    value={rosterPrompt}
                    onChange={(e) => setRosterPrompt(e.target.value)}
                  />
                </div>

                {/* 8. 备忘（事实性偏好；独立契约，会注入每轮上下文） */}
                <div className="field">
                  <div className="roster-field-label-row">
                    <label htmlFor="roster-memo-input">备忘（事实性偏好，会注入每轮上下文）</label>
                    <span className="roster-field-meta">
                      {memoLoading ? (
                        <span>正在读取备忘…</span>
                      ) : memoError !== null ? (
                        <span className="text-danger">{memoError}</span>
                      ) : memoExternalNotice !== null ? (
                        <span className="text-secondary">{memoExternalNotice}</span>
                      ) : memoUpdatedAt !== null ? (
                        <span
                          title={`最后修改：${formatFullTimestamp(memoUpdatedAt)} · 保存后下一轮起生效`}
                        >
                          更新于 {formatRelativeTime(memoUpdatedAt)}
                        </span>
                      ) : (
                        <span>保存后下轮生效</span>
                      )}
                    </span>
                  </div>
                  <textarea
                    id="roster-memo-input"
                    rows={1}
                    className="textarea roster-memo-input"
                    readOnly={memoLoading}
                    placeholder={memoLoading ? '正在读取角色备忘…' : '例如：任何网络写操作都必须显式授权。'}
                    value={rosterMemo}
                    onChange={(e) => setRosterMemo(e.target.value)}
                  />
                </div>

                {/* 9. 技能（对齐原型可切换 pill chip；绿色勾选代表已绑定） */}
                <div className="field" id="roster-skills-section">
                  <label id="roster-skills-label">技能</label>
                  <div className="roster-skill-chips" role="group" aria-labelledby="roster-skills-label">
                    {displaySkillItems.length === 0 ? (
                      <span className="muted text-xs">当前工作台还没有已登记的技能。</span>
                    ) : (
                      displaySkillItems.map((item) => (
                        <button
                          key={item.id}
                          type="button"
                          className={`roster-skill-toggle${item.bound ? ' is-on' : ''}`}
                          aria-pressed={item.bound}
                          data-skill-id={item.id}
                          data-bound-skill-id={item.bound ? item.id : undefined}
                          data-unbind-skill-id={item.bound ? item.id : undefined}
                          onClick={() => handleToggleSkill(item.id)}
                        >
                          {item.bound ? <Check size={12} strokeWidth={2.5} aria-hidden="true" /> : null}
                          <span>{item.name}</span>
                        </button>
                      ))
                    )}
                  </div>
                </div>

                {/* 10. 委派与高级配置（产品路由能力，默认折叠避免干扰原型主表单；Planner 不兼容或检测中自动展开） */}
                <details
                  className="roster-advanced-details"
                  open={effectiveAdvancedOpen}
                  onToggle={(e) => {
                    if (forceAdvancedOpen) {
                      return;
                    }
                    const nextOpen = (e.currentTarget as HTMLDetailsElement).open;
                    if (nextOpen !== advancedOpen) {
                      setAdvancedOpen(nextOpen);
                    }
                  }}
                >
                  <summary className="roster-advanced-summary">
                    <span className="roster-advanced-summary__lead">
                      <ChevronRight
                        size={14}
                        strokeWidth={1.7}
                        className="roster-advanced-summary__chevron"
                        aria-hidden="true"
                      />
                      <span className="roster-advanced-summary__title">委派与高级配置</span>
                    </span>
                    <span className="roster-advanced-summary__meta">
                      {rosterCanDelegate ? '可担任 Planner' : '仅专家/群聊'} ·{' '}
                      {rosterPermissionMode === 'readonly_review' ? '只读设计/审核' : '代码读写开发'} ·{' '}
                      {rosterExecutionTarget === 'antigravity_ide' ? 'Antigravity IDE' : '无头 CLI'}
                    </span>
                  </summary>
                  <div className="roster-advanced-body">
                    <div className="field roster-planner-field">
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
                        <div className="field-hint" role="status">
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
                        <div className="field-hint">
                          Planner 角色需要支持 MCP 工具的引擎（Google Antigravity / Claude Code / OpenAI Codex / OpenCode / 支持内置 MCP 的 Pi Coding Agent）。取消勾选后该角色仅作为专家或群聊成员执行，可选任意引擎。
                        </div>
                      )}
                    </div>

                    <div className="field">
                      <label htmlFor="roster-specialty-input">适用任务范围（whenToUse）</label>
                      <input
                        id="roster-specialty-input"
                        className="input"
                        placeholder="例如：负责前端页面开发、组件样式与交互体验，或高难方案审核"
                        value={rosterSpecialty}
                        onChange={(e) => setRosterSpecialty(e.target.value)}
                      />
                    </div>

                    <div className="field">
                      <label>权限模式</label>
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

                    <div className="field">
                      <label htmlFor="roster-exec-target-select">执行通道</label>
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
                </details>

                {/* 9. 底部保存反馈与操作栏 */}
                <div className="roster-save-bar">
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
                    ) : null}
                  </div>

                  <div className="row-between" style={{ width: '100%', flexWrap: 'wrap', gap: '10px' }}>
                    <div>
                      {!creatingRoster && selectedAgent !== null ? (
                        confirmDeleteRosterId === selectedAgent.id ? (
                          <div className="roster-delete-confirm">
                            <span className="text-danger text-xs">
                              确认删除「{selectedAgent.displayName}」？角色配置与备忘文件将永久移除且不可恢复（若仍被历史对话、计划或子任务引用则无法删除，可改用停用）。
                            </span>
                            <div className="row-xs">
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
                </div>
              </form>
            )}
          </div>
        ) : null}
      </div>
    </div>
  );
}
