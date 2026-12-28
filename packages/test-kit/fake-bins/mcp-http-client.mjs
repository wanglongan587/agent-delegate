import fs from 'node:fs';
import http from 'node:http';
import https from 'node:https';
import path from 'node:path';
import { StringDecoder } from 'node:string_decoder';

const DEFAULT_PROTOCOL_VERSION = '2025-03-26';

/**
 * Parses `--permission-prompt-tool` into `{ serverKey, toolName }`.
 * Handles both hyphenated (`mcp__agent-delegate__approve_tool`) and underscored
 * (`mcp__agent_delegate__approve_tool`) server names as well as bare tool names.
 */
export function parsePermissionPromptTool(rawValue) {
  if (typeof rawValue !== 'string' || rawValue.trim().length === 0) {
    return { serverKey: null, toolName: 'approve_tool' };
  }
  const trimmed = rawValue.trim();
  if (trimmed.startsWith('mcp__')) {
    const parts = trimmed.split('__');
    if (parts.length >= 3 && parts[1] && parts.slice(2).join('__')) {
      return {
        serverKey: parts[1],
        toolName: parts.slice(2).join('__'),
      };
    }
  }
  return { serverKey: null, toolName: trimmed };
}

/**
 * Loads Streamable HTTP server `{ url, headers }` from one or more `--mcp-config` paths or
 * inline JSON strings.
 */
export function resolveMcpServerFromConfigs(mcpConfigArgs, preferredServerKey = null) {
  if (!Array.isArray(mcpConfigArgs) || mcpConfigArgs.length === 0) {
    return null;
  }

  const allServers = new Map();

  for (const arg of mcpConfigArgs) {
    if (typeof arg !== 'string' || arg.trim().length === 0) {
      continue;
    }
    let text = arg.trim();
    if (!text.startsWith('{')) {
      try {
        text = fs.readFileSync(arg, 'utf8');
      } catch {
        continue;
      }
    }
    try {
      const parsed = JSON.parse(text);
      const serversObj =
        parsed &&
        typeof parsed === 'object' &&
        parsed.mcpServers &&
        typeof parsed.mcpServers === 'object'
          ? parsed.mcpServers
          : parsed && typeof parsed === 'object' && parsed.mcp && typeof parsed.mcp === 'object'
            ? parsed.mcp
            : null;
      if (serversObj) {
        for (const [name, cfg] of Object.entries(serversObj)) {
          if (
            cfg &&
            typeof cfg === 'object' &&
            typeof cfg.url === 'string' &&
            cfg.url.trim().length > 0
          ) {
            allServers.set(name, {
              name,
              url: cfg.url.trim(),
              headers:
                cfg.headers && typeof cfg.headers === 'object' && !Array.isArray(cfg.headers)
                  ? { ...cfg.headers }
                  : {},
            });
          }
        }
      }
    } catch {
      // Ignore unparseable config entries.
    }
  }

  if (allServers.size === 0) {
    return null;
  }

  if (preferredServerKey) {
    if (allServers.has(preferredServerKey)) {
      return allServers.get(preferredServerKey);
    }
    const hyphenVariant = preferredServerKey.replace(/_/g, '-');
    if (allServers.has(hyphenVariant)) {
      return allServers.get(hyphenVariant);
    }
    const underscoreVariant = preferredServerKey.replace(/-/g, '_');
    if (allServers.has(underscoreVariant)) {
      return allServers.get(underscoreVariant);
    }
  }

  return allServers.values().next().value ?? null;
}

function unquoteTomlToken(raw) {
  const trimmed = raw.trim();
  if (trimmed.startsWith('"') && trimmed.endsWith('"')) {
    try {
      const parsed = JSON.parse(trimmed);
      if (typeof parsed === 'string') {
        return parsed;
      }
    } catch {
      return trimmed.slice(1, -1);
    }
  }
  if (trimmed.startsWith("'") && trimmed.endsWith("'")) {
    return trimmed.slice(1, -1);
  }
  return trimmed;
}

function splitTopLevelTomlKeyValue(line) {
  const eqIdx = line.indexOf('=');
  if (eqIdx <= 0) {
    return null;
  }
  return {
    key: unquoteTomlToken(line.slice(0, eqIdx)),
    value: unquoteTomlToken(line.slice(eqIdx + 1)),
  };
}

/**
 * Parses `[mcp_servers."<name>"]` and `[mcp_servers."<name>".http_headers]` from a Codex
 * `config.toml` file written by `SandboxMounter`.
 */
export function resolveMcpServerFromTomlText(tomlText, preferredServerKey = null) {
  if (typeof tomlText !== 'string' || tomlText.trim().length === 0) {
    return null;
  }

  const servers = new Map();
  let currentServer = null;
  let currentSection = null;

  for (const rawLine of tomlText.split(/\r?\n/)) {
    const line = rawLine.trim();
    if (line.length === 0 || line.startsWith('#')) {
      continue;
    }
    const headerMatch = /^\[([^\]]+)\]$/.exec(line);
    if (headerMatch && headerMatch[1]) {
      const section = headerMatch[1].trim();
      const hdrSub = /^mcp_servers\.(.+)\.http_headers$/.exec(section);
      const srvSub = /^mcp_servers\.(.+)$/.exec(section);
      if (hdrSub && hdrSub[1]) {
        const name = unquoteTomlToken(hdrSub[1]);
        if (!servers.has(name)) {
          servers.set(name, { name, url: '', headers: {} });
        }
        currentServer = servers.get(name);
        currentSection = 'http_headers';
      } else if (srvSub && srvSub[1] && !srvSub[1].includes('.env')) {
        const name = unquoteTomlToken(srvSub[1]);
        if (!servers.has(name)) {
          servers.set(name, { name, url: '', headers: {} });
        }
        currentServer = servers.get(name);
        currentSection = 'server';
      } else {
        currentServer = null;
        currentSection = null;
      }
      continue;
    }

    if (!currentServer) {
      continue;
    }
    const kv = splitTopLevelTomlKeyValue(line);
    if (!kv) {
      continue;
    }
    if (currentSection === 'server' && kv.key === 'url' && kv.value.trim().length > 0) {
      currentServer.url = kv.value.trim();
    } else if (currentSection === 'http_headers' && kv.key.length > 0) {
      currentServer.headers[kv.key] = kv.value;
    }
  }

  const valid = new Map();
  for (const [name, entry] of servers.entries()) {
    if (entry.url.length > 0) {
      valid.set(name, entry);
    }
  }
  if (valid.size === 0) {
    return null;
  }
  if (preferredServerKey) {
    if (valid.has(preferredServerKey)) {
      return valid.get(preferredServerKey);
    }
    const hyphenVariant = preferredServerKey.replace(/_/g, '-');
    if (valid.has(hyphenVariant)) {
      return valid.get(hyphenVariant);
    }
    const underscoreVariant = preferredServerKey.replace(/-/g, '_');
    if (valid.has(underscoreVariant)) {
      return valid.get(underscoreVariant);
    }
  }
  return valid.values().next().value ?? null;
}

/**
 * Resolves the daemon Streamable HTTP MCP server `{ name, url, headers }` from:
 * 1. Explicit `mcpConfigs` (`--mcp-config` args or paths)
 * 2. `MCP_CONFIG_PATH` / `CLAUDE_MCP_CONFIG` (`mcp-config.json`)
 * 3. `CODEX_HOME/config.toml`
 * 4. `OPENCODE_CONFIG` / `OPENCODE_CONFIG_DIR/opencode.json`
 */
export function resolveMcpServerFromEnv(
  env = process.env,
  preferredServerKey = null,
  extraConfigs = [],
) {
  if (Array.isArray(extraConfigs) && extraConfigs.length > 0) {
    const fromArgs = resolveMcpServerFromConfigs(extraConfigs, preferredServerKey);
    if (fromArgs) {
      return fromArgs;
    }
  }

  const candidateJsonPaths = [];
  for (const key of ['MCP_CONFIG_PATH', 'CLAUDE_MCP_CONFIG', 'OPENCODE_CONFIG']) {
    const val = typeof env?.[key] === 'string' ? env[key].trim() : '';
    if (val.length > 0) {
      candidateJsonPaths.push(val);
    }
  }
  if (typeof env?.OPENCODE_CONFIG_DIR === 'string' && env.OPENCODE_CONFIG_DIR.trim().length > 0) {
    candidateJsonPaths.push(
      path.join(path.resolve(env.OPENCODE_CONFIG_DIR.trim()), 'opencode.json'),
    );
  }

  if (candidateJsonPaths.length > 0) {
    const fromJson = resolveMcpServerFromConfigs(candidateJsonPaths, preferredServerKey);
    if (fromJson) {
      return fromJson;
    }
  }

  if (typeof env?.CODEX_HOME === 'string' && env.CODEX_HOME.trim().length > 0) {
    const tomlPath = path.join(path.resolve(env.CODEX_HOME.trim()), 'config.toml');
    try {
      const text = fs.readFileSync(tomlPath, 'utf8');
      const fromToml = resolveMcpServerFromTomlText(text, preferredServerKey);
      if (fromToml) {
        return fromToml;
      }
    } catch {
      // Ignore missing or unreadable CODEX_HOME/config.toml.
    }
  }

  return null;
}

function parseSseFrames(text, targetId) {
  const blocks = text.split(/\r?\n\r?\n/);
  let lastParsed = null;

  for (const block of blocks) {
    const dataLines = [];
    for (const line of block.split(/\r?\n/)) {
      if (line.startsWith(':')) {
        continue;
      }
      if (line.startsWith('data:')) {
        dataLines.push(line.slice(5).trimStart());
      }
    }
    if (dataLines.length === 0) {
      continue;
    }
    try {
      const msg = JSON.parse(dataLines.join('\n'));
      lastParsed = msg;
      if (targetId !== undefined && msg && msg.id === targetId) {
        return msg;
      }
    } catch {
      // Ignore malformed SSE data block.
    }
  }

  return lastParsed;
}

function postJsonRpc({ url, headers, body, expectId, signal, timeoutMs }) {
  return new Promise((resolve, reject) => {
    if (signal?.aborted) {
      reject(new Error('MCP HTTP request aborted'));
      return;
    }

    const parsedUrl = new URL(url);
    const transportMod = parsedUrl.protocol === 'https:' ? https : http;
    const payload = JSON.stringify(body);
    const reqHeaders = {
      'Content-Type': 'application/json',
      Accept: 'application/json, text/event-stream',
      'Content-Length': Buffer.byteLength(payload, 'utf8'),
      ...headers,
    };

    let settled = false;
    let timer = null;

    const req = transportMod.request(
      {
        protocol: parsedUrl.protocol,
        hostname: parsedUrl.hostname,
        port: parsedUrl.port || (parsedUrl.protocol === 'https:' ? 443 : 80),
        path: `${parsedUrl.pathname}${parsedUrl.search}`,
        method: 'POST',
        headers: reqHeaders,
      },
      (res) => {
        const statusCode = res.statusCode ?? 0;
        const contentType =
          typeof res.headers['content-type'] === 'string'
            ? res.headers['content-type'].toLowerCase()
            : '';
        const mcpSessionId =
          typeof res.headers['mcp-session-id'] === 'string'
            ? res.headers['mcp-session-id']
            : undefined;

        const chunks = [];
        const sseDecoder = new StringDecoder('utf8');
        let sseBuffer = '';

        const finish = (err, value) => {
          if (settled) {
            return;
          }
          settled = true;
          cleanup();
          if (err) {
            reject(err);
          } else {
            resolve(value);
          }
        };

        res.on('data', (chunk) => {
          const buf = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
          chunks.push(buf);
          if (contentType.includes('text/event-stream') && expectId !== undefined) {
            sseBuffer += sseDecoder.write(buf);
            const found = parseSseFrames(sseBuffer, expectId);
            if (found && found.id === expectId) {
              res.destroy();
              finish(null, { statusCode, mcpSessionId, message: found, rawBody: sseBuffer });
            }
          }
        });

        res.on('end', () => {
          if (contentType.includes('text/event-stream')) {
            sseBuffer += sseDecoder.end();
          }
          const rawBody = Buffer.concat(chunks).toString('utf8');
          if (statusCode === 202 || statusCode === 204 || rawBody.trim().length === 0) {
            finish(null, { statusCode, mcpSessionId, message: null, rawBody });
            return;
          }
          if (contentType.includes('text/event-stream')) {
            const msg = parseSseFrames(rawBody, expectId);
            finish(null, { statusCode, mcpSessionId, message: msg, rawBody });
            return;
          }
          try {
            const msg = JSON.parse(rawBody);
            finish(null, { statusCode, mcpSessionId, message: msg, rawBody });
          } catch (parseErr) {
            finish(null, { statusCode, mcpSessionId, message: null, rawBody, parseErr });
          }
        });

        res.on('error', (err) => {
          if (!settled) {
            finish(err);
          }
        });
      },
    );

    const onAbort = () => {
      req.destroy(new Error('MCP HTTP request aborted'));
    };

    const cleanup = () => {
      if (timer !== null) {
        clearTimeout(timer);
        timer = null;
      }
      signal?.removeEventListener('abort', onAbort);
    };

    signal?.addEventListener('abort', onAbort, { once: true });

    if (typeof timeoutMs === 'number' && timeoutMs > 0) {
      timer = setTimeout(() => {
        req.destroy(new Error(`MCP HTTP request timed out after ${timeoutMs}ms`));
      }, timeoutMs);
    }

    req.on('error', (err) => {
      if (!settled) {
        settled = true;
        cleanup();
        reject(err);
      }
    });

    req.write(payload);
    req.end();
  });
}

function sendDeleteBestEffort(url, headers) {
  try {
    const parsedUrl = new URL(url);
    const transportMod = parsedUrl.protocol === 'https:' ? https : http;
    const req = transportMod.request({
      protocol: parsedUrl.protocol,
      hostname: parsedUrl.hostname,
      port: parsedUrl.port || (parsedUrl.protocol === 'https:' ? 443 : 80),
      path: `${parsedUrl.pathname}${parsedUrl.search}`,
      method: 'DELETE',
      headers,
      timeout: 500,
    });
    req.on('error', () => {});
    req.on('timeout', () => req.destroy());
    req.end();
  } catch {
    // Ignore cleanup errors.
  }
}

/**
 * Executes the full Streamable HTTP MCP 3-step handshake (`initialize` -> `notifications/initialized`
 * -> `tools/call` for `approve_tool`) using pure `node:http`/`node:https` with ZERO short timeout
 * on the permission suspension step and full `AbortSignal` support.
 */
export async function callMcpApproveTool({
  url,
  headers = {},
  mcpToolName = 'approve_tool',
  toolName,
  toolInput = {},
  toolUseId,
  signal,
}) {
  // Step 1: initialize
  const initRes = await postJsonRpc({
    url,
    headers,
    expectId: 1,
    signal,
    timeoutMs: 10000,
    body: {
      jsonrpc: '2.0',
      id: 1,
      method: 'initialize',
      params: {
        protocolVersion: DEFAULT_PROTOCOL_VERSION,
        capabilities: {},
        clientInfo: {
          name: 'fake-claude',
          version: '2.1.0',
        },
      },
    },
  });

  if (initRes.statusCode < 200 || initRes.statusCode >= 300) {
    return {
      ok: false,
      behavior: 'deny',
      decision: 'deny',
      message: `MCP initialize failed with HTTP ${initRes.statusCode}`,
    };
  }

  const negotiatedVersion =
    typeof initRes.message?.result?.protocolVersion === 'string'
      ? initRes.message.result.protocolVersion
      : DEFAULT_PROTOCOL_VERSION;

  const sessionHeaders = {
    ...headers,
    'MCP-Protocol-Version': negotiatedVersion,
    ...(initRes.mcpSessionId ? { 'Mcp-Session-Id': initRes.mcpSessionId } : {}),
  };

  try {
    // Step 2: notifications/initialized
    await postJsonRpc({
      url,
      headers: sessionHeaders,
      signal,
      timeoutMs: 10000,
      body: {
        jsonrpc: '2.0',
        method: 'notifications/initialized',
        params: {},
      },
    });

    // Step 3: tools/call -> approve_tool (NO short timeout; suspends until resolved or aborted!)
    const callArgs = {
      tool_name: toolName,
      input: toolInput && typeof toolInput === 'object' ? toolInput : {},
      ...(typeof toolUseId === 'string' && toolUseId.length > 0 ? { tool_use_id: toolUseId } : {}),
    };

    const callRes = await postJsonRpc({
      url,
      headers: sessionHeaders,
      expectId: 2,
      signal,
      body: {
        jsonrpc: '2.0',
        id: 2,
        method: 'tools/call',
        params: {
          name: mcpToolName,
          arguments: callArgs,
        },
      },
    });

    if (callRes.statusCode < 200 || callRes.statusCode >= 300 || !callRes.message) {
      return {
        ok: false,
        behavior: 'deny',
        decision: 'deny',
        message: `MCP tools/call failed with HTTP ${callRes.statusCode}`,
      };
    }

    if (callRes.message.error) {
      return {
        ok: false,
        behavior: 'deny',
        decision: 'deny',
        message:
          typeof callRes.message.error?.message === 'string' &&
          callRes.message.error.message.length > 0
            ? callRes.message.error.message
            : 'MCP JSON-RPC error during approve_tool',
      };
    }

    const result = callRes.message.result;
    if (!result || result.isError === true) {
      const errText = Array.isArray(result?.content)
        ? result.content.find((c) => c && c.type === 'text' && typeof c.text === 'string')?.text
        : null;
      return {
        ok: false,
        behavior: 'deny',
        decision: 'deny',
        message: errText || 'approve_tool returned an error result',
      };
    }

    let output = result.structuredContent;
    if (!output && Array.isArray(result.content)) {
      const textBlock = result.content.find(
        (c) => c && c.type === 'text' && typeof c.text === 'string',
      );
      if (textBlock) {
        try {
          output = JSON.parse(textBlock.text);
        } catch {
          output = null;
        }
      }
    }

    if (!output || typeof output !== 'object' || Array.isArray(output)) {
      return {
        ok: false,
        behavior: 'deny',
        decision: 'deny',
        message: 'approve_tool response missing structured approval payload',
      };
    }

    if (output.behavior === 'allow') {
      return {
        ok: true,
        behavior: 'allow',
        decision:
          typeof output.decision === 'string' && output.decision.length > 0
            ? output.decision
            : 'allow_once',
        updatedInput: output.updatedInput ?? callArgs.input,
      };
    }

    return {
      ok: true,
      behavior: 'deny',
      decision: 'deny',
      message:
        typeof output.message === 'string' && output.message.length > 0
          ? output.message
          : 'Permission denied',
    };
  } finally {
    if (initRes.mcpSessionId) {
      sendDeleteBestEffort(url, sessionHeaders);
    }
  }
}

/**
 * Executes a generic Streamable HTTP MCP 3-step call (`initialize` -> `notifications/initialized`
 * -> `tools/call`) against `/mcp` and returns the parsed JSON-RPC/tool outcome.
 */
export async function callMcpTool({
  url,
  headers = {},
  toolName,
  arguments: toolArgs = {},
  clientName = 'fake-cli',
  clientVersion = '1.0.0',
  signal,
  timeoutMs,
}) {
  const initRes = await postJsonRpc({
    url,
    headers,
    expectId: 1,
    signal,
    timeoutMs: 10000,
    body: {
      jsonrpc: '2.0',
      id: 1,
      method: 'initialize',
      params: {
        protocolVersion: DEFAULT_PROTOCOL_VERSION,
        capabilities: {},
        clientInfo: {
          name: clientName,
          version: clientVersion,
        },
      },
    },
  });

  if (initRes.statusCode < 200 || initRes.statusCode >= 300) {
    return {
      ok: false,
      statusCode: initRes.statusCode,
      message: `MCP initialize failed with HTTP ${initRes.statusCode}`,
    };
  }

  const negotiatedVersion =
    typeof initRes.message?.result?.protocolVersion === 'string'
      ? initRes.message.result.protocolVersion
      : DEFAULT_PROTOCOL_VERSION;

  const sessionHeaders = {
    ...headers,
    'MCP-Protocol-Version': negotiatedVersion,
    ...(initRes.mcpSessionId ? { 'Mcp-Session-Id': initRes.mcpSessionId } : {}),
  };

  try {
    await postJsonRpc({
      url,
      headers: sessionHeaders,
      signal,
      timeoutMs: 10000,
      body: {
        jsonrpc: '2.0',
        method: 'notifications/initialized',
        params: {},
      },
    });

    const callRes = await postJsonRpc({
      url,
      headers: sessionHeaders,
      expectId: 2,
      signal,
      ...(typeof timeoutMs === 'number' && timeoutMs > 0 ? { timeoutMs } : {}),
      body: {
        jsonrpc: '2.0',
        id: 2,
        method: 'tools/call',
        params: {
          name: toolName,
          arguments:
            toolArgs && typeof toolArgs === 'object' && !Array.isArray(toolArgs) ? toolArgs : {},
        },
      },
    });

    if (callRes.statusCode < 200 || callRes.statusCode >= 300 || !callRes.message) {
      return {
        ok: false,
        statusCode: callRes.statusCode,
        message: `MCP tools/call failed with HTTP ${callRes.statusCode}`,
      };
    }

    if (callRes.message.error) {
      return {
        ok: false,
        statusCode: callRes.statusCode,
        rpcError: callRes.message.error,
        message:
          typeof callRes.message.error?.message === 'string' &&
          callRes.message.error.message.length > 0
            ? callRes.message.error.message
            : `MCP JSON-RPC error during ${toolName}`,
      };
    }

    const result = callRes.message.result ?? {};
    const textBlock = Array.isArray(result.content)
      ? result.content.find((c) => c && c.type === 'text' && typeof c.text === 'string')
      : null;
    const rawText = textBlock ? textBlock.text : '';

    if (result.isError === true) {
      return {
        ok: false,
        statusCode: callRes.statusCode,
        isError: true,
        result,
        text: rawText,
        message: rawText || `${toolName} returned an error result`,
      };
    }

    let structuredContent = result.structuredContent;
    if (!structuredContent && rawText.length > 0) {
      try {
        structuredContent = JSON.parse(rawText);
      } catch {
        structuredContent = undefined;
      }
    }

    return {
      ok: true,
      statusCode: callRes.statusCode,
      result,
      structuredContent,
      text: rawText,
    };
  } finally {
    if (initRes.mcpSessionId) {
      sendDeleteBestEffort(url, sessionHeaders);
    }
  }
}
