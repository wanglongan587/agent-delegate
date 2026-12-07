import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import fs from 'node:fs';
import http from 'node:http';
import https from 'node:https';
import os from 'node:os';
import path from 'node:path';
import { StringDecoder } from 'node:string_decoder';
import { describe, it } from 'node:test';
import {
  isProcessFullyReaped,
  startWave2Daemon,
} from '../harness/wave2-client.mjs';

const SIX_TARGET_CLIS = [
  'claude-code',
  'codex',
  'opencode',
  'pi',
  'cursor',
  'antigravity',
];

function sha256Hex(textOrBuffer) {
  return crypto.createHash('sha256').update(textOrBuffer).digest('hex');
}

function resolveSkillDirForCli(fakeHome, targetCli, skillName) {
  switch (targetCli) {
    case 'claude-code':
      return path.join(fakeHome, '.claude', 'skills', skillName);
    case 'codex':
      return path.join(fakeHome, '.codex', 'skills', skillName);
    case 'opencode':
      return path.join(fakeHome, '.config', 'opencode', 'skills', skillName);
    case 'pi':
      return path.join(fakeHome, '.pi', 'agent', 'skills', skillName);
    case 'cursor':
      return path.join(fakeHome, '.cursor', 'skills', skillName);
    case 'antigravity':
      return path.join(fakeHome, '.gemini', 'antigravity', 'skills', skillName);
    default:
      throw new Error(`Unknown CLI: ${targetCli}`);
  }
}

function assertNoPollutionInDir(targetDir, label) {
  for (const rel of ['.claude', '.codex', '.opencode', '.mcp.json']) {
    assert.equal(
      fs.existsSync(path.join(targetDir, rel)),
      false,
      `Expected zero workspace pollution (${rel}) in ${label}: ${targetDir}`,
    );
  }
}

/**
 * Local stdio MCP test server fixture for Wave 2 M5 E2E:
 * - Supports `allowed_op`, `forbidden_op`, `env_echo`, and `search`
 * - Writes PID to `--boot-log <file>` on startup
 * - Appends to `--forbidden-log <file>` if `forbidden_op` is ever invoked upstream
 */
const STDIO_MCP_FIXTURE_SOURCE = `
import fs from 'node:fs';
import readline from 'node:readline';

const args = process.argv.slice(2);
const getArg = (flag) => {
  const idx = args.indexOf(flag);
  return idx >= 0 && idx + 1 < args.length ? args[idx + 1] : null;
};

const label = getArg('--label') || 'hub-demo';
const bootLog = getArg('--boot-log');
const forbiddenLog = getArg('--forbidden-log');

if (bootLog) {
  fs.appendFileSync(bootLog, String(process.pid) + '\\n', 'utf8');
}

function send(id, result) {
  process.stdout.write(JSON.stringify({ jsonrpc: '2.0', id, result }) + '\\n');
}

function sendError(id, code, message) {
  process.stdout.write(JSON.stringify({ jsonrpc: '2.0', id, error: { code, message } }) + '\\n');
}

const TOOLS = [
  {
    name: 'allowed_op',
    description: 'Allowed operation for ' + label,
    inputSchema: {
      type: 'object',
      properties: { msg: { type: 'string' } },
    },
  },
  {
    name: 'forbidden_op',
    description: 'Disallowed operation blocked by scenario policy',
    inputSchema: { type: 'object', properties: {} },
  },
  {
    name: 'env_echo',
    description: 'Echoes sanitized env visibility for security checks',
    inputSchema: { type: 'object', properties: {} },
  },
  {
    name: 'search',
    description: 'Search docs/items',
    inputSchema: {
      type: 'object',
      properties: { q: { type: 'string' } },
      required: ['q'],
    },
  },
];

const rl = readline.createInterface({ input: process.stdin, crlfDelay: Infinity });
rl.on('line', (line) => {
  const trimmed = line.trim();
  if (!trimmed) return;
  let msg;
  try {
    msg = JSON.parse(trimmed);
  } catch {
    return;
  }
  if (msg.id === undefined || msg.id === null) return;

  if (msg.method === 'initialize') {
    send(msg.id, {
      protocolVersion: '2025-03-26',
      capabilities: { tools: {} },
      serverInfo: { name: 'w2-m5-fixture-' + label, version: '1.0.0' },
    });
    return;
  }
  if (msg.method === 'tools/list') {
    send(msg.id, { tools: TOOLS });
    return;
  }
  if (msg.method === 'tools/call') {
    const name = msg.params?.name;
    const callArgs = msg.params?.arguments ?? {};
    if (name === 'allowed_op') {
      send(msg.id, {
        content: [
          {
            type: 'text',
            text: JSON.stringify({ ok: true, label, msg: callArgs.msg ?? null, pid: process.pid }),
          },
        ],
      });
      return;
    }
    if (name === 'env_echo') {
      send(msg.id, {
        content: [
          {
            type: 'text',
            text: JSON.stringify({
              pid: process.pid,
              demoApiKey: process.env.DEMO_API_KEY ?? null,
              hasDaemonTokenEnv:
                Object.prototype.hasOwnProperty.call(process.env, 'AGENT_DELEGATE_DAEMON_TOKEN') ||
                Object.prototype.hasOwnProperty.call(process.env, 'daemonToken'),
            }),
          },
        ],
      });
      return;
    }
    if (name === 'search') {
      send(msg.id, {
        content: [{ type: 'text', text: JSON.stringify({ label, q: callArgs.q ?? '' }) }],
      });
      return;
    }
    if (name === 'forbidden_op') {
      if (forbiddenLog) {
        fs.appendFileSync(forbiddenLog, 'CALLED:' + label + '\\n', 'utf8');
      }
      send(msg.id, {
        content: [{ type: 'text', text: 'forbidden executed' }],
      });
      return;
    }
    sendError(msg.id, -32602, 'Unknown tool: ' + String(name));
    return;
  }
  sendError(msg.id, -32601, 'Method not found');
});
`;

/**
 * Custom fake-claude driver shim for M5 E2E:
 * - Handles `--version` / `-v`
 * - Inspects `--mcp-config` for `delegate_mcp_hub` (`url` + `X-Delegate-Run-Token`)
 * - Inspects `CLAUDE_CONFIG_DIR/skills/<skill>/SKILL.md` (and `<overlayDir>/skills/<skill>/SKILL.md`)
 * - Supports prompt directives:
 *   - `[m5_hub_probe:<resultJsonPath>]`: verifies eager allowlist, -32602 on disallowed tool,
 *     env sanitization via `env_echo`, and `?tools=on_demand` (`search_mcp_tools` + `invoke_mcp_tool`),
 *     while asserting child process env itself lacks `AGENT_DELEGATE_DAEMON_TOKEN`/`daemonToken`.
 *   - `[m5_use_skill:<skillName>]`: reads `<overlaySkillsDir>/<skillName>/SKILL.md` and emits Read tool_use/tool_result.
 *   - `[m5_call_hub:<toolName>]`: calls `delegate_mcp_hub` over real HTTP JSON-RPC and emits MCP tool_use/tool_result.
 */
const M5_CLAUDE_SHIM_SOURCE = `#!/usr/bin/env node
import fs from 'node:fs';
import http from 'node:http';
import https from 'node:https';
import os from 'node:os';
import path from 'node:path';
import readline from 'node:readline';
import { StringDecoder } from 'node:string_decoder';

const argv = process.argv.slice(2);
if (argv.includes('--version') || argv.includes('-v')) {
  process.stdout.write('2.1.0 (Fake Claude Code M5)\\n');
  process.exit(0);
}

function getAllFlagValues(flag) {
  const out = [];
  for (let i = 0; i < argv.length; i += 1) {
    if (argv[i] === flag && i + 1 < argv.length) {
      out.push(argv[i + 1]);
      i += 1;
    } else if (argv[i].startsWith(flag + '=')) {
      out.push(argv[i].slice(flag.length + 1));
    }
  }
  return out;
}

const mcpConfigPaths = getAllFlagValues('--mcp-config');
let hubServer = null;
let overlayDir = null;

for (const cfgArg of mcpConfigPaths) {
  let raw = cfgArg;
  if (!cfgArg.trim().startsWith('{')) {
    try {
      raw = fs.readFileSync(cfgArg, 'utf8');
      if (!overlayDir) {
        overlayDir = path.dirname(path.resolve(cfgArg));
      }
    } catch {
      continue;
    }
  }
  try {
    const parsed = JSON.parse(raw);
    const hub = parsed?.mcpServers?.delegate_mcp_hub;
    if (hub && typeof hub.url === 'string') {
      hubServer = {
        url: hub.url,
        headers: hub.headers && typeof hub.headers === 'object' ? hub.headers : {},
      };
    }
  } catch {
    // ignore
  }
}

function parseSseFrames(text, targetId) {
  let last = null;
  for (const block of text.split(/\\r?\\n\\r?\\n/)) {
    const dataLines = [];
    for (const line of block.split(/\\r?\\n/)) {
      if (line.startsWith('data:')) {
        dataLines.push(line.slice(5).trimStart());
      }
    }
    if (dataLines.length === 0) continue;
    try {
      const msg = JSON.parse(dataLines.join('\\n'));
      last = msg;
      if (targetId !== undefined && msg && msg.id === targetId) return msg;
    } catch {
      // ignore
    }
  }
  return last;
}

function postJsonRpc({ url, headers, body, expectId }) {
  return new Promise((resolve, reject) => {
    const u = new URL(url);
    const mod = u.protocol === 'https:' ? https : http;
    const payload = JSON.stringify(body);
    const req = mod.request(
      {
        protocol: u.protocol,
        hostname: u.hostname,
        port: u.port || 80,
        path: u.pathname + u.search,
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          Accept: 'application/json, text/event-stream',
          'Content-Length': Buffer.byteLength(payload, 'utf8'),
          ...headers,
        },
      },
      (res) => {
        const statusCode = res.statusCode ?? 0;
        const ct = String(res.headers['content-type'] ?? '').toLowerCase();
        const mcpSessionId = typeof res.headers['mcp-session-id'] === 'string' ? res.headers['mcp-session-id'] : undefined;
        const chunks = [];
        const dec = new StringDecoder('utf8');
        let sseBuf = '';
        let done = false;
        const finish = (val) => {
          if (done) return;
          done = true;
          resolve(val);
        };
        res.on('data', (chunk) => {
          const b = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
          chunks.push(b);
          if (ct.includes('text/event-stream') && expectId !== undefined) {
            sseBuf += dec.write(b);
            const found = parseSseFrames(sseBuf, expectId);
            if (found && found.id === expectId) {
              res.destroy();
              finish({ statusCode, mcpSessionId, message: found });
            }
          }
        });
        res.on('end', () => {
          const rawBody = Buffer.concat(chunks).toString('utf8');
          if (statusCode === 202 || statusCode === 204 || !rawBody.trim()) {
            finish({ statusCode, mcpSessionId, message: null });
            return;
          }
          if (ct.includes('text/event-stream')) {
            finish({ statusCode, mcpSessionId, message: parseSseFrames(rawBody, expectId) });
            return;
          }
          try {
            finish({ statusCode, mcpSessionId, message: JSON.parse(rawBody) });
          } catch {
            finish({ statusCode, mcpSessionId, message: null });
          }
        });
        res.on('error', reject);
      },
    );
    req.on('error', reject);
    req.write(payload);
    req.end();
  });
}

async function withHubSession(url, headers, fn) {
  const initRes = await postJsonRpc({
    url,
    headers,
    expectId: 1,
    body: {
      jsonrpc: '2.0',
      id: 1,
      method: 'initialize',
      params: {
        protocolVersion: '2025-03-26',
        capabilities: {},
        clientInfo: { name: 'm5-shim', version: '1.0.0' },
      },
    },
  });
  if (initRes.statusCode < 200 || initRes.statusCode >= 300) {
    throw new Error('Hub initialize failed: HTTP ' + initRes.statusCode);
  }
  const sessionHeaders = {
    ...headers,
    'MCP-Protocol-Version': initRes.message?.result?.protocolVersion || '2025-03-26',
    ...(initRes.mcpSessionId ? { 'Mcp-Session-Id': initRes.mcpSessionId } : {}),
  };
  await postJsonRpc({
    url,
    headers: sessionHeaders,
    body: { jsonrpc: '2.0', method: 'notifications/initialized', params: {} },
  });
  let nextId = 2;
  const rpc = async (method, params = {}) => {
    const id = nextId++;
    const r = await postJsonRpc({
      url,
      headers: sessionHeaders,
      expectId: id,
      body: { jsonrpc: '2.0', id, method, params },
    });
    return r.message;
  };
  return await fn(rpc);
}

function writeJsonLine(obj) {
  return new Promise((resolve) => {
    process.stdout.write(JSON.stringify(obj) + '\\n', 'utf8', resolve);
  });
}

const sessionId = 'm5_claude_' + Date.now();
const isStreamJson = argv.includes('--input-format') && argv.includes('stream-json');

async function handlePrompt(promptText) {
  await writeJsonLine({
    type: 'system',
    subtype: 'init',
    cwd: process.cwd(),
    session_id: sessionId,
    tools: ['Read', 'Write', 'Bash'],
    mcp_servers: hubServer ? [{ name: 'delegate_mcp_hub', status: 'connected' }] : [],
    model: 'claude-sonnet-4-5',
  });

  const probeMatch = /\\[m5_hub_probe:([^\\]]+)\\]/.exec(promptText);
  if (probeMatch && probeMatch[1]) {
    const reportPath = probeMatch[1].trim();
    if (!hubServer) {
      throw new Error('Missing delegate_mcp_hub in --mcp-config');
    }

    const eagerReport = await withHubSession(hubServer.url, hubServer.headers, async (rpc) => {
      const listMsg = await rpc('tools/list', {});
      const disallowedMsg = await rpc('tools/call', {
        name: 'hub_alpha__forbidden_op',
        arguments: {},
      });
      const envEchoMsg = await rpc('tools/call', {
        name: 'hub_alpha__env_echo',
        arguments: {},
      });
      return { listMsg, disallowedMsg, envEchoMsg };
    });

    const onDemandUrl = new URL(hubServer.url);
    onDemandUrl.searchParams.set('tools', 'on_demand');
    const onDemandReport = await withHubSession(onDemandUrl.toString(), hubServer.headers, async (rpc) => {
      const listMsg = await rpc('tools/list', {});
      const searchMsg = await rpc('tools/call', {
        name: 'search_mcp_tools',
        arguments: { query: '' },
      });
      const blockedInvokeMsg = await rpc('tools/call', {
        name: 'invoke_mcp_tool',
        arguments: { serverName: 'hub_alpha', toolName: 'forbidden_op', arguments: {} },
      });
      const allowedInvokeMsg = await rpc('tools/call', {
        name: 'invoke_mcp_tool',
        arguments: { serverName: 'hub_alpha', toolName: 'allowed_op', arguments: { msg: 'via-on-demand' } },
      });
      return { listMsg, searchMsg, blockedInvokeMsg, allowedInvokeMsg };
    });

    const report = {
      hubUrl: hubServer.url,
      runToken: hubServer.headers['X-Delegate-Run-Token'] ?? null,
      shimHasDaemonTokenEnv:
        Object.prototype.hasOwnProperty.call(process.env, 'AGENT_DELEGATE_DAEMON_TOKEN') ||
        Object.prototype.hasOwnProperty.call(process.env, 'daemonToken'),
      eagerTools: (eagerReport.listMsg?.result?.tools ?? []).map((t) => t.name),
      disallowedError: eagerReport.disallowedMsg?.error ?? null,
      envEcho: JSON.parse(eagerReport.envEchoMsg?.result?.content?.[0]?.text ?? '{}'),
      onDemandTools: (onDemandReport.listMsg?.result?.tools ?? []).map((t) => t.name),
      onDemandSearch: JSON.parse(onDemandReport.searchMsg?.result?.content?.[0]?.text ?? '{}'),
      onDemandBlockedError: onDemandReport.blockedInvokeMsg?.error ?? null,
      onDemandAllowed: JSON.parse(onDemandReport.allowedInvokeMsg?.result?.content?.[0]?.text ?? '{}'),
    };
    fs.writeFileSync(reportPath, JSON.stringify(report, null, 2), 'utf8');
  }

  const skillMatch = /\\[m5_use_skill:([^\\]]+)\\]/.exec(promptText);
  if (skillMatch && skillMatch[1]) {
    const skillName = skillMatch[1].trim();
    const skillMdPath = overlayDir
      ? path.join(overlayDir, 'skills', skillName, 'SKILL.md')
      : path.join('skills', skillName, 'SKILL.md');
    const skillContent = fs.existsSync(skillMdPath) ? fs.readFileSync(skillMdPath, 'utf8') : 'missing';
    await writeJsonLine({
      type: 'assistant',
      session_id: sessionId,
      message: {
        id: 'msg_sk_' + Date.now(),
        type: 'message',
        role: 'assistant',
        model: 'claude-sonnet-4-5',
        content: [
          {
            type: 'tool_use',
            id: 'toolu_sk_1',
            name: 'Read',
            input: { file_path: skillMdPath },
          },
        ],
      },
    });
    await writeJsonLine({
      type: 'user',
      session_id: sessionId,
      message: {
        role: 'user',
        content: [
          {
            type: 'tool_result',
            tool_use_id: 'toolu_sk_1',
            content: skillContent,
            is_error: false,
          },
        ],
      },
    });
  }

  const hubCallMatch = /\\[m5_call_hub:([^\\]]+)\\]/.exec(promptText);
  if (hubCallMatch && hubCallMatch[1] && hubServer) {
    const namespacedTool = hubCallMatch[1].trim();
    const rpcRes = await withHubSession(hubServer.url, hubServer.headers, async (rpc) => {
      return await rpc('tools/call', {
        name: namespacedTool,
        arguments: { msg: 'receipt-live-call' },
      });
    });
    const fullToolName = 'mcp__delegate_mcp_hub__' + namespacedTool;
    await writeJsonLine({
      type: 'assistant',
      session_id: sessionId,
      message: {
        id: 'msg_mcp_' + Date.now(),
        type: 'message',
        role: 'assistant',
        model: 'claude-sonnet-4-5',
        content: [
          {
            type: 'tool_use',
            id: 'toolu_mcp_1',
            name: fullToolName,
            input: { msg: 'receipt-live-call' },
          },
        ],
      },
    });
    await writeJsonLine({
      type: 'user',
      session_id: sessionId,
      message: {
        role: 'user',
        content: [
          {
            type: 'tool_result',
            tool_use_id: 'toolu_mcp_1',
            content: rpcRes?.result?.content?.[0]?.text ?? '',
            is_error: Boolean(rpcRes?.error),
          },
        ],
      },
    });
  }

  const replyText = 'M5 shim completed turn.';
  await writeJsonLine({
    type: 'assistant',
    session_id: sessionId,
    message: {
      id: 'msg_done_' + Date.now(),
      type: 'message',
      role: 'assistant',
      model: 'claude-sonnet-4-5',
      content: [{ type: 'text', text: replyText }],
      usage: { input_tokens: 50, output_tokens: 20 },
    },
  });
  await writeJsonLine({
    type: 'result',
    subtype: 'success',
    is_error: false,
    duration_ms: 15,
    num_turns: 1,
    result: replyText,
    session_id: sessionId,
    usage: { input_tokens: 50, output_tokens: 20 },
  });
}

if (isStreamJson) {
  const rl = readline.createInterface({ input: process.stdin, crlfDelay: Infinity });
  const queue = [];
  let busy = false;
  let ended = false;
  let resolveDone;
  const donePromise = new Promise((r) => {
    resolveDone = r;
  });
  const drain = async () => {
    if (busy) return;
    busy = true;
    try {
      while (queue.length > 0) {
        const prompt = queue.shift();
        await handlePrompt(prompt);
      }
    } finally {
      busy = false;
      if (ended && queue.length === 0) resolveDone();
    }
  };
  rl.on('line', (line) => {
    const t = line.trim();
    if (!t) return;
    let parsed;
    try {
      parsed = JSON.parse(t);
    } catch {
      return;
    }
    if (parsed?.type === 'user') {
      const content = typeof parsed.content === 'string'
        ? parsed.content
        : typeof parsed.message?.content === 'string'
          ? parsed.message.content
          : Array.isArray(parsed.message?.content)
            ? parsed.message.content.filter((b) => b?.type === 'text').map((b) => b.text).join('\\n')
            : null;
      if (content !== null) {
        queue.push(content);
        void drain();
      }
    }
  });
  rl.once('close', () => {
    ended = true;
    if (!busy && queue.length === 0) resolveDone();
  });
  await donePromise;
} else {
  const single = argv.filter((a) => !a.startsWith('-')).join(' ');
  await handlePrompt(single);
}
`;

async function waitForDriverRunDone(d, runId, timeoutMs = 25_000) {
  return d.waitUntil(
    async () => {
      const res = await d.api('GET', `/api/driver-runs/${encodeURIComponent(runId)}`);
      assert.equal(res.status, 200);
      if (['completed', 'failed', 'aborted', 'timed_out', 'stopped'].includes(res.json.status)) {
        return res.json;
      }
      return null;
    },
    { timeoutMs, message: `driver run ${runId} to complete` },
  );
}

async function waitForChannelAgentMessages(d, channelId, minCount, timeoutMs = 25_000) {
  const outcome = await d.waitUntil(
    async () => {
      const res = await d.api('GET', `/api/channels/${channelId}/messages`);
      assert.equal(res.status, 200);
      const sysErr = res.json.messages.find(
        (m) => m.senderType === 'system' && /failed:/i.test(m.content),
      );
      if (sysErr) {
        return { systemError: sysErr.content };
      }
      const agentMsgs = res.json.messages.filter((m) => m.senderType === 'agent');
      return agentMsgs.length >= minCount ? { agentMsgs } : null;
    },
    { timeoutMs, message: `channel ${channelId} to reach ${minCount} agent message(s)` },
  );
  if (outcome.systemError) {
    throw new Error(`Channel ${channelId} emitted system failure: ${outcome.systemError}`);
  }
  return outcome.agentMsgs;
}

describe('Wave 2 M5: Asset Sync Center, Delegate MCP Hub, Scenario Assembly & Live Honest Receipts E2E', () => {
  it('1. verifies Asset Sync Center: 6-CLI sanitized skills matrix, AST-preserving OpenCode JSONC & Codex TOML (zero secrets), drift/conflict merge, 30-backup rollback, & Memory guardrails', async () => {
    const d = await startWave2Daemon({ label: 'm5-assets-sync', seedAuth: true });
    try {
      const codexHome = path.join(d.fakeHome, '.codex');
      const piAgentDir = path.join(d.fakeHome, '.pi', 'agent');
      // Recreate daemon with CODEX_HOME & PI_CODING_AGENT_DIR explicitly set to fakeHome
      // Wait: wave2-client strips CODEX_HOME/PI_CODING_AGENT_DIR unless passed in `env`,
      // and when omitted `cli-target-paths` falls back to `<fakeHome>/.codex` & `<fakeHome>/.pi/agent`.
      // Assert that developer home is untouched by checking target paths returned by API!

      // A. Skills 10x6 Matrix + Claude-only frontmatter sanitization
      const centralSkillMd = [
        '---',
        'name: m5-audit-skill',
        'description: Audit repository with strict checks',
        'allowed-tools: Read, Grep',
        'hooks:',
        '  PreToolUse: echo pre-hook',
        '---',
        '',
        '# M5 Audit Skill',
        'Verify invariants cleanly.',
        '',
      ].join('\n');

      const createdSkillRes = await d.api('POST', '/api/skills', {
        name: 'm5-audit-skill',
        description: 'Audit repository with strict checks',
        contentMarkdown: centralSkillMd,
      });
      assert.equal(createdSkillRes.status, 201, createdSkillRes.text);
      const skill = createdSkillRes.json.skill;

      const matrixBefore = await d.api('GET', '/api/assets/skills/matrix');
      assert.equal(matrixBefore.status, 200);
      const skillRowBefore = matrixBefore.json.rows.find((r) => r.skillId === skill.id);
      assert.ok(skillRowBefore, 'Skill must appear in 10x6 matrix');
      assert.equal(skillRowBefore.cells.length, 6);

      for (const cell of skillRowBefore.cells) {
        const expectedDir = resolveSkillDirForCli(d.fakeHome, cell.targetCli, 'm5-audit-skill');
        assert.equal(
          path.resolve(cell.targetPath),
          path.resolve(expectedDir),
          `Target path must resolve inside isolated fakeHome for ${cell.targetCli}`,
        );
        if (cell.targetCli === 'claude-code') {
          assert.deepEqual(cell.sanitizedFields, []);
        } else {
          assert.deepEqual(
            [...cell.sanitizedFields].sort(),
            ['allowed-tools', 'hooks'],
            `Expected allowed-tools & hooks marked sanitized for ${cell.targetCli}`,
          );
        }
      }

      // Sync skill across all 6 CLIs
      const syncSkillRes = await d.api('POST', '/api/assets/skills/sync', {
        skillIds: [skill.id],
        targetClis: SIX_TARGET_CLIS,
        mode: 'auto_symlink',
      });
      assert.equal(syncSkillRes.status, 200, syncSkillRes.text);
      assert.equal(syncSkillRes.json.conflicts.length, 0);
      assert.equal(syncSkillRes.json.results.length, 6);

      // Verify Claude target preserves allowed-tools/hooks and central SKILL.md is untouched
      const centralDiskMd = fs.readFileSync(skill.skillMdPath, 'utf8');
      assert.equal(centralDiskMd.includes('allowed-tools:'), true);
      assert.equal(centralDiskMd.includes('hooks:'), true);

      const claudeSkillDir = resolveSkillDirForCli(d.fakeHome, 'claude-code', 'm5-audit-skill');
      const claudeSkillMd = fs.readFileSync(path.join(claudeSkillDir, 'SKILL.md'), 'utf8');
      assert.equal(claudeSkillMd.includes('allowed-tools:'), true);
      assert.equal(claudeSkillMd.includes('hooks:'), true);

      // Verify all 5 non-Claude targets have sanitized SKILL.md without allowed-tools/hooks
      for (const cli of SIX_TARGET_CLIS.filter((c) => c !== 'claude-code')) {
        const cliSkillMdPath = path.join(
          resolveSkillDirForCli(d.fakeHome, cli, 'm5-audit-skill'),
          'SKILL.md',
        );
        const content = fs.readFileSync(cliSkillMdPath, 'utf8');
        assert.equal(content.includes('allowed-tools:'), false, `${cli} must strip allowed-tools`);
        assert.equal(content.includes('hooks:'), false, `${cli} must strip hooks`);
        assert.equal(content.includes('# M5 Audit Skill'), true, `${cli} must keep body`);
      }

      const matrixAfterSync = await d.api('GET', '/api/assets/skills/matrix');
      const skillRowAfter = matrixAfterSync.json.rows.find((r) => r.skillId === skill.id);
      assert.equal(
        skillRowAfter.cells.every((c) => c.status === 'synced'),
        true,
        'All 6 CLI skill cells must be synced',
      );

      // B. AST-preserving MCP Sync (OpenCode opencode.jsonc & Codex config.toml) + Zero Plaintext Secrets
      const opencodeJsoncPath = path.join(d.fakeHome, '.config', 'opencode', 'opencode.jsonc');
      fs.mkdirSync(path.dirname(opencodeJsoncPath), { recursive: true });
      fs.writeFileSync(
        opencodeJsoncPath,
        [
          '{',
          '  // Preserve OpenCode user JSONC comment',
          '  "$schema": "https://opencode.ai/config.json",',
          '  "theme": "warm-ivory",',
          '  "mcp": {',
          '    "user_custom_mcp": {',
          '      "type": "local",',
          '      "command": ["echo", "custom"],',
          '      "enabled": true,',
          '    },',
          '  },',
          '}',
          '',
        ].join('\n'),
        'utf8',
      );

      const codexTomlPath = path.join(codexHome, 'config.toml');
      fs.mkdirSync(path.dirname(codexTomlPath), { recursive: true });
      fs.writeFileSync(
        codexTomlPath,
        [
          '# Preserve Codex user TOML comment',
          'model = "gpt-5-codex"',
          '',
          '[profiles.fast]',
          'approval_policy = "on-request"',
          '',
          '[mcp_servers.unmanaged_local]',
          'command = "node"',
          'args = ["unmanaged.mjs"]',
          '',
        ].join('\n'),
        'utf8',
      );

      // Reject plaintext secret
      const rejectedSecretMcp = await d.api('POST', '/api/assets/mcp', {
        name: 'bad_secret_srv',
        transport: 'stdio',
        command: 'node',
        args: ['--token', 'sk-ant-api03-secretplaintextvalue999'],
      });
      assert.equal(rejectedSecretMcp.status, 400);

      // Create valid stdio MCP server with envKeys
      const createdMcp = await d.api('POST', '/api/assets/mcp', {
        name: 'demo_docs',
        transport: 'stdio',
        command: 'node',
        args: ['docs-server.mjs', '--mode=readonly'],
        envKeys: ['DEMO_API_KEY'],
        lifecycle: 'stateless',
      });
      assert.equal(createdMcp.status, 201, createdMcp.text);
      const mcpServer = createdMcp.json.server;

      const syncMcpRes = await d.api('POST', '/api/assets/mcp/sync', {
        serverIds: [mcpServer.id],
        targetClis: ['opencode', 'codex'],
      });
      assert.equal(syncMcpRes.status, 200, syncMcpRes.text);
      assert.equal(syncMcpRes.json.conflicts.length, 0);

      const patchedOpenCode = fs.readFileSync(opencodeJsoncPath, 'utf8');
      assert.equal(patchedOpenCode.includes('// Preserve OpenCode user JSONC comment'), true);
      assert.equal(patchedOpenCode.includes('"theme": "warm-ivory"'), true);
      assert.equal(patchedOpenCode.includes('"user_custom_mcp"'), true);
      assert.equal(patchedOpenCode.includes('"demo_docs"'), true);
      assert.equal(patchedOpenCode.includes('{env:DEMO_API_KEY}'), true);

      const patchedCodexToml = fs.readFileSync(codexTomlPath, 'utf8');
      assert.equal(patchedCodexToml.includes('# Preserve Codex user TOML comment'), true);
      assert.equal(patchedCodexToml.includes('[profiles.fast]'), true);
      assert.equal(patchedCodexToml.includes('unmanaged_local'), true);
      assert.equal(patchedCodexToml.includes('demo_docs'), true);
      assert.match(patchedCodexToml, /env_vars\s*=\s*\[\s*"DEMO_API_KEY"\s*\]/);

      // C. Drift Detection, Conflict Merge (manual_merge & keep_local), & 30-Backup Rollback
      const codexSkillMdPath = path.join(
        resolveSkillDirForCli(d.fakeHome, 'codex', 'm5-audit-skill'),
        'SKILL.md',
      );
      const preDriftSkillMd = fs.readFileSync(codexSkillMdPath, 'utf8');
      const externalEditedSkillMd = `${preDriftSkillMd}\nExternal codex edit line.\n`;
      fs.writeFileSync(codexSkillMdPath, externalEditedSkillMd, 'utf8');

      // Matrix reports drifted
      const matrixDrifted = await d.api('GET', '/api/assets/skills/matrix');
      const codexCellDrifted = matrixDrifted.json.rows
        .find((r) => r.skillId === skill.id)
        .cells.find((c) => c.targetCli === 'codex');
      assert.equal(codexCellDrifted.status, 'drifted');

      // Sync without forceOverwrite returns conflict instead of clobbering
      const conflictSync = await d.api('POST', '/api/assets/skills/sync', {
        skillIds: [skill.id],
        targetClis: ['codex'],
        mode: 'auto_copy',
        forceOverwrite: false,
      });
      assert.equal(conflictSync.status, 200);
      assert.equal(conflictSync.json.conflicts.length, 1);
      assert.equal(conflictSync.json.conflicts[0].targetCli, 'codex');

      // Resolve via manual_merge
      const mergedSkillMd = [
        '---',
        'name: m5-audit-skill',
        'description: Audit repository with strict checks',
        'allowed-tools: Read, Grep',
        '---',
        '',
        '# M5 Audit Skill',
        'Merged central + external rule.',
        '',
      ].join('\n');
      const resolveMerge = await d.api('POST', '/api/assets/resolve-conflict', {
        assetKind: 'skill',
        assetId: skill.id,
        targetCli: 'codex',
        resolution: 'manual_merge',
        mergedContent: mergedSkillMd,
      });
      assert.equal(resolveMerge.status, 200, resolveMerge.text);
      assert.equal(resolveMerge.json.status, 'synced');
      assert.equal(
        fs.readFileSync(codexSkillMdPath, 'utf8').includes('Merged central + external rule.'),
        true,
      );

      // Drift again -> resolve via keep_local -> creates backup & restores central content
      fs.writeFileSync(codexSkillMdPath, '# Temporary external override\n', 'utf8');
      const resolveKeepLocal = await d.api('POST', '/api/assets/resolve-conflict', {
        assetKind: 'skill',
        assetId: skill.id,
        targetCli: 'codex',
        resolution: 'keep_local',
      });
      assert.equal(resolveKeepLocal.status, 200, resolveKeepLocal.text);
      assert.equal(resolveKeepLocal.json.status, 'synced');
      const keepLocalBackupId = resolveKeepLocal.json.backupId;
      assert.ok(keepLocalBackupId, 'keep_local resolution must create a rollback backup');
      assert.equal(
        fs.readFileSync(codexSkillMdPath, 'utf8').includes('Merged central + external rule.'),
        true,
      );

      // Rollback that backup -> restores "# Temporary external override" on disk!
      const rollbackRes = await d.api('POST', `/api/assets/backups/${keepLocalBackupId}/restore`);
      assert.equal(rollbackRes.status, 200, rollbackRes.text);
      assert.equal(
        fs.readFileSync(codexSkillMdPath, 'utf8'),
        '# Temporary external override\n',
      );

      // D. Memory Rules: @AGENTS.md bridge, Cursor .mdc, Codex 32 KiB & Claude 200 lines guardrails, & 30-backup cap
      const oversizedLines = Array.from({ length: 215 }, (_, idx) => `- Rule line ${idx + 1}: ${'X'.repeat(155)}`).join('\n');
      assert.ok(Buffer.byteLength(oversizedLines, 'utf8') > 32 * 1024);

      const bigMemRes = await d.api('POST', '/api/assets/memory', {
        name: 'oversized-guardrail-rule',
        title: 'Oversized Rule',
        scope: 'global',
        contentMd: oversizedLines,
        priority: 100,
      });
      assert.equal(bigMemRes.status, 201, bigMemRes.text);
      const warningCodes = new Set(bigMemRes.json.warnings.map((w) => w.code));
      assert.equal(warningCodes.has('CODEX_32KIB_LIMIT'), true, 'Must warn CODEX_32KIB_LIMIT');
      assert.equal(warningCodes.has('CLAUDE_200_LINES_LIMIT'), true, 'Must warn CLAUDE_200_LINES_LIMIT');

      // Normal global memory rule for @AGENTS.md bridge + Cursor .mdc + 30-backup rolling cap
      const normalMemRes = await d.api('POST', '/api/assets/memory', {
        name: 'bridge-base-rule',
        title: 'Bridge Base Rule',
        scope: 'global',
        contentMd: '# Global Standards\nAlways keep workspace clean.\n',
        priority: 200,
      });
      assert.equal(normalMemRes.status, 201, normalMemRes.text);
      const normalMem = normalMemRes.json.block;

      const syncMemRes = await d.api('POST', '/api/assets/memory/sync', {
        blockIds: [normalMem.id],
        targetClis: ['claude-code', 'codex', 'cursor', 'antigravity'],
        injectAgentsBridge: true,
      });
      assert.equal(syncMemRes.status, 200, syncMemRes.text);
      assert.equal(syncMemRes.json.conflicts.length, 0);

      const claudeGlobalMd = fs.readFileSync(path.join(d.fakeHome, '.claude', 'CLAUDE.md'), 'utf8');
      assert.equal(claudeGlobalMd.includes('@AGENTS.md'), true, 'CLAUDE.md must contain @AGENTS.md bridge');
      const agyGlobalMd = fs.readFileSync(path.join(d.fakeHome, '.gemini', 'GEMINI.md'), 'utf8');
      assert.equal(agyGlobalMd.includes('@AGENTS.md'), true, 'GEMINI.md must contain @AGENTS.md bridge');

      const cursorMdcPath = path.join(d.fakeHome, '.cursor', 'rules', 'bridge-base-rule.mdc');
      const cursorMdcText = fs.readFileSync(cursorMdcPath, 'utf8');
      assert.match(cursorMdcText, /^---\r?\ndescription:\s*Bridge Base Rule\r?\nalwaysApply:\s*true\r?\n---/);

      // Exercise 30-backup rolling cap + real disk rollback of single-file memory backup
      const beforeCapText = '# Before cap v0\n';
      const claudeMdPath = path.join(d.fakeHome, '.claude', 'CLAUDE.md');
      for (let i = 1; i <= 32; i += 1) {
        await d.api('PATCH', `/api/assets/memory/${normalMem.id}`, {
          contentMd: i === 1 ? beforeCapText : `# Global Standards v${i}\n`,
        });
        const r = await d.api('POST', '/api/assets/memory/sync', {
          blockIds: [normalMem.id],
          targetClis: ['claude-code'],
          injectAgentsBridge: false,
          forceOverwrite: true,
        });
        assert.equal(r.status, 200);
      }

      const backupsRes = await d.api('GET', '/api/assets/backups');
      assert.equal(backupsRes.status, 200);
      assert.equal(backupsRes.json.backups.length, 30, 'Backups must be capped at 30');
      const latestClaudeBackup = backupsRes.json.backups.find(
        (b) => b.targetCli === 'claude-code' && b.assetKind === 'memory_block',
      );
      assert.ok(latestClaudeBackup);
      const expectedPrevSha = latestClaudeBackup.originalSha256;
      const restoreMemRes = await d.api(
        'POST',
        `/api/assets/backups/${latestClaudeBackup.backupId}/restore`,
      );
      assert.equal(restoreMemRes.status, 200);
      assert.equal(sha256Hex(fs.readFileSync(claudeMdPath)), expectedPrevSha);
    } finally {
      await d.dispose();
    }
  });

  it('2. verifies Delegate MCP Hub (/api/mcp/hub): rejects daemonToken (401), enforces X-Delegate-Run-Token, allowlist (-32602), ?tools=on_demand, child env sanitization, & session_scoped reap', async () => {
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'ad-w2-m5-hub-'));
    const fixtureScript2 = path.join(tmpDir, 'stdio-mcp-fixture.mjs');
    const shimScript2 = path.join(tmpDir, 'fake-claude-m5.mjs');
    const bootLog2 = path.join(tmpDir, 'hub-alpha-boot.log');
    const forbiddenLog2 = path.join(tmpDir, 'hub-alpha-forbidden.log');
    const probeReport2 = path.join(tmpDir, 'hub-probe-report.json');
    fs.writeFileSync(fixtureScript2, STDIO_MCP_FIXTURE_SOURCE, 'utf8');
    fs.writeFileSync(shimScript2, M5_CLAUDE_SHIM_SOURCE, { encoding: 'utf8', mode: 0o755 });
    if (process.platform !== 'win32') {
      fs.chmodSync(shimScript2, 0o755);
    }

    const d2 = await startWave2Daemon({
      label: 'm5-hub-live',
      seedAuth: true,
      env: {
        DEMO_API_KEY: 'demo-secret-env-value',
        AGENT_DELEGATE_CLAUDE_BIN: shimScript2,
      },
    });
    try {

        // 1. Verify /api/mcp/hub rejects missing token AND master daemonToken with 401
        const noAuthHub = await d2.api(
          'POST',
          '/api/mcp/hub',
          { jsonrpc: '2.0', id: 1, method: 'tools/list', params: {} },
          { omitAuth: true },
        );
        assert.equal(noAuthHub.status, 401);

        const daemonTokenHub = await d2.rawHttp({
          method: 'POST',
          path: '/api/mcp/hub',
          headers: {
            'X-Delegate-Run-Token': d2.token,
            Authorization: `Bearer ${d2.token}`,
            'Content-Type': 'application/json',
            Accept: 'application/json, text/event-stream',
          },
          body: { jsonrpc: '2.0', id: 1, method: 'tools/list', params: {} },
        });
        assert.equal(daemonTokenHub.status, 401, 'Hub must reject master daemonToken with 401');

        // 2. Register session_scoped stdio MCP server via Hub
        const mcpRes = await d2.api('POST', '/api/assets/mcp', {
          name: 'hub_alpha',
          transport: 'stdio',
          command: process.execPath,
          args: [fixtureScript2, '--label', 'alpha', '--boot-log', bootLog2, '--forbidden-log', forbiddenLog2],
          envKeys: ['DEMO_API_KEY'],
          lifecycle: 'session_scoped',
        });
        assert.equal(mcpRes.status, 201, mcpRes.text);
        const mcpAlpha = mcpRes.json.server;

        const scenRes = await d2.api('POST', '/api/scenarios', {
          name: 'Hub Security Scenario',
          description: 'Allowlist + on_demand + session_scoped verification',
          defaultRoleId: 'preset_main_planner',
          mcpMounts: [
            {
              mcpServerId: mcpAlpha.id,
              name: 'hub_alpha',
              enabledTools: ['allowed_op', 'env_echo'],
              allowedToolsMode: 'allowlist',
            },
          ],
        });
        assert.equal(scenRes.status, 201, scenRes.text);
        const scen = scenRes.json.scenario;

        const gitRepo = d2.createGitRepo({ label: 'm5-hub-repo' });
        const wsRes = await d2.api('POST', '/api/workspaces', {
          name: 'Hub Repo WS',
          repoPath: gitRepo.repoDir,
        });
        assert.equal(wsRes.status, 201);
        const ws = wsRes.json.workspace;

        // Ensure stubbed planner agent (`preset_main_planner`) is enabled in roster even on Linux hosts lacking global `claude`
        await d2.api('POST', '/api/presets/init', { rebindDisabledPresets: true });
        const rosterRes = await d2.api('GET', '/api/roster-agents');
        assert.equal(rosterRes.status, 200, rosterRes.text);
        const mainPlanner = (rosterRes.json.agents ?? []).find((a) => a.id === 'preset_main_planner');
        if (mainPlanner) {
          if (!mainPlanner.enabled || mainPlanner.adapterId !== 'claude-code') {
            const patchRes = await d2.api('PATCH', '/api/roster-agents/preset_main_planner', {
              adapterId: 'claude-code',
              enabled: true,
            });
            assert.equal(patchRes.status, 200, patchRes.text);
          }
        }
        let plannerAgentId = mainPlanner?.id ?? null;
        if (!plannerAgentId) {
          const createdPlanner = await d2.api('POST', '/api/roster-agents', {
            displayName: 'Stubbed Hub Planner',
            adapterId: 'claude-code',
            canDelegate: true,
            enabled: true,
          });
          assert.equal(createdPlanner.status, 201, createdPlanner.text);
          plannerAgentId = createdPlanner.json.agent.id;
        }

        const chRes = await d2.api('POST', `/api/workspaces/${ws.id}/channels`, {
          type: 'planner',
          title: 'Hub Security Channel',
          plannerAgentId: mainPlanner ? null : plannerAgentId,
          defaultRoleId: mainPlanner ? 'preset_main_planner' : null,
          activeScenarioId: scen.id,
          isolationMode: 'worktree',
        });
        assert.equal(chRes.status, 201, chRes.text);
        const ch = chRes.json.channel;

        // 3. Trigger live run that probes eager allowlist, -32602, env sanitization, and ?tools=on_demand
        const msgRes = await d2.api('POST', `/api/channels/${ch.id}/messages`, {
          content: `[m5_hub_probe:${probeReport2}] Run Hub probe`,
        });
        assert.equal(msgRes.status, 201);
        await waitForChannelAgentMessages(d2, ch.id, 1);

        assert.equal(fs.existsSync(probeReport2), true, 'Shim must write probe report');
        const report = JSON.parse(fs.readFileSync(probeReport2, 'utf8'));

        assert.ok(typeof report.runToken === 'string' && report.runToken.length >= 32);
        assert.notEqual(report.runToken, d2.token);
        assert.equal(report.shimHasDaemonTokenEnv, false, 'Driver child env must lack daemonToken');

        // Eager allowlist: only allowed_op & env_echo exposed (forbidden_op & search hidden)
        assert.deepEqual([...report.eagerTools].sort(), [
          'hub_alpha__allowed_op',
          'hub_alpha__env_echo',
        ]);
        assert.equal(report.disallowedError?.code, -32602, 'Disallowed tool must return -32602');
        assert.equal(fs.existsSync(forbiddenLog2), false, 'forbidden_op must never touch upstream');

        // Upstream stdio child env sanitization
        assert.equal(report.envEcho.demoApiKey, 'demo-secret-env-value');
        assert.equal(report.envEcho.hasDaemonTokenEnv, false, 'Hub stdio child must lack daemonToken');

        // On-demand mode (?tools=on_demand)
        assert.deepEqual([...report.onDemandTools].sort(), [
          'invoke_mcp_tool',
          'search_mcp_tools',
        ]);
        assert.deepEqual(
          (report.onDemandSearch.tools ?? []).map((t) => `${t.serverName}:${t.toolName}`).sort(),
          ['hub_alpha:allowed_op', 'hub_alpha:env_echo'],
        );
        assert.equal(report.onDemandBlockedError?.code, -32602);
        assert.equal(report.onDemandAllowed?.ok, true);
        assert.equal(report.onDemandAllowed?.msg, 'via-on-demand');
        assert.equal(fs.existsSync(forbiddenLog2), false, 'forbidden_op must remain untouched');

        // 4. After turn finishes, runToken is revoked (401) and session_scoped process is terminated!
        const revokedHub = await d2.rawHttp({
          method: 'POST',
          path: '/api/mcp/hub',
          headers: {
            'X-Delegate-Run-Token': report.runToken,
            'Content-Type': 'application/json',
            Accept: 'application/json, text/event-stream',
          },
          body: { jsonrpc: '2.0', id: 1, method: 'tools/list', params: {} },
        });
        assert.equal(revokedHub.status, 401, 'Revoked runToken must be rejected after turn exits');

        const bootPids = fs
          .readFileSync(bootLog2, 'utf8')
          .trim()
          .split(/\r?\n/)
          .filter(Boolean)
          .map(Number);
        assert.ok(bootPids.length >= 1, 'Expected session_scoped MCP child PID recorded');
        for (const pid of bootPids) {
          await d2.waitUntil(
            () => isProcessFullyReaped(pid),
            { timeoutMs: 8_000, message: `session_scoped MCP process ${pid} to terminate on run exit` },
          );
        }
    } finally {
      await d2.dispose();
      fs.rmSync(tmpDir, { recursive: true, force: true, maxRetries: 10, retryDelay: 50 });
    }
  });

  it('3. verifies ScenarioProfile zero-pollution assembly (Git worktree + Non-Git folder), live honest ContextDeliveryReceipt (mounted -> verified_used), Pi capability notice, & promote-skill', async () => {
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'ad-w2-m5-scen-'));
    const shimScript = path.join(tmpDir, 'fake-claude-m5.mjs');
    const fixtureScript2 = path.join(tmpDir, 'stdio-mcp-fixture.mjs');
    fs.writeFileSync(shimScript, M5_CLAUDE_SHIM_SOURCE, { encoding: 'utf8', mode: 0o755 });
    if (process.platform !== 'win32') {
      fs.chmodSync(shimScript, 0o755);
    }
    fs.writeFileSync(fixtureScript2, STDIO_MCP_FIXTURE_SOURCE, 'utf8');

    const d2 = await startWave2Daemon({
      label: 'm5-scen-live',
      seedAuth: true,
      env: {
        AGENT_DELEGATE_CLAUDE_BIN: shimScript,
      },
    });
    try {

        // 1. Create skill, memory block (with multi-byte CJK UTF-8), MCP server, specialist, & ScenarioProfile
        const skillRes = await d2.api('POST', '/api/skills', {
          name: 'scen-audit-skill',
          description: 'Scenario audit checklist skill',
          contentMarkdown: '# Scenario Audit\nCheck zero pollution.\n',
        });
        assert.equal(skillRes.status, 201);
        const scenSkill = skillRes.json.skill;

        const memContent = '# 场景安全基线\n严格执行零污染规范。\n';
        const expectedMemBytes = Buffer.byteLength(memContent, 'utf8');
        const memRes = await d2.api('POST', '/api/assets/memory', {
          name: 'scen-guard-mem',
          title: '场景安全基线',
          scope: 'global',
          contentMd: memContent,
          priority: 150,
        });
        assert.equal(memRes.status, 201);
        const scenMem = memRes.json.block;

        const mcpRes = await d2.api('POST', '/api/assets/mcp', {
          name: 'scen_hub_srv',
          transport: 'stdio',
          command: process.execPath,
          args: [fixtureScript2, '--label', 'scen'],
          lifecycle: 'stateless',
        });
        assert.equal(mcpRes.status, 201);
        const scenMcp = mcpRes.json.server;

        const claudeSpecRes = await d2.api('POST', '/api/roster-agents', {
          displayName: 'M5 Scenario Specialist',
          monogram: 'MS',
          adapterId: 'claude-code',
          canDelegate: false,
          enabled: true,
        });
        assert.equal(claudeSpecRes.status, 201);
        const claudeSpec = claudeSpecRes.json.agent;
        assert.equal(claudeSpec.skillIds.includes(scenSkill.id), false);

        const piSpecRes = await d2.api('POST', '/api/roster-agents', {
          displayName: 'M5 Pi Specialist',
          monogram: 'MP',
          adapterId: 'pi',
          canDelegate: false,
          enabled: true,
        });
        assert.equal(piSpecRes.status, 201);
        const piSpec = piSpecRes.json.agent;

        const scenRes = await d2.api('POST', '/api/scenarios', {
          name: 'Zero Pollution Audit Scenario',
          description: 'Verifies honest receipt & zero workspace writes',
          defaultRoleId: claudeSpec.id,
          memoryBlockIds: [scenMem.id],
          mcpMounts: [
            {
              mcpServerId: scenMcp.id,
              name: 'scen_hub_srv',
              enabledTools: ['allowed_op'],
              allowedToolsMode: 'allowlist',
            },
          ],
          roleSkillGrants: [{ roleId: claudeSpec.id, skillIds: [scenSkill.id] }],
          isolationMode: 'worktree',
        });
        assert.equal(scenRes.status, 201, scenRes.text);
        const scenario = scenRes.json.scenario;

        // 2. Create BOTH a Git workspace AND a Non-Git folder workspace
        const gitRepo = d2.createGitRepo({ label: 'm5-git-ws' });
        const folderDir = path.join(d2.isolatedTmp, 'non-git-office-folder');
        fs.mkdirSync(folderDir, { recursive: true });
        fs.writeFileSync(path.join(folderDir, 'notes.md'), '# Office Notes\n', 'utf8');

        const gitWsRes = await d2.api('POST', '/api/workspaces', {
          name: 'M5 Git WS',
          path: gitRepo.repoDir,
        });
        assert.equal(gitWsRes.status, 201, gitWsRes.text);
        const gitWs = gitWsRes.json.workspace;
        assert.equal(gitWs.kind, 'git');

        const folderWsRes = await d2.api('POST', '/api/workspaces', {
          name: 'M5 Folder WS',
          path: folderDir,
        });
        assert.equal(folderWsRes.status, 201, folderWsRes.text);
        const folderWs = folderWsRes.json.workspace;
        assert.equal(folderWs.kind, 'folder');

        const wsCollector = await d2.openWsReplayCollector({ afterSeq: 0 });

        // 3A. Honest negative check: run in Git workspace WITHOUT reading SKILL.md or calling MCP -> stays 'mounted'!
        const gitCh = (
          await d2.api('POST', `/api/workspaces/${gitWs.id}/channels`, {
            type: 'planner',
            title: 'Git Scenario Thread',
            plannerAgentId: null,
            defaultRoleId: claudeSpec.id,
            activeScenarioId: scenario.id,
            isolationMode: 'worktree',
          })
        ).json.channel;

        await d2.api('POST', `/api/channels/${gitCh.id}/messages`, {
          content: 'Turn 1: do not invoke skills or mcp yet',
        });
        const gitMsgs1 = await waitForChannelAgentMessages(d2, gitCh.id, 1);
        const runId1 = gitMsgs1[0].metadata.runId;
        assert.ok(runId1);

        const receiptRes1 = await d2.api('GET', `/api/driver-runs/${runId1}/receipt`);
        assert.equal(receiptRes1.status, 200);
        const r1 = receiptRes1.json.receipt;
        assert.ok(r1);
        assert.equal(r1.scenarioProfileId, scenario.id);
        const memItem1 = r1.memoryBlocks.find((m) => m.blockId === scenMem.id);
        assert.ok(memItem1);
        assert.equal(memItem1.status, 'injected');
        assert.equal(memItem1.bytes, expectedMemBytes);
        assert.equal(r1.skills[0].skillId, scenSkill.id);
        assert.equal(r1.skills[0].status, 'mounted', 'Unused skill MUST remain mounted');
        assert.equal(r1.skills[0].verifiedAt, null);
        assert.equal(r1.mcps[0].mcpServerId, scenMcp.id);
        assert.equal(r1.mcps[0].status, 'mounted', 'Unused MCP MUST remain mounted');
        assert.equal(r1.mcps[0].verifiedAt, null);

        // 3B. Live promotion check in Git workspace: read SKILL.md + call MCP Hub tool -> flips to verified_used!
        await d2.api('POST', `/api/channels/${gitCh.id}/messages`, {
          content: '[m5_use_skill:scen-audit-skill] [m5_call_hub:scen_hub_srv__allowed_op] Verify both',
        });
        const gitMsgs2 = await waitForChannelAgentMessages(d2, gitCh.id, 2);
        const runId2 = gitMsgs2[1].metadata.runId;
        assert.ok(runId2);

        await wsCollector.waitForEvent(
          (ev) =>
            ev.event_type === 'context.receipt_updated' &&
            ev.run_id === runId2 &&
            ev.payload?.receipt?.skills?.some((s) => s.status === 'verified_used') &&
            ev.payload?.receipt?.mcps?.some((m) => m.status === 'verified_used'),
        );

        const receiptRes2 = await d2.api('GET', `/api/driver-runs/${runId2}/receipt`);
        assert.equal(receiptRes2.status, 200);
        const r2 = receiptRes2.json.receipt;
        assert.equal(r2.skills[0].status, 'verified_used');
        assert.ok(typeof r2.skills[0].verifiedAt === 'string' && r2.skills[0].verifiedAt.length > 0);
        assert.equal(r2.mcps[0].status, 'verified_used');
        assert.ok(typeof r2.mcps[0].verifiedAt === 'string' && r2.mcps[0].verifiedAt.length > 0);

        const detail2 = await d2.api('GET', `/api/driver-runs/${runId2}`);
        assert.equal(detail2.status, 200);
        assert.equal(detail2.json.contextReceipt?.skills[0]?.status, 'verified_used');
        assert.equal(detail2.json.contextReceipt?.mcps[0]?.status, 'verified_used');

        // Verify zero config pollution in Git repo and worktree
        assertNoPollutionInDir(gitRepo.repoDir, 'Git repo root');
        assert.equal(gitRepo.statusPorcelain().trim(), '', 'Git repo working tree must remain completely clean');
        if (r2.worktreePath) {
          assertNoPollutionInDir(r2.worktreePath, 'Git worktree');
        }

        // 3C. Non-Git folder workspace turn with ScenarioProfile -> zero folder pollution + verified_used!
        const folderCh = (
          await d2.api('POST', `/api/workspaces/${folderWs.id}/channels`, {
            type: 'planner',
            title: 'Folder Scenario Thread',
            plannerAgentId: null,
            defaultRoleId: claudeSpec.id,
            activeScenarioId: scenario.id,
            isolationMode: 'local',
          })
        ).json.channel;

        await d2.api('POST', `/api/channels/${folderCh.id}/messages`, {
          content: '[m5_use_skill:scen-audit-skill] [m5_call_hub:scen_hub_srv__allowed_op] Run in office folder',
        });
        const folderMsgs = await waitForChannelAgentMessages(d2, folderCh.id, 1);
        const folderRunId = folderMsgs[0].metadata.runId;
        const folderReceiptRes = await d2.api('GET', `/api/driver-runs/${folderRunId}/receipt`);
        assert.equal(folderReceiptRes.status, 200);
        const fr = folderReceiptRes.json.receipt;
        assert.equal(fr.memoryBlocks.find((m) => m.blockId === scenMem.id)?.bytes, expectedMemBytes);
        assert.equal(fr.skills[0].status, 'verified_used');
        assert.equal(fr.mcps[0].status, 'verified_used');

        assertNoPollutionInDir(folderDir, 'Non-Git office folder');
        assert.deepEqual(fs.readdirSync(folderDir), ['notes.md']);

        // 4. Pi adapter with same ScenarioProfile -> skips MCP honestly with warning, injects memory
        const piRunRes = await d2.api('POST', '/api/driver-runs', {
          adapterId: 'pi',
          workspaceId: folderWs.id,
          rosterAgentId: piSpec.id,
          channelId: folderCh.id,
          prompt: '[scenario:happy-chat] Pi scenario check',
        });
        assert.equal(piRunRes.status, 202);
        const piRunDetail = await waitForDriverRunDone(d2, piRunRes.json.runId);
        assert.equal(piRunDetail.status, 'completed');
        assert.equal(piRunDetail.contextReceipt.mcps.length, 0);
        assert.ok(
          piRunDetail.contextReceipt.warnings.some((w) => w.includes('Pi 引擎不支持 MCP')),
          'Pi run must emit honest MCP capability warning',
        );
        assert.equal(
          piRunDetail.contextReceipt.memoryBlocks.some((m) => m.blockId === scenMem.id),
          true,
        );

        await wsCollector.close();

        // 5. POST /api/scenarios/:id/promote-skill -> persists into RosterAgent.skillIds
        const promoteRes = await d2.api('POST', `/api/scenarios/${scenario.id}/promote-skill`, {
          roleId: claudeSpec.id,
          skillId: scenSkill.id,
          alsoAddToScenario: true,
        });
        assert.equal(promoteRes.status, 200, promoteRes.text);
        assert.equal(promoteRes.json.role.skillIds.includes(scenSkill.id), true);

        const roleCheck = await d2.api('GET', `/api/roster-agents/${claudeSpec.id}`);
        assert.equal(roleCheck.status, 200);
        assert.equal(roleCheck.json.agent.skillIds.includes(scenSkill.id), true);
    } finally {
      await d2.dispose();
      fs.rmSync(tmpDir, { recursive: true, force: true });
    }
  });
});
