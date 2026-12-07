import assert from 'node:assert/strict';
import { existsSync, readFileSync } from 'node:fs';
import { dirname, resolve } from 'node:path';
import { afterEach, describe, it } from 'node:test';
import { fileURLToPath } from 'node:url';
import type {
  Channel,
  ContextBriefingPayload,
  ForkNativeSessionResponse,
  GetNativeSessionTranscriptResponse,
  HandoffNativeSessionResponse,
  ListNativeSessionsResponse,
  NativeAgentSource,
  NativeSessionEndReason,
  NativeSessionScanRootsConfig,
  NativeSessionSummary,
  ReindexNativeSessionsResponse,
  RosterAgent,
  ScenarioProfile,
  Workspace,
} from '@agent-delegate/shared';
import { NATIVE_AGENT_SOURCES } from '@agent-delegate/shared';
import { Window } from 'happy-dom';
import { act, createElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { SessionsView } from './client/components/views/SessionsView.js';
import { ApiClient } from './client/lib/api-client.js';
import { getSharedWsClient, setSharedApiClient, useAppStore } from './client/stores/app-store.js';
import { useChatStore } from './client/stores/chat-store.js';
import { useNativeSessionStore } from './client/stores/native-session-store.js';
import { usePlanStore } from './client/stores/plan-store.js';

const testDir = dirname(fileURLToPath(import.meta.url));
const clientDir = existsSync(resolve(testDir, '../src/client'))
  ? resolve(testDir, '../src/client')
  : resolve(testDir, 'client');

function makeJsonResponse(status: number, body: unknown): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { 'Content-Type': 'application/json' },
  });
}

async function flushMicrotasks(ticks = 6): Promise<void> {
  for (let i = 0; i < ticks; i += 1) {
    await new Promise<void>((resolveTimer) => {
      setTimeout(resolveTimer, 0);
    });
  }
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

interface DomContext {
  readonly window: Window;
  readonly container: HTMLElement;
  render(el: ReturnType<typeof createElement>): Promise<void>;
  setInputValue(
    el: HTMLInputElement | HTMLTextAreaElement,
    value: string,
    cursorPos?: number,
  ): Promise<void>;
  setSelectValue(el: HTMLSelectElement, value: string): Promise<void>;
  click(el: Element): Promise<void>;
  submitForm(form: HTMLFormElement): Promise<void>;
  cleanup(): Promise<void>;
}

async function createDomContext(): Promise<DomContext> {
  const win = new Window({
    url: 'http://127.0.0.1:4123/',
    width: 1440,
    height: 900,
  });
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

  const prevDescriptors = new Map<string, PropertyDescriptor | undefined>();
  for (const key of keys) {
    prevDescriptors.set(key, Object.getOwnPropertyDescriptor(globalThis, key));
  }

  const nextValues: Record<(typeof keys)[number], unknown> = {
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
    requestAnimationFrame: (cb: (time: number) => void) =>
      globalThis.setTimeout(() => cb(Date.now()), 0),
    cancelAnimationFrame: (id: ReturnType<typeof setTimeout>) => {
      globalThis.clearTimeout(id);
    },
    WebSocket: StubWebSocket,
    IS_REACT_ACT_ENVIRONMENT: true,
  };

  for (const key of keys) {
    Object.defineProperty(globalThis, key, {
      value: nextValues[key],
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
    async render(element) {
      await act(async () => {
        root.render(element);
        await flushMicrotasks();
      });
    },
    async setInputValue(el, value, cursorPos) {
      const proto =
        el instanceof win.HTMLTextAreaElement
          ? win.HTMLTextAreaElement.prototype
          : win.HTMLInputElement.prototype;
      const descriptor = Object.getOwnPropertyDescriptor(proto, 'value');
      const pos = cursorPos ?? value.length;
      await act(async () => {
        if (descriptor?.set !== undefined) {
          descriptor.set.call(el, value);
        } else {
          el.value = value;
        }
        el.selectionStart = pos;
        el.selectionEnd = pos;
        el.dispatchEvent(new globalThis.Event('input', { bubbles: true }));
        el.dispatchEvent(new globalThis.Event('change', { bubbles: true }));
      });
      await flushMicrotasks();
    },
    async setSelectValue(el, value) {
      const descriptor = Object.getOwnPropertyDescriptor(win.HTMLSelectElement.prototype, 'value');
      await act(async () => {
        if (descriptor?.set !== undefined) {
          descriptor.set.call(el, value);
        } else {
          el.value = value;
        }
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
    async submitForm(form) {
      await act(async () => {
        form.dispatchEvent(new globalThis.Event('submit', { bubbles: true, cancelable: true }));
        await flushMicrotasks();
      });
    },
    async cleanup() {
      await act(async () => {
        root.unmount();
      });
      await win.close();
      for (const key of keys) {
        const prev = prevDescriptors.get(key);
        if (prev !== undefined) {
          Object.defineProperty(globalThis, key, prev);
        } else {
          Reflect.deleteProperty(globalThis, key);
        }
      }
    },
  };
}

function resetAllStores(): void {
  getSharedWsClient().dispose();
  setSharedApiClient(null);
  useAppStore.getState().reset();
  useChatStore.getState().reset();
  usePlanStore.getState().reset();
  useNativeSessionStore.getState().reset();
}

const gitWorkspace: Workspace = {
  id: 'ws_git',
  name: 'Main Repo',
  kind: 'git',
  repoPath: 'D:\\repos\\main-app',
  defaultBranch: 'main',
  defaultTrustMode: 'sandbox_smart',
  worktreeInitHook: null,
  worktreeInclude: [],
  memoryPath: 'C:\\state\\ws_git.md',
  linkedRepoDocPaths: [],
  createdAt: '2026-12-05T00:00:00.000Z',
  updatedAt: '2026-12-05T00:00:00.000Z',
};

const virtualWorkspace: Workspace = {
  id: 'ws_virtual',
  name: '自由思考空间',
  kind: 'virtual',
  repoPath: null,
  defaultBranch: null,
  defaultTrustMode: 'sandbox_smart',
  worktreeInitHook: null,
  worktreeInclude: [],
  memoryPath: 'C:\\state\\ws_virtual.md',
  linkedRepoDocPaths: [],
  createdAt: '2026-12-05T00:00:00.000Z',
  updatedAt: '2026-12-05T00:00:00.000Z',
};

const sampleRoster: readonly RosterAgent[] = [
  {
    id: 'ag_planner',
    displayName: 'Lead Planner',
    avatar: null,
    monogram: 'MP',
    domain: 'engineering',
    canDelegate: true,
    specialtySummary: 'Architecture',
    adapterId: 'claude-code',
    model: 'claude-sonnet-4-5',
    reasoningEffort: 'medium',
    personaPrompt: 'Plan tasks.',
    skillIds: [],
    mcpRefs: [],
    defaultTrustMode: 'sandbox_smart',
    memoPath: 'C:\\state\\ag_planner.md',
    isBuiltinPreset: true,
    enabled: true,
    createdAt: '2026-12-05T00:00:00.000Z',
    updatedAt: '2026-12-05T00:00:00.000Z',
  },
  {
    id: 'ag_backend',
    displayName: 'Backend Specialist',
    avatar: null,
    monogram: 'BE',
    domain: 'engineering',
    canDelegate: false,
    specialtySummary: 'Backend',
    adapterId: 'codex',
    model: 'gpt-5.3-codex',
    reasoningEffort: 'medium',
    personaPrompt: 'Implement backend.',
    skillIds: [],
    mcpRefs: [],
    defaultTrustMode: 'sandbox_smart',
    memoPath: 'C:\\state\\ag_backend.md',
    isBuiltinPreset: true,
    enabled: true,
    createdAt: '2026-12-05T00:00:00.000Z',
    updatedAt: '2026-12-05T00:00:00.000Z',
  },
];

const sampleScenarios: readonly ScenarioProfile[] = [
  {
    id: 'sc_bugfix',
    name: '缺陷定位与回归修复',
    description: 'Focus on root cause',
    workspaceId: null,
    preferredDomain: 'engineering',
    defaultRoleId: 'ag_backend',
    memoryBlockIds: [],
    mcpMounts: [],
    roleSkillGrants: [],
    isolationMode: 'worktree',
    modelOverride: null,
    effortOverride: null,
    autoApprovePlans: false,
    isBuiltin: true,
    createdAt: '2026-12-05T00:00:00.000Z',
    updatedAt: '2026-12-05T00:00:00.000Z',
  },
];

const codexSession: NativeSessionSummary = {
  id: 'ns_codex',
  source: 'codex',
  nativeSessionId: 'codex_rollout_01',
  title: 'Fix OAuth token refresh race condition',
  cwd: 'D:\\repos\\main-app',
  projectName: 'main-app',
  branch: 'feat/auth',
  model: 'gpt-5.3-codex',
  turnCount: 6,
  endReason: 'interrupted',
  supportsNativeResume: true,
  resumeDisabledReason: null,
  transcriptExcerpt: 'oauth token refresh interrupted',
  filePath: 'C:\\Users\\dev\\.codex\\sessions\\2026\\12\\05\\rollout-01.jsonl.zst',
  fileMtimeMs: 1733390000000,
  indexedAt: '2026-12-05T10:00:00.000Z',
  storageKind: 'jsonl_zst',
  resumeCommandHint: 'codex exec resume codex_rollout_01',
  hasEncryptedReasoning: true,
  compactionFilteredCount: 0,
  hasBranching: false,
};

const opencodeSession: NativeSessionSummary = {
  id: 'ns_opencode',
  source: 'opencode',
  nativeSessionId: 'oc_sess_02',
  title: 'Refactor SQLite FTS5 trigram query',
  cwd: 'D:\\repos\\main-app',
  projectName: 'main-app',
  branch: 'main',
  model: 'claude-sonnet-4-5',
  turnCount: 4,
  endReason: 'completed',
  supportsNativeResume: true,
  resumeDisabledReason: null,
  transcriptExcerpt: 'fts5 trigram query',
  filePath: 'C:\\Users\\dev\\AppData\\Local\\opencode\\opencode.db',
  fileMtimeMs: 1733390001000,
  indexedAt: '2026-12-05T09:50:00.000Z',
  storageKind: 'sqlite_ro',
  resumeCommandHint: 'opencode run --session oc_sess_02 --fork',
  hasEncryptedReasoning: false,
  compactionFilteredCount: 3,
  hasBranching: false,
};

const piSession: NativeSessionSummary = {
  id: 'ns_pi',
  source: 'pi',
  nativeSessionId: 'pi_tree_03',
  title: 'Explore Pi v3 multi-branch parser',
  cwd: 'D:\\repos\\main-app',
  projectName: 'main-app',
  branch: 'main',
  model: 'claude-sonnet-4-5',
  turnCount: 5,
  endReason: 'completed',
  supportsNativeResume: true,
  resumeDisabledReason: null,
  transcriptExcerpt: 'branch tree',
  filePath: 'C:\\Users\\dev\\.pi\\agent\\sessions\\pi_tree_03.jsonl',
  fileMtimeMs: 1733390002000,
  indexedAt: '2026-12-05T09:40:00.000Z',
  storageKind: 'tree_jsonl',
  resumeCommandHint: 'pi --session <cloned>',
  hasEncryptedReasoning: false,
  compactionFilteredCount: 0,
  hasBranching: true,
};

const cursorSession: NativeSessionSummary = {
  id: 'ns_cursor',
  source: 'cursor',
  nativeSessionId: 'cursor_vscdb_04',
  title: 'Cursor composer CSS layout fix',
  cwd: 'D:\\repos\\main-app',
  projectName: 'main-app',
  branch: null,
  model: null,
  turnCount: 3,
  endReason: 'error_cascade',
  supportsNativeResume: false,
  resumeDisabledReason:
    'Cursor IDE 会话为封闭存储，禁止外部 CLI --resume；请使用「生成简报转交」无损接力。',
  transcriptExcerpt: 'cursor state.vscdb',
  filePath: 'C:\\Users\\dev\\AppData\\Roaming\\Cursor\\User\\workspaceStorage\\w1\\state.vscdb',
  fileMtimeMs: 1733390003000,
  indexedAt: '2026-12-05T09:30:00.000Z',
  storageKind: 'vscdb_ro',
  resumeCommandHint: null,
  hasEncryptedReasoning: false,
  compactionFilteredCount: 0,
  hasBranching: false,
};

const claudeSession: NativeSessionSummary = {
  id: 'ns_claude',
  source: 'claude-code',
  nativeSessionId: 'cc_sess_05',
  title: 'Claude Code worktree merge check',
  cwd: 'D:\\repos\\main-app',
  projectName: 'main-app',
  branch: 'main',
  model: 'claude-sonnet-4-5',
  turnCount: 2,
  endReason: 'abandoned',
  supportsNativeResume: true,
  resumeDisabledReason: null,
  transcriptExcerpt: 'worktree merge',
  filePath: 'C:\\Users\\dev\\.claude\\projects\\D--repos-main-app\\cc_sess_05.jsonl',
  fileMtimeMs: 1733390004000,
  indexedAt: '2026-12-05T09:20:00.000Z',
  storageKind: 'jsonl',
  resumeCommandHint: 'claude --resume cc_sess_05 --fork-session',
  hasEncryptedReasoning: false,
  compactionFilteredCount: 0,
  hasBranching: false,
};

const antigravitySession: NativeSessionSummary = {
  id: 'ns_agy',
  source: 'antigravity',
  nativeSessionId: 'agy_conv_06',
  title: 'Antigravity architecture audit',
  cwd: 'D:\\repos\\main-app',
  projectName: 'main-app',
  branch: null,
  model: null,
  turnCount: 2,
  endReason: 'completed',
  supportsNativeResume: true,
  resumeDisabledReason: null,
  transcriptExcerpt: 'architecture audit',
  filePath: 'C:\\Users\\dev\\.gemini\\antigravity\\conversations\\agy_conv_06.db',
  fileMtimeMs: 1733390005000,
  indexedAt: '2026-12-05T09:10:00.000Z',
  storageKind: 'antigravity_ro',
  resumeCommandHint: 'agy --conversation agy_conv_06',
  hasEncryptedReasoning: false,
  compactionFilteredCount: 0,
  hasBranching: false,
};

const ALL_FIXTURE_SESSIONS: readonly NativeSessionSummary[] = [
  codexSession,
  opencodeSession,
  piSession,
  cursorSession,
  claudeSession,
  antigravitySession,
];

function makeTranscripts(): Record<string, GetNativeSessionTranscriptResponse> {
  return {
    'ns_codex:': {
      session: codexSession,
      branches: [{ branchId: 'main', label: 'main', leafNodeId: 'cx_2', nodeCount: 2, isDefault: true }],
      activeBranchId: 'main',
      nodes: [
        {
          nodeId: 'cx_1',
          parentNodeId: null,
          role: 'user',
          text: '检查 OAuth token 刷新并发竞态问题',
          toolName: null,
          toolCategory: null,
          timestamp: '2026-12-05T10:00:00.000Z',
          isBranchHead: false,
          redactedZdr: false,
          interrupted: false,
        },
        {
          nodeId: 'cx_2',
          parentNodeId: 'cx_1',
          role: 'assistant',
          text: '[ZDR 加密推理块（只读跳过）]',
          toolName: 'run_command',
          toolCategory: 'bash',
          rawToolCommand: 'pnpm --filter @agent-delegate/daemon test',
          timestamp: '2026-12-05T10:01:00.000Z',
          isBranchHead: true,
          redactedZdr: true,
          interrupted: true,
        },
      ],
      redactedZdrCount: 1,
      compactionFilteredCount: 0,
      warnings: [],
    },
    'ns_opencode:': {
      session: opencodeSession,
      branches: [{ branchId: 'main', label: 'main', leafNodeId: 'oc_1', nodeCount: 1, isDefault: true }],
      activeBranchId: 'main',
      nodes: [
        {
          nodeId: 'oc_1',
          parentNodeId: null,
          role: 'assistant',
          text: 'FTS5 trigram 查询与短词 LIKE 回退已完成对齐。',
          toolName: null,
          toolCategory: null,
          timestamp: '2026-12-05T09:51:00.000Z',
          isBranchHead: true,
          redactedZdr: false,
          interrupted: false,
        },
      ],
      redactedZdrCount: 0,
      compactionFilteredCount: 3,
      warnings: [],
    },
    'ns_pi:main': {
      session: piSession,
      branches: [
        { branchId: 'main', label: 'main', leafNodeId: 'pi_m2', nodeCount: 2, isDefault: true },
        { branchId: 'branch_alt', label: '分支 2 · 09:42', leafNodeId: 'pi_a2', nodeCount: 2, isDefault: false },
      ],
      activeBranchId: 'main',
      nodes: [
        {
          nodeId: 'pi_m2',
          parentNodeId: null,
          role: 'assistant',
          text: 'Main branch response content',
          toolName: null,
          toolCategory: null,
          timestamp: '2026-12-05T09:41:00.000Z',
          isBranchHead: true,
          redactedZdr: false,
          interrupted: false,
        },
      ],
      redactedZdrCount: 0,
      compactionFilteredCount: 0,
      warnings: [],
    },
    'ns_pi:branch_alt': {
      session: piSession,
      branches: [
        { branchId: 'main', label: 'main', leafNodeId: 'pi_m2', nodeCount: 2, isDefault: true },
        { branchId: 'branch_alt', label: '分支 2 · 09:42', leafNodeId: 'pi_a2', nodeCount: 2, isDefault: false },
      ],
      activeBranchId: 'branch_alt',
      nodes: [
        {
          nodeId: 'pi_a2',
          parentNodeId: null,
          role: 'assistant',
          text: 'Alternate branch reconstructed via parentId',
          toolName: null,
          toolCategory: null,
          timestamp: '2026-12-05T09:42:00.000Z',
          isBranchHead: true,
          redactedZdr: false,
          interrupted: false,
        },
      ],
      redactedZdrCount: 0,
      compactionFilteredCount: 0,
      warnings: [],
    },
    'ns_cursor:': {
      session: cursorSession,
      branches: [{ branchId: 'main', label: 'main', leafNodeId: 'cu_1', nodeCount: 1, isDefault: true }],
      activeBranchId: 'main',
      nodes: [
        {
          nodeId: 'cu_1',
          parentNodeId: null,
          role: 'user',
          text: 'Fix 900x800 CSS overflow in session detail pane',
          toolName: null,
          toolCategory: null,
          timestamp: '2026-12-05T09:30:00.000Z',
          isBranchHead: true,
          redactedZdr: false,
          interrupted: false,
        },
      ],
      redactedZdrCount: 0,
      compactionFilteredCount: 0,
      warnings: [],
    },
  };
}

afterEach(() => {
  resetAllStores();
});

describe('M4 External Sessions Library UI (SessionsView, SessionDetailPane, BriefingHandoffDialog)', () => {
  it('handles empty state -> 立即扫描本机历史, 6-source/endReason filters, controlled FTS cursor, badges, branch switcher, Cursor & virtual workspace guards, BriefingHandoffDialog, Safe Fork, and scan-roots Modal', async () => {
    let indexed = false;
    let scanRoots: NativeSessionScanRootsConfig = {
      includeDefaultWindowsRoots: true,
      extraRoots: ['D:\\extra-sessions\\.claude'],
    };

    const listRequests: Array<{ q: string | null; source: string | null; endReason: string | null }> = [];
    const transcriptRequests: string[] = [];
    const forkPayloads: Array<{ id: string; body: unknown }> = [];
    const handoffPayloads: Array<{ id: string; body: unknown }> = [];
    const scanRootsUpdates: NativeSessionScanRootsConfig[] = [];
    const transcripts = makeTranscripts();

    const deterministicMarkdown =
      '# 跨工具会话交接简报\n\n## 原任务目标\nFix OAuth token refresh race condition\n\n' +
      '## 详情\n' +
      'A'.repeat(2200);

    const api = new ApiClient({
      baseUrl: 'http://127.0.0.1:4123',
      getToken: () => 'tok_m4_ui',
      fetchImpl: async (url, init) => {
        const method = init?.method ?? 'GET';
        const body = typeof init?.body === 'string' ? JSON.parse(init.body) : undefined;

        if (url.endsWith('/api/native-sessions/reindex') && method === 'POST') {
          indexed = true;
          const res: ReindexNativeSessionsResponse = {
            upsertedCount: ALL_FIXTURE_SESSIONS.length,
            skippedCount: 0,
            removedCount: 0,
            totalIndexed: ALL_FIXTURE_SESSIONS.length,
            bySource: {
              'claude-code': { discovered: 1, upserted: 1, skipped: 0, removed: 0 },
              codex: { discovered: 1, upserted: 1, skipped: 0, removed: 0 },
              opencode: { discovered: 1, upserted: 1, skipped: 0, removed: 0 },
              pi: { discovered: 1, upserted: 1, skipped: 0, removed: 0 },
              cursor: { discovered: 1, upserted: 1, skipped: 0, removed: 0 },
              antigravity: { discovered: 1, upserted: 1, skipped: 0, removed: 0 },
            },
            diagnostics: [],
            scannedAt: '2026-12-05T10:10:00.000Z',
          };
          return makeJsonResponse(200, res);
        }

        if (url.endsWith('/api/native-sessions/scan-roots') && method === 'GET') {
          return makeJsonResponse(200, scanRoots);
        }

        if (url.endsWith('/api/native-sessions/scan-roots') && method === 'PUT') {
          scanRoots = body as NativeSessionScanRootsConfig;
          scanRootsUpdates.push(scanRoots);
          return makeJsonResponse(200, scanRoots);
        }

        if (url.includes('/transcript')) {
          transcriptRequests.push(url);
          const match = url.match(/\/api\/native-sessions\/([^/]+)\/transcript/);
          const id = match?.[1] ?? '';
          const parsed = new URL(url);
          const branchId = parsed.searchParams.get('branchId') ?? '';
          const payload =
            transcripts[`${id}:${branchId}`] ??
            transcripts[`${id}:`] ??
            transcripts[`${id}:main`];
          return makeJsonResponse(
            200,
            payload ?? {
              session: ALL_FIXTURE_SESSIONS.find((s) => s.id === id) ?? codexSession,
              branches: [],
              activeBranchId: 'main',
              nodes: [],
              redactedZdrCount: 0,
              compactionFilteredCount: 0,
              warnings: [],
            },
          );
        }

        if (url.includes('/briefing')) {
          const briefing: ContextBriefingPayload = {
            sourceSessionId: 'ns_cursor',
            source: 'cursor',
            title: cursorSession.title,
            goalSummary: 'Fix CSS overflow',
            modifiedFiles: ['packages/web/src/client/styles/workbench.css'],
            inspectedFiles: ['packages/web/src/client/components/sessions/SessionDetailPane.tsx'],
            keyConclusions: ['Apply min-width: 0'],
            stopReason: 'error_cascade',
            stopReasonDetail: 'Build failed',
            gitStatusHint: 'M packages/web/src/client/styles/workbench.css',
            byteLength: new TextEncoder().encode(deterministicMarkdown).length,
            markdown: deterministicMarkdown,
            generatedAt: '2026-12-05T10:11:00.000Z',
          };
          return makeJsonResponse(200, { briefing });
        }

        if (url.includes('/fork') && method === 'POST') {
          const match = url.match(/\/api\/native-sessions\/([^/]+)\/fork/);
          const id = match?.[1] ?? '';
          forkPayloads.push({ id, body });
          const forkedChannel: Channel = {
            id: 'ch_forked_codex',
            workspaceId: 'ws_git',
            type: 'planner',
            title: 'Fork: Fix OAuth',
            pinned: false,
            activeScenarioId: null,
            isolationMode: 'worktree',
            rfcRule: 'debate',
            defaultRoleId: 'ag_backend',
            sessionModelOverride: null,
            sessionEffortOverride: null,
            autoApprovePlans: false,
            plannerAgentId: null,
            activePlanId: null,
            createdAt: '2026-12-05T10:12:00.000Z',
            updatedAt: '2026-12-05T10:12:00.000Z',
          };
          const res: ForkNativeSessionResponse = {
            sourceSessionId: id,
            source: 'codex',
            channel: forkedChannel,
            targetCwd: 'D:\\state\\worktrees\\direct_ch_forked_codex',
            isolationMode: 'worktree',
            adapterId: 'codex',
            forkedNativeSessionId: 'codex_fork_1',
            resumeCommand: 'codex exec resume codex_rollout_01',
            launchedExternalApp: false,
            runTriggered: false,
            runId: null,
          };
          return makeJsonResponse(200, res);
        }

        if (url.includes('/handoff') && method === 'POST') {
          const match = url.match(/\/api\/native-sessions\/([^/]+)\/handoff/);
          const id = match?.[1] ?? '';
          handoffPayloads.push({ id, body });
          const handoffChannel: Channel = {
            id: 'ch_handoff_virtual',
            workspaceId: 'ws_virtual',
            type: 'planner',
            title: 'Handoff: Cursor CSS',
            pinned: false,
            activeScenarioId: 'sc_bugfix',
            isolationMode: 'local',
            rfcRule: 'debate',
            defaultRoleId: 'ag_planner',
            sessionModelOverride: null,
            sessionEffortOverride: null,
            autoApprovePlans: false,
            plannerAgentId: 'ag_planner',
            activePlanId: null,
            createdAt: '2026-12-05T10:13:00.000Z',
            updatedAt: '2026-12-05T10:13:00.000Z',
          };
          const res: HandoffNativeSessionResponse = {
            channel: handoffChannel,
            message: {
              id: 501,
              channelId: 'ch_handoff_virtual',
              senderType: 'user',
              senderAgentId: null,
              content: 'Briefing posted',
              metadata: {},
              createdAt: '2026-12-05T10:13:00.000Z',
            },
            briefing: {
              sourceSessionId: id,
              source: 'cursor',
              title: cursorSession.title,
              goalSummary: 'Fix CSS overflow',
              modifiedFiles: [],
              inspectedFiles: [],
              keyConclusions: [],
              stopReason: 'error_cascade',
              stopReasonDetail: null,
              gitStatusHint: null,
              byteLength: 2350,
              markdown: deterministicMarkdown,
              generatedAt: '2026-12-05T10:13:00.000Z',
            },
            runTriggered: true,
          };
          return makeJsonResponse(200, res);
        }

        if (url.endsWith('/api/workspaces/ws_git/channels')) {
          return makeJsonResponse(200, { channels: [] });
        }
        if (url.endsWith('/api/workspaces/ws_virtual/channels')) {
          return makeJsonResponse(200, { channels: [] });
        }
        if (url.includes('/api/channels/')) {
          return makeJsonResponse(200, {
            channel: {
              id: 'ch_target',
              workspaceId: 'ws_git',
              type: 'planner',
              title: 'Target',
              pinned: false,
              activeScenarioId: null,
              isolationMode: 'worktree',
              rfcRule: 'debate',
              defaultRoleId: null,
              sessionModelOverride: null,
              sessionEffortOverride: null,
              autoApprovePlans: false,
              plannerAgentId: null,
              activePlanId: null,
              createdAt: '2026-12-05T10:13:00.000Z',
              updatedAt: '2026-12-05T10:13:00.000Z',
            },
            members: [],
            sessions: [],
            messages: [],
          });
        }

        if (url.includes('/api/native-sessions') && method === 'GET') {
          const parsed = new URL(url);
          const q = parsed.searchParams.get('q');
          const source = parsed.searchParams.get('source') as NativeAgentSource | null;
          const endReason = parsed.searchParams.get('endReason') as NativeSessionEndReason | null;
          listRequests.push({ q, source, endReason });

          if (!indexed) {
            const emptyRes: ListNativeSessionsResponse = {
              sessions: [],
              total: 0,
              bySourceCount: {
                'claude-code': 0,
                codex: 0,
                opencode: 0,
                pi: 0,
                cursor: 0,
                antigravity: 0,
              },
              ftsReady: true,
              lastScannedAt: null,
            };
            return makeJsonResponse(200, emptyRes);
          }

          const filtered = ALL_FIXTURE_SESSIONS.filter((s) => {
            if (source !== null && s.source !== source) {
              return false;
            }
            if (endReason !== null && s.endReason !== endReason) {
              return false;
            }
            if (q !== null && q.trim().length > 0) {
              const needle = q.trim().toLowerCase();
              return (
                s.title.toLowerCase().includes(needle) ||
                s.transcriptExcerpt.toLowerCase().includes(needle)
              );
            }
            return true;
          });

          const res: ListNativeSessionsResponse = {
            sessions: filtered,
            total: filtered.length,
            bySourceCount: {
              'claude-code': 1,
              codex: 1,
              opencode: 1,
              pi: 1,
              cursor: 1,
              antigravity: 1,
            },
            ftsReady: true,
            lastScannedAt: '2026-12-05T10:10:00.000Z',
          };
          return makeJsonResponse(200, res);
        }

        return makeJsonResponse(200, {});
      },
    });

    setSharedApiClient(api);
    useAppStore.setState({
      authStatus: 'authenticated',
      activeView: 'sessions',
      workspaces: [gitWorkspace, virtualWorkspace],
      selectedWorkspaceId: 'ws_git',
      rosterAgents: [...sampleRoster],
      scenarios: [...sampleScenarios],
    });

    const ssrHtml = renderToStaticMarkup(createElement(SessionsView));
    assert.match(ssrHtml, /id="view-sessions"/);
    assert.match(ssrHtml, /跨工具历史会话/);

    const dom = await createDomContext();
    try {
      await dom.render(createElement(SessionsView));

      // 1. Empty state -> click "立即扫描本机历史"
      const emptyScanBtn = Array.from(dom.container.querySelectorAll('button')).find((b) =>
        b.textContent?.includes('立即扫描本机历史'),
      );
      assert.ok(emptyScanBtn, 'Empty state CTA 立即扫描本机历史 should render');
      await dom.click(emptyScanBtn);
      await flushMicrotasks(10);

      assert.equal(useNativeSessionStore.getState().sessions.length, 6);
      assert.match(dom.container.textContent ?? '', /共 6 条/);

      // 2. Codex transcript badges: ZDR + interrupted tool badge + .code-block
      const detailTextCodex = dom.container.textContent ?? '';
      assert.match(detailTextCodex, /\.jsonl\.zst/);
      assert.match(detailTextCodex, /ZDR 加密推理块（只读跳过）/);
      assert.match(detailTextCodex, /工具中断点/);
      assert.match(
        dom.container.querySelector('.session-transcript-item .code-block')?.textContent ?? '',
        /pnpm --filter @agent-delegate\/daemon test/,
      );

      // 3. 6-source filter + endReason filter
      const sourceSelect = dom.container.querySelector(
        'select[aria-label="按来源工具筛选"]',
      ) as HTMLSelectElement | null;
      const endReasonSelect = dom.container.querySelector(
        'select[aria-label="按结束状态筛选"]',
      ) as HTMLSelectElement | null;
      assert.ok(sourceSelect && endReasonSelect);
      const sourceOptionValues = Array.from(sourceSelect.options).map((o) => o.value);
      for (const src of NATIVE_AGENT_SOURCES) {
        assert.ok(sourceOptionValues.includes(src), `Source filter missing ${src}`);
      }

      await dom.setSelectValue(sourceSelect, 'opencode');
      await dom.setSelectValue(endReasonSelect, 'completed');
      assert.ok(
        listRequests.some((r) => r.source === 'opencode' && r.endReason === 'completed'),
      );

      // 4. OpenCode compaction badge
      assert.match(dom.container.textContent ?? '', /SQLite RO/);
      assert.match(dom.container.textContent ?? '', /已过滤 3 条合成压缩行/);

      // 5. Reset filters & test Pi branch switcher
      await dom.setSelectValue(sourceSelect, 'all');
      await dom.setSelectValue(endReasonSelect, 'all');

      const piRow = Array.from(dom.container.querySelectorAll('button.session-row')).find((b) =>
        b.textContent?.includes('Explore Pi v3 multi-branch parser'),
      );
      assert.ok(piRow);
      await dom.click(piRow);
      assert.match(dom.container.textContent ?? '', /Tree JSONL/);
      assert.match(dom.container.textContent ?? '', /Main branch response content/);

      const altBranchBtn = Array.from(
        dom.container.querySelectorAll('[aria-label="对话树分支"] button'),
      ).find((b) => b.textContent?.includes('分支 2'));
      assert.ok(altBranchBtn);
      await dom.click(altBranchBtn);
      assert.ok(transcriptRequests.some((u) => u.includes('branchId=branch_alt')));
      assert.match(dom.container.textContent ?? '', /Alternate branch reconstructed via parentId/);
      assert.match(dom.container.textContent ?? '', /沿 parentId 逆向还原/);

      // 6. FTS controlled search input preserves cursor & triggers debounced fetch
      const searchInput = dom.container.querySelector(
        '#input-fts-search',
      ) as HTMLInputElement | null;
      assert.ok(searchInput);
      searchInput.focus();
      await dom.setInputValue(searchInput, 'OAuth', 3);
      assert.equal(searchInput.value, 'OAuth');
      assert.equal(searchInput.selectionStart, 3);
      assert.equal(useNativeSessionStore.getState().searchQuery, 'OAuth');
      await new Promise((resolveTimer) => setTimeout(resolveTimer, 220));
      await flushMicrotasks();
      assert.ok(listRequests.some((r) => r.q === 'OAuth'));

      // Clear search to restore all 6 sessions
      await dom.setInputValue(searchInput, '');
      await new Promise((resolveTimer) => setTimeout(resolveTimer, 220));
      await flushMicrotasks();

      // 7. Cursor IDE session: disabled "安全分叉恢复" with explanatory tooltip & closed-storage notice
      const cursorRow = Array.from(dom.container.querySelectorAll('button.session-row')).find((b) =>
        b.textContent?.includes('Cursor composer CSS layout fix'),
      );
      assert.ok(cursorRow);
      await dom.click(cursorRow);

      const forkBtnCursor = Array.from(dom.container.querySelectorAll('button')).find((b) =>
        b.textContent?.includes('安全分叉恢复'),
      ) as HTMLButtonElement | undefined;
      assert.ok(forkBtnCursor);
      assert.equal(forkBtnCursor.disabled, true);
      assert.match(forkBtnCursor.title, /Cursor IDE 会话为封闭存储/);
      assert.match(dom.container.textContent ?? '', /封闭 IDE 存储提示：/);

      // 8. Virtual workspace target: disables "安全分叉恢复" even on Codex, while "生成简报转交" remains enabled
      const codexRow = Array.from(dom.container.querySelectorAll('button.session-row')).find((b) =>
        b.textContent?.includes('Fix OAuth token refresh race condition'),
      );
      assert.ok(codexRow);
      await dom.click(codexRow);

      const targetWsSelect = dom.container.querySelector(
        'select[aria-label="选择目标工作空间"]',
      ) as HTMLSelectElement | null;
      assert.ok(targetWsSelect);
      await dom.setSelectValue(targetWsSelect, 'ws_virtual');

      const forkBtnVirtual = Array.from(dom.container.querySelectorAll('button')).find((b) =>
        b.textContent?.includes('安全分叉恢复'),
      ) as HTMLButtonElement | undefined;
      const handoffBtnVirtual = Array.from(dom.container.querySelectorAll('button')).find((b) =>
        b.textContent?.includes('生成简报转交'),
      ) as HTMLButtonElement | undefined;
      assert.ok(forkBtnVirtual && handoffBtnVirtual);
      assert.equal(forkBtnVirtual.disabled, true);
      assert.match(forkBtnVirtual.title, /自由空间无本地工作目录/);
      assert.equal(handoffBtnVirtual.disabled, false);

      // 9. Safe Fork on git workspace -> navigates to #view-workspaces
      await dom.setSelectValue(targetWsSelect, 'ws_git');
      const forkBtnGit = Array.from(dom.container.querySelectorAll('button')).find((b) =>
        b.textContent?.includes('安全分叉恢复'),
      ) as HTMLButtonElement | undefined;
      assert.ok(forkBtnGit);
      assert.equal(forkBtnGit.disabled, false);
      await dom.click(forkBtnGit);
      await flushMicrotasks(10);

      assert.equal(forkPayloads.length, 1);
      assert.equal(forkPayloads[0]?.id, 'ns_codex');
      assert.equal(useAppStore.getState().activeView, 'workspaces');
      assert.equal(useAppStore.getState().selectedWorkspaceId, 'ws_git');
      assert.equal(useChatStore.getState().selectedChannelId, 'ch_forked_codex');

      // Return to sessions view for BriefingHandoffDialog & Scan Roots Modal checks
      await act(async () => {
        useAppStore.getState().setActiveView('sessions');
        await flushMicrotasks();
      });

      // 10. <BriefingHandoffDialog /> real UTF-8 byte counter + edit + handoff -> #view-workspaces
      const cursorRowAgain = Array.from(dom.container.querySelectorAll('button.session-row')).find(
        (b) => b.textContent?.includes('Cursor composer CSS layout fix'),
      );
      assert.ok(cursorRowAgain);
      await dom.click(cursorRowAgain);

      const openBriefingBtn = Array.from(dom.container.querySelectorAll('button')).find((b) =>
        b.textContent?.includes('生成简报转交'),
      );
      assert.ok(openBriefingBtn);
      await dom.click(openBriefingBtn);
      await flushMicrotasks(8);

      const modalTextBefore = dom.container.textContent ?? '';
      assert.match(modalTextBefore, /2–4 KiB 确定性简报/);
      const initialBytes = new TextEncoder().encode(deterministicMarkdown).length;
      const expectedInitialKiB = `${(initialBytes / 1024).toFixed(2)} KiB`;
      assert.ok(
        modalTextBefore.includes(expectedInitialKiB),
        `Expected initial byte counter ${expectedInitialKiB}`,
      );

      const textarea = dom.container.querySelector(
        '#handoff-briefing-markdown',
      ) as HTMLTextAreaElement | null;
      const extraInput = dom.container.querySelector(
        '#handoff-extra-note',
      ) as HTMLInputElement | null;
      const handoffWsSelect = dom.container.querySelector(
        '#handoff-target-workspace',
      ) as HTMLSelectElement | null;
      const scenarioSelect = dom.container.querySelector(
        '#handoff-scenario-profile',
      ) as HTMLSelectElement | null;
      assert.ok(textarea && extraInput && handoffWsSelect && scenarioSelect);

      const editedMarkdown = deterministicMarkdown + '\n\n## 补充核验\n已确认目标目录状态。';
      await dom.setInputValue(textarea, editedMarkdown);
      await dom.setInputValue(extraInput, '先核对 CSS 溢出');
      await dom.setSelectValue(handoffWsSelect, 'ws_virtual');
      await dom.setSelectValue(scenarioSelect, 'sc_bugfix');

      const editedBytes = new TextEncoder().encode(editedMarkdown).length;
      const expectedEditedKiB = `${(editedBytes / 1024).toFixed(2)} KiB`;
      assert.ok(
        (dom.container.textContent ?? '').includes(expectedEditedKiB),
        `Expected updated byte counter ${expectedEditedKiB}`,
      );

      const handoffForm = dom.container.querySelector(
        '#briefing-handoff-form',
      ) as HTMLFormElement | null;
      assert.ok(handoffForm);
      await dom.submitForm(handoffForm);
      await flushMicrotasks(10);

      assert.equal(handoffPayloads.length, 1);
      assert.equal(handoffPayloads[0]?.id, 'ns_cursor');
      assert.equal(useAppStore.getState().activeView, 'workspaces');
      assert.equal(useAppStore.getState().selectedWorkspaceId, 'ws_virtual');
      assert.equal(useChatStore.getState().selectedChannelId, 'ch_handoff_virtual');

      // Return to sessions view & test inline scan-roots <Modal>
      await act(async () => {
        useAppStore.getState().setActiveView('sessions');
        await flushMicrotasks();
      });

      const scanRootsBtn = Array.from(dom.container.querySelectorAll('button')).find((b) =>
        b.textContent?.includes('扫描根目录'),
      );
      assert.ok(scanRootsBtn);
      await dom.click(scanRootsBtn);
      await flushMicrotasks(6);

      assert.match(dom.container.textContent ?? '', /配置只读扫描根目录/);
      assert.match(dom.container.textContent ?? '', /D:\\extra-sessions\\\.claude/);

      const extraRootInput = dom.container.querySelector(
        '#input-extra-scan-root',
      ) as HTMLInputElement | null;
      assert.ok(extraRootInput);
      const extraRootForm = extraRootInput.closest('form');
      assert.ok(extraRootForm);
      await dom.setInputValue(extraRootInput, 'E:\\archive\\.codex');
      await dom.submitForm(extraRootForm);
      assert.match(dom.container.textContent ?? '', /E:\\archive\\\.codex/);

      const saveConfigBtn = Array.from(dom.container.querySelectorAll('button')).find((b) =>
        b.textContent?.includes('保存配置'),
      );
      assert.ok(saveConfigBtn);
      await dom.click(saveConfigBtn);
      await flushMicrotasks(6);

      assert.equal(scanRootsUpdates.length, 1);
      assert.deepEqual(scanRootsUpdates[0]?.extraRoots, [
        'D:\\extra-sessions\\.claude',
        'E:\\archive\\.codex',
      ]);

      // 11. Zero "沙箱" wording in rendered DOM text & attributes
      const allRenderedText = dom.container.innerHTML;
      assert.equal(
        allRenderedText.includes('沙箱'),
        false,
        'Rendered sessions UI must never contain "沙箱"',
      );
    } finally {
      await dom.cleanup();
    }
  });

  it('AD-27: surfaces explicit fault banner + retry in SessionsView & Scan Roots modal when GET /api/native-sessions/scan-roots returns 500 SCAN_ROOTS_CONFIG_ERROR', async () => {
    let configFaulty = true;
    const api = new ApiClient({
      baseUrl: 'http://127.0.0.1:4123',
      getToken: () => 'tok_ad27_ui',
      fetchImpl: async (url, init) => {
        const method = init?.method ?? 'GET';
        if (url.endsWith('/api/native-sessions/scan-roots') && method === 'GET') {
          if (configFaulty) {
            return makeJsonResponse(500, {
              error: 'SCAN_ROOTS_CONFIG_ERROR',
              code: 'SCAN_ROOTS_CONFIG_ERROR',
              message: 'Unable to read native session scan-roots configuration (NOT_A_REGULAR_FILE; ref=abc123).',
            });
          }
          return makeJsonResponse(200, {
            includeDefaultWindowsRoots: false,
            extraRoots: ['D:\\recovered\\.claude'],
            diagnostics: [],
          });
        }
        if (url.includes('/api/native-sessions') && method === 'GET') {
          return makeJsonResponse(200, {
            sessions: [],
            total: 0,
            bySourceCount: {
              'claude-code': 0,
              codex: 0,
              opencode: 0,
              pi: 0,
              cursor: 0,
              antigravity: 0,
            },
            ftsReady: true,
            lastScannedAt: null,
          });
        }
        return makeJsonResponse(200, {});
      },
    });

    setSharedApiClient(api);
    useAppStore.setState({
      authStatus: 'authenticated',
      activeView: 'sessions',
      workspaces: [gitWorkspace],
      selectedWorkspaceId: 'ws_git',
      rosterAgents: [...sampleRoster],
      scenarios: [...sampleScenarios],
    });

    const dom = await createDomContext();
    try {
      await dom.render(createElement(SessionsView));
      await flushMicrotasks(8);

      // Main view shows error alert instead of silently swallowing config failure
      const mainAlerts = Array.from(dom.container.querySelectorAll('[role="alert"]'));
      assert.ok(
        mainAlerts.some((el) => (el.textContent ?? '').includes('NOT_A_REGULAR_FILE')),
        'Main view must display SCAN_ROOTS_CONFIG_ERROR alert',
      );
      assert.equal(useNativeSessionStore.getState().scanRootsConfig, null);

      // Open Scan Roots modal -> must show explicit error banner, unchecked/disabled checkbox, and retry button
      const scanRootsBtn = Array.from(dom.container.querySelectorAll('button')).find((b) =>
        b.textContent?.includes('扫描根目录'),
      );
      assert.ok(scanRootsBtn);
      await dom.click(scanRootsBtn);
      await flushMicrotasks(8);

      const modalAlerts = Array.from(dom.container.querySelectorAll('[role="alert"]'));
      assert.ok(
        modalAlerts.some((el) => (el.textContent ?? '').includes('扫描根目录配置异常')),
        'Scan Roots modal must surface explicit fault banner',
      );
      const defaultCheckbox = dom.container.querySelector(
        'input[type="checkbox"].matrix-check',
      ) as HTMLInputElement | null;
      assert.ok(defaultCheckbox);
      assert.equal(defaultCheckbox.checked, false, 'Faulty config must NOT show silently checked default');
      assert.equal(defaultCheckbox.disabled, true);

      // Fix config & click 重试读取 -> modal recovers real config cleanly
      configFaulty = false;
      const retryBtn = Array.from(dom.container.querySelectorAll('button')).find((b) =>
        b.textContent?.includes('重试读取'),
      );
      assert.ok(retryBtn);
      await dom.click(retryBtn);
      await flushMicrotasks(8);

      assert.equal(defaultCheckbox.disabled, false);
      assert.equal(defaultCheckbox.checked, false);
      assert.match(dom.container.textContent ?? '', /D:\\recovered\\\.claude/);
    } finally {
      await dom.cleanup();
    }
  });

  it('enforces zero "沙箱" wording and zero <13px UI typography across M4 session components & CSS', () => {
    const filesToInspect = [
      resolve(clientDir, 'components/sessions/SessionsView.tsx'),
      resolve(clientDir, 'components/sessions/SessionDetailPane.tsx'),
      resolve(clientDir, 'components/sessions/BriefingHandoffDialog.tsx'),
      resolve(clientDir, 'components/views/SessionsView.tsx'),
      resolve(clientDir, 'stores/native-session-store.ts'),
    ];

    for (const filePath of filesToInspect) {
      const content = readFileSync(filePath, 'utf8');
      assert.equal(
        content.includes('沙箱'),
        false,
        `${filePath} must not contain "沙箱"`,
      );

      const inlinePxMatches = content.matchAll(/fontSize:\s*['"](\d+(?:\.\d+)?)px['"]/g);
      for (const m of inlinePxMatches) {
        const px = Number(m[1]);
        assert.ok(px >= 13, `${filePath} has inline fontSize < 13px: ${px}px`);
      }
    }

    const cssFiles = [
      resolve(clientDir, 'styles/tokens.css'),
      resolve(clientDir, 'styles/components.css'),
      resolve(clientDir, 'styles/workbench.css'),
    ];
    for (const cssPath of cssFiles) {
      const css = readFileSync(cssPath, 'utf8');
      const fontSizeMatches = css.matchAll(/font-size:\s*(\d+(?:\.\d+)?)px/gi);
      for (const m of fontSizeMatches) {
        const px = Number(m[1]);
        assert.ok(px >= 13, `${cssPath} has font-size < 13px: ${px}px`);
      }
      const fsTokenMatches = css.matchAll(/--fs-[a-z-]+:\s*(\d+(?:\.\d+)?)px/gi);
      for (const m of fsTokenMatches) {
        const px = Number(m[1]);
        assert.ok(px >= 13, `${cssPath} has font token < 13px: ${px}px`);
      }
    }
  });
});
