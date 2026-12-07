import { type ChildProcessByStdio, execFile, spawn } from 'node:child_process';
import crypto from 'node:crypto';
import type { Readable, Writable } from 'node:stream';
import {
  type McpAssetServer,
  type McpHubServerRuntimeStatus,
} from '@agent-delegate/shared';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StreamableHTTPClientTransport } from '@modelcontextprotocol/sdk/client/streamableHttp.js';
import { ReadBuffer, serializeMessage } from '@modelcontextprotocol/sdk/shared/stdio.js';
import type { Transport } from '@modelcontextprotocol/sdk/shared/transport.js';
import { ErrorCode, type JSONRPCMessage, McpError } from '@modelcontextprotocol/sdk/types.js';
import { FORBIDDEN_TOKEN_ENV_KEYS, sanitizeSecretEnv } from '../overlay/env-sanitizer.js';
import { resolveSpawnTarget } from '../supervisor/win32-spawn.js';
import type {
  McpHubPoolLike,
  McpPoolAcquireScope,
  McpPoolExecFileFn,
  McpPoolKillFn,
  McpPoolOptions,
  McpToolCallResult,
  McpToolContentBlock,
  McpToolDescriptor,
  McpToolInputSchema,
} from './types.js';

export const DEFAULT_MAX_STATELESS_PROCESSES = 16;
export const DEFAULT_MCP_IDLE_TIMEOUT_MS = 600_000;
export const DEFAULT_MCP_STOP_GRACE_MS = 3_000;
export const DEFAULT_TOOL_CACHE_TTL_MS = 60_000;
export const DEFAULT_MCP_REQUEST_TIMEOUT_MS = 30_000;

const MAX_STDERR_TAIL_BYTES = 4096;

const FORBIDDEN_TOKEN_ENV_KEYS_LOWER = new Set(
  FORBIDDEN_TOKEN_ENV_KEYS.map((key) => key.toLowerCase()),
);

const SAFE_OS_BASELINE_ENV_KEYS = [
  'APPDATA',
  'COMSPEC',
  'HOME',
  'HOMEDRIVE',
  'HOMEPATH',
  'LANG',
  'LC_ALL',
  'LC_CTYPE',
  'LOCALAPPDATA',
  'LOGNAME',
  'NODE_ENV',
  'NODE_EXTRA_CA_CERTS',
  'PATH',
  'PATHEXT',
  'PROCESSOR_ARCHITECTURE',
  'PROGRAMFILES',
  'PROGRAMFILES(X86)',
  'SHELL',
  'SSL_CERT_DIR',
  'SSL_CERT_FILE',
  'SYSTEMDRIVE',
  'SYSTEMROOT',
  'TEMP',
  'TERM',
  'TMP',
  'TMPDIR',
  'USER',
  'USERNAME',
  'USERPROFILE',
  'WINDIR',
] as const;

const SAFE_OS_BASELINE_ENV_KEYS_LOWER = new Set(
  SAFE_OS_BASELINE_ENV_KEYS.map((key) => key.toLowerCase()),
);

export class McpPoolError extends Error {
  readonly code: number;

  constructor(code: number, message: string) {
    super(message);
    this.name = 'McpPoolError';
    this.code = code;
  }
}

function getEnvCaseInsensitive(env: NodeJS.ProcessEnv, key: string): string | undefined {
  if (typeof env[key] === 'string') {
    return env[key];
  }
  const lower = key.toLowerCase();
  for (const [k, v] of Object.entries(env)) {
    if (k.toLowerCase() === lower && typeof v === 'string') {
      return v;
    }
  }
  return undefined;
}

function defaultKillFn(pid: number, signal: NodeJS.Signals): void {
  try {
    process.kill(pid, signal);
  } catch {
    // Ignore ESRCH / EPERM when process already exited.
  }
}

function defaultExecFileFn(
  file: string,
  args: readonly string[],
  options: { windowsHide?: boolean; timeout?: number },
  callback: (err: Error | null) => void,
): void {
  execFile(file, [...args], options, (err) => callback(err));
}

function sleepWithCleanup(ms: number): Promise<void> {
  return new Promise((resolve) => {
    const timer = setTimeout(resolve, ms);
    timer.unref?.();
  });
}

export interface ManagedStdioTransportOptions {
  readonly command: string;
  readonly args: readonly string[];
  readonly env: Record<string, string>;
  readonly stopGraceMs: number;
  readonly platform: NodeJS.Platform;
  readonly execFileFn: McpPoolExecFileFn;
  readonly killFn: McpPoolKillFn;
}

/**
 * Stdio MCP client transport spawning with `shell: false`, sanitized minimal env,
 * POSIX process-group isolation (`detached: true`), and Windows `taskkill /PID <pid> /T /F`
 * escalation after `SIGTERM` grace timeout.
 */
class ManagedStdioClientTransport implements Transport {
  private child: ChildProcessByStdio<Writable, Readable, Readable> | undefined;
  private readonly readBuffer = new ReadBuffer();
  private stderrTail = '';
  private started = false;
  private intentionalClose = false;
  private closePromise: Promise<void> | null = null;
  private childClosedPromise: Promise<void> = Promise.resolve();
  private exitInfo: { code: number | null; signal: NodeJS.Signals | null } | null = null;

  onclose?: () => void;
  onerror?: (error: Error) => void;
  onmessage?: <T extends JSONRPCMessage>(message: T) => void;

  constructor(private readonly options: ManagedStdioTransportOptions) {}

  get pid(): number | null {
    return this.child?.pid ?? null;
  }

  getExitSummary(): string {
    const parts: string[] = [];
    if (this.exitInfo !== null) {
      if (this.exitInfo.code !== null) {
        parts.push(`exitCode=${this.exitInfo.code}`);
      }
      if (this.exitInfo.signal !== null) {
        parts.push(`signal=${this.exitInfo.signal}`);
      }
    }
    const stderr = this.stderrTail.trim();
    if (stderr.length > 0) {
      parts.push(`stderr=${stderr.slice(-400)}`);
    }
    return parts.join(' ');
  }

  async start(): Promise<void> {
    if (this.started) {
      throw new Error('ManagedStdioClientTransport already started.');
    }
    this.started = true;

    const target = resolveSpawnTarget(
      this.options.command,
      this.options.args,
      this.options.env,
      this.options.platform,
    );

    const spawnDetached = this.options.platform !== 'win32';
    const child = spawn(target.command, [...target.args], {
      env: this.options.env,
      stdio: ['pipe', 'pipe', 'pipe'],
      shell: false,
      detached: spawnDetached,
      windowsHide: true,
    });
    this.child = child;

    let resolveClosed!: () => void;
    this.childClosedPromise = new Promise<void>((resolve) => {
      resolveClosed = resolve;
    });

    child.stdin.on('error', (err) => {
      if (!this.intentionalClose) {
        this.onerror?.(err);
      }
    });

    child.stderr.on('data', (rawChunk: Buffer | string) => {
      const text = Buffer.isBuffer(rawChunk) ? rawChunk.toString('utf8') : String(rawChunk);
      const next = this.stderrTail + text;
      this.stderrTail =
        next.length > MAX_STDERR_TAIL_BYTES ? next.slice(next.length - MAX_STDERR_TAIL_BYTES) : next;
    });

    child.stdout.on('data', (rawChunk: Buffer | string) => {
      const buf = Buffer.isBuffer(rawChunk) ? rawChunk : Buffer.from(String(rawChunk), 'utf8');
      this.readBuffer.append(buf);
      this.processReadBuffer();
    });

    child.stdout.on('error', (err) => {
      if (!this.intentionalClose) {
        this.onerror?.(err);
      }
    });

    child.once('close', (code, signal) => {
      this.exitInfo = { code, signal };
      this.child = undefined;
      resolveClosed();
      this.onclose?.();
    });

    await new Promise<void>((resolve, reject) => {
      const onSpawn = (): void => {
        child.off('error', onSpawnError);
        resolve();
      };
      const onSpawnError = (err: Error): void => {
        child.off('spawn', onSpawn);
        this.child = undefined;
        resolveClosed();
        reject(err);
      };
      child.once('spawn', onSpawn);
      child.once('error', onSpawnError);
    });

    child.on('error', (err) => {
      if (!this.intentionalClose) {
        this.onerror?.(err);
      }
    });
  }

  private processReadBuffer(): void {
    while (true) {
      try {
        const message = this.readBuffer.readMessage();
        if (message === null) {
          break;
        }
        this.onmessage?.(message);
      } catch (err) {
        this.onerror?.(err instanceof Error ? err : new Error(String(err)));
      }
    }
  }

  async send(message: JSONRPCMessage): Promise<void> {
    const child = this.child;
    if (!child || !child.stdin || child.stdin.destroyed || child.stdin.writableEnded) {
      throw new McpPoolError(ErrorCode.ConnectionClosed, 'MCP stdio child process is not connected.');
    }
    const serialized = serializeMessage(message);
    await new Promise<void>((resolve, reject) => {
      let settled = false;
      const onError = (err: Error): void => {
        if (!settled) {
          settled = true;
          reject(err);
        }
      };
      child.stdin.once('error', onError);
      try {
        const flushed = child.stdin.write(serialized, (writeErr) => {
          child.stdin.off('error', onError);
          if (settled) {
            return;
          }
          settled = true;
          if (writeErr) {
            reject(writeErr);
          } else {
            resolve();
          }
        });
        if (flushed && !settled) {
          // Wait for write callback to confirm flush/error cleanly.
        }
      } catch (err) {
        child.stdin.off('error', onError);
        if (!settled) {
          settled = true;
          reject(err);
        }
      }
    });
  }

  async close(): Promise<void> {
    if (this.closePromise !== null) {
      return this.closePromise;
    }

    this.intentionalClose = true;
    this.closePromise = (async () => {
      const child = this.child;
      if (!child) {
        this.readBuffer.clear();
        return;
      }

      const pid = child.pid ?? null;
      let exited = child.exitCode !== null || child.signalCode !== null;
      const trackedClosed = this.childClosedPromise.then(() => {
        exited = true;
      });

      try {
        child.stdin.end();
      } catch {
        // Ignore stdin close errors.
      }

      if (!exited && pid !== null && pid > 1) {
        const graceMs = Math.max(0, this.options.stopGraceMs);

        if (this.options.platform !== 'win32') {
          // Send SIGTERM to the detached process group on POSIX.
          this.options.killFn(-pid, 'SIGTERM');
          this.options.killFn(pid, 'SIGTERM');
        } else if (graceMs > 0) {
          // On Windows, `child.kill('SIGTERM')` calls TerminateProcess on ONLY the parent PID
          // (orphaning grandchildren). Use graceful `taskkill /PID <pid> /T` during the grace
          // window instead, matching `ProcessSupervisor.stopWin32ProcessTree`.
          await new Promise<void>((resolve) => {
            this.options.execFileFn(
              'taskkill',
              ['/PID', String(pid), '/T'],
              { windowsHide: true, timeout: 5_000 },
              () => resolve(),
            );
          });
        }

        if (graceMs > 0 && !exited) {
          let graceTimer: ReturnType<typeof setTimeout> | undefined;
          try {
            await Promise.race([
              trackedClosed,
              new Promise<void>((resolve) => {
                graceTimer = setTimeout(resolve, graceMs);
                graceTimer.unref?.();
              }),
            ]);
          } finally {
            if (graceTimer !== undefined) {
              clearTimeout(graceTimer);
            }
          }
        }

        if (!exited) {
          if (this.options.platform === 'win32') {
            await new Promise<void>((resolve) => {
              this.options.execFileFn(
                'taskkill',
                ['/PID', String(pid), '/T', '/F'],
                { windowsHide: true, timeout: 5_000 },
                (err) => {
                  if (err !== null) {
                    this.options.killFn(pid, 'SIGKILL');
                  }
                  resolve();
                },
              );
            });
          } else {
            this.options.killFn(-pid, 'SIGKILL');
            this.options.killFn(pid, 'SIGKILL');
          }

          if (!exited) {
            await Promise.race([trackedClosed, sleepWithCleanup(500)]);
          }
        }
      }

      try {
        child.stdout.destroy();
        child.stderr.destroy();
        child.stdin.destroy();
      } catch {
        // Ignore stream destroy errors.
      }

      this.child = undefined;
      this.readBuffer.clear();
    })();

    return this.closePromise;
  }
}

interface PoolEntry {
  readonly poolKey: string;
  readonly server: McpAssetServer;
  readonly lifecycle: 'stateless' | 'session_scoped';
  readonly envHash: string;
  readonly sessionId: string | null;
  readonly worktreeId: string | null;
  readonly client: Client;
  readonly transport: Transport;
  readonly stdioTransport: ManagedStdioClientTransport | null;
  createdAt: number;
  lastUsedAt: number;
  inUseCount: number;
  dead: boolean;
  closing: boolean;
  closePromise: Promise<void> | null;
  cachedTools: McpToolDescriptor[] | null;
  toolsCachedAt: number;
}

interface ServerRuntimeRecord {
  serverId: string;
  name: string;
  lastUsedAt: string | null;
  lastError: string | null;
}

function normalizeInputSchema(raw: unknown): McpToolInputSchema {
  if (typeof raw === 'object' && raw !== null && !Array.isArray(raw)) {
    const rec = raw as Record<string, unknown>;
    return {
      ...rec,
      type: 'object',
    } as McpToolInputSchema;
  }
  return { type: 'object', properties: {} };
}

function isPlainRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function normalizeCallToolResult(raw: Awaited<ReturnType<Client['callTool']>>): McpToolCallResult {
  if ('content' in raw && Array.isArray(raw.content)) {
    const out: McpToolCallResult = {
      content: raw.content as McpToolContentBlock[],
      ...(isPlainRecord(raw.structuredContent) ? { structuredContent: raw.structuredContent } : {}),
      ...(typeof raw.isError === 'boolean' ? { isError: raw.isError } : {}),
      ...(isPlainRecord(raw._meta) ? { _meta: raw._meta } : {}),
    };
    return out;
  }
  return {
    content: [
      {
        type: 'text',
        text: JSON.stringify('toolResult' in raw ? raw.toolResult : raw),
      },
    ],
  };
}

function isConnectionCrashError(err: unknown, entry: PoolEntry): boolean {
  if (entry.dead) {
    return true;
  }
  if (err instanceof McpPoolError && err.code === ErrorCode.ConnectionClosed) {
    return true;
  }
  if (err instanceof McpError) {
    return err.code === ErrorCode.ConnectionClosed;
  }
  if (err instanceof Error) {
    const msg = err.message.toLowerCase();
    return (
      msg.includes('connection closed') ||
      msg.includes('not connected') ||
      msg.includes('epipe') ||
      msg.includes('econnreset') ||
      msg.includes('econnrefused') ||
      msg.includes('destroyed') ||
      msg.includes('eof') ||
      msg.includes('streamable http error')
    );
  }
  return false;
}

/**
 * Manages upstream MCP connections (`stdio` & `streamable_http`) across `stateless` and
 * `session_scoped` lifecycles with single-flight connection deduplication, LRU capping,
 * idle GC, strict child env sanitization, process-tree cleanup, and mid-turn crash isolation.
 */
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
    this.idleTimeoutMs = Math.max(0, Math.floor(options.idleTimeoutMs ?? DEFAULT_MCP_IDLE_TIMEOUT_MS));
    this.stopGraceMs = Math.max(0, Math.floor(options.stopGraceMs ?? DEFAULT_MCP_STOP_GRACE_MS));
    this.toolCacheTtlMs = Math.max(0, Math.floor(options.toolCacheTtlMs ?? DEFAULT_TOOL_CACHE_TTL_MS));
    this.requestTimeoutMs = Math.max(
      100,
      Math.floor(options.requestTimeoutMs ?? DEFAULT_MCP_REQUEST_TIMEOUT_MS),
    );
    this.platform = options.platform ?? process.platform;
    this.execFileFn = options.execFileFn ?? defaultExecFileFn;
    this.killFn = options.killFn ?? defaultKillFn;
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
    let server: McpAssetServer | null = null;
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

  /**
   * Builds a strictly sanitized child environment for stdio MCP servers:
   * - Starts only from a minimal safe OS baseline env (never inheriting arbitrary parent secrets).
   * - Injects ONLY configured `server.envKeys` resolved from `baseEnv`.
   * - Never passes `bearerTokenEnvVar` to stdio children.
   * - Scrubs `AGENT_DELEGATE_DAEMON_TOKEN`, `daemonToken`, and active internal run tokens via `sanitizeSecretEnv`.
   */
  buildSanitizedStdioEnv(server: McpAssetServer): Record<string, string> {
    const candidate: Record<string, string> = {};

    for (const [key, value] of Object.entries(this.baseEnv)) {
      if (typeof value !== 'string') {
        continue;
      }
      if (SAFE_OS_BASELINE_ENV_KEYS_LOWER.has(key.toLowerCase())) {
        candidate[key] = value;
      }
    }

    const bearerEnvLower = server.bearerTokenEnvVar?.toLowerCase() ?? null;
    for (const envKey of server.envKeys) {
      const lower = envKey.toLowerCase();
      if (FORBIDDEN_TOKEN_ENV_KEYS_LOWER.has(lower)) {
        continue;
      }
      if (bearerEnvLower !== null && lower === bearerEnvLower) {
        continue;
      }
      const val =
        this.platform === 'win32'
          ? getEnvCaseInsensitive(this.baseEnv, envKey)
          : this.baseEnv[envKey];
      if (typeof val === 'string') {
        candidate[envKey] = val;
      }
    }

    const secrets: (string | undefined)[] = [
      this.resolveDaemonToken(),
      getEnvCaseInsensitive(this.baseEnv, 'AGENT_DELEGATE_DAEMON_TOKEN'),
      ...(this.getInternalRunTokensFn?.() ?? []),
    ];
    if (server.bearerTokenEnvVar) {
      secrets.push(
        this.platform === 'win32'
          ? getEnvCaseInsensitive(this.baseEnv, server.bearerTokenEnvVar)
          : this.baseEnv[server.bearerTokenEnvVar],
      );
    }

    return sanitizeSecretEnv(candidate, secrets);
  }

  private computeConfigHash(server: McpAssetServer, stdioEnv?: Record<string, string>): string {
    const hashInput = {
      transport: server.transport,
      command: server.command,
      args: server.args,
      url: server.url,
      lifecycle: server.lifecycle,
      envKeys: [...server.envKeys].sort(),
      resolvedEnv: stdioEnv
        ? server.envKeys
            .slice()
            .sort()
            .map((k) => [k, stdioEnv[k] ?? null])
        : [],
      bearerTokenEnvVar: server.bearerTokenEnvVar,
      bearerHash:
        server.bearerTokenEnvVar && this.baseEnv[server.bearerTokenEnvVar]
          ? crypto
              .createHash('sha256')
              .update(this.baseEnv[server.bearerTokenEnvVar]!, 'utf8')
              .digest('hex')
          : null,
    };
    return crypto.createHash('sha256').update(JSON.stringify(hashInput)).digest('hex').slice(0, 16);
  }

  private buildPoolKey(
    server: McpAssetServer,
    envHash: string,
    scope?: McpPoolAcquireScope,
  ): { poolKey: string; sessionId: string | null; worktreeId: string | null } {
    if (server.lifecycle === 'session_scoped') {
      const sessionId = scope?.sessionId?.trim() || null;
      const worktreeId = scope?.worktreeId?.trim() || null;
      const scopeIdentifier = worktreeId ?? sessionId;
      if (!scopeIdentifier) {
        throw new McpPoolError(
          ErrorCode.InvalidParams,
          `Session-scoped MCP server "${server.name}" requires sessionId or worktreeId.`,
        );
      }
      return {
        poolKey: `session:${server.id}:${scopeIdentifier}`,
        sessionId,
        worktreeId,
      };
    }

    return {
      poolKey: `stateless:${server.id}:${envHash}`,
      sessionId: null,
      worktreeId: null,
    };
  }

  private touchEntry(entry: PoolEntry): void {
    entry.lastUsedAt = Date.now();
    if (this.entries.get(entry.poolKey) === entry) {
      // Refresh LRU order in Map.
      this.entries.delete(entry.poolKey);
      this.entries.set(entry.poolKey, entry);
    }
    const record = this.ensureRuntimeRecord(entry.server);
    record.lastUsedAt = new Date(entry.lastUsedAt).toISOString();
    record.lastError = null;
  }

  private async evictStatelessIfNeeded(incomingPoolKey: string, serverId: string, envHash: string): Promise<void> {
    // First retire superseded stateless entries for the same serverId whose config/env changed.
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
      await this.closeEntry(oldEntry);
    }

    // Enforce maxStatelessProcesses LRU cap.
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
      await this.closeEntry(victim);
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

  private async closeEntry(entry: PoolEntry): Promise<void> {
    if (entry.closePromise !== null) {
      return entry.closePromise;
    }
    entry.closing = true;
    entry.cachedTools = null;
    entry.closePromise = (async () => {
      try {
        await entry.client.close();
      } catch {
        // Ignore client close errors.
      }
      try {
        await entry.transport.close();
      } catch {
        // Ignore transport close errors.
      }
    })();
    return entry.closePromise;
  }

  private handleEntryCrash(entry: PoolEntry, reason: string): void {
    entry.dead = true;
    entry.cachedTools = null;
    if (this.entries.get(entry.poolKey) === entry) {
      this.entries.delete(entry.poolKey);
    }
    const record = this.ensureRuntimeRecord(entry.server);
    record.lastError = reason;
    void this.closeEntry(entry);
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

    let transport: Transport;
    let stdioTransport: ManagedStdioClientTransport | null = null;

    if (server.transport === 'stdio') {
      if (!server.command || server.command.trim().length === 0) {
        throw new McpPoolError(
          ErrorCode.InvalidParams,
          `Stdio MCP server "${server.name}" is missing command.`,
        );
      }
      const env = stdioEnv ?? this.buildSanitizedStdioEnv(server);
      stdioTransport = new ManagedStdioClientTransport({
        command: server.command,
        args: server.args,
        env,
        stopGraceMs: this.stopGraceMs,
        platform: this.platform,
        execFileFn: this.execFileFn,
        killFn: this.killFn,
      });
      transport = stdioTransport;
    } else {
      if (!server.url || server.url.trim().length === 0) {
        throw new McpPoolError(
          ErrorCode.InvalidParams,
          `Streamable HTTP MCP server "${server.name}" is missing url.`,
        );
      }
      let parsedUrl: URL;
      try {
        parsedUrl = new URL(server.url);
      } catch {
        throw new McpPoolError(
          ErrorCode.InvalidParams,
          `Invalid URL for MCP server "${server.name}": ${server.url}`,
        );
      }
      if (parsedUrl.protocol !== 'http:' && parsedUrl.protocol !== 'https:') {
        throw new McpPoolError(
          ErrorCode.InvalidParams,
          `Unsupported URL protocol for MCP server "${server.name}": ${parsedUrl.protocol}`,
        );
      }
      const headers: Record<string, string> = {};
      if (server.bearerTokenEnvVar) {
        const bearerSecret = this.baseEnv[server.bearerTokenEnvVar];
        if (typeof bearerSecret === 'string' && bearerSecret.length > 0) {
          headers['Authorization'] = `Bearer ${bearerSecret}`;
        }
      }
      transport = new StreamableHTTPClientTransport(
        parsedUrl,
        Object.keys(headers).length > 0 ? { requestInit: { headers } } : undefined,
      );
    }

    const client = new Client(this.clientInfo, { capabilities: {} });

    const now = Date.now();
    const entry: PoolEntry = {
      poolKey,
      server,
      lifecycle: server.lifecycle,
      envHash,
      sessionId,
      worktreeId,
      client,
      transport,
      stdioTransport,
      createdAt: now,
      lastUsedAt: now,
      inUseCount: 0,
      dead: false,
      closing: false,
      closePromise: null,
      cachedTools: null,
      toolsCachedAt: 0,
    };

    try {
      await client.connect(transport, { timeout: this.requestTimeoutMs });
    } catch (err) {
      const detail = stdioTransport?.getExitSummary() ?? '';
      const message = err instanceof Error ? err.message : String(err);
      const fullError = detail ? `${message} (${detail})` : message;
      const record = this.ensureRuntimeRecord(server);
      record.lastError = fullError;
      await this.closeEntry(entry);
      throw new McpPoolError(
        ErrorCode.ConnectionClosed,
        `Failed to connect to MCP server "${server.name}": ${fullError}`,
      );
    }

    // Install post-connect crash handlers.
    const prevOnClose = transport.onclose;
    transport.onclose = () => {
      prevOnClose?.();
      if (!entry.closing && !entry.dead) {
        const summary = stdioTransport?.getExitSummary() ?? '';
        const reason = summary
          ? `MCP server "${server.name}" exited unexpectedly (${summary}).`
          : `MCP server "${server.name}" connection closed unexpectedly.`;
        this.handleEntryCrash(entry, reason);
      }
    };

    const prevOnError = transport.onerror;
    transport.onerror = (err) => {
      prevOnError?.(err);
      if (!entry.closing && !entry.dead) {
        const record = this.ensureRuntimeRecord(server);
        record.lastError = err.message;
      }
    };

    if (server.lifecycle === 'stateless') {
      await this.evictStatelessIfNeeded(poolKey, server.id, envHash);
    }

    if (this.closed) {
      await this.closeEntry(entry);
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
    const envHash = this.computeConfigHash(server, stdioEnv);
    const { poolKey, sessionId, worktreeId } = this.buildPoolKey(server, envHash, scope);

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

  async listServerTools(serverId: string, scope?: McpPoolAcquireScope): Promise<McpToolDescriptor[]> {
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
        const res = await entry.client.listTools(
          cursor !== undefined ? { cursor } : undefined,
          { timeout: this.requestTimeoutMs },
        );
        for (const tool of res.tools) {
          descriptors.push({
            serverId: entry.server.id,
            serverName: entry.server.name,
            name: tool.name,
            ...(tool.title !== undefined ? { title: tool.title } : {}),
            ...(tool.description !== undefined ? { description: tool.description } : {}),
            inputSchema: normalizeInputSchema(tool.inputSchema),
            ...(tool.outputSchema !== undefined
              ? { outputSchema: normalizeInputSchema(tool.outputSchema) }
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
      if (isConnectionCrashError(err, entry)) {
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
      const result = await entry.client.callTool(
        { name: toolName, arguments: args },
        undefined,
        { timeout: this.requestTimeoutMs },
      );
      this.touchEntry(entry);
      return normalizeCallToolResult(result);
    } catch (err) {
      if (isConnectionCrashError(err, entry)) {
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
    await Promise.allSettled(expired.map((entry) => this.closeEntry(entry)));
    return expired.length;
  }

  async reapSession(sessionId: string): Promise<void> {
    const cleanId = sessionId.trim();
    if (cleanId.length === 0) {
      return;
    }
    const reapKey = `session:${cleanId}`;
    const existing = this.reapPromises.get(reapKey);
    if (existing !== undefined) {
      return existing;
    }

    const promise = (async () => {
      // Wait for any matching session-scoped in-flight connects so they cannot leak after reap starts.
      const pending = [...this.inFlightConnects.entries()]
        .filter(([k]) => k.startsWith('session:'))
        .map(([, p]) => p);
      if (pending.length > 0) {
        await Promise.allSettled(pending);
      }

      const targets: PoolEntry[] = [];
      for (const entry of this.entries.values()) {
        if (
          entry.lifecycle === 'session_scoped' &&
          (entry.sessionId === cleanId || entry.poolKey.endsWith(`:${cleanId}`))
        ) {
          targets.push(entry);
        }
      }
      for (const entry of targets) {
        this.entries.delete(entry.poolKey);
      }
      await Promise.allSettled(targets.map((entry) => this.closeEntry(entry)));
    })().finally(() => {
      if (this.reapPromises.get(reapKey) === promise) {
        this.reapPromises.delete(reapKey);
      }
    });

    this.reapPromises.set(reapKey, promise);
    return promise;
  }

  async reapWorktree(worktreeId: string): Promise<void> {
    const cleanId = worktreeId.trim();
    if (cleanId.length === 0) {
      return;
    }
    const reapKey = `worktree:${cleanId}`;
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
        if (
          entry.lifecycle === 'session_scoped' &&
          (entry.worktreeId === cleanId || entry.poolKey.endsWith(`:${cleanId}`))
        ) {
          targets.push(entry);
        }
      }
      for (const entry of targets) {
        this.entries.delete(entry.poolKey);
      }
      await Promise.allSettled(targets.map((entry) => this.closeEntry(entry)));
    })().finally(() => {
      if (this.reapPromises.get(reapKey) === promise) {
        this.reapPromises.delete(reapKey);
      }
    });

    this.reapPromises.set(reapKey, promise);
    return promise;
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
    await Promise.allSettled(targets.map((entry) => this.closeEntry(entry)));
  }

  getActiveInstanceCount(serverId?: string): number {
    let count = 0;
    for (const entry of this.entries.values()) {
      if (!entry.dead && !entry.closing && (serverId === undefined || entry.server.id === serverId)) {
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
      await Promise.allSettled(activeEntries.map((entry) => this.closeEntry(entry)));
    })();

    return this.closeAllPromise;
  }
}
