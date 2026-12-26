import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import path from 'node:path';
import { afterEach, describe, it } from 'node:test';
import { fileURLToPath } from 'node:url';
import { Window } from 'happy-dom';
import { act, createElement, type ReactElement } from 'react';
import type {
  Channel,
  DriversModelsResponse,
  Message,
  PermissionRequestRecord,
  RosterAgent,
  Workspace,
} from '@agent-delegate/contracts';
import { CenterStream } from './client/components/layout/CenterStream.js';
import { ApiClient } from './client/shared/api/api-client.js';
import {
  getSharedWsClient,
  setSharedApiClient,
  useAppStore,
} from './client/stores/app-store.js';
import { useChatStore } from './client/stores/chat-store.js';
import { usePlanStore } from './client/stores/plan-store.js';
import { useWorkbenchStore } from './client/stores/workbench-store.js';

(globalThis as unknown as Record<string, unknown>)['IS_REACT_ACT_ENVIRONMENT'] = true;

const stylesDir = path.resolve(
  path.dirname(fileURLToPath(import.meta.url)),
  '..',
  'src',
  'client',
  'styles',
);

function loadBundledWorkbenchCss(): string {
  const workbenchRaw = readFileSync(path.join(stylesDir, 'workbench.css'), 'utf8');
  return workbenchRaw.replace(
    /^@import\s+['"]\.\/([^'"]+)['"]\s*;\s*$/gm,
    (_match, rel: string) => readFileSync(path.join(stylesDir, rel), 'utf8'),
  );
}

function makeJsonResponse(status: number, body: unknown): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { 'content-type': 'application/json' },
  });
}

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
    requestAnimationFrame: (cb: (t: number) => void) => globalThis.setTimeout(() => cb(Date.now()), 0),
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
    async render(el: ReactElement): Promise<void> {
      await act(async () => {
        root.render(el);
        await flushMicrotasks();
      });
    },
    async click(el: Element): Promise<void> {
      await act(async () => {
        (el as unknown as { dispatchEvent(ev: unknown): boolean }).dispatchEvent(
          new win.MouseEvent('click', { bubbles: true, cancelable: true }),
        );
        await flushMicrotasks();
      });
    },
    async cleanup(): Promise<void> {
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

type Rgba = { r: number; g: number; b: number; a: number };

function parseColor(raw: string): Rgba {
  const hex = /^#([0-9a-f]{6})$/i.exec(raw.trim());
  if (hex) {
    const n = Number.parseInt(hex[1]!, 16);
    return { r: (n >> 16) & 255, g: (n >> 8) & 255, b: n & 255, a: 1 };
  }
  const rgba = /^rgba?\(\s*([\d.]+)\s*,\s*([\d.]+)\s*,\s*([\d.]+)(?:\s*,\s*([\d.]+))?\s*\)$/i.exec(
    raw.trim(),
  );
  assert.ok(rgba, `Unsupported color format: ${raw}`);
  return {
    r: Number(rgba[1]),
    g: Number(rgba[2]),
    b: Number(rgba[3]),
    a: rgba[4] === undefined ? 1 : Number(rgba[4]),
  };
}

function blend(fg: Rgba, bg: Rgba): Rgba {
  return {
    r: Math.round(fg.r * fg.a + bg.r * (1 - fg.a)),
    g: Math.round(fg.g * fg.a + bg.g * (1 - fg.a)),
    b: Math.round(fg.b * fg.a + bg.b * (1 - fg.a)),
    a: 1,
  };
}

function relLum(c: Rgba): number {
  const lin = (v: number): number => {
    const s = v / 255;
    return s <= 0.04045 ? s / 12.92 : ((s + 0.055) / 1.055) ** 2.4;
  };
  return 0.2126 * lin(c.r) + 0.7152 * lin(c.g) + 0.0722 * lin(c.b);
}

function contrastRatio(fg: Rgba, bg: Rgba): number {
  const cFg = blend(fg, bg);
  const l1 = relLum(cFg);
  const l2 = relLum(bg);
  return (Math.max(l1, l2) + 0.05) / (Math.min(l1, l2) + 0.05);
}

function parseBlockVars(cssBlock: string): Record<string, string> {
  const vars: Record<string, string> = {};
  for (const m of cssBlock.matchAll(/(--[a-z0-9-]+)\s*:\s*([^;]+);/gi)) {
    vars[m[1]!] = m[2]!.trim();
  }
  return vars;
}

function resolveVar(vars: Record<string, string>, name: string, depth = 0): string {
  assert.ok(depth < 8, `Circular CSS variable reference: ${name}`);
  const raw = vars[name];
  assert.ok(raw, `Missing CSS variable ${name}`);
  const ref = /^var\((--[a-z0-9-]+)\)$/i.exec(raw);
  return ref ? resolveVar(vars, ref[1]!, depth + 1) : raw;
}

const sampleWs: Workspace = {
  id: 'ws_t2',
  name: 'track2-design-repo',
  kind: 'git',
  repoPath: 'D:/tmp/track2-design-repo',
  defaultBranch: 'main',
  defaultTrustMode: 'sandbox_smart',
  worktreeInitHook: null,
  worktreeInclude: [],
  memoryPath: '/state/memories/workspaces/ws_t2.md',
  linkedRepoDocPaths: [],
  createdAt: '2026-12-15T03:00:00.000Z',
  updatedAt: '2026-12-15T03:00:00.000Z',
};

const sampleCh: Channel = {
  id: 'ch_t2',
  workspaceId: 'ws_t2',
  type: 'planner',
  title: '轨道二执行屏层级验证',
  pinned: false,
  isolationMode: 'local',
  defaultRoleId: 'ag_t2',
  sessionModelOverride: 'claude-sonnet-4-5',
  sessionEffortOverride: 'medium',
  autoApprovePlans: false,
  plannerAgentId: 'ag_t2',
  activePlanId: null,
  createdAt: '2026-12-15T03:00:00.000Z',
  updatedAt: '2026-12-15T03:00:00.000Z',
};

const sampleAgent: RosterAgent = {
  id: 'ag_t2',
  displayName: '执行者',
  avatar: null,
  monogram: 'EX',
  domain: 'engineering',
  canDelegate: true,
  specialtySummary: 'Frontend & Systems',
  adapterId: 'claude-code',
  model: 'claude-sonnet-4-5',
  reasoningEffort: 'medium',
  personaPrompt: '',
  skillIds: [],
  mcpRefs: [],
  defaultTrustMode: 'strict',
  memoPath: '/state/memories/agents/ag_t2.md',
  isBuiltinPreset: false,
  enabled: true,
  createdAt: '2026-12-15T03:00:00.000Z',
  updatedAt: '2026-12-15T03:00:00.000Z',
};

const sampleDrivers: DriversModelsResponse = {
  probedAt: '2026-12-15T03:00:00.000Z',
  cached: false,
  engines: [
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
      probedAt: '2026-12-15T03:00:00.000Z',
      error: null,
    },
  ],
  readonlyIntegrations: [],
};

const sampleUserMessage: Message = {
  id: 1,
  channelId: 'ch_t2',
  senderType: 'user',
  senderAgentId: null,
  content: '请帮我验证执行屏权限卡与停止按钮的视觉层级',
  metadata: {},
  createdAt: '2026-12-15T03:00:30.000Z',
};

function resetStores(): void {
  getSharedWsClient().close();
  useAppStore.getState().reset();
  useChatStore.getState().reset();
  usePlanStore.getState().reset();
  useWorkbenchStore.getState().reset();
}

function seedExecutionStores(opts: {
  readonly running: boolean;
  readonly withPermission: boolean;
}): void {
  resetStores();
  const pendingPermissions: readonly PermissionRequestRecord[] = opts.withPermission
    ? [
        {
          requestId: 'perm_t2_1',
          runId: 'run_t2_1',
          sessionId: 'sess_t2_1',
          workspaceId: 'ws_t2',
          channelId: 'ch_t2',
          agentId: 'ag_t2',
          toolName: 'bash',
          category: 'bash',
          description: '执行构建验证命令',
          command: 'pnpm --filter @agent-delegate/web typecheck',
          status: 'pending',
          decision: null,
          createdAt: '2026-12-15T03:01:00.000Z',
          resolvedAt: null,
        },
      ]
    : [];

  useAppStore.setState({
    token: 'tok_t2',
    authStatus: 'authenticated',
    initialDataLoaded: true,
    workspaces: [sampleWs],
    selectedWorkspaceId: sampleWs.id,
    rosterAgents: [sampleAgent],
    skills: [],
    driversModels: sampleDrivers,
    pendingPermissions,
  });

  useChatStore.setState({
    channelsByWorkspace: { [sampleWs.id]: [sampleCh] },
    selectedChannelId: sampleCh.id,
    messagesByChannel: { [sampleCh.id]: [sampleUserMessage] },
    activeRunIdsByChannel: opts.running ? { [sampleCh.id]: ['run_t2_1'] } : {},
    queuedCountByChannel: { [sampleCh.id]: 0 },
    queuedItemsByChannel: { [sampleCh.id]: [] },
  });
}

afterEach(() => {
  resetStores();
});

describe('Track 2 Design Decisions (F6–F7) regressions', () => {
  it('F6: running composer Stop CTA uses secondary outlined hierarchy (never competing primary fill with inline approval CTA) while keeping idle Send primary & abort flow intact', async () => {
    const abortCalls: string[] = [];
    setSharedApiClient(
      new ApiClient({
        baseUrl: 'http://127.0.0.1:4123',
        getToken: () => 'tok_t2',
        fetchImpl: async (url) => {
          if (url.endsWith('/abort')) {
            abortCalls.push(url);
            return makeJsonResponse(200, {
              channelId: 'ch_t2',
              abortedRunIds: ['run_t2_1'],
              clearedQueueCount: 0,
              status: 'aborted',
            });
          }
          return makeJsonResponse(200, {});
        },
      }),
    );

    const dom = await createDomCtx();
    try {
      // 1) Running + pending permission approval: sole primary solid button is "仅允许本次"; "停止" is secondary outlined
      seedExecutionStores({ running: true, withPermission: true });
      await dom.render(createElement(CenterStream));

      const allButtons = Array.from(dom.container.querySelectorAll<HTMLButtonElement>('button'));
      const stopBtn = allButtons.find((b) => b.textContent?.trim() === '停止');
      const allowOnceBtn = allButtons.find((b) => b.textContent?.trim() === '仅允许本次');
      assert.ok(stopBtn, 'Expected running composer 停止 button');
      assert.ok(allowOnceBtn, 'Expected inline permission card 仅允许本次 button');

      assert.ok(
        allowOnceBtn.classList.contains('ui-btn--primary') &&
          allowOnceBtn.classList.contains('btn-primary'),
        'Permission primary button 仅允许本次 must remain primary solid',
      );
      assert.ok(
        stopBtn.classList.contains('ui-btn--secondary'),
        'Running 停止 button must use secondary variant (ui-btn--secondary)',
      );
      assert.ok(
        stopBtn.classList.contains('composer-primary-cta'),
        'Running 停止 button must retain .composer-primary-cta for zero-CLS width swap',
      );
      assert.ok(
        stopBtn.classList.contains('composer-stop-cta'),
        'Running 停止 button must carry .composer-stop-cta for crisp outlined contrast on composer surface',
      );
      assert.equal(
        stopBtn.classList.contains('ui-btn--primary') || stopBtn.classList.contains('btn-primary'),
        false,
        'Running 停止 button must NOT carry primary solid fill classes',
      );

      const primaryButtons = allButtons.filter(
        (b) => b.classList.contains('ui-btn--primary') || b.classList.contains('btn-primary'),
      );
      assert.deepEqual(
        primaryButtons.map((b) => b.textContent?.trim()),
        ['仅允许本次'],
        'Execution screen with pending permission must have exactly one solid primary CTA (仅允许本次)',
      );

      // Verify Stop click still invokes /abort
      await dom.click(stopBtn);
      assert.equal(abortCalls.length, 1, 'Secondary 停止 button must still trigger /abort');

      // 2) Idle state: 发送 CTA remains primary solid with same .composer-primary-cta slot
      await act(async () => {
        seedExecutionStores({ running: false, withPermission: false });
      });
      await dom.render(createElement(CenterStream));
      const sendBtn = Array.from(dom.container.querySelectorAll<HTMLButtonElement>('button')).find(
        (b) => b.textContent?.trim() === '发送',
      );
      assert.ok(sendBtn, 'Expected idle composer 发送 button');
      assert.ok(
        sendBtn.classList.contains('ui-btn--primary') &&
          sendBtn.classList.contains('composer-primary-cta'),
        'Idle 发送 button must remain primary solid with .composer-primary-cta',
      );
      assert.equal(
        sendBtn.classList.contains('composer-stop-cta'),
        false,
        'Idle 发送 button must not carry .composer-stop-cta',
      );
    } finally {
      await dom.cleanup();
    }

    // 3) Static CSS guard: .composer-stop-cta has explicit outlined border & canvas fill, .composer-primary-cta keeps 76px
    const workbenchCss = readFileSync(path.join(stylesDir, 'workbench.css'), 'utf8').replace(
      /\/\*[\s\S]*?\*\//g,
      '',
    );
    assert.match(
      workbenchCss,
      /\.composer-primary-cta\s*\{[^}]*width:\s*76px;[^}]*min-width:\s*76px;/s,
      '.composer-primary-cta must preserve 76px fixed width for zero-CLS 发送/停止 swap',
    );
    assert.match(
      workbenchCss,
      /\.ui-btn\.composer-stop-cta\s*\{[^}]*border-color:\s*var\(--border-subtle-emphasis\);[^}]*background-color:\s*var\(--bg-canvas\);/s,
      '.ui-btn.composer-stop-cta must declare explicit outlined border (--border-subtle-emphasis) and --bg-canvas background (beating .ui-btn specificity)',
    );
  });

  it('F7: light-mode Diff establishes 3-tier surface hierarchy (#ECEEF2 > #F3F4F6 > #FAFAFB) with WCAG AA >= 4.5:1 contrast while keeping dark mode and global surfaces untouched', async () => {
    const tokensCss = readFileSync(path.join(stylesDir, 'tokens.css'), 'utf8').replace(
      /\/\*[\s\S]*?\*\//g,
      '',
    );
    const workbenchCss = readFileSync(path.join(stylesDir, 'workbench.css'), 'utf8').replace(
      /\/\*[\s\S]*?\*\//g,
      '',
    );

    const darkMatch = tokensCss.match(/:root,\s*:root\[data-theme='dark'\]\s*\{([\s\S]*?)\n\}/);
    const lightMatch = tokensCss.match(/:root\[data-theme='light'\]\s*\{([\s\S]*?)\n\}/);
    const mediaLightMatch = tokensCss.match(
      /@media\s*\(prefers-color-scheme:\s*light\)\s*\{\s*:root:not\(\[data-theme='dark'\]\):not\(\[data-theme='light'\]\)\s*\{([\s\S]*?)\n\s*\}\s*\}/,
    );
    assert.ok(
      darkMatch?.[1] && lightMatch?.[1] && mediaLightMatch?.[1],
      'Token theme blocks must exist',
    );

    const darkVars = parseBlockVars(darkMatch[1]);
    const lightVars = { ...darkVars, ...parseBlockVars(lightMatch[1]) };
    const mediaLightVars = { ...darkVars, ...parseBlockVars(mediaLightMatch[1]) };

    // 1) Token definitions across dark, explicit light, and system light
    assert.equal(darkVars['--diff-file-head-bg'], 'var(--bg-sidebar)');
    assert.equal(darkVars['--diff-hunk-bar-bg'], 'var(--bg-surface)');
    assert.equal(resolveVar(darkVars, '--diff-file-head-bg').toUpperCase(), '#111215');
    assert.equal(resolveVar(darkVars, '--diff-hunk-bar-bg').toUpperCase(), '#17181C');

    assert.equal(lightVars['--diff-file-head-bg']?.toUpperCase(), '#ECEEF2');
    assert.equal(lightVars['--diff-hunk-bar-bg']?.toUpperCase(), '#F3F4F6');
    assert.equal(
      mediaLightVars['--diff-file-head-bg'],
      lightVars['--diff-file-head-bg'],
      'prefers-color-scheme: light must match [data-theme="light"] for --diff-file-head-bg',
    );
    assert.equal(
      mediaLightVars['--diff-hunk-bar-bg'],
      lightVars['--diff-hunk-bar-bg'],
      'prefers-color-scheme: light must match [data-theme="light"] for --diff-hunk-bar-bg',
    );

    // Global light surface tokens untouched
    assert.equal(lightVars['--bg-canvas']?.toUpperCase(), '#FAFAFB');
    assert.equal(lightVars['--bg-sidebar']?.toUpperCase(), '#F3F4F6');
    assert.equal(lightVars['--bg-surface']?.toUpperCase(), '#FFFFFF');

    // 2) workbench.css binds .diff-file-head and .diff-hunk-bar to the dedicated tokens
    assert.match(
      workbenchCss,
      /\.diff-file-head\s*\{[^}]*background:\s*var\(--diff-file-head-bg\);/s,
      '.diff-file-head must use var(--diff-file-head-bg)',
    );
    assert.match(
      workbenchCss,
      /\.diff-hunk-bar\s*\{[^}]*background:\s*var\(--diff-hunk-bar-bg\);/s,
      '.diff-hunk-bar must use var(--diff-hunk-bar-bg)',
    );

    // 3) Strict 3-tier luminance ladder & unrounded WCAG AA contrast on both new light diff surfaces
    const lightFileHead = parseColor(resolveVar(lightVars, '--diff-file-head-bg'));
    const lightHunkBar = parseColor(resolveVar(lightVars, '--diff-hunk-bar-bg'));
    const lightCanvas = parseColor(resolveVar(lightVars, '--bg-canvas'));

    const lumHead = relLum(lightFileHead);
    const lumHunk = relLum(lightHunkBar);
    const lumCanvas = relLum(lightCanvas);

    assert.ok(
      lumHead < lumHunk && lumHunk < lumCanvas,
      `Light Diff must satisfy monotonic luminance ladder L(fileHead=${lumHead.toFixed(4)}) < L(hunkBar=${lumHunk.toFixed(4)}) < L(codeCanvas=${lumCanvas.toFixed(4)})`,
    );
    assert.ok(
      lumCanvas - lumHead >= 0.08,
      `Expected clear luminance separation between light file header and code canvas (>= 0.08), got ${(lumCanvas - lumHead).toFixed(4)}`,
    );
    assert.ok(
      lumCanvas - lumHunk >= 0.04,
      `Expected clear luminance separation between light hunk bar and code canvas (>= 0.04), got ${(lumCanvas - lumHunk).toFixed(4)}`,
    );

    const textTokens = [
      '--text-primary',
      '--text-secondary',
      '--text-muted',
      '--semantic-success-fg',
      '--semantic-danger-fg',
    ] as const;
    for (const [surfName, bg] of [
      ['light --diff-file-head-bg (#ECEEF2)', lightFileHead],
      ['light --diff-hunk-bar-bg (#F3F4F6)', lightHunkBar],
    ] as const) {
      for (const tok of textTokens) {
        const cr = contrastRatio(parseColor(resolveVar(lightVars, tok)), bg);
        assert.ok(cr >= 4.5, `${tok} on ${surfName} contrast ${cr.toFixed(3)} must be >= 4.5`);
      }
      const focusCr = contrastRatio(parseColor(resolveVar(lightVars, '--border-focus')), bg);
      assert.ok(
        focusCr >= 3.0,
        `--border-focus on ${surfName} contrast ${focusCr.toFixed(3)} must be >= 3.0`,
      );
    }

    // 4) Verify computed token resolution in DOM across light & dark themes
    const bundledCss = loadBundledWorkbenchCss();
    for (const theme of ['light', 'dark'] as const) {
      const win = new Window({ url: 'http://127.0.0.1:4123/', width: 1440, height: 900 });
      try {
        win.document.documentElement.setAttribute('data-theme', theme);
        const style = win.document.createElement('style');
        style.textContent = bundledCss;
        win.document.head.appendChild(style);

        const computed = win.getComputedStyle(win.document.documentElement);
        const headToken = computed.getPropertyValue('--diff-file-head-bg').trim().toUpperCase();
        const hunkToken = computed.getPropertyValue('--diff-hunk-bar-bg').trim().toUpperCase();
        if (theme === 'light') {
          assert.equal(headToken, '#ECEEF2');
          assert.equal(hunkToken, '#F3F4F6');
        } else {
          assert.ok(
            headToken === '#111215' || headToken === 'VAR(--BG-SIDEBAR)',
            `dark --diff-file-head-bg must resolve to #111215 or var(--bg-sidebar), got ${headToken}`,
          );
          assert.ok(
            hunkToken === '#17181C' || hunkToken === 'VAR(--BG-SURFACE)',
            `dark --diff-hunk-bar-bg must resolve to #17181C or var(--bg-surface), got ${hunkToken}`,
          );
        }
      } finally {
        await win.happyDOM.close();
      }
    }
  });
});
