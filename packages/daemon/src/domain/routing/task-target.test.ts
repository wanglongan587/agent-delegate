import assert from 'node:assert/strict';
import { it } from 'node:test';
import { taskTarget } from './task-target.js';
const tasks = ['修复订单重复下单', '实现 CSV 导出'].map((title, i) => ({
  taskId: i + 1,
  title,
  groupId: 'g',
  groupName: '日常',
  revision: 1,
  version: 1,
}));
it('never guesses between orders and exports and recognizes explicit independent work', () => {
  const only = tasks.slice(0, 1);
  assert.equal(taskTarget('再补个测试', []), null);
  assert.equal(taskTarget('修复导出并补测试', only), null);
  assert.equal(taskTarget('新任务：给订单补测试', tasks), null);
  assert.equal(taskTarget('继续', only), 1);
  assert.equal(taskTarget('第二个方案可行，开始实现', only), 1);
  assert.equal(taskTarget('给订单补个并发测试', tasks), 1);
  assert.equal(taskTarget('关于 csv 的性能', tasks), 2);
  assert.equal(taskTarget('再补个测试', tasks), undefined);
  assert.equal(taskTarget('再补个测试', only), 1);
  assert.equal(taskTarget('关于订单和导出', tasks), undefined);
  assert.equal(taskTarget('迁移网站语言', tasks), null);
  assert.equal(taskTarget('继续实现 CSV 导出', tasks), 2);
});

it('distinguishes mentions of a title from weak overlaps and new requests', () => {
  const titles = (...names: string[]) =>
    names.map((title, i) => ({ ...tasks[0]!, taskId: i + 1, title }));
  assert.equal(taskTarget('排查订单重复', titles('订单', '订单详情')), 1);
  assert.equal(taskTarget('查天气预报', titles('天')), null);
  assert.equal(taskTarget('订单是否需要重试', tasks), undefined);
  assert.equal(taskTarget('针对订单增加新任务入口', tasks), 1);
  assert.equal(taskTarget('明天再讨论', tasks), null);
  assert.equal(taskTarget('第十二个方案可行', tasks), undefined);
  assert.equal(taskTarget('给它补并发回归测试', tasks), undefined);
  assert.equal(taskTarget('关于 abc 的修改', titles('a 方案', 'bc 方案')), null);
  assert.equal(taskTarget('针对订单修改导出', titles('单导', '订单排查')), 2);
});
