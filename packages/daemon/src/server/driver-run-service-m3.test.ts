import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { describe, it } from 'node:test';
import { type CanonicalAgentEvent } from '@agent-delegate/shared';
import { EventBus } from '../bus/event-bus.js';
import { initializeStateRoot } from '../config/index.js';
import { SqliteStore } from '../db/sqlite-store.js';
import { ClaudeCodeDriver } from '../drivers/claude-code/claude-code-driver.js';
import { DriverRegistry } from '../drivers/core/driver-registry.js';
import { createCanonicalEvent } from '../drivers/core/event-stream.js';
import { McpPermissionServer } from '../drivers/core/mcp-permission-server.js';
import { PermissionBroker } from '../drivers/core/permission-broker.js';
import { assertSafeCliFlagValue } from '../drivers/core/tool-categorizer.js';
import {
  type AgentDriver,
  type DriverTurnHandle,
  type DriverTurnRequest,
  type DriverTurnResult,
  InvalidSessionIdError,
} from '../drivers/core/types.js';
import { PiDriver } from '../drivers/pi/pi-driver.js';
import { SandboxMounter } from '../sandbox/sandbox-mounter.js';
import { RosterService } from '../services/roster-service.js';
import { SkillService } from '../services/skill-service.js';
import { WorkspaceService } from '../services/workspace-service.js';
import { ProcessSupervisor } from '../supervisor/process-supervisor.js';
import { DriverRunService, DriverRunServiceError } from './driver-run-service.js';
import { createTempGitRepo, FAKE_BINS } from './m3-test-fixture.js';

const CAPS = {
  interactiveApproval: true,
  mcpStreamableHttp: true,
  mcpStdio: true,
  persistentProcess: true,
} as const;

interface SpyDriver extends AgentDriver {
  readonly calls: DriverTurnRequest[];
}

function makeSpyDriver(adapterId: 'claude-code' | 'pi'): SpyDriver {
  const calls: DriverTurnRequest[] = [];
  return {
    adapterId,
    capabilities: CAPS,
    calls,
    async probe() {
      return {
        adapterId,
        installed: true,
        executablePath: `/bin/${adapterId}`,
        version: '1.0.0',
        authStatus: 'authenticated',
        availableModels: [],
        capabilities: CAPS,
      };
    },
    startTurn(req) {
      calls.push(req);
      const ts = new Date().toISOString();
      async function* events(): AsyncIterableIterator<CanonicalAgentEvent> {
        yield createCanonicalEvent({ type: 'turn_started', runId: req.runId, sessionId: req.sessionId, timestamp: ts, adapterId });
        yield createCanonicalEvent({ type: 'turn_completed', runId: req.runId, sessionId: req.sessionId, timestamp: ts, nativeSessionId: 'nat_1' });
      }
      const result: Promise<DriverTurnResult> = Promise.resolve({
        runId: req.runId,
        sessionId: req.sessionId,
        adapterId,
        status: 'completed',
        nativeSessionId: 'nat_1',
        processRunId: req.runId,
        logPath: null,
        stderrPath: null,
        text: 'ok',
        durationMs: 1,
        exitCode: 0,
      });
      const handle: DriverTurnHandle = {
        runId: req.runId,
        sessionId: req.sessionId,
        adapterId,
        events: events(),
        result,
        async abort() {},
      };
      return handle;
    },
    async resolvePermission() {},
    async disposeSession() {},
  };
}

async function waitTerminal(service: DriverRunService, runId: string): Promise<void> {
  const deadline = Date.now() + 10_000;
  while (Date.now() < deadline) {
    const d = service.get(runId);
    if (d && ['completed', 'failed', 'aborted', 'timed_out', 'stopped'].includes(d.status)) {
      return;
    }
    await new Promise((r) => setTimeout(r, 10));
  }
  throw new Error(`run ${runId} timed out`);
}

describe('W2-M3 DriverRunService Enrichment & McpSessionRole', { timeout: 60_000 }, () => {
  it('assertSafeCliFlagValue: allowMultiline permits \\n/\\r/\\t while rejecting NUL/ESC; default rejects newlines', () => {
    assert.throws(() => assertSafeCliFlagValue('line1\nline2', 'systemPrompt', { allowLeadingDash: true }), InvalidSessionIdError);
    assert.throws(() => assertSafeCliFlagValue('line1\rline2', 'systemPrompt', { allowLeadingDash: true }), InvalidSessionIdError);
    assert.throws(() => assertSafeCliFlagValue('col1\tcol2', 'systemPrompt', { allowLeadingDash: true }), InvalidSessionIdError);

    const multiline = '## Role & Persona\n\n- Senior Engineer\r\n\tIndented';
    assert.equal(
      assertSafeCliFlagValue(multiline, 'systemPrompt', { allowLeadingDash: true, allowMultiline: true }),
      multiline,
    );
    assert.throws(
      () => assertSafeCliFlagValue('bad\x00nul', 'systemPrompt', { allowLeadingDash: true, allowMultiline: true }),
      InvalidSessionIdError,
    );
    assert.throws(
      () => assertSafeCliFlagValue('bad\x1besc', 'systemPrompt', { allowLeadingDash: true, allowMultiline: true }),
      InvalidSessionIdError,
    );
  });

  it('resolves DB workspace, RosterAgent, skills, memories, mcpRefs, trustMode precedence, and forwards sb.systemPromptContent', async () => {
    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'ad-drs-m3-'));
    const stateDir = path.join(tmp, 'state');
    const { paths, daemonToken } = initializeStateRoot(stateDir);
    const store = new SqliteStore({ dbPath: ':memory:' });
    const eventBus = new EventBus({ eventsLog: store.repos.eventsLog, isStoreOpen: () => store.isOpen });
    const broker = new PermissionBroker({ repository: store.repos.permissionRequests });
    const mcpServer = new McpPermissionServer({ permissionBroker: broker, daemonToken });
    const mounter = new SandboxMounter({ statePaths: paths, daemonToken, userHomeDir: tmp });
    const registry = new DriverRegistry();
    const claudeSpy = makeSpyDriver('claude-code');
    const piSpy = makeSpyDriver('pi');
    registry.register(claudeSpy);
    registry.register(piSpy);

    const workspaceService = new WorkspaceService({ statePaths: paths, workspacesRepo: store.repos.workspaces, eventBus });
    const skillService = new SkillService({
      statePaths: paths,
      skillsRepo: store.repos.skillsIndex,
      rosterRepo: store.repos.rosterAgents,
      withTransaction: store.withTransaction.bind(store),
      eventBus,
      userHomeDir: tmp,
    });
    const rosterService = new RosterService({
      statePaths: paths,
      rosterRepo: store.repos.rosterAgents,
      skillsRepo: store.repos.skillsIndex,
      eventBus,
    });

    const service = new DriverRunService({
      registry,
      mounter,
      permissionBroker: broker,
      mcpServer,
      eventBus,
      getBaseUrl: () => 'http://127.0.0.1:45123',
      daemonToken,
      workspacesRepo: store.repos.workspaces,
      rosterAgentsRepo: store.repos.rosterAgents,
      skillsIndexRepo: store.repos.skillsIndex,
      statePaths: paths,
      keepCompletedSessions: true,
      userHomeDir: tmp,
      env: {},
    });

    try {
      const repoDir = createTempGitRepo(tmp, 'ws-repo');
      const ws = workspaceService.createWorkspace({
        name: 'Enriched Repo WS',
        repoPath: repoDir,
        defaultTrustMode: 'full_trust',
      });
      workspaceService.updateWorkspaceMemory(ws.id, { contentMarkdown: 'WS_MEM_ALPHA' });

      const skillA = skillService.createSkill({ name: 'skill-alpha', contentMarkdown: '# Alpha\nUse alpha.' });
      const skillB = skillService.createSkill({ name: 'skill-beta', contentMarkdown: '# Beta\nUse beta.' });
      const extraSkillDir = path.join(tmp, 'explicit-skill');
      fs.mkdirSync(extraSkillDir, { recursive: true });
      fs.writeFileSync(path.join(extraSkillDir, 'SKILL.md'), '# Explicit\n', 'utf8');

      const agent = rosterService.createAgent({
        displayName: 'Enriched Pi Agent',
        adapterId: 'pi',
        model: 'anthropic/claude-sonnet-4-5',
        personaPrompt: 'You are an expert backend verifier.',
        skillIds: [skillA.id],
        mcpRefs: [{ id: 'docs-mcp', transport: 'streamable_http', url: 'https://example.test/mcp' }],
        defaultTrustMode: 'strict',
        enabled: true,
      });
      rosterService.updateAgentMemo(agent.id, { contentMarkdown: 'AGENT_MEMO_BETA' });

      const run1 = await service.create(
        {
          rosterAgentId: agent.id,
          workspaceId: ws.id,
          skillIds: [skillB.id],
          skillPaths: [extraSkillDir],
          prompt: 'Verify everything',
        },
        {
          mcpRefs: [{ id: 'extra-stdio', transport: 'stdio', command: 'echo', args: ['hi'] }],
          mcpSessionRole: 'planner',
          subtaskId: 'sub_123',
          extraInstructions: ['Stay within allowPaths'],
        },
      );
      assert.equal(run1.adapterId, 'pi');
      await waitTerminal(service, run1.runId);

      assert.equal(piSpy.calls.length, 1);
      const call1 = piSpy.calls[0]!;
      assert.equal(call1.cwd, ws.repoPath);
      assert.equal(call1.workspaceBound, true);
      assert.equal(call1.model, 'anthropic/claude-sonnet-4-5');
      assert.equal(call1.trustMode, 'strict'); // agent defaultTrustMode beats workspace full_trust when req.trustMode omitted
      assert.equal(call1.mcpSessionRole, 'planner');
      assert.equal(call1.subtaskId, 'sub_123');
      assert.equal(call1.agentId, agent.id);
      assert.ok(call1.systemPrompt !== undefined);
      assert.match(call1.systemPrompt!, /You are an expert backend verifier\./);
      assert.match(call1.systemPrompt!, /WS_MEM_ALPHA/);
      assert.match(call1.systemPrompt!, /AGENT_MEMO_BETA/);
      assert.match(call1.systemPrompt!, /skill-alpha/);
      assert.match(call1.systemPrompt!, /skill-beta/);
      assert.match(call1.systemPrompt!, /explicit-skill/);
      assert.match(call1.systemPrompt!, /Stay within allowPaths/);

      // Check MCP config received merged mcpRefs
      const mcpCfg = JSON.parse(fs.readFileSync(call1.mcpConfigPath!, 'utf8')) as {
        mcpServers: Record<string, unknown>;
      };
      assert.ok('docs-mcp' in mcpCfg.mcpServers);
      assert.ok('extra-stdio' in mcpCfg.mcpServers);

      // Check MCP session stored mcpSessionRole: 'planner'
      assert.equal(mcpServer.getSession(run1.sessionId)?.mcpSessionRole, 'planner');

      // Follow-up run on same session omitting mcpSessionRole preserves 'planner'
      const run2 = await service.create({
        adapterId: 'pi',
        sessionId: run1.sessionId,
        prompt: 'Follow-up turn',
      });
      await waitTerminal(service, run2.runId);
      assert.equal(mcpServer.getSession(run1.sessionId)?.mcpSessionRole, 'planner');

      // Synthetic Wave 1 workspaceId ('ws-test') not in DB still works permissively
      const syntheticRun = await service.create({
        adapterId: 'claude-code',
        workspaceId: 'ws-test',
        prompt: 'Wave 1 compat',
      });
      await waitTerminal(service, syntheticRun.runId);
      assert.equal(claudeSpy.calls[0]?.workspaceId, 'ws-test');
      assert.equal(mcpServer.getSession(syntheticRun.sessionId)?.mcpSessionRole, 'executor');

      // Disabled agent rejects unless allowDisabledRosterAgent: true
      const disabled = rosterService.createAgent({
        displayName: 'Disabled Agent',
        adapterId: 'claude-code',
        enabled: false,
      });
      await assert.rejects(
        () => service.create({ rosterAgentId: disabled.id, prompt: 'blocked' }),
        (err: unknown) => err instanceof DriverRunServiceError && err.code === 'ROSTER_AGENT_DISABLED',
      );
      const bypassed = await service.create(
        { rosterAgentId: disabled.id, prompt: 'allowed' },
        { allowDisabledRosterAgent: true },
      );
      await waitTerminal(service, bypassed.runId);
      assert.equal(service.get(bypassed.runId)?.status, 'completed');

      // Missing rosterAgentId -> ROSTER_AGENT_NOT_FOUND; missing skillId -> UNKNOWN_SKILL
      await assert.rejects(
        () => service.create({ rosterAgentId: 'agent_does_not_exist', prompt: 'x' }),
        (err: unknown) => err instanceof DriverRunServiceError && err.code === 'ROSTER_AGENT_NOT_FOUND',
      );
      await assert.rejects(
        () => service.create({ adapterId: 'claude-code', skillIds: ['skill_missing'], prompt: 'x' }),
        (err: unknown) => err instanceof DriverRunServiceError && err.code === 'UNKNOWN_SKILL',
      );

      // Repo-less DB workspace sets workspaceBound=false and omits cwd
      const repoLessWs = workspaceService.createWorkspace({ name: 'NoRepo', repoPath: null });
      const repoLessRun = await service.create({
        adapterId: 'claude-code',
        workspaceId: repoLessWs.id,
        prompt: 'repo-less run',
      });
      await waitTerminal(service, repoLessRun.runId);
      const repoLessCall = claudeSpy.calls.at(-1)!;
      assert.equal(repoLessCall.workspaceBound, false);
      assert.equal(repoLessCall.cwd, undefined);

      // Skill indexed in DB whose directory was deleted on disk -> SandboxError('INVALID_SKILL')
      const deletedDiskSkill = skillService.createSkill({
        name: 'vanished-skill',
        contentMarkdown: '# Vanished\n',
      });
      fs.rmSync(path.dirname(deletedDiskSkill.skillMdPath), { recursive: true, force: true });
      await assert.rejects(
        () => service.create({ adapterId: 'claude-code', skillIds: [deletedDiskSkill.id], prompt: 'x' }),
      );
    } finally {
      await service.disposeAll();
      mcpServer.close();
      await eventBus.close();
      store.close();
      fs.rmSync(tmp, { recursive: true, force: true });
    }
  });

  it('ClaudeCodeDriver & PiDriver execute real fake CLIs with multiline assembled systemPrompt and preserve mcpSessionRole', async () => {
    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'ad-drs-m3-real-'));
    const { paths, daemonToken } = initializeStateRoot(tmp);
    const store = new SqliteStore({ dbPath: ':memory:' });
    const supervisor = new ProcessSupervisor({
      statePaths: paths,
      processRunsRepo: store.repos.processRuns,
      eventsRepo: store.repos.eventsLog,
      env: { ...process.env, AGENT_DELEGATE_SUPERVISOR_BACKEND: 'process_group' },
    });
    const eventBus = new EventBus({ eventsLog: store.repos.eventsLog, isStoreOpen: () => store.isOpen });
    const broker = new PermissionBroker({ repository: store.repos.permissionRequests });
    const mcpServer = new McpPermissionServer({ permissionBroker: broker, daemonToken });
    const mounter = new SandboxMounter({ statePaths: paths, daemonToken, userHomeDir: tmp });

    const claudeDriver = new ClaudeCodeDriver({
      supervisor,
      mounter,
      mcpServer,
      broker,
      keepMcpSessionAcrossTurns: true,
      userHomeDir: tmp,
      env: { PATH: process.env['PATH'] ?? '', HOME: tmp, AGENT_DELEGATE_CLAUDE_BIN: FAKE_BINS['claude-code'] },
    });
    const piDriver = new PiDriver({
      supervisor,
      mounter,
      broker,
      userHomeDir: tmp,
      env: { PATH: process.env['PATH'] ?? '', HOME: tmp, AGENT_DELEGATE_PI_BIN: FAKE_BINS.pi },
    });
    const registry = new DriverRegistry();
    registry.register(claudeDriver);
    registry.register(piDriver);

    const rosterService = new RosterService({
      statePaths: paths,
      rosterRepo: store.repos.rosterAgents,
      skillsRepo: store.repos.skillsIndex,
      eventBus,
    });
    const service = new DriverRunService({
      registry,
      mounter,
      permissionBroker: broker,
      mcpServer,
      eventBus,
      getBaseUrl: () => 'http://127.0.0.1:45124',
      daemonToken,
      rosterAgentsRepo: store.repos.rosterAgents,
      statePaths: paths,
      keepCompletedSessions: true,
      userHomeDir: tmp,
      env: {
        PATH: process.env['PATH'] ?? '',
        HOME: tmp,
        AGENT_DELEGATE_CLAUDE_BIN: FAKE_BINS['claude-code'],
        AGENT_DELEGATE_PI_BIN: FAKE_BINS.pi,
      },
    });

    try {
      const claudeAgent = rosterService.createAgent({
        displayName: 'Claude Planner',
        adapterId: 'claude-code',
        personaPrompt: 'Line 1 Persona\nLine 2 Persona',
      });
      const piAgent = rosterService.createAgent({
        displayName: 'Pi Executor',
        adapterId: 'pi',
        personaPrompt: 'Pi Line 1\nPi Line 2',
      });

      const claudeRun = await service.create(
        { rosterAgentId: claudeAgent.id, prompt: '[scenario:happy-chat] plan' },
        { mcpSessionRole: 'planner' },
      );
      await waitTerminal(service, claudeRun.runId);
      assert.equal(service.get(claudeRun.runId)?.status, 'completed', service.get(claudeRun.runId)?.error ?? '');
      // ClaudeCodeDriver re-registered MCP session during startTurn — must preserve 'planner'
      assert.equal(mcpServer.getSession(claudeRun.sessionId)?.mcpSessionRole, 'planner');

      const piRun = await service.create({
        rosterAgentId: piAgent.id,
        prompt: '[scenario:happy-chat] execute',
      });
      await waitTerminal(service, piRun.runId);
      assert.equal(service.get(piRun.runId)?.status, 'completed', service.get(piRun.runId)?.error ?? '');

      // Direct ClaudeCodeDriver session preservation: pre-registered 'group_member' stays 'group_member'
      // when ClaudeCodeDriver.startTurn() re-registers without req.mcpSessionRole.
      const preRegSessionId = 'sess_direct_preserve_role';
      const preRegSb = await mounter.mountSession({
        sessionId: preRegSessionId,
        adapterId: 'claude-code',
        mcpUrl: 'http://127.0.0.1:45124/mcp',
        mcpServerName: 'agent-delegate',
        daemonToken,
      });
      mcpServer.registerSession({
        sessionId: preRegSessionId,
        runId: 'run_direct_preserve_1',
        adapterId: 'claude-code',
        token: preRegSb.sessionMcpToken,
        mcpSessionRole: 'group_member',
      });
      const directHandle = claudeDriver.startTurn({
        runId: 'run_direct_preserve_2',
        sessionId: preRegSessionId,
        prompt: '[scenario:happy-chat] group chat turn',
        sandboxDir: preRegSb.sandboxDir,
        mcpConfigPath: preRegSb.mcpConfigPath,
        mcpEndpointUrl: preRegSb.mcpUrl,
        sessionMcpToken: preRegSb.sessionMcpToken,
        env: { PATH: process.env['PATH'] ?? '', HOME: tmp, AGENT_DELEGATE_CLAUDE_BIN: FAKE_BINS['claude-code'] },
      });
      const directRes = await directHandle.result;
      assert.equal(directRes.status, 'completed', directRes.errorMessage ?? '');
      assert.equal(mcpServer.getSession(preRegSessionId)?.mcpSessionRole, 'group_member');
    } finally {
      await service.disposeAll();
      await supervisor.shutdownAll();
      mcpServer.close();
      await eventBus.close();
      store.close();
      fs.rmSync(tmp, { recursive: true, force: true });
    }
  });
});
