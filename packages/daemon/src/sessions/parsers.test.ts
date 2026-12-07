import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { afterEach, describe, it } from 'node:test';
import zlib from 'node:zlib';
import {
  AntigravitySessionParser,
  checkRootAccessible,
  ClaudeSessionParser,
  CodexSessionParser,
  CursorSessionParser,
  encodeClaudeProjectDir,
  OpenCodeSessionParser,
  PiSessionParser,
  streamLinesBounded,
  ZDR_REDACTED_TEXT,
  type ParserDiscoveryContext,
} from './parsers/index.js';

const tempDirs: string[] = [];

function makeTempDir(prefix: string): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

afterEach(() => {
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop()!;
    try {
      fs.rmSync(dir, { recursive: true, force: true });
    } catch {
      // Ignore cleanup errors.
    }
  }
});

interface FileFingerprint {
  readonly filePath: string;
  readonly mtimeMs: number;
  readonly sha256: string;
}

function snapshotTreeFingerprints(rootDir: string): FileFingerprint[] {
  const out: FileFingerprint[] = [];
  const visit = (dir: string): void => {
    for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
      const full = path.join(dir, entry.name);
      if (entry.isDirectory()) {
        visit(full);
      } else if (entry.isFile()) {
        const st = fs.lstatSync(full);
        const sha256 = crypto.createHash('sha256').update(fs.readFileSync(full)).digest('hex');
        out.push({ filePath: full, mtimeMs: st.mtimeMs, sha256 });
      }
    }
  };
  visit(rootDir);
  return out.sort((a, b) => a.filePath.localeCompare(b.filePath));
}

function assertTreeUnchanged(rootDir: string, before: readonly FileFingerprint[]): void {
  const after = snapshotTreeFingerprints(rootDir);
  assert.equal(
    after.length,
    before.length,
    `External directory file count changed (${before.length} -> ${after.length}) — possible WAL/shm/sidecar leak!`,
  );
  for (let i = 0; i < before.length; i += 1) {
    assert.equal(after[i]!.filePath, before[i]!.filePath);
    assert.equal(after[i]!.sha256, before[i]!.sha256, `SHA-256 mutated for ${before[i]!.filePath}`);
    assert.equal(after[i]!.mtimeMs, before[i]!.mtimeMs, `mtimeMs mutated for ${before[i]!.filePath}`);
  }
}

function makeCtx(homeDir: string, env: NodeJS.ProcessEnv = {}): ParserDiscoveryContext {
  return {
    env,
    userHomeDir: homeDir,
    platform: process.platform,
    includeDefaultWindowsRoots: true,
    extraRoots: [],
  };
}

describe('M4 Track M4-B: 6-Source Read-Only Session Parsers', () => {
  it('ClaudeSessionParser: encodes Windows/POSIX project dirs, filters subagents/sidecars, deduplicates partials, and reconstructs branches', async () => {
    assert.equal(encodeClaudeProjectDir('C:\\Users\\name\\app_v4.1'), 'C--Users-name-app-v4-1');
    assert.equal(encodeClaudeProjectDir('/workspace/agent-delegate'), '-workspace-agent-delegate');

    const root = makeTempDir('ad-m4-claude-parser-');
    const home = path.join(root, 'home');
    const projSlugDir = path.join(home, '.claude', 'projects', 'D--project-demo');
    const subagentsDir = path.join(projSlugDir, 'cc_main_1', 'subagents');
    fs.mkdirSync(subagentsDir, { recursive: true });

    const realCwd = path.join(root, 'workspace-demo');
    fs.mkdirSync(realCwd, { recursive: true });

    const mainSessionFile = path.join(projSlugDir, 'cc_main_1.jsonl');
    const lines = [
      JSON.stringify({ type: 'file-history-snapshot', messageId: 'snap1', snapshot: {} }),
      JSON.stringify({
        type: 'user',
        uuid: 'u1',
        parentUuid: null,
        sessionId: 'cc_main_1',
        cwd: realCwd,
        gitBranch: 'feat/auth',
        timestamp: '2026-12-01T10:00:00.000Z',
        message: { role: 'user', content: 'Refactor auth middleware and fix tests' },
      }),
      // Streamed partial assistant frames sharing message.id = 'msg_a1'
      JSON.stringify({
        type: 'assistant',
        uuid: 'a1_partial',
        parentUuid: 'u1',
        sessionId: 'cc_main_1',
        cwd: realCwd,
        timestamp: '2026-12-01T10:00:01.000Z',
        message: {
          id: 'msg_a1',
          role: 'assistant',
          model: 'claude-sonnet-4-5',
          content: [{ type: 'text', text: 'Inspecting...' }],
        },
      }),
      JSON.stringify({
        type: 'assistant',
        uuid: 'a1',
        parentUuid: 'u1',
        sessionId: 'cc_main_1',
        cwd: realCwd,
        timestamp: '2026-12-01T10:00:02.000Z',
        message: {
          id: 'msg_a1',
          role: 'assistant',
          model: 'claude-sonnet-4-5',
          content: [
            { type: 'text', text: 'Updated auth middleware cleanly.' },
            { type: 'tool_use', id: 'tu_1', name: 'Edit', input: { file_path: 'src/auth.ts' } },
          ],
          stop_reason: 'tool_use',
        },
      }),
      JSON.stringify({
        type: 'user',
        uuid: 'u2_result',
        parentUuid: 'a1',
        sessionId: 'cc_main_1',
        cwd: realCwd,
        timestamp: '2026-12-01T10:00:03.000Z',
        message: {
          role: 'user',
          content: [{ type: 'tool_result', tool_use_id: 'tu_1', content: 'ok', is_error: false }],
        },
      }),
      // Alternate branch off u1 with an unpaired tool_use (interrupted!)
      JSON.stringify({
        type: 'assistant',
        uuid: 'a_alt',
        parentUuid: 'u1',
        sessionId: 'cc_main_1',
        cwd: realCwd,
        timestamp: '2026-12-01T10:05:00.000Z',
        message: {
          id: 'msg_alt',
          role: 'assistant',
          model: 'claude-sonnet-4-5',
          content: [
            { type: 'text', text: 'Trying alternative branch' },
            { type: 'tool_use', id: 'tu_unpaired', name: 'Bash', input: { command: 'pnpm test' } },
          ],
        },
      }),
    ];
    fs.writeFileSync(mainSessionFile, `${lines.join('\n')}\n`, 'utf8');

    // Sidecar & subagent files that MUST be ignored
    fs.writeFileSync(
      path.join(subagentsDir, 'agent-sub1.jsonl'),
      JSON.stringify({ type: 'user', uuid: 's1', isSidechain: true, message: { role: 'user', content: 'sub' } }) + '\n',
      'utf8',
    );
    fs.writeFileSync(
      path.join(projSlugDir, 'agent-sidecar.jsonl'),
      JSON.stringify({ type: 'user', uuid: 's2', isSidechain: true, message: { role: 'user', content: 'side' } }) + '\n',
      'utf8',
    );

    const before = snapshotTreeFingerprints(home);
    const parser = new ClaudeSessionParser();
    const disc = parser.discover(makeCtx(home));
    assert.equal(disc.items.length, 1);

    const metaRes = await parser.parseMetadata(disc.items[0]!);
    assert.ok(metaRes.metadata !== null);
    assert.equal(metaRes.metadata.nativeSessionId, 'cc_main_1');
    assert.equal(metaRes.metadata.cwd, fs.realpathSync.native(realCwd));
    assert.equal(metaRes.metadata.branch, 'feat/auth');
    assert.equal(metaRes.metadata.model, 'claude-sonnet-4-5');
    assert.equal(metaRes.metadata.hasBranching, true);
    assert.equal(metaRes.metadata.supportsNativeResume, true);
    assert.equal(metaRes.metadata.resumeCommandHint, 'claude --resume cc_main_1 --fork-session');

    // Default branch is newest leaf ('a_alt'), with unpaired tool_use => interrupted
    const trMain = await parser.parseTranscript(mainSessionFile);
    assert.ok(trMain !== null);
    assert.equal(trMain.branches.length, 2);
    const mainNodes = trMain.nodesByBranch.get(trMain.activeBranchId)!;
    assert.equal(mainNodes.some((n) => n.toolName === 'Bash' && n.interrupted === true), true);
    // Deduplication ensured partial 'Inspecting...' is not duplicated on the first branch
    const branch2 = trMain.branches.find((b) => !b.isDefault)!;
    const branch2Nodes = trMain.nodesByBranch.get(branch2.branchId)!;
    assert.equal(branch2Nodes.some((n) => n.text.includes('Inspecting...')), false);
    assert.equal(branch2Nodes.some((n) => n.text.includes('Updated auth middleware cleanly.')), true);

    assertTreeUnchanged(home, before);
  });

  it('CodexSessionParser: reads .jsonl + .jsonl.zst, reconciles state_5.sqlite, redacts ZDR ciphertext, and enforces Zstd byte cap', async () => {
    const root = makeTempDir('ad-m4-codex-parser-');
    const home = path.join(root, 'home');
    const sessDir = path.join(home, '.codex', 'sessions', '2026', '12', '01');
    const archDir = path.join(home, '.codex', 'archived_sessions');
    fs.mkdirSync(sessDir, { recursive: true });
    fs.mkdirSync(archDir, { recursive: true });

    const plainPath = path.join(sessDir, 'rollout-2026-12-01-codex-plain-1.jsonl');
    const zstPath = path.join(archDir, 'rollout-2026-12-01-codex-zst-2.jsonl.zst');

    const secretCipher = 'ZDR_OPAQUE_CIPHERTEXT_SECRET_999888777';
    const plainLines = [
      JSON.stringify({
        timestamp: '2026-12-01T11:00:00.000Z',
        type: 'session_meta',
        payload: {
          id: 'codex-plain-1',
          cwd: root,
          git: { branch: 'main' },
          model: 'gpt-5-codex',
        },
      }),
      JSON.stringify({
        timestamp: '2026-12-01T11:00:01.000Z',
        type: 'response_item',
        payload: {
          type: 'message',
          role: 'user',
          content: [{ type: 'input_text', text: 'Audit SQLite queries' }],
        },
      }),
      JSON.stringify({
        timestamp: '2026-12-01T11:00:02.000Z',
        type: 'response_item',
        payload: {
          type: 'reasoning',
          encrypted_content: secretCipher,
        },
      }),
      JSON.stringify({
        timestamp: '2026-12-01T11:00:03.000Z',
        type: 'response_item',
        payload: {
          type: 'message',
          role: 'assistant',
          content: [{ type: 'output_text', text: 'All SQLite queries use parameterized statements.' }],
        },
      }),
    ];
    fs.writeFileSync(plainPath, `${plainLines.join('\n')}\n`, 'utf8');

    const zstPayload = [
      JSON.stringify({
        timestamp: '2026-12-01T12:00:00.000Z',
        type: 'session_meta',
        payload: { id: 'codex-zst-2', cwd: root, model: 'gpt-5.3-codex' },
      }),
      JSON.stringify({
        timestamp: '2026-12-01T12:00:01.000Z',
        type: 'event_msg',
        payload: { type: 'user_message', message: 'Check zstd decompression' },
      }),
      JSON.stringify({
        timestamp: '2026-12-01T12:00:02.000Z',
        type: 'event_msg',
        payload: { type: 'agent_message', message: 'Zstd stream decoded cleanly.' },
      }),
    ].join('\n') + '\n';
    fs.writeFileSync(zstPath, zlib.zstdCompressSync(Buffer.from(zstPayload, 'utf8')));

    // Also create state_5.sqlite with enrichment + an extra sqlite-only thread
    const sqlitePath = path.join(home, '.codex', 'state_5.sqlite');
    const db = new DatabaseSync(sqlitePath);
    try {
      db.exec(`
        CREATE TABLE threads (
          id TEXT PRIMARY KEY,
          title TEXT,
          cwd TEXT,
          git_branch TEXT,
          model TEXT,
          rollout_path TEXT,
          created_at INTEGER,
          updated_at INTEGER
        );
      `);
      db.prepare(
        'INSERT INTO threads (id, title, cwd, git_branch, model, rollout_path, created_at, updated_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?)',
      ).run('codex-plain-1', 'SQLite Query Audit', root, 'main', 'gpt-5-codex', plainPath, 1764586800, 1764586900);
      db.prepare(
        'INSERT INTO threads (id, title, cwd, git_branch, model, rollout_path, created_at, updated_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?)',
      ).run('codex-sqlite-only-3', 'Sqlite Only Thread', root, 'dev', 'o4-mini', null, 1764587000, 1764587100);
    } finally {
      db.close();
    }

    const before = snapshotTreeFingerprints(home);
    const parser = new CodexSessionParser();
    const disc = parser.discover(makeCtx(home));
    assert.equal(disc.items.length, 3);

    const trPlain = await parser.parseTranscript(plainPath);
    assert.ok(trPlain !== null);
    assert.equal(trPlain.redactedZdrCount, 1);
    assert.equal(trPlain.metadata.hasEncryptedReasoning, true);
    const plainNodes = trPlain.nodesByBranch.get('main')!;
    assert.equal(plainNodes.some((n) => n.redactedZdr && n.text === ZDR_REDACTED_TEXT), true);
    assert.equal(trPlain.transcriptExcerpt.includes(secretCipher), false);
    assert.equal(plainNodes.some((n) => n.text.includes(secretCipher)), false);

    const trZst = await parser.parseTranscript(zstPath);
    assert.ok(trZst !== null);
    assert.equal(trZst.metadata.storageKind, 'jsonl_zst');
    assert.equal(trZst.metadata.nativeSessionId, 'codex-zst-2');
    assert.equal(trZst.nodesByBranch.get('main')!.some((n) => n.text.includes('Zstd stream decoded cleanly.')), true);

    // Zip-bomb protection check: streaming cap truncates cleanly & closes Windows FD
    const bombPath = path.join(root, 'bomb.jsonl.zst');
    const largeText = Array.from({ length: 200 }, (_, i) => JSON.stringify({ idx: i, pad: 'A'.repeat(128) })).join('\n') + '\n';
    fs.writeFileSync(bombPath, zlib.zstdCompressSync(Buffer.from(largeText, 'utf8')));
    const collectedLines: string[] = [];
    const capRes = await streamLinesBounded({
      filePath: bombPath,
      isZstd: true,
      maxDecompressedBytes: 1024,
      onLine: (line) => collectedLines.push(line),
    });
    assert.equal(capRes.truncatedByLimit, true);
    assert.ok(collectedLines.length < 200);
    // Verify file descriptor was closed (can unlink immediately on Windows)
    fs.unlinkSync(bombPath);

    assertTreeUnchanged(home, before);
  });

  it('OpenCodeSessionParser: adapts schema via PRAGMA table_info, filters compaction rows, skips malformed JSON', async () => {
    const root = makeTempDir('ad-m4-opencode-parser-');
    const home = path.join(root, 'home');
    const ocDir = path.join(home, '.local', 'share', 'opencode');
    fs.mkdirSync(ocDir, { recursive: true });
    const dbPath = path.join(ocDir, 'opencode.db');

    const db = new DatabaseSync(dbPath);
    try {
      db.exec(`
        CREATE TABLE session (id TEXT PRIMARY KEY, title TEXT, directory TEXT, time_created INTEGER, time_updated INTEGER);
        CREATE TABLE message (id TEXT PRIMARY KEY, session_id TEXT, role TEXT, time_created INTEGER, data TEXT);
        CREATE TABLE part (id TEXT PRIMARY KEY, message_id TEXT, session_id TEXT, time_created INTEGER, data TEXT);
      `);
      db.prepare('INSERT INTO session VALUES (?, ?, ?, ?, ?)').run(
        'ses_oc_1',
        'OpenCode Refactor',
        root,
        1764580000000,
        1764580100000,
      );
      db.prepare('INSERT INTO message VALUES (?, ?, ?, ?, ?)').run(
        'm1',
        'ses_oc_1',
        'user',
        1764580001000,
        JSON.stringify({ role: 'user' }),
      );
      db.prepare('INSERT INTO message VALUES (?, ?, ?, ?, ?)').run(
        'm_comp',
        'ses_oc_1',
        'assistant',
        1764580002000,
        JSON.stringify({ role: 'assistant', summary: true, mode: 'compaction' }),
      );
      db.prepare('INSERT INTO message VALUES (?, ?, ?, ?, ?)').run(
        'm_bad',
        'ses_oc_1',
        'assistant',
        1764580003000,
        '{not-valid-json',
      );
      db.prepare('INSERT INTO message VALUES (?, ?, ?, ?, ?)').run(
        'm2',
        'ses_oc_1',
        'assistant',
        1764580004000,
        JSON.stringify({ role: 'assistant', providerID: 'anthropic', modelID: 'claude-sonnet-4-5' }),
      );

      db.prepare('INSERT INTO part VALUES (?, ?, ?, ?, ?)').run(
        'p1',
        'm1',
        'ses_oc_1',
        1764580001000,
        JSON.stringify({ type: 'text', text: 'Optimize bundle size' }),
      );
      db.prepare('INSERT INTO part VALUES (?, ?, ?, ?, ?)').run(
        'p_comp',
        'm2',
        'ses_oc_1',
        1764580004100,
        JSON.stringify({ type: 'compaction', text: 'Synthetic compaction summary' }),
      );
      db.prepare('INSERT INTO part VALUES (?, ?, ?, ?, ?)').run(
        'p2',
        'm2',
        'ses_oc_1',
        1764580004200,
        JSON.stringify({ type: 'text', text: 'Reduced bundle by 35%.' }),
      );
    } finally {
      db.close();
    }

    const before = snapshotTreeFingerprints(home);
    const parser = new OpenCodeSessionParser();
    const disc = parser.discover(makeCtx(home, {}));
    assert.equal(disc.items.length, 1);

    const tr = await parser.parseTranscript(dbPath, { nativeSessionId: 'ses_oc_1' });
    assert.ok(tr !== null);
    assert.equal(tr.compactionFilteredCount, 2);
    assert.equal(tr.metadata.storageKind, 'sqlite_ro');
    assert.equal(tr.metadata.model, 'anthropic/claude-sonnet-4-5');
    assert.equal(tr.warnings.some((w) => w.includes('malformed JSON')), true);
    const nodes = tr.nodesByBranch.get('main')!;
    assert.equal(nodes.length, 2);
    assert.equal(nodes.some((n) => n.text.includes('Synthetic compaction')), false);

    assertTreeUnchanged(home, before);
  });

  it('PiSessionParser: parses v3 SessionHeader and parentId multi-branch tree', async () => {
    const root = makeTempDir('ad-m4-pi-parser-');
    const home = path.join(root, 'home');
    const piSessDir = path.join(home, '.pi', 'agent', 'sessions', 'proj');
    fs.mkdirSync(piSessDir, { recursive: true });
    const piFile = path.join(piSessDir, 'pi_v3_tree.jsonl');

    const lines = [
      JSON.stringify({
        type: 'session',
        version: 3,
        id: 'pi_sess_v3',
        timestamp: '2026-12-01T14:00:00.000Z',
        cwd: root,
      }),
      JSON.stringify({
        type: 'model_change',
        id: 'mc1',
        parentId: null,
        timestamp: '2026-12-01T14:00:01.000Z',
        provider: 'anthropic',
        modelId: 'claude-sonnet-4-5',
      }),
      JSON.stringify({
        type: 'message',
        id: 'n1',
        parentId: 'mc1',
        timestamp: '2026-12-01T14:00:02.000Z',
        message: { role: 'user', content: 'Design plugin API' },
      }),
      JSON.stringify({
        type: 'message',
        id: 'n2',
        parentId: 'n1',
        timestamp: '2026-12-01T14:00:03.000Z',
        message: { role: 'assistant', content: [{ type: 'text', text: 'Branch A response' }] },
      }),
      JSON.stringify({
        type: 'message',
        id: 'n3',
        parentId: 'n1',
        timestamp: '2026-12-01T14:05:00.000Z',
        message: { role: 'assistant', content: [{ type: 'text', text: 'Branch B response' }] },
      }),
    ];
    fs.writeFileSync(piFile, `${lines.join('\n')}\n`, 'utf8');

    const before = snapshotTreeFingerprints(home);
    const parser = new PiSessionParser();
    const disc = parser.discover(makeCtx(home));
    assert.equal(disc.items.length, 1);

    const tr = await parser.parseTranscript(piFile);
    assert.ok(tr !== null);
    assert.equal(tr.branches.length, 2);
    assert.equal(tr.metadata.hasBranching, true);
    assert.equal(tr.metadata.model, 'anthropic/claude-sonnet-4-5');
    assert.equal(
      tr.nodesByBranch.get(tr.activeBranchId)!.some((n) => n.text.includes('Branch B response')),
      true,
    );
    const branchA = tr.branches.find((b) => !b.isDefault)!;
    const trBranchA = await parser.parseTranscript(piFile, { branchId: branchA.branchId });
    assert.equal(
      trBranchA!.nodesByBranch.get(trBranchA!.activeBranchId)!.some((n) => n.text.includes('Branch A response')),
      true,
    );

    assertTreeUnchanged(home, before);
  });

  it('CursorSessionParser: defensively probes globalStorage/workspaceStorage/chats/transcripts, isolates corrupt DB, and enforces supportsNativeResume=false', async () => {
    const root = makeTempDir('ad-m4-cursor-parser-');
    const home = path.join(root, 'home');
    const appData = path.join(home, 'AppData', 'Roaming');
    const globalDir = path.join(appData, 'Cursor', 'User', 'globalStorage');
    const wsDir = path.join(appData, 'Cursor', 'User', 'workspaceStorage', 'ws_hash_1');
    const corruptWsDir = path.join(appData, 'Cursor', 'User', 'workspaceStorage', 'ws_corrupt');
    const transcriptsDir = path.join(home, '.cursor', 'projects', 'demo', 'agent-transcripts');
    fs.mkdirSync(globalDir, { recursive: true });
    fs.mkdirSync(wsDir, { recursive: true });
    fs.mkdirSync(corruptWsDir, { recursive: true });
    fs.mkdirSync(transcriptsDir, { recursive: true });

    // 1. globalStorage/state.vscdb with cursorDiskKV
    const globalDb = new DatabaseSync(path.join(globalDir, 'state.vscdb'));
    try {
      globalDb.exec('CREATE TABLE cursorDiskKV (key TEXT PRIMARY KEY, value BLOB);');
      globalDb.prepare('INSERT INTO cursorDiskKV VALUES (?, ?)').run(
        'composerData:cur_global_1',
        Buffer.from(
          JSON.stringify({
            composerId: 'cur_global_1',
            name: 'Cursor Global Chat',
            workspaceFolder: root,
            createdAt: '2026-12-01T15:00:00.000Z',
            conversation: [
              { bubbleId: 'b1', type: 1, text: 'Explain event loop' },
              { bubbleId: 'b2', type: 2, text: 'Event loop runs microtasks before timers.' },
            ],
          }),
          'utf8',
        ),
      );
    } finally {
      globalDb.close();
    }

    // 2. workspaceStorage/ws_hash_1/state.vscdb + workspace.json
    fs.writeFileSync(path.join(wsDir, 'workspace.json'), JSON.stringify({ folder: root }), 'utf8');
    const wsDb = new DatabaseSync(path.join(wsDir, 'state.vscdb'));
    try {
      wsDb.exec('CREATE TABLE ItemTable (key TEXT PRIMARY KEY, value TEXT);');
      wsDb.prepare('INSERT INTO ItemTable VALUES (?, ?)').run(
        'composer.composerData',
        JSON.stringify({
          allComposers: [
            {
              composerId: 'cur_ws_2',
              name: 'Workspace Composer',
              createdAt: 1764590000000,
              conversation: [{ type: 1, text: 'Fix CSS overflow' }],
            },
          ],
        }),
      );
    } finally {
      wsDb.close();
    }

    // 3. Corrupt state.vscdb must produce warning diagnostic without aborting discovery
    fs.writeFileSync(path.join(corruptWsDir, 'state.vscdb'), 'NOT_A_SQLITE_FILE', 'utf8');

    // 4. agent-transcripts JSONL
    fs.writeFileSync(
      path.join(transcriptsDir, 'cur_tr_3.jsonl'),
      JSON.stringify({ role: 'user', text: 'Check transcript jsonl', cwd: root }) + '\n',
      'utf8',
    );

    const before = snapshotTreeFingerprints(home);
    const parser = new CursorSessionParser();
    const disc = parser.discover(makeCtx(home, { APPDATA: appData }));
    assert.equal(disc.items.length, 3);
    assert.equal(disc.diagnostics.some((d) => d.code === 'SQLITE_NOTADB'), true);

    for (const item of disc.items) {
      const meta = await parser.parseMetadata(item);
      assert.ok(meta.metadata !== null);
      assert.equal(meta.metadata.supportsNativeResume, false);
      assert.equal(meta.metadata.storageKind, 'vscdb_ro');
      assert.ok(meta.metadata.resumeDisabledReason && meta.metadata.resumeDisabledReason.includes('生成简报转交'));
    }

    assertTreeUnchanged(home, before);
  });

  it('AntigravitySessionParser: reads SQLite + brain artifacts and toggles supportsNativeResume by agy binary presence', async () => {
    const root = makeTempDir('ad-m4-agy-parser-');
    const home = path.join(root, 'home');
    const brainDir = path.join(home, '.gemini', 'antigravity', 'brain', 'agy_conv_1');
    fs.mkdirSync(brainDir, { recursive: true });
    fs.writeFileSync(
      path.join(brainDir, '.metadata.json'),
      JSON.stringify({ title: 'Antigravity Brain Task', cwd: root, createdAt: '2026-12-01T16:00:00.000Z' }),
      'utf8',
    );
    fs.writeFileSync(path.join(brainDir, 'task.md'), '# Build Auth\n- Verify JWT\n', 'utf8');
    fs.writeFileSync(path.join(brainDir, 'implementation_plan.md'), '# Plan\nStep 1\n', 'utf8');

    const before = snapshotTreeFingerprints(home);
    const parser = new AntigravitySessionParser();

    // Without agy binary
    const ctxNoBin = makeCtx(home, { PATH: '', AGENT_DELEGATE_AGY_BIN: path.join(root, 'missing-agy') });
    const disc1 = parser.discover(ctxNoBin);
    assert.equal(disc1.items.length, 1);
    const meta1 = await parser.parseMetadata(disc1.items[0]!, ctxNoBin);
    assert.equal(meta1.metadata?.supportsNativeResume, false);
    assert.equal(meta1.metadata?.storageKind, 'antigravity_ro');

    // With fake agy binary
    const fakeAgy = path.join(root, process.platform === 'win32' ? 'agy.cmd' : 'agy');
    fs.writeFileSync(fakeAgy, process.platform === 'win32' ? '@echo off\r\n' : '#!/bin/sh\n', { mode: 0o755 });
    const ctxWithBin = makeCtx(home, { AGENT_DELEGATE_AGY_BIN: fakeAgy });
    const meta2 = await parser.parseMetadata(disc1.items[0]!, ctxWithBin);
    assert.equal(meta2.metadata?.supportsNativeResume, true);
    assert.equal(meta2.metadata?.resumeCommandHint, 'agy --conversation agy_conv_1');

    assertTreeUnchanged(home, before);
  });

  it('AD-24: tightens JSONL format sniffing so custom extraRoots are mutually exclusive and emits missing/unreadable root diagnostics', async () => {
    const root = makeTempDir('ad-24-sniff-');
    const customRoot = path.join(root, 'shared-custom-root');
    fs.mkdirSync(customRoot, { recursive: true });

    const claudeFile = path.join(customRoot, 'claude-only.jsonl');
    fs.writeFileSync(
      claudeFile,
      JSON.stringify({
        type: 'user',
        uuid: 'u1',
        parentUuid: null,
        sessionId: 'cc_shared_1',
        cwd: root,
        timestamp: '2026-12-06T10:00:00.000Z',
        message: { role: 'user', content: 'Claude exclusive test' },
      }) + '\n',
      'utf8',
    );

    const codexFile = path.join(customRoot, 'codex-only.jsonl');
    fs.writeFileSync(
      codexFile,
      JSON.stringify({
        type: 'session_meta',
        timestamp: '2026-12-06T10:00:00.000Z',
        payload: { id: 'cx_shared_1', cwd: root },
      }) +
        '\n' +
        JSON.stringify({
          type: 'event_msg',
          timestamp: '2026-12-06T10:00:01.000Z',
          payload: { type: 'user_message', message: 'Codex exclusive test' },
        }) +
        '\n',
      'utf8',
    );

    const piFile = path.join(customRoot, 'pi-only.jsonl');
    fs.writeFileSync(
      piFile,
      JSON.stringify({
        type: 'session',
        version: 3,
        id: 'pi_shared_1',
        timestamp: '2026-12-06T10:00:00.000Z',
        cwd: root,
      }) +
        '\n' +
        JSON.stringify({
          type: 'message',
          id: 'pm_1',
          parentId: null,
          timestamp: '2026-12-06T10:00:01.000Z',
          message: { role: 'user', content: 'Pi exclusive test' },
        }) +
        '\n',
      'utf8',
    );

    const cursorFile = path.join(customRoot, 'cursor-only.jsonl');
    fs.writeFileSync(
      cursorFile,
      JSON.stringify({ role: 'user', text: 'Cursor exclusive test', cwd: root }) + '\n',
      'utf8',
    );

    const missingExtra = path.join(root, 'does-not-exist');
    const ctx: ParserDiscoveryContext = {
      env: {},
      userHomeDir: path.join(root, 'empty-home'),
      platform: process.platform,
      includeDefaultWindowsRoots: false,
      extraRoots: [customRoot, missingExtra],
    };

    const claudeParser = new ClaudeSessionParser();
    const codexParser = new CodexSessionParser();
    const piParser = new PiSessionParser();
    const cursorParser = new CursorSessionParser();

    for (const [label, parser, expectedFile] of [
      ['claude-code', claudeParser, claudeFile],
      ['codex', codexParser, codexFile],
      ['pi', piParser, piFile],
      ['cursor', cursorParser, cursorFile],
    ] as const) {
      const disc = parser.discover(ctx);
      assert.equal(
        disc.diagnostics.some((d) => d.code === 'ENOENT' && d.path === missingExtra),
        true,
        `${label} discover must emit ENOENT diagnostic for missing extraRoot`,
      );
      const claimed: string[] = [];
      for (const item of disc.items) {
        const meta = await parser.parseMetadata(item);
        if (meta.metadata !== null) {
          claimed.push(item.filePath);
        }
      }
      assert.deepEqual(
        claimed.map((p) => path.basename(p)),
        [path.basename(expectedFile)],
        `${label} must claim ONLY its own JSONL format`,
      );
    }
  });

  it('AD-24: emits EACCES/EPERM diagnostics for unreadable roots and subdirectories (Windows ACL & POSIX 0o000) while preserving healthy sibling sessions', async () => {
    const root = makeTempDir('ad-24-unreadable-');
    const healthyRoot = path.join(root, 'healthy');
    const lockedRoot = path.join(root, 'locked-root');
    const lockedSubParent = path.join(root, 'parent-with-locked-sub');
    const lockedSub = path.join(lockedSubParent, 'locked-sub');
    fs.mkdirSync(healthyRoot, { recursive: true });
    fs.mkdirSync(lockedRoot, { recursive: true });
    fs.mkdirSync(lockedSub, { recursive: true });

    fs.writeFileSync(
      path.join(healthyRoot, 'healthy.jsonl'),
      JSON.stringify({
        type: 'user',
        uuid: 'hu1',
        parentUuid: null,
        sessionId: 'cc_healthy_1',
        cwd: root,
        timestamp: '2026-12-06T12:00:00.000Z',
        message: { role: 'user', content: 'Healthy sibling session' },
      }) + '\n',
      'utf8',
    );
    fs.writeFileSync(
      path.join(lockedRoot, 'secret.jsonl'),
      JSON.stringify({
        type: 'user',
        uuid: 'lu1',
        parentUuid: null,
        sessionId: 'cc_locked_root',
        cwd: root,
        timestamp: '2026-12-06T12:00:00.000Z',
        message: { role: 'user', content: 'Locked root session' },
      }) + '\n',
      'utf8',
    );
    fs.writeFileSync(
      path.join(lockedSub, 'secret-sub.jsonl'),
      JSON.stringify({
        type: 'user',
        uuid: 'lsu1',
        parentUuid: null,
        sessionId: 'cc_locked_sub',
        cwd: root,
        timestamp: '2026-12-06T12:00:00.000Z',
        message: { role: 'user', content: 'Locked sub session' },
      }) + '\n',
      'utf8',
    );

    const isRootUid = typeof process.getuid === 'function' && process.getuid() === 0;
    const winUser = os.userInfo().username;
    const restorePermissions = (): void => {
      for (const dir of [lockedRoot, lockedSub]) {
        try {
          if (process.platform === 'win32') {
            execFileSync('icacls', [dir, '/remove:d', winUser], { stdio: 'ignore' });
          } else {
            fs.chmodSync(dir, 0o700);
          }
        } catch {
          // Ignore restore errors during cleanup.
        }
      }
    };

    try {
      if (!isRootUid) {
        if (process.platform === 'win32') {
          execFileSync('icacls', [lockedRoot, '/deny', `${winUser}:(OI)(CI)(R)`], { stdio: 'ignore' });
          execFileSync('icacls', [lockedSub, '/deny', `${winUser}:(OI)(CI)(R)`], { stdio: 'ignore' });
        } else {
          fs.chmodSync(lockedRoot, 0o000);
          fs.chmodSync(lockedSub, 0o000);
        }

        const rootAccess = checkRootAccessible('claude-code', lockedRoot, { explicit: true });
        assert.equal(rootAccess.accessible, false);
        assert.ok(
          rootAccess.diagnostic !== undefined &&
            (rootAccess.diagnostic.code === 'EACCES' || rootAccess.diagnostic.code === 'EPERM'),
          `Expected EACCES or EPERM diagnostic, got ${rootAccess.diagnostic?.code}`,
        );

        const parser = new ClaudeSessionParser();
        const disc = parser.discover({
          env: {},
          userHomeDir: path.join(root, 'empty-home'),
          platform: process.platform,
          includeDefaultWindowsRoots: false,
          extraRoots: [healthyRoot, lockedRoot, lockedSubParent],
        });

        assert.equal(disc.items.length, 1);
        assert.equal(path.basename(disc.items[0]!.filePath), 'healthy.jsonl');
        assert.ok(
          disc.diagnostics.some(
            (d) => d.path === lockedRoot && (d.code === 'EACCES' || d.code === 'EPERM'),
          ),
          'Expected diagnostic for unreadable extraRoot',
        );
        assert.ok(
          disc.diagnostics.some(
            (d) =>
              d.path !== null &&
              path.basename(d.path) === 'locked-sub' &&
              (d.code === 'EACCES' || d.code === 'EPERM'),
          ),
          'Expected diagnostic for unreadable subdirectory',
        );
      }
    } finally {
      restorePermissions();
    }
  });
});
