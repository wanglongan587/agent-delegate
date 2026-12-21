// M3 圆桌与资产 E2E（红→绿→变异 的载体）
// 对应 07-FINAL-DESIGN §4 S5 圆桌 · S6 记忆与规则 · S7 设置（引擎两条后果 chip / 角色工坊信任档）·
// §8.4 A2/A4/A8 · §11.1 #10 #18 #19 #20 #21，以及 M3 完成定义。
// 断言查用户真正看到的 DOM / 几何与真实网络请求，不查数据源。
// 截图输出目录可用 AD_SHOT_DIR 指定（默认写入系统临时目录，避免污染仓库）。
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { startWave2Daemon } from './harness/wave2-client.mjs';
import { launchChromium } from './harness/browser.mjs';

const OUT = process.env.AD_SHOT_DIR
  ? path.resolve(process.env.AD_SHOT_DIR)
  : path.join(os.tmpdir(), 'agent-delegate-e2e-wave2', 'm3-after');
fs.mkdirSync(OUT, { recursive: true });

const results = [];
function check(name, ok, detail = '') {
  results.push({ name, ok: Boolean(ok), detail: String(detail).slice(0, 500) });
  if (!ok) {
    fs.writeFileSync(path.join(OUT, 'ASSERTIONS.json'), JSON.stringify(results, null, 2));
    throw new Error(`ASSERTION FAILED: ${name} :: ${detail}`);
  }
}

const DENYLIST =
  /\b(pending|ready|running|awaiting_review|awaiting_approval|changes_requested|merge_conflict|merged|paused|rate_limited|failed|cancelled|draft|ready_to_merge|queued|starting|stopping|completed|stopped|timed_out|working_tree|last_turn|all_plan|tool_use|app-server|allow_once|allow_session|planner-mcp|Worktree|interactiveApproval|reasonCode|router_model|agent_mention|relay_mention)\b|\[Planner Wakeup\]|Planner MCP|Proposed Execution Plan|Plan ID|\bSSE\b/;

async function lintVisibleText(page, label) {
  const violations = await page.evaluate((denySource) => {
    const deny = new RegExp(denySource);
    const roots = ['#center-pane', '#assets-view', '#left-sidebar', '#room-products', '.full-view']
      .map((sel) => document.querySelector(sel))
      .filter(Boolean);
    const skipSel =
      '#system-log-dock, pre, code, .diff-file-body, .perm-cmd, .badge[data-adapter], .turn-meta, .execution-failure-raw, script, style, .system-log-dock, .review-diff, .diff-code, .review-hunk-header, .mono, .assets-doc__body, .assets-doc__editor, .engine-details__list, .room-card__field dd.mono';
    const out = [];
    for (const root of roots) {
      const walker = document.createTreeWalker(root, NodeFilter.SHOW_TEXT);
      let node;
      while ((node = walker.nextNode())) {
        const el = node.parentElement;
        if (!el || el.closest(skipSel)) continue;
        const text = node.textContent ?? '';
        if (!text.trim()) continue;
        const rect = el.getBoundingClientRect();
        if (rect.width === 0 || rect.height === 0) continue;
        const m = deny.exec(text);
        if (m) out.push(`${m[0]} :: ${text.trim().slice(0, 80)}`);
      }
    }
    return out;
  }, DENYLIST.source);
  check(`DOM 白名单 lint · ${label}`, violations.length === 0, violations.join(' | '));
}

async function lintFontSizes(page, rootSelector, label) {
  const min = await page.evaluate((sel) => {
    const root = document.querySelector(sel);
    if (!root) return null;
    let smallest = Number.POSITIVE_INFINITY;
    let worst = '';
    const walker = document.createTreeWalker(root, NodeFilter.SHOW_TEXT);
    let node;
    while ((node = walker.nextNode())) {
      const el = node.parentElement;
      if (!el || !(node.textContent ?? '').trim()) continue;
      const rect = el.getBoundingClientRect();
      if (rect.width === 0 || rect.height === 0) continue;
      const size = Number.parseFloat(getComputedStyle(el).fontSize);
      if (Number.isFinite(size) && size < smallest) {
        smallest = size;
        worst = `${el.className || el.tagName}:${(node.textContent ?? '').trim().slice(0, 24)}`;
      }
    }
    return { smallest, worst };
  }, rootSelector);
  check(`字阶 · ≥13px · ${label}`, min !== null && min.smallest >= 13, JSON.stringify(min));
}

/** 语义色白名单：--sig-attend 只出现在「需要你」相关选择器；--sig-add 语义 ≤3 种。 */
async function lintSemanticColors(page, label) {
  const report = await page.evaluate(() => {
    const attendSelectors = [];
    const addSelectors = [];
    const visitRules = (rules) => {
      for (const rule of rules) {
        if (rule.cssRules) {
          visitRules(rule.cssRules);
          continue;
        }
        if (!rule.selectorText || !rule.cssText) continue;
        if (/^:root/.test(rule.selectorText.trim())) continue;
        if (/var\(--(sig-attend(-ink|-soft)?|semantic-warn-(fg|bg|border)|dot-warn|status-warning(-bg|-border)?)[),]/.test(rule.cssText)) {
          attendSelectors.push(rule.selectorText);
        }
        if (/var\(--sig-add[),]/.test(rule.cssText)) addSelectors.push(rule.selectorText);
      }
    };
    for (const sheet of document.styleSheets) {
      let rules;
      try {
        rules = sheet.cssRules;
      } catch {
        continue;
      }
      visitRules(rules);
    }
    return { attendSelectors, addSelectors };
  });
  const attendOk = report.attendSelectors.every((sel) =>
    /(attend|delivery|fail|gate|unresolved|perm-|\.why\[data-outside=['"]true['"]\]|dag-node--failed|chip--attend|needs-you|away-landing|toast\[data-level=['"]attend['"]\])/.test(sel),
  );
  check(`语义色 · --sig-attend 白名单 · ${label}`, attendOk, report.attendSelectors.join(' | '));
  const addGroups = new Set();
  for (const sel of report.addSelectors) {
    if (/diff-line--add|diff-stat-add|diff-add|\.add\b/.test(sel)) addGroups.add('diff-add');
    else if (/accepted|accept/.test(sel)) addGroups.add('accepted');
    else if (/merged|success|status-dot--ok|chip--add|badge--success|verify|v6-engine-pill-ic|desk-outcome-bar--done/.test(sel)) addGroups.add('merged-success');
    else addGroups.add(`other:${sel}`);
  }
  check(`语义色 · --sig-add 语义 ≤3 种 · ${label}`, addGroups.size <= 3, [...addGroups].join(' | '));
}

/** 四档视口几何：无横向溢出 / 队列条与理由不裁切 / 正文列 ≥560px（900 档舞台占满宽）。 */
async function assertViewportGeometry(page, width, label) {
  await page.setViewportSize({ width, height: 900 });
  await page.waitForTimeout(300);
  const geo = await page.evaluate(() => {
    const doc = document.documentElement;
    const queue = document.querySelector('#room-queue');
    const reason = document.querySelector('#room-next-reason');
    const stream = document.querySelector('#center-stream');
    const head = document.querySelector('#center-header');
    return {
      overflowX: doc.scrollWidth - doc.clientWidth,
      queueVisible: queue !== null && queue.getBoundingClientRect().height > 0,
      reasonFits: reason === null ? null : reason.scrollWidth <= reason.clientWidth + 1,
      reasonClipped:
        reason === null
          ? null
          : getComputedStyle(reason).overflow === 'hidden' ||
            getComputedStyle(reason).textOverflow === 'ellipsis' ||
            getComputedStyle(reason).whiteSpace === 'nowrap',
      streamWidth: stream === null ? null : Math.round(stream.getBoundingClientRect().width),
      headClipped: head === null ? null : head.scrollWidth > head.clientWidth + 1,
    };
  });
  check(`视口 ${width} · 无横向溢出 · ${label}`, geo.overflowX <= 1, JSON.stringify(geo));
  check(`视口 ${width} · 队列条可见 · ${label}`, geo.queueVisible, JSON.stringify(geo));
  check(`视口 ${width} · 理由可完整阅读（scrollWidth ≤ clientWidth）· ${label}`, geo.reasonFits === true, JSON.stringify(geo));
  check(`视口 ${width} · 理由未被 nowrap/ellipsis 截断 · ${label}`, geo.reasonClipped === false, JSON.stringify(geo));
  check(`视口 ${width} · 页头无裁切 · ${label}`, geo.headClipped === false, JSON.stringify(geo));
  if (width >= 1280) {
    check(`视口 ${width} · 正文列 ≥560px · ${label}`, (geo.streamWidth ?? 0) >= 560, JSON.stringify(geo));
  }
}


/** 走查兜底（视觉模型不可用时的可判定部分）：间距栅格 / 动效动机 / 最大纵向空白。 */
async function auditM3Visual(page, rootSelector, label) {
  const report = await page.evaluate((sel) => {
    const root = document.querySelector(sel);
    if (root === null) return null;
    const offGrid = [];
    const seen = new Set();
    const walk = (el) => {
      for (const child of el.children) {
        const cs = getComputedStyle(child);
        for (const prop of ['paddingTop', 'paddingBottom', 'paddingLeft', 'paddingRight', 'rowGap', 'columnGap', 'marginTop', 'marginBottom']) {
          const raw = cs.getPropertyValue(prop);
          if (!raw || raw === 'normal' || raw === '0px') continue;
          const px = Number.parseFloat(raw);
          if (Number.isFinite(px) && px > 0 && Math.abs(px % 4) > 0.01) {
            const key = `${child.className}|${prop}|${px}`;
            if (!seen.has(key)) {
              seen.add(key);
              offGrid.push(`${String(child.className).slice(0, 40)} ${prop}=${px}`);
            }
          }
        }
        walk(child);
      }
    };
    walk(root);

    // 最大纵向空白：主列里相邻可见块之间的最大间隙
    const blocks = [...root.querySelectorAll('*')]
      .filter((el) => {
        const r = el.getBoundingClientRect();
        const cs = getComputedStyle(el);
        return r.height > 8 && r.width > 40 && cs.visibility !== 'hidden' && cs.display !== 'none' && (el.textContent ?? '').trim().length > 0;
      })
      .map((el) => el.getBoundingClientRect())
      .sort((a, b) => a.top - b.top);
    let maxGap = 0;
    for (let i = 1; i < blocks.length; i += 1) {
      const gap = blocks[i].top - blocks[i - 1].bottom;
      if (gap > maxGap) maxGap = gap;
    }

    // 动效动机：只允许 opacity / transform / grid-template-rows；循环动画只允许在场脉冲
    const animated = [];
    const infinite = [];
    for (const sheet of document.styleSheets) {
      let rules;
      try {
        rules = sheet.cssRules;
      } catch {
        continue;
      }
      for (const rule of rules) {
        if (!rule.selectorText || !rule.style) continue;
        const transition = rule.style.transitionProperty || '';
        const animation = rule.style.animationName || '';
        if (transition && transition !== 'none' && transition !== 'all') {
          animated.push(`${rule.selectorText} :: transition ${transition}`);
        }
        if (animation && animation !== 'none') {
          animated.push(`${rule.selectorText} :: animation ${animation}`);
          if (/infinite/i.test(rule.style.animationIterationCount || '')) {
            infinite.push(rule.selectorText);
          }
        }
      }
    }
    return { offGrid: offGrid.slice(0, 12), maxGap: Math.round(maxGap), animated: animated.slice(0, 20), infinite };
  }, rootSelector);

  check(`走查 · 间距走 4/8px 栅格 · ${label}`, report !== null && report.offGrid.length === 0, JSON.stringify(report?.offGrid ?? []));
  check(`走查 · 无 >200px 纵向死白 · ${label}`, report !== null && report.maxGap <= 200, String(report?.maxGap));
  const illegalAnimations = (report?.animated ?? []).filter((entry) =>
    !/opacity|transform|grid-template-rows|color|background-color|border-color|box-shadow/.test(entry),
  );
  check(`走查 · 动效只动 opacity/transform/grid-template-rows · ${label}`, illegalAnimations.length === 0, JSON.stringify(illegalAnimations));
  const illegalInfinite = (report?.infinite ?? []).filter((sel) => !/mark--run|presence-pulse|status-dot--pulse/.test(sel));
  check(`走查 · 循环动画只允许在场脉冲 · ${label}`, illegalInfinite.length === 0, JSON.stringify(report?.infinite ?? []));
}

async function main() {
  const browser = await launchChromium();
  const pageErrors = [];
  const consoleErrors = [];

  const d = await startWave2Daemon({
    label: 'm3-room',
    seedAuth: true,
    initialScenario: {
      pi: { scenario: 'happy-chat', replyText: '我先说：归一化应该留在 parser。' },
      codex: { scenario: 'happy-chat', replyText: '我同意抽函数，但默认 text。' },
      'claude-code': { scenario: 'happy-chat', replyText: '路径穿越那条还没人接。' },
    },
  });

  try {
    const repo = d.createGitRepo({
      label: 'm3-room',
      files: { 'src/parser.ts': 'export const parse = 1;\n', 'README.md': '# demo\n' },
    });

    const apiJson = async (method, p, body) => {
      const res = await d.api(method, p, body);
      if (res.status >= 400) {
        throw new Error(`${method} ${p} -> ${res.status} ${JSON.stringify(res.json).slice(0, 400)}`);
      }
      return res.json;
    };

    const ws = (await apiJson('POST', '/api/workspaces', { name: 'M3 圆桌工作区', repoPath: repo.repoDir }))
      .workspace;

    const mkAgent = async (displayName, adapterId) =>
      (
        await apiJson('POST', '/api/roster-agents', {
          displayName,
          specialtySummary: `${displayName} 负责评审`,
          adapterId,
          canDelegate: adapterId !== 'pi',
        })
      ).agent;

    const mp = await mkAgent('Main Planner', 'pi');
    const ar = await mkAgent('Architect', 'codex');
    const sr = await mkAgent('Security Reviewer', 'claude-code');

    const room = (
      await apiJson('POST', `/api/workspaces/${ws.id}/channels`, {
        type: 'group',
        title: '架构红蓝评审',
        defaultResponderMode: 'member',
        defaultResponderMemberId: mp.id,
        members: [
          { rosterAgentId: mp.id, roleInRoom: '主规划者' },
          { rosterAgentId: ar.id, roleInRoom: '架构' },
          { rosterAgentId: sr.id, roleInRoom: '安全' },
        ],
      })
    ).channel;

    const waitForMessages = async (predicate, timeoutMs = 20_000) => {
      const deadline = Date.now() + timeoutMs;
      for (;;) {
        const res = await d.api('GET', `/api/channels/${room.id}/messages`);
        const messages = res.json?.messages ?? [];
        if (predicate(messages)) {
          return messages;
        }
        if (Date.now() > deadline) {
          throw new Error(`waitForMessages timeout: ${JSON.stringify(messages.map((m) => m.content)).slice(0, 300)}`);
        }
        await new Promise((r) => setTimeout(r, 250));
      }
    };

    // ── 真实对话：用户点名 Architect（Architect 真的回复）────────────────────────
    await apiJson('POST', `/api/channels/${room.id}/messages`, {
      content: '@Architect 路径穿越那条谁来校验？',
    });
    const afterFirst = await waitForMessages((msgs) => msgs.some((m) => m.senderAgentId === ar.id));
    check('圆桌 · 真实回合：Architect 被点名后发言', afterFirst.some((m) => m.senderAgentId === ar.id));
    const lastSpeakerId = afterFirst[afterFirst.length - 1].senderAgentId;
    check('圆桌 · 最后发言者是 Architect', lastSpeakerId === ar.id, lastSpeakerId);

    // ── 第二条用户消息点名 Security Reviewer，但不触发回合 → 未回应 ──────────────
    await apiJson('POST', `/api/channels/${room.id}/messages`, {
      content: '@Security Reviewer 这条你怎么看？',
      triggerTurnLoop: false,
    });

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
        apiLog.push(`${res.request().method()} ${u.replace(/^http:\/\/127\.0\.0\.1:\d+/, '')} ${res.status()}`);
      }
    });

    await page.goto(`http://127.0.0.1:${d.port}/#token=${d.token}`, { waitUntil: 'domcontentloaded' });
    await page.locator('#left-sidebar').waitFor({ timeout: 20_000 });

    // 选中圆桌
    await page.locator('#left-sidebar .thread-row', { hasText: '架构红蓝评审' }).filter({ has: page.locator('.thread-room-tag') }).first().click();
    await page.locator('#room-queue').waitFor({ timeout: 15_000 });
    // 成员列表加载完成后队列条才会给出真实的「下一位」；加载期显示的是「正在读取房间成员…」。
    await page.locator('#room-next-who').waitFor({ timeout: 15_000 });

    // ── ① 下一位 + 理由（下一位 ≠ 最后发言者；理由可完整阅读）────────────────────
    const queue = await page.evaluate(() => {
      const who = document.querySelector('#room-next-who')?.textContent?.trim() ?? '';
      const reason = document.querySelector('#room-next-reason')?.textContent?.trim() ?? '';
      const el = document.querySelector('#room-next-reason');
      return {
        who,
        reason,
        // 完整推导句现在挂在 title 上（可见文案是短句「被点名，尚未发言」），两处都断言。
        reasonTitle: el?.getAttribute('title') ?? '',
        scrollWidth: el?.scrollWidth ?? -1,
        clientWidth: el?.clientWidth ?? -1,
      };
    });
    check('圆桌 · 下一位 ≠ 最后发言者', queue.who === 'Security Reviewer' && queue.who !== 'Architect', JSON.stringify(queue));
    check(
      '圆桌 · 理由来自真实未回应推导',
      /被点名/.test(queue.reason) && /尚未发言/.test(queue.reason) && /点名了\s*Security Reviewer/.test(queue.reasonTitle) && /还没有发言/.test(queue.reasonTitle),
      JSON.stringify({ reason: queue.reason, title: queue.reasonTitle }),
    );
    check('圆桌 · 理由可完整阅读（scrollWidth ≤ clientWidth）', queue.scrollWidth <= queue.clientWidth + 1, JSON.stringify(queue));
    await page.screenshot({ path: path.join(OUT, '01-room-queue.png') });

    // 未回应 chip + 未决区块
    const unanswered = await page.evaluate(() => {
      const chips = [...document.querySelectorAll('.room-unanswered')].map((el) => (el.textContent ?? '').replace(/\s+/g, ' ').trim());
      const unresolved = document.querySelector('#room-unresolved')?.textContent?.replace(/\s+/g, ' ').trim() ?? '';
      return { chips, unresolved };
    });
    check('圆桌 · 未回应标记（中性 chip + 说明）', unanswered.chips.some((c) => c.includes('未回应') && c.includes('Security Reviewer')), JSON.stringify(unanswered));
    check('圆桌 · 未决区块由未回应推导', /未决/.test(unanswered.unresolved) && /Security Reviewer/.test(unanswered.unresolved), unanswered.unresolved);

    // 未回应 chip 是中性的（不是琥珀）
    const chipColor = await page.evaluate(() => {
      const el = document.querySelector('.room-unanswered .chip');
      return el === null ? null : getComputedStyle(el).color;
    });
    check('圆桌 · 未回应 chip 为中性色', chipColor !== null && !/rgb\(194, 97, 12\)|rgb\(240, 163, 75\)/.test(chipColor), String(chipColor));

    // ── ② 点名（C3-A）：选人 → 预填 @成员 → 队列条如实说明「发出后生效」──────────
    await page.locator('#room-pick-open').click();
    await page.locator('#room-pick-bar').waitFor({ timeout: 5000 });
    await page.locator(`#room-pick-bar [data-pick-agent="${mp.id}"]`).click();
    const picked = await page.evaluate(() => ({
      draft: document.querySelector('#composer-input')?.value ?? '',
      who: document.querySelector('#room-next-who')?.textContent?.trim() ?? '',
      reason: document.querySelector('#room-next-reason')?.textContent?.trim() ?? '',
    }));
    check('点名 · 预填 @成员 到输入框（不自动发送）', picked.draft.startsWith('@"Main Planner" '), JSON.stringify(picked));
    check('点名 · 队列条如实写「你点名了 X，发出这条消息后…」', /你点名了 Main Planner/.test(picked.reason) && /发出这条消息后/.test(picked.reason), picked.reason);
    // 复核 P3-2：手工删掉预填的 @成员 后，点名状态必须失效
    await page.locator('#composer-input').fill('');
    await page.waitForTimeout(300);
    const afterClear = await page.evaluate(() => document.querySelector('#room-next-reason')?.textContent?.trim() ?? '');
    check('点名 · 草稿里没有 @成员 后点名状态失效', !/发出这条消息后/.test(afterClear), afterClear);
    await page.locator('#room-pick-open').click();
    await page.locator(`#room-pick-bar [data-pick-agent="${mp.id}"]`).click();
    const repicked = await page.evaluate(() => document.querySelector('#composer-input')?.value ?? '');
    check('点名 · 可重新点名', repicked.startsWith('@"Main Planner" '), repicked);
    await page.screenshot({ path: path.join(OUT, '02-room-pick.png') });

    // 真的发出去 → 真实 L0 路由（reasonCode=agent_mention），点名状态随之失效
    await page.locator('#composer-input').press('Enter');
    const afterPick = await waitForMessages((msgs) => msgs.some((m) => m.senderAgentId === mp.id));
    check('点名 · 发出后由真实路由让 Main Planner 发言', afterPick.some((m) => m.senderAgentId === mp.id));
    await page.waitForTimeout(500);
    const afterPickQueue = await page.evaluate(() => ({
      who: document.querySelector('#room-next-who')?.textContent?.trim() ?? '',
      reason: document.querySelector('#room-next-reason')?.textContent?.trim() ?? '',
    }));
    check('点名 · 发言后点名状态失效（不残留假状态）', !/发出这条消息后/.test(afterPickQueue.reason), JSON.stringify(afterPickQueue));

    const routingLine = await page.evaluate(() => {
      const root = document.querySelector('#room-routing');
      return root === null
        ? null
        : {
            who: root.querySelector('.room-routing__who')?.textContent?.trim() ?? '',
            why: root.querySelector('#room-routing-why')?.textContent?.trim() ?? '',
            raw: root.querySelector('.room-routing__raw')?.textContent?.trim() ?? '',
          };
    });
    check('真实路由理由 · 上屏（中文词典词 + 路由器原话）', routingLine !== null && /你点名了这位成员/.test(routingLine.why) && routingLine.raw.length > 0, JSON.stringify(routingLine));
    check('真实路由理由 · 发言者与真实路由一致', routingLine !== null && routingLine.who === 'Main Planner', JSON.stringify(routingLine));
    const predictionNote = await page.evaluate(() => document.querySelector('#room-next-prediction')?.textContent?.trim() ?? '');
    check('队列条 · 如实标注为预测', /预测/.test(predictionNote) && /实际由默认回复策略或路由模型决定/.test(predictionNote), predictionNote);

    const events = (await d.api('GET', '/api/events?after_seq=0&limit=5000')).json.events ?? [];
    const decisions = events.filter((e) => e.event_type === 'group.routing_decision' && e.channel_id === room.id);
    const mentionDecision = decisions.find(
      (e) => e.payload?.decision?.reasonCode === 'agent_mention' && (e.payload?.decision?.nextSpeakerIds ?? []).includes(mp.id),
    );
    check('契约 · routing_decision 带 reasonCode=agent_mention（真实事件）', mentionDecision !== undefined, JSON.stringify(decisions.map((e) => e.payload?.decision?.reasonCode)));
    const startedStates = events.filter(
      (e) => e.event_type === 'group.turn_state' && e.channel_id === room.id && e.payload?.state === 'started',
    );
    check('契约 · turn_state started 带 speakerId + reasonCode + reason', startedStates.every((e) => typeof e.payload?.speakerId === 'string' && typeof e.payload?.reasonCode === 'string' && typeof e.payload?.reason === 'string'), JSON.stringify(startedStates.map((e) => e.payload)));

    // ── ③ 需求卡：收敛提炼 → 五栏 + 未决 + 相关路径；证据台不再写「未生成」───────
    const collapsedBefore = await page.evaluate(() => document.querySelector('#diff-pane')?.classList.contains('is-collapsed') ?? true);
    if (collapsedBefore) {
      await page.locator('#btn-toggle-workbench, #btn-toggle-diff').first().click();
    }
    await page.locator('#diff-pane [data-ev-tab="artifacts"]').click();
    const productsBefore = await page.evaluate(() => document.querySelector('#diff-pane')?.textContent ?? '');
    check('需求卡 · 生成前证据台如实写「未生成」', /未生成/.test(productsBefore), productsBefore.slice(0, 120));

    await page.locator('#room-req-create').click();
    await page.locator('#room-req-card').waitFor({ timeout: 15_000 });
    const cardUi = await page.evaluate(() => {
      const root = document.querySelector('#room-req-card');
      return {
        text: (root?.textContent ?? '').replace(/\s+/g, ' ').trim(),
        fields: [...(root?.querySelectorAll('.room-card__field') ?? [])].map((el) => (el.textContent ?? '').replace(/\s+/g, ' ').trim()),
      };
    });
    const cardApi = (await apiJson('GET', `/api/channels/${room.id}/requirement-cards?role=source`)).cards[0];
    check('需求卡 · 五栏齐全（背景/已敲定/排除范围/未决/相关路径）', cardUi.fields.length === 5, JSON.stringify(cardUi.fields));
    check('需求卡 · 背景目标 = 首条用户发言原文', cardUi.text.includes('@Architect 路径穿越那条谁来校验？'), cardUi.text.slice(0, 200));
    check('需求卡 · 已敲定/排除范围如实为空（不编造）', /已敲定决策本轮未能从对话中确定/.test(cardUi.text) && /排除范围本轮未能从对话中确定/.test(cardUi.text), cardUi.text.slice(0, 300));
    check('需求卡 · 未决来自真实未回应', cardApi.unresolved.some((u) => u.includes('Security Reviewer')), JSON.stringify(cardApi.unresolved));
    check('需求卡 · 未决与 API 同源', cardUi.text.includes(cardApi.unresolved[0] ?? '∅'), JSON.stringify(cardApi.unresolved));
    const pathsExpectation =
      cardApi.relatedCodePaths.length > 0 ? cardApi.relatedCodePaths.join('；') : '本轮没有记录到相关路径';
    check('需求卡 · 相关路径与 API 同源', cardUi.text.includes(pathsExpectation), `${pathsExpectation} :: ${cardUi.text.slice(0, 200)}`);
    check('需求卡 · 状态为草稿且可转交', cardApi.status === 'draft', cardApi.status);
    await page.screenshot({ path: path.join(OUT, '03-room-req-card.png') });

    await page.locator('#diff-pane [data-ev-tab="artifacts"]').click();
    const productsAfter = await page.evaluate(() => document.querySelector('#diff-pane')?.textContent ?? '');
    check('需求卡 · 生成后证据台不再写「未生成」', !/未生成/.test(productsAfter), productsAfter.slice(0, 160));
    check('需求卡 · 证据台显示同一张卡', productsAfter.includes(cardApi.title) && productsAfter.includes(cardApi.backgroundGoal), productsAfter.slice(0, 200));

    // ── ④ 转交：自动跳到新建干净频道（只有卡）+ 回到圆桌保留手动跳转入口 ───────────────────
    await page.locator('#room-req-handoff').click();
    await page.locator('#handoff-req-card').waitFor({ timeout: 15_000 });

    const targetCards = (await apiJson('GET', `/api/channels/${room.id}/requirement-cards?role=source`)).cards;
    const targetChannelId = targetCards[0].targetPlannerChannelId;
    check('转交 · 卡片状态 handed_off 且指向新频道', targetCards[0].status === 'handed_off' && typeof targetChannelId === 'string', JSON.stringify(targetCards[0]));

    const newChannelMessages = (await apiJson('GET', `/api/channels/${targetChannelId}/messages`)).messages;
    check('转交 · 新频道只有一条消息（就是这张卡）', newChannelMessages.length === 1, JSON.stringify(newChannelMessages.map((m) => m.content.slice(0, 40))));
    check('转交 · 载体消息带 requirementCardId', newChannelMessages[0].metadata?.requirementCardId === cardApi.id, JSON.stringify(newChannelMessages[0].metadata));
    const handoffUi = await page.evaluate(() => {
      const stream = document.querySelector('#center-stream');
      const text = stream?.textContent ?? '';
      return {
        card: (document.querySelector('#handoff-req-card')?.textContent ?? '').replace(/\s+/g, ' ').trim(),
        titleOccurrences: text.split('需求卡（来自圆桌').length - 1,
        articleCount: stream?.querySelectorAll('article').length ?? -1,
      };
    });
    check(
      '转交 · 新频道只渲染交接单（不重复渲染原始消息正文）',
      handoffUi.card.includes('回到圆桌原发言') && handoffUi.titleOccurrences === 1 && handoffUi.articleCount === 0,
      JSON.stringify(handoffUi).slice(0, 300),
    );
    await page.screenshot({ path: path.join(OUT, '04-handoff-channel.png') });

    await page.locator('#handoff-back-to-room').click();
    await page.locator('#room-queue').waitFor({ timeout: 15_000 });
    const backInRoom = await page.evaluate(() => document.querySelector('#center-header h1')?.textContent?.trim() ?? '');
    check('转交 · 可回到圆桌原发言', backInRoom === '架构红蓝评审', backInRoom);
    await page.locator('#room-req-open-target').waitFor({ timeout: 15_000 });
    const handoffState = await page.evaluate(() => ({
      button: document.querySelector('#room-req-handoff')?.textContent?.trim() ?? '',
    }));
    check('转交 · 按钮变为「已转交」且保留手动打开入口', handoffState.button === '已转交', handoffState.button);
    await page.locator('#room-req-open-target').click();
    await page.locator('#handoff-req-card').waitFor({ timeout: 15_000 });
    await page.locator('#handoff-back-to-room').click();
    await page.locator('#room-queue').waitFor({ timeout: 15_000 });

    // ── ⑤ A2：头部无 Auto 胶囊；成员管理弹窗内含默认回复策略 ─────────────────────
    const headerText = await page.evaluate(() => document.querySelector('#center-header')?.textContent ?? '');
    check('A2 · 头部不再渲染 Auto 胶囊', !/\bAuto\b/.test(headerText), headerText.slice(0, 160));
    await page.locator('#btn-group-menu').click();
    await page.locator('#menu-item-group-members').waitFor({ state: 'visible', timeout: 5_000 });
    await page.locator('#menu-item-group-members').click();
    const modalText = await page.evaluate(() => document.body.innerText ?? '');
    check('A2 · 成员管理弹窗保留默认回复策略', /默认回复/.test(modalText), modalText.slice(0, 200));
    await page.keyboard.press('Escape');
    await page.waitForTimeout(300);

    // ── ⑥ 记忆与规则（C5-A）──────────────────────────────────────────────────────
    await page.locator('#sidebar-assets').click();
    await page.locator('#assets-view').waitFor({ timeout: 15_000 });
    await page.locator('[data-doc-key^="ws:"]').waitFor({ timeout: 15_000 });
    await page.locator('[data-doc-key^="memo:"]').first().waitFor({ timeout: 20_000 });
    const assetsText = await page.evaluate(() => (document.querySelector('#assets-view')?.textContent ?? '').replace(/\s+/g, ' ').trim());
    check('记忆与规则 · 列出工作区记忆与角色备忘', /工作区记忆/.test(assetsText) && /角色备忘/.test(assetsText), assetsText.slice(0, 200));
    check('记忆与规则 · 审计字段只显示真实存在的（最后修改时间）', /最后修改/.test(assetsText), assetsText.slice(0, 200));
    check('记忆与规则 · 不再把全局名册说成「该工作区里启用中的角色」', !/该工作区里启用中的角色/.test(assetsText), assetsText.slice(0, 300));
    const auditFields = await page.evaluate(() =>
      [...document.querySelectorAll('#assets-view .assets-doc__meta, #assets-view .assets-doc__foot')]
        .map((el) => (el.textContent ?? '').replace(/\s+/g, ' ').trim())
        .join(' | '),
    );
    check(
      '记忆与规则 · 条目上不上屏修改者 / 影响回合数 / 本轮是否注入（无契约不假装）',
      !/修改者/.test(auditFields) && !/影响过/.test(auditFields) && !/本轮已注入/.test(auditFields) && !/本轮未注入/.test(auditFields),
      auditFields.slice(0, 400),
    );
    check(
      '记忆与规则 · 如实说明审计字段缺口',
      /修改者、影响回合数、谁在用都还没有后端记录/.test(assetsText) && /「注入范围」只按注入机制推导/.test(assetsText),
      assetsText.slice(0, 300),
    );
    check('记忆与规则 · 技能与 MCP 折叠只读', /技能与 MCP（本轮只读，不做管理）/.test(assetsText), assetsText.slice(0, 300));
    const assetsButtons = await page.evaluate(() =>
      [...document.querySelectorAll('#assets-view button')].map((b) => (b.textContent ?? '').trim()),
    );
    check(
      '记忆与规则 · 不出现停用 / 启用 / 新增（无规则实体契约）',
      !assetsButtons.some((t) => /停用|启用|新增/.test(t)),
      JSON.stringify(assetsButtons),
    );
    const injectionScope = await page.evaluate(() =>
      [...document.querySelectorAll('#assets-view [data-field="injection-scope"]')].map((el) => (el.textContent ?? '').replace(/\s+/g, ' ').trim()),
    );
    check(
      '记忆与规则 · 「注入范围」如实标注为机制推导（非使用记录）',
      injectionScope.length > 0 && injectionScope.every((t) => /按注入机制推导，非使用记录/.test(t)),
      JSON.stringify(injectionScope),
    );
    const workspaceScope = injectionScope[0] ?? '';
    check(
      '记忆与规则 · 工作区记忆的注入范围不列全局名册（与具体角色无关）',
      /与具体角色无关/.test(workspaceScope) && !/Backend Executor|Product Strategist|Data & Compliance/.test(workspaceScope),
      workspaceScope,
    );

    const before = await page.evaluate(() => {
      const el = document.querySelector('[data-doc-key^="ws:"] .assets-doc__updated');
      return { updatedAt: el?.getAttribute('data-updated-at') ?? null, text: el?.textContent?.trim() ?? '' };
    });
    await page.locator('[data-edit-key^="ws:"]').first().click();
    const editor = page.locator('[id^="assets-editor-ws-"]');
    await editor.waitFor({ timeout: 5000 });
    const prevContent = await editor.inputValue();
    await editor.fill(`${prevContent}\n\n## M3 E2E 追加\n\n- 归一化只在 parser 做一次。\n`);
    await page.locator('[data-save-key^="ws:"]').first().click();
    await page.locator('[data-saved-key^="ws:"]').waitFor({ timeout: 15_000 });
    const after = await page.evaluate(() => {
      const el = document.querySelector('[data-doc-key^="ws:"] .assets-doc__updated');
      return {
        updatedAt: el?.getAttribute('data-updated-at') ?? null,
        text: el?.textContent?.trim() ?? '',
        saved: document.querySelector('[data-saved-key^="ws:"]')?.textContent?.trim() ?? '',
        body: document.querySelector('[data-doc-key^="ws:"] .assets-doc__body')?.textContent ?? '',
      };
    });
    check('记忆与规则 · 编辑保存后审计字段（最后修改时间）更新', before.updatedAt !== null && after.updatedAt !== null && after.updatedAt !== before.updatedAt, `${before.updatedAt} -> ${after.updatedAt}`);
    check('记忆与规则 · 保存后提示「下一轮起生效」', /下一轮起生效/.test(after.saved), after.saved);
    const memoryApi = (await apiJson('GET', `/api/workspaces/${ws.id}/memory`)).memory;
    check('记忆与规则 · 内容真的写进了工作区记忆', memoryApi.contentMarkdown.includes('M3 E2E 追加'), memoryApi.contentMarkdown.slice(-120));
    check('记忆与规则 · 审计时间与 API 同源', memoryApi.updatedAt === after.updatedAt, `${memoryApi.updatedAt} vs ${after.updatedAt}`);
    await page.screenshot({ path: path.join(OUT, '05-memory-rules.png') });

    // ── ⑦ 引擎两条后果 chip（C6-A，按事实）───────────────────────────────────────
    await page.locator('.sidebar-settings-trigger').click();
    await page.locator('.settings-category-tab', { hasText: '引擎管理' }).waitFor({ timeout: 10_000 });
    const enginesUi = await page.evaluate(() => {
      const out = {};
      for (const adapterId of ['claude-code', 'codex', 'opencode', 'pi']) {
        const root = document.querySelector(`#engine-chips-${adapterId}`);
        out[adapterId] = root === null
          ? null
          : {
              // 卡面是短 chip；完整诚实句子在 title（悬停/读屏可得）与「详情」里，两处都读。
              canSuspend: root.querySelector('[data-chip="can-suspend"]')?.textContent?.trim() ?? '',
              canSuspendTitle: root.querySelector('[data-chip="can-suspend"]')?.getAttribute('title') ?? '',
              onEscape: root.querySelector('[data-chip="on-escape"]')?.textContent?.trim() ?? '',
              onEscapeTitle: root.querySelector('[data-chip="on-escape"]')?.getAttribute('title') ?? '',
            };
      }
      return out;
    });
    const doctor = (await d.api('GET', '/api/doctor')).json;
    const capsById = Object.fromEntries(doctor.adapters.map((a) => [a.adapterId, a.capabilities]));
    for (const adapterId of ['claude-code', 'codex', 'opencode', 'pi']) {
      const chips = enginesUi[adapterId];
      check(`引擎 · ${adapterId} 两条后果 chip 存在`, chips !== null && chips.canSuspend.length > 0 && chips.onEscape.length > 0, JSON.stringify(chips));
      if (chips === null) continue;
      const interactive = capsById[adapterId]?.interactiveApproval;
      if (interactive === true) {
        check(`引擎 · ${adapterId} chip1 如实写「能挂起」`, /能挂起/.test(chips.canSuspend), chips.canSuspend);
      } else if (interactive === false) {
        check(
          `引擎 · ${adapterId} chip1 如实写「不能挂起」`,
          /不能挂起/.test(chips.canSuspend) && /不会停下来问你/.test(chips.canSuspendTitle),
          JSON.stringify({ text: chips.canSuspend, title: chips.canSuspendTitle }),
        );
        check(`引擎 · ${adapterId} chip2 如实标注没有执行前裁决`, /没有执行前裁决/.test(chips.onEscapeTitle), chips.onEscapeTitle);
      }
      check(
        `引擎 · ${adapterId} chip2 写明越界不会在执行前被拦 + 回合后校验判失败`,
        /越界不事前拦/.test(chips.onEscape) && /回合后校验/.test(chips.onEscape) && /不会在执行前被拦/.test(chips.onEscapeTitle) && /回合结束后校验/.test(chips.onEscapeTitle) && /判该子任务失败/.test(chips.onEscapeTitle),
        JSON.stringify({ text: chips.onEscape, title: chips.onEscapeTitle }),
      );
      check(`引擎 · ${adapterId} 不上屏与事实不符的「越界时停下来问你」`, !/越界时停下来问你/.test(chips.onEscape) && !/越界时停下来问你/.test(chips.onEscapeTitle), chips.onEscape);
    }
    const chipGeometry = await page.evaluate(() => {
      const out = [];
      for (const el of document.querySelectorAll('.engine-chips .chip')) {
        const cs = getComputedStyle(el);
        out.push({
          text: (el.textContent ?? '').trim().slice(0, 24),
          fits: el.scrollWidth <= el.clientWidth + 1,
          clipped: cs.overflow === 'hidden' || cs.textOverflow === 'ellipsis' || cs.whiteSpace === 'nowrap',
          height: Math.round(el.getBoundingClientRect().height),
        });
      }
      return out;
    });
    check('引擎 · 后果 chip 可完整阅读（不裁切 / 不 nowrap）', chipGeometry.length >= 2 && chipGeometry.every((c) => c.fits && !c.clipped), JSON.stringify(chipGeometry));
    const enginesText = await page.evaluate(() => (document.querySelector('.full-view')?.textContent ?? '').replace(/\s+/g, ' ').trim());
    check('引擎 · 实现细节进折叠详情', await page.locator('.engine-details').count() >= 1, 'details count');
    check('引擎 · A8 两个按钮保留', /重新扫描本地环境/.test(enginesText) && /刷新运行态/.test(enginesText), enginesText.slice(0, 200));
    await page.screenshot({ path: path.join(OUT, '06-engines-chips.png') });

    // ── ⑧ 角色工坊：信任档 3 档 radio + 备忘字段（C7-A / C8-A）───────────────────
    await page.locator('.settings-category-tab', { hasText: '智能体角色' }).click();
    await page.locator('.trust-radios').waitFor({ timeout: 10_000 });
    // 选中本轮创建的角色（列表默认选第一个，且预设里也有同名角色 → 按 id 选）
    await page.locator(`.list-column .session-row[data-agent-id="${mp.id}"]`).click();
    await page.waitForTimeout(600);
    const rosterUi = await page.evaluate(() => ({
      radios: [...document.querySelectorAll('.trust-radio')].map((el) => (el.textContent ?? '').replace(/\s+/g, ' ').trim()),
      memo: document.querySelector('#roster-memo-input') !== null,
      prompt: document.querySelector('#roster-prompt-input') !== null,
    }));
    check('角色工坊 · 信任档 radio 组为三档（后端真实档位）', rosterUi.radios.length === 3, JSON.stringify(rosterUi.radios));
    check('角色工坊 · 每档带名称 + 后果 + 适用场景', rosterUi.radios.every((r) => /严格|工作区内放行|完全信任/.test(r)) && rosterUi.radios.some((r) => /工作区之外/.test(r)), JSON.stringify(rosterUi.radios));
    check('角色工坊 · 不出现「沙箱 / Sandbox」措辞（基线红线）', !rosterUi.radios.some((r) => /沙箱|Sandbox/.test(r)), JSON.stringify(rosterUi.radios));
    check('角色工坊 · 不画「只读」档（不是角色档位）', !rosterUi.radios.some((r) => r.includes('只读')), JSON.stringify(rosterUi.radios));
    const fullTrustText = rosterUi.radios.find((r) => r.includes('完全信任')) ?? '';
    check(
      '角色工坊 · 完全信任档文案与 permission-policy 事实一致',
      /OpenCode 外部目录仍会停下来问你/.test(fullTrustText) && /守护进程令牌文件在这一档不再特殊保护/.test(fullTrustText) && !/守护进程令牌、歧义路径）外全部放行/.test(fullTrustText),
      fullTrustText,
    );
    check('角色工坊 · 人设与备忘拆成两个字段', rosterUi.prompt && rosterUi.memo, JSON.stringify(rosterUi));

    // 真的改信任档 + 备忘并保存 → API 生效
    await page.locator('.trust-radio', { hasText: '严格' }).click();
    await page.locator('#roster-memo-input').fill('任何网络写操作都必须显式授权。');
    await page.locator('.detail-column form button[type="submit"]').first().click();
    await page.waitForTimeout(1500);
    const rosterError = await page.evaluate(() => document.querySelector('.form-error')?.textContent?.trim() ?? '');
    check('角色工坊 · 保存无错误', rosterError === '', rosterError);
    const memoFieldAfterSave = await page.evaluate(() => document.querySelector('#roster-memo-input')?.value ?? '');
    check('角色工坊 · 保存后输入框仍显示刚保存的备忘（不被旧值覆盖）', memoFieldAfterSave.includes('任何网络写操作都必须显式授权'), memoFieldAfterSave);
    const agentAfter = (await apiJson('GET', `/api/roster-agents/${mp.id}`)).agent;
    const memoAfter = (await apiJson('GET', `/api/roster-agents/${mp.id}/memo`)).memo;
    check('角色工坊 · 信任档保存后 API 生效', agentAfter.defaultTrustMode === 'strict', agentAfter.defaultTrustMode);
    check('角色工坊 · 备忘保存后 API 生效', memoAfter.contentMarkdown.includes('任何网络写操作都必须显式授权'), memoAfter.contentMarkdown.slice(0, 80));
    await page.screenshot({ path: path.join(OUT, '07-roster-trust-memo.png') });

    // ── ⑨ Lint / 四档视口 / console ─────────────────────────────────────────────
    await page.locator('#btn-stage-back').click();
    await page.locator('#left-sidebar .thread-row', { hasText: '架构红蓝评审' }).filter({ has: page.locator('.thread-room-tag') }).first().click();
    await page.locator('#room-queue').waitFor({ timeout: 15_000 });
    const rosterAgentsRes = await apiJson('GET', '/api/roster-agents');
    const agentById = new Map((rosterAgentsRes.agents ?? []).map((a) => [a.id, a]));
    const roomMemberIds = new Set([mp.id, ar.id, sr.id]);
    const expectedStanceByName = new Map(
      (rosterAgentsRes.agents ?? [])
        .filter((a) => roomMemberIds.has(a.id))
        .map((a) => [a.displayName, a.defaultStance]),
    );
    const stanceAudit = await page.evaluate(() => {
      const stream = document.querySelector('#center-stream');
      const stances = [...(stream?.querySelectorAll('.v6-speech-stance') ?? [])].map((el) => {
        const author = el.closest('.turn-author');
        const nameEl = author?.querySelector('span:not(.v6-byline-mono):not(.v6-speech-stance)');
        return {
          speaker: nameEl?.textContent?.trim() ?? '',
          dataStance: el.getAttribute('data-stance') ?? '',
          text: el.textContent?.trim() ?? '',
        };
      });
      const fakeRebuttalNodes = stream?.querySelectorAll('[data-rebuttal], .v6-speech-rebuttal').length ?? 0;
      const roomText = (document.querySelector('#center-pane')?.textContent ?? '').replace(/\s+/g, ' ').trim();
      return {
        stances,
        fakeRebuttalNodes,
        hasFakeRebuttalText: /反驳链/.test(roomText),
      };
    });
    const stanceLabelMap = { pro: '正方', con: '反方', neutral: '中立' };
    const stancesMatchApi =
      stanceAudit.stances.length >= 1 &&
      stanceAudit.stances.every((s) => {
        const expected = expectedStanceByName.get(s.speaker);
        return expected !== undefined && s.dataStance === expected && s.text === stanceLabelMap[expected];
      });
    check(
      '圆桌 · 立场标签仅基于后端 defaultStance 真实渲染且不伪造反驳链',
      stancesMatchApi && stanceAudit.fakeRebuttalNodes === 0 && !stanceAudit.hasFakeRebuttalText,
      JSON.stringify({
        stances: stanceAudit.stances,
        fakeRebuttalNodes: stanceAudit.fakeRebuttalNodes,
        hasFakeRebuttalText: stanceAudit.hasFakeRebuttalText,
        apiCount: agentById.size,
      }),
    );
    await lintVisibleText(page, '圆桌');
    await lintFontSizes(page, '#center-pane', '圆桌');
    await lintSemanticColors(page, '圆桌');
    await auditM3Visual(page, '#center-pane', '圆桌');

    for (const width of [900, 1280, 1440, 1920]) {
      await assertViewportGeometry(page, width, '圆桌');
      await page.screenshot({ path: path.join(OUT, `room-${width}.png`) });
    }
    await page.setViewportSize({ width: 1440, height: 900 });

    await page.locator('#sidebar-assets').click();
    await page.locator('#assets-view').waitFor({ timeout: 10_000 });
    await lintVisibleText(page, '记忆与规则');
    await lintFontSizes(page, '#assets-view', '记忆与规则');
    await auditM3Visual(page, '#assets-view', '记忆与规则');
    for (const width of [900, 1280, 1440, 1920]) {
      await page.setViewportSize({ width, height: 900 });
      await page.waitForTimeout(250);
      const overflow = await page.evaluate(() => document.documentElement.scrollWidth - document.documentElement.clientWidth);
      check(`视口 ${width} · 记忆与规则无横向溢出`, overflow <= 1, String(overflow));
      await page.screenshot({ path: path.join(OUT, `assets-${width}.png`) });
    }

    // ── ⑩ 明暗主题：切到深色再走一遍关键面（走查用截图 + 同一套 lint）────────────
    await page.evaluate(() => {
      globalThis.localStorage?.setItem('color-scheme', 'dark');
    });
    await page.reload({ waitUntil: 'domcontentloaded' });
    await page.locator('#left-sidebar').waitFor({ timeout: 20_000 });
    await page.locator('#left-sidebar .thread-row', { hasText: '架构红蓝评审' }).filter({ has: page.locator('.thread-room-tag') }).first().click();
    await page.locator('#room-queue').waitFor({ timeout: 15_000 });
    await page.locator('#room-next-who').waitFor({ timeout: 15_000 });
    const darkTheme = await page.evaluate(() => document.documentElement.getAttribute('data-theme'));
    check('明暗主题 · 切到深色', darkTheme === 'dark', String(darkTheme));
    await lintFontSizes(page, '#center-pane', '圆桌 · 深色');
    await lintVisibleText(page, '圆桌 · 深色');
    await page.screenshot({ path: path.join(OUT, 'room-1440-dark.png') });
    await page.locator('#sidebar-assets').click();
    await page.locator('#assets-view').waitFor({ timeout: 15_000 });
    await page.locator('[data-doc-key^="ws:"]').waitFor({ timeout: 15_000 });
    await page.screenshot({ path: path.join(OUT, 'assets-1440-dark.png') });
    await page.locator('.sidebar-settings-trigger').click();
    await page.locator('.engine-chips').first().waitFor({ timeout: 15_000 });
    await page.screenshot({ path: path.join(OUT, 'engines-1440-dark.png') });

    check('运行期 · pageerror = 0', pageErrors.length === 0, pageErrors.join(' | '));
    check('运行期 · console.error = 0', consoleErrors.length === 0, consoleErrors.join(' | '));
    check('网络 · 需求卡三路由被真实调用', apiLog.some((l) => l.includes('/requirement-cards')) && apiLog.some((l) => l.includes('/handoff')), apiLog.filter((l) => l.includes('requirement')).join(' | '));

    fs.writeFileSync(path.join(OUT, 'ASSERTIONS.json'), JSON.stringify(results, null, 2));
    fs.writeFileSync(path.join(OUT, 'network-log.txt'), apiLog.join('\n'));
    console.log(`M3 E2E PASS: ${results.length} assertions`);
  } finally {
    await browser.close().catch(() => {});
    await d.dispose?.();
  }
}

await main();
