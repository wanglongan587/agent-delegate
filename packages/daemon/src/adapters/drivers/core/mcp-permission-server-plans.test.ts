import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import http from 'node:http';
import type { AddressInfo } from 'node:net';
import { describe, it } from 'node:test';
import {
  DEFAULT_DRIVER_CAPABILITIES,
  type DelegateSubtaskOutput,
  type InspectSubtaskOutput,
  type ListRosterAgentsOutput,
  PERMISSION_MCP_TOOL_NAME,
  PLANNER_MCP_TOOL_NAMES,
  PLANNER_MCP_TOOLS,
  type ProposePlanOutput,
  type ReviewSubtaskOutput,
  type SubmitFinalDeliveryOutput,
  type UpdatePlanDagOutput,
} from '@agent-delegate/contracts';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StreamableHTTPClientTransport } from '@modelcontextprotocol/sdk/client/streamableHttp.js';
import { SqliteStore } from '../../sqlite/index.js';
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
    async delegateSubtask(input, session): Promise<DelegateSubtaskOutput> {
      calls.push({ tool: PLANNER_MCP_TOOLS.DELEGATE_SUBTASK, input, session });
      if (options?.throwOn === PLANNER_MCP_TOOLS.DELEGATE_SUBTASK) {
        throw new Error('Delegation target not found');
      }
      return {
        delegationId: 'del_1',
        subtaskId: 'st_del_1',
        status: 'pending',
        assigneeRosterId: input.assigneeRosterId,
        isolationUsed: input.isolationPreference,
        summary: `Delegated ${input.title}`,
      };
    },
  };
}

describe('W2-M5 McpPermissionServer Planner Role Isolation & 7-Tool Registration', () => {
  it('registers 7 Planner tools ONLY for planner sessions, forwards validated input + session, sets scopes, and returns isError on domain error', async () => {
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

    const plannerRegistration = {
      sessionId: 'pln_ch1_agent1',
      runId: 'run_pln_1',
      adapterId: 'claude-code',
      token: plannerToken,
      mcpSessionRole: 'planner',
      workspaceId: 'ws_1',
      channelId: 'ch_planner_1',
      agentId: 'agent_planner',
    } as const;
    mcpServer.registerSession({ ...plannerRegistration, taskMessageId: 42 });
    // The Claude driver repeats the same registration once the child process exists.
    mcpServer.registerSession(plannerRegistration);
    mcpServer.updateSessionRun(plannerRegistration.sessionId, { processRunId: 'process_1' });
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
        assert.equal(
          (r1.structuredContent as ListRosterAgentsOutput).agents[0]?.id,
          'agent_backend',
        );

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

        const r7 = await plannerClient.callTool({
          name: PLANNER_MCP_TOOLS.DELEGATE_SUBTASK,
          arguments: {
            title: 'Focused refactor',
            prompt: 'Refactor module',
            assigneeRosterId: 'agent_backend',
            allowPaths: ['src'],
            isolationPreference: 'worktree',
          },
        });
        assert.equal((r7.structuredContent as DelegateSubtaskOutput).delegationId, 'del_1');
        assert.equal((r7.structuredContent as DelegateSubtaskOutput).isolationUsed, 'worktree');

        assert.equal(calls.length, 7);
        for (const call of calls) {
          assert.equal(call.session.sessionId, 'pln_ch1_agent1');
          assert.equal(call.session.mcpSessionRole, 'planner');
          assert.equal(call.session.channelId, 'ch_planner_1');
          assert.equal(call.session.agentId, 'agent_planner');
          assert.equal(call.session.taskMessageId, 42);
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
            new RegExp(
              `Method not found: tool "${toolName}" is restricted to planner MCP sessions`,
            ),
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

describe('AD-09 McpPermissionServer Claude Code approve_tool MCP response shape', () => {
  it('omits outputSchema, structuredContent, and decision across all 6 branches for claude-code while preserving them for non-claude-code', async () => {
    const store = new SqliteStore({ dbPath: ':memory:' });
    const pendingIds: string[] = [];
    const broker = new PermissionBroker({
      repository: store.repos.permissionRequests,
      onEvent: (ev) => {
        if (ev.type === 'permission_requested') {
          pendingIds.push(ev.requestId);
        }
      },
    });
    const daemonToken = crypto.randomBytes(32).toString('hex');
    const claudePolicyToken = crypto.randomBytes(32).toString('hex');
    const claudeNoCtxToken = crypto.randomBytes(32).toString('hex');
    const claudeStrictToken = crypto.randomBytes(32).toString('hex');
    const codexToken = crypto.randomBytes(32).toString('hex');

    const mcpServer = new McpPermissionServer({
      permissionBroker: broker,
      daemonToken,
    });

    const cwd = process.cwd();
    mcpServer.registerSession({
      sessionId: 'sess_ad09_claude_policy',
      runId: 'run_ad09_1',
      adapterId: 'claude-code',
      token: claudePolicyToken,
      trustContext: { cwd, trustMode: 'sandbox_smart', interactiveApproval: true },
    });
    mcpServer.registerSession({
      sessionId: 'sess_ad09_claude_noctx',
      runId: 'run_ad09_2',
      adapterId: 'claude-code',
      token: claudeNoCtxToken,
    });
    mcpServer.registerSession({
      sessionId: 'sess_ad09_claude_strict',
      runId: 'run_ad09_3',
      adapterId: 'claude-code',
      token: claudeStrictToken,
      trustContext: { cwd, trustMode: 'strict', interactiveApproval: true },
    });
    mcpServer.registerSession({
      sessionId: 'sess_ad09_codex',
      runId: 'run_ad09_4',
      adapterId: 'codex',
      token: codexToken,
      trustContext: { cwd, trustMode: 'sandbox_smart', interactiveApproval: true },
    });

    const live = await startMcpHttpServer(mcpServer);

    const callRaw = async (
      token: string,
      toolName: string,
      input: Record<string, unknown>,
    ): Promise<Record<string, unknown>> => {
      const res = await fetch(live.url, {
        method: 'POST',
        headers: {
          Authorization: `Bearer ${token}`,
          'Content-Type': 'application/json',
          Accept: 'application/json, text/event-stream',
        },
        body: JSON.stringify({
          jsonrpc: '2.0',
          id: 1,
          method: 'tools/call',
          params: {
            name: PERMISSION_MCP_TOOL_NAME,
            arguments: { tool_name: toolName, input },
          },
        }),
      });
      assert.equal(res.status, 200);
      const body = (await res.json()) as { result: Record<string, unknown> };
      return body.result;
    };

    const assertClaudeOnlyText = (result: Record<string, unknown>): Record<string, unknown> => {
      assert.equal(
        'structuredContent' in result,
        false,
        'claude-code result must omit structuredContent',
      );
      assert.equal(result['isError'], undefined);
      const content = result['content'] as Array<{ type: string; text: string }>;
      assert.equal(Array.isArray(content) && content.length === 1, true);
      assert.equal(content[0]?.type, 'text');
      assert.equal(typeof content[0]?.text, 'string');
      const parsed = JSON.parse(content[0]!.text) as Record<string, unknown>;
      assert.equal('decision' in parsed, false, 'claude-code payload must omit decision');
      return parsed;
    };

    try {
      // 1. tools/list: claude-code omits outputSchema; codex keeps outputSchema
      const claudeClient = new Client({ name: 'ad09-claude-client', version: '1.0.0' });
      await claudeClient.connect(
        new StreamableHTTPClientTransport(new URL(live.url), {
          requestInit: { headers: { Authorization: `Bearer ${claudePolicyToken}` } },
        }),
      );
      try {
        const listed = await claudeClient.listTools();
        const approveTool = listed.tools.find((t) => t.name === PERMISSION_MCP_TOOL_NAME);
        assert.ok(approveTool);
        assert.equal(
          approveTool.outputSchema,
          undefined,
          'claude-code approve_tool must omit outputSchema',
        );
      } finally {
        await claudeClient.close();
      }

      const codexClient = new Client({ name: 'ad09-codex-client', version: '1.0.0' });
      await codexClient.connect(
        new StreamableHTTPClientTransport(new URL(live.url), {
          requestInit: { headers: { Authorization: `Bearer ${codexToken}` } },
        }),
      );
      try {
        const listed = await codexClient.listTools();
        const approveTool = listed.tools.find((t) => t.name === PERMISSION_MCP_TOOL_NAME);
        assert.ok(approveTool);
        assert.equal(
          approveTool.outputSchema?.type,
          'object',
          'codex approve_tool must keep outputSchema',
        );
      } finally {
        await codexClient.close();
      }

      // 2. Branch: policy allow (claude-code vs codex)
      const policyAllowInput = { file_path: 'src/ok.ts', content: 'hi' };
      const claudeAllowRes = await callRaw(claudePolicyToken, 'Write', policyAllowInput);
      const claudeAllowPayload = assertClaudeOnlyText(claudeAllowRes);
      assert.deepEqual(claudeAllowPayload, {
        behavior: 'allow',
        updatedInput: policyAllowInput,
      });

      const codexAllowRes = await callRaw(codexToken, 'Write', policyAllowInput);
      assert.deepEqual(codexAllowRes['structuredContent'], {
        behavior: 'allow',
        decision: 'allow_once',
        updatedInput: policyAllowInput,
      });

      // 3. Branch: policy deny (e.g., .git write denied even in sandbox_smart)
      const policyDenyRes = await callRaw(claudePolicyToken, 'Write', {
        file_path: '.git/config',
        content: 'bad',
      });
      const policyDenyPayload = assertClaudeOnlyText(policyDenyRes);
      assert.equal(policyDenyPayload['behavior'], 'deny');
      assert.equal(typeof policyDenyPayload['message'], 'string');
      assert.deepEqual(Object.keys(policyDenyPayload).sort(), ['behavior', 'message']);

      // 4. Branch: ambiguous raw path operand deny (no trustContext)
      const rawPathDenyRes = await callRaw(claudeNoCtxToken, 'Edit', {
        file_path: ' src/padded.ts ',
      });
      const rawPathDenyPayload = assertClaudeOnlyText(rawPathDenyRes);
      assert.equal(rawPathDenyPayload['behavior'], 'deny');
      assert.equal(typeof rawPathDenyPayload['message'], 'string');
      assert.deepEqual(Object.keys(rawPathDenyPayload).sort(), ['behavior', 'message']);

      // 5. Branch: interactive broker allow_once + allow_session
      const strictAllowInput = { command: 'echo ad09-allow' };
      const beforeAllow = pendingIds.length;
      const allowPromise = callRaw(claudeStrictToken, 'Bash', strictAllowInput);
      while (pendingIds.length <= beforeAllow) {
        await new Promise((r) => setTimeout(r, 10));
      }
      assert.equal(broker.resolve(pendingIds[beforeAllow]!, 'allow_session').status, 'resolved');
      const brokerAllowRes = await allowPromise;
      const brokerAllowPayload = assertClaudeOnlyText(brokerAllowRes);
      assert.deepEqual(brokerAllowPayload, {
        behavior: 'allow',
        updatedInput: strictAllowInput,
      });

      // 6. Branch: interactive broker user deny
      const beforeDeny = pendingIds.length;
      const denyPromise = callRaw(claudeStrictToken, 'Bash', { command: 'echo ad09-deny' });
      while (pendingIds.length <= beforeDeny) {
        await new Promise((r) => setTimeout(r, 10));
      }
      assert.equal(
        broker.resolve(pendingIds[beforeDeny]!, 'deny', 'User rejected command').status,
        'resolved',
      );
      const brokerDenyRes = await denyPromise;
      const brokerDenyPayload = assertClaudeOnlyText(brokerDenyRes);
      assert.deepEqual(brokerDenyPayload, {
        behavior: 'deny',
        message: 'User rejected command',
      });

      // 7. Branch: expired/aborted broker request
      const beforeExpire = pendingIds.length;
      const expirePromise = callRaw(claudeStrictToken, 'Bash', { command: 'echo ad09-expire' });
      while (pendingIds.length <= beforeExpire) {
        await new Promise((r) => setTimeout(r, 10));
      }
      assert.equal(broker.expire(pendingIds[beforeExpire]!, 'Timed out waiting').status, 'expired');
      const expiredRes = await expirePromise;
      const expiredPayload = assertClaudeOnlyText(expiredRes);
      assert.deepEqual(expiredPayload, {
        behavior: 'deny',
        message: 'Timed out waiting',
      });
    } finally {
      await live.close();
      store.close();
    }
  });

  it('compacts MCP tools/list schemas <= 1024 bytes strictly for antigravity while keeping full Zod validation and non-antigravity intact', async () => {
    const store = new SqliteStore({ dbPath: ':memory:' });
    const broker = new PermissionBroker({ repository: store.repos.permissionRequests });
    const daemonToken = crypto.randomBytes(32).toString('hex');
    const agyToken = crypto.randomBytes(32).toString('hex');
    const codexToken = crypto.randomBytes(32).toString('hex');

    const calls: Array<{ tool: string; input: unknown; session: ActiveMcpSession }> = [];
    const mcpServer = new McpPermissionServer({
      permissionBroker: broker,
      daemonToken,
    });
    mcpServer.setPlannerToolHandlers(makeStubPlannerHandlers(calls));

    mcpServer.registerSession({
      sessionId: 'pln_agy_compact',
      runId: 'run_agy_compact',
      adapterId: 'antigravity',
      token: agyToken,
      mcpSessionRole: 'planner',
      workspaceId: 'ws_1',
      channelId: 'ch_agy_1',
      agentId: 'agent_agy',
    });
    mcpServer.registerSession({
      sessionId: 'pln_codex_full',
      runId: 'run_codex_full',
      adapterId: 'codex',
      token: codexToken,
      mcpSessionRole: 'planner',
      workspaceId: 'ws_1',
      channelId: 'ch_codex_1',
      agentId: 'agent_codex',
    });

    const live = await startMcpHttpServer(mcpServer);
    try {
      const agyClient = new Client({ name: 'agy-compact-client', version: '1.0.0' });
      await agyClient.connect(
        new StreamableHTTPClientTransport(new URL(live.url), {
          requestInit: { headers: { Authorization: `Bearer ${agyToken}` } },
        }),
      );
      try {
        const listed = await agyClient.listTools();
        const names = listed.tools.map((t) => t.name).sort();
        assert.deepEqual(names, [PERMISSION_MCP_TOOL_NAME, ...PLANNER_MCP_TOOL_NAMES].sort());
        for (const tool of listed.tools) {
          const serializedBytes = Buffer.byteLength(
            JSON.stringify({
              name: tool.name,
              description: tool.description ?? '',
              parameters: tool.inputSchema,
            }),
            'utf8',
          );
          assert.ok(
            serializedBytes <= 1024,
            `Expected antigravity MCP tool ${tool.name} <= 1024 bytes, got ${serializedBytes}`,
          );
          assert.equal(
            tool.outputSchema,
            undefined,
            `${tool.name} must omit outputSchema for antigravity`,
          );
          assert.equal(tool.title, undefined, `${tool.name} must omit title for antigravity`);
        }

        const proposeTool = listed.tools.find((t) => t.name === PLANNER_MCP_TOOLS.PROPOSE_PLAN);
        assert.ok(proposeTool);
        const rawPropose = JSON.stringify(proposeTool.inputSchema);
        assert.equal(rawPropose.includes('"$schema"'), false);
        assert.equal(rawPropose.includes('"anyOf"'), false);

        const updateDagTool = listed.tools.find(
          (t) => t.name === PLANNER_MCP_TOOLS.UPDATE_PLAN_DAG,
        );
        assert.ok(updateDagTool);
        assert.match(updateDagTool.description ?? '', /add:/);
        assert.match(updateDagTool.description ?? '', /update:/);
        assert.match(updateDagTool.description ?? '', /cancel:/);

        // Server-side Zod validation must still reject invalid args on tools/call.
        const badCall = await agyClient.callTool({
          name: PLANNER_MCP_TOOLS.PROPOSE_PLAN,
          arguments: { title: '' },
        });
        assert.equal(badCall.isError, true);
        assert.equal(calls.length, 0);

        // Valid tools/call passes through normally.
        const okCall = await agyClient.callTool({
          name: PLANNER_MCP_TOOLS.PROPOSE_PLAN,
          arguments: {
            title: 'Valid AGY Plan',
            summary: 'Compact schema valid call',
            subtasks: [
              {
                id: 'st_ok',
                title: 'Do work',
                prompt: 'Implement cleanly',
                assigneeRosterId: 'agent_backend',
                allowPaths: ['src/ok.ts'],
              },
            ],
          },
        });
        assert.equal(okCall.isError ?? false, false);
        assert.equal(calls.length, 1);
      } finally {
        await agyClient.close();
      }

      // Non-antigravity planner session retains full schemas (including outputSchema & title).
      const codexClient = new Client({ name: 'codex-full-client', version: '1.0.0' });
      await codexClient.connect(
        new StreamableHTTPClientTransport(new URL(live.url), {
          requestInit: { headers: { Authorization: `Bearer ${codexToken}` } },
        }),
      );
      try {
        const listed = await codexClient.listTools();
        const proposeTool = listed.tools.find((t) => t.name === PLANNER_MCP_TOOLS.PROPOSE_PLAN);
        assert.ok(proposeTool);
        assert.equal(proposeTool.outputSchema?.type, 'object');
        assert.equal(proposeTool.title, 'Propose Execution Plan');
        const serializedBytes = Buffer.byteLength(
          JSON.stringify({
            name: proposeTool.name,
            description: proposeTool.description ?? '',
            parameters: proposeTool.inputSchema,
          }),
          'utf8',
        );
        assert.ok(
          serializedBytes > 1024,
          `Expected codex full propose_plan schema > 1024 bytes, got ${serializedBytes}`,
        );
      } finally {
        await codexClient.close();
      }
    } finally {
      await live.close();
      store.close();
    }
  });
});
