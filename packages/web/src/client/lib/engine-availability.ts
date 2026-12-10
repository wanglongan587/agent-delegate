import {
  type AdapterId,
  type EngineAvailabilityReason,
  type ModelProbeEngineEntry,
  getEngineAvailability,
} from '@agent-delegate/shared';

export { getEngineAvailability, selectAlternativeEngine, selectAvailableEngine } from '@agent-delegate/shared';

export function adapterDisplayName(adapterId: AdapterId): string {
  switch (adapterId) {
    case 'claude-code':
      return 'Claude Code';
    case 'codex':
      return 'Codex';
    case 'opencode':
      return 'OpenCode';
    case 'pi':
      return 'Pi';
  }
}

export function engineAvailabilityLabel(reason: EngineAvailabilityReason): string {
  switch (reason) {
    case 'ready':
      return '可用';
    case 'not_installed':
      return '未安装';
    case 'unauthenticated':
      return '未登录';
    case 'auth_unknown':
      return '待验证';
    case 'quota_blocked':
      return '额度耗尽';
    case 'probe_error':
      return '探测失败';
  }
}

export function engineAvailabilityDetail(engine: ModelProbeEngineEntry): string {
  const availability = getEngineAvailability(engine);
  switch (availability.reason) {
    case 'ready':
      return '已安装并完成认证';
    case 'not_installed':
      return '未检测到本地 CLI，请先安装';
    case 'unauthenticated':
      return '请先在该 CLI 中完成登录';
    case 'auth_unknown':
      return '请重新扫描并确认登录状态';
    case 'quota_blocked':
      return '订阅额度已用完或触发限流，请等待重置或选择其他引擎';
    case 'probe_error':
      return engine.error ?? '本地引擎探测失败，请重新扫描';
  }
}

export function defaultModelForEngine(
  engine: ModelProbeEngineEntry | undefined,
): string | null {
  if (engine === undefined) {
    return null;
  }
  // Prefer an explicitly configured auto-routing model. These gateway models are designed to
  // fail over across healthy providers; a CLI-level "default" can still be a model the current
  // account cannot call (for example a provider returning 403 Consumer is forbidden).
  const autoModel = engine.models.find((model) => /(^|\/)auto(\/|$)/i.test(model));
  return autoModel ?? engine.defaultModel ?? engine.models[0] ?? null;
}

export interface ExecutionFailurePresentation {
  readonly title: string;
  readonly guidance: string;
  readonly isQuotaFailure: boolean;
}

export function presentExecutionFailure(
  content: string,
  adapterId: AdapterId | undefined,
): ExecutionFailurePresentation {
  const isQuotaFailure = /usage limit|rate[ _-]?limit|quota|429|额度|限流/i.test(content);
  const engineName = adapterId === undefined ? '当前引擎' : adapterDisplayName(adapterId);
  if (isQuotaFailure) {
    return {
      title: `${engineName} 额度已用完或触发限流`,
      guidance: '这条消息未能执行成功。你可以直接使用其他可用引擎重试，无需重新输入。',
      isQuotaFailure: true,
    };
  }
  return {
    title: `${engineName} 执行失败`,
    guidance: '已保留失败现场。你可以重试，或先切换其他可用引擎再继续。',
    isQuotaFailure: false,
  };
}

