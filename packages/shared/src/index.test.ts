import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import * as sharedExports from './index.js';

const FORBIDDEN_GLOSSARY_AVOID_SYNONYMS = [
  'ProjectFolder',
  'SessionGroup',
  'BotTemplate',
  'PresetPrompt',
  'Subprocess',
  'WorkerProcess',
  'AnonymousAgent',
  'FreeWorker',
  'PluginScript',
  'MacroCommand',
  'DiscussionThread',
  'MultiTerminal',
  'ChatTopic',
  'GroupTag',
  'SystemAnnouncement',
  'HiddenPrompt',
  'ChatForward',
  'MeetingMinutes',
  'MainThread',
  'AdminNode',
  'MasterNode',
  'MainChatBox',
  'CommandConsole',
  'TodoList',
  'BatchScript',
  'WorkOrder',
  'TempBackupDir',
  'DevTrunk',
  'WorkerDir',
  'SubBranchCopy',
  'ErrorPopup',
  'AlertModal',
  'WarningLog',
  'KnowledgeBaseIndex',
  'HistoryCache',
  'LongTermContextVector',
  'ImplicitProfile',
] as const;

describe('@agent-delegate/shared barrel integrity & GLOSSARY compliance', () => {
  it('re-exports all canonical schemas, constants, and helpers with zero GLOSSARY Avoid synonyms', () => {
    const exportedKeys = Object.keys(sharedExports);
    assert.ok(
      exportedKeys.length >= 90,
      `Expected >= 90 barrel exports, got ${exportedKeys.length}`,
    );

    for (const requiredKey of [
      'WorkspaceSchema',
      'WorkspaceMemorySchema',
      'RosterAgentSchema',
      'EphemeralAgentSpecSchema',
      'EphemeralAgentSchema',
      'SkillSchema',
      'AgentMemoSchema',
      'PlannerSchema',
      'GroupRoomSchema',
      'PlannerChannelSchema',
      'ChannelSchema',
      'DirectorInstructionSchema',
      'RequirementCardSchema',
      'IntegrationWorktreeSchema',
      'ExecutionPlanSchema',
      'SubtaskWorktreeSchema',
      'SubtaskSchema',
      'SubtaskRunSchema',
      'PermissionRequestSchema',
      'PermissionRequestRecordSchema',
      'ProcessRunRecordSchema',
      'DriverCapabilitiesSchema',
      'RawLogPointerSchema',
      'CanonicalAgentEventSchema',
      'DoctorReportSchema',
      'QuotaSnapshotSchema',
      'computeQuotaAdmission',
      'EventEnvelopeSchema',
      'WsClientFrameSchema',
      'WsServerFrameSchema',
      'PLANNER_MCP_TOOLS',
      'PLANNER_MCP_TOOL_NAMES',
      'validateSubtaskDag',
      'validatePlanDagUpdate',
      'validateFinalDeliveryReadiness',
      'PERMISSION_MCP_TOOL_NAME',
      'ApproveToolInputSchema',
      'ApproveToolOutputSchema',
      'ApproveToolMcpInputSchema',
      'ApproveToolMcpOutputSchema',
      'isValidIsoTimestamp',
      'SafeIntSchema',
      'NonNegativeSafeIntSchema',
      'PositiveSafeIntSchema',
    ]) {
      assert.ok(requiredKey in sharedExports, `Missing required barrel export: ${requiredKey}`);
    }

    for (const exportedKey of exportedKeys) {
      for (const forbidden of FORBIDDEN_GLOSSARY_AVOID_SYNONYMS) {
        assert.equal(
          exportedKey.toLowerCase().includes(forbidden.toLowerCase()),
          false,
          `Exported symbol "${exportedKey}" contains forbidden GLOSSARY Avoid synonym "${forbidden}"`,
        );
      }
    }
  });
});
