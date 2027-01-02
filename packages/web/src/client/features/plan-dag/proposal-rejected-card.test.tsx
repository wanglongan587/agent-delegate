// M5 ①「提案被拦」卡 · 组件级契约（红→绿）
// 依据 07 §6 失败态（两个子任务改同一文件 → 计划期拦，用户能做什么：合并 / 串行化 / 缩小允许路径）
// + P5（内部文本不上屏）+ 裁决「三动作 = 给规划者 agent 的指令，不做直接编辑 DAG/allowPaths 的 UI」。
import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import { Window } from 'happy-dom';
import { act, createElement } from 'react';
import type * as C from '@agent-delegate/contracts';
import type { PlanProposalRejectedMetadata } from '@agent-delegate/contracts';
import { DelegationList, PlanApprovalCard, PlanProposalRejectedCard } from './index.js';

async function flushMicrotasks(ticks = 6): Promise<void> {
  for (let i = 0; i < ticks; i += 1) {
    await new Promise<void>((resolve) => {
      setTimeout(resolve, 0);
    });
  }
}

async function createDomCtx(): Promise<{
  readonly container: HTMLElement;
  render(el: ReturnType<typeof createElement>): Promise<void>;
  click(el: Element): Promise<void>;
  cleanup(): Promise<void>;
}> {
  const win = new Window({ url: 'http://127.0.0.1:4123/', width: 1440, height: 900 });
  const keys = [
    'window',
    'document',
    'location',
    'history',
    'HTMLElement',
    'Element',
    'Node',
    'Event',
    'MouseEvent',
    'IS_REACT_ACT_ENVIRONMENT',
  ] as const;
  const prev = new Map<string, PropertyDescriptor | undefined>();
  for (const key of keys) {
    prev.set(key, Object.getOwnPropertyDescriptor(globalThis, key));
  }
  const values: Record<string, unknown> = {
    window: win,
    document: win.document,
    location: win.location,
    history: win.history,
    HTMLElement: win.HTMLElement,
    Element: win.Element,
    Node: win.Node,
    Event: win.Event,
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
    async cleanup() {
      await act(async () => {
        root.unmount();
      });
      await win.close();
      for (const key of keys) {
        const desc = prev.get(key);
        if (desc === undefined) {
          delete (globalThis as Record<string, unknown>)[key];
        } else {
          Object.defineProperty(globalThis, key, desc);
        }
      }
    },
  };
}

const rejected: PlanProposalRejectedMetadata = {
  reason: 'allow_paths_overlap',
  plannerAgentId: 'ag_planner',
  overlaps: [{ subtaskIds: ['st_a', 'st_b'], paths: [['src/engine', 'src/engine/parser.ts']] }],
  planStillExists: false,
};

const INTERNAL_TEXT = /allow_paths_overlap|proposal_rejected|planProposalRejected|\{|\}|"|\[/;

describe('M5 ① 提案被拦卡', () => {
  it('渲染 07 §6 文案的冲突对 + 三个动作，且屏幕上没有内部文本', async () => {
    const dom = await createDomCtx();
    try {
      await dom.render(
        createElement(PlanProposalRejectedCard, {
          rejected,
          superseded: false,
          onSendInstruction: async () => {},
        }),
      );
      const text = dom.container.textContent ?? '';
      assert.match(text, /提案被拦/);
      assert.match(text, /st_a 与 st_b 都会碰 src\/engine（含 src\/engine\/parser\.ts）/);
      assert.match(text, /计划在计划期就被拦下，没有创建/);
      for (const label of ['合并', '串行化', '缩小允许路径']) {
        assert.ok(text.includes(label), `缺少动作：${label}`);
      }
      assert.match(text, /不会直接改计划/);
      assert.doesNotMatch(text, INTERNAL_TEXT, `内部文本上屏：${text}`);
      assert.equal(dom.container.querySelectorAll('button').length, 3);
    } finally {
      await dom.cleanup();
    }
  });

  it('点「合并」→ 把指令发给规划者（含冲突对），并如实说明接下来会发生什么', async () => {
    const dom = await createDomCtx();
    const sent: string[] = [];
    try {
      await dom.render(
        createElement(PlanProposalRejectedCard, {
          rejected,
          superseded: false,
          onSendInstruction: async (instruction) => {
            sent.push(instruction);
          },
        }),
      );
      const mergeButton = [...dom.container.querySelectorAll('button')].find((b) =>
        (b.textContent ?? '').includes('合并'),
      );
      assert.ok(mergeButton !== undefined);
      await dom.click(mergeButton);
      assert.equal(sent.length, 1);
      assert.match(sent[0] ?? '', /合并成一个子任务/);
      assert.match(sent[0] ?? '', /st_a 与 st_b 都会碰 src\/engine（含 src\/engine\/parser\.ts）/);
      const text = dom.container.textContent ?? '';
      assert.match(text, /已把指令发给规划者，等它重新出计划/);
      assert.match(text, /它仍可能再提一次重叠的提案/);
    } finally {
      await dom.cleanup();
    }
  });

  it('指令发送失败 → 如实显示失败原因，不谎称已发送', async () => {
    const dom = await createDomCtx();
    try {
      await dom.render(
        createElement(PlanProposalRejectedCard, {
          rejected,
          superseded: false,
          onSendInstruction: async () => {
            throw new Error('网络不通');
          },
        }),
      );
      const serializeButton = [...dom.container.querySelectorAll('button')].find((b) =>
        (b.textContent ?? '').includes('串行化'),
      );
      assert.ok(serializeButton !== undefined);
      await dom.click(serializeButton);
      const text = dom.container.textContent ?? '';
      assert.match(text, /指令没有发出去：网络不通/);
      assert.doesNotMatch(text, /已把指令发给规划者/);
    } finally {
      await dom.cleanup();
    }
  });

  it('update_plan_dag 被拒（planStillExists=true）→ 写「计划没有改动」而不是「没有创建」', async () => {
    const dom = await createDomCtx();
    try {
      await dom.render(
        createElement(PlanProposalRejectedCard, {
          rejected: { ...rejected, planStillExists: true },
          superseded: false,
          onSendInstruction: async () => {},
        }),
      );
      const text = dom.container.textContent ?? '';
      assert.match(text, /计划没有改动/);
      assert.doesNotMatch(text, /没有创建/);
    } finally {
      await dom.cleanup();
    }
  });

  it('planStillExists 未知（历史卡片）→ 不下结论，只让用户看线程里的实际状态', async () => {
    const dom = await createDomCtx();
    try {
      await dom.render(
        createElement(PlanProposalRejectedCard, {
          rejected: { ...rejected, planStillExists: undefined },
          superseded: false,
          onSendInstruction: async () => {},
        }),
      );
      const text = dom.container.textContent ?? '';
      assert.match(text, /计划是否已创建，以线程里的实际状态为准/);
      assert.doesNotMatch(text, /没有创建/);
    } finally {
      await dom.cleanup();
    }
  });

  it('空 allowPaths 全集冲突 → 渲染「整个工作区」且不泄露内部文本', async () => {
    const dom = await createDomCtx();
    try {
      await dom.render(
        createElement(PlanProposalRejectedCard, {
          rejected: {
            reason: 'allow_paths_overlap',
            plannerAgentId: 'ag_planner',
            overlaps: [
              { subtaskIds: ['st_a', 'st_b'], paths: [['.', 'src/a.ts']] },
              { subtaskIds: ['st_c', 'st_d'], paths: [['.', '.']] },
            ],
            planStillExists: false,
          },
          superseded: false,
          onSendInstruction: async () => {},
        }),
      );
      const text = dom.container.textContent ?? '';
      assert.match(text, /st_a 与 st_b 都会碰 整个工作区（含 src\/a\.ts）/);
      assert.match(text, /st_c 与 st_d 都会碰 整个工作区/);
      assert.doesNotMatch(text, INTERNAL_TEXT, `内部文本上屏：${text}`);
    } finally {
      await dom.cleanup();
    }
  });

  it('已有新提案（superseded）→ 降级为历史记录，不渲染动作、不再声称需要你', async () => {
    const dom = await createDomCtx();
    try {
      await dom.render(
        createElement(PlanProposalRejectedCard, {
          rejected,
          superseded: true,
          onSendInstruction: async () => {
            throw new Error('不应被调用');
          },
        }),
      );
      const text = dom.container.textContent ?? '';
      assert.match(text, /已经有新的计划提案，这张卡是历史记录/);
      assert.equal(dom.container.querySelectorAll('button').length, 0);
      assert.doesNotMatch(text, /需要你/);
    } finally {
      await dom.cleanup();
    }
  });

  it('PlanApprovalCard renders restatement & DelegationList /poteto-mode collapses healthy subtasks', async () => {
    const dom = await createDomCtx();
    const plan = { id: 'p', title: 'P', summary: 'S', status: 'awaiting_approval' };
    const sub = { id: 's', title: 'U', dependsOn: [], allowPaths: [], verifyCommand: 'pnpm test' };
    const c1 = { id: 'c', title: 'S', sourceMessageIds: [2], agreedDecisions: ['Keep pure'] };
    const c2 = {
      acceptanceCriteria: ['Return 400 (#2)'],
      clauses: [{ id: 'cl_1', kind: 'acceptance', text: 'Return 400 (#2)', sourceMessageIds: [2] }],
      excludedScope: ['No cache'],
    };
    const rosterMap = new Map<string, C.RosterAgent>();
    const ap = { plan, subtasks: [sub], rosterMap, requirementCard: { ...c1, ...c2 } };
    const rPlan = { ...plan, status: 'running', approvedAt: '2026-12-30T00:00:00.000Z' };
    const rSub = { ...sub, status: 'running' };
    try {
      await dom.render(createElement(PlanApprovalCard, ap as never));
      const cardText = dom.container.querySelector('.plan-restatement-card')?.textContent ?? '';
      assert.match(cardText, /开工前契约复述与删改确认.*Keep pure.*Return 400.*#2.*No cache/);
      assert.equal(
        cardText.includes('(#2) #2'),
        false,
        'UX-05: must not duplicate #msgId badge when already present in criterion text',
      );
      assert.match(cardText, /pnpm test/);
      for (const hasPendingPermission of [false, true]) {
        const dl = {
          plan: rPlan,
          subtasks: [rSub],
          rosterMap,
          potetoMode: true,
          hasPendingPermission,
        };
        await dom.render(createElement(DelegationList, dl as never));
        assert.equal(
          Boolean(dom.container.querySelector('.delegation-list')),
          hasPendingPermission,
        );
      }
    } finally {
      await dom.cleanup();
    }
  });
});
