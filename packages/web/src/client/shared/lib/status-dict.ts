// M0 状态中文化（07-FINAL-DESIGN §5.5 状态词典 / §8.2 #8 / P5）。
// STATUS_DICT 逐字沿用 prototype/data.js 的词典（唯一来源）；
// 后端枚举 → 中文词的映射在这里收口，任何组件不得再把裸枚举渲染上屏。
import type {
  ExecutionPlanStatus,
  ProcessRunStatus,
  SubtaskRunStatus,
  SubtaskStatus,
} from '@agent-delegate/contracts';

export interface StatusDictEntry {
  readonly word: string;
  readonly todo: string;
}

export const STATUS_DICT: Readonly<Record<string, StatusDictEntry>> = {
  running: { word: '进行中', todo: '不用管，做完会告诉你' },
  done: { word: '已完成', todo: '等你回来看' },
  needs_you: { word: '需要你', todo: '不处理它就停在那儿' },
  await_approval: { word: '待你批准', todo: '批准后才会动文件' },
  ready_to_merge: { word: '待你验收', todo: '看过改动才能合入' },
  merged: { word: '已合入', todo: '已在 main 上' },
  failed: { word: '验证失败', todo: '合入前必须处理' },
  conflict: { word: '有冲突', todo: '合入前必须处理' },
  stalled: { word: '无进展', todo: '可以先不管' },
  revising: { word: '计划需修订', todo: '合入前必须处理' },
};

const PLAN_STATUS_WORDS: Readonly<Record<ExecutionPlanStatus, string>> = {
  draft: '草稿',
  awaiting_approval: STATUS_DICT.await_approval!.word,
  running: STATUS_DICT.running!.word,
  paused: '已暂停',
  ready_to_merge: STATUS_DICT.ready_to_merge!.word,
  merged: STATUS_DICT.merged!.word,
  failed: STATUS_DICT.failed!.word,
  cancelled: '已取消',
};

const SUBTASK_STATUS_WORDS: Readonly<Record<SubtaskStatus, string>> = {
  pending: '等待依赖',
  ready: '排队就绪',
  running: STATUS_DICT.running!.word,
  awaiting_review: '待审阅',
  changes_requested: '需返工',
  merge_conflict: STATUS_DICT.conflict!.word,
  merged: STATUS_DICT.done!.word,
  paused: '已暂停',
  rate_limited: '限流等待',
  failed: STATUS_DICT.failed!.word,
  cancelled: '已取消',
};

const RUN_STATUS_WORDS: Readonly<Record<ProcessRunStatus, string>> = {
  starting: '启动中',
  running: STATUS_DICT.running!.word,
  stopping: '停止中',
  completed: STATUS_DICT.done!.word,
  failed: '失败',
  stopped: '已停止',
  timed_out: '已超时',
};

export function planStatusWord(status: ExecutionPlanStatus): string {
  return PLAN_STATUS_WORDS[status] ?? '未知状态';
}

export function subtaskStatusWord(status: SubtaskStatus): string {
  return SUBTASK_STATUS_WORDS[status] ?? '未知状态';
}

export function runStatusWord(status: ProcessRunStatus): string {
  return RUN_STATUS_WORDS[status] ?? '未知状态';
}

const SUBTASK_RUN_STATUS_WORDS: Readonly<Record<SubtaskRunStatus, string>> = {
  running: STATUS_DICT.running!.word,
  completed: STATUS_DICT.done!.word,
  failed: '失败',
  rate_limited: '限流等待',
  aborted: '已中止',
  timed_out: '已超时',
};

export function subtaskRunStatusWord(status: SubtaskRunStatus): string {
  return SUBTASK_RUN_STATUS_WORDS[status] ?? '未知状态';
}

/** 返回某状态的下一步引导说明（STATUS_DICT.todo，唯一来源）。 */
export function statusNextStep(key: string): string {
  return STATUS_DICT[key]?.todo ?? '';
}

/** 权限分类中文标签（P5 去英文化与去生硬术语：不渲染 `MCP 工具` 或裸枚举）。 */
export function permissionCategoryLabel(category: string): string {
  switch (category) {
    case 'bash':
    case 'shell':
      return '命令执行';
    case 'edit':
      return '文件编辑';
    case 'write':
      return '文件写入';
    case 'read':
      return '文件读取';
    case 'network':
      return '网络访问';
    case 'mcp':
      return '外部工具';
    default:
      return '其他操作';
  }
}

/** 文件变更状态的中文标签（aria-label / 读屏友好，07 P5）。 */
export function fileChangeStatusLabel(status: string): string {
  switch (status) {
    case 'added':
      return '新增';
    case 'modified':
      return '修改';
    case 'deleted':
      return '删除';
    case 'renamed':
      return '重命名';
    case 'untracked':
      return '未跟踪';
    default:
      return '变更';
  }
}