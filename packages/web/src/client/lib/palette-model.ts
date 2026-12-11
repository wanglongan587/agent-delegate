// M4 命令面板 · 纯模型（07 §5.7 / §13 ① / §11.1 #16）
// 只负责「有哪些项、怎么过滤、怎么分组、键盘怎么走」；不碰 store、不碰 DOM。
// 诚实边界：文件组只列**当前线程计划**触碰的文件；无计划时不渲染该组（不列别的线程文件）。

export type PaletteGroup = '最近' | '动作' | '线程' | '圆桌' | '文件' | '角色';
export type PaletteItemGroup = Exclude<PaletteGroup, '最近'>;

export type PaletteAction =
  | 'new-thread'
  | 'new-room'
  | 'toggle-evidence'
  | 'open-review'
  | 'toggle-syslog'
  | 'toggle-theme'
  | 'open-thread'
  | 'open-file'
  | 'open-role';

export interface PaletteItem {
  /** 稳定 id（最近使用按 id 记忆，标签可能重名）。 */
  readonly id: string;
  /** 基础分组；applyRecents 复制为「最近」置顶。 */
  readonly group: PaletteGroup;
  readonly label: string;
  readonly shortcut?: string;
  readonly action: PaletteAction;
  readonly arg?: string;
  readonly disabled?: boolean;
  readonly disabledReason?: string;
}

export interface PaletteSource {
  /** 当前线程是否有计划（全宽审阅与文件组的守卫）。 */
  readonly hasPlan: boolean;
  /** 当前计划触碰的文件；无计划时必须为空（模型仍会防御性丢弃）。 */
  readonly planFiles: readonly string[];
  readonly threads: readonly { readonly id: string; readonly title: string }[];
  readonly rooms: readonly { readonly id: string; readonly title: string }[];
  readonly roles: readonly { readonly id: string; readonly name: string; readonly engine: string }[];
  readonly evidenceOpen: boolean;
  readonly canCreateThread: boolean;
}

const GROUP_ORDER: readonly PaletteGroup[] = ['最近', '动作', '线程', '圆桌', '文件', '角色'];

export function buildPaletteItems(src: PaletteSource): PaletteItem[] {
  const createDisabled = src.canCreateThread
    ? {}
    : { disabled: true, disabledReason: '还没有工作区：先导入一个项目文件夹。' };

  const items: PaletteItem[] = [
    { id: 'action:new-thread', group: '动作', label: '新对话', shortcut: '⌘N', action: 'new-thread', ...createDisabled },
    { id: 'action:new-room', group: '动作', label: '新圆桌', action: 'new-room', ...createDisabled },
    {
      id: 'action:evidence',
      group: '动作',
      label: src.evidenceOpen ? '收起证据台' : '打开证据台',
      shortcut: '⌘\\',
      action: 'toggle-evidence',
    },
    {
      id: 'action:review',
      group: '动作',
      label: '全宽审阅',
      shortcut: '⌘⇧\\',
      action: 'open-review',
      ...(src.hasPlan ? {} : { disabled: true, disabledReason: '这个线程还没有计划' }),
    },
    { id: 'action:syslog', group: '动作', label: '系统日志', action: 'toggle-syslog' },
    { id: 'action:theme', group: '动作', label: '切换主题', action: 'toggle-theme' },
  ];

  for (const thread of src.threads) {
    items.push({
      id: `thread:${thread.id}`,
      group: '线程',
      label: thread.title,
      action: 'open-thread',
      arg: thread.id,
    });
  }
  for (const room of src.rooms) {
    items.push({
      id: `room:${room.id}`,
      group: '圆桌',
      label: room.title,
      action: 'open-thread',
      arg: room.id,
    });
  }

  // 07 §11.1 #16：无计划线程不得列出别的线程文件。
  if (src.hasPlan && src.planFiles.length > 0) {
    for (const filePath of src.planFiles) {
      items.push({
        id: `file:${filePath}`,
        group: '文件',
        label: filePath,
        action: 'open-file',
        arg: filePath,
      });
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
      item.label.toLowerCase().includes(needle) || item.group.toLowerCase().includes(needle),
  );
}

/** 最近使用置顶（仅在无查询时由调用方使用）；只保留仍存在的项。 */
export function applyRecents(
  items: readonly PaletteItem[],
  recentIds: readonly string[],
  limit = 5,
): PaletteItem[] {
  const recents: PaletteItem[] = [];
  for (const id of recentIds) {
    if (recents.length >= limit) break;
    const found = items.find((item) => item.id === id);
    if (found === undefined || recents.some((r) => r.id === found.id)) continue;
    recents.push({ ...found, group: '最近' });
  }
  return [...recents, ...items];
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
export function moveActiveIndex(items: readonly PaletteItem[], index: number, delta: number): number {
  if (items.length === 0) return 0;
  const next = index + delta;
  if (next < 0) return 0;
  if (next > items.length - 1) return items.length - 1;
  return next;
}

export function isActivatable(item: PaletteItem): boolean {
  return item.disabled !== true;
}
