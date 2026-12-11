#!/usr/bin/env node
// M4 变异验证运行器（07 完成定义 2 / 反自嗨机制）
// 三处变异：加回 overflow:hidden / 删冲突 gate / 理由 nowrap。
// 每处变异后跑 M4 E2E（AD_COLLECT=1 收集全部失败），要求**对应断言在四档视口全部变红**。
// 用法：node docs/design/2026-experience-redesign/evidence/scripts/m4-mutations.mjs
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';

const REPO = path.resolve(import.meta.dirname, '../../../../..');
const EVIDENCE = path.join(REPO, 'docs/design/2026-experience-redesign/evidence');

const MUTATIONS = [
  {
    id: 'a',
    title: '加回 overflow:hidden（全宽审阅代码行容器）',
    file: 'packages/web/src/client/styles/review.css',
    // 注意：.review-diff-scroll 的 overflow-x 会被 workbench.css 里后定义的 .scroller-xy 覆盖，
    // 所以「同规则改声明」是 no-op；变异必须用更高特异性（模拟「有人加了 overflow:hidden 修布局」）。
    append: `
/* MUTATION A：故意加回 overflow:hidden（代码行会被裁切而不是横向滚动） */
.review-diff .review-diff-scroll {
  overflow: hidden;
}
`,
    expect: /代码行不折行且可横向滚动/,
    viewports: ['900', '1280', '1440', '1920'],
  },
  {
    id: 'b',
    title: '删掉冲突 gate（resolveFullMergeGate 的 conflictFiles 分支）',
    file: 'packages/web/src/client/lib/merge-gate.ts',
    find: `  if (input.conflictFiles.length > 0) {
    return { canMerge: false, reason: '与 main 有冲突，先解冲突' };
  }`,
    replace: `  // MUTATION B：故意删掉冲突 gate`,
    expect: /冲突 gate：合入被拦且原因上屏/,
    viewports: ['900', '1280', '1440', '1920'],
  },
  {
    id: 'c',
    title: '理由 nowrap（圆桌「下一位 + 理由」）',
    file: 'packages/web/src/client/styles/room.css',
    // 同上：替换已有声明，否则被同规则后面的 white-space: normal 覆盖（no-op）
    find: `  color: var(--text-secondary);
  white-space: normal;
  overflow: visible;`,
    replace: `  color: var(--text-secondary);
  white-space: nowrap;
  overflow: visible;`,
    expect: /圆桌理由可完整阅读/,
    viewports: ['900', '1280', '1440', '1920'],
  },
];

function run(cmd, args, env = {}) {
  return execFileSync(cmd, args, {
    cwd: REPO,
    env: { ...process.env, ...env },
    encoding: 'utf8',
    stdio: ['ignore', 'pipe', 'pipe'],
    maxBuffer: 64 * 1024 * 1024,
    // Windows 上 pnpm 是 .cmd shim，必须走 shell
    shell: process.platform === 'win32',
  });
}

const ONLY = (process.argv[2] ?? '').split(',').filter(Boolean);
/** 证据只增不改：复核后重跑写进新目录（m4-mutation-a2 等） */
const SUFFIX = process.argv[3] ?? '';
for (const m of MUTATIONS) {
  if (ONLY.length > 0 && !ONLY.includes(m.id)) continue;
  const abs = path.join(REPO, m.file);
  const original = fs.readFileSync(abs, 'utf8');
  // 仓库里 CSS 是 CRLF、TS 是 LF：按文件实际换行符归一化锚点，否则多行锚点永远匹配不上
  const eol = original.includes('\r\n') ? '\r\n' : '\n';
  if (typeof m.append === 'string') {
    fs.writeFileSync(abs, `${original}${m.append.replace(/\n/g, eol)}`, 'utf8');
  } else {
    const find = m.find.replace(/\n/g, eol);
    const replace = m.replace.replace(/\n/g, eol);
    if (!original.includes(find)) {
      throw new Error(`变异 ${m.id}：找不到锚点 ${m.find.slice(0, 40)}`);
    }
    fs.writeFileSync(abs, original.replace(find, replace), 'utf8');
  }
  const outDir = path.join(EVIDENCE, `m4-mutation-${m.id}${SUFFIX}`);
  fs.mkdirSync(outDir, { recursive: true });
  fs.writeFileSync(
    path.join(outDir, 'mutation.diff'),
    `--- a/${m.file}\n+++ b/${m.file}\n@@ 变异 ${m.id}：${m.title}\n${m.append !== undefined ? `+${m.append}` : `-${m.find}\n+${m.replace}`}\n`,
    'utf8',
  );

  let log = '';
  let status = 0;
  try {
    run('pnpm', ['--filter', '@agent-delegate/web', 'build']);
    log = run('node', ['tests/e2e-wave2/m4-polish.mjs'], {
      AD_COLLECT: '1',
      AD_SHOT_DIR: outDir,
    });
  } catch (err) {
    status = 1;
    log = `${err.stdout ?? ''}\n${err.stderr ?? ''}\n${String(err.message ?? err)}`;
  } finally {
    fs.writeFileSync(abs, original, 'utf8');
  }
  fs.writeFileSync(path.join(outDir, 'runner.log'), log, 'utf8');

  const failed = log
    .split('\n')
    .filter((l) => l.startsWith('COLLECT-FAIL'))
    .filter((l) => m.expect.test(l));
  const hitViewports = new Set(
    failed
      .map((l) => /视口 (\d+)/.exec(l)?.[1])
      .filter((v) => typeof v === 'string'),
  );
  const missing = m.viewports.filter((v) => !hitViewports.has(v));
  const verdict = missing.length === 0 ? 'RED-AT-ALL-VIEWPORTS' : `MISSING:${missing.join(',')}`;
  console.log(`[mutation ${m.id}] ${m.title} → ${verdict}（命中 ${failed.length} 条）`);
  fs.writeFileSync(
    path.join(outDir, 'VERDICT.txt'),
    `${m.title}\n${verdict}\n命中断言数：${failed.length}\n命中视口：${[...hitViewports].join(',')}\n`,
    'utf8',
  );
  if (status !== 0 && failed.length === 0) {
    console.log(`[mutation ${m.id}] 运行器异常退出但未命中目标断言，详见 runner.log`);
  }
}

// 恢复后重新构建，确保工作区回到绿态
run('pnpm', ['--filter', '@agent-delegate/web', 'build']);
console.log('mutations done');
