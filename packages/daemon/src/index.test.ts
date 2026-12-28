import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import {
  ApproveToolInputSchema,
  ApproveToolOutputSchema,
  DelegateSubtaskInputSchema,
  DelegateSubtaskOutputSchema,
  InspectSubtaskInputSchema,
  InspectSubtaskOutputSchema,
  ListRosterAgentsInputSchema,
  ListRosterAgentsOutputSchema,
  PERMISSION_MCP_TOOL_NAME,
  PLANNER_MCP_TOOL_NAMES,
  PLANNER_MCP_TOOLS,
  ProposePlanInputSchema,
  ProposePlanOutputSchema,
  ReviewSubtaskInputSchema,
  ReviewSubtaskOutputSchema,
  SubmitFinalDeliveryInputSchema,
  SubmitFinalDeliveryOutputSchema,
  UpdatePlanDagInputSchema,
  UpdatePlanDagOutputSchema,
} from '@agent-delegate/contracts';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { InMemoryTransport } from '@modelcontextprotocol/sdk/inMemory.js';
import { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import { toJsonSchemaCompat } from '@modelcontextprotocol/sdk/server/zod-json-schema-compat.js';
import { createHealthSnapshot, createListeningBanner, DAEMON_VERSION } from './index.js';

describe('Daemon Scaffold & MCP Contract Integration Suite', () => {
  it('validates daemon scaffold helpers with @agent-delegate/contracts schemas', () => {
    const health = createHealthSnapshot({
      pid: process.pid,
      uptimeMs: 125.5,
      sqliteWal: true,
      supervisorBackend: 'subreaper',
      latestSeqId: 0,
    });
    assert.equal(health.ok, true);
    assert.equal(health.version, DAEMON_VERSION);

    const banner = createListeningBanner({
      host: '127.0.0.1',
      port: 41234,
      pid: process.pid,
      stateDir: '/tmp/agent-delegate-state',
    });
    assert.equal(banner.status, 'listening');
    assert.equal(banner.port, 41234);
  });

  it('verifies MCP JSON Schema compatibility for all Planner & Permission tool schemas', () => {
    // Repository-level static hygiene, zero-native addon checks, and isomorphic purity
    // are enforced centrally by tooling/checks/check-repo-hygiene.mjs.
    assert.equal(PLANNER_MCP_TOOL_NAMES.length, 7);
    const mcpSchemas = [
      ListRosterAgentsInputSchema,
      ListRosterAgentsOutputSchema,
      ProposePlanInputSchema,
      ProposePlanOutputSchema,
      UpdatePlanDagInputSchema,
      UpdatePlanDagOutputSchema,
      InspectSubtaskInputSchema,
      InspectSubtaskOutputSchema,
      ReviewSubtaskInputSchema,
      ReviewSubtaskOutputSchema,
      SubmitFinalDeliveryInputSchema,
      SubmitFinalDeliveryOutputSchema,
      DelegateSubtaskInputSchema,
      DelegateSubtaskOutputSchema,
      ApproveToolInputSchema,
      ApproveToolOutputSchema,
    ];
    for (const schema of mcpSchemas) {
      const jsonSchema = toJsonSchemaCompat(schema) as {
        type?: string;
        properties?: Record<string, unknown>;
      };
      assert.equal(jsonSchema.type, 'object');
      assert.ok(
        jsonSchema.properties && Object.keys(jsonSchema.properties).length > 0,
        'Expected non-empty JSON Schema properties',
      );
    }
  });

  it('F3: integrates all 7 Planner MCP tools and approve_tool end-to-end over live McpServer + Client + InMemoryTransport', async () => {
    const server = new McpServer({ name: 'agent-delegate-m1-test', version: DAEMON_VERSION });

    let reviewOutputMode:
      | 'merged'
      | 'allow_paths_violation'
      | 'merge_conflict'
      | 'scheduled_changes'
      | 'scheduled_reassign'
      | 'invalid' = 'merged';
    let approveOutputMode: 'allow' | 'deny' | 'invalid' = 'allow';

    server.registerTool(
      PLANNER_MCP_TOOLS.LIST_ROSTER_AGENTS,
      {
        description: 'List roster agents',
        inputSchema: ListRosterAgentsInputSchema,
        outputSchema: ListRosterAgentsOutputSchema,
      },
      async () => ({
        content: [{ type: 'text', text: 'ok' }],
        structuredContent: {
          agents: [],
          activeTotalRuns: 0,
          globalMaxParallel: 4,
        },
      }),
    );

    server.registerTool(
      PLANNER_MCP_TOOLS.PROPOSE_PLAN,
      {
        description: 'Propose plan DAG',
        inputSchema: ProposePlanInputSchema,
        outputSchema: ProposePlanOutputSchema,
      },
      async (args) => ({
        content: [{ type: 'text', text: JSON.stringify(args.subtasks[0]?.allowPaths ?? []) }],
        structuredContent: {
          planId: 'plan_1',
          status: 'awaiting_approval' as const,
          subtaskCount: args.subtasks.length,
          topologicalOrder: args.subtasks.map((s) => s.id),
          turnDirective: 'end_turn_and_await_wakeup' as const,
        },
      }),
    );

    server.registerTool(
      PLANNER_MCP_TOOLS.UPDATE_PLAN_DAG,
      {
        description: 'Update plan DAG',
        inputSchema: UpdatePlanDagInputSchema,
        outputSchema: UpdatePlanDagOutputSchema,
      },
      async (args) => ({
        content: [{ type: 'text', text: args.reason }],
        structuredContent: {
          planId: 'plan_1',
          status: 'running' as const,
          addedIds: args.add.map((s) => s.id),
          updatedIds: args.update.map((u) => u.id),
          cancelledIds: args.cancel,
          topologicalOrder: ['A'],
          turnDirective: 'end_turn_and_await_wakeup' as const,
        },
      }),
    );

    server.registerTool(
      PLANNER_MCP_TOOLS.INSPECT_SUBTASK,
      {
        description: 'Inspect subtask',
        inputSchema: InspectSubtaskInputSchema,
        outputSchema: InspectSubtaskOutputSchema,
      },
      async (args) => ({
        content: [{ type: 'text', text: args.subtaskId }],
        structuredContent: {
          subtaskId: args.subtaskId,
          planId: 'plan_1',
          title: 'Subtask',
          status: 'awaiting_review' as const,
          assignee: {
            kind: 'roster' as const,
            rosterAgentId: 'agent_1',
            displayName: 'Coder',
            adapterId: 'codex' as const,
          },
          allowPaths: ['packages/shared'],
          attemptCount: 1,
          summary: 'Done',
          verifyCommand: 'pnpm test',
          verifyExitCode: 0,
          verifyOutputTail: 'ok',
          changedPaths: ['packages/shared/src/index.ts'],
          outOfScopePaths: [],
          gitDiff: null,
          diffTruncated: false,
          logTail: [],
        },
      }),
    );

    server.registerTool(
      PLANNER_MCP_TOOLS.REVIEW_SUBTASK,
      {
        description: 'Review subtask',
        inputSchema: ReviewSubtaskInputSchema,
        outputSchema: ReviewSubtaskOutputSchema,
      },
      async (args) => {
        const structuredByMode: Record<typeof reviewOutputMode, Record<string, unknown>> = {
          merged: {
            outcome: 'merged',
            subtaskId: args.subtaskId,
            subtaskStatus: 'merged',
            mergedCommit: 'abc1234',
            worktreeCleaned: true,
          },
          allow_paths_violation: {
            outcome: 'allow_paths_violation',
            subtaskId: args.subtaskId,
            subtaskStatus: 'merge_conflict',
            outOfScopePaths: ['SPEC.md'],
            message: 'Out of allowPaths scope',
          },
          merge_conflict: {
            outcome: 'merge_conflict',
            subtaskId: args.subtaskId,
            subtaskStatus: 'merge_conflict',
            conflictFiles: ['packages/shared/src/index.ts'],
            conflictDetails: 'conflict details',
          },
          scheduled_changes: {
            outcome: 'scheduled_changes',
            subtaskId: args.subtaskId,
            subtaskStatus: 'changes_requested',
            turnDirective: 'end_turn_and_await_wakeup',
          },
          scheduled_reassign: {
            outcome: 'scheduled_reassign',
            subtaskId: args.subtaskId,
            subtaskStatus: 'changes_requested',
            keepChanges: true,
            turnDirective: 'end_turn_and_await_wakeup',
          },
          invalid: {
            outcome: 'merged',
            subtaskId: args.subtaskId,
            subtaskStatus: 'merged',
          },
        };
        return {
          content: [{ type: 'text', text: reviewOutputMode }],
          structuredContent: structuredByMode[reviewOutputMode],
        };
      },
    );

    server.registerTool(
      PLANNER_MCP_TOOLS.SUBMIT_FINAL_DELIVERY,
      {
        description: 'Submit final delivery',
        inputSchema: SubmitFinalDeliveryInputSchema,
        outputSchema: SubmitFinalDeliveryOutputSchema,
      },
      async () => ({
        content: [{ type: 'text', text: 'submitted' }],
        structuredContent: {
          planId: 'plan_1',
          status: 'ready_to_merge' as const,
          integrationBranch: 'integration/plan_1',
          targetBranch: 'main',
          mergedSubtaskIds: ['A'],
          totalChangedFiles: 2,
          turnDirective: 'delivery_submitted' as const,
        },
      }),
    );

    server.registerTool(
      PLANNER_MCP_TOOLS.DELEGATE_SUBTASK,
      {
        description: 'Delegate subtask',
        inputSchema: DelegateSubtaskInputSchema,
        outputSchema: DelegateSubtaskOutputSchema,
      },
      async (args) => ({
        content: [{ type: 'text', text: args.title }],
        structuredContent: {
          delegationId: 'del_1',
          subtaskId: 'st_del_1',
          status: 'pending' as const,
          assigneeRosterId: args.assigneeRosterId,
          isolationUsed: args.isolationPreference,
          summary: `Delegated ${args.title}`,
        },
      }),
    );

    server.registerTool(
      PERMISSION_MCP_TOOL_NAME,
      {
        description: 'Approve tool execution',
        inputSchema: ApproveToolInputSchema,
        outputSchema: ApproveToolOutputSchema,
      },
      async (args) => {
        const structuredByMode: Record<typeof approveOutputMode, Record<string, unknown>> = {
          allow: {
            behavior: 'allow',
            decision: 'allow_once',
            updatedInput: args.input,
          },
          deny: {
            behavior: 'deny',
            decision: 'deny',
            message: 'Denied by policy',
          },
          invalid: {
            behavior: 'deny',
          },
        };
        return {
          content: [{ type: 'text', text: approveOutputMode }],
          structuredContent: structuredByMode[approveOutputMode],
        };
      },
    );

    const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
    const client = new Client({ name: 'agent-delegate-m1-client', version: DAEMON_VERSION });
    await Promise.all([server.connect(serverTransport), client.connect(clientTransport)]);

    try {
      const listed = await client.listTools();
      const byName = new Map(listed.tools.map((t) => [t.name, t]));
      assert.equal(byName.size, 8);

      const expectedToolProps: Record<
        string,
        {
          inputProps: readonly string[];
          required?: readonly string[];
          outputProps: readonly string[];
        }
      > = {
        list_roster_agents: {
          inputProps: ['includeUnavailable'],
          outputProps: ['agents', 'activeTotalRuns', 'globalMaxParallel'],
        },
        propose_plan: {
          inputProps: ['title', 'summary', 'subtasks'],
          required: ['title', 'summary', 'subtasks'],
          outputProps: ['planId', 'status', 'subtaskCount', 'topologicalOrder', 'turnDirective'],
        },
        update_plan_dag: {
          inputProps: ['add', 'update', 'cancel', 'reason'],
          required: ['reason'],
          outputProps: [
            'planId',
            'status',
            'addedIds',
            'updatedIds',
            'cancelledIds',
            'topologicalOrder',
            'turnDirective',
          ],
        },
        inspect_subtask: {
          inputProps: ['subtaskId', 'includeDiff', 'logTailLines'],
          required: ['subtaskId'],
          outputProps: ['subtaskId', 'planId', 'title', 'status', 'assignee', 'allowPaths'],
        },
        review_subtask: {
          inputProps: ['subtaskId', 'verdict', 'feedback', 'reassignTo'],
          required: ['subtaskId', 'verdict'],
          outputProps: ['outcome', 'subtaskId', 'subtaskStatus', 'mergedCommit', 'conflictFiles'],
        },
        submit_final_delivery: {
          inputProps: ['summary', 'verificationNotes'],
          required: ['summary', 'verificationNotes'],
          outputProps: ['planId', 'status', 'integrationBranch', 'targetBranch', 'turnDirective'],
        },
        delegate_subtask: {
          inputProps: ['title', 'prompt', 'assigneeRosterId', 'allowPaths', 'isolationPreference'],
          required: ['title', 'prompt', 'assigneeRosterId'],
          outputProps: [
            'delegationId',
            'subtaskId',
            'status',
            'assigneeRosterId',
            'isolationUsed',
            'summary',
          ],
        },
        approve_tool: {
          inputProps: ['tool_name', 'input', 'tool_use_id'],
          required: ['tool_name'],
          outputProps: ['behavior', 'decision', 'updatedInput', 'message'],
        },
      };

      for (const [toolName, spec] of Object.entries(expectedToolProps)) {
        const tool = byName.get(toolName);
        assert.ok(tool, `Expected tool ${toolName} to be listed`);
        assert.equal(tool.inputSchema.type, 'object');
        const inPropKeys = Object.keys(tool.inputSchema.properties ?? {});
        for (const prop of spec.inputProps) {
          assert.ok(
            inPropKeys.includes(prop),
            `Tool ${toolName} inputSchema missing property "${prop}" (got ${inPropKeys.join(', ')})`,
          );
        }
        if (spec.required) {
          assert.deepEqual(tool.inputSchema.required, [...spec.required]);
        }
        assert.equal(
          tool.outputSchema?.type,
          'object',
          `Tool ${toolName} must expose object outputSchema`,
        );
        const outPropKeys = Object.keys(tool.outputSchema?.properties ?? {});
        for (const prop of spec.outputProps) {
          assert.ok(
            outPropKeys.includes(prop),
            `Tool ${toolName} outputSchema missing property "${prop}"`,
          );
        }
      }

      // propose_plan: executes allowPath normalization + validates structuredContent
      const proposeOk = await client.callTool({
        name: PLANNER_MCP_TOOLS.PROPOSE_PLAN,
        arguments: {
          title: 'Plan',
          summary: 'Summary',
          subtasks: [
            {
              id: 'A',
              title: 'Task A',
              prompt: 'Implement A',
              assigneeRosterId: 'agent_1',
              allowPaths: ['packages/shared/'],
            },
          ],
        },
      });
      assert.notEqual(proposeOk.isError, true);
      assert.deepEqual(proposeOk.structuredContent, {
        planId: 'plan_1',
        status: 'awaiting_approval',
        subtaskCount: 1,
        topologicalOrder: ['A'],
        turnDirective: 'end_turn_and_await_wakeup',
      });
      const firstContent = Array.isArray(proposeOk.content) ? proposeOk.content[0] : undefined;
      assert.equal(firstContent?.type, 'text');
      if (firstContent?.type === 'text') {
        assert.equal(firstContent.text, '["packages/shared"]');
      }

      // propose_plan: rejects cyclic DAG via .superRefine on live tools/call
      const proposeCycle = await client.callTool({
        name: PLANNER_MCP_TOOLS.PROPOSE_PLAN,
        arguments: {
          title: 'Cyclic',
          summary: 'Bad DAG',
          subtasks: [
            { id: 'A', title: 'A', prompt: 'p', dependsOn: ['B'], assigneeRosterId: 'agent_1' },
            { id: 'B', title: 'B', prompt: 'p', dependsOn: ['A'], assigneeRosterId: 'agent_1' },
          ],
        },
      });
      assert.equal(proposeCycle.isError, true);

      // update_plan_dag: rejects empty patch via .superRefine
      const emptyUpdate = await client.callTool({
        name: PLANNER_MCP_TOOLS.UPDATE_PLAN_DAG,
        arguments: { reason: 'Empty no-op' },
      });
      assert.equal(emptyUpdate.isError, true);

      // review_subtask: succeeds for all 5 valid outcome variants and fails on invalid branch output
      for (const mode of [
        'merged',
        'allow_paths_violation',
        'merge_conflict',
        'scheduled_changes',
        'scheduled_reassign',
      ] as const) {
        reviewOutputMode = mode;
        const reviewRes = await client.callTool({
          name: PLANNER_MCP_TOOLS.REVIEW_SUBTASK,
          arguments: { subtaskId: 'A', verdict: 'accept_and_merge' },
        });
        assert.notEqual(reviewRes.isError, true, `review_subtask mode=${mode} should succeed`);
      }
      reviewOutputMode = 'invalid';
      const invalidReviewRes = await client.callTool({
        name: PLANNER_MCP_TOOLS.REVIEW_SUBTASK,
        arguments: { subtaskId: 'A', verdict: 'accept_and_merge' },
      });
      assert.equal(invalidReviewRes.isError, true);

      // approve_tool: succeeds for allow and deny branches and fails on invalid branch output
      approveOutputMode = 'allow';
      const allowRes = await client.callTool({
        name: PERMISSION_MCP_TOOL_NAME,
        arguments: { tool_name: 'Bash', input: { command: 'ls' } },
      });
      assert.notEqual(allowRes.isError, true);

      approveOutputMode = 'deny';
      const denyRes = await client.callTool({
        name: PERMISSION_MCP_TOOL_NAME,
        arguments: { tool_name: 'Bash', input: { command: 'rm -rf /' } },
      });
      assert.notEqual(denyRes.isError, true);

      approveOutputMode = 'invalid';
      const invalidApproveRes = await client.callTool({
        name: PERMISSION_MCP_TOOL_NAME,
        arguments: { tool_name: 'Bash', input: { command: 'ls' } },
      });
      assert.equal(invalidApproveRes.isError, true);

      // Verify legacy McpServer.tool(name, schema.shape, cb) succeeds for all 8 schemas
      const legacyServer = new McpServer({ name: 'legacy-shape-check', version: DAEMON_VERSION });
      for (const [name, schema] of [
        [PLANNER_MCP_TOOLS.LIST_ROSTER_AGENTS, ListRosterAgentsInputSchema],
        [PLANNER_MCP_TOOLS.PROPOSE_PLAN, ProposePlanInputSchema],
        [PLANNER_MCP_TOOLS.UPDATE_PLAN_DAG, UpdatePlanDagInputSchema],
        [PLANNER_MCP_TOOLS.INSPECT_SUBTASK, InspectSubtaskInputSchema],
        [PLANNER_MCP_TOOLS.REVIEW_SUBTASK, ReviewSubtaskInputSchema],
        [PLANNER_MCP_TOOLS.SUBMIT_FINAL_DELIVERY, SubmitFinalDeliveryInputSchema],
        [PLANNER_MCP_TOOLS.DELEGATE_SUBTASK, DelegateSubtaskInputSchema],
        [PERMISSION_MCP_TOOL_NAME, ApproveToolInputSchema],
      ] as const) {
        assert.ok(schema.shape, `Schema for ${name} must expose .shape`);
        legacyServer.tool(name, schema.shape, async () => ({
          content: [{ type: 'text' as const, text: 'ok' }],
        }));
      }
      await legacyServer.close();
    } finally {
      await client.close();
      await server.close();
    }
  });
});
