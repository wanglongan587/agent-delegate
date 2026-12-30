import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import { describe, it } from 'node:test';
import { SqliteStore } from '../../sqlite/index.js';
import { McpPermissionServer } from './mcp-permission-server.js';
import { PermissionBroker } from './permission-broker.js';

describe('MCP Executor report_subtask_impediment Role Isolation', () => {
  it('exposes report_subtask_impediment ONLY for executor and returns -32601 for others', async () => {
    const store = new SqliteStore({ dbPath: ':memory:' });
    const broker = new PermissionBroker({ repository: store.repos.permissionRequests });
    const mk = () => crypto.randomBytes(8).toString('hex');
    const [dTok, pTok, eTok, gTok, e0Tok] = [mk(), mk(), mk(), mk(), mk()] as const;
    let calls = 0;
    const mcp = new McpPermissionServer({ permissionBroker: broker, daemonToken: dTok });
    const out = {
      subtaskId: 's1',
      planId: 'p1',
      subtaskStatus: 'blocked_escalated',
      escalatedTo: 'planner',
      permissionRequestId: null,
      turnDirective: 'end_turn_and_await_resolution',
    };
    mcp.setPlannerToolHandlers({
      readTaskRecord: async () => ({
        planId: 'p1',
        subtaskId: 's1',
        assignment: 'test',
        allowPaths: [],
        verifyCommand: null,
        messages: [],
      }),
      reportSubtaskImpediment: async () => (++calls, out),
    } as never);
    const base = { adapterId: 'codex' as const, workspaceId: 'w' };
    const roles = [
      ['p', 'planner', pTok],
      ['e', 'executor', eTok],
      ['g', 'group_member', gTok],
      ['e0', 'executor', e0Tok],
    ] as const;
    for (const [id, role, token] of roles) {
      const sc = id === 'e' ? { subtaskId: 's1' } : { channelId: id, subtaskId: null };
      mcp.registerSession({
        sessionId: id,
        runId: id,
        ...base,
        token,
        mcpSessionRole: role,
        ...sc,
      });
    }
    type Rpc = {
      result?: { tools?: { name: string }[]; isError?: boolean };
      error?: { code: number };
    };
    const rpc = async (tok: string, bodyObj: unknown) => {
      const headers = {
        Authorization: `Bearer ${tok}`,
        'Content-Type': 'application/json',
        Accept: 'application/json, text/event-stream',
      };
      const init = { method: 'POST', headers, body: JSON.stringify(bodyObj) };
      const res = await mcp.handleWebRequest(new Request('http://127.0.0.1/mcp', init));
      return res.json() as Promise<Rpc | Rpc[]>;
    };
    const call = (tok: string, method: string, params: Record<string, unknown> = {}) =>
      rpc(tok, { jsonrpc: '2.0', id: 1, method, params }) as Promise<Rpc>;
    try {
      const eTools = (await call(eTok, 'tools/list')).result?.tools?.map((t) => t.name) ?? [];
      assert.ok(eTools.includes('report_subtask_impediment') && !eTools.includes('propose_plan'));
      assert.ok(eTools.includes('read_task_record'));
      const reading = await call(eTok, 'tools/call', { name: 'read_task_record', arguments: {} });
      assert.ok(reading.result && reading.result.isError !== true);
      const args = { kind: 'missing_dependency', reason: 'Missing' };
      const ok = await call(eTok, 'tools/call', {
        name: 'report_subtask_impediment',
        arguments: args,
      });
      assert.ok(ok.result?.isError !== true && calls === 1);
      const blk = {
        jsonrpc: '2.0',
        id: 1,
        method: 'tools/call',
        params: { name: 'report_subtask_impediment', arguments: { reason: 'B' } },
      };
      for (const [role, tok] of roles
        .filter(([id]) => id !== 'e')
        .map(([, r, t]) => [r, t] as const)) {
        const names = (await call(tok, 'tools/list')).result?.tools?.map((t) => t.name) ?? [];
        assert.equal(names.includes('report_subtask_impediment'), false, role);
        assert.equal(names.includes('read_task_record'), false, role);
        assert.equal(((await rpc(tok, blk)) as Rpc).error?.code, -32601, role);
        assert.equal(((await rpc(tok, [blk])) as Rpc[])[0]?.error?.code, -32601, `${role}_batch`);
      }
    } finally {
      mcp.close();
      broker.disposeAll();
      store.close();
    }
  });
});
