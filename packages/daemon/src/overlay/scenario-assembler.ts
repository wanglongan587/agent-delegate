import fs from 'node:fs';
import path from 'node:path';
import {
  type AdapterId,
  type ContextDeliveryReceipt,
  ContextDeliveryReceiptSchema,
  DEFAULT_DRIVER_CAPABILITIES,
  EntityIdSchema,
  type IsolationMode,
  type McpHubToolMode,
  type MemoryAssetBlock,
  type ReasoningEffort,
  type ReceiptMcpItem,
  type ReceiptMemoryItem,
  type ReceiptSkillItem,
  type RosterAgent,
  type ScenarioMcpMount,
  type ScenarioProfile,
  type TrustMode,
  type Workspace,
} from '@agent-delegate/shared';
import {
  assertPathContained,
  resolveAgentMemoryPath,
  resolveSessionOverlayDir,
  resolveSkillDir,
  resolveWorkspaceMemoryPath,
  type SessionOverlayRootKind,
  type StatePaths,
} from '../config/index.js';
import type {
  AssetsMcpServersRepository,
  AssetsMemoryBlocksRepository,
} from '../db/repositories/assets.js';
import type { ChannelsRepository } from '../db/repositories/channels.js';
import type { RosterAgentsRepository } from '../db/repositories/roster-agents.js';
import type { ScenarioProfilesRepository } from '../db/repositories/scenarios.js';
import type { SkillsIndexRepository } from '../db/repositories/skills-index.js';
import type { WorkspacesRepository } from '../db/repositories/workspaces.js';
import {
  type McpHubService,
  type McpHubToolInvokedEvent,
  resolveAllowedToolSet,
} from '../mcp-hub/index.js';
import { DaemonServiceError } from '../services/service-errors.js';
import {
  DEFAULT_DELEGATE_MCP_HUB_SERVER_NAME,
  resolveMcpStdioBridgePath,
} from './mcp-config.js';
import type {
  MountOverlayInput,
  OverlayMcpServerRef,
  OverlayMemoryBlock,
  OverlaySkillInput,
} from './types.js';

export const PI_MCP_UNSUPPORTED_WARNING =
  'Pi 引擎不支持 MCP 协议，已跳过 Hub MCP 挂载（memory 与 skills 已正常注入）。';

export interface ScenarioAssemblerOptions {
  readonly statePaths: StatePaths;
  readonly scenariosRepo: Pick<ScenarioProfilesRepository, 'findById' | 'list'>;
  readonly memoryRepo: Pick<AssetsMemoryBlocksRepository, 'list' | 'findById'>;
  readonly mcpRepo: Pick<AssetsMcpServersRepository, 'findById' | 'list'>;
  readonly skillsRepo: Pick<SkillsIndexRepository, 'findById'>;
  readonly rosterRepo?: Pick<RosterAgentsRepository, 'findById'>;
  readonly workspacesRepo?: Pick<WorkspacesRepository, 'findById'>;
  readonly channelsRepo?: Pick<ChannelsRepository, 'findById'>;
  readonly mcpHub?: Pick<McpHubService, 'issueRunToken'>;
  readonly getBaseUrl?: () => string;
  readonly now?: () => string;
}

export interface AssembleScenarioInput {
  readonly runId: string;
  readonly sessionId: string;
  readonly adapterId: AdapterId;
  readonly rootKind?: SessionOverlayRootKind;
  readonly workspaceId?: string | null;
  readonly channelId?: string | null;
  readonly rosterAgentId?: string | null;
  readonly scenarioProfileId?: string | null;
  readonly cwd?: string;
  readonly workspaceBound?: boolean;
  readonly disableAllTools?: boolean;
  readonly readOnly?: boolean;
  readonly readOnlyExtraDirs?: readonly string[];
  readonly trustMode?: TrustMode;
  readonly model?: string;
  readonly effort?: ReasoningEffort;
  readonly isolationMode?: IsolationMode;
  readonly worktreePath?: string | null;
  readonly snapshotId?: string | null;
  readonly systemPrompt?: string;
  readonly personaPrompt?: string;
  readonly workspaceMemory?: string;
  readonly workspaceMemoryPath?: string;
  readonly agentMemo?: string;
  readonly agentMemoPath?: string;
  readonly extraInstructions?: readonly string[];
  readonly explicitSkillIds?: readonly string[];
  readonly explicitSkillPaths?: readonly OverlaySkillInput[];
  readonly existingMcpRefs?: readonly OverlayMcpServerRef[];
  readonly mcpUrl?: string;
  readonly mcpHubBaseUrl?: string;
  readonly daemonMcpTransport?: 'streamable_http' | 'stdio';
  readonly sessionMcpToken?: string;
  readonly daemonToken?: string;
  readonly baseEnv?: NodeJS.ProcessEnv;
  readonly extraEnv?: NodeJS.ProcessEnv;
  readonly userHomeDir?: string;
  readonly mcpToolMode?: McpHubToolMode;
  readonly onMcpToolInvoked?: (event: McpHubToolInvokedEvent) => void;
}

export interface AssembledScenarioResult {
  readonly scenario: ScenarioProfile | null;
  readonly mountInput: MountOverlayInput;
  readonly initialReceipt: ContextDeliveryReceipt;
  readonly runToken: string | null;
  readonly allowedMcpTools: readonly string[];
  readonly resolvedSkillRecords: readonly { readonly skillId: string; readonly name: string }[];
  readonly resolvedSkillIdDirs: readonly string[];
}

export interface PreviewScenarioInput {
  readonly adapterId?: AdapterId;
  readonly workspaceId?: string | null;
  readonly channelId?: string | null;
  readonly rosterAgentId?: string | null;
  readonly scenarioProfileId?: string | null;
  readonly disableAllTools?: boolean;
  readonly isolationMode?: IsolationMode;
  readonly worktreePath?: string | null;
  readonly explicitSkillIds?: readonly string[];
  readonly existingMcpRefs?: readonly OverlayMcpServerRef[];
}

export interface ScenarioPreviewResult {
  readonly scenario: ScenarioProfile | null;
  readonly adapterId: AdapterId;
  readonly mcpSupported: boolean;
  readonly isolationMode: IsolationMode;
  readonly memoryBlocks: readonly ReceiptMemoryItem[];
  readonly skills: readonly ReceiptSkillItem[];
  readonly mcps: readonly ReceiptMcpItem[];
  readonly warnings: readonly string[];
  readonly summary: {
    readonly memoryCount: number;
    readonly memoryBytes: number;
    readonly skillsMounted: number;
    readonly mcpsMounted: number;
    readonly mcpsRequested: number;
  };
}

function canonicalizeSkillDirPath(input: OverlaySkillInput): string {
  const rawPath = typeof input === 'string' ? input : input.sourcePath;
  const resolved = path.resolve(rawPath);
  const dir = path.basename(resolved) === 'SKILL.md' ? path.dirname(resolved) : resolved;
  try {
    return fs.realpathSync(dir);
  } catch {
    return dir;
  }
}

function toValidEntityIdOrNull(value: string | null | undefined): string | null {
  if (value === undefined || value === null) {
    return null;
  }
  return EntityIdSchema.safeParse(value).success ? value : null;
}

function resolveHubBaseUrl(input: AssembleScenarioInput, getBaseUrl?: () => string): string {
  if (typeof input.mcpHubBaseUrl === 'string' && input.mcpHubBaseUrl.trim().length > 0) {
    return input.mcpHubBaseUrl.trim().replace(/\/+$/, '');
  }
  if (typeof input.mcpUrl === 'string' && input.mcpUrl.trim().length > 0) {
    try {
      return new URL(input.mcpUrl).origin;
    } catch {
      // Fallback to getBaseUrl.
    }
  }
  const fromGetter = getBaseUrl?.().trim() ?? '';
  return fromGetter.replace(/\/+$/, '');
}

/**
 * Pure assembly bridge between `ScenarioProfile` / `Channel` / `Workspace` / `RosterAgent`
 * and `SessionOverlay.mountOverlay(...)`:
 * - Zero writes to target workspace directories (reads strictly from SQLite & `StatePaths.skillsDir`).
 * - Computes real UTF-8 byte counts for injected memory blocks.
 * - Reconciles all 4 adapters (`claude-code`, `codex`, `opencode`, `pi`) honestly.
 */
export class ScenarioAssembler {
  private readonly statePaths: StatePaths;
  private readonly scenariosRepo: Pick<ScenarioProfilesRepository, 'findById' | 'list'>;
  private readonly memoryRepo: Pick<AssetsMemoryBlocksRepository, 'list' | 'findById'>;
  private readonly mcpRepo: Pick<AssetsMcpServersRepository, 'findById' | 'list'>;
  private readonly skillsRepo: Pick<SkillsIndexRepository, 'findById'>;
  private readonly rosterRepo?: Pick<RosterAgentsRepository, 'findById'>;
  private readonly workspacesRepo?: Pick<WorkspacesRepository, 'findById'>;
  private readonly channelsRepo?: Pick<ChannelsRepository, 'findById'>;
  private readonly mcpHub?: Pick<McpHubService, 'issueRunToken'>;
  private readonly getBaseUrl?: () => string;
  private readonly now: () => string;

  constructor(options: ScenarioAssemblerOptions) {
    this.statePaths = options.statePaths;
    this.scenariosRepo = options.scenariosRepo;
    this.memoryRepo = options.memoryRepo;
    this.mcpRepo = options.mcpRepo;
    this.skillsRepo = options.skillsRepo;
    this.rosterRepo = options.rosterRepo;
    this.workspacesRepo = options.workspacesRepo;
    this.channelsRepo = options.channelsRepo;
    this.mcpHub = options.mcpHub;
    this.getBaseUrl = options.getBaseUrl;
    this.now = options.now ?? (() => new Date().toISOString());
  }

  previewScenario(input: PreviewScenarioInput = {}): ScenarioPreviewResult {
    const validWorkspaceId = toValidEntityIdOrNull(input.workspaceId);
    const validChannelId = toValidEntityIdOrNull(input.channelId);
    const channel =
      validChannelId !== null && this.channelsRepo !== undefined
        ? this.channelsRepo.findById(validChannelId)
        : null;

    const candidateScenarioId =
      toValidEntityIdOrNull(input.scenarioProfileId) ??
      toValidEntityIdOrNull(channel?.activeScenarioId);
    const scenario: ScenarioProfile | null =
      candidateScenarioId !== null ? this.scenariosRepo.findById(candidateScenarioId) : null;

    const validRoleId =
      toValidEntityIdOrNull(input.rosterAgentId) ??
      toValidEntityIdOrNull(scenario?.defaultRoleId);
    const role: RosterAgent | null =
      validRoleId !== null && this.rosterRepo !== undefined
        ? this.rosterRepo.findById(validRoleId)
        : null;

    const adapterId: AdapterId = input.adapterId ?? role?.adapterId ?? 'claude-code';
    const effectiveIsolationMode: IsolationMode =
      input.isolationMode ?? scenario?.isolationMode ?? 'worktree';

    const allEnabledMemory = this.memoryRepo.list({ enabledOnly: true });
    const scenarioBlockIdSet = new Set(scenario?.memoryBlockIds ?? []);
    const matchedBlocksMap = new Map<string, MemoryAssetBlock>();
    for (const block of allEnabledMemory) {
      const matchesScope =
        block.scope === 'global' ||
        (block.scope === 'workspace' &&
          validWorkspaceId !== null &&
          block.targetId === validWorkspaceId) ||
        (block.scope === 'role' && validRoleId !== null && block.targetId === validRoleId) ||
        scenarioBlockIdSet.has(block.id);
      if (matchesScope && block.contentMd.trim().length > 0) {
        matchedBlocksMap.set(block.id, block);
      }
    }

    const sortedBlocks = Array.from(matchedBlocksMap.values()).sort(
      (a, b) =>
        b.priority - a.priority ||
        a.name.localeCompare(b.name) ||
        a.id.localeCompare(b.id),
    );
    const memoryBlocks: ReceiptMemoryItem[] = sortedBlocks.map((block) => ({
      blockId: block.id,
      name: block.name,
      title: block.title,
      bytes: Buffer.byteLength(block.contentMd, 'utf8'),
      status: 'injected' as const,
    }));

    const mergedSkillIds: string[] = [];
    const seenSkillIds = new Set<string>();
    const pushSkillId = (id: string): void => {
      if (!seenSkillIds.has(id)) {
        seenSkillIds.add(id);
        mergedSkillIds.push(id);
      }
    };

    for (const id of role?.skillIds ?? []) {
      pushSkillId(id);
    }
    if (scenario !== null) {
      for (const grant of scenario.roleSkillGrants) {
        if (grant.roleId === 'ALL' || (validRoleId !== null && grant.roleId === validRoleId)) {
          for (const id of grant.skillIds) {
            pushSkillId(id);
          }
        }
      }
    }
    for (const id of input.explicitSkillIds ?? []) {
      pushSkillId(id);
    }

    const skills: ReceiptSkillItem[] = [];
    for (const skillId of mergedSkillIds) {
      const skill = this.skillsRepo.findById(skillId);
      if (skill !== null && skill.enabled !== false) {
        skills.push({
          skillId: skill.id,
          name: skill.name,
          status: 'mounted' as const,
          verifiedAt: null,
        });
      }
    }

    const enabledMounts: ScenarioMcpMount[] = [];
    if (scenario !== null) {
      for (const mount of scenario.mcpMounts) {
        const server = this.mcpRepo.findById(mount.mcpServerId);
        if (server !== null && server.enabled) {
          enabledMounts.push({
            mcpServerId: server.id,
            name: mount.name,
            enabledTools: [...mount.enabledTools],
            ...(mount.allowedToolsMode !== undefined
              ? { allowedToolsMode: mount.allowedToolsMode }
              : {}),
          });
        }
      }
    }

    const requestedMcpCount =
      enabledMounts.length +
      (input.existingMcpRefs?.length ?? 0) +
      (role?.mcpRefs.length ?? 0);

    const caps = DEFAULT_DRIVER_CAPABILITIES[adapterId];
    const mcpSupported = caps.mcpStreamableHttp || caps.mcpStdio;
    const warnings: string[] = [];
    const mcps: ReceiptMcpItem[] = [];

    if (requestedMcpCount > 0 && input.disableAllTools !== true) {
      if (!mcpSupported) {
        warnings.push(PI_MCP_UNSUPPORTED_WARNING);
      } else {
        for (const mount of enabledMounts) {
          mcps.push({
            mcpServerId: mount.mcpServerId,
            name: mount.name,
            enabledTools: [...mount.enabledTools],
            status: 'mounted',
            verifiedAt: null,
          });
        }
      }
    }

    const memoryBytes = memoryBlocks.reduce((acc, item) => acc + item.bytes, 0);
    return {
      scenario,
      adapterId,
      mcpSupported,
      isolationMode: effectiveIsolationMode,
      memoryBlocks,
      skills,
      mcps,
      warnings,
      summary: {
        memoryCount: memoryBlocks.length,
        memoryBytes,
        skillsMounted: skills.length,
        mcpsMounted: mcps.length,
        mcpsRequested: requestedMcpCount,
      },
    };
  }

  assemble(input: AssembleScenarioInput): AssembledScenarioResult {
    const validWorkspaceId = toValidEntityIdOrNull(input.workspaceId);
    const validChannelId = toValidEntityIdOrNull(input.channelId);
    const validRoleId = toValidEntityIdOrNull(input.rosterAgentId);

    const workspace: Workspace | null =
      validWorkspaceId !== null && this.workspacesRepo !== undefined
        ? this.workspacesRepo.findById(validWorkspaceId)
        : null;
    const role: RosterAgent | null =
      validRoleId !== null && this.rosterRepo !== undefined
        ? this.rosterRepo.findById(validRoleId)
        : null;
    const channel =
      validChannelId !== null && this.channelsRepo !== undefined
        ? this.channelsRepo.findById(validChannelId)
        : null;

    const candidateScenarioId =
      toValidEntityIdOrNull(input.scenarioProfileId) ??
      toValidEntityIdOrNull(channel?.activeScenarioId);
    const scenario: ScenarioProfile | null =
      candidateScenarioId !== null ? this.scenariosRepo.findById(candidateScenarioId) : null;

    // 1. Resolve & deduplicate enabled MemoryAssetBlocks (priority DESC, name ASC).
    const allEnabledMemory = this.memoryRepo.list({ enabledOnly: true });
    const scenarioBlockIdSet = new Set(scenario?.memoryBlockIds ?? []);
    const matchedBlocksMap = new Map<string, MemoryAssetBlock>();
    for (const block of allEnabledMemory) {
      const matchesScope =
        block.scope === 'global' ||
        (block.scope === 'workspace' &&
          validWorkspaceId !== null &&
          block.targetId === validWorkspaceId) ||
        (block.scope === 'role' && validRoleId !== null && block.targetId === validRoleId) ||
        scenarioBlockIdSet.has(block.id);
      if (matchesScope && block.contentMd.trim().length > 0) {
        matchedBlocksMap.set(block.id, block);
      }
    }

    const sortedBlocks = Array.from(matchedBlocksMap.values()).sort(
      (a, b) =>
        b.priority - a.priority ||
        a.name.localeCompare(b.name) ||
        a.id.localeCompare(b.id),
    );

    const overlayMemoryBlocks: OverlayMemoryBlock[] = sortedBlocks.map((block) => ({
      name: block.name || block.title,
      contentMd: block.contentMd,
      title: block.title,
    }));
    const receiptMemoryBlocks: ReceiptMemoryItem[] = sortedBlocks.map((block) => ({
      blockId: block.id,
      name: block.name,
      title: block.title,
      bytes: Buffer.byteLength(block.contentMd, 'utf8'),
      status: 'injected' as const,
    }));

    // 2. Resolve Role + Scenario roleSkillGrants + explicit skillIds strictly from StatePaths.skillsDir.
    const mergedSkillIds: string[] = [];
    const seenSkillIds = new Set<string>();
    const pushSkillId = (id: string): void => {
      if (!seenSkillIds.has(id)) {
        seenSkillIds.add(id);
        mergedSkillIds.push(id);
      }
    };

    for (const id of role?.skillIds ?? []) {
      pushSkillId(id);
    }
    if (scenario !== null) {
      for (const grant of scenario.roleSkillGrants) {
        if (grant.roleId === 'ALL' || (validRoleId !== null && grant.roleId === validRoleId)) {
          for (const id of grant.skillIds) {
            pushSkillId(id);
          }
        }
      }
    }
    for (const id of input.explicitSkillIds ?? []) {
      pushSkillId(id);
    }

    const resolvedSkillIdDirs: string[] = [];
    const resolvedSkillRecords: Array<{ readonly skillId: string; readonly name: string }> = [];
    for (const skillId of mergedSkillIds) {
      const skill = this.skillsRepo.findById(skillId);
      if (skill === null) {
        throw new DaemonServiceError(400, 'UNKNOWN_SKILL', `Unknown skill id "${skillId}".`, {
          details: { skillId },
        });
      }
      if (skill.enabled === false) {
        continue;
      }
      const rawDir = path.dirname(skill.skillMdPath);
      const centralDir = resolveSkillDir(this.statePaths, skill.name);
      const resolvedSkillsRoot = path.resolve(this.statePaths.skillsDir);
      const resolvedRawDir = path.resolve(rawDir);
      const rel = path.relative(resolvedSkillsRoot, resolvedRawDir);
      const effectiveDir =
        rel !== '' &&
        rel !== '.' &&
        rel !== '..' &&
        !rel.startsWith(`..${path.sep}`) &&
        !path.isAbsolute(rel)
          ? (() => {
              assertPathContained(this.statePaths.skillsDir, rawDir);
              return rawDir;
            })()
          : fs.existsSync(centralDir)
            ? centralDir
            : rawDir;
      resolvedSkillIdDirs.push(effectiveDir);
      resolvedSkillRecords.push({ skillId: skill.id, name: skill.name });
    }

    const explicitSkillPaths = input.explicitSkillPaths ?? [];
    const canonicalExplicitSet = new Set(explicitSkillPaths.map(canonicalizeSkillDirPath));
    const dedupedSkillIdDirs = resolvedSkillIdDirs.filter(
      (dir) => !canonicalExplicitSet.has(canonicalizeSkillDirPath(dir)),
    );
    const combinedSkillPaths: OverlaySkillInput[] = [...dedupedSkillIdDirs, ...explicitSkillPaths];

    const receiptSkills: ReceiptSkillItem[] = resolvedSkillRecords.map((item) => ({
      skillId: item.skillId,
      name: item.name,
      status: 'mounted' as const,
      verifiedAt: null,
    }));

    // 3. Reconcile Scenario MCP Hub mounts across 4 adapters (`claude-code`, `codex`, `opencode`, `pi`).
    const caps = DEFAULT_DRIVER_CAPABILITIES[input.adapterId];
    const mcpSupported = caps.mcpStreamableHttp || caps.mcpStdio;
    const warnings: string[] = [];
    const mcpRefs: OverlayMcpServerRef[] = [...(input.existingMcpRefs ?? [])];
    const allowedMcpTools: string[] = [];
    const receiptMcps: ReceiptMcpItem[] = [];
    let runToken: string | null = null;

    const enabledMounts: ScenarioMcpMount[] = [];
    if (scenario !== null) {
      for (const mount of scenario.mcpMounts) {
        const server = this.mcpRepo.findById(mount.mcpServerId);
        if (server !== null && server.enabled) {
          enabledMounts.push({
            mcpServerId: server.id,
            name: mount.name,
            enabledTools: [...mount.enabledTools],
            ...(mount.allowedToolsMode !== undefined
              ? { allowedToolsMode: mount.allowedToolsMode }
              : {}),
          });
        }
      }
    }

    const toolMode: McpHubToolMode = input.mcpToolMode ?? 'eager';
    if (enabledMounts.length > 0 && input.disableAllTools !== true) {
      if (!mcpSupported) {
        warnings.push(PI_MCP_UNSUPPORTED_WARNING);
      } else {
        const hubBaseUrl = resolveHubBaseUrl(input, this.getBaseUrl);
        if (this.mcpHub !== undefined && hubBaseUrl.length > 0) {
          const hubUrl = `${hubBaseUrl}/api/mcp/hub${toolMode === 'on_demand' ? '?tools=on_demand' : ''}`;
          runToken = this.mcpHub.issueRunToken({
            runId: input.runId,
            workspaceId: validWorkspaceId,
            channelId: validChannelId,
            sessionId: input.sessionId,
            worktreeId: input.worktreePath ?? null,
            scenarioProfileId: scenario?.id ?? null,
            mcpMounts: enabledMounts,
            toolMode,
            ...(input.onMcpToolInvoked !== undefined
              ? { onToolInvoked: input.onMcpToolInvoked }
              : {}),
          });

          if (!mcpRefs.some((r) => r.id === DEFAULT_DELEGATE_MCP_HUB_SERVER_NAME)) {
            if (input.adapterId === 'codex') {
              mcpRefs.push({
                id: DEFAULT_DELEGATE_MCP_HUB_SERVER_NAME,
                transport: 'stdio',
                command: process.execPath,
                args: [resolveMcpStdioBridgePath()],
                env: {
                  AGENT_DELEGATE_MCP_URL: hubUrl,
                  AGENT_DELEGATE_MCP_RUN_TOKEN: runToken,
                },
                runToken,
              });
            } else {
              mcpRefs.push({
                id: DEFAULT_DELEGATE_MCP_HUB_SERVER_NAME,
                transport: 'streamable_http',
                url: hubUrl,
                headers: {
                  'X-Delegate-Run-Token': runToken,
                },
                runToken,
              });
            }
          }

          if (toolMode === 'on_demand') {
            allowedMcpTools.push(
              `mcp__${DEFAULT_DELEGATE_MCP_HUB_SERVER_NAME}__search_mcp_tools`,
              `mcp__${DEFAULT_DELEGATE_MCP_HUB_SERVER_NAME}__invoke_mcp_tool`,
              'search_mcp_tools',
              'invoke_mcp_tool',
            );
          } else {
            for (const mount of enabledMounts) {
              const allowedSet = resolveAllowedToolSet(mount);
              if (allowedSet === null) {
                allowedMcpTools.push(
                  `mcp__${DEFAULT_DELEGATE_MCP_HUB_SERVER_NAME}__${mount.name}__*`,
                  `${mount.name}__*`,
                );
              } else {
                for (const toolName of allowedSet) {
                  allowedMcpTools.push(
                    `mcp__${DEFAULT_DELEGATE_MCP_HUB_SERVER_NAME}__${mount.name}__${toolName}`,
                    `${mount.name}__${toolName}`,
                  );
                }
              }
            }
          }

          for (const mount of enabledMounts) {
            receiptMcps.push({
              mcpServerId: mount.mcpServerId,
              name: mount.name,
              enabledTools: [...mount.enabledTools],
              status: 'mounted',
              verifiedAt: null,
            });
          }
        }
      }
    }

    // 4. Construct MountOverlayInput (strictly under StatePaths.sessionsDir or sandboxesDir).
    const rootKind: SessionOverlayRootKind = input.rootKind ?? 'sandboxes';
    const overlayDir = resolveSessionOverlayDir(this.statePaths, input.sessionId, rootKind);
    const claudeConfigDir =
      input.adapterId === 'claude-code' ? path.join(overlayDir, 'claude-config') : null;

    const effectiveWorkspaceMemoryPath =
      input.workspaceMemoryPath ??
      (workspace !== null
        ? (workspace.memoryPath ?? resolveWorkspaceMemoryPath(this.statePaths, workspace.id))
        : validWorkspaceId !== null
          ? resolveWorkspaceMemoryPath(this.statePaths, validWorkspaceId)
          : undefined);
    const effectiveAgentMemoPath =
      input.agentMemoPath ??
      (role !== null
        ? (role.memoPath ?? resolveAgentMemoryPath(this.statePaths, role.id))
        : validRoleId !== null
          ? resolveAgentMemoryPath(this.statePaths, validRoleId)
          : undefined);

    const effectiveModel = input.model ?? role?.model ?? scenario?.modelOverride ?? undefined;
    const effectiveEffort =
      input.effort ?? role?.reasoningEffort ?? scenario?.effortOverride ?? undefined;
    const effectiveIsolationMode: IsolationMode =
      input.isolationMode ?? scenario?.isolationMode ?? 'worktree';

    const mountInput: MountOverlayInput = {
      sessionId: input.sessionId,
      rootKind,
      adapterId: input.adapterId,
      ...(input.workspaceBound !== false && input.cwd !== undefined ? { cwd: input.cwd } : {}),
      ...(input.systemPrompt !== undefined ? { systemPrompt: input.systemPrompt } : {}),
      ...(input.personaPrompt !== undefined ? { personaPrompt: input.personaPrompt } : {}),
      ...(validWorkspaceId !== null ? { workspaceId: validWorkspaceId } : {}),
      ...(effectiveWorkspaceMemoryPath !== undefined
        ? { workspaceMemoryPath: effectiveWorkspaceMemoryPath }
        : {}),
      ...(input.workspaceMemory !== undefined ? { workspaceMemory: input.workspaceMemory } : {}),
      ...(validRoleId !== null ? { rosterAgentId: validRoleId } : {}),
      ...(effectiveAgentMemoPath !== undefined ? { agentMemoPath: effectiveAgentMemoPath } : {}),
      ...(input.agentMemo !== undefined ? { agentMemo: input.agentMemo } : {}),
      ...(overlayMemoryBlocks.length > 0 ? { memoryBlocks: overlayMemoryBlocks } : {}),
      ...(input.extraInstructions !== undefined && input.extraInstructions.length > 0
        ? { extraInstructions: input.extraInstructions }
        : {}),
      ...(combinedSkillPaths.length > 0 ? { skillPaths: combinedSkillPaths } : {}),
      ...(mcpRefs.length > 0 ? { mcpRefs } : {}),
      ...(runToken !== null ? { runToken } : {}),
      ...(effectiveModel !== undefined ? { model: effectiveModel } : {}),
      ...(input.disableAllTools !== undefined ? { disableAllTools: input.disableAllTools } : {}),
      ...(input.readOnly !== undefined ? { readOnly: input.readOnly } : {}),
      ...(input.readOnlyExtraDirs !== undefined && input.readOnlyExtraDirs.length > 0
        ? { readOnlyExtraDirs: input.readOnlyExtraDirs }
        : {}),
      ...(input.trustMode !== undefined ? { trustMode: input.trustMode } : {}),
      ...(input.workspaceBound !== undefined ? { workspaceBound: input.workspaceBound } : {}),
      ...(input.mcpUrl !== undefined ? { mcpUrl: input.mcpUrl } : {}),
      ...(input.daemonMcpTransport !== undefined
        ? { daemonMcpTransport: input.daemonMcpTransport }
        : {}),
      ...(input.sessionMcpToken !== undefined ? { sessionMcpToken: input.sessionMcpToken } : {}),
      mcpServerName: 'agent-delegate',
      ...(input.daemonToken !== undefined ? { daemonToken: input.daemonToken } : {}),
      ...(input.baseEnv !== undefined ? { baseEnv: input.baseEnv } : {}),
      ...(input.extraEnv !== undefined ? { extraEnv: input.extraEnv } : {}),
      ...(input.userHomeDir !== undefined ? { userHomeDir: input.userHomeDir } : {}),
    };

    const ts = this.now();
    const memoryBytes = receiptMemoryBlocks.reduce((acc, item) => acc + item.bytes, 0);
    const initialReceipt = ContextDeliveryReceiptSchema.parse({
      runId: input.runId,
      workspaceId: validWorkspaceId,
      channelId: validChannelId,
      roleId: validRoleId,
      adapterId: input.adapterId,
      model: effectiveModel ?? null,
      effort: effectiveEffort ?? null,
      isolationMode: effectiveIsolationMode,
      overlayDir,
      claudeConfigDir,
      scenarioProfileId: scenario?.id ?? null,
      memoryBlocks: receiptMemoryBlocks,
      skills: receiptSkills,
      mcps: receiptMcps,
      worktreePath:
        input.worktreePath !== undefined
          ? input.worktreePath
          : input.workspaceBound !== false && input.cwd !== undefined
            ? input.cwd
            : null,
      snapshotId: toValidEntityIdOrNull(input.snapshotId),
      ...(warnings.length > 0 ? { warnings } : {}),
      summary: {
        memoryCount: receiptMemoryBlocks.length,
        memoryBytes,
        skillsMounted: receiptSkills.length,
        skillsVerified: 0,
        mcpsMounted: receiptMcps.length,
        mcpsVerified: 0,
      },
      generatedAt: ts,
      updatedAt: ts,
    });

    return {
      scenario,
      mountInput,
      initialReceipt,
      runToken,
      allowedMcpTools: Array.from(new Set(allowedMcpTools)),
      resolvedSkillRecords,
      resolvedSkillIdDirs: dedupedSkillIdDirs,
    };
  }
}
