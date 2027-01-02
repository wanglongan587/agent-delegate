import {
  getEngineAvailability,
  type DoctorReport,
  type RosterAgent,
  type TaskRoutingGroup,
} from '@agent-delegate/contracts';

export function matchesSource(group: TaskRoutingGroup, agent: RosterAgent): boolean {
  const sources = group.classifierConfig.sources;
  return (
    !sources ||
    sources.some(
      (s) =>
        s.roleId === agent.id &&
        (s.purposes === undefined || s.purposes.includes('foreground')) &&
        s.adapterId === agent.adapterId &&
        s.model === (agent.model ?? null),
    )
  );
}

export function reviewCandidates(
  group: TaskRoutingGroup,
  agents: readonly RosterAgent[],
  doctor: DoctorReport | null,
  limited?: ReadonlySet<string>,
) {
  return dutyCandidates(group, 'team_review', agents, doctor, limited);
}
export function dutyCandidates(
  group: TaskRoutingGroup,
  ruleId: string,
  agents: readonly RosterAgent[],
  doctor: DoctorReport | null,
  limited?: ReadonlySet<string>,
) {
  const ids = group.rules.find((r) => r.enabled && r.id === ruleId)?.targetRoleIds ?? [];
  return ids.flatMap((id) => {
    const a = agents.find((role) => role.id === id);
    if (!a?.enabled || !matchesSource(group, a) || limited?.has(id)) return [];
    if (['team_execute', 'team_test'].includes(ruleId) && a.permissionMode === 'readonly_review')
      return [];
    const health = doctor?.adapters.find((e) => e.adapterId === a.adapterId);
    return health && !getEngineAvailability(health).usable ? [] : [a];
  });
}

export function isExecutionSource(
  group: TaskRoutingGroup,
  agent: RosterAgent,
  ruleId = 'team_execute',
) {
  return (
    matchesSource(group, agent) &&
    agent.enabled &&
    agent.permissionMode !== 'readonly_review' &&
    group.rules.some(
      (r) =>
        r.enabled &&
        ['team_test', 'team_execute'].includes(ruleId) &&
        r.id === ruleId &&
        r.targetRoleIds.includes(agent.id),
    )
  );
}

export function activeCooldowns(
  until: Map<string, number>,
  getRoster: () => readonly RosterAgent[],
) {
  const nowMs = Date.now();
  const active = new Set<string>();
  for (const [roleId, untilMs] of until.entries()) {
    if (untilMs > nowMs) {
      active.add(roleId);
    } else {
      until.delete(roleId);
    }
  }
  if (active.size) {
    const roster = getRoster();
    const limited = roster.filter((a) => active.has(a.id));
    for (const candidate of roster) {
      if (limited.some((a) => a.adapterId === candidate.adapterId && a.model === candidate.model))
        active.add(candidate.id);
    }
  }
  return active;
}
