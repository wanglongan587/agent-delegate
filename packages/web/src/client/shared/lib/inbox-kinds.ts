// M2 收件箱 kind 注册表（07 §4 S1 / §11.1 #12）。
// 唯一来源：收件箱能渲染哪些卡 = 首启承诺枚举 = 这里的 INBOX_KINDS。
// 承诺与 kind 一一对应，所以「承诺集合 === kind 集合」是结构性成立，不靠人工对齐文案。
//
// 裁决落点（M2-WORKNOTES §5）：
// - D1=A：没有「计划需修订」——后端无 revising 状态，propose_plan 也不允许对已启动计划提修订，
//   因此不画假入口；需要时按 M5 最小契约补。
//   复核（原型 inbox.js 的「批准修订 / 看修订 diff / 中止计划」卡）：仍无数据源——计划级状态只有
//   draft/awaiting_approval/running/paused/ready_to_merge/merged/failed/cancelled（shared/domain/enums.ts），
//   计划路由没有 revise 端点（daemon/server/m5-plan-routes.ts）；previousPlanId 只记「取代一份
//   尚未开跑的待批准计划」（daemon/planner/planner-mcp-tools.ts），不是原型里「执行中被现实推翻的
//   修订」，而收件箱不读已取消计划的详情，也拿不到修订 diff。
// - D3=A：「越界已放行」只对 pi（该引擎永不挂起，见 pi-driver「Pi never suspends on permissions」）。

export const INBOX_KINDS = [
  'permission',
  'plan',
  'delivery',
  'conflict',
  'stalled',
  'escape',
] as const;

export type InboxKind = (typeof INBOX_KINDS)[number];

export type PresenceState = 'attend' | 'run' | 'done';

export interface InboxKindSpec {
  readonly kind: InboxKind;
  /** 能不能不管：true = 需要你（琥珀，唯一允许打断）；false = 可以先不管（不琥珀）。 */
  readonly blocking: boolean;
  /** 「能不能不管」排序：阻塞区按 order 升序；可先不管区在阻塞区之后。 */
  readonly order: number;
  /** 卡头前缀（中文，不上屏裸枚举）。 */
  readonly cardTitle: string;
  /** 首启承诺文案（与 kind 一一对应）。 */
  readonly promise: string;
  /** 状态词典词（07 §5.5）。 */
  readonly statusWord: string;
}

export const INBOX_KIND_SPECS: Readonly<Record<InboxKind, InboxKindSpec>> = {
  permission: {
    kind: 'permission',
    blocking: true,
    order: 1,
    cardTitle: '权限请求',
    promise: '操作越出边界，要你裁决',
    statusWord: '需要你',
  },
  plan: {
    kind: 'plan',
    blocking: true,
    order: 2,
    cardTitle: '计划待你批准',
    promise: '计划要你批准',
    statusWord: '待你批准',
  },
  delivery: {
    kind: 'delivery',
    blocking: true,
    order: 3,
    cardTitle: '交付待你验收',
    promise: '交付要你验收',
    statusWord: '待你验收',
  },
  conflict: {
    kind: 'conflict',
    blocking: true,
    order: 4,
    cardTitle: '有冲突',
    promise: 'main 有冲突',
    statusWord: '有冲突',
  },
  stalled: {
    kind: 'stalled',
    blocking: false,
    order: 5,
    cardTitle: '无进展',
    promise: 'agent 卡住（可以先不管）',
    statusWord: '无进展',
  },
  escape: {
    kind: 'escape',
    blocking: false,
    order: 6,
    cardTitle: '越界已放行',
    promise: '越界已放行（引擎不能挂起，事后才发现）',
    statusWord: '已放行',
  },
};

export interface InboxPromise {
  readonly kind: InboxKind;
  readonly text: string;
}

/** 首启「只在这些时候叫你」的枚举——由 kind 注册表派生，不手写。 */
export const INBOX_PROMISES: readonly InboxPromise[] = INBOX_KINDS.map((kind) => ({
  kind,
  text: INBOX_KIND_SPECS[kind].promise,
}));

export const INBOX_BLOCKING_PROMISES: readonly InboxPromise[] = INBOX_PROMISES.filter(
  (p) => INBOX_KIND_SPECS[p.kind].blocking,
);

export const INBOX_LATER_PROMISES: readonly InboxPromise[] = INBOX_PROMISES.filter(
  (p) => !INBOX_KIND_SPECS[p.kind].blocking,
);

export function inboxKindSpec(kind: InboxKind): InboxKindSpec {
  return INBOX_KIND_SPECS[kind];
}

export function isInboxKind(value: string): value is InboxKind {
  return (INBOX_KINDS as readonly string[]).includes(value);
}
