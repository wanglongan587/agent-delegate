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
} from '@agent-delegate/contracts';
import { startDaemonRuntime } from '../../composition/daemon-serve-runtime.js';
import { m5ConfigureServer } from '../../composition/create-daemon-runtime.js';
import type { M5RuntimeBundle } from '../../composition/runtime-types.js';
import { DaemonServiceError } from '../../application/workspaces/service-errors.js';
import { stripWindowsVerbatimPrefix } from '../../application/workspaces/workspace-file-security.js';
import { WorkspaceFileService } from '../../application/workspaces/workspace-file-service.js';
import {
  cleanupDir,
  createTempGitRepo,
  m3Api,
  makeIsolatedEnv,
  rawM3HttpRequest,
} from '@agent-delegate/test-kit';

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
      fs.writeFileSync(
        path.join(repoDir, 'node_modules', 'pkg', 'index.js'),
        'export {};\n',
        'utf8',
      );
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
      assert.equal(
        tree.entries.some((e) => e.name === '.git'),
        false,
      );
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
      const { WorkspaceFileService } =
        await import('../../application/workspaces/workspace-file-service.js');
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

  it('resolves subtaskId and runId (_appsrv/_serve) worktrees on /content and /raw, and degrades gracefully when deleted', async () => {
    const iso = makeIsolatedEnv('v4-files-subtask');
    let bundle: M5RuntimeBundle | undefined;
    let runtime: Awaited<ReturnType<typeof startDaemonRuntime>> | undefined;
    try {
      const repoDir = createTempGitRepo(iso.tmp, 'subtask-repo');
      fs.mkdirSync(path.join(repoDir, 'docs'), { recursive: true });
      fs.writeFileSync(path.join(repoDir, 'shared.ts'), 'export const source = "main";\n', 'utf8');
      const pngBytes = Buffer.from(
        '89504e470d0a1a0a0000000d49484452000000010000000108060000001f15c4890000000a49444154789c63000100000500010d0a2db40000000049454e44ae426082',
        'hex',
      );
      fs.writeFileSync(path.join(repoDir, 'docs', 'sub.png'), pngBytes);
      gitSync(repoDir, ['add', '.']);
      gitSync(repoDir, ['commit', '-m', 'seed main']);

      const subWt1 = path.join(iso.tmp, 'wt-sub-1');
      const subWt2 = path.join(iso.tmp, 'wt-sub-2');
      const subWt3 = path.join(iso.tmp, 'wt-sub-3');
      const missingSubWt = path.join(iso.tmp, 'wt-sub-deleted');
      for (const [wtPath, label] of [
        [subWt1, 'sub-plain'],
        [subWt2, 'sub-appsrv'],
        [subWt3, 'sub-serve'],
      ] as const) {
        fs.mkdirSync(path.join(wtPath, 'docs'), { recursive: true });
        fs.writeFileSync(
          path.join(wtPath, 'shared.ts'),
          `export const source = "${label}";\nline2\n`,
          'utf8',
        );
        const altPng = Buffer.concat([pngBytes, Buffer.from(label, 'utf8')]);
        fs.writeFileSync(path.join(wtPath, 'docs', 'sub.png'), altPng);
      }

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
        name: 'Subtask Repo',
        kind: 'git',
        repoPath: repoDir,
      });
      const ws = WorkspaceResponseSchema.parse(wsRes.body).workspace;

      const chRes = await m3Api(runtime, 'POST', `/api/workspaces/${ws.id}/channels`, {
        type: 'planner',
        title: 'Planner Channel',
      });
      const chId = (chRes.body as { channel: { id: string } }).channel.id;

      const agRes = await m3Api(runtime, 'POST', '/api/roster-agents', {
        displayName: 'Planner Agent',
        monogram: 'PA',
        adapterId: 'codex',
      });
      const agentId = (agRes.body as { agent: { id: string } }).agent.id;

      const plan = runtime.store.repos.executionPlans.create({
        id: 'plan_sub_1',
        workspaceId: ws.id,
        plannerChannelId: chId,
        plannerAgentId: agentId,
        title: 'Test Plan',
        summary: 'Test Summary',
        status: 'running',
      });

      const sub1 = runtime.store.repos.subtasks.create({
        id: 'sub_1',
        planId: plan.id,
        title: 'Subtask 1',
        prompt: 'Do 1',
        assigneeRosterId: agentId,
        subtaskWorktreePath: subWt1,
      });
      const sub2 = runtime.store.repos.subtasks.create({
        id: 'sub_2',
        planId: plan.id,
        title: 'Subtask 2',
        prompt: 'Do 2',
        assigneeRosterId: agentId,
        subtaskWorktreePath: subWt2,
      });
      const sub3 = runtime.store.repos.subtasks.create({
        id: 'sub_3',
        planId: plan.id,
        title: 'Subtask 3',
        prompt: 'Do 3',
        assigneeRosterId: agentId,
        subtaskWorktreePath: subWt3,
      });
      const subMissing = runtime.store.repos.subtasks.create({
        id: 'sub_missing',
        planId: plan.id,
        title: 'Subtask Deleted WT',
        prompt: 'Do deleted',
        assigneeRosterId: agentId,
        subtaskWorktreePath: missingSubWt,
      });

      for (const procRunId of ['run_plain', 'run_codex_appsrv', 'run_opencode_serve'] as const) {
        runtime.store.repos.processRuns.create({
          id: procRunId,
          backend: 'process_group',
          command: ['echo', procRunId],
          cwd: repoDir,
          logPath: path.join(iso.tmp, `${procRunId}.log`),
          stderrPath: path.join(iso.tmp, `${procRunId}.err`),
        });
      }

      runtime.store.repos.subtaskRuns.create({
        id: 'sr_1',
        subtaskId: sub1.id,
        processRunId: 'run_plain',
        attemptNumber: 1,
        adapterId: 'claude-code',
      });
      runtime.store.repos.subtaskRuns.create({
        id: 'sr_2',
        subtaskId: sub2.id,
        processRunId: 'run_codex_appsrv',
        attemptNumber: 1,
        adapterId: 'codex',
      });
      runtime.store.repos.subtaskRuns.create({
        id: 'sr_3',
        subtaskId: sub3.id,
        processRunId: 'run_opencode_serve',
        attemptNumber: 1,
        adapterId: 'opencode',
      });

      // 1. Direct subtaskId via /files/content and /files/raw
      const bySubRes = await m3Api(
        runtime,
        'GET',
        `/api/workspaces/${ws.id}/files/content?channelId=${chId}&subtaskId=${sub1.id}&path=shared.ts`,
      );
      assert.equal(bySubRes.status, 200);
      const bySub = FileContentResponseSchema.parse(bySubRes.body);
      assert.equal(bySub.kind, 'file');
      assert.equal(bySub.sourceRoot, 'subtask_worktree');
      assert.equal(bySub.degraded, undefined);
      assert.equal(bySub.totalLines, 2);
      assert.match(bySub.content ?? '', /sub-plain/);

      const rawBySubRes = await fetch(
        `${baseUrl}/api/workspaces/${ws.id}/files/raw?channelId=${chId}&subtaskId=${sub1.id}&path=${encodeURIComponent('docs/sub.png')}`,
        { headers: { Authorization: `Bearer ${token}` } },
      );
      assert.equal(rawBySubRes.status, 200);
      const rawBySubBuf = Buffer.from(await rawBySubRes.arrayBuffer());
      assert.ok(rawBySubBuf.toString('utf8').endsWith('sub-plain'));

      // 2. runId verbatim suffix whitelist ('', '_appsrv', '_serve') on /files/content and /files/raw
      for (const [runId, label] of [
        ['run_plain', 'sub-plain'],
        ['run_codex', 'sub-appsrv'],
        ['run_opencode', 'sub-serve'],
      ] as const) {
        const cRes: { status: number; body: unknown } = await m3Api(
          runtime,
          'GET',
          `/api/workspaces/${ws.id}/files/content?channelId=${chId}&runId=${runId}&path=shared.ts`,
        );
        assert.equal(cRes.status, 200);
        const cBody = FileContentResponseSchema.parse(cRes.body);
        assert.equal(cBody.kind, 'file');
        assert.equal(cBody.sourceRoot, 'subtask_worktree');
        assert.match(cBody.content ?? '', new RegExp(label));

        const rRes = await fetch(
          `${baseUrl}/api/workspaces/${ws.id}/files/raw?channelId=${chId}&runId=${runId}&path=${encodeURIComponent('docs/sub.png')}`,
          { headers: { Authorization: `Bearer ${token}` } },
        );
        assert.equal(rRes.status, 200);
        const rBuf = Buffer.from(await rRes.arrayBuffer());
        assert.ok(rBuf.toString('utf8').endsWith(label));
      }

      // 3. Duplicate query param guard on subtaskId / runId
      const dupSubContent = await m3Api(
        runtime,
        'GET',
        `/api/workspaces/${ws.id}/files/content?path=shared.ts&subtaskId=sub_1&subtaskId=sub_2`,
      );
      assert.equal(dupSubContent.status, 400);
      const dupRunRaw = await fetch(
        `${baseUrl}/api/workspaces/${ws.id}/files/raw?path=${encodeURIComponent('docs/sub.png')}&runId=run_plain&runId=run_codex`,
        { headers: { Authorization: `Bearer ${token}` } },
      );
      assert.equal(dupRunRaw.status, 400);

      // 4. Deleted subtask worktree -> fallback to workspace_repo with degraded: true on file AND directory
      const degradedFileRes = await m3Api(
        runtime,
        'GET',
        `/api/workspaces/${ws.id}/files/content?channelId=${chId}&subtaskId=${subMissing.id}&path=shared.ts`,
      );
      assert.equal(degradedFileRes.status, 200);
      const degradedFile = FileContentResponseSchema.parse(degradedFileRes.body);
      assert.equal(degradedFile.kind, 'file');
      assert.equal(degradedFile.sourceRoot, 'workspace_repo');
      assert.equal(degradedFile.degraded, true);
      assert.equal(degradedFile.totalLines, 1);
      assert.match(degradedFile.content ?? '', /"main"/);

      const degradedDirRes = await m3Api(
        runtime,
        'GET',
        `/api/workspaces/${ws.id}/files/content?channelId=${chId}&subtaskId=${subMissing.id}&path=docs`,
      );
      assert.equal(degradedDirRes.status, 200);
      const degradedDir = FileContentResponseSchema.parse(degradedDirRes.body);
      assert.equal(degradedDir.kind, 'directory');
      assert.equal(degradedDir.sourceRoot, 'workspace_repo');
      assert.equal(degradedDir.degraded, true);
    } finally {
      await runtime?.shutdown();
      await bundle?.dispose();
      cleanupDir(iso.tmp);
    }
  });

  it('hardens WorkspaceFileService against symlinks, ADS, virtual workspaces, deleted external files, and non-regular files', async (t) => {
    // Unit verification for stripWindowsVerbatimPrefix
    assert.equal(stripWindowsVerbatimPrefix('\\\\?\\D:\\project\\repo'), 'D:\\project\\repo');
    assert.equal(
      stripWindowsVerbatimPrefix('\\\\?\\UNC\\server\\share\\repo'),
      '\\\\server\\share\\repo',
    );
    assert.equal(stripWindowsVerbatimPrefix('D:\\project\\repo'), 'D:\\project\\repo');

    const iso = makeIsolatedEnv('v4-files-hardening');
    let bundle: M5RuntimeBundle | undefined;
    let runtime: Awaited<ReturnType<typeof startDaemonRuntime>> | undefined;
    try {
      const repoDir = createTempGitRepo(iso.tmp, 'hard-repo');
      fs.mkdirSync(path.join(repoDir, 'real_dir'), { recursive: true });
      fs.writeFileSync(path.join(repoDir, 'real_dir', 'inside.txt'), 'inside\n', 'utf8');
      fs.mkdirSync(path.join(repoDir, 'deleted_dir'), { recursive: true });
      fs.writeFileSync(path.join(repoDir, 'deleted_dir', 'gone.txt'), 'gone\n', 'utf8');
      gitSync(repoDir, ['add', '.']);
      gitSync(repoDir, ['commit', '-m', 'seed repo']);
      // Git-deleted file inside a deleted subdirectory (triggers ENOENT in segment lstatSync!)
      fs.rmSync(path.join(repoDir, 'deleted_dir'), { recursive: true, force: true });

      const extDir = path.join(iso.tmp, 'ext-hard');
      fs.mkdirSync(extDir, { recursive: true });
      const extReal = path.join(extDir, 'real.md');
      fs.writeFileSync(extReal, '# Real External\n', 'utf8');
      const extTimelineDoc = path.join(extDir, 'timeline-ref.md');
      fs.writeFileSync(extTimelineDoc, '# Timeline Ref\n', 'utf8');
      const extDeletedDoc = path.join(extDir, 'deleted-after-read.md');
      fs.writeFileSync(extDeletedDoc, '# Will Be Deleted\n', 'utf8');
      const extUnauthDir = path.join(iso.tmp, 'ext-unauth');
      fs.mkdirSync(extUnauthDir, { recursive: true });
      fs.writeFileSync(path.join(extUnauthDir, 'unauth-secret.md'), '# Unauth\n', 'utf8');

      // Symlink / Windows NTFS Junction inside repoDir and in extDir
      const internalJunction = path.join(repoDir, 'junction_dir');
      fs.symlinkSync(
        path.join(repoDir, 'real_dir'),
        internalJunction,
        process.platform === 'win32' ? 'junction' : 'dir',
      );
      const extUnauthorizedJunction = path.join(extDir, 'unauth_junction');
      fs.symlinkSync(
        extUnauthDir,
        extUnauthorizedJunction,
        process.platform === 'win32' ? 'junction' : 'dir',
      );
      const extAuthorizedJunction = path.join(extDir, 'auth_junction');
      fs.symlinkSync(
        extDir,
        extAuthorizedJunction,
        process.platform === 'win32' ? 'junction' : 'dir',
      );

      let fileSymlinkPath: string | null = null;
      try {
        const candidate = path.join(repoDir, 'file_symlink.txt');
        fs.symlinkSync(path.join(repoDir, 'real_dir', 'inside.txt'), candidate, 'file');
        fileSymlinkPath = candidate;
      } catch {
        // Windows without Developer Mode may forbid file symlinks; NTFS junctions above still run.
      }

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
        name: 'Hardened Git WS',
        kind: 'git',
        repoPath: repoDir,
      });
      const ws = WorkspaceResponseSchema.parse(wsRes.body).workspace;

      const virtualWsRes = await m3Api(runtime, 'POST', '/api/workspaces', {
        name: 'Virtual WS',
        kind: 'virtual',
      });
      const virtualWs = WorkspaceResponseSchema.parse(virtualWsRes.body).workspace;

      const chRes = await m3Api(runtime, 'POST', `/api/workspaces/${ws.id}/channels`, {
        type: 'planner',
        title: 'Hardening Channel',
      });
      const chId = (chRes.body as { channel: { id: string } }).channel.id;

      const vChRes = await m3Api(runtime, 'POST', `/api/workspaces/${virtualWs.id}/channels`, {
        type: 'planner',
        title: 'Virtual Channel',
      });
      const vChId = (vChRes.body as { channel: { id: string } }).channel.id;

      const agRes = await m3Api(runtime, 'POST', '/api/roster-agents', {
        displayName: 'Hardening Agent',
        monogram: 'HA',
        adapterId: 'codex',
      });
      const agentId = (agRes.body as { agent: { id: string } }).agent.id;

      const authJunctionTarget = path.join(extAuthorizedJunction, 'real.md');
      runtime.store.repos.messages.create({
        channelId: chId,
        senderType: 'agent',
        senderAgentId: agentId,
        content: 'Read external files',
        metadata: {
          inspectedFiles: [extDeletedDoc, authJunctionTarget],
          timeline: [
            {
              kind: 'tool_call',
              toolCallId: 'tc_ext_1',
              toolName: 'read_file',
              category: 'read',
              summary: extTimelineDoc,
              targetPaths: [extTimelineDoc],
              isError: false,
            },
          ],
        },
      });
      runtime.store.repos.messages.create({
        channelId: vChId,
        senderType: 'agent',
        senderAgentId: agentId,
        content: 'Read external in virtual workspace',
        metadata: {
          inspectedFiles: [extReal],
        },
      });

      // Delete extDeletedDoc after it was recorded in inspectedFiles
      fs.unlinkSync(extDeletedDoc);

      // 1. Symlink / junction inside workspace (both relative & absolute) -> 400 SYMLINK_REJECTED
      for (const symTarget of [
        'junction_dir/inside.txt',
        path.join(internalJunction, 'inside.txt'),
        ...(fileSymlinkPath !== null ? ['file_symlink.txt', fileSymlinkPath] : []),
      ]) {
        const res: { status: number; body: { code: string } } = await m3Api<{ code: string }>(
          runtime,
          'GET',
          `/api/workspaces/${ws.id}/files/content?channelId=${chId}&path=${encodeURIComponent(symTarget)}`,
        );
        assert.equal(res.status, 400, `Expected 400 for symlink target ${symTarget}`);
        assert.equal(res.body.code, 'SYMLINK_REJECTED');
      }

      // 2. Unauthorized external symlink -> 403 PATH_NOT_AUTHORIZED (never 400 SYMLINK_REJECTED)
      const unauthSymRes = await m3Api<{ code: string }>(
        runtime,
        'GET',
        `/api/workspaces/${ws.id}/files/content?channelId=${chId}&path=${encodeURIComponent(path.join(extUnauthorizedJunction, 'unauth-secret.md'))}`,
      );
      assert.equal(unauthSymRes.status, 403);
      assert.equal(unauthSymRes.body.code, 'PATH_NOT_AUTHORIZED');

      // 3. Authorized external symlink -> 400 SYMLINK_REJECTED
      const authSymRes = await m3Api<{ code: string }>(
        runtime,
        'GET',
        `/api/workspaces/${ws.id}/files/content?channelId=${chId}&path=${encodeURIComponent(authJunctionTarget)}`,
      );
      assert.equal(authSymRes.status, 400);
      assert.equal(authSymRes.body.code, 'SYMLINK_REJECTED');

      // 4. Deleted authorized external file -> 404 FILE_NOT_FOUND (not 403)
      const delExtRes = await m3Api<{ code: string }>(
        runtime,
        'GET',
        `/api/workspaces/${ws.id}/files/content?channelId=${chId}&path=${encodeURIComponent(extDeletedDoc)}`,
      );
      assert.equal(delExtRes.status, 404);
      assert.equal(delExtRes.body.code, 'FILE_NOT_FOUND');

      // 5. External file authorized via metadata.timeline[].targetPaths -> 200 inspected_external
      const tlExtRes = await m3Api(
        runtime,
        'GET',
        `/api/workspaces/${ws.id}/files/content?channelId=${chId}&path=${encodeURIComponent(extTimelineDoc)}`,
      );
      assert.equal(tlExtRes.status, 200);
      const tlExtBody = FileContentResponseSchema.parse(tlExtRes.body);
      assert.equal(tlExtBody.kind, 'file');
      assert.equal(tlExtBody.isExternal, true);
      assert.equal(tlExtBody.sourceRoot, 'inspected_external');

      // 6. Git-deleted file inside missing subdir hits ENOENT in segment walk & breaks -> 200 isDeleted: true
      const gitDeletedRes = await m3Api(
        runtime,
        'GET',
        `/api/workspaces/${ws.id}/files/content?path=${encodeURIComponent('deleted_dir/gone.txt')}`,
      );
      assert.equal(gitDeletedRes.status, 200);
      const gitDeletedBody = FileContentResponseSchema.parse(gitDeletedRes.body);
      assert.equal(gitDeletedBody.kind, 'file');
      assert.equal(gitDeletedBody.exists, false);
      assert.equal(gitDeletedBody.isDeleted, true);
      assert.equal(gitDeletedBody.gitStatus, 'deleted');

      // 7. NTFS ADS, standalone '.', and control chars (relative & internal absolute) -> 400 INVALID_PATH
      for (const badPath of [
        'real_dir/inside.txt:secret',
        'real_dir/inside.txt:Zone.Identifier',
        `${path.join(repoDir, 'real_dir', 'inside.txt')}:secret`,
        '.',
        'real_dir/./inside.txt',
        'real_dir/inside\u0007.txt',
        'D:relative.txt',
      ]) {
        const badRes: { status: number; body: { code: string } } = await m3Api<{ code: string }>(
          runtime,
          'GET',
          `/api/workspaces/${ws.id}/files/content?path=${encodeURIComponent(badPath)}`,
        );
        assert.equal(
          badRes.status,
          400,
          `Expected 400 for invalid path ${JSON.stringify(badPath)}`,
        );
        assert.equal(badRes.body.code, 'INVALID_PATH');
      }

      // 8. Virtual workspace relative path -> 409 WORKSPACE_HAS_NO_FILES; external authorized -> 200
      const virtualRelRes = await m3Api<{ code: string }>(
        runtime,
        'GET',
        `/api/workspaces/${virtualWs.id}/files/content?channelId=${vChId}&path=README.md`,
      );
      assert.equal(virtualRelRes.status, 409);
      assert.equal(virtualRelRes.body.code, 'WORKSPACE_HAS_NO_FILES');

      const virtualExtRes = await m3Api(
        runtime,
        'GET',
        `/api/workspaces/${virtualWs.id}/files/content?channelId=${vChId}&path=${encodeURIComponent(extReal)}`,
      );
      assert.equal(virtualExtRes.status, 200);
      const virtualExtBody = FileContentResponseSchema.parse(virtualExtRes.body);
      assert.equal(virtualExtBody.kind, 'file');
      assert.equal(virtualExtBody.sourceRoot, 'inspected_external');

      // 9. Pre-openSync NOT_A_REGULAR_FILE guard (FIFO on POSIX; mocked statSync on Windows)
      const svc = new WorkspaceFileService({
        statePaths: runtime.paths,
        workspacesRepo: runtime.store.repos.workspaces,
      });
      if (process.platform !== 'win32') {
        const fifoPath = path.join(repoDir, 'pipe.fifo');
        execFileSync('mkfifo', [fifoPath]);
        await assert.rejects(
          () => svc.getFileContent(ws.id, { path: 'pipe.fifo' }),
          (err: unknown) =>
            err instanceof DaemonServiceError &&
            err.statusCode === 400 &&
            err.code === 'NOT_A_REGULAR_FILE',
        );
      } else {
        const realStatSync = fs.statSync;
        const fakeTextPath = path.join(repoDir, 'real_dir', 'inside.txt');
        const fakeImgPath = path.join(repoDir, 'real_dir', 'pipe.png');
        fs.writeFileSync(fakeImgPath, 'placeholder', 'utf8');
        const fakeTextNorm = fs.realpathSync.native(fakeTextPath).toLowerCase();
        const fakeImgNorm = fs.realpathSync.native(fakeImgPath).toLowerCase();
        const openSpy = t.mock.method(fs, 'openSync');
        t.mock.method(fs, 'statSync', ((p: fs.PathLike, opts?: fs.StatSyncOptions) => {
          const s = path.resolve(String(p)).toLowerCase();
          if (s === fakeTextNorm || s === fakeImgNorm) {
            return {
              isDirectory: () => false,
              isFile: () => false,
              isFIFO: () => true,
              size: 0,
            } as unknown as fs.Stats;
          }
          return realStatSync(p, opts as never);
        }) as unknown as typeof fs.statSync);
        await assert.rejects(
          () => svc.getFileContent(ws.id, { path: 'real_dir/inside.txt' }),
          (err: unknown) =>
            err instanceof DaemonServiceError &&
            err.statusCode === 400 &&
            err.code === 'NOT_A_REGULAR_FILE',
        );
        await assert.rejects(
          () => svc.getRawImageFile(ws.id, { path: 'real_dir/pipe.png' }),
          (err: unknown) =>
            err instanceof DaemonServiceError &&
            err.statusCode === 400 &&
            err.code === 'NOT_A_REGULAR_FILE',
        );
        assert.equal(openSpy.mock.callCount(), 0);
      }
    } finally {
      await runtime?.shutdown();
      await bundle?.dispose();
      cleanupDir(iso.tmp);
    }
  });
});
