// M2 收件箱与在场 · 数据层（07 §4 S1 / §2 落地页规则 / §5.2 在场三态）。
// 只做三件事：① 跨工作区拉真实状态；② 用纯函数 inbox-model 推导卡 / 排序 / 在场；③ 提供就地完成的真实动作。
// 不缓存假数据、不引入可调阈值开关；「无进展」只用权威 run 详情里的真实事件时间推导。
import type {
  AdapterId,
  Channel,
  DiffFileEntry,
  ExecutionPlan,
  PermissionDecision,
  PermissionRequestRecord,
  PlanDetailResponse,
  PlanReviewStateResponse,
  RosterAgent,
  WorkspaceKind,
} from '@agent-delegate/shared';
import { parsePlanDiffToScopedDiff } from '@agent-delegate/shared';
import { create } from 'zustand';
import { ApiClient, ApiClientError } from '../lib/api-client.js';
import type { ApprovePlanOutcome } from './types.js';
import {
  deriveBrief,
  deriveInbox,
  isTerminalRunStatus,
  type ActiveRunFact,
  type BriefFact,
  type ConflictInboxCard,
  type DeliveryInboxCard,
  type InboxCard,
  type InboxModel,
  type PlanInboxCard,
} from '../lib/inbox-model.js';
import { getSharedApiClient, registerDomainEventListener, useAppStore } from './app-store.js';
import { useChatStore } from './chat-store.js';
import { usePlanStore } from './plan-store.js';
import { useReviewStore } from './review-store.js';

const EVENTS_TAIL_WINDOW = 5000;
const MAX_RUN_PROBES = 12;
const REFRESH_DEBOUNCE_MS = 1200;
const EMPTY_DIFF_RETRY_ATTEMPTS = 5;
const EMPTY_DIFF_RETRY_MS = 400;
const LAST_ACTIVE_KEY = 'ad:last-active-at';
const DISMISSED_KEY = 'ad:inbox-dismissed';
const AWAY_MINUTES_FOR_LANDING = 30;

/** 高频流式事件不触发整表刷新（进行时一句话由 tool_call_started/finished 与 30s tick 推进）。 */
const NON_REFRESH_EVENT_TYPES: ReadonlySet<string> = new Set([
  'agent.text_delta',
  'agent.thinking_delta',
  'agent.tool_call_updated',
  'agent.usage_updated',
  'subtask_run.output',
]);

const DETAIL_WORTHY_STATUSES: ReadonlySet<string> = new Set([
  'awaiting_approval',
  'running',
  'paused',
  'ready_to_merge',
  'failed',
]);

interface RawInputs {
  readonly now: string;
  readonly workspaces: readonly { readonly id: string; readonly name: string; readonly kind: string }[];
  readonly repoPathByWorkspaceId: Readonly<Record<string, string | null>>;
  readonly channels: readonly Channel[];
  readonly plans: readonly ExecutionPlan[];
  readonly planDetails: Readonly<Record<string, PlanDetailResponse>>;
  readonly reviewByPlanId: Readonly<Record<string, PlanReviewStateResponse>>;
  readonly diffFilesByPlanId: Readonly<Record<string, readonly DiffFileEntry[]>>;
  readonly permissions: readonly PermissionRequestRecord[];
  readonly rosterAgents: readonly RosterAgent[];
  readonly activeRuns: readonly ActiveRunFact[];
}

const EMPTY_MODEL: InboxModel = {
  cards: [],
  blocking: [],
  later: [],
  running: [],
  presenceByChannelId: {},
  attentionCount: 0,
};

function readStorage(key: string): string | null {
  try {
    return globalThis.localStorage?.getItem(key) ?? null;
  } catch {
    return null;
  }
}

function writeStorage(key: string, value: string): void {
  try {
    globalThis.localStorage?.setItem(key, value);
  } catch {
    // 存储不可用（隐私模式等）时退化为会话内状态，不影响功能。
  }
}

function readDismissed(): string[] {
  const raw = readStorage(DISMISSED_KEY);
  if (raw === null) {
    return [];
  }
  try {
    const parsed: unknown = JSON.parse(raw);
    return Array.isArray(parsed) ? parsed.filter((v): v is string => typeof v === 'string') : [];
  } catch {
    return [];
  }
}

function truncateOneLine(value: string): string {
  const oneLine = value.replace(/\s+/g, ' ').trim();
  return oneLine.length > 80 ? `${oneLine.slice(0, 79)}…` : oneLine;
}

/** 只从工具输入里取可辨认的目标（路径 / 命令）；取不到就不说，不猜。 */
function extractToolTarget(input: unknown): string | null {
  if (typeof input !== 'object' || input === null) {
    return null;
  }
  const record = input as Record<string, unknown>;
  for (const key of ['file_path', 'filePath', 'path', 'target_file', 'targetFile', 'notebook_path', 'notebookPath']) {
    const value = record[key];
    if (typeof value === 'string' && value.trim().length > 0) {
      return truncateOneLine(value);
    }
  }
  const command = record['command'];
  if (typeof command === 'string' && command.trim().length > 0) {
    return truncateOneLine(command);
  }
  return null;
}

interface RunCandidate {
  started: boolean;
  terminal: boolean;
  channelId: string | null;
  planId: string | null;
  subtaskId: string | null;
}

async function loadActiveRunFacts(api: ApiClient): Promise<ActiveRunFact[]> {
  const status = await api.getRuntimeStatus();
  const afterSeq = Math.max(0, status.latestSeqId - EVENTS_TAIL_WINDOW);
  const page = await api.getEvents({ after_seq: afterSeq, limit: EVENTS_TAIL_WINDOW });

  const candidates = new Map<string, RunCandidate>();
  for (const ev of page.events) {
    const runId = ev.run_id;
    if (runId === null || runId.length === 0) {
      continue;
    }
    let entry = candidates.get(runId);
    if (entry === undefined) {
      entry = { started: false, terminal: false, channelId: ev.channel_id, planId: null, subtaskId: null };
      candidates.set(runId, entry);
    }
    if (ev.channel_id !== null) {
      entry.channelId = ev.channel_id;
    }
    if (ev.event_type === 'agent.turn_started') {
      entry.started = true;
    }
    if (ev.event_type === 'agent.turn_completed' || ev.event_type === 'agent.turn_failed') {
      entry.terminal = true;
    }
    if (ev.event_type === 'subtask_run.output' && typeof ev.payload === 'object' && ev.payload !== null) {
      const payload = ev.payload as Record<string, unknown>;
      if (typeof payload['planId'] === 'string') {
        entry.planId = payload['planId'];
      }
      if (typeof payload['subtaskId'] === 'string') {
        entry.subtaskId = payload['subtaskId'];
      }
    }
  }

  const pending = [...candidates.entries()]
    .filter(([, entry]) => entry.started && !entry.terminal)
    .slice(-MAX_RUN_PROBES);

  const facts = await Promise.all(
    pending.map(async ([runId, entry]): Promise<ActiveRunFact | null> => {
      try {
        const detail = await api.getDriverRun(runId);
        if (isTerminalRunStatus(detail.status)) {
          return null;
        }
        let lastOutputAt = detail.startedAt;
        let lastToolCategory: string | null = null;
        let lastToolTarget: string | null = null;
        for (const ev of detail.events) {
          if (ev.timestamp > lastOutputAt) {
            lastOutputAt = ev.timestamp;
          }
          if (ev.type === 'tool_call_started') {
            lastToolCategory = ev.category;
            lastToolTarget = extractToolTarget(ev.input);
          }
        }
        return {
          runId,
          channelId: entry.channelId,
          adapterId: detail.adapterId,
          status: detail.status,
          startedAt: detail.startedAt,
          lastOutputAt,
          planId: entry.planId,
          subtaskId: entry.subtaskId,
          lastToolCategory,
          lastToolTarget,
        };
      } catch {
        return null; // 拿不到权威状态就不显示这条 run（不猜）
      }
    }),
  );

  return facts.filter((f): f is ActiveRunFact => f !== null);
}

interface LoadRawInputsResult {
  readonly raw: RawInputs;
  readonly partialError: string | null;
}

async function loadRawInputs(
  api: ApiClient,
  previous: RawInputs | null,
): Promise<LoadRawInputsResult> {
  const app = useAppStore.getState();
  const workspaces = app.workspaces;

  let firstCoreError: unknown = null;
  let coreSuccessCount = 0;
  let coreFailureCount = 0;

  const [channelsPerWs, plansPerWs, permissions] = await Promise.all([
    Promise.all(
      workspaces.map((ws) =>
        api
          .listChannels(ws.id)
          .then((r) => {
            coreSuccessCount += 1;
            return r.channels;
          })
          .catch((err) => {
            coreFailureCount += 1;
            firstCoreError ??= err;
            return previous !== null
              ? previous.channels.filter((c) => c.workspaceId === ws.id)
              : ([] as Channel[]);
          }),
      ),
    ),
    Promise.all(
      workspaces.map((ws) =>
        api
          .listPlans(ws.id)
          .then((r) => {
            coreSuccessCount += 1;
            return r.plans;
          })
          .catch((err) => {
            coreFailureCount += 1;
            firstCoreError ??= err;
            return previous !== null
              ? previous.plans.filter((p) => p.workspaceId === ws.id)
              : ([] as ExecutionPlan[]);
          }),
      ),
    ),
    api
      .listPermissions()
      .then((r) => {
        coreSuccessCount += 1;
        return r.requests;
      })
      .catch((err) => {
        coreFailureCount += 1;
        firstCoreError ??= err;
        return previous !== null ? [...previous.permissions] : ([] as PermissionRequestRecord[]);
      }),
  ]);

  if (coreSuccessCount === 0 && firstCoreError !== null) {
    throw firstCoreError;
  }

  const partialError =
    coreFailureCount > 0 && firstCoreError !== null
      ? `部分待办数据刷新失败（已保留上次已知状态）：${firstCoreError instanceof Error ? firstCoreError.message : String(firstCoreError)}`
      : null;

  const channels = channelsPerWs.flat();
  const plans = plansPerWs.flat();
  const workspaceKindById = new Map(workspaces.map((ws) => [ws.id, ws.kind]));

  const detailPlans = plans.filter((p) => DETAIL_WORTHY_STATUSES.has(p.status));
  const planDetails: Record<string, PlanDetailResponse> = {};
  await Promise.all(
    detailPlans.map(async (plan) => {
      try {
        planDetails[plan.id] = await api.getPlan(plan.id);
      } catch {
        // 详情读不到就不推导该计划的子任务事实（不假装）。
      }
    }),
  );

  const reviewByPlanId: Record<string, PlanReviewStateResponse> = {};
  const diffFilesByPlanId: Record<string, readonly DiffFileEntry[]> = {};
  const deliverablePlans = plans.filter((p) => p.status === 'ready_to_merge');
  await Promise.all(
    deliverablePlans.map(async (plan) => {
      const review = await api.getPlanReviewState(plan.id).catch(() => null);
      if (review !== null) {
        reviewByPlanId[plan.id] = review;
      }
      const kind = (workspaceKindById.get(plan.workspaceId) ?? 'git') as WorkspaceKind;
      const loadDiff = async (): Promise<readonly DiffFileEntry[] | null> => {
        const diff = await api.getPlanDiff(plan.id).catch(() => null);
        return diff === null ? null : parsePlanDiffToScopedDiff(plan.workspaceId, kind, 'all_plan', diff).files;
      };
      let files = await loadDiff();
      // M1 复核 P2：待验收计划的集成工作树 HEAD 可能短暂落后 ref（子任务合入用 update-ref），
      // diff 会瞬时为空；收件箱与交付卡同源，必须做同样的有界重试，否则会闪现 +0 −0 假数字。
      for (let attempt = 0; attempt < EMPTY_DIFF_RETRY_ATTEMPTS && (files === null || files.length === 0); attempt += 1) {
        await new Promise((r) => setTimeout(r, EMPTY_DIFF_RETRY_MS));
        files = await loadDiff();
      }
      if (files !== null) {
        diffFilesByPlanId[plan.id] = files;
      }
    }),
  );

  const activeRuns = await loadActiveRunFacts(api).catch(() => [] as ActiveRunFact[]);

  return {
    raw: {
      now: new Date().toISOString(),
      workspaces: workspaces.map((ws) => ({ id: ws.id, name: ws.name, kind: ws.kind })),
      repoPathByWorkspaceId: Object.fromEntries(workspaces.map((ws) => [ws.id, ws.repoPath])),
      channels,
      plans,
      planDetails,
      reviewByPlanId,
      diffFilesByPlanId,
      permissions,
      rosterAgents: app.rosterAgents,
      activeRuns,
    },
    partialError,
  };
}

export interface PermissionLifecycleEntry {
  readonly status: 'pending_submit' | 'resolved' | 'expired';
  readonly decision?: PermissionDecision;
  readonly message?: string;
}

export interface StreamCardTarget {
  readonly cardId: string;
  readonly requestId: string | null;
  readonly channelId: string;
  readonly nonce: number;
}

export interface ResolvedInboxEntry {
  readonly card: InboxCard;
  readonly outcome: string;
  readonly resolvedAt: string;
}

export interface InboxStore {
  readonly model: InboxModel;
  readonly resolvedHistory: readonly ResolvedInboxEntry[];
  readonly loading: boolean;
  readonly error: string | null;
  readonly brief: BriefFact | null;
  readonly dismissed: readonly string[];
  readonly awaySince: string | null;
  /** 记录已关闭简报对应的离开起点，防止同一离开周期刷新后复现（B-11） */
  readonly dismissedBriefAwaySince: string | null;
  readonly lastRefreshedAt: string | null;
  /** 2B-3 全局待办抽屉开关（替代独立整页 InboxView） */
  readonly drawerOpen: boolean;
  /** 聚焦的单条待办 card.id（用于无 channelId、失效说明、stalled/escape 详情） */
  readonly focusedCardId: string | null;
  /** 点选搜索面板/抽屉事项后在中央流精准定位的目标卡片（B-07） */
  readonly targetStreamCard: StreamCardTarget | null;
  /** 按 requestId 跨抽屉、内联和刷新缓存同步的权限状态（B-02） */
  readonly permissionLifecycleById: Readonly<Record<string, PermissionLifecycleEntry>>;
  /** 离开 ≥30 分钟且存在阻塞项时的非抢焦点落地摘要条 */
  readonly awayBannerOpen: boolean;
  /** 真首启（07 §4 S8）：无侧栏 / 无仓库 / 无引擎数。 */
  readonly firstRunActive: boolean;
  enterFirstRun(): void;
  exitFirstRun(): void;
  openTodoDrawer(focusCardId?: string | null): void;
  closeTodoDrawer(): void;
  focusStreamCard(
    target: {
      readonly cardId: string;
      readonly requestId: string | null;
      readonly channelId: string;
    } | null,
  ): void;
  dismissAwayBanner(): void;
  hasKnownChannel(channelId: string): boolean;
  refresh(): Promise<void>;
  /** 时间驱动的重推导（无进展阈值、「正在跑」计时），不重新拉数据。 */
  tick(): void;
  dismiss(cardId: string): void;
  recordResolved(card: InboxCard, outcome: string): void;
  dismissBrief(): void;
  markActive(): void;
  /** 本会话内页面转入隐藏：记录隐藏时刻（离开时长的真实来源之一）。 */
  noteHidden(): void;
  noteReturnFromAway(): void;
  markPermissionExpired(requestId: string, message?: string): void;
  resolvePermission(requestId: string, decision: PermissionDecision): Promise<void>;
  approvePlan(planId: string, baselineMode?: 'clean_head' | 'dirty_snapshot'): Promise<ApprovePlanOutcome>;
  cancelPlan(planId: string): Promise<void>;
  requestPlanAdjust(card: PlanInboxCard): void;
  askAgentResolveConflict(card: ConflictInboxCard): Promise<void>;
  openReview(card: DeliveryInboxCard | ConflictInboxCard): Promise<void>;
  openDropDialog(card: DeliveryInboxCard | ConflictInboxCard): Promise<void>;
  steer(channelId: string, prompt: string): Promise<void>;
  stop(channelId: string): Promise<void>;
  openThread(channelId: string | null, workspaceId?: string | null): void;
  openSubtask(subtaskId: string | null, planId?: string | null): void;
  reset(): void;
}

export function isExpiredOrStaleError(err: unknown): boolean {
  if (err instanceof ApiClientError) {
    if (err.status === 404 || err.status === 409 || err.status === 410) {
      return true;
    }
    const code = err.code?.toUpperCase() ?? '';
    if (
      code.includes('EXPIRED') ||
      code.includes('ALREADY_RESOLVED') ||
      code.includes('NOT_FOUND') ||
      code.includes('STALE')
    ) {
      return true;
    }
  }
  const msg = err instanceof Error ? err.message.toLowerCase() : String(err).toLowerCase();
  return (
    msg.includes('expired') ||
    msg.includes('already resolved') ||
    msg.includes('not found') ||
    msg.includes('已过期') ||
    msg.includes('已处理') ||
    msg.includes('失效')
  );
}

let rawInputs: RawInputs | null = null;
let refreshTimer: ReturnType<typeof setTimeout> | null = null;
let refreshing: Promise<void> | null = null;
let refreshQueued = false;
let landingApplied = false;
let bootAwayEvaluated = false;
let sessionHiddenAt: string | null = null;
let nextStreamCardTargetNonce = 1;

/** 落地页规则（契约 3.6）：有「需要你」且离开 ≥30 分钟 → 自动显示摘要条，不抢正在编辑的焦点。只在首次判定一次。 */
function maybeApplyLanding(
  model: InboxModel,
  awaySince: string | null,
  onTriggerAwayBanner: () => void,
): void {
  if (landingApplied || awaySince === null) {
    return;
  }
  landingApplied = true;
  const awayMs = Date.now() - Date.parse(awaySince);
  if (Number.isNaN(awayMs)) {
    return;
  }
  if (awayMs >= AWAY_MINUTES_FOR_LANDING * 60_000 && model.attentionCount > 0) {
    onTriggerAwayBanner();
  }
}

function filterResolvedPermissions(
  permissions: readonly PermissionRequestRecord[],
  lifecycleById: Readonly<Record<string, PermissionLifecycleEntry>>,
): readonly PermissionRequestRecord[] {
  return permissions.filter((p) => lifecycleById[p.requestId]?.status !== 'resolved');
}

function pruneResolvedPermissionFromModel(model: InboxModel, requestId: string): InboxModel {
  const targetCardId = `permission:${requestId}`;
  if (!model.cards.some((c) => c.id === targetCardId)) {
    return model;
  }
  const cards = model.cards.filter((c) => c.id !== targetCardId);
  const blocking = model.blocking.filter((c) => c.id !== targetCardId);
  const later = model.later.filter((c) => c.id !== targetCardId);
  const presenceByChannelId: Record<string, 'attend' | 'run' | 'done'> = {};
  for (const row of model.running) {
    if (row.channelId !== null) {
      presenceByChannelId[row.channelId] = 'run';
    }
  }
  for (const card of blocking) {
    if (card.channelId !== null) {
      presenceByChannelId[card.channelId] = 'attend';
    }
  }
  return {
    ...model,
    cards,
    blocking,
    later,
    attentionCount: blocking.length,
    presenceByChannelId,
  };
}

function deriveFromRaw(
  raw: RawInputs,
  dismissed: readonly string[],
  lifecycleById: Readonly<Record<string, PermissionLifecycleEntry>> = {},
): InboxModel {
  return deriveInbox({
    now: new Date(Date.now()).toISOString(),
    workspaces: raw.workspaces,
    repoPathByWorkspaceId: raw.repoPathByWorkspaceId,
    channels: raw.channels,
    plans: raw.plans,
    planDetails: raw.planDetails,
    reviewByPlanId: raw.reviewByPlanId,
    diffFilesByPlanId: raw.diffFilesByPlanId,
    permissions: filterResolvedPermissions(raw.permissions, lifecycleById),
    rosterAgents: raw.rosterAgents,
    activeRuns: raw.activeRuns,
    // M5 ⑥：越界已放行只在确知该引擎不能挂起时上屏（doctor 的 capabilities.interactiveApproval）。
    interactiveApprovalByAdapter: Object.fromEntries(
      (useAppStore.getState().doctorReport?.adapters ?? []).map((a) => [
        a.adapterId,
        a.capabilities?.interactiveApproval,
      ]),
    ),
    dismissed,
  });
}

export const useInboxStore = create<InboxStore>()((set, get) => ({
  model: EMPTY_MODEL,
  resolvedHistory: [],
  loading: false,
  error: null,
  brief: null,
  dismissed: readDismissed(),
  awaySince: null,
  dismissedBriefAwaySince: null,
  lastRefreshedAt: null,
  drawerOpen: false,
  focusedCardId: null,
  targetStreamCard: null,
  permissionLifecycleById: {},
  awayBannerOpen: false,
  firstRunActive: false,

  enterFirstRun() {
    set({ firstRunActive: true });
  },

  exitFirstRun() {
    set({ firstRunActive: false });
  },

  openTodoDrawer(focusCardId = null) {
    set({ drawerOpen: true, focusedCardId: focusCardId });
  },

  closeTodoDrawer() {
    set({ drawerOpen: false, focusedCardId: null });
  },

  focusStreamCard(target) {
    if (target === null) {
      set({ targetStreamCard: null });
      return;
    }
    set({
      targetStreamCard: {
        ...target,
        nonce: nextStreamCardTargetNonce++,
      },
    });
  },

  dismissAwayBanner() {
    set({ awayBannerOpen: false });
  },

  hasKnownChannel(channelId) {
    const chat = useChatStore.getState();
    const inChat = Object.values(chat.channelsByWorkspace)
      .flat()
      .some((c) => c.id === channelId);
    if (inChat) {
      return true;
    }
    return rawInputs?.channels.some((c) => c.id === channelId) ?? false;
  },

  async refresh() {
    if (refreshing !== null) {
      refreshQueued = true;
      await refreshing;
      if (refreshQueued) {
        refreshQueued = false;
        await get().refresh();
      }
      return;
    }
    const run = (async () => {
      set({ loading: true, error: null });
      try {
        const { raw, partialError } = await loadRawInputs(getSharedApiClient(), rawInputs);
        const lifecycleById = get().permissionLifecycleById;
        const filteredRaw: RawInputs = {
          ...raw,
          permissions: filterResolvedPermissions(raw.permissions, lifecycleById),
        };
        rawInputs = filteredRaw;
        const dismissed = get().dismissed;
        const model = deriveFromRaw(filteredRaw, dismissed, lifecycleById);
        set({ model, loading: false, error: partialError, lastRefreshedAt: filteredRaw.now });
        const { awaySince, dismissedBriefAwaySince } = get();
        if (awaySince !== null) {
          if (dismissedBriefAwaySince === awaySince) {
            set({ brief: null, awayBannerOpen: false });
          } else {
            const brief = deriveBrief({ now: new Date(Date.now()).toISOString(), awaySince, model });
            set({ brief });
            maybeApplyLanding(model, awaySince, () => set({ awayBannerOpen: true }));
          }
        }
      } catch (err) {
        set({
          loading: false,
          error: err instanceof Error ? err.message : '无法加载待办列表。',
        });
      }
    })();
    refreshing = run;
    try {
      await run;
    } finally {
      refreshing = null;
    }
  },

  tick() {
    const raw = rawInputs;
    if (raw === null) {
      return;
    }
    set({ model: deriveFromRaw(raw, get().dismissed, get().permissionLifecycleById) });
  },

  dismiss(cardId) {
    const existingCard = get().model.cards.find((c) => c.id === cardId);
    const next = [...get().dismissed, cardId];
    writeStorage(DISMISSED_KEY, JSON.stringify(next));
    set((state) => ({
      dismissed: next,
      ...(existingCard !== undefined
        ? {
            resolvedHistory: [
              { card: existingCard, outcome: '已确认忽略', resolvedAt: new Date().toISOString() },
              ...state.resolvedHistory.filter((entry) => entry.card.id !== cardId),
            ].slice(0, 50),
          }
        : {}),
    }));
    const raw = rawInputs;
    if (raw !== null) {
      set({ model: deriveFromRaw(raw, next, get().permissionLifecycleById) });
    }
  },

  recordResolved(card, outcome) {
    set((state) => ({
      resolvedHistory: [
        { card, outcome, resolvedAt: new Date().toISOString() },
        ...state.resolvedHistory.filter((entry) => entry.card.id !== card.id),
      ].slice(0, 50),
    }));
  },

  dismissBrief() {
    set((state) => ({
      brief: null,
      awayBannerOpen: false,
      dismissedBriefAwaySince: state.awaySince ?? '__dismissed__',
    }));
  },

  markActive() {
    writeStorage(LAST_ACTIVE_KEY, new Date(Date.now()).toISOString());
  },

  noteHidden() {
    sessionHiddenAt = new Date(Date.now()).toISOString();
    get().markActive();
  },

  noteReturnFromAway() {
    // 离开时长只取两个真实来源：① 冷启动时持久化的最后活跃时间；② 本会话内的隐藏时刻。
    // 不用「再读一次存储」——markActive 已经把存储刷新成现在，重复调用会把离开时长抹成 0。
    // 没有新信息时保留已有判定（不把已判定的离开时长清空，也不复活已关掉的简报）；
    // 若新一次返回离开不足 30 分钟，必须清空 awaySince，避免后续活跃 30 分钟后误生假简报（B-11）。
    const now = Date.now();
    const prev = get().awaySince;
    let candidateAwaySince: string | null = null;
    let hasNewSource = false;
    if (sessionHiddenAt !== null) {
      bootAwayEvaluated = true;
      candidateAwaySince = sessionHiddenAt;
      hasNewSource = true;
    } else if (!bootAwayEvaluated) {
      bootAwayEvaluated = true;
      const stored = readStorage(LAST_ACTIVE_KEY);
      if (stored !== null && !Number.isNaN(Date.parse(stored)) && Date.parse(stored) < now) {
        candidateAwaySince = stored;
        hasNewSource = true;
      }
    }
    sessionHiddenAt = null;
    if (!hasNewSource) {
      get().markActive();
      return;
    }
    const awayMs = candidateAwaySince !== null ? now - Date.parse(candidateAwaySince) : NaN;
    const qualifiesAsAway = !Number.isNaN(awayMs) && awayMs >= AWAY_MINUTES_FOR_LANDING * 60_000;
    const awaySince = qualifiesAsAway ? candidateAwaySince : null;
    if (awaySince === prev && !qualifiesAsAway) {
      get().markActive();
      return;
    }
    const isNewAwayPeriod = awaySince !== null && awaySince !== get().dismissedBriefAwaySince;
    if (isNewAwayPeriod) {
      landingApplied = false;
    }
    set({
      awaySince,
      ...(isNewAwayPeriod ? { dismissedBriefAwaySince: null } : {}),
      ...(!qualifiesAsAway ? { brief: null, awayBannerOpen: false } : {}),
    });
    get().markActive();
    const raw = rawInputs;
    if (raw !== null) {
      const model = deriveFromRaw(raw, get().dismissed, get().permissionLifecycleById);
      set({ model });
      if (awaySince !== null && get().dismissedBriefAwaySince !== awaySince) {
        set({
          brief: deriveBrief({ now: new Date(now).toISOString(), awaySince, model }),
        });
        maybeApplyLanding(model, awaySince, () => set({ awayBannerOpen: true }));
      } else {
        set({ brief: null, awayBannerOpen: false });
      }
    }
  },

  markPermissionExpired(
    requestId,
    message = '该权限请求已过期或已在其他位置处理，不可重复操作。请刷新同步状态。',
  ) {
    set((state) => {
      const existing = state.permissionLifecycleById[requestId];
      if (existing?.status === 'resolved') {
        return state;
      }
      return {
        permissionLifecycleById: {
          ...state.permissionLifecycleById,
          [requestId]: { status: 'expired', message },
        },
      };
    });
  },

  async resolvePermission(requestId, decision) {
    const existing = get().permissionLifecycleById[requestId];
    if (
      existing?.status === 'pending_submit' ||
      existing?.status === 'resolved' ||
      existing?.status === 'expired'
    ) {
      return;
    }
    set((state) => ({
      permissionLifecycleById: {
        ...state.permissionLifecycleById,
        [requestId]: { status: 'pending_submit', decision },
      },
    }));
    try {
      await useAppStore.getState().resolvePermission(requestId, decision);
    } catch (err) {
      if (isExpiredOrStaleError(err)) {
        set((state) => ({
          permissionLifecycleById: {
            ...state.permissionLifecycleById,
            [requestId]: {
              status: 'expired',
              message: '该权限请求已过期或已在其他位置处理，不可重复操作。请刷新同步状态。',
            },
          },
        }));
      } else {
        set((state) => {
          const next = { ...state.permissionLifecycleById };
          delete next[requestId];
          return { permissionLifecycleById: next };
        });
      }
      throw err;
    }

    // 提交成功后立即标记已解决并从本地缓存/模型移除，防止紧随的 GET /api/permissions 失败(如 503)复活旧项（B-02）
    set((state) => {
      const resolvedCard = state.model.cards.find((c) => c.id === `permission:${requestId}`);
      const outcomeLabel =
        decision === 'allow_once'
          ? '已允许本次'
          : decision === 'allow_session'
            ? '已在本会话内允许'
            : '已拒绝';
      const nextLifecycle: Record<string, PermissionLifecycleEntry> = {
        ...state.permissionLifecycleById,
        [requestId]: { status: 'resolved', decision },
      };
      if (rawInputs !== null) {
        rawInputs = {
          ...rawInputs,
          permissions: rawInputs.permissions.filter((p) => p.requestId !== requestId),
        };
      }
      return {
        permissionLifecycleById: nextLifecycle,
        model: pruneResolvedPermissionFromModel(state.model, requestId),
        ...(resolvedCard !== undefined
          ? {
              resolvedHistory: [
                { card: resolvedCard, outcome: outcomeLabel, resolvedAt: new Date().toISOString() },
                ...state.resolvedHistory.filter((entry) => entry.card.id !== resolvedCard.id),
              ].slice(0, 50),
            }
          : {}),
      };
    });
    await get().refresh();
  },

  async approvePlan(planId, baselineMode) {
    const targetCard = get().model.cards.find((c) => c.kind === 'plan' && c.planId === planId);
    const outcome = await usePlanStore
      .getState()
      .approvePlan(planId, baselineMode !== undefined ? { baselineMode } : undefined);
    if (!outcome.ok) {
      useAppStore
        .getState()
        .pushNotification(
          'warning',
          '工作树有未提交改动',
          '批准被拦下：需要先选择基线（干净 HEAD 或脏树快照）。',
        );
      await get().refresh();
      return outcome;
    }
    if (targetCard !== undefined) {
      get().recordResolved(targetCard, '已批准执行');
    }
    useAppStore
      .getState()
      .pushNotification(
        'success',
        '计划已批准',
        '子任务已派工；具体操作是否需确认取决于执行者信任档位与工作区边界，任务结束后会检查改动是否超出子任务允许路径。',
      );
    await get().refresh();
    return outcome;
  },

  async cancelPlan(planId) {
    const targetCard = get().model.cards.find((c) => c.kind === 'plan' && c.planId === planId);
    await usePlanStore.getState().cancelPlan(planId, { cleanupWorktrees: true });
    if (targetCard !== undefined) {
      get().recordResolved(targetCard, '已取消计划');
    }
    useAppStore
      .getState()
      .pushNotification('info', '计划已取消', '工作树已回收，main 未被改动。');
    await get().refresh();
  },

  requestPlanAdjust(card) {
    if (card.channelId === null) {
      return;
    }
    const targetChannelId = card.channelId;
    set({ drawerOpen: false, focusedCardId: null });
    get().openThread(targetChannelId, card.workspaceId);
    const existing = useChatStore.getState().draftByChannelId[targetChannelId] ?? '';
    if (existing.trim().length === 0) {
      useChatStore.getState().setChannelDraft(targetChannelId, `请调整执行计划「${card.title}」：`);
    }
  },

  async askAgentResolveConflict(card) {
    if (card.channelId === null) {
      return;
    }
    await useChatStore.getState().sendMessage(card.channelId, {
      content: `集成工作树与 main 有冲突（${card.conflictFiles.join('、') || '未知文件'}）。请解决冲突后重新提交交付。`,
    });
    get().recordResolved(card, '已委派 agent 解决冲突');
    useAppStore
      .getState()
      .pushNotification('info', '已让 agent 解冲突', '解完会重新进入待你验收。');
    await get().refresh();
  },

  async openReview(card) {
    if (card.planId === null || card.workspaceId === null) {
      return;
    }
    const focusFilePath =
      card.kind === 'conflict' && card.conflictFiles.length > 0 ? card.conflictFiles[0] : null;
    await useReviewStore.getState().openReview(card.planId, card.workspaceId, card.channelId, {
      focusFilePath,
      maximize: true,
    });
  },

  async openDropDialog(card) {
    if (card.planId === null || card.workspaceId === null) {
      return;
    }
    await useReviewStore.getState().prepare(card.planId, card.workspaceId, card.channelId);
    useReviewStore.getState().openDropDialog();
  },

  async steer(channelId, prompt) {
    const trimmed = prompt.trim();
    if (trimmed.length === 0) {
      return;
    }
    const res = await useChatStore.getState().steerChannel(channelId, { prompt: trimmed });
    if (res?.mode === 'abort_resume') {
      useAppStore
        .getState()
        .pushNotification(
          'info',
          '已插话（已中止原回合并续跑）',
          '当前引擎不支持回合内直接插话，已中止原回合并带着新说明续跑。',
        );
    } else {
      useAppStore.getState().pushNotification('info', '已插话', '当前回合会收到这条补充说明。');
    }
    await get().refresh();
  },

  async stop(channelId) {
    const res = await useChatStore.getState().abortChannel(channelId);
    const clearedMsg =
      typeof res?.clearedQueueCount === 'number' && res.clearedQueueCount > 0
        ? `回合已中止并已清空 ${res.clearedQueueCount} 条待发消息；已产生的改动留在工作树，不会自动回滚。`
        : '回合已中止；已产生的改动留在工作树，不会自动回滚。';
    useAppStore.getState().pushNotification('info', '已停止', clearedMsg);
    await get().refresh();
  },

  openThread(channelId, workspaceId) {
    if (channelId === null) {
      return;
    }
    const app = useAppStore.getState();
    const chat = useChatStore.getState();
    const channel =
      Object.values(chat.channelsByWorkspace)
        .flat()
        .find((c) => c.id === channelId) ??
      rawInputs?.channels.find((c) => c.id === channelId);
    const targetWorkspaceId = channel?.workspaceId ?? workspaceId ?? null;
    if (targetWorkspaceId !== null) {
      app.selectWorkspace(targetWorkspaceId);
    }
    app.setActiveView('workspaces');
    void chat.selectChannel(channelId).catch(() => {});
    if (channel !== undefined && channel.type === 'planner' && channel.activePlanId !== null) {
      void usePlanStore.getState().selectPlan(channel.activePlanId).catch(() => {});
    }
  },

  openSubtask(subtaskId, planId) {
    if (subtaskId !== null) {
      const app = useAppStore.getState();
      if (app.activeView !== 'workspaces') {
        app.setActiveView('workspaces');
      }
      if (
        planId !== undefined &&
        planId !== null &&
        usePlanStore.getState().planDetailsById[planId] === undefined
      ) {
        void usePlanStore.getState().loadPlanDetail(planId).catch(() => {});
      }
    }
    useChatStore.getState().openSubtaskDrawer(subtaskId);
  },

  reset() {
    if (refreshTimer !== null) {
      clearTimeout(refreshTimer);
      refreshTimer = null;
    }
    refreshQueued = false;
    rawInputs = null;
    landingApplied = false;
    bootAwayEvaluated = false;
    sessionHiddenAt = null;
    set({
      model: EMPTY_MODEL,
      resolvedHistory: [],
      loading: false,
      error: null,
      brief: null,
      awaySince: null,
      dismissedBriefAwaySince: null,
      lastRefreshedAt: null,
      drawerOpen: false,
      focusedCardId: null,
      targetStreamCard: null,
      permissionLifecycleById: {},
      awayBannerOpen: false,
      firstRunActive: false,
    });
  },
}));

/** 事件驱动刷新（去抖 + 跳过高频流式事件）。 */
function scheduleRefresh(): void {
  if (refreshTimer !== null) {
    return;
  }
  refreshTimer = setTimeout(() => {
    refreshTimer = null;
    void useInboxStore.getState().refresh().catch(() => {});
  }, REFRESH_DEBOUNCE_MS);
}

registerDomainEventListener((event) => {
  if (NON_REFRESH_EVENT_TYPES.has(event.event_type)) {
    return;
  }
  scheduleRefresh();
});
