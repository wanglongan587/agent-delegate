import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import { JsonRpcLineClient, JsonRpcRequestError, parseJsonLineSafe } from './jsonrpc-lines.js';

describe('codex jsonrpc-lines (pure)', () => {
  it('parseJsonLineSafe: empty/blank -> empty, broken -> invalid_json, valid -> value', () => {
    assert.deepEqual(parseJsonLineSafe(''), { ok: false, error: 'empty' });
    assert.deepEqual(parseJsonLineSafe('   \t '), { ok: false, error: 'empty' });
    assert.deepEqual(parseJsonLineSafe('not-valid-json stray diagnostic banner'), {
      ok: false,
      error: 'invalid_json',
    });
    assert.deepEqual(parseJsonLineSafe('{"jsonrpc":"2.0","broken":'), {
      ok: false,
      error: 'invalid_json',
    });
    assert.deepEqual(parseJsonLineSafe('[1,2]'), { ok: true, value: [1, 2] });
    const parsed = parseJsonLineSafe('{"jsonrpc":"2.0","id":1,"result":{"ok":true}}');
    assert.equal(parsed.ok, true);
    if (parsed.ok) {
      assert.deepEqual(parsed.value, { jsonrpc: '2.0', id: 1, result: { ok: true } });
    }
  });

  it('correlates responses by integer id, routes notifications and server requests with their frames', async () => {
    const serverRequests: Array<{
      id: string | number;
      method: string;
      command: string;
      frameOffset: number;
    }> = [];
    const notifications: string[] = [];
    const invalid: string[] = [];
    const client = new JsonRpcLineClient({
      defaultRequestTimeoutMs: 5_000,
      onServerRequest: (req, frame) => {
        serverRequests.push({
          id: req.id,
          method: req.method,
          command: String(req.params['command'] ?? ''),
          frameOffset: frame.byteOffset,
        });
      },
      onNotification: (n) => {
        notifications.push(n.method);
      },
      onInvalidLine: (_frame, reason) => {
        invalid.push(reason);
      },
    });
    const written: string[] = [];
    const write = async (line: string): Promise<void> => {
      written.push(line);
    };

    const p1 = client.request(write, 'initialize', { clientInfo: { name: 'x', version: '1' } });
    const p2 = client.request(write, 'thread/start', { cwd: '/tmp' });
    await Promise.resolve();
    assert.equal(written.length, 2);
    assert.deepEqual(JSON.parse(written[0]!), {
      jsonrpc: '2.0',
      id: 1,
      method: 'initialize',
      params: { clientInfo: { name: 'x', version: '1' } },
    });
    assert.deepEqual(JSON.parse(written[1]!), {
      jsonrpc: '2.0',
      id: 2,
      method: 'thread/start',
      params: { cwd: '/tmp' },
    });

    // Out-of-order responses still resolve the right promise.
    const filePath = '/logs/run_appsrv/agent.jsonl';
    client.onLine({
      line: JSON.stringify({ jsonrpc: '2.0', id: 2, result: { threadId: 'codex_thr_a' } }),
      filePath,
      byteOffset: 100,
      byteLength: 60,
    });
    client.onLine({ line: 'not json', filePath, byteOffset: 200, byteLength: 8 });
    client.onLine({ line: '', filePath, byteOffset: 300, byteLength: 0 });
    client.onLine({ line: '"scalar"', filePath, byteOffset: 400, byteLength: 8 });
    client.onLine({
      line: JSON.stringify({ jsonrpc: '2.0', id: 1, result: { userAgent: 'fake' } }),
      filePath,
      byteOffset: 500,
      byteLength: 50,
    });
    assert.deepEqual(await p1, { userAgent: 'fake' });
    assert.deepEqual(await p2, { threadId: 'codex_thr_a' });
    await client.idle();
    assert.deepEqual(invalid, ['invalid_json', 'empty', 'not_object']);

    client.onLine({
      line: JSON.stringify({ jsonrpc: '2.0', method: 'turn/started', params: { threadId: 't' } }),
      filePath,
      byteOffset: 600,
      byteLength: 60,
    });
    client.onLine({
      line: JSON.stringify({
        jsonrpc: '2.0',
        id: 'req_approval_1',
        method: 'item/commandExecution/requestApproval',
        params: { command: 'git push origin main' },
      }),
      filePath,
      byteOffset: 700,
      byteLength: 90,
    });
    await client.idle();
    assert.deepEqual(notifications, ['turn/started']);
    assert.equal(serverRequests.length, 1);
    assert.equal(serverRequests[0]!.id, 'req_approval_1');
    assert.equal(serverRequests[0]!.method, 'item/commandExecution/requestApproval');
    assert.equal(serverRequests[0]!.command, 'git push origin main');
    assert.equal(serverRequests[0]!.frameOffset, 700);
  });

  it('maps -32601 to METHOD_NOT_FOUND, other errors to RPC_ERROR, and times out pending requests', async () => {
    const client = new JsonRpcLineClient({ defaultRequestTimeoutMs: 200 });
    const write = async (): Promise<void> => {};
    const p = client.request(write, 'initialize', {});
    const pErr = client.request(write, 'thread/start', {});
    client.onLine({
      line: JSON.stringify({
        jsonrpc: '2.0',
        id: 1,
        error: { code: -32601, message: 'Method not found: initialize' },
      }),
      filePath: 'f',
      byteOffset: 0,
      byteLength: 10,
    });
    client.onLine({
      line: JSON.stringify({ jsonrpc: '2.0', id: 2, error: { code: -32000, message: 'boom' } }),
      filePath: 'f',
      byteOffset: 20,
      byteLength: 10,
    });
    await assert.rejects(
      p,
      (err: unknown) =>
        err instanceof JsonRpcRequestError &&
        err.code === 'METHOD_NOT_FOUND' &&
        err.rpcCode === -32601,
    );
    await assert.rejects(
      pErr,
      (err: unknown) =>
        err instanceof JsonRpcRequestError && err.code === 'RPC_ERROR' && err.rpcCode === -32000,
    );

    const pTimeout = client.request(write, 'turn/start', {});
    await assert.rejects(
      pTimeout,
      (err: unknown) => err instanceof JsonRpcRequestError && err.code === 'TIMEOUT',
    );
    assert.equal(client.pendingCount, 0);
  });

  it('registers the pending entry BEFORE write: a response delivered during the write await still resolves; close during write rejects the awaited request (no unhandled rejection)', async () => {
    const client = new JsonRpcLineClient({ defaultRequestTimeoutMs: 5_000 });
    // The transport answers synchronously while write() is still pending —
    // the correlator must already know the id when the response line arrives.
    const answeringWrite = async (line: string): Promise<void> => {
      const msg = JSON.parse(line) as { id: number; method: string };
      client.onLine({
        line: JSON.stringify({ jsonrpc: '2.0', id: msg.id, result: { echoed: msg.method } }),
        filePath: '/logs/run_race/agent.jsonl',
        byteOffset: 0,
        byteLength: 10,
      });
      await Promise.resolve();
    };
    const answered = await client.request(answeringWrite, 'initialize', {});
    assert.deepEqual(answered, { echoed: 'initialize' });
    assert.equal(client.pendingCount, 0);

    // close() racing the write await must reject the SAME promise the caller
    // awaits — never a detached promise that becomes an unhandledRejection.
    const closingWrite = async (): Promise<void> => {
      client.close();
      await Promise.resolve();
    };
    await assert.rejects(
      client.request(closingWrite, 'thread/start', {}),
      (err: unknown) => err instanceof JsonRpcRequestError && err.code === 'TRANSPORT_CLOSED',
    );
    assert.equal(client.pendingCount, 0);
  });

  it('a failing write cleans up the pending entry and surfaces the transport error', async () => {
    const client = new JsonRpcLineClient({ defaultRequestTimeoutMs: 5_000 });
    const brokenWrite = async (): Promise<void> => {
      throw new Error('EPIPE: stdin closed');
    };
    await assert.rejects(client.request(brokenWrite, 'turn/start', {}), /EPIPE/);
    assert.equal(client.pendingCount, 0);
    // The client stays usable for subsequent requests after a write failure.
    const written: string[] = [];
    const ok = client.request(
      async (line: string) => {
        written.push(line);
      },
      'turn/start',
      {},
    );
    await Promise.resolve();
    client.onLine({
      line: JSON.stringify({ jsonrpc: '2.0', id: 2, result: { turnId: 'turn_x' } }),
      filePath: 'f',
      byteOffset: 0,
      byteLength: 10,
    });
    assert.deepEqual(await ok, { turnId: 'turn_x' });
    assert.equal(written.length, 1);
  });

  it('respond()/respondError()/notify() emit exact JSON-RPC lines; close() rejects pending with TRANSPORT_CLOSED and is idempotent', async () => {
    const written: string[] = [];
    const write = async (line: string): Promise<void> => {
      written.push(line);
    };
    const client = new JsonRpcLineClient({ defaultRequestTimeoutMs: 1_000 });
    await client.respond(write, 'req_approval_1', { decision: 'accept' });
    await client.respondError(write, 'req_approval_2', -32602, 'bad params');
    await client.notify(write, 'initialized', {});
    assert.deepEqual(
      written.map((l) => JSON.parse(l)),
      [
        { jsonrpc: '2.0', id: 'req_approval_1', result: { decision: 'accept' } },
        { jsonrpc: '2.0', id: 'req_approval_2', error: { code: -32602, message: 'bad params' } },
        { jsonrpc: '2.0', method: 'initialized', params: {} },
      ],
    );

    const pending = client.request(write, 'turn/start', {});
    // Let the request's write flush before closing (the correlator registers
    // the pending entry before writing; the wire line is legitimately emitted).
    await Promise.resolve();
    await Promise.resolve();
    client.close();
    client.close();
    await assert.rejects(
      pending,
      (err: unknown) => err instanceof JsonRpcRequestError && err.code === 'TRANSPORT_CLOSED',
    );
    // Writes after close are refused without throwing for responses; requests throw TRANSPORT_CLOSED.
    await client.respond(write, 'req_approval_3', { decision: 'decline' });
    assert.equal(written.length, 4);
    await assert.rejects(
      client.request(write, 'x', {}),
      (err: unknown) => err instanceof JsonRpcRequestError && err.code === 'TRANSPORT_CLOSED',
    );
  });
});
