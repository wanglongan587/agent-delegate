import { type ChildProcessByStdio, execFile, spawn } from 'node:child_process';
import type { Readable, Writable } from 'node:stream';
import { ReadBuffer, serializeMessage } from '@modelcontextprotocol/sdk/shared/stdio.js';
import type { Transport } from '@modelcontextprotocol/sdk/shared/transport.js';
import { ErrorCode, type JSONRPCMessage } from '@modelcontextprotocol/sdk/types.js';
import { FORBIDDEN_TOKEN_ENV_KEYS, sanitizeSecretEnv } from '../../config/env-sanitizer.js';
import { resolveSpawnTarget } from '../../config/win32-spawn.js';
import type { McpAssetServer, McpPoolExecFileFn, McpPoolKillFn } from './types.js';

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

export function buildSanitizedMcpStdioEnv(params: {
  readonly server: McpAssetServer;
  readonly baseEnv: NodeJS.ProcessEnv;
  readonly platform: NodeJS.Platform;
  readonly daemonToken: string | undefined;
  readonly internalRunTokens: readonly string[];
}): Record<string, string> {
  const { server, baseEnv, platform, daemonToken, internalRunTokens } = params;
  const candidate: Record<string, string> = {};

  for (const [key, value] of Object.entries(baseEnv)) {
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
    const val = platform === 'win32' ? getEnvCaseInsensitive(baseEnv, envKey) : baseEnv[envKey];
    if (typeof val === 'string') {
      candidate[envKey] = val;
    }
  }

  const secrets: (string | undefined)[] = [
    daemonToken,
    getEnvCaseInsensitive(baseEnv, 'AGENT_DELEGATE_DAEMON_TOKEN'),
    ...internalRunTokens,
  ];
  if (server.bearerTokenEnvVar) {
    secrets.push(
      platform === 'win32'
        ? getEnvCaseInsensitive(baseEnv, server.bearerTokenEnvVar)
        : baseEnv[server.bearerTokenEnvVar],
    );
  }

  return sanitizeSecretEnv(candidate, secrets);
}

export function defaultMcpKillFn(pid: number, signal: NodeJS.Signals): void {
  try {
    process.kill(pid, signal);
  } catch {
    // Ignore ESRCH / EPERM when process already exited.
  }
}

export function defaultMcpExecFileFn(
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

interface ManagedStdioTransportOptions {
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
export class ManagedStdioClientTransport implements Transport {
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
        next.length > MAX_STDERR_TAIL_BYTES
          ? next.slice(next.length - MAX_STDERR_TAIL_BYTES)
          : next;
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
      throw new McpPoolError(
        ErrorCode.ConnectionClosed,
        'MCP stdio child process is not connected.',
      );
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
          this.options.killFn(-pid, 'SIGTERM');
          this.options.killFn(pid, 'SIGTERM');
        } else if (graceMs > 0) {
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
