// M2 收件箱与在场 · 数据层（07 §4 S1 / §2 落地页规则 / §5.2 在场三态）。
// 只做三件事：① 跨工作区拉真实状态；② 用纯函数 inbox-model 推导卡 / 排序 / 在场；③ 提供就地完成的真实动作。
// 不缓存假数据、不引入可调阈值开关；「无进展」只用权威 run 详情里的真实事件时间推导。
import type {
  Channel,
  DiffFileEntry,
  EventEnvelope,
  ExecutionPlan,
  PermissionDecision,
  PermissionRequestRecord,
  PlanDetailResponse,
  PlanReviewStateResponse,
  RosterAgent,
  WorkspaceKind,
} from '@agent-delegate/contracts';
import { parsePlanDiffToScopedDiff } from '@agent-delegate/contracts';
import { create } from 'zustand';
import { ApiClient } from '../shared/api/api-client.js';
import {
  deriveBrief,
  deriveInbox,
  isStalled,
  isTerminalRunStatus,
  type ActiveRunFact,
  type BriefFact,
  type ConflictInboxCard,
  type DeliveryInboxCard,
  type InboxCard,
  type InboxModel,
  type PlanInboxCard,
} from '../shared/lib/inbox-model.js';
import { resolveChannelPlan } from '../shared/lib/plan-selector.js';
import {
  getSharedApiClient,
  registerDomainEventListener,
  useAppStore,
} from '../shared/state/app-store.js';
import {
  isExpiredOrStaleError,
  type PermissionLifecycleEntry,
  registerInboxBridgeHandlers,
  type StreamCardTarget,
  syncInboxBridgeSnapshot,
} from '../shared/state/inbox-bridge.js';
import type { ApprovePlanOutcome } from '../shared/state/types.js';
import { useChatStore } from './chat-store.js';
import { usePlanStore } from './plan-store.js';
import { useReviewStore } from './review-store.js';

export { isExpiredOrStaleError, type PermissionLifecycleEntry, type StreamCardTarget };

const EVENTS_PAGE_SIZE = 5000;
const MAX_EVENT_PAGES = 4;
const MAX_EXPANDED_EVENT_PAGES = 20;
const MAX_RUN_PROBES = 12;
const MAX_EXPANDED_RUN_PROBES = 48;
const REFRESH_DEBOUNCE_MS = 1200;
const TICK_INTERVAL_MS = 30_000;
const SNOOZE_DURATION_MS = 30 * 60_000;
const EMPTY_DIFF_RETRY_ATTEMPTS = 5;
const EMPTY_DIFF_RETRY_MS = 400;
const LAST_ACTIVE_KEY = 'ad:last-active-at';
const DISMISSED_KEY = 'ad:inbox-dismissed';
const SNOOZED_KEY = 'ad:inbox-snoozed';
const AWAY_MINUTES_FOR_LANDING = 30;

/** 高频流式事件不触发整表刷新（进行时一句话由 tool_call_started/finished 与 30s tick 推进）。 */
const NON_REFRESH_EVENT_TYPES: ReadonlySet<string> = new Set([
  'agent.text_delta',
  'agent.thinking_delta',
  'agent.tool_call_updated',
  'agent.usage_updated',
  'subtask_run.output',
]);

const ACTIVE_RUN_SIGNAL_EVENT_TYPES: ReadonlySet<string> = new Set([
  'agent.turn_started',
  'agent.text_delta',
  'agent.thinking_delta',
  'agent.tool_call_started',
  'agent.tool_call_updated',
  'agent.tool_call_finished',
  'agent.usage_updated',
  'subtask_run.output',
  'permission.requested',
  'permission.resolved',
  'driver_run.started',
]);

const TERMINAL_RUN_EVENT_TYPES: ReadonlySet<string> = new Set([
  'agent.turn_completed',
  'agent.turn_failed',
  'driver_run.completed',
  'driver_run.failed',
  'driver_run.aborted',
  'driver_run.stopped',
  'driver_run.timed_out',
]);

const DETAIL_WORTHY_STATUSES: ReadonlySet<string> = new Set([
  'awaiting_approval',
  'running',
  'paused',
  'ready_to_merge',
  'failed',
]);

export type InboxSourceKey =
  | 'channels'
  | 'plans'
  | 'permissions'
  | 'planDetails'
  | 'review'
  | 'diff'
  | 'activeRuns';

export interface InboxSourceStatus {
  readonly loading: boolean;
  readonly error: string | null;
  readonly lastSuccessAt: string | null;
  readonly stale: boolean;
}

export interface ActiveRunsCoverage {
  readonly complete: boolean;
  readonly truncatedByWindow: boolean;
  readonly truncatedByProbeCap: boolean;
  readonly probeLimit: number;
  readonly candidateCount: number;
  readonly probedCount: number;
  readonly daemonActiveRunCount: number | null;
  readonly failedProbeCount: number;
  readonly scannedEvents: number;
  readonly earliestScannedAfterSeq: number;
  readonly canLoadMore: boolean;
  readonly reason: string | null;
}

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

function createInitialSourceStatuses(): Record<InboxSourceKey, InboxSourceStatus> {
  const empty: InboxSourceStatus = { loading: false, error: null, lastSuccessAt: null, stale: false };
  return {
    channels: { ...empty },
    plans: { ...empty },
    permissions: { ...empty },
    planDetails: { ...empty },
    review: { ...empty },
    diff: { ...empty },
    activeRuns: { ...empty },
  };
}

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

function readSnoozed(): Record<string, number> {
  const raw = readStorage(SNOOZED_KEY);
  if (raw === null) {
    return {};
  }
  try {
    const parsed: unknown = JSON.parse(raw);
    if (typeof parsed !== 'object' || parsed === null || Array.isArray(parsed)) {
      return {};
    }
    const out: Record<string, number> = {};
    for (const [k, v] of Object.entries(parsed)) {
      if (typeof v === 'number' && Number.isFinite(v)) {
        out[k] = v;
      }
    }
    return out;
  } catch {
    return {};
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
  hasNonTerminalActivity: boolean;
  terminal: boolean;
  channelId: string | null;
  planId: string | null;
  subtaskId: string | null;
}

interface LoadActiveRunsResult {
  readonly facts: ActiveRunFact[];
  readonly coverage: ActiveRunsCoverage;
  readonly probeError: unknown;
}

function collectRunCandidates(events: readonly EventEnvelope[]): Map<string, RunCandidate> {
  const candidates = new Map<string, RunCandidate>();
  for (const ev of events) {
    const runId = ev.run_id;
    if (runId === null || runId.length === 0) {
      continue;
    }
    let entry = candidates.get(runId);
    if (entry === undefined) {
      entry = {
        started: false,
        hasNonTerminalActivity: false,
        terminal: false,
        channelId: ev.channel_id,
        planId: null,
        subtaskId: null,
      };
      candidates.set(runId, entry);
    }
    if (ev.channel_id !== null) {
      entry.channelId = ev.channel_id;
    }
    if (ev.event_type === 'agent.turn_started') {
      entry.started = true;
    }
    if (ACTIVE_RUN_SIGNAL_EVENT_TYPES.has(ev.event_type)) {
      entry.hasNonTerminalActivity = true;
    }
    if (TERMINAL_RUN_EVENT_TYPES.has(ev.event_type)) {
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
  return candidates;
}

async function loadActiveRunFacts(
  api: ApiClient,
  previousRuns: readonly ActiveRunFact[],
  scanPageBudget: number = MAX_EVENT_PAGES,
  probeLimit: number = MAX_RUN_PROBES,
): Promise<LoadActiveRunsResult> {
  const status = await api.getRuntimeStatus();
  const latestSeqId =
    typeof status.latestSeqId === 'number' && Number.isFinite(status.latestSeqId)
      ? status.latestSeqId
      : 0;
  const daemonActiveRunCount =
    typeof status.activeRuns === 'number' && Number.isFinite(status.activeRuns)
      ? status.activeRuns
      : null;

  const eventsBySeq = new Map<number, EventEnvelope>();
  const orderedFallbackEvents: EventEnvelope[] = [];
  let pagesFetched = 0;
  let windowEndSeq = latestSeqId;
  let earliestScannedAfterSeq = Math.max(0, latestSeqId - EVENTS_PAGE_SIZE);
  let sawFullPageOrGap = false;

  while (pagesFetched < scanPageBudget) {
    const windowAfterSeq = Math.max(0, windowEndSeq - EVENTS_PAGE_SIZE);
    earliestScannedAfterSeq = Math.min(earliestScannedAfterSeq, windowAfterSeq);
    let cursor = windowAfterSeq;
    let innerPages = 0;
    let pageCountThisWindow = 0;

    while (pagesFetched < scanPageBudget && innerPages < scanPageBudget) {
      const page = await api.getEvents({ after_seq: cursor, limit: EVENTS_PAGE_SIZE });
      pagesFetched += 1;
      innerPages += 1;
      if (!Array.isArray(page?.events)) {
        throw new Error('事件列表响应格式无效。');
      }
      const events = page.events;
      pageCountThisWindow += events.length;

      let added = 0;
      let maxSeqInPage = cursor;
      for (const ev of events) {
        if (typeof ev.seq_id === 'number' && Number.isFinite(ev.seq_id)) {
          if (!eventsBySeq.has(ev.seq_id)) {
            eventsBySeq.set(ev.seq_id, ev);
            added += 1;
          }
          if (ev.seq_id > maxSeqInPage) {
            maxSeqInPage = ev.seq_id;
          }
        } else {
          orderedFallbackEvents.push(ev);
          added += 1;
        }
      }

      if (events.length < EVENTS_PAGE_SIZE || added === 0 || maxSeqInPage <= cursor || maxSeqInPage >= windowEndSeq) {
        if (events.length >= EVENTS_PAGE_SIZE) {
          sawFullPageOrGap = true;
        }
        break;
      }
      sawFullPageOrGap = true;
      cursor = maxSeqInPage;
    }

    if (windowAfterSeq === 0) {
      break;
    }

    const currentEvents =
      eventsBySeq.size > 0
        ? [...eventsBySeq.values()].sort((a, b) => a.seq_id - b.seq_id)
        : orderedFallbackEvents;
    const partialCandidates = collectRunCandidates(currentEvents);
    const activeSoFar = [...partialCandidates.values()].filter(
      (c) => (c.started || c.hasNonTerminalActivity) && !c.terminal,
    ).length;

    const needEarlierWindow =
      (daemonActiveRunCount !== null && daemonActiveRunCount > activeSoFar) ||
      (daemonActiveRunCount === null && (pageCountThisWindow >= EVENTS_PAGE_SIZE || sawFullPageOrGap));
    if (!needEarlierWindow) {
      break;
    }
    windowEndSeq = windowAfterSeq;
  }

  const allScannedEvents =
    eventsBySeq.size > 0
      ? [...eventsBySeq.values()].sort((a, b) => a.seq_id - b.seq_id)
      : orderedFallbackEvents;

  const candidates = collectRunCandidates(allScannedEvents);
  const activeCandidates = [...candidates.entries()].filter(
    ([, entry]) => (entry.started || entry.hasNonTerminalActivity) && !entry.terminal,
  );
  const candidateCount = activeCandidates.length;
  const pending = activeCandidates.slice(-probeLimit);
  const truncatedByProbeCap = candidateCount > probeLimit;

  let failedProbeCount = 0;
  let firstProbeError: unknown = null;
  const prevByRunId = new Map(previousRuns.map((r) => [r.runId, r]));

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
      } catch (err) {
        failedProbeCount += 1;
        firstProbeError ??= err;
        // 若此前已知该 run 非终态，保留上次已知快照而非静默消失（M06-010）。
        return prevByRunId.get(runId) ?? null;
      }
    }),
  );

  const validFacts = facts.filter((f): f is ActiveRunFact => f !== null);
  const truncatedByWindow =
    earliestScannedAfterSeq > 0 &&
    ((daemonActiveRunCount !== null && daemonActiveRunCount > validFacts.length) ||
      (daemonActiveRunCount === null && allScannedEvents.length >= EVENTS_PAGE_SIZE));
  const missingDaemonRuns =
    daemonActiveRunCount !== null && daemonActiveRunCount > validFacts.length && !truncatedByProbeCap;

  const complete =
    !truncatedByProbeCap &&
    !truncatedByWindow &&
    failedProbeCount === 0 &&
    !missingDaemonRuns;

  const canLoadMore =
    (truncatedByWindow &&
      earliestScannedAfterSeq > 0 &&
      scanPageBudget < MAX_EXPANDED_EVENT_PAGES) ||
    (truncatedByProbeCap && probeLimit < MAX_EXPANDED_RUN_PROBES);

  const reasons: string[] = [];
  if (truncatedByProbeCap) {
    reasons.push(
      `发现 ${candidateCount} 条活跃运行，当前仅核验并展示最近 ${probeLimit} 条`,
    );
  }
  if (missingDaemonRuns) {
    reasons.push(
      `守护进程报告 ${daemonActiveRunCount} 条活跃运行，当前事件窗口仅定位到 ${validFacts.length} 条`,
    );
  } else if (truncatedByWindow) {
    reasons.push(
      `事件历史超出单次分页上限（已扫描 ${allScannedEvents.length} 条），较早开启的长回合可能未覆盖`,
    );
  }
  if (failedProbeCount > 0) {
    reasons.push(`有 ${failedProbeCount} 条运行详情刷新失败（已尽可能保留上次已知状态）`);
  }

  return {
    facts: validFacts,
    coverage: {
      complete,
      truncatedByWindow,
      truncatedByProbeCap,
      probeLimit,
      candidateCount,
      probedCount: pending.length,
      daemonActiveRunCount,
      failedProbeCount,
      scannedEvents: allScannedEvents.length,
      earliestScannedAfterSeq,
      canLoadMore,
      reason: reasons.length > 0 ? `${reasons.join('；')}。` : null,
    },
    probeError: firstProbeError,
  };
}

interface LoadRawInputsResult {
  readonly raw: RawInputs;
  readonly partialError: string | null;
  readonly sourceStatuses: Readonly<Record<InboxSourceKey, InboxSourceStatus>>;
  readonly activeRunsCoverage: ActiveRunsCoverage | null;
  readonly activeRunsFresh: boolean;
}

function errorMessage(err: unknown): string {
  return err instanceof Error ? err.message : String(err);
}

async function loadRawInputs(
  api: ApiClient,
  previous: RawInputs | null,
  prevStatuses: Readonly<Record<InboxSourceKey, InboxSourceStatus>>,
  prevCoverage: ActiveRunsCoverage | null,
  nowIso: string,
  scanPageBudget: number,
  probeLimit: number,
): Promise<LoadRawInputsResult> {
  const app = useAppStore.getState();
  const workspaces = app.workspaces;

  let firstCoreError: unknown = null;
  let coreSuccessCount = 0;
  let channelsError: unknown = null;
  let plansError: unknown = null;
  let permissionsError: unknown = null;

  const [channelsPerWs, plansPerWs, permissions] = await Promise.all([
    Promise.all(
      workspaces.map((ws) =>
        api
          .listChannels(ws.id)
          .then((r) => {
            if (!Array.isArray(r?.channels)) {
              throw new Error('频道列表响应格式无效。');
            }
            coreSuccessCount += 1;
            return r.channels;
          })
          .catch((err) => {
            channelsError ??= err;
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
            if (!Array.isArray(r?.plans)) {
              throw new Error('计划列表响应格式无效。');
            }
            coreSuccessCount += 1;
            return r.plans;
          })
          .catch((err) => {
            plansError ??= err;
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
        if (!Array.isArray(r?.requests)) {
          throw new Error('权限列表响应格式无效。');
        }
        coreSuccessCount += 1;
        return r.requests;
      })
      .catch((err) => {
        permissionsError ??= err;
        firstCoreError ??= err;
        return previous !== null ? [...previous.permissions] : ([] as PermissionRequestRecord[]);
      }),
  ]);

  if (coreSuccessCount === 0 && firstCoreError !== null) {
    throw firstCoreError;
  }

  const channels = channelsPerWs.flat();
  const plans = plansPerWs.flat();
  const workspaceKindById = new Map(workspaces.map((ws) => [ws.id, ws.kind]));

  let planDetailsError: unknown = null;
  const detailPlans = plans.filter((p) => DETAIL_WORTHY_STATUSES.has(p.status));
  const planDetails: Record<string, PlanDetailResponse> = {};
  await Promise.all(
    detailPlans.map(async (plan) => {
      try {
        const detail = await api.getPlan(plan.id);
        if (!Array.isArray(detail?.subtasks) || !Array.isArray(detail?.runs)) {
          throw new Error('计划详情响应格式无效。');
        }
        planDetails[plan.id] = detail;
      } catch (err) {
        planDetailsError ??= err;
        const cached = previous?.planDetails[plan.id];
        if (cached !== undefined) {
          planDetails[plan.id] = cached;
        }
      }
    }),
  );

  let reviewError: unknown = null;
  let diffError: unknown = null;
  const reviewByPlanId: Record<string, PlanReviewStateResponse> = {};
  const diffFilesByPlanId: Record<string, readonly DiffFileEntry[]> = {};
  const deliverablePlans = plans.filter((p) => p.status === 'ready_to_merge');
  await Promise.all(
    deliverablePlans.map(async (plan) => {
      try {
        reviewByPlanId[plan.id] = await api.getPlanReviewState(plan.id);
      } catch (err) {
        reviewError ??= err;
        const cachedReview = previous?.reviewByPlanId[plan.id];
        if (cachedReview !== undefined) {
          reviewByPlanId[plan.id] = cachedReview;
        }
      }

      const kind = (workspaceKindById.get(plan.workspaceId) ?? 'git') as WorkspaceKind;
      const loadDiff = async (): Promise<readonly DiffFileEntry[]> => {
        const diff = await api.getPlanDiff(plan.id);
        return parsePlanDiffToScopedDiff(plan.workspaceId, kind, 'all_plan', diff).files;
      };
      try {
        let files = await loadDiff();
        // M1 复核 P2：待验收计划的集成工作树 HEAD 可能短暂落后 ref（子任务合入用 update-ref），
        // diff 会瞬时为空；收件箱与交付卡同源，必须做同样的有界重试，否则会闪现 +0 −0 假数字。
        for (let attempt = 0; attempt < EMPTY_DIFF_RETRY_ATTEMPTS && files.length === 0; attempt += 1) {
          await new Promise((r) => setTimeout(r, EMPTY_DIFF_RETRY_MS));
          files = await loadDiff();
        }
        diffFilesByPlanId[plan.id] = files;
      } catch (err) {
        diffError ??= err;
        const cachedDiff = previous?.diffFilesByPlanId[plan.id];
        if (cachedDiff !== undefined) {
          diffFilesByPlanId[plan.id] = cachedDiff;
        }
      }
    }),
  );

  let activeRunsError: unknown = null;
  let activeRuns: readonly ActiveRunFact[];
  let activeRunsCoverage: ActiveRunsCoverage | null = prevCoverage;
  let activeRunsFresh = false;
  try {
    const runsResult = await loadActiveRunFacts(
      api,
      previous?.activeRuns ?? [],
      scanPageBudget,
      probeLimit,
    );
    activeRuns = runsResult.facts;
    activeRunsCoverage = runsResult.coverage;
    if (runsResult.probeError !== null) {
      activeRunsError = runsResult.probeError;
    } else {
      activeRunsFresh = true;
    }
  } catch (err) {
    activeRunsError = err;
    activeRuns = previous?.activeRuns ?? [];
  }

  const nextStatuses: Record<InboxSourceKey, InboxSourceStatus> = {
    channels:
      channelsError !== null
        ? {
            loading: false,
            error: errorMessage(channelsError),
            lastSuccessAt: prevStatuses.channels.lastSuccessAt,
            stale: previous !== null,
          }
        : { loading: false, error: null, lastSuccessAt: nowIso, stale: false },
    plans:
      plansError !== null
        ? {
            loading: false,
            error: errorMessage(plansError),
            lastSuccessAt: prevStatuses.plans.lastSuccessAt,
            stale: previous !== null,
          }
        : { loading: false, error: null, lastSuccessAt: nowIso, stale: false },
    permissions:
      permissionsError !== null
        ? {
            loading: false,
            error: errorMessage(permissionsError),
            lastSuccessAt: prevStatuses.permissions.lastSuccessAt,
            stale: previous !== null,
          }
        : { loading: false, error: null, lastSuccessAt: nowIso, stale: false },
    planDetails:
      planDetailsError !== null
        ? {
            loading: false,
            error: errorMessage(planDetailsError),
            lastSuccessAt: prevStatuses.planDetails.lastSuccessAt,
            stale: previous !== null,
          }
        : { loading: false, error: null, lastSuccessAt: nowIso, stale: false },
    review:
      reviewError !== null
        ? {
            loading: false,
            error: errorMessage(reviewError),
            lastSuccessAt: prevStatuses.review.lastSuccessAt,
            stale: previous !== null,
          }
        : { loading: false, error: null, lastSuccessAt: nowIso, stale: false },
    diff:
      diffError !== null
        ? {
            loading: false,
            error: errorMessage(diffError),
            lastSuccessAt: prevStatuses.diff.lastSuccessAt,
            stale: previous !== null,
          }
        : { loading: false, error: null, lastSuccessAt: nowIso, stale: false },
    activeRuns:
      activeRunsError !== null
        ? {
            loading: false,
            error: errorMessage(activeRunsError),
            lastSuccessAt: prevStatuses.activeRuns.lastSuccessAt,
            stale: previous !== null,
          }
        : { loading: false, error: null, lastSuccessAt: nowIso, stale: false },
  };

  const firstAnyError =
    firstCoreError ?? planDetailsError ?? reviewError ?? diffError ?? activeRunsError;
  if (
    previous === null &&
    firstAnyError !== null &&
    useInboxStore.getState().lastRefreshedAt === null &&
    useInboxStore.getState().model.cards.length > 0
  ) {
    throw firstAnyError;
  }
  const partialError =
    firstAnyError !== null
      ? `部分待办数据刷新失败（已保留上次已知状态）：${errorMessage(firstAnyError)}`
      : null;

  return {
    raw: {
      now: nowIso,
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
    sourceStatuses: nextStatuses,
    activeRunsCoverage,
    activeRunsFresh,
  };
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
  readonly sourceStatusByKey: Readonly<Record<InboxSourceKey, InboxSourceStatus>>;
  readonly activeRunsCoverage: ActiveRunsCoverage | null;
  readonly scanPageBudget: number;
  readonly probeLimit: number;
  readonly loadingMoreCoverage: boolean;
  readonly hasStaleData: boolean;
  readonly brief: BriefFact | null;
  readonly dismissed: readonly string[];
  readonly snoozedUntilByCardId: Readonly<Record<string, number>>;
  readonly activeSnoozedCardIds: readonly string[];
  readonly awaySince: string | null;
  /** 记录已关闭简报对应的离开起点，防止同一离开周期刷新后复现（B-11） */
  readonly dismissedBriefAwaySince: string | null;
  readonly lastRefreshedAt: string | null;
  /** 2B-3 全局待办抽屉开关（与 Scheme A 主舞台共用数据源与生命周期） */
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
  suspendDrawerForGuard(): void;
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
  loadMoreCoverage(): Promise<void>;
  /** 时间驱动的重推导（无进展阈值、「正在跑」计时、暂缓到期），不重新拉数据。 */
  tick(): void;
  dismiss(cardId: string): void;
  restoreSnoozed(cardId?: string): void;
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

let rawInputs: RawInputs | null = null;
let refreshTimer: ReturnType<typeof setTimeout> | null = null;
let backgroundTickTimer: ReturnType<typeof setInterval> | null = null;
let refreshing: Promise<void> | null = null;
let refreshQueued = false;
let landingApplied = false;
let bootAwayEvaluated = false;
let sessionHiddenAt: string | null = null;
let nextStreamCardTargetNonce = 1;
let suspendedDrawerSnapshot: { readonly focusedCardId: string | null } | null = null;
let customClockSnapshot: { readonly clockMs: number; readonly wallMsAtSet: number } | null = null;

function getEffectiveNowMs(): number {
  if (customClockSnapshot !== null) {
    if (Math.abs(customClockSnapshot.clockMs - customClockSnapshot.wallMsAtSet) > 5000) {
      return customClockSnapshot.clockMs;
    }
  }
  return Date.now();
}

function syncBackgroundTickTimer(model: InboxModel, activeSnoozedCount: number): void {
  const needsTick = model.running.length > 0 || activeSnoozedCount > 0;
  if (!needsTick) {
    if (backgroundTickTimer !== null) {
      clearInterval(backgroundTickTimer);
      backgroundTickTimer = null;
    }
    return;
  }
  if (backgroundTickTimer !== null) {
    return;
  }
  backgroundTickTimer = setInterval(() => {
    if (
      typeof globalThis.document !== 'undefined' &&
      globalThis.document.visibilityState === 'hidden'
    ) {
      return;
    }
    useInboxStore.getState().tick();
  }, TICK_INTERVAL_MS);
  if (typeof (backgroundTickTimer as unknown as { unref?: () => void }).unref === 'function') {
    (backgroundTickTimer as unknown as { unref: () => void }).unref();
  }
}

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
  const awayMs = getEffectiveNowMs() - Date.parse(awaySince);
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

function reconcileSnoozedAndDismissed(args: {
  readonly raw: RawInputs;
  readonly dismissed: readonly string[];
  readonly snoozedUntilByCardId: Readonly<Record<string, number>>;
  readonly nowMs: number;
  readonly activeRunsFresh: boolean;
}): {
  readonly dismissed: readonly string[];
  readonly snoozedUntilByCardId: Readonly<Record<string, number>>;
  readonly activeSnoozedCardIds: readonly string[];
  readonly changed: boolean;
} {
  const nowIso = new Date(args.nowMs).toISOString();
  const activeStalledCardIds = new Set(
    args.raw.activeRuns
      .filter((r) => !isTerminalRunStatus(r.status) && isStalled(r, nowIso))
      .map((r) => `stalled:${r.runId}`),
  );

  let changed = false;
  const nextSnoozed: Record<string, number> = {};
  for (const [cardId, until] of Object.entries(args.snoozedUntilByCardId)) {
    if (args.nowMs >= until) {
      changed = true;
      continue;
    }
    if (args.activeRunsFresh && cardId.startsWith('stalled:') && !activeStalledCardIds.has(cardId)) {
      changed = true;
      continue;
    }
    nextSnoozed[cardId] = until;
  }

  let nextDismissed = args.dismissed;
  if (args.activeRunsFresh) {
    const filtered = args.dismissed.filter((cardId) => {
      if (cardId.startsWith('stalled:')) {
        return activeStalledCardIds.has(cardId);
      }
      return true;
    });
    if (filtered.length !== args.dismissed.length) {
      nextDismissed = filtered;
      changed = true;
    }
  }

  const activeSnoozedCardIds = Object.keys(nextSnoozed).filter((cardId) =>
    activeStalledCardIds.has(cardId),
  );

  if (changed) {
    writeStorage(SNOOZED_KEY, JSON.stringify(nextSnoozed));
    writeStorage(DISMISSED_KEY, JSON.stringify(nextDismissed));
  }

  return {
    dismissed: nextDismissed,
    snoozedUntilByCardId: nextSnoozed,
    activeSnoozedCardIds,
    changed,
  };
}

function deriveFromRaw(
  raw: RawInputs,
  dismissed: readonly string[],
  snoozedUntilByCardId: Readonly<Record<string, number>>,
  lifecycleById: Readonly<Record<string, PermissionLifecycleEntry>> = {},
  nowMs: number = getEffectiveNowMs(),
): InboxModel {
  const effectiveDismissed = [
    ...new Set([...dismissed, ...Object.keys(snoozedUntilByCardId)]),
  ];
  return deriveInbox({
    now: new Date(nowMs).toISOString(),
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
    dismissed: effectiveDismissed,
  });
}

export const useInboxStore = create<InboxStore>()((set, get) => ({
  model: EMPTY_MODEL,
  resolvedHistory: [],
  loading: false,
  error: null,
  sourceStatusByKey: createInitialSourceStatuses(),
  activeRunsCoverage: null,
  scanPageBudget: MAX_EVENT_PAGES,
  probeLimit: MAX_RUN_PROBES,
  loadingMoreCoverage: false,
  hasStaleData: false,
  brief: null,
  dismissed: readDismissed(),
  snoozedUntilByCardId: readSnoozed(),
  activeSnoozedCardIds: [],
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
    suspendedDrawerSnapshot = null;
    set({ drawerOpen: true, focusedCardId: focusCardId });
  },

  closeTodoDrawer() {
    suspendedDrawerSnapshot = null;
    set({ drawerOpen: false, focusedCardId: null });
  },

  suspendDrawerForGuard() {
    const state = get();
    if (!state.drawerOpen) {
      return;
    }
    suspendedDrawerSnapshot = { focusedCardId: state.focusedCardId };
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
      set((state) => ({
        loading: true,
        error: null,
        sourceStatusByKey: Object.fromEntries(
          (Object.entries(state.sourceStatusByKey) as Array<[InboxSourceKey, InboxSourceStatus]>).map(
            ([k, v]) => [k, { ...v, loading: true }],
          ),
        ) as Record<InboxSourceKey, InboxSourceStatus>,
      }));
      try {
        const nowMs = getEffectiveNowMs();
        const nowIso = new Date(nowMs).toISOString();
        const {
          raw,
          partialError,
          sourceStatuses,
          activeRunsCoverage,
          activeRunsFresh,
        } = await loadRawInputs(
          getSharedApiClient(),
          rawInputs,
          get().sourceStatusByKey,
          get().activeRunsCoverage,
          nowIso,
          get().scanPageBudget,
          get().probeLimit,
        );
        const lifecycleById = get().permissionLifecycleById;
        const filteredRaw: RawInputs = {
          ...raw,
          permissions: filterResolvedPermissions(raw.permissions, lifecycleById),
        };
        rawInputs = filteredRaw;

        const reconciled = reconcileSnoozedAndDismissed({
          raw: filteredRaw,
          dismissed: get().dismissed,
          snoozedUntilByCardId: get().snoozedUntilByCardId,
          nowMs,
          activeRunsFresh,
        });
        const model = deriveFromRaw(
          filteredRaw,
          reconciled.dismissed,
          reconciled.snoozedUntilByCardId,
          lifecycleById,
          nowMs,
        );
        const hasStaleData = Object.values(sourceStatuses).some((s) => s.stale);
        set({
          model,
          dismissed: reconciled.dismissed,
          snoozedUntilByCardId: reconciled.snoozedUntilByCardId,
          activeSnoozedCardIds: reconciled.activeSnoozedCardIds,
          loading: false,
          error: partialError,
          sourceStatusByKey: sourceStatuses,
          activeRunsCoverage,
          hasStaleData,
          lastRefreshedAt: filteredRaw.now,
        });
        syncBackgroundTickTimer(model, reconciled.activeSnoozedCardIds.length);

        const { awaySince, dismissedBriefAwaySince } = get();
        if (awaySince !== null) {
          if (dismissedBriefAwaySince === awaySince) {
            set({ brief: null, awayBannerOpen: false });
          } else {
            const brief = deriveBrief({ now: nowIso, awaySince, model });
            set({ brief });
            maybeApplyLanding(model, awaySince, () => set({ awayBannerOpen: true }));
          }
        }
      } catch (err) {
        const msg = err instanceof Error ? err.message : '无法加载待办列表。';
        const fullError = msg.startsWith('加载待办失败：') ? msg : `加载待办失败：${msg}`;
        set((state) => ({
          loading: false,
          error: fullError,
          hasStaleData: rawInputs !== null,
          sourceStatusByKey: Object.fromEntries(
            (Object.entries(state.sourceStatusByKey) as Array<[InboxSourceKey, InboxSourceStatus]>).map(
              ([k, v]) => [k, { ...v, loading: false, error: msg, stale: rawInputs !== null }],
            ),
          ) as Record<InboxSourceKey, InboxSourceStatus>,
        }));
      }
    })();
    refreshing = run;
    try {
      await run;
    } finally {
      refreshing = null;
    }
  },

  async loadMoreCoverage() {
    const state = get();
    if (state.loadingMoreCoverage) {
      return;
    }
    const cov = state.activeRunsCoverage;
    const nextScanPageBudget =
      cov?.truncatedByWindow
        ? Math.min(MAX_EXPANDED_EVENT_PAGES, state.scanPageBudget + MAX_EVENT_PAGES)
        : state.scanPageBudget;
    const nextProbeLimit =
      cov?.truncatedByProbeCap
        ? Math.min(MAX_EXPANDED_RUN_PROBES, state.probeLimit + MAX_RUN_PROBES)
        : state.probeLimit;
    if (
      nextScanPageBudget === state.scanPageBudget &&
      nextProbeLimit === state.probeLimit
    ) {
      await state.refresh();
      return;
    }
    set({
      scanPageBudget: nextScanPageBudget,
      probeLimit: nextProbeLimit,
      loadingMoreCoverage: true,
    });
    try {
      await get().refresh();
    } finally {
      set({ loadingMoreCoverage: false });
    }
  },

  tick() {
    const raw = rawInputs;
    if (raw === null) {
      return;
    }
    const nowMs = getEffectiveNowMs();
    const reconciled = reconcileSnoozedAndDismissed({
      raw,
      dismissed: get().dismissed,
      snoozedUntilByCardId: get().snoozedUntilByCardId,
      nowMs,
      activeRunsFresh: false,
    });
    const model = deriveFromRaw(
      raw,
      reconciled.dismissed,
      reconciled.snoozedUntilByCardId,
      get().permissionLifecycleById,
      nowMs,
    );
    set({
      model,
      dismissed: reconciled.dismissed,
      snoozedUntilByCardId: reconciled.snoozedUntilByCardId,
      activeSnoozedCardIds: reconciled.activeSnoozedCardIds,
    });
    syncBackgroundTickTimer(model, reconciled.activeSnoozedCardIds.length);
  },

  dismiss(cardId) {
    const existingCard = get().model.cards.find((c) => c.id === cardId);
    const nowMs = getEffectiveNowMs();
    const nowIso = new Date(nowMs).toISOString();

    if (cardId.startsWith('stalled:')) {
      const nextSnoozed = {
        ...get().snoozedUntilByCardId,
        [cardId]: nowMs + SNOOZE_DURATION_MS,
      };
      writeStorage(SNOOZED_KEY, JSON.stringify(nextSnoozed));
      const nextActiveSnoozed = Object.keys(nextSnoozed).filter((id) =>
        rawInputs?.activeRuns.some(
          (r) => !isTerminalRunStatus(r.status) && `stalled:${r.runId}` === id && isStalled(r, nowIso),
        ) ?? id === cardId,
      );
      set((state) => ({
        snoozedUntilByCardId: nextSnoozed,
        activeSnoozedCardIds: nextActiveSnoozed,
        ...(existingCard !== undefined
          ? {
              resolvedHistory: [
                { card: existingCard, outcome: '已暂缓提醒（30 分钟）', resolvedAt: nowIso },
                ...state.resolvedHistory.filter((entry) => entry.card.id !== cardId),
              ].slice(0, 50),
            }
          : {}),
      }));
      const raw = rawInputs;
      if (raw !== null) {
        const model = deriveFromRaw(raw, get().dismissed, nextSnoozed, get().permissionLifecycleById, nowMs);
        set({ model });
        syncBackgroundTickTimer(model, nextActiveSnoozed.length);
      }
      return;
    }

    const next = [...new Set([...get().dismissed, cardId])];
    writeStorage(DISMISSED_KEY, JSON.stringify(next));
    set((state) => ({
      dismissed: next,
      ...(existingCard !== undefined
        ? {
            resolvedHistory: [
              { card: existingCard, outcome: '已确认忽略', resolvedAt: nowIso },
              ...state.resolvedHistory.filter((entry) => entry.card.id !== cardId),
            ].slice(0, 50),
          }
        : {}),
    }));
    const raw = rawInputs;
    if (raw !== null) {
      const model = deriveFromRaw(
        raw,
        next,
        get().snoozedUntilByCardId,
        get().permissionLifecycleById,
        nowMs,
      );
      set({ model });
    }
  },

  restoreSnoozed(cardId) {
    const prevSnoozed = get().snoozedUntilByCardId;
    const prevDismissed = get().dismissed;
    let nextSnoozed: Record<string, number>;
    let nextDismissed: string[];
    if (cardId !== undefined) {
      nextSnoozed = { ...prevSnoozed };
      delete nextSnoozed[cardId];
      nextDismissed = prevDismissed.filter((id) => id !== cardId);
    } else {
      nextSnoozed = {};
      nextDismissed = prevDismissed.filter((id) => !id.startsWith('stalled:'));
    }
    writeStorage(SNOOZED_KEY, JSON.stringify(nextSnoozed));
    writeStorage(DISMISSED_KEY, JSON.stringify(nextDismissed));
    const nowMs = getEffectiveNowMs();
    const raw = rawInputs;
    if (raw !== null) {
      const reconciled = reconcileSnoozedAndDismissed({
        raw,
        dismissed: nextDismissed,
        snoozedUntilByCardId: nextSnoozed,
        nowMs,
        activeRunsFresh: false,
      });
      const model = deriveFromRaw(
        raw,
        reconciled.dismissed,
        reconciled.snoozedUntilByCardId,
        get().permissionLifecycleById,
        nowMs,
      );
      set({
        dismissed: reconciled.dismissed,
        snoozedUntilByCardId: reconciled.snoozedUntilByCardId,
        activeSnoozedCardIds: reconciled.activeSnoozedCardIds,
        model,
      });
      syncBackgroundTickTimer(model, reconciled.activeSnoozedCardIds.length);
    } else {
      set({
        dismissed: nextDismissed,
        snoozedUntilByCardId: nextSnoozed,
        activeSnoozedCardIds: [],
      });
    }
  },

  recordResolved(card, outcome) {
    const nowIso = new Date(getEffectiveNowMs()).toISOString();
    set((state) => ({
      resolvedHistory: [
        { card, outcome, resolvedAt: nowIso },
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
    writeStorage(LAST_ACTIVE_KEY, new Date(getEffectiveNowMs()).toISOString());
  },

  noteHidden() {
    sessionHiddenAt = new Date(getEffectiveNowMs()).toISOString();
    get().markActive();
  },

  noteReturnFromAway() {
    // 离开时长只取两个真实来源：① 冷启动时持久化的最后活跃时间；② 本会话内的隐藏时刻。
    // 不用「再读一次存储」——markActive 已经把存储刷新成现在，重复调用会把离开时长抹成 0。
    // 没有新信息时保留已有判定（不把已判定的离开时长清空，也不复活已关掉的简报）；
    // 若新一次返回离开不足 30 分钟，必须清空 awaySince，避免后续活跃 30 分钟后误生假简报（B-11）。
    const now = getEffectiveNowMs();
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
      const model = deriveFromRaw(
        raw,
        get().dismissed,
        get().snoozedUntilByCardId,
        get().permissionLifecycleById,
        now,
      );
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
    const resolvedAt = new Date(getEffectiveNowMs()).toISOString();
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
                { card: resolvedCard, outcome: outcomeLabel, resolvedAt },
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
    const receipt = usePlanStore.getState().deliveryReceiptsByPlanId[planId];
    const targetLabel = receipt?.targetBranch === 'local' ? '本地目录' : (receipt?.targetBranch ?? 'main');
    const body =
      receipt?.kind === 'cancelled_pre_approval'
        ? '计划在批准前已取消，未创建工作树。'
        : (receipt?.cleanedWorktreePaths?.length ?? 0) > 0
          ? `工作树已回收，${targetLabel} 未被改动。`
          : `计划已取消；工作树清理状态未知或尚未清理，${targetLabel} 未被改动。`;
    useAppStore
      .getState()
      .pushNotification('info', '计划已取消', body);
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
    const rev = useReviewStore.getState();
    const hasDetail = usePlanStore.getState().planDetailsById[card.planId] !== undefined;
    if (rev.planId !== card.planId || rev.loading || rev.loadStatus !== 'loaded' || !hasDetail) {
      throw new Error(rev.error ?? '审阅数据加载失败，请重试后再决定是否放弃交付。');
    }
    if (!rev.openDropDialog()) {
      throw new Error(useReviewStore.getState().error ?? '审阅数据尚未就绪，请重试加载后再操作。');
    }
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
    void chat.selectChannel(channelId).catch((err) => {
      app.pushNotification(
        'warning',
        '目标会话不可用',
        err instanceof Error ? err.message : '无法打开目标会话，可能已被删除或已归档。',
      );
    });
    const planState = usePlanStore.getState();
    const resolved = resolveChannelPlan({
      workspaceId: targetWorkspaceId,
      channelId,
      channelsByWorkspace: chat.channelsByWorkspace,
      plansByWorkspace: planState.plansByWorkspace,
      planDetailsById: planState.planDetailsById,
    });
    if (resolved.planId !== null) {
      void planState.selectPlan(resolved.planId).catch(() => {});
    } else {
      void planState.selectPlan(null);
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
    if (backgroundTickTimer !== null) {
      clearInterval(backgroundTickTimer);
      backgroundTickTimer = null;
    }
    refreshQueued = false;
    rawInputs = null;
    landingApplied = false;
    bootAwayEvaluated = false;
    sessionHiddenAt = null;
    suspendedDrawerSnapshot = null;
    customClockSnapshot = null;
    set({
      model: EMPTY_MODEL,
      resolvedHistory: [],
      loading: false,
      error: null,
      sourceStatusByKey: createInitialSourceStatuses(),
      activeRunsCoverage: null,
      scanPageBudget: MAX_EVENT_PAGES,
      probeLimit: MAX_RUN_PROBES,
      loadingMoreCoverage: false,
      hasStaleData: false,
      brief: null,
      dismissed: readDismissed(),
      snoozedUntilByCardId: readSnoozed(),
      activeSnoozedCardIds: [],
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

registerInboxBridgeHandlers({
  refresh: () => useInboxStore.getState().refresh(),
  openTodoDrawer: (focusCardId) => useInboxStore.getState().openTodoDrawer(focusCardId),
  focusStreamCard: (target) => useInboxStore.getState().focusStreamCard(target),
  resolvePermission: (requestId, decision) =>
    useInboxStore.getState().resolvePermission(requestId, decision),
  onPlanDeliveryResolved: (planId, _kind, outcomeSummary, preMatchedCard) => {
    const inbox = useInboxStore.getState();
    const card =
      preMatchedCard ??
      inbox.model.cards.find(
        (c) => (c.kind === 'delivery' || c.kind === 'conflict') && c.planId === planId,
      );
    if (card !== undefined) {
      inbox.recordResolved(card, outcomeSummary);
    }
    void inbox.refresh().catch(() => {});
  },
});

useInboxStore.subscribe((state) => {
  syncInboxBridgeSnapshot({
    model: state.model,
    brief: state.brief,
    targetStreamCard: state.targetStreamCard,
    permissionLifecycleById: state.permissionLifecycleById,
  });
});

// 同步全局时钟、doctorReport 变更重推导，以及未保存草稿弹窗取消后的 TodoDrawer 上下文恢复（M06-003 / M06-008 / M06-009）。
useAppStore.subscribe((state, prevState) => {
  if (state.clockNowMs !== prevState.clockNowMs) {
    customClockSnapshot = { clockMs: state.clockNowMs, wallMsAtSet: Date.now() };
    if (rawInputs !== null && state.authStatus === 'authenticated') {
      useInboxStore.getState().tick();
    }
  }
  if (
    state.doctorReport !== prevState.doctorReport &&
    rawInputs !== null &&
    state.authStatus === 'authenticated'
  ) {
    useInboxStore.getState().tick();
  }
  if (prevState.pendingGuardAction !== null && state.pendingGuardAction === null) {
    const snap = suspendedDrawerSnapshot;
    suspendedDrawerSnapshot = null;
    if (snap !== null && state.unsavedDraftSource !== null) {
      useInboxStore.setState({
        drawerOpen: true,
        focusedCardId: snap.focusedCardId,
      });
    }
  }
});
