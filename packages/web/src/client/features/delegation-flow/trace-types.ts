import type {
  AdapterId,
  DoctorReport,
  DriversModelsResponse,
  RosterAgent,
  TaskRoutingGroup,
  TaskRoutingReceipt,
} from '@agent-delegate/contracts';
import { adapterDisplayName } from '../../shared/lib/engine-availability.js';

type TopologyLaneId = 'entry' | 'triage' | 'roles' | 'engines' | 'delivery' | 'rail';
export type NodeVisualTone = 'active' | 'review' | 'add' | 'attend' | 'del' | 'blocked' | 'pending';
export type EdgeTone =
  | 'verify'
  | 'review'
  | 'add'
  | 'attend'
  | 'del'
  | 'claude'
  | 'antigravity'
  | 'opencode'
  | 'pi'
  | 'blocked';
type EdgeRouteKind =
  | 'forward'
  | 'vertical-down'
  | 'top-rail'
  | 'top-self'
  | 'bottom-rail'
  | 'bottom-return'
  | 'col-arc'
  | 'self-side';
export type FlowCanvasMode = 'focus' | 'overview';
export type FlowNodeView = 'split' | 'merged';
export type TurnTraceStatus = 'running' | 'completed' | 'failed' | 'dryrun';
type FlowAdapterKey = AdapterId | 'antigravity_ide';

export interface FaultSimulationFlags {
  readonly claudeRateLimited: boolean;
  readonly agyQuotaBlocked: boolean;
}

export interface FlowNodeSpec {
  readonly id: string;
  readonly lane: TopologyLaneId;
  readonly monogram?: string;
  readonly adapterId?: FlowAdapterKey;
  readonly roleId?: string;
  readonly name: string;
  readonly sub: string;
  readonly model?: string;
  readonly effort?: string;
  readonly permissionMode?: string;
  readonly executionTarget?: string;
  readonly tags: readonly string[];
  readonly details: Readonly<Record<string, string>>;
}

export interface FlowEdgeSpec {
  readonly id: string;
  readonly from: string;
  readonly to: string;
  readonly route: EdgeRouteKind;
  readonly tone: EdgeTone;
  readonly style?: 'solid' | 'dashed' | 'double-dash';
  readonly badgeKind?: 'num' | 'pill';
  readonly label?: string;
  readonly detail?: string;
  readonly stepNum?: number;
  readonly beat?: number;
  readonly arcSide?: 'left' | 'right';
  readonly arcOffset?: number;
  readonly railOffset?: number;
  readonly labelT?: number;
  readonly mergedFrom?: string;
  readonly mergedTo?: string;
  readonly mergedOnly?: boolean;
  readonly selfIndex?: number;
  readonly trail?: boolean;
  readonly event?: string;
}

interface InboxDockState {
  readonly tone: 'attend' | 'add' | 'del';
  readonly pill: string;
  readonly sub: string;
  readonly actions?: readonly {
    readonly id: string;
    readonly label: string;
    readonly variant: 'primary' | 'danger' | 'secondary';
  }[];
}

export interface DelegationStepItem {
  readonly step: number;
  readonly title: string;
  readonly detail: string;
  readonly status: 'done' | 'active' | 'pending' | 'failed' | 'skipped';
  readonly meta?: string;
}

export interface TopologyPatternSummary {
  readonly kind: 'direct' | 'direct_review' | 'planner_dag' | 'readonly_review' | 'verification';
  readonly label: string;
  readonly shortLabel: string;
  readonly description: string;
}

interface EngineNodeOverride {
  readonly model?: string | null;
  readonly effort?: string | null;
  readonly manualOverride?: boolean;
  readonly statusLabel?: string;
}

interface RoleNodeOverride {
  readonly roleId?: string | null;
  readonly monogram?: string;
  readonly name: string;
  readonly sub?: string;
  readonly adapterId?: FlowAdapterKey;
  readonly permissionMode?: string;
}

export interface DelegationTraceFrame {
  readonly source: 'dryrun' | 'rule_preview' | 'live_ws' | 'overview';
  readonly turnStatus: TurnTraceStatus;
  readonly pattern: TopologyPatternSummary | null;
  readonly badge: string;
  readonly tone: 'verify' | 'add' | 'attend' | 'del';
  readonly narration: string;
  readonly meta: string;
  readonly nodes: Readonly<Record<string, NodeVisualTone>>;
  readonly globalFaultNodes?: Readonly<Record<string, NodeVisualTone>>;
  readonly roleOverrides?: Readonly<Record<string, RoleNodeOverride>>;
  readonly engineOverrides?: Readonly<Record<string, EngineNodeOverride>>;
  readonly nodeBeats?: Readonly<Record<string, number>> | null;
  readonly maxBeat: number;
  readonly edges: readonly FlowEdgeSpec[];
  readonly steps: readonly DelegationStepItem[];
  readonly receipt: TaskRoutingReceipt | null;
  readonly inboxState: InboxDockState | null;
  readonly matchedRuleId: string | null;
}

export interface TraceBuildContext {
  readonly group?: TaskRoutingGroup | null;
  readonly rosterAgents?: readonly RosterAgent[];
  readonly faults?: FaultSimulationFlags;
  readonly prompt?: string;
  readonly entryNodeId?: 'e_dry' | 'e_chat';
  readonly turnStatus?: TurnTraceStatus;
  readonly isolationMode?: 'local' | 'worktree';
  readonly startedAt?: string | null;
}

export const FLOW_LANES: readonly {
  readonly id: Exclude<TopologyLaneId, 'rail'>;
  readonly index: string;
  readonly title: string;
}[] = [
  { id: 'entry', index: '01', title: '任务入口' },
  { id: 'triage', index: '02', title: '分诊路由' },
  { id: 'roles', index: '03', title: '执行角色' },
  { id: 'engines', index: '04', title: '底层引擎与模型' },
  { id: 'delivery', index: '05', title: '产出与交付' },
];

export const FLOW_DRY_RUN_SAMPLES = [
  { label: '简单快修', prompt: '把 README 里的端口号示例改成 4310' },
  { label: '前端页面', prompt: '重新设计设置页角色卡片的空状态与悬停交互' },
  { label: '代码审核', prompt: '全面审核这套并发队列锁机制是否存在竞态死锁风险' },
  {
    label: '跨模块大任务',
    prompt: '请完成跨模块前后端联调开发：新增数据库迁移并更新前端设置页面和服务端 API',
  },
  { label: '后端核心', prompt: '修复 daemon 服务端 API 的并发队列状态机与 SQLite 事务锁' },
] as const;

export function describeTopologyPattern(receipt: TaskRoutingReceipt): TopologyPatternSummary {
  if (receipt.isVerificationTurn) {
    return {
      kind: 'verification',
      label: '独立代码复核',
      shortLabel: '独立复核',
      description: '写任务完成后在干净只读上下文中自动审核改动',
    };
  }
  if (receipt.executionMode === 'planner_dag') {
    return {
      kind: 'planner_dag',
      label: '主规划器 DAG 拆解',
      shortLabel: 'DAG 拆解',
      description: '跨模块任务先由主规划器只读拆解，再并行派发子任务并汇流验收',
    };
  }
  if (receipt.readOnly) {
    return {
      kind: 'readonly_review',
      label: '只读专职分析',
      shortLabel: receipt.diagnosisOf
        ? '只读核查'
        : receipt.category === 'solution_design'
          ? '方案与诊断'
          : receipt.category === 'code_review' || receipt.category === 'plan_review'
            ? '只读审核'
            : '只读分析',
      description: '强制只读模式直派，严禁修改工作区文件',
    };
  }
  if (receipt.verifyReviewerRoleId || receipt.verifyReviewerRoleName) {
    return {
      kind: 'direct_review',
      label: '专职直派 + 自动复核',
      shortLabel: '直派 + 复核',
      description: '专职角色直接落地，完工后由独立审阅者只读复核',
    };
  }
  return {
    kind: 'direct',
    label: '专职直派',
    shortLabel: '专职直派',
    description: '命中规则后直接分派给最匹配的专职角色处理',
  };
}

const mkN = (
  id: string,
  lane: TopologyLaneId,
  name: string,
  sub: string,
  tags: readonly string[],
  details: Readonly<Record<string, string>>,
  extra: Partial<FlowNodeSpec> = {},
): FlowNodeSpec => ({ id, lane, name, sub, tags, details, ...extra });

export const BASE_FLOW_NODES: Readonly<Record<string, FlowNodeSpec>> = {
  e_chat: mkN(
    'e_chat',
    'entry',
    '规划频道对话',
    '自然语言 / @点名 / 需求卡',
    ['对话入口'],
    { 说明: '从当前对话输入进入，支持自然语言自动派工与 @点名直达。' },
    { monogram: 'IN' },
  ),
  e_dry: mkN(
    'e_dry',
    'entry',
    '试算派工',
    '真实路由匹配 · 零副作用',
    ['试算模式'],
    { 说明: '仅验证当前路由组会命中哪条规则与角色，不会真正执行 CLI。' },
    { monogram: 'DR' },
  ),
  router: mkN(
    'router',
    'triage',
    '任务分诊路由',
    'L0 快轨 · L1/L2 匹配 · 限流顺延',
    ['规则引擎'],
    { 流程: '先检查 @点名与确定性规则，再按难度与分类匹配有序规则链。' },
    { monogram: 'TR' },
  ),
  cr: mkN(
    'cr',
    'roles',
    'CR 独立复核',
    '强制只读 · 干净上下文',
    ['Maker-Checker'],
    { 机制: '写任务完工后以独立只读会话自动唤醒，仅审阅真实变更 Diff。' },
    {
      roleId: 'preset_code_reviewer',
      monogram: 'CR',
      adapterId: 'codex',
      model: 'gpt-5.4',
      effort: 'xhigh',
      permissionMode: 'readonly_review',
      executionTarget: 'headless_cli',
    },
  ),
  mp: mkN(
    'mp',
    'roles',
    'MP 主规划器',
    '负责复杂任务勘察与拆解',
    ['DAG 编排'],
    { 职责: '负责跨模块方案拆解、子任务统筹或轻量直派。' },
    {
      roleId: 'preset_main_planner',
      monogram: 'MP',
      adapterId: 'codex',
      model: 'gpt-5.4',
      effort: 'xhigh',
      permissionMode: 'readonly_review',
      executionTarget: 'headless_cli',
    },
  ),
  ar: mkN(
    'ar',
    'roles',
    'AR 架构设计',
    '只读分析 · 方案评审',
    ['只读', '高推理'],
    { 专长: '系统边界、契约设计与架构方案审查。' },
    {
      roleId: 'preset_architect',
      monogram: 'AR',
      adapterId: 'codex',
      model: 'gpt-5.4',
      effort: 'xhigh',
      permissionMode: 'readonly_review',
      executionTarget: 'headless_cli',
    },
  ),
  fe: mkN(
    'fe',
    'roles',
    'FE 前端专家',
    '界面布局与交互实现',
    ['直派'],
    { 专长: '页面视觉、交互组件与前端工程落地。' },
    {
      roleId: 'preset_frontend_executor',
      monogram: 'FE',
      adapterId: 'antigravity',
      model: 'gemini-2.5-pro',
      effort: 'high',
      permissionMode: 'workspace_write',
      executionTarget: 'headless_cli',
    },
  ),
  be: mkN(
    'be',
    'roles',
    'BE 后端核心',
    '服务逻辑与数据存储',
    ['核心开发'],
    { 专长: '守护进程、API 路由、存储迁移与并发状态机。' },
    {
      roleId: 'preset_backend_executor',
      monogram: 'BE',
      adapterId: 'claude-code',
      model: 'claude-sonnet-4-6',
      effort: 'high',
      permissionMode: 'workspace_write',
      executionTarget: 'headless_cli',
    },
  ),
  qk: mkN(
    'qk',
    'roles',
    'QK 轻量快修',
    '单点改动 · 快速落地',
    ['轻量高效'],
    { 专长: '文档修改、配置微调与单文件快速修复。' },
    {
      roleId: 'preset_quick_edit',
      monogram: 'QK',
      adapterId: 'pi',
      model: 'gpt-4.1-mini',
      effort: 'medium',
      permissionMode: 'workspace_write',
      executionTarget: 'headless_cli',
    },
  ),
  eng_cx: mkN(
    'eng_cx',
    'engines',
    'Codex',
    'OpenAI Codex CLI',
    ['本地引擎'],
    { 运行范围: '支持只读上下文、工作区写与 Planner MCP 工具。' },
    { adapterId: 'codex' },
  ),
  eng_ag_ide: mkN(
    'eng_ag_ide',
    'engines',
    'Antigravity IDE',
    '伴生窗口移交',
    ['IDE 伴生'],
    { 说明: '直派非只读任务时移交至本机 Antigravity IDE 窗口。' },
    { adapterId: 'antigravity_ide' },
  ),
  eng_ag: mkN(
    'eng_ag',
    'engines',
    'Antigravity',
    'Google Antigravity CLI',
    ['本地引擎'],
    { 运行范围: '支持本地工作区与 Worktree 隔离执行。' },
    { adapterId: 'antigravity' },
  ),
  eng_cl: mkN(
    'eng_cl',
    'engines',
    'Claude Code',
    'Claude Code CLI',
    ['本地引擎'],
    { 运行范围: '支持权限审批拦截与安全工作区写入。' },
    { adapterId: 'claude-code' },
  ),
  eng_oc: mkN(
    'eng_oc',
    'engines',
    'OpenCode',
    'OpenCode CLI',
    ['本地引擎'],
    { 运行范围: '可作为主力或主引擎限流时的热备引擎。' },
    { adapterId: 'opencode' },
  ),
  eng_pi: mkN(
    'eng_pi',
    'engines',
    'Pi',
    'Pi Coding Agent',
    ['轻量引擎'],
    { 运行范围: '低延迟复用当前工作区完成单点任务。' },
    { adapterId: 'pi' },
  ),
  int: mkN(
    'int',
    'delivery',
    '集成 Worktree',
    '独立分支隔离汇流',
    ['工作树隔离'],
    { 机制: '在独立 Git Worktree 中汇流变更，保护主分支干净。' },
    { monogram: 'WT' },
  ),
  diff: mkN(
    'diff',
    'delivery',
    '对话产出与审阅',
    '回复落库 · 变更可对比',
    ['交付结果'],
    { 说明: '结果回写对话流，改动文件可在右侧证据台查看或合入。' },
    { monogram: 'DF' },
  ),
  inbox: mkN(
    'inbox',
    'rail',
    '用户收件箱 Inbox',
    '仅在审批门禁、越界权限或最终验收时唤醒你',
    ['需要你介入'],
    { 原则: '活儿都在场，只有需要你的时候才叫你。' },
    { monogram: 'IB' },
  ),
};

export const BASE_FLOW_EDGES: readonly FlowEdgeSpec[] = (
  [
    ['e_chat', 'router'],
    ['e_dry', 'router'],
    ['router', 'mp'],
    ['router', 'ar'],
    ['router', 'fe'],
    ['router', 'be'],
    ['router', 'qk'],
    ['router', 'cr'],
    ['mp', 'eng_cx'],
    ['ar', 'eng_cx'],
    ['fe', 'eng_ag'],
    ['fe', 'eng_ag_ide'],
    ['be', 'eng_cl'],
    ['be', 'eng_oc'],
    ['qk', 'eng_pi'],
    ['cr', 'eng_cx'],
    ['eng_ag', 'int'],
    ['eng_ag_ide', 'diff'],
    ['eng_cl', 'int'],
    ['eng_oc', 'int'],
    ['eng_pi', 'diff'],
    ['eng_cx', 'diff'],
    ['int', 'diff', 'vertical-down'],
  ] as const
).map(([from, to, route]) => ({
  id: `${from}->${to}`,
  from,
  to,
  route: route ?? 'forward',
  tone: 'verify',
}));

export const PRESET_ID_TO_NODE: Readonly<Record<string, string>> = {
  preset_main_planner: 'mp',
  preset_architect: 'ar',
  preset_frontend_executor: 'fe',
  preset_backend_executor: 'be',
  preset_code_reviewer: 'cr',
  preset_quick_edit: 'qk',
};
export const MONO_TO_NODE: Readonly<Record<string, string>> = {
  CR: 'cr',
  SR: 'cr',
  MP: 'mp',
  AR: 'ar',
  FE: 'fe',
  BE: 'be',
  QK: 'qk',
};
export const ADAPTER_TO_ENG: Readonly<Record<string, string>> = {
  codex: 'eng_cx',
  antigravity: 'eng_ag',
  antigravity_ide: 'eng_ag_ide',
  'claude-code': 'eng_cl',
  opencode: 'eng_oc',
  pi: 'eng_pi',
};
export const ENGINE_TO_ROLE: Readonly<Record<string, string>> = {
  eng_ag: 'fe',
  eng_ag_ide: 'fe',
  eng_cl: 'be',
  eng_oc: 'be',
  eng_pi: 'qk',
  eng_cx: 'cr',
};
export const ROLE_TO_ENG: Readonly<Record<string, string>> = {
  mp: 'eng_cx',
  ar: 'eng_cx',
  fe: 'eng_ag',
  be: 'eng_cl',
  qk: 'eng_pi',
  cr: 'eng_cx',
};
export type { RoleNodeOverride };

export function matchRoleSlotByName(
  name: string | null | undefined,
  readOnly = false,
): string | null {
  const n = (name ?? '').trim().toLowerCase();
  if (!n) return null;
  if (n.includes('架构') || n.includes('architect')) return 'ar';
  if (n.includes('复核') || n.includes('审阅') || n.includes('审核') || n.includes('review'))
    return 'cr';
  if (readOnly) return 'cr';
  if (n.includes('前端') || n.includes('frontend') || /\bui\b/.test(n)) return 'fe';
  if (n.includes('快修') || n.includes('轻量') || n.includes('quick') || n.includes('lightweight'))
    return 'qk';
  if (n.includes('后端') || n.includes('backend') || n.includes('server') || /\bapi\b/.test(n))
    return 'be';
  if (n.includes('规划') || n.includes('planner')) return 'mp';
  return null;
}

export function matchRoleSlot(a: RosterAgent, mpId?: string | null): string | null {
  if (mpId && a.id === mpId) return 'mp';
  if (PRESET_ID_TO_NODE[a.id]) return PRESET_ID_TO_NODE[a.id]!;
  const m = a.monogram?.toUpperCase();
  if (m && MONO_TO_NODE[m]) return MONO_TO_NODE[m]!;
  if (a.canDelegate) return 'mp';
  const byName = matchRoleSlotByName(a.displayName, a.permissionMode === 'readonly_review');
  if (byName) return byName;
  if (a.permissionMode === 'readonly_review') return 'cr';
  return a.adapterId === 'antigravity'
    ? 'fe'
    : a.adapterId === 'pi'
      ? 'qk'
      : a.adapterId === 'claude-code'
        ? 'be'
        : null;
}

export function hydrateFlowNodes(
  rosterAgents: readonly RosterAgent[],
  group: TaskRoutingGroup | null,
  doctorReport: DoctorReport | null,
  driversModels: DriversModelsResponse | null,
): Record<string, FlowNodeSpec> {
  const out: Record<string, FlowNodeSpec> = { ...BASE_FLOW_NODES };
  const bound = new Set<string>();
  const applySlot = (slot: string, a: RosterAgent) => {
    bound.add(slot);
    const b = out[slot]!;
    out[slot] = {
      ...b,
      roleId: a.id,
      monogram: (a.monogram || b.monogram || 'AG').slice(0, 3).toUpperCase(),
      name: a.displayName,
      sub: a.specialtySummary?.trim() || b.sub,
      adapterId: a.executionTarget === 'antigravity_ide' ? 'antigravity_ide' : a.adapterId,
      model: a.model ?? b.model,
      effort: a.reasoningEffort ?? b.effort,
      permissionMode: a.permissionMode ?? b.permissionMode,
      executionTarget: a.executionTarget ?? b.executionTarget,
      details: {
        ...b.details,
        角色: a.displayName,
        默认引擎: `${adapterDisplayName(a.adapterId)}${a.model ? ` (${a.model})` : ''}`,
        权限: a.permissionMode === 'readonly_review' ? '强制只读' : '工作区可写',
        状态: a.enabled ? '已启用' : '已停用',
      },
    };
  };
  const agents = rosterAgents ?? [];
  // Pass 1: Bind explicit mainPlannerRoleId and builtin preset IDs before heuristic fallbacks.
  for (const a of agents) {
    const exact = group?.mainPlannerRoleId === a.id ? 'mp' : PRESET_ID_TO_NODE[a.id];
    if (exact && !bound.has(exact)) applySlot(exact, a);
  }
  // Pass 2: Bind remaining custom/legacy roles into unoccupied slots.
  for (const a of agents) {
    const slot = matchRoleSlot(a, group?.mainPlannerRoleId);
    if (!slot || bound.has(slot)) continue;
    applySlot(slot, a);
  }
  for (const [eid, aid] of [
    ['eng_cx', 'codex'],
    ['eng_ag', 'antigravity'],
    ['eng_cl', 'claude-code'],
    ['eng_oc', 'opencode'],
    ['eng_pi', 'pi'],
  ] as const) {
    const doc = doctorReport?.adapters?.find((x) => x.adapterId === aid);
    const dm = driversModels?.engines?.find((x) => x.adapterId === aid);
    if (!doc && !dm) continue;
    const b = out[eid]!;
    const ready =
      (dm?.installed ?? doc?.installed) && (dm?.authStatus ?? doc?.authStatus) === 'authenticated';
    const [ver, model] = [dm?.version ?? doc?.version, dm?.defaultModel ?? b.model];
    out[eid] = {
      ...b,
      sub: `${model ?? b.name} · ${ready ? '就绪' : (dm?.authStatus ?? doc?.authStatus ?? '未就绪')}`,
      details: {
        ...b.details,
        状态: ready ? '已登录就绪' : (dm?.error ?? doc?.error ?? '未就绪'),
        ...(ver ? { 版本: ver } : {}),
        ...(model ? { 默认模型: model } : {}),
      },
    };
  }
  return out;
}
