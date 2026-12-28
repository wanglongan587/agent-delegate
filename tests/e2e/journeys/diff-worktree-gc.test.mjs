import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { describe, it } from 'node:test';
import { startWave2Daemon } from '../harness/journey-client.mjs';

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
      GIT_AUTHOR_NAME: 'Wave2 E2E',
      GIT_AUTHOR_EMAIL: 'wave2-e2e@agent-delegate.local',
      GIT_COMMITTER_NAME: 'Wave2 E2E',
      GIT_COMMITTER_EMAIL: 'wave2-e2e@agent-delegate.local',
    },
  });
}

function gitCheckedInDir(cwd, args) {
  const res = gitInDir(cwd, args);
  assert.equal(
    res.status,
    0,
    `git ${args.join(' ')} failed (${res.status}): ${res.stderr || res.stdout}`,
  );
  return res.stdout;
}

function installFakeGhBinary(fakeBinDir) {
  const fakeGhPath = path.join(fakeBinDir, 'gh');
  fs.writeFileSync(
    fakeGhPath,
    `#!/usr/bin/env node
import fs from 'node:fs';
const logPath = process.env.FAKE_GH_LOG_FILE;
if (logPath) {
  const entry = {
    argv: process.argv.slice(2),
    cwd: process.cwd(),
    hasDaemonToken: Boolean(process.env.DAEMON_TOKEN || process.env.AGENT_DELEGATE_DAEMON_TOKEN),
  };
  fs.writeFileSync(logPath, JSON.stringify(entry), 'utf8');
}
process.stdout.write('https://github.com/acme/agent-delegate/pull/109\\n');
`,
    { encoding: 'utf8', mode: 0o755 },
  );
  if (process.platform === 'win32') {
    fs.writeFileSync(
      path.join(fakeBinDir, 'gh.cmd'),
      `@echo off\r\n"${process.execPath}" "${fakeGhPath}" %*\r\n`,
      'utf8',
    );
  } else {
    fs.chmodSync(fakeGhPath, 0o755);
  }
}

async function waitForChannelRunCount(d, channelId, minAgentMessages, timeoutMs = 25_000) {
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
      return agentMsgs.length >= minAgentMessages ? { agentMsgs } : null;
    },
    { timeoutMs, message: `channel ${channelId} to reach ${minAgentMessages} agent message(s)` },
  );
  if (outcome.systemError) {
    throw new Error(`Channel ${channelId} emitted system failure: ${outcome.systemError}`);
  }
  return outcome.agentMsgs;
}

describe('Wave 2 M3: Detached HEAD Worktrees, .worktreeinclude, 15-Slot LRU GC, 4-Scope Diff/Revert/Undo/Apply & Folder Silent Git Init E2E', () => {
  it('1. verifies Detached HEAD + .worktreeinclude (safe copy & traversal/size guards), unborn empty-repo first commit, multi-turn Last Turn net delta, and zero .git/index mutation', async () => {
    const auxDir = fs.mkdtempSync(path.join(os.tmpdir(), 'ad-w2-m3-t1-'));
    const d = await startWave2Daemon({ label: 'm3-index-inc', seedAuth: true });

    try {
      // --- Part A: Committed Git repo with .worktreeinclude + multi-turn sequential edits ---
      const repo = d.createGitRepo({ label: 'm3-inc-repo' });
      const parentOfRepo = path.dirname(repo.repoDir);
      fs.writeFileSync(path.join(parentOfRepo, 'outside-escape.txt'), 'MUST_NOT_COPY\n', 'utf8');

      repo.writeFile('.gitignore', '.env.local\nconfig/local.json\ntoo-big.bin\n');
      repo.writeFile(
        '.worktreeinclude',
        [
          '# safe includes',
          '.env.local',
          'config/local.json',
          '../outside-escape.txt',
          'too-big.bin',
          '',
        ].join('\n'),
      );
      // Verify traversal entries in .worktreeinclude / worktreeInclude are rejected on workspace import
      const traversalWsRes = await d.api('POST', '/api/workspaces', {
        name: 'Rejected Traversal WS',
        repoPath: repo.repoDir,
      });
      assert.equal(traversalWsRes.status, 400);
      assert.equal(traversalWsRes.json.code, 'INVALID_PATH');

      // Replace .worktreeinclude with safe entries + >1MiB oversized file
      repo.writeFile(
        '.worktreeinclude',
        ['# safe includes', '.env.local', 'config/local.json', 'too-big.bin', ''].join('\n'),
      );
      repo.git(['add', '.gitignore', '.worktreeinclude']);
      repo.git(['commit', '-m', 'chore: add worktreeinclude']);

      // Seed untracked gitignored files + oversized >1MiB file
      repo.writeFile('.env.local', 'API_PORT=4321\n');
      repo.writeFile('config/local.json', '{"env":"local"}\n');
      fs.writeFileSync(
        path.join(repo.repoDir, 'too-big.bin'),
        Buffer.alloc(1024 * 1024 + 512, 0x41),
      );

      const wsRes = await d.api('POST', '/api/workspaces', {
        name: 'M3 Include & Index WS',
        repoPath: repo.repoDir,
      });
      assert.equal(wsRes.status, 201, wsRes.text);
      const ws = wsRes.json.workspace;

      // Also verify explicit worktreeInclude traversal in API payload is rejected
      const patchTraversalRes = await d.api('PATCH', `/api/workspaces/${ws.id}`, {
        worktreeInclude: ['../outside-escape.txt'],
      });
      assert.equal(patchTraversalRes.status, 400);
      assert.equal(patchTraversalRes.json.code, 'INVALID_PATH');

      const agSpec = (
        await d.api('POST', '/api/roster-agents', {
          displayName: 'M3 Specialist',
          monogram: 'MS',
          adapterId: 'claude-code',
          canDelegate: false,
        })
      ).json.agent;

      const ch = (
        await d.api('POST', `/api/workspaces/${ws.id}/channels`, {
          type: 'planner',
          title: '# M3 Direct Worktree',
          plannerAgentId: null,
          defaultRoleId: agSpec.id,
          isolationMode: 'worktree',
        })
      ).json.channel;

      const repoIndexPath = path.join(repo.repoDir, '.git', 'index');
      const repoIndexBefore = fs.readFileSync(repoIndexPath);

      // Turn 1: creates untracked file src/turn1.ts inside Detached HEAD worktree
      const post1 = await d.api('POST', `/api/channels/${ch.id}/messages`, {
        content: '[scenario:worktree-edit] [edit:src/turn1.ts] Create turn1 file',
      });
      assert.equal(post1.status, 201);
      await waitForChannelRunCount(d, ch.id, 1);

      const wtRes = await d.api('GET', `/api/workspaces/${ws.id}/worktrees`);
      assert.equal(wtRes.status, 200);
      const wtSnap = wtRes.json.snapshots.find((s) => s.channelId === ch.id);
      assert.ok(wtSnap, 'Expected direct channel worktree snapshot registered');

      // Detached HEAD + zero refs/heads/* pollution
      assert.equal(
        gitCheckedInDir(wtSnap.worktreePath, ['rev-parse', '--abbrev-ref', 'HEAD']).trim(),
        'HEAD',
      );
      assert.equal(
        repo.git(['for-each-ref', '--format=%(refname)', 'refs/heads/direct']).trim(),
        '',
      );
      assert.equal(
        repo.git(['for-each-ref', '--format=%(refname)', 'refs/heads/integration/']).trim(),
        '',
      );

      // .worktreeinclude copied safe files and rejected traversal/oversized
      assert.equal(
        fs.readFileSync(path.join(wtSnap.worktreePath, '.env.local'), 'utf8'),
        'API_PORT=4321\n',
      );
      assert.equal(
        fs.readFileSync(path.join(wtSnap.worktreePath, 'config', 'local.json'), 'utf8'),
        '{"env":"local"}\n',
      );
      assert.equal(fs.existsSync(path.join(wtSnap.worktreePath, 'outside-escape.txt')), false);
      assert.equal(
        fs.existsSync(path.join(wtSnap.worktreePath, '..', 'outside-escape.txt')),
        false,
      );
      assert.equal(fs.existsSync(path.join(wtSnap.worktreePath, 'too-big.bin')), false);

      // Verify worktree .git/index bytes before & after Diff capture remain identical
      const wtIndexRel = gitCheckedInDir(wtSnap.worktreePath, [
        'rev-parse',
        '--git-path',
        'index',
      ]).trim();
      const wtIndexPath = path.resolve(wtSnap.worktreePath, wtIndexRel);
      const wtIndexBefore = fs.readFileSync(wtIndexPath);

      const diffTurn1 = await d.api(
        'GET',
        `/api/workspaces/${ws.id}/diff?scope=last_turn&channelId=${encodeURIComponent(ch.id)}`,
      );
      assert.equal(diffTurn1.status, 200);
      assert.deepEqual(
        diffTurn1.json.files.map((f) => f.filePath),
        ['src/turn1.ts'],
      );
      assert.equal(
        Buffer.compare(wtIndexBefore, fs.readFileSync(wtIndexPath)),
        0,
        'worktree index must stay untouched',
      );
      assert.equal(
        Buffer.compare(repoIndexBefore, fs.readFileSync(repoIndexPath)),
        0,
        'repo index must stay untouched',
      );

      // Turn 2: edits src/turn2.ts on the SAME channel -> Last Turn shows ONLY Turn 2 net delta
      const post2 = await d.api('POST', `/api/channels/${ch.id}/messages`, {
        content: '[scenario:worktree-edit] [edit:src/turn2.ts] Create turn2 file',
      });
      assert.equal(post2.status, 201);
      await waitForChannelRunCount(d, ch.id, 2);

      const wtIndexBefore2 = fs.readFileSync(wtIndexPath);
      const diffTurn2 = await d.api(
        'GET',
        `/api/workspaces/${ws.id}/diff?scope=last_turn&channelId=${encodeURIComponent(ch.id)}`,
      );
      assert.equal(diffTurn2.status, 200);
      assert.deepEqual(
        diffTurn2.json.files.map((f) => f.filePath),
        ['src/turn2.ts'],
        'Last Turn must show only Turn 2 net delta',
      );
      assert.equal(
        Buffer.compare(wtIndexBefore2, fs.readFileSync(wtIndexPath)),
        0,
        'worktree index untouched after Turn 2',
      );
      assert.equal(
        Buffer.compare(repoIndexBefore, fs.readFileSync(repoIndexPath)),
        0,
        'repo index untouched after Turn 2',
      );

      // all_plan / working_tree still show both Turn 1 and Turn 2 untracked files
      const diffAll = await d.api(
        'GET',
        `/api/workspaces/${ws.id}/diff?scope=working_tree&channelId=${encodeURIComponent(ch.id)}`,
      );
      assert.equal(diffAll.status, 200);
      assert.deepEqual(diffAll.json.files.map((f) => f.filePath).sort(), [
        'src/turn1.ts',
        'src/turn2.ts',
      ]);

      // Zero leftover tmp-idx-* in stateDir
      const tmpIdxLeftovers = fs.readdirSync(d.stateDir).filter((n) => n.startsWith('tmp-idx-'));
      assert.deepEqual(tmpIdxLeftovers, []);

      // --- Part B: Unborn empty Git repository -> untracked new files + first commit ---
      const emptyRepoDir = path.join(auxDir, 'empty-repo');
      fs.mkdirSync(emptyRepoDir, { recursive: true });
      const initRes = gitInDir(emptyRepoDir, ['init', '-b', 'main']);
      if (initRes.status !== 0) {
        gitCheckedInDir(emptyRepoDir, ['init']);
        gitCheckedInDir(emptyRepoDir, ['checkout', '-b', 'main']);
      }
      gitCheckedInDir(emptyRepoDir, ['config', 'user.name', 'Wave2 E2E']);
      gitCheckedInDir(emptyRepoDir, ['config', 'user.email', 'wave2-e2e@agent-delegate.local']);

      const emptyWs = (
        await d.api('POST', '/api/workspaces', {
          name: 'Empty Unborn Repo WS',
          repoPath: emptyRepoDir,
        })
      ).json.workspace;
      assert.equal(emptyWs.kind, 'git');

      const emptyCh = (
        await d.api('POST', `/api/workspaces/${emptyWs.id}/channels`, {
          type: 'planner',
          title: '# Empty Repo Thread',
          plannerAgentId: null,
          defaultRoleId: agSpec.id,
          isolationMode: 'local',
        })
      ).json.channel;

      await d.api('POST', `/api/channels/${emptyCh.id}/messages`, {
        content: '[scenario:worktree-edit] [edit:BOOTSTRAP.md] Seed first file in empty repo',
      });
      await waitForChannelRunCount(d, emptyCh.id, 1);

      const emptyDiff = await d.api(
        'GET',
        `/api/workspaces/${emptyWs.id}/diff?scope=last_turn&channelId=${encodeURIComponent(emptyCh.id)}`,
      );
      assert.equal(emptyDiff.status, 200);
      assert.deepEqual(
        emptyDiff.json.files.map((f) => ({ path: f.filePath, status: f.status })),
        [{ path: 'BOOTSTRAP.md', status: 'added' }],
      );
      // Unborn repo must NOT have a .git/index created by Diff capture
      assert.equal(fs.existsSync(path.join(emptyRepoDir, '.git', 'index')), false);

      // First commit via apply commit_local
      const firstCommitApply = await d.api('POST', `/api/workspaces/${emptyWs.id}/apply`, {
        mode: 'commit_local',
        commitMessage: 'chore: unborn repo first commit',
      });
      assert.equal(firstCommitApply.status, 200);
      assert.equal(firstCommitApply.json.applied, true);
      assert.ok(
        typeof firstCommitApply.json.mergedCommit === 'string' &&
          firstCommitApply.json.mergedCommit.length >= 7,
      );
      assert.equal(gitCheckedInDir(emptyRepoDir, ['status', '--porcelain']).trim(), '');
    } finally {
      await d.dispose();
      fs.rmSync(auxDir, { recursive: true, force: true });
    }
  });

  it('2. verifies 4-scope Diff, non-blocking Keep, real disk File/Hunk Revert + lossless Undo (sibling hunks intact), and Apply (squash / merge_commit / create_pr)', async () => {
    const auxDir = fs.mkdtempSync(path.join(os.tmpdir(), 'ad-w2-m3-t2-'));
    const ghLogPath = path.join(auxDir, 'gh-log.json');
    const d = await startWave2Daemon({
      label: 'm3-diff-apply',
      seedAuth: true,
      env: { FAKE_GH_LOG_FILE: ghLogPath },
    });

    try {
      const multiLines = Array.from({ length: 30 }, (_, i) => `base line ${i + 1}`);
      const repo = d.createGitRepo({
        label: 'm3-diff-repo',
        files: {
          'README.md': '# Diff Review Repo\n',
          'src/multi.txt': `${multiLines.join('\n')}\n`,
        },
      });
      const bareRemote = path.join(auxDir, 'remote.git');
      gitCheckedInDir(auxDir, ['init', '--bare', bareRemote]);
      repo.git(['remote', 'add', 'origin', bareRemote]);
      repo.git(['push', '-u', 'origin', 'main']);
      installFakeGhBinary(d.world.fakeBinDir);

      const ws = (
        await d.api('POST', '/api/workspaces', {
          name: 'M3 4-Scope Diff WS',
          repoPath: repo.repoDir,
        })
      ).json.workspace;

      const agBe = (
        await d.api('POST', '/api/roster-agents', {
          displayName: 'Backend Spec',
          monogram: 'BE',
          adapterId: 'claude-code',
          canDelegate: false,
        })
      ).json.agent;
      const agFe = (
        await d.api('POST', '/api/roster-agents', {
          displayName: 'Frontend Spec',
          monogram: 'FE',
          adapterId: 'codex',
          canDelegate: false,
        })
      ).json.agent;

      const chBe = (
        await d.api('POST', `/api/workspaces/${ws.id}/channels`, {
          type: 'planner',
          title: '# BE Worktree',
          plannerAgentId: null,
          defaultRoleId: agBe.id,
          isolationMode: 'worktree',
        })
      ).json.channel;

      const chFe = (
        await d.api('POST', `/api/workspaces/${ws.id}/channels`, {
          type: 'planner',
          title: '# FE Worktree',
          plannerAgentId: null,
          defaultRoleId: agFe.id,
          isolationMode: 'worktree',
        })
      ).json.channel;

      // Run BE turn & FE turn
      await d.api('POST', `/api/channels/${chBe.id}/messages`, {
        content: '[scenario:worktree-edit] [edit:src/be.ts] BE change',
      });
      await waitForChannelRunCount(d, chBe.id, 1);

      await d.api('POST', `/api/channels/${chFe.id}/messages`, {
        content: '[scenario:worktree-edit] [edit:src/fe.ts] FE change',
      });
      await waitForChannelRunCount(d, chFe.id, 1);

      const wtList = (await d.api('GET', `/api/workspaces/${ws.id}/worktrees`)).json.snapshots;
      const wtBe = wtList.find((s) => s.channelId === chBe.id);
      const wtFe = wtList.find((s) => s.channelId === chFe.id);
      assert.ok(wtBe && wtFe);

      // Edit multi.txt with 2 separated hunks in wtBe
      const editedMulti = [...multiLines];
      editedMulti[1] = 'base line 2 HUNK0_EDIT';
      editedMulti[27] = 'base line 28 HUNK1_EDIT';
      fs.writeFileSync(
        path.join(wtBe.worktreePath, 'src', 'multi.txt'),
        `${editedMulti.join('\n')}\n`,
        'utf8',
      );

      // Check all 4 scopes on chBe/chFe
      const scopeLastTurn = await d.api(
        'GET',
        `/api/workspaces/${ws.id}/diff?scope=last_turn&channelId=${encodeURIComponent(chBe.id)}`,
      );
      assert.equal(scopeLastTurn.status, 200);
      assert.ok(scopeLastTurn.json.files.some((f) => f.filePath === 'src/be.ts'));
      assert.ok(scopeLastTurn.json.files.some((f) => f.filePath === 'src/multi.txt'));

      const scopeRoleBe = await d.api(
        'GET',
        `/api/workspaces/${ws.id}/diff?scope=role:BE&channelId=${encodeURIComponent(chBe.id)}`,
      );
      assert.equal(scopeRoleBe.status, 200);
      assert.ok(scopeRoleBe.json.files.some((f) => f.filePath === 'src/be.ts'));
      assert.equal(
        scopeRoleBe.json.files.some((f) => f.filePath === 'src/fe.ts'),
        false,
      );

      const scopeRoleFe = await d.api(
        'GET',
        `/api/workspaces/${ws.id}/diff?scope=role:FE&channelId=${encodeURIComponent(chFe.id)}`,
      );
      assert.equal(scopeRoleFe.status, 200);
      assert.ok(scopeRoleFe.json.files.some((f) => f.filePath === 'src/fe.ts'));
      assert.equal(
        scopeRoleFe.json.files.some((f) => f.filePath === 'src/be.ts'),
        false,
      );

      const scopeAllPlan = await d.api(
        'GET',
        `/api/workspaces/${ws.id}/diff?scope=all_plan&channelId=${encodeURIComponent(chBe.id)}`,
      );
      assert.equal(scopeAllPlan.status, 200);
      assert.ok(scopeAllPlan.json.files.some((f) => f.filePath === 'src/multi.txt'));

      const scopeWt = await d.api(
        'GET',
        `/api/workspaces/${ws.id}/diff?scope=working_tree&channelId=${encodeURIComponent(chBe.id)}`,
      );
      assert.equal(scopeWt.status, 200);
      const multiEntry = scopeWt.json.files.find((f) => f.filePath === 'src/multi.txt');
      assert.ok(multiEntry && multiEntry.hunks.length === 2);
      const hunk0Key = multiEntry.hunks[0].hunkKey;
      const hunk1Key = multiEntry.hunks[1].hunkKey;

      // Non-blocking Keep on hunk1 -> disk untouched, decision === 'kept'
      const keepRes = await d.api('POST', `/api/workspaces/${ws.id}/diff/decision`, {
        diffScope: 'working_tree',
        channelId: chBe.id,
        filePath: 'src/multi.txt',
        hunkKey: hunk1Key,
        decision: 'kept',
      });
      assert.equal(keepRes.status, 200);
      assert.equal(keepRes.json.mark.decision, 'kept');
      const keptEntry = keepRes.json.diff.files.find((f) => f.filePath === 'src/multi.txt');
      assert.equal(keptEntry.hunks.find((h) => h.hunkKey === hunk1Key)?.decision, 'kept');
      assert.equal(
        fs
          .readFileSync(path.join(wtBe.worktreePath, 'src', 'multi.txt'), 'utf8')
          .includes('HUNK1_EDIT'),
        true,
      );

      // Hunk0 Revert -> reverts hunk0 on disk while sibling hunk1 ('kept' + HUNK1_EDIT) remains intact!
      const revertHunk0 = await d.api('POST', `/api/workspaces/${ws.id}/diff/revert`, {
        diffScope: 'working_tree',
        channelId: chBe.id,
        filePath: 'src/multi.txt',
        hunkKey: hunk0Key,
      });
      assert.equal(revertHunk0.status, 200);
      assert.equal(revertHunk0.json.mark.decision, 'reverted');
      const diskAfterHunk0Rev = fs.readFileSync(
        path.join(wtBe.worktreePath, 'src', 'multi.txt'),
        'utf8',
      );
      assert.equal(diskAfterHunk0Rev.includes('HUNK0_EDIT'), false);
      assert.equal(diskAfterHunk0Rev.includes('HUNK1_EDIT'), true);
      const multiAfterHunk0Rev = revertHunk0.json.diff.files.find(
        (f) => f.filePath === 'src/multi.txt',
      );
      assert.equal(
        multiAfterHunk0Rev.hunks.find((h) => h.hunkKey === hunk0Key)?.decision,
        'reverted',
      );
      assert.equal(multiAfterHunk0Rev.hunks.find((h) => h.hunkKey === hunk1Key)?.decision, 'kept');

      // Hunk0 Undo -> losslessly restores HUNK0_EDIT while sibling hunk1 stays intact!
      const undoHunk0 = await d.api('POST', `/api/workspaces/${ws.id}/diff/undo`, {
        diffScope: 'working_tree',
        channelId: chBe.id,
        filePath: 'src/multi.txt',
        hunkKey: hunk0Key,
      });
      assert.equal(undoHunk0.status, 200);
      const diskAfterHunk0Undo = fs.readFileSync(
        path.join(wtBe.worktreePath, 'src', 'multi.txt'),
        'utf8',
      );
      assert.equal(diskAfterHunk0Undo.includes('HUNK0_EDIT'), true);
      assert.equal(diskAfterHunk0Undo.includes('HUNK1_EDIT'), true);

      // File-level Revert on src/be.ts (added file -> removed from disk) + Undo (restored onto disk)
      const revertFile = await d.api('POST', `/api/workspaces/${ws.id}/diff/revert`, {
        diffScope: 'working_tree',
        channelId: chBe.id,
        filePath: 'src/be.ts',
      });
      assert.equal(revertFile.status, 200);
      assert.equal(fs.existsSync(path.join(wtBe.worktreePath, 'src', 'be.ts')), false);
      assert.equal(
        revertFile.json.diff.files.find((f) => f.filePath === 'src/be.ts')?.fileDecision,
        'reverted',
      );

      const undoFile = await d.api('POST', `/api/workspaces/${ws.id}/diff/undo`, {
        diffScope: 'working_tree',
        channelId: chBe.id,
        filePath: 'src/be.ts',
      });
      assert.equal(undoFile.status, 200);
      assert.equal(fs.existsSync(path.join(wtBe.worktreePath, 'src', 'be.ts')), true);

      // Apply chBe via create_pr (pushes delegate/ch-<chBe.id> + invokes fake gh)
      const applyPr = await d.api('POST', `/api/workspaces/${ws.id}/apply`, {
        mode: 'create_pr',
        channelId: chBe.id,
        prTitle: 'M3 Direct BE PR',
        baseBranch: 'main',
        cleanupWorktrees: false,
      });
      assert.equal(applyPr.status, 200, applyPr.text);
      assert.equal(applyPr.json.applied, true);
      assert.equal(applyPr.json.prUrl, 'https://github.com/acme/agent-delegate/pull/109');
      const ghLog = JSON.parse(fs.readFileSync(ghLogPath, 'utf8'));
      assert.ok(ghLog.argv.includes(`delegate/ch-${chBe.id}`));

      // Apply chBe via squash -> updates main branch
      const applySquash = await d.api('POST', `/api/workspaces/${ws.id}/apply`, {
        mode: 'squash',
        channelId: chBe.id,
        commitMessage: 'feat: squash BE changes',
        cleanupWorktrees: true,
      });
      assert.equal(applySquash.status, 200, applySquash.text);
      assert.equal(applySquash.json.applied, true);
      assert.equal(applySquash.json.mode, 'squash');
      assert.equal(repo.exists('src/be.ts'), true);
      assert.equal(repo.readFile('src/multi.txt').includes('HUNK0_EDIT'), true);

      // Apply chFe via merge_commit -> updates main branch
      const applyMerge = await d.api('POST', `/api/workspaces/${ws.id}/apply`, {
        mode: 'merge_commit',
        channelId: chFe.id,
        commitMessage: 'feat: merge FE changes',
        cleanupWorktrees: true,
      });
      assert.equal(applyMerge.status, 200, applyMerge.text);
      assert.equal(applyMerge.json.applied, true);
      assert.equal(applyMerge.json.mode, 'merge_commit');
      assert.equal(repo.exists('src/fe.ts'), true);
    } finally {
      await d.dispose();
      fs.rmSync(auxDir, { recursive: true, force: true });
    }
  });

  it('3. enforces 15-slot LRU eviction into refs/delegate/snapshots/* with running/pinned protection, snapshot restore, and ?snapshotId= diff inspection', async () => {
    const d = await startWave2Daemon({ label: 'm3-lru', seedAuth: true });

    try {
      const repo = d.createGitRepo({ label: 'm3-lru-repo' });
      const ws = (
        await d.api('POST', '/api/workspaces', {
          name: 'M3 15-Slot LRU WS',
          repoPath: repo.repoDir,
        })
      ).json.workspace;

      const agPlanner = (
        await d.api('POST', '/api/roster-agents', {
          displayName: 'LRU Planner',
          adapterId: 'claude-code',
          canDelegate: true,
        })
      ).json.agent;
      const agSpec = (
        await d.api('POST', '/api/roster-agents', {
          displayName: 'LRU Worker',
          monogram: 'LW',
          adapterId: 'claude-code',
          canDelegate: false,
        })
      ).json.agent;

      // Slot 0: Pinned direct channel worktree (protectedReason: 'pinned')
      const chPinned = (
        await d.api('POST', `/api/workspaces/${ws.id}/channels`, {
          type: 'planner',
          title: '# Pinned Slot 0',
          plannerAgentId: null,
          defaultRoleId: agSpec.id,
          isolationMode: 'worktree',
        })
      ).json.channel;
      const pinRes = await d.api('PATCH', `/api/channels/${chPinned.id}`, { pinned: true });
      assert.equal(pinRes.status, 200);
      await d.api('POST', `/api/channels/${chPinned.id}/messages`, {
        content: '[scenario:worktree-edit] [edit:pinned_slot.txt] Pinned worktree',
      });
      await waitForChannelRunCount(d, chPinned.id, 1);

      // Slot 1: Oldest unprotected direct channel worktree (expected LRU eviction victim)
      const chVictim = (
        await d.api('POST', `/api/workspaces/${ws.id}/channels`, {
          type: 'planner',
          title: '# Victim Slot 1',
          plannerAgentId: null,
          defaultRoleId: agSpec.id,
          isolationMode: 'worktree',
        })
      ).json.channel;
      await d.api('POST', `/api/channels/${chVictim.id}/messages`, {
        content: '[scenario:worktree-edit] [edit:victim_slot.txt] Victim worktree',
      });
      await waitForChannelRunCount(d, chVictim.id, 1);

      // Slots 2 & 3: Active running plan (integration + 1 subtask worktree, protectedReason: 'running')
      d.setScenario({
        'claude-code': {
          scenario: 'planner-mcp',
          proposePlan: {
            title: 'Protected Running Plan',
            summary: 'Keep integration and subtask worktrees protected while LRU evicts',
            subtasks: [
              {
                id: 'st_lru_hold',
                title: 'Hold subtask running',
                prompt: '[scenario:hang] Hold running worktree',
                assigneeRosterId: agSpec.id,
                allowPaths: ['src/index.ts'],
              },
            ],
          },
        },
      });
      const plannerCh = (
        await d.api('POST', `/api/workspaces/${ws.id}/channels`, {
          type: 'planner',
          title: '# Running Plan Channel',
          plannerAgentId: agPlanner.id,
        })
      ).json.channel;
      await d.api('POST', `/api/channels/${plannerCh.id}/messages`, {
        content: 'Propose protected running plan',
      });
      const runningPlan = await d.waitUntil(
        async () => {
          const res = await d.api('GET', `/api/workspaces/${ws.id}/plans`);
          return res.json.plans.find((p) => p.status === 'awaiting_approval') ?? null;
        },
        { timeoutMs: 20_000, message: 'runningPlan awaiting_approval' },
      );
      const approveRes = await d.api('POST', `/api/plans/${runningPlan.id}/approve`, {
        baselineMode: 'clean_head',
      });
      assert.equal(approveRes.status, 200);
      await d.waitUntil(
        async () => {
          const res = await d.api('GET', `/api/plans/${runningPlan.id}`);
          return res.json.subtasks.some((s) => s.status === 'running') ? res.json : null;
        },
        { timeoutMs: 20_000, message: 'st_lru_hold running' },
      );

      // Slots 4..15 (12 more direct channel worktrees -> total 16 created, 15 max slots -> chVictim evicted!)
      d.setScenario({});
      for (let i = 4; i <= 15; i += 1) {
        const chExtra = (
          await d.api('POST', `/api/workspaces/${ws.id}/channels`, {
            type: 'planner',
            title: `# Extra Slot ${i}`,
            plannerAgentId: null,
            defaultRoleId: agSpec.id,
            isolationMode: 'worktree',
          })
        ).json.channel;
        await d.api('POST', `/api/channels/${chExtra.id}/messages`, {
          content: `[scenario:worktree-edit] [edit:extra_${i}.txt] Slot ${i}`,
        });
        await waitForChannelRunCount(d, chExtra.id, 1);
      }

      const wtListRes = await d.api('GET', `/api/workspaces/${ws.id}/worktrees`);
      assert.equal(wtListRes.status, 200);
      assert.equal(wtListRes.json.maxSlots, 15);
      assert.equal(wtListRes.json.activeCount, 15);

      const pinnedSnap = wtListRes.json.snapshots.find((s) => s.channelId === chPinned.id);
      const runningPlanSnap = wtListRes.json.snapshots.find((s) => s.planId === runningPlan.id);
      const victimSnap = wtListRes.json.snapshots.find((s) => s.channelId === chVictim.id);

      assert.ok(pinnedSnap && pinnedSnap.state === 'active');
      assert.equal(pinnedSnap.protected, true);
      assert.equal(pinnedSnap.protectedReason, 'pinned');

      assert.ok(runningPlanSnap && runningPlanSnap.state === 'active');
      assert.equal(runningPlanSnap.protected, true);
      assert.equal(runningPlanSnap.protectedReason, 'running');

      assert.ok(victimSnap, 'Expected victim snapshot record');
      assert.equal(victimSnap.state, 'pruned');
      assert.ok(victimSnap.snapshotRef?.startsWith('refs/delegate/snapshots/'));
      assert.equal(fs.existsSync(victimSnap.worktreePath), false);

      // Inspect archived snapshot directly via ?snapshotId=
      const archivedDiff = await d.api(
        'GET',
        `/api/workspaces/${ws.id}/diff?scope=working_tree&snapshotId=${encodeURIComponent(victimSnap.id)}`,
      );
      assert.equal(archivedDiff.status, 200);
      assert.equal(archivedDiff.json.snapshotId, victimSnap.id);
      assert.ok(archivedDiff.json.files.some((f) => f.filePath === 'victim_slot.txt'));

      // Restore archived snapshot back onto disk -> Detached HEAD + victim_slot.txt + activeCount remains 15
      const restoreRes = await d.api(
        'POST',
        `/api/workspaces/${ws.id}/worktrees/${encodeURIComponent(victimSnap.id)}/restore`,
        {},
      );
      assert.equal(restoreRes.status, 200, restoreRes.text);
      assert.equal(restoreRes.json.snapshot.state, 'active');
      assert.equal(restoreRes.json.activeCount, 15);
      assert.equal(fs.existsSync(path.join(restoreRes.json.worktreePath, 'victim_slot.txt')), true);
      assert.equal(
        gitCheckedInDir(restoreRes.json.worktreePath, ['rev-parse', '--abbrev-ref', 'HEAD']).trim(),
        'HEAD',
      );

      // Inspect restored worktree via ?snapshotId=
      const restoredDiff = await d.api(
        'GET',
        `/api/workspaces/${ws.id}/diff?scope=working_tree&snapshotId=${encodeURIComponent(victimSnap.id)}`,
      );
      assert.equal(restoredDiff.status, 200);
      assert.equal(
        restoredDiff.json.targetPath,
        fs.realpathSync.native(restoreRes.json.worktreePath),
      );
      assert.ok(restoredDiff.json.files.some((f) => f.filePath === 'victim_slot.txt'));

      // Cancel running plan cleanly before daemon disposal
      const cancelRes = await d.api('POST', `/api/plans/${runningPlan.id}/cancel`, {
        cleanupWorktrees: true,
      });
      assert.equal(cancelRes.status, 200);
    } finally {
      await d.dispose();
    }
  });

  it('4. verifies non-Git folder workspace (folder-snapshots isolation, working_tree vs all_plan separation, file/hunk Revert & Undo, archive_folder) and silent-git-init upgrade', async () => {
    const auxDir = fs.mkdtempSync(path.join(os.tmpdir(), 'ad-w2-m3-t4-'));
    const d = await startWave2Daemon({ label: 'm3-folder-gitinit', seedAuth: true });

    try {
      const folderDir = path.join(auxDir, 'office-docs');
      fs.mkdirSync(folderDir, { recursive: true });
      const docLines = Array.from({ length: 30 }, (_, i) => `doc line ${i + 1}`);
      fs.writeFileSync(path.join(folderDir, 'spec.md'), `${docLines.join('\n')}\n`, 'utf8');

      // Import non-Git folder workspace -> captures initial baseline in <stateDir>/folder-snapshots/
      const ws = (
        await d.api('POST', '/api/workspaces', {
          name: 'M3 Folder Workspace',
          kind: 'folder',
          repoPath: folderDir,
        })
      ).json.workspace;
      assert.equal(ws.kind, 'folder');

      // Zero .git or .delegate pollution inside target folder
      assert.equal(fs.existsSync(path.join(folderDir, '.git')), false);
      assert.equal(fs.existsSync(path.join(folderDir, '.delegate')), false);
      const folderSnapsDir = path.join(d.stateDir, 'folder-snapshots');
      assert.equal(fs.existsSync(folderSnapsDir), true);
      assert.ok(fs.readdirSync(folderSnapsDir).length >= 1);

      const agDoc = (
        await d.api('POST', '/api/roster-agents', {
          displayName: 'Doc Editor',
          monogram: 'DE',
          adapterId: 'claude-code',
          canDelegate: false,
        })
      ).json.agent;

      const chDoc = (
        await d.api('POST', `/api/workspaces/${ws.id}/channels`, {
          type: 'planner',
          title: '# Doc Thread',
          plannerAgentId: null,
          defaultRoleId: agDoc.id,
        })
      ).json.channel;

      // Pre-turn manual draft edit (only visible in working_tree, NOT all_plan)
      fs.writeFileSync(path.join(folderDir, 'manual-draft.txt'), 'pre-turn manual draft\n', 'utf8');

      // Turn 1 creates turn1-doc.txt
      await d.api('POST', `/api/channels/${chDoc.id}/messages`, {
        content: '[scenario:worktree-edit] [edit:turn1-doc.txt] Create turn1 doc',
      });
      await waitForChannelRunCount(d, chDoc.id, 1);

      // Edit spec.md with two separated hunks after Turn 1
      const editedDoc = [...docLines];
      editedDoc[1] = 'doc line 2 HUNK_A';
      editedDoc[27] = 'doc line 28 HUNK_B';
      fs.writeFileSync(path.join(folderDir, 'spec.md'), `${editedDoc.join('\n')}\n`, 'utf8');

      // Verify working_tree vs all_plan separation
      const wtDiff = await d.api('GET', `/api/workspaces/${ws.id}/diff?scope=working_tree`);
      assert.equal(wtDiff.status, 200);
      assert.ok(wtDiff.json.files.some((f) => f.filePath === 'manual-draft.txt'));
      assert.ok(wtDiff.json.files.some((f) => f.filePath === 'turn1-doc.txt'));
      assert.ok(wtDiff.json.files.some((f) => f.filePath === 'spec.md'));

      const allPlanDiff = await d.api('GET', `/api/workspaces/${ws.id}/diff?scope=all_plan`);
      assert.equal(allPlanDiff.status, 200);
      assert.equal(
        allPlanDiff.json.files.some((f) => f.filePath === 'manual-draft.txt'),
        false,
        'all_plan must exclude pre-turn draft already present before first turn snapshot',
      );
      assert.ok(allPlanDiff.json.files.some((f) => f.filePath === 'turn1-doc.txt'));
      assert.ok(allPlanDiff.json.files.some((f) => f.filePath === 'spec.md'));

      // Hunk-level Revert + Undo on spec.md in folder mode
      const specEntry = wtDiff.json.files.find((f) => f.filePath === 'spec.md');
      assert.ok(specEntry && specEntry.hunks.length === 2);
      const specHunk0 = specEntry.hunks[0].hunkKey;

      const revSpecHunk = await d.api('POST', `/api/workspaces/${ws.id}/diff/revert`, {
        diffScope: 'working_tree',
        filePath: 'spec.md',
        hunkKey: specHunk0,
      });
      assert.equal(revSpecHunk.status, 200);
      const specAfterHunkRev = fs.readFileSync(path.join(folderDir, 'spec.md'), 'utf8');
      assert.equal(specAfterHunkRev.includes('HUNK_A'), false);
      assert.equal(specAfterHunkRev.includes('HUNK_B'), true);

      const undoSpecHunk = await d.api('POST', `/api/workspaces/${ws.id}/diff/undo`, {
        diffScope: 'working_tree',
        filePath: 'spec.md',
        hunkKey: specHunk0,
      });
      assert.equal(undoSpecHunk.status, 200);
      assert.equal(
        fs.readFileSync(path.join(folderDir, 'spec.md'), 'utf8').includes('HUNK_A'),
        true,
      );

      // File-level Revert + Undo on turn1-doc.txt
      const revDocFile = await d.api('POST', `/api/workspaces/${ws.id}/diff/revert`, {
        diffScope: 'working_tree',
        filePath: 'turn1-doc.txt',
      });
      assert.equal(revDocFile.status, 200);
      assert.equal(fs.existsSync(path.join(folderDir, 'turn1-doc.txt')), false);

      const undoDocFile = await d.api('POST', `/api/workspaces/${ws.id}/diff/undo`, {
        diffScope: 'working_tree',
        filePath: 'turn1-doc.txt',
      });
      assert.equal(undoDocFile.status, 200);
      assert.equal(fs.existsSync(path.join(folderDir, 'turn1-doc.txt')), true);

      // archive_folder advances confirmed baseline cleanly
      const archiveRes = await d.api('POST', `/api/workspaces/${ws.id}/apply`, {
        mode: 'archive_folder',
      });
      assert.equal(archiveRes.status, 200);
      assert.equal(archiveRes.json.applied, true);
      assert.equal(archiveRes.json.mode, 'archive_folder');

      const cleanDiff = await d.api('GET', `/api/workspaces/${ws.id}/diff?scope=working_tree`);
      assert.equal(cleanDiff.status, 200);
      assert.equal(cleanDiff.json.files.length, 0);

      // Still zero .git pollution before silent-git-init
      assert.equal(fs.existsSync(path.join(folderDir, '.git')), false);

      // silent-git-init upgrades folder -> kind: 'git'
      const gitInitRes = await d.api('POST', `/api/workspaces/${ws.id}/git-init`, {
        defaultBranch: 'main',
        initialCommitMessage: 'chore: silent-git-init in Wave2 E2E',
      });
      assert.equal(gitInitRes.status, 200, gitInitRes.text);
      assert.equal(gitInitRes.json.workspace.kind, 'git');
      assert.equal(gitInitRes.json.workspace.defaultBranch, 'main');
      assert.ok(gitInitRes.json.initialCommit.length >= 7);
      assert.equal(fs.existsSync(path.join(folderDir, '.git')), true);
      assert.equal(fs.existsSync(path.join(folderDir, 'spec.md')), true);
      assert.equal(fs.existsSync(path.join(folderDir, 'turn1-doc.txt')), true);

      // Re-invoking silent-git-init -> 409 ALREADY_GIT_REPO
      const repeatGitInit = await d.api('POST', `/api/workspaces/${ws.id}/git-init`, {});
      assert.equal(repeatGitInit.status, 409);
      assert.equal(repeatGitInit.json.code, 'ALREADY_GIT_REPO');

      // Upgraded workspace supports Git worktree turn cleanly
      const chAfterUpgrade = (
        await d.api('POST', `/api/workspaces/${ws.id}/channels`, {
          type: 'planner',
          title: '# Post-Upgrade Worktree',
          plannerAgentId: null,
          defaultRoleId: agDoc.id,
          isolationMode: 'worktree',
        })
      ).json.channel;
      await d.api('POST', `/api/channels/${chAfterUpgrade.id}/messages`, {
        content: '[scenario:worktree-edit] [edit:post-init.txt] Worktree edit after git-init',
      });
      await waitForChannelRunCount(d, chAfterUpgrade.id, 1);

      const postInitDiff = await d.api(
        'GET',
        `/api/workspaces/${ws.id}/diff?scope=last_turn&channelId=${encodeURIComponent(chAfterUpgrade.id)}`,
      );
      assert.equal(postInitDiff.status, 200);
      assert.ok(postInitDiff.json.files.some((f) => f.filePath === 'post-init.txt'));
    } finally {
      await d.dispose();
      fs.rmSync(auxDir, { recursive: true, force: true });
    }
  });
});
