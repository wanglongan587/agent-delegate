# 底层回归目录

按模块执行，逐项回填。下列 143 份测试文件中识别到 1190 个具名 it/test 声明；参数化用例按声明列出，实际展开数及 skip 以运行器报告为准。标题保留原文以便精确搜索，行链接指向夹具布置、刺激和验收断言。

1. 在完整工作树副本先按主手册构建。若缺少编译后的测试，先运行该包的 pnpm test 完成测试编译。
2. 每节命令从仓库根手工执行。定位单项时，可在 --test 后加 --test-name-pattern 和用例名中唯一的一段文本。先对照输出确认匹配数量大于零。
3. 保存 TAP 用例名、退出码、实际断言值、用时、跳过原因。运行条件依赖套件夹具时使用主手册中的完整运行器。源码静态契约、fake CLI、浏览器和真实产品结果分列。

## packages/daemon/src/assets/agents-bridge.test.ts

[agents-bridge.test.ts](../../packages/daemon/src/assets/agents-bridge.test.ts) · `node --test packages/daemon/dist/assets/agents-bridge.test.js`

- [L31](../../packages/daemon/src/assets/agents-bridge.test.ts#L31) idempotently injects fenced @AGENTS.md bridge without duplicating
- [L54](../../packages/daemon/src/assets/agents-bridge.test.ts#L54) converts MemoryAssetBlock to Cursor .mdc and back cleanly
- [L78](../../packages/daemon/src/assets/agents-bridge.test.ts#L78) detects Codex >32 KiB, Claude >200 lines, and Cursor missing frontmatter guardrails

## packages/daemon/src/assets/asset-hub-service.test.ts

[asset-hub-service.test.ts](../../packages/daemon/src/assets/asset-hub-service.test.ts) · `node --test packages/daemon/dist/assets/asset-hub-service.test.js`

- [L99](../../packages/daemon/src/assets/asset-hub-service.test.ts#L99) syncs skills across all 6 CLIs with Claude-only frontmatter sanitization and NTFS junction/copy
- [L191](../../packages/daemon/src/assets/asset-hub-service.test.ts#L191) rejects escaping external symlink skill targets with SYMLINK_REJECTED
- [L217](../../packages/daemon/src/assets/asset-hub-service.test.ts#L217) triggers immediate non-clobbering sync when updateToolSyncSettings enables autoSyncSkills
- [L233](../../packages/daemon/src/assets/asset-hub-service.test.ts#L233) manages MCP servers, preserves AST comments on sync, detects drift, absorbs cleanly, and rolls back
- [L363](../../packages/daemon/src/assets/asset-hub-service.test.ts#L363) syncs memory blocks with Cursor .mdc conversion, @AGENTS.md bridge, and 3-way conflict resolution

## packages/daemon/src/assets/ast-patchers.test.ts

[ast-patchers.test.ts](../../packages/daemon/src/assets/ast-patchers.test.ts) · `node --test packages/daemon/dist/assets/ast-patchers.test.js`

- [L35](../../packages/daemon/src/assets/ast-patchers.test.ts#L35) allows legitimate --flag=value CLI arguments and ?k=v URL query strings
- [L61](../../packages/daemon/src/assets/ast-patchers.test.ts#L61) rejects literal secret tokens, control characters, and embedded URL credentials
- [L135](../../packages/daemon/src/assets/ast-patchers.test.ts#L135) preserves comments, trailing commas, unrelated keys, and unmanaged mcp entries in opencode.jsonc
- [L212](../../packages/daemon/src/assets/ast-patchers.test.ts#L212) patches mcpServers with ${ENV_VAR} syntax for claude-code / cursor / pi / antigravity
- [L245](../../packages/daemon/src/assets/ast-patchers.test.ts#L245) rejects invalid existing JSONC syntax rather than clobbering config
- [L253](../../packages/daemon/src/assets/ast-patchers.test.ts#L253) extractJsoncMcpServers masks plaintext secrets instead of returning raw tokens
- [L285](../../packages/daemon/src/assets/ast-patchers.test.ts#L285) preserves comments, unrelated sections, and unmanaged servers in Codex config.toml
- [L342](../../packages/daemon/src/assets/ast-patchers.test.ts#L342) rejects invalid TOML syntax

## packages/daemon/src/assets/backup-manager.test.ts

[backup-manager.test.ts](../../packages/daemon/src/assets/backup-manager.test.ts) · `node --test packages/daemon/dist/assets/backup-manager.test.js`

- [L30](../../packages/daemon/src/assets/backup-manager.test.ts#L30) backs up and atomically rolls back single_file targets (existing and non-existing)
- [L74](../../packages/daemon/src/assets/backup-manager.test.ts#L74) backs up and atomically rolls back directory_tree skill targets with nested assets
- [L117](../../packages/daemon/src/assets/backup-manager.test.ts#L117) enforces the 30 rolling backup cap and prunes oldest entries
- [L152](../../packages/daemon/src/assets/backup-manager.test.ts#L152) refuses rollback when backup payload checksum is tampered without mutating target
- [L177](../../packages/daemon/src/assets/backup-manager.test.ts#L177) rejects unexpected symlinks on rollback while allowing removal of Delegate-managed skill junctions

## packages/daemon/src/bus/bus.test.ts

[bus.test.ts](../../packages/daemon/src/bus/bus.test.ts) · `node --test packages/daemon/dist/bus/bus.test.js`

- [L67](../../packages/daemon/src/bus/bus.test.ts#L67) sanitizeEventPayload strips undefined keys iteratively, protects __proto__, handles deep/DAG graphs, and rejects all non-JSON types
- [L192](../../packages/daemon/src/bus/bus.test.ts#L192) persists monotonic events, publishes all 11 CanonicalAgentEvent variants, and enforces REST bounds
- [L275](../../packages/daemon/src/bus/bus.test.ts#L275) handles connection modes: live-only (no afterSeq), empty log afterSeq=0, and future/MAX_SAFE_INTEGER afterSeq
- [L346](../../packages/daemon/src/bus/bus.test.ts#L346) replays multi-page history with concurrent live publishes and exact page boundary with ZERO gaps and ZERO duplicates
- [L415](../../packages/daemon/src/bus/bus.test.ts#L415) satisfies the complete replay_truncated truth table including single-row and full-table prune
- [L520](../../packages/daemon/src/bus/bus.test.ts#L520) cancels superseded replay epoch on mid-replay subscribe, answers ping/pong, and rejects invalid post-auth frames cleanly
- [L599](../../packages/daemon/src/bus/bus.test.ts#L599) evicts slow consumers on bufferedAmount and pendingLiveQueue overflow without disrupting healthy subscribers + real ws test
- [L771](../../packages/daemon/src/bus/bus.test.ts#L771) handles mid-replay store.close() and concurrent idempotent bus.close() with zero unhandled rejections
- [L829](../../packages/daemon/src/bus/bus.test.ts#L829) delivers events published synchronously during replay_complete without gaps, prevents LIVE lastDeliveredSeqId regression, and clears closed terminate timers on bus.close()

## packages/daemon/src/cli/cli-ui.test.ts

[cli-ui.test.ts](../../packages/daemon/src/cli/cli-ui.test.ts) · `node --test packages/daemon/dist/cli/cli-ui.test.js`

- [L65](../../packages/daemon/src/cli/cli-ui.test.ts#L65) verifies commands/ui.js and commands/m5.js remain 100% free of node:sqlite imports
- [L95](../../packages/daemon/src/cli/cli-ui.test.ts#L95) prints #token= fragment URL (never ?token=) for running daemon and supports --json and bin execution
- [L176](../../packages/daemon/src/cli/cli-ui.test.ts#L176) returns clear non-zero exit when daemon is stopped or unreachable, and rejects invalid --port
- [L206](../../packages/daemon/src/cli/cli-ui.test.ts#L206) resolves cross-platform browser launch commands safely and respects --no-open / --json

## packages/daemon/src/cli/cli.test.ts

[cli.test.ts](../../packages/daemon/src/cli/cli.test.ts) · `node --test packages/daemon/dist/cli/cli.test.js`

- [L100](../../packages/daemon/src/cli/cli.test.ts#L100) verifies bin/agent-delegate.js permissions, zero static node:sqlite imports, and exact 0-byte stderr without --disable-warning
- [L167](../../packages/daemon/src/cli/cli.test.ts#L167) enforces strict argument parsing, global flag positioning, and M5 command registry extensibility
- [L316](../../packages/daemon/src/cli/cli.test.ts#L316) runs daemon serve with startup crash reconciliation, single-line listening banner, and clean SIGTERM teardown
- [L468](../../packages/daemon/src/cli/cli.test.ts#L468) executes full subprocess daemon start -> health -> status -> stop lifecycle with 0 stderr bytes and CWD independence
- [L552](../../packages/daemon/src/cli/cli.test.ts#L552) propagates EADDRINUSE and disallowed --host 0.0.0.0 failures promptly on daemon start
- [L597](../../packages/daemon/src/cli/cli.test.ts#L597) handles stale daemon.json and recycled PIDs with ZERO OS signals to live bystander processes
- [L674](../../packages/daemon/src/cli/cli.test.ts#L674) rejects missing or symlinked daemon.json / daemon_token safely without following or unlinking symlinks
- [L704](../../packages/daemon/src/cli/cli.test.ts#L704) exercises events watch: empty --replay-only, populated replay, --limit exact cutoff, live tail, replay_truncated, SIGINT, and auth error hygiene
- [L864](../../packages/daemon/src/cli/cli.test.ts#L864) reaps active managed child processes cleanly on idempotent double-shutdown before closing SQLite
- [L908](../../packages/daemon/src/cli/cli.test.ts#L908) handles piped EPIPE cleanly across 15 replay-only and 15 limit trials with exit 0 and exact 0 stderr bytes, plus zero listener leak on reused streams
- [L1017](../../packages/daemon/src/cli/cli.test.ts#L1017) invokes configureServer strictly before server.start() and rolls back cleanly on configureServer or banner write failure

## packages/daemon/src/cli/m5-commands.test.ts

[m5-commands.test.ts](../../packages/daemon/src/cli/m5-commands.test.ts) · `node --test packages/daemon/dist/cli/m5-commands.test.js`

- [L65](../../packages/daemon/src/cli/m5-commands.test.ts#L65) doctor --json returns the DoctorReport (exit 0) and --refresh rescans; human mode prints a summary
- [L99](../../packages/daemon/src/cli/m5-commands.test.ts#L99) run --wait --json completes with exit 0 and a DriverRunDetailResponse; non-wait prints the 202 body
- [L143](../../packages/daemon/src/cli/m5-commands.test.ts#L143) run --wait exit codes: exit0-error -> 2; abort while waiting -> 3; timed_out maps to 4
- [L233](../../packages/daemon/src/cli/m5-commands.test.ts#L233) approve resolves a pending permission (allow_once) and 409/404 map to exit 1
- [L302](../../packages/daemon/src/cli/m5-commands.test.ts#L302) usage errors exit 2 and a down daemon exits 1

## packages/daemon/src/cli/m6-doctor-exit.test.ts

[m6-doctor-exit.test.ts](../../packages/daemon/src/cli/m6-doctor-exit.test.ts) · `node --test packages/daemon/dist/cli/m6-doctor-exit.test.js`

- [L80](../../packages/daemon/src/cli/m6-doctor-exit.test.ts#L80) all 4 adapter CLIs absent from PATH → ok:false report; doctor --json / --refresh / human mode all exit 0
- [L184](../../packages/daemon/src/cli/m6-doctor-exit.test.ts#L184) genuine failures keep non-zero exits: invalid flag → 2, unreachable daemon → 1

## packages/daemon/src/cli/real-cli-smoke.test.ts

[real-cli-smoke.test.ts](../../packages/daemon/src/cli/real-cli-smoke.test.ts) · `node --test packages/daemon/dist/cli/real-cli-smoke.test.js`

- [L27](../../packages/daemon/src/cli/real-cli-smoke.test.ts#L27) supports --help and rejects unknown --adapter values cleanly
- [L39](../../packages/daemon/src/cli/real-cli-smoke.test.ts#L39) passes --self-test --json across persistent (claude-code) and capability-limited (pi) adapters and cleans temp state
- [L91](../../packages/daemon/src/cli/real-cli-smoke.test.ts#L91) preserves tempRoot when --keep-state is specified and cleanly SKIPs uninstalled real adapters

## packages/daemon/src/config/config.test.ts

[config.test.ts](../../packages/daemon/src/config/config.test.ts) · `node --test packages/daemon/dist/config/config.test.js`

- [L56](../../packages/daemon/src/config/config.test.ts#L56) resolves StatePaths with strict precedence and validates per-entity path helpers
- [L179](../../packages/daemon/src/config/config.test.ts#L179) creates all 17 managed dirs at 0700 under umask 0000 and 0077, repairs loose & 0000 modes, and never chmods external ancestors
- [L241](../../packages/daemon/src/config/config.test.ts#L241) refuses symlinks and wrong file types across state directories, daemon_token, and daemon.json
- [L445](../../packages/daemon/src/config/config.test.ts#L445) persists 64-char hex daemon_token without newline, repairs loose mode, rejects corrupt tokens, and converges across 8 racing processes
- [L547](../../packages/daemon/src/config/config.test.ts#L547) manages daemon.json atomically with DaemonInfoSchema validation and conditional removal
- [L630](../../packages/daemon/src/config/config.test.ts#L630) validates skill names and resolves skill dir / SKILL.md paths while rejecting traversal and symlinks

## packages/daemon/src/db/channels-m4.test.ts

[channels-m4.test.ts](../../packages/daemon/src/db/channels-m4.test.ts) · `node --test packages/daemon/dist/db/channels-m4.test.js`

- [L6](../../packages/daemon/src/db/channels-m4.test.ts#L6) RoomAgentSessionsRepository.clearCliSession clears cliSessionId while preserving sandboxPath and optionally resetting lastSeenMsgId
- [L82](../../packages/daemon/src/db/channels-m4.test.ts#L82) MessagesRepository.listRecent returns trailing messages in ascending id order and clamps limit to 1..500

## packages/daemon/src/db/db.test.ts

[db.test.ts](../../packages/daemon/src/db/db.test.ts) · `node --test packages/daemon/dist/db/db.test.js`

- [L61](../../packages/daemon/src/db/db.test.ts#L61) configures WAL, foreign_keys, busy_timeout=5000, synchronous=NORMAL, 0600 mode, refuses symlink DB, and supports 2-connection WAL concurrency
- [L146](../../packages/daemon/src/db/db.test.ts#L146) normalizes node:sqlite null-prototype rows into clean Object.prototype plain objects
- [L175](../../packages/daemon/src/db/db.test.ts#L175) enforces schema_migrations idempotency, SHA-256 checksum verification, and atomic rollback on failure
- [L259](../../packages/daemon/src/db/db.test.ts#L259) supports withTransaction() commit, rollback, nested savepoints, and synchronous-only Promise rejection
- [L323](../../packages/daemon/src/db/db.test.ts#L323) preserves events_log AUTOINCREMENT monotonicity across max-row deletion and rejects non-plain JSON payloads
- [L415](../../packages/daemon/src/db/db.test.ts#L415) enforces FK cascades (including workspace delete with handed_off requirement_card), ON DELETE RESTRICT, and SQL CHECK constraints
- [L599](../../packages/daemon/src/db/db.test.ts#L599) exercises full CRUD across all 14 repositories including monotonic process_runs and atomic permission_requests resolution
- [L907](../../packages/daemon/src/db/db.test.ts#L907) F5-A & F5-D regression: handles 8-process open/write/close WAL concurrency without SIGBUS/SQLITE_PROTOCOL, recovers 0o000 DB, and enforces 0o600 DB/WAL/SHM under umask 0000
- [L1027](../../packages/daemon/src/db/db.test.ts#L1027) F5-B regression: 8 parallel cold-starting processes converge cleanly on brand-new state.sqlite without migration TOCTOU
- [L1092](../../packages/daemon/src/db/db.test.ts#L1092) F5-C regression: rejects all 7 SQL three-valued logic (NULL -> UNKNOWN) CHECK bypasses and validates repository filters/args
- [L1233](../../packages/daemon/src/db/db.test.ts#L1233) F5-E regression: rejects raw SQL INSERT with id = NULL on all 10 single-column TEXT PRIMARY KEY tables
- [L1352](../../packages/daemon/src/db/db.test.ts#L1352) F5-F regression: validates ${dbPath}-journal sidecar against FIFO deadlocks and live/dangling symlinks without unlinking them
- [L1417](../../packages/daemon/src/db/db.test.ts#L1417) 0003_v4_unified_workbench: upgrades v2 DB with backfills and runs idempotently
- [L1504](../../packages/daemon/src/db/db.test.ts#L1504) NativeSessionsIndexRepository: supports Chinese FTS5 trigram search (>=3 chars), LIKE fallback (1..2 chars), and transactional FTS sync on update/delete
- [L1612](../../packages/daemon/src/db/db.test.ts#L1612) NativeSessionsIndexRepository.searchFts: rejects or strips NUL bytes and handles FTS5 operators safely without crashing
- [L1642](../../packages/daemon/src/db/db.test.ts#L1642) exercises full CRUD across all 6 new v4 repository modules and ProcessRun.contextReceipt

## packages/daemon/src/doctor/codex-quota-client.test.ts

[codex-quota-client.test.ts](../../packages/daemon/src/doctor/codex-quota-client.test.ts) · `node --test packages/daemon/dist/doctor/codex-quota-client.test.js`

- [L34](../../packages/daemon/src/doctor/codex-quota-client.test.ts#L34) maps epoch-seconds resetsAt to ISO, default 24%/12% windows, blocked:false, via AGENT_DELEGATE_CODEX_BIN + $HOME/.codex/auth.json
- [L68](../../packages/daemon/src/doctor/codex-quota-client.test.ts#L68) honors CODEX_HOME/auth.json and the rate-limit scenario → blocked:true, recommendedMaxParallel:0
- [L93](../../packages/daemon/src/doctor/codex-quota-client.test.ts#L93) honors explicit quota overrides (epoch-ms and ISO resetsAt) from FAKE_CLI_SCENARIO
- [L125](../../packages/daemon/src/doctor/codex-quota-client.test.ts#L125) returns null when the binary is missing, auth.json is absent, or the RPC cannot complete
- [L166](../../packages/daemon/src/doctor/codex-quota-client.test.ts#L166) returns null on timeout when the server never answers
- [L191](../../packages/daemon/src/doctor/codex-quota-client.test.ts#L191) normalizeQuotaResetsAt handles seconds, milliseconds, digit strings, ISO strings and garbage
- [L203](../../packages/daemon/src/doctor/codex-quota-client.test.ts#L203) resolveCodexAuthJsonPath prefers CODEX_HOME over ~/.codex
- [L217](../../packages/daemon/src/doctor/codex-quota-client.test.ts#L217) AUD-P2-07: uses injected ProcessSupervisor and reaps child on abort & timeout

## packages/daemon/src/doctor/doctor-service.test.ts

[doctor-service.test.ts](../../packages/daemon/src/doctor/doctor-service.test.ts) · `node --test packages/daemon/dist/doctor/doctor-service.test.js`

- [L88](../../packages/daemon/src/doctor/doctor-service.test.ts#L88) reports all four installed adapters, git, host info and ok=true; forwards probe options to drivers
- [L150](../../packages/daemon/src/doctor/doctor-service.test.ts#L150) marks ok=true when git and >=1 adapter are healthy (distinguishing readyAdapterCount/totalAdapterCount), and ok=false when 0 adapters or git are available
- [L232](../../packages/daemon/src/doctor/doctor-service.test.ts#L232) single-flight: concurrent scans share one probe round; startup scan is fire-and-forget and idempotent
- [L277](../../packages/daemon/src/doctor/doctor-service.test.ts#L277) includeQuota enriches only the codex adapter (24% default, 300-min window, ISO resetsAt) using an isolated HOME auth.json
- [L326](../../packages/daemon/src/doctor/doctor-service.test.ts#L326) includeQuota with the rate-limit scenario yields blocked:true and recommendedMaxParallel:0 without failing the scan
- [L368](../../packages/daemon/src/doctor/doctor-service.test.ts#L368) quota race: includeQuota scan joining the in-flight startup scan still returns quota; quota callers single-flight; quota-less cache never answers a quota request
- [L437](../../packages/daemon/src/doctor/doctor-service.test.ts#L437) detectWsl is linux+microsoft-kernel only

## packages/daemon/src/doctor/m6-scan-budget.test.ts

[m6-scan-budget.test.ts](../../packages/daemon/src/doctor/m6-scan-budget.test.ts) · `node --test packages/daemon/dist/doctor/m6-scan-budget.test.js`

- [L172](../../packages/daemon/src/doctor/m6-scan-budget.test.ts#L172) strict-budget scan supersedes the looser startup scan: caller bounded, superseded child reaped promptly, no cache clobber, no slot leak
- [L263](../../packages/daemon/src/doctor/m6-scan-budget.test.ts#L263) equal-or-looser caller budgets still JOIN the in-flight scan (single-flight preserved, probe invoked once, no abort)
- [L307](../../packages/daemon/src/doctor/m6-scan-budget.test.ts#L307) stricter quota caller supersedes the looser quota in-flight AND base: both resolve, children reaped, no slot leak; newer default scans still join
- [L382](../../packages/daemon/src/doctor/m6-scan-budget.test.ts#L382) HTTP: POST /api/doctor/scan {timeoutMs:1500} with a hung pi --version child answers 200 in < 8s; ALL probe children reaped within 4s of the response

## packages/daemon/src/doctor/model-probe-service.test.ts

[model-probe-service.test.ts](../../packages/daemon/src/doctor/model-probe-service.test.ts) · `node --test packages/daemon/dist/doctor/model-probe-service.test.js`

- [L56](../../packages/daemon/src/doctor/model-probe-service.test.ts#L56) stripJsoncCommentsAndTrailingCommas preserves URLs and comment-like strings while stripping comments & trailing commas
- [L88](../../packages/daemon/src/doctor/model-probe-service.test.ts#L88) probes all 4 executable engines (configs, variants, local Ollama/LM Studio, efforts, quota) and 2 readonly integrations without host env leakage
- [L331](../../packages/daemon/src/doctor/model-probe-service.test.ts#L331) single-flight coalescing, TTL caching, refresh bypass, win32 APPDATA pathing, and ECONNREFUSED resilience

## packages/daemon/src/drivers/_shared/driver-utils.test.ts

[driver-utils.test.ts](../../packages/daemon/src/drivers/_shared/driver-utils.test.ts) · `node --test packages/daemon/dist/drivers/_shared/driver-utils.test.js`

- [L45](../../packages/daemon/src/drivers/_shared/driver-utils.test.ts#L45) parseJsonlFrame: valid object → ok with rawPointer; junk / blank / non-object → not ok with reason
- [L89](../../packages/daemon/src/drivers/_shared/driver-utils.test.ts#L89) parseJsonlFrame: preview escapes control characters and truncates long lines
- [L104](../../packages/daemon/src/drivers/_shared/driver-utils.test.ts#L104) toRawLogPointer strips frame to the exact pointer triple
- [L111](../../packages/daemon/src/drivers/_shared/driver-utils.test.ts#L111) normalizeToolResultContent: string / text blocks / nested content / object / empty
- [L123](../../packages/daemon/src/drivers/_shared/driver-utils.test.ts#L123) safeNonNegativeInt / safeNonNegativeNumber accept only finite non-negative values
- [L139](../../packages/daemon/src/drivers/_shared/driver-utils.test.ts#L139) buildToolDescription: command > targetPaths > cwdPaths > generic
- [L155](../../packages/daemon/src/drivers/_shared/driver-utils.test.ts#L155) looksLikeAuthFile: existing regular file → authenticated; missing / directory → unauthenticated
- [L170](../../packages/daemon/src/drivers/_shared/driver-utils.test.ts#L170) StderrTail keeps only the last 4 KiB of stderr
- [L180](../../packages/daemon/src/drivers/_shared/driver-utils.test.ts#L180) probeCliVersion: ENOENT → installed:false code, non-zero exit → EXIT_1, empty output → EMPTY_OUTPUT, success → trimmed version (no shell)
- [L234](../../packages/daemon/src/drivers/_shared/driver-utils.test.ts#L234) isPidAlive: live child → true; after exit+reap → false; never-alive/invalid pids → false
- [L257](../../packages/daemon/src/drivers/_shared/driver-utils.test.ts#L257) isPidAlive: a process that has exited but is NOT reaped counts as dead on Linux (kill(pid,0) alone would say alive)
- [L305](../../packages/daemon/src/drivers/_shared/driver-utils.test.ts#L305) waitForCondition: resolves on an already-true predicate even with a 0ms budget; rejects when it never holds
- [L318](../../packages/daemon/src/drivers/_shared/driver-utils.test.ts#L318) assertStaysAlive: holds for a live child across the whole window; rejects promptly when it dies
- [L336](../../packages/daemon/src/drivers/_shared/driver-utils.test.ts#L336) DETERMINISTIC_REAP_BACKEND / REAP_WAIT_MS: explicit backend per platform, budget inside the test timeout
- [L349](../../packages/daemon/src/drivers/_shared/driver-utils.test.ts#L349) createHarness defaults to the deterministic backend; explicit backend still wins; runId(label) is collision-free
- [L386](../../packages/daemon/src/drivers/_shared/driver-utils.test.ts#L386) createLiveHarness defaults to the deterministic backend; explicit backend still wins; runId(label) is collision-free
- [L417](../../packages/daemon/src/drivers/_shared/driver-utils.test.ts#L417) serial auto-detection: explicit backend:auto selects the auto tier and a unique-runId turn completes

## packages/daemon/src/drivers/_shared/live-secret-registry.test.ts

[live-secret-registry.test.ts](../../packages/daemon/src/drivers/_shared/live-secret-registry.test.ts) · `node --test packages/daemon/dist/drivers/_shared/live-secret-registry.test.js`

- [L12](../../packages/daemon/src/drivers/_shared/live-secret-registry.test.ts#L12) add / list / size: a registered value is listed; unregister removes it; size returns to 0
- [L26](../../packages/daemon/src/drivers/_shared/live-secret-registry.test.ts#L26) two entries are independent: unregistering one keeps the other
- [L41](../../packages/daemon/src/drivers/_shared/live-secret-registry.test.ts#L41) unregister is idempotent and refcounted: same value added twice needs two unregisters
- [L56](../../packages/daemon/src/drivers/_shared/live-secret-registry.test.ts#L56) empty secret is ignored (never registered, unregister is a no-op)
- [L65](../../packages/daemon/src/drivers/_shared/live-secret-registry.test.ts#L65) list() returns a fresh snapshot: mutating the result does not affect the registry
- [L76](../../packages/daemon/src/drivers/_shared/live-secret-registry.test.ts#L76) processLiveSecrets is a LiveSecretRegistry instance (the daemon-wide default)

## packages/daemon/src/drivers/claude-code/claude-code-abort-race.test.ts

[claude-code-abort-race.test.ts](../../packages/daemon/src/drivers/claude-code/claude-code-abort-race.test.ts) · `node --test packages/daemon/dist/drivers/claude-code/claude-code-abort-race.test.js`

- [L151](../../packages/daemon/src/drivers/claude-code/claude-code-abort-race.test.ts#L151) `abort scheduled ${schedule} after startTurn → aborted, one terminal, no active process`
- [L184](../../packages/daemon/src/drivers/claude-code/claude-code-abort-race.test.ts#L184) `E8: abort ${abortDelayMs}ms into a 150ms spawn window → aborted, child reaped, no unit, second abort + disposeSession settle`
- [L218](../../packages/daemon/src/drivers/claude-code/claude-code-abort-race.test.ts#L218) E8: disposeSession during the delayed spawn window terminates the turn (not a no-op)
- [L239](../../packages/daemon/src/drivers/claude-code/claude-code-abort-race.test.ts#L239) E8: external AbortSignal fired inside the delayed spawn window → aborted (same path as abort())
- [L256](../../packages/daemon/src/drivers/claude-code/claude-code-abort-race.test.ts#L256) same-tick external AbortSignal → aborted, no spawn, no unit
- [L273](../../packages/daemon/src/drivers/claude-code/claude-code-abort-race.test.ts#L273) already-aborted signal → ZERO spawns even WITHOUT a mounter (strictly-knowable top-of-run check)
- [L293](../../packages/daemon/src/drivers/claude-code/claude-code-abort-race.test.ts#L293) no mounter seam → abort before the spawn is honest spawn-then-stop (one child, stopped, reaped)
- [L313](../../packages/daemon/src/drivers/claude-code/claude-code-abort-race.test.ts#L313) abort while captureWorkspaceBaseline is slow → aborted WITHOUT spawning
- [L331](../../packages/daemon/src/drivers/claude-code/claude-code-abort-race.test.ts#L331) pre-aborted signal → aborted without spawning; a later abort() is a settled no-op
- [L347](../../packages/daemon/src/drivers/claude-code/claude-code-abort-race.test.ts#L347) abort while a permission is pending → aborted, pending expired, MCP session revoked
- [L378](../../packages/daemon/src/drivers/claude-code/claude-code-abort-race.test.ts#L378) abort after completion is an idempotent no-op (one terminal, completed result kept)

## packages/daemon/src/drivers/claude-code/claude-code-driver.test.ts

[claude-code-driver.test.ts](../../packages/daemon/src/drivers/claude-code/claude-code-driver.test.ts) · `node --test packages/daemon/dist/drivers/claude-code/claude-code-driver.test.js`

- [L50](../../packages/daemon/src/drivers/claude-code/claude-code-driver.test.ts#L50) probe: installed/version/models/credentialSource; CLAUDE_CONFIG_DIR credentials → authenticated
- [L82](../../packages/daemon/src/drivers/claude-code/claude-code-driver.test.ts#L82) probe: missing binary → installed:false (ENOENT), null version/executablePath, empty models
- [L97](../../packages/daemon/src/drivers/claude-code/claude-code-driver.test.ts#L97) happy-chat: exact event order, delta order, usage, nativeSessionId, text, argv/env spec, zero pollution
- [L142](../../packages/daemon/src/drivers/claude-code/claude-code-driver.test.ts#L142) happy-tools: tool_call_started → tool_call_finished with exact rawPointer round-trip
- [L176](../../packages/daemon/src/drivers/claude-code/claude-code-driver.test.ts#L176) permission-hang (live McpPermissionServer on port 0): allow_once via driver.resolvePermission
- [L221](../../packages/daemon/src/drivers/claude-code/claude-code-driver.test.ts#L221) permission-hang: deny → isError tool_result + "Tool execution denied"; unknown requestId throws
- [L249](../../packages/daemon/src/drivers/claude-code/claude-code-driver.test.ts#L249) permission-hang: allow_session → identical second turn in same session hits cache (0 new requests)
- [L285](../../packages/daemon/src/drivers/claude-code/claude-code-driver.test.ts#L285) permission-hang: abort while pending → aborted, pending expired, session revoked
- [L313](../../packages/daemon/src/drivers/claude-code/claude-code-driver.test.ts#L313) resume-memory across turns: turn 2 passes ["--resume", <id>], turn_started carries resume id, nativeSessionId stable
- [L342](../../packages/daemon/src/drivers/claude-code/claude-code-driver.test.ts#L342) rate-limit → failed/rate_limited, exit 1, no usage event, stderr captured
- [L362](../../packages/daemon/src/drivers/claude-code/claude-code-driver.test.ts#L362) exit0-error → failed/error with exit 0 (result.is_error despite clean exit)
- [L379](../../packages/daemon/src/drivers/claude-code/claude-code-driver.test.ts#L379) orphan-grandchild: abort mid-turn → grandchild reaped (ESRCH), turn aborted
- [L425](../../packages/daemon/src/drivers/claude-code/claude-code-driver.test.ts#L425) orphan-grandchild: natural finish → completed; grandchild SIGKILLed in finally; no repo pollution
- [L452](../../packages/daemon/src/drivers/claude-code/claude-code-driver.test.ts#L452) hang + abort → aborted; no turn_completed
- [L474](../../packages/daemon/src/drivers/claude-code/claude-code-driver.test.ts#L474) malformed-jsonl: junk → zero events; 96 KiB delta intact as ONE text_delta; exact type sequence
- [L505](../../packages/daemon/src/drivers/claude-code/claude-code-driver.test.ts#L505) crash → failed/error with exit 1 and stderr tail in message
- [L523](../../packages/daemon/src/drivers/claude-code/claude-code-driver.test.ts#L523) timeout (800ms) → timed_out; spawnManaged received timeoutMs=800
- [L540](../../packages/daemon/src/drivers/claude-code/claude-code-driver.test.ts#L540) invalid nativeSessionId (-abc, .., a/b, "a b", NUL, empty) → sync InvalidSessionIdError{nativeSessionId} BEFORE spawn
- [L568](../../packages/daemon/src/drivers/claude-code/claude-code-driver.test.ts#L568) invalid sessionId → sync InvalidSessionIdError{sessionId}; model/mcpConfigPath leading dash → {cliFlag}
- [L591](../../packages/daemon/src/drivers/claude-code/claude-code-driver.test.ts#L591) pre-aborted signal → no spawn, result aborted, events [turn_started, turn_failed]
- [L608](../../packages/daemon/src/drivers/claude-code/claude-code-driver.test.ts#L608) signal abort mid-turn → aborted
- [L629](../../packages/daemon/src/drivers/claude-code/claude-code-driver.test.ts#L629) argv shape: readOnly / disableAllTools / workspaceBound:false / model / systemPrompt / mcp gating / leading-dash guards
- [L687](../../packages/daemon/src/drivers/claude-code/claude-code-driver.test.ts#L687) out-of-scope workspace edit (structural mounter stub) → failed/error + outOfScopePaths + turn_failed
- [L707](../../packages/daemon/src/drivers/claude-code/claude-code-driver.test.ts#L707) real post-turn verifyAllowPaths: fake-claude never writes → completed; baseline before spawn, verify after
- [L735](../../packages/daemon/src/drivers/claude-code/claude-code-driver.test.ts#L735) disposeSession aborts in-flight turns and clears broker state
- [L756](../../packages/daemon/src/drivers/claude-code/claude-code-driver.test.ts#L756) disposeSession(session-A) does NOT abort an active in-flight run on session-B
- [L805](../../packages/daemon/src/drivers/claude-code/claude-code-driver.test.ts#L805) M6 onProcessSpawned: live identity (runId + handle logPath/stderrPath) reported before the turn ends; spawn failure never fires it
- [L856](../../packages/daemon/src/drivers/claude-code/claude-code-driver.test.ts#L856) M6 turn_started ordering: first turn_started is observable only AFTER the spawn was issued (running ⇒ process exists)
- [L890](../../packages/daemon/src/drivers/claude-code/claude-code-driver.test.ts#L890) M6 T3-16 probe existence: nonexistent override → installed:false + executablePath:null + error; found override → real path
- [L909](../../packages/daemon/src/drivers/claude-code/claude-code-driver.test.ts#L909) M6 phantom-id: ENOENT spawn failure ⇒ result processRunId/logPath/stderrPath all null (no fabricated runId)
- [L935](../../packages/daemon/src/drivers/claude-code/claude-code-driver.test.ts#L935) AUD-P0-06, AUD-P1-09, AUD-P1-10: toolless/readOnly live enforcement, open-stdin control_request with request_id, and env/keychain auth probe
- [L1025](../../packages/daemon/src/drivers/claude-code/claude-code-driver.test.ts#L1025) zero repo pollution invariant on a pristine harness repo
- [L1036](../../packages/daemon/src/drivers/claude-code/claude-code-driver.test.ts#L1036) M2 reasoningEffort (--effort low/medium/high, xhigh -> high, omitted when undefined) & midflight-steer + SteerFallbackError

## packages/daemon/src/drivers/claude-code/claude-code-error-fidelity.test.ts

[claude-code-error-fidelity.test.ts](../../packages/daemon/src/drivers/claude-code/claude-code-error-fidelity.test.ts) · `node --test packages/daemon/dist/drivers/claude-code/claude-code-error-fidelity.test.js`

- [L103](../../packages/daemon/src/drivers/claude-code/claude-code-error-fidelity.test.ts#L103) (a) systemd spawn refusal (exit 1, zero output) → real stderr + exit code, not a protocol symptom
- [L124](../../packages/daemon/src/drivers/claude-code/claude-code-error-fidelity.test.ts#L124) (b1) mid-turn rate-limit → EXACT clean diagnostic (no startup-failure prefix)
- [L141](../../packages/daemon/src/drivers/claude-code/claude-code-error-fidelity.test.ts#L141) (b2) mid-turn crash → EXACT stderr-tail diagnostic (no startup-failure prefix)
- [L156](../../packages/daemon/src/drivers/claude-code/claude-code-error-fidelity.test.ts#L156) (b3) exit-0 execution error → EXACT structured diagnostic
- [L170](../../packages/daemon/src/drivers/claude-code/claude-code-error-fidelity.test.ts#L170) (c) exit 0, successful result frame, unusable session id → genuine missing-session-id message
- [L188](../../packages/daemon/src/drivers/claude-code/claude-code-error-fidelity.test.ts#L188) (d) garbage stdout + exit 1 + NO session header → real stderr surfaced (fact-based gate)

## packages/daemon/src/drivers/claude-code/claude-stream-parser.test.ts

[claude-stream-parser.test.ts](../../packages/daemon/src/drivers/claude-code/claude-stream-parser.test.ts) · `node --test packages/daemon/dist/drivers/claude-code/claude-stream-parser.test.js`

- [L34](../../packages/daemon/src/drivers/claude-code/claude-stream-parser.test.ts#L34) records session_id from system/init and emits nothing
- [L42](../../packages/daemon/src/drivers/claude-code/claude-stream-parser.test.ts#L42) thinking_delta → thinking_delta; text_delta → text_delta in order and accumulates text
- [L58](../../packages/daemon/src/drivers/claude-code/claude-stream-parser.test.ts#L58) assistant text block is NOT re-emitted when text was already streamed
- [L69](../../packages/daemon/src/drivers/claude-code/claude-stream-parser.test.ts#L69) assistant text block IS emitted once when no text_delta was streamed for that message
- [L86](../../packages/daemon/src/drivers/claude-code/claude-stream-parser.test.ts#L86) assistant tool_use → tool_call_started with category/input/rawPointer; content_block_start dedupes
- [L114](../../packages/daemon/src/drivers/claude-code/claude-stream-parser.test.ts#L114) user tool_result → tool_call_finished with normalized output, isError and category carried from start
- [L142](../../packages/daemon/src/drivers/claude-code/claude-stream-parser.test.ts#L142) result frame is recorded (not emitted) and nativeSessionId prefers result.session_id
- [L175](../../packages/daemon/src/drivers/claude-code/claude-stream-parser.test.ts#L175) error result: errors[] drive the failure message; isRateLimitMessage-compatible text preserved
- [L214](../../packages/daemon/src/drivers/claude-code/claude-stream-parser.test.ts#L214) malformed lines (junk, unterminated JSON, blank, oversized) produce ZERO events and are counted
- [L224](../../packages/daemon/src/drivers/claude-code/claude-stream-parser.test.ts#L224) giant (> 64 KiB) text_delta survives intact as a single event
- [L235](../../packages/daemon/src/drivers/claude-code/claude-stream-parser.test.ts#L235) rejects unsafe session ids: nativeSessionId returns null for "-"-prefixed / traversal ids
- [L249](../../packages/daemon/src/drivers/claude-code/claude-stream-parser.test.ts#L249) unknown frame types and non-array content are ignored silently

## packages/daemon/src/drivers/codex/codex-app-server-client.test.ts

[codex-app-server-client.test.ts](../../packages/daemon/src/drivers/codex/codex-app-server-client.test.ts) · `node --test packages/daemon/dist/drivers/codex/codex-app-server-client.test.js`

- [L36](../../packages/daemon/src/drivers/codex/codex-app-server-client.test.ts#L36) initialize -> thread/start -> turn/start -> notifications -> rateLimits -> resume -> close (exit 0)
- [L77](../../packages/daemon/src/drivers/codex/codex-app-server-client.test.ts#L77) surfaces server approval requests, answers accept, and interrupts a hanging turn
- [L116](../../packages/daemon/src/drivers/codex/codex-app-server-client.test.ts#L116) L6 regression: close() on an already-exited process leaves no ref'd grace Timeout behind
- [L156](../../packages/daemon/src/drivers/codex/codex-app-server-client.test.ts#L156) initialize -32601 -> METHOD_NOT_FOUND; missing binary -> ENOENT surfaced and process reaped
- [L191](../../packages/daemon/src/drivers/codex/codex-app-server-client.test.ts#L191) initialize TIMEOUT is reported as JsonRpcRequestError TIMEOUT (never hangs)
- [L213](../../packages/daemon/src/drivers/codex/codex-app-server-client.test.ts#L213) normalizes both wire layouts and converts epoch-second resetsAt to ISO
- [L232](../../packages/daemon/src/drivers/codex/codex-app-server-client.test.ts#L232) tolerates missing/odd wire shapes and preserves ordinaryUsageAllowed: null parity (AUD-P1-12)
- [L274](../../packages/daemon/src/drivers/codex/codex-app-server-client.test.ts#L274) AUD-P0-01 & AUD-P0-03: startTurn reads turn.id without top-level turnId and thread/* accepts approvalPolicy/sandbox

## packages/daemon/src/drivers/codex/codex-driver.test.ts

[codex-driver.test.ts](../../packages/daemon/src/drivers/codex/codex-driver.test.ts) · `node --test packages/daemon/dist/drivers/codex/codex-driver.test.js`

- [L63](../../packages/daemon/src/drivers/codex/codex-driver.test.ts#L63) happy-chat: ordered deltas, usage 90/32/10/8, nativeSessionId codex_thr_*, completed exit 0, git clean
- [L97](../../packages/daemon/src/drivers/codex/codex-driver.test.ts#L97) happy-tools: bash tool lifecycle with rawPointer round-trip into the run log
- [L140](../../packages/daemon/src/drivers/codex/codex-driver.test.ts#L140) permission-hang allow_once: broker round-trip, accept, executed tool, Approved (accept) text
- [L180](../../packages/daemon/src/drivers/codex/codex-driver.test.ts#L180) permission-hang deny: declined tool isError:true, turn still completed
- [L208](../../packages/daemon/src/drivers/codex/codex-driver.test.ts#L208) allow_session cache: second turn answers acceptForSession with no new permission_requested
- [L238](../../packages/daemon/src/drivers/codex/codex-driver.test.ts#L238) trust policy: full_trust auto-accepts, readOnly auto-declines (no broker rows)
- [L258](../../packages/daemon/src/drivers/codex/codex-driver.test.ts#L258) resume-memory: thread/resume across a NEW app-server process recalls CODEX-777
- [L280](../../packages/daemon/src/drivers/codex/codex-driver.test.ts#L280) rate-limit: turn_failed rate_limited with exitCode 0 (app-server stays alive)
- [L299](../../packages/daemon/src/drivers/codex/codex-driver.test.ts#L299) exit0-error: turn/completed failed Other -> failed error with exitCode 0
- [L315](../../packages/daemon/src/drivers/codex/codex-driver.test.ts#L315) orphan-grandchild natural exit: subreaper reaps the detached grandchild (F6 contract); abort reaps via supervisor
- [L372](../../packages/daemon/src/drivers/codex/codex-driver.test.ts#L372) hang + abort: turn/interrupt -> aborted; timeoutMs -> timed_out
- [L404](../../packages/daemon/src/drivers/codex/codex-driver.test.ts#L404) L6 regression: aborted app-server turn leaves no ref'd grace Timeout behind (abort-path race twin)
- [L440](../../packages/daemon/src/drivers/codex/codex-driver.test.ts#L440) malformed-jsonl: stray/broken/empty lines ignored; 96 KiB delta intact; rawPointer reads the giant line
- [L467](../../packages/daemon/src/drivers/codex/codex-driver.test.ts#L467) crash: exit 1 + stderr fatal -> failed error exitCode 1, errorMessage includes stderr tail
- [L483](../../packages/daemon/src/drivers/codex/codex-driver.test.ts#L483) binary-missing: probe installed:false; startTurn failed error "not found" exitCode null; exactly one spawn attempt
- [L507](../../packages/daemon/src/drivers/codex/codex-driver.test.ts#L507) -prefix thread_id rejected synchronously before spawn (InvalidSessionIdError); sessionId guard too
- [L530](../../packages/daemon/src/drivers/codex/codex-driver.test.ts#L530) signal abort: pre-aborted request.signal -> aborted without spawning a turn process
- [L548](../../packages/daemon/src/drivers/codex/codex-driver.test.ts#L548) out-of-scope edits: real mounter subclass with forced verification failure -> failed error + outOfScopePaths
- [L573](../../packages/daemon/src/drivers/codex/codex-driver.test.ts#L573) allow_paths post-turn: explicit allowPaths:[] happy turn has no outOfScopePaths; git stays clean
- [L587](../../packages/daemon/src/drivers/codex/codex-driver.test.ts#L587) probe happy: version 0.42.0, authStatus from isolated HOME; includeQuota primary 24; rate-limit env -> blocked
- [L643](../../packages/daemon/src/drivers/codex/codex-driver.test.ts#L643) mode:"exec" forced: happy-chat argv exec --json -C cwd -, prompt via stdin, completed
- [L665](../../packages/daemon/src/drivers/codex/codex-driver.test.ts#L665) mode:"exec" happy-tools: item.started/completed tool lifecycle with rawPointer round-trip
- [L688](../../packages/daemon/src/drivers/codex/codex-driver.test.ts#L688) mode:"exec" resume: exec resume <id> --json recalls memory; argv asserted
- [L721](../../packages/daemon/src/drivers/codex/codex-driver.test.ts#L721) mode:"exec" rate-limit / exit0-error / hang+abort / malformed-jsonl
- [L756](../../packages/daemon/src/drivers/codex/codex-driver.test.ts#L756) mode:"exec" crash: exit 1 + stderr fatal -> failed error exitCode 1, errorMessage includes stderr tail
- [L775](../../packages/daemon/src/drivers/codex/codex-driver.test.ts#L775) mode:"exec" orphan-grandchild: natural exit reaps the detached grandchild (F6 contract); abort reaps it too
- [L832](../../packages/daemon/src/drivers/codex/codex-driver.test.ts#L832) auto-fallback: wrapper bin answering initialize with -32601 -> exec --json completes
- [L876](../../packages/daemon/src/drivers/codex/codex-driver.test.ts#L876) auto-fallback: wrapper exiting 1 on app-server -> exec fallback; no retry after turn accepted
- [L906](../../packages/daemon/src/drivers/codex/codex-driver.test.ts#L906) app-server-only mode: initialize -32601 -> failed error, no fallback spawn
- [L939](../../packages/daemon/src/drivers/codex/codex-driver.test.ts#L939) M6 onProcessSpawned: app-server reports <runId>_appsrv live; exec reports runId; auto-fallback last call is the durable exec process
- [L995](../../packages/daemon/src/drivers/codex/codex-driver.test.ts#L995) M6 onProcessSpawned: auto-fallback fires for BOTH spawns, last is durable exec; spawn failure never fires
- [L1051](../../packages/daemon/src/drivers/codex/codex-driver.test.ts#L1051) M6 T3-16 probe existence: nonexistent override → installed:false + executablePath:null + error; found override → real path
- [L1072](../../packages/daemon/src/drivers/codex/codex-driver.test.ts#L1072) resolvePermission unknown id rejects; disposeSession clears grants and pending
- [L1089](../../packages/daemon/src/drivers/codex/codex-driver.test.ts#L1089) describeCodexBinaryMissing includes the binary and the env var hint
- [L1095](../../packages/daemon/src/drivers/codex/codex-driver.test.ts#L1095) AUD-P0-02: handles item/fileChange/requestApproval and item/permissions/requestApproval via TrustGuard and PermissionBroker
- [L1165](../../packages/daemon/src/drivers/codex/codex-driver.test.ts#L1165) AUD-P0-02 regression: combined network + fileSystem.write and untrimmed grantRoot + trimmed path are enforced by TrustGuard
- [L1287](../../packages/daemon/src/drivers/codex/codex-driver.test.ts#L1287) AUD-P0-02 BUG 3 regression: plain-object changes map in item/fileChange/requestApproval denies .git and trailing-space keys under full_trust
- [L1355](../../packages/daemon/src/drivers/codex/codex-driver.test.ts#L1355) AUD-P0-02 BUG 5 regression: live CodexDriver enforces nested kind.move_path / kind.movePath and inline entry.diff under full_trust
- [L1467](../../packages/daemon/src/drivers/codex/codex-driver.test.ts#L1467) AUD-P0-02 BUG 6 regression: live CodexDriver enforces standalone diff --git and C-quoted diff/rename headers under full_trust
- [L1674](../../packages/daemon/src/drivers/codex/codex-driver.test.ts#L1674) daemon serve exits within 600 ms of SIGTERM after one completed codex turn
- [L1747](../../packages/daemon/src/drivers/codex/codex-driver.test.ts#L1747) buildExecArgs emits -c model_reasoning_effort=<val> before --json only when reasoningEffort is set
- [L1776](../../packages/daemon/src/drivers/codex/codex-driver.test.ts#L1776) app-server reuses warm pooled process across reasoningEffort changes, steers mid-flight via turn/steer, and throws SteerFallbackError on -32601 / exec fallback

## packages/daemon/src/drivers/codex/codex-exec-parser.test.ts

[codex-exec-parser.test.ts](../../packages/daemon/src/drivers/codex/codex-exec-parser.test.ts) · `node --test packages/daemon/dist/drivers/codex/codex-exec-parser.test.js`

- [L11](../../packages/daemon/src/drivers/codex/codex-exec-parser.test.ts#L11) parses the happy-chat line sequence and accumulates text + usage + nativeSessionId
- [L32](../../packages/daemon/src/drivers/codex/codex-exec-parser.test.ts#L32) emits tool_call_started/finished for command_execution items with rawPointer and isError
- [L57](../../packages/daemon/src/drivers/codex/codex-exec-parser.test.ts#L57) turn.failed (exit-0 error) sets terminal=failed with the error message
- [L67](../../packages/daemon/src/drivers/codex/codex-exec-parser.test.ts#L67) error line (rate limit) sets terminal=error and sawErrorLine
- [L77](../../packages/daemon/src/drivers/codex/codex-exec-parser.test.ts#L77) tolerates stray banners, broken JSON, empty lines and a 96 KiB payload (malformed-jsonl)
- [L94](../../packages/daemon/src/drivers/codex/codex-exec-parser.test.ts#L94) resume keeps thread id from the line and recalls memory text
- [L103](../../packages/daemon/src/drivers/codex/codex-exec-parser.test.ts#L103) ignores non-object JSON and unknown types
- [L115](../../packages/daemon/src/drivers/codex/codex-exec-parser.test.ts#L115) builds the exact fake-codex exec --json line shapes

## packages/daemon/src/drivers/codex/codex-notification-mapper.test.ts

[codex-notification-mapper.test.ts](../../packages/daemon/src/drivers/codex/codex-notification-mapper.test.ts) · `node --test packages/daemon/dist/drivers/codex/codex-notification-mapper.test.js`

- [L17](../../packages/daemon/src/drivers/codex/codex-notification-mapper.test.ts#L17) maps deltas, tool lifecycle, usage and terminal notifications with rawPointer round-trip
- [L88](../../packages/daemon/src/drivers/codex/codex-notification-mapper.test.ts#L88) declined tool -> isError:true with status declined; non-zero exit -> isError
- [L98](../../packages/daemon/src/drivers/codex/codex-notification-mapper.test.ts#L98) turn/completed maps completed/failed/interrupted with error info
- [L109](../../packages/daemon/src/drivers/codex/codex-notification-mapper.test.ts#L109) ignores unknown methods, other threads/turns, empty deltas and malformed params
- [L118](../../packages/daemon/src/drivers/codex/codex-notification-mapper.test.ts#L118) codexItemToolName, parseCodexApprovalParams, toCodexApprovalDecision
- [L136](../../packages/daemon/src/drivers/codex/codex-notification-mapper.test.ts#L136) AUD-P1-11: filters non-tool item types on item/started and item/completed while preserving tool items
- [L155](../../packages/daemon/src/drivers/codex/codex-notification-mapper.test.ts#L155) AUD-P0-02: parseCodexServerApprovalRequest handles fileChange and permissions approvals preserving raw paths
- [L366](../../packages/daemon/src/drivers/codex/codex-notification-mapper.test.ts#L366) AUD-P0-02 BUG 5 regression: recursive changes walk (kind.move_path / kind.movePath) and inline entry diff/patch headers enforce TrustGuard
- [L521](../../packages/daemon/src/drivers/codex/codex-notification-mapper.test.ts#L521) AUD-P0-02 BUG 6 regression: standalone diff --git and C-quoted diff/rename headers enforce TrustGuard

## packages/daemon/src/drivers/codex/jsonrpc-lines.test.ts

[jsonrpc-lines.test.ts](../../packages/daemon/src/drivers/codex/jsonrpc-lines.test.ts) · `node --test packages/daemon/dist/drivers/codex/jsonrpc-lines.test.js`

- [L10](../../packages/daemon/src/drivers/codex/jsonrpc-lines.test.ts#L10) parseJsonLineSafe: empty/blank -> empty, broken -> invalid_json, valid -> value
- [L23](../../packages/daemon/src/drivers/codex/jsonrpc-lines.test.ts#L23) correlates responses by integer id, routes notifications and server requests with their frames
- [L79](../../packages/daemon/src/drivers/codex/jsonrpc-lines.test.ts#L79) maps -32601 to METHOD_NOT_FOUND, other errors to RPC_ERROR, and times out pending requests
- [L94](../../packages/daemon/src/drivers/codex/jsonrpc-lines.test.ts#L94) registers the pending entry BEFORE write: a response delivered during the write await still resolves; close during write rejects the awaited request (no unhandled rejection)
- [L125](../../packages/daemon/src/drivers/codex/jsonrpc-lines.test.ts#L125) a failing write cleans up the pending entry and surfaces the transport error
- [L143](../../packages/daemon/src/drivers/codex/jsonrpc-lines.test.ts#L143) respond()/respondError()/notify() emit exact JSON-RPC lines; close() rejects pending with TRANSPORT_CLOSED and is idempotent

## packages/daemon/src/drivers/core/drivers-core.test.ts

[drivers-core.test.ts](../../packages/daemon/src/drivers/core/drivers-core.test.ts) · `node --test packages/daemon/dist/drivers/core/drivers-core.test.js`

- [L148](../../packages/daemon/src/drivers/core/drivers-core.test.ts#L148) DriverRegistry manages deterministic ordering, fault-isolated probeAll, disposeSession fan-out, and binary resolution
- [L247](../../packages/daemon/src/drivers/core/drivers-core.test.ts#L247) categorizeTool, sessionId sanitizer & classifyTurnFailure enforce all security and anti-false-positive rules
- [L372](../../packages/daemon/src/drivers/core/drivers-core.test.ts#L372) PermissionPolicy enforces 3-tier matrix, hard invariants, symlink escapes, capability downgrade & post-turn verifyAllowPaths
- [L530](../../packages/daemon/src/drivers/core/drivers-core.test.ts#L530) PermissionBroker persists to SQLite, emits EventEnvelopeSchema-valid events, enforces atomic single-winner resolve, narrow allow_session cache & closed-DB safety
- [L720](../../packages/daemon/src/drivers/core/drivers-core.test.ts#L720) McpPermissionServer enforces session token isolation, works with official MCP SDK Client, supports concurrent calls, socket disconnect expiry & Web-Standard handler
- [L1001](../../packages/daemon/src/drivers/core/drivers-core.test.ts#L1001) Iteration 2 regressions: checks Edit/Bash cwd boundaries, fixes Git subdir evaluatePostTurnAllowPaths, hardens sanitizePlainJson & AsyncEventQueue, classifies UsageLimitExceeded, narrows rawInput grantKey, and aligns Allow header
- [L1270](../../packages/daemon/src/drivers/core/drivers-core.test.ts#L1270) Iteration 3 regressions: live McpPermissionServer+PermissionBroker grant key isolation (Probes A-D), and evaluatePostTurnAllowPaths with bound/wrapped SandboxMounter.verifyAllowPaths
- [L1611](../../packages/daemon/src/drivers/core/drivers-core.test.ts#L1611) Iteration 4 regressions: live /mcp cwd symlink retargeting, and legacy 3-arg/minimal-mock post-turn symlink guards
- [L1985](../../packages/daemon/src/drivers/core/drivers-core.test.ts#L1985) Iteration 5 regressions: R4-MINOR-1 intermediate symlink walk, and universal grant-key path canonicalization (R5-G1..G8)
- [L2501](../../packages/daemon/src/drivers/core/drivers-core.test.ts#L2501) Iteration 6 regressions (F14 PermissionBroker): zero-DB-migration T0->T1 DB-fallback TOCTOU immunity, forgery resistance, custom grantKey parity, read-surface hygiene, and legacy row compatibility (R6-DB1..R6-DB12)
- [L3491](../../packages/daemon/src/drivers/core/drivers-core.test.ts#L3491) Iteration 10 regressions (F14 permission-policy): raw path identity at the policy boundary (authoritative rawInput, benign patch grammar preserved)
- [L3601](../../packages/daemon/src/drivers/core/drivers-core.test.ts#L3601) Iteration 10 regressions (F14 trust-guard): live authenticated /mcp tools/call forwards original input only for unambiguous raw path operands (no targetPaths override)
- [L3847](../../packages/daemon/src/drivers/core/drivers-core.test.ts#L3847) Iteration 11 regression (R11a): no-trustContext MCP session denies ambiguous raw path operands before approval and never reuses a live normalized session grant
- [L3906](../../packages/daemon/src/drivers/core/drivers-core.test.ts#L3906) Iteration 11 regression (R11b): no-trustContext MCP session routes benign path operands to interactive approval and approves end-to-end

## packages/daemon/src/drivers/core/fake-cli-harness-m4.test.ts

[fake-cli-harness-m4.test.ts](../../packages/daemon/src/drivers/core/fake-cli-harness-m4.test.ts) · `node --test packages/daemon/dist/drivers/core/fake-cli-harness-m4.test.js`

- [L49](../../packages/daemon/src/drivers/core/fake-cli-harness-m4.test.ts#L49) preserves Wave 1 11-scenario SCENARIO_NAMES and exports additive M4_SCENARIO_NAMES
- [L64](../../packages/daemon/src/drivers/core/fake-cli-harness-m4.test.ts#L64) [scenario:stale-session] fails cleanly on resume/pre-existing session and succeeds fresh across all 4 drivers
- [L240](../../packages/daemon/src/drivers/core/fake-cli-harness-m4.test.ts#L240) [scenario:group-route] and [scenario:extract-requirement-card] emit valid schema JSON across all 4 drivers without altering default happy-chat

## packages/daemon/src/drivers/core/fake-cli-harness-m5.test.ts

[fake-cli-harness-m5.test.ts](../../packages/daemon/src/drivers/core/fake-cli-harness-m5.test.ts) · `node --test packages/daemon/dist/drivers/core/fake-cli-harness-m5.test.js`

- [L169](../../packages/daemon/src/drivers/core/fake-cli-harness-m5.test.ts#L169) preserves SCENARIO_NAMES (11) & M4_SCENARIO_NAMES (3), exports M5_SCENARIO_NAMES (3), and maintains harness file hygiene
- [L229](../../packages/daemon/src/drivers/core/fake-cli-harness-m5.test.ts#L229) mcp-http-client resolves mcp-config.json, CODEX_HOME/config.toml, and OPENCODE_CONFIG and calls /mcp tools
- [L355](../../packages/daemon/src/drivers/core/fake-cli-harness-m5.test.ts#L355) [scenario:planner-mcp] executes real /mcp planner tools via fake-claude, fake-codex, and fake-opencode
- [L530](../../packages/daemon/src/drivers/core/fake-cli-harness-m5.test.ts#L530) [scenario:worktree-edit] and [scenario:allow-paths-violation] work safely across all 4 drivers

## packages/daemon/src/drivers/core/fake-cli-harness.test.ts

[fake-cli-harness.test.ts](../../packages/daemon/src/drivers/core/fake-cli-harness.test.ts) · `node --test packages/daemon/dist/drivers/core/fake-cli-harness.test.js`

- [L127](../../packages/daemon/src/drivers/core/fake-cli-harness.test.ts#L127) enforces static hygiene (0755/0644 modes, LF endings, zero node:sqlite / external imports) and direct --version / --list-models
- [L184](../../packages/daemon/src/drivers/core/fake-cli-harness.test.ts#L184) executes live fake-claude <-> McpPermissionServer <-> PermissionBroker <-> SqliteStore round-trip (allow_once, allow_session cache hit, deny) plus all stream-json scenarios
- [L434](../../packages/daemon/src/drivers/core/fake-cli-harness.test.ts#L434) executes live fake-codex app-server (JSON-RPC quota, approval, interrupt, resume-memory) and exec [resume] --json
- [L597](../../packages/daemon/src/drivers/core/fake-cli-harness.test.ts#L597) executes live fake-opencode serve (Basic Auth, SSE /event, permission-hang resolve, /abort, resume-memory) and run --format json (opencode-no-step-finish)
- [L782](../../packages/daemon/src/drivers/core/fake-cli-harness.test.ts#L782) executes live fake-pi --mode json --session (resume-memory, --tools/--no-tools, exit0-error) and verifies orphan-grandchild & >64KiB malformed-jsonl with M2 ProcessSupervisor
- [L942](../../packages/daemon/src/drivers/core/fake-cli-harness.test.ts#L942) executes the complete 4 CLIs × 11 scenarios live matrix with zero stderr on normal scenarios and zero repo pollution
- [L1083](../../packages/daemon/src/drivers/core/fake-cli-harness.test.ts#L1083) Iteration 2 regressions: hardens fake-opencode serve, auto-recalls resume-memory without marker across all 4 CLIs, fixes orphan-grandchild delayMs order, exec resume parsing, --flag=value, SIGTERM exit, empty fake-pi session, split UTF-8 SSE, permission-hang interrupt result, codex stdin-EOF & per-thread interrupt, and scenario edge formats
- [L1704](../../packages/daemon/src/drivers/core/fake-cli-harness.test.ts#L1704) Iteration 3 regressions: enforces per-CLI VALUE_FLAGS allowlist (--flag=val / -- / expectValueNext), zero-TOCTOU atomic fake-opencode permission reply/abort, V1 cross-session isolation, and non-plain-object JSON body normalization
- [L2170](../../packages/daemon/src/drivers/core/fake-cli-harness.test.ts#L2170) Iteration 4 regression (Advisory A-1): fake-opencode serve returns 401 unauthenticated and clean 400 authenticated on malformed protocol-relative URLs (//%ZZ, //[/session) with 0 stderr
- [L2253](../../packages/daemon/src/drivers/core/fake-cli-harness.test.ts#L2253) Iteration 5 regressions (Advisory A-2): fake-codex, fake-claude/mcp-http-client, and scenario-controller stay crash-free with 0 stderr bytes on poisoned non-string/non-number objects

## packages/daemon/src/drivers/core/mcp-permission-server-m5.test.ts

[mcp-permission-server-m5.test.ts](../../packages/daemon/src/drivers/core/mcp-permission-server-m5.test.ts) · `node --test packages/daemon/dist/drivers/core/mcp-permission-server-m5.test.js`

- [L189](../../packages/daemon/src/drivers/core/mcp-permission-server-m5.test.ts#L189) registers 7 Planner tools ONLY for planner sessions, forwards validated input + session, sets scopes, and returns isError on domain error

## packages/daemon/src/drivers/core/permission-policy.test.ts

[permission-policy.test.ts](../../packages/daemon/src/drivers/core/permission-policy.test.ts) · `node --test packages/daemon/dist/drivers/core/permission-policy.test.js`

- [L19](../../packages/daemon/src/drivers/core/permission-policy.test.ts#L19) confirms trust-guard.ts is deleted from src/drivers/core
- [L24](../../packages/daemon/src/drivers/core/permission-policy.test.ts#L24) allows Windows D:\project\... paths inside cwd in sandbox_smart and full_trust without POSIX startsWith("/") assumptions
- [L69](../../packages/daemon/src/drivers/core/permission-policy.test.ts#L69) strict mode passes all native CLI tool requests through as ask and allows only allowedMcpTools
- [L122](../../packages/daemon/src/drivers/core/permission-policy.test.ts#L122) sandbox_smart allows shell commands (git push, pnpm test, etc.) without POSIX shell AST parsing
- [L140](../../packages/daemon/src/drivers/core/permission-policy.test.ts#L140) enforces hard boundaries (.git/config, readOnly, disableAllTools, workspaceBound: false, ambiguous operands) across all trust modes
- [L244](../../packages/daemon/src/drivers/core/permission-policy.test.ts#L244) catches symlink/junction escapes inside an existing workspace directory on disk

## packages/daemon/src/drivers/core/phase1-persistent-and-bridge.test.ts

[phase1-persistent-and-bridge.test.ts](../../packages/daemon/src/drivers/core/phase1-persistent-and-bridge.test.ts) · `node --test packages/daemon/dist/drivers/core/phase1-persistent-and-bridge.test.js`

- [L55](../../packages/daemon/src/drivers/core/phase1-persistent-and-bridge.test.ts#L55) mcp-stdio-bridge.mjs stays <100 lines and forwards initialize, tools/list, planner tools, and approve_tool over stdio
- [L230](../../packages/daemon/src/drivers/core/phase1-persistent-and-bridge.test.ts#L230) sandbox MCP config generates stdio bridge entries when daemonMcpTransport=stdio and uses developer_instructions for Codex
- [L284](../../packages/daemon/src/drivers/core/phase1-persistent-and-bridge.test.ts#L284) ClaudeCodeDriver persistentSessionPool reuses PID across turns, rotates immutable logs, handles disposeSession + cold --resume, and respawns after SIGKILL
- [L377](../../packages/daemon/src/drivers/core/phase1-persistent-and-bridge.test.ts#L377) CodexDriver persistentSessionPool reuses app-server PID across turns, rotates logs, respawns on crash, and probe() discovers models
- [L461](../../packages/daemon/src/drivers/core/phase1-persistent-and-bridge.test.ts#L461) OpenCodeDriver persistentSessionPool reuses opencode serve PID across turns, omits trailing - in buildRunArgs, and forwards model
- [L527](../../packages/daemon/src/drivers/core/phase1-persistent-and-bridge.test.ts#L527) protocol parsers handle real-CLI frames (Claude assistant.thinking, Codex textDelta/item.completed/exec tools, OpenCode session.status)
- [L643](../../packages/daemon/src/drivers/core/phase1-persistent-and-bridge.test.ts#L643) PiDriver probes --help once per binary and omits unsupported flags (--no-mcp, -nc) on Pi 0.x CLIs

## packages/daemon/src/drivers/opencode/opencode-driver.test.ts

[opencode-driver.test.ts](../../packages/daemon/src/drivers/opencode/opencode-driver.test.ts) · `node --test packages/daemon/dist/drivers/opencode/opencode-driver.test.js`

- [L65](../../packages/daemon/src/drivers/opencode/opencode-driver.test.ts#L65) happy-chat: turn_started, thinking, text, usage 105/38/12/10 cost 0.0018, turn_completed stop stop; git clean; serve reaped
- [L96](../../packages/daemon/src/drivers/opencode/opencode-driver.test.ts#L96) W2 B1 live-secret lifecycle: the serve password is registered while the serve client lives and unregistered after the turn (size back to 0)
- [L141](../../packages/daemon/src/drivers/opencode/opencode-driver.test.ts#L141) happy-tools: read tool lifecycle; rawPointer resolves to a real normalized driver frame in driver-events.jsonl
- [L180](../../packages/daemon/src/drivers/opencode/opencode-driver.test.ts#L180) permission-hang allow_once: permission_requested/resolved, reply once, executed tool, Approved (once) text
- [L212](../../packages/daemon/src/drivers/opencode/opencode-driver.test.ts#L212) permission-hang deny: tool error + Permission rejected text; turn still completed
- [L239](../../packages/daemon/src/drivers/opencode/opencode-driver.test.ts#L239) allow_session cache: second turn replies always with no new permission_requested (200 from /permission reply)
- [L267](../../packages/daemon/src/drivers/opencode/opencode-driver.test.ts#L267) trust policy: full_trust auto-allows (reply once), readOnly auto-denies (reply reject) — no broker rows
- [L292](../../packages/daemon/src/drivers/opencode/opencode-driver.test.ts#L292) resume-memory across a NEW serve process: GET /session/:id recalls OPEN-42
- [L315](../../packages/daemon/src/drivers/opencode/opencode-driver.test.ts#L315) rate-limit: session.error RateLimitError 429 -> failed rate_limited
- [L332](../../packages/daemon/src/drivers/opencode/opencode-driver.test.ts#L332) exit0-error (serve): session.error UnknownError -> failed error
- [L347](../../packages/daemon/src/drivers/opencode/opencode-driver.test.ts#L347) no step-finish: turn_completed with stopReason undefined and no usage
- [L365](../../packages/daemon/src/drivers/opencode/opencode-driver.test.ts#L365) malformed-jsonl SSE: giant frame split across TCP chunks parsed intact into one text_delta
- [L384](../../packages/daemon/src/drivers/opencode/opencode-driver.test.ts#L384) crash: serve dies mid-turn -> failed error with exitCode 1 and stderr in message
- [L401](../../packages/daemon/src/drivers/opencode/opencode-driver.test.ts#L401) hang + abort: POST /abort -> MessageAbortedError -> aborted; serve stopped
- [L426](../../packages/daemon/src/drivers/opencode/opencode-driver.test.ts#L426) timeoutMs: timed_out and serve reaped
- [L441](../../packages/daemon/src/drivers/opencode/opencode-driver.test.ts#L441) orphan-grandchild: natural completion reaps the detached grandchild (F6 contract); abort reaps it too
- [L497](../../packages/daemon/src/drivers/opencode/opencode-driver.test.ts#L497) binary-missing: probe installed:false; startTurn failed "not found" exitCode null; exactly one spawn
- [L519](../../packages/daemon/src/drivers/opencode/opencode-driver.test.ts#L519) -prefix native session id and bad sessionId rejected synchronously before spawn
- [L533](../../packages/daemon/src/drivers/opencode/opencode-driver.test.ts#L533) signal abort before spawn -> aborted with no process
- [L551](../../packages/daemon/src/drivers/opencode/opencode-driver.test.ts#L551) out-of-scope edits: real mounter subclass with forced verification failure -> failed error + outOfScopePaths
- [L575](../../packages/daemon/src/drivers/opencode/opencode-driver.test.ts#L575) allow_paths post-turn: explicit allowPaths:[] happy turn has no outOfScopePaths; git stays clean
- [L589](../../packages/daemon/src/drivers/opencode/opencode-driver.test.ts#L589) probe: version 1.2.0; authStatus authenticated when isolated HOME auth.json exists
- [L611](../../packages/daemon/src/drivers/opencode/opencode-driver.test.ts#L611) mode:"run" forced: argv run --format json - , prompt via stdin; completed with usage
- [L631](../../packages/daemon/src/drivers/opencode/opencode-driver.test.ts#L631) mode:"run" resume: --session <id> recalls memory; argv asserted
- [L649](../../packages/daemon/src/drivers/opencode/opencode-driver.test.ts#L649) mode:"run" opencode-no-step-finish -> completed with stopReason undefined; exit0-error -> failed exitCode 0; rate-limit -> rate_limited
- [L678](../../packages/daemon/src/drivers/opencode/opencode-driver.test.ts#L678) mode:"run" hang + abort -> aborted; malformed-jsonl giant text intact
- [L707](../../packages/daemon/src/drivers/opencode/opencode-driver.test.ts#L707) mode:"run" orphan-grandchild: natural exit reaps the detached grandchild (F6 contract); abort reaps it too
- [L763](../../packages/daemon/src/drivers/opencode/opencode-driver.test.ts#L763) auto-fallback: wrapper exiting 1 on serve -> run fallback completes
- [L796](../../packages/daemon/src/drivers/opencode/opencode-driver.test.ts#L796) serve-only mode: serve exit 1 -> failed error, no fallback spawn
- [L822](../../packages/daemon/src/drivers/opencode/opencode-driver.test.ts#L822) M6 onProcessSpawned: serve reports <runId>_serve live; run mode reports runId; auto-fallback last call is durable; spawn failure never fires
- [L877](../../packages/daemon/src/drivers/opencode/opencode-driver.test.ts#L877) M6 onProcessSpawned: auto-fallback fires for BOTH spawns (serve then durable run); missing binary never fires
- [L926](../../packages/daemon/src/drivers/opencode/opencode-driver.test.ts#L926) M6 T3-16 probe existence: nonexistent override → installed:false + executablePath:null + error; found override → real path
- [L947](../../packages/daemon/src/drivers/opencode/opencode-driver.test.ts#L947) resolvePermission unknown id rejects; disposeSession drains pending
- [L964](../../packages/daemon/src/drivers/opencode/opencode-driver.test.ts#L964) describeOpenCodeBinaryMissing and DriverFrameLog offsets are real
- [L968](../../packages/daemon/src/drivers/opencode/opencode-driver.test.ts#L968) DriverFrameLog: appends one JSON line per frame with exact offsets, 0600 file, derived <logsDir>/<runId> dir
- [L1002](../../packages/daemon/src/drivers/opencode/opencode-driver.test.ts#L1002) DriverFrameLog.open derives <logsDir>/<runId> from the serve log basename even when logsDir contains _serve segments
- [L1030](../../packages/daemon/src/drivers/opencode/opencode-driver.test.ts#L1030) W2 R3 regression: DriverFrameLog.open EEXIST after client.start() disposes serve client, retires live secret, and emits turn_failed
- [L1059](../../packages/daemon/src/drivers/opencode/opencode-driver.test.ts#L1059) AUD-P0-04 & AUD-P0-05: stale resume returns 404 without fallback and permission.asked extracts metadata.filepath for TrustGuard
- [L1140](../../packages/daemon/src/drivers/opencode/opencode-driver.test.ts#L1140) AUD-P0-02/AUD-P0-05 regression: trimmed metadata.filePath does not mask untrimmed metadata.filepath from Layer 0
- [L1276](../../packages/daemon/src/drivers/opencode/opencode-driver.test.ts#L1276) AUD-P0-05 BUG 4 regression: external_directory asks broker under full_trust and denies .git or whitespace-padded patterns
- [L1540](../../packages/daemon/src/drivers/opencode/opencode-driver.test.ts#L1540) splitOpenCodeModelVariant strips #variant before parseOpenCodeModelRef and buildRunArgs omits --variant when undefined
- [L1578](../../packages/daemon/src/drivers/opencode/opencode-driver.test.ts#L1578) serve mode midflight-steer absorbs abort/idle and delivers steered promptAsync; run fallback throws SteerFallbackError
- [L1644](../../packages/daemon/src/drivers/opencode/opencode-driver.test.ts#L1644) serve mode midflight-steer absorbs delayed trailing session.idle (80ms after MessageAbortedError) before dispatching steered promptAsync

## packages/daemon/src/drivers/opencode/opencode-run-parser.test.ts

[opencode-run-parser.test.ts](../../packages/daemon/src/drivers/opencode/opencode-run-parser.test.ts) · `node --test packages/daemon/dist/drivers/opencode/opencode-run-parser.test.js`

- [L11](../../packages/daemon/src/drivers/opencode/opencode-run-parser.test.ts#L11) parses happy-chat (step_start -> text -> step_finish) with session id, usage and stopReason
- [L29](../../packages/daemon/src/drivers/opencode/opencode-run-parser.test.ts#L29) tool_use emits tool_call_started + tool_call_finished with the same frame pointer
- [L47](../../packages/daemon/src/drivers/opencode/opencode-run-parser.test.ts#L47) opencode-no-step-finish: text then exit -> terminal stays null and stopReason is undefined (driver reports completed)
- [L57](../../packages/daemon/src/drivers/opencode/opencode-run-parser.test.ts#L57) exit0-error: error line sets terminal=failed with name/message and no status code
- [L68](../../packages/daemon/src/drivers/opencode/opencode-run-parser.test.ts#L68) rate-limit: error line carries statusCode 429
- [L78](../../packages/daemon/src/drivers/opencode/opencode-run-parser.test.ts#L78) malformed-jsonl: stray/broken/empty lines ignored; 96 KiB text intact
- [L88](../../packages/daemon/src/drivers/opencode/opencode-run-parser.test.ts#L88) ignores non-object JSON and unknown line types; parseOpenCodeJsonLine is tolerant

## packages/daemon/src/drivers/opencode/opencode-serve-client.test.ts

[opencode-serve-client.test.ts](../../packages/daemon/src/drivers/opencode/opencode-serve-client.test.ts) · `node --test packages/daemon/dist/drivers/opencode/opencode-serve-client.test.js`

- [L36](../../packages/daemon/src/drivers/opencode/opencode-serve-client.test.ts#L36) start parses the listening line; health requires the per-process Basic Auth password; createSession + prompt_async + SSE
- [L94](../../packages/daemon/src/drivers/opencode/opencode-serve-client.test.ts#L94) permission flow via /permission/<id>/reply: once, always, reject; 404 for unknown id
- [L121](../../packages/daemon/src/drivers/opencode/opencode-serve-client.test.ts#L121) READY_TIMEOUT when serve never prints a listening line; PROCESS_EXITED when serve exits 1
- [L155](../../packages/daemon/src/drivers/opencode/opencode-serve-client.test.ts#L155) ready-line regex matches exactly the fake format; generatePassword is fresh and url-safe

## packages/daemon/src/drivers/opencode/opencode-sse-mapper.test.ts

[opencode-sse-mapper.test.ts](../../packages/daemon/src/drivers/opencode/opencode-sse-mapper.test.ts) · `node --test packages/daemon/dist/drivers/opencode/opencode-sse-mapper.test.js`

- [L29](../../packages/daemon/src/drivers/opencode/opencode-sse-mapper.test.ts#L29) maps reasoning/text/step-finish/tool parts with the provided rawPointer and usage fields
- [L79](../../packages/daemon/src/drivers/opencode/opencode-sse-mapper.test.ts#L79) step-finish surfaces the part reason as stopReason on the events result (no-step-finish parts carry none)
- [L111](../../packages/daemon/src/drivers/opencode/opencode-sse-mapper.test.ts#L111) maps terminal events: session.idle, session.error (RateLimitError 429 / UnknownError), MessageAbortedError -> aborted
- [L121](../../packages/daemon/src/drivers/opencode/opencode-sse-mapper.test.ts#L121) maps permission.asked into a record; ignores server.connected / session.status / permission.replied
- [L149](../../packages/daemon/src/drivers/opencode/opencode-sse-mapper.test.ts#L149) filters events for other sessions and until a session filter is set
- [L156](../../packages/daemon/src/drivers/opencode/opencode-sse-mapper.test.ts#L156) ignores malformed events and unknown types
- [L164](../../packages/daemon/src/drivers/opencode/opencode-sse-mapper.test.ts#L164) toOpenCodeReply / fromOpenCodeReply round-trip
- [L174](../../packages/daemon/src/drivers/opencode/opencode-sse-mapper.test.ts#L174) AUD-P0-05: extracts targetPaths from metadata.filepath and non-bash patterns without polluting command
- [L189](../../packages/daemon/src/drivers/opencode/opencode-sse-mapper.test.ts#L189) AUD-P1-13: maps message.part.delta incrementally and deduplicates repeated/final message.part.updated snapshots

## packages/daemon/src/drivers/opencode/sse-parser.test.ts

[sse-parser.test.ts](../../packages/daemon/src/drivers/opencode/sse-parser.test.ts) · `node --test packages/daemon/dist/drivers/opencode/sse-parser.test.js`

- [L6](../../packages/daemon/src/drivers/opencode/sse-parser.test.ts#L6) parses single-line data frames separated by blank lines (LF and CRLF)
- [L15](../../packages/daemon/src/drivers/opencode/sse-parser.test.ts#L15) handles arbitrary chunk splits without losing bytes
- [L26](../../packages/daemon/src/drivers/opencode/sse-parser.test.ts#L26) parses a giant (>64 KiB) frame split across many chunks intact
- [L44](../../packages/daemon/src/drivers/opencode/sse-parser.test.ts#L44) supports event:, id:, multi-line data, comments (keepalive) and retry: fields
- [L52](../../packages/daemon/src/drivers/opencode/sse-parser.test.ts#L52) end() flushes a trailing frame without a final blank line and is safe to call twice
- [L60](../../packages/daemon/src/drivers/opencode/sse-parser.test.ts#L60) ignores frames without data and tolerates malformed lines; parseSseJson returns null for invalid payloads
- [L76](../../packages/daemon/src/drivers/opencode/sse-parser.test.ts#L76) treats a colon-less line as a field with an empty value (SSE spec): data dispatches, event resets, id clears
- [L91](../../packages/daemon/src/drivers/opencode/sse-parser.test.ts#L91) drops an oversized incomplete buffer instead of growing unbounded

## packages/daemon/src/drivers/pi/pi-abort-race.test.ts

[pi-abort-race.test.ts](../../packages/daemon/src/drivers/pi/pi-abort-race.test.ts) · `node --test packages/daemon/dist/drivers/pi/pi-abort-race.test.js`

- [L155](../../packages/daemon/src/drivers/pi/pi-abort-race.test.ts#L155) `abort scheduled ${schedule} after startTurn → aborted, one terminal, no spawn`
- [L188](../../packages/daemon/src/drivers/pi/pi-abort-race.test.ts#L188) `E8: abort ${abortDelayMs}ms into a 150ms spawn window → aborted, child reaped, no unit, second abort + disposeSession settle`
- [L222](../../packages/daemon/src/drivers/pi/pi-abort-race.test.ts#L222) E8: disposeSession during the delayed spawn window terminates the turn (not a no-op)
- [L243](../../packages/daemon/src/drivers/pi/pi-abort-race.test.ts#L243) E8: external AbortSignal fired inside the delayed spawn window → aborted (same path as abort())
- [L260](../../packages/daemon/src/drivers/pi/pi-abort-race.test.ts#L260) same-tick external AbortSignal → aborted, no spawn, no unit
- [L277](../../packages/daemon/src/drivers/pi/pi-abort-race.test.ts#L277) already-aborted signal → ZERO spawns, ZERO session-dir setup even WITHOUT a mounter
- [L301](../../packages/daemon/src/drivers/pi/pi-abort-race.test.ts#L301) no mounter seam → abort before the spawn is honest spawn-then-stop (one child, stopped, reaped)
- [L321](../../packages/daemon/src/drivers/pi/pi-abort-race.test.ts#L321) abort while captureWorkspaceBaseline is slow → aborted WITHOUT spawning
- [L340](../../packages/daemon/src/drivers/pi/pi-abort-race.test.ts#L340) pre-aborted signal → aborted without spawning; a later abort() is a settled no-op
- [L357](../../packages/daemon/src/drivers/pi/pi-abort-race.test.ts#L357) abort mid-turn with a pending broker request → aborted, request expired, child reaped
- [L400](../../packages/daemon/src/drivers/pi/pi-abort-race.test.ts#L400) abort after completion is an idempotent no-op (one terminal, completed result kept)

## packages/daemon/src/drivers/pi/pi-driver.test.ts

[pi-driver.test.ts](../../packages/daemon/src/drivers/pi/pi-driver.test.ts) · `node --test packages/daemon/dist/drivers/pi/pi-driver.test.js`

- [L55](../../packages/daemon/src/drivers/pi/pi-driver.test.ts#L55) probe: installed/version/models superset/credentialSource; custom models.json + auth.json → authenticated
- [L86](../../packages/daemon/src/drivers/pi/pi-driver.test.ts#L86) probe: missing binary → installed:false, null version, empty models
- [L100](../../packages/daemon/src/drivers/pi/pi-driver.test.ts#L100) happy-chat: exact sequence, session file 0600 in 0700 dir, header id === nativeSessionId, argv/env exact
- [L151](../../packages/daemon/src/drivers/pi/pi-driver.test.ts#L151) happy-tools (readOnly): --tools read,grep,find,ls + tool events in order with rawPointer
- [L186](../../packages/daemon/src/drivers/pi/pi-driver.test.ts#L186) disableAllTools → --no-tools, zero tool events; workspaceBound:false → --no-tools
- [L206](../../packages/daemon/src/drivers/pi/pi-driver.test.ts#L206) permission-hang: Pi never suspends → no permission_requested; resolvePermission on unknown id is a no-op
- [L223](../../packages/daemon/src/drivers/pi/pi-driver.test.ts#L223) resume-memory over 3 turns: same --session path, header id stable, recall works; resume id never on argv
- [L249](../../packages/daemon/src/drivers/pi/pi-driver.test.ts#L249) rate-limit → failed/rate_limited, exit 1, stopReason error
- [L267](../../packages/daemon/src/drivers/pi/pi-driver.test.ts#L267) exit0-error → failed/error with exit 0, no turn_completed, no usage event
- [L285](../../packages/daemon/src/drivers/pi/pi-driver.test.ts#L285) missing/unsafe session id (pre-seeded "-bad" header) → failed/error with exact message, nativeSessionId null
- [L305](../../packages/daemon/src/drivers/pi/pi-driver.test.ts#L305) orphan-grandchild: abort → grandchild reaped; turn aborted (backend forced, no systemd unit name)
- [L346](../../packages/daemon/src/drivers/pi/pi-driver.test.ts#L346) hang + abort → aborted
- [L367](../../packages/daemon/src/drivers/pi/pi-driver.test.ts#L367) malformed-jsonl: junk → zero events; giant delta intact; types exactly [turn_started, text_delta, usage_updated, turn_completed]
- [L383](../../packages/daemon/src/drivers/pi/pi-driver.test.ts#L383) crash → failed/error exit 1 with stderr tail
- [L399](../../packages/daemon/src/drivers/pi/pi-driver.test.ts#L399) timeout (800ms) → timed_out; timeoutMs forwarded
- [L412](../../packages/daemon/src/drivers/pi/pi-driver.test.ts#L412) invalid ids → sync InvalidSessionIdError before spawn; no sandboxDir/env.PI_CODING_AGENT_DIR → clear Error; resolvePiSessionPath
- [L458](../../packages/daemon/src/drivers/pi/pi-driver.test.ts#L458) argv & env exact via buildPiTurnPlan: model / systemPrompt / tools flags / "--" positional / PI_CODING_AGENT_DIR forced
- [L487](../../packages/daemon/src/drivers/pi/pi-driver.test.ts#L487) out-of-scope (structural mounter stub) → failed/error with outOfScopePaths
- [L505](../../packages/daemon/src/drivers/pi/pi-driver.test.ts#L505) cwd-less request falls back to sandboxDir cwd: Pi session-state write under pi-agent/ is NOT out-of-scope (real mounter)
- [L529](../../packages/daemon/src/drivers/pi/pi-driver.test.ts#L529) cwd-less fallback still fails on REAL out-of-scope edits next to pi-agent/ (real mounter)
- [L555](../../packages/daemon/src/drivers/pi/pi-driver.test.ts#L555) cwd-less fallback: real verifier sees a rogue edit written DURING the turn (baseline → edit → verify order asserted)
- [L595](../../packages/daemon/src/drivers/pi/pi-driver.test.ts#L595) filterPiSessionStatePaths: only agent-dir-internal paths are exempt, and only when the dir is inside cwd
- [L614](../../packages/daemon/src/drivers/pi/pi-driver.test.ts#L614) signal: pre-aborted → no spawn & aborted; mid-turn abort → aborted
- [L644](../../packages/daemon/src/drivers/pi/pi-driver.test.ts#L644) disposeSession aborts in-flight turn
- [L663](../../packages/daemon/src/drivers/pi/pi-driver.test.ts#L663) disposeSession(session-A) does NOT abort an active in-flight run on session-B
- [L722](../../packages/daemon/src/drivers/pi/pi-driver.test.ts#L722) M6 onProcessSpawned: live identity (runId + handle logPath/stderrPath) reported before the turn ends; spawn failure never fires it
- [L772](../../packages/daemon/src/drivers/pi/pi-driver.test.ts#L772) M6 turn_started ordering: first turn_started is observable only AFTER the spawn was issued (running ⇒ process exists)
- [L806](../../packages/daemon/src/drivers/pi/pi-driver.test.ts#L806) M6 F19: agent_end stopReason "length" (truncated output, exit 0) → failed/error, no turn_completed, one turn_failed
- [L849](../../packages/daemon/src/drivers/pi/pi-driver.test.ts#L849) M6 T3-16 probe existence: nonexistent override → installed:false + executablePath:null + error; found override → real path
- [L868](../../packages/daemon/src/drivers/pi/pi-driver.test.ts#L868) M6 phantom-id: ENOENT spawn failure ⇒ result processRunId/logPath/stderrPath all null (no fabricated runId)
- [L894](../../packages/daemon/src/drivers/pi/pi-driver.test.ts#L894) M6 P6b: padded/mixed-case stopReason variants hit the same gates (length/error ⇒ failed, abort forms ⇒ aborted, benign stop ⇒ completed)
- [L950](../../packages/daemon/src/drivers/pi/pi-driver.test.ts#L950) AUD-P0-07 & AUD-P1-14: delivers @-prefixed prompts via stdin and parses multi-column --list-models tables
- [L1019](../../packages/daemon/src/drivers/pi/pi-driver.test.ts#L1019) zero repo pollution invariant on a pristine harness repo
- [L1029](../../packages/daemon/src/drivers/pi/pi-driver.test.ts#L1029) M2 reasoningEffort -> --thinking pass-through (omitted when undefined), steer omitted, and midflight-steer abort+resume

## packages/daemon/src/drivers/pi/pi-error-fidelity.test.ts

[pi-error-fidelity.test.ts](../../packages/daemon/src/drivers/pi/pi-error-fidelity.test.ts) · `node --test packages/daemon/dist/drivers/pi/pi-error-fidelity.test.js`

- [L68](../../packages/daemon/src/drivers/pi/pi-error-fidelity.test.ts#L68) (a) systemd spawn refusal (exit 1, zero output) → real stderr in message, NOT the session-id symptom
- [L89](../../packages/daemon/src/drivers/pi/pi-error-fidelity.test.ts#L89) (b) mid-turn rate-limit (exit 1 WITH structured agent_end) keeps the EXACT clean diagnostic
- [L106](../../packages/daemon/src/drivers/pi/pi-error-fidelity.test.ts#L106) (b2) mid-turn crash → EXACT stderr-tail diagnostic (no startup-failure prefix)
- [L121](../../packages/daemon/src/drivers/pi/pi-error-fidelity.test.ts#L121) (b3) exit-0 assistant error → EXACT structured diagnostic
- [L135](../../packages/daemon/src/drivers/pi/pi-error-fidelity.test.ts#L135) (c) exit 0 with agent_end but unsafe session header → genuine F19 missing-session-id message
- [L154](../../packages/daemon/src/drivers/pi/pi-error-fidelity.test.ts#L154) (d) garbage stdout + exit 1 + NO session header → real stderr surfaced (fact-based gate, not "any output")

## packages/daemon/src/drivers/pi/pi-stream-parser.test.ts

[pi-stream-parser.test.ts](../../packages/daemon/src/drivers/pi/pi-stream-parser.test.ts) · `node --test packages/daemon/dist/drivers/pi/pi-stream-parser.test.js`

- [L35](../../packages/daemon/src/drivers/pi/pi-stream-parser.test.ts#L35) session header records id (no event) and nativeSessionId sanitizes it
- [L48](../../packages/daemon/src/drivers/pi/pi-stream-parser.test.ts#L48) agent_start / turn_start / message_start / message_end emit nothing
- [L61](../../packages/daemon/src/drivers/pi/pi-stream-parser.test.ts#L61) message_update thinking_delta / text_delta → events in order; text accumulates; empty delta ignored
- [L77](../../packages/daemon/src/drivers/pi/pi-stream-parser.test.ts#L77) tool_execution_start/update/end → started / updated(outputDelta) / finished(output,isError) with categories
- [L109](../../packages/daemon/src/drivers/pi/pi-stream-parser.test.ts#L109) turn_end records usage/stopReason; agent_end overrides stop reason; usage emitted exactly once via usage()
- [L122](../../packages/daemon/src/drivers/pi/pi-stream-parser.test.ts#L122) exit0-error shape: stopReason error + errorMessage with usage present
- [L132](../../packages/daemon/src/drivers/pi/pi-stream-parser.test.ts#L132) rate-limit shape: errorMessage is rate-limit text
- [L140](../../packages/daemon/src/drivers/pi/pi-stream-parser.test.ts#L140) turn_end without a message (crash before assistant close) leaves usage null and sawAgentEnd false
- [L148](../../packages/daemon/src/drivers/pi/pi-stream-parser.test.ts#L148) malformed lines (junk, unterminated, blank, oversized) produce ZERO events and are counted
- [L157](../../packages/daemon/src/drivers/pi/pi-stream-parser.test.ts#L157) giant (> 64 KiB) text_delta survives intact
- [L167](../../packages/daemon/src/drivers/pi/pi-stream-parser.test.ts#L167) usageFromPiMessage: input/output required; cacheRead/cost optional; garbage → null
- [L176](../../packages/daemon/src/drivers/pi/pi-stream-parser.test.ts#L176) unknown types are ignored silently

## packages/daemon/src/group/envelope-router.test.ts

[envelope-router.test.ts](../../packages/daemon/src/group/envelope-router.test.ts) · `node --test packages/daemon/dist/group/envelope-router.test.js`

- [L162](../../packages/daemon/src/group/envelope-router.test.ts#L162) parseAgentMentions handles @id, @"displayName", @displayName longest-first, boundaries, enabled filter, and deduplication
- [L190](../../packages/daemon/src/group/envelope-router.test.ts#L190) buildGroupSessionId returns deterministic SafeSessionId and hashes over-256-char combinations
- [L204](../../packages/daemon/src/group/envelope-router.test.ts#L204) buildRoomSystemInstructions includes mode directives, scenario, roster, director rule, anti-impersonation, and repo boundary
- [L243](../../packages/daemon/src/group/envelope-router.test.ts#L243) buildDeltaTranscript formats all sender types and extractInspectedFiles collapses read/search paths normalized to repoPath
- [L350](../../packages/daemon/src/group/envelope-router.test.ts#L350) DeltaEnvelopeRunner delivers strictly incremental deltas after last_seen_msg_id and persists metadata
- [L588](../../packages/daemon/src/group/envelope-router.test.ts#L588) DeltaEnvelopeRunner recovers once from stale cli_session_id and Pi session.jsonl via fake CLIs, rebuilding full transcript
- [L846](../../packages/daemon/src/group/envelope-router.test.ts#L846) GroupRouter executes L0 -> L2 (loopback HTTP) -> L1 (lazy warm CLI) -> round-robin fallback cleanly
- [L1182](../../packages/daemon/src/group/envelope-router.test.ts#L1182) Bug 1 regression: readOnly/allow_paths/permission_denied failure on Turn 2+ NEVER triggers stale-session retry or wipes cliSessionId
- [L1413](../../packages/daemon/src/group/envelope-router.test.ts#L1413) Mid-turn director cue inserted while executeRun is in flight is NOT skipped on the next turn
- [L1604](../../packages/daemon/src/group/envelope-router.test.ts#L1604) GroupRouter L1 Pi stale recovery safely unlinks corrupt session.jsonl when statePaths is provided
- [L1703](../../packages/daemon/src/group/envelope-router.test.ts#L1703) Stale-session recovery replays full history including the agent own prior messages
- [L1834](../../packages/daemon/src/group/envelope-router.test.ts#L1834) AUD-P1-16: parseSkillMentions parses case-insensitive longest-first /skill tokens while ignoring URLs, file paths, and unknown skills

## packages/daemon/src/group/group-service.test.ts

[group-service.test.ts](../../packages/daemon/src/group/group-service.test.ts) · `node --test packages/daemon/dist/group/group-service.test.js`

- [L317](../../packages/daemon/src/group/group-service.test.ts#L317) keeps legacy planner history and starts turns only after an MCP-capable agent is assigned
- [L367](../../packages/daemon/src/group/group-service.test.ts#L367) Channel & Member CRUD: template defaults, maxAutoTurns clamp, planner 400 guards, 409 duplicate, session disposal
- [L542](../../packages/daemon/src/group/group-service.test.ts#L542) Multi-turn @mention L0 routing, director cue (no direct reply), autoTurnsRemaining pause, continue, and mid-turn pause abort
- [L654](../../packages/daemon/src/group/group-service.test.ts#L654) Mid-turn director cue via GroupService is delivered to active speaker on next turn, and updateGroupRoom(isPausedForUser:true) aborts active run
- [L721](../../packages/daemon/src/group/group-service.test.ts#L721) AUD-P1-03: pauseGroupRoom concurrent with continueGroupRoom does not abort new turn or emit stale paused/idle events
- [L979](../../packages/daemon/src/group/group-service.test.ts#L979) AUD-P1-16: parses /skill tokens, mounts transient skill on Turn 1 sandbox & system-prompt.md, and unmounts on Turn 2 while keeping permanent agent skills
- [L1079](../../packages/daemon/src/group/group-service.test.ts#L1079) M2-C2: supports strict two-field specialist routing (defaultRoleId + per-turn overrides) while preserving INVALID_PLANNER_AGENT
- [L1206](../../packages/daemon/src/group/group-service.test.ts#L1206) M2-C2: injects rfcRule + stanceRole into system-prompt.md, strips [rebuttal:...], preserves blockquote, and persists metadata before message.created
- [L1301](../../packages/daemon/src/group/group-service.test.ts#L1301) M2-C2: synthesizeRfcConsensus locks status + emits rfc.consensus_locked, and handoff inherits activeScenarioId & isolationMode even with >=2 planner channels

## packages/daemon/src/group/phase2-group-l1-and-ux.test.ts

[phase2-group-l1-and-ux.test.ts](../../packages/daemon/src/group/phase2-group-l1-and-ux.test.ts) · `node --test packages/daemon/dist/group/phase2-group-l1-and-ux.test.js`

- [L175](../../packages/daemon/src/group/phase2-group-l1-and-ux.test.ts#L175) reuses a single warm L1 OS process across turns per room with fast model, isolates rooms, recycles after maxWarmL1Turns, and reaps on disposeRoom
- [L363](../../packages/daemon/src/group/phase2-group-l1-and-ux.test.ts#L363) wakes safety-valve-paused GroupRoom on director triggerTurnLoop, persists thinking metadata, and reports extractionMode
- [L573](../../packages/daemon/src/group/phase2-group-l1-and-ux.test.ts#L573) reports Doctor ok=true with 1/4 healthy adapter, rebinds disabled builtin presets preserving user edits, and notifies live WS subscribers on startup seeding

## packages/daemon/src/group/requirement-extractor.test.ts

[requirement-extractor.test.ts](../../packages/daemon/src/group/requirement-extractor.test.ts) · `node --test packages/daemon/dist/group/requirement-extractor.test.js`

- [L73](../../packages/daemon/src/group/requirement-extractor.test.ts#L73) extracts via deterministic fallback, filters unsafe relatedCodePaths, updates, and hands off atomically
- [L300](../../packages/daemon/src/group/requirement-extractor.test.ts#L300) extracts via CLI [scenario:extract-requirement-card] silently and via L2 HTTP loopback with fallback
- [L425](../../packages/daemon/src/group/requirement-extractor.test.ts#L425) Bug 2 regression: rejects prompt-echo "..." placeholders and preserves inspectedFiles when LLM relatedCodePaths are invalid

## packages/daemon/src/index.test.ts

[index.test.ts](../../packages/daemon/src/index.test.ts) · `node --test packages/daemon/dist/index.test.js`

- [L132](../../packages/daemon/src/index.test.ts#L132) validates daemon scaffold helpers with @agent-delegate/shared schemas
- [L153](../../packages/daemon/src/index.test.ts#L153) F1: removes all 10 legacy v1 Python and installer files from repository root
- [L164](../../packages/daemon/src/index.test.ts#L164) F1: preserves read-only ADR/GLOSSARY/.gitattributes hashes, aligns SPEC.md, removes process files, and verifies tag v1.0.0 when available
- [L241](../../packages/daemon/src/index.test.ts#L241) F1: enforces .gitignore, removed process files, .agents/environment.json, and .github/workflows/ci.yml hygiene
- [L301](../../packages/daemon/src/index.test.ts#L301) F2: enforces Node >= 22.19, working built-in node:sqlite WAL, and zero node-gyp/.node addons
- [L391](../../packages/daemon/src/index.test.ts#L391) F2 & F3: enforces strict isomorphic purity of @agent-delegate/shared and MCP JSON Schema compatibility
- [L547](../../packages/daemon/src/index.test.ts#L547) F3: integrates all 7 Planner MCP tools and approve_tool end-to-end over live McpServer + Client + InMemoryTransport

## packages/daemon/src/mcp-hub/mcp-hub-service.test.ts

[mcp-hub-service.test.ts](../../packages/daemon/src/mcp-hub/mcp-hub-service.test.ts) · `node --test packages/daemon/dist/mcp-hub/mcp-hub-service.test.js`

- [L192](../../packages/daemon/src/mcp-hub/mcp-hub-service.test.ts#L192) enforces X-Delegate-Run-Token (401 for missing/unknown/revoked/daemonToken) over DaemonServer custom auth route
- [L313](../../packages/daemon/src/mcp-hub/mcp-hub-service.test.ts#L313) enforces enabledTools allowlist, zero-tool quarantine, multi-server namespacing, -32602 denial before upstream, and synchronous onToolInvoked
- [L441](../../packages/daemon/src/mcp-hub/mcp-hub-service.test.ts#L441) supports ?tools=on_demand meta-tools (search_mcp_tools & invoke_mcp_tool), allowlist enforcement, and onToolInvoked

## packages/daemon/src/mcp-hub/mcp-pool.test.ts

[mcp-pool.test.ts](../../packages/daemon/src/mcp-hub/mcp-pool.test.ts) · `node --test packages/daemon/dist/mcp-hub/mcp-pool.test.js`

- [L211](../../packages/daemon/src/mcp-hub/mcp-pool.test.ts#L211) sanitizes child env: strips daemonToken/runTokens/unlisted secrets/bearerTokenEnvVar and injects only server.envKeys
- [L270](../../packages/daemon/src/mcp-hub/mcp-pool.test.ts#L270) enforces single-flight stateless pooling (no stampede) and configurable idle GC timer
- [L320](../../packages/daemon/src/mcp-hub/mcp-pool.test.ts#L320) enforces maxStatelessProcesses LRU eviction
- [L360](../../packages/daemon/src/mcp-hub/mcp-pool.test.ts#L360) isolates session_scoped instances per session/worktree and cleans up process trees on reapSession/reapWorktree (with Windows taskkill escalation)
- [L481](../../packages/daemon/src/mcp-hub/mcp-pool.test.ts#L481) isolates mid-turn child crash: evicts dead entry, sets status to error, and throws JSON-RPC -32000 without crashing daemon
- [L516](../../packages/daemon/src/mcp-hub/mcp-pool.test.ts#L516) connects to streamable_http servers with in-memory bearerTokenEnvVar header

## packages/daemon/src/overlay/overlay.test.ts

[overlay.test.ts](../../packages/daemon/src/overlay/overlay.test.ts) · `node --test packages/daemon/dist/overlay/overlay.test.js`

- [L52](../../packages/daemon/src/overlay/overlay.test.ts#L52) sets isolated CLAUDE_CONFIG_DIR with zero repo pollution and cleans up credentials on disposeOverlay()
- [L204](../../packages/daemon/src/overlay/overlay.test.ts#L204) rejects symlinked ~/.claude auth files in buildClaudeConfigOverlay
- [L246](../../packages/daemon/src/overlay/overlay.test.ts#L246) safely unlinks NTFS Junctions (win32) / symlinks (POSIX) without touching <library>/skills/sample-skill/SKILL.md
- [L311](../../packages/daemon/src/overlay/overlay.test.ts#L311) evaluates evaluatePostTurnAllowPaths cleanly on Windows D:\... drive paths and POSIX paths

## packages/daemon/src/overlay/scenario-assembler.test.ts

[scenario-assembler.test.ts](../../packages/daemon/src/overlay/scenario-assembler.test.ts) · `node --test packages/daemon/dist/overlay/scenario-assembler.test.js`

- [L90](../../packages/daemon/src/overlay/scenario-assembler.test.ts#L90) assembles memory (UTF-8 bytes), skills from StatePaths.skillsDir, and MCP Hub across all 4 adapters with zero workspace pollution

## packages/daemon/src/planner/dag-orchestrator.test.ts

[dag-orchestrator.test.ts](../../packages/daemon/src/planner/dag-orchestrator.test.ts) · `node --test packages/daemon/dist/planner/dag-orchestrator.test.js`

- [L240](../../packages/daemon/src/planner/dag-orchestrator.test.ts#L240) enforces CodexQuotaClient & global concurrency, rate_limited preservation, verifyCommand, allowPaths, and PermissionBroker suspension
- [L534](../../packages/daemon/src/planner/dag-orchestrator.test.ts#L534) handles ephemeralSpec zero-memo execution, optional vs required deps, 4-trigger debounced wakeup + mid-turn buffering + stale-session recovery, and pi rejection
- [L828](../../packages/daemon/src/planner/dag-orchestrator.test.ts#L828) AUD-P1-02: automatically reschedules same-plan & cross-plan ready subtasks when globalMaxParallel: 1 slot frees, and wakes on future resetsAt
- [L1148](../../packages/daemon/src/planner/dag-orchestrator.test.ts#L1148) AUD-P1-01d: prevents startingSubtasks/createSubtaskWorktree vs cancelPlan and pauseSubtask races without orphan worktrees or runs
- [L1351](../../packages/daemon/src/planner/dag-orchestrator.test.ts#L1351) M2: persists cliSessionId on aborted direct/planner turn for abort_resume steering and serializes direct vs wakeup turns on same channel

## packages/daemon/src/planner/diff-revert-service.test.ts

[diff-revert-service.test.ts](../../packages/daemon/src/planner/diff-revert-service.test.ts) · `node --test packages/daemon/dist/planner/diff-revert-service.test.js`

- [L60](../../packages/daemon/src/planner/diff-revert-service.test.ts#L60) supports multi-hunk Revert/Undo preserving CRLF and sibling reverts, B1 reconstruction, __file__ precedence, binary & renamed revert/undo
- [L261](../../packages/daemon/src/planner/diff-revert-service.test.ts#L261) separates folder working_tree vs all_plan, handles archive_folder, and supports WorkspaceService.silentGitInit guards & upgrade
- [L390](../../packages/daemon/src/planner/diff-revert-service.test.ts#L390) inspects post-GC role:<CODE>, snapshotId restored worktrees, and applies direct channel & commit_local changes
- [L586](../../packages/daemon/src/planner/diff-revert-service.test.ts#L586) BUG-M3-01 regression: historical merged Tier-2 plan never suppresses activePlanId/canApply on subsequent direct-channel worktrees or local edits

## packages/daemon/src/planner/phase1-planner-reconcile.test.ts

[phase1-planner-reconcile.test.ts](../../packages/daemon/src/planner/phase1-planner-reconcile.test.ts) · `node --test packages/daemon/dist/planner/phase1-planner-reconcile.test.js`

- [L52](../../packages/daemon/src/planner/phase1-planner-reconcile.test.ts#L52) persists subtask_runs.processRunId WHILE running and expires stale pending permissions on startup reconciliation
- [L213](../../packages/daemon/src/planner/phase1-planner-reconcile.test.ts#L213) surfaces Planner failure as a [system] message, links RequirementCard on propose_plan, and grants OpenCode readOnlyExtraDirs to worktreesDir

## packages/daemon/src/planner/phase2-worktree-delivery.test.ts

[phase2-worktree-delivery.test.ts](../../packages/daemon/src/planner/phase2-worktree-delivery.test.ts) · `node --test packages/daemon/dist/planner/phase2-worktree-delivery.test.js`

- [L55](../../packages/daemon/src/planner/phase2-worktree-delivery.test.ts#L55) handles dirty_snapshot net-delta merge preserving disjoint WIP and isolates post-GC parallel subtask diffs
- [L268](../../packages/daemon/src/planner/phase2-worktree-delivery.test.ts#L268) auto-syncs merge_conflict worktree with integrationBranch on review_subtask(request_changes) without false allow_paths violation on sibling files
- [L524](../../packages/daemon/src/planner/phase2-worktree-delivery.test.ts#L524) persists prUrl/prNumber across SQLite restart, releases channel.activePlanId on cleanupWorktrees:true, and unblocks proposing a second plan

## packages/daemon/src/planner/plan-service.test.ts

[plan-service.test.ts](../../packages/daemon/src/planner/plan-service.test.ts) · `node --test packages/daemon/dist/planner/plan-service.test.js`

- [L264](../../packages/daemon/src/planner/plan-service.test.ts#L264) supports approve (dirty 409 + dirty_snapshot), getPlan, pause/resume/cancel, subtask pause/continue/reassign, diff, logs, merge, and createPr
- [L581](../../packages/daemon/src/planner/plan-service.test.ts#L581) wires M4 GroupService & RequirementExtractor hooks without breaking standalone defaults
- [L748](../../packages/daemon/src/planner/plan-service.test.ts#L748) AUD-P1-01: serializes concurrent approvePlan, approvePlan+cancelPlan, rollback on tx failure, and pauseSubtask+cancelPlan
- [L962](../../packages/daemon/src/planner/plan-service.test.ts#L962) AUD-P2-03: pauseSubtask re-checks status after abort and rejects if subtask completed concurrently
- [L1091](../../packages/daemon/src/planner/plan-service.test.ts#L1091) AUD-P2-10 & AUD-P2-02: creates real PR against bare git remote + fake gh on PATH (no prCommandRunner mock) and enforces 409 WORKTREE_CLEANED

## packages/daemon/src/planner/planner-mcp-tools.test.ts

[planner-mcp-tools.test.ts](../../packages/daemon/src/planner/planner-mcp-tools.test.ts) · `node --test packages/daemon/dist/planner/planner-mcp-tools.test.js`

- [L262](../../packages/daemon/src/planner/planner-mcp-tools.test.ts#L262) supports all 6 Planner MCP tools end-to-end with strict Zod schemas and MCP role isolation
- [L654](../../packages/daemon/src/planner/planner-mcp-tools.test.ts#L654) handles review_subtask branches: allow_paths_violation, merge_conflict, request_changes, and reassign
- [L906](../../packages/daemon/src/planner/planner-mcp-tools.test.ts#L906) allows submit_final_delivery when a default required subtask is cancelled via update_plan_dag and rejects all-cancelled plans

## packages/daemon/src/planner/snapshot-services.test.ts

[snapshot-services.test.ts](../../packages/daemon/src/planner/snapshot-services.test.ts) · `node --test packages/daemon/dist/planner/snapshot-services.test.js`

- [L64](../../packages/daemon/src/planner/snapshot-services.test.ts#L64) captures pre-turn tree without mutating .git/index, handles untracked/binary/renames, and isolates sequential turns
- [L144](../../packages/daemon/src/planner/snapshot-services.test.ts#L144) handles unborn HEAD empty repos, renames, and line-shift-invariant hunkKey
- [L210](../../packages/daemon/src/planner/snapshot-services.test.ts#L210) captures folder snapshots without polluting targetDir, computes pure-JS LCS diffs, handles binary/>2MiB/5000-line files, and prunes to 50 keeping protected baselines
- [L306](../../packages/daemon/src/planner/snapshot-services.test.ts#L306) enforces 15-slot LRU retention, protects running/pinned snapshots, archives to refs/delegate/snapshots/*, and restores cleanly
- [L488](../../packages/daemon/src/planner/snapshot-services.test.ts#L488) emits worktree.snapshot_updated on registration & state transitions and awaits onBeforeArchiveWorktree before archiving

## packages/daemon/src/planner/startup-reconciler.test.ts

[startup-reconciler.test.ts](../../packages/daemon/src/planner/startup-reconciler.test.ts) · `node --test packages/daemon/dist/planner/startup-reconciler.test.js`

- [L109](../../packages/daemon/src/planner/startup-reconciler.test.ts#L109) reconciles orphaned running plans, subtasks, and subtask_runs while preserving worktree/branch/baseCommit/cliSessionId and emitting canonical events
- [L349](../../packages/daemon/src/planner/startup-reconciler.test.ts#L349) never touches terminal/cancelled plans, skips non-terminal linked process_runs, and handles paused plans with orphaned running subtasks
- [L515](../../packages/daemon/src/planner/startup-reconciler.test.ts#L515) integration: simulates Daemon crash + restart via startDaemonRuntime, reconciles process_runs + DAG, preserves worktree, and resumes plan to completion

## packages/daemon/src/planner/tier1-direct-routing.test.ts

[tier1-direct-routing.test.ts](../../packages/daemon/src/planner/tier1-direct-routing.test.ts) · `node --test packages/daemon/dist/planner/tier1-direct-routing.test.js`

- [L264](../../packages/daemon/src/planner/tier1-direct-routing.test.ts#L264) DriverRunService maps effort, filters suppressBusEvents/subtasks, handles SteerFallbackError, and aborts channel runs
- [L403](../../packages/daemon/src/planner/tier1-direct-routing.test.ts#L403) Specialist Direct Chat (canDelegate=false, incl. Pi): zero Planner Wakeup, executor MCP, direct worktree vs local, overrides, --resume, and ChannelQueueService drain
- [L621](../../packages/daemon/src/planner/tier1-direct-routing.test.ts#L621) Tier-1 delegate_subtask (local & folder): enforces SandboxMounter allowPaths, returns empty diff cleanly, and auto-transitions to merged after planner summary
- [L818](../../packages/daemon/src/planner/tier1-direct-routing.test.ts#L818) Tier-1 worktree auto-handles dirty baseline, escalates cleanly to Tier-2 propose_plan, auto-cancels on delete while keeping 409 for Tier-2, and supports autoApprovePlans + abortPlannerChannel
- [L1057](../../packages/daemon/src/planner/tier1-direct-routing.test.ts#L1057) Tier-0 direct orchestrator reply & Tier-2 folder workspace full lifecycle (approve -> local subtask -> review -> delivery -> merge)

## packages/daemon/src/planner/worktree-manager.test.ts

[worktree-manager.test.ts](../../packages/daemon/src/planner/worktree-manager.test.ts) · `node --test packages/daemon/dist/planner/worktree-manager.test.js`

- [L91](../../packages/daemon/src/planner/worktree-manager.test.ts#L91) rejects missing or non-git directories with 400 NOT_GIT_BOUND
- [L115](../../packages/daemon/src/planner/worktree-manager.test.ts#L115) rejects invalid targetBranch and detached HEAD with 400 INVALID_TARGET_BRANCH
- [L139](../../packages/daemon/src/planner/worktree-manager.test.ts#L139) resolves repo metadata and changedFiles via porcelain -z
- [L176](../../packages/daemon/src/planner/worktree-manager.test.ts#L176) throws 409 DIRTY_WORKING_TREE when repo is dirty and baselineMode is omitted
- [L201](../../packages/daemon/src/planner/worktree-manager.test.ts#L201) creates clean_head integration worktree when repo is clean
- [L232](../../packages/daemon/src/planner/worktree-manager.test.ts#L232) creates lossless dirty_snapshot (tracked edits, deletions, untracked) without touching main .git/index or working tree
- [L297](../../packages/daemon/src/planner/worktree-manager.test.ts#L297) still creates non-null dirtySnapshotCommit when baselineMode is dirty_snapshot on a clean repo
- [L315](../../packages/daemon/src/planner/worktree-manager.test.ts#L315) runs worktreeInitHook with scrubbed env and cleans up on non-zero exit
- [L370](../../packages/daemon/src/planner/worktree-manager.test.ts#L370) resetSubtaskWorktree recreates subtask worktree from latest integration HEAD
- [L410](../../packages/daemon/src/planner/worktree-manager.test.ts#L410) enforces allowPaths on committed + uncommitted changes and treats [] as whole-workspace while protecting .git
- [L500](../../packages/daemon/src/planner/worktree-manager.test.ts#L500) serializes parallel acceptAndMergeSubtask calls via per-planId mutex and handles no-op + auto-commit without git user config
- [L590](../../packages/daemon/src/planner/worktree-manager.test.ts#L590) reports merge_conflict with conflictFiles and conflictDetails, aborts cleanly, and retains subtask worktree
- [L661](../../packages/daemon/src/planner/worktree-manager.test.ts#L661) aborts acceptAndMergeSubtask without merging if verifyFirstCommand fails
- [L703](../../packages/daemon/src/planner/worktree-manager.test.ts#L703) computes getPlanDiff excluding dirtySnapshotCommit baseline and getSubtaskDiff before and after GC
- [L803](../../packages/daemon/src/planner/worktree-manager.test.ts#L803) guards against dirty main repo, supports merge_commit / squash / ff_only, aborts on conflict, and runs GC
- [L906](../../packages/daemon/src/planner/worktree-manager.test.ts#L906) supports ff_only strategy when main has not diverged
- [L949](../../packages/daemon/src/planner/worktree-manager.test.ts#L949) supports merge_commit strategy, rejects diverged ff_only with 409 MERGE_CONFLICT, and cleans up via cleanupSubtaskWorktree / cleanupPlanWorktrees
- [L1045](../../packages/daemon/src/planner/worktree-manager.test.ts#L1045) creates pull requests via injectable commandRunner, parses URL/number, and maps missing remote/gh errors
- [L1171](../../packages/daemon/src/planner/worktree-manager.test.ts#L1171) AUD-P1-04: allows merge_conflict resolution via merging integration/<planId> without flagging prior merged files while still catching unauthorized edits
- [L1320](../../packages/daemon/src/planner/worktree-manager.test.ts#L1320) AUD-P2-01: captures untracked worktreeInitHook baseline outside worktree, ignores unchanged hook artifacts across instances, excludes them from commits/diffs, and catches modifications
- [L1411](../../packages/daemon/src/planner/worktree-manager.test.ts#L1411) AUD-P2-01: preserves sibling subtask untracked baselines across single-subtask merge, cleanup, and failed creation
- [L1556](../../packages/daemon/src/planner/worktree-manager.test.ts#L1556) WorktreeManager.runShellHookOrCommand invokes stopWin32ProcessTreeFn on win32 hook timeout and kills descendant process tree
- [L1644](../../packages/daemon/src/planner/worktree-manager.test.ts#L1644) DagOrchestrator.runVerifyCommand invokes stopWin32ProcessTreeFn on win32 timeout and abort and kills descendant process tree
- [L1738](../../packages/daemon/src/planner/worktree-manager.test.ts#L1738) WorktreeManager.createPullRequest resolves gh.cmd shim via resolveSpawnTarget on win32
- [L1795](../../packages/daemon/src/planner/worktree-manager.test.ts#L1795) creates detached HEAD worktree under <worktreesDir>/<workspaceId>/direct_<channelId>, respects baseCommit, reuses idempotently, and cleans up cleanly
- [L1869](../../packages/daemon/src/planner/worktree-manager.test.ts#L1869) reuses direct channel worktree idempotently when worktreesDir/repoPath uses Windows 8.3 short paths, mixed casing, or symlink alias
- [L1934](../../packages/daemon/src/planner/worktree-manager.test.ts#L1934) syncs .worktreeinclude safely with 1MiB/16MiB/200-file caps, blocks traversal/.git/symlinks, and excludes included files from allowPaths violations
- [L2009](../../packages/daemon/src/planner/worktree-manager.test.ts#L2009) archives and restores worktrees via external GIT_INDEX_FILE including unborn HEAD and untracked files
- [L2068](../../packages/daemon/src/planner/worktree-manager.test.ts#L2068) supports silentGitInit and direct channel merge / PR creation

## packages/daemon/src/sandbox/sandbox.test.ts

[sandbox.test.ts](../../packages/daemon/src/sandbox/sandbox.test.ts) · `node --test packages/daemon/dist/sandbox/sandbox.test.js`

- [L158](../../packages/daemon/src/sandbox/sandbox.test.ts#L158) enforces 0700 dirs and 0600 files under umask(0000) and umask(0077) without chmodding external ancestors
- [L241](../../packages/daemon/src/sandbox/sandbox.test.ts#L241) rejects adversarial sessionId values and planted symlink/FIFO/file sandbox targets
- [L297](../../packages/daemon/src/sandbox/sandbox.test.ts#L297) mounts multiple concurrent sessions with zero business repo pollution and safe disposeSandbox
- [L355](../../packages/daemon/src/sandbox/sandbox.test.ts#L355) validates SKILL.md security, nested symlink escapes, idempotent re-mount & stale cleanup
- [L490](../../packages/daemon/src/sandbox/sandbox.test.ts#L490) enforces least-privilege read-only auth symlinks, graceful ENOENT, stale cleanup, and FIFO/symlink rejection
- [L571](../../packages/daemon/src/sandbox/sandbox.test.ts#L571) enforces sessionMcpToken isolation, quoted TOML keys, external mcpRefs guards, and env scrubbing
- [L695](../../packages/daemon/src/sandbox/sandbox.test.ts#L695) verifies allowPaths across clean/dirty git repos, renames, stealth commits, .git tampering, readOnly, symlink escapes, worktrees, non-git, and L1 none
- [L888](../../packages/daemon/src/sandbox/sandbox.test.ts#L888) Iteration 2 regressions: catches unlinked staged/committed mode-120000 escaping symlinks, local dangling symlinks, .git/info/attributes & readOnly symbolic HEAD mutation, and Git subdir allowWholeWorkspace escapes
- [L1038](../../packages/daemon/src/sandbox/sandbox.test.ts#L1038) Iteration 3 regressions: catches nested .git across tracked/populated/empty/node_modules/symlink/FIFO/subdir/non-git/Priority-BFS, linked worktree config.worktree & modules tampering, symlinked .git/HEAD & refs under readOnly:false, and readOnly ref mutations via refsDigest
- [L1565](../../packages/daemon/src/sandbox/sandbox.test.ts#L1565) Iteration 4 regressions: fast non-hanging FIFO guards on .git/{HEAD,config,index,packed-refs} (R3-FAIL-4) and Check 4a/4b symlink_escape emission alongside outside_allow_paths (R3-FAIL-3)
- [L1720](../../packages/daemon/src/sandbox/sandbox.test.ts#L1720) Iteration 5 regressions: structural pre-git FIFO/config/symref/workspace-control/nested-git/bare-repo safety sweep (<500ms) with ADR 0004 sibling worktree isolation and zero false positives
- [L2130](../../packages/daemon/src/sandbox/sandbox.test.ts#L2130) Iteration 6 regressions: legacy stripped WorkspaceBaseline, cycle-safe symlinked .git subdirs, fail-closed depth-10 config includes, unquoted git-config escapes/comments/multi-section, chained/submodule alternates, and checkGitClean workspace FIFO sweep (T1a-T6)
- [L2846](../../packages/daemon/src/sandbox/sandbox.test.ts#L2846) Iteration 8 regressions (F13): non-UTF8 alternates rejection before Git
- [L2954](../../packages/daemon/src/sandbox/sandbox.test.ts#L2954) Iteration 9 regressions (F13): PRIMARY Git-metadata walk budget exhaustion fails closed before Git on all three entry points
- [L3030](../../packages/daemon/src/sandbox/sandbox.test.ts#L3030) Iteration 9 regressions (F13): PRIMARY workspace safety-scan budget exhaustion stops required Git calls; deferred node_modules truncation keeps its deliberate behaviour
- [L3240](../../packages/daemon/src/sandbox/sandbox.test.ts#L3240) Iteration 9 regressions (F13): supplied roots resolve in physical component order (symlink before `..`), missing / non-Git behaviour preserved
- [L3317](../../packages/daemon/src/sandbox/sandbox.test.ts#L3317) Iteration 9 regressions (F13): ADR 0004 other-checkout branch attribution is scope-stable across topology changes and main/linked writers
- [L3480](../../packages/daemon/src/sandbox/sandbox.test.ts#L3480) AUD-P0-03 & AUD-P0-05: writes explicit Codex approval_policy/sandbox_mode and OpenCode permission rules across modes

## packages/daemon/src/security/security.test.ts

[security.test.ts](../../packages/daemon/src/security/security.test.ts) · `node --test packages/daemon/dist/security/security.test.js`

- [L49](../../packages/daemon/src/security/security.test.ts#L49) strictly validates loopback bind hosts, listen ports, and env resolution precedence
- [L133](../../packages/daemon/src/security/security.test.ts#L133) enforces strict Host allowlist over rawHeaders to block DNS rebinding and duplicate Host smuggling
- [L199](../../packages/daemon/src/security/security.test.ts#L199) enforces strict Origin and legacy Sec-WebSocket-Origin allowlists and validates extra origins
- [L291](../../packages/daemon/src/security/security.test.ts#L291) verifies Bearer tokens in constant time with zero token leakage and rejects duplicate Authorization headers
- [L381](../../packages/daemon/src/security/security.test.ts#L381) validates safe request URLs, pre-upgrade WS requests, and browser first-frame auth frames

## packages/daemon/src/server/driver-run-service-f20-regressions.test.ts

[driver-run-service-f20-regressions.test.ts](../../packages/daemon/src/server/driver-run-service-f20-regressions.test.ts) · `node --test packages/daemon/dist/server/driver-run-service-f20-regressions.test.js`

- [L245](../../packages/daemon/src/server/driver-run-service-f20-regressions.test.ts#L245) mergeOperatorBinaryOverrides: sandbox env wins, only the 4 BIN keys pass, token-bearing values are dropped
- [L270](../../packages/daemon/src/server/driver-run-service-f20-regressions.test.ts#L270) driver receives operator AGENT_DELEGATE_*_BIN overrides absent from the service env; no daemon/session token leaks into the child env
- [L329](../../packages/daemon/src/server/driver-run-service-f20-regressions.test.ts#L329) deny via permission_resolved event: driver reports completed but the RUN finalizes failed and the session is revoked
- [L350](../../packages/daemon/src/server/driver-run-service-f20-regressions.test.ts#L350) deny without a permission_resolved event: resolvePermission() alone still fails the run
- [L368](../../packages/daemon/src/server/driver-run-service-f20-regressions.test.ts#L368) allow_once keeps the completed status (deny tracking must not affect approved runs)

## packages/daemon/src/server/driver-run-service-m3.test.ts

[driver-run-service-m3.test.ts](../../packages/daemon/src/server/driver-run-service-m3.test.ts) · `node --test packages/daemon/dist/server/driver-run-service-m3.test.js`

- [L108](../../packages/daemon/src/server/driver-run-service-m3.test.ts#L108) assertSafeCliFlagValue: allowMultiline permits \n/\r/\t while rejecting NUL/ESC; default rejects newlines
- [L128](../../packages/daemon/src/server/driver-run-service-m3.test.ts#L128) resolves DB workspace, RosterAgent, skills, memories, mcpRefs, trustMode precedence, and forwards sb.systemPromptContent
- [L325](../../packages/daemon/src/server/driver-run-service-m3.test.ts#L325) ClaudeCodeDriver & PiDriver execute real fake CLIs with multiline assembled systemPrompt and preserve mcpSessionRole

## packages/daemon/src/server/driver-run-service-m4.test.ts

[driver-run-service-m4.test.ts](../../packages/daemon/src/server/driver-run-service-m4.test.ts) · `node --test packages/daemon/dist/server/driver-run-service-m4.test.js`

- [L260](../../packages/daemon/src/server/driver-run-service-m4.test.ts#L260) suppressBusEvents: true writes 0 events_log rows and emits 0 EventBus events while waitForRun still returns full completion
- [L333](../../packages/daemon/src/server/driver-run-service-m4.test.ts#L333) waitForRun handles RUN_NOT_FOUND, post-finalize ordering, delta fallback text, failureReason, sync throws, and disposeAll settlement
- [L426](../../packages/daemon/src/server/driver-run-service-m4.test.ts#L426) readOnly: true and disableAllTools: true forward { readOnly: true } to verifyAllowPaths and catch workspace mutations

## packages/daemon/src/server/driver-run-service-m5.test.ts

[driver-run-service-m5.test.ts](../../packages/daemon/src/server/driver-run-service-m5.test.ts) · `node --test packages/daemon/dist/server/driver-run-service-m5.test.js`

- [L117](../../packages/daemon/src/server/driver-run-service-m5.test.ts#L117) populates allowedMcpTools ONLY for planner role, allows Planner MCP tools under readOnly: true, and updates Claude startup policy
- [L247](../../packages/daemon/src/server/driver-run-service-m5.test.ts#L247) defaults allowWholeWorkspace to false and honors explicit allowWholeWorkspace: true when readOnly !== true
- [L327](../../packages/daemon/src/server/driver-run-service-m5.test.ts#L327) ClaudeCodeDriver and PiDriver forward allowWholeWorkspace accurately and ClaudeCodeDriver preserves allowedMcpTools in MCP trustContext

## packages/daemon/src/server/driver-run-service-m6.test.ts

[driver-run-service-m6.test.ts](../../packages/daemon/src/server/driver-run-service-m6.test.ts) · `node --test packages/daemon/dist/server/driver-run-service-m6.test.js`

- [L269](../../packages/daemon/src/server/driver-run-service-m6.test.ts#L269) KEY REGRESSION: processRunId/logPath/stderrPath are reported while the run is still running (turn held open)
- [L309](../../packages/daemon/src/server/driver-run-service-m6.test.ts#L309) codex app-server style: live processRunId is the _appsrv id, not the bare runId; MCP session retargeted
- [L345](../../packages/daemon/src/server/driver-run-service-m6.test.ts#L345) spawn failure: listener never fires, processRunId/logPath/stderrPath stay null, run fails, map drained
- [L369](../../packages/daemon/src/server/driver-run-service-m6.test.ts#L369) terminal precedence: result.processRunId overwrites the live value when the turn ends
- [L397](../../packages/daemon/src/server/driver-run-service-m6.test.ts#L397) CONCURRENCY: two simultaneous runs of one adapter keep their OWN ids (no swap), live and after abort
- [L458](../../packages/daemon/src/server/driver-run-service-m6.test.ts#L458) RUNNING ⇒ PROCESS EXISTS: at the moment status first becomes running, detail.processRunId is non-null
- [L495](../../packages/daemon/src/server/driver-run-service-m6.test.ts#L495) MCP retarget cannot cross-talk: approve_tool permission rows carry each run's OWN processRunId
- [L602](../../packages/daemon/src/server/driver-run-service-m6.test.ts#L602) `${adapterId}: missing binary ⇒ failed run with processRunId/logPath/stderrPath null on service.get()`

## packages/daemon/src/server/driver-run-service.test.ts

[driver-run-service.test.ts](../../packages/daemon/src/server/driver-run-service.test.ts) · `node --test packages/daemon/dist/server/driver-run-service.test.js`

- [L370](../../packages/daemon/src/server/driver-run-service.test.ts#L370) happy path: mounts sandbox, registers MCP session with the mounted token, streams events to the bus, completes
- [L438](../../packages/daemon/src/server/driver-run-service.test.ts#L438) rejects unknown adapters with ADAPTER_UNAVAILABLE and invalid bodies with INVALID_REQUEST before mounting
- [L462](../../packages/daemon/src/server/driver-run-service.test.ts#L462) hang ->abort resolves {aborted:true,status:"aborted"} after handle.abort(); second abort ->{aborted:false}; unknown ->RUN_NOT_FOUND
- [L489](../../packages/daemon/src/server/driver-run-service.test.ts#L489) abort force-finalizes when the driver never settles after abort()
- [L505](../../packages/daemon/src/server/driver-run-service.test.ts#L505) permission-hang: run ->awaiting_permission, pending row listed, resolve allow_once ->approved ->run completed; resolve again is already_resolved
- [L541](../../packages/daemon/src/server/driver-run-service.test.ts#L541) exit-0 failure ->status failed with error message; out-of-scope edits force failed
- [L568](../../packages/daemon/src/server/driver-run-service.test.ts#L568) timeoutMs -> timed_out (authoritative over driver-reported aborted); disposeAll aborts active runs
- [L602](../../packages/daemon/src/server/driver-run-service.test.ts#L602) deterministic ids via idGenerator and tokens never equal the daemon token
- [L629](../../packages/daemon/src/server/driver-run-service.test.ts#L629) AUD-P0-03 & AUD-P0-05: forwards readOnly, trustMode, and workspaceBound to SandboxMounter configs

## packages/daemon/src/server/m1-startup-shutdown-regression.test.ts

[m1-startup-shutdown-regression.test.ts](../../packages/daemon/src/server/m1-startup-shutdown-regression.test.ts) · `node --test packages/daemon/dist/server/m1-startup-shutdown-regression.test.js`

- [L89](../../packages/daemon/src/server/m1-startup-shutdown-regression.test.ts#L89) returns 3 builtin ScenarioProfiles and 7 builtin RosterAgents immediately on cold boot even when CLI probing takes > 2s
- [L127](../../packages/daemon/src/server/m1-startup-shutdown-regression.test.ts#L127) aborts and reaps in-flight codex, opencode, and pi --list-models probe children promptly on daemon shutdown

## packages/daemon/src/server/m3-routes.test.ts

[m3-routes.test.ts](../../packages/daemon/src/server/m3-routes.test.ts) · `node --test packages/daemon/dist/server/m3-routes.test.js`

- [L49](../../packages/daemon/src/server/m3-routes.test.ts#L49) enforces 401 without bearer token and 403 bad Host/Origin on every M3 endpoint
- [L110](../../packages/daemon/src/server/m3-routes.test.ts#L110) Workspaces CRUD (git-bound + repo-less), memory read/write + 1 MiB cap + repo sync + WS events
- [L299](../../packages/daemon/src/server/m3-routes.test.ts#L299) RosterAgents CRUD, query filters, 409 FK conflict, memo, Skills CRUD/scan/import, Presets & RoomTemplates

## packages/daemon/src/server/m4-routes.test.ts

[m4-routes.test.ts](../../packages/daemon/src/server/m4-routes.test.ts) · `node --test packages/daemon/dist/server/m4-routes.test.js`

- [L61](../../packages/daemon/src/server/m4-routes.test.ts#L61) enforces 401 without bearer token and 403 bad Host/Origin on every M4 endpoint
- [L116](../../packages/daemon/src/server/m4-routes.test.ts#L116) end-to-end M4 GroupRoom chat, @mention, director cue, autoTurns pause/continue, WS seq_id, requirement extraction & handoff
- [L430](../../packages/daemon/src/server/m4-routes.test.ts#L430) mid-turn pause abort, mid-turn channel deletion, 409 NO_ENABLED_MEMBERS, 400 UNKNOWN_TEMPLATE, and 404 guards
- [L526](../../packages/daemon/src/server/m4-routes.test.ts#L526) AUD-P1-15, AUD-P1-16 & AUD-P1-17: autoCreatePlannerChannel handoff, single-turn /skill mount/unmount, and L2 env wiring without leaking L2 key to child drivers

## packages/daemon/src/server/m5-plan-routes.test.ts

[m5-plan-routes.test.ts](../../packages/daemon/src/server/m5-plan-routes.test.ts) · `node --test packages/daemon/dist/server/m5-plan-routes.test.js`

- [L69](../../packages/daemon/src/server/m5-plan-routes.test.ts#L69) enforces auth (401/403), zero cold-boot events, and 400 VALIDATION_ERROR on invalid inputs
- [L160](../../packages/daemon/src/server/m5-plan-routes.test.ts#L160) runs full planner channel -> propose_plan -> dirty 409/dirty_snapshot -> DAG execution -> review -> submit_final_delivery -> diff/logs -> merge + GC + WS events
- [L402](../../packages/daemon/src/server/m5-plan-routes.test.ts#L402) supports steering routes (pause/resume/cancel, subtask pause/continue/reassign), rate_limited preservation, allow_paths guard, RequirementCard handoff, and non-planner /mcp -32601
- [L691](../../packages/daemon/src/server/m5-plan-routes.test.ts#L691) claude-code Planner + claude-code Executor: disposeSubtaskSession during review_subtask does not SIGTERM live Planner, cwd stays repoPath, and Planner DriverRun completes cleanly
- [L884](../../packages/daemon/src/server/m5-plan-routes.test.ts#L884) AUD-P1-05, AUD-P1-16 (Planner) & AUD-P2-02: Planner /skill single-turn mount/unmount, create-pr cleanupWorktrees 409 WORKTREE_CLEANED, and DELETE /api/workspaces/:id guard + worktree cleanup

## packages/daemon/src/server/m5-routes-codex-opencode.test.ts

[m5-routes-codex-opencode.test.ts](../../packages/daemon/src/server/m5-routes-codex-opencode.test.ts) · `node --test packages/daemon/dist/server/m5-routes-codex-opencode.test.js`

- [L23](../../packages/daemon/src/server/m5-routes-codex-opencode.test.ts#L23) POST /api/driver-runs: 202 → poll → completed happy-chat for codex and opencode; sandbox MCP configs never leak the daemon token
- [L79](../../packages/daemon/src/server/m5-routes-codex-opencode.test.ts#L79) abort: hang → {aborted:true,status:"aborted"} then {aborted:false} for codex and opencode; run.aborted on the bus

## packages/daemon/src/server/m5-routes-session-reuse.test.ts

[m5-routes-session-reuse.test.ts](../../packages/daemon/src/server/m5-routes-session-reuse.test.ts) · `node --test packages/daemon/dist/server/m5-routes-session-reuse.test.js`

- [L91](../../packages/daemon/src/server/m5-routes-session-reuse.test.ts#L91) turn 1 allow_session → completed keeps token + grants; turn 2 same sessionId completes without a new approval; disposeSession revokes
- [L203](../../packages/daemon/src/server/m5-routes-session-reuse.test.ts#L203) abort on a retained session revokes the token; daemon shutdown dispose clears everything

## packages/daemon/src/server/m5-routes.test.ts

[m5-routes.test.ts](../../packages/daemon/src/server/m5-routes.test.ts) · `node --test packages/daemon/dist/server/m5-routes.test.js`

- [L86](../../packages/daemon/src/server/m5-routes.test.ts#L86) enforces auth on M5 routes (401 without bearer, 403 bad Host) and doctor GET/POST behaviour
- [L153](../../packages/daemon/src/server/m5-routes.test.ts#L153) POST /api/driver-runs: 202 → poll → completed for claude-code (happy-chat) and pi (happy-tools); WS frames + bus events
- [L220](../../packages/daemon/src/server/m5-routes.test.ts#L220) POST /api/driver-runs: 400 invalid body, 404 unknown run, 503 for an adapter without a registered driver
- [L281](../../packages/daemon/src/server/m5-routes.test.ts#L281) abort: hang → aborted:true; second abort → aborted:false
- [L309](../../packages/daemon/src/server/m5-routes.test.ts#L309) timeoutMs → timed_out with error message
- [L329](../../packages/daemon/src/server/m5-routes.test.ts#L329) permissions: permission-hang → pending row → awaiting_permission → resolve allow_once → 200 approved → completed; 409 again; 404; 400
- [L407](../../packages/daemon/src/server/m5-routes.test.ts#L407) /mcp: master token → 403; unknown token → 401; session token → initialize 200 + tools/list has approve_tool; GET 405; DELETE 200
- [L477](../../packages/daemon/src/server/m5-routes.test.ts#L477) POST /api/doctor/scan {includeQuota:true} attaches the codex quota snapshot (rate-limit scenario → blocked)

## packages/daemon/src/server/m6-error-provenance.test.ts

[m6-error-provenance.test.ts](../../packages/daemon/src/server/m6-error-provenance.test.ts) · `node --test packages/daemon/dist/server/m6-error-provenance.test.js`

- [L126](../../packages/daemon/src/server/m6-error-provenance.test.ts#L126) (A1) skillPaths entry whose parent is a regular file → raw ENOTDIR → 400 INVALID_BODY naming the path
- [L152](../../packages/daemon/src/server/m6-error-provenance.test.ts#L152) (A2) ENAMETOOLONG skillPaths entry (component > 255 bytes) → 400 INVALID_BODY naming the path
- [L175](../../packages/daemon/src/server/m6-error-provenance.test.ts#L175) canonical comparison: `..`-segment and trailing-slash spellings of a failing relative skillPath still classify as client input (400)
- [L208](../../packages/daemon/src/server/m6-error-provenance.test.ts#L208) (B) isolated HOME with ~/.codex as a symlink to a real dir, codex run with NO skillPaths → 500 INTERNAL_ERROR (not 400); daemon stays healthy
- [L241](../../packages/daemon/src/server/m6-error-provenance.test.ts#L241) (C) negative control: genuine internal fault (SANDBOX_CORRUPTED) → 500, not masked as 400
- [L272](../../packages/daemon/src/server/m6-error-provenance.test.ts#L272) (D) SYMLINK_REJECTED with targetPath NOT among skillPaths → rethrown unchanged (500); a matching targetPath → 400
- [L295](../../packages/daemon/src/server/m6-error-provenance.test.ts#L295) (D2) typed SANDBOX_CORRUPTED and a pathless raw ENOTDIR are rethrown; raw EIO outside skillPaths is rethrown; EACCES on a skillPath stays unmapped
- [L321](../../packages/daemon/src/server/m6-error-provenance.test.ts#L321) (B-handler) auth-symlink SYMLINK_REJECTED (<home>/.codex) is rethrown unchanged by the create route — the real server-side message survives at the route layer
- [L342](../../packages/daemon/src/server/m6-error-provenance.test.ts#L342) canonical comparison at the route layer: SKILL.md spelling, `..` segments and trailing slash all match the rejected skill dir

## packages/daemon/src/server/m6-runtime-status.test.ts

[m6-runtime-status.test.ts](../../packages/daemon/src/server/m6-runtime-status.test.ts) · `node --test packages/daemon/dist/server/m6-runtime-status.test.js`

- [L159](../../packages/daemon/src/server/m6-runtime-status.test.ts#L159) enforces auth/query validation, tracks active runs & cumulative usage without double-counting, and caches vs ?refreshQuota=1
- [L394](../../packages/daemon/src/server/m6-runtime-status.test.ts#L394) integrates end-to-end with real startM5Daemon and fake-claude CLI

## packages/daemon/src/server/m6-skill-paths.test.ts

[m6-skill-paths.test.ts](../../packages/daemon/src/server/m6-skill-paths.test.ts) · `node --test packages/daemon/dist/server/m6-skill-paths.test.js`

- [L17](../../packages/daemon/src/server/m6-skill-paths.test.ts#L17) non-existent skillPath → 400 INVALID_BODY naming the path; daemon stays healthy; repo stays clean
- [L74](../../packages/daemon/src/server/m6-skill-paths.test.ts#L74) genuine internal sandbox faults are NOT masked as 400 (corrupted sandbox still 500s)

## packages/daemon/src/server/m6-spa-hosting.test.ts

[m6-spa-hosting.test.ts](../../packages/daemon/src/server/m6-spa-hosting.test.ts) · `node --test packages/daemon/dist/server/m6-spa-hosting.test.js`

- [L94](../../packages/daemon/src/server/m6-spa-hosting.test.ts#L94) enforces wildcard precedence (static > :param > *) and segment-boundary excludePrefixes in DaemonRouter
- [L161](../../packages/daemon/src/server/m6-spa-hosting.test.ts#L161) resolves webDistDir with explicit > env > monorepo precedence
- [L185](../../packages/daemon/src/server/m6-spa-hosting.test.ts#L185) serves index.html, hashed assets, MIME types, HEAD, SPA fallback, and enforces 401/403/400/404 security gates
- [L324](../../packages/daemon/src/server/m6-spa-hosting.test.ts#L324) serves large assets (>= 32 MiB) cleanly without truncation
- [L359](../../packages/daemon/src/server/m6-spa-hosting.test.ts#L359) returns 404 SPA_NOT_BUILT cleanly when webDistDir or index.html is missing, and wires via m5ConfigureServer

## packages/daemon/src/server/server.test.ts

[server.test.ts](../../packages/daemon/src/server/server.test.ts) · `node --test packages/daemon/dist/server/server.test.js`

- [L134](../../packages/daemon/src/server/server.test.ts#L134) binds loopback ephemeral port, manages 0600 daemon.json safely, rejects 0.0.0.0/::, and rolls back on symlink daemon.json
- [L217](../../packages/daemon/src/server/server.test.ts#L217) enforces rawHeaders Host/Origin 403 and Bearer 401 over real TCP sockets, plus core /api/health, /api/events, /api/daemon/shutdown
- [L399](../../packages/daemon/src/server/server.test.ts#L399) supports M5 authenticated :param routes and custom-auth /mcp routes with error isolation
- [L499](../../packages/daemon/src/server/server.test.ts#L499) enforces WebSocket pre-upgrade security, header auth, browser first-frame auth (1008 + timeout + coalesced packets), and clean stop()
- [L742](../../packages/daemon/src/server/server.test.ts#L742) returns 403 FORBIDDEN_HOST JSON on HTTP/1.1 missing Host, closes TCP sockets with Connection: close on slow-drip 413, and aggregates 405 Allow across overlapping static/param routes
- [L885](../../packages/daemon/src/server/server.test.ts#L885) clears WsController terminateTimer on 1008 auth rejection close and server.stop(), and aborts cleanly on stop() during start()

## packages/daemon/src/server/v4-assets-routes.test.ts

[v4-assets-routes.test.ts](../../packages/daemon/src/server/v4-assets-routes.test.ts) · `node --test packages/daemon/dist/server/v4-assets-routes.test.js`

- [L44](../../packages/daemon/src/server/v4-assets-routes.test.ts#L44) enforces auth, exposes unified assets + scenarios CRUD + promote-skill without duplicate GET /api/scenarios, and secures /api/mcp/hub

## packages/daemon/src/server/v4-diff-routes.test.ts

[v4-diff-routes.test.ts](../../packages/daemon/src/server/v4-diff-routes.test.ts) · `node --test packages/daemon/dist/server/v4-diff-routes.test.js`

- [L82](../../packages/daemon/src/server/v4-diff-routes.test.ts#L82) enforces 401/403 auth, 400 validation, and 404 NOT_FOUND on all 8 diff/worktree endpoints
- [L187](../../packages/daemon/src/server/v4-diff-routes.test.ts#L187) captures pre-turn Git snapshots (index untouched), emits 250ms debounced workspace.files_changed, supports role:/last_turn/working_tree diff + Keep/Revert/Undo + conflict/size/binary errors + merge/PR apply
- [L686](../../packages/daemon/src/server/v4-diff-routes.test.ts#L686) supports non-Git folder workspace baseline/diff/revert/undo/archive_folder, silent-git-init upgrade, 409 active run & 503 GIT_NOT_INSTALLED
- [L961](../../packages/daemon/src/server/v4-diff-routes.test.ts#L961) enforces 15-slot LRU rolling worktree retention (evicting to refs/delegate/snapshots/* while protecting pinned/running) and supports /worktrees/:snapId/restore + ?snapshotId diff

## packages/daemon/src/server/v4-runtime-routes.test.ts

[v4-runtime-routes.test.ts](../../packages/daemon/src/server/v4-runtime-routes.test.ts) · `node --test packages/daemon/dist/server/v4-runtime-routes.test.js`

- [L64](../../packages/daemon/src/server/v4-runtime-routes.test.ts#L64) enforces 401 without bearer token and 403 bad Host/Origin on all 6 v4 runtime endpoints
- [L106](../../packages/daemon/src/server/v4-runtime-routes.test.ts#L106) GET /api/drivers/models probes real fake CLIs, caches, refreshes on ?refresh=1, and validates workspaceId
- [L160](../../packages/daemon/src/server/v4-runtime-routes.test.ts#L160) POST /api/channels/:id/steer handles 409 NO_ACTIVE_RUN, native steer on claude-code, forced abort_resume on override change, and abort_resume on pi
- [L456](../../packages/daemon/src/server/v4-runtime-routes.test.ts#L456) POST /api/channels/:id/queue enqueues FIFO turns while busy, auto-drains on idle, and handles idle-race drain
- [L606](../../packages/daemon/src/server/v4-runtime-routes.test.ts#L606) POST /api/channels/:id/abort clears queue and aborts both primary planner turn and active subtasks
- [L713](../../packages/daemon/src/server/v4-runtime-routes.test.ts#L713) POST /api/channels/:id/rfc-synthesize + POST /api/plans/from-rfc executes full RFC debate -> consensus lock -> new planner handoff inheriting scenario & isolation

## packages/daemon/src/server/v4-sessions-routes.test.ts

[v4-sessions-routes.test.ts](../../packages/daemon/src/server/v4-sessions-routes.test.ts) · `node --test packages/daemon/dist/server/v4-sessions-routes.test.js`

- [L415](../../packages/daemon/src/server/v4-sessions-routes.test.ts#L415) enforces 401/403 auth, scan-roots GET/PUT validation, and invalid param/query 400 errors on all 8 endpoints
- [L528](../../packages/daemon/src/server/v4-sessions-routes.test.ts#L528) indexes 6-source fixtures via empty-body POST reindex, supports FTS5 >=3 CJK & 1..2 CJK fallback + pagination, transcripts, briefings, Safe Fork, handoff + autoSend driver run, and zero external mutations
- [L932](../../packages/daemon/src/server/v4-sessions-routes.test.ts#L932) supports non-blocking autoScanNativeSessions startup option and disposes cleanly before SQLite closes on rapid shutdown

## packages/daemon/src/server/w2-internal-error-logging.test.ts

[w2-internal-error-logging.test.ts](../../packages/daemon/src/server/w2-internal-error-logging.test.ts) · `node --test packages/daemon/dist/server/w2-internal-error-logging.test.js`

- [L103](../../packages/daemon/src/server/w2-internal-error-logging.test.ts#L103) redactSecrets: removes exact secrets, Bearer credentials, token=/JSON pairs and long opaque hex/base64url values
- [L138](../../packages/daemon/src/server/w2-internal-error-logging.test.ts#L138) formatRouteErrorLine: method + pathname (no query), name, code, message and a 3-frame stack head on ONE line
- [L155](../../packages/daemon/src/server/w2-internal-error-logging.test.ts#L155) writeStderrLine: appends a newline, returns false on destroyed/ended stream, never throws
- [L172](../../packages/daemon/src/server/w2-internal-error-logging.test.ts#L172) (main) route throws Error carrying the daemon token → 500 body byte-identical, exactly one stderr line with method+path+message, token absent
- [L204](../../packages/daemon/src/server/w2-internal-error-logging.test.ts#L204) (non-Error throw) route throws a string containing a session MCP token → still one redacted line
- [L226](../../packages/daemon/src/server/w2-internal-error-logging.test.ts#L226) (4xx) HttpRequestError path does NOT log; body is the specific 4xx payload, not the generic 500
- [L244](../../packages/daemon/src/server/w2-internal-error-logging.test.ts#L244) (headersSent) handler throws after sending a response → no log, connection is closed cleanly
- [L263](../../packages/daemon/src/server/w2-internal-error-logging.test.ts#L263) (unit) the 500 branch can be exercised without a socket: ctx + captured stderr through the same formatter
- [L297](../../packages/daemon/src/server/w2-internal-error-logging.test.ts#L297) (B1 real server) 6 random 24-char base64url passwords in path-like carriers → each literal ABSENT, line still useful
- [L351](../../packages/daemon/src/server/w2-internal-error-logging.test.ts#L351) (B1 control) the SAME carrier without a registered secret is NOT redacted — proves the test exercises the secrets wiring, not a regex
- [L359](../../packages/daemon/src/server/w2-internal-error-logging.test.ts#L359) (live session MCP token) a registered McpPermissionServer session token inside a letter-glued carrier E<token> → literal absent
- [L420](../../packages/daemon/src/server/w2-internal-error-logging.test.ts#L420) (flatten) err.code = 'E\nINJECTED' → exactly ONE stderr line; bare \r in message → exactly ONE line
- [L459](../../packages/daemon/src/server/w2-internal-error-logging.test.ts#L459) (hex rule) \b-less LONG_HEX closes letter-glued tokens (N1) and keeps the 14-message operator readability fixture readable
- [L491](../../packages/daemon/src/server/w2-internal-error-logging.test.ts#L491) (setSecretSource) a server built without secretSource keeps the default [daemonToken]; setSecretSource replaces it
- [L566](../../packages/daemon/src/server/w2-internal-error-logging.test.ts#L566) (throwing secretSource) returns generic 500 body, logs 1 redacted line, keeps daemon healthy, emits 0 unhandledRejections
- [L615](../../packages/daemon/src/server/w2-internal-error-logging.test.ts#L615) (non-array secretSource) falls back to [daemonToken], emits generic 500 body and 1 redacted stderr line, keeps daemon healthy
- [L663](../../packages/daemon/src/server/w2-internal-error-logging.test.ts#L663) (mid-iteration throw) Proxy iterator throwing on 2nd element falls back to [daemonToken], logs 1 line, keeps daemon healthy
- [L724](../../packages/daemon/src/server/w2-internal-error-logging.test.ts#L724) (happy path unchanged) [token, undefined, ""] still redacts the token and tolerates undefined/empty entries

## packages/daemon/src/server/w2-secret-source-wiring.test.ts

[w2-secret-source-wiring.test.ts](../../packages/daemon/src/server/w2-secret-source-wiring.test.ts) · `node --test packages/daemon/dist/server/w2-secret-source-wiring.test.js`

- [L62](../../packages/daemon/src/server/w2-secret-source-wiring.test.ts#L62) a live session token (letter-glued carrier) and a live serve password (path-like carrier) are both absent from the route-error line
- [L109](../../packages/daemon/src/server/w2-secret-source-wiring.test.ts#L109) AUD-P1-17: registers AGENT_DELEGATE_L2_API_KEY in setSecretSource and redacts custom non-Bearer shapes in 500 logs

## packages/daemon/src/services/channel-queue-service.test.ts

[channel-queue-service.test.ts](../../packages/daemon/src/services/channel-queue-service.test.ts) · `node --test packages/daemon/dist/services/channel-queue-service.test.js`

- [L9](../../packages/daemon/src/services/channel-queue-service.test.ts#L9) enqueues FIFO items, emits channel.queue_updated, and drains sequentially when idle
- [L103](../../packages/daemon/src/services/channel-queue-service.test.ts#L103) prevents drainNextIfIdle from stealing turn slot while steeringInFlight is active
- [L151](../../packages/daemon/src/services/channel-queue-service.test.ts#L151) serializes concurrent drains, advances on dispatch failure, and clears queue cleanly

## packages/daemon/src/services/receipt-tracker.test.ts

[receipt-tracker.test.ts](../../packages/daemon/src/services/receipt-tracker.test.ts) · `node --test packages/daemon/dist/services/receipt-tracker.test.js`

- [L99](../../packages/daemon/src/services/receipt-tracker.test.ts#L99) buffers receipt in memory until attachProcessRun, then flushes and promotes on real events only
- [L199](../../packages/daemon/src/services/receipt-tracker.test.ts#L199) promotes MCP via CanonicalAgentEvent when event.category === mcp and skips errored tool_call_finished

## packages/daemon/src/services/scenario-service.test.ts

[scenario-service.test.ts](../../packages/daemon/src/services/scenario-service.test.ts) · `node --test packages/daemon/dist/services/scenario-service.test.js`

- [L60](../../packages/daemon/src/services/scenario-service.test.ts#L60) supports create, get, list, update, and delete with reference validation
- [L150](../../packages/daemon/src/services/scenario-service.test.ts#L150) allows updating builtin scenarios while rejecting delete with 409 CONFLICT
- [L185](../../packages/daemon/src/services/scenario-service.test.ts#L185) promotes a skill to RosterAgent.skillIds and optionally ScenarioProfile.roleSkillGrants atomically

## packages/daemon/src/services/skill-preset.test.ts

[skill-preset.test.ts](../../packages/daemon/src/services/skill-preset.test.ts) · `node --test packages/daemon/dist/services/skill-preset.test.js`

- [L145](../../packages/daemon/src/services/skill-preset.test.ts#L145) parses CRLF, quoted/unquoted scalars, literal/folded blocks, and falls back cleanly
- [L195](../../packages/daemon/src/services/skill-preset.test.ts#L195) formatSkillMarkdown preserves valid frontmatter and prepends clean YAML when omitted
- [L237](../../packages/daemon/src/services/skill-preset.test.ts#L237) creates, lists, gets detail, updates, renames, and deletes skills with 0700/0600 modes and events
- [L366](../../packages/daemon/src/services/skill-preset.test.ts#L366) rejects template path targeting SKILL.md or traversal
- [L405](../../packages/daemon/src/services/skill-preset.test.ts#L405) getDefaultSkillScanRoots returns all 6 standard local skill directories
- [L417](../../packages/daemon/src/services/skill-preset.test.ts#L417) scans isolated $HOME safely without touching auth.json or .credentials.json, flagging invalid candidates
- [L506](../../packages/daemon/src/services/skill-preset.test.ts#L506) rejects symlink escapes, special files, stateDir imports, and pre-validates before mutating; deep-copies & overwrites atomically
- [L692](../../packages/daemon/src/services/skill-preset.test.ts#L692) exposes 3 valid GroupRoom templates, 3 ScenarioProfiles, and 7 v4 builtin roster specs
- [L725](../../packages/daemon/src/services/skill-preset.test.ts#L725) initializeOnStartup handles 0 CLIs installed without failing, preserves empty events_log, and honors marker persistence across restarts
- [L816](../../packages/daemon/src/services/skill-preset.test.ts#L816) upgrades v1 DB safely via presets_v4_initialized.json and decoupled ScenarioProfile seeding
- [L875](../../packages/daemon/src/services/skill-preset.test.ts#L875) keeps Pi available for other presets and repairs a legacy Pi planner only on explicit rebinding
- [L907](../../packages/daemon/src/services/skill-preset.test.ts#L907) initialize binds authenticated installed adapters, preserves user edits, and serializes concurrent calls safely

## packages/daemon/src/services/workspace-roster.test.ts

[workspace-roster.test.ts](../../packages/daemon/src/services/workspace-roster.test.ts) · `node --test packages/daemon/dist/services/workspace-roster.test.js`

- [L117](../../packages/daemon/src/services/workspace-roster.test.ts#L117) returns empty content and null updatedAt on ENOENT, and writes/reads 0600 UTF-8 files
- [L135](../../packages/daemon/src/services/workspace-roster.test.ts#L135) initializeEmptyMarkdownMemory uses noOverwrite and preserves existing content
- [L149](../../packages/daemon/src/services/workspace-roster.test.ts#L149) enforces 1 MiB UTF-8 byte limit on both write and read
- [L178](../../packages/daemon/src/services/workspace-roster.test.ts#L178) rejects symlinks (O_NOFOLLOW) and non-regular files on read, write, and remove
- [L242](../../packages/daemon/src/services/workspace-roster.test.ts#L242) creates, lists, gets, updates, and deletes a repo-less Workspace with 0600 memory & events
- [L308](../../packages/daemon/src/services/workspace-roster.test.ts#L308) creates Git-bound Workspaces with branch auto-detection (including unborn HEAD) and rejects invalid/non-git repos
- [L374](../../packages/daemon/src/services/workspace-roster.test.ts#L374) supports zero-config { path } import for Git repos (.worktreeinclude + docs) and non-Git folder workspaces
- [L438](../../packages/daemon/src/services/workspace-roster.test.ts#L438) validates PATCH repo-less invariants when clearing or keeping repoPath null
- [L517](../../packages/daemon/src/services/workspace-roster.test.ts#L517) reads, updates, and syncs WorkspaceMemory (from_repo & to_repo) with symlink containment & 1 MiB checks
- [L696](../../packages/daemon/src/services/workspace-roster.test.ts#L696) AUD-P1-05: guards active plans with 409 WORKSPACE_IN_USE, cleans leftover plan worktrees/branches on terminal plans, and tolerates missing repoPath on disk
- [L836](../../packages/daemon/src/services/workspace-roster.test.ts#L836) creates, lists, gets, updates, and deletes RosterAgents with skillIds & mcpRefs validation
- [L1002](../../packages/daemon/src/services/workspace-roster.test.ts#L1002) returns 409 ROSTER_AGENT_IN_USE when deleting an agent referenced by messages, execution_plans, or subtasks
- [L1094](../../packages/daemon/src/services/workspace-roster.test.ts#L1094) reads and updates AgentMemo with 0600, O_NOFOLLOW, 1 MiB limit, and memo_updated event

## packages/daemon/src/sessions/parsers.test.ts

[parsers.test.ts](../../packages/daemon/src/sessions/parsers.test.ts) · `node --test packages/daemon/dist/sessions/parsers.test.js`

- [L90](../../packages/daemon/src/sessions/parsers.test.ts#L90) ClaudeSessionParser: encodes Windows/POSIX project dirs, filters subagents/sidecars, deduplicates partials, and reconstructs branches
- [L224](../../packages/daemon/src/sessions/parsers.test.ts#L224) CodexSessionParser: reads .jsonl + .jsonl.zst, reconciles state_5.sqlite, redacts ZDR ciphertext, and enforces Zstd byte cap
- [L360](../../packages/daemon/src/sessions/parsers.test.ts#L360) OpenCodeSessionParser: adapts schema via PRAGMA table_info, filters compaction rows, skips malformed JSON
- [L453](../../packages/daemon/src/sessions/parsers.test.ts#L453) PiSessionParser: parses v3 SessionHeader and parentId multi-branch tree
- [L524](../../packages/daemon/src/sessions/parsers.test.ts#L524) CursorSessionParser: defensively probes globalStorage/workspaceStorage/chats/transcripts, isolates corrupt DB, and enforces supportsNativeResume=false
- [L610](../../packages/daemon/src/sessions/parsers.test.ts#L610) AntigravitySessionParser: reads SQLite + brain artifacts and toggles supportsNativeResume by agy binary presence

## packages/daemon/src/sessions/sessions-services.test.ts

[sessions-services.test.ts](../../packages/daemon/src/sessions/sessions-services.test.ts) · `node --test packages/daemon/dist/sessions/sessions-services.test.js`

- [L133](../../packages/daemon/src/sessions/sessions-services.test.ts#L133) NativeSessionsIndexRepository: supports multi-token FTS5 AND, short-CJK LIKE fallback, quote-only safety, endReason filter, and exact totals
- [L187](../../packages/daemon/src/sessions/sessions-services.test.ts#L187) NativeSessionIndexer: runs two-phase incremental scan, enriches summary metadata from scan-cache.json, prunes vanished files, and disposes safely
- [L277](../../packages/daemon/src/sessions/sessions-services.test.ts#L277) Overlay XDG_DATA_HOME isolation + Drivers forkSession flags & RPC methods
- [L370](../../packages/daemon/src/sessions/sessions-services.test.ts#L370) SafeForkService + DagOrchestrator: forks Claude, Pi, Codex (.zst), and OpenCode into isolated overlays/worktrees without mutating external dirs
- [L814](../../packages/daemon/src/sessions/sessions-services.test.ts#L814) BriefingExtractor: guarantees 2048-4096 UTF-8 bytes on 0-node, 1-word, huge CJK+emoji transcripts, live git status, and virtual workspace handoff

## packages/daemon/src/supervisor/byte-offset-streamer.test.ts

[byte-offset-streamer.test.ts](../../packages/daemon/src/supervisor/byte-offset-streamer.test.ts) · `node --test packages/daemon/dist/supervisor/byte-offset-streamer.test.js`

- [L33](../../packages/daemon/src/supervisor/byte-offset-streamer.test.ts#L33) maintains 100% exact payload-only byteOffset/byteLength across 1, 2, 3, 5, 7, and 64KiB chunk splits of multi-byte UTF-8, CRLF, empty lines, invalid UTF-8, and EOF
- [L127](../../packages/daemon/src/supervisor/byte-offset-streamer.test.ts#L127) handles maxLineBytes exact CRLF split boundaries and recovers exact offsets after oversized lines
- [L265](../../packages/daemon/src/supervisor/byte-offset-streamer.test.ts#L265) streams bidirectional child stdin/stdout/stderr with live RawLogPointer reads, backpressure, EPIPE safety, and 0700/0600 permissions
- [L372](../../packages/daemon/src/supervisor/byte-offset-streamer.test.ts#L372) F7 regressions: rejects pre-planted FIFO immediately without deadlocking, guards readRawLogPointer against OOM & symlinks, and keeps ByteOffsetLineFramer state consistent after callback throws
- [L453](../../packages/daemon/src/supervisor/byte-offset-streamer.test.ts#L453) Blocker-1 / Bug 2 & writeStdin+closeStdin regressions: throwing/rejecting stdio callbacks emit ZERO unhandledRejection events and concurrent unawaited writeStdin + closeStdin delivers 100% of bytes
- [L566](../../packages/daemon/src/supervisor/byte-offset-streamer.test.ts#L566) F7-A regression: classifies 0o000 FIFOs (reader-less & active reader), 0o000 Unix domain sockets, and 0o000 dirs as NOT_A_REGULAR_FILE fast across PrivateLogFileWriter, prepareRunLogFiles, spawnManaged, and readRawLogPointer

## packages/daemon/src/supervisor/supervisor.test.ts

[supervisor.test.ts](../../packages/daemon/src/supervisor/supervisor.test.ts) · `node --test packages/daemon/dist/supervisor/supervisor.test.js`

- [L69](../../packages/daemon/src/supervisor/supervisor.test.ts#L69) detects backend across all tiers, honors AGENT_DELEGATE_SUPERVISOR_BACKEND, and rejects invalid/unavailable overrides
- [L165](../../packages/daemon/src/supervisor/supervisor.test.ts#L165) builds exact Tier 1 systemd-run argv, sanitizes unit names, inspects units, and escalates stop -> SIGKILL
- [L258](../../packages/daemon/src/supervisor/supervisor.test.ts#L258) REAL Tier 2 subreaper reaps setsid SIGTERM-ignoring grandchildren on BOTH stop(graceMs) AND natural main-child exit with zero stdout/stderr wrapper noise
- [L378](../../packages/daemon/src/supervisor/supervisor.test.ts#L378) REAL Tier 3 process_group handles SIGTERM->SIGKILL reaping, wall-clock timeoutMs, shutdownAll(), and ENOENT
- [L467](../../packages/daemon/src/supervisor/supervisor.test.ts#L467) F8: parses adversarial /proc/<pid>/stat comm strings and satisfies the complete 9-case fail-safe reconciler matrix
- [L692](../../packages/daemon/src/supervisor/supervisor.test.ts#L692) F8 REAL OS integration: reaps genuine verified orphan while leaving live bystander PIDs with mismatched startTicks or boot_id completely UNSIGNALED & ALIVE
- [L884](../../packages/daemon/src/supervisor/supervisor.test.ts#L884) F6 Bug 3 & F8 Bug 4 regressions: Tier 3 process_group stop(150) AND reconcileStartup(150) both reap SIGTERM-ignoring DEVNULL subchildren when the group leader exits on SIGTERM
- [L1032](../../packages/daemon/src/supervisor/supervisor.test.ts#L1032) F6 Bug 5 & Polish regressions: rejects non-finite graceMs/timeoutMs, short-circuits detectBackend, preserves stop vs timeout precedence & mid-timeout stopRequested=false, and reports subreaper TOCTOU accurately
- [L1298](../../packages/daemon/src/supervisor/supervisor.test.ts#L1298) F6-A regression: Tier 3 handle.wait() awaits in-flight stopPromise so SIGTERM-ignoring DEVNULL subchildren are ALREADY DEAD the instant wait() resolves (both timeoutMs and unawaited stop)
- [L1417](../../packages/daemon/src/supervisor/supervisor.test.ts#L1417) F6/F7-B regression: validates maxLineBytes upfront with zero child/log/DB leaks, prevents ENOENT unhandled error crash, and hardens timeout performStop against closed DB
- [L1540](../../packages/daemon/src/supervisor/supervisor.test.ts#L1540) F6 closed-DB exitPromise regression (standalone Node 22 --unhandled-rejections=throw): never crashes on Case A (no wait), Case B1 (late wait after timeoutMs), or Case B2 (late wait after normal exit)
- [L1822](../../packages/daemon/src/supervisor/supervisor.test.ts#L1822) F6 Defect 1 regression (standalone Node 22 --unhandled-rejections=throw): closed DB before shutdownAll() or explicit handle.stop() still reaps 100% of Tier 2 (subreaper + setsid grandchild) and Tier 3 (process_group + SIGTERM-ignoring subchild) trees, and invalid graceMs never disarms timeoutMs
- [L2285](../../packages/daemon/src/supervisor/supervisor.test.ts#L2285) F6 Defect 2 regression (standalone Node 22 --unhandled-rejections=throw): post-spawn markRunning() DB failure tears down Tier 2 & Tier 3 trees with 0 leaked log FDs and natural exit, and concurrent store.close() never masks async ENOENT
- [L2658](../../packages/daemon/src/supervisor/supervisor.test.ts#L2658) F6 Tier 3 post-SIGKILL settle anti-flake regression (5x back-to-back): store.close() -> handle.stop(60) yields immediate ESRCH on leader, SIGTERM-ignoring DEVNULL subchild, and -pgid with 0 Z/X zombie hits
- [L2824](../../packages/daemon/src/supervisor/supervisor.test.ts#L2824) W2 L1 regression: Tier 3 process_group NATURAL leader exit sweeps a same-pgid SIGTERM-ignoring DEVNULL descendant; status stays completed/stopRequested=false from the LEADER exit code
- [L2922](../../packages/daemon/src/supervisor/supervisor.test.ts#L2922) W2 L2 regression: Tier 3 natural exit with a stdio-INHERITING same-pgid descendant still resolves wait() within the naturalExitGraceMs bound with true leader exit facts and no lost stdout
- [L3031](../../packages/daemon/src/supervisor/supervisor.test.ts#L3031) W2 controls: stdio-inheriting same-pgid descendant on process_group + explicit stop() still yields stopped/reaped, and the identical natural-exit tree under subreaper still reaps and resolves
- [L3153](../../packages/daemon/src/supervisor/supervisor.test.ts#L3153) W2 L2 bound: natural exit with a pipe-inheriting descendant OUTSIDE the leader pgid (setsid) still resolves wait() completed within the naturalExitGraceMs drain bound, keeps every leader line, and never writes into a closed log
- [L3252](../../packages/daemon/src/supervisor/supervisor.test.ts#L3252) AUD-P2-07: stopWin32ProcessTree runs graceful taskkill /PID /T then forced taskkill /PID /T /F when child stays open

## packages/desktop/scripts/desktop.test.mjs

[desktop.test.mjs](../../packages/desktop/scripts/desktop.test.mjs) · `node --test packages/desktop/scripts/desktop.test.mjs`

- [L30](../../packages/desktop/scripts/desktop.test.mjs#L30) validates the real packages/desktop manifest, capabilities, icons, and zero npm dependencies
- [L39](../../packages/desktop/scripts/desktop.test.mjs#L39) rejects local command permissions in capabilities/default.json and bundle.resources in tauri.conf.json
- [L113](../../packages/desktop/scripts/desktop.test.mjs#L113) generates valid RGBA PNG and ICO icons in a temp directory
- [L127](../../packages/desktop/scripts/desktop.test.mjs#L127) stages portable Node runtime layout cleanly with zero symlinks and zero native addons

## packages/shared/src/api/api.test.ts

[api.test.ts](../../packages/shared/src/api/api.test.ts) · `node --test packages/shared/dist/api/api.test.js`

- [L186](../../packages/shared/src/api/api.test.ts#L186) validates DaemonInfo, DaemonListeningBanner, DaemonStatusResponse, HealthResponse & DoctorScanRequest
- [L245](../../packages/shared/src/api/api.test.ts#L245) validates EventsQuerySchema string/number coercion and boundary rejections
- [L291](../../packages/shared/src/api/api.test.ts#L291) validates CreateDriverRunRequest/Response, DriverRunDetailResponse & AbortDriverRunResponse
- [L365](../../packages/shared/src/api/api.test.ts#L365) validates Permissions REST DTOs, permissionDecisionToStatus, toPermissionRequestRecord & ApiErrorResponse
- [L475](../../packages/shared/src/api/api.test.ts#L475) validates SafeSkillNameSchema, getUtf8ByteLength, and 1 MiB MemoryMarkdownSchema boundary
- [L513](../../packages/shared/src/api/api.test.ts#L513) validates Workspace CRUD, WorkspaceMemory & Repo-Doc Sync DTOs including repo-less constraints
- [L613](../../packages/shared/src/api/api.test.ts#L613) validates RosterAgent, AgentMemo, Skills, Local Scan/Import, RoomTemplate & Presets DTOs
- [L770](../../packages/shared/src/api/api.test.ts#L770) validates CreateDriverRunRequestSchema backwards compatibility and rosterAgentId / skillIds support
- [L818](../../packages/shared/src/api/api.test.ts#L818) validates Channel creation, GroupRoom updates, query & response DTOs
- [L968](../../packages/shared/src/api/api.test.ts#L968) validates Channel Messages, DirectorInstruction & GroupRoom Continue/Pause DTOs
- [L1149](../../packages/shared/src/api/api.test.ts#L1149) validates RequirementCard Extract, Patch & Handoff DTOs
- [L1274](../../packages/shared/src/api/api.test.ts#L1274) validates plan listing, detail, approve (omitted baselineMode stays undefined), pause, resume & cancel DTOs
- [L1447](../../packages/shared/src/api/api.test.ts#L1447) validates Diff, Merge, PR, Subtask Steering & Logs DTOs
- [L1644](../../packages/shared/src/api/api.test.ts#L1644) validates CreateWorkspaceRequestSchema zero-config path import, conflicts, kind/worktreeInclude & ListScenarios DTOs
- [L1753](../../packages/shared/src/api/api.test.ts#L1753) validates DriversModelsResponseSchema, ModelProbeEngineEntrySchema & ReadonlyEngineProbeSchema
- [L1817](../../packages/shared/src/api/api.test.ts#L1817) validates CreateDriverRunRequestSchema.effort and all 9 v4-runtime DTO schemas
- [L1964](../../packages/shared/src/api/api.test.ts#L1964) validates GetWorkspaceDiffQuerySchema defaults, boolean coercion & rejections
- [L1994](../../packages/shared/src/api/api.test.ts#L1994) validates DiffDecision, DiffRevert, DiffUndo, WorkspaceApply, SilentGitInit & WorktreeSnapshot DTOs
- [L2199](../../packages/shared/src/api/api.test.ts#L2199) validates CreateDriverRunRequestSchema.forkSession optional boolean
- [L2224](../../packages/shared/src/api/api.test.ts#L2224) validates ListNativeSessionsQuerySchema string coercion, defaults, bounds & ListNativeSessionsResponseSchema
- [L2322](../../packages/shared/src/api/api.test.ts#L2322) validates Reindex, Transcript, Briefing, Fork, Handoff & ScanRoots schemas

## packages/shared/src/api/v4-assets.test.ts

[v4-assets.test.ts](../../packages/shared/src/api/v4-assets.test.ts) · `node --test packages/shared/dist/api/v4-assets.test.js`

- [L59](../../packages/shared/src/api/v4-assets.test.ts#L59) reuses 6-CLI AssetTargetCliIdSchema across all Asset Sync, Backup, Conflict & Guardrail schemas
- [L154](../../packages/shared/src/api/v4-assets.test.ts#L154) validates ScenarioMcpMount allowedToolsMode, ScenarioValidationLimits & Scenario CRUD/Promote contracts
- [L272](../../packages/shared/src/api/v4-assets.test.ts#L272) validates ContextDeliveryReceipt extensions, ReceiptSummaryCountsSchema & DriverRunReceiptResponseSchema
- [L342](../../packages/shared/src/api/v4-assets.test.ts#L342) enforces CreateMcpAssetRequest & UpdateMcpAssetRequest security rules while permitting --flag=value & ?k=v
- [L436](../../packages/shared/src/api/v4-assets.test.ts#L436) validates Overview, Sync, Memory, Absorb, Conflict, Backup & McpHubQuery DTOs

## packages/shared/src/domain/domain.test.ts

[domain.test.ts](../../packages/shared/src/domain/domain.test.ts) · `node --test packages/shared/dist/domain/domain.test.js`

- [L117](../../packages/shared/src/domain/domain.test.ts#L117) validates core enum sets and terminal status helper
- [L127](../../packages/shared/src/domain/domain.test.ts#L127) enforces SafeNativeSessionId, SafeSessionId, and EntityId CLI flag & traversal guards
- [L177](../../packages/shared/src/domain/domain.test.ts#L177) enforces RelativeAllowPathSchema / RepoRelativeAllowPathSchema & normalizeAllowPath
- [L269](../../packages/shared/src/domain/domain.test.ts#L269) validates ISO-8601 timestamps with timezone offsets and rejects calendar roll-over & out-of-range times
- [L312](../../packages/shared/src/domain/domain.test.ts#L312) validates Workspace (repo-bound vs repo-less) and WorkspaceMemory
- [L406](../../packages/shared/src/domain/domain.test.ts#L406) validates RosterAgent, McpServerRef, EphemeralAgentSpec/Agent, Skill, AgentMemo, and Planner
- [L539](../../packages/shared/src/domain/domain.test.ts#L539) validates Channel (GroupRoom \| PlannerChannel), ChannelMember, RoomAgentSession, Message, DirectorInstruction & RequirementCard
- [L814](../../packages/shared/src/domain/domain.test.ts#L814) validates IntegrationWorktree, ExecutionPlan, SubtaskWorktree, Subtask XOR/DAG guards, SubtaskRun, PermissionRequest & ProcessRunRecord
- [L1155](../../packages/shared/src/domain/domain.test.ts#L1155) validates all authoritative v4 enums and backward-compatible defaults on Workspace, RosterAgent, Channel & ProcessRunRecord
- [L1342](../../packages/shared/src/domain/domain.test.ts#L1342) validates ScenarioProfile, Asset Hub, NativeSession, Diff & Receipt schemas
- [L1578](../../packages/shared/src/domain/domain.test.ts#L1578) validates M2 MessageMetadataSchema extensions while preserving backward compatibility
- [L1641](../../packages/shared/src/domain/domain.test.ts#L1641) validates M3 DiffHunk, DiffFileEntry & ScopedDiffResponse extensions while preserving backward compatibility
- [L1744](../../packages/shared/src/domain/domain.test.ts#L1744) validates M4 NativeSessionStorageKind, NativeSessionBranch, NativeSessionScanDiagnostic & backward-compatible NativeSessionSummary/NormalizedSessionNode extensions

## packages/shared/src/drivers/drivers.test.ts

[drivers.test.ts](../../packages/shared/src/drivers/drivers.test.ts) · `node --test packages/shared/dist/drivers/drivers.test.js`

- [L22](../../packages/shared/src/drivers/drivers.test.ts#L22) validates DEFAULT_DRIVER_CAPABILITIES for all 4 adapters and fallback capability profiles
- [L62](../../packages/shared/src/drivers/drivers.test.ts#L62) validates RawLogPointer non-negative integer byte offsets and rejects negative/float/NaN
- [L109](../../packages/shared/src/drivers/drivers.test.ts#L109) enforces QuotaWindow bounds and exact conservative admission math
- [L250](../../packages/shared/src/drivers/drivers.test.ts#L250) validates DoctorReport when CLIs are missing (installed: false) and when installed with quota

## packages/shared/src/events/events.test.ts

[events.test.ts](../../packages/shared/src/events/events.test.ts) · `node --test packages/shared/dist/events/events.test.js`

- [L49](../../packages/shared/src/events/events.test.ts#L49) parses and narrows all 11 canonical event variants including optional edge cases
- [L151](../../packages/shared/src/events/events.test.ts#L151) rejects malformed canonical event variants and unsafe session identifiers
- [L233](../../packages/shared/src/events/events.test.ts#L233) validates EventEnvelope seq_id >= 1 and nullable scope fields
- [L275](../../packages/shared/src/events/events.test.ts#L275) deeply validates EventEnvelope.payload against nested non-JSON values, cycles, non-plain objects, and accepts shared DAGs
- [L470](../../packages/shared/src/events/events.test.ts#L470) validates all WsClientFrame and WsServerFrame variants including cursor bounds and truncation invariants
- [L575](../../packages/shared/src/events/events.test.ts#L575) parses and narrows all 13 M3 domain event types and validates EventEnvelope compatibility
- [L700](../../packages/shared/src/events/events.test.ts#L700) parses and narrows all 14 M4 domain event types, combined DomainEventSchema, and EventEnvelope compatibility
- [L911](../../packages/shared/src/events/events.test.ts#L911) parses and narrows all 15 M5 domain event types, DOMAIN_EVENT_PAYLOAD_SCHEMAS, DomainEventSchema, and EventEnvelope compatibility
- [L1201](../../packages/shared/src/events/events.test.ts#L1201) parses and narrows all 7 v4 domain event types, DOMAIN_EVENT_PAYLOAD_SCHEMAS, DomainEventSchema, and EventEnvelope compatibility

## packages/shared/src/index.test.ts

[index.test.ts](../../packages/shared/src/index.test.ts) · `node --test packages/shared/dist/index.test.js`

- [L50](../../packages/shared/src/index.test.ts#L50) re-exports all canonical schemas, constants, and helpers with zero GLOSSARY Avoid synonyms

## packages/shared/src/mcp/mcp.test.ts

[mcp.test.ts](../../packages/shared/src/mcp/mcp.test.ts) · `node --test packages/shared/dist/mcp/mcp.test.js`

- [L33](../../packages/shared/src/mcp/mcp.test.ts#L33) exposes exact 7 Planner MCP tool names cleanly separated from approve_tool
- [L55](../../packages/shared/src/mcp/mcp.test.ts#L55) validates list_roster_agents input defaults and output summary schema
- [L84](../../packages/shared/src/mcp/mcp.test.ts#L84) validates propose_plan diamond DAG topological order and rejects empty, duplicate, unknown, and cyclic DAGs
- [L208](../../packages/shared/src/mcp/mcp.test.ts#L208) validates update_plan_dag static & stateful invariants via validatePlanDagUpdate
- [L338](../../packages/shared/src/mcp/mcp.test.ts#L338) validates inspect_subtask, review_subtask, submit_final_delivery & validateFinalDeliveryReadiness
- [L616](../../packages/shared/src/mcp/mcp.test.ts#L616) validates approve_tool MCP input & output schemas and aliases
- [L661](../../packages/shared/src/mcp/mcp.test.ts#L661) validates delegate_subtask input & output schemas

## packages/web/src/client/components/settings/assets-scenarios.test.tsx

[assets-scenarios.test.tsx](../../packages/web/src/client/components/settings/assets-scenarios.test.tsx) · `node --test packages/web/dist/client/components/settings/assets-scenarios.test.js`

- [L508](../../packages/web/src/client/components/settings/assets-scenarios.test.tsx#L508) opens AssetsView from LeftSidebar, toggles 6-CLI defaults, resolves conflict merge, and restores backup snapshot
- [L713](../../packages/web/src/client/components/settings/assets-scenarios.test.tsx#L713) validates MCP envKeys (zero plaintext secrets), checks Memory guardrails + @AGENTS.md bridge, and performs Scenario CRUD + promote-skill
- [L973](../../packages/web/src/client/components/settings/assets-scenarios.test.tsx#L973) enforces zero "沙箱" wording and zero <13px font sizes across M5 components and CSS

## packages/web/src/client/components/stream/scenario-receipt-rail.test.tsx

[scenario-receipt-rail.test.tsx](../../packages/web/src/client/components/stream/scenario-receipt-rail.test.tsx) · `node --test packages/web/dist/client/components/stream/scenario-receipt-rail.test.js`

- [L327](../../packages/web/src/client/components/stream/scenario-receipt-rail.test.tsx#L327) hydrates contextReceipt from /api/driver-runs/:runId/receipt on channel load, reacts to WS context.receipt_updated, and promotes skill via ReceiptPopover
- [L509](../../packages/web/src/client/components/stream/scenario-receipt-rail.test.tsx#L509) routes asset.sync_status_changed WS event to assetScenarioStore refresh when mounted or marks stale when unmounted

## packages/web/src/index.test.ts

[index.test.ts](../../packages/web/src/index.test.ts) · `node --test packages/web/dist/index.test.js`

- [L13](../../packages/web/src/index.test.ts#L13) builds validated WebSocket auth and subscribe client frames
- [L35](../../packages/web/src/index.test.ts#L35) validates createInitialCursorStreamState safe-integer cursor bounds
- [L57](../../packages/web/src/index.test.ts#L57) preserves client cursor across authenticated -> replay -> duplicate -> replay_complete -> live lifecycle
- [L130](../../packages/web/src/index.test.ts#L130) tracks replay_truncated without prematurely advancing client cursor before available replay events

## packages/web/src/left-center.test.tsx

[left-center.test.tsx](../../packages/web/src/left-center.test.tsx) · `node --test packages/web/dist/left-center.test.js`

- [L399](../../packages/web/src/left-center.test.tsx#L399) renders Badge, Button, Modal, Drawer, EmptyState and sanitizes MarkdownView safely
- [L503](../../packages/web/src/left-center.test.tsx#L503) shows #token= & agent-delegate ui hints, surfaces 401 errors, and authenticates via appStore
- [L560](../../packages/web/src/left-center.test.tsx#L560) renders workspaces, pinned/regular channels, inline rename/delete, two-tier Settings nav, and office-mode Topbar WT hiding
- [L795](../../packages/web/src/left-center.test.tsx#L795) renders GroupRoom stream, live deltas, permission card, safety valve, @mention, /skill, and director cue
- [L1098](../../packages/web/src/left-center.test.tsx#L1098) renders inline ExecutionPlan approval card and handles 409 DIRTY_WORKING_TREE clean_head vs dirty_snapshot choice
- [L1261](../../packages/web/src/left-center.test.tsx#L1261) renders bidirectional RequirementCard provenance links and auto-scrolls dirty tree & permission cards
- [L1517](../../packages/web/src/left-center.test.tsx#L1517) WorkspaceImportDialog supports zero-config local path import, Tauri folder picker, and virtual space creation
- [L1601](../../packages/web/src/left-center.test.tsx#L1601) CommandPalette filters commands, navigates to settings, and cycles theme
- [L1627](../../packages/web/src/left-center.test.tsx#L1627) MemoryDrawer loads, saves, and syncs WorkspaceMemory (from_repo/to_repo) and AgentMemo
- [L1725](../../packages/web/src/left-center.test.tsx#L1725) MemoryDrawer supports inline two-step Clear for Workspace Memory and Agent Memo
- [L1819](../../packages/web/src/left-center.test.tsx#L1819) SettingsView supports Roster CRUD (monogram, domain, canDelegate, toggle, delete), Scenarios, Assets skills scan/import, and Engines Doctor scan
- [L2070](../../packages/web/src/left-center.test.tsx#L2070) HandoffModal extracts RequirementCard, confirms edits, and hands off to explicit or auto-created Planner
- [L2204](../../packages/web/src/left-center.test.tsx#L2204) enforces v4 Studio CSS breakpoints and ClearType typography without -webkit-font-smoothing: antialiased

## packages/web/src/m2-stream-settings.test.tsx

[m2-stream-settings.test.tsx](../../packages/web/src/m2-stream-settings.test.tsx) · `node --test packages/web/dist/m2-stream-settings.test.js`

- [L460](../../packages/web/src/m2-stream-settings.test.tsx#L460) WorkTrace enforces 4-state fold priority: manual override > error/permission > running > completed collapsed
- [L528](../../packages/web/src/m2-stream-settings.test.tsx#L528) DelegationList + SubtaskDetailDrawer + LeftSidebar handle Tier-1/Tier-2 child nodes, pause/continue/logs/reassign
- [L768](../../packages/web/src/m2-stream-settings.test.tsx#L768) ChangedFilesStrip renders outside <details> and focuses/scrolls matching RightWorkbench .diff-file-block.is-focused
- [L931](../../packages/web/src/m2-stream-settings.test.tsx#L931) PlanApprovalCard supports autoApprovePlans toggle and DIRTY_WORKING_TREE recovery choices
- [L1094](../../packages/web/src/m2-stream-settings.test.tsx#L1094) RfcReviewControls + RfcConsensusCard switch rfcRule, render rebuttalTarget, lock CONSENSUS LOCKED, and handoff via /api/plans/from-rfc
- [L1320](../../packages/web/src/m2-stream-settings.test.tsx#L1320) EmptyThreadStarter distinguishes git vs folder workspaces with zero forbidden Sandbox wording
- [L1381](../../packages/web/src/m2-stream-settings.test.tsx#L1381) UnifiedComposer handles specialist vs orchestrator routing, hides unsupported xhigh effort, shows honest folder pill, and executes mid-flight Steer/Queue/Abort
- [L1598](../../packages/web/src/m2-stream-settings.test.tsx#L1598) RosterView handles cold adapter default efforts, supportedEfforts filtering when loaded, zero Sandbox wording, and Agent Memo save
- [L1687](../../packages/web/src/m2-stream-settings.test.tsx#L1687) EnginesView renders 4 executable engines + 2 readonly integrations and triggers refresh on rescan
- [L1749](../../packages/web/src/m2-stream-settings.test.tsx#L1749) does not leak selectedScenarioId or Channel A activeScenarioId into Channel B (activeScenarioId: null) across CenterStream and SettingsView

## packages/web/src/m3-diff-worktree.test.tsx

[m3-diff-worktree.test.tsx](../../packages/web/src/m3-diff-worktree.test.tsx) · `node --test packages/web/dist/m3-diff-worktree.test.js`

- [L369](../../packages/web/src/m3-diff-worktree.test.tsx#L369) supports 4-scope selector, Unified/Split toggle, non-blocking Keep, Revert + dimmed Undo, inline + comment anchor -> composer, Apply to main & Create PR
- [L761](../../packages/web/src/m3-diff-worktree.test.tsx#L761) Topbar #btn-worktree-gc + <WorktreeGcDialog /> shows 15 slots, protected badges, 还原现场, and 在 Diff 中查看
- [L929](../../packages/web/src/m3-diff-worktree.test.tsx#L929) UnifiedComposer handles silent-git-init confirmation flow on folder workspace and unlocks local \| worktree switcher
- [L1054](../../packages/web/src/m3-diff-worktree.test.tsx#L1054) reflects live workspace.files_changed -> scopedDiff (last_turn) in ChangedFilesStrip, focuses DiffReviewPane, and enforces Folder vocab + zero <13px / zero 沙箱 redlines

## packages/web/src/m4-sessions.test.tsx

[m4-sessions.test.tsx](../../packages/web/src/m4-sessions.test.tsx) · `node --test packages/web/dist/m4-sessions.test.js`

- [L629](../../packages/web/src/m4-sessions.test.tsx#L629) handles empty state -> 立即扫描本机历史, 6-source/endReason filters, controlled FTS cursor, badges, branch switcher, Cursor & virtual workspace guards, BriefingHandoffDialog, Safe Fork, and scan-roots Modal
- [L1192](../../packages/web/src/m4-sessions.test.tsx#L1192) enforces zero "沙箱" wording and zero <13px UI typography across M4 session components & CSS

## packages/web/src/phase3-ux.test.tsx

[phase3-ux.test.tsx](../../packages/web/src/phase3-ux.test.tsx) · `node --test packages/web/dist/phase3-ux.test.js`

- [L320](../../packages/web/src/phase3-ux.test.tsx#L320) renders honest empty state in CenterStream when no workspaces exist, opening import dialog or engines settings
- [L368](../../packages/web/src/phase3-ux.test.tsx#L368) supports inline channel rename, pin toggle, and two-step delete confirmation in LeftSidebar
- [L486](../../packages/web/src/phase3-ux.test.tsx#L486) opens RoomMembersModal from group header member button and supports real-time member add, roleInRoom update, and removal
- [L615](../../packages/web/src/phase3-ux.test.tsx#L615) accepts a draft in an unassigned planner channel, retries setup, and sends the original message
- [L811](../../packages/web/src/phase3-ux.test.tsx#L811) isolates subtask streams from planner bubbles, renders persisted metadata.thinking in work-trace, plan deps, adjust, and cancel
- [L1033](../../packages/web/src/phase3-ux.test.tsx#L1033) displays group routing tier/adapterId/latencyMs and HandoffModal extractionMode (llm vs fallback)
- [L1147](../../packages/web/src/phase3-ux.test.tsx#L1147) SettingsView edits existing RosterAgent (monogram, domain, canDelegate, reasoningEffort) and persists via PATCH
- [L1232](../../packages/web/src/phase3-ux.test.tsx#L1232) auto-collapses diff pane on group rooms, preserves composerDraft across Settings Esc exit, and traps Modal/Drawer focus

## packages/web/src/stores.test.ts

[stores.test.ts](../../packages/web/src/stores.test.ts) · `node --test packages/web/dist/stores.test.js`

- [L153](../../packages/web/src/stores.test.ts#L153) extracts #token from URL hash, persists to sessionStorage, and scrubs address bar
- [L192](../../packages/web/src/stores.test.ts#L192) attaches Bearer token, serializes queries/bodies across M1-M6 endpoints, and surfaces 409/401
- [L269](../../packages/web/src/stores.test.ts#L269) handles CONNECTING -> REPLAYING -> LIVE, deduplicates seq_id, catches up replay_truncated, and reconnects
- [L404](../../packages/web/src/stores.test.ts#L404) isolates catchupPromise across rapid reconnects and breaks cleanly on zero cursor progress
- [L526](../../packages/web/src/stores.test.ts#L526) appStore loads initial data, resolves permissions, and prevents usage double-counting across agent.* & subtask_run.output
- [L702](../../packages/web/src/stores.test.ts#L702) appStore preserves runUsageWatermarks across refreshRuntimeStatus and loadInitialData for in-flight runs
- [L862](../../packages/web/src/stores.test.ts#L862) chatStore manages group rooms, auto-creates planner on handoff when 0 exist, and buffers agent.* streams
- [L993](../../packages/web/src/stores.test.ts#L993) planStore intercepts 409 DIRTY_WORKING_TREE, retries with dirty_snapshot, and skips getPlanDiff after merge
- [L1121](../../packages/web/src/stores.test.ts#L1121) appStore supports workspace, roster, memo, skill CRUD/scan/import, presets, and M3/run WS reducers
- [L1341](../../packages/web/src/stores.test.ts#L1341) chatStore and planStore reduce M4/M5 WS events cleanly (channels, pauses, subtasks, worktree conflicts)
- [L1503](../../packages/web/src/stores.test.ts#L1503) appStore auto-dismisses success/info notifications after timeout while keeping warning/error persistent (AUD-P1-08)
- [L1539](../../packages/web/src/stores.test.ts#L1539) chatStore creates a new planner channel when autoCreatePlannerChannel is true even if planners exist (AUD-P1-15)
- [L1658](../../packages/web/src/stores.test.ts#L1658) planStore handles createPlanPr({ cleanupWorktrees: true }), 409 WORKTREE_CLEANED, and loadPlanDetail without mutating selectedPlanId (AUD-P2-02, AUD-P2-08)
- [L1776](../../packages/web/src/stores.test.ts#L1776) renders starter App shell with React 19 SSR and mounts/unmounts cleanly in happy-dom
- [L1812](../../packages/web/src/stores.test.ts#L1812) vocab.ts maps git, folder (office), and virtual workspace vocabulary accurately
- [L1878](../../packages/web/src/stores.test.ts#L1878) desktop-bridge.ts falls back cleanly in browser mode and bridges Tauri IPC & daemon:reconnected
- [L1971](../../packages/web/src/stores.test.ts#L1971) appStore bypasses TokenGate via Tauri get_daemon_connection, handles daemon:reconnected, and falls back to #token= in browser
- [L2154](../../packages/web/src/stores.test.ts#L2154) appStore handles 3-state theme cycling, two-tier Settings with composerDraft preservation, importWorkspace, toggleChannelPin, and scenarios
- [L2304](../../packages/web/src/stores.test.ts#L2304) M2 appStore & chatStore: loadDriversModels, composerAnchors, focusedDiffFilePath, steer/queue/abort, and RFC synthesis/handoff
- [L2568](../../packages/web/src/stores.test.ts#L2568) M3 ApiClient, appStore, planStore syncAfterWorkspaceApply, silentGitInit, worktree GC & WS reducers
- [L2984](../../packages/web/src/stores.test.ts#L2984) M4 ApiClient 8 native-session methods, createNativeSessionStore debounce/race-guards/reset, and appStore native_session.indexed WS refresh

## packages/web/src/workbench.test.tsx

[workbench.test.tsx](../../packages/web/src/workbench.test.tsx) · `node --test packages/web/dist/workbench.test.js`

- [L417](../../packages/web/src/workbench.test.tsx#L417) renders unified & split diff, filters 4-scope selector, pauses subtask, applies workspace, and invokes Tauri open_external_editor
- [L630](../../packages/web/src/workbench.test.tsx#L630) bootstraps TokenGate, authenticates into Studio, toggles CommandPalette/Diff/Settings, and renders notifications
- [L911](../../packages/web/src/workbench.test.tsx#L911) handles narrow <=1023px responsive split-pane & drawer and bypasses TokenGate in Tauri Desktop mode

## tests/e2e-wave2/suites/w2-01-m3-roster-skills-presets-memory.test.mjs

[w2-01-m3-roster-skills-presets-memory.test.mjs](../../tests/e2e-wave2/suites/w2-01-m3-roster-skills-presets-memory.test.mjs) · `node --test tests/e2e-wave2/suites/w2-01-m3-roster-skills-presets-memory.test.mjs`

- [L8](../../tests/e2e-wave2/suites/w2-01-m3-roster-skills-presets-memory.test.mjs#L8) verifies doctor, presets, room templates, git/repo-less workspaces, two-level memory sync, skill scan/import + symlink rejection, roster CRUD, and sandbox mount

## tests/e2e-wave2/suites/w2-02-m4-group-router-director-cards.test.mjs

[w2-02-m4-group-router-director-cards.test.mjs](../../tests/e2e-wave2/suites/w2-02-m4-group-router-director-cards.test.mjs) · `node --test tests/e2e-wave2/suites/w2-02-m4-group-router-director-cards.test.mjs`

- [L8](../../tests/e2e-wave2/suites/w2-02-m4-group-router-director-cards.test.mjs#L8) verifies GroupRoom modes, L0/L1 routing, safety valve pause/continue, Director Cue, delta session reuse, read-only/toolless enforcement, and RequirementCard handoff

## tests/e2e-wave2/suites/w2-03-m5-planner-dag-worktrees-merge.test.mjs

[w2-03-m5-planner-dag-worktrees-merge.test.mjs](../../tests/e2e-wave2/suites/w2-03-m5-planner-dag-worktrees-merge.test.mjs) · `node --test tests/e2e-wave2/suites/w2-03-m5-planner-dag-worktrees-merge.test.mjs`

- [L8](../../tests/e2e-wave2/suites/w2-03-m5-planner-dag-worktrees-merge.test.mjs#L8) runs dirty repo -> propose_plan -> 409/dirty_snapshot -> parallel codex/opencode/pi + permission resolve -> review/delivery -> diff/logs -> merge + GC
- [L209](../../tests/e2e-wave2/suites/w2-03-m5-planner-dag-worktrees-merge.test.mjs#L209) enforces negative gates: non-planner MCP -32601, allow_paths_violation merge abort + worktree retention, and rate_limited worktree/session preservation

## tests/e2e-wave2/suites/w2-04-m6-spa-static-ws-runtime.test.mjs

[w2-04-m6-spa-static-ws-runtime.test.mjs](../../tests/e2e-wave2/suites/w2-04-m6-spa-static-ws-runtime.test.mjs) · `node --test tests/e2e-wave2/suites/w2-04-m6-spa-static-ws-runtime.test.mjs`

- [L26](../../tests/e2e-wave2/suites/w2-04-m6-spa-static-ws-runtime.test.mjs#L26) verifies built web dist assets, SPA static/fallback/security routes, agent-delegate ui CLI, runtime status, and WS first-frame after_seq replay

## tests/e2e-wave2/suites/w2-05-m5-dag-steering-conflict-pr.test.mjs

[w2-05-m5-dag-steering-conflict-pr.test.mjs](../../tests/e2e-wave2/suites/w2-05-m5-dag-steering-conflict-pr.test.mjs) · `node --test tests/e2e-wave2/suites/w2-05-m5-dag-steering-conflict-pr.test.mjs`

- [L30](../../tests/e2e-wave2/suites/w2-05-m5-dag-steering-conflict-pr.test.mjs#L30) 1. executes mid-flight update_plan_dag (add, update with ephemeralSpec toggle, cancel) on a running DAG
- [L239](../../tests/e2e-wave2/suites/w2-05-m5-dag-steering-conflict-pr.test.mjs#L239) 2. supports user steering: plan pause/resume and subtask pause/continue/reassign
- [L395](../../tests/e2e-wave2/suites/w2-05-m5-dag-steering-conflict-pr.test.mjs#L395) 3. handles merge_conflict resolution via integration merge + continue (AUD-P1-04 baseCommit advancement)
- [L581](../../tests/e2e-wave2/suites/w2-05-m5-dag-steering-conflict-pr.test.mjs#L581) 4. executes POST /api/plans/:id/create-pr against a real bare git remote + fake gh binary with cleanupWorktrees=true

## tests/e2e-wave2/suites/w2-06-m2-v4-routing-steer-rfc.test.mjs

[w2-06-m2-v4-routing-steer-rfc.test.mjs](../../tests/e2e-wave2/suites/w2-06-m2-v4-routing-steer-rfc.test.mjs) · `node --test tests/e2e-wave2/suites/w2-06-m2-v4-routing-steer-rfc.test.mjs`

- [L8](../../tests/e2e-wave2/suites/w2-06-m2-v4-routing-steer-rfc.test.mjs#L8) probes 4 executable drivers (claude excludes xhigh; codex/opencode/pi efforts) + 2 readonly integrations (cursor/antigravity)
- [L91](../../tests/e2e-wave2/suites/w2-06-m2-v4-routing-steer-rfc.test.mjs#L91) executes Specialist Direct Chat (canDelegate=false, incl. Pi) with zero ExecutionPlans and session reuse across turns
- [L185](../../tests/e2e-wave2/suites/w2-06-m2-v4-routing-steer-rfc.test.mjs#L185) executes 3-Tier Orchestrator Delegation: Tier-0 inline, Tier-1 delegate_subtask (no awaiting_approval), and Tier-2 propose_plan + autoApprovePlans + 409 DIRTY_WORKING_TREE recovery
- [L395](../../tests/e2e-wave2/suites/w2-06-m2-v4-routing-steer-rfc.test.mjs#L395) verifies Mid-Flight Steer (native on claude/codex/opencode; abort_resume on pi), Queue FIFO auto-dispatch, and Abort cleanup
- [L573](../../tests/e2e-wave2/suites/w2-06-m2-v4-routing-steer-rfc.test.mjs#L573) executes Structured RFC Review Room (debate/audit/roundtable, stanceRole, rebuttalTarget) -> rfc-synthesize (confirmed + rfc.consensus_locked) -> plans/from-rfc inheriting scenario & isolation

## tests/e2e-wave2/suites/w2-09-m3-diff-worktree-gc.test.mjs

[w2-09-m3-diff-worktree-gc.test.mjs](../../tests/e2e-wave2/suites/w2-09-m3-diff-worktree-gc.test.mjs) · `node --test tests/e2e-wave2/suites/w2-09-m3-diff-worktree-gc.test.mjs`

- [L91](../../tests/e2e-wave2/suites/w2-09-m3-diff-worktree-gc.test.mjs#L91) 1. verifies Detached HEAD + .worktreeinclude (safe copy & traversal/size guards), unborn empty-repo first commit, multi-turn Last Turn net delta, and zero .git/index mutation
- [L306](../../tests/e2e-wave2/suites/w2-09-m3-diff-worktree-gc.test.mjs#L306) 2. verifies 4-scope Diff, non-blocking Keep, real disk File/Hunk Revert + lossless Undo (sibling hunks intact), and Apply (squash / merge_commit / create_pr)
- [L548](../../tests/e2e-wave2/suites/w2-09-m3-diff-worktree-gc.test.mjs#L548) 3. enforces 15-slot LRU eviction into refs/delegate/snapshots/* with running/pinned protection, snapshot restore, and ?snapshotId= diff inspection
- [L739](../../tests/e2e-wave2/suites/w2-09-m3-diff-worktree-gc.test.mjs#L739) 4. verifies non-Git folder workspace (folder-snapshots isolation, working_tree vs all_plan separation, file/hunk Revert & Undo, archive_folder) and silent-git-init upgrade

## tests/e2e-wave2/suites/w2-10-m4-native-sessions.test.mjs

[w2-10-m4-native-sessions.test.mjs](../../tests/e2e-wave2/suites/w2-10-m4-native-sessions.test.mjs) · `node --test tests/e2e-wave2/suites/w2-10-m4-native-sessions.test.mjs`

- [L463](../../tests/e2e-wave2/suites/w2-10-m4-native-sessions.test.mjs#L463) 1. verifies 6-source read-only scan, FTS5 trigram + 1-2 char CJK fallback, incremental reindex & pruning, and exact zero-mutation proof
- [L607](../../tests/e2e-wave2/suites/w2-10-m4-native-sessions.test.mjs#L607) 2. verifies Cursor 400 NATIVE_RESUME_UNSUPPORTED, cross-worktree Safe Fork -> continuable sessions, BriefingExtractor (2048..4096 bytes + git status), handoff, and zero external mutation

## tests/e2e-wave2/suites/w2-11-m5-assets-hub-scenarios-receipts.test.mjs

[w2-11-m5-assets-hub-scenarios-receipts.test.mjs](../../tests/e2e-wave2/suites/w2-11-m5-assets-hub-scenarios-receipts.test.mjs) · `node --test tests/e2e-wave2/suites/w2-11-m5-assets-hub-scenarios-receipts.test.mjs`

- [L680](../../tests/e2e-wave2/suites/w2-11-m5-assets-hub-scenarios-receipts.test.mjs#L680) 1. verifies Asset Sync Center: 6-CLI sanitized skills matrix, AST-preserving OpenCode JSONC & Codex TOML (zero secrets), drift/conflict merge, 30-backup rollback, & Memory guardrails
- [L1018](../../tests/e2e-wave2/suites/w2-11-m5-assets-hub-scenarios-receipts.test.mjs#L1018) 2. verifies Delegate MCP Hub (/api/mcp/hub): rejects daemonToken (401), enforces X-Delegate-Run-Token, allowlist (-32602), ?tools=on_demand, child env sanitization, & session_scoped reap
- [L1179](../../tests/e2e-wave2/suites/w2-11-m5-assets-hub-scenarios-receipts.test.mjs#L1179) 3. verifies ScenarioProfile zero-pollution assembly (Git worktree + Non-Git folder), live honest ContextDeliveryReceipt (mounted -> verified_used), Pi capability notice, & promote-skill

## tests/e2e/tier1/t1-f01-f03-foundation-shared.test.mjs

[t1-f01-f03-foundation-shared.test.mjs](../../tests/e2e/tier1/t1-f01-f03-foundation-shared.test.mjs) · `node --test tests/e2e/tier1/t1-f01-f03-foundation-shared.test.mjs`

- [L28](../../tests/e2e/tier1/t1-f01-f03-foundation-shared.test.mjs#L28) [T1][F1] F1-T1-01: discovers exact 3 workspace packages (@agent-delegate/shared, daemon, web)
- [L49](../../tests/e2e/tier1/t1-f01-f03-foundation-shared.test.mjs#L49) [T1][F1] F1-T1-02: enforces Node >= 22.19 engine, TypeScript ~5.9.3 (<6.0.0), and strict tsconfig
- [L73](../../tests/e2e/tier1/t1-f01-f03-foundation-shared.test.mjs#L73) [T1][F1] F1-T1-03: executes canonical pnpm -r typecheck, build, and test pipeline cleanly
- [L93](../../tests/e2e/tier1/t1-f01-f03-foundation-shared.test.mjs#L93) [T1][F1] F1-T1-04: preserves read-only ADR/GLOSSARY/.gitattributes hashes, aligns SPEC.md, removes process files, and verifies v1.0.0 tag when available
- [L157](../../tests/e2e/tier1/t1-f01-f03-foundation-shared.test.mjs#L157) [T1][F1] F1-T1-05: updates .agents/environment.json, .github/workflows/ci.yml, and README.md for v2 Monorepo
- [L177](../../tests/e2e/tier1/t1-f01-f03-foundation-shared.test.mjs#L177) [T1][F1] F1-T1-06: resolves @agent-delegate/shared via workspace:* from both daemon and web packages
- [L209](../../tests/e2e/tier1/t1-f01-f03-foundation-shared.test.mjs#L209) [T1][F2] F2-T1-01: locks down third-party install scripts via onlyBuiltDependencies: []
- [L231](../../tests/e2e/tier1/t1-f01-f03-foundation-shared.test.mjs#L231) [T1][F2] F2-T1-02: contains zero binding.gyp or *.node native addon files across packages/ and node_modules/
- [L259](../../tests/e2e/tier1/t1-f01-f03-foundation-shared.test.mjs#L259) [T1][F2] F2-T1-03: uses built-in node:sqlite in @agent-delegate/daemon with zero external SQLite packages
- [L292](../../tests/e2e/tier1/t1-f01-f03-foundation-shared.test.mjs#L292) [T1][F2] F2-T1-04: resolves pure-JS ws without optional C++ bufferutil or utf-8-validate addons
- [L317](../../tests/e2e/tier1/t1-f01-f03-foundation-shared.test.mjs#L317) [T1][F2] F2-T1-05: uses built-in node:test (--test) across workspace package test scripts
- [L336](../../tests/e2e/tier1/t1-f01-f03-foundation-shared.test.mjs#L336) [T1][F2] F2-T1-06: imports shared and daemon entrypoints cleanly when process.dlopen is trapped to throw
- [L368](../../tests/e2e/tier1/t1-f01-f03-foundation-shared.test.mjs#L368) [T1][F3] F3-T1-01: validates all 8 core enums, DriverCapabilities, and RawLogPointer schemas
- [L416](../../tests/e2e/tier1/t1-f01-f03-foundation-shared.test.mjs#L416) [T1][F3] F3-T1-02: validates all 11 CanonicalAgentEvent discriminated-union variants
- [L456](../../tests/e2e/tier1/t1-f01-f03-foundation-shared.test.mjs#L456) [T1][F3] F3-T1-03: exports and validates schemas covering all 17 GLOSSARY.md domain concepts
- [L505](../../tests/e2e/tier1/t1-f01-f03-foundation-shared.test.mjs#L505) [T1][F3] F3-T1-04: validates EventEnvelope, WsClientFrame (3 variants), and WsServerFrame (6 variants)
- [L560](../../tests/e2e/tier1/t1-f01-f03-foundation-shared.test.mjs#L560) [T1][F3] F3-T1-05: exports DoctorReport, AdapterDoctorStatus, QuotaSnapshot, and Wave 1 REST DTO schemas
- [L621](../../tests/e2e/tier1/t1-f01-f03-foundation-shared.test.mjs#L621) [T1][F3] F3-T1-06: exports and validates all 6 Planner MCP tool schemas (SPEC.md §4.4)

## tests/e2e/tier1/t1-f04-f06-state-db-supervisor.test.mjs

[t1-f04-f06-state-db-supervisor.test.mjs](../../tests/e2e/tier1/t1-f04-f06-state-db-supervisor.test.mjs) · `node --test tests/e2e/tier1/t1-f04-f06-state-db-supervisor.test.mjs`

- [L143](../../tests/e2e/tier1/t1-f04-f06-state-db-supervisor.test.mjs#L143) [T1][F4] F4-T1-01: creates fresh AGENT_DELEGATE_STATE_DIR and all required subtrees with mode 0700
- [L151](../../tests/e2e/tier1/t1-f04-f06-state-db-supervisor.test.mjs#L151) [T1][F4] F4-T1-02: generates 0600 256-bit (64-char hex) daemon_token with unique cryptographic entropy
- [L167](../../tests/e2e/tier1/t1-f04-f06-state-db-supervisor.test.mjs#L167) [T1][F4] F4-T1-03: writes 0600 daemon.json matching live PID, 127.0.0.1 host, ephemeral port, and /api/health
- [L188](../../tests/e2e/tier1/t1-f04-f06-state-db-supervisor.test.mjs#L188) [T1][F4] F4-T1-04: preserves exact daemon_token (0600) idempotently across daemon stop and restart
- [L220](../../tests/e2e/tier1/t1-f04-f06-state-db-supervisor.test.mjs#L220) [T1][F4] F4-T1-05: prioritizes explicit CLI --state-dir flag over AGENT_DELEGATE_STATE_DIR env var
- [L239](../../tests/e2e/tier1/t1-f04-f06-state-db-supervisor.test.mjs#L239) [T1][F4] F4-T1-06: defaults to ~/.local/state/agent-delegate-v2 (0700) when state-dir flag and env are omitted
- [L262](../../tests/e2e/tier1/t1-f04-f06-state-db-supervisor.test.mjs#L262) [T1][F5] F5-T1-01: creates canonical <stateDir>/state.sqlite with persistent WAL journal_mode
- [L284](../../tests/e2e/tier1/t1-f04-f06-state-db-supervisor.test.mjs#L284) [T1][F5] F5-T1-02: tracks schema_migrations idempotently across multiple daemon restarts without duplicating rows
- [L338](../../tests/e2e/tier1/t1-f04-f06-state-db-supervisor.test.mjs#L338) [T1][F5] F5-T1-03: initializes all 14 v0.1 tables plus schema_migrations in sqlite_master
- [L354](../../tests/e2e/tier1/t1-f04-f06-state-db-supervisor.test.mjs#L354) [T1][F5] F5-T1-04: defines exact required columns on events_log (7 cols) and process_runs (17 cols)
- [L405](../../tests/e2e/tier1/t1-f04-f06-state-db-supervisor.test.mjs#L405) [T1][F5] F5-T1-05: persists process_runs and ascending events_log rows end-to-end during Fake CLI execution
- [L446](../../tests/e2e/tier1/t1-f04-f06-state-db-supervisor.test.mjs#L446) [T1][F5] F5-T1-06: declares relational foreign keys across domain tables and cascades workspace deletes
- [L523](../../tests/e2e/tier1/t1-f04-f06-state-db-supervisor.test.mjs#L523) [T1][F6] F6-T1-01: auto-detects Tier 2 "subreaper" backend on systemd-user-less Linux host
- [L561](../../tests/e2e/tier1/t1-f04-f06-state-db-supervisor.test.mjs#L561) [T1][F6] F6-T1-02: executes subreaper-wrapper.py and records Linux boot_id + numeric process_start_ticks
- [L593](../../tests/e2e/tier1/t1-f04-f06-state-db-supervisor.test.mjs#L593) [T1][F6] F6-T1-03: supports explicit AGENT_DELEGATE_SUPERVISOR_BACKEND=process_group Tier 3 execution
- [L627](../../tests/e2e/tier1/t1-f04-f06-state-db-supervisor.test.mjs#L627) [T1][F6] F6-T1-04: aborts [scenario:hang] via SIGTERM->SIGKILL escalation and emits turn_failed(aborted)
- [L686](../../tests/e2e/tier1/t1-f04-f06-state-db-supervisor.test.mjs#L686) [T1][F6] F6-T1-05: exercises Tier 1 "systemd" unit construction via synthetic systemctl & systemd-run PATH shims
- [L798](../../tests/e2e/tier1/t1-f04-f06-state-db-supervisor.test.mjs#L798) [T1][F6] F6-T1-06: isolates concurrent process trees so aborting one hanging run leaves sibling runs intact

## tests/e2e/tier1/t1-f07-f08-streamer-reconciler.test.mjs

[t1-f07-f08-streamer-reconciler.test.mjs](../../tests/e2e/tier1/t1-f07-f08-streamer-reconciler.test.mjs) · `node --test tests/e2e/tier1/t1-f07-f08-streamer-reconciler.test.mjs`

- [L93](../../tests/e2e/tier1/t1-f07-f08-streamer-reconciler.test.mjs#L93) [T1][F7] F7-T1-01: creates per-run log directory (0700) and agent.jsonl / stderr.log (0600)
- [L121](../../tests/e2e/tier1/t1-f07-f08-streamer-reconciler.test.mjs#L121) [T1][F7] F7-T1-02: emits exact fs.readSync RawLogPointer byte slices on tool_call_started & tool_call_finished
- [L165](../../tests/e2e/tier1/t1-f07-f08-streamer-reconciler.test.mjs#L165) [T1][F7] F7-T1-03: preserves exact RawLogPointer byte offsets when 3-byte CJK & 4-byte emoji split mid-codepoint across pipe reads
- [L276](../../tests/e2e/tier1/t1-f07-f08-streamer-reconciler.test.mjs#L276) [T1][F7] F7-T1-04: streams bidirectional stdin frames and echoes interactive payload cleanly
- [L353](../../tests/e2e/tier1/t1-f07-f08-streamer-reconciler.test.mjs#L353) [T1][F7] F7-T1-05: isolates interleaved stderr diagnostics exclusively into stderr.log without shifting agent.jsonl offsets
- [L422](../../tests/e2e/tier1/t1-f07-f08-streamer-reconciler.test.mjs#L422) [T1][F7] F7-T1-06: isolates per-run agent.jsonl files across multi-turn resume without cross-run offset drift
- [L470](../../tests/e2e/tier1/t1-f07-f08-streamer-reconciler.test.mjs#L470) [T1][F8] F8-T1-01: persists live OS identity tuple (pid, pgid, boot_id, process_start_ticks) while run is active
- [L516](../../tests/e2e/tier1/t1-f07-f08-streamer-reconciler.test.mjs#L516) [T1][F8] F8-T1-02: transitions process_runs cleanly to completed (exit_code=0, signal=null) on normal finish
- [L545](../../tests/e2e/tier1/t1-f07-f08-streamer-reconciler.test.mjs#L545) [T1][F8] F8-T1-03: transitions process_runs via stop_requested=1 to stopped on user abort
- [L582](../../tests/e2e/tier1/t1-f07-f08-streamer-reconciler.test.mjs#L582) [T1][F8] F8-T1-04: reconciles stale dead "running" (stop_requested=0) row to "failed" and emits process.reconciled
- [L625](../../tests/e2e/tier1/t1-f07-f08-streamer-reconciler.test.mjs#L625) [T1][F8] F8-T1-05: reconciles stale dead "stopping" (stop_requested=1) row to "stopped" and emits process.reconciled
- [L671](../../tests/e2e/tier1/t1-f07-f08-streamer-reconciler.test.mjs#L671) [T1][F8] F8-T1-06: leaves already-terminal rows (completed, failed, stopped, timed_out) untouched on startup

## tests/e2e/tier1/t1-f09-f12-security-bus-cli.test.mjs

[t1-f09-f12-security-bus-cli.test.mjs](../../tests/e2e/tier1/t1-f09-f12-security-bus-cli.test.mjs) · `node --test tests/e2e/tier1/t1-f09-f12-security-bus-cli.test.mjs`

- [L55](../../tests/e2e/tier1/t1-f09-f12-security-bus-cli.test.mjs#L55) [T1][F9] F9-T1-01: binds 127.0.0.1:<port> and writes 0600 daemon_token (64-hex) & daemon.json inside 0700 stateDir
- [L71](../../tests/e2e/tier1/t1-f09-f12-security-bus-cli.test.mjs#L71) [T1][F9] F9-T1-02: accepts Origin-less CLI HTTP request with valid Host: 127.0.0.1:<port> and Bearer token (200)
- [L86](../../tests/e2e/tier1/t1-f09-f12-security-bus-cli.test.mjs#L86) [T1][F9] F9-T1-03: accepts same-origin browser HTTP request (Origin: http://127.0.0.1:<port>) with valid Bearer (200)
- [L96](../../tests/e2e/tier1/t1-f09-f12-security-bus-cli.test.mjs#L96) [T1][F9] F9-T1-04: accepts localhost alias (Host: localhost:<port> & Origin: http://localhost:<port>) with valid Bearer (200)
- [L109](../../tests/e2e/tier1/t1-f09-f12-security-bus-cli.test.mjs#L109) [T1][F9] F9-T1-05: reuses persisted daemon_token across daemon restarts and authenticates existing clients
- [L133](../../tests/e2e/tier1/t1-f09-f12-security-bus-cli.test.mjs#L133) [T1][F9] F9-T1-06: hardens permissive 0644 daemon_token and 0755 stateDir modes on startup before serving
- [L186](../../tests/e2e/tier1/t1-f09-f12-security-bus-cli.test.mjs#L186) [T1][F10] F10-T1-01: authenticates CLI/Node WS Upgrade immediately via Authorization: Bearer header and stays open >5s
- [L207](../../tests/e2e/tier1/t1-f09-f12-security-bus-cli.test.mjs#L207) [T1][F10] F10-T1-02: authenticates Browser WS client via First-Frame { type: "auth", token } and cancels 5000ms timeout
- [L227](../../tests/e2e/tier1/t1-f09-f12-security-bus-cli.test.mjs#L227) [T1][F10] F10-T1-03: triggers immediate historical replay + replay_complete when Browser auth frame includes after_seq
- [L259](../../tests/e2e/tier1/t1-f09-f12-security-bus-cli.test.mjs#L259) [T1][F10] F10-T1-04: replays events > after_seq immediately on Header-authenticated /ws?after_seq=<n>
- [L289](../../tests/e2e/tier1/t1-f09-f12-security-bus-cli.test.mjs#L289) [T1][F10] F10-T1-05: initiates replay + live streaming via post-auth { type: "subscribe", after_seq } frame
- [L332](../../tests/e2e/tier1/t1-f09-f12-security-bus-cli.test.mjs#L332) [T1][F10] F10-T1-06: quarantines unauthenticated Browser WS socket so zero live events leak prior to auth frame
- [L371](../../tests/e2e/tier1/t1-f09-f12-security-bus-cli.test.mjs#L371) [T1][F11] F11-T1-01: maintains contiguous monotonic seq_id across restarts and paginates GET /api/events
- [L417](../../tests/e2e/tier1/t1-f09-f12-security-bus-cli.test.mjs#L417) [T1][F11] F11-T1-02: preserves monotonic seq_id = K + 1 even after tail row K is deleted from events_log
- [L460](../../tests/e2e/tier1/t1-f09-f12-security-bus-cli.test.mjs#L460) [T1][F11] F11-T1-03: recovers exact missed mid-run delta stream on WS disconnect & reconnect with after_seq
- [L505](../../tests/e2e/tier1/t1-f09-f12-security-bus-cli.test.mjs#L505) [T1][F11] F11-T1-04: transitions REPLAYING -> LIVE across 600 historical + concurrent live burst with zero gaps or duplicates
- [L582](../../tests/e2e/tier1/t1-f09-f12-security-bus-cli.test.mjs#L582) [T1][F11] F11-T1-05: handles empty-DB (after_seq=0, latest=0) and caught-up (after_seq=N) cursors cleanly
- [L627](../../tests/e2e/tier1/t1-f09-f12-security-bus-cli.test.mjs#L627) [T1][F11] F11-T1-06: replies { type: "pong" } to { type: "ping" } both idle and mid-stream without breaking seq order
- [L666](../../tests/e2e/tier1/t1-f09-f12-security-bus-cli.test.mjs#L666) [T1][F12] F12-T1-01: CRITICAL — emits strictly empty stderr (zero ExperimentalWarning) under plain node without --disable-warning
- [L685](../../tests/e2e/tier1/t1-f09-f12-security-bus-cli.test.mjs#L685) [T1][F12] F12-T1-02: prints JSON listening readiness line in daemon serve and exits 0 cleanly on SIGTERM
- [L715](../../tests/e2e/tier1/t1-f09-f12-security-bus-cli.test.mjs#L715) [T1][F12] F12-T1-03: executes full background lifecycle: daemon start --json -> daemon status --json -> daemon stop --json
- [L766](../../tests/e2e/tier1/t1-f09-f12-security-bus-cli.test.mjs#L766) [T1][F12] F12-T1-04: streams NDJSON EventEnvelopes and exits 0 on replay_complete via events watch --replay-only --json
- [L795](../../tests/e2e/tier1/t1-f09-f12-security-bus-cli.test.mjs#L795) [T1][F12] F12-T1-05: streams exact N live events and exits 0 automatically via events watch --limit 2 --json
- [L836](../../tests/e2e/tier1/t1-f09-f12-security-bus-cli.test.mjs#L836) [T1][F12] F12-T1-06: executes thin CLI doctor, run --wait, approve, and abort commands end-to-end with clean stderr

## tests/e2e/tier1/t1-f13-f15-sandbox-core-fakecli.test.mjs

[t1-f13-f15-sandbox-core-fakecli.test.mjs](../../tests/e2e/tier1/t1-f13-f15-sandbox-core-fakecli.test.mjs) · `node --test tests/e2e/tier1/t1-f13-f15-sandbox-core-fakecli.test.mjs`

- [L356](../../tests/e2e/tier1/t1-f13-f15-sandbox-core-fakecli.test.mjs#L356) [T1][F13] F13-T1-01: creates <stateDir>/sandboxes/<sessionId> with mode 0700 and preserves git status --porcelain === ""
- [L375](../../tests/e2e/tier1/t1-f13-f15-sandbox-core-fakecli.test.mjs#L375) [T1][F13] F13-T1-02: assembles persona systemPrompt and workspace/agent Markdown memories inside external sandbox without repo pollution
- [L423](../../tests/e2e/tier1/t1-f13-f15-sandbox-core-fakecli.test.mjs#L423) [T1][F13] F13-T1-03: symlinks SKILL.md directories into <stateDir>/sandboxes/<sessionId> without touching target repository
- [L465](../../tests/e2e/tier1/t1-f13-f15-sandbox-core-fakecli.test.mjs#L465) [T1][F13] F13-T1-04: writes 0600 session-scoped MCP config carrying sessionMcpToken and never master daemon_token
- [L493](../../tests/e2e/tier1/t1-f13-f15-sandbox-core-fakecli.test.mjs#L493) [T1][F13] F13-T1-05: symlinks ~/.codex/auth.json and ~/.pi/agent/{auth,models}.json read-only from isolated HOME
- [L561](../../tests/e2e/tier1/t1-f13-f15-sandbox-core-fakecli.test.mjs#L561) [T1][F13] F13-T1-06: forwards whitelisted provider/proxy env vars and isolates concurrent multi-agent sandboxes on same Git repo
- [L624](../../tests/e2e/tier1/t1-f13-f15-sandbox-core-fakecli.test.mjs#L624) [T1][F14] F14-T1-01: categorizes Read, Edit, Bash, Grep, MCP, and custom tools into all 6 canonical ToolCategory values
- [L667](../../tests/e2e/tier1/t1-f13-f15-sandbox-core-fakecli.test.mjs#L667) [T1][F14] F14-T1-02: enforces 3-tier trust modes (full_trust auto-pass, default sandbox_smart in-scope pass, strict prompt gate)
- [L717](../../tests/e2e/tier1/t1-f13-f15-sandbox-core-fakecli.test.mjs#L717) [T1][F14] F14-T1-03: brokers interactive allow_once approval end-to-end across /mcp, GET /api/permissions, /ws, and POST resolve
- [L778](../../tests/e2e/tier1/t1-f13-f15-sandbox-core-fakecli.test.mjs#L778) [T1][F14] F14-T1-04: caches allow_session decision in PermissionBroker so subsequent matching tool calls in same session auto-approve
- [L840](../../tests/e2e/tier1/t1-f13-f15-sandbox-core-fakecli.test.mjs#L840) [T1][F14] F14-T1-05: supports readOnly: true and repo-less / L1 toolless mode (workspaceBound: false & --no-workspace)
- [L891](../../tests/e2e/tier1/t1-f13-f15-sandbox-core-fakecli.test.mjs#L891) [T1][F14] F14-T1-06: passes post-run Git diff allow_paths verification when all modified and created files stay within allowPaths
- [L920](../../tests/e2e/tier1/t1-f13-f15-sandbox-core-fakecli.test.mjs#L920) [T1][F15] F15-T1-01: provides executable fake-{claude,codex,opencode,pi} stubs supporting --version and fake-pi --list-models
- [L949](../../tests/e2e/tier1/t1-f13-f15-sandbox-core-fakecli.test.mjs#L949) [T1][F15] F15-T1-02: speaks standalone primary and fallback wire protocols across all 4 fake CLI executables
- [L1087](../../tests/e2e/tier1/t1-f13-f15-sandbox-core-fakecli.test.mjs#L1087) [T1][F15] F15-T1-03: executes [scenario:happy-chat] and [scenario:happy-tools] deterministically standalone and via Daemon
- [L1135](../../tests/e2e/tier1/t1-f13-f15-sandbox-core-fakecli.test.mjs#L1135) [T1][F15] F15-T1-04: persists multi-turn context across [scenario:resume-memory] standalone and via Daemon
- [L1189](../../tests/e2e/tier1/t1-f13-f15-sandbox-core-fakecli.test.mjs#L1189) [T1][F15] F15-T1-05: drives interactive suspension and resumption deterministically under [scenario:permission-hang]
- [L1328](../../tests/e2e/tier1/t1-f13-f15-sandbox-core-fakecli.test.mjs#L1328) [T1][F15] F15-T1-06: honors FAKE_CLI_SCENARIO and FAKE_CLI_SCENARIO_FILE deterministic control without prompt markers

## tests/e2e/tier1/t1-f16-f17-claude-codex.test.mjs

[t1-f16-f17-claude-codex.test.mjs](../../tests/e2e/tier1/t1-f16-f17-claude-codex.test.mjs) · `node --test tests/e2e/tier1/t1-f16-f17-claude-codex.test.mjs`

- [L43](../../tests/e2e/tier1/t1-f16-f17-claude-codex.test.mjs#L43) [T1][F16] F16-T1-01: spawns claude stream-json with strict sandbox flags and normalizes full CanonicalAgentEvent lifecycle
- [L113](../../tests/e2e/tier1/t1-f16-f17-claude-codex.test.mjs#L113) [T1][F16] F16-T1-02: resumes native Claude session via --resume <nativeSessionId> across multi-turn conversations
- [L154](../../tests/e2e/tier1/t1-f16-f17-claude-codex.test.mjs#L154) [T1][F16] F16-T1-03: suspends via --permission-prompt-tool -> /mcp -> /ws permission_requested and resumes on allow_once
- [L202](../../tests/e2e/tier1/t1-f16-f17-claude-codex.test.mjs#L202) [T1][F16] F16-T1-04: adapts --allowedTools and permission flags across readOnly, strict, sandbox_smart, and full_trust modes
- [L280](../../tests/e2e/tier1/t1-f16-f17-claude-codex.test.mjs#L280) [T1][F16] F16-T1-05: executes ClaudeCodeDriver end-to-end via thin CLI run --wait --json with zero stderr warnings
- [L311](../../tests/e2e/tier1/t1-f16-f17-claude-codex.test.mjs#L311) [T1][F16] F16-T1-06: reports claude-code capabilities, version, and authentication status accurately in GET /api/doctor
- [L341](../../tests/e2e/tier1/t1-f16-f17-claude-codex.test.mjs#L341) [T1][F17] F17-T1-01: runs primary codex app-server JSON-RPC 2.0 streaming turn ([scenario:happy-chat])
- [L416](../../tests/e2e/tier1/t1-f16-f17-claude-codex.test.mjs#L416) [T1][F17] F17-T1-02: normalizes codex tool calls with exact RawLogPointer byte-offset slices ([scenario:happy-tools])
- [L445](../../tests/e2e/tier1/t1-f16-f17-claude-codex.test.mjs#L445) [T1][F17] F17-T1-03: isolates CODEX_HOME inside 0700 sandbox, symlinks ~/.codex/auth.json & SKILL.md, and preserves clean Git repo
- [L520](../../tests/e2e/tier1/t1-f16-f17-claude-codex.test.mjs#L520) [T1][F17] F17-T1-04: falls back cleanly to codex exec [resume] --json when app-server is unsupported
- [L570](../../tests/e2e/tier1/t1-f16-f17-claude-codex.test.mjs#L570) [T1][F17] F17-T1-05: handles interactive app-server approval callback suspension & allow_once resolution via PermissionBroker
- [L604](../../tests/e2e/tier1/t1-f16-f17-claude-codex.test.mjs#L604) [T1][F17] F17-T1-06: maintains multi-turn app-server session continuity via thread/resume ([scenario:resume-memory])

## tests/e2e/tier1/t1-f18-f20-opencode-pi-doctor.test.mjs

[t1-f18-f20-opencode-pi-doctor.test.mjs](../../tests/e2e/tier1/t1-f18-f20-opencode-pi-doctor.test.mjs) · `node --test tests/e2e/tier1/t1-f18-f20-opencode-pi-doctor.test.mjs`

- [L143](../../tests/e2e/tier1/t1-f18-f20-opencode-pi-doctor.test.mjs#L143) [T1][F18] F18-T1-01: runs primary opencode serve HTTP REST + SSE happy-path turn ([scenario:happy-chat])
- [L204](../../tests/e2e/tier1/t1-f18-f20-opencode-pi-doctor.test.mjs#L204) [T1][F18] F18-T1-02: normalizes opencode tool state transitions with exact RawLogPointer slices ([scenario:happy-tools])
- [L229](../../tests/e2e/tier1/t1-f18-f20-opencode-pi-doctor.test.mjs#L229) [T1][F18] F18-T1-03: isolates OPENCODE_CONFIG & OPENCODE_CONFIG_DIR inside 0700 sandbox with distinct server password and clean repo
- [L298](../../tests/e2e/tier1/t1-f18-f20-opencode-pi-doctor.test.mjs#L298) [T1][F18] F18-T1-04: falls back cleanly to opencode run --format json [--session] when serve is unsupported
- [L337](../../tests/e2e/tier1/t1-f18-f20-opencode-pi-doctor.test.mjs#L337) [T1][F18] F18-T1-05: handles interactive opencode serve /permissions suspension & allow_once resolution
- [L370](../../tests/e2e/tier1/t1-f18-f20-opencode-pi-doctor.test.mjs#L370) [T1][F18] F18-T1-06: maintains multi-turn opencode session resume continuity ([scenario:resume-memory])
- [L402](../../tests/e2e/tier1/t1-f18-f20-opencode-pi-doctor.test.mjs#L402) [T1][F19] F19-T1-01: runs pi --mode json --session <sandbox>/session.jsonl --model and declares static capabilities
- [L464](../../tests/e2e/tier1/t1-f18-f20-opencode-pi-doctor.test.mjs#L464) [T1][F19] F19-T1-02: normalizes pi tool execution lifecycle with exact RawLogPointer slices ([scenario:happy-tools])
- [L488](../../tests/e2e/tier1/t1-f18-f20-opencode-pi-doctor.test.mjs#L488) [T1][F19] F19-T1-03: isolates PI_CODING_AGENT_DIR, symlinks ~/.pi/agent/{auth,models}.json & sandbox session.jsonl with clean repo
- [L557](../../tests/e2e/tier1/t1-f18-f20-opencode-pi-doctor.test.mjs#L557) [T1][F19] F19-T1-04: enforces --tools read,grep,find,ls for readOnly: true and --no-tools for workspaceBound: false
- [L611](../../tests/e2e/tier1/t1-f18-f20-opencode-pi-doctor.test.mjs#L611) [T1][F19] F19-T1-05: persists multi-turn context via shared sandbox --session jsonl ([scenario:resume-memory])
- [L663](../../tests/e2e/tier1/t1-f18-f20-opencode-pi-doctor.test.mjs#L663) [T1][F19] F19-T1-06: passes post-turn Git diff allow_paths verification for in-scope edits & creations
- [L693](../../tests/e2e/tier1/t1-f18-f20-opencode-pi-doctor.test.mjs#L693) [T1][F20] F20-T1-01: runs startup GET /api/doctor & POST /api/doctor/scan honoring AGENT_DELEGATE_*_BIN without leaking secrets
- [L743](../../tests/e2e/tier1/t1-f18-f20-opencode-pi-doctor.test.mjs#L743) [T1][F20] F20-T1-02: evaluates CodexQuotaClient admission thresholds (20%, 72%, 72% <30m boost, 97% blocked) and reaps probe children
- [L808](../../tests/e2e/tier1/t1-f18-f20-opencode-pi-doctor.test.mjs#L808) [T1][F20] F20-T1-03: wires full Driver REST lifecycle (202 POST, 200 GET detail, SQLite process_runs & /api/events correlation)
- [L851](../../tests/e2e/tier1/t1-f18-f20-opencode-pi-doctor.test.mjs#L851) [T1][F20] F20-T1-04: wires full Permission & Abort REST lifecycle (GET /api/permissions, POST resolve, POST abort)
- [L901](../../tests/e2e/tier1/t1-f18-f20-opencode-pi-doctor.test.mjs#L901) [T1][F20] F20-T1-05: executes thin CLI M5 subcommands (doctor, run --wait/--resume, approve, abort) with clean stderr
- [L975](../../tests/e2e/tier1/t1-f18-f20-opencode-pi-doctor.test.mjs#L975) [T1][F20] F20-T1-06: exposes approve_tool over session-scoped /mcp while hiding all 6 Planner-only DAG tools

## tests/e2e/tier2/t2-f01-f03-foundation-shared.test.mjs

[t2-f01-f03-foundation-shared.test.mjs](../../tests/e2e/tier2/t2-f01-f03-foundation-shared.test.mjs) · `node --test tests/e2e/tier2/t2-f01-f03-foundation-shared.test.mjs`

- [L25](../../tests/e2e/tier2/t2-f01-f03-foundation-shared.test.mjs#L25) [T2][F1] F1-T2-01: deletes all 10 root legacy Python/installer files while keeping subreaper-wrapper.py
- [L55](../../tests/e2e/tier2/t2-f01-f03-foundation-shared.test.mjs#L55) [T2][F1] F1-T2-02: ignores .agents/teamwork/ and .nyc_output/ in .gitignore while keeping .agents/environment.json tracked
- [L98](../../tests/e2e/tier2/t2-f01-f03-foundation-shared.test.mjs#L98) [T2][F1] F1-T2-03: leaves zero dangling legacy v1 script references in CI, environment.json, or package.json
- [L130](../../tests/e2e/tier2/t2-f01-f03-foundation-shared.test.mjs#L130) [T2][F1] F1-T2-04: enforces unidirectional workspace dependency graph (shared <- daemon/web, web -/-> daemon)
- [L154](../../tests/e2e/tier2/t2-f01-f03-foundation-shared.test.mjs#L154) [T2][F1] F1-T2-05: preserves LF line endings and executable permissions (+x) on CLI, subreaper, and fake-* shims
- [L183](../../tests/e2e/tier2/t2-f01-f03-foundation-shared.test.mjs#L183) [T2][F1] F1-T2-06: builds and typechecks Wave 1 @agent-delegate/web skeleton cleanly in isolation
- [L200](../../tests/e2e/tier2/t2-f01-f03-foundation-shared.test.mjs#L200) [T2][F2] F2-T2-01: excludes C++ addon build toolchains from pnpm-lock.yaml and manifests
- [L221](../../tests/e2e/tier2/t2-f01-f03-foundation-shared.test.mjs#L221) [T2][F2] F2-T2-02: excludes heavy platform binary engines (better-sqlite3, prisma, node-pty, rolldown) from lockfile
- [L246](../../tests/e2e/tier2/t2-f01-f03-foundation-shared.test.mjs#L246) [T2][F2] F2-T2-03: contains zero compiled ELF, Mach-O, or PE binaries inside node_modules/.pnpm
- [L305](../../tests/e2e/tier2/t2-f01-f03-foundation-shared.test.mjs#L305) [T2][F2] F2-T2-04: emits zero ExperimentalWarning: SQLite on CLI --help stderr (via node and direct shebang)
- [L315](../../tests/e2e/tier2/t2-f01-f03-foundation-shared.test.mjs#L315) [T2][F2] F2-T2-05: prohibits any node:* or Node core module imports inside isomorphic @agent-delegate/shared
- [L365](../../tests/e2e/tier2/t2-f01-f03-foundation-shared.test.mjs#L365) [T2][F2] F2-T2-06: defines zero native compilation or remote binary download lifecycle hooks in package.json files
- [L388](../../tests/e2e/tier2/t2-f01-f03-foundation-shared.test.mjs#L388) [T2][F3] F3-T2-01: rejects invalid and legacy v1 enum literals with structured ZodError issues
- [L419](../../tests/e2e/tier2/t2-f01-f03-foundation-shared.test.mjs#L419) [T2][F3] F3-T2-02: rejects negative, floating-point, NaN, empty-filePath, or missing RawLogPointer on tool calls
- [L464](../../tests/e2e/tier2/t2-f01-f03-foundation-shared.test.mjs#L464) [T2][F3] F3-T2-03: rejects CanonicalAgentEvent unknown discriminators and missing required fields
- [L491](../../tests/e2e/tier2/t2-f01-f03-foundation-shared.test.mjs#L491) [T2][F3] F3-T2-04: rejects non-positive seq_id in EventEnvelope, negative after_seq, and empty auth tokens
- [L565](../../tests/e2e/tier2/t2-f01-f03-foundation-shared.test.mjs#L565) [T2][F3] F3-T2-05: rejects invalid Planner MCP review verdicts, empty plan titles, and negative logTailLines
- [L603](../../tests/e2e/tier2/t2-f01-f03-foundation-shared.test.mjs#L603) [T2][F3] F3-T2-06: imports @agent-delegate/shared with zero globalThis pollution or environment side effects

## tests/e2e/tier2/t2-f04-f06-state-db-supervisor.test.mjs

[t2-f04-f06-state-db-supervisor.test.mjs](../../tests/e2e/tier2/t2-f04-f06-state-db-supervisor.test.mjs) · `node --test tests/e2e/tier2/t2-f04-f06-state-db-supervisor.test.mjs`

- [L39](../../tests/e2e/tier2/t2-f04-f06-state-db-supervisor.test.mjs#L39) [T2][F4] F4-T2-01: enforces 0700 dirs and 0600 secret files even when spawned under permissive umask 0000
- [L53](../../tests/e2e/tier2/t2-f04-f06-state-db-supervisor.test.mjs#L53) [T2][F4] F4-T2-02: remediates or rejects pre-existing world-readable 0755 stateDir and 0644 daemon_token
- [L105](../../tests/e2e/tier2/t2-f04-f06-state-db-supervisor.test.mjs#L105) [T2][F4] F4-T2-03: fails fast with non-zero exit on regular-file stateDir collision or read-only parent dir
- [L140](../../tests/e2e/tier2/t2-f04-f06-state-db-supervisor.test.mjs#L140) [T2][F4] F4-T2-04: defends against empty (0-byte) or truncated ("short") daemon_token files
- [L196](../../tests/e2e/tier2/t2-f04-f06-state-db-supervisor.test.mjs#L196) [T2][F4] F4-T2-05: handles deeply nested AGENT_DELEGATE_STATE_DIR paths containing spaces and Unicode CJK
- [L220](../../tests/e2e/tier2/t2-f04-f06-state-db-supervisor.test.mjs#L220) [T2][F4] F4-T2-06: never leaks daemon_token in stdout, stderr, daemon.json, /api/health, or /api/doctor
- [L239](../../tests/e2e/tier2/t2-f04-f06-state-db-supervisor.test.mjs#L239) [T2][F5] F5-T2-01: enforces events_log INTEGER PRIMARY KEY AUTOINCREMENT so deleted seq_ids are never reused
- [L303](../../tests/e2e/tier2/t2-f04-f06-state-db-supervisor.test.mjs#L303) [T2][F5] F5-T2-02: rejects orphan child inserts into channels and subtask_runs with FOREIGN KEY constraint failed
- [L402](../../tests/e2e/tier2/t2-f04-f06-state-db-supervisor.test.mjs#L402) [T2][F5] F5-T2-03: enforces UNIQUE constraint on skills_index.name and NOT NULL constraints on core tables
- [L484](../../tests/e2e/tier2/t2-f04-f06-state-db-supervisor.test.mjs#L484) [T2][F5] F5-T2-04: sustains concurrent WAL writes across 3 Fake CLI runs + 100 external SQLite reads with zero SQLITE_BUSY
- [L550](../../tests/e2e/tier2/t2-f04-f06-state-db-supervisor.test.mjs#L550) [T2][F5] F5-T2-05: fails fast with non-zero exit when <stateDir>/state.sqlite contains corrupted header bytes
- [L575](../../tests/e2e/tier2/t2-f04-f06-state-db-supervisor.test.mjs#L575) [T2][F5] F5-T2-06: protects state.sqlite, -wal, and -shm files inside 0700 stateDir with zero world-writable bits
- [L596](../../tests/e2e/tier2/t2-f04-f06-state-db-supervisor.test.mjs#L596) [T2][F6] F6-T2-01: reaps detached setsid() + SIGTERM-ignoring grandchild on active abort under subreaper
- [L677](../../tests/e2e/tier2/t2-f04-f06-state-db-supervisor.test.mjs#L677) [T2][F6] F6-T2-02: reaps lingering background setsid() + SIGTERM-ignoring grandchild on natural parent exit 0
- [L766](../../tests/e2e/tier2/t2-f04-f06-state-db-supervisor.test.mjs#L766) [T2][F6] F6-T2-03: rejects unknown AGENT_DELEGATE_SUPERVISOR_BACKEND values on startup
- [L783](../../tests/e2e/tier2/t2-f04-f06-state-db-supervisor.test.mjs#L783) [T2][F6] F6-T2-04: refuses silent fallback when AGENT_DELEGATE_SUPERVISOR_BACKEND=systemd is forced without user bus
- [L843](../../tests/e2e/tier2/t2-f04-f06-state-db-supervisor.test.mjs#L843) [T2][F6] F6-T2-05: survives missing (ENOENT) and non-executable (0644 EACCES) CLI binaries cleanly
- [L891](../../tests/e2e/tier2/t2-f04-f06-state-db-supervisor.test.mjs#L891) [T2][F6] F6-T2-06: transitions [scenario:crash] child failure cleanly and leaves zero zombie processes in /proc

## tests/e2e/tier2/t2-f07-f08-streamer-reconciler.test.mjs

[t2-f07-f08-streamer-reconciler.test.mjs](../../tests/e2e/tier2/t2-f07-f08-streamer-reconciler.test.mjs) · `node --test tests/e2e/tier2/t2-f07-f08-streamer-reconciler.test.mjs`

- [L49](../../tests/e2e/tier2/t2-f07-f08-streamer-reconciler.test.mjs#L49) [T2][F7] F7-T2-01: survives [scenario:malformed-jsonl] banner & broken JSON lines while keeping exact RawLogPointer alignment
- [L120](../../tests/e2e/tier2/t2-f07-f08-streamer-reconciler.test.mjs#L120) [T2][F7] F7-T2-02: reassembles a giant 1.5 MiB single-line JSONL frame (>64 KiB OS pipe buffer) with exact byte offsets
- [L201](../../tests/e2e/tier2/t2-f07-f08-streamer-reconciler.test.mjs#L201) [T2][F7] F7-T2-03: flushes final stdout JSONL frame lacking a trailing newline (0x0a) at process EOF
- [L246](../../tests/e2e/tier2/t2-f07-f08-streamer-reconciler.test.mjs#L246) [T2][F7] F7-T2-04: handles CRLF (\r\n) line endings without JSON syntax errors or -1 byte-per-line offset drift
- [L299](../../tests/e2e/tier2/t2-f07-f08-streamer-reconciler.test.mjs#L299) [T2][F7] F7-T2-05: guards against unbounded 40 MiB newline-less stdout stream without crashing Daemon via OOM
- [L346](../../tests/e2e/tier2/t2-f07-f08-streamer-reconciler.test.mjs#L346) [T2][F7] F7-T2-06: handles immediate child stdin close & exit (EPIPE) without unhandled daemon error
- [L387](../../tests/e2e/tier2/t2-f07-f08-streamer-reconciler.test.mjs#L387) [T2][F8] F8-T2-01: CRITICAL — never signals an innocent live process when process_start_ticks mismatches (recycled PID)
- [L431](../../tests/e2e/tier2/t2-f07-f08-streamer-reconciler.test.mjs#L431) [T2][F8] F8-T2-02: CRITICAL — never signals an innocent live process on boot_id mismatch even if PID & ticks collide
- [L473](../../tests/e2e/tier2/t2-f07-f08-streamer-reconciler.test.mjs#L473) [T2][F8] F8-T2-03: terminates and reconciles genuinely orphaned live child (matching boot_id + ticks) after SIGKILL of Daemon #1
- [L564](../../tests/e2e/tier2/t2-f07-f08-streamer-reconciler.test.mjs#L564) [T2][F8] F8-T2-04: treats zombie process (state === "Z" in /proc/<pid>/stat) as dead during startup reconciliation
- [L634](../../tests/e2e/tier2/t2-f07-f08-streamer-reconciler.test.mjs#L634) [T2][F8] F8-T2-05: parses numeric process_start_ticks accurately when executable comm contains spaces and ") "
- [L707](../../tests/e2e/tier2/t2-f07-f08-streamer-reconciler.test.mjs#L707) [T2][F8] F8-T2-06: reconciles pre-spawn crash row (status="starting", pid=NULL, ticks=NULL) cleanly without null-pointer crash

## tests/e2e/tier2/t2-f09-f12-security-bus-cli.test.mjs

[t2-f09-f12-security-bus-cli.test.mjs](../../tests/e2e/tier2/t2-f09-f12-security-bus-cli.test.mjs) · `node --test tests/e2e/tier2/t2-f09-f12-security-bus-cli.test.mjs`

- [L41](../../tests/e2e/tier2/t2-f09-f12-security-bus-cli.test.mjs#L41) [T2][F9] F9-T2-01: rejects missing, Basic, empty Bearer, or scheme-less Authorization headers with 401 and leaks zero secret
- [L64](../../tests/e2e/tier2/t2-f09-f12-security-bus-cli.test.mjs#L64) [T2][F9] F9-T2-02: rejects 1-char, 63-char, 8 KiB, and flipped-nibble Bearer tokens with 401 (zero timingSafeEqual 500 RangeError)
- [L87](../../tests/e2e/tier2/t2-f09-f12-security-bus-cli.test.mjs#L87) [T2][F9] F9-T2-03: blocks DNS rebinding via spoofed Host header with 403 Forbidden even when valid Bearer token is attached
- [L109](../../tests/e2e/tier2/t2-f09-f12-security-bus-cli.test.mjs#L109) [T2][F9] F9-T2-04: blocks cross-origin CSRF (evil Origin, subdomain spoof, wrong port) with 403 Forbidden
- [L133](../../tests/e2e/tier2/t2-f09-f12-security-bus-cli.test.mjs#L133) [T2][F9] F9-T2-05: blocks sandboxed iframe / data-URI Origin: null CSRF requests with 403 Forbidden
- [L149](../../tests/e2e/tier2/t2-f09-f12-security-bus-cli.test.mjs#L149) [T2][F9] F9-T2-06: rejects master daemon_token and unauthenticated requests on session-scoped /mcp endpoint (401/403)
- [L174](../../tests/e2e/tier2/t2-f09-f12-security-bus-cli.test.mjs#L174) [T2][F10] F10-T2-01: rejects WS Upgrade with evil Origin, Origin: null, or spoofed Host with pre-upgrade HTTP 403
- [L199](../../tests/e2e/tier2/t2-f09-f12-security-bus-cli.test.mjs#L199) [T2][F10] F10-T2-02: rejects WS Upgrade carrying invalid Bearer or Basic Authorization header with pre-upgrade HTTP 401
- [L215](../../tests/e2e/tier2/t2-f09-f12-security-bus-cli.test.mjs#L215) [T2][F10] F10-T2-03: closes Browser WS with RFC6455 code 1008 when First-Frame token is wrong or wrong-length
- [L229](../../tests/e2e/tier2/t2-f09-f12-security-bus-cli.test.mjs#L229) [T2][F10] F10-T2-04: closes Browser WS with RFC6455 code 1008 when first frame is subscribe or ping instead of auth
- [L247](../../tests/e2e/tier2/t2-f09-f12-security-bus-cli.test.mjs#L247) [T2][F10] F10-T2-05: closes Browser WS with RFC6455 code 1008 on malformed JSON or non-string token first frame
- [L266](../../tests/e2e/tier2/t2-f09-f12-security-bus-cli.test.mjs#L266) [T2][F10] F10-T2-06: closes idle unauthenticated Browser WS automatically with code 1008 after ~5000ms auth timeout
- [L281](../../tests/e2e/tier2/t2-f09-f12-security-bus-cli.test.mjs#L281) [T2][F11] F11-T2-01: emits replay_truncated before remaining replay when historical prefix rows were purged
- [L316](../../tests/e2e/tier2/t2-f09-f12-security-bus-cli.test.mjs#L316) [T2][F11] F11-T2-02: resyncs future after_seq (> latestSeqId) without stalling subsequent live event delivery
- [L362](../../tests/e2e/tier2/t2-f09-f12-security-bus-cli.test.mjs#L362) [T2][F11] F11-T2-03: rejects negative, NaN, float, or non-numeric after_seq and invalid limit on HTTP and WS
- [L405](../../tests/e2e/tier2/t2-f09-f12-security-bus-cli.test.mjs#L405) [T2][F11] F11-T2-04: isolates paused slow TCP WS consumer so fast WS subscribers receive 100% of burst without stalling
- [L489](../../tests/e2e/tier2/t2-f09-f12-security-bus-cli.test.mjs#L489) [T2][F11] F11-T2-05: survives 10 abrupt TCP socket.destroy() resets mid-replay of 1,500 events without leaking or crashing
- [L524](../../tests/e2e/tier2/t2-f09-f12-security-bus-cli.test.mjs#L524) [T2][F11] F11-T2-06: enforces an upper page limit bound on GET /api/events?limit=999999
- [L562](../../tests/e2e/tier2/t2-f09-f12-security-bus-cli.test.mjs#L562) [T2][F12] F12-T2-01: reuses healthy running daemon idempotently when daemon start is called twice
- [L592](../../tests/e2e/tier2/t2-f09-f12-security-bus-cli.test.mjs#L592) [T2][F12] F12-T2-02: detects stale daemon.json (dead PID) in health/status and recovers cleanly on daemon start
- [L651](../../tests/e2e/tier2/t2-f09-f12-security-bus-cli.test.mjs#L651) [T2][F12] F12-T2-03: exits non-zero without hanging when on-disk daemon_token mismatches running daemon
- [L668](../../tests/e2e/tier2/t2-f09-f12-security-bus-cli.test.mjs#L668) [T2][F12] F12-T2-04: overrides AGENT_DELEGATE_STATE_DIR env var when --state-dir CLI flag is supplied
- [L683](../../tests/e2e/tier2/t2-f09-f12-security-bus-cli.test.mjs#L683) [T2][F12] F12-T2-05: exits 0 promptly without hanging on events watch --after-seq 0 --replay-only when DB is empty
- [L698](../../tests/e2e/tier2/t2-f09-f12-security-bus-cli.test.mjs#L698) [T2][F12] F12-T2-06: fails fast with non-zero exit and zero ExperimentalWarning on invalid subcommands or flags

## tests/e2e/tier2/t2-f13-f15-sandbox-core-fakecli.test.mjs

[t2-f13-f15-sandbox-core-fakecli.test.mjs](../../tests/e2e/tier2/t2-f13-f15-sandbox-core-fakecli.test.mjs) · `node --test tests/e2e/tier2/t2-f13-f15-sandbox-core-fakecli.test.mjs`

- [L135](../../tests/e2e/tier2/t2-f13-f15-sandbox-core-fakecli.test.mjs#L135) [T2][F13] F13-T2-01: strips DAEMON_TOKEN and master daemon_token secret from child process env and all sandbox files
- [L198](../../tests/e2e/tier2/t2-f13-f15-sandbox-core-fakecli.test.mjs#L198) [T2][F13] F13-T2-02: mounts sandboxes cleanly when isolated HOME has zero pre-existing CLI auth files
- [L231](../../tests/e2e/tier2/t2-f13-f15-sandbox-core-fakecli.test.mjs#L231) [T2][F13] F13-T2-03: handles missing or non-existent skillPaths gracefully without polluting repository or crashing daemon
- [L257](../../tests/e2e/tier2/t2-f13-f15-sandbox-core-fakecli.test.mjs#L257) [T2][F13] F13-T2-04: enforces 0700 sandbox dir and 0600 MCP config permissions even under permissive umask 0000
- [L286](../../tests/e2e/tier2/t2-f13-f15-sandbox-core-fakecli.test.mjs#L286) [T2][F13] F13-T2-05: issues cryptographically distinct sessionMcpTokens per session and revokes/isolates cross-session sandbox state
- [L381](../../tests/e2e/tier2/t2-f13-f15-sandbox-core-fakecli.test.mjs#L381) [T2][F13] F13-T2-06: rejects path-traversal sessionId inputs before touching filesystem outside <stateDir>/sandboxes
- [L401](../../tests/e2e/tier2/t2-f13-f15-sandbox-core-fakecli.test.mjs#L401) [T2][F14] F14-T2-01: rejects -prefixed sessionId and resumeNativeSessionId on HTTP, CLI, and untrusted CLI stdout
- [L465](../../tests/e2e/tier2/t2-f13-f15-sandbox-core-fakecli.test.mjs#L465) [T2][F14] F14-T2-02: classifies [scenario:rate-limit] as turn_failed reason rate_limited and preserves sandbox for resume
- [L484](../../tests/e2e/tier2/t2-f13-f15-sandbox-core-fakecli.test.mjs#L484) [T2][F14] F14-T2-03: fails run via post-run Git diff allow_paths guard on out-of-scope file escape and rejects invalid allowPaths
- [L522](../../tests/e2e/tier2/t2-f13-f15-sandbox-core-fakecli.test.mjs#L522) [T2][F14] F14-T2-04: enforces strict token separation and Planner tool hiding on /mcp vs /api/*
- [L583](../../tests/e2e/tier2/t2-f13-f15-sandbox-core-fakecli.test.mjs#L583) [T2][F14] F14-T2-05: handles permission deny, 404 unknown requestId, 409 double-resolve, and 400 invalid decision
- [L629](../../tests/e2e/tier2/t2-f13-f15-sandbox-core-fakecli.test.mjs#L629) [T2][F14] F14-T2-06: cleans up pending permission request and unblocks /mcp cleanly when suspended run is aborted
- [L670](../../tests/e2e/tier2/t2-f13-f15-sandbox-core-fakecli.test.mjs#L670) [T2][F15] F15-T2-01: emits exit-code-0 protocol failures under [scenario:exit0-error] across standalone stubs and Daemon
- [L732](../../tests/e2e/tier2/t2-f13-f15-sandbox-core-fakecli.test.mjs#L732) [T2][F15] F15-T2-02: simulates OpenCode clean EOF without step_finish under [scenario:opencode-no-step-finish]
- [L774](../../tests/e2e/tier2/t2-f13-f15-sandbox-core-fakecli.test.mjs#L774) [T2][F15] F15-T2-03: simulates provider 429 quota exhaustion and custom rate-limit windows under [scenario:rate-limit]
- [L833](../../tests/e2e/tier2/t2-f13-f15-sandbox-core-fakecli.test.mjs#L833) [T2][F15] F15-T2-04: spawns genuine setsid SIGTERM-ignoring grandchild under [scenario:orphan-grandchild] reaped 100% by Daemon
- [L883](../../tests/e2e/tier2/t2-f13-f15-sandbox-core-fakecli.test.mjs#L883) [T2][F15] F15-T2-05: deterministically blocks on [scenario:hang] until signaled and fails non-zero with stderr on [scenario:crash]
- [L933](../../tests/e2e/tier2/t2-f13-f15-sandbox-core-fakecli.test.mjs#L933) [T2][F15] F15-T2-06: emits interleaved banner and truncated JSON lines under [scenario:malformed-jsonl] without breaking valid frames

## tests/e2e/tier2/t2-f16-f17-claude-codex.test.mjs

[t2-f16-f17-claude-codex.test.mjs](../../tests/e2e/tier2/t2-f16-f17-claude-codex.test.mjs) · `node --test tests/e2e/tier2/t2-f16-f17-claude-codex.test.mjs`

- [L100](../../tests/e2e/tier2/t2-f16-f17-claude-codex.test.mjs#L100) [T2][F16] F16-T2-01: detects silent exit-0 error (result.is_error: true with exit code 0) and emits turn_failed
- [L122](../../tests/e2e/tier2/t2-f16-f17-claude-codex.test.mjs#L122) [T2][F16] F16-T2-02: classifies Claude 429 / hit-your-limit error as turn_failed reason rate_limited while preserving session
- [L141](../../tests/e2e/tier2/t2-f16-f17-claude-codex.test.mjs#L141) [T2][F16] F16-T2-03: propagates interactive permission deny over /mcp to claude-code and protects out-of-scope files
- [L171](../../tests/e2e/tier2/t2-f16-f17-claude-codex.test.mjs#L171) [T2][F16] F16-T2-04: aborts active hung claude-code turn cleanly, reaps process tree, and emits turn_failed reason aborted
- [L201](../../tests/e2e/tier2/t2-f16-f17-claude-codex.test.mjs#L201) [T2][F16] F16-T2-05: survives malformed stream-json lines and surfaces mid-turn non-zero crash with stderr diagnostics
- [L236](../../tests/e2e/tier2/t2-f16-f17-claude-codex.test.mjs#L236) [T2][F16] F16-T2-06: blocks untrusted repo .mcp.json hijack via --strict-mcp-config and fails exit-0 run missing session_id
- [L292](../../tests/e2e/tier2/t2-f16-f17-claude-codex.test.mjs#L292) [T2][F17] F17-T2-01: detects silent exit-0 turn.failed across both app-server and exec --json
- [L329](../../tests/e2e/tier2/t2-f16-f17-claude-codex.test.mjs#L329) [T2][F17] F17-T2-02: enforces -prefixed & path-traversal thread_id flag-injection guard (inbound API + outbound stream)
- [L374](../../tests/e2e/tier2/t2-f16-f17-claude-codex.test.mjs#L374) [T2][F17] F17-T2-03: blocks unauthorized codex operation when interactive approval is denied
- [L410](../../tests/e2e/tier2/t2-f16-f17-claude-codex.test.mjs#L410) [T2][F17] F17-T2-04: classifies [scenario:rate-limit] as rate_limited and preserves CODEX_HOME sandbox & auth symlink
- [L446](../../tests/e2e/tier2/t2-f16-f17-claude-codex.test.mjs#L446) [T2][F17] F17-T2-05: aborts active mid-turn codex run via turn/interrupt + process tree reaping ([scenario:hang])
- [L476](../../tests/e2e/tier2/t2-f16-f17-claude-codex.test.mjs#L476) [T2][F17] F17-T2-06: tolerates malformed JSONL noise and survives mid-turn app-server crash ([scenario:malformed-jsonl], [scenario:crash])

## tests/e2e/tier2/t2-f18-f20-opencode-pi-doctor.test.mjs

[t2-f18-f20-opencode-pi-doctor.test.mjs](../../tests/e2e/tier2/t2-f18-f20-opencode-pi-doctor.test.mjs) · `node --test tests/e2e/tier2/t2-f18-f20-opencode-pi-doctor.test.mjs`

- [L229](../../tests/e2e/tier2/t2-f18-f20-opencode-pi-doctor.test.mjs#L229) [T2][F18] F18-T2-01: fails on silent exit-0 semantic error ([scenario:exit0-error]) and zero-session empty exit-0 stdout
- [L266](../../tests/e2e/tier2/t2-f18-f20-opencode-pi-doctor.test.mjs#L266) [T2][F18] F18-T2-02: completes cleanly when opencode run --format json exits 0 with streamed text and no step_finish ([scenario:opencode-no-step-finish])
- [L298](../../tests/e2e/tier2/t2-f18-f20-opencode-pi-doctor.test.mjs#L298) [T2][F18] F18-T2-03: enforces interactive permission deny rejection and -prefixed sessionID injection defense
- [L351](../../tests/e2e/tier2/t2-f18-f20-opencode-pi-doctor.test.mjs#L351) [T2][F18] F18-T2-04: classifies [scenario:rate-limit] as rate_limited and preserves OPENCODE_CONFIG sandbox
- [L372](../../tests/e2e/tier2/t2-f18-f20-opencode-pi-doctor.test.mjs#L372) [T2][F18] F18-T2-05: aborts active opencode serve run and reaps background HTTP server child cleanly ([scenario:hang])
- [L402](../../tests/e2e/tier2/t2-f18-f20-opencode-pi-doctor.test.mjs#L402) [T2][F18] F18-T2-06: survives mid-stream opencode crash and malformed NDJSON noise ([scenario:crash], [scenario:malformed-jsonl])
- [L447](../../tests/e2e/tier2/t2-f18-f20-opencode-pi-doctor.test.mjs#L447) [T2][F19] F19-T2-01: detects silent exit-0 failure on agent_end stopReason (error, aborted, length, 429 rate_limited)
- [L491](../../tests/e2e/tier2/t2-f18-f20-opencode-pi-doctor.test.mjs#L491) [T2][F19] F19-T2-02: rejects missing session_id on exit-0 and -prefixed session.id flag injection
- [L536](../../tests/e2e/tier2/t2-f18-f20-opencode-pi-doctor.test.mjs#L536) [T2][F19] F19-T2-03: catches untracked and unstaged out-of-scope writes via post-turn Git diff allow_paths guard
- [L578](../../tests/e2e/tier2/t2-f18-f20-opencode-pi-doctor.test.mjs#L578) [T2][F19] F19-T2-04: catches staged & committed out-of-scope escapes via baseline-commit Git diff (git status clean)
- [L607](../../tests/e2e/tier2/t2-f18-f20-opencode-pi-doctor.test.mjs#L607) [T2][F19] F19-T2-05: enforces non-interactive capability boundary (interactiveApproval: false under strict trust)
- [L637](../../tests/e2e/tier2/t2-f18-f20-opencode-pi-doctor.test.mjs#L637) [T2][F19] F19-T2-06: aborts hung pi turn and reaps setsid SIGTERM-ignoring grandchild cleanly ([scenario:hang], [scenario:orphan-grandchild])
- [L707](../../tests/e2e/tier2/t2-f18-f20-opencode-pi-doctor.test.mjs#L707) [T2][F20] F20-T2-01: reports installed: false gracefully across Doctor API and CLI when all 4 CLIs are absent from PATH
- [L754](../../tests/e2e/tier2/t2-f18-f20-opencode-pi-doctor.test.mjs#L754) [T2][F20] F20-T2-02: enforces bounded timeoutMs and reaps hung --version & CodexQuotaClient probe children
- [L827](../../tests/e2e/tier2/t2-f18-f20-opencode-pi-doctor.test.mjs#L827) [T2][F20] F20-T2-03: enforces 404 Not Found and 409 Conflict double-resolve guard on driver-runs & permissions
- [L869](../../tests/e2e/tier2/t2-f18-f20-opencode-pi-doctor.test.mjs#L869) [T2][F20] F20-T2-04: rejects invalid POST /api/driver-runs & /api/permissions/:id/resolve payloads with 400 Bad Request
- [L895](../../tests/e2e/tier2/t2-f18-f20-opencode-pi-doctor.test.mjs#L895) [T2][F20] F20-T2-05: enforces dual-token separation (daemon_token vs sessionMcpToken) & Host/Origin 403 across all M5 endpoints
- [L957](../../tests/e2e/tier2/t2-f18-f20-opencode-pi-doctor.test.mjs#L957) [T2][F20] F20-T2-06: returns clean non-zero thin CLI exits with zero ExperimentalWarning leakage across M5 error cases

## tests/e2e/tier3/t3-01-concurrency-sandbox-permissions.test.mjs

[t3-01-concurrency-sandbox-permissions.test.mjs](../../tests/e2e/tier3/t3-01-concurrency-sandbox-permissions.test.mjs) · `node --test tests/e2e/tier3/t3-01-concurrency-sandbox-permissions.test.mjs`

- [L155](../../tests/e2e/tier3/t3-01-concurrency-sandbox-permissions.test.mjs#L155) [T3][F11][F13][F16][F17][F18][F19] T3-01: runs all 4 adapters concurrently on same Git repo with zero pollution and monotonic WS stream
- [L238](../../tests/e2e/tier3/t3-01-concurrency-sandbox-permissions.test.mjs#L238) [T3][F10][F11][F14][F16][F20] T3-02: executes full interactive permission allow_once, 409 idempotency, and deny lifecycle across /ws, REST & /mcp
- [L323](../../tests/e2e/tier3/t3-01-concurrency-sandbox-permissions.test.mjs#L323) [T3][F11][F14][F17][F18][F20] T3-03: handles concurrent cross-driver approvals (codex allow_session + opencode allow_once) without cross-talk
- [L386](../../tests/e2e/tier3/t3-01-concurrency-sandbox-permissions.test.mjs#L386) [T3][F4][F9][F13][F14][F16] T3-04: enforces session-scoped /mcp token isolation, Planner-tool exclusion, and zero master token leaks in logs/sandbox
- [L447](../../tests/e2e/tier3/t3-01-concurrency-sandbox-permissions.test.mjs#L447) [T3][F4][F13][F17][F19] T3-05: reuses read-only auth symlinks (~/.codex/auth.json & ~/.pi/agent/{auth,models}.json) without mutating host files
- [L502](../../tests/e2e/tier3/t3-01-concurrency-sandbox-permissions.test.mjs#L502) [T3][F13][F14][F19][F20] T3-06: combines pi non-interactive capabilities, readOnly --tools restriction, and post-turn Git diff allow_paths guard
- [L558](../../tests/e2e/tier3/t3-01-concurrency-sandbox-permissions.test.mjs#L558) [T3][F13][F14][F16][F19] T3-07: executes repo-less free-discussion (--no-workspace) and L1 disableAllTools modes cleanly
- [L588](../../tests/e2e/tier3/t3-01-concurrency-sandbox-permissions.test.mjs#L588) [T3][F5][F6][F11][F14][F16][F20] T3-08: aborts run suspended in awaiting_permission, cancels pending row, reaps tree & emits turn_failed(aborted)
- [L647](../../tests/e2e/tier3/t3-01-concurrency-sandbox-permissions.test.mjs#L647) [T3][F14][F15][F16][F17][F18][F19] T3-09: classifies silent exit-0 errors across claude/codex/pi vs OpenCode clean exit-0 without step_finish
- [L707](../../tests/e2e/tier3/t3-01-concurrency-sandbox-permissions.test.mjs#L707) [T3][F3][F14][F16][F17][F20] T3-10: enforces CLI flag-injection & path-traversal defenses across HTTP, CLI, and untrusted CLI output
- [L758](../../tests/e2e/tier3/t3-01-concurrency-sandbox-permissions.test.mjs#L758) [T3][F3][F7][F11][F16][F17][F18][F19][F20] T3-11: validates live Daemon REST DTOs and WS frames against @agent-delegate/shared Zod schemas
- [L828](../../tests/e2e/tier3/t3-01-concurrency-sandbox-permissions.test.mjs#L828) [T3][F5][F7][F11][F13][F16][F17] T3-12: sustains SQLite WAL stress across 6 concurrent runs, SKILL.md symlinks, HTTP pagination & 3 WS subscribers

## tests/e2e/tier3/t3-02-recovery-replay-supervisor-cli.test.mjs

[t3-02-recovery-replay-supervisor-cli.test.mjs](../../tests/e2e/tier3/t3-02-recovery-replay-supervisor-cli.test.mjs) · `node --test tests/e2e/tier3/t3-02-recovery-replay-supervisor-cli.test.mjs`

- [L164](../../tests/e2e/tier3/t3-02-recovery-replay-supervisor-cli.test.mjs#L164) [T3][F7][F10][F11][F16] T3-13: replays gaplessly without duplicates after mid-burst WS disconnect and verifies multi-byte UTF-8 RawLogPointers
- [L237](../../tests/e2e/tier3/t3-02-recovery-replay-supervisor-cli.test.mjs#L237) [T3][F5][F6][F15][F20] T3-14: reaps setsid SIGTERM-ignoring orphan grandchild on abort with terminal process_runs and turn_failed(aborted)
- [L300](../../tests/e2e/tier3/t3-02-recovery-replay-supervisor-cli.test.mjs#L300) [T3][F13][F14][F16][F17] T3-15: preserves sandbox across rate_limited failure and recovers via resumeNativeSessionId on claude-code & codex
- [L348](../../tests/e2e/tier3/t3-02-recovery-replay-supervisor-cli.test.mjs#L348) [T3][F4][F15][F17][F20] T3-16: combines Doctor overrides, missing host CLI, and dynamic Codex quota admission transitions (75% -> 96% blocked)
- [L402](../../tests/e2e/tier3/t3-02-recovery-replay-supervisor-cli.test.mjs#L402) [T3][F9][F11][F12][F20] T3-17: drives daemon start\|status\|stop, doctor, run --wait, events watch, approve, and abort strictly via Thin CLI
- [L570](../../tests/e2e/tier3/t3-02-recovery-replay-supervisor-cli.test.mjs#L570) [T3][F5][F6][F8][F11][F20] T3-18: self-heals stale process_runs after SIGKILL crash without signaling recycled innocent PID
- [L655](../../tests/e2e/tier3/t3-02-recovery-replay-supervisor-cli.test.mjs#L655) [T3][F11][F12][F17][F18] T3-19: exercises codex exec --json & opencode run --format json fallbacks with paginated CLI events watch --replay-only
- [L737](../../tests/e2e/tier3/t3-02-recovery-replay-supervisor-cli.test.mjs#L737) [T3][F7][F15][F16][F18] T3-20: streams malformed JSONL + >256 KiB multi-byte UTF-8 lines with zero RawLogPointer byte-offset drift
- [L784](../../tests/e2e/tier3/t3-02-recovery-replay-supervisor-cli.test.mjs#L784) [T3][F10][F11][F16] T3-21: isolates fast WS subscriber from paused slow consumer and recovers gaplessly via after_seq
- [L877](../../tests/e2e/tier3/t3-02-recovery-replay-supervisor-cli.test.mjs#L877) [T3][F9][F10][F14][F20] T3-22: blocks DNS rebinding, cross-origin CSRF, and unauthenticated WS frames across active M5 endpoints without mutating state
- [L932](../../tests/e2e/tier3/t3-02-recovery-replay-supervisor-cli.test.mjs#L932) [T3][F4][F5][F11][F16][F20] T3-23: preserves daemon_token and monotonic AUTOINCREMENT seq_id continuity across graceful restart
- [L986](../../tests/e2e/tier3/t3-02-recovery-replay-supervisor-cli.test.mjs#L986) [T3][F6][F7][F14][F16][F20] T3-24: enforces per-run timeoutMs deadline, reaps process tree, updates process_runs & preserves 0600 stderr.log

## tests/e2e/tier4/t4-01-workbench-vertical-scenarios.test.mjs

[t4-01-workbench-vertical-scenarios.test.mjs](../../tests/e2e/tier4/t4-01-workbench-vertical-scenarios.test.mjs) · `node --test tests/e2e/tier4/t4-01-workbench-vertical-scenarios.test.mjs`

- [L148](../../tests/e2e/tier4/t4-01-workbench-vertical-scenarios.test.mjs#L148) [T4][F1][F2][F3][F4][F9][F12][F20] T4-01: first-run onboarding journey (monorepo guardrail -> daemon start -> 0700/0600 init -> Doctor + auth -> daemon stop)
- [L227](../../tests/e2e/tier4/t4-01-workbench-vertical-scenarios.test.mjs#L227) [T4][F7][F10][F11][F13][F16][F17][F18][F19] T4-02: 4-adapter read-only group room exploration with trajectory byte-slicing and zero repo pollution
- [L308](../../tests/e2e/tier4/t4-01-workbench-vertical-scenarios.test.mjs#L308) [T4][F10][F11][F13][F14][F16][F20] T4-03: gated autonomy sandbox_smart journey (live WS permission deny -> Turn 2 allow_once -> audit trail)
- [L406](../../tests/e2e/tier4/t4-01-workbench-vertical-scenarios.test.mjs#L406) [T4][F7][F10][F11][F16][F17] T4-04: browser SPA tab refresh & offline reconnect mid-execution with gapless after_seq cursor catch-up
- [L500](../../tests/e2e/tier4/t4-01-workbench-vertical-scenarios.test.mjs#L500) [T4][F9][F11][F12][F14][F17][F20] T4-05: terminal-first operator cockpit exclusively via Thin CLI (events watch, health, doctor, run, approve, abort)
- [L609](../../tests/e2e/tier4/t4-01-workbench-vertical-scenarios.test.mjs#L609) [T4][F13][F14][F16][F18][F19][F20] T4-06: two-stage Git worktree subtask guardrail journey (read-only main reviewers + pi allow_paths pass/reject)

## tests/e2e/tier4/t4-02-resilience-and-lifecycle-scenarios.test.mjs

[t4-02-resilience-and-lifecycle-scenarios.test.mjs](../../tests/e2e/tier4/t4-02-resilience-and-lifecycle-scenarios.test.mjs) · `node --test tests/e2e/tier4/t4-02-resilience-and-lifecycle-scenarios.test.mjs`

- [L49](../../tests/e2e/tier4/t4-02-resilience-and-lifecycle-scenarios.test.mjs#L49) [T4][F4][F13][F14][F16][F17][F20] T4-07: subscription rate-limit scene preservation & seamless multi-turn relay journey
- [L120](../../tests/e2e/tier4/t4-02-resilience-and-lifecycle-scenarios.test.mjs#L120) [T4][F5][F6][F8][F10][F11][F16][F20] T4-08: catastrophic SIGKILL crash, recycled-PID safe self-healing reboot & browser cursor recovery journey
- [L220](../../tests/e2e/tier4/t4-02-resilience-and-lifecycle-scenarios.test.mjs#L220) [T4][F5][F6][F11][F15][F16][F19][F20] T4-09: rogue setsid SIGTERM-ignoring process tree containment under live multi-agent load
- [L305](../../tests/e2e/tier4/t4-02-resilience-and-lifecycle-scenarios.test.mjs#L305) [T4][F4][F9][F10][F13][F14][F16][F20] T4-10: hostile browser tab multi-vector attack against active approval-gated workbench session
- [L406](../../tests/e2e/tier4/t4-02-resilience-and-lifecycle-scenarios.test.mjs#L406) [T4][F4][F15][F16][F17][F18][F19][F20] T4-11: partial-CLI laptop boot & live binary installation discovery without Daemon restart
- [L500](../../tests/e2e/tier4/t4-02-resilience-and-lifecycle-scenarios.test.mjs#L500) [T4][F3][F4][F5][F7][F11][F12][F13][F16][F17][F18][F19][F20] T4-12: full-day multi-session workbench capstone (CLI boot -> 4-adapter + approval + resume -> restart -> full audit -> shutdown)

