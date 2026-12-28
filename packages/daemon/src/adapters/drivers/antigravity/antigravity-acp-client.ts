import type { StdoutLineFrame } from '../../../ports/process-supervisor.js';
import type {
  ManagedExitResult,
  ManagedProcessHandle,
  ProcessSupervisorPort as ProcessSupervisor,
} from '../../../ports/process-supervisor.js';
import {
  JsonRpcLineClient,
  JsonRpcRequestError,
  type JsonRpcNotification,
  type JsonRpcServerRequest,
} from '../codex/jsonrpc-lines.js';

export type AcpMcpServer =
  | {
      readonly type: 'http';
      readonly name: string;
      readonly url: string;
      readonly headers: ReadonlyArray<{ readonly name: string; readonly value: string }>;
    }
  | {
      readonly name: string;
      readonly command: string;
      readonly args: readonly string[];
      readonly env: ReadonlyArray<{ readonly name: string; readonly value: string }>;
    };

export type AcpContentBlock =
  | { readonly type: 'text'; readonly text: string }
  | { readonly type: 'image'; readonly mimeType: string; readonly data: string };

interface AcpConfigSelectOption {
  readonly value: string;
  readonly name: string;
  readonly description?: string | null;
}

export interface AcpSessionConfigOption {
  readonly id: string;
  readonly name: string;
  readonly category?: string | null;
  readonly currentValue?: string | boolean | null;
  readonly options: readonly AcpConfigSelectOption[];
}

interface AcpSessionInfo {
  readonly sessionId: string;
  readonly currentModeId: string | null;
  readonly availableModeIds: readonly string[];
  readonly configOptions: readonly AcpSessionConfigOption[];
  readonly systemPromptInjected: boolean;
}

interface AcpInitializeResult {
  readonly protocolVersion: number;
  readonly agentName: string;
  readonly agentVersion: string;
  readonly supportsLoadSession: boolean;
  readonly supportsResumeSession: boolean;
  readonly supportsSystemPromptAppend: boolean;
}

interface AcpPromptResult {
  readonly stopReason: string;
  readonly usage: Record<string, unknown> | null;
}

interface AntigravityAcpTurnHandlers {
  readonly onNotification: (notification: JsonRpcNotification, frame: StdoutLineFrame) => void;
  readonly onServerRequest: (request: JsonRpcServerRequest, frame: StdoutLineFrame) => void;
  readonly onStderrChunk?: (chunk: Buffer) => void;
  readonly onTransportClosed?: (exit: ManagedExitResult | null) => void;
}

interface AntigravityAcpClientOptions {
  readonly supervisor: Pick<ProcessSupervisor, 'spawnManaged'>;
  readonly runId: string;
  readonly binary: string;
  readonly cwd: string;
  readonly env: NodeJS.ProcessEnv;
  readonly addDirs?: readonly string[];
  readonly initializeTimeoutMs?: number;
  readonly requestTimeoutMs?: number;
  readonly promptTimeoutMs?: number;
  readonly graceMs?: number;
  readonly onNotification: (notification: JsonRpcNotification, frame: StdoutLineFrame) => void;
  readonly onServerRequest: (request: JsonRpcServerRequest, frame: StdoutLineFrame) => void;
  readonly onStderrChunk?: (chunk: Buffer) => void;
  readonly onTransportClosed?: (exit: ManagedExitResult | null) => void;
}

function isRecord(v: unknown): v is Record<string, unknown> {
  return typeof v === 'object' && v !== null && !Array.isArray(v);
}

const DEFAULT_INIT_TIMEOUT_MS = 20_000;
const DEFAULT_REQUEST_TIMEOUT_MS = 30_000;
const DEFAULT_PROMPT_TIMEOUT_MS = 30 * 60_000;
const DEFAULT_GRACE_MS = 3000;

function flattenSelectOptions(raw: unknown): AcpConfigSelectOption[] {
  if (!Array.isArray(raw)) {
    return [];
  }
  const out: AcpConfigSelectOption[] = [];
  for (const item of raw) {
    if (!isRecord(item)) {
      continue;
    }
    if (Array.isArray(item['options'])) {
      out.push(...flattenSelectOptions(item['options']));
      continue;
    }
    if (typeof item['value'] === 'string' && item['value'].length > 0) {
      out.push({
        value: item['value'],
        name: typeof item['name'] === 'string' ? item['name'] : item['value'],
        ...(typeof item['description'] === 'string' ? { description: item['description'] } : {}),
      });
    }
  }
  return out;
}

function parseSessionInfo(
  sessionIdFallback: string,
  result: unknown,
  systemPromptInjected: boolean,
): AcpSessionInfo {
  const rec = isRecord(result) ? result : {};
  const sessionId =
    typeof rec['sessionId'] === 'string' && rec['sessionId'].trim().length > 0
      ? rec['sessionId'].trim()
      : sessionIdFallback;
  const modes = isRecord(rec['modes']) ? rec['modes'] : null;
  const currentModeId =
    modes !== null && typeof modes['currentModeId'] === 'string' ? modes['currentModeId'] : null;
  const availableModeIds =
    modes !== null && Array.isArray(modes['availableModes'])
      ? modes['availableModes']
          .map((m) => (isRecord(m) && typeof m['id'] === 'string' ? m['id'] : null))
          .filter((id): id is string => id !== null)
      : [];

  const configOptions: AcpSessionConfigOption[] = [];
  if (Array.isArray(rec['configOptions'])) {
    for (const rawOpt of rec['configOptions']) {
      if (!isRecord(rawOpt) || typeof rawOpt['id'] !== 'string') {
        continue;
      }
      configOptions.push({
        id: rawOpt['id'],
        name: typeof rawOpt['name'] === 'string' ? rawOpt['name'] : rawOpt['id'],
        category: typeof rawOpt['category'] === 'string' ? rawOpt['category'] : null,
        currentValue:
          typeof rawOpt['currentValue'] === 'string' || typeof rawOpt['currentValue'] === 'boolean'
            ? rawOpt['currentValue']
            : null,
        options: flattenSelectOptions(rawOpt['options']),
      });
    }
  }

  return {
    sessionId,
    currentModeId,
    availableModeIds,
    configOptions,
    systemPromptInjected,
  };
}

/**
 * JSON-RPC 2.0 ACP client for `agy acp --disable-telemetry` over managed stdio.
 */
export class AntigravityAcpClient {
  readonly runId: string;
  private readonly options: AntigravityAcpClientOptions;
  private readonly client: JsonRpcLineClient<StdoutLineFrame>;
  private readonly initializeTimeoutMs: number;
  private readonly requestTimeoutMs: number;
  private readonly promptTimeoutMs: number;
  private readonly graceMs: number;
  private handle: ManagedProcessHandle | null = null;
  private exitResult: ManagedExitResult | null = null;
  private exitWatch: Promise<void> | null = null;
  private stderrBuffer = '';
  private disposed = false;
  private handlers: AntigravityAcpTurnHandlers;
  private initInfo: AcpInitializeResult | null = null;

  constructor(options: AntigravityAcpClientOptions) {
    this.options = options;
    this.runId = options.runId;
    this.initializeTimeoutMs = options.initializeTimeoutMs ?? DEFAULT_INIT_TIMEOUT_MS;
    this.requestTimeoutMs = options.requestTimeoutMs ?? DEFAULT_REQUEST_TIMEOUT_MS;
    this.promptTimeoutMs = options.promptTimeoutMs ?? DEFAULT_PROMPT_TIMEOUT_MS;
    this.graceMs = options.graceMs ?? DEFAULT_GRACE_MS;
    this.handlers = {
      onNotification: options.onNotification,
      onServerRequest: options.onServerRequest,
      ...(options.onStderrChunk !== undefined ? { onStderrChunk: options.onStderrChunk } : {}),
      ...(options.onTransportClosed !== undefined
        ? { onTransportClosed: options.onTransportClosed }
        : {}),
    };
    this.client = new JsonRpcLineClient<StdoutLineFrame>({
      defaultRequestTimeoutMs: this.requestTimeoutMs,
      onNotification: (n, frame) => this.handlers.onNotification(n, frame),
      onServerRequest: (r, frame) => this.handlers.onServerRequest(r, frame),
    });
  }

  setTurnHandlers(handlers: AntigravityAcpTurnHandlers): void {
    this.handlers = handlers;
  }

  clearTurnHandlers(): void {
    this.handlers = {
      onNotification: () => {},
      onServerRequest: () => {},
    };
  }

  get pid(): number | null {
    return this.handle?.pid ?? null;
  }

  get logPath(): string | null {
    return this.handle?.logPath ?? null;
  }

  get stderrPath(): string | null {
    return this.handle?.stderrPath ?? null;
  }

  get stderrTail(): string {
    return this.stderrBuffer;
  }

  get isAlive(): boolean {
    return !this.disposed && this.exitResult === null && this.handle !== null;
  }

  get initializeResult(): AcpInitializeResult | null {
    return this.initInfo;
  }

  rotateLogs(nextRunId: string): {
    readonly logPath: string | null;
    readonly stderrPath: string | null;
  } {
    if (this.handle?.rotateLogs !== undefined) {
      return this.handle.rotateLogs(nextRunId);
    }
    return { logPath: this.logPath, stderrPath: this.stderrPath };
  }

  async start(): Promise<AcpInitializeResult> {
    const addDirArgs: string[] = [];
    for (const dir of this.options.addDirs ?? []) {
      if (dir.trim().length > 0) {
        addDirArgs.push('--add-dir', dir);
      }
    }

    let handle: ManagedProcessHandle;
    try {
      handle = await this.options.supervisor.spawnManaged({
        runId: this.options.runId,
        command: this.options.binary,
        args: ['acp', '--disable-telemetry', ...addDirArgs],
        cwd: this.options.cwd,
        env: this.options.env,
        graceMs: this.graceMs,
        onStdoutLine: (frame) => {
          this.client.onLine(frame);
        },
        onStderrChunk: (chunk) => {
          this.stderrBuffer = (this.stderrBuffer + chunk.toString('utf8')).slice(-8192);
          this.handlers.onStderrChunk?.(chunk);
        },
      });
    } catch (err) {
      this.disposed = true;
      throw err;
    }

    this.handle = handle;
    this.exitWatch = handle
      .wait()
      .then(
        (exit) => {
          this.exitResult = exit;
        },
        () => {
          // Handled via close().
        },
      )
      .then(() => {
        this.client.close();
        this.handlers.onTransportClosed?.(this.exitResult);
      });

    const result = await this.client.request(
      this.write.bind(this),
      'initialize',
      {
        protocolVersion: 1,
        clientCapabilities: {
          fs: { readTextFile: false, writeTextFile: false },
          terminal: false,
        },
        clientInfo: { name: 'agent-delegate', version: '2.0.0' },
      },
      this.initializeTimeoutMs,
    );

    if (!isRecord(result)) {
      throw new JsonRpcRequestError(
        'INVALID_RESPONSE',
        'ACP initialize returned a non-object result.',
      );
    }

    const caps = isRecord(result['agentCapabilities']) ? result['agentCapabilities'] : {};
    const sessionCaps = isRecord(caps['sessionCapabilities']) ? caps['sessionCapabilities'] : {};
    const meta = isRecord(caps['_meta']) ? caps['_meta'] : {};
    const agyMeta = isRecord(meta['antigravity']) ? meta['antigravity'] : {};
    const sysPromptMeta = isRecord(agyMeta['systemPrompt']) ? agyMeta['systemPrompt'] : {};
    const agentInfo = isRecord(result['agentInfo']) ? result['agentInfo'] : {};

    const parsed: AcpInitializeResult = {
      protocolVersion:
        typeof result['protocolVersion'] === 'number' ? result['protocolVersion'] : 1,
      agentName:
        typeof agentInfo['name'] === 'string' ? agentInfo['name'] : 'Antigravity ACP Server',
      agentVersion: typeof agentInfo['version'] === 'string' ? agentInfo['version'] : '',
      supportsLoadSession: caps['loadSession'] === true || caps['load_session'] === true,
      supportsResumeSession: isRecord(sessionCaps['resume']),
      supportsSystemPromptAppend: sysPromptMeta['append'] === true,
    };
    this.initInfo = parsed;
    return parsed;
  }

  async newSession(params: {
    readonly cwd: string;
    readonly additionalDirectories?: readonly string[];
    readonly mcpServers: readonly AcpMcpServer[];
    readonly systemPrompt?: string;
  }): Promise<AcpSessionInfo> {
    const wantsSysPrompt =
      params.systemPrompt !== undefined &&
      params.systemPrompt.trim().length > 0 &&
      (this.initInfo?.supportsSystemPromptAppend ?? false);

    const baseParams: Record<string, unknown> = {
      cwd: params.cwd,
      mcpServers: params.mcpServers,
      ...(params.additionalDirectories !== undefined && params.additionalDirectories.length > 0
        ? { additionalDirectories: [...params.additionalDirectories] }
        : {}),
    };

    if (wantsSysPrompt) {
      try {
        const res = await this.client.request(this.write.bind(this), 'session/new', {
          ...baseParams,
          _meta: {
            antigravity: {
              systemPrompt: { append: params.systemPrompt },
            },
          },
        });
        return parseSessionInfo('', res, true);
      } catch (err) {
        if (
          err instanceof JsonRpcRequestError &&
          err.rpcCode === -32602 &&
          /systemPrompt|_meta/i.test(err.message)
        ) {
          const fallbackRes = await this.client.request(
            this.write.bind(this),
            'session/new',
            baseParams,
          );
          return parseSessionInfo('', fallbackRes, false);
        }
        throw err;
      }
    }

    const res = await this.client.request(this.write.bind(this), 'session/new', baseParams);
    return parseSessionInfo('', res, false);
  }

  async resumeOrLoadSession(params: {
    readonly sessionId: string;
    readonly cwd: string;
    readonly additionalDirectories?: readonly string[];
    readonly mcpServers: readonly AcpMcpServer[];
    readonly systemPrompt?: string;
  }): Promise<AcpSessionInfo> {
    const wantsSysPrompt =
      params.systemPrompt !== undefined &&
      params.systemPrompt.trim().length > 0 &&
      (this.initInfo?.supportsSystemPromptAppend ?? false);

    const baseParams: Record<string, unknown> = {
      sessionId: params.sessionId,
      cwd: params.cwd,
      mcpServers: params.mcpServers,
      ...(params.additionalDirectories !== undefined && params.additionalDirectories.length > 0
        ? { additionalDirectories: [...params.additionalDirectories] }
        : {}),
      ...(wantsSysPrompt
        ? {
            _meta: {
              antigravity: {
                systemPrompt: { append: params.systemPrompt },
              },
            },
          }
        : {}),
    };

    const tryMethod = async (
      method: 'session/resume' | 'session/load',
    ): Promise<AcpSessionInfo> => {
      try {
        const res = await this.client.request(this.write.bind(this), method, baseParams);
        return parseSessionInfo(params.sessionId, res, wantsSysPrompt);
      } catch (err) {
        if (
          wantsSysPrompt &&
          err instanceof JsonRpcRequestError &&
          err.rpcCode === -32602 &&
          /systemPrompt|_meta/i.test(err.message)
        ) {
          const { _meta: _ignored, ...withoutMeta } = baseParams;
          const res = await this.client.request(this.write.bind(this), method, withoutMeta);
          return parseSessionInfo(params.sessionId, res, false);
        }
        throw err;
      }
    };

    try {
      return await tryMethod('session/resume');
    } catch (err) {
      if (err instanceof JsonRpcRequestError && err.code === 'METHOD_NOT_FOUND') {
        return tryMethod('session/load');
      }
      throw err;
    }
  }

  async setMode(sessionId: string, modeId: string): Promise<void> {
    await this.client.request(this.write.bind(this), 'session/set_mode', {
      sessionId,
      modeId,
    });
  }

  async setModel(sessionId: string, modelId: string): Promise<void> {
    try {
      await this.client.request(this.write.bind(this), 'session/set_model', {
        sessionId,
        modelId,
      });
    } catch (err) {
      if (err instanceof JsonRpcRequestError && err.code === 'METHOD_NOT_FOUND') {
        await this.setConfigOption(sessionId, 'model', modelId);
        return;
      }
      throw err;
    }
  }

  async setConfigOption(sessionId: string, configId: string, value: string): Promise<void> {
    await this.client.request(this.write.bind(this), 'session/set_config_option', {
      sessionId,
      configId,
      value,
    });
  }

  async prompt(
    sessionId: string,
    blocks: readonly AcpContentBlock[],
    timeoutMs?: number,
  ): Promise<AcpPromptResult> {
    const effectiveTimeout =
      timeoutMs !== undefined && timeoutMs > 0
        ? Math.max(timeoutMs + 10_000, this.requestTimeoutMs)
        : this.promptTimeoutMs;
    const result = await this.client.request(
      this.write.bind(this),
      'session/prompt',
      {
        sessionId,
        prompt: blocks,
      },
      effectiveTimeout,
    );
    const rec = isRecord(result) ? result : {};
    return {
      stopReason: typeof rec['stopReason'] === 'string' ? rec['stopReason'] : 'end_turn',
      usage: isRecord(rec['usage']) ? rec['usage'] : null,
    };
  }

  async cancel(sessionId: string): Promise<void> {
    if (!this.isAlive) {
      return;
    }
    await this.client
      .notify(this.write.bind(this), 'session/cancel', { sessionId })
      .catch(() => {});
  }

  async closeSession(sessionId: string): Promise<void> {
    if (!this.isAlive) {
      return;
    }
    await this.client
      .request(this.write.bind(this), 'session/close', { sessionId }, 3000)
      .catch(() => {});
  }

  async respondPermission(
    requestId: string | number,
    outcome:
      | { readonly outcome: 'cancelled' }
      | { readonly outcome: 'selected'; readonly optionId: string },
  ): Promise<void> {
    await this.client.respond(this.write.bind(this), requestId, { outcome });
  }

  async respondError(requestId: string | number, code: number, message: string): Promise<void> {
    await this.client.respondError(this.write.bind(this), requestId, code, message);
  }

  async drainNotifications(): Promise<void> {
    await this.client.idle();
  }

  async close(graceMs?: number): Promise<void> {
    if (this.disposed) {
      return;
    }
    this.disposed = true;
    const handle = this.handle;
    this.client.close();
    if (handle === null) {
      return;
    }
    try {
      handle.closeStdin();
    } catch {
      // Stdin may already be closed.
    }
    const waitMs = graceMs ?? this.graceMs;
    if (this.exitWatch !== null) {
      let timer: ReturnType<typeof setTimeout> | undefined;
      const done = await Promise.race([
        this.exitWatch.then(() => true),
        new Promise<boolean>((resolve) => {
          timer = setTimeout(() => resolve(false), Math.max(250, Math.min(waitMs, 1500)));
        }),
      ]);
      if (timer !== undefined) {
        clearTimeout(timer);
      }
      if (!done && this.exitResult === null) {
        await handle.stop(waitMs).catch(() => {});
        await this.exitWatch.catch(() => {});
      }
    }
  }

  private async write(line: string): Promise<void> {
    if (this.handle === null || this.disposed) {
      throw new JsonRpcRequestError('TRANSPORT_CLOSED', 'Antigravity ACP transport is closed.');
    }
    await this.handle.writeStdin(line);
  }
}
