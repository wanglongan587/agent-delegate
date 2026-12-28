import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import type { ManagedSpawnSpec } from '../../../ports/process-supervisor.js';
import type { ManagedExitResult, ManagedProcessHandle } from '../../../ports/process-supervisor.js';
import { resolveSpawnTarget } from '../../../config/win32-spawn.js';
import type { StdoutLineFrame } from '../../../ports/process-supervisor.js';
import { normalizeToolResultContent } from '../_shared/driver-utils.js';
import { runProbeCommand } from '../../../config/probe-runner.js';
import {
  materializeVerifiedAsset,
  PI_APPROVAL_HOOK_SHA256,
  PI_SELFTEST_EXTENSION_SHA256,
  sha256Hex,
} from './pi-rpc-assets.js';
import {
  PiRpcProcess,
  type PiRpcExit,
  type PiRpcRecordSink,
  type PiRpcTransport,
} from './pi-rpc-process.js';
import {
  classifyUiRequest,
  PI_RPC_PROTOCOL_VERSION,
  samePiSessionPath,
} from './pi-rpc-protocol.js';

const PI_SELFTEST_MODEL = 'agent-delegate-selftest/fake';
const PI_SELFTEST_TOOL = 'agent_delegate_selftest_count';
const DEFAULT_SELFTEST_BUDGET_MS = 15_000;
const FAILED_CERT_TTL_MS = 60_000;

export interface PiRpcFlags {
  readonly noContextFiles: boolean;
  readonly noApprove: boolean;
  readonly builtinMcp: boolean;
}

export interface PiRpcCertification {
  readonly certified: boolean;
  readonly mcpSupported: boolean;
  readonly reasons: readonly string[];
  /** Content fingerprint the result is valid for (null when it could not be computed). */
  readonly key: string | null;
  readonly flags: PiRpcFlags;
  readonly version: string | null;
  readonly durationMs: number;
}

interface PiRpcSpawnSurface {
  spawnManaged(spec: ManagedSpawnSpec): Promise<ManagedProcessHandle>;
}

export interface CertifyPiRpcOptions {
  readonly supervisor: PiRpcSpawnSurface;
  readonly binary: string;
  readonly env: NodeJS.ProcessEnv;
  /** Parent directory for the private self-test workspace (defaults to the OS temp dir). */
  readonly workRoot?: string;
  readonly budgetMs?: number;
  readonly signal?: AbortSignal;
  /** Local counting sentinel used as every proxy so any network attempt is observable. */
  readonly networkSentinelUrl?: string;
  /** Test seam for the positive network control (never set in production). */
  readonly extraEnv?: NodeJS.ProcessEnv;
}

export type PiRpcCertifier = (opts: CertifyPiRpcOptions) => Promise<PiRpcCertification>;

const CREDENTIAL_KEY = /(API_KEY|TOKEN|SECRET|PASSWORD|CREDENTIAL|AUTH)/i;
export const LEGACY_WRITABLE_ENV = 'AGENT_DELEGATE_PI_ALLOW_LEGACY_WRITABLE';

/** Environment for the offline self-test: no credentials, temp HOME, PI_OFFLINE=1, dead-end proxies. */
function buildSelftestEnv(
  base: NodeJS.ProcessEnv,
  tmp: string,
  sentinelUrl: string,
): NodeJS.ProcessEnv {
  const env: NodeJS.ProcessEnv = {};
  for (const [k, v] of Object.entries(base)) {
    if (typeof v !== 'string' || CREDENTIAL_KEY.test(k) || k === LEGACY_WRITABLE_ENV) {
      continue;
    }
    env[k] = v;
  }
  const home = path.join(tmp, 'home');
  env['HOME'] = home;
  env['USERPROFILE'] = home;
  env['APPDATA'] = path.join(home, 'AppData', 'Roaming');
  env['LOCALAPPDATA'] = path.join(home, 'AppData', 'Local');
  env['XDG_CONFIG_HOME'] = path.join(home, '.config');
  env['PI_CODING_AGENT_DIR'] = path.join(tmp, 'agent');
  env['PI_OFFLINE'] = '1';
  for (const k of [
    'HTTP_PROXY',
    'HTTPS_PROXY',
    'ALL_PROXY',
    'http_proxy',
    'https_proxy',
    'all_proxy',
  ]) {
    env[k] = sentinelUrl;
  }
  env['NODE_USE_ENV_PROXY'] = '1';
  delete env['NO_PROXY'];
  delete env['no_proxy'];
  return env;
}

export function parseRpcHelp(help: string): {
  readonly missing: readonly string[];
  readonly flags: PiRpcFlags;
} {
  const has = (re: RegExp): boolean => re.test(help);
  const tok = (t: string): RegExp =>
    new RegExp(`(?:^|[\\s,])${t.replace(/[-]/g, '\\-')}(?=[\\s,<=]|$)`, 'm');
  const checks: Array<[string, boolean]> = [
    ['--mode', has(tok('--mode'))],
    ['rpc', has(/\brpc\b/)],
    ['--session', has(tok('--session'))],
    ['-ne/--no-extensions', has(tok('-ne')) || has(tok('--no-extensions'))],
    ['--no-mcp', has(tok('--no-mcp'))],
    ['-e/--extension', has(tok('-e')) || has(tok('--extension'))],
    ['-ns/--no-skills', has(tok('-ns')) || has(tok('--no-skills'))],
    ['-np/--no-prompt-templates', has(tok('-np')) || has(tok('--no-prompt-templates'))],
    ['--skill', has(tok('--skill'))],
  ];
  return {
    missing: checks.filter(([, ok]) => !ok).map(([name]) => name),
    flags: {
      noContextFiles: has(tok('-nc')) || has(tok('--no-context-files')),
      noApprove: has(tok('-na')) || has(tok('--no-approve')),
      builtinMcp: has(/\bpi\s+mcp\b/) && has(/builtin:<name>/i),
    },
  };
}

/** Adapter: supervisor handle → `PiRpcTransport`. */
export function transportFromHandle(handle: ManagedProcessHandle): PiRpcTransport {
  return {
    processRunId: handle.runId,
    pid: handle.pid,
    logPath: handle.logPath,
    stderrPath: handle.stderrPath,
    writeLine: (line) => handle.writeStdin(`${line}\n`),
    closeStdin: () => handle.closeStdin(),
    stop: (graceMs) => handle.stop(graceMs),
    wait: async (): Promise<PiRpcExit> => {
      const exit: ManagedExitResult = await handle.wait();
      return {
        exitCode: exit.exitCode,
        signal: exit.signal,
        timedOut: exit.timedOut,
        stopRequested: exit.stopRequested,
        logPath: exit.logPath,
        stderrPath: exit.stderrPath,
        reason: 'exit',
      };
    },
  };
}

class SelftestSink implements PiRpcRecordSink {
  readonly failures: string[] = [];
  readonly extensionErrors: string[] = [];
  private confirms = 0;
  private readonly starts = new Map<string, string>();
  private readonly ends = new Map<string, { isError: boolean; duration: boolean; text: string }>();
  private completed = false;
  private resolveDone!: (ok: boolean) => void;
  readonly done = new Promise<boolean>((resolve) => {
    this.resolveDone = resolve;
  });

  constructor(private readonly proc: PiRpcProcess) {}

  private fail(msg: string): void {
    this.failures.push(msg);
    this.finish(false);
  }

  private finish(ok: boolean): void {
    if (!this.completed) {
      this.completed = true;
      this.resolveDone(ok);
    }
  }

  onRecord(rec: Record<string, unknown>): void {
    if (this.completed) {
      return;
    }
    const type = rec['type'];
    if (type === 'extension_error') {
      const errText =
        typeof rec['error'] === 'string'
          ? rec['error']
          : typeof rec['message'] === 'string'
            ? rec['message']
            : 'unknown extension error';
      this.extensionErrors.push(errText);
      this.fail(`extension error during self-test: ${errText}`);
      return;
    }
    if (type === 'extension_ui_request') {
      const cls = classifyUiRequest(rec);
      if (cls.kind === 'notify') {
        return;
      }
      if (cls.kind !== 'ok') {
        if ('uiId' in cls && cls.uiId !== null) {
          void this.proc.respondUi(cls.uiId, { cancelled: true });
        }
        this.fail(`unexpected UI dialog during self-test (${cls.kind})`);
        return;
      }
      this.confirms += 1;
      if (this.starts.get(cls.toolCallId) !== cls.toolName) {
        void this.proc.respondUi(cls.uiId, { cancelled: true });
        this.fail('permission envelope did not match an open tool_execution_start');
        return;
      }
      void this.proc.respondUi(
        cls.uiId,
        this.confirms === 1 ? { cancelled: true } : { confirmed: true },
      );
      return;
    }
    if (type === 'tool_execution_start') {
      const id = rec['toolCallId'];
      const name = rec['toolName'];
      if (typeof id !== 'string' || typeof name !== 'string' || this.starts.has(id)) {
        this.fail('invalid or duplicate tool_execution_start');
        return;
      }
      this.starts.set(id, name);
      return;
    }
    if (type === 'tool_execution_end') {
      const id = rec['toolCallId'];
      if (typeof id !== 'string') {
        this.fail('invalid tool_execution_end');
        return;
      }
      const result = rec['result'];
      const content =
        typeof result === 'object' && result !== null && 'content' in result
          ? (result as { content: unknown }).content
          : result;
      this.ends.set(id, {
        isError: rec['isError'] === true,
        duration: typeof rec['durationMs'] === 'number',
        text: normalizeToolResultContent(content),
      });
      return;
    }
    if (type === 'agent_settled') {
      this.evaluate(rec['aborted'] === true);
    }
  }

  private evaluate(aborted: boolean): void {
    const first = this.ends.get('selftest-call-1');
    const second = this.ends.get('selftest-call-2');
    if (aborted) {
      this.fail('self-test turn settled as aborted');
    } else if (this.confirms !== 2) {
      this.fail(`expected exactly 2 permission dialogs, saw ${String(this.confirms)}`);
    } else if (first === undefined || !first.isError || first.duration) {
      this.fail(
        'cancelled tool call was not blocked (deny must yield an error end without durationMs)',
      );
    } else if (
      second === undefined ||
      second.isError ||
      !second.duration ||
      !second.text.includes('agent-delegate-selftest-count:1')
    ) {
      this.fail('confirmed tool call did not execute exactly once');
    } else {
      this.finish(true);
    }
  }

  onMalformed(): void {
    this.fail('malformed stdout record during self-test');
  }

  onParseError(): void {
    this.fail('RPC parse error during self-test');
  }

  onClosed(exit: PiRpcExit): void {
    if (!this.completed) {
      this.fail(`self-test process exited early (exit=${String(exit.exitCode)})`);
    }
  }
}

async function raceTimeout<T>(p: Promise<T>, ms: number): Promise<T | 'timeout'> {
  return await new Promise((resolve) => {
    const t = setTimeout(() => resolve('timeout'), Math.max(0, ms));
    t.unref?.();
    p.then(
      (v) => {
        clearTimeout(t);
        resolve(v);
      },
      () => {
        clearTimeout(t);
        resolve('timeout');
      },
    );
  });
}

const contentHashMemo = new Map<string, string>();
/** SHA-256 of a file, memoized by (realpath, mtimeMs, size): any of the three changing re-hashes. */
function hashFileMemoized(file: string): string | null {
  try {
    const real = fs.realpathSync.native(file);
    const st = fs.statSync(real);
    const memoKey = `${real}|${String(st.mtimeMs)}|${String(st.size)}`;
    const hit = contentHashMemo.get(memoKey);
    if (hit !== undefined) {
      return hit;
    }
    const h = sha256Hex(fs.readFileSync(real));
    contentHashMemo.set(memoKey, h);
    return h;
  } catch {
    return null;
  }
}

function findPackageJson(startFile: string): string | null {
  let dir = path.dirname(path.resolve(startFile));
  for (let i = 0; i < 6; i += 1) {
    const cand = path.join(dir, 'package.json');
    if (fs.existsSync(cand)) {
      return cand;
    }
    const parent = path.dirname(dir);
    if (parent === dir) {
      break;
    }
    dir = parent;
  }
  return null;
}

/** Content fingerprint of the launcher chain + package.json + pinned assets + protocol version. */
function computePiBinaryFingerprint(binary: string, env: NodeJS.ProcessEnv): string {
  const target = resolveSpawnTarget(binary, ['--help'], env);
  const parts: string[] = [
    `proto=${String(PI_RPC_PROTOCOL_VERSION)}`,
    `hook=${PI_APPROVAL_HOOK_SHA256}`,
    `selftest=${PI_SELFTEST_EXTENSION_SHA256}`,
  ];
  const files = new Set<string>([target.command]);
  const script = target.args.find((a) => /\.(?:c|m)?js$/i.test(a));
  if (script !== undefined) {
    files.add(script);
  }
  const pkgAnchor = script ?? target.command;
  const pkg = findPackageJson(pkgAnchor);
  if (pkg !== null) {
    files.add(pkg);
  }
  for (const f of [...files].sort()) {
    parts.push(`file=${path.basename(f)}:${hashFileMemoized(f) ?? 'unreadable'}`);
  }
  return sha256Hex(parts.join('\n'));
}

export async function certifyPiRpc(opts: CertifyPiRpcOptions): Promise<PiRpcCertification> {
  const started = Date.now();
  const budget = Math.min(opts.budgetMs ?? DEFAULT_SELFTEST_BUDGET_MS, DEFAULT_SELFTEST_BUDGET_MS);
  const deadline = started + budget;
  const remaining = (): number => Math.max(0, deadline - Date.now());
  const reasons: string[] = [];
  let flags: PiRpcFlags = { noContextFiles: false, noApprove: false, builtinMcp: false };
  let version: string | null = null;
  let key: string | null = null;
  const result = (certified: boolean): PiRpcCertification => ({
    certified,
    mcpSupported: certified && flags.builtinMcp,
    reasons,
    key,
    flags,
    version,
    durationMs: Date.now() - started,
  });

  try {
    key = computePiBinaryFingerprint(opts.binary, opts.env);
  } catch (err) {
    reasons.push(
      `could not fingerprint binary: ${err instanceof Error ? err.message : String(err)}`,
    );
    return result(false);
  }

  const probeEnv = { ...opts.env, PI_OFFLINE: '1' };
  const help = await runProbeCommand({
    binary: opts.binary,
    args: ['--help'],
    env: probeEnv,
    cwd: opts.workRoot ?? os.tmpdir(),
    timeoutMs: Math.min(5_000, remaining()),
    ...(opts.signal !== undefined ? { signal: opts.signal } : {}),
  });
  const helpText = `${help.stdout}\n${help.stderr}`;
  if (!help.ok && helpText.trim().length === 0) {
    reasons.push(`pi --help failed: ${help.error ?? help.code}`);
    return result(false);
  }
  const parsed = parseRpcHelp(helpText);
  flags = parsed.flags;
  if (parsed.missing.length > 0) {
    reasons.push(
      `pi --help does not advertise required RPC isolation flags: ${parsed.missing.join(', ')}`,
    );
    return result(false);
  }
  const ver = await runProbeCommand({
    binary: opts.binary,
    args: ['--version'],
    env: probeEnv,
    cwd: opts.workRoot ?? os.tmpdir(),
    timeoutMs: Math.min(5_000, remaining()),
  });
  version = ver.ok ? (ver.stdout.trim().split(/\r?\n/)[0] ?? null) : null;
  key = sha256Hex(`${key}\nhelp=${sha256Hex(helpText)}\nversion=${version ?? ''}`);

  if (remaining() <= 0) {
    reasons.push('self-test budget exhausted before the protocol run');
    return result(false);
  }

  const tmp = fs.mkdtempSync(path.join(opts.workRoot ?? os.tmpdir(), 'ad-pi-selftest-'));
  const proc = new PiRpcProcess();
  let handle: ManagedProcessHandle | null = null;
  try {
    fs.mkdirSync(path.join(tmp, 'home'), { recursive: true });
    fs.mkdirSync(path.join(tmp, 'agent'), { recursive: true });
    fs.mkdirSync(path.join(tmp, 'work'), { recursive: true });
    const assetsDir = path.join(tmp, 'assets');
    const hook = materializeVerifiedAsset({ name: 'approval-hook.mjs', privateDir: assetsDir });
    const ext = materializeVerifiedAsset({ name: 'selftest-extension.mjs', privateDir: assetsDir });
    const session = path.join(tmp, 'agent', 'session.jsonl');
    const sentinel = opts.networkSentinelUrl ?? 'http://127.0.0.1:9';
    const env = { ...buildSelftestEnv(opts.env, tmp, sentinel), ...(opts.extraEnv ?? {}) };
    if (flags.builtinMcp) {
      fs.writeFileSync(
        path.join(tmp, 'agent', 'mcp.json'),
        `${JSON.stringify({ autoEnableCodemode: false, mcpServers: {} })}\n`,
        { mode: 0o600 },
      );
    }
    const mcpArgs = flags.builtinMcp ? ['-e', 'builtin:mcp'] : ['--no-mcp'];
    const args = [
      '--mode',
      'rpc',
      '--session',
      session,
      '-ne',
      ...mcpArgs,
      '-e',
      hook,
      '-e',
      ext,
      ...(flags.noContextFiles ? ['-nc'] : []),
      '-ns',
      '-np',
      ...(flags.noApprove ? ['-na'] : []),
      '--model',
      PI_SELFTEST_MODEL,
      '--tools',
      PI_SELFTEST_TOOL,
    ];
    const sink = new SelftestSink(proc);
    proc.setSink(sink);
    const runId = `pi_selftest_${crypto.randomBytes(4).toString('hex')}`;
    try {
      handle = await opts.supervisor.spawnManaged({
        runId,
        command: opts.binary,
        args,
        cwd: path.join(tmp, 'work'),
        env,
        graceMs: 2_000,
        onStdoutLine: (f: StdoutLineFrame) => proc.ingestFrame(f),
        onOversizedStdoutLine: (i) => proc.ingestOversized(i),
      });
    } catch (err) {
      proc.abandon();
      reasons.push(`self-test spawn failed: ${err instanceof Error ? err.message : String(err)}`);
      return result(false);
    }
    proc.attach(transportFromHandle(handle));

    const protocol = (async (): Promise<boolean> => {
      const statePromise = proc.sendCommand('get_state', {}, Math.max(1, remaining()));
      statePromise.catch(() => {});
      await proc.waitForReady();
      if (!proc.readySeen) {
        reasons.push('no ready notification from the approval hook (hook not loaded?)');
        return false;
      }
      const st = await statePromise;
      const data = st.data;
      if (!st.success || data === undefined) {
        reasons.push('get_state failed');
        return false;
      }
      const sf = data['sessionFile'];
      const model = data['model'];
      if (typeof sf !== 'string' || !samePiSessionPath(sf, session)) {
        reasons.push('get_state.sessionFile does not match the planned session path');
        return false;
      }
      if (typeof model !== 'object' || model === null) {
        reasons.push('get_state reported no model');
        return false;
      }
      const prompt = await proc.sendCommand(
        'prompt',
        { message: 'agent-delegate self-test' },
        Math.max(1, remaining()),
      );
      if (!prompt.success || prompt.data?.['disposition'] !== 'started') {
        reasons.push(
          `self-test prompt was not started (${prompt.error ?? String(prompt.data?.['disposition'])})`,
        );
        return false;
      }
      const ok = await sink.done;
      reasons.push(...sink.failures);
      if (!ok) {
        return false;
      }
      const postState = await proc.sendCommand('get_state', {}, Math.max(1, remaining()));
      const postData = postState.data;
      if (!postState.success || postData === undefined) {
        reasons.push('post-settled get_state failed');
        return false;
      }
      if (
        postData['isStreaming'] !== false ||
        postData['isCompacting'] !== false ||
        postData['pendingMessageCount'] !== 0
      ) {
        reasons.push(
          `post-settled get_state was not idle (isStreaming=${String(postData['isStreaming'])}, isCompacting=${String(postData['isCompacting'])}, pending=${String(postData['pendingMessageCount'])})`,
        );
        return false;
      }
      const postSf = postData['sessionFile'];
      if (typeof postSf !== 'string' || !samePiSessionPath(postSf, session)) {
        reasons.push('post-settled get_state.sessionFile mismatch');
        return false;
      }
      return true;
    })().catch((err: unknown) => {
      reasons.push(`self-test protocol error: ${err instanceof Error ? err.message : String(err)}`);
      return false;
    });

    const outcome = await raceTimeout(protocol, remaining());
    let ok = outcome === true;
    if (outcome === 'timeout') {
      reasons.push(`self-test exceeded its ${String(budget)}ms budget`);
      ok = false;
    }
    // Orderly shutdown: EOF → grace → supervisor stop. Always bounded.
    await proc.closeStdin();
    const exited = await raceTimeout(
      proc.waitForClose(),
      ok ? Math.min(3_000, Math.max(500, remaining())) : 500,
    );
    if (exited === 'timeout' && !proc.closed) {
      if (ok) {
        reasons.push('self-test process did not exit after EOF');
        ok = false;
      }
      await handle.stop(1_000).catch(() => {});
      await raceTimeout(proc.waitForClose(), 3_000);
    }
    return result(ok && reasons.length === 0);
  } catch (err) {
    reasons.push(`self-test error: ${err instanceof Error ? err.message : String(err)}`);
    return result(false);
  } finally {
    if (handle !== null && !proc.closed) {
      await handle.stop(500).catch(() => {});
    }
    try {
      fs.rmSync(tmp, { recursive: true, force: true });
    } catch {
      // best effort
    }
  }
}

/** Per-driver certification cache keyed by binary content fingerprint. */
export class PiRpcCertificationCache {
  private readonly entries = new Map<
    string,
    {
      readonly promise: Promise<PiRpcCertification>;
      failedAt: number | null;
      settled: PiRpcCertification | null;
    }
  >();

  constructor(private readonly certifier: PiRpcCertifier = certifyPiRpc) {}

  /** Synchronous cache lookup (no self-test): the cached verdict for this binary content, if fresh. */
  peek(opts: Pick<CertifyPiRpcOptions, 'binary' | 'env'>): PiRpcCertification | null {
    let fingerprint: string;
    try {
      fingerprint = computePiBinaryFingerprint(opts.binary, opts.env);
    } catch {
      return null;
    }
    const hit = this.entries.get(`${opts.binary}|${fingerprint}`);
    if (hit === undefined || hit.settled === null) {
      return null;
    }
    if (hit.failedAt !== null && Date.now() - hit.failedAt >= FAILED_CERT_TTL_MS) {
      return null;
    }
    return hit.settled;
  }

  async get(opts: CertifyPiRpcOptions): Promise<PiRpcCertification> {
    let fingerprint: string;
    try {
      fingerprint = computePiBinaryFingerprint(opts.binary, opts.env);
    } catch (err) {
      return {
        certified: false,
        mcpSupported: false,
        reasons: [
          `could not fingerprint binary: ${err instanceof Error ? err.message : String(err)}`,
        ],
        key: null,
        flags: { noContextFiles: false, noApprove: false, builtinMcp: false },
        version: null,
        durationMs: 0,
      };
    }
    const cacheKey = `${opts.binary}|${fingerprint}`;
    const hit = this.entries.get(cacheKey);
    if (
      hit !== undefined &&
      (hit.failedAt === null || Date.now() - hit.failedAt < FAILED_CERT_TTL_MS)
    ) {
      return hit.promise;
    }
    const entry: {
      promise: Promise<PiRpcCertification>;
      failedAt: number | null;
      settled: PiRpcCertification | null;
    } = {
      promise: this.certifier(opts).catch((err: unknown): PiRpcCertification => ({
        certified: false,
        mcpSupported: false,
        reasons: [`self-test threw: ${err instanceof Error ? err.message : String(err)}`],
        key: null,
        flags: { noContextFiles: false, noApprove: false, builtinMcp: false },
        version: null,
        durationMs: 0,
      })),
      failedAt: null,
      settled: null,
    };
    this.entries.set(cacheKey, entry);
    const res = await entry.promise;
    entry.settled = res;
    if (!res.certified) {
      entry.failedAt = Date.now();
    }
    if (res.reasons.some((r) => r.includes('budget') || r.includes('aborted'))) {
      // Budget/abort failures are environmental: never cache them.
      this.entries.delete(cacheKey);
    }
    return res;
  }

  clear(): void {
    this.entries.clear();
  }
}
