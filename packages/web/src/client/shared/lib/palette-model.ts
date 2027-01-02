// M4 / 2A-1 命令面板 · 纯模型（07 §5.7 / 契约 3.3、3.6）
// 只负责「有哪些项、怎么过滤、怎么分组、键盘怎么走」；不碰 store、不碰 DOM。
// 诚实边界：文件组仅列当前计划或当前线程自身已改动文件；无计划或非工作区视图时不渲染其他线程文件。
import type { InboxKind } from './inbox-kinds.js';

type PaletteGroup =
  | '待你处理'
  | '返回简报'
  | '后台运行'
  | '稍后查看'
  | '最近'
  | '动作'
  | '线程'
  | '圆桌'
  | '文件'
  | '角色';

type PaletteAction =
  | 'new-thread'
  | 'new-room'
  | 'import-workspace'
  | 'toggle-evidence'
  | 'open-review'
  | 'toggle-syslog'
  | 'toggle-theme'
  | 'open-inbox'
  | 'open-routing'
  | 'open-memory'
  | 'open-settings'
  | 'open-inbox-card'
  | 'open-running'
  | 'dismiss-brief'
  | 'open-thread'
  | 'open-file'
  | 'open-role'
  | 'open-room-members';

export interface PaletteItem {
  /** 稳定 id（最近使用按 id 记忆，标签可能重名）。 */
  readonly id: string;
  /** 基础分组；applyRecents 复制为「最近」置顶（待你处理始终在最近之前）。 */
  readonly group: PaletteGroup;
  readonly label: string;
  readonly meta?: string;
  readonly shortcut?: string;
  readonly action: PaletteAction;
  readonly arg?: string;
  readonly disabled?: boolean;
  readonly disabledReason?: string;
}

export interface PaletteInboxEntry {
  readonly id: string;
  readonly kind: InboxKind;
  readonly label: string;
  readonly meta?: string;
}

export interface PaletteRunningEntry {
  readonly id: string;
  readonly label: string;
  readonly meta?: string;
}

interface PaletteBriefEntry {
  readonly awayMinutes: number;
  readonly summaryText: string;
}

export interface PaletteSource {
  /** 当前线程是否有计划（全宽审阅与文件组的守卫）。 */
  readonly hasPlan: boolean;
  /** 当前计划触碰的文件；无计划时必须为空（模型仍会防御性丢弃）。 */
  readonly planFiles: readonly string[];
  /** 当前线程自身改动的文件（仅来自当前频道，绝不混入其他线程）。 */
  readonly channelFiles?: readonly string[];
  readonly threads: readonly {
    readonly id: string;
    readonly title: string;
    readonly meta?: string;
  }[];
  readonly rooms: readonly {
    readonly id: string;
    readonly title: string;
    readonly meta?: string;
  }[];
  readonly roles: readonly {
    readonly id: string;
    readonly name: string;
    readonly engine: string;
  }[];
  readonly evidenceOpen: boolean;
  readonly canCreateThread: boolean;
  readonly isGroupChannel?: boolean;
  /** 2A-1 待办模型接入（可选，默认空，保持旧单测向后兼容）。 */
  readonly blockingItems?: readonly PaletteInboxEntry[];
  readonly laterItems?: readonly PaletteInboxEntry[];
  readonly runningItems?: readonly PaletteRunningEntry[];
  readonly brief?: PaletteBriefEntry | null;
  readonly attentionCount?: number;
  readonly includeNavigationActions?: boolean;
  /** 平台快捷键前缀，默认 ⌘ 保持既有单测语义，UI 层按平台传入。 */
  readonly modPrefix?: '⌘' | 'Ctrl+';
  readonly hasWorkspaces?: boolean;
  readonly inWorkspaceView?: boolean;
}

const GROUP_ORDER: readonly PaletteGroup[] = [
  '待你处理',
  '返回简报',
  '后台运行',
  '稍后查看',
  '最近',
  '动作',
  '线程',
  '圆桌',
  '文件',
  '角色',
];

export function buildPaletteItems(src: PaletteSource): PaletteItem[] {
  const mod = src.modPrefix ?? '⌘';
  const createDisabled = src.canCreateThread
    ? {}
    : {
        disabled: true,
        disabledReason:
          src.hasWorkspaces === true
            ? '尚未选中工作区：先在左侧选择一个工作区。'
            : '还没有工作区：先导入一个项目文件夹。',
      };
  const inWorkspaceView = src.inWorkspaceView !== false;
  const effectiveHasPlan = inWorkspaceView && src.hasPlan;
  const effectiveIsGroup = inWorkspaceView && src.isGroupChannel === true;

  const items: PaletteItem[] = [];

  for (const entry of src.blockingItems ?? []) {
    items.push({
      id: `inbox:blocking:${entry.id}`,
      group: '待你处理',
      label: entry.label,
      ...(entry.meta !== undefined ? { meta: entry.meta } : {}),
      action: 'open-inbox-card',
      arg: entry.id,
    });
  }

  if (src.brief !== undefined && src.brief !== null) {
    items.push({
      id: 'inbox:brief:open',
      group: '返回简报',
      label: `离开 ${src.brief.awayMinutes} 分钟简报：${src.brief.summaryText}`,
      meta: '查看待办详情',
      action: 'open-inbox',
    });
    items.push({
      id: 'inbox:brief:dismiss',
      group: '返回简报',
      label: '关闭返回简报',
      action: 'dismiss-brief',
    });
  }

  for (const row of src.runningItems ?? []) {
    items.push({
      id: `inbox:running:${row.id}`,
      group: '后台运行',
      label: row.label,
      ...(row.meta !== undefined ? { meta: row.meta } : {}),
      action: 'open-running',
      arg: row.id,
    });
  }

  for (const entry of src.laterItems ?? []) {
    items.push({
      id: `inbox:later:${entry.id}`,
      group: '稍后查看',
      label: entry.label,
      ...(entry.meta !== undefined ? { meta: entry.meta } : {}),
      action: 'open-inbox-card',
      arg: entry.id,
    });
  }

  items.push(
    {
      id: 'action:new-thread',
      group: '动作',
      label: '新对话',
      shortcut: `${mod}N`,
      action: 'new-thread',
      ...createDisabled,
    },
    {
      id: 'action:new-room',
      group: '动作',
      label: '新圆桌',
      action: 'new-room',
      ...createDisabled,
    },
    {
      id: 'action:evidence',
      group: '动作',
      label: src.evidenceOpen ? '收起证据台' : '打开证据台',
      shortcut: `${mod}\\`,
      action: 'toggle-evidence',
    },
    {
      id: 'action:review',
      group: '动作',
      label: '全宽审阅',
      shortcut: mod === '⌘' ? '⌘⇧\\' : 'Ctrl+Shift+\\',
      action: 'open-review',
      ...(effectiveHasPlan
        ? {}
        : {
            disabled: true,
            disabledReason: inWorkspaceView ? '这个线程还没有计划' : '请先切回有计划的工作区线程',
          }),
    },
    { id: 'action:syslog', group: '动作', label: '系统日志', action: 'toggle-syslog' },
    { id: 'action:theme', group: '动作', label: '切换主题', action: 'toggle-theme' },
  );

  if (src.includeNavigationActions === true) {
    const attention = src.attentionCount ?? src.blockingItems?.length ?? 0;
    items.push(
      {
        id: 'action:open-inbox',
        group: '动作',
        label: '收件箱',
        meta: attention > 0 ? `待你处理 ${attention}` : '待办与后台运行 / 返回简报',
        shortcut: `${mod}1`,
        action: 'open-inbox',
      },
      {
        id: 'action:import-workspace',
        group: '动作',
        label: '导入项目工作区',
        action: 'import-workspace',
      },
      {
        id: 'action:open-routing',
        group: '动作',
        label: '委派',
        meta: '分工方案与项目例外',
        shortcut: `${mod}3`,
        action: 'open-routing',
      },
      {
        id: 'action:open-memory',
        group: '动作',
        label: '记忆',
        meta: '自动整理与手写备忘',
        shortcut: mod + '4',
        action: 'open-memory',
      },
      {
        id: 'action:settings-engines',
        group: '动作',
        label: '引擎',
        meta: '设置 · 本地环境与配额',
        action: 'open-settings',
        arg: 'engines',
      },
      {
        id: 'action:settings-roster',
        group: '动作',
        label: '角色工坊',
        meta: '设置 · 角色与信任档',
        action: 'open-settings',
        arg: 'roster',
      },
      {
        id: 'action:settings-general',
        group: '动作',
        label: '通用',
        meta: '设置 · 主题与快捷键',
        action: 'open-settings',
        arg: 'general',
      },
      {
        id: 'action:room-members',
        group: '动作',
        label: '管理群成员与回复策略',
        meta: '群聊',
        action: 'open-room-members',
        ...(effectiveIsGroup
          ? {}
          : {
              disabled: true,
              disabledReason: inWorkspaceView
                ? '请先进入一个群聊会话'
                : '请先回到工作区并进入一个群聊会话',
            }),
      },
    );
  }

  for (const thread of src.threads) {
    items.push({
      id: `thread:${thread.id}`,
      group: '线程',
      label: thread.title,
      ...(thread.meta !== undefined ? { meta: thread.meta } : {}),
      action: 'open-thread',
      arg: thread.id,
    });
  }
  for (const room of src.rooms) {
    items.push({
      id: `room:${room.id}`,
      group: '圆桌',
      label: room.title,
      ...(room.meta !== undefined ? { meta: room.meta } : {}),
      action: 'open-thread',
      arg: room.id,
    });
  }

  // 07 §11.1 #16：无计划线程不得列出别的线程文件；仅列出当前计划文件或当前频道自身已改动文件。
  const seenFiles = new Set<string>();
  const addFileItem = (filePath: string, meta?: string): void => {
    if (seenFiles.has(filePath)) return;
    seenFiles.add(filePath);
    items.push({
      id: `file:${filePath}`,
      group: '文件',
      label: filePath,
      ...(meta !== undefined ? { meta } : {}),
      action: 'open-file',
      arg: filePath,
    });
  };
  if (effectiveHasPlan && src.planFiles.length > 0) {
    for (const filePath of src.planFiles) {
      addFileItem(filePath, '计划变更');
    }
  }
  if (inWorkspaceView) {
    for (const filePath of src.channelFiles ?? []) {
      addFileItem(filePath, '当前线程变更');
    }
  }

  for (const role of src.roles) {
    items.push({
      id: `role:${role.id}`,
      group: '角色',
      label: `${role.name} · ${role.engine}`,
      action: 'open-role',
      arg: role.id,
    });
  }

  return items;
}

export function filterPaletteItems(items: readonly PaletteItem[], query: string): PaletteItem[] {
  const needle = query.trim().toLowerCase();
  if (needle.length === 0) {
    return [...items];
  }
  return items.filter(
    (item) =>
      item.label.toLowerCase().includes(needle) ||
      item.group.toLowerCase().includes(needle) ||
      (item.meta?.toLowerCase().includes(needle) ?? false),
  );
}

/** 最近使用置顶（仅在无查询时由调用方使用）；按动作与目标从原分组去重，不保留重复项，且不复制待办类瞬时项。 */
export function applyRecents(
  items: readonly PaletteItem[],
  recentIds: readonly string[],
  limit = 5,
): PaletteItem[] {
  const recents: PaletteItem[] = [];
  const seenActionTargets = new Set<string>();
  const seenIds = new Set<string>();
  for (const id of recentIds) {
    if (recents.length >= limit) break;
    const found = items.find((item) => item.id === id);
    if (
      found === undefined ||
      found.group === '待你处理' ||
      found.group === '返回简报' ||
      found.group === '后台运行' ||
      found.group === '稍后查看'
    ) {
      continue;
    }
    const targetKey = `${found.action}::${found.arg ?? ''}`;
    if (seenIds.has(found.id) || seenActionTargets.has(targetKey)) {
      continue;
    }
    seenIds.add(found.id);
    seenActionTargets.add(targetKey);
    recents.push({ ...found, group: '最近' });
  }
  if (recents.length === 0) {
    return [...items];
  }
  const remaining = items.filter((item) => {
    if (seenIds.has(item.id)) {
      return false;
    }
    const targetKey = `${item.action}::${item.arg ?? ''}`;
    return !seenActionTargets.has(targetKey);
  });
  return [...recents, ...remaining];
}

export function pushRecent(recentIds: readonly string[], id: string, limit = 5): string[] {
  return [id, ...recentIds.filter((x) => x !== id)].slice(0, limit);
}

export function groupPaletteItems(
  items: readonly PaletteItem[],
): Array<{ readonly group: PaletteGroup; readonly items: readonly PaletteItem[] }> {
  const out: Array<{ readonly group: PaletteGroup; readonly items: readonly PaletteItem[] }> = [];
  for (const group of GROUP_ORDER) {
    const groupItems = items.filter((item) => item.group === group);
    if (groupItems.length > 0) {
      out.push({ group, items: groupItems });
    }
  }
  return out;
}

/** 键盘走位：夹紧在两端（disabled 项仍可走位，理由要能读到）。 */
export function moveActiveIndex(
  items: readonly PaletteItem[],
  index: number,
  delta: number,
): number {
  if (items.length === 0) return 0;
  const next = index + delta;
  if (next < 0) return 0;
  if (next > items.length - 1) return items.length - 1;
  return next;
}

export function isActivatable(item: PaletteItem): boolean {
  return item.disabled !== true;
}
