# 代码变更与功能扩展标准清单

在 `agent-delegate` 新增或修改跨模块能力前，请先通过 `pnpm worktree <type>/<slug>` 建立独立受管开发工作树（严禁在主 clone 直接改动），并对照本清单逐项落实分层边界与门禁要求。顶层架构见 [`../../ARCHITECTURE.md`](../../ARCHITECTURE.md)，领域术语见 [`../../GLOSSARY.md`](../../GLOSSARY.md)。

---

## 1. 新增或修改协议契约与 HTTP / WS / MCP 端点

1. **契约先行（Contract-First）**：
   - 先在契约包 `packages/contracts`（`@agent-delegate/contracts`）中定义或演进 Zod Schema 与推导 TypeScript 类型；严禁在契约包引入任何 `node:*` 或 DOM 依赖，严禁使用 [`../../GLOSSARY.md`](../../GLOSSARY.md) 中列为 `Avoid` 的废弃词汇。
2. **Daemon 分层落位**：
   - 纯状态校验与状态转移写入 `domain/`（零 I/O）；
   - 需要持久化或外部交互时先在 `ports/` 扩展端口接口，在 `application/` 编排业务用例，再在 `adapters/sqlite/` 实现具体 SQL；
   - 在 `transport/http/`（或 `ws/`、`mcp/`）按业务资源名组织路由文件（严禁新建 `m5-*`、`v4-*` 等里程碑命名文件），并在 `composition/` 完成依赖注入装配。
3. **契约快照与正反例测试**：
   - 为每条新增 `(method, path)` 路由或 MCP 工具补齐 `2xx` 正例与 `4xx` 参数/鉴权拒绝黑盒契约测试，确保 `pnpm check` 零漂移通过。

---

## 2. 新增或演进外部 CLI 驱动（Driver）

1. **遵守标准内部四件套与注册表端口**：
   - 在驱动适配目录下（注意事项见 [`../../packages/daemon/src/adapters/drivers/AGENTS.md`](../../packages/daemon/src/adapters/drivers/AGENTS.md)）按职责拆分为：
     - `protocol-client.ts`：负责受管子进程派生、JSON-RPC / ACP / 流式标准输入输出帧收发；
     - `event-mapper.ts`：**100% 纯函数**，将外部 CLI 原始帧归一化为 `CanonicalAgentEvent`（无子进程依赖，支持毫秒级脱敏 Transcript 回放测试）；
     - `config-injector.ts`：在 `<stateDir>/sessions/<sessionId>/` 内组装隔离环境变量、技能挂载与 MCP 配置，确保用户业务仓库零污染；
     - `<name>-driver.ts`：≤400 行的薄适配器门面，向统一 `AgentDriver` 注册表声明 `capabilities`、健康度探测与模型发现入口。
2. **跨平台安全派生**：
   - Windows `.cmd` 包装器一律走无 `shell: true` 的安全解析与进程树强杀回收，严禁泄漏 `DAEMON_TOKEN` 或 `MSYSTEM` 污染环境。

---

## 3. 新增或修改 Web 前端业务切片（Feature）与样式

1. **Feature-Sliced 隔离与 `interface.json` 声明**：
   - 共享无业务组件放入 `packages/web/src/client/shared/{api,ui,lib,styles}`（严禁反向引用 `features/*` 或 `app/*`）；
   - 业务功能归入 `packages/web/src/client/features/<feature>/`，默认内部完全私有，仅在 `<feature>/interface.json` 与 `<feature>/index.ts` 显式登记允许跨切片访问的公共符号，由 `tooling/checks/check-feature-interfaces.mjs` 自动执行 AST 校验。
2. **CSS `@layer` 与设计令牌纪律**：
   - 业务切片样式统一写入对应模块样式表并归入 `@layer features`，设计约束见 [`../design/design-system.md`](../design/design-system.md)、[`../design/thread-spec.md`](../design/thread-spec.md) 与 [`../design/surfaces-spec.md`](../design/surfaces-spec.md)；
   - 严禁新建 `fix-*.css`、严禁 `!important`、严禁渐变、严禁裸 `px` 圆角或 `< 13px` 字号。
3. **键盘与浮层一致性**：
   - 所有快捷键与输入框按键必须前置判断 `event.isComposing || event.keyCode === 229`；所有新增下拉菜单、Popover、Modal 与 Drawer 必须接入统一 LIFO 层栈，确保 `Esc` 后开先关并归还焦点。

---

## 4. 新增 SQLite Schema 迁移

1. **并发冷启动幂等保护（防 TOCTOU）**：
   - 新增迁移版本号必须严格递增，且在 `BEGIN IMMEDIATE` 写事务内二次复核 `schema_migrations` 是否已被并发进程率先写入；若涉及表重建需临时关闭外键（`disableForeignKeys: true`），提交前必须执行 `PRAGMA foreign_key_check`。
2. **回归验证**：
   - 补齐「旧版本种子库升级 → 数据无损回填 → 重复打开幂等 → 多进程并发冷启动无冲突」单元测试。

---

## 5. 重构、拆分大文件或删除/重命名模块

1. **零兼容壳铁律**：
   - 重命名或删除模块、目录、状态字段时，必须在同一 PR 内一次性更新全部生产调用方、测试与文档引用，**严禁留下 `export * from '...'` 空壳转发文件**；若涉及用户本机持久化状态目录变更（如旧目录迁新目录），在守护进程启动初始化阶段提供一次性幂等迁移逻辑并配套单测。
2. **棘轮同步收紧**：
   - 将 >800 行的历史文件拆分至 ≤800 行（目标 ≤500 行）后，必须立即从 `tooling/checks/size-baseline.json` 移除对应豁免条目；消除循环依赖、死导出或 ESLint/Stylelint 历史豁免后，同步下调 `.depcruise-baseline.json`、`unused-exports-baseline.json`、`quality-baseline.json` 与 `hygiene-baseline.json`，让架构债务永不回弹。
