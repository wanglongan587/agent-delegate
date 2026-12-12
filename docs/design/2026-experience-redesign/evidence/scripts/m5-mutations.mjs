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

/**
 * @type {Array<{id:string,capability:string,title:string,file?:string,find?:string,replace?:string,edits?:Array<{file:string,find:string,replace:string}>,build:string[],tests:string[],expect:RegExp}>}
 */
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
  {
    id: 'h',
    capability: '② 事件 readiness',
    title: '进入 ready_to_merge 的事件不带 readiness（mainAhead 只在 /review 里）',
    file: 'packages/daemon/src/planner/planner-mcp-tools.ts',
    find: `          ...(eventReadiness !== undefined ? { readiness: eventReadiness } : {}),`,
    replace: `          ...(false ? { readiness: eventReadiness } : {}), // MUTATION H`,
    build: ['shared', 'daemon'],
    tests: ['packages/daemon/dist/planner/m5-plan-readiness.test.js'],
    expect: /进入 ready_to_merge 时事件带/,
  },
  {
    id: 'i',
    capability: '③ hunk 跳过语义',
    title: '合入时不保留集成工作树（被拒 hunk 等于被丢弃）',
    file: 'packages/daemon/src/planner/plan-service.ts',
    find: `        retainIntegrationWorktree = true;`,
    replace: `        retainIntegrationWorktree = false; // MUTATION I`,
    build: ['daemon'],
    tests: ['packages/daemon/dist/server/m5-hunk-rerun.test.js'],
    expect: /重跑验证|工作树/,
  },
  {
    id: 'j',
    capability: '③ hunk 跳过语义',
    title: '跳过变丢弃：把被拒 hunk 从集成工作树里也 reverse-apply 掉',
    edits: [
      {
        file: 'packages/daemon/src/planner/worktree-manager.ts',
        find: `    readonly patchText: string;
    readonly commitMessage?: string;
  }): Promise<{ deliveryHeadSha: string }> {`,
        replace: `    readonly patchText: string;
    readonly commitMessage?: string;
    readonly integrationWorktreePath?: string | null; // MUTATION J
  }): Promise<{ deliveryHeadSha: string }> {`,
      },
      {
        file: 'packages/daemon/src/planner/worktree-manager.ts',
        find: `      const sha = (await this.execGitOrThrow(tmpDir, ['rev-parse', '--verify', 'HEAD'])).trim();
      return { deliveryHeadSha: sha };`,
        replace: `      const sha = (await this.execGitOrThrow(tmpDir, ['rev-parse', '--verify', 'HEAD'])).trim();
      if (input.integrationWorktreePath != null) {
        // MUTATION J：跳过变丢弃——被拒 hunk 也从集成工作树里消失。
        await this.execGit(input.integrationWorktreePath, [
          'apply',
          '--reverse',
          '--whitespace=nowarn',
          patchFile,
        ]);
      }
      return { deliveryHeadSha: sha };`,
      },
      {
        file: 'packages/daemon/src/planner/plan-service.ts',
        find: `          integrationHeadSha,
          patchText,
        });`,
        replace: `          integrationHeadSha,
          patchText,
          integrationWorktreePath: plan.integrationWorktreePath, // MUTATION J
        });`,
      },
    ],
    build: ['daemon'],
    tests: ['packages/daemon/dist/server/m5-hunk-rerun.test.js'],
    expect: /重跑验证|markers=11/,
  },
  {
    id: 'k',
    capability: '⑤ 导演写侧',
    title: '导演指令被当成普通用户消息 → 触发回合',
    file: 'packages/daemon/src/group/group-service.ts',
    find: `    const shouldTrigger = !isDirector && input.triggerTurnLoop !== false && participants.length > 0;`,
    replace: `    const shouldTrigger = input.triggerTurnLoop !== false && participants.length > 0; // MUTATION K`,
    build: ['shared', 'daemon'],
    tests: ['packages/daemon/dist/group/m5-director.test.js'],
    expect: /不触发回合|场外指令不得开启回合|导演指令不得触发回合/,
  },
  {
    id: 'l',
    capability: '⑤ 导演写侧',
    title: '信封不标场外（metadata.offstage 缺失）',
    edits: [
      {
        file: 'packages/daemon/src/group/group-service.ts',
        find: `          ...(isDirector ? { offstage: true } : {}),
          ...(mentionedAgentIds.length > 0 ? { mentionedAgentIds } : {}),
          ...(mentionedSkillIds.length > 0 ? { mentionedSkillIds } : {}),
        },
        createdAt: this.now(),`,
        replace: `          ...(mentionedAgentIds.length > 0 ? { mentionedAgentIds } : {}),
          ...(mentionedSkillIds.length > 0 ? { mentionedSkillIds } : {}),
        },
        createdAt: this.now(), // MUTATION L`,
      },
      {
        file: 'packages/daemon/src/group/group-service.ts',
        find: `        ...(isDirector ? { offstage: true } : {}),
        ...(mentionedAgentIds.length > 0 ? { mentionedAgentIds } : {}),
        ...(mentionedSkillIds.length > 0 ? { mentionedSkillIds } : {}),
      },
      createdAt: now,`,
        replace: `        ...(mentionedAgentIds.length > 0 ? { mentionedAgentIds } : {}),
        ...(mentionedSkillIds.length > 0 ? { mentionedSkillIds } : {}),
      },
      createdAt: now, // MUTATION L`,
      },
    ],
    build: ['shared', 'daemon'],
    tests: ['packages/daemon/dist/group/m5-director.test.js'],
    expect: /信封必须标场外/,
  },
  {
    id: 'm',
    capability: '④ 房间调性',
    title: '三种调性的提示词分支退化为同一份（可区分性失效）',
    file: 'packages/daemon/src/group/delta-envelope.ts',
    find: `    case 'debate':
      return [
        'Room mode: debate (adversarial). Do NOT agree by default. You must take the opposing side of the previous speaker or of the proposal, name the strongest objection, and give the concrete evidence for it.',
        'Explicit agreement is only allowed after you have named a concrete objection that the other side has already answered. Agreement without a prior objection is a failure of this mode.',
      ];`,
    replace: `    case 'debate':
      return [
        // MUTATION M：对抗模式退化成共识模式的同一份指令
        'Room mode: consensus. Aim to converge on a decision: state your position, then explicitly agree wherever the evidence supports it, and name what is still open.',
      ];`,
    build: ['daemon'],
    tests: ['packages/daemon/dist/group/m5-room-mode.test.js'],
    expect: /三种调性必须产生三份不同的指令|可区分/,
  },
  {
    id: 'n',
    capability: '⑦ 移动端',
    title: '去掉 CSRF 守卫（缺自定义头 / 跨站 Origin 也放行）',
    file: 'packages/daemon/src/mobile/mobile-server.ts',
    find: `  const guardWrite = (req: import('node:http').IncomingMessage): string | null => {
    if (req.headers['x-mobile-client'] !== '1') return 'MISSING_CLIENT_HEADER';`,
    replace: `  const guardWrite = (req: import('node:http').IncomingMessage): string | null => {
    // MUTATION N：不再要求自定义头
    if (req.headers['x-mobile-client'] === 'never') return 'MISSING_CLIENT_HEADER';`,
    build: ['daemon'],
    tests: ['packages/daemon/dist/mobile/m5-mobile.test.js'],
    expect: /CSRF|MISSING_CLIENT_HEADER|缺自定义头/,
  },
  {
    id: 'o',
    capability: '⑦ 移动端',
    title: '移动端接受主 daemon token（越权面）',
    file: 'packages/daemon/src/mobile/mobile-server.ts',
    find: `    if (options.daemonToken !== undefined && constantTimeEqualsSafe(presented, options.daemonToken)) {
      return null;
    }`,
    replace: `    if (options.daemonToken !== undefined && constantTimeEqualsSafe(presented, options.daemonToken)) {
      return presented; // MUTATION O：主 token 被当成移动端凭据
    }`,
    build: ['daemon'],
    tests: ['packages/daemon/dist/mobile/m5-mobile.test.js'],
    expect: /主 daemon token/,
  },
  {
    id: 'p',
    capability: '⑦ 移动端',
    title: 'token 永不过期（短时效失效）',
    file: 'packages/daemon/src/mobile/pairing.ts',
    find: `    if (this.nowMs() > state.expiresAtMs) return false;`,
    replace: `    if (state.expiresAtMs < 0) return false; // MUTATION P：永不过期`,
    build: ['daemon'],
    tests: ['packages/daemon/dist/mobile/m5-mobile.test.js'],
    expect: /过期 token 必须失效|过期必须失效/,
  },
  {
    id: 'q',
    capability: 'P1-2 还原冲突覆盖',
    title: '活路径还原不再带 expectedSha（外部改动检测失效）',
    file: 'packages/web/src/client/components/layout/RightWorkbench.tsx',
    find: `        ...(expectedSha !== undefined ? { expectedSha } : {}),`,
    replace: `        ...(expectedSha !== undefined && expectedSha === 'never' ? { expectedSha } : {}), // MUTATION Q`,
    build: ['web'],
    tests: ['packages/web/dist/m5-revert-conflict.test.js'],
    expect: /还原请求带 expectedSha/,
  },
  {
    id: 'r',
    capability: 'P1-2 还原冲突覆盖',
    title: '409 REVERT_CONFLICT 不再当冲突处理（UI 可能误翻转 / 不刷新）',
    file: 'packages/web/src/client/components/layout/RightWorkbench.tsx',
    find: `      const isRevertConflict =
        err instanceof ApiClientError && (err.code === 'REVERT_CONFLICT' || err.status === 409);`,
    replace: `      const isRevertConflict = err instanceof ApiClientError && err.status === 599; // MUTATION R`,
    build: ['web'],
    tests: ['packages/web/dist/m5-revert-conflict.test.js'],
    expect: /冲突/,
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
  const edits = m.edits ?? [{ file: m.file, find: m.find, replace: m.replace }];
  const originals = new Map();
  for (const e of edits) {
    const abs = path.join(REPO, e.file);
    const original = fs.readFileSync(abs, 'utf8');
    const eol = original.includes('\r\n') ? '\r\n' : '\n';
    const find = e.find.replace(/\n/g, eol);
    const replace = e.replace.replace(/\n/g, eol);
    if (!original.includes(find)) {
      throw new Error(`变异 ${m.id}：找不到锚点（实现已变，变异失效）：${e.file}`);
    }
    if (!originals.has(abs)) originals.set(abs, original);
    fs.writeFileSync(abs, original.replace(find, replace), 'utf8');
  }

  const outDir = path.join(EVIDENCE, `m5-mutation-${m.id}${SUFFIX ? `-${SUFFIX}` : ''}`);
  fs.mkdirSync(outDir, { recursive: true });
  fs.writeFileSync(
    path.join(outDir, 'mutation.diff'),
    edits
      .map(
        (e) =>
          `--- a/${e.file}\n+++ b/${e.file}\n@@ ${m.capability} · ${m.title}\n-${e.find}\n+${e.replace}\n`,
      )
      .join('\n'),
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
  fs.writeFileSync(path.join(outDir, 'runner.log'), log, 'utf8');
  for (const [abs, original] of originals) {
    fs.writeFileSync(abs, original, 'utf8');
  }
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
