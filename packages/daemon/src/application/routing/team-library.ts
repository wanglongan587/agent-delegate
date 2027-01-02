import type {
  RosterAgent,
  RoutingSelectionRequest,
  SaveRoutingTeamRequest,
  TaskRoutingGroup,
  TaskRoutingRule,
} from '@agent-delegate/contracts';
import { DaemonServiceError } from '../../ports/service-errors.js';
import type { TaskRoutingGroupsRepositoryPort } from '../../ports/repositories-plans.js';
import type { RosterService } from '../workspaces/roster-service.js';

const duties = ['plan', 'review', 'design', 'test', 'execute'] as const;
type Duty = (typeof duties)[number];
const names = {
  plan: '跨模块规划',
  review: '独立复核',
  design: '方案设计与疑难定位',
  test: '测试与验证',
  execute: '开发与快修',
};
const conditions: Record<Duty, TaskRoutingRule['conditions']> = {
  plan: [{ kind: 'cross_domain', value: true }],
  review: [{ kind: 'category', values: ['code_review', 'plan_review'] }],
  design: [{ kind: 'category', values: ['solution_design'] }],
  test: [{ kind: 'category', values: ['test_debug'] }],
  execute: [{ kind: 'category', values: ['frontend', 'backend', 'quick_edit', 'docs_ops'] }],
};
export function teamRules(chains: Record<Duty, string[]>, previous: TaskRoutingRule[] = []) {
  const result = [...previous];
  for (const [index, duty] of duties.entries()) {
    const id = 'team_' + duty;
    const pos = result.findIndex((r) => r.id === id);
    const base = result[pos] ?? {
      id,
      name: names[duty],
      conditions: conditions[duty],
      priority: 10 * (index + 1),
      executionMode: duty === 'plan' ? ('planner_dag' as const) : ('direct_specialist' as const),
      enabled: true,
      effortOverride: null,
    };
    const rule = {
      ...base,
      targetRoleIds: chains[duty],
      verifyReviewerRoleId: ['plan', 'execute', 'test'].includes(duty) ? chains.review[0]! : null,
    };
    if (pos < 0) result.push(rule);
    else result[pos] = rule;
  }
  return result;
}

function invalid(message: string): never {
  throw new DaemonServiceError(409, 'ROUTING_UNAVAILABLE', message);
}
export function sourceOf(
  a: RosterAgent,
): NonNullable<TaskRoutingGroup['classifierConfig']['sources']>[number] {
  return { roleId: a.id, adapterId: a.adapterId, model: a.model ?? null };
}

export class TeamLibrary {
  constructor(
    private repo: TaskRoutingGroupsRepositoryPort,
    private roster: Pick<RosterService, 'createAgent'>,
    private agents: RosterAgent[],
  ) {}
  private bind(
    duty: Duty,
    chain: SaveRoutingTeamRequest['lead'],
    previous?: TaskRoutingGroup | null,
  ) {
    const readOnly = duty === 'design' || duty === 'review';
    const name = readOnly ? '设计与复核' : duty === 'plan' ? '主规划' : '执行';
    const ids = chain.map(({ adapterId, model }) => {
      const displayName = name + ' · ' + adapterId + ' / ' + (model ?? '上游选择');
      const permissionMode = readOnly ? 'readonly_review' : 'workspace_write';
      const saved = previous?.rules.find((r) => r.id === 'team_' + duty)?.targetRoleIds;
      const found = this.agents.find(
        (a) =>
          a.enabled &&
          a.model === model &&
          a.adapterId === adapterId &&
          a.canDelegate === (duty === 'plan') &&
          a.permissionMode === permissionMode &&
          (saved?.includes(a.id) || a.displayName === displayName),
      );
      if (found) return found.id;
      const created = this.roster.createAgent(
        {
          displayName,
          adapterId,
          model,
          permissionMode,
          canDelegate: duty === 'plan',
          defaultTrustMode: readOnly ? 'strict' : 'sandbox_smart',
        },
        { emitEvents: false },
      );
      this.agents.push(created);
      return created.id;
    });
    if (new Set(ids).size !== ids.length) invalid('同一职责内不能重复选择相同来源。');
    return ids;
  }
  update(input: RoutingSelectionRequest | SaveRoutingTeamRequest) {
    const ws = input.workspaceId;
    const library = this.repo.library(ws);
    const active = library.groups.find((g) => g.id === (library.selectedId ?? library.defaultId));
    if (
      ('groupId' in input &&
        !('action' in input) &&
        input.groupId !== undefined &&
        input.groupId !== active?.id) ||
      input.expectedVersion !== library.version ||
      input.expectedRevision !== (active?.revision ?? 0)
    )
      throw new DaemonServiceError(
        409,
        'ROUTING_CONFLICT',
        '方案或项目设置已更新，请核对最新版本。',
      );
    if ('action' in input) {
      if (input.action === 'select') return this.repo.select(ws, input.groupId);
      const duty = duties.find((d) => 'team_' + d === input.ruleId);
      if (!duty || !active?.rules.some((r) => r.id === input.ruleId))
        return invalid('当前方案没有这项职责。');
      if (input.targetRoleIds === null)
        return this.repo.override(input.workspaceId, input.ruleId, null);
      if (!active.classifierConfig.sources) return invalid('请先确认两组来源。');
      const ids = input.sources ? this.bind(duty, input.sources) : input.targetRoleIds!;
      const sources = ids.map((id) => {
        const agent = this.agents.find((a) => a.id === id);
        if (
          !agent?.enabled ||
          (duty === 'plan' && !agent.canDelegate) ||
          (['test', 'execute'].includes(duty) && agent.permissionMode === 'readonly_review')
        )
          return invalid('候选已停用或权限不足。');
        return sourceOf(agent);
      });
      return this.repo.override(input.workspaceId, input.ruleId, sources);
    }
    const previous = input.groupId ? library.groups.find((g) => g.id === input.groupId) : active;
    if (input.groupId && !previous) return invalid('找不到指定方案。');
    const chains = Object.fromEntries(
      duties.map((d) => [d, this.bind(d, input[d === 'plan' ? 'lead' : d], previous)]),
    ) as Record<Duty, string[]>;
    const rules = teamRules(chains, previous?.rules);
    const ids = new Set(rules.flatMap((r) => r.targetRoleIds));
    const sources = this.agents
      .filter((a) => ids.has(a.id))
      .map(
        (a) => previous?.classifierConfig.sources?.find((s) => s.roleId === a.id) ?? sourceOf(a),
      );
    const authorized = sources.map((source) => {
      if (input.classifyWithSubscription === undefined) return source;
      const previousBinding = previous?.classifierConfig.sources?.find(
        (s) => s.roleId === source.roleId,
      );
      const purposes = previousBinding?.purposes?.filter((p) => p !== 'classification') ?? [
        'foreground' as const,
      ];
      if (input.classifyWithSubscription && source.roleId === chains.execute[0]) {
        if (source.billing === 'metered') return invalid('按量计费来源不能作为订阅识别任务。');
        if (!source.model || !['pi', 'claude-code'].includes(source.adapterId))
          return invalid('任务识别需要支持隔离的明确模型。');
        return {
          ...source,
          billing: 'subscription' as const,
          purposes: [...purposes, 'classification' as const],
        };
      }
      return { ...source, purposes };
    });
    this.repo.save({
      workspaceId: ws,
      name: input.name,
      ...(input.groupId ? { id: input.groupId } : {}),
      ...(input.create || !previous ? { create: true } : {}),
      expectedRevision: input.expectedRevision,
      expectedVersion: input.expectedVersion,
      note: previous?.note ?? '设计、诊断与复核 / 开发、测试与快修',
      mainPlannerRoleId: chains.plan[0]!,
      fallbackPlannerRoleIds: chains.plan.slice(1),
      candidateRolePoolIds: chains.execute,
      rules,
      classifierConfig: {
        mode: 'cli_rpc',
        confidenceThreshold: 0.45,
        model: null,
        ...previous?.classifierConfig,
        sources: authorized,
      },
      revisionSummary: '确认两组模型与职责备选',
    });
  }
}
