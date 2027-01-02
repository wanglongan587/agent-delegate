import { z } from 'zod/v4';
import { EphemeralAgentSpecSchema } from '../domain/agents.js';
import {
  AdapterIdSchema,
  ExecutionPlanStatusSchema,
  IsolationModeSchema,
  ReviewSubtaskVerdictSchema,
  RosterAvailabilityStatusSchema,
  SubtaskStatusSchema,
} from '../domain/enums.js';
import {
  EntityIdSchema,
  IsoDateTimeSchema,
  NonEmptyStringSchema,
  NonNegativeSafeIntSchema,
  PositiveSafeIntSchema,
  RepoRelativeAllowPathSchema,
  SafeIntSchema,
} from '../domain/primitives.js';
import { DriverCapabilitiesSchema } from '../drivers/capabilities.js';
import { validateSubtaskDag } from './dag-validation.js';

/**
 * Authoritative 7 Planner-only MCP Tool Names (strictly hidden from executor and group_member tokens).
 */
export const PLANNER_MCP_TOOLS = {
  LIST_ROSTER_AGENTS: 'list_roster_agents',
  PROPOSE_PLAN: 'propose_plan',
  UPDATE_PLAN_DAG: 'update_plan_dag',
  INSPECT_SUBTASK: 'inspect_subtask',
  REVIEW_SUBTASK: 'review_subtask',
  SUBMIT_FINAL_DELIVERY: 'submit_final_delivery',
  DELEGATE_SUBTASK: 'delegate_subtask',
} as const;

export const PLANNER_MCP_TOOL_NAMES = [
  PLANNER_MCP_TOOLS.LIST_ROSTER_AGENTS,
  PLANNER_MCP_TOOLS.PROPOSE_PLAN,
  PLANNER_MCP_TOOLS.UPDATE_PLAN_DAG,
  PLANNER_MCP_TOOLS.INSPECT_SUBTASK,
  PLANNER_MCP_TOOLS.REVIEW_SUBTASK,
  PLANNER_MCP_TOOLS.SUBMIT_FINAL_DELIVERY,
  PLANNER_MCP_TOOLS.DELEGATE_SUBTASK,
] as const;

export const PlannerMcpToolNameSchema = z.enum(PLANNER_MCP_TOOL_NAMES);
export type PlannerMcpToolName = z.infer<typeof PlannerMcpToolNameSchema>;

// 1. list_roster_agents
export const ListRosterAgentsInputSchema = z.object({
  includeUnavailable: z.boolean().optional().default(false),
});
export type ListRosterAgentsInput = z.infer<typeof ListRosterAgentsInputSchema>;

export const RosterAgentPlannerSummarySchema = z.object({
  id: EntityIdSchema,
  displayName: NonEmptyStringSchema,
  specialtySummary: z.string(),
  adapterId: AdapterIdSchema,
  model: NonEmptyStringSchema.nullable(),
  skillNames: z.array(NonEmptyStringSchema),
  capabilities: DriverCapabilitiesSchema,
  availability: RosterAvailabilityStatusSchema,
  activeRuns: NonNegativeSafeIntSchema,
  maxParallel: PositiveSafeIntSchema.nullable(),
  quotaSummary: z
    .object({
      usedPercent: z
        .number()
        .min(0)
        .max(100)
        .refine((n) => Number.isFinite(n), { message: 'usedPercent must be a finite number.' }),
      resetsAt: IsoDateTimeSchema.nullable(),
      windowMinutes: PositiveSafeIntSchema.nullable(),
    })
    .nullable(),
  unavailableReason: z.string().nullable(),
});
export type RosterAgentPlannerSummary = z.infer<typeof RosterAgentPlannerSummarySchema>;

export const ListRosterAgentsOutputSchema = z.object({
  agents: z.array(RosterAgentPlannerSummarySchema),
  activeTotalRuns: NonNegativeSafeIntSchema,
  globalMaxParallel: PositiveSafeIntSchema,
});
export type ListRosterAgentsOutput = z.infer<typeof ListRosterAgentsOutputSchema>;

// 2. propose_plan
export const ProposedSubtaskSpecSchema = z
  .object({
    id: EntityIdSchema,
    title: NonEmptyStringSchema,
    prompt: NonEmptyStringSchema,
    dependsOn: z.array(EntityIdSchema).default([]),
    assigneeRosterId: EntityIdSchema.nullable().optional(),
    ephemeralSpec: EphemeralAgentSpecSchema.nullable().optional(),
    allowPaths: z.array(RepoRelativeAllowPathSchema).default([]),
    readonlyPaths: z.array(RepoRelativeAllowPathSchema).default([]).optional(),
    clauseIds: z.array(EntityIdSchema).default([]).optional(),
    verifyCommand: NonEmptyStringSchema.nullable().optional(),
    optional: z.boolean().optional().default(false),
  })
  .superRefine((st, ctx) => {
    const hasRoster = Boolean(st.assigneeRosterId);
    const hasEphemeral = Boolean(st.ephemeralSpec);
    if (hasRoster === hasEphemeral) {
      ctx.addIssue({
        code: 'custom',
        path: ['assigneeRosterId'],
        message: `Subtask "${st.id}" must specify exactly one of assigneeRosterId or ephemeralSpec.`,
      });
    }
    if (st.dependsOn.includes(st.id)) {
      ctx.addIssue({
        code: 'custom',
        path: ['dependsOn'],
        message: `Subtask "${st.id}" cannot depend on itself.`,
      });
    }
    if (new Set(st.dependsOn).size !== st.dependsOn.length) {
      ctx.addIssue({
        code: 'custom',
        path: ['dependsOn'],
        message: `Subtask "${st.id}" has duplicate entries in dependsOn.`,
      });
    }
  });
export type ProposedSubtaskSpec = z.infer<typeof ProposedSubtaskSpecSchema>;

export const ProposePlanInputSchema = z
  .object({
    title: NonEmptyStringSchema,
    summary: NonEmptyStringSchema,
    subtasks: z.array(ProposedSubtaskSpecSchema).min(1),
  })
  .superRefine((plan, ctx) => {
    const dagResult = validateSubtaskDag(plan.subtasks, { allowExternalDeps: false });
    if (!dagResult.ok) {
      ctx.addIssue({
        code: 'custom',
        path: ['subtasks'],
        message: dagResult.message,
      });
    }
  });
export type ProposePlanInput = z.infer<typeof ProposePlanInputSchema>;

export const ProposePlanOutputSchema = z.object({
  planId: EntityIdSchema,
  status: z.literal('awaiting_approval'),
  subtaskCount: PositiveSafeIntSchema,
  topologicalOrder: z.array(EntityIdSchema),
  turnDirective: z.literal('end_turn_and_await_wakeup'),
});
export type ProposePlanOutput = z.infer<typeof ProposePlanOutputSchema>;

// 3. update_plan_dag
export const SubtaskDagPatchSchema = z
  .object({
    id: EntityIdSchema,
    title: NonEmptyStringSchema.optional(),
    prompt: NonEmptyStringSchema.optional(),
    dependsOn: z.array(EntityIdSchema).optional(),
    assigneeRosterId: EntityIdSchema.nullable().optional(),
    ephemeralSpec: EphemeralAgentSpecSchema.nullable().optional(),
    allowPaths: z.array(RepoRelativeAllowPathSchema).optional(),
    readonlyPaths: z.array(RepoRelativeAllowPathSchema).optional(),
    clauseIds: z.array(EntityIdSchema).optional(),
    verifyCommand: NonEmptyStringSchema.nullable().optional(),
    optional: z.boolean().optional(),
  })
  .superRefine((patch, ctx) => {
    const hasFieldChange =
      patch.title !== undefined ||
      patch.prompt !== undefined ||
      patch.dependsOn !== undefined ||
      patch.assigneeRosterId !== undefined ||
      patch.ephemeralSpec !== undefined ||
      patch.allowPaths !== undefined ||
      patch.readonlyPaths !== undefined ||
      patch.clauseIds !== undefined ||
      patch.verifyCommand !== undefined ||
      patch.optional !== undefined;
    if (!hasFieldChange) {
      ctx.addIssue({
        code: 'custom',
        message: `Update patch for subtask "${patch.id}" must modify at least one field.`,
      });
    }
    if (patch.assigneeRosterId != null && patch.ephemeralSpec != null) {
      ctx.addIssue({
        code: 'custom',
        path: ['assigneeRosterId'],
        message: `Subtask "${patch.id}" cannot set both assigneeRosterId and ephemeralSpec.`,
      });
    }
    if (patch.assigneeRosterId === null && !patch.ephemeralSpec) {
      ctx.addIssue({
        code: 'custom',
        path: ['ephemeralSpec'],
        message: `Clearing assigneeRosterId on "${patch.id}" requires providing ephemeralSpec.`,
      });
    }
    if (patch.ephemeralSpec === null && !patch.assigneeRosterId) {
      ctx.addIssue({
        code: 'custom',
        path: ['assigneeRosterId'],
        message: `Clearing ephemeralSpec on "${patch.id}" requires providing assigneeRosterId.`,
      });
    }
    if (patch.dependsOn !== undefined) {
      if (patch.dependsOn.includes(patch.id)) {
        ctx.addIssue({
          code: 'custom',
          path: ['dependsOn'],
          message: `Subtask "${patch.id}" cannot depend on itself.`,
        });
      }
      if (new Set(patch.dependsOn).size !== patch.dependsOn.length) {
        ctx.addIssue({
          code: 'custom',
          path: ['dependsOn'],
          message: `Subtask "${patch.id}" has duplicate entries in dependsOn.`,
        });
      }
    }
  });
export type SubtaskDagPatch = z.infer<typeof SubtaskDagPatchSchema>;

export const UpdatePlanDagInputSchema = z
  .object({
    add: z.array(ProposedSubtaskSpecSchema).optional().default([]),
    update: z.array(SubtaskDagPatchSchema).optional().default([]),
    cancel: z.array(EntityIdSchema).optional().default([]),
    reason: NonEmptyStringSchema,
  })
  .superRefine((input, ctx) => {
    if (input.add.length === 0 && input.update.length === 0 && input.cancel.length === 0) {
      ctx.addIssue({
        code: 'custom',
        message: 'update_plan_dag requires at least one entry in add, update, or cancel.',
      });
      return;
    }

    const seenTargets = new Set<string>();
    for (const a of input.add) {
      if (seenTargets.has(a.id)) {
        ctx.addIssue({
          code: 'custom',
          path: ['add'],
          message: `Duplicate target subtask ID "${a.id}" in patch.`,
        });
      }
      seenTargets.add(a.id);
    }
    for (const u of input.update) {
      if (seenTargets.has(u.id)) {
        ctx.addIssue({
          code: 'custom',
          path: ['update'],
          message: `Subtask ID "${u.id}" appears multiple times across add/update/cancel.`,
        });
      }
      seenTargets.add(u.id);
    }
    for (const cId of input.cancel) {
      if (seenTargets.has(cId)) {
        ctx.addIssue({
          code: 'custom',
          path: ['cancel'],
          message: `Subtask ID "${cId}" appears multiple times across add/update/cancel.`,
        });
      }
      seenTargets.add(cId);
    }

    const cancelSet = new Set(input.cancel);
    const patchNodes = [
      ...input.add.map((a) => ({ id: a.id, dependsOn: a.dependsOn })),
      ...input.update
        .filter((u): u is SubtaskDagPatch & { dependsOn: string[] } => u.dependsOn !== undefined)
        .map((u) => ({ id: u.id, dependsOn: u.dependsOn })),
    ];

    for (const node of patchNodes) {
      for (const depId of node.dependsOn) {
        if (cancelSet.has(depId)) {
          ctx.addIssue({
            code: 'custom',
            path: ['dependsOn'],
            message: `Subtask "${node.id}" cannot depend on subtask "${depId}" which is being cancelled in the same patch.`,
          });
        }
      }
    }

    const staticCheck = validateSubtaskDag(patchNodes, { allowExternalDeps: true });
    if (!staticCheck.ok) {
      ctx.addIssue({
        code: 'custom',
        message: staticCheck.message,
      });
    }
  });
export type UpdatePlanDagInput = z.infer<typeof UpdatePlanDagInputSchema>;

export const UpdatePlanDagOutputSchema = z.object({
  planId: EntityIdSchema,
  status: ExecutionPlanStatusSchema,
  addedIds: z.array(EntityIdSchema),
  updatedIds: z.array(EntityIdSchema),
  cancelledIds: z.array(EntityIdSchema),
  topologicalOrder: z.array(EntityIdSchema),
  turnDirective: z.literal('end_turn_and_await_wakeup'),
});
export type UpdatePlanDagOutput = z.infer<typeof UpdatePlanDagOutputSchema>;

// 4. inspect_subtask
export const InspectSubtaskInputSchema = z.object({
  subtaskId: EntityIdSchema,
  includeDiff: z.boolean().optional().default(true),
  logTailLines: z.number().int().safe().min(0).max(2000).optional().default(100),
  logOffsetLines: z.number().int().safe().min(0).optional(),
});
export type InspectSubtaskInput = z.infer<typeof InspectSubtaskInputSchema>;

export const SubtaskAssigneeSummarySchema = z.discriminatedUnion('kind', [
  z.object({
    kind: z.literal('roster'),
    rosterAgentId: EntityIdSchema,
    displayName: NonEmptyStringSchema,
    adapterId: AdapterIdSchema,
  }),
  z.object({
    kind: z.literal('ephemeral'),
    spec: EphemeralAgentSpecSchema,
  }),
]);
export type SubtaskAssigneeSummary = z.infer<typeof SubtaskAssigneeSummarySchema>;

export const InspectSubtaskOutputSchema = z.object({
  subtaskId: EntityIdSchema,
  planId: EntityIdSchema,
  title: NonEmptyStringSchema,
  status: SubtaskStatusSchema,
  assignee: SubtaskAssigneeSummarySchema,
  allowPaths: z.array(RepoRelativeAllowPathSchema),
  attemptCount: NonNegativeSafeIntSchema,
  summary: z.string().nullable(),
  verifyCommand: NonEmptyStringSchema.nullable(),
  verifyExitCode: SafeIntSchema.nullable(),
  verifyOutputTail: z.string().nullable(),
  changedPaths: z.array(NonEmptyStringSchema),
  outOfScopePaths: z.array(NonEmptyStringSchema),
  gitDiff: z.string().nullable(),
  diffTruncated: z.boolean(),
  logTail: z.array(z.string()),
  logPath: NonEmptyStringSchema.nullable().optional(),
  logTotalLines: NonNegativeSafeIntSchema.optional(),
  logHasMore: z.boolean().optional(),
});
export type InspectSubtaskOutput = z.infer<typeof InspectSubtaskOutputSchema>;

// 5. review_subtask
export const ReassignTargetSchema = z
  .object({
    assigneeRosterId: EntityIdSchema.nullable().optional(),
    ephemeralSpec: EphemeralAgentSpecSchema.nullable().optional(),
    keepChanges: z.boolean().optional().default(false),
  })
  .superRefine((target, ctx) => {
    if (Boolean(target.assigneeRosterId) === Boolean(target.ephemeralSpec)) {
      ctx.addIssue({
        code: 'custom',
        path: ['assigneeRosterId'],
        message: 'reassignTo must specify exactly one of assigneeRosterId or ephemeralSpec.',
      });
    }
  });
export type ReassignTarget = z.infer<typeof ReassignTargetSchema>;

export const ReviewSubtaskInputSchema = z
  .object({
    subtaskId: EntityIdSchema,
    verdict: ReviewSubtaskVerdictSchema,
    feedback: z.string().optional(),
    reassignTo: ReassignTargetSchema.optional(),
  })
  .superRefine((input, ctx) => {
    const hasFeedback = input.feedback !== undefined && input.feedback.trim().length > 0;
    if (input.verdict === 'accept_and_merge') {
      if (input.reassignTo !== undefined) {
        ctx.addIssue({
          code: 'custom',
          path: ['reassignTo'],
          message: 'reassignTo must not be provided when verdict is "accept_and_merge".',
        });
      }
    } else if (input.verdict === 'request_changes') {
      if (!hasFeedback) {
        ctx.addIssue({
          code: 'custom',
          path: ['feedback'],
          message: 'Non-empty feedback is required when verdict is "request_changes".',
        });
      }
      if (input.reassignTo !== undefined) {
        ctx.addIssue({
          code: 'custom',
          path: ['reassignTo'],
          message: 'reassignTo must not be provided when verdict is "request_changes".',
        });
      }
    } else if (input.verdict === 'reassign') {
      if (input.reassignTo === undefined) {
        ctx.addIssue({
          code: 'custom',
          path: ['reassignTo'],
          message: 'reassignTo is required when verdict is "reassign".',
        });
      }
      if (!hasFeedback) {
        ctx.addIssue({
          code: 'custom',
          path: ['feedback'],
          message: 'Non-empty feedback/instructions are required when verdict is "reassign".',
        });
      }
    }
  });
export type ReviewSubtaskInput = z.infer<typeof ReviewSubtaskInputSchema>;

export const REVIEW_SUBTASK_OUTCOMES = [
  'merged',
  'allow_paths_violation',
  'merge_conflict',
  'scheduled_changes',
  'scheduled_reassign',
] as const;
export const ReviewSubtaskOutcomeSchema = z.enum(REVIEW_SUBTASK_OUTCOMES);
export type ReviewSubtaskOutcome = z.infer<typeof ReviewSubtaskOutcomeSchema>;

const REVIEW_OUTCOME_BRANCH_KEYS = [
  'mergedCommit',
  'worktreeCleaned',
  'outOfScopePaths',
  'message',
  'conflictFiles',
  'conflictDetails',
  'keepChanges',
  'turnDirective',
] as const;

/**
 * MCP-compatible object-rooted output schema for `review_subtask`, strictly validating
 * branch-specific fields for all 5 outcomes while exposing `{ type: "object", properties: ... }`.
 */
export const ReviewSubtaskOutputSchema = z
  .object({
    outcome: ReviewSubtaskOutcomeSchema,
    subtaskId: EntityIdSchema,
    subtaskStatus: z.enum(['merged', 'merge_conflict', 'changes_requested']),
    mergedCommit: NonEmptyStringSchema.optional(),
    worktreeCleaned: z.boolean().optional(),
    outOfScopePaths: z.array(NonEmptyStringSchema).min(1).optional(),
    message: NonEmptyStringSchema.optional(),
    conflictFiles: z.array(NonEmptyStringSchema).min(1).optional(),
    conflictDetails: z.string().optional(),
    keepChanges: z.boolean().optional(),
    turnDirective: z.literal('end_turn_and_await_wakeup').optional(),
  })
  .superRefine((out, ctx) => {
    const forbidExtraBranchFields = (allowed: readonly string[]) => {
      for (const key of REVIEW_OUTCOME_BRANCH_KEYS) {
        if (!allowed.includes(key) && out[key] !== undefined) {
          ctx.addIssue({
            code: 'custom',
            path: [key],
            message: `${key} must not be set when outcome is "${out.outcome}".`,
          });
        }
      }
    };

    switch (out.outcome) {
      case 'merged':
        if (out.subtaskStatus !== 'merged') {
          ctx.addIssue({
            code: 'custom',
            path: ['subtaskStatus'],
            message: 'subtaskStatus must be "merged" when outcome is "merged".',
          });
        }
        if (out.mergedCommit === undefined) {
          ctx.addIssue({
            code: 'custom',
            path: ['mergedCommit'],
            message: 'mergedCommit is required when outcome is "merged".',
          });
        }
        if (out.worktreeCleaned === undefined) {
          ctx.addIssue({
            code: 'custom',
            path: ['worktreeCleaned'],
            message: 'worktreeCleaned is required when outcome is "merged".',
          });
        }
        forbidExtraBranchFields(['mergedCommit', 'worktreeCleaned']);
        break;
      case 'allow_paths_violation':
        if (out.subtaskStatus !== 'merge_conflict') {
          ctx.addIssue({
            code: 'custom',
            path: ['subtaskStatus'],
            message:
              'subtaskStatus must be "merge_conflict" when outcome is "allow_paths_violation".',
          });
        }
        if (out.outOfScopePaths === undefined) {
          ctx.addIssue({
            code: 'custom',
            path: ['outOfScopePaths'],
            message: 'outOfScopePaths is required when outcome is "allow_paths_violation".',
          });
        }
        if (out.message === undefined) {
          ctx.addIssue({
            code: 'custom',
            path: ['message'],
            message: 'message is required when outcome is "allow_paths_violation".',
          });
        }
        forbidExtraBranchFields(['outOfScopePaths', 'message']);
        break;
      case 'merge_conflict':
        if (out.subtaskStatus !== 'merge_conflict') {
          ctx.addIssue({
            code: 'custom',
            path: ['subtaskStatus'],
            message: 'subtaskStatus must be "merge_conflict" when outcome is "merge_conflict".',
          });
        }
        if (out.conflictFiles === undefined) {
          ctx.addIssue({
            code: 'custom',
            path: ['conflictFiles'],
            message: 'conflictFiles is required when outcome is "merge_conflict".',
          });
        }
        if (out.conflictDetails === undefined) {
          ctx.addIssue({
            code: 'custom',
            path: ['conflictDetails'],
            message: 'conflictDetails is required when outcome is "merge_conflict".',
          });
        }
        forbidExtraBranchFields(['conflictFiles', 'conflictDetails']);
        break;
      case 'scheduled_changes':
        if (out.subtaskStatus !== 'changes_requested') {
          ctx.addIssue({
            code: 'custom',
            path: ['subtaskStatus'],
            message:
              'subtaskStatus must be "changes_requested" when outcome is "scheduled_changes".',
          });
        }
        if (out.turnDirective !== 'end_turn_and_await_wakeup') {
          ctx.addIssue({
            code: 'custom',
            path: ['turnDirective'],
            message: 'turnDirective is required when outcome is "scheduled_changes".',
          });
        }
        forbidExtraBranchFields(['turnDirective']);
        break;
      case 'scheduled_reassign':
        if (out.subtaskStatus !== 'changes_requested') {
          ctx.addIssue({
            code: 'custom',
            path: ['subtaskStatus'],
            message:
              'subtaskStatus must be "changes_requested" when outcome is "scheduled_reassign".',
          });
        }
        if (out.keepChanges === undefined) {
          ctx.addIssue({
            code: 'custom',
            path: ['keepChanges'],
            message: 'keepChanges is required when outcome is "scheduled_reassign".',
          });
        }
        if (out.turnDirective !== 'end_turn_and_await_wakeup') {
          ctx.addIssue({
            code: 'custom',
            path: ['turnDirective'],
            message: 'turnDirective is required when outcome is "scheduled_reassign".',
          });
        }
        forbidExtraBranchFields(['keepChanges', 'turnDirective']);
        break;
    }
  });
export type ReviewSubtaskOutput = z.infer<typeof ReviewSubtaskOutputSchema>;

export type ReviewSubtaskOutputVariant =
  | {
      outcome: 'merged';
      subtaskId: string;
      subtaskStatus: 'merged';
      mergedCommit: string;
      worktreeCleaned: boolean;
    }
  | {
      outcome: 'allow_paths_violation';
      subtaskId: string;
      subtaskStatus: 'merge_conflict';
      outOfScopePaths: string[];
      message: string;
    }
  | {
      outcome: 'merge_conflict';
      subtaskId: string;
      subtaskStatus: 'merge_conflict';
      conflictFiles: string[];
      conflictDetails: string;
    }
  | {
      outcome: 'scheduled_changes';
      subtaskId: string;
      subtaskStatus: 'changes_requested';
      turnDirective: 'end_turn_and_await_wakeup';
    }
  | {
      outcome: 'scheduled_reassign';
      subtaskId: string;
      subtaskStatus: 'changes_requested';
      keepChanges: boolean;
      turnDirective: 'end_turn_and_await_wakeup';
    };

// 6. submit_final_delivery
export const SubmitFinalDeliveryInputSchema = z.object({
  memoryCandidates: z
    .array(
      z.strictObject({
        messageId: PositiveSafeIntSchema,
        content: z.string().trim().min(3).max(320),
        scope: z.enum(['workspace', 'global']),
      }),
    )
    .max(8)
    .optional(),
  summary: NonEmptyStringSchema,
  verificationNotes: NonEmptyStringSchema,
  integrationVerifyCommand: NonEmptyStringSchema.optional(),
});
export type SubmitFinalDeliveryInput = z.infer<typeof SubmitFinalDeliveryInputSchema>;

export const SubmitFinalDeliveryOutputSchema = z.object({
  planId: EntityIdSchema,
  status: z.literal('ready_to_merge'),
  integrationBranch: NonEmptyStringSchema,
  targetBranch: NonEmptyStringSchema,
  mergedSubtaskIds: z.array(EntityIdSchema),
  totalChangedFiles: NonNegativeSafeIntSchema,
  turnDirective: z.literal('delivery_submitted'),
});
export type SubmitFinalDeliveryOutput = z.infer<typeof SubmitFinalDeliveryOutputSchema>;

// 7. delegate_subtask
export const DelegateSubtaskInputSchema = z.object({
  title: NonEmptyStringSchema,
  prompt: NonEmptyStringSchema,
  assigneeRosterId: EntityIdSchema,
  allowPaths: z.array(RepoRelativeAllowPathSchema).default([]),
  isolationPreference: IsolationModeSchema.default('worktree'),
  verifyCommand: NonEmptyStringSchema.optional(),
  parentContextSummary: z.string().max(4000).optional(),
});
export type DelegateSubtaskInput = z.infer<typeof DelegateSubtaskInputSchema>;

export const DelegateSubtaskOutputSchema = z.object({
  delegationId: EntityIdSchema,
  subtaskId: EntityIdSchema,
  status: SubtaskStatusSchema,
  assigneeRosterId: EntityIdSchema,
  isolationUsed: IsolationModeSchema,
  summary: NonEmptyStringSchema,
  worktreePath: NonEmptyStringSchema.nullable().optional(),
});
export type DelegateSubtaskOutput = z.infer<typeof DelegateSubtaskOutputSchema>;
