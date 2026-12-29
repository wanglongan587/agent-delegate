// Scripted Pi RPC mode for fake-pi (`--mode rpc`). Test-only: it proves the daemon's contract
// (framing, correlation, approval envelope handling, lifecycle, abort/crash), NOT real Pi behavior.
//
// Observation points (all optional env vars):
//   FAKE_PI_STDIN_LOG   every stdin line received, verbatim (observation point S)
//   FAKE_PI_EXEC_LOG    one JSON line per ACTUALLY executed tool call (observation point X)
//   FAKE_PI_SPAWN_LOG   one JSON line per process start
//   FAKE_PI_RPC_SCRIPT  path to a JSON script: { options: {...}, turns: [{ promptResponse, autoEnd, steps: [...] }] }
import crypto from 'node:crypto';
import fs from 'node:fs';
import net from 'node:net';
import path from 'node:path';
import { pathToFileURL } from 'node:url';
import {
  buildMakerReviewReply,
  ensurePrivateDirSync,
  executePlannerMcpTurn,
  extractMemoryFacts,
  generateSafeSessionId,
  resolveScenario,
  resolveWorktreeEditSpec,
  stripScenarioMarkers,
  writeStreamChunk,
} from './scenario-controller.mjs';
import { callMcpTool, resolveMcpServerFromConfigs } from './mcp-http-client.mjs';

function appendLine(file, text) {
  if (typeof file !== 'string' || file.length === 0) {
    return;
  }
  try {
    fs.appendFileSync(file, `${text}\n`, 'utf8');
  } catch {
    // Best effort observation log.
  }
}

function transformSessionFile(file, mode) {
  if (mode === 'upperDrive') {
    return file.replace(
      /^([A-Za-z]):/,
      (_m, d) => `${d === d.toUpperCase() ? d.toLowerCase() : d.toUpperCase()}:`,
    );
  }
  if (mode === 'forwardSlash') {
    return file.replace(/\\/g, '/');
  }
  return file;
}

function loadScript() {
  const p = process.env.FAKE_PI_RPC_SCRIPT;
  if (typeof p !== 'string' || p.length === 0) {
    return { options: {}, turns: [] };
  }
  try {
    const parsed = JSON.parse(fs.readFileSync(p, 'utf8'));
    return {
      options: parsed.options ?? {},
      turns: Array.isArray(parsed.turns) ? parsed.turns : [],
    };
  } catch (err) {
    process.stderr.write(`[fake-pi] failed to load RPC script: ${err.message}\n`);
    return { options: {}, turns: [] };
  }
}

function sleep(ms, signal) {
  return new Promise((resolve) => {
    if (signal?.aborted) {
      resolve();
      return;
    }
    const t = setTimeout(resolve, ms);
    signal?.addEventListener(
      'abort',
      () => {
        clearTimeout(t);
        resolve();
      },
      { once: true },
    );
  });
}

function loadSessionMemory(sessionFilePath) {
  if (!sessionFilePath || !fs.existsSync(sessionFilePath)) {
    return { headerId: null, userPrompts: [], facts: [], resumeMemoryEnabled: false };
  }
  try {
    const raw = fs.readFileSync(sessionFilePath, 'utf8');
    let headerId = null;
    let resumeMemoryEnabled = false;
    const userPrompts = [];
    const facts = [];
    for (const line of raw.split('\n')) {
      const trimmed = line.trim();
      if (!trimmed) continue;
      let entry;
      try {
        entry = JSON.parse(trimmed);
      } catch {
        continue;
      }
      if (entry && entry.type === 'session' && typeof entry.id === 'string') {
        headerId = entry.id;
      } else if (
        entry &&
        entry.type === 'custom' &&
        entry.customType === 'resume_memory' &&
        entry.enabled === true
      ) {
        resumeMemoryEnabled = true;
      } else if (entry && entry.type === 'message' && entry.message?.role === 'user') {
        const text = Array.isArray(entry.message.content)
          ? entry.message.content
              .map((c) => (c?.type === 'text' && typeof c.text === 'string' ? c.text : ''))
              .join('\n')
          : typeof entry.message.content === 'string'
            ? entry.message.content
            : '';
        if (text.trim().length > 0) {
          userPrompts.push(text.trim());
          for (const f of extractMemoryFacts(text)) {
            if (!facts.includes(f)) facts.push(f);
          }
        }
      }
    }
    return { headerId, userPrompts, facts, resumeMemoryEnabled };
  } catch {
    return { headerId: null, userPrompts: [], facts: [], resumeMemoryEnabled: false };
  }
}

function defaultTurnForPrompt(promptText, sessionState) {
  const mixed = /PI_SMOKE_MIXED:([^|\s]+)\|([^\s]+)/.exec(promptText);
  if (mixed) {
    const p1 = path.resolve(process.cwd(), mixed[1]);
    const p2 = path.resolve(process.cwd(), mixed[2]);
    return {
      promptResponse: 'started',
      steps: [
        {
          type: 'tool',
          id: 'smoke-mixed-1',
          name: 'write',
          args: { path: p1, content: 'blocked\n' },
          effect: { writeFile: { path: p1, content: 'blocked\n' } },
        },
        {
          type: 'tool',
          id: 'smoke-mixed-2',
          name: 'write',
          args: { path: p2, content: 'sibling-ok\n' },
          effect: { writeFile: { path: p2, content: 'sibling-ok\n' } },
        },
        { type: 'text', text: 'DONE' },
      ],
    };
  }
  const writeMatch = /PI_SMOKE_WRITE:([^\s]+)/.exec(promptText);
  if (writeMatch) {
    const target = path.resolve(process.cwd(), writeMatch[1]);
    return {
      promptResponse: 'started',
      steps: [
        {
          type: 'tool',
          id: 'smoke-write-1',
          name: 'write',
          args: { path: target, content: 'smoke-approved\n' },
          effect: { writeFile: { path: target, content: 'smoke-approved\n' } },
        },
        { type: 'text', text: 'DONE' },
      ],
    };
  }
  if (promptText.includes('[scenario:permission-hang]')) {
    return {
      promptResponse: 'started',
      steps: [
        {
          type: 'tool',
          id: 'smoke-perm-1',
          name: 'bash',
          args: { command: 'git push --help' },
        },
        { type: 'text', text: 'DONE' },
      ],
    };
  }
  const resolved = resolveScenario({
    adapterId: 'pi',
    prompt: promptText,
    turnIndex: sessionState.userPrompts.length,
    env: process.env,
  });
  const scenario =
    !resolved.hasExplicitScenario && sessionState.resumeMemoryEnabled
      ? 'resume-memory'
      : resolved.scenario;
  if (scenario === 'resume-memory') {
    const cleaned = stripScenarioMarkers(promptText);
    const newFacts = extractMemoryFacts(cleaned);
    let reply;
    if (sessionState.userPrompts.length === 0) {
      const summary = newFacts.length > 0 ? newFacts.join(', ') : cleaned || 'nothing';
      reply = `Remembered for session ${sessionState.sessionId}: ${summary}`;
    } else if (sessionState.facts.length > 0) {
      reply = `Recalled from session ${sessionState.sessionId}: ${sessionState.facts.join(', ')} | prior: ${sessionState.userPrompts.join(' ; ')}`;
    } else {
      reply = `Recalled from session ${sessionState.sessionId}: ${sessionState.userPrompts.join(' ; ')}`;
    }
    sessionState.resumeMemoryEnabled = true;
    sessionState.userPrompts.push(cleaned || promptText);
    for (const f of newFacts) {
      if (!sessionState.facts.includes(f)) sessionState.facts.push(f);
    }
    return {
      promptResponse: 'started',
      markResumeMemory: true,
      steps: [
        { type: 'thinking', text: 'Analyzing session history...' },
        { type: 'text', text: reply },
      ],
    };
  }
  if (scenario === 'planner-mcp' || scenario === 'tier1-delegate') {
    return {
      promptResponse: 'started',
      plannerMcp: {
        promptText,
        scenarioCfg: resolved,
      },
      steps: [],
    };
  }
  if (scenario === 'worktree-edit') {
    const spec = resolveWorktreeEditSpec(promptText, resolved);
    const target = path.resolve(process.cwd(), spec.relPath);
    return {
      promptResponse: 'started',
      steps: [
        {
          type: 'tool',
          id: 'smoke-worktree-edit-1',
          name: 'write',
          args: { path: target, content: spec.content },
          effect: { writeFile: { path: target, content: spec.content } },
        },
        { type: 'text', text: `Updated ${spec.relPath}` },
      ],
    };
  }
  if (scenario === 'maker-review') {
    return {
      promptResponse: 'started',
      steps: [{ type: 'text', text: buildMakerReviewReply(promptText, resolved) }],
    };
  }
  if (scenario === 'happy-chat') {
    const cleaned = stripScenarioMarkers(promptText);
    return {
      promptResponse: 'started',
      steps: [
        { type: 'thinking', text: 'Analyzing request...' },
        {
          type: 'text',
          text: cleaned.length > 0 ? `Hello from fake-pi! Echo: ${cleaned}` : 'Hello from fake-pi!',
        },
      ],
    };
  }
  return {};
}

function builtinSelftestTurn() {
  return {
    promptResponse: 'started',
    steps: [
      {
        type: 'tool',
        id: 'selftest-call-1',
        name: 'agent_delegate_selftest_count',
        args: {},
        output: 'agent-delegate-selftest-count:{n}',
      },
      {
        type: 'tool',
        id: 'selftest-call-2',
        name: 'agent_delegate_selftest_count',
        args: {},
        output: 'agent-delegate-selftest-count:{n}',
      },
      { type: 'text', text: 'selftest done' },
    ],
  };
}

export async function runRpcMode(opts) {
  const script = loadScript();
  const options = script.options;
  const turnsCfg = script.turns;
  const sessionPath = path.resolve(
    opts.session ?? path.join(process.cwd(), 'fake-pi-rpc-session.jsonl'),
  );
  const loadedMemory = loadSessionMemory(sessionPath);
  const sessionId = loadedMemory.headerId ?? generateSafeSessionId('pi_sess');
  const sessionMemory = {
    sessionId,
    userPrompts: [...loadedMemory.userPrompts],
    facts: [...loadedMemory.facts],
    resumeMemoryEnabled: loadedMemory.resumeMemoryEnabled,
  };
  const isSelftest =
    typeof opts.model === 'string' && opts.model.includes('agent-delegate-selftest');
  const modelId = typeof opts.model === 'string' ? opts.model : 'fake/model';
  const slash = modelId.indexOf('/');
  const model = {
    id: slash === -1 ? modelId : modelId.slice(slash + 1),
    provider: slash === -1 ? 'fake-pi' : modelId.slice(0, slash),
    name: modelId,
  };

  appendLine(
    process.env.FAKE_PI_SPAWN_LOG,
    JSON.stringify({ pid: process.pid, argv: process.argv.slice(2) }),
  );

  const handlers = { tool_call: [], session_start: [] };
  const api = {
    on(evt, fn) {
      (handlers[evt] ??= []).push(fn);
    },
    registerTool() {},
    registerProvider() {},
    registerCommand() {},
  };

  const dialogs = new Map();
  let executedCount = 0;
  let turnNo = 0;
  let turnPromise = null;
  let currentAbort = null;
  let sessionHeaderWritten = false;
  let stdinEnded = false;
  const keepAlive = setInterval(() => {}, 10_000);

  const out = (obj) => writeStreamChunk(process.stdout, `${JSON.stringify(obj)}\n`);
  const outRaw = (line) => writeStreamChunk(process.stdout, `${line}\n`);

  const ctxFor = (signal) => ({
    hasUI: true,
    mode: 'rpc',
    signal,
    ui: {
      async confirm(title, message, o) {
        const cSignal = o?.signal ?? signal;
        if (cSignal?.aborted) {
          return false;
        }
        const id = crypto.randomUUID();
        const waiter = new Promise((resolve) => {
          dialogs.set(id, resolve);
          cSignal?.addEventListener(
            'abort',
            () => {
              dialogs.delete(id);
              resolve({ cancelled: true });
            },
            { once: true },
          );
        });
        await out({ type: 'extension_ui_request', id, method: 'confirm', title, message });
        if (options.exitAfterConfirmRequest === true) {
          process.exit(3);
        }
        const res = await waiter;
        return res?.confirmed === true;
      },
      async notify(message, level) {
        await out({
          type: 'extension_ui_request',
          id: crypto.randomUUID(),
          method: 'notify',
          message,
          notifyType: level ?? 'info',
        });
      },
    },
  });

  // --- network observation control (only ever active in the test-only positive control) ---
  if (process.env.FAKE_PI_ATTEMPT_NETWORK === '1' && process.env.PI_OFFLINE !== '1') {
    const proxy = process.env.HTTPS_PROXY ?? process.env.https_proxy;
    if (typeof proxy === 'string' && proxy.length > 0) {
      try {
        const u = new URL(proxy);
        await new Promise((resolve) => {
          const s = net.connect({ host: u.hostname, port: Number(u.port) }, () => {
            s.destroy();
            resolve();
          });
          s.on('error', () => resolve());
          setTimeout(resolve, 2000).unref?.();
        });
      } catch {
        // ignore
      }
    }
  }

  // --- extension host ---
  let builtinMcpEnabled = false;
  let mcpServer = null;
  if (options.skipExtensions !== true) {
    for (const ext of opts.extensions ?? []) {
      if (ext === 'builtin:mcp') {
        builtinMcpEnabled = true;
        continue;
      }
      try {
        const mod = await import(pathToFileURL(path.resolve(ext)).href);
        if (typeof mod.default === 'function') {
          await mod.default(api);
        }
      } catch (err) {
        process.stderr.write(
          `[fake-pi] warning: failed to load extension ${ext}: ${err?.message ?? err}\n`,
        );
      }
    }
    if (builtinMcpEnabled && !opts.noMcp && typeof process.env.PI_CODING_AGENT_DIR === 'string') {
      const mcpJsonPath = path.join(path.resolve(process.env.PI_CODING_AGENT_DIR), 'mcp.json');
      mcpServer = resolveMcpServerFromConfigs([mcpJsonPath], 'agent-delegate');
      if (!mcpServer && fs.existsSync(mcpJsonPath)) {
        try {
          const parsed = JSON.parse(fs.readFileSync(mcpJsonPath, 'utf8'));
          const entry = parsed?.mcpServers?.['agent-delegate'];
          const url = entry?.env?.AGENT_DELEGATE_MCP_URL;
          const token = entry?.env?.AGENT_DELEGATE_MCP_TOKEN;
          if (
            typeof url === 'string' &&
            url.length > 0 &&
            typeof token === 'string' &&
            token.length > 0
          ) {
            mcpServer = {
              name: 'agent-delegate',
              url,
              headers: { Authorization: `Bearer ${token}` },
            };
          }
        } catch {
          // ignore malformed mcp.json
        }
      }
    }
    for (const fn of handlers.session_start) {
      try {
        await fn({ type: 'session_start', reason: 'startup' }, ctxFor(undefined));
      } catch (err) {
        process.stderr.write(`[fake-pi] session_start handler failed: ${err?.message ?? err}\n`);
      }
    }
  }

  function ensureSessionHeader(promptText, markResumeMemory = false) {
    ensurePrivateDirSync(path.dirname(sessionPath));
    const lines = [];
    if (!sessionHeaderWritten && !fs.existsSync(sessionPath)) {
      lines.push(
        JSON.stringify({
          type: 'session',
          version: 3,
          id: sessionId,
          timestamp: new Date().toISOString(),
          cwd: process.cwd(),
        }),
      );
    }
    sessionHeaderWritten = true;
    if (markResumeMemory) {
      lines.push(
        JSON.stringify({
          type: 'custom',
          customType: 'resume_memory',
          enabled: true,
          timestamp: new Date().toISOString(),
        }),
      );
    }
    lines.push(
      JSON.stringify({
        type: 'message',
        timestamp: new Date().toISOString(),
        message: {
          role: 'user',
          content: [{ type: 'text', text: stripScenarioMarkers(promptText) }],
        },
      }),
    );
    fs.appendFileSync(sessionPath, `${lines.join('\n')}\n`, { encoding: 'utf8', mode: 0o600 });
  }

  async function execTool(step, ac) {
    const toolCallId = step.id ?? '';
    const toolName = step.name ?? 'bash';
    const args = step.args ?? {};
    if (step.noStart !== true) {
      await out({ type: 'tool_execution_start', toolCallId, toolName, args });
    }
    let blocked = null;
    if (step.skipHook !== true) {
      for (const fn of handlers.tool_call) {
        const r = await fn(
          { type: 'tool_call', toolCallId, toolName, input: args },
          ctxFor(ac.signal),
        );
        if (r && r.block === true) {
          blocked = r;
          break;
        }
      }
    }
    if (blocked === null && ac.signal.aborted) {
      blocked = { reason: 'Aborted before execution.' };
    }
    if (blocked !== null) {
      await out({
        type: 'tool_execution_end',
        toolCallId,
        toolName,
        result: { content: [{ type: 'text', text: blocked.reason ?? 'blocked' }] },
        isError: true,
      });
      return;
    }
    executedCount += 1;
    appendLine(process.env.FAKE_PI_EXEC_LOG, JSON.stringify({ toolCallId, toolName, args }));
    if (step.effect?.writeFile) {
      try {
        fs.mkdirSync(path.dirname(step.effect.writeFile.path), { recursive: true });
        fs.writeFileSync(
          step.effect.writeFile.path,
          step.effect.writeFile.content ?? 'ran',
          'utf8',
        );
      } catch (err) {
        process.stderr.write(`[fake-pi] effect failed: ${err?.message ?? err}\n`);
      }
    }
    const outputText = String(step.output ?? 'ok').replace('{n}', String(executedCount));
    await out({
      type: 'tool_execution_update',
      toolCallId,
      toolName,
      args,
      partialResult: { content: [{ type: 'text', text: 'running' }] },
    });
    if (step.noEnd === true) {
      return;
    }
    await out({
      type: 'tool_execution_end',
      toolCallId,
      toolName,
      result: { content: [{ type: 'text', text: outputText }] },
      isError: step.fail === true,
      durationMs: 5,
    });
  }

  async function runTurn(turnCfg, promptText, ac) {
    const usage = {
      input: 100,
      output: 36,
      cacheRead: 10,
      cacheWrite: 0,
      totalTokens: 146,
      cost: { total: 0.0014 },
    };
    await out({ type: 'agent_start' });
    await out({ type: 'turn_start' });
    const bg = [];
    let text = '';
    if (turnCfg.plannerMcp) {
      let mcpSeq = 0;
      const gatedCallMcpTool = async (callArgs) => {
        const toolCallId = `mcp_pln_${++mcpSeq}`;
        const toolName = `mcp__agent_delegate__${callArgs.toolName}`;
        const args = callArgs.arguments ?? {};
        await out({ type: 'tool_execution_start', toolCallId, toolName, args });
        let blocked = null;
        for (const fn of handlers.tool_call) {
          const r = await fn(
            { type: 'tool_call', toolCallId, toolName, input: args },
            ctxFor(ac.signal),
          );
          if (r && r.block === true) {
            blocked = r;
            break;
          }
        }
        if (blocked !== null) {
          await out({
            type: 'tool_execution_end',
            toolCallId,
            toolName,
            result: { content: [{ type: 'text', text: blocked.reason ?? 'blocked' }] },
            isError: true,
          });
          return { ok: false, message: blocked.reason ?? 'blocked', structuredContent: null };
        }
        executedCount += 1;
        appendLine(process.env.FAKE_PI_EXEC_LOG, JSON.stringify({ toolCallId, toolName, args }));
        const res = await callMcpTool(callArgs);
        await out({
          type: 'tool_execution_end',
          toolCallId,
          toolName,
          result: {
            content: [
              { type: 'text', text: JSON.stringify(res.structuredContent ?? res.message ?? {}) },
            ],
          },
          isError: !res.ok,
          durationMs: 5,
        });
        return res;
      };
      await out({
        type: 'message_update',
        assistantMessageEvent: {
          type: 'thinking_delta',
          contentIndex: 0,
          delta: 'Executing Planner MCP turn...',
        },
      });
      const res = await executePlannerMcpTurn({
        prompt: turnCfg.plannerMcp.promptText,
        scenarioCfg: turnCfg.plannerMcp.scenarioCfg,
        mcpServer,
        callMcpTool: gatedCallMcpTool,
        clientName: 'fake-pi',
        signal: ac.signal,
      });
      text += res.replyText;
      await out({
        type: 'message_update',
        assistantMessageEvent: { type: 'text_delta', contentIndex: 0, delta: res.replyText },
      });
    }
    for (const step of turnCfg.steps ?? []) {
      if (ac.signal.aborted) {
        break;
      }
      switch (step.type) {
        case 'tool': {
          const p = execTool(step, ac);
          if (step.bg === true) {
            bg.push(p.catch(() => {}));
          } else {
            await p;
          }
          break;
        }
        case 'thinking':
          await out({
            type: 'message_update',
            assistantMessageEvent: {
              type: 'thinking_delta',
              contentIndex: 0,
              delta: step.text ?? '',
            },
          });
          break;
        case 'text':
          text += step.text ?? '';
          await out({
            type: 'message_update',
            assistantMessageEvent: { type: 'text_delta', contentIndex: 0, delta: step.text ?? '' },
          });
          break;
        case 'emit':
          await out(step.record);
          break;
        case 'raw':
          await outRaw(step.line ?? '');
          break;
        case 'bigline': {
          const bytes = Number(step.bytes ?? 5 * 1024 * 1024);
          await outRaw(
            JSON.stringify({
              type: 'message_update',
              assistantMessageEvent: {
                type: 'thinking_delta',
                contentIndex: 0,
                delta: 'x'.repeat(bytes),
              },
            }),
          );
          break;
        }
        case 'flood': {
          for (let i = 0; i < Number(step.count ?? 10_000); i += 1) {
            await out({
              type: 'message_update',
              assistantMessageEvent: { type: 'thinking_delta', contentIndex: 0, delta: 'f' },
            });
          }
          break;
        }
        case 'ui': {
          const req = {
            type: 'extension_ui_request',
            id: crypto.randomUUID(),
            ...(step.request ?? {}),
          };
          await out(req);
          break;
        }
        case 'delay':
          await sleep(Number(step.ms ?? 10), ac.signal);
          break;
        case 'hang':
          await new Promise((resolve) => {
            if (ac.signal.aborted) {
              resolve();
              return;
            }
            ac.signal.addEventListener('abort', resolve, { once: true });
          });
          break;
        case 'exit':
          process.exit(Number(step.code ?? 0));
          break;
        case 'crash':
          process.stderr.write('[fake-pi] simulated RPC crash\n');
          process.exit(Number(step.code ?? 1));
          break;
        case 'agent_end':
          await out({
            type: 'agent_end',
            messages: [
              { role: 'user', content: [{ type: 'text', text: promptText }] },
              {
                role: 'assistant',
                content: [],
                stopReason: step.stopReason ?? 'stop',
                ...(step.errorMessage ? { errorMessage: step.errorMessage } : {}),
                usage,
              },
            ],
          });
          break;
        case 'settled':
          await out({ type: 'agent_settled', aborted: step.aborted === true });
          break;
        default:
          break;
      }
    }
    await Promise.allSettled(bg);
    if (turnCfg.autoEnd !== false || ac.signal.aborted) {
      const aborted = ac.signal.aborted;
      const stopReason = aborted ? 'aborted' : (turnCfg.stopReason ?? 'stop');
      const msg = {
        role: 'assistant',
        content: text ? [{ type: 'text', text }] : [],
        model: modelId,
        usage,
        stopReason,
        ...(turnCfg.errorMessage ? { errorMessage: turnCfg.errorMessage } : {}),
        timestamp: Date.now(),
      };
      await out({ type: 'message_end', message: msg });
      await out({ type: 'turn_end', message: msg, toolResults: [] });
      if (turnCfg.extraTurnEnd === true) {
        await out({ type: 'turn_end', message: msg, toolResults: [] });
      }
      await out({
        type: 'agent_end',
        messages: [{ role: 'user', content: [{ type: 'text', text: promptText }] }, msg],
      });
      if (turnCfg.doubleAgentEnd === true) {
        await out({
          type: 'agent_end',
          messages: [{ role: 'user', content: [{ type: 'text', text: promptText }] }, msg],
        });
      }
      try {
        fs.appendFileSync(
          sessionPath,
          `${JSON.stringify({ type: 'message', timestamp: new Date().toISOString(), message: { role: 'assistant', content: [{ type: 'text', text }] } })}\n`,
          'utf8',
        );
      } catch {
        // ignore
      }
      if (currentAbort === ac) {
        currentAbort = null;
      }
      if (options.suppressSettled !== true) {
        await out({ type: 'agent_settled', aborted });
      }
      if (turnCfg.doubleSettled === true) {
        await out({ type: 'agent_settled', aborted });
      }
      if (
        typeof turnCfg.emitLateSettledAfterMs === 'number' &&
        turnCfg.emitLateSettledAfterMs >= 0
      ) {
        setTimeout(() => {
          void out({ type: 'agent_settled', aborted: turnCfg.lateSettledAborted === true });
        }, turnCfg.emitLateSettledAfterMs).unref?.();
      }
    }
  }

  function startTurn(turnCfg, promptText) {
    const ac = new AbortController();
    currentAbort = ac;
    const p = (async () => {
      try {
        await runTurn(turnCfg, promptText, ac);
      } catch (err) {
        process.stderr.write(`[fake-pi] turn crashed: ${err?.stack ?? err}\n`);
      } finally {
        if (currentAbort === ac) {
          currentAbort = null;
        }
      }
    })();
    turnPromise = p;
    return p;
  }

  async function respond(id, command, success, data, error) {
    const base = { type: 'response', command, success, ...(id !== undefined ? { id } : {}) };
    const rec = {
      ...base,
      ...(data !== undefined ? { data } : {}),
      ...(error !== undefined ? { error } : {}),
    };
    await out(rec);
    if (options.duplicateResponses === true) {
      await out(rec);
    }
  }

  async function handleCommand(cmd) {
    switch (cmd.type) {
      case 'get_state': {
        const reuseOv = turnNo > 0 && options.reuseGetState ? options.reuseGetState : null;
        const delayMs = reuseOv?.delayMs ?? options.getStateDelayMs;
        if (delayMs) {
          await sleep(Number(delayMs));
        }
        if (reuseOv?.hang === true) {
          return;
        }
        if (reuseOv?.emitLateSettled === true) {
          await out({ type: 'agent_settled', aborted: reuseOv.lateSettledAborted === true });
        }
        if (options.getStateFail === true || reuseOv?.fail === true) {
          await respond(cmd.id, 'get_state', false, undefined, 'get_state failed (injected)');
          return;
        }
        const sessionFile =
          typeof reuseOv?.sessionFileOverride === 'string'
            ? reuseOv.sessionFileOverride
            : typeof options.sessionFileOverride === 'string'
              ? options.sessionFileOverride
              : transformSessionFile(sessionPath, options.sessionFileTransform);
        await respond(cmd.id, 'get_state', true, {
          ...(options.omitModel === true ? {} : { model }),
          thinkingLevel: 'medium',
          isStreaming: reuseOv?.isStreaming ?? currentAbort !== null,
          isCompacting: reuseOv?.isCompacting ?? false,
          steeringMode: 'all',
          followUpMode: 'one-at-a-time',
          sessionFile,
          sessionId,
          messageCount: 0,
          pendingMessageCount: reuseOv?.pendingMessageCount ?? 0,
        });
        return;
      }
      case 'prompt': {
        const promptText = typeof cmd.message === 'string' ? cmd.message : '';
        const cfg = isSelftest
          ? builtinSelftestTurn()
          : (turnsCfg[turnNo] ?? defaultTurnForPrompt(promptText, sessionMemory));
        turnNo += 1;
        const pr = cfg.promptResponse ?? 'started';
        if (pr === 'none') {
          return;
        }
        if (pr === 'fail') {
          await respond(cmd.id, 'prompt', false, undefined, 'prompt rejected (injected)');
          return;
        }
        if (pr === 'handled' || pr === 'queued') {
          await respond(cmd.id, 'prompt', true, { disposition: pr });
          return;
        }
        ensureSessionHeader(promptText, cfg.markResumeMemory === true);
        if (pr === 'afterSettled') {
          await startTurn(cfg, promptText);
          await respond(cmd.id, 'prompt', true, { disposition: 'started' });
          return;
        }
        if (typeof pr === 'object' && pr !== null && typeof pr.delayMs === 'number') {
          const t = startTurn(cfg, promptText);
          await sleep(pr.delayMs);
          await respond(cmd.id, 'prompt', true, { disposition: 'started' });
          void t;
          return;
        }
        await respond(cmd.id, 'prompt', true, { disposition: 'started' });
        startTurn(cfg, promptText);
        return;
      }
      case 'clear_queue':
        await respond(cmd.id, 'clear_queue', true, { steering: [], followUp: [] });
        return;
      case 'abort': {
        if (options.ignoreAbort === true) {
          return;
        }
        const ac = currentAbort;
        if (ac !== null) {
          ac.abort();
          await turnPromise;
        }
        await respond(cmd.id, 'abort', true);
        return;
      }
      case 'extension_ui_response': {
        const waiter = dialogs.get(cmd.id);
        if (waiter !== undefined) {
          dialogs.delete(cmd.id);
          waiter(cmd);
        }
        return;
      }
      default:
        await respond(
          cmd.id,
          String(cmd.type ?? 'unknown'),
          false,
          undefined,
          `Unsupported command: ${String(cmd.type)}`,
        );
    }
  }

  let buffer = '';
  const onLine = (line) => {
    appendLine(process.env.FAKE_PI_STDIN_LOG, line);
    const trimmed = line.replace(/\r$/, '');
    if (trimmed.trim().length === 0) {
      return;
    }
    let cmd;
    try {
      cmd = JSON.parse(trimmed);
    } catch (err) {
      void out({
        type: 'response',
        command: 'parse',
        success: false,
        error: `Failed to parse command: ${err.message}`,
      });
      return;
    }
    if (cmd === null || typeof cmd !== 'object') {
      void out({
        type: 'response',
        command: 'parse',
        success: false,
        error: 'Failed to parse command: not an object',
      });
      return;
    }
    void handleCommand(cmd).catch((err) => {
      process.stderr.write(`[fake-pi] command failed: ${err?.stack ?? err}\n`);
    });
  };

  process.stdin.setEncoding('utf8');
  process.stdin.on('data', (chunk) => {
    buffer += chunk;
    let idx = buffer.indexOf('\n');
    while (idx >= 0) {
      const line = buffer.slice(0, idx);
      buffer = buffer.slice(idx + 1);
      onLine(line);
      idx = buffer.indexOf('\n');
    }
  });
  process.stdin.on('end', () => {
    stdinEnded = true;
    if (options.ignoreEof === true) {
      return;
    }
    void (async () => {
      if (currentAbort !== null) {
        currentAbort.abort();
        await turnPromise;
      }
      clearInterval(keepAlive);
      process.exit(0);
    })();
  });
  process.stdin.on('error', () => {
    if (!stdinEnded && options.ignoreEof !== true) {
      process.exit(0);
    }
  });
  process.on('SIGTERM', () => process.exit(143));
  process.on('SIGINT', () => process.exit(130));
}
