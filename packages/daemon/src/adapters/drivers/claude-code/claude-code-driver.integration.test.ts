import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { describe, it } from 'node:test';
import { isPosixPlatform } from '../../../config/index.js';
import { checkGitClean } from '../../git-overlay/baseline-scanner.js';
import { SessionOverlay } from '../../git-overlay/session-overlay.js';
import { SqliteStore } from '../../sqlite/index.js';
import { readRawLogPointerUtf8 } from '../../supervisor/index.js';
import { InvalidSessionIdError, PermissionBroker, SteerFallbackError } from '../core/index.js';
import {
  assertStaysAlive,
  collect,
  DETERMINISTIC_REAP_BACKEND,
  FAKE_CLAUDE,
  isPidAlive,
  killOrphans,
  outOfScopeMounterStub,
  REAP_WAIT_MS,
  type ToolFinished,
  type ToolStarted,
  TEST_TIMEOUT_MS,
  types,
  type TurnFailed,
  waitForCondition,
  createDriverHarnessWith,
  type HarnessOptions,
} from '@agent-delegate/test-kit';
import { buildClaudeTurnPlan, ClaudeCodeDriver } from './index.js';
import type { ClaudeCodeDriverOptions } from './claude-turn-runner.js';
import type { DriverTurnRequest } from '../core/index.js';
import { initializeStateRoot } from '../../../config/index.js';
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

function baseRequest(
  h: Awaited<ReturnType<typeof createHarness>>,
  overrides: Partial<DriverTurnRequest> = {},
): DriverTurnRequest {
  return {
    // Every spawning request gets a harness-unique runId (never a fixed literal): supervisor log
    // dirs and — on the `auto`/systemd backend — transient unit names derive from it.
    runId: h.runId('run_claude_base'),
    sessionId: 'sess_claude',
    prompt: '[scenario:happy-chat] hello driver',
    cwd: h.repoDir,
    env: h.env,
    ...overrides,
  };
}

function makeDriver(
  h: Awaited<ReturnType<typeof createHarness>>,
  extra: Partial<ClaudeCodeDriverOptions> = {},
): ClaudeCodeDriver {
  return new ClaudeCodeDriver({ supervisor: h.supervisor, broker: h.broker, env: h.env, ...extra });
}

describe('F16 ClaudeCodeDriver (live fake-claude via ProcessSupervisor)', () => {
  it(
    'probe: installed/version/models/credentialSource; CLAUDE_CONFIG_DIR credentials → authenticated',
    T,
    async () => {
      const h = await createHarness('ad-m5-claude-');
      try {
        const driver = makeDriver(h);
        const status = await driver.probe({
          env: h.env,
          userHomeDir: path.join(h.tmp, 'home'),
          cwd: h.tmp,
        });
        assert.equal(status.adapterId, 'claude-code');
        assert.equal(status.installed, true);
        assert.equal(status.version, '2.1.0 (Fake Claude Code)');
        assert.equal(status.executablePath, FAKE_CLAUDE);
        assert.equal(status.authStatus, 'unauthenticated');
        assert.equal(status.credentialSource, path.join(h.tmp, 'home', '.claude'));
        assert.deepEqual(status.availableModels, [
          'claude-sonnet-4-5',
          'claude-opus-4-1',
          'claude-haiku-4-5',
        ]);
        assert.equal(status.capabilities.interactiveApproval, true);
        assert.equal(driver.adapterId, 'claude-code');
        assert.equal(driver.capabilities.mcpStreamableHttp, true);

        const credDir = path.join(h.tmp, 'claude-config');
        fs.mkdirSync(credDir, { recursive: true });
        fs.writeFileSync(path.join(credDir, '.credentials.json'), '{}', 'utf8');
        const authed = await driver.probe({
          env: { ...h.env, CLAUDE_CONFIG_DIR: credDir },
          userHomeDir: path.join(h.tmp, 'home'),
        });
        assert.equal(authed.authStatus, 'authenticated');
        assert.equal(authed.credentialSource, credDir);
        const legacy = path.join(h.tmp, 'claude-config-2');
        fs.mkdirSync(legacy, { recursive: true });
        fs.writeFileSync(path.join(legacy, 'credentials.json'), '{}', 'utf8');
        const authed2 = await driver.probe({
          env: { ...h.env, CLAUDE_CONFIG_DIR: legacy },
          userHomeDir: path.join(h.tmp, 'home'),
        });
        assert.equal(authed2.authStatus, 'authenticated');

        // Custom default model configured in settings.json or ANTHROPIC_MODEL must be prepended
        // ahead of CLAUDE_CODE_KNOWN_MODELS so builtin presets bind to a runnable model.
        const customDir = path.join(h.tmp, 'claude-custom-model');
        fs.mkdirSync(customDir, { recursive: true });
        fs.writeFileSync(
          path.join(customDir, 'settings.json'),
          JSON.stringify({
            model: 'MiniMax-M4',
            env: { ANTHROPIC_MODEL: 'MiniMax-M4-Fast' },
            modelPicker: {
              options: [
                { model: 'MiniMax-M4', label: 'MiniMax M4' },
                { model: 'volcengine/deepseek-v4.1-flash', label: 'DeepSeek Flash' },
              ],
            },
          }),
          'utf8',
        );
        const customSettingsStatus = await driver.probe({
          env: { ...h.env, CLAUDE_CONFIG_DIR: customDir },
          userHomeDir: path.join(h.tmp, 'home'),
        });
        assert.deepEqual(customSettingsStatus.availableModels.slice(0, 4), [
          'MiniMax-M4',
          'MiniMax-M4-Fast',
          'volcengine/deepseek-v4.1-flash',
          'claude-sonnet-4-5',
        ]);

        const customEnvStatus = await driver.probe({
          env: { ...h.env, CLAUDE_CONFIG_DIR: customDir, ANTHROPIC_MODEL: 'custom-env-model' },
          userHomeDir: path.join(h.tmp, 'home'),
        });
        assert.deepEqual(customEnvStatus.availableModels.slice(0, 2), [
          'custom-env-model',
          'MiniMax-M4',
        ]);
      } finally {
        await h.cleanup();
      }
    },
  );

  it(
    'probe: missing binary → installed:false (ENOENT), null version/executablePath, empty models',
    T,
    async () => {
      const h = await createHarness('ad-m5-claude-');
      try {
        const status = await makeDriver(h).probe({
          binaryPath: path.join(h.tmp, 'no-such-claude'),
          env: h.env,
          userHomeDir: path.join(h.tmp, 'home'),
        });
        assert.equal(status.installed, false);
        assert.equal(status.executablePath, null);
        assert.equal(status.version, null);
        assert.equal(status.authStatus, 'unknown');
        assert.deepEqual(status.availableModels, []);
        assert.equal(status.error?.includes('ENOENT'), true);
      } finally {
        await h.cleanup();
      }
    },
  );

  it(
    'happy-chat: exact event order, delta order, usage, nativeSessionId, text, argv/env spec, zero pollution',
    T,
    async () => {
      const h = await createHarness('ad-m5-claude-');
      try {
        const happyRunId = h.runId('run_claude_happy');
        const handle = makeDriver(h).startTurn(baseRequest(h, { runId: happyRunId }));
        const events = await collect(handle);
        const result = await handle.result;

        assert.deepEqual(types(events), [
          'turn_started',
          'thinking_delta',
          'text_delta',
          'text_delta',
          'usage_updated',
          'turn_completed',
        ]);
        assert.equal(events[0].type === 'turn_started' && events[0].nativeSessionId, undefined);
        assert.equal(events[0].type === 'turn_started' && events[0].adapterId, 'claude-code');
        assert.equal((events[1] as { delta: string }).delta, 'Inspecting request...');
        assert.equal(
          (events[2] as { delta: string }).delta + (events[3] as { delta: string }).delta,
          'Hello from fake-claude! Echo: hello driver',
        );
        const usage = events[4];
        assert.equal(usage.type === 'usage_updated' && usage.inputTokens, 120);
        assert.equal(usage.type === 'usage_updated' && usage.outputTokens, 45);
        assert.equal(usage.type === 'usage_updated' && usage.cachedInputTokens, 20);
        assert.equal(usage.type === 'usage_updated' && usage.costUsd, 0.0021);
        const done = events[5];
        assert.equal(done.type === 'turn_completed' && done.stopReason, 'success');
        assert.ok(
          done.type === 'turn_completed' && /^claude_sess_[0-9a-f]{12}$/.test(done.nativeSessionId),
        );
        assert.equal(result.status, 'completed');
        assert.equal(
          result.nativeSessionId,
          done.type === 'turn_completed' ? done.nativeSessionId : null,
        );
        assert.equal(result.text, 'Hello from fake-claude! Echo: hello driver');
        assert.equal(result.exitCode, 0);
        assert.equal(result.failureReason, undefined);
        assert.equal(result.processRunId, happyRunId);
        assert.equal(result.stopReason, 'success');
        assert.ok(result.logPath !== null && fs.existsSync(result.logPath));
        assert.deepEqual(result.usage, {
          inputTokens: 120,
          outputTokens: 45,
          cachedInputTokens: 20,
          costUsd: 0.0021,
        });
        assert.ok(result.durationMs >= 0);

        const spec = h.supervisor.specs[0]!;
        assert.equal(spec.runId, happyRunId);
        assert.equal(spec.command, FAKE_CLAUDE);
        assert.equal(spec.cwd, h.repoDir);
        assert.deepEqual(spec.args, [
          '-p',
          '--input-format',
          'stream-json',
          '--output-format',
          'stream-json',
          '--verbose',
          '--include-partial-messages',
          '--setting-sources',
          'user',
          '--allowedTools',
          'Read,Grep,Glob,LS',
        ]);
        assert.equal(spec.env, h.env);
        assert.equal(spec.timeoutMs, undefined);
        assert.equal(await checkGitClean(h.repoDir), true);
      } finally {
        await h.cleanup();
      }
    },
  );

  it(
    'happy-tools: tool_call_started → tool_call_finished with exact rawPointer round-trip',
    T,
    async () => {
      const h = await createHarness('ad-m5-claude-');
      try {
        const handle = makeDriver(h).startTurn(
          baseRequest(h, {
            runId: h.runId('run_claude_tools'),
            prompt: '[scenario:happy-tools] read it',
          }),
        );
        const events = await collect(handle);
        const result = await handle.result;
        assert.deepEqual(types(events), [
          'turn_started',
          'thinking_delta',
          'tool_call_started',
          'tool_call_finished',
          'text_delta',
          'text_delta',
          'usage_updated',
          'turn_completed',
        ]);
        const started = events[2] as ToolStarted;
        const finished = events[3] as ToolFinished;
        assert.equal(started.toolCallId, 'toolu_read_01');
        assert.equal(started.toolName, 'Read');
        assert.equal(started.category, 'read');
        assert.deepEqual(started.input, { file_path: 'README.md' });
        assert.equal(finished.toolCallId, 'toolu_read_01');
        assert.equal(finished.category, 'read');
        assert.equal(finished.isError, false);
        assert.equal(finished.output, '# README\nSimulated read output.');
        assert.equal(started.rawPointer.filePath, result.logPath);
        assert.equal(finished.rawPointer.filePath, result.logPath);
        const rawStarted = readRawLogPointerUtf8(started.rawPointer);
        assert.ok(
          rawStarted.includes('"type":"tool_use"') &&
            rawStarted.includes('"toolu_read_01"') &&
            rawStarted.includes('"name":"Read"'),
        );
        const rawFinished = readRawLogPointerUtf8(finished.rawPointer);
        assert.ok(
          rawFinished.includes('"type":"tool_result"') &&
            rawFinished.includes('Simulated read output'),
        );
        assert.equal(result.status, 'completed');
        assert.equal(result.text, 'Read README.md and completed tool execution.');
        assert.equal(await checkGitClean(h.repoDir), true);
      } finally {
        await h.cleanup();
      }
    },
  );

  it(
    'permission-hang (live McpPermissionServer on port 0): allow_once via driver.resolvePermission',
    T,
    async () => {
      const h = await createHarness('ad-m5-claude-');
      const mcp = await h.startMcpServer();
      try {
        const mounted = await h.mounter.mountOverlay({
          sessionId: 'sess_perm',
          adapterId: 'claude-code',
          cwd: h.repoDir,
          mcpUrl: mcp.url,
        });
        const driver = makeDriver(h, { mcpServer: mcp.server });
        const before = h.pendingIds.length;
        const handle = driver.startTurn(
          baseRequest(h, {
            runId: h.runId('run_perm_allow_once'),
            sessionId: 'sess_perm',
            prompt: '[scenario:permission-hang] push branch',
            mcpConfigPath: mounted.mcpConfigPath,
            sessionMcpToken: mounted.sessionMcpToken,
            trustMode: 'strict',
          }),
        );
        await waitForCondition(() => h.pendingIds.length > before);
        const requestId = h.pendingIds[before]!;
        assert.equal(mcp.server.hasSession('sess_perm'), true);
        await driver.resolvePermission(requestId, 'allow_once', 'ok once');
        const events = await collect(handle);
        const result = await handle.result;

        const requested = events.find((e) => e.type === 'permission_requested');
        assert.ok(requested);
        assert.equal(requested.type === 'permission_requested' && requested.requestId, requestId);
        assert.equal(requested.type === 'permission_requested' && requested.toolName, 'Bash');
        assert.equal(requested.type === 'permission_requested' && requested.category, 'bash');
        assert.equal(
          requested.type === 'permission_requested' && requested.command,
          'git push origin main',
        );
        const resolved = events.find((e) => e.type === 'permission_resolved');
        assert.equal(resolved?.type === 'permission_resolved' && resolved.decision, 'allow_once');
        const finished = events.find((e): e is ToolFinished => e.type === 'tool_call_finished');
        assert.ok(finished && !finished.isError);
        assert.ok(String(finished.output).includes('"approved":true'));
        assert.equal(result.status, 'completed');
        assert.match(result.text, /^Approved \(allow_once\) and executed Bash:/);
        assert.equal(mcp.server.hasSession('sess_perm'), false, 'session revoked after turn');
        assert.equal(h.broker.pendingCount(), 0);

        const args = h.supervisor.specs.at(-1)!.args!;
        assert.equal(
          args[args.indexOf('--permission-prompt-tool') + 1],
          'mcp__agent-delegate__approve_tool',
        );
        assert.equal(args[args.indexOf('--permission-prompt-tool') + 2], '--permission-mode');
        assert.equal(args[args.indexOf('--permission-prompt-tool') + 3], 'default');
        assert.equal(args[args.indexOf('--mcp-config') + 1], mounted.mcpConfigPath);
        assert.equal(args[args.indexOf('--mcp-config') + 2], '--strict-mcp-config');
      } finally {
        await mcp.close();
        await h.cleanup();
      }
    },
  );

  it(
    'permission-hang: deny → isError tool_result + "Tool execution denied"; unknown requestId throws',
    T,
    async () => {
      const h = await createHarness('ad-m5-claude-');
      const mcp = await h.startMcpServer();
      try {
        const mounted = await h.mounter.mountOverlay({
          sessionId: 'sess_perm_deny',
          adapterId: 'claude-code',
          cwd: h.repoDir,
          mcpUrl: mcp.url,
        });
        const driver = makeDriver(h, { mcpServer: mcp.server });
        const before = h.pendingIds.length;
        const handle = driver.startTurn(
          baseRequest(h, {
            runId: h.runId('run_perm_deny'),
            sessionId: 'sess_perm_deny',
            prompt: '[scenario:permission-hang] push branch',
            mcpConfigPath: mounted.mcpConfigPath,
            sessionMcpToken: mounted.sessionMcpToken,
            trustMode: 'strict',
          }),
        );
        await waitForCondition(() => h.pendingIds.length > before);
        const requestId = h.pendingIds[before]!;
        await assert.rejects(
          () => driver.resolvePermission('perm_does_not_exist', 'deny'),
          /Unknown permission request/,
        );
        await driver.resolvePermission(requestId, 'deny', 'not allowed');
        const events = await collect(handle);
        const result = await handle.result;
        const finished = events.find((e): e is ToolFinished => e.type === 'tool_call_finished');
        assert.ok(finished && finished.isError);
        assert.equal(finished.output, 'Permission denied: not allowed');
        assert.match(result.text, /^Tool execution denied: not allowed/);
        assert.equal(result.status, 'completed');
        assert.equal(h.broker.pendingCount(), 0);
      } finally {
        await mcp.close();
        await h.cleanup();
      }
    },
  );

  it(
    'permission-hang: allow_session → identical second turn in same session hits cache (0 new requests)',
    T,
    async () => {
      const h = await createHarness('ad-m5-claude-');
      const mcp = await h.startMcpServer();
      try {
        const mounted = await h.mounter.mountOverlay({
          sessionId: 'sess_perm_session',
          adapterId: 'claude-code',
          cwd: h.repoDir,
          mcpUrl: mcp.url,
        });
        const driver = makeDriver(h, { mcpServer: mcp.server, keepMcpSessionAcrossTurns: true });
        const before = h.pendingIds.length;
        const t1 = driver.startTurn(
          baseRequest(h, {
            runId: h.runId('run_perm_s1'),
            sessionId: 'sess_perm_session',
            prompt: '[scenario:permission-hang] push branch',
            mcpConfigPath: mounted.mcpConfigPath,
            sessionMcpToken: mounted.sessionMcpToken,
            trustMode: 'strict',
          }),
        );
        await waitForCondition(() => h.pendingIds.length > before);
        await driver.resolvePermission(h.pendingIds[before]!, 'allow_session', 'session ok');
        const [e1, r1] = await Promise.all([collect(t1), t1.result]);
        assert.equal(r1.status, 'completed');
        assert.equal(
          e1.some((e) => e.type === 'permission_requested'),
          true,
        );
        assert.equal(mcp.server.hasSession('sess_perm_session'), true, 'session kept across turns');

        const before2 = h.pendingIds.length;
        const t2 = driver.startTurn(
          baseRequest(h, {
            runId: h.runId('run_perm_s2'),
            sessionId: 'sess_perm_session',
            prompt: '[scenario:permission-hang] push branch',
            mcpConfigPath: mounted.mcpConfigPath,
            sessionMcpToken: mounted.sessionMcpToken,
            trustMode: 'strict',
          }),
        );
        const [e2, r2] = await Promise.all([collect(t2), t2.result]);
        assert.equal(r2.status, 'completed');
        assert.equal(
          h.pendingIds.length,
          before2,
          'second identical turn must NOT create a new permission request',
        );
        assert.equal(
          e2.some((e) => e.type === 'permission_requested'),
          false,
        );
        assert.match(r2.text, /Approved \(allow_once\)/);
        const finished2 = e2.find((e): e is ToolFinished => e.type === 'tool_call_finished');
        assert.ok(finished2);
        assert.ok(String(finished2.output).includes('"approved":true'));
        assert.equal(h.broker.pendingCount(), 0);
      } finally {
        await mcp.close();
        await h.cleanup();
      }
    },
  );

  it(
    'permission-hang: abort while pending → aborted, pending expired, session revoked',
    T,
    async () => {
      const h = await createHarness('ad-m5-claude-');
      const mcp = await h.startMcpServer();
      try {
        const mounted = await h.mounter.mountOverlay({
          sessionId: 'sess_perm_abort',
          adapterId: 'claude-code',
          cwd: h.repoDir,
          mcpUrl: mcp.url,
        });
        const driver = makeDriver(h, { mcpServer: mcp.server });
        const before = h.pendingIds.length;
        const handle = driver.startTurn(
          baseRequest(h, {
            runId: h.runId('run_perm_abort'),
            sessionId: 'sess_perm_abort',
            prompt: '[scenario:permission-hang] push branch',
            mcpConfigPath: mounted.mcpConfigPath,
            sessionMcpToken: mounted.sessionMcpToken,
            trustMode: 'strict',
          }),
        );
        await waitForCondition(() => h.pendingIds.length > before);
        assert.equal(h.broker.pendingCount(), 1);
        await handle.abort();
        const events = await collect(handle);
        const result = await handle.result;
        assert.equal(result.status, 'aborted');
        assert.equal(result.failureReason, 'aborted');
        const failed = events.at(-1) as TurnFailed;
        assert.equal(failed.type, 'turn_failed');
        assert.equal(failed.reason, 'aborted');
        assert.equal(
          h.broker.pendingCount(),
          0,
          'expirePendingForRun must settle the pending request',
        );
        assert.equal(mcp.server.hasSession('sess_perm_abort'), false);
      } finally {
        await mcp.close();
        await h.cleanup();
      }
    },
  );

  it(
    'resume-memory across turns: turn 2 passes ["--resume", <id>], turn_started carries resume id, nativeSessionId stable',
    T,
    async () => {
      const h = await createHarness('ad-m5-claude-');
      try {
        const driver = makeDriver(h);
        const t1 = driver.startTurn(
          baseRequest(h, {
            runId: h.runId('run_resume_1'),
            prompt: '[scenario:resume-memory] Remember codeword is ALPHA-99',
          }),
        );
        const [e1, r1] = await Promise.all([collect(t1), t1.result]);
        assert.equal(r1.status, 'completed');
        assert.match(r1.nativeSessionId!, /^claude_sess_[0-9a-f]{12}$/);
        assert.equal(e1[0].type === 'turn_started' && e1[0].nativeSessionId, undefined);

        const scenarioFile = path.join(h.tmp, 'scenario.json');
        fs.writeFileSync(scenarioFile, JSON.stringify({ scenario: 'resume-memory' }), 'utf8');
        const t2 = driver.startTurn(
          baseRequest(h, {
            runId: h.runId('run_resume_2'),
            resumeNativeSessionId: r1.nativeSessionId!,
            prompt: 'What was my codeword?',
            env: { ...h.env, FAKE_CLI_SCENARIO_FILE: scenarioFile },
          }),
        );
        const [e2, r2] = await Promise.all([collect(t2), t2.result]);
        assert.equal(r2.status, 'completed');
        assert.equal(r2.nativeSessionId, r1.nativeSessionId);
        assert.ok(r2.text.includes('ALPHA-99'));
        assert.equal(e2[0].type === 'turn_started' && e2[0].nativeSessionId, r1.nativeSessionId);

        const args = h.supervisor.specs[1]!.args!;
        assert.equal(args[args.indexOf('--resume') + 1], r1.nativeSessionId);
        assert.equal(h.supervisor.specs[0]!.args!.includes('--resume'), false);
      } finally {
        await h.cleanup();
      }
    },
  );

  it('rate-limit → failed/rate_limited, exit 1, no usage event, stderr captured', T, async () => {
    const h = await createHarness('ad-m5-claude-');
    try {
      const handle = makeDriver(h).startTurn(
        baseRequest(h, { runId: h.runId('run_rl'), prompt: '[scenario:rate-limit] go' }),
      );
      const events = await collect(handle);
      const result = await handle.result;
      assert.equal(result.status, 'failed');
      assert.equal(result.failureReason, 'rate_limited');
      assert.equal(result.exitCode, 1);
      assert.match(result.errorMessage!, /429 Too Many Requests/);
      assert.match(result.nativeSessionId!, /^claude_sess_[0-9a-f]{12}$/);
      assert.deepEqual(types(events), ['turn_started', 'turn_failed']);
      assert.equal((events[1] as TurnFailed).reason, 'rate_limited');
      assert.equal((events[1] as TurnFailed).exitCode, 1);
      assert.ok(fs.readFileSync(result.stderrPath!, 'utf8').includes('429'));
    } finally {
      await h.cleanup();
    }
  });

  it('exit0-error → failed/error with exit 0 (result.is_error despite clean exit)', T, async () => {
    const h = await createHarness('ad-m5-claude-');
    try {
      const handle = makeDriver(h).startTurn(
        baseRequest(h, { runId: h.runId('run_exit0'), prompt: '[scenario:exit0-error] fail' }),
      );
      const events = await collect(handle);
      const result = await handle.result;
      assert.equal(result.status, 'failed');
      assert.equal(result.failureReason, 'error');
      assert.equal(result.exitCode, 0);
      assert.equal(result.errorMessage, 'Simulated Claude exit-0 execution failure');
      assert.equal(result.stopReason, 'error_during_execution');
      assert.deepEqual(types(events), ['turn_started', 'turn_failed']);
    } finally {
      await h.cleanup();
    }
  });

  it('orphan-grandchild: abort mid-turn → grandchild reaped (ESRCH), turn aborted', T, async () => {
    const h = await createHarness('ad-m5-claude-', { backend: DETERMINISTIC_REAP_BACKEND });
    const orphans: number[] = [];
    try {
      // The harness defaults to the deterministic backend: with `auto` a Linux user bus selects
      // Tier-1 systemd and names the transient unit after the runId, so a unit leaked by an earlier
      // killed run (or a concurrent suite reusing the id) makes this spawn fail instantly. The
      // explicit pin here (and the harness default) removes that load-dependent failure mode.
      assert.equal(h.detectBackend(), DETERMINISTIC_REAP_BACKEND ?? 'process_group');
      const handle = makeDriver(h).startTurn(
        baseRequest(h, {
          runId: h.runId('run_orphan_abort'),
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
      if (isPosixPlatform()) {
        process.kill(pid, 'SIGTERM');
        await assertStaysAlive(pid, 120, 'grandchild ignores SIGTERM');
      }
      await handle.abort();
      const result = await handle.result;
      assert.equal(result.status, 'aborted');
      await waitForCondition(() => !isPidAlive(pid), REAP_WAIT_MS);
      assert.equal(isPidAlive(pid), false, 'ProcessSupervisor must reap the setsid grandchild');
    } finally {
      killOrphans(orphans);
      await h.cleanup();
    }
  });

  it(
    'orphan-grandchild: natural finish → completed; grandchild SIGKILLed in finally; no repo pollution',
    T,
    async () => {
      const h = await createHarness('ad-m5-claude-');
      const orphans: number[] = [];
      try {
        const handle = makeDriver(h).startTurn(
          baseRequest(h, {
            runId: h.runId('run_orphan_natural'),
            prompt: '[scenario:orphan-grandchild] spawn worker',
            env: {
              ...h.env,
              FAKE_CLI_SCENARIO: JSON.stringify({
                scenario: 'orphan-grandchild',
                delayMs: 100,
                orphanTtlMs: 30000,
              }),
            },
          }),
        );
        const events = await collect(handle);
        const result = await handle.result;
        assert.equal(result.status, 'completed');
        const finished = events.find((e): e is ToolFinished => e.type === 'tool_call_finished');
        assert.ok(finished);
        const m = /ORPHAN_GRANDCHILD_PID=(\d+)/.exec(String(finished.output));
        assert.ok(m?.[1]);
        orphans.push(Number(m[1]));
        assert.match(
          result.text,
          /^Spawned detached background worker: ORPHAN_GRANDCHILD_PID=\d+$/,
        );
        assert.equal(await checkGitClean(h.repoDir), true);
      } finally {
        killOrphans(orphans);
        await h.cleanup();
      }
    },
  );

  it('hang + abort → aborted; no turn_completed', T, async () => {
    const h = await createHarness('ad-m5-claude-');
    try {
      const handle = makeDriver(h).startTurn(
        baseRequest(h, { runId: h.runId('run_hang_abort'), prompt: '[scenario:hang] wait' }),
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
      assert.equal(seen.includes('turn_completed'), false);
      assert.equal(seen.at(-1), 'turn_failed');
    } finally {
      await h.cleanup();
    }
  });

  it(
    'malformed-jsonl: junk → zero events; 96 KiB delta intact as ONE text_delta; exact type sequence',
    T,
    async () => {
      const h = await createHarness('ad-m5-claude-');
      try {
        const handle = makeDriver(h).startTurn(
          baseRequest(h, {
            runId: h.runId('run_malformed'),
            prompt: '[scenario:malformed-jsonl] giant',
            // This test pins the malformed-input contract (junk yields no events; giant delta intact).
            // The stub's valid tool frame is opt-out so the M6 E2E pair can prove a valid frame
            // survives interleaved garbage; opt out here to keep the exact event sequence.
            env: {
              ...h.env,
              FAKE_CLI_SCENARIO: JSON.stringify({
                scenario: 'malformed-jsonl',
                emitToolFrame: false,
              }),
            },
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
        assert.equal(result.text, delta);
        const raw = fs.readFileSync(result.logPath!, 'utf8');
        const lines = raw.split('\n');
        // Junk lines are framed verbatim but may interleave with the init frame at byte level.
        assert.ok(lines.includes('not-valid-json stray diagnostic banner'));
        assert.ok(lines.includes('{"type":"broken","unterminated":'));
        assert.ok(
          raw.indexOf('not-valid-json stray diagnostic banner') <
            raw.indexOf('_GIANT_PAYLOAD_START_'),
        );
        assert.equal(await checkGitClean(h.repoDir), true);
      } finally {
        await h.cleanup();
      }
    },
  );

  it('crash → failed/error with exit 1 and stderr tail in message', T, async () => {
    const h = await createHarness('ad-m5-claude-');
    try {
      const handle = makeDriver(h).startTurn(
        baseRequest(h, { runId: h.runId('run_crash'), prompt: '[scenario:crash] boom' }),
      );
      const events = await collect(handle);
      const result = await handle.result;
      assert.deepEqual(types(events), ['turn_started', 'text_delta', 'turn_failed']);
      assert.equal((events[1] as { delta: string }).delta, 'Starting work before crash...');
      assert.equal(result.status, 'failed');
      assert.equal(result.failureReason, 'error');
      assert.equal(result.exitCode, 1);
      assert.match(result.errorMessage!, /simulated mid-turn process crash/);
      assert.equal((events[2] as TurnFailed).exitCode, 1);
    } finally {
      await h.cleanup();
    }
  });

  it('timeout (800ms) → timed_out; spawnManaged received timeoutMs=800', T, async () => {
    const h = await createHarness('ad-m5-claude-');
    try {
      const handle = makeDriver(h).startTurn(
        baseRequest(h, {
          runId: h.runId('run_timeout'),
          prompt: '[scenario:hang] wait',
          timeoutMs: 800,
        }),
      );
      const events = await collect(handle);
      const result = await handle.result;
      assert.equal(result.status, 'timed_out');
      assert.equal(result.failureReason, 'error');
      assert.match(result.errorMessage!, /timed out after 800ms/);
      assert.equal((events.at(-1) as TurnFailed).type, 'turn_failed');
      assert.equal(h.supervisor.specs[0]!.timeoutMs, 800);
      assert.equal(
        events.some((e) => e.type === 'turn_completed'),
        false,
      );
    } finally {
      await h.cleanup();
    }
  });

  it('invalid nativeSessionId (-abc, .., a/b, "a b", NUL, empty) → sync InvalidSessionIdError{nativeSessionId} BEFORE spawn', () => {
    // Fixed runId literals below are load-bearing-free: every startTurn throws synchronously
    // BEFORE any spawn (asserted via `spawned === 0`), so no id ever reaches a supervisor log
    // dir or a systemd unit name.
    let spawned = 0;
    const supervisor = {
      spawnManaged: () => {
        spawned += 1;
        return Promise.reject(new Error('must not spawn'));
      },
    };
    const store = new SqliteStore({ dbPath: ':memory:' });
    try {
      const broker = new PermissionBroker({ repository: store.repos.permissionRequests });
      const driver = new ClaudeCodeDriver({ supervisor, broker });
      for (const value of ['-abc', '..', 'a/b', 'a b', 'x\0y', '', 'claude_sess_..']) {
        assert.throws(
          () =>
            driver.startTurn({
              runId: 'run_bad_native',
              sessionId: 'sess_ok',
              prompt: 'x',
              resumeNativeSessionId: value,
            }),
          (err: unknown) => err instanceof InvalidSessionIdError && err.field === 'nativeSessionId',
          `expected InvalidSessionIdError for ${JSON.stringify(value)}`,
        );
      }
      assert.equal(spawned, 0);
    } finally {
      store.close();
    }
  });

  it('invalid sessionId → sync InvalidSessionIdError{sessionId}; model/mcpConfigPath leading dash → {cliFlag}', () => {
    // Fixed runId literals: synchronous throws before spawn — no supervisor/unit-name usage.
    const supervisor = { spawnManaged: () => Promise.reject(new Error('must not spawn')) };
    const store = new SqliteStore({ dbPath: ':memory:' });
    try {
      const driver = new ClaudeCodeDriver({
        supervisor,
        broker: new PermissionBroker({ repository: store.repos.permissionRequests }),
      });
      assert.throws(
        () => driver.startTurn({ runId: 'run_bad_sess', sessionId: '-sess', prompt: 'x' }),
        (err: unknown) => err instanceof InvalidSessionIdError && err.field === 'sessionId',
      );
      assert.throws(
        () =>
          driver.startTurn({
            runId: 'run_bad_model',
            sessionId: 'sess_ok',
            prompt: 'x',
            model: '--dangerously-skip-permissions',
          }),
        (err: unknown) => err instanceof InvalidSessionIdError && err.field === 'cliFlag',
      );
      assert.throws(
        () =>
          driver.startTurn({
            runId: 'run_bad_mcp',
            sessionId: 'sess_ok',
            prompt: 'x',
            mcpConfigPath: '--strict-mcp-config',
          }),
        (err: unknown) => err instanceof InvalidSessionIdError && err.field === 'cliFlag',
      );
    } finally {
      store.close();
    }
  });

  it(
    'pre-aborted signal → no spawn, result aborted, events [turn_started, turn_failed]',
    T,
    async () => {
      const h = await createHarness('ad-m5-claude-');
      try {
        const controller = new AbortController();
        controller.abort(new Error('cancelled before start'));
        const handle = makeDriver(h).startTurn(
          baseRequest(h, { runId: h.runId('run_pre_abort'), signal: controller.signal }),
        );
        const events = await collect(handle);
        const result = await handle.result;
        assert.equal(h.supervisor.specs.length, 0);
        assert.deepEqual(types(events), ['turn_started', 'turn_failed']);
        assert.equal(result.status, 'aborted');
        assert.equal(result.failureReason, 'aborted');
      } finally {
        await h.cleanup();
      }
    },
  );

  it('signal abort mid-turn → aborted', T, async () => {
    const h = await createHarness('ad-m5-claude-');
    try {
      const controller = new AbortController();
      const handle = makeDriver(h).startTurn(
        baseRequest(h, {
          runId: h.runId('run_sig_abort'),
          prompt: '[scenario:hang] wait',
          signal: controller.signal,
        }),
      );
      const seen: string[] = [];
      void (async () => {
        for await (const ev of handle.events) {
          seen.push(ev.type);
        }
      })();
      await waitForCondition(() => seen.includes('text_delta'));
      controller.abort(new Error('user cancelled'));
      const result = await handle.result;
      assert.equal(result.status, 'aborted');
      assert.equal(seen.at(-1), 'turn_failed');
    } finally {
      await h.cleanup();
    }
  });

  it('argv shape: readOnly / disableAllTools / workspaceBound:false / model / systemPrompt / mcp gating / leading-dash guards', () => {
    const env: NodeJS.ProcessEnv = { AGENT_DELEGATE_CLAUDE_BIN: '/bin/claude-x' };
    const base = {
      runId: 'run_argv',
      sessionId: 'sess_argv',
      prompt: 'p',
      cwd: '/repo',
      env,
    } as const;
    const args = (req: Partial<DriverTurnRequest>, hasMcpServer = true) =>
      buildClaudeTurnPlan({ ...base, ...req } as DriverTurnRequest, { env, hasMcpServer }).args;

    assert.deepEqual(args({}), [
      '-p',
      '--input-format',
      'stream-json',
      '--output-format',
      'stream-json',
      '--verbose',
      '--include-partial-messages',
      '--setting-sources',
      'user',
      '--allowedTools',
      'Read,Grep,Glob,LS',
    ]);

    const readOnly = args({ readOnly: true });
    assert.equal(readOnly[readOnly.indexOf('--tools') + 1], 'Read,Grep,Glob,LS');
    assert.equal(
      readOnly[readOnly.indexOf('--disallowedTools') + 1],
      'Edit,MultiEdit,Write,NotebookEdit,Bash,PowerShell,WebFetch,WebSearch,Task,Agent,Skill',
    );
    assert.equal(readOnly[readOnly.indexOf('--allowedTools') + 1], 'Read,Grep,Glob,LS');
    assert.equal(readOnly.includes('--strict-mcp-config'), true);

    const none = args({ disableAllTools: true });
    assert.equal(none.includes('--allowedTools'), false);
    assert.equal(none.includes('--disallowedTools'), false);
    assert.equal(none[none.indexOf('--tools') + 1], '');
    assert.equal(none.includes('--strict-mcp-config'), true);

    const unbound = args({ workspaceBound: false });
    assert.equal(unbound.includes('--allowedTools'), false);
    assert.equal(unbound.includes('--disallowedTools'), false);
    assert.equal(unbound[unbound.indexOf('--tools') + 1], '');
    assert.equal(unbound.includes('--strict-mcp-config'), true);

    const model = args({ model: 'claude-opus-4-1', systemPrompt: 'You are terse.' });
    assert.equal(model[model.indexOf('--model') + 1], 'claude-opus-4-1');
    assert.equal(model[model.indexOf('--append-system-prompt') + 1], 'You are terse.');
    const dashPrompt = args({ systemPrompt: '- keep it short' });
    assert.equal(dashPrompt[dashPrompt.indexOf('--append-system-prompt') + 1], '- keep it short');

    const mcpNoToken = args({ mcpConfigPath: '/sandbox/mcp-config.json' });
    assert.equal(
      mcpNoToken.includes('--permission-prompt-tool'),
      false,
      'no token → no prompt tool',
    );
    assert.equal(mcpNoToken[mcpNoToken.indexOf('--mcp-config') + 1], '/sandbox/mcp-config.json');
    assert.equal(mcpNoToken[mcpNoToken.indexOf('--mcp-config') + 2], '--strict-mcp-config');

    const mcpFull = args({
      mcpConfigPath: '/sandbox/mcp-config.json',
      sessionMcpToken: 'a'.repeat(64),
    });
    assert.equal(
      mcpFull[mcpFull.indexOf('--permission-prompt-tool') + 1],
      'mcp__agent-delegate__approve_tool',
    );
    assert.equal(mcpFull[mcpFull.indexOf('--permission-mode') + 1], 'default');

    const mcpNone = args({
      mcpConfigPath: '/sandbox/mcp-config.json',
      sessionMcpToken: 'a'.repeat(64),
      disableAllTools: true,
    });
    assert.equal(mcpNone.includes('--mcp-config'), false, 'mode none → no mcp-config');
    assert.equal(mcpNone.includes('--strict-mcp-config'), true, 'mode none → --strict-mcp-config');
    assert.equal(mcpNone.includes('--permission-prompt-tool'), false);

    assert.throws(
      () => args({ model: '--resume' }),
      (err: unknown) => err instanceof InvalidSessionIdError && err.field === 'cliFlag',
    );
    assert.throws(
      () => args({ mcpConfigPath: '--strict-mcp-config' }),
      (err: unknown) => err instanceof InvalidSessionIdError && err.field === 'cliFlag',
    );
    assert.equal(
      buildClaudeTurnPlan(
        { ...base, mcpConfigPath: '/x.json', sessionMcpToken: 'a'.repeat(64) } as DriverTurnRequest,
        { env, hasMcpServer: false },
      ).mcpEnabled,
      false,
      'no McpPermissionServer wired → mcpEnabled false even with token',
    );
  });

  it(
    'out-of-scope workspace edit (structural mounter stub) → failed/error + outOfScopePaths + turn_failed',
    T,
    async () => {
      const h = await createHarness('ad-m5-claude-');
      try {
        const stub = outOfScopeMounterStub(h.repoDir, ['src/evil.ts']);
        const driver = new ClaudeCodeDriver({
          supervisor: h.supervisor,
          broker: h.broker,
          env: h.env,
          mounter: stub,
        });
        const handle = driver.startTurn(
          baseRequest(h, { runId: h.runId('run_oos'), allowPaths: ['docs/**'] }),
        );
        const events = await collect(handle);
        const result = await handle.result;
        assert.equal(result.status, 'failed');
        assert.equal(result.failureReason, 'error');
        assert.deepEqual(result.outOfScopePaths, ['src/evil.ts']);
        assert.match(
          result.errorMessage!,
          /^Out-of-scope workspace edits detected: src\/evil\.ts$/,
        );
        assert.deepEqual(types(events), [
          'turn_started',
          'thinking_delta',
          'text_delta',
          'text_delta',
          'usage_updated',
          'turn_failed',
        ]);
        assert.equal((events.at(-1) as TurnFailed).reason, 'error');
        assert.equal(result.exitCode, 0);
      } finally {
        await h.cleanup();
      }
    },
  );

  it(
    'real post-turn verifyAllowPaths: fake-claude never writes → completed; baseline before spawn, verify after',
    T,
    async () => {
      const h = await createHarness('ad-m5-claude-');
      try {
        let captures = 0;
        let verifies = 0;
        const real = h.mounter;
        const spy = {
          captureWorkspaceBaseline: (
            cwd: string,
            opts?: Parameters<SessionOverlay['captureWorkspaceBaseline']>[1],
          ) => {
            captures += 1;
            return real.captureWorkspaceBaseline(cwd, opts);
          },
          verifyAllowPaths: (...a: Parameters<SessionOverlay['verifyAllowPaths']>) => {
            verifies += 1;
            return real.verifyAllowPaths(...a);
          },
        };
        const driver = new ClaudeCodeDriver({
          supervisor: h.supervisor,
          broker: h.broker,
          env: h.env,
          mounter: spy,
        });
        const handle = driver.startTurn(
          baseRequest(h, { runId: h.runId('run_verify_ok'), allowPaths: ['src/**'] }),
        );
        const result = await handle.result;
        assert.equal(result.status, 'completed');
        assert.equal(captures, 1);
        assert.equal(verifies, 1);
        assert.equal(result.outOfScopePaths, undefined);
      } finally {
        await h.cleanup();
      }
    },
  );

  it('disposeSession aborts in-flight turns and clears broker state', T, async () => {
    const h = await createHarness('ad-m5-claude-');
    try {
      const driver = makeDriver(h);
      const handle = driver.startTurn(
        baseRequest(h, { runId: h.runId('run_dispose'), prompt: '[scenario:hang] wait' }),
      );
      const seen: string[] = [];
      void (async () => {
        for await (const ev of handle.events) {
          seen.push(ev.type);
        }
      })();
      await waitForCondition(() => seen.includes('text_delta'));
      await driver.disposeSession('sess_claude');
      const result = await handle.result;
      assert.equal(result.status, 'aborted');
      assert.equal(h.broker.pendingCount(), 0);
    } finally {
      await h.cleanup();
    }
  });

  it(
    'disposeSession(session-A) does NOT abort an active in-flight run on session-B',
    T,
    async () => {
      const h = await createHarness('ad-m5-claude-dispose-iso-');
      try {
        const driver = makeDriver(h);
        const runIdA = h.runId('run_claude_sess_a');
        const runIdB = h.runId('run_claude_sess_b');
        const handleA = driver.startTurn(
          baseRequest(h, {
            runId: runIdA,
            sessionId: 'session-A',
            prompt: '[scenario:hang] wait A',
          }),
        );
        const handleB = driver.startTurn(
          baseRequest(h, {
            runId: runIdB,
            sessionId: 'session-B',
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
        await waitForCondition(() => seenA.includes('text_delta') && seenB.includes('text_delta'));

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
      const h = await createHarness('ad-m6w1-claude-');
      try {
        const liveRunId = h.runId('run_claude_live_id');
        const seen: Array<{ processRunId: string; logPath: string; stderrPath: string }> = [];
        let resultDone = false;
        const driver = new ClaudeCodeDriver({
          supervisor: h.supervisor,
          broker: h.broker,
          env: h.env,
          onProcessSpawned: (info) => {
            // The listener must fire while the turn is STILL RUNNING (result not settled yet).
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
        assert.equal(seen.length, 1, 'exactly one durable claude process per turn');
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
        const failDriver = new ClaudeCodeDriver({
          supervisor: rejectingSupervisor,
          broker: h.broker,
          env: h.env,
          onProcessSpawned: (info) => failSeen.push(info.processRunId),
        });
        const failHandle = failDriver.startTurn(
          baseRequest(h, { runId: h.runId('run_claude_spawnfail') }),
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
      const h = await createHarness('ad-m6w1-claude-order-');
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
        const driver = new ClaudeCodeDriver({ supervisor: delayed, broker: h.broker, env: h.env });
        const handle = driver.startTurn(
          baseRequest(h, {
            runId: h.runId('run_claude_ts_order'),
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
    'M6 T3-16 probe existence: nonexistent override → installed:false + executablePath:null + error; found override → real path',
    T,
    async () => {
      const h = await createHarness('ad-m6w1-claude-probe-');
      try {
        const driver = makeDriver(h);
        const missing = path.join(h.tmp, 'no-such-claude-override');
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
          binaryPath: FAKE_CLAUDE,
          env: h.env,
          userHomeDir: path.join(h.tmp, 'home'),
        });
        assert.equal(found.installed, true);
        assert.equal(found.executablePath, FAKE_CLAUDE, 'a found override reports the real path');
      } finally {
        await h.cleanup();
      }
    },
  );

  it(
    'M6 phantom-id: ENOENT spawn failure ⇒ result processRunId/logPath/stderrPath all null (no fabricated runId)',
    T,
    async () => {
      const h = await createHarness('ad-m6w1-claude-phantom-');
      try {
        // A supervisor whose spawnManaged REJECTS models a true spawn failure on every backend
        // (on Linux subreaper a missing binary spawns the wrapper and exits 127 — a real process
        // with a real row, which legitimately keeps its id; the fabrication defect is the
        // no-handle failWithError path).
        const rejectingSupervisor = {
          spawnManaged: () => Promise.reject(new Error('spawn ENOENT (simulated)')),
        };
        const driver = new ClaudeCodeDriver({
          supervisor: rejectingSupervisor,
          broker: h.broker,
          env: h.env,
        });
        const handle = driver.startTurn(baseRequest(h, { runId: h.runId('run_claude_phantom') }));
        const result = await handle.result;
        assert.equal(result.status, 'failed');
        assert.equal(result.processRunId, null, 'no process was spawned ⇒ no processRunId');
        assert.equal(result.logPath, null);
        assert.equal(result.stderrPath, null);
        // Happy path still reports the REAL id (guard against over-nulling).
        const ok = await makeDriver(h).startTurn(
          baseRequest(h, { runId: h.runId('run_claude_real') }),
        ).result;
        assert.equal(ok.status, 'completed');
        assert.ok(ok.processRunId !== null && ok.processRunId.length > 0);
      } finally {
        await h.cleanup();
      }
    },
  );

  it(
    'AUD-P0-06, AUD-P1-09, AUD-P1-10: toolless/readOnly live enforcement, open-stdin control_request with request_id, and env/keychain auth probe',
    T,
    async () => {
      const h = await createHarness('ad-m1-claude-audit-');
      try {
        // AUD-P1-10: ANTHROPIC_API_KEY, CLAUDE_CODE_OAUTH_TOKEN, and injectable macOS Keychain
        const driver = makeDriver(h);
        const apiProbe = await driver.probe({
          env: { ...h.env, ANTHROPIC_API_KEY: 'sk-ant-test' },
          userHomeDir: path.join(h.tmp, 'home'),
        });
        assert.equal(apiProbe.authStatus, 'authenticated');
        assert.equal(apiProbe.credentialSource, 'env:ANTHROPIC_API_KEY');

        const oauthProbe = await driver.probe({
          env: { ...h.env, CLAUDE_CODE_OAUTH_TOKEN: 'oauth-tok-test' },
          userHomeDir: path.join(h.tmp, 'home'),
        });
        assert.equal(oauthProbe.authStatus, 'authenticated');
        assert.equal(oauthProbe.credentialSource, 'env:CLAUDE_CODE_OAUTH_TOKEN');

        const { probeClaudeAuth } = await import('./claude-config-injector.js');
        const keychainAuth = await probeClaudeAuth({}, path.join(h.tmp, 'home'), {
          platform: 'darwin',
          checkDarwinKeychain: async () => true,
        });
        assert.equal(keychainAuth.authStatus, 'authenticated');
        assert.equal(keychainAuth.credentialSource, 'keychain:Claude Code-credentials');

        // AUD-P0-06: disableAllTools suppresses tool_use in fake-claude happy-tools; readOnly blocks worktree-edit
        const toolless = await makeDriver(h).startTurn(
          baseRequest(h, { prompt: '[scenario:happy-tools] no tools', disableAllTools: true }),
        ).result;
        assert.equal(toolless.status, 'completed');
        assert.match(toolless.text, /tools disabled/i);

        const roWrite = await makeDriver(h).startTurn(
          baseRequest(h, { prompt: '[scenario:worktree-edit] try write', readOnly: true }),
        ).result;
        assert.equal(roWrite.status, 'completed');
        assert.match(roWrite.text, /read-only\/toolless mode/i);
        assert.equal(await checkGitClean(h.repoDir), true);

        // AUD-P1-09: mid-turn abort writes control_request with request_id to STILL-OPEN stdin
        const stdinLog = path.join(h.tmp, 'captured-stdin.jsonl');
        const wrapperScript = path.join(h.tmp, 'claude-capture-stdin.mjs');
        fs.writeFileSync(
          wrapperScript,
          [
            '#!/usr/bin/env node',
            `import fs from 'node:fs';`,
            `import readline from 'node:readline';`,
            `const logPath = ${JSON.stringify(stdinLog)};`,
            `const rl = readline.createInterface({ input: process.stdin });`,
            `rl.on('line', (line) => {`,
            `  fs.appendFileSync(logPath, line + '\\n', 'utf8');`,
            `  let msg; try { msg = JSON.parse(line); } catch { return; }`,
            `  if (msg.type === 'user') {`,
            `    process.stdout.write(JSON.stringify({ type: 'system', subtype: 'init', session_id: 'claude_cap_1' }) + '\\n');`,
            `  } else if (msg.type === 'control_request' && msg.request?.subtype === 'interrupt') {`,
            `    process.stdout.write(JSON.stringify({ type: 'control_response', response: { subtype: 'success', request_id: msg.request_id } }) + '\\n');`,
            `    process.stdout.write(JSON.stringify({ type: 'result', subtype: 'error_during_execution', is_error: true, duration_ms: 5, num_turns: 1, result: 'Interrupted', session_id: 'claude_cap_1' }) + '\\n');`,
            `    process.exit(0);`,
            `  }`,
            `});`,
            '',
          ].join('\n'),
          { mode: 0o755 },
        );
        let wrapper = wrapperScript;
        if (process.platform === 'win32') {
          const wrapperCmd = path.join(h.tmp, 'claude-capture-stdin.cmd');
          fs.writeFileSync(
            wrapperCmd,
            '@ECHO off\r\n"%_prog%" "%dp0%\\claude-capture-stdin.mjs" %*\r\n',
            'utf8',
          );
          wrapper = wrapperCmd;
        }
        const abortHandle = makeDriver(h).startTurn(
          baseRequest(h, { binaryPath: wrapper, prompt: 'wait for interrupt' }),
        );
        await waitForCondition(
          () =>
            fs.existsSync(stdinLog) && fs.readFileSync(stdinLog, 'utf8').includes('"type":"user"'),
        );
        await abortHandle.abort();
        const abortRes = await abortHandle.result;
        assert.equal(abortRes.status, 'aborted');
        const lines = fs
          .readFileSync(stdinLog, 'utf8')
          .trim()
          .split(/\r?\n/)
          .map((l) => JSON.parse(l) as Record<string, unknown>);
        const ctrl = lines.find((l) => l['type'] === 'control_request');
        assert.ok(ctrl !== undefined, 'control_request must be written to open stdin');
        assert.equal(typeof ctrl['request_id'], 'string');
        assert.ok((ctrl['request_id'] as string).length > 0);
        assert.deepEqual(ctrl['request'], { subtype: 'interrupt' });
      } finally {
        await h.cleanup();
      }
    },
  );

  it('zero repo pollution invariant on a pristine harness repo', T, async () => {
    const h = await createHarness('ad-m5-claude-');
    try {
      assert.equal(await checkGitClean(h.repoDir), true);
      assert.equal(fs.existsSync(path.join(h.repoDir, '.fake-claude-sessions')), false);
      assert.equal(fs.existsSync(path.join(h.repoDir, 'mcp-config.json')), false);
    } finally {
      await h.cleanup();
    }
  });

  it(
    'M2 reasoningEffort (--effort low/medium/high, xhigh -> high, omitted when undefined) & midflight-steer + SteerFallbackError',
    T,
    async () => {
      const h = await createHarness('ad-m2-claude-steer-');
      try {
        // 1. buildClaudeTurnPlan effort mapping
        const noEffortPlan = buildClaudeTurnPlan(baseRequest(h), {
          env: h.env,
          hasMcpServer: false,
        });
        assert.equal(noEffortPlan.args.includes('--effort'), false);

        const highPlan = buildClaudeTurnPlan(baseRequest(h, { reasoningEffort: 'xhigh' }), {
          env: h.env,
          hasMcpServer: false,
        });
        assert.equal(highPlan.args[highPlan.args.indexOf('--effort') + 1], 'high');

        const lowPlan = buildClaudeTurnPlan(baseRequest(h, { reasoningEffort: 'low' }), {
          env: h.env,
          hasMcpServer: false,
        });
        assert.equal(lowPlan.args[lowPlan.args.indexOf('--effort') + 1], 'low');

        // 2. Live midflight-steer with fake-claude + --effort
        const driver = makeDriver(h);
        const handle = driver.startTurn(
          baseRequest(h, {
            runId: h.runId('run_claude_steer'),
            prompt: '[scenario:midflight-steer] initial task',
            reasoningEffort: 'high',
          }),
        );
        const seen: Array<{ type: string; delta?: string }> = [];
        let steered = false;
        const drain = (async () => {
          for await (const ev of handle.events) {
            seen.push(ev as { type: string; delta?: string });
            if (ev.type === 'text_delta' && !steered) {
              steered = true;
              await handle.steer!('Focus on API contract first');
            }
          }
        })();
        const result = await handle.result;
        await drain;
        assert.equal(steered, true);
        assert.equal(result.status, 'completed');
        assert.ok(result.text.includes('Initial claude progress before steer.'));
        assert.ok(result.text.includes('Focus on API contract first'));
        const args = h.supervisor.specs.at(-1)!.args!;
        assert.equal(args[args.indexOf('--effort') + 1], 'high');

        // 3. Steering a completed turn throws SteerFallbackError
        await assert.rejects(
          () => handle.steer!('too late'),
          (err: unknown) =>
            err instanceof SteerFallbackError && err.code === 'STEER_UNSUPPORTED_FALLBACK',
        );
      } finally {
        await h.cleanup();
      }
    },
  );

  it(
    'AD-16 native stream-json steer keeps stdin & sink open across Turn 1 result -> Turn 2 result (pooled & non-pooled) and rejects late post-result steer',
    T,
    async () => {
      const h = await createHarness('ad-m1-ad16-steer-');
      try {
        // Wrapper simulating real Claude Code 2.1.337: Turn 1 emits QA-A-START + result #1,
        // then executes any steered user message as Turn 2 emitting QA-B-FINAL + result #2.
        const wrapperScript = path.join(h.tmp, 'claude-ad16-steer.mjs');
        fs.writeFileSync(
          wrapperScript,
          [
            '#!/usr/bin/env node',
            `import readline from 'node:readline';`,
            `const rl = readline.createInterface({ input: process.stdin });`,
            `let turn = 0;`,
            `let chain = Promise.resolve();`,
            `const emitTurn = (text) => {`,
            `  turn += 1;`,
            `  if (turn === 1) {`,
            `    process.stdout.write(JSON.stringify({ type: 'system', subtype: 'init', session_id: 'claude_ad16_sess' }) + '\\n');`,
            `  }`,
            `  process.stdout.write(JSON.stringify({ type: 'stream_event', event: { type: 'content_block_delta', index: 0, delta: { type: 'text_delta', text } } }) + '\\n');`,
            `  process.stdout.write(JSON.stringify({ type: 'assistant', message: { role: 'assistant', content: [{ type: 'text', text }] } }) + '\\n');`,
            `  process.stdout.write(JSON.stringify({ type: 'result', subtype: 'success', is_error: false, duration_ms: 10, num_turns: turn, result: text, session_id: 'claude_ad16_sess', usage: { input_tokens: 10, output_tokens: 5 } }) + '\\n');`,
            `};`,
            `let seenRequests = 0;`,
            `rl.on('line', (line) => {`,
            `  let msg; try { msg = JSON.parse(line); } catch { return; }`,
            `  if (msg.type === 'user') {`,
            `    seenRequests += 1;`,
            `    const reqIdx = seenRequests;`,
            `    const prompt = String(msg.message?.content ?? '');`,
            `    chain = chain.then(() => new Promise((resolve) => {`,
            `      setTimeout(() => {`,
            `        if (reqIdx === 1) emitTurn('QA-A-START');`,
            `        else if (prompt.includes('QA-PIVOT-2')) emitTurn('QA-C-DOUBLE');`,
            `        else emitTurn('QA-B-FINAL');`,
            `        resolve();`,
            `      }, reqIdx === 1 ? 60 : 10);`,
            `    }));`,
            `  }`,
            `});`,
            '',
          ].join('\n'),
          { mode: 0o755 },
        );
        let wrapper = wrapperScript;
        if (process.platform === 'win32') {
          const wrapperCmd = path.join(h.tmp, 'claude-ad16-steer.cmd');
          fs.writeFileSync(
            wrapperCmd,
            '@ECHO off\r\n"%_prog%" "%dp0%\\claude-ad16-steer.mjs" %*\r\n',
            'utf8',
          );
          wrapper = wrapperCmd;
        }

        for (const persistentSessionPool of [false, true] as const) {
          const driver = makeDriver(h, { persistentSessionPool });
          try {
            const handle = driver.startTurn(
              baseRequest(h, {
                runId: h.runId(`run_ad16_${persistentSessionPool ? 'pool' : 'single'}`),
                sessionId: `sess_ad16_${persistentSessionPool ? 'pool' : 'single'}`,
                binaryPath: wrapper,
                prompt: 'Output QA-A until redirected.',
              }),
            );

            // Steer while Turn 1 is still in flight (before Turn 1 result arrives).
            await waitForCondition(() =>
              h.supervisor.handles.some((hd) => hd.runId === handle.runId),
            );
            await handle.steer!('Stop A. Return QA-PIVOT-B instead.');

            const events = await collect(handle);
            const result = await handle.result;
            assert.equal(result.status, 'completed');
            assert.ok(result.text.includes('QA-A-START'), `expected QA-A-START in ${result.text}`);
            assert.ok(result.text.includes('QA-B-FINAL'), `expected QA-B-FINAL in ${result.text}`);
            assert.equal(
              events.filter((e) => e.type === 'turn_completed').length,
              1,
              'exactly one turn_completed after Turn 2 result',
            );

            // Late steer after Turn 2 result settled throws SteerFallbackError
            await assert.rejects(
              () => handle.steer!('late steer'),
              (err: unknown) =>
                err instanceof SteerFallbackError && err.code === 'STEER_UNSUPPORTED_FALLBACK',
            );
          } finally {
            await driver.disposeAll();
          }
        }

        // Double mid-flight steer: Turn 1 + Turn 2 intermediate results both consumed, settles on Turn 3
        const doubleDriver = makeDriver(h, { persistentSessionPool: true });
        try {
          const handle = doubleDriver.startTurn(
            baseRequest(h, {
              runId: h.runId('run_ad16_double'),
              sessionId: 'sess_ad16_double',
              binaryPath: wrapper,
              prompt: 'Start initial work',
            }),
          );
          await waitForCondition(() =>
            h.supervisor.handles.some((hd) => hd.runId === handle.runId),
          );
          await handle.steer!('First steer');
          await handle.steer!('Second steer QA-PIVOT-2');
          await collect(handle);
          const result = await handle.result;
          assert.equal(result.status, 'completed');
          assert.ok(result.text.includes('QA-A-START'));
          assert.ok(result.text.includes('QA-B-FINAL'));
          assert.ok(result.text.includes('QA-C-DOUBLE'));
        } finally {
          await doubleDriver.disposeAll();
        }
      } finally {
        await h.cleanup();
      }
    },
  );
});
