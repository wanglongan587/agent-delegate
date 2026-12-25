import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { describe, it } from 'node:test';
import { fileURLToPath } from 'node:url';
import type { DoctorReport, DriversModelsResponse, RosterAgent } from '@agent-delegate/shared';
import { Window } from 'happy-dom';
import { act, createElement, type ReactElement } from 'react';
import type { Root } from 'react-dom/client';
import { LiveTurnExecutionSpine } from './client/components/stream/LiveTurnExecutionSpine.js';
import { TurnThinkingHeader } from './client/components/stream/TurnThinkingHeader.js';
import { TurnToolGroup } from './client/components/stream/TurnToolGroup.js';
import { SettingsView } from './client/components/views/SettingsView.js';
import { presentExecutionFailure } from './client/lib/engine-availability.js';
import { createAppStore, useAppStore } from './client/stores/app-store.js';
import { createChatStore } from './client/stores/chat-store.js';
import type { RunStreamBuffer } from './client/stores/types.js';

(globalThis as unknown as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

const __filename = fileURLToPath(import.meta.url);
const __dirname = dirname(__filename);
const stylesDir = join(__dirname, '..', 'src', 'client', 'styles');

async function flushMicrotasks(rounds = 6): Promise<void> {
  for (let i = 0; i < rounds; i += 1) {
    await Promise.resolve();
  }
}

interface DomCtx {
  readonly container: HTMLElement;
  render(el: ReactElement): Promise<void>;
  click(target: Element): Promise<void>;
  setSelectValue(target: HTMLSelectElement, value: string): Promise<void>;
  cleanup(): Promise<void>;
}

async function createDomCtx(): Promise<DomCtx> {
  const win = new Window({ url: 'http://127.0.0.1:4123/', width: 1440, height: 900 });
  const keys = [
    'window',
    'document',
    'navigator',
    'HTMLElement',
    'HTMLButtonElement',
    'Element',
    'Node',
    'Event',
    'MouseEvent',
    'KeyboardEvent',
  ] as const;

  const prev = new Map<string, PropertyDescriptor | undefined>();
  for (const key of keys) {
    prev.set(key, Object.getOwnPropertyDescriptor(globalThis, key));
    Object.defineProperty(globalThis, key, {
      value: (win as unknown as Record<string, unknown>)[key],
      configurable: true,
      writable: true,
    });
  }

  const container = win.document.createElement('div');
  win.document.body.appendChild(container);
  const { createRoot } = await import('react-dom/client');
  let root: Root | null = null;

  return {
    container: container as unknown as HTMLElement,
    async render(el: ReactElement) {
      await act(async () => {
        if (root === null) {
          root = createRoot(container as unknown as Element);
        }
        root.render(el);
        await flushMicrotasks();
      });
    },
    async click(target) {
      await act(async () => {
        target.dispatchEvent(
          new win.MouseEvent('click', { bubbles: true, cancelable: true }) as unknown as Event,
        );
        await flushMicrotasks();
      });
    },
    async setSelectValue(target, value) {
      await act(async () => {
        const setter = Object.getOwnPropertyDescriptor(
          win.HTMLSelectElement.prototype,
          'value',
        )?.set;
        setter?.call(target, value);
        target.dispatchEvent(
          new win.Event('change', { bubbles: true }) as unknown as Event,
        );
        await flushMicrotasks();
      });
    },
    async cleanup() {
      await act(async () => {
        root?.unmount();
        root = null;
        await flushMicrotasks(4);
      });
      container.replaceChildren();
      await win.happyDOM.close();
      for (const key of keys) {
        const d = prev.get(key);
        if (d !== undefined) {
          Object.defineProperty(globalThis, key, d);
        } else {
          Reflect.deleteProperty(globalThis, key);
        }
      }
    },
  };
}

describe('Prototype v6 Parity (Settings, Hovers, Thinking, Composer, Typography)', () => {
  it('removes unrounded grey rectangle row hovers on markdown tables, data tables, delegation rows, changed-file rows, filecards, and delivery chips, and preserves popover hover contrast', () => {
    const outputCss = readFileSync(join(stylesDir, 'presence-output.css'), 'utf8');
    const workbenchCss = readFileSync(join(stylesDir, 'workbench.css'), 'utf8');
    const componentsCss = readFileSync(join(stylesDir, 'components.css'), 'utf8');

    assert.equal(
      /\.md-table\s+tbody\s+tr:hover/.test(outputCss),
      false,
      'presence-output.css must not add grey rectangle hover to markdown table rows',
    );
    assert.equal(
      /\.md-table\s+tbody\s+tr:hover/.test(workbenchCss),
      false,
      'workbench.css must not add grey rectangle hover to markdown table rows',
    );
    assert.equal(
      /\.data-table\s+tbody\s+tr:hover/.test(workbenchCss),
      false,
      'workbench.css must not add unrounded grey rectangle hover to data table rows',
    );
    assert.equal(
      /\.delegation-row:hover\s*\{/.test(workbenchCss),
      false,
      'workbench.css must not retain duplicate .delegation-row:hover grey bar',
    );
    assert.equal(
      /\.changed-file-row:hover\s*\{/.test(workbenchCss),
      false,
      'workbench.css must not add grey bar hover to changed-file rows',
    );
    assert.match(
      componentsCss,
      /\.pop-item:hover\s*\{\s*background:\s*var\(--bg-intent-hover\);/,
      'popover item hover must use --bg-intent-hover (not white --bg-subtle)',
    );
    assert.match(
      outputCss,
      /\.center-stream\s+\.delivery-subtask-chip:hover\s*\{[^}]*background:\s*transparent;/s,
      'delivery subtask row hover must stay transparent without an unrounded grey bar',
    );
    assert.match(
      outputCss,
      /\.center-stream\s+\.v6-filecard:hover[\s\S]*background:\s*transparent;/,
      'filecard hover must stay transparent and highlight only its action chip',
    );
  });

  it('aligns borderless sunken chips, clean amber marks, full-width live spine detail, and prototype Settings grid/form styling', () => {
    const shellCss = readFileSync(join(stylesDir, 'presence-shell.css'), 'utf8');
    const navCss = readFileSync(join(stylesDir, 'fix-navigation.css'), 'utf8');
    const outputCss = readFileSync(join(stylesDir, 'presence-output.css'), 'utf8');
    const surfacesCss = readFileSync(join(stylesDir, 'presence-surfaces.css'), 'utf8');
    const composerCss = readFileSync(join(stylesDir, 'fix-composer.css'), 'utf8');
    const threadCss = readFileSync(join(stylesDir, 'fix-thread.css'), 'utf8');

    // Unified cross-platform font stack across app, prototype, and design spec
    assert.match(
      shellCss,
      /--font-sans:\s*"Segoe UI Variable Text",\s*"Segoe UI",\s*-apple-system,\s*BlinkMacSystemFont,\s*"SF Pro Text",\s*"PingFang SC",\s*"Microsoft YaHei UI",\s*sans-serif;/,
    );

    // Borderless sunken .chip + clean round .mark--attend (no Pac-Man clip-path notch)
    assert.match(shellCss, /\.chip\s*\{[^}]*border:\s*none;[^}]*background:\s*var\(--bg-sunken\);/s);
    assert.match(shellCss, /\.mark--attend\s*\{[^}]*background:\s*var\(--sig-attend-dot\);[^}]*clip-path:\s*none;/s);

    // Desktop header matches prototype 64px / 12px 26px
    assert.match(navCss, /\.stage-header,\s*\.center-header\s*\{[^}]*min-height:\s*64px;[^}]*padding:\s*12px\s+26px;/s);

    // Composer: single blue focus halo (no double outline), right soft Agent/Model pill with visible model label, '+' overflow trigger, red stop CTA
    assert.match(
      outputCss,
      /\.center-stream\s+\.composer-shell-main:has\(textarea:focus-visible\)\s*\{[^}]*outline:\s*none;/s,
    );
    assert.match(
      outputCss,
      /\.center-stream\s+\.composer-agent-pill,\s*\.center-stream\s+\.composer-group-mention-pill\s+\.ui-pill-select__trigger\s*\{[^}]*background:\s*var\(--bg-sunken\);/s,
    );
    assert.match(
      outputCss,
      /\.center-stream\s+\.ui-composer-shell__more-trigger\s*\{[^}]*opacity:\s*0\.78;/s,
      'composer "+" overflow trigger must stay subtly visible at rest (opacity: 0.78) for discoverability',
    );
    assert.match(
      outputCss,
      /\.center-stream\s+\.composer-agent-pill\s+\.capsule-model-label\s*\{[^}]*display:\s*inline;/s,
      'composer Agent/Model pill must show the active short model label at desktop widths',
    );
    assert.match(
      composerCss,
      /\.center-stream\s+\.ui-btn\.composer-primary-cta\.composer-stop-cta\s*\{[^}]*background-color:\s*var\(--sig-del\);/s,
    );

    // Thinking trace + full-width live spine detail + 3-column prototype tool row
    assert.match(
      outputCss,
      /\.center-stream\s+\.turn-thinking-body\s*\{[^}]*max-height:\s*220px;[^}]*overflow-y:\s*auto;[^}]*border-left:\s*1px\s+solid\s+var\(--border-hairline\);/s,
    );
    assert.match(
      outputCss,
      /\.v6-agent-turn-head\s*>\s*\.live-turn-spine-wrap\s*\{[^}]*display:\s*contents;/s,
    );
    assert.match(
      outputCss,
      /\.center-stream\s+\.turn-tool-row\s*\{[^}]*display:\s*grid;[^}]*grid-template-columns:\s*auto\s+minmax\(0,\s*1fr\)\s+auto;/s,
    );
    assert.match(
      outputCss,
      /\.center-stream\s+\.live-turn-spine-wrap\s+\.ui-execution-spine__chevron\s*\{[^}]*order:\s*-1;/s,
    );
    assert.match(
      outputCss,
      /\.center-stream\s+\.delivery-ceremony\s*\{[^}]*padding:\s*0;/s,
      'PlanDeliveryCard subtask list must reset review.css padding: 8px 16px so rows align flush with card edges',
    );
    assert.match(
      outputCss,
      /@container\s+reading\s*\(max-width:\s*580px\)\s*\{[\s\S]*?\.center-stream\s+\.center-header-repo,[\s\S]*?display:\s*none;/,
      'narrow desktop split-pane center header must hide repo breadcrumb so thread title stays readable',
    );

    // Settings: no stray border-top above engine cards, prototype 260px roster grid, wrapping meta, full-width planner checkbox field, uniform canvas inputs
    assert.match(surfacesCss, /\.settings-shell\s+\.engine-list\s*\{[^}]*border-top:\s*none;/s);
    assert.match(
      surfacesCss,
      /\.settings-shell\s+\.roster-split-view\s*\{[^}]*grid-template-columns:\s*260px\s+minmax\(0,\s*1fr\);/s,
    );
    assert.match(
      surfacesCss,
      /\.settings-shell\s+\.roster-role-row\s+\.roster-role-row__meta\s*\{[^}]*white-space:\s*normal;/s,
    );
    assert.match(
      surfacesCss,
      /\.settings-shell\s+\.trust-radio__effect\s*\{[^}]*grid-column:\s*auto;/s,
    );
    assert.match(surfacesCss, /\.settings-shell\s+\.roster-planner-field\s*\{[^}]*grid-column:\s*1\s*\/\s*-1;/s);
    assert.match(
      surfacesCss,
      /\.settings-shell\s+\.roster-editor-form\s+\.input[\s\S]*background:\s*var\(--bg-canvas\);/,
    );

    // Borderless prototype plan-output (both awaiting_approval and readonly) & seamless scroll-to-latest hint bar
    assert.match(threadCss, /\.plan-approval-card\s*\{[^}]*background:\s*transparent;[^}]*border:\s*none;/s);
    assert.match(
      threadCss,
      /\.plan-approval-subtask-row,\s*\.plan-approval-card\s+\.delegation-row\s*\{[^}]*padding:\s*12px\s+0;[^}]*border-bottom:\s*1px\s+solid\s+var\(--border-hairline\);/s,
      'interactive awaiting_approval PlanApprovalCard rows must share prototype hairline divider & flush alignment',
    );
    assert.match(threadCss, /\.composer-hint-bar\s*\{[^}]*border-top:\s*none;/s);
  });

  it('eliminates sidebar outer grey ears, white-on-white --bg-subtle consumers, nested live-thinking double border, and unrounded row hovers', () => {
    const shellCss = readFileSync(join(stylesDir, 'presence-shell.css'), 'utf8');
    const outputCss = readFileSync(join(stylesDir, 'presence-output.css'), 'utf8');
    const surfacesCss = readFileSync(join(stylesDir, 'presence-surfaces.css'), 'utf8');
    const workbenchCss = readFileSync(join(stylesDir, 'workbench.css'), 'utf8');
    const componentsCss = readFileSync(join(stylesDir, 'components.css'), 'utf8');
    const reviewCss = readFileSync(join(stylesDir, 'review.css'), 'utf8');
    const roomCss = readFileSync(join(stylesDir, 'room.css'), 'utf8');
    const primitivesCss = readFileSync(join(stylesDir, 'primitives.css'), 'utf8');
    const fixEvidenceCss = readFileSync(join(stylesDir, 'fix-evidence.css'), 'utf8');

    // 1. Sidebar outer .thread-row and .ws-header-row must stay transparent; rounded hover applies to inner target
    assert.match(
      shellCss,
      /\.left-sidebar\s+\.thread-row:hover,\s*\.left-sidebar\s+\.thread-row\.is-active,\s*\.left-sidebar\s+\.thread-row\.is-active:hover\s*\{[^}]*background:\s*transparent;/s,
    );
    assert.match(
      shellCss,
      /\.left-sidebar\s+\.thread-row:not\(\.is-active\):hover\s+\.thread-item[\s\S]*?background:\s*var\(--bg-intent-hover\);/,
    );
    assert.match(
      shellCss,
      /\.left-sidebar\s+\.ws-header-row:hover\s*\{[^}]*background:\s*transparent;/s,
    );
    assert.match(
      shellCss,
      /\.left-sidebar\s+\.ws-header\s*\{[^}]*border-radius:\s*var\(--r-sm\);/s,
    );
    assert.match(
      shellCss,
      /\.left-sidebar\s+\.ws-header-row:hover\s+\.ws-header[\s\S]*?background:\s*var\(--bg-intent-hover\);/,
    );

    // 2. Zero white-on-white var(--bg-subtle) consumers in any stylesheet
    for (const [name, css] of [
      ['workbench.css', workbenchCss],
      ['components.css', componentsCss],
      ['review.css', reviewCss],
      ['room.css', roomCss],
      ['primitives.css', primitivesCss],
      ['fix-evidence.css', fixEvidenceCss],
      ['presence-surfaces.css', surfacesCss],
    ] as const) {
      assert.equal(
        /var\(--bg-subtle\)/.test(css),
        false,
        `${name} must not consume white-on-white var(--bg-subtle)`,
      );
    }

    // 3. Expanded live thinking inside .live-turn-spine-detail must strip duplicate inner left border (declared once)
    const nestedThinkingResetMatches = outputCss.match(
      /\.center-stream\s+\.live-turn-spine-detail\s*>\s*\.turn-thinking-body\s*\{[^}]*border-left:\s*none;/gs,
    );
    assert.equal(
      nestedThinkingResetMatches?.length,
      1,
      'presence-output.css must declare the nested live-thinking border reset exactly once',
    );

    // 4. Touch / coarse pointers must keep workspace + action reachable
    assert.match(
      shellCss,
      /@media\s*\(hover:\s*none\),\s*\(pointer:\s*coarse\)\s*\{[\s\S]*?\.left-sidebar\s+\.ws-hover-actions\s*\{[^}]*opacity:\s*1;[^}]*pointer-events:\s*auto;/s,
    );

    // 5. Remaining row & tab hovers must be rounded or removed (no unrounded grey bars)
    assert.equal(
      /\.wb-source-line:hover/.test(workbenchCss),
      false,
      'workbench.css must not paint an unrounded hover bar on source viewer table rows',
    );
    assert.match(workbenchCss, /\.session-row\s*\{[^}]*border-radius:\s*var\(--r-sm\);/s);
    assert.match(workbenchCss, /\.fe-overview-row\s*\{[^}]*border-radius:\s*var\(--r-xs\);/s);
    assert.match(workbenchCss, /\.fe-row\s*\{[^}]*border-radius:\s*var\(--r-xs\);/s);
    assert.match(
      workbenchCss,
      /\.wb-tab-shell\s*\{[^}]*border-radius:\s*var\(--r-xs\)\s+var\(--r-xs\)\s+0\s+0;/s,
      'workbench file tabs must have rounded top corners on hover matching .v6-ev-tab',
    );
  });

  it('renders SettingsView with strictly 3 text-only prototype tabs and prototype headings across Engines/Roster/General', async () => {
    const sampleDrivers: DriversModelsResponse = {
      probedAt: '2026-12-22T00:00:00.000Z',
      cached: true,
      engines: [
        {
          adapterId: 'claude-code',
          displayName: 'Claude Code',
          executable: true,
          installed: true,
          executablePath: '/usr/bin/claude',
          version: '2.1.0',
          authStatus: 'authenticated',
          credentialSource: null,
          models: ['claude-sonnet-4-5'],
          defaultModel: 'claude-sonnet-4-5',
          modelVariants: {},
          supportedEfforts: ['low', 'medium', 'high'],
          defaultEffort: 'medium',
          supportsManualModel: true,
          configSources: [],
          quota: null,
          probedAt: '2026-12-22T00:00:00.000Z',
          error: null,
        },
      ],
      readonlyIntegrations: [],
    };
    const sampleRole: RosterAgent = {
      id: 'ag_parity',
      displayName: 'Main Planner',
      avatar: null,
      monogram: 'MP',
      domain: 'engineering',
      canDelegate: true,
      specialtySummary: '规划与验收',
      adapterId: 'claude-code',
      model: 'claude-sonnet-4-5',
      reasoningEffort: 'medium',
      personaPrompt: 'Plan cleanly.',
      skillIds: [],
      mcpRefs: [],
      defaultTrustMode: 'sandbox_smart',
      memoPath: '/state/memories/ag_parity.md',
      isBuiltinPreset: true,
      enabled: true,
      defaultStance: 'neutral',
      createdAt: '2026-12-22T00:00:00.000Z',
      updatedAt: '2026-12-22T00:00:00.000Z',
    };

    useAppStore.setState({
      authStatus: 'authenticated',
      activeView: 'settings',
      settingsSection: 'engines',
      driversModels: sampleDrivers,
      rosterAgents: [sampleRole],
      skills: [
        {
          id: 'sk_grilling',
          name: 'grilling',
          description: '压力追问',
          skillMdPath: '/skills/grilling/SKILL.md',
          source: 'builtin',
          originPath: null,
          hasTemplates: false,
          enabled: true,
          createdAt: '2026-12-22T00:00:00.000Z',
          updatedAt: '2026-12-22T00:00:00.000Z',
        },
        {
          id: 'sk_tdd',
          name: 'tdd',
          description: '测试驱动',
          skillMdPath: '/skills/tdd/SKILL.md',
          source: 'builtin',
          originPath: null,
          hasTemplates: false,
          enabled: true,
          createdAt: '2026-12-22T00:00:00.000Z',
          updatedAt: '2026-12-22T00:00:00.000Z',
        },
      ],
      doctorReport: null,
      unsavedDraftSource: null,
    });

    const dom = await createDomCtx();
    try {
      await dom.render(createElement(SettingsView));

      const navButtons = Array.from(dom.container.querySelectorAll('.settings-category-bar button'));
      assert.equal(navButtons.length, 3, 'Settings must expose strictly 3 nav items');
      assert.deepEqual(
        navButtons.map((b) => b.textContent?.trim()),
        ['引擎', '角色工坊', '通用'],
      );
      for (const btn of navButtons) {
        assert.equal(btn.querySelector('svg'), null, 'Prototype settings tabs must be text-only without icons');
      }
      assert.equal(dom.container.querySelector('h2')?.textContent?.trim(), '本地引擎');
      assert.match(dom.container.textContent ?? '', /可接受新任务 · 已登录/);
      const readonlyDetails = dom.container.querySelector('details.v6-engines-readonly-details');
      assert.ok(readonlyDetails, 'Readonly IDE integration probes must collapse cleanly under details');
      assert.equal(readonlyDetails.hasAttribute('open'), false);

      await dom.click(navButtons[1]!);
      assert.equal(dom.container.querySelector('h2')?.textContent?.trim(), '角色工坊');
      const roleMeta = dom.container.querySelector('.roster-role-row__meta');
      assert.ok(roleMeta);
      assert.equal(roleMeta.classList.contains('mono'), false, 'Roster card subtitle must use sans font like prototype');
      assert.ok(dom.container.querySelector('.roster-planner-field'), 'Planner checkbox must sit in full-width grid row');

      // Effort uses prototype <select> to avoid overflowing half-width grid cells
      assert.ok(dom.container.querySelector('select#roster-effort-select'));

      // Exact prototype field order inside #roster-editor-form
      const formLabels = Array.from(
        dom.container.querySelectorAll('#roster-editor-form label'),
      ).map((el) => el.textContent?.trim() ?? '');
      const orderedAnchors = [
        '角色名称',
        '绑定 CLI 引擎',
        '默认模型',
        '推理强度',
        '圆桌默认立场',
        '信任档位',
        '人设（怎么说话、干什么）',
        '备忘（事实性偏好，会注入每轮上下文）',
        '技能',
      ];
      let prevIdx = -1;
      for (const anchor of orderedAnchors) {
        const idx = formLabels.indexOf(anchor);
        assert.ok(idx > prevIdx, `Expected label "${anchor}" after index ${prevIdx}, got ${idx} in ${JSON.stringify(formLabels)}`);
        prevIdx = idx;
      }

      // Prototype inline toggle skill chips
      const skillChips = Array.from(dom.container.querySelectorAll('.roster-skill-toggle'));
      assert.equal(skillChips.length, 2);
      assert.equal(skillChips[0]?.getAttribute('aria-pressed'), 'false');
      await dom.click(skillChips[0]!);
      assert.equal(skillChips[0]?.getAttribute('aria-pressed'), 'true');
      assert.equal(skillChips[0]?.classList.contains('is-on'), true);
      assert.ok(skillChips[0]?.querySelector('svg'));

      // Advanced delegation/routing settings start collapsed with live summary
      const advancedDetails = dom.container.querySelector('details.roster-advanced-details') as HTMLDetailsElement | null;
      assert.ok(advancedDetails);
      assert.equal(advancedDetails.open, false);
      assert.match(advancedDetails.querySelector('summary')?.textContent ?? '', /委派与高级配置/);
      assert.match(advancedDetails.querySelector('summary')?.textContent ?? '', /可担任 Planner/);

      // Switching Planner role to an engine without MCP auto-opens advanced details
      await dom.setSelectValue(
        dom.container.querySelector('#roster-adapter-select') as HTMLSelectElement,
        'pi',
      );
      assert.equal(advancedDetails.open, true);
      assert.ok(dom.container.querySelector('#roster-planner-incompat-warning'));

      // Reset draft before switching away from Roster tab (unsaved guard stays active while dirty)
      const resetBtn = dom.container.querySelector('#btn-roster-reset-draft');
      assert.ok(resetBtn);
      await dom.click(resetBtn);

      await dom.click(navButtons[2]!);
      assert.equal(dom.container.querySelector('h2')?.textContent?.trim(), '通用');
      assert.match(dom.container.textContent ?? '', /低频设置放这里，不占首屏/);
    } finally {
      await dom.cleanup();
    }
  });

  it('renders TurnThinkingHeader and TurnToolGroup with unified left-chevron prototype progress-row grammar', async () => {
    const dom = await createDomCtx();
    try {
      await dom.render(
        createElement(
          'div',
          null,
          createElement(TurnThinkingHeader, {
            turnKey: 'parity-turn',
            isRunning: false,
            thinkingText: 'Line 1\nLine 2\nLine 3',
            durationMs: 14_000,
          }),
          createElement(TurnToolGroup, {
            turnKey: 'parity-tools',
            isRunning: false,
            items: [
              {
                toolCallId: 'tc_1',
                toolName: 'read',
                category: 'read',
                summary: 'src/engine/parser.ts',
                targetPaths: ['src/engine/parser.ts'],
                isError: false,
                status: 'finished',
              },
            ],
          }),
        ),
      );

      const thinkBtn = dom.container.querySelector('button.turn-thinking-header')!;
      assert.ok(thinkBtn);
      assert.match(thinkBtn.textContent ?? '', /思考过程 · 用时 14s/);
      assert.equal(thinkBtn.getAttribute('aria-expanded'), 'false');
      assert.equal(dom.container.querySelector('.turn-thinking-body'), null);

      const toolToggle = dom.container.querySelector('button.turn-tool-group-toggle')!;
      assert.ok(toolToggle);
      assert.ok(
        toolToggle.firstElementChild?.classList.contains('turn-thinking-chev'),
        'TurnToolGroup must place rotating chevron on the left like prototype .progress-row',
      );
      assert.equal(toolToggle.getAttribute('aria-expanded'), 'false');

      await dom.click(thinkBtn);
      assert.equal(thinkBtn.getAttribute('aria-expanded'), 'true');
      assert.match(dom.container.querySelector('.turn-thinking-body')?.textContent ?? '', /Line 1/);

      await dom.click(toolToggle);
      assert.equal(toolToggle.getAttribute('aria-expanded'), 'true');
      assert.equal(dom.container.querySelector('.turn-tool-row-name')?.textContent?.trim(), 'Read');
      assert.equal(dom.container.querySelector('.turn-tool-row-file')?.textContent?.trim(), 'src/engine/parser.ts');
      assert.equal(dom.container.querySelector('.turn-tool-row-state.is-ok')?.textContent?.trim(), 'ok');
    } finally {
      await dom.cleanup();
    }
  });

  it('expands LiveTurnExecutionSpine thinking trace directly inside .live-turn-spine-detail without nested thinking wrappers', async () => {
    const liveStream: RunStreamBuffer = {
      runId: 'run_live_parity',
      sessionId: 'sess_live_parity',
      channelId: 'ch_1',
      workspaceId: 'ws_1',
      status: 'running',
      startedAt: new Date(Date.now() - 4000).toISOString(),
      finishedAt: null,
      text: '',
      thinking: 'Checking parser newline normalization',
      toolCalls: [],
      inspectedFiles: [],
      usage: null,
      errorMessage: null,
      failureReason: null,
    };

    const dom = await createDomCtx();
    try {
      await dom.render(
        createElement(LiveTurnExecutionSpine, {
          stream: liveStream,
          thinkingText: liveStream.thinking,
          onOpenSystemLog: () => {},
        }),
      );

      const toggle = dom.container.querySelector('button.ui-execution-spine')!;
      assert.ok(toggle);
      assert.equal(dom.container.querySelector('.live-turn-spine-detail'), null);

      await dom.click(toggle);
      const detail = dom.container.querySelector('.live-turn-spine-detail');
      assert.ok(detail, 'clicking live execution spine must reveal .live-turn-spine-detail');
      const body = detail.querySelector(':scope > .turn-thinking-body');
      assert.ok(body, 'thinking text must render as direct child .turn-thinking-body inside .live-turn-spine-detail');
      assert.match(body.textContent ?? '', /Checking parser newline normalization/);
    } finally {
      await dom.cleanup();
    }
  });

  it('strips Windows workspace root from live tool paths, avoids duplicate "Read Read", and counts pending-arg calls accurately', async () => {
    const dom = await createDomCtx();
    try {
      await dom.render(
        createElement(TurnToolGroup, {
          turnKey: 'live-win-tools',
          isRunning: true,
          effectiveRoot: 'C:\\Users\\tester\\demo-repo',
          items: [
            {
              toolCallId: 'tc_1',
              toolName: 'Read',
              category: 'read',
              summary: 'C:\\Users\\tester\\demo-repo\\src\\parser.ts',
              targetPaths: ['C:\\Users\\tester\\demo-repo\\src\\parser.ts'],
              isError: false,
              status: 'finished',
            },
            {
              toolCallId: 'tc_2',
              toolName: 'Read',
              category: 'read',
              summary: 'c:\\users\\tester\\demo-repo\\src\\render.ts',
              targetPaths: ['c:\\users\\tester\\demo-repo\\src\\render.ts'],
              isError: false,
              status: 'finished',
            },
            {
              toolCallId: 'tc_3',
              toolName: 'Read',
              category: 'read',
              summary: 'Read',
              isError: false,
              status: 'running',
            },
          ],
        }),
      );

      const toggleText = dom.container.querySelector('button.turn-tool-group-toggle')?.textContent ?? '';
      assert.match(toggleText, /正在读取 3 个文件…/, 'pending-arg Read call must be counted alongside resolved targetPaths');

      const fileButtons = Array.from(dom.container.querySelectorAll('.turn-tool-row-file')).map((el) =>
        el.textContent?.trim(),
      );
      assert.deepEqual(fileButtons, ['src/parser.ts', 'src/render.ts']);

      const pendingArgs = dom.container.querySelector('.turn-tool-row-args')?.textContent?.trim();
      assert.equal(pendingArgs, '参数不可用', 'pending tool call without args must render explicit unavailable hint instead of repeating toolName or bare ellipsis');
    } finally {
      await dom.cleanup();
    }
  });

  it('classifies Claude Code invalid-model error as model_access and syncs rosterAgents on cold-boot doctor completion', async () => {
    const presentation = presentExecutionFailure(
      "There's an issue with the selected model (claude-sonnet-4-5). It may not exist or you may not have access to it.",
      'claude-code',
      null,
    );
    assert.equal(presentation.category, 'model_access');
    assert.equal(presentation.action, 'switch_model');

    const disabledPreset: RosterAgent = {
      id: 'preset_main_planner',
      displayName: 'Main Planner',
      avatar: null,
      monogram: 'MP',
      domain: 'engineering',
      canDelegate: true,
      specialtySummary: '规划',
      adapterId: 'claude-code',
      model: null,
      reasoningEffort: 'medium',
      personaPrompt: 'Plan',
      skillIds: [],
      mcpRefs: [],
      defaultTrustMode: 'sandbox_smart',
      memoPath: '/tmp/mp.md',
      isBuiltinPreset: true,
      enabled: false,
      defaultStance: 'neutral',
      createdAt: '2026-12-23T00:00:00.000Z',
      updatedAt: '2026-12-23T00:00:00.000Z',
    };
    const enabledPreset: RosterAgent = { ...disabledPreset, enabled: true, model: 'MiniMax-M4' };
    const doctorReady: DoctorReport = {
      ok: true,
      scannedAt: '2026-12-23T00:00:01.000Z',
      host: {
        platform: 'win32',
        arch: 'x64',
        release: '10.0',
        nodeVersion: 'v22.0.0',
        isWsl: false,
      },
      supervisorBackend: 'process_group',
      sqliteWal: true,
      stateDir: '/tmp/state',
      git: {
        installed: true,
        executablePath: '/usr/bin/git',
        version: '2.47.0',
      },
      adapters: [
        {
          adapterId: 'claude-code',
          installed: true,
          executablePath: '/usr/bin/claude',
          version: '2.1.0',
          authStatus: 'authenticated',
          availableModels: ['MiniMax-M4'],
          capabilities: {
            interactiveApproval: true,
            mcpStreamableHttp: true,
            mcpStdio: true,
            persistentProcess: true,
          },
        },
      ],
      readyAdapterCount: 1,
      totalAdapterCount: 1,
    };

    let rosterFetchCount = 0;
    let resolveDoctor!: (report: DoctorReport) => void;
    const doctorPromise = new Promise<DoctorReport>((resolve) => {
      resolveDoctor = resolve;
    });

    const store = createAppStore({
      getApiClient: () =>
        ({
          getDoctor: () => doctorPromise,
          scanDoctor: async () => doctorReady,
          getHealth: async () => ({
            status: 'ok',
            pid: 1,
            startedAt: '2026-12-23T00:00:00.000Z',
            uptimeMs: 100,
            latestSeqId: 0,
            activeRuns: 0,
          }),
          getRuntimeStatus: async () => ({
            status: 'ok',
            pid: 1,
            startedAt: '2026-12-23T00:00:00.000Z',
            uptimeMs: 100,
            latestSeqId: 0,
            activeRuns: 0,
            activePlanRuns: 0,
            quota: null,
          }),
          listWorkspaces: async () => ({ workspaces: [] }),
          listRosterAgents: async () => {
            rosterFetchCount += 1;
            return { agents: rosterFetchCount === 1 ? [disabledPreset] : [enabledPreset] };
          },
          listSkills: async () => ({ skills: [] }),
          listPermissions: async () => ({ requests: [] }),
        }) as unknown as ReturnType<Parameters<typeof createAppStore>[0]['getApiClient']>,
    });

    await store.getState().loadInitialData();
    assert.equal(store.getState().rosterAgents[0]?.enabled, false);

    resolveDoctor(doctorReady);
    await flushMicrotasks(10);
    assert.equal(
      store.getState().rosterAgents[0]?.enabled,
      true,
      'cold-boot getDoctor completion must refresh rosterAgents once startup preset rebind commits',
    );
  });

  it('fixes E2E visual parity regressions: closed evidence toggle hover, inline file links, monogram nowrap, starter top alignment, evidence tabs scrollbar, and borderless palette focus', () => {
    const outputCss = readFileSync(join(stylesDir, 'presence-output.css'), 'utf8');
    const surfacesCss = readFileSync(join(stylesDir, 'presence-surfaces.css'), 'utf8');
    const overlaysCss = readFileSync(join(stylesDir, 'fix-overlays.css'), 'utf8');
    const threadCss = readFileSync(join(stylesDir, 'fix-thread.css'), 'utf8');

    assert.match(
      outputCss,
      /\.btn\.v6-ev-toggle-btn\.is-closed:hover:not\(:disabled\)[\s\S]*?background:\s*var\(--bg-intent-hover\);[\s\S]*?color:\s*var\(--text-primary\);/,
    );
    assert.match(
      outputCss,
      /\.center-stream\s+\.markdown-view\s+\.codex-file-link\s*\{[^}]*display:\s*inline;/s,
    );
    assert.match(
      outputCss,
      /\.center-stream\s+\.stream-inner--empty\s*\{[^}]*justify-content:\s*flex-start;/s,
    );
    assert.match(
      surfacesCss,
      /\.v6-ev-tabs\s*\{[^}]*overflow-y:\s*hidden;[^}]*scrollbar-width:\s*none;/s,
    );
    assert.match(
      threadCss,
      /\.v6-byline-mono\s*\{[^}]*min-width:\s*25px;[^}]*white-space:\s*nowrap;/s,
    );
    assert.match(
      overlaysCss,
      /\.ui-command-input:focus-visible,\s*\.palette-input:focus-visible\s*\{[^}]*outline:\s*none;/s,
    );
  });

  it('keeps completed TurnToolGroup labels stable during post-tool thinking and formats MCP tool names cleanly', async () => {
    const dom = await createDomCtx();
    try {
      await dom.render(
        createElement(TurnToolGroup, {
          turnKey: 'finished-tools-while-thinking',
          isRunning: true,
          items: [
            {
              toolCallId: 'tc_r1',
              toolName: 'Read',
              category: 'read',
              summary: 'src/parser.mjs',
              targetPaths: ['src/parser.mjs'],
              isError: false,
              status: 'finished',
            },
            {
              toolCallId: 'tc_mcp1',
              toolName: 'mcp__agent_delegate__list_roster_agents',
              category: 'mcp',
              summary: 'mcp__agent_delegate__list_roster_agents',
              isError: false,
              status: 'finished',
            },
          ],
        }),
      );

      const toggle = dom.container.querySelector('button.turn-tool-group-toggle')!;
      const label = toggle.textContent ?? '';
      assert.match(label, /已读取 1 个文件/);
      assert.match(label, /1 次工具调用/);
      assert.doesNotMatch(label, /正在/, 'all-finished tool group must never revert to 正在…');

      if (toggle.getAttribute('aria-expanded') !== 'true') {
        await dom.click(toggle);
      }
      const names = Array.from(dom.container.querySelectorAll('.turn-tool-row-name')).map((el) =>
        el.textContent?.trim(),
      );
      assert.deepEqual(names, ['Read', 'list_roster_agents']);
    } finally {
      await dom.cleanup();
    }
  });

  it('backfills adapterId from run.starting/run.failed and prunes orphan failed live stream on session retry', () => {
    const chatStore = createChatStore({
      getApiClient: () => ({}) as unknown as ReturnType<Parameters<typeof createChatStore>[0]['getApiClient']>,
    });

    chatStore.getState().handleDomainEvent({
      seq_id: 1,
      event_type: 'run.starting',
      workspace_id: 'ws_1',
      channel_id: 'ch_room',
      run_id: 'run_fail_1',
      created_at: '2026-12-23T00:00:00.000Z',
      payload: {
        runId: 'run_fail_1',
        sessionId: 'grp_ch_room_ag1_opencode',
        adapterId: 'opencode',
        status: 'starting',
      },
    });
    // Failure occurs before agent.turn_started is ever emitted
    chatStore.getState().handleDomainEvent({
      seq_id: 2,
      event_type: 'agent.turn_failed',
      workspace_id: 'ws_1',
      channel_id: 'ch_room',
      run_id: 'run_fail_1',
      created_at: '2026-12-23T00:00:01.000Z',
      payload: {
        runId: 'run_fail_1',
        sessionId: 'grp_ch_room_ag1_opencode',
        message: 'OpenCode server error',
        reason: 'error',
      },
    });

    const failedBuf = chatStore.getState().liveStreamsByRunId['run_fail_1'];
    assert.ok(failedBuf);
    assert.equal(failedBuf.adapterId, 'opencode', 'adapterId must be populated from run.starting');
    assert.equal(failedBuf.status, 'failed');

    // Retry starts on same sessionId -> orphan failed stream card must be pruned immediately
    chatStore.getState().handleDomainEvent({
      seq_id: 3,
      event_type: 'run.starting',
      workspace_id: 'ws_1',
      channel_id: 'ch_room',
      run_id: 'run_retry_2',
      created_at: '2026-12-23T00:00:02.000Z',
      payload: {
        runId: 'run_retry_2',
        sessionId: 'grp_ch_room_ag1_opencode',
        adapterId: 'opencode',
        status: 'starting',
      },
    });
    assert.equal(
      chatStore.getState().liveStreamsByRunId['run_fail_1'],
      undefined,
      'retry run.starting on same session must prune prior failed live stream',
    );
  });

  it('auto-dismisses no-roundtable toast on group channel.created and preserves table/evidence/delivery visual parity CSS', () => {
    const store = createAppStore({
      getApiClient: () => ({}) as unknown as ReturnType<Parameters<typeof createAppStore>[0]['getApiClient']>,
    });
    store.getState().pushNotification('info', '这个工作区还没有圆桌', '测试提示');
    assert.equal(store.getState().notifications.length, 1);

    store.getState().handleDomainEvent({
      seq_id: 10,
      event_type: 'channel.created',
      workspace_id: 'ws_1',
      channel_id: 'ch_group_new',
      run_id: null,
      created_at: '2026-12-23T00:00:00.000Z',
      payload: { channel: { id: 'ch_group_new', workspaceId: 'ws_1', type: 'group', title: '圆桌' } },
    });
    assert.equal(
      store.getState().notifications.length,
      0,
      'creating a group channel must immediately dismiss stale no-roundtable toast',
    );

    const outputCss = readFileSync(join(stylesDir, 'presence-output.css'), 'utf8');
    const surfacesCss = readFileSync(join(stylesDir, 'presence-surfaces.css'), 'utf8');
    const workbenchCss = readFileSync(join(stylesDir, 'workbench.css'), 'utf8');

    assert.match(
      outputCss,
      /\.center-stream\s+\.md-table:has\(>\s*thead\s*>\s*tr\s*>\s*th:nth-child\(3\):last-child\)\s+:is\(th,\s*td\):first-child\s*\{[^}]*width:\s*25%;/s,
      '25%/37% table width hints must be scoped to 3-column tables so 4+ column tables are not crushed',
    );
    assert.match(
      outputCss,
      /\.center-stream\s+\.delivery-subtask-chip\[data-status='done'\]\s+\.delivery-subtask-check\s*\{[^}]*background:\s*var\(--sig-add\);/s,
      'completed delivery subtask chip must use prototype solid green circle',
    );
    assert.match(
      workbenchCss,
      /\.diff-file-path-btn\s*\{[^}]*gap:\s*0;/s,
      'diff file path button must not insert a 6px space between directory and filename',
    );
    assert.match(
      surfacesCss,
      /\.v6-dag-node-top\s+\.diffnum\s*\{[^}]*white-space:\s*nowrap;/s,
      'DAG diffnum badge must stay on a single line',
    );
  });
});
