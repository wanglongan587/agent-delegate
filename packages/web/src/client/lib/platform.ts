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
