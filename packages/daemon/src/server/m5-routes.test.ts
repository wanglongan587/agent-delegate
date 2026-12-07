import assert from 'node:assert/strict';
import fs from 'node:fs';
import type { IncomingHttpHeaders } from 'node:http';
import path from 'node:path';
import { WebSocket } from 'ws';
import { describe, it } from 'node:test';
import type { DriverRegistry } from '../drivers/core/driver-registry.js';
import type { RunningDaemonHandle } from '../cli/daemon-serve-runtime.js';
import {
  DoctorReportSchema,
  DriverRunDetailResponseSchema,
  type EventEnvelope,
  WsServerFrameSchema,
} from '@agent-delegate/shared';
import {
  api,
  cleanupDir,
  getRun,
  isTerminal,
  listEvents,
  makeIsolatedEnv,
  rawHttpRequest,
  startM5Daemon,
  waitForRunStatus,
} from './m5-test-fixture.js';

interface McpRpcResponse {
  jsonrpc?: string;
  id?: number;
  result?: { tools?: Array<{ name: string }>; serverInfo?: { name: string } };
  error?: { code: number; message: string };
}

async function mcpPost(
  handle: RunningDaemonHandle,
  token: string,
  body: unknown,
): Promise<{ status: number; body: unknown; headers: IncomingHttpHeaders }> {
  const res = await rawHttpRequest(handle, {
    method: 'POST',
    path: '/mcp',
    headers: {
      Authorization: `Bearer ${token}`,
      'Content-Type': 'application/json',
      // The MCP SDK's Accept validation runs before auth; without this, auth failures surface as 406.
      Accept: 'application/json, text/event-stream',
    },
    body: JSON.stringify(body),
  });
  return { status: res.status, body: res.text.trim().length > 0 ? JSON.parse(res.text) : null, headers: res.headers };
}

async function collectWsFrames(
  baseUrl: string,
  token: string,
  stop: Promise<void>,
): Promise<EventEnvelope[]> {
  const ws = new WebSocket(`${baseUrl.replace('http://', 'ws://')}/ws?after_seq=0`, {
    headers: { Authorization: `Bearer ${token}` },
  });
  const frames: EventEnvelope[] = [];
  await new Promise<void>((resolve, reject) => {
    ws.on('error', reject);
    ws.on('message', (raw) => {
      const frame = WsServerFrameSchema.parse(JSON.parse(raw.toString('utf8')));
      if (frame.type === 'event') {
        frames.push(frame.event);
      }
    });
    ws.once('open', () => resolve());
  });
  await stop;
  await new Promise<void>((resolve) => {
    ws.once('close', () => resolve());
    ws.close(1000, 'done');
    setTimeout(() => {
      if (ws.readyState !== ws.CLOSED) {
        ws.terminate();
      }
    }, 500).unref?.();
  });
  return frames;
}

describe('F20 M5 HTTP routes + /mcp + WS (claude-code & pi via real fake CLIs)', { timeout: 180_000 }, () => {
  it('enforces auth on M5 routes (401 without bearer, 403 bad Host) and doctor GET/POST behaviour', async () => {
    const iso = makeIsolatedEnv('ad-m5routes-auth-');
    const handle = await startM5Daemon(iso);
    try {
      // 401 on every M5 authenticated route without a token; /mcp uses its own auth (401 too).
      for (const [method, p] of [
        ['GET', '/api/doctor'],
        ['POST', '/api/doctor/scan'],
        ['POST', '/api/driver-runs'],
        ['GET', '/api/driver-runs/x'],
        ['POST', '/api/driver-runs/x/abort'],
        ['GET', '/api/permissions'],
        ['POST', '/api/permissions/x/resolve'],
        ['POST', '/mcp'],
      ] as const) {
        const res = await rawHttpRequest(handle, { method, path: p });
        assert.equal(res.status, 401, `${method} ${p} must require auth`);
      }
      // Bad Host → 403 even with a valid token. Raw node:http is REQUIRED here: fetch/undici
      // strips the forbidden Host header, so the daemon would never see the evil Host.
      const badHost = await rawHttpRequest(handle, {
        method: 'GET',
        path: '/api/doctor',
        headers: { Authorization: `Bearer ${handle.daemonToken}`, Host: 'evil.example.com' },
      });
      assert.equal(badHost.status, 403);

      // GET /api/doctor with no cached report (startup scan may still be running) → 200 DoctorReport
      // (joins the in-flight scan; never 503).
      const doctor = await api<unknown>(handle, 'GET', '/api/doctor');
      assert.equal(doctor.status, 200);
      const report = DoctorReportSchema.parse(doctor.body);
      assert.equal(report.adapters.length, 4);
      assert.equal(report.adapters.every((a) => a.installed && !a.error), true);
      assert.equal(report.ok, true);
      assert.equal(report.stateDir, handle.paths.stateDir);
      assert.equal(report.sqliteWal, true);

      // POST /api/doctor/scan {} → 200; {timeoutMs:0} → 400; invalid JSON → 400; array body → 400.
      const scan = await api<unknown>(handle, 'POST', '/api/doctor/scan', {});
      assert.equal(scan.status, 200);
      assert.equal(DoctorReportSchema.parse(scan.body).ok, true);
      const badTimeout = await api<unknown>(handle, 'POST', '/api/doctor/scan', { timeoutMs: 0 });
      assert.equal(badTimeout.status, 400);
      const invalidJson = await rawHttpRequest(handle, {
        method: 'POST',
        path: '/api/doctor/scan',
        headers: { Authorization: `Bearer ${handle.daemonToken}`, 'Content-Type': 'application/json' },
        body: '{not json',
      });
      assert.equal(invalidJson.status, 400);
      assert.equal((JSON.parse(invalidJson.text) as { code: string }).code, 'INVALID_JSON');
      const arrayBody = await api<unknown>(handle, 'POST', '/api/doctor/scan', [1, 2]);
      assert.equal(arrayBody.status, 400);
      assert.equal((arrayBody.body as { code: string }).code, 'INVALID_BODY');
      const emptyBody = await rawHttpRequest(handle, {
        method: 'POST',
        path: '/api/doctor/scan',
        headers: { Authorization: `Bearer ${handle.daemonToken}` },
      });
      assert.equal(emptyBody.status, 200, 'empty body is allowed');
    } finally {
      await handle.shutdown();
      await cleanupDir(iso.tmp);
    }
  });

  it('POST /api/driver-runs: 202 → poll → completed for claude-code (happy-chat) and pi (happy-tools); WS frames + bus events', async () => {
    const iso = makeIsolatedEnv('ad-m5routes-happy-');
    const handle = await startM5Daemon(iso);
    try {
      // Open the WS first so we capture every frame of the run.
      let stopWs!: () => void;
      const wsStopped = new Promise<void>((r) => {
        stopWs = r;
      });
      const framesPromise = collectWsFrames(handle.address.baseUrl, handle.daemonToken, wsStopped);

      for (const adapterId of ['claude-code', 'pi'] as const) {
        const marker = adapterId === 'claude-code' ? '[scenario:happy-chat]' : '[scenario:happy-tools]';
        const created = await api<{ runId: string; sessionId: string; adapterId: string; status: string }>(
          handle,
          'POST',
          '/api/driver-runs',
          { adapterId, prompt: `${marker} hello from ${adapterId}` },
        );
        assert.equal(created.status, 202, JSON.stringify(created.body));
        assert.equal(created.body.adapterId, adapterId);
        assert.equal(created.body.status, 'starting');
        assert.match(created.body.runId, /^[0-9a-f-]{36}$/);
        assert.match(created.body.sessionId, /^sess_[0-9a-f-]{36}$/);

        const detail = await waitForRunStatus(handle, created.body.runId, (s) => isTerminal(s), 60_000);
        assert.equal(detail.status, 'completed', detail.error ?? '');
        assert.equal(detail.adapterId, adapterId);
        assert.ok(detail.nativeSessionId !== null, `${adapterId} must report a native session id`);
        assert.equal(detail.error, null);
        assert.ok(detail.finishedAt !== null);
        assert.ok(detail.events.some((e) => e.type === 'turn_started'));
        assert.ok(detail.events.some((e) => e.type === 'text_delta'));
        assert.ok(detail.events.some((e) => e.type === 'turn_completed'));
        DriverRunDetailResponseSchema.parse(detail);

        // Sandbox was created under <stateDir>/sandboxes/<sessionId> and the MCP config points at /mcp.
        const sandboxDir = path.join(handle.paths.sandboxesDir, created.body.sessionId);
        assert.equal(fs.existsSync(sandboxDir), true);
        const mcpConfig = JSON.parse(fs.readFileSync(path.join(sandboxDir, 'mcp-config.json'), 'utf8')) as {
          mcpServers: Record<string, { url: string; headers: Record<string, string> }>;
        };
        assert.equal(mcpConfig.mcpServers['agent-delegate']?.url, `${handle.address.baseUrl}/mcp`);
        assert.equal(fs.readFileSync(path.join(sandboxDir, 'mcp-config.json'), 'utf8').includes(handle.daemonToken), false);
      }

      stopWs();
      const frames = await framesPromise;
      const types = frames.map((f) => f.event_type);
      for (const expected of ['run.starting', 'agent.turn_started', 'agent.text_delta', 'run.completed']) {
        assert.ok(types.includes(expected), `WS frames must include ${expected}; got ${types.join(',')}`);
      }
      assert.equal(types.includes('agent.turn_completed'), true);
      for (const f of frames) {
        if (f.event_type.startsWith('run.') || f.event_type.startsWith('agent.')) {
          assert.ok(typeof f.run_id === 'string' && f.run_id.length > 0, `${f.event_type} must carry run_id`);
        }
      }
      // REST /api/events mirrors the WS frames.
      const rest = await listEvents(handle);
      assert.ok(rest.some((e) => e.event_type === 'run.completed'));
    } finally {
      await handle.shutdown();
      await cleanupDir(iso.tmp);
    }
  });

  it('POST /api/driver-runs: 400 invalid body, 404 unknown run, 503 for an adapter without a registered driver', async () => {
    const iso = makeIsolatedEnv('ad-m5routes-errors-');
    const handle = await startM5Daemon(iso);
    try {
      const headers = { Authorization: `Bearer ${handle.daemonToken}`, 'Content-Type': 'application/json' };

      const missingPrompt = await rawHttpRequest(handle, { method: 'POST', path: '/api/driver-runs', headers, body: JSON.stringify({ adapterId: 'codex' }) });
      assert.equal(missingPrompt.status, 400);
      assert.equal((JSON.parse(missingPrompt.text) as { code: string }).code, 'INVALID_BODY');
      const badAdapter = await rawHttpRequest(handle, { method: 'POST', path: '/api/driver-runs', headers, body: JSON.stringify({ adapterId: 'nope', prompt: 'x' }) });
      assert.equal(badAdapter.status, 400);
      const notObject = await rawHttpRequest(handle, { method: 'POST', path: '/api/driver-runs', headers, body: '"str"' });
      assert.equal(notObject.status, 400);

      const unknownRun = await api(handle, 'GET', '/api/driver-runs/run_unknown');
      assert.equal(unknownRun.status, 404);
      assert.equal((unknownRun.body as { code: string }).code, 'RUN_NOT_FOUND');
      const unknownAbort = await api(handle, 'POST', '/api/driver-runs/run_unknown/abort');
      assert.equal(unknownAbort.status, 404);
      assert.equal((unknownAbort.body as { code: string }).code, 'RUN_NOT_FOUND');
    } finally {
      await handle.shutdown();
      await cleanupDir(iso.tmp);
    }

    // 503 case: unregister the pi driver at runtime through the M5 bundle's registry.
    const iso2 = makeIsolatedEnv('ad-m5routes-503-');
    const { startDaemonRuntime } = await import('../cli/daemon-serve-runtime.js');
    const { m5ConfigureServer } = await import('../cli/m5-serve-config.js');
    let registry: DriverRegistry | null = null;
    const handle2 = await startDaemonRuntime({
      stateDir: path.join(iso2.tmp, 'state'),
      host: '127.0.0.1',
      port: 0,
      env: iso2.env,
      configureServer: (ctx) => {
        const configured = m5ConfigureServer({ env: iso2.env, userHomeDir: iso2.home })(ctx);
        registry = configured.bundle.registry;
        return configured;
      },
    });
    try {
      assert.notEqual(registry, null);
      assert.equal(registry!.unregister('pi'), true);
      const res = await api<{ code: string }>(handle2, 'POST', '/api/driver-runs', { adapterId: 'pi', prompt: 'x' });
      assert.equal(res.status, 503);
      assert.equal(res.body.code, 'ADAPTER_UNAVAILABLE');
      // Other adapters still work.
      const ok = await api<{ runId: string }>(handle2, 'POST', '/api/driver-runs', {
        adapterId: 'claude-code',
        prompt: '[scenario:happy-chat] hi',
      });
      assert.equal(ok.status, 202);
      const detail = await waitForRunStatus(handle2, ok.body.runId, (s) => isTerminal(s), 60_000);
      assert.equal(detail.status, 'completed');
    } finally {
      await handle2.shutdown();
      await cleanupDir(iso2.tmp);
    }
  });

  it('abort: hang → aborted:true; second abort → aborted:false', async () => {
    const iso = makeIsolatedEnv('ad-m5routes-abort-');
    const handle = await startM5Daemon(iso);
    try {
      const created = await api<{ runId: string }>(handle, 'POST', '/api/driver-runs', {
        adapterId: 'claude-code',
        prompt: '[scenario:hang] wait forever',
      });
      assert.equal(created.status, 202);
      await waitForRunStatus(handle, created.body.runId, (s) => s === 'running', 30_000);

      const first = await api<{ runId: string; aborted: boolean; status: string }>(handle, 'POST', `/api/driver-runs/${created.body.runId}/abort`);
      assert.equal(first.status, 200);
      assert.deepEqual(first.body, { runId: created.body.runId, aborted: true, status: 'aborted' });

      const second = await api<{ runId: string; aborted: boolean; status: string }>(handle, 'POST', `/api/driver-runs/${created.body.runId}/abort`);
      assert.equal(second.status, 200);
      assert.deepEqual(second.body, { runId: created.body.runId, aborted: false, status: 'aborted' });

      const detail = DriverRunDetailResponseSchema.parse(await getRun(handle, created.body.runId));
      assert.equal(detail.status, 'aborted');
      assert.ok((await listEvents(handle)).some((e) => e.event_type === 'run.aborted' && e.run_id === created.body.runId));
    } finally {
      await handle.shutdown();
      await cleanupDir(iso.tmp);
    }
  });

  it('timeoutMs → timed_out with error message', async () => {
    const iso = makeIsolatedEnv('ad-m5routes-timeout-');
    const handle = await startM5Daemon(iso);
    try {
      const created = await api<{ runId: string }>(handle, 'POST', '/api/driver-runs', {
        adapterId: 'claude-code',
        prompt: '[scenario:hang] wait forever',
        timeoutMs: 1500,
      });
      assert.equal(created.status, 202);
      const detail = await waitForRunStatus(handle, created.body.runId, (s) => isTerminal(s), 30_000);
      assert.equal(detail.status, 'timed_out');
      assert.match(detail.error ?? '', /timed out/i);
      assert.ok((await listEvents(handle)).some((e) => e.event_type === 'run.timed_out'));
    } finally {
      await handle.shutdown();
      await cleanupDir(iso.tmp);
    }
  });

  it('permissions: permission-hang → pending row → awaiting_permission → resolve allow_once → 200 approved → completed; 409 again; 404; 400', async () => {
    const iso = makeIsolatedEnv('ad-m5routes-perm-');
    const handle = await startM5Daemon(iso);
    try {
      const created = await api<{ runId: string }>(handle, 'POST', '/api/driver-runs', {
        adapterId: 'claude-code',
        prompt: '[scenario:permission-hang] try bash',
        trustMode: 'strict',
      });
      assert.equal(created.status, 202);
      const awaiting = await waitForRunStatus(handle, created.body.runId, (s) => s === 'awaiting_permission', 60_000);
      assert.equal(awaiting.status, 'awaiting_permission');

      // GET /api/permissions?status=pending lists the row; invalid query → 400.
      const pending = await api<{ requests: Array<{ requestId: string; runId: string; toolName: string; status: string }> }>(
        handle,
        'GET',
        '/api/permissions?status=pending',
      );
      assert.equal(pending.status, 200);
      const row = pending.body.requests.find((r) => r.runId === created.body.runId);
      assert.ok(row !== undefined, 'pending permission row must be listed');
      assert.equal(row.status, 'pending');
      assert.equal(row.toolName, 'Bash');
      const all = await api<{ requests: unknown[] }>(handle, 'GET', '/api/permissions');
      assert.equal(all.status, 200);
      const badQuery = await api(handle, 'GET', '/api/permissions?status=bogus');
      assert.equal(badQuery.status, 400);
      assert.equal((badQuery.body as { code: string }).code, 'INVALID_QUERY');

      // Invalid body → 400.
      const badDecision = await api(handle, 'POST', `/api/permissions/${row.requestId}/resolve`, { decision: 'maybe' });
      assert.equal(badDecision.status, 400);
      assert.equal((badDecision.body as { code: string }).code, 'INVALID_BODY');
      const missingBody = await rawHttpRequest(handle, {
        method: 'POST',
        path: `/api/permissions/${row.requestId}/resolve`,
        headers: { Authorization: `Bearer ${handle.daemonToken}` },
      });
      assert.equal(missingBody.status, 400);

      // Unknown → 404.
      const unknown = await api(handle, 'POST', '/api/permissions/perm_unknown/resolve', { decision: 'deny' });
      assert.equal(unknown.status, 404);
      assert.equal((unknown.body as { code: string }).code, 'PERMISSION_NOT_FOUND');

      // Resolve allow_once → 200 {requestId, decision, status:'approved'}.
      const resolved = await api<{ requestId: string; decision: string; status: string }>(
        handle,
        'POST',
        `/api/permissions/${row.requestId}/resolve`,
        { decision: 'allow_once', reason: 'ok' },
      );
      assert.equal(resolved.status, 200, JSON.stringify(resolved.body));
      assert.deepEqual(resolved.body, { requestId: row.requestId, decision: 'allow_once', status: 'approved' });

      // Run resumes and completes (fake-claude proceeds after approval).
      const detail = await waitForRunStatus(handle, created.body.runId, (s) => isTerminal(s), 60_000);
      assert.equal(detail.status, 'completed', detail.error ?? '');
      assert.ok(detail.events.some((e) => e.type === 'permission_requested'));
      assert.ok(detail.events.some((e) => e.type === 'permission_resolved'));

      // Resolve again → 409 ALREADY_RESOLVED.
      const again = await api(handle, 'POST', `/api/permissions/${row.requestId}/resolve`, { decision: 'deny' });
      assert.equal(again.status, 409);
      assert.equal((again.body as { code: string }).code, 'ALREADY_RESOLVED');

      // Status history on the bus.
      const statuses = (await listEvents(handle))
        .filter((e) => e.event_type.startsWith('run.') && e.run_id === created.body.runId)
        .map((e) => e.event_type);
      assert.deepEqual(statuses, ['run.starting', 'run.running', 'run.awaiting_permission', 'run.running', 'run.completed']);
    } finally {
      await handle.shutdown();
      await cleanupDir(iso.tmp);
    }
  });

  it('/mcp: master token → 403; unknown token → 401; session token → initialize 200 + tools/list has approve_tool; GET 405; DELETE 200', async () => {
    const iso = makeIsolatedEnv('ad-m5routes-mcp-');
    const handle = await startM5Daemon(iso);
    try {
      const master = await mcpPost(handle, handle.daemonToken, { jsonrpc: '2.0', id: 1, method: 'initialize', params: {} });
      assert.equal(master.status, 403);
      const unknown = await mcpPost(handle, 'not-a-real-token', { jsonrpc: '2.0', id: 1, method: 'initialize', params: {} });
      assert.equal(unknown.status, 401);
      const missing = await rawHttpRequest(handle, { method: 'POST', path: '/mcp', headers: { 'Content-Type': 'application/json' }, body: '{}' });
      assert.equal(missing.status, 401);

      // Start a hanging run so a session stays registered; read the session token from the sandbox config.
      const created = await api<{ runId: string; sessionId: string }>(handle, 'POST', '/api/driver-runs', {
        adapterId: 'claude-code',
        prompt: '[scenario:hang] wait',
      });
      assert.equal(created.status, 202);
      const configPath = path.join(handle.paths.sandboxesDir, created.body.sessionId, 'mcp-config.json');
      const deadline = Date.now() + 10_000;
      while (!fs.existsSync(configPath) && Date.now() < deadline) {
        await new Promise((r) => setTimeout(r, 20));
      }
      const cfg = JSON.parse(fs.readFileSync(configPath, 'utf8')) as { mcpServers: Record<string, { headers: Record<string, string> }> };
      const sessionToken = (cfg.mcpServers['agent-delegate']?.headers['Authorization'] ?? '').replace(/^Bearer /, '');
      assert.match(sessionToken, /^[0-9a-f]{64}$/);
      assert.notEqual(sessionToken, handle.daemonToken);

      const init = await mcpPost(handle, sessionToken, {
        jsonrpc: '2.0',
        id: 1,
        method: 'initialize',
        params: { protocolVersion: '2025-06-18', capabilities: {}, clientInfo: { name: 'test', version: '0' } },
      });
      assert.equal(init.status, 200);
      const initBody = init.body as McpRpcResponse;
      assert.equal(initBody.jsonrpc, '2.0');
      assert.equal(initBody.id, 1);
      assert.ok(initBody.result?.serverInfo?.name);
      const tools = await mcpPost(handle, sessionToken, { jsonrpc: '2.0', id: 2, method: 'tools/list', params: {} });
      assert.equal(tools.status, 200);
      const toolNames = ((tools.body as McpRpcResponse).result?.tools ?? []).map((t) => t.name);
      assert.deepEqual(toolNames, ['approve_tool']);

      const get = await rawHttpRequest(handle, { method: 'GET', path: '/mcp', headers: { Authorization: `Bearer ${sessionToken}` } });
      assert.equal(get.status, 405);
      assert.equal(get.headers['allow'], 'POST, DELETE');
      const del = await rawHttpRequest(handle, { method: 'DELETE', path: '/mcp', headers: { Authorization: `Bearer ${sessionToken}` } });
      assert.equal(del.status, 200);
      assert.deepEqual(JSON.parse(del.text), { ok: true });

      // Host allowlist still enforced on the custom-auth route (raw transport keeps the evil Host).
      const badHost = await rawHttpRequest(handle, {
        method: 'POST',
        path: '/mcp',
        headers: { Authorization: `Bearer ${sessionToken}`, Host: 'evil.example.com' },
        body: '{}',
      });
      assert.equal(badHost.status, 403);

      // After the run terminates, the session token is revoked → 401.
      const aborted = await api(handle, 'POST', `/api/driver-runs/${created.body.runId}/abort`);
      assert.equal(aborted.status, 200);
      const revoked = await mcpPost(handle, sessionToken, { jsonrpc: '2.0', id: 3, method: 'tools/list', params: {} });
      assert.equal(revoked.status, 401);
    } finally {
      await handle.shutdown();
      await cleanupDir(iso.tmp);
    }
  });

  it('POST /api/doctor/scan {includeQuota:true} attaches the codex quota snapshot (rate-limit scenario → blocked)', async () => {
    const iso = makeIsolatedEnv('ad-m5routes-quota-', {
      FAKE_CLI_SCENARIO: JSON.stringify({ codex: { scenario: 'rate-limit' } }),
    });
    // Place an isolated ~/.codex/auth.json so the quota client talks to fake-codex.
    fs.mkdirSync(path.join(iso.home, '.codex'), { recursive: true });
    fs.writeFileSync(path.join(iso.home, '.codex', 'auth.json'), '{"OPENAI_API_KEY":"test"}\n');
    const handle = await startM5Daemon(iso);
    try {
      const scan = await api<unknown>(handle, 'POST', '/api/doctor/scan', { includeQuota: true });
      assert.equal(scan.status, 200);
      const report = DoctorReportSchema.parse(scan.body);
      const codex = report.adapters.find((a) => a.adapterId === 'codex');
      assert.equal(codex?.quota?.blocked, true);
      assert.equal(codex?.quota?.primary?.usedPercent, 100);
      assert.equal(codex?.quota?.recommendedMaxParallel, 0);
      assert.equal(report.adapters.filter((a) => a.adapterId !== 'codex').every((a) => a.quota === undefined), true);
    } finally {
      await handle.shutdown();
      await cleanupDir(iso.tmp);
    }
  });
});
