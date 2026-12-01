# Agent Delegate

**Agent Delegate** (v0.1 architecture / v2 workbench) is a **Local-First Multi-Agent Collaborative Workbench** that coordinates heterogeneous local coding and reasoning CLIs (`claude-code`, `codex`, `opencode`, and `pi`) inside isolated sandboxes, multi-perspective group rooms, and Planner-driven Git worktree execution plans.

> Legacy v1 Python CLI scripts have been retired and remain archived at Git tag `v1.0.0`.

## Architecture & Engineering Guardrails

Per [SPEC.md](./SPEC.md), [GLOSSARY.md](./GLOSSARY.md), and [ADR 0001](./docs/adr/0001-typescript-isomorphic-monorepo-with-builtin-sqlite.md):

- **Pure TypeScript `pnpm` Monorepo**:
  - `@agent-delegate/shared` (`packages/shared`): Isomorphic TypeScript + Zod domain, event, WebSocket cursor bus, driver capability, Doctor/Quota, REST DTO, and Planner MCP contracts (zero `node:*` or DOM runtime dependencies).
  - `@agent-delegate/daemon` (`packages/daemon`): Single-port loopback (`127.0.0.1:<port>`) `node:http` + `DaemonRouter` + WebSocket + Streamable HTTP `/mcp` daemon, `node:sqlite` WAL storage engine, 3-tier process tree supervisor, zero-pollution external sandbox mounter, unified CLI drivers, and thin `agent-delegate` CLI client.
  - `@agent-delegate/web` (`packages/web`): Three-column collaborative workbench SPA built with `React 19` + `TypeScript` + `esbuild-wasm` + native CSS variables + custom `ui/*` components (zero Vite, zero Tailwind CSS), compiled to `packages/web/dist/client` and served on the daemon's single loopback port.
- **Zero `node-gyp` & Zero Native Binary Addons**:
  - Requires **Node.js `>= 22.19.0`** (utilizing built-in `node:sqlite` in WAL mode and `node:test`) and **`pnpm` 11+** (CI uses `pnpm` 11).
  - Strictly forbids C++ `node-gyp` addons (`better-sqlite3`, `node-pty`, `bufferutil`, `utf-8-validate`) and heavy platform-specific binary engines (`Prisma`).

## Platform Support (Linux, macOS, Windows / WSL2)

- **Supported Daemon Hosts**: **Linux**, **macOS**, and **Windows via WSL2** (Ubuntu/Linux).
- **Native Windows (`win32`) Limitation**: Running `daemon serve` or `daemon start` directly on native `win32` is **unsupported** and throws `SupervisorConfigError (UNSUPPORTED_PLATFORM)` during startup. The daemon requires POSIX process groups / Linux `prctl(PR_SET_CHILD_SUBREAPER)` / `systemd --user` for child-tree reaping, POSIX `0700`/`0600` permissions on the state directory and `daemon_token`, and POSIX symlinks for zero-pollution read-only auth and skill mounting.
- **WSL2 Setup Notes**:
  - Install **Node.js `>= 22.19.0`**, **`pnpm` 11+**, and **`git`** inside your WSL2 distro.
  - If `systemd --user` is disabled in WSL2, install **`python3`** so `ProcessSupervisor` automatically falls back to the built-in `subreaper` backend (`prctl(PR_SET_CHILD_SUBREAPER)` via `packages/daemon/scripts/subreaper-wrapper.py`), or set `AGENT_DELEGATE_SUPERVISOR_BACKEND=process_group`.
  - `agent-delegate doctor` detects WSL2 automatically (`host.isWsl = true`).
  - Access the daemon's loopback Web UI (`http://127.0.0.1:<port>/#token=<token>`) directly from your Windows host browser.

## Repository Layout

```text
agent-delegate/
├── SPEC.md                     # Product & v0.1 architecture specification
├── GLOSSARY.md                 # Ubiquitous domain language (17 core concepts)
├── docs/adr/                   # Architecture Decision Records (0001..0005)
├── pnpm-workspace.yaml         # Workspace packages & zero-build security policy
├── tsconfig.base.json          # Shared TypeScript (~5.9.3, ES2023, NodeNext) config
├── tests/e2e-wave2/            # Isolated Wave 2 E2E suites & browser smoke harness
└── packages/
    ├── shared/                 # @agent-delegate/shared isomorphic Zod contracts
    ├── daemon/                 # @agent-delegate/daemon local daemon & CLI drivers
    └── web/                    # @agent-delegate/web browser workspace (esbuild-wasm SPA)
```

## CLI Usage (`agent-delegate`)

Run via `pnpm --filter @agent-delegate/daemon exec agent-delegate <command>` or `node packages/daemon/bin/agent-delegate.js <command>` (after `pnpm -r build`).

### Global Flags

- `--state-dir <path>`: Override the state root directory (defaults to `AGENT_DELEGATE_STATE_DIR` or `~/.local/state/agent-delegate-v2`).
- `--json`: Emit machine-readable JSON output.
- `-h`, `--help`: Show global, group, or command-specific help.
- `-v`, `--version`: Print the daemon/CLI version.

### Commands (All 11 Thin-CLI Commands)

| Command | Usage & Key Behavior |
| --- | --- |
| `daemon serve` | `daemon serve [--port <n>] [--host 127.0.0.1]` — Runs the foreground loopback HTTP + WS + `/mcp` + SPA daemon and prints a single-line JSON listening banner to stdout. |
| `daemon start` | `daemon start [--port <n>] [--host 127.0.0.1] [--json]` — Spawns a detached `daemon serve` process, logs stderr to `<stateDir>/logs/daemon-stderr.log`, and waits for `/api/health`. |
| `daemon status` | `daemon status [--json]` — Checks `daemon.json`, PID liveness, `daemon_token`, and `/api/health` PID identity. |
| `daemon stop` | `daemon stop [--json]` — Verifies PID identity via `/api/health`, requests `POST /api/daemon/shutdown` (with `SIGTERM` fallback), and cleans up `daemon.json`. |
| `health` | `health [--json]` — Queries `GET /api/health` with the Bearer token from `<stateDir>/daemon_token`. |
| `events watch` | `events watch [--after-seq <n>] [--replay-only] [--limit <n>] [--json]` — Connects to `/ws` with Bearer auth to replay and stream `EventEnvelope` frames (`--replay-only` defaults `--after-seq` to `0` and exits on `replay_complete`). |
| `doctor` | `doctor [--refresh] [--json]` — Queries `GET /api/doctor` (or `POST /api/doctor/scan` with `--refresh`); exits `0` whenever a report is produced even if `ok` is `false`. |
| `run` | `run --adapter <claude-code\|codex\|opencode\|pi> --prompt <text> [--cwd <dir>] [--session-id <id>] [--resume <nativeSessionId>] [--trust-mode <strict\|sandbox_smart\|full_trust>] [--read-only] [--no-workspace] [--allow-path <relPath>...] [--model <m>] [--wait\|-w] [--poll-ms <n>] [--json]` — Starts a driver run (`POST /api/driver-runs`). With `--wait`/`-w`, exits `0` (`completed`), `2` (`failed`), `3` (`aborted`/`stopped`), or `4` (`timed_out`). |
| `abort` | `abort <runId> [--json]` — Aborts an active driver run (`POST /api/driver-runs/:runId/abort`). |
| `approve` | `approve <requestId> --decision <allow_once\|allow_session\|deny> [--reason <text>] [--json]` — Resolves a pending `PermissionRequest` (`POST /api/permissions/:requestId/resolve`). |
| `ui` | `ui [--port <n>] [--host <addr>] [--json]` — Verifies the running daemon and prints the authenticated Web UI URL `http://<host>:<port>/#token=<token>`. |

### Web UI Authentication (`#token=` Flow)

- `agent-delegate ui` always emits the token in the URL **fragment** (`http://127.0.0.1:<port>/#token=<token>`), never as a query parameter (`?token=` is rejected on HTTP/WS endpoints).
- On load, the Web SPA reads `#token=...`, stores it in `sessionStorage` (`agent_delegate_daemon_token`), and immediately scrubs `#token=` from the browser address bar using `history.replaceState`.
- If you land on the `TokenGate` screen in an existing tab, pasting `#token=<token>` into the URL bar triggers the `hashchange` listener to re-authenticate automatically.

## Environment Variables

- `AGENT_DELEGATE_STATE_DIR`: Override state root directory (default: `~/.local/state/agent-delegate-v2`).
- `AGENT_DELEGATE_HOST` / `AGENT_DELEGATE_PORT`: Loopback bind host (`127.0.0.1`, `::1`, or `localhost` only) and port (`0` for ephemeral).
- `AGENT_DELEGATE_SUPERVISOR_BACKEND`: Force supervisor backend (`auto` | `systemd` | `subreaper` | `process_group`).
- `AGENT_DELEGATE_START_TIMEOUT_MS`: Startup wait timeout for `daemon start` (`100..120000`, default `20000`).
- `AGENT_DELEGATE_WEB_DIST_DIR`: Override the built SPA static directory (`packages/web/dist/client`).
- `AGENT_DELEGATE_CLAUDE_BIN`, `AGENT_DELEGATE_CODEX_BIN`, `AGENT_DELEGATE_OPENCODE_BIN`, `AGENT_DELEGATE_PI_BIN`: Override resolved CLI binary paths.
- `AGENT_DELEGATE_L2_ENDPOINT_URL`, `AGENT_DELEGATE_L2_API_KEY`, `AGENT_DELEGATE_L2_MODEL`, `AGENT_DELEGATE_L2_TIMEOUT_MS`: Optional Group Room L2 lightweight LLM router settings (`ENDPOINT_URL` and `MODEL` must be set together; `API_KEY` is scrubbed from child drivers and logs).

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

# Run Wave 2 end-to-end suites (inside Linux / macOS / WSL2)
node --disable-warning=ExperimentalWarning tests/e2e-wave2/run-e2e-wave2.mjs

# List or filter Wave 2 E2E suites
node --disable-warning=ExperimentalWarning tests/e2e-wave2/run-e2e-wave2.mjs --list
node --disable-warning=ExperimentalWarning tests/e2e-wave2/run-e2e-wave2.mjs --filter "create-pr"

# Clean compiled dist artifacts
pnpm -r clean
```
