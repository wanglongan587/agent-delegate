# Agent Delegate

**Agent Delegate** (v0.1 architecture / v2 workbench) is a **Local-First Multi-Agent Collaborative Workbench** that coordinates heterogeneous local coding and reasoning CLIs (`claude-code`, `codex`, `opencode`, and `pi`) inside isolated sandboxes, multi-perspective group rooms, and Planner-driven Git worktree execution plans.

> Legacy v1 Python CLI scripts have been retired and remain archived at Git tag `v1.0.0`.

## Architecture & Engineering Guardrails

Per [SPEC.md](./SPEC.md), [GLOSSARY.md](./GLOSSARY.md), and [ADR 0001](./docs/adr/0001-typescript-isomorphic-monorepo-with-builtin-sqlite.md):

- **Pure TypeScript `pnpm` Monorepo**:
  - `@agent-delegate/shared` (`packages/shared`): Isomorphic TypeScript + Zod domain, event, WebSocket cursor bus, driver capability, Doctor/Quota, REST DTO, and Planner MCP contracts (zero `node:*` or DOM runtime dependencies).
  - `@agent-delegate/daemon` (`packages/daemon`): Single-port loopback (`127.0.0.1:<port>`) HTTP + WebSocket + `/mcp` daemon, `node:sqlite` WAL storage engine, 3-tier process tree supervisor, zero-pollution external sandbox mounter, unified CLI drivers, and thin `agent-delegate` CLI client.
  - `@agent-delegate/web` (`packages/web`): Browser client workspace consuming `@agent-delegate/shared`.
- **Zero `node-gyp` & Zero Native Binary Addons**:
  - Requires **Node.js `>= 22.19.0`** (utilizing built-in `node:sqlite` in WAL mode and `node:test`) and **`pnpm` 12+**.
  - Strictly forbids C++ `node-gyp` addons (`better-sqlite3`, `node-pty`, `bufferutil`, `utf-8-validate`) and heavy platform-specific binary engines (`Prisma`), ensuring deterministic installation across Linux, macOS, and WSL2.

## Repository Layout

```text
agent-delegate/
├── SPEC.md                     # Product & v0.1 architecture specification
├── GLOSSARY.md                 # Ubiquitous domain language (17 core concepts)
├── docs/adr/                   # Architecture Decision Records (0001..0005)
├── pnpm-workspace.yaml         # Workspace packages & zero-build security policy
├── tsconfig.base.json          # Shared TypeScript (~5.9.3, ES2023, NodeNext) config
└── packages/
    ├── shared/                 # @agent-delegate/shared isomorphic Zod contracts
    ├── daemon/                 # @agent-delegate/daemon local daemon & CLI drivers
    └── web/                    # @agent-delegate/web browser workspace
```

## Development Commands

```bash
# Install workspace dependencies
pnpm install

# Build all packages in topological order (shared -> daemon, web)
pnpm -r build

# Typecheck all packages and test suites
pnpm -r typecheck

# Run unit and architectural compliance tests
pnpm -r test

# Clean compiled dist artifacts
pnpm -r clean
```
