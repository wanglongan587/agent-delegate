import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { describe, it } from 'node:test';
import {
  WEB_CLIENT_DIST_DIR,
  WEB_CLIENT_INDEX_HTML,
  WEB_DIST_INDEX,
  assertCleanCliResult,
  startWave2Daemon,
} from '../harness/journey-client.mjs';

function extractReferencedAssets(indexHtml) {
  const refs = [];
  const regex = /(?:src|href)=["'](\/assets\/[^"']+)["']/g;
  let match;
  while ((match = regex.exec(indexHtml)) !== null) {
    if (match[1] && !refs.includes(match[1])) {
      refs.push(match[1]);
    }
  }
  return refs;
}

describe('Wave 2 M6: Built SPA Assets, Single-Port Static Hosting, Security Gates, UI CLI, Runtime Status & WS First-Frame Replay E2E', () => {
  it('verifies built web dist assets, SPA static/fallback/security routes, agent-delegate ui CLI, runtime status, and WS first-frame after_seq replay', async () => {
    // 1. Built asset integrity on disk
    assert.equal(fs.existsSync(WEB_DIST_INDEX), true, `Missing ${WEB_DIST_INDEX}`);
    assert.ok(fs.statSync(WEB_DIST_INDEX).size > 0, 'packages/web/dist/index.js must be non-empty');
    assert.equal(fs.existsSync(WEB_CLIENT_INDEX_HTML), true, `Missing ${WEB_CLIENT_INDEX_HTML}`);
    const indexHtml = fs.readFileSync(WEB_CLIENT_INDEX_HTML, 'utf8');
    assert.ok(indexHtml.length > 0, 'packages/web/dist/client/index.html must be non-empty');

    const assetRefs = extractReferencedAssets(indexHtml);
    assert.ok(
      assetRefs.some((p) => p.endsWith('.js')),
      `Expected at least one /assets/*.js reference in index.html, got ${JSON.stringify(assetRefs)}`,
    );
    assert.ok(
      assetRefs.some((p) => p.endsWith('.css')),
      `Expected at least one /assets/*.css reference in index.html, got ${JSON.stringify(assetRefs)}`,
    );
    for (const assetUrlPath of assetRefs) {
      const diskPath = path.join(WEB_CLIENT_DIST_DIR, assetUrlPath.slice(1));
      assert.equal(fs.existsSync(diskPath), true, `Referenced asset missing on disk: ${diskPath}`);
      assert.ok(fs.statSync(diskPath).size > 0, `Referenced asset is empty: ${diskPath}`);
    }

    const d = await startWave2Daemon({ label: 'm6', seedAuth: true });
    let ws1 = null;
    let ws2 = null;

    try {
      // 2. Static SPA & security perimeter over real daemon port
      const rootRes = await d.rawHttp({ method: 'GET', path: '/' });
      assert.equal(rootRes.status, 200);
      assert.equal(rootRes.headers['content-type'], 'text/html; charset=utf-8');
      assert.equal(rootRes.headers['cache-control'], 'no-store');
      assert.equal(rootRes.headers['x-content-type-options'], 'nosniff');
      assert.equal(rootRes.text, indexHtml);

      for (const assetUrlPath of assetRefs) {
        const assetRes = await d.rawHttp({ method: 'GET', path: assetUrlPath });
        assert.equal(assetRes.status, 200, `Expected 200 for ${assetUrlPath}`);
        assert.ok(assetRes.rawBody.byteLength > 0, `Expected non-empty body for ${assetUrlPath}`);
        assert.equal(assetRes.headers['cache-control'], 'public, max-age=31536000, immutable');
        assert.equal(assetRes.headers['x-content-type-options'], 'nosniff');
      }

      const spaFallbackRes = await d.rawHttp({ method: 'GET', path: '/workspaces/ws_123' });
      assert.equal(spaFallbackRes.status, 200);
      assert.equal(spaFallbackRes.headers['content-type'], 'text/html; charset=utf-8');
      assert.equal(spaFallbackRes.headers['cache-control'], 'no-store');
      assert.equal(spaFallbackRes.text, indexHtml);

      const missingAssetRes = await d.rawHttp({ method: 'GET', path: '/assets/missing.js' });
      assert.equal(missingAssetRes.status, 404);

      const unauthApiRes = await d.rawHttp({ method: 'GET', path: '/api/does-not-exist' });
      assert.equal(unauthApiRes.status, 401);

      const badHostRes = await d.rawHttp({
        method: 'GET',
        path: '/',
        hostHeader: `evil.com:${d.port}`,
      });
      assert.equal(badHostRes.status, 403);

      const badOriginRes = await d.rawHttp({
        method: 'GET',
        path: '/',
        originHeader: 'https://evil.com',
      });
      assert.equal(badOriginRes.status, 403);

      for (const travPath of ['/../daemon_token', '/%2e%2e/daemon_token']) {
        const travRes = await d.rawHttp({ method: 'GET', path: travPath });
        assert.equal(travRes.status, 400, `Expected 400 traversal rejection for ${travPath}`);
      }

      // 3. agent-delegate ui CLI command (#token= fragment, zero ?token=)
      const uiHuman = await d.runUiCli([]);
      assertCleanCliResult(uiHuman, { expectedExit: 0 });
      const expectedUrl = `http://127.0.0.1:${d.port}/#token=${d.token}`;
      assert.equal(uiHuman.stdout.trim(), expectedUrl);
      assert.equal(uiHuman.stdout.includes('?token='), false);

      const uiJson = await d.runUiCli(['--json']);
      assertCleanCliResult(uiJson, { expectedExit: 0 });
      assert.equal(uiJson.json.url, expectedUrl);
      assert.equal(uiJson.json.url.includes('?token='), false);
      assert.equal(uiJson.json.port, d.port);
      assert.equal(uiJson.json.pid, d.pid);

      // 4. GET /api/runtime/status reflects active/completed turns & usage & quota
      const rtInitial = await d.api('GET', '/api/runtime/status');
      assert.equal(rtInitial.status, 200);
      assert.equal(rtInitial.json.activeRuns, 0);
      assert.equal(rtInitial.json.usage.turns, 0);
      assert.equal(rtInitial.json.codexQuota, null);

      const hangRun = await d.api('POST', '/api/driver-runs', {
        adapterId: 'claude-code',
        prompt: '[scenario:hang] test active runtime status',
      });
      assert.equal(hangRun.status, 202);

      await d.waitUntil(
        async () => {
          const rt = await d.api('GET', '/api/runtime/status');
          return rt.json.activeRuns === 1 && rt.json.perAdapterActive['claude-code'] === 1;
        },
        { message: 'runtime status shows activeRuns=1' },
      );

      await d.api('POST', `/api/driver-runs/${encodeURIComponent(hangRun.json.runId)}/abort`, {});
      await d.waitUntil(
        async () => {
          const rt = await d.api('GET', '/api/runtime/status');
          return rt.json.activeRuns === 0;
        },
        { message: 'runtime status returns activeRuns=0 after abort' },
      );

      const chatRun = await d.api('POST', '/api/driver-runs', {
        adapterId: 'claude-code',
        prompt: '[scenario:happy-chat] test completed usage',
      });
      assert.equal(chatRun.status, 202);
      await d.waitUntil(
        async () => {
          const res = await d.api(
            'GET',
            `/api/driver-runs/${encodeURIComponent(chatRun.json.runId)}`,
          );
          return res.json.status === 'completed';
        },
        { message: 'happy-chat run completed' },
      );

      const rtAfter = await d.api('GET', '/api/runtime/status');
      assert.equal(rtAfter.status, 200);
      assert.equal(rtAfter.json.activeRuns, 0);
      assert.ok(rtAfter.json.usage.turns >= 2);
      assert.ok(rtAfter.json.usage.totalTokens > 0);
      assert.ok(rtAfter.json.latestSeqId > 0);

      const rtQuota = await d.api('GET', '/api/runtime/status?refreshQuota=1');
      assert.equal(rtQuota.status, 200);
      assert.ok(
        rtQuota.json.codexQuota !== null,
        'Expected codexQuota populated on ?refreshQuota=1',
      );
      assert.equal(rtQuota.json.codexQuota.adapterId, 'codex');

      // 5. WS ?token= query rejected, bad first-frame token closed with 1008, and First-Frame after_seq replay
      const wsQueryReject = await d.connectWsFirstFrame({
        wsPath: `/ws?token=${encodeURIComponent(d.token)}`,
        omitAuth: true,
      });
      assert.equal(wsQueryReject.upgraded, false);
      assert.equal(wsQueryReject.status, 400);
      assert.equal(wsQueryReject.json?.code, 'TOKEN_IN_QUERY_FORBIDDEN');

      const wsBadToken = await d.connectWsFirstFrame({
        authToken: 'wrong-token-value',
      });
      assert.equal(wsBadToken.upgraded, true);
      const closeInfo = await wsBadToken.waitForClose(5_000);
      assert.equal(closeInfo.code, 1008);

      // Generate domain events for replay testing
      const ws1Create = await d.api('POST', '/api/workspaces', {
        name: 'M6 WS Replay Workspace',
        repoPath: null,
      });
      assert.equal(ws1Create.status, 201);
      const createdWsId = ws1Create.json.workspace.id;

      const ws1Patch = await d.api('PATCH', `/api/workspaces/${createdWsId}`, {
        name: 'M6 WS Replay Workspace v2',
      });
      assert.equal(ws1Patch.status, 200);

      // First WS connection with First-Frame auth { type: 'auth', token, after_seq: 0 }
      ws1 = await d.openWsReplayCollector({ afterSeq: 0 });
      assert.equal(ws1.authenticatedFrame?.type, 'authenticated');
      assert.equal(ws1.replayCompleteFrame?.type, 'replay_complete');
      assert.ok(ws1.replayedEvents.some((e) => e.event_type === 'workspace.created'));
      assert.ok(ws1.replayedEvents.some((e) => e.event_type === 'workspace.updated'));

      const createdEvt = ws1.replayedEvents.find((e) => e.event_type === 'workspace.created');
      assert.ok(createdEvt && Number.isInteger(createdEvt.seq_id));
      const midSeq = createdEvt.seq_id;
      await ws1.close();
      ws1 = null;

      // Emit a missed event while disconnected
      const memUpdate = await d.api('PUT', `/api/workspaces/${createdWsId}/memory`, {
        contentMarkdown: '# Missed While Disconnected\n',
      });
      assert.equal(memUpdate.status, 200);

      // Reconnect via First-Frame auth { type: 'auth', token, after_seq: midSeq }
      ws2 = await d.openWsReplayCollector({ afterSeq: midSeq });
      assert.equal(ws2.authenticatedFrame?.type, 'authenticated');
      assert.equal(ws2.replayCompleteFrame?.type, 'replay_complete');
      assert.ok(ws2.replayedEvents.length >= 2);
      for (const ev of ws2.replayedEvents) {
        assert.ok(
          ev.seq_id > midSeq,
          `Replayed event seq_id ${ev.seq_id} must be > midSeq ${midSeq}`,
        );
      }
      assert.ok(
        ws2.replayedEvents.some((e) => e.event_type === 'workspace.memory_updated'),
        'Reconnect replay must recover missed workspace.memory_updated event',
      );

      // Verify live event streaming after replay_complete
      const delRes = await d.api('DELETE', `/api/workspaces/${createdWsId}`);
      assert.equal(delRes.status, 200);
      const liveDelEvt = await ws2.waitForEvent(
        (e) => e.event_type === 'workspace.deleted' && e.workspace_id === createdWsId,
        10_000,
      );
      assert.ok(liveDelEvt.seq_id > ws2.replayCompleteFrame.through_seq_id);
    } finally {
      if (ws1) {
        await ws1.close();
      }
      if (ws2) {
        await ws2.close();
      }
      await d.dispose();
    }
  });
});
