import { z } from 'zod/v4';

export const ADAPTER_IDS = ['claude-code', 'codex', 'opencode', 'pi'] as const;
export const AdapterIdSchema = z.enum(ADAPTER_IDS);
export type AdapterId = z.infer<typeof AdapterIdSchema>;

export const TRUST_MODES = ['strict', 'sandbox_smart', 'full_trust'] as const;
export const TrustModeSchema = z.enum(TRUST_MODES);
export type TrustMode = z.infer<typeof TrustModeSchema>;
export const DEFAULT_TRUST_MODE: TrustMode = 'sandbox_smart';

export const ROOM_MODES = ['consensus', 'debate', 'roleplay'] as const;
export const RoomModeSchema = z.enum(ROOM_MODES);
export type RoomMode = z.infer<typeof RoomModeSchema>;
export const DEFAULT_ROOM_MODE: RoomMode = 'consensus';

export const CHANNEL_TYPES = ['planner', 'group'] as const;
export const ChannelTypeSchema = z.enum(CHANNEL_TYPES);
export type ChannelType = z.infer<typeof ChannelTypeSchema>;

export const TOOL_CATEGORIES = ['read', 'edit', 'bash', 'search', 'mcp', 'other'] as const;
export const ToolCategorySchema = z.enum(TOOL_CATEGORIES);
export type ToolCategory = z.infer<typeof ToolCategorySchema>;

export const TURN_FAILURE_REASONS = ['rate_limited', 'aborted', 'error'] as const;
export const TurnFailureReasonSchema = z.enum(TURN_FAILURE_REASONS);
export type TurnFailureReason = z.infer<typeof TurnFailureReasonSchema>;

export const PERMISSION_DECISIONS = ['allow_once', 'allow_session', 'deny'] as const;
export const PermissionDecisionSchema = z.enum(PERMISSION_DECISIONS);
export type PermissionDecision = z.infer<typeof PermissionDecisionSchema>;

export const PROCESS_BACKENDS = ['systemd', 'subreaper', 'process_group'] as const;
export const ProcessBackendSchema = z.enum(PROCESS_BACKENDS);
export type ProcessBackend = z.infer<typeof ProcessBackendSchema>;

export const SUPERVISOR_BACKEND_CONFIGS = [
  'auto',
  'systemd',
  'subreaper',
  'process_group',
] as const;
export const SupervisorBackendConfigSchema = z.enum(SUPERVISOR_BACKEND_CONFIGS);
export type SupervisorBackendConfig = z.infer<typeof SupervisorBackendConfigSchema>;

export const PROCESS_RUN_STATUSES = [
  'starting',
  'running',
  'stopping',
  'completed',
  'failed',
  'stopped',
  'timed_out',
] as const;
export const ProcessRunStatusSchema = z.enum(PROCESS_RUN_STATUSES);
export type ProcessRunStatus = z.infer<typeof ProcessRunStatusSchema>;

export const NON_TERMINAL_PROCESS_RUN_STATUSES = ['starting', 'running', 'stopping'] as const;
export const TERMINAL_PROCESS_RUN_STATUSES = [
  'completed',
  'failed',
  'stopped',
  'timed_out',
] as const;

export const SKILL_SOURCES = ['builtin', 'user', 'imported'] as const;
export const SkillSourceSchema = z.enum(SKILL_SOURCES);
export type SkillSource = z.infer<typeof SkillSourceSchema>;

export const MESSAGE_SENDER_TYPES = ['user', 'agent', 'director', 'system'] as const;
export const MessageSenderTypeSchema = z.enum(MESSAGE_SENDER_TYPES);
export type MessageSenderType = z.infer<typeof MessageSenderTypeSchema>;

export const REQUIREMENT_CARD_STATUSES = ['draft', 'confirmed', 'handed_off', 'archived'] as const;
export const RequirementCardStatusSchema = z.enum(REQUIREMENT_CARD_STATUSES);
export type RequirementCardStatus = z.infer<typeof RequirementCardStatusSchema>;

export const WORKTREE_BASELINE_MODES = ['clean_head', 'dirty_snapshot'] as const;
export const WorktreeBaselineModeSchema = z.enum(WORKTREE_BASELINE_MODES);
export type WorktreeBaselineMode = z.infer<typeof WorktreeBaselineModeSchema>;

export const WORKTREE_STATUSES = [
  'creating',
  'active',
  'conflict',
  'merged',
  'cleaned',
  'failed',
] as const;
export const WorktreeStatusSchema = z.enum(WORKTREE_STATUSES);
export type WorktreeStatus = z.infer<typeof WorktreeStatusSchema>;

export const EXECUTION_PLAN_STATUSES = [
  'draft',
  'awaiting_approval',
  'running',
  'paused',
  'ready_to_merge',
  'merged',
  'failed',
  'cancelled',
] as const;
export const ExecutionPlanStatusSchema = z.enum(EXECUTION_PLAN_STATUSES);
export type ExecutionPlanStatus = z.infer<typeof ExecutionPlanStatusSchema>;

export const SUBTASK_STATUSES = [
  'pending',
  'ready',
  'running',
  'awaiting_review',
  'changes_requested',
  'merge_conflict',
  'merged',
  'paused',
  'rate_limited',
  'failed',
  'cancelled',
] as const;
export const SubtaskStatusSchema = z.enum(SUBTASK_STATUSES);
export type SubtaskStatus = z.infer<typeof SubtaskStatusSchema>;

export const MUTABLE_DAG_SUBTASK_STATUSES = [
  'pending',
  'ready',
  'changes_requested',
  'merge_conflict',
  'paused',
  'rate_limited',
  'failed',
] as const;

export const CANCELLABLE_DAG_SUBTASK_STATUSES = [
  'pending',
  'ready',
  'awaiting_review',
  'changes_requested',
  'merge_conflict',
  'paused',
  'rate_limited',
  'failed',
] as const;

export const SUBTASK_RUN_STATUSES = [
  'running',
  'completed',
  'failed',
  'rate_limited',
  'aborted',
  'timed_out',
] as const;
export const SubtaskRunStatusSchema = z.enum(SUBTASK_RUN_STATUSES);
export type SubtaskRunStatus = z.infer<typeof SubtaskRunStatusSchema>;

export const PERMISSION_REQUEST_STATUSES = ['pending', 'approved', 'denied', 'expired'] as const;
export const PermissionRequestStatusSchema = z.enum(PERMISSION_REQUEST_STATUSES);
export type PermissionRequestStatus = z.infer<typeof PermissionRequestStatusSchema>;

export const PLANNER_WAKEUP_TRIGGERS = [
  'plan_approved',
  'subtask_finished',
  'merge_conflict_or_error',
  'user_message',
] as const;
export const PlannerWakeupTriggerSchema = z.enum(PLANNER_WAKEUP_TRIGGERS);
export type PlannerWakeupTrigger = z.infer<typeof PlannerWakeupTriggerSchema>;

export const REVIEW_SUBTASK_VERDICTS = [
  'accept_and_merge',
  'request_changes',
  'reassign',
] as const;
export const ReviewSubtaskVerdictSchema = z.enum(REVIEW_SUBTASK_VERDICTS);
export type ReviewSubtaskVerdict = z.infer<typeof ReviewSubtaskVerdictSchema>;

export const ROSTER_AVAILABILITY_STATUSES = [
  'available',
  'busy',
  'rate_limited',
  'unavailable',
] as const;
export const RosterAvailabilityStatusSchema = z.enum(ROSTER_AVAILABILITY_STATUSES);
export type RosterAvailabilityStatus = z.infer<typeof RosterAvailabilityStatusSchema>;

export const MCP_SESSION_ROLES = ['planner', 'executor', 'group_member'] as const;
export const McpSessionRoleSchema = z.enum(MCP_SESSION_ROLES);
export type McpSessionRole = z.infer<typeof McpSessionRoleSchema>;

export const ADAPTER_AUTH_STATUSES = ['authenticated', 'unauthenticated', 'unknown'] as const;
export const AdapterAuthStatusSchema = z.enum(ADAPTER_AUTH_STATUSES);
export type AdapterAuthStatus = z.infer<typeof AdapterAuthStatusSchema>;

export const DRIVER_RUN_STATUSES = [
  'queued',
  'starting',
  'running',
  'awaiting_permission',
  'stopping',
  'completed',
  'failed',
  'aborted',
  'stopped',
  'timed_out',
] as const;
export const DriverRunStatusSchema = z.enum(DRIVER_RUN_STATUSES);
export type DriverRunStatus = z.infer<typeof DriverRunStatusSchema>;

export const TERMINAL_DRIVER_RUN_STATUSES = [
  'completed',
  'failed',
  'aborted',
  'stopped',
  'timed_out',
] as const;

export function isTerminalDriverRunStatus(status: DriverRunStatus): boolean {
  return (TERMINAL_DRIVER_RUN_STATUSES as readonly string[]).includes(status);
}

export const WORKSPACE_KINDS = ['git', 'folder', 'virtual'] as const;
export const WorkspaceKindSchema = z.enum(WORKSPACE_KINDS);
export type WorkspaceKind = z.infer<typeof WorkspaceKindSchema>;

export const ISOLATION_MODES = ['worktree', 'local'] as const;
export const IsolationModeSchema = z.enum(ISOLATION_MODES);
export type IsolationMode = z.infer<typeof IsolationModeSchema>;

export const RFC_RULES = ['debate', 'audit', 'roundtable'] as const;
export const RfcRuleSchema = z.enum(RFC_RULES);
export type RfcRule = z.infer<typeof RfcRuleSchema>;

export const AGENT_DOMAINS = ['engineering', 'office'] as const;
export const AgentDomainSchema = z.enum(AGENT_DOMAINS);
export type AgentDomain = z.infer<typeof AgentDomainSchema>;

export const REASONING_EFFORTS = ['low', 'medium', 'high', 'xhigh'] as const;
export const ReasoningEffortSchema = z.enum(REASONING_EFFORTS);
export type ReasoningEffort = z.infer<typeof ReasoningEffortSchema>;

export const NATIVE_AGENT_SOURCES = [
  'claude-code',
  'codex',
  'opencode',
  'pi',
  'cursor',
  'antigravity',
] as const;
export const NativeAgentSourceSchema = z.enum(NATIVE_AGENT_SOURCES);
export type NativeAgentSource = z.infer<typeof NativeAgentSourceSchema>;

export const NATIVE_SESSION_SOURCES = NATIVE_AGENT_SOURCES;
export const NativeSessionSourceSchema = NativeAgentSourceSchema;
export type NativeSessionSource = NativeAgentSource;

export const ASSET_TARGET_CLI_IDS = NATIVE_AGENT_SOURCES;
export const AssetTargetCliIdSchema = z.enum(ASSET_TARGET_CLI_IDS);
export type AssetTargetCliId = z.infer<typeof AssetTargetCliIdSchema>;

export const NATIVE_SESSION_END_REASONS = [
  'completed',
  'interrupted',
  'error_cascade',
  'abandoned',
] as const;
export const NativeSessionEndReasonSchema = z.enum(NATIVE_SESSION_END_REASONS);
export type NativeSessionEndReason = z.infer<typeof NativeSessionEndReasonSchema>;

export const RECEIPT_ITEM_STATUSES = ['injected', 'mounted', 'verified_used'] as const;
export const ReceiptItemStatusSchema = z.enum(RECEIPT_ITEM_STATUSES);
export type ReceiptItemStatus = z.infer<typeof ReceiptItemStatusSchema>;

export const DIFF_REVIEW_DECISIONS = ['kept', 'reverted'] as const;
export const DiffReviewDecisionSchema = z.enum(DIFF_REVIEW_DECISIONS);
export type DiffReviewDecision = z.infer<typeof DiffReviewDecisionSchema>;

export const WORKTREE_SNAPSHOT_STATES = ['active', 'merged', 'abandoned', 'pruned'] as const;
export const WorktreeSnapshotStateSchema = z.enum(WORKTREE_SNAPSHOT_STATES);
export type WorktreeSnapshotState = z.infer<typeof WorktreeSnapshotStateSchema>;

export const ASSET_KINDS = ['skill', 'mcp_server', 'memory_block'] as const;
export const AssetKindSchema = z.enum(ASSET_KINDS);
export type AssetKind = z.infer<typeof AssetKindSchema>;

export const ASSET_SYNC_MODES = ['manual', 'auto_symlink', 'auto_copy'] as const;
export const AssetSyncModeSchema = z.enum(ASSET_SYNC_MODES);
export type AssetSyncMode = z.infer<typeof AssetSyncModeSchema>;

export const ASSET_SYNC_STATUSES = ['synced', 'drifted', 'error'] as const;
export const AssetSyncStatusSchema = z.enum(ASSET_SYNC_STATUSES);
export type AssetSyncStatus = z.infer<typeof AssetSyncStatusSchema>;

export const MCP_ASSET_LIFECYCLES = ['stateless', 'session_scoped'] as const;
export const McpAssetLifecycleSchema = z.enum(MCP_ASSET_LIFECYCLES);
export type McpAssetLifecycle = z.infer<typeof McpAssetLifecycleSchema>;
