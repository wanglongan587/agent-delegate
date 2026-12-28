# `daemon/src/domain/allow-paths`

<!-- @symbols: ./path-policy.ts#isGitMetadataPath,normalizeAndValidateAllowPaths,isPathAllowedByAllowPaths,checkPathsAgainstAllowPaths -->

## 职责

- 实现 `allowPaths` 路径规范化、严格路径段边界匹配、跨平台路径包含判断与 `.git` 元数据安全拦截纯策略。
- 评估每轮执行后的文件改动是否越权（含只读、禁工具与 `.git` 保护分支）。

## 非职责

- 不执行文件系统遍历、`lstat`/`realpath` 系统调用或 Git diff 子进程。
- 不依赖 `ports/`、`application/`、`adapters/` 或 `config/`。

## 核心不变量

- 100% 纯函数零 I/O；拦截大小写变形、NTFS 尾点/空格、ADS 与短文件名形式的 `.git` 路径绕过。
- 放行 `.gitignore` 与 `.github` 等合法前缀相似路径。
- 覆盖率（`c8`）与 StrykerJS 变异得分持续 ≥85%。
