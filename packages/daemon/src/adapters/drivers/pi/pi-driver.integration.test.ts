import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { describe, it } from 'node:test';
import { isPosixPlatform, resolveSpawnTarget } from '../../../config/index.js';
import { SqliteStore } from '../../sqlite/index.js';
import { checkGitClean } from '../../git-overlay/baseline-scanner.js';
import { InvalidSessionIdError, PermissionBroker } from '../core/index.js';
import type { DriverTurnRequest } from '../core/index.js';
import {
  assertStaysAlive,
  collect,
  DETERMINISTIC_REAP_BACKEND,
  FAKE_PI,
  isPidAlive,
  killOrphans,
  mounterWithEditAfterBaseline,
  outOfScopeMounterStub,
  REAP_WAIT_MS,
  TEST_TIMEOUT_MS,
  types,
  type ToolFinished,
  type ToolStarted,
  type TurnFailed,
  waitForCondition,
  createDriverHarnessWith,
  type HarnessOptions,
} from '@agent-delegate/test-kit';
import {
  buildPiTurnPlan,
  filterPiSessionStatePaths,
  resolvePiSessionPath,
} from './pi-config-injector.js';
import { PiDriver } from './pi-driver.js';
import { PI_MISSING_SESSION_ID_MESSAGE } from './pi-stream-parser.js';
import { initializeStateRoot } from '../../../config/index.js';
import { SessionOverlay } from '../../git-overlay/session-overlay.js';
import { ProcessSupervisor } from '../../supervisor/index.js';
import { McpPermissionServer } from '../core/mcp-permission-server.js';

function createHarness(prefix: string, opts?: HarnessOptions) {
  return createDriverHarnessWith(
    {
      initializeStateRoot,
      createMemoryStore: () => new SqliteStore({ dbPath: ':memory:' }),
      createSupervisor: (args) => new ProcessSupervisor(args),
      createBroker: ({ repository, onPermissionRequested }) =>
        new PermissionBroker({
          repository,
          onEvent: (ev) => {
            if (ev.type === 'permission_requested') onPermissionRequested(ev.requestId);
          },
        }),
      createMounter: (args) => new SessionOverlay(args),
      createMcpServer: (args) => new McpPermissionServer(args),
    },
    prefix,
    opts,
  );
}

const T = { timeout: TEST_TIMEOUT_MS };
type Harness = Awaited<ReturnType<typeof createHarness>>;

function baseRequest(h: Harness, overrides: Partial<DriverTurnRequest> = {}): DriverTurnRequest {
  return {
    // Every spawning request gets a harness-unique runId (never a fixed literal): supervisor log
    // dirs and — on the `auto`/systemd backend — transient unit names derive from it.
    runId: h.runId('run_pi_base'),
    sessionId: 'sess_pi',
    prompt: '[scenario:happy-chat] hello pi',
    cwd: h.repoDir,
    sandboxDir: h.sandboxDir,
    env: h.env,
    ...overrides,
  };
}

function makeDriver(h: Harness): PiDriver {
  return new PiDriver({ supervisor: h.supervisor, broker: h.broker, env: h.env });
}

describe('F19 PiDriver (live fake-pi via ProcessSupervisor)', () => {
  it(
    'probe: installed/version/models superset/credentialSource; custom models.json + auth.json → authenticated',
    T,
    async () => {
      const h = await createHarness('ad-m5-pi-');
      try {
        const status = await makeDriver(h).probe({
          env: h.env,
          userHomeDir: path.join(h.tmp, 'home'),
          cwd: h.tmp,
        });
        assert.equal(status.adapterId, 'pi');
        assert.equal(status.installed, true);
        assert.equal(status.version, '0.35.0 (fake-pi)');
        assert.equal(status.executablePath, FAKE_PI);
        assert.equal(status.authStatus, 'unauthenticated');
        assert.equal(status.credentialSource, path.join(h.tmp, 'home', '.pi', 'agent'));
        for (const m of [
          'anthropic/claude-sonnet-4-5',
          'openai/gpt-5-codex',
          'deepseek/deepseek-chat',
        ]) {
          assert.ok(status.availableModels.includes(m), `missing default model ${m}`);
        }
        assert.equal(status.capabilities.interactiveApproval, false);
        assert.equal(makeDriver(h).adapterId, 'pi');
        assert.equal(makeDriver(h).capabilities.mcpStreamableHttp, false);

        const piAgentDir = path.join(h.tmp, 'pi-agent');
        fs.mkdirSync(piAgentDir, { recursive: true });
        fs.writeFileSync(
          path.join(piAgentDir, 'models.json'),
          JSON.stringify({ providers: { customprov: { models: [{ id: 'my-fast-model' }] } } }),
          'utf8',
        );
        fs.writeFileSync(path.join(piAgentDir, 'auth.json'), '{}', 'utf8');
        const custom = await makeDriver(h).probe({
          env: { ...h.env, PI_CODING_AGENT_DIR: piAgentDir },
          userHomeDir: path.join(h.tmp, 'home'),
        });
        assert.equal(custom.authStatus, 'authenticated');
        assert.equal(custom.credentialSource, piAgentDir);
        assert.ok(custom.availableModels.includes('customprov/my-fast-model'));
        assert.ok(custom.availableModels.includes('anthropic/claude-sonnet-4-5'));
      } finally {
        await h.cleanup();
      }
    },
  );

  it('probe: missing binary → installed:false, null version, empty models', T, async () => {
    const h = await createHarness('ad-m5-pi-');
    try {
      const status = await makeDriver(h).probe({
        binaryPath: path.join(h.tmp, 'no-such-pi'),
        env: h.env,
        userHomeDir: path.join(h.tmp, 'home'),
      });
      assert.equal(status.installed, false);
      assert.equal(status.version, null);
      assert.equal(status.executablePath, null);
      assert.deepEqual(status.availableModels, []);
      assert.equal(status.error?.includes('ENOENT'), true);
    } finally {
      await h.cleanup();
    }
  });

  it(
    'happy-chat: exact sequence, session file 0600 in 0700 dir, header id === nativeSessionId, argv/env exact',
    T,
    async () => {
      const h = await createHarness('ad-m5-pi-');
      try {
        const happyRunId = h.runId('run_pi_happy');
        const handle = makeDriver(h).startTurn(baseRequest(h, { runId: happyRunId }));
        const events = await collect(handle);
        const result = await handle.result;

        assert.deepEqual(types(events), [
          'turn_started',
          'thinking_delta',
          'text_delta',
          'usage_updated',
          'turn_completed',
        ]);
        assert.equal((events[1] as { delta: string }).delta, 'Analyzing request...');
        assert.equal((events[2] as { delta: string }).delta, 'Hello from fake-pi! Echo: hello pi');
        const usage = events[3];
        assert.equal(usage.type === 'usage_updated' && usage.inputTokens, 100);
        assert.equal(usage.type === 'usage_updated' && usage.outputTokens, 36);
        assert.equal(usage.type === 'usage_updated' && usage.cachedInputTokens, 10);
        assert.equal(usage.type === 'usage_updated' && usage.costUsd, 0.0014);
        const done = events[4];
        assert.equal(done.type === 'turn_completed' && done.stopReason, 'stop');
        assert.ok(
          done.type === 'turn_completed' && /^pi_sess_[0-9a-f]{12}$/.test(done.nativeSessionId),
        );
        assert.equal(result.status, 'completed');
        assert.equal(
          result.nativeSessionId,
          done.type === 'turn_completed' ? done.nativeSessionId : null,
        );
        assert.equal(result.text, 'Hello from fake-pi! Echo: hello pi');
        assert.equal(result.exitCode, 0);
        assert.equal(result.stopReason, 'stop');
        assert.deepEqual(result.usage, {
          inputTokens: 100,
          outputTokens: 36,
          cachedInputTokens: 10,
          costUsd: 0.0014,
        });

        const sessionPath = path.join(h.sandboxDir, 'pi-agent', 'session.jsonl');
        assert.equal(fs.existsSync(sessionPath), true);
        if (isPosixPlatform()) {
          assert.equal(fs.statSync(path.dirname(sessionPath)).mode & 0o777, 0o700);
          assert.equal(fs.statSync(sessionPath).mode & 0o777, 0o600);
        }
        const header = JSON.parse(fs.readFileSync(sessionPath, 'utf8').split('\n')[0]!) as {
          type: string;
          id: string;
        };
        assert.equal(header.type, 'session');
        assert.equal(header.id, result.nativeSessionId);

        const spec = h.supervisor.specs[0]!;
        assert.equal(spec.runId, happyRunId);
        assert.equal(spec.command, FAKE_PI);
        assert.equal(spec.cwd, h.repoDir);
        assert.equal(spec.timeoutMs, undefined);
        assert.deepEqual(spec.args, [
          '--mode',
          'json',
          '--session',
          sessionPath,
          '-nc',
          '-ne',
          '--no-mcp',
        ]);
        assert.equal(spec.env!.PI_CODING_AGENT_DIR, path.dirname(sessionPath));
        assert.equal(spec.env!.HOME, path.join(h.tmp, 'home'));
        assert.equal(spec.env!['AGENT_DELEGATE_DAEMON_TOKEN'], undefined);
        assert.equal(await checkGitClean(h.repoDir), true);
      } finally {
        await h.cleanup();
      }
    },
  );

  it(
    'happy-tools (readOnly): --tools read,grep,find,ls + tool events in order with rawPointer',
    T,
    async () => {
      const h = await createHarness('ad-m5-pi-');
      try {
        const handle = makeDriver(h).startTurn(
          baseRequest(h, {
            runId: h.runId('run_pi_tools'),
            prompt: '[scenario:happy-tools] inspect',
            readOnly: true,
          }),
        );
        const events = await collect(handle);
        const result = await handle.result;
        assert.deepEqual(types(events), [
          'turn_started',
          'thinking_delta',
          'tool_call_started',
          'tool_call_updated',
          'tool_call_finished',
          'text_delta',
          'usage_updated',
          'turn_completed',
        ]);
        const started = events[2] as ToolStarted;
        const updated = events[3];
        const finished = events[4] as ToolFinished;
        assert.equal(started.toolCallId, 'call_pi_1');
        assert.equal(started.toolName, 'read');
        assert.equal(started.category, 'read');
        assert.deepEqual(started.input, { path: 'README.md' });
        assert.equal(started.rawPointer.filePath, result.logPath);
        assert.equal(updated.type === 'tool_call_updated' && updated.outputDelta, 'Reading...');
        assert.equal(finished.output, '# README');
        assert.equal(finished.isError, false);
        assert.equal(result.status, 'completed');
        assert.equal(result.text, 'Read README.md and completed tool execution.');
        const args = h.supervisor.specs[0]!.args!;
        assert.deepEqual(args.slice(args.indexOf('--tools'), args.indexOf('--tools') + 2), [
          '--tools',
          'read,grep,find,ls',
        ]);
        assert.equal(args.includes('--'), false);
        assert.equal(args.includes('-nc'), true);
        assert.equal(args.includes('-ne'), true);
        assert.equal(args.includes('--no-mcp'), true);
        assert.equal(await checkGitClean(h.repoDir), true);
      } finally {
        await h.cleanup();
      }
    },
  );

  it(
    'disableAllTools → --no-tools, zero tool events; workspaceBound:false → --no-tools',
    T,
    async () => {
      const h = await createHarness('ad-m5-pi-');
      try {
        const driver = makeDriver(h);
        const t1 = driver.startTurn(
          baseRequest(h, {
            runId: h.runId('run_pi_no_tools'),
            prompt: '[scenario:happy-tools] inspect',
            disableAllTools: true,
          }),
        );
        const [e1, r1] = await Promise.all([collect(t1), t1.result]);
        assert.equal(r1.status, 'completed');
        assert.equal(
          e1.some((e) => e.type.startsWith('tool_call')),
          false,
        );
        assert.ok(h.supervisor.specs[0]!.args!.includes('--no-tools'));
        assert.equal(h.supervisor.specs[0]!.args!.includes('--tools'), false);
        assert.match(r1.text, /Tools disabled/);

        const t2 = driver.startTurn(
          baseRequest(h, {
            runId: h.runId('run_pi_unbound'),
            prompt: '[scenario:happy-tools] inspect',
            workspaceBound: false,
          }),
        );
        assert.equal((await t2.result).status, 'completed');
        assert.ok(h.supervisor.specs[1]!.args!.includes('--no-tools'));
      } finally {
        await h.cleanup();
      }
    },
  );

  it(
    'permission-hang: Pi never suspends → no permission_requested; resolvePermission on unknown id is a no-op',
    T,
    async () => {
      const h = await createHarness('ad-m5-pi-');
      try {
        const driver = makeDriver(h);
        const handle = driver.startTurn(
          baseRequest(h, {
            runId: h.runId('run_pi_perm'),
            prompt: '[scenario:permission-hang] push',
          }),
        );
        const events = await collect(handle);
        const result = await handle.result;
        assert.equal(
          events.some((e) => e.type === 'permission_requested'),
          false,
        );
        assert.equal(h.broker.pendingCount(), 0);
        assert.equal(result.status, 'completed');
        await driver.resolvePermission('perm_unknown', 'allow_once');
        assert.equal(h.broker.pendingCount(), 0);
      } finally {
        await h.cleanup();
      }
    },
  );

  it(
    'resume-memory over 3 turns: same --session path, header id stable, recall works; resume id never on argv',
    T,
    async () => {
      const h = await createHarness('ad-m5-pi-');
      try {
        const driver = makeDriver(h);
        const r1 = await driver.startTurn(
          baseRequest(h, {
            runId: h.runId('run_pi_mem1'),
            prompt: '[scenario:resume-memory] Remember canary is PI-GOLD-8',
          }),
        ).result;
        assert.equal(r1.status, 'completed');
        assert.match(r1.nativeSessionId!, /^pi_sess_[0-9a-f]{12}$/);
        const r2 = await driver.startTurn(
          baseRequest(h, { runId: h.runId('run_pi_mem2'), prompt: 'What was my canary?' }),
        ).result;
        assert.equal(r2.status, 'completed');
        assert.equal(r2.nativeSessionId, r1.nativeSessionId);
        assert.ok(r2.text.includes('PI-GOLD-8'));
        const r3 = await driver.startTurn(
          baseRequest(h, { runId: h.runId('run_pi_mem3'), prompt: 'And again?' }),
        ).result;
        assert.equal(r3.status, 'completed');
        assert.equal(r3.nativeSessionId, r1.nativeSessionId);

        const sessionPath = path.join(h.sandboxDir, 'pi-agent', 'session.jsonl');
        assert.deepEqual(
          h.supervisor.specs.map((s) => s.args![s.args!.indexOf('--session') + 1]),
          [sessionPath, sessionPath, sessionPath],
        );
        const r4 = await driver.startTurn(
          baseRequest(h, {
            runId: h.runId('run_pi_mem4'),
            prompt: 'x',
            resumeNativeSessionId: r1.nativeSessionId!,
          }),
        ).result;
        assert.equal(r4.status, 'completed');
        assert.equal(r4.nativeSessionId, r1.nativeSessionId);
        assert.equal(h.supervisor.specs[3]!.args!.includes(r1.nativeSessionId!), false);
      } finally {
        await h.cleanup();
      }
    },
  );

  it('rate-limit → failed/rate_limited, exit 1, stopReason error', T, async () => {
    const h = await createHarness('ad-m5-pi-');
    try {
      const handle = makeDriver(h).startTurn(
        baseRequest(h, { runId: h.runId('run_pi_rl'), prompt: '[scenario:rate-limit] go' }),
      );
      const events = await collect(handle);
      const result = await handle.result;
      assert.equal(result.status, 'failed');
      assert.equal(result.failureReason, 'rate_limited');
      assert.equal(result.exitCode, 1);
      assert.equal(result.errorMessage, '429 Too Many Requests: rate limit exceeded');
      assert.equal(result.stopReason, 'error');
      assert.equal((events.at(-1) as TurnFailed).reason, 'rate_limited');
      assert.equal(
        events.some((e) => e.type === 'turn_completed'),
        false,
      );
    } finally {
      await h.cleanup();
    }
  });

  it('exit0-error → failed/error with exit 0, no turn_completed, no usage event', T, async () => {
    const h = await createHarness('ad-m5-pi-');
    try {
      const handle = makeDriver(h).startTurn(
        baseRequest(h, { runId: h.runId('run_pi_exit0'), prompt: '[scenario:exit0-error] fail' }),
      );
      const events = await collect(handle);
      const result = await handle.result;
      assert.equal(result.status, 'failed');
      assert.equal(result.failureReason, 'error');
      assert.equal(result.exitCode, 0);
      assert.equal(result.errorMessage, 'Simulated Pi exit-0 assistant error');
      assert.equal(result.stopReason, 'error');
      assert.deepEqual(result.usage, {
        inputTokens: 100,
        outputTokens: 36,
        cachedInputTokens: 10,
        costUsd: 0.0014,
      });
      assert.deepEqual(types(events), ['turn_started', 'turn_failed']);
    } finally {
      await h.cleanup();
    }
  });

  it(
    'missing/unsafe session id (pre-seeded "-bad" header) → failed/error with exact message, nativeSessionId null',
    T,
    async () => {
      const h = await createHarness('ad-m5-pi-');
      try {
        const sessionPath = path.join(h.sandboxDir, 'pi-agent', 'session.jsonl');
        fs.mkdirSync(path.dirname(sessionPath), { recursive: true });
        fs.writeFileSync(
          sessionPath,
          `${JSON.stringify({ type: 'session', version: 3, id: '-bad', timestamp: 't', cwd: h.repoDir })}\n`,
          'utf8',
        );
        const handle = makeDriver(h).startTurn(
          baseRequest(h, { runId: h.runId('run_pi_badid'), prompt: '[scenario:happy-chat] x' }),
        );
        const events = await collect(handle);
        const result = await handle.result;
        assert.equal(result.status, 'failed');
        assert.equal(result.failureReason, 'error');
        assert.equal(result.nativeSessionId, null);
        assert.equal(result.errorMessage, PI_MISSING_SESSION_ID_MESSAGE);
        assert.equal((events.at(-1) as TurnFailed).message, PI_MISSING_SESSION_ID_MESSAGE);
        assert.equal(
          events.some((e) => e.type === 'turn_completed'),
          false,
        );
      } finally {
        await h.cleanup();
      }
    },
  );

  it(
    'orphan-grandchild: abort → grandchild reaped; turn aborted (backend forced, no systemd unit name)',
    T,
    async () => {
      const h = await createHarness('ad-m5-pi-', { backend: DETERMINISTIC_REAP_BACKEND });
      const orphans: number[] = [];
      try {
        // `auto` would pick Tier-1 systemd on a box with a user bus, naming the transient unit after
        // the runId — a unit leaked by an earlier killed run (or a concurrent suite reusing the id)
        // then makes the spawn fail instantly. The explicit pin here (and the harness default)
        // removes that whole class of load-dependent failure.
        assert.equal(h.detectBackend(), DETERMINISTIC_REAP_BACKEND ?? 'process_group');
        const handle = makeDriver(h).startTurn(
          baseRequest(h, {
            runId: h.runId('run_pi_orphan'),
            prompt: '[scenario:orphan-grandchild] spawn worker',
            env: {
              ...h.env,
              FAKE_CLI_SCENARIO: JSON.stringify({
                scenario: 'orphan-grandchild',
                delayMs: 15000,
                orphanTtlMs: 30000,
              }),
            },
          }),
        );
        let orphanPid: number | null = null;
        void (async () => {
          for await (const ev of handle.events) {
            if (ev.type === 'tool_call_finished') {
              const m = /ORPHAN_GRANDCHILD_PID=(\d+)/.exec(String(ev.output));
              if (m?.[1]) {
                orphanPid = Number(m[1]);
              }
            }
          }
        })();
        await waitForCondition(() => orphanPid !== null);
        const pid = orphanPid!;
        orphans.push(pid);
        assert.equal(isPidAlive(pid), true);
        await handle.abort();
        assert.equal((await handle.result).status, 'aborted');
        await waitForCondition(() => !isPidAlive(pid), REAP_WAIT_MS);
        assert.equal(isPidAlive(pid), false);
      } finally {
        killOrphans(orphans);
        await h.cleanup();
      }
    },
  );

  it('hang + abort → aborted', T, async () => {
    const h = await createHarness('ad-m5-pi-');
    try {
      const handle = makeDriver(h).startTurn(
        baseRequest(h, { runId: h.runId('run_pi_hang'), prompt: '[scenario:hang] wait' }),
      );
      const seen: string[] = [];
      void (async () => {
        for await (const ev of handle.events) {
          seen.push(ev.type);
        }
      })();
      await waitForCondition(() => seen.includes('text_delta'));
      await handle.abort();
      const result = await handle.result;
      assert.equal(result.status, 'aborted');
      assert.equal(result.failureReason, 'aborted');
      assert.equal(seen.at(-1), 'turn_failed');
    } finally {
      await h.cleanup();
    }
  });

  it(
    'malformed-jsonl: junk → zero events; giant delta intact; types exactly [turn_started, text_delta, usage_updated, turn_completed]',
    T,
    async () => {
      const h = await createHarness('ad-m5-pi-');
      try {
        const handle = makeDriver(h).startTurn(
          baseRequest(h, {
            runId: h.runId('run_pi_malformed'),
            prompt: '[scenario:malformed-jsonl] giant',
          }),
        );
        const events = await collect(handle);
        const result = await handle.result;
        assert.deepEqual(types(events), [
          'turn_started',
          'text_delta',
          'usage_updated',
          'turn_completed',
        ]);
        const delta = (events[1] as { delta: string }).delta;
        assert.ok(
          delta.startsWith('中文🚀_GIANT_PAYLOAD_START_') && delta.endsWith('_GIANT_PAYLOAD_END'),
        );
        assert.ok(
          Buffer.byteLength(delta, 'utf8') > 65536,
          'giant delta must exceed 64 KiB and stay intact',
        );
        assert.equal(result.status, 'completed');
      } finally {
        await h.cleanup();
      }
    },
  );

  it('crash → failed/error exit 1 with stderr tail', T, async () => {
    const h = await createHarness('ad-m5-pi-');
    try {
      const handle = makeDriver(h).startTurn(
        baseRequest(h, { runId: h.runId('run_pi_crash'), prompt: '[scenario:crash] boom' }),
      );
      const events = await collect(handle);
      const result = await handle.result;
      assert.deepEqual(types(events), ['turn_started', 'text_delta', 'turn_failed']);
      assert.equal(result.status, 'failed');
      assert.equal(result.failureReason, 'error');
      assert.equal(result.exitCode, 1);
      assert.match(result.errorMessage!, /simulated mid-turn process crash/);
    } finally {
      await h.cleanup();
    }
  });

  it('timeout (800ms) → timed_out; timeoutMs forwarded', T, async () => {
    const h = await createHarness('ad-m5-pi-');
    try {
      const handle = makeDriver(h).startTurn(
        baseRequest(h, {
          runId: h.runId('run_pi_timeout'),
          prompt: '[scenario:hang] wait',
          timeoutMs: 800,
        }),
      );
      const result = await handle.result;
      assert.equal(result.status, 'timed_out');
      assert.equal(result.failureReason, 'error');
      assert.equal(h.supervisor.specs[0]!.timeoutMs, 800);
    } finally {
      await h.cleanup();
    }
  });

  it('invalid ids → sync InvalidSessionIdError before spawn; no sandboxDir/env.PI_CODING_AGENT_DIR → clear Error; resolvePiSessionPath', () => {
    // Fixed runId literals ('r'): every startTurn throws synchronously BEFORE any spawn
    // (asserted via `spawned === 0`) and the plan builders never spawn, so no id ever reaches
    // a supervisor log dir or a systemd unit name.
    let spawned = 0;
    const supervisor = {
      spawnManaged: () => {
        spawned += 1;
        return Promise.reject(new Error('must not spawn'));
      },
    };
    const store = new SqliteStore({ dbPath: ':memory:' });
    try {
      const driver = new PiDriver({
        supervisor,
        broker: new PermissionBroker({ repository: store.repos.permissionRequests }),
      });
      for (const value of ['-abc', '..', 'a/b', 'a b', 'x\0y']) {
        assert.throws(
          () =>
            driver.startTurn({
              runId: 'r',
              sessionId: 'sess_ok',
              prompt: 'x',
              sandboxDir: path.join(os.tmpdir(), 'sb'),
              resumeNativeSessionId: value,
            }),
          (err: unknown) => err instanceof InvalidSessionIdError && err.field === 'nativeSessionId',
        );
      }
      assert.throws(
        () =>
          driver.startTurn({
            runId: 'r',
            sessionId: '-sess',
            prompt: 'x',
            sandboxDir: path.join(os.tmpdir(), 'sb'),
          }),
        (err: unknown) => err instanceof InvalidSessionIdError && err.field === 'sessionId',
      );
      assert.throws(
        () =>
          driver.startTurn({
            runId: 'r',
            sessionId: 'sess_ok',
            prompt: 'x',
            sandboxDir: path.join(os.tmpdir(), 'sb'),
            model: '--no-tools',
          }),
        (err: unknown) => err instanceof InvalidSessionIdError && err.field === 'cliFlag',
      );
      assert.throws(
        () =>
          driver.startTurn({
            runId: 'r',
            sessionId: 'sess_ok',
            prompt: 'x',
            env: { PATH: '/bin' },
          }),
        (err: unknown) =>
          err instanceof Error &&
          /PiDriver requires req\.sandboxDir or env\.PI_CODING_AGENT_DIR/.test(err.message),
      );
      assert.equal(spawned, 0);
    } finally {
      store.close();
    }
    const piAgentDir = path.resolve('/pi/agent');
    const envRes = resolvePiSessionPath({
      runId: 'r',
      sessionId: 's',
      prompt: 'x',
      env: { PI_CODING_AGENT_DIR: piAgentDir },
    });
    assert.equal(envRes.ok, true);
    if (envRes.ok) {
      assert.equal(envRes.sessionPath, path.join(piAgentDir, 'session.jsonl'));
      assert.equal(envRes.agentDir, piAgentDir);
    }
    assert.equal(resolvePiSessionPath({ runId: 'r', sessionId: 's', prompt: 'x' }).ok, false);
  });

  it('argv & env exact via buildPiTurnPlan: model / systemPrompt / tools flags / "--" positional / PI_CODING_AGENT_DIR forced', () => {
    const sandboxDir = path.resolve('/sb');
    const fromEnvDir = path.resolve('/from-env');
    const env: NodeJS.ProcessEnv = {
      AGENT_DELEGATE_PI_BIN: '/bin/pi-x',
      PI_CODING_AGENT_DIR: '/stale/agent',
    };
    const base = {
      runId: 'run_argv',
      sessionId: 'sess_argv',
      prompt: '[scenario:x] --not-a-flag',
      cwd: '/repo',
      sandboxDir,
      env,
    } as const;
    const plan = (req: Partial<DriverTurnRequest>) =>
      buildPiTurnPlan({ ...base, ...req } as DriverTurnRequest, { env });

    const writable = plan({});
    assert.equal(writable.binary, '/bin/pi-x');
    const sessionPath = path.join(sandboxDir, 'pi-agent', 'session.jsonl');
    assert.deepEqual(writable.args, [
      '--mode',
      'json',
      '--session',
      sessionPath,
      '-nc',
      '-ne',
      '--no-mcp',
    ]);
    assert.equal(writable.env.PI_CODING_AGENT_DIR, path.join(sandboxDir, 'pi-agent'));
    assert.equal(writable.policyMode, 'writable');

    const full = plan({
      model: 'anthropic/claude-sonnet-4-5',
      systemPrompt: '- be brief',
      readOnly: true,
    });
    assert.deepEqual(full.args, [
      '--mode',
      'json',
      '--session',
      sessionPath,
      '-nc',
      '-ne',
      '--no-mcp',
      '--model',
      'anthropic/claude-sonnet-4-5',
      '--append-system-prompt',
      '- be brief',
      '--tools',
      'read,grep,find,ls',
    ]);
    const envDir = buildPiTurnPlan(
      {
        runId: 'r',
        sessionId: 's',
        prompt: 'p',
        env: { PI_CODING_AGENT_DIR: fromEnvDir },
      } as DriverTurnRequest,
      { env: { PI_CODING_AGENT_DIR: fromEnvDir } },
    );
    assert.equal(envDir.sessionPath, path.join(fromEnvDir, 'session.jsonl'));
  });

  it('out-of-scope (structural mounter stub) → failed/error with outOfScopePaths', T, async () => {
    const h = await createHarness('ad-m5-pi-');
    try {
      const stub = outOfScopeMounterStub(h.repoDir, ['outside.txt']);
      const driver = new PiDriver({
        supervisor: h.supervisor,
        broker: h.broker,
        env: h.env,
        mounter: stub,
      });
      const handle = driver.startTurn(
        baseRequest(h, { runId: h.runId('run_pi_oos'), allowPaths: ['docs/**'] }),
      );
      const events = await collect(handle);
      const result = await handle.result;
      assert.equal(result.status, 'failed');
      assert.equal(result.failureReason, 'error');
      assert.deepEqual(result.outOfScopePaths, ['outside.txt']);
      assert.match(result.errorMessage!, /^Out-of-scope workspace edits detected: outside\.txt$/);
      assert.deepEqual(types(events), [
        'turn_started',
        'thinking_delta',
        'text_delta',
        'usage_updated',
        'turn_failed',
      ]);
    } finally {
      await h.cleanup();
    }
  });

  it(
    'cwd-less request falls back to sandboxDir cwd: Pi session-state write under pi-agent/ is NOT out-of-scope (real mounter)',
    T,
    async () => {
      const h = await createHarness('ad-m5-pi-');
      try {
        // Mirrors the F20 service behavior when the REST request carries no cwd: the driver
        // falls back to `cwd = sandboxDir`, so the real verifier sees `pi-agent/session.jsonl`
        // appear inside the verified workspace. That is Pi bookkeeping, not an agent edit.
        const driver = new PiDriver({
          supervisor: h.supervisor,
          broker: h.broker,
          env: h.env,
          mounter: h.mounter,
        });
        const handle = driver.startTurn(
          baseRequest(h, {
            runId: h.runId('run_pi_sandbox_cwd'),
            cwd: undefined,
            prompt: '[scenario:happy-tools] hello pi',
          }),
        );
        const events = await collect(handle);
        const result = await handle.result;
        assert.equal(result.status, 'completed', result.errorMessage ?? '');
        assert.equal(result.outOfScopePaths, undefined);
        assert.deepEqual(types(events).slice(-2), ['usage_updated', 'turn_completed']);
        assert.equal(h.supervisor.specs[0]!.cwd, h.sandboxDir);
        const sessionPath = path.join(h.sandboxDir, 'pi-agent', 'session.jsonl');
        assert.equal(fs.existsSync(sessionPath), true);
        assert.equal(result.nativeSessionId !== null, true);
        // The user workspace itself stayed pristine.
        assert.equal(await checkGitClean(h.repoDir), true);
      } finally {
        await h.cleanup();
      }
    },
  );

  it(
    'cwd-less fallback still fails on REAL out-of-scope edits next to pi-agent/ (real mounter)',
    T,
    async () => {
      const h = await createHarness('ad-m5-pi-', { backend: DETERMINISTIC_REAP_BACKEND });
      try {
        // Anti-flake: the rogue edit must land AFTER the baseline capture and BEFORE the post-turn
        // verification. Writing it from the test body after the first `text_delta` raced the fake CLI,
        // which emits its closing frames and exits within ~1 ms — under a full parallel suite the
        // verifier's snapshot sometimes ran first and legitimately saw no change (`completed`).
        // Both mounter methods stay REAL; only the moment of the simulated agent edit is pinned.
        let edits = 0;
        const mounter = mounterWithEditAfterBaseline(h.mounter, () => {
          edits += 1;
          fs.writeFileSync(path.join(h.sandboxDir, 'rogue.txt'), 'agent edit\n', 'utf8');
        });
        const driver = new PiDriver({
          supervisor: h.supervisor,
          broker: h.broker,
          env: h.env,
          mounter,
        });
        const handle = driver.startTurn(
          baseRequest(h, { runId: h.runId('run_pi_sandbox_oos'), cwd: undefined }),
        );
        const result = await handle.result;
        assert.equal(edits, 1);
        assert.equal(result.status, 'failed');
        assert.equal(result.failureReason, 'error');
        assert.deepEqual(result.outOfScopePaths, ['rogue.txt']);
        assert.match(result.errorMessage!, /^Out-of-scope workspace edits detected: rogue\.txt$/);
      } finally {
        await h.cleanup();
      }
    },
  );

  it(
    'cwd-less fallback: real verifier sees a rogue edit written DURING the turn (baseline → edit → verify order asserted)',
    T,
    async () => {
      const h = await createHarness('ad-m5-pi-', { backend: DETERMINISTIC_REAP_BACKEND });
      try {
        // Companion to the seam test above, with the mounter itself untouched: a RECORDING spy (both
        // methods delegate to the real SessionOverlay) proves the driver's ordering, and the edit is
        // written from inside the baseline call's completion — i.e. strictly after the baseline
        // snapshot and strictly before `verifyAllowPaths` is ever invoked. The order is ASSERTED, so a
        // mis-ordering fails loudly instead of silently yielding `completed`.
        const order: string[] = [];
        const real = h.mounter;
        const spy = {
          captureWorkspaceBaseline: async (
            cwd: Parameters<typeof real.captureWorkspaceBaseline>[0],
            opts?: Parameters<typeof real.captureWorkspaceBaseline>[1],
          ) => {
            const baseline = await real.captureWorkspaceBaseline(cwd, opts);
            order.push('baseline');
            fs.writeFileSync(path.join(h.sandboxDir, 'rogue.txt'), 'agent edit\n', 'utf8');
            order.push('edit');
            return baseline;
          },
          verifyAllowPaths: (...args: Parameters<typeof real.verifyAllowPaths>) => {
            order.push('verify');
            return real.verifyAllowPaths(...args);
          },
        };
        const driver = new PiDriver({
          supervisor: h.supervisor,
          broker: h.broker,
          env: h.env,
          mounter: spy,
        });
        const handle = driver.startTurn(
          baseRequest(h, { runId: h.runId('run_pi_sandbox_oos_live'), cwd: undefined }),
        );
        const result = await handle.result;
        assert.deepEqual(order, ['baseline', 'edit', 'verify']);
        assert.equal(result.status, 'failed');
        assert.equal(result.failureReason, 'error');
        assert.deepEqual(result.outOfScopePaths, ['rogue.txt']);
        assert.match(result.errorMessage!, /^Out-of-scope workspace edits detected: rogue\.txt$/);
        assert.equal(await checkGitClean(h.repoDir), true);
      } finally {
        await h.cleanup();
      }
    },
  );

  it('filterPiSessionStatePaths: only agent-dir-internal paths are exempt, and only when the dir is inside cwd', () => {
    const cwd = path.resolve('/tmp/ws');
    const inside = path.join(cwd, 'pi-agent');
    assert.deepEqual(
      filterPiSessionStatePaths(cwd, inside, [
        'pi-agent/session.jsonl',
        'pi-agent/models.json',
        'rogue.txt',
        'pi-agentish/x',
      ]),
      ['rogue.txt', 'pi-agentish/x'],
    );
    // Agent dir outside the workspace (normal sandbox layout): nothing is exempt.
    assert.deepEqual(
      filterPiSessionStatePaths(cwd, path.resolve('/tmp/other/pi-agent'), [
        'pi-agent/session.jsonl',
      ]),
      ['pi-agent/session.jsonl'],
    );
    // Agent dir === cwd: no relative prefix exists → nothing is exempt (no blanket bypass).
    assert.deepEqual(filterPiSessionStatePaths(cwd, cwd, ['session.jsonl']), ['session.jsonl']);
    // Parent-traversal agent dir: nothing is exempt.
    assert.deepEqual(filterPiSessionStatePaths(cwd, path.resolve('/tmp/pi-agent'), ['x']), ['x']);
    assert.deepEqual(filterPiSessionStatePaths(cwd, inside, []), []);
  });

  it('signal: pre-aborted → no spawn & aborted; mid-turn abort → aborted', T, async () => {
    const h = await createHarness('ad-m5-pi-');
    try {
      const driver = makeDriver(h);
      const pre = new AbortController();
      pre.abort();
      const h1 = driver.startTurn(
        baseRequest(h, { runId: h.runId('run_pi_pre'), signal: pre.signal }),
      );
      const [e1, r1] = await Promise.all([collect(h1), h1.result]);
      assert.equal(h.supervisor.specs.length, 0);
      assert.deepEqual(types(e1), ['turn_started', 'turn_failed']);
      assert.equal(r1.status, 'aborted');

      const mid = new AbortController();
      const h2 = driver.startTurn(
        baseRequest(h, {
          runId: h.runId('run_pi_sig'),
          prompt: '[scenario:hang] wait',
          signal: mid.signal,
        }),
      );
      const seen: string[] = [];
      void (async () => {
        for await (const ev of h2.events) {
          seen.push(ev.type);
        }
      })();
      await waitForCondition(() => seen.includes('text_delta'));
      mid.abort();
      const r2 = await h2.result;
      assert.equal(r2.status, 'aborted');
      assert.equal(seen.at(-1), 'turn_failed');
    } finally {
      await h.cleanup();
    }
  });

  it('disposeSession aborts in-flight turn', T, async () => {
    const h = await createHarness('ad-m5-pi-');
    try {
      const driver = makeDriver(h);
      const handle = driver.startTurn(
        baseRequest(h, { runId: h.runId('run_pi_dispose'), prompt: '[scenario:hang] wait' }),
      );
      const seen: string[] = [];
      void (async () => {
        for await (const ev of handle.events) {
          seen.push(ev.type);
        }
      })();
      await waitForCondition(() => seen.includes('text_delta'));
      await driver.disposeSession('sess_pi');
      assert.equal((await handle.result).status, 'aborted');
    } finally {
      await h.cleanup();
    }
  });

  it(
    'disposeSession(session-A) does NOT abort an active in-flight run on session-B',
    T,
    async () => {
      const h = await createHarness('ad-m5-pi-dispose-iso-');
      try {
        const driver = makeDriver(h);
        const runIdA = h.runId('run_pi_sess_a');
        const runIdB = h.runId('run_pi_sess_b');
        const handleA = driver.startTurn(
          baseRequest(h, {
            runId: runIdA,
            sessionId: 'session-A',
            sandboxDir: path.join(h.tmp, 'sb-a'),
            prompt: '[scenario:hang] wait A',
          }),
        );
        const handleB = driver.startTurn(
          baseRequest(h, {
            runId: runIdB,
            sessionId: 'session-B',
            sandboxDir: path.join(h.tmp, 'sb-b'),
            prompt: '[scenario:hang] wait B',
          }),
        );
        const seenA: string[] = [];
        const seenB: string[] = [];
        let settledB = false;
        void handleB.result.then(() => {
          settledB = true;
        });
        void (async () => {
          for await (const ev of handleA.events) {
            seenA.push(ev.type);
          }
        })();
        void (async () => {
          for await (const ev of handleB.events) {
            seenB.push(ev.type);
          }
        })();
        await waitForCondition(
          () => seenA.includes('text_delta') && seenB.includes('text_delta'),
          15_000,
        );

        const procB = h.supervisor.handles.find((hd) => hd.runId === runIdB);
        assert.ok(procB !== undefined && procB.pid !== null, 'session-B process must exist');

        await driver.disposeSession('session-A');
        const resultA = await handleA.result;
        assert.equal(resultA.status, 'aborted');

        await assertStaysAlive(
          procB.pid,
          250,
          'session-B must stay alive when session-A is disposed',
        );
        assert.equal(
          settledB,
          false,
          'session-B turn must remain active after disposing session-A',
        );
        assert.equal(seenB.includes('turn_failed'), false);

        await handleB.abort();
        const resultB = await handleB.result;
        assert.equal(resultB.status, 'aborted');
      } finally {
        await h.cleanup();
      }
    },
  );

  it(
    'M6 onProcessSpawned: live identity (runId + handle logPath/stderrPath) reported before the turn ends; spawn failure never fires it',
    T,
    async () => {
      const h = await createHarness('ad-m6w1-pi-');
      try {
        const liveRunId = h.runId('run_pi_live_id');
        const seen: Array<{ processRunId: string; logPath: string; stderrPath: string }> = [];
        let resultDone = false;
        const driver = new PiDriver({
          supervisor: h.supervisor,
          broker: h.broker,
          env: h.env,
          onProcessSpawned: (info) => {
            assert.equal(
              resultDone,
              false,
              'onProcessSpawned must fire before the terminal result',
            );
            seen.push(info);
          },
        });
        const handle = driver.startTurn(baseRequest(h, { runId: liveRunId }));
        const result = await handle.result.finally(() => {
          resultDone = true;
        });
        assert.equal(result.status, 'completed');
        assert.equal(seen.length, 1, 'exactly one durable pi process per turn');
        assert.equal(seen[0]!.processRunId, liveRunId);
        assert.equal(seen[0]!.logPath, h.supervisor.handles[0]!.logPath);
        assert.equal(seen[0]!.stderrPath, h.supervisor.handles[0]!.stderrPath);
        assert.equal(seen[0]!.logPath, result.logPath);
        assert.equal(seen[0]!.stderrPath, result.stderrPath);
        assert.ok(fs.existsSync(seen[0]!.logPath));

        // Spawn failure: a supervisor whose spawnManaged REJECTS (true spawn-failure contract;
        // on the Linux subreaper backend a missing binary spawns the wrapper fine and exits 127,
        // which is a post-spawn failure, not a spawn rejection). Listener must NOT fire.
        const failSeen: string[] = [];
        const rejectingSupervisor = {
          spawnManaged: () => Promise.reject(new Error('spawn ENOENT (simulated)')),
        };
        const failDriver = new PiDriver({
          supervisor: rejectingSupervisor,
          broker: h.broker,
          env: h.env,
          onProcessSpawned: (info) => failSeen.push(info.processRunId),
        });
        const failHandle = failDriver.startTurn(
          baseRequest(h, { runId: h.runId('run_pi_spawnfail') }),
        );
        const failResult = await failHandle.result;
        assert.equal(failResult.status, 'failed');
        assert.deepEqual(failSeen, [], 'spawn failure must never report a live process');
      } finally {
        await h.cleanup();
      }
    },
  );

  it(
    'M6 turn_started ordering: first turn_started is observable only AFTER the spawn was issued (running ⇒ process exists)',
    T,
    async () => {
      const h = await createHarness('ad-m6w1-pi-order-');
      try {
        // A delayed spawn widens the window so the assertion is deterministic: pre-fix, the
        // synchronous turn_started push is delivered to the pending iterator WHILE the spawn is
        // still in flight (specs.length === 0). Post-fix it can only arrive after the spawn.
        const inner = h.supervisor;
        const delayed = {
          spawnManaged: async (spec: Parameters<typeof inner.spawnManaged>[0]) => {
            await new Promise((r) => setTimeout(r, 150));
            return inner.spawnManaged(spec);
          },
        };
        const driver = new PiDriver({ supervisor: delayed, broker: h.broker, env: h.env });
        const handle = driver.startTurn(
          baseRequest(h, {
            runId: h.runId('run_pi_ts_order'),
            prompt: '[scenario:hang] wait',
          }),
        );
        let sawTurnStarted = false;
        for await (const ev of handle.events) {
          if (ev.type === 'turn_started' && !sawTurnStarted) {
            sawTurnStarted = true;
            assert.ok(
              h.supervisor.specs.length >= 1,
              'turn_started must not be observable before the spawn was issued',
            );
            await handle.abort();
          }
        }
        assert.equal(sawTurnStarted, true);
        const result = await handle.result;
        assert.equal(result.status, 'aborted');
      } finally {
        await h.cleanup();
      }
    },
  );

  it(
    'M6 F19: agent_end stopReason "length" (truncated output, exit 0) → failed/error, no turn_completed, one turn_failed',
    T,
    async () => {
      const h = await createHarness('ad-m6w1-pi-length-');
      try {
        // Stub CLI (never the real pi): emits a session header, a partial text delta, then an
        // agent_end whose last assistant message carries stopReason 'length' — and exits 0.
        const bin = path.join(h.tmp, 'pi-length-stub');
        const frames = [
          { type: 'session', id: 'pi_length_sess_1' },
          { type: 'turn_start' },
          {
            type: 'message_update',
            assistantMessageEvent: { type: 'text_delta', delta: 'partial answer that got trun' },
          },
          {
            type: 'agent_end',
            messages: [
              {
                role: 'assistant',
                stopReason: 'length',
                content: [{ type: 'text', text: 'partial answer that got trun' }],
              },
            ],
          },
        ];
        const emit = frames
          .map((f) => `process.stdout.write(${JSON.stringify(`${JSON.stringify(f)}\n`)});`)
          .join('\n');
        fs.writeFileSync(
          bin,
          `#!/usr/bin/env node\nprocess.stdin.resume();\n${emit}\nprocess.exit(0);\n`,
          { mode: 0o755 },
        );

        const handle = makeDriver(h).startTurn(
          baseRequest(h, {
            runId: h.runId('run_pi_length'),
            binaryPath: bin,
          }),
        );
        const events = await collect(handle);
        const result = await handle.result;
        assert.equal(result.status, 'failed', 'stopReason=length must not complete');
        assert.equal(result.failureReason, 'error');
        assert.equal(result.exitCode, 0);
        assert.equal(
          events.some((e) => e.type === 'turn_completed'),
          false,
          'no turn_completed for a truncated turn',
        );
        const failedEvents = events.filter((e) => e.type === 'turn_failed');
        assert.equal(failedEvents.length, 1, 'exactly one turn_failed');
        assert.equal(failedEvents[0]?.type === 'turn_failed' && failedEvents[0].reason, 'error');
        assert.equal(events.at(-1)?.type, 'turn_failed');
      } finally {
        await h.cleanup();
      }
    },
  );

  it(
    'M6 T3-16 probe existence: nonexistent override → installed:false + executablePath:null + error; found override → real path',
    T,
    async () => {
      const h = await createHarness('ad-m6w1-pi-probe-');
      try {
        const driver = makeDriver(h);
        const missing = path.join(h.tmp, 'no-such-pi-override');
        const bad = await driver.probe({
          binaryPath: missing,
          env: h.env,
          userHomeDir: path.join(h.tmp, 'home'),
        });
        assert.equal(bad.installed, false);
        assert.equal(
          bad.executablePath,
          null,
          'a configured-but-nonexistent override must not be echoed as executablePath',
        );
        assert.equal(bad.version, null);
        assert.ok(typeof bad.error === 'string' && bad.error.length > 0, 'error must be set');

        const found = await driver.probe({
          binaryPath: FAKE_PI,
          env: h.env,
          userHomeDir: path.join(h.tmp, 'home'),
        });
        assert.equal(found.installed, true);
        assert.equal(found.executablePath, FAKE_PI, 'a found override reports the real path');
      } finally {
        await h.cleanup();
      }
    },
  );

  it(
    'M6 phantom-id: ENOENT spawn failure ⇒ result processRunId/logPath/stderrPath all null (no fabricated runId)',
    T,
    async () => {
      const h = await createHarness('ad-m6w1-pi-phantom-');
      try {
        // A supervisor whose spawnManaged REJECTS models a true spawn failure on every backend
        // (on Linux subreaper a missing binary spawns the wrapper and exits 127 — a real process
        // with a real row, which legitimately keeps its id; the fabrication defect is the
        // no-handle failWithError path).
        const rejectingSupervisor = {
          spawnManaged: () => Promise.reject(new Error('spawn ENOENT (simulated)')),
        };
        const driver = new PiDriver({
          supervisor: rejectingSupervisor,
          broker: h.broker,
          env: h.env,
        });
        const handle = driver.startTurn(baseRequest(h, { runId: h.runId('run_pi_phantom') }));
        const result = await handle.result;
        assert.equal(result.status, 'failed');
        assert.equal(result.processRunId, null, 'no process was spawned ⇒ no processRunId');
        assert.equal(result.logPath, null);
        assert.equal(result.stderrPath, null);
        // Happy path still reports the REAL id (guard against over-nulling).
        const ok = await makeDriver(h).startTurn(baseRequest(h, { runId: h.runId('run_pi_real') }))
          .result;
        assert.equal(ok.status, 'completed');
        assert.ok(ok.processRunId !== null && ok.processRunId.length > 0);
      } finally {
        await h.cleanup();
      }
    },
  );

  it(
    'M6 P6b: padded/mixed-case stopReason variants hit the same gates (length/error ⇒ failed, abort forms ⇒ aborted, benign stop ⇒ completed)',
    T,
    async () => {
      const h = await createHarness('ad-m6w1-pi-norm-');
      try {
        const cases: ReadonlyArray<{
          readonly raw: string;
          readonly status: 'failed' | 'aborted' | 'completed';
          readonly reason?: 'error' | 'aborted';
        }> = [
          { raw: 'Length', status: 'failed', reason: 'error' },
          { raw: 'LENGTH', status: 'failed', reason: 'error' },
          { raw: ' length ', status: 'failed', reason: 'error' },
          { raw: 'length\n', status: 'failed', reason: 'error' },
          { raw: 'Error', status: 'failed', reason: 'error' },
          { raw: ' error ', status: 'failed', reason: 'error' },
          { raw: 'ERROR\n', status: 'failed', reason: 'error' },
          { raw: ' aborted ', status: 'aborted', reason: 'aborted' },
          { raw: 'Aborted', status: 'aborted', reason: 'aborted' },
          { raw: ' CANCELLED ', status: 'aborted', reason: 'aborted' },
          { raw: 'Canceled\n', status: 'aborted', reason: 'aborted' },
          // Negative control: benign padded/mixed-case stop must STILL complete.
          { raw: ' stop ', status: 'completed' },
          { raw: 'Stop', status: 'completed' },
          { raw: 'STOP\n', status: 'completed' },
        ];
        for (const tc of cases) {
          const bin = path.join(h.tmp, `pi-norm-stub-${h.runId('n')}`);
          const frames = [
            { type: 'session', id: 'pi_norm_sess_1' },
            { type: 'turn_start' },
            {
              type: 'message_update',
              assistantMessageEvent: { type: 'text_delta', delta: 'partial' },
            },
            {
              type: 'agent_end',
              messages: [
                {
                  role: 'assistant',
                  stopReason: tc.raw,
                  content: [{ type: 'text', text: 'partial' }],
                },
              ],
            },
          ];
          const emit = frames
            .map((f) => `process.stdout.write(${JSON.stringify(`${JSON.stringify(f)}\n`)});`)
            .join('\n');
          fs.writeFileSync(
            bin,
            `#!/usr/bin/env node\nprocess.stdin.resume();\n${emit}\nprocess.exit(0);\n`,
            { mode: 0o755 },
          );

          const handle = makeDriver(h).startTurn(
            baseRequest(h, { runId: h.runId('run_pi_norm'), binaryPath: bin }),
          );
          const events = await collect(handle);
          const result = await handle.result;
          const label = `stopReason=${JSON.stringify(tc.raw)}`;
          assert.equal(result.status, tc.status, label);
          if (tc.status === 'completed') {
            assert.equal(
              events.some((e) => e.type === 'turn_failed'),
              false,
              `${label}: benign stop must not fail`,
            );
            assert.equal(
              events.some((e) => e.type === 'turn_completed'),
              true,
              `${label}: benign stop must complete`,
            );
          } else {
            assert.equal(
              events.some((e) => e.type === 'turn_completed'),
              false,
              `${label}: must not complete`,
            );
            const failedEvents = events.filter((e) => e.type === 'turn_failed');
            assert.equal(failedEvents.length, 1, `${label}: exactly one turn_failed`);
            assert.equal(
              failedEvents[0]?.type === 'turn_failed' && failedEvents[0].reason,
              tc.reason,
              label,
            );
          }
          // Raw form preserved in the emitted result (nothing user-visible changes).
          assert.equal(result.stopReason, tc.raw, `${label}: raw stopReason preserved`);
        }
      } finally {
        await h.cleanup();
      }
    },
  );

  it(
    'AUD-P0-07 & AUD-P1-14: delivers @-prefixed prompts via stdin and parses multi-column --list-models tables',
    T,
    async () => {
      const h = await createHarness('ad-m1-pi-audit-');
      try {
        const driver = makeDriver(h);
        // 1. @agent prompt via stdin succeeds, while positional @agent in fake-pi fails exit 1
        const atRes = await driver.startTurn(
          baseRequest(h, {
            runId: h.runId('run_pi_at'),
            prompt: '@Architect please inspect src/app.ts',
          }),
        ).result;
        assert.equal(atRes.status, 'completed');
        assert.equal(atRes.text, 'Hello from fake-pi! Echo: @Architect please inspect src/app.ts');

        const { spawnSync } = await import('node:child_process');
        const badTarget = resolveSpawnTarget(
          FAKE_PI,
          ['--mode', 'json', '--', '@Architect hello'],
          h.env,
        );
        const badPositional = spawnSync(badTarget.command, [...badTarget.args], {
          env: h.env,
          encoding: 'utf8',
        });
        assert.equal(badPositional.status, 1);
        assert.match(badPositional.stderr, /File not found: Architect/);

        // 2. parsePiListModelsOutput unit + live FAKE_PI_LIST_MODELS_FORMAT=table + empty message wrapper
        const { parsePiListModelsOutput } = await import('./pi-config-injector.js');
        assert.deepEqual(
          parsePiListModelsOutput(
            [
              'provider   model              context  max-out  thinking  images',
              '---------  -----------------  -------  -------  --------  ------',
              'anthropic  claude-sonnet-4-5  200k     16k      yes       yes',
              'openai     gpt-5-codex        128k     16k      yes       no',
              'anthropic  claude-sonnet-4-5  200k     16k      yes       yes',
            ].join('\n'),
          ),
          ['anthropic/claude-sonnet-4-5', 'openai/gpt-5-codex'],
        );
        assert.deepEqual(
          parsePiListModelsOutput('No models available.\nSet an API key or run /login.\n'),
          [],
        );

        const tableProbe = await driver.probe({
          env: { ...h.env, FAKE_PI_LIST_MODELS_FORMAT: 'table' },
          userHomeDir: path.join(h.tmp, 'home'),
        });
        assert.deepEqual(tableProbe.availableModels, [
          'anthropic/claude-sonnet-4-5',
          'openai/gpt-5-codex',
          'deepseek/deepseek-chat',
        ]);

        const emptyWrapper = path.join(h.tmp, 'pi-no-models');
        fs.writeFileSync(
          emptyWrapper,
          [
            '#!/usr/bin/env node',
            "if (process.argv.includes('--version')) { process.stdout.write('1.4.0\\n'); process.exit(0); }",
            "if (process.argv.includes('--list-models')) { process.stdout.write('No models available.\\nSet an API key or run /login.\\n'); process.exit(0); }",
            'process.exit(0);',
          ].join('\n'),
          { mode: 0o755 },
        );
        const emptyProbe = await driver.probe({
          binaryPath: emptyWrapper,
          env: h.env,
          userHomeDir: path.join(h.tmp, 'home'),
        });
        assert.deepEqual(emptyProbe.availableModels, []);
      } finally {
        await h.cleanup();
      }
    },
  );

  it('zero repo pollution invariant on a pristine harness repo', T, async () => {
    const h = await createHarness('ad-m5-pi-');
    try {
      assert.equal(await checkGitClean(h.repoDir), true);
      assert.equal(fs.existsSync(path.join(h.repoDir, 'session.jsonl')), false);
    } finally {
      await h.cleanup();
    }
  });

  it(
    'M2 reasoningEffort -> --thinking pass-through (omitted when undefined), steer omitted, and midflight-steer abort+resume',
    T,
    async () => {
      const h = await createHarness('ad-m2-pi-thinking-');
      try {
        const noThinkingPlan = buildPiTurnPlan(baseRequest(h), { env: h.env });
        assert.equal(noThinkingPlan.args.includes('--thinking'), false);

        const xhighPlan = buildPiTurnPlan(baseRequest(h, { reasoningEffort: 'xhigh' }), {
          env: h.env,
        });
        assert.equal(xhighPlan.args[xhighPlan.args.indexOf('--thinking') + 1], 'xhigh');

        const driver = makeDriver(h);
        const t1 = driver.startTurn(
          baseRequest(h, {
            runId: h.runId('run_pi_steer_1'),
            prompt: '[scenario:midflight-steer] Draft initial plan',
            reasoningEffort: 'high',
          }),
        );
        assert.equal(t1.steer, undefined, 'PiDriver must omit handle.steer');

        let abortedMidTurn = false;
        const drain1 = (async () => {
          for await (const ev of t1.events) {
            if (ev.type === 'text_delta' && !abortedMidTurn) {
              abortedMidTurn = true;
              await t1.abort();
            }
          }
        })();
        const r1 = await t1.result;
        await drain1;
        assert.equal(abortedMidTurn, true);
        assert.equal(r1.status, 'aborted');
        assert.equal(
          h.supervisor.specs[0]!.args![h.supervisor.specs[0]!.args!.indexOf('--thinking') + 1],
          'high',
        );

        // Immediate resume turn with steering prompt uses persisted session.jsonl
        const t2 = driver.startTurn(
          baseRequest(h, {
            runId: h.runId('run_pi_steer_2'),
            prompt: '[scenario:midflight-steer] Focus on security first',
            reasoningEffort: 'xhigh',
          }),
        );
        const r2 = await t2.result;
        assert.equal(r2.status, 'completed');
        assert.ok(r2.text.includes('Draft initial plan'));
        assert.ok(r2.text.includes('Focus on security first'));
        assert.equal(
          h.supervisor.specs[1]!.args![h.supervisor.specs[1]!.args!.indexOf('--thinking') + 1],
          'xhigh',
        );
      } finally {
        await h.cleanup();
      }
    },
  );
});
