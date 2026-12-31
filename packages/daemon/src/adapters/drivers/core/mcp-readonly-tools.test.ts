import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { describe, it } from 'node:test';
import {
  READONLY_MCP_TOOLS,
  type ReadReviewFileInput,
  type SearchWorkspaceReadonlyInput,
} from '@agent-delegate/contracts';
import { SqliteStore } from '../../sqlite/index.js';
import { nodeLocalFs } from '../../local-fs/node-local-fs.js';
import { resolveAllowedMcpToolsForRole } from '../../../domain/runs/run-policy.js';
import {
  readReviewFile,
  searchWorkspaceReadonly,
} from '../../../application/plans/readonly-file-reader.js';
import { type ActiveMcpSession, McpPermissionServer } from './mcp-permission-server.js';
import { PermissionBroker } from './permission-broker.js';
import { evaluatePermissionPolicy } from './permission-policy.js';

describe('MCP read-only file tool exposure and bash/edit hard denial', () => {
  it('includes read_review_file in allowedMcpTools only for read-only workspace-bound sessions', () => {
    const roExecutor = resolveAllowedMcpToolsForRole('executor', undefined, {
      readOnly: true,
      workspaceBound: true,
      disableAllTools: false,
    });
    assert.ok(roExecutor?.includes(READONLY_MCP_TOOLS.READ_REVIEW_FILE));
    assert.ok(roExecutor?.includes(READONLY_MCP_TOOLS.SEARCH_WORKSPACE_READONLY));

    const roPlanner = resolveAllowedMcpToolsForRole('planner', undefined, {
      readOnly: true,
      workspaceBound: true,
      disableAllTools: false,
    });
    assert.ok(roPlanner?.includes(READONLY_MCP_TOOLS.READ_REVIEW_FILE));

    const roGroup = resolveAllowedMcpToolsForRole('group_member', undefined, {
      readOnly: true,
      workspaceBound: true,
      disableAllTools: false,
    });
    assert.ok(roGroup?.includes(READONLY_MCP_TOOLS.READ_REVIEW_FILE));

    const rwExecutor = resolveAllowedMcpToolsForRole(
      'executor',
      [READONLY_MCP_TOOLS.READ_REVIEW_FILE],
      { readOnly: false, workspaceBound: true, disableAllTools: false },
    );
    assert.equal(rwExecutor, undefined);

    const virtualRo = resolveAllowedMcpToolsForRole('executor', undefined, {
      readOnly: true,
      workspaceBound: false,
      disableAllTools: false,
    });
    assert.equal(virtualRo, undefined);

    const toollessRo = resolveAllowedMcpToolsForRole('executor', undefined, {
      readOnly: true,
      workspaceBound: true,
      disableAllTools: true,
    });
    assert.equal(toollessRo, undefined);
  });

  it('registers read_review_file ONLY on eligible readOnly MCP sessions and still hard-denies bash/edit', async () => {
    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'ad-mcp-ro-'));
    const ws = path.join(tmp, 'ws');
    fs.mkdirSync(ws, { recursive: true });
    fs.writeFileSync(path.join(ws, 'sample.ts'), 'export const answer = 42;\n', 'utf8');

    const store = new SqliteStore({ dbPath: ':memory:' });
    const broker = new PermissionBroker({ repository: store.repos.permissionRequests });
    const mk = () => crypto.randomBytes(16).toString('hex');
    const [dTok, roTok, rwTok] = [mk(), mk(), mk()] as const;
    const mcp = new McpPermissionServer({ permissionBroker: broker, daemonToken: dTok });
    mcp.setPlannerToolHandlers({
      readReviewFile: async (input: ReadReviewFileInput, session: ActiveMcpSession) =>
        readReviewFile({ localFs: nodeLocalFs }, input, session),
      searchWorkspaceReadonly: async (
        input: SearchWorkspaceReadonlyInput,
        session: ActiveMcpSession,
      ) => searchWorkspaceReadonly({ localFs: nodeLocalFs }, input, session),
    } as never);

    const roAllowed = resolveAllowedMcpToolsForRole('executor', undefined, {
      readOnly: true,
      workspaceBound: true,
      disableAllTools: false,
    });
    mcp.registerSession({
      sessionId: 'sess_ro',
      runId: 'run_ro',
      adapterId: 'codex',
      token: roTok,
      mcpSessionRole: 'executor',
      trustContext: {
        cwd: ws,
        readOnly: true,
        workspaceBound: true,
        disableAllTools: false,
        allowedMcpTools: roAllowed,
      },
    });
    mcp.registerSession({
      sessionId: 'sess_rw',
      runId: 'run_rw',
      adapterId: 'codex',
      token: rwTok,
      mcpSessionRole: 'executor',
      trustContext: {
        cwd: ws,
        readOnly: false,
        workspaceBound: true,
        disableAllTools: false,
      },
    });

    type Rpc = {
      result?: { tools?: { name: string }[]; isError?: boolean; content?: { text: string }[] };
      error?: { code: number };
    };
    const rpc = async (tok: string, bodyObj: unknown) => {
      const res = await mcp.handleWebRequest(
        new Request('http://127.0.0.1/mcp', {
          method: 'POST',
          headers: {
            Authorization: `Bearer ${tok}`,
            'Content-Type': 'application/json',
            Accept: 'application/json, text/event-stream',
          },
          body: JSON.stringify(bodyObj),
        }),
      );
      return (await res.json()) as Rpc;
    };

    try {
      const roList =
        (
          await rpc(roTok, { jsonrpc: '2.0', id: 1, method: 'tools/list', params: {} })
        ).result?.tools?.map((t) => t.name) ?? [];
      assert.ok(roList.includes('read_review_file'));
      assert.ok(roList.includes('search_workspace_readonly'));

      const readRes = await rpc(roTok, {
        jsonrpc: '2.0',
        id: 2,
        method: 'tools/call',
        params: { name: 'read_review_file', arguments: { path: 'sample.ts' } },
      });
      assert.notEqual(readRes.result?.isError, true);
      assert.match(readRes.result?.content?.[0]?.text ?? '', /export const answer = 42;/);

      // Permission policy allows read_review_file silently in readOnly mode while still hard-denying bash and edit.
      assert.equal(
        evaluatePermissionPolicy({
          toolName: 'mcp__agent-delegate__read_review_file',
          rawInput: { path: 'sample.ts' },
          context: { cwd: ws, readOnly: true, allowedMcpTools: roAllowed },
        }).decision,
        'allow',
      );
      assert.equal(
        evaluatePermissionPolicy({
          toolName: 'commandExecution',
          rawInput: { command: 'pwsh -Command Get-Content sample.ts' },
          context: { cwd: ws, readOnly: true, allowedMcpTools: roAllowed },
        }).decision,
        'deny',
      );
      assert.equal(
        evaluatePermissionPolicy({
          toolName: 'fileChange',
          rawInput: { path: 'sample.ts' },
          context: { cwd: ws, readOnly: true, allowedMcpTools: roAllowed },
        }).decision,
        'deny',
      );

      // Writable session must NOT list or invoke read_review_file.
      const rwList =
        (
          await rpc(rwTok, { jsonrpc: '2.0', id: 3, method: 'tools/list', params: {} })
        ).result?.tools?.map((t) => t.name) ?? [];
      assert.equal(rwList.includes('read_review_file'), false);
      const rwCall = await rpc(rwTok, {
        jsonrpc: '2.0',
        id: 4,
        method: 'tools/call',
        params: { name: 'read_review_file', arguments: { path: 'sample.ts' } },
      });
      assert.equal(rwCall.error?.code, -32601);

      // Revoked session token cannot be reused.
      mcp.revokeSession('sess_ro');
      const afterRevoke = await mcp.handleWebRequest(
        new Request('http://127.0.0.1/mcp', {
          method: 'POST',
          headers: {
            Authorization: `Bearer ${roTok}`,
            'Content-Type': 'application/json',
          },
          body: JSON.stringify({ jsonrpc: '2.0', id: 5, method: 'tools/list', params: {} }),
        }),
      );
      assert.equal(afterRevoke.status, 401);
    } finally {
      mcp.close();
      broker.disposeAll();
      store.close();
      fs.rmSync(tmp, { recursive: true, force: true });
    }
  });
});
