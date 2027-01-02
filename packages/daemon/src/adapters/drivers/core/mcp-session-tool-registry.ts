import {
  type AdapterId,
  ApproveToolInputSchema,
  type ApproveToolOutput,
  ApproveToolOutputSchema,
  type DelegateSubtaskInput,
  DelegateSubtaskInputSchema,
  type DelegateSubtaskOutput,
  DelegateSubtaskOutputSchema,
  EXECUTOR_MCP_TOOLS,
  type InspectSubtaskInput,
  InspectSubtaskInputSchema,
  type InspectSubtaskOutput,
  InspectSubtaskOutputSchema,
  type ListRosterAgentsInput,
  ListRosterAgentsInputSchema,
  type ListRosterAgentsOutput,
  ListRosterAgentsOutputSchema,
  type McpSessionRole,
  PERMISSION_MCP_TOOL_NAME,
  PLANNER_MCP_TOOLS,
  type ProposePlanInput,
  ProposePlanInputSchema,
  type ProposePlanOutput,
  ProposePlanOutputSchema,
  READONLY_MCP_TOOLS,
  type ReadReviewFileInput,
  ReadReviewFileInputSchema,
  type ReadReviewFileOutput,
  ReadReviewFileOutputSchema,
  type ReportSubtaskImpedimentInput,
  ReadTaskRecordInputSchema,
  ReadTaskRecordOutputSchema,
  ReportSubtaskImpedimentInputSchema,
  type ReportSubtaskImpedimentOutput,
  ReportSubtaskImpedimentOutputSchema,
  type ReviewSubtaskInput,
  ReviewSubtaskInputSchema,
  type ReviewSubtaskOutput,
  ReviewSubtaskOutputSchema,
  type SearchWorkspaceReadonlyInput,
  SearchWorkspaceReadonlyInputSchema,
  type SearchWorkspaceReadonlyOutput,
  SearchWorkspaceReadonlyOutputSchema,
  type SubmitFinalDeliveryInput,
  SubmitFinalDeliveryInputSchema,
  type SubmitFinalDeliveryOutput,
  SubmitFinalDeliveryOutputSchema,
  type UpdatePlanDagInput,
  UpdatePlanDagInputSchema,
  type UpdatePlanDagOutput,
  UpdatePlanDagOutputSchema,
} from '@agent-delegate/contracts';
import { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import { categorizeTool, extractToolTargets } from '../../../domain/tools/tool-categorizer.js';
import type { McpReviewVerificationContextPort } from '../../../ports/runtime.js';
import {
  buildApprovalDescription,
  isReadonlyFileToolEligible,
  resolveApprovalTargetPaths,
} from './mcp-http-guards.js';
import type { PermissionBroker, PermissionEventListener } from './permission-broker.js';
import { canonicalizeCwdPathForGrant } from './permission-grant-key.js';
import {
  AMBIGUOUS_RAW_PATH_OPERAND_REASON,
  evaluatePermissionPolicy,
  findAmbiguousRawPathOperand,
  type PermissionPolicyContext,
} from './permission-policy.js';

interface McpSessionContext {
  readonly sessionId: string;
  runId: string;
  readonly adapterId: AdapterId;
  readonly token: string;
  processRunId: string | null;
  workspaceId: string | null;
  channelId: string | null;
  subtaskId: string | null;
  agentId: string | null;
  mcpSessionRole: McpSessionRole;
  trustContext?: PermissionPolicyContext;
  reviewContext?: McpReviewVerificationContextPort;
  onEvent?: PermissionEventListener;
  readonly abortController: AbortController;
}

interface PlannerToolHandlersLike<TSession extends McpSessionContext> {
  readonly listRosterAgents: (
    input: ListRosterAgentsInput,
    session: TSession,
  ) => Promise<ListRosterAgentsOutput>;
  readonly proposePlan: (input: ProposePlanInput, session: TSession) => Promise<ProposePlanOutput>;
  readonly updatePlanDag: (
    input: UpdatePlanDagInput,
    session: TSession,
  ) => Promise<UpdatePlanDagOutput>;
  readonly inspectSubtask: (
    input: InspectSubtaskInput,
    session: TSession,
  ) => Promise<InspectSubtaskOutput>;
  readonly reviewSubtask: (
    input: ReviewSubtaskInput,
    session: TSession,
  ) => Promise<ReviewSubtaskOutput>;
  readonly submitFinalDelivery: (
    input: SubmitFinalDeliveryInput,
    session: TSession,
  ) => Promise<SubmitFinalDeliveryOutput>;
  readonly delegateSubtask?: (
    input: DelegateSubtaskInput,
    session: TSession,
  ) => Promise<DelegateSubtaskOutput>;
  readonly readTaskRecord?: (
    input: import('@agent-delegate/contracts').ReadTaskRecordInput,
    session: TSession,
  ) => Promise<import('@agent-delegate/contracts').ReadTaskRecordOutput>;
  readonly reportSubtaskImpediment?: (
    input: ReportSubtaskImpedimentInput,
    session: TSession,
  ) => Promise<ReportSubtaskImpedimentOutput>;
  readonly readReviewFile?: (
    input: ReadReviewFileInput,
    session: TSession,
  ) => Promise<ReadReviewFileOutput>;
  readonly searchWorkspaceReadonly?: (
    input: SearchWorkspaceReadonlyInput,
    session: TSession,
  ) => Promise<SearchWorkspaceReadonlyOutput>;
}

async function runPlannerToolCall<TOutput extends Record<string, unknown>>(
  session: McpSessionContext,
  fn: () => Promise<TOutput>,
): Promise<{
  content: Array<{ type: 'text'; text: string }>;
  structuredContent?: TOutput;
  isError?: boolean;
}> {
  if (session.abortController.signal.aborted) {
    return {
      isError: true,
      content: [{ type: 'text', text: 'Session MCP token has been revoked.' }],
    };
  }
  try {
    const result = await fn();
    return {
      content: [{ type: 'text', text: JSON.stringify(result) }],
      structuredContent: result,
    };
  } catch (err) {
    const message = err instanceof Error ? err.message : String(err);
    return {
      isError: true,
      content: [{ type: 'text', text: message }],
    };
  }
}

export function buildSessionMcpServer<TSession extends McpSessionContext>(input: {
  readonly serverName: string;
  readonly serverVersion: string;
  readonly permissionBroker: PermissionBroker;
  readonly plannerToolHandlers?: PlannerToolHandlersLike<TSession>;
  readonly session: TSession;
  readonly disconnectSignal?: AbortSignal;
}): McpServer {
  const {
    serverName,
    serverVersion,
    permissionBroker,
    plannerToolHandlers,
    session,
    disconnectSignal,
  } = input;

  const mcpServer = new McpServer(
    { name: serverName, version: serverVersion },
    { capabilities: { tools: {} } },
  );
  const isClaudeCode = session.adapterId === 'claude-code';
  const formatApproveAllow = (
    decision: 'allow_once' | 'allow_session',
    updatedInput: Record<string, unknown>,
  ) => {
    if (isClaudeCode) {
      const payload = {
        behavior: 'allow' as const,
        updatedInput,
      };
      return {
        content: [{ type: 'text' as const, text: JSON.stringify(payload) }],
      };
    }
    const allowed: ApproveToolOutput = {
      behavior: 'allow',
      decision,
      updatedInput,
    };
    return {
      content: [{ type: 'text' as const, text: JSON.stringify(allowed) }],
      structuredContent: allowed,
    };
  };
  const formatApproveDeny = (message: string) => {
    if (isClaudeCode) {
      const payload = {
        behavior: 'deny' as const,
        message,
      };
      return {
        content: [{ type: 'text' as const, text: JSON.stringify(payload) }],
      };
    }
    const denied: ApproveToolOutput = {
      behavior: 'deny',
      decision: 'deny',
      message,
    };
    return {
      content: [{ type: 'text' as const, text: JSON.stringify(denied) }],
      structuredContent: denied,
    };
  };

  mcpServer.registerTool(
    PERMISSION_MCP_TOOL_NAME,
    {
      title: 'Approve Tool Execution',
      description: 'Request runtime permission approval from the Agent Delegate daemon.',
      inputSchema: ApproveToolInputSchema,
      ...(isClaudeCode ? {} : { outputSchema: ApproveToolOutputSchema }),
    },
    async (args, extra) => {
      if (session.abortController.signal.aborted) {
        return formatApproveDeny('Session MCP token has been revoked.');
      }

      const category = categorizeTool(args.tool_name);
      const extracted = extractToolTargets(args.tool_name, args.input);

      if (session.trustContext !== undefined) {
        const policy = evaluatePermissionPolicy({
          toolName: args.tool_name,
          category,
          rawInput: args.input,
          targetPaths: extracted.targetPaths,
          ...(extracted.command !== undefined ? { command: extracted.command } : {}),
          context: {
            ...session.trustContext,
            ...(session.subtaskId != null ? { isSubtaskTurn: true } : {}),
          },
        });

        if (policy.decision === 'allow') {
          return formatApproveAllow('allow_once', args.input);
        }

        if (policy.decision === 'deny') {
          return formatApproveDeny(policy.reason);
        }
      } else if (findAmbiguousRawPathOperand(args.input) !== null) {
        return formatApproveDeny(AMBIGUOUS_RAW_PATH_OPERAND_REASON);
      }

      const signals: AbortSignal[] = [session.abortController.signal];
      if (extra?.signal !== undefined) {
        signals.push(extra.signal);
      }
      if (disconnectSignal !== undefined) {
        signals.push(disconnectSignal);
      }
      const combinedSignal = AbortSignal.any(signals);

      const approvalTargetPaths = resolveApprovalTargetPaths(
        category,
        extracted,
        session.trustContext?.cwd,
      );
      const approvalCwdPaths = [
        ...new Set(
          extracted.cwdPaths
            .map((rawCwd) => canonicalizeCwdPathForGrant(rawCwd, session.trustContext?.cwd))
            .filter((p) => p.length > 0),
        ),
      ];
      const approval = await permissionBroker.requestApproval({
        runId: session.runId,
        sessionId: session.sessionId,
        adapterId: session.adapterId,
        toolName: args.tool_name,
        category,
        description: buildApprovalDescription(args.tool_name, {
          targetPaths: approvalTargetPaths,
          ...(extracted.command !== undefined ? { command: extracted.command } : {}),
        }),
        targetPaths: approvalTargetPaths,
        ...(approvalCwdPaths.length > 0 ? { cwdPaths: approvalCwdPaths } : {}),
        command: extracted.command ?? null,
        rawInput: args.input,
        processRunId: session.processRunId,
        workspaceId: session.workspaceId,
        channelId: session.channelId,
        subtaskId: session.subtaskId,
        agentId: session.agentId,
        ...(session.trustContext ? { ...session.trustContext } : {}),
        ...(session.onEvent !== undefined ? { onEvent: session.onEvent } : {}),
        signal: combinedSignal,
      });

      if (approval.decision === 'allow_once' || approval.decision === 'allow_session') {
        return formatApproveAllow(approval.decision, args.input);
      }

      const denyMessage =
        typeof approval.reason === 'string' && approval.reason.trim().length > 0
          ? approval.reason.trim()
          : approval.expired
            ? 'Permission request expired before resolution.'
            : 'Permission denied.';
      return formatApproveDeny(denyMessage);
    },
  );

  if (session.mcpSessionRole === 'planner' && plannerToolHandlers !== undefined) {
    const handlers = plannerToolHandlers;

    mcpServer.registerTool(
      PLANNER_MCP_TOOLS.LIST_ROSTER_AGENTS,
      {
        title: 'List Roster Agents',
        description: 'List configured Roster agents, their capabilities, and live availability.',
        inputSchema: ListRosterAgentsInputSchema,
        outputSchema: ListRosterAgentsOutputSchema,
      },
      (args) => runPlannerToolCall(session, () => handlers.listRosterAgents(args, session)),
    );

    mcpServer.registerTool(
      PLANNER_MCP_TOOLS.PROPOSE_PLAN,
      {
        title: 'Propose Execution Plan',
        description: 'Propose a validated DAG ExecutionPlan awaiting user approval.',
        inputSchema: ProposePlanInputSchema,
        outputSchema: ProposePlanOutputSchema,
      },
      (args) => runPlannerToolCall(session, () => handlers.proposePlan(args, session)),
    );

    mcpServer.registerTool(
      PLANNER_MCP_TOOLS.UPDATE_PLAN_DAG,
      {
        title: 'Update Plan DAG',
        description:
          'Mutate pending/ready/failed subtasks or add/cancel subtasks on an active plan.',
        inputSchema: UpdatePlanDagInputSchema,
        outputSchema: UpdatePlanDagOutputSchema,
      },
      (args) => runPlannerToolCall(session, () => handlers.updatePlanDag(args, session)),
    );

    mcpServer.registerTool(
      PLANNER_MCP_TOOLS.INSPECT_SUBTASK,
      {
        title: 'Inspect Subtask',
        description: 'Inspect a subtask worktree diff, verification output, and recent log tail.',
        inputSchema: InspectSubtaskInputSchema,
        outputSchema: InspectSubtaskOutputSchema,
      },
      (args) => runPlannerToolCall(session, () => handlers.inspectSubtask(args, session)),
    );

    mcpServer.registerTool(
      PLANNER_MCP_TOOLS.REVIEW_SUBTASK,
      {
        title: 'Review Subtask',
        description: 'Accept and merge a subtask worktree, request changes, or reassign.',
        inputSchema: ReviewSubtaskInputSchema,
        outputSchema: ReviewSubtaskOutputSchema,
      },
      (args) => runPlannerToolCall(session, () => handlers.reviewSubtask(args, session)),
    );

    mcpServer.registerTool(
      PLANNER_MCP_TOOLS.SUBMIT_FINAL_DELIVERY,
      {
        title: 'Submit Final Delivery',
        description:
          'Submit the completed integration branch for final user review and merge. Optionally classify lasting user preferences as memoryCandidates with exact original sentence, current task messageId and scope. Exclude temporary requests and sensitive content.',
        inputSchema: SubmitFinalDeliveryInputSchema,
        outputSchema: SubmitFinalDeliveryOutputSchema,
      },
      (args) => runPlannerToolCall(session, () => handlers.submitFinalDelivery(args, session)),
    );

    if (handlers.delegateSubtask !== undefined) {
      const delegateHandler = handlers.delegateSubtask;
      mcpServer.registerTool(
        PLANNER_MCP_TOOLS.DELEGATE_SUBTASK,
        {
          title: 'Delegate Subtask',
          description:
            'Delegate an isolated single-specialist subtask without multi-node plan approval.',
          inputSchema: DelegateSubtaskInputSchema,
          outputSchema: DelegateSubtaskOutputSchema,
        },
        (args) => runPlannerToolCall(session, () => delegateHandler(args, session)),
      );
    }
  }

  if (
    session.mcpSessionRole === 'executor' &&
    session.subtaskId !== null &&
    plannerToolHandlers?.reportSubtaskImpediment !== undefined
  ) {
    const read = plannerToolHandlers.readTaskRecord;
    if (read)
      mcpServer.registerTool(
        EXECUTOR_MCP_TOOLS.READ_TASK_RECORD,
        {
          title: 'Read Task Record',
          description:
            'List the current task references or read one original message by messageId. Attachments are listed by name. Set includeVerification to read the redacted verification log of your previous attempt.',
          inputSchema: ReadTaskRecordInputSchema,
          outputSchema: ReadTaskRecordOutputSchema,
        },
        (args) => runPlannerToolCall(session, () => read(args, session)),
      );
    const reportHandler = plannerToolHandlers.reportSubtaskImpediment;
    mcpServer.registerTool(
      EXECUTOR_MCP_TOOLS.REPORT_SUBTASK_IMPEDIMENT,
      {
        title: 'Report Subtask Impediment',
        description:
          'Escalate an unresolvable blocker or missing requirement to the Planner / Inbox and pause this subtask.',
        inputSchema: ReportSubtaskImpedimentInputSchema,
        outputSchema: ReportSubtaskImpedimentOutputSchema,
      },
      (args) => runPlannerToolCall(session, () => reportHandler(args, session)),
    );
  }

  if (isReadonlyFileToolEligible(session.trustContext) && plannerToolHandlers !== undefined) {
    const readFileHandler = plannerToolHandlers.readReviewFile;
    if (readFileHandler !== undefined) {
      mcpServer.registerTool(
        READONLY_MCP_TOOLS.READ_REVIEW_FILE,
        {
          title: 'Read Review File',
          description:
            'Read a workspace-relative text file by line range (max 300 lines per call) with secret redaction, containment checks, and TOCTOU changeDigest verification during independent reviews.',
          inputSchema: ReadReviewFileInputSchema,
          outputSchema: ReadReviewFileOutputSchema,
        },
        (args) => runPlannerToolCall(session, () => readFileHandler(args, session)),
      );
    }
    const searchHandler = plannerToolHandlers.searchWorkspaceReadonly;
    if (searchHandler !== undefined) {
      mcpServer.registerTool(
        READONLY_MCP_TOOLS.SEARCH_WORKSPACE_READONLY,
        {
          title: 'Search Workspace Read-Only',
          description:
            'Literal text search inside the bound workspace (skips sensitive files, node_modules, dist, .git, and protected verification assets).',
          inputSchema: SearchWorkspaceReadonlyInputSchema,
          outputSchema: SearchWorkspaceReadonlyOutputSchema,
        },
        (args) => runPlannerToolCall(session, () => searchHandler(args, session)),
      );
    }
  }

  return mcpServer;
}
