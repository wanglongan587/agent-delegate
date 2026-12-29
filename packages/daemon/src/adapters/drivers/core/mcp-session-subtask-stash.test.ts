import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import { describe, it } from 'node:test';
import { PERMISSION_MCP_TOOL_NAME } from '@agent-delegate/contracts';
import { SqliteStore } from '../../sqlite/index.js';
import { McpPermissionServer } from './mcp-permission-server.js';
import { PermissionBroker } from './permission-broker.js';

describe('MCP Session Claude Code Subtask git stash Policy', () => {
  it('blocks bare git stash when Claude Code session has subtaskId !== null and allows when subtaskId === null', async () => {
    const store = new SqliteStore({ dbPath: ':memory:' });
    const broker = new PermissionBroker({ repository: store.repos.permissionRequests });
    const daemonToken = crypto.randomBytes(8).toString('hex');
    const subTok = crypto.randomBytes(8).toString('hex');
    const plnTok = crypto.randomBytes(8).toString('hex');
    const mcp = new McpPermissionServer({ permissionBroker: broker, daemonToken });
    const trustContext = {
      cwd: process.cwd(),
      trustMode: 'sandbox_smart' as const,
      readOnly: false,
      workspaceBound: true,
      disableAllTools: false,
      interactiveApproval: true,
    };

    mcp.registerSession({
      sessionId: 'claude_sub_1',
      runId: 'run_sub_1',
      adapterId: 'claude-code',
      token: subTok,
      workspaceId: 'ws_1',
      channelId: 'ch_1',
      subtaskId: 'st_1',
      mcpSessionRole: 'executor',
      trustContext,
    });
    mcp.registerSession({
      sessionId: 'claude_pln_1',
      runId: 'run_pln_1',
      adapterId: 'claude-code',
      token: plnTok,
      workspaceId: 'ws_1',
      channelId: 'ch_1',
      subtaskId: null,
      mcpSessionRole: 'planner',
      trustContext,
    });

    const callApprove = async (tok: string, command: string) => {
      const res = await mcp.handleWebRequest(
        new Request('http://127.0.0.1/mcp', {
          method: 'POST',
          headers: {
            Authorization: `Bearer ${tok}`,
            'Content-Type': 'application/json',
            Accept: 'application/json, text/event-stream',
          },
          body: JSON.stringify({
            jsonrpc: '2.0',
            id: 1,
            method: 'tools/call',
            params: {
              name: PERMISSION_MCP_TOOL_NAME,
              arguments: { tool_name: 'Bash', input: { command } },
            },
          }),
        }),
      );
      const body = (await res.json()) as {
        result?: { content?: Array<{ type: string; text: string }> };
      };
      return JSON.parse(body.result?.content?.[0]?.text ?? '{}') as {
        behavior: string;
        message?: string;
      };
    };

    try {
      const subRes = await callApprove(subTok, 'git stash push -m wip');
      assert.equal(subRes.behavior, 'deny');
      assert.match(subRes.message ?? '', /git stash/i);

      const plnRes = await callApprove(plnTok, 'git stash push -m wip');
      assert.equal(plnRes.behavior, 'allow');
    } finally {
      mcp.close();
      broker.disposeAll();
      store.close();
    }
  });
});
