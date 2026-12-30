import {
  type AdapterDoctorStatus,
  type AdapterId,
  type AgentDomain,
  type AgentStance,
  type DoctorReport,
  getEngineAvailability,
  type RolePermissionMode,
  supportsPlannerMcp,
  type TrustMode,
} from '@agent-delegate/contracts';

export interface BuiltinSkillSpec {
  readonly id: string;
  readonly name: string;
  readonly description: string;
  readonly contentMarkdown: string;
}

export type PresetModelTier = 'flagship_reasoning' | 'frontend' | 'backend' | 'quick';

export interface BuiltinRosterPresetSpec {
  readonly id: string;
  readonly displayName: string;
  readonly monogram: string;
  readonly domain: AgentDomain;
  readonly canDelegate: boolean;
  readonly permissionMode?: RolePermissionMode;
  readonly modelTier?: PresetModelTier;
  readonly specialtySummary: string;
  readonly preferredAdapters: readonly [AdapterId, ...AdapterId[]];
  readonly defaultSkillIds: readonly string[];
  readonly defaultTrustMode: TrustMode;
  readonly defaultStance?: AgentStance;
  readonly personaPrompt: string;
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
    permissionMode: 'workspace_write',
    modelTier: 'flagship_reasoning',
    specialtySummary: 'Architecture decomposition, DAG orchestration, and subtask review',
    preferredAdapters: ['antigravity', 'claude-code', 'codex', 'opencode', 'pi'],
    defaultSkillIds: ['builtin_skill_grilling', 'builtin_skill_code_review'],
    defaultTrustMode: 'sandbox_smart',
    defaultStance: 'pro',
    personaPrompt:
      'You are the Main Planner. Clarify requirements thoroughly, decompose work into minimal non-overlapping DAG subtasks with explicit allowPaths and verification commands, and review every completed subtask rigorously before final delivery.',
  },
  {
    id: 'preset_architect',
    displayName: 'Architect',
    monogram: 'AR',
    domain: 'engineering',
    canDelegate: false,
    permissionMode: 'readonly_review',
    modelTier: 'flagship_reasoning',
    specialtySummary: 'System architecture, module boundaries, contracts, and RFC critique',
    preferredAdapters: ['claude-code', 'codex', 'antigravity', 'opencode', 'pi'],
    defaultSkillIds: ['builtin_skill_grilling', 'builtin_skill_code_review'],
    defaultTrustMode: 'strict',
    defaultStance: 'con',
    personaPrompt:
      'You are the Architect. Evaluate system boundaries, schema contracts, concurrency invariants, and failure modes critically before implementation begins.',
  },
  {
    id: 'preset_backend_executor',
    displayName: 'Backend Executor',
    monogram: 'BE',
    domain: 'engineering',
    canDelegate: false,
    permissionMode: 'workspace_write',
    modelTier: 'backend',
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
    permissionMode: 'workspace_write',
    modelTier: 'frontend',
    specialtySummary: 'UI components, state stores, and client integration',
    preferredAdapters: ['antigravity', 'claude-code', 'opencode', 'codex', 'pi'],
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
    permissionMode: 'readonly_review',
    modelTier: 'flagship_reasoning',
    specialtySummary: 'Spec compliance, security boundary, and regression review',
    preferredAdapters: ['claude-code', 'codex', 'antigravity', 'pi', 'opencode'],
    defaultSkillIds: ['builtin_skill_code_review', 'builtin_skill_grilling'],
    defaultTrustMode: 'strict',
    defaultStance: 'con',
    personaPrompt:
      'You are the Security Reviewer. Scrutinize diffs for specification gaps, security vulnerabilities, race conditions, strict typing violations, and missing regression tests.',
  },
  {
    id: 'preset_product_strategist',
    displayName: 'Product Strategist',
    monogram: 'PM',
    domain: 'office',
    canDelegate: false,
    permissionMode: 'workspace_write',
    modelTier: 'flagship_reasoning',
    specialtySummary: 'Product scoping, stakeholder alignment, and structured specification',
    preferredAdapters: ['claude-code', 'codex', 'antigravity', 'opencode', 'pi'],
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
    permissionMode: 'readonly_review',
    modelTier: 'flagship_reasoning',
    specialtySummary: 'Policy compliance, data governance, and document verification',
    preferredAdapters: ['claude-code', 'codex', 'antigravity', 'pi', 'opencode'],
    defaultSkillIds: ['builtin_skill_grilling', 'builtin_skill_code_review'],
    defaultTrustMode: 'strict',
    personaPrompt:
      'You are the Data & Compliance reviewer. Audit documents, policies, and deliverables for accuracy, data privacy, traceability, and regulatory compliance.',
  },
];

export interface ResolvedPresetAdapterBinding {
  readonly adapterId: AdapterId;
  readonly model: string | null;
  readonly enabled: boolean;
}

/** Tracks how many preset roles are currently bound to each adapter for diversity allocation. */
export type AdapterUsageCounts = Map<AdapterId, number>;

function pickLeastUsedAdapter(
  candidates: readonly AdapterId[],
  usage?: AdapterUsageCounts,
): AdapterId {
  let best = candidates[0]!;
  let bestCount = usage?.get(best) ?? 0;
  for (const candidate of candidates.slice(1)) {
    const count = usage?.get(candidate) ?? 0;
    if (count < bestCount) {
      best = candidate;
      bestCount = count;
    }
  }
  if (usage !== undefined) {
    usage.set(best, (usage.get(best) ?? 0) + 1);
  }
  return best;
}

/**
 * Selects the best available adapter for a preset agent from `doctorReport`:
 * 1. Among preferred adapters that are usable (installed + authenticated + not quota-blocked),
 *    pick the least-used one (tie-break: preference order) so one brand does not take every role.
 * 2. For non-planner presets, only when NO engine is usable anywhere, fall back to the least-used installed
 *    preferred adapter (never bind onto a confirmed-unusable engine while another usable engine exists).
 * 3. Else fallback to `preferredAdapters[0]` with `model: null` and `enabled: false` (never fails when 0 CLIs are installed).
 * Pass a shared `usage` map across preset roles to allocate a diverse roster.
 */
export function selectPreferredModelForTier(
  availableModels: readonly string[],
  tier?: PresetModelTier,
): string | null {
  const concrete = availableModels.filter(
    (m) => !m.startsWith('group/') && !m.startsWith('magpie/group/'),
  );
  const pool = concrete.length > 0 ? concrete : availableModels;
  if (pool.length === 0) {
    return null;
  }
  if (tier === undefined || pool.length === 1) {
    return pool[0] ?? null;
  }
  if (tier === 'frontend') {
    const feMatch = pool.find((m) =>
      /antigravity|gemini.*(?:pro|neon|carbon)|claude-sonnet|minimax/i.test(m),
    );
    if (feMatch !== undefined) {
      return feMatch;
    }
  } else if (tier === 'quick') {
    const quickMatch = pool.find((m) => /flash|mini|haiku|fast|helium|hydrogen/i.test(m));
    if (quickMatch !== undefined) {
      return quickMatch;
    }
  } else if (tier === 'flagship_reasoning') {
    const flagshipMatch = pool.find(
      (m) =>
        /(gpt-6|gpt-5|astra|o3|claude-opus|glm-5|gemini-pro-orchestrator|gemini-4-neon|gemini-4-carbon)/i.test(
          m,
        ) && !/mini|flash|haiku|low/i.test(m),
    );
    if (flagshipMatch !== undefined) {
      return flagshipMatch;
    }
  }
  return pool[0] ?? null;
}

export function resolvePresetAdapterBinding(
  preferredAdapters: readonly [AdapterId, ...AdapterId[]],
  doctorReport: DoctorReport | null,
  requiresPlannerMcp = false,
  usage?: AdapterUsageCounts,
  modelTier?: PresetModelTier,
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

  const usableCandidates = preferredAdapters.filter((preferredId) => {
    const status = byId.get(preferredId);
    return status !== undefined && getEngineAvailability(status).usable;
  });
  if (usableCandidates.length > 0) {
    const chosen = pickLeastUsedAdapter(usableCandidates, usage);
    const status = byId.get(chosen)!;
    return {
      adapterId: chosen,
      model: selectPreferredModelForTier(status.availableModels, modelTier),
      enabled: true,
    };
  }

  const anyUsableAdapter = doctorReport.adapters.some(
    (entry) => getEngineAvailability(entry).usable,
  );
  if (!requiresPlannerMcp && !anyUsableAdapter) {
    const installedCandidates = preferredAdapters.filter((preferredId) => {
      const status = byId.get(preferredId);
      return status !== undefined && status.installed;
    });
    if (installedCandidates.length > 0) {
      const chosen = pickLeastUsedAdapter(installedCandidates, usage);
      const status = byId.get(chosen)!;
      return {
        adapterId: chosen,
        model: selectPreferredModelForTier(status.availableModels, modelTier),
        enabled: true,
      };
    }
  }

  return {
    adapterId: preferredAdapters[0],
    model: null,
    enabled: false,
  };
}

export const PROMPT_ABLATION_VARIANTS = ['full', 'minimal_contract', 'zero_prose'] as const;

export type PromptAblationVariant = (typeof PROMPT_ABLATION_VARIANTS)[number];

export interface PromptFootprintMetrics {
  readonly chars: number;
  readonly bytes: number;
  readonly lines: number;
  readonly estimatedTokens: number;
}

export function buildPresetPromptVariant(
  preset: BuiltinRosterPresetSpec,
  variant: PromptAblationVariant,
): string {
  const permissionMode = preset.permissionMode ?? 'workspace_write';
  if (variant === 'zero_prose') {
    return `role=${preset.id} domain=${preset.domain} mode=${permissionMode} trust=${preset.defaultTrustMode} delegate=${String(preset.canDelegate)}`;
  }
  if (variant === 'minimal_contract') {
    const skills = preset.defaultSkillIds.length > 0 ? preset.defaultSkillIds.join(',') : 'none';
    return [
      `[${preset.id}] domain=${preset.domain} permission=${permissionMode} trust=${preset.defaultTrustMode} canDelegate=${String(preset.canDelegate)}`,
      `skills=${skills}`,
    ].join('\n');
  }
  const skills = preset.defaultSkillIds.length > 0 ? preset.defaultSkillIds.join(', ') : 'none';
  return [
    `Role: ${preset.displayName} (${preset.id})`,
    `Domain: ${preset.domain} | Permission: ${permissionMode} | Trust: ${preset.defaultTrustMode} | Delegate: ${String(preset.canDelegate)}`,
    `Specialty: ${preset.specialtySummary}`,
    `Skills: ${skills}`,
    `Instructions: ${preset.personaPrompt}`,
  ].join('\n');
}

export function measurePromptTokenFootprint(prompt: string): PromptFootprintMetrics {
  if (prompt.length === 0) {
    return { chars: 0, bytes: 0, lines: 0, estimatedTokens: 0 };
  }
  const normalized = prompt.replace(/\r\n/g, '\n');
  const bytes = new TextEncoder().encode(prompt).byteLength;
  const lines = normalized.split('\n').length;
  return {
    chars: prompt.length,
    bytes,
    lines,
    estimatedTokens: Math.ceil(prompt.length / 4),
  };
}
