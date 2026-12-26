import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import { ApiClient } from './api-client.js';
import { createTestDaemonClient } from './test-daemon-client.js';

describe('createTestDaemonClient contract test harness', () => {
  it('covers 100% of ApiClient public operations and delegates registered handlers while recording calls', async () => {
    const realClient = new ApiClient({
      baseUrl: 'http://127.0.0.1:43123',
      getToken: () => 'tok',
    });
    const client = createTestDaemonClient({
      getHealth: async () => ({
        ok: true,
        version: '0.1.0',
        pid: 1234,
        uptimeMs: 10_000,
        sqliteWal: true,
        supervisorBackend: 'process_group',
        latestSeqId: 42,
      }),
    });

    for (const key of Object.keys(realClient)) {
      if (key === 'transport') continue;
      assert.equal(typeof (client as unknown as Record<string, unknown>)[key], 'function');
    }

    const health = await client.getHealth();
    assert.equal(health.ok, true);
    assert.equal(client.calls.length, 1);
    assert.equal(client.calls[0]?.operation, 'getHealth');

    client.setBaseUrl('http://127.0.0.1:9999///');
    assert.equal(client.getBaseUrl(), 'http://127.0.0.1:9999');
    client.clearCalls();
    assert.equal(client.calls.length, 0);
  });

  it('rejects unregistered operations, unknown handler names, and unknown property lookups loudly', async () => {
    const client = createTestDaemonClient({});
    await assert.rejects(
      () => client.listWorkspaces(),
      /Unhandled operation "listWorkspaces"/,
    );

    assert.throws(
      () =>
        createTestDaemonClient({
          // @ts-expect-error testing runtime rejection of unknown mock operation
          nonExistentEndpoint: async () => ({}),
        }),
      /Unknown operation "nonExistentEndpoint"/,
    );

    assert.throws(
      () => (client as unknown as Record<string, unknown>)['unknownMethod'],
      /Accessed unknown ApiClient property "unknownMethod"/,
    );
  });
});
