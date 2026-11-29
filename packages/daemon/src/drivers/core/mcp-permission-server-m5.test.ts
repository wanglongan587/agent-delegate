import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import http from 'node:http';
import type { AddressInfo } from 'node:net';
import { describe, it } from 'node:test';
import {
  DEFAULT_DRIVER_CAPABILITIES,
  type InspectSubtaskOutput,
  type ListRosterAgentsOutput,
  PERMISSION_MCP_TOOL_NAME,
  PLANNER_MCP_TOOL_NAMES,
  PLANNER_MCP_TOOLS,
  type ProposePlanOutput,
  type ReviewSubtaskOutput,
  type SubmitFinalDeliveryOutput,
  type UpdatePlanDagOutput,
} from '@agent-delegate/shared';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StreamableHTTPClientTransport } from '@modelcontextprotocol/sdk/client/streamableHttp.js';
import { SqliteStore } from '../../db/index.js';
import {
  type ActiveMcpSession,
  McpPermissionServer,
  PermissionBroker,
  type PlannerMcpToolHandlers,
} from './index.js';

async function startMcpHttpServer(
  mcpServer: McpPermissionServer,
  onAuth?: (auth: { token: string; clientId: string; scopes: string[] } | undefined) => void,
): Promise<{ url: string; close: () => Promise<void> }> {
  const server = http.createServer((req, res) => {
    const augmented = req as http.IncomingMessage & {
      auth?: { token: string; clientId: string; scopes: string[] };
    };
    void mcpServer.handleNodeRequest(augmented, res).then(() => {
      onAuth?.(augmented.auth);
    });
  });
  await new Promise<void>((resolve, reject) => {
    server.once('error', reject);
    server.listen(0, '127.0.0.1', () => resolve());
  });
  const addr = server.address() as AddressInfo;
  return {
    url: `http://127.0.0.1:${addr.port}/mcp`,
    close: () =>
      new Promise<void>((resolve, reject) => {
        server.close((err) => (err ? reject(err) : resolve()));
      }),
  };
}

function makeStubPlannerHandlers(
  calls: Array<{ tool: string; input: unknown; session: ActiveMcpSession }>,
  options?: { readonly throwOn?: string },
): PlannerMcpToolHandlers {
  return {
    async listRosterAgents(input, session): Promise<ListRosterAgentsOutput> {
      calls.push({ tool: PLANNER_MCP_TOOLS.LIST_ROSTER_AGENTS, input, session });
      if (options?.throwOn === PLANNER_MCP_TOOLS.LIST_ROSTER_AGENTS) {
        throw new Error('Roster lookup failed');
      }
      return {
        agents: [
          {
            id: 'agent_backend',
            displayName: 'Backend Engineer',
            specialtySummary: 'APIs & DB',
            adapterId: 'codex',
            model: 'gpt-5-codex',
            skillNames: ['tdd'],
            capabilities: DEFAULT_DRIVER_CAPABILITIES.codex,
            availability: 'available',
            activeRuns: 0,
            maxParallel: 2,
            quotaSummary: null,
            unavailableReason: null,
          },
        ],
        activeTotalRuns: 0,
        globalMaxParallel: 4,
      };
    },
    async proposePlan(input, session): Promise<ProposePlanOutput> {
      calls.push({ tool: PLANNER_MCP_TOOLS.PROPOSE_PLAN, input, session });
      if (options?.throwOn === PLANNER_MCP_TOOLS.PROPOSE_PLAN) {
        throw new Error('Active plan already exists in channel');
      }
      return {
        planId: 'plan_1',
        status: 'awaiting_approval',
        subtaskCount: input.subtasks.length,
        topologicalOrder: input.subtasks.map((s) => s.id),
        turnDirective: 'end_turn_and_await_wakeup',
      };
    },
    async updatePlanDag(input, session): Promise<UpdatePlanDagOutput> {
      calls.push({ tool: PLANNER_MCP_TOOLS.UPDATE_PLAN_DAG, input, session });
      if (options?.throwOn === PLANNER_MCP_TOOLS.UPDATE_PLAN_DAG) {
        throw new Error('DAG update rejected');
      }
      return {
        planId: 'plan_1',
        status: 'running',
        addedIds: input.add.map((s) => s.id),
        updatedIds: input.update.map((s) => s.id),
        cancelledIds: input.cancel,
        topologicalOrder: ['st_1'],
        turnDirective: 'end_turn_and_await_wakeup',
      };
    },
    async inspectSubtask(input, session): Promise<InspectSubtaskOutput> {
      calls.push({ tool: PLANNER_MCP_TOOLS.INSPECT_SUBTASK, input, session });
      if (options?.throwOn === PLANNER_MCP_TOOLS.INSPECT_SUBTASK) {
        throw new Error('Subtask not found');
      }
      return {
        subtaskId: input.subtaskId,
        planId: 'plan_1',
        title: 'Task 1',
        status: 'awaiting_review',
        assignee: {
          kind: 'roster',
          rosterAgentId: 'agent_backend',
          displayName: 'Backend Engineer',
          adapterId: 'codex',
        },
        allowPaths: ['src'],
        attemptCount: 1,
        summary: 'Implemented src/a.ts',
        verifyCommand: 'pnpm test',
        verifyExitCode: 0,
        verifyOutputTail: 'PASS',
        changedPaths: ['src/a.ts'],
        outOfScopePaths: [],
        gitDiff: input.includeDiff ? 'diff --git a/src/a.ts b/src/a.ts' : null,
        diffTruncated: false,
        logTail: ['line 1'],
      };
    },
    async reviewSubtask(input, session): Promise<ReviewSubtaskOutput> {
      calls.push({ tool: PLANNER_MCP_TOOLS.REVIEW_SUBTASK, input, session });
      if (options?.throwOn === PLANNER_MCP_TOOLS.REVIEW_SUBTASK) {
        throw new Error('Subtask is not awaiting review');
      }
      return {
        outcome: 'merged',
        subtaskId: input.subtaskId,
        subtaskStatus: 'merged',
        mergedCommit: 'abc1234',
        worktreeCleaned: true,
      };
    },
    async submitFinalDelivery(input, session): Promise<SubmitFinalDeliveryOutput> {
      calls.push({ tool: PLANNER_MCP_TOOLS.SUBMIT_FINAL_DELIVERY, input, session });
      if (options?.throwOn === PLANNER_MCP_TOOLS.SUBMIT_FINAL_DELIVERY) {
        throw new Error('Not all required subtasks merged');
      }
      return {
        planId: 'plan_1',
        status: 'ready_to_merge',
        integrationBranch: 'integration/plan_1',
        targetBranch: 'main',
        mergedSubtaskIds: ['st_1'],
        totalChangedFiles: 1,
        turnDirective: 'delivery_submitted',
      };
    },
  };
}

describe('W2-M5 McpPermissionServer Planner Role Isolation & 6-Tool Registration', () => {
  it('registers 6 Planner tools ONLY for planner sessions, forwards validated input + session, sets scopes, and returns isError on domain error', async () => {
    const store = new SqliteStore({ dbPath: ':memory:' });
    const broker = new PermissionBroker({ repository: store.repos.permissionRequests });
    const daemonToken = crypto.randomBytes(32).toString('hex');
    const plannerToken = crypto.randomBytes(32).toString('hex');
    const executorToken = crypto.randomBytes(32).toString('hex');
    const groupToken = crypto.randomBytes(32).toString('hex');

    const calls: Array<{ tool: string; input: unknown; session: ActiveMcpSession }> = [];
    const seenAuthScopes: Array<{ clientId: string; scopes: string[] }> = [];
    let throwOnTool: string | undefined;

    const mcpServer = new McpPermissionServer({
      permissionBroker: broker,
      daemonToken,
    });
    mcpServer.setPlannerToolHandlers(
      makeStubPlannerHandlers(calls, {
        get throwOn() {
          return throwOnTool;
        },
      }),
    );

    mcpServer.registerSession({
      sessionId: 'pln_ch1_agent1',
      runId: 'run_pln_1',
      adapterId: 'claude-code',
      token: plannerToken,
      mcpSessionRole: 'planner',
      workspaceId: 'ws_1',
      channelId: 'ch_planner_1',
      agentId: 'agent_planner',
    });
    mcpServer.registerSession({
      sessionId: 'sub_plan1_st1',
      runId: 'run_sub_1',
      adapterId: 'codex',
      token: executorToken,
      mcpSessionRole: 'executor',
      workspaceId: 'ws_1',
      subtaskId: 'st_1',
      agentId: 'agent_backend',
    });
    mcpServer.registerSession({
      sessionId: 'grp_ch2_agent2',
      runId: 'run_grp_1',
      adapterId: 'opencode',
      token: groupToken,
      mcpSessionRole: 'group_member',
      workspaceId: 'ws_1',
      channelId: 'ch_group_2',
      agentId: 'agent_critic',
    });

    const live = await startMcpHttpServer(mcpServer, (auth) => {
      if (auth !== undefined) {
        seenAuthScopes.push({ clientId: auth.clientId, scopes: [...auth.scopes] });
      }
    });

    try {
      // 1. Planner session sees approve_tool + all 6 planner tools and can invoke all 6
      const plannerClient = new Client({ name: 'planner-test', version: '1.0.0' });
      const plannerTransport = new StreamableHTTPClientTransport(new URL(live.url), {
        requestInit: { headers: { Authorization: `Bearer ${plannerToken}` } },
      });
      await plannerClient.connect(plannerTransport);
      try {
        const listed = await plannerClient.listTools();
        const toolNames = listed.tools.map((t) => t.name);
        assert.ok(toolNames.includes(PERMISSION_MCP_TOOL_NAME));
        for (const name of PLANNER_MCP_TOOL_NAMES) {
          assert.ok(toolNames.includes(name), `Planner should see ${name}`);
        }

        const r1 = await plannerClient.callTool({
          name: PLANNER_MCP_TOOLS.LIST_ROSTER_AGENTS,
          arguments: { includeUnavailable: true },
        });
        assert.equal(r1.isError, undefined);
        assert.equal((r1.structuredContent as ListRosterAgentsOutput).agents[0]?.id, 'agent_backend');

        const r2 = await plannerClient.callTool({
          name: PLANNER_MCP_TOOLS.PROPOSE_PLAN,
          arguments: {
            title: 'M5 Plan',
            summary: 'Plan summary',
            subtasks: [
              {
                id: 'st_1',
                title: 'Implement core',
                prompt: 'Do core work',
                assigneeRosterId: 'agent_backend',
                allowPaths: ['src'],
              },
            ],
          },
        });
        assert.equal((r2.structuredContent as ProposePlanOutput).planId, 'plan_1');

        const r3 = await plannerClient.callTool({
          name: PLANNER_MCP_TOOLS.UPDATE_PLAN_DAG,
          arguments: {
            add: [
              {
                id: 'st_2',
                title: 'Follow-up',
                prompt: 'Follow-up',
                dependsOn: ['st_1'],
                assigneeRosterId: 'agent_backend',
              },
            ],
            reason: 'Need extra step',
          },
        });
        assert.deepEqual((r3.structuredContent as UpdatePlanDagOutput).addedIds, ['st_2']);

        const r4 = await plannerClient.callTool({
          name: PLANNER_MCP_TOOLS.INSPECT_SUBTASK,
          arguments: { subtaskId: 'st_1', includeDiff: false, logTailLines: 20 },
        });
        assert.equal((r4.structuredContent as InspectSubtaskOutput).gitDiff, null);

        const r5 = await plannerClient.callTool({
          name: PLANNER_MCP_TOOLS.REVIEW_SUBTASK,
          arguments: { subtaskId: 'st_1', verdict: 'accept_and_merge', feedback: 'LGTM' },
        });
        assert.equal((r5.structuredContent as ReviewSubtaskOutput).outcome, 'merged');

        const r6 = await plannerClient.callTool({
          name: PLANNER_MCP_TOOLS.SUBMIT_FINAL_DELIVERY,
          arguments: { summary: 'All done', verificationNotes: 'Tests pass' },
        });
        assert.equal((r6.structuredContent as SubmitFinalDeliveryOutput).status, 'ready_to_merge');

        assert.equal(calls.length, 6);
        for (const call of calls) {
          assert.equal(call.session.sessionId, 'pln_ch1_agent1');
          assert.equal(call.session.mcpSessionRole, 'planner');
          assert.equal(call.session.channelId, 'ch_planner_1');
          assert.equal(call.session.agentId, 'agent_planner');
        }

        // Domain error maps to { isError: true, content: [{ type: 'text', text }] }
        throwOnTool = PLANNER_MCP_TOOLS.PROPOSE_PLAN;
        const errRes = await plannerClient.callTool({
          name: PLANNER_MCP_TOOLS.PROPOSE_PLAN,
          arguments: {
            title: 'Duplicate',
            summary: 'Dup',
            subtasks: [
              {
                id: 'st_1',
                title: 'Task',
                prompt: 'Prompt',
                assigneeRosterId: 'agent_backend',
              },
            ],
          },
        });
        assert.equal(errRes.isError, true);
        assert.match(
          (errRes.content as Array<{ type: string; text: string }>)[0]?.text ?? '',
          /Active plan already exists/,
        );
        throwOnTool = undefined;
      } finally {
        await plannerClient.close();
      }

      // 2. Executor & group_member sessions see ONLY approve_tool and get JSON-RPC -32601 on any planner tool
      for (const [roleLabel, tok] of [
        ['executor', executorToken],
        ['group_member', groupToken],
      ] as const) {
        const client = new Client({ name: `${roleLabel}-test`, version: '1.0.0' });
        const transport = new StreamableHTTPClientTransport(new URL(live.url), {
          requestInit: { headers: { Authorization: `Bearer ${tok}` } },
        });
        await client.connect(transport);
        try {
          const listed = await client.listTools();
          assert.deepEqual(
            listed.tools.map((t) => t.name),
            [PERMISSION_MCP_TOOL_NAME],
          );
        } finally {
          await client.close();
        }

        for (const toolName of PLANNER_MCP_TOOL_NAMES) {
          const rpcRes = await fetch(live.url, {
            method: 'POST',
            headers: {
              Authorization: `Bearer ${tok}`,
              'Content-Type': 'application/json',
              Accept: 'application/json, text/event-stream',
            },
            body: JSON.stringify({
              jsonrpc: '2.0',
              id: 77,
              method: 'tools/call',
              params: { name: toolName, arguments: {} },
            }),
          });
          assert.equal(rpcRes.status, 200);
          const payload = (await rpcRes.json()) as {
            jsonrpc: string;
            id: number | null;
            error?: { code: number; message: string };
          };
          assert.equal(payload.id, 77);
          assert.equal(
            payload.error?.code,
            -32601,
            `Expected -32601 for ${roleLabel} calling ${toolName}`,
          );
          assert.match(
            payload.error?.message ?? '',
            new RegExp(`Method not found: tool "${toolName}" is restricted to planner MCP sessions`),
          );
        }
      }

      // 3. Batch JSON-RPC containing a restricted planner tool call returns -32601
      const batchRes = await fetch(live.url, {
        method: 'POST',
        headers: {
          Authorization: `Bearer ${executorToken}`,
          'Content-Type': 'application/json',
          Accept: 'application/json, text/event-stream',
        },
        body: JSON.stringify([
          {
            jsonrpc: '2.0',
            id: 1,
            method: 'tools/call',
            params: { name: PLANNER_MCP_TOOLS.REVIEW_SUBTASK, arguments: {} },
          },
        ]),
      });
      assert.equal(batchRes.status, 200);
      const batchBody = (await batchRes.json()) as Array<{
        id: number | null;
        error?: { code: number; message: string };
      }>;
      assert.equal(Array.isArray(batchBody), true);
      assert.equal(batchBody[0]?.id, 1);
      assert.equal(batchBody[0]?.error?.code, -32601);

      // 4. req.auth.scopes includes PLANNER_MCP_TOOL_NAMES ONLY for planner
      const plannerScopeRecord = seenAuthScopes.find((s) => s.clientId === 'pln_ch1_agent1');
      assert.ok(plannerScopeRecord);
      for (const name of PLANNER_MCP_TOOL_NAMES) {
        assert.ok(plannerScopeRecord.scopes.includes(name));
      }
      const executorScopeRecord = seenAuthScopes.find((s) => s.clientId === 'sub_plan1_st1');
      assert.ok(executorScopeRecord);
      assert.deepEqual(executorScopeRecord.scopes, [PERMISSION_MCP_TOOL_NAME]);

      // 5. Web-Standard handleWebRequest parity: planner calls succeed; non-planner gets -32601
      const webPlannerRes = await mcpServer.handleWebRequest(
        new Request(live.url, {
          method: 'POST',
          headers: {
            Authorization: `Bearer ${plannerToken}`,
            'Content-Type': 'application/json',
            Accept: 'application/json, text/event-stream',
          },
          body: JSON.stringify({
            jsonrpc: '2.0',
            id: 201,
            method: 'tools/call',
            params: {
              name: PLANNER_MCP_TOOLS.LIST_ROSTER_AGENTS,
              arguments: { includeUnavailable: false },
            },
          }),
        }),
      );
      assert.equal(webPlannerRes.status, 200);
      const webPlannerJson = (await webPlannerRes.json()) as {
        result?: { structuredContent?: ListRosterAgentsOutput };
      };
      assert.equal(webPlannerJson.result?.structuredContent?.agents[0]?.id, 'agent_backend');

      const webExecutorRes = await mcpServer.handleWebRequest(
        new Request(live.url, {
          method: 'POST',
          headers: {
            Authorization: `Bearer ${groupToken}`,
            'Content-Type': 'application/json',
            Accept: 'application/json, text/event-stream',
          },
          body: JSON.stringify({
            jsonrpc: '2.0',
            id: 202,
            method: 'tools/call',
            params: { name: PLANNER_MCP_TOOLS.SUBMIT_FINAL_DELIVERY, arguments: {} },
          }),
        }),
      );
      assert.equal(webExecutorRes.status, 200);
      const webExecutorJson = (await webExecutorRes.json()) as {
        id: number | null;
        error?: { code: number; message: string };
      };
      assert.equal(webExecutorJson.id, 202);
      assert.equal(webExecutorJson.error?.code, -32601);
    } finally {
      await live.close();
      store.close();
    }
  });
});
