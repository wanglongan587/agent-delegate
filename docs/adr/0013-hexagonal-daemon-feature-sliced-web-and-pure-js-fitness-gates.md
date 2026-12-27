# 确立 Daemon 七层六边形架构、Web Feature-Sliced + CSS `@layer`、测试物理隔离与十道纯 JS 机械门禁

- **Status**: Accepted
- **Date**: 2026-12-25
<!-- @symbols: ../../tooling/checks/run-gates.mjs#runAllStaticGates -->
<!-- @symbols: ../../tooling/checks/check-feature-interfaces.mjs#checkFeatureInterfaces -->

## Context

随着多智能体编排与 Presence v6 工作台快速演进，代码库出现了跨目录双向循环依赖（Daemon 7 目录强连通环、Web 4 目录强连通环）、单文件超 5,000 行巨石模块、5 个 `fix-*.css` 特异性补丁层、`tsconfig` 未隔离导致测试文件打入桌面 `runtime/`，以及依赖 `readFileSync` 正则匹配源码文本的脆弱伪测试。同时，由于 [ADR 0001](./0001-typescript-isomorphic-monorepo-with-builtin-sqlite.md) 严禁引入任何 `*.node` 原生二进制，架构门禁必须 100% 采用纯 JS 工具链构建。

## Decision

1. **Daemon 7 层六边形单向架构**：将 `packages/daemon` 严格划分为 `domain`（零 I/O 纯核心）← `ports` ← `application` ← `adapters`（`sqlite` / `git-overlay` / `drivers` / `supervisor` / `bus` 横向隔离）← `transport`（按业务资源命名路由）← `composition` ← `cli`，强连通分量节点数强制为 1（零环），并将 5 大 CLI 驱动标准化为 `protocol-client` / 纯函数 `event-mapper` / `config-injector` / 薄驱动门面四件套。
2. **Web Feature-Sliced + `interface.json` + CSS `@layer`**：将 `packages/web/src/client/` 划分为 `shared` ← `features/<slice>` ← `app`；跨 Feature 导入受 `interface.json` TypeScript AST 白名单强制门禁；样式顶层统一声明 `@layer reset, tokens, base, ui, features, utilities;`，清零 `fix-*.css` 与 `!important`。
3. **测试产物物理隔离与真实行为验证**：全工作区拆分 `tsconfig.build.json`（`dist/`）与 `tsconfig.test.json`（`dist-test/`），`scripts/run-tests.mjs` 跑前强制清空 `dist-test/` 并剥离嵌套 `NODE_TEST_CONTEXT`；所有单测经 `run-with-clean-stderr.mjs` 强制零 `stderr` 告警；采用 `@stryker-mutator/tap-runner`（显式传入 `--test-isolation=none` 解决 Node 22 子进程覆盖率隔离问题）度量纯领域变异猎杀得分，AST 静态禁绝测试读取 `.ts/.tsx/.css/.rs` 源码文本。
4. **十道 100% 纯 JS 机械门禁与棘轮只减不增**：在 `tooling/checks/` 落地体量棘轮（硬上限 800 行，覆盖 `.ts/.tsx/.mjs/.css/.rs`）、`dependency-cruiser`、Feature 接口 AST、纯 JS 跨文件未用导出、ESLint 10 + Stylelint、仓库卫生（零 `.node`、零过程垃圾、禁里程碑命名）、文档鲜活度与符号存活、契约快照、Clean-Stderr 与 PR 体量门禁，统一收口至 `pnpm check` 与 `ci-ok`。

## Consequences

- 彻底消除靠人工记忆维持架构边界的脆弱性，所有历史超限文件与跨层依赖由基线棘轮锁定并逐批归零，新增违规在本地提交前与双平台 CI 立即阻断并给出自愈修复指引。
