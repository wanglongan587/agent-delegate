import {
  type AdapterId,
  type ClauseTraceMatrix,
  EntityIdSchema,
  type EphemeralAgentSpec,
  type ExecutionPlan,
  ExecutionPlanSchema,
  type ExecutionPlanStatus,
  NonEmptyStringSchema,
  type Subtask,
  type SubtaskRun,
  SubtaskRunSchema,
  type SubtaskRunStatus,
  SubtaskSchema,
  type SubtaskStatus,
  type TurnFailureReason,
  type VerificationEvidenceBundle,
  type WorktreeBaselineMode,
} from '@agent-delegate/contracts';
import {
  expectInt,
  expectNullableInt,
  expectNullableString,
  expectString,
  fromSqliteBool,
  parseJsonColumn,
  type SqliteStoreLike,
  toSqliteBool,
} from '../row-normalizer.js';

export interface CreateExecutionPlanInput {
  id: string;
  workspaceId: string;
  plannerChannelId: string;
  requirementCardId?: string | null;
  plannerAgentId: string;
  title: string;
  summary: string;
  status?: ExecutionPlanStatus;
  targetBranch?: string | null;
  baseRef?: string | null;
  baselineMode?: WorktreeBaselineMode | null;
  dirtySnapshotCommit?: string | null;
  integrationBranch?: string | null;
  integrationWorktreePath?: string | null;
  deliverySummary?: string | null;
  verificationNotes?: string | null;
  verificationEvidence?: VerificationEvidenceBundle | null;
  clauseTraceMatrix?: ClauseTraceMatrix | null;
  prUrl?: string | null;
  prNumber?: number | null;
  previousPlanId?: string | null;
  approvedAt?: string | null;
  mergedAt?: string | null;
  createdAt?: string;
  updatedAt?: string;
}

export interface UpdateExecutionPlanInput {
  requirementCardId?: string | null;
  title?: string;
  summary?: string;
  status?: ExecutionPlanStatus;
  targetBranch?: string | null;
  baseRef?: string | null;
  baselineMode?: WorktreeBaselineMode | null;
  dirtySnapshotCommit?: string | null;
  integrationBranch?: string | null;
  integrationWorktreePath?: string | null;
  deliverySummary?: string | null;
  verificationNotes?: string | null;
  verificationEvidence?: VerificationEvidenceBundle | null;
  clauseTraceMatrix?: ClauseTraceMatrix | null;
  prUrl?: string | null;
  prNumber?: number | null;
  previousPlanId?: string | null;
  approvedAt?: string | null;
  mergedAt?: string | null;
  updatedAt?: string;
}

const SELECT_EXECUTION_PLAN_COLUMNS = `
  id, workspace_id, planner_channel_id, requirement_card_id, planner_agent_id,
  title, summary, status, target_branch, base_ref, baseline_mode,
  dirty_snapshot_commit, integration_branch, integration_worktree_path,
  delivery_summary, verification_notes, verification_evidence_json, clause_trace_json,
  pr_url, pr_number, previous_plan_id, approved_at, merged_at, created_at, updated_at
`;

function mapExecutionPlanRow(row: Record<string, unknown>): ExecutionPlan {
  return ExecutionPlanSchema.parse({
    id: expectString(row['id'], 'id'),
    workspaceId: expectString(row['workspace_id'], 'workspace_id'),
    plannerChannelId: expectString(row['planner_channel_id'], 'planner_channel_id'),
    requirementCardId: expectNullableString(row['requirement_card_id'], 'requirement_card_id'),
    plannerAgentId: expectString(row['planner_agent_id'], 'planner_agent_id'),
    title: expectString(row['title'], 'title'),
    summary: expectString(row['summary'], 'summary'),
    status: expectString(row['status'], 'status'),
    targetBranch: expectNullableString(row['target_branch'], 'target_branch'),
    baseRef: expectNullableString(row['base_ref'], 'base_ref'),
    baselineMode: expectNullableString(row['baseline_mode'], 'baseline_mode'),
    dirtySnapshotCommit: expectNullableString(
      row['dirty_snapshot_commit'],
      'dirty_snapshot_commit',
    ),
    integrationBranch: expectNullableString(row['integration_branch'], 'integration_branch'),
    integrationWorktreePath: expectNullableString(
      row['integration_worktree_path'],
      'integration_worktree_path',
    ),
    deliverySummary: expectNullableString(row['delivery_summary'], 'delivery_summary'),
    verificationNotes: expectNullableString(row['verification_notes'], 'verification_notes'),
    verificationEvidence:
      row['verification_evidence_json'] == null
        ? null
        : parseJsonColumn<unknown>(row['verification_evidence_json'], 'verification_evidence_json'),
    clauseTraceMatrix:
      row['clause_trace_json'] == null
        ? null
        : parseJsonColumn<unknown>(row['clause_trace_json'], 'clause_trace_json'),
    prUrl: expectNullableString(row['pr_url'], 'pr_url'),
    prNumber: expectNullableInt(row['pr_number'], 'pr_number'),
    previousPlanId: expectNullableString(row['previous_plan_id'], 'previous_plan_id'),
    approvedAt: expectNullableString(row['approved_at'], 'approved_at'),
    mergedAt: expectNullableString(row['merged_at'], 'merged_at'),
    createdAt: expectString(row['created_at'], 'created_at'),
    updatedAt: expectString(row['updated_at'], 'updated_at'),
  });
}

export class ExecutionPlansRepository {
  constructor(private readonly store: SqliteStoreLike) {}

  create(input: CreateExecutionPlanInput): ExecutionPlan {
    const now = new Date().toISOString();
    const parsed = ExecutionPlanSchema.parse({
      id: input.id,
      workspaceId: input.workspaceId,
      plannerChannelId: input.plannerChannelId,
      requirementCardId: input.requirementCardId ?? null,
      plannerAgentId: input.plannerAgentId,
      title: input.title,
      summary: input.summary,
      status: input.status ?? 'draft',
      targetBranch: input.targetBranch ?? null,
      baseRef: input.baseRef ?? null,
      baselineMode: input.baselineMode ?? null,
      dirtySnapshotCommit: input.dirtySnapshotCommit ?? null,
      integrationBranch: input.integrationBranch ?? null,
      integrationWorktreePath: input.integrationWorktreePath ?? null,
      deliverySummary: input.deliverySummary ?? null,
      verificationNotes: input.verificationNotes ?? null,
      verificationEvidence: input.verificationEvidence ?? null,
      clauseTraceMatrix: input.clauseTraceMatrix ?? null,
      prUrl: input.prUrl ?? null,
      prNumber: input.prNumber ?? null,
      previousPlanId: input.previousPlanId ?? null,
      approvedAt: input.approvedAt ?? null,
      mergedAt: input.mergedAt ?? null,
      createdAt: input.createdAt ?? now,
      updatedAt: input.updatedAt ?? input.createdAt ?? now,
    });

    this.store.run(
      `INSERT INTO execution_plans (
        id, workspace_id, planner_channel_id, requirement_card_id, planner_agent_id,
        title, summary, status, target_branch, base_ref, baseline_mode,
        dirty_snapshot_commit, integration_branch, integration_worktree_path,
        delivery_summary, verification_notes, verification_evidence_json, clause_trace_json,
        pr_url, pr_number, previous_plan_id, approved_at, merged_at, created_at, updated_at
      ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      parsed.id,
      parsed.workspaceId,
      parsed.plannerChannelId,
      parsed.requirementCardId,
      parsed.plannerAgentId,
      parsed.title,
      parsed.summary,
      parsed.status,
      parsed.targetBranch,
      parsed.baseRef,
      parsed.baselineMode,
      parsed.dirtySnapshotCommit,
      parsed.integrationBranch,
      parsed.integrationWorktreePath,
      parsed.deliverySummary,
      parsed.verificationNotes,
      parsed.verificationEvidence ? JSON.stringify(parsed.verificationEvidence) : null,
      parsed.clauseTraceMatrix ? JSON.stringify(parsed.clauseTraceMatrix) : null,
      parsed.prUrl ?? null,
      parsed.prNumber ?? null,
      parsed.previousPlanId ?? null,
      parsed.approvedAt,
      parsed.mergedAt,
      parsed.createdAt,
      parsed.updatedAt,
    );
    return parsed;
  }

  findById(id: string): ExecutionPlan | null {
    const validId = EntityIdSchema.parse(id);
    const row = this.store.queryOne<Record<string, unknown>>(
      `SELECT ${SELECT_EXECUTION_PLAN_COLUMNS} FROM execution_plans WHERE id = ?`,
      validId,
    );
    return row === null ? null : mapExecutionPlanRow(row);
  }

  listByWorkspace(workspaceId: string): ExecutionPlan[] {
    const validWsId = EntityIdSchema.parse(workspaceId);
    const rows = this.store.queryAll<Record<string, unknown>>(
      `SELECT ${SELECT_EXECUTION_PLAN_COLUMNS}
       FROM execution_plans
       WHERE workspace_id = ?
       ORDER BY created_at ASC, id ASC`,
      validWsId,
    );
    return rows.map(mapExecutionPlanRow);
  }

  listAll(): ExecutionPlan[] {
    const rows = this.store.queryAll<Record<string, unknown>>(
      `SELECT ${SELECT_EXECUTION_PLAN_COLUMNS}
       FROM execution_plans
       ORDER BY created_at ASC, id ASC`,
    );
    return rows.map(mapExecutionPlanRow);
  }

  listByChannel(plannerChannelId: string): ExecutionPlan[] {
    const validChannelId = EntityIdSchema.parse(plannerChannelId);
    const rows = this.store.queryAll<Record<string, unknown>>(
      `SELECT ${SELECT_EXECUTION_PLAN_COLUMNS}
       FROM execution_plans
       WHERE planner_channel_id = ?
       ORDER BY created_at ASC, id ASC`,
      validChannelId,
    );
    return rows.map(mapExecutionPlanRow);
  }

  update(id: string, patch: UpdateExecutionPlanInput): ExecutionPlan | null {
    const validId = EntityIdSchema.parse(id);
    return this.store.withTransaction(() => {
      const existing = this.findById(validId);
      if (existing === null) {
        return null;
      }
      const definedPatch = Object.fromEntries(
        Object.entries(patch).filter(([, v]) => v !== undefined),
      );
      const merged = ExecutionPlanSchema.parse({
        ...existing,
        ...definedPatch,
        updatedAt: patch.updatedAt ?? new Date().toISOString(),
      });

      this.store.run(
        `UPDATE execution_plans
         SET requirement_card_id = ?, title = ?, summary = ?, status = ?,
             target_branch = ?, base_ref = ?, baseline_mode = ?, dirty_snapshot_commit = ?,
             integration_branch = ?, integration_worktree_path = ?, delivery_summary = ?,
             verification_notes = ?, verification_evidence_json = ?, clause_trace_json = ?,
             pr_url = ?, pr_number = ?, previous_plan_id = ?, approved_at = ?, merged_at = ?, updated_at = ?
         WHERE id = ?`,
        merged.requirementCardId,
        merged.title,
        merged.summary,
        merged.status,
        merged.targetBranch,
        merged.baseRef,
        merged.baselineMode,
        merged.dirtySnapshotCommit,
        merged.integrationBranch,
        merged.integrationWorktreePath,
        merged.deliverySummary,
        merged.verificationNotes,
        merged.verificationEvidence ? JSON.stringify(merged.verificationEvidence) : null,
        merged.clauseTraceMatrix ? JSON.stringify(merged.clauseTraceMatrix) : null,
        merged.prUrl ?? null,
        merged.prNumber ?? null,
        merged.previousPlanId ?? null,
        merged.approvedAt,
        merged.mergedAt,
        merged.updatedAt,
        merged.id,
      );
      return merged;
    });
  }

  delete(id: string): boolean {
    const validId = EntityIdSchema.parse(id);
    const res = this.store.run('DELETE FROM execution_plans WHERE id = ?', validId);
    return res.changes > 0;
  }
}

export interface CreateSubtaskInput {
  id: string;
  planId: string;
  title: string;
  prompt: string;
  dependsOn?: string[];
  assigneeRosterId?: string | null;
  ephemeralSpec?: EphemeralAgentSpec | null;
  allowPaths?: string[];
  readonlyPaths?: string[];
  clauseIds?: string[];
  verifyCommand?: string | null;
  optional?: boolean;
  status?: SubtaskStatus;
  baseCommit?: string | null;
  subtaskBranch?: string | null;
  subtaskWorktreePath?: string | null;
  cliSessionId?: string | null;
  sandboxPath?: string | null;
  latestSummary?: string | null;
  latestReviewFeedback?: string | null;
  mergedCommit?: string | null;
  createdAt?: string;
  updatedAt?: string;
}

export interface UpdateSubtaskInput {
  title?: string;
  prompt?: string;
  dependsOn?: string[];
  assigneeRosterId?: string | null;
  ephemeralSpec?: EphemeralAgentSpec | null;
  allowPaths?: string[];
  readonlyPaths?: string[];
  clauseIds?: string[];
  verifyCommand?: string | null;
  optional?: boolean;
  status?: SubtaskStatus;
  baseCommit?: string | null;
  subtaskBranch?: string | null;
  subtaskWorktreePath?: string | null;
  cliSessionId?: string | null;
  sandboxPath?: string | null;
  latestSummary?: string | null;
  latestReviewFeedback?: string | null;
  mergedCommit?: string | null;
  updatedAt?: string;
}

const SELECT_SUBTASK_COLUMNS = `
  id, plan_id, title, prompt, depends_on_json, assignee_roster_id, ephemeral_spec_json,
  allow_paths_json, readonly_paths_json, clause_ids_json, verify_command, optional, status,
  base_commit, subtask_branch, subtask_worktree_path, cli_session_id, sandbox_path,
  latest_summary, latest_review_feedback, merged_commit, created_at, updated_at
`;

function mapSubtaskRow(row: Record<string, unknown>): Subtask {
  return SubtaskSchema.parse({
    id: expectString(row['id'], 'id'),
    planId: expectString(row['plan_id'], 'plan_id'),
    title: expectString(row['title'], 'title'),
    prompt: expectString(row['prompt'], 'prompt'),
    dependsOn: parseJsonColumn<unknown>(row['depends_on_json'], 'depends_on_json'),
    assigneeRosterId: expectNullableString(row['assignee_roster_id'], 'assignee_roster_id'),
    ephemeralSpec:
      row['ephemeral_spec_json'] === null
        ? null
        : parseJsonColumn<unknown>(row['ephemeral_spec_json'], 'ephemeral_spec_json'),
    allowPaths: parseJsonColumn<unknown>(row['allow_paths_json'], 'allow_paths_json'),
    readonlyPaths:
      row['readonly_paths_json'] == null
        ? []
        : parseJsonColumn<unknown>(row['readonly_paths_json'], 'readonly_paths_json'),
    clauseIds:
      row['clause_ids_json'] == null
        ? []
        : parseJsonColumn<unknown>(row['clause_ids_json'], 'clause_ids_json'),
    verifyCommand: expectNullableString(row['verify_command'], 'verify_command'),
    optional: fromSqliteBool(row['optional'], 'optional'),
    status: expectString(row['status'], 'status'),
    baseCommit: expectNullableString(row['base_commit'], 'base_commit'),
    subtaskBranch: expectNullableString(row['subtask_branch'], 'subtask_branch'),
    subtaskWorktreePath: expectNullableString(
      row['subtask_worktree_path'],
      'subtask_worktree_path',
    ),
    cliSessionId: expectNullableString(row['cli_session_id'], 'cli_session_id'),
    sandboxPath: expectNullableString(row['sandbox_path'], 'sandbox_path'),
    latestSummary: expectNullableString(row['latest_summary'], 'latest_summary'),
    latestReviewFeedback: expectNullableString(
      row['latest_review_feedback'],
      'latest_review_feedback',
    ),
    mergedCommit: expectNullableString(row['merged_commit'], 'merged_commit'),
    createdAt: expectString(row['created_at'], 'created_at'),
    updatedAt: expectString(row['updated_at'], 'updated_at'),
  });
}

export class SubtasksRepository {
  constructor(private readonly store: SqliteStoreLike) {}

  create(input: CreateSubtaskInput): Subtask {
    const now = new Date().toISOString();
    const parsed = SubtaskSchema.parse({
      id: input.id,
      planId: input.planId,
      title: input.title,
      prompt: input.prompt,
      dependsOn: input.dependsOn ?? [],
      assigneeRosterId: input.assigneeRosterId ?? null,
      ephemeralSpec: input.ephemeralSpec ?? null,
      allowPaths: input.allowPaths ?? [],
      readonlyPaths: input.readonlyPaths ?? [],
      clauseIds: input.clauseIds ?? [],
      verifyCommand: input.verifyCommand ?? null,
      optional: input.optional ?? false,
      status: input.status ?? 'pending',
      baseCommit: input.baseCommit ?? null,
      subtaskBranch: input.subtaskBranch ?? null,
      subtaskWorktreePath: input.subtaskWorktreePath ?? null,
      cliSessionId: input.cliSessionId ?? null,
      sandboxPath: input.sandboxPath ?? null,
      latestSummary: input.latestSummary ?? null,
      latestReviewFeedback: input.latestReviewFeedback ?? null,
      mergedCommit: input.mergedCommit ?? null,
      createdAt: input.createdAt ?? now,
      updatedAt: input.updatedAt ?? input.createdAt ?? now,
    });

    this.store.run(
      `INSERT INTO subtasks (
        id, plan_id, title, prompt, depends_on_json, assignee_roster_id, ephemeral_spec_json,
        allow_paths_json, readonly_paths_json, clause_ids_json, verify_command, optional, status,
        base_commit, subtask_branch, subtask_worktree_path, cli_session_id, sandbox_path,
        latest_summary, latest_review_feedback, merged_commit, created_at, updated_at
      ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      parsed.id,
      parsed.planId,
      parsed.title,
      parsed.prompt,
      JSON.stringify(parsed.dependsOn),
      parsed.assigneeRosterId,
      parsed.ephemeralSpec === null ? null : JSON.stringify(parsed.ephemeralSpec),
      JSON.stringify(parsed.allowPaths),
      JSON.stringify(parsed.readonlyPaths ?? []),
      JSON.stringify(parsed.clauseIds ?? []),
      parsed.verifyCommand,
      toSqliteBool(parsed.optional),
      parsed.status,
      parsed.baseCommit,
      parsed.subtaskBranch,
      parsed.subtaskWorktreePath,
      parsed.cliSessionId,
      parsed.sandboxPath,
      parsed.latestSummary,
      parsed.latestReviewFeedback,
      parsed.mergedCommit,
      parsed.createdAt,
      parsed.updatedAt,
    );
    return parsed;
  }

  findById(id: string): Subtask | null {
    const validId = EntityIdSchema.parse(id);
    const row = this.store.queryOne<Record<string, unknown>>(
      `SELECT ${SELECT_SUBTASK_COLUMNS} FROM subtasks WHERE id = ?`,
      validId,
    );
    return row === null ? null : mapSubtaskRow(row);
  }

  listByPlan(planId: string): Subtask[] {
    const validPlanId = EntityIdSchema.parse(planId);
    const rows = this.store.queryAll<Record<string, unknown>>(
      `SELECT ${SELECT_SUBTASK_COLUMNS}
       FROM subtasks
       WHERE plan_id = ?
       ORDER BY created_at ASC, rowid ASC`,
      validPlanId,
    );
    return rows.map(mapSubtaskRow);
  }

  update(id: string, patch: UpdateSubtaskInput): Subtask | null {
    const validId = EntityIdSchema.parse(id);
    return this.store.withTransaction(() => {
      const existing = this.findById(validId);
      if (existing === null) {
        return null;
      }
      const merged = SubtaskSchema.parse({
        ...existing,
        ...(patch.title !== undefined ? { title: patch.title } : {}),
        ...(patch.prompt !== undefined ? { prompt: patch.prompt } : {}),
        ...(patch.dependsOn !== undefined ? { dependsOn: patch.dependsOn } : {}),
        ...(patch.assigneeRosterId !== undefined
          ? { assigneeRosterId: patch.assigneeRosterId }
          : {}),
        ...(patch.ephemeralSpec !== undefined ? { ephemeralSpec: patch.ephemeralSpec } : {}),
        ...(patch.allowPaths !== undefined ? { allowPaths: patch.allowPaths } : {}),
        ...(patch.readonlyPaths !== undefined ? { readonlyPaths: patch.readonlyPaths } : {}),
        ...(patch.clauseIds !== undefined ? { clauseIds: patch.clauseIds } : {}),
        ...(patch.verifyCommand !== undefined ? { verifyCommand: patch.verifyCommand } : {}),
        ...(patch.optional !== undefined ? { optional: patch.optional } : {}),
        ...(patch.status !== undefined ? { status: patch.status } : {}),
        ...(patch.baseCommit !== undefined ? { baseCommit: patch.baseCommit } : {}),
        ...(patch.subtaskBranch !== undefined ? { subtaskBranch: patch.subtaskBranch } : {}),
        ...(patch.subtaskWorktreePath !== undefined
          ? { subtaskWorktreePath: patch.subtaskWorktreePath }
          : {}),
        ...(patch.cliSessionId !== undefined ? { cliSessionId: patch.cliSessionId } : {}),
        ...(patch.sandboxPath !== undefined ? { sandboxPath: patch.sandboxPath } : {}),
        ...(patch.latestSummary !== undefined ? { latestSummary: patch.latestSummary } : {}),
        ...(patch.latestReviewFeedback !== undefined
          ? { latestReviewFeedback: patch.latestReviewFeedback }
          : {}),
        ...(patch.mergedCommit !== undefined ? { mergedCommit: patch.mergedCommit } : {}),
        updatedAt: patch.updatedAt ?? new Date().toISOString(),
      });

      this.store.run(
        `UPDATE subtasks
         SET title = ?, prompt = ?, depends_on_json = ?, assignee_roster_id = ?,
             ephemeral_spec_json = ?, allow_paths_json = ?, readonly_paths_json = ?, clause_ids_json = ?,
             verify_command = ?, optional = ?,
             status = ?, base_commit = ?, subtask_branch = ?, subtask_worktree_path = ?,
             cli_session_id = ?, sandbox_path = ?, latest_summary = ?,
             latest_review_feedback = ?, merged_commit = ?, updated_at = ?
         WHERE id = ?`,
        merged.title,
        merged.prompt,
        JSON.stringify(merged.dependsOn),
        merged.assigneeRosterId,
        merged.ephemeralSpec === null ? null : JSON.stringify(merged.ephemeralSpec),
        JSON.stringify(merged.allowPaths),
        JSON.stringify(merged.readonlyPaths ?? []),
        JSON.stringify(merged.clauseIds ?? []),
        merged.verifyCommand,
        toSqliteBool(merged.optional),
        merged.status,
        merged.baseCommit,
        merged.subtaskBranch,
        merged.subtaskWorktreePath,
        merged.cliSessionId,
        merged.sandboxPath,
        merged.latestSummary,
        merged.latestReviewFeedback,
        merged.mergedCommit,
        merged.updatedAt,
        merged.id,
      );
      return merged;
    });
  }

  delete(id: string): boolean {
    const validId = EntityIdSchema.parse(id);
    const res = this.store.run('DELETE FROM subtasks WHERE id = ?', validId);
    return res.changes > 0;
  }
}

export interface CreateSubtaskRunInput {
  id: string;
  subtaskId: string;
  processRunId?: string | null;
  attemptNumber: number;
  adapterId: AdapterId;
  cliSessionId?: string | null;
  status?: SubtaskRunStatus;
  summary?: string | null;
  verifyExitCode?: number | null;
  verifyOutputTail?: string | null;
  outOfScopePaths?: string[];
  reviewerFeedback?: string | null;
  failureReason?: TurnFailureReason | null;
  errorMessage?: string | null;
  startedAt?: string;
  finishedAt?: string | null;
}

export interface UpdateSubtaskRunInput {
  processRunId?: string | null;
  cliSessionId?: string | null;
  status?: SubtaskRunStatus;
  summary?: string | null;
  verifyExitCode?: number | null;
  verifyOutputTail?: string | null;
  outOfScopePaths?: string[];
  reviewerFeedback?: string | null;
  failureReason?: TurnFailureReason | null;
  errorMessage?: string | null;
  finishedAt?: string | null;
}

const SELECT_SUBTASK_RUN_COLUMNS = `
  id, subtask_id, process_run_id, attempt_number, adapter_id, cli_session_id,
  status, summary, verify_exit_code, verify_output_tail, out_of_scope_paths_json,
  reviewer_feedback, failure_reason, error_message, started_at, finished_at
`;

function mapSubtaskRunRow(row: Record<string, unknown>): SubtaskRun {
  return SubtaskRunSchema.parse({
    id: expectString(row['id'], 'id'),
    subtaskId: expectString(row['subtask_id'], 'subtask_id'),
    processRunId: expectNullableString(row['process_run_id'], 'process_run_id'),
    attemptNumber: expectInt(row['attempt_number'], 'attempt_number'),
    adapterId: expectString(row['adapter_id'], 'adapter_id'),
    cliSessionId: expectNullableString(row['cli_session_id'], 'cli_session_id'),
    status: expectString(row['status'], 'status'),
    summary: expectNullableString(row['summary'], 'summary'),
    verifyExitCode: expectNullableInt(row['verify_exit_code'], 'verify_exit_code'),
    verifyOutputTail: expectNullableString(row['verify_output_tail'], 'verify_output_tail'),
    outOfScopePaths: parseJsonColumn<unknown>(
      row['out_of_scope_paths_json'],
      'out_of_scope_paths_json',
    ),
    reviewerFeedback: expectNullableString(row['reviewer_feedback'], 'reviewer_feedback'),
    failureReason: expectNullableString(row['failure_reason'], 'failure_reason'),
    errorMessage: expectNullableString(row['error_message'], 'error_message'),
    startedAt: expectString(row['started_at'], 'started_at'),
    finishedAt: expectNullableString(row['finished_at'], 'finished_at'),
  });
}

export class SubtaskRunsRepository {
  constructor(private readonly store: SqliteStoreLike) {}

  create(input: CreateSubtaskRunInput): SubtaskRun {
    const parsed = SubtaskRunSchema.parse({
      id: input.id,
      subtaskId: input.subtaskId,
      processRunId: input.processRunId ?? null,
      attemptNumber: input.attemptNumber,
      adapterId: input.adapterId,
      cliSessionId: input.cliSessionId ?? null,
      status: input.status ?? 'running',
      summary: input.summary ?? null,
      verifyExitCode: input.verifyExitCode ?? null,
      verifyOutputTail: input.verifyOutputTail ?? null,
      outOfScopePaths: input.outOfScopePaths ?? [],
      reviewerFeedback: input.reviewerFeedback ?? null,
      failureReason: input.failureReason ?? null,
      errorMessage: input.errorMessage ?? null,
      startedAt: input.startedAt ?? new Date().toISOString(),
      finishedAt: input.finishedAt ?? null,
    });

    this.store.run(
      `INSERT INTO subtask_runs (
        id, subtask_id, process_run_id, attempt_number, adapter_id, cli_session_id,
        status, summary, verify_exit_code, verify_output_tail, out_of_scope_paths_json,
        reviewer_feedback, failure_reason, error_message, started_at, finished_at
      ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      parsed.id,
      parsed.subtaskId,
      parsed.processRunId,
      parsed.attemptNumber,
      parsed.adapterId,
      parsed.cliSessionId,
      parsed.status,
      parsed.summary,
      parsed.verifyExitCode,
      parsed.verifyOutputTail,
      JSON.stringify(parsed.outOfScopePaths),
      parsed.reviewerFeedback,
      parsed.failureReason,
      parsed.errorMessage,
      parsed.startedAt,
      parsed.finishedAt,
    );
    return parsed;
  }

  findById(id: string): SubtaskRun | null {
    const validId = EntityIdSchema.parse(id);
    const row = this.store.queryOne<Record<string, unknown>>(
      `SELECT ${SELECT_SUBTASK_RUN_COLUMNS} FROM subtask_runs WHERE id = ?`,
      validId,
    );
    return row === null ? null : mapSubtaskRunRow(row);
  }

  listBySubtask(subtaskId: string): SubtaskRun[] {
    const validSubtaskId = EntityIdSchema.parse(subtaskId);
    const rows = this.store.queryAll<Record<string, unknown>>(
      `SELECT ${SELECT_SUBTASK_RUN_COLUMNS}
       FROM subtask_runs
       WHERE subtask_id = ?
       ORDER BY attempt_number ASC, id ASC`,
      validSubtaskId,
    );
    return rows.map(mapSubtaskRunRow);
  }

  listByProcessRunIds(processRunIds: readonly string[]): SubtaskRun[] {
    if (processRunIds.length === 0) {
      return [];
    }
    const validIds = Array.from(new Set(processRunIds.map((id) => NonEmptyStringSchema.parse(id))));
    const placeholders = validIds.map(() => '?').join(', ');
    const rows = this.store.queryAll<Record<string, unknown>>(
      `SELECT ${SELECT_SUBTASK_RUN_COLUMNS}
       FROM subtask_runs
       WHERE process_run_id IN (${placeholders})
       ORDER BY started_at DESC, attempt_number DESC, id DESC`,
      ...validIds,
    );
    return rows.map(mapSubtaskRunRow);
  }

  update(id: string, patch: UpdateSubtaskRunInput): SubtaskRun | null {
    const validId = EntityIdSchema.parse(id);
    return this.store.withTransaction(() => {
      const existing = this.findById(validId);
      if (existing === null) {
        return null;
      }
      const merged = SubtaskRunSchema.parse({
        ...existing,
        ...(patch.processRunId !== undefined ? { processRunId: patch.processRunId } : {}),
        ...(patch.cliSessionId !== undefined ? { cliSessionId: patch.cliSessionId } : {}),
        ...(patch.status !== undefined ? { status: patch.status } : {}),
        ...(patch.summary !== undefined ? { summary: patch.summary } : {}),
        ...(patch.verifyExitCode !== undefined ? { verifyExitCode: patch.verifyExitCode } : {}),
        ...(patch.verifyOutputTail !== undefined
          ? { verifyOutputTail: patch.verifyOutputTail }
          : {}),
        ...(patch.outOfScopePaths !== undefined ? { outOfScopePaths: patch.outOfScopePaths } : {}),
        ...(patch.reviewerFeedback !== undefined
          ? { reviewerFeedback: patch.reviewerFeedback }
          : {}),
        ...(patch.failureReason !== undefined ? { failureReason: patch.failureReason } : {}),
        ...(patch.errorMessage !== undefined ? { errorMessage: patch.errorMessage } : {}),
        ...(patch.finishedAt !== undefined ? { finishedAt: patch.finishedAt } : {}),
      });

      this.store.run(
        `UPDATE subtask_runs
         SET process_run_id = ?, cli_session_id = ?, status = ?, summary = ?,
             verify_exit_code = ?, verify_output_tail = ?, out_of_scope_paths_json = ?,
             reviewer_feedback = ?, failure_reason = ?, error_message = ?, finished_at = ?
         WHERE id = ?`,
        merged.processRunId,
        merged.cliSessionId,
        merged.status,
        merged.summary,
        merged.verifyExitCode,
        merged.verifyOutputTail,
        JSON.stringify(merged.outOfScopePaths),
        merged.reviewerFeedback,
        merged.failureReason,
        merged.errorMessage,
        merged.finishedAt,
        merged.id,
      );
      return merged;
    });
  }

  delete(id: string): boolean {
    const validId = EntityIdSchema.parse(id);
    const res = this.store.run('DELETE FROM subtask_runs WHERE id = ?', validId);
    return res.changes > 0;
  }
}
