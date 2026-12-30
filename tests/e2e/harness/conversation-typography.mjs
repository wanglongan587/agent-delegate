import assert from 'node:assert/strict';
import { startWave2Daemon } from './journey-client.mjs';

const reply = [
  '审查范围为工作区删除流程。以下两处问题会影响正在运行的计划。',
  '## Blocker',
  '### 1. 检查完成后，新启动的计划可能被删除',
  '[workspace-service.ts](src/workspace-service.ts#L588-L603) 先检查 `WORKSPACE_IN_USE`，随后等待清理。如果此时启动新计划，删除流程就会漏掉它。',
  '因此可能出现以下情况：',
  '1. 删除请求通过检查。\n2. 清理期间启动新计划。\n3. 清理结束后直接删除工作区。',
  '**建议修复**：在最终删除前重新校验计划状态，并补充回归测试。',
  '## Major',
  '### 2. 旧请求可能写回已删除的数据',
  '清空缓存后，较早发出的请求仍可能返回，已删除的工作区会重新出现在列表里。',
  '## 审查依据',
  '## 相关文件',
  '[路径' + 'longModuleName'.repeat(8) + '](src/long.ts#L42)',
  '> 请核对以下文件的清理顺序。',
  '| 文件 | 状态 | 分支 | 位置 | 模块 | 说明 |\n|---|---|---|---|---|---|\n| workspace-service.ts | 待验证 | main | 588 | 服务 | 复查 |',
  '```ts\nconst name = "' + 'long'.repeat(40) + '";\n```',
].join('\n\n');

// 独立频道和页面，避免模拟的消息覆盖冒烟用例的真实会话。
export async function assertConversationTypography(browser) {
  const d = await startWave2Daemon({ label: 'conversation-typography' });
  try {
    const page = await browser.newPage({ viewport: { width: 1440, height: 980 } });
    try {
      await checkReadingLayout(page, d);
    } finally {
      await page.close();
    }
  } finally {
    await d.dispose();
  }
}

async function checkReadingLayout(page, d) {
  const { repoDir } = d.createGitRepo({ label: 'conversation' });
  const { workspace } = (
    await d.api('POST', '/api/workspaces', {
      name: 'Conversation',
      repoPath: repoDir,
    })
  ).json;
  const { agent } = (
    await d.api('POST', '/api/roster-agents', {
      displayName: 'Reviewer',
      adapterId: 'codex',
    })
  ).json;
  const { channel } = (
    await d.api('POST', `/api/workspaces/${workspace.id}/channels`, {
      type: 'planner',
      title: '检查工作区删除流程',
      plannerAgentId: agent.id,
    })
  ).json;
  await page.route(`**/api/channels/${channel.id}/messages*`, (route) =>
    route.fulfill({
      json: {
        messages: ['请检查删除工作区的流程。', reply].map((content, i) => ({
          id: i + 1,
          channelId: channel.id,
          senderType: i ? 'agent' : 'user',
          senderAgentId: i ? agent.id : null,
          content,
          metadata: {},
          createdAt: new Date(2026, 1, 1, 10, i).toISOString(),
        })),
      },
    }),
  );
  await page.goto(`${d.baseUrl}/#token=${d.token}`);
  const stream = page.locator('#center-stream');
  await page
    .locator('#left-sidebar')
    .getByText(channel.title, { exact: true })
    .first()
    .click({ timeout: 15000 });
  await stream.getByRole('heading', { name: 'Blocker' }).waitFor({ timeout: 10000 });
  for (const width of [1440, 520]) {
    await page.setViewportSize({ width, height: 980 });
    const metrics = await stream.evaluate((el) => {
      const [group, nextGroup, sibling, last] = el.querySelectorAll('h2');
      const issue = el.querySelector('h3');
      const body = group.previousElementSibling;
      const code = el.querySelector('pre');
      const table = el.querySelector('.md-table-wrapper');
      const style = (node) => node.ownerDocument.defaultView.getComputedStyle(node);
      const size = (node) => parseFloat(style(node).fontSize);
      const scrolls = (node) =>
        node.scrollWidth > node.clientWidth && style(node).overflowX === 'auto';
      const gap = (node) =>
        node.getBoundingClientRect().top -
        node.previousElementSibling.getBoundingClientRect().bottom;
      return {
        group: size(group),
        issue: size(issue),
        beforeIssue: gap(issue),
        beforeGroup: gap(nextGroup),
        beforeSibling: gap(last),
        sibling: size(sibling),
        body: size(body),
        user: size(el.querySelector('.turn-entry--user p')),
        inlineCode: size(el.querySelector('p code')),
        table: size(table.querySelector('table')),
        readingWidth: body.clientWidth,
        tableScrollable: scrolls(table),
        codeScrolls: scrolls(code),
        linkFits: last.nextElementSibling.scrollWidth <= body.clientWidth,
        overflow: el.scrollWidth - el.clientWidth,
      };
    });
    assert.equal(metrics.readingWidth <= 580, width === 520, '覆盖宽、窄两种阅读区域');
    assert.equal(metrics.body, 15.5, '回复正文沿用原型字号');
    assert.equal(metrics.user, width === 520 ? 15 : 15.5, '窄栏仅缩小用户气泡字号');
    assert.ok(Math.abs(metrics.inlineCode - 13.95) < 0.01, '行内代码使用正文的 90%');
    assert.equal(metrics.table, width === 520 ? 14 : 14.5, '表格沿用原型宽窄栏字号');
    assert.ok(metrics.issue > metrics.body, '问题标题应区别于正文');
    assert.ok(metrics.group > metrics.issue, '分组和问题应有不同字号');
    assert.ok(metrics.beforeIssue < metrics.beforeGroup, '连续标题应靠近');
    assert.equal(metrics.group, metrics.sibling);
    assert.ok(metrics.beforeSibling < metrics.beforeGroup, '同级连续标题不留双份空白');
    assert.equal(metrics.overflow, 0);
    assert.ok(metrics.codeScrolls, '长代码只在代码块内横向滚动');
    assert.ok(metrics.linkFits, '长路径完整换行');
    if (width === 520) assert.ok(metrics.tableScrollable, '宽表格在窄栏内独立横滚');
  }
}
