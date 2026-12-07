import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { describe, it } from 'node:test';
import zlib from 'node:zlib';
import {
  type EventEnvelope,
  ForkNativeSessionResponseSchema,
  GetNativeSessionBriefingResponseSchema,
  GetNativeSessionTranscriptResponseSchema,
  HandoffNativeSessionResponseSchema,
  ListChannelMessagesResponseSchema,
  ListNativeSessionsResponseSchema,
  NativeSessionScanRootsConfigSchema,
  ReindexNativeSessionsResponseSchema,
  RosterAgentResponseSchema,
  WorkspaceResponseSchema,
} from '@agent-delegate/shared';
import { startDaemonRuntime } from '../cli/daemon-serve-runtime.js';
import { m5ConfigureServer, type M5RuntimeBundle } from '../cli/m5-serve-config.js';
import { buildDirectSpecialistSessionId } from '../planner/dag-orchestrator.js';
import { BRIEFING_MAX_BYTES, BRIEFING_MIN_BYTES, encodeClaudeProjectDir } from '../sessions/index.js';
import {
  apiHeaders,
  cleanupDir,
  createTempGitRepo,
  listEvents,
  m3Api,
  makeIsolatedEnv,
  rawM3HttpRequest,
  startM5Daemon,
} from './m3-test-fixture.js';
import { createV4SessionsRoutes } from './v4-sessions-routes.js';

interface ApiErrorBody {
  readonly error: string;
  readonly code: string;
  readonly message: string;
}

interface FileFingerprint {
  readonly filePath: string;
  readonly mtimeMs: number;
  readonly sha256: string;
}

function snapshotTree(rootDir: string): FileFingerprint[] {
  const out: FileFingerprint[] = [];
  const visit = (dir: string): void => {
    for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
      const full = path.join(dir, entry.name);
      if (entry.isDirectory()) {
        visit(full);
      } else if (entry.isFile()) {
        const st = fs.lstatSync(full);
        out.push({
          filePath: full,
          mtimeMs: st.mtimeMs,
          sha256: crypto.createHash('sha256').update(fs.readFileSync(full)).digest('hex'),
        });
      }
    }
  };
  visit(rootDir);
  return out.sort((a, b) => a.filePath.localeCompare(b.filePath));
}

function assertTreeUnchanged(rootDir: string, before: readonly FileFingerprint[]): void {
  const after = snapshotTree(rootDir);
  assert.equal(
    after.length,
    before.length,
    `External directory file count mutated (${before.length} -> ${after.length})`,
  );
  for (let i = 0; i < before.length; i += 1) {
    assert.equal(after[i]!.filePath, before[i]!.filePath);
    assert.equal(after[i]!.mtimeMs, before[i]!.mtimeMs, `mtime mutated: ${before[i]!.filePath}`);
    assert.equal(after[i]!.sha256, before[i]!.sha256, `content mutated: ${before[i]!.filePath}`);
  }
}

async function waitUntil(pred: () => Promise<boolean> | boolean, timeoutMs = 15_000): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (await pred()) {
      return;
    }
    await new Promise((r) => setTimeout(r, 30));
  }
  throw new Error(`Condition not met within ${timeoutMs}ms`);
}

function makeCanonicalHomeEnv(prefix: string) {
  const raw = makeIsolatedEnv(prefix);
  const tmp = fs.realpathSync.native(raw.tmp);
  const home = fs.realpathSync.native(raw.home);
  const tmpDir = fs.realpathSync.native(path.join(tmp, 'tmp'));
  const appData = path.join(home, 'AppData', 'Roaming');
  const localAppData = path.join(home, 'AppData', 'Local');
  fs.mkdirSync(appData, { recursive: true });
  fs.mkdirSync(localAppData, { recursive: true });
  return {
    tmp,
    home,
    appData,
    localAppData,
    env: {
      ...raw.env,
      HOME: home,
      USERPROFILE: home,
      APPDATA: appData,
      LOCALAPPDATA: localAppData,
      TMPDIR: tmpDir,
      TMP: tmpDir,
      TEMP: tmpDir,
      FAKE_CLI_STATE_DIR: path.join(tmp, 'fake-state'),
    },
  };
}

function seedSixSourceFixtures(opts: {
  readonly home: string;
  readonly appData: string;
  readonly oldRepoDir: string;
}): void {
  // 1. Claude Code: branched conversation + CJK auth fix
  const claudeProj = path.join(opts.home, '.claude', 'projects', 'D--old-auth-repo');
  fs.mkdirSync(claudeProj, { recursive: true });
  fs.writeFileSync(
    path.join(claudeProj, 'cc_auth_1.jsonl'),
    [
      JSON.stringify({
        type: 'user',
        uuid: 'cc_u1',
        parentUuid: null,
        sessionId: 'cc_auth_1',
        cwd: opts.oldRepoDir,
        gitBranch: 'feat/auth-jwt',
        timestamp: '2026-12-01T09:00:00.000Z',
        message: { role: 'user', content: '修复鉴权中间件 JWT token expiration bug' },
      }),
      JSON.stringify({
        type: 'assistant',
        uuid: 'cc_a1',
        parentUuid: 'cc_u1',
        sessionId: 'cc_auth_1',
        cwd: opts.oldRepoDir,
        timestamp: '2026-12-01T09:00:05.000Z',
        message: {
          role: 'assistant',
          model: 'claude-sonnet-4-5',
          content: [
            { type: 'text', text: 'Inspecting src/auth.ts first.' },
            { type: 'tool_use', id: 'tu_edit_1', name: 'Edit', input: { file_path: 'src/auth.ts' } },
          ],
        },
      }),
      JSON.stringify({
        type: 'user',
        uuid: 'cc_tr_1',
        parentUuid: 'cc_a1',
        sessionId: 'cc_auth_1',
        cwd: opts.oldRepoDir,
        timestamp: '2026-12-01T09:00:08.000Z',
        message: {
          role: 'user',
          content: [{ type: 'tool_result', tool_use_id: 'tu_edit_1', content: 'Updated src/auth.ts' }],
        },
      }),
      // Branch A leaf
      JSON.stringify({
        type: 'assistant',
        uuid: 'cc_a2_branch_a',
        parentUuid: 'cc_tr_1',
        sessionId: 'cc_auth_1',
        cwd: opts.oldRepoDir,
        timestamp: '2026-12-01T09:00:12.000Z',
        message: {
          role: 'assistant',
          model: 'claude-sonnet-4-5',
          content: [{ type: 'text', text: 'Branch A: Implemented refresh flow guard.' }],
        },
      }),
      // Branch B leaf (alternative branch from cc_tr_1)
      JSON.stringify({
        type: 'assistant',
        uuid: 'cc_a2_branch_b',
        parentUuid: 'cc_tr_1',
        sessionId: 'cc_auth_1',
        cwd: opts.oldRepoDir,
        timestamp: '2026-12-01T09:00:20.000Z',
        message: {
          role: 'assistant',
          model: 'claude-sonnet-4-5',
          content: [{ type: 'text', text: 'Branch B: Switched to stateless HMAC validation.' }],
        },
      }),
    ].join('\n') + '\n',
    'utf8',
  );

  // 2. Codex: .jsonl.zst with ZDR encrypted reasoning & error_cascade
  const codexDir = path.join(opts.home, '.codex', 'sessions', '2026', '12', '02');
  fs.mkdirSync(codexDir, { recursive: true });
  const codexLines = [
    JSON.stringify({
      timestamp: '2026-12-02T10:00:00.000Z',
      type: 'session_meta',
      payload: { id: 'codex_zst_1', cwd: opts.oldRepoDir, cli_version: '0.45.0' },
    }),
    JSON.stringify({
      timestamp: '2026-12-02T10:00:01.000Z',
      type: 'event_msg',
      payload: { type: 'user_message', message: '分析并发队列锁死与内存泄漏问题' },
    }),
    JSON.stringify({
      timestamp: '2026-12-02T10:00:02.000Z',
      type: 'response_item',
      payload: {
        type: 'reasoning',
        encrypted_content: 'SECRET_OPAQUE_ZDR_CIPHERTEXT_SHOULD_NOT_INDEX',
      },
    }),
    JSON.stringify({
      timestamp: '2026-12-02T10:00:03.000Z',
      type: 'response_item',
      payload: {
        type: 'function_call',
        name: 'shell',
        call_id: 'call_1',
        arguments: JSON.stringify({ command: 'npm test' }),
      },
    }),
    JSON.stringify({
      timestamp: '2026-12-02T10:00:04.000Z',
      type: 'response_item',
      payload: {
        type: 'function_call_output',
        call_id: 'call_1',
        output: 'Error: ECONNREFUSED failed',
      },
    }),
    JSON.stringify({
      timestamp: '2026-12-02T10:00:05.000Z',
      type: 'response_item',
      payload: {
        type: 'function_call',
        name: 'shell',
        call_id: 'call_2',
        arguments: JSON.stringify({ command: 'npm run verify' }),
      },
    }),
    JSON.stringify({
      timestamp: '2026-12-02T10:00:06.000Z',
      type: 'response_item',
      payload: {
        type: 'function_call_output',
        call_id: 'call_2',
        output: 'Error: Fatal exception aborted',
      },
    }),
  ].join('\n') + '\n';
  fs.writeFileSync(
    path.join(codexDir, 'rollout-2026-12-02-codex_zst_1.jsonl.zst'),
    zlib.zstdCompressSync(Buffer.from(codexLines, 'utf8')),
  );

  // 3. OpenCode: SQLite DB with compaction row filtered
  const ocDir = path.join(opts.home, '.local', 'share', 'opencode');
  fs.mkdirSync(ocDir, { recursive: true });
  const ocDb = new DatabaseSync(path.join(ocDir, 'opencode.db'));
  try {
    ocDb.exec(`
      CREATE TABLE session (id TEXT PRIMARY KEY, title TEXT, directory TEXT, time_created INTEGER, time_updated INTEGER);
      CREATE TABLE message (id TEXT PRIMARY KEY, session_id TEXT, role TEXT, time_created INTEGER, data TEXT);
      CREATE TABLE part (id TEXT PRIMARY KEY, message_id TEXT, session_id TEXT, time_created INTEGER, data TEXT);
    `);
    ocDb
      .prepare('INSERT INTO session VALUES (?, ?, ?, ?, ?)')
      .run('oc_ses_1', 'OpenCode 构建缓存优化', opts.oldRepoDir, 1764660000000, 1764660010000);
    ocDb
      .prepare('INSERT INTO message VALUES (?, ?, ?, ?, ?)')
      .run('oc_m1', 'oc_ses_1', 'user', 1764660001000, JSON.stringify({ role: 'user' }));
    ocDb
      .prepare('INSERT INTO part VALUES (?, ?, ?, ?, ?)')
      .run('oc_p1', 'oc_m1', 'oc_ses_1', 1764660001000, JSON.stringify({ type: 'text', text: '优化 pnpm monorepo 构建缓存' }));
    ocDb
      .prepare('INSERT INTO message VALUES (?, ?, ?, ?, ?)')
      .run('oc_m_cmp', 'oc_ses_1', 'assistant', 1764660002000, JSON.stringify({ role: 'assistant', mode: 'compaction', summary: true }));
    ocDb
      .prepare('INSERT INTO part VALUES (?, ?, ?, ?, ?)')
      .run('oc_p_cmp', 'oc_m_cmp', 'oc_ses_1', 1764660002000, JSON.stringify({ type: 'compaction', text: 'Synthetic compaction summary' }));
    ocDb
      .prepare('INSERT INTO message VALUES (?, ?, ?, ?, ?)')
      .run('oc_m2', 'oc_ses_1', 'assistant', 1764660003000, JSON.stringify({ role: 'assistant' }));
    ocDb
      .prepare('INSERT INTO part VALUES (?, ?, ?, ?, ?)')
      .run('oc_p2', 'oc_m2', 'oc_ses_1', 1764660003000, JSON.stringify({ type: 'text', text: '已启用增量缓存配置。' }));
  } finally {
    ocDb.close();
  }

  // 4. Pi v3: multi-branch tree JSONL
  const piDir = path.join(opts.home, '.pi', 'agent', 'sessions', 'proj-1');
  fs.mkdirSync(piDir, { recursive: true });
  fs.writeFileSync(
    path.join(piDir, 'pi_tree_1.jsonl'),
    [
      JSON.stringify({
        type: 'session',
        version: 3,
        id: 'pi_tree_1',
        timestamp: '2026-12-03T11:00:00.000Z',
        cwd: opts.oldRepoDir,
      }),
      JSON.stringify({
        type: 'message',
        id: 'pi_u1',
        parentId: null,
        timestamp: '2026-12-03T11:00:01.000Z',
        message: { role: 'user', content: '设计路由权限中间件' },
      }),
      JSON.stringify({
        type: 'message',
        id: 'pi_a1_left',
        parentId: 'pi_u1',
        timestamp: '2026-12-03T11:00:02.000Z',
        message: { role: 'assistant', content: 'Left branch: RBAC table approach.' },
      }),
      JSON.stringify({
        type: 'message',
        id: 'pi_a1_right',
        parentId: 'pi_u1',
        timestamp: '2026-12-03T11:00:05.000Z',
        message: { role: 'assistant', content: 'Right branch: Policy middleware approach.' },
      }),
    ].join('\n') + '\n',
    'utf8',
  );

  // 5. Cursor IDE: workspace state.vscdb (must have supportsNativeResume: false)
  const cursorWs = path.join(opts.appData, 'Cursor', 'User', 'workspaceStorage', 'ws_cursor_1');
  fs.mkdirSync(cursorWs, { recursive: true });
  fs.writeFileSync(
    path.join(cursorWs, 'workspace.json'),
    JSON.stringify({ folder: `file:///${opts.oldRepoDir.replace(/\\/g, '/')}` }),
    'utf8',
  );
  const cursorDb = new DatabaseSync(path.join(cursorWs, 'state.vscdb'));
  try {
    cursorDb.exec('CREATE TABLE ItemTable (key TEXT PRIMARY KEY, value TEXT);');
    cursorDb
      .prepare('INSERT INTO ItemTable VALUES (?, ?)')
      .run(
        'composer.composerData',
        JSON.stringify({
          allComposers: [
            {
              composerId: 'cur_ide_1',
              name: 'Cursor IDE 布局调试',
              createdAt: 1764750000000,
              lastUpdatedAt: 1764750050000,
              conversation: [
                { type: 1, bubbleId: 'cb_1', text: '修复 900x800 滚动条溢出' },
                { type: 2, bubbleId: 'cb_2', text: 'Added overflow-wrap: anywhere on paths.' },
              ],
            },
          ],
        }),
      );
  } finally {
    cursorDb.close();
  }

  // 6. Antigravity: conversation_summaries.db + brain/<id>
  const agyRoot = path.join(opts.home, '.gemini', 'antigravity');
  const agyBrain = path.join(agyRoot, 'brain', 'agy_conv_1');
  fs.mkdirSync(agyBrain, { recursive: true });
  const agyDb = new DatabaseSync(path.join(agyRoot, 'conversation_summaries.db'));
  try {
    agyDb.exec(`
      CREATE TABLE conversation_summaries (
        conversation_id TEXT PRIMARY KEY,
        title TEXT,
        workspace_path TEXT,
        model TEXT,
        created_at TEXT,
        updated_at TEXT
      );
    `);
    agyDb
      .prepare('INSERT INTO conversation_summaries VALUES (?, ?, ?, ?, ?, ?)')
      .run(
        'agy_conv_1',
        'Antigravity 架构评审',
        opts.oldRepoDir,
        'gemini-2.5-pro',
        '2026-12-04T08:00:00.000Z',
        '2026-12-04T08:05:00.000Z',
      );
  } finally {
    agyDb.close();
  }
  fs.writeFileSync(
    path.join(agyBrain, 'task.md'),
    '# Antigravity Task\n- Review M4 route contracts\n',
    'utf8',
  );
}

describe('M4 Track M4-C: v4-sessions-routes & M5RuntimeBundle Integration', { timeout: 180_000 }, () => {
  it('enforces 401/403 auth, scan-roots GET/PUT validation, and invalid param/query 400 errors on all 8 endpoints', async () => {
    const iso = makeIsolatedEnv('ad-v4sess-auth-');
    const handle = await startM5Daemon(iso);
    try {
      assert.equal(typeof createV4SessionsRoutes, 'function');

      const authRoutes = [
        ['GET', '/api/native-sessions'],
        ['POST', '/api/native-sessions/reindex'],
        ['GET', '/api/native-sessions/scan-roots'],
        ['PUT', '/api/native-sessions/scan-roots'],
        ['GET', '/api/native-sessions/ns_missing/transcript'],
        ['GET', '/api/native-sessions/ns_missing/briefing'],
        ['POST', '/api/native-sessions/ns_missing/fork'],
        ['POST', '/api/native-sessions/ns_missing/handoff'],
      ] as const;

      for (const [method, p] of authRoutes) {
        const res = await rawM3HttpRequest(handle, { method, path: p });
        assert.equal(res.status, 401, `${method} ${p} must return 401 without bearer token`);
      }

      const badHost = await rawM3HttpRequest(handle, {
        method: 'GET',
        path: '/api/native-sessions',
        headers: { Authorization: `Bearer ${handle.daemonToken}`, Host: 'evil.example.com' },
      });
      assert.equal(badHost.status, 403);

      const badOrigin = await rawM3HttpRequest(handle, {
        method: 'POST',
        path: '/api/native-sessions/reindex',
        headers: {
          Authorization: `Bearer ${handle.daemonToken}`,
          Origin: 'https://evil.example.com',
        },
      });
      assert.equal(badOrigin.status, 403);

      // Scan roots GET default
      const getRoots = await m3Api(handle, 'GET', '/api/native-sessions/scan-roots');
      assert.equal(getRoots.status, 200);
      const parsedRoots = NativeSessionScanRootsConfigSchema.parse(getRoots.body);
      assert.equal(parsedRoots.includeDefaultWindowsRoots, true);
      assert.deepEqual(parsedRoots.extraRoots, []);

      // Scan roots PUT rejects relative path
      const badRoot = await m3Api<ApiErrorBody>(handle, 'PUT', '/api/native-sessions/scan-roots', {
        includeDefaultWindowsRoots: true,
        extraRoots: ['relative/sessions/dir'],
      });
      assert.equal(badRoot.status, 400);
      assert.equal(badRoot.body.code, 'INVALID_PATH');

      // Scan roots PUT accepts valid absolute + explicit UNC roots and deduplicates
      const customExtra = path.join(iso.tmp, 'custom-claude-root');
      const putRoots = await m3Api(handle, 'PUT', '/api/native-sessions/scan-roots', {
        includeDefaultWindowsRoots: true,
        extraRoots: [customExtra, customExtra, '\\\\wsl$\\Ubuntu\\home\\dev\\.claude'],
      });
      assert.equal(putRoots.status, 200);
      const updatedRoots = NativeSessionScanRootsConfigSchema.parse(putRoots.body);
      assert.equal(updatedRoots.extraRoots.length, 2);

      // Duplicate query parameters & invalid limit rejected with 400 INVALID_QUERY
      const dupQuery = await m3Api<ApiErrorBody>(
        handle,
        'GET',
        '/api/native-sessions?source=claude-code&source=codex',
      );
      assert.equal(dupQuery.status, 400);
      assert.equal(dupQuery.body.code, 'INVALID_QUERY');

      const badLimit = await m3Api<ApiErrorBody>(handle, 'GET', '/api/native-sessions?limit=0');
      assert.equal(badLimit.status, 400);
      assert.equal(badLimit.body.code, 'INVALID_QUERY');

      const overLimit = await m3Api<ApiErrorBody>(handle, 'GET', '/api/native-sessions?limit=500');
      assert.equal(overLimit.status, 400);
      assert.equal(overLimit.body.code, 'INVALID_QUERY');

      // Missing session 404
      const missingTranscript = await m3Api<ApiErrorBody>(
        handle,
        'GET',
        '/api/native-sessions/ns_not_found/transcript',
      );
      assert.equal(missingTranscript.status, 404);
      assert.equal(missingTranscript.body.code, 'NATIVE_SESSION_NOT_FOUND');

      const missingBriefing = await m3Api<ApiErrorBody>(
        handle,
        'GET',
        '/api/native-sessions/ns_not_found/briefing',
      );
      assert.equal(missingBriefing.status, 404);
      assert.equal(missingBriefing.body.code, 'NATIVE_SESSION_NOT_FOUND');

      // Non-object reindex body rejected with 400 INVALID_BODY
      const badReindexBody = await m3Api<ApiErrorBody>(
        handle,
        'POST',
        '/api/native-sessions/reindex',
        ['claude-code'],
      );
      assert.equal(badReindexBody.status, 400);
      assert.equal(badReindexBody.body.code, 'INVALID_BODY');
    } finally {
      await handle.shutdown();
      await cleanupDir(iso.tmp);
    }
  });

  it('indexes 6-source fixtures via empty-body POST reindex, supports FTS5 >=3 CJK & 1..2 CJK fallback + pagination, transcripts, briefings, Safe Fork, handoff + autoSend driver run, and zero external mutations', async () => {
    const iso = makeCanonicalHomeEnv('ad-v4sess-e2e-');
    const oldRepoDir = createTempGitRepo(iso.tmp, 'old-repo', 'main');
    const targetRepoDir = createTempGitRepo(iso.tmp, 'target-repo', 'main');
    fs.writeFileSync(path.join(targetRepoDir, 'pending.txt'), 'uncommitted diff\n', 'utf8');

    seedSixSourceFixtures({
      home: iso.home,
      appData: iso.appData,
      oldRepoDir,
    });
    const externalSnapshotBefore = snapshotTree(iso.home);

    let bundle: M5RuntimeBundle | undefined;
    const handle = await startDaemonRuntime({
      stateDir: path.join(iso.tmp, 'state'),
      host: '127.0.0.1',
      port: 0,
      env: iso.env,
      configureServer: (ctx) => {
        const configured = m5ConfigureServer({
          env: iso.env,
          userHomeDir: iso.home,
          wakeupDebounceMs: 10,
          autoScanNativeSessions: false,
        })(ctx);
        bundle = configured.bundle;
        return configured;
      },
    });

    try {
      assert.ok(bundle !== undefined);
      await bundle.presets.waitForStartup(5000);

      // 1. Empty-body POST /api/native-sessions/reindex (no Content-Type, no body)
      const emptyReindexRaw = await rawM3HttpRequest(handle, {
        method: 'POST',
        path: '/api/native-sessions/reindex',
        headers: apiHeaders(handle),
      });
      assert.equal(emptyReindexRaw.status, 200, emptyReindexRaw.text);
      const reindexRes = ReindexNativeSessionsResponseSchema.parse(JSON.parse(emptyReindexRaw.text));
      assert.equal(reindexRes.upsertedCount, 6);
      assert.equal(reindexRes.totalIndexed, 6);
      for (const src of ['claude-code', 'codex', 'opencode', 'pi', 'cursor', 'antigravity'] as const) {
        assert.equal(reindexRes.bySource[src].upserted, 1, `Expected 1 upserted session for ${src}`);
      }

      const eventsAfterReindex = await listEvents(handle);
      assert.equal(
        eventsAfterReindex.filter((ev) => ev.event_type === 'native_session.indexed').length,
        6,
      );

      // 2. GET /api/native-sessions list, filters, >=3 CJK FTS5, 1..2 CJK fallback, pagination
      const listAll = ListNativeSessionsResponseSchema.parse(
        (await m3Api(handle, 'GET', '/api/native-sessions?limit=2&offset=1')).body,
      );
      assert.equal(listAll.total, 6);
      assert.equal(listAll.sessions.length, 2);
      assert.equal(listAll.ftsReady, true);
      assert.ok(listAll.lastScannedAt !== null);

      // >= 3 char CJK FTS5 search
      const ftsCjk3 = ListNativeSessionsResponseSchema.parse(
        (await m3Api(handle, 'GET', `/api/native-sessions?q=${encodeURIComponent('中间件')}`)).body,
      );
      assert.equal(ftsCjk3.total, 2); // claude-code + pi both mention 中间件

      // 1..2 char CJK fallback + ASCII token ("鉴权 bug")
      const fallbackCjk2 = ListNativeSessionsResponseSchema.parse(
        (await m3Api(handle, 'GET', `/api/native-sessions?q=${encodeURIComponent('鉴权 bug')}`)).body,
      );
      assert.equal(fallbackCjk2.total, 1);
      assert.equal(fallbackCjk2.sessions[0]!.source, 'claude-code');

      // ZDR ciphertext MUST NOT be indexed into FTS5
      const zdrLeakSearch = ListNativeSessionsResponseSchema.parse(
        (await m3Api(handle, 'GET', '/api/native-sessions?q=SECRET_OPAQUE_ZDR_CIPHERTEXT_SHOULD_NOT_INDEX')).body,
      );
      assert.equal(zdrLeakSearch.total, 0);

      // Filter by source & endReason
      const codexErrorList = ListNativeSessionsResponseSchema.parse(
        (await m3Api(handle, 'GET', '/api/native-sessions?source=codex&endReason=error_cascade')).body,
      );
      assert.equal(codexErrorList.total, 1);
      assert.equal(codexErrorList.sessions[0]!.hasEncryptedReasoning, true);
      assert.equal(codexErrorList.sessions[0]!.storageKind, 'jsonl_zst');

      const allSessionsRes = ListNativeSessionsResponseSchema.parse(
        (await m3Api(handle, 'GET', '/api/native-sessions?limit=50&offset=0')).body,
      );
      const claudeSession = allSessionsRes.sessions.find((s) => s.source === 'claude-code')!;
      const codexSession = allSessionsRes.sessions.find((s) => s.source === 'codex')!;
      const opencodeSession = allSessionsRes.sessions.find((s) => s.source === 'opencode')!;
      const piSession = allSessionsRes.sessions.find((s) => s.source === 'pi')!;
      const cursorSession = allSessionsRes.sessions.find((s) => s.source === 'cursor')!;
      assert.equal(cursorSession.supportsNativeResume, false);
      assert.equal(opencodeSession.compactionFilteredCount, 1);
      assert.equal(claudeSession.hasBranching, true);
      assert.equal(piSession.hasBranching, true);

      // 3. GET /api/native-sessions/:id/transcript (ZDR, compaction, branches)
      const codexTranscript = GetNativeSessionTranscriptResponseSchema.parse(
        (await m3Api(handle, 'GET', `/api/native-sessions/${codexSession.id}/transcript`)).body,
      );
      assert.equal(codexTranscript.redactedZdrCount, 1);
      assert.equal(
        codexTranscript.nodes.some((n) => n.redactedZdr && n.text.includes('ZDR')),
        true,
      );

      const ocTranscript = GetNativeSessionTranscriptResponseSchema.parse(
        (await m3Api(handle, 'GET', `/api/native-sessions/${opencodeSession.id}/transcript`)).body,
      );
      assert.equal(ocTranscript.compactionFilteredCount, 1);
      assert.equal(
        ocTranscript.nodes.some((n) => n.text.includes('Synthetic compaction summary')),
        false,
      );

      const piDefaultTranscript = GetNativeSessionTranscriptResponseSchema.parse(
        (await m3Api(handle, 'GET', `/api/native-sessions/${piSession.id}/transcript`)).body,
      );
      assert.equal(piDefaultTranscript.branches.length, 2);
      const altPiBranch = piDefaultTranscript.branches.find(
        (b) => b.branchId !== piDefaultTranscript.activeBranchId,
      )!;
      const piAltTranscript = GetNativeSessionTranscriptResponseSchema.parse(
        (
          await m3Api(
            handle,
            'GET',
            `/api/native-sessions/${piSession.id}/transcript?branchId=${encodeURIComponent(altPiBranch.branchId)}`,
          )
        ).body,
      );
      assert.equal(piAltTranscript.activeBranchId, altPiBranch.branchId);
      assert.equal(
        piAltTranscript.nodes.some((n) => n.text.includes('RBAC table approach')),
        true,
      );

      // 4. Create target Git & Virtual workspaces + specialist agents for Fork & Handoff
      const targetWs = WorkspaceResponseSchema.parse(
        (await m3Api(handle, 'POST', '/api/workspaces', { name: 'Target Git', repoPath: targetRepoDir })).body,
      ).workspace;
      const virtualWs = WorkspaceResponseSchema.parse(
        (await m3Api(handle, 'POST', '/api/workspaces', { name: 'Virtual Notes', kind: 'virtual', repoPath: null })).body,
      ).workspace;

      const agPlanner = RosterAgentResponseSchema.parse(
        (
          await m3Api(handle, 'POST', '/api/roster-agents', {
            id: 'ag_v4_planner',
            displayName: 'Planner Role',
            adapterId: 'claude-code',
            canDelegate: true,
            enabled: true,
          })
        ).body,
      ).agent;
      const agClaudeSpec = RosterAgentResponseSchema.parse(
        (
          await m3Api(handle, 'POST', '/api/roster-agents', {
            id: 'ag_v4_claude_spec',
            displayName: 'Claude Specialist',
            adapterId: 'claude-code',
            canDelegate: false,
            enabled: true,
          })
        ).body,
      ).agent;
      const agCodexSpec = RosterAgentResponseSchema.parse(
        (
          await m3Api(handle, 'POST', '/api/roster-agents', {
            id: 'ag_v4_codex_spec',
            displayName: 'Codex Specialist',
            adapterId: 'codex',
            canDelegate: false,
            enabled: true,
          })
        ).body,
      ).agent;
      const agOcSpec = RosterAgentResponseSchema.parse(
        (
          await m3Api(handle, 'POST', '/api/roster-agents', {
            id: 'ag_v4_oc_spec',
            displayName: 'OpenCode Specialist',
            adapterId: 'opencode',
            canDelegate: false,
            enabled: true,
          })
        ).body,
      ).agent;
      const agPiSpec = RosterAgentResponseSchema.parse(
        (
          await m3Api(handle, 'POST', '/api/roster-agents', {
            id: 'ag_v4_pi_spec',
            displayName: 'Pi Specialist',
            adapterId: 'pi',
            canDelegate: false,
            enabled: true,
          })
        ).body,
      ).agent;

      // 5. GET /api/native-sessions/:id/briefing (deterministic 2048..4096 bytes + live git status)
      const briefingRes = GetNativeSessionBriefingResponseSchema.parse(
        (
          await m3Api(
            handle,
            'GET',
            `/api/native-sessions/${claudeSession.id}/briefing?targetWorkspaceId=${targetWs.id}&branchId=cc_a2_branch_a`,
          )
        ).body,
      );
      assert.ok(
        briefingRes.briefing.byteLength >= BRIEFING_MIN_BYTES &&
          briefingRes.briefing.byteLength <= BRIEFING_MAX_BYTES,
        `Briefing byteLength=${briefingRes.briefing.byteLength} outside [2048, 4096]`,
      );
      assert.equal(
        Buffer.byteLength(briefingRes.briefing.markdown, 'utf8'),
        briefingRes.briefing.byteLength,
      );
      assert.ok(briefingRes.briefing.gitStatusHint?.includes('pending.txt'));

      const missingBriefWs = await m3Api<ApiErrorBody>(
        handle,
        'GET',
        `/api/native-sessions/${claudeSession.id}/briefing?targetWorkspaceId=ws_missing`,
      );
      assert.equal(missingBriefWs.status, 404);
      assert.equal(missingBriefWs.body.code, 'WORKSPACE_NOT_FOUND');

      // 6. POST /api/native-sessions/:id/fork error guards + 4 CLI Safe Forks
      const cursorFork = await m3Api<ApiErrorBody>(
        handle,
        'POST',
        `/api/native-sessions/${cursorSession.id}/fork`,
        { targetWorkspaceId: targetWs.id },
      );
      assert.equal(cursorFork.status, 400);
      assert.equal(cursorFork.body.code, 'NATIVE_RESUME_UNSUPPORTED');

      const plannerRoleFork = await m3Api<ApiErrorBody>(
        handle,
        'POST',
        `/api/native-sessions/${claudeSession.id}/fork`,
        { targetWorkspaceId: targetWs.id, rosterAgentId: agPlanner.id },
      );
      assert.equal(plannerRoleFork.status, 400);
      assert.equal(plannerRoleFork.body.code, 'INVALID_ROLE_FOR_SAFE_FORK');

      const virtualFork = await m3Api<ApiErrorBody>(
        handle,
        'POST',
        `/api/native-sessions/${claudeSession.id}/fork`,
        { targetWorkspaceId: virtualWs.id, rosterAgentId: agClaudeSpec.id },
      );
      assert.equal(virtualFork.status, 400);
      assert.equal(virtualFork.body.code, 'WORKSPACE_PATH_REQUIRED');

      // Claude worktree Safe Fork
      const ccForkRes = await m3Api(
        handle,
        'POST',
        `/api/native-sessions/${claudeSession.id}/fork`,
        {
          targetWorkspaceId: targetWs.id,
          rosterAgentId: agClaudeSpec.id,
          branchId: 'cc_a2_branch_a',
          isolationMode: 'worktree',
        },
      );
      assert.equal(ccForkRes.status, 201);
      const ccFork = ForkNativeSessionResponseSchema.parse(ccForkRes.body);
      assert.equal(ccFork.isolationMode, 'worktree');
      assert.ok(fs.existsSync(ccFork.targetCwd));
      const ccOverlayId = buildDirectSpecialistSessionId(ccFork.channel.id, agClaudeSpec.id);
      const ccOverlayFile = path.join(
        handle.paths.sandboxesDir,
        ccOverlayId,
        'claude-config',
        'projects',
        encodeClaudeProjectDir(ccFork.targetCwd),
        `${ccFork.forkedNativeSessionId}.jsonl`,
      );
      assert.equal(fs.existsSync(ccOverlayFile), true);

      // Codex .jsonl.zst Safe Fork
      const cxFork = ForkNativeSessionResponseSchema.parse(
        (
          await m3Api(handle, 'POST', `/api/native-sessions/${codexSession.id}/fork`, {
            targetWorkspaceId: targetWs.id,
            rosterAgentId: agCodexSpec.id,
            isolationMode: 'local',
          })
        ).body,
      );
      const cxOverlayId = buildDirectSpecialistSessionId(cxFork.channel.id, agCodexSpec.id);
      assert.equal(
        fs.existsSync(path.join(handle.paths.sandboxesDir, cxOverlayId, 'pending-fork.json')),
        true,
      );

      // OpenCode Safe Fork
      const ocFork = ForkNativeSessionResponseSchema.parse(
        (
          await m3Api(handle, 'POST', `/api/native-sessions/${opencodeSession.id}/fork`, {
            targetWorkspaceId: targetWs.id,
            rosterAgentId: agOcSpec.id,
            isolationMode: 'local',
          })
        ).body,
      );
      const ocOverlayId = buildDirectSpecialistSessionId(ocFork.channel.id, agOcSpec.id);
      assert.equal(
        fs.existsSync(
          path.join(handle.paths.sandboxesDir, ocOverlayId, 'opencode-data', 'opencode', 'opencode.db'),
        ),
        true,
      );

      // Pi branch Safe Fork
      const piFork = ForkNativeSessionResponseSchema.parse(
        (
          await m3Api(handle, 'POST', `/api/native-sessions/${piSession.id}/fork`, {
            targetWorkspaceId: targetWs.id,
            rosterAgentId: agPiSpec.id,
            branchId: altPiBranch.branchId,
            isolationMode: 'local',
          })
        ).body,
      );
      const piOverlayId = buildDirectSpecialistSessionId(piFork.channel.id, agPiSpec.id);
      assert.equal(
        fs.existsSync(path.join(handle.paths.sandboxesDir, piOverlayId, 'pi-agent', 'session.jsonl')),
        true,
      );

      // 7. POST /api/native-sessions/:id/handoff (virtual autoSend=false + live git autoSend=true driver run)
      const virtHandoffRes = await m3Api(
        handle,
        'POST',
        `/api/native-sessions/${cursorSession.id}/handoff`,
        {
          targetWorkspaceId: virtualWs.id,
          targetRoleId: agClaudeSpec.id,
          extraNote: '仅做方案核对，不改文件。',
          autoSend: false,
        },
      );
      assert.equal(virtHandoffRes.status, 201);
      const virtHandoff = HandoffNativeSessionResponseSchema.parse(virtHandoffRes.body);
      assert.equal(virtHandoff.runTriggered, false);
      assert.equal(virtHandoff.message.content.includes('仅做方案核对，不改文件。'), true);

      const liveHandoffRes = await m3Api(
        handle,
        'POST',
        `/api/native-sessions/${cursorSession.id}/handoff`,
        {
          targetWorkspaceId: targetWs.id,
          targetRoleId: agClaudeSpec.id,
          isolationMode: 'local',
          autoSend: true,
        },
      );
      assert.equal(liveHandoffRes.status, 201);
      const liveHandoff = HandoffNativeSessionResponseSchema.parse(liveHandoffRes.body);
      assert.equal(liveHandoff.runTriggered, true);

      // Verify real fake-claude driver run executed and produced an assistant reply in the handoff channel
      await waitUntil(async () => {
        const events = await listEvents(handle);
        const completed = events.some(
          (ev: EventEnvelope) =>
            ev.channel_id === liveHandoff.channel.id && ev.event_type === 'run.completed',
        );
        if (!completed) return false;
        const msgs = ListChannelMessagesResponseSchema.parse(
          (
            await m3Api(
              handle,
              'GET',
              `/api/channels/${liveHandoff.channel.id}/messages`,
            )
          ).body,
        );
        return msgs.messages.some((m) => m.senderType === 'agent');
      }, 20_000);

      // 8. Verify ZERO external fixture mutations after reindex, transcript, briefing, fork, and handoff
      assertTreeUnchanged(iso.home, externalSnapshotBefore);
    } finally {
      await handle.shutdown();
      await cleanupDir(iso.tmp);
    }
  });

  it('supports non-blocking autoScanNativeSessions startup option and disposes cleanly before SQLite closes on rapid shutdown', async () => {
    const iso = makeCanonicalHomeEnv('ad-v4sess-autoscan-');
    const oldRepoDir = createTempGitRepo(iso.tmp, 'auto-repo', 'main');
    const claudeProj = path.join(iso.home, '.claude', 'projects', 'D--auto-repo');
    fs.mkdirSync(claudeProj, { recursive: true });
    fs.writeFileSync(
      path.join(claudeProj, 'cc_auto_1.jsonl'),
      [
        JSON.stringify({
          type: 'user',
          uuid: 'au1',
          parentUuid: null,
          sessionId: 'cc_auto_1',
          cwd: oldRepoDir,
          timestamp: '2026-12-05T10:00:00.000Z',
          message: { role: 'user', content: 'Auto startup scan verification' },
        }),
        JSON.stringify({
          type: 'assistant',
          uuid: 'aa1',
          parentUuid: 'au1',
          sessionId: 'cc_auto_1',
          cwd: oldRepoDir,
          timestamp: '2026-12-05T10:00:02.000Z',
          message: { role: 'assistant', content: [{ type: 'text', text: 'Verified.' }] },
        }),
      ].join('\n') + '\n',
      'utf8',
    );

    let bundle: M5RuntimeBundle | undefined;
    const handle = await startDaemonRuntime({
      stateDir: path.join(iso.tmp, 'state'),
      host: '127.0.0.1',
      port: 0,
      env: iso.env,
      configureServer: (ctx) => {
        const configured = m5ConfigureServer({
          env: iso.env,
          userHomeDir: iso.home,
          autoScanNativeSessions: true,
        })(ctx);
        bundle = configured.bundle;
        return configured;
      },
    });

    try {
      assert.ok(bundle !== undefined);
      assert.ok(bundle.nativeSessionIndexer !== undefined);
      assert.ok(bundle.safeForkService !== undefined);
      assert.ok(bundle.briefingExtractor !== undefined);

      await waitUntil(async () => {
        const res = ListNativeSessionsResponseSchema.parse(
          (await m3Api(handle, 'GET', '/api/native-sessions')).body,
        );
        return res.total === 1;
      });
    } finally {
      await handle.shutdown();
      await cleanupDir(iso.tmp);
    }

    // Also test rapid shutdown right after auto-scan kick-off (must never throw ERR_SQLITE_ERROR)
    const isoRapid = makeCanonicalHomeEnv('ad-v4sess-rapid-');
    const rapidProj = path.join(isoRapid.home, '.claude', 'projects', 'D--rapid');
    fs.mkdirSync(rapidProj, { recursive: true });
    fs.writeFileSync(
      path.join(rapidProj, 'cc_rapid_1.jsonl'),
      JSON.stringify({
        type: 'user',
        uuid: 'ru1',
        parentUuid: null,
        sessionId: 'cc_rapid_1',
        cwd: isoRapid.tmp,
        timestamp: '2026-12-05T10:00:00.000Z',
        message: { role: 'user', content: 'Rapid shutdown check' },
      }) + '\n',
      'utf8',
    );
    const rapidHandle = await startDaemonRuntime({
      stateDir: path.join(isoRapid.tmp, 'state'),
      host: '127.0.0.1',
      port: 0,
      env: isoRapid.env,
      configureServer: m5ConfigureServer({
        env: isoRapid.env,
        userHomeDir: isoRapid.home,
        autoScanNativeSessions: true,
      }),
    });
    await rapidHandle.shutdown();
    await cleanupDir(isoRapid.tmp);
  });

  it('AD-24 & AD-27: dedups custom-root Claude JSONL across sources, emits missing-root diagnostics, returns 500 SCAN_ROOTS_CONFIG_ERROR with redacted stderr, and redacts absolute paths from PUT 400 NOT_A_REGULAR_FILE', async () => {
    const iso = makeCanonicalHomeEnv('ad-24-27-http-');
    const customRoot = path.join(iso.tmp, 'custom-sessions');
    const missingRoot = path.join(iso.tmp, 'missing-sessions');
    fs.mkdirSync(customRoot, { recursive: true });
    fs.writeFileSync(
      path.join(customRoot, 'claude-custom.jsonl'),
      [
        JSON.stringify({
          type: 'user',
          uuid: 'cu1',
          parentUuid: null,
          sessionId: 'cc_custom_http_1',
          cwd: iso.tmp,
          timestamp: '2026-12-06T12:30:00.000Z',
          message: { role: 'user', content: 'Custom root HTTP AD-24 test' },
        }),
        JSON.stringify({
          type: 'assistant',
          uuid: 'ca1',
          parentUuid: 'cu1',
          sessionId: 'cc_custom_http_1',
          cwd: iso.tmp,
          timestamp: '2026-12-06T12:30:02.000Z',
          message: { role: 'assistant', content: [{ type: 'text', text: 'Confirmed single owner.' }] },
        }),
      ].join('\n') + '\n',
      'utf8',
    );

    const stateDir = path.join(iso.tmp, 'state');
    const handle = await startDaemonRuntime({
      stateDir,
      host: '127.0.0.1',
      port: 0,
      env: iso.env,
      configureServer: m5ConfigureServer({
        env: iso.env,
        userHomeDir: iso.home,
        autoScanNativeSessions: false,
      }),
    });

    try {
      const putOk = await m3Api(handle, 'PUT', '/api/native-sessions/scan-roots', {
        includeDefaultWindowsRoots: false,
        extraRoots: [customRoot, missingRoot],
      });
      assert.equal(putOk.status, 200);
      const parsedPut = NativeSessionScanRootsConfigSchema.parse(putOk.body);
      assert.ok(parsedPut.diagnostics?.some((d) => d.code === 'ENOENT' && d.path === missingRoot));

      const getOk = await m3Api(handle, 'GET', '/api/native-sessions/scan-roots');
      assert.equal(getOk.status, 200);
      const parsedGet = NativeSessionScanRootsConfigSchema.parse(getOk.body);
      assert.ok(parsedGet.diagnostics?.some((d) => d.code === 'ENOENT' && d.path === missingRoot));

      const reindexRes = ReindexNativeSessionsResponseSchema.parse(
        (await m3Api(handle, 'POST', '/api/native-sessions/reindex', {})).body,
      );
      assert.equal(reindexRes.upsertedCount, 1);
      assert.equal(reindexRes.totalIndexed, 1);
      assert.equal(reindexRes.bySource['claude-code'].upserted, 1);
      assert.equal(reindexRes.bySource.codex.upserted, 0);
      assert.equal(reindexRes.bySource.pi.upserted, 0);
      assert.equal(reindexRes.bySource.cursor.upserted, 0);
      assert.ok(reindexRes.diagnostics.some((d) => d.code === 'ENOENT' && d.path === missingRoot));

      // AD-27: Replace native-session-scan-config.json with a directory -> GET returns 500, PUT returns 400 with redacted path
      const configPath = path.join(stateDir, 'native-session-scan-config.json');
      fs.unlinkSync(configPath);
      fs.mkdirSync(configPath);

      const stderrLines: string[] = [];
      const origWrite = process.stderr.write.bind(process.stderr);
      process.stderr.write = ((chunk: string | Uint8Array): boolean => {
        stderrLines.push(typeof chunk === 'string' ? chunk : Buffer.from(chunk).toString('utf8'));
        return true;
      }) as typeof process.stderr.write;

      try {
        const faultGet = await rawM3HttpRequest(handle, {
          method: 'GET',
          path: '/api/native-sessions/scan-roots',
          headers: apiHeaders(handle),
        });
        assert.equal(faultGet.status, 500);
        assert.equal(faultGet.text.includes(iso.tmp), false, '500 response must redact raw host path');
        const faultBody = JSON.parse(faultGet.text) as ApiErrorBody & { details?: Record<string, unknown> };
        assert.equal(faultBody.code, 'SCAN_ROOTS_CONFIG_ERROR');
        assert.ok(typeof faultBody.details?.['correlationId'] === 'string');

        const faultPut = await rawM3HttpRequest(handle, {
          method: 'PUT',
          path: '/api/native-sessions/scan-roots',
          headers: { ...apiHeaders(handle), 'Content-Type': 'application/json' },
          body: JSON.stringify({ includeDefaultWindowsRoots: true, extraRoots: [] }),
        });
        assert.equal(faultPut.status, 400);
        assert.equal(faultPut.text.includes(iso.tmp), false, '400 response must redact raw host path');
        assert.equal(faultPut.text.includes(stateDir), false, '400 response must redact stateDir path');
        const putErrBody = JSON.parse(faultPut.text) as ApiErrorBody & { details?: Record<string, unknown> };
        assert.equal(putErrBody.code, 'NOT_A_REGULAR_FILE');
        assert.equal(putErrBody.details?.['target'], 'native-session-scan-config.json');
      } finally {
        process.stderr.write = origWrite;
      }

      const stderrText = stderrLines.join('');
      assert.ok(stderrText.includes('SCAN_ROOTS_CONFIG_ERROR'));
      assert.ok(stderrText.includes('NOT_A_REGULAR_FILE'));
      assert.equal(stderrText.includes(iso.tmp), false, 'stderr lines must redact raw host path');
    } finally {
      await handle.shutdown();
      await cleanupDir(iso.tmp);
    }
  });
});
