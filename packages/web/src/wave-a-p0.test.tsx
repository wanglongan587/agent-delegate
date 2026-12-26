import assert from 'node:assert/strict';
import { existsSync, readdirSync, readFileSync, statSync } from 'node:fs';
import path from 'node:path';
import { afterEach, describe, it } from 'node:test';
import { fileURLToPath } from 'node:url';
import type {
  Channel,
  DiffFileEntry,
  DoctorReport,
  ExecutionPlan,
  PlanDetailResponse,
  PlanDiffResponse,
  PermissionRequestRecord,
  RequirementCard,
  RosterAgent,
  ScopedDiffResponse,
  Subtask,
  SubtaskRun,
  Workspace,
} from '@agent-delegate/contracts';
import { Window } from 'happy-dom';
import { act, createElement, type ReactElement } from 'react';
import type { Root } from 'react-dom/client';
import { App } from './client/App.js';
import { WorkspaceCommandPalette } from './client/components/command/WorkspaceCommandPalette.js';
import { AwayLandingBanner } from './client/components/inbox/AwayLandingBanner.js';
import { RightWorkbench } from './client/components/layout/RightWorkbench.js';
import { MergeReceiptDialog } from './client/components/review/MergeReceiptDialog.js';
import { ReviewDialogs } from './client/components/review/ReviewDialogs.js';
import { CenterEditorialStream } from './client/components/stream/CenterEditorialStream.js';
import { PlanDeliveryCard } from './client/components/stream/PlanDeliveryCard.js';
import { UnifiedComposer } from './client/components/stream/UnifiedComposer.js';
import { ApiClient } from './client/shared/api/api-client.js';
import { SESSION_STORAGE_TOKEN_KEY } from './client/shared/api/auth.js';
import { clearInFlightDiffRequests } from './client/shared/lib/diff-adapter.js';
import { countVerifyFailures, verifySummaryLabel } from './client/shared/lib/merge-gate.js';
import {
  dispatchDomainEvent,
  getSharedWsClient,
  setSharedApiClient,
  useAppStore,
} from './client/stores/app-store.js';
import { useChatStore } from './client/stores/chat-store.js';
import { useInboxStore } from './client/stores/inbox-store.js';
import { usePaletteStore } from './client/stores/palette-store.js';
import { usePlanStore } from './client/stores/plan-store.js';
import { useReviewStore } from './client/stores/review-store.js';
import { useRoomCardsStore } from './client/stores/room-store.js';
import { useSystemLogStore } from './client/stores/system-log-store.js';
import { useWorkbenchStore } from './client/stores/workbench-store.js';

(globalThis as unknown as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

const testDir = path.dirname(fileURLToPath(import.meta.url));
const clientDir = existsSync(path.resolve(testDir, '../src/client'))
  ? path.resolve(testDir, '../src/client')
  : path.resolve(testDir, './client');
const stylesDir = path.join(clientDir, 'styles');

function stripCssComments(css: string): string {
  return css.replace(/\/\*[\s\S]*?\*\//g, '');
}

function readCssFiles(): Array<{ readonly name: string; readonly text: string }> {
  return readdirSync(stylesDir)
    .filter((f) => f.endsWith('.css'))
    .sort()
    .map((name) => ({ name, text: stripCssComments(readFileSync(joinPath(stylesDir, name), 'utf8')) }));
}

function joinPath(...parts: string[]): string {
  return path.join(...parts);
}

function walkTsFiles(dir: string, out: string[] = []): string[] {
  for (const ent of readdirSync(dir)) {
    const abs = path.join(dir, ent);
    const st = statSync(abs);
    if (st.isDirectory()) walkTsFiles(abs, out);
    else if (ent.endsWith('.ts') || ent.endsWith('.tsx')) out.push(abs);
  }
  return out;
}

function loadFullMainCss(): string {
  const workbenchRaw = readFileSync(path.join(stylesDir, 'workbench.css'), 'utf8').replace(
    /^@import\s+['"]\.\/([^'"]+)['"]\s*;\s*$/gm,
    (_m, rel: string) => readFileSync(path.join(stylesDir, rel), 'utf8'),
  );
  const orderedRest = [
    'primitives.css',
    'presence-shell.css',
    'presence-inbox-layout.css',
    'presence-inbox-detail.css',
    'presence-output.css',
    'presence-surfaces.css',
  ]
    .filter((f) => existsSync(path.join(stylesDir, f)))
    .map((f) => readFileSync(path.join(stylesDir, f), 'utf8'));
  return [workbenchRaw, ...orderedRest].join('\n');
}

interface RootRule {
  readonly selectorList: readonly string[];
  readonly maxWidth: number | null;
  readonly declarations: Record<string, string>;
  readonly order: number;
}

function parseRootRules(rawCss: string): RootRule[] {
  const css = stripCssComments(rawCss);
  const rules: RootRule[] = [];
  let order = 0;
  function parseDecls(body: string): Record<string, string> {
    const out: Record<string, string> = {};
    for (const m of body.matchAll(/(--[a-z0-9-]+)\s*:\s*([^;]+);/gi)) {
      out[m[1]!] = m[2]!.trim();
    }
    return out;
  }
  function scanBlock(src: string, maxWidth: number | null): void {
    let i = 0;
    while (i < src.length) {
      while (i < src.length && /\s/.test(src[i]!)) i += 1;
      if (i >= src.length) break;
      const open = src.indexOf('{', i);
      if (open === -1) break;
      const header = src.slice(i, open).trim();
      let depth = 1;
      let j = open + 1;
      while (j < src.length && depth > 0) {
        if (src[j] === '{') depth += 1;
        else if (src[j] === '}') depth -= 1;
        j += 1;
      }
      const body = src.slice(open + 1, j - 1);
      i = j;
      if (header.startsWith('@media')) {
        const mw = /max-width:\s*(\d+)px/i.exec(header);
        if (mw) scanBlock(body, Number(mw[1]));
        continue;
      }
      if (header.startsWith('@')) continue;
      const selectors = header
        .split(',')
        .map((s) => s.trim())
        .filter((s) => s.length > 0);
      if (selectors.some((s) => s.startsWith(':root'))) {
        const declarations = parseDecls(body);
        if (Object.keys(declarations).length > 0) {
          rules.push({ selectorList: selectors, maxWidth, declarations, order: order++ });
        }
      }
    }
  }
  scanBlock(css, null);
  return rules;
}

function selectorMatchesRoot(selector: string, theme: 'dark' | 'light' | null): number | null {
  if (!selector.startsWith(':root')) return null;
  const rest = selector.slice(':root'.length).trim();
  if (rest === '') return 10;
  const attr = /^\[data-theme=['"](dark|light)['"]\]$/.exec(rest);
  if (attr) return theme === attr[1] ? 20 : null;
  return null;
}

function resolveCascadeVar(
  rules: readonly RootRule[],
  varName: string,
  theme: 'dark' | 'light' | null,
  viewportWidth: number,
): string | undefined {
  let winner: { specificity: number; order: number; value: string } | null = null;
  for (const rule of rules) {
    if (rule.maxWidth !== null && viewportWidth > rule.maxWidth) continue;
    const val = rule.declarations[varName];
    if (val === undefined) continue;
    let bestSpec = -1;
    for (const sel of rule.selectorList) {
      const spec = selectorMatchesRoot(sel, theme);
      if (spec !== null && spec > bestSpec) bestSpec = spec;
    }
    if (bestSpec < 0) continue;
    if (
      winner === null ||
      bestSpec > winner.specificity ||
      (bestSpec === winner.specificity && rule.order > winner.order)
    ) {
      winner = { specificity: bestSpec, order: rule.order, value: val };
    }
  }
  return winner?.value;
}

function makeJsonResponse(status: number, body: unknown): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { 'content-type': 'application/json' },
  });
}

async function flushMicrotasks(rounds = 10): Promise<void> {
  for (let i = 0; i < rounds; i += 1) {
    await new Promise<void>((r) => setTimeout(r, 0));
  }
}

class StubResizeObserver {
  observe(): void {}
  unobserve(): void {}
  disconnect(): void {}
}

class StubWebSocket {
  static readonly CONNECTING = 0;
  static readonly OPEN = 1;
  static readonly CLOSING = 2;
  static readonly CLOSED = 3;
  readonly readyState = 3;
  onopen: ((ev: unknown) => void) | null = null;
  onmessage: ((ev: { data: unknown }) => void) | null = null;
  onerror: ((ev: unknown) => void) | null = null;
  onclose: ((ev: { readonly code?: number; readonly reason?: string }) => void) | null = null;
  constructor(_url: string) {
    globalThis.setTimeout(() => {
      this.onclose?.({ code: 1006, reason: 'stubbed' });
    }, 0);
  }
  send(): void {}
  close(): void {}
  addEventListener(): void {}
  removeEventListener(): void {}
}

interface DomCtx {
  readonly window: Window;
  readonly container: HTMLElement;
  render(el: ReactElement): Promise<void>;
  click(el: Element): Promise<void>;
  setInputValue(el: HTMLInputElement | HTMLTextAreaElement, value: string): Promise<void>;
  key(
    target: { dispatchEvent(ev: unknown): boolean },
    key: string,
    init?: { ctrlKey?: boolean; metaKey?: boolean; shiftKey?: boolean },
  ): Promise<void>;
  cleanup(): Promise<void>;
}

async function createDomCtx(width = 1440, height = 900): Promise<DomCtx> {
  const win = new Window({ url: 'http://127.0.0.1:4123/', width, height });
  Object.defineProperty(win, 'innerWidth', { value: width, writable: true, configurable: true });
  Object.defineProperty(win, 'innerHeight', { value: height, writable: true, configurable: true });
  win.matchMedia = ((query: string): MediaQueryList => {
    const matches = query.includes('max-width: 1023px') ? width <= 1023 : false;
    return {
      matches,
      media: query,
      onchange: null,
      addEventListener() {},
      removeEventListener() {},
      addListener() {},
      removeListener() {},
      dispatchEvent: () => true,
    } as unknown as MediaQueryList;
  }) as unknown as typeof win.matchMedia;

  const keys = [
    'window',
    'document',
    'navigator',
    'HTMLElement',
    'HTMLDialogElement',
    'HTMLButtonElement',
    'HTMLSelectElement',
    'HTMLInputElement',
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
    'WebSocket',
    'File',
    'Blob',
  ] as const;

  const prev = new Map<string, PropertyDescriptor | undefined>();
  for (const key of keys) {
    prev.set(key, Object.getOwnPropertyDescriptor(globalThis, key));
  }

  const values: Record<(typeof keys)[number], unknown> = {
    window: win,
    document: win.document,
    navigator: win.navigator,
    HTMLElement: win.HTMLElement,
    HTMLDialogElement:
      (win as unknown as Record<string, unknown>)['HTMLDialogElement'] ?? win.HTMLElement,
    HTMLButtonElement: win.HTMLButtonElement,
    HTMLSelectElement: win.HTMLSelectElement,
    HTMLInputElement: win.HTMLInputElement,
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
    requestAnimationFrame: (cb: (t: number) => void) => setTimeout(() => cb(Date.now()), 0),
    cancelAnimationFrame: (id: ReturnType<typeof setTimeout>) => clearTimeout(id),
    WebSocket: StubWebSocket,
    File: win.File,
    Blob: win.Blob,
  };

  for (const key of keys) {
    Object.defineProperty(globalThis, key, {
      value: values[key],
      configurable: true,
      writable: true,
    });
  }

  const proto = (win.HTMLElement as unknown as { prototype: Record<string, unknown> }).prototype;
  if (typeof proto['showModal'] !== 'function') {
    proto['showModal'] = function showModal(this: HTMLElement): void {
      this.setAttribute('open', '');
    };
  }
  if (typeof proto['close'] !== 'function') {
    proto['close'] = function close(this: HTMLElement): void {
      this.removeAttribute('open');
    };
  }

  win.sessionStorage.setItem(SESSION_STORAGE_TOKEN_KEY, 'tok_wave_a');
  const container = win.document.createElement('div');
  win.document.body.appendChild(container);
  const { createRoot } = await import('react-dom/client');
  let root: Root | null = null;

  return {
    window: win,
    container: container as unknown as HTMLElement,
    async render(el) {
      await act(async () => {
        if (root === null) root = createRoot(container as unknown as Element);
        root.render(el);
        await flushMicrotasks();
      });
    },
    async click(el) {
      await act(async () => {
        el.dispatchEvent(
          new win.MouseEvent('click', { bubbles: true, cancelable: true }) as unknown as Event,
        );
        await flushMicrotasks();
      });
    },
    async setInputValue(el, value) {
      await act(async () => {
        const setter = Object.getOwnPropertyDescriptor(
          el instanceof win.HTMLTextAreaElement
            ? win.HTMLTextAreaElement.prototype
            : win.HTMLInputElement.prototype,
          'value',
        )?.set;
        if (setter !== undefined) setter.call(el, value);
        else el.value = value;
        el.dispatchEvent(new win.Event('input', { bubbles: true }) as unknown as Event);
        el.dispatchEvent(new win.Event('change', { bubbles: true }) as unknown as Event);
        await flushMicrotasks();
      });
    },
    async key(target, key, init = {}) {
      await act(async () => {
        const ev = new win.KeyboardEvent('keydown', {
          key,
          bubbles: true,
          cancelable: true,
          ctrlKey: init.ctrlKey ?? false,
          metaKey: init.metaKey ?? false,
          shiftKey: init.shiftKey ?? false,
        });
        target.dispatchEvent(ev);
        await flushMicrotasks();
      });
    },
    async cleanup() {
      await act(async () => {
        root?.unmount();
        root = null;
        await flushMicrotasks(4);
      });
      try {
        getSharedWsClient().close();
      } catch {
        // ignore
      }
      container.replaceChildren();
      (container as unknown as { remove(): void }).remove();
      win.document.body.replaceChildren();
      await win.happyDOM.close();
      for (const key of keys) {
        const d = prev.get(key);
        if (d !== undefined) Object.defineProperty(globalThis, key, d);
        else Reflect.deleteProperty(globalThis, key);
      }
    },
  };
}

function resetAllStores(): void {
  clearInFlightDiffRequests();
  getSharedWsClient().dispose();
  setSharedApiClient(null);
  useAppStore.getState().reset();
  useChatStore.getState().reset();
  usePlanStore.getState().reset();
  useReviewStore.getState().reset();
  useWorkbenchStore.getState().reset();
  useInboxStore.getState().reset();
  usePaletteStore.setState({ open: false, query: '', activeIndex: 0, recentIds: [] });
  useRoomCardsStore.getState().reset();
  useSystemLogStore.getState().reset();
}

function makeWs(id: string, name = 'Repo'): Workspace {
  return {
    id,
    name,
    kind: 'git',
    repoPath: `/repos/${id}`,
    defaultBranch: 'main',
    defaultTrustMode: 'sandbox_smart',
    worktreeInitHook: null,
    worktreeInclude: [],
    memoryPath: `/state/${id}.md`,
    linkedRepoDocPaths: [],
    createdAt: '2026-12-19T00:00:00.000Z',
    updatedAt: '2026-12-19T00:00:00.000Z',
  };
}

function makePlannerChannel(
  id: string,
  workspaceId: string,
  activePlanId: string | null = null,
  isolationMode: 'local' | 'worktree' = 'local',
): Channel {
  return {
    id,
    workspaceId,
    type: 'planner',
    title: `Thread ${id}`,
    pinned: false,
    isolationMode,
    defaultRoleId: 'ag_mp',
    sessionModelOverride: null,
    sessionEffortOverride: null,
    autoApprovePlans: false,
    plannerAgentId: 'ag_mp',
    activePlanId,
    createdAt: '2026-12-19T00:00:00.000Z',
    updatedAt: '2026-12-19T00:00:00.000Z',
  };
}

function makeGroupChannel(id: string, workspaceId: string): Channel {
  return {
    id,
    workspaceId,
    type: 'group',
    title: `Room ${id}`,
    pinned: false,
    isolationMode: 'local',
    defaultRoleId: null,
    sessionModelOverride: null,
    sessionEffortOverride: null,
    autoApprovePlans: false,
    defaultResponderMode: 'auto',
    defaultResponderMemberId: null,
    createdAt: '2026-12-19T00:00:00.000Z',
    updatedAt: '2026-12-19T00:00:00.000Z',
  };
}

function makePlan(
  id: string,
  workspaceId: string,
  channelId: string,
  status: ExecutionPlan['status'] = 'ready_to_merge',
  overrides: Partial<ExecutionPlan> = {},
): ExecutionPlan {
  return {
    id,
    workspaceId,
    plannerChannelId: channelId,
    requirementCardId: null,
    plannerAgentId: 'ag_mp',
    title: `Plan ${id}`,
    summary: 'summary',
    status,
    targetBranch: 'main',
    baseRef: 'HEAD',
    baselineMode: 'clean_head',
    dirtySnapshotCommit: null,
    integrationBranch: `integration/${id}`,
    integrationWorktreePath: `/tmp/wt/${id}`,
    deliverySummary: 'done',
    verificationNotes: null,
    approvedAt: '2026-12-19T00:02:00.000Z',
    mergedAt: null,
    prUrl: null,
    prNumber: null,
    createdAt: '2026-12-19T00:01:00.000Z',
    updatedAt: '2026-12-19T00:05:00.000Z',
    ...overrides,
  };
}

function makeThreeFileBenchDiff(planId: string): PlanDiffResponse {
  const longA = 'export function parseLines(input: string): string[] { return input.replace(/\\r\\n/g, "\\n").split("\\n"); } // long_120_col_marker_A_END';
  const longB = 'assert.deepEqual(parseLines("a\\r\\nb\\r\\n"), ["a", "b", ""]); // verified_crlf_normalization_long_120_col_marker_B_END';
  const longC = 'The parser normalizes line endings before tokenization so downstream stages observe uniform LF boundaries across platforms. // DOC_END';
  const files = [
    {
      path: 'src/engine/parser.ts',
      hunkKey: `hk_${planId}_parser`,
      lines: [
        ' ctx_1',
        '-const oldLine = true;',
        `+${longA}`,
        ' ctx_2',
        '+export const parserVersion = 2;',
        ' ctx_3',
      ],
    },
    {
      path: 'src/engine/parser.test.ts',
      hunkKey: `hk_${planId}_parser_test`,
      lines: [
        ' describe("parser", () => {',
        '-  it("old", () => {});',
        `+  it("normalizes CRLF", () => { ${longB} });`,
        '   it("handles empty", () => {});',
        '   it("preserves trailing", () => {});',
        '+  it("handles mixed", () => {});',
        '   it("keeps unicode", () => {});',
        '   it("handles tabs", () => {});',
        '   it("handles single line", () => {});',
        '   it("handles large input", () => {});',
        ' });',
      ],
    },
    {
      path: 'docs/ARCHITECTURE.md',
      hunkKey: `hk_${planId}_docs`,
      lines: [
        ' # Parser Architecture',
        `-Legacy behavior trimmed lines.`,
        `+${longC}`,
        ' ## Guarantees',
        ' LF everywhere.',
      ],
    },
  ];
  return {
    planId,
    subtaskId: null,
    baseRef: 'HEAD',
    headRef: `integration/${planId}`,
    dirtySnapshotCommit: null,
    files: files.map((f) => ({
      path: f.path,
      status: 'modified',
      additions: f.lines.filter((l) => l.startsWith('+')).length,
      deletions: f.lines.filter((l) => l.startsWith('-')).length,
      previousPath: null,
    })),
    unifiedDiff: files
      .map((f) =>
        [
          `diff --git a/${f.path} b/${f.path}`,
          `--- a/${f.path}`,
          `+++ b/${f.path}`,
          `@@ -1,5 +1,6 @@`,
          ...f.lines,
        ].join('\n'),
      )
      .join('\n'),
    truncated: false,
  };
}

function makeScopedFile(filePath: string, hunkKey: string): DiffFileEntry {
  return {
    filePath,
    status: 'modified',
    oldPath: null,
    additions: 1,
    deletions: 1,
    isBinary: false,
    tooLarge: false,
    skippedReason: null,
    hunks: [
      {
        hunkKey,
        oldStart: 1,
        oldLines: 2,
        newStart: 1,
        newLines: 2,
        header: '@@ -1,2 +1,2 @@',
        lines: [
          { kind: 'context', oldLineNo: 1, newLineNo: 1, content: 'const a = 1;' },
          { kind: 'remove', oldLineNo: 2, newLineNo: null, content: 'const b = 2;' },
          { kind: 'add', oldLineNo: null, newLineNo: 2, content: 'const b = 3;' },
        ],
        decision: null,
      },
    ],
    fileDecision: null,
  };
}

const sampleDoctor: DoctorReport = {
  ok: true,
  scannedAt: '2026-12-19T00:00:00.000Z',
  host: { platform: 'win32', arch: 'x64', release: '10.0', nodeVersion: 'v22.19.0', isWsl: false },
  supervisorBackend: 'process_group',
  sqliteWal: true,
  stateDir: 'C:/state',
  git: { installed: true, executablePath: 'git', version: '2.43.0' },
  adapters: [],
  readyAdapterCount: 1,
  totalAdapterCount: 1,
};

const mpAgent: RosterAgent = {
  id: 'ag_mp',
  displayName: 'Main Planner',
  avatar: null,
  monogram: 'MP',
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
  memoPath: '/state/ag_mp.md',
  isBuiltinPreset: true,
  enabled: true,
  createdAt: '2026-12-19T00:00:00.000Z',
  updatedAt: '2026-12-19T00:00:00.000Z',
};

function makeCommonFetch(
  workspaces: Workspace[],
  channelsByWs: Record<string, Channel[]>,
  plansByWs: Record<string, ExecutionPlan[]>,
  detailsByPlan: Record<string, PlanDetailResponse>,
  diffsByPlan: Record<string, PlanDiffResponse | Record<string, never>>,
  extra?: (url: string, init?: RequestInit) => Promise<Response | null> | Response | null,
): typeof fetch {
  return async (input, init) => {
    const url = typeof input === 'string' ? input : input instanceof URL ? input.toString() : input.url;
    if (extra) {
      const custom = await extra(url, init);
      if (custom !== null) return custom;
    }
    if (url.endsWith('/api/health')) {
      return makeJsonResponse(200, {
        ok: true,
        pid: 1,
        version: '0.1.0',
        uptimeMs: 1000,
        sqliteWal: true,
        supervisorBackend: 'process_group',
        latestSeqId: 1,
      });
    }
    if (url.endsWith('/api/workspaces')) return makeJsonResponse(200, { workspaces });
    if (url.endsWith('/api/roster') || url.endsWith('/api/roster-agents')) return makeJsonResponse(200, { agents: [mpAgent] });
    if (url.endsWith('/api/skills')) return makeJsonResponse(200, { skills: [] });
    if (url.endsWith('/api/room-templates')) return makeJsonResponse(200, { templates: [] });
    if (url.endsWith('/api/scenarios')) return makeJsonResponse(200, { scenarios: [] });
    if (url.endsWith('/api/doctor')) return makeJsonResponse(200, sampleDoctor);
    if (url.includes('/api/events')) return makeJsonResponse(200, { events: [], latestSeqId: 1 });
    if (url.includes('/api/drivers/models')) {
      return makeJsonResponse(200, {
        probedAt: '2026-12-19T00:00:00.000Z',
        cached: true,
        engines: [],
        readonlyIntegrations: [],
      });
    }
    if (url.endsWith('/api/runtime/status')) {
      return makeJsonResponse(200, {
        activeRuns: 0,
        globalMaxParallel: 4,
        perAdapterActive: { 'claude-code': 0, codex: 0, opencode: 0, pi: 0 },
        codexQuota: null,
        usage: { inputTokens: 0, outputTokens: 0, totalTokens: 0, turns: 0 },
      });
    }
    if (url.includes('/api/permissions')) return makeJsonResponse(200, { requests: [] });
    if (url.endsWith('/api/inbox/summary')) {
      return makeJsonResponse(200, { pendingPermissions: 0, awaitingApprovalPlans: 0, readyToMergePlans: 0, total: 0 });
    }
    if (url.endsWith('/api/inbox/brief')) return makeJsonResponse(200, { brief: null });
    if (url.includes('/channels')) {
      const m = /\/api\/workspaces\/([^/]+)\/channels/.exec(url);
      if (m) return makeJsonResponse(200, { channels: channelsByWs[m[1]!] ?? [] });
    }
    if (/\/api\/channels\/([^/?]+)$/.test(url)) {
      const m = /\/api\/channels\/([^/?]+)$/.exec(url);
      const chId = m?.[1];
      const allChs = Object.values(channelsByWs).flat();
      const ch = allChs.find((c) => c.id === chId);
      if (ch) return makeJsonResponse(200, { channel: ch, members: [], sessions: [] });
    }
    if (url.includes('/api/workspaces/') && url.endsWith('/plans')) {
      const m = /\/api\/workspaces\/([^/]+)\/plans$/.exec(url);
      if (m) return makeJsonResponse(200, { plans: plansByWs[m[1]!] ?? [] });
    }
    if (url.includes('/api/workspaces/') && url.includes('/diff')) {
      const m = /\/api\/workspaces\/([^/]+)\/diff/.exec(url);
      const wsId = m?.[1] ?? workspaces[0]?.id ?? 'ws_1';
      return makeJsonResponse(200, {
        workspaceId: wsId,
        workspaceKind: 'git',
        scope: 'working_tree',
        scopeLabel: '工作区未提交更改',
        totalAdditions: 0,
        totalDeletions: 0,
        files: [],
        generatedAt: '2026-12-19T00:00:00.000Z',
        availableRoleCodes: [],
        activePlanId: null,
        truncated: false,
      } satisfies ScopedDiffResponse);
    }
    if (url.includes('/api/workspaces/') && url.endsWith('/worktrees')) {
      return makeJsonResponse(200, { worktrees: [] });
    }
    if (url.includes('/api/workspaces/') && url.includes('/files')) {
      return makeJsonResponse(200, { entries: [] });
    }
    if (url.includes('/api/channels/') && url.includes('/messages')) {
      return makeJsonResponse(200, { messages: [] });
    }
    if (url.includes('/api/channels/') && url.endsWith('/requirement-cards')) {
      return makeJsonResponse(200, { cards: [] });
    }
    if (url.includes('/api/channels/') && url.endsWith('/active-run')) {
      return makeJsonResponse(200, { run: null, queueCount: 0 });
    }
    if (/\/api\/plans\/([^/]+)\/diff/.test(url)) {
      const m = /\/api\/plans\/([^/]+)\/diff/.exec(url);
      const pId = m?.[1] ?? '';
      return makeJsonResponse(200, diffsByPlan[pId] ?? {});
    }
    if (/\/api\/plans\/([^/]+)\/review/.test(url)) {
      const m = /\/api\/plans\/([^/]+)\/review/.exec(url);
      const pId = m?.[1] ?? '';
      return makeJsonResponse(200, {
        planId: pId,
        decisions: [],
        bulkAccepted: false,
        mergeReadiness: {
          mainAhead: 0,
          conflictFiles: [],
          conflictCheckSupported: true,
          checkedAt: '2026-12-19T00:00:00.000Z',
        },
      });
    }
    if (/\/api\/plans\/([^/]+)$/.test(url)) {
      const m = /\/api\/plans\/([^/]+)$/.exec(url);
      const pId = m?.[1] ?? '';
      if (detailsByPlan[pId]) return makeJsonResponse(200, detailsByPlan[pId]);
    }
    return makeJsonResponse(200, {});
  };
}

afterEach(() => {
  resetAllStores();
});

describe('Wave A0 — Baseline P0 Counterexamples & Deterministic Fixtures', () => {
  it('M01-001 counterevidence: zero .diff-line-add-btn occurrences in client CSS/TSX', () => {
    const cssHits = readCssFiles().filter((f) => f.text.includes('diff-line-add-btn'));
    const tsHits = walkTsFiles(clientDir).filter((f) =>
      readFileSync(f, 'utf8').includes('diff-line-add-btn'),
    );
    assert.deepEqual(cssHits, []);
    assert.deepEqual(tsHits, []);
  });

  it('A1 (M02-001, M04-001, M01-002, M01-004, M02-002): tokens, contrast, active guard, keyframes, and zero attend leak', () => {
    const cssFiles = readCssFiles();
    const shell = cssFiles.find((f) => f.name === 'presence-shell.css')!.text;
    const assets = cssFiles.find((f) => f.name === 'assets.css')!.text;

    // M02-001: --sig-verify-solid in presence-shell.css must match #2B63F2 (not #2f6bff)
    assert.equal(/--sig-verify-solid:\s*#2f6bff\b/i.test(shell), false, 'presence-shell.css must not override --sig-verify-solid to #2f6bff');
    assert.match(shell, /--sig-verify-solid:\s*#2B63F2\b/i);

    // M04-001: .btn:active must guard :not(:disabled)
    assert.equal(/\.btn:active\s*\{/.test(shell), false, '.btn:active must include :not(:disabled)');
    assert.match(shell, /\.btn:active:not\(:disabled\)/);

    // M01-004 / M01-011: --sig-attend-ink in light theme must be #9A4A06 and no raw #df8b2e leak
    assert.match(shell, /--sig-attend-ink:\s*#9A4A06\b/i);
    assert.equal(/#df8b2e/i.test(shell), false, 'presence-shell.css must not use raw #df8b2e');

    // M01-002: assets.css must not reference undefined var(--danger)
    assert.equal(/var\(--danger\)/.test(assets), false, 'assets.css must not use undefined var(--danger)');

    // M02-002: single @keyframes presence-pulse definition across CSS
    const pulseDefs = cssFiles.flatMap((f) =>
      [...f.text.matchAll(/@keyframes\s+presence-pulse\b/g)].map(() => f.name),
    );
    assert.equal(pulseDefs.length, 1, `Expected 1 @keyframes presence-pulse, found ${pulseDefs.length} (${pulseDefs.join(', ')})`);
  });

  it('A2 (M13-003): plan-less thread, {} diff payload, reviewChannelId === null, and non-ready_to_merge never leak foreign diff or enter write mode', async () => {
    resetAllStores();
    const ws = makeWs('ws_a2');
    const chForeign = makePlannerChannel('ch_foreign', 'ws_a2', 'plan_foreign');
    const chEmpty = makePlannerChannel('ch_empty', 'ws_a2', null);
    const chBad = makePlannerChannel('ch_bad', 'ws_a2', 'plan_bad');
    const chAwaiting = makePlannerChannel('ch_awaiting', 'ws_a2', 'plan_awaiting');

    const foreignPlan = makePlan('plan_foreign', 'ws_a2', 'ch_foreign', 'ready_to_merge');
    const badPlan = makePlan('plan_bad', 'ws_a2', 'ch_bad', 'ready_to_merge');
    const awaitingPlan = makePlan('plan_awaiting', 'ws_a2', 'ch_awaiting', 'awaiting_approval');

    const foreignDiff: PlanDiffResponse = {
      planId: 'plan_foreign',
      subtaskId: null,
      baseRef: 'HEAD',
      headRef: 'integration/plan_foreign',
      dirtySnapshotCommit: null,
      files: [{ path: 'src/foreign-secret.ts', status: 'modified', additions: 1, deletions: 0, previousPath: null }],
      unifiedDiff: [
        'diff --git a/src/foreign-secret.ts b/src/foreign-secret.ts',
        '--- a/src/foreign-secret.ts',
        '+++ b/src/foreign-secret.ts',
        '@@ -1,1 +1,2 @@',
        ' ctx',
        '+foreignSecretLine',
      ].join('\n'),
      truncated: false,
    };

    const api = new ApiClient({
      baseUrl: 'http://127.0.0.1:4123',
      getToken: () => 'tok_a2',
      fetchImpl: makeCommonFetch(
        [ws],
        { ws_a2: [chForeign, chEmpty, chBad, chAwaiting] },
        { ws_a2: [foreignPlan, badPlan, awaitingPlan] },
        {
          plan_foreign: { plan: foreignPlan, subtasks: [], runs: [], integrationWorktree: null, subtaskWorktrees: [] },
          plan_bad: { plan: badPlan, subtasks: [], runs: [], integrationWorktree: null, subtaskWorktrees: [] },
          plan_awaiting: { plan: awaitingPlan, subtasks: [], runs: [], integrationWorktree: null, subtaskWorktrees: [] },
        },
        {
          plan_foreign: foreignDiff,
          plan_bad: {},
          plan_awaiting: makeThreeFileBenchDiff('plan_awaiting'),
        },
      ),
    });
    setSharedApiClient(api);

    useAppStore.setState({
      workspaces: [ws],
      selectedWorkspaceId: 'ws_a2',
      diffPaneCollapsed: false,
      activeDiffScope: 'all_plan',
    });
    useChatStore.setState({
      channelsByWorkspace: { ws_a2: [chForeign, chEmpty, chBad, chAwaiting] },
      selectedChannelId: 'ch_empty',
      messagesByChannel: { ch_foreign: [], ch_empty: [], ch_bad: [], ch_awaiting: [] },
    });
    usePlanStore.setState({
      plansByWorkspace: { ws_a2: [foreignPlan, badPlan, awaitingPlan] },
      selectedPlanId: 'plan_foreign',
      planDiffsByKey: { plan_foreign: foreignDiff },
    });
    // Simulate dangling review with channelId === null
    useReviewStore.setState({
      open: true,
      planId: 'plan_foreign',
      workspaceId: 'ws_a2',
      channelId: null,
      diff: {
        workspaceId: 'ws_a2',
        workspaceKind: 'git',
        scope: 'all_plan',
        scopeLabel: '计划总计',
        totalAdditions: 1,
        totalDeletions: 0,
        files: [makeScopedFile('src/foreign-secret.ts', 'hk_foreign_0')],
        generatedAt: '2026-12-19T00:00:00.000Z',
        availableRoleCodes: [],
        activePlanId: 'plan_foreign',
        truncated: false,
      },
    });
    useWorkbenchStore.getState().openAllChangesTab('ch_empty');
    useWorkbenchStore.getState().setWorkbenchMaximized(true);

    const dom = await createDomCtx();
    try {
      await dom.render(createElement(RightWorkbench));
      await flushMicrotasks(12);
      assert.equal(
        dom.container.textContent?.includes('src/foreign-secret.ts'),
        false,
        'Plan-less ch_empty must never render foreign plan diff via reviewChannelId===null or legacyPlanId',
      );

      // Switch to ch_bad whose /diff returns {}
      await act(async () => {
        useChatStore.setState({ selectedChannelId: 'ch_bad' });
        useWorkbenchStore.getState().openAllChangesTab('ch_bad');
        await flushMicrotasks(12);
      });
      assert.equal(
        dom.container.textContent?.includes('src/foreign-secret.ts'),
        false,
        'Channel with {} diff payload must never fall back to legacyPlanId/selectedPlanId diff',
      );

      // Switch to ch_awaiting (awaiting_approval) -> must NOT have writable hunk accept/reject buttons
      await act(async () => {
        useChatStore.setState({ selectedChannelId: 'ch_awaiting' });
        useWorkbenchStore.getState().openAllChangesTab('ch_awaiting');
        await flushMicrotasks(12);
      });
      const hunkWriteBtns = dom.container.querySelectorAll('.review-hunk-actions button');
      assert.equal(hunkWriteBtns.length, 0, 'awaiting_approval plan must be read-only (no hunk decision buttons)');
    } finally {
      await dom.cleanup();
    }
  });

  it('A3 (M03-001, M06-001): cross-workspace openReview remains maximized and open in App', async () => {
    resetAllStores();
    const wsA = makeWs('ws_a', 'Workspace A');
    const wsB = makeWs('ws_b', 'Workspace B');
    const chA = makePlannerChannel('ch_a', 'ws_a', null);
    const chB = makePlannerChannel('ch_b', 'ws_b', 'plan_b');
    const planB = makePlan('plan_b', 'ws_b', 'ch_b', 'ready_to_merge');

    const api = new ApiClient({
      baseUrl: 'http://127.0.0.1:4123',
      getToken: () => 'tok_a3',
      fetchImpl: makeCommonFetch(
        [wsA, wsB],
        { ws_a: [chA], ws_b: [chB] },
        { ws_a: [], ws_b: [planB] },
        { plan_b: { plan: planB, subtasks: [], runs: [], integrationWorktree: null, subtaskWorktrees: [] } },
        { plan_b: makeThreeFileBenchDiff('plan_b') },
      ),
    });
    setSharedApiClient(api);

    const dom = await createDomCtx(1440, 900);
    try {
      await dom.render(createElement(App));
      await act(async () => {
        await flushMicrotasks(16);
        await useChatStore.getState().selectChannel('ch_a');
        await flushMicrotasks(8);
      });
      assert.equal(useChatStore.getState().selectedChannelId, 'ch_a');

      await act(async () => {
        await useReviewStore.getState().openReview('plan_b', 'ws_b', 'ch_b', { maximize: true });
        await flushMicrotasks(16);
      });

      assert.equal(useChatStore.getState().selectedChannelId, 'ch_b');
      assert.equal(useWorkbenchStore.getState().workbenchMaximized, true, 'Cross-workspace openReview must stay maximized');
      assert.equal(useReviewStore.getState().open, true, 'Cross-workspace openReview must remain open');
    } finally {
      await dom.cleanup();
    }
  });

  it('A3 (M11-007): full-width review isolates hidden #center-pane from focus tree (inert / aria-hidden)', async () => {
    resetAllStores();
    const ws = makeWs('ws_focus');
    const ch = makePlannerChannel('ch_focus', 'ws_focus', 'plan_focus');
    const plan = makePlan('plan_focus', 'ws_focus', 'ch_focus', 'ready_to_merge');

    const api = new ApiClient({
      baseUrl: 'http://127.0.0.1:4123',
      getToken: () => 'tok_focus',
      fetchImpl: makeCommonFetch(
        [ws],
        { ws_focus: [ch] },
        { ws_focus: [plan] },
        { plan_focus: { plan, subtasks: [], runs: [], integrationWorktree: null, subtaskWorktrees: [] } },
        { plan_focus: makeThreeFileBenchDiff('plan_focus') },
      ),
    });
    setSharedApiClient(api);

    const dom = await createDomCtx(1440, 900);
    try {
      await dom.render(createElement(App));
      await act(async () => {
        await flushMicrotasks(16);
        await useReviewStore.getState().openReview('plan_focus', 'ws_focus', 'ch_focus', { maximize: true });
        await flushMicrotasks(12);
      });

      const centerPane = dom.container.querySelector('#center-pane');
      assert.ok(centerPane, '#center-pane should exist in DOM to preserve draft/scroll');
      const isolated =
        centerPane.hasAttribute('inert') || centerPane.getAttribute('aria-hidden') === 'true';
      assert.equal(isolated, true, '#center-pane must be inert or aria-hidden during full-width review');
    } finally {
      await dom.cleanup();
    }
  });

  it('A3 (M13-004, M14-002): group room always renders 5 fixed tabs and single artifacts source', async () => {
    resetAllStores();
    const ws = makeWs('ws_room');
    const chRoom = makeGroupChannel('ch_room', 'ws_room');
    const card: RequirementCard = {
      id: 'card_1',
      workspaceId: 'ws_room',
      sourceGroupRoomId: 'ch_room',
      targetPlannerChannelId: null,
      sourceMessageIds: [1],
      title: '解析归一化',
      backgroundGoal: '统一 CRLF 处理',
      agreedDecisions: [],
      excludedScope: [],
      unresolved: [],
      relatedCodePaths: ['src/engine/parser.ts'],
      status: 'confirmed',
      createdAt: '2026-12-19T00:00:00.000Z',
      updatedAt: '2026-12-19T00:00:00.000Z',
    };

    const api = new ApiClient({
      baseUrl: 'http://127.0.0.1:4123',
      getToken: () => 'tok_room',
      fetchImpl: makeCommonFetch([ws], { ws_room: [chRoom] }, { ws_room: [] }, {}, {}),
    });
    setSharedApiClient(api);
    useAppStore.setState({ workspaces: [ws], selectedWorkspaceId: 'ws_room', diffPaneCollapsed: false });
    useChatStore.setState({ channelsByWorkspace: { ws_room: [chRoom] }, selectedChannelId: 'ch_room' });
    useRoomCardsStore.setState({ cardsByChannelId: { ch_room: [card] } });

    const dom = await createDomCtx();
    try {
      await dom.render(createElement(RightWorkbench));
      const tabLabels = Array.from(dom.container.querySelectorAll('.v6-ev-tabs [role="tab"]')).map(
        (el) => el.textContent?.trim(),
      );
      assert.deepEqual(tabLabels, ['计划', '变更', '文件', '终端', '产物']);
      // Must NOT render redundant duplicate card panels in artifacts tab
      const cardTitles = dom.container.querySelectorAll('.v6-artifact-title, .room-card__title');
      assert.equal(cardTitles.length, 1, 'Room artifacts tab must render a single card source without duplication');
    } finally {
      await dom.cleanup();
    }
  });

  it('A3 (M11-008, M13-001): compact sidebar 变更 structurally omits hunk write buttons, comment inputs, and merge footer', async () => {
    resetAllStores();
    const ws = makeWs('ws_compact');
    const ch = makePlannerChannel('ch_compact', 'ws_compact', 'plan_compact');
    const plan = makePlan('plan_compact', 'ws_compact', 'ch_compact', 'ready_to_merge');

    const api = new ApiClient({
      baseUrl: 'http://127.0.0.1:4123',
      getToken: () => 'tok_compact',
      fetchImpl: makeCommonFetch(
        [ws],
        { ws_compact: [ch] },
        { ws_compact: [plan] },
        { plan_compact: { plan, subtasks: [], runs: [], integrationWorktree: null, subtaskWorktrees: [] } },
        { plan_compact: makeThreeFileBenchDiff('plan_compact') },
      ),
    });
    setSharedApiClient(api);
    useAppStore.setState({
      workspaces: [ws],
      selectedWorkspaceId: 'ws_compact',
      diffPaneCollapsed: false,
      activeDiffScope: 'all_plan',
    });
    useChatStore.setState({
      channelsByWorkspace: { ws_compact: [ch] },
      selectedChannelId: 'ch_compact',
    });
    usePlanStore.setState({
      plansByWorkspace: { ws_compact: [plan] },
      selectedPlanId: 'plan_compact',
    });
    useWorkbenchStore.getState().openAllChangesTab('ch_compact');
    useWorkbenchStore.getState().setWorkbenchMaximized(false);

    const dom = await createDomCtx();
    try {
      await dom.render(createElement(RightWorkbench));
      await flushMicrotasks(12);
      assert.equal(dom.container.querySelectorAll('.review-hunk-actions').length, 0, 'Compact sidebar must not mount hunk decision buttons in DOM');
      assert.equal(dom.container.querySelector('#btn-review-accept-all'), null, 'Compact sidebar must not mount bulk accept button in DOM');
      assert.equal(dom.container.querySelectorAll('.review-comment-input').length, 0, 'Compact sidebar must not mount comment inputs in DOM');
      assert.equal(dom.container.querySelectorAll('.wb-plan-review-foot').length, 0, 'Compact sidebar must not mount merge/drop footer in DOM');
    } finally {
      await dom.cleanup();
    }
  });

  it('A3 (M13-002): D3-A responsive widths in full main.tsx cascade & >=1660px async ready_to_merge auto-expand', async () => {
    const css = loadFullMainCss();
    const rules = parseRootRules(css);

    for (const width of [1024, 1100, 1280, 1319]) {
      assert.equal(resolveCascadeVar(rules, '--sidebar-w', 'light', width), '232px', `width ${width} --sidebar-w`);
      assert.equal(resolveCascadeVar(rules, '--diffpane-w', 'light', width), '390px', `width ${width} --diffpane-w`);
    }
    for (const width of [1320, 1440]) {
      assert.equal(resolveCascadeVar(rules, '--sidebar-w', 'light', width), '260px', `width ${width} --sidebar-w`);
      assert.equal(resolveCascadeVar(rules, '--diffpane-w', 'light', width), '460px', `width ${width} --diffpane-w`);
    }

    // >=1660px async ready_to_merge auto-expand
    resetAllStores();
    const ws = makeWs('ws_wide');
    const ch = makePlannerChannel('ch_wide', 'ws_wide', 'plan_wide');
    const plan = makePlan('plan_wide', 'ws_wide', 'ch_wide', 'ready_to_merge');

    let releasePlans!: () => void;
    const plansGate = new Promise<void>((r) => {
      releasePlans = r;
    });

    const api = new ApiClient({
      baseUrl: 'http://127.0.0.1:4123',
      getToken: () => 'tok_wide',
      fetchImpl: makeCommonFetch(
        [ws],
        { ws_wide: [ch] },
        { ws_wide: [plan] },
        { plan_wide: { plan, subtasks: [], runs: [], integrationWorktree: null, subtaskWorktrees: [] } },
        { plan_wide: makeThreeFileBenchDiff('plan_wide') },
        async (url) => {
          if (url.endsWith('/api/workspaces/ws_wide/plans')) {
            await plansGate;
            return makeJsonResponse(200, { plans: [plan] });
          }
          return null;
        },
      ),
    });
    setSharedApiClient(api);

    const dom = await createDomCtx(1700, 960);
    try {
      await dom.render(createElement(App));
      await act(async () => {
        await flushMicrotasks(10);
      });
      // Now plans resolve asynchronously AFTER initial channel switch already ran
      releasePlans();
      await act(async () => {
        await flushMicrotasks(16);
      });
      assert.equal(
        useAppStore.getState().diffPaneCollapsed,
        false,
        '>=1660px ready_to_merge plan resolved asynchronously must expand diffPaneCollapsed to false',
      );
    } finally {
      await dom.cleanup();
    }
  });

  it('A4 (M11-002): A->B->A same hunkKey race & acceptAllPending mid-loop plan switch isolation', async () => {
    resetAllStores();
    const planA = makePlan('plan_a', 'ws_r', 'ch_a', 'ready_to_merge');
    const planB = makePlan('plan_b', 'ws_r', 'ch_b', 'ready_to_merge');
    const diffA = makeThreeFileBenchDiff('plan_a');
    const diffB = makeThreeFileBenchDiff('plan_b');
    // Force shared hunkKey by making unifiedDiff identical
    const sharedDiffB: PlanDiffResponse = { ...diffB, planId: 'plan_b', unifiedDiff: diffA.unifiedDiff, files: diffA.files };

    let resolveReq1!: () => void;
    let resolveReq2!: () => void;
    const req1Gate = new Promise<void>((r) => {
      resolveReq1 = r;
    });
    const req2Gate = new Promise<void>((r) => {
      resolveReq2 = r;
    });
    const decisionPosts: Array<{ planId: string; hunkKey: string }> = [];

    const api = new ApiClient({
      baseUrl: 'http://127.0.0.1:4123',
      getToken: () => 'tok_a4',
      fetchImpl: makeCommonFetch(
        [makeWs('ws_r')],
        { ws_r: [makePlannerChannel('ch_a', 'ws_r', 'plan_a'), makePlannerChannel('ch_b', 'ws_r', 'plan_b')] },
        { ws_r: [planA, planB] },
        {
          plan_a: { plan: planA, subtasks: [], runs: [], integrationWorktree: null, subtaskWorktrees: [] },
          plan_b: { plan: planB, subtasks: [], runs: [], integrationWorktree: null, subtaskWorktrees: [] },
        },
        { plan_a: diffA, plan_b: sharedDiffB },
        async (url, init) => {
          const m = /\/api\/plans\/([^/]+)\/hunks\/([^/]+)\/decision/.exec(url);
          if (m && init?.method === 'POST') {
            const pId = m[1]!;
            const hk = decodeURIComponent(m[2]!);
            decisionPosts.push({ planId: pId, hunkKey: hk });
            const postIdx = decisionPosts.length;
            if (postIdx === 1) await req1Gate;
            else if (postIdx === 2) await req2Gate;
            return makeJsonResponse(200, {
              decisions: [{ hunkKey: hk, decision: 'accepted', updatedAt: '2026-12-19T00:00:00.000Z' }],
            });
          }
          return null;
        },
      ),
    });
    setSharedApiClient(api);

    await useReviewStore.getState().prepare('plan_a', 'ws_r', 'ch_a');
    const sharedHunkKey = useReviewStore.getState().diff!.files[0]!.hunks[0]!.hunkKey;

    // 1. Start write req1 on plan_a
    const p1 = useReviewStore.getState().setHunkDecision(sharedHunkKey, 'accepted');
    // 2. Switch A -> B -> A while req1 is still in flight
    await useReviewStore.getState().prepare('plan_b', 'ws_r', 'ch_b');
    await useReviewStore.getState().prepare('plan_a', 'ws_r', 'ch_a');
    // 3. Start write req2 on new plan_a generation
    const p2 = useReviewStore.getState().setHunkDecision(sharedHunkKey, 'rejected');
    // Resolve stale req1 first
    resolveReq1();
    await p1;

    assert.equal(
      useReviewStore.getState().pendingHunkKeys[sharedHunkKey],
      true,
      'Stale req1 finally must NOT clear req2 pendingHunkKeys for the same hunkKey after A->B->A',
    );
    resolveReq2();
    await p2;

    // 4. acceptAllPending mid-loop switch to plan_b must stop submitting remaining hunks
    decisionPosts.length = 0;
    let releaseBulkFirst!: () => void;
    const bulkGate = new Promise<void>((r) => {
      releaseBulkFirst = r;
    });
    const apiBulk = new ApiClient({
      baseUrl: 'http://127.0.0.1:4123',
      getToken: () => 'tok_a4b',
      fetchImpl: makeCommonFetch(
        [makeWs('ws_r')],
        { ws_r: [makePlannerChannel('ch_a', 'ws_r', 'plan_a'), makePlannerChannel('ch_b', 'ws_r', 'plan_b')] },
        { ws_r: [planA, planB] },
        {
          plan_a: { plan: planA, subtasks: [], runs: [], integrationWorktree: null, subtaskWorktrees: [] },
          plan_b: { plan: planB, subtasks: [], runs: [], integrationWorktree: null, subtaskWorktrees: [] },
        },
        { plan_a: diffA, plan_b: sharedDiffB },
        async (url, init) => {
          const m = /\/api\/plans\/([^/]+)\/hunks\/([^/]+)\/decision/.exec(url);
          if (m && init?.method === 'POST') {
            decisionPosts.push({ planId: m[1]!, hunkKey: decodeURIComponent(m[2]!) });
            if (decisionPosts.length === 1) await bulkGate;
            return makeJsonResponse(200, { decisions: [] });
          }
          return null;
        },
      ),
    });
    setSharedApiClient(apiBulk);
    useReviewStore.getState().reset();
    await useReviewStore.getState().prepare('plan_a', 'ws_r', 'ch_a');
    const bulkPromise = useReviewStore.getState().acceptAllPending();
    await flushMicrotasks(2);
    await useReviewStore.getState().prepare('plan_b', 'ws_r', 'ch_b');
    releaseBulkFirst();
    await bulkPromise;

    assert.equal(
      decisionPosts.filter((d) => d.planId === 'plan_b').length,
      0,
      'Switching to plan_b mid-acceptAllPending must not write remaining hunks to plan_b',
    );
    assert.equal(decisionPosts.length, 1, 'Mid-loop plan switch must abort remaining bulk iterations');
  });

  it('A5 (M12-001, M12-002): verifySummaryLabel/countVerifyFailures, MergeReceiptDialog conflictBad disable, and in-flight confirmMerge block', async () => {
    // M12-001: verifyCommand mixed cases
    const mkSub = (id: string, verifyCommand: string | null, optional = false, status: Subtask['status'] = 'failed') => ({
      id,
      status,
      verifyCommand,
      optional,
    });
    const mkRun = (
      subtaskId: string,
      attemptNumber: number,
      verifyExitCode: number | null,
      status: SubtaskRun['status'] = 'failed',
      startedAt = '2026-12-19T00:00:00.000Z',
    ) => ({
      subtaskId,
      attemptNumber,
      verifyExitCode,
      status,
      startedAt,
    });

    assert.equal(
      verifySummaryLabel([mkSub('s1', null, false, 'merged')], [mkRun('s1', 1, null, 'completed')]),
      '无验证命令',
    );
    assert.equal(
      verifySummaryLabel([mkSub('s1', 'pnpm test', false, 'pending')], []),
      '尚未运行验证命令',
    );
    // Optional failure must count!
    assert.equal(
      countVerifyFailures([mkSub('s_opt', 'pnpm test', true, 'failed')], [mkRun('s_opt', 1, 1, 'failed')]),
      1,
    );
    // Execution failure (status='failed' with verifyExitCode=null) must count!
    assert.equal(
      countVerifyFailures([mkSub('s_exec', 'pnpm test', false, 'failed')], [mkRun('s_exec', 1, null, 'failed')]),
      1,
    );
    // attemptNumber ASC ordering when startedAt ties
    assert.equal(
      countVerifyFailures(
        [mkSub('s_retry', 'pnpm test', false, 'failed')],
        [
          mkRun('s_retry', 2, 0, 'completed', '2026-12-19T00:00:00.000Z'),
          mkRun('s_retry', 1, 1, 'failed', '2026-12-19T00:00:00.000Z'),
        ],
      ),
      0,
    );

    // M12-002: MergeReceiptDialog #btn-merge-confirm disabled when conflictBad or gate fails
    const dom = await createDomCtx();
    try {
      await dom.render(
        createElement(MergeReceiptDialog, {
          open: true,
          applying: false,
          targetBranch: 'main',
          integrationBranch: 'integration/p1',
          subtaskCount: 1,
          totals: { add: 2, del: 1, accepted: 1, rejected: 0, pending: 0, all: 1 },
          conflictFiles: ['src/engine/parser.ts'],
          conflictCheckSupported: true,
          readinessKnown: true,
          verifyFailedCount: 0,
          forceMerge: false,
          bulkAccepted: false,
          onClose: () => {},
          onConfirm: () => {},
        }),
      );
      const confirmBtn = dom.container.querySelector('#btn-merge-confirm') as HTMLButtonElement;
      assert.ok(confirmBtn);
      assert.equal(confirmBtn.disabled, true, '#btn-merge-confirm must be disabled when conflictFiles is non-empty');

      await dom.render(
        createElement(MergeReceiptDialog, {
          open: true,
          applying: false,
          targetBranch: 'main',
          integrationBranch: 'integration/p1',
          subtaskCount: 1,
          totals: { add: 2, del: 1, accepted: 1, rejected: 0, pending: 0, all: 1 },
          conflictFiles: [],
          conflictCheckSupported: true,
          readinessKnown: false,
          verifyFailedCount: 0,
          forceMerge: false,
          bulkAccepted: false,
          onClose: () => {},
          onConfirm: () => {},
        }),
      );
      assert.equal(
        (dom.container.querySelector('#btn-merge-confirm') as HTMLButtonElement).disabled,
        true,
        '#btn-merge-confirm must be disabled when readinessKnown is false',
      );
    } finally {
      await dom.cleanup();
    }

    // M12-002: confirmMerge blocks when hunk writes are in flight
    resetAllStores();
    let mergePosts = 0;
    const api = new ApiClient({
      baseUrl: 'http://127.0.0.1:4123',
      getToken: () => 'tok_a5',
      fetchImpl: makeCommonFetch([], {}, {}, {}, {}, async (url, init) => {
        if (url.includes('/merge') && init?.method === 'POST') {
          mergePosts += 1;
          return makeJsonResponse(200, { mergedCommit: 'abc1234', skippedHunkCount: 0, retainedIntegrationWorktreePath: null });
        }
        return null;
      }),
    });
    setSharedApiClient(api);
    useReviewStore.setState({
      open: true,
      planId: 'plan_inflight',
      workspaceId: 'ws_1',
      channelId: 'ch_1',
      pendingHunkKeys: { hk_1: true },
    });
    await assert.rejects(() => useReviewStore.getState().confirmMerge());
    assert.equal(mergePosts, 0, 'confirmMerge must fire 0 merge requests when hunk writes are in flight');
  });

  it('A6 (M09-002): markPlanWorktreeCleaned preserves PlanDeliveryCard snapshot facts; pre-approval cancel is honest', async () => {
    resetAllStores();
    const planMerged = makePlan('plan_m', 'ws_a6', 'ch_a6', 'merged', {
      integrationBranch: 'integration/plan_m',
      mergedAt: '2026-12-19T00:10:00.000Z',
    });
    const planCancelledBeforeApproval = makePlan('plan_c', 'ws_a6', 'ch_a6', 'cancelled', {
      approvedAt: null,
      integrationBranch: null,
      integrationWorktreePath: null,
    });

    usePlanStore.setState({
      plansByWorkspace: { ws_a6: [planMerged, planCancelledBeforeApproval] },
      planDetailsById: {
        plan_m: { plan: planMerged, subtasks: [], runs: [], integrationWorktree: null, subtaskWorktrees: [] },
        plan_c: { plan: planCancelledBeforeApproval, subtasks: [], runs: [], integrationWorktree: null, subtaskWorktrees: [] },
      },
    });
    useReviewStore.setState({
      planId: 'plan_m',
      lastMergeResult: { skippedHunkCount: 0, mergedCommit: 'deadbeef1234', retainedIntegrationWorktreePath: null },
    });

    // Simulate WS worktree.cleaned event
    dispatchDomainEvent({
      seq_id: 1,
      event_type: 'worktree.cleaned',
      workspace_id: 'ws_a6',
      channel_id: 'ch_a6',
      run_id: null,
      created_at: '2026-12-19T00:11:00.000Z',
      payload: { planId: 'plan_m', subtaskId: null },
    });

    const dom = await createDomCtx();
    try {
      const updatedMergedDetail = usePlanStore.getState().planDetailsById['plan_m']!;
      await dom.render(
        createElement(PlanDeliveryCard, {
          plan: updatedMergedDetail.plan,
          detail: updatedMergedDetail,
          workspaceId: 'ws_a6',
          channelId: 'ch_a6',
          onOpenReview: () => {},
          onOpenSubtaskDrawer: () => {},
        }),
      );
      assert.match(
        dom.container.textContent ?? '',
        /integration\/plan_m/,
        'After worktree.cleaned, PlanDeliveryCard must preserve real integrationBranch instead of falling back to generic "integration"',
      );

      const cancelledDetail = usePlanStore.getState().planDetailsById['plan_c']!;
      await dom.render(
        createElement(PlanDeliveryCard, {
          plan: planCancelledBeforeApproval,
          detail: cancelledDetail,
          workspaceId: 'ws_a6',
          channelId: 'ch_a6',
          onOpenReview: () => {},
          onOpenSubtaskDrawer: () => {},
        }),
      );
      assert.equal(
        dom.container.textContent?.includes('改动已丢弃'),
        false,
        'Plan cancelled before approval (no worktree created) must not claim 改动已丢弃',
      );
    } finally {
      await dom.cleanup();
    }
  });

  it('A7 (M12-003): standalone worktree merge/discard requires confirmation dialog before firing API', async () => {
    resetAllStores();
    const ws = makeWs('ws_wt');
    const ch = makePlannerChannel('ch_wt', 'ws_wt', null, 'worktree');
    let applyCount = 0;
    let discardCount = 0;

    const wtDiff: ScopedDiffResponse = {
      workspaceId: 'ws_wt',
      workspaceKind: 'git',
      scope: 'working_tree',
      scopeLabel: '工作区未提交更改',
      totalAdditions: 1,
      totalDeletions: 0,
      files: [makeScopedFile('src/wt.ts', 'hk_wt_0')],
      generatedAt: '2026-12-19T00:00:00.000Z',
      availableRoleCodes: [],
      activePlanId: null,
      truncated: false,
    };

    const api = new ApiClient({
      baseUrl: 'http://127.0.0.1:4123',
      getToken: () => 'tok_a7',
      fetchImpl: makeCommonFetch([ws], { ws_wt: [ch] }, { ws_wt: [] }, {}, {}, async (url, init) => {
        if (url.includes('/api/workspaces/ws_wt/diff')) return makeJsonResponse(200, wtDiff);
        if (url.endsWith('/api/workspaces/ws_wt/apply') && init?.method === 'POST') {
          applyCount += 1;
          return makeJsonResponse(200, { mergedCommit: 'abc1234', targetBranch: 'main' });
        }
        if (url.includes('/discard') && init?.method === 'POST') {
          discardCount += 1;
          return makeJsonResponse(200, {});
        }
        return null;
      }),
    });
    setSharedApiClient(api);
    useAppStore.setState({ workspaces: [ws], selectedWorkspaceId: 'ws_wt', diffPaneCollapsed: false });
    useChatStore.setState({ channelsByWorkspace: { ws_wt: [ch] }, selectedChannelId: 'ch_wt' });
    useWorkbenchStore.getState().openAllChangesTab('ch_wt');
    useWorkbenchStore.getState().setWorkbenchMaximized(true);

    const dom = await createDomCtx();
    try {
      await dom.render(createElement(RightWorkbench));
      await flushMicrotasks(12);
      const mergeBtn = Array.from(dom.container.querySelectorAll('button')).find((b) =>
        b.textContent?.includes('合入主分支'),
      );
      assert.ok(mergeBtn);
      await dom.click(mergeBtn);
      assert.equal(applyCount, 0, 'First click on standalone worktree 合入主分支 must open confirmation dialog (0 API calls)');
      assert.ok(dom.container.querySelector('[role="dialog"]'), 'Confirmation dialog must appear before merge');

      const discardBtn = Array.from(dom.container.querySelectorAll('button')).find((b) =>
        b.textContent?.includes('丢弃变更'),
      );
      assert.ok(discardBtn);
      await dom.click(discardBtn);
      assert.equal(discardCount, 0, 'First click on standalone worktree 丢弃变更 must open confirmation dialog (0 API calls)');
    } finally {
      await dom.cleanup();
    }
  });

  it('A8 (M11-003, M11-006, M04-003): review-file / diff-file-block / diff-split-cell do not clip comments, flex height, or focus rings', () => {
    const cssFiles = readCssFiles();
    const reviewCss = cssFiles.find((f) => f.name === 'review.css')!.text;
    const workbenchCss = cssFiles.find((f) => f.name === 'workbench.css')!.text;

    const reviewFileRule = /\.review-file\s*\{([^}]*)\}/.exec(reviewCss)?.[1] ?? '';
    assert.equal(/overflow\s*:\s*hidden\b/.test(reviewFileRule), false, '.review-file must not clip comments with overflow: hidden');

    const diffFileBlockRule = /\.diff-file-block\s*\{([^}]*)\}/.exec(workbenchCss)?.[1] ?? '';
    assert.match(diffFileBlockRule, /flex-shrink\s*:\s*0\b/, '.diff-file-block must set flex-shrink: 0');

    const splitCellRule = /\.diff-split-cell\s*\{([^}]*)\}/.exec(workbenchCss)?.[1] ?? '';
    assert.equal(/overflow\s*:\s*hidden\b/.test(splitCellRule), false, '.diff-split-cell must not clip focus rings with overflow: hidden');
  });

  it('A9 (M04-002): .quick-open-popover does not statically pin left: 0 on right-anchored container', () => {
    const workbenchCss = readCssFiles().find((f) => f.name === 'workbench.css')!.text;
    const popoverRule = /\.quick-open-popover\s*\{([^}]*)\}/.exec(workbenchCss)?.[1] ?? '';
    assert.equal(/\bleft\s*:\s*0\s*;/.test(popoverRule), false, '.quick-open-popover must not statically pin left: 0 on right-edge anchor');
  });

  it('A10 (M10-001): UnifiedComposer blocks plain-text steer when pendingImages exist, preserves previews & draft', async () => {
    const dom = await createDomCtx();
    let steerCalls = 0;
    let queueCalls = 0;
    const channel = makePlannerChannel('ch_comp', 'ws_comp', null);
    let draft = '请看这张截图';

    try {
      const renderComposer = () =>
        createElement(UnifiedComposer, {
          channel,
          activeRole: mpAgent,
          rosterAgents: [mpAgent],
          members: [],
          skills: [],
          driversModels: null,
          draft,
          hasActiveRun: true,
          submitting: false,
          composerError: null,
          composerRef: { current: null },
          onChangeDraft: (v) => {
            draft = v;
          },
          onUpdateChannel: async () => {},
          onOpenSettings: () => {},
          onSendMessage: async () => ({ ok: true }),
          onQueue: async () => {
            queueCalls += 1;
            return { ok: true };
          },
          onSteer: async () => {
            steerCalls += 1;
            return { ok: true };
          },
          onAbort: async () => true,
        });

      await dom.render(renderComposer());
      const fileInput = dom.container.querySelector('input[type="file"]') as HTMLInputElement;
      assert.ok(fileInput);
      const imgFile = new dom.window.File(['pngdata'], 'shot.png', { type: 'image/png' });
      Object.defineProperty(fileInput, 'files', { value: [imgFile], configurable: true });
      await act(async () => {
        fileInput.dispatchEvent(new dom.window.Event('change', { bubbles: true }) as unknown as Event);
        await flushMicrotasks(6);
      });
      assert.ok(dom.container.querySelector('.composer-attachment-item'), 'Pending image preview must render');

      const textarea = dom.container.querySelector('textarea') as HTMLTextAreaElement;
      await dom.key(textarea, 'Enter', { ctrlKey: true });

      assert.equal(steerCalls, 0, 'Mod+Enter with pendingImages must NOT call plain-text onSteer');
      assert.ok(dom.container.querySelector('.composer-attachment-item'), 'Blocked steer must preserve image preview');
      assert.equal(draft, '请看这张截图', 'Blocked steer must preserve draft');
      assert.equal(queueCalls, 0);
    } finally {
      await dom.cleanup();
    }
  });

  it('A11 (M06-002): AwayLandingBanner copy when brief===null & attentionCount>0', async () => {
    resetAllStores();
    useInboxStore.setState({
      awayBannerOpen: true,
      brief: null,
      model: {
        ...useInboxStore.getState().model,
        attentionCount: 2,
      },
    });

    const dom = await createDomCtx();
    try {
      await dom.render(createElement(AwayLandingBanner));
      const banner = dom.container.querySelector('#away-landing-banner');
      assert.ok(banner);
      assert.equal(
        banner.textContent?.includes('你离开期间有新待办'),
        false,
        'AwayLandingBanner must NOT claim "你离开期间有新待办" when brief === null',
      );
    } finally {
      await dom.cleanup();
    }
  });

  it('A11 (M09-001): deterministic permission card lifecycle by requestId + channelId', async () => {
    // M09-001: deterministic permission card lifecycle by requestId + channelId
    resetAllStores();
    const wsA = makeWs('ws_p1');
    const wsB = makeWs('ws_p2');
    const ch1 = makePlannerChannel('ch_p1', 'ws_p1', null);
    const ch2 = makePlannerChannel('ch_p2', 'ws_p1', null);
    const perm1: PermissionRequestRecord = {
      requestId: 'perm_ch_1',
      runId: 'run_1',
      sessionId: 'sess_1',
      workspaceId: 'ws_p1',
      channelId: 'ch_p1',
      agentId: 'ag_mp',
      toolName: 'bash',
      category: 'bash',
      description: '[scenario:M09-001] 执行单测',
      targetPaths: ['src/engine/parser.ts'],
      status: 'pending',
      decision: null,
      createdAt: '2026-12-19T00:00:00.000Z',
      resolvedAt: null,
    };
    const perm2: PermissionRequestRecord = { ...perm1, requestId: 'perm_ch_2', channelId: 'ch_p2', description: '其他会话权限' };
    const permCross: PermissionRequestRecord = { ...perm1, requestId: 'perm_cross_ws', workspaceId: 'ws_p2', channelId: 'ch_x' };

    const api = new ApiClient({
      baseUrl: 'http://127.0.0.1:4123',
      getToken: () => 'tok_perm',
      fetchImpl: makeCommonFetch([wsA, wsB], { ws_p1: [ch1, ch2], ws_p2: [] }, {}, {}, {}),
    });
    setSharedApiClient(api);
    useAppStore.setState({
      workspaces: [wsA, wsB],
      selectedWorkspaceId: 'ws_p1',
      rosterAgents: [mpAgent],
      pendingPermissions: [perm1, perm2, permCross],
    });
    useChatStore.setState({
      channelsByWorkspace: { ws_p1: [ch1, ch2] },
      selectedChannelId: 'ch_p1',
      messagesByChannel: { ch_p1: [], ch_p2: [] },
    });

    const dom2 = await createDomCtx();
    try {
      await dom2.render(createElement(CenterEditorialStream));
      const cards = Array.from(dom2.container.querySelectorAll('.perm-surface'));
      assert.deepEqual(
        cards.map((c) => c.getAttribute('data-request-id')),
        ['perm_ch_1'],
      );
      assert.match(cards[0]?.textContent ?? '', /\[scenario:M09-001\]/);
    } finally {
      await dom2.cleanup();
    }
  });

  it('A12 (M14-001): handoffRoomCard updates channelsByWorkspace, navigates when allowed, and pushes notification', async () => {
    resetAllStores();
    const ws = makeWs('ws_handoff');
    const chRoom = makeGroupChannel('ch_room_h', 'ws_handoff');
    const newPlanner = makePlannerChannel('ch_handed_off', 'ws_handoff', null);
    const card: RequirementCard = {
      id: 'card_h1',
      workspaceId: 'ws_handoff',
      sourceGroupRoomId: 'ch_room_h',
      targetPlannerChannelId: null,
      sourceMessageIds: [1],
      title: '转交测试',
      backgroundGoal: '创建干净规划频道',
      agreedDecisions: [],
      excludedScope: [],
      unresolved: [],
      relatedCodePaths: [],
      status: 'confirmed',
      createdAt: '2026-12-19T00:00:00.000Z',
      updatedAt: '2026-12-19T00:00:00.000Z',
    };
    const handedCard: RequirementCard = {
      ...card,
      status: 'handed_off',
      targetPlannerChannelId: 'ch_handed_off',
    };

    const api = new ApiClient({
      baseUrl: 'http://127.0.0.1:4123',
      getToken: () => 'tok_a12',
      fetchImpl: makeCommonFetch(
        [ws],
        { ws_handoff: [chRoom] },
        {},
        {},
        {},
        async (url, init) => {
          if (url.endsWith('/api/requirement-cards/card_h1/handoff') && init?.method === 'POST') {
            return makeJsonResponse(200, { card: handedCard, channel: newPlanner });
          }
          return null;
        },
      ),
    });
    setSharedApiClient(api);
    useAppStore.setState({ workspaces: [ws], selectedWorkspaceId: 'ws_handoff', rosterAgents: [mpAgent] });
    useChatStore.setState({
      channelsByWorkspace: { ws_handoff: [chRoom] },
      selectedChannelId: 'ch_room_h',
      messagesByChannel: { ch_room_h: [] },
    });
    useRoomCardsStore.setState({ cardsByChannelId: { ch_room_h: [card] } });

    const dom = await createDomCtx();
    try {
      await dom.render(createElement(CenterEditorialStream));
      const handoffBtn = dom.container.querySelector('#room-req-handoff');
      assert.ok(handoffBtn);
      await dom.click(handoffBtn);
      await flushMicrotasks(12);

      const channels = useChatStore.getState().channelsByWorkspace['ws_handoff'] ?? [];
      assert.ok(
        channels.some((c) => c.id === 'ch_handed_off'),
        'Handoff must insert returned channel into channelsByWorkspace',
      );
      assert.equal(
        useChatStore.getState().selectedChannelId,
        'ch_handed_off',
        'Handoff must navigate to returned channel when guard allows',
      );
      assert.ok(
        useAppStore.getState().notifications.length > 0,
        'Handoff must push feedback notification',
      );
    } finally {
      await dom.cleanup();
    }
  });

  it('A13 (M17-001): toggle-syslog from full-width review exits review and explicitly opens SystemLogDock', async () => {
    resetAllStores();
    const ws = makeWs('ws_sys');
    const ch = makePlannerChannel('ch_sys', 'ws_sys', 'plan_sys');
    const plan = makePlan('plan_sys', 'ws_sys', 'ch_sys', 'ready_to_merge');

    const api = new ApiClient({
      baseUrl: 'http://127.0.0.1:4123',
      getToken: () => 'tok_a13',
      fetchImpl: makeCommonFetch(
        [ws],
        { ws_sys: [ch] },
        { ws_sys: [plan] },
        { plan_sys: { plan, subtasks: [], runs: [], integrationWorktree: null, subtaskWorktrees: [] } },
        { plan_sys: makeThreeFileBenchDiff('plan_sys') },
      ),
    });
    setSharedApiClient(api);
    useAppStore.setState({ workspaces: [ws], selectedWorkspaceId: 'ws_sys', activeView: 'workspaces', diffPaneCollapsed: false });
    useChatStore.setState({ channelsByWorkspace: { ws_sys: [ch] }, selectedChannelId: 'ch_sys' });
    usePlanStore.setState({ plansByWorkspace: { ws_sys: [plan] }, selectedPlanId: 'plan_sys' });
    useReviewStore.setState({ open: true, planId: 'plan_sys', workspaceId: 'ws_sys', channelId: 'ch_sys' });
    useWorkbenchStore.getState().openAllChangesTab('ch_sys');
    useWorkbenchStore.getState().setWorkbenchMaximized(true);
    usePaletteStore.getState().openPalette();

    const dom = await createDomCtx();
    try {
      await dom.render(createElement(WorkspaceCommandPalette));
      const syslogItem = Array.from(dom.container.querySelectorAll('[role="option"], button')).find((el) =>
        el.textContent?.includes('系统日志'),
      );
      assert.ok(syslogItem, 'Palette should contain 系统日志 action');
      await dom.click(syslogItem);

      assert.equal(useWorkbenchStore.getState().workbenchMaximized, false, 'toggle-syslog must exit full-width review');
      assert.equal(useReviewStore.getState().open, false, 'toggle-syslog must close review state');
      assert.equal(useSystemLogStore.getState().dockOpen, true, 'toggle-syslog must open SystemLogDock');

      // Repeating toggle-syslog via palette must keep dockOpen === true (not toggle off)
      await act(async () => {
        usePaletteStore.getState().openPalette();
        await flushMicrotasks(4);
      });
      const syslogItem2 = Array.from(dom.container.querySelectorAll('[role="option"], button')).find((el) =>
        el.textContent?.includes('系统日志'),
      );
      assert.ok(syslogItem2);
      await dom.click(syslogItem2);
      assert.equal(useSystemLogStore.getState().dockOpen, true, 'Repeating palette 系统日志 must keep dockOpen=true');
    } finally {
      await dom.cleanup();
    }
  });
});
