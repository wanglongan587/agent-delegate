import type { AdapterId, DoctorReport, DriversModelsResponse, EventEnvelope, RosterAgent, TaskRoutingGroup, TaskRoutingReceipt, TaskRoutingRule } from '@agent-delegate/contracts';

type TopologyLaneId = 'entry' | 'triage' | 'roles' | 'engines' | 'delivery' | 'rail';
export type NodeVisualTone = 'active' | 'review' | 'add' | 'attend' | 'del' | 'blocked';
export type EdgeTone = 'verify' | 'review' | 'add' | 'attend' | 'del' | 'claude' | 'antigravity' | 'opencode' | 'pi' | 'blocked';
export type EdgeRouteKind = 'forward' | 'vertical-down' | 'top-rail' | 'top-self' | 'bottom-rail' | 'bottom-return' | 'col-arc' | 'self-side';
export type FlowCanvasMode = 'focus' | 'overview';
export type FlowNodeView = 'split' | 'merged';
type FlowAdapterKey = AdapterId | 'antigravity_ide';
export interface FaultSimulationFlags { readonly claudeRateLimited: boolean; readonly agyQuotaBlocked: boolean; }
export interface FlowNodeSpec {
  readonly id: string; readonly lane: TopologyLaneId; readonly monogram?: string; readonly adapterId?: FlowAdapterKey; readonly roleId?: string;
  readonly name: string; readonly sub: string; readonly model?: string; readonly effort?: string; readonly permissionMode?: string; readonly executionTarget?: string;
  readonly tags: readonly string[]; readonly details: Readonly<Record<string, string>>;
}
export interface FlowEdgeSpec {
  readonly id: string; readonly from: string; readonly to: string; readonly route: EdgeRouteKind; readonly tone: EdgeTone;
  readonly style?: 'solid' | 'dashed' | 'double-dash'; readonly badgeKind?: 'num' | 'pill'; readonly label?: string; readonly detail?: string;
  readonly stepNum?: number; readonly beat?: number; readonly arcSide?: 'left' | 'right'; readonly arcOffset?: number; readonly railOffset?: number;
  readonly labelT?: number; readonly mergedFrom?: string; readonly mergedTo?: string; readonly mergedOnly?: boolean; readonly selfIndex?: number; readonly trail?: boolean; readonly event?: string;
}
export interface InboxDockState {
  readonly tone: 'attend' | 'add' | 'del'; readonly pill: string; readonly sub: string;
  readonly actions?: readonly { readonly id: string; readonly label: string; readonly variant: 'primary' | 'danger' | 'secondary' }[];
}
export interface DelegationTraceFrame {
  readonly source: 'dryrun' | 'rule_preview' | 'scenario' | 'live_ws'; readonly badge: string; readonly tone: 'verify' | 'add' | 'attend' | 'del';
  readonly narration: string; readonly meta: string; readonly nodes: Readonly<Record<string, NodeVisualTone>>; readonly globalFaultNodes?: Readonly<Record<string, NodeVisualTone>>;
  readonly nodeBeats?: Readonly<Record<string, number>> | null; readonly maxBeat: number; readonly edges: readonly FlowEdgeSpec[];
  readonly receipt: TaskRoutingReceipt | null; readonly inboxState: InboxDockState | null; readonly matchedRuleId: string | null;
}
export interface DelegationTraceLogEntry { readonly ts: string; readonly type: string; readonly summary: string; }
interface TraceBuildContext {
  readonly group?: TaskRoutingGroup | null; readonly rosterAgents?: readonly RosterAgent[]; readonly faults?: FaultSimulationFlags;
  readonly prompt?: string; readonly entryNodeId?: 'e_dry' | 'e_chat';
}

export const FLOW_LANES: readonly { readonly id: Exclude<TopologyLaneId, 'rail'>; readonly index: string; readonly title: string }[] = [
  { id: 'entry', index: '01', title: '任务入口' }, { id: 'triage', index: '02', title: '分诊与路由中枢' },
  { id: 'roles', index: '03', title: '编排与专职角色' }, { id: 'engines', index: '04', title: '底层引擎与沙箱' }, { id: 'delivery', index: '05', title: '汇流与交付' },
];
export const FLOW_DRY_RUN_SAMPLES = [
  { label: '简单快修', prompt: '把 README 里的端口号示例改成 4310' },
  { label: '前端页面', prompt: '重新设计设置页角色卡片的空状态与悬停交互' },
  { label: '代码审核', prompt: '全面审核这套并发队列锁机制是否存在竞态死锁风险' },
  { label: '跨模块大任务', prompt: '请完成跨模块前后端联调开发：新增数据库迁移并更新前端设置页面和服务端 API' },
  { label: '后端核心', prompt: '修复 daemon 服务端 API 的并发队列状态机与 SQLite 事务锁' },
] as const;

const mkN = (id: string, lane: TopologyLaneId, name: string, sub: string, tags: readonly string[], details: Readonly<Record<string, string>>, extra: Partial<FlowNodeSpec> = {}): FlowNodeSpec => ({ id, lane, name, sub, tags, details, ...extra });
export const BASE_FLOW_NODES: Readonly<Record<string, FlowNodeSpec>> = {
  e_chat: mkN('e_chat', 'entry', '规划频道对话', '自然语言 / @点名 / 需求卡', ['Planning Channel'], { 说明: '支持自然语言、@点名 L0 快轨与圆桌转交的需求卡。' }, { monogram: 'IN' }),
  e_room: mkN('e_room', 'entry', '圆桌群聊', '多角色只读辩论 · 需求卡', ['RfcRoom · 只读'], { 说明: '只读多视角碰撞，复用房间×角色增量信封并产出需求卡。' }, { monogram: 'RM' }),
  e_dry: mkN('e_dry', 'entry', '试算派工', '真实路由匹配 · 零副作用', ['Dry-Run API'], { 说明: '调用 POST /api/routing-groups/dry-run 实算派工路径。' }, { monogram: 'DR' }),
  router: mkN('router', 'triage', 'TaskTriageRouter', 'L0 快轨 · L2/L1 · 限流检查', ['规则引擎', '5m 冷却表'], { 流程: 'L0 快轨 → L2 分类 → L1 启发式 → 5m 限流顺延链' }, { monogram: 'TR' }),
  grouter: mkN('grouter', 'triage', 'GroupRouter', 'L0 → L2 HTTP → L1 热会话', ['Delta 信封', '≤3 跳'], { 流程: '0ms L0 → L2 HTTP → L1 预热会话 → Lead 兜底（≤3 跳防循环）' }, { monogram: 'GR' }),
  cr: mkN('cr', 'roles', 'CR 独立复核', '强制只读 · 干净上下文', ['Maker-Checker'], { 机制: '写任务完工后以 isVerificationTurn=true 自动唤醒，仅审阅真实 Diff。' }, { roleId: 'preset_code_reviewer', monogram: 'CR', adapterId: 'codex', model: 'gpt-5.4', effort: 'xhigh', permissionMode: 'readonly_review', executionTarget: 'headless_cli' }),
  mp: mkN('mp', 'roles', 'MP 主规划器', '编排态只读 · MCP 7 工具', ['MCP ×7', 'DAG'], { 工具: 'list_roster_agents, propose_plan, update_plan_dag, inspect_subtask, review_subtask, submit_final_delivery, delegate_subtask' }, { roleId: 'preset_main_planner', monogram: 'MP', adapterId: 'codex', model: 'gpt-5.4', effort: 'xhigh', permissionMode: 'readonly_review', executionTarget: 'headless_cli' }),
  ar: mkN('ar', 'roles', 'AR 架构设计', 'readonly_review · RFC 评审', ['只读', '高推理'], { 专长: '系统边界、契约设计与圆桌反方评审。' }, { roleId: 'preset_architect', monogram: 'AR', adapterId: 'codex', model: 'gpt-5.4', effort: 'xhigh', permissionMode: 'readonly_review', executionTarget: 'headless_cli' }),
  fe: mkN('fe', 'roles', 'FE 前端专家', 'workspace_write · 界面交互', ['直派', '可伴生 IDE'], { 伴生: '直派非只读且配置 antigravity_ide 时移交伴生 IDE 并跳过自动 CR。' }, { roleId: 'preset_frontend_executor', monogram: 'FE', adapterId: 'antigravity', model: 'gemini-2.5-pro', effort: 'high', permissionMode: 'workspace_write', executionTarget: 'headless_cli' }),
  be: mkN('be', 'roles', 'BE 后端核心', 'workspace_write · 服务存储', ['TDD', '支持顺延'], { 专长: '守护进程、SQLite 迁移与并发锁，越界由 PermissionBroker 拦截。' }, { roleId: 'preset_backend_executor', monogram: 'BE', adapterId: 'claude-code', model: 'claude-sonnet-4-6', effort: 'high', permissionMode: 'workspace_write', executionTarget: 'headless_cli' }),
  qk: mkN('qk', 'roles', 'QK 轻量快修', '轻量单点 · 复用工作区', ['免计划卡', '低耗'], { 专长: '单点快修与 delegate_subtask 复用当前工作区落地。' }, { roleId: 'preset_quick_edit', monogram: 'QK', adapterId: 'pi', model: 'gpt-4.1-mini', effort: 'medium', permissionMode: 'workspace_write', executionTarget: 'headless_cli' }),
  eng_cx: mkN('eng_cx', 'engines', 'Codex', 'gpt-5.4 · xhigh · MCP', ['Planner MCP'], { 沙箱: '只读上下文 / Planner MCP 7 工具桥接' }, { adapterId: 'codex' }),
  eng_ag_ide: mkN('eng_ag_ide', 'engines', 'Antigravity IDE', '伴生窗口移交 · 跳过 CR', ['antigravity_ide'], { 条件: '仅直派非只读触发，显式跳过自动 Maker-Checker。' }, { adapterId: 'antigravity_ide' }),
  eng_ag: mkN('eng_ag', 'engines', 'Antigravity CLI', 'gemini-2.5-pro · Worktree', ['headless_cli'], { 沙箱: 'Git Worktree 隔离目录 + allowPaths 路径守卫' }, { adapterId: 'antigravity' }),
  eng_cl: mkN('eng_cl', 'engines', 'Claude Code', 'claude-sonnet-4-6 · 沙箱', ['PermissionBroker'], { 沙箱: 'Git Worktree + PermissionBroker 实时权限拦截' }, { adapterId: 'claude-code' }),
  eng_oc: mkN('eng_oc', 'engines', 'OpenCode', '备选容灾 · 限流顺延', ['Failover 热备'], { 角色: '常驻热备，主引擎限流冷却或无额度时无缝接管。' }, { adapterId: 'opencode' }),
  eng_pi: mkN('eng_pi', 'engines', 'Pi', '轻量模型 · Local 复用', ['Local 工作区'], { 沙箱: '复用当前 Local / 频道工作区。' }, { adapterId: 'pi' }),
  int: mkN('int', 'delivery', '集成 Worktree', '两层计划树 / 线程验收', ['分支隔离'], { 机制: '子任务通过审查后合入集成工作树，命中复核角色时唤醒 CR。' }, { monogram: 'WT' }),
  diff: mkN('diff', 'delivery', '全宽 Diff 审阅', '证据台核验 · 合入 main', ['安全合入'], { 门禁: '核验测试、允许路径与用户确认后安全合入 main。' }, { monogram: 'DF' }),
  inbox: mkN('inbox', 'rail', '用户收件箱 Inbox', '唯一琥珀语义：计划审批 / 权限放行 / 需求卡确认 / 最终验收', ['需要你介入'], { 原则: '活儿都在场，只有需要你的时候才叫你。' }, { monogram: 'IB' }),
};

export const BASE_FLOW_EDGES: readonly FlowEdgeSpec[] = (
  [['e_chat', 'router'], ['e_dry', 'router'], ['e_room', 'grouter'], ['router', 'mp'], ['router', 'ar'], ['router', 'fe'], ['router', 'be'], ['router', 'qk'], ['router', 'cr'], ['grouter', 'ar'], ['grouter', 'be'], ['mp', 'eng_cx'], ['ar', 'eng_cx'], ['fe', 'eng_ag'], ['fe', 'eng_ag_ide'], ['be', 'eng_cl'], ['be', 'eng_oc'], ['qk', 'eng_pi'], ['cr', 'eng_cx'], ['eng_ag', 'int'], ['eng_ag_ide', 'diff'], ['eng_cl', 'int'], ['eng_oc', 'int'], ['eng_pi', 'diff'], ['eng_cx', 'diff'], ['int', 'diff', 'vertical-down']] as const
).map(([from, to, route]) => ({ id: `${from}->${to}`, from, to, route: route ?? 'forward', tone: 'verify' }));

const MONO_TO_NODE: Readonly<Record<string, string>> = { CR: 'cr', SR: 'cr', MP: 'mp', AR: 'ar', FE: 'fe', BE: 'be', QK: 'qk' };
const ADAPTER_TO_ENG: Readonly<Record<string, string>> = { codex: 'eng_cx', antigravity: 'eng_ag', antigravity_ide: 'eng_ag_ide', 'claude-code': 'eng_cl', opencode: 'eng_oc', pi: 'eng_pi' };
const ENGINE_TO_ROLE: Readonly<Record<string, string>> = { eng_ag: 'fe', eng_ag_ide: 'fe', eng_cl: 'be', eng_oc: 'be', eng_pi: 'qk', eng_cx: 'cr' };
const ROLE_TO_ENG: Readonly<Record<string, string>> = { mp: 'eng_cx', ar: 'eng_cx', fe: 'eng_ag', be: 'eng_cl', qk: 'eng_pi', cr: 'eng_cx' };
const toneFor = (a?: string | null): EdgeTone => (a === 'claude-code' ? 'claude' : (a === 'antigravity' || a === 'antigravity_ide') ? 'antigravity' : a === 'opencode' ? 'opencode' : a === 'pi' ? 'pi' : 'verify');
const simBlock = (engId: string, f?: FaultSimulationFlags) => engId === 'eng_cl' && f?.claudeRateLimited ? { reason: '5 分钟限流冷却', shortReason: '5m 限流' } : engId === 'eng_ag' && f?.agyQuotaBlocked ? { reason: '额度耗尽 (quota_blocked)', shortReason: '无额度' } : null;

function matchSlot(a: RosterAgent, mpId?: string | null): string | null {
  if (mpId && a.id === mpId) return 'mp';
  const m = a.monogram?.toUpperCase();
  if (m && MONO_TO_NODE[m]) return MONO_TO_NODE[m]!;
  if (a.canDelegate) return 'mp';
  if (a.permissionMode === 'readonly_review') return a.displayName.includes('架构') ? 'ar' : 'cr';
  return a.adapterId === 'antigravity' || a.displayName.includes('前端') ? 'fe' : a.adapterId === 'pi' || a.displayName.includes('快修') || a.displayName.includes('轻量') ? 'qk' : a.adapterId === 'claude-code' || a.displayName.includes('后端') ? 'be' : null;
}

export function hydrateFlowNodes(rosterAgents: readonly RosterAgent[], group: TaskRoutingGroup | null, doctorReport: DoctorReport | null, driversModels: DriversModelsResponse | null): Record<string, FlowNodeSpec> {
  const out: Record<string, FlowNodeSpec> = { ...BASE_FLOW_NODES };
  const bound = new Set<string>();
  for (const a of rosterAgents ?? []) {
    const slot = matchSlot(a, group?.mainPlannerRoleId);
    if (!slot || bound.has(slot)) continue;
    bound.add(slot);
    const b = out[slot]!;
    out[slot] = { ...b, roleId: a.id, monogram: (a.monogram || b.monogram || 'AG').slice(0, 3).toUpperCase(), name: a.displayName, sub: a.specialtySummary?.trim() || b.sub, adapterId: a.executionTarget === 'antigravity_ide' ? 'antigravity_ide' : a.adapterId, model: a.model ?? b.model, effort: a.reasoningEffort ?? b.effort, permissionMode: a.permissionMode ?? b.permissionMode, executionTarget: a.executionTarget ?? b.executionTarget, details: { ...b.details, 角色ID: a.id, 引擎: `${a.adapterId}${a.model ? ` (${a.model})` : ''}`, 状态: a.enabled ? '已启用' : '已停用' } };
  }
  for (const [eid, aid] of [['eng_cx', 'codex'], ['eng_ag', 'antigravity'], ['eng_cl', 'claude-code'], ['eng_oc', 'opencode'], ['eng_pi', 'pi']] as const) {
    const doc = doctorReport?.adapters?.find((x) => x.adapterId === aid);
    const dm = driversModels?.engines?.find((x) => x.adapterId === aid);
    if (!doc && !dm) continue;
    const b = out[eid]!;
    const ready = (dm?.installed ?? doc?.installed) && (dm?.authStatus ?? doc?.authStatus) === 'authenticated';
    const [ver, model] = [dm?.version ?? doc?.version, dm?.defaultModel ?? b.model];
    out[eid] = { ...b, sub: `${model ?? b.name} · ${ready ? '就绪' : (dm?.authStatus ?? doc?.authStatus ?? '未就绪')}`, details: { ...b.details, 可用态: ready ? '已登录就绪' : (dm?.error ?? doc?.error ?? '未就绪'), ...(ver ? { 版本: ver } : {}), ...(model ? { 默认模型: model } : {}) } };
  }
  return out;
}

function resolveRoleNode(roleId: string | null | undefined, mono: string | null | undefined, aid: string | null | undefined, ctx: TraceBuildContext): string {
  const m = roleId ? (ctx.rosterAgents ?? []).find((a) => a.id === roleId) : undefined;
  const s = m ? matchSlot(m, ctx.group?.mainPlannerRoleId) : null;
  return s ?? (roleId && ctx.group?.mainPlannerRoleId === roleId ? 'mp' : (mono && MONO_TO_NODE[mono.toUpperCase()]) || (aid === 'antigravity' ? 'fe' : aid === 'pi' ? 'qk' : aid === 'codex' ? 'cr' : 'be'));
}

export function buildDelegationTraceFrameFromReceipt(receipt: TaskRoutingReceipt, ctx: TraceBuildContext = {}): DelegationTraceFrame {
  const entryId = ctx.entryNodeId ?? 'e_dry';
  const faults = ctx.faults ?? { claudeRateLimited: false, agyQuotaBlocked: false };
  const globalFaultNodes: Record<string, NodeVisualTone> = { ...(faults.claudeRateLimited ? { eng_cl: 'blocked' } : {}), ...(faults.agyQuotaBlocked ? { eng_ag: 'blocked' } : {}) };
  if (receipt.isVerificationTurn) {
    return { source: entryId === 'e_chat' ? 'live_ws' : 'dryrun', badge: 'Maker-Checker 独立复核', tone: 'verify', narration: `独立干净上下文复核：${receipt.selectedRoleName}（${receipt.selectedAdapterId} · 只读）正在审查本轮真实 Diff。`, meta: `isVerificationTurn · ${receipt.tier} · ${receipt.latencyMs}ms`, nodes: { int: 'add', cr: 'review', eng_cx: 'review', diff: 'add' }, globalFaultNodes, nodeBeats: { int: 1, cr: 2, eng_cx: 3, diff: 3 }, maxBeat: 3, edges: [{ id: 'ver-1', from: 'int', to: 'cr', route: 'top-rail', railOffset: 0, tone: 'review', style: 'double-dash', badgeKind: 'pill', label: 'CR 独立复核', detail: '干净上下文自动唤醒 CR', stepNum: 1, beat: 2, event: 'verification.turn_spawned' }, { id: 'ver-2', from: 'cr', to: 'eng_cx', route: 'forward', tone: 'review', badgeKind: 'num', stepNum: 2, beat: 3, detail: '强制只读审阅' }, { id: 'ver-3', from: 'eng_cx', to: 'diff', route: 'forward', tone: 'add', badgeKind: 'num', stepNum: 3, beat: 3, detail: '推送全宽 Diff 审阅' }], receipt, inboxState: null, matchedRuleId: receipt.matchedRuleId };
  }

  let selNode = resolveRoleNode(receipt.selectedRoleId, receipt.selectedRoleMonogram, receipt.selectedAdapterId, ctx);
  const matchedA = (ctx.rosterAgents ?? []).find((a) => a.id === receipt.selectedRoleId);
  const isIde = matchedA?.executionTarget === 'antigravity_ide' && receipt.executionMode === 'direct_specialist' && !receipt.readOnly;
  let selEng = isIde ? 'eng_ag_ide' : (ADAPTER_TO_ENG[receipt.selectedAdapterId] ?? ROLE_TO_ENG[selNode] ?? 'eng_cl');
  let selAdapter: AdapterId = receipt.selectedAdapterId;
  let [usedFrom, usedReason] = [receipt.usedFallbackFromRoleId, receipt.usedFallbackReason];
  const blocked: { from: string; to: string; reason: string; shortReason: string }[] = [];
  let [roleFb, engFb] = [false, Boolean(receipt.usedFallbackReason)];

  const pBlk = simBlock(selEng, faults);
  if (pBlk) {
    blocked.push({ from: selNode, to: selEng, ...pBlk });
    const rule = ctx.group?.rules?.find((r) => r.id === receipt.matchedRuleId);
    let resolved = false;
    for (const altId of rule?.targetRoleIds ?? []) {
      if (altId === receipt.selectedRoleId) continue;
      const altA = (ctx.rosterAgents ?? []).find((a) => a.id === altId && a.enabled);
      const altN = resolveRoleNode(altId, altA?.monogram, altA?.adapterId, ctx);
      const altE = ADAPTER_TO_ENG[altA?.adapterId ?? ''] ?? ROLE_TO_ENG[altN] ?? 'eng_oc';
      if (!simBlock(altE, faults)) { usedFrom = receipt.selectedRoleId; usedReason = `模拟引擎${pBlk.reason}，按规则顺延链切换至「${altA?.displayName ?? altN.toUpperCase()}」`; selNode = altN; selEng = altE; selAdapter = altA?.adapterId ?? 'opencode'; roleFb = true; resolved = true; break; }
    }
    if (!resolved) { usedFrom = receipt.selectedRoleId; usedReason = `模拟主引擎${pBlk.reason}，自动顺延热备引擎 OpenCode（前端预览，不改动配置）`; selEng = 'eng_oc'; selAdapter = 'opencode'; engFb = true; }
  }

  const activeNodes: Record<string, NodeVisualTone> = { [entryId]: 'active', router: 'active', [selNode]: 'active', [selEng]: 'active', diff: 'add' };
  const nodeBeats: Record<string, number> = { [entryId]: 1, router: 1, [selNode]: 2, [selEng]: 3, diff: 3 };
  const rp = receipt.matchedRuleIndex !== null ? `#${receipt.matchedRuleIndex} ` : '';
  const edges: FlowEdgeSpec[] = [
    { id: 'dr-1', from: entryId, to: 'router', route: 'forward', tone: 'verify', badgeKind: 'num', stepNum: 1, beat: 1, detail: ctx.prompt ? `任务入站：${ctx.prompt.slice(0, 36)}` : '任务入站分诊', event: 'routing.dry_run_started' },
    { id: 'dr-2', from: 'router', to: selNode, route: 'forward', tone: 'verify', badgeKind: 'pill', label: roleFb ? `${rp}顺延 ${selNode.toUpperCase()}` : `${rp}${receipt.executionMode === 'planner_dag' ? '升格 DAG' : '直派'}`, detail: receipt.matchedRuleName ? `命中「${receipt.matchedRuleName}」→ ${receipt.selectedRoleName}` : `路由至 ${receipt.selectedRoleName}`, stepNum: 2, beat: 2, event: 'routing.decision_recorded' },
    { id: 'dr-3', from: selNode, to: selEng, route: 'forward', tone: toneFor(isIde ? 'antigravity_ide' : selAdapter), badgeKind: engFb || isIde ? 'pill' : 'num', label: isIde ? '伴生移交' : engFb ? '顺延 OpenCode' : undefined, detail: isIde ? '直派非只读 · 移交 Antigravity IDE' : engFb ? '主引擎受限，顺延热备引擎' : `绑定底层引擎 ${selAdapter}`, stepNum: 3, beat: 3, event: engFb ? 'routing.fallback_applied' : 'agent.engine_bound' },
  ];

  let maxBeat = 3;
  const hasVerify = Boolean(receipt.verifyReviewerRoleId || receipt.verifyReviewerRoleName) && !isIde && !(receipt.executionMode === 'direct_specialist' && receipt.readOnly);
  if (receipt.executionMode === 'planner_dag') {
    const [feBlk, beBlk] = [simBlock('eng_ag', faults), simBlock('eng_cl', faults)];
    const [feE, beE] = [feBlk ? 'eng_oc' : 'eng_ag', beBlk ? 'eng_oc' : 'eng_cl'];
    Object.assign(activeNodes, { fe: 'active', be: 'active', [feE]: 'active', [beE]: 'active', int: 'add' });
    Object.assign(nodeBeats, { fe: 3, be: 3, [feE]: 3, [beE]: 3, int: 3 });
    if (feBlk) { blocked.push({ from: 'fe', to: 'eng_ag', ...feBlk }); usedReason = usedReason ?? `DAG 子任务 FE 因 Antigravity ${feBlk.reason}顺延 OpenCode`; }
    if (beBlk) { blocked.push({ from: 'be', to: 'eng_cl', ...beBlk }); usedReason = usedReason ? `${usedReason}；BE 顺延 OpenCode` : `DAG 子任务 BE 因 Claude Code ${beBlk.reason}顺延 OpenCode`; }
    const both = Boolean(feBlk && beBlk);
    edges.push(
      { id: 'dr-dag1', from: selNode, to: 'fe', route: 'col-arc', arcSide: 'left', arcOffset: 0, tone: feBlk ? 'opencode' : 'antigravity', detail: 'DAG 并行拆解 · FE', stepNum: 3, beat: 3, event: 'subtask.planned' },
      { id: 'dr-dag2', from: selNode, to: 'be', route: 'col-arc', arcSide: 'left', arcOffset: 1, tone: beBlk ? 'opencode' : 'claude', detail: 'DAG 并行拆解 · BE', stepNum: 3, beat: 3, event: 'subtask.planned' },
      { id: 'dr-fe-e', from: 'fe', to: feE, route: 'forward', tone: feBlk ? 'opencode' : 'antigravity', badgeKind: feBlk ? 'pill' : 'num', label: feBlk ? (both ? 'FE 顺延' : '顺延 OpenCode') : undefined, labelT: both ? 0.34 : 0.5, stepNum: 4, beat: 3, detail: feBlk ? 'FE 顺延热备 OpenCode' : '子 Worktree #1 · Antigravity CLI' },
      { id: 'dr-be-e', from: 'be', to: beE, route: 'forward', tone: beBlk ? 'opencode' : 'claude', badgeKind: beBlk ? 'pill' : 'num', label: beBlk ? (both ? 'BE 顺延' : '顺延 OpenCode') : undefined, labelT: both ? 0.56 : 0.5, stepNum: 4, beat: 3, detail: beBlk ? 'BE 顺延热备 OpenCode' : '子 Worktree #2 · Claude Code' },
      { id: 'dr-fe-i', from: feE, to: 'int', mergedFrom: 'fe', route: 'forward', tone: 'add', beat: 3, detail: 'FE 产出汇流集成 Worktree', event: 'subtask.merged' },
      { id: 'dr-be-i', from: beE, to: 'int', mergedFrom: 'be', mergedOnly: both, route: 'forward', tone: 'add', beat: 3, detail: 'BE 产出汇流集成 Worktree', event: 'subtask.merged' },
      { id: 'dr-int', from: 'int', to: 'diff', route: 'vertical-down', tone: 'add', badgeKind: 'num', stepNum: 5, beat: 3, detail: '集成交付全宽 Diff 审阅', event: 'plan.delivery_preview' },
    );
  } else if (isIde) {
    activeNodes['cr'] = 'blocked'; nodeBeats['cr'] = 4; maxBeat = 4;
    edges.push({ id: 'dr-ide', from: 'eng_ag_ide', to: 'diff', route: 'forward', tone: 'verify', style: 'dashed', badgeKind: 'pill', label: '跳过自动 CR', stepNum: 4, beat: 3, detail: '伴生模式跳过自动 CR · 手动回 AD 审 Diff' });
  } else if (!receipt.readOnly) {
    activeNodes['int'] = 'add'; nodeBeats['int'] = 3;
    edges.push({ id: 'dr-4', from: selEng, to: 'int', route: 'forward', tone: 'add', badgeKind: 'num', stepNum: 4, beat: 3, detail: '线程 Worktree 产出汇流', event: 'worktree.changes_ready' }, { id: 'dr-5', from: 'int', to: 'diff', route: 'vertical-down', tone: 'add', badgeKind: 'num', stepNum: 5, beat: 3, detail: '推送全宽 Diff 审阅', event: 'channel.delivery_ready' });
  } else {
    edges.push({ id: 'dr-ro', from: selEng, to: 'diff', route: 'forward', tone: 'add', badgeKind: 'pill', label: '只读直出 · 免 CR', stepNum: 4, beat: 3, detail: '只读审核结论直出（免二次 CR 复核）', event: 'review.completed' });
  }

  if (hasVerify) {
    activeNodes['cr'] = 'review'; nodeBeats['cr'] = 4; maxBeat = 4;
    edges.push({ id: 'dr-cr', from: 'int', to: 'cr', route: 'top-rail', railOffset: 0, tone: 'review', style: 'double-dash', badgeKind: 'pill', label: 'CR 独立复核', detail: `Maker-Checker · 完工后唤醒 ${receipt.verifyReviewerRoleName ?? 'CR 独立复核'}`, stepNum: 6, beat: 4, event: 'verification.scheduled' });
  }
  blocked.forEach((be, i) => {
    if (!activeNodes[be.from]) { activeNodes[be.from] = 'blocked'; nodeBeats[be.from] = 2; }
    activeNodes[be.to] = 'blocked'; nodeBeats[be.to] = 3;
    edges.push({ id: `dr-blk-${i}`, from: be.from, to: be.to, route: 'forward', tone: 'blocked', style: 'dashed', badgeKind: 'pill', label: `${be.shortReason}跳过`, detail: `跳过受限引擎：${be.reason}`, beat: 3, event: 'engine.unavailable' });
  });

  const previewReceipt: TaskRoutingReceipt = { ...receipt, selectedAdapterId: selAdapter, usedFallbackFromRoleId: usedFrom, usedFallbackReason: usedReason };
  return { source: entryId === 'e_chat' ? 'live_ws' : 'dryrun', badge: receipt.matchedRuleIndex !== null ? `试算命中 #${receipt.matchedRuleIndex}` : '试算派工路径', tone: 'verify', narration: `${ctx.prompt ? `「${ctx.prompt.slice(0, 44)}」→ ` : ''}${previewReceipt.selectedRoleName}（${previewReceipt.selectedAdapterId}）· ${previewReceipt.usedFallbackReason ?? previewReceipt.reason ?? '按当前路由组匹配'}`, meta: `${previewReceipt.executionMode} · ${previewReceipt.tier} · ${previewReceipt.latencyMs}ms`, nodes: activeNodes, globalFaultNodes, nodeBeats, maxBeat, edges, receipt: previewReceipt, inboxState: null, matchedRuleId: receipt.matchedRuleId };
}

export function buildDelegationTraceFrameFromRule(rule: TaskRoutingRule, ruleIndex: number, ctx: TraceBuildContext = {}): DelegationTraceFrame {
  const agents = ctx.rosterAgents ?? [];
  const execMode = rule.executionMode === 'planner_dag' ? 'planner_dag' : 'direct_specialist';
  const roleId = execMode === 'planner_dag' ? (ctx.group?.mainPlannerRoleId ?? rule.targetRoleIds[0] ?? 'preset_main_planner') : (rule.targetRoleIds[0] ?? 'preset_backend_executor');
  const [a, rev] = [agents.find((x) => x.id === roleId), rule.verifyReviewerRoleId ? agents.find((x) => x.id === rule.verifyReviewerRoleId) : undefined];
  return { ...buildDelegationTraceFrameFromReceipt({ routingGroupId: ctx.group?.id ?? null, tier: 'L1', matchedRuleId: rule.id, matchedRuleIndex: ruleIndex + 1, matchedRuleName: rule.name, executionMode: execMode, selectedRoleId: roleId, selectedRoleName: a?.displayName ?? roleId, selectedRoleMonogram: a?.monogram ?? null, selectedAdapterId: a?.adapterId ?? 'codex', selectedModel: a?.model ?? null, selectedEffort: rule.effortOverride ?? a?.reasoningEffort ?? null, readOnly: execMode === 'planner_dag' || a?.permissionMode === 'readonly_review', usedFallbackFromRoleId: null, usedFallbackReason: null, verifyReviewerRoleId: rule.verifyReviewerRoleId, verifyReviewerRoleName: rev?.displayName ?? (rule.verifyReviewerRoleId ? 'CR 独立复核' : null), isVerificationTurn: false, difficulty: null, category: null, isCrossDomainMultiStep: execMode === 'planner_dag', reason: `草稿规则预览 · #${ruleIndex + 1}「${rule.name}」`, latencyMs: 0 }, ctx), source: 'rule_preview', badge: `预览规则 #${ruleIndex + 1}` };
}

export function applyDomainEventToTraceFrame(prev: DelegationTraceFrame | null, event: EventEnvelope, ctx: TraceBuildContext = {}): DelegationTraceFrame | null {
  const p = (event.payload ?? {}) as Record<string, unknown>;
  if (event.event_type === 'routing.decided' && p['receipt'] && typeof p['receipt'] === 'object') return buildDelegationTraceFrameFromReceipt(p['receipt'] as TaskRoutingReceipt, { ...ctx, entryNodeId: 'e_chat' });
  if (event.event_type === 'permission.requested') {
    const eid = ADAPTER_TO_ENG[typeof p['adapterId'] === 'string' ? p['adapterId'] : 'claude-code'] ?? 'eng_cl';
    return { source: 'live_ws', badge: '实时权限挂起', tone: 'attend', narration: `运行态拦截：${String(p['command'] ?? p['toolName'] ?? '越界操作')} 已挂起并送入收件箱审批。`, meta: `event #${event.seq_id} · permission.requested`, nodes: { ...(prev?.nodes ?? {}), [eid]: 'attend', inbox: 'attend' }, nodeBeats: null, maxBeat: 4, edges: [{ id: `ws-perm-${event.seq_id}`, from: eid, to: 'inbox', route: 'bottom-rail', tone: 'attend', badgeKind: 'pill', label: '需要你审批', detail: '实时权限审批挂起', event: event.event_type }], receipt: prev?.receipt ?? null, inboxState: { tone: 'attend', pill: '实时权限待审批', sub: '请前往收件箱决定放行或拒绝。' }, matchedRuleId: prev?.matchedRuleId ?? null };
  }
  return prev;
}

function buildEngMap(rawEdges: readonly FlowEdgeSpec[], rawNodes: Readonly<Record<string, NodeVisualTone>>): Record<string, string> {
  const map: Record<string, string> = { ...ENGINE_TO_ROLE };
  for (const r of ['ar', 'mp', 'cr', 'fe', 'be', 'qk']) if (rawNodes[r] && rawNodes[r] !== 'blocked' && ROLE_TO_ENG[r]) map[ROLE_TO_ENG[r]!] = r;
  for (const e of rawEdges) {
    if (e.tone === 'blocked') continue;
    if (BASE_FLOW_NODES[e.from]?.lane === 'roles' && BASE_FLOW_NODES[e.to]?.lane === 'engines') map[e.to] = e.from;
    else if (BASE_FLOW_NODES[e.from]?.lane === 'engines' && BASE_FLOW_NODES[e.to]?.lane === 'roles') map[e.from] = e.to;
  }
  return map;
}

export function remapEdgesForView(edges: readonly FlowEdgeSpec[], rawNodes: Readonly<Record<string, NodeVisualTone>>, view: FlowNodeView, isBase: boolean): FlowEdgeSpec[] {
  if (view !== 'merged') return edges.filter((e) => !e.mergedOnly);
  const engMap = isBase ? ENGINE_TO_ROLE : buildEngMap(edges, rawNodes);
  const res = (id: string, e: FlowEdgeSpec, side: 'from' | 'to') => (side === 'from' && e.mergedFrom) ? e.mergedFrom : (side === 'to' && e.mergedTo) ? e.mergedTo : BASE_FLOW_NODES[id]?.lane !== 'engines' ? id : BASE_FLOW_NODES[e.from]?.lane === 'roles' ? e.from : BASE_FLOW_NODES[e.to]?.lane === 'roles' ? e.to : (engMap[id] ?? ENGINE_TO_ROLE[id] ?? 'be');
  const [out, seen, selfCounts, dropped, kept] = [[] as FlowEdgeSpec[], new Set<string>(), {} as Record<string, number>, new Set<number>(), new Set<number>()];
  for (const e of edges) {
    const [from, to] = [res(e.from, e, 'from'), res(e.to, e, 'to')];
    if (from === to && e.route !== 'top-self') {
      if (!isBase && !e.trail && e.badgeKind === 'pill' && e.label && !seen.has(`${from}:s:${e.id}`)) {
        seen.add(`${from}:s:${e.id}`); const selfIndex = selfCounts[from] ?? 0; selfCounts[from] = selfIndex + 1;
        if (e.stepNum !== undefined) kept.add(e.stepNum); out.push({ ...e, from, to, route: 'self-side', selfIndex });
      } else if (!isBase && !e.trail && e.badgeKind === 'num' && e.stepNum !== undefined) dropped.add(e.stepNum);
      continue;
    }
    const key = `${from}->${to}:${e.route}:${e.tone}:${e.label ?? ''}:${e.stepNum ?? ''}`;
    if (seen.has(key)) continue;
    seen.add(key); if (e.stepNum !== undefined) kept.add(e.stepNum); out.push({ ...e, from, to });
  }
  const removed = [...dropped].filter((n) => !kept.has(n)).sort((a, b) => a - b);
  return !isBase && removed.length > 0 ? out.map((e) => (e.badgeKind === 'num' && e.stepNum !== undefined ? { ...e, stepNum: e.stepNum - removed.filter((r) => r < e.stepNum!).length } : e)) : out;
}

export function getEffectiveNodeStates(frame: DelegationTraceFrame, canvasMode: FlowCanvasMode, view: FlowNodeView): Record<string, NodeVisualTone> {
  const base: Record<string, NodeVisualTone> = canvasMode === 'overview' && frame.globalFaultNodes ? { ...frame.globalFaultNodes, ...frame.nodes } : { ...frame.nodes };
  if (view !== 'merged') return base;
  const engMap = buildEngMap(frame.edges, base);
  const prio: Record<NodeVisualTone, number> = { attend: 6, del: 5, active: 4, review: 3, add: 2, blocked: 1 };
  for (const [id, st] of Object.entries(base)) { const host = BASE_FLOW_NODES[id]?.lane === 'engines' ? engMap[id] : undefined; if (host && (!base[host] || prio[st] > prio[base[host]!])) base[host] = st; }
  return base;
}

export function computeFocusNodeSet(frame: DelegationTraceFrame, view: FlowNodeView): Set<string> {
  const set = new Set<string>(Object.keys(view === 'merged' ? getEffectiveNodeStates({ ...frame, globalFaultNodes: undefined }, 'focus', view) : frame.nodes));
  for (const e of remapEdgesForView(frame.edges, frame.nodes, view, false)) { set.add(e.from); set.add(e.to); }
  if (frame.inboxState) set.add('inbox');
  return set;
}

export function computeLineage(seeds: readonly string[], activeEdges: readonly FlowEdgeSpec[]): { readonly lineageNodes: Set<string>; readonly lineageEdgeIds: Set<string> } {
  const [lineageNodes, lineageEdgeIds] = [new Set(seeds), new Set<string>()];
  for (const dir of ['fwd', 'bwd'] as const) {
    const [q, seen] = [[...seeds], new Set(seeds)];
    while (q.length > 0) {
      const cur = q.shift()!;
      for (const e of activeEdges) {
        if ((dir === 'fwd' ? e.from : e.to) !== cur) continue;
        const next = dir === 'fwd' ? e.to : e.from;
        lineageEdgeIds.add(e.id); lineageNodes.add(next);
        if (!seen.has(next)) { seen.add(next); q.push(next); }
      }
    }
  }
  return { lineageNodes, lineageEdgeIds };
}
