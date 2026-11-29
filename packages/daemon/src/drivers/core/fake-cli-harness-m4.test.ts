import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { describe, it } from 'node:test';
import { fileURLToPath, pathToFileURL } from 'node:url';
import {
  type AdapterId,
  type CanonicalAgentEvent,
  GroupRoutingDecisionSchema,
  RequirementCardSchema,
  SafeNativeSessionIdSchema,
} from '@agent-delegate/shared';
import { initializeStateRoot } from '../../config/index.js';
import { SqliteStore } from '../../db/sqlite-store.js';
import { SandboxMounter } from '../../sandbox/sandbox-mounter.js';
import { ProcessSupervisor } from '../../supervisor/process-supervisor.js';
import { ClaudeCodeDriver } from '../claude-code/claude-code-driver.js';
import { CodexDriver } from '../codex/codex-driver.js';
import { OpenCodeDriver } from '../opencode/opencode-driver.js';
import { PiDriver } from '../pi/pi-driver.js';
import { McpPermissionServer } from './mcp-permission-server.js';
import { PermissionBroker } from './permission-broker.js';
import type { AgentDriver, DriverTurnResult } from './types.js';

const THIS_DIR = path.dirname(fileURLToPath(import.meta.url));
const HARNESS_DIR = path.resolve(THIS_DIR, '../../../test-harness');
const FAKE_BINS: Readonly<Record<AdapterId, string>> = {
  'claude-code': path.join(HARNESS_DIR, 'fake-claude'),
  codex: path.join(HARNESS_DIR, 'fake-codex'),
  opencode: path.join(HARNESS_DIR, 'fake-opencode'),
  pi: path.join(HARNESS_DIR, 'fake-pi'),
};

async function collectTurn(
  driver: AgentDriver,
  req: Parameters<AgentDriver['startTurn']>[0],
): Promise<{ result: DriverTurnResult; events: CanonicalAgentEvent[] }> {
  const handle = driver.startTurn(req);
  const events: CanonicalAgentEvent[] = [];
  for await (const ev of handle.events) {
    events.push(ev);
  }
  const result = await handle.result;
  return { result, events };
}

describe('W2-M4 Fake CLI Additive Scenario Markers (4 CLIs)', { timeout: 60_000 }, () => {
  it('preserves Wave 1 11-scenario SCENARIO_NAMES and exports additive M4_SCENARIO_NAMES', async () => {
    const controller = (await import(
      pathToFileURL(path.join(HARNESS_DIR, 'scenario-controller.mjs')).href
    )) as {
      SCENARIO_NAMES: readonly string[];
      M4_SCENARIO_NAMES: readonly string[];
    };
    assert.equal(controller.SCENARIO_NAMES.length, 11);
    assert.deepEqual([...controller.M4_SCENARIO_NAMES], [
      'stale-session',
      'group-route',
      'extract-requirement-card',
    ]);
  });

  it('[scenario:stale-session] fails cleanly on resume/pre-existing session and succeeds fresh across all 4 drivers', async () => {
    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'ad-fcli-m4-stale-'));
    const { paths, daemonToken } = initializeStateRoot(tmp);
    const store = new SqliteStore({ dbPath: ':memory:' });
    const supervisor = new ProcessSupervisor({
      statePaths: paths,
      processRunsRepo: store.repos.processRuns,
      eventsRepo: store.repos.eventsLog,
      env: { ...process.env, AGENT_DELEGATE_SUPERVISOR_BACKEND: 'process_group' },
    });
    const broker = new PermissionBroker({ repository: store.repos.permissionRequests });
    const mcpServer = new McpPermissionServer({ permissionBroker: broker, daemonToken });
    const mounter = new SandboxMounter({ statePaths: paths, daemonToken, userHomeDir: tmp });

    const baseEnv: NodeJS.ProcessEnv = {
      PATH: process.env['PATH'] ?? '',
      HOME: tmp,
      AGENT_DELEGATE_CLAUDE_BIN: FAKE_BINS['claude-code'],
      AGENT_DELEGATE_CODEX_BIN: FAKE_BINS.codex,
      AGENT_DELEGATE_OPENCODE_BIN: FAKE_BINS.opencode,
      AGENT_DELEGATE_PI_BIN: FAKE_BINS.pi,
    };

    const drivers: ReadonlyArray<{ id: AdapterId; driver: AgentDriver }> = [
      {
        id: 'claude-code',
        driver: new ClaudeCodeDriver({
          supervisor,
          mounter,
          mcpServer,
          broker,
          userHomeDir: tmp,
          env: baseEnv,
        }),
      },
      {
        id: 'codex',
        driver: new CodexDriver({ supervisor, mounter, broker, env: baseEnv }),
      },
      {
        id: 'opencode',
        driver: new OpenCodeDriver({ supervisor, mounter, broker, env: baseEnv }),
      },
      {
        id: 'pi',
        driver: new PiDriver({ supervisor, mounter, broker, userHomeDir: tmp, env: baseEnv }),
      },
    ];

    try {
      for (const { id, driver } of drivers) {
        const sessionId = `sess_stale_${id}`;
        const sb = await mounter.mountSession({
          sessionId,
          adapterId: id,
          disableAllTools: true,
          daemonToken,
        });

        // For Pi, simulate an existing stale session.jsonl on disk
        if (id === 'pi') {
          fs.writeFileSync(
            sb.piSessionPath,
            `${JSON.stringify({
              type: 'session',
              version: 3,
              id: 'stale_pi_sess_001',
              timestamp: new Date().toISOString(),
              cwd: sb.sandboxDir,
            })}\n`,
            { encoding: 'utf8', mode: 0o600 },
          );
        }

        // 1. Stale resume attempt must fail cleanly
        const failedTurn = await collectTurn(driver, {
          runId: `run_stale_fail_${id}`,
          sessionId,
          prompt: '[scenario:stale-session] recover me',
          workspaceBound: false,
          disableAllTools: true,
          resumeNativeSessionId: 'stale_session_id_404',
          sandboxDir: sb.sandboxDir,
          mcpConfigPath: sb.mcpConfigPath,
          sessionMcpToken: sb.sessionMcpToken,
          env: { ...sb.env, ...baseEnv },
        });
        assert.equal(failedTurn.result.status, 'failed', `${id} stale resume must fail`);
        assert.equal(failedTurn.result.failureReason, 'error', `${id} stale resume failureReason`);
        assert.ok(
          (failedTurn.result.errorMessage ?? '').length > 0,
          `${id} stale resume must include errorMessage`,
        );
        assert.ok(
          failedTurn.events.some((e) => e.type === 'turn_failed'),
          `${id} stale resume must emit turn_failed`,
        );

        // Clear Pi stale session file before fresh retry
        if (id === 'pi' && fs.existsSync(sb.piSessionPath)) {
          fs.rmSync(sb.piSessionPath, { force: true });
        }

        // 2. Fresh retry without resumeNativeSessionId must succeed with valid nativeSessionId
        const freshTurn = await collectTurn(driver, {
          runId: `run_stale_fresh_${id}`,
          sessionId,
          prompt: '[scenario:stale-session] recover me',
          workspaceBound: false,
          disableAllTools: true,
          sandboxDir: sb.sandboxDir,
          mcpConfigPath: sb.mcpConfigPath,
          sessionMcpToken: sb.sessionMcpToken,
          env: { ...sb.env, ...baseEnv },
        });
        assert.equal(
          freshTurn.result.status,
          'completed',
          `${id} fresh retry failed: ${freshTurn.result.errorMessage ?? ''}`,
        );
        assert.ok(freshTurn.result.nativeSessionId !== null, `${id} must return nativeSessionId`);
        SafeNativeSessionIdSchema.parse(freshTurn.result.nativeSessionId);
      }

      // Also verify Codex thread/resume and OpenCode POST /session reject directly when FAKE_CLI_SCENARIO=stale-session
      const codexSb = await mounter.mountSession({
        sessionId: 'sess_stale_env_codex',
        adapterId: 'codex',
        disableAllTools: true,
        daemonToken,
      });
      const codexDriver = drivers.find((d) => d.id === 'codex')!.driver;
      const codexEnvStale = await collectTurn(codexDriver, {
        runId: 'run_stale_env_codex',
        sessionId: 'sess_stale_env_codex',
        prompt: 'hello without marker',
        workspaceBound: false,
        disableAllTools: true,
        resumeNativeSessionId: 'stale_codex_thr',
        sandboxDir: codexSb.sandboxDir,
        mcpConfigPath: codexSb.mcpConfigPath,
        sessionMcpToken: codexSb.sessionMcpToken,
        env: { ...codexSb.env, ...baseEnv, FAKE_CLI_SCENARIO: 'stale-session' },
      });
      assert.equal(codexEnvStale.result.status, 'failed');
      assert.match(codexEnvStale.result.errorMessage ?? '', /Thread not found/i);

      const ocSb = await mounter.mountSession({
        sessionId: 'sess_stale_env_opencode',
        adapterId: 'opencode',
        disableAllTools: true,
        daemonToken,
      });
      const ocDriver = drivers.find((d) => d.id === 'opencode')!.driver;
      const ocEnvStale = await collectTurn(ocDriver, {
        runId: 'run_stale_env_opencode',
        sessionId: 'sess_stale_env_opencode',
        prompt: 'hello without marker',
        workspaceBound: false,
        disableAllTools: true,
        resumeNativeSessionId: 'stale_oc_ses',
        sandboxDir: ocSb.sandboxDir,
        mcpConfigPath: ocSb.mcpConfigPath,
        sessionMcpToken: ocSb.sessionMcpToken,
        env: { ...ocSb.env, ...baseEnv, FAKE_CLI_SCENARIO: 'stale-session' },
      });
      assert.equal(ocEnvStale.result.status, 'failed');
      assert.match(ocEnvStale.result.errorMessage ?? '', /Session not found|404/i);
    } finally {
      await supervisor.shutdownAll();
      mcpServer.close();
      store.close();
      fs.rmSync(tmp, { recursive: true, force: true });
    }
  });

  it('[scenario:group-route] and [scenario:extract-requirement-card] emit valid schema JSON across all 4 drivers without altering default happy-chat', async () => {
    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'ad-fcli-m4-json-'));
    const { paths, daemonToken } = initializeStateRoot(tmp);
    const store = new SqliteStore({ dbPath: ':memory:' });
    const supervisor = new ProcessSupervisor({
      statePaths: paths,
      processRunsRepo: store.repos.processRuns,
      eventsRepo: store.repos.eventsLog,
      env: { ...process.env, AGENT_DELEGATE_SUPERVISOR_BACKEND: 'process_group' },
    });
    const broker = new PermissionBroker({ repository: store.repos.permissionRequests });
    const mcpServer = new McpPermissionServer({ permissionBroker: broker, daemonToken });
    const mounter = new SandboxMounter({ statePaths: paths, daemonToken, userHomeDir: tmp });

    const baseEnv: NodeJS.ProcessEnv = {
      PATH: process.env['PATH'] ?? '',
      HOME: tmp,
      AGENT_DELEGATE_CLAUDE_BIN: FAKE_BINS['claude-code'],
      AGENT_DELEGATE_CODEX_BIN: FAKE_BINS.codex,
      AGENT_DELEGATE_OPENCODE_BIN: FAKE_BINS.opencode,
      AGENT_DELEGATE_PI_BIN: FAKE_BINS.pi,
    };

    const drivers: ReadonlyArray<{ id: AdapterId; driver: AgentDriver }> = [
      {
        id: 'claude-code',
        driver: new ClaudeCodeDriver({
          supervisor,
          mounter,
          mcpServer,
          broker,
          userHomeDir: tmp,
          env: baseEnv,
        }),
      },
      {
        id: 'codex',
        driver: new CodexDriver({ supervisor, mounter, broker, env: baseEnv }),
      },
      {
        id: 'opencode',
        driver: new OpenCodeDriver({ supervisor, mounter, broker, env: baseEnv }),
      },
      {
        id: 'pi',
        driver: new PiDriver({ supervisor, mounter, broker, userHomeDir: tmp, env: baseEnv }),
      },
    ];

    try {
      for (const { id, driver } of drivers) {
        const sb = await mounter.mountSession({
          sessionId: `sess_json_${id}`,
          adapterId: id,
          disableAllTools: true,
          daemonToken,
        });

        // 1. [scenario:group-route] with explicit candidates
        const routeWithCandidates = await collectTurn(driver, {
          runId: `run_route_cand_${id}`,
          sessionId: `sess_json_${id}`,
          prompt: '[scenario:group-route] Candidates: agent_architect, agent_reviewer. Pick next.',
          workspaceBound: false,
          disableAllTools: true,
          sandboxDir: sb.sandboxDir,
          mcpConfigPath: sb.mcpConfigPath,
          sessionMcpToken: sb.sessionMcpToken,
          env: { ...sb.env, ...baseEnv },
        });
        assert.equal(routeWithCandidates.result.status, 'completed');
        const decision1 = GroupRoutingDecisionSchema.parse(
          JSON.parse(routeWithCandidates.result.text),
        );
        assert.deepEqual(decision1, {
          nextSpeakerIds: ['agent_architect'],
          shouldPauseForUser: false,
          reason: 'fake L1 routing',
        });

        // 2. [scenario:group-route] fallback to agent_1 when no candidate mentioned
        const routeFallback = await collectTurn(driver, {
          runId: `run_route_fb_${id}`,
          sessionId: `sess_json_${id}`,
          prompt: '[scenario:group-route] Who should respond now?',
          workspaceBound: false,
          disableAllTools: true,
          sandboxDir: sb.sandboxDir,
          mcpConfigPath: sb.mcpConfigPath,
          sessionMcpToken: sb.sessionMcpToken,
          env: { ...sb.env, ...baseEnv },
        });
        assert.equal(routeFallback.result.status, 'completed');
        const decision2 = GroupRoutingDecisionSchema.parse(JSON.parse(routeFallback.result.text));
        assert.deepEqual(decision2.nextSpeakerIds, ['agent_1']);
        assert.equal(decision2.shouldPauseForUser, false);
        assert.equal(decision2.reason, 'fake L1 routing');

        // 3. [scenario:extract-requirement-card]
        const cardTurn = await collectTurn(driver, {
          runId: `run_card_${id}`,
          sessionId: `sess_json_${id}`,
          prompt: '[scenario:extract-requirement-card] Build auth middleware',
          workspaceBound: false,
          disableAllTools: true,
          sandboxDir: sb.sandboxDir,
          mcpConfigPath: sb.mcpConfigPath,
          sessionMcpToken: sb.sessionMcpToken,
          env: { ...sb.env, ...baseEnv },
        });
        assert.equal(cardTurn.result.status, 'completed');
        const rawCard = JSON.parse(cardTurn.result.text) as Record<string, unknown>;
        const validatedCard = RequirementCardSchema.parse({
          id: 'rc_test_1',
          workspaceId: 'ws_test_1',
          sourceGroupRoomId: 'ch_test_1',
          targetPlannerChannelId: null,
          sourceMessageIds: [1],
          title: rawCard['title'],
          backgroundGoal: rawCard['backgroundGoal'],
          agreedDecisions: rawCard['agreedDecisions'],
          excludedScope: rawCard['excludedScope'],
          relatedCodePaths: rawCard['relatedCodePaths'],
          status: 'draft',
          createdAt: '2026-01-01T00:00:00.000Z',
          updatedAt: '2026-01-01T00:00:00.000Z',
        });
        assert.ok(validatedCard.title.length > 0);
        assert.ok(validatedCard.agreedDecisions.length > 0);
        assert.ok(validatedCard.excludedScope.length > 0);
        assert.ok(validatedCard.relatedCodePaths.length > 0);

        // 4. Default happy-chat remains unchanged without markers
        const plainTurn = await collectTurn(driver, {
          runId: `run_plain_${id}`,
          sessionId: `sess_json_${id}`,
          prompt: 'Just a regular chat turn',
          workspaceBound: false,
          disableAllTools: true,
          sandboxDir: sb.sandboxDir,
          mcpConfigPath: sb.mcpConfigPath,
          sessionMcpToken: sb.sessionMcpToken,
          env: { ...sb.env, ...baseEnv },
        });
        assert.equal(plainTurn.result.status, 'completed');
        assert.match(plainTurn.result.text, /Hello from fake-/);
      }
    } finally {
      await supervisor.shutdownAll();
      mcpServer.close();
      store.close();
      fs.rmSync(tmp, { recursive: true, force: true });
    }
  });
});
