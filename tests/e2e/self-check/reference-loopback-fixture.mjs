import crypto from 'node:crypto';
import fs from 'node:fs';
import http from 'node:http';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const WS_GUID = '258EAFA5-E914-47DA-95CA-C5AB0DC85B11';

function encodeServerWsFrame(opcode, payloadBuf = Buffer.alloc(0)) {
  const len = payloadBuf.length;
  let header;
  if (len < 126) {
    header = Buffer.from([0x80 | (opcode & 0x0f), len]);
  } else if (len <= 0xffff) {
    header = Buffer.alloc(4);
    header[0] = 0x80 | (opcode & 0x0f);
    header[1] = 126;
    header.writeUInt16BE(len, 2);
  } else {
    header = Buffer.alloc(10);
    header[0] = 0x80 | (opcode & 0x0f);
    header[1] = 127;
    header.writeBigUInt64BE(BigInt(len), 2);
  }
  return Buffer.concat([header, payloadBuf]);
}

function sendWsJson(socket, obj) {
  if (!socket.writable) return;
  const buf = Buffer.from(JSON.stringify(obj), 'utf8');
  socket.write(encodeServerWsFrame(0x1, buf));
}

function closeWsWithCode(socket, code, reason = '') {
  if (!socket.writable) return;
  const reasonBuf = Buffer.from(reason, 'utf8');
  const payload = Buffer.alloc(2 + reasonBuf.length);
  payload.writeUInt16BE(code, 0);
  reasonBuf.copy(payload, 2);
  try {
    socket.write(encodeServerWsFrame(0x8, payload));
  } catch {}
  socket.end();
}

function timingSafeBearerMatch(authHeader, expectedToken) {
  if (typeof authHeader !== 'string') return false;
  const match = /^Bearer\s+(\S+)$/.exec(authHeader);
  if (!match) return false;
  const candidateBuf = Buffer.from(match[1], 'utf8');
  const expectedBuf = Buffer.from(expectedToken, 'utf8');
  if (candidateBuf.byteLength !== expectedBuf.byteLength) return false;
  return crypto.timingSafeEqual(candidateBuf, expectedBuf);
}

function parseStateDirArg(argv) {
  const idx = argv.indexOf('--state-dir');
  if (idx >= 0 && argv[idx + 1]) return argv[idx + 1];
  return process.env.AGENT_DELEGATE_STATE_DIR;
}

function parsePortArg(argv) {
  const idx = argv.indexOf('--port');
  if (idx >= 0 && argv[idx + 1] !== undefined) return Number(argv[idx + 1]);
  return Number(process.env.AGENT_DELEGATE_PORT || 0);
}

async function runThinHealthCli(argv) {
  const stateDir = parseStateDirArg(argv);
  const daemonJson = JSON.parse(fs.readFileSync(path.join(stateDir, 'daemon.json'), 'utf8'));
  const token = fs.readFileSync(path.join(stateDir, 'daemon_token'), 'utf8').trim();

  await new Promise((resolve, reject) => {
    const req = http.request(
      {
        host: daemonJson.host,
        port: daemonJson.port,
        method: 'GET',
        path: '/api/health',
        headers: {
          Host: `${daemonJson.host}:${daemonJson.port}`,
          Authorization: `Bearer ${token}`,
          Connection: 'close',
        },
        setHost: false,
        agent: false,
      },
      (res) => {
        let body = '';
        res.setEncoding('utf8');
        res.on('data', (c) => {
          body += c;
        });
        res.on('end', () => {
          if (res.statusCode === 200) {
            process.stdout.write(`${body.trim()}\n`);
            resolve();
          } else {
            process.stderr.write(`Health check failed with HTTP ${res.statusCode}: ${body}\n`);
            process.exitCode = 1;
            resolve();
          }
        });
      },
    );
    req.on('error', reject);
    req.end();
  });
}

async function runReferenceDaemonServe(argv) {
  const { DatabaseSync } = await import('node:sqlite');
  const stateDir = parseStateDirArg(argv);
  const requestedPort = parsePortArg(argv);
  const authTimeoutMs = Number(process.env.REF_WS_AUTH_TIMEOUT_MS || 450);

  const subdirs = [
    '',
    'skills',
    'memories',
    'memories/workspaces',
    'memories/agents',
    'sessions',
    'worktrees',
    'worktrees/integration',
    'worktrees/subtasks',
    'logs',
  ];
  for (const sub of subdirs) {
    const p = sub ? path.join(stateDir, sub) : stateDir;
    fs.mkdirSync(p, { recursive: true, mode: 0o700 });
    fs.chmodSync(p, 0o700);
  }

  const tokenPath = path.join(stateDir, 'daemon_token');
  let daemonToken;
  if (fs.existsSync(tokenPath) && fs.readFileSync(tokenPath, 'utf8').trim().length === 64) {
    daemonToken = fs.readFileSync(tokenPath, 'utf8').trim();
    fs.chmodSync(tokenPath, 0o600);
  } else {
    daemonToken = crypto.randomBytes(32).toString('hex');
    fs.writeFileSync(tokenPath, `${daemonToken}\n`, { mode: 0o600 });
    fs.chmodSync(tokenPath, 0o600);
  }

  const dbPath = path.join(stateDir, 'state.sqlite');
  const db = new DatabaseSync(dbPath, {
    open: true,
    enableForeignKeyConstraints: true,
    timeout: 5000,
  });
  db.exec(`
    PRAGMA journal_mode = WAL;
    PRAGMA synchronous = NORMAL;
    CREATE TABLE IF NOT EXISTS schema_migrations (
      version INTEGER PRIMARY KEY,
      name TEXT NOT NULL,
      applied_at TEXT NOT NULL
    );
    INSERT OR IGNORE INTO schema_migrations (version, name, applied_at)
      VALUES (1, '001_reference_init', '${new Date().toISOString()}');
    CREATE TABLE IF NOT EXISTS events_log (
      seq_id INTEGER PRIMARY KEY AUTOINCREMENT,
      event_type TEXT NOT NULL,
      workspace_id TEXT,
      channel_id TEXT,
      run_id TEXT,
      payload_json TEXT NOT NULL,
      created_at TEXT NOT NULL
    );
    CREATE TABLE IF NOT EXISTS process_runs (
      id TEXT PRIMARY KEY,
      backend TEXT NOT NULL,
      status TEXT NOT NULL,
      pid INTEGER,
      pgid INTEGER,
      boot_id TEXT,
      process_start_ticks TEXT,
      systemd_unit TEXT,
      command_json TEXT NOT NULL,
      cwd TEXT NOT NULL,
      log_path TEXT NOT NULL,
      stderr_path TEXT NOT NULL,
      stop_requested INTEGER NOT NULL DEFAULT 0,
      exit_code INTEGER,
      signal TEXT,
      started_at TEXT NOT NULL,
      finished_at TEXT
    );
    CREATE TABLE IF NOT EXISTS workspaces (
      id TEXT PRIMARY KEY,
      name TEXT NOT NULL
    );
    CREATE TABLE IF NOT EXISTS channels (
      id TEXT PRIMARY KEY,
      workspace_id TEXT NOT NULL REFERENCES workspaces(id) ON DELETE CASCADE,
      title TEXT NOT NULL
    );
  `);

  const liveSubscribers = new Set();

  const latestSeqId = () => {
    const row = db.prepare('SELECT COALESCE(MAX(seq_id), 0) AS max_seq FROM events_log').get();
    return Number(row?.max_seq ?? 0);
  };

  const publishEvent = (eventType, payload, runId = null) => {
    const createdAt = new Date().toISOString();
    const res = db
      .prepare(
        'INSERT INTO events_log (event_type, workspace_id, channel_id, run_id, payload_json, created_at) VALUES (?, NULL, NULL, ?, ?, ?)',
      )
      .run(eventType, runId, JSON.stringify(payload), createdAt);
    const envelope = {
      seq_id: Number(res.lastInsertRowid),
      event_type: eventType,
      workspace_id: null,
      channel_id: null,
      run_id: runId,
      created_at: createdAt,
      payload,
    };
    for (const sub of liveSubscribers) {
      sendWsJson(sub, { type: 'event', event: envelope });
    }
    return envelope;
  };

  let boundPort = 0;
  const isAllowedHost = (h) => h === `127.0.0.1:${boundPort}` || h === `localhost:${boundPort}`;
  const isAllowedOrigin = (o) =>
    o === undefined ||
    o === `http://127.0.0.1:${boundPort}` ||
    o === `http://localhost:${boundPort}`;

  const server = http.createServer((req, res) => {
    const jsonResp = (code, obj) => {
      const body = JSON.stringify(obj);
      res.writeHead(code, {
        'Content-Type': 'application/json',
        'Content-Length': Buffer.byteLength(body),
      });
      res.end(body);
    };

    if (!isAllowedHost(req.headers.host)) {
      return jsonResp(403, { error: 'Forbidden Host' });
    }
    if (!isAllowedOrigin(req.headers.origin)) {
      return jsonResp(403, { error: 'Forbidden Origin' });
    }

    const parsedUrl = new URL(req.url || '/', `http://127.0.0.1:${boundPort}`);

    if (parsedUrl.pathname === '/mcp') {
      if (!timingSafeBearerMatch(req.headers.authorization, 'session-scoped-mcp-token-ref')) {
        return jsonResp(403, { error: 'MCP requires session-scoped token' });
      }
      const accept = String(req.headers.accept || '');
      if (!accept.includes('application/json') || !accept.includes('text/event-stream')) {
        return jsonResp(406, { error: 'Not Acceptable: missing Accept header' });
      }
      let body = '';
      req.setEncoding('utf8');
      req.on('data', (c) => {
        body += c;
      });
      req.on('end', () => {
        let parsed = {};
        try {
          parsed = body ? JSON.parse(body) : {};
        } catch {}
        if (parsed.method === 'tools/call' || parsed.params?.sse === true) {
          const sseFrames = [
            `event: message\ndata: ${JSON.stringify({
              jsonrpc: '2.0',
              id: parsed.id ?? 1,
              result: { behavior: 'allow', decision: 'allow_once', via: 'sse' },
            })}\n\n`,
          ];
          if (parsed.params?.trailingNotification) {
            sseFrames.push(
              `event: message\ndata: ${JSON.stringify({
                jsonrpc: '2.0',
                method: 'notifications/message',
                params: { level: 'info', data: 'trailing-notification' },
              })}\n\n`,
            );
          }
          const sseBody = sseFrames.join('');
          res.writeHead(200, {
            'Content-Type': 'text/event-stream',
            'Content-Length': Buffer.byteLength(sseBody),
          });
          res.end(sseBody);
          return;
        }
        jsonResp(200, {
          jsonrpc: '2.0',
          id: parsed.id ?? 1,
          result: { tools: ['approve_tool'] },
        });
      });
      return;
    }

    if (!timingSafeBearerMatch(req.headers.authorization, daemonToken)) {
      return jsonResp(401, { error: 'Unauthorized' });
    }

    if (req.method === 'GET' && parsedUrl.pathname === '/api/health') {
      return jsonResp(200, {
        ok: true,
        pid: process.pid,
        version: '0.1.0-ref',
        uptimeMs: Math.round(process.uptime() * 1000),
        sqliteWal: true,
        supervisorBackend: 'subreaper',
        latestSeqId: latestSeqId(),
      });
    }

    if (req.method === 'GET' && parsedUrl.pathname === '/api/permissions') {
      return jsonResp(200, {
        requests: [],
        query: Object.fromEntries(parsedUrl.searchParams.entries()),
      });
    }

    if (req.method === 'GET' && parsedUrl.pathname === '/api/events') {
      const afterSeq = Number(parsedUrl.searchParams.get('after_seq') ?? '0');
      const limit = Number(parsedUrl.searchParams.get('limit') ?? '100');
      if (!Number.isInteger(afterSeq) || afterSeq < 0 || !Number.isInteger(limit) || limit < 1) {
        return jsonResp(400, { error: 'Invalid pagination params' });
      }
      const rows = db
        .prepare(
          'SELECT seq_id, event_type, workspace_id, channel_id, run_id, payload_json, created_at FROM events_log WHERE seq_id > ? ORDER BY seq_id ASC LIMIT ?',
        )
        .all(afterSeq, limit);
      const events = rows.map((r) => ({
        seq_id: Number(r.seq_id),
        event_type: r.event_type,
        workspace_id: r.workspace_id,
        channel_id: r.channel_id,
        run_id: r.run_id,
        created_at: r.created_at,
        payload: JSON.parse(r.payload_json),
      }));
      return jsonResp(200, { events, latestSeqId: latestSeqId() });
    }

    if (req.method === 'POST' && parsedUrl.pathname === '/api/test-publish') {
      let body = '';
      req.setEncoding('utf8');
      req.on('data', (c) => {
        body += c;
      });
      req.on('end', () => {
        const parsed = body ? JSON.parse(body) : {};
        const env = publishEvent(
          parsed.eventType || 'agent.text_delta',
          parsed.payload || { delta: 'hi' },
        );
        jsonResp(201, { event: env });
      });
      return;
    }

    if (req.method === 'GET' && parsedUrl.pathname === '/api/sse-test') {
      res.writeHead(200, {
        'Content-Type': 'text/event-stream',
        'Cache-Control': 'no-cache',
        Connection: 'keep-alive',
      });
      res.write('event: delta\nid: 1\ndata: {"chunk":"alpha"}\n\n');
      setTimeout(() => {
        res.write('event: done\nid: 2\ndata: {"ok":true}\n\n');
        res.end();
      }, 15);
      return;
    }

    return jsonResp(404, { error: 'Not Found' });
  });

  server.on('upgrade', (req, socket, head) => {
    const rejectHttp = (status, message) => {
      const body = JSON.stringify({ error: message });
      socket.write(
        `HTTP/1.1 ${status} ${message}\r\nContent-Type: application/json\r\nContent-Length: ${Buffer.byteLength(body)}\r\nConnection: close\r\n\r\n${body}`,
      );
      socket.destroy();
    };

    if (!isAllowedHost(req.headers.host)) {
      return rejectHttp(403, 'Forbidden Host');
    }
    if (!isAllowedOrigin(req.headers.origin)) {
      return rejectHttp(403, 'Forbidden Origin');
    }

    const parsedUrl = new URL(req.url || '/ws', `http://127.0.0.1:${boundPort}`);
    const hasAuthHeader = req.headers.authorization !== undefined;
    if (hasAuthHeader && !timingSafeBearerMatch(req.headers.authorization, daemonToken)) {
      return rejectHttp(401, 'Unauthorized');
    }

    const wsKey = req.headers['sec-websocket-key'];
    const accept = crypto
      .createHash('sha1')
      .update(wsKey + WS_GUID)
      .digest('base64');
    socket.write(
      `HTTP/1.1 101 Switching Protocols\r\nUpgrade: websocket\r\nConnection: Upgrade\r\nSec-WebSocket-Accept: ${accept}\r\n\r\n`,
    );

    let authenticated = hasAuthHeader;
    let authTimer = null;

    const runReplayAndSubscribe = (afterSeq) => {
      const rows = db
        .prepare(
          'SELECT seq_id, event_type, workspace_id, channel_id, run_id, payload_json, created_at FROM events_log WHERE seq_id > ? ORDER BY seq_id ASC',
        )
        .all(afterSeq);
      let through = Math.min(afterSeq, latestSeqId());
      if (rows.length === 0) {
        through = latestSeqId();
      }
      for (const r of rows) {
        const seq = Number(r.seq_id);
        through = seq;
        sendWsJson(socket, {
          type: 'event',
          event: {
            seq_id: seq,
            event_type: r.event_type,
            workspace_id: r.workspace_id,
            channel_id: r.channel_id,
            run_id: r.run_id,
            created_at: r.created_at,
            payload: JSON.parse(r.payload_json),
          },
        });
      }
      sendWsJson(socket, { type: 'replay_complete', through_seq_id: through });
      liveSubscribers.add(socket);
    };

    if (authenticated) {
      sendWsJson(socket, { type: 'authenticated', latest_seq_id: latestSeqId() });
      if (parsedUrl.searchParams.has('after_seq')) {
        const afterSeq = Number(parsedUrl.searchParams.get('after_seq'));
        if (!Number.isInteger(afterSeq) || afterSeq < 0) {
          closeWsWithCode(socket, 1008, 'Invalid after_seq');
          return;
        }
        runReplayAndSubscribe(afterSeq);
      }
    } else {
      authTimer = setTimeout(() => {
        if (!authenticated) {
          closeWsWithCode(socket, 1008, 'Auth timeout');
        }
      }, authTimeoutMs);
    }

    let rxBuf = head && head.length > 0 ? Buffer.from(head) : Buffer.alloc(0);

    const handleClientFrames = () => {
      while (rxBuf.length >= 2) {
        const opcode = rxBuf[0] & 0x0f;
        const masked = (rxBuf[1] & 0x80) !== 0;
        let len = rxBuf[1] & 0x7f;
        let offset = 2;
        if (len === 126) {
          if (rxBuf.length < 4) return;
          len = rxBuf.readUInt16BE(2);
          offset = 4;
        } else if (len === 127) {
          if (rxBuf.length < 10) return;
          len = Number(rxBuf.readBigUInt64BE(2));
          offset = 10;
        }
        let maskKey = null;
        if (masked) {
          if (rxBuf.length < offset + 4) return;
          maskKey = rxBuf.subarray(offset, offset + 4);
          offset += 4;
        }
        if (rxBuf.length < offset + len) return;
        const payload = Buffer.from(rxBuf.subarray(offset, offset + len));
        rxBuf = rxBuf.subarray(offset + len);
        if (maskKey) {
          for (let i = 0; i < payload.length; i += 1) {
            payload[i] ^= maskKey[i & 3];
          }
        }

        if (opcode === 0x8) {
          const code = payload.length >= 2 ? payload.readUInt16BE(0) : 1000;
          closeWsWithCode(socket, code);
          return;
        }
        if (opcode === 0x9) {
          socket.write(encodeServerWsFrame(0x0a, payload));
          continue;
        }
        if (opcode !== 0x1) continue;

        let msg;
        try {
          msg = JSON.parse(payload.toString('utf8'));
        } catch {
          closeWsWithCode(socket, 1008, 'Malformed JSON');
          return;
        }

        if (!authenticated) {
          if (!msg || msg.type !== 'auth' || typeof msg.token !== 'string') {
            closeWsWithCode(socket, 1008, 'First frame must be auth');
            return;
          }
          if (!timingSafeBearerMatch(`Bearer ${msg.token}`, daemonToken)) {
            closeWsWithCode(socket, 1008, 'Invalid auth token');
            return;
          }
          if (
            msg.after_seq !== undefined &&
            (!Number.isInteger(msg.after_seq) || msg.after_seq < 0)
          ) {
            closeWsWithCode(socket, 1008, 'Invalid after_seq');
            return;
          }
          clearTimeout(authTimer);
          authenticated = true;
          sendWsJson(socket, { type: 'authenticated', latest_seq_id: latestSeqId() });
          if (msg.after_seq !== undefined) {
            runReplayAndSubscribe(msg.after_seq);
          }
          continue;
        }

        if (msg.type === 'ping') {
          sendWsJson(socket, { type: 'pong' });
        } else if (msg.type === 'subscribe') {
          if (!Number.isInteger(msg.after_seq) || msg.after_seq < 0) {
            closeWsWithCode(socket, 1008, 'Invalid after_seq');
            return;
          }
          runReplayAndSubscribe(msg.after_seq);
        } else if (msg.type === 'echo_large') {
          const bigText = 'X'.repeat(Number(msg.size || 2048));
          sendWsJson(socket, { type: 'large_echo', data: bigText });
        }
      }
    };

    socket.on('data', (chunk) => {
      rxBuf = Buffer.concat([rxBuf, Buffer.from(chunk)]);
      handleClientFrames();
    });
    socket.on('close', () => {
      clearTimeout(authTimer);
      liveSubscribers.delete(socket);
    });
    socket.on('error', () => {
      clearTimeout(authTimer);
      liveSubscribers.delete(socket);
    });

    if (rxBuf.length > 0) {
      handleClientFrames();
    }
  });

  await new Promise((resolve, reject) => {
    server.once('error', reject);
    server.listen(requestedPort, '127.0.0.1', () => resolve());
  });

  boundPort = server.address().port;
  const daemonJsonPath = path.join(stateDir, 'daemon.json');
  const daemonMeta = {
    pid: process.pid,
    host: '127.0.0.1',
    port: boundPort,
    startedAt: new Date().toISOString(),
    version: '0.1.0-ref',
  };
  fs.writeFileSync(daemonJsonPath, JSON.stringify(daemonMeta, null, 2) + '\n', { mode: 0o600 });
  fs.chmodSync(daemonJsonPath, 0o600);

  process.stdout.write(
    `${JSON.stringify({
      status: 'listening',
      host: '127.0.0.1',
      port: boundPort,
      pid: process.pid,
      stateDir,
    })}\n`,
  );

  const shutdown = () => {
    for (const sock of liveSubscribers) {
      sock.destroy();
    }
    server.close(() => {
      try {
        db.close();
      } catch {}
      try {
        fs.rmSync(daemonJsonPath, { force: true });
      } catch {}
      process.exit(0);
    });
    setTimeout(() => process.exit(0), 1000).unref();
  };

  process.once('SIGTERM', shutdown);
  process.once('SIGINT', shutdown);
}

const isMain = process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url);

if (isMain) {
  const args = process.argv.slice(2);
  if (args[0] === 'daemon' && args[1] === 'serve') {
    runReferenceDaemonServe(args).catch((err) => {
      process.stderr.write(`${err?.stack || err}\n`);
      process.exit(1);
    });
  } else if (args[0] === 'health') {
    runThinHealthCli(args).catch((err) => {
      process.stderr.write(`${err?.stack || err}\n`);
      process.exit(1);
    });
  } else {
    process.stderr.write(`Unknown reference command: ${args.join(' ')}\n`);
    process.exit(1);
  }
}
