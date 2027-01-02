import assert from 'node:assert/strict';
import path from 'node:path';
import { it } from 'node:test';
import { cleanupDir, makeIsolatedEnv, rawHttpRequest } from '@agent-delegate/test-kit';
import { m5ConfigureServer } from '../../composition/create-daemon-runtime.js';
import { startDaemonRuntime } from '../../composition/daemon-serve-runtime.js';

it('GET and POST automatic-memory are authenticated, scoped and revision checked', async () => {
  const iso = makeIsolatedEnv('ad-automatic-memory-');
  const handle = await startDaemonRuntime({
    stateDir: path.join(iso.tmp, 'state'),
    host: '127.0.0.1',
    port: 0,
    env: iso.env,
    configureServer: m5ConfigureServer({ env: iso.env, userHomeDir: iso.home }),
  });
  try {
    handle.store.repos.workspaces.create({ id: 'ws_mem', name: 'A', kind: 'virtual' });
    const api = (method: 'GET' | 'POST', body?: unknown, authorized = true) =>
      rawHttpRequest(handle, {
        method,
        path: '/api/workspaces/ws_mem/automatic-memory',
        headers: authorized
          ? { Authorization: 'Bearer ' + handle.daemonToken, 'Content-Type': 'application/json' }
          : {},
        ...(body === undefined ? {} : { body: JSON.stringify(body) }),
      });
    assert.equal((await api('GET', undefined, false)).status, 401);
    assert.equal((await api('POST', {}, false)).status, 401);
    assert.equal((await api('POST', {})).status, 400);
    const first = await api('GET');
    assert.equal(first.status, 200);
    const { settings } = JSON.parse(first.text);
    assert.equal(settings.allowPaid, false);
    assert.equal(settings.enabled, true);
    const update = { action: 'settings', settings: { ...settings, time: '04:30' } };
    assert.equal((await api('POST', update)).status, 200);
    assert.equal((await api('POST', update)).status, 409);
    assert.equal((await api('POST', { action: 'run' })).status, 200);
  } finally {
    await handle.shutdown();
    cleanupDir(iso.tmp);
  }
});
