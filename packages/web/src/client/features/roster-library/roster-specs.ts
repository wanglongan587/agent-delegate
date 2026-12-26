import type { AdapterId, ReasoningEffort, TrustMode } from '@agent-delegate/contracts';
import { engineDisplayName } from '../../shared/lib/engine-consequences.js';

export const TRUST_MODE_SPECS: Readonly<
  Record<TrustMode, { readonly label: string; readonly effect: string; readonly when: string }>
> = {
  strict: {
    label: '严格',
    effect: '每个工具都要你批准',
    when: '评审、调研',
  },
  sandbox_smart: {
    label: '工作区内放行',
    effect: '工作区内的读写直接放行；工作区之外、敏感文件、OpenCode 外部目录会停下来问你',
    when: '默认档',
  },
  full_trust: {
    label: '完全信任',
    effect:
      '除硬性禁止项（.git 元数据写入、歧义路径参数）外全部放行；OpenCode 外部目录仍会停下来问你；守护进程令牌文件在这一档不再特殊保护',
    when: '不推荐',
  },
};

export function plannerIncompatibleMessage(adapterId: AdapterId): string {
  if (adapterId === 'pi') {
    return 'Pi Coding Agent 当前版本不支持 Planner MCP 工具，不能绑定到「可担任 Planner（可委派）」的角色。请升级至支持内置 MCP 的 Pi Coding Agent（@earendil-works/pi-coding-agent），改选 Google Antigravity / Claude Code / OpenAI Codex / OpenCode，或取消勾选「可担任 Planner」。';
  }
  return `${engineDisplayName(adapterId)} 不支持 Planner MCP 工具，不能绑定到「可担任 Planner（可委派）」的角色。请改选 Google Antigravity / Claude Code / OpenAI Codex / OpenCode，或取消勾选「可担任 Planner」。`;
}

export function defaultSupportedEfforts(adapterId: AdapterId): readonly ReasoningEffort[] {
  if (adapterId === 'antigravity') {
    return ['low', 'medium', 'high', 'xhigh', 'max'];
  }
  return adapterId === 'codex' || adapterId === 'pi'
    ? ['low', 'medium', 'high', 'xhigh']
    : ['low', 'medium', 'high'];
}

export function deriveSpecialtySummary(personaPrompt: string): string {
  const firstLine = personaPrompt
    .split(/\r?\n/)
    .map((line) => line.trim())
    .find((line) => line.length > 0);
  if (!firstLine) {
    return '';
  }
  return firstLine.slice(0, 120);
}

export function sameStringList(a: readonly string[], b: readonly string[]): boolean {
  if (a.length !== b.length) {
    return false;
  }
  for (let i = 0; i < a.length; i += 1) {
    if (a[i] !== b[i]) {
      return false;
    }
  }
  return true;
}

export const CUSTOM_MODEL_OPTION = '__custom__';

export interface RosterErrorState {
  readonly message: string;
  readonly retryable: boolean;
}
