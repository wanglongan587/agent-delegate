import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import type { EventEnvelope, ProcessRunRecord } from '@agent-delegate/contracts';
import { INTERRUPTED_RUN_ERROR_MESSAGE } from './run-policy.js';
import {
  reconstructRecoveredRunDetailFromHistory,
  selectMostRecentProcessRun,
} from './run-recovery.js';

function makeProc(
  id: string,
  startedAt: string,
  status: ProcessRunRecord['status'] = 'completed',
): ProcessRunRecord {
  return {
    id,
    backend: 'process_group',
    status,
    pid: 1234,
    pgid: 1234,
    bootId: null,
    processStartTicks: null,
    systemdUnit: null,
    command: ['codex'],
    cwd: '/tmp/ws',
    logPath: `/tmp/logs/${id}/agent.jsonl`,
    stderrPath: `/tmp/logs/${id}/stderr.log`,
    stopRequested: status === 'stopped',
    exitCode: 0,
    signal: null,
    startedAt,
    finishedAt: startedAt,
  };
}

function makeEnv(
  seq: number,
  eventType: string,
  payload: unknown,
  createdAt: string,
  runId: string | null = 'run_1',
): EventEnvelope {
  return {
    seq_id: seq,
    event_type: eventType,
    workspace_id: null,
    channel_id: null,
    run_id: runId,
    payload,
    created_at: createdAt,
  };
}

describe('domain/runs/run-recovery', () => {
  it('selects the most recently started non-null ProcessRunRecord', () => {
    assert.equal(selectMostRecentProcessRun([null, null]), null);
    const p1 = makeProc('r1', '2026-01-01T00:00:01.000Z');
    const p2 = makeProc('r1_appsrv', '2026-01-01T00:00:05.000Z');
    const p0 = makeProc('r1_old', '2026-01-01T00:00:00.000Z');
    assert.equal(selectMostRecentProcessRun([null, p1, p2, p0, null]), p2);

    const pTie1 = makeProc('tie_1', '2026-01-01T00:00:05.000Z');
    const pTie2 = makeProc('tie_2', '2026-01-01T00:00:05.000Z');
    assert.equal(selectMostRecentProcessRun([pTie1, pTie2]), pTie1);
  });

  it('returns null when sessionId or adapterId cannot be recovered from history', () => {
    assert.equal(
      reconstructRecoveredRunDetailFromHistory({
        runId: 'run_1',
        envelopes: [],
        linkedProcess: null,
        nowIso: '2026-01-02T00:00:00.000Z',
      }),
      null,
    );
    assert.equal(
      reconstructRecoveredRunDetailFromHistory({
        runId: 'run_1',
        envelopes: [
          makeEnv(1, '', { sessionId: 'sess_1', adapterId: 'codex' }, '2026-01-01T00:00:00.000Z'),
          makeEnv(
            2,
            'workspace.created',
            {
              type: 'turn_started',
              runId: 'run_1',
              sessionId: 'sess_1',
              timestamp: '2026-01-01T00:00:00.000Z',
              adapterId: 'codex',
            },
            '2026-01-01T00:00:00.000Z',
          ),
          makeEnv(3, 'run.starting', null, '2026-01-01T00:00:01.000Z'),
          makeEnv(4, 'run.starting', 'scalar', '2026-01-01T00:00:01.000Z'),
          makeEnv(5, 'run.starting', ['not-object'], '2026-01-01T00:00:01.000Z'),
          makeEnv(
            6,
            'run.starting',
            { sessionId: '../bad', adapterId: 'not_an_adapter' },
            '2026-01-01T00:00:01.000Z',
          ),
          makeEnv(7, 'agent.malformed', { nope: true }, '2026-01-01T00:00:02.000Z'),
        ],
        linkedProcess: null,
        nowIso: '2026-01-02T00:00:00.000Z',
      }),
      null,
    );

    // Partial recovery: sessionId without adapterId or adapterId without sessionId must return null
    assert.equal(
      reconstructRecoveredRunDetailFromHistory({
        runId: 'run_1',
        envelopes: [
          makeEnv(1, 'run.starting', { sessionId: 'sess_only' }, '2026-01-01T00:00:00.000Z'),
        ],
        linkedProcess: null,
        nowIso: '2026-01-02T00:00:00.000Z',
      }),
      null,
    );
    assert.equal(
      reconstructRecoveredRunDetailFromHistory({
        runId: 'run_1',
        envelopes: [makeEnv(1, 'run.starting', { adapterId: 'codex' }, '2026-01-01T00:00:00.000Z')],
        linkedProcess: null,
        nowIso: '2026-01-02T00:00:00.000Z',
      }),
      null,
    );
    // Invalid runId fails DriverRunDetailResponseSchema validation
    assert.equal(
      reconstructRecoveredRunDetailFromHistory({
        runId: '',
        envelopes: [
          makeEnv(
            1,
            'run.completed',
            { sessionId: 'sess_1', adapterId: 'codex' },
            '2026-01-01T00:00:00.000Z',
            '',
          ),
        ],
        linkedProcess: null,
        nowIso: '2026-01-02T00:00:00.000Z',
      }),
      null,
    );
  });

  it('reconstructs terminal run detail from run.* status events and agent.* canonical events', () => {
    const proc = makeProc('run_1_appsrv', '2026-01-01T00:00:00.500Z');
    const envelopes: EventEnvelope[] = [
      makeEnv(
        1,
        'run.running',
        { runId: 'run_1', sessionId: 'sess_1', adapterId: 'codex', status: 'running' },
        '2026-01-01T00:00:00.000Z',
      ),
      makeEnv(
        2,
        'run.awaiting_permission',
        { runId: 'run_1', sessionId: 'sess_other', adapterId: 'pi', status: 'awaiting_permission' },
        '2026-01-01T00:00:00.200Z',
      ),
      makeEnv(
        3,
        'agent.turn_started',
        {
          type: 'turn_started',
          runId: 'run_other_ignored',
          sessionId: 'sess_other',
          timestamp: '2026-01-01T00:00:01.000Z',
          adapterId: 'pi',
        },
        '2026-01-01T00:00:01.000Z',
      ),
      makeEnv(
        4,
        'agent.turn_started',
        {
          type: 'turn_started',
          runId: 'run_1',
          sessionId: 'sess_1',
          timestamp: '2026-01-01T00:00:01.000Z',
          adapterId: 'pi',
          nativeSessionId: 'thr_codex_99',
        },
        '2026-01-01T00:00:01.000Z',
      ),
      makeEnv(
        5,
        'agent.turn_started',
        {
          type: 'turn_started',
          runId: 'run_1',
          sessionId: 'sess_override',
          timestamp: '2026-01-01T00:00:02.000Z',
          adapterId: 'opencode',
          nativeSessionId: 'thr_override',
        },
        '2026-01-01T00:00:02.000Z',
      ),
      makeEnv(
        6,
        'run.failed',
        {
          runId: 'run_1',
          sessionId: 'sess_1',
          adapterId: 'codex',
          status: 'failed',
          error: 'boom',
        },
        '2026-01-01T00:00:03.000Z',
      ),
    ];

    const detail = reconstructRecoveredRunDetailFromHistory({
      runId: 'run_1',
      envelopes,
      linkedProcess: proc,
      nowIso: '2026-01-02T00:00:00.000Z',
    });
    assert.ok(detail !== null);
    assert.equal(detail.sessionId, 'sess_1');
    assert.equal(detail.adapterId, 'codex');
    assert.equal(detail.status, 'failed');
    assert.equal(detail.error, 'boom');
    assert.equal(detail.nativeSessionId, 'thr_codex_99');
    assert.equal(detail.processRunId, 'run_1_appsrv');
    assert.equal(detail.logPath, proc.logPath);
    assert.equal(detail.stderrPath, proc.stderrPath);
    assert.equal(detail.startedAt, '2026-01-01T00:00:00.000Z');
    assert.equal(detail.finishedAt, '2026-01-01T00:00:03.000Z');
    assert.equal(detail.events.length, 2);

    // run.failed with null payload or non-string error normalizes error to null
    const failedNullPayload = reconstructRecoveredRunDetailFromHistory({
      runId: 'run_1',
      envelopes: [
        makeEnv(
          1,
          'run.awaiting_permission',
          { sessionId: 'sess_1', adapterId: 'pi' },
          '2026-01-01T00:00:00.000Z',
        ),
        makeEnv(2, 'run.failed', null, '2026-01-01T00:00:01.000Z'),
      ],
      linkedProcess: null,
      nowIso: '2026-01-02T00:00:00.000Z',
    });
    assert.equal(failedNullPayload?.status, 'failed');
    assert.equal(failedNullPayload?.error, null);
  });

  it('recovers sessionId/adapterId from agent.turn_started when run.* is absent and normalizes interrupted runs to failed or aborted', () => {
    const agentOnlyEnvelopes: EventEnvelope[] = [
      makeEnv(
        1,
        'agent.text_delta',
        {
          type: 'text_delta',
          runId: 'run_2',
          sessionId: 'sess_2',
          timestamp: '2026-01-01T00:00:01.500Z',
          delta: 'hello',
        },
        '2026-01-01T00:00:01.500Z',
        'run_2',
      ),
      makeEnv(
        2,
        'agent.turn_started',
        {
          type: 'turn_started',
          runId: 'run_2',
          sessionId: 'sess_2_other',
          timestamp: '2026-01-01T00:00:02.000Z',
          adapterId: 'claude-code',
        },
        '2026-01-01T00:00:02.000Z',
        'run_2',
      ),
    ];

    const failedInterrupted = reconstructRecoveredRunDetailFromHistory({
      runId: 'run_2',
      envelopes: agentOnlyEnvelopes,
      linkedProcess: null,
      nowIso: '2026-01-02T00:00:00.000Z',
    });
    assert.ok(failedInterrupted !== null);
    assert.equal(failedInterrupted.sessionId, 'sess_2');
    assert.equal(failedInterrupted.adapterId, 'claude-code');
    assert.equal(failedInterrupted.status, 'failed');
    assert.equal(failedInterrupted.error, INTERRUPTED_RUN_ERROR_MESSAGE);
    assert.equal(failedInterrupted.nativeSessionId, null);
    assert.equal(failedInterrupted.startedAt, '2026-01-01T00:00:01.500Z');
    assert.equal(failedInterrupted.finishedAt, '2026-01-02T00:00:00.000Z');

    const stoppedProc = makeProc('run_2', '2026-01-01T00:00:01.000Z', 'stopped');
    const abortedInterrupted = reconstructRecoveredRunDetailFromHistory({
      runId: 'run_2',
      envelopes: agentOnlyEnvelopes,
      linkedProcess: stoppedProc,
      nowIso: '2026-01-02T00:00:00.000Z',
    });
    assert.ok(abortedInterrupted !== null);
    assert.equal(abortedInterrupted.status, 'aborted');
    assert.equal(abortedInterrupted.error, INTERRUPTED_RUN_ERROR_MESSAGE);

    for (const [evType, expectedStatus] of [
      ['run.completed', 'completed'],
      ['run.aborted', 'aborted'],
      ['run.timed_out', 'timed_out'],
      ['run.stopped', 'stopped'],
    ] as const) {
      const d = reconstructRecoveredRunDetailFromHistory({
        runId: 'run_3',
        envelopes: [
          makeEnv(
            1,
            evType,
            { sessionId: 'sess_3', adapterId: 'pi' },
            '2026-01-01T00:00:05.000Z',
            'run_3',
          ),
        ],
        linkedProcess: null,
        nowIso: '2026-01-02T00:00:00.000Z',
      });
      assert.ok(d !== null);
      assert.equal(d.status, expectedStatus);
      assert.equal(d.error, null);
    }
  });
});
