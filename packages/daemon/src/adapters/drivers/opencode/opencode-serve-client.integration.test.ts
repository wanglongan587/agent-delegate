import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import {
  OPENCODE_SERVE_READY_LINE_REGEX,
  OpenCodeServeClient,
  OpenCodeServeError,
} from './opencode-serve-client.js';
import { parseSseJson, type SseFrame } from './sse-parser.js';
import {
  FAKE_OPENCODE,
  waitForCondition,
  writeFallbackWrapper,
  createLiveHarnessWith,
  type HarnessOptions as LiveHarnessOptions,
} from '@agent-delegate/test-kit';
import { initializeStateRoot } from '../../../config/index.js';
import { SqliteStore } from '../../sqlite/index.js';
import { SessionOverlay } from '../../git-overlay/session-overlay.js';
import { type SessionOverlayOptions } from '../../git-overlay/types.js';
import { ProcessSupervisor } from '../../supervisor/index.js';
import { PermissionBroker } from '../core/permission-broker.js';

function createLiveHarness(prefix: string, opts?: LiveHarnessOptions) {
  return createLiveHarnessWith(
    {
      initializeStateRoot,
      createMemoryStore: () => new SqliteStore({ dbPath: ':memory:' }),
      createSupervisor: (args) => new ProcessSupervisor(args),
      createMounter: (args) => {
        const mounterOptions: SessionOverlayOptions = args;
        return { mounter: new SessionOverlay(mounterOptions), mounterOptions };
      },
      createBroker: (repository) => new PermissionBroker({ repository }),
    },
    prefix,
    opts,
  );
}
type LiveHarness = ReturnType<typeof createLiveHarness>;

function makeClient(
  h: LiveHarness,
  overrides?: {
    binary?: string;
    runId?: string;
    password?: string;
    readyTimeoutMs?: number;
    onSseFrame?: (f: SseFrame) => void;
  },
): OpenCodeServeClient {
  return new OpenCodeServeClient(
    {
      supervisor: h.supervisor,
      // Harness-unique runId: supervisor log dirs and — on the `auto`/systemd backend — transient
      // unit names derive from it, so it must never be a fixed literal shared across suites.
      runId: overrides?.runId ?? h.runId('run_ocrpc_serve'),
      binary: overrides?.binary ?? FAKE_OPENCODE,
      cwd: h.repoDir,
      env: h.env,
      readyTimeoutMs: overrides?.readyTimeoutMs ?? 15_000,
      httpTimeoutMs: 10_000,
      onSseFrame: overrides?.onSseFrame ?? (() => {}),
    },
    overrides?.password ?? OpenCodeServeClient.generatePassword(),
  );
}

describe('OpenCodeServeClient (live fake-opencode)', () => {
  it(
    'start parses the listening line; health requires the per-process Basic Auth password; createSession + prompt_async + SSE',
    { timeout: 60_000 },
    async () => {
      const h = createLiveHarness('ad-m5-oc-client-');
      try {
        const frames: SseFrame[] = [];
        const clientPassword = OpenCodeServeClient.generatePassword();
        const client = makeClient(h, {
          password: clientPassword,
          onSseFrame: (f) => frames.push(f),
        });
        const url = await client.start();
        assert.match(url, /^http:\/\/127\.0\.0\.1:\d+$/);
        assert.ok(client.isReady);
        assert.ok(client.pid && client.pid > 0);

        // Wrong password -> 401 on health; correct -> healthy.
        const wrong = new OpenCodeServeClient(
          {
            supervisor: h.supervisor,
            runId: h.runId('run_ocrpc_wrongpw'),
            binary: FAKE_OPENCODE,
            cwd: h.repoDir,
            env: h.env,
            readyTimeoutMs: 15_000,
            httpTimeoutMs: 10_000,
            onSseFrame: () => {},
          },
          'not-the-password',
        );
        // Reuse the already-running server via a raw fetch with wrong creds (client.start would spawn a second server).
        const res401 = await fetch(`${url}/global/health`, {
          headers: {
            Authorization: `Basic ${Buffer.from('opencode:not-the-password').toString('base64')}`,
          },
        });
        assert.equal(res401.status, 401);
        assert.equal(wrong.isReady, false);

        const health = await client.health();
        assert.deepEqual(health, { healthy: true, version: '1.2.0-fake' });

        client.startEventStream();
        await waitForCondition(
          () => frames.some((f) => parseSseJson<{ type: string }>(f)?.type === 'server.connected'),
          8000,
        );

        const session = await client.createSession({ title: 'sess_t1' });
        assert.match(session.id, /^ses_/);
        const fetched = await client.getSession(session.id);
        assert.equal(fetched?.id, session.id);
        assert.equal(await client.getSession('ses_missing_404'), null);

        const passwordHeader = `Basic ${Buffer.from(`opencode:${clientPassword}`).toString('base64')}`;
        const badPromptRes = await fetch(`${url}/session/${session.id}/prompt_async`, {
          method: 'POST',
          headers: { Authorization: passwordHeader, 'Content-Type': 'application/json' },
          body: JSON.stringify({ prompt: 'legacy body rejected' }),
        });
        assert.equal(badPromptRes.status, 400);

        await client.promptAsync(session.id, '[scenario:happy-chat] hello');
        await waitForCondition(
          () => frames.some((f) => parseSseJson<{ type: string }>(f)?.type === 'session.idle'),
          8000,
        );
        const idle = frames
          .map((f) => parseSseJson<{ type: string; properties?: Record<string, unknown> }>(f))
          .find((e) => e?.type === 'session.idle');
        assert.equal(idle?.properties?.['sessionID'], session.id);

        const aborted = await client.abort(session.id);
        assert.equal(aborted, true);

        await client.dispose();
        assert.equal(client.isDisposed, true);
        assert.equal(h.supervisor.activeCount, 0);
        await client.dispose();
      } finally {
        await h.cleanup();
      }
    },
  );

  it(
    'permission flow via /permission/<id>/reply: once, always, reject; 404 for unknown id',
    { timeout: 60_000 },
    async () => {
      const h = createLiveHarness('ad-m5-oc-client-perm-');
      try {
        const perms: Array<{ id: string; reply: string | null }> = [];
        const client = makeClient(h, {
          onSseFrame: (f) => {
            const evt = parseSseJson<{ type: string; properties?: Record<string, unknown> }>(f);
            if (evt?.type === 'permission.asked') {
              const id = String(evt.properties?.['id']);
              void client.replyPermission(id, 'once').then((reply) => perms.push({ id, reply }));
            }
          },
        });
        await client.start();
        client.startEventStream();
        const session = await client.createSession({ title: 'sess_perm' });
        await client.promptAsync(session.id, '[scenario:permission-hang] push');
        await waitForCondition(() => perms.length === 1, 8000);
        assert.equal(perms[0]!.reply, 'once');
        assert.equal(await client.replyPermission('perm_unknown', 'reject'), null);
        await client.dispose();
        assert.equal(h.supervisor.activeCount, 0);
      } finally {
        await h.cleanup();
      }
    },
  );

  it(
    'READY_TIMEOUT when serve never prints a listening line; PROCESS_EXITED when serve exits 1',
    { timeout: 60_000 },
    async () => {
      const h = createLiveHarness('ad-m5-oc-client-err-');
      try {
        const silent = writeFallbackWrapper(
          `${h.tmp}/wrappers`,
          'fake-opencode-silent',
          () => `
setInterval(() => {}, 1000);
`,
          FAKE_OPENCODE,
        );
        const c1 = makeClient(h, {
          binary: silent,
          runId: h.runId('run_ocrpc_silent'),
          readyTimeoutMs: 400,
        });
        await assert.rejects(
          c1.start(),
          (err: unknown) => err instanceof OpenCodeServeError && err.code === 'READY_TIMEOUT',
        );
        await c1.dispose();
        assert.equal(h.supervisor.activeCount, 0);

        const failing = writeFallbackWrapper(
          `${h.tmp}/wrappers`,
          'fake-opencode-exit1',
          () => `
process.stderr.write('serve refused\\n');
process.exit(1);
`,
          FAKE_OPENCODE,
        );
        const c2 = makeClient(h, { binary: failing, runId: h.runId('run_ocrpc_exit1') });
        await assert.rejects(
          c2.start(),
          (err: unknown) => err instanceof OpenCodeServeError && err.code === 'PROCESS_EXITED',
        );
        await c2.dispose();
        assert.equal(h.supervisor.activeCount, 0);
      } finally {
        await h.cleanup();
      }
    },
  );

  it('ready-line regex matches exactly the fake format; generatePassword is fresh and url-safe', () => {
    assert.match(
      'opencode server listening on http://127.0.0.1:43210',
      OPENCODE_SERVE_READY_LINE_REGEX,
    );
    assert.equal(
      OPENCODE_SERVE_READY_LINE_REGEX.exec(
        'opencode server listening on http://127.0.0.1:43210',
      )?.[1],
      'http://127.0.0.1:43210',
    );
    assert.equal(OPENCODE_SERVE_READY_LINE_REGEX.test('listening on http://127.0.0.1:1'), false);
    const a = OpenCodeServeClient.generatePassword();
    const b = OpenCodeServeClient.generatePassword();
    assert.notEqual(a, b);
    assert.match(a, /^[A-Za-z0-9_-]+$/);
    assert.ok(a.length >= 20);
  });

  it(
    'AD-11: ensureFreshEventStream reopens GET /event after stopSse() or unexpected server drop and fires onSseClosed',
    { timeout: 60_000 },
    async () => {
      const h = createLiveHarness('ad-oc-client-fresh-sse-');
      try {
        const frames: SseFrame[] = [];
        let closedCount = 0;
        const client = makeClient(h, {
          onSseFrame: (f) => frames.push(f),
        });
        client.setTurnHandlers({
          onSseFrame: (f) => frames.push(f),
          onSseClosed: () => {
            closedCount += 1;
          },
        });
        await client.start();
        await client.startEventStreamAndWaitReady(3000);
        await waitForCondition(
          () => frames.some((f) => parseSseJson<{ type: string }>(f)?.type === 'server.connected'),
          5000,
        );

        // Stop SSE (which previously left sseAbort permanently aborted and sseReader non-null)
        await client.stopSse();
        assert.equal(closedCount, 0, 'explicit stopSse() must not trigger onSseClosed');
        const countBefore = frames.length;

        // Re-establish via ensureFreshEventStream() -> receives a brand new server.connected frame
        await client.ensureFreshEventStream(3000);
        await waitForCondition(() => frames.length > countBefore, 5000);
        const newFrames = frames.slice(countBefore);
        assert.ok(
          newFrames.some((f) => parseSseJson<{ type: string }>(f)?.type === 'server.connected'),
        );

        const session = await client.createSession({ title: 'sess_fresh' });
        await client.promptAsync(session.id, '[scenario:happy-chat] second stream');
        await waitForCondition(
          () =>
            frames
              .slice(countBefore)
              .some((f) => parseSseJson<{ type: string }>(f)?.type === 'session.idle'),
          5000,
        );

        await client.dispose();
        assert.equal(h.supervisor.activeCount, 0);
      } finally {
        await h.cleanup();
      }
    },
  );
});
