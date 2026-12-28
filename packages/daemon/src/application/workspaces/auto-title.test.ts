import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import type { Channel } from '@agent-delegate/contracts';
import { SqliteStore } from '../../adapters/sqlite/sqlite-store.js';
import {
  deriveChannelTitle,
  isAutoTitlePlaceholder,
  maybeAutoGenerateChannelTitle,
  reconcileWorkspacePlaceholderTitles,
  resolveUniquePlaceholderTitle,
} from './auto-title.js';

describe('auto-title: deterministic 3-8 char channel titles', () => {
  it('derives a concise title from the first user prompt and strips mentions, skills, URLs and filler', () => {
    const chinese = deriveChannelTitle('请帮我检查一下登录流程为什么失败并修复');
    assert.equal(chinese, '检查一下登录流程');
    assert.ok(
      chinese !== null && Array.from(chinese).length >= 3 && Array.from(chinese).length <= 8,
    );

    const decorated = deriveChannelTitle(
      '@Architect 请评审 /code-review 这个 PR https://example.com/pull/42',
    );
    assert.ok(decorated !== null);
    assert.ok(Array.from(decorated!).length >= 3 && Array.from(decorated!).length <= 8);
    assert.doesNotMatch(decorated!, /@|\/|https?:/i);
    assert.match(decorated!, /评审|PR/);

    const ascii = deriveChannelTitle('fix login bug in auth flow');
    assert.equal(ascii, 'fix logi');
    assert.ok(Array.from(ascii!).length >= 3 && Array.from(ascii!).length <= 8);

    const englishFiller = deriveChannelTitle('Please help me fix the login bug');
    assert.equal(englishFiller, 'fix the');
    assert.equal(deriveChannelTitle('Can you review this PR'), 'review t');
    assert.equal(deriveChannelTitle('Could you please review this PR'), 'review t');
    assert.equal(deriveChannelTitle('`const a = 1;`'), null);
    const quotedMention = deriveChannelTitle('@"Bob Smith" 请评审这个 PR');
    assert.ok(quotedMention !== null && !quotedMention.includes('Bob'));
    const fullWidthMention = deriveChannelTitle('＠Bob 请评审这个 PR');
    assert.ok(fullWidthMention !== null && !fullWidthMention.includes('Bob'));
    assert.equal(deriveChannelTitle('@Bob请修复登录流程'), '修复登录流程');
    const embeddedMention = deriveChannelTitle('请@Bob 评审这个PR');
    assert.ok(embeddedMention !== null && !embeddedMention.includes('Bob'));
    assert.ok(Array.from(embeddedMention!).length >= 3 && Array.from(embeddedMention!).length <= 8);
    const cjkNameMention = deriveChannelTitle('@架构师请评审这个PR');
    assert.equal(cjkNameMention, '评审这个PR');
    assert.equal(deriveChannelTitle('@张三修复登录流程'), '修复登录流程');
    assert.equal(deriveChannelTitle('@张三部署一下服务'), '部署一下服务');
    assert.equal(deriveChannelTitle('@李四部署服务'), '部署服务');
    assert.equal(deriveChannelTitle('请@"Bob"评审这个PR'), '评审这个PR');
    assert.equal(deriveChannelTitle('@李四 请检查构建失败'), '检查构建失败');
    assert.equal(deriveChannelTitle('请 帮我 检查一下登录流程'), '检查一下登录流程');
    assert.equal(deriveChannelTitle('请，帮我检查一下登录流程'), '检查一下登录流程');
    const fullWidthAdjacent = deriveChannelTitle('＠Bob请评审这个PR');
    assert.ok(fullWidthAdjacent !== null && !fullWidthAdjacent.includes('Bob'));
    const schemeLessUrl = deriveChannelTitle('www.example.com 的登录问题需要排查');
    assert.ok(schemeLessUrl !== null && !schemeLessUrl.includes('www'));

    assert.equal(deriveChannelTitle('你好'), null);
    assert.equal(deriveChannelTitle('hi'), null);
    assert.equal(deriveChannelTitle('修缺陷'), '修缺陷');

    assert.equal(deriveChannelTitle('   \n\t  '), null);
    assert.equal(deriveChannelTitle('```ts\nconst a = 1;\n```'), null);
  });

  it('recognizes default placeholder titles only', () => {
    for (const title of ['新对话', '新任务', '新问题', '新圆桌', '工作树对话', '群聊']) {
      assert.equal(isAutoTitlePlaceholder(title), true, title);
    }
    assert.equal(isAutoTitlePlaceholder('季度复盘'), false);
    assert.equal(isAutoTitlePlaceholder('新对话 · 重命名'), false);
    assert.equal(isAutoTitlePlaceholder(' 新对话 '), true);
  });

  it('updates only placeholder channels after the first persisted agent reply and publishes channel.updated', () => {
    const store = new SqliteStore({ dbPath: ':memory:' });
    try {
      const ws = store.repos.workspaces.create({ id: 'ws_title', name: 'Title WS' });
      const agent = store.repos.rosterAgents.create({
        id: 'ag_title_test',
        displayName: 'Title Agent',
        adapterId: 'claude-code',
      });
      const channel = store.repos.channels.create({
        id: 'ch_title',
        workspaceId: ws.id,
        type: 'planner',
        title: '新对话',
      });
      const published: Channel[] = [];
      const now = () => '2026-12-16T01:02:03.000Z';

      // No agent reply yet -> must not retitle.
      store.repos.messages.create({
        channelId: channel.id,
        senderType: 'user',
        senderAgentId: null,
        content: '请帮我检查一下登录流程为什么失败并修复',
        metadata: {},
        createdAt: '2026-12-16T01:00:00.000Z',
      });
      assert.equal(
        maybeAutoGenerateChannelTitle({
          channelsRepo: store.repos.channels,
          messagesRepo: store.repos.messages,
          channelId: channel.id,
          now,
          publish: (next) => published.push(next),
        }),
        null,
      );
      assert.equal(store.repos.channels.findById(channel.id)?.title, '新对话');

      // First agent reply persists -> placeholder becomes a 3-8 char title and emits channel.updated once.
      store.repos.messages.create({
        channelId: channel.id,
        senderType: 'agent',
        senderAgentId: agent.id,
        content: '好的，我来检查登录流程。',
        metadata: {},
        createdAt: '2026-12-16T01:00:05.000Z',
      });
      const updated = maybeAutoGenerateChannelTitle({
        channelsRepo: store.repos.channels,
        messagesRepo: store.repos.messages,
        channelId: channel.id,
        now,
        publish: (next) => published.push(next),
      });
      assert.ok(updated !== null);
      assert.equal(updated!.title, '检查一下登录流程');
      assert.equal(updated!.updatedAt, '2026-12-16T01:02:03.000Z');
      assert.equal(published.length, 1);
      assert.equal(published[0]!.id, channel.id);
      assert.equal(published[0]!.title, '检查一下登录流程');

      // Subsequent replies never rename again.
      assert.equal(
        maybeAutoGenerateChannelTitle({
          channelsRepo: store.repos.channels,
          messagesRepo: store.repos.messages,
          channelId: channel.id,
          now,
          publish: (next) => published.push(next),
        }),
        null,
      );
      assert.equal(published.length, 1);

      // A user-chosen custom title is never overwritten even with placeholder-like content.
      const custom = store.repos.channels.create({
        id: 'ch_custom',
        workspaceId: ws.id,
        type: 'planner',
        title: '季度复盘',
      });
      store.repos.messages.create({
        channelId: custom.id,
        senderType: 'user',
        senderAgentId: null,
        content: '请帮我整理季度复盘',
        metadata: {},
        createdAt: '2026-12-16T01:03:00.000Z',
      });
      store.repos.messages.create({
        channelId: custom.id,
        senderType: 'agent',
        senderAgentId: agent.id,
        content: '好的',
        metadata: {},
        createdAt: '2026-12-16T01:03:05.000Z',
      });
      assert.equal(
        maybeAutoGenerateChannelTitle({
          channelsRepo: store.repos.channels,
          messagesRepo: store.repos.messages,
          channelId: custom.id,
          now,
          publish: (next) => published.push(next),
        }),
        null,
      );
      assert.equal(store.repos.channels.findById(custom.id)?.title, '季度复盘');

      // Multiple user messages: the title always derives from the FIRST user message.
      const multi = store.repos.channels.create({
        id: 'ch_multi_user',
        workspaceId: ws.id,
        type: 'planner',
        title: '新对话',
      });
      store.repos.messages.create({
        channelId: multi.id,
        senderType: 'user',
        senderAgentId: null,
        content: '请帮我检查一下登录流程为什么失败并修复',
        metadata: {},
        createdAt: '2026-12-16T01:04:00.000Z',
      });
      store.repos.messages.create({
        channelId: multi.id,
        senderType: 'user',
        senderAgentId: null,
        content: '谢谢，另外把 README 也更新一下',
        metadata: {},
        createdAt: '2026-12-16T01:04:05.000Z',
      });
      store.repos.messages.create({
        channelId: multi.id,
        senderType: 'agent',
        senderAgentId: agent.id,
        content: '好的',
        metadata: {},
        createdAt: '2026-12-16T01:04:10.000Z',
      });
      const multiUpdated = maybeAutoGenerateChannelTitle({
        channelsRepo: store.repos.channels,
        messagesRepo: store.repos.messages,
        channelId: multi.id,
        now,
        publish: () => {},
      });
      assert.equal(multiUpdated?.title, '检查一下登录流程');

      // Director (offstage) messages are not user prompts and must not seed the title.
      const directed = store.repos.channels.create({
        id: 'ch_director_first',
        workspaceId: ws.id,
        type: 'group',
        title: '群聊',
      });
      store.repos.messages.create({
        channelId: directed.id,
        senderType: 'director',
        senderAgentId: null,
        content: '先分析整个代码库',
        metadata: { offstage: true },
        createdAt: '2026-12-16T01:05:00.000Z',
      });
      store.repos.messages.create({
        channelId: directed.id,
        senderType: 'user',
        senderAgentId: null,
        content: '离场用户的指示不应成为标题',
        metadata: { offstage: true },
        createdAt: '2026-12-16T01:05:02.000Z',
      });
      store.repos.messages.create({
        channelId: directed.id,
        senderType: 'user',
        senderAgentId: null,
        content: '请帮我检查一下登录流程为什么失败并修复',
        metadata: {},
        createdAt: '2026-12-16T01:05:05.000Z',
      });
      store.repos.messages.create({
        channelId: directed.id,
        senderType: 'agent',
        senderAgentId: agent.id,
        content: '好的',
        metadata: {},
        createdAt: '2026-12-16T01:05:10.000Z',
      });
      const directedUpdated = maybeAutoGenerateChannelTitle({
        channelsRepo: store.repos.channels,
        messagesRepo: store.repos.messages,
        channelId: directed.id,
        now,
        publish: () => {},
      });
      assert.equal(directedUpdated?.title, '检查一下登录流程');

      // Notice-heavy room: the first agent reply can land after message #50 and must still retitle.
      const longRoom = store.repos.channels.create({
        id: 'ch_long_noticed',
        workspaceId: ws.id,
        type: 'group',
        title: '群聊',
      });
      store.repos.messages.create({
        channelId: longRoom.id,
        senderType: 'user',
        senderAgentId: null,
        content: '请帮我检查一下登录流程为什么失败并修复',
        metadata: {},
        createdAt: '2026-12-16T01:06:00.000Z',
      });
      for (let i = 0; i < 55; i += 1) {
        store.repos.messages.create({
          channelId: longRoom.id,
          senderType: 'system',
          senderAgentId: null,
          content: `⚠️ 群聊暂无成员可以发言：成员${i}（额度耗尽）。`,
          metadata: {},
          createdAt: `2026-12-16T01:06:${String(10 + (i % 40)).padStart(2, '0')}.000Z`,
        });
      }
      store.repos.messages.create({
        channelId: longRoom.id,
        senderType: 'agent',
        senderAgentId: agent.id,
        content: '好的，我来检查登录流程。',
        metadata: {},
        createdAt: '2026-12-16T01:07:00.000Z',
      });
      const longUpdated = maybeAutoGenerateChannelTitle({
        channelsRepo: store.repos.channels,
        messagesRepo: store.repos.messages,
        channelId: longRoom.id,
        now,
        publish: () => {},
      });
      assert.equal(longUpdated?.title, '检查一下登录流程');
    } finally {
      store.close();
    }
  });

  it('disambiguates repeated placeholder titles, recognizes numbered/workspace placeholders, and supports immediate + image-only auto-title', () => {
    assert.equal(isAutoTitlePlaceholder('新对话 2'), true);
    assert.equal(isAutoTitlePlaceholder('工作树对话 3'), true);
    assert.equal(isAutoTitlePlaceholder('新对话 · circus', 'circus'), true);
    assert.equal(isAutoTitlePlaceholder('新对话 · circus', 'other-ws'), false);
    assert.equal(isAutoTitlePlaceholder('新对话 · 重命名', 'circus'), false);

    assert.equal(resolveUniquePlaceholderTitle('新对话', []), '新对话');
    assert.equal(resolveUniquePlaceholderTitle('新对话', ['新对话']), '新对话 2');
    assert.equal(resolveUniquePlaceholderTitle('新对话', ['新对话', '新对话 2']), '新对话 3');
    assert.equal(resolveUniquePlaceholderTitle('自定义标题', ['自定义标题']), '自定义标题');

    // Image-only messages derive concise titles from filename or fallback to 图片对话.
    assert.equal(
      deriveChannelTitle('请查看附带的图片', [
        {
          id: 'att_1',
          kind: 'image',
          name: 'screenshot-2026.png',
          mimeType: 'image/png',
          sizeBytes: 1200,
        },
      ]),
      '图片对话',
    );
    assert.equal(
      deriveChannelTitle('请查看附带的图片', [
        {
          id: 'att_2',
          kind: 'image',
          name: '登录报错截图.png',
          mimeType: 'image/png',
          sizeBytes: 1200,
        },
      ]),
      '登录报错截图',
    );

    const store = new SqliteStore({ dbPath: ':memory:' });
    try {
      const ws = store.repos.workspaces.create({ id: 'ws_circus', name: 'circus' });
      const chLegacy = store.repos.channels.create({
        id: 'ch_legacy',
        workspaceId: ws.id,
        type: 'planner',
        title: '新对话 · circus',
        createdAt: '2026-12-17T01:00:00.000Z',
        updatedAt: '2026-12-17T01:00:00.000Z',
      });
      store.repos.messages.create({
        channelId: chLegacy.id,
        senderType: 'user',
        senderAgentId: null,
        content: '你好',
        metadata: {},
        createdAt: '2026-12-17T01:00:01.000Z',
      });
      store.repos.messages.create({
        channelId: chLegacy.id,
        senderType: 'user',
        senderAgentId: null,
        content: '请帮我排查支付回调超时的问题',
        metadata: {},
        createdAt: '2026-12-17T01:00:02.000Z',
      });
      const chEmpty1 = store.repos.channels.create({
        id: 'ch_empty_1',
        workspaceId: ws.id,
        type: 'planner',
        title: '新对话',
        createdAt: '2026-12-17T01:01:00.000Z',
        updatedAt: '2026-12-17T01:01:00.000Z',
      });
      const chEmpty2 = store.repos.channels.create({
        id: 'ch_empty_2',
        workspaceId: ws.id,
        type: 'planner',
        title: '新对话',
        createdAt: '2026-12-17T01:02:00.000Z',
        updatedAt: '2026-12-17T01:02:00.000Z',
      });
      const chEmpty3 = store.repos.channels.create({
        id: 'ch_empty_3',
        workspaceId: ws.id,
        type: 'planner',
        title: '新对话',
        createdAt: '2026-12-17T01:03:00.000Z',
        updatedAt: '2026-12-17T01:03:00.000Z',
      });

      const published: Channel[] = [];
      const reconciled = reconcileWorkspacePlaceholderTitles({
        channels: [chLegacy, chEmpty1, chEmpty2, chEmpty3],
        workspaceName: ws.name,
        channelsRepo: store.repos.channels,
        messagesRepo: store.repos.messages,
        now: () => '2026-12-17T02:00:00.000Z',
        publish: (next) => published.push(next),
      });

      assert.deepEqual(
        reconciled.map((c) => c.title),
        ['排查支付回调超时', '新对话', '新对话 2', '新对话 3'],
      );
      assert.equal(published.length, 3);
    } finally {
      store.close();
    }
  });
});
