import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { describe, it } from 'node:test';
import {
  type CanonicalAgentEvent,
  WorkspacePromptBudgetEvaluatedPayloadSchema,
  WorkspacePromptBudgetExceededPayloadSchema,
} from '@agent-delegate/contracts';
import { createTempGitRepo } from '@agent-delegate/test-kit';
import { EventBus } from '../../adapters/bus/event-bus.js';
import { DriverRegistry } from '../../adapters/drivers/core/driver-registry.js';
import { createCanonicalEvent } from '../../adapters/drivers/core/event-stream.js';
import { McpPermissionServer } from '../../adapters/drivers/core/mcp-permission-server.js';
import { PermissionBroker } from '../../adapters/drivers/core/permission-broker.js';
import type {
  AgentDriver,
  DriverTurnRequest,
  DriverTurnResult,
} from '../../adapters/drivers/core/types.js';
import { SessionOverlay } from '../../adapters/git-overlay/session-overlay.js';
import { workspaceGitProbeAdapter } from '../../adapters/git-overlay/workspace-git-probe.js';
import { memoryFilesAdapter } from '../../adapters/local-fs/memory-files.js';
import { nodeLocalFs } from '../../adapters/local-fs/node-local-fs.js';
import { SkillService } from '../../adapters/local-fs/skill-service.js';
import { SqliteStore } from '../../adapters/sqlite/sqlite-store.js';
import { initializeStateRoot } from '../../config/index.js';
import { WorkspaceService } from '../workspaces/workspace-service.js';
import { DriverRunService } from './driver-run-service.js';

const CAPS = {
  interactiveApproval: true,
  mcpStreamableHttp: true,
  mcpStdio: true,
  persistentProcess: true,
} as const;

function makeSpyDriver(): AgentDriver & { readonly calls: DriverTurnRequest[] } {
  const calls: DriverTurnRequest[] = [];
  return {
    adapterId: 'claude-code',
    capabilities: CAPS,
    calls,
    probe: async () => ({
      adapterId: 'claude-code',
      installed: true,
      executablePath: '/bin/claude',
      version: '1.0.0',
      authStatus: 'authenticated',
      availableModels: [],
      capabilities: CAPS,
    }),
    startTurn(req) {
      calls.push(req);
      const ts = new Date().toISOString();
      async function* events(): AsyncIterableIterator<CanonicalAgentEvent> {
        yield createCanonicalEvent({
          type: 'turn_started',
          runId: req.runId,
          sessionId: req.sessionId,
          timestamp: ts,
          adapterId: 'claude-code',
        });
        yield createCanonicalEvent({
          type: 'turn_completed',
          runId: req.runId,
          sessionId: req.sessionId,
          timestamp: ts,
          nativeSessionId: 'nat_1',
        });
      }
      const result: Promise<DriverTurnResult> = Promise.resolve({
        runId: req.runId,
        sessionId: req.sessionId,
        adapterId: 'claude-code',
        status: 'completed',
        nativeSessionId: 'nat_1',
        processRunId: req.runId,
        logPath: null,
        stderrPath: null,
        text: 'done',
        durationMs: 1,
        exitCode: 0,
      });
      return {
        runId: req.runId,
        sessionId: req.sessionId,
        adapterId: 'claude-code',
        events: events(),
        result,
        abort: async () => {},
      };
    },
    resolvePermission: async () => {},
    disposeSession: async () => {},
  };
}

describe('application/runs/run-turn-spawner prompt budget & onDemandDocs telemetry', () => {
  it('wires workspace.linkedRepoDocPaths into onDemandDocs and publishes prompt_budget events', async () => {
    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'ad-spawner-budget-'));
    const { paths, daemonToken } = initializeStateRoot(path.join(tmp, 'state'));
    const store = new SqliteStore({ dbPath: ':memory:' });
    const eventBus = new EventBus({
      eventsLog: store.repos.eventsLog,
      isStoreOpen: () => store.isOpen,
    });
    const busEvents: Array<{ event_type: string; payload: unknown }> = [];
    const unsubscribe = eventBus.addListener((ev) =>
      busEvents.push({ event_type: ev.event_type, payload: ev.payload }),
    );
    const broker = new PermissionBroker({ repository: store.repos.permissionRequests });
    const mcpServer = new McpPermissionServer({ permissionBroker: broker, daemonToken });
    const mounter = new SessionOverlay({ statePaths: paths, daemonToken, userHomeDir: tmp });
    const spyDriver = makeSpyDriver();
    const registry = new DriverRegistry();
    registry.register(spyDriver);

    const workspaceService = new WorkspaceService({
      localFs: nodeLocalFs,
      memoryFiles: memoryFilesAdapter,
      gitProbe: workspaceGitProbeAdapter,
      statePaths: paths,
      workspacesRepo: store.repos.workspaces,
      eventBus,
    });
    const skillService = new SkillService({
      statePaths: paths,
      skillsRepo: store.repos.skillsIndex,
      rosterRepo: store.repos.rosterAgents,
      withTransaction: store.withTransaction.bind(store),
      eventBus,
      userHomeDir: tmp,
    });
    const runService = new DriverRunService({
      localFs: nodeLocalFs,
      registry,
      mounter,
      permissionBroker: broker,
      mcpServer,
      eventBus,
      getBaseUrl: () => 'http://127.0.0.1:45200',
      daemonToken,
      workspacesRepo: store.repos.workspaces,
      skillsIndexRepo: store.repos.skillsIndex,
      statePaths: paths,
      userHomeDir: tmp,
      env: {},
    });

    try {
      const repoDir = createTempGitRepo(tmp, 'repo');
      fs.writeFileSync(path.join(repoDir, 'ARCHITECTURE.md'), '# Arch\n', 'utf8');
      const ws = workspaceService.createWorkspace({
        name: 'Budget Repo',
        repoPath: repoDir,
        linkedRepoDocPaths: ['ARCHITECTURE.md', 'README.md'],
      });
      const skill = skillService.createSkill({
        name: 'tdd-guide',
        contentMarkdown: '# TDD Guide\nWrite failing test first.\n',
      });

      const underRun = await runService.create({
        adapterId: 'claude-code',
        workspaceId: ws.id,
        channelId: 'ch_budget_1',
        skillIds: [skill.id],
        prompt: 'Check docs',
      });
      await runService.waitForRun(underRun.runId);

      const underCall = spyDriver.calls[0]!;
      assert.ok(underCall.systemPrompt?.includes('## On-Demand Reference Index'));
      assert.ok(underCall.systemPrompt?.includes('[ARCHITECTURE.md] ARCHITECTURE.md'));
      assert.ok(underCall.systemPrompt?.includes('[README.md] README.md'));
      assert.ok(underCall.systemPrompt?.includes('[skill:tdd-guide]'));

      const evalUnderRaw = busEvents.find(
        (ev) => ev.event_type === 'workspace.prompt_budget_evaluated',
      );
      assert.ok(evalUnderRaw !== undefined);
      const evalUnder = WorkspacePromptBudgetEvaluatedPayloadSchema.parse(evalUnderRaw.payload);
      assert.equal(evalUnder.workspaceId, ws.id);
      assert.equal(evalUnder.channelId, 'ch_budget_1');
      assert.equal(evalUnder.runId, underRun.runId);
      assert.equal(evalUnder.overBudget, false);
      assert.deepEqual(evalUnder.offloadedSections, []);
      assert.deepEqual(evalUnder.mountedSkillNames, ['tdd-guide']);
      assert.equal(evalUnder.mountedSkillPaths.length, 1);
      assert.deepEqual(evalUnder.onDemandDocPaths, ['ARCHITECTURE.md', 'README.md']);
      assert.equal(
        busEvents.some((ev) => ev.event_type === 'workspace.prompt_budget_exceeded'),
        false,
      );

      busEvents.length = 0;
      workspaceService.updateWorkspaceMemory(ws.id, {
        contentMarkdown: `Core rule: keep contracts pure.\n${'Z'.repeat(7000)}`,
      });
      const overRun = await runService.create({
        adapterId: 'claude-code',
        workspaceId: ws.id,
        skillIds: [skill.id],
        prompt: 'Run with oversized workspace memory',
      });
      await runService.waitForRun(overRun.runId);

      const evalOver = WorkspacePromptBudgetEvaluatedPayloadSchema.parse(
        busEvents.find((ev) => ev.event_type === 'workspace.prompt_budget_evaluated')!.payload,
      );
      const exceeded = WorkspacePromptBudgetExceededPayloadSchema.parse(
        busEvents.find((ev) => ev.event_type === 'workspace.prompt_budget_exceeded')!.payload,
      );
      assert.equal(evalOver.overBudget, true);
      assert.deepEqual(evalOver.offloadedSections, ['workspaceMemory']);
      assert.ok(exceeded.excessBytes > 0);
      assert.deepEqual(exceeded.offloadedSections, ['workspaceMemory']);
      assert.ok(exceeded.onDemandRoutingCount >= 4);

      busEvents.length = 0;
      const quietRun = await runService.create(
        { adapterId: 'claude-code', workspaceId: ws.id, prompt: 'Quiet' },
        { suppressBusEvents: true },
      );
      await runService.waitForRun(quietRun.runId);
      assert.equal(
        busEvents.some((ev) => ev.event_type.startsWith('workspace.prompt_budget_')),
        false,
      );
    } finally {
      unsubscribe();
      await runService.disposeAll();
      mcpServer.close();
      await eventBus.close();
      store.close();
      fs.rmSync(tmp, { recursive: true, force: true });
    }
  });
});
