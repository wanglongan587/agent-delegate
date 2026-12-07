import { randomUUID } from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import {
  type AgentMemo,
  AgentMemoSchema,
  CreateRosterAgentRequestSchema,
  EntityIdSchema,
  getUtf8ByteLength,
  ListRosterAgentsQuerySchema,
  MAX_MEMORY_MARKDOWN_BYTES,
  type McpServerRef,
  type RosterAgent,
  UpdateAgentMemoRequestSchema,
  UpdateRosterAgentRequestSchema,
} from '@agent-delegate/shared';
import type { EventBus } from '../bus/event-bus.js';
import {
  ensurePrivateDirectory,
  resolveAgentMemoryPath,
  type StatePaths,
} from '../config/index.js';
import type { RosterAgentsRepository } from '../db/repositories/roster-agents.js';
import type { SkillsIndexRepository } from '../db/repositories/skills-index.js';
import { DEFAULT_DAEMON_MCP_SERVER_NAME } from '../sandbox/mcp-config.js';
import {
  initializeEmptyMarkdownMemory,
  readMarkdownMemory,
  removeMemoryFileIfPresent,
  writeMarkdownMemory,
} from './memory-files.js';
import {
  DaemonServiceError,
  isSqliteForeignKeyError,
  isSqliteUniqueError,
} from './service-errors.js';

export interface RosterServiceOptions {
  readonly statePaths: StatePaths;
  readonly rosterRepo: RosterAgentsRepository;
  readonly skillsRepo: SkillsIndexRepository;
  readonly eventBus: EventBus;
  readonly idGenerator?: () => string;
  readonly now?: () => string;
}

export interface CreateRosterAgentServiceOptions {
  readonly id?: string;
  readonly isBuiltinPreset?: boolean;
  readonly emitEvents?: boolean;
}

export interface MutateRosterAgentServiceOptions {
  readonly emitEvents?: boolean;
}

function ensureAgentMemoryDirectoryHierarchy(statePaths: StatePaths): void {
  const stateParent = path.dirname(statePaths.stateDir);
  if (stateParent !== statePaths.stateDir) {
    fs.mkdirSync(stateParent, { recursive: true });
  }
  ensurePrivateDirectory(statePaths.stateDir);
  ensurePrivateDirectory(statePaths.memoriesDir);
  ensurePrivateDirectory(statePaths.agentMemoriesDir);
}

function isPlainObject(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function extractOversizedMemoError(rawInput: unknown): DaemonServiceError | null {
  if (!isPlainObject(rawInput)) {
    return null;
  }
  const content = rawInput['contentMarkdown'];
  if (typeof content !== 'string') {
    return null;
  }
  const byteLength = getUtf8ByteLength(content);
  if (byteLength > MAX_MEMORY_MARKDOWN_BYTES) {
    return new DaemonServiceError(
      400,
      'MEMORY_TOO_LARGE',
      `Agent memo exceeds maximum allowed size (${MAX_MEMORY_MARKDOWN_BYTES} bytes).`,
      { details: { maxBytes: MAX_MEMORY_MARKDOWN_BYTES, actualBytes: byteLength } },
    );
  }
  return null;
}

export class RosterService {
  private readonly statePaths: StatePaths;
  private readonly rosterRepo: RosterAgentsRepository;
  private readonly skillsRepo: SkillsIndexRepository;
  private readonly eventBus: EventBus;
  private readonly idGenerator: () => string;
  private readonly now: () => string;

  constructor(options: RosterServiceOptions) {
    this.statePaths = options.statePaths;
    this.rosterRepo = options.rosterRepo;
    this.skillsRepo = options.skillsRepo;
    this.eventBus = options.eventBus;
    this.idGenerator = options.idGenerator ?? (() => `agent_${randomUUID()}`);
    this.now = options.now ?? (() => new Date().toISOString());
  }

  listAgents(query?: unknown): RosterAgent[] {
    if (query === undefined) {
      return this.rosterRepo.list();
    }
    const parsed = ListRosterAgentsQuerySchema.safeParse(query);
    if (!parsed.success) {
      throw new DaemonServiceError(400, 'INVALID_QUERY', 'Invalid list roster agents query.', {
        details: parsed.error.issues,
      });
    }
    return this.rosterRepo.list({
      enabledOnly: parsed.data.enabledOnly,
      adapterId: parsed.data.adapterId,
    });
  }

  getAgent(id: string): RosterAgent {
    const parsedId = EntityIdSchema.safeParse(id);
    if (!parsedId.success) {
      throw new DaemonServiceError(400, 'INVALID_ID', `Invalid roster agent id "${String(id)}".`, {
        details: parsedId.error.issues,
      });
    }
    const agent = this.rosterRepo.findById(parsedId.data);
    if (agent === null) {
      throw new DaemonServiceError(
        404,
        'ROSTER_AGENT_NOT_FOUND',
        `RosterAgent "${parsedId.data}" not found.`,
      );
    }
    return agent;
  }

  createAgent(rawInput: unknown, opts?: CreateRosterAgentServiceOptions): RosterAgent {
    const parsed = CreateRosterAgentRequestSchema.safeParse(rawInput);
    if (!parsed.success) {
      throw new DaemonServiceError(400, 'INVALID_BODY', 'Invalid create roster agent request.', {
        details: parsed.error.issues,
      });
    }

    const input = parsed.data;
    const skillIds = this.validateAndDeduplicateSkillIds(input.skillIds);
    this.validateMcpRefs(input.mcpRefs);

    let id: string;
    if (opts?.id !== undefined) {
      const parsedId = EntityIdSchema.safeParse(opts.id);
      if (!parsedId.success) {
        throw new DaemonServiceError(400, 'INVALID_ID', `Invalid roster agent id "${opts.id}".`, {
          details: parsedId.error.issues,
        });
      }
      id = parsedId.data;
    } else {
      id = EntityIdSchema.parse(this.idGenerator());
    }

    ensureAgentMemoryDirectoryHierarchy(this.statePaths);
    const memoPath = resolveAgentMemoryPath(this.statePaths, id);
    initializeEmptyMarkdownMemory(memoPath);

    const createdAt = this.now();
    let agent: RosterAgent;
    try {
      agent = this.rosterRepo.create({
        id,
        displayName: input.displayName,
        avatar: input.avatar ?? null,
        monogram: input.monogram ?? null,
        ...(input.domain !== undefined ? { domain: input.domain } : {}),
        ...(input.canDelegate !== undefined ? { canDelegate: input.canDelegate } : {}),
        specialtySummary: input.specialtySummary,
        adapterId: input.adapterId,
        model: input.model ?? null,
        reasoningEffort: input.reasoningEffort ?? null,
        personaPrompt: input.personaPrompt,
        skillIds,
        mcpRefs: input.mcpRefs,
        defaultTrustMode: input.defaultTrustMode,
        memoPath,
        isBuiltinPreset: opts?.isBuiltinPreset ?? false,
        enabled: input.enabled,
        createdAt,
        updatedAt: createdAt,
      });
    } catch (err) {
      if (isSqliteUniqueError(err)) {
        throw new DaemonServiceError(
          409,
          'ROSTER_AGENT_CONFLICT',
          `RosterAgent "${id}" already exists.`,
          { cause: err },
        );
      }
      throw err;
    }

    if (opts?.emitEvents !== false) {
      this.eventBus.publish({
        event_type: 'roster_agent.created',
        workspace_id: null,
        created_at: createdAt,
        payload: { agent },
      });
    }

    return agent;
  }

  updateAgent(
    id: string,
    rawPatch: unknown,
    opts?: MutateRosterAgentServiceOptions,
  ): RosterAgent {
    const existing = this.getAgent(id);
    const parsed = UpdateRosterAgentRequestSchema.safeParse(rawPatch);
    if (!parsed.success) {
      throw new DaemonServiceError(400, 'INVALID_BODY', 'Invalid update roster agent request.', {
        details: parsed.error.issues,
      });
    }

    const patch = parsed.data;
    const skillIds =
      patch.skillIds !== undefined ? this.validateAndDeduplicateSkillIds(patch.skillIds) : undefined;
    if (patch.mcpRefs !== undefined) {
      this.validateMcpRefs(patch.mcpRefs);
    }

    const updatedAt = this.now();
    const updated = this.rosterRepo.update(existing.id, {
      ...(patch.displayName !== undefined ? { displayName: patch.displayName } : {}),
      ...(patch.avatar !== undefined ? { avatar: patch.avatar } : {}),
      ...(patch.monogram !== undefined ? { monogram: patch.monogram } : {}),
      ...(patch.domain !== undefined ? { domain: patch.domain } : {}),
      ...(patch.canDelegate !== undefined ? { canDelegate: patch.canDelegate } : {}),
      ...(patch.specialtySummary !== undefined ? { specialtySummary: patch.specialtySummary } : {}),
      ...(patch.adapterId !== undefined ? { adapterId: patch.adapterId } : {}),
      ...(patch.model !== undefined ? { model: patch.model } : {}),
      ...(patch.reasoningEffort !== undefined ? { reasoningEffort: patch.reasoningEffort } : {}),
      ...(patch.personaPrompt !== undefined ? { personaPrompt: patch.personaPrompt } : {}),
      ...(skillIds !== undefined ? { skillIds } : {}),
      ...(patch.mcpRefs !== undefined ? { mcpRefs: patch.mcpRefs } : {}),
      ...(patch.defaultTrustMode !== undefined ? { defaultTrustMode: patch.defaultTrustMode } : {}),
      ...(patch.enabled !== undefined ? { enabled: patch.enabled } : {}),
      updatedAt,
    });

    if (updated === null) {
      throw new DaemonServiceError(
        404,
        'ROSTER_AGENT_NOT_FOUND',
        `RosterAgent "${existing.id}" not found.`,
      );
    }

    if (opts?.emitEvents !== false) {
      this.eventBus.publish({
        event_type: 'roster_agent.updated',
        workspace_id: null,
        created_at: updated.updatedAt,
        payload: { agent: updated },
      });
    }

    return updated;
  }

  deleteAgent(
    id: string,
    opts?: MutateRosterAgentServiceOptions,
  ): { id: string; deleted: true } {
    const existing = this.getAgent(id);

    let deleted: boolean;
    try {
      deleted = this.rosterRepo.delete(existing.id);
    } catch (err) {
      if (isSqliteForeignKeyError(err)) {
        throw new DaemonServiceError(
          409,
          'ROSTER_AGENT_IN_USE',
          `RosterAgent "${existing.id}" is still referenced by messages, execution plans, or subtasks.`,
          { cause: err },
        );
      }
      throw err;
    }

    if (!deleted) {
      throw new DaemonServiceError(
        404,
        'ROSTER_AGENT_NOT_FOUND',
        `RosterAgent "${existing.id}" not found.`,
      );
    }

    const memoPath = existing.memoPath ?? resolveAgentMemoryPath(this.statePaths, existing.id);
    removeMemoryFileIfPresent(memoPath, this.statePaths.agentMemoriesDir);

    if (opts?.emitEvents !== false) {
      this.eventBus.publish({
        event_type: 'roster_agent.deleted',
        workspace_id: null,
        created_at: this.now(),
        payload: { rosterAgentId: existing.id },
      });
    }

    return { id: existing.id, deleted: true };
  }

  getAgentMemo(id: string): AgentMemo {
    const agent = this.getAgent(id);
    const filePath = agent.memoPath ?? resolveAgentMemoryPath(this.statePaths, agent.id);
    const { contentMarkdown, updatedAt } = readMarkdownMemory(filePath);

    return AgentMemoSchema.parse({
      rosterAgentId: agent.id,
      filePath,
      contentMarkdown,
      updatedAt: updatedAt ?? agent.updatedAt,
    });
  }

  updateAgentMemo(id: string, rawInput: unknown): AgentMemo {
    const agent = this.getAgent(id);
    const oversizedErr = extractOversizedMemoError(rawInput);
    if (oversizedErr !== null) {
      throw oversizedErr;
    }

    const parsed = UpdateAgentMemoRequestSchema.safeParse(rawInput);
    if (!parsed.success) {
      throw new DaemonServiceError(400, 'INVALID_BODY', 'Invalid update agent memo request.', {
        details: parsed.error.issues,
      });
    }

    ensureAgentMemoryDirectoryHierarchy(this.statePaths);
    const filePath = agent.memoPath ?? resolveAgentMemoryPath(this.statePaths, agent.id);
    const writtenAt = writeMarkdownMemory(filePath, parsed.data.contentMarkdown);

    const memo = AgentMemoSchema.parse({
      rosterAgentId: agent.id,
      filePath,
      contentMarkdown: parsed.data.contentMarkdown,
      updatedAt: writtenAt,
    });

    this.eventBus.publish({
      event_type: 'roster_agent.memo_updated',
      workspace_id: null,
      created_at: writtenAt,
      payload: { memo },
    });

    return memo;
  }

  private validateAndDeduplicateSkillIds(skillIds: readonly string[]): string[] {
    const deduped = Array.from(new Set(skillIds));
    for (const skillId of deduped) {
      const skill = this.skillsRepo.findById(skillId);
      if (skill === null) {
        throw new DaemonServiceError(
          400,
          'UNKNOWN_SKILL',
          `Unknown skill id "${skillId}".`,
          { details: { skillId } },
        );
      }
    }
    return deduped;
  }

  private validateMcpRefs(mcpRefs: readonly McpServerRef[]): void {
    const seen = new Set<string>();
    for (const ref of mcpRefs) {
      if (ref.id === DEFAULT_DAEMON_MCP_SERVER_NAME) {
        throw new DaemonServiceError(
          400,
          'INVALID_MCP_REF',
          `External MCP server ref id cannot shadow reserved daemon server name "${DEFAULT_DAEMON_MCP_SERVER_NAME}".`,
          { details: { id: ref.id } },
        );
      }
      if (seen.has(ref.id)) {
        throw new DaemonServiceError(
          400,
          'INVALID_MCP_REF',
          `Duplicate external MCP server ref id "${ref.id}".`,
          { details: { id: ref.id } },
        );
      }
      seen.add(ref.id);
    }
  }
}
