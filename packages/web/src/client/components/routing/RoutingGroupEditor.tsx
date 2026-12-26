import {
  REASONING_EFFORTS,
  type ReasoningEffort,
  type RosterAgent,
  type RoutingCompilationPreview,
  type RoutingConditionChip,
  type RoutingExecutionMode,
  TASK_CATEGORIES,
  TASK_DIFFICULTIES,
  type TaskCategory,
  type TaskDifficulty,
  type TaskRoutingGroup,
  type TaskRoutingGroupRevision,
  type TaskRoutingReceipt,
  type TaskRoutingRule,
  supportsPlannerMcp,
} from '@agent-delegate/contracts';
import {
  ArrowDown,
  ArrowRight,
  ArrowUp,
  Check,
  History,
  Info,
  Pencil,
  Play,
  Plus,
  RotateCcw,
  Save,
  ShieldCheck,
  Sparkles,
  Trash2,
  Wand2,
  X,
} from 'lucide-react';
import { type ReactElement, useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { adapterDisplayName } from '../../shared/lib/engine-availability.js';
import { formatRelativeTime } from '../../shared/lib/format-time.js';
import { useAppStore } from '../../shared/state/app-store.js';
import { Badge, Button, Modal } from '../../shared/ui/index.js';
import { QuickRoleDrawer } from './QuickRoleDrawer.js';
import { TaskRoutingReceiptBar } from './TaskRoutingReceipt.js';

export interface RoutingGroupEditorProps {
  readonly workspaceId: string | null;
  readonly onDirtyChange?: (dirty: boolean) => void;
}

const DIFFICULTY_LABELS: Readonly<Record<TaskDifficulty, string>> = {
  simple: '简单',
  medium: '中等',
  hard: '高难',
};

const CATEGORY_LABELS: Readonly<Record<TaskCategory, string>> = {
  solution_design: '方案设计',
  plan_review: '方案审核',
  code_review: '代码审核',
  frontend: '前端页面',
  backend: '后端核心',
  test_debug: '测试排查',
  quick_edit: '轻量快修',
  docs_ops: '文档配置',
};

const EXECUTION_MODE_LABELS: Readonly<Record<RoutingExecutionMode, string>> = {
  auto_by_scope: '自动按范围直派/拆解',
  direct_specialist: '专职直派（免主规划器）',
  planner_dag: '主规划器只读拆解 DAG',
};

const REVISION_SOURCE_LABELS: Readonly<Record<string, string>> = {
  seed: '初始化',
  manual: '手动保存',
  nl_compile: '智能修改',
  rollback: '版本回滚',
  recommended_team: '推荐团队',
};

const NL_EXAMPLE_PROMPTS = [
  '方案设计、方案审核、代码审核等高难度任务交给 gpt 系列的模型执行，前端页面开发等交给 antigravity 执行，简单的任务开发可以交给 pi agent 中的普通大模型',
  '把高难架构设计和安全审计交给 GPT 只读审核员，后端核心开发交给 Claude，简单文档和小修交给 Pi 快修助手',
  '关闭自动审核',
];

const DRY_RUN_SAMPLES = [
  { label: '简单快修', prompt: '把 README 里的端口号示例改成 4310' },
  { label: '前端页面', prompt: '重新设计设置页角色卡片的空状态与悬停交互' },
  { label: '代码审核', prompt: '全面审核这套并发队列锁机制是否存在竞态死锁风险' },
  { label: '跨模块大任务', prompt: '请完成跨模块前后端联调开发：新增数据库迁移并更新前端设置页面和服务端 API' },
];

function formatConditionChip(chip: RoutingConditionChip): string {
  switch (chip.kind) {
    case 'difficulty':
      return `难度: ${chip.values.map((v) => DIFFICULTY_LABELS[v] ?? v).join(' / ')}`;
    case 'category':
      return `类型: ${chip.values.map((v) => CATEGORY_LABELS[v] ?? v).join(' / ')}`;
    case 'intent':
      return `意图是: ${chip.description}`;
    case 'path_glob':
      return `路径匹配: ${chip.globs.join(', ')}`;
    case 'token_min':
      return `≥ ${chip.minTokens} token`;
    case 'has_image':
      return '包含图片附件';
    case 'subtask_origin':
      return '子代理发出';
    case 'keyword_or_slash':
      return `关键词: ${chip.patterns.join(', ')}`;
    case 'cross_domain':
      return '涉及跨前后端多模块';
  }
}

function synthesizeFallbackGroup(
  agents: readonly RosterAgent[],
  workspaceId: string | null,
): TaskRoutingGroup {
  const planner =
    agents.find((a) => a.enabled && a.canDelegate && supportsPlannerMcp(a.adapterId)) ??
    agents.find((a) => supportsPlannerMcp(a.adapterId)) ??
    agents[0];
  const mainPlannerRoleId = planner?.id ?? 'preset_main_planner';
  const pool = agents.filter((a) => a.id !== mainPlannerRoleId).map((a) => a.id);
  return {
    id: 'rg_global_default',
    workspaceId,
    name: '高低搭配智能路由组',
    note: '高难设计与审核(高推理只读) · 前端页面(专职前端) · 简单任务(轻量直派) · 跨模块复杂任务(主规划器拆解)',
    mainPlannerRoleId,
    fallbackPlannerRoleIds: [],
    classifierConfig: { mode: 'auto_fast', model: null, confidenceThreshold: 0.45 },
    candidateRolePoolIds: pool,
    rules: [],
    revision: 1,
    updatedAt: new Date().toISOString(),
  };
}

interface RoutingGroupDraftBaseline {
  readonly name: string;
  readonly note: string;
  readonly mainPlannerRoleId: string;
  readonly fallbackPlannerRoleIds: readonly string[];
  readonly candidateRolePoolIds: readonly string[];
  readonly rules: readonly TaskRoutingRule[];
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

function sameConditionChip(a: RoutingConditionChip, b: RoutingConditionChip): boolean {
  if (a.kind !== b.kind) {
    return false;
  }
  switch (a.kind) {
    case 'difficulty':
      return b.kind === 'difficulty' && sameStringList(a.values, b.values);
    case 'category':
      return b.kind === 'category' && sameStringList(a.values, b.values);
    case 'intent':
      return b.kind === 'intent' && a.description === b.description;
    case 'path_glob':
      return b.kind === 'path_glob' && sameStringList(a.globs, b.globs);
    case 'token_min':
      return b.kind === 'token_min' && a.minTokens === b.minTokens;
    case 'keyword_or_slash':
      return b.kind === 'keyword_or_slash' && sameStringList(a.patterns, b.patterns);
    case 'has_image':
    case 'subtask_origin':
    case 'cross_domain':
      return true;
  }
}

function sameRoutingRuleList(
  a: readonly TaskRoutingRule[],
  b: readonly TaskRoutingRule[],
): boolean {
  if (a.length !== b.length) {
    return false;
  }
  for (let i = 0; i < a.length; i += 1) {
    const ra = a[i]!;
    const rb = b[i]!;
    if (
      ra.id !== rb.id ||
      ra.enabled !== rb.enabled ||
      ra.priority !== rb.priority ||
      ra.name !== rb.name ||
      ra.effortOverride !== rb.effortOverride ||
      ra.executionMode !== rb.executionMode ||
      ra.verifyReviewerRoleId !== rb.verifyReviewerRoleId ||
      !sameStringList(ra.targetRoleIds, rb.targetRoleIds) ||
      ra.conditions.length !== rb.conditions.length
    ) {
      return false;
    }
    for (let c = 0; c < ra.conditions.length; c += 1) {
      if (!sameConditionChip(ra.conditions[c]!, rb.conditions[c]!)) {
        return false;
      }
    }
  }
  return true;
}

function cloneRoutingRule(rule: TaskRoutingRule): TaskRoutingRule {
  return {
    ...rule,
    conditions: rule.conditions.map((chip) => {
      switch (chip.kind) {
        case 'difficulty':
          return { kind: 'difficulty', values: [...chip.values] };
        case 'category':
          return { kind: 'category', values: [...chip.values] };
        case 'path_glob':
          return { kind: 'path_glob', globs: [...chip.globs] };
        case 'keyword_or_slash':
          return { kind: 'keyword_or_slash', patterns: [...chip.patterns] };
        default:
          return { ...chip };
      }
    }),
    targetRoleIds: [...rule.targetRoleIds],
  };
}

export function RoutingGroupEditor({
  workspaceId,
  onDirtyChange,
}: RoutingGroupEditorProps): ReactElement {
  const doctorReport = useAppStore((s) => s.doctorReport);
  const rosterAgents = useAppStore((s) => s.rosterAgents);
  const driversModels = useAppStore((s) => s.driversModels);
  const activeRoutingGroupByScope = useAppStore((s) => s.activeRoutingGroupByScope);
  const loadActiveRoutingGroup = useAppStore((s) => s.loadActiveRoutingGroup);
  const saveActiveRoutingGroup = useAppStore((s) => s.saveActiveRoutingGroup);
  const compileNaturalLanguageRouting = useAppStore((s) => s.compileNaturalLanguageRouting);
  const applyCompiledRouting = useAppStore((s) => s.applyCompiledRouting);
  const dryRunRouting = useAppStore((s) => s.dryRunRouting);
  const listRoutingGroupRevisions = useAppStore((s) => s.listRoutingGroupRevisions);
  const rollbackRoutingGroup = useAppStore((s) => s.rollbackRoutingGroup);
  const applyRecommendedTeam = useAppStore((s) => s.applyRecommendedTeam);
  const updateRosterAgent = useAppStore((s) => s.updateRosterAgent);
  const unsavedDraftSource = useAppStore((s) => s.unsavedDraftSource);
  const setUnsavedDraftSource = useAppStore((s) => s.setUnsavedDraftSource);
  const pushNotification = useAppStore((s) => s.pushNotification);

  const scopeKey = workspaceId ?? '__global__';
  const rawActiveEntry =
    activeRoutingGroupByScope[scopeKey] ?? activeRoutingGroupByScope['__global__'] ?? null;
  const activeEntry =
    rawActiveEntry !== null &&
    rawActiveEntry.group !== undefined &&
    Array.isArray(rawActiveEntry.group.rules)
      ? rawActiveEntry
      : null;

  const [draftName, setDraftName] = useState('高低搭配智能路由组');
  const [draftNote, setDraftNote] = useState('');
  const [draftMainPlannerId, setDraftMainPlannerId] = useState('');
  const [draftFallbackPlanners, setDraftFallbackPlanners] = useState<readonly string[]>([]);
  const [draftPoolIds, setDraftPoolIds] = useState<readonly string[]>([]);
  const [draftRules, setDraftRules] = useState<readonly TaskRoutingRule[]>([]);
  const [baseline, setBaseline] = useState<RoutingGroupDraftBaseline | null>(null);
  const [saving, setSaving] = useState(false);
  const [applyingRecommended, setApplyingRecommended] = useState(false);
  const [highlightedRuleId, setHighlightedRuleId] = useState<string | null>(null);

  // Condition chip inline adder state (keyed by rule id)
  const [addingCondRuleId, setAddingCondRuleId] = useState<string | null>(null);
  const [newCondKind, setNewCondKind] = useState<RoutingConditionChip['kind']>('category');
  const [newCondDifficulty, setNewCondDifficulty] = useState<TaskDifficulty>('hard');
  const [newCondCategory, setNewCondCategory] = useState<TaskCategory>('frontend');
  const [newCondText, setNewCondText] = useState('');
  const [newCondTokens, setNewCondTokens] = useState('80000');

  // Modals & Drawer
  const [roleDrawerOpen, setRoleDrawerOpen] = useState(false);
  const [editingRole, setEditingRole] = useState<RosterAgent | null>(null);
  const [nlModalOpen, setNlModalOpen] = useState(false);
  const [nlInstruction, setNlInstruction] = useState('');
  const [nlCompiling, setNlCompiling] = useState(false);
  const [nlApplying, setNlApplying] = useState(false);
  const [nlPreview, setNlPreview] = useState<RoutingCompilationPreview | null>(null);
  const [nlError, setNlError] = useState<string | null>(null);

  const [historyModalOpen, setHistoryModalOpen] = useState(false);
  const [revisions, setRevisions] = useState<readonly TaskRoutingGroupRevision[]>([]);
  const [historyLoading, setHistoryLoading] = useState(false);
  const [rollingBackRev, setRollingBackRev] = useState<number | null>(null);

  const [dryRunModalOpen, setDryRunModalOpen] = useState(false);
  const [dryRunPrompt, setDryRunPrompt] = useState('');
  const [dryRunning, setDryRunning] = useState(false);
  const [dryRunReceipt, setDryRunReceipt] = useState<TaskRoutingReceipt | null>(null);

  const dirty = useMemo(() => {
    if (baseline === null) {
      return false;
    }
    return (
      draftName !== baseline.name ||
      draftNote !== baseline.note ||
      draftMainPlannerId !== baseline.mainPlannerRoleId ||
      !sameStringList(draftFallbackPlanners, baseline.fallbackPlannerRoleIds) ||
      !sameStringList(draftPoolIds, baseline.candidateRolePoolIds) ||
      !sameRoutingRuleList(draftRules, baseline.rules)
    );
  }, [
    baseline,
    draftName,
    draftNote,
    draftMainPlannerId,
    draftFallbackPlanners,
    draftPoolIds,
    draftRules,
  ]);

  const onDirtyChangeRef = useRef(onDirtyChange);
  onDirtyChangeRef.current = onDirtyChange;

  useEffect(() => {
    if (onDirtyChange !== undefined) {
      onDirtyChange(dirty);
      return;
    }
    if (dirty) {
      if (unsavedDraftSource === null) {
        setUnsavedDraftSource('assets');
      }
    } else if (unsavedDraftSource === 'assets') {
      setUnsavedDraftSource(null);
    }
  }, [dirty, onDirtyChange, unsavedDraftSource, setUnsavedDraftSource]);

  useEffect(() => {
    return () => {
      if (onDirtyChangeRef.current !== undefined) {
        onDirtyChangeRef.current(false);
      } else if (useAppStore.getState().unsavedDraftSource === 'assets') {
        setUnsavedDraftSource(null);
      }
    };
  }, [setUnsavedDraftSource]);

  useEffect(() => {
    setBaseline(null);
    setHighlightedRuleId(null);
    setAddingCondRuleId(null);
    void loadActiveRoutingGroup(workspaceId);
  }, [workspaceId, loadActiveRoutingGroup]);

  const effectiveGroup: TaskRoutingGroup = useMemo(() => {
    if (activeEntry !== null) {
      return activeEntry.group;
    }
    return synthesizeFallbackGroup(rosterAgents, workspaceId);
  }, [activeEntry, rosterAgents, workspaceId]);

  const hydrateFromGroup = useCallback((group: TaskRoutingGroup): void => {
    const fallbackCopy = [...group.fallbackPlannerRoleIds];
    const poolCopy = [...group.candidateRolePoolIds];
    const rulesCopy = group.rules.map(cloneRoutingRule);
    setDraftName(group.name);
    setDraftNote(group.note);
    setDraftMainPlannerId(group.mainPlannerRoleId);
    setDraftFallbackPlanners(fallbackCopy);
    setDraftPoolIds(poolCopy);
    setDraftRules(rulesCopy);
    setBaseline({
      name: group.name,
      note: group.note,
      mainPlannerRoleId: group.mainPlannerRoleId,
      fallbackPlannerRoleIds: fallbackCopy,
      candidateRolePoolIds: poolCopy,
      rules: rulesCopy.map(cloneRoutingRule),
    });
  }, []);

  useEffect(() => {
    if (!dirty) {
      hydrateFromGroup(effectiveGroup);
    }
  }, [effectiveGroup, dirty, hydrateFromGroup]);

  const agentById = useMemo(() => {
    const map = new Map<string, RosterAgent>();
    for (const a of rosterAgents) {
      map.set(a.id, a);
    }
    return map;
  }, [rosterAgents]);

  const plannerEligibleAgents = useMemo(
    () => rosterAgents.filter((a) => supportsPlannerMcp(a.adapterId, doctorReport)),
    [rosterAgents, doctorReport],
  );

  // Ordered role pool combining explicit pool order + any remaining specialist roles
  const orderedPoolAgents = useMemo(() => {
    const seen = new Set<string>();
    const list: RosterAgent[] = [];
    for (const id of draftPoolIds) {
      const a = agentById.get(id);
      if (a !== undefined && !seen.has(a.id)) {
        seen.add(a.id);
        list.push(a);
      }
    }
    for (const a of rosterAgents) {
      if (a.id !== draftMainPlannerId && !seen.has(a.id)) {
        seen.add(a.id);
        list.push(a);
      }
    }
    return list;
  }, [draftPoolIds, agentById, rosterAgents, draftMainPlannerId]);

  const readOnlyReviewers = useMemo(
    () =>
      rosterAgents.filter(
        (a) =>
          a.enabled &&
          ((a.permissionMode ?? 'workspace_write') === 'readonly_review' ||
            a.monogram === 'CR' ||
            a.monogram === 'SR' ||
            a.monogram === 'AR'),
      ),
    [rosterAgents],
  );

  const handleMovePool = (index: number, delta: -1 | 1): void => {
    const ids = orderedPoolAgents.map((a) => a.id);
    const nextIdx = index + delta;
    if (nextIdx < 0 || nextIdx >= ids.length) {
      return;
    }
    const copy = [...ids];
    const tmp = copy[index]!;
    copy[index] = copy[nextIdx]!;
    copy[nextIdx] = tmp;
    setDraftPoolIds(copy);
  };

  const handleToggleAgentEnabled = async (agent: RosterAgent): Promise<void> => {
    try {
      await updateRosterAgent(agent.id, { enabled: !agent.enabled });
    } catch (err) {
      pushNotification(
        'error',
        '切换角色状态失败',
        err instanceof Error ? err.message : '无法更新角色启用状态。',
      );
    }
  };

  const updateRule = (ruleId: string, updater: (r: TaskRoutingRule) => TaskRoutingRule): void => {
    setDraftRules((prev) => prev.map((r) => (r.id === ruleId ? updater(r) : r)));
  };

  const handleMoveRule = (index: number, delta: -1 | 1): void => {
    const nextIdx = index + delta;
    if (nextIdx < 0 || nextIdx >= draftRules.length) {
      return;
    }
    const copy = [...draftRules];
    const tmp = copy[index]!;
    copy[index] = copy[nextIdx]!;
    copy[nextIdx] = tmp;
    setDraftRules(copy.map((r, i) => ({ ...r, priority: (i + 1) * 10 })));
  };

  const handleAddRule = (): void => {
    const defaultTarget =
      orderedPoolAgents.find((a) => a.enabled)?.id ?? draftMainPlannerId ?? rosterAgents[0]?.id;
    if (!defaultTarget) {
      setRoleDrawerOpen(true);
      return;
    }
    const nextIdx = draftRules.length + 1;
    const newRule: TaskRoutingRule = {
      id: `rule_custom_${Date.now()}_${nextIdx}`,
      enabled: true,
      priority: nextIdx * 10,
      name: `自定义规则 #${nextIdx}`,
      conditions: [{ kind: 'category', values: ['backend'] }],
      targetRoleIds: [defaultTarget],
      effortOverride: null,
      executionMode: 'auto_by_scope',
      verifyReviewerRoleId: null,
    };
    setDraftRules((prev) => [...prev, newRule]);
  };

  const handleRemoveRule = (ruleId: string): void => {
    setDraftRules((prev) =>
      prev.filter((r) => r.id !== ruleId).map((r, i) => ({ ...r, priority: (i + 1) * 10 })),
    );
  };

  const handleConfirmAddCondition = (ruleId: string): void => {
    let chip: RoutingConditionChip | null = null;
    if (newCondKind === 'difficulty') {
      chip = { kind: 'difficulty', values: [newCondDifficulty] };
    } else if (newCondKind === 'category') {
      chip = { kind: 'category', values: [newCondCategory] };
    } else if (newCondKind === 'intent') {
      const desc = newCondText.trim();
      if (desc.length === 0) return;
      chip = { kind: 'intent', description: desc };
    } else if (newCondKind === 'path_glob') {
      const globs = newCondText
        .split(/[,，\s]+/)
        .map((s) => s.trim())
        .filter((s) => s.length > 0);
      if (globs.length === 0) return;
      chip = { kind: 'path_glob', globs };
    } else if (newCondKind === 'keyword_or_slash') {
      const patterns = newCondText
        .split(/[,，\s]+/)
        .map((s) => s.trim())
        .filter((s) => s.length > 0);
      if (patterns.length === 0) return;
      chip = { kind: 'keyword_or_slash', patterns };
    } else if (newCondKind === 'token_min') {
      const parsed = Number.parseInt(newCondTokens, 10);
      if (!Number.isFinite(parsed) || parsed <= 0) return;
      chip = { kind: 'token_min', minTokens: parsed };
    } else if (newCondKind === 'has_image') {
      chip = { kind: 'has_image', value: true };
    } else if (newCondKind === 'subtask_origin') {
      chip = { kind: 'subtask_origin', value: true };
    } else if (newCondKind === 'cross_domain') {
      chip = { kind: 'cross_domain', value: true };
    }
    if (chip === null) {
      return;
    }
    updateRule(ruleId, (r) => {
      const nextConditions: RoutingConditionChip[] = [...r.conditions];
      const existingIdx = nextConditions.findIndex((c) => c.kind === chip!.kind);
      if (existingIdx >= 0) {
        const existing = nextConditions[existingIdx]!;
        if (existing.kind === 'difficulty' && chip!.kind === 'difficulty') {
          nextConditions[existingIdx] = {
            kind: 'difficulty',
            values: Array.from(new Set([...existing.values, ...chip!.values])),
          };
          return { ...r, conditions: nextConditions };
        }
        if (existing.kind === 'category' && chip!.kind === 'category') {
          nextConditions[existingIdx] = {
            kind: 'category',
            values: Array.from(new Set([...existing.values, ...chip!.values])),
          };
          return { ...r, conditions: nextConditions };
        }
        if (existing.kind === 'path_glob' && chip!.kind === 'path_glob') {
          nextConditions[existingIdx] = {
            kind: 'path_glob',
            globs: Array.from(new Set([...existing.globs, ...chip!.globs])),
          };
          return { ...r, conditions: nextConditions };
        }
        if (existing.kind === 'keyword_or_slash' && chip!.kind === 'keyword_or_slash') {
          nextConditions[existingIdx] = {
            kind: 'keyword_or_slash',
            patterns: Array.from(new Set([...existing.patterns, ...chip!.patterns])),
          };
          return { ...r, conditions: nextConditions };
        }
        if (
          existing.kind === 'token_min' ||
          existing.kind === 'has_image' ||
          existing.kind === 'subtask_origin' ||
          existing.kind === 'cross_domain'
        ) {
          nextConditions[existingIdx] = chip!;
          return { ...r, conditions: nextConditions };
        }
      }
      return {
        ...r,
        conditions: [...nextConditions, chip!],
      };
    });
    setAddingCondRuleId(null);
    setNewCondText('');
  };

  const handleSaveGroup = async (): Promise<void> => {
    const trimmedName = draftName.trim();
    if (trimmedName.length === 0 || !draftMainPlannerId) {
      pushNotification('error', '无法保存路由组', '请先填写路由组名称并指定主规划器角色。');
      return;
    }
    setSaving(true);
    try {
      const res = await saveActiveRoutingGroup({
        workspaceId,
        name: trimmedName,
        note: draftNote.trim(),
        mainPlannerRoleId: draftMainPlannerId,
        fallbackPlannerRoleIds: [...draftFallbackPlanners],
        candidateRolePoolIds: orderedPoolAgents.map((a) => a.id),
        rules: draftRules.map((r, i) => ({ ...r, priority: (i + 1) * 10 })),
        summary: '手动保存任务委派路由组配置',
      });
      hydrateFromGroup(res.group);
      pushNotification('success', '路由组已保存并启用', `当前版本 #${res.group.revision} 已立即生效。`);
    } catch (err) {
      pushNotification(
        'error',
        '保存路由组失败',
        err instanceof Error ? err.message : '保存任务委派路由组失败。',
      );
    } finally {
      setSaving(false);
    }
  };

  const handleApplyRecommended = async (): Promise<void> => {
    setApplyingRecommended(true);
    try {
      const res = await applyRecommendedTeam(workspaceId);
      hydrateFromGroup(res.group);
      pushNotification(
        'success',
        '已启用推荐团队与路由组',
        `已就绪 ${res.roles.length} 个中文角色与 ${res.group.rules.length} 条高低搭配派工规则。`,
      );
    } catch (err) {
      pushNotification(
        'error',
        '应用推荐团队失败',
        err instanceof Error ? err.message : '无法应用推荐团队。',
      );
    } finally {
      setApplyingRecommended(false);
    }
  };

  const handleCompileNl = async (importMagpieGroupId?: string): Promise<void> => {
    const instr =
      nlInstruction.trim() ||
      (importMagpieGroupId ? `导入 Magpie 路由组 ${importMagpieGroupId}` : '');
    if (instr.length === 0) {
      setNlError('请用自然语言描述你的派工偏好。');
      return;
    }
    setNlCompiling(true);
    setNlError(null);
    try {
      const preview = await compileNaturalLanguageRouting({
        workspaceId,
        instruction: instr,
        ...(importMagpieGroupId ? { importMagpieGroupId } : {}),
      });
      setNlPreview(preview);
    } catch (err) {
      setNlError(err instanceof Error ? err.message : '解析自然语言规则失败。');
    } finally {
      setNlCompiling(false);
    }
  };

  const handleApplyNlPreview = async (): Promise<void> => {
    if (nlPreview === null) {
      return;
    }
    setNlApplying(true);
    try {
      const res = await applyCompiledRouting({
        workspaceId,
        summary: `自然语言智能修改：${nlPreview.instruction.slice(0, 60)}`,
        proposedName: nlPreview.proposedName,
        proposedNote: nlPreview.proposedNote,
        proposedMainPlannerRoleId: nlPreview.proposedMainPlannerRoleId,
        proposedCandidateRolePoolIds: nlPreview.proposedCandidateRolePoolIds,
        proposedRolesToCreate: nlPreview.proposedRolesToCreate,
        proposedRules: nlPreview.proposedRules,
      });
      hydrateFromGroup(res.group);
      setNlModalOpen(false);
      setNlPreview(null);
      setNlInstruction('');
      pushNotification(
        'success',
        '智能修改已生效',
        `新建 ${res.createdRoles.length} 个专职角色，生成 ${res.group.rules.length} 条派工规则（版本 #${res.group.revision}）。`,
      );
    } catch (err) {
      setNlError(err instanceof Error ? err.message : '应用智能修改失败。');
    } finally {
      setNlApplying(false);
    }
  };

  const handleOpenHistory = async (): Promise<void> => {
    setHistoryModalOpen(true);
    if (!activeEntry?.persisted) {
      setRevisions([]);
      return;
    }
    setHistoryLoading(true);
    try {
      const res = await listRoutingGroupRevisions(effectiveGroup.id);
      setRevisions(res.revisions);
    } catch {
      setRevisions([]);
    } finally {
      setHistoryLoading(false);
    }
  };

  const handleRollback = async (targetRevision: number): Promise<void> => {
    setRollingBackRev(targetRevision);
    try {
      const res = await rollbackRoutingGroup(effectiveGroup.id, targetRevision);
      hydrateFromGroup(res.group);
      setHistoryModalOpen(false);
      pushNotification('success', '已回滚路由组', `已恢复至历史版本 #${targetRevision} 的规则配置。`);
    } catch (err) {
      pushNotification(
        'error',
        '回滚失败',
        err instanceof Error ? err.message : '无法回滚到该历史版本。',
      );
    } finally {
      setRollingBackRev(null);
    }
  };

  const handleDryRun = async (promptToTest?: string): Promise<void> => {
    const prompt = (promptToTest ?? dryRunPrompt).trim();
    if (prompt.length === 0) {
      return;
    }
    setDryRunPrompt(prompt);
    setDryRunning(true);
    try {
      const res = await dryRunRouting({
        workspaceId,
        prompt,
      });
      setDryRunReceipt(res.receipt);
      setHighlightedRuleId(res.receipt.matchedRuleId);
    } catch (err) {
      pushNotification(
        'error',
        '试算派工失败',
        err instanceof Error ? err.message : '无法试算该任务的派工路径。',
      );
    } finally {
      setDryRunning(false);
    }
  };

  const magpieGroups = driversModels?.magpieCatalog?.routingGroups ?? [];

  return (
    <section
      className="routing-editor"
      id="routing-group-editor"
      aria-label="动态派工路由组配置工作台"
    >
      <div className="routing-header">
        <div className="routing-header__title-group">
          <h2 className="routing-header__title">动态派工路由组</h2>
          <Badge variant={activeEntry?.persisted ? 'success' : 'default'}>
            {activeEntry?.persisted
              ? `已启用 · v${effectiveGroup.revision}`
              : '预览草稿 · 保存后启用自动派工'}
          </Badge>
          {dirty ? <Badge variant="default">有未保存改动</Badge> : null}
        </div>
        <div className="routing-header__actions">
          <Button
            size="sm"
            variant="ghost"
            data-act="routing-dry-run-open"
            onClick={() => setDryRunModalOpen(true)}
          >
            <Play size={14} strokeWidth={1.5} />
            <span>试算派工</span>
          </Button>
          <Button
            size="sm"
            variant="ghost"
            data-act="routing-history-open"
            onClick={() => void handleOpenHistory()}
          >
            <History size={14} strokeWidth={1.5} />
            <span>历史{activeEntry?.persisted ? ` (${effectiveGroup.revision})` : ''}</span>
          </Button>
          <Button
            size="sm"
            variant="secondary"
            data-act="routing-nl-open"
            onClick={() => {
              setNlError(null);
              setNlModalOpen(true);
            }}
          >
            <Sparkles size={14} strokeWidth={1.5} />
            <span>智能修改</span>
          </Button>
          <Button
            size="sm"
            variant="ghost"
            loading={applyingRecommended}
            data-act="routing-recommended-team"
            onClick={() => void handleApplyRecommended()}
          >
            <Wand2 size={14} strokeWidth={1.5} />
            <span>一键推荐团队</span>
          </Button>
          <Button
            size="sm"
            variant="primary"
            loading={saving}
            disabled={saving || (!dirty && activeEntry?.persisted === true)}
            data-act="routing-save"
            onClick={() => void handleSaveGroup()}
          >
            <Save size={14} strokeWidth={1.5} />
            <span>{activeEntry?.persisted ? '保存修改' : '保存并启用'}</span>
          </Button>
        </div>
      </div>

      {driversModels?.magpieCatalog?.doubleRoutingHint ? (
        <div className="routing-hint-bar">
          <Info size={14} strokeWidth={1.6} aria-hidden="true" />
          <span>{driversModels.magpieCatalog.doubleRoutingHint}</span>
        </div>
      ) : null}

      {/* Card 1: Name, Note, and Main Planner */}
      <div className="routing-card">
        <div className="routing-meta-grid">
          <label className="routing-meta-label" htmlFor="routing-group-name">
            路由组名称
          </label>
          <input
            id="routing-group-name"
            className="input"
            value={draftName}
            onChange={(e) => {
              setDraftName(e.target.value);
            }}
          />

          <label className="routing-meta-label" htmlFor="routing-group-note">
            策略摘要
          </label>
          <input
            id="routing-group-note"
            className="input"
            placeholder="例如：高难设计/审核(GPT) · 前端页面(Antigravity) · 简单任务(Pi 普通模型)"
            value={draftNote}
            onChange={(e) => {
              setDraftNote(e.target.value);
            }}
          />

          <label className="routing-meta-label" htmlFor="routing-main-planner">
            主规划器
          </label>
          <div className="routing-planner-row">
            <select
              id="routing-main-planner"
              className="filter-select"
              style={{ flex: '1 1 260px' }}
              value={draftMainPlannerId}
              onChange={(e) => {
                const nextPlanner = e.target.value;
                setDraftMainPlannerId(nextPlanner);
                setDraftFallbackPlanners((prev) => prev.filter((id) => id !== nextPlanner));
              }}
            >
              {draftMainPlannerId &&
              !plannerEligibleAgents.some((a) => a.id === draftMainPlannerId) ? (
                <option value={draftMainPlannerId}>
                  {draftMainPlannerId}（角色已删除或不支持主规划器，请重新指定）
                </option>
              ) : null}
              {plannerEligibleAgents.length === 0 ? (
                <option value={draftMainPlannerId}>
                  请先创建支持 Planner MCP 的主规划器（Codex / Claude / OpenCode）
                </option>
              ) : (
                plannerEligibleAgents.map((a) => (
                  <option key={a.id} value={a.id}>
                    {a.monogram ? `${a.monogram} ` : ''}
                    {a.displayName} · {adapterDisplayName(a.adapterId)}
                    {a.model ? ` · ${a.model}` : ''}
                    {a.reasoningEffort ? ` · ${a.reasoningEffort}` : ''}
                    {!a.enabled ? '（已停用）' : ''}
                  </option>
                ))
              )}
            </select>
            <span className="routing-card__sub">
              跨模块复杂任务唤醒主规划器（编排态强制只读，仅查代码与拆解派工，不直接改业务文件）。
            </span>
          </div>

          <label className="routing-meta-label" htmlFor="routing-fallback-planner">
            备选规划器
          </label>
          <div className="routing-chip-wrap">
            {draftFallbackPlanners.map((fid) => {
              const fb = agentById.get(fid);
              const fbLabel = fb
                ? `${fb.monogram ? `${fb.monogram} ` : ''}${fb.displayName} (${adapterDisplayName(fb.adapterId)})${!fb.enabled ? ' · 已停用' : ''}`
                : `${fid} (已删除)`;
              return (
                <span key={fid} className="routing-chip">
                  <span>{fbLabel}</span>
                  <button
                    type="button"
                    className="routing-chip__remove"
                    aria-label={`移除备选规划器 ${fbLabel}`}
                    onClick={() => {
                      setDraftFallbackPlanners((prev) => prev.filter((id) => id !== fid));
                    }}
                  >
                    <X size={12} strokeWidth={1.8} />
                  </button>
                </span>
              );
            })}
            <select
              id="routing-fallback-planner"
              aria-label="添加备选主规划器"
              className="routing-inline-select"
              value=""
              onChange={(e) => {
                const nextId = e.target.value;
                if (nextId && !draftFallbackPlanners.includes(nextId)) {
                  setDraftFallbackPlanners((prev) => [...prev, nextId]);
                }
              }}
            >
              <option value="">+ 添加限流备选规划器</option>
              {plannerEligibleAgents
                .filter(
                  (a) =>
                    a.enabled &&
                    a.id !== draftMainPlannerId &&
                    !draftFallbackPlanners.includes(a.id),
                )
                .map((a) => (
                  <option key={a.id} value={a.id}>
                    {a.monogram ? `${a.monogram} ` : ''}
                    {a.displayName} ({adapterDisplayName(a.adapterId)})
                  </option>
                ))}
            </select>
          </div>
        </div>
      </div>

      {/* Card 2: Ordered Team Role Pool */}
      <div className="routing-card">
        <div className="routing-card__head">
          <div>
            <h3 className="routing-card__title">团队角色池（未命中专项规则时按顺序兜底）</h3>
            <p className="routing-card__sub">
              每个专职角色绑定具体底层模型与权限边界；点击编辑即可随时切换模型、推理强度或 Antigravity 伴生模式。
            </p>
          </div>
          <Button
            size="sm"
            variant="secondary"
            data-act="routing-quick-add-role"
            onClick={() => {
              setEditingRole(null);
              setRoleDrawerOpen(true);
            }}
          >
            <Plus size={14} strokeWidth={1.6} />
            <span>快速新增角色</span>
          </Button>
        </div>

        {orderedPoolAgents.length === 0 ? (
          <div className="routing-hint-bar">
            <span>
              这里会列出你的专职执行角色池。点击右上角「快速新增角色」或「一键推荐团队」即可立即创建。
            </span>
          </div>
        ) : (
          <div className="routing-pool-list" role="list" aria-label="团队专职角色池">
            {orderedPoolAgents.map((agent, index) => {
              const isReadOnly = (agent.permissionMode ?? 'workspace_write') === 'readonly_review';
              const isAgyIde = agent.executionTarget === 'antigravity_ide';
              return (
                <div
                  key={agent.id}
                  role="listitem"
                  className={`routing-pool-row${!agent.enabled ? ' is-disabled' : ''}`}
                >
                  <div className="routing-pool-row__left">
                    <input
                      type="checkbox"
                      aria-label={`启用角色 ${agent.displayName}`}
                      checked={agent.enabled}
                      onChange={() => void handleToggleAgentEnabled(agent)}
                    />
                    <span className="routing-pool-order">{index + 1}</span>
                    <span className="desk-mono-badge" aria-hidden="true">
                      {(agent.monogram ?? agent.displayName.slice(0, 2)).toUpperCase()}
                    </span>
                    <div className="routing-pool-info">
                      <span className="routing-pool-name">{agent.displayName}</span>
                      <span className="routing-pool-meta">
                        {adapterDisplayName(agent.adapterId)}
                        {agent.model ? ` · ${agent.model}` : ''}
                        {agent.reasoningEffort ? ` · ${agent.reasoningEffort}` : ''}
                      </span>
                    </div>
                  </div>
                  <div className="routing-pool-row__right">
                    <span className="routing-chip routing-chip--readonly">
                      {isReadOnly ? '只读设计/审核' : '代码读写'}
                    </span>
                    {isAgyIde ? <span className="routing-chip">IDE 伴生</span> : null}
                    <Button
                      size="sm"
                      variant="ghost"
                      aria-label={`上移 ${agent.displayName}`}
                      disabled={index === 0}
                      onClick={() => handleMovePool(index, -1)}
                    >
                      <ArrowUp size={13} strokeWidth={1.6} />
                    </Button>
                    <Button
                      size="sm"
                      variant="ghost"
                      aria-label={`下移 ${agent.displayName}`}
                      disabled={index === orderedPoolAgents.length - 1}
                      onClick={() => handleMovePool(index, 1)}
                    >
                      <ArrowDown size={13} strokeWidth={1.6} />
                    </Button>
                    <Button
                      size="sm"
                      variant="ghost"
                      onClick={() => {
                        setEditingRole(agent);
                        setRoleDrawerOpen(true);
                      }}
                    >
                      <Pencil size={13} strokeWidth={1.5} />
                      <span>编辑</span>
                    </Button>
                  </div>
                </div>
              );
            })}
          </div>
        )}
      </div>

      {/* Card 3: Ordered First-Match-Wins Rules (Magpie-inspired two-column chip rows) */}
      <div className="routing-card">
        <div className="routing-card__head">
          <div>
            <h3 className="routing-card__title">派工规则（从上往下优先匹配 · First-Match-Wins）</h3>
            <p className="routing-card__sub">
              同一规则左侧多个条件需同时满足；右侧按顺序配置首选角色与限流备选链，并可挂载完工后独立代码审核。
            </p>
          </div>
          <Button size="sm" variant="secondary" data-act="routing-add-rule" onClick={handleAddRule}>
            <Plus size={14} strokeWidth={1.6} />
            <span>新增规则</span>
          </Button>
        </div>

        {draftRules.length === 0 ? (
          <div className="routing-hint-bar">
            <span>
              这里会出现你的动态派工规则。点击「智能修改」用自然语言描述规则，或点击「新增规则」手动组合条件积木。
            </span>
          </div>
        ) : (
          <div className="routing-rule-list" role="list" aria-label="有序派工规则列表">
            {draftRules.map((rule, index) => {
              const isHighlighted = highlightedRuleId === rule.id;
              const isAddingCond = addingCondRuleId === rule.id;
              const availableTargetsToAdd = rosterAgents.filter(
                (a) => a.enabled && !rule.targetRoleIds.includes(a.id),
              );

              return (
                <article
                  key={rule.id}
                  role="listitem"
                  data-rule-id={rule.id}
                  className={`routing-rule-row${isHighlighted ? ' is-highlighted' : ''}${!rule.enabled ? ' is-disabled' : ''}`}
                >
                  <div className="routing-rule-row__head">
                    <div className="routing-rule-row__title-wrap">
                      <span className="routing-rule-index">{index + 1}</span>
                      <input
                        type="checkbox"
                        aria-label={`启用规则 ${rule.name}`}
                        checked={rule.enabled}
                        onChange={() =>
                          updateRule(rule.id, (r) => ({ ...r, enabled: !r.enabled }))
                        }
                      />
                      <input
                        className="input routing-rule-name-input"
                        aria-label={`规则 #${index + 1} 名称`}
                        value={rule.name}
                        onChange={(e) =>
                          updateRule(rule.id, (r) => ({ ...r, name: e.target.value }))
                        }
                      />
                    </div>
                    <div className="routing-rule-row__controls">
                      <Button
                        size="sm"
                        variant="ghost"
                        aria-label={`上移规则 ${rule.name}`}
                        disabled={index === 0}
                        onClick={() => handleMoveRule(index, -1)}
                      >
                        <ArrowUp size={13} strokeWidth={1.6} />
                      </Button>
                      <Button
                        size="sm"
                        variant="ghost"
                        aria-label={`下移规则 ${rule.name}`}
                        disabled={index === draftRules.length - 1}
                        onClick={() => handleMoveRule(index, 1)}
                      >
                        <ArrowDown size={13} strokeWidth={1.6} />
                      </Button>
                      <Button
                        size="sm"
                        variant="ghost"
                        aria-label={`删除规则 ${rule.name}`}
                        onClick={() => handleRemoveRule(rule.id)}
                      >
                        <Trash2 size={13} strokeWidth={1.5} />
                      </Button>
                    </div>
                  </div>

                  <div className="routing-rule-columns">
                    {/* Left Pane: Trigger Condition Chips */}
                    <div className="routing-rule-pane">
                      <span className="routing-rule-pane__label">触发条件（全部满足）</span>
                      <div className="routing-chip-wrap">
                        {rule.conditions.map((chip, cIdx) => (
                          <span key={`${rule.id}-c-${cIdx}`} className="routing-chip">
                            <span>{formatConditionChip(chip)}</span>
                            {rule.conditions.length > 1 ? (
                              <button
                                type="button"
                                className="routing-chip__remove"
                                aria-label="移除该条件"
                                onClick={() =>
                                  updateRule(rule.id, (r) => ({
                                    ...r,
                                    conditions: r.conditions.filter((_, i) => i !== cIdx),
                                  }))
                                }
                              >
                                <X size={12} strokeWidth={1.8} />
                              </button>
                            ) : null}
                          </span>
                        ))}
                        <Button
                          size="sm"
                          variant="ghost"
                          aria-label="添加触发条件"
                          onClick={() =>
                            setAddingCondRuleId(isAddingCond ? null : rule.id)
                          }
                        >
                          <Plus size={13} strokeWidth={1.6} />
                          <span>条件</span>
                        </Button>
                      </div>

                      {isAddingCond ? (
                        <div className="routing-condition-adder">
                          <select
                            aria-label="条件类型"
                            className="routing-inline-select"
                            value={newCondKind}
                            onChange={(e) =>
                              setNewCondKind(e.target.value as RoutingConditionChip['kind'])
                            }
                          >
                            <option value="difficulty">任务难度</option>
                            <option value="category">任务类型</option>
                            <option value="intent">自然语言意图</option>
                            <option value="path_glob">文件路径 Glob</option>
                            <option value="keyword_or_slash">关键词 / 斜杠命令</option>
                            <option value="token_min">最小 Token 数</option>
                            <option value="has_image">包含图片附件</option>
                            <option value="cross_domain">跨模块多步骤</option>
                            <option value="subtask_origin">子代理发出</option>
                          </select>

                          {newCondKind === 'difficulty' ? (
                            <select
                              aria-label="选择难度"
                              className="routing-inline-select"
                              value={newCondDifficulty}
                              onChange={(e) =>
                                setNewCondDifficulty(e.target.value as TaskDifficulty)
                              }
                            >
                              {TASK_DIFFICULTIES.map((d) => (
                                <option key={d} value={d}>
                                  {DIFFICULTY_LABELS[d]}
                                </option>
                              ))}
                            </select>
                          ) : null}

                          {newCondKind === 'category' ? (
                            <select
                              aria-label="选择任务类型"
                              className="routing-inline-select"
                              value={newCondCategory}
                              onChange={(e) =>
                                setNewCondCategory(e.target.value as TaskCategory)
                              }
                            >
                              {TASK_CATEGORIES.map((c) => (
                                <option key={c} value={c}>
                                  {CATEGORY_LABELS[c]}
                                </option>
                              ))}
                            </select>
                          ) : null}

                          {newCondKind === 'intent' ||
                          newCondKind === 'path_glob' ||
                          newCondKind === 'keyword_or_slash' ? (
                            <input
                              className="input"
                              style={{ flex: '1 1 160px' }}
                              placeholder={
                                newCondKind === 'intent'
                                  ? '例如：页面样式重设计、交互动效优化'
                                  : newCondKind === 'path_glob'
                                    ? '例如：packages/web/**/*.tsx'
                                    : '例如：/review, 竞态, 死锁'
                              }
                              value={newCondText}
                              onChange={(e) => setNewCondText(e.target.value)}
                            />
                          ) : null}

                          {newCondKind === 'token_min' ? (
                            <input
                              type="number"
                              className="input mono"
                              style={{ width: 110 }}
                              min={100}
                              value={newCondTokens}
                              onChange={(e) => setNewCondTokens(e.target.value)}
                            />
                          ) : null}

                          <Button
                            size="sm"
                            variant="primary"
                            onClick={() => handleConfirmAddCondition(rule.id)}
                          >
                            <Check size={13} strokeWidth={1.6} />
                            <span>添加</span>
                          </Button>
                        </div>
                      ) : null}
                    </div>

                    <div className="routing-rule-arrow" aria-hidden="true">
                      <ArrowRight size={15} strokeWidth={1.6} />
                    </div>

                    {/* Right Pane: Target Role Primary/Fallback Chain + Overrides */}
                    <div className="routing-rule-pane">
                      <span className="routing-rule-pane__label">
                        目标角色主备链（首位优先，限流或不可用时顺延）
                      </span>
                      <div className="routing-chip-wrap">
                        {rule.targetRoleIds.map((roleId, tIdx) => {
                          const targetAgent = agentById.get(roleId);
                          const statusSuffix =
                            targetAgent === undefined
                              ? ' · 已删除'
                              : !targetAgent.enabled
                                ? ' · 已停用'
                                : '';
                          const label = targetAgent
                            ? `${targetAgent.monogram ? `${targetAgent.monogram} ` : ''}${targetAgent.displayName} · ${adapterDisplayName(targetAgent.adapterId)}${targetAgent.model ? ` (${targetAgent.model})` : ''}${statusSuffix}`
                            : `${roleId}${statusSuffix}`;
                          return (
                            <span
                              key={`${rule.id}-t-${roleId}`}
                              className="routing-chip routing-chip--target"
                            >
                              <span>{tIdx === 0 ? label : `备选: ${label}`}</span>
                              {rule.targetRoleIds.length > 1 ? (
                                <button
                                  type="button"
                                  className="routing-chip__remove"
                                  aria-label={`移除目标角色 ${label}`}
                                  onClick={() =>
                                    updateRule(rule.id, (r) => ({
                                      ...r,
                                      targetRoleIds: r.targetRoleIds.filter((id) => id !== roleId),
                                    }))
                                  }
                                >
                                  <X size={12} strokeWidth={1.8} />
                                </button>
                              ) : null}
                            </span>
                          );
                        })}

                        {availableTargetsToAdd.length > 0 ? (
                          <select
                            aria-label="添加备选目标角色"
                            className="routing-inline-select"
                            value=""
                            onChange={(e) => {
                              const nextId = e.target.value;
                              if (nextId) {
                                updateRule(rule.id, (r) => ({
                                  ...r,
                                  targetRoleIds: [...r.targetRoleIds, nextId],
                                }));
                              }
                            }}
                          >
                            <option value="">+ 添加备选角色</option>
                            {availableTargetsToAdd.map((a) => (
                              <option key={a.id} value={a.id}>
                                {a.monogram ? `${a.monogram} ` : ''}
                                {a.displayName} ({adapterDisplayName(a.adapterId)})
                              </option>
                            ))}
                          </select>
                        ) : null}
                      </div>

                      <div className="routing-rule-overrides">
                        <select
                          aria-label="执行方式"
                          className="routing-inline-select"
                          value={rule.executionMode}
                          onChange={(e) =>
                            updateRule(rule.id, (r) => ({
                              ...r,
                              executionMode: e.target.value as RoutingExecutionMode,
                            }))
                          }
                        >
                          {(Object.keys(EXECUTION_MODE_LABELS) as RoutingExecutionMode[]).map(
                            (mode) => (
                              <option key={mode} value={mode}>
                                {EXECUTION_MODE_LABELS[mode]}
                              </option>
                            ),
                          )}
                        </select>

                        <select
                          aria-label="推理强度覆写"
                          className="routing-inline-select"
                          value={rule.effortOverride ?? ''}
                          onChange={(e) => {
                            const val = e.target.value;
                            updateRule(rule.id, (r) => ({
                              ...r,
                              effortOverride: val.length > 0 ? (val as ReasoningEffort) : null,
                            }));
                          }}
                        >
                          <option value="">跟随角色推理强度</option>
                          {REASONING_EFFORTS.map((ef) => (
                            <option key={ef} value={ef}>
                              {ef} 推理强度
                            </option>
                          ))}
                        </select>

                        <select
                          aria-label="完工后独立代码审核"
                          className="routing-inline-select"
                          value={rule.verifyReviewerRoleId ?? ''}
                          onChange={(e) => {
                            const val = e.target.value;
                            updateRule(rule.id, (r) => ({
                              ...r,
                              verifyReviewerRoleId: val.length > 0 ? val : null,
                            }));
                          }}
                        >
                          <option value="">免独立审核直出</option>
                          {readOnlyReviewers.map((rev) => (
                            <option key={rev.id} value={rev.id}>
                              完工后交由 {rev.monogram ? `${rev.monogram} ` : ''}
                              {rev.displayName} 独立复核
                            </option>
                          ))}
                        </select>

                        {rule.verifyReviewerRoleId !== null ? (
                          <span className="routing-chip routing-chip--verify">
                            <ShieldCheck size={13} strokeWidth={1.6} aria-hidden="true" />
                            <span>
                              独立审核：{agentById.get(rule.verifyReviewerRoleId)?.displayName ?? rule.verifyReviewerRoleId}
                            </span>
                          </span>
                        ) : null}
                      </div>
                    </div>
                  </div>
                </article>
              );
            })}
          </div>
        )}
      </div>

      {/* Quick Role Drawer */}
      <QuickRoleDrawer
        open={roleDrawerOpen}
        editingAgent={editingRole}
        onClose={() => {
          setRoleDrawerOpen(false);
          setEditingRole(null);
        }}
        onSaved={(saved) => {
          if (!draftPoolIds.includes(saved.id) && saved.id !== draftMainPlannerId) {
            setDraftPoolIds((prev) => [...prev, saved.id]);
          }
        }}
      />

      {/* Natural Language Smart Edit Modal */}
      <Modal
        open={nlModalOpen}
        onClose={() => setNlModalOpen(false)}
        title="智能修改派工路由组"
        subtitle="用自然语言描述你的派工规则，系统会自动识别并补全缺失的专职角色与结构化规则，确认后一键生效。"
        maxWidth={680}
        footer={
          <div className="flex-row">
            <Button variant="ghost" onClick={() => setNlModalOpen(false)}>
              取消
            </Button>
            {nlPreview === null ? (
              <Button
                variant="primary"
                loading={nlCompiling}
                disabled={nlCompiling || nlInstruction.trim().length === 0}
                data-act="routing-nl-compile"
                onClick={() => void handleCompileNl()}
              >
                <Sparkles size={14} strokeWidth={1.5} />
                <span>生成变更预览</span>
              </Button>
            ) : (
              <>
                <Button variant="ghost" onClick={() => setNlPreview(null)} disabled={nlApplying}>
                  重新输入
                </Button>
                <Button
                  variant="primary"
                  loading={nlApplying}
                  data-act="routing-nl-apply"
                  onClick={() => void handleApplyNlPreview()}
                >
                  <Check size={14} strokeWidth={1.6} />
                  <span>应用修改（新建 {nlPreview.proposedRolesToCreate.length} 角色 · {nlPreview.proposedRules.length} 条规则）</span>
                </Button>
              </>
            )}
          </div>
        }
      >
        <div className="quick-role-form">
          {nlError !== null ? (
            <div className="form-error" role="alert">
              {nlError}
            </div>
          ) : null}

          <div className="quick-role-field">
            <label htmlFor="routing-nl-input">自然语言派工需求</label>
            <textarea
              id="routing-nl-input"
              className="textarea"
              rows={4}
              placeholder="例如：方案设计、方案审核、代码审核等高难度任务交给 gpt 系列的模型执行，前端页面开发等交给 antigravity 执行，简单的任务开发可以交给 pi agent 中的普通大模型"
              value={nlInstruction}
              onChange={(e) => {
                setNlInstruction(e.target.value);
                if (nlPreview !== null) {
                  setNlPreview(null);
                }
              }}
            />
          </div>

          <div className="quick-role-field">
            <label>快捷示例句式（点击填入）</label>
            <div className="routing-chip-wrap">
              {NL_EXAMPLE_PROMPTS.map((sample, idx) => (
                <Button
                  key={idx}
                  size="sm"
                  variant="ghost"
                  onClick={() => {
                    setNlInstruction(sample);
                    setNlPreview(null);
                  }}
                >
                  <span>{idx === 0 ? '高难 GPT + 前端 Antigravity + 简单 Pi' : idx === 1 ? 'GPT 审核 + Claude 后端 + Pi 快修' : '关闭自动审核'}</span>
                </Button>
              ))}
              {magpieGroups.map((gid) => (
                <Button
                  key={gid}
                  size="sm"
                  variant="secondary"
                  onClick={() => void handleCompileNl(gid)}
                >
                  <span>导入本机 Magpie ({gid})</span>
                </Button>
              ))}
            </div>
          </div>

          {nlPreview !== null ? (
            <div className="routing-nl-preview" data-testid="routing-nl-preview">
              <strong>即将应用的变更预览（共 {nlPreview.diffSummary.length} 项）</strong>
              <ul className="routing-nl-diff-list">
                {nlPreview.diffSummary.map((line, i) => (
                  <li key={i}>{line}</li>
                ))}
              </ul>
            </div>
          ) : null}
        </div>
      </Modal>

      {/* Revision History & Rollback Modal */}
      <Modal
        open={historyModalOpen}
        onClose={() => setHistoryModalOpen(false)}
        title="路由组修订历史"
        subtitle="每次手动保存、智能修改或应用推荐团队都会记录快照，支持一键回滚到任意版本。"
        maxWidth={620}
      >
        {historyLoading ? (
          <div className="routing-hint-bar">正在读取修订历史…</div>
        ) : revisions.length === 0 ? (
          <div className="routing-hint-bar">
            这里会出现每次保存与智能修改的版本记录。先保存当前路由组配置后，即可随时对比和回滚历史版本。
          </div>
        ) : (
          <div className="routing-rev-list">
            {revisions.map((rev) => (
              <div key={rev.id} className="routing-rev-row">
                <div className="routing-pool-info">
                  <span className="routing-pool-name">
                    版本 #{rev.revision} · {REVISION_SOURCE_LABELS[rev.source] ?? rev.source}
                  </span>
                  <span className="routing-pool-meta">
                    {rev.summary || rev.snapshot.name} · {rev.snapshot.rules.length} 条规则 ·{' '}
                    {formatRelativeTime(rev.createdAt)}
                  </span>
                </div>
                <Button
                  size="sm"
                  variant="secondary"
                  loading={rollingBackRev === rev.revision}
                  disabled={rev.revision === effectiveGroup.revision || rollingBackRev !== null}
                  onClick={() => void handleRollback(rev.revision)}
                >
                  <RotateCcw size={13} strokeWidth={1.5} />
                  <span>{rev.revision === effectiveGroup.revision ? '当前版本' : '回滚至此版本'}</span>
                </Button>
              </div>
            ))}
          </div>
        )}
      </Modal>

      {/* Dry Run Modal */}
      <Modal
        open={dryRunModalOpen}
        onClose={() => setDryRunModalOpen(false)}
        title="试算任务派工路径"
        subtitle="输入任意真实任务指令，立即预览分诊结果、命中的规则行与最终执行角色模型。"
        maxWidth={640}
        footer={
          <div className="flex-row">
            <Button variant="ghost" onClick={() => setDryRunModalOpen(false)}>
              关闭
            </Button>
            <Button
              variant="primary"
              loading={dryRunning}
              disabled={dryRunning || dryRunPrompt.trim().length === 0}
              data-act="routing-dry-run-submit"
              onClick={() => void handleDryRun()}
            >
              <Play size={14} strokeWidth={1.5} />
              <span>立即试算</span>
            </Button>
          </div>
        }
      >
        <div className="quick-role-form">
          <div className="routing-chip-wrap">
            {DRY_RUN_SAMPLES.map((s) => (
              <Button
                key={s.label}
                size="sm"
                variant="ghost"
                onClick={() => void handleDryRun(s.prompt)}
              >
                <span>{s.label}</span>
              </Button>
            ))}
          </div>
          <textarea
            id="routing-dry-run-input"
            className="textarea"
            rows={3}
            placeholder="输入一句任务需求（例如：把 README 里的端口号示例改成 4310）"
            value={dryRunPrompt}
            onChange={(e) => setDryRunPrompt(e.target.value)}
          />
          {dryRunReceipt !== null ? (
            <TaskRoutingReceiptBar
              receipt={dryRunReceipt}
              onEditRules={() => setDryRunModalOpen(false)}
            />
          ) : null}
        </div>
      </Modal>
    </section>
  );
}
