# 轨道 3 · F10 macOS `⌘` 实键实机走查清单与证据模板

> **当前状态**：`PENDING_MAC_DEVICE`（当前开发与验证主机为 Windows 11，无 macOS 实机；代码层已由 [platform.ts](../../../../packages/web/src/client/lib/platform.ts)、[useStudioNavigation.ts](../../../../packages/web/src/client/hooks/useStudioNavigation.ts) 及单元测试覆盖，待在 macOS 设备上完成实键实测后回填本表与证据）。

## 1. 源码实现依据

- 平台判定与标签格式化：`packages/web/src/client/lib/platform.ts`（`isMacPlatform()` 检测 `navigator.userAgentData?.platform ?? navigator.platform ?? navigator.userAgent` 匹配 `/mac|iphone|ipad|ipod/i`，`formatModShortcut(key)` 输出 `⌘<key>`）。
- 全局快捷键监听：`packages/web/src/client/hooks/useStudioNavigation.ts`（统一判断 `const mod = event.ctrlKey || event.metaKey`，并跳过 `event.defaultPrevented || event.isComposing || event.keyCode === 229`）。
- 输入区插话快捷键：`packages/web/src/client/components/stream/UnifiedComposer.tsx`（`event.key === 'Enter' && (event.ctrlKey || event.metaKey)`，提示文案动态显示 `⌘Enter`）。

## 2. macOS 实机前置条件

- 设备：macOS（Apple Silicon 或 Intel）
- 浏览器：Chrome / Safari / Tauri macOS WebView（请记录具体版本号）
- 系统输入法：分别在英文键盘与 macOS 原生简体拼音下测试
- 服务启动：隔离 daemon（推荐 `AGENT_DELEGATE_STATE_DIR=$(mktemp -d) pnpm --filter @agent-delegate/daemon start`）+ 独立演示 Git 仓库

## 3. 逐项实键走查清单（12 项）

| 编号 | 实键操作 | 触发前提 | 预期行为与 UI 文案 | 浏览器/系统冲突关注点 | 实测结果 (PASS/FAIL) | 备注 / 截图文件名 |
| --- | --- | --- | --- | --- | --- | --- |
| M-01 | 视觉标签核对 | 任意会话打开 | 侧栏搜索提示 `⌘K`、折叠按钮 tooltip `⌘B`、待办 tooltip `⌘1`、运行中输入框提示 `⌘Enter`；全界面无残留 `Ctrl+` | 无 | [ ] | |
| M-02 | `⌘K` | 焦点在正文或输入框 | 打开命令面板且焦点落入搜索输入框；再次 `⌘K` 关闭并还焦 | Safari/Chrome 聚焦地址栏冲突检查（`preventDefault` 必须生效） | [ ] | |
| M-03 | `⌘B` | 宽屏（≥1024px）与窄屏（≤1023px） | 宽屏折叠/展开左侧栏；窄屏打开/关闭左抽屉，关闭后焦点归还且抽屉内控件 `inert` | 文本区无异常加粗干扰 | [ ] | |
| M-04 | `⌘\` | 会话中 | 切换右侧代码变更/证据面板展开与收起 | macOS 1Password 等系统全局快捷键若占用需注明 | [ ] | |
| M-05 | `⌘⇧\` | 会话中（含变更） | 进入全宽审阅（最大化工作台）；按单次 `Esc` 退出最大化并保留草稿与滚动位置 | 美式/中文键盘下 `\` 与 `|` 键位均需生效 | [ ] | |
| M-06 | `⌘N` | 会话中（非模态） | 在当前工作区新建会话并聚焦输入框 | **高风险**：浏览器原生 `⌘N` 为新建浏览器窗口；确认网页内 `preventDefault()` 是否被 Chrome/Safari 拦截，若浏览器强制新开窗口需记录实情并评估替代键 | [ ] | |
| M-07 | `⌘1` | 任意工作区视图 | 切至待办/后台运行抽屉或对应表面 | **高风险**：Chrome/Safari 原生 `⌘1..4` 为切换标签页；确认单页签/多页签及 Tauri 壳内表现 | [ ] | |
| M-08 | `⌘2` | 任意工作区视图 | 切至对话主界面 | 同 M-07 | [ ] | |
| M-09 | `⌘3` | 任意工作区视图 | 切至圆桌（Group）或提示无圆桌 | 同 M-07 | [ ] | |
| M-10 | `⌘4` | 任意工作区视图 | 切至记忆与规则 | 同 M-07 | [ ] | |
| M-11 | `⌘Enter` | 运行中会话输入框有文本 | 触发插话（steer）而非普通排队；空闲态不误触发异常 | 无 | [ ] | |
| M-12 | macOS 拼音 + `Enter` / `Esc` | 输入框与命令面板内 | 组字中按 `Enter` 上屏不误发；组字中按 `Esc` 仅取消拼音候选不关闭命令面板；确认上屏后按 `Enter` 才发送 | **高风险**：macOS Safari/Chrome 历史上存在 `compositionend` 早于 `keydown(Enter)` 触发的经典时序差异（`keyCode === 229` 核验） | [ ] | |

## 4. 实机回填模板（完成后复制填入结果 JSON / 报告）

```json
{
  "item": "F10",
  "date": "YYYY-MM-DD",
  "osVersion": "macOS xx.x",
  "browserOrShell": "Chrome xxx / Safari xx / Tauri WebView",
  "keyboardLayout": "U.S. + Simplified Pinyin",
  "results": {
    "M-01": "PENDING",
    "M-02": "PENDING",
    "M-03": "PENDING",
    "M-04": "PENDING",
    "M-05": "PENDING",
    "M-06": "PENDING",
    "M-07": "PENDING",
    "M-08": "PENDING",
    "M-09": "PENDING",
    "M-10": "PENDING",
    "M-11": "PENDING",
    "M-12": "PENDING"
  },
  "browserInterceptNotes": [],
  "screenshots": []
}
```
