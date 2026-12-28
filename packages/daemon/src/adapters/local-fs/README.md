<!-- @symbols: ./node-local-fs.ts#nodeLocalFs -->
<!-- @symbols: ./memory-files.ts#memoryFilesAdapter -->
<!-- @symbols: ./skill-service.ts#SkillService -->
<!-- @symbols: ./workspace-file-service.ts#WorkspaceFileService -->
<!-- @symbols: ./post-turn-verifier.ts#evaluatePostTurnAllowPaths -->

# `adapters/local-fs` 边界卡

## 职责

- 实现 `ports/local-fs.ts` 定义的本机文件系统适配器（`nodeLocalFs`、`memoryFilesAdapter`）、受控技能库读写与本地扫描导入（`SkillService`）、工作区文件树/搜索/安全读取（`WorkspaceFileService`）以及回合后 `allow-paths` 文件探针（`evaluatePostTurnAllowPaths`）。
- 强制执行无符号链接跟随（`O_NOFOLLOW` / `lstatSync`）、路径包含性断言与私有权限位（`0700`/`0600`）。

## 非职责

- 不编排运行生命周期、DAG 规划状态机或群聊路由决策。
- 不直接依赖 `application/`、`transport/` 或其他兄弟适配器。

## 核心不变量

- 对所有受管文件与目录操作先校验路径边界与符号链接，拒绝越界或非预期宿主路径。
- 本机 I/O 错误经 `DaemonServiceError` / `StateRootSecurityError` 明确归类，不做静默吞错。
