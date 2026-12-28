#!/usr/bin/env node
// Worktree helper for agent-delegate:
// - Creates isolated development worktrees from the latest <baseRemote>/main.
// - Aligns read-only mainline views (fast-forwarding clean main clone or maintaining _readonly-main).
// - Creates/updates temporary detached review worktrees for PRs, branches, tags, and commits.
// - Safely removes merged dev worktrees (merge, rebase/cherry-pick, squash, optional gh PR check)
//   and clean managed detached read-only/review worktrees.
import { spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { existsSync, lstatSync, mkdirSync, realpathSync, rmSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

export const TYPES = ['feat', 'fix', 'refactor', 'perf', 'docs', 'test', 'chore', 'build', 'ci'];
export const WORKTREES_DIRNAME = 'ad-worktrees';
export const READONLY_DIRNAME = '_readonly-main';

const BRANCH_RE = new RegExp(`^(${TYPES.join('|')})/([a-z][a-z0-9]*(?:-[a-z0-9]+)*)$`);
const REVIEW_DIR_RE = /^review-[a-z0-9][a-z0-9._-]*$/;
const CLEAN_REVIEW_SLUG_RE = /^[a-z0-9][a-z0-9._-]*$/;
const HEX_SHA_RE = /^[0-9a-f]{7,40}$/i;
const FULL_SHA_RE = /^[0-9a-f]{40}$/i;
const GITHUB_PR_URL_RE =
  /^https?:\/\/github\.com\/([^/\s]+)\/([^/\s]+)\/pull\/([1-9]\d*)(?:\/[^?#\s]*)?(?:\?[^#\s]*)?(?:#\S*)?$/i;
const IN_PROGRESS_GIT_MARKERS = [
  'MERGE_HEAD',
  'REBASE_HEAD',
  'CHERRY_PICK_HEAD',
  'REVERT_HEAD',
  'BISECT_LOG',
  'rebase-merge',
  'rebase-apply',
];

export const usage = `用法：
  pnpm worktree <type>/<slug>                      基于最新 <remote>/main 新建开发 worktree 与分支（默认安装依赖）
  pnpm worktree --readonly [--install]             对齐最新 <remote>/main 只读目录（主目录为干净可快进 main 则直接快进，否则维护 ${READONLY_DIRNAME}）
  pnpm worktree --review <target> [--install]      创建或更新临时只读审查 worktree（支持 PR#/URL、远端/本地分支、tag、commit）
  pnpm worktree --remove <type>/<slug|dir-name>    安全删除已合并的开发 worktree 或干净的受管只读/审查 worktree
  pnpm worktree --list                             列出当前仓库的所有 worktree 及角色分类

type：${TYPES.join('|')}
slug：小写英文/数字，用 - 连接（例如 feat/worktree-flow）
remote 优先级：upstream（存在时）> origin
受管目录位置：<仓库上级目录>/${WORKTREES_DIRNAME}/`;

export class UsageError extends Error {}

export function parseBranch(value) {
  const match = BRANCH_RE.exec(value ?? '');
  if (!match) return null;
  return {
    branch: match[0],
    type: match[1],
    slug: match[2],
    dirName: `${match[1]}-${match[2]}`,
  };
}

export function isManagedReviewDirName(value) {
  return (
    typeof value === 'string' &&
    REVIEW_DIR_RE.test(value) &&
    !value.includes('..') &&
    !value.endsWith('.')
  );
}

export function parseGitHubRepoSlug(remoteUrl) {
  if (!remoteUrl) return null;
  const trimmed = remoteUrl.trim();
  const httpsMatch =
    /^https?:\/\/(?:[^/@\s]+@)?github\.com\/([^/\s]+)\/([^/\s]+?)(?:\.git)?\/?$/i.exec(trimmed);
  if (httpsMatch) return `${httpsMatch[1]}/${httpsMatch[2]}`;
  const scpMatch = /^git@github\.com:([^/\s]+)\/([^/\s]+?)(?:\.git)?$/i.exec(trimmed);
  if (scpMatch) return `${scpMatch[1]}/${scpMatch[2]}`;
  const sshMatch =
    /^ssh:\/\/(?:[^/@\s]+@)?github\.com(?::\d+)?\/([^/\s]+)\/([^/\s]+?)(?:\.git)?\/?$/i.exec(
      trimmed,
    );
  if (sshMatch) return `${sshMatch[1]}/${sshMatch[2]}`;
  return null;
}

export function parsePrTarget(value) {
  if (!value) return null;
  const hashMatch = /^#([1-9]\d*)$/.exec(value);
  if (hashMatch) return { number: Number(hashMatch[1]), repoSlug: null };
  const prefixMatch = /^pr[/:]([1-9]\d*)$/i.exec(value);
  if (prefixMatch) return { number: Number(prefixMatch[1]), repoSlug: null };
  const urlMatch = GITHUB_PR_URL_RE.exec(value);
  if (urlMatch) {
    return {
      number: Number(urlMatch[3]),
      repoSlug: `${urlMatch[1]}/${urlMatch[2]}`,
    };
  }
  return null;
}

export function makeReviewDirName(raw) {
  const input = String(raw ?? '');
  const candidate = input.replaceAll('/', '-');
  if (
    CLEAN_REVIEW_SLUG_RE.test(candidate) &&
    !candidate.includes('..') &&
    !candidate.endsWith('.') &&
    !candidate.endsWith('-') &&
    candidate.length <= 48
  ) {
    return `review-${candidate}`;
  }
  const hash = createHash('sha256').update(input).digest('hex').slice(0, 8);
  const sanitized = input
    .toLowerCase()
    .replace(/[^a-z0-9._-]+/g, '-')
    .replace(/\.{2,}/g, '-')
    .replace(/-+/g, '-')
    .replace(/^[._-]+|[.-]+$/g, '')
    .slice(0, 39)
    .replace(/[.-]+$/g, '');
  const base = sanitized || 'ref';
  return `review-${base}-${hash}`;
}

export function realPath(target) {
  try {
    return realpathSync.native(target);
  } catch {
    const abs = path.resolve(target);
    const parent = path.dirname(abs);
    if (parent !== abs) {
      try {
        return path.join(realpathSync.native(parent), path.basename(abs));
      } catch {
        // fall through to path.resolve
      }
    }
    return abs;
  }
}

function samePath(a, b) {
  const left = realPath(a);
  const right = realPath(b);
  return process.platform === 'win32' ? left.toLowerCase() === right.toLowerCase() : left === right;
}

function isSymlinkPath(target) {
  try {
    return lstatSync(target).isSymbolicLink();
  } catch {
    return false;
  }
}

export function isUnderManagedDir(worktreesRoot, targetPath) {
  if (isSymlinkPath(targetPath)) return false;
  const rootReal = realPath(worktreesRoot);
  const targetReal = realPath(targetPath);
  const rel = path.relative(rootReal, targetReal);
  if (!rel || rel === '.' || rel.startsWith('..') || path.isAbsolute(rel)) return false;
  return rel.split(path.sep).length === 1;
}

function isPathInside(childPath, parentPath) {
  const childReal = realPath(childPath);
  const parentReal = realPath(parentPath);
  const rel = path.relative(parentReal, childReal);
  return rel === '' || (!rel.startsWith('..') && !path.isAbsolute(rel));
}

function shown(target) {
  return target.split(path.sep).join('/');
}

function runGit(args, cwd, { allowFailure = false, env } = {}) {
  const result = spawnSync('git', args, {
    cwd,
    encoding: 'utf8',
    stdio: ['ignore', 'pipe', 'pipe'],
    ...(env ? { env } : {}),
  });
  if (result.error) throw new Error(`无法执行 git：${result.error.message}`);
  if (result.status !== 0 && !allowFailure) {
    const detail = `${result.stderr ?? ''}${result.stdout ?? ''}`.trim();
    throw new Error(`git ${args.join(' ')} 失败${detail ? `：${detail}` : ''}`);
  }
  return result;
}

function quoteCmdToken(token) {
  return `"${String(token).replaceAll('"', '""')}"`;
}

function spawnExternal(bin, args, { cwd, stdio = 'inherit', encoding, timeout } = {}) {
  if (process.platform === 'win32' && /\.(cmd|bat)$/i.test(bin)) {
    const cmdLine = `"${[quoteCmdToken(bin), ...args.map(quoteCmdToken)].join(' ')}"`;
    return spawnSync(process.env.ComSpec || 'cmd.exe', ['/d', '/s', '/c', cmdLine], {
      cwd,
      stdio,
      encoding,
      timeout,
      windowsVerbatimArguments: true,
    });
  }
  return spawnSync(bin, args, { cwd, stdio, encoding, timeout });
}

function runPnpmInstall(target, contextLabel = 'worktree') {
  const hasInstallInputs =
    existsSync(path.join(target, 'package.json')) &&
    existsSync(path.join(target, 'pnpm-lock.yaml'));
  if (!hasInstallInputs) return false;
  const installArgs = ['install', '--frozen-lockfile'];
  const override = process.env.AGENT_DELEGATE_PNPM_BIN;
  const install = override
    ? spawnExternal(override, installArgs, { cwd: target, stdio: 'inherit' })
    : process.platform === 'win32'
      ? spawnSync(
          process.env.ComSpec || 'cmd.exe',
          ['/d', '/s', '/c', 'pnpm install --frozen-lockfile'],
          {
            cwd: target,
            stdio: 'inherit',
          },
        )
      : spawnSync('pnpm', installArgs, { cwd: target, stdio: 'inherit' });
  if (install.error) {
    throw new Error(
      `${contextLabel}已就绪于 ${shown(target)}，但无法执行 pnpm install：${install.error.message}`,
    );
  }
  if (install.status !== 0) {
    throw new Error(
      `${contextLabel}已就绪于 ${shown(target)}，但 pnpm install 失败（exit ${install.status}）；修复后可在该目录重跑 pnpm install --frozen-lockfile，或清理后重试`,
    );
  }
  return true;
}

function listRemotes(mainRoot) {
  const output = runGit(['remote'], mainRoot).stdout;
  return output
    .split(/\r?\n/)
    .map((line) => line.trim())
    .filter(Boolean);
}

function resolveBaseRemote(mainRoot) {
  const remotes = listRemotes(mainRoot);
  if (remotes.includes('upstream')) return { baseRemote: 'upstream', remotes };
  if (remotes.includes('origin')) return { baseRemote: 'origin', remotes };
  throw new Error('找不到可用的基线 remote（需要配置 upstream 或 origin）');
}

function getRemoteUrl(mainRoot, remote) {
  const res = runGit(['remote', 'get-url', remote], mainRoot, { allowFailure: true });
  return res.status === 0 ? res.stdout.trim() : null;
}

function listWorktrees(mainRoot) {
  const output = runGit(['worktree', 'list', '--porcelain'], mainRoot).stdout;
  return output
    .split(/\r?\n\r?\n+/)
    .filter((block) => block.trim())
    .map((block) => {
      const lines = block.split(/\r?\n/);
      const worktreePath =
        lines.find((line) => line.startsWith('worktree '))?.slice('worktree '.length) ?? '';
      const head = lines.find((line) => line.startsWith('HEAD '))?.slice('HEAD '.length) ?? null;
      const branch =
        lines.find((line) => line.startsWith('branch '))?.slice('branch '.length) ?? null;
      const detached = lines.includes('detached');
      const bare = lines.includes('bare');
      const prunable = lines.some((line) => line.startsWith('prunable'));
      return {
        path: path.resolve(worktreePath),
        head,
        branch,
        detached,
        bare,
        prunable,
      };
    });
}

// The script may run from the main clone or from a linked worktree; git always reports
// the main worktree first in `git worktree list --porcelain`.
function locate() {
  const scriptRepo = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
  const worktrees = listWorktrees(scriptRepo);
  const mainRoot = worktrees[0]?.path;
  if (!mainRoot) throw new Error('无法定位 git 主仓库');
  return {
    mainRoot,
    worktreesRoot: path.join(path.dirname(mainRoot), WORKTREES_DIRNAME),
  };
}

function isInsideDevLinkedWorktree(cwd, mainRoot, worktreesRoot) {
  const top = runGit(['rev-parse', '--show-toplevel'], cwd, { allowFailure: true });
  if (top.status !== 0) return false;
  const root = top.stdout.trim();
  const gitDir = runGit(['rev-parse', '--absolute-git-dir'], root).stdout.trim();
  const commonDirRaw = runGit(['rev-parse', '--git-common-dir'], root).stdout.trim();
  const commonDir = path.resolve(root, commonDirRaw);
  if (samePath(gitDir, commonDir)) return false;

  // Only guard linked worktrees belonging to THIS repository.
  const mainCommonRaw = runGit(['rev-parse', '--git-common-dir'], mainRoot).stdout.trim();
  const mainCommonDir = path.resolve(mainRoot, mainCommonRaw);
  if (!samePath(commonDir, mainCommonDir)) return false;

  // Managed detached read-only / review worktrees are NOT dev workspaces: allow creating
  // a dev worktree from them rather than telling the user to edit a read-only mirror.
  const worktrees = listWorktrees(mainRoot);
  const idx = worktrees.findIndex((item) => samePath(item.path, root));
  if (idx > 0) {
    const role = classifyWorktree(worktrees[idx], idx, mainRoot, worktreesRoot);
    if (role === '[readonly-mirror]' || role === '[review]') {
      return false;
    }
  }
  return true;
}

function hasInProgressGitOp(dir) {
  const gitDirRes = runGit(['rev-parse', '--absolute-git-dir'], dir, { allowFailure: true });
  if (gitDirRes.status !== 0) return false;
  const gitDir = gitDirRes.stdout.trim();
  return IN_PROGRESS_GIT_MARKERS.some((marker) => existsSync(path.join(gitDir, marker)));
}

function checkCleanWorktree(dir) {
  // Explicitly request untracked files so user/repo `status.showUntrackedFiles=no` cannot hide them.
  const status = runGit(['status', '--porcelain', '--untracked-files=normal'], dir).stdout.trim();
  if (status) return { clean: false, reason: '工作区有未提交的改动或未跟踪文件' };
  if (hasInProgressGitOp(dir))
    return { clean: false, reason: '存在进行中的 merge/rebase/cherry-pick/bisect 操作' };
  return { clean: true, reason: null };
}

function fetchRemoteMain(mainRoot, baseRemote, { allowFailure = false } = {}) {
  return runGit(
    ['fetch', '--quiet', baseRemote, `+refs/heads/main:refs/remotes/${baseRemote}/main`],
    mainRoot,
    { allowFailure },
  );
}

function resolveCommit(cwd, rev) {
  const full = runGit(['rev-parse', '--verify', '--quiet', `${rev}^{commit}`], cwd, {
    allowFailure: true,
  });
  if (full.status !== 0) return null;
  const fullSha = full.stdout.trim();
  const shortSha = runGit(['rev-parse', '--short', fullSha], cwd).stdout.trim();
  return { full: fullSha, short: shortSha };
}

function collectLocalMainSnapshots(mainRoot, worktreesRoot, baseRemote) {
  const snapshots = [];
  const worktrees = listWorktrees(mainRoot);
  const mainEntry = worktrees[0];
  if (mainEntry?.branch === 'refs/heads/main') {
    const mainCommit = resolveCommit(mainRoot, 'HEAD');
    if (mainCommit) {
      const cleanState = checkCleanWorktree(mainRoot);
      snapshots.push(
        `主目录 main @ ${mainCommit.short} (${mainCommit.full}${cleanState.clean ? '' : ', 工作区不干净'})`,
      );
    }
  }
  const mirrorPath = path.join(worktreesRoot, READONLY_DIRNAME);
  const mirrorEntry = worktrees.find((item) => samePath(item.path, mirrorPath));
  if (mirrorEntry && existsSync(mirrorPath)) {
    const mirrorCommit = resolveCommit(mirrorPath, 'HEAD');
    if (mirrorCommit) {
      snapshots.push(`${READONLY_DIRNAME} @ ${mirrorCommit.short} (${mirrorCommit.full})`);
    }
  }
  const remoteTracking = resolveCommit(mainRoot, `refs/remotes/${baseRemote}/main`);
  if (remoteTracking) {
    snapshots.push(
      `本地跟踪 ${baseRemote}/main @ ${remoteTracking.short} (${remoteTracking.full})`,
    );
  }
  return snapshots;
}

function create(branchArg) {
  const parsed = parseBranch(branchArg);
  if (!parsed) throw new UsageError(usage);
  const { branch, dirName } = parsed;
  const { mainRoot, worktreesRoot } = locate();

  if (isInsideDevLinkedWorktree(process.cwd(), mainRoot, worktreesRoot)) {
    throw new Error('当前目录已在 linked worktree 中，不再嵌套创建；请直接在当前 worktree 工作');
  }

  const { baseRemote, remotes } = resolveBaseRemote(mainRoot);

  // Always base new work on the latest remote main; never touch the caller's checkout.
  fetchRemoteMain(mainRoot, baseRemote);
  const baseCommit = resolveCommit(mainRoot, `refs/remotes/${baseRemote}/main`);
  if (!baseCommit) {
    throw new Error(
      `找不到 ${baseRemote}/main；请确认 remote ${baseRemote} 已配置且存在 main 分支`,
    );
  }

  const localBranch = runGit(
    ['show-ref', '--verify', '--quiet', `refs/heads/${branch}`],
    mainRoot,
    {
      allowFailure: true,
    },
  );
  if (localBranch.status === 0) throw new Error(`分支已存在：${branch}`);

  // Ask remotes directly: fetching only main would leave stale remote-tracking refs.
  const remotesToCheck = [baseRemote];
  if (baseRemote !== 'origin' && remotes.includes('origin')) {
    remotesToCheck.push('origin');
  }
  for (const remote of remotesToCheck) {
    const remoteBranch = runGit(
      ['ls-remote', '--exit-code', '--heads', remote, `refs/heads/${branch}`],
      mainRoot,
      { allowFailure: true },
    );
    if (remoteBranch.status === 0) throw new Error(`${remote} 上已存在同名分支：${branch}`);
    if (remoteBranch.status !== 2) {
      throw new Error(`无法查询 ${remote} 分支 ${branch}：${(remoteBranch.stderr ?? '').trim()}`);
    }
  }

  const target = path.join(worktreesRoot, dirName);
  if (isSymlinkPath(target) || existsSync(target))
    throw new Error(`worktree 目录已存在：${shown(target)}`);
  mkdirSync(worktreesRoot, { recursive: true });

  runGit(
    ['worktree', 'add', '--no-track', '-b', branch, target, `refs/remotes/${baseRemote}/main`],
    mainRoot,
  );

  if (process.env.AGENT_DELEGATE_WORKTREE_SKIP_INSTALL !== '1') {
    runPnpmInstall(target, 'worktree ');
  }

  console.log(`worktree: ${shown(target)}`);
  console.log(`branch: ${branch}`);
  console.log(`base: ${baseRemote}/main @ ${baseCommit.short}`);
  console.log('请在上述 worktree 目录内工作（会话 cwd 仍在主仓库时，用绝对路径或 cd 进入）。');
}

function upsertDetachedWorktree(mainRoot, worktreesRoot, target, commitSha, label) {
  if (isSymlinkPath(target) || !isUnderManagedDir(worktreesRoot, target)) {
    throw new Error(`${label}路径超出受管目录范围或为符号链接，拒绝操作：${shown(target)}`);
  }
  const worktrees = listWorktrees(mainRoot);
  const entry = worktrees.find((item) => samePath(item.path, target));

  if (entry) {
    if (samePath(entry.path, mainRoot) || !isUnderManagedDir(worktreesRoot, entry.path)) {
      throw new Error(`${label}路径超出受管目录范围，拒绝更新：${shown(entry.path)}`);
    }
    if (entry.branch !== null) {
      throw new Error(
        `${label}检出了具名分支（${entry.branch}），非 detached HEAD，拒绝覆盖：${shown(target)}`,
      );
    }
    if (entry.prunable || !existsSync(target)) {
      throw new Error(
        `${label}已注册但目录缺失或已损坏（prunable），请先运行 git worktree prune 或清理后重试：${shown(target)}`,
      );
    }
    const cleanState = checkCleanWorktree(target);
    if (!cleanState.clean) {
      throw new Error(`${label}${cleanState.reason}，拒绝覆盖：${shown(target)}`);
    }
    runGit(['checkout', '--quiet', '--detach', commitSha], target);
    return;
  }

  if (existsSync(target)) {
    throw new Error(`${label}目录已存在但未注册为 git worktree，拒绝覆盖：${shown(target)}`);
  }
  mkdirSync(worktreesRoot, { recursive: true });
  if (!isUnderManagedDir(worktreesRoot, target)) {
    throw new Error(`${label}路径超出受管目录范围，拒绝创建：${shown(target)}`);
  }
  runGit(['worktree', 'add', '--quiet', '--detach', target, commitSha], mainRoot);
}

function readonlyMode({ install }) {
  const { mainRoot, worktreesRoot } = locate();
  const { baseRemote } = resolveBaseRemote(mainRoot);

  const fetchRes = fetchRemoteMain(mainRoot, baseRemote, { allowFailure: true });
  if (fetchRes.status !== 0) {
    const detail = `${fetchRes.stderr ?? ''}${fetchRes.stdout ?? ''}`.trim();
    const snapshots = collectLocalMainSnapshots(mainRoot, worktreesRoot, baseRemote);
    const snapshotText = snapshots.length
      ? `本地可用快照：${snapshots.join('；')}。若继续基于本地快照分析，请在结论中明确标注“基于本地快照”。`
      : '本地暂无可用 main 快照。';
    throw new Error(`拉取 ${baseRemote}/main 失败${detail ? `：${detail}` : ''}。${snapshotText}`);
  }

  const targetCommit = resolveCommit(mainRoot, `refs/remotes/${baseRemote}/main`);
  if (!targetCommit) {
    throw new Error(`找不到 ${baseRemote}/main；请确认 remote ${baseRemote} 存在 main 分支`);
  }

  // Prefer fast-forwarding mainRoot in place when it is already on a clean, fast-forwardable main.
  const mainEntry = listWorktrees(mainRoot)[0];
  let fallbackReason = null;
  if (mainEntry?.branch !== 'refs/heads/main') {
    const current = mainEntry?.branch
      ? mainEntry.branch.replace(/^refs\/heads\//, '')
      : mainEntry?.bare
        ? '(bare)'
        : '(detached HEAD)';
    fallbackReason = `主目录停在 ${current} 而非 main`;
  } else {
    const cleanState = checkCleanWorktree(mainRoot);
    if (!cleanState.clean) {
      fallbackReason = `主目录${cleanState.reason}`;
    } else {
      const canFf = runGit(
        ['merge-base', '--is-ancestor', 'HEAD', `refs/remotes/${baseRemote}/main`],
        mainRoot,
        { allowFailure: true },
      );
      if (canFf.status !== 0) {
        fallbackReason = `主目录 main 存在未合入 ${baseRemote}/main 的提交，无法 --ff-only 快进`;
      }
    }
  }

  if (!fallbackReason) {
    const mainHead = resolveCommit(mainRoot, 'HEAD');
    if (mainHead?.full !== targetCommit.full) {
      runGit(['merge', '--quiet', '--ff-only', `refs/remotes/${baseRemote}/main`], mainRoot);
    }
    const verified = resolveCommit(mainRoot, 'HEAD');
    if (verified?.full !== targetCommit.full) {
      throw new Error(
        `主目录 main 快进校验失败：期望 ${targetCommit.short}，实际 ${verified?.short ?? 'unknown'}`,
      );
    }
    if (install) {
      runPnpmInstall(mainRoot, '主目录只读基线');
    }
    console.log(`worktree: ${shown(mainRoot)}`);
    console.log('mode: main-clone (ff-only)');
    console.log(`ref: ${baseRemote}/main`);
    console.log(`commit: ${targetCommit.short} (${targetCommit.full})`);
    console.log(
      `提示：主目录已在干净的 main 并已快进到最新 ${baseRemote}/main（未新建额外 worktree）；请仅作只读查阅，结论中注明上述 ref 与 commit SHA。`,
    );
    return;
  }

  const mirrorTarget = path.join(worktreesRoot, READONLY_DIRNAME);
  upsertDetachedWorktree(mainRoot, worktreesRoot, mirrorTarget, targetCommit.full, '只读镜像');
  const verified = resolveCommit(mirrorTarget, 'HEAD');
  if (verified?.full !== targetCommit.full) {
    throw new Error(
      `只读镜像 HEAD 校验失败：期望 ${targetCommit.short}，实际 ${verified?.short ?? 'unknown'}`,
    );
  }
  if (install) {
    runPnpmInstall(mirrorTarget, '只读镜像');
  }

  console.log(`worktree: ${shown(mirrorTarget)}`);
  console.log('mode: readonly-mirror (detached)');
  console.log(`ref: ${baseRemote}/main`);
  console.log(`commit: ${targetCommit.short} (${targetCommit.full})`);
  console.log(`reason: ${fallbackReason}`);
  console.log(
    '提示：主目录已保持原样不动；该目录为受管常驻只读镜像，请勿修改代码、提交或切换分支，结论中注明上述 ref 与 commit SHA。',
  );
}

function validateReviewTargetInput(rawTarget) {
  if (!rawTarget || typeof rawTarget !== 'string') throw new UsageError(usage);
  if (rawTarget.startsWith('-')) throw new UsageError(usage);
  if (/[\s\0\\]/.test(rawTarget) || rawTarget.includes('..') || rawTarget.includes('@{')) {
    throw new Error(`非法的审查目标：${rawTarget}`);
  }
}

function findExistingReviewSnapshot(mainRoot, worktreesRoot, dirName) {
  const dirPath = path.join(worktreesRoot, dirName);
  if (isSymlinkPath(dirPath) || !existsSync(dirPath)) return null;
  const entry = listWorktrees(mainRoot).find((item) => samePath(item.path, dirPath));
  if (!entry || entry.prunable) return null;
  const commit = resolveCommit(dirPath, 'HEAD');
  return commit ? `${dirName} @ ${commit.short} (${commit.full})` : null;
}

function resolveReviewTarget(mainRoot, worktreesRoot, baseRemote, remotes, rawTarget) {
  // 1. GitHub PR: #123, pr/123, pr:123, https://github.com/owner/repo/pull/123[/...]
  const pr = parsePrTarget(rawTarget);
  if (pr) {
    let prRemote = baseRemote;
    if (pr.repoSlug) {
      const orderedRemotes = [baseRemote, ...remotes.filter((r) => r !== baseRemote)];
      const remoteSlugs = orderedRemotes
        .map((r) => ({ remote: r, slug: parseGitHubRepoSlug(getRemoteUrl(mainRoot, r)) }))
        .filter((item) => item.slug !== null);
      const matched = remoteSlugs.find(
        (item) => item.slug.toLowerCase() === pr.repoSlug.toLowerCase(),
      );
      if (matched) {
        prRemote = matched.remote;
      } else if (remoteSlugs.length > 0) {
        const expected = remoteSlugs.map((item) => `${item.remote} (${item.slug})`).join(' / ');
        throw new Error(
          `PR URL 仓库（${pr.repoSlug}）与当前配置的 GitHub remote（${expected}）不匹配，拒绝拉取`,
        );
      }
    }
    const dirName =
      prRemote === baseRemote
        ? `review-pr-${pr.number}`
        : makeReviewDirName(`${prRemote}-pr-${pr.number}`);
    const fetchPr = runGit(
      ['fetch', '--quiet', prRemote, `refs/pull/${pr.number}/head`],
      mainRoot,
      {
        allowFailure: true,
      },
    );
    if (fetchPr.status !== 0) {
      const detail = `${fetchPr.stderr ?? ''}${fetchPr.stdout ?? ''}`.trim();
      const snap = findExistingReviewSnapshot(mainRoot, worktreesRoot, dirName);
      const snapText = snap
        ? `本地可用快照：${snap}。若继续基于本地快照分析，请在结论中明确标注“基于本地快照”。`
        : '';
      throw new Error(
        `拉取 ${prRemote} PR #${pr.number} 失败${detail ? `：${detail}` : ''}${snapText ? `。${snapText}` : ''}`,
      );
    }
    const commit = resolveCommit(mainRoot, 'FETCH_HEAD');
    if (!commit) {
      throw new Error(`无法解析 ${prRemote} PR #${pr.number} 的 FETCH_HEAD commit`);
    }
    // Fetch baseRemote/main after reading FETCH_HEAD so base diff comparison is up to date.
    fetchRemoteMain(mainRoot, baseRemote, { allowFailure: true });
    const baseCommit = resolveCommit(mainRoot, `refs/remotes/${baseRemote}/main`);
    return {
      commit,
      dirName,
      refLabel: `${prRemote} pull/${pr.number}/head (PR #${pr.number})`,
      baseCommit,
      note: null,
    };
  }

  // 2. Explicit remote branch: <remote>/<branch>
  const sortedRemotes = [...remotes].sort((a, b) => b.length - a.length);
  for (const remote of sortedRemotes) {
    const prefix = `${remote}/`;
    if (rawTarget.startsWith(prefix)) {
      const branchName = rawTarget.slice(prefix.length);
      if (!branchName) throw new Error(`非法的远端分支目标：${rawTarget}`);
      const refCheck = runGit(['check-ref-format', `refs/heads/${branchName}`], mainRoot, {
        allowFailure: true,
      });
      if (refCheck.status !== 0) throw new Error(`非法的远端分支名：${rawTarget}`);

      const fetchRes = runGit(
        [
          'fetch',
          '--quiet',
          remote,
          `+refs/heads/${branchName}:refs/remotes/${remote}/${branchName}`,
        ],
        mainRoot,
        { allowFailure: true },
      );
      if (fetchRes.status !== 0) {
        const detail = `${fetchRes.stderr ?? ''}${fetchRes.stdout ?? ''}`.trim();
        const localTracking = resolveCommit(mainRoot, `refs/remotes/${remote}/${branchName}`);
        const snap = localTracking
          ? `本地可用快照：${remote}/${branchName} @ ${localTracking.short} (${localTracking.full})，若继续使用请标注“基于本地快照”。`
          : '';
        throw new Error(
          `拉取 ${remote}/${branchName} 失败${detail ? `：${detail}` : ''}${snap ? `。${snap}` : ''}`,
        );
      }
      const commit = resolveCommit(mainRoot, `refs/remotes/${remote}/${branchName}`);
      if (!commit) throw new Error(`无法解析 ${remote}/${branchName} 的 commit`);
      if (!(remote === baseRemote && branchName === 'main')) {
        fetchRemoteMain(mainRoot, baseRemote, { allowFailure: true });
      }
      const baseCommit = resolveCommit(mainRoot, `refs/remotes/${baseRemote}/main`);
      return {
        commit,
        dirName: makeReviewDirName(`${remote}/${branchName}`),
        refLabel: `${remote}/${branchName}`,
        baseCommit,
        note: null,
      };
    }
  }

  // 3a. Pinned local tag (when not shadowed by a remote-tracking or local branch of the same name)
  const hasLocalTag =
    runGit(['show-ref', '--verify', '--quiet', `refs/tags/${rawTarget}`], mainRoot, {
      allowFailure: true,
    }).status === 0;
  const hasRemoteTracking =
    runGit(
      ['show-ref', '--verify', '--quiet', `refs/remotes/${baseRemote}/${rawTarget}`],
      mainRoot,
      {
        allowFailure: true,
      },
    ).status === 0;
  const hasLocalBranch =
    runGit(['show-ref', '--verify', '--quiet', `refs/heads/${rawTarget}`], mainRoot, {
      allowFailure: true,
    }).status === 0;

  if (hasLocalTag && !hasRemoteTracking && !hasLocalBranch) {
    const commit = resolveCommit(mainRoot, `refs/tags/${rawTarget}`);
    if (!commit) throw new Error(`tag ${rawTarget} 未指向有效 commit`);
    return {
      commit,
      dirName: makeReviewDirName(rawTarget),
      refLabel: `tag:${rawTarget}`,
      baseCommit: resolveCommit(mainRoot, `refs/remotes/${baseRemote}/main`),
      note: null,
    };
  }

  // 3b. Local pinned commit SHA (hex 7..40, already present locally and not a branch name)
  if (HEX_SHA_RE.test(rawTarget) && !hasLocalBranch && !hasRemoteTracking) {
    const commit = resolveCommit(mainRoot, rawTarget);
    if (commit) {
      return {
        commit,
        dirName: makeReviewDirName(commit.short),
        refLabel: `commit:${commit.short}`,
        baseCommit: resolveCommit(mainRoot, `refs/remotes/${baseRemote}/main`),
        note: null,
      };
    }
  }

  // 3c. Bare branch name (prefer baseRemote branch, fallback to remote tag, local branch, or local rev).
  // Skip ls-remote branch/tag lookups for full 40-char SHAs so they go directly to commit fetch.
  const isUnreferencedFullSha =
    FULL_SHA_RE.test(rawTarget) && !hasLocalBranch && !hasRemoteTracking && !hasLocalTag;
  const validBranchName =
    !isUnreferencedFullSha &&
    runGit(['check-ref-format', `refs/heads/${rawTarget}`], mainRoot, { allowFailure: true })
      .status === 0;

  if (validBranchName) {
    const lsRemote = runGit(
      ['ls-remote', '--heads', baseRemote, `refs/heads/${rawTarget}`],
      mainRoot,
      { allowFailure: true },
    );
    if (lsRemote.status !== 0) {
      const detail = `${lsRemote.stderr ?? ''}${lsRemote.stdout ?? ''}`.trim();
      const snaps = [];
      const localC = resolveCommit(mainRoot, `refs/heads/${rawTarget}`);
      if (localC) snaps.push(`local:${rawTarget} @ ${localC.short}`);
      const remoteC = resolveCommit(mainRoot, `refs/remotes/${baseRemote}/${rawTarget}`);
      if (remoteC) snaps.push(`${baseRemote}/${rawTarget} @ ${remoteC.short}`);
      const snapText = snaps.length
        ? `本地可用快照：${snaps.join('；')}。若继续分析请标注“基于本地快照”。`
        : '';
      throw new Error(
        `查询 ${baseRemote} 分支 ${rawTarget} 失败${detail ? `：${detail}` : ''}${snapText ? `。${snapText}` : ''}`,
      );
    }

    if (lsRemote.stdout.trim()) {
      runGit(
        [
          'fetch',
          '--quiet',
          baseRemote,
          `+refs/heads/${rawTarget}:refs/remotes/${baseRemote}/${rawTarget}`,
        ],
        mainRoot,
      );
      const commit = resolveCommit(mainRoot, `refs/remotes/${baseRemote}/${rawTarget}`);
      if (!commit) throw new Error(`无法解析 ${baseRemote}/${rawTarget} 的 commit`);
      if (rawTarget !== 'main') {
        fetchRemoteMain(mainRoot, baseRemote, { allowFailure: true });
      }
      let note = null;
      if (hasLocalBranch) {
        const localCommit = resolveCommit(mainRoot, `refs/heads/${rawTarget}`);
        if (localCommit && localCommit.full !== commit.full) {
          note = `注意：本地分支 ${rawTarget} (@ ${localCommit.short}) 与远端 ${baseRemote}/${rawTarget} (@ ${commit.short}) 不同，当前以远端最新为准；如需审查本地提交请显式指定 commit SHA。`;
        }
      }
      return {
        commit,
        dirName: makeReviewDirName(rawTarget),
        refLabel: `${baseRemote}/${rawTarget}`,
        baseCommit: resolveCommit(mainRoot, `refs/remotes/${baseRemote}/main`),
        note,
      };
    }

    // Remote has no branch of that name: check remote tag into FETCH_HEAD without mutating local refs/tags/.
    const lsTag = runGit(['ls-remote', '--tags', baseRemote, `refs/tags/${rawTarget}`], mainRoot, {
      allowFailure: true,
    });
    if (lsTag.status === 0 && lsTag.stdout.trim()) {
      runGit(['fetch', '--quiet', '--no-tags', baseRemote, `refs/tags/${rawTarget}`], mainRoot);
      const commit = resolveCommit(mainRoot, 'FETCH_HEAD');
      if (commit) {
        return {
          commit,
          dirName: makeReviewDirName(rawTarget),
          refLabel: `tag:${rawTarget}`,
          baseCommit: resolveCommit(mainRoot, `refs/remotes/${baseRemote}/main`),
          note: null,
        };
      }
    }

    if (hasLocalBranch) {
      const commit = resolveCommit(mainRoot, `refs/heads/${rawTarget}`);
      if (commit) {
        return {
          commit,
          dirName: makeReviewDirName(rawTarget),
          refLabel: `local:${rawTarget}`,
          baseCommit: resolveCommit(mainRoot, `refs/remotes/${baseRemote}/main`),
          note: null,
        };
      }
    }
  }

  // Missing commit SHA locally: try fetching the object (exact full SHA or default remote refs).
  if (HEX_SHA_RE.test(rawTarget)) {
    let commit = null;
    if (FULL_SHA_RE.test(rawTarget)) {
      runGit(['fetch', '--quiet', baseRemote, rawTarget], mainRoot, { allowFailure: true });
      commit = resolveCommit(mainRoot, rawTarget);
    }
    if (!commit) {
      const fetchAll = runGit(['fetch', '--quiet', baseRemote], mainRoot, { allowFailure: true });
      commit = resolveCommit(mainRoot, rawTarget);
      if (!commit && fetchAll.status !== 0) {
        throw new Error(
          `找不到 commit：${rawTarget}（拉取 ${baseRemote} 失败：${(fetchAll.stderr ?? '').trim()}）`,
        );
      }
    }
    if (commit) {
      return {
        commit,
        dirName: makeReviewDirName(commit.short),
        refLabel: `commit:${commit.short}`,
        baseCommit: resolveCommit(mainRoot, `refs/remotes/${baseRemote}/main`),
        note: null,
      };
    }
  }

  // Final fallback: local revision expression (e.g. v1.0~1, HEAD~2, or ambiguous local tag)
  const localRev = resolveCommit(mainRoot, rawTarget);
  if (localRev) {
    return {
      commit: localRev,
      dirName: makeReviewDirName(rawTarget),
      refLabel: hasLocalTag ? `tag:${rawTarget}` : `rev:${rawTarget}`,
      baseCommit: resolveCommit(mainRoot, `refs/remotes/${baseRemote}/main`),
      note: null,
    };
  }

  throw new Error(
    `找不到审查目标（既非 ${baseRemote} 远端分支/tag，也非本地分支/tag/commit）：${rawTarget}`,
  );
}

function reviewMode(rawTarget, { install }) {
  validateReviewTargetInput(rawTarget);
  const { mainRoot, worktreesRoot } = locate();
  const { baseRemote, remotes } = resolveBaseRemote(mainRoot);

  const resolved = resolveReviewTarget(mainRoot, worktreesRoot, baseRemote, remotes, rawTarget);
  if (!isManagedReviewDirName(resolved.dirName)) {
    throw new Error(`生成的审查目录名不合法：${resolved.dirName}`);
  }

  const targetDir = path.join(worktreesRoot, resolved.dirName);
  upsertDetachedWorktree(mainRoot, worktreesRoot, targetDir, resolved.commit.full, '审查 worktree');
  const verified = resolveCommit(targetDir, 'HEAD');
  if (verified?.full !== resolved.commit.full) {
    throw new Error(
      `审查 worktree HEAD 校验失败：期望 ${resolved.commit.short}，实际 ${verified?.short ?? 'unknown'}`,
    );
  }

  if (install) {
    runPnpmInstall(targetDir, '审查 worktree');
  }

  console.log(`worktree: ${shown(targetDir)}`);
  console.log('mode: review (detached)');
  console.log(`ref: ${resolved.refLabel}`);
  console.log(`commit: ${resolved.commit.short} (${resolved.commit.full})`);
  if (resolved.baseCommit) {
    console.log(`base: ${baseRemote}/main @ ${resolved.baseCommit.short}`);
  }
  if (resolved.note) {
    console.log(resolved.note);
  }
  console.log(
    `提示：该目录为只读审查 worktree，禁止修改代码、提交、推送或代发 PR 评论；结论中注明上述 ref 与 commit SHA，审查结束后可用 pnpm worktree --remove ${resolved.dirName} 清理。`,
  );
}

function checkMergedViaGh(mainRoot, baseRemote, branch) {
  const override = process.env.AGENT_DELEGATE_GH_BIN;
  const repoSlug = parseGitHubRepoSlug(getRemoteUrl(mainRoot, baseRemote));
  if (!repoSlug && !override) {
    return { merged: false, reason: null };
  }

  const ghBin = override || 'gh';
  const args = [
    'pr',
    'list',
    ...(repoSlug ? ['-R', repoSlug] : []),
    '--head',
    branch,
    '--state',
    'merged',
    '--json',
    'number,state,headRefName,headRefOid,baseRefName',
    '--limit',
    '20',
  ];

  const res = spawnExternal(ghBin, args, {
    cwd: mainRoot,
    stdio: ['ignore', 'pipe', 'pipe'],
    encoding: 'utf8',
    timeout: 15000,
  });
  if (res.error || res.status !== 0) {
    return { merged: false, reason: null };
  }

  let prs;
  try {
    prs = JSON.parse(res.stdout || '[]');
  } catch {
    return { merged: false, reason: null };
  }
  if (!Array.isArray(prs)) return { merged: false, reason: null };

  let bestExtra = null;
  for (const pr of prs) {
    if (!pr || pr.state !== 'MERGED') continue;
    if (pr.baseRefName !== 'main') continue;
    if (pr.headRefName !== branch) continue;
    if (typeof pr.headRefOid !== 'string' || !FULL_SHA_RE.test(pr.headRefOid)) continue;

    let hasCommit =
      runGit(['cat-file', '-e', `${pr.headRefOid}^{commit}`], mainRoot, { allowFailure: true })
        .status === 0;
    if (!hasCommit && Number.isInteger(pr.number) && pr.number > 0) {
      runGit(['fetch', '--quiet', baseRemote, `refs/pull/${pr.number}/head`], mainRoot, {
        allowFailure: true,
      });
      hasCommit =
        runGit(['cat-file', '-e', `${pr.headRefOid}^{commit}`], mainRoot, { allowFailure: true })
          .status === 0;
    }
    if (!hasCommit) continue;

    const revCount = runGit(
      ['rev-list', '--count', `refs/heads/${branch}`, `^${pr.headRefOid}`],
      mainRoot,
      { allowFailure: true },
    );
    if (revCount.status !== 0) continue;
    const rawCount = revCount.stdout.trim();
    if (!/^\d+$/.test(rawCount)) continue;
    const extra = Number(rawCount);
    if (extra === 0) {
      return { merged: true, method: `gh-pr#${pr.number}` };
    }
    if (!bestExtra || extra < bestExtra.extra) {
      bestExtra = { extra, number: pr.number };
    }
  }

  if (bestExtra) {
    return {
      merged: false,
      reason: `本地分支 ${branch} 包含 ${bestExtra.extra} 个不在已合并 PR #${bestExtra.number} 中的额外提交`,
    };
  }
  return { merged: false, reason: null };
}

function checkBranchMerged(mainRoot, baseRemote, branch) {
  const baseRef = `refs/remotes/${baseRemote}/main`;
  const branchRef = `refs/heads/${branch}`;

  // Tier 1: standard merge / fast-forward (branch tip is ancestor of baseRemote/main)
  const ancestor = runGit(['merge-base', '--is-ancestor', branchRef, baseRef], mainRoot, {
    allowFailure: true,
  });
  if (ancestor.status === 0) {
    return { merged: true, method: 'ancestor' };
  }

  // Tier 2: rebase / cherry-pick (all non-merge commits match patch-ids in baseRemote/main,
  // guarded against merge commits on the branch that git cherry ignores).
  const branchMerges = runGit(['rev-list', '--merges', `${baseRef}..${branchRef}`], mainRoot, {
    allowFailure: true,
  });
  if (branchMerges.status === 0 && !branchMerges.stdout.trim()) {
    const cherry = runGit(['cherry', baseRef, branchRef], mainRoot, { allowFailure: true });
    if (cherry.status === 0) {
      const lines = cherry.stdout
        .split(/\r?\n/)
        .map((line) => line.trim())
        .filter(Boolean);
      if (lines.length > 0 && lines.every((line) => line.startsWith('- '))) {
        return { merged: true, method: 'rebase/cherry-pick' };
      }
    }
  }

  // Tier 3a: pure git squash merge (compare dangling squashed tree commit against baseRemote/main)
  const mergeBaseRes = runGit(['merge-base', baseRef, branchRef], mainRoot, { allowFailure: true });
  if (mergeBaseRes.status === 0) {
    const mergeBase = mergeBaseRes.stdout.trim();
    const branchTreeRes = runGit(
      ['rev-parse', '--verify', '--quiet', `${branchRef}^{tree}`],
      mainRoot,
      {
        allowFailure: true,
      },
    );
    const baseTreeRes = runGit(
      ['rev-parse', '--verify', '--quiet', `${mergeBase}^{tree}`],
      mainRoot,
      {
        allowFailure: true,
      },
    );
    if (
      branchTreeRes.status === 0 &&
      baseTreeRes.status === 0 &&
      branchTreeRes.stdout.trim() !== baseTreeRes.stdout.trim()
    ) {
      const commitTree = runGit(
        [
          'commit-tree',
          branchTreeRes.stdout.trim(),
          '-p',
          mergeBase,
          '-m',
          'worktree-squash-check',
        ],
        mainRoot,
        {
          allowFailure: true,
          env: {
            ...process.env,
            GIT_AUTHOR_NAME: 'worktree-check',
            GIT_AUTHOR_EMAIL: 'worktree-check@local',
            GIT_COMMITTER_NAME: 'worktree-check',
            GIT_COMMITTER_EMAIL: 'worktree-check@local',
          },
        },
      );
      if (commitTree.status === 0) {
        const squashSha = commitTree.stdout.trim();
        const squashCherry = runGit(['cherry', baseRef, squashSha], mainRoot, {
          allowFailure: true,
        });
        if (squashCherry.status === 0) {
          const lines = squashCherry.stdout
            .split(/\r?\n/)
            .map((line) => line.trim())
            .filter(Boolean);
          if (lines.length === 1 && lines[0].startsWith('- ')) {
            return { merged: true, method: 'squash' };
          }
        }
      }
    }
  }

  // Tier 3b: conflict-resolving GitHub squash merge via optional gh CLI assist
  const ghCheck = checkMergedViaGh(mainRoot, baseRemote, branch);
  if (ghCheck.merged) return ghCheck;

  return { merged: false, reason: ghCheck.reason };
}

function unregisterAndCleanWorktree(mainRoot, target) {
  runGit(['worktree', 'remove', target], mainRoot);
  if (existsSync(target)) {
    // On Windows, git can leave pnpm node_modules junctions behind after unregistering the worktree.
    try {
      rmSync(target, { recursive: true, force: true, maxRetries: 3 });
    } catch (error) {
      throw new Error(
        `worktree 已从 git 注销，但残留目录未能删除：${shown(target)}（${error.message}）`,
        { cause: error },
      );
    }
  }
}

function removeDetachedWorktree(mainRoot, worktreesRoot, dirName) {
  const target = path.join(worktreesRoot, dirName);
  if (isSymlinkPath(target) || !isUnderManagedDir(worktreesRoot, target)) {
    throw new Error(`目标路径超出受管目录范围或为符号链接，拒绝删除：${shown(target)}`);
  }
  const entry = listWorktrees(mainRoot).find((item) => samePath(item.path, target));
  if (!entry) throw new Error(`不是本脚本管理位置下已注册的 worktree：${shown(target)}`);
  if (samePath(entry.path, mainRoot) || !isUnderManagedDir(worktreesRoot, entry.path)) {
    throw new Error(`目标路径超出受管目录范围，拒绝删除：${shown(entry.path)}`);
  }
  if (entry.branch !== null) {
    throw new Error(
      `只读/审查 worktree 检出了具名分支（${entry.branch}），非 detached HEAD，拒绝删除：${shown(target)}`,
    );
  }
  if (entry.prunable || !existsSync(target)) {
    throw new Error(
      `worktree 目录已不存在或已损坏（prunable），请先运行 git worktree prune 或核对现场：${shown(target)}`,
    );
  }
  if (isPathInside(process.cwd(), target)) {
    throw new Error(
      `当前工作目录位于待删除的 worktree 内，请先切换回主仓库或其它目录后再执行 --remove：${shown(target)}`,
    );
  }
  const cleanState = checkCleanWorktree(target);
  if (!cleanState.clean) {
    throw new Error(`worktree ${cleanState.reason}，拒绝删除：${shown(target)}`);
  }

  unregisterAndCleanWorktree(mainRoot, target);
  console.log(`已删除只读/审查 worktree：${shown(target)}`);
}

function removeDevWorktree(mainRoot, worktreesRoot, parsed) {
  const { branch, dirName } = parsed;
  const target = path.join(worktreesRoot, dirName);
  if (isSymlinkPath(target) || !isUnderManagedDir(worktreesRoot, target)) {
    throw new Error(`目标路径超出受管目录范围或为符号链接，拒绝删除：${shown(target)}`);
  }

  const entry = listWorktrees(mainRoot).find((item) => samePath(item.path, target));
  if (!entry) throw new Error(`不是本脚本管理位置下已注册的 worktree：${shown(target)}`);
  if (samePath(entry.path, mainRoot) || !isUnderManagedDir(worktreesRoot, entry.path)) {
    throw new Error(`目标路径超出受管目录范围，拒绝删除：${shown(entry.path)}`);
  }
  if (entry.branch !== `refs/heads/${branch}`) {
    throw new Error(
      `worktree ${shown(target)} 检出的分支不是 ${branch}（实际 ${entry.branch ?? 'detached'}），拒绝删除`,
    );
  }
  if (entry.prunable || !existsSync(target)) {
    throw new Error(
      `worktree 目录已不存在或已损坏（prunable），请先运行 git worktree prune 或核对现场：${shown(target)}`,
    );
  }
  if (isPathInside(process.cwd(), target)) {
    throw new Error(
      `当前工作目录位于待删除的 worktree 内，请先切换回主仓库或其它目录后再执行 --remove：${shown(target)}`,
    );
  }

  const cleanState = checkCleanWorktree(target);
  if (!cleanState.clean) {
    throw new Error(`worktree ${cleanState.reason}，拒绝删除：${shown(target)}`);
  }

  const { baseRemote } = resolveBaseRemote(mainRoot);
  fetchRemoteMain(mainRoot, baseRemote);
  const merged = checkBranchMerged(mainRoot, baseRemote, branch);
  if (!merged.merged) {
    const extra = merged.reason ? `（${merged.reason}）` : '';
    throw new Error(`分支 ${branch} 还有未合并进 ${baseRemote}/main 的提交${extra}，拒绝删除`);
  }

  unregisterAndCleanWorktree(mainRoot, target);

  // Safe: one of Tiers 1..3b proved all commits on the branch landed in <baseRemote>/main.
  const deleted = runGit(['branch', '-D', branch], mainRoot, { allowFailure: true });
  if (deleted.status !== 0) {
    throw new Error(`worktree 已删除，但分支 ${branch} 删除失败：${(deleted.stderr ?? '').trim()}`);
  }
  console.log(`已删除 worktree：${shown(target)}（分支 ${branch}，合并判定：${merged.method}）`);
}

function remove(targetArg) {
  if (!targetArg || targetArg.startsWith('-')) throw new UsageError(usage);
  const { mainRoot, worktreesRoot } = locate();

  if (targetArg === READONLY_DIRNAME || isManagedReviewDirName(targetArg)) {
    removeDetachedWorktree(mainRoot, worktreesRoot, targetArg);
    return;
  }

  const parsed = parseBranch(targetArg);
  if (!parsed) throw new UsageError(usage);
  removeDevWorktree(mainRoot, worktreesRoot, parsed);
}

function classifyWorktree(item, index, mainRoot, worktreesRoot) {
  if (index === 0 || samePath(item.path, mainRoot)) return '[main-clone]';
  if (isUnderManagedDir(worktreesRoot, item.path)) {
    const dirName = path.basename(item.path);
    if (dirName === READONLY_DIRNAME && item.branch === null) return '[readonly-mirror]';
    if (isManagedReviewDirName(dirName) && item.branch === null) return '[review]';
    if (item.branch?.startsWith('refs/heads/')) {
      const branchName = item.branch.slice('refs/heads/'.length);
      if (parseBranch(branchName)) return '[dev]';
    }
  }
  return '[other]';
}

function list() {
  const { mainRoot, worktreesRoot } = locate();
  const worktrees = listWorktrees(mainRoot);
  worktrees.forEach((item, index) => {
    const role = classifyWorktree(item, index, mainRoot, worktreesRoot);
    const refLabel = item.branch ?? (item.bare ? '(bare)' : '(detached)');
    const shortSha = item.head ? item.head.slice(0, 7) : '-';
    const suffix = item.prunable ? ' (prunable)' : '';
    console.log(`${shown(item.path)}\t${role}\t${refLabel}\t${shortSha}${suffix}`);
  });
}

function main(args) {
  if (args.length === 1 && (args[0] === '-h' || args[0] === '--help')) {
    console.log(usage);
    return;
  }
  if (args.length === 0) throw new UsageError(usage);
  if (args[0] === '--list') {
    if (args.length !== 1) throw new UsageError(usage);
    list();
    return;
  }
  if (args[0] === '--readonly') {
    if (args.length === 1) {
      readonlyMode({ install: false });
      return;
    }
    if (args.length === 2 && args[1] === '--install') {
      readonlyMode({ install: true });
      return;
    }
    throw new UsageError(usage);
  }
  if (args[0] === '--review') {
    const rest = args.slice(1);
    let install = false;
    let target = null;
    for (const token of rest) {
      if (token === '--install') {
        if (install) throw new UsageError(usage);
        install = true;
      } else if (token.startsWith('-')) {
        throw new UsageError(usage);
      } else {
        if (target !== null) throw new UsageError(usage);
        target = token;
      }
    }
    if (!target) throw new UsageError(usage);
    reviewMode(target, { install });
    return;
  }
  if (args[0] === '--remove') {
    if (args.length !== 2) throw new UsageError(usage);
    remove(args[1]);
    return;
  }
  if (args.length !== 1 || args[0].startsWith('-')) throw new UsageError(usage);
  create(args[0]);
}

if (process.argv[1] && samePath(process.argv[1], fileURLToPath(import.meta.url))) {
  try {
    main(process.argv.slice(2));
  } catch (error) {
    if (error instanceof UsageError) console.error(usage);
    else console.error(`worktree: ${error.message}`);
    process.exitCode = 1;
  }
}
