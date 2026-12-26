// M2 收件箱与在场 · 纯推导（07 §4 S1 / §5.2 / §6 / §11.1 #9 #12 #14）。
// 输入全部是真实后端状态（计划 / 计划详情 / 审阅态 / diff / 权限 / 事件派生的活跃 run），
// 输出是用户看到的卡、排序、在场三态与「正在跑」单行条。这里不发明任何状态，也不猜。
//
// 诚实边界（与 M2-WORKNOTES §2/§3 一致）：
// - 「为什么被拦」只在能计算时出现（目标路径全部落在子任务允许路径之外，且路径是仓库相对路径）。
// - 「无进展」只在能拿到权威最近输出时间时出现；拿不到就不显示，不猜。
// - 「越界已放行」只对 pi（唯一「永不挂起」的引擎），避免对其他引擎声称「没有问你」。
// - 计划期重叠检测（M5 ①）只拦 propose_plan / update_plan_dag 两条路径；收件箱不替它下结论，
//   所以计划卡上不写「允许路径不重叠（已校验）」——M5 之前落库的历史计划没有跑过这道检查。
import type {
  AdapterId,
  Channel,
  DiffFileEntry,
  ExecutionPlan,
  PermissionRequestRecord,
  PlanDetailResponse,
  PlanReviewStateResponse,
  RosterAgent,
  Subtask,
} from '@agent-delegate/contracts';
import { adapterDisplayName } from '../shared/lib/engine-availability.js';
import {
  computeReviewTotals,
  countVerifyFailures,
  getLatestSubtaskRun,
  verifySummaryLabel,
  type ReviewTotals,
} from '../shared/lib/merge-gate.js';
import { permissionCategoryLabel, planStatusWord } from '../shared/lib/status-dict.js';
export { permissionCategoryLabel };
import { INBOX_KIND_SPECS, type InboxKind, type PresenceState } from '../shared/lib/inbox-kinds.js';

/** 「无进展」阈值：20 分钟没有任何输出（07 §6 失败态表）。 */
export const STALLED_THRESHOLD_MS = 20 * 60 * 1000;

/** driver run 终态（与 shared DRIVER_RUN_STATUSES 的终态集合一致）。 */
const TERMINAL_RUN_STATUSES: ReadonlySet<string> = new Set([
  'completed',
  'failed',
  'aborted',
  'stopped',
  'timed_out',
]);

export interface ActiveRunFact {
  readonly runId: string;
  readonly channelId: string | null;
  readonly adapterId: AdapterId | null;
  /** driver-run 权威状态（GET /api/driver-runs/:runId）。 */
  readonly status: string;
  readonly startedAt: string;
  /** 最近一次规范化 agent 事件的 timestamp；null = 未知（不判无进展）。 */
  readonly lastOutputAt: string | null;
  readonly planId: string | null;
  readonly subtaskId: string | null;
  readonly lastToolCategory: string | null;
  readonly lastToolTarget: string | null;
}

export interface InboxModelInput {
  readonly now: string;
  readonly workspaces: readonly { readonly id: string; readonly name: string; readonly kind: string }[];
  /** 工作区仓库根（用于把绝对路径还原为仓库相对路径；没有就不下结论）。 */
  readonly repoPathByWorkspaceId?: Readonly<Record<string, string | null>>;
  readonly channels: readonly Channel[];
  readonly plans: readonly ExecutionPlan[];
  readonly planDetails: Readonly<Record<string, PlanDetailResponse>>;
  readonly reviewByPlanId: Readonly<Record<string, PlanReviewStateResponse>>;
  readonly diffFilesByPlanId: Readonly<Record<string, readonly DiffFileEntry[]>>;
  /** 全状态权限请求（用于「本次共叫你 N 次」的真实计数；只有 pending 上卡）。 */
  readonly permissions: readonly PermissionRequestRecord[];
  readonly rosterAgents: readonly RosterAgent[];
  readonly activeRuns: readonly ActiveRunFact[];
  /** 「稍后 / 知道了」忽略的卡 id。 */
  readonly dismissed: readonly string[];
  /**
   * M5 ⑥（07 §6/§13 前提已被 pi-RPC 推翻）：各引擎是否**能挂起等你裁决**
   * （doctor `capabilities.interactiveApproval`）。
   * 「越界已放行」只有在**确知**该引擎不能挂起时才上屏；未知或能挂起 → 不上屏（不说假话）。
   */
  readonly interactiveApprovalByAdapter?: Readonly<Record<string, boolean>>;
}

interface InboxCardBase {
  readonly id: string;
  readonly kind: InboxKind;
  readonly blocking: boolean;
  readonly createdAt: string;
  readonly workspaceId: string | null;
  readonly channelId: string | null;
  readonly planId: string | null;
  readonly subtaskId: string | null;
  readonly agentLabel: string | null;
  readonly threadTitle: string | null;
}

export interface PermissionInboxCard extends InboxCardBase {
  readonly kind: 'permission';
  readonly requestId: string;
  readonly what: string;
  readonly toolName: string;
  readonly categoryLabel: string;
  readonly command: string | null;
  readonly targetPaths: readonly string[];
  readonly allowPaths: readonly string[] | null;
  /** 仅在可计算时非 null；不可计算就不写原因行（历史字段，供模型测试兼容）。 */
  readonly blockedReason: string | null;
  /** 已知请求方或工作区的信任档位事实说明（未知则为 null，不猜测）。 */
  readonly trustModeLabel?: string | null;
  readonly impact: string;
  readonly planTitle?: string | null;
  readonly planStatusWord: string | null;
}

export interface PlanStepFact {
  readonly subtaskId: string;
  readonly title: string;
  readonly agentLabel: string | null;
  readonly allowPaths: readonly string[];
  readonly verifyCommand: string | null;
}

export interface PlanInboxCard extends InboxCardBase {
  readonly kind: 'plan';
  readonly title: string;
  readonly summary: string;
  readonly autoApprovePlans?: boolean;
  readonly steps: readonly PlanStepFact[];
}

export interface DeliveryInboxCard extends InboxCardBase {
  readonly kind: 'delivery';
  readonly title: string;
  readonly totals: ReviewTotals;
  readonly subtaskDone: number;
  readonly subtaskTotal: number;
  readonly verifyLabel: string;
  readonly verifyFailedCount: number;
  readonly conflictFiles: readonly string[];
  readonly calledCount: number;
  readonly integrationBranch: string;
  /** diff / 审阅态是否已读到（未读到时 UI 显示读取中，不显示 +0 −0）。 */
  readonly evidenceReady: boolean;
}

export interface ConflictInboxCard extends InboxCardBase {
  readonly kind: 'conflict';
  readonly title: string;
  readonly conflictFiles: readonly string[];
  readonly mainAhead: number;
  readonly integrationBranch: string;
}

export interface StalledInboxCard extends InboxCardBase {
  readonly kind: 'stalled';
  readonly runId: string;
  readonly lastOutputAt: string;
  readonly idleMinutes: number;
}

export interface EscapeInboxCard extends InboxCardBase {
  readonly kind: 'escape';
  readonly runId: string;
  readonly adapterLabel?: string | null;
  readonly planTitle: string;
  readonly subtaskTitle: string;
  readonly paths: readonly string[];
}

export type InboxCard =
  | PermissionInboxCard
  | PlanInboxCard
  | DeliveryInboxCard
  | ConflictInboxCard
  | StalledInboxCard
  | EscapeInboxCard;

export interface RunningRow {
  readonly id: string;
  readonly runId: string;
  readonly workspaceId?: string | null;
  readonly channelId: string | null;
  readonly planId: string | null;
  readonly subtaskId: string | null;
  readonly agentLabel: string;
  readonly threadTitle: string;
  /** 进行时一句话：只复述派生到的事实。 */
  readonly verb: string;
  readonly startedAt: string;
  readonly elapsedMs: number;
  readonly stalled: boolean;
  readonly idleMinutes: number;
  /** 同一 run / 频道有待裁决权限：这条命令还在等你放行，尚未开始执行。 */
  readonly awaitingPermission?: boolean;
}

export interface InboxModel {
  readonly cards: readonly InboxCard[];
  readonly blocking: readonly InboxCard[];
  readonly later: readonly InboxCard[];
  readonly running: readonly RunningRow[];
  readonly presenceByChannelId: Readonly<Record<string, PresenceState>>;
  readonly attentionCount: number;
}

export interface BriefLine {
  readonly kind: 'delivered' | 'waiting' | 'stalled';
  readonly text: string;
}

export interface BriefFact {
  readonly awayMinutes: number;
  readonly deliveredCount: number;
  readonly waitingCount: number;
  readonly stalledCount: number;
  readonly lines: readonly BriefLine[];
}

const MINUTE_MS = 60_000;

function toEpoch(iso: string): number {
  const value = Date.parse(iso);
  return Number.isNaN(value) ? 0 : value;
}

export function isTerminalRunStatus(status: string): boolean {
  return TERMINAL_RUN_STATUSES.has(status);
}

/** 「无进展」= 权威最近输出时间已知且已超过阈值；未知一律不判（不猜）。 */
export function isStalled(fact: ActiveRunFact, now: string): boolean {
  if (fact.lastOutputAt === null) {
    return false;
  }
  const idle = toEpoch(now) - toEpoch(fact.lastOutputAt);
  return idle >= STALLED_THRESHOLD_MS;
}

function idleMinutesOf(lastOutputAt: string, now: string): number {
  return Math.max(0, Math.floor((toEpoch(now) - toEpoch(lastOutputAt)) / MINUTE_MS));
}

function toolCategoryVerb(category: string | null): string | null {
  switch (category) {
    case 'read':
      return '读取';
    case 'edit':
      return '编辑';
    case 'write':
      return '写入';
    case 'bash':
    case 'shell':
      return '执行命令';
    case 'search':
      return '搜索';
    case 'mcp':
      return '调用外部工具';
    case 'other':
      return '处理';
    default:
      return null;
  }
}

function normalizeRepoPath(value: string, repoPath: string | null): string | null {
  const trimmed = value.trim();
  if (trimmed.length === 0) {
    return null;
  }
  let candidate = trimmed;
  if (repoPath !== null && repoPath.length > 0) {
    const root = repoPath.replace(/\\/g, '/').replace(/\/+$/, '');
    const normalizedValue = trimmed.replace(/\\/g, '/');
    if (normalizedValue.startsWith(`${root}/`)) {
      candidate = normalizedValue.slice(root.length + 1);
    }
  }
  if (candidate.startsWith('/') || candidate.startsWith('\\') || /^[A-Za-z]:/.test(candidate)) {
    return null; // 绝对路径且无法还原为仓库相对路径 → 不下结论
  }
  const normalized = candidate.replace(/\\/g, '/').replace(/^\.\//, '');
  if (normalized.split('/').some((seg) => seg === '..')) {
    return null;
  }
  return normalized;
}

function allowPatternToRegExp(allowNorm: string): RegExp {
  let out = '^';
  for (let i = 0; i < allowNorm.length; i += 1) {
    const ch = allowNorm[i]!;
    if (ch === '*') {
      if (allowNorm[i + 1] === '*') {
        if (allowNorm[i + 2] === '/') {
          out += '(?:.*/)?';
          i += 2;
        } else if (i > 0 && allowNorm[i - 1] === '/' && i + 2 === allowNorm.length) {
          out = out.slice(0, -1) + '(?:/.*)?';
          i += 1;
        } else {
          out += '.*';
          i += 1;
        }
      } else {
        out += '[^/]*';
      }
    } else if (ch === '?') {
      out += '[^/]';
    } else if (/[.+^${}()|[\]\\]/.test(ch)) {
      out += `\\${ch}`;
    } else {
      out += ch;
    }
  }
  out += '$';
  return new RegExp(out);
}

function pathInsideAllowPaths(target: string, allowPaths: readonly string[], repoPath: string | null): boolean {
  const normalized = normalizeRepoPath(target, repoPath);
  if (normalized === null) {
    return false;
  }
  return allowPaths.some((allow) => {
    const allowNorm = normalizeRepoPath(allow, repoPath);
    if (allowNorm === null) {
      return false;
    }
    if (allowNorm.includes('*') || allowNorm.includes('?')) {
      return allowPatternToRegExp(allowNorm).test(normalized);
    }
    const base = allowNorm.replace(/\/+$/, '');
    if (base.length === 0) {
      return false;
    }
    if (normalized === base) {
      return true;
    }
    return normalized.startsWith(`${base}/`);
  });
}

/** 将后端真实信任档位映射为用户可读事实描述；未知档位返回 null（不猜测）。 */
export function formatTrustModeLabel(mode: string | null | undefined): string | null {
  switch (mode) {
    case 'strict':
      return '严格模式（写入与命令需确认）';
    case 'sandbox_smart':
      return '工作区内放行（越出工作区需确认）';
    case 'full_trust':
    case 'full_auto':
      return '完全信任';
    default:
      return null;
  }
}

export interface PermissionPathCheckFact {
  readonly relation: 'outside_allow_paths' | 'inside_allow_paths' | 'uncomparable';
  readonly summary: string;
}

/**
 * 诚实的路径比对事实（B-06 / A-03）：
 * 仅客观陈述目标路径与子任务允许路径的关系及任务结束后的校验时机，
 * 不把路径差异推断为运行时的「被拦原因」。
 */
export function derivePermissionPathCheck(
  targetPaths: readonly string[],
  allowPaths: readonly string[] | null,
  repoPath: string | null = null,
): PermissionPathCheckFact | null {
  if (allowPaths === null || allowPaths.length === 0) {
    return null;
  }
  if (targetPaths.length === 0) {
    return {
      relation: 'uncomparable',
      summary: '未提供目标路径，不推断触发原因；任务结束后仍会按子任务允许路径复核改动范围。',
    };
  }
  const comparable = targetPaths.map((p) => normalizeRepoPath(p, repoPath));
  if (comparable.some((p) => p === null)) {
    return {
      relation: 'uncomparable',
      summary: '目标路径无法与子任务允许路径直接比对，未推断触发原因；任务结束后会按允许路径复核改动范围。',
    };
  }
  const outsidePaths = targetPaths.filter((p) => !pathInsideAllowPaths(p, allowPaths, repoPath));
  if (outsidePaths.length === targetPaths.length) {
    return {
      relation: 'outside_allow_paths',
      summary:
        '目标路径不在当前子任务允许路径内；是否触发确认取决于执行者信任档位与工作区策略，批准本次请求不会扩大子任务允许路径，任务结束后仍会检查改动范围。',
    };
  }
  if (outsidePaths.length > 0) {
    return {
      relation: 'outside_allow_paths',
      summary: `部分目标路径（${outsidePaths.join('、')}）不在当前子任务允许路径内；是否触发确认取决于执行者信任档位与工作区策略，批准本次请求不会扩大子任务允许路径，任务结束后仍会检查改动范围。`,
    };
  }
  return {
    relation: 'inside_allow_paths',
    summary:
      '目标路径位于当前子任务允许路径内；是否需要确认仍取决于执行者信任档位与工作区策略，任务结束后会复核改动范围。',
  };
}

/** 「为什么被拦」：仅当目标路径可比较且全部在允许路径之外时给出；否则 null（不编造原因）。 */
export function deriveBlockedReason(
  targetPaths: readonly string[],
  allowPaths: readonly string[] | null,
  repoPath: string | null = null,
): string | null {
  if (allowPaths === null || allowPaths.length === 0 || targetPaths.length === 0) {
    return null;
  }
  const comparable = targetPaths.map((p) => normalizeRepoPath(p, repoPath));
  if (comparable.some((p) => p === null)) {
    return null;
  }
  if (targetPaths.some((p) => pathInsideAllowPaths(p, allowPaths, repoPath))) {
    return null;
  }
  return '目标路径不在本子任务的允许路径内';
}

/** 命令里的网络写入落点（只认能验证的命令形状；读不出来就不下结论）。 */
function networkWriteScope(command: string): string | null {
  if (/(^|[\s;&|(])git\s+push\b/.test(command)) {
    return '远程仓库';
  }
  if (/(^|[\s;&|(])(npm|pnpm|yarn)\s+publish\b/.test(command)) {
    return '包注册表';
  }
  return null;
}

/** `git push` 的目标分支；只有一个参数时它其实是远程名，读不出分支就返回 null（不猜）。 */
function gitPushBranch(command: string): string | null {
  const match = /(?:^|[\s;&|(])git\s+push\b([^;&|]*)/.exec(command);
  if (match === null) {
    return null;
  }
  const args = (match[1] ?? '')
    .trim()
    .split(/\s+/)
    .filter((arg) => arg.length > 0 && !arg.startsWith('-'));
  if (args.length < 2) {
    return null;
  }
  const refspec = args[1]!;
  const target = refspec.includes(':') ? refspec.slice(refspec.indexOf(':') + 1) : refspec;
  const clean = target.replace(/^refs\/heads\//, '').trim();
  return clean.length > 0 ? clean : null;
}

function isDestructiveDelete(command: string): boolean {
  return (
    /(^|[\s;&|(])(sudo\s+)?rm\s+\S/.test(command) ||
    /\bRemove-Item\b/i.test(command) ||
    /(^|[\s;&|(])del\s+\/[a-z]/i.test(command)
  );
}

/** 命令里能判定为「工作区外」的绝对路径；没有仓库根就无法判断，一律不列（不编造）。 */
function outsideWorkspaceTokens(command: string, repoPath: string | null): readonly string[] {
  if (repoPath === null || repoPath.trim().length === 0) {
    return [];
  }
  const root = repoPath.replace(/\\/g, '/').replace(/\/+$/, '');
  const found: string[] = [];
  for (const raw of command.split(/\s+/)) {
    const token = raw.replace(/^['"]|['"]$/g, '');
    if (!/^(\/|[A-Za-z]:[\\/])/.test(token)) {
      continue;
    }
    const normalized = token.replace(/\\/g, '/');
    if (normalized === root || normalized.startsWith(`${root}/`)) {
      continue;
    }
    if (!found.includes(token)) {
      found.push(token);
    }
  }
  return found;
}

/**
 * 「影响范围」只说范围事实（目标路径 / 网络写入 / 工作区外），绝不重复命令本身——
 * 命令已经在卡片的命令块里出现过一次。
 */
export function derivePermissionImpact(args: {
  readonly targetPaths: readonly string[];
  readonly command: string | null;
  readonly repoPath: string | null;
}): string {
  const parts: string[] = [];
  if (args.targetPaths.length > 0) {
    parts.push(`目标路径：${args.targetPaths.join('、')}`);
  }
  const command = args.command ?? '';
  const networkScope = networkWriteScope(command);
  if (networkScope !== null) {
    parts.push(`网络写入：${networkScope}`);
  }
  const outside = outsideWorkspaceTokens(command, args.repoPath);
  if (outside.length > 0) {
    parts.push(`工作区外：${outside.join('、')}`);
  }
  return parts.length > 0 ? parts.join('；') : '未提供可核对的影响范围';
}

/**
 * `blockedReason` 不可计算时的兜底「拦截原因」：只按能验证的类别给原因，
 * 不编造具体路径；什么都不确定时只说「越出当前子任务的允许范围」。
 */
export function deriveBlockedReasonFallback(args: {
  readonly command: string | null;
  readonly repoPath: string | null;
}): string {
  const command = args.command ?? '';
  const networkScope = networkWriteScope(command);
  if (networkScope === '远程仓库') {
    return '推送需要网络写入权限';
  }
  if (networkScope === '包注册表') {
    return '发布需要网络写入权限';
  }
  if (outsideWorkspaceTokens(command, args.repoPath).length > 0) {
    return '该命令会改动工作区外的路径';
  }
  return '该操作越出当前子任务的允许范围';
}

/** 允许这条命令的后果（方案 A：命令 + 范围 + 后果）；只按能验证的命令形状派生。 */
export function derivePermissionConsequence(args: { readonly command: string | null }): string {
  const command = args.command ?? '';
  if (/(?:^|[\s;&|(])git\s+push\b/.test(command)) {
    const branch = gitPushBranch(command);
    return branch !== null
      ? `将更新远程 ${branch}，推送后无法撤回。`
      : '将更新远程仓库，推送后无法撤回。';
  }
  if (networkWriteScope(command) !== null) {
    return '将发布到包注册表，发布后无法撤回。';
  }
  if (isDestructiveDelete(command)) {
    return '删除后无法恢复。';
  }
  return '执行后无法自动撤销。';
}

/** 请求描述是否只是把命令原样重复了一遍（如 `Execute Bash: <command>`）。 */
const RAW_TOOL_PREFIX = /^(?:execute\s+)?[A-Za-z][A-Za-z0-9 ._-]{0,23}:\s*/i;

export function permissionWhatRepeatsCommand(what: string, command: string | null): boolean {
  if (command === null) {
    return false;
  }
  const cleanCommand = command.trim();
  const cleanWhat = what.trim();
  if (cleanCommand.length === 0 || cleanWhat.length === 0) {
    return false;
  }
  if (cleanWhat === cleanCommand) {
    return true;
  }
  return cleanWhat.replace(RAW_TOOL_PREFIX, '').trim() === cleanCommand;
}

/** 把命令读成一句人话（只覆盖能验证形状的命令；读不出来返回 null，交给调用方兜底）。 */
export function describePermissionCommand(command: string | null): string | null {
  if (command === null) {
    return null;
  }
  const clean = command.trim();
  if (clean.length === 0) {
    return null;
  }
  if (/(?:^|[\s;&|(])git\s+push\b/.test(clean)) {
    const branch = gitPushBranch(clean);
    const verb = /(--force\b|(?:^|\s)-f(?:\s|$))/.test(clean) ? '强制推送' : '推送';
    return branch !== null ? `${verb}到 ${branch} 分支` : `${verb}到远程仓库`;
  }
  if (networkWriteScope(clean) !== null) {
    return '发布到包注册表';
  }
  if (isDestructiveDelete(clean)) {
    const target = clean
      .split(/\s+/)
      .find((token) => token.length > 0 && !token.startsWith('-') && !/^(sudo|rm|remove-item|del)$/i.test(token));
    return target !== undefined ? `删除 ${target}` : '删除文件';
  }
  return null;
}

function agentLabelOfSubtask(
  subtask: Subtask,
  rosterById: ReadonlyMap<string, RosterAgent>,
): string | null {
  if (subtask.assigneeRosterId !== null) {
    return rosterById.get(subtask.assigneeRosterId)?.displayName ?? null;
  }
  return subtask.ephemeralSpec?.displayName ?? null;
}

function channelAgentLabel(
  channel: Channel | undefined,
  rosterById: ReadonlyMap<string, RosterAgent>,
): string | null {
  if (channel === undefined) {
    return null;
  }
  const agentId =
    channel.type === 'planner'
      ? (channel.plannerAgentId ?? channel.defaultRoleId)
      : channel.defaultRoleId;
  return agentId !== null ? (rosterById.get(agentId)?.displayName ?? null) : null;
}

function compareCards(a: InboxCard, b: InboxCard): number {
  const orderA = INBOX_KIND_SPECS[a.kind].order;
  const orderB = INBOX_KIND_SPECS[b.kind].order;
  if (orderA !== orderB) {
    return orderA - orderB;
  }
  const timeDiff = toEpoch(a.createdAt) - toEpoch(b.createdAt);
  if (timeDiff !== 0) {
    return timeDiff;
  }
  return a.id.localeCompare(b.id);
}

export function deriveInbox(input: InboxModelInput): InboxModel {
  const channelsById = new Map(input.channels.map((c) => [c.id, c]));
  const plansById = new Map(input.plans.map((p) => [p.id, p]));
  const rosterById = new Map(input.rosterAgents.map((a) => [a.id, a]));

  const subtaskById = new Map<string, { subtask: Subtask; plan: ExecutionPlan }>();
  for (const detail of Object.values(input.planDetails)) {
    const subtasks = Array.isArray(detail?.subtasks) ? detail.subtasks : [];
    for (const subtask of subtasks) {
      subtaskById.set(subtask.id, { subtask, plan: detail.plan });
    }
  }

  const cards: InboxCard[] = [];

  // ── 权限卡（pending；已解决的不上卡） ────────────────────────────────
  for (const perm of input.permissions) {
    if (perm.status !== 'pending') {
      continue;
    }
    const rawLinked =
      perm.subtaskId !== null && perm.subtaskId !== undefined
        ? subtaskById.get(perm.subtaskId)
        : undefined;
    const permChannelId = perm.channelId ?? null;
    const permWorkspaceId = perm.workspaceId ?? null;
    const channel = permChannelId !== null ? channelsById.get(permChannelId) : undefined;
    const linked =
      rawLinked !== undefined &&
      (permWorkspaceId === null || rawLinked.plan.workspaceId === permWorkspaceId) &&
      (permChannelId === null ||
        (channel !== undefined &&
          channel.type === 'planner' &&
          channel.id === permChannelId &&
          rawLinked.plan.plannerChannelId === channel.id &&
          rawLinked.plan.workspaceId === channel.workspaceId &&
          (permWorkspaceId === null || channel.workspaceId === permWorkspaceId)))
        ? rawLinked
        : undefined;
    const fallbackCandidate =
      channel !== undefined && channel.type === 'planner' && channel.activePlanId !== null
        ? plansById.get(channel.activePlanId)
        : undefined;
    const fallbackPlan =
      fallbackCandidate !== undefined &&
      channel !== undefined &&
      fallbackCandidate.workspaceId === channel.workspaceId &&
      fallbackCandidate.plannerChannelId === channel.id &&
      (perm.workspaceId === null ||
        perm.workspaceId === undefined ||
        fallbackCandidate.workspaceId === perm.workspaceId)
        ? fallbackCandidate
        : undefined;
    const plan = linked?.plan ?? fallbackPlan;
    const allowPaths = linked !== undefined ? linked.subtask.allowPaths : null;
    const targetPaths = perm.targetPaths ?? [];
    const workspaceIdForPath = perm.workspaceId ?? plan?.workspaceId ?? null;
    const repoPath =
      workspaceIdForPath !== null ? (input.repoPathByWorkspaceId?.[workspaceIdForPath] ?? null) : null;
    const blockedReason = deriveBlockedReason(targetPaths, allowPaths, repoPath);
    const impact = derivePermissionImpact({
      targetPaths,
      command: perm.command ?? null,
      repoPath,
    });
    const linkedAgent =
      perm.agentId !== null && perm.agentId !== undefined ? rosterById.get(perm.agentId) : undefined;
    cards.push({
      id: `permission:${perm.requestId}`,
      kind: 'permission',
      blocking: INBOX_KIND_SPECS.permission.blocking,
      createdAt: perm.createdAt,
      workspaceId: perm.workspaceId ?? plan?.workspaceId ?? null,
      channelId: perm.channelId ?? plan?.plannerChannelId ?? null,
      planId: plan?.id ?? null,
      subtaskId: perm.subtaskId ?? null,
      agentLabel: linkedAgent?.displayName ?? null,
      threadTitle: channel?.title ?? null,
      requestId: perm.requestId,
      what: perm.description,
      toolName: perm.toolName,
      categoryLabel: permissionCategoryLabel(perm.category),
      command: perm.command ?? null,
      targetPaths,
      allowPaths,
      blockedReason,
      trustModeLabel: formatTrustModeLabel(linkedAgent?.defaultTrustMode),
      impact,
      planTitle: plan?.title ?? null,
      planStatusWord: plan !== undefined ? planStatusWord(plan.status) : null,
    });
  }

  // ── 计划 / 交付 / 冲突卡 ───────────────────────────────────────────
  for (const plan of input.plans) {
    const detail = input.planDetails[plan.id];
    const channel = channelsById.get(plan.plannerChannelId);
    const subtasks = Array.isArray(detail?.subtasks) ? detail.subtasks : [];
    const runs = Array.isArray(detail?.runs) ? detail.runs : [];
    const base = {
      createdAt: plan.createdAt,
      workspaceId: plan.workspaceId,
      channelId: plan.plannerChannelId,
      planId: plan.id,
      subtaskId: null,
      agentLabel: channelAgentLabel(channel, rosterById),
      threadTitle: channel?.title ?? null,
    };

    if (plan.status === 'awaiting_approval') {
      cards.push({
        ...base,
        id: `plan:${plan.id}`,
        kind: 'plan',
        blocking: INBOX_KIND_SPECS.plan.blocking,
        title: plan.title,
        summary: plan.summary,
        autoApprovePlans: channel?.autoApprovePlans ?? false,
        steps: subtasks.map((st) => ({
          subtaskId: st.id,
          title: st.title,
          agentLabel: agentLabelOfSubtask(st, rosterById),
          allowPaths: st.allowPaths,
          verifyCommand: st.verifyCommand,
        })),
      });
      continue;
    }

    if (plan.status !== 'ready_to_merge') {
      continue;
    }

    const review = input.reviewByPlanId[plan.id];
    const diffFiles = input.diffFilesByPlanId[plan.id];
    const decisions: Record<string, 'accepted' | 'rejected'> = {};
    for (const d of review?.decisions ?? []) {
      decisions[d.hunkKey] = d.decision;
    }
    const totals = computeReviewTotals(diffFiles ?? [], decisions);
    const verifyFailedCount = countVerifyFailures(subtasks, runs);
    const subtaskDone = subtasks.filter((s) => s.status === 'merged').length;
    const verifyLabel = verifySummaryLabel(subtasks, runs);
    const conflictFiles = review?.mergeReadiness?.conflictFiles ?? [];
    const subtaskIds = new Set(subtasks.map((s) => s.id));
    const permissionCalls = input.permissions.filter(
      (p) => p.subtaskId !== null && p.subtaskId !== undefined && subtaskIds.has(p.subtaskId),
    ).length;
    const calledCount = (plan.approvedAt !== null ? 1 : 0) + permissionCalls + 1;
    const integrationBranch = plan.integrationBranch ?? `integration/${plan.id}`;

    cards.push({
      ...base,
      createdAt: plan.updatedAt,
      id: `delivery:${plan.id}`,
      kind: 'delivery',
      blocking: INBOX_KIND_SPECS.delivery.blocking,
      title: plan.title,
      totals,
      subtaskDone,
      subtaskTotal: subtasks.length,
      verifyLabel,
      verifyFailedCount,
      conflictFiles,
      calledCount,
      integrationBranch,
      evidenceReady: diffFiles !== undefined && review !== undefined,
    });

    const readiness = review?.mergeReadiness;
    if (readiness !== null && readiness !== undefined && readiness.conflictCheckSupported && readiness.conflictFiles.length > 0) {
      cards.push({
        ...base,
        createdAt: readiness.checkedAt,
        id: `conflict:${plan.id}`,
        kind: 'conflict',
        blocking: INBOX_KIND_SPECS.conflict.blocking,
        title: plan.title,
        conflictFiles: readiness.conflictFiles,
        mainAhead: readiness.mainAhead,
        integrationBranch,
      });
    }
  }

  // ── 无进展卡 + 「正在跑」单行条（同一份活跃 run 事实） ────────────────
  const pendingPermissions = input.permissions.filter((p) => p.status === 'pending');
  const running: RunningRow[] = [];
  for (const fact of input.activeRuns) {
    if (isTerminalRunStatus(fact.status)) {
      continue;
    }
    const channel = fact.channelId !== null ? channelsById.get(fact.channelId) : undefined;
    const linked = fact.subtaskId !== null ? subtaskById.get(fact.subtaskId) : undefined;
    // 身份只说能验证的：子任务负责人 > （无子任务的频道回合）频道智能体 > 引擎名。
    // 子任务已知但详情未读到时，不得把执行者写成规划者。
    const agentLabel =
      (linked !== undefined ? agentLabelOfSubtask(linked.subtask, rosterById) : null) ??
      (fact.subtaskId === null ? channelAgentLabel(channel, rosterById) : null) ??
      (fact.adapterId !== null ? adapterDisplayName(fact.adapterId) : null) ??
      '未指派智能体';
    const threadTitle = channel?.title ?? '未知线程';
    const stalled = isStalled(fact, input.now);
    const idleMinutes = fact.lastOutputAt !== null ? idleMinutesOf(fact.lastOutputAt, input.now) : 0;
    const verbPrefix = toolCategoryVerb(fact.lastToolCategory);
    // 同一 run / 同一频道已有待裁决权限时，这条命令还没开始跑：不得说「正在执行」。
    const awaitingPermission =
      pendingPermissions.find((p) => p.runId === fact.runId) ??
      (fact.channelId !== null
        ? pendingPermissions.find((p) => (p.channelId ?? null) === fact.channelId)
        : undefined);
    const awaitingLabel =
      awaitingPermission === undefined
        ? null
        : awaitingPermission.command !== undefined &&
            awaitingPermission.command !== null &&
            awaitingPermission.command.trim().length > 0
          ? awaitingPermission.command
          : awaitingPermission.toolName;
    const verb =
      awaitingLabel !== null
        ? `等待授权：${awaitingLabel}`
        : stalled
          ? `已 ${idleMinutes} 分钟没有输出`
          : verbPrefix !== null
            ? `正在${verbPrefix}${fact.lastToolTarget !== null && fact.lastToolTarget.length > 0 ? ` ${fact.lastToolTarget}` : ''}`
            : '正在启动回合';

    running.push({
      id: `run:${fact.runId}`,
      runId: fact.runId,
      workspaceId: linked?.plan.workspaceId ?? channel?.workspaceId ?? null,
      channelId: fact.channelId,
      planId: fact.planId ?? linked?.plan.id ?? null,
      subtaskId: fact.subtaskId,
      agentLabel,
      threadTitle,
      verb,
      startedAt: fact.startedAt,
      elapsedMs: Math.max(0, toEpoch(input.now) - toEpoch(fact.startedAt)),
      stalled,
      idleMinutes,
      awaitingPermission: awaitingPermission !== undefined,
    });

    if (stalled && fact.lastOutputAt !== null) {
      cards.push({
        id: `stalled:${fact.runId}`,
        kind: 'stalled',
        blocking: INBOX_KIND_SPECS.stalled.blocking,
        createdAt: fact.lastOutputAt,
        workspaceId: linked?.plan.workspaceId ?? channel?.workspaceId ?? null,
        channelId: fact.channelId,
        planId: fact.planId ?? linked?.plan.id ?? null,
        subtaskId: fact.subtaskId,
        agentLabel,
        threadTitle,
        runId: fact.runId,
        lastOutputAt: fact.lastOutputAt,
        idleMinutes,
      });
    }
  }

  // ── 越界已放行卡（只对 pi；且只在该 run 仍是最新一次、子任务仍为失败时说真话） ───────
  for (const detail of Object.values(input.planDetails)) {
    const detailRuns = Array.isArray(detail?.runs) ? detail.runs : [];
    const detailSubtasks = Array.isArray(detail?.subtasks) ? detail.subtasks : [];
    for (const run of detailRuns) {
      if (run.adapterId !== 'pi' || run.outOfScopePaths.length === 0) {
        continue;
      }
      // 只有确知「该引擎不能挂起」才说「已放行」；doctor 未加载 / 引擎能挂起 → 不上屏。
      if (input.interactiveApprovalByAdapter?.[run.adapterId] !== false) {
        continue;
      }
      const subtask = detailSubtasks.find((s) => s.id === run.subtaskId);
      if (subtask === undefined) {
        continue;
      }
      // 续跑 / 换人成功后旧 run 仍在 runs 里：不再声称「已判失败 / 未合入」。
      const latestRun = getLatestSubtaskRun(detailRuns, run.subtaskId);
      if (latestRun?.id !== run.id || subtask.status !== 'failed') {
        continue;
      }
      const channel = channelsById.get(detail.plan.plannerChannelId);
      cards.push({
        id: `escape:${run.id}`,
        kind: 'escape',
        blocking: INBOX_KIND_SPECS.escape.blocking,
        createdAt: run.finishedAt ?? run.startedAt,
        workspaceId: detail.plan.workspaceId,
        channelId: detail.plan.plannerChannelId,
        planId: detail.plan.id,
        subtaskId: run.subtaskId,
        agentLabel: subtask !== undefined ? agentLabelOfSubtask(subtask, rosterById) : null,
        threadTitle: channel?.title ?? null,
        runId: run.id,
        adapterLabel: adapterDisplayName(run.adapterId),
        planTitle: detail.plan.title,
        subtaskTitle: subtask.title,
        paths: run.outOfScopePaths,
      });
    }
  }

  const dismissed = new Set(input.dismissed);
  const visible = cards.filter((c) => !dismissed.has(c.id)).sort(compareCards);
  const blocking = visible.filter((c) => c.blocking);
  const later = visible.filter((c) => !c.blocking);

  const presenceByChannelId: Record<string, PresenceState> = {};
  for (const channel of input.channels) {
    const needsYou = blocking.some((c) => c.channelId === channel.id);
    const isRunning = running.some((r) => r.channelId === channel.id);
    presenceByChannelId[channel.id] = needsYou ? 'attend' : isRunning ? 'run' : 'done';
  }

  return {
    cards: visible,
    blocking,
    later,
    running,
    presenceByChannelId,
    attentionCount: blocking.length,
  };
}

/** 简报：离开 ≥30 分钟且期间确有产出（真实时间戳）才出现；只说能验证的事实。 */
export function deriveBrief(args: {
  readonly now: string;
  readonly awaySince: string;
  readonly model: InboxModel;
}): BriefFact | null {
  const awayMs = toEpoch(args.now) - toEpoch(args.awaySince);
  if (awayMs < 30 * MINUTE_MS) {
    return null;
  }
  const awaySinceEpoch = toEpoch(args.awaySince);
  const produced =
    args.model.cards.some((c) => toEpoch(c.createdAt) >= awaySinceEpoch) ||
    args.model.running.some((r) => toEpoch(r.startedAt) >= awaySinceEpoch);
  if (!produced) {
    return null;
  }
  const deliveredCount = args.model.cards.filter(
    (c) => c.kind === 'delivery' && toEpoch(c.createdAt) >= awaySinceEpoch,
  ).length;
  const waitingCount = args.model.blocking.length;
  const stalledCount = args.model.cards.filter((c) => c.kind === 'stalled').length;

  const lines: BriefLine[] = [];
  if (deliveredCount > 0) {
    lines.push({ kind: 'delivered', text: `你离开期间有 ${deliveredCount} 个交付待你验收` });
  }
  if (waitingCount > 0) {
    lines.push({ kind: 'waiting', text: `${waitingCount} 件事在等你` });
  }
  if (stalledCount > 0) {
    lines.push({ kind: 'stalled', text: `${stalledCount} 个 agent 无进展` });
  }

  return {
    awayMinutes: Math.floor(awayMs / MINUTE_MS),
    deliveredCount,
    waitingCount,
    stalledCount,
    lines,
  };
}
