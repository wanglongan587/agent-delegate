import fs from 'node:fs';
import path from 'node:path';
import type { PromoteTournamentRequest, TournamentCandidate } from '@agent-delegate/contracts';
import { assertPathContained } from '../../config/index.js';
import { evaluateHighRiskDiffFuse } from '../../domain/plans/high-risk-diff-fuse.js';
import { DaemonServiceError } from '../../ports/service-errors.js';
import { WorktreeManagerError, type WorktreeManagerErrorCode } from '../../ports/workspace-vcs.js';
import type * as W from '../../ports/worktree.js';
import { inspectPlanRefHighRiskInputImpl } from './diff-inspector.js';
import * as P from './worktree-git-parsers.js';
import { createWorktreeRuntimeContext } from './worktree-git-runner.js';
import * as GC from './worktree-snapshot-gc.js';
import { FALLBACK_GIT_IDENTITY_ARGS, type WorktreeManagerOptions } from './worktree-types.js';

const vid = P.validateSafeEntityId;
function wtErr(code: WorktreeManagerErrorCode, msg: string, d: Record<string, unknown>): never {
  throw new WorktreeManagerError(409, code, msg, d);
}

export class PrototypeTournamentWorktreeAdapter implements W.PrototypeTournamentWorktreePort {
  private readonly ctx;
  constructor(opts: WorktreeManagerOptions) {
    this.ctx = createWorktreeRuntimeContext(opts);
  }
  private git = (cwd: string, ...a: string[]) => this.ctx.execGitOrThrow(cwd, a);
  private run = (cwd: string, ...a: string[]) => this.ctx.execGit(cwd, a);
  private fuse = async (gitCwd: string, fromRef: string, toRef: string) =>
    evaluateHighRiskDiffFuse(
      await inspectPlanRefHighRiskInputImpl(this.ctx, { gitCwd, fromRef, toRef }),
    );
  private rootDir(tid: string) {
    const dir = path.join(this.ctx.statePaths.worktreesDir, 'tournaments', tid);
    assertPathContained(this.ctx.statePaths.worktreesDir, dir);
    return dir;
  }

  async prepareCandidateWorktrees(
    tidRaw: string,
    repoPath: string,
    cids: readonly string[],
    targetBranch?: string,
    include?: readonly string[],
  ) {
    const tid = vid(tidRaw, 'tournamentId'),
      s = await this.ctx.inspectRepoState(repoPath, targetBranch),
      root = this.rootDir(tid),
      slots: W.TournamentWorktreeSlot[] = [];
    fs.mkdirSync(root, { recursive: true });
    try {
      for (const raw of cids) {
        const cid = vid(raw, 'candidateId'),
          wt = path.join(root, cid),
          branchName = P.validateGitBranchName(`tournament/${tid}/${cid}`, 'b', 'INVALID_PATH');
        assertPathContained(root, wt);
        await this.git(s.gitTopLevel, 'worktree', 'add', '--detach', wt, s.baseCommit);
        GC.syncWorktreeIncludesSync(s.gitTopLevel, wt, include);
        slots.push({ candidateId: cid, worktreePath: wt, branchName, baseCommit: s.baseCommit });
      }
      return slots;
    } catch (e) {
      await this.cleanupTournamentWorktrees(tid, s.gitTopLevel, slots).catch(() => {});
      throw e;
    }
  }

  async evaluateCandidate(
    tidRaw: string,
    slot: W.TournamentWorktreeSlot,
    command?: string | null,
    timeoutMs?: number,
    signal?: AbortSignal,
  ) {
    vid(tidRaw, 'tournamentId');
    const cid = vid(slot.candidateId, 'candidateId'),
      wt = slot.worktreePath;
    if ((await this.git(wt, 'status', '--porcelain=v1', '-z', '-uall')).length > 0) {
      await this.git(wt, 'add', '-A');
      if (!(await this.run(wt, 'diff', '--cached', '--quiet')).ok)
        await this.git(
          wt,
          ...FALLBACK_GIT_IDENTITY_ARGS,
          'commit',
          '--no-verify',
          '-m',
          `chore(trn): ${cid}`,
        );
    }
    const headCommit = (await this.git(wt, 'rev-parse', '--verify', 'HEAD')).trim(),
      st = P.parseDiffNumstatZ(
        await this.git(wt, 'diff', '--numstat', '-z', slot.baseCommit, headCommit),
      );
    let additions = 0,
      deletions = 0;
    const sum = [...st].map(
      ([fp, c]) => (
        (additions += c.additions),
        (deletions += c.deletions),
        `${fp} (+${c.additions} -${c.deletions})`
      ),
    );
    const raw = await this.git(wt, 'diff', '--no-color', slot.baseCommit, headCommit),
      fuse = await this.fuse(wt, slot.baseCommit, headCommit),
      envOverrides = { ...this.ctx.getWorktreeSlotEnv(wt).env, NODE_TEST_CONTEXT: undefined },
      hits = fuse.hits.map((h) => `${h.category}:${h.filePath}`).join(', '),
      ms = timeoutMs ?? this.ctx.hookTimeoutMs;
    const v = fuse.triggered
      ? { exitCode: -2, outputTail: `[HIGH_RISK_DIFF_FUSE] Blocked (${hits}).` }
      : command?.trim()
        ? await this.ctx.runShellCommandCapture({
            command,
            cwd: wt,
            timeoutMs: ms,
            envOverrides,
            signal,
          })
        : null;
    return {
      headCommit,
      additions,
      deletions,
      netLines: additions - deletions,
      filesChanged: st.size,
      diffSummary: sum.join('\n'),
      unifiedDiff: raw ? P.truncateUtf8ToMaxBytes(raw, 64 * 1024).text : null,
      highRiskFuseTriggered: fuse.triggered,
      verifyExitCode: v?.exitCode ?? null,
      verifyOutputTail: v?.outputTail ?? null,
    };
  }

  async promoteCandidateToTarget(
    tidRaw: string,
    win: Pick<TournamentCandidate, 'candidateId' | 'baseCommit' | 'headCommit'>,
    repoPath: string,
    baseRef: string,
    targetBranch?: string,
    opts?: Omit<PromoteTournamentRequest, 'candidateId'>,
  ) {
    const tid = vid(tidRaw, 'tournamentId'),
      cid = vid(win.candidateId, 'candidateId'),
      head = win.headCommit!,
      rs = await this.ctx.inspectRepoState(repoPath, targetBranch),
      top = rs.gitTopLevel,
      fuse = await this.fuse(top, win.baseCommit ?? baseRef, head);
    const fErr = { details: { highRiskFuse: fuse } },
      ack = opts?.highRiskFuseAck && opts.highRiskFuseFingerprint === fuse.fingerprint;
    if (fuse.triggered && !ack)
      throw new DaemonServiceError(409, 'HIGH_RISK_DIFF_FUSE', 'Fuse triggered.', fErr);
    if (rs.changedFiles.length > 0)
      wtErr('DIRTY_WORKING_TREE', 'Working tree dirty.', { changedFiles: rs.changedFiles });
    const sym = await this.run(top, 'symbolic-ref', '--short', 'HEAD');
    if (!sym.ok || sym.stdout.trim() !== rs.targetBranch)
      await this.git(top, 'checkout', rs.targetBranch);
    const msg = opts?.commitMessage ?? `merge(tournament): promote ${cid} from ${tid}`;
    const mArgs = [
      ...FALLBACK_GIT_IDENTITY_ARGS,
      'merge',
      '--no-ff',
      '--no-verify',
      head,
      '-m',
      msg,
    ];
    if (!(await this.run(top, ...mArgs)).ok) {
      const conflictFiles = await this.ctx.collectConflictFiles(top);
      await this.run(top, 'merge', '--abort');
      wtErr('MERGE_CONFLICT', `Conflict promoting "${cid}".`, { conflictFiles });
    }
    return {
      mergedCommit: (await this.git(top, 'rev-parse', '--verify', 'HEAD')).trim(),
      targetBranch: rs.targetBranch,
    };
  }

  async cleanupTournamentWorktrees(
    tidRaw: string,
    repoPath: string,
    cands: ReadonlyArray<Pick<TournamentCandidate, 'candidateId' | 'worktreePath' | 'branchName'>>,
  ) {
    const tid = vid(tidRaw, 'tournamentId'),
      root = this.rootDir(tid),
      cleaned: string[] = [];
    for (const c of cands) {
      const cid = vid(c.candidateId, 'candidateId'),
        wt = c.worktreePath ?? path.join(root, cid),
        br = c.branchName ?? `tournament/${tid}/${cid}`;
      try {
        if (await GC.removeWorktreeAndBranchBestEffort(this.ctx, repoPath, wt, br))
          cleaned.push(path.resolve(wt));
      } catch {}
    }
    fs.rmSync(root, { recursive: true, force: true });
    await this.run(repoPath, 'worktree', 'prune').catch(() => {});
    return cleaned;
  }
}
