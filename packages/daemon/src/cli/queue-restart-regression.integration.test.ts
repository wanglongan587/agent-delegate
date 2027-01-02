import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { describe, it } from 'node:test';
import {
  type Message,
  type PlannerChannel,
  QueueChannelMessageResponseSchema,
  type RosterAgent,
} from '@agent-delegate/contracts';
import { SqliteStore } from '../adapters/sqlite/sqlite-store.js';
import {
  cleanupDir,
  createTempGitRepo,
  listEvents,
  m3Api,
  makeIsolatedEnv,
} from '@agent-delegate/test-kit';
import { startDaemonRuntime } from '../composition/daemon-serve-runtime.js';
import { m5ConfigureServer } from '../composition/create-daemon-runtime.js';
import type { M5RuntimeBundle } from '../composition/runtime-types.js';

async function waitUntil(fn: () => Promise<boolean> | boolean, timeoutMs = 25_000): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (await fn()) {
      return;
    }
    await new Promise((r) => setTimeout(r, 35));
  }
  throw new Error(`Condition not met within ${timeoutMs}ms`);
}

function makeCanonicalIso(prefix: string) {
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
      USERPROFILE: home,
      TMPDIR: tmpDir,
      TMP: tmpDir,
      TEMP: tmpDir,
      FAKE_CLI_STATE_DIR: path.join(tmp, 'fake-state'),
    },
  };
}

describe(
  'AD-02 (I09/R04): Persistent channel_turn_queue across daemon shutdown & restart',
  { timeout: 120_000 },
  () => {
    it('preserves Q1/Q2 across graceful /api/daemon/shutdown, drains post-listen in exact FIFO order, and prevents duplicate dispatching on restart', async () => {
      const iso = makeCanonicalIso('ad-i09-restart-');
      const stateDir = path.join(iso.tmp, 'state');
      const scenarioFile = path.join(iso.tmp, 'fake-scenario.json');
      fs.writeFileSync(scenarioFile, JSON.stringify({ pi: 'hang' }), 'utf8');
      const envWithScenarioFile: NodeJS.ProcessEnv = {
        ...iso.env,
        FAKE_CLI_SCENARIO_FILE: scenarioFile,
      };

      let bundle1: M5RuntimeBundle | undefined;
      const handle1 = await startDaemonRuntime({
        stateDir,
        host: '127.0.0.1',
        port: 0,
        env: envWithScenarioFile,
        configureServer: (ctx) => {
          const configured = m5ConfigureServer({
            env: envWithScenarioFile,
            userHomeDir: iso.home,
            wakeupDebounceMs: 10,
          })(ctx);
          bundle1 = configured.bundle;
          return configured;
        },
      });

      let channelId = '';
      let workspaceId: string;

      try {
        assert.ok(bundle1 !== undefined);
        await bundle1.presets.waitForStartup(5000);

        const repoDir = createTempGitRepo(iso.tmp, 'i09-repo', 'main');
        const wsRes = await m3Api<{ workspace: { id: string } }>(
          handle1,
          'POST',
          '/api/workspaces',
          {
            name: 'I09 WS',
            repoPath: repoDir,
          },
        );
        assert.equal(wsRes.status, 201);
        workspaceId = wsRes.body.workspace.id;

        const agentRes = await m3Api<{ agent: RosterAgent }>(
          handle1,
          'POST',
          '/api/roster-agents',
          {
            displayName: 'Queue QA',
            adapterId: 'pi',
            canDelegate: false,
          },
        );
        assert.equal(agentRes.status, 201);

        const chRes = await m3Api<{ channel: PlannerChannel }>(
          handle1,
          'POST',
          `/api/workspaces/${workspaceId}/channels`,
          {
            type: 'planner',
            title: 'I09 Thread',
            plannerAgentId: null,
            defaultRoleId: agentRes.body.agent.id,
          },
        );
        assert.equal(chRes.status, 201);
        channelId = chRes.body.channel.id;

        // Start hanging turn (via FAKE_CLI_SCENARIO_FILE={pi:'hang'}) so Q1 and Q2 stay queued on Daemon 1
        const holdPost = await m3Api(handle1, 'POST', `/api/channels/${channelId}/messages`, {
          content: 'QA-I09-HOLD',
        });
        assert.equal(holdPost.status, 201);

        await waitUntil(() => {
          const active = bundle1!.runs.getActiveRunsForChannel(channelId, {
            includeSubtasks: false,
          });
          if (active.length !== 1 || active[0]!.status !== 'running') {
            return false;
          }
          const detail = bundle1!.runs.get(active[0]!.runId);
          return detail !== null && detail.events.some((e) => e.type === 'text_delta');
        });

        const q1Res = await m3Api<unknown>(handle1, 'POST', `/api/channels/${channelId}/queue`, {
          content: 'QA-I09-Q1',
        });
        assert.equal(q1Res.status, 201);
        const q1 = QueueChannelMessageResponseSchema.parse(q1Res.body);
        assert.equal(q1.position, 1);
        assert.equal(q1.queuedCount, 1);

        const q2Res = await m3Api<unknown>(handle1, 'POST', `/api/channels/${channelId}/queue`, {
          content: 'QA-I09-Q2',
        });
        assert.equal(q2Res.status, 201);
        const q2 = QueueChannelMessageResponseSchema.parse(q2Res.body);
        assert.equal(q2.position, 2);
        assert.equal(q2.queuedCount, 2);

        // Graceful shutdown via HTTP endpoint (matches I09 lifecycle)
        const shutdownRes = await m3Api<{ ok: boolean }>(handle1, 'POST', '/api/daemon/shutdown');
        assert.equal(shutdownRes.status, 200);
        await handle1.shutdownComplete;
      } catch (err) {
        await handle1.shutdown().catch(() => {});
        await cleanupDir(iso.tmp);
        throw err;
      }

      // While stopped: inspect SQLite directly — Q1 and Q2 must both remain 'queued' in FIFO seq order
      const stoppedStore = new SqliteStore({ dbPath: path.join(stateDir, 'state.sqlite') });
      try {
        const persistedRows = stoppedStore.repos.channelQueue.listByChannel(channelId);
        assert.deepEqual(
          persistedRows.map((r) => ({ content: r.content, status: r.status, seq: r.seq })),
          [
            { content: 'QA-I09-Q1', status: 'queued', seq: 1 },
            { content: 'QA-I09-Q2', status: 'queued', seq: 2 },
          ],
        );
        const stoppedMsgs = stoppedStore.repos.messages.listByChannel(channelId);
        assert.equal(
          stoppedMsgs.some(
            (m) => m.content.includes('QA-I09-Q1') || m.content.includes('QA-I09-Q2'),
          ),
          false,
          'Queued turns must not be prematurely popped or aborted during shutdown',
        );
      } finally {
        stoppedStore.close();
      }

      // Switch fake-pi scenario to happy-chat for Daemon 2 restart recovery
      fs.writeFileSync(scenarioFile, JSON.stringify({ pi: 'happy-chat' }), 'utf8');

      // Restart Daemon 2 on the SAME stateDir; verify post-bind drain + FIFO delivery
      let bundle2: M5RuntimeBundle | undefined;
      let sawServerListeningBeforeDrain: boolean | null = null;
      let sawNonEmptyBaseUrl = false;
      const handle2 = await startDaemonRuntime({
        stateDir,
        host: '127.0.0.1',
        port: 0,
        env: envWithScenarioFile,
        configureServer: (ctx) => {
          const configured = m5ConfigureServer({
            env: envWithScenarioFile,
            userHomeDir: iso.home,
            wakeupDebounceMs: 10,
          })(ctx);
          bundle2 = configured.bundle;
          const origAfterStart = configured.onAfterStart;
          return {
            ...configured,
            onAfterStart: async () => {
              sawServerListeningBeforeDrain = ctx.server.isListening;
              sawNonEmptyBaseUrl = (ctx.server.address?.baseUrl ?? '').length > 0;
              await origAfterStart?.();
            },
          };
        },
      });

      let lastSeqAfterQ1Q2: number;
      try {
        assert.ok(bundle2 !== undefined);
        assert.equal(
          sawServerListeningBeforeDrain,
          true,
          'Queue drain must start AFTER server.start()',
        );
        assert.equal(sawNonEmptyBaseUrl, true, 'baseUrlGetter() must be live before queue drain');

        try {
          await waitUntil(async () => {
            const msgs = await m3Api<{ messages: Message[] }>(
              handle2,
              'GET',
              `/api/channels/${channelId}/messages`,
            );
            const q1Agent = msgs.body.messages.filter(
              (m) => m.senderType === 'agent' && m.content.includes('QA-I09-Q1'),
            );
            const q2Agent = msgs.body.messages.filter(
              (m) => m.senderType === 'agent' && m.content.includes('QA-I09-Q2'),
            );
            return q1Agent.length === 1 && q2Agent.length === 1;
          });
        } catch (err) {
          const msgs = await m3Api<{ messages: Message[] }>(
            handle2,
            'GET',
            `/api/channels/${channelId}/messages`,
          );
          const evs = await listEvents(handle2);
          const queueRows = handle2.store.repos.channelQueue.listAll();
          throw new Error(
            `${(err as Error).message}\nmsgs=${JSON.stringify(msgs.body.messages.map((m) => ({ id: m.id, senderType: m.senderType, content: m.content })))}\nqueueRows=${JSON.stringify(queueRows)}\nevents=${JSON.stringify(evs.map((e) => ({ seq: e.seq_id, type: e.event_type, payload: e.payload })))}`,
            { cause: err },
          );
        }

        // Wait until channel is completely idle before sending CONTROL
        await waitUntil(
          () =>
            !bundle2!.orchestrator.isChannelBusy(channelId) &&
            bundle2!.channelQueue.getState(channelId).queuedCount === 0 &&
            bundle2!.runs.getActiveRunsForChannel(channelId, { includeSubtasks: false }).length ===
              0,
        );

        const ctrlRes = await m3Api<unknown>(handle2, 'POST', `/api/channels/${channelId}/queue`, {
          content: 'QA-I09-CONTROL',
        });
        assert.equal(ctrlRes.status, 201);
        assert.equal(QueueChannelMessageResponseSchema.parse(ctrlRes.body).position, 1);

        await waitUntil(async () => {
          const msgs = await m3Api<{ messages: Message[] }>(
            handle2,
            'GET',
            `/api/channels/${channelId}/messages`,
          );
          return msgs.body.messages.some(
            (m) => m.senderType === 'agent' && m.content.includes('QA-I09-CONTROL'),
          );
        });

        const finalMsgsRes = await m3Api<{ messages: Message[] }>(
          handle2,
          'GET',
          `/api/channels/${channelId}/messages`,
        );
        const msgs = finalMsgsRes.body.messages;
        for (const marker of ['QA-I09-Q1', 'QA-I09-Q2', 'QA-I09-CONTROL'] as const) {
          const userMsgs = msgs.filter((m) => m.senderType === 'user' && m.content === marker);
          const agentMsgs = msgs.filter(
            (m) => m.senderType === 'agent' && m.content.includes(marker),
          );
          assert.equal(userMsgs.length, 1, `Expected exactly 1 user message for ${marker}`);
          assert.equal(agentMsgs.length, 1, `Expected exactly 1 agent reply for ${marker}`);
        }

        // Exact FIFO ordering: Q1 user < Q1 agent < Q2 user < Q2 agent < CONTROL user < CONTROL agent
        const idx = (sender: 'user' | 'agent', marker: string) =>
          msgs.findIndex((m) =>
            sender === 'user'
              ? m.senderType === 'user' && m.content === marker
              : m.senderType === 'agent' && m.content.includes(marker),
          );
        assert.ok(idx('user', 'QA-I09-Q1') < idx('agent', 'QA-I09-Q1'));
        assert.ok(idx('agent', 'QA-I09-Q1') < idx('user', 'QA-I09-Q2'));
        assert.ok(idx('user', 'QA-I09-Q2') < idx('agent', 'QA-I09-Q2'));
        assert.ok(idx('agent', 'QA-I09-Q2') < idx('user', 'QA-I09-CONTROL'));
        assert.ok(idx('user', 'QA-I09-CONTROL') < idx('agent', 'QA-I09-CONTROL'));

        const events = await listEvents(handle2);
        const queueUpdatedEvents = events.filter(
          (e) => e.event_type === 'channel.queue_updated' && e.channel_id === channelId,
        );
        assert.ok(queueUpdatedEvents.length >= 4);
        lastSeqAfterQ1Q2 = events[events.length - 1]?.seq_id ?? 0;
        assert.ok(lastSeqAfterQ1Q2 > 0);
        assert.equal(handle2.store.repos.channelQueue.listByChannel(channelId).length, 0);
      } finally {
        await handle2.shutdown();
      }

      // Session 3: simulate crash leaving a 'dispatching' row for already-persisted QA-I09-CONTROL
      // plus a fresh 'queued' row QA-I09-Q3 -> must NOT duplicate QA-I09-CONTROL and must deliver Q3 once.
      const crashStore = new SqliteStore({ dbPath: path.join(stateDir, 'state.sqlite') });
      try {
        const existingMsgs = crashStore.repos.messages.listByChannel(channelId);
        const controlId = existingMsgs.find(
          (m) => m.senderType === 'user' && m.content === 'QA-I09-CONTROL',
        )!.id;
        crashStore.repos.channelQueue.enqueue({
          queueItemId: 'q_crash_dup',
          workspaceId,
          channelId,
          content: 'QA-I09-CONTROL',
          createdAt: '2026-12-06T00:00:00.000Z',
        });
        crashStore.repos.channelQueue.markDispatching('q_crash_dup', {
          afterMessageId: controlId - 1,
          dispatchStartedAt: '2026-12-06T00:00:01.000Z',
        });
        crashStore.repos.channelQueue.recordDispatchedMessage('q_crash_dup', controlId);
        crashStore.repos.channelQueue.enqueue({
          queueItemId: 'q_crash_next',
          workspaceId,
          channelId,
          content: 'QA-I09-Q3',
        });
      } finally {
        crashStore.close();
      }

      let bundle3: M5RuntimeBundle | undefined;
      const handle3 = await startDaemonRuntime({
        stateDir,
        host: '127.0.0.1',
        port: 0,
        env: envWithScenarioFile,
        configureServer: (ctx) => {
          const configured = m5ConfigureServer({
            env: envWithScenarioFile,
            userHomeDir: iso.home,
            wakeupDebounceMs: 10,
          })(ctx);
          bundle3 = configured.bundle;
          return configured;
        },
      });

      try {
        assert.ok(bundle3 !== undefined);
        await waitUntil(async () => {
          const msgs = await m3Api<{ messages: Message[] }>(
            handle3,
            'GET',
            `/api/channels/${channelId}/messages`,
          );
          return msgs.body.messages.some(
            (m) => m.senderType === 'agent' && m.content.includes('QA-I09-Q3'),
          );
        });

        const msgsAfter3 = (
          await m3Api<{ messages: Message[] }>(
            handle3,
            'GET',
            `/api/channels/${channelId}/messages`,
          )
        ).body.messages;
        assert.equal(
          msgsAfter3.filter((m) => m.senderType === 'user' && m.content === 'QA-I09-CONTROL')
            .length,
          1,
        );
        assert.equal(
          msgsAfter3.filter((m) => m.senderType === 'agent' && m.content.includes('QA-I09-CONTROL'))
            .length,
          1,
        );
        assert.equal(
          msgsAfter3.filter((m) => m.senderType === 'user' && m.content === 'QA-I09-Q3').length,
          1,
        );
        assert.equal(
          msgsAfter3.filter((m) => m.senderType === 'agent' && m.content.includes('QA-I09-Q3'))
            .length,
          1,
        );
        assert.equal(handle3.store.repos.channelQueue.listByChannel(channelId).length, 0);
      } finally {
        await handle3.shutdown();
        await cleanupDir(iso.tmp);
      }
    });
  },
);
