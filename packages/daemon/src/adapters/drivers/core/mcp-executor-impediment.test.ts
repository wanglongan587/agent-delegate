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
    const [dTok, pTok, eTok, gTok] = [mk(), mk(), mk(), mk()] as const;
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
    mcp.setPlannerToolHandlers({ reportSubtaskImpediment: async () => (++calls, out) } as never);
    const base = { adapterId: 'codex' as const, workspaceId: 'w' };
    for (const [id, role, token] of [
      ['p', 'planner', pTok],
      ['e', 'executor', eTok],
      ['g', 'group_member', gTok],
    ] as const) {
      const scope = role === 'executor' ? { subtaskId: 's1' } : { channelId: id };
      mcp.registerSession({
        sessionId: id,
        runId: id,
        ...base,
        token,
        mcpSessionRole: role,
        ...scope,
      });
    }
    const rpc = async (tok: string, method: string, params: Record<string, unknown> = {}) => {
      const headers = {
        Authorization: `Bearer ${tok}`,
        'Content-Type': 'application/json',
        Accept: 'application/json, text/event-stream',
      };
      const body = JSON.stringify({ jsonrpc: '2.0', id: 1, method, params });
      const res = await mcp.handleWebRequest(
        new Request('http://127.0.0.1/mcp', { method: 'POST', headers, body }),
      );
      return res.json() as Promise<{
        result?: { tools?: { name: string }[]; isError?: boolean };
        error?: { code: number };
      }>;
    };
    try {
      const eTools = (await rpc(eTok, 'tools/list')).result?.tools?.map((t) => t.name) ?? [];
      assert.ok(eTools.includes('report_subtask_impediment') && !eTools.includes('propose_plan'));
      const args = { kind: 'missing_dependency', reason: 'Missing' };
      const ok = await rpc(eTok, 'tools/call', {
        name: 'report_subtask_impediment',
        arguments: args,
      });
      assert.ok(ok.result?.isError !== true && calls === 1);
      for (const [role, tok] of [
        ['planner', pTok],
        ['group_member', gTok],
      ] as const) {
        const names = (await rpc(tok, 'tools/list')).result?.tools?.map((t) => t.name) ?? [];
        assert.equal(names.includes('report_subtask_impediment'), false, role);
        const c = await rpc(tok, 'tools/call', {
          name: 'report_subtask_impediment',
          arguments: { reason: 'B' },
        });
        assert.equal(c.error?.code, -32601, role);
      }
    } finally {
      mcp.close();
      broker.disposeAll();
      store.close();
    }
  });
});
