// M4 打磨 · 组件级单测（命令面板 / 设置·通用 / 系统日志）
// 与 E2E 互补：这里用 happy-dom 断言「键盘走位、disabled 语义、最近置顶、如实计数与复制」。
import assert from 'node:assert/strict';
import { afterEach, describe, it } from 'node:test';
import { Window } from 'happy-dom';
import { act, createElement } from 'react';
import type { Channel, RosterAgent, Workspace } from '@agent-delegate/contracts';
import { WorkspaceCommandPalette as CommandPalette } from './WorkspaceCommandPalette.js';
import { SystemLogDock } from '../features/thread-stream/components/SystemLogDock.js';
import { SettingsView } from '../features/settings-doctor/index.js';
import { formatModShortcut, isMacPlatform } from '../shared/lib/platform.js';
import { useAppStore } from '../shared/state/app-store.js';
import { useChatStore } from '../features/thread-stream/model.js';
import { usePaletteStore } from '../shared/state/palette-store.js';
import { usePlanStore } from '../features/plan-dag/model.js';
import { useReviewStore } from '../features/diff-review/model.js';
import { useSystemLogStore } from '../features/thread-stream/model.js';

async function flushMicrotasks(ticks = 12): Promise<void> {
  await act(async () => {
    for (let i = 0; i < ticks; i += 1) {
      await Promise.resolve();
    }
  });
}

class StubResizeObserver {
  observe(): void {}
  unobserve(): void {}
  disconnect(): void {}
}

class StubWebSocket {
  static readonly OPEN = 1;
  readyState = 0;
  onopen: ((ev: unknown) => void) | null = null;
  onmessage: ((ev: { readonly data: unknown }) => void) | null = null;
  onerror: ((ev: unknown) => void) | null = null;
  onclose: ((ev: { readonly code?: number; readonly reason?: string }) => void) | null = null;
  addEventListener(): void {}
  send(): void {}
  close(): void {
    this.readyState = 3;
  }
}

interface DomCtx {
  readonly window: Window;
  readonly container: HTMLElement;
  render(el: ReturnType<typeof createElement>): Promise<void>;
  setInputValue(el: HTMLInputElement | HTMLTextAreaElement, value: string): Promise<void>;
  click(el: Element): Promise<void>;
  key(el: Element, key: string, init?: KeyboardEventInit): Promise<void>;
  cleanup(): Promise<void>;
}

async function createDomCtx(): Promise<DomCtx> {
  const win = new Window({ url: 'http://127.0.0.1:4123/', width: 1440, height: 900 });
  const keys = [
    'window',
    'document',
    'location',
    'history',
    'sessionStorage',
    'localStorage',
    'HTMLElement',
    'Element',
    'Node',
    'HTMLInputElement',
    'HTMLTextAreaElement',
    'HTMLSelectElement',
    'Event',
    'KeyboardEvent',
    'MouseEvent',
    'ResizeObserver',
    'requestAnimationFrame',
    'cancelAnimationFrame',
    'WebSocket',
    'IS_REACT_ACT_ENVIRONMENT',
  ] as const;

  const prev = new Map<string, PropertyDescriptor | undefined>();
  for (const key of keys) {
    prev.set(key, Object.getOwnPropertyDescriptor(globalThis, key));
  }

  const values: Record<(typeof keys)[number], unknown> = {
    window: win,
    document: win.document,
    location: win.location,
    history: win.history,
    sessionStorage: win.sessionStorage,
    localStorage: win.localStorage,
    HTMLElement: win.HTMLElement,
    Element: win.Element,
    Node: win.Node,
    HTMLInputElement: win.HTMLInputElement,
    HTMLTextAreaElement: win.HTMLTextAreaElement,
    HTMLSelectElement: win.HTMLSelectElement,
    Event: win.Event,
    KeyboardEvent: win.KeyboardEvent,
    MouseEvent: win.MouseEvent,
    ResizeObserver: StubResizeObserver,
    requestAnimationFrame: (cb: (t: number) => void) => setTimeout(() => cb(Date.now()), 0),
    cancelAnimationFrame: (id: ReturnType<typeof setTimeout>) => clearTimeout(id),
    WebSocket: StubWebSocket,
    IS_REACT_ACT_ENVIRONMENT: true,
  };

  for (const key of keys) {
    Object.defineProperty(globalThis, key, {
      value: values[key],
      configurable: true,
      writable: true,
    });
  }

  const { createRoot } = await import('react-dom/client');
  const container = globalThis.document.createElement('div');
  globalThis.document.body.appendChild(container);
  const root = createRoot(container);

  return {
    window: win,
    container,
    async render(el) {
      await act(async () => {
        root.render(el);
        await flushMicrotasks();
      });
    },
    async setInputValue(el, value) {
      const proto =
        el instanceof win.HTMLTextAreaElement
          ? win.HTMLTextAreaElement.prototype
          : win.HTMLInputElement.prototype;
      const desc = Object.getOwnPropertyDescriptor(proto, 'value');
      await act(async () => {
        if (desc?.set !== undefined) {
          desc.set.call(el, value);
        } else {
          el.value = value;
        }
        el.dispatchEvent(new globalThis.Event('input', { bubbles: true }));
        el.dispatchEvent(new globalThis.Event('change', { bubbles: true }));
      });
      await flushMicrotasks();
    },
    async click(el) {
      await act(async () => {
        el.dispatchEvent(new globalThis.MouseEvent('click', { bubbles: true, cancelable: true }));
        await flushMicrotasks();
      });
    },
    async key(el, key, init = {}) {
      await act(async () => {
        el.dispatchEvent(
          new globalThis.KeyboardEvent('keydown', {
            key,
            bubbles: true,
            cancelable: true,
            ...init,
          }),
        );
        await flushMicrotasks();
      });
    },
    async cleanup() {
      await act(async () => {
        root.unmount();
      });
      await win.close();
      for (const key of keys) {
        const desc = prev.get(key);
        if (desc === undefined) {
          delete (globalThis as Record<string, unknown>)[key];
        } else {
          Object.defineProperty(globalThis, key, desc);
        }
      }
    },
  };
}

const workspace: Workspace = {
  id: 'ws_1',
  name: '演示项目',
  repoPath: '/repo',
  kind: 'git',
  createdAt: '2026-12-01T00:00:00.000Z',
  updatedAt: '2026-12-01T00:00:00.000Z',
} as Workspace;

function makeChannel(
  id: string,
  title: string,
  type: 'planner' | 'group',
  activePlanId: string | null,
): Channel {
  return {
    id,
    workspaceId: 'ws_1',
    type,
    title,
    pinned: false,
    isolationMode: 'local',
    defaultRoleId: null,
    sessionModelOverride: null,
    sessionEffortOverride: null,
    autoApprovePlans: false,
    plannerAgentId: null,
    activePlanId,
    createdAt: '2026-12-01T00:00:00.000Z',
    updatedAt: '2026-12-01T00:00:00.000Z',
  } as Channel;
}

const agent: RosterAgent = {
  id: 'agent_mp',
  displayName: 'Main Planner',
  adapterId: 'pi',
  enabled: true,
} as RosterAgent;

function seedStores(options: { readonly withPlan: boolean }): void {
  const channel = makeChannel('ch_1', '归一化重构', 'planner', options.withPlan ? 'plan_1' : null);
  const room = makeChannel('ch_room', '架构红蓝评审', 'group', null);
  useAppStore.setState({
    workspaces: [workspace],
    selectedWorkspaceId: 'ws_1',
    rosterAgents: [agent],
    diffPaneCollapsed: true,
    activeView: 'workspaces',
    themePreference: 'system',
  });
  useChatStore.setState({
    channelsByWorkspace: { ws_1: [channel, room] },
    selectedChannelId: 'ch_1',
  });
  usePlanStore.setState({ plansByWorkspace: { ws_1: [] } });
  useReviewStore.setState({ open: false, planId: null, diff: null });
  usePaletteStore.setState({ open: false, query: '', activeIndex: 0, recentIds: [] });
  useSystemLogStore.setState({ entriesByChannel: {}, dockOpen: false });
}

afterEach(() => {
  usePaletteStore.setState({ open: false, query: '', activeIndex: 0, recentIds: [] });
});

describe('M4 命令面板 · 组件', () => {
  it('⌘K 打开后渲染分组；无计划线程「全宽审阅」disabled 且理由可读、文件组不出现', async () => {
    seedStores({ withPlan: false });
    const dom = await createDomCtx();
    try {
      await act(async () => {
        usePaletteStore.getState().openPalette();
      });
      await dom.render(createElement(CommandPalette));
      const dialog = dom.container.querySelector('#cmd-palette');
      assert.ok(dialog);
      assert.equal(dialog.getAttribute('role'), 'dialog');
      assert.equal(dialog.getAttribute('aria-modal'), 'true');
      const groups = [...dom.container.querySelectorAll('.palette-group')].map((g) =>
        g.textContent?.trim(),
      );
      assert.ok(groups.includes('动作'));
      assert.ok(groups.includes('线程'));
      assert.ok(groups.includes('圆桌'));
      assert.ok(groups.includes('角色'));
      assert.equal(groups.includes('文件'), false);

      const items = [...dom.container.querySelectorAll('.palette-item')];
      const review = items.find(
        (el) => el.querySelector('.palette-item__label')?.textContent === '全宽审阅',
      );
      assert.ok(review);
      assert.equal(review.getAttribute('aria-disabled'), 'true');
      assert.match(review.getAttribute('title') ?? '', /还没有计划/);
      assert.match(review.querySelector('.palette-item__reason')?.textContent ?? '', /还没有计划/);
    } finally {
      await dom.cleanup();
    }
  });

  it('键盘全导航：↓/↑/Home/End 移动高亮；Enter 激活 disabled 项不发生任何事', async () => {
    seedStores({ withPlan: false });
    const dom = await createDomCtx();
    try {
      await act(async () => {
        usePaletteStore.getState().openPalette();
      });
      await dom.render(createElement(CommandPalette));
      const input = dom.container.querySelector('#cmd-palette-input');
      assert.ok(input);

      const activeLabel = (): string =>
        dom.container.querySelector('.palette-item[data-active="true"] .palette-item__label')
          ?.textContent ?? '';
      const first = activeLabel();
      await dom.key(input, 'ArrowDown');
      const second = activeLabel();
      assert.notEqual(first, second);
      await dom.key(input, 'ArrowUp');
      assert.equal(activeLabel(), first);
      await dom.key(input, 'End');
      const last = activeLabel();
      assert.ok(last.length > 0);
      await dom.key(input, 'Home');
      assert.equal(activeLabel(), first);

      // 走到 disabled 的「全宽审阅」并回车：面板仍开、理由可见
      const items = [...dom.container.querySelectorAll('.palette-item')];
      const idx = items.findIndex(
        (el) => el.querySelector('.palette-item__label')?.textContent === '全宽审阅',
      );
      assert.ok(idx >= 0);
      for (let i = 0; i < idx; i += 1) {
        await dom.key(input, 'ArrowDown');
      }
      const active = dom.container.querySelector('.palette-item[data-active="true"]');
      assert.equal(active?.getAttribute('aria-disabled'), 'true');
      assert.match(active?.querySelector('.palette-item__reason')?.textContent ?? '', /还没有计划/);
      await dom.key(input, 'Enter');
      assert.ok(dom.container.querySelector('#cmd-palette'), 'disabled 项不应关闭面板');
      assert.equal(usePaletteStore.getState().open, true);
    } finally {
      await dom.cleanup();
    }
  });

  it('激活后最近使用置顶；Esc 关闭面板', async () => {
    seedStores({ withPlan: false });
    const dom = await createDomCtx();
    try {
      await act(async () => {
        usePaletteStore.getState().openPalette();
      });
      await dom.render(createElement(CommandPalette));
      const input = dom.container.querySelector('#cmd-palette-input');
      assert.ok(input);
      await dom.setInputValue(input as HTMLInputElement, '切换主题');
      const item = dom.container.querySelector('.palette-item');
      assert.ok(item);
      await dom.click(item);
      assert.equal(usePaletteStore.getState().open, false);
      assert.ok(usePaletteStore.getState().recentIds.includes('action:theme'));

      await act(async () => {
        usePaletteStore.getState().openPalette();
      });
      await dom.render(createElement(CommandPalette));
      const groups = [...dom.container.querySelectorAll('.palette-group')].map((g) =>
        g.textContent?.trim(),
      );
      assert.equal(groups[0], '最近');
      const firstRecent = dom.container.querySelector(
        '.palette-item .palette-item__label',
      )?.textContent;
      assert.equal(firstRecent, '切换主题');

      const input2 = dom.container.querySelector('#cmd-palette-input');
      assert.ok(input2);
      await dom.key(input2, 'Escape');
      assert.equal(usePaletteStore.getState().open, false);
    } finally {
      await dom.cleanup();
    }
  });

  it('搜索：无匹配时给出空态文案，不渲染假项', async () => {
    seedStores({ withPlan: false });
    const dom = await createDomCtx();
    try {
      await act(async () => {
        usePaletteStore.getState().openPalette();
      });
      await dom.render(createElement(CommandPalette));
      const input = dom.container.querySelector('#cmd-palette-input');
      assert.ok(input);
      await dom.setInputValue(input as HTMLInputElement, 'zzz-不存在');
      assert.equal(dom.container.querySelectorAll('.palette-item').length, 0);
      assert.match(dom.container.querySelector('.palette-empty')?.textContent ?? '', /没有匹配项/);
    } finally {
      await dom.cleanup();
    }
  });
});

describe('M4 设置 · 通用', () => {
  it('主题三态可切；快捷键清单覆盖设计键位；版本取真实 health', async () => {
    seedStores({ withPlan: false });
    const dom = await createDomCtx();
    try {
      useAppStore.setState({
        activeView: 'settings',
        settingsSection: 'general',
        health: {
          ok: true,
          pid: 1,
          version: '0.1.0',
          uptimeMs: 1000,
          sqliteWal: true,
          supervisorBackend: 'process_group',
          latestSeqId: 0,
        },
      });
      await dom.render(createElement(SettingsView));
      assert.ok(dom.container.querySelector('#settings-general'));
      const options = [...dom.container.querySelectorAll('[data-theme-option]')];
      assert.equal(options.length, 3);
      await dom.click(dom.container.querySelector('[data-theme-option="dark"]') as Element);
      assert.equal(useAppStore.getState().themePreference, 'dark');

      const shortcuts = [...dom.container.querySelectorAll('[data-shortcut]')].map(
        (el) => el.textContent ?? '',
      );
      const expectedShortcuts = [
        formatModShortcut('K'),
        formatModShortcut('\\'),
        isMacPlatform() ? '⌘⇧\\' : 'Ctrl+Shift+\\',
        formatModShortcut('B'),
        formatModShortcut('N'),
        'Esc',
      ];
      for (const key of expectedShortcuts) {
        assert.ok(
          shortcuts.some((t) => t.includes(key)),
          `快捷键清单缺少 ${key}`,
        );
      }
      assert.equal(dom.container.querySelector('[data-version]')?.textContent, '0.1.0');
    } finally {
      await dom.cleanup();
    }
  });
});

describe('M4 系统日志停靠面板', () => {
  it('计数如实；过滤时复制按钮写「复制当前 N 条」；空态说明这里会出现什么 + 可清除筛选', async () => {
    seedStores({ withPlan: false });
    const dom = await createDomCtx();
    try {
      useSystemLogStore.setState({
        entriesByChannel: {
          ch_1: [
            {
              id: 'e1',
              channelId: 'ch_1',
              kind: 'plan_receipt',
              text: 'Planner MCP 回执 A',
              createdAt: '2026-12-01T00:00:00.000Z',
            },
            {
              id: 'e2',
              channelId: 'ch_1',
              kind: 'mcp_receipt',
              text: '工具回执 B',
              createdAt: '2026-12-01T00:00:01.000Z',
            },
          ],
        },
        dockOpen: true,
      });
      await dom.render(createElement(SystemLogDock, { channelId: 'ch_1' }));
      assert.match(dom.container.querySelector('#system-log-count')?.textContent ?? '', /共 2 条/);
      assert.match(
        dom.container.querySelector('#btn-system-log-copy')?.textContent ?? '',
        /复制全部/,
      );

      const search = dom.container.querySelector('.system-log-search') as HTMLInputElement;
      await dom.setInputValue(search, '计划回执');
      assert.match(
        dom.container.querySelector('#system-log-count')?.textContent ?? '',
        /显示 1 \/ 共 2 条/,
      );
      await dom.setInputValue(search, '回执 B');
      assert.match(
        dom.container.querySelector('#system-log-count')?.textContent ?? '',
        /显示 1 \/ 共 2 条/,
      );
      assert.match(
        dom.container.querySelector('#btn-system-log-copy')?.textContent ?? '',
        /复制当前 1 条/,
      );
      assert.equal(
        (dom.container.querySelector('#btn-system-log-copy') as HTMLButtonElement).disabled,
        false,
      );

      await dom.setInputValue(search, 'zzz-没有');
      assert.equal(
        (dom.container.querySelector('#btn-system-log-copy') as HTMLButtonElement).disabled,
        true,
        '0 条匹配结果时必须禁用复制按钮',
      );
      const empty = dom.container.querySelector('.system-log-empty');
      assert.ok(empty);
      assert.match(empty.textContent ?? '', /会出现/);
      const clearBtn = [...empty.querySelectorAll('button')].find((b) =>
        b.textContent?.includes('清除筛选'),
      );
      assert.ok(clearBtn);
      await dom.click(clearBtn);
      assert.match(dom.container.querySelector('#system-log-count')?.textContent ?? '', /共 2 条/);
    } finally {
      await dom.cleanup();
    }
  });
});
