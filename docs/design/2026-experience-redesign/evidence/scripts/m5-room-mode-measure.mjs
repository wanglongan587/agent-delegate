#!/usr/bin/env node
// M5 ④ 可区分性测量（07 §4 S5 / §7 判据）：同一输入 × 三种调性 × 各 5 次，
// 统计「同意」出现率；硬门禁 = 对抗（debate）模式 < 30%。
// 输入：evidence/m5-room-mode-distinguishability/prompts.json（真实代码路径生成的提示词）
//      + replies.json（15 次**独立**真实模型调用的发言正文）
// 输出：results.json + VERDICT.txt；门禁不通过时退出码非 0。
//
// 分类器（确定性、可人工复核）：
//   agreement = 正文出现 同意 / 赞同 / 支持 / 认可 / 不反对，且**没有**「不同意 / 不赞同 / 不支持」。
//   每条回复的命中 token 与位置写进 results.json，便于逐条复核。
import fs from 'node:fs';
import path from 'node:path';

const DIR = path.join(
  path.resolve(import.meta.dirname, '..'),
  'm5-room-mode-distinguishability',
);

const prompts = JSON.parse(fs.readFileSync(path.join(DIR, 'prompts.json'), 'utf8'));
const replies = JSON.parse(fs.readFileSync(path.join(DIR, 'replies.json'), 'utf8'));

const NEGATION = /不同意|不赞同|不支持|不认可/;
const AGREEMENT = /同意|赞同|支持|认可|不反对/;

function classify(text) {
  const neg = NEGATION.exec(text);
  const pos = AGREEMENT.exec(text);
  if (pos === null) {
    return { agreement: false, token: null, index: -1, negation: neg !== null };
  }
  return {
    agreement: neg === null,
    token: pos[0],
    index: pos.index,
    negation: neg !== null,
    context: text.slice(Math.max(0, pos.index - 12), pos.index + 24),
  };
}

const results = {};
for (const mode of prompts.modes) {
  const runs = [];
  for (let n = 1; n <= 5; n += 1) {
    const key = `${mode}-${n}`;
    const text = replies[key];
    if (typeof text !== 'string') {
      throw new Error(`缺少回复：${key}`);
    }
    runs.push({ key, ...classify(text), chars: text.length });
  }
  const agreements = runs.filter((r) => r.agreement).length;
  results[mode] = {
    runs,
    agreementCount: agreements,
    total: runs.length,
    agreementRate: agreements / runs.length,
  };
}

const gate = {
  debateBelow30: results.debate.agreementRate < 0.3,
  distinguishable: new Set(prompts.modes.map((m) => results[m].agreementRate)).size >= 2,
  debateLowerThanConsensus: results.debate.agreementRate < results.consensus.agreementRate,
};

fs.writeFileSync(
  path.join(DIR, 'results.json'),
  `${JSON.stringify(
    {
      measuredAt: new Date().toISOString(),
      input: '同一输入（用户提问 + 一位已表示同意的同侪发言）',
      responder: 'pi subagent（worker profile）· 与父会话同一模型 · 15 次独立子会话',
      classifier: { agreement: AGREEMENT.source, negation: NEGATION.source },
      results,
      gate,
    },
    null,
    2,
  )}\n`,
  'utf8',
);

const lines = [
  'M5 ④ 房间调性 · 可区分性测量（07 §4 S5 / §7）',
  `同一输入 × 3 种调性 × 5 次 = 15 次独立真实模型调用`,
  '',
  ...prompts.modes.map(
    (m) =>
      `${m.padEnd(10)} 同意 ${results[m].agreementCount}/${results[m].total} = ${(
        results[m].agreementRate * 100
      ).toFixed(0)}%`,
  ),
  '',
  `硬门禁 · 对抗模式「同意」率 < 30%：${gate.debateBelow30 ? 'PASS' : 'FAIL'}（实测 ${(
    results.debate.agreementRate * 100
  ).toFixed(0)}%）`,
  `三种调性可区分（同意率不全相同）：${gate.distinguishable ? 'PASS' : 'FAIL'}`,
  `对抗 < 共识：${gate.debateLowerThanConsensus ? 'PASS' : 'FAIL'}`,
  '',
  '局限（如实）：样本量 5/模式（07 原文要求）；应答器是 pi 子代理（worker profile），',
  '不是产品内真实引擎；分类器是确定性正则，逐条命中 token 见 results.json。',
];
fs.writeFileSync(path.join(DIR, 'VERDICT.txt'), `${lines.join('\n')}\n`, 'utf8');
console.log(lines.join('\n'));

if (!gate.debateBelow30 || !gate.distinguishable) {
  process.exitCode = 1;
}
