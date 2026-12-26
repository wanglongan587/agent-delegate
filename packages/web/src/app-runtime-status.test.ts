import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import type { EventEnvelope, RuntimeStatusResponse } from '@agent-delegate/contracts';
import { createAppStore } from './client/shared/state/app-store.js';
import type { ApiClient } from './client/shared/api/api-client.js';

function runtimeStatus(activeRuns: number, latestSeqId: number): RuntimeStatusResponse {
  return {
    activeRuns,
    globalMaxParallel: 4,
    perAdapterActive: { 'claude-code': 0, codex: activeRuns, opencode: 0, pi: 0, antigravity: 0 },
    codexQuota: null,
    usage: { inputTokens: 0, outputTokens: 0, totalTokens: 0, turns: 0 },
    latestSeqId,
    activePlanRuns: 0,
  };
}

function runEvent(
  eventType: string,
  status: string,
  runId: string,
  seqId: number,
): EventEnvelope {
  return {
    seq_id: seqId,
    event_type: eventType,
    workspace_id: 'ws_1',
    channel_id: 'ch_1',
    run_id: runId,
    created_at: new Date().toISOString(),
    payload: { runId, adapterId: 'codex', status },
  };
}

describe('runtime status convergence', () => {
  it('settles a terminal frame that arrives after a status refresh advanced the replay baseline', () => {
    const store = createAppStore({
      getApiClient: () => ({}) as ApiClient,
      notificationAutoDismissMs: 0,
    });
    store.setState({
      runtimeStatus: runtimeStatus(1, 28),
      runtimeStatusBaselineSeqId: 28,
    });

    store.getState().handleDomainEvent(runEvent('run.failed', 'failed', 'run_1', 28));

    assert.equal(store.getState().runtimeStatus?.activeRuns, 0);
    assert.equal(store.getState().runtimeStatus?.perAdapterActive.codex, 0);
  });

  it('counts a repeated starting frame once and is idempotent across terminal duplicates', () => {
    const store = createAppStore({
      getApiClient: () => ({}) as ApiClient,
      notificationAutoDismissMs: 0,
    });
    store.setState({
      runtimeStatus: runtimeStatus(0, 0),
      runtimeStatusBaselineSeqId: 0,
    });

    store.getState().handleDomainEvent(runEvent('run.starting', 'starting', 'run_2', 1));
    store.getState().handleDomainEvent(runEvent('run.starting', 'starting', 'run_2', 1));
    assert.equal(store.getState().runtimeStatus?.activeRuns, 1);

    store.getState().handleDomainEvent(runEvent('run.completed', 'completed', 'run_2', 2));
    store.getState().handleDomainEvent(runEvent('run.completed', 'completed', 'run_2', 2));
    assert.equal(store.getState().runtimeStatus?.activeRuns, 0);
    assert.equal(store.getState().runtimeStatus?.perAdapterActive.codex, 0);
  });
});