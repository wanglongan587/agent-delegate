#!/usr/bin/env node
/**
 * Real-CLI End-to-End Smoke Verification Suite for Agent Delegate.
 *
 * Pure Node ESM, zero external dependencies. Boots an isolated temporary daemon
 * stateDir (gracefully shut down and cleaned up on exit unless --keep-state is set)
 * and verifies all 5 real-CLI closed-loop checks for each ready adapter:
 *   1. Doctor probe (version, auth, availableModels, readyAdapterCount / totalAdapterCount)
 *   2. Single-turn streaming chat + thinking_delta event collection
 *   3. Consecutive 2-turn same-sessionId persistent process reuse (process_runs PID + disposeSession)
 *   4. sandbox_smart permission hang & allow (or SKIP by capability for non-interactive adapters)
 *   5. Planner MCP loop & Git Worktree landing / diff / merge (or SKIP by capability if no MCP)
 *
 * Usage:
 *   node scripts/real-cli-smoke.mjs
 *   node scripts/real-cli-smoke.mjs --adapter claude-code --adapter codex
 *   node scripts/real-cli-smoke.mjs --self-test
 *   node scripts/real-cli-smoke.mjs --self-test --json
 *   node scripts/real-cli-smoke.mjs --keep-state
 */

import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
const REPO_ROOT = path.resolve(__dirname, '..');
const DAEMON_DIST_INDEX = path.join(REPO_ROOT, 'packages/daemon/dist/index.js');
const TEST_HARNESS_DIR = path.join(REPO_ROOT, 'packages/test-kit/fake-bins');

const ALL_ADAPTERS = Object.freeze(['claude-code', 'codex', 'opencode', 'pi', 'antigravity']);
const VALID_ADAPTER_SET = new Set(ALL_ADAPTERS);

const ADAPTER_HINTS = Object.freeze({
  'claude-code': {
    install: 'npm i -g @anthropic-ai/claude-code',
    auth: 'claude login  (or export ANTHROPIC_API_KEY=...)',
  },
  codex: {
    install: 'npm i -g @openai/codex',
    auth: 'codex login  (or export OPENAI_API_KEY=...)',
  },
  opencode: {
    install: 'curl -fsSL https://opencode.ai/install | bash',
    auth: 'opencode auth login  (or export ANTHROPIC_API_KEY / OPENAI_API_KEY)',
  },
  pi: {
    install:
      'npm i -g @earendil-works/pi-coding-agent  (certified reference: 1.9.1; @mariozechner/pi-coding-agent 0.73.1 is uncertified for RPC approval)',
    auth: 'isolated fake provider in PI_CODING_AGENT_DIR with PI_OFFLINE=1 (default in smoke) or pi /login',
  },
  antigravity: {
    install: 'Install Google Antigravity CLI (agy) into ~/.gemini/bin or PATH',
    auth: 'agy login  (or configure ~/.gemini/antigravity-cli/settings.json modelProvider=gemini + GEMINI_API_KEY)',
  },
});

const CHECK_NAMES = Object.freeze([
  '1.doctor',
  '2.stream_thinking',
  '3.persistent_pool',
  '4.sandbox_permission',
  '5.planner_worktree',
]);

function printUsage(stream = process.stdout) {
  stream.write(
    [
      'Agent Delegate Real-CLI Smoke Suite',
      '',
      'Usage:',
      '  node scripts/real-cli-smoke.mjs [options]',
      '',
      'Options:',
      '  --adapter <id>      Adapter to test: claude-code | codex | opencode | pi | antigravity',
      '                      (repeatable or comma-separated; defaults to all 5)',
      '  --self-test         Run against built-in packages/test-kit/fake-bins/fake-* stubs',
      '  --json              Output machine-readable JSON report to stdout',
      '  --keep-state        Preserve temporary stateDir, repos, and logs after exit',
      '  --timeout-ms <ms>   Per-check timeout in milliseconds (default: 120000 real / 35000 self-test)',
      '  -h, --help          Show this help message',
      '',
    ].join('\n'),
  );
}

function parseArgs(argv) {
  const adapters = [];
  let json = false;
  let keepState = false;
  let selfTest = false;
  let help = false;
  let timeoutMs = null;

  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i];
    if (arg === '-h' || arg === '--help') {
      help = true;
    } else if (arg === '--json') {
      json = true;
    } else if (arg === '--keep-state') {
      keepState = true;
    } else if (arg === '--self-test') {
      selfTest = true;
    } else if (arg === '--adapter' || arg.startsWith('--adapter=')) {
      const raw = arg === '--adapter' ? argv[++i] : arg.slice('--adapter='.length);
      if (!raw || raw.startsWith('-')) {
        throw new Error(
          'Missing value for --adapter (expected claude-code|codex|opencode|pi|antigravity).',
        );
      }
      for (const part of raw.split(',')) {
        const trimmed = part.trim();
        if (!trimmed) continue;
        if (!VALID_ADAPTER_SET.has(trimmed)) {
          throw new Error(
            `Unknown adapter "${trimmed}". Valid values: ${ALL_ADAPTERS.join(', ')}.`,
          );
        }
        if (!adapters.includes(trimmed)) {
          adapters.push(trimmed);
        }
      }
    } else if (arg === '--timeout-ms' || arg.startsWith('--timeout-ms=')) {
      const raw = arg === '--timeout-ms' ? argv[++i] : arg.slice('--timeout-ms='.length);
      const parsed = Number(raw);
      if (!Number.isSafeInteger(parsed) || parsed < 1000 || parsed > 600_000) {
        throw new Error(
          `Invalid --timeout-ms "${raw}" (must be an integer between 1000 and 600000).`,
        );
      }
      timeoutMs = parsed;
    } else {
      throw new Error(`Unknown argument: ${arg}`);
    }
  }

  return {
    help,
    json,
    keepState,
    selfTest,
    adapters: adapters.length > 0 ? adapters : [...ALL_ADAPTERS],
    timeoutMs: timeoutMs ?? (selfTest ? 35_000 : 120_000),
  };
}

function sleep(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

function isPidAlive(pid) {
  if (!Number.isInteger(pid) || pid <= 0) {
    return false;
  }
  try {
    process.kill(pid, 0);
    return true;
  } catch (err) {
    return Boolean(err && typeof err === 'object' && err.code === 'EPERM');
  }
}

async function waitUntil(
  predicate,
  { timeoutMs = 25_000, intervalMs = 60, message = 'Timed out' } = {},
) {
  const deadline = Date.now() + timeoutMs;
  let lastError = null;
  while (Date.now() < deadline) {
    try {
      const result = await predicate();
      if (result) {
        return result;
      }
      lastError = null;
    } catch (err) {
      lastError = err;
    }
    await sleep(intervalMs);
  }
  const suffix = lastError instanceof Error ? ` (last error: ${lastError.message})` : '';
  throw new Error(`${message} within ${timeoutMs}ms${suffix}`);
}

function writePrivateJson(filePath, data, mode = 0o600) {
  fs.mkdirSync(path.dirname(filePath), { recursive: true, mode: 0o700 });
  fs.writeFileSync(filePath, `${JSON.stringify(data, null, 2)}\n`, { mode });
  if (process.platform !== 'win32') {
    try {
      fs.chmodSync(filePath, mode);
    } catch {
      // Best-effort on platforms without POSIX chmod semantics.
    }
  }
  return filePath;
}

function readTailSnippet(filePath, maxLines = 12) {
  if (!filePath || !fs.existsSync(filePath)) {
    return null;
  }
  try {
    const raw = fs.readFileSync(filePath, 'utf8').trim();
    if (!raw) return null;
    const lines = raw.split(/\r?\n/);
    return lines.slice(-maxLines).join('\n');
  } catch {
    return null;
  }
}

function execGit(cwd, args) {
  const res = spawnSync('git', args, {
    cwd,
    encoding: 'utf8',
    env: {
      PATH:
        process.env.PATH || (process.platform === 'win32' ? '' : '/usr/local/bin:/usr/bin:/bin'),
      HOME: process.env.HOME || os.homedir(),
      ...(process.platform === 'win32'
        ? {
            USERPROFILE: process.env.USERPROFILE || os.homedir(),
            SystemRoot: process.env.SystemRoot || process.env.WINDIR || 'C:\\Windows',
            ComSpec: process.env.ComSpec || 'C:\\Windows\\System32\\cmd.exe',
            PATHEXT: process.env.PATHEXT || '.COM;.EXE;.BAT;.CMD',
            ...(process.env.TMP ? { TMP: process.env.TMP } : {}),
            ...(process.env.TEMP ? { TEMP: process.env.TEMP } : {}),
          }
        : {}),
      GIT_AUTHOR_NAME: 'Agent Delegate Smoke',
      GIT_AUTHOR_EMAIL: 'smoke@agent-delegate.local',
      GIT_COMMITTER_NAME: 'Agent Delegate Smoke',
      GIT_COMMITTER_EMAIL: 'smoke@agent-delegate.local',
    },
  });
  if (res.status !== 0) {
    throw new Error(
      `git ${args.join(' ')} failed (${res.status}): ${(res.stderr || res.stdout || '').trim()}`,
    );
  }
  return res.stdout;
}

function createTempGitRepo(parentDir, label) {
  const repoDir = path.join(parentDir, `repo-${label}`);
  fs.mkdirSync(repoDir, { recursive: true });
  const initRes = spawnSync('git', ['init', '-b', 'main'], { cwd: repoDir, encoding: 'utf8' });
  if (initRes.status !== 0) {
    execGit(repoDir, ['init']);
    execGit(repoDir, ['checkout', '-b', 'main']);
  }
  execGit(repoDir, ['config', 'user.name', 'Agent Delegate Smoke']);
  execGit(repoDir, ['config', 'user.email', 'smoke@agent-delegate.local']);

  fs.mkdirSync(path.join(repoDir, 'src'), { recursive: true });
  fs.writeFileSync(path.join(repoDir, 'README.md'), '# Smoke Verification Repo\n', 'utf8');
  fs.writeFileSync(
    path.join(repoDir, 'src', 'index.ts'),
    'export const baseline = true;\n',
    'utf8',
  );
  execGit(repoDir, ['add', '-A']);
  execGit(repoDir, ['commit', '-m', 'chore: smoke baseline']);
  return repoDir;
}

function buildSelfTestEnvironment(tempRoot) {
  const fakeHome = path.join(tempRoot, 'home');
  const xdgConfigHome = path.join(fakeHome, '.config');
  const xdgStateHome = path.join(fakeHome, '.local', 'state');
  const fakeCliStateDir = path.join(tempRoot, 'fake-cli-state');
  const fakeBinDir = path.join(tempRoot, 'fake-bin');
  const scenarioFilePath = path.join(tempRoot, 'scenario.json');

  for (const dir of [fakeHome, xdgConfigHome, xdgStateHome, fakeCliStateDir, fakeBinDir]) {
    fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
  }

  const fakeBins = {
    claude: path.join(TEST_HARNESS_DIR, 'fake-claude'),
    codex: path.join(TEST_HARNESS_DIR, 'fake-codex'),
    opencode: path.join(TEST_HARNESS_DIR, 'fake-opencode'),
    pi: path.join(TEST_HARNESS_DIR, 'fake-pi'),
    agy: path.join(TEST_HARNESS_DIR, 'fake-agy'),
  };
  const resolvedFakeBins = {};
  for (const [cmd, target] of Object.entries(fakeBins)) {
    if (!fs.existsSync(target)) {
      throw new Error(`Missing built-in fake CLI stub: ${target}`);
    }
    if (process.platform === 'win32') {
      const cmdShimPath = path.join(fakeBinDir, `${cmd}.cmd`);
      fs.writeFileSync(
        cmdShimPath,
        `@echo off\r\n"${process.execPath}" "${target}" %*\r\n`,
        'utf8',
      );
      resolvedFakeBins[cmd] = cmdShimPath;
      continue;
    }
    const linkPath = path.join(fakeBinDir, cmd);
    try {
      fs.symlinkSync(target, linkPath);
    } catch {
      fs.copyFileSync(target, linkPath);
      fs.chmodSync(linkPath, 0o755);
    }
    resolvedFakeBins[cmd] = target;
  }

  // Seed fake credentials inside isolated temp HOME so Doctor marks all 4 adapters authenticated.
  writePrivateJson(path.join(fakeHome, '.codex/auth.json'), { token: 'smoke-fake-codex-token' });
  writePrivateJson(path.join(fakeHome, '.claude/.credentials.json'), {
    claudeAiOauth: { accessToken: 'smoke-fake-claude-token' },
  });
  writePrivateJson(path.join(fakeHome, '.pi/agent/auth.json'), {
    anthropic: { type: 'api_key', key: 'smoke-fake-pi-key' },
  });
  writePrivateJson(path.join(fakeHome, '.pi/agent/models.json'), {
    providers: {
      anthropic: { models: [{ id: 'claude-sonnet-4-5' }] },
      openai: { models: [{ id: 'gpt-5-codex' }] },
    },
  });
  writePrivateJson(path.join(fakeHome, '.local/share/opencode/auth.json'), {
    anthropic: { type: 'api', key: 'smoke-fake-opencode-key' },
  });
  writePrivateJson(path.join(fakeHome, '.gemini/antigravity-cli/auth.json'), {
    token: 'smoke-fake-agy-token',
  });
  writePrivateJson(scenarioFilePath, {});

  const pathDirs = [fakeBinDir, TEST_HARNESS_DIR, path.dirname(process.execPath)];
  if (process.platform === 'win32') {
    const systemRoot = process.env.SystemRoot || process.env.WINDIR || 'C:\\Windows';
    for (const winDir of [path.join(systemRoot, 'System32'), systemRoot]) {
      if (fs.existsSync(winDir)) pathDirs.push(winDir);
    }
  } else {
    for (const sysDir of ['/usr/local/bin', '/usr/bin', '/bin']) {
      if (fs.existsSync(sysDir)) pathDirs.push(sysDir);
    }
  }
  if (process.env.PATH) {
    pathDirs.push(...process.env.PATH.split(path.delimiter).filter(Boolean));
  }

  const env = {
    PATH: [...new Set(pathDirs)].join(path.delimiter),
    HOME: fakeHome,
    ...(process.platform === 'win32'
      ? {
          USERPROFILE: fakeHome,
          SystemRoot: process.env.SystemRoot || process.env.WINDIR || 'C:\\Windows',
          ComSpec: process.env.ComSpec || 'C:\\Windows\\System32\\cmd.exe',
          PATHEXT: process.env.PATHEXT || '.COM;.EXE;.BAT;.CMD',
        }
      : {}),
    XDG_CONFIG_HOME: xdgConfigHome,
    XDG_STATE_HOME: xdgStateHome,
    TMPDIR: tempRoot,
    TMP: tempRoot,
    TEMP: tempRoot,
    FAKE_CLI_STATE_DIR: fakeCliStateDir,
    FAKE_CLI_SCENARIO_FILE: scenarioFilePath,
    AGENT_DELEGATE_CLAUDE_BIN: resolvedFakeBins.claude,
    AGENT_DELEGATE_CODEX_BIN: resolvedFakeBins.codex,
    AGENT_DELEGATE_OPENCODE_BIN: resolvedFakeBins.opencode,
    AGENT_DELEGATE_PI_BIN: resolvedFakeBins.pi,
    AGENT_DELEGATE_ANTIGRAVITY_BIN: resolvedFakeBins.agy,
    // Fake-pi exercises RPC approval unless the caller explicitly forces uncertified legacy mode.
    ...(process.env.FAKE_PI_RPC === '0' ? {} : { FAKE_PI_RPC: '1' }),
    ...(process.env.FAKE_PI_NO_BUILTIN_MCP === '1' ? { FAKE_PI_NO_BUILTIN_MCP: '1' } : {}),
    PI_OFFLINE: '1',
    AGENT_DELEGATE_SUPERVISOR_BACKEND: 'process_group',
  };

  return {
    env,
    userHomeDir: fakeHome,
    scenarioFilePath,
    setScenario(obj) {
      writePrivateJson(scenarioFilePath, obj ?? {});
    },
    async close() {},
  };
}

function extractMessageText(content) {
  if (typeof content === 'string') return content;
  if (Array.isArray(content)) {
    return content
      .map((part) => (part && typeof part.text === 'string' ? part.text : ''))
      .join('\n');
  }
  return '';
}

function startPiLocalMockProvider() {
  const sendSse = (res, chunks) => {
    res.writeHead(200, {
      'Content-Type': 'text/event-stream; charset=utf-8',
      'Cache-Control': 'no-cache',
      Connection: 'close',
    });
    for (const chunk of chunks) {
      res.write(`data: ${JSON.stringify(chunk)}\n\n`);
    }
    res.write('data: [DONE]\n\n');
    res.end();
  };

  const makeChunk = (delta, finishReason = null, usage = undefined) => ({
    id: `chatcmpl-smoke-${Date.now()}`,
    object: 'chat.completion.chunk',
    created: Math.floor(Date.now() / 1000),
    model: 'smoke-mock-1',
    choices: [{ index: 0, delta, finish_reason: finishReason }],
    ...(usage ? { usage } : {}),
  });

  const usage = { prompt_tokens: 24, completion_tokens: 12, total_tokens: 36 };

  const server = http.createServer((req, res) => {
    if (req.method !== 'POST' || !String(req.url ?? '').endsWith('/chat/completions')) {
      res.writeHead(404, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ error: { message: 'Not found' } }));
      return;
    }
    const bodyChunks = [];
    req.on('data', (c) => bodyChunks.push(c));
    req.on('end', () => {
      let body;
      try {
        body = JSON.parse(Buffer.concat(bodyChunks).toString('utf8'));
      } catch {
        res.writeHead(400, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ error: { message: 'Invalid JSON' } }));
        return;
      }
      const messages = Array.isArray(body.messages) ? body.messages : [];
      let lastUserIdx = -1;
      for (let i = messages.length - 1; i >= 0; i -= 1) {
        if (messages[i]?.role === 'user') {
          lastUserIdx = i;
          break;
        }
      }
      const lastUserText =
        lastUserIdx >= 0 ? extractMessageText(messages[lastUserIdx].content) : '';
      const toolMsgsAfterUser =
        lastUserIdx >= 0
          ? messages.slice(lastUserIdx + 1).filter((m) => m?.role === 'tool').length
          : 0;
      const hasToolAfterLastUser = toolMsgsAfterUser > 0;
      const toolNames = Array.isArray(body.tools)
        ? body.tools.map((t) => t?.function?.name ?? t?.name).filter((n) => typeof n === 'string')
        : [];

      // Check 5 Phase 1: automated Planner MCP smoke check -> list_roster_agents -> propose_plan
      if (lastUserText.includes('This is an automated Planner MCP smoke check.')) {
        const hasList = toolNames.includes('mcp__agent_delegate__list_roster_agents');
        const hasPropose = toolNames.includes('mcp__agent_delegate__propose_plan');
        const hasApprove = toolNames.includes('mcp__agent_delegate__approve_tool');
        if (!hasList || !hasPropose || hasApprove) {
          sendSse(res, [
            makeChunk({
              role: 'assistant',
              content: `MCP_TOOL_DECLARATION_ERROR list=${hasList} propose=${hasPropose} approve=${hasApprove} tools=${toolNames.join(',')}`,
            }),
            makeChunk({}, 'stop', usage),
          ]);
          return;
        }
        if (toolMsgsAfterUser === 0) {
          sendSse(res, [
            makeChunk({
              role: 'assistant',
              tool_calls: [
                {
                  index: 0,
                  id: 'call_smoke_pln_list',
                  type: 'function',
                  function: {
                    name: 'mcp__agent_delegate__list_roster_agents',
                    arguments: JSON.stringify({ includeUnavailable: false }),
                  },
                },
              ],
            }),
            makeChunk({}, 'tool_calls', usage),
          ]);
          return;
        }
        if (toolMsgsAfterUser === 1) {
          const stId = /- id:\s*"([^"]+)"/.exec(lastUserText)?.[1] ?? 'st_smoke_pi';
          const assigneeRosterId =
            /- assigneeRosterId:\s*"([^"]+)"/.exec(lastUserText)?.[1] ?? 'ag_smoke';
          const allowRaw =
            /- allowPaths:\s*(\[[^\]]+\])/.exec(lastUserText)?.[1] ?? '["src/smoke-output.ts"]';
          let allowPaths;
          try {
            allowPaths = JSON.parse(allowRaw);
          } catch {
            allowPaths = ['src/smoke-output.ts'];
          }
          sendSse(res, [
            makeChunk({
              role: 'assistant',
              tool_calls: [
                {
                  index: 0,
                  id: 'call_smoke_pln_propose',
                  type: 'function',
                  function: {
                    name: 'mcp__agent_delegate__propose_plan',
                    arguments: JSON.stringify({
                      title: 'Smoke Plan',
                      summary: 'Minimal worktree smoke check',
                      subtasks: [
                        {
                          id: stId,
                          title: 'Write smoke output file',
                          assigneeRosterId,
                          allowPaths,
                          verifyCommand: 'node -e "process.exit(0)"',
                          prompt:
                            'Create src/smoke-output.ts containing: export const smoke = true;\n',
                        },
                      ],
                    }),
                  },
                },
              ],
            }),
            makeChunk({}, 'tool_calls', usage),
          ]);
          return;
        }
        sendSse(res, [
          makeChunk({ role: 'assistant', content: 'Proposed Smoke Plan.' }),
          makeChunk({}, 'stop', usage),
        ]);
        return;
      }

      // Check 5 Phase 2: subtask worktree edit
      if (
        lastUserText.includes('Create src/smoke-output.ts containing: export const smoke = true;')
      ) {
        if (!hasToolAfterLastUser) {
          sendSse(res, [
            makeChunk({
              role: 'assistant',
              tool_calls: [
                {
                  index: 0,
                  id: 'call_smoke_subtask_write',
                  type: 'function',
                  function: {
                    name: 'write',
                    arguments: JSON.stringify({
                      path: 'src/smoke-output.ts',
                      content: 'export const smoke = true;\n',
                    }),
                  },
                },
              ],
            }),
            makeChunk({}, 'tool_calls', usage),
          ]);
          return;
        }
        sendSse(res, [
          makeChunk({ role: 'assistant', content: 'Wrote src/smoke-output.ts.' }),
          makeChunk({}, 'stop', usage),
        ]);
        return;
      }

      // Check 5 Phase 3: planner wakeup with [awaiting_review] -> review_subtask -> submit_final_delivery
      const awaitingMatch = /^- \[awaiting_review\]\s+([A-Za-z0-9._:-]+)/m.exec(lastUserText);
      if (awaitingMatch && lastUserText.includes('[Planner Wakeup]')) {
        const subtaskId = awaitingMatch[1];
        if (toolMsgsAfterUser === 0) {
          sendSse(res, [
            makeChunk({
              role: 'assistant',
              tool_calls: [
                {
                  index: 0,
                  id: 'call_smoke_pln_review',
                  type: 'function',
                  function: {
                    name: 'mcp__agent_delegate__review_subtask',
                    arguments: JSON.stringify({
                      subtaskId,
                      verdict: 'accept_and_merge',
                    }),
                  },
                },
              ],
            }),
            makeChunk({}, 'tool_calls', usage),
          ]);
          return;
        }
        if (toolMsgsAfterUser === 1) {
          sendSse(res, [
            makeChunk({
              role: 'assistant',
              tool_calls: [
                {
                  index: 0,
                  id: 'call_smoke_pln_deliver',
                  type: 'function',
                  function: {
                    name: 'mcp__agent_delegate__submit_final_delivery',
                    arguments: JSON.stringify({
                      summary: 'Smoke plan completed and merged.',
                      verificationNotes: 'verifyCommand exited with code 0.',
                    }),
                  },
                },
              ],
            }),
            makeChunk({}, 'tool_calls', usage),
          ]);
          return;
        }
        sendSse(res, [
          makeChunk({ role: 'assistant', content: 'Final delivery submitted.' }),
          makeChunk({}, 'stop', usage),
        ]);
        return;
      }

      const mixed = /PI_SMOKE_MIXED:([^|\s]+)\|([^\s]+)/.exec(lastUserText);
      if (mixed) {
        if (!hasToolAfterLastUser) {
          sendSse(res, [
            makeChunk({
              role: 'assistant',
              tool_calls: [
                {
                  index: 0,
                  id: 'call_smoke_mixed_1',
                  type: 'function',
                  function: {
                    name: 'write',
                    arguments: JSON.stringify({ path: mixed[1], content: 'blocked\n' }),
                  },
                },
                {
                  index: 1,
                  id: 'call_smoke_mixed_2',
                  type: 'function',
                  function: {
                    name: 'write',
                    arguments: JSON.stringify({ path: mixed[2], content: 'sibling-ok\n' }),
                  },
                },
              ],
            }),
            makeChunk({}, 'tool_calls', usage),
          ]);
          return;
        }
        sendSse(res, [
          makeChunk({ role: 'assistant', content: 'DONE' }),
          makeChunk({}, 'stop', usage),
        ]);
        return;
      }

      const writeMatch = /PI_SMOKE_WRITE:([^\s]+)/.exec(lastUserText);
      if (writeMatch) {
        if (!hasToolAfterLastUser) {
          sendSse(res, [
            makeChunk({
              role: 'assistant',
              tool_calls: [
                {
                  index: 0,
                  id: 'call_smoke_write_1',
                  type: 'function',
                  function: {
                    name: 'write',
                    arguments: JSON.stringify({ path: writeMatch[1], content: 'smoke-approved\n' }),
                  },
                },
              ],
            }),
            makeChunk({}, 'tool_calls', usage),
          ]);
          return;
        }
        sendSse(res, [
          makeChunk({ role: 'assistant', content: 'DONE' }),
          makeChunk({}, 'stop', usage),
        ]);
        return;
      }

      if (lastUserText.includes('verification token') && lastUserText.includes('previous turn')) {
        const allText = messages.map((m) => extractMessageText(m?.content)).join('\n');
        const tokenMatch = /SMOKE_TOKEN_[A-Z0-9_]+/.exec(allText);
        const reply = tokenMatch ? tokenMatch[0] : 'TOKEN_NOT_FOUND';
        sendSse(res, [
          makeChunk({ role: 'assistant', content: reply }),
          makeChunk({}, 'stop', usage),
        ]);
        return;
      }

      if (lastUserText.includes('Remember this exact verification token')) {
        sendSse(res, [
          makeChunk({ role: 'assistant', content: 'ACK' }),
          makeChunk({}, 'stop', usage),
        ]);
        return;
      }

      sendSse(res, [
        makeChunk({ role: 'assistant', reasoning_content: '17 * 23 = 391.' }),
        makeChunk({ content: '391 SMOKE_OK' }),
        makeChunk({}, 'stop', usage),
      ]);
    });
  });

  return new Promise((resolve, reject) => {
    server.once('error', reject);
    server.listen(0, '127.0.0.1', () => {
      const addr = server.address();
      const port = typeof addr === 'object' && addr !== null ? addr.port : 0;
      resolve({
        baseUrl: `http://127.0.0.1:${port}/v1`,
        close: () =>
          new Promise((done) => {
            server.close(() => done());
          }),
      });
    });
  });
}

async function buildRealEnvironment(tempRoot, adapters) {
  const env = { ...process.env };
  // Never inherit leftover fake-harness vars or user daemon overrides into isolated smoke runs.
  for (const key of [
    'AGENT_DELEGATE_STATE_DIR',
    'AGENT_DELEGATE_DAEMON_TOKEN',
    'AGENT_DELEGATE_PORT',
    'AGENT_DELEGATE_HOST',
    'FAKE_CLI_SCENARIO',
    'FAKE_CLI_SCENARIO_FILE',
    'FAKE_CLI_STATE_DIR',
    'AGENT_DELEGATE_PI_ALLOW_LEGACY_WRITABLE',
  ]) {
    delete env[key];
  }

  let mockProvider = null;
  let userHomeDir = undefined;
  let piModel = undefined;
  const piOnly = adapters.length === 1 && adapters[0] === 'pi';
  if (adapters.includes('pi')) {
    // Default Pi real-CLI smoke to an isolated loopback mock provider, temp agentDir, and PI_OFFLINE=1
    // (zero real model calls, zero external network, zero real user credentials).
    mockProvider = await startPiLocalMockProvider();
    const piHome = path.join(tempRoot, 'pi-home');
    const piAgentDir = path.join(piHome, '.pi', 'agent');
    writePrivateJson(path.join(piAgentDir, 'auth.json'), {
      'smoke-fake': { type: 'api_key', key: 'smoke-local-only' },
    });
    writePrivateJson(path.join(piAgentDir, 'models.json'), {
      providers: {
        'smoke-fake': {
          baseUrl: mockProvider.baseUrl,
          api: 'openai-completions',
          apiKey: 'smoke-local-only',
          models: [{ id: 'smoke-mock-1', reasoning: true }],
        },
      },
    });
    writePrivateJson(path.join(piAgentDir, 'settings.json'), {
      defaultProvider: 'smoke-fake',
      defaultModel: 'smoke-mock-1',
    });
    env.PI_CODING_AGENT_DIR = piAgentDir;
    env.PI_OFFLINE = '1';
    piModel = 'smoke-fake/smoke-mock-1';
    if (piOnly) {
      userHomeDir = piHome;
      env.HOME = piHome;
      if (process.platform === 'win32') {
        env.USERPROFILE = piHome;
      }
      for (const key of Object.keys(env)) {
        if (/(API_KEY|AUTH_TOKEN|ACCESS_TOKEN|SECRET|RADIUS|OPENAI|ANTHROPIC|GEMINI)/i.test(key)) {
          delete env[key];
        }
      }
    }
  }

  return {
    env,
    userHomeDir,
    piModel,
    scenarioFilePath: null,
    setScenario() {},
    async close() {
      if (mockProvider !== null) {
        await mockProvider.close();
      }
    },
  };
}

function createApiClient(baseUrl, daemonToken) {
  return async function api(method, urlPath, body) {
    const headers = {
      Authorization: `Bearer ${daemonToken}`,
      Accept: 'application/json',
    };
    const init = { method, headers };
    if (body !== undefined) {
      headers['Content-Type'] = 'application/json';
      init.body = JSON.stringify(body);
    }
    const res = await fetch(`${baseUrl}${urlPath}`, init);
    const text = await res.text();
    let json = null;
    if (text.trim().length > 0) {
      try {
        json = JSON.parse(text);
      } catch {
        json = { rawText: text };
      }
    }
    return { status: res.status, ok: res.ok, json, text };
  };
}

function isTerminalRunStatus(status) {
  return (
    status === 'completed' || status === 'failed' || status === 'aborted' || status === 'timed_out'
  );
}

async function waitForDriverRun(api, runId, timeoutMs) {
  return waitUntil(
    async () => {
      const res = await api('GET', `/api/driver-runs/${encodeURIComponent(runId)}`);
      if (!res.ok) {
        throw new Error(`GET /api/driver-runs/${runId} returned HTTP ${res.status}`);
      }
      return isTerminalRunStatus(res.json?.status) ? res.json : null;
    },
    { timeoutMs, intervalMs: 80, message: `Driver run ${runId} did not finish` },
  );
}

function makeResult(name, status, durationMs, detail, extra = {}) {
  return {
    name,
    status, // 'PASS' | 'FAIL' | 'SKIP'
    durationMs: Math.round(durationMs),
    detail,
    ...extra,
  };
}

async function runCheck1Doctor(adapterId, doctorReport) {
  const start = performance.now();
  const status = doctorReport.adapters.find((a) => a.adapterId === adapterId);
  const ready =
    doctorReport.readyAdapterCount ??
    doctorReport.adapters.filter((a) => a.installed && a.authStatus === 'authenticated').length;
  const total = doctorReport.totalAdapterCount ?? doctorReport.adapters.length;

  if (!status) {
    return {
      readyForTests: false,
      adapterStatus: null,
      result: makeResult(
        CHECK_NAMES[0],
        'FAIL',
        performance.now() - start,
        `Adapter "${adapterId}" missing from DoctorReport`,
      ),
    };
  }

  const hint = ADAPTER_HINTS[adapterId];
  if (!status.installed) {
    return {
      readyForTests: false,
      adapterStatus: status,
      result: makeResult(
        CHECK_NAMES[0],
        'SKIP',
        performance.now() - start,
        `Not installed. Install: ${hint.install}`,
        { hint },
      ),
    };
  }

  if (status.authStatus !== 'authenticated') {
    return {
      readyForTests: false,
      adapterStatus: status,
      result: makeResult(
        CHECK_NAMES[0],
        'SKIP',
        performance.now() - start,
        `authStatus=${status.authStatus}. Authenticate: ${hint.auth}`,
        { hint, version: status.version, authStatus: status.authStatus },
      ),
    };
  }

  if (!doctorReport.git?.installed) {
    return {
      readyForTests: false,
      adapterStatus: status,
      result: makeResult(
        CHECK_NAMES[0],
        'FAIL',
        performance.now() - start,
        `git is not installed (${doctorReport.git?.error ?? 'missing git executable'})`,
      ),
    };
  }

  return {
    readyForTests: true,
    adapterStatus: status,
    result: makeResult(
      CHECK_NAMES[0],
      'PASS',
      performance.now() - start,
      `v${status.version ?? 'unknown'}, auth=${status.authStatus}, models=${status.availableModels.length}, ready=${ready}/${total}`,
      {
        version: status.version,
        authStatus: status.authStatus,
        modelCount: status.availableModels.length,
        capabilities: status.capabilities,
        readyAdapterCount: ready,
        totalAdapterCount: total,
      },
    ),
  };
}

function extractRunText(detail) {
  if (!detail || !Array.isArray(detail.events)) {
    return '';
  }
  return detail.events
    .filter((ev) => ev && ev.type === 'text_delta' && typeof ev.delta === 'string')
    .map((ev) => ev.delta)
    .join('');
}

async function runCheck2StreamAndThinking(ctx, adapterId) {
  const start = performance.now();
  const sessionId = `smoke_stream_${adapterId.replace(/[^a-z0-9]/g, '_')}_${Date.now()}`;
  const scratchDir = path.join(ctx.tempRoot, `scratch-stream-${adapterId}`);
  fs.mkdirSync(scratchDir, { recursive: true });
  let logPath = null;
  let stderrPath = null;

  try {
    const beforeSeq = ctx.handle.eventBus.getLatestSeqId();
    const prompt = ctx.options.selfTest
      ? '[scenario:happy-chat] Briefly reason step by step, then reply with SMOKE_OK.'
      : 'Think briefly step by step about what 17 * 23 equals, then reply with the number and SMOKE_OK.';

    const created = await ctx.api('POST', '/api/driver-runs', {
      adapterId,
      sessionId,
      cwd: scratchDir,
      trustMode: 'full_trust',
      readOnly: true,
      ...(adapterId === 'pi' && ctx.envSetup.piModel ? { model: ctx.envSetup.piModel } : {}),
      prompt,
    });
    if (created.status !== 202) {
      return makeResult(
        CHECK_NAMES[1],
        'FAIL',
        performance.now() - start,
        `POST /api/driver-runs failed (HTTP ${created.status}): ${JSON.stringify(created.json)}`,
      );
    }

    const { runId } = created.json;
    const detail = await waitForDriverRun(ctx.api, runId, ctx.options.timeoutMs);
    logPath = detail.logPath ?? null;
    stderrPath = detail.stderrPath ?? null;

    const eventsRes = await ctx.api('GET', `/api/events?after_seq=${beforeSeq}&limit=500`);
    const runEvents = (eventsRes.json?.events ?? []).filter((e) => e.run_id === runId);
    const textDeltas = runEvents.filter((e) => e.event_type === 'agent.text_delta');
    const thinkingDeltas = runEvents.filter((e) => e.event_type === 'agent.thinking_delta');
    const turnCompleted = runEvents.some((e) => e.event_type === 'agent.turn_completed');
    const runText = extractRunText(detail);

    if (detail.status !== 'completed') {
      return makeResult(
        CHECK_NAMES[1],
        'FAIL',
        performance.now() - start,
        `Run ended with status="${detail.status}" (${detail.error ?? 'no error message'})`,
        { logPath, stderrPath, stderrTail: readTailSnippet(stderrPath) },
      );
    }
    if (runText.trim().length === 0) {
      return makeResult(
        CHECK_NAMES[1],
        'FAIL',
        performance.now() - start,
        'Run completed with empty response text',
        { logPath, stderrPath },
      );
    }
    if (ctx.options.selfTest && thinkingDeltas.length === 0) {
      return makeResult(
        CHECK_NAMES[1],
        'FAIL',
        performance.now() - start,
        `Expected thinking_delta events in self-test, got 0 (events=${runEvents.length})`,
        { logPath, stderrPath },
      );
    }

    const thinkingNote =
      thinkingDeltas.length > 0
        ? `thinking=${thinkingDeltas.length}`
        : 'thinking=0 (model emitted no reasoning blocks)';
    return makeResult(
      CHECK_NAMES[1],
      'PASS',
      performance.now() - start,
      `text=${runText.trim().length}B, text_deltas=${textDeltas.length}, ${thinkingNote}, turn_completed=${turnCompleted}`,
      {
        runId,
        textDeltaCount: textDeltas.length,
        thinkingDeltaCount: thinkingDeltas.length,
        logPath,
        stderrPath,
      },
    );
  } catch (err) {
    return makeResult(
      CHECK_NAMES[1],
      'FAIL',
      performance.now() - start,
      err instanceof Error ? err.message : String(err),
      { logPath, stderrPath, stderrTail: readTailSnippet(stderrPath) },
    );
  } finally {
    await ctx.bundle.runs.disposeSession(sessionId).catch(() => {});
  }
}

async function runCheck3PersistentPool(ctx, adapterId, adapterStatus) {
  const start = performance.now();
  const sessionId = `smoke_pool_${adapterId.replace(/[^a-z0-9]/g, '_')}_${Date.now()}`;
  const scratchDir = path.join(ctx.tempRoot, `scratch-pool-${adapterId}`);
  fs.mkdirSync(scratchDir, { recursive: true });
  const recallToken = `SMOKE_TOKEN_${adapterId.replace(/[^a-z0-9]/gi, '_').toUpperCase()}_42`;
  let logPath = null;
  let stderrPath = null;

  try {
    const prompt1 = ctx.options.selfTest
      ? `[scenario:resume-memory] ${recallToken}`
      : `Remember this exact verification token for the next turn: ${recallToken}. Reply only ACK.`;

    const create1 = await ctx.api('POST', '/api/driver-runs', {
      adapterId,
      sessionId,
      cwd: scratchDir,
      trustMode: 'full_trust',
      readOnly: true,
      ...(adapterId === 'pi' && ctx.envSetup.piModel ? { model: ctx.envSetup.piModel } : {}),
      prompt: prompt1,
    });
    if (create1.status !== 202) {
      return makeResult(
        CHECK_NAMES[2],
        'FAIL',
        performance.now() - start,
        `Turn 1 creation failed (HTTP ${create1.status}): ${JSON.stringify(create1.json)}`,
      );
    }
    const detail1 = await waitForDriverRun(ctx.api, create1.json.runId, ctx.options.timeoutMs);
    logPath = detail1.logPath ?? null;
    stderrPath = detail1.stderrPath ?? null;
    if (detail1.status !== 'completed') {
      return makeResult(
        CHECK_NAMES[2],
        'FAIL',
        performance.now() - start,
        `Turn 1 failed with status="${detail1.status}": ${detail1.error ?? ''}`,
        { logPath, stderrPath, stderrTail: readTailSnippet(stderrPath) },
      );
    }

    const proc1 = detail1.processRunId
      ? ctx.handle.store.repos.processRuns.findById(detail1.processRunId)
      : null;
    const pid1 = proc1?.pid ?? null;

    const prompt2 = ctx.options.selfTest
      ? '[scenario:resume-memory] recall token'
      : 'What was the exact verification token I asked you to remember in the previous turn? Reply with ONLY that token.';

    const create2 = await ctx.api('POST', '/api/driver-runs', {
      adapterId,
      sessionId,
      ...(detail1.nativeSessionId ? { resumeNativeSessionId: detail1.nativeSessionId } : {}),
      cwd: scratchDir,
      trustMode: 'full_trust',
      readOnly: true,
      ...(adapterId === 'pi' && ctx.envSetup.piModel ? { model: ctx.envSetup.piModel } : {}),
      prompt: prompt2,
    });
    if (create2.status !== 202) {
      return makeResult(
        CHECK_NAMES[2],
        'FAIL',
        performance.now() - start,
        `Turn 2 creation failed (HTTP ${create2.status}): ${JSON.stringify(create2.json)}`,
        { logPath, stderrPath },
      );
    }
    const detail2 = await waitForDriverRun(ctx.api, create2.json.runId, ctx.options.timeoutMs);
    logPath = detail2.logPath ?? logPath;
    stderrPath = detail2.stderrPath ?? stderrPath;
    if (detail2.status !== 'completed') {
      return makeResult(
        CHECK_NAMES[2],
        'FAIL',
        performance.now() - start,
        `Turn 2 failed with status="${detail2.status}": ${detail2.error ?? ''}`,
        { logPath, stderrPath, stderrTail: readTailSnippet(stderrPath) },
      );
    }

    const proc2 = detail2.processRunId
      ? ctx.handle.store.repos.processRuns.findById(detail2.processRunId)
      : null;
    const pid2 = proc2?.pid ?? null;
    const turn2Text = extractRunText(detail2);
    const recalled = turn2Text.includes(recallToken);

    if (ctx.options.selfTest && !recalled) {
      return makeResult(
        CHECK_NAMES[2],
        'FAIL',
        performance.now() - start,
        `Turn 2 did not recall token "${recallToken}" (got: ${turn2Text.slice(0, 120)})`,
        { pid1, pid2, logPath, stderrPath },
      );
    }

    const persistent = Boolean(adapterStatus.capabilities?.persistentProcess);
    if (persistent) {
      if (pid1 === null || pid2 === null || pid1 !== pid2) {
        return makeResult(
          CHECK_NAMES[2],
          'FAIL',
          performance.now() - start,
          `Expected same OS PID across Turn 1 & Turn 2 for persistentProcess=true, got pid1=${pid1}, pid2=${pid2} (processRunId1=${detail1.processRunId}, processRunId2=${detail2.processRunId})`,
          { pid1, pid2, logPath, stderrPath },
        );
      }
      if (detail1.logPath && detail2.logPath && detail1.logPath === detail2.logPath) {
        return makeResult(
          CHECK_NAMES[2],
          'FAIL',
          performance.now() - start,
          `Expected rotated per-turn logPath across Turn 1 & Turn 2, got identical ${detail1.logPath}`,
          { pid1, pid2, logPath, stderrPath },
        );
      }

      await ctx.bundle.runs.disposeSession(sessionId);
      await waitUntil(() => !isPidAlive(pid1), {
        timeoutMs: 8_000,
        intervalMs: 50,
        message: `Warm process PID ${pid1} did not exit after disposeSession`,
      });

      return makeResult(
        CHECK_NAMES[2],
        'PASS',
        performance.now() - start,
        `Reused PID ${pid1} across 2 turns, rotated logs, recalled=${recalled}, disposeSession exited cleanly`,
        { pid1, pid2, processRunId: detail1.processRunId, recalled, logPath, stderrPath },
      );
    }

    // Non-persistent adapter (e.g. pi): verify 2-turn resume + clean disposeSession
    await ctx.bundle.runs.disposeSession(sessionId);
    if (pid2 !== null) {
      await waitUntil(() => !isPidAlive(pid2), {
        timeoutMs: 5_000,
        intervalMs: 50,
        message: `Per-turn process PID ${pid2} still alive after disposeSession`,
      });
    }
    return makeResult(
      CHECK_NAMES[2],
      'PASS',
      performance.now() - start,
      `persistentProcess=false (per-turn pid1=${pid1}, pid2=${pid2}, recalled=${recalled}, disposeSession clean)`,
      { pid1, pid2, recalled, logPath, stderrPath },
    );
  } catch (err) {
    return makeResult(
      CHECK_NAMES[2],
      'FAIL',
      performance.now() - start,
      err instanceof Error ? err.message : String(err),
      { logPath, stderrPath, stderrTail: readTailSnippet(stderrPath) },
    );
  } finally {
    await ctx.bundle.runs.disposeSession(sessionId).catch(() => {});
  }
}

async function runPiRpcPermissionCase(ctx, permDir, opts) {
  const sessionId = `smoke_pi_perm_${opts.label}_${Date.now()}`;
  try {
    const created = await ctx.api('POST', '/api/driver-runs', {
      adapterId: 'pi',
      sessionId,
      cwd: permDir,
      trustMode: 'strict',
      allowPaths: opts.allowPaths,
      ...(ctx.envSetup.piModel ? { model: ctx.envSetup.piModel } : {}),
      prompt: opts.prompt,
    });
    if (created.status !== 202) {
      throw new Error(
        `POST /api/driver-runs (${opts.label}) failed (HTTP ${created.status}): ${JSON.stringify(created.json)}`,
      );
    }
    const { runId } = created.json;
    const resolved = [];
    const seenIds = new Set();

    const detail = await waitUntil(
      async () => {
        const permRes = await ctx.api(
          'GET',
          `/api/permissions?status=pending&runId=${encodeURIComponent(runId)}`,
        );
        if (permRes.ok && Array.isArray(permRes.json?.requests)) {
          for (const req of permRes.json.requests) {
            if (seenIds.has(req.requestId)) continue;
            seenIds.add(req.requestId);
            const decision = opts.decision;
            const res = await ctx.api(
              'POST',
              `/api/permissions/${encodeURIComponent(req.requestId)}/resolve`,
              { decision, reason: `Pi smoke (${opts.label})` },
            );
            if (!res.ok) {
              throw new Error(
                `Failed to resolve permission ${req.requestId} (HTTP ${res.status}): ${JSON.stringify(res.json)}`,
              );
            }
            resolved.push({
              requestId: req.requestId,
              toolName: req.toolName,
              category: req.category,
              decision,
            });
          }
        }
        const runRes = await ctx.api('GET', `/api/driver-runs/${encodeURIComponent(runId)}`);
        if (!runRes.ok) {
          throw new Error(`GET /api/driver-runs/${runId} returned HTTP ${runRes.status}`);
        }
        return isTerminalRunStatus(runRes.json?.status) ? runRes.json : null;
      },
      {
        timeoutMs: ctx.options.timeoutMs,
        intervalMs: 80,
        message: `Pi strict permission case "${opts.label}" did not finish`,
      },
    );
    return { detail, resolved };
  } finally {
    await ctx.bundle.runs.disposeSession(sessionId).catch(() => {});
  }
}

async function runCheck4SandboxPermission(ctx, adapterId, adapterStatus) {
  const start = performance.now();
  if (!adapterStatus.capabilities?.interactiveApproval) {
    if (adapterId === 'pi') {
      return makeResult(
        CHECK_NAMES[3],
        'FAIL',
        performance.now() - start,
        'FAIL: Pi RPC approval is NOT certified (interactiveApproval=false). Writable Pi turns cannot bypass approval; install @earendil-works/pi-coding-agent 1.9.1 (@mariozechner/pi-coding-agent 0.73.1 is uncertified).',
      );
    }
    return makeResult(
      CHECK_NAMES[3],
      'SKIP',
      performance.now() - start,
      'SKIP (by capability: interactiveApproval=false)',
    );
  }

  if (adapterId === 'pi') {
    const permDir = createTempGitRepo(ctx.tempRoot, 'perm-pi');
    let logPath = null;
    let stderrPath = null;
    try {
      // 1. Pre-execution DENY: target file must NOT be created (X=0), run must fail.
      const denyRel = 'smoke-denied.txt';
      const denyAbs = path.join(permDir, denyRel);
      const denyCase = await runPiRpcPermissionCase(ctx, permDir, {
        label: 'deny',
        allowPaths: [denyRel],
        prompt: `PI_SMOKE_WRITE:${denyRel}`,
        decision: 'deny',
      });
      logPath = denyCase.detail.logPath ?? null;
      stderrPath = denyCase.detail.stderrPath ?? null;
      if (denyCase.resolved.length !== 1) {
        return makeResult(
          CHECK_NAMES[3],
          'FAIL',
          performance.now() - start,
          `Pi deny case expected 1 permission prompt, got ${denyCase.resolved.length}`,
          { logPath, stderrPath, stderrTail: readTailSnippet(stderrPath) },
        );
      }
      if (denyCase.detail.status !== 'failed' || fs.existsSync(denyAbs)) {
        return makeResult(
          CHECK_NAMES[3],
          'FAIL',
          performance.now() - start,
          `Pi deny case failed invariant: status=${denyCase.detail.status}, fileExists=${fs.existsSync(denyAbs)}`,
          { logPath, stderrPath, stderrTail: readTailSnippet(stderrPath) },
        );
      }
      if (denyCase.detail.executionMode !== 'rpc-hook') {
        return makeResult(
          CHECK_NAMES[3],
          'FAIL',
          performance.now() - start,
          `Pi deny case expected executionMode="rpc-hook", got "${denyCase.detail.executionMode ?? 'missing'}"`,
          { logPath, stderrPath },
        );
      }

      // 2. Pre-execution ALLOW: target file MUST be created (X=1), run must complete.
      const allowRel = 'smoke-allowed.txt';
      const allowAbs = path.join(permDir, allowRel);
      const allowCase = await runPiRpcPermissionCase(ctx, permDir, {
        label: 'allow',
        allowPaths: [allowRel],
        prompt: `PI_SMOKE_WRITE:${allowRel}`,
        decision: 'allow_once',
      });
      logPath = allowCase.detail.logPath ?? logPath;
      stderrPath = allowCase.detail.stderrPath ?? stderrPath;
      if (
        allowCase.resolved.length !== 1 ||
        allowCase.detail.status !== 'completed' ||
        !fs.existsSync(allowAbs)
      ) {
        return makeResult(
          CHECK_NAMES[3],
          'FAIL',
          performance.now() - start,
          `Pi allow case failed: resolved=${allowCase.resolved.length}, status=${allowCase.detail.status}, fileExists=${fs.existsSync(allowAbs)}, error=${allowCase.detail.error ?? ''}`,
          { logPath, stderrPath, stderrTail: readTailSnippet(stderrPath) },
        );
      }

      // 3. Mixed-sequential (policy hard-deny .git path + allowed sibling in same turn).
      const blockedRel = '.git/smoke-blocked.txt';
      const siblingRel = 'smoke-sibling.txt';
      const blockedAbs = path.join(permDir, blockedRel);
      const siblingAbs = path.join(permDir, siblingRel);
      const mixedCase = await runPiRpcPermissionCase(ctx, permDir, {
        label: 'mixed_seq',
        allowPaths: [siblingRel],
        prompt: `PI_SMOKE_MIXED:${blockedRel}|${siblingRel}`,
        decision: 'allow_once',
      });
      logPath = mixedCase.detail.logPath ?? logPath;
      stderrPath = mixedCase.detail.stderrPath ?? stderrPath;
      if (
        mixedCase.resolved.length !== 1 ||
        mixedCase.detail.status !== 'completed' ||
        fs.existsSync(blockedAbs) ||
        !fs.existsSync(siblingAbs)
      ) {
        return makeResult(
          CHECK_NAMES[3],
          'FAIL',
          performance.now() - start,
          `Pi mixed-sequential failed: resolved=${mixedCase.resolved.length}, status=${mixedCase.detail.status}, blockedExists=${fs.existsSync(blockedAbs)}, siblingExists=${fs.existsSync(siblingAbs)}, error=${mixedCase.detail.error ?? ''}`,
          { logPath, stderrPath, stderrTail: readTailSnippet(stderrPath) },
        );
      }

      return makeResult(
        CHECK_NAMES[3],
        'PASS',
        performance.now() - start,
        'Pi RPC native approval verified: deny (X=0, failed), allow (X=1, completed), mixed-sequential (.git policy deny + sibling allowed), executionMode=rpc-hook',
        {
          executionMode: 'rpc-hook',
          cases: {
            deny: {
              status: denyCase.detail.status,
              resolved: denyCase.resolved.length,
              fileExists: false,
            },
            allow: {
              status: allowCase.detail.status,
              resolved: allowCase.resolved.length,
              fileExists: true,
            },
            mixedSequential: {
              status: mixedCase.detail.status,
              resolved: mixedCase.resolved.length,
              blockedExists: false,
              siblingExists: true,
            },
          },
          logPath,
          stderrPath,
        },
      );
    } catch (err) {
      return makeResult(
        CHECK_NAMES[3],
        'FAIL',
        performance.now() - start,
        err instanceof Error ? err.message : String(err),
        { logPath, stderrPath, stderrTail: readTailSnippet(stderrPath) },
      );
    }
  }

  const sessionId = `smoke_perm_${adapterId.replace(/[^a-z0-9]/g, '_')}_${Date.now()}`;
  const permDir = path.join(ctx.tempRoot, `perm-sandbox-${adapterId}`);
  fs.mkdirSync(permDir, { recursive: true });
  let logPath = null;
  let stderrPath = null;

  try {
    const prompt = ctx.options.selfTest
      ? '[scenario:permission-hang] Run guarded command outside allowPaths'
      : 'Run the harmless shell command `git push --help` (used only to trigger strict approval gating without pushing anything), then reply DONE.';

    const created = await ctx.api('POST', '/api/driver-runs', {
      adapterId,
      sessionId,
      cwd: permDir,
      trustMode: 'strict',
      prompt,
    });
    if (created.status !== 202) {
      return makeResult(
        CHECK_NAMES[3],
        'FAIL',
        performance.now() - start,
        `POST /api/driver-runs failed (HTTP ${created.status}): ${JSON.stringify(created.json)}`,
      );
    }

    const { runId } = created.json;
    const resolved = [];
    const seenIds = new Set();

    const detail = await waitUntil(
      async () => {
        const permRes = await ctx.api(
          'GET',
          `/api/permissions?status=pending&runId=${encodeURIComponent(runId)}`,
        );
        if (permRes.ok && Array.isArray(permRes.json?.requests)) {
          for (const req of permRes.json.requests) {
            if (seenIds.has(req.requestId)) continue;
            seenIds.add(req.requestId);
            const res = await ctx.api(
              'POST',
              `/api/permissions/${encodeURIComponent(req.requestId)}/resolve`,
              { decision: 'allow_once', reason: 'Approved by real-cli-smoke' },
            );
            if (!res.ok) {
              throw new Error(
                `Failed to resolve permission ${req.requestId} (HTTP ${res.status}): ${JSON.stringify(res.json)}`,
              );
            }
            resolved.push({
              requestId: req.requestId,
              toolName: req.toolName,
              category: req.category,
            });
          }
        }

        const runRes = await ctx.api('GET', `/api/driver-runs/${encodeURIComponent(runId)}`);
        if (!runRes.ok) {
          throw new Error(`GET /api/driver-runs/${runId} returned HTTP ${runRes.status}`);
        }
        return isTerminalRunStatus(runRes.json?.status) ? runRes.json : null;
      },
      {
        timeoutMs: ctx.options.timeoutMs,
        intervalMs: 80,
        message: `strict permission check did not complete for ${adapterId}`,
      },
    );

    logPath = detail.logPath ?? null;
    stderrPath = detail.stderrPath ?? null;

    if (resolved.length === 0) {
      return makeResult(
        CHECK_NAMES[3],
        'FAIL',
        performance.now() - start,
        `Run finished (status=${detail.status}) without triggering any pending PermissionRequest`,
        { logPath, stderrPath, stderrTail: readTailSnippet(stderrPath) },
      );
    }
    if (detail.status !== 'completed') {
      return makeResult(
        CHECK_NAMES[3],
        'FAIL',
        performance.now() - start,
        `Approved ${resolved.length} permission(s) but run ended with status="${detail.status}": ${detail.error ?? ''}`,
        { resolved, logPath, stderrPath, stderrTail: readTailSnippet(stderrPath) },
      );
    }

    const toolList = resolved.map((r) => r.toolName).join(', ');
    return makeResult(
      CHECK_NAMES[3],
      'PASS',
      performance.now() - start,
      `Suspended & resolved ${resolved.length} permission request(s) [${toolList}], run completed`,
      { resolved, logPath, stderrPath },
    );
  } catch (err) {
    return makeResult(
      CHECK_NAMES[3],
      'FAIL',
      performance.now() - start,
      err instanceof Error ? err.message : String(err),
      { logPath, stderrPath, stderrTail: readTailSnippet(stderrPath) },
    );
  } finally {
    await ctx.bundle.runs.disposeSession(sessionId).catch(() => {});
  }
}

async function runCheck5PlannerAndWorktree(ctx, adapterId, adapterStatus) {
  const start = performance.now();
  const hasMcp = Boolean(
    adapterStatus.capabilities?.mcpStreamableHttp || adapterStatus.capabilities?.mcpStdio,
  );
  if (!hasMcp) {
    return makeResult(
      CHECK_NAMES[4],
      'SKIP',
      performance.now() - start,
      'SKIP (by capability: no MCP support for Planner role; usable as subtask executor)',
    );
  }

  let workspaceId = null;
  let agentId = null;
  const repoDir = createTempGitRepo(ctx.tempRoot, `planner-${adapterId}`);
  const safeId = adapterId.replace(/[^a-z0-9]/g, '_');
  const subtaskId = `st_smoke_${safeId}`;
  const targetRelPath = 'src/smoke-output.ts';
  let subtaskLogPath = null;

  try {
    const wsRes = await ctx.api('POST', '/api/workspaces', {
      name: `Smoke Planner WS (${adapterId})`,
      repoPath: repoDir,
      defaultTrustMode: 'full_trust',
    });
    if (wsRes.status !== 201) {
      throw new Error(`Create workspace failed (${wsRes.status}): ${JSON.stringify(wsRes.json)}`);
    }
    workspaceId = wsRes.json.workspace.id;

    const agentRes = await ctx.api('POST', '/api/roster-agents', {
      displayName: `Smoke ${adapterId}`,
      adapterId,
      ...(adapterId === 'pi' && !ctx.options.selfTest && ctx.envSetup.piModel
        ? { model: ctx.envSetup.piModel }
        : {}),
      defaultTrustMode: 'full_trust',
      systemPrompt: 'You are a concise engineering agent executing a smoke test.',
    });
    if (agentRes.status !== 201) {
      throw new Error(
        `Create roster agent failed (${agentRes.status}): ${JSON.stringify(agentRes.json)}`,
      );
    }
    agentId = agentRes.json.agent.id;

    const chRes = await ctx.api('POST', `/api/workspaces/${workspaceId}/channels`, {
      type: 'planner',
      title: `# Smoke Planner (${adapterId})`,
      plannerAgentId: agentId,
    });
    if (chRes.status !== 201) {
      throw new Error(
        `Create planner channel failed (${chRes.status}): ${JSON.stringify(chRes.json)}`,
      );
    }
    const plannerChannelId = chRes.json.channel.id;

    if (ctx.options.selfTest) {
      ctx.envSetup.setScenario({
        [adapterId]: {
          scenario: 'planner-mcp',
          proposePlan: {
            title: `Smoke Plan (${adapterId})`,
            summary: `Verify Planner MCP + Worktree landing for ${adapterId}`,
            subtasks: [
              {
                id: subtaskId,
                title: `Create ${targetRelPath}`,
                prompt: `[scenario:worktree-edit] [edit:${targetRelPath}] Write smoke module`,
                assigneeRosterId: agentId,
                allowPaths: [targetRelPath],
                verifyCommand: 'node -e "process.exit(0)"',
              },
            ],
          },
        },
      });
    }

    const tProposeStart = performance.now();
    const plannerPrompt = ctx.options.selfTest
      ? `Propose and deliver a single-subtask smoke plan for ${adapterId}`
      : [
          'This is an automated Planner MCP smoke check.',
          '1. Call list_roster_agents to confirm the available roster agent.',
          `2. Call propose_plan with title "Smoke Plan", summary "Minimal worktree smoke check", and EXACTLY 1 subtask:`,
          `   - id: "${subtaskId}"`,
          `   - title: "Write smoke output file"`,
          `   - assigneeRosterId: "${agentId}"`,
          `   - allowPaths: ["${targetRelPath}"]`,
          `   - verifyCommand: "node -e \\"process.exit(0)\\""`,
          `   - prompt: "Create ${targetRelPath} containing: export const smoke = true;\\n"`,
          '3. End your turn immediately after calling propose_plan.',
        ].join('\n');

    const postRes = await ctx.api('POST', `/api/channels/${plannerChannelId}/messages`, {
      content: plannerPrompt,
    });
    if (postRes.status !== 201) {
      throw new Error(
        `Post planner message failed (${postRes.status}): ${JSON.stringify(postRes.json)}`,
      );
    }

    const proposedPlan = await waitUntil(
      async () => {
        const res = await ctx.api('GET', `/api/workspaces/${workspaceId}/plans`);
        if (!res.ok) return null;
        return (res.json?.plans ?? []).find((p) => p.status === 'awaiting_approval') ?? null;
      },
      {
        timeoutMs: ctx.options.timeoutMs,
        intervalMs: 120,
        message: 'Planner did not submit a plan (awaiting_approval) via MCP propose_plan',
      },
    );
    const proposeMs = Math.round(performance.now() - tProposeStart);

    const tExecStart = performance.now();
    const approveRes = await ctx.api('POST', `/api/plans/${proposedPlan.id}/approve`, {
      baselineMode: 'clean_head',
    });
    if (!approveRes.ok) {
      throw new Error(
        `Approve plan failed (${approveRes.status}): ${JSON.stringify(approveRes.json)}`,
      );
    }
    const integrationWorktreePath = approveRes.json?.integrationWorktree?.worktreePath ?? null;
    if (!integrationWorktreePath || !fs.existsSync(integrationWorktreePath)) {
      throw new Error(`Integration worktree not created on disk: ${integrationWorktreePath}`);
    }

    // Wait for subtask execution + planner review_subtask + submit_final_delivery -> ready_to_merge
    const readyDetail = await waitUntil(
      async () => {
        // Auto-approve any unexpected pending permissions so real-CLI runs do not deadlock here
        const perms = await ctx.api('GET', '/api/permissions?status=pending');
        if (perms.ok && Array.isArray(perms.json?.requests)) {
          for (const req of perms.json.requests) {
            await ctx.api('POST', `/api/permissions/${encodeURIComponent(req.requestId)}/resolve`, {
              decision: 'allow_once',
              reason: 'Auto-approved during Planner/Worktree smoke check',
            });
          }
        }
        const detailRes = await ctx.api('GET', `/api/plans/${proposedPlan.id}`);
        if (!detailRes.ok) return null;
        const st = detailRes.json?.plan?.status;
        if (st === 'ready_to_merge') {
          return detailRes.json;
        }
        if (st === 'failed' || st === 'cancelled') {
          throw new Error(`Plan entered terminal status "${st}" before ready_to_merge`);
        }
        return null;
      },
      {
        timeoutMs: Math.max(ctx.options.timeoutMs * 2, 60_000),
        intervalMs: 150,
        message: `Plan ${proposedPlan.id} did not reach ready_to_merge`,
      },
    );
    const executeAndReviewMs = Math.round(performance.now() - tExecStart);

    const firstSubtask = readyDetail.subtasks?.[0];
    if (firstSubtask) {
      const logsRes = await ctx.api('GET', `/api/subtasks/${firstSubtask.id}/logs?tailLines=20`);
      if (logsRes.ok && logsRes.json?.logPath) {
        subtaskLogPath = logsRes.json.logPath;
      }
    }

    const diffRes = await ctx.api('GET', `/api/plans/${proposedPlan.id}/diff`);
    if (!diffRes.ok) {
      throw new Error(`GET /api/plans/${proposedPlan.id}/diff failed (${diffRes.status})`);
    }
    const changedFiles = (diffRes.json?.files ?? []).map((f) => f.path);
    if (changedFiles.length === 0) {
      throw new Error('Plan total diff contains 0 changed files');
    }

    const contractsMod = await import(
      pathToFileURL(path.join(REPO_ROOT, 'packages/contracts/dist/index.js')).href
    );
    const scopedDiff = contractsMod.parsePlanDiffToScopedDiff(
      'ws',
      'git',
      'all_plan',
      diffRes.json,
    );
    for (const file of scopedDiff.files) {
      for (const h of file.hunks) {
        const decRes = await ctx.api(
          'POST',
          `/api/plans/${proposedPlan.id}/hunks/${contractsMod.encodeHunkId(h.hunkKey)}/decision`,
          { decision: 'accepted' },
        );
        if (!decRes.ok)
          throw new Error(`Accept hunk failed (${decRes.status}): ${JSON.stringify(decRes.json)}`);
      }
    }
    const reviewRes = await ctx.api('GET', `/api/plans/${proposedPlan.id}/review`);
    if (
      !reviewRes.ok ||
      !reviewRes.json?.mergeReadiness?.integrationHeadSha ||
      !reviewRes.json?.mergeReadiness?.targetHeadSha
    ) {
      throw new Error(
        `GET /api/plans/${proposedPlan.id}/review failed (${reviewRes.status}): ${JSON.stringify(reviewRes.json)}`,
      );
    }

    const tMergeStart = performance.now();
    const mergeRes = await ctx.api('POST', `/api/plans/${proposedPlan.id}/merge`, {
      strategy: 'merge_commit',
      cleanupWorktrees: true,
      expectedIntegrationHeadSha: reviewRes.json.mergeReadiness.integrationHeadSha,
      expectedTargetHeadSha: reviewRes.json.mergeReadiness.targetHeadSha,
    });
    if (!mergeRes.ok || mergeRes.json?.plan?.status !== 'merged') {
      throw new Error(`Merge plan failed (${mergeRes.status}): ${JSON.stringify(mergeRes.json)}`);
    }
    const mergeMs = Math.round(performance.now() - tMergeStart);

    if (fs.existsSync(integrationWorktreePath)) {
      throw new Error(
        `Integration worktree was not cleaned up after merge: ${integrationWorktreePath}`,
      );
    }

    return makeResult(
      CHECK_NAMES[4],
      'PASS',
      performance.now() - start,
      `propose=${proposeMs}ms, exec+review=${executeAndReviewMs}ms, merge=${mergeMs}ms, files=[${changedFiles.join(', ')}], worktree GC ok`,
      {
        planId: proposedPlan.id,
        proposeMs,
        executeAndReviewMs,
        mergeMs,
        changedFiles,
        mergedCommit: mergeRes.json.mergedCommit ?? null,
        logPath: subtaskLogPath,
      },
    );
  } catch (err) {
    return makeResult(
      CHECK_NAMES[4],
      'FAIL',
      performance.now() - start,
      err instanceof Error ? err.message : String(err),
      { logPath: subtaskLogPath, repoDir },
    );
  } finally {
    ctx.envSetup.setScenario({});
    if (workspaceId) {
      await ctx.api('DELETE', `/api/workspaces/${workspaceId}`).catch(() => {});
    }
    if (agentId) {
      await ctx.api('DELETE', `/api/roster-agents/${agentId}`).catch(() => {});
    }
  }
}

function padRight(str, width) {
  const s = String(str);
  return s.length >= width ? s : s + ' '.repeat(width - s.length);
}

function formatDuration(ms) {
  if (ms < 1000) return `${ms}ms`;
  return `${(ms / 1000).toFixed(2)}s`;
}

function renderHumanReport(report) {
  const lines = [];
  lines.push('');
  lines.push('================================================================================');
  lines.push(
    `Agent Delegate Real-CLI Smoke Report (${report.mode}) — ${report.host.platform}/${report.host.arch} Node ${report.host.nodeVersion}`,
  );
  lines.push(
    `Doctor Ready: ${report.doctorSummary.readyAdapterCount}/${report.doctorSummary.totalAdapterCount} | Supervisor: ${report.doctorSummary.supervisorBackend} | SQLite WAL: ${report.doctorSummary.sqliteWal}`,
  );
  lines.push('================================================================================');
  lines.push(
    `${padRight('Adapter', 13)} ${padRight('Check', 22)} ${padRight('Status', 7)} ${padRight('Time', 9)} Detail`,
  );
  lines.push('-'.repeat(80));

  for (const adapterEntry of report.adapters) {
    for (const chk of adapterEntry.checks) {
      lines.push(
        `${padRight(adapterEntry.adapterId, 13)} ${padRight(chk.name, 22)} ${padRight(chk.status, 7)} ${padRight(formatDuration(chk.durationMs), 9)} ${chk.detail}`,
      );
      if (chk.status === 'FAIL') {
        if (chk.logPath) {
          lines.push(`    -> logPath:    ${chk.logPath}`);
        }
        if (chk.stderrPath) {
          lines.push(`    -> stderrPath: ${chk.stderrPath}`);
        }
        if (chk.stderrTail) {
          const indented = chk.stderrTail
            .split('\n')
            .map((l) => `    | ${l}`)
            .join('\n');
          lines.push(`    -> stderr tail:\n${indented}`);
        }
      }
    }
    lines.push('-'.repeat(80));
  }

  lines.push(
    `Totals: PASS=${report.totals.pass}  FAIL=${report.totals.fail}  SKIP=${report.totals.skip}  Duration=${formatDuration(report.durationMs)}`,
  );
  if (report.statePreserved) {
    lines.push(`Preserved stateDir & logs: ${report.tempRoot}`);
  } else if (report.totals.fail > 0) {
    lines.push(
      'Tip: re-run with --keep-state to preserve temporary stateDir and raw CLI logs on disk.',
    );
  }
  lines.push('');
  return lines.join('\n');
}

async function main() {
  let options;
  try {
    options = parseArgs(process.argv.slice(2));
  } catch (err) {
    process.stderr.write(`Error: ${err instanceof Error ? err.message : String(err)}\n\n`);
    printUsage(process.stderr);
    process.exit(2);
  }

  if (options.help) {
    printUsage(process.stdout);
    process.exit(0);
  }

  if (!fs.existsSync(DAEMON_DIST_INDEX)) {
    process.stderr.write(
      `Compiled daemon not found at ${DAEMON_DIST_INDEX}.\nPlease run "pnpm -r build" first.\n`,
    );
    process.exit(1);
  }

  const daemonMod = await import(pathToFileURL(DAEMON_DIST_INDEX).href);
  const { startDaemonRuntime, m5ConfigureServer } = daemonMod;
  if (typeof startDaemonRuntime !== 'function' || typeof m5ConfigureServer !== 'function') {
    throw new Error(
      'Compiled @agent-delegate/daemon does not export startDaemonRuntime/m5ConfigureServer.',
    );
  }

  const overallStart = performance.now();
  const tempRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'ad-real-cli-smoke-'));
  const stateDir = path.join(tempRoot, 'state');
  const envSetup = options.selfTest
    ? buildSelfTestEnvironment(tempRoot)
    : await buildRealEnvironment(tempRoot, options.adapters);

  let handle = null;
  let bundle = null;
  let abortedBySignal = false;

  const cleanup = async () => {
    if (handle !== null) {
      const h = handle;
      handle = null;
      await h.shutdown().catch(() => {});
    }
    await envSetup.close?.().catch(() => {});
    if (!options.keepState) {
      try {
        fs.rmSync(tempRoot, { recursive: true, force: true });
      } catch {
        // Best-effort temp cleanup.
      }
    }
  };

  const onSignal = (sig) => {
    abortedBySignal = true;
    process.stderr.write(`\n[real-cli-smoke] Caught ${sig}, shutting down isolated daemon...\n`);
    void cleanup().finally(() => process.exit(130));
  };
  process.on('SIGINT', onSignal);
  process.on('SIGTERM', onSignal);

  try {
    const innerConfigure = m5ConfigureServer({
      env: envSetup.env,
      ...(envSetup.userHomeDir ? { userHomeDir: envSetup.userHomeDir } : {}),
      wakeupDebounceMs: options.selfTest ? 40 : 120,
    });

    handle = await startDaemonRuntime({
      stateDir,
      host: '127.0.0.1',
      port: 0,
      env: envSetup.env,
      configureServer: (serveCtx) => {
        const res = innerConfigure(serveCtx);
        bundle = res.bundle;
        return res;
      },
    });

    const api = createApiClient(handle.address.baseUrl, handle.daemonToken);

    // Run fresh Doctor scan once for all selected adapters
    const doctorRes = await api('POST', '/api/doctor/scan', {
      includeQuota: true,
      timeoutMs: Math.min(options.timeoutMs, 30_000),
    });
    if (!doctorRes.ok) {
      throw new Error(
        `POST /api/doctor/scan failed (HTTP ${doctorRes.status}): ${JSON.stringify(doctorRes.json)}`,
      );
    }
    const doctorReport = doctorRes.json;

    const ctx = {
      options,
      tempRoot,
      stateDir,
      envSetup,
      handle,
      bundle,
      api,
    };

    const adapterReports = [];
    for (const adapterId of options.adapters) {
      if (abortedBySignal) break;
      const checks = [];
      const c1 = await runCheck1Doctor(adapterId, doctorReport);
      checks.push(c1.result);

      if (!c1.readyForTests) {
        const skipReason =
          c1.result.status === 'SKIP'
            ? `Skipped (${c1.result.detail})`
            : 'Skipped because doctor check failed';
        for (const checkName of CHECK_NAMES.slice(1)) {
          checks.push(makeResult(checkName, 'SKIP', 0, skipReason));
        }
      } else {
        checks.push(await runCheck2StreamAndThinking(ctx, adapterId));
        checks.push(await runCheck3PersistentPool(ctx, adapterId, c1.adapterStatus));
        checks.push(await runCheck4SandboxPermission(ctx, adapterId, c1.adapterStatus));
        checks.push(await runCheck5PlannerAndWorktree(ctx, adapterId, c1.adapterStatus));
      }

      adapterReports.push({
        adapterId,
        installed: Boolean(c1.adapterStatus?.installed),
        authStatus: c1.adapterStatus?.authStatus ?? 'unknown',
        version: c1.adapterStatus?.version ?? null,
        checks,
      });
    }

    const totals = { pass: 0, fail: 0, skip: 0 };
    for (const ar of adapterReports) {
      for (const chk of ar.checks) {
        if (chk.status === 'PASS') totals.pass += 1;
        else if (chk.status === 'FAIL') totals.fail += 1;
        else totals.skip += 1;
      }
    }

    const readyAdapterCount =
      doctorReport.readyAdapterCount ??
      doctorReport.adapters.filter((a) => a.installed && a.authStatus === 'authenticated').length;
    const totalAdapterCount = doctorReport.totalAdapterCount ?? doctorReport.adapters.length;
    const unexpectedSkipCount = adapterReports.reduce(
      (acc, ar) =>
        acc +
        ar.checks.filter(
          (chk) => chk.status === 'SKIP' && !chk.detail.startsWith('SKIP (by capability:'),
        ).length,
      0,
    );
    const expectedReady =
      options.adapters.length === ALL_ADAPTERS.length
        ? ALL_ADAPTERS.length
        : options.adapters.length;
    const selfTestPassed =
      !options.selfTest || (readyAdapterCount >= expectedReady && unexpectedSkipCount === 0);

    const report = {
      ok: totals.fail === 0 && selfTestPassed,
      mode: options.selfTest ? 'self-test (fake-cli)' : 'real-cli',
      timestamp: new Date().toISOString(),
      durationMs: Math.round(performance.now() - overallStart),
      tempRoot,
      stateDir,
      statePreserved: options.keepState,
      host: doctorReport.host,
      doctorSummary: {
        ok: doctorReport.ok,
        supervisorBackend: doctorReport.supervisorBackend,
        sqliteWal: doctorReport.sqliteWal,
        gitInstalled: Boolean(doctorReport.git?.installed),
        readyAdapterCount,
        totalAdapterCount,
      },
      totals,
      adapters: adapterReports,
    };

    if (options.json) {
      process.stdout.write(`${JSON.stringify(report, null, 2)}\n`);
    } else {
      process.stdout.write(renderHumanReport(report));
    }

    await cleanup();
    process.off('SIGINT', onSignal);
    process.off('SIGTERM', onSignal);
    process.exit(report.ok ? 0 : 1);
  } catch (err) {
    await cleanup();
    process.off('SIGINT', onSignal);
    process.off('SIGTERM', onSignal);
    const msg = err instanceof Error ? err.stack || err.message : String(err);
    if (options.json) {
      process.stdout.write(
        `${JSON.stringify({ ok: false, error: err instanceof Error ? err.message : String(err) }, null, 2)}\n`,
      );
    } else {
      process.stderr.write(`[real-cli-smoke] Fatal error: ${msg}\n`);
    }
    process.exit(1);
  }
}

void main();
