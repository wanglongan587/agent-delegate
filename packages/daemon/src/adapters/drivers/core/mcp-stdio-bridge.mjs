#!/usr/bin/env node
import readline from 'node:readline';

const argv = process.argv.slice(2);
const urlFlagIdx = argv.indexOf('--url');
const mcpUrl = (urlFlagIdx >= 0 && typeof argv[urlFlagIdx + 1] === 'string'
  ? argv[urlFlagIdx + 1]
  : process.env['AGENT_DELEGATE_MCP_URL'] ?? '').trim();
const token = (process.env['AGENT_DELEGATE_MCP_TOKEN'] ?? '').trim();
const runToken = (process.env['AGENT_DELEGATE_MCP_RUN_TOKEN'] ?? '').trim();
if (mcpUrl.length === 0) {
  process.stderr.write('[mcp-stdio-bridge] Missing AGENT_DELEGATE_MCP_URL (or --url).\n');
  process.exit(2);
}

let mcpSessionId = null;
const abortController = new AbortController();
const writeLine = (v) => process.stdout.write(`${typeof v === 'string' ? v : JSON.stringify(v)}\n`);

function emitSsePayloads(bodyText) {
  for (const block of bodyText.replaceAll('\r\n', '\n').split('\n\n')) {
    const data = block.split('\n').filter((l) => l.startsWith('data:')).map((l) => l.slice(5).replace(/^ /, '')).join('\n').trim();
    if (data.length > 0 && data !== '[DONE]') writeLine(data);
  }
}

async function forwardMessage(parsed, rawLine) {
  const hasId = parsed !== null && typeof parsed === 'object' && parsed.id !== undefined && parsed.id !== null;
  const headers = {
    'Content-Type': 'application/json',
    Accept: 'application/json, text/event-stream',
    ...(token.length > 0 ? { Authorization: `Bearer ${token}` } : {}),
    ...(runToken.length > 0 ? { 'X-Delegate-Run-Token': runToken } : {}),
    ...(mcpSessionId !== null ? { 'Mcp-Session-Id': mcpSessionId } : {}),
  };
  try {
    const res = await fetch(mcpUrl, { method: 'POST', headers, body: rawLine, signal: abortController.signal });
    const sid = res.headers.get('mcp-session-id')?.trim();
    if (sid) mcpSessionId = sid;
    if (res.status === 202 || res.status === 204) return;
    const text = await res.text();
    if (!res.ok) {
      if (hasId) writeLine({ jsonrpc: '2.0', id: parsed.id, error: { code: -32000, message: `MCP HTTP ${res.status}: ${text.slice(0, 400)}` } });
      return;
    }
    if ((res.headers.get('content-type') ?? '').toLowerCase().includes('text/event-stream')) {
      emitSsePayloads(text);
    } else if (text.trim().length > 0) {
      try { writeLine(JSON.stringify(JSON.parse(text))); } catch { writeLine(text.trim()); }
    }
  } catch (err) {
    if (hasId && !abortController.signal.aborted) {
      writeLine({ jsonrpc: '2.0', id: parsed.id, error: { code: -32000, message: err instanceof Error ? err.message : String(err) } });
    }
  }
}

let initGate = Promise.resolve();
const inFlight = new Set();
const rl = readline.createInterface({ input: process.stdin, crlfDelay: Infinity });
rl.on('line', (line) => {
  const trimmed = line.trim();
  if (trimmed.length === 0) return;
  let parsed;
  try { parsed = JSON.parse(trimmed); } catch { return; }
  const task = initGate.then(() => forwardMessage(parsed, trimmed));
  if (parsed && typeof parsed === 'object' && parsed.method === 'initialize') initGate = task.catch(() => {});
  inFlight.add(task);
  void task.finally(() => inFlight.delete(task));
});
const shutdown = () => {
  process.exitCode = 0;
  void Promise.allSettled([...inFlight]).finally(() => { if (!process.stdin.destroyed) process.stdin.destroy(); });
};
rl.once('close', shutdown);
for (const sig of ['SIGTERM', 'SIGINT']) process.on(sig, () => { abortController.abort(); rl.close(); });
