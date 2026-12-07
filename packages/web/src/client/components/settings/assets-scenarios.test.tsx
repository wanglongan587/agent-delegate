import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import path from 'node:path';
import { afterEach, describe, it } from 'node:test';
import { fileURLToPath } from 'node:url';
import { Window } from 'happy-dom';
import { act, createElement } from 'react';
import type {
  AssetBackupEntry,
  AssetConflictDetail,
  AssetsOverviewResponse,
  AssetSyncSettings,
  McpAssetServer,
  McpHubServerRuntimeStatus,
  MemoryAssetBlock,
  RosterAgent,
  ScenarioProfile,
  Skill,
  SkillMatrixRow,
  Workspace,
} from '@agent-delegate/shared';
import { ApiClient } from '../../lib/api-client.js';
import { getSharedWsClient, setSharedApiClient, useAppStore } from '../../stores/app-store.js';
import { useAssetScenarioStore } from '../../stores/asset-scenario-store.js';
import { useChatStore } from '../../stores/chat-store.js';
import { usePlanStore } from '../../stores/plan-store.js';
import { LeftSidebar } from '../layout/LeftSidebar.js';
import { SettingsView } from '../views/SettingsView.js';

function makeJsonResponse(status: number, body: unknown): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { 'Content-Type': 'application/json' },
  });
}

async function flushMicrotasks(ticks = 6): Promise<void> {
  for (let i = 0; i < ticks; i += 1) {
    await new Promise<void>((resolve) => {
      setTimeout(resolve, 0);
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

interface DomCtx {
  readonly window: Window;
  readonly container: HTMLElement;
  render(el: ReturnType<typeof createElement>): Promise<void>;
  setInputValue(el: HTMLInputElement | HTMLTextAreaElement, value: string): Promise<void>;
  setSelectValue(el: HTMLSelectElement, value: string): Promise<void>;
  click(el: Element): Promise<void>;
  submitForm(form: HTMLFormElement): Promise<void>;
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
        if (descriptorHasSetter(desc)) {
          desc.set.call(el, value);
        } else {
          el.value = value;
        }
        el.selectionStart = value.length;
        el.selectionEnd = value.length;
        el.dispatchEvent(new globalThis.Event('input', { bubbles: true }));
        el.dispatchEvent(new globalThis.Event('change', { bubbles: true }));
      });
      await flushMicrotasks();
    },
    async setSelectValue(el, value) {
      const desc = Object.getOwnPropertyDescriptor(win.HTMLSelectElement.prototype, 'value');
      await act(async () => {
        if (descriptorHasSetter(desc)) {
          desc.set.call(el, value);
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
        const descriptor = prev.get(key);
        if (descriptor !== undefined) {
          Object.defineProperty(globalThis, key, descriptor);
        } else {
          Reflect.deleteProperty(globalThis, key);
        }
      }
    },
  };
}

function descriptorHasSetter(
  desc: PropertyDescriptor | undefined,
): desc is PropertyDescriptor & { set: (v: unknown) => void } {
  return typeof desc?.set === 'function';
}

function resetAllStores(): void {
  getSharedWsClient().dispose();
  setSharedApiClient(null);
  useAppStore.getState().reset();
  useChatStore.getState().reset();
  usePlanStore.getState().reset();
  useAssetScenarioStore.getState().reset();
}

const sampleWorkspace: Workspace = {
  id: 'ws_m5',
  name: 'M5 Studio Repo',
  kind: 'git',
  repoPath: '/repo/m5',
  defaultBranch: 'main',
  defaultTrustMode: 'sandbox_smart',
  worktreeInitHook: null,
  worktreeInclude: [],
  memoryPath: '/state/memories/workspaces/ws_m5.md',
  linkedRepoDocPaths: ['AGENTS.md'],
  createdAt: '2026-12-06T00:00:00.000Z',
  updatedAt: '2026-12-06T00:00:00.000Z',
};

const sampleAgents: readonly RosterAgent[] = [
  {
    id: 'ag_planner',
    displayName: 'Main Planner',
    avatar: null,
    monogram: 'MP',
    domain: 'engineering',
    canDelegate: true,
    specialtySummary: 'Architecture',
    adapterId: 'claude-code',
    model: 'claude-sonnet-4-5',
    reasoningEffort: 'medium',
    personaPrompt: 'Coordinate cleanly.',
    skillIds: [],
    mcpRefs: [],
    defaultTrustMode: 'sandbox_smart',
    memoPath: null,
    isBuiltinPreset: true,
    enabled: true,
    createdAt: '2026-12-06T00:00:00.000Z',
    updatedAt: '2026-12-06T00:00:00.000Z',
  },
  {
    id: 'ag_exec',
    displayName: 'Backend Specialist',
    avatar: null,
    monogram: 'BE',
    domain: 'engineering',
    canDelegate: false,
    specialtySummary: 'Backend',
    adapterId: 'codex',
    model: 'gpt-5.3-codex',
    reasoningEffort: 'high',
    personaPrompt: 'Ship clean backend.',
    skillIds: [],
    mcpRefs: [],
    defaultTrustMode: 'sandbox_smart',
    memoPath: null,
    isBuiltinPreset: true,
    enabled: true,
    createdAt: '2026-12-06T00:00:00.000Z',
    updatedAt: '2026-12-06T00:00:00.000Z',
  },
];

const sampleSkills: readonly Skill[] = [
  {
    id: 'sk_review',
    name: 'code-review',
    description: 'Two-axis code review',
    skillMdPath: '/state/skills/code-review/SKILL.md',
    source: 'builtin',
    originPath: null,
    hasTemplates: false,
    createdAt: '2026-12-06T00:00:00.000Z',
    updatedAt: '2026-12-06T00:00:00.000Z',
  },
];

const baseSyncSettings: readonly AssetSyncSettings[] = [
  {
    targetCli: 'claude-code',
    autoSyncSkills: true,
    autoSyncMcp: true,
    autoSyncMemory: true,
    updatedAt: '2026-12-06T00:00:00.000Z',
  },
  {
    targetCli: 'codex',
    autoSyncSkills: false,
    autoSyncMcp: false,
    autoSyncMemory: false,
    updatedAt: '2026-12-06T00:00:00.000Z',
  },
  {
    targetCli: 'opencode',
    autoSyncSkills: false,
    autoSyncMcp: false,
    autoSyncMemory: false,
    updatedAt: '2026-12-06T00:00:00.000Z',
  },
  {
    targetCli: 'pi',
    autoSyncSkills: false,
    autoSyncMcp: false,
    autoSyncMemory: false,
    updatedAt: '2026-12-06T00:00:00.000Z',
  },
  {
    targetCli: 'cursor',
    autoSyncSkills: false,
    autoSyncMcp: false,
    autoSyncMemory: false,
    updatedAt: '2026-12-06T00:00:00.000Z',
  },
  {
    targetCli: 'antigravity',
    autoSyncSkills: false,
    autoSyncMcp: false,
    autoSyncMemory: false,
    updatedAt: '2026-12-06T00:00:00.000Z',
  },
];

const initialMatrixRows: readonly SkillMatrixRow[] = [
  {
    skillId: 'sk_review',
    name: 'code-review',
    description: 'Two-axis code review',
    sourceSha256: 'abc123456789',
    frontmatterFields: ['name', 'allowed-tools', 'hooks'],
    cells: [
      {
        targetCli: 'claude-code',
        targetPath: '/home/.claude/skills/code-review',
        syncMode: 'auto_symlink',
        status: 'synced',
        sanitizedFields: [],
        lastSyncedSha256: 'abc123456789',
        lastSyncedAt: '2026-12-06T00:00:00.000Z',
        errorMessage: null,
      },
      {
        targetCli: 'codex',
        targetPath: '/home/.codex/skills/code-review',
        syncMode: 'auto_copy',
        status: 'drifted',
        sanitizedFields: ['allowed-tools', 'hooks'],
        lastSyncedSha256: 'abc123456789',
        lastSyncedAt: '2026-12-06T00:00:00.000Z',
        errorMessage: null,
      },
      {
        targetCli: 'opencode',
        targetPath: '/home/.config/opencode/skills/code-review',
        syncMode: 'manual',
        status: 'unlinked',
        sanitizedFields: ['allowed-tools'],
        lastSyncedSha256: null,
        lastSyncedAt: null,
        errorMessage: null,
      },
      {
        targetCli: 'pi',
        targetPath: '/home/.pi/agent/skills/code-review',
        syncMode: 'manual',
        status: 'unlinked',
        sanitizedFields: [],
        lastSyncedSha256: null,
        lastSyncedAt: null,
        errorMessage: null,
      },
      {
        targetCli: 'cursor',
        targetPath: '/home/.cursor/skills/code-review',
        syncMode: 'manual',
        status: 'unlinked',
        sanitizedFields: [],
        lastSyncedSha256: null,
        lastSyncedAt: null,
        errorMessage: null,
      },
      {
        targetCli: 'antigravity',
        targetPath: '/home/.gemini/antigravity/skills/code-review',
        syncMode: 'manual',
        status: 'unlinked',
        sanitizedFields: [],
        lastSyncedSha256: null,
        lastSyncedAt: null,
        errorMessage: null,
      },
    ],
  },
];

const initialMcpServers: readonly McpAssetServer[] = [
  {
    id: 'mcp_docs',
    name: 'demo_docs',
    transport: 'stdio',
    command: 'node',
    args: ['docs-mcp.mjs'],
    url: null,
    envKeys: ['DEMO_API_KEY'],
    bearerTokenEnvVar: null,
    lifecycle: 'stateless',
    scope: 'global',
    enabled: true,
    createdAt: '2026-12-06T00:00:00.000Z',
    updatedAt: '2026-12-06T00:00:00.000Z',
  },
];

const initialMcpStatuses: readonly McpHubServerRuntimeStatus[] = [
  {
    serverId: 'mcp_docs',
    name: 'demo_docs',
    state: 'running',
    activeInstances: 1,
    lastUsedAt: '2026-12-06T00:01:00.000Z',
    lastError: null,
  },
];

const initialMemoryBlocks: readonly MemoryAssetBlock[] = [
  {
    id: 'mem_global_1',
    name: 'coding-rules',
    title: '全栈编码基线',
    scope: 'global',
    targetId: null,
    contentMd: '# Global Rules\nUse TypeScript strict mode.',
    priority: 100,
    enabled: true,
    createdAt: '2026-12-06T00:00:00.000Z',
    updatedAt: '2026-12-06T00:00:00.000Z',
  },
];

const initialBackups: readonly AssetBackupEntry[] = [
  {
    backupId: '20261206T000000_ab12cd34',
    createdAt: '2026-12-06T00:00:00.000Z',
    reason: 'skill_sync',
    assetKind: 'skill',
    assetId: 'sk_review',
    targetCli: 'codex',
    targetPath: '/home/.codex/skills/code-review',
    storageKind: 'directory_tree',
    originalExisted: true,
    originalSha256: 'deadbeef12345678',
    summary: 'Backed up code-review before sync to codex',
  },
];

const builtinScenario: ScenarioProfile = {
  id: 'sc_builtin',
  name: '代码审计与修复',
  description: 'Builtin security audit scenario',
  workspaceId: null,
  preferredDomain: 'engineering',
  defaultRoleId: 'ag_planner',
  memoryBlockIds: ['mem_global_1'],
  mcpMounts: [
    {
      mcpServerId: 'mcp_docs',
      name: 'demo_docs',
      enabledTools: ['search_docs'],
      allowedToolsMode: 'allowlist',
    },
  ],
  roleSkillGrants: [{ roleId: 'ag_exec', skillIds: ['sk_review'] }],
  isolationMode: 'worktree',
  modelOverride: null,
  effortOverride: null,
  autoApprovePlans: false,
  isBuiltin: true,
  createdAt: '2026-12-06T00:00:00.000Z',
  updatedAt: '2026-12-06T00:00:00.000Z',
};

afterEach(() => {
  resetAllStores();
});

describe('M5 Assets Sync Center & Scenarios Builder UI', () => {
  it('opens AssetsView from LeftSidebar, toggles 6-CLI defaults, resolves conflict merge, and restores backup snapshot', async () => {
    const calls: Array<{ method: string; url: string; body?: unknown }> = [];
    let currentSettings = [...baseSyncSettings];
    const conflictDetail: AssetConflictDetail = {
      assetKind: 'skill',
      assetId: 'sk_review',
      assetName: 'code-review',
      targetCli: 'codex',
      targetPath: '/home/.codex/skills/code-review/SKILL.md',
      localContent: '# Central Code Review',
      localSha256: '1111111111111111',
      externalContent: '# External Codex Edit',
      externalSha256: '2222222222222222',
      lastSyncedSha256: '0000000000000000',
    };

    const overviewPayload: AssetsOverviewResponse = {
      skillsMatrix: {
        rows: [...initialMatrixRows],
        settings: currentSettings,
        guardrails: ['Non-Claude targets strip allowed-tools and hooks automatically.'],
      },
      mcp: {
        servers: [...initialMcpServers],
        statuses: [...initialMcpStatuses],
        syncRecords: [],
      },
      memory: {
        blocks: [...initialMemoryBlocks],
        syncRecords: [],
        warnings: [],
      },
      backups: [...initialBackups],
    };

    const api = new ApiClient({
      baseUrl: 'http://127.0.0.1:4123',
      getToken: () => 'tok_m5',
      fetchImpl: async (url, init) => {
        const method = init?.method ?? 'GET';
        const body = typeof init?.body === 'string' ? JSON.parse(init.body) : undefined;
        calls.push({ method, url, body });

        if (url.endsWith('/api/assets/overview')) {
          return makeJsonResponse(200, {
            ...overviewPayload,
            skillsMatrix: { ...overviewPayload.skillsMatrix, settings: currentSettings },
          });
        }
        if (url.endsWith('/api/assets/skills/matrix')) {
          return makeJsonResponse(200, {
            ...overviewPayload.skillsMatrix,
            settings: currentSettings,
          });
        }
        if (url.endsWith('/api/assets/auto-receive') && method === 'PUT') {
          const b = body as { targetCli: string; autoSyncSkills?: boolean };
          currentSettings = currentSettings.map((s) =>
            s.targetCli === b.targetCli
              ? { ...s, autoSyncSkills: b.autoSyncSkills ?? s.autoSyncSkills }
              : s,
          );
          const updated = currentSettings.find((s) => s.targetCli === b.targetCli)!;
          return makeJsonResponse(200, { setting: updated, settings: currentSettings });
        }
        if (url.endsWith('/api/assets/skills/sync') && method === 'POST') {
          return makeJsonResponse(200, {
            results: [],
            conflicts: [conflictDetail],
          });
        }
        if (url.endsWith('/api/assets/resolve-conflict') && method === 'POST') {
          return makeJsonResponse(200, {
            assetKind: 'skill',
            assetId: 'sk_review',
            targetCli: 'codex',
            targetPath: '/home/.codex/skills/code-review',
            status: 'synced',
            backupId: initialBackups[0]!.backupId,
            errorMessage: null,
          });
        }
        if (url.endsWith('/api/assets/backups')) {
          return makeJsonResponse(200, { backups: [...initialBackups] });
        }
        if (url.includes('/api/assets/backups/') && url.endsWith('/restore')) {
          return makeJsonResponse(200, {
            backupId: initialBackups[0]!.backupId,
            restoredPath: initialBackups[0]!.targetPath,
            restoredSha256: 'deadbeef12345678',
            removedIfNew: false,
          });
        }
        if (url.endsWith('/api/skills') && method === 'GET') {
          return makeJsonResponse(200, { skills: [...sampleSkills] });
        }
        return makeJsonResponse(200, {});
      },
    });

    setSharedApiClient(api);
    useAppStore.setState({
      authStatus: 'authenticated',
      workspaces: [sampleWorkspace],
      selectedWorkspaceId: 'ws_m5',
      rosterAgents: [...sampleAgents],
      skills: [...sampleSkills],
      scenarios: [builtinScenario],
    });

    const dom = await createDomCtx();
    try {
      await dom.render(
        createElement('div', null, createElement(LeftSidebar), createElement(SettingsView)),
      );

      // Click compact 资产同步 trigger in LeftSidebar footer
      const assetsFooterBtn = dom.container.querySelector('button.sidebar-assets-trigger');
      assert.ok(assetsFooterBtn);
      await dom.click(assetsFooterBtn);

      assert.equal(useAppStore.getState().activeView, 'settings');
      assert.equal(useAppStore.getState().settingsSection, 'assets');
      const viewAssets = dom.container.querySelector('#view-assets');
      assert.ok(viewAssets);
      assert.match(viewAssets.textContent ?? '', /已清洗: allowed-tools, hooks/);

      // Toggle Codex auto-receive switch
      const codexToggle = viewAssets.querySelector(
        'input[aria-label="Codex 默认接收技能"]',
      ) as HTMLInputElement | null;
      assert.ok(codexToggle);
      await dom.click(codexToggle);
      assert.ok(
        calls.some(
          (c) =>
            c.method === 'PUT' &&
            c.url.endsWith('/api/assets/auto-receive') &&
            (c.body as { targetCli?: string; autoSyncSkills?: boolean })?.targetCli === 'codex' &&
            (c.body as { autoSyncSkills?: boolean })?.autoSyncSkills === true,
        ),
      );

      // Click 对比 on drifted Codex cell -> opens ConflictMergeDialog -> manual_merge
      const compareBtn = viewAssets.querySelector('button[aria-label="对比 code-review (Codex)"]');
      assert.ok(compareBtn);
      await dom.click(compareBtn);

      const dialog = dom.container.querySelector('[role="dialog"][aria-modal="true"]');
      assert.ok(dialog);
      assert.match(dialog.textContent ?? '', /中央资产库/);
      assert.match(dialog.textContent ?? '', /外部工具文件/);
      assert.match(dialog.textContent ?? '', /# External Codex Edit/);

      const mergeArea = dialog.querySelector(
        'textarea[aria-label="手动合并内容"]',
      ) as HTMLTextAreaElement;
      await dom.setInputValue(mergeArea, '# Merged Review Rules');
      const manualMergeBtn = Array.from(dialog.querySelectorAll('button')).find((b) =>
        b.textContent?.includes('手动合并后同步'),
      );
      assert.ok(manualMergeBtn);
      await dom.click(manualMergeBtn);

      assert.ok(
        calls.some(
          (c) =>
            c.method === 'POST' &&
            c.url.endsWith('/api/assets/resolve-conflict') &&
            (c.body as { resolution?: string; mergedContent?: string })?.resolution ===
              'manual_merge' &&
            (c.body as { mergedContent?: string })?.mergedContent === '# Merged Review Rules',
        ),
      );

      // Open BackupsPopover & restore snapshot
      const backupToggleBtn = Array.from(viewAssets.querySelectorAll('button')).find((b) =>
        b.textContent?.includes('回滚快照 (1/30)'),
      );
      assert.ok(backupToggleBtn);
      await dom.click(backupToggleBtn);

      const restoreBtn = Array.from(viewAssets.querySelectorAll('button')).find((b) =>
        b.textContent?.includes('恢复此快照'),
      );
      assert.ok(restoreBtn);
      await dom.click(restoreBtn);
      const confirmRestoreBtn = Array.from(viewAssets.querySelectorAll('button')).find((b) =>
        b.textContent?.includes('确认恢复'),
      );
      assert.ok(confirmRestoreBtn);
      await dom.click(confirmRestoreBtn);

      assert.ok(
        calls.some(
          (c) =>
            c.method === 'POST' &&
            c.url.endsWith(`/api/assets/backups/${initialBackups[0]!.backupId}/restore`),
        ),
      );
    } finally {
      await dom.cleanup();
    }
  });

  it('validates MCP envKeys (zero plaintext secrets), checks Memory guardrails + @AGENTS.md bridge, and performs Scenario CRUD + promote-skill', async () => {
    const calls: Array<{ method: string; url: string; body?: unknown }> = [];
    let mcpServers = [...initialMcpServers];
    let memoryBlocks = [...initialMemoryBlocks];
    let scenarios = [builtinScenario];
    let agents = [...sampleAgents];

    const api = new ApiClient({
      baseUrl: 'http://127.0.0.1:4123',
      getToken: () => 'tok_m5',
      fetchImpl: async (url, init) => {
        const method = init?.method ?? 'GET';
        const body = typeof init?.body === 'string' ? JSON.parse(init.body) : undefined;
        calls.push({ method, url, body });

        if (url.endsWith('/api/assets/overview')) {
          return makeJsonResponse(200, {
            skillsMatrix: { rows: [...initialMatrixRows], settings: [...baseSyncSettings], guardrails: [] },
            mcp: { servers: mcpServers, statuses: [...initialMcpStatuses], syncRecords: [] },
            memory: { blocks: memoryBlocks, syncRecords: [], warnings: [] },
            backups: [],
          });
        }
        if (url.endsWith('/api/assets/mcp') && method === 'GET') {
          return makeJsonResponse(200, {
            servers: mcpServers,
            statuses: [...initialMcpStatuses],
            syncRecords: [],
          });
        }
        if (url.endsWith('/api/assets/mcp') && method === 'POST') {
          const b = body as Record<string, unknown>;
          const created: McpAssetServer = {
            id: 'mcp_created',
            name: String(b['name']),
            transport: b['transport'] as McpAssetServer['transport'],
            command: (b['command'] as string | null) ?? null,
            args: (b['args'] as string[]) ?? [],
            url: (b['url'] as string | null) ?? null,
            envKeys: (b['envKeys'] as string[]) ?? [],
            bearerTokenEnvVar: (b['bearerTokenEnvVar'] as string | null) ?? null,
            lifecycle: (b['lifecycle'] as McpAssetServer['lifecycle']) ?? 'stateless',
            scope: (b['scope'] as McpAssetServer['scope']) ?? 'global',
            enabled: true,
            createdAt: '2026-12-06T00:00:00.000Z',
            updatedAt: '2026-12-06T00:00:00.000Z',
          };
          mcpServers = [...mcpServers, created];
          return makeJsonResponse(201, { server: created });
        }
        if (url.endsWith('/api/assets/memory') && method === 'GET') {
          return makeJsonResponse(200, { blocks: memoryBlocks, syncRecords: [], warnings: [] });
        }
        if (url.endsWith('/api/assets/memory/sync') && method === 'POST') {
          return makeJsonResponse(200, {
            results: [
              {
                assetKind: 'memory_block',
                assetId: 'mem_global_1',
                targetCli: 'claude-code',
                targetPath: '/repo/m5/CLAUDE.md',
                status: 'synced',
                backupId: null,
                errorMessage: null,
              },
            ],
            conflicts: [],
          });
        }
        if (url.endsWith('/api/scenarios') && method === 'POST') {
          const b = body as Record<string, unknown>;
          const created: ScenarioProfile = {
            id: 'sc_custom_1',
            name: String(b['name']),
            description: String(b['description'] ?? ''),
            workspaceId: null,
            preferredDomain: (b['preferredDomain'] as ScenarioProfile['preferredDomain']) ?? 'engineering',
            defaultRoleId: (b['defaultRoleId'] as string | null) ?? null,
            memoryBlockIds: (b['memoryBlockIds'] as string[]) ?? [],
            mcpMounts: (b['mcpMounts'] as ScenarioProfile['mcpMounts']) ?? [],
            roleSkillGrants: (b['roleSkillGrants'] as ScenarioProfile['roleSkillGrants']) ?? [],
            isolationMode: (b['isolationMode'] as ScenarioProfile['isolationMode']) ?? 'worktree',
            modelOverride: (b['modelOverride'] as string | null) ?? null,
            effortOverride: (b['effortOverride'] as ScenarioProfile['effortOverride']) ?? null,
            autoApprovePlans: Boolean(b['autoApprovePlans']),
            isBuiltin: false,
            createdAt: '2026-12-06T00:00:00.000Z',
            updatedAt: '2026-12-06T00:00:00.000Z',
          };
          scenarios = [...scenarios, created];
          return makeJsonResponse(201, { scenario: created });
        }
        if (url.endsWith('/api/scenarios/sc_custom_1/promote-skill') && method === 'POST') {
          const promotedAgent: RosterAgent = {
            ...agents[1]!,
            skillIds: ['sk_review'],
          };
          agents = [agents[0]!, promotedAgent];
          const updatedScen = scenarios.find((s) => s.id === 'sc_custom_1') ?? null;
          return makeJsonResponse(200, { role: promotedAgent, scenario: updatedScen });
        }
        if (url.endsWith('/api/scenarios/sc_custom_1') && method === 'DELETE') {
          scenarios = scenarios.filter((s) => s.id !== 'sc_custom_1');
          return makeJsonResponse(200, { deletedId: 'sc_custom_1' });
        }
        if (url.endsWith('/api/skills') && method === 'GET') {
          return makeJsonResponse(200, { skills: [...sampleSkills] });
        }
        return makeJsonResponse(200, {});
      },
    });

    setSharedApiClient(api);
    useAppStore.setState({
      authStatus: 'authenticated',
      activeView: 'settings',
      settingsSection: 'assets',
      workspaces: [sampleWorkspace],
      selectedWorkspaceId: 'ws_m5',
      rosterAgents: agents,
      skills: [...sampleSkills],
      scenarios,
    });
    useAssetScenarioStore.setState({ scenarios });

    const dom = await createDomCtx();
    try {
      await dom.render(createElement(SettingsView));

      // 1. Switch to MCP Hub tab & enforce env-var-name validation
      const mcpTabBtn = Array.from(dom.container.querySelectorAll('[role="tab"]')).find((t) =>
        t.textContent?.includes('MCP Hub'),
      );
      assert.ok(mcpTabBtn);
      await dom.click(mcpTabBtn);
      assert.match(dom.container.textContent ?? '', /仅保存环境变量名，绝不落盘明文密钥/);

      const addMcpBtn = Array.from(dom.container.querySelectorAll('button')).find((b) =>
        b.textContent?.includes('新增 MCP 服务'),
      );
      assert.ok(addMcpBtn);
      await dom.click(addMcpBtn);

      const mcpForm = dom.container.querySelector('#mcp-asset-form') as HTMLFormElement;
      const mcpNameInput = dom.container.querySelector('#mcp-name-input') as HTMLInputElement;
      const mcpCmdInput = dom.container.querySelector('#mcp-command-input') as HTMLInputElement;
      const mcpEnvInput = dom.container.querySelector('#mcp-env-keys-input') as HTMLInputElement;
      await dom.setInputValue(mcpNameInput, 'github_srv');
      await dom.setInputValue(mcpCmdInput, 'npx');
      // Lowercase/plaintext key must be rejected client-side
      await dom.setInputValue(mcpEnvInput, 'sk-invalid-secret');
      await dom.submitForm(mcpForm);
      assert.match(dom.container.textContent ?? '', /仅保存环境变量名/);
      assert.equal(calls.some((c) => c.method === 'POST' && c.url.endsWith('/api/assets/mcp')), false);

      await dom.setInputValue(mcpEnvInput, 'GITHUB_TOKEN');
      await dom.submitForm(mcpForm);
      assert.ok(calls.some((c) => c.method === 'POST' && c.url.endsWith('/api/assets/mcp')));

      // 2. Switch to Memory & Rules tab -> verify live byte/line counters & guardrail badges + @AGENTS.md bridge
      const memTabBtn = Array.from(dom.container.querySelectorAll('[role="tab"]')).find((t) =>
        t.textContent?.includes('记忆与规则'),
      );
      assert.ok(memTabBtn);
      await dom.click(memTabBtn);

      const memEditor = dom.container.querySelector('#mem-block-content') as HTMLTextAreaElement;
      assert.ok(memEditor);
      const longLines = Array.from({ length: 205 }, (_, i) => `Line ${i + 1}`).join('\n');
      await dom.setInputValue(memEditor, longLines);
      assert.match(dom.container.textContent ?? '', /CLAUDE_200_LINES_LIMIT/);
      assert.match(dom.container.textContent ?? '', /CURSOR_MDC_FRONTMATTER/);

      const syncMemBtn = Array.from(dom.container.querySelectorAll('button')).find((b) =>
        b.textContent?.includes('同步当前规则至 6 端'),
      );
      assert.ok(syncMemBtn);
      await dom.click(syncMemBtn);
      assert.ok(
        calls.some(
          (c) =>
            c.method === 'POST' &&
            c.url.endsWith('/api/assets/memory/sync') &&
            (c.body as { injectAgentsBridge?: boolean })?.injectAgentsBridge === true,
        ),
      );

      // 3. Switch to ScenariosView -> verify builtin has no delete button, create custom scenario, promote-skill, delete custom
      await act(async () => {
        useAppStore.getState().setSettingsSection('scenarios');
        await flushMicrotasks();
      });

      assert.equal(
        Array.from(dom.container.querySelectorAll('button')).some((b) =>
          b.textContent?.includes('删除场景'),
        ),
        false,
        'Builtin scenario must not show delete button',
      );

      const newScenBtn = Array.from(dom.container.querySelectorAll('button')).find((b) =>
        b.textContent?.includes('新建业务场景'),
      );
      assert.ok(newScenBtn);
      await dom.click(newScenBtn);

      const scenNameInput = dom.container.querySelector('#scenario-name-input') as HTMLInputElement;
      await dom.setInputValue(scenNameInput, '安全发布评审');

      const addGrantBtn = Array.from(dom.container.querySelectorAll('button')).find((b) =>
        b.textContent?.includes('添加技能授权'),
      );
      assert.ok(addGrantBtn);
      const grantRoleSelect = dom.container.querySelector(
        'select[aria-label="选择被授予技能的角色"]',
      ) as HTMLSelectElement;
      await dom.setSelectValue(grantRoleSelect, 'ag_exec');
      await dom.click(addGrantBtn);

      const createScenBtn = Array.from(dom.container.querySelectorAll('button')).find((b) =>
        b.textContent?.includes('创建业务场景'),
      );
      assert.ok(createScenBtn);
      await dom.click(createScenBtn);
      assert.ok(calls.some((c) => c.method === 'POST' && c.url.endsWith('/api/scenarios')));

      const promoteBtn = Array.from(dom.container.querySelectorAll('button')).find((b) =>
        b.textContent?.includes('提升为角色长期技能'),
      );
      assert.ok(promoteBtn);
      await dom.click(promoteBtn);
      assert.ok(
        calls.some(
          (c) =>
            c.method === 'POST' && c.url.endsWith('/api/scenarios/sc_custom_1/promote-skill'),
        ),
      );
      assert.ok(
        useAppStore.getState().rosterAgents.find((a) => a.id === 'ag_exec')?.skillIds.includes('sk_review'),
      );

      const delScenBtn = Array.from(dom.container.querySelectorAll('button')).find((b) =>
        b.textContent?.includes('删除场景'),
      );
      assert.ok(delScenBtn);
      await dom.click(delScenBtn);
      const confirmDelBtn = Array.from(dom.container.querySelectorAll('button')).find((b) =>
        b.textContent?.trim() === '确认删除',
      );
      assert.ok(confirmDelBtn);
      await dom.click(confirmDelBtn);
      assert.ok(
        calls.some((c) => c.method === 'DELETE' && c.url.endsWith('/api/scenarios/sc_custom_1')),
      );
    } finally {
      await dom.cleanup();
    }
  });

  it('AD-21 & AD-29 UI: withdraws skills from AssetsView and previews MCP AST sync before applying in McpHubTab', async () => {
    const calls: Array<{ method: string; url: string; body?: unknown }> = [];
    const api = new ApiClient({
      baseUrl: 'http://127.0.0.1:4123',
      getToken: () => 'tok_m5',
      fetchImpl: async (url, init) => {
        const method = init?.method ?? 'GET';
        const body = typeof init?.body === 'string' ? JSON.parse(init.body) : undefined;
        calls.push({ method, url, body });

        if (url.endsWith('/api/assets/overview')) {
          return makeJsonResponse(200, {
            skillsMatrix: { rows: [...initialMatrixRows], settings: [...baseSyncSettings], guardrails: [] },
            mcp: {
              servers: [...initialMcpServers],
              statuses: [...initialMcpStatuses],
              syncRecords: [],
            },
            memory: { blocks: [...initialMemoryBlocks], syncRecords: [], warnings: [] },
            backups: [...initialBackups],
          });
        }
        if (url.endsWith('/api/assets/skills/matrix')) {
          return makeJsonResponse(200, {
            rows: [...initialMatrixRows],
            settings: [...baseSyncSettings],
            guardrails: [],
          });
        }
        if (url.endsWith('/api/assets/backups')) {
          return makeJsonResponse(200, { backups: [...initialBackups] });
        }
        if (url.endsWith('/api/assets/skills/withdraw') && method === 'POST') {
          return makeJsonResponse(200, {
            results: [
              {
                skillId: 'sk_review',
                skillName: 'code-review',
                targetCli: 'claude-code',
                targetPath: '/home/.claude/skills/code-review',
                status: 'withdrawn',
                backupId: null,
              },
            ],
            centralIntact: true,
          });
        }
        if (url.endsWith('/api/assets/mcp') && method === 'GET') {
          return makeJsonResponse(200, {
            servers: [...initialMcpServers],
            statuses: [...initialMcpStatuses],
            syncRecords: [],
          });
        }
        if (url.endsWith('/api/assets/mcp/preview') && method === 'POST') {
          return makeJsonResponse(200, {
            targets: [
              {
                targetCli: 'codex',
                targetPath: '/home/.codex/config.toml',
                configFormat: 'toml',
                existed: true,
                hasConflict: false,
                hasChanges: true,
                beforeContent: '# before\n',
                afterContent: '# before\n[mcp_servers.demo_docs]\ncommand = "node"\n',
                beforeSha256: 'aaa',
                afterSha256: 'bbb',
                addedServers: ['demo_docs'],
                updatedServers: [],
                removedServers: [],
                unchangedServers: [],
                conflict: null,
              },
            ],
            hasAnyConflicts: false,
            hasAnyChanges: true,
          });
        }
        if (url.endsWith('/api/assets/mcp/sync') && method === 'POST') {
          return makeJsonResponse(200, { results: [], conflicts: [] });
        }
        return makeJsonResponse(200, {});
      },
    });

    setSharedApiClient(api);
    useAppStore.setState({
      authStatus: 'authenticated',
      activeView: 'settings',
      settingsSection: 'assets',
      workspaces: [sampleWorkspace],
      selectedWorkspaceId: 'ws_m5',
      rosterAgents: [...sampleAgents],
      skills: [...sampleSkills],
      scenarios: [builtinScenario],
    });

    const dom = await createDomCtx();
    try {
      await dom.render(createElement(SettingsView));

      // AD-21: Withdraw skills button in AssetsView
      const withdrawBtn = Array.from(dom.container.querySelectorAll('button')).find((b) =>
        b.textContent?.includes('撤回外部挂载'),
      );
      assert.ok(withdrawBtn);
      await dom.click(withdrawBtn);
      assert.ok(
        calls.some(
          (c) =>
            c.method === 'POST' &&
            c.url.endsWith('/api/assets/skills/withdraw') &&
            Array.isArray((c.body as { targetClis?: unknown[] })?.targetClis) &&
            (c.body as { targetClis: unknown[] }).targetClis.length === 6,
        ),
      );

      // AD-29: Switch to MCP Hub tab -> click 预览同步 -> verify preview modal -> 确认应用同步
      const mcpTabBtn = Array.from(dom.container.querySelectorAll('[role="tab"]')).find((t) =>
        t.textContent?.includes('MCP Hub'),
      );
      assert.ok(mcpTabBtn);
      await dom.click(mcpTabBtn);

      const previewBtn = Array.from(dom.container.querySelectorAll('button')).find((b) =>
        b.textContent?.includes('预览同步'),
      );
      assert.ok(previewBtn);
      await dom.click(previewBtn);

      assert.ok(
        calls.some((c) => c.method === 'POST' && c.url.endsWith('/api/assets/mcp/preview')),
      );
      assert.match(dom.container.textContent ?? '', /MCP AST 同步变更预览/);
      assert.match(dom.container.textContent ?? '', /新增: demo_docs/);

      const applyPreviewBtn = Array.from(dom.container.querySelectorAll('button')).find((b) =>
        b.textContent?.includes('确认应用同步'),
      );
      assert.ok(applyPreviewBtn);
      await dom.click(applyPreviewBtn);
      assert.ok(
        calls.some((c) => c.method === 'POST' && c.url.endsWith('/api/assets/mcp/sync')),
      );
    } finally {
      await dom.cleanup();
    }
  });

  it('enforces zero "沙箱" wording and zero <13px font sizes across M5 components and CSS', () => {
    const clientDir = path.resolve(
      path.dirname(fileURLToPath(import.meta.url)),
      '..',
      '..',
      '..',
      '..',
      'src',
      'client',
    );
    const filesToCheck = [
      'components/settings/AssetsView.tsx',
      'components/settings/SkillsMatrixTab.tsx',
      'components/settings/McpHubTab.tsx',
      'components/settings/MemoryRulesTab.tsx',
      'components/settings/BackupsPopover.tsx',
      'components/settings/ConflictMergeDialog.tsx',
      'components/settings/ScenariosView.tsx',
      'components/views/SettingsView.tsx',
      'components/stream/ScenarioReceiptRail.tsx',
      'components/stream/ReceiptPopover.tsx',
      'components/stream/UnifiedComposer.tsx',
      'components/layout/LeftSidebar.tsx',
      'styles/tokens.css',
      'styles/components.css',
      'styles/workbench.css',
    ];

    for (const rel of filesToCheck) {
      const content = readFileSync(path.join(clientDir, rel), 'utf8');
      assert.equal(content.includes('沙箱'), false, `${rel} must never contain "沙箱"`);
      const pxMatches = content.matchAll(/font-size\s*:\s*['"]?(\d+)px/gi);
      for (const match of pxMatches) {
        const size = Number(match[1]);
        assert.ok(size >= 13, `${rel} has font-size ${size}px < 13px`);
      }
    }
  });
});
