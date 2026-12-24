import { type RefObject, useEffect, useRef } from 'react';

const FOCUSABLE_SELECTOR = [
  'a[href]',
  'button:not([disabled])',
  'input:not([disabled]):not([type="hidden"])',
  'select:not([disabled])',
  'textarea:not([disabled])',
  '[tabindex]:not([tabindex="-1"])',
].join(', ');

export type OverlayLayerKind = 'dialog' | 'command' | 'popover' | 'select';

export interface OverlayLayerOptions {
  readonly kind: OverlayLayerKind;
  readonly getRootElement: () => HTMLElement | null;
  readonly getStackElement?: () => HTMLElement | null;
  readonly baseZIndex?: number;
}

export interface OverlayLayerHandle {
  readonly id: number;
  readonly document: Document;
  isTopmost(): boolean;
  dispose(): void;
}

interface OverlayLayerRecord {
  readonly id: number;
  readonly doc: Document;
  readonly kind: OverlayLayerKind;
  readonly getRootElement: () => HTMLElement | null;
  readonly getStackElement: () => HTMLElement | null;
  readonly baseZIndex: number;
  appliedZIndex: boolean;
  previousInlineZIndex: string;
}

const documentStacks = new WeakMap<Document, OverlayLayerRecord[]>();
let nextOverlayLayerId = 1;

export function isNodeLike(value: unknown): value is Node {
  return (
    value !== null &&
    typeof value === 'object' &&
    'nodeType' in value &&
    typeof (value as Node).nodeType === 'number'
  );
}

export function isHtmlElementLike(value: unknown): value is HTMLElement {
  return (
    isNodeLike(value) &&
    value.nodeType === 1 &&
    typeof (value as HTMLElement).focus === 'function'
  );
}

export function isElementFocusable(el: HTMLElement | null): el is HTMLElement {
  if (el === null || !el.isConnected) {
    return false;
  }
  const ownerDoc = el.ownerDocument;
  if (ownerDoc !== null && (el === ownerDoc.body || el === ownerDoc.documentElement)) {
    return false;
  }
  if (
    el.hasAttribute('disabled') ||
    (el as HTMLButtonElement).disabled === true ||
    el.getAttribute('aria-hidden') === 'true' ||
    el.hasAttribute('hidden')
  ) {
    return false;
  }
  if (el.tagName === 'INPUT' && (el as HTMLInputElement).type === 'hidden') {
    return false;
  }
  if (
    typeof el.closest === 'function' &&
    el.closest('[hidden], [aria-hidden="true"], [inert]') !== null
  ) {
    return false;
  }
  const win = el.ownerDocument?.defaultView ?? globalThis.window;
  const getStyle = typeof win?.getComputedStyle === 'function' ? win.getComputedStyle.bind(win) : null;
  if (getStyle !== null) {
    const ownStyle = getStyle(el);
    if (ownStyle.visibility === 'hidden' || ownStyle.visibility === 'collapse') {
      return false;
    }
  } else if (el.style?.visibility === 'hidden' || el.style?.visibility === 'collapse') {
    return false;
  }
  let cur: HTMLElement | null = el;
  while (cur !== null) {
    if (cur.hasAttribute('hidden') || cur.style?.display === 'none') {
      return false;
    }
    if (getStyle !== null && getStyle(cur).display === 'none') {
      return false;
    }
    cur = cur.parentElement;
  }
  return typeof el.focus === 'function';
}

export function getFocusableElements(container: HTMLElement): HTMLElement[] {
  return Array.from(container.querySelectorAll<HTMLElement>(FOCUSABLE_SELECTOR)).filter(
    (el) => isElementFocusable(el),
  );
}

function isFormControl(el: HTMLElement): boolean {
  const tag = el.tagName.toUpperCase();
  return (
    tag === 'INPUT' ||
    tag === 'TEXTAREA' ||
    tag === 'SELECT' ||
    el.isContentEditable === true
  );
}

function isDangerAction(el: HTMLElement): boolean {
  return (
    el.classList.contains('ui-btn--danger') ||
    el.classList.contains('btn--danger') ||
    el.classList.contains('btn-danger')
  );
}

function isPrimarySafeAction(el: HTMLElement): boolean {
  return (
    !isDangerAction(el) &&
    (el.classList.contains('ui-btn--primary') ||
      el.classList.contains('btn--primary') ||
      el.classList.contains('btn-primary') ||
      el.classList.contains('btn--verify'))
  );
}

export function pickInitialFocusTarget(container: HTMLElement): HTMLElement {
  const focusables = getFocusableElements(container);
  if (focusables.length === 0) {
    return container;
  }

  const explicitAutoFocus = focusables.find(
    (el) => el.hasAttribute('data-autofocus') || el.hasAttribute('autofocus'),
  );
  if (explicitAutoFocus !== undefined) {
    return explicitAutoFocus;
  }

  const nonCloseFocusables = focusables.filter((el) => !el.hasAttribute('data-dialog-close'));

  const formControl = nonCloseFocusables.find((el) => isFormControl(el));
  if (formControl !== undefined) {
    return formControl;
  }

  const bodyEl = container.querySelector('.modal-body');
  if (bodyEl !== null) {
    const bodyControl = nonCloseFocusables.find((el) => bodyEl.contains(el));
    if (bodyControl !== undefined) {
      return bodyControl;
    }
  }

  const footerEl = container.querySelector('.modal-footer');
  if (footerEl !== null) {
    const footerPrimarySafe = nonCloseFocusables.find(
      (el) => footerEl.contains(el) && isPrimarySafeAction(el),
    );
    if (footerPrimarySafe !== undefined) {
      return footerPrimarySafe;
    }
    const footerSafe = nonCloseFocusables.find(
      (el) => footerEl.contains(el) && !isDangerAction(el),
    );
    if (footerSafe !== undefined) {
      return footerSafe;
    }
  }

  const firstSafeNonClose = nonCloseFocusables.find((el) => !isDangerAction(el));
  return firstSafeNonClose ?? nonCloseFocusables[0] ?? focusables[0] ?? container;
}

function getStackForDocument(doc: Document): OverlayLayerRecord[] {
  let stack = documentStacks.get(doc);
  if (stack === undefined) {
    stack = [];
    documentStacks.set(doc, stack);
  }
  return stack;
}

function pruneDisconnectedLayers(doc: Document): OverlayLayerRecord[] {
  const stack = documentStacks.get(doc);
  if (stack === undefined || stack.length === 0) {
    return [];
  }
  for (let i = stack.length - 1; i >= 0; i -= 1) {
    const rec = stack[i]!;
    const rootEl = rec.getRootElement();
    if (rootEl !== null && !rootEl.isConnected) {
      stack.splice(i, 1);
    }
  }
  if (stack.length === 0) {
    documentStacks.delete(doc);
  }
  return stack;
}

function syncLayerZIndices(doc: Document): void {
  const stack = pruneDisconnectedLayers(doc);
  let runningZ = 0;

  for (let i = 0; i < stack.length; i += 1) {
    const rec = stack[i]!;
    const stackEl = rec.getStackElement() ?? rec.getRootElement();
    const naturalZ = rec.baseZIndex;

    if (stackEl === null) {
      runningZ = Math.max(runningZ, naturalZ);
      continue;
    }

    if (i === 0 || naturalZ > runningZ) {
      if (rec.appliedZIndex) {
        stackEl.style.zIndex = rec.previousInlineZIndex;
        rec.appliedZIndex = false;
      }
      runningZ = Math.max(runningZ, naturalZ);
    } else {
      const promotedZ = runningZ + 1;
      if (!rec.appliedZIndex) {
        rec.previousInlineZIndex = stackEl.style.zIndex;
        rec.appliedZIndex = true;
      }
      stackEl.style.zIndex = String(promotedZ);
      runningZ = promotedZ;
    }
  }
}

export function registerOverlayLayer(
  doc: Document,
  options: OverlayLayerOptions,
): OverlayLayerHandle {
  const stack = getStackForDocument(doc);
  const record: OverlayLayerRecord = {
    id: nextOverlayLayerId++,
    doc,
    kind: options.kind,
    getRootElement: options.getRootElement,
    getStackElement: options.getStackElement ?? options.getRootElement,
    baseZIndex: options.baseZIndex ?? 50,
    appliedZIndex: false,
    previousInlineZIndex: '',
  };

  stack.push(record);
  syncLayerZIndices(doc);

  let disposed = false;

  return {
    id: record.id,
    document: doc,
    isTopmost(): boolean {
      if (disposed) {
        return false;
      }
      const live = pruneDisconnectedLayers(doc);
      return live.length > 0 && live[live.length - 1]?.id === record.id;
    },
    dispose(): void {
      if (disposed) {
        return;
      }
      disposed = true;
      const stackEl = record.getStackElement() ?? record.getRootElement();
      if (record.appliedZIndex && stackEl !== null) {
        stackEl.style.zIndex = record.previousInlineZIndex;
        record.appliedZIndex = false;
      }
      const current = documentStacks.get(doc);
      if (current !== undefined) {
        const idx = current.findIndex((item) => item.id === record.id);
        if (idx >= 0) {
          current.splice(idx, 1);
        }
        if (current.length === 0) {
          documentStacks.delete(doc);
        } else {
          syncLayerZIndices(doc);
        }
      }
    },
  };
}

export function hasRegisteredOverlayLayer(doc: Document): boolean {
  return pruneDisconnectedLayers(doc).length > 0;
}

const FALLBACK_DOCUMENT_FOCUS_SELECTOR = [
  '#center-pane textarea',
  '#center-header #btn-toggle-sidebar',
  '#stage-header #btn-toggle-sidebar',
  '.desk-head #btn-toggle-sidebar',
  '#btn-sidebar-search',
  'main button:not([disabled])',
  'main a[href]',
  'main input:not([disabled]):not([type="hidden"])',
  'main textarea:not([disabled])',
  'button:not([disabled])',
  '[tabindex]:not([tabindex="-1"])',
].join(', ');

export function restoreFocusAfterOverlayClose(
  doc: Document,
  closingRootEl: HTMLElement | null,
  previouslyFocused: HTMLElement | null,
): void {
  const currentActive = doc.activeElement;
  const lostOrInside =
    currentActive === null ||
    currentActive === doc.body ||
    currentActive === doc.documentElement ||
    !currentActive.isConnected ||
    (closingRootEl !== null && closingRootEl.contains(currentActive));

  if (!lostOrInside) {
    return;
  }

  if (isElementFocusable(previouslyFocused)) {
    previouslyFocused.focus();
    return;
  }

  // Fallback to the newly topmost remaining overlay layer if the prior element disappeared
  const live = pruneDisconnectedLayers(doc);
  const nextTop = live[live.length - 1];
  const nextRoot = nextTop?.getRootElement() ?? null;
  if (nextRoot !== null) {
    const focusables = getFocusableElements(nextRoot);
    const nonClose = focusables.find((el) => !el.hasAttribute('data-dialog-close'));
    const fallbackTarget = nonClose ?? focusables[0] ?? (isElementFocusable(nextRoot) ? nextRoot : null);
    fallbackTarget?.focus();
    return;
  }

  // No remaining overlay layer and original trigger is gone/unfocusable: avoid stranding focus on BODY
  if (typeof doc.querySelectorAll === 'function') {
    const candidates = doc.querySelectorAll<HTMLElement>(FALLBACK_DOCUMENT_FOCUS_SELECTOR);
    for (const candidate of candidates) {
      if (
        (closingRootEl === null || !closingRootEl.contains(candidate)) &&
        isElementFocusable(candidate)
      ) {
        candidate.focus();
        return;
      }
    }
  }
}

function resolveDialogStackElement(dialogEl: HTMLElement | null): HTMLElement | null {
  if (dialogEl === null) {
    return null;
  }
  const parent = dialogEl.parentElement;
  if (
    parent !== null &&
    (parent.classList.contains('modal-backdrop') || parent.classList.contains('drawer-backdrop'))
  ) {
    return parent;
  }
  return dialogEl;
}

function resolveDialogBaseZIndex(dialogEl: HTMLElement | null): number {
  const stackEl = resolveDialogStackElement(dialogEl);
  if (stackEl?.classList.contains('drawer-backdrop')) {
    return 60;
  }
  return 50;
}

export interface DialogAccessibilityHandle {
  readonly isTopmost: () => boolean;
}

/**
 * Provides Escape-to-close, focus trapping (Tab / Shift+Tab cycling), initial focus placement,
 * open-order overlay stacking, and focus restoration when a Modal or Drawer closes.
 */
export function useDialogAccessibility(
  open: boolean,
  containerRef: RefObject<HTMLElement | null>,
  onClose: () => void,
): DialogAccessibilityHandle {
  const onCloseRef = useRef(onClose);
  onCloseRef.current = onClose;
  const layerRef = useRef<OverlayLayerHandle | null>(null);

  useEffect(() => {
    if (!open || typeof globalThis.document === 'undefined') {
      return;
    }

    const container = containerRef.current;
    const doc = container?.ownerDocument ?? globalThis.document;
    const rawActive = doc.activeElement;
    const previouslyFocused =
      isHtmlElementLike(rawActive) && rawActive !== doc.body && rawActive !== doc.documentElement
        ? rawActive
        : null;

    const layer = registerOverlayLayer(doc, {
      kind: 'dialog',
      getRootElement: () => containerRef.current,
      getStackElement: () => resolveDialogStackElement(containerRef.current),
      baseZIndex: resolveDialogBaseZIndex(container),
    });
    layerRef.current = layer;

    if (container !== null) {
      const initialTarget = pickInitialFocusTarget(container);
      if (typeof initialTarget.focus === 'function') {
        initialTarget.focus();
      }
    }

    const onKeyDown = (event: KeyboardEvent): void => {
      if (event.defaultPrevented || event.isComposing || event.keyCode === 229) {
        return;
      }
      if (!layer.isTopmost()) {
        return;
      }
      const dialogEl = containerRef.current;
      if (dialogEl === null) {
        return;
      }

      if (event.key === 'Escape') {
        event.preventDefault();
        event.stopPropagation();
        onCloseRef.current();
        return;
      }

      if (event.key === 'Tab') {
        const focusables = getFocusableElements(dialogEl);
        if (focusables.length === 0) {
          event.preventDefault();
          if (typeof dialogEl.focus === 'function') {
            dialogEl.focus();
          }
          return;
        }
        const first = focusables[0]!;
        const last = focusables[focusables.length - 1]!;
        const active = doc.activeElement;
        const insideAllowedScope = active !== null && dialogEl.contains(active);

        if (event.shiftKey) {
          if (active === first || !insideAllowedScope) {
            event.preventDefault();
            last.focus();
          }
        } else {
          if (active === last || !insideAllowedScope) {
            event.preventDefault();
            first.focus();
          }
        }
      }
    };

    doc.addEventListener('keydown', onKeyDown);
    return () => {
      doc.removeEventListener('keydown', onKeyDown);
      layer.dispose();
      layerRef.current = null;
      restoreFocusAfterOverlayClose(doc, container, previouslyFocused);
    };
  }, [open, containerRef]);

  return {
    isTopmost: () => layerRef.current?.isTopmost() ?? false,
  };
}
