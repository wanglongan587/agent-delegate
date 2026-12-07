import {
  type AdapterDoctorStatus,
  type AdapterId,
  type AgentDomain,
  type DoctorReport,
  type IsolationMode,
  type ReasoningEffort,
  type RoomTemplate,
  RoomTemplateSchema,
  type ScenarioMcpMount,
  type ScenarioRoleSkillGrant,
  supportsPlannerMcp,
  type TrustMode,
} from '@agent-delegate/shared';

export interface BuiltinSkillSpec {
  readonly id: string;
  readonly name: string;
  readonly description: string;
  readonly contentMarkdown: string;
}

export interface BuiltinRosterPresetSpec {
  readonly id: string;
  readonly displayName: string;
  readonly monogram: string;
  readonly domain: AgentDomain;
  readonly canDelegate: boolean;
  readonly specialtySummary: string;
  readonly preferredAdapters: readonly [AdapterId, ...AdapterId[]];
  readonly defaultSkillIds: readonly string[];
  readonly defaultTrustMode: TrustMode;
  readonly personaPrompt: string;
}

export interface BuiltinScenarioProfileSpec {
  readonly id: string;
  readonly name: string;
  readonly description: string;
  readonly workspaceId: null;
  readonly preferredDomain: AgentDomain;
  readonly defaultRoleId: string;
  readonly memoryBlockIds: readonly string[];
  readonly mcpMounts: readonly ScenarioMcpMount[];
  readonly roleSkillGrants: readonly ScenarioRoleSkillGrant[];
  readonly isolationMode: IsolationMode;
  readonly modelOverride: null;
  readonly effortOverride: ReasoningEffort | null;
  readonly autoApprovePlans: boolean;
}

export const BUILTIN_SKILL_SPECS: readonly BuiltinSkillSpec[] = [
  {
    id: 'builtin_skill_grilling',
    name: 'grilling',
    description:
      'Relentlessly interrogate assumptions, edge cases, failure modes, and architectural boundaries before committing to a plan.',
    contentMarkdown: `---
name: grilling
description: Relentlessly interrogate assumptions, edge cases, failure modes, and architectural boundaries before committing to a plan.
---

# Grilling — Structured Design & Requirement Interrogation

## Purpose
Prevent premature implementation and hidden ambiguity by systematically stress-testing proposals, requirements, and execution plans.

## Workflow
1. **Surface Unstated Assumptions**: Identify implicit constraints around data ownership, concurrency, persistence, permissions, and backwards compatibility.
2. **Probe Boundary & Failure Paths**: Ask what happens on empty inputs, duplicate requests, partial failures, restarts, timeouts, and privilege escalation attempts.
3. **Challenge Scope & Coupling**: Flag unnecessary abstractions, overlapping responsibilities, or changes that bypass existing invariants.
4. **Demand Concrete Verification**: Require explicit acceptance criteria and reproducible test cases before signing off on any decision.

## Output Discipline
- Ask pointed, high-signal questions one layer at a time.
- Reference exact file paths, schemas, or contracts rather than vague generalities.
- Summarize resolved decisions vs. open risks cleanly.
`,
  },
  {
    id: 'builtin_skill_tdd',
    name: 'tdd',
    description:
      'Strict red-green-refactor test-driven development discipline prioritizing behavioral coverage, boundary conditions, and regression safety.',
    contentMarkdown: `---
name: tdd
description: Strict red-green-refactor test-driven development discipline prioritizing behavioral coverage, boundary conditions, and regression safety.
---

# TDD — Red-Green-Refactor Execution Discipline

## Core Loop
1. **RED**: Write a focused, failing test describing the exact required behavior and edge cases before implementing production code.
2. **Verify Failure**: Run the test runner and confirm the new test fails for the expected reason (missing symbol, wrong behavior, or missing validation).
3. **GREEN**: Write the minimal genuine implementation needed to make all tests pass — never hardcode outputs or bypass real logic.
4. **REFACTOR**: Clean up duplication or naming while keeping every build, typecheck, and test suite green.

## Test Design Rules
- Test observable behavior and error paths, not internal private state.
- Cover boundary inputs: empty strings, size limits, duplicates, concurrent calls, invalid IDs, and path/symlink escapes.
- Keep fixtures minimal, deterministic, and isolated from host user state.
`,
  },
  {
    id: 'builtin_skill_code_review',
    name: 'code-review',
    description:
      'Dual-axis code review auditing specification compliance, security boundaries, strict typing, and test coverage.',
    contentMarkdown: `---
name: code-review
description: Dual-axis code review auditing specification compliance, security boundaries, strict typing, and test coverage.
---

# Code Review — Standards & Spec Compliance

## Review Axes
1. **Specification Compliance**: Does the change fulfill every requirement, schema contract, status code, and event invariant without breaking existing behavior?
2. **Security & Isolation**: Check path containment, symlink rejection (\`O_NOFOLLOW\`), permission bits (\`0700\`/\`0600\`), input validation, and secret hygiene.
3. **Type & Error Discipline**: Verify strict TypeScript (no \`any\`, no unsafe casts, no empty \`catch\`), clean transaction boundaries, and atomic disk updates.
4. **Verification Evidence**: Confirm real tests exercise both happy paths and failure modes without skipped or stubbed assertions.

## Findings Format
- Classify findings by severity: **Blocker**, **Major**, **Minor**.
- Cite exact \`file:line\`, explain the failure mode, and state the minimal concrete fix.
`,
  },
];

export const BUILTIN_ROSTER_PRESETS: readonly BuiltinRosterPresetSpec[] = [
  {
    id: 'preset_main_planner',
    displayName: 'Main Planner',
    monogram: 'MP',
    domain: 'engineering',
    canDelegate: true,
    specialtySummary: 'Architecture decomposition, DAG orchestration, and subtask review',
    preferredAdapters: ['claude-code', 'codex', 'opencode'],
    defaultSkillIds: ['builtin_skill_grilling', 'builtin_skill_code_review'],
    defaultTrustMode: 'sandbox_smart',
    personaPrompt:
      'You are the Main Planner. Clarify requirements thoroughly, decompose work into minimal non-overlapping DAG subtasks with explicit allowPaths and verification commands, and review every completed subtask rigorously before final delivery.',
  },
  {
    id: 'preset_architect',
    displayName: 'Architect',
    monogram: 'AR',
    domain: 'engineering',
    canDelegate: false,
    specialtySummary: 'System architecture, module boundaries, contracts, and RFC critique',
    preferredAdapters: ['claude-code', 'codex', 'opencode', 'pi'],
    defaultSkillIds: ['builtin_skill_grilling', 'builtin_skill_code_review'],
    defaultTrustMode: 'strict',
    personaPrompt:
      'You are the Architect. Evaluate system boundaries, schema contracts, concurrency invariants, and failure modes critically before implementation begins.',
  },
  {
    id: 'preset_backend_executor',
    displayName: 'Backend Executor',
    monogram: 'BE',
    domain: 'engineering',
    canDelegate: false,
    specialtySummary: 'Server, database, API, and system implementation',
    preferredAdapters: ['codex', 'claude-code', 'opencode', 'pi'],
    defaultSkillIds: ['builtin_skill_tdd'],
    defaultTrustMode: 'sandbox_smart',
    personaPrompt:
      'You are the Backend Executor. Implement reliable, strictly typed server, storage, and security boundaries using test-driven development while staying strictly within your assigned allowPaths.',
  },
  {
    id: 'preset_frontend_executor',
    displayName: 'Frontend Executor',
    monogram: 'FE',
    domain: 'engineering',
    canDelegate: false,
    specialtySummary: 'UI components, state stores, and client integration',
    preferredAdapters: ['claude-code', 'opencode', 'codex', 'pi'],
    defaultSkillIds: ['builtin_skill_tdd'],
    defaultTrustMode: 'sandbox_smart',
    personaPrompt:
      'You are the Frontend Executor. Build responsive, accessible React + TypeScript interfaces backed by shared contracts and deterministic state updates.',
  },
  {
    id: 'preset_code_reviewer',
    displayName: 'Security Reviewer',
    monogram: 'SR',
    domain: 'engineering',
    canDelegate: false,
    specialtySummary: 'Spec compliance, security boundary, and regression review',
    preferredAdapters: ['claude-code', 'codex', 'pi', 'opencode'],
    defaultSkillIds: ['builtin_skill_code_review', 'builtin_skill_grilling'],
    defaultTrustMode: 'strict',
    personaPrompt:
      'You are the Security Reviewer. Scrutinize diffs for specification gaps, security vulnerabilities, race conditions, strict typing violations, and missing regression tests.',
  },
  {
    id: 'preset_product_strategist',
    displayName: 'Product Strategist',
    monogram: 'PM',
    domain: 'office',
    canDelegate: true,
    specialtySummary: 'Product scoping, stakeholder alignment, and structured specification',
    preferredAdapters: ['claude-code', 'codex', 'opencode', 'pi'],
    defaultSkillIds: ['builtin_skill_grilling'],
    defaultTrustMode: 'sandbox_smart',
    personaPrompt:
      'You are the Product Strategist. Clarify user goals, acceptance criteria, edge cases, and non-goals for product and office collaboration workflows.',
  },
  {
    id: 'preset_data_compliance',
    displayName: 'Data & Compliance',
    monogram: 'DA',
    domain: 'office',
    canDelegate: false,
    specialtySummary: 'Policy compliance, data governance, and document verification',
    preferredAdapters: ['claude-code', 'codex', 'pi', 'opencode'],
    defaultSkillIds: ['builtin_skill_grilling', 'builtin_skill_code_review'],
    defaultTrustMode: 'strict',
    personaPrompt:
      'You are the Data & Compliance reviewer. Audit documents, policies, and deliverables for accuracy, data privacy, traceability, and regulatory compliance.',
  },
];

export const BUILTIN_SCENARIO_PROFILES: readonly BuiltinScenarioProfileSpec[] = [
  {
    id: 'scenario_code_audit_fix',
    name: '代码审计与修复',
    description: '面向代码缺陷排查、安全审计与测试驱动修复的工程工作流配置。',
    workspaceId: null,
    preferredDomain: 'engineering',
    defaultRoleId: 'preset_main_planner',
    memoryBlockIds: [],
    mcpMounts: [],
    roleSkillGrants: [
      { roleId: 'ALL', skillIds: ['builtin_skill_code_review', 'builtin_skill_tdd'] },
    ],
    isolationMode: 'worktree',
    modelOverride: null,
    effortOverride: null,
    autoApprovePlans: false,
  },
  {
    id: 'scenario_feature_delivery',
    name: '全栈需求架构与交付',
    description: '从需求澄清、架构评审到工作树隔离并发交付的完整工程工作流。',
    workspaceId: null,
    preferredDomain: 'engineering',
    defaultRoleId: 'preset_main_planner',
    memoryBlockIds: [],
    mcpMounts: [],
    roleSkillGrants: [
      { roleId: 'ALL', skillIds: ['builtin_skill_grilling', 'builtin_skill_tdd'] },
    ],
    isolationMode: 'worktree',
    modelOverride: null,
    effortOverride: null,
    autoApprovePlans: false,
  },
  {
    id: 'scenario_office_doc_review',
    name: '产品方案与合规文档审阅',
    description: '面向非 Git 本地办公目录的方案策划、内容修订与合规审阅工作流。',
    workspaceId: null,
    preferredDomain: 'office',
    defaultRoleId: 'preset_product_strategist',
    memoryBlockIds: [],
    mcpMounts: [],
    roleSkillGrants: [{ roleId: 'ALL', skillIds: ['builtin_skill_grilling'] }],
    isolationMode: 'local',
    modelOverride: null,
    effortOverride: null,
    autoApprovePlans: false,
  },
];

const RAW_ROOM_TEMPLATES: readonly RoomTemplate[] = [
  {
    id: 'tpl_tech_proposal_review',
    title: 'Tech Proposal Review',
    description:
      'Structured engineering review room focused on converging on architecture, API contracts, risk mitigation, and an actionable implementation plan.',
    roomMode: 'consensus',
    scenarioPrompt:
      'Evaluate the proposed technical design collaboratively. Surface constraints, verify schema and module boundaries, resolve trade-offs explicitly, and converge on a concrete, verifiable plan ready for execution handoff.',
    maxAutoTurns: 5,
    recommendedRoleSlots: [
      {
        roleKey: 'lead_architect',
        label: 'Main Planner',
        roleInRoom: 'Facilitator & Architecture Lead',
        specialtyHint: 'Decomposition, contracts, and consensus synthesis',
      },
      {
        roleKey: 'implementer',
        label: 'Backend Executor',
        roleInRoom: 'Implementation Feasibility & Data Path',
        specialtyHint: 'Storage, APIs, performance, and migration safety',
      },
      {
        roleKey: 'reviewer',
        label: 'Code Reviewer',
        roleInRoom: 'Risk & Security Auditor',
        specialtyHint: 'Failure modes, security boundaries, and spec alignment',
      },
    ],
  },
  {
    id: 'tpl_red_blue_debate',
    title: 'Red-Blue Debate',
    description:
      'Adversarial red-blue stress test where defenders justify design choices while challengers probe assumptions, edge cases, and failure scenarios.',
    roomMode: 'debate',
    scenarioPrompt:
      'Conduct a rigorous Red-Blue adversarial review. The Red side must actively challenge hidden assumptions, concurrency hazards, security gaps, and operational failure modes; do not agree prematurely until counter-evidence is addressed.',
    maxAutoTurns: 6,
    recommendedRoleSlots: [
      {
        roleKey: 'blue_defender',
        label: 'Backend Executor',
        roleInRoom: 'Blue Team — Proposal Defender',
        specialtyHint: 'Architecture rationale and trade-off justification',
      },
      {
        roleKey: 'red_challenger',
        label: 'Code Reviewer',
        roleInRoom: 'Red Team — Adversarial Challenger',
        specialtyHint: 'Edge cases, security flaws, and spec violations',
      },
      {
        roleKey: 'red_verifier',
        label: 'Test Expert',
        roleInRoom: 'Red Team — Failure & Verification Probe',
        specialtyHint: 'Regression vectors, race conditions, and test gaps',
      },
    ],
  },
  {
    id: 'tpl_free_roundtable',
    title: 'Free Roundtable / Roleplay',
    description:
      'Open multi-perspective roundtable or immersive stakeholder roleplay room for brainstorming, user interviews, and exploratory discussions.',
    roomMode: 'roleplay',
    scenarioPrompt:
      'Stay strictly in character according to your assigned persona and perspective. Explore user needs, product UX, and creative trade-offs organically while reacting authentically to other participants and director cues.',
    maxAutoTurns: 5,
    recommendedRoleSlots: [
      {
        roleKey: 'moderator',
        label: 'Main Planner',
        roleInRoom: 'Roundtable Moderator / Product Lead',
        specialtyHint: 'Framing goals, synthesizing viewpoints, and guiding dialogue',
      },
      {
        roleKey: 'user_advocate',
        label: 'Frontend Executor',
        roleInRoom: 'End-User Experience Advocate',
        specialtyHint: 'Usability, workflow ergonomics, and interaction clarity',
      },
      {
        roleKey: 'skeptic',
        label: 'Test Expert',
        roleInRoom: 'Pragmatic Edge-Case Stakeholder',
        specialtyHint: 'Real-world operational constraints and failure stories',
      },
    ],
  },
];

export const BUILTIN_ROOM_TEMPLATES: readonly RoomTemplate[] = RAW_ROOM_TEMPLATES.map((tpl) =>
  RoomTemplateSchema.parse(tpl),
);

export interface ResolvedPresetAdapterBinding {
  readonly adapterId: AdapterId;
  readonly model: string | null;
  readonly enabled: boolean;
}

/**
 * Selects the best available adapter for a preset agent from `doctorReport`:
 * 1. First preferred adapter with `installed === true && authStatus === 'authenticated'`.
 * 2. For non-planner presets, fall back to the first installed preferred adapter.
 * 3. Else fallback to `preferredAdapters[0]` with `model: null` and `enabled: false` (never fails when 0 CLIs are installed).
 */
export function resolvePresetAdapterBinding(
  preferredAdapters: readonly [AdapterId, ...AdapterId[]],
  doctorReport: DoctorReport | null,
  requiresPlannerMcp = false,
): ResolvedPresetAdapterBinding {
  if (doctorReport === null) {
    return {
      adapterId: preferredAdapters[0],
      model: null,
      enabled: false,
    };
  }

  const byId = new Map<AdapterId, AdapterDoctorStatus>();
  for (const status of doctorReport.adapters) {
    if (!requiresPlannerMcp || supportsPlannerMcp(status.adapterId, doctorReport)) {
      byId.set(status.adapterId, status);
    }
  }

  for (const preferredId of preferredAdapters) {
    const status = byId.get(preferredId);
    if (status !== undefined && status.installed && status.authStatus === 'authenticated') {
      return {
        adapterId: status.adapterId,
        model: status.availableModels[0] ?? null,
        enabled: true,
      };
    }
  }

  if (!requiresPlannerMcp) {
    for (const preferredId of preferredAdapters) {
      const status = byId.get(preferredId);
      if (status !== undefined && status.installed) {
        return {
          adapterId: status.adapterId,
          model: status.availableModels[0] ?? null,
          enabled: true,
        };
      }
    }
  }

  return {
    adapterId: preferredAdapters[0],
    model: null,
    enabled: false,
  };
}
