import {
  type AdapterId,
  type AgentStance,
  DEFAULT_AGENT_STANCE,
  type ReasoningEffort,
  type RoleExecutionTarget,
  type RolePermissionMode,
  type RosterAgent,
  type TrustMode,
} from '@agent-delegate/contracts';
import { sameStringList } from './roster-specs.js';

interface RosterDraftSnapshot {
  readonly creatingRoster: boolean;
  readonly selectedAgent: RosterAgent | null;
  readonly rosterName: string;
  readonly rosterSpecialty: string;
  readonly rosterPermissionMode: RolePermissionMode;
  readonly rosterExecutionTarget: RoleExecutionTarget;
  readonly rosterAdapter: AdapterId;
  readonly rosterCanDelegate: boolean;
  readonly rosterModel: string;
  readonly effectiveRosterEffort: ReasoningEffort;
  readonly rosterPrompt: string;
  readonly rosterTrustMode: TrustMode;
  readonly rosterStance: AgentStance;
  readonly rosterEnabled: boolean;
  readonly rosterSkillIds: readonly string[];
  readonly rosterMemo: string;
  readonly memoOriginal: string;
}

export function computeRosterDraftDirty(s: RosterDraftSnapshot): boolean {
  if (s.creatingRoster) {
    return (
      s.rosterName.trim().length > 0 ||
      s.rosterSpecialty.trim().length > 0 ||
      s.rosterPermissionMode !== 'workspace_write' ||
      s.rosterExecutionTarget !== 'headless_cli' ||
      s.rosterModel.trim().length > 0 ||
      s.rosterPrompt.trim().length > 0 ||
      s.rosterMemo.trim().length > 0 ||
      s.rosterSkillIds.length > 0 ||
      s.rosterTrustMode !== 'sandbox_smart' ||
      s.rosterAdapter !== 'claude-code' ||
      s.rosterStance !== DEFAULT_AGENT_STANCE ||
      s.effectiveRosterEffort !== 'medium' ||
      !s.rosterEnabled ||
      s.rosterCanDelegate !== false
    );
  }
  if (s.selectedAgent === null) return false;
  return (
    s.rosterName !== s.selectedAgent.displayName ||
    s.rosterSpecialty !== (s.selectedAgent.specialtySummary ?? '') ||
    s.rosterPermissionMode !== (s.selectedAgent.permissionMode ?? 'workspace_write') ||
    s.rosterExecutionTarget !== (s.selectedAgent.executionTarget ?? 'headless_cli') ||
    s.rosterAdapter !== s.selectedAgent.adapterId ||
    s.rosterCanDelegate !== s.selectedAgent.canDelegate ||
    s.rosterModel.trim() !== (s.selectedAgent.model ?? '') ||
    s.effectiveRosterEffort !== (s.selectedAgent.reasoningEffort ?? 'medium') ||
    s.rosterPrompt !== s.selectedAgent.personaPrompt ||
    s.rosterTrustMode !== s.selectedAgent.defaultTrustMode ||
    s.rosterStance !== (s.selectedAgent.defaultStance ?? DEFAULT_AGENT_STANCE) ||
    s.rosterEnabled !== s.selectedAgent.enabled ||
    !sameStringList(s.rosterSkillIds, s.selectedAgent.skillIds) ||
    s.rosterMemo !== s.memoOriginal
  );
}
