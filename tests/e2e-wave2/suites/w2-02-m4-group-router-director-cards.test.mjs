import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { describe, it } from 'node:test';
import { startWave2Daemon } from '../harness/wave2-client.mjs';

describe('Wave 2 M4: GroupRoom Templates, Modes, L0/L1 Routing, Director Cues, Delta Envelopes & Requirement Cards E2E', () => {
  it('verifies GroupRoom modes, L0/L1 routing, safety valve pause/continue, Director Cue, delta session reuse, read-only/toolless enforcement, and RequirementCard handoff', async () => {
    const d = await startWave2Daemon({
      label: 'm4',
      seedAuth: true,
      initialScenario: {
        'claude-code': { scenario: 'group-route' },
        codex: { scenario: 'happy-chat' },
        pi: { scenario: 'happy-tools' },
      },
    });
    let wsCollector = null;

    try {
      wsCollector = await d.openWsReplayCollector({ afterSeq: 0 });

      // Ensure Doctor report is cached so GroupRouter L1 selects claude-code deterministically
      const doctorRes = await d.api('GET', '/api/doctor');
      assert.equal(doctorRes.status, 200);
      assert.equal(
        doctorRes.json.adapters.find((a) => a.adapterId === 'claude-code')?.installed,
        true,
      );

      const repo = d.createGitRepo({ label: 'm4-main' });
      const wsRes = await d.api('POST', '/api/workspaces', {
        name: 'M4 Main Workspace',
        repoPath: repo.repoDir,
      });
      assert.equal(wsRes.status, 201);
      const ws = wsRes.json.workspace;

      // Create RosterAgents: Critic (pi), Architect (codex), Planner (claude-code)
      const criticRes = await d.api('POST', '/api/roster-agents', {
        displayName: 'Critic',
        specialtySummary: 'Code inspection and edge-case review',
        adapterId: 'pi',
      });
      assert.equal(criticRes.status, 201);
      const critic = criticRes.json.agent;

      const architectRes = await d.api('POST', '/api/roster-agents', {
        displayName: 'Architect',
        specialtySummary: 'System design and contracts',
        adapterId: 'codex',
      });
      assert.equal(architectRes.status, 201);
      const architect = architectRes.json.agent;

      // Deterministically route L1 group-route turns to critic.id regardless of random UUID sort order
      d.setScenario({
        'claude-code': {
          scenario: 'group-route',
          replyText: JSON.stringify({
            nextSpeakerIds: [critic.id],
            shouldPauseForUser: false,
            reason: 'Critic should inspect README.md',
          }),
        },
        codex: { scenario: 'happy-chat' },
        pi: { scenario: 'happy-tools' },
      });

      const plannerAgentRes = await d.api('POST', '/api/roster-agents', {
        displayName: 'Planner',
        specialtySummary: 'Task decomposition',
        adapterId: 'claude-code',
      });
      assert.equal(plannerAgentRes.status, 201);
      const plannerAgent = plannerAgentRes.json.agent;

      // Create PlannerChannel & GroupRoom from template
      const plannerChRes = await d.api('POST', `/api/workspaces/${ws.id}/channels`, {
        type: 'planner',
        title: '# Main Planner',
        plannerAgentId: plannerAgent.id,
      });
      assert.equal(plannerChRes.status, 201);
      const plannerChannel = plannerChRes.json.channel;

      const roomRes = await d.api('POST', `/api/workspaces/${ws.id}/channels`, {
        type: 'group',
        title: '# Design Review',
        templateId: 'tpl_tech_proposal_review',
        maxAutoTurns: 2,
        members: [
          { rosterAgentId: critic.id, roleInRoom: 'Inspector' },
          { rosterAgentId: architect.id, roleInRoom: 'Lead Architect' },
        ],
      });
      assert.equal(roomRes.status, 201);
      const room = roomRes.json.channel;
      assert.equal(room.roomMode, 'consensus');
      assert.equal(room.maxAutoTurns, 2);

      // Mode switching across consensus / debate / roleplay
      for (const nextMode of ['debate', 'roleplay', 'consensus']) {
        const patchMode = await d.api('PATCH', `/api/channels/${room.id}`, { roomMode: nextMode });
        assert.equal(patchMode.status, 200);
        assert.equal(patchMode.json.channel.roomMode, nextMode);
      }

      // 1. User posts @Architect -> Turn 1 L0 (@mention) -> Architect (codex); Turn 2 L1 (fake-claude) -> Critic (pi, happy-tools); then safety valve pauses
      const post1 = await d.api('POST', `/api/channels/${room.id}/messages`, {
        content: '@Architect Please review our authentication module and check README.md',
      });
      assert.equal(post1.status, 201);
      assert.equal(post1.json.triggeredTurnLoop, true);
      assert.deepEqual(post1.json.mentionedAgentIds, [architect.id]);
      assert.equal(post1.json.autoTurnsRemaining, 2);

      await wsCollector.waitForEvent(
        (ev) => ev.event_type === 'group.paused_for_user' && ev.channel_id === room.id,
        25_000,
      );

      const detail1 = await d.api('GET', `/api/channels/${room.id}`);
      assert.equal(detail1.status, 200);
      assert.equal(detail1.json.channel.isPausedForUser, true);
      assert.equal(detail1.json.channel.autoTurnsRemaining, 0);
      assert.equal(detail1.json.sessions.length, 2);

      const msgs1 = (await d.api('GET', `/api/channels/${room.id}/messages`)).json.messages;
      assert.equal(msgs1.length, 3); // user + Architect + Critic
      assert.equal(msgs1[1].senderAgentId, architect.id);
      assert.equal(msgs1[2].senderAgentId, critic.id);
      assert.ok(
        Array.isArray(msgs1[2].metadata?.inspectedFiles) &&
          msgs1[2].metadata.inspectedFiles.includes('README.md'),
        `Expected Critic metadata.inspectedFiles to include README.md, got ${JSON.stringify(msgs1[2].metadata)}`,
      );
      assert.equal(repo.statusPorcelain(), '', 'Git repo must remain strictly clean during GroupRoom read-only inspection');

      // Verify both L0 and L1 routing decisions occurred
      const routingEvents = wsCollector.events.filter(
        (ev) => ev.event_type === 'group.routing_decision' && ev.channel_id === room.id,
      );
      assert.ok(
        routingEvents.some((ev) => ev.payload?.tier === 'L0'),
        'Expected L0 routing decision',
      );
      assert.ok(
        routingEvents.some((ev) => ev.payload?.tier === 'L1'),
        `Expected L1 Warm Router decision, got tiers: ${routingEvents.map((e) => e.payload?.tier).join(', ')}`,
      );

      // 2. Post Director Cue (triggerTurnLoop: false) + Continue 1 turn -> Critic reuses session with incremental delta envelope
      const dirRes = await d.api('POST', `/api/channels/${room.id}/director`, {
        content: 'Stage cue: focus strictly on token rotation and README.md',
        triggerTurnLoop: false,
      });
      assert.equal(dirRes.status, 201);
      assert.equal(dirRes.json.triggeredTurnLoop, false);
      assert.equal(dirRes.json.message.senderType, 'director');

      const pausedEventsBeforeContinue = wsCollector.events.filter(
        (ev) => ev.event_type === 'group.paused_for_user' && ev.channel_id === room.id,
      ).length;

      const contRes = await d.api('POST', `/api/channels/${room.id}/continue`, { turns: 1 });
      assert.equal(contRes.status, 202);
      assert.equal(contRes.json.triggeredTurnLoop, true);
      assert.equal(contRes.json.channel.autoTurnsRemaining, 1);

      await d.waitUntil(async () => {
        const pausedCount = wsCollector.events.filter(
          (ev) => ev.event_type === 'group.paused_for_user' && ev.channel_id === room.id,
        ).length;
        if (pausedCount <= pausedEventsBeforeContinue) {
          return false;
        }
        const mRes = await d.api('GET', `/api/channels/${room.id}/messages`);
        return mRes.json.messages.length === 5; // +director + Critic
      }, { message: 'Continue turn completion and re-pause' });

      const detail2 = await d.api('GET', `/api/channels/${room.id}`);
      assert.equal(detail2.json.sessions.length, 2);
      const criticSession = detail2.json.sessions.find((s) => s.rosterAgentId === critic.id);
      assert.ok(criticSession?.sandboxPath, 'Expected Critic RoomAgentSession sandboxPath');

      // Inspect Critic's Pi session.jsonl to verify session reuse and incremental delta envelope
      const piSessionJsonlPath = path.join(criticSession.sandboxPath, 'pi-agent', 'session.jsonl');
      assert.equal(fs.existsSync(piSessionJsonlPath), true);
      const piUserPrompts = fs
        .readFileSync(piSessionJsonlPath, 'utf8')
        .split('\n')
        .filter((l) => l.trim().length > 0)
        .map((l) => JSON.parse(l))
        .filter((entry) => entry.type === 'message' && entry.message?.role === 'user')
        .map((entry) => entry.message.content.map((c) => c.text ?? '').join('\n'));
      assert.equal(piUserPrompts.length, 2, `Expected 2 user prompt envelopes in reused Pi session, got ${piUserPrompts.length}`);
      assert.match(piUserPrompts[0], /\[User\]: @Architect/);
      assert.doesNotMatch(piUserPrompts[0], /Stage cue: focus strictly on token rotation/);
      assert.match(piUserPrompts[1], /\[🎬 Director\]: Stage cue: focus strictly on token rotation/);
      assert.doesNotMatch(
        piUserPrompts[1],
        /\[User\]: @Architect Please review/,
        'Delta envelope on turn 2 must NOT re-send already-seen turn 1 messages',
      );

      // 3. Verify toolless mode on repo-less workspace AND read-only mutation rejection on disposable git workspace
      const repoLessWs = (
        await d.api('POST', '/api/workspaces', { name: 'M4 RepoLess', repoPath: null })
      ).json.workspace;
      const toollessRoom = (
        await d.api('POST', `/api/workspaces/${repoLessWs.id}/channels`, {
          type: 'group',
          title: '# Toolless Roundtable',
          roomMode: 'roleplay',
          members: [{ rosterAgentId: critic.id }],
        })
      ).json.channel;

      await d.api('POST', `/api/channels/${toollessRoom.id}/messages`, {
        content: '@Critic Summarize without tools',
      });
      await wsCollector.waitForEvent(
        (ev) => ev.event_type === 'group.paused_for_user' && ev.channel_id === toollessRoom.id,
        15_000,
      );
      const toollessMsgs = (await d.api('GET', `/api/channels/${toollessRoom.id}/messages`)).json.messages;
      assert.equal(toollessMsgs.length, 2);
      assert.match(toollessMsgs[1].content, /Tools disabled/);
      assert.equal(toollessMsgs[1].metadata?.inspectedFiles, undefined);

      // Read-only mutation guard in git-bound GroupRoom
      const roRepo = d.createGitRepo({ label: 'm4-ro-guard' });
      const roWs = (
        await d.api('POST', '/api/workspaces', { name: 'M4 RO Guard WS', repoPath: roRepo.repoDir })
      ).json.workspace;
      const roRoom = (
        await d.api('POST', `/api/workspaces/${roWs.id}/channels`, {
          type: 'group',
          title: '# RO Guard Room',
          members: [{ rosterAgentId: architect.id }],
        })
      ).json.channel;
      await d.api('POST', `/api/channels/${roRoom.id}/messages`, {
        content: '@Architect [scenario:worktree-edit] [edit:src/illegal.ts] Attempt write in group room',
      });
      await wsCollector.waitForEvent(
        (ev) =>
          ev.event_type === 'group.turn_state' &&
          ev.channel_id === roRoom.id &&
          ev.payload?.state === 'failed',
        15_000,
      );
      const roMsgs = (await d.api('GET', `/api/channels/${roRoom.id}/messages`)).json.messages;
      assert.equal(roMsgs.length, 2, 'Expected original user message plus system error notice');
      assert.equal(roMsgs[0].senderType, 'user');
      assert.equal(
        roMsgs.some((m) => m.senderType === 'agent'),
        false,
        'Failed readOnly mutation must NOT persist any senderType==="agent" message',
      );
      const roSystemMsgs = roMsgs.filter((m) => m.senderType === 'system');
      assert.equal(
        roSystemMsgs.length,
        1,
        'Failed readOnly mutation must persist a senderType==="system" error notice',
      );
      assert.equal(roSystemMsgs[0].senderAgentId, null);
      assert.match(roSystemMsgs[0].content, /Architect/);
      assert.match(roSystemMsgs[0].content, /回复失败/);

      // 4. Requirement Card extraction -> PATCH -> Handoff into PlannerChannel
      d.setScenario({
        'claude-code': { scenario: 'extract-requirement-card' },
        codex: { scenario: 'happy-chat' },
        pi: { scenario: 'happy-tools' },
      });

      const extractRes = await d.api('POST', `/api/channels/${room.id}/extract-requirement`, {
        title: 'Token Rotation Spec',
      });
      assert.equal(extractRes.status, 201);
      const card = extractRes.json.card;
      assert.equal(card.title, 'Token Rotation Spec');
      assert.equal(card.status, 'draft');
      assert.ok(
        card.relatedCodePaths.includes('README.md'),
        `Expected relatedCodePaths to preserve inspected README.md, got ${JSON.stringify(card.relatedCodePaths)}`,
      );

      const patchCardRes = await d.api('PATCH', `/api/requirement-cards/${card.id}`, {
        status: 'confirmed',
        agreedDecisions: ['Rotate tokens every 24h using HS256'],
      });
      assert.equal(patchCardRes.status, 200);
      assert.equal(patchCardRes.json.card.status, 'confirmed');
      assert.deepEqual(patchCardRes.json.card.agreedDecisions, ['Rotate tokens every 24h using HS256']);

      const handoffRes = await d.api('POST', `/api/requirement-cards/${card.id}/handoff`, {
        targetPlannerChannelId: plannerChannel.id,
        startPlannerTurn: false,
      });
      assert.equal(handoffRes.status, 200);
      assert.equal(handoffRes.json.card.status, 'handed_off');
      assert.equal(handoffRes.json.plannerChannel.id, plannerChannel.id);
      assert.equal(handoffRes.json.handoffMessage.channelId, plannerChannel.id);

      const plannerMsgs = (await d.api('GET', `/api/channels/${plannerChannel.id}/messages`)).json.messages;
      assert.ok(
        plannerMsgs.some((m) => m.id === handoffRes.json.handoffMessage.id && m.content.includes(card.id)),
        'PlannerChannel must contain the handed-off RequirementCard message',
      );
    } finally {
      if (wsCollector) {
        await wsCollector.close();
      }
      await d.dispose();
    }
  });
});
