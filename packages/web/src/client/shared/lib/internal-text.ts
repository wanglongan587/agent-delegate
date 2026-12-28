// M0 内部文本收口（07-FINAL-DESIGN P5 / §8.2 #14 / 01-CRITIQUE §2）。
// 只用于 agent / system 消息与实时流文本；用户消息永远不经过本分类器。
// 判定保守：命中即整条移入系统日志停靠面板，绝不猜测"部分可见"。

export type InternalTextKind =
  | 'planner_wakeup'
  | 'mcp_receipt'
  | 'plan_receipt'
  | 'permission_receipt'
  | 'json_payload'
  | 'router_marker';

export const INTERNAL_KIND_LABELS: Readonly<Record<InternalTextKind, string>> = {
  planner_wakeup: '规划唤醒',
  mcp_receipt: 'MCP 回执',
  plan_receipt: '计划回执',
  permission_receipt: '权限回执',
  json_payload: 'JSON 数据',
  router_marker: '路由标记',
};

const MCP_RECEIPT_RE = /Planner MCP\s+(phase complete|turn acknowledged)/i;
const PLAN_RECEIPT_RE = /^#{0,6}\s*Proposed Execution Plan:/im;
const PERMISSION_RECEIPT_RE =
  /(?:^|[\s。；.!?\n])(Approved|Denied)\s*\((allow_once|allow_session|deny|once|always|accept|decline|reject)(?:\s*\)|[^)]*\)(?:\s+and\s+executed\b|\s+permissions\b|\s+fileChange\b|\s*$))/m;
const ROUTER_MARKER_RE = /^\s*\[rebuttal:[^\]]+\]/;

function isBareJson(trimmed: string): boolean {
  let candidate = trimmed;
  const fencedMatch = /^```(?:json)?\s*\r?\n([\s\S]*?)\r?\n```\s*$/i.exec(trimmed);
  if (fencedMatch !== null && fencedMatch[1] !== undefined) {
    candidate = fencedMatch[1].trim();
  }
  if (!(candidate.startsWith('{') || candidate.startsWith('['))) {
    return false;
  }
  try {
    const parsed: unknown = JSON.parse(candidate);
    return typeof parsed === 'object' && parsed !== null;
  } catch {
    return false;
  }
}

export function classifyInternalText(content: string): InternalTextKind | null {
  const trimmed = content.trim();
  if (trimmed.length === 0) {
    return null;
  }
  // 唤醒提示词回显：整段（可能被引擎包在回显前缀里）都是内部视角
  if (trimmed.includes('[Planner Wakeup]')) {
    return 'planner_wakeup';
  }
  if (MCP_RECEIPT_RE.test(trimmed)) {
    return 'mcp_receipt';
  }
  // 计划提案回显（daemon formatPlanProposalMessage）：裸 Plan ID / Status 枚举 / st_x 子任务 ID
  // 结构化计划卡已由 PlanApprovalCard 渲染，这段回显属于内部视角。
  if (PLAN_RECEIPT_RE.test(trimmed)) {
    return 'plan_receipt';
  }
  if (PERMISSION_RECEIPT_RE.test(trimmed)) {
    return 'permission_receipt';
  }
  if (ROUTER_MARKER_RE.test(trimmed)) {
    return 'router_marker';
  }
  if (isBareJson(trimmed)) {
    return 'json_payload';
  }
  return null;
}
