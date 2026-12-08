import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { describe, it } from 'node:test';
import {
  FileContentResponseSchema,
  FileSearchResponseSchema,
  FileTreeResponseSchema,
  WorkspaceResponseSchema,
} from '@agent-delegate/shared';
import { startDaemonRuntime } from '../cli/daemon-serve-runtime.js';
import { m5ConfigureServer, type M5RuntimeBundle } from '../cli/m5-serve-config.js';
import {
  cleanupDir,
  createTempGitRepo,
  m3Api,
  makeIsolatedEnv,
  rawM3HttpRequest,
} from './m3-test-fixture.js';

function gitSync(cwd: string, args: readonly string[]): string {
  return execFileSync('git', [...args], {
    cwd,
    encoding: 'utf8',
    stdio: ['ignore', 'pipe', 'pipe'],
  }).trim();
}

describe('V4 File Workbench routes & WorkspaceFileService security', () => {
  it('supports git tree, search, content folding, directory detection, UTF-8 truncation, binary, deleted, and raw image headers', async () => {
    const iso = makeIsolatedEnv('v4-files-git');
    let bundle: M5RuntimeBundle | undefined;
    let runtime: Awaited<ReturnType<typeof startDaemonRuntime>> | undefined;
    try {
      const repoDir = createTempGitRepo(iso.tmp, 'repo');
      fs.mkdirSync(path.join(repoDir, 'docs', 'design'), { recursive: true });
      fs.mkdirSync(path.join(repoDir, 'node_modules', 'pkg'), { recursive: true });
      fs.writeFileSync(path.join(repoDir, 'AGENTS.md'), '# Agents\n\nRoot guide\n', 'utf8');
      fs.writeFileSync(
        path.join(repoDir, 'docs', 'design', 'README.md'),
        '# Design Doc\n\n| Col | Val |\n| :--- | :---: |\n| A | 1 |\n',
        'utf8',
      );
      fs.writeFileSync(path.join(repoDir, 'to-delete.txt'), 'will be deleted\n', 'utf8');
      const pngBytes = Buffer.from(
        '89504e470d0a1a0a0000000d49484452000000010000000108060000001f15c4890000000a49444154789c63000100000500010d0a2db40000000049454e44ae426082',
        'hex',
      );
      fs.writeFileSync(path.join(repoDir, 'docs', 'logo.png'), pngBytes);
      fs.writeFileSync(path.join(repoDir, 'node_modules', 'pkg', 'index.js'), 'export {};\n', 'utf8');
      gitSync(repoDir, ['add', '.']);
      gitSync(repoDir, ['commit', '-m', 'seed files']);

      // Uncommitted modifications: modify AGENTS.md, add untracked file, delete to-delete.txt
      fs.writeFileSync(path.join(repoDir, 'AGENTS.md'), '# Agents\n\nUpdated guide\n', 'utf8');
      fs.writeFileSync(path.join(repoDir, 'docs', 'design', 'NEW.md'), '# New\n', 'utf8');
      fs.unlinkSync(path.join(repoDir, 'to-delete.txt'));

      // >1 MiB multi-byte UTF-8 Chinese file to verify StringDecoder boundary safety
      const chineseLine = '中文测试内容边界截断校验🚀\n';
      const bigContent = chineseLine.repeat(40_000);
      fs.writeFileSync(path.join(repoDir, 'docs', 'huge-utf8.txt'), bigContent, 'utf8');

      const baseConfigure = m5ConfigureServer({ env: iso.env, userHomeDir: iso.home });
      runtime = await startDaemonRuntime({
        stateDir: path.join(iso.tmp, 'state'),
        env: iso.env,
        host: '127.0.0.1',
        port: 0,
        configureServer: (ctx) => {
          const res = baseConfigure(ctx);
          bundle = res.bundle;
          return res;
        },
      });
      const baseUrl = runtime.address.baseUrl;
      const token = runtime.daemonToken;

      const wsRes = await m3Api(runtime, 'POST', '/api/workspaces', {
        name: 'Git Repo',
        kind: 'git',
        repoPath: repoDir,
      });
      assert.equal(wsRes.status, 201);
      const ws = WorkspaceResponseSchema.parse(wsRes.body).workspace;

      // 1. Tree root
      const treeRes = await m3Api(runtime, 'GET', `/api/workspaces/${ws.id}/files/tree`);
      assert.equal(treeRes.status, 200);
      const tree = FileTreeResponseSchema.parse(treeRes.body);
      assert.equal(tree.workspaceKind, 'git');
      assert.equal(tree.entries.some((e) => e.name === '.git'), false);
      const docsEntry = tree.entries.find((e) => e.name === 'docs');
      assert.ok(docsEntry);
      assert.equal(docsEntry.kind, 'directory');
      assert.equal(docsEntry.hasModifiedDescendant, true);
      const nmEntry = tree.entries.find((e) => e.name === 'node_modules');
      assert.ok(nmEntry);
      assert.equal(nmEntry.isIgnored, true);
      const agentsEntry = tree.entries.find((e) => e.name === 'AGENTS.md');
      assert.ok(agentsEntry);
      assert.equal(agentsEntry.gitStatus, 'modified');

      // 2. Search files
      const searchRes = await m3Api(
        runtime,
        'GET',
        `/api/workspaces/${ws.id}/files/search?q=README`,
      );
      assert.equal(searchRes.status, 200);
      const search = FileSearchResponseSchema.parse(searchRes.body);
      assert.equal(search.entries[0]?.relativePath, 'docs/design/README.md');

      // 3. Content: absolute path inside workspace folds to relative (isExternal: false)
      const absAgents = path.join(repoDir, 'AGENTS.md');
      const absRes = await m3Api(
        runtime,
        'GET',
        `/api/workspaces/${ws.id}/files/content?path=${encodeURIComponent(absAgents)}`,
      );
      assert.equal(absRes.status, 200);
      const absFile = FileContentResponseSchema.parse(absRes.body);
      assert.equal(absFile.kind, 'file');
      assert.equal(absFile.isExternal, false);
      assert.equal(absFile.relativePath, 'AGENTS.md');
      assert.match(absFile.content ?? '', /Updated guide/);

      // 4. Directory target returns kind: 'directory' (200, not 400)
      const dirRes = await m3Api(
        runtime,
        'GET',
        `/api/workspaces/${ws.id}/files/content?path=${encodeURIComponent('docs/design')}`,
      );
      assert.equal(dirRes.status, 200);
      const dirPayload = FileContentResponseSchema.parse(dirRes.body);
      assert.equal(dirPayload.kind, 'directory');
      assert.equal(dirPayload.relativePath, 'docs/design');

      // 5. Large UTF-8 file truncation without U+FFFD replacement char
      const hugeRes = await m3Api(
        runtime,
        'GET',
        `/api/workspaces/${ws.id}/files/content?path=${encodeURIComponent('docs/huge-utf8.txt')}`,
      );
      assert.equal(hugeRes.status, 200);
      const hugePayload = FileContentResponseSchema.parse(hugeRes.body);
      assert.equal(hugePayload.kind, 'file');
      assert.equal(hugePayload.truncated, true);
      assert.ok((hugePayload.content ?? '').length > 10_000);
      assert.equal((hugePayload.content ?? '').includes('\uFFFD'), false);

      // 6. Binary image via /content vs /raw
      const imgContentRes = await m3Api(
        runtime,
        'GET',
        `/api/workspaces/${ws.id}/files/content?path=${encodeURIComponent('docs/logo.png')}`,
      );
      assert.equal(imgContentRes.status, 200);
      const imgMeta = FileContentResponseSchema.parse(imgContentRes.body);
      assert.equal(imgMeta.kind, 'file');
      assert.equal(imgMeta.isBinary, true);
      assert.equal(imgMeta.content, null);
      assert.equal(imgMeta.mimeType, 'image/png');

      // /raw rejects ?token= query parameter
      const badRawRes = await rawM3HttpRequest(runtime, {
        method: 'GET',
        path: `/api/workspaces/${ws.id}/files/raw?path=${encodeURIComponent('docs/logo.png')}&token=${encodeURIComponent(token)}`,
        headers: { Authorization: `Bearer ${token}` },
      });
      assert.equal(badRawRes.status, 400);

      // /raw succeeds with Bearer Header and returns strict security headers
      const okRawRes = await fetch(
        `${baseUrl}/api/workspaces/${ws.id}/files/raw?path=${encodeURIComponent('docs/logo.png')}`,
        {
          headers: { Authorization: `Bearer ${token}` },
        },
      );
      assert.equal(okRawRes.status, 200);
      assert.equal(okRawRes.headers.get('content-type'), 'image/png');
      assert.equal(okRawRes.headers.get('cache-control'), 'private, no-store');
      assert.equal(okRawRes.headers.get('x-content-type-options'), 'nosniff');
      assert.equal(okRawRes.headers.get('content-security-policy'), "default-src 'none'; sandbox");
      const fetchedBytes = Buffer.from(await okRawRes.arrayBuffer());
      assert.deepEqual(fetchedBytes, pngBytes);

      // /raw rejects non-image .md file
      const nonImgRaw = await fetch(
        `${baseUrl}/api/workspaces/${ws.id}/files/raw?path=${encodeURIComponent('AGENTS.md')}`,
        {
          headers: { Authorization: `Bearer ${token}` },
        },
      );
      assert.equal(nonImgRaw.status, 415);

      // 7. Deleted file in git diff
      const delRes = await m3Api(
        runtime,
        'GET',
        `/api/workspaces/${ws.id}/files/content?path=${encodeURIComponent('to-delete.txt')}`,
      );
      assert.equal(delRes.status, 200);
      const delPayload = FileContentResponseSchema.parse(delRes.body);
      assert.equal(delPayload.kind, 'file');
      assert.equal(delPayload.exists, false);
      assert.equal(delPayload.isDeleted, true);
      assert.equal(delPayload.gitStatus, 'deleted');
    } finally {
      await runtime?.shutdown();
      await bundle?.dispose();
      cleanupDir(iso.tmp);
    }
  });

  it('enforces external file tool-provenance whitelist and hard sensitive path denylist', async () => {
    const iso = makeIsolatedEnv('v4-files-sec');
    let bundle: M5RuntimeBundle | undefined;
    let runtime: Awaited<ReturnType<typeof startDaemonRuntime>> | undefined;
    try {
      const folderDir = path.join(iso.tmp, 'folder-ws');
      fs.mkdirSync(folderDir, { recursive: true });
      fs.writeFileSync(path.join(folderDir, 'notes.md'), '# Notes\n', 'utf8');

      const extDir = path.join(iso.tmp, 'external-docs');
      fs.mkdirSync(extDir, { recursive: true });
      const extDoc = path.join(extDir, 'spec.md');
      fs.writeFileSync(extDoc, '# External Spec\n', 'utf8');

      const userMentionedFile = path.join(extDir, 'user-only.txt');
      fs.writeFileSync(userMentionedFile, 'user tried to read me\n', 'utf8');

      const sshDir = path.join(iso.home, '.ssh');
      fs.mkdirSync(sshDir, { recursive: true });
      const sshKey = path.join(sshDir, 'id_rsa');
      fs.writeFileSync(sshKey, 'PRIVATE KEY\n', 'utf8');
      const envFile = path.join(extDir, '.env.local');
      fs.writeFileSync(envFile, 'SECRET=123\n', 'utf8');

      const baseConfigure = m5ConfigureServer({ env: iso.env, userHomeDir: iso.home });
      runtime = await startDaemonRuntime({
        stateDir: path.join(iso.tmp, 'state'),
        env: iso.env,
        host: '127.0.0.1',
        port: 0,
        configureServer: (ctx) => {
          const res = baseConfigure(ctx);
          bundle = res.bundle;
          return res;
        },
      });

      const wsRes = await m3Api(runtime, 'POST', '/api/workspaces', {
        name: 'Folder WS',
        kind: 'folder',
        repoPath: folderDir,
      });
      assert.equal(wsRes.status, 201);
      const ws = WorkspaceResponseSchema.parse(wsRes.body).workspace;

      const chRes = await m3Api(runtime, 'POST', `/api/workspaces/${ws.id}/channels`, {
        type: 'planner',
        title: 'Sec Channel',
      });
      assert.equal(chRes.status, 201);
      const chId = (chRes.body as { channel: { id: string } }).channel.id;

      const agRes = await m3Api(runtime, 'POST', '/api/roster-agents', {
        displayName: 'Audit Agent',
        monogram: 'AA',
        adapterId: 'codex',
      });
      assert.equal(agRes.status, 201);
      const agentId = (agRes.body as { agent: { id: string } }).agent.id;

      // 1. Path traversal blocked -> 403 PATH_FORBIDDEN
      const traversalRes = await m3Api(
        runtime,
        'GET',
        `/api/workspaces/${ws.id}/files/content?channelId=${chId}&path=${encodeURIComponent('../external-docs/spec.md')}`,
      );
      assert.equal(traversalRes.status, 403);
      assert.equal((traversalRes.body as { code: string }).code, 'PATH_FORBIDDEN');

      // 2. Unreferenced external file -> 403 PATH_NOT_AUTHORIZED
      const unauthRes = await m3Api(
        runtime,
        'GET',
        `/api/workspaces/${ws.id}/files/content?channelId=${chId}&path=${encodeURIComponent(extDoc)}`,
      );
      assert.equal(unauthRes.status, 403);
      assert.equal((unauthRes.body as { code: string }).code, 'PATH_NOT_AUTHORIZED');

      // 3. USER message mentioning userMentionedFile -> MUST STILL BE 403 PATH_NOT_AUTHORIZED
      runtime.store.repos.messages.create({
        channelId: chId,
        senderType: 'user',
        senderAgentId: null,
        content: `Please read \`${userMentionedFile}\``,
        metadata: {
          inspectedFiles: [userMentionedFile],
        },
      });
      const userInjectRes = await m3Api(
        runtime,
        'GET',
        `/api/workspaces/${ws.id}/files/content?channelId=${chId}&path=${encodeURIComponent(userMentionedFile)}`,
      );
      assert.equal(userInjectRes.status, 403);
      assert.equal((userInjectRes.body as { code: string }).code, 'PATH_NOT_AUTHORIZED');

      // 4. AGENT message with extDoc + sensitive paths
      const daemonJson = path.join(runtime.paths.stateDir, 'daemon.json');
      runtime.store.repos.messages.create({
        channelId: chId,
        senderType: 'agent',
        senderAgentId: agentId,
        content: 'Inspected external spec',
        metadata: {
          inspectedFiles: [extDoc, sshKey, envFile, daemonJson],
        },
      });

      const okExtRes = await m3Api(
        runtime,
        'GET',
        `/api/workspaces/${ws.id}/files/content?channelId=${chId}&path=${encodeURIComponent(extDoc)}`,
      );
      assert.equal(okExtRes.status, 200);
      const extPayload = FileContentResponseSchema.parse(okExtRes.body);
      assert.equal(extPayload.kind, 'file');
      assert.equal(extPayload.isExternal, true);
      assert.match(extPayload.content ?? '', /External Spec/);

      for (const forbidden of [sshKey, envFile, daemonJson]) {
        const denyRes: { status: number; body: { code: string } } = await m3Api<{ code: string }>(
          runtime,
          'GET',
          `/api/workspaces/${ws.id}/files/content?channelId=${chId}&path=${encodeURIComponent(forbidden)}`,
        );
        assert.equal(denyRes.status, 403, `Expected 403 for ${forbidden}`);
        assert.equal(denyRes.body.code, 'PATH_FORBIDDEN');
      }

      // 5. Folder workspace search & tree work without .git
      fs.writeFileSync(path.join(folderDir, 'notes.md'), '# Notes Updated\n', 'utf8');
      const folderTreeRes = await m3Api(
        runtime,
        'GET',
        `/api/workspaces/${ws.id}/files/tree?channelId=${chId}`,
      );
      assert.equal(folderTreeRes.status, 200);
      const folderTree = FileTreeResponseSchema.parse(folderTreeRes.body);
      assert.equal(folderTree.workspaceKind, 'folder');
      const notesNode = folderTree.entries.find((e) => e.name === 'notes.md');
      assert.ok(notesNode);
      assert.equal(notesNode.gitStatus, 'modified');

      const folderSearchRes = await m3Api(
        runtime,
        'GET',
        `/api/workspaces/${ws.id}/files/search?channelId=${chId}&q=notes`,
      );
      assert.equal(folderSearchRes.status, 200);
      const folderSearch = FileSearchResponseSchema.parse(folderSearchRes.body);
      assert.equal(folderSearch.entries[0]?.relativePath, 'notes.md');
    } finally {
      await runtime?.shutdown();
      await bundle?.dispose();
      cleanupDir(iso.tmp);
    }
  });

  it('resolves active worktree effectiveRoot and live DriverRunService provenance', async () => {
    const iso = makeIsolatedEnv('v4-files-wt');
    let bundle: M5RuntimeBundle | undefined;
    let runtime: Awaited<ReturnType<typeof startDaemonRuntime>> | undefined;
    try {
      const repoDir = createTempGitRepo(iso.tmp, 'wt-repo');
      fs.writeFileSync(path.join(repoDir, 'app.ts'), 'export const v = "main";\n', 'utf8');
      gitSync(repoDir, ['add', '.']);
      gitSync(repoDir, ['commit', '-m', 'init app']);

      const extFile = path.join(iso.tmp, 'live-ext.md');
      fs.writeFileSync(extFile, '# Live Stream Reference\n', 'utf8');

      const baseConfigure = m5ConfigureServer({ env: iso.env, userHomeDir: iso.home });
      runtime = await startDaemonRuntime({
        stateDir: path.join(iso.tmp, 'state'),
        env: iso.env,
        host: '127.0.0.1',
        port: 0,
        configureServer: (ctx) => {
          const res = baseConfigure(ctx);
          bundle = res.bundle;
          return res;
        },
      });

      const wsRes = await m3Api(runtime, 'POST', '/api/workspaces', {
        name: 'WT Repo',
        kind: 'git',
        repoPath: repoDir,
      });
      const ws = WorkspaceResponseSchema.parse(wsRes.body).workspace;

      const chRes = await m3Api(runtime, 'POST', `/api/workspaces/${ws.id}/channels`, {
        type: 'planner',
        title: 'WT Channel',
        isolationMode: 'worktree',
      });
      const chId = (chRes.body as { channel: { id: string } }).channel.id;

      // The daemon automatically provisioned the isolated worktree for isolationMode='worktree'
      const activeSnap = runtime.store.repos.worktreeSnapshots
        .listByWorkspace(ws.id, { state: 'active' })
        .find((s) => s.channelId === chId);
      assert.ok(activeSnap, 'expected auto-provisioned worktree snapshot');
      const wtDir = activeSnap.worktreePath;
      fs.writeFileSync(path.join(wtDir, 'app.ts'), 'export const v = "worktree-edit";\n', 'utf8');

      // Reading app.ts with channelId MUST read the worktree version, not main!
      const wtContentRes = await m3Api(
        runtime,
        'GET',
        `/api/workspaces/${ws.id}/files/content?channelId=${chId}&path=app.ts`,
      );
      assert.equal(wtContentRes.status, 200);
      const wtPayload = FileContentResponseSchema.parse(wtContentRes.body);
      assert.equal(wtPayload.kind, 'file');
      assert.equal(wtPayload.isExternal, false);
      assert.match(wtPayload.content ?? '', /worktree-edit/);
      assert.equal(wtPayload.gitStatus, 'modified');

      // Absolute path inside the worktree folds to relativePath = 'app.ts'
      const absWtRes = await m3Api(
        runtime,
        'GET',
        `/api/workspaces/${ws.id}/files/content?channelId=${chId}&path=${encodeURIComponent(path.join(wtDir, 'app.ts'))}`,
      );
      assert.equal(absWtRes.status, 200);
      const absWtPayload = FileContentResponseSchema.parse(absWtRes.body);
      assert.equal(absWtPayload.kind, 'file');
      assert.equal(absWtPayload.isExternal, false);
      assert.equal(absWtPayload.relativePath, 'app.ts');

      // Test live active referencedPaths via WorkspaceFileService directly
      assert.ok(bundle);
      const { WorkspaceFileService } = await import('../services/workspace-file-service.js');
      const liveSet = new Set<string>([extFile]);
      const svc = new WorkspaceFileService({
        statePaths: runtime.paths,
        workspacesRepo: runtime.store.repos.workspaces,
        channelsRepo: runtime.store.repos.channels,
        messagesRepo: runtime.store.repos.messages,
        getActiveReferencedPaths: ({ workspaceId: w, channelId: c }) =>
          w === ws.id && c === chId ? liveSet : new Set(),
      });
      const liveRes = await svc.getFileContent(ws.id, { channelId: chId, path: extFile });
      assert.equal(liveRes.kind, 'file');
      assert.equal(liveRes.isExternal, true);
      assert.match(liveRes.content ?? '', /Live Stream Reference/);
    } finally {
      await runtime?.shutdown();
      await bundle?.dispose();
      cleanupDir(iso.tmp);
    }
  });
});
