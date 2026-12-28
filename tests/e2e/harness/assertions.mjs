import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { pathToFileURL } from 'node:url';
import { REPO_ROOT, SHARED_DIST_INDEX } from './paths.mjs';

export function assertMode(targetPath, expectedOctal, context = '') {
  assert.equal(
    fs.existsSync(targetPath),
    true,
    `${context ? `${context}: ` : ''}Expected path to exist: ${targetPath}`,
  );
  const stat = fs.statSync(targetPath);
  if (process.platform !== 'win32') {
    const actual = stat.mode & 0o777;
    assert.equal(
      actual,
      expectedOctal,
      `${context ? `${context}: ` : ''}Expected mode 0o${expectedOctal.toString(8)} on ${targetPath}, got 0o${actual.toString(8)}`,
    );
  }
  return stat;
}

export function assertNoGroupOrWorldBits(targetPath, context = '') {
  const stat = fs.statSync(targetPath);
  if (process.platform !== 'win32') {
    const leaked = stat.mode & 0o077;
    assert.equal(
      leaked,
      0,
      `${context ? `${context}: ` : ''}Expected zero group/world permission bits on ${targetPath}, got mode 0o${(stat.mode & 0o777).toString(8)}`,
    );
  }
  return stat;
}

/**
 * Verifies a `RawLogPointer` (`{ filePath, byteOffset, byteLength }`) via direct OS
 * `fs.openSync` + `fs.readSync`, confirming:
 *   1. Exact start-of-line boundary (`byteOffset === 0` or byte at `byteOffset - 1 === 0x0a`).
 *   2. Exact end-of-line boundary (handles trailing `\n` included or excluded).
 *   3. Valid UTF-8 with zero `U+FFFD` (`\ufffd`) replacement corruption.
 *   4. Valid JSON object when parsed.
 */
export function assertRawLogPointerSlice(pointer, context = '') {
  assert.ok(pointer && typeof pointer === 'object', `${context}: RawLogPointer must be an object`);
  assert.equal(typeof pointer.filePath, 'string', `${context}: filePath must be string`);
  assert.ok(pointer.filePath.length > 0, `${context}: filePath must be non-empty`);
  assert.equal(
    Number.isInteger(pointer.byteOffset),
    true,
    `${context}: byteOffset must be integer`,
  );
  assert.ok(pointer.byteOffset >= 0, `${context}: byteOffset must be >= 0`);
  assert.equal(
    Number.isInteger(pointer.byteLength),
    true,
    `${context}: byteLength must be integer`,
  );
  assert.ok(pointer.byteLength > 0, `${context}: byteLength must be > 0`);
  assert.equal(
    fs.existsSync(pointer.filePath),
    true,
    `${context}: RawLogPointer file does not exist: ${pointer.filePath}`,
  );

  const fd = fs.openSync(pointer.filePath, 'r');
  try {
    const fileSize = fs.fstatSync(fd).size;
    assert.ok(
      pointer.byteOffset + pointer.byteLength <= fileSize,
      `${context}: slice [${pointer.byteOffset}, +${pointer.byteLength}] exceeds file size ${fileSize}`,
    );

    if (pointer.byteOffset > 0) {
      const prevByte = Buffer.alloc(1);
      const prevRead = fs.readSync(fd, prevByte, 0, 1, pointer.byteOffset - 1);
      assert.equal(prevRead, 1);
      assert.equal(
        prevByte[0],
        0x0a,
        `${context}: byte preceding byteOffset (${pointer.byteOffset - 1}) must be 0x0a ('\\n'), got 0x${prevByte[0].toString(16)}`,
      );
    }

    const rawBuffer = Buffer.alloc(pointer.byteLength);
    const bytesRead = fs.readSync(fd, rawBuffer, 0, pointer.byteLength, pointer.byteOffset);
    assert.equal(bytesRead, pointer.byteLength, `${context}: short read on RawLogPointer`);

    const endOffset = pointer.byteOffset + pointer.byteLength;
    if (endOffset < fileSize && rawBuffer[rawBuffer.length - 1] !== 0x0a) {
      const nextBytes = Buffer.alloc(Math.min(2, fileSize - endOffset));
      fs.readSync(fd, nextBytes, 0, nextBytes.length, endOffset);
      const isLf = nextBytes[0] === 0x0a;
      const isCrlf = nextBytes.length >= 2 && nextBytes[0] === 0x0d && nextBytes[1] === 0x0a;
      assert.equal(
        isLf || isCrlf,
        true,
        `${context}: expected 0x0a or 0x0d0a immediately after RawLogPointer slice at offset ${endOffset}, got 0x${nextBytes.toString('hex')}`,
      );
    }

    let bodyBuf = rawBuffer;
    if (bodyBuf.length > 0 && bodyBuf[bodyBuf.length - 1] === 0x0a) {
      bodyBuf = bodyBuf.subarray(0, bodyBuf.length - 1);
      if (bodyBuf.length > 0 && bodyBuf[bodyBuf.length - 1] === 0x0d) {
        bodyBuf = bodyBuf.subarray(0, bodyBuf.length - 1);
      }
    } else if (bodyBuf.length > 0 && bodyBuf[bodyBuf.length - 1] === 0x0d) {
      bodyBuf = bodyBuf.subarray(0, bodyBuf.length - 1);
    }

    assert.ok(
      bodyBuf.length > 0,
      `${context}: RawLogPointer slice body must be non-empty after stripping trailing newline`,
    );
    assert.equal(
      bodyBuf.includes(0x0a),
      false,
      `${context}: RawLogPointer slice must cover a single line (found embedded 0x0a newline)`,
    );

    const text = rawBuffer.toString('utf8');
    assert.equal(
      text.includes('\ufffd'),
      false,
      `${context}: RawLogPointer slice contains corrupted UTF-8 replacement char U+FFFD`,
    );

    const parsed = JSON.parse(bodyBuf.toString('utf8').trim());
    assert.ok(
      parsed && typeof parsed === 'object' && !Array.isArray(parsed),
      `${context}: parsed slice must be a plain JSON object`,
    );

    return { rawBuffer, text, json: parsed };
  } finally {
    fs.closeSync(fd);
  }
}

export function extractCanonicalEvent(envelope) {
  if (!envelope || typeof envelope !== 'object') return null;
  const rawPayload = envelope.payload;
  const candidate =
    rawPayload &&
    typeof rawPayload === 'object' &&
    rawPayload.event &&
    typeof rawPayload.event === 'object'
      ? rawPayload.event
      : rawPayload;

  let canonicalType = candidate && typeof candidate === 'object' ? candidate.type : undefined;
  if (!canonicalType && typeof envelope.event_type === 'string') {
    canonicalType = envelope.event_type.startsWith('agent.')
      ? envelope.event_type.slice('agent.'.length)
      : envelope.event_type;
  }

  return {
    seqId: envelope.seq_id,
    eventType: envelope.event_type,
    runId: envelope.run_id ?? candidate?.runId ?? null,
    canonicalType,
    event: candidate,
  };
}

export function assertMonotonicEnvelopes(envelopes, { expectedFirstSeq } = {}) {
  assert.ok(Array.isArray(envelopes), 'envelopes must be an array');
  const seen = new Set();
  let prev = -Infinity;
  for (let i = 0; i < envelopes.length; i += 1) {
    const env = envelopes[i];
    assert.equal(
      Number.isInteger(env.seq_id) && env.seq_id >= 1,
      true,
      `Envelope at index ${i} has invalid seq_id: ${JSON.stringify(env)}`,
    );
    if (i === 0 && expectedFirstSeq !== undefined) {
      assert.equal(
        env.seq_id,
        expectedFirstSeq,
        `Expected first envelope seq_id=${expectedFirstSeq}, got ${env.seq_id}`,
      );
    }
    assert.equal(seen.has(env.seq_id), false, `Duplicate seq_id ${env.seq_id} detected`);
    assert.ok(
      env.seq_id > prev,
      `Non-monotonic seq_id order at index ${i}: ${env.seq_id} <= ${prev}`,
    );
    seen.add(env.seq_id);
    prev = env.seq_id;
  }
}

const SHARED_PROBE_PREAMBLE = `
const SHARED_ENTRY_URL = process.env.SHARED_ENTRY_URL;
const PROBE_INPUT = JSON.parse(process.env.PROBE_INPUT || '{}');

function toCamel(str) {
  return str ? str[0].toLowerCase() + str.slice(1) : str;
}

function toUpperSnake(str) {
  return str
    .replace(/([a-z0-9])([A-Z])/g, '$1_$2')
    .toUpperCase();
}

function isZodLike(val) {
  return Boolean(val && (typeof val === 'object' || typeof val === 'function') && typeof val.safeParse === 'function');
}

function resolveZodSchema(mod, names) {
  const baseNames = Array.isArray(names) ? names : [names];
  const expanded = [];
  for (const n of baseNames) {
    expanded.push(
      n,
      n + 'Schema',
      toCamel(n) + 'Schema',
      toCamel(n),
      toUpperSnake(n) + '_SCHEMA',
      n + 'Validator'
    );
  }
  const containers = [mod];
  for (const v of Object.values(mod || {})) {
    if (v && typeof v === 'object' && !isZodLike(v)) {
      containers.push(v);
    }
  }
  for (const container of containers) {
    for (const candidateKey of expanded) {
      if (Object.prototype.hasOwnProperty.call(container, candidateKey)) {
        const val = container[candidateKey];
        if (isZodLike(val)) return { key: candidateKey, schema: val };
      }
    }
  }
  const lowerTargets = new Set(expanded.map((s) => s.toLowerCase()));
  for (const container of containers) {
    for (const [k, val] of Object.entries(container)) {
      if (lowerTargets.has(k.toLowerCase()) && isZodLike(val)) {
        return { key: k, schema: val };
      }
    }
  }
  return null;
}
`;

/**
 * Ambiguity Guard #3: Spawns an isolated child `node --input-type=module` process
 * to dynamically probe `packages/contracts/dist/index.js` without any static import
 * coupling inside `tests/e2e/**`.
 */
export function runSharedContractProbe(
  inlineModuleSource,
  inputJson = {},
  { extraNodeArgs = [], envOverrides = {}, timeoutMs = 15_000 } = {},
) {
  const sharedEntryUrl = pathToFileURL(SHARED_DIST_INDEX).href;
  const fullSource = `${SHARED_PROBE_PREAMBLE}\n${inlineModuleSource}`;
  const res = spawnSync(
    process.execPath,
    [...extraNodeArgs, '--input-type=module', '-e', fullSource],
    {
      cwd: REPO_ROOT,
      env: {
        ...process.env,
        SHARED_ENTRY_URL: sharedEntryUrl,
        PROBE_INPUT: JSON.stringify(inputJson),
        ...envOverrides,
      },
      encoding: 'utf8',
      timeout: timeoutMs,
    },
  );

  let parsed = null;
  const trimmed = (res.stdout || '').trim();
  if (trimmed) {
    const lines = trimmed.split('\n');
    const lastLine = lines[lines.length - 1];
    try {
      parsed = JSON.parse(lastLine);
    } catch {
      try {
        parsed = JSON.parse(trimmed);
      } catch {}
    }
  }

  return {
    status: res.status,
    signal: res.signal,
    stdout: res.stdout || '',
    stderr: res.stderr || '',
    json: parsed,
  };
}

function extractAuthTokenFromJson(obj) {
  if (!obj || typeof obj !== 'object') return null;
  if (Array.isArray(obj)) {
    for (const item of obj) {
      const found = extractAuthTokenFromJson(item);
      if (found) return found;
    }
    return null;
  }
  for (const [k, v] of Object.entries(obj)) {
    if (k.toLowerCase() === 'authorization' && typeof v === 'string') {
      const trimmed = v.trim();
      const bearer = /^Bearer\s+(\S+)$/i.exec(trimmed);
      if (bearer) return bearer[1];
      if (trimmed.length >= 8) return trimmed;
    }
    if (v && typeof v === 'object') {
      const nested = extractAuthTokenFromJson(v);
      if (nested) return nested;
    }
  }
  return null;
}

/**
 * Recursively walks `<stateDir>/sessions/<sessionId>` (using `lstatSync` safely
 * without following symlinks), locates the session-scoped MCP configuration file
 * (`mcp.json`, `config.toml`, `opencode.json`, etc.) containing `/mcp` and a
 * `Bearer <token>` (or `Authorization`) entry, verifies `0600` mode, and returns
 * `{ configPath, sessionMcpToken, mcpUrl, rawText }`.
 */
export function findSandboxMcpConfig(
  stateDir,
  sessionId,
  { verifyMode = true, allowMissing = false } = {},
) {
  const sandboxDir = path.join(stateDir, 'sessions', sessionId);
  if (!fs.existsSync(sandboxDir)) {
    if (allowMissing) return null;
    throw new Error(`Sandbox directory does not exist: ${sandboxDir}`);
  }

  const candidateFiles = [];
  const walk = (dir) => {
    let entries;
    try {
      entries = fs.readdirSync(dir);
    } catch {
      return;
    }
    for (const name of entries.sort()) {
      const full = path.join(dir, name);
      let lstat;
      try {
        lstat = fs.lstatSync(full);
      } catch {
        continue;
      }
      if (lstat.isSymbolicLink()) continue;
      if (lstat.isDirectory()) {
        walk(full);
      } else if (lstat.isFile() && lstat.size <= 1024 * 1024) {
        candidateFiles.push(full);
      }
    }
  };
  walk(sandboxDir);

  const priority = (filePath) => {
    const base = path.basename(filePath).toLowerCase();
    if (base === 'mcp.json' || base === 'config.toml' || base === 'opencode.json') return 0;
    if (base.includes('mcp') || base.endsWith('.json') || base.endsWith('.toml')) return 1;
    return 2;
  };
  candidateFiles.sort((a, b) => priority(a) - priority(b) || a.localeCompare(b));

  for (const filePath of candidateFiles) {
    let rawText;
    try {
      rawText = fs.readFileSync(filePath, 'utf8');
    } catch {
      continue;
    }
    if (!rawText.includes('/mcp')) continue;

    const urlMatch = /https?:\/\/[^\s"'`}\]]+?\/mcp(?:\?[^\s"'`}\]]*)?/.exec(rawText);
    const mcpUrl = urlMatch ? urlMatch[0] : '/mcp';

    let sessionMcpToken = null;
    const bearerMatch = /Bearer\s+([A-Za-z0-9._~+/=-]{8,})/.exec(rawText);
    if (bearerMatch) {
      sessionMcpToken = bearerMatch[1];
    } else if (/authorization/i.test(rawText)) {
      try {
        const parsed = JSON.parse(rawText);
        sessionMcpToken = extractAuthTokenFromJson(parsed);
      } catch {
        const authKvMatch = /authorization["']?\s*[:=]\s*["'](?:Bearer\s+)?([^"'\s]+)["']/i.exec(
          rawText,
        );
        if (authKvMatch) {
          sessionMcpToken = authKvMatch[1];
        }
      }
    }

    if (!sessionMcpToken) continue;

    if (verifyMode) {
      assertMode(filePath, 0o600, `sandbox MCP config (${path.basename(filePath)})`);
    }

    return {
      configPath: filePath,
      sessionMcpToken,
      mcpUrl,
      rawText,
    };
  }

  if (allowMissing) return null;
  throw new Error(
    `No MCP config containing /mcp and Bearer/Authorization token found under ${sandboxDir} (scanned ${candidateFiles.length} file(s))`,
  );
}
