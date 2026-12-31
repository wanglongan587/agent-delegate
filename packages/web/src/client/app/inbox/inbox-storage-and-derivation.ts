import type { PermissionRequestRecord } from '@agent-delegate/contracts';
import {
  type BriefFact,
  deriveBrief,
  deriveInbox,
  isStalled,
  isTerminalRunStatus,
  type InboxCard,
  type InboxModel,
} from '../../shared/lib/inbox-model.js';
import { useAppStore } from '../../shared/state/app-store.js';
import type { PermissionLifecycleEntry } from '../../shared/state/inbox-bridge.js';
import type { RawInputs } from './inbox-active-runs-loader.js';

export const REFRESH_DEBOUNCE_MS = 1200;
export const TICK_INTERVAL_MS = 30_000;
const SNOOZE_DURATION_MS = 30 * 60_000;
export const LAST_ACTIVE_KEY = 'ad:last-active-at';
const DISMISSED_KEY = 'ad:inbox-dismissed';
const SNOOZED_KEY = 'ad:inbox-snoozed';
export const AWAY_MINUTES_FOR_LANDING = 30;

export const NON_REFRESH_EVENT_TYPES: ReadonlySet<string> = new Set([
  'agent.text_delta',
  'agent.thinking_delta',
  'agent.tool_call_updated',
  'agent.usage_updated',
  'subtask_run.output',
]);

export const EMPTY_MODEL: InboxModel = {
  cards: [],
  blocking: [],
  later: [],
  running: [],
  presenceByChannelId: {},
  attentionCount: 0,
};

export function readStorage(key: string): string | null {
  try {
    return globalThis.localStorage?.getItem(key) ?? null;
  } catch {
    return null;
  }
}

export function writeStorage(key: string, value: string): void {
  try {
    globalThis.localStorage?.setItem(key, value);
  } catch {
    // Storage unavailable (e.g. private browsing) falls back to in-session state.
  }
}

export function readDismissed(): string[] {
  const raw = readStorage(DISMISSED_KEY);
  if (raw === null) return [];
  try {
    const parsed: unknown = JSON.parse(raw);
    return Array.isArray(parsed) ? parsed.filter((v): v is string => typeof v === 'string') : [];
  } catch {
    return [];
  }
}

export function readSnoozed(): Record<string, number> {
  const raw = readStorage(SNOOZED_KEY);
  if (raw === null) return {};
  try {
    const parsed: unknown = JSON.parse(raw);
    if (typeof parsed !== 'object' || parsed === null || Array.isArray(parsed)) return {};
    const out: Record<string, number> = {};
    for (const [k, v] of Object.entries(parsed)) {
      if (typeof v === 'number' && Number.isFinite(v)) out[k] = v;
    }
    return out;
  } catch {
    return {};
  }
}

export function filterResolvedPermissions(
  permissions: readonly PermissionRequestRecord[],
  lifecycleById: Readonly<Record<string, PermissionLifecycleEntry>>,
): readonly PermissionRequestRecord[] {
  return permissions.filter((p) => lifecycleById[p.requestId]?.status !== 'resolved');
}

export function pruneResolvedPermissionFromModel(model: InboxModel, requestId: string): InboxModel {
  const targetCardId = `permission:${requestId}`;
  if (!model.cards.some((c) => c.id === targetCardId)) {
    return model;
  }
  const cards = model.cards.filter((c) => c.id !== targetCardId);
  const blocking = model.blocking.filter((c) => c.id !== targetCardId);
  const later = model.later.filter((c) => c.id !== targetCardId);
  const presenceByChannelId: Record<string, 'attend' | 'run' | 'done'> = {};
  for (const row of model.running) {
    if (row.channelId !== null) presenceByChannelId[row.channelId] = 'run';
  }
  for (const card of blocking) {
    if (card.channelId !== null) presenceByChannelId[card.channelId] = 'attend';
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

export function pruneFinishedRunFromModel(model: InboxModel, runId: string): InboxModel {
  const stalledCardId = `stalled:${runId}`;
  const hasRunning = model.running.some((row) => row.runId === runId);
  const hasStalled = model.cards.some((card) => card.id === stalledCardId);
  if (!hasRunning && !hasStalled) {
    return model;
  }
  const running = hasRunning ? model.running.filter((row) => row.runId !== runId) : model.running;
  const cards = hasStalled ? model.cards.filter((c) => c.id !== stalledCardId) : model.cards;
  const blocking = hasStalled
    ? model.blocking.filter((c) => c.id !== stalledCardId)
    : model.blocking;
  const later = hasStalled ? model.later.filter((c) => c.id !== stalledCardId) : model.later;
  const presenceByChannelId: Record<string, 'attend' | 'run' | 'done'> = {};
  for (const row of running) {
    if (row.channelId !== null) presenceByChannelId[row.channelId] = 'run';
  }
  for (const card of blocking) {
    if (card.channelId !== null) presenceByChannelId[card.channelId] = 'attend';
  }
  return {
    ...model,
    running,
    cards,
    blocking,
    later,
    attentionCount: blocking.length,
    presenceByChannelId,
  };
}

export function extractTerminalRunIdFromEvent(event: {
  readonly event_type: string;
  readonly run_id: string | null;
  readonly payload?: unknown;
}): string | null {
  if (
    event.event_type !== 'run.completed' &&
    event.event_type !== 'run.failed' &&
    event.event_type !== 'run.aborted' &&
    event.event_type !== 'run.timed_out'
  ) {
    return null;
  }
  const payload = event.payload as Record<string, unknown> | null | undefined;
  if (typeof payload?.['runId'] === 'string' && payload['runId'].length > 0) {
    return payload['runId'];
  }
  return typeof event.run_id === 'string' && event.run_id.length > 0 ? event.run_id : null;
}

export function reconcileSnoozedAndDismissed(args: {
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
    if (
      args.activeRunsFresh &&
      cardId.startsWith('stalled:') &&
      !activeStalledCardIds.has(cardId)
    ) {
      changed = true;
      continue;
    }
    nextSnoozed[cardId] = until;
  }

  let nextDismissed = args.dismissed;
  if (args.activeRunsFresh) {
    const filtered = args.dismissed.filter((cardId) =>
      cardId.startsWith('stalled:') ? activeStalledCardIds.has(cardId) : true,
    );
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

export function deriveFromRaw(
  raw: RawInputs,
  dismissed: readonly string[],
  snoozedUntilByCardId: Readonly<Record<string, number>>,
  lifecycleById: Readonly<Record<string, PermissionLifecycleEntry>>,
  nowMs: number,
): InboxModel {
  const effectiveDismissed = [...new Set([...dismissed, ...Object.keys(snoozedUntilByCardId)])];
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
    interactiveApprovalByAdapter: Object.fromEntries(
      (useAppStore.getState().doctorReport?.adapters ?? []).map((a) => [
        a.adapterId,
        a.capabilities?.interactiveApproval,
      ]),
    ),
    dismissed: effectiveDismissed,
  });
}

export function deriveBriefFromRaw(args: {
  readonly nowIso: string;
  readonly awaySince: string;
  readonly model: InboxModel;
  readonly raw: RawInputs | null;
}): BriefFact | null {
  return deriveBrief({
    now: args.nowIso,
    awaySince: args.awaySince,
    model: args.model,
    ...(args.raw !== null
      ? {
          plans: args.raw.plans,
          planDetails: args.raw.planDetails,
          reviewByPlanId: args.raw.reviewByPlanId,
          diffFilesByPlanId: args.raw.diffFilesByPlanId,
          permissions: args.raw.permissions,
          lessonsByWorkspaceId: args.raw.lessonsByWorkspaceId,
          adversarialConflictPlanIds: args.raw.adversarialConflictPlanIds,
        }
      : {}),
  });
}

interface ResolvedHistoryItem {
  readonly card: InboxCard;
  readonly outcome: string;
  readonly resolvedAt: string;
}

export function computeDismissState(args: {
  readonly cardId: string;
  readonly nowMs: number;
  readonly rawInputs: RawInputs | null;
  readonly model: InboxModel;
  readonly dismissed: readonly string[];
  readonly snoozedUntilByCardId: Readonly<Record<string, number>>;
  readonly permissionLifecycleById: Readonly<Record<string, PermissionLifecycleEntry>>;
  readonly resolvedHistory: readonly ResolvedHistoryItem[];
}): {
  readonly model?: InboxModel;
  readonly dismissed?: readonly string[];
  readonly snoozedUntilByCardId?: Readonly<Record<string, number>>;
  readonly activeSnoozedCardIds?: readonly string[];
  readonly resolvedHistory?: readonly ResolvedHistoryItem[];
} {
  const existingCard = args.model.cards.find((c) => c.id === args.cardId);
  const nowIso = new Date(args.nowMs).toISOString();

  if (args.cardId.startsWith('stalled:')) {
    const nextSnoozed = {
      ...args.snoozedUntilByCardId,
      [args.cardId]: args.nowMs + SNOOZE_DURATION_MS,
    };
    writeStorage(SNOOZED_KEY, JSON.stringify(nextSnoozed));
    const nextActiveSnoozed = Object.keys(nextSnoozed).filter(
      (id) =>
        args.rawInputs?.activeRuns.some(
          (r) =>
            !isTerminalRunStatus(r.status) && `stalled:${r.runId}` === id && isStalled(r, nowIso),
        ) ?? id === args.cardId,
    );
    const nextModel =
      args.rawInputs !== null
        ? deriveFromRaw(
            args.rawInputs,
            args.dismissed,
            nextSnoozed,
            args.permissionLifecycleById,
            args.nowMs,
          )
        : undefined;
    return {
      snoozedUntilByCardId: nextSnoozed,
      activeSnoozedCardIds: nextActiveSnoozed,
      ...(nextModel !== undefined ? { model: nextModel } : {}),
      ...(existingCard !== undefined
        ? {
            resolvedHistory: [
              { card: existingCard, outcome: '已暂缓提醒（30 分钟）', resolvedAt: nowIso },
              ...args.resolvedHistory.filter((entry) => entry.card.id !== args.cardId),
            ].slice(0, 50),
          }
        : {}),
    };
  }

  const next = [...new Set([...args.dismissed, args.cardId])];
  writeStorage(DISMISSED_KEY, JSON.stringify(next));
  const nextModel =
    args.rawInputs !== null
      ? deriveFromRaw(
          args.rawInputs,
          next,
          args.snoozedUntilByCardId,
          args.permissionLifecycleById,
          args.nowMs,
        )
      : undefined;
  return {
    dismissed: next,
    ...(nextModel !== undefined ? { model: nextModel } : {}),
    ...(existingCard !== undefined
      ? {
          resolvedHistory: [
            { card: existingCard, outcome: '已确认忽略', resolvedAt: nowIso },
            ...args.resolvedHistory.filter((entry) => entry.card.id !== args.cardId),
          ].slice(0, 50),
        }
      : {}),
  };
}

export function computeRestoreSnoozedState(args: {
  readonly cardId?: string;
  readonly nowMs: number;
  readonly rawInputs: RawInputs | null;
  readonly dismissed: readonly string[];
  readonly snoozedUntilByCardId: Readonly<Record<string, number>>;
  readonly permissionLifecycleById: Readonly<Record<string, PermissionLifecycleEntry>>;
}): {
  readonly model?: InboxModel;
  readonly dismissed: readonly string[];
  readonly snoozedUntilByCardId: Readonly<Record<string, number>>;
  readonly activeSnoozedCardIds: readonly string[];
} {
  let nextSnoozed: Record<string, number>;
  let nextDismissed: string[];
  if (args.cardId !== undefined) {
    nextSnoozed = { ...args.snoozedUntilByCardId };
    delete nextSnoozed[args.cardId];
    nextDismissed = args.dismissed.filter((id) => id !== args.cardId);
  } else {
    nextSnoozed = {};
    nextDismissed = args.dismissed.filter((id) => !id.startsWith('stalled:'));
  }
  writeStorage(SNOOZED_KEY, JSON.stringify(nextSnoozed));
  writeStorage(DISMISSED_KEY, JSON.stringify(nextDismissed));
  if (args.rawInputs !== null) {
    const reconciled = reconcileSnoozedAndDismissed({
      raw: args.rawInputs,
      dismissed: nextDismissed,
      snoozedUntilByCardId: nextSnoozed,
      nowMs: args.nowMs,
      activeRunsFresh: false,
    });
    const model = deriveFromRaw(
      args.rawInputs,
      reconciled.dismissed,
      reconciled.snoozedUntilByCardId,
      args.permissionLifecycleById,
      args.nowMs,
    );
    return {
      dismissed: reconciled.dismissed,
      snoozedUntilByCardId: reconciled.snoozedUntilByCardId,
      activeSnoozedCardIds: reconciled.activeSnoozedCardIds,
      model,
    };
  }
  return {
    dismissed: nextDismissed,
    snoozedUntilByCardId: nextSnoozed,
    activeSnoozedCardIds: [],
  };
}
