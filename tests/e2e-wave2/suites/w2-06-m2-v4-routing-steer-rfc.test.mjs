import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { describe, it } from 'node:test';
import { startWave2Daemon } from '../harness/wave2-client.mjs';

describe('Wave 2 M2: ModelProbe, Specialist Direct Chat, 3-Tier Delegation, Mid-Flight Steer/Queue/Abort & Structured RFC E2E', () => {
  it('probes 4 executable drivers (claude excludes xhigh; codex/opencode/pi efforts) + 2 readonly integrations (cursor/antigravity)', async () => {
    const d = await startWave2Daemon({ label: 'm2-probe', seedAuth: true });

    try {
      // Seed isolated readonly Cursor & Antigravity config/db artifacts inside d.fakeHome
      const cursorConfig = path.join(d.fakeHome, '.cursor', 'mcp.json');
      fs.mkdirSync(path.dirname(cursorConfig), { recursive: true });
      fs.writeFileSync(cursorConfig, JSON.stringify({ mcpServers: {} }), 'utf8');

      const agyDir = path.join(d.fakeHome, '.gemini', 'antigravity');
      fs.mkdirSync(agyDir, { recursive: true });

      // Seed OpenCode config with JSONC + variants to exercise real config probe alongside `opencode models`
      const opencodeDir = path.join(d.fakeHome, '.config', 'opencode');
      fs.mkdirSync(opencodeDir, { recursive: true });
      fs.writeFileSync(
        path.join(opencodeDir, 'opencode.jsonc'),
        `{
          // JSONC comment should be stripped cleanly
          "model": "anthropic/claude-sonnet-4-5#thinking",
          "provider": {
            "anthropic": {
              "models": {
                "claude-sonnet-4-5": {
                  "variants": {
                    "thinking": {},
                    "high": {}
                  }
                }
              }
            }
          },
        }\n`,
        'utf8',
      );

      const firstRes = await d.api('GET', '/api/drivers/models?refresh=1');
      assert.equal(firstRes.status, 200);
      assert.equal(firstRes.json.cached, false);
      assert.equal(firstRes.json.engines.length, 4);
      assert.equal(firstRes.json.readonlyIntegrations.length, 2);

      const byAdapter = new Map(firstRes.json.engines.map((e) => [e.adapterId, e]));
      const claude = byAdapter.get('claude-code');
      const codex = byAdapter.get('codex');
      const opencode = byAdapter.get('opencode');
      const pi = byAdapter.get('pi');

      assert.ok(claude && claude.executable === true && claude.installed === true);
      assert.deepEqual(claude.supportedEfforts, ['low', 'medium', 'high']);
      assert.equal(claude.supportedEfforts.includes('xhigh'), false);

      assert.ok(codex && codex.executable === true && codex.installed === true);
      assert.equal(codex.supportedEfforts.includes('high'), true);
      assert.equal(codex.supportedEfforts.includes('xhigh'), true);

      assert.ok(opencode && opencode.executable === true && opencode.installed === true);
      assert.equal(opencode.supportedEfforts.includes('high'), true);
      assert.ok(opencode.models.includes('anthropic/claude-sonnet-4-5'));
      assert.ok(Array.isArray(opencode.modelVariants['anthropic/claude-sonnet-4-5']));

      assert.ok(pi && pi.executable === true && pi.installed === true);
      assert.equal(pi.supportedEfforts.includes('high'), true);
      assert.equal(pi.supportedEfforts.includes('xhigh'), true);
      assert.ok(pi.models.length >= 2);

      const bySource = new Map(firstRes.json.readonlyIntegrations.map((r) => [r.source, r]));
      const cursor = bySource.get('cursor');
      const antigravity = bySource.get('antigravity');
      assert.ok(cursor && cursor.executable === false && cursor.detected === true);
      assert.equal(cursor.configExists, true);
      assert.ok(antigravity && antigravity.executable === false && antigravity.detected === true);
      assert.equal(antigravity.dbExists, true);

      // Second call without refresh returns cached snapshot
      const cachedRes = await d.api('GET', '/api/drivers/models');
      assert.equal(cachedRes.status, 200);
      assert.equal(cachedRes.json.cached, true);
    } finally {
      await d.dispose();
    }
  });

  it('executes Specialist Direct Chat (canDelegate=false, incl. Pi) with zero ExecutionPlans and session reuse across turns', async () => {
    const d = await startWave2Daemon({ label: 'm2-direct', seedAuth: true });

    try {
      const repo = d.createGitRepo({ label: 'm2-direct-repo' });
      const ws = (
        await d.api('POST', '/api/workspaces', {
          name: 'M2 Direct WS',
          repoPath: repo.repoDir,
        })
      ).json.workspace;

      const piSpecialist = (
        await d.api('POST', '/api/roster-agents', {
          displayName: 'Pi Direct Specialist',
          adapterId: 'pi',
          canDelegate: false,
          model: 'anthropic/claude-sonnet-4-5',
          reasoningEffort: 'xhigh',
          personaPrompt: 'Respond directly without delegation.',
        })
      ).json.agent;
      assert.equal(piSpecialist.canDelegate, false);

      const ch = (
        await d.api('POST', `/api/workspaces/${ws.id}/channels`, {
          type: 'planner',
          title: 'Pi Direct Thread',
          plannerAgentId: null,
          defaultRoleId: piSpecialist.id,
          isolationMode: 'worktree',
        })
      ).json.channel;
      assert.equal(ch.plannerAgentId, null);
      assert.equal(ch.defaultRoleId, piSpecialist.id);

      // Turn 1: [scenario:resume-memory] seeds fact into Pi session.jsonl
      const post1 = await d.api('POST', `/api/channels/${ch.id}/messages`, {
        content: '[scenario:resume-memory] [remember:DIRECT_PI_TOKEN_42] Save this token',
      });
      assert.equal(post1.status, 201);
      assert.equal(post1.json.triggeredTurnLoop, true);

      await d.waitUntil(async () => {
        const res = await d.api('GET', `/api/channels/${ch.id}/messages`);
        return res.json.messages.some(
          (m) => m.senderType === 'agent' && m.content.includes('DIRECT_PI_TOKEN_42'),
        );
      }, { timeoutMs: 25_000, message: 'Pi Specialist direct turn 1 reply' });

      // Turn 2: Reuses existing Pi session without repeating [scenario:resume-memory]
      const post2 = await d.api('POST', `/api/channels/${ch.id}/messages`, {
        content: 'What token did I ask you to remember?',
      });
      assert.equal(post2.status, 201);

      const msgsAfterTurn2 = await d.waitUntil(async () => {
        const res = await d.api('GET', `/api/channels/${ch.id}/messages`);
        const agentMsgs = res.json.messages.filter((m) => m.senderType === 'agent');
        return agentMsgs.length >= 2 ? res.json.messages : null;
      }, { timeoutMs: 25_000, message: 'Pi Specialist direct turn 2 reply' });

      const agentMsgs = msgsAfterTurn2.filter((m) => m.senderType === 'agent');
      assert.equal(agentMsgs.length, 2);
      assert.match(agentMsgs[1].content, /Recalled from session/);
      assert.match(agentMsgs[1].content, /DIRECT_PI_TOKEN_42/);
      assert.equal(agentMsgs[0].metadata.effort, 'xhigh');

      // Zero ExecutionPlan rows created for Specialist Direct Chat
      const plansRes = await d.api('GET', `/api/workspaces/${ws.id}/plans`);
      assert.equal(plansRes.status, 200);
      assert.equal(plansRes.json.plans.length, 0);

      // Verify Pi session.jsonl under sandboxes/dir_<ch.id>_<agent.id> reused across both turns
      const directSandboxPiJsonl = path.join(
        d.stateDir,
        'sandboxes',
        `dir_${ch.id}_${piSpecialist.id}`,
        'pi-agent',
        'session.jsonl',
      );
      assert.equal(fs.existsSync(directSandboxPiJsonl), true);
      const userEntries = fs
        .readFileSync(directSandboxPiJsonl, 'utf8')
        .split('\n')
        .filter((l) => l.trim().length > 0)
        .map((l) => JSON.parse(l))
        .filter((e) => e.type === 'message' && e.message?.role === 'user');
      assert.equal(userEntries.length, 2);
    } finally {
      await d.dispose();
    }
  });

  it('executes 3-Tier Orchestrator Delegation: Tier-0 inline, Tier-1 delegate_subtask (no awaiting_approval), and Tier-2 propose_plan + autoApprovePlans + 409 DIRTY_WORKING_TREE recovery', async () => {
    const d = await startWave2Daemon({ label: 'm2-3tier', seedAuth: true });
    let wsCollector = null;

    try {
      wsCollector = await d.openWsReplayCollector({ afterSeq: 0 });
      const repo = d.createGitRepo({ label: 'm2-3tier-repo' });
      const ws = (
        await d.api('POST', '/api/workspaces', {
          name: 'M2 3-Tier WS',
          repoPath: repo.repoDir,
        })
      ).json.workspace;

      const planner = (
        await d.api('POST', '/api/roster-agents', {
          displayName: 'Tier Orchestrator',
          adapterId: 'claude-code',
          canDelegate: true,
        })
      ).json.agent;
      const worker = (
        await d.api('POST', '/api/roster-agents', {
          displayName: 'Tier Worker',
          adapterId: 'codex',
          canDelegate: false,
        })
      ).json.agent;

      const ch = (
        await d.api('POST', `/api/workspaces/${ws.id}/channels`, {
          type: 'planner',
          title: '3-Tier Orchestrator Thread',
          plannerAgentId: planner.id,
          defaultRoleId: planner.id,
        })
      ).json.channel;

      // --- Tier-0: Inline direct response (0 ExecutionPlans) ---
      await d.api('POST', `/api/channels/${ch.id}/messages`, {
        content: '[scenario:happy-chat] Summarize project architecture in one sentence',
      });
      await d.waitUntil(async () => {
        const res = await d.api('GET', `/api/channels/${ch.id}/messages`);
        return res.json.messages.some(
          (m) => m.senderType === 'agent' && m.content.includes('Hello from fake-claude!'),
        );
      }, { timeoutMs: 25_000, message: 'Tier-0 inline response' });

      const plansAfterTier0 = (await d.api('GET', `/api/workspaces/${ws.id}/plans`)).json.plans;
      assert.equal(plansAfterTier0.length, 0);

      // --- Tier-1: delegate_subtask -> running without awaiting_approval -> subtask executes -> wakes orchestrator ---
      // Ensure wakeup turn also runs tier1-delegate (wakeup prompt does not repeat user prompt marker)
      d.setScenario({
        'claude-code': { scenario: 'tier1-delegate' },
      });
      const postTier1 = await d.api('POST', `/api/channels/${ch.id}/messages`, {
        content: '[scenario:tier1-delegate] Delegate a quick single-file edit',
      });
      assert.equal(postTier1.status, 201);

      const tier1ReadyPlan = await d.waitUntil(async () => {
        const res = await d.api('GET', `/api/workspaces/${ws.id}/plans`);
        return res.json.plans.find((p) => p.status === 'ready_to_merge') ?? null;
      }, { timeoutMs: 35_000, message: 'Tier-1 plan ready_to_merge' });

      assert.ok(tier1ReadyPlan.summary.startsWith('[tier1] '));

      // Confirm it never emitted awaiting_approval status change
      const tier1StatusEvents = wsCollector.events.filter(
        (ev) =>
          ev.event_type === 'plan.status_changed' &&
          ev.payload?.planId === tier1ReadyPlan.id &&
          ev.payload?.status === 'awaiting_approval',
      );
      assert.equal(
        tier1StatusEvents.length,
        0,
        'Tier-1 delegate_subtask must NOT enter awaiting_approval',
      );
      assert.ok(
        wsCollector.events.some(
          (ev) =>
            ev.event_type === 'plan.planner_wakeup' &&
            ev.payload?.planId === tier1ReadyPlan.id,
        ),
        'Expected Tier-1 subtask completion to wake orchestrator',
      );

      const tier1Detail = (await d.api('GET', `/api/plans/${tier1ReadyPlan.id}`)).json;
      assert.equal(tier1Detail.subtasks.length, 1);
      assert.equal(tier1Detail.subtasks[0].status, 'merged');

      // Merge Tier-1 worktree cleanly before Tier-2 test
      const mergeTier1 = await d.api('POST', `/api/plans/${tier1ReadyPlan.id}/merge`, {
        strategy: 'merge_commit',
        cleanupWorktrees: true,
      });
      assert.equal(mergeTier1.status, 200);
      assert.equal(repo.exists('src/tier1-output.ts'), true);

      // --- Tier-2: propose_plan + autoApprovePlans + 409 DIRTY_WORKING_TREE non-blocking recovery ---
      repo.writeFile('uncommitted-note.txt', 'dirty working tree before autoApprove\n');
      const patchAuto = await d.api('PATCH', `/api/channels/${ch.id}`, {
        autoApprovePlans: true,
      });
      assert.equal(patchAuto.status, 200);
      assert.equal(patchAuto.json.channel.autoApprovePlans, true);

      d.setScenario({
        'claude-code': {
          scenario: 'planner-mcp',
          proposePlan: {
            title: 'Tier-2 AutoApprove Dirty Test',
            summary: 'Verify autoApprovePlans handles 409 DIRTY_WORKING_TREE gracefully',
            subtasks: [
              {
                id: 'st_t2_dirty',
                title: 'Edit feature file',
                prompt: '[scenario:worktree-edit] [edit:src/t2-feature.ts] Write tier-2 feature',
                assigneeRosterId: worker.id,
                allowPaths: ['src/t2-feature.ts'],
              },
            ],
          },
        },
      });

      await d.api('POST', `/api/channels/${ch.id}/messages`, {
        content: 'Propose Tier-2 plan while working tree is dirty',
      });

      const awaitingPlan = await d.waitUntil(async () => {
        const res = await d.api('GET', `/api/workspaces/${ws.id}/plans`);
        return res.json.plans.find((p) => p.status === 'awaiting_approval') ?? null;
      }, { timeoutMs: 25_000, message: 'Tier-2 awaiting_approval after dirty-tree autoApprove pause' });

      // Non-blocking recovery: system notice emitted & plan stays in awaiting_approval
      await d.waitUntil(async () => {
        const msgs = (await d.api('GET', `/api/channels/${ch.id}/messages`)).json.messages;
        return msgs.some(
          (m) =>
            m.senderType === 'system' &&
            m.metadata?.planId === awaitingPlan.id &&
            m.content.includes('dirty_snapshot'),
        );
      }, { timeoutMs: 15_000, message: 'system notice for 409 DIRTY_WORKING_TREE recovery' });

      // Explicit recovery approval using dirty_snapshot succeeds cleanly
      const approveDirty = await d.api('POST', `/api/plans/${awaitingPlan.id}/approve`, {
        baselineMode: 'dirty_snapshot',
      });
      assert.equal(approveDirty.status, 200);
      assert.equal(approveDirty.json.plan.baselineMode, 'dirty_snapshot');

      await d.waitUntil(async () => {
        const res = await d.api('GET', `/api/plans/${awaitingPlan.id}`);
        return res.json.plan.status === 'ready_to_merge';
      }, { timeoutMs: 35_000, message: 'Tier-2 plan ready_to_merge after dirty_snapshot recovery' });

      // Remove dirty file and verify autoApprovePlans approves automatically on clean repo
      fs.unlinkSync(path.join(repo.repoDir, 'uncommitted-note.txt'));
      const mergeT2Dirty = await d.api('POST', `/api/plans/${awaitingPlan.id}/merge`, {
        strategy: 'merge_commit',
        cleanupWorktrees: true,
      });
      assert.equal(mergeT2Dirty.status, 200);

      d.setScenario({
        'claude-code': {
          scenario: 'planner-mcp',
          proposePlan: {
            title: 'Tier-2 AutoApprove Clean Test',
            summary: 'Auto-approved plan on clean working tree',
            subtasks: [
              {
                id: 'st_t2_clean',
                title: 'Edit clean feature file',
                prompt: '[scenario:worktree-edit] [edit:src/t2-clean.ts] Write clean feature',
                assigneeRosterId: worker.id,
                allowPaths: ['src/t2-clean.ts'],
              },
            ],
          },
        },
      });

      await d.api('POST', `/api/channels/${ch.id}/messages`, {
        content: 'Propose Tier-2 plan on clean repo with autoApprovePlans=true',
      });

      const autoApprovedReady = await d.waitUntil(async () => {
        const res = await d.api('GET', `/api/workspaces/${ws.id}/plans`);
        return (
          res.json.plans.find(
            (p) => p.title === 'Tier-2 AutoApprove Clean Test' && p.status === 'ready_to_merge',
          ) ?? null
        );
      }, { timeoutMs: 35_000, message: 'Tier-2 clean plan auto-approved to ready_to_merge' });

      assert.ok(autoApprovedReady.approvedAt !== null);
    } finally {
      if (wsCollector) {
        await wsCollector.close();
      }
      await d.dispose();
    }
  });

  it('verifies Mid-Flight Steer (native on claude/codex/opencode; abort_resume on pi), Queue FIFO auto-dispatch, and Abort cleanup', async () => {
    const d = await startWave2Daemon({ label: 'm2-steer', seedAuth: true });
    let wsCollector = null;

    try {
      wsCollector = await d.openWsReplayCollector({ afterSeq: 0 });
      const repo = d.createGitRepo({ label: 'm2-steer-repo' });
      const ws = (
        await d.api('POST', '/api/workspaces', {
          name: 'M2 Steer WS',
          repoPath: repo.repoDir,
        })
      ).json.workspace;

      const specs = {};
      for (const adapterId of ['claude-code', 'codex', 'opencode', 'pi']) {
        specs[adapterId] = (
          await d.api('POST', '/api/roster-agents', {
            displayName: `Spec ${adapterId}`,
            adapterId,
            canDelegate: false,
          })
        ).json.agent;
      }
      const orch = (
        await d.api('POST', '/api/roster-agents', {
          displayName: 'Abort Orchestrator',
          adapterId: 'claude-code',
          canDelegate: true,
        })
      ).json.agent;

      const startMidflightAndSteer = async (adapterId, expectedMode, expectedReplySubstring) => {
        const ch = (
          await d.api('POST', `/api/workspaces/${ws.id}/channels`, {
            type: 'planner',
            title: `Steer ${adapterId}`,
            plannerAgentId: null,
            defaultRoleId: specs[adapterId].id,
          })
        ).json.channel;

        const postRes = await d.api('POST', `/api/channels/${ch.id}/messages`, {
          content: `[scenario:midflight-steer] Start ${adapterId} run`,
        });
        assert.equal(postRes.status, 201);

        // Wait until first delta has streamed so driver turn is mid-flight
        await wsCollector.waitForEvent(
          (ev) => ev.event_type === 'agent.text_delta' && ev.channel_id === ch.id,
          20_000,
        );

        const steerRes = await d.api('POST', `/api/channels/${ch.id}/steer`, {
          prompt: `[scenario:midflight-steer] Pivot ${adapterId} now`,
        });
        assert.equal(steerRes.status, 200, `Expected 200 steer for ${adapterId}, got ${JSON.stringify(steerRes.json)}`);
        assert.equal(steerRes.json.adapterId, adapterId);
        assert.equal(steerRes.json.mode, expectedMode);
        if (expectedMode === 'native') {
          assert.equal(steerRes.json.newRunId, null);
        } else {
          assert.ok(steerRes.json.newRunId);
        }

        await d.waitUntil(async () => {
          const msgs = (await d.api('GET', `/api/channels/${ch.id}/messages`)).json.messages;
          return msgs.some(
            (m) => m.senderType === 'agent' && m.content.includes(expectedReplySubstring),
          );
        }, { timeoutMs: 25_000, message: `steered completion for ${adapterId}` });

        return ch;
      };

      // 1. Native Steer on claude-code, codex app-server, opencode serve; abort_resume on pi
      await startMidflightAndSteer('claude-code', 'native', 'Steered response: Pivot claude-code now');
      await startMidflightAndSteer('codex', 'native', 'Steered codex response: Pivot codex now');
      await startMidflightAndSteer('opencode', 'native', 'Steered opencode response: Pivot opencode now');
      await startMidflightAndSteer('pi', 'abort_resume', 'Steered pi response');

      // 2. Queue FIFO auto-dispatch + channel.queue_updated WS event
      const qCh = (
        await d.api('POST', `/api/workspaces/${ws.id}/channels`, {
          type: 'planner',
          title: 'Queue FIFO Thread',
          plannerAgentId: null,
          defaultRoleId: specs['claude-code'].id,
        })
      ).json.channel;

      await d.api('POST', `/api/channels/${qCh.id}/messages`, {
        content: '[scenario:midflight-steer] Active turn before queue',
      });
      await wsCollector.waitForEvent(
        (ev) => ev.event_type === 'agent.text_delta' && ev.channel_id === qCh.id,
        20_000,
      );

      const q1 = await d.api('POST', `/api/channels/${qCh.id}/queue`, { content: 'FIFO First' });
      assert.equal(q1.status, 201);
      assert.equal(q1.json.position, 1);
      assert.equal(q1.json.queuedCount, 1);

      const q2 = await d.api('POST', `/api/channels/${qCh.id}/queue`, { content: 'FIFO Second' });
      assert.equal(q2.status, 201);
      assert.equal(q2.json.position, 2);
      assert.equal(q2.json.queuedCount, 2);

      await wsCollector.waitForEvent(
        (ev) =>
          ev.event_type === 'channel.queue_updated' &&
          ev.channel_id === qCh.id &&
          ev.payload?.queuedCount === 2,
        10_000,
      );

      // Complete Turn 1 via steer -> Q1 & Q2 auto-dispatch strictly FIFO
      const finishTurn1 = await d.api('POST', `/api/channels/${qCh.id}/steer`, {
        prompt: 'Finish active turn',
      });
      assert.equal(finishTurn1.status, 200);

      const qMsgs = await d.waitUntil(async () => {
        const msgs = (await d.api('GET', `/api/channels/${qCh.id}/messages`)).json.messages;
        const agentMsgs = msgs.filter((m) => m.senderType === 'agent');
        return agentMsgs.length >= 3 ? agentMsgs : null;
      }, { timeoutMs: 30_000, message: 'Queue FIFO auto-dispatch completion' });

      assert.match(qMsgs[0].content, /Finish active turn/);
      assert.match(qMsgs[1].content, /FIFO First/);
      assert.match(qMsgs[2].content, /FIFO Second/);

      // 3. Abort clears queue & terminates active turn cleanly
      const abortCh = (
        await d.api('POST', `/api/workspaces/${ws.id}/channels`, {
          type: 'planner',
          title: 'Abort Cleanup Thread',
          plannerAgentId: orch.id,
          defaultRoleId: orch.id,
        })
      ).json.channel;

      await d.api('POST', `/api/channels/${abortCh.id}/messages`, {
        content: '[scenario:hang] Hanging primary turn',
      });
      await wsCollector.waitForEvent(
        (ev) => ev.event_type === 'agent.text_delta' && ev.channel_id === abortCh.id,
        20_000,
      );

      const qBeforeAbort = await d.api('POST', `/api/channels/${abortCh.id}/queue`, {
        content: 'Should be discarded on abort',
      });
      assert.equal(qBeforeAbort.status, 201);

      const abortRes = await d.api('POST', `/api/channels/${abortCh.id}/abort`, {});
      assert.equal(abortRes.status, 200);
      assert.equal(abortRes.json.channelId, abortCh.id);
      assert.equal(abortRes.json.clearedQueueCount, 1);
      assert.equal(abortRes.json.status, 'aborted');
      assert.ok(abortRes.json.abortedRunIds.length >= 1);

      // Verify discarded queued message never runs
      await new Promise((r) => setTimeout(r, 300));
      const abortMsgs = (await d.api('GET', `/api/channels/${abortCh.id}/messages`)).json.messages;
      assert.equal(
        abortMsgs.some((m) => m.content.includes('Should be discarded on abort')),
        false,
      );
    } finally {
      if (wsCollector) {
        await wsCollector.close();
      }
      await d.dispose();
    }
  });

  it('executes Structured RFC Review Room (debate/audit/roundtable, stanceRole, rebuttalTarget) -> rfc-synthesize (confirmed + rfc.consensus_locked) -> plans/from-rfc inheriting scenario & isolation', async () => {
    const d = await startWave2Daemon({ label: 'm2-rfc', seedAuth: true });
    let wsCollector = null;

    try {
      wsCollector = await d.openWsReplayCollector({ afterSeq: 0 });
      const repo = d.createGitRepo({ label: 'm2-rfc-repo' });
      const ws = (
        await d.api('POST', '/api/workspaces', {
          name: 'M2 RFC WS',
          repoPath: repo.repoDir,
        })
      ).json.workspace;

      const scenariosRes = await d.api('GET', '/api/scenarios');
      assert.equal(scenariosRes.status, 200);
      assert.ok(scenariosRes.json.scenarios.length > 0);
      const scenarioId = scenariosRes.json.scenarios[0].id;

      const blue = (
        await d.api('POST', '/api/roster-agents', {
          displayName: 'Blue Architect',
          adapterId: 'claude-code',
          canDelegate: false,
        })
      ).json.agent;
      const red = (
        await d.api('POST', '/api/roster-agents', {
          displayName: 'Red Auditor',
          adapterId: 'codex',
          canDelegate: false,
        })
      ).json.agent;
      const orchestrator = (
        await d.api('POST', '/api/roster-agents', {
          displayName: 'RFC Handoff Lead',
          adapterId: 'claude-code',
          canDelegate: true,
        })
      ).json.agent;

      // Pre-existing planner thread to prove POST /api/plans/from-rfc creates a NEW thread
      const existingThread = (
        await d.api('POST', `/api/workspaces/${ws.id}/channels`, {
          type: 'planner',
          title: 'Pre-existing Thread',
          plannerAgentId: orchestrator.id,
        })
      ).json.channel;

      const rfcRoom = (
        await d.api('POST', `/api/workspaces/${ws.id}/channels`, {
          type: 'group',
          title: 'Security Gateway RFC',
          rfcRule: 'debate',
          maxAutoTurns: 2,
          activeScenarioId: scenarioId,
          isolationMode: 'local',
          members: [
            { rosterAgentId: blue.id, roleInRoom: 'Blue Lead', stanceRole: '蓝军立项主笔' },
            { rosterAgentId: red.id, roleInRoom: 'Red Team', stanceRole: '红军反方质询' },
          ],
        })
      ).json.channel;
      assert.equal(rfcRoom.rfcRule, 'debate');

      // Verify switching rfcRule across debate / audit / roundtable
      for (const nextRule of ['audit', 'roundtable', 'debate']) {
        const patched = await d.api('PATCH', `/api/channels/${rfcRoom.id}`, { rfcRule: nextRule });
        assert.equal(patched.status, 200);
        assert.equal(patched.json.channel.rfcRule, nextRule);
      }

      // Deterministic L1 routing between blue and red during debate
      d.setScenario({
        'claude-code': {
          scenario: 'group-route',
          replyText: JSON.stringify({
            nextSpeakerIds: [red.id],
            shouldPauseForUser: false,
            reason: 'Red Auditor should challenge Blue Architect',
          }),
        },
      });

      const postRfc = await d.api('POST', `/api/channels/${rfcRoom.id}/messages`, {
        content: '[scenario:rfc-debate-synthesize] @Blue Architect Evaluate stateless JWT vs opaque token',
      });
      assert.equal(postRfc.status, 201);

      const rfcMsgs = await d.waitUntil(async () => {
        const res = await d.api('GET', `/api/channels/${rfcRoom.id}/messages`);
        const agentTurns = res.json.messages.filter((m) => m.senderType === 'agent');
        return agentTurns.length >= 2 ? res.json.messages : null;
      }, { timeoutMs: 25_000, message: 'RFC debate turns completed' });

      const agentTurns = rfcMsgs.filter((m) => m.senderType === 'agent');
      assert.ok(
        agentTurns.some((m) => m.metadata?.rebuttalTarget !== undefined),
        'Expected rebuttalTarget metadata on RFC debate message',
      );
      assert.ok(
        agentTurns.some(
          (m) =>
            m.metadata?.stanceRole === '蓝军立项主笔' ||
            m.metadata?.stanceRole === '红军反方质询',
        ),
        'Expected stanceRole metadata on RFC agent turns',
      );
      assert.ok(
        agentTurns.every((m) => !m.content.includes('[rebuttal:')),
        'Raw [rebuttal:...] tag must be stripped from persisted message body',
      );

      // Synthesize & lock RFC consensus
      const synthRes = await d.api('POST', `/api/channels/${rfcRoom.id}/rfc-synthesize`, {
        title: 'Locked Security Gateway RFC',
        lock: true,
      });
      assert.equal(synthRes.status, 200);
      assert.equal(synthRes.json.channelId, rfcRoom.id);
      assert.equal(synthRes.json.card.status, 'confirmed');
      assert.equal(synthRes.json.consensusLocked, true);
      assert.equal(synthRes.json.rfcRule, 'debate');

      await wsCollector.waitForEvent(
        (ev) =>
          ev.event_type === 'rfc.consensus_locked' &&
          ev.channel_id === rfcRoom.id &&
          ev.payload?.requirementCardId === synthRes.json.card.id,
        10_000,
      );

      // One-click handoff -> new planner thread inheriting activeScenarioId & isolationMode
      const fromRfcRes = await d.api('POST', '/api/plans/from-rfc', {
        requirementCardId: synthRes.json.card.id,
        plannerAgentId: orchestrator.id,
        title: 'Security Gateway Execution',
        startPlannerTurn: false,
      });
      assert.equal(fromRfcRes.status, 201);
      assert.notEqual(fromRfcRes.json.plannerChannel.id, existingThread.id);
      assert.equal(fromRfcRes.json.plannerChannel.title, 'Security Gateway Execution');
      assert.equal(fromRfcRes.json.inheritedScenarioId, scenarioId);
      assert.equal(fromRfcRes.json.plannerChannel.activeScenarioId, scenarioId);
      assert.equal(fromRfcRes.json.plannerChannel.isolationMode, 'local');
      assert.equal(fromRfcRes.json.card.status, 'handed_off');
      assert.equal(
        fromRfcRes.json.card.targetPlannerChannelId,
        fromRfcRes.json.plannerChannel.id,
      );

      // Verify bidirectional provenance messages
      const rfcMsgsAfter = (await d.api('GET', `/api/channels/${rfcRoom.id}/messages`)).json.messages;
      assert.ok(
        rfcMsgsAfter.some(
          (m) =>
            m.senderType === 'system' &&
            m.metadata?.requirementCardId === synthRes.json.card.id &&
            m.content.includes(fromRfcRes.json.plannerChannel.id),
        ),
        'Expected source RFC room to contain bidirectional provenance link to target planner thread',
      );

      const plannerMsgs = (
        await d.api('GET', `/api/channels/${fromRfcRes.json.plannerChannel.id}/messages`)
      ).json.messages;
      assert.ok(
        plannerMsgs.some(
          (m) =>
            m.id === fromRfcRes.json.handoffMessage.id &&
            m.metadata?.requirementCardId === synthRes.json.card.id,
        ),
        'Expected target planner thread to contain handed-off RequirementCard provenance message',
      );
    } finally {
      if (wsCollector) {
        await wsCollector.close();
      }
      await d.dispose();
    }
  });
});
