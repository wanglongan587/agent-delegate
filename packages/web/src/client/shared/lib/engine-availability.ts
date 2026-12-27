import {
  type AdapterId,
  type DriversModelsResponse,
  type EngineAvailabilityReason,
  type ModelProbeEngineEntry,
  type RosterAgent,
  getEngineAvailability,
} from '@agent-delegate/contracts';

export { getEngineAvailability, selectAlternativeEngine, selectAvailableEngine } from '@agent-delegate/contracts';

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
    case 'antigravity':
      return 'Antigravity';
  }
}

/** 面向任意字符串的引擎显示名收口（禁止在主 UI 直接裸露 raw adapterId）。 */
export function formatEngineDisplayName(adapterId: string): string {
  switch (adapterId) {
    case 'claude-code':
    case 'codex':
    case 'opencode':
    case 'pi':
    case 'antigravity':
      return adapterDisplayName(adapterId);
    default:
      return '执行引擎';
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
  // Native Codex configurations (e.g. ChatGPT OAuth with `model = "gpt-6.3-astra"`) must keep
  // their configured native model rather than jumping to a gateway `auto/...` alias that ChatGPT
  // Codex accounts reject.
  if (
    engine.adapterId === 'codex' &&
    typeof engine.defaultModel === 'string' &&
    engine.defaultModel.length > 0 &&
    !engine.defaultModel.includes('/')
  ) {
    return engine.defaultModel;
  }
  // Prefer an explicitly configured auto-routing model. These gateway models are designed to
  // fail over across healthy providers; a CLI-level "default" can still be a model the current
  // account cannot call (for example a provider returning 403 Consumer is forbidden).
  const autoModel = engine.models.find((model) => /(^|\/)auto(\/|$)/i.test(model));
  return autoModel ?? engine.defaultModel ?? engine.models[0] ?? null;
}

type ExecutionFailureCategory =
  | 'auth'
  | 'quota'
  | 'model_access'
  | 'workspace_guard'
  | 'permission'
  | 'timeout'
  | 'network'
  | 'unknown';

type ExecutionFailureAction =
  | 'relogin'
  | 'retry'
  | 'retry_with_other_engine'
  | 'check_network'
  | 'check_permission'
  | 'switch_model';

type ExecutionFailureIcon =
  | 'key'
  | 'gauge'
  | 'lock'
  | 'shield'
  | 'timer'
  | 'wifi'
  | 'alert';

export interface ExecutionFailurePresentation {
  readonly title: string;
  readonly guidance: string;
  readonly isQuotaFailure: boolean;
  readonly category: ExecutionFailureCategory;
  readonly action: ExecutionFailureAction;
  readonly icon: ExecutionFailureIcon;
}

const FAILURE_WORKSPACE_GUARD_RE =
  /out[-_ ]of[-_ ]scope|git_metadata_protected|read_only_violation|allow_paths verification failed|protected git metadata|git refs changed|symlink_escape|workspace mode changed|工作区保护|越界修改/i;
const FAILURE_PERMISSION_RE =
  /permission[ _-]?denied|permission_denied|policy denial|not allowed to (?:write|edit|run|execute)|outside allow[ _-]?paths|\b(?:EACCES|EPERM)\b|access denied|权限被拒(?:绝)?|权限不足|未获授权|审批被拒/i;
const FAILURE_MODEL_ACCESS_RE =
  /issue with the selected model|model[^\n]{0,80}(?:not found|not available|not allowed|forbidden|unauthori[sz]ed|no access|does not have access|may not exist|may not have access|unsupported|403)|(?:403|forbidden)[^\n]{0,80}model|consumer is forbidden|模型[^\n]{0,30}(?:无权|未授权|不可用|不存在)/i;
const FAILURE_AUTH_RE =
  /\b401\b|unauthori[sz]ed|unauthenticated|not (?:logged|signed) in|not authenticated|login required|authentication|invalid api key|\boauth\b|auth(?:entication)? failed|token expired|credentials?\b|未登录|登录已过期|登录失效|鉴权失败|认证失败|凭据/i;
const FAILURE_QUOTA_RE =
  /usage limit|rate[ _-]?limit|quota|\b429\b|\bcredit\b|insufficient balance|额度|限流|余额不足/i;
const FAILURE_TIMEOUT_RE = /\btim(?:e)?d?[ _-]?out\b|\btimeout\b|etimedout|deadline exceeded|超时/i;
const FAILURE_NETWORK_RE =
  /econnrefused|econnreset|enotfound|eai_again|socket hang up|network|failed to fetch|fetch failed|连接中断|网络/i;

function classifyExecutionFailure(
  content: string,
  failureReason: string | null | undefined,
): ExecutionFailureCategory {
  if (failureReason === 'rate_limited') {
    return 'quota';
  }
  if (failureReason === 'timed_out') {
    return 'timeout';
  }
  if (FAILURE_QUOTA_RE.test(content)) {
    return 'quota';
  }
  if (FAILURE_WORKSPACE_GUARD_RE.test(content)) {
    return 'workspace_guard';
  }
  if (FAILURE_PERMISSION_RE.test(content)) {
    return 'permission';
  }
  if (FAILURE_TIMEOUT_RE.test(content)) {
    return 'timeout';
  }
  if (FAILURE_AUTH_RE.test(content)) {
    return 'auth';
  }
  if (FAILURE_MODEL_ACCESS_RE.test(content)) {
    return 'model_access';
  }
  if (FAILURE_NETWORK_RE.test(content)) {
    return 'network';
  }
  return 'unknown';
}

function failureEngineName(adapterId: AdapterId | string | undefined): string {
  if (adapterId === undefined) {
    return '当前引擎';
  }
  if (
    adapterId === 'claude-code' ||
    adapterId === 'codex' ||
    adapterId === 'opencode' ||
    adapterId === 'pi' ||
    adapterId === 'antigravity'
  ) {
    return adapterDisplayName(adapterId);
  }
  return adapterId;
}

export function isUserStoppedReason(
  failureReason: string | null | undefined,
  errorMessage?: string | null,
): boolean {
  const reason = (failureReason ?? '').trim().toLowerCase();
  if (
    reason === 'aborted' ||
    reason === 'stopped' ||
    reason === 'user_aborted' ||
    reason === 'cancelled' ||
    reason === 'canceled'
  ) {
    return true;
  }
  const msg = (errorMessage ?? '').trim();
  return /^(?:turn\s+)?aborted\s+by\s+user\.?$/i.test(msg);
}

export function presentExecutionFailure(
  content: string,
  adapterId: AdapterId | string | undefined,
  failureReason?: string | null,
): ExecutionFailurePresentation {
  const engineName = failureEngineName(adapterId);
  const category = classifyExecutionFailure(content, failureReason);
  switch (category) {
    case 'quota':
      return {
        title: `${engineName} 额度已用完或触发限流`,
        guidance: '这条消息未能执行成功。你可以直接使用其他可用引擎重试，无需重新输入。',
        isQuotaFailure: true,
        category,
        action: 'retry_with_other_engine',
        icon: 'gauge',
      };
    case 'auth':
      return {
        title: `${engineName} 登录已失效或未登录`,
        guidance: '请先在该引擎中重新登录，或直接切换其他可用引擎重试，无需重新输入。',
        isQuotaFailure: false,
        category,
        action: 'relogin',
        icon: 'key',
      };
    case 'model_access':
      return {
        title: `${engineName} 无权使用当前模型`,
        guidance: '当前账号无法调用该模型。可切换其他可用引擎重试，或到引擎设置更换模型后继续。',
        isQuotaFailure: false,
        category,
        action: 'switch_model',
        icon: 'lock',
      };
    case 'workspace_guard':
      return {
        title: `${engineName} 触发工作区保护拦截`,
        guidance:
          '引擎执行已结束，但检测到超出允许范围的文件或只读/Git 保护路径变动。切换其他引擎通常无法解决此问题，请展开原始错误核对被拦截路径。',
        isQuotaFailure: false,
        category,
        action: 'check_permission',
        icon: 'shield',
      };
    case 'permission':
      return {
        title: `${engineName} 权限被拒绝`,
        guidance: '本次请求未获得所需授权，已保留失败现场。请检查权限策略或批准授权后重试。',
        isQuotaFailure: false,
        category,
        action: 'check_permission',
        icon: 'shield',
      };
    case 'timeout':
      return {
        title: `${engineName} 执行超时`,
        guidance: '本轮在限定时间内未完成，已保留失败现场。可直接重试，或切换更快的可用引擎。',
        isQuotaFailure: false,
        category,
        action: 'retry',
        icon: 'timer',
      };
    case 'network':
      return {
        title: `${engineName} 网络连接异常`,
        guidance: '未收到完整响应，已保留失败现场。请检查本机网络或引擎连通性后重试。',
        isQuotaFailure: false,
        category,
        action: 'check_network',
        icon: 'wifi',
      };
    default:
      return {
        title: `${engineName} 执行失败`,
        guidance: '已保留失败现场。你可以重试，或先切换其他可用引擎再继续。',
        isQuotaFailure: false,
        category: 'unknown',
        action: 'retry_with_other_engine',
        icon: 'alert',
      };
  }
}

interface AgentEngineAvailability {
  readonly available: boolean;
  readonly reason: EngineAvailabilityReason | 'disabled';
  readonly label: string;
  readonly detail: string;
}

/**
 * Resolves whether a roster agent can currently speak: the role must be enabled and its bound
 * engine must be ready according to the latest model probe. A missing probe is treated
 * conservatively as available (never block the UI before the first probe completes).
 */
export function getAgentAvailability(
  agent: Pick<RosterAgent, 'enabled' | 'adapterId'>,
  driversModels: DriversModelsResponse | null,
): AgentEngineAvailability {
  if (!agent.enabled) {
    return {
      available: false,
      reason: 'disabled',
      label: '未启用',
      detail: '该角色已停用，请在角色设置中重新启用',
    };
  }
  if (driversModels === null || !Array.isArray(driversModels.engines)) {
    return {
      available: true,
      reason: 'ready',
      label: '可用',
      detail: '尚未获取引擎探测结果，暂按可用处理',
    };
  }
  const anyUsableEngine = driversModels.engines.some((entry) => getEngineAvailability(entry).usable);
  if (!anyUsableEngine) {
    return {
      available: true,
      reason: 'ready',
      label: '待验证',
      detail: '当前没有已就绪的引擎，暂不预先禁用角色；实际运行时将给出诊断',
    };
  }
  const engine = driversModels.engines.find((entry) => entry.adapterId === agent.adapterId);
  if (engine === undefined) {
    return {
      available: true,
      reason: 'ready',
      label: '可用',
      detail: '未找到该引擎的探测结果，暂按可用处理',
    };
  }
  const availability = getEngineAvailability(engine);
  if (availability.reason === 'auth_unknown') {
    // Probe could not determine credential state; do not block an explicitly configured role.
    return {
      available: true,
      reason: availability.reason,
      label: engineAvailabilityLabel(availability.reason),
      detail: engineAvailabilityDetail(engine),
    };
  }
  return {
    available: availability.usable,
    reason: availability.reason,
    label: availability.reason === 'ready' ? '可用' : engineAvailabilityLabel(availability.reason),
    detail: engineAvailabilityDetail(engine),
  };
}

