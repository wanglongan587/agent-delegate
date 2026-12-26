# 建立六类外部会话只读 FTS5 索引、无损 AST 资产同步与诚实上下文回执

- **Status**: Accepted (supersedes [ADR 0007](./0007-v4-windows-desktop-unified-workbench.md) §5)
- **Date**: 2026-06-01

## Context

用户本机往往并存 `claude-code`、`codex`、`opencode`、`pi`、`cursor` 与 `antigravity` 六类工具的历史会话与技能/MCP 配置。若用正则直接覆盖外部配置或虚报 Token/技能使用统计，极易损坏用户环境并误导排障。

## Decision

1. **只读外部会话索引（`native_sessions_fts`）**：以严格只读方式扫描上述六类工具的本机会话记录，基于内置 `node:sqlite` FTS5 `trigram` 分词器构建中英文全文检索索引，仅通过安全分叉或结构化简报接力复用上下文。
2. **无损 AST 资产同步与 30 份滚动备份**：中央资产库（`<stateDir>/library/`）向外部 JSONC / TOML 配置文件写回时统一采用纯 JS AST 补丁（`jsonc-parser`、`@decimalturn/toml-patch`），必须由用户显式触发并前置保留 30 份滚动备份。
3. **诚实上下文送达回执（`ContextDeliveryReceipt`）**：严格区分系统提示词实测字节注入（`injected`）、运行态目录挂载（`mounted`）与事件流真实观测调用（`verified_used`），禁止以估算值冒充已验证调用。

## Consequences

- 在保持零原生扩展依赖的前提下打通了跨工具会话检索与资产治理，且对用户宿主配置零静默破坏。
