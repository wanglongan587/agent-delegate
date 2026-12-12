#!/usr/bin/env node
// M5 ① 变异验证：把实现故意改坏，确认契约断言变红（07 §7 / 反自嗨机制）。
// 用法：node docs/design/2026-experience-redesign/evidence/scripts/m5-overlap-mutations.mjs
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';

const REPO = path.resolve(import.meta.dirname, '../../../../..');
const EVIDENCE = path.join(REPO, 'docs/design/2026-experience-redesign/evidence');

const MUTATIONS = [
  {
    id: 'a',
    title: '求交退化为「只比完全相等」（目录包含文件不再判重叠）',
    file: 'packages/shared/src/mcp/allow-path-overlap.ts',
    find: 'return na === nb || na.startsWith(`${nb}/`) || nb.startsWith(`${na}/`);',
    replace: 'return na === nb; // MUTATION A',
    expect: /目录包含文件算重叠|目录 vs 文件|src\/engine（含/,
  },
  {
    id: 'b',
    title: '去掉「串行不判重叠」的依赖判断（串行也被拒）',
    file: 'packages/shared/src/mcp/allow-path-overlap.ts',
    find: `      if (ancestors.get(a.id)?.has(b.id) === true || ancestors.get(b.id)?.has(a.id) === true) {
        continue;
      }`,
    replace: '      // MUTATION B：不再跳过串行对',
    expect: /串行（有依赖关系）不算重叠|传递依赖|串行（dependsOn）/,
  },
  {
    id: 'c',
    title: '删掉 update_plan_dag 的重叠检查（可绕过计划期拦截）',
    file: 'packages/daemon/src/planner/planner-mcp-tools.ts',
    find: '      const dagOverlaps = findAllowPathOverlaps(resulting);',
    replace: '      const dagOverlaps: never[] = []; // MUTATION C',
    expect: /新增子任务与现有子任务并行重叠/,
  },
  {
    id: 'd',
    title: '被拒时不发布 plan.proposal_rejected 事件（前端拿不到上屏依据）',
    file: 'packages/daemon/src/planner/planner-mcp-tools.ts',
    // 注意：必须保持可编译（否则测试跑的是旧 dist = 假存活）。
    // 把「发布」换成「构造但不发布」，类型收窄上下文不变。
    find: `        deps.eventBus.publish({
          event_type: 'plan.proposal_rejected',
          workspace_id: channel.workspaceId,`,
    replace: `        const __mutatedNotPublished = ({
          event_type: 'plan.proposal_rejected',
          workspace_id: channel.workspaceId,`,
    expect: /发布 plan\.proposal_rejected 事件/,
  },
];

function run(cmd, args) {
  return execFileSync(cmd, args, {
    cwd: REPO,
    encoding: 'utf8',
    stdio: ['ignore', 'pipe', 'pipe'],
    maxBuffer: 64 * 1024 * 1024,
    shell: process.platform === 'win32',
  });
}

const ONLY = (process.argv[2] ?? '').split(',').filter(Boolean);
for (const m of MUTATIONS) {
  if (ONLY.length > 0 && !ONLY.includes(m.id)) continue;
  const abs = path.join(REPO, m.file);
  const original = fs.readFileSync(abs, 'utf8');
  const eol = original.includes('\r\n') ? '\r\n' : '\n';
  const find = m.find.replace(/\n/g, eol);
  const replace = m.replace.replace(/\n/g, eol);
  if (!original.includes(find)) {
    throw new Error(`变异 ${m.id}：找不到锚点`);
  }
  fs.writeFileSync(abs, original.replace(find, replace), 'utf8');

  const outDir = path.join(EVIDENCE, `m5-mutation-${m.id}`);
  fs.mkdirSync(outDir, { recursive: true });
  fs.writeFileSync(
    path.join(outDir, 'mutation.diff'),
    `--- a/${m.file}\n+++ b/${m.file}\n@@ ${m.title}\n-${m.find}\n+${m.replace}\n`,
    'utf8',
  );

  let log = '';
  try {
    run('pnpm', ['--filter', '@agent-delegate/shared', 'run', 'build']);
    run('pnpm', ['--filter', '@agent-delegate/daemon', 'run', 'build']);
    log = run('node', [
      '--disable-warning=ExperimentalWarning',
      '--test',
      'packages/shared/dist/mcp/allow-path-overlap.test.js',
      'packages/daemon/dist/planner/m5-allow-path-overlap.test.js',
    ]);
  } catch (err) {
    log = `${err.stdout ?? ''}\n${err.stderr ?? ''}`;
  } finally {
    fs.writeFileSync(abs, original, 'utf8');
  }
  fs.writeFileSync(path.join(outDir, 'runner.log'), log, 'utf8');

  const red = log.split('\n').filter((l) => l.includes('✖') && m.expect.test(l));
  const verdict = red.length > 0 ? 'RED' : 'SURVIVED';
  console.log(`[mutation ${m.id}] ${m.title} → ${verdict}（命中 ${red.length} 条）`);
  fs.writeFileSync(
    path.join(outDir, 'VERDICT.txt'),
    `${m.title}\n${verdict}\n命中断言：${red.join(' | ') || '(无)'}\n`,
    'utf8',
  );
}

// 恢复后重建，确保工作区回到绿态
run('pnpm', ['--filter', '@agent-delegate/shared', 'run', 'build']);
run('pnpm', ['--filter', '@agent-delegate/daemon', 'run', 'build']);
console.log('mutations done');
