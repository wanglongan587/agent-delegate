import os from 'node:os';
import type {
  AdapterDoctorStatus,
  DriverCapabilities,
  PermissionDecision,
} from '@agent-delegate/contracts';
import { withProcessSpawnObserver } from '../_shared/driver-process-info.js';
import { getAmbientProbeAbortSignal, probeCliVersion } from '../../../config/probe-runner.js';
import {
  type DriverProbeOptions,
  type DriverTurnHandle,
  type DriverTurnRequest,
  type McpPermissionServer,
  type PermissionBroker,
  resolveAdapterBinary,
  SessionProcessPool,
} from '../core/index.js';
import { CLAUDE_CODE_KNOWN_MODELS } from '../../../domain/drivers/model-descriptors.js';
import {
  CLAUDE_CODE_DRIVER_CAPABILITIES,
  probeClaudeAuth,
  readConfiguredClaudeModels,
} from './claude-config-injector.js';
import type { ClaudePersistentProcess } from './claude-protocol-client.js';
import {
  type ClaudeCodeDriverOptions,
  type ClaudeDriverRuntimeContext,
  startClaudeTurnImpl,
} from './claude-turn-runner.js';

export class ClaudeCodeDriver {
  readonly adapterId = 'claude-code' as const;
  readonly capabilities: Readonly<DriverCapabilities> = CLAUDE_CODE_DRIVER_CAPABILITIES;

  private readonly mcpServer?: McpPermissionServer;
  readonly broker: PermissionBroker;
  private readonly env: NodeJS.ProcessEnv;
  private readonly userHomeDir: string;
  private readonly checkDarwinKeychain?: () => Promise<boolean>;
  private readonly pool: SessionProcessPool<ClaudePersistentProcess>;
  private readonly runtimeCtx: ClaudeDriverRuntimeContext;

  private readonly inFlight = new Map<
    string,
    { readonly sessionId: string | undefined; readonly abort: () => Promise<void> }
  >();
  private readonly registeredMcpSessions = new Set<string>();

  constructor(options: ClaudeCodeDriverOptions) {
    const supervisor =
      options.onProcessSpawned !== undefined
        ? withProcessSpawnObserver(options.supervisor, options.onProcessSpawned)
        : options.supervisor;
    if (options.mcpServer !== undefined) {
      this.mcpServer = options.mcpServer;
    }
    this.broker = options.broker;
    this.env = options.env ?? process.env;
    this.userHomeDir = options.userHomeDir ?? os.homedir();
    const now = options.now ?? (() => new Date().toISOString());
    const keepMcpSessionAcrossTurns = options.keepMcpSessionAcrossTurns === true;
    const persistentSessionPool = options.persistentSessionPool === true;
    this.pool = new SessionProcessPool<ClaudePersistentProcess>({
      ...(options.persistentIdleTtlMs !== undefined
        ? { idleTtlMs: options.persistentIdleTtlMs }
        : {}),
    });
    if (options.checkDarwinKeychain !== undefined) {
      this.checkDarwinKeychain = options.checkDarwinKeychain;
    }

    this.runtimeCtx = {
      supervisor,
      ...(options.mounter !== undefined ? { mounter: options.mounter } : {}),
      ...(options.mcpServer !== undefined ? { mcpServer: options.mcpServer } : {}),
      broker: this.broker,
      env: this.env,
      now,
      keepMcpSessionAcrossTurns,
      persistentSessionPool,
      ...(options.onProcessSpawned !== undefined
        ? { onProcessSpawned: options.onProcessSpawned }
        : {}),
      pool: this.pool,
      inFlight: this.inFlight,
      registeredMcpSessions: this.registeredMcpSessions,
    };
  }

  async probe(opts: DriverProbeOptions = {}): Promise<AdapterDoctorStatus> {
    const env = opts.env ?? this.env;
    const resolved = resolveAdapterBinary('claude-code', { binaryPath: opts.binaryPath, env });
    const probeCwd = opts.cwd ?? os.tmpdir();
    const capabilities = this.capabilities;

    const probe = await probeCliVersion({
      binary: resolved.binary,
      env,
      cwd: probeCwd,
      timeoutMs: opts.timeoutMs,
    });
    if (!probe.ok || getAmbientProbeAbortSignal()?.aborted === true) {
      return {
        adapterId: 'claude-code',
        capabilities,
        installed: false,
        executablePath: null,
        version: null,
        authStatus: 'unknown',
        availableModels: [],
        error: probe.ok ? 'Probe aborted.' : probe.error,
      };
    }

    const home = opts.userHomeDir ?? this.userHomeDir;
    const auth = await probeClaudeAuth(env, home, {
      ...(this.checkDarwinKeychain !== undefined
        ? { checkDarwinKeychain: this.checkDarwinKeychain }
        : {}),
      binary: resolved.binary,
      cwd: probeCwd,
      ...(opts.timeoutMs !== undefined ? { timeoutMs: opts.timeoutMs } : {}),
    });

    const configuredModels = readConfiguredClaudeModels(env, home);
    const availableModels: string[] = [...configuredModels];
    for (const known of CLAUDE_CODE_KNOWN_MODELS) {
      if (!availableModels.includes(known)) {
        availableModels.push(known);
      }
    }

    return {
      adapterId: 'claude-code',
      capabilities,
      installed: true,
      executablePath: resolved.binary,
      version: probe.version,
      authStatus: auth.authStatus,
      credentialSource: auth.credentialSource,
      availableModels,
    };
  }

  startTurn(req: DriverTurnRequest): DriverTurnHandle {
    return startClaudeTurnImpl(this.runtimeCtx, req);
  }

  async resolvePermission(
    requestId: string,
    decision: PermissionDecision,
    reason?: string,
  ): Promise<void> {
    const res = this.broker.resolve(requestId, decision, reason);
    if (res.status === 'not_found') {
      throw new Error(`Unknown permission request ${requestId}`);
    }
  }

  async disposeSession(sessionId: string): Promise<void> {
    const aborts: Array<() => Promise<void>> = [];
    for (const entry of this.inFlight.values()) {
      if (entry.sessionId === sessionId) {
        aborts.push(entry.abort);
      }
    }
    for (const abort of aborts) {
      await abort();
    }
    await this.pool.evict(sessionId);
    this.broker.disposeSession(sessionId, 'Session disposed.');
    if (this.mcpServer !== undefined && this.registeredMcpSessions.has(sessionId)) {
      this.mcpServer.revokeSession(sessionId, 'Session disposed.');
      this.registeredMcpSessions.delete(sessionId);
    }
  }

  async disposeAll(): Promise<void> {
    const aborts = [...this.inFlight.values()].map((e) => e.abort);
    for (const abort of aborts) {
      await abort();
    }
    await this.pool.disposeAll();
    for (const sid of [...this.registeredMcpSessions]) {
      this.broker.disposeSession(sid, 'Driver disposed.');
      this.mcpServer?.revokeSession(sid, 'Driver disposed.');
      this.registeredMcpSessions.delete(sid);
    }
  }
}
