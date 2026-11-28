import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import { PermissionRequestSchema } from '../domain/permissions.js';
import {
  AbortDriverRunResponseSchema,
  ApiErrorResponseSchema,
  CreateDriverRunRequestSchema,
  CreateDriverRunResponseSchema,
  DaemonInfoSchema,
  DaemonListeningBannerSchema,
  DaemonStatusResponseSchema,
  DoctorScanRequestSchema,
  DriverRunDetailResponseSchema,
  EventsPageResponseSchema,
  EventsQuerySchema,
  HealthResponseSchema,
  ListPermissionsQuerySchema,
  ListPermissionsResponseSchema,
  permissionDecisionToStatus,
  PermissionRequestRecordSchema,
  ResolvePermissionRequestSchema,
  ResolvePermissionResponseSchema,
  toPermissionRequestRecord,
} from './index.js';

const NOW = '2026-11-26T09:00:00.000Z';

describe('Daemon, Health, Events & Driver Run REST DTO contracts', () => {
  it('validates DaemonInfo, DaemonListeningBanner, DaemonStatusResponse, HealthResponse & DoctorScanRequest', () => {
    const info = DaemonInfoSchema.parse({
      pid: 4321,
      host: '127.0.0.1',
      port: 39100,
      startedAt: NOW,
      version: '0.1.0',
    });
    assert.equal(info.port, 39100);
    assert.equal(DaemonInfoSchema.safeParse({ ...info, port: 0 }).success, false);
    assert.equal(DaemonInfoSchema.safeParse({ ...info, port: 70000 }).success, false);

    const banner = DaemonListeningBannerSchema.parse({
      status: 'listening',
      host: '127.0.0.1',
      port: 39100,
      pid: 4321,
      stateDir: '/state',
    });
    assert.equal(banner.status, 'listening');

    const stoppedStatus = DaemonStatusResponseSchema.parse({
      running: false,
      stateDir: '/state',
      pid: null,
      host: null,
      port: null,
      startedAt: null,
      version: null,
    });
    assert.equal(stoppedStatus.running, false);

    const health = HealthResponseSchema.parse({
      ok: true,
      pid: 4321,
      version: '0.1.0',
      uptimeMs: 0,
      sqliteWal: true,
      supervisorBackend: 'systemd',
      latestSeqId: 0,
    });
    assert.equal(health.ok, true);
    assert.equal(
      HealthResponseSchema.parse({ ...health, latestSeqId: Number.MAX_SAFE_INTEGER }).latestSeqId,
      Number.MAX_SAFE_INTEGER,
    );
    assert.equal(
      HealthResponseSchema.safeParse({ ...health, latestSeqId: 2 ** 53 }).success,
      false,
    );
    assert.equal(HealthResponseSchema.safeParse({ ...health, pid: 2 ** 53 }).success, false);

    assert.equal(DoctorScanRequestSchema.parse(undefined), undefined);
    assert.deepEqual(DoctorScanRequestSchema.parse({ includeQuota: true, timeoutMs: 5000 }), {
      includeQuota: true,
      timeoutMs: 5000,
    });
  });

  it('validates EventsQuerySchema string/number coercion and boundary rejections', () => {
    assert.deepEqual(EventsQuerySchema.parse({}), { after_seq: 0, limit: 500 });
    assert.deepEqual(EventsQuerySchema.parse({ after_seq: '42', limit: '100' }), {
      after_seq: 42,
      limit: 100,
    });
    assert.deepEqual(
      EventsQuerySchema.parse({ after_seq: String(Number.MAX_SAFE_INTEGER), limit: 5000 }),
      {
        after_seq: Number.MAX_SAFE_INTEGER,
        limit: 5000,
      },
    );

    for (const badQuery of [
      { after_seq: '' },
      { after_seq: '-1' },
      { after_seq: '1.5' },
      { after_seq: 'abc' },
      { after_seq: 2 ** 53 },
      { after_seq: '9007199254740992' },
      { limit: '0' },
      { limit: 0 },
      { limit: '5001' },
      { limit: 5001 },
    ]) {
      assert.equal(
        EventsQuerySchema.safeParse(badQuery).success,
        false,
        `Expected EventsQuerySchema to reject: ${JSON.stringify(badQuery)}`,
      );
    }

    const page = EventsPageResponseSchema.parse({ events: [], latestSeqId: 0 });
    assert.equal(page.latestSeqId, 0);
    assert.equal(
      EventsPageResponseSchema.parse({ events: [], latestSeqId: Number.MAX_SAFE_INTEGER })
        .latestSeqId,
      Number.MAX_SAFE_INTEGER,
    );
    assert.equal(
      EventsPageResponseSchema.safeParse({ events: [], latestSeqId: 2 ** 53 }).success,
      false,
    );
  });

  it('validates CreateDriverRunRequest/Response, DriverRunDetailResponse & AbortDriverRunResponse', () => {
    const createReq = CreateDriverRunRequestSchema.parse({
      adapterId: 'codex',
      prompt: 'Inspect repository structure',
      cwd: '/repo',
      sessionId: 'ses_run_1',
      resumeNativeSessionId: 'thr_prev_1',
      trustMode: 'sandbox_smart',
      readOnly: true,
      workspaceBound: true,
      allowPaths: ['packages/shared/'],
      model: 'gpt-5-codex',
      timeoutMs: 60_000,
    });
    assert.deepEqual(createReq.allowPaths, ['packages/shared']);

    // Adversarial CreateDriverRunRequest rejections
    for (const badReq of [
      { adapterId: 'codex', prompt: '   ' },
      { adapterId: 'codex', prompt: 'ok', cwd: '   ' },
      { adapterId: 'codex', prompt: 'ok', model: '   ' },
      { adapterId: 'codex', prompt: 'ok', sessionId: '../bad' },
      { adapterId: 'codex', prompt: 'ok', resumeNativeSessionId: '--flag' },
      { adapterId: 'codex', prompt: 'ok', allowPaths: ['.git/hooks'] },
      { adapterId: 'codex', prompt: 'ok', allowPaths: ['.GIT/hooks'] },
      { adapterId: 'codex', prompt: 'ok', timeoutMs: 2 ** 53 },
    ]) {
      assert.equal(CreateDriverRunRequestSchema.safeParse(badReq).success, false);
    }

    assert.equal(
      CreateDriverRunResponseSchema.parse({
        runId: 'run_1',
        sessionId: 'ses_run_1',
        adapterId: 'codex',
        status: 'starting',
      }).status,
      'starting',
    );

    const detail = DriverRunDetailResponseSchema.parse({
      runId: 'run_1',
      sessionId: 'ses_run_1',
      adapterId: 'codex',
      status: 'completed',
      nativeSessionId: 'thr_1',
      processRunId: 'prun_1',
      logPath: '/state/logs/prun_1/agent.jsonl',
      stderrPath: '/state/logs/prun_1/stderr.log',
      events: [
        {
          runId: 'run_1',
          sessionId: 'ses_run_1',
          timestamp: NOW,
          type: 'turn_completed',
          nativeSessionId: 'thr_1',
        },
      ],
      startedAt: NOW,
      finishedAt: NOW,
      error: null,
    });
    assert.equal(detail.events.length, 1);

    assert.equal(
      AbortDriverRunResponseSchema.parse({
        runId: 'run_1',
        aborted: true,
        status: 'aborted',
      }).aborted,
      true,
    );
  });

  it('validates Permissions REST DTOs, permissionDecisionToStatus, toPermissionRequestRecord & ApiErrorResponse', () => {
    assert.equal(permissionDecisionToStatus('allow_once'), 'approved');
    assert.equal(permissionDecisionToStatus('allow_session'), 'approved');
    assert.equal(permissionDecisionToStatus('deny'), 'denied');

    const entity = PermissionRequestSchema.parse({
      id: 'req_99',
      runId: 'run_1',
      sessionId: 'ses_1',
      processRunId: 'prun_1',
      workspaceId: null,
      channelId: null,
      subtaskId: null,
      agentId: null,
      adapterId: 'claude-code',
      toolName: 'Edit',
      category: 'edit',
      description: 'Modify README.md',
      targetPaths: ['README.md'],
      command: null,
      status: 'pending',
      createdAt: NOW,
    });

    const dto = toPermissionRequestRecord(entity);
    const listResp = ListPermissionsResponseSchema.parse({ requests: [dto] });
    assert.equal(listResp.requests[0]?.requestId, 'req_99');

    // PermissionRequestRecordSchema enforces exact (status, decision, resolvedAt) consistency
    const validRecordStates = [
      { status: 'pending', decision: null, resolvedAt: null },
      { status: 'approved', decision: 'allow_once', resolvedAt: NOW },
      { status: 'approved', decision: 'allow_session', resolvedAt: NOW },
      { status: 'denied', decision: 'deny', resolvedAt: NOW },
      { status: 'expired', decision: null, resolvedAt: NOW },
    ] as const;
    for (const state of validRecordStates) {
      assert.equal(
        PermissionRequestRecordSchema.safeParse({ ...dto, ...state }).success,
        true,
        `Expected valid PermissionRequestRecord state: ${JSON.stringify(state)}`,
      );
    }

    const invalidRecordStates = [
      { status: 'pending', decision: 'deny', resolvedAt: null },
      { status: 'pending', decision: null, resolvedAt: NOW },
      { status: 'approved', decision: 'deny', resolvedAt: NOW },
      { status: 'approved', decision: 'allow_once', resolvedAt: null },
      { status: 'denied', decision: 'allow_once', resolvedAt: NOW },
      { status: 'denied', decision: 'deny', resolvedAt: null },
      { status: 'expired', decision: 'deny', resolvedAt: NOW },
      { status: 'expired', decision: null, resolvedAt: null },
    ] as const;
    for (const state of invalidRecordStates) {
      assert.equal(
        PermissionRequestRecordSchema.safeParse({ ...dto, ...state }).success,
        false,
        `Expected invalid PermissionRequestRecord state to fail: ${JSON.stringify(state)}`,
      );
    }

    assert.equal(
      ListPermissionsQuerySchema.parse({ status: 'pending', sessionId: 'ses_1' }).status,
      'pending',
    );

    const resolveReq = ResolvePermissionRequestSchema.parse({
      decision: 'allow_once',
      reason: 'User approved',
    });
    const resolveResp = ResolvePermissionResponseSchema.parse({
      requestId: 'req_99',
      decision: resolveReq.decision,
      status: permissionDecisionToStatus(resolveReq.decision),
    });
    assert.equal(resolveResp.status, 'approved');
    assert.equal(
      ResolvePermissionResponseSchema.parse({
        requestId: 'req_99',
        decision: 'deny',
        status: 'denied',
      }).status,
      'denied',
    );

    // ResolvePermissionResponseSchema rejects contradictory (decision, status) pairs
    for (const badResolve of [
      { requestId: 'req_99', decision: 'deny', status: 'approved' },
      { requestId: 'req_99', decision: 'allow_once', status: 'denied' },
      { requestId: 'req_99', decision: 'allow_session', status: 'pending' },
      { requestId: 'req_99', decision: 'deny', status: 'expired' },
    ]) {
      assert.equal(
        ResolvePermissionResponseSchema.safeParse(badResolve).success,
        false,
        `Expected ResolvePermissionResponseSchema to reject: ${JSON.stringify(badResolve)}`,
      );
    }

    const errResp = ApiErrorResponseSchema.parse({
      code: 'FORBIDDEN',
      message: 'Origin not allowed',
      error: 'Forbidden',
    });
    assert.equal(errResp.code, 'FORBIDDEN');
  });
});
