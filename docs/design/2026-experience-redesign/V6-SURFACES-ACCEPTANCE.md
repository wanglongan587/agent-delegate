# 二级工作表面实测与修复记录

本轮对照[二级工作表面规范](V6-SURFACES-SPEC.md)、[指定原型](prototype/dist/Agent-Delegate.html?proto=0)、当前构建与真实交互，覆盖左侧导航、收件箱、证据台、圆桌、记忆与规则、设置六处工作面。基线为 `origin/main` 的 `02c7fb62d4c69ebbca8224c7711f17f07dd51966`，修改后为该提交加 `docs/prototype-parity` 工作树中的本轮变更。

浏览器证据在 Windows 上采集，使用 Playwright 管理的 Chromium `159.0.8154.113`，缩放 100%，DPR 1。六个工作面在浅色主题均测 `1440 × 900`、`1100 × 800`、`900 × 800`、`390 × 844`，并以 `1440 × 900` 各走一遍深色主题，共得到 30 条布局读数。桌面复核另用 Tauri 调试构建和 WebView2 `159.0.4402.78`。所有测量取最终生效的 CSS px，机器读数在 [metrics.json](evidence/surfaces-parity/metrics.json)，修改前后截图与布局尺寸分别在 [before](evidence/surfaces-parity/before/sizes.json) 与 [after](evidence/surfaces-parity/after/sizes.json)，原型读数在 [measurements.json](evidence/surfaces-parity/prototype/measurements.json)。

## 先看修改前后

下表是 1440 × 900 的主对照。其他宽度、窄屏状态和交互证据在各页继续列出。

| 工作表面 | 修改前 Web | 修改后 Web | 对照原型或来源 |
| --- | --- | --- | --- |
| 左侧导航与线程 | [修改前](evidence/surfaces-parity/before/inbox-1440.png) | [修改后](evidence/surfaces-parity/after/inbox-1440.png) | [原型](evidence/surfaces-parity/prototype/inbox-1440.png) |
| 证据台 | [修改前](evidence/surfaces-parity/before/bench-1440.png) | [修改后](evidence/surfaces-parity/after/bench-1440.png)、[产物](evidence/surfaces-parity/after/bench-artifacts-1440.png) | [原型圆桌入口](evidence/surfaces-parity/prototype/room-1440.png)、[原型样式](prototype/presence.css) |
| 圆桌 | [修改前](evidence/surfaces-parity/before/room-1440.png) | [修改后](evidence/surfaces-parity/after/room-1440.png) | [原型](evidence/surfaces-parity/prototype/room-1440.png) |
| 记忆与规则 | [修改前](evidence/surfaces-parity/before/memory-1440.png) | [修改后](evidence/surfaces-parity/after/memory-1440.png)、[展开审计说明](evidence/surfaces-parity/after/memory-audit-open-1440.png)、[编辑态](evidence/surfaces-parity/after/memory-edit-1440.png) | [原型](evidence/surfaces-parity/prototype/memory-1440.png) |
| 设置 | [修改前](evidence/surfaces-parity/before/settings-1440.png) | [修改后](evidence/surfaces-parity/after/settings-1440.png)、[引擎分类](evidence/surfaces-parity/after/settings-engines-1440.png)、[通用](evidence/surfaces-parity/after/general-1440.png) | [原型](evidence/surfaces-parity/prototype/settings-1440.png) |

## 左侧导航与线程

产品保留桌面侧栏 `260px`，紧凑桌面 `232px`。原型按 `clamp(226px, 17.6vw, 268px)` 计算，在相同视口为 `253.44px` 和 `226px`，属于外壳保留差异。实际问题是统一表面按钮与线程行的左轨、选中态字重和操作簇净空。

| 项目 | 修改前 | 修改后 | 原型或规范目标 |
| --- | --- | --- | --- |
| 表面按钮左缘 | `1440` / `1100` 均为 `21px` | 均为 `15px` | 原型为 `15px`，规范 N1.1 |
| 线程行左缘 | `1440` / `1100` 均为 `21px` | 均为 `15px` | 与表面按钮共用左轨 |
| 当前线程标题 | 额外设置 `font-weight: 600` | 计算字重 `400` | 选中由表面色、细描边和在场标记表达 |
| 操作簇定位 | `right: 10px` | `right: 8px` | 三按钮常规行预留 `82px`，置顶单按钮行预留 `32px` |
| 悬停净空 | 常规规则曾被后加载样式压到 `78px` | 常规行 computed `padding-right: 82px`，临时级联探针量得标题与操作簇 `+2px` | 真实页的短标题会留下更大自然空白，断言按 `gap > 0` 验证 |
| 选中态与分隔 | 外内边距造成整体右移 `6px` | `.v6-surfaces` 与 `.thread-row` 水平外内边距归零，分隔线收至 `13px 6px 4px`，内距 `22px 0 4px` | 与原型同轨，避免底灰“耳朵” |

左侧导航证据覆盖 [1440](evidence/surfaces-parity/after/inbox-1440.png)、[1100](evidence/surfaces-parity/after/inbox-1100.png)、[900](evidence/surfaces-parity/after/inbox-900.png)、[390](evidence/surfaces-parity/after/inbox-390.png) 和 [暗色 1440](evidence/surfaces-parity/after/inbox-dark-1440.png)。五处页面级横向溢出均为 `0`。`Mod+1/2/3/4`、`Mod+K`、抽屉和未保存草稿保护沿用已有自动化回归，本轮没有改变业务入口。

## 收件箱

收件箱在桌面保持双栏，`@container desk` 按容器而非窗口计算断点。修改前，1100 宽度下的票据列为 `276px`，390 下的决策标题为 `29px`，选择与焦点同步、单列滚动定位没有浏览器验收断言。

| 项目 | 修改前 | 修改后 | 原型 |
| --- | --- | --- | --- |
| 1440 票据列与票据 | 宽 `359px`、高 `80px` | 宽 `358.98px`、高 `80px` | 宽 `361.14px`、高 `80px`，见 [1440](evidence/surfaces-parity/prototype/inbox-1440.png) |
| 1100 票据列 | `276px`，低于规范下限 | 固定 `285px`，与原型一致 | `285px`，见 [1100](evidence/surfaces-parity/prototype/inbox-1100.png) |
| 390 队列 | 决策卡标题 `29px` | 原生选择器 `366 × 44px`，决策标题 `20px` | 决策标题 `28px`，产品为触控与容量保留 `20px` 容器规则 |
| 390 决策底栏 | 主按钮高 `44px`，但缺少整体触控与换行验收 | 底栏按钮计算高 `44px` | 原型 [390](evidence/surfaces-parity/prototype/inbox-390.png)；产品按规范 N2.3 |
| 票据状态 | 基础静态边框 | 悬停边框 `rgb(104, 113, 127)`，按下 transform `scale(.985)` | 对应规范 N2.2 |
| 桌面方向键 | 只改选中项 | `ArrowDown` 同时改变选中项与焦点，实测二者指向同一票据 | 方向键在可见分类内循环并移动焦点 |
| 单列下拉 | 未保证决策区进入视口 | `800 × 600` 下选择后 `.desk-scroll.scrollTop` 从 `0` 到 `44`，焦点仍为 `SELECT`，决策卡底边 `599.625px` 位于该滚动视口 | 按 `.desk` 容器宽度 `<=760px` 判定，不让下拉丢焦点 |

最终网页见 [1440](evidence/surfaces-parity/after/inbox-1440.png)、[1100](evidence/surfaces-parity/after/inbox-1100.png)、[900](evidence/surfaces-parity/after/inbox-900.png)、[390](evidence/surfaces-parity/after/inbox-390.png) 和 [暗色 1440](evidence/surfaces-parity/after/inbox-dark-1440.png)。默认 1440 下 `desk` 宽 `1190px` 上限内的四栏关系保持，1100 下风险区间距 `12px`、权限插画占 `25%`、运行中 Agent 最小宽 `100px`，来源隐藏并把时间推到右侧。所有已测浅色与暗色宽度横向溢出均为 `0`。

交互脚本还验证如下边界：

- 分类切换、排序与处理完成后的选中推进保持队列和详情同源。
- 桌面 `↑` / `↓` 用 `focus({ preventScroll: true })` 移动焦点，列表不被浏览器默认行为额外滚动。
- 单列下原生选择器保留焦点，只把决策卡用 `scrollIntoView({ block: 'nearest' })` 移到最近可见位置。
- 对话框、命令面板、输入控件、修饰键组合和 IME 组字仍被队列快捷键排除。
- 409 / 410、复制失败和确认取消沿用已有回归，本轮没有扩大业务动作。

## 证据台

证据台生产入口仍是 `RightWorkbench` 五页签。圆桌原型只展示“产物”，产品保留 `计划 / 变更 / 文件 / 终端 / 产物`，由 `wave-a-p0.test.tsx` 约束，不能据整图相似度删签。右侧栏宽 `460px`，`1024–1319px` 为 `390px`，也是产品外壳保留项。

| 项目 | 修改前 | 修改后 | 原型或产品保留 |
| --- | --- | --- | --- |
| 页签下划线与分隔 | `bottom: 0`，停在页签底边 | `bottom: -1px`、高 `2px`，与 1px 分隔线重合 | 原型 [圆桌入口](evidence/surfaces-parity/prototype/room-1440.png) 与 [证据台样式](prototype/presence.css)；产品圆角遵守 `--r-2xs: 4px` |
| 页签几何 | 桌面 `48 × 34px`，窄屏被压为 `32px` 高、左右 `8px` | `1440`、`900`、`390` 均保持 `34px` 高、左右内距 `10px` | 规范 N3.2 |
| 关闭按钮 | 依赖通用按钮尺寸 | `32 × 30px` | 实测见 `bench-1440` 与 `bench-390` |
| 产物卡 | 内距 `12px 14px`，说明行高 `1.6` | 内距 `12px`，说明行高 `1.55`，计算为 `20.15px` | [产物截图](evidence/surfaces-parity/after/bench-artifacts-1440.png) |
| 窄屏面板 | 需保留中栏与右栏 | `900` 与 `390` 均切换为全宽证据面板，`#diff-pane` 宽分别为 `900px`、`390px` | 产品按窄屏优先保证代码和操作宽度 |
| 键盘切换 | 页签是否同步焦点未验 | `ArrowRight` 从 `changes` 切到 `files`，`aria-selected` 与焦点一致 | 规范 N3.3 |

证据覆盖 [1440](evidence/surfaces-parity/after/bench-1440.png)、[1100](evidence/surfaces-parity/after/bench-1100.png)、[900](evidence/surfaces-parity/after/bench-900.png)、[390](evidence/surfaces-parity/after/bench-390.png)、[产物 1440](evidence/surfaces-parity/after/bench-artifacts-1440.png) 和 [暗色 1440](evidence/surfaces-parity/after/bench-dark-1440.png)。

在 `1440` 与 `1100` 的分栏初始状态，中栏任务内容高于可视高度，`#center-stream` 的 `scrollTop` 为 `0`，`scrollHeight / clientHeight` 分别为 `751 / 673` 和 `801 / 575`。这是可滚动视口的正常首屏裁切。消息区保留底部留白 `42px`，交付卡位于 `#center-stream` 滚动容器内，PlanDock 是其后的独立布局兄弟节点，没有固定覆盖层。`900` 与 `390` 全宽证据模式不再渲染中栏交付卡与 PlanDock。

## 圆桌

修改前，圆桌内用户消息仍沿用单人线程的右对齐气泡，与 Agent 不在同一发言轨。修改后，圆桌用户消息复用 `v6-speech-layout`，单人线程仍保留右对齐 `78%` 气泡。

| 项目 | 修改前 | 修改后 | 原型或规范目标 |
| --- | --- | --- | --- |
| 圆桌用户消息 | `.turn-entry--user` 右对齐气泡 | `.turn-entry--user.turn-entry--room-user` 进入 `810px` 发言轨 | 原型声明在最终层叠后为 `28px` 列与 `14px` 间距，不取较早的 `30px / 12px` |
| 徽标 | 无轨道徽标 | “我”，尺寸 `25 × 25px` | 规范 N4.1 |
| 轨道列与间距 | 随自动列宽变化 | `28px minmax(0, 1fr)`，1440 计算列距 `14px` | 1440 用户发言轨宽 `810px` |
| 署名行 | 仅右侧“你” | 结构化署名“你”，桌面组内行距 `12px` | 与 Agent 发言同轨 |
| 悬停工具条 | 文字设为左对齐，但绝对定位仍靠 `right: 0` | 以发言轨徽标列和列距计算 `left: 42px`，`right: auto`；窄屏为 `left: 36px` | 实测工具条左缘与 `.v6-speech-body` 均为 `x=487px`，差值 `0px` |
| 390 阅读宽度 | 消息仍为气泡 | 发言轨宽 `346px`，列距 `8px`，署名行距 `7px` | 命中 `reading <= 580px` 容器规则 |
| 流式插话 | 普通用户气泡 | 与已持久用户消息共用圆桌轨道结构 | 避免运行前后布局跳变 |

网页证据见 [1440](evidence/surfaces-parity/after/room-1440.png)、[1100](evidence/surfaces-parity/after/room-1100.png)、[900](evidence/surfaces-parity/after/room-900.png)、[390](evidence/surfaces-parity/after/room-390.png) 和 [暗色 1440](evidence/surfaces-parity/after/room-dark-1440.png)，原型对照见 [1440](evidence/surfaces-parity/prototype/room-1440.png)、[1100](evidence/surfaces-parity/prototype/room-1100.png)、[390](evidence/surfaces-parity/prototype/room-390.png)。

本轮没有伪造后端尚不能提供的字段：

- 角色级 `defaultStance` 有可靠来源，可以显示。逐条 `stance / rebuttal / 回避` 没有稳定的消息级字段。
- 房间级 `stopped` 没有持久化房间状态。
- 历史消息徽标没有保存发言时的 monogram 快照，当前按角色或名称回退。
- 需求卡支持结构化字段，但 `agreedDecisions`、`excludedScope` 等可能没有可靠转录来源，空值必须保持诚实。
- 生产产物入口为 `RightWorkbench -> EvidenceArtifactsTab` 与流内 `RoomRequirementCard`。`RoomProductsPanel` 有组件测试，尚未接入生产渲染。

## 记忆与规则

产品保留左栏，内容列最大宽 `880px`。原型 `.deck` 的最大宽为 `1080px`，1440 下原型内容列实测 `1080px`，这是保留的产品阅读宽度。

| 项目 | 修改前 | 修改后 | 原型或规范目标 |
| --- | --- | --- | --- |
| 页标题 | 使用通用标题 token，字重未固定 | `--fs-title: 22px`、`700`、行高 `33px`、字距 `-0.33px` | 原型标题高 `33px`，规范 N5.1 固定产品字重与字距 |
| 1440 内容列 | `880px` | `880px` | 原型 `1080px`，保留 `200px` 差额 |
| 记忆卡 | 圆角沿用通用卡片 | 内距 `14px 16px`、圆角 `14px`、纸面阴影 | 原型 `.rule` 为 `14px 16px` 与 `14px` 圆角 |
| 审计字段说明 | 常驻段落占用正文 | `<details>` 默认 `open=false`，说明节点仍在 DOM，展开后仍为 `39px` 高 | 保留 `#assets-audit-note` 与 truth boundary，减少首屏噪声 |
| 重复来源 chip | 标题已有“工作区记忆 · …”时再显示同名 chip | 首个普通记忆卡 chip 数为 `0` | 标题已表达来源时不重复 |
| 1440 顶栏左距 | 空工具容器作为 flex item 额外占 `8px`，面包屑 `x=332px` | 宽屏侧栏展开且无工具时不渲染容器，面包屑 `x=324px` | 记忆页可见项为侧栏切换按钮、面包屑和返回按钮 |
| 390 顶栏 | 长工作区名被视口硬裁切 | 顶栏高 `91px`，标题与工作区名收口，工作区 `clientWidth 60 / scrollWidth 113` 且 `text-overflow: ellipsis` | [390 原型](evidence/surfaces-parity/prototype/memory-390.png) 与产品顶栏保留项 |
| 390 复制路径 | 按钮被压缩成两行 | 按钮 `82 × 23.5px`，文字单行；不足空间时整按钮换行 | 规范 N5.3 |
| 编辑态 | 已有编辑器基础 | 点击后 textarea 可见，`aria-label="编辑 工作区记忆 · Aurora Notes"` | [编辑截图](evidence/surfaces-parity/after/memory-edit-1440.png) |

证据见 [1440](evidence/surfaces-parity/after/memory-1440.png)、[1100](evidence/surfaces-parity/after/memory-1100.png)、[900](evidence/surfaces-parity/after/memory-900.png)、[390](evidence/surfaces-parity/after/memory-390.png)、[暗色 1440](evidence/surfaces-parity/after/memory-dark-1440.png)、[展开审计说明](evidence/surfaces-parity/after/memory-audit-open-1440.png) 和 [编辑态](evidence/surfaces-parity/after/memory-edit-1440.png)。所有页面级 `overflowX` 均为 `0`。

## 设置

设置隐藏应用侧栏并继续使用 `Esc 返回`。原型在 `<=1023px` 转单列或横排；产品按可用空间保留 `200px` 分类列、`28px` 间距、总宽上限 `1000px`，在 `<=860px` 改横排分类，在 `<=520px` 把带真实状态胶囊的顶栏排成两行。

| 项目 | 修改前 | 修改后 | 原型或规范目标 |
| --- | --- | --- | --- |
| 顶栏搜索 | 只有图标和裸快捷键，设置页可发现性弱 | 带标签按钮，实测文本“搜索 Ctrl+K”，后续文案由 `formatModShortcut` 生成 | 原型 [1440](evidence/surfaces-parity/prototype/settings-1440.png) 的 ghost 搜索入口；Windows / macOS 分别显示 `Ctrl+K` / `⌘K` |
| 搜索交互 | 基础命令面板存在 | 点击后焦点为 `cmd-palette-input`，`Esc` 后关闭 | 首个 `Esc` 只关最上层 |
| 分类与正文 | `1440` 为 `200px` 栏、`28px` 栏距、`772px` 正文 | 1440 `200 / 28 / 772`，1100 `200 / 28 / 772`，900 仍为桌面分栏 | 原型 1440 为导航 `200px`、正文最大宽约 `690px`，产品内容上限约 `772px` |
| 分类标题 | `h2` 字号未固定 | `17px`，圆桌路径对应的分类栏可读 | 规范 N6.1 |
| 390 分类 | 顶栏与分类组合计较高 | 设置顶栏 `83px`、CSS grid 两行，分类横排 `182 × 34px` 并在顶栏下另起一行 | 原型 390 的分类从 `y=97px` 开始；产品用两行保留搜索与真实状态胶囊 |
| 390 键盘顺序 | 顶栏 DOM 为搜索／状态在前，与视觉首行“面包屑 + 返回”相反 | 紧凑布局按“面包屑、返回、搜索／状态”排列 DOM，视觉仍为两行；首个焦点是 `btn-stage-back`，下一项为搜索 | 焦点从视觉首行移动到第二行，不倒退 |
| 方向键 | 基础导航 | 从角色工坊切到通用后，`aria-selected` 与焦点均为 `settings-tab-general` | 分类键循环并移动焦点 |

证据见 [设置 1440](evidence/surfaces-parity/after/settings-1440.png)、[1100](evidence/surfaces-parity/after/settings-1100.png)、[900](evidence/surfaces-parity/after/settings-900.png)、[390](evidence/surfaces-parity/after/settings-390.png)、[引擎分类](evidence/surfaces-parity/after/settings-engines-1440.png)、[设置暗色 1440](evidence/surfaces-parity/after/settings-dark-1440.png)、[通用 1440](evidence/surfaces-parity/after/general-1440.png)、[通用 1100](evidence/surfaces-parity/after/general-1100.png)、[通用 900](evidence/surfaces-parity/after/general-900.png)、[通用 390](evidence/surfaces-parity/after/general-390.png) 和 [通用暗色 1440](evidence/surfaces-parity/after/general-dark-1440.png)。当前文案为“引擎 / 角色工坊 / 通用”。

## 浏览器断言与运行结果

[surfaces-parity.mjs](../../../tests/e2e-wave2/surfaces-parity.mjs) 在隔离 daemon、测试工作区与真实 React 构建上运行。最终一轮生成 34 张截图，30 条浅暗布局读数，页面级横向溢出全部为 `0`，`failures`、`pageErrors`、`consoleErrors` 均为空，交互断言 **34/34 通过**。结果保存在 [run.json](evidence/surfaces-parity/run.json)、[metrics.json](evidence/surfaces-parity/metrics.json) 与 [interactions.json](evidence/surfaces-parity/after/interactions.json)。

34 项浏览器断言分组如下：

- 整体与侧栏 5 项：所有宽度无横向溢出、表面按钮左缘、线程行左缘、选中线程保持 `400`、悬停操作簇净空。
- 收件箱 5 项：悬停描边、按下缩放、桌面方向键焦点、移动下拉焦点、单列下拉后滚动定位。
- 证据台 5 项：键盘切签焦点、桌面页签几何、窄屏页签几何、关闭按钮几何、产物卡内距与行高。
- 圆桌 5 项：用户消息使用发言轨、徽标尺寸、桌面间距、窄屏间距、悬停工具条与正文左缘对齐。
- 记忆与规则 6 项：`22px` 标题、卡片内距与圆角、审计说明默认收起、重复 chip 删除、宽屏空工具组不占位、窄屏复制路径保持单行。
- 设置 4 项：带标签搜索与平台快捷键、390 两行页头、移动焦点顺序匹配两行视觉、方向键切页与焦点。
- 设置搜索与记忆编辑 2 项：命令面板打开／聚焦／关闭、记忆编辑器按标题打开。
- 主题与采样矩阵 2 项：6 个暗色截面均命中 `data-theme="dark"`，六个工作面的浅色四宽度与暗色 1440 采样项齐全。

最终复测命令与结果：

```powershell
pnpm --filter @agent-delegate/web test
node tests/e2e-wave2/audit-parity-verify.mjs
node tests/e2e-wave2/thread-reading.mjs
$env:AD_READING_EVIDENCE = (Resolve-Path 'docs/design/2026-experience-redesign/evidence/thread-parity').Path
node node_modules/native.mjs
```

- Web 测试：**507 pass / 0 fail / 0 skipped**。
- `audit-parity-verify.mjs`：退出码 `0`，对话正文、思考工具、设置、Esc 边界和移动端溢出检查通过。
- `thread-reading.mjs`：输出 `Thread reading and interaction checks passed.`，1440 / 1280 / 390 的署名到正文、回合与段间距继续一致。
- 桌面：Tauri 调试构建、WebView2 `159.0.4402.78`，输出 `Tauri PASS`，1440 × 900 实测 `17` 的头部间距与 `27.59px` 正文行高。

## M3 走查脚本的基线边界

本轮没有修改 `tests/e2e-wave2/m3-roundtable-assets.mjs`，也没有把它的基线阻塞写成产品界面失败：

1. 默认运行约在第 417 行超时，原因是 fake Pi 未启用 RPC 能力认证。
2. 加 `FAKE_PI_RPC=1` 后约在第 436 行失败，原因是 fake Pi RPC 忽略 `replyText`，把上下文中的 `@Architect` 回显，导致路由误判。
3. 用临时外部 RPC 脚本可越过圆桌步骤，但脚本约在第 616 行等待旧文案“引擎管理”，后续还等待“智能体角色”。
4. 仅在临时兼容副本中把两个过时标签映射到当前 `#settings-tab-engines` / `#settings-tab-roster` 后，得到 `M3 E2E PASS: 127 assertions`。

第 4 条只证明旧流程可在兼容映射下继续走通，不能表述为未修改的原脚本已经通过。正式界面验收以本轮 [surfaces-parity.mjs](../../../tests/e2e-wave2/surfaces-parity.mjs)、Web 测试与桌面脚本为准。

## 仍需保留的边界

- 桌面外壳宽度是产品选择：侧栏 `260 / 232`、证据栏 `460 / 390`、记忆内容列 `880`。原型对应流式宽度不同，不应按整图尺寸误报为字体或间距误差。
- 证据台五固定页签、设置真实状态胶囊、角色工坊和引擎诊断是产品能力保留项。圆桌原型只演示“产物”，不能据此缩减生产入口。
- 设置窄屏切换点、记忆页顶栏和证据台全宽模式按产品扩展规范验收。原型截图只证明视觉方向和共用组件。
- 本轮验证基于隔离测试数据和 Chromium / WebView2。其他操作系统字体栅格化、系统缩放、真实引擎随机输出、跨设备授权流与剪贴板拒绝仍需各自环境复测。
- 本轮精确验证 1440 / 1100 / 900 / 390、800 宽单列收件箱交互和 1440 暗色；`760 / 761`、`860 / 861` 的一像素切换边界未进入截图矩阵，修改断点时应由现有布局单测和专项探针追加验证。
- `m3-roundtable-assets.mjs` 的过期文案和 fake Pi RPC 能力问题保留为独立测试维护事项，本轮没有用修改产品文案去迎合过期测试。
