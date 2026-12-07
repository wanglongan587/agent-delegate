import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { describe, it } from 'node:test';
import { EventBus } from '../bus/event-bus.js';
import { startDaemonRuntime } from '../cli/daemon-serve-runtime.js';
import { configureM5Server } from '../cli/m5-serve-config.js';
import { initializeStateRoot, resolveStatePaths } from '../config/index.js';
import { SqliteStore } from '../db/sqlite-store.js';
import { GroupService } from '../group/group-service.js';
import { ScenarioAssembler } from '../overlay/scenario-assembler.js';
import { WorktreeManager } from '../planner/worktree-manager.js';
import { WorktreeSnapshotService } from '../planner/worktree-snapshot-service.js';
import { SkillService } from '../services/skill-service.js';

describe('M4 Challenger Daemon Regressions (AD-04, AD-07, AD-22, AD-30, AD-31)', () => {
  it('AD-07: live-PID guard blocks duplicate serve & preserves daemon.json while recovering from stale, corrupt, and reused-PID-dead-port daemon.json', async () => {
    const tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'ad-m4-chal-ad07-'));
    try {
      const sdLive = path.join(tmpRoot, 'live');
      const h1 = await startDaemonRuntime({ stateDir: sdLive, host: '127.0.0.1', port: 0 });
      try {
        const before = fs.readFileSync(path.join(sdLive, 'daemon.json'), 'utf8');
        await assert.rejects(
          () => startDaemonRuntime({ stateDir: sdLive, host: '127.0.0.1', port: 0 }),
          /already running/i,
        );
        const after = fs.readFileSync(path.join(sdLive, 'daemon.json'), 'utf8');
        assert.equal(after, before);
      } finally {
        await h1.shutdown();
      }

      const sdStale = path.join(tmpRoot, 'stale');
      initializeStateRoot(sdStale);
      fs.writeFileSync(
        path.join(sdStale, 'daemon.json'),
        JSON.stringify({
          pid: 99999999,
          host: '127.0.0.1',
          port: 59999,
          startedAt: '2026-12-06T00:00:00.000Z',
          version: '0.1.0',
        }),
      );
      const hStale = await startDaemonRuntime({ stateDir: sdStale, host: '127.0.0.1', port: 0 });
      await hStale.shutdown();

      const sdCorrupt = path.join(tmpRoot, 'corrupt');
      initializeStateRoot(sdCorrupt);
      fs.writeFileSync(path.join(sdCorrupt, 'daemon.json'), '{corrupt-json');
      const hCorrupt = await startDaemonRuntime({ stateDir: sdCorrupt, host: '127.0.0.1', port: 0 });
      await hCorrupt.shutdown();

      const sdReused = path.join(tmpRoot, 'reused');
      initializeStateRoot(sdReused);
      fs.writeFileSync(
        path.join(sdReused, 'daemon.json'),
        JSON.stringify({
          pid: process.pid,
          host: '127.0.0.1',
          port: 59998,
          startedAt: '2026-12-06T00:00:00.000Z',
          version: '0.1.0',
        }),
      );
      const hReused = await startDaemonRuntime({ stateDir: sdReused, host: '127.0.0.1', port: 0 });
      await hReused.shutdown();
    } finally {
      fs.rmSync(tmpRoot, { recursive: true, force: true, maxRetries: 10, retryDelay: 50 });
    }
  });

  it('AD-04: emits distinct daemonInstanceId across restarts and reconciles interrupted channel/group/agent runs on startup', async () => {
    const tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'ad-m4-chal-ad04-'));
    try {
      const h1 = await startDaemonRuntime({ stateDir: tmpRoot, host: '127.0.0.1', port: 0 });
      const res1 = await fetch(`${h1.address.baseUrl}/api/health`, {
        headers: { Authorization: `Bearer ${h1.daemonToken}` },
      });
      const health1 = (await res1.json()) as { daemonInstanceId: string };
      await h1.shutdown();

      const paths = resolveStatePaths(tmpRoot);
      const store = new SqliteStore({ dbPath: paths.dbPath });
      const bus = new EventBus({ eventsLog: store.repos.eventsLog, isStoreOpen: () => store.isOpen });
      const now = '2026-12-06T12:00:00.000Z';
      try {
        const ws = store.repos.workspaces.create({
          id: 'ws_ad04_chal',
          name: 'AD04',
          kind: 'virtual',
          repoPath: null,
          defaultBranch: null,
          createdAt: now,
          updatedAt: now,
        });
        const ch = store.repos.channels.create({
          id: 'ch_ad04_chal',
          workspaceId: ws.id,
          type: 'group',
          title: 'Group',
          createdAt: now,
          updatedAt: now,
        });
        store.repos.processRuns.create({
          id: 'run_ad04_chal',
          backend: 'process_group',
          command: ['node', '-v'],
          cwd: tmpRoot,
          logPath: path.join(tmpRoot, 'logs', 'run.log'),
          stderrPath: path.join(tmpRoot, 'logs', 'run.err'),
          pid: 999999,
          status: 'running',
          startedAt: now,
        });
        bus.publish({
          event_type: 'run.running',
          run_id: 'run_ad04_chal',
          workspace_id: ws.id,
          channel_id: ch.id,
          created_at: now,
          payload: { runId: 'run_ad04_chal', sessionId: 'sess_ad04_chal', adapterId: 'codex', status: 'running' },
        });
        bus.publishCanonicalAgentEvent(
          { type: 'turn_started', runId: 'run_ad04_chal', sessionId: 'sess_ad04_chal', timestamp: now, adapterId: 'codex' },
          { workspace_id: ws.id, channel_id: ch.id },
        );
        bus.publish({
          event_type: 'group.turn_state',
          run_id: 'run_ad04_chal',
          workspace_id: ws.id,
          channel_id: ch.id,
          created_at: now,
          payload: { channelId: ch.id, state: 'started', runId: 'run_ad04_chal', sessionId: 'sess_ad04_chal', adapterId: 'codex' },
        });
      } finally {
        await bus.close();
        store.close();
      }

      let bundleDispose: (() => Promise<void>) | undefined;
      const h2 = await startDaemonRuntime({
        stateDir: tmpRoot,
        host: '127.0.0.1',
        port: 0,
        configureServer: (ctx) => {
          const bundle = configureM5Server({
            ...ctx,
            baseUrlGetter: () => ctx.server.address?.baseUrl ?? '',
            autoScanNativeSessions: false,
          });
          bundleDispose = () => bundle.dispose();
          return { dispose: bundleDispose };
        },
      });
      try {
        const res2 = await fetch(`${h2.address.baseUrl}/api/health`, {
          headers: { Authorization: `Bearer ${h2.daemonToken}` },
        });
        const health2 = (await res2.json()) as { daemonInstanceId: string };
        assert.notEqual(health1.daemonInstanceId, health2.daemonInstanceId);

        const eventsRes = await fetch(`${h2.address.baseUrl}/api/events?after_seq=0&limit=100`, {
          headers: { Authorization: `Bearer ${h2.daemonToken}` },
        });
        const eventsBody = (await eventsRes.json()) as { events: Array<{ event_type: string; payload: Record<string, unknown> }> };
        assert.ok(eventsBody.events.some((e) => e.event_type === 'run.failed'));
        assert.ok(eventsBody.events.some((e) => e.event_type === 'agent.turn_failed'));
        assert.ok(eventsBody.events.some((e) => e.event_type === 'group.turn_state' && e.payload?.['state'] === 'idle'));
      } finally {
        await h2.shutdown();
      }
    } finally {
      fs.rmSync(tmpRoot, { recursive: true, force: true, maxRetries: 10, retryDelay: 50 });
    }
  });

  it('AD-22, AD-30 (F08), & AD-31 (A01): persists planner @mentions, excludes disabled skills in GroupService & ScenarioAssembler, and reports 16/15 all-protected worktree counts', async () => {
    const tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'ad-m4-chal-meta-'));
    const { paths } = initializeStateRoot(tmpRoot);
    const store = new SqliteStore({ dbPath: paths.dbPath });
    const bus = new EventBus({ eventsLog: store.repos.eventsLog, isStoreOpen: () => store.isOpen });
    const now = '2026-12-06T12:00:00.000Z';

    try {
      const ws = store.repos.workspaces.create({
        id: 'ws_meta',
        name: 'Meta',
        kind: 'git',
        repoPath: tmpRoot,
        defaultBranch: 'main',
        createdAt: now,
        updatedAt: now,
      });
      const planner = store.repos.rosterAgents.create({
        id: 'ag_m_plan',
        displayName: 'LeadPlanner',
        adapterId: 'codex',
        canDelegate: true,
        enabled: true,
        createdAt: now,
        updatedAt: now,
      });
      const spec = store.repos.rosterAgents.create({
        id: 'ag_m_spec',
        displayName: 'CodeSpec',
        adapterId: 'codex',
        canDelegate: false,
        enabled: true,
        createdAt: now,
        updatedAt: now,
      });
      const ch = store.repos.channels.create({
        id: 'ch_m_plan',
        workspaceId: ws.id,
        type: 'planner',
        title: 'Planner',
        plannerAgentId: planner.id,
        createdAt: now,
        updatedAt: now,
      });

      const skillSvc = new SkillService({
        statePaths: paths,
        skillsRepo: store.repos.skillsIndex,
        rosterRepo: store.repos.rosterAgents,
        withTransaction: store.withTransaction.bind(store),
        eventBus: bus,
      });
      const skOn = skillSvc.createSkill({ name: 'sk-on', description: 'On', contentMarkdown: '# On' });
      const skOff = skillSvc.createSkill({ name: 'sk-off', description: 'Off', contentMarkdown: '# Off' });
      skillSvc.updateSkill(skOff.id, { enabled: false });

      const groupSvc = new GroupService({
        withTransaction: store.withTransaction.bind(store),
        workspacesRepo: store.repos.workspaces,
        channelsRepo: store.repos.channels,
        channelMembersRepo: store.repos.channelMembers,
        messagesRepo: store.repos.messages,
        roomAgentSessionsRepo: store.repos.roomAgentSessions,
        rosterAgentsRepo: store.repos.rosterAgents,
        skillsIndexRepo: store.repos.skillsIndex,
        eventBus: bus,
        driverRunService: {} as never,
        envelopeRunner: {} as never,
        router: {} as never,
        isStoreOpen: () => store.isOpen,
        isPlannerCompatibleAdapter: () => true,
      });

      const posted = await groupSvc.postMessage(ch.id, {
        content: 'Ask @CodeSpec about /sk-on and /sk-off',
        mentionedSkillIds: [skOn.id, skOff.id],
      });
      assert.deepEqual(posted.mentionedAgentIds, [spec.id]);
      assert.deepEqual(posted.message.metadata.mentionedAgentIds, [spec.id]);
      assert.deepEqual(posted.message.metadata.mentionedSkillIds, [skOn.id]);

      const assembler = new ScenarioAssembler({
        statePaths: paths,
        scenariosRepo: store.repos.scenarioProfiles,
        memoryRepo: store.repos.assetsMemoryBlocks,
        mcpRepo: store.repos.assetsMcpServers,
        skillsRepo: store.repos.skillsIndex,
        rosterRepo: store.repos.rosterAgents,
        workspacesRepo: store.repos.workspaces,
        channelsRepo: store.repos.channels,
      });
      const assembled = assembler.assemble({
        runId: 'run_sk_chal',
        sessionId: 'sess_sk_chal',
        adapterId: 'codex',
        rootKind: 'sandboxes',
        workspaceId: ws.id,
        channelId: ch.id,
        rosterAgentId: spec.id,
        explicitSkillIds: [skOn.id, skOff.id],
        workspaceBound: false,
        trustMode: 'sandbox_smart',
      });
      assert.deepEqual(assembled.resolvedSkillRecords.map((s) => s.skillId), [skOn.id]);

      for (let i = 0; i < 16; i += 1) {
        const pinnedCh = store.repos.channels.create({
          id: `ch_pin_c_${i}`,
          workspaceId: ws.id,
          type: 'planner',
          title: `Pinned ${i}`,
          pinned: true,
          createdAt: now,
          updatedAt: now,
        });
        store.repos.worktreeSnapshots.create({
          id: `wt_pin_c_${i}`,
          workspaceId: ws.id,
          channelId: pinnedCh.id,
          worktreePath: path.join(paths.worktreesDir, `wt_c_${i}`),
          baseCommit: 'abc1234',
          state: 'active',
          lastUsedAt: now,
          createdAt: now,
        });
      }
      const wtSvc = new WorktreeSnapshotService({
        statePaths: paths,
        worktreeSnapshotsRepo: store.repos.worktreeSnapshots,
        worktreeManager: new WorktreeManager({ statePaths: paths }),
        workspacesRepo: store.repos.workspaces,
        executionPlansRepo: store.repos.executionPlans,
        subtasksRepo: store.repos.subtasks,
        channelsRepo: store.repos.channels,
        rosterAgentsRepo: store.repos.rosterAgents,
        eventBus: bus,
        isStoreOpen: () => store.isOpen,
      });
      const listRes = await wtSvc.listWorkspaceWorktrees(ws.id);
      assert.equal(listRes.activeCount, 16);
      assert.equal(listRes.maxSlots, 15);
      assert.equal(listRes.protectedCount, 16);
      assert.equal(listRes.reclaimableCount, 0);
    } finally {
      await bus.close();
      store.close();
      fs.rmSync(tmpRoot, { recursive: true, force: true, maxRetries: 10, retryDelay: 50 });
    }
  });
});
