// Run after pnpm -r build. Set AD_READING_EVIDENCE to keep screenshots and layout measurements.
import assert from 'node:assert/strict';
import { DatabaseSync } from 'node:sqlite';
import fs from 'node:fs';
import path from 'node:path';
import { pathToFileURL } from 'node:url';
import { launchChromium } from './harness/browser.mjs';
import { startWave2Daemon, REPO_ROOT } from './harness/wave2-client.mjs';

const design = path.join(REPO_ROOT, 'docs/design/2026-experience-redesign');
const evidence = process.env.AD_READING_EVIDENCE;
const title = '渲染管线重构';
const userText = '把这次重构拆成可并行的子任务，出一份执行计划。';
const report = {};

async function seed(d) {
  const api = async (method, route, body) => {
    const res = await fetch(d.baseUrl + '/api/' + route, {
      method, headers: { Authorization: 'Bearer ' + d.token, 'Content-Type': 'application/json' },
      body: JSON.stringify(body),
    });
    if (!res.ok) throw new Error(route + ' ' + res.status + ' ' + await res.text());
    return res.json();
  };
  const { repoDir } = d.createGitRepo({ label: 'reading' });
  const { workspace } = await api('POST', 'workspaces', { repoPath: repoDir, name: 'repo' });
  const { agent } = await api('PATCH', 'roster-agents/preset_main_planner', { enabled: true });
  const { channel } = await api('POST', 'workspaces/' + workspace.id + '/channels', {
    title, type: 'planner', plannerAgentId: agent.id,
  });
  const body = fs.readFileSync(path.join(design, 'V6-PARITY-CHECKLIST.md'), 'utf8')
    .split('```markdown')[1].split('```')[0].trim();
  const timeline = ['src/engine/parser.ts', 'src/engine/render.ts', 'trimEnd', 'docs/ARCHITECTURE.md'].map((summary, i) => ({
    kind: 'tool_call', toolCallId: 'tool-' + i, toolName: i === 2 ? 'Grep' : 'Read',
    category: i === 2 ? 'search' : 'read', summary, targetPaths: i === 2 ? [] : [summary],
    outputPreview: i === 2 ? '2 hits' : 'exit 0', isError: false,
  }));
  const db = new DatabaseSync(path.join(d.stateDir, 'state.sqlite'));
  try {
    const insert = db.prepare('INSERT INTO messages (channel_id,sender_type,sender_agent_id,content,metadata_json,created_at) VALUES (?,?,?,?,?,?)');
    const now = new Date().toISOString();
    insert.run(channel.id, 'user', null, userText, '{}', now);
    insert.run(channel.id, 'agent', agent.id, body, JSON.stringify({
      durationMs: 38000, thinking: '先核对解析阶段的行尾处理，再检查渲染输出和回归用例。',
      timeline: [...timeline, { kind: 'text', text: body }],
      changedFiles: [{ path: 'src/engine/parser.ts', status: 'modified', added: 3, removed: 1 }],
    }), now);
  } finally {
    db.close();
  }
}

async function capture(page, name) {
  await page.evaluate(() => document.fonts.ready);
  await page.mouse.move(1, 1);
  await page.waitForTimeout(300);
  if (evidence) await page.screenshot({ path: path.join(evidence, name + '.png') });
}

function measure(proto) {
  const query = (a, b) => document.querySelector(proto ? a : b);
  const user = query('.user-bubble', '.turn-entry--user');
  const head = query('.byline', '.v6-agent-turn-head');
  const content = query('.prose', '.turn-entry:not(.turn-entry--user) .turn-body .markdown-view');
  const box = el => el.getBoundingClientRect();
  const metrics = el => {
    const s = getComputedStyle(el);
    const { x, y, width, height } = box(el);
    return { x, y, width, height, size: s.fontSize, weight: s.fontWeight, line: s.lineHeight, font: s.fontFamily };
  };
  const [p, p2, p3] = content.querySelectorAll(':scope > p');
  // Group visible characters into lines, including the runs inside <b>/<strong>.
  const lineEnds = [];
  const walker = document.createTreeWalker(p, NodeFilter.SHOW_TEXT);
  const range = document.createRange();
  let lastTop = -Infinity;
  for (let text = walker.nextNode(); text; text = walker.nextNode()) {
    for (let i = 0; i < text.length; i++) {
      range.setStart(text, i);
      range.setEnd(text, i + 1);
      const rect = range.getBoundingClientRect();
      if (!rect.width || !text.data[i].trim()) continue;
      if (rect.top - lastTop > 10) lineEnds.push('');
      lastTop = rect.top;
      lineEnds[lineEnds.length - 1] = text.data[i];
    }
  }
  return {
    lineEnds,
    user: metrics(user), userText: metrics(proto ? user : user.querySelector('p')), head: metrics(head), first: metrics(p), second: metrics(p2),
    strong: metrics(p.querySelector('strong,b')), code: metrics(p2.querySelector('code')),
    heading: metrics(content.querySelector('h3')), table: metrics(content.querySelector('table')),
    file: metrics(query('.filecard', '.v6-filecard')),
    input: metrics(query('.composer', '.composer-shell-main')),
    submit: metrics(query('.send-btn', '.composer-primary-cta')),
    headGap: box(p).top - box(head).bottom, turnGap: box(head).top - box(user).bottom,
    paragraphGap: box(p3).top - box(p2).bottom,
    overflow: document.documentElement.scrollWidth - innerWidth,
  };
}

async function check(browser, d, proto) {
  const page = await browser.newPage({ viewport: { width: 1440, height: 900 }, colorScheme: 'light' });
  page.setDefaultTimeout(8000);
  const errors = [];
  page.on('pageerror', err => errors.push(err.message));
  if (proto) {
    await page.goto(pathToFileURL(path.join(design, 'prototype/dist/Agent-Delegate.html')).href + '?proto=0#output');
  } else {
    await page.goto(d.baseUrl + '/#token=' + d.token);
    await page.locator('#left-sidebar .thread-row').filter({ hasText: title }).first().click();
  }
  const viewport = page.locator(proto ? '#stream-scroll' : '#center-stream');
  const toggle = page.locator(proto ? '.progress-row' : '.v6-agent-turn-head .turn-tool-group-toggle').first();
  await toggle.waitFor();
  const cdp = await page.context().newCDPSession(page);
  await cdp.send('DOM.enable');
  await cdp.send('CSS.enable');
  const prefix = proto ? 'prototype' : 'app';
  for (const [width, height] of [[1440,900],[1280,800],[390,844]]) {
    await page.setViewportSize({width,height});
    await page.mouse.click(1, 1);
    await viewport.evaluate(el => { el.scrollTop = 0; });
    const key = prefix + '-' + width;
    await capture(page, key);
    const stats = await page.evaluate(measure, proto);
    const { root } = await cdp.send('DOM.getDocument');
    const { nodeId } = await cdp.send('DOM.querySelector', {
      nodeId: root.nodeId,
      selector: proto ? '.prose > p' : '.turn-entry:not(.turn-entry--user) .turn-body .markdown-view > p',
    });
    const { fonts } = await cdp.send('CSS.getPlatformFontsForNode', { nodeId });
    stats.fonts = fonts.map(f => f.postScriptName || f.familyName).sort();
    report[key] = stats;
    console.log(key, stats.headGap, stats.turnGap, stats.paragraphGap, stats.overflow);
    assert.equal(await toggle.getAttribute('aria-expanded'), 'false');
    await toggle.click();
    await capture(page, key + '-open');
    assert.equal(await toggle.getAttribute('aria-expanded'), 'true');
    const rows = page.locator(proto ? '.fold[data-open=true] .tool-item' : '.turn-tool-list-scroll .turn-tool-row');
    assert.equal(await rows.count(), 4);
    await rows.first().waitFor();
    if (!proto) {
      assert.equal(await page.locator('.turn-thinking-body:visible').count(), 1);
      assert.match(await rows.nth(2).innerText(), /2 hits/);
      await rows.first().press('Enter');
      await page.locator('.turn-tool-detail').first().waitFor();
      await capture(page, key + '-detail');
      assert.equal(await rows.first().evaluate(el => getComputedStyle(el).outlineOffset), '-2px');
      await rows.first().press('Space');
      assert.equal(await toggle.getAttribute('aria-expanded'), 'true');
    }
    await toggle.press('Enter');
    await page.waitForTimeout(250);
    assert.equal(await toggle.getAttribute('aria-expanded'), 'false');
  }
  if (!proto) {
    await page.setViewportSize({width:1440,height:900});
    const input = page.locator('#composer-input');
    const submit = page.locator('.composer-primary-cta');
    await page.locator('.composer-role-trigger').click();
    await page.locator('[aria-label="当前会话上下文详情"]').waitFor();
    await capture(page, 'app-role');
    await page.keyboard.press('Escape');
    await page.locator('[aria-label="当前会话上下文详情"]').waitFor({ state: 'hidden' });
    assert.ok(await submit.isDisabled());
    await input.fill('第一行');
    await input.press('Shift+Enter');
    await page.keyboard.insertText('第二行');
    assert.equal(await input.inputValue(), '第一行\n第二行');
    await page.locator('#btn-toggle-syslog').click();
    await page.locator('#system-log-dock').waitFor();
    await page.locator('#btn-toggle-syslog').click();
    assert.equal(await input.inputValue(), '第一行\n第二行');
    await page.locator('.v6-ev-toggle-btn').click();
    await page.locator('#diff-pane:not(.is-collapsed)').waitFor();
    await capture(page, 'app-evidence');
    const narrow = await page.evaluate(measure, false);
    assert.ok(narrow.first.width < report['app-1440'].first.width);
    assert.equal(narrow.overflow, 0);
    await page.keyboard.press('Escape');
    await page.locator('#diff-pane:not(.is-collapsed)').waitFor({state:'hidden'});
    await page.waitForFunction(width =>
      document.querySelector('.turn-entry:not(.turn-entry--user) .turn-body .markdown-view > p')
        ?.getBoundingClientRect().width === width, report['app-1440'].first.width);
    await page.emulateMedia({colorScheme:'dark', reducedMotion:'reduce'});
    await toggle.click();
    await capture(page, 'app-dark');
    await toggle.click();
    d.setScenario({ default: {scenario: 'midflight-steer'} });
    await input.fill('[scenario:midflight-steer] 等待补充说明');
    await input.press('Enter');
    await page.locator('.composer-stop-cta').waitFor();
    const live = page.locator('.live-turn-spine-wrap button.ui-execution-spine');
    await live.click();
    await page.locator('.live-turn-spine-detail .turn-thinking-body').waitFor();
    await capture(page, 'app-live');
    await live.press('Enter');
    assert.equal(await live.getAttribute('aria-expanded'), 'false');
    await input.fill('下一轮补充');
    await input.press('Enter');
    await page.locator('.queue-strip').filter({hasText:'已排队'}).waitFor();
    await submit.click();
    const modal = page.getByRole('dialog').filter({hasText:'确认停止当前运行'});
    await modal.waitFor();
    await capture(page, 'app-stop');
    await modal.getByText('取消',{exact:true}).click();
    await modal.waitFor({ state: 'hidden' });
    assert.ok(await page.locator('.queue-strip').filter({ hasText: '已排队' }).isVisible());
    await page.locator('.composer-stop-cta').click();
    await modal.getByRole('button',{name:/停止并清空/}).click();
    await page.locator('.composer-stop-cta').waitFor({state:'hidden'});
    await page.locator('.queue-strip').waitFor({ state: 'hidden' });
    await page.getByText('正在停止当前运行…', { exact: true }).waitFor({ state: 'hidden' });
    await page.locator('#center-stream').getByText('已停止', { exact: true }).first().waitFor();
    const receipt = page.locator('.composer-stop-feedback');
    await receipt.waitFor();
    assert.match(await receipt.innerText(), /已清空 1 条待发消息/);
    assert.equal(await page.getByText(/活动进程已停止/).count(), 0);
    await input.fill('停止后可以继续编辑');
    assert.ok(await submit.isEnabled());
    await input.clear();
    await capture(page, 'app-stopped');
  }
  assert.deepEqual(errors, []);
  await page.close();
}

const d = await startWave2Daemon({label:'thread-reading'});
let browser;
try {
  await seed(d);
  browser = await launchChromium();
  await check(browser, d, true);
  await check(browser, d, false);
  for (const width of [1440, 1280, 390]) {
    const app = report['app-' + width];
    const ref = report['prototype-' + width];
    assert.equal(app.overflow, 0);
    assert.ok(app.fonts.length && app.lineEnds.length);
    assert.deepEqual(app.fonts, ref.fonts);
    assert.deepEqual(app.lineEnds, ref.lineEnds);
    for (const key of ['headGap', 'turnGap', 'paragraphGap']) assert.equal(app[key], ref[key], key);
    for (const key of ['userText', 'first', 'second', 'heading', 'table', 'strong', 'code']) {
      for (const attr of ['font', 'size', 'line', 'weight']) {
        assert.equal(app[key][attr], ref[key][attr], width + ' ' + key + ' ' + attr);
      }
    }
    for (const key of ['user', 'head', 'first', 'second', 'heading', 'table', 'file', 'input', 'submit']) {
      for (const attr of ['height', 'width', 'y']) {
        assert.ok(Math.abs(app[key][attr] - ref[key][attr]) <= 1, width + ' ' + key + ' ' + attr);
      }
    }
  }
  console.log('Thread reading and interaction checks passed.');
} finally {
  if (evidence) {
    fs.mkdirSync(evidence, {recursive:true});
    fs.writeFileSync(path.join(evidence, 'metrics.json'), JSON.stringify(report, null, 2));
  }
  await browser?.close();
  await d.dispose();
}
