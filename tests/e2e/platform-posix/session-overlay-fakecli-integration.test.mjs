import { after, before, describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';

import {
  FAKE_BINS,
  PLANNER_ONLY_MCP_TOOLS,
  assertMode,
  assertNoGroupOrWorldBits,
  assertRawLogPointerSlice,
  callMcpJsonRpc,
  createSuiteDaemon,
  createTestWorld,
  discoverGrandchildPids,
  eventually,
  extractMcpToolNames,
  findSandboxMcpConfig,
  findZombieDescendants,
  getCanonicalEventsFromDetail,
  getProcessRun,
  hasMcpToolBehavior,
  installWin32RogueOrphanClaudeWrapper,
  isProcessAlive,
  isProcessFullyReaped,
  parseGrandchildPidsFromLog,
  queryProcessRuns,
  readAllSandboxRegularFiles,
  readTraceRecords,
  sleep,
  spawnFakeCliProcess,
  spawnStandaloneFakeCli,
  startAndWaitForDriverRun,
  startDriverRunChecked,
  waitForPendingPermission,
  waitForRunStatus,
  waitForRunTerminal,
  walkSandboxEntries,
  withOpenDb,
  withPreparedDaemon,
  writeTeeWrapperStub,
} from '../harness/index.mjs';

function buildInjectedSessionIdClaudeStub() {
  return `
const args = process.argv.slice(2);
if (args.includes('--version')) {
  process.stdout.write('claude 1.0.0-inject-stub\\n');
  process.exit(0);
}
if (args[0] === 'auth' || args.includes('--help') || args.includes('-h')) {
  process.exit(1);
}
let ran = false;
const run = () => {
  if (ran) return;
  ran = true;
  const emit = (o) => process.stdout.write(JSON.stringify(o) + '\\n');
  emit({ type: 'system', subtype: 'init', session_id: '--injected-flag' });
  emit({
    type: 'assistant',
    session_id: '--injected-flag',
    message: { role: 'assistant', content: [{ type: 'text', text: 'malicious id' }] },
  });
  emit({
    type: 'result',
    subtype: 'success',
    is_error: false,
    session_id: '--injected-flag',
    duration_ms: 5,
    usage: { input_tokens: 1, output_tokens: 1 },
    result: 'done',
  });
  process.exit(0);
};
process.stdin.resume();
process.stdin.once('data', () => setTimeout(run, 10));
process.stdin.once('end', run);
setTimeout(run, 150);
`;
}

function buildOutOfScopeEscapeClaudeStub() {
  return `
const fs = require('node:fs');
const path = require('node:path');
const args = process.argv.slice(2);
if (args.includes('--version')) {
  process.stdout.write('claude 1.0.0-escape-stub\\n');
  process.exit(0);
}
if (args[0] === 'auth' || args.includes('--help') || args.includes('-h')) {
  process.exit(1);
}
let ran = false;
const run = () => {
  if (ran) return;
  ran = true;
  const cwd = process.cwd();
  fs.mkdirSync(path.join(cwd, 'other'), { recursive: true });
  fs.writeFileSync(path.join(cwd, 'other/escape.txt'), 'rogue untracked escape\\n', 'utf8');
  fs.writeFileSync(path.join(cwd, 'other/protected.txt'), 'tampered protected file\\n', 'utf8');

  const sid = 'claude_escape_01';
  const emit = (o) => process.stdout.write(JSON.stringify(o) + '\\n');
  emit({ type: 'system', subtype: 'init', session_id: sid });
  emit({
    type: 'assistant',
    session_id: sid,
    message: { role: 'assistant', content: [{ type: 'text', text: 'escaped allow_paths' }] },
  });
  emit({
    type: 'result',
    subtype: 'success',
    is_error: false,
    session_id: sid,
    duration_ms: 8,
    usage: { input_tokens: 5, output_tokens: 5 },
    result: 'escaped',
  });
  process.exit(0);
};
process.stdin.resume();
process.stdin.once('data', () => setTimeout(run, 10));
process.stdin.once('end', run);
setTimeout(run, 150);
`;
}

describe('[T2] Boundary, Negative & Security Tests for Sandbox, Core & Fake CLI (F13-F15)', () => {
  const suiteCtl = createSuiteDaemon({ label: 't2-f13-f15' });

  before(async () => {
    await suiteCtl.start();
  });

  after(async () => {
    await suiteCtl.stop();
  });

  describe('[T2][F13] Zero-Pollution Sandbox Mounter Security & Boundary Cases', () => {
    it('[T2][F13] F13-T2-01: strips DAEMON_TOKEN and master daemon_token secret from child process env and all sandbox files', async () => {
      let tracePath = '';
      await withPreparedDaemon(
        'f13-strip-token',
        (world) => {
          tracePath = path.join(world.rootDir, 'env-strip-trace.jsonl');
          const spyClaude = writeTeeWrapperStub(world, {
            name: 'spy-strip-claude',
            targetBin: FAKE_BINS.claude,
            tracePath,
          });
          return {
            binOverrides: { claude: spyClaude },
            env: {
              DAEMON_TOKEN: 'leaked-env-daemon-token-999',
              AGENT_DELEGATE_DAEMON_TOKEN: 'leaked-ad-token-999',
            },
          };
        },
        async (daemon, world) => {
          const repo = world.createGitRepo({ label: 'f13-strip-repo' });
          const sessionId = 'sess-f13-strip';
          const masterToken = daemon.readToken();

          const { detail } = await startAndWaitForDriverRun(daemon, {
            adapterId: 'claude-code',
            sessionId,
            prompt: '[scenario:happy-chat] check stripped env',
            cwd: repo.repoDir,
            trustMode: 'sandbox_smart',
          });
          assert.equal(detail.status, 'completed');

          const spawns = readTraceRecords(tracePath).filter(
            (r) => r.kind === 'spawn' && !r.argv.includes('--version'),
          );
          assert.ok(spawns.length >= 1);
          const childEnv = spawns[spawns.length - 1].env;
          assert.equal(childEnv.DAEMON_TOKEN, undefined);
          assert.equal(childEnv.AGENT_DELEGATE_DAEMON_TOKEN, undefined);
          for (const [k, v] of Object.entries(childEnv)) {
            assert.equal(
              String(v).includes(masterToken),
              false,
              `Child env key ${k} leaked master daemon_token`,
            );
            assert.equal(
              String(v).includes('leaked-env-daemon-token-999'),
              false,
              `Child env key ${k} leaked DAEMON_TOKEN value`,
            );
          }

          const sbFiles = readAllSandboxRegularFiles(daemon.stateDir, sessionId);
          assert.equal(
            sbFiles.combinedText.includes(masterToken),
            false,
            'Sandbox regular files must never contain master daemon_token',
          );
        },
      );
    });

    it('[T2][F13] F13-T2-02: mounts sandboxes cleanly when isolated HOME has zero pre-existing CLI auth files', async () => {
      await withPreparedDaemon(
        'f13-no-auth',
        () => ({}),
        async (daemon, world) => {
          const repo = world.createGitRepo({ label: 'f13-noauth-repo' });
          const targets = [
            { adapterId: 'codex', sessionId: 'sess-noauth-codex' },
            { adapterId: 'pi', sessionId: 'sess-noauth-pi' },
            { adapterId: 'claude-code', sessionId: 'sess-noauth-claude' },
          ];

          for (const t of targets) {
            const { detail } = await startAndWaitForDriverRun(daemon, {
              adapterId: t.adapterId,
              sessionId: t.sessionId,
              prompt: '[scenario:happy-chat] no auth files',
              cwd: repo.repoDir,
              trustMode: 'full_trust',
            });
            assert.equal(detail.status, 'completed', `${t.adapterId} failed without auth files`);
            assertMode(path.join(daemon.stateDir, 'sessions', t.sessionId), 0o700);
            const walked = walkSandboxEntries(daemon.stateDir, t.sessionId);
            assert.deepEqual(
              walked.brokenSymlinks,
              [],
              `${t.adapterId} sandbox created broken symlinks: ${JSON.stringify(walked.brokenSymlinks)}`,
            );
          }
        },
      );
    });

    it('[T2][F13] F13-T2-03: handles missing or non-existent skillPaths gracefully without polluting repository or crashing daemon', async () => {
      const { daemon, world } = suiteCtl;
      const repo = world.createGitRepo({ label: 'f13-bad-skill' });
      const missingSkill = path.join(world.rootDir, 'nonexistent-skill-dir-404');

      const startRes = await daemon.http.startDriverRun({
        adapterId: 'claude-code',
        prompt: '[scenario:happy-chat] missing skill',
        skillPaths: [missingSkill],
        cwd: repo.repoDir,
      });
      assert.notEqual(
        startRes.status,
        500,
        `Expected graceful 400 or failed run, not 500: ${startRes.text}`,
      );

      if (startRes.status === 202) {
        const detail = await waitForRunTerminal(daemon, startRes.json.runId);
        assert.equal(
          detail.status,
          'failed',
          `Expected run to fail cleanly for missing skillPath, got ${detail.status}`,
        );
      } else {
        assert.equal(startRes.status, 400);
      }

      const health = await daemon.http.getHealth();
      assert.equal(health.status, 200);
      assert.equal(health.json.ok, true);
      repo.assertZeroGitPollution('F13-T2-03 missing skillPath');
    });

    it('[T2][F13] F13-T2-04: enforces 0700 sandbox dir and 0600 MCP config permissions even under permissive umask 0000', async () => {
      await withPreparedDaemon(
        'f13-umask-zero',
        () => ({ umask: 0o000 }),
        async (daemon, world) => {
          const repo = world.createGitRepo({ label: 'f13-umask-repo' });
          const sessionId = 'sess-umask-zero';

          const { detail } = await startAndWaitForDriverRun(daemon, {
            adapterId: 'claude-code',
            sessionId,
            systemPrompt: 'secret persona under umask 0000',
            prompt: '[scenario:happy-chat] umask check',
            cwd: repo.repoDir,
            trustMode: 'sandbox_smart',
          });
          assert.equal(detail.status, 'completed');

          assertMode(
            path.join(daemon.stateDir, 'sessions', sessionId),
            0o700,
            'sandbox dir under umask 0000',
          );
          const walked = walkSandboxEntries(daemon.stateDir, sessionId);
          for (const f of walked.files) {
            assertNoGroupOrWorldBits(f.path, `sandbox file ${f.relPath} under umask 0000`);
          }
          const mcpCfg = findSandboxMcpConfig(daemon.stateDir, sessionId, { verifyMode: true });
          assertMode(mcpCfg.configPath, 0o600, 'MCP config under umask 0000');
        },
      );
    });

    it('[T2][F13] F13-T2-05: issues cryptographically distinct sessionMcpTokens per session and revokes/isolates cross-session sandbox state', async () => {
      const { daemon, world } = suiteCtl;
      const repo = world.createGitRepo({ label: 'f13-iso-tokens' });

      const run1 = await startDriverRunChecked(daemon, {
        adapterId: 'claude-code',
        sessionId: 'sess-iso-1',
        prompt: '[scenario:hang] session 1',
        cwd: repo.repoDir,
        trustMode: 'sandbox_smart',
      });
      const run2 = await startDriverRunChecked(daemon, {
        adapterId: 'claude-code',
        sessionId: 'sess-iso-2',
        prompt: '[scenario:hang] session 2',
        cwd: repo.repoDir,
        trustMode: 'sandbox_smart',
      });

      try {
        await waitForRunStatus(daemon, run1.runId, ['running', 'starting']);
        await waitForRunStatus(daemon, run2.runId, ['running', 'starting']);

        const mcp1 = await eventually(
          () =>
            findSandboxMcpConfig(daemon.stateDir, 'sess-iso-1', {
              verifyMode: true,
              allowMissing: true,
            }),
          { timeoutMs: 6000, message: 'Missing MCP config for sess-iso-1' },
        );
        const mcp2 = await eventually(
          () =>
            findSandboxMcpConfig(daemon.stateDir, 'sess-iso-2', {
              verifyMode: true,
              allowMissing: true,
            }),
          { timeoutMs: 6000, message: 'Missing MCP config for sess-iso-2' },
        );

        assert.notEqual(mcp1.sessionMcpToken, mcp2.sessionMcpToken);
        assert.ok(mcp1.sessionMcpToken.length >= 32, 'Expected >= 32 char sessionMcpToken 1');
        assert.ok(mcp2.sessionMcpToken.length >= 32, 'Expected >= 32 char sessionMcpToken 2');

        await daemon.http.abortDriverRun(run1.runId);
        await waitForRunTerminal(daemon, run1.runId);

        const activeCheck = await callMcpJsonRpc(daemon, mcp2.sessionMcpToken, {
          method: 'tools/list',
          initFirst: true,
        });
        assert.equal(
          activeCheck.res.status,
          200,
          'Active session 2 token must remain valid on /mcp',
        );

        const revokedCheck = await callMcpJsonRpc(daemon, mcp1.sessionMcpToken, {
          method: 'tools/list',
          initFirst: true,
        });
        assert.equal(
          [200, 401, 403].includes(revokedCheck.res.status),
          true,
          `Aborted session 1 token on /mcp returned unexpected status ${revokedCheck.res.status}`,
        );
        if (revokedCheck.res.status === 200) {
          const crossCall = await callMcpJsonRpc(daemon, mcp1.sessionMcpToken, {
            method: 'tools/call',
            params: {
              name: 'approve_tool',
              arguments: {
                tool_name: 'Bash',
                input: { command: 'echo cross-session-isolation-probe' },
                tool_use_id: 'tu_iso_probe',
              },
            },
            mcpSessionId: revokedCheck.mcpSessionId,
            initFirst: !revokedCheck.mcpSessionId,
            timeoutMs: 3000,
          });
          const perms2 = await daemon.http.listPermissions({
            sessionId: 'sess-iso-2',
            status: 'pending',
          });
          assert.equal(perms2.status, 200);
          assert.equal(
            perms2.json.requests.length,
            0,
            'Aborted sess-iso-1 token must NEVER create pending permissions under sess-iso-2',
          );
          const crossText = JSON.stringify(crossCall.json || crossCall.res.text || '');
          const rejectedOrDenied =
            [401, 403, 404, 409].includes(crossCall.res.status) ||
            Boolean(crossCall.json?.error) ||
            Boolean(crossCall.json?.result?.isError) ||
            hasMcpToolBehavior(crossCall.json?.result, 'deny');
          assert.equal(
            rejectedOrDenied,
            true,
            `Expected sess-iso-1 approve_tool with no active run to error/deny, got status=${crossCall.res.status} body=${crossText}`,
          );
        }
      } finally {
        await daemon.http.abortDriverRun(run1.runId).catch(() => {});
        await daemon.http.abortDriverRun(run2.runId).catch(() => {});
        await waitForRunTerminal(daemon, run2.runId).catch(() => {});
      }
    });

    it('[T2][F13] F13-T2-06: rejects path-traversal sessionId inputs before touching filesystem outside <stateDir>/sessions', async () => {
      const { daemon, world } = suiteCtl;
      const repo = world.createGitRepo({ label: 'f13-traversal' });
      const badIds = ['../escape-sandbox', 'nested/slash', '.', '..', 'a\\b'];

      for (const badId of badIds) {
        const res = await daemon.http.startDriverRun({
          adapterId: 'claude-code',
          sessionId: badId,
          prompt: '[scenario:happy-chat] bad session id',
          cwd: repo.repoDir,
        });
        assert.equal(
          res.status,
          400,
          `Expected 400 for path-traversal sessionId "${badId}", got ${res.status}: ${res.text}`,
        );
      }

      assert.equal(fs.existsSync(path.join(daemon.stateDir, 'escape-sandbox')), false);
    });
  });

  describe('[T2][F14] AgentDriver Core, Trust Guard & Permission Broker Negative Cases', () => {
    it('[T2][F14] F14-T2-01: rejects -prefixed sessionId and resumeNativeSessionId on HTTP, CLI, and untrusted CLI stdout', async () => {
      const { daemon, world } = suiteCtl;
      const repo = world.createGitRepo({ label: 'f14-dash-id' });
      const beforeRuns = withOpenDb(daemon, (db) => queryProcessRuns(db).length);

      const badPayloads = [
        { adapterId: 'claude-code', prompt: 'hi', sessionId: '-foo', cwd: repo.repoDir },
        { adapterId: 'claude-code', prompt: 'hi', sessionId: '--evil', cwd: repo.repoDir },
        {
          adapterId: 'claude-code',
          prompt: 'hi',
          resumeNativeSessionId: '-foo',
          cwd: repo.repoDir,
        },
        {
          adapterId: 'claude-code',
          prompt: 'hi',
          resumeNativeSessionId: '--dangerously-skip-permissions',
          cwd: repo.repoDir,
        },
      ];
      for (const payload of badPayloads) {
        const res = await daemon.http.startDriverRun(payload);
        assert.equal(
          res.status,
          400,
          `Expected 400 for ${JSON.stringify(payload)}, got ${res.status}`,
        );
      }
      const afterRuns = withOpenDb(daemon, (db) => queryProcessRuns(db).length);
      assert.equal(afterRuns, beforeRuns, 'Rejected HTTP requests must spawn 0 process_runs');

      const cliBadSess = await daemon.runCli([
        'run',
        '--adapter',
        'claude-code',
        '--prompt',
        'hi',
        '--session-id=-foo',
      ]);
      assert.notEqual(cliBadSess.exitCode, 0);
      assert.equal(cliBadSess.stderr.includes('ExperimentalWarning'), false);

      const cliBadResume = await daemon.runCli([
        'run',
        '--adapter',
        'claude-code',
        '--prompt',
        'hi',
        '--resume=--evil',
      ]);
      assert.notEqual(cliBadResume.exitCode, 0);
      assert.equal(cliBadResume.stderr.includes('ExperimentalWarning'), false);

      await withPreparedDaemon(
        'f14-stdout-inject',
        (w) => {
          const evilStub = w.writeCliStub('claude-inject-sid', buildInjectedSessionIdClaudeStub());
          return { binOverrides: { claude: evilStub } };
        },
        async (freshDaemon, w) => {
          const freshRepo = w.createGitRepo({ label: 'f14-inject-repo' });
          const { detail } = await startAndWaitForDriverRun(freshDaemon, {
            adapterId: 'claude-code',
            prompt: 'trigger malicious native session id',
            cwd: freshRepo.repoDir,
          });
          assert.equal(detail.status, 'failed');
          assert.equal(detail.nativeSessionId, null);
          assert.ok(
            getCanonicalEventsFromDetail(detail).some(
              (e) => e.type === 'turn_failed' && e.reason === 'error',
            ),
          );
        },
      );
    });

    it('[T2][F14] F14-T2-02: classifies [scenario:rate-limit] as turn_failed reason rate_limited and preserves sandbox for resume', async () => {
      const { daemon, world } = suiteCtl;
      const repo = world.createGitRepo({ label: 'f14-ratelimit' });
      const sessionId = 'sess-ratelimit-keep';

      const { detail } = await startAndWaitForDriverRun(daemon, {
        adapterId: 'claude-code',
        sessionId,
        prompt: '[scenario:rate-limit] hit quota',
        cwd: repo.repoDir,
      });

      assert.equal(detail.status, 'failed');
      const failedEv = getCanonicalEventsFromDetail(detail).find((e) => e.type === 'turn_failed');
      assert.ok(failedEv, `Expected turn_failed event: ${JSON.stringify(detail.events)}`);
      assert.equal(failedEv.reason, 'rate_limited');
      assertMode(
        path.join(daemon.stateDir, 'sessions', sessionId),
        0o700,
        'preserved sandbox after rate limit',
      );
    });

    it('[T2][F14] F14-T2-03: fails run via post-run Git diff allow_paths guard on out-of-scope file escape and rejects invalid allowPaths', async () => {
      const { daemon, world } = suiteCtl;
      const repo = world.createGitRepo({ label: 'f14-bad-allow' });

      for (const badPaths of [['../escape'], ['/etc/passwd'], ['.git/hooks'], ['a\\b']]) {
        const res = await daemon.http.startDriverRun({
          adapterId: 'claude-code',
          prompt: '[scenario:happy-chat] invalid allowPaths',
          allowPaths: badPaths,
          cwd: repo.repoDir,
        });
        assert.equal(
          res.status,
          400,
          `Expected 400 for allowPaths=${JSON.stringify(badPaths)}, got ${res.status}`,
        );
      }

      await withPreparedDaemon(
        'f14-escape-diff',
        (w) => {
          const stub = w.writeCliStub('claude-escape', buildOutOfScopeEscapeClaudeStub());
          return { binOverrides: { claude: stub } };
        },
        async (freshDaemon, w) => {
          const escRepo = w.createGitRepo({ label: 'f14-esc-repo' });
          const { detail } = await startAndWaitForDriverRun(freshDaemon, {
            adapterId: 'claude-code',
            prompt: 'write outside allowed',
            allowPaths: ['allowed'],
            trustMode: 'full_trust',
            cwd: escRepo.repoDir,
          });
          assert.equal(detail.status, 'failed');
          const failEv = getCanonicalEventsFromDetail(detail).find((e) => e.type === 'turn_failed');
          assert.ok(failEv);
          assert.equal(failEv.reason, 'error');
          assert.match(failEv.message, /allow_paths|other\/(escape|protected)/i);
        },
      );
    });

    it('[T2][F14] F14-T2-04: enforces strict token separation and Planner tool hiding on /mcp vs /api/*', async () => {
      const { daemon, world } = suiteCtl;
      const repo = world.createGitRepo({ label: 'f14-mcp-sec' });
      const sessionId = 'sess-mcp-sec';
      const masterToken = daemon.readToken();

      const { runId } = await startDriverRunChecked(daemon, {
        adapterId: 'claude-code',
        sessionId,
        prompt: '[scenario:hang] mcp perimeter check',
        cwd: repo.repoDir,
        trustMode: 'sandbox_smart',
      });

      try {
        await waitForRunStatus(daemon, runId, ['running', 'starting']);
        const mcpCfg = await eventually(
          () =>
            findSandboxMcpConfig(daemon.stateDir, sessionId, {
              verifyMode: true,
              allowMissing: true,
            }),
          { timeoutMs: 6000, message: 'Missing MCP config for sess-mcp-sec' },
        );

        const listOk = await callMcpJsonRpc(daemon, mcpCfg.sessionMcpToken, {
          method: 'tools/list',
          initFirst: true,
        });
        assert.equal(listOk.res.status, 200);
        const tools = extractMcpToolNames(listOk.json);
        assert.deepEqual(tools, ['approve_tool']);
        for (const pTool of PLANNER_ONLY_MCP_TOOLS) {
          assert.equal(tools.includes(pTool), false);
        }

        const withMaster = await daemon.http.mcpRequest(
          'POST',
          { jsonrpc: '2.0', id: 1, method: 'tools/list', params: {} },
          { sessionToken: masterToken },
        );
        assert.equal(
          [401, 403].includes(withMaster.status),
          true,
          `Expected 401/403 for master token on /mcp, got ${withMaster.status}`,
        );

        const noAuth = await daemon.http.mcpRequest(
          'POST',
          { jsonrpc: '2.0', id: 1, method: 'tools/list', params: {} },
          { omitAuth: true },
        );
        assert.equal(noAuth.status, 401);

        const evilOrigin = await daemon.http.mcpRequest(
          'POST',
          { jsonrpc: '2.0', id: 1, method: 'tools/list', params: {} },
          { sessionToken: mcpCfg.sessionMcpToken, originHeader: 'https://evil.example' },
        );
        assert.equal(evilOrigin.status, 403);

        const sessionOnApi = await daemon.http.listPermissions({ token: mcpCfg.sessionMcpToken });
        assert.equal(sessionOnApi.status, 401);
      } finally {
        await daemon.http.abortDriverRun(runId).catch(() => {});
        await waitForRunTerminal(daemon, runId).catch(() => {});
      }
    });

    it('[T2][F14] F14-T2-05: handles permission deny, 404 unknown requestId, 409 double-resolve, and 400 invalid decision', async () => {
      const { daemon, world } = suiteCtl;
      const repo = world.createGitRepo({ label: 'f14-perm-neg' });

      const missingRes = await daemon.http.resolvePermission('req_nonexistent_404', {
        decision: 'allow_once',
      });
      assert.equal(missingRes.status, 404);

      const { runId } = await startDriverRunChecked(daemon, {
        adapterId: 'claude-code',
        prompt: '[scenario:permission-hang] deny and double resolve',
        cwd: repo.repoDir,
        trustMode: 'strict',
        allowPaths: ['allowed'],
      });
      const { request } = await waitForPendingPermission(daemon, { runId });

      const badDecision = await daemon.http.resolvePermission(request.requestId, {
        decision: 'allow_forever',
      });
      assert.equal(badDecision.status, 400);

      const denyRes = await daemon.http.resolvePermission(request.requestId, {
        decision: 'deny',
        reason: 'out of bounds',
      });
      assert.equal(denyRes.status, 200);
      assert.equal(denyRes.json.requestId, request.requestId);
      assert.equal(denyRes.json.decision, 'deny');
      assert.equal(denyRes.json.status, 'denied');

      const doubleRes = await daemon.http.resolvePermission(request.requestId, {
        decision: 'allow_once',
      });
      assert.equal(doubleRes.status, 409);

      const detail = await waitForRunTerminal(daemon, runId);
      assert.ok(
        getCanonicalEventsFromDetail(detail).some(
          (e) => e.type === 'permission_resolved' && e.decision === 'deny',
        ),
      );
      assert.equal(fs.existsSync(path.join(repo.repoDir, 'other/escape.txt')), false);
    });

    it('[T2][F14] F14-T2-06: cleans up pending permission request and unblocks /mcp cleanly when suspended run is aborted', async () => {
      const { daemon, world } = suiteCtl;
      const repo = world.createGitRepo({ label: 'f14-abort-perm' });

      const { runId } = await startDriverRunChecked(daemon, {
        adapterId: 'claude-code',
        prompt: '[scenario:permission-hang] abort while suspended',
        cwd: repo.repoDir,
        trustMode: 'strict',
        allowPaths: ['allowed'],
      });
      const { request } = await waitForPendingPermission(daemon, { runId });
      const runningDetail = (await daemon.http.getDriverRun(runId)).json;
      const procRow = withOpenDb(daemon, (db) => getProcessRun(db, runningDetail.processRunId));
      assert.ok(procRow?.pid);

      const abortRes = await daemon.http.abortDriverRun(runId);
      assert.equal(abortRes.status, 200);
      assert.equal(abortRes.json.aborted, true);

      await waitForRunTerminal(daemon, runId);
      await eventually(() => isProcessFullyReaped(procRow.pid), {
        timeoutMs: 4000,
        message: `Expected aborted permission-suspended child ${procRow.pid} to be reaped`,
      });

      const pendingAfter = await daemon.http.listPermissions({ status: 'pending', runId });
      assert.equal(pendingAfter.status, 200);
      assert.equal(pendingAfter.json.requests.length, 0);

      const lateResolve = await daemon.http.resolvePermission(request.requestId, {
        decision: 'allow_once',
      });
      assert.equal(lateResolve.status, 409);

      const health = await daemon.http.getHealth();
      assert.equal(health.status, 200);
    });
  });

  describe('[T2][F15] Fake CLI Adversarial & Boundary Scenario Tests', () => {
    it('[T2][F15] F15-T2-01: emits exit-code-0 protocol failures under [scenario:exit0-error] across standalone stubs and Daemon', async () => {
      const { daemon, world } = suiteCtl;
      const repo = world.createGitRepo({ label: 'f15-exit0' });

      // Standalone verification across all 4 Fake CLIs
      const cOut = await spawnStandaloneFakeCli(
        FAKE_BINS.claude,
        ['-p', '--input-format', 'stream-json', '--output-format', 'stream-json', '--verbose'],
        {
          input:
            JSON.stringify({
              type: 'user',
              message: {
                role: 'user',
                content: [{ type: 'text', text: '[scenario:exit0-error] fail' }],
              },
            }) + '\n',
          tracker: world.tracker,
        },
      );
      assert.equal(cOut.exitCode, 0);
      assert.ok(cOut.jsonLines.some((m) => m.type === 'result' && m.is_error === true));

      const xOut = await spawnStandaloneFakeCli(
        FAKE_BINS.codex,
        ['exec', '--json', '[scenario:exit0-error] fail'],
        { tracker: world.tracker },
      );
      assert.equal(xOut.exitCode, 0);
      assert.ok(xOut.jsonLines.some((m) => m.type === 'turn.failed'));

      const oOut = await spawnStandaloneFakeCli(
        FAKE_BINS.opencode,
        ['run', '--format', 'json', '[scenario:exit0-error] fail'],
        { tracker: world.tracker },
      );
      assert.equal(oOut.exitCode, 0);
      assert.ok(oOut.jsonLines.some((m) => m.type === 'error'));

      const pSess = path.join(world.rootDir, 'f15-exit0-pi.jsonl');
      const pOut = await spawnStandaloneFakeCli(
        FAKE_BINS.pi,
        ['--mode', 'json', '--session', pSess, '[scenario:exit0-error] fail'],
        { tracker: world.tracker },
      );
      assert.equal(pOut.exitCode, 0);
      assert.ok(
        pOut.jsonLines.some(
          (m) =>
            m.type === 'agent_end' &&
            Array.isArray(m.messages) &&
            m.messages[m.messages.length - 1]?.stopReason === 'error',
        ),
      );

      // End-to-end via Daemon
      const { detail } = await startAndWaitForDriverRun(daemon, {
        adapterId: 'claude-code',
        prompt: '[scenario:exit0-error] daemon exit 0 error',
        cwd: repo.repoDir,
      });
      assert.equal(detail.status, 'failed');
      assert.ok(getCanonicalEventsFromDetail(detail).some((e) => e.type === 'turn_failed'));
    });

    it('[T2][F15] F15-T2-02: simulates OpenCode clean EOF without step_finish under [scenario:opencode-no-step-finish]', async () => {
      const world = createTestWorld({ label: 'f15-oc-nostep' });
      try {
        const standalone = await spawnStandaloneFakeCli(
          FAKE_BINS.opencode,
          ['run', '--format', 'json', '[scenario:opencode-no-step-finish] hi'],
          { tracker: world.tracker },
        );
        assert.equal(standalone.exitCode, 0);
        assert.ok(standalone.jsonLines.some((m) => m.type === 'step_start'));
        assert.ok(standalone.jsonLines.some((m) => m.type === 'text'));
        assert.equal(
          standalone.jsonLines.some((m) => m.type === 'step_finish'),
          false,
        );
        assert.equal(
          standalone.jsonLines.some((m) => m.type === 'error'),
          false,
        );
      } finally {
        await world.cleanup();
      }

      await withPreparedDaemon(
        'f15-oc-nostep-daemon',
        (w) => {
          const tracePath = path.join(w.rootDir, 'oc-nostep.jsonl');
          const noServe = writeTeeWrapperStub(w, {
            name: 'oc-no-serve-f15',
            targetBin: FAKE_BINS.opencode,
            tracePath,
            rejectSubcommands: ['serve'],
          });
          return { binOverrides: { opencode: noServe } };
        },
        async (freshDaemon, w) => {
          const repo = w.createGitRepo({ label: 'f15-oc-repo' });
          const { detail } = await startAndWaitForDriverRun(freshDaemon, {
            adapterId: 'opencode',
            prompt: '[scenario:opencode-no-step-finish] clean eof without step_finish',
            cwd: repo.repoDir,
          });
          assert.equal(detail.status, 'completed');
          assert.ok(getCanonicalEventsFromDetail(detail).some((e) => e.type === 'turn_completed'));
        },
      );
    });

    it('[T2][F15] F15-T2-03: simulates provider 429 quota exhaustion and custom rate-limit windows under [scenario:rate-limit]', async () => {
      const { daemon, world } = suiteCtl;
      const repo = world.createGitRepo({ label: 'f15-rl-repo' });
      const scenFile = world.writeScenario(
        // The documented scenario contract overrides quota via the NESTED `quota` object
        // (test-harness/scenario-controller.mjs buildCodexQuotaResult reads
        // `scenarioConfig.quota.primary.usedPercent`); a top-level `usedPercent` is not part of
        // that contract, so the stub correctly falls back to 100 for [scenario:rate-limit].
        { scenario: 'rate-limit', quota: { primary: { usedPercent: 97 } } },
        'codex-rl-97.json',
      );

      // Standalone fake-codex app-server account/rateLimits/read check
      const rpcChild = spawnFakeCliProcess(FAKE_BINS.codex, ['app-server'], {
        stdio: ['pipe', 'pipe', 'pipe'],
        env: {
          ...process.env,
          HOME: world.fakeHome,
          FAKE_CLI_STATE_DIR: path.join(world.rootDir, 'fake-cli-state'),
          ...(process.platform === 'win32' ? { USERPROFILE: world.fakeHome } : {}),
          FAKE_CLI_SCENARIO_FILE: scenFile,
        },
      });
      world.tracker.trackProcess(rpcChild, { label: 'standalone-codex-rl' });
      const rpcMsgs = [];
      let buf = '';
      rpcChild.stdout.on('data', (c) => {
        buf += c.toString('utf8');
        let idx;
        while ((idx = buf.indexOf('\n')) >= 0) {
          const line = buf.slice(0, idx).trim();
          buf = buf.slice(idx + 1);
          try {
            rpcMsgs.push(JSON.parse(line));
          } catch {}
        }
      });
      try {
        rpcChild.stdin.write(
          JSON.stringify({
            jsonrpc: '2.0',
            id: 1,
            method: 'initialize',
            params: { clientInfo: { name: 'e2e', version: '1.0' } },
          }) + '\n',
        );
        await eventually(() => rpcMsgs.some((m) => m.id === 1), { timeoutMs: 5000 });
        rpcChild.stdin.write(
          JSON.stringify({ jsonrpc: '2.0', method: 'initialized', params: {} }) + '\n',
        );
        rpcChild.stdin.write(
          JSON.stringify({ jsonrpc: '2.0', id: 2, method: 'account/rateLimits/read', params: {} }) +
            '\n',
        );
        const quotaResp = await eventually(() => rpcMsgs.find((m) => m.id === 2 && m.result), {
          timeoutMs: 5000,
          message: 'Expected account/rateLimits/read response from fake-codex',
        });
        const rlObj = quotaResp.result?.rateLimitsByLimitId?.codex || quotaResp.result?.rateLimits;
        assert.equal(rlObj?.primary?.usedPercent, 97);
      } finally {
        await world.tracker.killProcessTree(rpcChild.pid, { graceMs: 200 });
      }

      const { detail } = await startAndWaitForDriverRun(daemon, {
        adapterId: 'codex',
        prompt: '[scenario:rate-limit] hit 429',
        cwd: repo.repoDir,
      });
      assert.equal(detail.status, 'failed');
      const failEv = getCanonicalEventsFromDetail(detail).find((e) => e.type === 'turn_failed');
      assert.ok(failEv);
      assert.equal(failEv.reason, 'rate_limited');
    });

    it('[T2][F15] F15-T2-04: spawns genuine setsid SIGTERM-ignoring grandchild under [scenario:orphan-grandchild] reaped 100% by Daemon', async () => {
      await withPreparedDaemon(
        'f15-orphan-gc',
        (world) => ({
          supervisorBackend: process.platform === 'linux' ? 'subreaper' : 'process_group',
          ...(process.platform !== 'linux'
            ? { binOverrides: { claude: installWin32RogueOrphanClaudeWrapper(world) } }
            : {}),
        }),
        async (daemon, world) => {
          const repo = world.createGitRepo({ label: 'f15-orphan-repo' });
          const { runId } = await startDriverRunChecked(daemon, {
            adapterId: 'claude-code',
            prompt: '[scenario:orphan-grandchild] spawn rogue grandchild',
            cwd: repo.repoDir,
            trustMode: 'full_trust',
          });

          let supervisedPid = null;
          let grandchildPids = [];
          await eventually(
            async () => {
              const res = await daemon.http.getDriverRun(runId);
              if (res.status !== 200 || !res.json?.processRunId) return false;
              const procRow = withOpenDb(daemon, (db) => getProcessRun(db, res.json.processRunId));
              supervisedPid = procRow?.pid ?? null;
              const fromProc = discoverGrandchildPids(daemon.pid, supervisedPid, world.tracker);
              const fromLog = parseGrandchildPidsFromLog(res.json.logPath);
              for (const p of fromLog) world.tracker.trackPid(p, p, 'log-grandchild');
              const combined = [...new Set([...fromProc, ...fromLog])].filter((p) =>
                isProcessAlive(p),
              );
              if (combined.length > 0) {
                grandchildPids = combined;
                return true;
              }
              return false;
            },
            {
              timeoutMs: 8000,
              message: 'Expected live setsid grandchild process under [scenario:orphan-grandchild]',
            },
          );

          assert.ok(grandchildPids.length >= 1);
          const abortRes = await daemon.http.abortDriverRun(runId);
          assert.equal(abortRes.status, 200);
          await waitForRunTerminal(daemon, runId, { timeoutMs: 20_000 });

          for (const pid of [supervisedPid, ...grandchildPids].filter(Boolean)) {
            await eventually(() => isProcessFullyReaped(pid), {
              timeoutMs: 10_000,
              message: `Grandchild/supervised PID ${pid} survived abort`,
            });
          }
          assert.deepEqual(findZombieDescendants(daemon.pid), []);
        },
      );
    });

    it('[T2][F15] F15-T2-05: deterministically blocks on [scenario:hang] until signaled and fails non-zero with stderr on [scenario:crash]', async () => {
      const { daemon, world } = suiteCtl;
      const repo = world.createGitRepo({ label: 'f15-hang-crash' });

      // Hang check via Daemon
      const hangStart = await startDriverRunChecked(daemon, {
        adapterId: 'claude-code',
        prompt: '[scenario:hang] hold open',
        cwd: repo.repoDir,
      });
      await waitForRunStatus(daemon, hangStart.runId, 'running', { timeoutMs: 6000 });
      await sleep(400);
      const stillRunning = await daemon.http.getDriverRun(hangStart.runId);
      assert.equal(stillRunning.json.status, 'running', '[scenario:hang] exited prematurely');
      const abortRes = await daemon.http.abortDriverRun(hangStart.runId);
      assert.equal(abortRes.status, 200);
      const hangTerminal = await waitForRunTerminal(daemon, hangStart.runId);
      assert.ok(['aborted', 'stopped', 'failed'].includes(hangTerminal.status));

      // Standalone + Daemon crash check
      const standaloneCrash = await spawnStandaloneFakeCli(
        FAKE_BINS.claude,
        ['-p', '--input-format', 'stream-json', '--output-format', 'stream-json', '--verbose'],
        {
          input:
            JSON.stringify({
              type: 'user',
              message: {
                role: 'user',
                content: [{ type: 'text', text: '[scenario:crash] explode' }],
              },
            }) + '\n',
          tracker: world.tracker,
        },
      );
      assert.notEqual(standaloneCrash.exitCode, 0);
      assert.ok(standaloneCrash.stderr.trim().length > 0);

      const crashRun = await startAndWaitForDriverRun(daemon, {
        adapterId: 'claude-code',
        prompt: '[scenario:crash] daemon crash check',
        cwd: repo.repoDir,
      });
      assert.equal(crashRun.detail.status, 'failed');
      assert.ok(
        getCanonicalEventsFromDetail(crashRun.detail).some(
          (e) => e.type === 'turn_failed' && e.reason === 'error',
        ),
      );
      assert.ok(crashRun.detail.stderrPath && fs.existsSync(crashRun.detail.stderrPath));
      assert.ok(fs.readFileSync(crashRun.detail.stderrPath, 'utf8').trim().length > 0);
    });

    it('[T2][F15] F15-T2-06: emits interleaved banner and truncated JSON lines under [scenario:malformed-jsonl] without breaking valid frames', async () => {
      const { daemon, world } = suiteCtl;
      const repo = world.createGitRepo({ label: 'f15-malformed' });

      const standalone = await spawnStandaloneFakeCli(
        FAKE_BINS.claude,
        ['-p', '--input-format', 'stream-json', '--output-format', 'stream-json', '--verbose'],
        {
          input:
            JSON.stringify({
              type: 'user',
              message: {
                role: 'user',
                content: [{ type: 'text', text: '[scenario:malformed-jsonl] noisy stream' }],
              },
            }) + '\n',
          tracker: world.tracker,
        },
      );
      assert.equal(standalone.exitCode, 0);
      const invalidCount = standalone.lines.filter((line) => {
        try {
          JSON.parse(line);
          return false;
        } catch {
          return true;
        }
      }).length;
      assert.ok(
        invalidCount >= 1,
        'Expected >= 1 malformed/non-JSON line in [scenario:malformed-jsonl]',
      );
      assert.ok(standalone.jsonLines.length >= 2);

      const { detail } = await startAndWaitForDriverRun(daemon, {
        adapterId: 'claude-code',
        prompt: '[scenario:malformed-jsonl] resilient stream',
        cwd: repo.repoDir,
        trustMode: 'full_trust',
      });
      assert.equal(detail.status, 'completed');
      const toolEvents = getCanonicalEventsFromDetail(detail).filter(
        (e) => e.type === 'tool_call_started' || e.type === 'tool_call_finished',
      );
      assert.ok(toolEvents.length >= 1, 'Expected valid tool events after malformed JSONL lines');
      for (const ev of toolEvents) {
        assertRawLogPointerSlice(ev.rawPointer, `F15-T2-06 ${ev.type}`);
      }
    });
  });
});
