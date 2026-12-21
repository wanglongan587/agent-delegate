// Platform modifier label helper: Ctrl+ on Windows/Linux, ⌘ on macOS.

export function isMacPlatform(): boolean {
  if (typeof globalThis.navigator === 'undefined') {
    return false;
  }
  const nav = globalThis.navigator as Navigator & {
    readonly userAgentData?: { readonly platform?: string };
  };
  const platform = nav.userAgentData?.platform ?? nav.platform ?? nav.userAgent ?? '';
  return /mac|iphone|ipad|ipod/i.test(platform);
}

export function formatModShortcut(key: string, preferMac?: boolean): string {
  const mac = preferMac ?? isMacPlatform();
  return mac ? `⌘${key}` : `Ctrl+${key}`;
}

export interface StudioShortcutEntry {
  readonly id: string;
  readonly keys: string;
  readonly label: string;
}

export function getStudioShortcuts(preferMac?: boolean): readonly StudioShortcutEntry[] {
  const mod = (key: string) => formatModShortcut(key, preferMac);
  const shiftMod = (key: string) => {
    const mac = preferMac ?? isMacPlatform();
    return mac ? `⌘⇧${key}` : `Ctrl+Shift+${key}`;
  };
  return [
    { id: 'palette', keys: mod('K'), label: '命令面板（最近使用置顶）' },
    { id: 'inbox-nav', keys: '↑ / ↓', label: '收件箱：在待办队列间上下切换事项' },
    { id: 'evidence', keys: mod('\\'), label: '证据台' },
    { id: 'full-review', keys: shiftMod('\\'), label: '全宽审阅（只在有计划的线程可用）' },
    { id: 'sidebar', keys: mod('B'), label: '侧栏' },
    { id: 'surfaces', keys: mod('1–4'), label: '切换视图：收件箱 / 线程 / 圆桌 / 记忆与规则' },
    { id: 'new-thread', keys: mod('N'), label: '新对话' },
    { id: 'escape', keys: 'Esc', label: '逐层关闭（菜单/命令面板 → 快速打开 → 系统日志 → 全宽审阅 → 抽屉/弹窗）' },
    { id: 'enter', keys: 'Enter', label: '输入框：空闲时发送；运行中排队' },
    { id: 'steer', keys: mod('Enter'), label: '输入框：运行中插话' },
  ];
}

export const STUDIO_SHORTCUTS: readonly StudioShortcutEntry[] = getStudioShortcuts(true);
