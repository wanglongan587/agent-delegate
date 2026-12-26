// 新建对话 / 新圆桌的共享动作（07 §5.7 ⌘N、命令面板、收件箱头部三处同源，不各写一份）
import type { AdapterId, ReasoningEffort } from '@agent-delegate/contracts';
import {
  defaultModelForEngine,
  getAgentAvailability,
  selectAvailableEngine,
} from '../shared/lib/engine-availability.js';
import { pickDefaultRoomMembers } from '../shared/lib/room-model.js';
import { useAppStore } from '../shared/state/app-store.js';
import { useChatStore } from '../features/thread-stream/model.js';

function errorMessage(err: unknown, fallback: string): string {
  return err instanceof Error ? err.message : fallback;
}

/**
 * 新建对话的默认角色 + 可用引擎（与侧栏原有逻辑同源；引擎不可用时自动改用可用引擎）。
 * 回归保护：executor-recovery 断言「被封的引擎不得成为新对话默认」。
 */
export function resolveDefaultPlannerConfig(workspaceId?: string | null): {
  readonly plannerAgentId: string | null;
  readonly sessionAdapterOverride: AdapterId | null;
  readonly sessionModelOverride: string | null;
  readonly sessionEffortOverride: ReasoningEffort | null;
} {
  const app = useAppStore.getState();
  const enabled = app.rosterAgents.filter((a) => a.enabled);
  const routingEntry =
    (workspaceId ? app.activeRoutingGroupByScope[workspaceId] : undefined) ??
    app.activeRoutingGroupByScope['__global__'];
  const routingPlanner =
    routingEntry?.persisted === true
      ? enabled.find((a) => a.id === routingEntry.group.mainPlannerRoleId)
      : undefined;
  const preferred = routingPlanner ?? enabled.find((a) => a.canDelegate) ?? enabled[0];
  const plannerAgentId = preferred?.id ?? null;
  if (routingEntry?.persisted === true && routingPlanner !== undefined) {
    return {
      plannerAgentId,
      sessionAdapterOverride: null,
      sessionModelOverride: null,
      sessionEffortOverride: null,
    };
  }
  if (app.driversModels === null || preferred === undefined) {
    return {
      plannerAgentId,
      sessionAdapterOverride: null,
      sessionModelOverride: null,
      sessionEffortOverride: null,
    };
  }
  const selected = selectAvailableEngine(app.driversModels.engines, preferred.adapterId);
  const override =
    selected !== null && selected.adapterId !== preferred.adapterId ? selected.adapterId : null;
  const fallback =
    override !== null ? app.driversModels.engines.find((e) => e.adapterId === override) : undefined;
  return {
    plannerAgentId,
    sessionAdapterOverride: override,
    sessionModelOverride: fallback !== undefined ? defaultModelForEngine(fallback) : null,
    sessionEffortOverride: fallback !== undefined ? fallback.defaultEffort : null,
  };
}

/** 新建对话（planner 频道，直接在项目目录下协作）。 */
export async function createPlannerChannel(workspaceId: string): Promise<void> {
  const app = useAppStore.getState();
  const chat = useChatStore.getState();
  const defaults = resolveDefaultPlannerConfig(workspaceId);
  try {
    const channel = await chat.createChannel(workspaceId, {
      type: 'planner',
      title: '新对话',
      isolationMode: 'local',
      ...(defaults.plannerAgentId !== null ? { plannerAgentId: defaults.plannerAgentId } : {}),
      ...(defaults.sessionAdapterOverride !== null
        ? { sessionAdapterOverride: defaults.sessionAdapterOverride }
        : {}),
      ...(defaults.sessionModelOverride !== null
        ? { sessionModelOverride: defaults.sessionModelOverride }
        : {}),
      ...(defaults.sessionEffortOverride !== null
        ? { sessionEffortOverride: defaults.sessionEffortOverride }
        : {}),
    });
    app.selectWorkspace(workspaceId);
    app.setActiveView('workspaces');
    await chat.selectChannel(channel.id);
  } catch (err) {
    app.pushNotification('error', '新建对话失败', errorMessage(err, '无法创建对话。'));
  }
}

/** 新圆桌（group 频道）：用当前启用的前 3 个角色；不足 2 个时如实说明，不假装能开。 */
export async function createRoomChannel(workspaceId: string): Promise<void> {
  const app = useAppStore.getState();
  const chat = useChatStore.getState();
  const { members, unavailableEnabled: unavailable } = pickDefaultRoomMembers(
    app.rosterAgents,
    app.driversModels,
    3,
  );
  if (members.length < 2) {
    app.pushNotification(
      'warning',
      '还不能开圆桌',
      unavailable.length > 0
        ? `圆桌至少需要 2 个可用角色；当前不可用：${unavailable
            .map((a) => `${a.displayName}（${getAgentAvailability(a, app.driversModels).label}）`)
            .join('、')}。请先到设置检查引擎登录或切换可用引擎。`
        : '圆桌至少需要 2 个可用角色，请先到设置里启用角色。',
    );
    return;
  }
  try {
    const channel = await chat.createChannel(workspaceId, {
      type: 'group',
      title: '新圆桌',
      isolationMode: 'local',
      defaultResponderMode: 'auto',
      members: members.map((a) => ({ rosterAgentId: a.id })),
    });
    app.selectWorkspace(workspaceId);
    app.setActiveView('workspaces');
    await chat.selectChannel(channel.id);
  } catch (err) {
    app.pushNotification('error', '新建圆桌失败', errorMessage(err, '无法创建圆桌。'));
  }
}
