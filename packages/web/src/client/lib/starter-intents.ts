import type { Workspace } from '@agent-delegate/contracts';

export type StarterIntentKind = 'review' | 'plan' | 'ask';

export interface FirstRunIntentMeta {
  readonly id: StarterIntentKind;
  readonly channelTitle: string;
  readonly title: string;
  readonly description: string;
  readonly draftPrompt: string;
}

export interface ThreadStarterPrompt {
  readonly title: string;
  readonly prompt: string;
}

/** 首启意图与空线程快捷提示词的唯一数据源（M07-039：只填草稿，绝不自动发送）。 */
export const FIRST_RUN_INTENTS: Readonly<Record<StarterIntentKind, FirstRunIntentMeta>> = {
  review: {
    id: 'review',
    channelTitle: '新圆桌',
    title: '让团队评审一个方案',
    description: '开一个圆桌，让几位角色各自表态。',
    draftPrompt: '@所有人 请各自从擅长视角评估当前方案的可行性与边界问题。',
  },
  plan: {
    id: 'plan',
    channelTitle: '新任务',
    title: '把改动拆成并行任务',
    description: '规划者出计划，你批准后才会派工、才会动文件。',
    draftPrompt: '把这次改动拆成可并行的子任务，出一份执行计划。',
  },
  ask: {
    id: 'ask',
    channelTitle: '新问题',
    title: '问一个问题',
    description: '规划者先回答；要改文件仍然需要你批准。',
    draftPrompt: '先只读探查并回答这个问题，不要改文件。',
  },
};

export function getThreadStarterPrompts(
  isRoom: boolean,
  workspaceKind: Workspace['kind'],
): readonly ThreadStarterPrompt[] {
  if (isRoom) {
    return [
      {
        title: '讨论当前项目架构与重构方案',
        prompt: '请各位结合当前项目代码，给出结构优化与潜在风险建议。',
      },
      {
        title: `@所有人 · ${FIRST_RUN_INTENTS.review.title}`,
        prompt: FIRST_RUN_INTENTS.review.draftPrompt,
      },
    ];
  }

  if (workspaceKind === 'git') {
    return [
      {
        title: '概览当前仓库结构与核心入口',
        prompt: '请阅读当前目录的关键模块与入口文件，总结整体结构并指出潜在风险。',
      },
      {
        title: FIRST_RUN_INTENTS.plan.title,
        prompt: FIRST_RUN_INTENTS.plan.draftPrompt,
      },
    ];
  }

  return [
    {
      title: '整理当前目录的核心文件与主题',
      prompt: '请先梳理当前工作目录的核心文档与文件结构，帮我总结重点与待办事项。',
    },
    {
      title: FIRST_RUN_INTENTS.plan.title,
      prompt: '请根据当前目录内容把本次任务拆成可并行推进的步骤，先给我看执行计划。',
    },
  ];
}
