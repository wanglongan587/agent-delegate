import { spawn } from 'node:child_process';
import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

export const SCENARIO_NAMES = Object.freeze([
  'happy-chat',
  'happy-tools',
  'permission-hang',
  'resume-memory',
  'rate-limit',
  'orphan-grandchild',
  'exit0-error',
  'opencode-no-step-finish',
  'hang',
  'malformed-jsonl',
  'crash',
]);

export const M4_SCENARIO_NAMES = Object.freeze([
  'stale-session',
  'group-route',
  'extract-requirement-card',
]);

export const M5_SCENARIO_NAMES = Object.freeze([
  'planner-mcp',
  'worktree-edit',
  'allow-paths-violation',
]);

export const M2_SCENARIO_NAMES = Object.freeze([
  'tier1-delegate',
  'midflight-steer',
  'rfc-debate-synthesize',
]);

const SCENARIO_SET = new Set([
  ...SCENARIO_NAMES,
  ...M4_SCENARIO_NAMES,
  ...M5_SCENARIO_NAMES,
  ...M2_SCENARIO_NAMES,
]);
const SAFE_ID_REGEX = /^[A-Za-z0-9_][A-Za-z0-9._:-]{0,127}$/;
const SCENARIO_MARKER_REGEX = /\[scenario:([a-z0-9-]+)\]/i;

/**
 * Safely converts an unknown thrown value into a string without ever throwing on poisoned objects
 * (e.g., `{ toString: 123 }` or `Object.create(null)`).
 */
export function safeErrorMessage(err) {
  if (err instanceof Error && typeof err.message === 'string') {
    return err.message;
  }
  if (typeof err === 'string') {
    return err;
  }
  try {
    return String(err);
  } catch {
    return '<unprintable error>';
  }
}

/**
 * Installs EPIPE guards on stdout/stderr so broken pipes exit cleanly without stderr noise.
 */
export function installStdioGuards() {
  const onPipeError = (err) => {
    if (err && err.code === 'EPIPE') {
      process.exit(0);
    }
  };
  process.stdout.on('error', onPipeError);
  process.stderr.on('error', onPipeError);
}

/**
 * Awaits complete write flush on a Writable stream (critical for >64 KiB JSONL chunks before exit).
 */
export function writeStreamChunk(stream, text) {
  return new Promise((resolve, reject) => {
    const str = typeof text === 'string' ? text : safeErrorMessage(text);
    const onDone = (err) => {
      if (err) {
        if (err.code === 'EPIPE') {
          resolve();
          return;
        }
        reject(err);
        return;
      }
      resolve();
    };
    const ok = stream.write(str, 'utf8', onDone);
    if (!ok) {
      // Backpressure is naturally awaited via the write callback once flushed.
    }
  });
}

export function writeJsonLine(obj, stream = process.stdout) {
  return writeStreamChunk(stream, `${JSON.stringify(obj)}\n`);
}

export function stripScenarioMarkers(prompt) {
  if (typeof prompt !== 'string') {
    return '';
  }
  return prompt
    .replace(/\[scenario:[a-z0-9-]+\]/gi, '')
    .replace(/\s+/g, ' ')
    .trim();
}

/**
 * Expands `--flag=value` CLI arguments into `['--flag', 'value']`, stopping at `--`.
 *
 * When `valueFlags` (a `Set<string>` or `Iterable<string>` of recognized value-taking flags)
 * is provided:
 * - Only `--<name>=<value>` tokens whose `--<name>` is in `valueFlags` are split.
 * - Unknown `--foo=bar` and boolean `--verbose=true`/`--json=false` tokens remain intact as
 *   single `-`-prefixed tokens so their RHS never leaks into `opts.positional`.
 * - Bare value-taking flags present in `valueFlags` (long `--flag` and short `-f`) mark the
 *   immediately following token as a literal value, preventing `--append-system-prompt --model=x`
 *   or `--append-system-prompt --` from splitting or prematurely triggering `--` handling.
 */
export function expandEqualsFlags(argv, valueFlags = null) {
  const allowed =
    valueFlags instanceof Set
      ? valueFlags
      : valueFlags && typeof valueFlags[Symbol.iterator] === 'function'
        ? new Set(valueFlags)
        : null;
  const out = [];
  let afterDoubleDash = false;
  let expectValueNext = false;

  for (const arg of argv) {
    if (typeof arg !== 'string') {
      out.push(arg);
      expectValueNext = false;
      continue;
    }
    if (afterDoubleDash) {
      out.push(arg);
      continue;
    }
    if (expectValueNext) {
      expectValueNext = false;
      out.push(arg);
      continue;
    }
    if (arg === '--') {
      afterDoubleDash = true;
      out.push(arg);
      continue;
    }
    const eqIdx = arg.indexOf('=');
    if (
      eqIdx > 2 &&
      arg.startsWith('--') &&
      /^--[A-Za-z0-9][A-Za-z0-9_-]*$/.test(arg.slice(0, eqIdx))
    ) {
      const flagName = arg.slice(0, eqIdx);
      if (!allowed || allowed.has(flagName)) {
        out.push(flagName, arg.slice(eqIdx + 1));
      } else {
        out.push(arg);
      }
    } else {
      out.push(arg);
      if (allowed && allowed.has(arg)) {
        expectValueNext = true;
      }
    }
  }
  return out;
}

/**
 * Terminates the current process with POSIX non-zero signal semantics (re-raising SIGTERM/SIGINT
 * so parent observes `signal` / non-zero exit with 0 stderr bytes, never exit code 0).
 */
export function terminateWithSignal(sig) {
  const normalized = sig === 'SIGINT' ? 'SIGINT' : 'SIGTERM';
  try {
    process.removeAllListeners(normalized);
    process.kill(process.pid, normalized);
  } catch {
    process.exit(normalized === 'SIGINT' ? 130 : 143);
  }
}

function parseRawScenarioSpec(raw) {
  if (typeof raw !== 'string') {
    return {};
  }
  const trimmed = raw.trim();
  if (trimmed.length === 0) {
    return {};
  }
  if (trimmed.startsWith('{') || trimmed.startsWith('[') || trimmed.startsWith('"')) {
    try {
      const parsed = JSON.parse(trimmed);
      if (Array.isArray(parsed)) {
        return { turns: parsed };
      }
      if (typeof parsed === 'string') {
        const lower = parsed.trim().toLowerCase();
        if (SCENARIO_SET.has(lower)) {
          return { scenario: lower };
        }
        return {};
      }
      if (parsed && typeof parsed === 'object') {
        return parsed;
      }
      return {};
    } catch {
      return {};
    }
  }
  const lower = trimmed.toLowerCase();
  if (SCENARIO_SET.has(lower)) {
    return { scenario: lower };
  }
  return {};
}

function normalizeScopedValue(val) {
  if (typeof val === 'string') {
    const lower = val.trim().toLowerCase();
    return SCENARIO_SET.has(lower) ? { scenario: lower } : {};
  }
  if (Array.isArray(val)) {
    return { turns: val };
  }
  if (val && typeof val === 'object') {
    return val;
  }
  return {};
}

function selectAdapterAndTurnConfig(rawConfig, adapterId, turnIndex) {
  if (!rawConfig || typeof rawConfig !== 'object') {
    return {};
  }
  let scoped = rawConfig;
  if (adapterId && Object.prototype.hasOwnProperty.call(scoped, adapterId)) {
    scoped = normalizeScopedValue(scoped[adapterId]);
  } else if (
    Object.prototype.hasOwnProperty.call(scoped, 'default') &&
    !scoped.scenario &&
    !scoped.turns
  ) {
    scoped = normalizeScopedValue(scoped.default);
  }

  if (Array.isArray(scoped.turns) && scoped.turns.length > 0) {
    const idx = Math.max(0, Math.min(turnIndex, scoped.turns.length - 1));
    const turnCfg = scoped.turns[idx];
    const base = { ...scoped };
    delete base.turns;
    if (typeof turnCfg === 'string') {
      const lower = turnCfg.trim().toLowerCase();
      if (SCENARIO_SET.has(lower)) {
        return { ...base, scenario: lower };
      }
      return base;
    }
    if (turnCfg && typeof turnCfg === 'object' && !Array.isArray(turnCfg)) {
      return { ...base, ...turnCfg };
    }
    return base;
  }

  return scoped;
}

/**
 * Resolves the active scenario configuration with precedence:
 * 1. Prompt marker `[scenario:<name>]` (merges tuning options from env/file)
 * 2. `FAKE_CLI_SCENARIO_FILE` (falls through to `FAKE_CLI_SCENARIO` if missing/unreadable)
 * 3. `FAKE_CLI_SCENARIO`
 * 4. Default `'happy-chat'`
 */
export function resolveScenario({ adapterId, prompt = '', turnIndex = 0, env = process.env } = {}) {
  let envConfig = {};
  let loadedFromFile = false;

  const scenarioFile =
    typeof env.FAKE_CLI_SCENARIO_FILE === 'string' ? env.FAKE_CLI_SCENARIO_FILE.trim() : '';
  if (scenarioFile.length > 0) {
    try {
      const content = fs.readFileSync(scenarioFile, 'utf8');
      envConfig = selectAdapterAndTurnConfig(parseRawScenarioSpec(content), adapterId, turnIndex);
      loadedFromFile = true;
    } catch {
      envConfig = {};
      loadedFromFile = false;
    }
  }

  if (
    !loadedFromFile &&
    typeof env.FAKE_CLI_SCENARIO === 'string' &&
    env.FAKE_CLI_SCENARIO.trim().length > 0
  ) {
    envConfig = selectAdapterAndTurnConfig(
      parseRawScenarioSpec(env.FAKE_CLI_SCENARIO),
      adapterId,
      turnIndex,
    );
  }

  let hasExplicitScenario = false;
  let scenario = 'happy-chat';
  if (
    typeof envConfig.scenario === 'string' &&
    SCENARIO_SET.has(envConfig.scenario.toLowerCase())
  ) {
    scenario = envConfig.scenario.toLowerCase();
    hasExplicitScenario = true;
  }

  if (typeof prompt === 'string') {
    const markerMatch = SCENARIO_MARKER_REGEX.exec(prompt);
    if (markerMatch && markerMatch[1]) {
      const candidate = markerMatch[1].toLowerCase();
      if (SCENARIO_SET.has(candidate)) {
        scenario = candidate;
        hasExplicitScenario = true;
      }
    } else if (
      prompt.startsWith('[MAKER Cold-Start Cross-Family Adversarial Review]') &&
      (scenario === 'happy-chat' || scenario === 'worktree-edit' || scenario === 'planner-mcp')
    ) {
      scenario = 'maker-review';
      hasExplicitScenario = true;
    }
  }

  return {
    ...envConfig,
    errorMessage: typeof envConfig.errorMessage === 'string' ? envConfig.errorMessage : undefined,
    replyText: typeof envConfig.replyText === 'string' ? envConfig.replyText : undefined,
    scenario,
    hasExplicitScenario,
  };
}

/**
 * Returns true when a resumed session previously ran `resume-memory` and the current turn
 * did not explicitly select a different scenario via prompt marker or env.
 */
export function shouldAutoResumeMemory(scenarioCfg, priorState) {
  if (scenarioCfg?.hasExplicitScenario) {
    return false;
  }
  if (!priorState || typeof priorState !== 'object') {
    return false;
  }
  if (priorState.resumeMemoryEnabled === true) {
    return true;
  }
  return Array.isArray(priorState.turns) && priorState.turns.length > 0;
}

export function generateSafeSessionId(prefix = 'sess') {
  const safePrefix =
    (typeof prefix === 'string' ? prefix : 'sess').replace(/[^A-Za-z0-9_]/g, '_') || 'sess';
  return `${safePrefix}_${crypto.randomBytes(6).toString('hex')}`;
}

export function sanitizeSessionStorageKey(rawId) {
  if (typeof rawId === 'string' && SAFE_ID_REGEX.test(rawId) && !rawId.includes('..')) {
    return rawId;
  }
  let rawStr;
  if (typeof rawId === 'string') {
    rawStr = rawId;
  } else {
    try {
      rawStr = JSON.stringify(rawId ?? '') ?? '';
    } catch {
      rawStr = '';
    }
  }
  const digest = crypto.createHash('sha256').update(rawStr, 'utf8').digest('hex').slice(0, 24);
  return `hashed_${digest}`;
}

export function ensurePrivateDirSync(dirPath) {
  fs.mkdirSync(dirPath, { recursive: true, mode: 0o700 });
  try {
    fs.chmodSync(dirPath, 0o700);
  } catch {
    // Ignore on platforms where chmod is unsupported.
  }
}

export function readJsonFileSafe(filePath) {
  try {
    const raw = fs.readFileSync(filePath, 'utf8');
    const parsed = JSON.parse(raw);
    return parsed && typeof parsed === 'object' ? parsed : null;
  } catch {
    return null;
  }
}

export function writeJsonFileAtomicPrivate(filePath, data) {
  const dir = path.dirname(filePath);
  ensurePrivateDirSync(dir);
  const tmpPath = path.join(
    dir,
    `.tmp.${process.pid}.${crypto.randomBytes(6).toString('hex')}.json`,
  );
  const payload = `${JSON.stringify(data, null, 2)}\n`;
  fs.writeFileSync(tmpPath, payload, { encoding: 'utf8', mode: 0o600 });
  try {
    fs.chmodSync(tmpPath, 0o600);
  } catch {
    // Best effort.
  }
  fs.renameSync(tmpPath, filePath);
}

export function extractMemoryFacts(prompt) {
  const cleaned = stripScenarioMarkers(prompt);
  const facts = [];
  const seen = new Set();
  const addFact = (val) => {
    if (typeof val !== 'string') {
      return;
    }
    const trimmed = val.trim();
    if (trimmed.length > 0 && !seen.has(trimmed)) {
      seen.add(trimmed);
      facts.push(trimmed);
    }
  };

  const patterns = [
    /(?:secret|token|codeword|code|key|remember(?:\s+this)?|fact|password|canary)\s*(?:is|=|:)\s*["'`]?([A-Za-z0-9._:@/-]{3,128})["'`]?/gi,
    /\[(?:secret|token|remember):([^\]]{1,128})\]/gi,
    /remember\s+["']([^"']{1,128})["']/gi,
  ];

  for (const pattern of patterns) {
    let match;
    while ((match = pattern.exec(cleaned)) !== null) {
      if (match[1]) {
        addFact(match[1]);
      }
    }
  }

  return facts;
}

/**
 * Updates and formats session memory state for `[scenario:resume-memory]` across turns.
 */
export function processResumeMemoryTurn(sessionId, prompt, priorState) {
  const cleanedPrompt = stripScenarioMarkers(prompt);
  const newFacts = extractMemoryFacts(cleanedPrompt);
  const prevFacts = Array.isArray(priorState?.facts)
    ? priorState.facts.filter((f) => typeof f === 'string')
    : [];
  const prevTurns = Array.isArray(priorState?.turns)
    ? priorState.turns.filter((t) => t && typeof t === 'object')
    : [];

  const mergedFacts = [...new Set([...prevFacts, ...newFacts])];
  const updatedTurns = [
    ...prevTurns,
    { prompt: cleanedPrompt, timestamp: new Date().toISOString() },
  ];

  let replyText;
  if (prevTurns.length === 0) {
    const summary = mergedFacts.length > 0 ? mergedFacts.join(', ') : cleanedPrompt || 'nothing';
    replyText = `Remembered for session ${sessionId}: ${summary}`;
  } else {
    const priorPrompts = prevTurns
      .map((t) => (typeof t.prompt === 'string' ? t.prompt : ''))
      .filter(Boolean)
      .join(' ; ');
    if (prevFacts.length > 0) {
      replyText = `Recalled from session ${sessionId}: ${prevFacts.join(', ')} | prior: ${priorPrompts}`;
    } else if (priorPrompts.length > 0) {
      replyText = `Recalled from session ${sessionId}: ${priorPrompts}`;
    } else {
      replyText = `No prior memory found for session ${sessionId}.`;
    }
  }

  return {
    replyText,
    nextState: {
      ...(priorState && typeof priorState === 'object'
        ? {
            ...(typeof priorState.title === 'string' ? { title: priorState.title } : {}),
            ...(typeof priorState.directory === 'string'
              ? { directory: priorState.directory }
              : {}),
            ...(typeof priorState.createdAt === 'string'
              ? { createdAt: priorState.createdAt }
              : {}),
          }
        : {}),
      sessionId,
      resumeMemoryEnabled: true,
      facts: mergedFacts,
      turns: updatedTurns,
      updatedAt: new Date().toISOString(),
    },
  };
}

/**
 * Spawns a real `detached: true` (`setsid`) `SIGTERM`-ignoring grandchild with a race-free FD-3
 * `'READY'` handshake so the grandchild is guaranteed live with its signal traps installed
 * before its PID is reported, and holds ZERO inherited stdio FDs to the parent.
 */
export function spawnOrphanGrandchild(opts = {}) {
  const ttlCandidate = opts.orphanTtlMs ?? process.env.FAKE_CLI_ORPHAN_TTL_MS ?? 30000;
  const rawTtl =
    typeof ttlCandidate === 'number'
      ? ttlCandidate
      : typeof ttlCandidate === 'string'
        ? Number(ttlCandidate)
        : Number.NaN;
  const orphanTtlMs = Number.isFinite(rawTtl)
    ? Math.max(1000, Math.min(120000, Math.floor(rawTtl)))
    : 30000;

  return new Promise((resolve, reject) => {
    const script = [
      "process.on('SIGTERM', () => {});",
      "process.on('SIGINT', () => {});",
      "const fs = require('node:fs');",
      "try { fs.writeSync(3, 'READY\\n'); fs.closeSync(3); } catch {}",
      'const ttl = Math.max(1000, Math.min(120000, Number(process.env.FAKE_CLI_ORPHAN_TTL_MS) || 30000));',
      'setTimeout(() => process.exit(0), ttl);',
    ].join(' ');

    const child = spawn(process.execPath, ['--input-type=commonjs', '-e', script], {
      cwd: os.tmpdir(),
      detached: true,
      windowsHide: true,
      stdio: ['ignore', 'ignore', 'ignore', 'pipe'],
      env: { ...process.env, FAKE_CLI_ORPHAN_TTL_MS: String(orphanTtlMs) },
    });

    const fd3 = child.stdio[3];
    let settled = false;
    let buf = '';

    const finish = () => {
      if (settled) {
        return;
      }
      settled = true;
      clearTimeout(failsafe);
      if (fd3 && !fd3.destroyed) {
        fd3.destroy();
      }
      child.unref();
      resolve(child.pid);
    };

    const failsafe = setTimeout(finish, 2000);
    failsafe.unref();

    child.once('error', (err) => {
      if (settled) {
        return;
      }
      settled = true;
      clearTimeout(failsafe);
      if (fd3 && !fd3.destroyed) {
        fd3.destroy();
      }
      reject(err);
    });

    if (fd3) {
      fd3.setEncoding('utf8');
      fd3.on('data', (chunk) => {
        buf += chunk;
        if (buf.includes('READY')) {
          finish();
        }
      });
      fd3.once('end', finish);
      fd3.once('close', finish);
    } else {
      finish();
    }
  });
}

/**
 * Generates a deterministic UTF-8 payload strictly larger than 64 KiB (default 96 KiB) with
 * multi-byte CJK/emoji prefix to exercise multi-chunk byte-offset framing.
 */
export function buildGiantPayload(targetBytes = 98304) {
  const parsedTarget =
    typeof targetBytes === 'number'
      ? targetBytes
      : typeof targetBytes === 'string'
        ? Number(targetBytes)
        : Number.NaN;
  const desired =
    Number.isFinite(parsedTarget) && parsedTarget > 65536
      ? Math.min(2 * 1024 * 1024, Math.floor(parsedTarget))
      : 98304;
  const prefix = '中文🚀_GIANT_PAYLOAD_START_';
  const suffix = '_GIANT_PAYLOAD_END';
  const fixedBytes = Buffer.byteLength(prefix, 'utf8') + Buffer.byteLength(suffix, 'utf8');
  const padLen = Math.max(1024, desired - fixedBytes);
  return `${prefix}${'A'.repeat(padLen)}${suffix}`;
}

/**
 * Builds an `account/rateLimits/read` quota response matching Codex `app-server` wire shape.
 */
export function buildCodexQuotaResult(scenarioConfig = {}) {
  const isRateLimited = scenarioConfig.scenario === 'rate-limit';
  const nowEpoch = Math.floor(Date.now() / 1000);
  const override =
    scenarioConfig.quota && typeof scenarioConfig.quota === 'object' ? scenarioConfig.quota : {};

  const primary = {
    usedPercent: override.primary?.usedPercent ?? (isRateLimited ? 100 : 24),
    windowDurationMins: override.primary?.windowDurationMins ?? 300,
    resetsAt: override.primary?.resetsAt ?? nowEpoch + 7200,
  };
  const secondary = {
    usedPercent: override.secondary?.usedPercent ?? (isRateLimited ? 98 : 12),
    windowDurationMins: override.secondary?.windowDurationMins ?? 10080,
    resetsAt: override.secondary?.resetsAt ?? nowEpoch + 345600,
  };
  const rateLimitReachedType =
    override.rateLimitReachedType !== undefined
      ? override.rateLimitReachedType
      : isRateLimited
        ? 'primary'
        : null;
  const ordinaryUsageAllowed =
    override.ordinaryUsageAllowed !== undefined
      ? Boolean(override.ordinaryUsageAllowed)
      : !isRateLimited;

  const entry = {
    primary,
    secondary,
    rateLimitReachedType,
  };

  return {
    ordinaryUsageAllowed,
    rateLimitsByLimitId: {
      codex: entry,
    },
    rateLimits: entry,
  };
}

export function sleepAbortable(ms, signal) {
  if (ms <= 0) {
    return Promise.resolve();
  }
  return new Promise((resolve) => {
    if (signal?.aborted) {
      resolve();
      return;
    }
    const timer = setTimeout(() => {
      cleanup();
      resolve();
    }, ms);
    const onAbort = () => {
      clearTimeout(timer);
      cleanup();
      resolve();
    };
    const cleanup = () => {
      signal?.removeEventListener('abort', onAbort);
    };
    signal?.addEventListener('abort', onAbort, { once: true });
  });
}

export function waitUntilAborted(signal) {
  return new Promise((resolve) => {
    if (signal?.aborted) {
      resolve();
      return;
    }
    const keepAlive = setInterval(() => {}, 10000);
    const onAbort = () => {
      clearInterval(keepAlive);
      resolve();
    };
    signal?.addEventListener('abort', onAbort, { once: true });
  });
}

export function getFallbackTempStateDir(adapterSlug) {
  const uid = typeof process.getuid === 'function' ? process.getuid() : 'user';
  return path.join(os.tmpdir(), `agent-delegate-fake-${adapterSlug}-${uid}`);
}

export function readAllStdinUtf8() {
  return new Promise((resolve, reject) => {
    const chunks = [];
    process.stdin.on('data', (chunk) => {
      chunks.push(
        Buffer.isBuffer(chunk)
          ? chunk
          : Buffer.from(typeof chunk === 'string' ? chunk : safeErrorMessage(chunk), 'utf8'),
      );
    });
    process.stdin.once('end', () => {
      resolve(Buffer.concat(chunks).toString('utf8'));
    });
    process.stdin.once('error', reject);
  });
}

const NON_CANDIDATE_TOKENS = new Set([
  'none',
  'null',
  'true',
  'false',
  'user',
  'director',
  'system',
]);

function isValidCandidateEntityId(candidate) {
  return (
    typeof candidate === 'string' &&
    SAFE_ID_REGEX.test(candidate) &&
    !candidate.includes('..') &&
    !NON_CANDIDATE_TOKENS.has(candidate.toLowerCase())
  );
}

export function extractFirstGroupCandidateId(prompt) {
  const cleaned = stripScenarioMarkers(prompt);
  if (cleaned.length === 0) {
    return 'agent_1';
  }

  const labelMatch =
    /(?:candidate\s+targets?|candidates?|members?|speakers?|participants?|roster)\s*[:=]\s*\[?([^\n\]}]+)/i.exec(
      cleaned,
    );
  if (labelMatch && labelMatch[1]) {
    const tokens = labelMatch[1].match(/[A-Za-z0-9_][A-Za-z0-9._:-]{0,127}/g) ?? [];
    for (const tok of tokens) {
      if (isValidCandidateEntityId(tok)) {
        return tok;
      }
    }
  }

  const jsonIdMatch =
    /"(?:rosterAgentId|agentId|id)"\s*:\s*"([A-Za-z0-9_][A-Za-z0-9._:-]{0,127})"/i.exec(cleaned);
  if (jsonIdMatch && jsonIdMatch[1] && isValidCandidateEntityId(jsonIdMatch[1])) {
    return jsonIdMatch[1];
  }

  const prefixedMatch = /\b(?:agent|ag|roster)[_-][A-Za-z0-9._:-]{1,120}\b/i.exec(cleaned);
  if (prefixedMatch && isValidCandidateEntityId(prefixedMatch[0])) {
    return prefixedMatch[0];
  }

  const uuidMatch = /\b[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}\b/i.exec(
    cleaned,
  );
  if (uuidMatch && isValidCandidateEntityId(uuidMatch[0])) {
    return uuidMatch[0];
  }

  return 'agent_1';
}

export function buildGroupRouteReply(prompt, scenarioCfg = {}) {
  if (typeof scenarioCfg?.replyText === 'string' && scenarioCfg.replyText.trim().length > 0) {
    return scenarioCfg.replyText;
  }
  const speakerId = extractFirstGroupCandidateId(prompt);
  return JSON.stringify({
    target: speakerId,
    confidence: 'high',
    reason: 'fake L1 routing',
  });
}

export function buildRequirementCardReply(prompt, scenarioCfg = {}) {
  if (typeof scenarioCfg?.replyText === 'string' && scenarioCfg.replyText.trim().length > 0) {
    return scenarioCfg.replyText;
  }
  const cleaned = stripScenarioMarkers(prompt);
  return JSON.stringify({
    title: cleaned.length > 0 ? cleaned.slice(0, 80) : 'Extracted Requirement Card',
    backgroundGoal:
      cleaned.length > 0 ? cleaned : 'Synthesize consensus decisions from group discussion.',
    agreedDecisions: ['Proceed with agreed architecture and tests'],
    excludedScope: ['Unrelated refactoring outside agreed scope'],
    relatedCodePaths: ['packages/daemon/src/index.ts'],
  });
}

export function buildMakerReviewReply(_prompt, scenarioCfg = {}) {
  if (typeof scenarioCfg?.replyText === 'string' && scenarioCfg.replyText.trim().length > 0) {
    return scenarioCfg.replyText;
  }
  if (scenarioCfg?.makerReview && typeof scenarioCfg.makerReview === 'object') {
    return JSON.stringify(scenarioCfg.makerReview);
  }
  return JSON.stringify({ verdict: 'approved', blockers: [] });
}

export function buildRfcDebateSynthesizeReply(prompt, scenarioCfg = {}) {
  if (typeof scenarioCfg?.replyText === 'string' && scenarioCfg.replyText.trim().length > 0) {
    return scenarioCfg.replyText;
  }
  const text = typeof prompt === 'string' ? prompt : '';
  if (/\b(?:agreedDecisions|excludedScope|RequirementCard|relatedCodePaths)\b/i.test(text)) {
    return buildRequirementCardReply(text, scenarioCfg);
  }
  const priorAuthorMatch = /(?:^|\n)\s*([A-Za-z0-9_\u4e00-\u9fa5 -]{2,40}):\s+([^\n]{6,120})/m.exec(
    stripScenarioMarkers(text),
  );
  const rebuttalAuthor = priorAuthorMatch?.[1]?.trim() || 'Architect';
  const rebuttalQuote = priorAuthorMatch?.[2]?.trim().slice(0, 60) || 'Initial architecture scope';
  if (/\b(?:audit|边界挑刺)\b/i.test(text)) {
    return `[rebuttal:${rebuttalAuthor}|${rebuttalQuote}] Audit check: verify boundary validation, error fallback paths, and concurrency locks.`;
  }
  if (/\b(?:roundtable|自由研讨)\b/i.test(text)) {
    return `Roundtable synthesis: balancing modularity, testability, and operational safety across roles.`;
  }
  return `[rebuttal:${rebuttalAuthor}|${rebuttalQuote}] Adversarial critique: challenge hidden assumptions, race conditions, and rollback paths.`;
}

function isContainedRelativePath(rootDir, targetPath) {
  const rel = path.relative(rootDir, targetPath);
  return rel.length > 0 && !rel.startsWith('..') && !path.isAbsolute(rel);
}

/**
 * Safely writes a file strictly confined inside `cwd` via `path.relative` + `realpathSync` checks.
 * Never escapes `cwd` and never touches `.git`.
 */
export function applyConfinedWorktreeWrite({ cwd, relPath, content }) {
  if (typeof cwd !== 'string' || cwd.trim().length === 0) {
    return { ok: false, error: 'Missing worktree cwd' };
  }
  if (typeof relPath !== 'string' || relPath.trim().length === 0 || relPath.includes('\0')) {
    return { ok: false, error: 'Invalid relative file path' };
  }
  const normalizedInput = relPath.trim().replace(/\\/g, '/').replace(/^\.\//, '');
  if (
    normalizedInput.length === 0 ||
    path.isAbsolute(normalizedInput) ||
    normalizedInput.startsWith('/') ||
    normalizedInput.split('/').some((seg) => seg === '..' || seg === '.git' || seg === '')
  ) {
    return { ok: false, error: `Refused unsafe worktree write path: ${relPath}` };
  }

  let realCwd;
  try {
    realCwd = fs.realpathSync(path.resolve(cwd));
  } catch (err) {
    return { ok: false, error: `Worktree cwd does not exist: ${safeErrorMessage(err)}` };
  }

  const targetAbs = path.resolve(realCwd, normalizedInput);
  if (!isContainedRelativePath(realCwd, targetAbs)) {
    return { ok: false, error: `Path escapes worktree root: ${relPath}` };
  }

  const parentAbs = path.dirname(targetAbs);
  if (parentAbs !== realCwd && !isContainedRelativePath(realCwd, parentAbs)) {
    return { ok: false, error: `Parent escapes worktree root: ${relPath}` };
  }

  // Verify any existing ancestor directory does not symlink outside realCwd.
  let probe = parentAbs;
  while (probe !== realCwd) {
    if (fs.existsSync(probe)) {
      const realProbe = fs.realpathSync(probe);
      if (realProbe !== realCwd && !isContainedRelativePath(realCwd, realProbe)) {
        return { ok: false, error: `Symlinked ancestor escapes worktree root: ${relPath}` };
      }
      break;
    }
    const next = path.dirname(probe);
    if (next === probe) {
      break;
    }
    probe = next;
  }

  fs.mkdirSync(parentAbs, { recursive: true });
  if (fs.existsSync(targetAbs)) {
    const lst = fs.lstatSync(targetAbs);
    if (lst.isSymbolicLink()) {
      return { ok: false, error: `Refused writing through symlink target: ${relPath}` };
    }
  }

  const text =
    typeof content === 'string' ? content : `// updated by fake-cli: ${normalizedInput}\n`;
  fs.writeFileSync(targetAbs, text, 'utf8');
  return {
    ok: true,
    relPath: path.relative(realCwd, targetAbs).replace(/\\/g, '/'),
    absPath: targetAbs,
    bytesWritten: Buffer.byteLength(text, 'utf8'),
  };
}

function extractPromptTagValue(prompt, tagNames) {
  if (typeof prompt !== 'string') {
    return null;
  }
  for (const tag of tagNames) {
    const re = new RegExp(`\\[${tag}:([^\\]]+)\\]`, 'i');
    const m = re.exec(prompt);
    if (m && m[1] && m[1].trim().length > 0) {
      return m[1].trim();
    }
  }
  return null;
}

function extractAllowPathsFromPrompt(prompt) {
  if (typeof prompt !== 'string') {
    return [];
  }
  const m = /within allowPaths:\s*([^\n]+)/i.exec(prompt);
  if (!m || !m[1]) {
    return [];
  }
  return m[1]
    .replace(/\. Any edit outside.*$/i, '')
    .split(',')
    .map((s) => s.trim())
    .filter(Boolean);
}

export function resolveWorktreeEditSpec(prompt, scenarioCfg = {}) {
  const explicitFile =
    (typeof scenarioCfg?.editFile === 'string' && scenarioCfg.editFile.trim()) ||
    (typeof scenarioCfg?.filePath === 'string' && scenarioCfg.filePath.trim()) ||
    (typeof scenarioCfg?.targetPath === 'string' && scenarioCfg.targetPath.trim()) ||
    extractPromptTagValue(prompt, ['edit', 'write', 'file']);

  let relPath = explicitFile || '';
  if (relPath.length === 0) {
    const allowPaths = extractAllowPathsFromPrompt(prompt);
    if (allowPaths.length > 0) {
      const first = allowPaths[0];
      if (!/[*?[\]]/.test(first) && !first.endsWith('/')) {
        relPath = first;
      } else {
        const prefix = first.replace(/\/?\*\*?.*$/, '').replace(/\/+$/, '');
        relPath = prefix.length > 0 ? `${prefix}/worktree-edit.txt` : 'worktree-edit.txt';
      }
    } else {
      relPath = 'worktree-edit.txt';
    }
  }

  const content =
    (typeof scenarioCfg?.editContent === 'string' && scenarioCfg.editContent) ||
    (typeof scenarioCfg?.content === 'string' && scenarioCfg.content) ||
    extractPromptTagValue(prompt, ['content']) ||
    `export const editedByFakeCli = true;\n// target: ${relPath}\n`;

  return { relPath, content };
}

export function resolveAllowPathsViolationSpec(prompt, scenarioCfg = {}) {
  const explicitFile =
    (typeof scenarioCfg?.violationPath === 'string' && scenarioCfg.violationPath.trim()) ||
    (typeof scenarioCfg?.outOfScopePath === 'string' && scenarioCfg.outOfScopePath.trim()) ||
    (typeof scenarioCfg?.filePath === 'string' && scenarioCfg.filePath.trim()) ||
    extractPromptTagValue(prompt, ['violation', 'edit', 'write', 'file']);

  let relPath = explicitFile || '';
  if (relPath.length === 0) {
    const allowPaths = extractAllowPathsFromPrompt(prompt);
    relPath = allowPaths.includes('outside-allow-paths.txt')
      ? '__forbidden_out_of_scope__.txt'
      : 'outside-allow-paths.txt';
  }

  const content =
    (typeof scenarioCfg?.editContent === 'string' && scenarioCfg.editContent) ||
    (typeof scenarioCfg?.content === 'string' && scenarioCfg.content) ||
    `out-of-scope edit at ${relPath}\n`;

  return { relPath, content };
}

function parsePromptBracketJsonDirectives(prompt) {
  if (typeof prompt !== 'string') {
    return null;
  }
  const callsMatch = /\[mcp_calls:(\[[\s\S]*?\])\]/i.exec(prompt);
  if (callsMatch && callsMatch[1]) {
    try {
      const parsed = JSON.parse(callsMatch[1]);
      if (Array.isArray(parsed)) {
        return parsed;
      }
    } catch {
      // Ignore malformed inline directive.
    }
  }
  const singleMatches = [...prompt.matchAll(/\[mcp_call:(\{[\s\S]*?\})\]/gi)];
  if (singleMatches.length > 0) {
    const actions = [];
    for (const m of singleMatches) {
      if (!m[1]) continue;
      try {
        const parsed = JSON.parse(m[1]);
        if (parsed && typeof parsed === 'object') {
          actions.push(parsed);
        }
      } catch {
        // Ignore malformed inline directive.
      }
    }
    if (actions.length > 0) {
      return actions;
    }
  }
  return null;
}

function parsePlannerAttentionLines(prompt) {
  const items = [];
  if (typeof prompt !== 'string') {
    return items;
  }
  for (const line of prompt.split(/\r?\n/)) {
    const m = /^- \[([a-z_]+)\] ([A-Za-z0-9._:-]+) \("([^"]*)"\)(.*)$/.exec(line.trim());
    if (!m) continue;
    const status = m[1];
    const subtaskId = m[2];
    const title = m[3];
    const rest = m[4] || '';
    const exitMatch = /verifyExitCode=(-?\d+)/.exec(rest);
    const verifyExitCode = exitMatch ? Number(exitMatch[1]) : null;
    const oosMatch = /outOfScope=\[([^\]]*)\]/.exec(rest);
    const outOfScopePaths =
      oosMatch && oosMatch[1].trim().length > 0
        ? oosMatch[1]
            .split(',')
            .map((s) => s.trim())
            .filter(Boolean)
        : [];
    items.push({ status, subtaskId, title, verifyExitCode, outOfScopePaths });
  }
  return items;
}

function parsePlannerSubtaskCounts(prompt) {
  const counts = {};
  if (typeof prompt !== 'string') {
    return counts;
  }
  const m = /subtasks:\s*([^\n]+)/.exec(prompt);
  if (!m || !m[1]) {
    return counts;
  }
  for (const part of m[1].split(',')) {
    const kv = /^\s*([a-z_]+)=(\d+)\s*$/.exec(part);
    if (kv) {
      counts[kv[1]] = Number(kv[2]);
    }
  }
  return counts;
}

/**
 * Executes `[scenario:planner-mcp]` against a live Streamable HTTP `/mcp` server using
 * either explicit `scenarioCfg.mcpActions` / `[mcp_call:...]` directives or deterministic
 * prompt-phase detection across all 6 Planner MCP tools.
 */
export async function executePlannerMcpTurn({
  prompt,
  scenarioCfg = {},
  mcpServer,
  callMcpTool,
  clientName = 'fake-cli',
  signal,
}) {
  if (!mcpServer) {
    return {
      ok: false,
      calls: [],
      replyText: 'Planner MCP turn skipped: no MCP server configuration found.',
    };
  }

  const explicitActions = Array.isArray(scenarioCfg?.mcpActions)
    ? scenarioCfg.mcpActions
    : Array.isArray(scenarioCfg?.mcpCalls)
      ? scenarioCfg.mcpCalls
      : parsePromptBracketJsonDirectives(prompt);

  const calls = [];
  const invoke = async (toolName, toolArgs) => {
    const res = await callMcpTool({
      url: mcpServer.url,
      headers: mcpServer.headers,
      toolName,
      arguments: toolArgs ?? {},
      clientName,
      signal,
    });
    calls.push({
      toolName,
      arguments: toolArgs ?? {},
      ok: res.ok,
      result: res.structuredContent ?? res.message,
    });
    return res;
  };

  if (Array.isArray(explicitActions) && explicitActions.length > 0) {
    for (const action of explicitActions) {
      if (!action || typeof action !== 'object') continue;
      const toolName =
        (typeof action.tool === 'string' && action.tool) ||
        (typeof action.toolName === 'string' && action.toolName) ||
        (typeof action.name === 'string' && action.name) ||
        '';
      if (!toolName) continue;
      const toolArgs =
        (action.arguments && typeof action.arguments === 'object' ? action.arguments : null) ||
        (action.args && typeof action.args === 'object' ? action.args : null) ||
        (action.input && typeof action.input === 'object' ? action.input : {});
      await invoke(toolName, toolArgs);
    }
    const summary = calls.map((c) => `${c.toolName}:${c.ok ? 'ok' : 'err'}`).join(', ');
    return {
      ok: calls.every((c) => c.ok),
      calls,
      replyText: scenarioCfg?.replyText || `Executed planner MCP actions (${summary}).`,
    };
  }

  // Prompt-phase detection mode
  const isTier1Delegate =
    scenarioCfg?.scenario === 'tier1-delegate' || /\[scenario:tier1-delegate\]/i.test(prompt);
  const hasActivePlanNone = /Active Plan:\s*none\b/i.test(prompt);
  const isRunningPlan = /Active Plan:.*\|\s*status=running\b/i.test(prompt);
  const attentionItems = parsePlannerAttentionLines(prompt);
  const counts = parsePlannerSubtaskCounts(prompt);

  if (isTier1Delegate) {
    if (hasActivePlanNone || (!/\[Planner Wakeup\]/i.test(prompt) && attentionItems.length === 0)) {
      const rosterRes = await invoke('list_roster_agents', { includeUnavailable: false });
      const agents = Array.isArray(rosterRes.structuredContent?.agents)
        ? rosterRes.structuredContent.agents
        : [];
      const available = agents.filter((a) => a && a.availability === 'available');
      const picked = available[0] ?? agents[0] ?? null;
      if (picked && typeof picked.id === 'string') {
        const customDelegate =
          scenarioCfg?.delegateSubtask && typeof scenarioCfg.delegateSubtask === 'object'
            ? scenarioCfg.delegateSubtask
            : null;
        const delegateArgs = customDelegate ?? {
          title: 'Tier-1 delegated subtask',
          prompt: '[scenario:worktree-edit] [edit:src/tier1-output.ts] Execute tier-1 task',
          assigneeRosterId: picked.id,
          allowPaths: ['src/tier1-output.ts'],
          ...(typeof scenarioCfg?.isolationPreference === 'string'
            ? { isolationPreference: scenarioCfg.isolationPreference }
            : {}),
        };
        await invoke('delegate_subtask', delegateArgs);
      }
    } else {
      const awaiting = attentionItems.filter((item) => item.status === 'awaiting_review');
      let mergedCountThisTurn = 0;
      for (const item of awaiting) {
        await invoke('inspect_subtask', {
          subtaskId: item.subtaskId,
          includeDiff: true,
          logTailLines: 50,
        });
        const canMerge =
          (item.verifyExitCode === null || item.verifyExitCode === 0) &&
          item.outOfScopePaths.length === 0;
        const reviewRes = await invoke(
          'review_subtask',
          canMerge
            ? {
                subtaskId: item.subtaskId,
                verdict: 'accept_and_merge',
                feedback: 'Verified Tier-1 subtask.',
              }
            : {
                subtaskId: item.subtaskId,
                verdict: 'request_changes',
                feedback: 'Verification failed; please fix.',
              },
        );
        if (reviewRes.ok && reviewRes.structuredContent?.outcome === 'merged') {
          mergedCountThisTurn += 1;
        }
      }
      if (awaiting.length > 0 && mergedCountThisTurn === awaiting.length) {
        await invoke('submit_final_delivery', {
          summary: 'Tier-1 delegated subtask completed and merged.',
          verificationNotes: 'Inspected diff and verification passed.',
        });
      }
    }
    const summary = calls.map((c) => `${c.toolName}:${c.ok ? 'ok' : 'err'}`).join(', ');
    return {
      ok: calls.every((c) => c.ok),
      calls,
      replyText:
        scenarioCfg?.replyText ||
        (summary.length > 0
          ? `Tier-1 delegation complete (${summary}).`
          : 'Tier-1 delegation consolidated response.'),
    };
  }

  if (hasActivePlanNone || (!/\[Planner Wakeup\]/i.test(prompt) && attentionItems.length === 0)) {
    const rosterRes = await invoke('list_roster_agents', { includeUnavailable: false });
    const agents = Array.isArray(rosterRes.structuredContent?.agents)
      ? rosterRes.structuredContent.agents
      : [];
    const available = agents.filter((a) => a && a.availability === 'available');
    const picked = available[0] ?? agents[0] ?? null;

    if (scenarioCfg?.proposePlan !== false && picked && typeof picked.id === 'string') {
      const customPlan =
        scenarioCfg?.proposePlan && typeof scenarioCfg.proposePlan === 'object'
          ? scenarioCfg.proposePlan
          : null;
      const planArgs = customPlan ?? {
        title: 'Fake Planner Execution Plan',
        summary: stripScenarioMarkers(prompt).slice(0, 200) || 'Automated planner proposal',
        subtasks: [
          {
            id: 'st_1',
            title: 'Execute planned edit',
            prompt: '[scenario:worktree-edit] [edit:src/feature.ts] Implement requested change',
            assigneeRosterId: picked.id,
            allowPaths: ['src/feature.ts'],
          },
        ],
      };
      await invoke('propose_plan', planArgs);
    }
  } else if (isRunningPlan) {
    const awaiting = attentionItems.filter((item) => item.status === 'awaiting_review');
    let mergedCountThisTurn = 0;

    for (const item of awaiting) {
      await invoke('inspect_subtask', {
        subtaskId: item.subtaskId,
        includeDiff: true,
        logTailLines: 50,
      });
      const canMerge =
        (item.verifyExitCode === null || item.verifyExitCode === 0) &&
        item.outOfScopePaths.length === 0;
      const reviewRes = await invoke(
        'review_subtask',
        canMerge
          ? {
              subtaskId: item.subtaskId,
              verdict: 'accept_and_merge',
              feedback: 'Verified and accepted.',
            }
          : {
              subtaskId: item.subtaskId,
              verdict: 'request_changes',
              feedback: 'Verification failed; please fix.',
            },
      );
      if (reviewRes.ok && reviewRes.structuredContent?.outcome === 'merged') {
        mergedCountThisTurn += 1;
      }
    }

    const nonTerminalOther =
      (counts.pending ?? 0) +
      (counts.ready ?? 0) +
      (counts.running ?? 0) +
      (counts.changes_requested ?? 0) +
      (counts.paused ?? 0) +
      (counts.rate_limited ?? 0) +
      (counts.merge_conflict ?? 0) +
      (counts.failed ?? 0);

    if (
      (awaiting.length > 0 && mergedCountThisTurn === awaiting.length && nonTerminalOther === 0) ||
      (awaiting.length === 0 && (counts.merged ?? 0) > 0 && nonTerminalOther === 0)
    ) {
      await invoke('submit_final_delivery', {
        summary: 'All subtasks merged and verified.',
        verificationNotes: 'Inspected diffs and verification checks passed.',
      });
    }

    const problemItems = attentionItems.filter(
      (item) =>
        item.status === 'merge_conflict' ||
        item.status === 'failed' ||
        item.status === 'rate_limited',
    );
    for (const item of problemItems) {
      await invoke('inspect_subtask', {
        subtaskId: item.subtaskId,
        includeDiff: true,
        logTailLines: 50,
      });
    }
    if (scenarioCfg?.updatePlanDag && typeof scenarioCfg.updatePlanDag === 'object') {
      await invoke('update_plan_dag', scenarioCfg.updatePlanDag);
    }
  } else {
    await invoke('list_roster_agents', { includeUnavailable: false });
  }

  const summary = calls.map((c) => `${c.toolName}:${c.ok ? 'ok' : 'err'}`).join(', ');
  return {
    ok: calls.every((c) => c.ok),
    calls,
    replyText:
      scenarioCfg?.replyText ||
      (summary.length > 0
        ? `Planner MCP phase complete (${summary}).`
        : 'Planner MCP turn acknowledged.'),
  };
}
