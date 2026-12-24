export function prefersReducedMotion(): boolean {
  if (
    typeof globalThis.window === 'undefined' ||
    typeof globalThis.window.matchMedia !== 'function'
  ) {
    return false;
  }
  return globalThis.window.matchMedia('(prefers-reduced-motion: reduce)').matches;
}

export function getScrollBehavior(): ScrollBehavior {
  return prefersReducedMotion() ? 'auto' : 'smooth';
}
