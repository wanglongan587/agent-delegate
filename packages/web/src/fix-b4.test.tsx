import assert from 'node:assert/strict';
import { existsSync, readFileSync } from 'node:fs';
import path from 'node:path';
import { afterEach, describe, it } from 'node:test';
import { fileURLToPath } from 'node:url';
import type {
  Channel,
  ChannelMember,
  DriversModelsResponse,
  RosterAgent,
  Skill,
  Workspace,
} from '@agent-delegate/contracts';
import { Window } from 'happy-dom';
import { act, createElement, type ReactElement } from 'react';
import { UnifiedComposer } from './client/components/stream/UnifiedComposer.js';
import { insertMentionToken, resolveMentionsFromText } from './client/shared/lib/composer-parser.js';
import { useAppStore } from './client/stores/app-store.js';
import { useChatStore } from './client/stores/chat-store.js';

(globalThis as unknown as Record<string, unknown>)['IS_REACT_ACT_ENVIRONMENT'] = true;

const testDir = path.dirname(fileURLToPath(import.meta.url));
const stylesDir = existsSync(path.resolve(testDir, '../src/client/styles'))
  ? path.resolve(testDir, '../src/client/styles')
  : path.resolve(testDir, './client/styles');

async function flushMicrotasks(rounds = 8): Promise<void> {
  for (let i = 0; i < rounds; i += 1) {
    await Promise.resolve();
  }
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
      readonly altKey?: boolean;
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
    'navigator',
    'HTMLElement',
    'HTMLButtonElement',
    'HTMLTextAreaElement',
    'HTMLInputElement',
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
    'File',
    'Blob',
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
    navigator: win.navigator,
    HTMLElement: win.HTMLElement,
    HTMLButtonElement: win.HTMLButtonElement,
    HTMLTextAreaElement: win.HTMLTextAreaElement,
    HTMLInputElement: win.HTMLInputElement,
    Element: win.Element,
    Node: win.Node,
    localStorage: win.localStorage,
    sessionStorage: win.sessionStorage,
    Event: win.Event,
    KeyboardEvent: win.KeyboardEvent,
    MouseEvent: win.MouseEvent,
    PointerEvent: (win as unknown as Record<string, unknown>).PointerEvent ?? win.MouseEvent,
    ResizeObserver: StubResizeObserver,
    requestAnimationFrame: (cb: (t: number) => void) => globalThis.setTimeout(() => cb(Date.now()), 0),
    cancelAnimationFrame: (id: ReturnType<typeof setTimeout>) => {
      globalThis.clearTimeout(id);
    },
    File: win.File,
    Blob: win.Blob,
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
          altKey: init.altKey ?? false,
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

const gitWs: Workspace = {
  id: 'ws_b4_git',
  name: 'B4 Repo',
  kind: 'git',
  repoPath: 'D:/repos/b4',
  defaultBranch: 'main',
  defaultTrustMode: 'sandbox_smart',
  worktreeInitHook: null,
  worktreeInclude: [],
  memoryPath: '/state/ws_b4.md',
  linkedRepoDocPaths: [],
  createdAt: '2026-12-19T00:00:00.000Z',
  updatedAt: '2026-12-19T00:00:00.000Z',
};

const virtualWs: Workspace = {
  ...gitWs,
  id: 'ws_b4_virtual',
  name: 'Free Space',
  kind: 'virtual',
  repoPath: null,
};

const plannerCh: Channel = {
  id: 'ch_b4_planner',
  workspaceId: 'ws_b4_git',
  type: 'planner',
  title: '主规划室',
  pinned: false,
  isolationMode: 'worktree',
  defaultRoleId: 'ag_codex',
  sessionModelOverride: null,
  sessionEffortOverride: null,
  autoApprovePlans: false,
  plannerAgentId: 'ag_codex',
  activePlanId: null,
  createdAt: '2026-12-19T00:00:00.000Z',
  updatedAt: '2026-12-19T00:00:00.000Z',
};

const groupCh: Channel = {
  ...plannerCh,
  id: 'ch_b4_group',
  type: 'group',
  title: '圆桌评审',
  isolationMode: 'local',
  defaultRoleId: null,
  defaultResponderMode: 'auto',
  defaultResponderMemberId: null,
};

const agentCodex: RosterAgent = {
  id: 'ag_codex',
  displayName: 'Alpha Planner',
  avatar: null,
  monogram: 'AP',
  domain: 'engineering',
  canDelegate: true,
  specialtySummary: 'Architecture',
  adapterId: 'codex',
  model: 'gpt-5.4',
  reasoningEffort: 'medium',
  personaPrompt: '',
  skillIds: [],
  mcpRefs: [],
  defaultTrustMode: 'sandbox_smart',
  memoPath: '/state/ag_codex.md',
  isBuiltinPreset: false,
  enabled: true,
  createdAt: '2026-12-19T00:00:00.000Z',
  updatedAt: '2026-12-19T00:00:00.000Z',
};

const agentClaude: RosterAgent = {
  ...agentCodex,
  id: 'ag_claude',
  displayName: 'Beta Reviewer',
  monogram: 'BR',
  adapterId: 'claude-code',
  model: 'claude-sonnet-4-5',
};

const skillAudit: Skill = {
  id: 'sk_audit',
  name: 'code-audit',
  description: 'Audit boundaries',
  skillMdPath: '/skills/code-audit/SKILL.md',
  source: 'user',
  originPath: null,
  hasTemplates: false,
  enabled: true,
  createdAt: '2026-12-19T00:00:00.000Z',
  updatedAt: '2026-12-19T00:00:00.000Z',
};

const driversModels: DriversModelsResponse = {
  probedAt: '2026-12-19T00:00:00.000Z',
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
      configSources: [],
      quota: null,
      probedAt: '2026-12-19T00:00:00.000Z',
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
      configSources: [],
      quota: null,
      probedAt: '2026-12-19T00:00:00.000Z',
      error: null,
    },
  ],
  readonlyIntegrations: [],
};

const groupMembers: readonly ChannelMember[] = [
  { channelId: 'ch_b4_group', rosterAgentId: 'ag_codex', roleInRoom: 'pro', addedAt: '2026-12-19T00:00:00.000Z' },
  { channelId: 'ch_b4_group', rosterAgentId: 'ag_claude', roleInRoom: 'con', addedAt: '2026-12-19T00:00:00.000Z' },
];

afterEach(() => {
  useAppStore.getState().reset();
  useChatStore.getState().reset();
});

describe('Wave B4 · Composer & Stop Feedback', () => {
  it('M10-003 / M10-004 / M10-006 / M10-009: mutually exclusive menus, single anchor, z-index < Modal/Drawer, 4-action budget without warn, and / + @ triggers reachable', async () => {
    const dom = await createDomCtx();
    useAppStore.setState({ workspaces: [gitWs], selectedWorkspaceId: gitWs.id });
    const warnings: string[] = [];
    const origWarn = console.warn;
    console.warn = (...args: unknown[]) => {
      warnings.push(args.map(String).join(' '));
    };

    try {
      let draft = '';
      const composerRef = { current: null as HTMLTextAreaElement | null };
      const renderComposer = async (hasActiveRun = true) => {
        await dom.render(
          createElement(UnifiedComposer, {
            channel: plannerCh,
            activeRole: agentCodex,
            rosterAgents: [agentCodex, agentClaude],
            members: [],
            skills: [skillAudit],
            driversModels,
            draft,
            hasActiveRun,
            submitting: false,
            composerError: null,
            composerRef,
            onChangeDraft: (next) => {
              draft = next;
            },
            onUpdateChannel: async () => {},
            onOpenSettings: () => {},
            onSendMessage: async () => ({ ok: true }),
            onQueue: async () => ({ ok: true }),
            onSteer: async () => ({ ok: true }),
            onAbort: async () => true,
          }),
        );
      };

      await renderComposer(true);
      const shell = dom.container.querySelector('.ui-composer-shell')!;
      assert.equal(shell.getAttribute('data-budget-exceeded'), 'false');
      assert.ok(Number(shell.getAttribute('data-anchor-count')) <= 4);
      assert.equal(warnings.length, 0, 'Must not trigger console.warn for budget overflow');

      // Open role menu -> closes others
      const roleTrigger = dom.container.querySelector('.composer-role-trigger') as HTMLButtonElement;
      await dom.click(roleTrigger);
      assert.ok(dom.container.querySelector('.composer-role-menu'));

      // M10-025 & M10-016: menuitemradio has aria-checked and NO aria-pressed; no raw adapterId leaked
      const radioItems = Array.from(
        dom.container.querySelectorAll('.composer-role-menu [role="menuitemradio"]'),
      );
      assert.ok(radioItems.length > 0);
      for (const item of radioItems) {
        assert.notEqual(item.getAttribute('aria-checked'), null);
        assert.equal(item.getAttribute('aria-pressed'), null, 'menuitemradio must not carry invalid aria-pressed');
      }
      const roleMenuText = dom.container.querySelector('.composer-role-menu')?.textContent ?? '';
      assert.equal(roleMenuText.includes('claude-code'), false, 'Must not leak raw claude-code enum');
      assert.match(roleMenuText, /Claude/);

      // Opening run-actions closes role menu
      const runBtn = dom.container.querySelector('#btn-composer-run-actions') as HTMLButtonElement;
      await dom.click(runBtn);
      assert.equal(dom.container.querySelector('.composer-role-menu'), null);
      assert.ok(globalThis.document.querySelector('.composer-run-menu'));

      // Opening overflow menu closes run-actions and exposes / skill, @ mention & image upload
      const moreBtn = dom.container.querySelector('[data-composer-overflow-trigger="true"]') as HTMLButtonElement;
      assert.ok(moreBtn);
      await dom.click(moreBtn);
      assert.equal(globalThis.document.querySelector('.composer-run-menu'), null);
      const overflowMenu = globalThis.document.querySelector('[data-composer-overflow-menu="true"]')!;
      assert.ok(overflowMenu.querySelector('[data-composer-action-id="attach-image"]'));
      const skillTrigger = overflowMenu.querySelector('[data-composer-action-id="trigger-skill"]') as HTMLButtonElement;
      assert.ok(skillTrigger);

      // Click / skill trigger -> closes overflow, inserts /, opens single-anchor autocomplete
      await dom.click(skillTrigger);
      await renderComposer(true);
      assert.equal(draft, '/');
      assert.equal(globalThis.document.querySelector('[data-composer-overflow-menu="true"]'), null);
      const anchorChildren = dom.container.querySelectorAll('.ui-composer-shell__autocomplete > *');
      assert.equal(anchorChildren.length, 1, 'Single positioning anchor must hold exactly 1 overlay');
      assert.ok(dom.container.querySelector('.mention-popover[role="listbox"]'));

      // Static CSS check: fix-composer.css scopes z-index to --z-popover (45 < Modal 50 < Drawer 60) and eliminates ghost box
      const fixCss = readFileSync(path.join(stylesDir, 'fix-composer.css'), 'utf8');
      assert.match(fixCss, /\.ui-composer-shell__autocomplete[\s\S]*z-index:\s*var\(--z-popover\);/);
      assert.match(fixCss, /\.ui-composer-shell__autocomplete[\s\S]*background-color:\s*transparent;/);
      assert.match(fixCss, /\.ui-popover\.composer-run-popover\s*\{[\s\S]*z-index:\s*var\(--z-popover\);/);
    } finally {
      console.warn = origWarn;
      await dom.cleanup();
    }
  });

  it('M10-019 / M10-020 / M10-021 / M10-022 / M10-023 / M10-025: keyboard guards, Escape preserves cursor, Mod+Enter non-collision, @all & roomMentionDraft sync', async () => {
    const dom = await createDomCtx();
    useAppStore.setState({ workspaces: [gitWs], selectedWorkspaceId: gitWs.id });
    useChatStore.setState({
      channelsByWorkspace: { [gitWs.id]: [groupCh] },
      selectedChannelId: groupCh.id,
      channelMembers: { [groupCh.id]: [...groupMembers] },
    });

    // Parser @all consistency
    assert.deepEqual(resolveMentionsFromText('@all 请评审', [agentCodex, agentClaude], [], true), ['ag_codex', 'ag_claude']);
    assert.deepEqual(resolveMentionsFromText('@allen 你好', [agentCodex, agentClaude], [], true), []);
    assert.deepEqual(
      insertMentionToken('请先看边界 补充说明', 6, 6, '@Beta Reviewer'),
      { nextText: '请先看边界 @Beta Reviewer 补充说明', nextCursor: 21 },
    );

    try {
      let draft = '前面内容 /code';
      let sends = 0;
      let queues = 0;
      let steers = 0;
      const composerRef = { current: null as HTMLTextAreaElement | null };

      const renderGroup = async (hasActiveRun = true) => {
        await dom.render(
          createElement(UnifiedComposer, {
            channel: groupCh,
            activeRole: undefined,
            rosterAgents: [agentCodex, agentClaude],
            members: groupMembers,
            skills: [skillAudit],
            driversModels,
            draft,
            hasActiveRun,
            submitting: false,
            composerError: null,
            composerRef,
            onChangeDraft: (next) => {
              draft = next;
            },
            onUpdateChannel: async () => {},
            onOpenSettings: () => {},
            onSendMessage: async () => {
              sends += 1;
              return { ok: true };
            },
            onQueue: async () => {
              queues += 1;
              return { ok: true };
            },
            onSteer: async () => {
              steers += 1;
              return { ok: true };
            },
            onAbort: async () => true,
          }),
        );
      };

      await renderGroup(true);
      const textarea = dom.container.querySelector('#composer-input') as HTMLTextAreaElement;
      assert.equal(textarea.getAttribute('role'), 'combobox');
      assert.equal(textarea.getAttribute('aria-autocomplete'), 'list');

      // Track cursor via keyup/select onto /code -> opens autocomplete
      await act(async () => {
        textarea.setSelectionRange(10, 10);
        textarea.dispatchEvent(new globalThis.KeyboardEvent('keyup', { key: 'ArrowRight', bubbles: true }));
        await flushMicrotasks();
      });
      assert.equal(textarea.getAttribute('aria-expanded'), 'true');
      assert.ok(textarea.getAttribute('aria-controls'));
      assert.ok(textarea.getAttribute('aria-activedescendant'));

      // M10-020: Mod+Enter while autocomplete open must NOT accept option or trigger steer/queue
      await dom.key(textarea, 'Enter', { ctrlKey: true });
      assert.equal(draft, '前面内容 /code');
      assert.equal(steers, 0);
      assert.equal(queues, 0);

      // M10-019: Escape closes autocomplete WITHOUT zeroing cursorPosition
      await dom.key(textarea, 'Escape');
      assert.equal(textarea.getAttribute('aria-expanded'), 'false');
      assert.equal(dom.container.querySelector('.mention-popover[role="listbox"]'), null);
      assert.equal(textarea.selectionStart, 10, 'Escape must not zero textarea cursor');

      // M10-021: Mod+Shift+Enter, Mod+Alt+Enter, Alt+Enter must NOT steer or queue
      await dom.key(textarea, 'Enter', { ctrlKey: true, shiftKey: true });
      await dom.key(textarea, 'Enter', { ctrlKey: true, altKey: true });
      await dom.key(textarea, 'Enter', { altKey: true });
      assert.equal(steers, 0);
      assert.equal(queues, 0);
      assert.equal(sends, 0);

      // M10-023: consumeRoomMentionDraft inserts at cursor cleanly without clobbering surrounding draft
      await act(async () => {
        useChatStore.getState().setRoomMentionDraft(groupCh.id, '@Beta Reviewer ');
        await flushMicrotasks();
      });
      await renderGroup(true);
      assert.equal(useChatStore.getState().roomMentionDraftByChannelId[groupCh.id], undefined);
      assert.match(draft, /^前面内容 \/code @Beta Reviewer /);

      // M10-014: persistent shortcut hint remains visible while typing
      assert.match(dom.container.querySelector('.composer-key-hint')?.textContent ?? '', /Enter 排队 · (Ctrl\+Enter|⌘Enter) 插话/);
    } finally {
      await dom.cleanup();
    }
  });

  it('M10-008 / M10-024 / M14-026: context chips reflect virtual/group boundary truthfully, and missing activeRole keeps switcher & engine banner accessible', async () => {
    const dom = await createDomCtx();
    useAppStore.setState({ workspaces: [virtualWs], selectedWorkspaceId: virtualWs.id });
    const unavailableDrivers: DriversModelsResponse = {
      ...driversModels,
      engines: driversModels.engines.map((e) => ({
        ...e,
        authStatus: 'unauthenticated',
        error: '未登录',
      })),
    };

    try {
      const virtualPlanner: Channel = {
        ...plannerCh,
        workspaceId: virtualWs.id,
        isolationMode: 'local',
        defaultRoleId: null,
        plannerAgentId: null,
      };
      await dom.render(
        createElement(UnifiedComposer, {
          channel: virtualPlanner,
          activeRole: undefined,
          rosterAgents: [],
          members: [],
          skills: [],
          driversModels: unavailableDrivers,
          draft: '',
          hasActiveRun: false,
          submitting: false,
          composerError: null,
          composerRef: { current: null },
          onChangeDraft: () => {},
          onUpdateChannel: async () => {},
          onOpenSettings: () => {},
          onSendMessage: async () => ({ ok: true }),
          onQueue: async () => ({ ok: true }),
          onSteer: async () => ({ ok: true }),
          onAbort: async () => true,
        }),
      );

      const chipsText = dom.container.querySelector('.composer-context-chips')?.textContent ?? '';
      assert.match(chipsText, /Free Space/);
      assert.match(chipsText, /纯对话 · 无本地目录/);
      assert.match(dom.container.querySelector('.composer-role-trigger .composer-context-branch')?.textContent ?? '', /自由空间 · 无本地目录/);
      assert.match(dom.container.querySelector('.composer-role-trigger')?.textContent ?? '', /选择智能体/);
      assert.ok(dom.container.querySelector('#btn-composer-open-engines'), 'Engine recovery check button must be accessible when activeRole is missing and all engines are unavailable');

      // Clicking role trigger still opens menu even with activeRole === undefined
      await dom.click(dom.container.querySelector('.composer-role-trigger')!);
      assert.ok(dom.container.querySelector('.composer-role-menu'));
    } finally {
      await dom.cleanup();
    }
  });

  it('M10-010 / M10-018 / M10-027 / M02-022: unknown queue bar with count=0, loading spinners, secondary Stop CTA, and honest post-stop feedback', async () => {
    const dom = await createDomCtx();
    useAppStore.setState({ workspaces: [gitWs], selectedWorkspaceId: gitWs.id });
    useChatStore.setState({
      liveStreamsByRunId: {
        run_b4: {
          runId: 'run_b4',
          sessionId: 'sess_b4',
          channelId: plannerCh.id,
          workspaceId: gitWs.id,
          status: 'running',
          text: 'working',
          thinking: '',
          toolCalls: [
            {
              toolCallId: 'tc_1',
              toolName: 'bash',
              category: 'bash',
              input: {},
              outputDelta: '',
              isError: false,
              status: 'running',
            },
          ],
          markers: [],
          inspectedFiles: ['src/a.ts'],
          editedFiles: [],
          usage: null,
          errorMessage: null,
          failureReason: null,
          startedAt: '2026-12-19T00:00:00.000Z',
          finishedAt: null,
        },
      },
    });

    try {
      let hasRun = true;
      let aborting = false;
      const renderState = async () => {
        await dom.render(
          createElement(UnifiedComposer, {
            channel: plannerCh,
            activeRole: agentCodex,
            rosterAgents: [agentCodex],
            members: [],
            skills: [],
            driversModels,
            draft: '',
            hasActiveRun: hasRun,
            queueKnowledge: { kind: 'unknown', reason: 'reconnected' },
            queuedCount: 0,
            submitting: false,
            aborting,
            composerError: null,
            composerRef: { current: null },
            onChangeDraft: () => {},
            onUpdateChannel: async () => {},
            onOpenSettings: () => {},
            onSendMessage: async () => ({ ok: true }),
            onQueue: async () => ({ ok: true }),
            onSteer: async () => ({ ok: true }),
            onAbort: async () => {
              hasRun = false;
              return true;
            },
          }),
        );
      };

      await renderState();

      // M10-018: Unknown queue state with queuedCount === 0 still renders queue status bar
      const queueBar = dom.container.querySelector('.queue-strip');
      assert.ok(queueBar);
      assert.match(queueBar.textContent ?? '', /连接已恢复，正在同步待发队列状态/);

      // M02-022 / M10-013: Stop CTA uses secondary class, never btn--verify
      const stopBtn = dom.container.querySelector('.composer-stop-cta') as HTMLButtonElement;
      assert.ok(stopBtn.classList.contains('ui-btn--secondary'));
      assert.equal(stopBtn.classList.contains('btn--verify'), false);

      // M10-027: aborting shows spinner + copy
      aborting = true;
      await renderState();
      assert.ok(dom.container.querySelector('.composer-cta-spinner'));
      assert.match(dom.container.querySelector('.composer-key-hint')?.textContent ?? '', /正在停止当前运行/);
      aborting = false;
      await renderState();

      // M10-010: Stop confirmation shows progress and post-stop feedback never fabricates 0 edits
      await dom.click(dom.container.querySelector('.composer-stop-cta')!);
      const confirmModal = globalThis.document.querySelector('.modal-dialog')!;
      assert.ok(confirmModal);
      assert.match(confirmModal.textContent ?? '', /已执行 1 次工具调用/);
      assert.match(confirmModal.textContent ?? '', /尚未完成采集/);
      const confirmBtn = Array.from(confirmModal.querySelectorAll('button')).find((b) =>
        b.textContent?.includes('停止并可能清空待发队列'),
      )!;
      await dom.click(confirmBtn);
      await renderState();

      const feedback = dom.container.querySelector('.composer-stop-feedback');
      assert.ok(feedback);
      assert.match(feedback.textContent ?? '', /已停止当前运行/);
      assert.match(feedback.textContent ?? '', /未采集完整文件改动统计|尚未采集/);
      assert.equal(/0 个文件改动|无文件改动/.test(feedback.textContent ?? ''), false);
    } finally {
      await dom.cleanup();
    }
  });
});
