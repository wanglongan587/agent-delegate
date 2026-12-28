# Git Worktree 与 SessionOverlay 模块约定

本目录承载运行态配置叠加（`<stateDir>/sessions/<sessionId>/`）、技能挂载与 `allow-paths` 路径边界校验。修改前必读以下不可推断雷区：

## 1. Windows Git 子进程环境净化（防 `0xC0000005` 崩溃）

- Windows 下若父进程由 Git Bash 启动，环境变量会残留 `MSYSTEM=MINGW64`，而受控子进程 `PATH` 不含 `Git\usr\bin`，此时执行 `git push` / hook 子 shell 会直接触发 `0xC0000005`（`STATUS_ACCESS_VIOLATION`）崩溃。
- **硬规则**：所有派生 `git` 子进程的调用必须经过 `buildScrubbedEnv()` 剥离 `MSYSTEM`、`GIT_DIR`、`GIT_WORK_TREE`、`GIT_INDEX_FILE` 及敏感令牌。

## 2. Windows NTFS Junction 挂载与符号链接逃逸防护

- `SkillMount` 在 Windows 无管理员权限下回退使用目录 **NTFS Junction**，凭据单文件使用 Hardlink 或只读隔离拷贝；清理会话目录时**必须先识别重解析点/符号链接并仅解除链接本身（`unlink` / `rmdir`），严禁递归 `rm` 穿透删除中央技能库源文件**。
- 回合后路径校验必须拦截符号链接与 NTFS ReparsePoint 指向工作树外的逃逸写入。

## 3. Windows 扩展路径前缀与大小写规范化

- `fs.realpathSync.native` 在 Windows 可能返回 `\\?\D:\...` 或 `\\?\UNC\...` 前缀；进入 `allow-paths` 相对路径比对前必须统一剥离 `\\?\` 前缀并按文件系统大小写敏感度规范化。
