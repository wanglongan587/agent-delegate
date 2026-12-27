# 正式退役外部会话 FTS5 索引与 AST 资产同步中心，安全归档历史资产并保留预留上下文回执列

- **Status**: Accepted (supersedes [ADR 0012](./0012-readonly-native-session-fts-and-honest-context-receipts.md))
- **Date**: 2026-12-26
<!-- @symbols: ../../packages/daemon/src/adapters/sqlite/schema-routing-adapter-migrations.ts#V14_RETIRE_NATIVE_SESSION_AND_ASSET_HUB_TABLES_MIGRATION -->
<!-- @symbols: ../../packages/daemon/src/adapters/sqlite/repositories/process-runs.ts#ProcessRunsRepository -->
<!-- @symbols: ../../packages/daemon/src/adapters/git-overlay/prompt-assembler.ts#assembleSystemPrompt -->

## Context

[ADR 0012](./0012-readonly-native-session-fts-and-honest-context-receipts.md) 曾规划六类外部工具会话只读 FTS5 索引、中央资产同步中心（基于 `jsonc-parser` 与 `@decimalturn/toml-patch` 的外部配置文件 AST 写回）以及重型多态上下文回执。后续桌面端工作台精简（`d30cb77`）已蓄意移除了上述前端视图、HTTP 路由、资产同步引擎与 SQLite 仓储实现，但遗留了三处技术债务：

1. `packages/daemon/package.json`、`pnpm-lock.yaml` 与桌面便携运行时打包脚本仍残留零引用的僵尸生产依赖 `jsonc-parser` 与 `@decimalturn/toml-patch`；
2. SQLite Schema 仍持续在新建与升级库中创建 6 张已退役表（可重建的外部会话缓存索引 `native_sessions_fts` 及其 5 张 FTS5 影子表、`native_sessions_index`，以及历史版本如 `52931b6` 曾存在真实写入路径的用户资产与同步配置/账本表 `assets_mcp_servers`、`assets_memory_blocks`、`asset_sync_settings`、`asset_sync_ledger`）；
3. `ADR 0012` 仍处于 `Accepted` 状态，与真实生产代码脱节。

## Decision

1. **正式取代 `ADR 0012` 并清零僵尸生产依赖**：将 [ADR 0012](./0012-readonly-native-session-fts-and-honest-context-receipts.md) 状态更新为 `Superseded by [ADR 0014](./0014-retire-asset-hub-and-native-session-fts.md)`，彻底从 `packages/daemon` 与便携运行时打包链路中移除 `jsonc-parser` 与 `@decimalturn/toml-patch`，并由 `tooling/checks/check-unused-exports.mjs` 静态拦截任何未在生产源码中引用的 `dependencies`。
2. **新增安全归档型 SQLite 迁移 `0014_retire_native_session_and_asset_hub_tables`**：
   - 严格区分**可重建索引**与**历史用户资产/同步配置与账本**，不修改 `v1`–`v13` 历史迁移 SQL 与 checksum；
   - `native_sessions_fts`（连同 5 张 FTS5 影子表）与 `native_sessions_index` 属可重建外部会话缓存，迁移时直接 `DROP TABLE IF EXISTS`；
   - 对 `assets_mcp_servers`、`assets_memory_blocks`、`asset_sync_settings`、`asset_sync_ledger` 四张历史资产与同步表：若全部为空（新建库或标准空资产库）则直接删除，保持 23 张活跃表；若任一表非空，则在同一事务内先创建 `retired_asset_hub_archive` 表并将全部行按原始列无损序列化归档、逐行校验落盘后再删除原表；归档或校验失败时整事务回滚，绝不删除原始数据。
3. **明确保留 `process_runs.context_receipt_json` 作为预留列**：保留 `process_runs` 表的可空 JSON 列 `context_receipt_json`，当前新建运行记录仍写入 `NULL`，不再承载重型外部资产同步审计，仅作为后续渐进式上下文治理（配合 `assembleSystemPrompt` 记录系统提示词字节预算）的预留扩展列。
4. **确立 `Accepted` ADR 存活生产符号硬门禁**：升级 `tooling/checks/check-docs.mjs`，强制每份 `Accepted` 状态 ADR 至少绑定 1 个经 TypeScript / Rust AST 校验真实存活的生产导出符号（`<!-- @symbols: ... -->`），从机械门禁层杜绝已删特性文档长期滞留为 `Accepted`。

## Consequences

- `packages/daemon` 生产依赖与 Tauri 便携运行时体积进一步精简；标准新建库与空资产升级库的 SQLite 活跃表由 34 张收敛至 23 张，而包含历史用户资产的升级库会在 `retired_asset_hub_archive` 中保留完整可恢复快照。
- 若未来决定重新引入跨工具外部会话检索或配置同步，必须另起新 ADR 并同步提供存活生产代码与测试，不得静默复活已退役表结构。
