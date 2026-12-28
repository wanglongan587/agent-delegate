import assert from 'node:assert/strict';
import { afterEach, describe, it } from 'node:test';
import type {
  Channel,
  DriversModelsResponse,
  Message,
  RosterAgent,
  Skill,
  Workspace,
} from '@agent-delegate/contracts';
import { Window } from 'happy-dom';
import { act, createElement, type ReactElement } from 'react';
import { CenterStream } from '../../app/CenterStream.js';
import { CommandDialog } from '../../shared/ui/CommandDialog.js';
import { ApiClient } from '../../shared/api/api-client.js';
import {
  applyAutocompleteReplacement,
  detectAutocompleteTrigger,
  resolveMentionsFromText,
  resolveSkillsFromText,
} from '../../shared/lib/composer-parser.js';
import {
  getSharedWsClient,
  setSharedApiClient,
  useAppStore,
} from '../../shared/state/app-store.js';
import { useChatStore } from '../thread-stream/model.js';
import { usePlanStore } from '../plan-dag/model.js';
import { useWorkbenchStore } from '../file-workbench/model.js';

(globalThis as unknown as Record<string, unknown>)['IS_REACT_ACT_ENVIRONMENT'] = true;

async function flushMicrotasks(rounds = 8): Promise<void> {
  for (let i = 0; i < rounds; i += 1) {
    await Promise.resolve();
  }
}

function makeJsonResponse(status: number, body: unknown): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { 'content-type': 'application/json' },
  });
}

interface DomCtx {
  readonly window: Window;
  readonly container: HTMLElement;
  readonly render: (el: ReactElement) => Promise<void>;
  readonly click: (el: Element) => Promise<void>;
  readonly setInputValue: (
    el: HTMLTextAreaElement,
    value: string,
    cursor?: number,
  ) => Promise<void>;
  readonly key: (
    el: { dispatchEvent(ev: unknown): boolean },
    key: string,
    init?: {
      readonly ctrlKey?: boolean;
      readonly metaKey?: boolean;
      readonly shiftKey?: boolean;
      readonly isComposing?: boolean;
      readonly keyCode?: number;
    },
  ) => Promise<void>;
  readonly cleanup: () => Promise<void>;
}

async function createDomCtx(): Promise<DomCtx> {
  const win = new Window({ url: 'http://127.0.0.1:4123/', width: 1440, height: 900 });
  const keys = [
    'window',
    'document',
    'HTMLElement',
    'HTMLButtonElement',
    'HTMLTextAreaElement',
    'Element',
    'Node',
    'localStorage',
    'sessionStorage',
    'Event',
    'KeyboardEvent',
    'MouseEvent',
    'PointerEvent',
    'ResizeObserver',
    'requestAnimationFrame',
    'cancelAnimationFrame',
  ] as const;

  const prev = new Map<string, PropertyDescriptor | undefined>();
  for (const k of keys) {
    prev.set(k, Object.getOwnPropertyDescriptor(globalThis, k));
  }

  class StubResizeObserver {
    observe(): void {}
    unobserve(): void {}
    disconnect(): void {}
  }

  const values: Record<(typeof keys)[number], unknown> = {
    window: win,
    document: win.document,
    HTMLElement: win.HTMLElement,
    HTMLButtonElement: win.HTMLButtonElement,
    HTMLTextAreaElement: win.HTMLTextAreaElement,
    Element: win.Element,
    Node: win.Node,
    localStorage: win.localStorage,
    sessionStorage: win.sessionStorage,
    Event: win.Event,
    KeyboardEvent: win.KeyboardEvent,
    MouseEvent: win.MouseEvent,
    PointerEvent: (win as unknown as Record<string, unknown>).PointerEvent ?? win.MouseEvent,
    ResizeObserver: StubResizeObserver,
    requestAnimationFrame: (cb: (t: number) => void) =>
      globalThis.setTimeout(() => cb(Date.now()), 0),
    cancelAnimationFrame: (id: ReturnType<typeof setTimeout>) => {
      globalThis.clearTimeout(id);
    },
  };

  for (const k of keys) {
    Object.defineProperty(globalThis, k, { value: values[k], configurable: true, writable: true });
  }

  const { createRoot } = await import('react-dom/client');
  const container = globalThis.document.createElement('div');
  globalThis.document.body.appendChild(container);
  const root = createRoot(container);

  return {
    window: win,
    container,
    async render(el: ReactElement) {
      await act(async () => {
        root.render(el);
        await flushMicrotasks();
      });
    },
    async click(el: Element) {
      await act(async () => {
        (el as unknown as { dispatchEvent(ev: unknown): boolean }).dispatchEvent(
          new win.MouseEvent('click', { bubbles: true, cancelable: true }),
        );
        await flushMicrotasks();
      });
    },
    async setInputValue(el: HTMLTextAreaElement, value: string, cursor?: number) {
      await act(async () => {
        const setter = Object.getOwnPropertyDescriptor(
          win.HTMLTextAreaElement.prototype,
          'value',
        )?.set;
        setter?.call(el, value);
        const pos = cursor ?? value.length;
        try {
          el.setSelectionRange(pos, pos);
        } catch {
          // ignore
        }
        el.dispatchEvent(new globalThis.Event('input', { bubbles: true }));
        await flushMicrotasks();
      });
    },
    async key(el, key, init = {}) {
      await act(async () => {
        const ev = new globalThis.KeyboardEvent('keydown', {
          key,
          bubbles: true,
          cancelable: true,
          ctrlKey: init.ctrlKey ?? false,
          metaKey: init.metaKey ?? false,
          shiftKey: init.shiftKey ?? false,
        });
        if (init.isComposing) {
          Object.defineProperty(ev, 'isComposing', { value: true });
        }
        if (init.keyCode !== undefined) {
          Object.defineProperty(ev, 'keyCode', { value: init.keyCode });
        }
        el.dispatchEvent(ev);
        await flushMicrotasks();
      });
    },
    async cleanup() {
      await act(async () => {
        root.unmount();
        await flushMicrotasks(4);
      });
      await win.close();
      for (const k of keys) {
        const d = prev.get(k);
        if (d !== undefined) {
          Object.defineProperty(globalThis, k, d);
        } else {
          Reflect.deleteProperty(globalThis, k);
        }
      }
    },
  };
}

const sampleWs: Workspace = {
  id: 'ws_2b1',
  name: 'Composer Repo',
  kind: 'git',
  repoPath: 'D:/repos/composer',
  defaultBranch: 'main',
  defaultTrustMode: 'sandbox_smart',
  worktreeInitHook: null,
  worktreeInclude: [],
  memoryPath: '/state/memories/workspaces/ws_2b1.md',
  linkedRepoDocPaths: [],
  createdAt: '2026-12-01T00:00:00.000Z',
  updatedAt: '2026-12-01T00:00:00.000Z',
};

const chA: Channel = {
  id: 'ch_a',
  workspaceId: 'ws_2b1',
  type: 'planner',
  title: '会话 A',
  pinned: false,
  isolationMode: 'local',
  defaultRoleId: 'ag_1',
  sessionModelOverride: 'gpt-5.4',
  sessionEffortOverride: 'medium',
  autoApprovePlans: false,
  plannerAgentId: 'ag_1',
  activePlanId: null,
  createdAt: '2026-12-01T00:00:00.000Z',
  updatedAt: '2026-12-01T00:00:00.000Z',
};

const chB: Channel = {
  ...chA,
  id: 'ch_b',
  title: '会话 B',
};

const chGroup: Channel = {
  ...chA,
  id: 'ch_group',
  type: 'group',
  title: '评审群聊',
  defaultResponderMode: 'auto',
  defaultResponderMemberId: null,
};

const agent1: RosterAgent = {
  id: 'ag_1',
  displayName: 'Alpha Architect',
  avatar: null,
  monogram: 'AA',
  domain: 'engineering',
  canDelegate: true,
  specialtySummary: 'Architecture',
  adapterId: 'codex',
  model: 'gpt-5.4',
  reasoningEffort: 'medium',
  personaPrompt: '',
  skillIds: [],
  mcpRefs: [],
  defaultTrustMode: 'strict',
  memoPath: '/state/memories/agents/ag_1.md',
  isBuiltinPreset: false,
  enabled: true,
  createdAt: '2026-12-01T00:00:00.000Z',
  updatedAt: '2026-12-01T00:00:00.000Z',
};

const agent2: RosterAgent = {
  ...agent1,
  id: 'ag_2',
  displayName: 'Beta Reviewer',
  monogram: 'BR',
  adapterId: 'claude-code',
  model: 'claude-sonnet-4-5',
};

const skill1: Skill = {
  id: 'sk_audit',
  name: 'code-audit',
  description: 'Run thorough boundary audit',
  skillMdPath: '/skills/code-audit/SKILL.md',
  source: 'user',
  originPath: null,
  hasTemplates: false,
  enabled: true,
  createdAt: '2026-12-01T00:00:00.000Z',
  updatedAt: '2026-12-01T00:00:00.000Z',
};

const driversModels: DriversModelsResponse = {
  probedAt: '2026-12-01T00:00:00.000Z',
  cached: true,
  engines: [
    {
      adapterId: 'codex',
      displayName: 'OpenAI Codex',
      executable: true,
      installed: true,
      executablePath: '/usr/bin/codex',
      version: '0.42.0',
      authStatus: 'authenticated',
      credentialSource: '~/.codex/auth.json',
      models: ['gpt-5.4', 'gpt-5.3-codex'],
      defaultModel: 'gpt-5.4',
      modelVariants: {},
      supportedEfforts: ['low', 'medium', 'high', 'xhigh'],
      defaultEffort: 'medium',
      supportsManualModel: true,
      configSources: ['~/.codex/config.toml'],
      quota: null,
      probedAt: '2026-12-01T00:00:00.000Z',
      error: null,
    },
    {
      adapterId: 'claude-code',
      displayName: 'Claude Code',
      executable: true,
      installed: true,
      executablePath: '/usr/bin/claude',
      version: '2.1.0',
      authStatus: 'authenticated',
      credentialSource: '~/.claude',
      models: ['claude-sonnet-4-5'],
      defaultModel: 'claude-sonnet-4-5',
      modelVariants: {},
      supportedEfforts: ['low', 'medium', 'high'],
      defaultEffort: 'medium',
      supportsManualModel: true,
      configSources: ['~/.claude/settings.json'],
      quota: null,
      probedAt: '2026-12-01T00:00:00.000Z',
      error: null,
    },
  ],
  readonlyIntegrations: [],
};

function makeUserMsg(channelId: string, id: number, content: string): Message {
  return {
    id,
    channelId,
    senderType: 'user',
    senderAgentId: null,
    content,
    metadata: {},
    createdAt: '2026-12-01T00:00:10.000Z',
  };
}

function resetStores(): void {
  getSharedWsClient().close();
  useAppStore.getState().reset();
  useChatStore.getState().reset();
  usePlanStore.getState().reset();
  useWorkbenchStore.getState().reset();
}

function seedStores(overrides?: {
  readonly drivers?: DriversModelsResponse;
  readonly channelId?: string;
}): void {
  resetStores();
  useAppStore.setState({
    token: 'tok_2b1',
    authStatus: 'authenticated',
    initialDataLoaded: true,
    workspaces: [sampleWs],
    selectedWorkspaceId: 'ws_2b1',
    rosterAgents: [agent1, agent2],
    skills: [skill1],
    driversModels: overrides?.drivers ?? driversModels,
  });
  useChatStore.setState({
    channelsByWorkspace: { ws_2b1: [chA, chB, chGroup] },
    selectedChannelId: overrides?.channelId ?? 'ch_a',
    messagesByChannel: { ch_a: [], ch_b: [], ch_group: [] },
  });
}

afterEach(() => {
  resetStores();
});

describe('Step 2B-1 · 输入解析、空态草稿、运行控制与并发防误清', () => {
  it('纯输入解析器准确处理 @mention、/skill 触发替换与解析', () => {
    const t = detectAutocompleteTrigger('请帮我查看 /aud', 10);
    assert.ok(t);
    assert.equal(t.kind, 'skill');
    assert.equal(t.query, 'aud');
    const replaced = applyAutocompleteReplacement('请帮我查看 /aud 边界', t, {
      kind: 'skill',
      skill: skill1,
    });
    assert.equal(replaced.nextText, '请帮我查看 /code-audit  边界');
    assert.deepEqual(resolveSkillsFromText(replaced.nextText, [skill1], []), ['sk_audit']);
    assert.deepEqual(
      resolveMentionsFromText('@Alpha Architect 请审阅', [agent1, agent2], [], false),
      ['ag_1'],
    );
    assert.deepEqual(resolveMentionsFromText('@all 请大家一起看', [agent1, agent2], [], true), [
      'ag_1',
      'ag_2',
    ]);
    assert.deepEqual(resolveMentionsFromText('@all 请单人看', [agent1, agent2], [], false), []);
  });

  it('空态示例只填草稿不发送，且已有草稿时绝不覆盖；ComposerShell 常驻交互目标 <= 4', async () => {
    const calls: Array<{ url: string; body?: unknown }> = [];
    setSharedApiClient(
      new ApiClient({
        baseUrl: 'http://127.0.0.1:4123',
        getToken: () => 'tok_2b1',
        fetchImpl: async (url, init) => {
          calls.push({ url, body: init?.body ? JSON.parse(String(init.body)) : undefined });
          return makeJsonResponse(201, { message: makeUserMsg('ch_a', 1, 'ok') });
        },
      }),
    );
    seedStores();

    const dom = await createDomCtx();
    try {
      await dom.render(createElement(CenterStream));

      // Persistent footer actions <= 4
      const footerTargets = dom.container.querySelectorAll(
        '.ui-composer-shell__footer button, .ui-composer-shell__footer [role="combobox"]',
      );
      assert.ok(footerTargets.length <= 4, `常驻操作应 <= 4，实际 ${footerTargets.length}`);

      // Click starter prompt when draft is empty -> fills draft, does NOT auto-send
      const starterBtns = Array.from(dom.container.querySelectorAll('button.starter-item'));
      assert.equal(starterBtns.length, 2);
      await dom.click(starterBtns[0]!);
      const textarea = dom.container.querySelector('#composer-input') as HTMLTextAreaElement;
      assert.match(textarea.value, /请阅读当前目录的关键模块/);
      assert.equal(calls.length, 0, '点击示例不得直接发出消息');

      // Type custom draft, then click second starter prompt -> MUST NOT overwrite existing draft
      await dom.setInputValue(textarea, '我自己的重要草稿');
      await dom.click(starterBtns[1]!);
      assert.equal(
        (dom.container.querySelector('#composer-input') as HTMLTextAreaElement).value,
        '我自己的重要草稿',
        '已有草稿时点击示例绝不可覆盖',
      );
      assert.match(dom.container.textContent ?? '', /草稿已有内容，未覆盖示例/);
    } finally {
      await dom.cleanup();
    }
  });

  it('空闲 Enter 发送、Shift+Enter 换行、IME 组字与 @// 补全优先消费、保留 mention/skill/role/model', async () => {
    const posted: Array<{ url: string; body: Record<string, unknown> }> = [];
    setSharedApiClient(
      new ApiClient({
        baseUrl: 'http://127.0.0.1:4123',
        getToken: () => 'tok_2b1',
        fetchImpl: async (url, init) => {
          const body = init?.body ? (JSON.parse(String(init.body)) as Record<string, unknown>) : {};
          posted.push({ url, body });
          return makeJsonResponse(201, {
            message: makeUserMsg('ch_a', posted.length, String(body.content ?? '')),
          });
        },
      }),
    );
    seedStores();

    const dom = await createDomCtx();
    try {
      await dom.render(createElement(CenterStream));
      const textarea = dom.container.querySelector('#composer-input') as HTMLTextAreaElement;

      // IME composing Enter must NOT send
      await dom.setInputValue(textarea, '正在拼音输入');
      await dom.key(textarea, 'Enter', { isComposing: true, keyCode: 229 });
      assert.equal(posted.length, 0, '中文组字期间 Enter 不得发送');

      // Shift+Enter must NOT send
      await dom.key(textarea, 'Enter', { shiftKey: true });
      assert.equal(posted.length, 0, 'Shift+Enter 换行不得发送');

      // "/" autocomplete consumes Enter (does not send) and preserves surrounding text
      await dom.setInputValue(textarea, '先执行 /code', 11);
      assert.ok(dom.container.querySelector('.mention-popover[role="listbox"]'));
      await dom.key(textarea, 'Enter');
      assert.equal(posted.length, 0, '补全展开时 Enter 应消费补全而非发送');
      assert.match(
        (dom.container.querySelector('#composer-input') as HTMLTextAreaElement).value,
        /先执行 \/code-audit /,
      );

      // "@" autocomplete click writes back and preserves skill + mention
      const currentVal = (dom.container.querySelector('#composer-input') as HTMLTextAreaElement)
        .value;
      await dom.setInputValue(textarea, `${currentVal}@Alpha`, currentVal.length + 6);
      const opt = dom.container.querySelector('.mention-item[role="option"]');
      assert.ok(opt);
      await dom.click(opt);
      assert.equal(posted.length, 0, '点击补全候选不得顺带发送');

      // Now plain Enter sends with both mentionedAgentIds and mentionedSkillIds
      await dom.key(textarea, 'Enter');
      assert.equal(posted.length, 1);
      assert.deepEqual(posted[0]!.body.mentionedAgentIds, ['ag_1']);
      assert.deepEqual(posted[0]!.body.mentionedSkillIds, ['sk_audit']);
    } finally {
      await dom.cleanup();
    }
  });

  it('运行态：鼠标「运行操作」支持排队与插话，Enter 排队、Mod+Enter 插话、abort_resume 如实说明、停止前确认排队数量且取消无副作用', async () => {
    const calls: Array<{ url: string; body?: Record<string, unknown> }> = [];
    setSharedApiClient(
      new ApiClient({
        baseUrl: 'http://127.0.0.1:4123',
        getToken: () => 'tok_2b1',
        fetchImpl: async (url, init) => {
          const body = init?.body
            ? (JSON.parse(String(init.body)) as Record<string, unknown>)
            : undefined;
          calls.push({ url, body });
          if (url.endsWith('/queue')) {
            return makeJsonResponse(201, {
              channelId: 'ch_a',
              queueItemId: `q_${calls.length}`,
              position: 1,
              queuedCount: 2,
              queuedRunIds: ['q_1', 'q_2'],
            });
          }
          if (url.endsWith('/steer')) {
            return makeJsonResponse(200, {
              channelId: 'ch_a',
              mode: 'abort_resume',
              runId: 'run_next',
            });
          }
          if (url.endsWith('/abort')) {
            return makeJsonResponse(200, {
              channelId: 'ch_a',
              abortedRunIds: ['run_1'],
              clearedQueueCount: 2,
              status: 'aborted',
            });
          }
          return makeJsonResponse(200, {});
        },
      }),
    );
    seedStores();
    useChatStore.setState({
      activeRunIdsByChannel: { ch_a: ['run_1'] },
      queuedCountByChannel: { ch_a: 1 },
      queuedItemsByChannel: {
        ch_a: [{ queueItemId: 'q_0', preview: 'Existing queued task', position: 1 }],
      },
    });

    const dom = await createDomCtx();
    try {
      await dom.render(createElement(CenterStream));

      // Verify persistent footer actions <= 4 while running (role, effort, run-actions, stop)
      const footerTargets = dom.container.querySelectorAll(
        '.ui-composer-shell__footer button, .ui-composer-shell__footer [role="combobox"]',
      );
      assert.equal(footerTargets.length, 4);

      const textarea = dom.container.querySelector('#composer-input') as HTMLTextAreaElement;

      // Mouse run-actions with empty draft -> Queue & Steer items are disabled
      const runActionsBtn = dom.container.querySelector(
        '#btn-composer-run-actions',
      ) as HTMLButtonElement;
      assert.ok(runActionsBtn);
      await dom.click(runActionsBtn);
      const menuItemsDisabled = Array.from(
        globalThis.document.querySelectorAll<HTMLButtonElement>(
          '.composer-run-menu button[role="menuitem"]',
        ),
      );
      assert.equal(menuItemsDisabled.length, 2);
      assert.equal(
        menuItemsDisabled.every((b) => b.disabled),
        true,
      );

      // Type draft -> mouse click 排队 in menu (includes roleId/modelOverride/effortOverride)
      await dom.setInputValue(textarea, '追加一条排队任务');
      const queueMenuItem = Array.from(
        globalThis.document.querySelectorAll<HTMLButtonElement>(
          '.composer-run-menu button[role="menuitem"]',
        ),
      ).find((b) => b.textContent?.includes('排队'));
      assert.ok(queueMenuItem);
      assert.equal(queueMenuItem.disabled, false);
      await dom.click(queueMenuItem);
      const queueCall = calls.find((c) => c.url.endsWith('/queue'));
      assert.ok(queueCall);
      assert.equal(queueCall.body?.roleId, 'ag_1');
      assert.equal(queueCall.body?.modelOverride, 'gpt-5.4');
      assert.equal(queueCall.body?.effortOverride, 'medium');

      // Keyboard Mod+Enter triggers steer and surfaces abort_resume notice truthfully
      await dom.setInputValue(textarea, '优先处理空指针');
      await dom.key(textarea, 'Enter', { ctrlKey: true });
      assert.ok(calls.some((c) => c.url.endsWith('/steer')));
      assert.match(dom.container.textContent ?? '', /已中止原回合并续跑/);

      // Keyboard plain Enter while running triggers queue (not send)
      const prevQueueCount = calls.filter((c) => c.url.endsWith('/queue')).length;
      await dom.setInputValue(textarea, '键盘回车排队');
      await dom.key(textarea, 'Enter');
      assert.equal(calls.filter((c) => c.url.endsWith('/queue')).length, prevQueueCount + 1);

      // Click 停止 while queuedCount === 2 -> opens confirmation modal; Cancel has ZERO side effects
      const stopBtn = Array.from(dom.container.querySelectorAll('button')).find(
        (b) => b.textContent?.trim() === '停止',
      );
      assert.ok(stopBtn);
      await dom.click(stopBtn);
      assert.match(globalThis.document.body.textContent ?? '', /停止并清空 2 条待发消息/);
      const cancelBtn = Array.from(
        globalThis.document.querySelectorAll('.modal-dialog button'),
      ).find((b) => b.textContent?.trim() === '取消');
      assert.ok(cancelBtn);
      await dom.click(cancelBtn);
      assert.equal(
        calls.filter((c) => c.url.endsWith('/abort')).length,
        0,
        '取消停止不得发送 abort 请求',
      );
      assert.equal(useChatStore.getState().queuedCountByChannel['ch_a'], 2);

      // Click 停止 again and confirm -> aborts and clears queue
      await dom.click(stopBtn);
      const confirmBtn = Array.from(
        globalThis.document.querySelectorAll('.modal-dialog button'),
      ).find((b) => b.textContent?.includes('停止并清空 2 条待发消息'));
      assert.ok(confirmBtn);
      await dom.click(confirmBtn);
      assert.equal(calls.filter((c) => c.url.endsWith('/abort')).length, 1);
      assert.equal(useChatStore.getState().queuedCountByChannel['ch_a'], 0);
    } finally {
      await dom.cleanup();
    }
  });

  it('双击防重、断线/失败保留草稿与引用、提交后继续输入不误清、A 会话迟到响应不误清 B 草稿', async () => {
    let failFirst = true;
    let resolveDelayedA: ((res: Response) => void) | null = null;
    const posted: Array<{ url: string; body: Record<string, unknown> }> = [];

    setSharedApiClient(
      new ApiClient({
        baseUrl: 'http://127.0.0.1:4123',
        getToken: () => 'tok_2b1',
        fetchImpl: async (url, init) => {
          const body = init?.body ? (JSON.parse(String(init.body)) as Record<string, unknown>) : {};
          posted.push({ url, body });
          if (failFirst) {
            failFirst = false;
            throw new TypeError('Failed to fetch');
          }
          if (url.includes('/ch_a/messages') && String(body.content).includes('延迟发送')) {
            return new Promise<Response>((resolve) => {
              resolveDelayedA = resolve;
            });
          }
          return makeJsonResponse(201, {
            message: makeUserMsg('ch_a', posted.length, String(body.content ?? '')),
          });
        },
      }),
    );
    seedStores();

    const dom = await createDomCtx();
    try {
      await dom.render(createElement(CenterStream));
      const textarea = dom.container.querySelector('#composer-input') as HTMLTextAreaElement;

      // 1. Network disconnect failure preserves BOTH draft and @mention / /skill references
      await dom.setInputValue(textarea, '@Alpha Architect /code-audit 修复边界');
      const sendBtn = Array.from(dom.container.querySelectorAll('button')).find(
        (b) => b.textContent?.trim() === '发送',
      )!;
      await dom.click(sendBtn);
      assert.equal(posted.length, 1);
      assert.equal(
        (dom.container.querySelector('#composer-input') as HTMLTextAreaElement).value,
        '@Alpha Architect /code-audit 修复边界',
        '断线失败必须保留草稿',
      );
      assert.match(dom.container.textContent ?? '', /草稿与引用已保留/);

      // Retry succeeds with identical mention & skill IDs preserved!
      await dom.click(sendBtn);
      assert.equal(posted.length, 2);
      assert.deepEqual(posted[1]!.body.mentionedAgentIds, ['ag_1']);
      assert.deepEqual(posted[1]!.body.mentionedSkillIds, ['sk_audit']);
      assert.equal(
        (dom.container.querySelector('#composer-input') as HTMLTextAreaElement).value,
        '',
      );

      // 2. Double-click dedup + typing after submit + late A response after switching to B
      await dom.setInputValue(textarea, 'A 的延迟发送');
      await dom.click(sendBtn);
      // Immediate second click while A is in-flight -> ignored!
      await dom.click(sendBtn);
      assert.equal(posted.length, 3, '提交中双击不得发出重复请求');

      // Continue typing in A while A's request is still in-flight!
      await dom.setInputValue(textarea, 'A 提交后新输入的后续草稿');

      // Switch to Session B and type B's draft while A's request is STILL pending
      await act(async () => {
        useChatStore.setState({ selectedChannelId: 'ch_b' });
        await flushMicrotasks();
      });
      const textareaB = dom.container.querySelector('#composer-input') as HTMLTextAreaElement;
      await dom.setInputValue(textareaB, 'B 会话独立草稿');

      // Now Session A's delayed response arrives!
      assert.ok(resolveDelayedA);
      await act(async () => {
        resolveDelayedA!(
          makeJsonResponse(201, { message: makeUserMsg('ch_a', 99, 'A 的延迟发送') }),
        );
        await flushMicrotasks(10);
      });

      // B's draft MUST be completely untouched!
      assert.equal(
        (dom.container.querySelector('#composer-input') as HTMLTextAreaElement).value,
        'B 会话独立草稿',
        'A 会话迟到响应绝不得误清 B 会话草稿',
      );

      // Switch back to A -> A's NEW post-submit text MUST still be preserved (only submitted version would clear)!
      await act(async () => {
        useChatStore.setState({ selectedChannelId: 'ch_a' });
        await flushMicrotasks();
      });
      assert.equal(
        (dom.container.querySelector('#composer-input') as HTMLTextAreaElement).value,
        'A 提交后新输入的后续草稿',
        '提交后继续输入的新版本草稿不得被旧提交成功回执清空',
      );
    } finally {
      await dom.cleanup();
    }
  });

  it('引擎不可用时展示恢复横幅并支持一键切换可用引擎且不丢草稿', async () => {
    const patches: Array<Record<string, unknown>> = [];
    setSharedApiClient(
      new ApiClient({
        baseUrl: 'http://127.0.0.1:4123',
        getToken: () => 'tok_2b1',
        fetchImpl: async (url, init) => {
          if (init?.method === 'PATCH' && url.endsWith('/api/channels/ch_a')) {
            const body = JSON.parse(String(init.body)) as Record<string, unknown>;
            patches.push(body);
            return makeJsonResponse(200, { channel: { ...chA, ...body } });
          }
          return makeJsonResponse(200, {});
        },
      }),
    );

    const degradedDrivers: DriversModelsResponse = {
      ...driversModels,
      engines: [
        { ...driversModels.engines[0]!, authStatus: 'unauthenticated', error: '登录已过期' },
        driversModels.engines[1]!,
      ],
    };
    seedStores({ drivers: degradedDrivers });

    const dom = await createDomCtx();
    try {
      await dom.render(createElement(CenterStream));
      const textarea = dom.container.querySelector('#composer-input') as HTMLTextAreaElement;
      await dom.setInputValue(textarea, '引擎故障时保住这段草稿');

      assert.match(dom.container.textContent ?? '', /当前无法执行任务/);
      const switchBtn = Array.from(dom.container.querySelectorAll('button')).find((b) =>
        b.textContent?.includes('切换到 Claude Code'),
      );
      assert.ok(switchBtn);
      await dom.click(switchBtn);
      assert.equal(patches.length, 1);
      assert.equal(patches[0]!.sessionAdapterOverride, 'claude-code');
      assert.equal(
        (dom.container.querySelector('#composer-input') as HTMLTextAreaElement).value,
        '引擎故障时保住这段草稿',
      );
    } finally {
      await dom.cleanup();
    }
  });

  it('B-01 卸载重挂后迟到回执不丢新稿与引用，覆盖发送、排队、插话、失败重试与重挂防重提交', async () => {
    const calls: Array<{ url: string; body: Record<string, unknown> }> = [];
    const pendingResolvers: Array<(res: Response) => void> = [];
    let shouldFailNext = false;

    setSharedApiClient(
      new ApiClient({
        baseUrl: 'http://127.0.0.1:4123',
        getToken: () => 'tok_2b1',
        fetchImpl: async (url, init) => {
          const body = init?.body ? (JSON.parse(String(init.body)) as Record<string, unknown>) : {};
          calls.push({ url, body });
          if (shouldFailNext) {
            shouldFailNext = false;
            return makeJsonResponse(500, { error: '后端暂不可用' });
          }
          if (url.endsWith('/messages') || url.endsWith('/queue') || url.endsWith('/steer')) {
            return new Promise<Response>((resolve) => {
              pendingResolvers.push(resolve);
            });
          }
          return makeJsonResponse(200, {});
        },
      }),
    );
    seedStores();

    const dom = await createDomCtx();
    try {
      // 1. 发送 old -> 卸载 CenterStream（模拟 Ctrl+3 切记忆与规则）-> 重挂（切回对话）-> 防重复提交 + 输入新稿与引用 -> 放行旧回执
      await dom.render(createElement(CenterStream));
      const textarea1 = dom.container.querySelector('#composer-input') as HTMLTextAreaElement;
      await dom.setInputValue(textarea1, 'old');
      const sendBtn1 = Array.from(dom.container.querySelectorAll('button')).find(
        (b) => b.textContent?.trim() === '发送',
      )!;
      await dom.click(sendBtn1);
      assert.equal(calls.length, 1);

      // 卸载中央流
      await dom.render(createElement('div', { id: 'assets-placeholder' }, '记忆与规则'));
      assert.equal(dom.container.querySelector('#composer-input'), null);

      // 重挂中央流
      await dom.render(createElement(CenterStream));
      const textarea2 = dom.container.querySelector('#composer-input') as HTMLTextAreaElement;
      assert.equal(textarea2.value, 'old');

      // 重挂后提交锁仍生效：立即点发送不得重复发出 POST
      const sendBtn2 = Array.from(dom.container.querySelectorAll('button')).find(
        (b) => b.textContent?.trim() === '发送',
      )!;
      await dom.click(sendBtn2);
      assert.equal(calls.length, 1, '重挂后旧提交仍在进行中，禁止重复提交');

      // 输入带引用的新稿
      await dom.setInputValue(textarea2, 'NEW MUST KEEP @Alpha Architect /code-audit');

      // 放行旧 POST 201 回执
      await act(async () => {
        pendingResolvers.shift()!(
          makeJsonResponse(201, { message: makeUserMsg('ch_a', 101, 'old') }),
        );
        await flushMicrotasks(10);
      });

      assert.equal(
        (dom.container.querySelector('#composer-input') as HTMLTextAreaElement).value,
        'NEW MUST KEEP @Alpha Architect /code-audit',
        '旧实例迟到 201 回执绝不得清空重挂后的新稿',
      );

      // 2. 失败重试跨卸载重挂：先失败再卸载重挂，草稿与错误提示保留，重试成功带回 mention/skill
      shouldFailNext = true;
      await dom.click(sendBtn2);
      assert.equal(calls.length, 2);
      await dom.render(createElement('div', null, '记忆与规则'));
      await dom.render(createElement(CenterStream));
      assert.equal(
        (dom.container.querySelector('#composer-input') as HTMLTextAreaElement).value,
        'NEW MUST KEEP @Alpha Architect /code-audit',
      );
      assert.match(dom.container.textContent ?? '', /后端暂不可用/);
      const retryBtn = Array.from(dom.container.querySelectorAll('button')).find(
        (b) => b.textContent?.trim() === '发送',
      )!;
      await dom.click(retryBtn);
      assert.equal(calls.length, 3);
      assert.deepEqual(calls[2]!.body.mentionedAgentIds, ['ag_1']);
      assert.deepEqual(calls[2]!.body.mentionedSkillIds, ['sk_audit']);
      await act(async () => {
        pendingResolvers.shift()!(
          makeJsonResponse(201, { message: makeUserMsg('ch_a', 102, 'ok') }),
        );
        await flushMicrotasks(10);
      });
      assert.equal(
        (dom.container.querySelector('#composer-input') as HTMLTextAreaElement).value,
        '',
      );

      // 3. 排队（queue）与插话（steer）跨卸载重挂迟到回执同样不误清后续新稿
      await act(async () => {
        useChatStore.setState({
          activeRunIdsByChannel: { ch_a: ['run_1'] },
          queuedCountByChannel: { ch_a: 0 },
        });
        await flushMicrotasks();
      });
      const textarea3 = dom.container.querySelector('#composer-input') as HTMLTextAreaElement;
      await dom.setInputValue(textarea3, 'queue old');
      await dom.key(textarea3, 'Enter');
      assert.equal(calls.filter((c) => c.url.endsWith('/queue')).length, 1);
      await dom.render(createElement('div', null, '记忆与规则'));
      await dom.render(createElement(CenterStream));
      const textarea4 = dom.container.querySelector('#composer-input') as HTMLTextAreaElement;
      await dom.setInputValue(textarea4, 'QUEUE NEW MUST KEEP');
      await act(async () => {
        pendingResolvers.shift()!(
          makeJsonResponse(201, {
            channelId: 'ch_a',
            queueItemId: 'q_late',
            position: 1,
            queuedCount: 1,
            queuedRunIds: ['q_late'],
          }),
        );
        await flushMicrotasks(10);
      });
      assert.equal(
        (dom.container.querySelector('#composer-input') as HTMLTextAreaElement).value,
        'QUEUE NEW MUST KEEP',
      );

      // 插话 steer 跨卸载重挂
      await dom.key(textarea4, 'Enter', { ctrlKey: true });
      assert.equal(calls.filter((c) => c.url.endsWith('/steer')).length, 1);
      await dom.render(createElement('div', null, '记忆与规则'));
      await dom.render(createElement(CenterStream));
      const textarea5 = dom.container.querySelector('#composer-input') as HTMLTextAreaElement;
      await dom.setInputValue(textarea5, 'STEER NEW MUST KEEP');
      await act(async () => {
        pendingResolvers.shift()!(
          makeJsonResponse(200, {
            channelId: 'ch_a',
            mode: 'abort_resume',
            runId: 'run_2',
          }),
        );
        await flushMicrotasks(10);
      });
      assert.equal(
        (dom.container.querySelector('#composer-input') as HTMLTextAreaElement).value,
        'STEER NEW MUST KEEP',
      );
      assert.match(dom.container.textContent ?? '', /已中止原回合并续跑/);
    } finally {
      await dom.cleanup();
    }
  });

  it('B-05 主停止入口区分已知零、已知 N、未知（缺失计数/排队未回执/断线恢复），取消零请求且失败可重试', async () => {
    const abortCalls: string[] = [];
    let failNextAbort = false;
    let resolvePendingQueue: ((res: Response) => void) | null = null;

    setSharedApiClient(
      new ApiClient({
        baseUrl: 'http://127.0.0.1:4123',
        getToken: () => 'tok_2b1',
        fetchImpl: async (url) => {
          if (url.endsWith('/queue')) {
            return new Promise<Response>((resolve) => {
              resolvePendingQueue = resolve;
            });
          }
          if (url.endsWith('/abort')) {
            abortCalls.push(url);
            if (failNextAbort) {
              failNextAbort = false;
              return makeJsonResponse(500, { error: '停止接口失败' });
            }
            return makeJsonResponse(200, {
              channelId: 'ch_a',
              abortedRunIds: ['run_1'],
              clearedQueueCount: 0,
              status: 'aborted',
            });
          }
          return makeJsonResponse(200, { channels: [chA], messages: [] });
        },
      }),
    );
    seedStores();
    // 1. 计数和列表均缺失 -> 必须视为未知并弹出确认，取消发出 0 次 abort
    useChatStore.setState({
      activeRunIdsByChannel: { ch_a: ['run_1'] },
      queuedCountByChannel: {},
      queuedItemsByChannel: {},
    });

    const dom = await createDomCtx();
    try {
      await dom.render(createElement(CenterStream));
      const stopBtn = () =>
        Array.from(dom.container.querySelectorAll('button')).find(
          (b) => b.textContent?.trim() === '停止',
        )!;

      await dom.click(stopBtn());
      assert.match(globalThis.document.body.textContent ?? '', /可能清空待发队列/);
      assert.equal(abortCalls.length, 0, '未知队列态点停止必须先确认而非直接发出 abort');
      const cancelBtn = Array.from(
        globalThis.document.querySelectorAll('.modal-dialog button'),
      ).find((b) => b.textContent?.trim() === '取消')!;
      await dom.click(cancelBtn);
      assert.equal(abortCalls.length, 0, '取消确认必须保持 0 次 abort 请求');

      // 2. 已知零但有排队请求尚未回执 -> 必须视为未知并确认
      await act(async () => {
        useChatStore.setState({
          queuedCountByChannel: { ch_a: 0 },
          queuedItemsByChannel: { ch_a: [] },
        });
        await flushMicrotasks();
      });
      const textarea = dom.container.querySelector('#composer-input') as HTMLTextAreaElement;
      await dom.setInputValue(textarea, '排队中尚未回执');
      await dom.key(textarea, 'Enter');
      assert.ok(resolvePendingQueue, '排队请求应处于未回执状态');
      await dom.click(stopBtn());
      assert.match(globalThis.document.body.textContent ?? '', /排队请求尚未回执/);
      assert.equal(abortCalls.length, 0);
      await dom.click(
        Array.from(globalThis.document.querySelectorAll('.modal-dialog button')).find(
          (b) => b.textContent?.trim() === '取消',
        )!,
      );
      await act(async () => {
        resolvePendingQueue!(
          makeJsonResponse(201, {
            channelId: 'ch_a',
            queueItemId: 'q_1',
            position: 1,
            queuedCount: 1,
            queuedRunIds: ['q_1'],
          }),
        );
        await flushMicrotasks(8);
      });

      // 3. 断线恢复后仍有活动运行 -> 原已知 0 失效，转为未知需确认
      await act(async () => {
        useChatStore.setState({
          queuedCountByChannel: { ch_a: 0 },
          queuedItemsByChannel: { ch_a: [] },
        });
        await useChatStore.getState().reconcileAfterDaemonReconnect({
          daemonRestarted: false,
          serverActiveRunCount: 1,
          workspaceId: 'ws_2b1',
        });
        await flushMicrotasks(6);
      });
      await dom.click(stopBtn());
      assert.match(
        globalThis.document.body.textContent ?? '',
        /连接恢复后待发队列数量尚未重新同步/,
      );
      assert.equal(abortCalls.length, 0);

      // 4. 停止失败保留弹窗并给出可重试错误，再次点击确认成功
      failNextAbort = true;
      const confirmUnknown = () =>
        Array.from(globalThis.document.querySelectorAll('.modal-dialog button')).find((b) =>
          b.textContent?.includes('停止并可能清空待发队列'),
        )!;
      await dom.click(confirmUnknown());
      assert.equal(abortCalls.length, 1);
      assert.ok(globalThis.document.querySelector('.modal-dialog'), '停止失败时应保留弹窗以便重试');
      assert.match(
        globalThis.document.querySelector('.modal-dialog')?.textContent ?? '',
        /停止接口失败/,
      );

      await dom.click(confirmUnknown());
      assert.equal(abortCalls.length, 2);
      assert.equal(globalThis.document.querySelector('.modal-dialog'), null);

      // 5. 真正已知零（无未回执、无断线未同步）时直接停止
      await act(async () => {
        useChatStore.setState({
          activeRunIdsByChannel: { ch_a: ['run_2'] },
          queuedCountByChannel: { ch_a: 0 },
          queuedItemsByChannel: { ch_a: [] },
        });
        await flushMicrotasks();
      });
      await dom.click(stopBtn());
      assert.equal(globalThis.document.querySelector('.modal-dialog'), null);
      assert.equal(abortCalls.length, 3);
    } finally {
      await dom.cleanup();
    }
  });

  it('B-09 角色菜单接入叠放层：角色菜单 -> 命令面板 -> 首次 Esc 仅关面板，再 Esc 关菜单并归还焦点，保留 IME/补全优先', async () => {
    seedStores();
    const dom = await createDomCtx();
    try {
      let paletteOpen = false;
      const renderPair = async (): Promise<void> => {
        await dom.render(
          createElement(
            'div',
            null,
            createElement(CenterStream),
            createElement(CommandDialog, {
              open: paletteOpen,
              onClose: () => {
                paletteOpen = false;
              },
              query: '',
              activeItemId: 'noop',
              onQueryChange: () => {},
              onActiveItemChange: () => {},
              onSelectItem: () => {},
              groups: [
                {
                  id: 'actions',
                  heading: '动作',
                  items: [{ id: 'noop', label: '示例动作' }],
                },
              ],
            }),
          ),
        );
      };

      await renderPair();
      const roleTrigger = dom.container.querySelector(
        '.composer-role-trigger',
      ) as HTMLButtonElement;
      assert.ok(roleTrigger);
      roleTrigger.focus();
      await dom.click(roleTrigger);
      assert.ok(dom.container.querySelector('.composer-role-menu'), '角色菜单应展开');

      // IME 组字期间按 Esc 不关闭角色菜单
      await dom.key(dom.window.document, 'Escape', { isComposing: true, keyCode: 229 });
      assert.ok(
        dom.container.querySelector('.composer-role-menu'),
        'IME 组字 Esc 不应关闭角色菜单',
      );

      // 在角色菜单之上打开命令面板
      paletteOpen = true;
      await renderPair();
      assert.ok(dom.container.querySelector('.composer-role-menu'));
      assert.ok(globalThis.document.querySelector('#cmd-palette-input'));

      // 首次 Esc 仅关闭顶层命令面板，角色菜单必须保持打开
      await dom.key(dom.window.document, 'Escape');
      assert.equal(paletteOpen, false, '首次 Esc 应关闭命令面板');
      await renderPair();
      assert.equal(globalThis.document.querySelector('#cmd-palette-input'), null);
      assert.ok(
        dom.container.querySelector('.composer-role-menu'),
        '首次 Esc 绝不可穿透关闭下层角色菜单',
      );

      // 第二次 Esc 关闭角色菜单并归还焦点到触发钮
      await dom.key(dom.window.document, 'Escape');
      assert.equal(dom.container.querySelector('.composer-role-menu'), null);
      assert.equal(dom.window.document.activeElement, roleTrigger);

      // 补全优先：输入框展开 / 补全时按 Esc 仅关闭补全
      const textarea = dom.container.querySelector('#composer-input') as HTMLTextAreaElement;
      textarea.focus();
      await dom.setInputValue(textarea, '/code', 5);
      assert.ok(dom.container.querySelector('.mention-popover[role="listbox"]'));
      await dom.key(textarea, 'Escape');
      assert.equal(dom.container.querySelector('.mention-popover[role="listbox"]'), null);
    } finally {
      await dom.cleanup();
    }
  });

  it('B-01/B-05 补充回归：失败回合重试绝不清空输入框新稿，且停止确认弹窗不复用旧发送错误', async () => {
    setSharedApiClient(
      new ApiClient({
        baseUrl: 'http://127.0.0.1:4123',
        getToken: () => 'tok_2b1',
        fetchImpl: async (url) => {
          if (url.endsWith('/messages')) {
            return makeJsonResponse(201, {
              message: makeUserMsg('ch_a', 201, 'old failed prompt'),
            });
          }
          if (url.endsWith('/abort')) {
            return makeJsonResponse(200, {
              channelId: 'ch_a',
              abortedRunIds: ['run_live'],
              clearedQueueCount: 1,
              status: 'aborted',
            });
          }
          return makeJsonResponse(200, { channels: [chA], messages: [] });
        },
      }),
    );
    seedStores();
    useChatStore.setState({
      messagesByChannel: { ch_a: [makeUserMsg('ch_a', 1, 'old failed prompt')] },
      liveStreamsByRunId: {
        run_fail: {
          runId: 'run_fail',
          sessionId: 'sess_fail',
          channelId: 'ch_a',
          workspaceId: 'ws_2b1',
          status: 'failed',
          text: '',
          thinking: '',
          toolCalls: [],
          markers: [],
          inspectedFiles: [],
          editedFiles: [],
          usage: null,
          errorMessage: 'upstream failure',
          failureReason: 'error',
          startedAt: new Date().toISOString(),
          finishedAt: new Date().toISOString(),
        },
      },
    });

    const dom = await createDomCtx();
    try {
      await dom.render(createElement(CenterStream));
      const textarea = dom.container.querySelector('#composer-input') as HTMLTextAreaElement;
      await dom.setInputValue(textarea, 'KEEP THIS NEW DRAFT ON FAILED TURN RETRY');

      const retryBtn = Array.from(dom.container.querySelectorAll('button')).find(
        (b) => b.textContent?.trim() === '重试',
      )!;
      assert.ok(retryBtn);
      await dom.click(retryBtn);
      assert.equal(
        (dom.container.querySelector('#composer-input') as HTMLTextAreaElement).value,
        'KEEP THIS NEW DRAFT ON FAILED TURN RETRY',
        '点击失败回合的「重试」按钮成功后绝不得清空当前输入框新草稿',
      );

      // 打开停止确认弹窗时，不应在弹窗内把历史发送错误显示为停止失败
      await act(async () => {
        useChatStore.setState({
          activeRunIdsByChannel: { ch_a: ['run_live'] },
          queuedCountByChannel: { ch_a: 1 },
          composerErrorByChannelId: { ch_a: '历史发送错误不应冒充停止失败' },
        });
        await flushMicrotasks();
      });
      const stopBtn = Array.from(dom.container.querySelectorAll('button')).find(
        (b) => b.textContent?.trim() === '停止',
      )!;
      await dom.click(stopBtn);
      const modal = globalThis.document.querySelector('.modal-dialog')!;
      assert.ok(modal);
      assert.equal(
        modal.textContent?.includes('历史发送错误不应冒充停止失败') ?? false,
        false,
        '刚打开停止确认弹窗时不得把历史发送错误显示为停止失败',
      );
    } finally {
      await dom.cleanup();
    }
  });
});
