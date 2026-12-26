import {
  Cpu,
  FolderGit2,
  GitBranch,
  Layers,
  RotateCcw,
  SlidersHorizontal,
  Terminal,
} from 'lucide-react';
import { type ReactElement, useCallback, useEffect, useMemo, useState } from 'react';
import { Badge } from './Badge.js';
import { Button } from './Button.js';
import { CommandDialog, type CommandGroup } from './CommandDialog.js';
import {
  ComposerShell,
  type ComposerActionItem,
  type ComposerOverflowReport,
} from './ComposerShell.js';
import { DiffStatBadge } from './DiffStatBadge.js';
import { Drawer } from './Drawer.js';
import { EllipsisText } from './EllipsisText.js';
import { EmptyState } from './EmptyState.js';
import { ExecutionSpine } from './ExecutionSpine.js';
import { MarkdownView } from './MarkdownView.js';
import { Modal } from './Modal.js';
import { PillSelect, type PillSelectOption } from './PillSelect.js';
import { Popover } from './Popover.js';
import { PresenceMark } from './PresenceMark.js';
import { ResizableSplit } from './ResizableSplit.js';
import { SegmentedTabs } from './SegmentedTabs.js';
import { Surface } from './Surface.js';

type PreviewTheme = 'dark' | 'light';
type DiffModeTab = 'unified' | 'split' | 'subtask';

const MODEL_OPTIONS: readonly PillSelectOption[] = [
  { value: 'claude-sonnet-4-5', label: 'Claude Sonnet 4.5', meta: '200k' },
  {
    value: 'claude-opus-long',
    label: 'Claude Opus 4.5 · 超长上下文与代码审阅专用配置名称',
    meta: '1M',
  },
  { value: 'gpt-5.3-codex', label: 'GPT-5.3 Codex', meta: '192k' },
  { value: 'gemini-2.5-pro', label: 'Gemini 2.5 Pro', meta: '1M' },
  { value: 'local-offline', label: 'Offline Runner', meta: '未启动', disabled: true },
];

const EFFORT_OPTIONS: readonly PillSelectOption[] = [
  { value: 'low', label: '推理: 低', meta: 'Fast' },
  { value: 'medium', label: '推理: 标准', meta: 'Default' },
  { value: 'high', label: '推理: 深度', meta: 'Deep' },
];

const PREVIEW_COMMAND_GROUPS: readonly CommandGroup[] = [
  {
    id: 'attend',
    heading: '待你裁决 (1)',
    items: [
      {
        id: 'cmd:approve-plan',
        label: '批准主架构重构计划 · agent-delegate',
        meta: '阻塞中',
        shortcut: '↵',
      },
    ],
  },
  {
    id: 'actions',
    heading: '工作台动作',
    items: [
      {
        id: 'cmd:toggle-diff',
        label: '切换右侧 Diff 审阅面板',
        shortcut: '⌘\\',
      },
      {
        id: 'cmd:toggle-sidebar',
        label: '折叠或展开左侧会话树',
        shortcut: '⌘B',
      },
      {
        id: 'cmd:restore-snapshot',
        label: '回滚至上一工作树快照',
        disabled: true,
        disabledReason: '当前工作树尚无历史快照记录',
      },
    ],
  },
];

const SAMPLE_MARKDOWN = [
  '已对齐 **4 级不透明背景海拔** 与同心圆角推导公式 `R_outer = R_inner + Padding`：',
  '',
  '| 海拔层级 | Dark Token | Light Token | 职责边界 |',
  '| :--- | :--- | :--- | :--- |',
  '| `Canvas` | `#0B0C0E` | `#FAFAFB` | 中央无框排版流与代码底画布 |',
  '| `Sidebar` | `#111215` | `#F3F4F6` | 左栏会话树与右侧按需审阅台 |',
  '| `Surface` | `#17181C` | `#FFFFFF` | 输入指挥舱与人类阻塞审批卡 |',
  '| `Overlay` | `#1E2025` | `#FFFFFF` | 命令面板与局部锚定浮层 |',
  '',
  '```ts',
  '// 同心圆角公式：外圆角 = 内圆角 + 实际内距（确保注释对比度 >= 4.5:1）',
  "const RADIUS_MODE = 'concentric';",
  'export function computeConcentricOuter(innerPx: number, paddingPx = 6): number {',
  '  return innerPx + paddingPx;',
  '}',
  '```',
  '',
  '本地图像解耦回调验证： ![架构图](docs/architecture-diagram.png) · 点击路径芯片 `packages/web/src/client/styles/tokens.css`',
].join('\n');

function readInitialUrlParam(name: string): string | null {
  if (typeof globalThis.window === 'undefined') {
    return null;
  }
  return new URLSearchParams(globalThis.window.location.search).get(name);
}

export function KitchenSinkPreview(): ReactElement {
  const [theme, setTheme] = useState<PreviewTheme>(() => {
    const fromUrl = readInitialUrlParam('theme');
    if (fromUrl === 'light' || fromUrl === 'dark') {
      return fromUrl;
    }
    if (typeof globalThis.document !== 'undefined') {
      const current = globalThis.document.documentElement.getAttribute('data-theme');
      if (current === 'light' || current === 'dark') {
        return current;
      }
    }
    return 'dark';
  });

  const initialOverlay = readInitialUrlParam('overlay');
  const [model, setModel] = useState<string>('claude-sonnet-4-5');
  const [effort, setEffort] = useState<string>('medium');
  const [draft, setDraft] = useState<string>(
    '检查 packages/web/src/client/components/ui 下全部 10 个无业务原子原语的光学边界与键盘可达性。',
  );
  const [streaming, setStreaming] = useState<boolean>(false);
  const [overflowDraft, setOverflowDraft] = useState<string>(
    '五动作溢出回归示例：A1、A2 常驻，A3 与 A4 进入「更多」菜单，停止按钮常驻右侧，只读分支不计动作预算。',
  );
  const [overflowStreaming, setOverflowStreaming] = useState<boolean>(true);
  const [overflowCounts, setOverflowCounts] = useState<{
    readonly a1: number;
    readonly a2: number;
    readonly a3: number;
    readonly a4: number;
    readonly stop: number;
  }>({ a1: 0, a2: 0, a3: 0, a4: 0, stop: 0 });
  const [overflowReport, setOverflowReport] = useState<ComposerOverflowReport | null>(null);
  const [diffMode, setDiffMode] = useState<DiffModeTab>('unified');
  const [diffActive, setDiffActive] = useState<boolean>(true);
  const [spineExpanded, setSpineExpanded] = useState<boolean>(false);
  const [splitWidth, setSplitWidth] = useState<number>(260);
  const [popoverOpen, setPopoverOpen] = useState<boolean>(initialOverlay === 'popover');
  const [commandOpen, setCommandOpen] = useState<boolean>(initialOverlay === 'command');
  const [commandQuery, setCommandQuery] = useState<string>('');
  const [activeCommandId, setActiveCommandId] = useState<string | null>('cmd:approve-plan');
  const [modalOpen, setModalOpen] = useState<boolean>(initialOverlay === 'modal');
  const [drawerOpen, setDrawerOpen] = useState<boolean>(initialOverlay === 'drawer');
  const [lastAction, setLastAction] = useState<string>('Idle · 就绪');

  const closeCommand = useCallback((): void => setCommandOpen(false), []);
  const closeModal = useCallback((): void => setModalOpen(false), []);
  const closeDrawer = useCallback((): void => setDrawerOpen(false), []);
  const selectCommand = useCallback((id: string): void => {
    setLastAction(`执行命令: ${id}`);
    setCommandOpen(false);
  }, []);

  useEffect(() => {
    if (typeof globalThis.document === 'undefined') {
      return;
    }
    globalThis.document.documentElement.setAttribute('data-theme', theme);
    const meta = globalThis.document.querySelector('meta[name="color-scheme"]');
    if (meta !== null) {
      meta.setAttribute('content', theme);
    }
  }, [theme]);

  useEffect(() => {
    if (typeof globalThis.window === 'undefined') {
      return;
    }
    const onKeyDown = (ev: KeyboardEvent): void => {
      if (ev.isComposing || ev.keyCode === 229) {
        return;
      }
      if ((ev.metaKey || ev.ctrlKey) && ev.key.toLowerCase() === 'k') {
        ev.preventDefault();
        setCommandOpen((prev) => !prev);
      }
    };
    globalThis.window.addEventListener('keydown', onKeyDown);
    return () => {
      globalThis.window.removeEventListener('keydown', onKeyDown);
    };
  }, []);

  const filteredCommandGroups = useMemo<readonly CommandGroup[]>(() => {
    const q = commandQuery.trim().toLowerCase();
    if (q.length === 0) {
      return PREVIEW_COMMAND_GROUPS;
    }
    return PREVIEW_COMMAND_GROUPS.map((g) => ({
      ...g,
      items: g.items.filter(
        (it) => it.label.toLowerCase().includes(q) || g.heading.toLowerCase().includes(q),
      ),
    })).filter((g) => g.items.length > 0);
  }, [commandQuery]);

  const normalComposerActions = useMemo<readonly ComposerActionItem[]>(
    () => [
      {
        id: 'model-select',
        label: '模型选择',
        priority: 'high',
        renderInline: () => (
          <PillSelect
            ariaLabel="模型选择"
            value={model}
            options={MODEL_OPTIONS}
            prefixIcon={<Cpu size={13} strokeWidth={1.6} />}
            onChange={(next) => {
              setModel(next);
              setLastAction(`模型: ${next}`);
            }}
          />
        ),
      },
      {
        id: 'effort-select',
        label: '推理强度',
        priority: 'high',
        renderInline: () => (
          <PillSelect
            ariaLabel="推理强度"
            value={effort}
            options={EFFORT_OPTIONS}
            prefixIcon={<SlidersHorizontal size={13} strokeWidth={1.6} />}
            onChange={(next) => {
              setEffort(next);
              setLastAction(`推理: ${next}`);
            }}
          />
        ),
      },
      {
        id: 'aux-action',
        label: '上下文检查',
        priority: 'normal',
        onSelect: () => setLastAction('触发正常四项第 3 个动作'),
      },
    ],
    [effort, model],
  );

  const overflowComposerActions = useMemo<readonly ComposerActionItem[]>(
    () => [
      {
        id: 'a1',
        label: 'A1 · 超长名称首选控制项示例',
        priority: 'high',
        onSelect: () => {
          setOverflowCounts((prev) => ({ ...prev, a1: prev.a1 + 1 }));
          setLastAction('触发溢出示例 A1');
        },
      },
      {
        id: 'a2',
        label: 'A2',
        priority: 'high',
        onSelect: () => {
          setOverflowCounts((prev) => ({ ...prev, a2: prev.a2 + 1 }));
          setLastAction('触发溢出示例 A2');
        },
      },
      {
        id: 'a3',
        label: 'A3',
        meta: '溢出',
        priority: 'normal',
        onSelect: () => {
          setOverflowCounts((prev) => ({ ...prev, a3: prev.a3 + 1 }));
          setLastAction('触发溢出示例 A3');
        },
      },
      {
        id: 'a4',
        label: 'A4',
        meta: '溢出',
        priority: 'low',
        onSelect: () => {
          setOverflowCounts((prev) => ({ ...prev, a4: prev.a4 + 1 }));
          setLastAction('触发溢出示例 A4');
        },
      },
    ],
    [],
  );

  return (
    <div className="ks-page" data-testid="kitchen-sink-preview">
      <header className="ks-header">
        <div className="ks-header__title-group">
          <h1 className="ks-header__title">
            agent-delegate · Step 1 Atomic UI Primitives
          </h1>
          <span className="ks-header__subtitle">
            depth &lt;= 2 · concentric 4/6/8/10/12px · 120-140ms · {lastAction}
          </span>
        </div>
        <div className="ks-header__controls">
          <DiffStatBadge
            additions={148}
            deletions={62}
            fileCount={7}
            active={diffActive}
            onClick={() => {
              setDiffActive((v) => !v);
              setLastAction('切换 DiffStatBadge');
            }}
          />
          <Button
            size="sm"
            variant="secondary"
            id="ks-open-command"
            onClick={() => setCommandOpen(true)}
          >
            <Terminal size={13} strokeWidth={1.6} />
            <span>命令面板 ⌘K</span>
          </Button>
          <Button
            size="sm"
            variant="ghost"
            id="ks-open-drawer"
            onClick={() => setDrawerOpen(true)}
          >
            <span>抽屉</span>
          </Button>
          <Button
            size="sm"
            variant="ghost"
            id="ks-open-modal"
            onClick={() => setModalOpen(true)}
          >
            <span>系统弹窗</span>
          </Button>
          <SegmentedTabs<PreviewTheme>
            size="sm"
            ariaLabel="预览主题切换"
            value={theme}
            items={[
              { value: 'dark', label: 'Dark' },
              { value: 'light', label: 'Light' },
            ]}
            onChange={(next) => {
              setTheme(next);
              setLastAction(`主题: ${next}`);
            }}
          />
        </div>
      </header>

      <main className="ks-main">
        {/* 1. 4-Level Opaque Luminance Elevation & 3-Tier Typography */}
        <section className="ks-section">
          <div className="ks-section__head">
            <h2 id="ks-sec-elevation" className="ks-section__title">
              1. 四级不透明背景明度海拔与三级对比度文字 (Surface · 1px Hairline)
            </h2>
            <span className="ks-section__spec">
              94% Primary · 72%/76% Secondary · 51%/60% Muted (AA &gt;= 4.5:1) · tabular-nums 00:04.12 -&gt; 19:58.97
            </span>
          </div>
          <div className="ks-elevation-grid">
            <Surface elevation="canvas" bordered radius="md" className="ks-swatch">
              <span className="ks-swatch__name">L0 Canvas</span>
              <span className="ks-swatch__token">--bg-canvas (#0B0C0E / #FAFAFB)</span>
              <span className="ks-swatch__muted">无框文档流与代码主画布 · 0123456789</span>
            </Surface>
            <Surface elevation="sidebar" bordered radius="md" className="ks-swatch">
              <span className="ks-swatch__name">L0 Sidebar</span>
              <span className="ks-swatch__token">--bg-sidebar (#111215 / #F3F4F6)</span>
              <span className="ks-swatch__muted">左栏会话树与右侧审阅台 · 0123456789</span>
            </Surface>
            <Surface elevation="surface" emphasisBorder radius="md" className="ks-swatch">
              <span className="ks-swatch__name">L0 Surface (Emphasis)</span>
              <span className="ks-swatch__token">--bg-surface (#17181C / #FFFFFF)</span>
              <span className="ks-swatch__muted">输入指挥舱与阻塞审批卡 · 0123456789</span>
            </Surface>
            <Surface elevation="overlay" bordered radius="md" className="ks-swatch">
              <span className="ks-swatch__name">L1/L2 Overlay</span>
              <span className="ks-swatch__token">--bg-overlay (#1E2025 / #FFFFFF)</span>
              <span className="ks-swatch__muted">命令面板与锚定 Popover · 0123456789</span>
            </Surface>
          </div>
        </section>

        {/* 2. Concentric ComposerShell, PillSelect, SegmentedTabs & Local Popover */}
        <section className="ks-section">
          <div className="ks-section__head">
            <h2 id="ks-sec-composer" className="ks-section__title">
              2. 同心圆角输入指挥舱与零弹窗局部交互 (ComposerShell · PillSelect · SegmentedTabs · Popover)
            </h2>
            <span className="ks-section__spec">
              Composer 12px = 6px + 6px · Popover 10px = 4px + 6px · Segmented 8px = 2px + 6px
            </span>
          </div>
          <div className="ks-two-col">
            <div className="ks-stack">
              <ComposerShell
                data-testid="ks-composer-normal"
                streaming={streaming}
                actions={normalComposerActions}
                readonlyMeta={
                  <span className="ks-branch-tag" title="当前隔离分支 worktree/step1-ui">
                    <GitBranch size={13} strokeWidth={1.6} aria-hidden="true" />
                    <span>worktree/step1</span>
                  </span>
                }
                primaryAction={
                  <Button
                    size="sm"
                    variant="primary"
                    id="ks-composer-cta"
                    className="ui-composer-shell__cta"
                    onClick={() => {
                      setStreaming((prev) => !prev);
                      setLastAction(streaming ? '停止流式回合' : '进入 Streaming 零位移态');
                    }}
                  >
                    {streaming ? '停止' : '发送'}
                  </Button>
                }
              >
                <textarea
                  aria-label="指挥舱输入预览"
                  className="ui-composer-shell__textarea"
                  rows={2}
                  value={draft}
                  onChange={(ev) => setDraft(ev.target.value)}
                  placeholder="输入任务指令，按 Enter 发送，运行中零按钮跳动…"
                />
              </ComposerShell>

              <ComposerShell
                data-testid="ks-composer-overflow"
                streaming={overflowStreaming}
                actions={overflowComposerActions}
                overflowLabel="更多"
                overflowAriaLabel="更多输入区操作"
                onBudgetOverflow={setOverflowReport}
                readonlyMeta={
                  <span className="ks-branch-tag" title="只读分支不计入操作预算 worktree/step1-overflow">
                    <GitBranch size={13} strokeWidth={1.6} aria-hidden="true" />
                    <span>worktree/step1-overflow</span>
                  </span>
                }
                primaryAction={
                  <Button
                    size="sm"
                    variant="primary"
                    id="ks-overflow-cta"
                    className="ui-composer-shell__cta"
                    onClick={() => {
                      setOverflowStreaming((prev) => !prev);
                      setOverflowCounts((prev) => ({ ...prev, stop: prev.stop + 1 }));
                      setLastAction('触发五动作示例主操作');
                    }}
                  >
                    {overflowStreaming ? '停止' : '发送'}
                  </Button>
                }
              >
                <textarea
                  aria-label="五动作溢出指挥舱预览"
                  className="ui-composer-shell__textarea"
                  rows={2}
                  value={overflowDraft}
                  onChange={(ev) => setOverflowDraft(ev.target.value)}
                  placeholder="验证 A1、A2、更多（A3/A4）、停止与只读分支…"
                />
              </ComposerShell>
              <div className="ks-section__spec" data-testid="ks-overflow-readout">
                A1:{overflowCounts.a1} · A2:{overflowCounts.a2} · A3:{overflowCounts.a3} · A4:
                {overflowCounts.a4} · 主操作:{overflowCounts.stop} · 溢出报告:
                {overflowReport?.overflowedCount ?? 0} ({overflowReport?.overflowedIds.join(',') || 'none'})
              </div>
            </div>

            <div className="ks-stack">
              <div className="ks-row">
                <SegmentedTabs<DiffModeTab>
                  ariaLabel="Diff 视图模式"
                  value={diffMode}
                  items={[
                    { value: 'unified', label: '统一视图', count: 12 },
                    { value: 'split', label: '双栏对比', count: 12 },
                    { value: 'subtask', label: '按子任务', count: 3 },
                  ]}
                  onChange={(next) => {
                    setDiffMode(next);
                    setLastAction(`分段: ${next}`);
                  }}
                />
              </div>

              <div className="ks-row">
                <Popover
                  open={popoverOpen}
                  onOpenChange={setPopoverOpen}
                  align="start"
                  side="bottom"
                  width={284}
                  trigger={
                    <Button
                      size="sm"
                      variant="secondary"
                      id="ks-open-popover"
                      onClick={() => setPopoverOpen((v) => !v)}
                    >
                      <RotateCcw size={13} strokeWidth={1.6} />
                      <span>工作树快照恢复 (Popover)</span>
                    </Button>
                  }
                >
                  <div className="ui-popover__content">
                    <div>确认将工作树恢复至快照 #04 (2 分钟前)？未提交改动将保留在备份引用中。</div>
                    <div className="ui-popover__actions">
                      <Button size="sm" variant="ghost" onClick={() => setPopoverOpen(false)}>
                        取消
                      </Button>
                      <Button
                        size="sm"
                        variant="primary"
                        onClick={() => {
                          setPopoverOpen(false);
                          setLastAction('已确认快照恢复');
                        }}
                      >
                        确认恢复
                      </Button>
                    </div>
                  </div>
                </Popover>

                <DiffStatBadge additions={0} deletions={0} fileCount={0} />
              </div>
            </div>
          </div>
        </section>

        {/* 3. 4-in-1 ExecutionSpine & Dual-State PresenceMark */}
        <section className="ks-section">
          <div className="ks-section__head">
            <h2 id="ks-sec-spine" className="ks-section__title">
              3. 四合一单行脉冲轨迹条与双态在场微标 (ExecutionSpine · PresenceMark)
            </h2>
            <span className="ks-section__spec">
              Idle 零边框 · Intent 微亮底色 · Active scale(0.98) · done/idle 零像素留白
            </span>
          </div>
          <div className="ks-stack">
            <ExecutionSpine
              status="streaming"
              headline="正在校验 Token 明暗映射与同心圆角几何约束"
              elapsedSeconds={14}
              toolCallCount={6}
              subtaskStats={{ completed: 2, total: 3, running: 1, failed: 0 }}
              expanded={spineExpanded}
              onToggle={() => setSpineExpanded((v) => !v)}
            />
            <ExecutionSpine
              status="completed"
              headline="已完成 10 个无业务原语类型检查与单元测试"
              elapsedSeconds={68}
              toolCallCount={12}
              subtaskStats={{ completed: 3, total: 3, running: 0, failed: 0 }}
              expanded={false}
              onToggle={() => setLastAction('展开已完成轨迹')}
            />
            <ExecutionSpine
              status="blocked"
              headline="等待人工裁决脏工作树基线策略 (clean_head / dirty_snapshot)"
              elapsedSeconds={23}
              toolCallCount={4}
              onToggle={() => setLastAction('定位阻塞裁决卡')}
            />
            <ExecutionSpine
              status="failed"
              headline="子任务静态扫描检出裸 Hex 色值并自动中止提交"
              elapsedSeconds={5}
              toolCallCount={3}
              subtaskStats={{ completed: 1, total: 3, running: 0, failed: 1 }}
              onToggle={() => setLastAction('查看失败详情')}
            />

            <div className="ks-row" data-testid="ks-presence-row">
              <span className="ks-section__spec">PresenceMark 双态实测:</span>
              <span className="ks-row">
                <PresenceMark state="attend" />
                <span className="ks-swatch__token">attend (需要你)</span>
              </span>
              <span className="ks-row">
                <PresenceMark state="run" />
                <span className="ks-swatch__token">run (进行中脉冲)</span>
              </span>
              <span className="ks-row" data-testid="ks-presence-null-guard">
                <PresenceMark state="done" />
                <PresenceMark state="idle" />
                <span className="ks-swatch__muted">done / idle -&gt; null (0 px)</span>
              </span>
            </div>
          </div>
        </section>

        {/* 4. 1px ResizableSplit, Boundary EllipsisText, Tactile Buttons, Badges & Pure Markdown */}
        <section className="ks-section">
          <div className="ks-section__head">
            <h2 id="ks-sec-split" className="ks-section__title">
              4. 1px 光学分栏器、边界省略、触觉按钮与纯渲染 Markdown (ResizableSplit · EllipsisText · MarkdownView)
            </h2>
            <span className="ks-section__spec">
              左栏宽度: {splitWidth}px (支持拖拽 / 左右方向键微调 / 双击复位)
            </span>
          </div>

          <div className="ks-split-stage">
            <Surface
              elevation="sidebar"
              as="aside"
              className="ks-split-pane"
              style={{ ['--ks-split-w' as string]: `${splitWidth}px` }}
            >
              <div className="ks-stack">
                <span className="ks-swatch__name">Sidebar 分栏 ({splitWidth}px)</span>
                <div className="ks-ellipsis-box">
                  <EllipsisText
                    text="超长会话标题边界裁切测试：主控智能体多工作树并行审阅与块级回滚架构重构"
                    tone="primary"
                  />
                  <EllipsisText
                    text="packages/web/src/client/components/workbench/DiffReviewPane.tsx"
                    mono
                    tone="muted"
                    truncate="middle"
                  />
                </div>
              </div>
              <span className="ks-swatch__muted">悬停分栏线唤醒 6px 热区</span>
            </Surface>

            <ResizableSplit
              side="left"
              size={splitWidth}
              minSize={180}
              maxSize={460}
              onResize={setSplitWidth}
              onDoubleClickReset={() => setSplitWidth(260)}
            />

            <Surface elevation="canvas" className="ks-split-pane ks-split-pane--main">
              <div className="ks-row">
                <Button variant="primary" size="sm" onClick={() => setLastAction('Primary CTA')}>
                  主操作 Primary
                </Button>
                <Button variant="secondary" size="sm" onClick={() => setLastAction('Secondary')}>
                  次级 Secondary
                </Button>
                <Button variant="ghost" size="sm" onClick={() => setLastAction('Ghost')}>
                  幽灵 Ghost
                </Button>
                <Button variant="danger" size="sm" onClick={() => setLastAction('Danger')}>
                  危险 Danger
                </Button>
                <Button variant="secondary" size="sm" disabled>
                  禁用态
                </Button>
                <Badge variant="warning">待批准</Badge>
                <Badge variant="danger">冲突 1</Badge>
                <Badge variant="success">验证通过</Badge>
                <Badge adapterId="codex">无蓝点兼容微标</Badge>
              </div>
              <EmptyState
                icon={<Layers size={18} strokeWidth={1.5} />}
                title="这里会列出当前变更集的代码差异"
                description="可从左侧选择任一会话，或按 ⌘K 搜索目标文件直接打开审阅面板。"
              />
            </Surface>
          </div>

          <MarkdownView
            content={SAMPLE_MARKDOWN}
            knownFiles={new Set(['packages/web/src/client/styles/tokens.css'])}
            onOpenFilePath={(p) => setLastAction(`打开路径: ${p}`)}
            renderImage={({ filePath, alt }) => (
              <span className="ui-badge" data-testid="ks-injected-image">
                <FolderGit2 size={13} strokeWidth={1.6} />
                <span>
                  外部注入 renderImage: {alt} ({filePath})
                </span>
              </span>
            )}
          />
        </section>
      </main>

      <Modal
        open={modalOpen}
        onClose={closeModal}
        title="导入本地 Git 工作区"
        subtitle="仅限系统级目录挂载或不可逆破坏确认使用 Modal"
        maxWidth={480}
        footer={
          <>
            <Button variant="ghost" size="sm" onClick={closeModal}>
              取消
            </Button>
            <Button variant="primary" size="sm" onClick={closeModal}>
              确认导入
            </Button>
          </>
        }
      >
        <div>选择本地代码仓库路径后，守护进程将自动校验默认分支与工作树状态。</div>
      </Modal>

      <Drawer
        open={drawerOpen}
        onClose={closeDrawer}
        title="执行轨迹时间线详情"
        subtitle="Surface 海拔 + 1px 左细边 · 零扩散阴影"
        width={460}
      >
        <div className="ks-stack">
          <ExecutionSpine
            status="completed"
            headline="read_file · packages/web/src/client/styles/tokens.css"
            elapsedSeconds={2}
            toolCallCount={1}
            onToggle={() => setLastAction('查看轨迹步骤 1')}
          />
          <ExecutionSpine
            status="completed"
            headline="bash · pnpm --filter @agent-delegate/web test"
            elapsedSeconds={11}
            toolCallCount={1}
            onToggle={() => setLastAction('查看轨迹步骤 2')}
          />
        </div>
      </Drawer>

      <CommandDialog
        open={commandOpen}
        query={commandQuery}
        groups={filteredCommandGroups}
        activeItemId={activeCommandId}
        onQueryChange={setCommandQuery}
        onActiveItemChange={setActiveCommandId}
        onSelectItem={selectCommand}
        onClose={closeCommand}
      />
    </div>
  );
}
