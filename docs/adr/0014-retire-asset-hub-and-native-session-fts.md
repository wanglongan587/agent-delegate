# 正式退役外部会话 FTS5 索引与 AST 资产同步中心，保留轻量上下文回执列用于提示词字节预算统计

- **Status**: Accepted (supersedes [ADR 0012](./0012-readonly-native-session-fts-and-honest-context-receipts.md))
- **Date**: 2026-12-26
<!-- @symbols: ../../packages/daemon/src/adapters/sqlite/schema-routing-adapter-migrations.ts#V14_RETIRE_NATIVE_SESSION_AND_ASSET_HUB_TABLES_MIGRATION -->
<!-- @symbols: ../../packages/daemon/src/adapters/sqlite/repositories/process-runs.ts#ProcessRunsRepository -->
<!-- @symbols: ../../packages/daemon/src/adapters/git-overlay/prompt-assembler.ts#assembleSystemPrompt -->

## Context

[ADR 0012](./0012-readonly-native-session-fts-and-honest-context-receipts.md) 曾规划六类外部工具会话只读 FTS5 索引、中央资产同步中心（基于 `jsonc-parser` 与 `@decimalturn/toml-patch` 的外部配置文件 AST 写回）以及重型多态上下文回执。后续桌面端工作台精简（`d30cb77`）已蓄意移除了上述前端视图、HTTP 路由、资产同步引擎与 SQLite 仓储实现，但遗留了三处技术债务：

1. `packages/daemon/package.json`、`pnpm-lock.yaml` 与桌面便携运行时打包脚本仍残留零引用的僵尸生产依赖 `jsonc-parser` 与 `@decimalturn/toml-patch`；
2. SQLite Schema 仍持续在新建与升级库中创建无任何读写方的残余空表（`native_sessions_fts` 及其 5 张 FTS5 影子表、`native_sessions_index`、`asset_sync_ledger`、`asset_sync_settings`、`assets_memory_blocks`、`assets_mcp_servers`）；
3. `ADR 0012` 仍处于 `Accepted` 状态，与真实生产代码脱节。

## Decision

1. **正式取代 `ADR 0012` 并清零僵尸生产依赖**：将 [ADR 0012](./0012-readonly-native-session-fts-and-honest-context-receipts.md) 状态更新为 `Superseded by [ADR 0014](./0014-retire-asset-hub-and-native-session-fts.md)`，彻底从 `packages/daemon` 与便携运行时打包链路中移除 `jsonc-parser` 与 `@decimalturn/toml-patch`，并由 `tooling/checks/check-unused-exports.mjs` 静态拦截任何未在生产源码中引用的 `dependencies`。
2. **新增轻量 SQLite 迁移 `0014_retire_native_session_and_asset_hub_tables`**：通过幂等的 `DROP TABLE IF EXISTS` 清理 `native_sessions_fts`、`native_sessions_index`、`asset_sync_ledger`、`asset_sync_settings`、`assets_memory_blocks` 与 `assets_mcp_servers` 六张残余空表（连同 FTS5 影子表），不对存量活跃业务表做破坏性变更。
3. **明确保留 `process_runs.context_receipt_json` 列**：保留 `process_runs` 表的可空 JSON 列 `context_receipt_json`，不再承载重型外部资产同步审计，转而用于后续渐进式上下文治理中的极简系统提示词注入字节预算统计（配合 `assembleSystemPrompt` 防止上下文腐烂）。
4. **确立 `Accepted` ADR 存活生产符号硬门禁**：升级 `tooling/checks/check-docs.mjs`，强制每份 `Accepted` 状态 ADR 至少绑定 1 个经 TypeScript / Rust AST 校验真实存活的生产导出符号（`<!-- @symbols: ... -->`），从机械门禁层杜绝已删特性文档长期滞留为 `Accepted`。

## Consequences

- `packages/daemon` 生产依赖与 Tauri 便携运行时体积进一步精简，SQLite 活跃表由 34 张收敛至 23 张。
- 若未来决定重新引入跨工具外部会话检索或配置同步，必须另起新 ADR 并同步提供存活生产代码与测试，不得静默复活已退役表结构。
