import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import { INTERNAL_KIND_LABELS, classifyInternalText } from './internal-text.js';

describe('internal text classifier (07 §8.2 #14 / P5 · M0 内部文本收口)', () => {
  it('routes planner wakeup prompt echoes to system log', () => {
    assert.equal(
      classifyInternalText(
        '[Planner Wakeup] Triggers: user_message\nChannel: "渲染管线重构" (ch_ef2a92f0)\nActive Plan: none',
      ),
      'planner_wakeup',
    );
    // fake CLI 会把唤醒提示词整段回显进助手正文
    assert.equal(
      classifyInternalText('Hello from fake-claude! Echo: [Planner Wakeup] Triggers: user_message'),
      'planner_wakeup',
    );
  });

  it('routes planner MCP receipts to system log', () => {
    assert.equal(
      classifyInternalText('Planner MCP phase complete (list_roster_agents:ok, propose_plan:ok).'),
      'mcp_receipt',
    );
    assert.equal(
      classifyInternalText(
        'Planner MCP phase complete (inspect_subtask:ok, review_subtask:ok, submit_final_delivery:ok).',
      ),
      'mcp_receipt',
    );
    assert.equal(classifyInternalText('Planner MCP turn acknowledged.'), 'mcp_receipt');
  });

  it('routes plan proposal receipts (bare Plan ID / status enums) to system log', () => {
    assert.equal(
      classifyInternalText(
        '## Proposed Execution Plan: 归一化重构\n- Plan ID: `plan_7a20f34b`\n- Status: `awaiting_approval`\n\n### Subtasks\n- `st_a`: 改 a.ts',
      ),
      'plan_receipt',
    );
  });

  it('routes permission execution receipts (with raw JSON) to system log', () => {
    assert.equal(
      classifyInternalText(
        'Approved (allow_once) and executed Bash: {"command":"git push origin main","description":"Push changes to remote repository"}',
      ),
      'permission_receipt',
    );
    assert.equal(
      classifyInternalText('Approved (allow_session) permissions'),
      'permission_receipt',
    );
    assert.equal(
      classifyInternalText('Approved (allow_once) fileChange: D:\\repo'),
      'permission_receipt',
    );
    assert.equal(classifyInternalText('Denied (deny) and executed Bash: {}'), 'permission_receipt');
  });

  it('routes bare JSON payloads to system log', () => {
    assert.equal(classifyInternalText('{"command":"git push","ok":true}'), 'json_payload');
    assert.equal(classifyInternalText('[{"path":"src/a.ts","added":2}]'), 'json_payload');
  });

  it('routes roundtable router markers to system log (M0; M3 会做正式渲染)', () => {
    assert.equal(
      classifyInternalText(
        '[rebuttal:Architect][Initial architecture scope] Adversarial critique: …',
      ),
      'router_marker',
    );
  });

  it('routes mixed prose + receipt echoes to system log (unanchored receipts)', () => {
    assert.equal(
      classifyInternalText('好的，已完成。Planner MCP phase complete (propose_plan:ok).'),
      'mcp_receipt',
    );
    assert.equal(
      classifyInternalText('计划如下：\n## Proposed Execution Plan: X\n- Plan ID: `plan_1`'),
      'plan_receipt',
    );
  });

  it('routes mixed prose + permission receipts to system log', () => {
    assert.equal(
      classifyInternalText('好的。Approved (allow_once) and executed Bash: {"command":"ls"}'),
      'permission_receipt',
    );
  });

  it('never flags genuine user-facing prose or progress reports', () => {
    assert.equal(classifyInternalText('已经把行尾归一化收敛到 parser，改动见右侧。'), null);
    assert.equal(classifyInternalText('Wrote src/smoke-m3.ts (42 bytes).'), null);
    assert.equal(
      classifyInternalText('计划「归一化重构」全部子任务已就绪，可审阅总览并合入。'),
      null,
    );
    assert.equal(classifyInternalText('这里有一个 JSON 示例：{"a":1}，仅供参考。'), null);
    // 复核 N4：英文真 prose 里的普通词 Approved/Denied + 括号不得误收口
    assert.equal(
      classifyInternalText('The change was Approved (see audit log) and I proceeded.'),
      null,
    );
    assert.equal(classifyInternalText('Denied (permission review pending) for now.'), null);
    assert.equal(classifyInternalText(''), null);
    assert.equal(classifyInternalText('{not valid json'), null);
  });

  it('every kind has a Chinese label for the dock filter', () => {
    for (const label of Object.values(INTERNAL_KIND_LABELS)) {
      assert.ok(label.length > 0);
      // 标签必须含中文；MCP/JSON 等专有名词缩写允许保留
      assert.ok(/[\u4e00-\u9fff]/.test(label), `label must contain Chinese: ${label}`);
    }
  });

  it('handles ### Proposed Execution Plan, indented [rebuttal:...], fenced ```json, and false-positive prose (M08-023)', () => {
    assert.equal(classifyInternalText('### Proposed Execution Plan:\n1. task'), 'plan_receipt');
    assert.equal(classifyInternalText('  [rebuttal:round=2] 保留意见'), 'router_marker');
    assert.equal(classifyInternalText('```json\n{"ok":true}\n```'), 'json_payload');
    assert.equal(
      classifyInternalText('Approved (looks good in PR review) with follow-up notes.'),
      null,
    );
  });
});
