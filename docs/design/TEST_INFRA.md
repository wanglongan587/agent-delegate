# E2E Testing Infrastructure (`TEST_INFRA.md`)

## 1. Purpose & Design Principles

This document specifies the **Opaque-Box Requirement-Driven End-to-End (E2E) Test Infrastructure** for `agent-delegate` Wave 1 (`M1 + M2`: Foundation & Unified Driver Layer, Features `F1`–`F20` in [PROJECT.md](file:///home/antigravity/wanglongan587/agent-delegate/PROJECT.md)).

### Core Invariants
1. **Zero External Dependencies (ADR 0001 Strict Compliance)**:
   - Implemented in `/home/antigravity/wanglongan587/agent-delegate/tests/e2e/**` as pure Node.js 22 ESM (`.mjs`) using **ONLY Node.js v22.23.5 built-in modules**: `node:test`, `node:assert/strict`, `node:child_process`, `node:fs`, `node:os`, `node:path`, `node:http`, `node:net`, `node:crypto`, `node:sqlite`, `node:module`, `node:url`, `node:util`.
   - Zero npm packages added; never modifies `package.json`, `pnpm-workspace.yaml`, `pnpm-lock.yaml`, or `packages/**`.
2. **Strict Opaque-Box Surface (`PROJECT.md § Interface Contracts § 4`)**:
   - Never imports internal `packages/daemon/src/*` implementation modules.
   - Exercises the system strictly through external user/caller surfaces:
     - Thin CLI binary: `node packages/daemon/bin/agent-delegate.js` (invoked **without** `--disable-warning=ExperimentalWarning` in `F12` thin-CLI tests to prove zero `node:sqlite` stderr warning leakage)
     - HTTP REST & MCP endpoints (`http://127.0.0.1:<port>/api/*` and `/mcp`) over raw `node:http` (`http.request`) so custom `Host`, `Origin`, and `Authorization` headers are transmitted verbatim on the wire without `fetch`/`undici` header stripping
     - WebSocket endpoint (`ws://127.0.0.1:<port>/ws`) over a zero-dependency RFC6455 client built on `node:http` (`Connection: Upgrade`) + `node:crypto` so pre-upgrade HTTP `401`/`403` status codes, arbitrary `Host`/`Origin` headers, and post-upgrade RFC6455 `1008` close codes + JSON text frames are captured deterministically
     - Filesystem, octal mode (`0700`/`0600`), raw `.jsonl` byte-offset (`fs.readSync`), `/proc` process tree, and `node:sqlite` (`DatabaseSync`) black-box state inspections inside isolated `<stateDir>`
     - Deterministic simulation CLIs: `packages/daemon/test-harness/fake-{claude,codex,opencode,pi}` via `AGENT_DELEGATE_*_BIN`, `[scenario:...]`, and `FAKE_CLI_SCENARIO[_FILE]`
     - Child `node --input-type=module` subprocesses dynamically probing `packages/shared/dist/index.js` for `F3` runtime Zod schema verification (zero static imports in `tests/e2e/**`)
3. **Complete Per-Suite / Per-Test Isolation & Leak-Free Teardown**:
   - Every daemon instance runs in its own `fs.mkdtempSync(path.join(os.tmpdir(), 'ad-e2e-...'))` `AGENT_DELEGATE_STATE_DIR`, isolated `HOME` directory, isolated temporary Git repository (`git init`), and ephemeral port `0` (`AGENT_DELEGATE_PORT=0`).
   - `ResourceTracker` tracks all spawned PIDs/PGIDs, open sockets, SQLite handles, and temporary directories, escalating `SIGTERM` -> `/proc` descendant sweep -> `SIGKILL` -> `fs.rmSync(..., { recursive: true, force: true })` on teardown and abnormal exit.

---

## 2. Directory Layout (`tests/e2e/`)

```text
tests/e2e/
├── run-e2e.mjs                         # Canonical E2E runner (--tier 1|2|3|4|all, default all; zero mocks)
├── self-check.mjs                      # 4-gate harness & coverage self-verifier (runs pre- & post-build)
├── harness/                            # Reusable pure Node 22 built-in E2E client & inspection library
│   ├── index.mjs                       # Public barrel export for tier1..tier4 suites
│   ├── paths.mjs                       # Canonical workspace paths (CLI, subreaper, fake-*, shared dist)
│   ├── resource-tracker.mjs            # Process tree reaper (SIGTERM -> /proc sweep -> SIGKILL) + temp cleanup
│   ├── temp-env.mjs                    # Isolated stateDir, fakeHome auth seeder, temp Git repo builder
│   ├── daemon-fixture.mjs              # createSuiteDaemon() & withFreshDaemon() over ephemeral port 0
│   ├── cli-runner.mjs                  # Thin CLI runner with timeout, env overrides & clean-stderr assertions
│   ├── http-client.mjs                 # Raw node:http client preserving Host/Origin/Authorization + SSE
│   ├── ws-client.mjs                   # Raw RFC6455 client over node:http (401/403 status + 1008 close + JSON)
│   ├── sqlite-inspector.mjs            # Black-box node:sqlite WAL/FK/schema/events_log/process_runs inspector
│   ├── proc-inspector.mjs              # Linux /proc boot_id, starttime ticks (fields[19]), zombie-free check
│   ├── assertions.mjs                  # Domain assertions (0700/0600 modes, RawLogPointer slice, git clean)
│   └── driver-helpers.mjs              # Shared opaque-box driver polling, MCP JSON-RPC/SSE, sandbox & tee helpers
├── self-check/                         # Private to self-check.mjs (statically banned from run-e2e.mjs & tier1..4!)
│   ├── collect-tests-preload.mjs       # node:module registerHooks test & assertion collector
│   └── reference-loopback-fixture.mjs  # Mini loopback HTTP + RFC6455 WS + SQLite + process fixture for Gate (d)
├── tier1/                              # Tier 1: Feature Happy-Path Coverage (>=5 per F1-F20, >=100 total)
│   ├── t1-f01-f03-foundation-shared.test.mjs
│   ├── t1-f04-f06-state-db-supervisor.test.mjs
│   ├── t1-f07-f08-streamer-reconciler.test.mjs
│   ├── t1-f09-f12-security-bus-cli.test.mjs
│   ├── t1-f13-f15-sandbox-core-fakecli.test.mjs
│   ├── t1-f16-f17-claude-codex.test.mjs
│   └── t1-f18-f20-opencode-pi-doctor.test.mjs
├── tier2/                              # Tier 2: Boundary, Negative, Security & Corner Cases (>=5 per F1-F20, >=100 total)
│   ├── t2-f01-f03-foundation-shared.test.mjs
│   ├── t2-f04-f06-state-db-supervisor.test.mjs
│   ├── t2-f07-f08-streamer-reconciler.test.mjs
│   ├── t2-f09-f12-security-bus-cli.test.mjs
│   ├── t2-f13-f15-sandbox-core-fakecli.test.mjs
│   ├── t2-f16-f17-claude-codex.test.mjs
│   └── t2-f18-f20-opencode-pi-doctor.test.mjs
├── tier3/                              # Tier 3: Cross-Feature Combinations (>=20 pairwise/multi-feature tests)
│   ├── t3-01-concurrency-sandbox-permissions.test.mjs
│   └── t3-02-recovery-replay-supervisor-cli.test.mjs
└── tier4/                              # Tier 4: Real-World Application Scenarios (>=10 E2E workbench scenarios)
    ├── t4-01-workbench-vertical-scenarios.test.mjs
    └── t4-02-resilience-and-lifecycle-scenarios.test.mjs
```

---

## 3. Runner CLI & Harness Self-Check Contracts

### 3.1 Production E2E Runner (`tests/e2e/run-e2e.mjs`)
```bash
node --disable-warning=ExperimentalWarning tests/e2e/run-e2e.mjs              # Runs Tiers 1 -> 2 -> 3 -> 4 (default --tier all)
node --disable-warning=ExperimentalWarning tests/e2e/run-e2e.mjs --tier 1     # Runs Tier 1 only
node --disable-warning=ExperimentalWarning tests/e2e/run-e2e.mjs --tier 2     # Runs Tier 2 only
node --disable-warning=ExperimentalWarning tests/e2e/run-e2e.mjs --tier 3     # Runs Tier 3 only
node --disable-warning=ExperimentalWarning tests/e2e/run-e2e.mjs --tier 4     # Runs Tier 4 only
node --disable-warning=ExperimentalWarning tests/e2e/run-e2e.mjs --tier all   # Runs all 4 tiers sequentially
```
- Additional diagnostic flags: `--filter <regex>`, `--concurrency <n>` (default `4` to avoid `os.availableParallelism() === 2` serial bottleneck), `--list`.
- **Exit Semantics**: Exits `0` **if and only if** `> 0` test files & test cases matched and **100%** of selected tests passed with zero failed suites/hooks. Invalid `--tier` values or missing/broken implementation binaries exit non-zero (`1`).

### 3.2 Deterministic Harness & Coverage Self-Check (`tests/e2e/self-check.mjs`)
```bash
node --disable-warning=ExperimentalWarning tests/e2e/self-check.mjs
```
Validates four mandatory gates without modifying the repository or leaking `/tmp` files/processes:
1. **Gate (a) — Parse, Import Purity & Real Assertion Registration**:
   - `node --check` passes on every `.mjs` file in `tests/e2e/**`.
   - Static scan confirms zero external npm imports, zero `packages/daemon/src/*` internal imports, and zero `self-check/` references inside `run-e2e.mjs`, `harness/**`, or `tier{1,2,3,4}/**`.
   - Dynamic registration probe (`node:module` `registerHooks`) imports every `tier1..tier4` test file, verifying zero `skip`/`todo`/`only` tests and real assertion calls in every test body.
2. **Gate (b) — Programmatic 4-Tier & `F1`–`F20` Coverage Thresholds**:
   - Every test title carries structured tags (`[T1][F1]`, `[T2][F9]`, `[T3][F6][F8]`, `[T4][F13][F16]...`).
   - Enforces:
     - For EACH feature `F1` through `F20`: `Tier 1 >= 5` AND `Tier 2 >= 5`
     - `Tier 1 total >= 100`
     - `Tier 2 total >= 100`
     - `Tier 3 total >= 20`
     - `Tier 4 total >= 10`
     - `Grand total >= 230`
3. **Gate (c) — Runner `--tier` Filtering & Non-Zero Failure Exit Semantics**:
   - Verifies `--tier 1`, `--tier 2`, `--tier 3`, `--tier 4`, and `--tier all` select exact disjoint tier files, `--tier invalid` exits non-zero, zero-match `--filter` exits non-zero, a passing test run exits `0`, and a failing test run exits non-zero (`1`).
4. **Gate (d) — Live Loopback Self-Tests of Harness Client Helpers**:
   - Exercises `http-client.mjs`, `ws-client.mjs`, `daemon-fixture.mjs` / `cli-runner.mjs`, `sqlite-inspector.mjs`, `proc-inspector.mjs`, `temp-env.mjs`, `assertions.mjs`, and `resource-tracker.mjs` against `tests/e2e/self-check/reference-loopback-fixture.mjs` on `127.0.0.1:0`, proving custom `Host`/`Origin` `403` preservation, `401` vs `403` WS Upgrade distinction, WS `1008` first-frame policy close, `after_seq` cursor collection, multi-byte UTF-8 `RawLogPointer` slicing, process-tree `SIGKILL` reaping, and **zero leaked child processes or `/tmp/ad-e2e-*` directories**.

---

## 4. 4-Tier Feature Coverage Matrix (`F1`–`F20`)

| Feature | Summary | Milestone | Tier 1 Target (`>=5`) | Tier 2 Target (`>=5`) | Tier 3 & Tier 4 Coverage |
|---|---|---|---|---|---|
| `F1` | Pure `pnpm` 3-Package Monorepo & Legacy v1 Removal | M1 | 6 | 6 | T4 workspace integrity |
| `F2` | Zero `node-gyp` & Zero Native Engine Guardrail | M1 | 6 | 6 | T3/T4 pure-Node runtime |
| `F3` | `@agent-delegate/shared` Zod Contracts | M1 | 6 | 6 | T3/T4 wire DTO conformance |
| `F4` | Private State Root (`0700`) & `daemon_token` (`0600`) | M2 | 6 | 6 | T3/T4 restart & isolation |
| `F5` | `node:sqlite` WAL Engine & 14-Table Schema | M2 | 6 | 6 | T3/T4 concurrent persistence |
| `F6` | 3-Tier Process Tree Supervisor | M2 | 6 | 6 | T3/T4 `setsid` orphan reaping |
| `F7` | Bidirectional Stdio & `.jsonl` Byte-Offset Streamer | M2 | 6 | 6 | T3/T4 `RawLogPointer` trajectory |
| `F8` | `process_runs` Crash Self-Healing Reconciler | M2 | 6 | 6 | T3/T4 `SIGKILL` daemon recovery |
| `F9` | Loopback HTTP Security (`Bearer` + `Host` + `Origin`) | M3 | 6 | 6 | T3/T4 `/api/*` & `/mcp` perimeter |
| `F10` | WebSocket Upgrade & Browser First-Frame Auth (`/ws`) | M3 | 6 | 6 | T3/T4 browser & CLI WS auth |
| `F11` | Monotonic `seq_id` WS Bus & Gapless `after_seq` Replay | M3 | 6 | 6 | T3/T4 mid-burst cursor replay |
| `F12` | Thin `agent-delegate` CLI Client | M3 | 6 | 6 | T3/T4 CLI <-> Daemon workflows |
| `F13` | Zero-Pollution Sandbox Mounter & Auth Symlinking | M4 | 6 | 6 | T3/T4 `git status --porcelain == ""` |
| `F14` | `AgentDriver` Core, Trust Guard & Permission Broker | M4 | 6 | 6 | T3/T4 interactive approval & `allow_paths` |
| `F15` | Scriptable `Fake CLI` Simulation Harness | M4 | 6 | 6 | T3/T4 deterministic scenarios |
| `F16` | `claude-code` CLI Driver (`ClaudeCodeDriver`) | M5 | 6 | 6 | T3/T4 multi-adapter workbench |
| `F17` | `codex` CLI Driver (`CodexDriver`) | M5 | 6 | 6 | T3/T4 `app-server` + `exec` + approval |
| `F18` | `opencode` CLI Driver (`OpenCodeDriver`) | M5 | 6 | 6 | T3/T4 `serve` SSE + `run` fallback |
| `F19` | `pi` CLI Driver (`PiDriver`) | M5 | 6 | 6 | T3/T4 `--session` + `--tools` + diff guard |
| `F20` | `Doctor` Scanner, Codex Quota & Daemon Driver API Wiring | M5 | 6 | 6 | T3/T4 Doctor + Quota + Driver lifecycle |
| **Total** | **20 Features (`F1`–`F20`)** | **M1–M5** | **120 (`>=100`)** | **120 (`>=100`)** | **Tier 3: 24 (`>=20`), Tier 4: 12 (`>=10`) -> 276 (`>=230`)** |
