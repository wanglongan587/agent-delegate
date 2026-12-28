import type { AdapterId, EventEnvelope, UsageUpdatedEvent } from '@agent-delegate/contracts';
import { applyCatalogAndWorkspaceEvent } from './app-event-reducer-01.js';
import {
  type AppStoreActions,
  type AppStoreSliceContext,
  isObjectRecord,
} from './app-store-types.js';

function extractUsageEvent(event: EventEnvelope): UsageUpdatedEvent | null {
  if (event.event_type === 'agent.usage_updated' && isObjectRecord(event.payload)) {
    const p = event.payload;
    if (
      p['type'] === 'usage_updated' &&
      typeof p['runId'] === 'string' &&
      typeof p['inputTokens'] === 'number' &&
      typeof p['outputTokens'] === 'number'
    ) {
      return p as UsageUpdatedEvent;
    }
  }
  if (event.event_type === 'subtask_run.output' && isObjectRecord(event.payload)) {
    const inner = event.payload['event'];
    if (
      isObjectRecord(inner) &&
      inner['type'] === 'usage_updated' &&
      typeof inner['runId'] === 'string' &&
      typeof inner['inputTokens'] === 'number' &&
      typeof inner['outputTokens'] === 'number'
    ) {
      return inner as UsageUpdatedEvent;
    }
  }
  return null;
}

function extractTurnStartedRunId(event: EventEnvelope): string | null {
  if (event.event_type === 'agent.turn_started' && isObjectRecord(event.payload)) {
    const runId = event.payload['runId'];
    return typeof runId === 'string' ? runId : null;
  }
  if (event.event_type === 'subtask_run.output' && isObjectRecord(event.payload)) {
    const inner = event.payload['event'];
    if (isObjectRecord(inner) && inner['type'] === 'turn_started') {
      const runId = inner['runId'];
      return typeof runId === 'string' ? runId : null;
    }
  }
  return null;
}

export function buildAppEventReducerSlice(
  ctx: AppStoreSliceContext,
): Pick<AppStoreActions, 'handleDomainEvent' | 'handleReplayTruncated'> {
  const { deps, set, get } = ctx;

  return {
    handleDomainEvent(event) {
      set((state) => ({
        latestSeqId: Math.max(state.latestSeqId, event.seq_id),
      }));

      applyCatalogAndWorkspaceEvent(ctx, event);

      const payload = event.payload;
      if (event.event_type.startsWith('run.') && isObjectRecord(payload)) {
        const adapterId = payload['adapterId'] as AdapterId | undefined;
        const status = payload['status'];
        const runtimeRunId =
          typeof payload['runId'] === 'string'
            ? payload['runId']
            : typeof event.run_id === 'string'
              ? event.run_id
              : null;
        if (adapterId && typeof status === 'string') {
          set((state) => {
            if (state.runtimeStatus === null) {
              return state;
            }
            const isStarting = status === 'queued' || status === 'starting';
            const isTerminal =
              status === 'completed' ||
              status === 'failed' ||
              status === 'aborted' ||
              status === 'stopped' ||
              status === 'timed_out';
            if (!isStarting && !isTerminal) {
              return state;
            }

            let delta: number;
            if (isStarting) {
              if (
                event.seq_id <= state.runtimeStatusBaselineSeqId ||
                runtimeRunId === null ||
                ctx.trackedRuntimeRunIds.has(runtimeRunId) ||
                ctx.finishedRuntimeRunIds.has(runtimeRunId)
              ) {
                return state;
              }
              ctx.trackedRuntimeRunIds.add(runtimeRunId);
              delta = 1;
            } else {
              if (runtimeRunId !== null) {
                ctx.trackedRuntimeRunIds.delete(runtimeRunId);
                ctx.finishedRuntimeRunIds.add(runtimeRunId);
              }
              delta = -1;
            }

            const prevAdapterCount = state.runtimeStatus.perAdapterActive[adapterId] ?? 0;
            const nextAdapterCount = Math.max(0, prevAdapterCount + delta);
            const nextActiveRuns = Math.max(0, state.runtimeStatus.activeRuns + delta);
            return {
              runtimeStatus: {
                ...state.runtimeStatus,
                activeRuns: nextActiveRuns,
                perAdapterActive: {
                  ...state.runtimeStatus.perAdapterActive,
                  [adapterId]: nextAdapterCount,
                },
                latestSeqId: Math.max(state.runtimeStatus.latestSeqId, event.seq_id),
              },
            };
          });
        }
      }

      if (event.event_type === 'agent.turn_completed' || event.event_type === 'agent.turn_failed') {
        void get()
          .refreshWorkspaces()
          .catch(() => {});
      }

      if (
        event.event_type === 'agent.turn_failed' &&
        isObjectRecord(payload) &&
        payload['reason'] === 'rate_limited'
      ) {
        void get()
          .loadDriversModels(true)
          .catch(() => {});
        void get()
          .refreshRuntimeStatus(false)
          .catch(() => {});
      }

      const turnStartedRunId = extractTurnStartedRunId(event);
      if (turnStartedRunId !== null) {
        set((state) => {
          if (state.runtimeStatus === null || event.seq_id <= state.runtimeStatusBaselineSeqId) {
            return state;
          }
          const prev = state.runUsageWatermarks[turnStartedRunId] ?? {
            inputTokens: 0,
            outputTokens: 0,
            turnCounted: false,
          };
          if (prev.turnCounted) {
            return state;
          }
          return {
            runUsageWatermarks: {
              ...state.runUsageWatermarks,
              [turnStartedRunId]: { ...prev, turnCounted: true },
            },
            runtimeStatus: {
              ...state.runtimeStatus,
              usage: {
                ...state.runtimeStatus.usage,
                turns: state.runtimeStatus.usage.turns + 1,
              },
              latestSeqId: Math.max(state.runtimeStatus.latestSeqId, event.seq_id),
            },
          };
        });
      }

      const usageEvent = extractUsageEvent(event);
      if (usageEvent !== null) {
        set((state) => {
          if (state.runtimeStatus === null || event.seq_id <= state.runtimeStatusBaselineSeqId) {
            return state;
          }
          const prev = state.runUsageWatermarks[usageEvent.runId] ?? {
            inputTokens: 0,
            outputTokens: 0,
            turnCounted: false,
          };
          const safeIn =
            Number.isFinite(usageEvent.inputTokens) && usageEvent.inputTokens >= 0
              ? Math.trunc(usageEvent.inputTokens)
              : 0;
          const safeOut =
            Number.isFinite(usageEvent.outputTokens) && usageEvent.outputTokens >= 0
              ? Math.trunc(usageEvent.outputTokens)
              : 0;
          const nextIn = Math.max(prev.inputTokens, safeIn);
          const nextOut = Math.max(prev.outputTokens, safeOut);
          const deltaIn = nextIn - prev.inputTokens;
          const deltaOut = nextOut - prev.outputTokens;
          if (deltaIn === 0 && deltaOut === 0) {
            return state;
          }
          return {
            runUsageWatermarks: {
              ...state.runUsageWatermarks,
              [usageEvent.runId]: {
                ...prev,
                inputTokens: nextIn,
                outputTokens: nextOut,
              },
            },
            runtimeStatus: {
              ...state.runtimeStatus,
              usage: {
                ...state.runtimeStatus.usage,
                inputTokens: state.runtimeStatus.usage.inputTokens + deltaIn,
                outputTokens: state.runtimeStatus.usage.outputTokens + deltaOut,
                totalTokens: state.runtimeStatus.usage.totalTokens + deltaIn + deltaOut,
              },
              latestSeqId: Math.max(state.runtimeStatus.latestSeqId, event.seq_id),
            },
          };
        });
      }
    },

    async handleReplayTruncated() {
      if (ctx.activeResyncPromise !== null) {
        ctx.resyncQueued = true;
        return ctx.activeResyncPromise;
      }
      const runPass = async (): Promise<void> => {
        const state = get();
        const wsId = state.selectedWorkspaceId;
        const selectedChId = deps.getSelectedChannelId?.() ?? undefined;
        const tasks: Array<Promise<unknown>> = [
          get()
            .refreshPendingPermissions()
            .catch(() => {}),
        ];
        if (wsId !== null) {
          const ws = state.workspaces.find((w) => w.id === wsId) ?? null;
          if (ws?.kind === 'git') {
            tasks.push(
              get()
                .loadWorkspaceWorktrees(wsId)
                .catch(() => {}),
            );
          }
          if (ws?.kind !== 'virtual') {
            tasks.push(
              get()
                .loadWorkspaceDiff(wsId, {
                  scope: 'working_tree',
                  ...(selectedChId !== undefined ? { channelId: selectedChId } : {}),
                  ...(state.diffPaneCollapsed ? { statOnly: true } : {}),
                })
                .catch(() => {}),
            );
          }
        }
        if (deps.onReplayTruncated !== undefined) {
          tasks.push(Promise.resolve(deps.onReplayTruncated(wsId)).catch(() => {}));
        }
        await Promise.all(tasks);
      };

      ctx.activeResyncPromise = (async () => {
        try {
          do {
            ctx.resyncQueued = false;
            await runPass();
          } while (ctx.resyncQueued);
        } finally {
          ctx.activeResyncPromise = null;
        }
      })();
      return ctx.activeResyncPromise;
    },
  };
}
