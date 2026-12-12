// M5 后端契约补洞 · 验收 E2E（红→绿→变异 的载体）
// 对应 07-FINAL-DESIGN §6 失败态（计划期拦）/ §7 最小契约（plan 事件带 mainAhead、conflictFiles）
// / §11.1 #6（同一交付在各处显示同一组数字）/ §4 S5（调性、导演本轮不上屏）/ P5（内部文本不上屏）。
// 断言查用户真正看到的 DOM 与真实网络请求，不查数据源。
// 截图输出目录可用 AD_SHOT_DIR 指定（默认 evidence/m5-after）；冻结目录只增不改。
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { startWave2Daemon } from './harness/wave2-client.mjs';
import { launchChromium } from './harness/browser.mjs';

const REPO_ROOT = path.resolve(import.meta.dirname, '../..');
const OUT = process.env.AD_SHOT_DIR
  ? path.resolve(process.env.AD_SHOT_DIR)
  : path.join(REPO_ROOT, 'docs/design/2026-experience-redesign/evidence/m5-after');
fs.mkdirSync(OUT, { recursive: true });

const results = [];
function check(name, ok, detail = '') {
  results.push({ name, ok: Boolean(ok), detail: String(detail).slice(0, 600) });
  if (!ok) {
    fs.writeFileSync(path.join(OUT, 'ASSERTIONS.json'), JSON.stringify(results, null, 2));
    throw new Error(`ASSERTION FAILED: ${name} :: ${detail}`);
  }
}

const VIEWPORTS = [900, 1280, 1440, 1920];
const INTERNAL_TEXT =
  /\b(allow_paths_overlap|proposal_rejected|ALLOW_PATHS_OVERLAP|planProposalRejected|awaiting_approval|ready_to_merge|working_tree|all_plan)\b|\{|\}|"|\[/;

/** 07 §11.1 #21：卡片里所有可见文字对最近的不透明背景 ≥ 4.5:1（明暗都查）。 */
async function lintCardContrast(page, label) {
  const violations = await page.evaluate(() => {
    const parse = (c) => {
      const m = /rgba?\(([^)]+)\)/.exec(c);
      if (m === null) return null;
      const parts = m[1].split(',').map((v) => Number.parseFloat(v.trim()));
      return { r: parts[0], g: parts[1], b: parts[2], a: parts[3] ?? 1 };
    };
    const lum = ({ r, g, b }) => {
      const f = (v) => {
        const s = v / 255;
        return s <= 0.03928 ? s / 12.92 : ((s + 0.055) / 1.055) ** 2.4;
      };
      return 0.2126 * f(r) + 0.7152 * f(g) + 0.0722 * f(b);
    };
    const bgOf = (el) => {
      let node = el;
      while (node !== null) {
        const bg = parse(getComputedStyle(node).backgroundColor);
        if (bg !== null && bg.a >= 0.99) return bg;
        node = node.parentElement;
      }
      return { r: 255, g: 255, b: 255, a: 1 };
    };
    const out = [];
    const card = document.querySelector('.proposal-rejected-card');
    if (card === null) return out;
    const walker = document.createTreeWalker(card, NodeFilter.SHOW_TEXT);
    for (let n = walker.nextNode(); n !== null; n = walker.nextNode()) {
      const text = (n.textContent ?? '').trim();
      if (text.length === 0) continue;
      const el = n.parentElement;
      if (el === null) continue;
      const style = getComputedStyle(el);
      if (style.visibility === 'hidden' || style.display === 'none') continue;
      const fg = parse(style.color);
      if (fg === null) continue;
      const bg = bgOf(el);
      const l1 = lum(fg);
      const l2 = lum(bg);
      const ratio = (Math.max(l1, l2) + 0.05) / (Math.min(l1, l2) + 0.05);
      if (ratio < 4.5) {
        out.push(`${text.slice(0, 24)} :: ${ratio.toFixed(2)}:1`);
      }
    }
    return out;
  });
  check(`对比度 ≥4.5:1 · ${label}`, violations.length === 0, violations.join(' | '));
}

async function lintVisibleText(page, label) {
  const text = await page.locator('#center-stream').innerText();
  const m = INTERNAL_TEXT.exec(text);
  check(`P5 · 内部文本不上屏 · ${label}`, m === null, m === null ? '' : `命中 ${m[0]}`);
}

async function main() {
  const d = await startWave2Daemon({ label: 'm5-contracts', seedAuth: true });
  const repo = d.createGitRepo({
    label: 'm5-contracts',
    files: {
      'src/engine/parser.ts': Array.from({ length: 20 }, (_, i) => `export const line${i + 1} = ${i + 1};`).join('\n'),
      'src/other.ts': 'export const other = 1;\n',
    },
  });

  const apiJson = async (method, p, body) => {
    const res = await d.api(method, p, body);
    if (res.status >= 400) {
      throw new Error(`${method} ${p} -> ${res.status} ${JSON.stringify(res.json).slice(0, 300)}`);
    }
    return res.json;
  };

  const browser = await launchChromium();
  const pageErrors = [];
  const consoleErrors = [];
  try {
    const context = await browser.newContext({ viewport: { width: 1440, height: 900 } });
    const page = await context.newPage();
    const apiLog = [];
    page.on('pageerror', (err) => pageErrors.push(String(err)));
    page.on('console', (msg) => {
      if (msg.type() === 'error') consoleErrors.push(msg.text());
    });
    page.on('response', (res) => {
      const u = res.url();
      if (u.includes('/api/')) {
        apiLog.push(`${res.request().method()} ${u.replace(/^https?:\/\/127\.0\.0\.1:\d+/, '')} ${res.status()}`);
      }
    });

    await page.goto(`http://127.0.0.1:${d.port}/#token=${d.token}`, { waitUntil: 'domcontentloaded' });
    await page.locator('#first-run').waitFor({ timeout: 20_000 });
    await page.locator('#btn-firstrun-paste').click();
    await page.locator('input.mono').first().fill(repo.repoDir);
    await page.locator('button[type="submit"], .modal button.btn--primary').first().click();
    await page.waitForTimeout(1500);

    const ws = (await apiJson('GET', '/api/workspaces')).workspaces[0];
    const roster = (await apiJson('GET', '/api/roster-agents')).agents;
    const planner = roster.find((a) => a.id === 'preset_main_planner');
    const worker = (await apiJson('POST', '/api/roster-agents', { displayName: '执行者', adapterId: 'codex' })).agent;

    // ── ① 提案被拦卡：两个子任务的 allowPaths 交叠 → 计划期拦 ──────────────────
    d.setScenario({
      'claude-code': {
        scenario: 'planner-mcp',
        proposePlan: {
          title: '归一化重构',
          summary: '把行尾归一化收敛到 parser。',
          subtasks: [
            {
              id: 'st_a',
              title: '改 parser',
              prompt: '[scenario:worktree-edit] [edit:src/engine/parser.ts] [content:export const line1 = 2;] 改 parser',
              assigneeRosterId: worker.id,
              allowPaths: ['src/engine'],
            },
            {
              id: 'st_b',
              title: '也改 parser',
              prompt: '[scenario:worktree-edit] [edit:src/engine/parser.ts] [content:export const line2 = 2;] 也改 parser',
              assigneeRosterId: worker.id,
              allowPaths: ['src/engine/parser.ts'],
            },
          ],
        },
      },
      default: { scenario: 'worktree-edit' },
    });

    const ch1 = (
      await apiJson('POST', `/api/workspaces/${ws.id}/channels`, {
        type: 'planner',
        title: '重叠提案',
        plannerAgentId: planner.id,
      })
    ).channel;

    await page.reload({ waitUntil: 'domcontentloaded' });
    await page.waitForTimeout(1500);
    await page.getByText('重叠提案', { exact: false }).first().click();
    await page.waitForTimeout(500);
    await apiJson('POST', `/api/channels/${ch1.id}/messages`, { content: '出一份执行计划' });

    await page.locator('.proposal-rejected-card').first().waitFor({ timeout: 45_000 });
    const cardText = await page.locator('.proposal-rejected-card').first().innerText();
    check('① 卡片标题「提案被拦」', cardText.includes('提案被拦'), cardText.slice(0, 200));
    check('① 冲突对文案（07 §6）', /st_a 与 st_b 都会碰 src\/engine（含 src\/engine\/parser\.ts）/.test(cardText), cardText.slice(0, 300));
    check('① 计划没有创建', cardText.includes('没有创建'), cardText.slice(0, 300));
    for (const label of ['合并', '串行化', '缩小允许路径']) {
      check(`① 三动作 · ${label}`, (await page.locator('.proposal-rejected-card button', { hasText: label }).count()) > 0);
    }
    check('① 不做直接编辑 DAG 的 UI（无输入框）', (await page.locator('.proposal-rejected-card input, .proposal-rejected-card textarea').count()) === 0);
    check('① 卡片带「需要你」', cardText.includes('需要你'), cardText.slice(0, 200));
    await lintVisibleText(page, '提案被拦卡');
    await lintCardContrast(page, '提案被拦卡 · 浅色');
    await page.evaluate(() => {
      document.documentElement.dataset.theme = 'dark';
    });
    await page.waitForTimeout(200);
    await lintCardContrast(page, '提案被拦卡 · 深色');
    await page.evaluate(() => {
      document.documentElement.dataset.theme = 'light';
    });

    // 事件契约：plan.proposal_rejected 真的发出
    const events1 = (await apiJson('GET', '/api/events?after_seq=0&limit=500')).events;
    const rejected = events1.filter((e) => e.event_type === 'plan.proposal_rejected');
    check('① 事件 plan.proposal_rejected 已发出', rejected.length >= 1, String(events1.length));
    const payload1 = rejected[0].payload;
    check('① 事件载荷含冲突对', Array.isArray(payload1.overlaps) && payload1.overlaps.length === 1, JSON.stringify(payload1).slice(0, 200));

    // 重载后仍在（卡片持久化）
    await page.reload({ waitUntil: 'domcontentloaded' });
    await page.waitForTimeout(2000);
    await page.getByText('重叠提案', { exact: false }).first().click();
    await page.locator('.proposal-rejected-card').first().waitFor({ timeout: 20_000 });
    const afterReload = await page.locator('.proposal-rejected-card').first().innerText();
    check('① 重载后卡片仍在', afterReload.includes('提案被拦') && afterReload.includes('st_a 与 st_b'), afterReload.slice(0, 200));

    // 动作 = 发指令给规划者（真实网络请求）
    const before = apiLog.length;
    await page.locator('.proposal-rejected-card button', { hasText: '串行化' }).first().click();
    await page.waitForTimeout(1500);
    const posted = apiLog.slice(before).some((l) => l.startsWith('POST /api/channels/') && l.includes('/messages'));
    check('① 动作把指令发给规划者（POST /messages）', posted, apiLog.slice(before).join(' | '));
    // 指令以真实用户消息出现在线程里（不是直接改 DAG）
    const threadAfterAction = await page.locator('#center-stream').innerText();
    check('① 指令作为用户消息出现在线程里', threadAfterAction.includes('串行执行') && threadAfterAction.includes('重新出计划'), threadAfterAction.slice(0, 400));

    // 规划者照着指令又提了一次（仍重叠）→ 旧卡降级为历史记录，新卡继续「需要你」
    await page.locator('.proposal-rejected-card').nth(1).waitFor({ timeout: 45_000 });
    const oldCard = await page.locator('.proposal-rejected-card').first().innerText();
    const newCard = await page.locator('.proposal-rejected-card').nth(1).innerText();
    check('① 旧卡降级为历史记录（不再声称需要你）', oldCard.includes('历史记录') && !oldCard.includes('需要你'), oldCard.slice(0, 200));
    check('① 旧卡不再渲染动作', (await page.locator('.proposal-rejected-card').first().locator('button').count()) === 0);
    check('① 新卡仍是「需要你」', newCard.includes('需要你'), newCard.slice(0, 200));
    // （「已发送 / 它仍可能再提一次重叠的提案」的文案由组件单测覆盖；E2E 里规划者回得太快，
    //   卡片已降级为历史记录，这里如实只断言可稳定观察的部分。）

    // 历史卡降级：新的提案之后旧卡不再声称需要你（等新提案出现后复查）
    // ── ② plan 事件带 readiness + 同源数字 ────────────────────────────────────
    d.setScenario({
      'claude-code': {
        scenario: 'planner-mcp',
        proposePlan: {
          title: '改 other',
          summary: '改 src/other.ts。',
          subtasks: [
            {
              id: 'st_c',
              title: '改 other',
              prompt: '[scenario:worktree-edit] [edit:src/other.ts] [content:export const other = 2; // plan] 改 other',
              assigneeRosterId: worker.id,
              allowPaths: ['src/other.ts'],
              // 拉长验证时间：保证 main 的冲突提交一定落在「进入待验收」之前（事件里的
              // readiness 才是带冲突的那一组数字）。
              verifyCommand: 'node -e "setTimeout(() => process.exit(0), 6000)"',
            },
          ],
        },
      },
      default: { scenario: 'worktree-edit' },
    });

    const ch2 = (
      await apiJson('POST', `/api/workspaces/${ws.id}/channels`, {
        type: 'planner',
        title: '冲突演练',
        plannerAgentId: planner.id,
      })
    ).channel;
    const seqBeforePlan2 = (await apiJson('GET', '/api/events?after_seq=0&limit=1')).latestSeqId;
    await page.reload({ waitUntil: 'domcontentloaded' });
    await page.waitForTimeout(1500);
    await page.getByText('冲突演练', { exact: false }).first().click();
    await page.waitForTimeout(500);
    await apiJson('POST', `/api/channels/${ch2.id}/messages`, { content: '出一份执行计划' });
    await page.getByRole('button', { name: /批准执行计划/ }).waitFor({ timeout: 45_000 });
    await page.getByRole('button', { name: /批准执行计划/ }).click();

    // main 前进并制造冲突（在计划进入待验收之前）
    repo.writeFile('src/other.ts', 'export const other = 999; // main ahead\n');
    repo.git(['add', '-A']);
    repo.git(['commit', '-m', 'main ahead on src/other.ts']);

    let plan2 = null;
    const deadline = Date.now() + 120_000;
    while (Date.now() < deadline) {
      const plans = (await apiJson('GET', `/api/workspaces/${ws.id}/plans`)).plans;
      plan2 = plans.find((p) => p.plannerChannelId === ch2.id) ?? null;
      if (plan2?.status === 'ready_to_merge') break;
      await page.waitForTimeout(1000);
    }
    check('② 计划到达待验收', plan2?.status === 'ready_to_merge', plan2?.status);

    // 分页拉取（事件量可能超过单页上限），只找本计划进入待验收的那一条
    const events2 = [];
    let cursor = seqBeforePlan2;
    for (let page = 0; page < 20; page += 1) {
      const res = await apiJson('GET', `/api/events?after_seq=${cursor}&limit=500`);
      events2.push(...res.events);
      if (res.events.length === 0 || res.latestSeqId === cursor) break;
      cursor = res.events[res.events.length - 1].seq_id ?? res.latestSeqId;
    }
    const readyEvent = events2.find(
      (e) => e.event_type === 'plan.status_changed' && e.payload?.planId === plan2.id && e.payload?.status === 'ready_to_merge',
    );
    check('② 进入待验收的事件存在', readyEvent !== undefined);
    const readiness = readyEvent.payload.readiness;
    check('② 事件带 readiness', readiness !== undefined && typeof readiness.mainAhead === 'number', JSON.stringify(readyEvent.payload).slice(0, 300));
    check('② 事件 mainAhead ≥ 1', readiness.mainAhead >= 1, String(readiness.mainAhead));
    check('② 事件 conflictFiles 含 src/other.ts', readiness.conflictFiles.includes('src/other.ts'), JSON.stringify(readiness.conflictFiles));
    check('② 事件 conflictCheckSupported', readiness.conflictCheckSupported === true);

    const review = await apiJson('GET', `/api/plans/${plan2.id}/review`);
    check(
      '② /review 与事件同一组数字',
      review.mergeReadiness.mainAhead === readiness.mainAhead &&
        JSON.stringify(review.mergeReadiness.conflictFiles) === JSON.stringify(readiness.conflictFiles),
      `${JSON.stringify(review.mergeReadiness)} vs ${JSON.stringify(readiness)}`,
    );

    // UI 三处同源：线程交付卡 / gate 原因 / 收件箱卡
    await page.locator('#plan-delivery-card').waitFor({ timeout: 30_000 });
    const deliveryText = await page.locator('#plan-delivery-card').innerText();
    check('② 线程交付卡显示同一冲突文件', deliveryText.includes('src/other.ts'), deliveryText.slice(0, 400));
    const gateWhy = await page.locator('#plan-delivery-card .gate-why').first().innerText().catch(() => '');
    check('② gate 原因写明冲突文件', gateWhy.includes('src/other.ts'), gateWhy);
    check('② gate 原因与事件同一 mainAhead', gateWhy.includes(`main 已前进 ${readiness.mainAhead} 个 commit`), gateWhy);

    // 证据台（侧栏摘要）与收件箱卡同一组数字
    const summaryText = await page.locator('#plan-changes-summary').innerText().catch(() => '');
    check('② 证据台显示同一冲突文件', summaryText.includes('src/other.ts'), summaryText.slice(0, 300));
    check('② 证据台与事件同一 mainAhead', summaryText.includes(`main 已前进 ${readiness.mainAhead} 个 commit`), summaryText.slice(0, 300));

    await page.keyboard.press('Control+1');
    await page.waitForTimeout(1500);
    const inboxText = await page.locator('#inbox-view').innerText().catch(() => '');
    check('② 收件箱卡显示同一冲突文件', inboxText.includes('src/other.ts'), inboxText.slice(0, 400));
    check('② 收件箱卡写明 main 前进数', inboxText.includes(`main 已前进 ${readiness.mainAhead} 个 commit`), inboxText.slice(0, 400));

    // ── 反向断言：本阶段不上屏的能力没有入口 ──────────────────────────────────
    await page.keyboard.press('Control+2');
    await page.waitForTimeout(800);
    const roomText = await page.locator('body').innerText();
    for (const forbidden of ['调性', 'consensus', 'debate', 'roleplay', '导演', '轮次安全阀']) {
      check(`反向 · 页面无「${forbidden}」控件`, !roomText.includes(forbidden), roomText.slice(0, 300));
    }
    await page.keyboard.press('Control+1');
    await page.waitForTimeout(800);
    const threadText = await page.locator('body').innerText();
    for (const forbidden of ['越界已放行', '已放行', 'autoAllowed', '调性', '导演']) {
      check(`反向 · 线程无「${forbidden}」`, !threadText.includes(forbidden), threadText.slice(0, 300));
    }

    // 收件箱视图同样不得出现「越界已放行」（复核 P2-3：原先只查了线程/圆桌）
    await page.keyboard.press('Control+1');
    await page.waitForTimeout(1200);
    const inboxTextAll = await page.locator('#inbox-view').innerText().catch(() => '');
    for (const forbidden of ['越界已放行', 'autoAllowed', '调性', '导演']) {
      check(`反向 · 收件箱无「${forbidden}」`, !inboxTextAll.includes(forbidden), inboxTextAll.slice(0, 300));
    }

    // ── 视觉走查截图：四档视口 × 明暗（提案被拦卡 + 带冲突的交付卡） ────────────
    // 导航在 1440 宽下做（900 档侧栏折叠，点不到线程标题），再切到目标视口截图。
    for (const target of [
      { name: 'card', channel: '重叠提案', ready: '.proposal-rejected-card' },
      { name: 'delivery', channel: '冲突演练', ready: '#plan-delivery-card' },
    ]) {
      await page.setViewportSize({ width: 1440, height: 900 });
      await page.getByText(target.channel, { exact: false }).first().click();
      await page.locator(target.ready).last().waitFor({ timeout: 20_000 });
      for (const width of VIEWPORTS) {
        for (const theme of ['light', 'dark']) {
          await page.setViewportSize({ width, height: 900 });
          await page.evaluate((t) => {
            document.documentElement.dataset.theme = t;
          }, theme);
          await page.waitForTimeout(400);
          await page.screenshot({ path: path.join(OUT, `${target.name}-${width}-${theme}.png`) });
        }
      }
    }

    check('运行期无 pageerror', pageErrors.length === 0, pageErrors.join(' | '));
    check('运行期无 console.error', consoleErrors.length === 0, consoleErrors.join(' | '));

    fs.writeFileSync(path.join(OUT, 'ASSERTIONS.json'), JSON.stringify(results, null, 2));
    fs.writeFileSync(path.join(OUT, 'network-log.txt'), `${apiLog.join('\n')}\n`, 'utf8');
    console.log(`M5 E2E: ${results.length}/${results.length} assertions passed`);
  } finally {
    await browser.close();
    await d.dispose?.();
  }
}

await main();
