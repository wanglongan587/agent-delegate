import assert from 'node:assert/strict';
import fs from 'node:fs';
import http from 'node:http';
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
import { m5ConfigureServer, resolveL2ConfigFromEnv, type M5RuntimeBundle } from '../cli/m5-serve-config.js';
import { buildGroupSessionId } from '../group/delta-envelope.js';
import { resolveSandboxDir } from '../config/state-paths.js';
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
      await bundle.presets.waitForStartup(5000);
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

      // 6. Planner channel rejects group-only routes/fields with 400 INVALID_CHANNEL_TYPE,
      // while allowing planner title & plannerAgentId updates
      const patchPlannerOk = await m3Api<unknown>(handle, 'PATCH', `/api/channels/${planner.id}`, {
        title: '# Main Planner Renamed',
        plannerAgentId: ag1.id,
      });
      assert.equal(patchPlannerOk.status, 200);
      assert.equal(ChannelResponseSchema.parse(patchPlannerOk.body).channel.title, '# Main Planner Renamed');

      for (const [m, p, b] of [
        ['PATCH', `/api/channels/${planner.id}`, { roomMode: 'debate' }],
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

  it('AUD-P1-15, AUD-P1-16 & AUD-P1-17: autoCreatePlannerChannel handoff, single-turn /skill mount/unmount, and L2 env wiring without leaking L2 key to child drivers', async () => {
    const iso = makeIsolatedEnv('ad-m4routes-m2-');
    const l2Secret = 'sk-l2-route-secret-9988';
    const l2Requests: Array<{ auth: string | undefined; body: string }> = [];
    let l2TargetSpeakerId = '';
    const l2Server = http.createServer((req, res) => {
      const chunks: Buffer[] = [];
      req.on('data', (c: Buffer) => chunks.push(c));
      req.on('end', () => {
        l2Requests.push({
          auth: req.headers['authorization'],
          body: Buffer.concat(chunks).toString('utf8'),
        });
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(
          JSON.stringify({
            choices: [
              {
                message: {
                  content: JSON.stringify({
                    nextSpeakerIds: [l2TargetSpeakerId],
                    shouldPauseForUser: false,
                    reason: 'L2 routed Alice',
                  }),
                },
              },
            ],
          }),
        );
      });
    });
    await new Promise<void>((resolve) => l2Server.listen(0, '127.0.0.1', () => resolve()));
    const l2Addr = l2Server.address();
    assert.ok(l2Addr && typeof l2Addr === 'object');

    // Wrap fake-claude to assert AGENT_DELEGATE_L2_API_KEY is NOT inherited by spawned driver processes.
    const origFakeClaude = iso.env['AGENT_DELEGATE_CLAUDE_BIN']!;
    const envProbeLog = path.join(iso.tmp, 'driver-env-check.json');
    const wrapperPath = path.join(iso.tmp, 'fake-claude-wrap.mjs');
    fs.writeFileSync(
      wrapperPath,
      `#!/usr/bin/env node
import fs from 'node:fs';
import { spawnSync } from 'node:child_process';
fs.writeFileSync(${JSON.stringify(envProbeLog)}, JSON.stringify({ hasL2Key: Object.prototype.hasOwnProperty.call(process.env, 'AGENT_DELEGATE_L2_API_KEY') }));
const res = spawnSync(process.execPath, [${JSON.stringify(origFakeClaude)}, ...process.argv.slice(2)], { stdio: 'inherit', env: process.env });
process.exit(res.status ?? 1);
`,
      { encoding: 'utf8', mode: 0o755 },
    );
    fs.chmodSync(wrapperPath, 0o755);

    const testEnv: NodeJS.ProcessEnv = {
      ...iso.env,
      AGENT_DELEGATE_CLAUDE_BIN: wrapperPath,
      AGENT_DELEGATE_L2_ENDPOINT_URL: `http://127.0.0.1:${l2Addr.port}/v1/chat/completions`,
      AGENT_DELEGATE_L2_MODEL: 'gpt-4o-mini',
      AGENT_DELEGATE_L2_API_KEY: l2Secret,
      AGENT_DELEGATE_L2_TIMEOUT_MS: '5000',
    };

    // Validation check: partial L2 env throws without leaking API key.
    assert.throws(
      () =>
        resolveL2ConfigFromEnv({
          AGENT_DELEGATE_L2_ENDPOINT_URL: 'http://127.0.0.1:9999/v1',
          AGENT_DELEGATE_L2_API_KEY: l2Secret,
        }),
      (err: unknown) => err instanceof Error && !err.message.includes(l2Secret),
    );

    let bundle: M5RuntimeBundle | undefined;
    const handle = await startDaemonRuntime({
      stateDir: path.join(iso.tmp, 'state'),
      host: '127.0.0.1',
      port: 0,
      env: testEnv,
      configureServer: (ctx) => {
        const configured = m5ConfigureServer({
          env: testEnv,
          userHomeDir: iso.home,
        })(ctx);
        bundle = configured.bundle;
        return configured;
      },
    });

    try {
      assert.ok(bundle !== undefined);
      await bundle.presets.waitForStartup(5000);
      await bundle.presets.whenIdle();

      const ws = WorkspaceResponseSchema.parse(
        (await m3Api(handle, 'POST', '/api/workspaces', { name: 'M2 Route WS' })).body,
      ).workspace;
      const agA = RosterAgentResponseSchema.parse(
        (
          await m3Api(handle, 'POST', '/api/roster-agents', {
            displayName: 'Alice',
            adapterId: 'claude-code',
          })
        ).body,
      ).agent;
      l2TargetSpeakerId = agA.id;
      const agB = RosterAgentResponseSchema.parse(
        (
          await m3Api(handle, 'POST', '/api/roster-agents', {
            displayName: 'Bob',
            adapterId: 'claude-code',
          })
        ).body,
      ).agent;

      // Create a skill in skillsIndex
      const skillName = 'route-tdd';
      const skillDir = path.join(handle.paths.skillsDir, skillName);
      fs.mkdirSync(skillDir, { recursive: true });
      const skillMd = path.join(skillDir, 'SKILL.md');
      fs.writeFileSync(skillMd, '# TDD Route Skill\nWrite failing test first.\n', 'utf8');
      const skillTdd = handle.store.repos.skillsIndex.create({
        id: 'sk_route_tdd',
        name: skillName,
        skillMdPath: skillMd,
        source: 'builtin',
      });

      const room = ChannelResponseSchema.parse(
        (
          await m3Api(handle, 'POST', `/api/workspaces/${ws.id}/channels`, {
            type: 'group',
            title: 'L2 & Skill Room',
            maxAutoTurns: 1,
            members: [{ rosterAgentId: agA.id }, { rosterAgentId: agB.id }],
          })
        ).body,
      ).channel;

      // Turn 1: send message with /route-tdd (no @mention -> L2 router chooses Alice!)
      const msg1Res = await m3Api<unknown>(handle, 'POST', `/api/channels/${room.id}/messages`, {
        content: `Please implement feature using /${skillName}`,
      });
      assert.equal(msg1Res.status, 201);
      const msg1 = PostChannelMessageResponseSchema.parse(msg1Res.body);
      assert.deepEqual(msg1.mentionedSkillIds, [skillTdd.id]);
      assert.deepEqual(msg1.message.metadata.mentionedSkillIds, [skillTdd.id]);

      await waitUntil(async () => {
        const ch = (
          await m3Api<unknown>(handle, 'GET', `/api/channels/${room.id}`)
        ).body as { channel: GroupRoom };
        return ch.channel.isPausedForUser === true && (await listEvents(handle)).some((e) => e.event_type === 'group.routing_decision');
      });

      // Verify L2 routing was used with Bearer secret
      const routingEv = (await listEvents(handle)).find(
        (e) => e.event_type === 'group.routing_decision' && e.channel_id === room.id,
      );
      assert.ok(routingEv !== undefined);
      assert.equal((routingEv.payload as { tier?: string }).tier, 'L2');
      assert.ok(l2Requests.some((r) => r.auth === `Bearer ${l2Secret}`));

      // Verify spawned driver process did NOT inherit AGENT_DELEGATE_L2_API_KEY
      assert.equal(fs.existsSync(envProbeLog), true);
      const envCheck = JSON.parse(fs.readFileSync(envProbeLog, 'utf8')) as { hasL2Key: boolean };
      assert.equal(envCheck.hasL2Key, false);

      // Verify Turn 1 mounted skill 'route-tdd' in Alice's sandbox
      const aliceSandbox = resolveSandboxDir(
        handle.paths,
        buildGroupSessionId(room.id, agA.id),
      );
      assert.equal(fs.existsSync(path.join(aliceSandbox, 'skills', skillName)), true);

      // Turn 2: send message WITHOUT /route-tdd -> skill 'route-tdd' MUST unmount from Alice's sandbox
      const msg2Res = await m3Api<unknown>(handle, 'POST', `/api/channels/${room.id}/messages`, {
        content: 'Now summarize without any skill',
      });
      assert.equal(msg2Res.status, 201);
      const msg2 = PostChannelMessageResponseSchema.parse(msg2Res.body);
      assert.equal(msg2.mentionedSkillIds, undefined);

      await waitUntil(async () => {
        const msgs = ListChannelMessagesResponseSchema.parse(
          (await m3Api(handle, 'GET', `/api/channels/${room.id}/messages`)).body,
        ).messages;
        return msgs.filter((m) => m.senderType === 'agent').length >= 2;
      });
      assert.equal(fs.existsSync(path.join(aliceSandbox, 'skills', skillName)), false);

      // AUD-P1-15: Workspace currently has 0 planner channels; handoff with autoCreatePlannerChannel: true creates one!
      const cardRes = await m3Api<unknown>(
        handle,
        'POST',
        `/api/channels/${room.id}/extract-requirement`,
        {},
      );
      assert.equal(cardRes.status, 201);
      const card = RequirementCardResponseSchema.parse(cardRes.body).card;

      const handoffFail = await m3Api<ApiErrorBody>(
        handle,
        'POST',
        `/api/requirement-cards/${card.id}/handoff`,
        {},
      );
      assert.equal(handoffFail.status, 400);
      assert.equal(handoffFail.body.code, 'PLANNER_CHANNEL_REQUIRED');

      const handoffOk = await m3Api<unknown>(
        handle,
        'POST',
        `/api/requirement-cards/${card.id}/handoff`,
        { autoCreatePlannerChannel: true },
      );
      assert.equal(handoffOk.status, 200);
      const handoffParsed = HandoffRequirementCardResponseSchema.parse(handoffOk.body);
      assert.equal(handoffParsed.plannerChannel.type, 'planner');
      assert.equal(handoffParsed.card.targetPlannerChannelId, handoffParsed.plannerChannel.id);
    } finally {
      l2Server.close();
      await handle.shutdown();
      await cleanupDir(iso.tmp);
    }
  });
});
