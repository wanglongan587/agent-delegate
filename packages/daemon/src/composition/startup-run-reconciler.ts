import {
  type AdapterId,
  AdapterIdSchema,
  type SafeSessionId,
  SafeSessionIdSchema,
} from '@agent-delegate/contracts';
import { INTERRUPTED_RUN_ERROR_MESSAGE } from '../application/runs/index.js';
import type { DaemonServeConfigureContext } from '../cli/daemon-serve-runtime.js';

export interface InterruptedChannelRunsReconciliationResult {
  readonly reconciledProcessRunIds: readonly string[];
  readonly reconciledRunIds: readonly string[];
  readonly reconciledAgentTurnRunIds: readonly string[];
  readonly reconciledGroupChannelIds: readonly string[];
}

export function reconcileInterruptedChannelRunsOnStartup(input: {
  readonly store: DaemonServeConfigureContext['store'];
  readonly eventBus: DaemonServeConfigureContext['eventBus'];
  readonly now?: () => string;
}): InterruptedChannelRunsReconciliationResult {
  if (!input.store.isOpen) {
    return {
      reconciledProcessRunIds: [],
      reconciledRunIds: [],
      reconciledAgentTurnRunIds: [],
      reconciledGroupChannelIds: [],
    };
  }

  const now = input.now?.() ?? new Date().toISOString();
  const reconciledProcessRunIds: string[] = [];

  for (const row of input.store.repos.processRuns.listNonTerminal()) {
    const newStatus = row.stopRequested ? 'stopped' : 'failed';
    const updated = input.store.repos.processRuns.markFinished(row.id, {
      status: newStatus,
      finishedAt: now,
    });
    if (updated !== null) {
      reconciledProcessRunIds.push(row.id);
    }
  }

  interface OpenRunInfo {
    readonly runId: string;
    readonly sessionId: string;
    readonly adapterId: AdapterId;
    readonly workspaceId: string | null;
    readonly channelId: string | null;
  }
  interface OpenAgentTurnInfo {
    readonly runId: string;
    readonly sessionId: SafeSessionId;
    readonly workspaceId: string | null;
    readonly channelId: string | null;
  }
  interface OpenGroupTurnInfo {
    readonly channelId: string;
    readonly workspaceId: string | null;
    readonly runId: string | null;
    readonly rosterAgentId: string | null;
    readonly sessionId: string | null;
    readonly adapterId: AdapterId | null;
  }

  const openRuns = new Map<string, OpenRunInfo>();
  const openAgentTurns = new Map<string, OpenAgentTurnInfo>();
  const openGroupTurns = new Map<string, OpenGroupTurnInfo>();

  let cursor = 0;
  for (;;) {
    const page = input.store.repos.eventsLog.listAfterSeq(cursor, { limit: 1000 });
    if (page.length === 0) {
      break;
    }
    for (const ev of page) {
      cursor = ev.seq_id;
      const payload =
        typeof ev.payload === 'object' && ev.payload !== null && !Array.isArray(ev.payload)
          ? (ev.payload as Record<string, unknown>)
          : null;
      if (payload === null) {
        continue;
      }

      if (
        ev.event_type === 'run.starting' ||
        ev.event_type === 'run.running' ||
        ev.event_type === 'run.awaiting_permission'
      ) {
        const runId = typeof payload['runId'] === 'string' ? payload['runId'] : ev.run_id;
        const sessionId = typeof payload['sessionId'] === 'string' ? payload['sessionId'] : null;
        const parsedAdapter = AdapterIdSchema.safeParse(payload['adapterId']);
        if (runId && sessionId && parsedAdapter.success) {
          openRuns.set(runId, {
            runId,
            sessionId,
            adapterId: parsedAdapter.data,
            workspaceId: ev.workspace_id,
            channelId: ev.channel_id,
          });
        }
      } else if (
        ev.event_type === 'run.completed' ||
        ev.event_type === 'run.failed' ||
        ev.event_type === 'run.aborted' ||
        ev.event_type === 'run.timed_out'
      ) {
        const runId = typeof payload['runId'] === 'string' ? payload['runId'] : ev.run_id;
        if (runId) {
          openRuns.delete(runId);
        }
      } else if (ev.event_type === 'agent.turn_started') {
        const runId = typeof payload['runId'] === 'string' ? payload['runId'] : ev.run_id;
        const parsedSession = SafeSessionIdSchema.safeParse(payload['sessionId']);
        if (runId && parsedSession.success) {
          openAgentTurns.set(runId, {
            runId,
            sessionId: parsedSession.data,
            workspaceId: ev.workspace_id,
            channelId: ev.channel_id,
          });
        }
      } else if (
        ev.event_type === 'agent.turn_completed' ||
        ev.event_type === 'agent.turn_failed'
      ) {
        const runId = typeof payload['runId'] === 'string' ? payload['runId'] : ev.run_id;
        if (runId) {
          openAgentTurns.delete(runId);
        }
      } else if (ev.event_type === 'group.turn_state') {
        const channelId =
          typeof payload['channelId'] === 'string' ? payload['channelId'] : ev.channel_id;
        const state = payload['state'];
        if (!channelId) {
          continue;
        }
        if (state === 'started') {
          const parsedAdapter = AdapterIdSchema.safeParse(payload['adapterId']);
          openGroupTurns.set(channelId, {
            channelId,
            workspaceId: ev.workspace_id,
            runId: typeof payload['runId'] === 'string' ? payload['runId'] : ev.run_id,
            rosterAgentId:
              typeof payload['rosterAgentId'] === 'string' ? payload['rosterAgentId'] : null,
            sessionId: typeof payload['sessionId'] === 'string' ? payload['sessionId'] : null,
            adapterId: parsedAdapter.success ? parsedAdapter.data : null,
          });
        } else if (state === 'completed' || state === 'failed' || state === 'idle') {
          openGroupTurns.delete(channelId);
        }
      }
    }
    if (page.length < 1000) {
      break;
    }
  }

  const reconciledRunIds: string[] = [];
  for (const entry of openRuns.values()) {
    const linkedProcess =
      input.store.repos.processRuns.findById(entry.runId) ??
      input.store.repos.processRuns.findById(`${entry.runId}_appsrv`) ??
      input.store.repos.processRuns.findById(`${entry.runId}_serve`) ??
      input.store.repos.processRuns.findById(`${entry.runId}_acp`);
    const terminalStatus = linkedProcess?.status === 'stopped' ? 'aborted' : 'failed';
    input.eventBus.publish({
      event_type: `run.${terminalStatus}`,
      run_id: entry.runId,
      workspace_id: entry.workspaceId ?? undefined,
      channel_id: entry.channelId ?? undefined,
      created_at: now,
      payload: {
        runId: entry.runId,
        sessionId: entry.sessionId,
        adapterId: entry.adapterId,
        status: terminalStatus,
        error: INTERRUPTED_RUN_ERROR_MESSAGE,
      },
    });
    reconciledRunIds.push(entry.runId);
  }

  const reconciledAgentTurnRunIds: string[] = [];
  for (const entry of openAgentTurns.values()) {
    input.eventBus.publishCanonicalAgentEvent(
      {
        type: 'turn_failed',
        runId: entry.runId,
        sessionId: entry.sessionId,
        timestamp: now,
        reason: 'error',
        message: INTERRUPTED_RUN_ERROR_MESSAGE,
      },
      {
        workspace_id: entry.workspaceId ?? undefined,
        channel_id: entry.channelId ?? undefined,
      },
    );
    reconciledAgentTurnRunIds.push(entry.runId);
  }

  const reconciledGroupChannelIds: string[] = [];
  for (const entry of openGroupTurns.values()) {
    const channel = input.store.repos.channels.findById(entry.channelId);
    if (channel === null || channel.type !== 'group') {
      continue;
    }
    input.eventBus.publish({
      event_type: 'group.turn_state',
      workspace_id: channel.workspaceId,
      channel_id: channel.id,
      ...(entry.runId !== null ? { run_id: entry.runId } : {}),
      created_at: now,
      payload: {
        channelId: channel.id,
        state: 'failed',
        ...(entry.rosterAgentId !== null ? { rosterAgentId: entry.rosterAgentId } : {}),
        ...(entry.runId !== null ? { runId: entry.runId } : {}),
        ...(entry.sessionId !== null ? { sessionId: entry.sessionId } : {}),
        ...(entry.adapterId !== null ? { adapterId: entry.adapterId } : {}),
        error: INTERRUPTED_RUN_ERROR_MESSAGE,
        failureReason: 'error',
      },
    });
    input.eventBus.publish({
      event_type: 'group.turn_state',
      workspace_id: channel.workspaceId,
      channel_id: channel.id,
      created_at: now,
      payload: {
        channelId: channel.id,
        state: 'idle',
      },
    });
    reconciledGroupChannelIds.push(channel.id);
  }

  return {
    reconciledProcessRunIds,
    reconciledRunIds,
    reconciledAgentTurnRunIds,
    reconciledGroupChannelIds,
  };
}
