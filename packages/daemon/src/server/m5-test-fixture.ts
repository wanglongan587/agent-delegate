import assert from 'node:assert/strict';
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import {
  type DriverRunDetailResponse,
  DriverRunDetailResponseSchema,
  type EventEnvelope,
  EventEnvelopeSchema,
} from '@agent-delegate/contracts';
import { startDaemonRuntime, type RunningDaemonHandle } from '../cli/daemon-serve-runtime.js';
import { m5ConfigureServer } from '../cli/m5-serve-config.js';

/**
 * Shared fixture helpers for the M5 integration tests (`server/m5-routes*.test.ts`,
 * `cli/m5-commands.test.ts`). Test-support only; NOT exported from `src/index.ts`.
 */
const THIS_DIR = path.dirname(fileURLToPath(import.meta.url));
const HARNESS_DIR = path.resolve(THIS_DIR, '../../test-harness');

export const FAKE_BINS = {
  'claude-code': path.join(HARNESS_DIR, 'fake-claude'),
  codex: path.join(HARNESS_DIR, 'fake-codex'),
  opencode: path.join(HARNESS_DIR, 'fake-opencode'),
  pi: path.join(HARNESS_DIR, 'fake-pi'),
  antigravity: path.join(HARNESS_DIR, 'fake-agy'),
} as const;

export interface IsolatedEnv {
  readonly tmp: string;
  readonly home: string;
  readonly env: NodeJS.ProcessEnv;
}

const HOST_LEAKING_ENV_KEYS = [
  'CODEX_HOME',
  'OPENCODE_CONFIG',
  'OPENCODE_CONFIG_DIR',
  'PI_CODING_AGENT_DIR',
  'CLAUDE_CONFIG_DIR',
  'FAKE_CLI_SCENARIO',
  'FAKE_CLI_SCENARIO_FILE',
  'AGENT_DELEGATE_DAEMON_TOKEN',
  'DAEMON_TOKEN',
  'AGENT_DELEGATE_AUTO_SCAN_NATIVE_SESSIONS',
  'AGENT_DELEGATE_AGY_BIN',
] as const;

/** Builds an isolated env: private HOME/USERPROFILE + APPDATA/LOCALAPPDATA/XDG_DATA_HOME + TMPDIR, all four `AGENT_DELEGATE_*_BIN` → fake CLIs. */
export function makeIsolatedEnv(prefix: string, extra: NodeJS.ProcessEnv = {}): IsolatedEnv {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  const home = path.join(tmp, 'home');
  const tmpDir = path.join(tmp, 'tmp');
  const appData = path.join(home, 'AppData', 'Roaming');
  const localAppData = path.join(home, 'AppData', 'Local');
  const xdgDataHome = path.join(home, '.local', 'share');
  fs.mkdirSync(home, { recursive: true });
  fs.mkdirSync(tmpDir, { recursive: true });
  fs.mkdirSync(appData, { recursive: true });
  fs.mkdirSync(localAppData, { recursive: true });
  fs.mkdirSync(xdgDataHome, { recursive: true });
  const env: NodeJS.ProcessEnv = {
    PATH: process.env['PATH'] ?? '',
    HOME: home,
    USERPROFILE: home,
    APPDATA: appData,
    LOCALAPPDATA: localAppData,
    XDG_DATA_HOME: xdgDataHome,
    TMPDIR: tmpDir,
    TMP: tmpDir,
    TEMP: tmpDir,
    FAKE_CLI_STATE_DIR: path.join(tmp, 'fake-state'),
    AGENT_DELEGATE_CLAUDE_BIN: FAKE_BINS['claude-code'],
    AGENT_DELEGATE_CODEX_BIN: FAKE_BINS.codex,
    AGENT_DELEGATE_OPENCODE_BIN: FAKE_BINS.opencode,
    AGENT_DELEGATE_PI_BIN: FAKE_BINS.pi,
    AGENT_DELEGATE_ANTIGRAVITY_BIN: FAKE_BINS.antigravity,
    // Existing M3/M4/M5 route tests exercise fake-pi in non-strict JSON legacy mode.
    AGENT_DELEGATE_PI_ALLOW_LEGACY_WRITABLE: '1',
    AGENT_DELEGATE_SUPERVISOR_BACKEND: 'process_group',
  };
  for (const key of HOST_LEAKING_ENV_KEYS) {
    delete env[key];
  }
  return { tmp, home, env: { ...env, ...extra } };
}

export async function startM5Daemon(iso: IsolatedEnv): Promise<RunningDaemonHandle> {
  return startDaemonRuntime({
    stateDir: path.join(iso.tmp, 'state'),
    host: '127.0.0.1',
    port: 0,
    env: iso.env,
    configureServer: m5ConfigureServer({ env: iso.env, userHomeDir: iso.home }),
  });
}

export function apiHeaders(handle: RunningDaemonHandle): Record<string, string> {
  return { Authorization: `Bearer ${handle.daemonToken}` };
}

export interface RawHttpRequestOptions {
  readonly method: 'GET' | 'POST' | 'DELETE';
  readonly path: string;
  readonly headers?: Readonly<Record<string, string>>;
  /** Raw request body sent verbatim (string) — lets tests send intentionally invalid JSON. */
  readonly body?: string;
  readonly timeoutMs?: number;
}

export interface RawHttpResponse {
  readonly status: number;
  readonly headers: http.IncomingHttpHeaders;
  readonly text: string;
}

/**
 * Raw `node:http` transport for the M5 integration tests. `fetch`/undici silently DROPS forbidden
 * headers (notably `Host`), which would make anti-DNS-rebinding assertions untestable (the server
 * would see the good default Host and answer 200 instead of 403). `node:http` sends exactly the
 * headers we specify, so bad-Host requests really reach the daemon. Locally implemented on purpose:
 * `tests/e2e/**` is owned by M6 and must never be imported here.
 */
export function rawHttpRequest(
  handle: RunningDaemonHandle,
  options: RawHttpRequestOptions,
): Promise<RawHttpResponse> {
  const bodyBuffer = options.body !== undefined ? Buffer.from(options.body, 'utf8') : undefined;
  const headers: Record<string, string | number> = { Connection: 'close', ...options.headers };
  if (bodyBuffer !== undefined) {
    headers['Content-Length'] = bodyBuffer.byteLength;
  }
  return new Promise<RawHttpResponse>((resolve, reject) => {
    const req = http.request(
      {
        hostname: handle.address.host,
        port: handle.address.port,
        path: options.path,
        method: options.method,
        agent: false,
        headers,
      },
      (res) => {
        const chunks: Buffer[] = [];
        res.on('data', (chunk: Buffer) => chunks.push(chunk));
        res.on('error', reject);
        res.on('end', () => {
          resolve({
            status: res.statusCode ?? 0,
            headers: res.headers,
            text: Buffer.concat(chunks).toString('utf8'),
          });
        });
      },
    );
    req.setTimeout(options.timeoutMs ?? 30_000, () => {
      req.destroy(new Error(`raw ${options.method} ${options.path} timed out`));
    });
    req.on('error', reject);
    if (bodyBuffer !== undefined) {
      req.write(bodyBuffer);
    }
    req.end();
  });
}

export async function api<T = unknown>(
  handle: RunningDaemonHandle,
  method: 'GET' | 'POST',
  apiPath: string,
  body?: unknown,
): Promise<{ status: number; body: T }> {
  const res = await rawHttpRequest(handle, {
    method,
    path: apiPath,
    headers: { ...apiHeaders(handle), ...(body !== undefined ? { 'Content-Type': 'application/json' } : {}) },
    ...(body !== undefined ? { body: JSON.stringify(body) } : {}),
  });
  assert.ok(res.text.trim().length > 0, `${method} ${apiPath} returned an empty body`);
  return { status: res.status, body: JSON.parse(res.text) as T };
}

export async function getRun(handle: RunningDaemonHandle, runId: string): Promise<DriverRunDetailResponse> {
  const res = await api<unknown>(handle, 'GET', `/api/driver-runs/${encodeURIComponent(runId)}`);
  assert.equal(res.status, 200, `GET run ${runId} -> ${res.status}`);
  return DriverRunDetailResponseSchema.parse(res.body);
}

export async function waitForRunStatus(
  handle: RunningDaemonHandle,
  runId: string,
  predicate: (status: DriverRunDetailResponse['status']) => boolean,
  timeoutMs = 30_000,
): Promise<DriverRunDetailResponse> {
  const deadline = Date.now() + timeoutMs;
  let last: DriverRunDetailResponse | null = null;
  while (Date.now() < deadline) {
    last = await getRun(handle, runId);
    if (predicate(last.status)) {
      return last;
    }
    await new Promise((r) => setTimeout(r, 40));
  }
  throw new Error(`run ${runId} never satisfied status predicate within ${timeoutMs}ms (last=${last?.status})`);
}

export const isTerminal = (s: DriverRunDetailResponse['status']): boolean =>
  s === 'completed' || s === 'failed' || s === 'aborted' || s === 'timed_out' || s === 'stopped';

export async function listEvents(handle: RunningDaemonHandle): Promise<EventEnvelope[]> {
  const res = await api<{ events: unknown[] }>(handle, 'GET', '/api/events?after_seq=0&limit=5000');
  assert.equal(res.status, 200);
  return res.body.events.map((e) => EventEnvelopeSchema.parse(e));
}

/**
 * Finds the most recent `run.starting` event's run_id that is not one of `exclude` AND whose run
 * is still non-terminal. Skipping terminal runs is essential when earlier CLI-created runs of the
 * same test already finished (e.g. an exit0-error run): the caller wants the NEW ACTIVE background
 * run, never a stale finished one whose status can no longer satisfy a `running` predicate.
 */
export async function waitForNewRunId(handle: RunningDaemonHandle, exclude: readonly string[], timeoutMs = 15_000): Promise<string> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    const events = await listEvents(handle);
    const starts = events.filter((e) => e.event_type === 'run.starting' && e.run_id !== null && !exclude.includes(e.run_id ?? ''));
    for (let i = starts.length - 1; i >= 0; i -= 1) {
      const runId = starts[i]?.run_id;
      if (runId === undefined || runId === null) {
        continue;
      }
      const detail = await getRun(handle, runId);
      if (!isTerminal(detail.status)) {
        return runId;
      }
    }
    await new Promise((r) => setTimeout(r, 50));
  }
  throw new Error(`no new non-terminal run.starting event within ${timeoutMs}ms`);
}

export async function cleanupDir(dir: string): Promise<void> {
  await fs.promises.rm(dir, { recursive: true, force: true, maxRetries: 15, retryDelay: 100 });
}
