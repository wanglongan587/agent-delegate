import { after, before, describe, it } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';

import {
  FAKE_BINS,
  assertCleanCliResult,
  assertMode,
  assertRawLogPointerSlice,
  assertSandboxAuthMounted,
  collectTextDeltas,
  connectBrowserWs,
  createSkillFixture,
  createSuiteDaemon,
  extractCanonicalEvent,
  getCanonicalEventsFromDetail,
  getProcessRun,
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

describe('[T1] Claude Code & Codex CLI Drivers (F16-F17)', () => {
  const suiteCtl = createSuiteDaemon({ label: 't1-f16-f17' });

  before(async () => {
    await suiteCtl.start();
  });

  after(async () => {
    await suiteCtl.stop();
  });

  describe('[T1][F16] claude-code CLI Driver (ClaudeCodeDriver)', () => {
    it('[T1][F16] F16-T1-01: spawns claude stream-json with strict sandbox flags and normalizes full CanonicalAgentEvent lifecycle', async () => {
      const { daemon, world } = suiteCtl;
      const repo = world.createGitRepo({ label: 'f16-lifecycle' });
      const seqBefore = await daemon.latestSeqId();
      const { ws } = await connectBrowserWs(daemon, { afterSeq: seqBefore });

      try {
        const { runId, detail } = await startAndWaitForDriverRun(daemon, {
          adapterId: 'claude-code',
          prompt: '[scenario:happy-tools] implement feature',
          systemPrompt: 'Senior TS Engineer',
          cwd: repo.repoDir,
          trustMode: 'sandbox_smart',
          allowPaths: ['allowed'],
        });

        assert.equal(detail.status, 'completed');
        assert.ok(detail.processRunId);

        const procRow = withOpenDb(daemon, (db) => getProcessRun(db, detail.processRunId));
        assert.ok(procRow, 'Expected process_runs row for Claude run');
        const argv = JSON.parse(procRow.command_json);
        assert.ok(argv.includes('-p'), `Expected -p in claude argv: ${JSON.stringify(argv)}`);
        assert.ok(argv.includes('--input-format') && argv.includes('stream-json'));
        assert.ok(argv.includes('--output-format') && argv.includes('stream-json'));
        assert.ok(argv.includes('--verbose'));
        assert.ok(argv.includes('--append-system-prompt'));
        assert.ok(argv.includes('--mcp-config'));
        assert.ok(argv.includes('--strict-mcp-config'));

        const events = getCanonicalEventsFromDetail(detail);
        const types = events.map((e) => e.type);
        const turnStarted = events.find((e) => e.type === 'turn_started');
        assert.ok(turnStarted);
        assert.equal(turnStarted.adapterId, 'claude-code');
        assert.ok(types.includes('thinking_delta'));
        assert.ok(types.includes('tool_call_started'));
        assert.ok(types.includes('tool_call_finished'));
        assert.ok(types.includes('text_delta'));
        const usageEv = events.find((e) => e.type === 'usage_updated');
        assert.ok(usageEv && usageEv.inputTokens >= 0 && usageEv.outputTokens >= 0);
        const completedEv = events.find((e) => e.type === 'turn_completed');
        assert.ok(
          completedEv &&
            typeof completedEv.nativeSessionId === 'string' &&
            completedEv.nativeSessionId.length > 0,
        );
        assert.ok(types.indexOf('turn_started') < types.indexOf('turn_completed'));

        for (const ev of events) {
          if (ev.type === 'tool_call_started' || ev.type === 'tool_call_finished') {
            assertRawLogPointerSlice(ev.rawPointer, `F16-T1-01 ${ev.type}`);
          }
        }

        validatePayloadsWithShared(
          events.map((ev, idx) => ({
            label: `F16-T1-01 canonical[${idx}]`,
            schemaNames: ['CanonicalAgentEvent'],
            value: ev,
          })),
        );

        const wsDone = await ws.waitForFrame((f) => {
          if (f?.type !== 'event') return false;
          const ex = extractCanonicalEvent(f.event);
          return ex?.runId === runId && ex?.canonicalType === 'turn_completed';
        }, 5_000);
        assert.ok(wsDone);
      } finally {
        await ws.close(1000, 'done');
      }
    });

    it('[T1][F16] F16-T1-02: resumes native Claude session via --resume <nativeSessionId> across multi-turn conversations', async () => {
      const { daemon, world } = suiteCtl;
      const repo = world.createGitRepo({ label: 'f16-resume' });
      const sessionId = 'sess-claude-multi';

      const turn1 = await startAndWaitForDriverRun(daemon, {
        adapterId: 'claude-code',
        sessionId,
        prompt: '[scenario:resume-memory] CLAUDE_MEM_42',
        cwd: repo.repoDir,
        trustMode: 'full_trust',
      });
      assert.equal(turn1.detail.status, 'completed');
      const nativeId = turn1.detail.nativeSessionId;
      assert.ok(typeof nativeId === 'string' && nativeId.length > 0);

      const turn2 = await startAndWaitForDriverRun(daemon, {
        adapterId: 'claude-code',
        sessionId,
        resumeNativeSessionId: nativeId,
        prompt: '[scenario:resume-memory] verify',
        cwd: repo.repoDir,
        trustMode: 'full_trust',
      });
      assert.equal(turn2.detail.status, 'completed');
      assert.equal(turn2.detail.nativeSessionId, nativeId);

      const reusedWarmProcess = turn2.detail.processRunId === turn1.detail.processRunId;
      if (!reusedWarmProcess) {
        const proc2 = withOpenDb(daemon, (db) => getProcessRun(db, turn2.detail.processRunId));
        const argv2 = JSON.parse(proc2.command_json);
        const resumeIdx = argv2.indexOf('--resume');
        assert.ok(resumeIdx >= 0, `Expected --resume in Turn 2 argv: ${JSON.stringify(argv2)}`);
        assert.equal(argv2[resumeIdx + 1], nativeId);
      }

      const text2 = collectTextDeltas(getCanonicalEventsFromDetail(turn2.detail));
      assert.equal(
        text2.includes('CLAUDE_MEM_42'),
        true,
        `Expected CLAUDE_MEM_42 in Turn 2 text: ${text2}`,
      );
      repo.assertZeroGitPollution('F16-T1-02 Claude resume');
    });

    it('[T1][F16] F16-T1-03: suspends via --permission-prompt-tool -> /mcp -> /ws permission_requested and resumes on allow_once', async () => {
      const { daemon, world } = suiteCtl;
      const repo = world.createGitRepo({ label: 'f16-perm' });
      const seqBefore = await daemon.latestSeqId();
      const { ws } = await connectBrowserWs(daemon, { afterSeq: seqBefore });

      try {
        const { runId } = await startDriverRunChecked(daemon, {
          adapterId: 'claude-code',
          prompt: '[scenario:permission-hang] approve tool',
          cwd: repo.repoDir,
          trustMode: 'strict',
          allowPaths: ['allowed'],
        });

        const reqFrame = await ws.waitForFrame((f) => {
          if (f?.type !== 'event') return false;
          const ex = extractCanonicalEvent(f.event);
          return ex?.runId === runId && ex?.canonicalType === 'permission_requested';
        }, 10_000);
        const requestId = extractCanonicalEvent(reqFrame.json.event).event.requestId;
        assert.ok(requestId);

        const awaiting = await daemon.http.getDriverRun(runId);
        assert.equal(awaiting.status, 200);
        const procRow = withOpenDb(daemon, (db) => getProcessRun(db, awaiting.json.processRunId));
        const argv = JSON.parse(procRow.command_json);
        const pptIdx = argv.indexOf('--permission-prompt-tool');
        assert.ok(
          pptIdx >= 0,
          `Expected --permission-prompt-tool in argv: ${JSON.stringify(argv)}`,
        );
        assert.match(argv[pptIdx + 1], /approve_tool/);

        const resolveRes = await daemon.http.resolvePermission(requestId, {
          decision: 'allow_once',
        });
        assert.equal(resolveRes.status, 200);

        const resolvedFrame = await ws.waitForFrame((f) => {
          if (f?.type !== 'event') return false;
          const ex = extractCanonicalEvent(f.event);
          return ex?.runId === runId && ex?.canonicalType === 'permission_resolved';
        }, 8_000);
        assert.equal(extractCanonicalEvent(resolvedFrame.json.event).event.decision, 'allow_once');

        const detail = await waitForRunTerminal(daemon, runId);
        assert.equal(detail.status, 'completed');
      } finally {
        await ws.close(1000, 'done');
      }
    });

    it('[T1][F16] F16-T1-04: adapts --allowedTools and permission flags across readOnly, strict, sandbox_smart, and full_trust modes', async () => {
      const { daemon, world } = suiteCtl;
      const repo = world.createGitRepo({ label: 'f16-modes' });

      const readOnlyRun = await startAndWaitForDriverRun(daemon, {
        adapterId: 'claude-code',
        prompt: '[scenario:happy-chat] readonly mode',
        cwd: repo.repoDir,
        readOnly: true,
      });
      const strictRun = await startAndWaitForDriverRun(daemon, {
        adapterId: 'claude-code',
        prompt: '[scenario:happy-chat] strict mode',
        cwd: repo.repoDir,
        trustMode: 'strict',
      });
      const smartRun = await startAndWaitForDriverRun(daemon, {
        adapterId: 'claude-code',
        prompt: '[scenario:happy-chat] smart mode',
        cwd: repo.repoDir,
        trustMode: 'sandbox_smart',
      });
      const fullRun = await startAndWaitForDriverRun(daemon, {
        adapterId: 'claude-code',
        prompt: '[scenario:happy-chat] full trust mode',
        cwd: repo.repoDir,
        trustMode: 'full_trust',
      });

      assert.equal(readOnlyRun.detail.status, 'completed');
      assert.equal(strictRun.detail.status, 'completed');
      assert.equal(smartRun.detail.status, 'completed');
      assert.equal(fullRun.detail.status, 'completed');

      const getArgv = (detail) =>
        JSON.parse(withOpenDb(daemon, (db) => getProcessRun(db, detail.processRunId)).command_json);

      const roArgv = getArgv(readOnlyRun.detail);
      const strictArgv = getArgv(strictRun.detail);
      const smartArgv = getArgv(smartRun.detail);
      const fullArgv = getArgv(fullRun.detail);

      const collectAllowedTools = (argv) => {
        const vals = [];
        for (let i = 0; i < argv.length; i += 1) {
          if (argv[i] === '--allowedTools' && i + 1 < argv.length) {
            vals.push(argv[i + 1]);
          } else if (argv[i].startsWith('--allowedTools=')) {
            vals.push(argv[i].slice('--allowedTools='.length));
          }
        }
        return vals.join(',');
      };

      const roJoined = roArgv.join(' ');
      assert.match(roJoined, /Read|Grep|Glob/);
      const roAllowed = collectAllowedTools(roArgv);
      if (roAllowed) {
        assert.doesNotMatch(roAllowed, /\b(Edit|Write|Bash)\b/);
      }

      assert.ok(
        strictArgv.includes('--permission-prompt-tool'),
        `strict argv missing --permission-prompt-tool: ${strictArgv}`,
      );
      assert.ok(
        smartArgv.includes('--permission-prompt-tool'),
        `sandbox_smart argv missing --permission-prompt-tool: ${smartArgv}`,
      );
      const strictAllowed = collectAllowedTools(strictArgv);
      if (strictAllowed) {
        assert.doesNotMatch(strictAllowed, /\b(Edit|Write|Bash)\b/);
      }
      const smartAllowed = collectAllowedTools(smartArgv);
      assert.ok(
        smartAllowed.length > 0 && /\bRead\b/.test(smartAllowed),
        `sandbox_smart should pre-allow Read tools: ${JSON.stringify(smartArgv)}`,
      );

      const fullJoined = fullArgv.join(' ');
      assert.match(fullJoined, /bypassPermissions|dangerously-skip-permissions|--allowedTools/);
      repo.assertZeroGitPollution('F16-T1-04 trust modes');
    });

    it('[T1][F16] F16-T1-05: executes ClaudeCodeDriver end-to-end via thin CLI run --wait --json with zero stderr warnings', async () => {
      const { daemon, world } = suiteCtl;
      const repo = world.createGitRepo({ label: 'f16-cli' });

      const res = await daemon.runCli([
        'run',
        '--adapter',
        'claude-code',
        '--prompt',
        '[scenario:happy-chat] cli e2e',
        '--cwd',
        repo.repoDir,
        '--trust-mode',
        'full_trust',
        '--wait',
        '--json',
      ]);

      assertCleanCliResult(res, { expectedExit: 0 });
      assert.ok(res.json, `Expected JSON output from CLI run --wait --json: ${res.stdout}`);
      assert.equal(res.json.adapterId, 'claude-code');
      assert.equal(res.json.status, 'completed');
      assert.ok(typeof res.json.runId === 'string' && res.json.runId.length > 0);
      assert.ok(
        typeof res.json.nativeSessionId === 'string' && res.json.nativeSessionId.length > 0,
      );

      const detailRes = await daemon.http.getDriverRun(res.json.runId);
      assert.equal(detailRes.status, 200);
      assert.equal(detailRes.json.status, 'completed');
      assert.equal(detailRes.json.nativeSessionId, res.json.nativeSessionId);
    });

    it('[T1][F16] F16-T1-06: reports claude-code capabilities, version, and authentication status accurately in GET /api/doctor', async () => {
      await withPreparedDaemon(
        'f16-doctor',
        (world) => {
          world.seedCliAuth({
            claude: { claudeAiOauth: { accessToken: 'fake-oauth-token-16' } },
          });
          return {};
        },
        async (daemon) => {
          const docRes = await daemon.http.getDoctor();
          assert.equal(docRes.status, 200);
          const claude = docRes.json?.adapters?.find((a) => a.adapterId === 'claude-code');
          assert.ok(claude, `Missing claude-code entry in DoctorReport: ${docRes.text}`);
          assert.equal(claude.installed, true);
          assert.equal(claude.executablePath, FAKE_BINS.claude);
          assert.ok(typeof claude.version === 'string' && claude.version.length > 0);
          assert.equal(claude.authStatus, 'authenticated');
          assert.deepEqual(claude.capabilities, {
            interactiveApproval: true,
            mcpStreamableHttp: true,
            mcpStdio: true,
            persistentProcess: true,
          });
        },
      );
    });
  });

  describe('[T1][F17] codex CLI Driver (CodexDriver)', () => {
    it('[T1][F17] F17-T1-01: runs primary codex app-server JSON-RPC 2.0 streaming turn ([scenario:happy-chat])', async () => {
      let tracePath = '';
      await withPreparedDaemon(
        'f17-app-server',
        (world) => {
          tracePath = path.join(world.rootDir, 'codex-rpc-trace.jsonl');
          const teeCodex = writeTeeWrapperStub(world, {
            name: 'tee-codex-rpc',
            targetBin: FAKE_BINS.codex,
            tracePath,
            logJsonRpcMethods: true,
          });
          return { binOverrides: { codex: teeCodex } };
        },
        async (daemon, world) => {
          const repo = world.createGitRepo({ label: 'f17-happy' });
          const seqBefore = await daemon.latestSeqId();
          const { ws } = await connectBrowserWs(daemon, { afterSeq: seqBefore });

          try {
            const { runId, detail } = await startAndWaitForDriverRun(daemon, {
              adapterId: 'codex',
              prompt: '[scenario:happy-chat] Hello Codex',
              cwd: repo.repoDir,
              trustMode: 'full_trust',
            });

            assert.equal(detail.status, 'completed');
            assert.ok(
              typeof detail.nativeSessionId === 'string' && detail.nativeSessionId.length > 0,
            );

            const records = readTraceRecords(tracePath);
            const appServerSpawn = records.find(
              (r) => r.kind === 'spawn' && r.argv.includes('app-server'),
            );
            assert.ok(
              appServerSpawn,
              `Expected codex app-server spawn in trace: ${JSON.stringify(records)}`,
            );

            const rpcInMethods = records.filter((r) => r.kind === 'rpc_in').map((r) => r.method);
            assert.ok(
              rpcInMethods.includes('initialize'),
              `Expected initialize RPC: ${JSON.stringify(rpcInMethods)}`,
            );
            assert.ok(
              rpcInMethods.includes('initialized'),
              `Expected initialized notification: ${JSON.stringify(rpcInMethods)}`,
            );
            assert.ok(
              rpcInMethods.includes('thread/start'),
              `Expected thread/start RPC: ${JSON.stringify(rpcInMethods)}`,
            );
            assert.ok(
              rpcInMethods.includes('turn/start'),
              `Expected turn/start RPC: ${JSON.stringify(rpcInMethods)}`,
            );
            assert.ok(rpcInMethods.indexOf('initialize') < rpcInMethods.indexOf('thread/start'));
            assert.ok(rpcInMethods.indexOf('thread/start') < rpcInMethods.indexOf('turn/start'));

            const events = getCanonicalEventsFromDetail(detail);
            const types = events.map((e) => e.type);
            assert.equal(events.find((e) => e.type === 'turn_started')?.adapterId, 'codex');
            assert.ok(types.includes('thinking_delta'));
            assert.ok(types.includes('text_delta'));
            assert.ok(types.includes('usage_updated'));
            assert.ok(types.includes('turn_completed'));

            const procRow = withOpenDb(daemon, (db) => getProcessRun(db, detail.processRunId));
            assert.ok(procRow);
            assert.ok(
              ['running', 'completed', 'stopped'].includes(procRow.status),
              `Expected codex app-server process_runs.status in [running, completed, stopped], got ${procRow.status}`,
            );
            if (procRow.status === 'completed') {
              assert.equal(procRow.exit_code, 0);
            }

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

    it('[T1][F17] F17-T1-02: normalizes codex tool calls with exact RawLogPointer byte-offset slices ([scenario:happy-tools])', async () => {
      const { daemon, world } = suiteCtl;
      const repo = world.createGitRepo({ label: 'f17-tools' });

      const { detail } = await startAndWaitForDriverRun(daemon, {
        adapterId: 'codex',
        prompt: '[scenario:happy-tools] inspect and run tool',
        cwd: repo.repoDir,
        trustMode: 'full_trust',
      });

      assert.equal(detail.status, 'completed');
      assert.ok(detail.logPath);
      assertMode(detail.logPath, 0o600, 'codex agent.jsonl');

      const events = getCanonicalEventsFromDetail(detail);
      const started = events.filter((e) => e.type === 'tool_call_started');
      const finished = events.filter((e) => e.type === 'tool_call_finished');
      assert.ok(started.length >= 1, 'Expected >= 1 tool_call_started from codex');
      assert.ok(finished.length >= 1, 'Expected >= 1 tool_call_finished from codex');
      const validCats = new Set(['read', 'edit', 'bash', 'search', 'mcp', 'other']);
      for (const ev of [...started, ...finished]) {
        assert.equal(validCats.has(ev.category), true, `Invalid ToolCategory: ${ev.category}`);
        assertRawLogPointerSlice(ev.rawPointer, `F17-T1-02 ${ev.type} ${ev.toolCallId}`);
      }
      const startedIds = new Set(started.map((e) => e.toolCallId));
      assert.ok(
        finished.some((e) => startedIds.has(e.toolCallId)),
        'Expected matching toolCallId between start and finish',
      );
    });

    it('[T1][F17] F17-T1-03: isolates CODEX_HOME inside 0700 sandbox, symlinks ~/.codex/auth.json & SKILL.md, and preserves clean Git repo', async () => {
      let tracePath = '';
      await withPreparedDaemon(
        'f17-codex-home',
        (world) => {
          world.seedCliAuth({ codex: { access_token: 'tok-codex-test' } });
          tracePath = path.join(world.rootDir, 'codex-env-trace.jsonl');
          const teeCodex = writeTeeWrapperStub(world, {
            name: 'tee-codex-env',
            targetBin: FAKE_BINS.codex,
            tracePath,
          });
          return {
            binOverrides: { codex: teeCodex },
            env: { DAEMON_TOKEN: 'leaked-token-should-strip' },
          };
        },
        async (daemon, world) => {
          const repo = world.createGitRepo({ label: 'f17-sandbox-repo' });
          const { skillDir } = createSkillFixture(path.join(world.rootDir, 'skills'), 'skill-a');
          const sessionId = 'sess-f17-codex-home';
          const masterToken = daemon.readToken();

          const { detail } = await startAndWaitForDriverRun(daemon, {
            adapterId: 'codex',
            sessionId,
            prompt: '[scenario:happy-chat] verify CODEX_HOME',
            cwd: repo.repoDir,
            readOnly: true,
            systemPrompt: 'Persona X',
            skillPaths: [skillDir],
          });
          assert.equal(detail.status, 'completed');

          const sandboxDir = path.join(daemon.stateDir, 'sessions', sessionId);
          assertMode(sandboxDir, 0o700, 'codex session sandbox');

          const spawns = readTraceRecords(tracePath).filter(
            (r) => r.kind === 'spawn' && !r.argv.includes('--version'),
          );
          assert.ok(spawns.length >= 1);
          const childEnv = spawns[spawns.length - 1].env;
          const codexHome = childEnv.CODEX_HOME;
          assert.equal(typeof codexHome, 'string', 'Expected CODEX_HOME env var in codex child');
          assert.equal(
            codexHome === sandboxDir || codexHome.startsWith(`${sandboxDir}${path.sep}`),
            true,
            `CODEX_HOME (${codexHome}) must reside inside ${sandboxDir}`,
          );
          assert.equal(childEnv.DAEMON_TOKEN, undefined);
          for (const v of Object.values(childEnv)) {
            assert.equal(
              String(v).includes(masterToken),
              false,
              'Child env must not contain master daemon_token',
            );
          }

          const walked = walkSandboxEntries(daemon.stateDir, sessionId);
          assertSandboxAuthMounted(
            walked,
            path.join(world.fakeHome, '.codex/auth.json'),
            'auth.json',
            'CODEX_HOME/auth.json',
          );
          assert.ok(
            walked.files.some((f) => f.name === 'config.toml'),
            `Expected config.toml inside sandbox: ${JSON.stringify(walked.files.map((f) => f.relPath))}`,
          );
          assert.ok(
            walked.symlinks.some(
              (s) => s.realPath && s.realPath.startsWith(fs.realpathSync(skillDir)),
            ),
            `Expected SKILL.md symlink inside sandbox: ${JSON.stringify(walked.symlinks)}`,
          );
          repo.assertZeroGitPollution('F17-T1-03 CODEX_HOME isolation');
        },
      );
    });

    it('[T1][F17] F17-T1-04: falls back cleanly to codex exec [resume] --json when app-server is unsupported', async () => {
      let tracePath = '';
      await withPreparedDaemon(
        'f17-exec-fallback',
        (world) => {
          tracePath = path.join(world.rootDir, 'codex-fallback-trace.jsonl');
          const fallbackWrapper = writeTeeWrapperStub(world, {
            name: 'codex-no-app-server',
            targetBin: FAKE_BINS.codex,
            tracePath,
            rejectSubcommands: ['app-server'],
          });
          return { binOverrides: { codex: fallbackWrapper } };
        },
        async (daemon, world) => {
          const repo = world.createGitRepo({ label: 'f17-fallback' });
          const sessionId = 'sess-f17-fallback';

          const turn1 = await startAndWaitForDriverRun(daemon, {
            adapterId: 'codex',
            sessionId,
            prompt: '[scenario:happy-chat] fallback turn 1',
            cwd: repo.repoDir,
            trustMode: 'full_trust',
          });
          assert.equal(turn1.detail.status, 'completed');
          assert.ok(
            typeof turn1.detail.nativeSessionId === 'string' &&
              turn1.detail.nativeSessionId.length > 0,
          );
          assert.ok(
            getCanonicalEventsFromDetail(turn1.detail).some((e) => e.type === 'text_delta'),
          );

          const turn2 = await startAndWaitForDriverRun(daemon, {
            adapterId: 'codex',
            sessionId,
            resumeNativeSessionId: turn1.detail.nativeSessionId,
            prompt: '[scenario:happy-chat] fallback turn 2',
            cwd: repo.repoDir,
            trustMode: 'full_trust',
          });
          assert.equal(turn2.detail.status, 'completed');

          const spawns = readTraceRecords(tracePath).filter((r) => r.kind === 'spawn');
          const execSpawns = spawns.filter(
            (r) => r.argv.includes('exec') && r.argv.includes('--json'),
          );
          assert.ok(
            execSpawns.length >= 2,
            `Expected >= 2 codex exec --json spawns, got: ${JSON.stringify(spawns.map((s) => s.argv))}`,
          );
          assert.ok(
            execSpawns.some(
              (r) => r.argv.includes('resume') && r.argv.includes(turn1.detail.nativeSessionId),
            ),
            `Expected Turn 2 exec resume with ${turn1.detail.nativeSessionId}: ${JSON.stringify(execSpawns.map((s) => s.argv))}`,
          );
        },
      );
    });

    it('[T1][F17] F17-T1-05: handles interactive app-server approval callback suspension & allow_once resolution via PermissionBroker', async () => {
      const { daemon, world } = suiteCtl;
      const repo = world.createGitRepo({ label: 'f17-perm' });

      const { runId } = await startDriverRunChecked(daemon, {
        adapterId: 'codex',
        prompt: '[scenario:permission-hang] approve codex command',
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
      assert.equal(request.runId, runId);

      const resolveRes = await daemon.http.resolvePermission(request.requestId, {
        decision: 'allow_once',
        reason: 'Approved codex command',
      });
      assert.equal(resolveRes.status, 200);
      assert.equal(resolveRes.json.status, 'approved');
      assert.equal(resolveRes.json.decision, 'allow_once');

      const detail = await waitForRunTerminal(daemon, runId);
      assert.equal(detail.status, 'completed');
      const events = getCanonicalEventsFromDetail(detail);
      assert.ok(
        events.some((e) => e.type === 'permission_requested' && e.requestId === request.requestId),
      );
      assert.ok(
        events.some((e) => e.type === 'permission_resolved' && e.decision === 'allow_once'),
      );
    });

    it('[T1][F17] F17-T1-06: maintains multi-turn app-server session continuity via thread/resume ([scenario:resume-memory])', async () => {
      let tracePath = '';
      await withPreparedDaemon(
        'f17-resume-mem',
        (world) => {
          tracePath = path.join(world.rootDir, 'codex-resume-trace.jsonl');
          const teeCodex = writeTeeWrapperStub(world, {
            name: 'tee-codex-resume',
            targetBin: FAKE_BINS.codex,
            tracePath,
            logJsonRpcMethods: true,
          });
          return { binOverrides: { codex: teeCodex } };
        },
        async (daemon, world) => {
          const repo = world.createGitRepo({ label: 'f17-resume-repo' });
          const sessionId = 'sess-codex-mem';

          const turn1 = await startAndWaitForDriverRun(daemon, {
            adapterId: 'codex',
            sessionId,
            prompt: '[scenario:resume-memory] token=ALPHA-77',
            cwd: repo.repoDir,
            trustMode: 'full_trust',
          });
          assert.equal(turn1.detail.status, 'completed');
          const nativeId = turn1.detail.nativeSessionId;
          assert.ok(nativeId);

          const turn2 = await startAndWaitForDriverRun(daemon, {
            adapterId: 'codex',
            sessionId,
            resumeNativeSessionId: nativeId,
            prompt: '[scenario:resume-memory] recall token',
            cwd: repo.repoDir,
            trustMode: 'full_trust',
          });
          assert.equal(turn2.detail.status, 'completed');
          assert.equal(turn2.detail.nativeSessionId, nativeId);

          const text2 = collectTextDeltas(getCanonicalEventsFromDetail(turn2.detail));
          assert.equal(
            text2.includes('ALPHA-77'),
            true,
            `Expected Turn 2 codex text to recall ALPHA-77: ${text2}`,
          );

          const rpcIn = readTraceRecords(tracePath)
            .filter((r) => r.kind === 'rpc_in')
            .map((r) => r.method);
          assert.ok(
            rpcIn.includes('thread/resume') || rpcIn.filter((m) => m === 'turn/start').length >= 2,
            `Expected thread/resume or >=2 turn/start RPC methods on Turn 2: ${JSON.stringify(rpcIn)}`,
          );
        },
      );
    });
  });
});
