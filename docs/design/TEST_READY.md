# E2E Test Suite Ready (`TEST_READY.md`)

- **Status**: **READY — 5/5 ROUND 5 VERIFICATION GATE PASSED (UNANIMOUS)**
- **Track**: Opaque-Box Requirement-Driven E2E Testing Track (`Wave 1: M1 + M2`, Features `F1`–`F20`)
- **Repository**: `/home/antigravity/wanglongan587/agent-delegate`
- **Specification**: [TEST_INFRA.md](file:///home/antigravity/wanglongan587/agent-delegate/TEST_INFRA.md) & [PROJECT.md](file:///home/antigravity/wanglongan587/agent-delegate/PROJECT.md)
- **Runtime & ADR 0001 Purity**: Verified on `Node.js v22.23.5` (`>= 22.19`). Pure Node.js v22 built-in ESM (`.mjs`) ONLY — `34` `.mjs` files using strictly `13` built-in `node:*` modules (`node:assert/strict`, `node:child_process`, `node:crypto`, `node:fs`, `node:http`, `node:module`, `node:net`, `node:os`, `node:path`, `node:sqlite`, `node:test`, `node:url`, `node:util`), zero npm dependencies, zero `node-gyp`/native binaries, zero `packages/daemon/src/*` imports.

---

## 1. Canonical Execution Commands

### 1.1 Production E2E Suite Runner (`tests/e2e/run-e2e.mjs`)
Run against the real built `agent-delegate` monorepo (zero mocks, zero silent skips):

```bash
# Run all 4 tiers sequentially (Tier 1 -> Tier 2 -> Tier 3 -> Tier 4; default --tier all)
node --disable-warning=ExperimentalWarning tests/e2e/run-e2e.mjs

# Run individual tiers
node --disable-warning=ExperimentalWarning tests/e2e/run-e2e.mjs --tier 1
node --disable-warning=ExperimentalWarning tests/e2e/run-e2e.mjs --tier 2
node --disable-warning=ExperimentalWarning tests/e2e/run-e2e.mjs --tier 3
node --disable-warning=ExperimentalWarning tests/e2e/run-e2e.mjs --tier 4
node --disable-warning=ExperimentalWarning tests/e2e/run-e2e.mjs --tier all

# Diagnostic & targeted options
node --disable-warning=ExperimentalWarning tests/e2e/run-e2e.mjs --tier all --list
node --disable-warning=ExperimentalWarning tests/e2e/run-e2e.mjs --tier 1 --filter '\[F3\]'
node --disable-warning=ExperimentalWarning tests/e2e/run-e2e.mjs --tier 2 --filter '\[F3\]'
node --disable-warning=ExperimentalWarning tests/e2e/run-e2e.mjs --tier 1 --concurrency 4
```

- **Exit Semantics**: Exits `0` **if and only if** `> 0` leaf test cases matched and **100%** passed with `0` failed, `0` cancelled, `0` skipped, and `0` todo tests. Invalid flags/tiers (`--tier invalid`, `--concurrency 0`, `--timeout 500`), zero-match `--filter` patterns, runtime `t.skip()`/`t.todo()`, or missing implementation binaries (`packages/daemon/bin/agent-delegate.js`) strictly exit `1`.

### 1.2 Deterministic 4-Gate Harness & Coverage Self-Check (`tests/e2e/self-check.mjs`)
Verifies syntax, import purity, real assertion registration, programmatic `F1`–`F20` 4-tier thresholds, runner exit-code semantics, and live loopback harness self-tests with zero `/tmp` or process leaks:

```bash
node --disable-warning=ExperimentalWarning tests/e2e/self-check.mjs
```

Verified output (default `--phase final`):
```text
[PASS] Gate (a): Syntax, Import Purity & Real Assertions (34 .mjs files, 276 registered tests, 0 skip/todo/only)
[PASS] Gate (b) [phase=final]: Coverage Matrix Validated (T1=120, T2=120, T3=24, T4=12, Total=276)
[PASS] Gate (c): Runner --tier Filtering & Exit-Code Semantics (18 tier file(s) indexed)
[PASS] Gate (d): Live Loopback Harness Self-Tests & Zero-Leak Check (24 PIDs reaped, 0 leaked /tmp dirs)
```

---

## 2. Verified 4-Tier & `F1`–`F20` Coverage Matrix (`276` Unique Tests)

- **Total `.mjs` Files**: **`34`** (`18` disjoint tier test files + `12` harness modules + `run-e2e.mjs` + `self-check.mjs` + `2` `self-check/` helpers)
- **Total Registered Leaf Tests**: **`276`** (`276` unique leaf names, `276` unique `fullTitle`s, `276` unique test IDs; `0` `skip`, `0` `todo`, `0` `only`)
- **Tier Summary**:
  - **Tier 1 (Feature Happy Path)**: **`120`** tests across `7` files (required `>= 100`, `>= 5` per feature `F1`–`F20`)
  - **Tier 2 (Boundary, Negative, Security & Corner Cases)**: **`120`** tests across `7` files (required `>= 100`, `>= 5` per feature `F1`–`F20`)
  - **Tier 3 (Cross-Feature Combinations)**: **`24`** tests across `2` files (required `>= 20`)
  - **Tier 4 (Real-World Application Scenarios)**: **`12`** scenarios across `2` files (required `>= 10`)
  - **Grand Total**: **`276`** tests across `18` disjoint tier files (required `>= 230`)

### 2.1 Per-Feature Verified Coverage (`F1`–`F20`)

| Feature | Summary | Milestone | Tier 1 (`>=5`) | Tier 2 (`>=5`) | Tier 3 | Tier 4 | Total Refs |
|---|---|---|---:|---:|---:|---:|---:|
| `F1` | Pure `pnpm` 3-Package Monorepo & Legacy v1 Removal | M1 | 6 | 6 | 0 | 1 | 13 |
| `F2` | Zero `node-gyp` & Zero Native Engine Guardrail | M1 | 6 | 6 | 0 | 1 | 13 |
| `F3` | `@agent-delegate/shared` Zod Contracts | M1 | 6 | 6 | 2 | 2 | 16 |
| `F4` | Private State Root (`0700`) & `daemon_token` (`0600`) | M2 | 6 | 6 | 4 | 5 | 21 |
| `F5` | `node:sqlite` WAL Engine & 14-Table Schema | M2 | 6 | 6 | 5 | 3 | 20 |
| `F6` | 3-Tier Process Tree Supervisor | M2 | 6 | 6 | 4 | 2 | 18 |
| `F7` | Bidirectional Stdio & `.jsonl` Byte-Offset Streamer | M2 | 6 | 6 | 5 | 3 | 20 |
| `F8` | `process_runs` Crash Self-Healing Reconciler | M2 | 6 | 6 | 1 | 1 | 14 |
| `F9` | Loopback HTTP Security (`Bearer` + `Host` + `Origin`) | M3 | 6 | 6 | 3 | 3 | 18 |
| `F10` | WebSocket Upgrade & Browser First-Frame Auth (`/ws`) | M3 | 6 | 6 | 4 | 5 | 21 |
| `F11` | Monotonic `seq_id` WS Bus & Gapless `after_seq` Replay | M3 | 6 | 6 | 12 | 7 | 31 |
| `F12` | Thin `agent-delegate` CLI Client | M3 | 6 | 6 | 2 | 3 | 17 |
| `F13` | Zero-Pollution Sandbox Mounter & Auth Symlinking | M4 | 6 | 6 | 7 | 6 | 25 |
| `F14` | `AgentDriver` Core, Trust Guard & Permission Broker | M4 | 6 | 6 | 11 | 5 | 28 |
| `F15` | Scriptable `Fake CLI` Simulation Harness | M4 | 6 | 6 | 4 | 2 | 18 |
| `F16` | `claude-code` CLI Driver (`ClaudeCodeDriver`) | M5 | 6 | 6 | 15 | 10 | 37 |
| `F17` | `codex` CLI Driver (`CodexDriver`) | M5 | 6 | 6 | 10 | 6 | 28 |
| `F18` | `opencode` CLI Driver (`OpenCodeDriver`) | M5 | 6 | 6 | 6 | 4 | 22 |
| `F19` | `pi` CLI Driver (`PiDriver`) | M5 | 6 | 6 | 6 | 5 | 23 |
| `F20` | `Doctor` Scanner, Codex Quota & Daemon Driver API Wiring | M5 | 6 | 6 | 13 | 10 | 35 |
| **Grand Total (Unique Tests)** | **All 20 Features (`F1`–`F20`)** | **M1–M5** | **120** | **120** | **24** | **12** | **276** |

*(Note: Tier 3 & Tier 4 tests tag multiple features per cross-feature/E2E scenario; total unique tests are `T1=120, T2=120, T3=24, T4=12 -> 276`.)*

### 2.2 Complete Disjoint Tier File Inventory (`18` Files)

| Tier | File | Unique Tests |
|---|---|---:|
| Tier 1 | [`tests/e2e/tier1/t1-f01-f03-foundation-shared.test.mjs`](file:///home/antigravity/wanglongan587/agent-delegate/tests/e2e/tier1/t1-f01-f03-foundation-shared.test.mjs) | 18 |
| Tier 1 | [`tests/e2e/tier1/t1-f04-f06-state-db-supervisor.test.mjs`](file:///home/antigravity/wanglongan587/agent-delegate/tests/e2e/tier1/t1-f04-f06-state-db-supervisor.test.mjs) | 18 |
| Tier 1 | [`tests/e2e/tier1/t1-f07-f08-streamer-reconciler.test.mjs`](file:///home/antigravity/wanglongan587/agent-delegate/tests/e2e/tier1/t1-f07-f08-streamer-reconciler.test.mjs) | 12 |
| Tier 1 | [`tests/e2e/tier1/t1-f09-f12-security-bus-cli.test.mjs`](file:///home/antigravity/wanglongan587/agent-delegate/tests/e2e/tier1/t1-f09-f12-security-bus-cli.test.mjs) | 24 |
| Tier 1 | [`tests/e2e/tier1/t1-f13-f15-sandbox-core-fakecli.test.mjs`](file:///home/antigravity/wanglongan587/agent-delegate/tests/e2e/tier1/t1-f13-f15-sandbox-core-fakecli.test.mjs) | 18 |
| Tier 1 | [`tests/e2e/tier1/t1-f16-f17-claude-codex.test.mjs`](file:///home/antigravity/wanglongan587/agent-delegate/tests/e2e/tier1/t1-f16-f17-claude-codex.test.mjs) | 12 |
| Tier 1 | [`tests/e2e/tier1/t1-f18-f20-opencode-pi-doctor.test.mjs`](file:///home/antigravity/wanglongan587/agent-delegate/tests/e2e/tier1/t1-f18-f20-opencode-pi-doctor.test.mjs) | 18 |
| Tier 2 | [`tests/e2e/tier2/t2-f01-f03-foundation-shared.test.mjs`](file:///home/antigravity/wanglongan587/agent-delegate/tests/e2e/tier2/t2-f01-f03-foundation-shared.test.mjs) | 18 |
| Tier 2 | [`tests/e2e/tier2/t2-f04-f06-state-db-supervisor.test.mjs`](file:///home/antigravity/wanglongan587/agent-delegate/tests/e2e/tier2/t2-f04-f06-state-db-supervisor.test.mjs) | 18 |
| Tier 2 | [`tests/e2e/tier2/t2-f07-f08-streamer-reconciler.test.mjs`](file:///home/antigravity/wanglongan587/agent-delegate/tests/e2e/tier2/t2-f07-f08-streamer-reconciler.test.mjs) | 12 |
| Tier 2 | [`tests/e2e/tier2/t2-f09-f12-security-bus-cli.test.mjs`](file:///home/antigravity/wanglongan587/agent-delegate/tests/e2e/tier2/t2-f09-f12-security-bus-cli.test.mjs) | 24 |
| Tier 2 | [`tests/e2e/tier2/t2-f13-f15-sandbox-core-fakecli.test.mjs`](file:///home/antigravity/wanglongan587/agent-delegate/tests/e2e/tier2/t2-f13-f15-sandbox-core-fakecli.test.mjs) | 18 |
| Tier 2 | [`tests/e2e/tier2/t2-f16-f17-claude-codex.test.mjs`](file:///home/antigravity/wanglongan587/agent-delegate/tests/e2e/tier2/t2-f16-f17-claude-codex.test.mjs) | 12 |
| Tier 2 | [`tests/e2e/tier2/t2-f18-f20-opencode-pi-doctor.test.mjs`](file:///home/antigravity/wanglongan587/agent-delegate/tests/e2e/tier2/t2-f18-f20-opencode-pi-doctor.test.mjs) | 18 |
| Tier 3 | [`tests/e2e/tier3/t3-01-concurrency-sandbox-permissions.test.mjs`](file:///home/antigravity/wanglongan587/agent-delegate/tests/e2e/tier3/t3-01-concurrency-sandbox-permissions.test.mjs) | 12 |
| Tier 3 | [`tests/e2e/tier3/t3-02-recovery-replay-supervisor-cli.test.mjs`](file:///home/antigravity/wanglongan587/agent-delegate/tests/e2e/tier3/t3-02-recovery-replay-supervisor-cli.test.mjs) | 12 |
| Tier 4 | [`tests/e2e/tier4/t4-01-workbench-vertical-scenarios.test.mjs`](file:///home/antigravity/wanglongan587/agent-delegate/tests/e2e/tier4/t4-01-workbench-vertical-scenarios.test.mjs) | 6 |
| Tier 4 | [`tests/e2e/tier4/t4-02-resilience-and-lifecycle-scenarios.test.mjs`](file:///home/antigravity/wanglongan587/agent-delegate/tests/e2e/tier4/t4-02-resilience-and-lifecycle-scenarios.test.mjs) | 6 |

---

## 3. Prerequisites, Environment Variables & Opaque-Box Invariants

### 3.1 Build Artifacts Required Before Full M6 Run (`pnpm -r build`)
- `packages/shared/dist/index.js` — compiled `@agent-delegate/shared` Zod contracts (`F3` live smoke already passes `12/12`: `T1=6/6`, `T2=6/6`)
- `packages/daemon/bin/agent-delegate.js` — thin CLI binary shim (zero `node:sqlite` import so `F12` thin-CLI calls produce zero `ExperimentalWarning` stderr noise)
- `packages/daemon/scripts/subreaper-wrapper.py` — Linux `PR_SET_CHILD_SUBREAPER` helper (`F6`)
- `packages/daemon/test-harness/fake-{claude,codex,opencode,pi}` — pure-Node deterministic Fake CLI executables (`F15`–`F20`)

### 3.2 Environment & Fake CLI Override Contracts
Every E2E test isolates state and ports automatically via `tests/e2e/harness/`:
- `AGENT_DELEGATE_STATE_DIR`: per-suite/per-test ephemeral `mkdtemp` directory under `/tmp/ad-e2e-*` (reaped & deleted on teardown)
- `AGENT_DELEGATE_HOST=127.0.0.1`, `AGENT_DELEGATE_PORT=0`: ephemeral loopback port discovery via `<stateDir>/daemon.json` and `daemon serve` stdout JSON line
- `AGENT_DELEGATE_SUPERVISOR_BACKEND`: `'auto' | 'systemd' | 'subreaper' | 'process_group'`
- `AGENT_DELEGATE_CLAUDE_BIN`, `AGENT_DELEGATE_CODEX_BIN`, `AGENT_DELEGATE_OPENCODE_BIN`, `AGENT_DELEGATE_PI_BIN`: Fake CLI & tee-wrapper overrides for zero-quota deterministic adapter & `Doctor` testing
- `FAKE_CLI_SCENARIO`, `FAKE_CLI_SCENARIO_FILE`, and all `11` prompt markers (`[scenario:happy-chat]`, `[scenario:happy-tools]`, `[scenario:permission-hang]`, `[scenario:resume-memory]`, `[scenario:rate-limit]`, `[scenario:orphan-grandchild]`, `[scenario:exit0-error]`, `[scenario:opencode-no-step-finish]`, `[scenario:hang]`, `[scenario:malformed-jsonl]`, `[scenario:crash]`)

### 3.3 Opaque-Box & Anti-Cheating Invariants
- Zero internal `packages/daemon/src/*` imports anywhere in `tests/e2e/**`.
- Zero references to `tests/e2e/self-check/` or `entrypointBin`/`cliBin` overrides in `run-e2e.mjs` or `tier{1,2,3,4}/**`.
- Raw `node:http` & raw RFC6455 WS clients preserve verbatim `Host`, `Origin`, and `Authorization` wire headers (including `401` vs `403` pre-upgrade HTTP status codes and post-upgrade `1008` policy close codes) with 100% HTTP/WS auth option parity.
- `daemon.stop()` snapshots and reaps all surviving `preStopDescendants` (including detached `setsid` `stdio: 'ignore'` `SIGTERM`-ignoring multi-level trees), while `daemon.kill9()` signals strictly the daemon PID to preserve live orphans for `F8` crash-recovery reconciliation tests.
- Standard MCP `CallToolResult` (`content[].text`, `structuredContent`, and direct `behavior`) is verified via `hasMcpToolBehavior` without double-escaped `JSON.stringify` regex false negatives or embedded-string false positives.

---

## 4. Verified Round 5 5-Agent Gate Evidence (Unanimous 5/5 PASS)

| Role | Agent | Verdict | Key Verified Evidence | Handoff Path |
|---|---|---|---|---|
| **Forensic Auditor** *(Evaluated FIRST, Binary Veto)* | `e2e_r5_auditor_1` (`INTERMEDIATE TRACK AUDIT`) | **`CLEAN`** | Independent enumeration (`34` `.mjs`, `18` tier files, `276` unique tests, `0` skip/todo/only, exact `6` T1 & `6` T2 per `F1`–`F20`); ADR 0001 pure Node.js v22 ESM (`13` built-ins, `0` external/native); `8/8` read-only specs byte-identical; `v1.0.0` tag intact; `.agents/teamwork/` metadata-only (`0` non-`.md`); `TEST_READY.md` absent pre-gate; `self-check.mjs` `EXIT=0` (`24 PIDs reaped, 0 leaked /tmp dirs`); live `F3` `12/12`. | [`.agents/teamwork/e2e_r5_auditor_1/handoff.md`](file:///home/antigravity/wanglongan587/agent-delegate/.agents/teamwork/e2e_r5_auditor_1/handoff.md) |
| **Primary Reviewer** | `e2e_r5_reviewer_1` | **`APPROVE`** | `34/34` `node --check`; `self-check.mjs` `EXIT=0` (`24 PIDs reaped`); `run-e2e.mjs --tier 1\|2\|3\|4\|all --list` (`7/7/2/2/18`), `--tier invalid` (`EXIT=1`), `--filter "NON_EXISTENT_XYZ"` (`EXIT=1`), live `F3` `12/12`; line-by-line review of all 6 Round 5 modified files; `TEST_INFRA.md` 1:1 parity. | [`.agents/teamwork/e2e_r5_reviewer_1/handoff.md`](file:///home/antigravity/wanglongan587/agent-delegate/.agents/teamwork/e2e_r5_reviewer_1/handoff.md) |
| **Secondary Reviewer** | `e2e_r5_reviewer_2` | **`APPROVE`** | `37/37` `hasMcpToolBehavior` edge cases + verbatim `buildDoubleApproveClaudeStub` loopback SSE PASS; `0` other `JSON.stringify` regex bugs across `34` `.mjs` files; `24/24` `@agent-delegate/shared` schemaNames live-verified; `100%` `POST /api/driver-runs` & `11/11` `[scenario:...]` parity; zero cross-suite regressions across all `18` tier files (`276` tests). | [`.agents/teamwork/e2e_r5_reviewer_2/handoff.md`](file:///home/antigravity/wanglongan587/agent-delegate/.agents/teamwork/e2e_r5_reviewer_2/handoff.md) |
| **Harness Challenger** | `e2e_r5_challenger_1` | **`PASS`** | Isolated `/tmp/teamwork_probe.*` re-attacks: `R4-BUG-1` (`2C-1`/`2C-2` stdout+stderr+in-handler 2 MiB, lossless 320/160 KiB SHA-256, `40/40` startup race PASS); `R4-BUG-2` (`Probe 1B` `stdio: 'ignore'` `setsid`, `Probe 1A`, `kill9()` preservation, 3-level & 4-level trees PASS); `LOW` #1 (`15/15` raw TCP WS/HTTP wire parity); `self-check.mjs` `EXIT=0`; `0` leaks. | [`.agents/teamwork/e2e_r5_challenger_1/handoff.md`](file:///home/antigravity/wanglongan587/agent-delegate/.agents/teamwork/e2e_r5_challenger_1/handoff.md) |
| **Runner & MCP Challenger** | `e2e_r5_challenger_2` | **`PASS`** | Isolated `/tmp/teamwork_probe.*` re-attacks: `R4-NEW-BUG-1` (verbatim `buildDoubleApproveClaudeStub` standard MCP `content[].text`-only SSE + `3/3` negative wire rejections + `7/7` wire `F13-T2-05` + `22/22` unit matrix PASS); `LOW` #2 (`6/6` destructured skip/todo + `2/2` Gate (a)/(b) mirror rejections + runtime guard PASS); `self-check.mjs` 2x identical `24 PIDs reaped`; `run-e2e.mjs` zero-match/invalid-flags/live-F3/missing-binary guard PASS; `0` leaks. | [`.agents/teamwork/e2e_r5_challenger_2/handoff.md`](file:///home/antigravity/wanglongan587/agent-delegate/.agents/teamwork/e2e_r5_challenger_2/handoff.md) |
