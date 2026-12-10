import fs from 'node:fs';
import path from 'node:path';
import { pathToFileURL } from 'node:url';
import { startWave2Daemon } from '../tests/e2e-wave2/harness/wave2-client.mjs';

const REPO_ROOT = path.resolve(import.meta.dirname, '..');
const OUT = path.join(REPO_ROOT, '.scratch', 'shots');
fs.mkdirSync(OUT, { recursive: true });

const PW_ENTRY = path.join(
  process.env.LOCALAPPDATA,
  'npm-cache/_npx/e41f203b7505f1fb/node_modules/playwright/index.mjs',
);
async function loadPlaywright() {
  const mod = await import(pathToFileURL(PW_ENTRY).href);
  return mod.default ?? mod;
}

const RICH_REPLY_1 = `我读完了 \`src/engine/parser.ts\` 与 \`src/engine/render.ts\`，结论是：**重复拼接确实存在，但根因不在 render，而在 parser 提前做了行尾归一化。**

## 关键发现

| 位置 | 行为 | 影响 |
| :-- | :-- | :-- |
| [parser.ts](src/engine/parser.ts#L2) | \`split("\\n")\` 后立刻 \`trimEnd()\` | 行尾空白丢失，Diff 无法保真 |
| [render.ts](src/engine/render.ts#L2) | \`join("\\n")\` 未补回换行 | 末行无换行符，Git 报 \\ No newline at end of file |

## 建议改法

\`\`\`ts
export function parse(input: string): string[] {
  return input.replace(/\\r\\n/g, '\\n').split('\\n');
}
\`\`\`

这样 \`render\` 保持纯函数，空白策略收敛到 parser 一处，测试也好写。`;

const RICH_REPLY_2 = `已按上面的方案改完，并补了两个回归用例。

### 改动清单

1. [parser.ts](src/engine/parser.ts#L1) — 归一化 CRLF，不再 \`trimEnd()\`
2. [render.ts](src/engine/render.ts#L1) — 保持 \`join("\\n")\`，末尾补一个 \`\\n\`
3. [parser.test.ts](src/engine/parser.test.ts#L1) — 新增 2 个用例

### 验证结果

\`\`\`
$ pnpm --filter @aurora/notes test
 ✓ parser.test.ts (6 tests) 12ms
 ✓ render.test.ts (4 tests) 8ms
 Test Files  2 passed (2)
\`\`\`

> 注意：\`docs/ARCHITECTURE.md\` 里的流程图还写着旧的「parser 负责清洗」，需要同步，否则下次新人会照着错的图改。`;

const d = await startWave2Daemon({ label: 'tour', seedAuth: true });
console.log('daemon up', d.baseUrl);

d.setScenario({
  default: {
    scenario: 'happy-chat',
    replyText: RICH_REPLY_1,
    turns: [
      { scenario: 'happy-tools', replyText: RICH_REPLY_1 },
      { scenario: 'happy-chat', replyText: RICH_REPLY_2 },
      { scenario: 'happy-chat', replyText: RICH_REPLY_2 },
      { scenario: 'happy-chat', replyText: RICH_REPLY_2 },
    ],
  },
});

const repo = d.createGitRepo({
  label: 'aurora',
  files: {
    'README.md': '# Aurora Notes\n\n本地优先的笔记引擎。\n',
    'src/index.ts': "export { parse } from './engine/parser.js';\nexport { render } from './engine/render.js';\n",
    'src/engine/parser.ts':
      'export function parse(input: string): string[] {\n  return input.split("\\n").map((line) => line.trimEnd());\n}\n',
    'src/engine/render.ts':
      'export function render(lines: string[]): string {\n  return lines.join("\\n");\n}\n',
    'src/engine/parser.test.ts': "import test from 'node:test';\nimport { parse } from './parser.js';\n\ntest('parse splits lines', () => {\n  console.log(parse('a\\nb'));\n});\n",
    'docs/ARCHITECTURE.md': '# 架构\n\n- parser 负责清洗\n- render 负责输出\n',
  },
});
console.log('repo', repo.repoDir);

const { chromium } = await loadPlaywright();
const browser = await chromium.launch({ headless: true });
const context = await browser.newContext({ viewport: { width: 1440, height: 900 }, deviceScaleFactor: 1 });
const page = await context.newPage();
const pageErrors = [];
page.on('pageerror', (e) => {
  pageErrors.push(e.message);
  console.log('[pageerror]', e.message);
});
page.on('console', (m) => {
  if (m.type() === 'error') console.log('[console.error]', m.text().slice(0, 300));
});

const shot = async (name, opts = {}) => {
  const file = path.join(OUT, `${name}.png`);
  await page.screenshot({ path: file, ...opts });
  const text = await page.evaluate(() => document.body.innerText);
  fs.writeFileSync(path.join(OUT, `${name}.txt`), text);
  console.log(`[shot] ${name}`);
  return text;
};

const step = async (name, fn) => {
  try {
    await fn();
  } catch (err) {
    console.log(`[STEP FAILED] ${name}: ${err.message}`);
    await page.screenshot({ path: path.join(OUT, `FAILED-${name}.png`) });
  }
};

const apiJson = async (method, p, body) => {
  const res = await d.api(method, p, body);
  if (res.status >= 400) {
    throw new Error(`${method} ${p} -> ${res.status} ${JSON.stringify(res.json ?? res.text).slice(0, 400)}`);
  }
  return res.json;
};

await page.goto(`http://127.0.0.1:${d.port}/#token=${d.token}`, { waitUntil: 'domcontentloaded' });
await page.waitForTimeout(2500);
await shot('01-first-run');

await step('import-dialog', async () => {
  await page.getByRole('button', { name: /导入本地项目或目录/ }).first().click();
  await page.waitForTimeout(600);
  await shot('02-import-dialog');
  const input = page.locator('input.mono').first();
  await input.fill(repo.repoDir);
  await page.waitForTimeout(300);
  await page.screenshot({ path: path.join(OUT, '02b-import-filled.png') });
  // submit
  const submit = page.locator('button[type="submit"], .modal button.btn--primary').first();
  await submit.click();
  await page.waitForTimeout(2500);
  await shot('03-workspace-imported');
});

// roster + channels
const roster = await apiJson('GET', '/api/roster-agents');
console.log('roster:', JSON.stringify(roster).slice(0, 1500));
const wsList = await apiJson('GET', '/api/workspaces');
console.log('workspaces:', JSON.stringify(wsList).slice(0, 800));
const ws = wsList.workspaces[0];

const agents = roster.agents ?? roster.rosterAgents ?? [];
console.log('agents:', agents.map((a) => `${a.id}:${a.displayName}:${a.adapterId}`).join(' | '));

await step('new-thread', async () => {
  await page.getByRole('button', { name: /新建对话/ }).first().click();
  await page.waitForTimeout(1200);
  await shot('04-empty-thread');
});

let plannerChannelId = null;
await step('create-planner', async () => {
  const plannerAgent =
    agents.find((a) => /规划|planner/i.test(`${a.displayName} ${a.roleTitle ?? ''} ${a.id}`)) ?? agents[0];
  const ch = await apiJson('POST', `/api/workspaces/${ws.id}/channels`, {
    type: 'planner',
    title: '渲染管线重构',
    plannerAgentId: plannerAgent.id,
  });
  plannerChannelId = (ch.channel ?? ch).id;
  console.log('planner channel', plannerChannelId, 'agent', plannerAgent.displayName);
});

await step('send-turn-1', async () => {
  await page.waitForTimeout(1000);
  // select the planner thread in sidebar
  await page.getByText('渲染管线重构', { exact: false }).first().click();
  await page.waitForTimeout(800);
  const box = page.getByRole('textbox', { name: '消息输入框' });
  await box.click();
  await box.fill(
    '帮我梳理一下 Aurora Notes 的渲染管线，我怀疑 parser 和 render 之间有重复的字符串拼接。[scenario:happy-tools]',
  );
  await page.waitForTimeout(300);
  await shot('05a-composer-filled');
  await box.press('Enter');
  await page.waitForTimeout(1200);
  await shot('05b-streaming-early');
  await page.waitForTimeout(1500);
  await shot('05c-streaming-mid');
  await page.waitForTimeout(4000);
  await shot('06-turn-done');
});

await step('expand-tool', async () => {
  const toolGroup = page.locator('.turn-tool-group, [class*="tool-group"]').first();
  if ((await toolGroup.count()) > 0) {
    await toolGroup.click();
    await page.waitForTimeout(500);
    await shot('07-tool-expanded');
  } else {
    console.log('no tool group found');
  }
});

await step('send-turn-2', async () => {
  const box = page.getByRole('textbox', { name: '消息输入框' });
  await box.click();
  await box.fill('那就按这个方案改吧，改完跑一下测试。');
  await box.press('Enter');
  await page.waitForTimeout(6000);
  await shot('08-rich-markdown');
});

await step('diff-pane', async () => {
  // dirty the repo so the diff pane has content
  repo.writeFile(
    'src/engine/parser.ts',
    'export function parse(input: string): string[] {\n  return input.replace(/\\r\\n/g, "\\n").split("\\n");\n}\n',
  );
  repo.writeFile(
    'src/engine/render.ts',
    'export function render(lines: string[]): string {\n  return `${lines.join("\\n")}\\n`;\n}\n',
  );
  repo.writeFile('docs/ARCHITECTURE.md', '# 架构\n\n- parser 负责归一化\n- render 负责输出\n');
  await page.waitForTimeout(500);
  const diffBtn = page.getByRole('button', { name: /代码变更|Diff|审阅/ }).first();
  await diffBtn.click();
  await page.waitForTimeout(1500);
  await shot('09-diff-pane');
});

await step('file-preview', async () => {
  const link = page.locator('a[href*="parser.ts"], .file-citation, [class*="file-link"]').first();
  if ((await link.count()) > 0) {
    await link.click();
    await page.waitForTimeout(1500);
    await shot('10-file-preview');
  } else {
    console.log('no file citation link found');
  }
});

await step('settings', async () => {
  await page.getByRole('button', { name: /^设置$/ }).first().click();
  await page.waitForTimeout(1500);
  await shot('11-settings-engines');
  const navItems = await page.locator('.settings-nav-item').allTextContents();
  console.log('settings nav:', navItems.join(' | '));
  for (let i = 0; i < navItems.length; i += 1) {
    await page.locator('.settings-nav-item').nth(i).click();
    await page.waitForTimeout(1200);
    await shot(`12-settings-${i}-${navItems[i].trim()}`);
  }
  await page.keyboard.press('Escape');
  await page.waitForTimeout(800);
});

await step('group-room', async () => {
  const members = agents.slice(0, 3).map((a) => ({ rosterAgentId: a.id }));
  const ch = await apiJson('POST', `/api/workspaces/${ws.id}/channels`, {
    type: 'group',
    title: '架构红蓝评审',
    members,
    mode: 'debate',
  });
  const gid = (ch.channel ?? ch).id;
  console.log('group channel', gid);
  await page.reload({ waitUntil: 'domcontentloaded' });
  await page.waitForTimeout(3000);
  await page.getByText('架构红蓝评审', { exact: false }).first().click();
  await page.waitForTimeout(1200);
  await shot('14-group-empty');
  await apiJson('POST', `/api/channels/${gid}/messages`, {
    content: '我们要不要把 parser 的归一化挪到 render？请正反双方各给三条理由。[scenario:group-route]',
    senderType: 'user',
  });
  await page.waitForTimeout(7000);
  await shot('15-group-debate');
});

await step('plan', async () => {
  await page.getByText('渲染管线重构', { exact: false }).first().click();
  await page.waitForTimeout(800);
  const box = page.getByRole('textbox', { name: '消息输入框' });
  await box.click();
  await box.fill('把这次重构拆成可并行的子任务，出一份执行计划。[scenario:planner-mcp]');
  await box.press('Enter');
  await page.waitForTimeout(7000);
  await shot('16-plan-card');
});

await step('narrow', async () => {
  await page.setViewportSize({ width: 900, height: 800 });
  await page.waitForTimeout(1000);
  await shot('19-narrow-900');
  await page.setViewportSize({ width: 1920, height: 1080 });
  await page.waitForTimeout(1000);
  await shot('20-wide-1920');
  await page.setViewportSize({ width: 1440, height: 900 });
});

await step('dark', async () => {
  const themeBtn = page.locator('button[aria-label*="主题"], button[title*="主题"]').first();
  if ((await themeBtn.count()) > 0) {
    await themeBtn.click();
    await page.waitForTimeout(800);
    await shot('18-dark-1');
    await themeBtn.click();
    await page.waitForTimeout(800);
    await shot('18-dark-2');
  } else {
    console.log('no theme button; trying store');
    await page.evaluate(() => {
      document.documentElement.dataset.theme = 'dark';
    });
    await shot('18-dark-forced');
  }
});

console.log('page errors:', pageErrors.length);
await browser.close();
await d.dispose();
console.log('done');
