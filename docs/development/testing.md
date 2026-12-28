# 测试架构与验证指南

`agent-delegate` 遵循零原生二进制约束（[ADR 0001](../adr/0001-typescript-isomorphic-monorepo-with-builtin-sqlite.md)），全栈统一采用 Node.js 22+ 内置 `node:test`、隔离编译目录 `dist-test/`、洁净标准错误包装器 `run-with-clean-stderr.mjs`、属性测试 `fast-check`、纯 JS 变异测试 StrykerJS（`@stryker-mutator/tap-runner`）以及 Playwright 端到端回归。

---

## 1. 物理隔离编译与防幽灵测试（`dist/` vs `dist-test/`）

- 各工作区包（`contracts`、`daemon`、`web`、`test-kit`）均拆分为两套 TypeScript 配置：
  - `tsconfig.build.json`：仅编译生产源码至 `dist/`，显式排除 `**/*.test.*`、`*test-fixture*` 与 `*test-harness*`，从根源上杜绝测试代码混入发布包与 Tauri `staging/runtime`。
  - `tsconfig.test.json`：编译源码与测试至独立的 `dist-test/`（已在 `.gitignore` 忽略）。
- 统一测试入口 `scripts/run-tests.mjs` 在每次编译前**强制递归清空 `dist-test/`**，仅扫描 `dist-test/**/*.test.js`，彻底消灭重命名或删除测试文件后残留在磁盘上的“幽灵测试”，并在派生内部 `node --test` 时自动剥离外层 `NODE_TEST_CONTEXT` 防止嵌套静默跳过。

---

## 2. 洁净标准错误门禁（Clean-Stderr）与行为测试红线

1. **零 `stderr` 告警硬阻断**：
   - 所有包单测均运行在 `tooling/checks/run-with-clean-stderr.mjs` + `scripts/stderr-mirror-reporter.mjs` 之下：子测试 worker 中的任何 React 缺失 `key`、未包裹 `act(...)` 的异步状态更新、未处理 Promise 拒绝或 Node 弃用告警（如 `DEP0190`）都会被实时镜像到父进程 `stderr` 并直接判测试失败。
   - Web 组件测试（`happy-dom` + React 19）详细注意事项见 [`../../packages/web/AGENTS.md`](../../packages/web/AGENTS.md)。
2. **严禁读取源码/CSS 文本做正则断言**：
   - `tooling/checks/check-code-quality.mjs` 通过 TypeScript AST 静态拦截在 `*.test.*` 中对 `.ts/.tsx/.css/.rs` 源码路径调用 `readFileSync` 的脆弱伪测试。
   - 样式与架构边界一律由 Stylelint、ESLint、`dependency-cruiser` 与 `check-feature-interfaces.mjs` 静态门禁验证；测试代码必须面向公共函数输入输出、类型化 HTTP/WS/MCP 客户端契约或真实 DOM 交互行为编写。
3. **门禁脚本自测与自愈指引**：
   - `tooling/checks/` 下的每一个门禁脚本都必须配套同名 `.test.mjs` 单元测试（覆盖正例放行、反例拦截与棘轮未收紧报错），且所有失败输出必须包含明确的 `How to fix:` 修复指引。

---

## 3. 核心领域表驱动测试、属性测试与 StrykerJS 变异测试

- **纯领域核心（`domain/`）与驱动 `event-mapper`**：由于完全剥离了文件系统、SQLite 与子进程 I/O，应优先编写毫秒级表驱动边界测试、`fast-check` 状态机不变量属性测试以及脱敏 CLI Transcript 录制回放测试。
- **StrykerJS 变异猎杀（Node 22+ 必配无隔离模式）**：
  - `stryker.config.mjs` 与 `check-coverage.mjs` 通过 `process.allowedNodeEnvironmentFlags` 自动选择 `--test-isolation=none`（Node 24+）或 `--experimental-test-isolation=none`（Node 22），规避默认子进程隔离导致 `perTest` 覆盖率钩子落盘在不同 PID 文件而误报 `0% [NoCoverage]`。
  - 执行命令：`pnpm run test:mutate`。核心纯逻辑新增或修改后，存活变异体必须通过补充真实边界断言予以猎杀，严禁靠删减断言凑绿灯。

---

## 4. 常用验证命令矩阵

```bash
# 1. 提交前必跑快速全检（构建 + 类型检查 + 全套静态架构/卫生/文档门禁 + Clean-Stderr 核心单测）
pnpm check

# 2. 单包完整单元测试（均带 Clean-Stderr 零告警校验）
pnpm --filter @agent-delegate/contracts test
pnpm --filter @agent-delegate/daemon test
pnpm --filter @agent-delegate/daemon test:integration
pnpm --filter @agent-delegate/web test
pnpm --filter @agent-delegate/desktop test

# 3. 受管 worktree 脚本单测与真机 CLI 冒烟脚本自检
pnpm run test:worktree
node --disable-warning=ExperimentalWarning scripts/real-cli-smoke.mjs --self-test

# 4. 跨平台契约与守护进程 E2E（Windows 使用 --platform cross，Linux/macOS 使用 --platform all）
node --disable-warning=ExperimentalWarning tests/e2e/run-e2e.mjs --platform auto --suite journeys

# 5. 执行韧性回归与真实 Chromium 浏览器故障切换/工作台全链路冒烟
pnpm run test:resilience
# （无浏览器环境仅跑韧性编译与单测回归：pnpm run test:resilience -- --skip-browser）

# 6. 纯领域与核心编排覆盖率门禁（c8 >= 85%）
pnpm run test:coverage

# 7. 纯领域增量变异测试
pnpm run test:mutate
```
