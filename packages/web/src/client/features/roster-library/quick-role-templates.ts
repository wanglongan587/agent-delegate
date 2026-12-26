import type {
  AdapterId,
  DriversModelsResponse,
  ModelProbeEngineEntry,
  ReasoningEffort,
  RolePermissionMode,
} from '@agent-delegate/contracts';
import { adapterDisplayName } from '../../shared/lib/engine-availability.js';

export interface QuickRoleTemplate {
  readonly key: string;
  readonly displayName: string;
  readonly monogram: string;
  readonly specialtySummary: string;
  readonly preferredAdapters: readonly AdapterId[];
  readonly preferredModelPattern: RegExp;
  readonly effort: ReasoningEffort;
  readonly permissionMode: RolePermissionMode;
}

export const QUICK_ROLE_TEMPLATES: readonly QuickRoleTemplate[] = [
  {
    key: 'ar',
    displayName: '方案架构师',
    monogram: 'AR',
    specialtySummary: '高难度技术方案设计、架构边界梳理、接口契约设计与重构规划',
    preferredAdapters: ['codex', 'antigravity', 'opencode', 'claude-code'],
    preferredModelPattern: /gpt-6|gpt-5|astra|o3|claude-opus|gemini-4-neon|gemini-4-carbon/i,
    effort: 'xhigh',
    permissionMode: 'readonly_review',
  },
  {
    key: 'cr',
    displayName: '方案与代码审核员',
    monogram: 'CR',
    specialtySummary: '方案审核、代码审核、安全边界审计、竞态与回归风险复核',
    preferredAdapters: ['codex', 'antigravity', 'opencode', 'claude-code'],
    preferredModelPattern: /gpt-6|gpt-5|astra|o3|claude-opus|gemini-4-neon|gemini-4-carbon/i,
    effort: 'xhigh',
    permissionMode: 'readonly_review',
  },
  {
    key: 'fe',
    displayName: '前端页面开发',
    monogram: 'FE',
    specialtySummary: '页面布局、React 组件、CSS 样式、无障碍交互体验与前端状态联调',
    preferredAdapters: ['antigravity', 'opencode', 'pi', 'claude-code', 'codex'],
    preferredModelPattern: /antigravity|gemini.*(?:pro|neon|carbon)|claude-sonnet|minimax/i,
    effort: 'high',
    permissionMode: 'workspace_write',
  },
  {
    key: 'be',
    displayName: '核心功能开发',
    monogram: 'BE',
    specialtySummary: '后端服务、SQLite 迁移、API 接口、并发状态机与单测开发',
    preferredAdapters: ['claude-code', 'codex', 'opencode', 'pi'],
    preferredModelPattern: /claude-sonnet|gpt-5|qwen|glm/i,
    effort: 'high',
    permissionMode: 'workspace_write',
  },
  {
    key: 'qk',
    displayName: '轻量快修助手',
    monogram: 'QK',
    specialtySummary: '简单需求开发、小 Bug 快修、文案与配置微调（Pi Agent 高速直出）',
    preferredAdapters: ['pi', 'opencode', 'claude-code', 'codex'],
    preferredModelPattern: /deepseek.*flash|flash|mini|haiku|qwen|glm/i,
    effort: 'medium',
    permissionMode: 'workspace_write',
  },
];

export function synthesizePersonaPrompt(input: {
  readonly displayName: string;
  readonly specialtySummary: string;
  readonly permissionMode: RolePermissionMode;
}): string {
  const scope = input.specialtySummary.trim() || input.displayName.trim();
  if (input.permissionMode === 'readonly_review') {
    return `你是「${input.displayName.trim()}」（强制只读角色）。适用范围：${scope}。请深入勘察代码与契约，严禁直接修改文件，输出结构化设计或按 Blocker / Major / Minor 分级的审查结论。`;
  }
  return `你是「${input.displayName.trim()}」（代码开发角色）。适用范围：${scope}。请精准完成任务范围内的代码修改并自检测试，避免改动无关模块。`;
}

export function defaultEffortsForAdapter(adapterId: AdapterId): readonly ReasoningEffort[] {
  if (adapterId === 'antigravity') {
    return ['low', 'medium', 'high', 'xhigh', 'max'];
  }
  return adapterId === 'codex' || adapterId === 'pi'
    ? ['low', 'medium', 'high', 'xhigh']
    : ['low', 'medium', 'high'];
}

export function buildGroupedModelOptions(
  adapterId: AdapterId,
  currentEngine: ModelProbeEngineEntry | undefined,
  driversModels: DriversModelsResponse | null,
): {
  readonly groups: ReadonlyArray<
    readonly [string, ReadonlyArray<{ readonly value: string; readonly label: string }>]
  >;
  readonly flatValues: readonly string[];
} {
  const groups = new Map<string, Array<{ readonly value: string; readonly label: string }>>();
  const seen = new Set<string>();
  const addOption = (groupName: string, value: string, label: string): void => {
    if (seen.has(value)) return;
    seen.add(value);
    const list = groups.get(groupName) ?? [];
    list.push({ value, label });
    groups.set(groupName, list);
  };

  const magpieMetaById = new Map(
    (driversModels?.magpieCatalog?.models ?? []).map((m) => [m.id, m]),
  );

  if (driversModels?.magpieCatalog?.detected) {
    for (const m of driversModels.magpieCatalog.models) {
      if (m.isRoutingGroup) {
        continue;
      }
      const candidate = adapterId === 'codex' ? m.id : `magpie/${m.id}`;
      const groupLabel =
        m.provider === 'chatgpt' || m.provider === 'codex'
          ? 'Magpie · ChatGPT / GPT 系列'
          : m.provider === 'antigravity'
            ? 'Magpie · Antigravity'
            : m.provider === 'claude'
              ? 'Magpie · Claude'
              : `Magpie · ${m.provider}`;
      addOption(groupLabel, candidate, `${m.displayName} (${candidate})`);
    }
  }

  for (const m of currentEngine?.models ?? []) {
    const stripped = m.startsWith('magpie/') ? m.slice('magpie/'.length) : m;
    const meta = magpieMetaById.get(stripped);
    const groupLabel = m.includes('group/')
      ? 'Magpie 路由组（不建议双重路由）'
      : meta !== undefined
        ? `Magpie · ${meta.provider}`
        : `${adapterDisplayName(adapterId)} 本机模型`;
    addOption(groupLabel, m, meta !== undefined ? `${meta.displayName} (${m})` : m);
  }

  return {
    groups: [...groups.entries()],
    flatValues: [...seen],
  };
}
