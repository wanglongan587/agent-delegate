import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import { Window } from 'happy-dom';
import { act, createElement, StrictMode, useState } from 'react';
import { CommandDialog, Drawer, Modal, PillSelect, Popover } from './index.js';
import { isElementFocusable } from './dialog-a11y.js';

async function flushMicrotasks(ticks = 5): Promise<void> {
  for (let i = 0; i < ticks; i += 1) {
    await new Promise<void>((r) => setTimeout(r, 0));
  }
}

interface DomCtx {
  readonly window: Window;
  readonly container: HTMLElement;
  render(el: ReturnType<typeof createElement>): Promise<void>;
  click(el: Element): Promise<void>;
  mousedown(el: Element): Promise<void>;
  key(el: EventTarget, key: string, init?: KeyboardEventInit): Promise<void>;
  cleanup(): Promise<void>;
}

async function createDomCtx(): Promise<DomCtx> {
  const win = new Window({ url: 'http://127.0.0.1:4123/?ui-preview=1', width: 1440, height: 900 });
  const keys = [
    'window',
    'document',
    'location',
    'history',
    'HTMLElement',
    'Element',
    'Node',
    'HTMLInputElement',
    'HTMLButtonElement',
    'Event',
    'KeyboardEvent',
    'MouseEvent',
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
    HTMLElement: win.HTMLElement,
    Element: win.Element,
    Node: win.Node,
    HTMLInputElement: win.HTMLInputElement,
    HTMLButtonElement: win.HTMLButtonElement,
    Event: win.Event,
    KeyboardEvent: win.KeyboardEvent,
    MouseEvent: win.MouseEvent,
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
    async click(el) {
      await act(async () => {
        el.dispatchEvent(new globalThis.MouseEvent('click', { bubbles: true, cancelable: true }));
        await flushMicrotasks();
      });
    },
    async mousedown(el) {
      await act(async () => {
        el.dispatchEvent(
          new globalThis.MouseEvent('mousedown', { bubbles: true, cancelable: true }),
        );
        await flushMicrotasks();
      });
    },
    async key(el, key, init = {}) {
      await act(async () => {
        el.dispatchEvent(
          new globalThis.KeyboardEvent('keydown', {
            key,
            bubbles: true,
            cancelable: true,
            ...init,
          }),
        );
        await flushMicrotasks();
      });
    },
    async cleanup() {
      await act(async () => {
        root.unmount();
      });
      await win.close();
      for (const key of keys) {
        const desc = prev.get(key);
        if (desc !== undefined) {
          Object.defineProperty(globalThis, key, desc);
        } else {
          Reflect.deleteProperty(globalThis, key);
        }
      }
    },
  };
}

describe('Step 1F Shared Overlay Stack Edge Cases (StrictMode, Z-Order, 3-Layer, Off-Panel, Unmount)', () => {
  it('survives React StrictMode double-effect for Popover->CommandDialog and Drawer->CommandDialog', async () => {
    const dom = await createDomCtx();
    try {
      let openCmd: (() => void) | null = null;
      let bumpRender: (() => void) | null = null;

      function StrictHarness() {
        const [popOpen, setPopOpen] = useState(false);
        const [drawerOpen, setDrawerOpen] = useState(false);
        const [cmdOpen, setCmdOpen] = useState(false);
        const [tick, setTick] = useState(0);
        openCmd = () => setCmdOpen(true);
        bumpRender = () => setTick((t) => t + 1);

        return (
          <StrictMode>
            <div data-tick={tick}>
              <Popover
                open={popOpen}
                onOpenChange={setPopOpen}
                trigger={
                  <button id="sm-pop-btn" type="button" onClick={() => setPopOpen((v) => !v)}>
                    Strict Popover
                  </button>
                }
              >
                <button id="sm-pop-inner" type="button">
                  Popover Inner
                </button>
              </Popover>

              <button id="sm-drawer-btn" type="button" onClick={() => setDrawerOpen(true)}>
                Strict Drawer
              </button>

              <CommandDialog
                open={cmdOpen}
                query=""
                activeItemId="c1"
                groups={[{ id: 'g', heading: 'G', items: [{ id: 'c1', label: 'Cmd 1' }] }]}
                onQueryChange={() => {}}
                onActiveItemChange={() => {}}
                onSelectItem={() => setCmdOpen(false)}
                onClose={() => setCmdOpen(false)}
              />

              <Drawer open={drawerOpen} onClose={() => setDrawerOpen(false)} title="Strict Drawer">
                <button id="sm-drawer-first" type="button">
                  First
                </button>
                <button id="sm-drawer-second" type="button">
                  Second
                </button>
              </Drawer>
            </div>
          </StrictMode>
        );
      }

      await dom.render(createElement(StrictHarness));

      // 1. Popover -> CommandDialog under StrictMode
      const popBtn = globalThis.document.getElementById('sm-pop-btn') as HTMLButtonElement;
      popBtn.focus();
      await dom.click(popBtn);
      assert.ok(globalThis.document.getElementById('sm-pop-inner'));

      await act(async () => {
        openCmd?.();
        await flushMicrotasks();
      });
      const cmdInput = globalThis.document.getElementById('cmd-palette-input') as HTMLInputElement;
      assert.equal(globalThis.document.activeElement, cmdInput);

      await dom.key(cmdInput, 'Escape');
      assert.equal(globalThis.document.getElementById('cmd-palette-input'), null);
      assert.ok(globalThis.document.getElementById('sm-pop-inner'));
      assert.equal(globalThis.document.activeElement, popBtn);

      await dom.key(popBtn, 'Escape');
      assert.equal(globalThis.document.getElementById('sm-pop-inner'), null);
      assert.equal(globalThis.document.activeElement, popBtn);

      // 2. Drawer (inline onClose) -> non-first -> re-render -> CommandDialog -> Esc #1 -> Esc #2 under StrictMode
      const drawerBtn = globalThis.document.getElementById('sm-drawer-btn') as HTMLButtonElement;
      drawerBtn.focus();
      await dom.click(drawerBtn);
      const second = globalThis.document.getElementById('sm-drawer-second') as HTMLButtonElement;
      second.focus();

      await act(async () => {
        bumpRender?.();
        await flushMicrotasks();
      });
      assert.equal(globalThis.document.activeElement, second);

      await act(async () => {
        openCmd?.();
        await flushMicrotasks();
      });
      const cmdInput2 = globalThis.document.getElementById('cmd-palette-input') as HTMLInputElement;
      assert.equal(globalThis.document.activeElement, cmdInput2);

      await dom.key(cmdInput2, 'Tab');
      assert.equal(globalThis.document.activeElement, cmdInput2);

      await dom.key(cmdInput2, 'Escape');
      assert.equal(globalThis.document.getElementById('cmd-palette-input'), null);
      assert.equal(globalThis.document.activeElement, second);

      await dom.key(second, 'Escape');
      assert.equal(globalThis.document.getElementById('sm-drawer-second'), null);
      assert.equal(globalThis.document.activeElement, drawerBtn);
    } finally {
      await dom.cleanup();
    }
  });

  it('promotes visual z-index dynamically when Modal opens over Drawer and handles 3-layer Drawer->Popover->CommandDialog stack', async () => {
    const dom = await createDomCtx();
    try {
      let openCmd: (() => void) | null = null;
      let globalCtrlBHits = 0;

      const onWindowKey = (ev: KeyboardEvent): void => {
        if (ev.ctrlKey && ev.key.toLowerCase() === 'b') {
          globalCtrlBHits += 1;
        }
      };
      globalThis.window.addEventListener('keydown', onWindowKey);

      function MultiLayerHarness() {
        const [drawerOpen, setDrawerOpen] = useState(false);
        const [modalOpen, setModalOpen] = useState(false);
        const [popOpen, setPopOpen] = useState(false);
        const [cmdOpen, setCmdOpen] = useState(false);
        openCmd = () => setCmdOpen(true);

        return (
          <div>
            <button id="ml-open-drawer" type="button" onClick={() => setDrawerOpen(true)}>
              Open Drawer
            </button>
            <CommandDialog
              open={cmdOpen}
              query=""
              activeItemId="c1"
              groups={[{ id: 'g', heading: 'G', items: [{ id: 'c1', label: 'Cmd' }] }]}
              onQueryChange={() => {}}
              onActiveItemChange={() => {}}
              onSelectItem={() => setCmdOpen(false)}
              onClose={() => setCmdOpen(false)}
            />
            <Drawer open={drawerOpen} onClose={() => setDrawerOpen(false)} title="Base Drawer">
              <button id="ml-open-modal" type="button" onClick={() => setModalOpen(true)}>
                Open Modal Inside Drawer
              </button>
              <Popover
                open={popOpen}
                onOpenChange={setPopOpen}
                trigger={
                  <button id="ml-open-pop" type="button" onClick={() => setPopOpen((v) => !v)}>
                    Open Pop Inside Drawer
                  </button>
                }
              >
                <button id="ml-pop-action" type="button">
                  Pop Action
                </button>
              </Popover>
            </Drawer>
            <Modal open={modalOpen} onClose={() => setModalOpen(false)} title="Top Modal">
              <button id="ml-modal-btn" type="button">
                Modal Action
              </button>
            </Modal>
          </div>
        );
      }

      await dom.render(createElement(MultiLayerHarness));

      // Open Drawer (base z=60) -> then Modal (base z=50, must be promoted to 61)
      const drawerTrigger = globalThis.document.getElementById(
        'ml-open-drawer',
      ) as HTMLButtonElement;
      drawerTrigger.focus();
      await dom.click(drawerTrigger);

      const modalTrigger = globalThis.document.getElementById('ml-open-modal') as HTMLButtonElement;
      modalTrigger.focus();
      await dom.click(modalTrigger);

      const modalBackdrop = globalThis.document.querySelector<HTMLElement>('.modal-backdrop')!;
      assert.equal(
        modalBackdrop.style.zIndex,
        '61',
        'Modal opened over Drawer must be promoted above Drawer z=60',
      );

      // Global shortcut Ctrl+B is NOT swallowed by stacked overlays
      await dom.key(globalThis.document.activeElement ?? globalThis.document.body, 'b', {
        ctrlKey: true,
      });
      assert.equal(globalCtrlBHits, 1, 'Global shortcut must not be swallowed');

      // Esc closes Modal -> returns focus to modalTrigger inside Drawer
      await dom.key(globalThis.document.activeElement!, 'Escape');
      assert.equal(globalThis.document.querySelector('.modal-backdrop'), null);
      assert.equal(globalThis.document.activeElement, modalTrigger);

      // Now 3-layer stack: Drawer -> Popover (focus inside Popover) -> CommandDialog
      const popTrigger = globalThis.document.getElementById('ml-open-pop') as HTMLButtonElement;
      popTrigger.focus();
      await dom.click(popTrigger);
      const popAction = globalThis.document.getElementById('ml-pop-action') as HTMLButtonElement;
      popAction.focus();

      await act(async () => {
        openCmd?.();
        await flushMicrotasks();
      });
      const cmdInput = globalThis.document.getElementById('cmd-palette-input') as HTMLInputElement;
      assert.equal(globalThis.document.activeElement, cmdInput);

      // Mousedown inside CommandDialog does NOT dismiss underlying Popover
      await dom.mousedown(cmdInput);
      assert.ok(globalThis.document.getElementById('ml-pop-action'));

      // Esc #1 closes CommandDialog -> focus returns to popAction inside Popover
      await dom.key(cmdInput, 'Escape');
      assert.equal(globalThis.document.getElementById('cmd-palette-input'), null);
      assert.equal(globalThis.document.activeElement, popAction);

      // Esc #2 closes Popover -> focus returns to popTrigger inside Drawer
      await dom.key(popAction, 'Escape');
      assert.equal(globalThis.document.getElementById('ml-pop-action'), null);
      assert.equal(globalThis.document.activeElement, popTrigger);

      // Esc #3 closes Drawer -> focus returns to external drawerTrigger
      await dom.key(popTrigger, 'Escape');
      assert.equal(globalThis.document.querySelector('.drawer-slide'), null);
      assert.equal(globalThis.document.activeElement, drawerTrigger);

      globalThis.window.removeEventListener('keydown', onWindowKey);
    } finally {
      await dom.cleanup();
    }
  });

  it('blocks all off-panel nav keys (ArrowUp/ArrowDown/Home/End/Enter) and isolates PillSelect mousedown under CommandDialog', async () => {
    const dom = await createDomCtx();
    try {
      const navEvents: string[] = [];
      const selectEvents: string[] = [];
      let openCmd: (() => void) | null = null;

      function OffPanelAndPillHarness() {
        const [cmdOpen, setCmdOpen] = useState(false);
        const [val, setVal] = useState('a');
        openCmd = () => setCmdOpen(true);

        return (
          <div>
            <button id="off-panel-btn" type="button">
              Outside Button
            </button>
            <PillSelect
              ariaLabel="隔离选择器"
              value={val}
              options={[
                { value: 'a', label: 'A' },
                { value: 'b', label: 'B' },
              ]}
              onChange={setVal}
            />
            <CommandDialog
              open={cmdOpen}
              query=""
              activeItemId="i1"
              groups={[
                {
                  id: 'g',
                  heading: 'G',
                  items: [
                    { id: 'i1', label: 'One' },
                    { id: 'i2', label: 'Two' },
                    { id: 'i3', label: 'Three' },
                  ],
                },
              ]}
              onQueryChange={() => {}}
              onActiveItemChange={(id) => navEvents.push(id)}
              onSelectItem={(id) => selectEvents.push(id)}
              onClose={() => setCmdOpen(false)}
            />
          </div>
        );
      }

      await dom.render(createElement(OffPanelAndPillHarness));

      // Open PillSelect -> open CommandDialog -> mousedown inside CommandDialog must NOT close PillSelect
      const pillTrigger = dom.container.querySelector<HTMLButtonElement>(
        '.ui-pill-select__trigger',
      )!;
      pillTrigger.focus();
      await dom.key(pillTrigger, 'ArrowDown');
      assert.ok(globalThis.document.body.querySelector('.ui-pill-select__menu'));

      await act(async () => {
        openCmd?.();
        await flushMicrotasks();
      });
      const cmdInput = globalThis.document.getElementById('cmd-palette-input') as HTMLInputElement;
      await dom.mousedown(cmdInput);
      assert.ok(
        globalThis.document.body.querySelector('.ui-pill-select__menu'),
        'Mousedown inside CommandDialog must not close underlying PillSelect',
      );

      // Move focus outside CommandDialog -> ArrowDown, ArrowUp, Home, End, Enter must all be ignored
      const outsideBtn = globalThis.document.getElementById('off-panel-btn') as HTMLButtonElement;
      outsideBtn.focus();
      for (const k of ['ArrowDown', 'ArrowUp', 'Home', 'End', 'Enter']) {
        await dom.key(outsideBtn, k);
      }
      assert.deepEqual(navEvents, [], 'Off-panel nav keys must not mutate activeItemId');
      assert.deepEqual(selectEvents, [], 'Off-panel Enter must not execute command');
    } finally {
      await dom.cleanup();
    }
  });

  it('falls back gracefully to remaining overlay when original trigger becomes disabled before close', async () => {
    const dom = await createDomCtx();
    try {
      function DisabledTriggerHarness() {
        const [drawerOpen, setDrawerOpen] = useState(false);
        const [modalOpen, setModalOpen] = useState(false);
        const [triggerDisabled, setTriggerDisabled] = useState(false);

        return (
          <div>
            <button id="dt-open-drawer" type="button" onClick={() => setDrawerOpen(true)}>
              Open Drawer
            </button>
            <Drawer open={drawerOpen} onClose={() => setDrawerOpen(false)} title="Drawer">
              <button id="dt-fallback" type="button">
                Fallback Button
              </button>
              <button
                id="dt-open-modal"
                type="button"
                disabled={triggerDisabled}
                onClick={() => {
                  setModalOpen(true);
                  setTriggerDisabled(true);
                }}
              >
                Open Modal And Disable Self
              </button>
            </Drawer>
            <Modal open={modalOpen} onClose={() => setModalOpen(false)} title="Modal">
              <button id="dt-modal-ok" type="button">
                OK
              </button>
            </Modal>
          </div>
        );
      }

      await dom.render(createElement(DisabledTriggerHarness));

      const drawerBtn = globalThis.document.getElementById('dt-open-drawer') as HTMLButtonElement;
      drawerBtn.focus();
      await dom.click(drawerBtn);

      const modalTrigger = globalThis.document.getElementById('dt-open-modal') as HTMLButtonElement;
      modalTrigger.focus();
      await dom.click(modalTrigger);
      assert.equal(modalTrigger.disabled, true);

      // Closing Modal must NOT focus disabled modalTrigger or strand focus on BODY
      await dom.key(globalThis.document.activeElement!, 'Escape');
      assert.equal(globalThis.document.querySelector('.modal-backdrop'), null);
      const active = globalThis.document.activeElement as HTMLElement | null;
      assert.ok(active !== null && active !== globalThis.document.body);
      assert.ok(globalThis.document.querySelector('.drawer-slide')?.contains(active));
    } finally {
      await dom.cleanup();
    }
  });

  it('excludes [hidden], display:none, visibility:hidden, and [inert] in isElementFocusable (M17-009)', async () => {
    const dom = await createDomCtx();
    try {
      await dom.render(
        createElement(
          'div',
          null,
          createElement('button', { id: 'vis-ok', type: 'button' }, 'OK'),
          createElement('button', { id: 'hid-attr', type: 'button', hidden: true }, 'Hidden'),
          createElement(
            'div',
            { hidden: true },
            createElement('button', { id: 'hid-anc', type: 'button' }, 'Hidden Ancestor'),
          ),
          createElement(
            'div',
            { style: { display: 'none' } },
            createElement('button', { id: 'disp-none', type: 'button' }, 'Display None'),
          ),
          createElement(
            'button',
            { id: 'vis-hid', type: 'button', style: { visibility: 'hidden' } },
            'Vis Hidden',
          ),
          createElement(
            'div',
            { inert: true },
            createElement('button', { id: 'inert-btn', type: 'button' }, 'Inert'),
          ),
        ),
      );

      assert.equal(isElementFocusable(globalThis.document.getElementById('vis-ok')), true);
      assert.equal(isElementFocusable(globalThis.document.getElementById('hid-attr')), false);
      assert.equal(isElementFocusable(globalThis.document.getElementById('hid-anc')), false);
      assert.equal(isElementFocusable(globalThis.document.getElementById('disp-none')), false);
      assert.equal(isElementFocusable(globalThis.document.getElementById('vis-hid')), false);
      assert.equal(isElementFocusable(globalThis.document.getElementById('inert-btn')), false);
    } finally {
      await dom.cleanup();
    }
  });

  it('places initial focus on form/safe primary action instead of close X, blocks non-topmost backdrop click, and recovers focus when trigger unmounts (M17-010/011, M18-014)', async () => {
    const dom = await createDomCtx();
    try {
      let modalCloseCount = 0;

      function FocusAndBackdropHarness() {
        const [showTrigger, setShowTrigger] = useState(true);
        const [modalOpen, setModalOpen] = useState(false);
        const [cmdOpen, setCmdOpen] = useState(false);

        return (
          <div>
            <button id="fallback-main-btn" type="button">
              Fallback Main
            </button>
            {showTrigger ? (
              <button
                id="ephemeral-trigger"
                type="button"
                onClick={() => {
                  setModalOpen(true);
                  setShowTrigger(false);
                }}
              >
                Open Ephemeral Modal
              </button>
            ) : null}
            <Modal
              open={modalOpen}
              onClose={() => {
                modalCloseCount += 1;
                setModalOpen(false);
              }}
              title="Import Form"
              footer={
                <>
                  <button
                    id="modal-open-cmd"
                    type="button"
                    className="ui-btn ui-btn--primary"
                    onClick={() => setCmdOpen(true)}
                  >
                    继续编辑
                  </button>
                  <button id="modal-danger" type="button" className="ui-btn ui-btn--danger">
                    放弃
                  </button>
                </>
              }
            >
              <input id="modal-form-input" type="text" defaultValue="" />
            </Modal>
            <CommandDialog
              open={cmdOpen}
              query=""
              activeItemId="c1"
              groups={[{ id: 'g', heading: 'G', items: [{ id: 'c1', label: 'C1' }] }]}
              onQueryChange={() => {}}
              onActiveItemChange={() => {}}
              onSelectItem={() => setCmdOpen(false)}
              onClose={() => setCmdOpen(false)}
            />
          </div>
        );
      }

      await dom.render(createElement(FocusAndBackdropHarness));
      const trigger = globalThis.document.getElementById('ephemeral-trigger') as HTMLButtonElement;
      trigger.focus();
      await dom.click(trigger);

      // Initial focus lands on form input inside modal-body, NOT top-right close X
      const input = globalThis.document.getElementById('modal-form-input') as HTMLInputElement;
      const closeX = globalThis.document.querySelector('button[aria-label="关闭弹窗"]');
      assert.equal(globalThis.document.activeElement, input);
      assert.notEqual(globalThis.document.activeElement, closeX);

      // Open CommandDialog on top -> clicking underlying Modal backdrop must NOT close Modal
      await dom.click(globalThis.document.getElementById('modal-open-cmd')!);
      assert.ok(globalThis.document.getElementById('cmd-palette-input'));
      const modalBackdrop = globalThis.document.querySelector('.modal-backdrop')!;
      await dom.mousedown(modalBackdrop);
      await dom.click(modalBackdrop);
      assert.equal(modalCloseCount, 0, 'Non-topmost Modal backdrop click must be ignored');

      // Esc closes CommandDialog -> Esc closes Modal -> trigger is unmounted, focus recovers to fallback button (not BODY)
      await dom.key(globalThis.document.activeElement!, 'Escape');
      assert.equal(globalThis.document.getElementById('cmd-palette-input'), null);
      await dom.key(globalThis.document.activeElement!, 'Escape');
      assert.equal(globalThis.document.querySelector('.modal-backdrop'), null);
      assert.equal(globalThis.document.activeElement?.id, 'fallback-main-btn');
    } finally {
      await dom.cleanup();
    }
  });

  it('closes Popover on Shift+Tab exit and keeps PillSelect hover free of keyboard focus highlight (M17-023, M02-013)', async () => {
    const dom = await createDomCtx();
    try {
      let popOpenState = false;
      function PopAndPillHarness() {
        const [popOpen, setPopOpen] = useState(false);
        const [pillVal, setPillVal] = useState('a');
        popOpenState = popOpen;
        return (
          <div>
            <Popover
              open={popOpen}
              onOpenChange={setPopOpen}
              trigger={
                <button id="pp-trigger" type="button" onClick={() => setPopOpen((v) => !v)}>
                  Toggle
                </button>
              }
            >
              <div>
                <button id="pp-first" type="button">
                  First
                </button>
                <button id="pp-last" type="button">
                  Last
                </button>
              </div>
            </Popover>
            <PillSelect
              ariaLabel="悬停测试"
              value={pillVal}
              options={[
                { value: 'a', label: 'Opt A' },
                { value: 'b', label: 'Opt B' },
              ]}
              onChange={setPillVal}
            />
          </div>
        );
      }

      await dom.render(createElement(PopAndPillHarness));
      const popTrigger = globalThis.document.getElementById('pp-trigger') as HTMLButtonElement;
      popTrigger.focus();
      await dom.click(popTrigger);
      const popFirst = globalThis.document.getElementById('pp-first') as HTMLButtonElement;
      popFirst.focus();
      await dom.key(popFirst, 'Tab', { shiftKey: true });
      assert.equal(popOpenState, false, 'Shift+Tab from first Popover control must close Popover');
      assert.equal(globalThis.document.activeElement, popTrigger);

      // PillSelect: mouse open & hover uses .is-hovered, NOT .is-highlighted
      const pillBtn = dom.container.querySelector<HTMLButtonElement>('.ui-pill-select__trigger')!;
      await dom.click(pillBtn);
      const opts = [
        ...globalThis.document.body.querySelectorAll<HTMLButtonElement>('.ui-pill-select__option'),
      ];
      assert.equal(opts.length, 2);
      await act(async () => {
        opts[1]!.dispatchEvent(new globalThis.MouseEvent('mouseover', { bubbles: true }));
        await flushMicrotasks();
      });
      assert.equal(opts[1]!.classList.contains('is-hovered'), true);
      assert.equal(opts[1]!.classList.contains('is-highlighted'), false);

      // Keyboard ArrowDown switches back to .is-highlighted
      await dom.key(pillBtn, 'ArrowDown');
      assert.equal(
        globalThis.document.body.querySelectorAll('.ui-pill-select__option.is-highlighted').length,
        1,
      );
    } finally {
      await dom.cleanup();
    }
  });
});
