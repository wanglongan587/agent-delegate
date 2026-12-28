import { after, before, describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import fs from 'node:fs';
import http from 'node:http';
import path from 'node:path';

import {
  FAKE_BINS,
  assertCleanCliResult,
  assertMode,
  assertNoGroupOrWorldBits,
  assertRawLogPointerSlice,
  assertSandboxAuthMounted,
  assertSandboxPermissionHygiene,
  collectTextDeltas,
  connectBrowserWs,
  createSkillFixture,
  createSuiteDaemon,
  createTestWorld,
  eventually,
  extractCanonicalEvent,
  findSandboxMcpConfig,
  getCanonicalEventsFromDetail,
  getProcessRun,
  hasMcpToolBehavior,
  openSseStream,
  rawHttpRequest,
  readAllSandboxRegularFiles,
  readTraceRecords,
  sha256File,
  sleep,
  spawnFakeCliProcess,
  spawnStandaloneFakeCli,
  startAndWaitForDriverRun,
  startDriverRunChecked,
  validatePayloadsWithShared,
  waitForPendingPermission,
  waitForRunTerminal,
  walkSandboxEntries,
  withOpenDb,
  withPreparedDaemon,
  writeTeeWrapperStub,
} from '../harness/index.mjs';

function buildMultiToolClaudeStub() {
  return `
const args = process.argv.slice(2);
if (args.includes('--version')) {
  process.stdout.write('claude 1.0.0-cats-stub\\n');
  process.exit(0);
}
if (args[0] === 'auth' || args.includes('--help') || args.includes('-h')) {
  process.exit(1);
}
const tools = [
  { id: 'tc_read', name: 'Read', input: { file_path: 'README.md' }, out: 'ok-read' },
  { id: 'tc_edit', name: 'Edit', input: { file_path: 'allowed/a.txt', old_string: 'a', new_string: 'b' }, out: 'ok-edit' },
  { id: 'tc_bash', name: 'Bash', input: { command: 'echo hello' }, out: 'hello' },
  { id: 'tc_search', name: 'Grep', input: { pattern: 'baseline' }, out: 'allowed/a.txt:1' },
  { id: 'tc_mcp', name: 'mcp__custom__query', input: { q: 'status' }, out: '{"ok":true}' },
  { id: 'tc_other', name: 'CustomVendorWidget', input: { widget: 1 }, out: 'widget-ok' },
];
const sid = 'claude_cat_session_01';
const emit = (obj) => process.stdout.write(JSON.stringify(obj) + '\\n');
let ran = false;
const run = () => {
  if (ran) return;
  ran = true;
  emit({ type: 'system', subtype: 'init', session_id: sid, tools: tools.map((t) => t.name) });
  for (const t of tools) {
    emit({
      type: 'assistant',
      session_id: sid,
      message: { role: 'assistant', content: [{ type: 'tool_use', id: t.id, name: t.name, input: t.input }] },
    });
    emit({
      type: 'user',
      session_id: sid,
      message: { role: 'user', content: [{ type: 'tool_result', tool_use_id: t.id, content: t.out, is_error: false }] },
    });
  }
  emit({
    type: 'assistant',
    session_id: sid,
    message: { role: 'assistant', content: [{ type: 'text', text: 'Categorized all 6 tools.' }] },
  });
  emit({
    type: 'result',
    subtype: 'success',
    is_error: false,
    session_id: sid,
    duration_ms: 15,
    usage: { input_tokens: 40, output_tokens: 20 },
    result: 'Categorized all 6 tools.',
  });
  process.exit(0);
};
process.stdin.resume();
process.stdin.once('data', () => setTimeout(run, 10));
process.stdin.once('end', run);
setTimeout(run, 150);
`;
}

function buildDoubleApproveClaudeStub() {
  return `
const fs = require('node:fs');
const http = require('node:http');

const args = process.argv.slice(2);
if (args.includes('--version')) {
  process.stdout.write('claude 1.0.0-double-approve-stub\\n');
  process.exit(0);
}
if (args[0] === 'auth' || args.includes('--help') || args.includes('-h')) {
  process.exit(1);
}
process.stdin.resume();

let mcpConfigPath = null;
for (let i = 0; i < args.length; i += 1) {
  if (args[i] === '--mcp-config' && i + 1 < args.length) {
    mcpConfigPath = args[i + 1];
    break;
  }
  if (args[i].startsWith('--mcp-config=')) {
    mcpConfigPath = args[i].slice('--mcp-config='.length);
    break;
  }
}
if (!mcpConfigPath || !fs.existsSync(mcpConfigPath)) {
  process.stderr.write('Missing --mcp-config file\\n');
  process.exit(2);
}

const rawCfg = fs.readFileSync(mcpConfigPath, 'utf8');
const urlMatch = /https?:\\/\\/[^\\s"'\`}\\]]+?\\/mcp/.exec(rawCfg);
const bearerMatch = /Bearer\\s+([A-Za-z0-9._~+\\/=-]{8,})/.exec(rawCfg);
if (!urlMatch || !bearerMatch) {
  process.stderr.write('Could not parse MCP URL or Bearer token from mcp config\\n');
  process.exit(3);
}
const mcpUrl = new URL(urlMatch[0]);
const token = bearerMatch[1];

function parseSseOrJson(text, contentType) {
  const trimmed = (text || '').trim();
  if (!trimmed) return null;
  try { return JSON.parse(trimmed); } catch {}
  if (String(contentType || '').toLowerCase().includes('text/event-stream')) {
    const lines = text.split(/\\r?\\n/);
    const frames = [];
    let dataLines = [];
    const flush = () => {
      if (dataLines.length === 0) return;
      const raw = dataLines.join('\\n').trim();
      dataLines = [];
      if (!raw) return;
      try {
        const parsed = JSON.parse(raw);
        if (parsed !== null) frames.push(parsed);
      } catch {}
    };
    for (const line of lines) {
      if (line === '') {
        flush();
        continue;
      }
      if (line.startsWith(':')) continue;
      const colonIdx = line.indexOf(':');
      const field = colonIdx >= 0 ? line.slice(0, colonIdx) : line;
      let value = colonIdx >= 0 ? line.slice(colonIdx + 1) : '';
      if (value.startsWith(' ')) value = value.slice(1);
      if (field === 'data') dataLines.push(value);
    }
    flush();
    if (frames.length === 0) return null;
    for (let i = frames.length - 1; i >= 0; i -= 1) {
      const item = frames[i];
      if (
        item &&
        typeof item === 'object' &&
        (Object.prototype.hasOwnProperty.call(item, 'result') ||
          Object.prototype.hasOwnProperty.call(item, 'error'))
      ) {
        return item;
      }
    }
    for (let i = frames.length - 1; i >= 0; i -= 1) {
      const item = frames[i];
      if (item && typeof item === 'object' && item.jsonrpc === '2.0') {
        return item;
      }
    }
    return frames[frames.length - 1];
  }
  return null;
}

function postMcp(body, mcpSessionId) {
  return new Promise((resolve, reject) => {
    const payload = Buffer.from(JSON.stringify(body), 'utf8');
    const headers = {
      'Content-Type': 'application/json',
      'Content-Length': String(payload.byteLength),
      Accept: 'application/json, text/event-stream',
      Authorization: 'Bearer ' + token,
      Host: mcpUrl.host,
    };
    if (mcpSessionId) headers['mcp-session-id'] = mcpSessionId;
    const req = http.request(
      {
        host: mcpUrl.hostname,
        port: Number(mcpUrl.port),
        path: mcpUrl.pathname,
        method: 'POST',
        headers,
      },
      (res) => {
        const chunks = [];
        res.on('data', (c) => chunks.push(c));
        res.on('end', () => {
          const text = Buffer.concat(chunks).toString('utf8');
          resolve({
            status: res.statusCode,
            headers: res.headers,
            text,
            json: parseSseOrJson(text, res.headers['content-type']),
          });
        });
      }
    );
    req.on('error', reject);
    req.write(payload);
    req.end();
  });
}

(async () => {
  await new Promise((r) => {
    let done = false;
    const finish = () => { if (!done) { done = true; r(); } };
    process.stdin.once('data', () => setTimeout(finish, 10));
    process.stdin.once('end', finish);
    setTimeout(finish, 150);
  });
  const sid = 'claude_allow_session_01';
  const emit = (obj) => process.stdout.write(JSON.stringify(obj) + '\\n');
  emit({ type: 'system', subtype: 'init', session_id: sid });

  const initRes = await postMcp({
    jsonrpc: '2.0',
    id: 1,
    method: 'initialize',
    params: { protocolVersion: '2025-03-26', capabilities: {}, clientInfo: { name: 'stub', version: '1.0' } },
  });
  const mcpSessionId = initRes.headers['mcp-session-id'] || null;
  await postMcp({ jsonrpc: '2.0', method: 'notifications/initialized', params: {} }, mcpSessionId);

  const first = await postMcp(
    {
      jsonrpc: '2.0',
      id: 2,
      method: 'tools/call',
      params: { name: 'approve_tool', arguments: { tool_name: 'Edit', input: { file_path: 'allowed/a.txt' }, tool_use_id: 'tu_1' } },
    },
    mcpSessionId
  );
  const second = await postMcp(
    {
      jsonrpc: '2.0',
      id: 3,
      method: 'tools/call',
      params: { name: 'approve_tool', arguments: { tool_name: 'Edit', input: { file_path: 'allowed/a.txt' }, tool_use_id: 'tu_2' } },
    },
    mcpSessionId
  );

  emit({
    type: 'assistant',
    session_id: sid,
    message: {
      role: 'assistant',
      content: [
        { type: 'text', text: JSON.stringify({ firstStatus: first.status, secondStatus: second.status, first: first.json?.result, second: second.json?.result }) },
      ],
    },
  });
  emit({
    type: 'result',
    subtype: 'success',
    is_error: false,
    session_id: sid,
    duration_ms: 20,
    usage: { input_tokens: 15, output_tokens: 15 },
    result: 'double-approve-done',
  });
  process.stdout.end(() => process.exit(0));
})().catch((err) => {
  process.stderr.write(String(err?.stack || err) + '\\n');
  process.exit(1);
});
`;
}

function buildInScopeEditClaudeStub() {
  return `
const fs = require('node:fs');
const path = require('node:path');
const args = process.argv.slice(2);
if (args.includes('--version')) {
  process.stdout.write('claude 1.0.0-inscope-stub\\n');
  process.exit(0);
}
if (args[0] === 'auth' || args.includes('--help') || args.includes('-h')) {
  process.exit(1);
}

let ran = false;
const run = () => {
  if (ran) return;
  ran = true;
  const cwd = process.cwd();
  fs.mkdirSync(path.join(cwd, 'allowed'), { recursive: true });
  fs.writeFileSync(path.join(cwd, 'allowed/a.txt'), 'updated-in-scope\\n', 'utf8');
  fs.writeFileSync(path.join(cwd, 'allowed/new-feature.ts'), 'export const feature = 42;\\n', 'utf8');

  const sid = 'claude_inscope_edit_01';
  const emit = (obj) => process.stdout.write(JSON.stringify(obj) + '\\n');
  emit({ type: 'system', subtype: 'init', session_id: sid });
  emit({
    type: 'assistant',
    session_id: sid,
    message: { role: 'assistant', content: [{ type: 'text', text: 'Edited files inside allowed/.' }] },
  });
  emit({
    type: 'result',
    subtype: 'success',
    is_error: false,
    session_id: sid,
    duration_ms: 10,
    usage: { input_tokens: 12, output_tokens: 8 },
    result: 'ok',
  });
  process.exit(0);
};
process.stdin.resume();
process.stdin.once('data', () => setTimeout(run, 10));
process.stdin.once('end', run);
setTimeout(run, 150);
`;
}

describe('[T1] Zero-Pollution Sandbox, AgentDriver Core & Fake CLI Harness (F13-F15)', () => {
  const suiteCtl = createSuiteDaemon({ label: 't1-f13-f15' });

  before(async () => {
    await suiteCtl.start();
  });

  after(async () => {
    await suiteCtl.stop();
  });

  describe('[T1][F13] Zero-Pollution Sandbox Mounter & Auth Symlinking', () => {
    it('[T1][F13] F13-T1-01: creates <stateDir>/sessions/<sessionId> with mode 0700 and preserves git status --porcelain === ""', async () => {
      const { daemon, world } = suiteCtl;
      const repo = world.createGitRepo({ label: 'f13-mode' });
      const sessionId = 'sess-f13-mode';

      const { detail } = await startAndWaitForDriverRun(daemon, {
        adapterId: 'claude-code',
        sessionId,
        prompt: '[scenario:happy-chat] hello sandbox',
        cwd: repo.repoDir,
        trustMode: 'full_trust',
      });

      assert.equal(detail.status, 'completed');
      assertMode(path.join(daemon.stateDir, 'sessions'), 0o700, 'sandboxes root');
      assertMode(path.join(daemon.stateDir, 'sessions', sessionId), 0o700, 'session sandbox');
      repo.assertZeroGitPollution('F13-T1-01 target git repo');
    });

    it('[T1][F13] F13-T1-02: assembles persona systemPrompt and workspace/agent Markdown memories inside external sandbox without repo pollution', async () => {
      const { daemon, world } = suiteCtl;
      const repo = world.createGitRepo({ label: 'f13-prompts' });
      const sessionId = 'sess-f13-prompts';

      const wsMemPath = path.join(daemon.stateDir, 'memories/workspaces/ws-alpha.md');
      const agentMemPath = path.join(daemon.stateDir, 'memories/agents/agent-alpha.md');
      fs.mkdirSync(path.dirname(wsMemPath), { recursive: true, mode: 0o700 });
      fs.mkdirSync(path.dirname(agentMemPath), { recursive: true, mode: 0o700 });
      fs.writeFileSync(wsMemPath, '# Workspace Alpha\nWS_MEM_MARKER_901\n', { mode: 0o600 });
      fs.writeFileSync(agentMemPath, '# Agent Alpha\nAGENT_MEMO_MARKER_902\n', { mode: 0o600 });

      const { detail } = await startAndWaitForDriverRun(daemon, {
        adapterId: 'claude-code',
        sessionId,
        workspaceId: 'ws-alpha',
        systemPrompt: 'PERSONA_MARKER_900',
        prompt: '[scenario:happy-chat] assemble memories',
        cwd: repo.repoDir,
        trustMode: 'full_trust',
      });

      assert.equal(detail.status, 'completed');
      const sandboxRead = readAllSandboxRegularFiles(daemon.stateDir, sessionId);
      assert.equal(sandboxRead.exists, true);
      for (const f of sandboxRead.files) {
        assertNoGroupOrWorldBits(f.path, `sandbox prompt file ${f.relPath}`);
      }

      const procRow = detail.processRunId
        ? withOpenDb(daemon, (db) => getProcessRun(db, detail.processRunId))
        : null;
      const combinedMaterial = `${sandboxRead.combinedText}\n${procRow?.command_json || ''}`;
      assert.equal(
        combinedMaterial.includes('PERSONA_MARKER_900'),
        true,
        'Expected PERSONA_MARKER_900 in sandbox prompt artifacts or command_json',
      );
      assert.equal(
        combinedMaterial.includes('WS_MEM_MARKER_901'),
        true,
        'Expected WS_MEM_MARKER_901 workspace memory in sandbox prompt artifacts or command_json',
      );
      assert.equal(fs.existsSync(path.join(repo.repoDir, 'CLAUDE.md')), false);
      assert.equal(fs.existsSync(path.join(repo.repoDir, 'AGENTS.md')), false);
      repo.assertZeroGitPollution('F13-T1-02 prompt assembly must not touch repo');
    });

    it('[T1][F13] F13-T1-03: symlinks SKILL.md directories into <stateDir>/sessions/<sessionId> without touching target repository', async () => {
      const { daemon, world } = suiteCtl;
      const repo = world.createGitRepo({ label: 'f13-skills' });
      const sessionId = 'sess-f13-skills';
      const { skillDir, skillMdPath } = createSkillFixture(
        path.join(daemon.stateDir, 'skills'),
        'tdd-guide',
        '# TDD Skill\nAlways write failing test first.\n',
      );

      const { detail } = await startAndWaitForDriverRun(daemon, {
        adapterId: 'claude-code',
        sessionId,
        skillPaths: [skillDir],
        prompt: '[scenario:happy-chat] verify skill symlink',
        cwd: repo.repoDir,
        trustMode: 'full_trust',
      });

      assert.equal(detail.status, 'completed');
      const walked = walkSandboxEntries(daemon.stateDir, sessionId);
      const realSkillDir = fs.realpathSync(skillDir);
      const realSkillMd = fs.realpathSync(skillMdPath);
      const matchedLink = walked.symlinks.find(
        (s) =>
          s.exists &&
          (s.realPath === realSkillDir ||
            s.realPath === realSkillMd ||
            (s.realPath && s.realPath.startsWith(`${realSkillDir}${path.sep}`))),
      );
      assert.ok(
        matchedLink,
        `Expected symlink resolving to ${realSkillDir} inside sandbox; found: ${JSON.stringify(walked.symlinks)}`,
      );
      const exposedSkillMd =
        matchedLink.realPath === realSkillMd
          ? matchedLink.path
          : path.join(matchedLink.path, 'SKILL.md');
      assert.equal(fs.existsSync(exposedSkillMd), true, `Expected SKILL.md via ${exposedSkillMd}`);
      repo.assertZeroGitPollution('F13-T1-03 skill symlink must not touch repo');
    });

    it('[T1][F13] F13-T1-04: writes 0600 session-scoped MCP config carrying sessionMcpToken and never master daemon_token', async () => {
      const { daemon, world } = suiteCtl;
      const repo = world.createGitRepo({ label: 'f13-mcp-cfg' });
      const sessionId = 'sess-f13-mcp';
      const masterToken = daemon.readToken();

      const { detail } = await startAndWaitForDriverRun(daemon, {
        adapterId: 'claude-code',
        sessionId,
        trustMode: 'sandbox_smart',
        prompt: '[scenario:happy-chat] mcp config mode check',
        cwd: repo.repoDir,
      });

      assert.equal(detail.status, 'completed');
      const mcpCfg = findSandboxMcpConfig(daemon.stateDir, sessionId, { verifyMode: true });
      assertMode(mcpCfg.configPath, 0o600, 'F13-T1-04 sandbox MCP config');
      assert.equal(
        mcpCfg.mcpUrl.includes(`http://127.0.0.1:${daemon.port}/mcp`),
        true,
        `Expected loopback /mcp URL on port ${daemon.port}, got ${mcpCfg.mcpUrl}`,
      );
      assert.ok(mcpCfg.sessionMcpToken.length >= 16, 'Expected high-entropy sessionMcpToken');
      assert.notEqual(mcpCfg.sessionMcpToken, masterToken);
      assert.equal(
        mcpCfg.rawText.includes(masterToken),
        false,
        'MCP config leaked master daemon_token',
      );
      repo.assertZeroGitPollution('F13-T1-04 MCP config must stay outside repo');
    });

    it('[T1][F13] F13-T1-05: symlinks ~/.codex/auth.json and ~/.pi/agent/{auth,models}.json read-only from isolated HOME', async () => {
      await withPreparedDaemon(
        'f13-auth-symlinks',
        (world) => {
          world.seedCliAuth({
            codex: { access_token: 'fake-codex-jwt' },
            piAuth: { anthropic: { key: 'fake-pi-key' } },
            piModels: { models: ['anthropic/claude-sonnet-4'] },
          });
          return {};
        },
        async (daemon, world) => {
          const repo = world.createGitRepo({ label: 'f13-auth-repo' });
          const codexAuthSrc = path.join(world.fakeHome, '.codex/auth.json');
          const piAuthSrc = path.join(world.fakeHome, '.pi/agent/auth.json');
          const piModelsSrc = path.join(world.fakeHome, '.pi/agent/models.json');
          const codexHashBefore = sha256File(codexAuthSrc);
          const piAuthHashBefore = sha256File(piAuthSrc);
          const piModelsHashBefore = sha256File(piModelsSrc);

          const codexRun = await startAndWaitForDriverRun(daemon, {
            adapterId: 'codex',
            sessionId: 'sess-f13-codex',
            prompt: '[scenario:happy-chat] codex auth symlink',
            cwd: repo.repoDir,
            trustMode: 'full_trust',
          });
          assert.equal(codexRun.detail.status, 'completed');

          const piRun = await startAndWaitForDriverRun(daemon, {
            adapterId: 'pi',
            sessionId: 'sess-f13-pi',
            prompt: '[scenario:happy-chat] pi auth symlink',
            cwd: repo.repoDir,
            trustMode: 'full_trust',
          });
          assert.equal(piRun.detail.status, 'completed');

          const codexWalk = walkSandboxEntries(daemon.stateDir, 'sess-f13-codex');
          assertSandboxAuthMounted(codexWalk, codexAuthSrc, 'auth.json', 'codex auth.json');

          const piWalk = walkSandboxEntries(daemon.stateDir, 'sess-f13-pi');
          assertSandboxAuthMounted(piWalk, piAuthSrc, 'auth.json', 'pi auth.json');
          assertSandboxAuthMounted(piWalk, piModelsSrc, 'models.json', 'pi models.json');

          assertMode(codexAuthSrc, 0o600, 'host codex auth.json');
          assertMode(piAuthSrc, 0o600, 'host pi auth.json');
          assertMode(piModelsSrc, 0o600, 'host pi models.json');
          assert.equal(sha256File(codexAuthSrc), codexHashBefore);
          assert.equal(sha256File(piAuthSrc), piAuthHashBefore);
          assert.equal(sha256File(piModelsSrc), piModelsHashBefore);
          repo.assertZeroGitPollution('F13-T1-05 auth symlinking');
        },
      );
    });

    it('[T1][F13] F13-T1-06: forwards whitelisted provider/proxy env vars and isolates concurrent multi-agent sandboxes on same Git repo', async () => {
      let tracePath = '';
      await withPreparedDaemon(
        'f13-env-conc',
        (world) => {
          tracePath = path.join(world.rootDir, 'claude-trace.jsonl');
          const spyClaude = writeTeeWrapperStub(world, {
            name: 'spy-claude-f13',
            targetBin: FAKE_BINS.claude,
            tracePath,
          });
          return {
            binOverrides: { claude: spyClaude },
            env: {
              ANTHROPIC_API_KEY: 'sk-ant-e2e-whitelist',
              HTTPS_PROXY: 'http://127.0.0.1:8888',
            },
          };
        },
        async (daemon, world) => {
          const repo = world.createGitRepo({ label: 'f13-conc-repo' });
          const [run1, run2] = await Promise.all([
            startAndWaitForDriverRun(daemon, {
              adapterId: 'claude-code',
              sessionId: 'sess-conc-1',
              systemPrompt: 'CONC_PERSONA_ALPHA_111',
              prompt: '[scenario:happy-chat] worker alpha',
              cwd: repo.repoDir,
              trustMode: 'full_trust',
            }),
            startAndWaitForDriverRun(daemon, {
              adapterId: 'claude-code',
              sessionId: 'sess-conc-2',
              systemPrompt: 'CONC_PERSONA_BETA_222',
              prompt: '[scenario:happy-chat] worker beta',
              cwd: repo.repoDir,
              trustMode: 'full_trust',
            }),
          ]);

          assert.equal(run1.detail.status, 'completed');
          assert.equal(run2.detail.status, 'completed');

          const spawns = readTraceRecords(tracePath).filter(
            (r) => r.kind === 'spawn' && !r.argv.includes('--version'),
          );
          assert.ok(spawns.length >= 2, `Expected >= 2 run spawn traces, got ${spawns.length}`);
          for (const rec of spawns) {
            assert.equal(rec.env.ANTHROPIC_API_KEY, 'sk-ant-e2e-whitelist');
            assert.equal(rec.env.HTTPS_PROXY, 'http://127.0.0.1:8888');
          }

          const sb1 = readAllSandboxRegularFiles(daemon.stateDir, 'sess-conc-1');
          const sb2 = readAllSandboxRegularFiles(daemon.stateDir, 'sess-conc-2');
          assert.equal(sb1.combinedText.includes('CONC_PERSONA_BETA_222'), false);
          assert.equal(sb2.combinedText.includes('CONC_PERSONA_ALPHA_111'), false);
          assertSandboxPermissionHygiene(daemon.stateDir, 'sess-conc-1');
          assertSandboxPermissionHygiene(daemon.stateDir, 'sess-conc-2');
          repo.assertZeroGitPollution('F13-T1-06 concurrent same-repo runs');
        },
      );
    });
  });

  describe('[T1][F14] AgentDriver Core, Trust Guard & Permission Broker', () => {
    it('[T1][F14] F14-T1-01: categorizes Read, Edit, Bash, Grep, MCP, and custom tools into all 6 canonical ToolCategory values', async () => {
      await withPreparedDaemon(
        'f14-categories',
        (world) => {
          const stub = world.writeCliStub('claude-all-cats', buildMultiToolClaudeStub());
          return { binOverrides: { claude: stub } };
        },
        async (daemon, world) => {
          const repo = world.createGitRepo({ label: 'f14-cats' });
          const { detail } = await startAndWaitForDriverRun(daemon, {
            adapterId: 'claude-code',
            prompt: 'exercise all 6 tool categories',
            cwd: repo.repoDir,
            trustMode: 'full_trust',
          });

          assert.equal(detail.status, 'completed');
          const events = getCanonicalEventsFromDetail(detail);
          const startedByName = new Map();
          for (const ev of events) {
            if (ev.type === 'tool_call_started') {
              startedByName.set(ev.toolName, ev.category);
            }
          }

          assert.equal(startedByName.get('Read'), 'read');
          assert.equal(startedByName.get('Edit'), 'edit');
          assert.equal(startedByName.get('Bash'), 'bash');
          assert.equal(startedByName.get('Grep'), 'search');
          assert.equal(startedByName.get('mcp__custom__query'), 'mcp');
          assert.equal(startedByName.get('CustomVendorWidget'), 'other');

          validatePayloadsWithShared(
            events.map((ev, idx) => ({
              label: `F14-T1-01 event[${idx}] ${ev.type}`,
              schemaNames: ['CanonicalAgentEvent'],
              value: ev,
            })),
          );
        },
      );
    });

    it('[T1][F14] F14-T1-02: enforces 3-tier trust modes (full_trust auto-pass, default sandbox_smart in-scope pass, strict prompt gate)', async () => {
      const { daemon, world } = suiteCtl;
      const repo = world.createGitRepo({ label: 'f14-trust-tiers' });

      const fullRun = await startAndWaitForDriverRun(daemon, {
        adapterId: 'claude-code',
        prompt: '[scenario:happy-tools] full trust',
        cwd: repo.repoDir,
        trustMode: 'full_trust',
      });
      assert.equal(fullRun.detail.status, 'completed');
      assert.equal(
        getCanonicalEventsFromDetail(fullRun.detail).filter(
          (e) => e.type === 'permission_requested',
        ).length,
        0,
      );

      const smartRun = await startAndWaitForDriverRun(daemon, {
        adapterId: 'claude-code',
        prompt: '[scenario:happy-tools] default sandbox_smart',
        cwd: repo.repoDir,
        allowPaths: ['allowed'],
      });
      assert.equal(smartRun.detail.status, 'completed');
      assert.equal(
        getCanonicalEventsFromDetail(smartRun.detail).filter(
          (e) => e.type === 'permission_requested',
        ).length,
        0,
      );

      const strictStart = await startDriverRunChecked(daemon, {
        adapterId: 'claude-code',
        prompt: '[scenario:permission-hang] strict gate',
        cwd: repo.repoDir,
        trustMode: 'strict',
        allowPaths: ['allowed'],
      });
      const { request } = await waitForPendingPermission(daemon, { runId: strictStart.runId });
      assert.equal(request.status, 'pending');
      const resolveRes = await daemon.http.resolvePermission(request.requestId, {
        decision: 'allow_once',
      });
      assert.equal(resolveRes.status, 200);
      assert.equal(resolveRes.json.status, 'approved');

      const strictDetail = await waitForRunTerminal(daemon, strictStart.runId);
      assert.equal(strictDetail.status, 'completed');
      assert.ok(
        getCanonicalEventsFromDetail(strictDetail).some((e) => e.type === 'permission_requested'),
      );
    });

    it('[T1][F14] F14-T1-03: brokers interactive allow_once approval end-to-end across /mcp, GET /api/permissions, /ws, and POST resolve', async () => {
      const { daemon, world } = suiteCtl;
      const repo = world.createGitRepo({ label: 'f14-broker-e2e' });
      const seqBefore = await daemon.latestSeqId();
      const { ws } = await connectBrowserWs(daemon, { afterSeq: seqBefore });

      try {
        const { runId } = await startDriverRunChecked(daemon, {
          adapterId: 'claude-code',
          prompt: '[scenario:permission-hang] broker e2e',
          cwd: repo.repoDir,
          trustMode: 'strict',
          allowPaths: ['allowed'],
        });

        const reqFrame = await ws.waitForFrame((f) => {
          if (f?.type !== 'event') return false;
          const ex = extractCanonicalEvent(f.event);
          return ex?.runId === runId && ex?.canonicalType === 'permission_requested';
        }, 10_000);
        const reqEvent = extractCanonicalEvent(reqFrame.json.event).event;
        assert.ok(reqEvent.requestId);

        const { request } = await waitForPendingPermission(daemon, { runId });
        assert.equal(request.requestId, reqEvent.requestId);
        assert.equal(request.status, 'pending');
        assert.equal(request.decision, null);
        assert.equal(typeof request.toolName, 'string');
        assert.equal(typeof request.category, 'string');

        const resolveRes = await daemon.http.resolvePermission(request.requestId, {
          decision: 'allow_once',
          reason: 'reviewed ok',
        });
        assert.equal(resolveRes.status, 200);
        assert.equal(resolveRes.json.requestId, request.requestId);
        assert.equal(resolveRes.json.decision, 'allow_once');
        assert.equal(resolveRes.json.status, 'approved');

        const resolvedFrame = await ws.waitForFrame((f) => {
          if (f?.type !== 'event') return false;
          const ex = extractCanonicalEvent(f.event);
          return ex?.runId === runId && ex?.canonicalType === 'permission_resolved';
        }, 8_000);
        assert.equal(extractCanonicalEvent(resolvedFrame.json.event).event.decision, 'allow_once');

        const detail = await waitForRunTerminal(daemon, runId);
        assert.equal(detail.status, 'completed');

        const dbRow = withOpenDb(daemon, (db) =>
          db
            .prepare('SELECT status, decision, resolved_at FROM permission_requests WHERE id = ?')
            .get(request.requestId),
        );
        assert.ok(dbRow, 'Expected persisted row in SQLite permission_requests');
        assert.equal(dbRow.status, 'approved');
        assert.equal(dbRow.decision, 'allow_once');
        assert.ok(dbRow.resolved_at, 'Expected non-null resolved_at in SQLite');
      } finally {
        await ws.close(1000, 'done');
      }
    });

    it('[T1][F14] F14-T1-04: caches allow_session decision in PermissionBroker so subsequent matching tool calls in same session auto-approve', async () => {
      await withPreparedDaemon(
        'f14-allow-session',
        (world) => {
          const stub = world.writeCliStub('claude-double-approve', buildDoubleApproveClaudeStub());
          return { binOverrides: { claude: stub } };
        },
        async (daemon, world) => {
          const repo = world.createGitRepo({ label: 'f14-allow-sess-repo' });
          const sessionId = 'sess-allow-session';
          const { runId } = await startDriverRunChecked(daemon, {
            adapterId: 'claude-code',
            sessionId,
            prompt: 'invoke approve_tool twice sequentially',
            cwd: repo.repoDir,
            trustMode: 'strict',
            allowPaths: ['allowed'],
          });

          const { request } = await waitForPendingPermission(daemon, { runId });
          assert.equal(request.sessionId, sessionId);

          const resResolve = await daemon.http.resolvePermission(request.requestId, {
            decision: 'allow_session',
            reason: 'trust Edit for rest of session',
          });
          assert.equal(resResolve.status, 200);
          assert.equal(resResolve.json.decision, 'allow_session');

          // Second approve_tool call must auto-approve without blocking on another pending permission
          const detail = await waitForRunTerminal(daemon, runId, { timeoutMs: 10_000 });
          assert.equal(detail.status, 'completed');

          const pendingAfter = await daemon.http.listPermissions({ status: 'pending', sessionId });
          assert.equal(pendingAfter.status, 200);
          assert.equal(pendingAfter.json.requests.length, 0);

          const allPerms = await daemon.http.listPermissions({ sessionId });
          assert.equal(allPerms.status, 200);
          assert.equal(
            allPerms.json.requests.length,
            1,
            'Expected only 1 interactive prompt; second call auto-approved',
          );

          const assistantText = collectTextDeltas(getCanonicalEventsFromDetail(detail)).trim();
          assert.ok(
            assistantText.length > 0,
            'Expected assistant text summarizing both approve_tool responses',
          );
          const summary = JSON.parse(assistantText);
          assert.equal(
            summary.firstStatus,
            200,
            `First approve_tool HTTP status must be 200: ${assistantText}`,
          );
          assert.equal(
            summary.secondStatus,
            200,
            `Second approve_tool HTTP status must be 200: ${assistantText}`,
          );
          assert.notEqual(
            summary.first?.isError,
            true,
            `First approve_tool must not return isError: ${assistantText}`,
          );
          assert.notEqual(
            summary.second?.isError,
            true,
            `Second approve_tool must not return isError: ${assistantText}`,
          );
          assert.equal(
            hasMcpToolBehavior(summary.first, 'allow'),
            true,
            `Expected first approve_tool call to return behavior=allow: ${assistantText}`,
          );
          assert.equal(
            hasMcpToolBehavior(summary.second, 'allow'),
            true,
            `Expected second approve_tool call to return behavior=allow: ${assistantText}`,
          );
        },
      );
    });

    it('[T1][F14] F14-T1-05: supports readOnly: true and repo-less / L1 toolless mode (workspaceBound: false & --no-workspace)', async () => {
      const { daemon, world } = suiteCtl;
      const repo = world.createGitRepo({ label: 'f14-readonly-l1' });

      const roRun = await startAndWaitForDriverRun(daemon, {
        adapterId: 'claude-code',
        prompt: '[scenario:happy-chat] inspect readonly',
        cwd: repo.repoDir,
        readOnly: true,
      });
      assert.equal(roRun.detail.status, 'completed');

      const l1Run = await startAndWaitForDriverRun(daemon, {
        adapterId: 'claude-code',
        prompt: '[scenario:happy-chat] {"nextSpeakerIds":["a"]}',
        workspaceBound: false,
        disableAllTools: true,
      });
      assert.equal(l1Run.detail.status, 'completed');
      assert.ok(l1Run.detail.processRunId);

      const procRow = withOpenDb(daemon, (db) => getProcessRun(db, l1Run.detail.processRunId));
      assert.ok(procRow);
      assert.notEqual(
        procRow.cwd,
        repo.repoDir,
        'Repo-less L1 run must not execute in target repo cwd',
      );
      assert.equal(
        procRow.cwd.startsWith(path.join(daemon.stateDir, 'sessions')),
        true,
        `Expected isolated sandbox cwd for L1 run, got ${procRow.cwd}`,
      );
      const argv = JSON.parse(procRow.command_json);
      assert.equal(
        argv.includes('--tools') ||
          argv.includes('--disallowedTools') ||
          argv.includes('--no-tools'),
        true,
        `Expected toolless restriction flags in L1 argv: ${JSON.stringify(argv)}`,
      );

      const cliRes = await daemon.runCli([
        'run',
        '--adapter',
        'claude-code',
        '--prompt',
        '[scenario:happy-chat] route',
        '--no-workspace',
        '--wait',
        '--json',
      ]);
      assertCleanCliResult(cliRes, { expectedExit: 0 });
      assert.equal(cliRes.json?.status, 'completed');
      repo.assertZeroGitPollution('F14-T1-05 readOnly & repo-less runs');
    });

    it('[T1][F14] F14-T1-06: passes post-run Git diff allow_paths verification when all modified and created files stay within allowPaths', async () => {
      await withPreparedDaemon(
        'f14-allow-paths-pass',
        (world) => {
          const stub = world.writeCliStub('claude-inscope', buildInScopeEditClaudeStub());
          return { binOverrides: { claude: stub } };
        },
        async (daemon, world) => {
          const repo = world.createGitRepo({ label: 'f14-allow-pass' });
          const { detail } = await startAndWaitForDriverRun(daemon, {
            adapterId: 'claude-code',
            prompt: 'edit inside allowed/',
            cwd: repo.repoDir,
            allowPaths: ['allowed/'],
            trustMode: 'full_trust',
          });

          assert.equal(detail.status, 'completed');
          assert.equal(detail.error, null);
          assert.deepEqual(repo.diffNameOnlyFromBaseline(), [
            'allowed/a.txt',
            'allowed/new-feature.ts',
          ]);
        },
      );
    });
  });

  describe('[T1][F15] Scriptable Fake CLI Simulation Harness', () => {
    it('[T1][F15] F15-T1-01: provides executable fake-{claude,codex,opencode,pi} stubs supporting --version and fake-pi --list-models', async () => {
      const world = createTestWorld({ label: 'f15-bins' });
      try {
        for (const [name, binPath] of Object.entries(FAKE_BINS)) {
          assert.equal(fs.existsSync(binPath), true, `Missing fake CLI binary: ${binPath}`);
          if (process.platform !== 'win32') {
            const st = fs.statSync(binPath);
            assert.notEqual(st.mode & 0o111, 0, `${name} fake CLI must be executable: ${binPath}`);
          }

          const ver = await spawnStandaloneFakeCli(binPath, ['--version'], {
            tracker: world.tracker,
          });
          assert.equal(ver.exitCode, 0, `${name} --version failed: ${ver.stderr}`);
          assert.ok(ver.stdout.trim().length > 0, `${name} --version stdout must be non-empty`);
          assert.equal(ver.stderr, '', `${name} --version stderr must be empty`);
        }

        const models = await spawnStandaloneFakeCli(FAKE_BINS.pi, ['--list-models'], {
          tracker: world.tracker,
        });
        assert.equal(models.exitCode, 0, `fake-pi --list-models failed: ${models.stderr}`);
        assert.ok(
          models.lines.some((line) => /[a-z0-9_-]+\/[a-z0-9._-]+/i.test(line)),
          `Expected >= 1 provider/model line from fake-pi --list-models, got:\n${models.stdout}`,
        );
      } finally {
        await world.cleanup();
      }
    });

    it('[T1][F15] F15-T1-02: speaks standalone primary and fallback wire protocols across all 4 fake CLI executables', async () => {
      const world = createTestWorld({ label: 'f15-protocols' });
      try {
        // 1. fake-claude stream-json
        const claudeInput =
          JSON.stringify({
            type: 'user',
            message: {
              role: 'user',
              content: [{ type: 'text', text: '[scenario:happy-chat] hi' }],
            },
          }) + '\n';
        const claudeRes = await spawnStandaloneFakeCli(
          FAKE_BINS.claude,
          ['-p', '--input-format', 'stream-json', '--output-format', 'stream-json', '--verbose'],
          { input: claudeInput, tracker: world.tracker },
        );
        assert.equal(claudeRes.exitCode, 0, `fake-claude failed: ${claudeRes.stderr}`);
        assert.ok(claudeRes.jsonLines.some((m) => m.type === 'system' && m.session_id));
        assert.ok(claudeRes.jsonLines.some((m) => m.type === 'result' && m.is_error === false));

        // 2a. fake-codex app-server (JSON-RPC)
        const codexRpc = spawnFakeCliProcess(FAKE_BINS.codex, ['app-server'], {
          stdio: ['pipe', 'pipe', 'pipe'],
          env: {
            ...process.env,
            HOME: world.fakeHome,
            FAKE_CLI_STATE_DIR: path.join(world.rootDir, 'fake-cli-state'),
            ...(process.platform === 'win32' ? { USERPROFILE: world.fakeHome } : {}),
          },
        });
        world.tracker.trackProcess(codexRpc, { label: 'standalone-fake-codex-rpc' });
        const codexRpcMsgs = [];
        let codexBuf = '';
        codexRpc.stdout.on('data', (chunk) => {
          codexBuf += chunk.toString('utf8');
          let idx;
          while ((idx = codexBuf.indexOf('\n')) >= 0) {
            const line = codexBuf.slice(0, idx).trim();
            codexBuf = codexBuf.slice(idx + 1);
            try {
              codexRpcMsgs.push(JSON.parse(line));
            } catch {}
          }
        });
        const sendRpc = (obj) => codexRpc.stdin.write(JSON.stringify(obj) + '\n');
        try {
          sendRpc({
            jsonrpc: '2.0',
            id: 1,
            method: 'initialize',
            params: { clientInfo: { name: 'e2e', version: '1.0' } },
          });
          await eventually(() => codexRpcMsgs.some((m) => m.id === 1 && m.result), {
            timeoutMs: 5000,
            message: 'fake-codex app-server initialize response missing',
          });
          sendRpc({ jsonrpc: '2.0', method: 'initialized', params: {} });
          sendRpc({
            jsonrpc: '2.0',
            id: 2,
            method: 'thread/start',
            params: { cwd: world.rootDir },
          });
          const threadResp = await eventually(
            () => codexRpcMsgs.find((m) => m.id === 2 && m.result),
            { timeoutMs: 5000, message: 'fake-codex thread/start response missing' },
          );
          const threadId = threadResp.result?.thread?.id || threadResp.result?.threadId;
          assert.ok(typeof threadId === 'string' && threadId.length > 0);
          sendRpc({
            jsonrpc: '2.0',
            id: 3,
            method: 'turn/start',
            params: { threadId, input: [{ type: 'text', text: '[scenario:happy-chat] hi' }] },
          });
          await eventually(() => codexRpcMsgs.some((m) => m.method === 'turn/completed'), {
            timeoutMs: 6000,
            message: 'fake-codex turn/completed notification missing',
          });
        } finally {
          await world.tracker.killProcessTree(codexRpc.pid, { graceMs: 200 });
        }

        // 2b. fake-codex exec --json fallback
        const codexExec = await spawnStandaloneFakeCli(
          FAKE_BINS.codex,
          ['exec', '--json', '[scenario:happy-chat] fallback'],
          { tracker: world.tracker },
        );
        assert.equal(codexExec.exitCode, 0, `fake-codex exec failed: ${codexExec.stderr}`);
        assert.ok(codexExec.jsonLines.some((m) => m.type === 'thread.started' && m.thread_id));

        // 3a. fake-opencode serve + SSE /event
        const ocPassword = 'fake-oc-serve-secret';
        const ocServe = spawnFakeCliProcess(
          FAKE_BINS.opencode,
          ['serve', '--hostname', '127.0.0.1', '--port', '0'],
          {
            stdio: ['ignore', 'pipe', 'pipe'],
            env: {
              ...process.env,
              HOME: world.fakeHome,
              FAKE_CLI_STATE_DIR: path.join(world.rootDir, 'fake-cli-state'),
              ...(process.platform === 'win32' ? { USERPROFILE: world.fakeHome } : {}),
              OPENCODE_SERVER_PASSWORD: ocPassword,
            },
          },
        );
        world.tracker.trackProcess(ocServe, { label: 'standalone-fake-opencode-serve' });
        let ocOut = '';
        ocServe.stdout.on('data', (c) => {
          ocOut += c.toString('utf8');
        });
        ocServe.stderr.on('data', (c) => {
          ocOut += c.toString('utf8');
        });
        try {
          const ocPort = await eventually(
            () => {
              const m = /127\.0\.0\.1:(\d+)/.exec(ocOut);
              return m ? Number(m[1]) : 0;
            },
            {
              timeoutMs: 5000,
              message: `fake-opencode serve did not print loopback port: ${ocOut}`,
            },
          );
          const basicAuth = 'Basic ' + Buffer.from(`opencode:${ocPassword}`).toString('base64');
          const sse = await openSseStream({
            connectHost: '127.0.0.1',
            connectPort: ocPort,
            path: '/event',
            authorizationHeader: basicAuth,
            tracker: world.tracker,
          });
          assert.equal(
            sse.ok,
            true,
            `Expected SSE 200 from fake-opencode serve /event, got ${sse.status}`,
          );
          const sessRes = await rawHttpRequest({
            connectHost: '127.0.0.1',
            connectPort: ocPort,
            method: 'POST',
            path: '/session',
            authorizationHeader: basicAuth,
            body: {},
            tracker: world.tracker,
          });
          assert.equal(
            [200, 201].includes(sessRes.status),
            true,
            `POST /session failed: ${sessRes.status} ${sessRes.text}`,
          );
          assert.ok(sessRes.json?.id || sessRes.json?.sessionId);
          sse.close();
        } finally {
          await world.tracker.killProcessTree(ocServe.pid, { graceMs: 200 });
        }

        // 3b. fake-opencode run --format json fallback
        const ocRun = await spawnStandaloneFakeCli(
          FAKE_BINS.opencode,
          ['run', '--format', 'json', '[scenario:happy-chat] fallback'],
          { tracker: world.tracker },
        );
        assert.equal(ocRun.exitCode, 0, `fake-opencode run failed: ${ocRun.stderr}`);
        assert.ok(ocRun.jsonLines.some((m) => m.sessionID || m.sessionId));

        // 4. fake-pi --mode json --session
        const piSessPath = path.join(world.rootDir, 'pi-standalone.jsonl');
        const piRes = await spawnStandaloneFakeCli(
          FAKE_BINS.pi,
          ['--mode', 'json', '--session', piSessPath, '[scenario:happy-chat] hello pi'],
          { tracker: world.tracker },
        );
        assert.equal(piRes.exitCode, 0, `fake-pi failed: ${piRes.stderr}`);
        assert.ok(piRes.jsonLines.some((m) => m.type === 'session' && m.id));
        assert.ok(piRes.jsonLines.some((m) => m.type === 'agent_end'));
        assert.equal(
          fs.existsSync(piSessPath),
          true,
          'Expected fake-pi to persist --session JSONL file',
        );
      } finally {
        await world.cleanup();
      }
    });

    it('[T1][F15] F15-T1-03: executes [scenario:happy-chat] and [scenario:happy-tools] deterministically standalone and via Daemon', async () => {
      const { daemon, world } = suiteCtl;
      const repo = world.createGitRepo({ label: 'f15-happy' });

      const standaloneChat = await spawnStandaloneFakeCli(
        FAKE_BINS.claude,
        ['-p', '--input-format', 'stream-json', '--output-format', 'stream-json', '--verbose'],
        {
          input:
            JSON.stringify({
              type: 'user',
              message: {
                role: 'user',
                content: [{ type: 'text', text: '[scenario:happy-chat] standalone' }],
              },
            }) + '\n',
          tracker: world.tracker,
        },
      );
      assert.equal(standaloneChat.exitCode, 0);
      assert.ok(standaloneChat.jsonLines.some((m) => m.type === 'result' && !m.is_error));

      const chatRun = await startAndWaitForDriverRun(daemon, {
        adapterId: 'claude-code',
        prompt: '[scenario:happy-chat] daemon chat',
        cwd: repo.repoDir,
        trustMode: 'full_trust',
      });
      assert.equal(chatRun.detail.status, 'completed');
      const chatTypes = getCanonicalEventsFromDetail(chatRun.detail).map((e) => e.type);
      assert.ok(chatTypes.includes('thinking_delta'));
      assert.ok(chatTypes.includes('text_delta'));
      assert.ok(chatTypes.includes('usage_updated'));
      assert.ok(chatTypes.includes('turn_completed'));

      const toolsRun = await startAndWaitForDriverRun(daemon, {
        adapterId: 'claude-code',
        prompt: '[scenario:happy-tools] daemon tools',
        cwd: repo.repoDir,
        trustMode: 'full_trust',
      });
      assert.equal(toolsRun.detail.status, 'completed');
      const toolEvents = getCanonicalEventsFromDetail(toolsRun.detail).filter(
        (e) => e.type === 'tool_call_started' || e.type === 'tool_call_finished',
      );
      assert.ok(toolEvents.length >= 2);
      for (const ev of toolEvents) {
        assertRawLogPointerSlice(ev.rawPointer, `F15-T1-03 ${ev.type}`);
      }
    });

    it('[T1][F15] F15-T1-04: persists multi-turn context across [scenario:resume-memory] standalone and via Daemon', async () => {
      const { daemon, world } = suiteCtl;
      const repo = world.createGitRepo({ label: 'f15-resume' });

      // Standalone fake-pi --session persistence check
      const piSessFile = path.join(world.rootDir, 'f15-resume-pi.jsonl');
      const piT1 = await spawnStandaloneFakeCli(
        FAKE_BINS.pi,
        ['--mode', 'json', '--session', piSessFile, '[scenario:resume-memory] REMEMBER_TOKEN_7749'],
        { tracker: world.tracker },
      );
      assert.equal(piT1.exitCode, 0);
      const piT2 = await spawnStandaloneFakeCli(
        FAKE_BINS.pi,
        ['--mode', 'json', '--session', piSessFile, '[scenario:resume-memory] recall'],
        { tracker: world.tracker },
      );
      assert.equal(piT2.exitCode, 0);
      assert.equal(
        piT2.stdout.includes('REMEMBER_TOKEN_7749'),
        true,
        `Expected standalone fake-pi Turn 2 to recall REMEMBER_TOKEN_7749:\n${piT2.stdout}`,
      );

      // End-to-end Daemon multi-turn resume check
      const sessionId = 'sess-f15-resume-mem';
      const turn1 = await startAndWaitForDriverRun(daemon, {
        adapterId: 'claude-code',
        sessionId,
        prompt: '[scenario:resume-memory] REMEMBER_TOKEN_7749',
        cwd: repo.repoDir,
        trustMode: 'full_trust',
      });
      assert.equal(turn1.detail.status, 'completed');
      assert.ok(turn1.detail.nativeSessionId);

      const turn2 = await startAndWaitForDriverRun(daemon, {
        adapterId: 'claude-code',
        sessionId,
        resumeNativeSessionId: turn1.detail.nativeSessionId,
        prompt: '[scenario:resume-memory] recall',
        cwd: repo.repoDir,
        trustMode: 'full_trust',
      });
      assert.equal(turn2.detail.status, 'completed');
      assert.equal(turn2.detail.nativeSessionId, turn1.detail.nativeSessionId);
      const recalledText = collectTextDeltas(getCanonicalEventsFromDetail(turn2.detail));
      assert.equal(
        recalledText.includes('REMEMBER_TOKEN_7749'),
        true,
        `Expected Turn 2 text_delta to recall REMEMBER_TOKEN_7749, got: ${recalledText}`,
      );
    });

    it('[T1][F15] F15-T1-05: drives interactive suspension and resumption deterministically under [scenario:permission-hang]', async () => {
      const { daemon, world } = suiteCtl;
      const repo = world.createGitRepo({ label: 'f15-perm-hang' });

      // Standalone verification: spin up tiny loopback mock /mcp server and prove fake-claude blocks until resolved
      let releaseApproval = null;
      let approveCalled = false;
      const mockMcp = http.createServer((req, res) => {
        const chunks = [];
        req.on('data', (c) => chunks.push(c));
        req.on('end', () => {
          const rawBody = Buffer.concat(chunks).toString('utf8').trim();
          if (!rawBody) {
            res.writeHead(req.method === 'DELETE' ? 200 : 202);
            res.end();
            return;
          }
          let msg;
          try {
            msg = JSON.parse(rawBody);
          } catch {
            res.writeHead(400, { 'Content-Type': 'application/json' });
            res.end(
              JSON.stringify({
                jsonrpc: '2.0',
                id: null,
                error: { code: -32700, message: 'Parse error' },
              }),
            );
            return;
          }
          if (msg.method === 'initialize') {
            res.writeHead(200, { 'Content-Type': 'application/json' });
            res.end(
              JSON.stringify({
                jsonrpc: '2.0',
                id: msg.id,
                result: { protocolVersion: '2025-03-26', capabilities: { tools: {} } },
              }),
            );
            return;
          }
          if (msg.method === 'notifications/initialized') {
            res.writeHead(202);
            res.end();
            return;
          }
          if (msg.method === 'tools/call') {
            approveCalled = true;
            releaseApproval = () => {
              res.writeHead(200, { 'Content-Type': 'application/json' });
              res.end(
                JSON.stringify({
                  jsonrpc: '2.0',
                  id: msg.id,
                  result: {
                    content: [
                      {
                        type: 'text',
                        text: JSON.stringify({ behavior: 'allow', decision: 'allow_once' }),
                      },
                    ],
                    structuredContent: { behavior: 'allow', decision: 'allow_once' },
                  },
                }),
              );
            };
            return;
          }
          res.writeHead(200, { 'Content-Type': 'application/json' });
          res.end(JSON.stringify({ jsonrpc: '2.0', id: msg.id ?? null, result: {} }));
        });
      });

      await new Promise((r) => mockMcp.listen(0, '127.0.0.1', r));
      const mockPort = mockMcp.address().port;
      const mockMcpCfg = path.join(world.rootDir, 'standalone-mcp.json');
      fs.writeFileSync(
        mockMcpCfg,
        JSON.stringify({
          mcpServers: {
            delegate: {
              url: `http://127.0.0.1:${mockPort}/mcp`,
              headers: { Authorization: 'Bearer standalone-mock-token' },
            },
          },
        }),
        { mode: 0o600 },
      );

      let standaloneChildExited = false;
      const standaloneChild = spawnFakeCliProcess(
        FAKE_BINS.claude,
        [
          '-p',
          '--input-format',
          'stream-json',
          '--output-format',
          'stream-json',
          '--verbose',
          '--mcp-config',
          mockMcpCfg,
          '--strict-mcp-config',
          '--permission-prompt-tool',
          'mcp__delegate__approve_tool',
        ],
        {
          stdio: ['pipe', 'pipe', 'pipe'],
          cwd: repo.repoDir,
          env: {
            ...process.env,
            FAKE_CLI_STATE_DIR: path.join(world.rootDir, 'fake-cli-state'),
          },
        },
      );
      world.tracker.trackProcess(standaloneChild, { label: 'standalone-f15-perm' });
      const standaloneExit = new Promise((resolve) => {
        standaloneChild.on('close', (code) => {
          standaloneChildExited = true;
          resolve(code);
        });
      });

      try {
        standaloneChild.stdin.write(
          JSON.stringify({
            type: 'user',
            message: {
              role: 'user',
              content: [{ type: 'text', text: '[scenario:permission-hang] wait for mcp' }],
            },
          }) + '\n',
        );
        standaloneChild.stdin.end();

        await eventually(() => approveCalled && releaseApproval !== null, {
          timeoutMs: 6000,
          message: 'Standalone fake-claude did not call /mcp approve_tool',
        });
        await sleep(150);
        assert.equal(
          standaloneChildExited,
          false,
          'fake-claude must stay suspended until /mcp responds',
        );
        releaseApproval();
        const code = await standaloneExit;
        assert.equal(code, 0, 'Standalone fake-claude should exit 0 once approved');
      } finally {
        await new Promise((r) => mockMcp.close(r));
        await world.tracker.killProcessTree(standaloneChild.pid, { graceMs: 150 });
      }

      // End-to-end via Daemon
      const started = await startDriverRunChecked(daemon, {
        adapterId: 'claude-code',
        prompt: '[scenario:permission-hang] daemon perm hang',
        cwd: repo.repoDir,
        trustMode: 'strict',
        allowPaths: ['allowed'],
      });
      const { request } = await waitForPendingPermission(daemon, { runId: started.runId });
      const resolved = await daemon.http.resolvePermission(request.requestId, {
        decision: 'allow_once',
      });
      assert.equal(resolved.status, 200);
      const detail = await waitForRunTerminal(daemon, started.runId);
      assert.equal(detail.status, 'completed');
    });

    it('[T1][F15] F15-T1-06: honors FAKE_CLI_SCENARIO and FAKE_CLI_SCENARIO_FILE deterministic control without prompt markers', async () => {
      const world = createTestWorld({ label: 'f15-env-scenario' });
      try {
        const standalone = await spawnStandaloneFakeCli(
          FAKE_BINS.claude,
          ['-p', '--input-format', 'stream-json', '--output-format', 'stream-json', '--verbose'],
          {
            env: { FAKE_CLI_SCENARIO: 'happy-tools' },
            input:
              JSON.stringify({
                type: 'user',
                message: {
                  role: 'user',
                  content: [{ type: 'text', text: 'plain user prompt without markers' }],
                },
              }) + '\n',
            tracker: world.tracker,
          },
        );
        assert.equal(standalone.exitCode, 0);
        assert.ok(
          standalone.jsonLines.some(
            (m) =>
              m.type === 'assistant' &&
              Array.isArray(m.message?.content) &&
              m.message.content.some((b) => b.type === 'tool_use'),
          ),
          'Expected standalone FAKE_CLI_SCENARIO=happy-tools to emit tool_use without prompt marker',
        );
      } finally {
        await world.cleanup();
      }

      await withPreparedDaemon(
        'f15-scenario-file',
        (w) => {
          const scenarioFile = w.writeScenario({ scenario: 'happy-tools' }, 'f15-tools.json');
          return { env: { FAKE_CLI_SCENARIO_FILE: scenarioFile } };
        },
        async (daemon, w) => {
          const repo = w.createGitRepo({ label: 'f15-file-repo' });
          const { detail } = await startAndWaitForDriverRun(daemon, {
            adapterId: 'claude-code',
            prompt: 'plain prompt via scenario file only',
            cwd: repo.repoDir,
            trustMode: 'full_trust',
          });
          assert.equal(detail.status, 'completed');
          const events = getCanonicalEventsFromDetail(detail);
          assert.ok(events.some((e) => e.type === 'tool_call_started'));
          assert.ok(events.some((e) => e.type === 'tool_call_finished'));
          assert.ok(events.some((e) => e.type === 'turn_completed'));
        },
      );
    });
  });
});
