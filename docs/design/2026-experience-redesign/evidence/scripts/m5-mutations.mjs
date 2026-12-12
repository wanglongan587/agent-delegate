#!/usr/bin/env node
// M5 变异验证运行器（可重放）：把实现故意改坏，确认对应契约断言变红（07 反自嗨机制）。
// 用法：
//   node docs/design/2026-experience-redesign/evidence/scripts/m5-mutations.mjs            # 全部
//   node ... m5-mutations.mjs e,f                                                          # 只跑指定变异
//   node ... m5-mutations.mjs --suffix=r2                                                  # 输出到 m5-mutation-<id>-r2（证据只增不改）
//
// 铁律：每个变异**必须可编译**——否则跑的是旧 dist，等于假存活。运行器会在构建失败时
// 直接判 SURVIVED-BUILD-FAILED 并把构建错误写进 runner.log。
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';

const REPO = path.resolve(import.meta.dirname, '../../../../..');
const EVIDENCE = path.join(REPO, 'docs/design/2026-experience-redesign/evidence');

const argv = process.argv.slice(2);
const suffixArg = argv.find((a) => a.startsWith('--suffix='));
const SUFFIX = suffixArg ? suffixArg.slice('--suffix='.length) : '';
const ONLY = argv
  .filter((a) => !a.startsWith('--'))
  .join(',')
  .split(',')
  .filter(Boolean);

/** @type {Array<{id:string,capability:string,title:string,file:string,find:string,replace:string,build:string[],tests:string[],expect:RegExp}>} */
const MUTATIONS = [
  {
    id: 'e',
    capability: '① 卡片持久化',
    title: '被拒时不落 system 卡片消息（重载即丢）',
    file: 'packages/daemon/src/planner/planner-mcp-tools.ts',
    find: `  const cardMessage = deps.messagesRepo.create({
    channelId: input.channelId,`,
    replace: `  const cardMessage = { createdAt: timestamp } as unknown as ReturnType<
    typeof deps.messagesRepo.create
  >; // MUTATION E：不落库
  const __mutatedCardSkipped = ({
    channelId: input.channelId,`,
    build: ['shared', 'daemon'],
    tests: ['packages/daemon/dist/planner/m5-proposal-rejected-card.test.js'],
    expect: /必须恰好写入一条卡片消息/,
  },
  {
    id: 'f',
    capability: '① 卡片持久化',
    title: '卡片 metadata 丢掉冲突对（与事件不同源）',
    file: 'packages/daemon/src/planner/planner-mcp-tools.ts',
    find: `        overlaps: input.overlaps.map((pair) => ({
          subtaskIds: [pair.subtaskIds[0], pair.subtaskIds[1]] as [string, string],
          paths: pair.paths.map((p) => [p[0], p[1]] as [string, string]),
        })),`,
    replace: `        overlaps: [], // MUTATION F：卡片与事件不同源`,
    build: ['shared', 'daemon'],
    tests: ['packages/daemon/dist/planner/m5-proposal-rejected-card.test.js'],
    expect: /metadata 与事件载荷同一组冲突对|deepEqual|overlaps/,
  },
  {
    id: 'g',
    capability: '① 前端卡片',
    title: '历史卡仍声称「需要你」（superseded 被忽略）',
    file: 'packages/web/src/client/components/stream/PlanProposalRejectedCard.tsx',
    find: `{superseded ? <Badge>历史记录</Badge> : <Badge variant="warning">需要你</Badge>}`,
    replace: `{<Badge variant="warning">需要你</Badge>}`,
    build: ['shared', 'web'],
    tests: ['packages/web/dist/m5-proposal-card.test.js'],
    expect: /降级为历史记录/,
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

function buildAll(pkgs) {
  for (const pkg of pkgs) {
    // 必须干净重建：tsc -b 的增量信息会把「同一秒内改过的源文件」判为最新，
    // 导致变异跑在旧 dist 上 = 假存活（变异 g 首轮就是这样 SURVIVED 的）。
    fs.rmSync(path.join(REPO, 'packages', pkg, 'dist'), { recursive: true, force: true });
    fs.rmSync(path.join(REPO, 'packages', pkg, 'tsconfig.client.tsbuildinfo'), { force: true });
    run('pnpm', ['--filter', `@agent-delegate/${pkg}`, 'run', 'build']);
  }
}

for (const m of MUTATIONS) {
  if (ONLY.length > 0 && !ONLY.includes(m.id)) continue;
  const abs = path.join(REPO, m.file);
  const original = fs.readFileSync(abs, 'utf8');
  const eol = original.includes('\r\n') ? '\r\n' : '\n';
  const find = m.find.replace(/\n/g, eol);
  const replace = m.replace.replace(/\n/g, eol);
  if (!original.includes(find)) {
    throw new Error(`变异 ${m.id}：找不到锚点（实现已变，变异失效）`);
  }
  fs.writeFileSync(abs, original.replace(find, replace), 'utf8');

  const outDir = path.join(EVIDENCE, `m5-mutation-${m.id}${SUFFIX ? `-${SUFFIX}` : ''}`);
  fs.mkdirSync(outDir, { recursive: true });
  fs.writeFileSync(
    path.join(outDir, 'mutation.diff'),
    `--- a/${m.file}\n+++ b/${m.file}\n@@ ${m.capability} · ${m.title}\n-${m.find}\n+${m.replace}\n`,
    'utf8',
  );

  let log = '';
  let buildFailed = false;
  try {
    buildAll(m.build);
  } catch (err) {
    buildFailed = true;
    log += `BUILD FAILED（变异不可编译 = 假存活）\n${err.stdout ?? ''}\n${err.stderr ?? ''}\n`;
  }
  if (!buildFailed) {
    try {
      log += run('node', ['--disable-warning=ExperimentalWarning', '--test', ...m.tests]);
    } catch (err) {
      log += `${err.stdout ?? ''}\n${err.stderr ?? ''}`;
    }
  }
  fs.writeFileSync(abs, original, 'utf8');

  fs.writeFileSync(path.join(outDir, 'runner.log'), log, 'utf8');
  // 红判据：某个 ✖ 用例的**失败块**（用例名 + 其后 14 行断言原文）命中 expect。
  // （只看单行会漏掉「用例名不含断言文本」的情况——e 变体首轮就是被这个误判成 SURVIVED。）
  const lines = log.split('\n');
  const red = [];
  for (let i = 0; i < lines.length; i += 1) {
    if (!lines[i].includes('✖')) continue;
    const block = lines.slice(i, i + 15).join('\n');
    if (m.expect.test(block)) {
      red.push(lines[i].trim());
    }
  }
  const verdict = buildFailed ? 'SURVIVED-BUILD-FAILED' : red.length > 0 ? 'RED' : 'SURVIVED';
  console.log(`[mutation ${m.id}] ${m.capability} · ${m.title} → ${verdict}（命中 ${red.length} 条）`);
  fs.writeFileSync(
    path.join(outDir, 'VERDICT.txt'),
    `${m.capability}\n${m.title}\n${verdict}\n命中断言：${red.join(' | ') || '(无)'}\n`,
    'utf8',
  );
}

// 恢复后重建，确保工作区回到绿态
buildAll(['shared', 'daemon', 'web']);
console.log('mutations done');
