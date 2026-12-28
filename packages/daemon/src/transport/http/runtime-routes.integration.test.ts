import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { describe, it } from 'node:test';
import {
  AbortChannelResponseSchema,
  ChannelResponseSchema,
  DriversModelsResponseSchema,
  type GroupRoom,
  type Message,
  type PlannerChannel,
  QueueChannelMessageResponseSchema,
  type RosterAgent,
  SteerChannelResponseSchema,
  type Workspace,
} from '@agent-delegate/contracts';
import { startDaemonRuntime } from '../../composition/daemon-serve-runtime.js';
import { m5ConfigureServer } from '../../composition/create-daemon-runtime.js';
import type { M5RuntimeBundle } from '../../composition/runtime-types.js';
import type { SqliteStore } from '../../adapters/sqlite/sqlite-store.js';
import {
  cleanupDir,
  collectWsFrames,
  createTempGitRepo,
  listEvents,
  m3Api,
  makeIsolatedEnv,
  rawM3HttpRequest,
  type IsolatedEnv,
} from '@agent-delegate/test-kit';
import { createV4RuntimeRoutes } from './runtime-routes.js';
import type { RunningDaemonHandle } from '../../composition/daemon-serve-runtime.js';

function startM5Daemon(iso: IsolatedEnv): Promise<RunningDaemonHandle> {
  return startDaemonRuntime({
    stateDir: path.join(iso.tmp, 'state'),
    host: '127.0.0.1',
    port: 0,
    env: iso.env,
    configureServer: m5ConfigureServer({ env: iso.env, userHomeDir: iso.home }),
  });
}

async function waitUntil(fn: () => Promise<boolean> | boolean, timeoutMs = 20_000): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (await fn()) {
      return;
    }
    await new Promise((r) => setTimeout(r, 35));
  }
  throw new Error(`Condition not met within ${timeoutMs}ms`);
}

function makeCanonicalIsolatedEnv(prefix: string) {
  const raw = makeIsolatedEnv(prefix);
  const tmp = fs.realpathSync.native(raw.tmp);
  const home = fs.realpathSync.native(raw.home);
  const tmpDir = fs.realpathSync.native(path.join(tmp, 'tmp'));
  return {
    tmp,
    home,
    env: {
      ...raw.env,
      HOME: home,
      TMPDIR: tmpDir,
      TMP: tmpDir,
      TEMP: tmpDir,
      FAKE_CLI_STATE_DIR: path.join(tmp, 'fake-state'),
    },
  };
}

describe('M2-C2 v4-runtime-routes end-to-end suite', { timeout: 180_000 }, () => {
  it('enforces 401 without bearer token and 403 bad Host/Origin on all 6 v4 runtime endpoints', async () => {
    const iso = makeIsolatedEnv('ad-v4routes-auth-');
    const handle = await startM5Daemon(iso);
    try {
      assert.equal(typeof createV4RuntimeRoutes, 'function');

      const endpoints = [
        ['GET', '/api/drivers/models'],
        ['POST', '/api/channels/ch_1/steer'],
        ['POST', '/api/channels/ch_1/queue'],
        ['POST', '/api/channels/ch_1/abort'],
        ['POST', '/api/channels/ch_1/rfc-synthesize'],
        ['POST', '/api/plans/from-rfc'],
      ] as const;

      for (const [method, p] of endpoints) {
        const res = await rawM3HttpRequest(handle, { method, path: p });
        assert.equal(
          res.status,
          401,
          `${method} ${p} must reject unauthenticated requests with 401`,
        );
      }

      const badHost = await rawM3HttpRequest(handle, {
        method: 'GET',
        path: '/api/drivers/models',
        headers: { Authorization: `Bearer ${handle.daemonToken}`, Host: 'evil.example.com' },
      });
      assert.equal(badHost.status, 403);

      const badOrigin = await rawM3HttpRequest(handle, {
        method: 'POST',
        path: '/api/channels/ch_1/abort',
        headers: {
          Authorization: `Bearer ${handle.daemonToken}`,
          Origin: 'https://evil.example.com',
        },
      });
      assert.equal(badOrigin.status, 403);
    } finally {
      await handle.shutdown();
      await cleanupDir(iso.tmp);
    }
  });

  it('returns explicit 404 FEATURE_NOT_IMPLEMENTED for rfc-synthesize and plans/from-rfc after auth', async () => {
    const iso = makeIsolatedEnv('ad-v4routes-rfc-');
    const handle = await startM5Daemon(iso);
    try {
      const synth = await m3Api<{ code: string; message: string }>(
        handle,
        'POST',
        '/api/channels/ch_1/rfc-synthesize',
        {},
      );
      assert.equal(synth.status, 404);
      assert.equal(synth.body.code, 'FEATURE_NOT_IMPLEMENTED');
      assert.match(synth.body.message, /RFC synthesis/i);
      assert.match(synth.body.message, /not implemented in this build/i);

      const fromRfc = await m3Api<{ code: string; message: string }>(
        handle,
        'POST',
        '/api/plans/from-rfc',
        { channelId: 'ch_1' },
      );
      assert.equal(fromRfc.status, 404);
      assert.equal(fromRfc.body.code, 'FEATURE_NOT_IMPLEMENTED');
      assert.match(fromRfc.body.message, /from-rfc/i);
      assert.match(fromRfc.body.message, /not implemented in this build/i);
    } finally {
      await handle.shutdown();
      await cleanupDir(iso.tmp);
    }
  });

  it('GET /api/drivers/models probes real fake CLIs, caches, refreshes on ?refresh=1, and validates workspaceId', async () => {
    const iso = makeIsolatedEnv('ad-v4routes-models-');
    const handle = await startM5Daemon(iso);
    try {
      const repoDir = createTempGitRepo(iso.tmp, 'models-repo', 'main');
      const wsRes = await m3Api<{ workspace: { id: string } }>(handle, 'POST', '/api/workspaces', {
        name: 'Models WS',
        repoPath: repoDir,
      });
      assert.equal(wsRes.status, 201);
      const workspaceId = wsRes.body.workspace.id;

      const first = await m3Api<unknown>(handle, 'GET', '/api/drivers/models');
      assert.equal(first.status, 200);
      const parsed1 = DriversModelsResponseSchema.parse(first.body);
      assert.equal(parsed1.cached, false);
      assert.equal(parsed1.engines.length, 5);
      assert.equal(parsed1.readonlyIntegrations.length, 2);

      const second = await m3Api<unknown>(handle, 'GET', '/api/drivers/models');
      assert.equal(second.status, 200);
      const parsed2 = DriversModelsResponseSchema.parse(second.body);
      assert.equal(parsed2.cached, true);

      const refreshed = await m3Api<unknown>(
        handle,
        'GET',
        `/api/drivers/models?refresh=1&workspaceId=${encodeURIComponent(workspaceId)}`,
      );
      assert.equal(refreshed.status, 200);
      const parsed3 = DriversModelsResponseSchema.parse(refreshed.body);
      assert.equal(parsed3.cached, false);

      const missingWs = await m3Api<{ code: string }>(
        handle,
        'GET',
        '/api/drivers/models?workspaceId=ws_missing',
      );
      assert.equal(missingWs.status, 404);
      assert.equal(missingWs.body.code, 'WORKSPACE_NOT_FOUND');

      const badRefresh = await m3Api<{ code: string }>(
        handle,
        'GET',
        '/api/drivers/models?refresh=invalid',
      );
      assert.equal(badRefresh.status, 400);
      assert.equal(badRefresh.body.code, 'INVALID_QUERY');
    } finally {
      await handle.shutdown();
      await cleanupDir(iso.tmp);
    }
  });

  it('POST /api/channels/:id/steer handles 409 NO_ACTIVE_RUN, native steer on claude-code, forced abort_resume on override change, and abort_resume on pi', async () => {
    const iso = makeCanonicalIsolatedEnv('ad-v4routes-steer-');
    let bundle: M5RuntimeBundle | undefined;
    const handle = await startDaemonRuntime({
      stateDir: path.join(iso.tmp, 'state'),
      host: '127.0.0.1',
      port: 0,
      env: iso.env,
      configureServer: (ctx) => {
        const configured = m5ConfigureServer({
          env: iso.env,
          userHomeDir: iso.home,
          wakeupDebounceMs: 10,
        })(ctx);
        bundle = configured.bundle;
        return configured;
      },
    });

    try {
      assert.ok(bundle !== undefined);
      await bundle.presets.waitForStartup(5000);

      const repoDir = createTempGitRepo(iso.tmp, 'steer-repo', 'main');
      const wsRes = await m3Api<{ workspace: { id: string } }>(handle, 'POST', '/api/workspaces', {
        name: 'Steer WS',
        repoPath: repoDir,
      });
      const workspaceId = wsRes.body.workspace.id;

      const claudeSpecRes = await m3Api<{ agent: RosterAgent }>(
        handle,
        'POST',
        '/api/roster-agents',
        {
          displayName: 'Claude Specialist',
          adapterId: 'claude-code',
          canDelegate: false,
          model: 'claude-sonnet-4-5',
          reasoningEffort: 'medium',
          personaPrompt: 'You are a direct specialist.',
        },
      );
      const claudeSpec = claudeSpecRes.body.agent;

      const piSpecRes = await m3Api<{ agent: RosterAgent }>(handle, 'POST', '/api/roster-agents', {
        displayName: 'Pi Specialist',
        adapterId: 'pi',
        canDelegate: false,
        model: 'anthropic/claude-sonnet-4-5',
        reasoningEffort: 'medium',
        personaPrompt: 'You are a Pi specialist.',
      });
      const piSpec = piSpecRes.body.agent;

      // 1. Direct Claude Specialist channel -> native steer + forced abort_resume on modelOverride change
      const claudeChRes = await m3Api<{ channel: PlannerChannel }>(
        handle,
        'POST',
        `/api/workspaces/${workspaceId}/channels`,
        {
          type: 'planner',
          title: 'Claude Direct',
          plannerAgentId: null,
          defaultRoleId: claudeSpec.id,
        },
      );
      const claudeChId = claudeChRes.body.channel.id;

      // Idle channel -> 409 NO_ACTIVE_RUN
      const idleSteer = await m3Api<{ code: string }>(
        handle,
        'POST',
        `/api/channels/${claudeChId}/steer`,
        { prompt: 'No active run yet' },
      );
      assert.equal(idleSteer.status, 409);
      assert.equal(idleSteer.body.code, 'NO_ACTIVE_RUN');

      // Start midflight-steer run on claude-code
      await m3Api(handle, 'POST', `/api/channels/${claudeChId}/messages`, {
        content: '[scenario:midflight-steer] Start initial work',
      });
      await waitUntil(() => {
        const active = bundle!.runs.getActiveRunsForChannel(claudeChId, { includeSubtasks: false });
        if (active.length !== 1 || active[0]!.status !== 'running') {
          return false;
        }
        const detail = bundle!.runs.get(active[0]!.runId);
        return detail !== null && detail.events.some((e) => e.type === 'text_delta');
      });

      // Native steer without changing model/effort
      const nativeSteer = await m3Api<unknown>(
        handle,
        'POST',
        `/api/channels/${claudeChId}/steer`,
        { prompt: 'Pivot to TypeScript interfaces' },
      );
      assert.equal(nativeSteer.status, 200);
      const parsedNative = SteerChannelResponseSchema.parse(nativeSteer.body);
      assert.equal(parsedNative.mode, 'native');
      assert.equal(parsedNative.adapterId, 'claude-code');
      assert.equal(parsedNative.newRunId, null);

      await waitUntil(async () => {
        const msgs = await m3Api<{ messages: Message[] }>(
          handle,
          'GET',
          `/api/channels/${claudeChId}/messages`,
        );
        return msgs.body.messages.some(
          (m) =>
            m.senderType === 'agent' &&
            m.content.includes('Steered response: Pivot to TypeScript interfaces'),
        );
      });

      const claudeMsgs = await m3Api<{ messages: Message[] }>(
        handle,
        'GET',
        `/api/channels/${claudeChId}/messages`,
      );
      const steeredUserMsg = claudeMsgs.body.messages.find(
        (m) => m.senderType === 'user' && m.content === 'Pivot to TypeScript interfaces',
      );
      assert.equal(steeredUserMsg?.metadata.steered, true);

      // Start another midflight-steer run, then steer WITH modelOverride change -> forces abort_resume!
      await m3Api(handle, 'POST', `/api/channels/${claudeChId}/messages`, {
        content: '[scenario:midflight-steer] Second wait',
      });
      await waitUntil(() => {
        const active = bundle!.runs.getActiveRunsForChannel(claudeChId, { includeSubtasks: false });
        return active.length === 1 && active[0]!.status === 'running';
      });

      const overrideSteer = await m3Api<unknown>(
        handle,
        'POST',
        `/api/channels/${claudeChId}/steer`,
        {
          prompt: 'Continue with Opus model',
          modelOverride: 'claude-opus-4-1',
        },
      );
      assert.equal(overrideSteer.status, 200);
      const parsedOverride = SteerChannelResponseSchema.parse(overrideSteer.body);
      assert.equal(parsedOverride.mode, 'abort_resume');
      assert.ok(parsedOverride.newRunId !== null && parsedOverride.newRunId !== undefined);

      // Verify the resumed run is running with the new modelOverride ('claude-opus-4-1')
      await waitUntil(() => {
        const active = bundle!.runs.getActiveRunsForChannel(claudeChId, { includeSubtasks: false });
        if (
          active.length !== 1 ||
          active[0]!.runId !== parsedOverride.newRunId ||
          active[0]!.status !== 'running'
        ) {
          return false;
        }
        assert.equal(active[0]!.model, 'claude-opus-4-1');
        const detail = bundle!.runs.get(active[0]!.runId);
        return detail !== null && detail.events.some((e) => e.type === 'text_delta');
      });

      // Finish the resumed Opus turn (delta includes prior aborted [scenario:midflight-steer] message)
      const finishOpusSteer = await m3Api<unknown>(
        handle,
        'POST',
        `/api/channels/${claudeChId}/steer`,
        { prompt: 'Finish Opus turn' },
      );
      assert.equal(finishOpusSteer.status, 200);

      await waitUntil(async () => {
        const msgs = await m3Api<{ messages: Message[] }>(
          handle,
          'GET',
          `/api/channels/${claudeChId}/messages`,
        );
        return msgs.body.messages.some(
          (m) => m.senderType === 'agent' && m.content.includes('Finish Opus turn'),
        );
      });

      const updatedCh = await m3Api<{ channel: PlannerChannel }>(
        handle,
        'GET',
        `/api/channels/${claudeChId}`,
      );
      assert.equal(
        ChannelResponseSchema.parse(updatedCh.body).channel.sessionModelOverride,
        'claude-opus-4-1',
      );

      // 2. Direct Pi Specialist channel -> unsupported native steer -> automatic abort_resume preserving session.jsonl!
      const piChRes = await m3Api<{ channel: PlannerChannel }>(
        handle,
        'POST',
        `/api/workspaces/${workspaceId}/channels`,
        {
          type: 'planner',
          title: 'Pi Direct',
          plannerAgentId: null,
          defaultRoleId: piSpec.id,
        },
      );
      const piChId = piChRes.body.channel.id;

      await m3Api(handle, 'POST', `/api/channels/${piChId}/messages`, {
        content: '[scenario:midflight-steer] Initial Pi context',
      });
      await waitUntil(() => {
        const active = bundle!.runs.getActiveRunsForChannel(piChId, { includeSubtasks: false });
        if (active.length !== 1 || active[0]!.status !== 'running') {
          return false;
        }
        const detail = bundle!.runs.get(active[0]!.runId);
        return detail !== null && detail.events.some((e) => e.type === 'text_delta');
      });

      const piSteer = await m3Api<unknown>(handle, 'POST', `/api/channels/${piChId}/steer`, {
        prompt: '[scenario:midflight-steer] Steered Pi direction',
      });
      assert.equal(piSteer.status, 200);
      const parsedPiSteer = SteerChannelResponseSchema.parse(piSteer.body);
      assert.equal(parsedPiSteer.mode, 'abort_resume');
      assert.equal(parsedPiSteer.adapterId, 'pi');
      assert.ok(parsedPiSteer.newRunId !== null && parsedPiSteer.newRunId !== undefined);

      await waitUntil(async () => {
        const msgs = await m3Api<{ messages: Message[] }>(
          handle,
          'GET',
          `/api/channels/${piChId}/messages`,
        );
        return msgs.body.messages.some(
          (m) =>
            m.senderType === 'agent' &&
            m.content.includes('Steered pi response') &&
            m.content.includes('Steered Pi direction'),
        );
      });

      // 3. Group room abort_resume steer resets isPausedForUser and resumes loop cleanly
      const piGroupRes = await m3Api<{ channel: GroupRoom }>(
        handle,
        'POST',
        `/api/workspaces/${workspaceId}/channels`,
        {
          type: 'group',
          title: 'Pi RFC Room',
          maxAutoTurns: 2,
          members: [{ rosterAgentId: piSpec.id, stanceRole: '审计员' }],
        },
      );
      const piGroupId = piGroupRes.body.channel.id;

      await m3Api(handle, 'POST', `/api/channels/${piGroupId}/messages`, {
        content: '[scenario:midflight-steer] Initial group topic',
      });
      await waitUntil(() => {
        const active = bundle!.runs.getActiveRunsForChannel(piGroupId, { includeSubtasks: false });
        if (active.length !== 1 || active[0]!.status !== 'running') {
          return false;
        }
        const detail = bundle!.runs.get(active[0]!.runId);
        return detail !== null && detail.events.some((e) => e.type === 'text_delta');
      });

      const groupSteer = await m3Api<unknown>(handle, 'POST', `/api/channels/${piGroupId}/steer`, {
        prompt: '[scenario:midflight-steer] Steered group topic',
      });
      assert.equal(groupSteer.status, 200);
      const parsedGroupSteer = SteerChannelResponseSchema.parse(groupSteer.body);
      assert.equal(parsedGroupSteer.mode, 'abort_resume');
      assert.ok(parsedGroupSteer.newRunId !== null && parsedGroupSteer.newRunId !== undefined);

      await waitUntil(async () => {
        const msgs = await m3Api<{ messages: Message[] }>(
          handle,
          'GET',
          `/api/channels/${piGroupId}/messages`,
        );
        return msgs.body.messages.some(
          (m) => m.senderType === 'agent' && m.content.includes('Steered group topic'),
        );
      });
    } finally {
      await handle.shutdown();
      await cleanupDir(iso.tmp);
    }
  });

  it('POST /api/channels/:id/queue enqueues FIFO turns while busy, auto-drains on idle, and handles idle-race drain', async () => {
    const iso = makeCanonicalIsolatedEnv('ad-v4routes-queue-');

    let bundle: M5RuntimeBundle | undefined;
    const handle = await startDaemonRuntime({
      stateDir: path.join(iso.tmp, 'state'),
      host: '127.0.0.1',
      port: 0,
      env: iso.env,
      configureServer: (ctx) => {
        const configured = m5ConfigureServer({
          env: iso.env,
          userHomeDir: iso.home,
          wakeupDebounceMs: 10,
        })(ctx);
        bundle = configured.bundle;
        return configured;
      },
    });

    try {
      assert.ok(bundle !== undefined);
      await bundle.presets.waitForStartup(5000);

      let stopWs!: () => void;
      const wsStopped = new Promise<void>((r) => {
        stopWs = r;
      });
      const framesPromise = collectWsFrames(handle.address.baseUrl, handle.daemonToken, wsStopped);

      const repoDir = createTempGitRepo(iso.tmp, 'queue-repo', 'main');
      const wsRes = await m3Api<{ workspace: { id: string } }>(handle, 'POST', '/api/workspaces', {
        name: 'Queue WS',
        repoPath: repoDir,
      });
      const workspaceId = wsRes.body.workspace.id;

      const specRes = await m3Api<{ agent: RosterAgent }>(handle, 'POST', '/api/roster-agents', {
        displayName: 'Queue Specialist',
        adapterId: 'claude-code',
        canDelegate: false,
      });
      const spec = specRes.body.agent;

      const chRes = await m3Api<{ channel: PlannerChannel }>(
        handle,
        'POST',
        `/api/workspaces/${workspaceId}/channels`,
        {
          type: 'planner',
          title: 'Queue Thread',
          plannerAgentId: null,
          defaultRoleId: spec.id,
        },
      );
      const channelId = chRes.body.channel.id;

      // Start Turn 1 using midflight-steer so it deterministically stays busy while Q1 & Q2 are queued
      await m3Api(handle, 'POST', `/api/channels/${channelId}/messages`, {
        content: '[scenario:midflight-steer] Turn 1 busy work',
      });
      await waitUntil(() => {
        const active = bundle!.runs.getActiveRunsForChannel(channelId, { includeSubtasks: false });
        if (active.length !== 1 || active[0]!.status !== 'running') {
          return false;
        }
        const detail = bundle!.runs.get(active[0]!.runId);
        return detail !== null && detail.events.some((e) => e.type === 'text_delta');
      });

      // Enqueue Q1 and Q2 while Turn 1 is active
      const q1 = await m3Api<unknown>(handle, 'POST', `/api/channels/${channelId}/queue`, {
        content: 'Queued item 1',
      });
      assert.equal(q1.status, 201);
      const parsedQ1 = QueueChannelMessageResponseSchema.parse(q1.body);
      assert.equal(parsedQ1.position, 1);
      assert.equal(parsedQ1.queuedCount, 1);

      const q2 = await m3Api<unknown>(handle, 'POST', `/api/channels/${channelId}/queue`, {
        content: 'Queued item 2',
      });
      assert.equal(q2.status, 201);
      const parsedQ2 = QueueChannelMessageResponseSchema.parse(q2.body);
      assert.equal(parsedQ2.position, 2);
      assert.equal(parsedQ2.queuedCount, 2);

      // Complete Turn 1 via steer -> Q1 & Q2 must auto-drain sequentially in FIFO order
      const steerFinish = await m3Api<unknown>(handle, 'POST', `/api/channels/${channelId}/steer`, {
        prompt: 'Complete Turn 1 now',
      });
      assert.equal(steerFinish.status, 200);

      // Wait for all 3 turns to finish
      await waitUntil(async () => {
        const msgs = await m3Api<{ messages: Message[] }>(
          handle,
          'GET',
          `/api/channels/${channelId}/messages`,
        );
        const agentMsgs = msgs.body.messages.filter((m) => m.senderType === 'agent');
        return agentMsgs.length >= 3;
      });

      const msgsAfterDrain = await m3Api<{ messages: Message[] }>(
        handle,
        'GET',
        `/api/channels/${channelId}/messages`,
      );
      const agentContents = msgsAfterDrain.body.messages
        .filter((m) => m.senderType === 'agent')
        .map((m) => m.content);
      assert.ok(agentContents[0]!.includes('Complete Turn 1 now'));
      assert.ok(agentContents[1]!.includes('Queued item 1'));
      assert.ok(agentContents[2]!.includes('Queued item 2'));

      // Idle-race check: calling /queue while channel is already idle immediately drains and runs
      await waitUntil(
        () =>
          !bundle!.orchestrator.isChannelBusy(channelId) &&
          bundle!.channelQueue.getState(channelId).queuedCount === 0,
      );
      const qIdle = await m3Api<unknown>(handle, 'POST', `/api/channels/${channelId}/queue`, {
        content: 'Queued while already idle',
      });
      assert.equal(qIdle.status, 201);

      await waitUntil(async () => {
        const msgs = await m3Api<{ messages: Message[] }>(
          handle,
          'GET',
          `/api/channels/${channelId}/messages`,
        );
        return msgs.body.messages.some(
          (m) => m.senderType === 'agent' && m.content.includes('Queued while already idle'),
        );
      });

      stopWs();
      const wsFrames = await framesPromise;
      const queueEvents = wsFrames.filter(
        (e) => e.event_type === 'channel.queue_updated' && e.channel_id === channelId,
      );
      assert.ok(queueEvents.length >= 4);
    } finally {
      await handle.shutdown();
      await cleanupDir(iso.tmp);
    }
  });

  it('POST /api/channels/:id/queue validates attachment ownership at enqueue time and still delivers image-only turns', async () => {
    const iso = makeCanonicalIsolatedEnv('ad-v4routes-queue-att-');
    let bundle: M5RuntimeBundle | undefined;
    const handle = await startDaemonRuntime({
      stateDir: path.join(iso.tmp, 'state'),
      host: '127.0.0.1',
      port: 0,
      env: iso.env,
      configureServer: (ctx) => {
        const configured = m5ConfigureServer({
          env: iso.env,
          userHomeDir: iso.home,
          wakeupDebounceMs: 10,
        })(ctx);
        bundle = configured.bundle;
        return configured;
      },
    });

    try {
      assert.ok(bundle !== undefined);
      await bundle.presets.waitForStartup(5000);

      const repoDir = createTempGitRepo(iso.tmp, 'queue-att-repo', 'main');
      const wsRes = await m3Api<{ workspace: { id: string } }>(handle, 'POST', '/api/workspaces', {
        name: 'Queue Att WS',
        repoPath: repoDir,
      });
      const workspaceId = wsRes.body.workspace.id;

      const channelARes = await m3Api<{ channel: GroupRoom }>(
        handle,
        'POST',
        `/api/workspaces/${workspaceId}/channels`,
        { type: 'group', title: 'Attachment A', isolationMode: 'local' },
      );
      const channelBRes = await m3Api<{ channel: GroupRoom }>(
        handle,
        'POST',
        `/api/workspaces/${workspaceId}/channels`,
        { type: 'group', title: 'Attachment B', isolationMode: 'local' },
      );
      const channelA = channelARes.body.channel;
      const channelB = channelBRes.body.channel;

      const tinyPng =
        'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII=';
      const uploadRes = await m3Api<{ attachment: { id: string } }>(
        handle,
        'POST',
        `/api/channels/${channelA.id}/attachments`,
        { name: 'shot.png', mimeType: 'image/png', dataBase64: tinyPng },
      );
      assert.equal(uploadRes.status, 201);
      const attachmentId = uploadRes.body.attachment.id;

      const cross = await m3Api<{ code: string; message: string }>(
        handle,
        'POST',
        `/api/channels/${channelB.id}/queue`,
        { attachmentIds: [attachmentId] },
      );
      assert.equal(cross.status, 404);
      assert.equal(cross.body.code, 'ATTACHMENT_NOT_FOUND');
      assert.equal(cross.body.message.includes(channelA.id), false);

      const unknown = await m3Api<{ code: string }>(
        handle,
        'POST',
        `/api/channels/${channelB.id}/queue`,
        { attachmentIds: ['att_00000000-0000-4000-8000-000000000000'] },
      );
      assert.equal(unknown.status, 404);
      assert.equal(unknown.body.code, 'ATTACHMENT_NOT_FOUND');

      const invalid = await m3Api<{ code: string }>(
        handle,
        'POST',
        `/api/channels/${channelB.id}/queue`,
        { attachmentIds: ['bad id with space'] },
      );
      assert.equal(invalid.status, 400);

      const tooMany = await m3Api<{ code: string }>(
        handle,
        'POST',
        `/api/channels/${channelB.id}/queue`,
        { attachmentIds: Array.from({ length: 9 }, () => attachmentId) },
      );
      assert.equal(tooMany.status, 400);

      assert.equal(bundle.channelQueue.getState(channelB.id).queuedCount, 0);

      const imageOnly = await m3Api<unknown>(handle, 'POST', `/api/channels/${channelA.id}/queue`, {
        content: '',
        attachmentIds: [attachmentId],
      });
      assert.equal(imageOnly.status, 201);

      const msgs = await m3Api<{ messages: Message[] }>(
        handle,
        'GET',
        `/api/channels/${channelA.id}/messages`,
      );
      const delivered = msgs.body.messages.find(
        (m) =>
          m.senderType === 'user' &&
          (m.metadata.attachments ?? []).some((a) => a.id === attachmentId),
      );
      assert.ok(delivered !== undefined);
    } finally {
      await handle.shutdown();
      await cleanupDir(iso.tmp);
    }
  });

  it('POST /api/channels/:id/queue dedupes duplicate attachment ids and delivers a single attachment', async () => {
    const iso = makeCanonicalIsolatedEnv('ad-v4routes-queue-dedupe-');
    let bundle: M5RuntimeBundle | undefined;
    const handle = await startDaemonRuntime({
      stateDir: path.join(iso.tmp, 'state'),
      host: '127.0.0.1',
      port: 0,
      env: iso.env,
      configureServer: (ctx) => {
        const configured = m5ConfigureServer({
          env: iso.env,
          userHomeDir: iso.home,
          wakeupDebounceMs: 10,
        })(ctx);
        bundle = configured.bundle;
        return configured;
      },
    });

    try {
      assert.ok(bundle !== undefined);
      await bundle.presets.waitForStartup(5000);

      const repoDir = createTempGitRepo(iso.tmp, 'queue-dedupe-repo', 'main');
      const wsRes = await m3Api<{ workspace: { id: string } }>(handle, 'POST', '/api/workspaces', {
        name: 'Queue Dedupe WS',
        repoPath: repoDir,
      });
      const workspaceId = wsRes.body.workspace.id;

      const channelRes = await m3Api<{ channel: GroupRoom }>(
        handle,
        'POST',
        `/api/workspaces/${workspaceId}/channels`,
        { type: 'group', title: 'Dedupe', isolationMode: 'local' },
      );
      const channel = channelRes.body.channel;

      const tinyPng =
        'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII=';
      const uploadRes = await m3Api<{ attachment: { id: string } }>(
        handle,
        'POST',
        `/api/channels/${channel.id}/attachments`,
        { name: 'shot.png', mimeType: 'image/png', dataBase64: tinyPng },
      );
      assert.equal(uploadRes.status, 201);
      const attachmentId = uploadRes.body.attachment.id;

      const dup = await m3Api<{ code: string }>(
        handle,
        'POST',
        `/api/channels/${channel.id}/queue`,
        { attachmentIds: [attachmentId, attachmentId, attachmentId] },
      );
      assert.equal(dup.status, 201);

      const msgs = await m3Api<{ messages: Message[] }>(
        handle,
        'GET',
        `/api/channels/${channel.id}/messages`,
      );
      const delivered = msgs.body.messages.find(
        (m) => m.senderType === 'user' && (m.metadata.attachments ?? []).length > 0,
      );
      assert.ok(delivered !== undefined);
      assert.equal((delivered.metadata.attachments ?? []).length, 1);
      assert.equal((delivered.metadata.attachments ?? [])[0]!.id, attachmentId);
    } finally {
      await handle.shutdown();
      await cleanupDir(iso.tmp);
    }
  });

  it('publishes channel.queue_item_failed when a queued turn dispatches to a now-missing channel', async () => {
    const iso = makeCanonicalIsolatedEnv('ad-v4routes-queue-ghost-');
    let bundle: M5RuntimeBundle | undefined;
    let store: SqliteStore | undefined;
    const handle = await startDaemonRuntime({
      stateDir: path.join(iso.tmp, 'state'),
      host: '127.0.0.1',
      port: 0,
      env: iso.env,
      configureServer: (ctx) => {
        store = ctx.store;
        const configured = m5ConfigureServer({
          env: iso.env,
          userHomeDir: iso.home,
          wakeupDebounceMs: 10,
        })(ctx);
        bundle = configured.bundle;
        return configured;
      },
    });

    try {
      assert.ok(bundle !== undefined);
      assert.ok(store !== undefined);
      await bundle.presets.waitForStartup(5000);

      const repoDir = createTempGitRepo(iso.tmp, 'queue-ghost-repo', 'main');
      const wsRes = await m3Api<{ workspace: { id: string } }>(handle, 'POST', '/api/workspaces', {
        name: 'Queue Ghost WS',
        repoPath: repoDir,
      });
      const workspaceId = wsRes.body.workspace.id;

      const channelRes = await m3Api<{ channel: GroupRoom }>(
        handle,
        'POST',
        `/api/workspaces/${workspaceId}/channels`,
        { type: 'group', title: 'Ghost', isolationMode: 'local' },
      );
      const channel = channelRes.body.channel;

      bundle.channelQueue.enqueue({
        workspaceId,
        channelId: channel.id,
        content: 'turn racing channel deletion',
      });

      // Simulate the narrow dispatch race: the channel disappears after enqueue but before drain.
      assert.equal(store.repos.channels.delete(channel.id), true);

      assert.equal(await bundle.channelQueue.drainNextIfIdle(channel.id), true);

      const events = await listEvents(handle);
      const failures = events.filter((e) => e.event_type === 'channel.queue_item_failed');
      assert.equal(failures.length, 1);
      const failed = failures[0]!;
      assert.equal(failed.channel_id, channel.id);
      const payload = failed.payload as { channelId?: string; reason?: string };
      assert.equal(payload.channelId, channel.id);
      assert.match(payload.reason ?? '', /not found/i);
      assert.equal(bundle.channelQueue.list(channel.id).length, 0);
    } finally {
      await handle.shutdown();
      await cleanupDir(iso.tmp);
    }
  });

  it('POST /api/channels/:id/abort clears queue and aborts both primary planner turn and active subtasks', async () => {
    const iso = makeCanonicalIsolatedEnv('ad-v4routes-abort-');
    let bundle: M5RuntimeBundle | undefined;
    const handle = await startDaemonRuntime({
      stateDir: path.join(iso.tmp, 'state'),
      host: '127.0.0.1',
      port: 0,
      env: iso.env,
      configureServer: (ctx) => {
        const configured = m5ConfigureServer({
          env: iso.env,
          userHomeDir: iso.home,
          wakeupDebounceMs: 10,
        })(ctx);
        bundle = configured.bundle;
        return configured;
      },
    });

    try {
      assert.ok(bundle !== undefined);
      await bundle.presets.waitForStartup(5000);

      const repoDir = createTempGitRepo(iso.tmp, 'abort-repo', 'main');
      const wsRes = await m3Api<{ workspace: Workspace }>(handle, 'POST', '/api/workspaces', {
        name: 'Abort WS',
        repoPath: repoDir,
      });
      const workspace = wsRes.body.workspace;
      const workspaceId = workspace.id;

      const plannerRes = await m3Api<{ agent: RosterAgent }>(handle, 'POST', '/api/roster-agents', {
        displayName: 'Abort Planner',
        adapterId: 'claude-code',
        canDelegate: true,
      });
      const execRes = await m3Api<{ agent: RosterAgent }>(handle, 'POST', '/api/roster-agents', {
        displayName: 'Hang Executor',
        adapterId: 'claude-code',
        canDelegate: false,
      });
      const plannerAgent = plannerRes.body.agent;
      const execAgent = execRes.body.agent;

      const chRes = await m3Api<{ channel: PlannerChannel }>(
        handle,
        'POST',
        `/api/workspaces/${workspaceId}/channels`,
        {
          type: 'planner',
          title: 'Abort Thread',
          plannerAgentId: plannerAgent.id,
          defaultRoleId: plannerAgent.id,
        },
      );
      const channelId = chRes.body.channel.id;

      // Delegate a hanging Tier-1 subtask + queue a pending message + start a hanging primary planner turn
      await bundle.orchestrator.startTier1Delegation({
        channel: chRes.body.channel,
        workspace,
        plannerAgent,
        input: {
          title: 'Hanging Subtask',
          prompt: '[scenario:hang] Wait until aborted',
          assigneeRosterId: execAgent.id,
          allowPaths: [],
          isolationPreference: 'local',
        },
      });
      await waitUntil(
        () =>
          bundle!.runs.getActiveRunsForChannel(channelId, { includeSubtasks: true }).length === 1,
      );

      // Enqueue a queued message on the channel
      const qRes = await m3Api<unknown>(handle, 'POST', `/api/channels/${channelId}/queue`, {
        content: 'Should be cleared by abort',
      });
      assert.equal(qRes.status, 201);

      // Trigger a hanging primary planner turn
      await m3Api(handle, 'POST', `/api/channels/${channelId}/messages`, {
        content: '[scenario:hang] Primary turn also hangs',
      });
      await waitUntil(() => {
        const active = bundle!.runs.getActiveRunsForChannel(channelId, { includeSubtasks: true });
        return active.length === 2 && active.every((r) => r.status === 'running');
      });

      const abortRes = await m3Api<unknown>(handle, 'POST', `/api/channels/${channelId}/abort`);
      assert.equal(abortRes.status, 200);
      const parsedAbort = AbortChannelResponseSchema.parse(abortRes.body);
      assert.equal(parsedAbort.channelId, channelId);
      assert.equal(parsedAbort.clearedQueueCount, 1);
      assert.equal(parsedAbort.status, 'aborted');
      assert.equal(parsedAbort.abortedRunIds.length, 2);
      assert.equal(bundle.channelQueue.getState(channelId).queuedCount, 0);
      assert.equal(
        bundle.runs.getActiveRunsForChannel(channelId, { includeSubtasks: true }).length,
        0,
      );
    } finally {
      await handle.shutdown();
      await cleanupDir(iso.tmp);
    }
  });

  it('group channel turn with multiple members produces an agent reply observable via message.created over WS', async () => {
    const iso = makeCanonicalIsolatedEnv('ad-v4routes-rfc-');
    let bundle: M5RuntimeBundle | undefined;
    const handle = await startDaemonRuntime({
      stateDir: path.join(iso.tmp, 'state'),
      host: '127.0.0.1',
      port: 0,
      env: iso.env,
      configureServer: (ctx) => {
        const configured = m5ConfigureServer({
          env: iso.env,
          userHomeDir: iso.home,
          wakeupDebounceMs: 10,
        })(ctx);
        bundle = configured.bundle;
        return configured;
      },
    });

    try {
      assert.ok(bundle !== undefined);
      await bundle.presets.waitForStartup(5000);

      let stopWs!: () => void;
      const wsStopped = new Promise<void>((r) => {
        stopWs = r;
      });
      const framesPromise = collectWsFrames(handle.address.baseUrl, handle.daemonToken, wsStopped);

      const repoDir = createTempGitRepo(iso.tmp, 'rfc-repo', 'main');
      const wsRes = await m3Api<{ workspace: { id: string } }>(handle, 'POST', '/api/workspaces', {
        name: 'OpenMaus Group WS',
        repoPath: repoDir,
      });
      const workspaceId = wsRes.body.workspace.id;

      const blueRes = await m3Api<{ agent: RosterAgent }>(handle, 'POST', '/api/roster-agents', {
        displayName: 'Blue Architect',
        adapterId: 'claude-code',
        canDelegate: false,
      });
      const redRes = await m3Api<{ agent: RosterAgent }>(handle, 'POST', '/api/roster-agents', {
        displayName: 'Red Auditor',
        adapterId: 'claude-code',
        canDelegate: false,
      });
      const blue = blueRes.body.agent;
      const red = redRes.body.agent;

      const rfcRes = await m3Api<{ channel: GroupRoom }>(
        handle,
        'POST',
        `/api/workspaces/${workspaceId}/channels`,
        {
          type: 'group',
          title: 'Auth Token OpenMaus Room',
          isolationMode: 'local',
          members: [
            { rosterAgentId: blue.id, roleInRoom: 'Blue Lead' },
            { rosterAgentId: red.id, roleInRoom: 'Red Team' },
          ],
        },
      );
      const rfcRoomId = rfcRes.body.channel.id;

      await m3Api(handle, 'POST', `/api/channels/${rfcRoomId}/messages`, {
        content: '@Blue Architect Please evaluate JWT vs opaque token',
      });

      await waitUntil(async () => {
        const msgs = await m3Api<{ messages: Message[] }>(
          handle,
          'GET',
          `/api/channels/${rfcRoomId}/messages`,
        );
        return msgs.body.messages.filter((m) => m.senderType === 'agent').length >= 1;
      });

      stopWs();
      const wsFrames = await framesPromise;
      assert.ok(wsFrames.some((e) => e.event_type === 'message.created'));
    } finally {
      await handle.shutdown();
      await cleanupDir(iso.tmp);
    }
  });
});
