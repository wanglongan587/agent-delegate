# Agent Delegate

**Agent Delegate** (v0.1 architecture / v2 workbench) is a **Local-First Multi-Agent Collaborative Workbench** that coordinates heterogeneous local coding and reasoning CLIs (`claude-code`, `codex`, `opencode`, and `pi`) inside isolated sandboxes, multi-perspective group rooms, and Planner-driven Git worktree execution plans.

> Legacy v1 Python CLI scripts have been retired and remain archived at Git tag `v1.0.0`.

## Architecture & Engineering Guardrails

Per [ARCHITECTURE.md](./ARCHITECTURE.md), [GLOSSARY.md](./GLOSSARY.md), [ADR 0001](./docs/adr/0001-typescript-isomorphic-monorepo-with-builtin-sqlite.md), and [ADR 0006](./docs/adr/0006-zero-native-workbench-and-runtime-refinements.md):

- **Pure TypeScript `pnpm` Monorepo**:
  - `@agent-delegate/contracts` (`packages/contracts`): Isomorphic TypeScript + Zod domain, event, WebSocket cursor bus, driver capability, Doctor/Quota, REST DTO, and Planner MCP contracts (zero `node:*` or DOM runtime dependencies).
  - `@agent-delegate/daemon` (`packages/daemon`): Single-port loopback (`127.0.0.1:<port>`) `node:http` + `DaemonRouter` + WebSocket + Streamable HTTP `/mcp` (plus `<100`-line zero-dependency `mcp-stdio-bridge.mjs`) daemon, `node:sqlite` WAL storage engine, 3-tier process tree supervisor, `SessionProcessPool` persistent driver pools, zero-pollution external sandbox mounter, unified CLI drivers, and thin `agent-delegate` CLI client.
  - `@agent-delegate/web` (`packages/web`): Three-column collaborative workbench SPA built with `React 19` + `TypeScript` + `esbuild-wasm` + modular Design Tokens (`tokens.css` / `components.css` / `workbench.css`) + custom accessible `ui/*` components (zero Vite, zero Tailwind CSS), compiled to `packages/web/dist/client` and served on the daemon's single loopback port.
- **Zero `node-gyp` & Zero Native Binary Addons**:
  - Requires **Node.js `>= 22.19.0`** (utilizing built-in `node:sqlite` in WAL mode and `node:test`) and **`pnpm` 11+** (CI uses `pnpm` 11).
  - Strictly forbids C++ `node-gyp` addons (`better-sqlite3`, `node-pty`, `bufferutil`, `utf-8-validate`) and heavy platform-specific binary engines (`Prisma`), enforced by `pnpm-workspace.yaml` (`onlyBuiltDependencies: []`) and CI guardrails.

## Quick Start (Out-of-the-Box Local Setup)

1. **Prerequisites**:
   - **Node.js `>= 22.19.0`**, **`pnpm` 11+**, and **`git`**.
   - At least one local coding CLI installed and authenticated:
     - `claude` (`npm i -g @anthropic-ai/claude-code` -> `claude login`)
     - `codex` (`npm i -g @openai/codex` -> `codex login`)
     - `opencode` (`curl -fsSL https://opencode.ai/install | bash` -> `opencode auth login`)
     - `pi` (`npm i -g @earendil-works/pi-coding-agent` -> `pi /login`; 1.9.1+ supports RPC approval and built-in MCP `builtin:mcp` for Planner roles; legacy 0.x is executor-only)

2. **Install & Build**:

   ```bash
   pnpm install
   pnpm -r build
   ```

3. **Start the Daemon & Open the Workbench**:

   ```bash
   # Start the background loopback daemon (runs Doctor + auto-initializes preset roster/skills)
   node packages/daemon/bin/agent-delegate.js daemon start

   # Verify local CLI readiness (version, auth status, discovered models, ready/total count)
   node packages/daemon/bin/agent-delegate.js doctor

   # Open the authenticated Web UI in your browser (prints http://127.0.0.1:<port>/#token=...)
   node packages/daemon/bin/agent-delegate.js ui
   ```

   _(You can also invoke the CLI via `pnpm --filter @agent-delegate/daemon exec agent-delegate <command>`.)_

4. **First-Run Flow in the Web UI**:
   - The SPA reads `#token=` from the URL fragment, stores it in `sessionStorage`, and immediately scrubs the hash from the address bar.
   - When no workspace exists yet, the built-in **Onboarding Guide** lets you run a one-click Doctor check, inspect auto-bound preset agents, and create either a **Git Repository Workspace** (for Planner DAG + two-tier Worktree delivery) or a **Free Discussion Workspace** (for read-only multi-agent Group Rooms).
   - Stop the daemon anytime with `node packages/daemon/bin/agent-delegate.js daemon stop`.

## Local Real-CLI Smoke Verification

Before relying on a new machine or after upgrading local CLI binaries, run the standalone zero-dependency smoke verification suite against your real installed CLIs (uses an isolated temporary `stateDir` and temporary Git repos; never pollutes `~/.local/state/agent-delegate-v2` or your working tree):

```bash
# Verify all 4 local CLIs (uninstalled or unauthenticated adapters are cleanly marked SKIP with hints)
node scripts/real-cli-smoke.mjs

# Test specific adapter(s) only
node scripts/real-cli-smoke.mjs --adapter claude-code --adapter codex

# Preserve temporary stateDir and raw CLI logs (agent.jsonl / stderr.log) for troubleshooting
node scripts/real-cli-smoke.mjs --keep-state

# Emit machine-readable JSON report
node scripts/real-cli-smoke.mjs --json

# Self-test the smoke suite itself against built-in fake-* stubs (used in CI/VM)
node scripts/real-cli-smoke.mjs --self-test
```

For each ready adapter, the suite validates 5 end-to-end loops:

1. **`doctor` probe**: binary version, authentication status, discovered model list, and `readyAdapterCount / totalAdapterCount`.
2. **Single-turn streaming & thinking**: `POST /api/driver-runs` streaming `text_delta`, `thinking_delta`, and `turn_completed` events via the event bus.
3. **2-turn persistent process pool**: two consecutive turns on the same `sessionId`, verifying OS PID reuse in SQLite `process_runs` (for `persistentProcess: true` adapters), rotated per-turn logs, and clean process exit on `disposeSession`.
4. **`sandbox_smart` permission gating**: suspending on an out-of-scope write/command, resolving via `/api/permissions/:requestId/resolve`, and completing cleanly (automatically reported as `SKIP (by capability)` for `pi`).
5. **Planner MCP & Git Worktree delivery**: running a full `propose_plan` -> `approve` -> Worktree execution -> `review_subtask` -> `submit_final_delivery` -> `/diff` -> `/merge` + Worktree GC cycle in an isolated temporary Git repository (reported as `SKIP (by capability)` for MCP-less adapters).

## Platform Support (Linux, macOS, Windows / WSL2)

- **Supported Daemon Hosts**: **Linux**, **macOS**, **Windows (`win32`)**, and **Windows via WSL2** (Ubuntu/Linux).
- **Native Windows (`win32`) Support**: Supported via the `process_group` supervisor backend using native Windows process-tree reaping (`taskkill /PID <pid> /T /F`), automatic `shell: false` unwrapping of npm `.cmd` CLI shims (`codex.cmd`, `opencode.cmd`, `pi.cmd`), and NTFS junctions/hardlinks for zero-pollution skill & auth mounting.
- **WSL2 Setup Notes**:
  - Install **Node.js `>= 22.19.0`**, **`pnpm` 11+**, and **`git`** inside your WSL2 distro.
  - If `systemd --user` is disabled in WSL2, install **`python3`** so `ProcessSupervisor` automatically falls back to the built-in `subreaper` backend (`prctl(PR_SET_CHILD_SUBREAPER)` via `packages/daemon/scripts/subreaper-wrapper.py`), or set `AGENT_DELEGATE_SUPERVISOR_BACKEND=process_group`.
  - `agent-delegate doctor` detects WSL2 automatically (`host.isWsl = true`).
  - `agent-delegate ui` opens the daemon's loopback Web UI (`http://127.0.0.1:<port>/#token=<token>`) directly in your Windows host browser via `cmd.exe /c start` (pass `--no-open` or set `AGENT_DELEGATE_NO_BROWSER=1` to print the URL only).

## Repository Layout

```text
agent-delegate/
├── AGENTS.md                   # Global coding-agent navigation map & hard guardrails
├── ARCHITECTURE.md             # Package topology, unidirectional layers & 10 fitness gates
├── GLOSSARY.md                 # Ubiquitous domain language & avoided legacy terms
├── docs/
│   ├── README.md               # Authoritative documentation index & 5 maintenance rules
│   ├── adr/                    # Architecture Decision Records (MADR)
│   ├── design/                 # Presence v6 design system, thread/surfaces specs & mobile security
│   └── development/            # Code change checklists, testing & desktop releasing guides
├── tooling/
│   ├── checks/                 # 10 pure-JS mechanical fitness gates, baselines & unit tests
│   └── prototype/              # Offline Presence v6 reference HTML/CSS/JS prototype
├── scripts/
│   ├── worktree.mjs            # Managed git worktree isolation CLI
│   ├── real-cli-smoke.mjs      # Standalone real-CLI end-to-end verification suite
│   ├── run-tests.mjs           # Isolated dist-test/ compiled Node test runner
│   └── verify-execution-resilience.mjs # Execution resilience gate runner
├── pnpm-workspace.yaml         # Workspace packages & zero-build security policy
├── tsconfig.base.json          # Shared TypeScript (~5.9.3, ES2023, NodeNext) config
├── tests/
│   └── e2e/                    # Unified journeys, platform-posix/windows, browser & harness suites
└── packages/
    ├── shared/                 # Isomorphic Zod contracts (evolving to @agent-delegate/contracts)
    ├── daemon/                 # @agent-delegate/daemon local daemon & CLI drivers
    ├── web/                    # @agent-delegate/web browser/desktop UI (esbuild-wasm SPA)
    └── desktop/                # @agent-delegate/desktop Tauri 2 native desktop shell
```

## CLI Usage (`agent-delegate`)

Run via `pnpm --filter @agent-delegate/daemon exec agent-delegate <command>` or `node packages/daemon/bin/agent-delegate.js <command>` (after `pnpm -r build`).

### Global Flags

- `--state-dir <path>`: Override the state root directory (defaults to `AGENT_DELEGATE_STATE_DIR` or `~/.local/state/agent-delegate-v2`).
- `--json`: Emit machine-readable JSON output.
- `-h`, `--help`: Show global, group, or command-specific help.
- `-v`, `--version`: Print the daemon/CLI version.

### Commands (All 11 Thin-CLI Commands)

| Command         | Usage & Key Behavior                                                                                                                                                                                                                                                                                                                                                                                                                                               |
| --------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| `daemon serve`  | `daemon serve [--port <n>] [--host 127.0.0.1]` — Runs the foreground loopback HTTP + WS + `/mcp` + SPA daemon and prints a single-line JSON listening banner to stdout.                                                                                                                                                                                                                                                                                            |
| `daemon start`  | `daemon start [--port <n>] [--host 127.0.0.1] [--json]` — Spawns a detached `daemon serve` process, logs stderr to `<stateDir>/logs/daemon-stderr.log`, and waits for `/api/health`.                                                                                                                                                                                                                                                                               |
| `daemon status` | `daemon status [--json]` — Checks `daemon.json`, PID liveness, `daemon_token`, and `/api/health` PID identity.                                                                                                                                                                                                                                                                                                                                                     |
| `daemon stop`   | `daemon stop [--json]` — Verifies PID identity via `/api/health`, requests `POST /api/daemon/shutdown` (with `SIGTERM` fallback), and cleans up `daemon.json`.                                                                                                                                                                                                                                                                                                     |
| `health`        | `health [--json]` — Queries `GET /api/health` with the Bearer token from `<stateDir>/daemon_token`.                                                                                                                                                                                                                                                                                                                                                                |
| `events watch`  | `events watch [--after-seq <n>] [--replay-only] [--limit <n>] [--json]` — Connects to `/ws` with Bearer auth to replay and stream `EventEnvelope` frames (`--replay-only` defaults `--after-seq` to `0` and exits on `replay_complete`).                                                                                                                                                                                                                           |
| `doctor`        | `doctor [--refresh] [--json]` — Queries `GET /api/doctor` (or `POST /api/doctor/scan` with `--refresh`); prints `readyAdapterCount / totalAdapterCount`, versions, auth status, and discovered models; exits `0` whenever a report is produced even if `ok` is `false`.                                                                                                                                                                                            |
| `run`           | `run --adapter <claude-code\|codex\|opencode\|pi> --prompt <text> [--cwd <dir>] [--session-id <id>] [--resume <nativeSessionId>] [--trust-mode <strict\|sandbox_smart\|full_trust>] [--read-only] [--no-workspace] [--allow-path <relPath>...] [--model <m>] [--wait\|-w] [--poll-ms <n>] [--json]` — Starts a driver run (`POST /api/driver-runs`). With `--wait`/`-w`, exits `0` (`completed`), `2` (`failed`), `3` (`aborted`/`stopped`), or `4` (`timed_out`). |
| `abort`         | `abort <runId> [--json]` — Aborts an active driver run (`POST /api/driver-runs/:runId/abort`).                                                                                                                                                                                                                                                                                                                                                                     |
| `approve`       | `approve <requestId> --decision <allow_once\|allow_session\|deny> [--reason <text>] [--json]` — Resolves a pending `PermissionRequest` (`POST /api/permissions/:requestId/resolve`).                                                                                                                                                                                                                                                                               |
| `ui`            | `ui [--port <n>] [--host <addr>] [--no-open] [--json]` — Verifies the running daemon, launches the system browser when interactive (unless `--no-open` / `--json` / `AGENT_DELEGATE_NO_BROWSER=1`), and prints the authenticated Web UI URL `http://<host>:<port>/#token=<token>`.                                                                                                                                                                                 |

### Web UI Authentication (`#token=` Flow)

- `agent-delegate ui` always emits the token in the URL **fragment** (`http://127.0.0.1:<port>/#token=<token>`), never as a query parameter (`?token=` is rejected on HTTP/WS endpoints).
- On load, the Web SPA reads `#token=...`, stores it in `sessionStorage` (`agent_delegate_daemon_token`), and immediately scrubs `#token=` from the browser address bar using `history.replaceState`.
- If you land on the `TokenGate` screen in an existing tab, pasting `#token=<token>` into the URL bar triggers the `hashchange` listener to re-authenticate automatically.

## Environment Variables

- **Daemon & UI Runtime**:
  - `AGENT_DELEGATE_STATE_DIR`: Override state root directory (default: `~/.local/state/agent-delegate-v2`).
  - `AGENT_DELEGATE_HOST` / `AGENT_DELEGATE_PORT`: Loopback bind host (`127.0.0.1`, `::1`, or `localhost` only) and port (`0` for ephemeral).
  - `AGENT_DELEGATE_SUPERVISOR_BACKEND`: Force supervisor backend (`auto` | `systemd` | `subreaper` | `process_group`).
  - `AGENT_DELEGATE_START_TIMEOUT_MS`: Startup wait timeout for `daemon start` (`100..120000`, default `20000`).
  - `AGENT_DELEGATE_WEB_DIST_DIR`: Override the built SPA static directory (`packages/web/dist/client`).
  - `AGENT_DELEGATE_NO_BROWSER`: Set `1` or `true` to disable automatic browser launch in `agent-delegate ui` (custom browser executable can also be set via `BROWSER`).
- **CLI Adapters & MCP Transport**:
  - `AGENT_DELEGATE_CLAUDE_BIN`, `AGENT_DELEGATE_CODEX_BIN`, `AGENT_DELEGATE_OPENCODE_BIN`, `AGENT_DELEGATE_PI_BIN`: Override resolved CLI binary paths.
  - `AGENT_DELEGATE_CODEX_MODE`: Override Codex transport mode (`app-server` default | `exec` fallback).
  - `AGENT_DELEGATE_OPENCODE_MODE`: Override OpenCode transport mode (`serve` default | `run` fallback).
  - `AGENT_DELEGATE_MCP_TRANSPORT`: Select daemon MCP transport injected into sandboxes (`streamable_http` default | `stdio` via built-in `<100`-line `mcp-stdio-bridge.mjs`).
- **Group Room L1 Warm Router & Requirement Extraction**:
  - `AGENT_DELEGATE_L1_MODEL`: Explicitly override the lightweight model used by the room-scoped warm L1 moderator router (and L1 requirement extractor). When unset, defaults to each adapter's fast model (`haiku` for `claude-code`, `gpt-5.1-codex-mini` for `codex`, or Doctor-discovered fast models).
  - `AGENT_DELEGATE_L1_TIMEOUT_MS`: Per-turn timeout for L1 warm routing (`1000..180000`, default `20000`).
  - `AGENT_DELEGATE_EXTRACTION_TIMEOUT_MS`: Timeout for requirement-card extraction (`1000..300000`).
- **Group Room L2 Optional Direct API Router**:
  - `AGENT_DELEGATE_L2_ENDPOINT_URL`, `AGENT_DELEGATE_L2_API_KEY`, `AGENT_DELEGATE_L2_MODEL`, `AGENT_DELEGATE_L2_TIMEOUT_MS`: Optional direct OpenAI-compatible HTTP router settings (`ENDPOINT_URL` and `MODEL` must be set together; `API_KEY` is scrubbed from child drivers and daemon logs).

## Development & Testing Commands

```bash
# Install workspace dependencies (pnpm 11+)
pnpm install

# Build all packages in topological order (shared -> daemon, web)
pnpm -r build

# Typecheck all packages and test suites
pnpm -r typecheck

# Run unit and architectural compliance tests
pnpm -r test

# Run standalone real-CLI smoke script in CI self-test mode (uses fake-* stubs)
node --disable-warning=ExperimentalWarning scripts/real-cli-smoke.mjs --self-test

# Run unified E2E suites (journeys + POSIX platform on Linux/macOS; --platform cross on Windows)
env -u XDG_RUNTIME_DIR -u DBUS_SESSION_BUS_ADDRESS node --disable-warning=ExperimentalWarning tests/e2e/run-e2e.mjs --platform auto --suite journeys

# Execution resilience gate: build, engine availability/failover unit tests, real browser recovery flow,
# and the legacy workbench browser smoke
pnpm test:resilience

# List or filter unified E2E journey suites
node --disable-warning=ExperimentalWarning tests/e2e/run-e2e.mjs --list --platform cross
node --disable-warning=ExperimentalWarning tests/e2e/run-e2e.mjs --filter "create-pr" --platform cross

# Run Chromium browser smoke against the built SPA
node --disable-warning=ExperimentalWarning tests/e2e/browser/browser-smoke.mjs

# Clean compiled dist artifacts
pnpm -r clean
```
