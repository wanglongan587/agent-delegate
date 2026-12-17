import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import { ChannelResponseSchema, WorkspaceResponseSchema } from '@agent-delegate/shared';
import {
  cleanupDir,
  m3Api,
  makeIsolatedEnv,
  rawM3HttpRequest,
  startM5Daemon,
} from './m3-test-fixture.js';

// Minimal valid 1x1 PNG (67 bytes)
const TINY_PNG_BYTES = Buffer.from(
  'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII=',
  'base64',
);

interface UploadResponse {
  readonly attachment: {
    readonly id: string;
    readonly mimeType: string;
    readonly sizeBytes: number;
  };
}

describe('M4 channel attachment GET authentication (D-03 / O-1)', { timeout: 60_000 }, () => {
  it('never accepts ?token= as authentication and rejects it with 400 only after Bearer auth succeeds', async () => {
    const iso = makeIsolatedEnv('ad-m4-att-auth-');
    const handle = await startM5Daemon(iso);
    try {
      const wsRes = await m3Api<unknown>(handle, 'POST', '/api/workspaces', {
        name: 'Attachment Auth WS',
      });
      assert.equal(wsRes.status, 201);
      const ws = WorkspaceResponseSchema.parse(wsRes.body).workspace;

      const chRes = await m3Api<unknown>(handle, 'POST', `/api/workspaces/${ws.id}/channels`, {
        title: 'Attachment Auth Channel',
      });
      assert.equal(chRes.status, 201);
      const channel = ChannelResponseSchema.parse(chRes.body).channel;

      const uploadRes = await m3Api<UploadResponse>(
        handle,
        'POST',
        `/api/channels/${channel.id}/attachments`,
        {
          name: 'shot.png',
          mimeType: 'image/png',
          dataBase64: TINY_PNG_BYTES.toString('base64'),
        },
      );
      assert.equal(uploadRes.status, 201);
      assert.equal(uploadRes.body.attachment.mimeType, 'image/png');
      assert.equal(uploadRes.body.attachment.sizeBytes, TINY_PNG_BYTES.length);

      const attachmentPath = `/api/channels/${channel.id}/attachments/${uploadRes.body.attachment.id}`;

      // No Authorization header -> 401 from the auth middleware.
      const noAuth = await rawM3HttpRequest(handle, { method: 'GET', path: attachmentPath });
      assert.equal(noAuth.status, 401);
      assert.equal((JSON.parse(noAuth.text) as { code: string }).code, 'UNAUTHORIZED');

      // Correct token in the query string alone is never authentication -> 401, not the route's 400.
      const queryTokenAlone = await rawM3HttpRequest(handle, {
        method: 'GET',
        path: `${attachmentPath}?token=${encodeURIComponent(handle.daemonToken)}`,
      });
      assert.equal(queryTokenAlone.status, 401);
      assert.equal((JSON.parse(queryTokenAlone.text) as { code: string }).code, 'UNAUTHORIZED');

      // Wrong Bearer token -> 401.
      const wrongBearer = await rawM3HttpRequest(handle, {
        method: 'GET',
        path: attachmentPath,
        headers: { Authorization: 'Bearer wrong-token' },
      });
      assert.equal(wrongBearer.status, 401);

      // Valid Bearer + ?token=... reaches the route handler and is rejected with 400 INVALID_QUERY.
      const bearerAndQueryToken = await rawM3HttpRequest(handle, {
        method: 'GET',
        path: `${attachmentPath}?token=${encodeURIComponent(handle.daemonToken)}`,
        headers: { Authorization: `Bearer ${handle.daemonToken}` },
      });
      assert.equal(bearerAndQueryToken.status, 400);
      assert.equal((JSON.parse(bearerAndQueryToken.text) as { code: string }).code, 'INVALID_QUERY');

      // Valid Bearer without a query token succeeds with the attachment bytes and security headers.
      const ok = await rawM3HttpRequest(handle, {
        method: 'GET',
        path: attachmentPath,
        headers: { Authorization: `Bearer ${handle.daemonToken}` },
      });
      assert.equal(ok.status, 200);
      assert.equal(ok.headers['content-type'], 'image/png');
      assert.equal(ok.headers['content-length'], String(TINY_PNG_BYTES.length));
      assert.equal(ok.headers['cache-control'], 'private, no-store');
      assert.equal(ok.headers['x-content-type-options'], 'nosniff');
      assert.equal(ok.headers['content-security-policy'], "default-src 'none'; sandbox");
    } finally {
      await handle.shutdown();
      await cleanupDir(iso.tmp);
    }
  });
});
