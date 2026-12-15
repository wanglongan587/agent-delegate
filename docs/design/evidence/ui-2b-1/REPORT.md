# Step 2B-1 返工交付报告（R2）· 输入、草稿和运行控制（修复 B-01、B-05 主入口、B-09）

**结论**：已完成 B 批第一轮审核意见 **B-01（迟到回执丢稿）**、**B-05 主停止入口（停止前区分已知零/已知 N/未知队列态并确认）** 与 **B-09（角色菜单与命令面板一次 Esc 关两层）** 的定向返工。R1 报告已归档至 [r1/REPORT.md](r1/REPORT.md)，全部 R1 截图保持原样未覆盖。

---

## 一、本轮修复明细

1. **B-01 · 跨组件卸载/重挂的草稿版本与提交锁**：
   - `packages/web/src/client/stores/chat-store.ts`：新增共享持久态 `draftVersionByChannelId`、`pendingSubmissionByChannelId`、`abortingByChannelId`、`composerErrorByChannelId`、`composerNoticeByChannelId`，并提供 `beginChannelSubmission`、`completeChannelSubmission`、`clearChannelDraftIfVersion`、`beginChannelAbort`、`finishChannelAbort`。
   - `setChannelDraft` / `clearChannelDraft` 原子递增目标会话的 `draftVersionByChannelId[channelId]`；`completeChannelSubmission` 仅在 `token` 匹配且当前草稿版本等于提交时版本时才核销草稿与引用，否则保留新草稿、新引用并释放锁。
   - `packages/web/src/client/components/stream/CenterEditorialStream.tsx`：移除组件本地 `draftVersionByChannelRef`、`inFlightSubmissionByChannelRef`、`inFlightAbortByChannelRef` 及本地提交/错误 state，发送、排队、插话、失败重试（`clearDraftOnSuccess: false`）全部迁移到共享 `useChatStore`。
2. **B-05（主入口）· 三态队列认知与确认门禁**：
   - `packages/web/src/client/stores/chat-store.ts`：新增并导出 `resolveChannelQueueKnowledge(state, channelId)`（`known_zero` / `known_count(N)` / `unknown(missing | pending_queue | reconnected)`）；追踪 `pendingQueueRequestsByChannelId`（排队请求在途未回执）与 `queueUnknownAfterReconnectByChannelId`（断线恢复且服务端仍有活动运行时原计数失效）；从空闲态 `sendMessage` 启动的新回合明确初始化 `queuedCountByChannel[ch] = 0`。
   - `packages/web/src/client/components/stream/UnifiedComposer.tsx`：接入 `queueKnowledge`，在 `known_count(N)` 说明清空 N 条、在 `unknown` 区分缺失计数/排队尚未回执/断线未同步并要求确认、取消零请求；停止失败时在弹窗内直接展示错误并允许重试，保留队列状态。
3. **B-09 · 角色菜单接入 `dialog-a11y.ts` 叠放层**：
   - `packages/web/src/client/components/stream/UnifiedComposer.tsx`：角色菜单通过 `registerOverlayLayer(doc, { kind: 'popover', ... })` 登记活动层，在 `keydown` 与 `mousedown` 均检查 `layer.isTopmost()`；同时保留 IME（`isComposing / keyCode === 229`）和 `@` / `/` 补全优先消费 `Esc`，关闭菜单后归还焦点到 `.composer-role-trigger`。

---

## 二、改动文件清单（2B-1 允许范围内）

- `packages/web/src/client/stores/chat-store.ts`
- `packages/web/src/client/components/stream/CenterEditorialStream.tsx`
- `packages/web/src/client/components/stream/UnifiedComposer.tsx`
- `packages/web/src/step2b1-composer.test.tsx`（新增 B-01、B-05、B-09 三组完整行为回归用例）

---

## 三、验证记录

### 3.1 自动化测试（happy-dom + Node test runner）

- `node scripts/run-pnpm-command.mjs --filter @agent-delegate/web run typecheck` → **exit 0**
- `node --test packages/web/dist/step2b1-composer.test.js packages/web/dist/m2-stream-settings.test.js packages/web/dist/m4-polish-lint.test.js` → **31/31 全过**，随 `pass 2B-1` 运行全量 Web 测试。
- 新增 `step2b1-composer.test.tsx` 用例覆盖：
  - B-01：发送/排队/插话跨卸载重挂的迟到回执不丢新稿与 `@mention`/`/skill` 引用、重挂后防重复提交、失败重试保留草稿与错误提示；
  - B-05：计数和列表均缺失、排队未回执、断线恢复三种未知态均确认且取消零请求，停止失败保留弹窗与状态并可重试，已知零直接停止；
  - B-09：角色菜单 → 命令面板 → 首次 `Esc` 仅关面板、二次 `Esc` 关菜单并归还焦点，IME 与 `/` 补全 `Esc` 优先级保留。

### 3.2 隔离实机浏览器复验（Wave2 Daemon + Headless Chromium）

- 复验脚本：`.scratch/verify-2b1-r2.mjs`（隔离仓库 `draft-r2-fixture` + 模拟引擎 `midflight-steer`，未触碰用户仓库），完整轨迹见 [probe-2b1-r2.json](probe-2b1-r2.json)，全程 `errors: []`。
- **B-09 实机**（[r2-01-b09-after-first-esc-dark.png](r2-01-b09-after-first-esc-dark.png)）：角色菜单 → `Ctrl+K` → 首次 `Esc` 后 `commandPalette = false`、`roleMenu = true`；二次 `Esc` 后 `roleMenu = false`、`focusOnRoleTrigger = true`。
- **B-01 实机**（[r2-02-b01-draft-preserved-dark.png](r2-02-b01-draft-preserved-dark.png)）：发送 `old` 拦截 POST → `Ctrl+4` 卸载流 → `Ctrl+2` 重挂 → 输入 `NEW MUST KEEP` → 放行旧 POST 返回 `201` → 输入框仍完整保留 `NEW MUST KEEP`。
- **B-05 实机**（[r2-03-b05-pending-queue-stop-confirm-dark.png](r2-03-b05-pending-queue-stop-confirm-dark.png)）：运行中发出 `/queue` 并在回执前点击「停止」，等待弹窗入场动画完成后实拍确认框明示「当前有排队请求尚未回执……可能清空待发队列中的消息」，点击「取消」后 `abortCount = 0`。
- **边界复核补强（71 suites / 295 tests）**：修复 `CenterEditorialStream.tsx` 失败回合「重试」按钮漏传 `{ clearDraftOnSuccess: false }` 导致清空输入框新草稿的回归；隔离 `UnifiedComposer` 停止确认弹窗错误态避免历史发送失败冒充停止失败，均已补入 `step2b1-composer.test.tsx`。

---

## 四、未测项透明声明

1. **后台运行与停滞入口的停止确认（B-05 另一半）**：归属 `2B-3`（`SteerInline.tsx`），将在本批 `2B-3` 复用 `resolveChannelQueueKnowledge` 完整修复并复验。
2. **系统中文输入法候选窗与 macOS 宿主机快捷键**：仅使用 DOM `isComposing`/`keyCode=229` 与 Windows `Ctrl` 键验证。

---

GATE: PASS
PROOF: probe-2b1-r2.json
PROOF: r2-01-b09-after-first-esc-dark.png
PROOF: r2-02-b01-draft-preserved-dark.png
PROOF: r2-03-b05-pending-queue-stop-confirm-dark.png
PROOF: probe-2b1.json
PROOF: 01-empty-dark.png
PROOF: 02-empty-light.png
PROOF: 03-running-actions-dark.png
PROOF: 04-stop-confirm-dark.png
PROOF: 05-narrow-1023-long-name-dark.png
