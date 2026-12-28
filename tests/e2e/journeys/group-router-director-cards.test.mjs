import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { describe, it } from 'node:test';
import { startWave2Daemon } from '../harness/journey-client.mjs';

describe('Wave 2 M4: OpenMaus Group Chat (L0 @mention/@所有人, member/auto modes, L1 router, teammate relay & read-only permissions) E2E', () => {
  it('verifies OpenMaus Group Chat L0/L1 routing, defaultResponderMode switching, delta session reuse, project read-only vs virtual toolless mode, and teammate relay', async () => {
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

      // Create RosterAgents: Critic (pi), Architect (codex)
      const criticRes = await d.api('POST', '/api/roster-agents', {
        displayName: 'Critic',
        specialtySummary: 'Code inspection and edge-case review',
        adapterId: 'pi',
        canDelegate: false,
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

      // Deterministically route OpenMaus L1 auto-route turns to critic.id
      d.setScenario({
        'claude-code': {
          scenario: 'group-route',
          replyText: JSON.stringify({
            target: critic.id,
            confidence: 'high',
            reason: 'Critic should inspect README.md',
          }),
        },
        codex: { scenario: 'happy-chat' },
        pi: { scenario: 'happy-tools' },
      });

      const roomRes = await d.api('POST', `/api/workspaces/${ws.id}/channels`, {
        type: 'group',
        title: '# Design Review',
        defaultResponderMode: 'auto',
        members: [
          { rosterAgentId: critic.id, roleInRoom: 'Inspector' },
          { rosterAgentId: architect.id, roleInRoom: 'Lead Architect' },
        ],
      });
      assert.equal(roomRes.status, 201);
      const room = roomRes.json.channel;
      assert.equal(room.defaultResponderMode, 'auto');
      assert.equal(room.defaultResponderMemberId, null);

      // Switch defaultResponderMode -> 'member' -> back to 'auto'
      const patchMember = await d.api('PATCH', `/api/channels/${room.id}`, {
        defaultResponderMode: 'member',
        defaultResponderMemberId: architect.id,
      });
      assert.equal(patchMember.status, 200);
      assert.equal(patchMember.json.channel.defaultResponderMode, 'member');
      assert.equal(patchMember.json.channel.defaultResponderMemberId, architect.id);

      const patchAuto = await d.api('PATCH', `/api/channels/${room.id}`, {
        defaultResponderMode: 'auto',
        defaultResponderMemberId: null,
      });
      assert.equal(patchAuto.status, 200);
      assert.equal(patchAuto.json.channel.defaultResponderMode, 'auto');

      // 1. User posts @Architect -> L0 @mention routes directly to Architect (codex), then idle
      const post1 = await d.api('POST', `/api/channels/${room.id}/messages`, {
        content: '@Architect Please review our authentication module',
      });
      assert.equal(post1.status, 201);
      assert.equal(post1.json.triggeredTurnLoop, true);
      assert.deepEqual(post1.json.mentionedAgentIds, [architect.id]);

      await wsCollector.waitForEvent(
        (ev) =>
          ev.event_type === 'group.turn_state' &&
          ev.channel_id === room.id &&
          ev.payload?.state === 'idle',
        25_000,
      );

      const msgs1 = (await d.api('GET', `/api/channels/${room.id}/messages`)).json.messages;
      assert.equal(msgs1.length, 2); // user + Architect
      assert.equal(msgs1[1].senderAgentId, architect.id);

      // 2. Unmentioned message -> L1 OpenMaus Auto Routing picks Critic (pi, happy-tools)
      const idleBeforeL1 = wsCollector.events.filter(
        (ev) =>
          ev.event_type === 'group.turn_state' &&
          ev.channel_id === room.id &&
          ev.payload?.state === 'idle',
      ).length;

      const post2 = await d.api('POST', `/api/channels/${room.id}/messages`, {
        content: 'Please inspect README.md and summarize risks',
      });
      assert.equal(post2.status, 201);
      assert.equal(post2.json.triggeredTurnLoop, true);

      await d.waitUntil(
        async () => {
          const idleCount = wsCollector.events.filter(
            (ev) =>
              ev.event_type === 'group.turn_state' &&
              ev.channel_id === room.id &&
              ev.payload?.state === 'idle',
          ).length;
          if (idleCount <= idleBeforeL1) {
            return false;
          }
          const mRes = await d.api('GET', `/api/channels/${room.id}/messages`);
          return mRes.json.messages.length >= 4;
        },
        { message: 'OpenMaus L1 turn completion' },
      );

      const msgs2 = (await d.api('GET', `/api/channels/${room.id}/messages`)).json.messages;
      assert.equal(msgs2[3].senderAgentId, critic.id);
      assert.ok(
        Array.isArray(msgs2[3].metadata?.inspectedFiles) &&
          msgs2[3].metadata.inspectedFiles.includes('README.md'),
        `Expected Critic metadata.inspectedFiles to include README.md, got ${JSON.stringify(msgs2[3].metadata)}`,
      );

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
        'Expected L1 routing decision',
      );

      // 3. Follow-up @Critic reuses Pi session with incremental delta envelope
      const idleBeforeReuse = wsCollector.events.filter(
        (ev) =>
          ev.event_type === 'group.turn_state' &&
          ev.channel_id === room.id &&
          ev.payload?.state === 'idle',
      ).length;

      await d.api('POST', `/api/channels/${room.id}/messages`, {
        content: '@Critic Follow up strictly on token rotation and README.md',
      });

      await d.waitUntil(
        async () => {
          const idleCount = wsCollector.events.filter(
            (ev) =>
              ev.event_type === 'group.turn_state' &&
              ev.channel_id === room.id &&
              ev.payload?.state === 'idle',
          ).length;
          if (idleCount <= idleBeforeReuse) {
            return false;
          }
          const mRes = await d.api('GET', `/api/channels/${room.id}/messages`);
          return mRes.json.messages.length >= 6;
        },
        { message: 'Critic delta session reuse completion' },
      );

      const detail2 = await d.api('GET', `/api/channels/${room.id}`);
      const criticSession = detail2.json.sessions.find((s) => s.rosterAgentId === critic.id);
      assert.ok(criticSession?.sandboxPath, 'Expected Critic RoomAgentSession sandboxPath');

      const piSessionJsonlPath = path.join(criticSession.sandboxPath, 'pi-agent', 'session.jsonl');
      assert.equal(fs.existsSync(piSessionJsonlPath), true);
      const piUserPrompts = fs
        .readFileSync(piSessionJsonlPath, 'utf8')
        .split('\n')
        .filter((l) => l.trim().length > 0)
        .map((l) => JSON.parse(l))
        .filter((entry) => entry.type === 'message' && entry.message?.role === 'user')
        .map((entry) => entry.message.content.map((c) => c.text ?? '').join('\n'));
      assert.equal(
        piUserPrompts.length,
        2,
        `Expected 2 user prompt envelopes in reused Pi session, got ${piUserPrompts.length}`,
      );
      assert.doesNotMatch(
        piUserPrompts[1],
        /Please inspect README\.md and summarize risks/,
        'Delta envelope on turn 2 must NOT re-send already-seen messages',
      );

      // 4. @所有人 broadcast hits both Critic and Architect in one turn loop
      const idleBeforeEveryone = wsCollector.events.filter(
        (ev) =>
          ev.event_type === 'group.turn_state' &&
          ev.channel_id === room.id &&
          ev.payload?.state === 'idle',
      ).length;

      await d.api('POST', `/api/channels/${room.id}/messages`, {
        content: '@所有人 Share brief final sign-off',
      });

      await d.waitUntil(
        async () => {
          const idleCount = wsCollector.events.filter(
            (ev) =>
              ev.event_type === 'group.turn_state' &&
              ev.channel_id === room.id &&
              ev.payload?.state === 'idle',
          ).length;
          if (idleCount <= idleBeforeEveryone) {
            return false;
          }
          const mRes = await d.api('GET', `/api/channels/${room.id}/messages`);
          return mRes.json.messages.length >= 9;
        },
        { message: '@所有人 broadcast completion' },
      );

      const msgsAfterEveryone = (await d.api('GET', `/api/channels/${room.id}/messages`)).json
        .messages;
      const lastTwoSenders = msgsAfterEveryone.slice(-2).map((m) => m.senderAgentId);
      assert.equal(lastTwoSenders.includes(critic.id), true);
      assert.equal(lastTwoSenders.includes(architect.id), true);

      // 5. Verify toolless mode on virtual workspace (repoPath: null) vs strict read-only on project-bound room
      const virtualWs = (
        await d.api('POST', '/api/workspaces', { name: 'M4 Virtual Space', repoPath: null })
      ).json.workspace;
      const toollessRoom = (
        await d.api('POST', `/api/workspaces/${virtualWs.id}/channels`, {
          type: 'group',
          title: '# Toolless Roundtable',
          members: [{ rosterAgentId: critic.id }],
        })
      ).json.channel;

      await d.api('POST', `/api/channels/${toollessRoom.id}/messages`, {
        content: '@Critic Summarize without tools',
      });
      await wsCollector.waitForEvent(
        (ev) =>
          ev.event_type === 'group.turn_state' &&
          ev.channel_id === toollessRoom.id &&
          ev.payload?.state === 'idle',
        15_000,
      );
      const toollessMsgs = (await d.api('GET', `/api/channels/${toollessRoom.id}/messages`)).json
        .messages;
      assert.equal(toollessMsgs.length, 2);
      assert.match(toollessMsgs[1].content, /Tools disabled/);
      assert.equal(toollessMsgs[1].metadata?.inspectedFiles, undefined);

      // Project-bound GroupRoom runs with readOnly: true, allowWholeWorkspace: false, and cwd = repo.repoDir;
      // a simulated direct write by the CLI is caught by post-turn read-only verification and reported as a system error.
      const roRepo = d.createGitRepo({ label: 'm4-ro-group' });
      const roWs = (
        await d.api('POST', '/api/workspaces', {
          name: 'M4 Read-Only Group WS',
          repoPath: roRepo.repoDir,
        })
      ).json.workspace;
      const roRoom = (
        await d.api('POST', `/api/workspaces/${roWs.id}/channels`, {
          type: 'group',
          title: '# Read-Only Project Group',
          members: [{ rosterAgentId: architect.id }],
        })
      ).json.channel;
      await d.api('POST', `/api/channels/${roRoom.id}/messages`, {
        content:
          '@Architect [scenario:worktree-edit] [edit:src/group-fix.ts] Apply direct fix in group room',
      });
      await wsCollector.waitForEvent(
        (ev) =>
          ev.event_type === 'group.turn_state' &&
          ev.channel_id === roRoom.id &&
          ev.payload?.state === 'idle',
        15_000,
      );
      const roMsgs = (await d.api('GET', `/api/channels/${roRoom.id}/messages`)).json.messages;
      assert.equal(roMsgs.length, 2);
      assert.equal(roMsgs[1].senderType, 'system');
      assert.match(roMsgs[1].content, /Out-of-scope edits detected: src\/group-fix\.ts/);
    } finally {
      if (wsCollector) {
        await wsCollector.close();
      }
      await d.dispose();
    }
  });
});
