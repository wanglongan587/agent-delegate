import { ErrorCode, McpError } from '@modelcontextprotocol/sdk/types.js';
import {
  buildMcpPoolKey,
  closeMcpPoolEntry,
  computeMcpConfigHash,
  connectMcpPoolEntry,
  isMcpConnectionCrashError,
  normalizeMcpCallToolResult,
  normalizeMcpInputSchema,
  type PoolEntry,
  type ServerRuntimeRecord,
} from './mcp-pool-entry.js';
import {
  buildSanitizedMcpStdioEnv,
  defaultMcpExecFileFn,
  defaultMcpKillFn,
  McpPoolError,
} from './mcp-stdio-transport.js';
import type {
  McpAssetServer,
  McpHubPoolLike,
  McpHubServerRuntimeStatus,
  McpPoolAcquireScope,
  McpPoolExecFileFn,
  McpPoolKillFn,
  McpPoolOptions,
  McpToolCallResult,
  McpToolDescriptor,
} from './types.js';

export const DEFAULT_MAX_STATELESS_PROCESSES = 16;
export const DEFAULT_MCP_IDLE_TIMEOUT_MS = 600_000;
export const DEFAULT_MCP_STOP_GRACE_MS = 3_000;
export const DEFAULT_TOOL_CACHE_TTL_MS = 60_000;
export const DEFAULT_MCP_REQUEST_TIMEOUT_MS = 30_000;

export class McpPool implements McpHubPoolLike {
  private readonly serversRepo?: McpPoolOptions['serversRepo'];
  private readonly resolveServerFn?: McpPoolOptions['resolveServer'];
  private readonly listServersFn?: McpPoolOptions['listServers'];
  private readonly baseEnv: NodeJS.ProcessEnv;
  private readonly staticDaemonToken?: string;
  private readonly getDaemonTokenFn?: () => string | undefined;
  private readonly getInternalRunTokensFn?: () => readonly string[];
  private readonly maxStatelessProcesses: number;
  private readonly idleTimeoutMs: number;
  private readonly stopGraceMs: number;
  private readonly toolCacheTtlMs: number;
  private readonly requestTimeoutMs: number;
  private readonly platform: NodeJS.Platform;
  private readonly execFileFn: McpPoolExecFileFn;
  private readonly killFn: McpPoolKillFn;
  private readonly clientInfo: { readonly name: string; readonly version: string };

  private readonly entries = new Map<string, PoolEntry>();
  private readonly inFlightConnects = new Map<string, Promise<PoolEntry>>();
  private readonly reapPromises = new Map<string, Promise<void>>();
  private readonly knownServers = new Map<string, McpAssetServer>();
  private readonly runtimeRecords = new Map<string, ServerRuntimeRecord>();
  private gcTimer: ReturnType<typeof setInterval> | null = null;
  private closed = false;
  private closeAllPromise: Promise<void> | null = null;

  constructor(options: McpPoolOptions = {}) {
    this.serversRepo = options.serversRepo;
    this.resolveServerFn = options.resolveServer;
    this.listServersFn = options.listServers;
    if (options.servers) {
      for (const s of options.servers) {
        this.knownServers.set(s.id, s);
      }
    }
    this.baseEnv = options.baseEnv ?? process.env;
    this.staticDaemonToken = options.daemonToken;
    this.getDaemonTokenFn = options.getDaemonToken;
    this.getInternalRunTokensFn = options.getInternalRunTokens;
    this.maxStatelessProcesses = Math.max(
      1,
      Math.floor(options.maxStatelessProcesses ?? DEFAULT_MAX_STATELESS_PROCESSES),
    );
    this.idleTimeoutMs = Math.max(
      0,
      Math.floor(options.idleTimeoutMs ?? DEFAULT_MCP_IDLE_TIMEOUT_MS),
    );
    this.stopGraceMs = Math.max(0, Math.floor(options.stopGraceMs ?? DEFAULT_MCP_STOP_GRACE_MS));
    this.toolCacheTtlMs = Math.max(
      0,
      Math.floor(options.toolCacheTtlMs ?? DEFAULT_TOOL_CACHE_TTL_MS),
    );
    this.requestTimeoutMs = Math.max(
      100,
      Math.floor(options.requestTimeoutMs ?? DEFAULT_MCP_REQUEST_TIMEOUT_MS),
    );
    this.platform = options.platform ?? process.platform;
    this.execFileFn = options.execFileFn ?? defaultMcpExecFileFn;
    this.killFn = options.killFn ?? defaultMcpKillFn;
    this.clientInfo = options.clientInfo ?? { name: 'agent-delegate-mcp-hub', version: '1.0.0' };

    if (this.idleTimeoutMs > 0) {
      const intervalMs =
        options.gcIntervalMs !== undefined
          ? Math.max(5, Math.floor(options.gcIntervalMs))
          : Math.max(10, Math.min(Math.floor(this.idleTimeoutMs / 2), 30_000));
      this.gcTimer = setInterval(() => {
        void this.runIdleGc();
      }, intervalMs);
      this.gcTimer.unref?.();
    }
  }

  private resolveDaemonToken(): string | undefined {
    const dynamic = this.getDaemonTokenFn?.();
    if (typeof dynamic === 'string' && dynamic.length > 0) {
      return dynamic;
    }
    return this.staticDaemonToken;
  }

  private async resolveServer(serverId: string): Promise<McpAssetServer> {
    let server: McpAssetServer | null;
    if (this.resolveServerFn !== undefined) {
      server = await this.resolveServerFn(serverId);
    } else if (this.serversRepo !== undefined) {
      server = this.serversRepo.findById(serverId);
    } else {
      server = this.knownServers.get(serverId) ?? null;
    }

    if (server === null) {
      throw new McpPoolError(ErrorCode.InvalidParams, `MCP server "${serverId}" was not found.`);
    }

    this.knownServers.set(server.id, server);
    this.ensureRuntimeRecord(server);

    if (!server.enabled) {
      throw new McpPoolError(ErrorCode.InvalidParams, `MCP server "${server.name}" is disabled.`);
    }
    return server;
  }

  private ensureRuntimeRecord(server: McpAssetServer): ServerRuntimeRecord {
    let record = this.runtimeRecords.get(server.id);
    if (record === undefined) {
      record = {
        serverId: server.id,
        name: server.name,
        lastUsedAt: null,
        lastError: null,
      };
      this.runtimeRecords.set(server.id, record);
    } else {
      record.name = server.name;
    }
    return record;
  }

  buildSanitizedStdioEnv(server: McpAssetServer): Record<string, string> {
    return buildSanitizedMcpStdioEnv({
      server,
      baseEnv: this.baseEnv,
      platform: this.platform,
      daemonToken: this.resolveDaemonToken(),
      internalRunTokens: this.getInternalRunTokensFn?.() ?? [],
    });
  }

  private touchEntry(entry: PoolEntry): void {
    entry.lastUsedAt = Date.now();
    if (this.entries.get(entry.poolKey) === entry) {
      this.entries.delete(entry.poolKey);
      this.entries.set(entry.poolKey, entry);
    }
    const record = this.ensureRuntimeRecord(entry.server);
    record.lastUsedAt = new Date(entry.lastUsedAt).toISOString();
    record.lastError = null;
  }

  private async evictStatelessIfNeeded(
    incomingPoolKey: string,
    serverId: string,
    envHash: string,
  ): Promise<void> {
    const superseded: PoolEntry[] = [];
    for (const [key, entry] of this.entries.entries()) {
      if (
        entry.lifecycle === 'stateless' &&
        entry.server.id === serverId &&
        entry.envHash !== envHash &&
        key !== incomingPoolKey
      ) {
        superseded.push(entry);
      }
    }
    for (const oldEntry of superseded) {
      this.entries.delete(oldEntry.poolKey);
      await closeMcpPoolEntry(oldEntry);
    }

    while (this.countStatelessEntries() >= this.maxStatelessProcesses) {
      let victim: PoolEntry | null = null;
      for (const entry of this.entries.values()) {
        if (entry.lifecycle === 'stateless' && entry.inUseCount === 0) {
          victim = entry;
          break;
        }
      }
      if (victim === null) {
        for (const entry of this.entries.values()) {
          if (entry.lifecycle === 'stateless') {
            victim = entry;
            break;
          }
        }
      }
      if (victim === null) {
        break;
      }
      this.entries.delete(victim.poolKey);
      await closeMcpPoolEntry(victim);
    }
  }

  private countStatelessEntries(): number {
    let count = 0;
    for (const entry of this.entries.values()) {
      if (entry.lifecycle === 'stateless') {
        count += 1;
      }
    }
    return count;
  }

  private handleEntryCrash(entry: PoolEntry, reason: string): void {
    entry.dead = true;
    entry.cachedTools = null;
    if (this.entries.get(entry.poolKey) === entry) {
      this.entries.delete(entry.poolKey);
    }
    const record = this.ensureRuntimeRecord(entry.server);
    record.lastError = reason;
    void closeMcpPoolEntry(entry);
  }

  private async createPoolEntry(
    server: McpAssetServer,
    poolKey: string,
    envHash: string,
    sessionId: string | null,
    worktreeId: string | null,
    stdioEnv: Record<string, string> | undefined,
  ): Promise<PoolEntry> {
    if (this.closed) {
      throw new McpPoolError(ErrorCode.ConnectionClosed, 'McpPool is closed.');
    }

    const entry = await connectMcpPoolEntry({
      server,
      poolKey,
      envHash,
      sessionId,
      worktreeId,
      stdioEnv:
        stdioEnv ?? (server.transport === 'stdio' ? this.buildSanitizedStdioEnv(server) : {}),
      baseEnv: this.baseEnv,
      stopGraceMs: this.stopGraceMs,
      platform: this.platform,
      execFileFn: this.execFileFn,
      killFn: this.killFn,
      clientInfo: this.clientInfo,
      requestTimeoutMs: this.requestTimeoutMs,
      recordRuntimeError: (msg) => {
        const record = this.ensureRuntimeRecord(server);
        record.lastError = msg;
      },
      onUnexpectedClose: (crashed, reason) => {
        this.handleEntryCrash(crashed, reason);
      },
    });

    if (server.lifecycle === 'stateless') {
      await this.evictStatelessIfNeeded(poolKey, server.id, envHash);
    }

    if (this.closed) {
      await closeMcpPoolEntry(entry);
      throw new McpPoolError(ErrorCode.ConnectionClosed, 'McpPool closed during connection.');
    }

    this.entries.set(poolKey, entry);
    this.touchEntry(entry);
    return entry;
  }

  private async acquireEntry(serverId: string, scope?: McpPoolAcquireScope): Promise<PoolEntry> {
    if (this.closed) {
      throw new McpPoolError(ErrorCode.ConnectionClosed, 'McpPool is closed.');
    }

    const server = await this.resolveServer(serverId);
    const stdioEnv = server.transport === 'stdio' ? this.buildSanitizedStdioEnv(server) : undefined;
    const envHash = computeMcpConfigHash(server, this.baseEnv, stdioEnv);
    const { poolKey, sessionId, worktreeId } = buildMcpPoolKey(server, envHash, scope);

    const existing = this.entries.get(poolKey);
    if (existing !== undefined && !existing.dead && !existing.closing) {
      this.touchEntry(existing);
      return existing;
    }

    const inFlight = this.inFlightConnects.get(poolKey);
    if (inFlight !== undefined) {
      const joined = await inFlight;
      if (joined.dead || joined.closing) {
        throw new McpPoolError(
          ErrorCode.ConnectionClosed,
          `MCP server "${server.name}" closed during connect.`,
        );
      }
      this.touchEntry(joined);
      return joined;
    }

    const connectPromise = this.createPoolEntry(
      server,
      poolKey,
      envHash,
      sessionId,
      worktreeId,
      stdioEnv,
    ).finally(() => {
      if (this.inFlightConnects.get(poolKey) === connectPromise) {
        this.inFlightConnects.delete(poolKey);
      }
    });

    this.inFlightConnects.set(poolKey, connectPromise);
    return connectPromise;
  }

  async listServerTools(
    serverId: string,
    scope?: McpPoolAcquireScope,
  ): Promise<McpToolDescriptor[]> {
    const entry = await this.acquireEntry(serverId, scope);
    const now = Date.now();
    if (
      entry.cachedTools !== null &&
      this.toolCacheTtlMs > 0 &&
      now - entry.toolsCachedAt < this.toolCacheTtlMs
    ) {
      this.touchEntry(entry);
      return entry.cachedTools;
    }

    entry.inUseCount += 1;
    try {
      const descriptors: McpToolDescriptor[] = [];
      let cursor: string | undefined;
      do {
        const res = await entry.client.listTools(cursor !== undefined ? { cursor } : undefined, {
          timeout: this.requestTimeoutMs,
        });
        for (const tool of res.tools) {
          descriptors.push({
            serverId: entry.server.id,
            serverName: entry.server.name,
            name: tool.name,
            ...(tool.title !== undefined ? { title: tool.title } : {}),
            ...(tool.description !== undefined ? { description: tool.description } : {}),
            inputSchema: normalizeMcpInputSchema(tool.inputSchema),
            ...(tool.outputSchema !== undefined
              ? { outputSchema: normalizeMcpInputSchema(tool.outputSchema) }
              : {}),
            ...(tool.annotations !== undefined
              ? { annotations: tool.annotations as Record<string, unknown> }
              : {}),
            ...(tool._meta !== undefined ? { _meta: tool._meta } : {}),
          });
        }
        cursor = res.nextCursor;
      } while (cursor !== undefined && cursor.length > 0);

      entry.cachedTools = descriptors;
      entry.toolsCachedAt = Date.now();
      this.touchEntry(entry);
      return descriptors;
    } catch (err) {
      if (isMcpConnectionCrashError(err, entry)) {
        const message = err instanceof Error ? err.message : String(err);
        const summary = entry.stdioTransport?.getExitSummary() ?? '';
        const reason = summary ? `${message} (${summary})` : message;
        this.handleEntryCrash(entry, reason);
        throw new McpPoolError(
          ErrorCode.ConnectionClosed,
          `MCP server "${entry.server.name}" crashed while listing tools: ${reason}`,
        );
      }
      throw err;
    } finally {
      entry.inUseCount = Math.max(0, entry.inUseCount - 1);
    }
  }

  async callServerTool(
    serverId: string,
    toolName: string,
    args: Record<string, unknown> = {},
    scope?: McpPoolAcquireScope,
  ): Promise<McpToolCallResult> {
    const entry = await this.acquireEntry(serverId, scope);
    entry.inUseCount += 1;
    try {
      const result = await entry.client.callTool({ name: toolName, arguments: args }, undefined, {
        timeout: this.requestTimeoutMs,
      });
      this.touchEntry(entry);
      return normalizeMcpCallToolResult(result);
    } catch (err) {
      if (isMcpConnectionCrashError(err, entry)) {
        const message = err instanceof Error ? err.message : String(err);
        const summary = entry.stdioTransport?.getExitSummary() ?? '';
        const reason = summary ? `${message} (${summary})` : message;
        this.handleEntryCrash(entry, reason);
        throw new McpPoolError(
          ErrorCode.ConnectionClosed,
          `MCP server "${entry.server.name}" crashed during tool call "${toolName}": ${reason}`,
        );
      }
      if (err instanceof McpError) {
        throw err;
      }
      throw new McpPoolError(
        ErrorCode.InternalError,
        err instanceof Error ? err.message : String(err),
      );
    } finally {
      entry.inUseCount = Math.max(0, entry.inUseCount - 1);
    }
  }

  async runIdleGc(nowMs: number = Date.now()): Promise<number> {
    if (this.idleTimeoutMs <= 0) {
      return 0;
    }
    const expired: PoolEntry[] = [];
    for (const entry of this.entries.values()) {
      if (
        entry.lifecycle === 'stateless' &&
        entry.inUseCount === 0 &&
        nowMs - entry.lastUsedAt >= this.idleTimeoutMs
      ) {
        expired.push(entry);
      }
    }
    for (const entry of expired) {
      this.entries.delete(entry.poolKey);
    }
    await Promise.allSettled(expired.map((entry) => closeMcpPoolEntry(entry)));
    return expired.length;
  }

  private async reapSessionScopedEntries(
    reapKey: string,
    matches: (entry: PoolEntry) => boolean,
  ): Promise<void> {
    const existing = this.reapPromises.get(reapKey);
    if (existing !== undefined) {
      return existing;
    }

    const promise = (async () => {
      const pending = [...this.inFlightConnects.entries()]
        .filter(([k]) => k.startsWith('session:'))
        .map(([, p]) => p);
      if (pending.length > 0) {
        await Promise.allSettled(pending);
      }

      const targets: PoolEntry[] = [];
      for (const entry of this.entries.values()) {
        if (entry.lifecycle === 'session_scoped' && matches(entry)) {
          targets.push(entry);
        }
      }
      for (const entry of targets) {
        this.entries.delete(entry.poolKey);
      }
      await Promise.allSettled(targets.map((entry) => closeMcpPoolEntry(entry)));
    })().finally(() => {
      if (this.reapPromises.get(reapKey) === promise) {
        this.reapPromises.delete(reapKey);
      }
    });

    this.reapPromises.set(reapKey, promise);
    return promise;
  }

  async reapSession(sessionId: string): Promise<void> {
    const cleanId = sessionId.trim();
    if (cleanId.length === 0) {
      return;
    }
    return this.reapSessionScopedEntries(
      `session:${cleanId}`,
      (entry) => entry.sessionId === cleanId || entry.poolKey.endsWith(`:${cleanId}`),
    );
  }

  async reapWorktree(worktreeId: string): Promise<void> {
    const cleanId = worktreeId.trim();
    if (cleanId.length === 0) {
      return;
    }
    return this.reapSessionScopedEntries(
      `worktree:${cleanId}`,
      (entry) => entry.worktreeId === cleanId || entry.poolKey.endsWith(`:${cleanId}`),
    );
  }

  async invalidateServer(serverId: string): Promise<void> {
    const targets: PoolEntry[] = [];
    for (const entry of this.entries.values()) {
      if (entry.server.id === serverId) {
        targets.push(entry);
      }
    }
    for (const entry of targets) {
      this.entries.delete(entry.poolKey);
    }
    await Promise.allSettled(targets.map((entry) => closeMcpPoolEntry(entry)));
  }

  getActiveInstanceCount(serverId?: string): number {
    let count = 0;
    for (const entry of this.entries.values()) {
      if (
        !entry.dead &&
        !entry.closing &&
        (serverId === undefined || entry.server.id === serverId)
      ) {
        count += 1;
      }
    }
    return count;
  }

  getServerStatuses(): McpHubServerRuntimeStatus[] {
    const configured =
      this.listServersFn !== undefined
        ? this.listServersFn()
        : this.serversRepo !== undefined
          ? this.serversRepo.list()
          : [...this.knownServers.values()];

    const seenIds = new Set<string>();
    const statuses: McpHubServerRuntimeStatus[] = [];

    for (const server of configured) {
      seenIds.add(server.id);
      this.knownServers.set(server.id, server);
      const record = this.ensureRuntimeRecord(server);
      const activeInstances = this.getActiveInstanceCount(server.id);
      let state: McpHubServerRuntimeStatus['state'];
      if (!server.enabled) {
        state = 'disabled';
      } else if (activeInstances > 0) {
        state = 'running';
      } else if (record.lastError !== null) {
        state = 'error';
      } else {
        state = 'idle';
      }
      statuses.push({
        serverId: server.id,
        name: server.name,
        state,
        activeInstances,
        lastUsedAt: record.lastUsedAt,
        lastError: record.lastError,
      });
    }

    for (const [serverId, record] of this.runtimeRecords.entries()) {
      if (seenIds.has(serverId)) {
        continue;
      }
      const activeInstances = this.getActiveInstanceCount(serverId);
      const state: McpHubServerRuntimeStatus['state'] =
        activeInstances > 0 ? 'running' : record.lastError !== null ? 'error' : 'idle';
      statuses.push({
        serverId,
        name: record.name,
        state,
        activeInstances,
        lastUsedAt: record.lastUsedAt,
        lastError: record.lastError,
      });
    }

    return statuses;
  }

  async closeAll(): Promise<void> {
    if (this.closeAllPromise !== null) {
      return this.closeAllPromise;
    }

    this.closed = true;
    if (this.gcTimer !== null) {
      clearInterval(this.gcTimer);
      this.gcTimer = null;
    }

    this.closeAllPromise = (async () => {
      const pendingConnects = [...this.inFlightConnects.values()];
      if (pendingConnects.length > 0) {
        await Promise.allSettled(pendingConnects);
      }

      const pendingReaps = [...this.reapPromises.values()];
      if (pendingReaps.length > 0) {
        await Promise.allSettled(pendingReaps);
      }

      const activeEntries = [...this.entries.values()];
      this.entries.clear();
      await Promise.allSettled(activeEntries.map((entry) => closeMcpPoolEntry(entry)));
    })();

    return this.closeAllPromise;
  }
}
