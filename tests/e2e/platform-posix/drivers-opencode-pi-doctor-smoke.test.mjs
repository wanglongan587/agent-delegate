import { after, before, describe, it } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';

import {
  FAKE_BINS,
  PLANNER_ONLY_MCP_TOOLS,
  assertCleanCliResult,
  assertMode,
  assertNoGroupOrWorldBits,
  assertRawLogPointerSlice,
  assertSandboxAuthMounted,
  callMcpJsonRpc,
  collectTextDeltas,
  connectBrowserWs,
  createSkillFixture,
  createSuiteDaemon,
  eventually,
  extractCanonicalEvent,
  extractMcpToolNames,
  findSandboxMcpConfig,
  getCanonicalEventsFromDetail,
  getProcessRun,
  getRunEnvelopesFromApi,
  isProcessFullyReaped,
  readTraceRecords,
  startAndWaitForDriverRun,
  startDriverRunChecked,
  validatePayloadsWithShared,
  waitForPendingPermission,
  waitForRunStatus,
  waitForRunTerminal,
  walkSandboxEntries,
  withOpenDb,
  withPreparedDaemon,
  writeTeeWrapperStub,
} from '../harness/index.mjs';

function buildInScopePiStub() {
  return `
const fs = require('node:fs');
const path = require('node:path');
process.stdin.resume();

const args = process.argv.slice(2);
if (args.includes('--version')) {
  process.stdout.write('pi 0.9.0-stub\\n');
  process.exit(0);
}
if (args.includes('--list-models')) {
  process.stdout.write('fixture/deepseek-v3\\n');
  process.exit(0);
}
if (args.includes('--help') || args.includes('-h')) {
  process.exit(0);
}

const cwd = process.cwd();
fs.mkdirSync(path.join(cwd, 'allowed/nested'), { recursive: true });
fs.writeFileSync(path.join(cwd, 'allowed/a.txt'), 'pi-updated-allowed\\n', 'utf8');
fs.writeFileSync(path.join(cwd, 'allowed/nested/new.ts'), 'export const ok = true;\\n', 'utf8');

const sessIdx = args.indexOf('--session');
const sessPath = sessIdx >= 0 ? args[sessIdx + 1] : null;
const sid = 'pi_inscope_sess_01';
if (sessPath) {
  fs.mkdirSync(path.dirname(sessPath), { recursive: true });
  fs.appendFileSync(sessPath, JSON.stringify({ type: 'session', id: sid }) + '\\n', { mode: 0o600 });
}

const emit = (o) => process.stdout.write(JSON.stringify(o) + '\\n');
emit({ type: 'session', id: sid });
emit({ type: 'turn_start' });
emit({ type: 'message_update', assistantMessageEvent: { type: 'text_delta', delta: 'Edited allowed/ files.' } });
emit({
  type: 'agent_end',
  messages: [{ role: 'assistant', stopReason: 'stop', content: [{ type: 'text', text: 'Edited allowed/ files.' }], usage: { input: 10, output: 10 } }],
});
process.exit(0);
`;
}

function buildCodexQuotaStub(stateFilePath, pidLogPath) {
  return `
const fs = require('node:fs');
const readline = require('node:readline');
process.stdin.resume();

const args = process.argv.slice(2);
if (args.includes('--version')) {
  process.stdout.write('codex-cli 0.42.0-quota-stub\\n');
  process.exit(0);
}

if (args.includes('app-server')) {
  fs.appendFileSync(${JSON.stringify(pidLogPath)}, String(process.pid) + '\\n');
  const rl = readline.createInterface({ input: process.stdin, crlfDelay: Infinity });
  rl.on('line', (line) => {
    const trimmed = line.trim();
    if (!trimmed) return;
    let msg;
    try { msg = JSON.parse(trimmed); } catch { return; }
    if (msg.method === 'initialize') {
      process.stdout.write(JSON.stringify({ jsonrpc: '2.0', id: msg.id, result: { serverInfo: { name: 'codex-quota-stub', version: '0.42.0' } } }) + '\\n');
    } else if (msg.method === 'account/rateLimits/read') {
      const state = JSON.parse(fs.readFileSync(${JSON.stringify(stateFilePath)}, 'utf8'));
      const rateLimitPayload = {
        primary: {
          usedPercent: state.usedPercent,
          windowDurationMins: 300,
          resetsAt: state.resetsAtUnixSec,
        },
        secondary: null,
        ordinaryUsageAllowed: state.ordinaryUsageAllowed !== false,
      };
      process.stdout.write(JSON.stringify({
        jsonrpc: '2.0',
        id: msg.id,
        result: {
          rateLimits: rateLimitPayload,
          rateLimitsByLimitId: { codex: rateLimitPayload },
        },
      }) + '\\n');
    }
  });
  rl.on('close', () => process.exit(0));
  return;
}

process.exit(0);
`;
}

describe('[T1] OpenCode, Pi CLI Drivers & Doctor / Daemon API Wiring (F18-F20)', () => {
  const suiteCtl = createSuiteDaemon({ label: 't1-f18-f20' });

  before(async () => {
    await suiteCtl.start();
  });

  after(async () => {
    await suiteCtl.stop();
  });

  describe('[T1][F18] opencode CLI Driver (OpenCodeDriver)', () => {
    it('[T1][F18] F18-T1-01: runs primary opencode serve HTTP REST + SSE happy-path turn ([scenario:happy-chat])', async () => {
      let tracePath = '';
      await withPreparedDaemon(
        'f18-serve',
        (world) => {
          tracePath = path.join(world.rootDir, 'opencode-serve-trace.jsonl');
          const teeOc = writeTeeWrapperStub(world, {
            name: 'tee-opencode-serve',
            targetBin: FAKE_BINS.opencode,
            tracePath,
          });
          return { binOverrides: { opencode: teeOc } };
        },
        async (daemon, world) => {
          const repo = world.createGitRepo({ label: 'f18-happy' });
          const seqBefore = await daemon.latestSeqId();
          const { ws } = await connectBrowserWs(daemon, { afterSeq: seqBefore });

          try {
            const { runId, detail } = await startAndWaitForDriverRun(daemon, {
              adapterId: 'opencode',
              prompt: '[scenario:happy-chat] Hello OpenCode',
              cwd: repo.repoDir,
              trustMode: 'full_trust',
            });

            assert.equal(detail.status, 'completed');
            assert.ok(
              typeof detail.nativeSessionId === 'string' && detail.nativeSessionId.length > 0,
            );

            const spawns = readTraceRecords(tracePath).filter((r) => r.kind === 'spawn');
            const serveSpawn = spawns.find((r) => r.argv.includes('serve'));
            assert.ok(
              serveSpawn,
              `Expected opencode serve invocation: ${JSON.stringify(spawns.map((s) => s.argv))}`,
            );
            assert.ok(
              serveSpawn.argv.includes('--hostname') && serveSpawn.argv.includes('127.0.0.1'),
            );
            assert.ok(serveSpawn.argv.includes('--port'));
            assert.ok(
              typeof serveSpawn.env.OPENCODE_SERVER_PASSWORD === 'string' &&
                serveSpawn.env.OPENCODE_SERVER_PASSWORD.length >= 16,
              'Expected generated OPENCODE_SERVER_PASSWORD on opencode serve',
            );

            const events = getCanonicalEventsFromDetail(detail);
            const types = events.map((e) => e.type);
            assert.equal(events.find((e) => e.type === 'turn_started')?.adapterId, 'opencode');
            assert.ok(types.includes('thinking_delta'));
            assert.ok(types.includes('text_delta'));
            assert.ok(types.includes('usage_updated'));
            assert.ok(types.includes('turn_completed'));

            const wsDone = await ws.waitForFrame((f) => {
              if (f?.type !== 'event') return false;
              const ex = extractCanonicalEvent(f.event);
              return ex?.runId === runId && ex?.canonicalType === 'turn_completed';
            }, 5_000);
            assert.ok(wsDone);
          } finally {
            await ws.close(1000, 'done');
          }
        },
      );
    });

    it('[T1][F18] F18-T1-02: normalizes opencode tool state transitions with exact RawLogPointer slices ([scenario:happy-tools])', async () => {
      const { daemon, world } = suiteCtl;
      const repo = world.createGitRepo({ label: 'f18-tools' });

      const { detail } = await startAndWaitForDriverRun(daemon, {
        adapterId: 'opencode',
        prompt: '[scenario:happy-tools] tool lifecycle',
        cwd: repo.repoDir,
        trustMode: 'full_trust',
      });

      assert.equal(detail.status, 'completed');
      assertMode(detail.logPath, 0o600, 'opencode agent.jsonl');

      const events = getCanonicalEventsFromDetail(detail);
      const started = events.filter((e) => e.type === 'tool_call_started');
      const finished = events.filter((e) => e.type === 'tool_call_finished');
      assert.ok(started.length >= 1, 'Expected >= 1 tool_call_started');
      assert.ok(finished.length >= 1, 'Expected >= 1 tool_call_finished');
      assert.equal(
        finished.every((e) => e.isError === false),
        true,
      );
      for (const ev of [...started, ...finished]) {
        assertRawLogPointerSlice(ev.rawPointer, `F18-T1-02 ${ev.type}`);
      }
    });

    it('[T1][F18] F18-T1-03: isolates OPENCODE_CONFIG & OPENCODE_CONFIG_DIR inside 0700 sandbox with distinct server password and clean repo', async () => {
      let tracePath = '';
      await withPreparedDaemon(
        'f18-sandbox',
        (world) => {
          world.seedCliAuth({ opencode: { anthropic: { key: 'oc-test-secret' } } });
          tracePath = path.join(world.rootDir, 'opencode-env-trace.jsonl');
          const teeOc = writeTeeWrapperStub(world, {
            name: 'tee-opencode-env',
            targetBin: FAKE_BINS.opencode,
            tracePath,
          });
          return {
            binOverrides: { opencode: teeOc },
            env: { DAEMON_TOKEN: 'leaked-oc-daemon-token' },
          };
        },
        async (daemon, world) => {
          const repo = world.createGitRepo({ label: 'f18-sandbox-repo' });
          const { skillDir } = createSkillFixture(path.join(world.rootDir, 'skills'), 'oc-skill');
          const sessionId = 'sess-f18-sandbox';
          const masterToken = daemon.readToken();

          const { detail } = await startAndWaitForDriverRun(daemon, {
            adapterId: 'opencode',
            sessionId,
            prompt: '[scenario:happy-chat] verify opencode sandbox',
            cwd: repo.repoDir,
            readOnly: true,
            systemPrompt: 'Architect',
            skillPaths: [skillDir],
          });
          assert.equal(detail.status, 'completed');

          const sandboxDir = path.join(daemon.stateDir, 'sessions', sessionId);
          assertMode(sandboxDir, 0o700, 'opencode session sandbox');

          const spawns = readTraceRecords(tracePath).filter(
            (r) => r.kind === 'spawn' && !r.argv.includes('--version'),
          );
          assert.ok(spawns.length >= 1);
          const childEnv = spawns[spawns.length - 1].env;
          assert.ok(
            Boolean(childEnv.OPENCODE_CONFIG || childEnv.OPENCODE_CONFIG_DIR),
            `Expected OPENCODE_CONFIG or OPENCODE_CONFIG_DIR inside ${sandboxDir}, got ${JSON.stringify(
              {
                OPENCODE_CONFIG: childEnv.OPENCODE_CONFIG,
                OPENCODE_CONFIG_DIR: childEnv.OPENCODE_CONFIG_DIR,
              },
            )}`,
          );
          if (childEnv.OPENCODE_CONFIG) {
            assert.ok(
              childEnv.OPENCODE_CONFIG.startsWith(`${sandboxDir}${path.sep}`),
              `Expected OPENCODE_CONFIG inside ${sandboxDir}, got ${childEnv.OPENCODE_CONFIG}`,
            );
          }
          if (childEnv.OPENCODE_CONFIG_DIR) {
            assert.ok(
              childEnv.OPENCODE_CONFIG_DIR === sandboxDir ||
                childEnv.OPENCODE_CONFIG_DIR.startsWith(`${sandboxDir}${path.sep}`),
              `Expected OPENCODE_CONFIG_DIR inside ${sandboxDir}, got ${childEnv.OPENCODE_CONFIG_DIR}`,
            );
          }
          assert.ok(
            childEnv.OPENCODE_SERVER_PASSWORD && childEnv.OPENCODE_SERVER_PASSWORD !== masterToken,
          );
          assert.equal(childEnv.DAEMON_TOKEN, undefined);
          repo.assertZeroGitPollution('F18-T1-03 opencode sandbox');
        },
      );
    });

    it('[T1][F18] F18-T1-04: falls back cleanly to opencode run --format json [--session] when serve is unsupported', async () => {
      let tracePath = '';
      await withPreparedDaemon(
        'f18-run-fallback',
        (world) => {
          tracePath = path.join(world.rootDir, 'opencode-fallback-trace.jsonl');
          const fallbackWrapper = writeTeeWrapperStub(world, {
            name: 'opencode-no-serve',
            targetBin: FAKE_BINS.opencode,
            tracePath,
            rejectSubcommands: ['serve'],
          });
          return { binOverrides: { opencode: fallbackWrapper } };
        },
        async (daemon, world) => {
          const repo = world.createGitRepo({ label: 'f18-fallback-repo' });
          const { detail } = await startAndWaitForDriverRun(daemon, {
            adapterId: 'opencode',
            prompt: '[scenario:happy-chat] fallback run mode',
            cwd: repo.repoDir,
            trustMode: 'full_trust',
          });

          assert.equal(detail.status, 'completed');
          assert.ok(
            typeof detail.nativeSessionId === 'string' && detail.nativeSessionId.length > 0,
          );
          const types = getCanonicalEventsFromDetail(detail).map((e) => e.type);
          assert.ok(types.includes('turn_started'));
          assert.ok(types.includes('text_delta'));
          assert.ok(types.includes('turn_completed'));

          const spawns = readTraceRecords(tracePath).filter((r) => r.kind === 'spawn');
          assert.ok(
            spawns.some(
              (s) =>
                s.argv.includes('run') && s.argv.includes('--format') && s.argv.includes('json'),
            ),
            `Expected opencode run --format json fallback spawn: ${JSON.stringify(spawns.map((s) => s.argv))}`,
          );
        },
      );
    });

    it('[T1][F18] F18-T1-05: handles interactive opencode serve /permissions suspension & allow_once resolution', async () => {
      const { daemon, world } = suiteCtl;
      const repo = world.createGitRepo({ label: 'f18-perm' });

      const { runId } = await startDriverRunChecked(daemon, {
        adapterId: 'opencode',
        prompt: '[scenario:permission-hang] opencode permission',
        cwd: repo.repoDir,
        trustMode: 'strict',
        allowPaths: ['allowed'],
      });

      const awaiting = await waitForRunStatus(daemon, runId, 'awaiting_permission', {
        timeoutMs: 10_000,
      });
      assert.equal(awaiting.status, 'awaiting_permission');

      const { request } = await waitForPendingPermission(daemon, { runId });
      assert.equal(request.status, 'pending');

      const resolveRes = await daemon.http.resolvePermission(request.requestId, {
        decision: 'allow_once',
      });
      assert.equal(resolveRes.status, 200);
      assert.equal(resolveRes.json.status, 'approved');

      const detail = await waitForRunTerminal(daemon, runId);
      assert.equal(detail.status, 'completed');
      assert.ok(
        getCanonicalEventsFromDetail(detail).some(
          (e) => e.type === 'permission_resolved' && e.decision === 'allow_once',
        ),
      );
    });

    it('[T1][F18] F18-T1-06: maintains multi-turn opencode session resume continuity ([scenario:resume-memory])', async () => {
      const { daemon, world } = suiteCtl;
      const repo = world.createGitRepo({ label: 'f18-resume' });
      const sessionId = 'sess-oc-mem';

      const turn1 = await startAndWaitForDriverRun(daemon, {
        adapterId: 'opencode',
        sessionId,
        prompt: '[scenario:resume-memory] secret=OMEGA-42',
        cwd: repo.repoDir,
        trustMode: 'full_trust',
      });
      assert.equal(turn1.detail.status, 'completed');
      const nativeId = turn1.detail.nativeSessionId;
      assert.ok(nativeId);

      const turn2 = await startAndWaitForDriverRun(daemon, {
        adapterId: 'opencode',
        sessionId,
        resumeNativeSessionId: nativeId,
        prompt: '[scenario:resume-memory] recall secret',
        cwd: repo.repoDir,
        trustMode: 'full_trust',
      });
      assert.equal(turn2.detail.status, 'completed');
      assert.equal(turn2.detail.nativeSessionId, nativeId);
      const text2 = collectTextDeltas(getCanonicalEventsFromDetail(turn2.detail));
      assert.equal(
        text2.includes('OMEGA-42'),
        true,
        `Expected Turn 2 opencode text to recall OMEGA-42: ${text2}`,
      );
    });
  });

  describe('[T1][F19] pi CLI Driver (PiDriver)', () => {
    it('[T1][F19] F19-T1-01: runs pi --mode json --session <sandbox>/session.jsonl --model and declares static capabilities', async () => {
      let tracePath = '';
      await withPreparedDaemon(
        'f19-pi-happy',
        (world) => {
          tracePath = path.join(world.rootDir, 'pi-trace.jsonl');
          const teePi = writeTeeWrapperStub(world, {
            name: 'tee-pi-happy',
            targetBin: FAKE_BINS.pi,
            tracePath,
          });
          return { binOverrides: { pi: teePi } };
        },
        async (daemon, world) => {
          const docRes = await daemon.http.getDoctor();
          assert.equal(docRes.status, 200);
          const piStatus = docRes.json.adapters.find((a) => a.adapterId === 'pi');
          assert.ok(piStatus);
          assert.deepEqual(piStatus.capabilities, {
            interactiveApproval: false,
            mcpStreamableHttp: false,
            mcpStdio: false,
            persistentProcess: false,
          });

          const repo = world.createGitRepo({ label: 'f19-happy-repo' });
          const sessionId = 'sess-f19-happy';
          const { detail } = await startAndWaitForDriverRun(daemon, {
            adapterId: 'pi',
            sessionId,
            prompt: '[scenario:happy-chat] Hello Pi',
            model: 'fixture/deepseek-v3',
            cwd: repo.repoDir,
          });
          assert.equal(detail.status, 'completed');
          assert.ok(
            typeof detail.nativeSessionId === 'string' && detail.nativeSessionId.length > 0,
          );

          const spawns = readTraceRecords(tracePath).filter(
            (r) => r.kind === 'spawn' && r.argv.includes('--mode'),
          );
          assert.ok(spawns.length >= 1);
          const argv = spawns[spawns.length - 1].argv;
          assert.equal(argv[argv.indexOf('--mode') + 1], 'json');
          const sessArg = argv[argv.indexOf('--session') + 1];
          assert.ok(
            sessArg &&
              sessArg.startsWith(path.join(daemon.stateDir, 'sessions', sessionId)) &&
              sessArg.endsWith('.jsonl'),
            `Expected --session inside sandbox *.jsonl, got ${sessArg}`,
          );
          assert.equal(argv[argv.indexOf('--model') + 1], 'fixture/deepseek-v3');

          const types = getCanonicalEventsFromDetail(detail).map((e) => e.type);
          assert.ok(types.includes('turn_started'));
          assert.ok(types.includes('thinking_delta'));
          assert.ok(types.includes('text_delta'));
          assert.ok(types.includes('usage_updated'));
          assert.ok(types.includes('turn_completed'));
        },
      );
    });

    it('[T1][F19] F19-T1-02: normalizes pi tool execution lifecycle with exact RawLogPointer slices ([scenario:happy-tools])', async () => {
      const { daemon, world } = suiteCtl;
      const repo = world.createGitRepo({ label: 'f19-tools' });

      const { detail } = await startAndWaitForDriverRun(daemon, {
        adapterId: 'pi',
        prompt: '[scenario:happy-tools] pi tools',
        cwd: repo.repoDir,
        allowPaths: ['allowed'],
      });

      assert.equal(detail.status, 'completed');
      assertMode(detail.logPath, 0o600, 'pi agent.jsonl');
      const events = getCanonicalEventsFromDetail(detail);
      const started = events.filter((e) => e.type === 'tool_call_started');
      const finished = events.filter((e) => e.type === 'tool_call_finished');
      assert.ok(started.length >= 1);
      assert.ok(finished.length >= 1);
      assert.equal(
        finished.every((e) => e.isError === false),
        true,
      );
      for (const ev of [...started, ...finished]) {
        assertRawLogPointerSlice(ev.rawPointer, `F19-T1-02 ${ev.type}`);
      }
    });

    it('[T1][F19] F19-T1-03: isolates PI_CODING_AGENT_DIR, symlinks ~/.pi/agent/{auth,models}.json & sandbox session.jsonl with clean repo', async () => {
      let tracePath = '';
      await withPreparedDaemon(
        'f19-sandbox',
        (world) => {
          world.seedCliAuth({
            piAuth: { token: 'pi-secret' },
            piModels: { providers: { fixture: { models: [{ id: 'm1' }] } } },
          });
          tracePath = path.join(world.rootDir, 'pi-env-trace.jsonl');
          const teePi = writeTeeWrapperStub(world, {
            name: 'tee-pi-env',
            targetBin: FAKE_BINS.pi,
            tracePath,
          });
          return {
            binOverrides: { pi: teePi },
            env: { DAEMON_TOKEN: 'leaked-pi-daemon-token' },
          };
        },
        async (daemon, world) => {
          const repo = world.createGitRepo({ label: 'f19-sandbox-repo' });
          const { skillDir } = createSkillFixture(path.join(world.rootDir, 'skills'), 'pi-skill');
          const sessionId = 'sess-f19-sandbox';

          const { detail } = await startAndWaitForDriverRun(daemon, {
            adapterId: 'pi',
            sessionId,
            prompt: '[scenario:happy-chat] pi sandbox isolation',
            cwd: repo.repoDir,
            readOnly: true,
            systemPrompt: 'Reviewer',
            skillPaths: [skillDir],
          });
          assert.equal(detail.status, 'completed');

          const sandboxDir = path.join(daemon.stateDir, 'sessions', sessionId);
          assertMode(sandboxDir, 0o700, 'pi session sandbox');

          const spawns = readTraceRecords(tracePath).filter(
            (r) => r.kind === 'spawn' && r.argv.includes('--mode'),
          );
          assert.ok(spawns.length >= 1);
          const rec = spawns[spawns.length - 1];
          const piAgentDir = rec.env.PI_CODING_AGENT_DIR;
          assert.ok(
            piAgentDir &&
              (piAgentDir === sandboxDir || piAgentDir.startsWith(`${sandboxDir}${path.sep}`)),
            `Expected PI_CODING_AGENT_DIR inside ${sandboxDir}, got ${piAgentDir}`,
          );
          assert.equal(rec.env.DAEMON_TOKEN, undefined);

          const walked = walkSandboxEntries(daemon.stateDir, sessionId);
          assertSandboxAuthMounted(
            walked,
            path.join(world.fakeHome, '.pi/agent/auth.json'),
            'auth.json',
            'PI_CODING_AGENT_DIR/auth.json',
          );
          assertSandboxAuthMounted(
            walked,
            path.join(world.fakeHome, '.pi/agent/models.json'),
            'models.json',
            'PI_CODING_AGENT_DIR/models.json',
          );
          assert.ok(
            walked.files.some((f) => f.name.endsWith('.jsonl')),
            `Expected session .jsonl inside ${sandboxDir}`,
          );
          repo.assertZeroGitPollution('F19-T1-03 pi sandbox');
        },
      );
    });

    it('[T1][F19] F19-T1-04: enforces --tools read,grep,find,ls for readOnly: true and --no-tools for workspaceBound: false', async () => {
      let tracePath = '';
      await withPreparedDaemon(
        'f19-tool-flags',
        (world) => {
          tracePath = path.join(world.rootDir, 'pi-flags-trace.jsonl');
          const teePi = writeTeeWrapperStub(world, {
            name: 'tee-pi-flags',
            targetBin: FAKE_BINS.pi,
            tracePath,
          });
          return { binOverrides: { pi: teePi } };
        },
        async (daemon, world) => {
          const repo = world.createGitRepo({ label: 'f19-flags-repo' });

          const roRun = await startAndWaitForDriverRun(daemon, {
            adapterId: 'pi',
            prompt: '[scenario:happy-chat] readonly tools',
            cwd: repo.repoDir,
            readOnly: true,
            workspaceBound: true,
          });
          assert.equal(roRun.detail.status, 'completed');

          const noWsRun = await startAndWaitForDriverRun(daemon, {
            adapterId: 'pi',
            prompt: '[scenario:happy-chat] repo-less no tools',
            workspaceBound: false,
          });
          assert.equal(noWsRun.detail.status, 'completed');

          const spawns = readTraceRecords(tracePath).filter(
            (r) => r.kind === 'spawn' && r.argv.includes('--mode'),
          );
          assert.equal(spawns.length, 2, `Expected 2 pi run spawns, got ${spawns.length}`);

          const roArgv = spawns[0].argv;
          const toolsIdx = roArgv.indexOf('--tools');
          assert.ok(
            toolsIdx >= 0,
            `Expected --tools in readOnly pi argv: ${JSON.stringify(roArgv)}`,
          );
          const toolsList = (roArgv[toolsIdx + 1] || '')
            .split(',')
            .map((s) => s.trim())
            .sort();
          assert.deepEqual(toolsList, ['find', 'grep', 'ls', 'read']);

          const noWsSpawn = spawns[1];
          assert.ok(
            noWsSpawn.argv.includes('--no-tools'),
            `Expected --no-tools for workspaceBound: false, got: ${JSON.stringify(noWsSpawn.argv)}`,
          );
          assert.notEqual(noWsSpawn.cwd, repo.repoDir);
          assert.equal(noWsSpawn.cwd.startsWith(path.join(daemon.stateDir, 'sessions')), true);
        },
      );
    });

    it('[T1][F19] F19-T1-05: persists multi-turn context via shared sandbox --session jsonl ([scenario:resume-memory])', async () => {
      let tracePath = '';
      await withPreparedDaemon(
        'f19-resume',
        (world) => {
          tracePath = path.join(world.rootDir, 'pi-resume-trace.jsonl');
          const teePi = writeTeeWrapperStub(world, {
            name: 'tee-pi-resume',
            targetBin: FAKE_BINS.pi,
            tracePath,
          });
          return { binOverrides: { pi: teePi } };
        },
        async (daemon, world) => {
          const repo = world.createGitRepo({ label: 'f19-resume-repo' });
          const sessionId = 'sess-pi-mem';

          const turn1 = await startAndWaitForDriverRun(daemon, {
            adapterId: 'pi',
            sessionId,
            prompt: '[scenario:resume-memory] marker=SIGMA-99',
            cwd: repo.repoDir,
          });
          assert.equal(turn1.detail.status, 'completed');
          const nativeId = turn1.detail.nativeSessionId;
          assert.ok(nativeId);

          const turn2 = await startAndWaitForDriverRun(daemon, {
            adapterId: 'pi',
            sessionId,
            resumeNativeSessionId: nativeId,
            prompt: '[scenario:resume-memory] recall marker',
            cwd: repo.repoDir,
          });
          assert.equal(turn2.detail.status, 'completed');
          assert.equal(turn2.detail.nativeSessionId, nativeId);

          const spawns = readTraceRecords(tracePath).filter(
            (r) => r.kind === 'spawn' && r.argv.includes('--session'),
          );
          assert.equal(spawns.length, 2);
          const sess1 = spawns[0].argv[spawns[0].argv.indexOf('--session') + 1];
          const sess2 = spawns[1].argv[spawns[1].argv.indexOf('--session') + 1];
          assert.equal(sess1, sess2);
          assert.equal(sess1.startsWith(path.join(daemon.stateDir, 'sessions', sessionId)), true);

          const text2 = collectTextDeltas(getCanonicalEventsFromDetail(turn2.detail));
          assert.equal(
            text2.includes('SIGMA-99'),
            true,
            `Expected Turn 2 pi text to recall SIGMA-99: ${text2}`,
          );
        },
      );
    });

    it('[T1][F19] F19-T1-06: passes post-turn Git diff allow_paths verification for in-scope edits & creations', async () => {
      await withPreparedDaemon(
        'f19-allow-pass',
        (world) => {
          const piStub = world.writeCliStub('pi-inscope', buildInScopePiStub());
          return { binOverrides: { pi: piStub } };
        },
        async (daemon, world) => {
          const repo = world.createGitRepo({ label: 'f19-allow-repo' });
          const { detail } = await startAndWaitForDriverRun(daemon, {
            adapterId: 'pi',
            prompt: 'modify allowed/a.txt and create allowed/nested/new.ts',
            cwd: repo.repoDir,
            allowPaths: ['allowed'],
            trustMode: 'sandbox_smart',
          });

          assert.equal(detail.status, 'completed');
          assert.equal(detail.error, null);
          assert.ok(getCanonicalEventsFromDetail(detail).some((e) => e.type === 'turn_completed'));
          assert.deepEqual(repo.diffNameOnlyFromBaseline(), [
            'allowed/a.txt',
            'allowed/nested/new.ts',
          ]);
        },
      );
    });
  });

  describe('[T1][F20] Doctor Scanner, Codex Quota & Daemon Driver API Wiring', () => {
    it('[T1][F20] F20-T1-01: runs startup GET /api/doctor & POST /api/doctor/scan honoring AGENT_DELEGATE_*_BIN without leaking secrets', async () => {
      await withPreparedDaemon(
        'f20-doctor-scan',
        (world) => {
          world.seedCliAuth({
            claude: { claudeAiOauth: { accessToken: 'SUPER_SECRET_KEY_VALUE_999' } },
            codex: { access_token: 'SUPER_SECRET_KEY_VALUE_999' },
            opencode: { anthropic: { key: 'SUPER_SECRET_KEY_VALUE_999' } },
            piAuth: { anthropic: { key: 'SUPER_SECRET_KEY_VALUE_999' } },
            piModels: { providers: { fixture: { models: [{ id: 'deepseek-v3' }] } } },
            antigravity: { token: 'SUPER_SECRET_KEY_VALUE_999' },
          });
          return {};
        },
        async (daemon) => {
          const initial = await daemon.http.getDoctor();
          assert.equal(initial.status, 200);
          assert.equal(
            initial.text.includes('SUPER_SECRET_KEY_VALUE_999'),
            false,
            'Doctor leaked secret token!',
          );

          const scanned = await daemon.http.scanDoctor({ body: { includeQuota: false } });
          assert.equal(scanned.status, 200);
          assert.equal(
            scanned.text.includes('SUPER_SECRET_KEY_VALUE_999'),
            false,
            'Doctor scan leaked secret token!',
          );

          for (const report of [initial.json, scanned.json]) {
            assert.equal(report.ok, true);
            assert.equal(report.sqliteWal, true);
            assert.equal(report.stateDir, daemon.stateDir);
            assert.equal(report.git.installed, true);
            assert.equal(report.adapters.length, 5);
            const byId = Object.fromEntries(report.adapters.map((a) => [a.adapterId, a]));
            assert.equal(byId['claude-code'].executablePath, FAKE_BINS.claude);
            assert.equal(byId.codex.executablePath, FAKE_BINS.codex);
            assert.equal(byId.opencode.executablePath, FAKE_BINS.opencode);
            assert.equal(byId.pi.executablePath, FAKE_BINS.pi);
            assert.equal(byId.antigravity.executablePath, FAKE_BINS.agy);
            for (const entry of report.adapters) {
              assert.equal(entry.installed, true);
              assert.ok(typeof entry.version === 'string' && entry.version.length > 0);
              assert.equal(entry.authStatus, 'authenticated');
            }
            assert.ok(byId.pi.availableModels.length >= 1, 'Expected pi availableModels >= 1');
          }

          assert.ok(Date.parse(scanned.json.scannedAt) >= Date.parse(initial.json.scannedAt));
          validatePayloadsWithShared([
            { label: 'GET /api/doctor', schemaNames: ['DoctorReport'], value: initial.json },
            { label: 'POST /api/doctor/scan', schemaNames: ['DoctorReport'], value: scanned.json },
          ]);
        },
      );
    });

    it('[T1][F20] F20-T1-02: evaluates CodexQuotaClient admission thresholds (20%, 72%, 72% <30m boost, 97% blocked) and reaps probe children', async () => {
      let stateFile = '';
      let pidLog = '';
      await withPreparedDaemon(
        'f20-codex-quota',
        (world) => {
          world.seedCliAuth({ codex: { access_token: 'quota-jwt' } });
          stateFile = path.join(world.rootDir, 'quota-state.json');
          pidLog = path.join(world.rootDir, 'quota-pids.log');
          fs.writeFileSync(
            stateFile,
            JSON.stringify({
              usedPercent: 20,
              resetsAtUnixSec: Math.floor((Date.now() + 4 * 3600_000) / 1000),
            }),
          );
          const quotaStub = world.writeCliStub(
            'codex-quota-stub',
            buildCodexQuotaStub(stateFile, pidLog),
          );
          return { binOverrides: { codex: quotaStub } };
        },
        async (daemon) => {
          const cases = [
            {
              usedPercent: 20,
              offsetMs: 4 * 3600_000,
              expectedParallel: 4,
              expectedBlocked: false,
            },
            {
              usedPercent: 72,
              offsetMs: 4 * 3600_000,
              expectedParallel: 2,
              expectedBlocked: false,
            },
            { usedPercent: 72, offsetMs: 10 * 60_000, expectedParallel: 3, expectedBlocked: false },
            { usedPercent: 97, offsetMs: 4 * 3600_000, expectedParallel: 0, expectedBlocked: true },
          ];

          for (const tc of cases) {
            fs.writeFileSync(
              stateFile,
              JSON.stringify({
                usedPercent: tc.usedPercent,
                resetsAtUnixSec: Math.floor((Date.now() + tc.offsetMs) / 1000),
              }),
            );
            const res = await daemon.http.scanDoctor({
              body: { includeQuota: true, timeoutMs: 5000 },
            });
            assert.equal(res.status, 200);
            const codex = res.json.adapters.find((a) => a.adapterId === 'codex');
            assert.ok(
              codex?.quota,
              `Expected codex.quota for ${tc.usedPercent}%: ${JSON.stringify(codex)}`,
            );
            assert.equal(codex.quota.primary?.usedPercent, tc.usedPercent);
            assert.equal(codex.quota.recommendedMaxParallel, tc.expectedParallel);
            assert.equal(codex.quota.blocked, tc.expectedBlocked);
            if (tc.expectedBlocked) {
              assert.match(String(codex.quota.blockedReason || ''), /97%/);
            }
            validatePayloadsWithShared([
              {
                label: `QuotaSnapshot ${tc.usedPercent}%`,
                schemaNames: ['QuotaSnapshot'],
                value: codex.quota,
              },
            ]);
          }

          if (fs.existsSync(pidLog)) {
            const probePids = fs
              .readFileSync(pidLog, 'utf8')
              .split('\n')
              .map((s) => Number(s.trim()))
              .filter((n) => Number.isInteger(n) && n > 1);
            assert.ok(
              probePids.length >= 4,
              `Expected >= 4 probe invocations, got ${probePids.length}`,
            );
            for (const p of probePids) {
              await eventually(() => isProcessFullyReaped(p), {
                timeoutMs: 3000,
                message: `Codex quota probe child PID ${p} leaked after doctor scan`,
              });
            }
          }
        },
      );
    });

    it('[T1][F20] F20-T1-03: wires full Driver REST lifecycle (202 POST, 200 GET detail, SQLite process_runs & /api/events correlation)', async () => {
      const { daemon, world } = suiteCtl;
      const repo = world.createGitRepo({ label: 'f20-rest' });
      const seqBefore = await daemon.latestSeqId();

      const { start, detail, runId } = await startAndWaitForDriverRun(daemon, {
        adapterId: 'claude-code',
        prompt: '[scenario:happy-chat] rest correlation',
        cwd: repo.repoDir,
        workspaceId: 'ws-test',
        channelId: 'ch-test',
        trustMode: 'full_trust',
      });

      assert.equal(start.res.status, 202);
      assert.equal(detail.status, 'completed');
      assert.ok(typeof detail.nativeSessionId === 'string' && detail.nativeSessionId.length > 0);
      assert.ok(typeof detail.processRunId === 'string' && detail.processRunId.length > 0);
      assert.ok(detail.logPath && detail.stderrPath);
      assertMode(detail.logPath, 0o600, 'F20-T1-03 logPath');
      assertMode(detail.stderrPath, 0o600, 'F20-T1-03 stderrPath');
      assert.ok(detail.events.length >= 2);
      assert.ok(Date.parse(detail.startedAt) <= Date.parse(detail.finishedAt));
      assert.equal(detail.error, null);

      const procRow = withOpenDb(daemon, (db) => getProcessRun(db, detail.processRunId));
      assert.ok(procRow, 'Expected process_runs row matching detail.processRunId');

      const { envelopes } = await getRunEnvelopesFromApi(daemon, { afterSeq: seqBefore, runId });
      assert.ok(envelopes.length >= 2);
      assert.ok(
        envelopes.every(
          (e) => e.run_id === runId && e.workspace_id === 'ws-test' && e.channel_id === 'ch-test',
        ),
        `Expected workspace_id/channel_id/run_id correlation on /api/events: ${JSON.stringify(envelopes[0])}`,
      );

      validatePayloadsWithShared([
        {
          label: 'CreateDriverRunResponse',
          schemaNames: ['CreateDriverRunResponse'],
          value: start.json,
        },
        {
          label: 'DriverRunDetailResponse',
          schemaNames: ['DriverRunDetailResponse'],
          value: detail,
        },
      ]);
    });

    it('[T1][F20] F20-T1-04: wires full Permission & Abort REST lifecycle (GET /api/permissions, POST resolve, POST abort)', async () => {
      const { daemon, world } = suiteCtl;
      const repo = world.createGitRepo({ label: 'f20-perm-abort' });

      const permRun = await startDriverRunChecked(daemon, {
        adapterId: 'codex',
        prompt: '[scenario:permission-hang] rest perm',
        cwd: repo.repoDir,
        trustMode: 'strict',
        allowPaths: ['allowed'],
      });
      const { request } = await waitForPendingPermission(daemon, { runId: permRun.runId });
      assert.equal(request.status, 'pending');

      const resolveRes = await daemon.http.resolvePermission(request.requestId, {
        decision: 'allow_session',
        reason: 'Trusted',
      });
      assert.equal(resolveRes.status, 200);
      assert.equal(resolveRes.json.requestId, request.requestId);
      assert.equal(resolveRes.json.decision, 'allow_session');
      assert.equal(resolveRes.json.status, 'approved');

      const approvedList = await daemon.http.listPermissions({
        status: 'approved',
        runId: permRun.runId,
      });
      assert.equal(approvedList.status, 200);
      const approvedItem = approvedList.json.requests.find(
        (r) => r.requestId === request.requestId,
      );
      assert.ok(approvedItem);
      assert.equal(approvedItem.decision, 'allow_session');
      assert.ok(approvedItem.resolvedAt);

      const permDetail = await waitForRunTerminal(daemon, permRun.runId);
      assert.equal(permDetail.status, 'completed');

      const hangRun = await startDriverRunChecked(daemon, {
        adapterId: 'pi',
        prompt: '[scenario:hang] abort me',
        cwd: repo.repoDir,
      });
      await waitForRunStatus(daemon, hangRun.runId, ['running', 'starting']);
      const abortRes = await daemon.http.abortDriverRun(hangRun.runId);
      assert.equal(abortRes.status, 200);
      assert.equal(abortRes.json.runId, hangRun.runId);
      assert.equal(abortRes.json.aborted, true);
      const hangDetail = await waitForRunTerminal(daemon, hangRun.runId);
      assert.ok(['aborted', 'stopped', 'failed'].includes(hangDetail.status));
    });

    it('[T1][F20] F20-T1-05: executes thin CLI M5 subcommands (doctor, run --wait/--resume, approve, abort) with clean stderr', async () => {
      const { daemon, world } = suiteCtl;
      const repo = world.createGitRepo({ label: 'f20-cli-m5' });

      const docCli = await daemon.runCli(['doctor', '--refresh', '--json']);
      assertCleanCliResult(docCli, { expectedExit: 0 });
      assert.equal(Array.isArray(docCli.json?.adapters), true);

      const turn1Cli = await daemon.runCli([
        'run',
        '--adapter',
        'pi',
        '--session-id',
        'sess-f20-cli-pi',
        '--prompt',
        '[scenario:resume-memory] CLI_MEM_101',
        '--cwd',
        repo.repoDir,
        '--wait',
        '--json',
      ]);
      assertCleanCliResult(turn1Cli, { expectedExit: 0 });
      assert.equal(turn1Cli.json?.status, 'completed');
      assert.ok(turn1Cli.json?.nativeSessionId);

      const turn2Cli = await daemon.runCli([
        'run',
        '--adapter',
        'pi',
        '--session-id',
        'sess-f20-cli-pi',
        '--resume',
        turn1Cli.json.nativeSessionId,
        '--prompt',
        '[scenario:resume-memory] recall',
        '--cwd',
        repo.repoDir,
        '--wait',
        '--json',
      ]);
      assertCleanCliResult(turn2Cli, { expectedExit: 0 });
      assert.equal(turn2Cli.json?.status, 'completed');

      const permStart = await startDriverRunChecked(daemon, {
        adapterId: 'claude-code',
        prompt: '[scenario:permission-hang] cli approve',
        cwd: repo.repoDir,
        trustMode: 'strict',
        allowPaths: ['allowed'],
      });
      const { request } = await waitForPendingPermission(daemon, { runId: permStart.runId });
      const approveCli = await daemon.runCli([
        'approve',
        request.requestId,
        '--decision',
        'allow_once',
        '--json',
      ]);
      assertCleanCliResult(approveCli, { expectedExit: 0 });
      assert.equal(approveCli.json?.decision, 'allow_once');
      assert.equal((await waitForRunTerminal(daemon, permStart.runId)).status, 'completed');

      const hangStart = await startDriverRunChecked(daemon, {
        adapterId: 'pi',
        prompt: '[scenario:hang] cli abort',
        cwd: repo.repoDir,
      });
      await waitForRunStatus(daemon, hangStart.runId, ['running', 'starting']);
      const abortCli = await daemon.runCli(['abort', hangStart.runId, '--json']);
      assertCleanCliResult(abortCli, { expectedExit: 0 });
      assert.equal(abortCli.json?.aborted, true);
      await waitForRunTerminal(daemon, hangStart.runId);
    });

    it('[T1][F20] F20-T1-06: exposes approve_tool over session-scoped /mcp while hiding all 6 Planner-only DAG tools', async () => {
      const { daemon, world } = suiteCtl;
      const repo = world.createGitRepo({ label: 'f20-mcp-tools' });
      const sessionId = 'sess-f20-mcp-list';

      const { runId } = await startDriverRunChecked(daemon, {
        adapterId: 'claude-code',
        sessionId,
        prompt: '[scenario:hang] keep session active for mcp inspection',
        cwd: repo.repoDir,
        trustMode: 'sandbox_smart',
        allowPaths: ['allowed'],
      });

      try {
        await waitForRunStatus(daemon, runId, ['running', 'starting']);
        const mcpCfg = await eventually(
          () =>
            findSandboxMcpConfig(daemon.stateDir, sessionId, {
              verifyMode: true,
              allowMissing: true,
            }),
          { timeoutMs: 6000, message: 'Expected sandbox 0600 MCP config while session is active' },
        );
        assertNoGroupOrWorldBits(mcpCfg.configPath, 'F20-T1-06 MCP config');

        const listed = await callMcpJsonRpc(daemon, mcpCfg.sessionMcpToken, {
          method: 'tools/list',
          params: {},
          initFirst: true,
        });
        assert.equal(
          listed.res.status,
          200,
          `POST /mcp tools/list failed: ${listed.res.status} ${listed.res.text}`,
        );
        const toolNames = extractMcpToolNames(listed.json);
        assert.ok(
          toolNames.includes('approve_tool'),
          `Expected approve_tool in /mcp tools/list, got: ${JSON.stringify(toolNames)}`,
        );
        for (const plannerTool of PLANNER_ONLY_MCP_TOOLS) {
          assert.equal(
            toolNames.includes(plannerTool),
            false,
            `Executor session /mcp must NOT expose Planner tool ${plannerTool}`,
          );
        }
      } finally {
        await daemon.http.abortDriverRun(runId);
        await waitForRunTerminal(daemon, runId);
      }
    });
  });
});
