import type {
  Channel,
  DiffFileEntry,
  EventEnvelope,
  ExecutionPlan,
  PermissionRequestRecord,
  PlanDetailResponse,
  PlanReviewStateResponse,
  RosterAgent,
  WorkspaceKind,
  WorkspaceLesson,
} from '@agent-delegate/contracts';
import { parsePlanDiffToScopedDiff } from '@agent-delegate/contracts';
import type { ApiClient } from '../../shared/api/api-client.js';
import { ApiClientError } from '../../shared/api/api-types.js';
import { isTerminalRunStatus, type ActiveRunFact } from '../../shared/lib/inbox-model.js';
import { isWorkspaceDeleting, useAppStore } from '../../shared/state/app-store.js';

const EVENTS_PAGE_SIZE = 5000;
export const MAX_EVENT_PAGES = 4;
export const MAX_EXPANDED_EVENT_PAGES = 20;
export const MAX_RUN_PROBES = 12;
export const MAX_EXPANDED_RUN_PROBES = 48;
const EMPTY_DIFF_RETRY_ATTEMPTS = 5;
const EMPTY_DIFF_RETRY_MS = 400;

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
  'channels' | 'plans' | 'permissions' | 'planDetails' | 'review' | 'diff' | 'activeRuns';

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

export interface RawInputs {
  readonly now: string;
  readonly workspaces: readonly {
    readonly id: string;
    readonly name: string;
    readonly kind: string;
  }[];
  readonly repoPathByWorkspaceId: Readonly<Record<string, string | null>>;
  readonly channels: readonly Channel[];
  readonly plans: readonly ExecutionPlan[];
  readonly planDetails: Readonly<Record<string, PlanDetailResponse>>;
  readonly reviewByPlanId: Readonly<Record<string, PlanReviewStateResponse>>;
  readonly diffFilesByPlanId: Readonly<Record<string, readonly DiffFileEntry[]>>;
  readonly permissions: readonly PermissionRequestRecord[];
  readonly rosterAgents: readonly RosterAgent[];
  readonly activeRuns: readonly ActiveRunFact[];
  readonly lessonsByWorkspaceId: Readonly<Record<string, readonly WorkspaceLesson[]>>;
  readonly adversarialConflictPlanIds: readonly string[];
}

export function createInitialSourceStatuses(): Record<InboxSourceKey, InboxSourceStatus> {
  const empty: InboxSourceStatus = {
    loading: false,
    error: null,
    lastSuccessAt: null,
    stale: false,
  };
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

function truncateOneLine(value: string): string {
  const oneLine = value.replace(/\s+/g, ' ').trim();
  return oneLine.length > 80 ? `${oneLine.slice(0, 79)}…` : oneLine;
}

function extractToolTarget(input: unknown): string | null {
  if (typeof input !== 'object' || input === null) {
    return null;
  }
  const record = input as Record<string, unknown>;
  for (const key of [
    'file_path',
    'filePath',
    'path',
    'target_file',
    'targetFile',
    'notebook_path',
    'notebookPath',
  ]) {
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

function collectRunCandidates(events: readonly EventEnvelope[]): Map<string, RunCandidate> {
  const candidates = new Map<string, RunCandidate>();
  for (const ev of events) {
    const runId = ev.run_id;
    if (runId === null || runId.length === 0) continue;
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
    if (ev.channel_id !== null) entry.channelId = ev.channel_id;
    if (ev.event_type === 'agent.turn_started') entry.started = true;
    if (ACTIVE_RUN_SIGNAL_EVENT_TYPES.has(ev.event_type)) entry.hasNonTerminalActivity = true;
    if (TERMINAL_RUN_EVENT_TYPES.has(ev.event_type)) entry.terminal = true;
    if (
      ev.event_type === 'subtask_run.output' &&
      typeof ev.payload === 'object' &&
      ev.payload !== null
    ) {
      const payload = ev.payload as Record<string, unknown>;
      if (typeof payload['planId'] === 'string') entry.planId = payload['planId'];
      if (typeof payload['subtaskId'] === 'string') entry.subtaskId = payload['subtaskId'];
    }
  }
  return candidates;
}

async function loadActiveRunFacts(
  api: ApiClient,
  previousRuns: readonly ActiveRunFact[],
  scanPageBudget: number,
  probeLimit: number,
): Promise<{
  readonly facts: ActiveRunFact[];
  readonly coverage: ActiveRunsCoverage;
  readonly probeError: unknown;
  readonly adversarialConflictPlanIds: string[];
}> {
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
      if (!Array.isArray(page?.events)) throw new Error('事件列表响应格式无效。');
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
          if (ev.seq_id > maxSeqInPage) maxSeqInPage = ev.seq_id;
        } else {
          orderedFallbackEvents.push(ev);
          added += 1;
        }
      }

      if (
        events.length < EVENTS_PAGE_SIZE ||
        added === 0 ||
        maxSeqInPage <= cursor ||
        maxSeqInPage >= windowEndSeq
      ) {
        if (events.length >= EVENTS_PAGE_SIZE) sawFullPageOrGap = true;
        break;
      }
      sawFullPageOrGap = true;
      cursor = maxSeqInPage;
    }

    if (windowAfterSeq === 0) break;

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
      (daemonActiveRunCount === null &&
        (pageCountThisWindow >= EVENTS_PAGE_SIZE || sawFullPageOrGap));
    if (!needEarlierWindow) break;
    windowEndSeq = windowAfterSeq;
  }

  const allScannedEvents =
    eventsBySeq.size > 0
      ? [...eventsBySeq.values()].sort((a, b) => a.seq_id - b.seq_id)
      : orderedFallbackEvents;

  const adversarialConflictSet = new Set<string>();
  for (const ev of allScannedEvents) {
    if (
      (ev.event_type === 'plan.adversarial_review_rejected' ||
        ev.event_type === 'plan.adversarial_review_escalated') &&
      typeof ev.payload === 'object' &&
      ev.payload !== null
    ) {
      const pid = (ev.payload as Record<string, unknown>)['planId'];
      if (typeof pid === 'string' && pid.length > 0) adversarialConflictSet.add(pid);
    }
  }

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
        if (isTerminalRunStatus(detail.status)) return null;
        let lastOutputAt = detail.startedAt;
        let lastToolCategory: string | null = null;
        let lastToolTarget: string | null = null;
        for (const ev of detail.events) {
          if (ev.timestamp > lastOutputAt) lastOutputAt = ev.timestamp;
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
    daemonActiveRunCount !== null &&
    daemonActiveRunCount > validFacts.length &&
    !truncatedByProbeCap;

  const complete =
    !truncatedByProbeCap && !truncatedByWindow && failedProbeCount === 0 && !missingDaemonRuns;

  const canLoadMore =
    (truncatedByWindow &&
      earliestScannedAfterSeq > 0 &&
      scanPageBudget < MAX_EXPANDED_EVENT_PAGES) ||
    (truncatedByProbeCap && probeLimit < MAX_EXPANDED_RUN_PROBES);

  const reasons: string[] = [];
  if (truncatedByProbeCap) {
    reasons.push(`发现 ${candidateCount} 条活跃运行，当前仅核验并展示最近 ${probeLimit} 条`);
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
    adversarialConflictPlanIds: [...adversarialConflictSet],
  };
}

function errorMessage(err: unknown): string {
  return err instanceof Error ? err.message : String(err);
}

function isWorkspaceGoneError(err: unknown): boolean {
  return (
    err instanceof ApiClientError &&
    (err.status === 404 || err.code === 'WORKSPACE_NOT_FOUND' || err.code === 'PLAN_NOT_FOUND')
  );
}

function isWorkspaceStillPresent(workspaceId: string): boolean {
  return (
    !isWorkspaceDeleting(workspaceId) &&
    useAppStore.getState().workspaces.some((w) => w.id === workspaceId)
  );
}

export function pruneDeletedWorkspaceFromRawInputs(raw: RawInputs, workspaceId: string): RawInputs {
  const removedChannelIds = new Set(
    raw.channels.filter((c) => c.workspaceId === workspaceId).map((c) => c.id),
  );
  const removedPlanIds = new Set(
    raw.plans.filter((p) => p.workspaceId === workspaceId).map((p) => p.id),
  );
  const keptPlans = raw.plans.filter((p) => p.workspaceId !== workspaceId);
  const keptPlanIds = new Set(keptPlans.map((p) => p.id));
  const { [workspaceId]: _dropRepo, ...repoPathByWorkspaceId } = raw.repoPathByWorkspaceId;
  const { [workspaceId]: _dropLessons, ...lessonsByWorkspaceId } = raw.lessonsByWorkspaceId;
  return {
    ...raw,
    workspaces: raw.workspaces.filter((w) => w.id !== workspaceId),
    repoPathByWorkspaceId,
    channels: raw.channels.filter((c) => c.workspaceId !== workspaceId),
    plans: keptPlans,
    planDetails: Object.fromEntries(
      Object.entries(raw.planDetails).filter(([id]) => keptPlanIds.has(id)),
    ),
    reviewByPlanId: Object.fromEntries(
      Object.entries(raw.reviewByPlanId).filter(([id]) => keptPlanIds.has(id)),
    ),
    diffFilesByPlanId: Object.fromEntries(
      Object.entries(raw.diffFilesByPlanId).filter(([id]) => keptPlanIds.has(id)),
    ),
    permissions: raw.permissions.filter((p) => p.workspaceId !== workspaceId),
    activeRuns: raw.activeRuns.filter(
      (r) =>
        (r.channelId === null || !removedChannelIds.has(r.channelId)) &&
        (r.planId === null || !removedPlanIds.has(r.planId)),
    ),
    lessonsByWorkspaceId,
    adversarialConflictPlanIds: raw.adversarialConflictPlanIds.filter((id) => keptPlanIds.has(id)),
  };
}

export async function loadRawInputs(args: {
  readonly api: ApiClient;
  readonly previous: RawInputs | null;
  readonly prevStatuses: Readonly<Record<InboxSourceKey, InboxSourceStatus>>;
  readonly prevCoverage: ActiveRunsCoverage | null;
  readonly nowIso: string;
  readonly scanPageBudget: number;
  readonly probeLimit: number;
  readonly hasSeededUnrefreshedCards: boolean;
}): Promise<{
  readonly raw: RawInputs;
  readonly partialError: string | null;
  readonly sourceStatuses: Readonly<Record<InboxSourceKey, InboxSourceStatus>>;
  readonly activeRunsCoverage: ActiveRunsCoverage | null;
  readonly activeRunsFresh: boolean;
}> {
  const {
    api,
    previous,
    prevStatuses,
    prevCoverage,
    nowIso,
    scanPageBudget,
    probeLimit,
    hasSeededUnrefreshedCards,
  } = args;
  const app = useAppStore.getState();
  const workspaces = app.workspaces.filter((ws) => !isWorkspaceDeleting(ws.id));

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
            if (!Array.isArray(r?.channels)) throw new Error('频道列表响应格式无效。');
            coreSuccessCount += 1;
            return r.channels;
          })
          .catch((err) => {
            if (isWorkspaceGoneError(err) || !isWorkspaceStillPresent(ws.id)) {
              return [] as Channel[];
            }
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
            if (!Array.isArray(r?.plans)) throw new Error('计划列表响应格式无效。');
            coreSuccessCount += 1;
            return r.plans;
          })
          .catch((err) => {
            if (isWorkspaceGoneError(err) || !isWorkspaceStillPresent(ws.id)) {
              return [] as ExecutionPlan[];
            }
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
        if (!Array.isArray(r?.requests)) throw new Error('权限列表响应格式无效。');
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
  const detailPlans = plans.filter(
    (p) => DETAIL_WORTHY_STATUSES.has(p.status) && isWorkspaceStillPresent(p.workspaceId),
  );
  const planDetails: Record<string, PlanDetailResponse> = {};
  await Promise.all(
    detailPlans.map(async (plan) => {
      try {
        const detail = await api.getPlan(plan.id);
        if (!Array.isArray(detail?.subtasks) || !Array.isArray(detail?.runs)) {
          throw new Error('计划详情响应格式无效。');
        }
        if (isWorkspaceStillPresent(plan.workspaceId)) {
          planDetails[plan.id] = detail;
        }
      } catch (err) {
        if (isWorkspaceGoneError(err) || !isWorkspaceStillPresent(plan.workspaceId)) {
          return;
        }
        planDetailsError ??= err;
        const cached = previous?.planDetails[plan.id];
        if (cached !== undefined) planDetails[plan.id] = cached;
      }
    }),
  );

  let reviewError: unknown = null;
  let diffError: unknown = null;
  const reviewByPlanId: Record<string, PlanReviewStateResponse> = {};
  const diffFilesByPlanId: Record<string, readonly DiffFileEntry[]> = {};
  const deliverablePlans = plans.filter(
    (p) => p.status === 'ready_to_merge' && isWorkspaceStillPresent(p.workspaceId),
  );
  await Promise.all(
    deliverablePlans.map(async (plan) => {
      try {
        const review = await api.getPlanReviewState(plan.id);
        if (isWorkspaceStillPresent(plan.workspaceId)) {
          reviewByPlanId[plan.id] = review;
        }
      } catch (err) {
        if (isWorkspaceGoneError(err) || !isWorkspaceStillPresent(plan.workspaceId)) {
          return;
        }
        reviewError ??= err;
        const cachedReview = previous?.reviewByPlanId[plan.id];
        if (cachedReview !== undefined) reviewByPlanId[plan.id] = cachedReview;
      }

      if (!isWorkspaceStillPresent(plan.workspaceId)) {
        return;
      }
      const kind = (workspaceKindById.get(plan.workspaceId) ?? 'git') as WorkspaceKind;
      const loadDiff = async (): Promise<readonly DiffFileEntry[]> => {
        const diff = await api.getPlanDiff(plan.id);
        return parsePlanDiffToScopedDiff(plan.workspaceId, kind, 'all_plan', diff).files;
      };
      try {
        let files = await loadDiff();
        for (
          let attempt = 0;
          attempt < EMPTY_DIFF_RETRY_ATTEMPTS &&
          files.length === 0 &&
          isWorkspaceStillPresent(plan.workspaceId);
          attempt += 1
        ) {
          await new Promise((r) => setTimeout(r, EMPTY_DIFF_RETRY_MS));
          if (!isWorkspaceStillPresent(plan.workspaceId)) {
            return;
          }
          files = await loadDiff();
        }
        if (isWorkspaceStillPresent(plan.workspaceId)) {
          diffFilesByPlanId[plan.id] = files;
        }
      } catch (err) {
        if (isWorkspaceGoneError(err) || !isWorkspaceStillPresent(plan.workspaceId)) {
          return;
        }
        diffError ??= err;
        const cachedDiff = previous?.diffFilesByPlanId[plan.id];
        if (cachedDiff !== undefined) diffFilesByPlanId[plan.id] = cachedDiff;
      }
    }),
  );

  let activeRunsError: unknown = null;
  let activeRuns: readonly ActiveRunFact[];
  let activeRunsCoverage: ActiveRunsCoverage | null = prevCoverage;
  let activeRunsFresh = false;
  let adversarialConflictPlanIds: readonly string[] = previous?.adversarialConflictPlanIds ?? [];
  try {
    const runsResult = await loadActiveRunFacts(
      api,
      previous?.activeRuns ?? [],
      scanPageBudget,
      probeLimit,
    );
    activeRuns = runsResult.facts;
    activeRunsCoverage = runsResult.coverage;
    adversarialConflictPlanIds = runsResult.adversarialConflictPlanIds;
    if (runsResult.probeError !== null) {
      activeRunsError = runsResult.probeError;
    } else {
      activeRunsFresh = true;
    }
  } catch (err) {
    activeRunsError = err;
    activeRuns = previous?.activeRuns ?? [];
  }

  let lessonsError: unknown = null;
  const lessonsByWorkspaceId: Record<string, readonly WorkspaceLesson[]> = {};
  const liveBeforeLessons = workspaces.filter((ws) => isWorkspaceStillPresent(ws.id));
  await Promise.all(
    liveBeforeLessons.map(async (ws) => {
      try {
        const res = await api.listWorkspaceLessons(ws.id, { status: 'promotion_ready' });
        if (isWorkspaceStillPresent(ws.id)) {
          lessonsByWorkspaceId[ws.id] = Array.isArray(res?.lessons) ? res.lessons : [];
        }
      } catch (err) {
        if (isWorkspaceGoneError(err) || !isWorkspaceStillPresent(ws.id)) {
          return;
        }
        if (
          err instanceof Error &&
          err.message.includes('Unhandled operation "listWorkspaceLessons"')
        ) {
          lessonsByWorkspaceId[ws.id] = previous?.lessonsByWorkspaceId[ws.id] ?? [];
          return;
        }
        lessonsError ??= err;
        const cached = previous?.lessonsByWorkspaceId[ws.id];
        if (cached !== undefined) lessonsByWorkspaceId[ws.id] = cached;
      }
    }),
  );

  const buildStatus = (key: InboxSourceKey, err: unknown): InboxSourceStatus =>
    err !== null
      ? {
          loading: false,
          error: errorMessage(err),
          lastSuccessAt: prevStatuses[key].lastSuccessAt,
          stale: previous !== null,
        }
      : { loading: false, error: null, lastSuccessAt: nowIso, stale: false };

  const nextStatuses: Record<InboxSourceKey, InboxSourceStatus> = {
    channels: buildStatus('channels', channelsError),
    plans: buildStatus('plans', plansError),
    permissions: buildStatus('permissions', permissionsError),
    planDetails: buildStatus('planDetails', planDetailsError),
    review: buildStatus('review', reviewError),
    diff: buildStatus('diff', diffError),
    activeRuns: buildStatus('activeRuns', activeRunsError),
  };

  const firstAnyError =
    firstCoreError ??
    planDetailsError ??
    reviewError ??
    diffError ??
    activeRunsError ??
    lessonsError;
  if (previous === null && firstAnyError !== null && hasSeededUnrefreshedCards) {
    throw firstAnyError;
  }
  const partialError =
    firstAnyError !== null
      ? `部分待办数据刷新失败（已保留上次已知状态）：${errorMessage(firstAnyError)}`
      : null;

  const liveWorkspaces = workspaces.filter((ws) => isWorkspaceStillPresent(ws.id));
  const liveWorkspaceIds = new Set(liveWorkspaces.map((ws) => ws.id));
  const removedChannelIds = new Set(
    channels.filter((c) => !liveWorkspaceIds.has(c.workspaceId)).map((c) => c.id),
  );
  const removedPlanIds = new Set(
    plans.filter((p) => !liveWorkspaceIds.has(p.workspaceId)).map((p) => p.id),
  );
  const liveChannels = channels.filter((c) => liveWorkspaceIds.has(c.workspaceId));
  const livePlans = plans.filter((p) => liveWorkspaceIds.has(p.workspaceId));
  const livePlanIds = new Set(livePlans.map((p) => p.id));
  const livePlanDetails: Record<string, PlanDetailResponse> = {};
  const liveReviewByPlanId: Record<string, PlanReviewStateResponse> = {};
  const liveDiffFilesByPlanId: Record<string, readonly DiffFileEntry[]> = {};
  for (const [planId, detail] of Object.entries(planDetails)) {
    if (livePlanIds.has(planId)) livePlanDetails[planId] = detail;
  }
  for (const [planId, rev] of Object.entries(reviewByPlanId)) {
    if (livePlanIds.has(planId)) liveReviewByPlanId[planId] = rev;
  }
  for (const [planId, diffFiles] of Object.entries(diffFilesByPlanId)) {
    if (livePlanIds.has(planId)) liveDiffFilesByPlanId[planId] = diffFiles;
  }
  const liveLessonsByWs: Record<string, readonly WorkspaceLesson[]> = {};
  for (const [wsId, list] of Object.entries(lessonsByWorkspaceId)) {
    if (liveWorkspaceIds.has(wsId)) liveLessonsByWs[wsId] = list;
  }
  const livePermissions = permissions.filter(
    (p) => p.workspaceId == null || liveWorkspaceIds.has(p.workspaceId),
  );
  const liveActiveRuns = activeRuns.filter(
    (r) =>
      (r.channelId === null || !removedChannelIds.has(r.channelId)) &&
      (r.planId === null || !removedPlanIds.has(r.planId)),
  );

  return {
    raw: {
      now: nowIso,
      workspaces: liveWorkspaces.map((ws) => ({ id: ws.id, name: ws.name, kind: ws.kind })),
      repoPathByWorkspaceId: Object.fromEntries(liveWorkspaces.map((ws) => [ws.id, ws.repoPath])),
      channels: liveChannels,
      plans: livePlans,
      planDetails: livePlanDetails,
      reviewByPlanId: liveReviewByPlanId,
      diffFilesByPlanId: liveDiffFilesByPlanId,
      permissions: livePermissions,
      rosterAgents: app.rosterAgents,
      activeRuns: liveActiveRuns,
      lessonsByWorkspaceId: liveLessonsByWs,
      adversarialConflictPlanIds: adversarialConflictPlanIds.filter((id) => livePlanIds.has(id)),
    },
    partialError,
    sourceStatuses: nextStatuses,
    activeRunsCoverage,
    activeRunsFresh,
  };
}
