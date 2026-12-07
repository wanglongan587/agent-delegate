import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { describe, it } from 'node:test';
import zlib from 'node:zlib';
import { startWave2Daemon } from '../harness/wave2-client.mjs';

function gitInDir(cwd, args) {
  return spawnSync('git', ['--no-optional-locks', '-c', 'core.quotepath=false', ...args], {
    cwd,
    encoding: 'utf8',
    env: {
      PATH: process.env.PATH || (process.platform === 'win32' ? '' : '/usr/bin:/bin'),
      ...(process.platform === 'win32'
        ? {
            SystemRoot: process.env.SystemRoot || process.env.WINDIR || 'C:\\Windows',
            ComSpec: process.env.ComSpec || 'C:\\Windows\\System32\\cmd.exe',
            PATHEXT: process.env.PATHEXT || '.COM;.EXE;.BAT;.CMD',
            ...(process.env.TMP ? { TMP: process.env.TMP } : {}),
            ...(process.env.TEMP ? { TEMP: process.env.TEMP } : {}),
          }
        : {}),
    },
  });
}

function gitCheckedInDir(cwd, args) {
  const res = gitInDir(cwd, args);
  assert.equal(res.status, 0, `git ${args.join(' ')} failed (${res.status}): ${res.stderr || res.stdout}`);
  return res.stdout;
}

function encodeClaudeProjectDir(targetCwd) {
  return targetCwd.replace(/[^A-Za-z0-9-]/g, '-');
}

function findNewOverlayDir(sandboxesDir, beforeSet) {
  if (!fs.existsSync(sandboxesDir)) return null;
  const dirs = fs.readdirSync(sandboxesDir).filter((name) => !beforeSet.has(name));
  return dirs.length > 0 ? path.join(sandboxesDir, dirs[0]) : null;
}

function snapshotFilesUnder(rootDirs) {
  const out = [];
  const visit = (target) => {
    if (!fs.existsSync(target)) return;
    const st = fs.lstatSync(target);
    if (st.isFile()) {
      out.push({
        filePath: path.resolve(target),
        mtimeMs: st.mtimeMs,
        sha256: crypto.createHash('sha256').update(fs.readFileSync(target)).digest('hex'),
      });
      return;
    }
    if (st.isDirectory()) {
      for (const entry of fs.readdirSync(target, { withFileTypes: true })) {
        visit(path.join(target, entry.name));
      }
    }
  };
  for (const dir of rootDirs) {
    visit(dir);
  }
  return out.sort((a, b) => a.filePath.localeCompare(b.filePath));
}

function assertSnapshotsUnchanged(rootDirs, before, contextLabel) {
  const after = snapshotFilesUnder(rootDirs);
  assert.equal(
    after.length,
    before.length,
    `External fixture file count mutated during ${contextLabel} (${before.length} -> ${after.length})`,
  );
  for (let i = 0; i < before.length; i += 1) {
    assert.equal(after[i].filePath, before[i].filePath);
    assert.equal(
      after[i].mtimeMs,
      before[i].mtimeMs,
      `External file mtime mutated during ${contextLabel}: ${before[i].filePath}`,
    );
    assert.equal(
      after[i].sha256,
      before[i].sha256,
      `External file bytes mutated during ${contextLabel}: ${before[i].filePath}`,
    );
  }
}

function seedPrivateAuth(extHome) {
  const writePriv = (relPath, data) => {
    const abs = path.join(extHome, relPath);
    fs.mkdirSync(path.dirname(abs), { recursive: true, mode: 0o700 });
    fs.writeFileSync(abs, `${JSON.stringify(data, null, 2)}\n`, { mode: 0o600 });
  };
  writePriv('.codex/auth.json', { token: 'fake-codex-token' });
  writePriv('.claude/.credentials.json', { claudeAiOauth: { accessToken: 'fake-claude-token' } });
  writePriv('.pi/agent/auth.json', { anthropic: { type: 'api_key', key: 'fake-pi-key' } });
  writePriv('.pi/agent/models.json', {
    providers: {
      anthropic: { models: [{ id: 'claude-sonnet-4-5' }] },
      openai: { models: [{ id: 'gpt-5-codex' }] },
    },
  });
  writePriv('.local/share/opencode/auth.json', {
    anthropic: { type: 'api', key: 'fake-opencode-key' },
  });
}

function seedSixSourceExternalFixtures(extHome, oldRepoDir) {
  const appData = path.join(extHome, 'AppData', 'Roaming');

  // 1. Claude Code: branched JSONL with >=3 CJK ("工作区隔离") & 2-char CJK ("鉴权")
  const claudeProj = path.join(extHome, '.claude', 'projects', 'D--old-auth-repo');
  fs.mkdirSync(claudeProj, { recursive: true });
  const claudeFile = path.join(claudeProj, 'cc_auth_1.jsonl');
  fs.writeFileSync(
    claudeFile,
    [
      JSON.stringify({
        type: 'user',
        uuid: 'cc_u1',
        parentUuid: null,
        sessionId: 'cc_auth_1',
        cwd: oldRepoDir,
        gitBranch: 'feat/auth-jwt',
        timestamp: '2026-12-01T09:00:00.000Z',
        message: { role: 'user', content: '修复鉴权中间件并验证工作区隔离下的 JWT token 校验' },
      }),
      JSON.stringify({
        type: 'assistant',
        uuid: 'cc_a1',
        parentUuid: 'cc_u1',
        sessionId: 'cc_auth_1',
        cwd: oldRepoDir,
        timestamp: '2026-12-01T09:00:05.000Z',
        message: {
          role: 'assistant',
          model: 'claude-sonnet-4-5',
          content: [
            { type: 'text', text: 'Checking src/auth.ts and worktree isolation boundaries.' },
            { type: 'tool_use', id: 'tu_edit_1', name: 'Edit', input: { file_path: 'src/auth.ts' } },
          ],
        },
      }),
      JSON.stringify({
        type: 'user',
        uuid: 'cc_tr_1',
        parentUuid: 'cc_a1',
        sessionId: 'cc_auth_1',
        cwd: oldRepoDir,
        timestamp: '2026-12-01T09:00:08.000Z',
        message: {
          role: 'user',
          content: [{ type: 'tool_result', tool_use_id: 'tu_edit_1', content: 'Updated src/auth.ts' }],
        },
      }),
      JSON.stringify({
        type: 'assistant',
        uuid: 'cc_a2_branch_a',
        parentUuid: 'cc_tr_1',
        sessionId: 'cc_auth_1',
        cwd: oldRepoDir,
        timestamp: '2026-12-01T09:00:12.000Z',
        message: {
          role: 'assistant',
          model: 'claude-sonnet-4-5',
          content: [{ type: 'text', text: 'Branch A: Added refresh token replay guard.' }],
        },
      }),
      JSON.stringify({
        type: 'assistant',
        uuid: 'cc_a2_branch_b',
        parentUuid: 'cc_tr_1',
        sessionId: 'cc_auth_1',
        cwd: oldRepoDir,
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

  // 2. Codex: real .jsonl.zst (node:zlib zstdCompressSync) + ZDR encrypted_content + state_5.sqlite
  const codexHome = path.join(extHome, '.codex');
  const codexSessionsDir = path.join(codexHome, 'sessions', '2026', '12', '02');
  fs.mkdirSync(codexSessionsDir, { recursive: true });
  const codexZstPath = path.join(codexSessionsDir, 'rollout-2026-12-02-codex_zst_1.jsonl.zst');
  const codexLines = [
    JSON.stringify({
      timestamp: '2026-12-02T10:00:00.000Z',
      type: 'session_meta',
      payload: { id: 'codex_zst_1', cwd: oldRepoDir, cli_version: '0.45.0' },
    }),
    JSON.stringify({
      timestamp: '2026-12-02T10:00:01.000Z',
      type: 'event_msg',
      payload: { type: 'user_message', message: '排查工作区隔离下的并发队列锁死错误' },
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
  fs.writeFileSync(codexZstPath, zlib.zstdCompressSync(Buffer.from(codexLines, 'utf8')));

  const codexDb = new DatabaseSync(path.join(codexHome, 'state_5.sqlite'));
  try {
    codexDb.exec(`
      CREATE TABLE threads (
        id TEXT PRIMARY KEY,
        title TEXT,
        cwd TEXT,
        git_branch TEXT,
        model TEXT,
        rollout_path TEXT,
        created_at TEXT,
        updated_at INTEGER
      );
    `);
    codexDb
      .prepare('INSERT INTO threads VALUES (?, ?, ?, ?, ?, ?, ?, ?)')
      .run(
        'codex_zst_1',
        'Codex 工作区隔离队列锁排查',
        oldRepoDir,
        'fix/queue-lock',
        'gpt-5-codex',
        codexZstPath,
        '2026-12-02T10:00:00.000Z',
        1764669606000,
      );
  } finally {
    codexDb.close();
  }

  // 3. OpenCode: opencode.db with synthetic compaction row
  const ocDir = path.join(extHome, '.local', 'share', 'opencode');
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
      .run('oc_ses_1', 'OpenCode 构建缓存优化', oldRepoDir, 1764660000000, 1764660010000);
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

  // 4. Pi v3 conversation tree with branches
  const piDir = path.join(extHome, '.pi', 'agent', 'sessions', 'proj-1');
  fs.mkdirSync(piDir, { recursive: true });
  fs.writeFileSync(
    path.join(piDir, 'pi_tree_1.jsonl'),
    [
      JSON.stringify({
        type: 'session',
        version: 3,
        id: 'pi_tree_1',
        timestamp: '2026-12-03T11:00:00.000Z',
        cwd: oldRepoDir,
      }),
      JSON.stringify({
        type: 'message',
        id: 'pi_u1',
        parentId: null,
        timestamp: '2026-12-03T11:00:01.000Z',
        message: { role: 'user', content: '设计路由权限策略树' },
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

  // 5. Cursor IDE: state.vscdb
  const cursorWs = path.join(appData, 'Cursor', 'User', 'workspaceStorage', 'ws_cursor_1');
  fs.mkdirSync(cursorWs, { recursive: true });
  fs.writeFileSync(
    path.join(cursorWs, 'workspace.json'),
    JSON.stringify({ folder: `file:///${oldRepoDir.replace(/\\/g, '/')}` }),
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
  const agyRoot = path.join(extHome, '.gemini', 'antigravity');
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
        oldRepoDir,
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

  return [
    path.join(extHome, '.claude', 'projects'),
    path.join(extHome, '.codex', 'sessions'),
    path.join(extHome, '.codex', 'state_5.sqlite'),
    path.join(extHome, '.local', 'share', 'opencode'),
    path.join(extHome, '.pi', 'agent', 'sessions'),
    path.join(appData, 'Cursor'),
    path.join(extHome, '.gemini', 'antigravity'),
  ];
}

async function waitForChannelAgentMessageCount(d, channelId, minCount, timeoutMs = 25_000) {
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

describe('Wave 2 M4: 6-Source Read-Only Native Sessions, FTS5/CJK Search, Safe Fork & Briefing Handoff E2E', () => {
  it('1. verifies 6-source read-only scan, FTS5 trigram + 1-2 char CJK fallback, incremental reindex & pruning, and exact zero-mutation proof', async () => {
    const extRoot = fs.realpathSync.native(
      fs.mkdtempSync(path.join(os.tmpdir(), 'ad-w2-m4-ext1-')),
    );
    let d = null;
    try {
      const extHome = path.join(extRoot, 'home');
      const oldRepoDir = path.join(extRoot, 'old-repo');
      fs.mkdirSync(extHome, { recursive: true, mode: 0o700 });
      fs.mkdirSync(oldRepoDir, { recursive: true });
      seedPrivateAuth(extHome);

      const fixtureRoots = seedSixSourceExternalFixtures(extHome, oldRepoDir);
      const snapshotBefore = snapshotFilesUnder(fixtureRoots);

      d = await startWave2Daemon({
        label: 'm4-scan-fts',
        seedAuth: false,
        env: {
          HOME: extHome,
          USERPROFILE: extHome,
          APPDATA: path.join(extHome, 'AppData', 'Roaming'),
          LOCALAPPDATA: path.join(extHome, 'AppData', 'Local'),
          XDG_DATA_HOME: path.join(extHome, '.local', 'share'),
          XDG_CONFIG_HOME: path.join(extHome, '.config'),
          AGENT_DELEGATE_AUTO_SCAN_NATIVE_SESSIONS: '0',
        },
      });
      const wsCollector = await d.openWsReplayCollector({ afterSeq: 0 });

      // 1. Initial 6-source reindex
      const reindex1 = await d.api('POST', '/api/native-sessions/reindex', {});
      assert.equal(reindex1.status, 200, reindex1.text);
      assert.equal(reindex1.json.upsertedCount, 6);
      assert.equal(reindex1.json.removedCount, 0);
      assert.equal(reindex1.json.totalIndexed, 6);
      for (const src of ['claude-code', 'codex', 'opencode', 'pi', 'cursor', 'antigravity']) {
        assert.equal(reindex1.json.bySource[src].upserted, 1, `Expected 1 upserted for ${src}`);
      }

      // Verify native_session.indexed WS events fired
      await wsCollector.waitForEvent((ev) => ev.event_type === 'native_session.indexed');
      await wsCollector.close();

      // 2. FTS5 trigram (>=3 CJK chars: "工作区隔离")
      const fts3 = await d.api(
        'GET',
        `/api/native-sessions?q=${encodeURIComponent('工作区隔离')}`,
      );
      assert.equal(fts3.status, 200);
      assert.equal(fts3.json.ftsReady, true);
      assert.equal(fts3.json.total, 2, 'Expected claude-code and codex to match "工作区隔离"');

      // 3. 1..2 char CJK fallback ("鉴权")
      const fts2 = await d.api(
        'GET',
        `/api/native-sessions?q=${encodeURIComponent('鉴权')}`,
      );
      assert.equal(fts2.status, 200);
      assert.equal(fts2.json.total, 1);
      assert.equal(fts2.json.sessions[0].source, 'claude-code');

      // 4. ZDR ciphertext must NEVER be indexed
      const zdrLeak = await d.api(
        'GET',
        '/api/native-sessions?q=SECRET_OPAQUE_ZDR_CIPHERTEXT_SHOULD_NOT_INDEX',
      );
      assert.equal(zdrLeak.status, 200);
      assert.equal(zdrLeak.json.total, 0);

      // 5. source & endReason filters + enriched metadata flags
      const codexErr = await d.api(
        'GET',
        '/api/native-sessions?source=codex&endReason=error_cascade',
      );
      assert.equal(codexErr.status, 200);
      assert.equal(codexErr.json.total, 1);
      assert.equal(codexErr.json.sessions[0].storageKind, 'jsonl_zst');
      assert.equal(codexErr.json.sessions[0].hasEncryptedReasoning, true);

      const allRes = await d.api('GET', '/api/native-sessions?limit=50&offset=0');
      assert.equal(allRes.status, 200);
      assert.equal(allRes.json.total, 6);
      const bySource = new Map(allRes.json.sessions.map((s) => [s.source, s]));
      assert.equal(bySource.get('cursor').supportsNativeResume, false);
      assert.equal(bySource.get('opencode').compactionFilteredCount, 1);
      assert.equal(bySource.get('claude-code').hasBranching, true);
      assert.equal(bySource.get('pi').hasBranching, true);

      // 6. Transcripts: ZDR skip, OpenCode compaction filter, Pi branches
      const codexTr = await d.api('GET', `/api/native-sessions/${bySource.get('codex').id}/transcript`);
      assert.equal(codexTr.status, 200);
      assert.equal(codexTr.json.redactedZdrCount, 1);
      assert.equal(codexTr.json.nodes.some((n) => n.redactedZdr), true);

      const ocTr = await d.api('GET', `/api/native-sessions/${bySource.get('opencode').id}/transcript`);
      assert.equal(ocTr.status, 200);
      assert.equal(ocTr.json.compactionFilteredCount, 1);
      assert.equal(ocTr.json.nodes.some((n) => n.text.includes('Synthetic compaction summary')), false);

      const piTr = await d.api('GET', `/api/native-sessions/${bySource.get('pi').id}/transcript`);
      assert.equal(piTr.status, 200);
      assert.equal(piTr.json.branches.length, 2);
      const altPiBranch = piTr.json.branches.find((b) => b.branchId !== piTr.json.activeBranchId);
      assert.ok(altPiBranch);
      const piAltTr = await d.api(
        'GET',
        `/api/native-sessions/${bySource.get('pi').id}/transcript?branchId=${encodeURIComponent(altPiBranch.branchId)}`,
      );
      assert.equal(piAltTr.status, 200);
      assert.equal(piAltTr.json.nodes.some((n) => n.text.includes('RBAC table approach')), true);

      // 7. Incremental second reindex skips all 6 unchanged files
      const reindex2 = await d.api('POST', '/api/native-sessions/reindex', {});
      assert.equal(reindex2.status, 200);
      assert.equal(reindex2.json.upsertedCount, 0);
      assert.equal(reindex2.json.skippedCount, 6);
      assert.equal(reindex2.json.removedCount, 0);
      assert.equal(reindex2.json.totalIndexed, 6);

      // Exact zero-mutation proof before deletion check
      assertSnapshotsUnchanged(fixtureRoots, snapshotBefore, 'scan + search + transcript + incremental reindex');

      // 8. Delete one fixture file (via explicit extra scan root so remaining 6-fixture proof stays crisp, or delete Pi file)
      const piFile = path.join(extHome, '.pi', 'agent', 'sessions', 'proj-1', 'pi_tree_1.jsonl');
      fs.unlinkSync(piFile);
      const reindexAfterDelete = await d.api('POST', '/api/native-sessions/reindex', {});
      assert.equal(reindexAfterDelete.status, 200);
      assert.equal(reindexAfterDelete.json.removedCount, 1);
      assert.equal(reindexAfterDelete.json.totalIndexed, 5);
      const searchDeleted = await d.api(
        'GET',
        `/api/native-sessions?q=${encodeURIComponent('路由权限策略树')}`,
      );
      assert.equal(searchDeleted.status, 200);
      assert.equal(searchDeleted.json.total, 0);
    } finally {
      if (d !== null) {
        await d.dispose();
      }
      fs.rmSync(extRoot, { recursive: true, force: true });
    }
  });

  it('2. verifies Cursor 400 NATIVE_RESUME_UNSUPPORTED, cross-worktree Safe Fork -> continuable sessions, BriefingExtractor (2048..4096 bytes + git status), handoff, and zero external mutation', async () => {
    const extRoot = fs.realpathSync.native(
      fs.mkdtempSync(path.join(os.tmpdir(), 'ad-w2-m4-ext2-')),
    );
    let d = null;
    try {
      const extHome = path.join(extRoot, 'home');
      const oldRepoDir = path.join(extRoot, 'old-repo');
      fs.mkdirSync(extHome, { recursive: true, mode: 0o700 });
      fs.mkdirSync(oldRepoDir, { recursive: true });
      seedPrivateAuth(extHome);

      const fixtureRoots = seedSixSourceExternalFixtures(extHome, oldRepoDir);
      const snapshotBefore = snapshotFilesUnder(fixtureRoots);

      d = await startWave2Daemon({
        label: 'm4-fork-handoff',
        seedAuth: false,
        env: {
          HOME: extHome,
          USERPROFILE: extHome,
          APPDATA: path.join(extHome, 'AppData', 'Roaming'),
          LOCALAPPDATA: path.join(extHome, 'AppData', 'Local'),
          XDG_DATA_HOME: path.join(extHome, '.local', 'share'),
          XDG_CONFIG_HOME: path.join(extHome, '.config'),
          AGENT_DELEGATE_AUTO_SCAN_NATIVE_SESSIONS: '0',
        },
      });
      const targetRepo = d.createGitRepo({ label: 'm4-target-git' });
      targetRepo.writeFile('pending-check.txt', 'uncommitted target change\n');

      const wsRes = await d.api('POST', '/api/workspaces', {
        name: 'M4 Target Git WS',
        repoPath: targetRepo.repoDir,
      });
      assert.equal(wsRes.status, 201, wsRes.text);
      const targetWs = wsRes.json.workspace;

      // Create canDelegate: false specialists for all 4 CLI adapters
      const makeSpec = async (displayName, monogram, adapterId) => {
        const res = await d.api('POST', '/api/roster-agents', {
          displayName,
          monogram,
          adapterId,
          canDelegate: false,
          enabled: true,
        });
        assert.equal(res.status, 201, res.text);
        return res.json.agent;
      };
      const agClaude = await makeSpec('M4 Claude Spec', 'CS', 'claude-code');
      const agCodex = await makeSpec('M4 Codex Spec', 'XS', 'codex');
      const agOpenCode = await makeSpec('M4 OpenCode Spec', 'OS', 'opencode');
      const agPi = await makeSpec('M4 Pi Spec', 'PS', 'pi');

      const reindexRes = await d.api('POST', '/api/native-sessions/reindex', {});
      assert.equal(reindexRes.status, 200);
      assert.equal(reindexRes.json.totalIndexed, 6);

      const listRes = await d.api('GET', '/api/native-sessions?limit=50');
      assert.equal(listRes.status, 200);
      const bySource = new Map(listRes.json.sessions.map((s) => [s.source, s]));

      const claudeSession = bySource.get('claude-code');
      const codexSession = bySource.get('codex');
      const opencodeSession = bySource.get('opencode');
      const piSession = bySource.get('pi');
      const cursorSession = bySource.get('cursor');
      const agySession = bySource.get('antigravity');

      // 1. Cursor IDE Safe Fork MUST reject with 400 NATIVE_RESUME_UNSUPPORTED
      const cursorFork = await d.api('POST', `/api/native-sessions/${cursorSession.id}/fork`, {
        targetWorkspaceId: targetWs.id,
      });
      assert.equal(cursorFork.status, 400);
      assert.equal(cursorFork.json.code, 'NATIVE_RESUME_UNSUPPORTED');

      // 2. BriefingExtractor deterministic UTF-8 bounds (2048..4096) & real git status --short
      for (const targetSession of [claudeSession, agySession]) {
        const briefRes = await d.api(
          'GET',
          `/api/native-sessions/${targetSession.id}/briefing?targetWorkspaceId=${encodeURIComponent(targetWs.id)}`,
        );
        assert.equal(briefRes.status, 200, briefRes.text);
        const { briefing } = briefRes.json;
        assert.ok(
          briefing.byteLength >= 2048 && briefing.byteLength <= 4096,
          `Briefing byteLength=${briefing.byteLength} for ${targetSession.source} outside [2048, 4096]`,
        );
        assert.equal(Buffer.byteLength(briefing.markdown, 'utf8'), briefing.byteLength);
        assert.equal(briefing.gitStatusHint?.includes('pending-check.txt'), true);
      }

      // 3. Claude Code cross-worktree Safe Fork -> Detached HEAD direct_<chId> + overlay clone + real continuable turns
      const sandboxesDir = path.join(d.stateDir, 'sandboxes');
      const sandboxesBeforeCc = new Set(fs.existsSync(sandboxesDir) ? fs.readdirSync(sandboxesDir) : []);
      const ccForkRes = await d.api('POST', `/api/native-sessions/${claudeSession.id}/fork`, {
        targetWorkspaceId: targetWs.id,
        rosterAgentId: agClaude.id,
        branchId: 'cc_a2_branch_a',
        isolationMode: 'worktree',
        autoStartRun: true,
        prompt: 'Verify cloned session context in new worktree',
      });
      assert.equal(ccForkRes.status, 201, ccForkRes.text);
      const ccFork = ccForkRes.json;
      assert.equal(ccFork.isolationMode, 'worktree');
      assert.equal(ccFork.runTriggered, true);
      assert.equal(
        gitCheckedInDir(ccFork.targetCwd, ['rev-parse', '--abbrev-ref', 'HEAD']).trim(),
        'HEAD',
        'Safe Fork worktree must use Detached HEAD',
      );
      const expectedDirectPrefix = `direct_${ccFork.channel.id}`;
      assert.equal(
        path.basename(ccFork.targetCwd).startsWith(expectedDirectPrefix) ||
          ccFork.targetCwd.includes(expectedDirectPrefix),
        true,
        `Expected targetCwd "${ccFork.targetCwd}" under direct_<chId>`,
      );

      const ccOverlayDir = findNewOverlayDir(sandboxesDir, sandboxesBeforeCc);
      assert.ok(ccOverlayDir, 'Expected new Claude SessionOverlay directory under sandboxesDir');
      const ccOverlayJsonl = path.join(
        ccOverlayDir,
        'claude-config',
        'projects',
        encodeClaudeProjectDir(ccFork.targetCwd),
        `${ccFork.forkedNativeSessionId}.jsonl`,
      );
      assert.equal(fs.existsSync(ccOverlayJsonl), true, 'Claude session clone must exist inside SessionOverlay');

      // Wait for first auto-started turn + verify second continuable turn succeeds
      await waitForChannelAgentMessageCount(d, ccFork.channel.id, 1);
      const followUpRes = await d.api('POST', `/api/channels/${ccFork.channel.id}/messages`, {
        content: 'Follow-up turn on forked Claude worktree session',
      });
      assert.equal(followUpRes.status, 201);
      const ccMsgs = await waitForChannelAgentMessageCount(d, ccFork.channel.id, 2);
      assert.equal(ccMsgs.length >= 2, true);

      // 4. Codex (.jsonl.zst) cross-worktree Safe Fork -> SessionOverlay + continuable turn
      const sandboxesBeforeCx = new Set(fs.existsSync(sandboxesDir) ? fs.readdirSync(sandboxesDir) : []);
      const cxForkRes = await d.api('POST', `/api/native-sessions/${codexSession.id}/fork`, {
        targetWorkspaceId: targetWs.id,
        rosterAgentId: agCodex.id,
        isolationMode: 'worktree',
        autoStartRun: true,
        prompt: 'Continue debugging queue lock in forked worktree',
      });
      assert.equal(cxForkRes.status, 201, cxForkRes.text);
      const cxOverlayDir = findNewOverlayDir(sandboxesDir, sandboxesBeforeCx);
      assert.ok(cxOverlayDir, 'Expected new Codex SessionOverlay directory under sandboxesDir');
      assert.equal(
        fs.existsSync(path.join(cxOverlayDir, 'codex-home', 'sessions')),
        true,
        'Codex session clone must exist inside SessionOverlay',
      );
      await waitForChannelAgentMessageCount(d, cxForkRes.json.channel.id, 1);

      // 5. Pi v3 branch Safe Fork -> SessionOverlay pi-agent/session.jsonl + continuable turn
      const sandboxesBeforePi = new Set(fs.existsSync(sandboxesDir) ? fs.readdirSync(sandboxesDir) : []);
      const piForkRes = await d.api('POST', `/api/native-sessions/${piSession.id}/fork`, {
        targetWorkspaceId: targetWs.id,
        rosterAgentId: agPi.id,
        branchId: 'pi_a1_left',
        isolationMode: 'worktree',
        autoStartRun: true,
        prompt: 'Continue RBAC table branch in forked worktree',
      });
      assert.equal(piForkRes.status, 201, piForkRes.text);
      const piOverlayDir = findNewOverlayDir(sandboxesDir, sandboxesBeforePi);
      assert.ok(piOverlayDir, 'Expected new Pi SessionOverlay directory under sandboxesDir');
      const piOverlayFile = path.join(piOverlayDir, 'pi-agent', 'session.jsonl');
      assert.equal(fs.existsSync(piOverlayFile), true);
      const piHeader = JSON.parse(fs.readFileSync(piOverlayFile, 'utf8').split('\n')[0]);
      assert.equal(fs.realpathSync.native(piHeader.cwd), fs.realpathSync.native(piForkRes.json.targetCwd));
      await waitForChannelAgentMessageCount(d, piForkRes.json.channel.id, 1);

      // 6. OpenCode Safe Fork -> isolated opencode-data/opencode/opencode.db + pending-fork.json in SessionOverlay
      const sandboxesBeforeOc = new Set(fs.existsSync(sandboxesDir) ? fs.readdirSync(sandboxesDir) : []);
      const ocForkRes = await d.api('POST', `/api/native-sessions/${opencodeSession.id}/fork`, {
        targetWorkspaceId: targetWs.id,
        rosterAgentId: agOpenCode.id,
        isolationMode: 'worktree',
        autoStartRun: false,
      });
      assert.equal(ocForkRes.status, 201, ocForkRes.text);
      const ocOverlayDir = findNewOverlayDir(sandboxesDir, sandboxesBeforeOc);
      assert.ok(ocOverlayDir, 'Expected new OpenCode SessionOverlay directory under sandboxesDir');
      assert.equal(
        fs.existsSync(path.join(ocOverlayDir, 'opencode-data', 'opencode', 'opencode.db')),
        true,
      );
      assert.equal(fs.existsSync(path.join(ocOverlayDir, 'pending-fork.json')), true);

      // 7. BriefingExtractor handoff on Cursor IDE session -> creates channel + message + runTriggered: true
      const handoffRes = await d.api('POST', `/api/native-sessions/${cursorSession.id}/handoff`, {
        targetWorkspaceId: targetWs.id,
        targetRoleId: agClaude.id,
        isolationMode: 'worktree',
        extraNote: '请先核对 pending-check.txt',
        autoSend: true,
      });
      assert.equal(handoffRes.status, 201, handoffRes.text);
      assert.equal(handoffRes.json.runTriggered, true);
      assert.ok(
        handoffRes.json.briefing.byteLength >= 2048 && handoffRes.json.briefing.byteLength <= 4096,
      );
      assert.equal(handoffRes.json.message.content.includes('请先核对 pending-check.txt'), true);
      await waitForChannelAgentMessageCount(d, handoffRes.json.channel.id, 1);

      // 8. Final zero-mutation proof after all forks, handoffs, and driver runs
      assertSnapshotsUnchanged(fixtureRoots, snapshotBefore, 'Safe Fork + Briefing + Handoff + driver runs');
    } finally {
      if (d !== null) {
        await d.dispose();
      }
      fs.rmSync(extRoot, { recursive: true, force: true });
    }
  });
});
