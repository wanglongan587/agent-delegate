import type { AdapterId } from '@agent-delegate/contracts';

// M3 引擎后果 chip（07 §4 S7；M3-WORKNOTES §4 C6-A）。
//
// 事实来源（全部真实，禁止照抄设计原文）：
// - `capabilities.interactiveApproval` 是 doctor 探测字段（pi=false，其余 true；codex-exec /
//   opencode-run 回退形态为 false）。
// - 超出子任务 allowPaths 的越界**从不事前拦截**：`evaluatePermissionPolicy` 不读 allowPaths，
//   四个引擎都在回合结束后 `verifyAllowPaths`，命中即把该子任务判失败。
// - pi 以 `--no-mcp` 隔离启动，没有执行前权限裁决。
// 因此设计原文的「越界时停下来问你」「越界已放行，验收时由你发现」都不上屏。

export interface EngineCapabilityFacts {
  readonly interactiveApproval: boolean;
  readonly adapterId?: AdapterId;
}

export interface EngineConsequenceChips {
  readonly canSuspend: string;
  readonly onEscape: string;
}

export function engineDisplayName(adapterId: AdapterId): string {
  switch (adapterId) {
    case 'claude-code':
      return 'Claude Code';
    case 'codex':
      return 'OpenAI Codex';
    case 'opencode':
      return 'OpenCode';
    case 'pi':
      return 'Pi Coding Agent';
    case 'antigravity':
      return 'Google Antigravity';
  }
}

const ESCAPE_BASE =
  '越界（超出子任务允许路径）不会在执行前被拦：回合结束后校验，判该子任务失败，改动留在该子任务工作树、未合入';

export function engineConsequenceChips(
  capabilities: EngineCapabilityFacts,
): EngineConsequenceChips {
  const canSuspend = capabilities.interactiveApproval
    ? '能挂起等你裁决'
    : '不能挂起：需要你裁决的操作不会停下来问你';

  // 注意：不能无条件写「工作区之外会停下来问你」——full_trust 档下工作区之外也放行。
  // 事实是「需要你裁决的操作会挂起」，是否需要裁决取决于信任档（详情里逐档写明）。
  const onEscape = capabilities.interactiveApproval
    ? `${ESCAPE_BASE}；需要你裁决的操作会挂起等你（取决于信任档）`
    : `${ESCAPE_BASE}；该引擎没有执行前裁决`;

  return { canSuspend, onEscape };
}

export function engineConsequenceShortChips(
  capabilities: EngineCapabilityFacts,
): EngineConsequenceChips {
  return {
    canSuspend: capabilities.interactiveApproval ? '能挂起等你裁决' : '不能挂起（无执行前裁决）',
    onEscape: '越界不事前拦 · 回合后校验',
  };
}

export function engineConsequenceDetailLines(
  capabilities: EngineCapabilityFacts,
): readonly string[] {
  const lines: string[] = [];
  const isOpenCode = capabilities.adapterId === 'opencode';
  if (capabilities.interactiveApproval) {
    lines.push('严格档：每个工具都要你批准');
    lines.push(
      isOpenCode
        ? '工作区内放行：工作区内的读写直接放行；工作区之外、敏感文件、OpenCode 外部目录会停下来问你'
        : '工作区内放行：工作区内的读写直接放行；工作区之外、敏感文件会停下来问你',
    );
    lines.push(
      isOpenCode
        ? '完全信任：除硬性禁止项（.git 元数据写入、歧义路径参数）外全部放行；OpenCode 外部目录仍会停下来问你；守护进程令牌文件在这一档不再特殊保护'
        : '完全信任：除硬性禁止项（.git 元数据写入、歧义路径参数）外全部放行；守护进程令牌文件在这一档不再特殊保护',
    );
  } else {
    lines.push('该引擎以隔离模式启动（不挂载权限服务），没有执行前权限裁决');
    lines.push('需要你裁决的操作不会挂起，也不会自动放行成提问');
  }
  lines.push('各引擎都在回合结束后校验子任务允许路径，越界判该子任务失败并保留在工作树未合入');
  return lines;
}
