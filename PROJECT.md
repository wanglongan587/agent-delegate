# Project: agent-delegate (Wave 1: M1 + M2 — Foundation & Unified Driver Layer)

## Architecture

`agent-delegate` v2 (v0.1 architecture) transitions `/home/antigravity/wanglongan587/agent-delegate` from the legacy v1.0.0 Python CLI wrapper (archived at Git tag `v1.0.0`, all root Python/installer files removed) into a pure TypeScript `pnpm` Monorepo for a **Local-First Multi-Agent Collaborative Workbench**, strictly adhering to **ADR 0001** (Node.js `>= 22.19`, native `node:sqlite` in WAL mode, TypeScript `~5.9.3`, **zero `node-gyp` C++ native addons or heavy platform binary engines**).

### System Topology (Wave 1: M1 + M2)
- **`@agent-delegate/shared` (`packages/shared`)**: Pure TypeScript + Zod isomorphic contract package (zero `node:*` or DOM runtime dependencies). Defines all 17 `GLOSSARY.md` domain models, `AdapterId`, `TrustMode`, `DriverCapabilities`, `RawLogPointer`, the 11-variant `CanonicalAgentEvent` union, `EventEnvelope` (`seq_id`), WebSocket protocol frames, `DoctorReport`, `QuotaSnapshot`, REST DTOs, and the 6 Planner MCP tool schemas.
- **`@agent-delegate/daemon` (`packages/daemon`)**: Single-port loopback (`127.0.0.1:<port>`) HTTP + WebSocket + `/mcp` daemon and thin `agent-delegate` CLI client:
  - **Config & State Root (`src/config`)**: Manages `AGENT_DELEGATE_STATE_DIR` (default `~/.local/state/agent-delegate-v2`, mode `0700`), `daemon_token` (`0600`), and `daemon.json` (`0600`).
  - **Storage (`src/db`)**: `node:sqlite` (`DatabaseSync`) with `WAL`, `foreign_keys = ON`, `busy_timeout = 5000`, `synchronous = NORMAL`, explicit transaction wrapper, null-prototype row normalizer, `schema_migrations`, and all 14 v0.1 tables (`events_log` with `INTEGER PRIMARY KEY AUTOINCREMENT`, `process_runs`, and the 12 domain tables).
  - **Process Supervision (`src/supervisor` + `scripts/subreaper-wrapper.py`)**: 3-tier process tree supervisor (`systemd-run --user` -> Linux `PR_SET_CHILD_SUBREAPER` + `/proc` tree reaper -> POSIX `detached: true` `-pgid`) with `SIGTERM` -> grace -> `SIGKILL` escalation, `Buffer`-level (`0x0a`) `.jsonl` byte-offset framing (`logs/<run-id>/agent.jsonl` & `stderr.log`), and `(pid, boot_id, process_start_ticks, systemd_unit)` startup crash reconciliation.
  - **Security & WS Cursor Bus (`src/security`, `src/bus`, `src/server`)**: Loopback `Host` + `Origin` anti-DNS-rebinding/anti-CSRF guards, `timingSafeEqual` `Bearer <daemon_token>` HTTP/WS auth + Browser First-Frame WS auth (`1008` on policy/timeout violation), and SQLite-backed monotonic `seq_id` event bus with gapless, duplicate-free `after_seq` (`REPLAYING -> LIVE`) cursor replay.
  - **Zero-Pollution Sandbox & Unified Driver Layer (`src/sandbox`, `src/drivers`, `src/doctor`)**: External `<stateDir>/sandboxes/<session-id>/` (`0700`) mounter (prompts, `SKILL.md` symlinks, `0600` session-scoped MCP config, read-only auth symlinks, sanitized env without `DAEMON_TOKEN`, zero business repo untracked pollution), `PermissionBroker` + session-scoped `/mcp` approval endpoint, 4 CLI drivers (`claude-code`, `codex`, `opencode`, `pi`) normalizing output to `CanonicalAgentEvent`, and `DoctorService` + `CodexQuotaClient`.
  - **Deterministic Simulation Harness (`test-harness/`)**: Pure-Node executable stubs (`fake-claude`, `fake-codex`, `fake-opencode`, `fake-pi`) supporting deterministic scenario execution via prompt markers and env/JSON files.
- **`@agent-delegate/web` (`packages/web`)**: Minimal TypeScript workspace skeleton in Wave 1 importing `@agent-delegate/shared` (full 3-column React SPA scheduled for M6 per `SPEC.md:230`).

---

## Code Layout

Strict exclusive file write ownership per milestone / track:

```text
/home/antigravity/wanglongan587/agent-delegate/
├── SPEC.md, GLOSSARY.md, docs/adr/0001..0005-*.md, .gitattributes   # READ-ONLY (Keep verbatim)
├── PROJECT.md                                                       # Owned by Project Orchestrator
├── TEST_INFRA.md, TEST_READY.md                                     # Owned by E2E Testing Orchestrator
├── tests/e2e/**                                                     # Owned by E2E Testing Orchestrator (and M6 Phase 2 Tier 5)
├── package.json, pnpm-workspace.yaml, pnpm-lock.yaml, tsconfig.base.json  # Owned by M1 (updated in M2-M5 only if strictly required & non-concurrent)
├── .gitignore, .agents/environment.json, .github/workflows/ci.yml, README.md  # Owned by M1
├── packages/
│   ├── shared/                                                      # Owned by M1 (@agent-delegate/shared)
│   │   ├── package.json
│   │   ├── tsconfig.json
│   │   └── src/**                                                   # domain/, events/, drivers/, api/, mcp/, index.ts + *.test.ts
│   ├── web/                                                         # Owned by M1 (@agent-delegate/web minimal Wave 1 skeleton)
│   │   ├── package.json
│   │   ├── tsconfig.json
│   │   └── src/**
│   └── daemon/                                                      # @agent-delegate/daemon
│       ├── package.json, tsconfig.json                              # Scaffolded in M1; bin/deps finalized in M3/M5
│       ├── scripts/
│       │   └── subreaper-wrapper.py                                 # Owned by M2 (thin Linux PR_SET_CHILD_SUBREAPER helper)
│       ├── bin/
│       │   └── agent-delegate.js                                    # Owned by M3 (thin CLI binary shim)
│       ├── test-harness/                                            # Owned by M4 (fake-claude, fake-codex, fake-opencode, fake-pi + controller)
│       └── src/
│           ├── config/**                                            # Owned by M2 (StatePaths, token file 0600, state subtrees 0700)
│           ├── db/**                                                # Owned by M2 (SqliteStore, migrations, 14 tables, typed repos)
│           ├── supervisor/**                                        # Owned by M2 (ProcessSupervisor, 3 backends, byte-offset streamer, reconciler)
│           ├── security/**                                          # Owned by M3 (Host/Origin guards, Bearer timingSafeEqual, WS upgrade/first-frame auth)
│           ├── bus/**                                               # Owned by M3 (EventBus, seq_id persistence, REPLAYING->LIVE after_seq cursor)
│           ├── server/**                                            # Owned by M3 (core HTTP/WS server + /api/health + /api/events), extended in M5 (/api/doctor, /api/driver-runs, /api/permissions, /mcp)
│           ├── cli/**                                               # Owned by M3 (daemon/health/events CLI), extended in M5 (doctor/run/abort/approve CLI)
│           ├── sandbox/**                                           # Owned by M4 (SandboxMounter, auth symlinks, env sanitizer, git diff allow-path check)
│           ├── drivers/
│           │   ├── core/**                                          # Owned by M4 (AgentDriver interface, DriverRegistry, ToolCategorizer, PermissionBroker, McpPermissionServer)
│           │   ├── claude-code/**                                   # Owned by M5 (ClaudeCodeDriver)
│           │   ├── codex/**                                         # Owned by M5 (CodexDriver: app-server + exec --json fallback)
│           │   ├── opencode/**                                      # Owned by M5 (OpenCodeDriver: serve HTTP/SSE + run --format json fallback)
│           │   └── pi/**                                            # Owned by M5 (PiDriver: --mode json --session + --tools + diff guard)
│           ├── doctor/**                                            # Owned by M5 (DoctorService + CodexQuotaClient)
│           └── index.ts                                             # Scaffolded in M1, wired progressively in M2 -> M3 -> M5
```

- **Build & Test Canonical Commands**:
  - Build: `pnpm -r build`
  - Typecheck: `pnpm -r typecheck`
  - Unit & Integration Tests: `pnpm -r test` (uses `node --disable-warning=ExperimentalWarning --test` on compiled `dist/**/*.test.js`)
  - E2E Suite (once `TEST_READY.md` published): `node tests/e2e/run-e2e.mjs` (supports `--tier 1|2|3|4|all`)

---

## Feature Inventory

Every Survey feature is assigned a Milestone (zero unassigned features):

| # | Feature | Description | Milestone | Source |
|---|---------|-------------|-----------|--------|
| F1 | Pure `pnpm` 3-Package Monorepo & Legacy v1 Removal | Delete 10 legacy root Python/installer files (preserving `v1.0.0` git tag & all 8 spec/ADR files); update `.gitignore` (ignore `.agents/teamwork/`), `.agents/environment.json`, `.github/workflows/ci.yml`, `README.md`; scaffold `packages/shared`, `packages/daemon`, `packages/web` with TS `~5.9.3` & Node `>=22.19` | M1 | survey_1, survey_2, survey_3 |
| F2 | Zero `node-gyp` & Zero Native Engine Guardrail | Enforce pure JS/TS dependency tree (`onlyBuiltDependencies: []`, zero `binding.gyp`/`.node` files, exclude `ws` optional `bufferutil`/`utf-8-validate`, built-in `node:sqlite` + `node:test`) with automated compliance tests | M1 | survey_1, survey_2, survey_3 |
| F3 | `@agent-delegate/shared` Zod Contracts | Runtime Zod validators + TS types for 17 `GLOSSARY.md` entities, `AdapterId`, `TrustMode`, `RoomMode`, `DriverCapabilities`, `ToolCategory`, `TurnFailureReason`, `PermissionDecision`, `RawLogPointer`, 11 `CanonicalAgentEvent` variants, `EventEnvelope`, WS frames, `DoctorReport`, `QuotaSnapshot`, REST DTOs, and 6 Planner MCP tool schemas | M1 | survey_1, survey_2, survey_3 |
| F4 | Private State Root (`0700`) & `daemon_token` (`0600`) | Initialize `AGENT_DELEGATE_STATE_DIR` (default `~/.local/state/agent-delegate-v2`) with mode `0700`, required subtrees (`skills`, `memories`, `sandboxes`, `worktrees`, `logs`), and `0600` 256-bit `daemon_token` | M2 | survey_1, survey_2, survey_3 |
| F5 | `node:sqlite` WAL Engine & 14-Table Schema | `DatabaseSync` with `WAL`, `foreign_keys = ON`, `busy_timeout = 5000`, `synchronous = NORMAL`, `withTransaction()`, null-prototype row normalizer, `schema_migrations`, all 14 tables (`events_log` with `AUTOINCREMENT`, `process_runs`, + 12 domain tables), and typed repositories | M2 | survey_1, survey_2 |
| F6 | 3-Tier Process Tree Supervisor | Auto-detect `systemd-run --user` (Tier 1), Linux `PR_SET_CHILD_SUBREAPER` wrapper `scripts/subreaper-wrapper.py` + `/proc` sweep (Tier 2), or POSIX `detached: true` `-pgid` (Tier 3); escalate `SIGTERM` -> grace -> `SIGKILL` to reap 100% of descendants including `setsid` `SIGTERM`-ignoring grandchildren | M2 | survey_1, survey_2, survey_3 |
| F7 | Bidirectional Stdio & `.jsonl` Byte-Offset Streamer | Stream `stdin`/`stdout`/`stderr`, write `<stateDir>/logs/<run-id>/agent.jsonl` & `stderr.log` (`0600`), and frame lines on `Buffer` (`0x0a`) emitting exact `{ filePath, byteOffset, byteLength }` pointers across chunked multi-byte UTF-8 boundaries | M2 | survey_1, survey_2, survey_3 |
| F8 | `process_runs` Crash Self-Healing Reconciler | Persist `(pid, pgid, boot_id, process_start_ticks, systemd_unit)` at spawn; on startup reconcile non-terminal runs against `/proc/sys/kernel/random/boot_id` + `/proc/<pid>/stat` `starttime` without signaling recycled PIDs | M2 | survey_1, survey_2, survey_3 |
| F9 | Loopback HTTP Security (`Bearer` + `Host` + `Origin`) | Bind `127.0.0.1:<port>`, write `<stateDir>/daemon.json` (`0600`), enforce `timingSafeEqual` `Bearer <daemon_token>` (`401`) and strict `Host` + `Origin` allowlists (`403` against DNS Rebinding & cross-origin CSRF; allow `Origin`-less CLI with valid Bearer) | M3 | survey_1, survey_2, survey_3 |
| F10 | WebSocket Upgrade & Browser First-Frame Auth (`/ws`) | Enforce `Host` + `Origin` allowlist on Upgrade (`403`), support `Authorization: Bearer <token>` header (`401`) for CLI/Node AND First-Frame `{ type: "auth", token, after_seq? }` within `5000ms` timeout (`1008` on invalid/non-auth/timeout) | M3 | survey_1, survey_2 |
| F11 | Monotonic `seq_id` WS Bus & Gapless `after_seq` Replay | Persist events to `events_log`, replay `seq_id > after_seq` in bounded pages with `REPLAYING -> LIVE` `pendingLiveQueue` deduplication (`replay_complete`, `replay_truncated`), and handle slow-consumer `bufferedAmount` backpressure | M3 | survey_1, survey_2, survey_3 |
| F12 | Thin `agent-delegate` CLI Client | `bin/agent-delegate.js` (zero `node:sqlite` import, clean stderr) implementing `daemon serve|start|stop|status`, `health [--json]`, `events watch [--after-seq <n>] [--replay-only] [--limit <n>]` (extended with `doctor`/`run`/`abort`/`approve` in M5) | M3 | survey_1, survey_2, survey_3 |
| F13 | Zero-Pollution Sandbox Mounter & Auth Symlinking | Assemble `<stateDir>/sandboxes/<session-id>/` (`0700`) with persona/memory prompts, `SKILL.md` symlinks, `0600` session-scoped MCP config, read-only `~/.codex/auth.json` & `~/.pi/agent/{auth,models}.json` symlinks, sanitized child env (no `DAEMON_TOKEN`), and `git status --porcelain == ""` invariant | M4 | survey_1, survey_3 |
| F14 | `AgentDriver` Core, Trust Guard & Permission Broker | `AgentDriver` interface, `DriverRegistry`, tool semantic categorizer (`read|edit|bash|search|mcp|other`), `-`-prefix `sessionId` sanitizer, rate-limit classifier, 3-tier trust (`strict`|`sandbox_smart`|`full_trust` + `readOnly` + `workspaceBound` + L1 toolless mode), post-run Git diff `allow_paths` verifier, and `PermissionBroker` + session-scoped `/mcp` approval tool handler | M4 | survey_1, survey_3 |
| F15 | Scriptable `Fake CLI` Simulation Harness | Pure-Node executable stubs `packages/daemon/test-harness/fake-{claude,codex,opencode,pi}` + scenario controller supporting `[scenario:...]` prompt directives and `FAKE_CLI_SCENARIO[_FILE]` for all 10 deterministic behaviors (streaming deltas, tools, permission hang/resume, multi-turn resume, rate limits + quota, `setsid` orphan grandchild, silent exit-0 errors, OpenCode exit-0 no `step_finish`, hang/abort, malformed/giant JSONL) | M4 | survey_1, survey_2, survey_3 |
| F16 | `claude-code` CLI Driver (`ClaudeCodeDriver`) | Bidirectional `claude -p --input-format stream-json --output-format stream-json --verbose` adapter with `--resume`, `--append-system-prompt`, `--mcp-config --strict-mcp-config`, `--allowedTools`, `--permission-prompt-tool` suspension, `result.is_error` exit-0 detection, and `CanonicalAgentEvent` normalization | M5 | survey_1, survey_3 |
| F17 | `codex` CLI Driver (`CodexDriver`) | Primary `codex app-server` stdio JSON-RPC driver (`initialize` -> `thread/start|resume` -> `turn/start|interrupt` + command/file approval callbacks) with `codex exec [resume] --json` fallback, isolated `CODEX_HOME`, `turn.failed` exit-0 detection, and `-`-prefix `thread_id` guard | M5 | survey_1, survey_3 |
| F18 | `opencode` CLI Driver (`OpenCodeDriver`) | Primary `opencode serve --hostname 127.0.0.1 --port <free>` HTTP REST + SSE driver (`OPENCODE_SERVER_PASSWORD` Basic Auth + `/session` + `/permissions` + `/event`) with `opencode run --format json --session` fallback (handling clean exit-0 without `step_finish`) and isolated `OPENCODE_CONFIG[_DIR]` | M5 | survey_1, survey_3 |
| F19 | `pi` CLI Driver (`PiDriver`) | `pi --mode json --session <sandbox>/session.jsonl --model <provider/model>` driver (`interactiveApproval: false`) with `PI_CODING_AGENT_DIR`, startup `--tools` restriction (`read,grep,find,ls` read-only / `--no-tools` repo-less), `agent_end` `stopReason` exit-0 failure detection, missing `session_id` check, and post-turn Git diff `allow_paths` verification | M5 | survey_1, survey_3 |
| F20 | `Doctor` Scanner, Codex Quota & Daemon Driver API Wiring | Startup + on-demand `DoctorService` (with `AGENT_DELEGATE_*_BIN` overrides & graceful `installed: false` handling) + `CodexQuotaClient` (`account/rateLimits/read`), wired into `DaemonServer` (`GET /api/doctor`, `POST /api/doctor/scan`, `POST /api/driver-runs`, `GET /api/driver-runs/:id`, `POST /api/driver-runs/:id/abort`, `GET /api/permissions`, `POST /api/permissions/:id/resolve`, `/mcp`) and CLI (`doctor`, `run`, `abort`, `approve`) | M5 | survey_1, survey_3 |

---

## Milestones

| # | Name | Scope | Dependencies | Status |
|---|------|-------|-------------|--------|
| M1 | Monorepo Foundation, Legacy v1 Removal & `@agent-delegate/shared` Contracts | F1, F2, F3 (`packages/shared`, `packages/web` skeleton, `packages/daemon` scaffold, root config/CI/cleanup) | none | DONE (`sub_orch_m1_2` — 5/5 PASS, `39/39` tests, Auditor `CLEAN`) |
| M2 | `node:sqlite` WAL Storage, State Root & 3-Tier Process Tree Supervisor | F4, F5, F6, F7, F8 (`daemon/src/{config,db,supervisor}`, `daemon/scripts/subreaper-wrapper.py`) | M1 | DONE (`sub_orch_m2_2` — Iter 6 5/5 PASS, `76/76` tests [`44/44` daemon, `0` raw stderr], Auditor `CLEAN`) |
| M3 | Loopback Auth, `seq_id` WS Replay Bus, HTTP Server & Thin CLI | F9, F10, F11, F12 (`daemon/src/{security,bus,server,cli}`, `daemon/bin/agent-delegate.js`) | M2 | DONE (`sub_orch_m3_2` — Iter 2 5/5 PASS, `31/31` M3 / `128/128` total tests [`0` raw stderr], `517/517` Challenger probes, Auditor `CLEAN`) |
| M4 | Zero-Pollution Sandbox Mounter, `AgentDriver` Core & `Fake CLI` Harness | F13, F14, F15 (`daemon/src/{sandbox,drivers/core}`, `daemon/test-harness/*`) | M2 | DONE (`sub_orch_m4_gen4` — R11 `6d70405` 5/5 PASS: reviewer 1/2 `APPROVE`, challenger 1/2 `PASS` (44/44 Fake CLI matrix, 11/11 F13/F14 targeted, 7/7 F15/M2), auditor `CLEAN` + parity; `154/154` tests [shared 28 / daemon 122 / web 4] on WSL, `0` stderr. 14 commits over `56deee7` touching 5 files: `trust-guard.ts`, `allow-paths-verifier.ts`, `mcp-permission-server.ts`, `drivers-core.test.ts`, `sandbox.test.ts`. Recorded limitations in HANDOFF.md) |
| M5 | Four Local CLI Adapters (`claude-code`, `codex`, `opencode`, `pi`), `Doctor` & Daemon Integration | F16, F17, F18, F19, F20 (`daemon/src/drivers/{claude-code,codex,opencode,pi}`, `daemon/src/doctor`, full server/CLI integration) | M3, M4 | DONE (`sub_orch_m5_1` — R2 `b459625` 5/5 PASS: reviewer 1/2b `APPROVE`, challenger 1b/2 `PASS`, auditor `CLEAN` + parity (veto lifted); `453/453` tests [shared 28 / daemon 421 / web 4] on WSL, `0` fail/cancel/skip. 50 commits over `7a99b74`, 74 files +19892/−5; `packages/shared`, `tests/e2e`, all frozen daemon trees & protected blobs byte-identical. Verification found & fixed 6 real defects (unit-name collision, lost-abort hang, error-fidelity masking, over-broad gate regression, EADDRINUSE budget, 2 test-premise inversions) with no assertion weakened. Limitations in HANDOFF.md) |
| M6 | Final Milestone: Wave 1 E2E Pass (Tiers 1–4) & Adversarial Hardening (Tier 5) | Phase 1: pass 100% E2E tests in `TEST_READY.md` (Tier 1 -> 2 -> 3 -> 4); Phase 2: Tier 5 white-box adversarial loop | M5, E2E-Track | DONE (`sub_orch_m6_1` — Victory Audit `m6_r3_victory_auditor_3` **CLEAN** at `6b39822`: **E2E 276/276** (T1 120 · T2 120 · T3 24 · T4 12, 0 fail/cancel/skip), self-check 4/4, **unit 495/495** (shared 28 / daemon 463 / web 4), build/typecheck 0. Baseline 249→276 / 453→495. 23 commits `04c1a59..6b39822`, 29 files +3109/−55. Tier 5 found & fixed 11 real defects (each with fail-without-fix regression) incl. live-`processRunId` observer, `turn_started` ordering, phantom id, `stopReason` normalization, doctor scan budget + probe reaping, error-mapping provenance; 5 approved e2e test-premise edits + 1 frozen-tree stub edit (`fake-claude` malformed-jsonl), zero assertions weakened. Wave-2 limitations L1–L3 in HANDOFF.md) |
| E2E-Track | Opaque-Box Requirement-Driven E2E Suite (`TEST_INFRA.md` -> `TEST_READY.md`) | Independent 4-tier E2E harness & test cases in `tests/e2e/**` testing F1–F20 via CLI, HTTP, WS, filesystem & Fake CLIs | none (runs in parallel) | DONE (`sub_orch_e2e_2_gen2` — 5/5 PASS, `276` tests across `18` files, `TEST_READY.md` published, Auditor `CLEAN`) |

---

## Interface Contracts

### 1. `@agent-delegate/shared` <-> `@agent-delegate/daemon` & `@agent-delegate/web`
- **Core Enums & Primitives**:
  - `AdapterId`: `'claude-code' | 'codex' | 'opencode' | 'pi'`
  - `TrustMode`: `'strict' | 'sandbox_smart' | 'full_trust'`
  - `RoomMode`: `'consensus' | 'debate' | 'roleplay'`
  - `ToolCategory`: `'read' | 'edit' | 'bash' | 'search' | 'mcp' | 'other'`
  - `TurnFailureReason`: `'rate_limited' | 'aborted' | 'error'`
  - `PermissionDecision`: `'allow_once' | 'allow_session' | 'deny'`
  - `ProcessBackend`: `'systemd' | 'subreaper' | 'process_group'`
  - `ProcessRunStatus`: `'starting' | 'running' | 'stopping' | 'completed' | 'failed' | 'stopped' | 'timed_out'`
- **Driver & Event Contracts**:
  - `DriverCapabilities`: `{ interactiveApproval: boolean; mcpStreamableHttp: boolean; mcpStdio: boolean; persistentProcess: boolean }`
  - `RawLogPointer`: `{ filePath: string; byteOffset: number; byteLength: number }`
  - `CanonicalAgentEvent` (discriminated union on `type`, all carrying `runId: string`, `sessionId: string`, `timestamp: string`):
    - `turn_started`: `{ type: 'turn_started', adapterId: AdapterId, nativeSessionId?: string }`
    - `text_delta`: `{ type: 'text_delta', delta: string }`
    - `thinking_delta`: `{ type: 'thinking_delta', delta: string }`
    - `tool_call_started`: `{ type: 'tool_call_started', toolCallId: string, toolName: string, category: ToolCategory, input?: unknown, rawPointer: RawLogPointer }`
    - `tool_call_updated`: `{ type: 'tool_call_updated', toolCallId: string, toolName?: string, category: ToolCategory, outputDelta?: string, rawPointer?: RawLogPointer }`
    - `tool_call_finished`: `{ type: 'tool_call_finished', toolCallId: string, toolName?: string, category: ToolCategory, output?: unknown, isError: boolean, rawPointer: RawLogPointer }`
    - `permission_requested`: `{ type: 'permission_requested', requestId: string, toolName: string, category: ToolCategory, description: string, targetPaths?: string[], command?: string }`
    - `permission_resolved`: `{ type: 'permission_resolved', requestId: string, decision: PermissionDecision, reason?: string }`
    - `usage_updated`: `{ type: 'usage_updated', inputTokens: number, outputTokens: number, cachedInputTokens?: number, reasoningTokens?: number, costUsd?: number }`
    - `turn_completed`: `{ type: 'turn_completed', nativeSessionId: string, stopReason?: string, durationMs?: number }`
    - `turn_failed`: `{ type: 'turn_failed', nativeSessionId?: string, reason: TurnFailureReason, message: string, exitCode?: number | null }`
- **Bus Envelope & WS Protocol**:
  - `EventEnvelope`: `{ seq_id: number; event_type: string; workspace_id: string | null; channel_id: string | null; run_id: string | null; created_at: string; payload: unknown }`
  - `WsClientFrame`:
    - `{ type: 'auth', token: string, after_seq?: number }`
    - `{ type: 'subscribe', after_seq: number }`
    - `{ type: 'ping' }`
  - `WsServerFrame`:
    - `{ type: 'authenticated', latest_seq_id: number }`
    - `{ type: 'event', event: EventEnvelope }`
    - `{ type: 'replay_complete', through_seq_id: number }`
    - `{ type: 'replay_truncated', requested_after_seq: number, earliest_seq_id: number, latest_seq_id: number }`
    - `{ type: 'pong' }`
    - `{ type: 'error', code: string, message: string }`

### 2. `daemon/db` <-> `daemon/{supervisor,bus,drivers}`
- **`StatePaths` (`daemon/src/config`)**:
  - `resolveStatePaths(overrideDir?: string)`: reads `overrideDir ?? process.env.AGENT_DELEGATE_STATE_DIR ?? path.join(os.homedir(), '.local/state/agent-delegate-v2')`. Ensures root & subdirs (`skills`, `memories/workspaces`, `memories/agents`, `sandboxes`, `worktrees/integration`, `worktrees/subtasks`, `logs`) exist with mode `0700`; creates/loads `daemon_token` (`0600`, 64-char hex); manages `daemon.json` (`0600`: `{ pid, host, port, startedAt, version }`).
- **`SqliteStore` (`daemon/src/db`)**:
  - `events_log`: `seq_id INTEGER PRIMARY KEY AUTOINCREMENT, event_type TEXT NOT NULL, workspace_id TEXT, channel_id TEXT, run_id TEXT, payload_json TEXT NOT NULL, created_at TEXT NOT NULL`
  - `process_runs`: `id TEXT PRIMARY KEY, backend TEXT NOT NULL, status TEXT NOT NULL, pid INTEGER, pgid INTEGER, boot_id TEXT, process_start_ticks TEXT, systemd_unit TEXT, command_json TEXT NOT NULL, cwd TEXT NOT NULL, log_path TEXT NOT NULL, stderr_path TEXT NOT NULL, stop_requested INTEGER NOT NULL DEFAULT 0, exit_code INTEGER, signal TEXT, started_at TEXT NOT NULL, finished_at TEXT`
  - Plus the 12 domain tables (`workspaces`, `roster_agents`, `skills_index`, `channels`, `channel_members`, `messages`, `room_agent_sessions`, `requirement_cards`, `execution_plans`, `subtasks`, `subtask_runs`, `permission_requests`) + `schema_migrations`.
- **`ProcessSupervisor` (`daemon/src/supervisor`)**:
  - `detectBackend(): ProcessBackend` (`'systemd' | 'subreaper' | 'process_group'`, honoring `AGENT_DELEGATE_SUPERVISOR_BACKEND` if set).
  - `spawnManaged(spec: ManagedSpawnSpec): Promise<ManagedProcessHandle>` — streams raw stdout to `<stateDir>/logs/<runId>/agent.jsonl` & stderr to `stderr.log`, invoking `onStdoutLine({ line, byteOffset, byteLength, filePath })` via `Buffer` (`0x0a`) framing; provides `writeStdin(chunk)`, `closeStdin()`, `stop(graceMs?)`, and `wait(): Promise<ManagedExitResult>`.
  - `reconcileStartup(): Promise<ReconciledRunSummary[]>` — inspects non-terminal `process_runs` against `(boot_id, process_start_ticks, systemd_unit)` and updates dead/orphaned rows without signaling recycled PIDs.

### 3. `daemon/{sandbox,drivers/core}` <-> `daemon/drivers/{claude-code,codex,opencode,pi}` & `daemon/server`
- **`SandboxMounter` (`daemon/src/sandbox`)**:
  - `mountSession(spec: SandboxMountSpec): Promise<MountedSandbox>` — creates `<stateDir>/sandboxes/<sessionId>/` (`0700`), writes persona/memory instructions, symlinks `SKILL.md` directories, writes `0600` MCP config containing only a session-scoped MCP token, symlinks existing user auth files (`~/.codex/auth.json`, `~/.pi/agent/{auth,models}.json`), builds sanitized `env` (stripping `DAEMON_TOKEN`), and exposes `verifyAllowPaths(cwd, baselineSnapshot, allowPaths)`.
- **`AgentDriver` (`daemon/src/drivers/core`)**:
  - `readonly adapterId: AdapterId`
  - `readonly capabilities: DriverCapabilities`
  - `probe(opts?: DriverProbeOptions): Promise<AdapterDoctorStatus>`
  - `startTurn(req: DriverTurnRequest): DriverTurnHandle` (`runId`, `sessionId`, `events: AsyncIterable<CanonicalAgentEvent>`, `result: Promise<DriverTurnResult>`, `abort(): Promise<void>`)
  - `resolvePermission(requestId: string, decision: PermissionDecision): Promise<void>`
  - `disposeSession(sessionId: string): Promise<void>`

### 4. Public Opaque-Box Surface (Daemon HTTP/WS, Thin CLI & Fake CLI Harness)
- **Environment Variables**:
  - `AGENT_DELEGATE_STATE_DIR`: state root path (`0700`)
  - `AGENT_DELEGATE_HOST` (default `127.0.0.1`), `AGENT_DELEGATE_PORT` (`0` = ephemeral port written to `<stateDir>/daemon.json`)
  - `AGENT_DELEGATE_CLAUDE_BIN`, `AGENT_DELEGATE_CODEX_BIN`, `AGENT_DELEGATE_OPENCODE_BIN`, `AGENT_DELEGATE_PI_BIN`: binary path overrides used by both `DoctorService` and all 4 `AgentDriver`s
  - `AGENT_DELEGATE_SUPERVISOR_BACKEND`: `'auto' | 'systemd' | 'subreaper' | 'process_group'` (default `'auto'`)
  - `FAKE_CLI_SCENARIO` / `FAKE_CLI_SCENARIO_FILE`: optional scenario JSON/preset for `packages/daemon/test-harness/fake-{claude,codex,opencode,pi}`
- **HTTP REST Endpoints (`http://127.0.0.1:<port>`)** — all `/api/*` enforce `Host` allowlist (`403`), `Origin` allowlist when present (`403`), and `Authorization: Bearer <daemon_token>` (`401`):
  - `GET /api/health` -> `200` `{ ok: true, pid, version, uptimeMs, sqliteWal: true, supervisorBackend, latestSeqId }`
  - `GET /api/doctor` & `POST /api/doctor/scan` -> `200` `DoctorReport`
  - `GET /api/events?after_seq=<n>&limit=<n>` -> `200` `{ events: EventEnvelope[], latestSeqId: number }`
  - `POST /api/driver-runs` -> `202` `{ runId, sessionId, adapterId, status }`
  - `GET /api/driver-runs/:runId` -> `200` `{ runId, sessionId, adapterId, status, nativeSessionId, processRunId, logPath, stderrPath, events, startedAt, finishedAt, error }` (`404` if not found)
  - `POST /api/driver-runs/:runId/abort` -> `200` `{ runId, aborted: true, status }`
  - `GET /api/permissions` -> `200` `{ requests: PermissionRequestRecord[] }`
  - `POST /api/permissions/:requestId/resolve` -> `200` `{ requestId, decision, status }` (`404` if unknown, `409` if already resolved)
  - `POST|GET|DELETE /mcp` -> session-scoped MCP endpoint (`Authorization: Bearer <sessionMcpToken>`, rejects master `daemon_token` with `401`/`403`) exposing `approve_tool` for interactive CLI permission prompts
- **WebSocket Endpoint (`ws://127.0.0.1:<port>/ws` or `/ws?after_seq=<n>`)**:
  - Enforces `Host` + `Origin` (`403` before upgrade); accepts either `Authorization: Bearer <daemon_token>` header (`401` on mismatch) OR First-Frame `{ type: 'auth', token, after_seq? }` within `5000ms` (`1008` close on failure/timeout). Replays `seq_id > after_seq`, emits `replay_complete`, and streams live `EventEnvelope` frames (`event_type: 'agent.<canonical_type>' | 'run.<status>' | 'process.reconciled' | ...`).
- **Thin CLI (`node packages/daemon/bin/agent-delegate.js`)**:
  - Global flags: `--state-dir <path>`, `--json`
  - `daemon serve [--port <n>] [--host 127.0.0.1]` (prints JSON line `{ "status": "listening", "host": "127.0.0.1", "port": <port>, "pid": <pid>, "stateDir": "<path>" }` to stdout once bound)
  - `daemon start [--port <n>] [--json]` | `daemon status [--json]` | `daemon stop [--json]`
  - `health [--json]`
  - `doctor [--refresh] [--json]`
  - `events watch [--after-seq <n>] [--replay-only] [--limit <n>] [--json]`
  - `run --adapter <claude-code|codex|opencode|pi> --prompt <text> [--cwd <dir>] [--session-id <id>] [--resume <nativeSessionId>] [--trust-mode <strict|sandbox_smart|full_trust>] [--read-only] [--no-workspace] [--allow-path <relPath>...] [--model <m>] [--wait] [--json]`
  - `abort <runId> [--json]`
  - `approve <requestId> --decision <allow_once|allow_session|deny> [--json]`
- **`Fake CLI` Deterministic Prompt Markers & Env Protocol (`packages/daemon/test-harness/fake-{claude,codex,opencode,pi}`)**:
  - Supports `--version`, `--list-models` (`fake-pi`), `codex app-server` + `codex exec --json`, `opencode serve` + `opencode run --format json`, `claude -p --input-format stream-json --output-format stream-json`, and `pi --mode json --session <path>`.
  - Recognizes `FAKE_CLI_SCENARIO` / `FAKE_CLI_SCENARIO_FILE` AND prompt markers `[scenario:happy-chat]`, `[scenario:happy-tools]`, `[scenario:permission-hang]`, `[scenario:resume-memory]`, `[scenario:rate-limit]`, `[scenario:orphan-grandchild]`, `[scenario:exit0-error]`, `[scenario:opencode-no-step-finish]`, `[scenario:hang]`, `[scenario:malformed-jsonl]`, `[scenario:crash]` for zero-quota deterministic testing.

---

## Wave 2 Roadmap & Architecture (`wip/wave2` — v0.1 Full Delivery)

Wave 2 clears all Wave 1 known limitations (`W2-M0`) and completes `SPEC.md §5.2` M3–M6 (`W2-M3`–`W2-M6`) on branch `wip/wave2` while keeping `SPEC.md`, `GLOSSARY.md`, `docs/adr/*`, `.gitattributes`, `v1.0.0`, and Wave 1's 276 E2E tests (`tests/e2e/**`) untouched and green.

### Wave 2 Milestones

| # | Name | Scope | Dependencies | Status |
|---|---|---|---|---|
| W2-M0 | Wave 1 Known Limitations Closure (L1–L3, L5, L6; L4 premise corrected) | Natural-exit `-pgid` sweep & bounded pipe-EOF wait (`process-supervisor.ts`), redacted 500 logging + live secret containment (`daemon-server.ts`, `log-redaction.ts`, `live-secret-registry.ts`, `opencode-driver.ts`), unique L5 runIds, Codex `Promise.race` timer cleanup | Wave 1 (`6ec59bd`) | DONE (`e99e54a` — R4 5/5 PASS: `reviewer_1`/`2` APPROVE, `challenger_1`/`2` PASS, `auditor_1` CLEAN; drained WSL acceptance: **529/529** unit [28/497/4], **276/276** E2E [120/120/24/12], **4/4** self-check) |
| W2-M3 | Roster Agents, Centralized `SKILL.md` Library, Preset Core Team & Two-Level Markdown Memory (`SPEC §5.2 M3`) | `WorkspaceService`, `RosterService`, `SkillService` (central store + local `~/.claude/skills`, `~/.agents/skills`, `~/.codex/skills` scan/import), `PresetInitializer` (5 core RosterAgents + builtin skills + 3 room templates), two-level Markdown memory read/write/sync, `DriverRunService` sandbox enrichment, REST routes & shared API/WS DTOs | W2-M0 | DONE (`07e709d` — 4 commits `85845ee..07e709d`, 35 files `+8592/-68`; 5/5 PASS: `reviewer_1`/`2` APPROVE, `challenger_1` PASS 12/12, `challenger_2` PASS, `auditor_1` CLEAN; drained WSL acceptance: **562/562** unit [33/525/4], **276/276** E2E [120/120/24/12], **4/4** self-check) |
| W2-M4 | Multi-Agent Group Chat & Moderator Engine (`SPEC §5.2 M4`) | `GroupService` (`GroupRoom`/`PlannerChannel`/members/messages/`@mention`/`🎬` director cues), `GroupRouter` (L0 deterministic -> L1 toolless persistent Warm Router -> L2 optional HTTP API, `autoTurnsRemaining` safety valve), `DeltaEnvelope` (`room_agent_sessions` `last_seen_msg_id` incremental transcript + read-only/toolless boundary + `inspectedFiles`), `RequirementExtractor` (`RequirementCard` extraction/edit/handoff to `PlannerChannel`), REST routes & shared DTOs | W2-M3 | DONE (`a622a50` — 6 commits `db08b27..a622a50`, 28 files `+10624/-31`; R3 5/5 PASS: `reviewer_1`/`2` APPROVE, `challenger_1` PASS 7/7, `challenger_2` PASS `419/419` `seq_id`, `auditor_1` CLEAN; drained WSL acceptance: **594/594** unit [37/553/4], **276/276** E2E [120/120/24/12], **4/4** self-check) |
| W2-M5 | Reactive Planning Engine & Two-Level Git Worktrees (`SPEC §5.2 M5`) | `WorktreeManager` (2-tier `integration/<plan-id>` & `subtask/<plan-id>/<task-id>`, lossless dirty snapshot via temp `GIT_INDEX_FILE` without touching main repo, init hooks, dual `allow-path` guard, serialized integration merge & GC), 6 Planner MCP tools on `McpPermissionServer` strictly gated to `mcpSessionRole === 'planner'`, `DagOrchestrator` (deterministic DAG scheduler, quota/concurrency gate, 4-trigger debounced reactive wakeup, suspend/approval loop, mid-flight steering), `PlanService` (Total Diff, Merge/PR) & REST routes | W2-M3, W2-M4 | DONE (`a920d18` — 6 commits `5b673ea..a920d18`, 42 files `+17004/-35`; Iter 2 5/5 PASS: `reviewer_1_r2`/`2_r2` APPROVE, `challenger_1_r2`/`2_r2` PASS, `auditor_1_r2` CLEAN; drained WSL acceptance: **636/636** unit [40/592/4], **276/276** E2E [120/120/24/12], **4/4** self-check) |
| W2-M6 | Three-Column React SPA (`packages/web`) & Full-Chain Wave 2 E2E + Victory Audit (`SPEC §5.2 M6`) | Three-column React SPA (pure-JS/WASM `esbuild-wasm` + React 19 + Zustand 5 + `@xyflow/react` + `@git-diff-view/react` ADR 0001-compliant build pipeline preserving `packages/web/dist/index.js` + `dist/client/`, 0 native binaries), `DaemonServer` static SPA serving (`static-spa.ts`, `auth: 'custom'`, `Host`/`Origin` + symlink guard, `GET /api/runtime/status`, sqlite-free `agent-delegate ui` CLI `#token=` launch), Wave 2 full-chain E2E suite (`tests/e2e-wave2/`) + Wave 1 276/276 E2E + Victory Audit prep | W2-M5 | DONE (`33b0fde` — 6 commits `8e071d8..33b0fde`; Iter 2 5/5 PASS: `reviewer_1_r2`/`2_r2` APPROVE, `challenger_1_r2`/`2_r2` PASS, `auditor_1_r2` CLEAN whole-project; drained WSL acceptance: **674/674** unit [40/602/32 across 125 suites], **276/276** Wave 1 E2E [120/120/24/12], **5/5** Wave 2 E2E [4 suites], **4/4** self-check) |

### Wave 2 Code Layout Additions (Exclusive Write Ownership)

```text
packages/
├── shared/src/
│   ├── api/
│   │   ├── workspaces.ts            # W2-M3: Workspace & WorkspaceMemory DTOs
│   │   ├── roster.ts                # W2-M3: RosterAgent, AgentMemo, Skill, Scan/Import, Presets DTOs
│   │   ├── channels.ts              # W2-M4: Channel, Member, Message, Director, RequirementCard DTOs
│   │   └── plans.ts                 # W2-M5: ExecutionPlan, Subtask, SubtaskRun, Worktree, Diff, Merge/PR DTOs
│   └── events/
│       └── domain-events.ts         # W2-M3..M5: Typed WS EventEnvelope payload schemas
├── daemon/src/
│   ├── services/                    # W2-M3: service-errors, memory-files, workspace-service, roster-service, skill-frontmatter, skill-service, builtin-presets, preset-initializer
│   ├── group/                       # W2-M4: delta-envelope, group-router, requirement-extractor, group-service, index
│   ├── planner/                     # W2-M5: worktree-manager, planner-mcp-tools, dag-orchestrator, plan-service, index
│   └── server/
│       ├── m3-routes.ts             # W2-M3: 24 endpoints (/api/workspaces*, /api/roster-agents*, /api/skills*, /api/presets/init, /api/room-templates)
│       ├── m4-routes.ts             # W2-M4: 20 endpoints (/api/workspaces/:wsId/channels, /api/channels*, /api/requirement-cards*)
│       ├── m5-plan-routes.ts        # W2-M5: 14 endpoints (/api/workspaces/:wsId/plans, /api/plans*, /api/subtasks*)
│       ├── static-spa.ts            # W2-M6: Static SPA hosting (auth: 'custom', Host/Origin + symlink containment enforced)
│       └── driver-run-service.ts    # W2-M6: Added monotonic getRuntimeSummary() + GET /api/runtime/status
├── daemon/src/cli/commands/ui.ts    # W2-M6: Sqlite-free `agent-delegate ui` CLI emitting `#token=` SPA URL
├── shared/src/api/daemon.ts         # W2-M6: Added RuntimeUsageSummarySchema & RuntimeStatusResponseSchema
├── web/src/                         # W2-M6: Node entry (dist/index.js) + src/client/ 3-column React SPA (esbuild-wasm, 0 native binaries)
└── tests/e2e-wave2/                 # W2-M6: Full-chain M3–M6 Wave 2 E2E suite (4 suites / 5 tests; tests/e2e/** 276/276 untouched)
```
