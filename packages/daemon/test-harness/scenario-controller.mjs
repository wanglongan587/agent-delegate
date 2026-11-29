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

const SCENARIO_SET = new Set([...SCENARIO_NAMES, ...M4_SCENARIO_NAMES]);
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
  return prompt.replace(/\[scenario:[a-z0-9-]+\]/gi, '').replace(/\s+/g, ' ').trim();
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
  if (typeof envConfig.scenario === 'string' && SCENARIO_SET.has(envConfig.scenario.toLowerCase())) {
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
  let rawStr = '';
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
            ...(typeof priorState.directory === 'string' ? { directory: priorState.directory } : {}),
            ...(typeof priorState.createdAt === 'string' ? { createdAt: priorState.createdAt } : {}),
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
      detached: true,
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
  const override = scenarioConfig.quota && typeof scenarioConfig.quota === 'object'
    ? scenarioConfig.quota
    : {};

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

const NON_CANDIDATE_TOKENS = new Set(['none', 'null', 'true', 'false', 'user', 'director', 'system']);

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
    /(?:candidates?|members?|speakers?|participants?|roster)\s*[:=]\s*\[?([^\n\]}]+)/i.exec(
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

  const uuidMatch =
    /\b[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}\b/i.exec(cleaned);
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
    nextSpeakerIds: [speakerId],
    shouldPauseForUser: false,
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
      cleaned.length > 0
        ? cleaned
        : 'Synthesize consensus decisions from group discussion.',
    agreedDecisions: ['Proceed with agreed architecture and tests'],
    excludedScope: ['Unrelated refactoring outside agreed scope'],
    relatedCodePaths: ['packages/daemon/src/index.ts'],
  });
}
