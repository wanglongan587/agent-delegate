import { type ReactElement, useMemo } from 'react';
import { DelegationLiveSidebar } from '../features/delegation-flow/index.js';
import { usePlanStore } from '../features/plan-dag/model.js';
import { useChatStore } from '../features/thread-stream/model.js';
import { resolveChannelPlan } from '../shared/lib/plan-selector.js';
import { useAppStore } from '../shared/state/app-store.js';

export function AppTopologySidebar(): ReactElement | null {
  const topologySidebarOpen = useAppStore((s) => s.topologySidebarOpen);
  const pendingPermissions = useAppStore((s) => s.pendingPermissions);
  const selectedChannelId = useChatStore((s) => s.selectedChannelId);
  const channelsByWorkspace = useChatStore((s) => s.channelsByWorkspace);
  const messagesByChannel = useChatStore((s) => s.messagesByChannel);
  const liveStreamsByRunId = useChatStore((s) => s.liveStreamsByRunId);
  const plansByWorkspace = usePlanStore((s) => s.plansByWorkspace);
  const planDetailsById = usePlanStore((s) => s.planDetailsById);

  const activeChannel = useMemo(() => {
    if (selectedChannelId === null) return null;
    for (const list of Object.values(channelsByWorkspace)) {
      const hit = list.find((c) => c.id === selectedChannelId);
      if (hit !== undefined) return hit;
    }
    return null;
  }, [selectedChannelId, channelsByWorkspace]);

  const messages = useMemo(
    () => (selectedChannelId !== null ? (messagesByChannel[selectedChannelId] ?? []) : []),
    [selectedChannelId, messagesByChannel],
  );

  const channelLiveStreams = useMemo(() => {
    if (selectedChannelId === null) return [];
    return Object.values(liveStreamsByRunId).filter((s) => s.channelId === selectedChannelId);
  }, [selectedChannelId, liveStreamsByRunId]);

  const activePlanDetail = useMemo(() => {
    if (activeChannel === null || activeChannel.type !== 'planner') return null;
    const resolved = resolveChannelPlan({
      workspaceId: activeChannel.workspaceId,
      channelId: activeChannel.id,
      channelsByWorkspace,
      plansByWorkspace,
      planDetailsById,
    });
    return resolved.detail ?? null;
  }, [activeChannel, channelsByWorkspace, plansByWorkspace, planDetailsById]);

  const pendingPermissionCount = useMemo(() => {
    if (activeChannel === null) return 0;
    const subtaskIds = new Set(activePlanDetail?.subtasks.map((s) => s.id) ?? []);
    return pendingPermissions.filter(
      (p) =>
        p.status === 'pending' &&
        (p.channelId === activeChannel.id ||
          (typeof p.subtaskId === 'string' && subtaskIds.has(p.subtaskId))),
    ).length;
  }, [activeChannel, activePlanDetail, pendingPermissions]);

  if (!topologySidebarOpen) return null;

  return (
    <DelegationLiveSidebar
      activeChannel={activeChannel}
      messages={messages}
      channelLiveStreams={channelLiveStreams}
      activePlanSubtasks={activePlanDetail?.subtasks ?? []}
      pendingPermissionCount={pendingPermissionCount}
    />
  );
}
