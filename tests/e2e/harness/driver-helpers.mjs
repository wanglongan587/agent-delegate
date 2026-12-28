import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

import {
  assertMode,
  assertNoGroupOrWorldBits,
  extractCanonicalEvent,
  runSharedContractProbe,
} from './assertions.mjs';
import { startDaemon } from './daemon-fixture.mjs';
import { FAKE_BINS, REPO_ROOT } from './paths.mjs';
import { collectDescendantPids, eventually, readProcStat } from './proc-inspector.mjs';
import { killProcessTree } from './resource-tracker.mjs';
import { createTestWorld, writeCustomCliStub } from './temp-env.mjs';

export async function withPreparedDaemon(label, prepareFn, runFn) {
  const world = createTestWorld({ label });
  let daemon = null;
  try {
    const startOpts = (await prepareFn(world)) || {};
    daemon = await startDaemon({
      stateDir: world.stateDir,
      fakeHome: world.fakeHome,
      fakeCliStateDir: path.join(world.rootDir, 'fake-cli-state'),
      tracker: world.tracker,
      ...startOpts,
    });
    return await runFn(daemon, world);
  } finally {
    if (daemon) {
      try {
        await daemon.stop();
      } catch {}
    }
    await world.cleanup();
  }
}

export const TERMINAL_RUN_STATUSES = Object.freeze([
  'completed',
  'failed',
  'aborted',
  'stopped',
  'timed_out',
]);

export const PLANNER_ONLY_MCP_TOOLS = Object.freeze([
  'propose_plan',
  'update_plan_dag',
  'review_subtask',
  'inspect_subtask',
  'submit_final_delivery',
  'list_roster_agents',
]);

export function sha256File(filePath) {
  return crypto.createHash('sha256').update(fs.readFileSync(filePath)).digest('hex');
}

export function withOpenDb(daemon, fn, dbOpts = { readOnly: true }) {
  const db = daemon.openDb(dbOpts);
  try {
    return fn(db);
  } finally {
    db.close();
  }
}

export function fakeCliEnv(fakeHome, overrides = {}) {
  const env = {
    AGENT_DELEGATE_CLAUDE_BIN: overrides.claude ?? FAKE_BINS.claude,
    AGENT_DELEGATE_CODEX_BIN: overrides.codex ?? FAKE_BINS.codex,
    AGENT_DELEGATE_OPENCODE_BIN: overrides.opencode ?? FAKE_BINS.opencode,
    AGENT_DELEGATE_PI_BIN: overrides.pi ?? FAKE_BINS.pi,
    AGENT_DELEGATE_ANTIGRAVITY_BIN: overrides.antigravity ?? overrides.agy ?? FAKE_BINS.agy,
  };
  if (fakeHome) {
    env.HOME = fakeHome;
    if (process.platform === 'win32') {
      env.USERPROFILE = fakeHome;
    }
  }
  return env;
}

export function trackCliStartedDaemon(world, stateDir, statusJson = null) {
  let pid = Number(statusJson?.pid ?? 0);
  if (!Number.isInteger(pid) || pid <= 0) {
    const daemonJsonPath = path.join(stateDir, 'daemon.json');
    if (fs.existsSync(daemonJsonPath)) {
      try {
        const parsed = JSON.parse(fs.readFileSync(daemonJsonPath, 'utf8'));
        pid = Number(parsed?.pid ?? 0);
      } catch {}
    }
  }
  assert.equal(
    Number.isInteger(pid) && pid > 0,
    true,
    `Expected positive daemon PID from daemon start/status or daemon.json in ${stateDir}`,
  );
  world.tracker.trackPid(pid, pid, 'cli-daemon-start');
  return pid;
}

export function createSkillFixture(
  baseDir,
  skillName = 'tdd-guide',
  content = '# TDD Skill\nAlways write failing test first.\n',
) {
  const skillDir = path.join(baseDir, skillName);
  fs.mkdirSync(skillDir, { recursive: true, mode: 0o700 });
  const skillMdPath = path.join(skillDir, 'SKILL.md');
  const templatePath = path.join(skillDir, 'template.md');
  fs.writeFileSync(skillMdPath, content, { mode: 0o600 });
  fs.writeFileSync(templatePath, 'Template helper content\n', { mode: 0o600 });
  return { skillDir, skillMdPath, templatePath };
}

export async function startDriverRunChecked(
  daemon,
  payload,
  { expectedStatus = 202, httpOpts = {} } = {},
) {
  const res = await daemon.http.startDriverRun(payload, httpOpts);
  assert.equal(
    res.status,
    expectedStatus,
    `Expected HTTP ${expectedStatus} from POST /api/driver-runs, got ${res.status}: ${res.text}`,
  );
  const runId = res.json?.runId;
  const sessionId = res.json?.sessionId;
  assert.equal(
    typeof runId,
    'string',
    `Missing runId in POST /api/driver-runs response: ${res.text}`,
  );
  assert.ok(runId.length > 0, 'runId must be non-empty');
  assert.equal(
    typeof sessionId,
    'string',
    `Missing sessionId in POST /api/driver-runs response: ${res.text}`,
  );
  return {
    res,
    runId,
    sessionId,
    adapterId: res.json?.adapterId,
    status: res.json?.status,
    json: res.json,
  };
}

export async function waitForRunStatus(
  daemon,
  runId,
  allowedStatuses,
  { timeoutMs = 25_000, intervalMs = 35 } = {},
) {
  const statusSet = new Set(Array.isArray(allowedStatuses) ? allowedStatuses : [allowedStatuses]);
  let latest = null;
  await eventually(
    async () => {
      const res = await daemon.http.getDriverRun(runId);
      if (res.status !== 200 || !res.json) return false;
      latest = res.json;
      return statusSet.has(latest.status);
    },
    {
      timeoutMs,
      intervalMs,
      message: () =>
        `Run ${runId} did not reach status in [${[...statusSet].join(', ')}] (last=${latest?.status})`,
    },
  );
  return latest;
}

export async function waitForRunTerminal(
  daemon,
  runId,
  { timeoutMs = 30_000, intervalMs = 40 } = {},
) {
  return waitForRunStatus(daemon, runId, TERMINAL_RUN_STATUSES, { timeoutMs, intervalMs });
}

export async function startAndWaitForDriverRun(
  daemon,
  payload,
  { timeoutMs = 30_000, expectedStatus = 202, httpOpts = {} } = {},
) {
  const start = await startDriverRunChecked(daemon, payload, { expectedStatus, httpOpts });
  const detail = await waitForRunTerminal(daemon, start.runId, { timeoutMs });
  return {
    start,
    detail,
    runId: start.runId,
    sessionId: start.sessionId,
  };
}

export async function waitForPendingPermission(
  daemon,
  { runId, sessionId, timeoutMs = 25_000, intervalMs = 40 } = {},
) {
  let matched = null;
  let lastRequests = [];
  let lastRes = null;
  await eventually(
    async () => {
      const query = { status: 'pending' };
      if (runId !== undefined) query.runId = runId;
      if (sessionId !== undefined) query.sessionId = sessionId;
      const res = await daemon.http.listPermissions(query);
      lastRes = res;
      if (res.status !== 200 || !Array.isArray(res.json?.requests)) return false;
      lastRequests = res.json.requests;
      const found = lastRequests.find(
        (r) =>
          r.status === 'pending' &&
          (runId === undefined || r.runId === runId) &&
          (sessionId === undefined || r.sessionId === sessionId),
      );
      if (found) {
        matched = found;
        return true;
      }
      return false;
    },
    {
      timeoutMs,
      intervalMs,
      message: () =>
        `Expected pending permission request (runId=${runId ?? '*'}, sessionId=${sessionId ?? '*'}), last=${JSON.stringify(lastRequests)}`,
    },
  );
  return { request: matched, requests: lastRequests, res: lastRes };
}

export function getCanonicalEventsFromDetail(detail) {
  if (!detail || !Array.isArray(detail.events)) return [];
  return detail.events.filter((e) => e && typeof e === 'object' && typeof e.type === 'string');
}

export function collectTextDeltas(events) {
  return (events || [])
    .filter((e) => e && e.type === 'text_delta' && typeof e.delta === 'string')
    .map((e) => e.delta)
    .join('');
}

export async function getRunEnvelopesFromApi(daemon, { afterSeq = 0, runId, limit = 500 } = {}) {
  const res = await daemon.http.getEvents({ afterSeq, limit });
  assert.equal(
    res.status,
    200,
    `Expected 200 from GET /api/events, got ${res.status}: ${res.text}`,
  );
  const envelopes = Array.isArray(res.json?.events) ? res.json.events : [];
  const filtered = runId
    ? envelopes.filter((env) => {
        const ex = extractCanonicalEvent(env);
        return env.run_id === runId || ex?.runId === runId;
      })
    : envelopes;
  return {
    res,
    envelopes: filtered,
    canonical: filtered.map(extractCanonicalEvent).filter(Boolean),
    latestSeqId: res.json?.latestSeqId ?? 0,
  };
}

export function walkSandboxEntries(stateDir, sessionId) {
  const sandboxDir = path.join(stateDir, 'sessions', sessionId);
  const dirs = [];
  const files = [];
  const symlinks = [];
  const brokenSymlinks = [];

  if (!fs.existsSync(sandboxDir)) {
    return { sandboxDir, exists: false, dirs, files, symlinks, brokenSymlinks };
  }

  const walk = (dir) => {
    let entries;
    try {
      entries = fs.readdirSync(dir).sort();
    } catch {
      return;
    }
    for (const name of entries) {
      const full = path.join(dir, name);
      const relPath = path.relative(sandboxDir, full);
      let lstat;
      try {
        lstat = fs.lstatSync(full);
      } catch {
        continue;
      }
      if (lstat.isSymbolicLink()) {
        const linkTarget = fs.readlinkSync(full);
        const exists = fs.existsSync(full);
        let realPath = null;
        if (exists) {
          try {
            realPath = fs.realpathSync(full);
          } catch {}
        }
        const entry = { path: full, relPath, name, linkTarget, exists, realPath };
        symlinks.push(entry);
        if (!exists) brokenSymlinks.push(entry);
      } else if (lstat.isDirectory()) {
        dirs.push({ path: full, relPath, name, mode: lstat.mode & 0o777 });
        walk(full);
      } else if (lstat.isFile()) {
        files.push({ path: full, relPath, name, mode: lstat.mode & 0o777, size: lstat.size });
      }
    }
  };

  walk(sandboxDir);
  return { sandboxDir, exists: true, dirs, files, symlinks, brokenSymlinks };
}

export function readAllSandboxRegularFiles(stateDir, sessionId) {
  const walked = walkSandboxEntries(stateDir, sessionId);
  const fileContents = [];
  for (const f of walked.files) {
    if (f.size > 2 * 1024 * 1024) continue;
    try {
      const text = fs.readFileSync(f.path, 'utf8');
      fileContents.push({ ...f, text });
    } catch {}
  }
  return {
    ...walked,
    fileContents,
    combinedText: fileContents.map((f) => f.text).join('\n'),
  };
}

export function assertSandboxPermissionHygiene(stateDir, sessionId) {
  const sandboxDir = path.join(stateDir, 'sessions', sessionId);
  assertMode(sandboxDir, 0o700, `sandbox dir ${sessionId}`);
  const walked = walkSandboxEntries(stateDir, sessionId);
  for (const d of walked.dirs) {
    assertNoGroupOrWorldBits(d.path, `sandbox subdir ${d.relPath}`);
  }
  for (const f of walked.files) {
    assertNoGroupOrWorldBits(f.path, `sandbox file ${f.relPath}`);
  }
  return walked;
}

export async function initMcpSession(
  daemon,
  sessionToken,
  { headers = {}, hostHeader, originHeader, authorizationHeader, timeoutMs } = {},
) {
  const extraOpts = {
    ...(authorizationHeader !== undefined ? { authorizationHeader } : {}),
    ...(timeoutMs !== undefined ? { timeoutMs } : {}),
  };
  const initRes = await daemon.http.mcpRequest(
    'POST',
    {
      jsonrpc: '2.0',
      id: 1,
      method: 'initialize',
      params: {
        protocolVersion: '2025-03-26',
        capabilities: {},
        clientInfo: { name: 'e2e-opaque-client', version: '0.1.0' },
      },
    },
    { sessionToken, headers, hostHeader, originHeader, ...extraOpts },
  );

  const mcpSessionId =
    initRes.headers?.['mcp-session-id'] || initRes.headers?.['Mcp-Session-Id'] || null;

  if (initRes.status === 200) {
    await daemon.http.mcpRequest(
      'POST',
      {
        jsonrpc: '2.0',
        method: 'notifications/initialized',
        params: {},
      },
      {
        sessionToken,
        headers: {
          ...headers,
          ...(mcpSessionId ? { 'mcp-session-id': mcpSessionId } : {}),
        },
        hostHeader,
        originHeader,
        ...extraOpts,
      },
    );
  }

  return {
    initRes,
    initJson: initRes.mcpJson ?? initRes.json,
    mcpSessionId,
  };
}

export async function callMcpJsonRpc(
  daemon,
  sessionToken,
  {
    method,
    params = {},
    id = 2,
    mcpSessionId = null,
    initFirst = true,
    headers = {},
    omitAuth = false,
    hostHeader,
    originHeader,
    authorizationHeader,
    timeoutMs,
  },
) {
  const extraOpts = {
    ...(authorizationHeader !== undefined ? { authorizationHeader } : {}),
    ...(timeoutMs !== undefined ? { timeoutMs } : {}),
  };
  let effectiveMcpSessionId = mcpSessionId;
  if (initFirst && !effectiveMcpSessionId && !omitAuth) {
    const initialized = await initMcpSession(daemon, sessionToken, {
      headers,
      hostHeader,
      originHeader,
      ...extraOpts,
    });
    if (initialized.initRes.status !== 200) {
      return {
        res: initialized.initRes,
        json: initialized.initJson,
        mcpSessionId: initialized.mcpSessionId,
      };
    }
    effectiveMcpSessionId = initialized.mcpSessionId;
  }

  const res = await daemon.http.mcpRequest(
    'POST',
    {
      jsonrpc: '2.0',
      id,
      method,
      params,
    },
    {
      sessionToken,
      omitAuth,
      headers: {
        ...headers,
        ...(effectiveMcpSessionId ? { 'mcp-session-id': effectiveMcpSessionId } : {}),
      },
      hostHeader,
      originHeader,
      ...extraOpts,
    },
  );

  return {
    res,
    json: res.mcpJson ?? res.json,
    mcpSessionId: res.headers?.['mcp-session-id'] || effectiveMcpSessionId || null,
  };
}

export function extractMcpToolNames(toolsListJson) {
  const tools = toolsListJson?.result?.tools;
  if (!Array.isArray(tools)) return [];
  return tools.map((t) => (typeof t === 'string' ? t : t?.name)).filter(Boolean);
}

/**
 * Inspects standard MCP `CallToolResult` payloads (direct `behavior`, `structuredContent.behavior`,
 * `content[].text` JSON or unescaped text, or raw string) without double-escaping via `JSON.stringify`.
 */
export function hasMcpToolBehavior(toolResult, expectedBehavior) {
  if (!toolResult || typeof expectedBehavior !== 'string' || expectedBehavior.length === 0) {
    return false;
  }
  const escaped = expectedBehavior.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
  const behaviorRe = new RegExp(`"behavior"\\s*:\\s*"${escaped}"`);

  const matchTextPayload = (text) => {
    try {
      const parsed = JSON.parse(text);
      if (parsed && typeof parsed === 'object') {
        if (parsed.behavior === expectedBehavior) return true;
        if (parsed.structuredContent?.behavior === expectedBehavior) return true;
        return false;
      }
      return false;
    } catch {
      return behaviorRe.test(text);
    }
  };

  if (typeof toolResult === 'string') {
    try {
      const parsed = JSON.parse(toolResult);
      if (parsed && typeof parsed === 'object') {
        return hasMcpToolBehavior(parsed, expectedBehavior);
      }
      return false;
    } catch {
      return behaviorRe.test(toolResult);
    }
  }

  if (typeof toolResult !== 'object') return false;
  if (toolResult.behavior === expectedBehavior) return true;
  if (toolResult.structuredContent?.behavior === expectedBehavior) return true;

  if (Array.isArray(toolResult.content)) {
    for (const item of toolResult.content) {
      if (item?.type === 'text' && typeof item.text === 'string') {
        if (matchTextPayload(item.text)) return true;
      }
    }
  }
  return false;
}

/**
 * Generates an executable Node pass-through tee wrapper around a Fake CLI binary
 * that records `{ argv, cwd, env, pid, stdinMethods, stdoutMethods }` to `tracePath`
 * (mode `0600`), optionally rejects specified subcommands (e.g. `['app-server']` or
 * `['serve']` to deterministically exercise CLI fallback modes), and transparently
 * pipes stdio + signals to `targetBin`.
 */
export function writeTeeWrapperStub(
  world,
  { name, targetBin, tracePath, rejectSubcommands = [], logJsonRpcMethods = false },
) {
  const body = `
const fs = require('node:fs');
const path = require('node:path');
const { spawn } = require('node:child_process');

let child = null;
let childClosed = false;
let receivedSignal = null;
const forwardSignal = (sig) => {
  receivedSignal = sig;
  if (!child || childClosed || child.exitCode !== null || child.signalCode !== null) {
    process.removeAllListeners(sig);
    process.kill(process.pid, sig);
    return;
  }
  try { child.kill(sig); } catch {}
};
process.on('SIGTERM', () => forwardSignal('SIGTERM'));
process.on('SIGINT', () => forwardSignal('SIGINT'));

const tracePath = ${JSON.stringify(tracePath)};
const targetBin = ${JSON.stringify(targetBin)};
const rejectSubs = new Set(${JSON.stringify(rejectSubcommands)});
const logRpc = ${JSON.stringify(Boolean(logJsonRpcMethods))};

function appendTrace(obj) {
  try {
    fs.appendFileSync(tracePath, JSON.stringify(obj) + '\\n', { mode: 0o600 });
  } catch {}
}

const args = process.argv.slice(2);
appendTrace({
  kind: 'spawn',
  argv: args,
  cwd: process.cwd(),
  pid: process.pid,
  env: { ...process.env },
  timestamp: new Date().toISOString(),
});

const ddIdx = args.indexOf('--');
const scanArgs = ddIdx >= 0 ? args.slice(0, ddIdx) : args;
const rejected = scanArgs.find((a) => rejectSubs.has(a));
if (rejected) {
  process.stderr.write("error: unknown subcommand '" + rejected + "'\\n");
  process.exit(2);
}

let spawnCmd = targetBin;
let spawnArgs = args;
if (process.platform === 'win32') {
  const ext = path.extname(targetBin).toLowerCase();
  if (!['.exe', '.cmd', '.bat', '.com'].includes(ext)) {
    try {
      const head = fs.readFileSync(targetBin, 'utf8').slice(0, 128).split(/\\r?\\n/, 1)[0].trim();
      if (/^#!\\/usr\\/bin\\/env(?:\\s+-S)?\\s+node\\b/.test(head)) {
        spawnCmd = process.execPath;
        spawnArgs = [targetBin, ...args];
      }
    } catch {}
  }
}

child = spawn(spawnCmd, spawnArgs, {
  cwd: process.cwd(),
  env: process.env,
  stdio: ['pipe', 'pipe', 'pipe'],
});

process.stdin.on('error', () => {});
process.stdout.on('error', () => {});
process.stderr.on('error', () => {});
child.stdin.on('error', () => {});
child.on('error', (err) => {
  process.stderr.write(String(err && err.message ? err.message : err) + '\\n');
  process.exit(127);
});

function watchLines(stream, kind) {
  let carry = '';
  stream.on('data', (chunk) => {
    carry += chunk.toString('utf8');
    let idx;
    while ((idx = carry.indexOf('\\n')) >= 0) {
      const line = carry.slice(0, idx).trim();
      carry = carry.slice(idx + 1);
      if (!line.startsWith('{')) continue;
      try {
        const parsed = JSON.parse(line);
        if (parsed && typeof parsed === 'object' && typeof parsed.method === 'string') {
          appendTrace({ kind, method: parsed.method, id: parsed.id ?? null });
        }
      } catch {}
    }
  });
}

if (logRpc) {
  watchLines(process.stdin, 'rpc_in');
  watchLines(child.stdout, 'rpc_out');
}

process.stdin.on('data', (chunk) => {
  if (!child.stdin.destroyed && child.stdin.writable) {
    try { child.stdin.write(chunk); } catch {}
  }
});
process.stdin.on('end', () => {
  if (!child.stdin.destroyed && !child.stdin.writableEnded) {
    try { child.stdin.end(); } catch {}
  }
});
child.stdout.on('data', (chunk) => {
  if (!process.stdout.destroyed && process.stdout.writable) {
    process.stdout.write(chunk);
  }
});
child.stderr.on('data', (chunk) => {
  if (!process.stderr.destroyed && process.stderr.writable) {
    process.stderr.write(chunk);
  }
});

function flushStream(stream, cb) {
  if (!stream || stream.destroyed || stream.writableEnded || !stream.writable) {
    cb();
    return;
  }
  let called = false;
  const done = () => {
    if (called) return;
    called = true;
    cb();
  };
  try {
    stream.write('', done);
  } catch {
    done();
  }
}

child.on('close', (code, signal) => {
  childClosed = true;
  process.stdin.pause();
  try { process.stdin.unref(); } catch {}
  if (signal) {
    process.removeAllListeners(signal);
    process.kill(process.pid, signal);
    return;
  }
  if (receivedSignal) {
    process.exit(code ?? 0);
    return;
  }
  flushStream(process.stdout, () => {
    flushStream(process.stderr, () => {
      process.exit(code ?? 0);
    });
  });
});
`;
  return world.writeCliStub(name, body);
}

export function readTraceRecords(tracePath) {
  if (!fs.existsSync(tracePath)) return [];
  return fs
    .readFileSync(tracePath, 'utf8')
    .split('\n')
    .map((line) => line.trim())
    .filter(Boolean)
    .map((line) => {
      try {
        return JSON.parse(line);
      } catch {
        return null;
      }
    })
    .filter(Boolean);
}

export function spawnFakeCliProcess(binPath, args = [], spawnOptions = {}) {
  let command = binPath;
  let spawnArgs = args;
  if (process.platform === 'win32') {
    const ext = path.extname(binPath).toLowerCase();
    if (!['.exe', '.cmd', '.bat', '.com'].includes(ext)) {
      try {
        const head = fs.readFileSync(binPath, 'utf8').slice(0, 128).split(/\r?\n/, 1)[0].trim();
        if (/^#!\/usr\/bin\/env(?:\s+-S)?\s+node\b/.test(head)) {
          command = process.execPath;
          spawnArgs = [binPath, ...args];
        }
      } catch {}
    }
  }
  return spawn(command, spawnArgs, spawnOptions);
}

export function assertSandboxAuthMounted(walked, sourcePath, expectedName, label = expectedName) {
  const realSrc = fs.realpathSync(sourcePath);
  if (process.platform !== 'win32') {
    const link = walked.symlinks.find((s) => s.name === expectedName && s.realPath === realSrc);
    assert.ok(
      link,
      `Expected ${label} symlink to ${sourcePath}, got: ${JSON.stringify(walked.symlinks)}`,
    );
    return link;
  }
  const link = walked.symlinks.find((s) => s.name === expectedName && s.realPath === realSrc);
  if (link) return link;
  const srcHash = sha256File(sourcePath);
  const fileMatch = walked.files.find(
    (f) => f.name === expectedName && sha256File(f.path) === srcHash,
  );
  assert.ok(
    fileMatch,
    `Expected ${label} symlink or read-only isolated copy matching ${sourcePath}, got symlinks=${JSON.stringify(walked.symlinks)} files=${JSON.stringify(walked.files.map((f) => f.relPath))}`,
  );
  return fileMatch;
}

export function spawnStandaloneFakeCli(
  binPath,
  args = [],
  { env = {}, cwd = REPO_ROOT, input = null, timeoutMs = 12_000, tracker } = {},
) {
  return new Promise((resolve, reject) => {
    const cleanEnv = { ...process.env };
    delete cleanEnv.NODE_OPTIONS;
    for (const [k, v] of Object.entries(env || {})) {
      if (v === undefined || v === null) delete cleanEnv[k];
      else cleanEnv[k] = String(v);
    }

    const callerSetFakeStateDir = Object.prototype.hasOwnProperty.call(
      env || {},
      'FAKE_CLI_STATE_DIR',
    );
    const hasFakeStateDir =
      typeof cleanEnv.FAKE_CLI_STATE_DIR === 'string' &&
      cleanEnv.FAKE_CLI_STATE_DIR.trim().length > 0;
    const ephemeralStateDir =
      !hasFakeStateDir && !callerSetFakeStateDir
        ? fs.mkdtempSync(path.join(os.tmpdir(), 'ad-e2e-fake-state-'))
        : null;
    if (ephemeralStateDir) {
      cleanEnv.FAKE_CLI_STATE_DIR = ephemeralStateDir;
    }
    const cleanupEphemeralStateDir = () => {
      if (!ephemeralStateDir) return;
      try {
        fs.rmSync(ephemeralStateDir, {
          recursive: true,
          force: true,
          maxRetries: 5,
          retryDelay: 25,
        });
      } catch {}
    };

    const child = spawnFakeCliProcess(binPath, args, {
      cwd,
      env: cleanEnv,
      stdio: ['pipe', 'pipe', 'pipe'],
    });
    if (tracker) {
      tracker.trackProcess(child, { label: `fake-cli:${path.basename(binPath)}` });
    }

    const outChunks = [];
    const errChunks = [];
    let timedOut = false;
    let settled = false;
    let reapingOnTimeout = false;
    let exitCodeSeen = null;
    let signalSeen = null;

    child.stdin.on('error', () => {});
    child.stdout.on('error', () => {});
    child.stderr.on('error', () => {});

    child.stdout.on('data', (c) => outChunks.push(Buffer.from(c)));
    child.stderr.on('data', (c) => errChunks.push(Buffer.from(c)));

    const settleOnce = (code, signal) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      if (tracker && child.pid) {
        tracker.processes.delete(child.pid);
      }
      const stdout = Buffer.concat(outChunks).toString('utf8');
      const stderr = Buffer.concat(errChunks).toString('utf8');
      const lines = stdout
        .split('\n')
        .map((l) => l.replace(/\r$/, ''))
        .filter((l) => l.length > 0);
      const jsonLines = lines
        .map((l) => {
          try {
            return JSON.parse(l);
          } catch {
            return null;
          }
        })
        .filter((item) => item !== null);
      cleanupEphemeralStateDir();
      resolve({
        exitCode: code,
        signal,
        timedOut,
        stdout,
        stderr,
        lines,
        jsonLines,
      });
    };

    child.on('exit', (code, signal) => {
      exitCodeSeen = code;
      signalSeen = signal;
    });

    const timer = setTimeout(async () => {
      if (settled) return;
      timedOut = true;
      reapingOnTimeout = true;
      try {
        if (child.pid) {
          if (tracker) {
            await tracker.killProcessTree(child.pid, { graceMs: 100 });
          } else {
            await killProcessTree(child.pid, { graceMs: 100 });
          }
        } else {
          child.kill('SIGKILL');
        }
      } catch {}
      try {
        child.stdin?.destroy();
      } catch {}
      try {
        child.stdout?.destroy();
      } catch {}
      try {
        child.stderr?.destroy();
      } catch {}
      settleOnce(exitCodeSeen, signalSeen ?? 'SIGKILL');
    }, timeoutMs);

    child.on('error', (err) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      if (tracker && child.pid) {
        tracker.processes.delete(child.pid);
      }
      cleanupEphemeralStateDir();
      reject(err);
    });

    child.on('close', (code, signal) => {
      exitCodeSeen = code;
      signalSeen = signal;
      if (reapingOnTimeout) return;
      settleOnce(code, signal);
    });

    if (input !== null && input !== undefined) {
      try {
        child.stdin.write(input);
      } catch {}
    }
    try {
      child.stdin.end();
    } catch {}
  });
}

export async function connectBrowserWs(
  daemon,
  { afterSeq, originHeader, hostHeader, token, collectReplay = true, timeoutMs = 6_000 } = {},
) {
  const effectiveOrigin =
    originHeader !== undefined ? originHeader : `http://127.0.0.1:${daemon.port}`;
  const ws = await daemon.connectWs({
    omitAuth: true,
    originHeader: effectiveOrigin,
    ...(hostHeader !== undefined ? { hostHeader } : {}),
  });
  assert.equal(ws.upgraded, true, `Expected browser WS upgrade (101), got ${ws.status}`);
  const authFrame = {
    type: 'auth',
    token: token !== undefined ? token : daemon.readToken(),
  };
  if (afterSeq !== undefined) {
    authFrame.after_seq = afterSeq;
  }
  ws.sendJson(authFrame);
  if (!collectReplay) {
    return { ws, replay: null };
  }
  const replay = await ws.collectUntilReplayComplete(timeoutMs);
  return { ws, replay };
}

export function discoverGrandchildPids(daemonPid, supervisedPid, tracker = null) {
  const numericDaemon = Number(daemonPid);
  const numericSup = Number(supervisedPid);
  const daemonStat = readProcStat(numericDaemon);
  const supStat = readProcStat(numericSup);
  const daemonSid = daemonStat?.sid ?? null;
  const supSid = supStat?.sid ?? null;
  const ownPgid = readProcStat(process.pid)?.pgid ?? null;

  const ancestorSet = new Set();
  if (Number.isInteger(numericDaemon) && numericDaemon > 0) {
    ancestorSet.add(numericDaemon);
  }
  let cur = supStat?.ppid ?? null;
  let guard = 0;
  while (cur && cur > 1 && guard < 32 && !ancestorSet.has(cur)) {
    ancestorSet.add(cur);
    if (cur === numericDaemon) break;
    const st = readProcStat(cur);
    if (!st || st.ppid <= 1 || st.ppid === cur) break;
    cur = st.ppid;
    guard += 1;
  }

  const candidates = new Set();
  if (Number.isInteger(numericSup) && numericSup > 0) {
    for (const p of collectDescendantPids(numericSup)) {
      candidates.add(p);
    }
    const supParent = supStat?.ppid ?? null;
    if (supParent && supParent > 1 && supParent !== numericDaemon) {
      const supParentStat = readProcStat(supParent);
      if (supParentStat && supParentStat.ppid === numericDaemon) {
        for (const p of collectDescendantPids(supParent)) {
          candidates.add(p);
        }
      }
    }
  }

  const list = [];
  for (const p of candidates) {
    if (p === numericSup || ancestorSet.has(p)) continue;
    const st = readProcStat(p);
    if (!st || st.isZombieOrDead) continue;
    if (st.sid === p && st.sid !== daemonSid && st.sid !== supSid) {
      list.push(p);
      if (tracker) {
        const safePgid = st.pgid === p && st.pgid !== ownPgid ? st.pgid : null;
        tracker.trackPid(p, safePgid, 'discovered-grandchild');
      }
    }
  }
  return list;
}

export function parseGrandchildPidsFromLog(logPath) {
  if (!logPath || !fs.existsSync(logPath)) return [];
  const text = fs.readFileSync(logPath, 'utf8');
  const found = new Set();
  for (const match of text.matchAll(/(?:grandchild|orphan)[\s_-]?pid["'\s:=]+(\d+)/gi)) {
    const pid = Number(match[1]);
    if (Number.isInteger(pid) && pid > 1) found.add(pid);
  }
  return [...found];
}

export function installWin32RogueOrphanClaudeWrapper(world, name = 'claude') {
  const realClaude = FAKE_BINS.claude;
  const wrapperDir = path.join(world.rootDir, 'win32-rogue-bin');
  const script = `
const { spawn } = require('node:child_process');
const realBin = ${JSON.stringify(realClaude)};
const argv = process.argv.slice(2);
const argvText = argv.join(' ');
const isVersion = argv.includes('--version') || argv.includes('-v');
const hasArgOrphan = argvText.includes('[scenario:orphan-grandchild]');

let child = null;
let sawOrphan = hasArgOrphan;
let lineBuf = '';
let holdTimer = null;

function isControlInterrupt(line) {
  try {
    const msg = JSON.parse(line);
    return msg && msg.type === 'control_request' && msg.request && msg.request.subtype === 'interrupt';
  } catch {
    return false;
  }
}

function startChild(orphanMode) {
  if (child) return;
  const env = { ...process.env };
  if (orphanMode && !env.FAKE_CLI_SCENARIO && !env.FAKE_CLI_SCENARIO_FILE) {
    env.FAKE_CLI_SCENARIO = JSON.stringify({ delayMs: 30000, orphanTtlMs: 30000 });
  }
  child = spawn(process.execPath, [realBin, ...argv], {
    stdio: ['pipe', 'inherit', 'inherit'],
    env,
  });
  child.on('error', (err) => {
    process.stderr.write(String(err && err.message ? err.message : err) + '\\n');
    process.exit(127);
  });
  child.on('close', (code, signal) => {
    if (holdTimer) {
      clearTimeout(holdTimer);
      holdTimer = null;
    }
    if (signal) {
      process.exit(1);
    }
    process.exit(code ?? 0);
  });
  if (orphanMode) {
    holdTimer = setTimeout(() => {}, 35000);
  }
}

for (const sig of ['SIGTERM', 'SIGINT']) {
  process.on(sig, () => {
    if (sawOrphan) return;
    if (child) {
      try { child.kill(sig); } catch {}
    } else {
      process.exit(1);
    }
  });
}

if (isVersion || hasArgOrphan) {
  startChild(hasArgOrphan);
}

process.stdin.on('data', (chunk) => {
  const str = chunk.toString('utf8');
  if (str.includes('[scenario:orphan-grandchild]')) {
    sawOrphan = true;
  }
  if (!child) {
    startChild(sawOrphan);
  }
  lineBuf += str;
  let nl;
  while ((nl = lineBuf.indexOf('\\n')) >= 0) {
    const line = lineBuf.slice(0, nl);
    lineBuf = lineBuf.slice(nl + 1);
    if (sawOrphan && isControlInterrupt(line.trim())) {
      continue;
    }
    try { child.stdin.write(line + '\\n'); } catch {}
  }
});

process.stdin.on('end', () => {
  if (!child) {
    startChild(sawOrphan);
  }
  if (lineBuf.length > 0) {
    if (!(sawOrphan && isControlInterrupt(lineBuf.trim()))) {
      try { child.stdin.write(lineBuf); } catch {}
    }
    lineBuf = '';
  }
  if (!sawOrphan) {
    try { child.stdin.end(); } catch {}
  }
});
`;
  return writeCustomCliStub(wrapperDir, name, script);
}

export function validatePayloadsWithShared(schemaPayloadPairs) {
  const probeSource = `
    const shared = await import(SHARED_ENTRY_URL);
    const results = [];
    for (const item of PROBE_INPUT.pairs) {
      const resolved = resolveZodSchema(shared, item.schemaNames);
      if (!resolved) {
        results.push({ label: item.label, ok: false, error: 'Schema not found: ' + JSON.stringify(item.schemaNames) });
        continue;
      }
      const parsed = resolved.schema.safeParse(item.value);
      results.push({
        label: item.label,
        schemaKey: resolved.key,
        ok: parsed.success,
        issues: parsed.success ? [] : parsed.error.issues,
      });
    }
    process.stdout.write(JSON.stringify({ ok: results.every((r) => r.ok), results }) + '\\n');
  `;
  const res = runSharedContractProbe(probeSource, { pairs: schemaPayloadPairs });
  assert.equal(
    res.status,
    0,
    `Shared contract probe failed (exit=${res.status}): ${res.stderr || res.stdout}`,
  );
  assert.ok(res.json && Array.isArray(res.json.results), `Unexpected probe output: ${res.stdout}`);
  const failed = res.json.results.filter((r) => !r.ok);
  assert.deepEqual(
    failed,
    [],
    `Shared schema validation failed:\n${JSON.stringify(failed, null, 2)}`,
  );
  return res.json.results;
}
