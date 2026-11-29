import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { describe, it } from 'node:test';
import {
  ChannelMemberResponseSchema,
  ChannelResponseSchema,
  ContinueGroupRoomResponseSchema,
  DeleteChannelResponseSchema,
  GroupRoomDetailResponseSchema,
  type GroupRoom,
  HandoffRequirementCardResponseSchema,
  ListChannelMembersResponseSchema,
  ListChannelMessagesResponseSchema,
  ListChannelsResponseSchema,
  ListRequirementCardsResponseSchema,
  PauseGroupRoomResponseSchema,
  PostChannelMessageResponseSchema,
  PostDirectorInstructionResponseSchema,
  RemoveChannelMemberResponseSchema,
  RequirementCardResponseSchema,
  RosterAgentResponseSchema,
  WorkspaceResponseSchema,
} from '@agent-delegate/shared';
import { startDaemonRuntime } from '../cli/daemon-serve-runtime.js';
import { m5ConfigureServer, type M5RuntimeBundle } from '../cli/m5-serve-config.js';
import { createM4Routes, type M4RouteDeps } from './index.js';
import {
  cleanupDir,
  collectWsFrames,
  createTempGitRepo,
  listEvents,
  m3Api,
  makeIsolatedEnv,
  rawM3HttpRequest,
  startM5Daemon,
} from './m3-test-fixture.js';

interface ApiErrorBody {
  code: string;
  message: string;
  error: string;
  details?: unknown;
}

async function waitUntil(fn: () => Promise<boolean>, timeoutMs = 15_000): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (await fn()) {
      return;
    }
    await new Promise((r) => setTimeout(r, 40));
  }
  throw new Error(`Condition not met within ${timeoutMs}ms`);
}

describe('W2-M4 REST API routes + EventBus + GroupRoom end-to-end flow', { timeout: 180_000 }, () => {
  it('enforces 401 without bearer token and 403 bad Host/Origin on every M4 endpoint', async () => {
    const iso = makeIsolatedEnv('ad-m4routes-auth-');
    const handle = await startM5Daemon(iso);
    try {
      assert.equal(typeof createM4Routes, 'function');
      const _typeCheck: (deps: M4RouteDeps) => unknown = createM4Routes;
      assert.ok(_typeCheck);

      const endpoints = [
        ['GET', '/api/workspaces/ws_1/channels'],
        ['POST', '/api/workspaces/ws_1/channels'],
        ['GET', '/api/channels/ch_1'],
        ['PATCH', '/api/channels/ch_1'],
        ['DELETE', '/api/channels/ch_1'],
        ['GET', '/api/channels/ch_1/members'],
        ['POST', '/api/channels/ch_1/members'],
        ['PATCH', '/api/channels/ch_1/members/ag_1'],
        ['DELETE', '/api/channels/ch_1/members/ag_1'],
        ['GET', '/api/channels/ch_1/messages'],
        ['POST', '/api/channels/ch_1/messages'],
        ['POST', '/api/channels/ch_1/director'],
        ['POST', '/api/channels/ch_1/continue'],
        ['POST', '/api/channels/ch_1/pause'],
        ['POST', '/api/channels/ch_1/extract-requirement'],
        ['GET', '/api/channels/ch_1/requirement-cards'],
        ['GET', '/api/workspaces/ws_1/requirement-cards'],
        ['GET', '/api/requirement-cards/req_1'],
        ['PATCH', '/api/requirement-cards/req_1'],
        ['POST', '/api/requirement-cards/req_1/handoff'],
      ] as const;

      for (const [method, p] of endpoints) {
        const res = await rawM3HttpRequest(handle, { method, path: p });
        assert.equal(res.status, 401, `${method} ${p} must reject unauthenticated requests with 401`);
      }

      const badHost = await rawM3HttpRequest(handle, {
        method: 'GET',
        path: '/api/channels/ch_1',
        headers: { Authorization: `Bearer ${handle.daemonToken}`, Host: 'evil.example.com' },
      });
      assert.equal(badHost.status, 403);

      const badOrigin = await rawM3HttpRequest(handle, {
        method: 'GET',
        path: '/api/workspaces/ws_1/channels',
        headers: { Authorization: `Bearer ${handle.daemonToken}`, Origin: 'https://evil.example.com' },
      });
      assert.equal(badOrigin.status, 403);
    } finally {
      await handle.shutdown();
      await cleanupDir(iso.tmp);
    }
  });

  it('end-to-end M4 GroupRoom chat, @mention, director cue, autoTurns pause/continue, WS seq_id, requirement extraction & handoff', async () => {
    const iso = makeIsolatedEnv('ad-m4routes-e2e-');
    let bundle: M5RuntimeBundle | undefined;
    const handle = await startDaemonRuntime({
      stateDir: path.join(iso.tmp, 'state'),
      host: '127.0.0.1',
      port: 0,
      env: iso.env,
      configureServer: (ctx) => {
        const configured = m5ConfigureServer({ env: iso.env, userHomeDir: iso.home })(ctx);
        bundle = configured.bundle;
        return configured;
      },
    });
    try {
      assert.ok(bundle !== undefined);
      await bundle.presets.whenIdle();
      const startupEvents = await listEvents(handle);
      assert.equal(startupEvents.length, 0, 'Daemon boot must persist 0 events_log rows');

      let stopWs!: () => void;
      const wsStopped = new Promise<void>((r) => {
        stopWs = r;
      });
      const framesPromise = collectWsFrames(handle.address.baseUrl, handle.daemonToken, wsStopped);

      const repoDir = createTempGitRepo(iso.tmp, 'm4-repo', 'main');
      fs.writeFileSync(path.join(repoDir, 'src-auth.ts'), 'export const auth = true;\n', 'utf8');

      // 1. Create workspace & two enabled agents (fake-claude + fake-pi)
      const wsRes = await m3Api<unknown>(handle, 'POST', '/api/workspaces', {
        name: 'M4 Project',
        repoPath: repoDir,
      });
      assert.equal(wsRes.status, 201);
      const ws = WorkspaceResponseSchema.parse(wsRes.body).workspace;

      const ag1Res = await m3Api<unknown>(handle, 'POST', '/api/roster-agents', {
        displayName: 'Architect',
        specialtySummary: 'Architecture and API design',
        adapterId: 'claude-code',
      });
      assert.equal(ag1Res.status, 201);
      const ag1 = RosterAgentResponseSchema.parse(ag1Res.body).agent;

      const ag2Res = await m3Api<unknown>(handle, 'POST', '/api/roster-agents', {
        displayName: 'Reviewer',
        specialtySummary: 'Security and edge-case testing',
        adapterId: 'pi',
      });
      assert.equal(ag2Res.status, 201);
      const ag2 = RosterAgentResponseSchema.parse(ag2Res.body).agent;

      // 2. Create PlannerChannel + GroupRoom from template
      const plannerCreateRes = await m3Api<unknown>(handle, 'POST', `/api/workspaces/${ws.id}/channels`, {
        type: 'planner',
        title: '# Main Planner',
        plannerAgentId: ag1.id,
      });
      assert.equal(plannerCreateRes.status, 201);
      const planner = ChannelResponseSchema.parse(plannerCreateRes.body).channel;
      assert.equal(planner.type, 'planner');

      const roomCreateRes = await m3Api<unknown>(handle, 'POST', `/api/workspaces/${ws.id}/channels`, {
        type: 'group',
        title: '# Auth Review Room',
        templateId: 'tpl_tech_proposal_review',
        maxAutoTurns: 4,
        members: [{ rosterAgentId: ag1.id, roleInRoom: 'Lead Architect' }],
      });
      assert.equal(roomCreateRes.status, 201);
      const createdRoom = ChannelResponseSchema.parse(roomCreateRes.body).channel as GroupRoom;
      assert.equal(createdRoom.type, 'group');
      assert.equal(createdRoom.roomMode, 'consensus');

      // List channels + PATCH shrink maxAutoTurns
      const listChRes = await m3Api<unknown>(handle, 'GET', `/api/workspaces/${ws.id}/channels?type=group`);
      assert.equal(listChRes.status, 200);
      assert.equal(ListChannelsResponseSchema.parse(listChRes.body).channels.length, 1);

      const patchRoomRes = await m3Api<unknown>(handle, 'PATCH', `/api/channels/${createdRoom.id}`, {
        maxAutoTurns: 2,
      });
      assert.equal(patchRoomRes.status, 200);
      const patchedRoom = ChannelResponseSchema.parse(patchRoomRes.body).channel as GroupRoom;
      assert.equal(patchedRoom.maxAutoTurns, 2);
      assert.equal(patchedRoom.autoTurnsRemaining, 2);

      // Member endpoints + 409 duplicate + planner 400
      const addMemRes = await m3Api<unknown>(handle, 'POST', `/api/channels/${createdRoom.id}/members`, {
        rosterAgentId: ag2.id,
        roleInRoom: 'Security Challenger',
      });
      assert.equal(addMemRes.status, 201);
      assert.equal(ChannelMemberResponseSchema.parse(addMemRes.body).member.rosterAgentId, ag2.id);

      const dupMemRes = await m3Api<ApiErrorBody>(handle, 'POST', `/api/channels/${createdRoom.id}/members`, {
        rosterAgentId: ag2.id,
      });
      assert.equal(dupMemRes.status, 409);
      assert.equal(dupMemRes.body.code, 'MEMBER_ALREADY_EXISTS');

      const patchMemRes = await m3Api<unknown>(
        handle,
        'PATCH',
        `/api/channels/${createdRoom.id}/members/${ag2.id}`,
        { roleInRoom: 'Principal Reviewer' },
      );
      assert.equal(patchMemRes.status, 200);
      assert.equal(ChannelMemberResponseSchema.parse(patchMemRes.body).member.roleInRoom, 'Principal Reviewer');

      const listMemRes = await m3Api<unknown>(handle, 'GET', `/api/channels/${createdRoom.id}/members`);
      assert.equal(listMemRes.status, 200);
      assert.equal(ListChannelMembersResponseSchema.parse(listMemRes.body).members.length, 2);

      // 3. Post Director cue (must NOT trigger reply)
      const dirRes = await m3Api<unknown>(handle, 'POST', `/api/channels/${createdRoom.id}/director`, {
        content: 'Stage cue: focus on src-auth.ts and JWT expiry.',
      });
      assert.equal(dirRes.status, 201);
      const dirParsed = PostDirectorInstructionResponseSchema.parse(dirRes.body);
      assert.equal(dirParsed.triggeredTurnLoop, false);
      assert.equal(dirParsed.message.senderType, 'director');

      // 4. Post user message mentioning @Reviewer -> triggers 2 auto turns (Reviewer -> Architect) and pauses
      const postMsgRes = await m3Api<unknown>(handle, 'POST', `/api/channels/${createdRoom.id}/messages`, {
        content: 'Please @Reviewer inspect src-auth.ts and decide on HS256.',
      });
      assert.equal(postMsgRes.status, 201);
      const postParsed = PostChannelMessageResponseSchema.parse(postMsgRes.body);
      assert.equal(postParsed.triggeredTurnLoop, true);
      assert.deepEqual(postParsed.mentionedAgentIds, [ag2.id]);
      assert.equal(postParsed.autoTurnsRemaining, 2);

      await waitUntil(async () => {
        const dRes = await m3Api<unknown>(handle, 'GET', `/api/channels/${createdRoom.id}`);
        const detail = GroupRoomDetailResponseSchema.parse(dRes.body);
        return (
          detail.channel.type === 'group' &&
          detail.channel.isPausedForUser &&
          detail.channel.autoTurnsRemaining === 0 &&
          detail.sessions.length === 2
        );
      });

      const msgsAfterFirstRun = ListChannelMessagesResponseSchema.parse(
        (await m3Api<unknown>(handle, 'GET', `/api/channels/${createdRoom.id}/messages`)).body,
      ).messages;
      assert.equal(msgsAfterFirstRun.length, 4); // director + user + Reviewer + Architect
      assert.equal(msgsAfterFirstRun[2]!.senderAgentId, ag2.id);
      assert.equal(msgsAfterFirstRun[3]!.senderAgentId, ag1.id);

      // Verify afterId & limit query params
      const afterSecond = ListChannelMessagesResponseSchema.parse(
        (
          await m3Api<unknown>(
            handle,
            'GET',
            `/api/channels/${createdRoom.id}/messages?afterId=${msgsAfterFirstRun[1]!.id}&limit=10`,
          )
        ).body,
      ).messages;
      assert.equal(afterSecond.length, 2);

      // 5. Continue 1 more turn -> 202, runs Reviewer, pauses again
      const contRes = await m3Api<unknown>(handle, 'POST', `/api/channels/${createdRoom.id}/continue`, {
        turns: 1,
      });
      assert.equal(contRes.status, 202);
      const contParsed = ContinueGroupRoomResponseSchema.parse(contRes.body);
      assert.equal(contParsed.triggeredTurnLoop, true);
      assert.equal(contParsed.channel.autoTurnsRemaining, 1);

      await waitUntil(async () => {
        const dRes = await m3Api<unknown>(handle, 'GET', `/api/channels/${createdRoom.id}`);
        const detail = GroupRoomDetailResponseSchema.parse(dRes.body);
        const mRes = await m3Api<unknown>(handle, 'GET', `/api/channels/${createdRoom.id}/messages`);
        const msgs = ListChannelMessagesResponseSchema.parse(mRes.body).messages;
        return (
          detail.channel.type === 'group' &&
          detail.channel.isPausedForUser &&
          detail.channel.autoTurnsRemaining === 0 &&
          msgs.length === 5
        );
      });

      // 6. Planner channel rejects group-only routes with 400 INVALID_CHANNEL_TYPE
      for (const [m, p, b] of [
        ['PATCH', `/api/channels/${planner.id}`, { title: 'Nope' }],
        ['POST', `/api/channels/${planner.id}/members`, { rosterAgentId: ag1.id }],
        ['POST', `/api/channels/${planner.id}/director`, { content: 'Cue' }],
        ['POST', `/api/channels/${planner.id}/continue`, {}],
        ['POST', `/api/channels/${planner.id}/pause`, undefined],
        ['POST', `/api/channels/${planner.id}/extract-requirement`, {}],
      ] as const) {
        const errRes = await m3Api<ApiErrorBody>(handle, m, p, b);
        assert.equal(errRes.status, 400, `${m} ${p} on planner must return 400`);
        assert.equal(errRes.body.code, 'INVALID_CHANNEL_TYPE');
      }

      // 7. Extract RequirementCard -> GET / PATCH -> Handoff -> duplicate 409
      const extractRes = await m3Api<unknown>(
        handle,
        'POST',
        `/api/channels/${createdRoom.id}/extract-requirement`,
        { title: 'Auth Middleware Spec' },
      );
      assert.equal(extractRes.status, 201);
      const extractedCard = RequirementCardResponseSchema.parse(extractRes.body).card;
      assert.equal(extractedCard.title, 'Auth Middleware Spec');
      assert.equal(extractedCard.status, 'draft');

      const listRoomCards = ListRequirementCardsResponseSchema.parse(
        (await m3Api<unknown>(handle, 'GET', `/api/channels/${createdRoom.id}/requirement-cards`)).body,
      ).cards;
      assert.equal(listRoomCards.length, 1);

      const listWsCards = ListRequirementCardsResponseSchema.parse(
        (await m3Api<unknown>(handle, 'GET', `/api/workspaces/${ws.id}/requirement-cards`)).body,
      ).cards;
      assert.equal(listWsCards.length, 1);

      const gotCard = RequirementCardResponseSchema.parse(
        (await m3Api<unknown>(handle, 'GET', `/api/requirement-cards/${extractedCard.id}`)).body,
      ).card;
      assert.equal(gotCard.id, extractedCard.id);

      const patchedCard = RequirementCardResponseSchema.parse(
        (
          await m3Api<unknown>(handle, 'PATCH', `/api/requirement-cards/${extractedCard.id}`, {
            status: 'confirmed',
            agreedDecisions: ['Use HS256 middleware in src-auth.ts'],
          })
        ).body,
      ).card;
      assert.equal(patchedCard.status, 'confirmed');

      const handoffRes = await m3Api<unknown>(
        handle,
        'POST',
        `/api/requirement-cards/${extractedCard.id}/handoff`,
        {},
      );
      assert.equal(handoffRes.status, 200);
      const handedOff = HandoffRequirementCardResponseSchema.parse(handoffRes.body);
      assert.equal(handedOff.card.status, 'handed_off');
      assert.equal(handedOff.plannerChannel.id, planner.id);
      assert.equal(handedOff.handoffMessage.channelId, planner.id);

      const dupHandoff = await m3Api<ApiErrorBody>(
        handle,
        'POST',
        `/api/requirement-cards/${extractedCard.id}/handoff`,
        {},
      );
      assert.equal(dupHandoff.status, 409);
      assert.equal(dupHandoff.body.code, 'CARD_ALREADY_HANDED_OFF');

      // 8. Remove member & delete channel
      const removeMemRes = await m3Api<unknown>(
        handle,
        'DELETE',
        `/api/channels/${createdRoom.id}/members/${ag2.id}`,
      );
      assert.equal(removeMemRes.status, 200);
      assert.equal(RemoveChannelMemberResponseSchema.parse(removeMemRes.body).removed, true);

      const deleteChRes = await m3Api<unknown>(handle, 'DELETE', `/api/channels/${createdRoom.id}`);
      assert.equal(deleteChRes.status, 200);
      assert.deepEqual(DeleteChannelResponseSchema.parse(deleteChRes.body), {
        id: createdRoom.id,
        deleted: true,
      });

      stopWs();
      const frames = await framesPromise;
      // Contiguous monotonic seq_id check
      for (let i = 0; i < frames.length; i += 1) {
        assert.equal(frames[i]!.seq_id, i + 1, 'WebSocket seq_id must be strictly contiguous starting at 1');
      }
      const eventTypes = new Set(frames.map((f) => f.event_type));
      for (const expected of [
        'channel.created',
        'channel.updated',
        'channel.member_added',
        'channel.member_updated',
        'channel.member_removed',
        'channel.deleted',
        'message.created',
        'group.routing_decision',
        'group.turn_state',
        'group.paused_for_user',
        'group.resumed',
        'requirement_card.created',
        'requirement_card.updated',
        'requirement_card.handed_off',
      ]) {
        assert.ok(eventTypes.has(expected), `Expected WS event ${expected}`);
      }
    } finally {
      await handle.shutdown();
      await cleanupDir(iso.tmp);
    }
  });

  it('mid-turn pause abort, mid-turn channel deletion, 409 NO_ENABLED_MEMBERS, 400 UNKNOWN_TEMPLATE, and 404 guards', async () => {
    const iso = makeIsolatedEnv('ad-m4routes-abort-');
    const handle = await startM5Daemon(iso);
    try {
      const ws = WorkspaceResponseSchema.parse(
        (await m3Api<unknown>(handle, 'POST', '/api/workspaces', { name: 'Abort WS' })).body,
      ).workspace;
      const ag = RosterAgentResponseSchema.parse(
        (
          await m3Api<unknown>(handle, 'POST', '/api/roster-agents', {
            displayName: 'Architect',
            adapterId: 'claude-code',
          })
        ).body,
      ).agent;

      // 400 UNKNOWN_TEMPLATE & 404 guards
      const badTpl = await m3Api<ApiErrorBody>(handle, 'POST', `/api/workspaces/${ws.id}/channels`, {
        title: 'Bad',
        templateId: 'tpl_nonexistent',
      });
      assert.equal(badTpl.status, 400);
      assert.equal(badTpl.body.code, 'UNKNOWN_TEMPLATE');

      const missingCh = await m3Api<ApiErrorBody>(handle, 'GET', '/api/channels/ch_missing');
      assert.equal(missingCh.status, 404);
      assert.equal(missingCh.body.code, 'CHANNEL_NOT_FOUND');

      const missingCard = await m3Api<ApiErrorBody>(handle, 'GET', '/api/requirement-cards/req_missing');
      assert.equal(missingCard.status, 404);
      assert.equal(missingCard.body.code, 'REQUIREMENT_CARD_NOT_FOUND');

      // Empty room -> continue returns 409 NO_ENABLED_MEMBERS
      const emptyRoom = ChannelResponseSchema.parse(
        (await m3Api<unknown>(handle, 'POST', `/api/workspaces/${ws.id}/channels`, { title: 'Empty Room' })).body,
      ).channel;
      const contEmpty = await m3Api<ApiErrorBody>(handle, 'POST', `/api/channels/${emptyRoom.id}/continue`, {});
      assert.equal(contEmpty.status, 409);
      assert.equal(contEmpty.body.code, 'NO_ENABLED_MEMBERS');

      // Add member and test mid-turn pause abort on [scenario:hang]
      await m3Api<unknown>(handle, 'POST', `/api/channels/${emptyRoom.id}/members`, { rosterAgentId: ag.id });
      const hangPost = await m3Api<unknown>(handle, 'POST', `/api/channels/${emptyRoom.id}/messages`, {
        content: '@Architect [scenario:hang]',
      });
      assert.equal(hangPost.status, 201);
      await waitUntil(async () => {
        const events = await listEvents(handle);
        return events.some(
          (e) =>
            e.event_type === 'group.turn_state' &&
            e.channel_id === emptyRoom.id &&
            (e.payload as { state?: string }).state === 'started',
        );
      });

      const pauseRes = await m3Api<unknown>(handle, 'POST', `/api/channels/${emptyRoom.id}/pause`);
      assert.equal(pauseRes.status, 200);
      const pauseParsed = PauseGroupRoomResponseSchema.parse(pauseRes.body);
      assert.equal(pauseParsed.channel.isPausedForUser, true);
      assert.equal(pauseParsed.abortedRunIds.length, 1);

      // Start another [scenario:hang] turn and delete channel mid-turn
      const startedBeforeDelete = (await listEvents(handle)).filter(
        (e) =>
          e.event_type === 'group.turn_state' &&
          e.channel_id === emptyRoom.id &&
          (e.payload as { state?: string }).state === 'started',
      ).length;
      await m3Api<unknown>(handle, 'POST', `/api/channels/${emptyRoom.id}/messages`, {
        content: '@Architect [scenario:hang]',
      });
      await waitUntil(async () => {
        const events = await listEvents(handle);
        return (
          events.filter(
            (e) =>
              e.event_type === 'group.turn_state' &&
              e.channel_id === emptyRoom.id &&
              (e.payload as { state?: string }).state === 'started',
          ).length > startedBeforeDelete
        );
      });

      const delRes = await m3Api<unknown>(handle, 'DELETE', `/api/channels/${emptyRoom.id}`);
      assert.equal(delRes.status, 200);
      assert.deepEqual(DeleteChannelResponseSchema.parse(delRes.body), {
        id: emptyRoom.id,
        deleted: true,
      });
    } finally {
      await handle.shutdown();
      await cleanupDir(iso.tmp);
    }
  });
});
