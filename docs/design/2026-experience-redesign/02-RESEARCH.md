# 02 · 竞品与灵感研究：我从他们身上抄什么、躲什么

> 方法：全网检索 + 精读官方文档/深度评测/设计复盘，重点看**多智能体编排、回合可读性、Diff 验收、边界与信任、在场感**五个维度。所有引用均给 URL，可复核。
> 立场：**抄结构，不抄皮。** 我们要的是"别人验证过的交互骨架"，外观必须长出自己的观点。

---

## A. 同类产品（多智能体 / agent 指挥台）

### A1. OpenAI Codex 桌面应用 —— "为并行而生"的工作台
来源：[推出 Codex 应用（OpenAI 官方）](https://openai.com/zh-Hans-CN/index/introducing-the-codex-app/) · [Codex 桌面客户端最全使用教程](https://ld.ac.cn/posts/codex-desktop-app-guide/) · [Codex Handbook: Diffs, comments, and review](https://codexhandbook.com/en/guide/desktop-app/diffs-comments-and-review/) · [Why I Mostly Switched From Claude Code to the Codex Desktop App](https://mldangelo.com/writing/why-i-mostly-switched-from-claude-code-to-codex-desktop-app/)

**值得抄的结构**
- **左侧是指挥中心**：New chat / Quick chat（不落项目上下文的快问快答）/ Plugins / Scheduled / **Pinned** / Projects→Threads / Settings。**"置顶"是给"常驻任务"用的**（盯 PR、周报流水线），不是给"最近用的"用的。
- **输入框 = 三个决策**：权限档位（Read only / Ask for approval / Full access）、模型、推理力度。**发送前你就知道边界在哪。**
- **执行位置在输入框下方**：Local / Worktree / Cloud，用"视觉上很安静的文字"承载"后果很大的选择"（这条被 HCI 观察者批评为"新手可能不知道自己在选什么"——**我们抄的时候要加一句后果说明**）。
- **线程内的监工行**：`Thought 7s` / `Explored 2 files` / `Edited hero.tsx +16 -6`，每行可点开看细节。"过程可见但默认收起"。
- **Worktree 是镇店之宝**：detached HEAD、15 个上限 + 删除前快照、**Hand off → Local**（把成果接回前台）、`.worktreeinclude` 白名单、**Create branch here**。
- **边界监督 > 过程监督**（[人人都是产品经理](https://www.woshipm.com/ai/6386698.html) 的总结很准）："不是让你审每一步，而是先把边界画出来。边界内 AI 自己干，边界外停下来问你。"
- **验收三件套**：Review 面板可**逐行评论**、可选**部分暂存 / revert / commit / push**；`/review` 再叫一个独立 reviewer 复看。
- **手机 Remote**：远程审批命令、看 diff。**"排队中午的活，下午到工位直接 review"是这类产品的正确用法。**

**要躲的**
- Codex 的 Enter 语义换过（先 queue 后 steer）——**默认值必须跟模型能力走**，且要在 UI 上把"排队 / 插话"两种状态画清楚。
- 执行位置选择"太安静"，新手不知道后果（见 [HCI Observatory](https://icey000.github.io/blog/hci-observatory/codex/)）。

### A2. Google Antigravity 2.0 —— "没有 IDE 的 agent 指挥台"
来源：[Introducing Google Antigravity 2.0](https://antigravity.google/blog/introducing-google-antigravity-2/) · [Side panel & Overview panel 文档](https://antigravity.google/docs/side-panel/) · [Artifacts 文档](https://antigravity.google/docs/artifacts/) · [IO 2026 功能深潜](https://antigravity.google/blog/google-io-2026-feature-deep-dive/) · [和 Antigravity 的 30 多天（少数派）](https://pwa.sspai.com/post/104769)

**值得抄的结构**
- **Overview 面板（每个会话右上）**：四行入口 `Review(+N -M) / Files / Terminal / Plugins`，下面是**本会话产出物分组**：`Subagents`、`Background Tasks`、`Goals`、`Documents`、`Artifacts`、`Links`、`Modified Files`、`Uploads`。**空分组不显示，每组最多 4 条，其余折叠成 See all；运行中的永远排前面。** —— 这就是"把会话当成一个产出物集合"，而不是"一堆消息"。
- **Artifact 是一等公民**：实现计划、walkthrough、diff、架构图、浏览器录屏。**你可以直接在 artifact 上写反馈来 steer agent**，而不是只能回聊天框。
- **侧栏是标签页系统**：预览标签（斜体名字，下一次打开替换它）、双击固定、拖拽排序、Cmd+T 新标签、Cmd+Shift+M 最大化面板、**分屏（Cmd+D / Cmd+Shift+D）**。
- **"不点开标签就能看全貌"**：官方重设计的原话是 *"You should not have to click through tabs to know what's happening."*
- **项目 ≠ 仓库**：一个 project 可以对应多个文件夹，并有自己的 agent 设置与权限。
- **`/goal`、`/grill-me`、`/schedule`**：把"跑到完成"、"先反过来问我"、"定时"变成**斜杠命令**——比在输入框里解释"你能不能……"快得多。
- **语音实时转写**（不是录音后上传）。

**要躲的**
- 早期批评很集中：**成本不可见**、**没有一键全部 accept**、**任务会中途冻结**、**规则/语言指令不被遵守**（[Gareth Paul Jones](https://garethpaul.com/writing/google-antigravity-ide-review)、[LINUX DO](https://linux.do/t/topic/1185896)）。→ 我们的"额度/并发/边界"必须在主界面可见；批量接受/丢弃必须存在。

### A3. Claude Code 桌面端 —— "many things in flight, you in the orchestrator seat"
来源：[The New Stack](https://thenewstack.io/claude-code-desktop-redesign/) · [UX Planet 评测](https://uxplanet.org/new-claude-code-desktop-app-77d198553e9a) · [Very Good Ventures 上手](https://verygood.ventures/blog/claude-code-desktop-hands-on-review/) · [Claude's Desktop App: A UX That Needs Work](https://howtospeakdata.substack.com/p/claudes-desktop-app-a-ux-that-needs) · [Why Claude keeps moving its navigation](https://renatocoutinho.vercel.app/thinking/why-claude-keeps-moving-its-navigation/)

**值得抄的结构**
- **侧栏管所有 active / recent sessions**，可按**状态 / 项目 / 环境**筛选——"我在指挥"而不是"我在聊天"。
- **Side chat（⌘/Ctrl+;）**：**知道主上下文，但不打断正在跑的 agent**。这是"我想问一句但不想改它的活"的最佳答案。
- **面板可重排**（Preview / Plan / Diff / Tasks / Terminal），**diff viewer 为大改动集重写**。
- **集成终端 + 应用内文件编辑器 + 打开 HTML/PDF**。

**要躲的（反面教材，很贵的那种）**
- **导航语义混乱**："哪些面板是显示/隐藏，哪些是展开/折叠？为什么 Chat 和 Code 是两个按钮而 Design 在列表里？为什么相似意图的按钮散落在多处？"——[这篇](https://howtospeakdata.substack.com/p/claudes-desktop-app-a-ux-that-needs) 值得逐条读。
- **同一个导航一年改四次**（[Renato Coutinho](https://renatocoutinho.vercel.app/thinking/why-claude-keeps-moving-its-navigation/)）：**IA 必须是可长期演进的模型，不能靠"再加一个按钮"。**
- Reddit 上对新桌面端的骂声集中在"要点三次才到目的地""本地和云端会话混在一起分不清"。

### A4. Cursor / Devin / Aider / Cody（单点极致）
来源：[Best AI coding agent UX examples in 2026](https://www.aydesign.ai/blog/best-ai-coding-agent-ux-examples-2026)

- **Cursor**：**diff 就是对话**。每个 hunk 可 accept / reject / 改写；agent 永不静默改文件。
- **Claude Code（终端）**：plan mode 先出书面计划；**实时 todo 列表**；工具调用是可折叠块且**参数可见**；首次权限提示后记住。
- **Devin**：**会话可回放**（像视频一样 scrub）；knowledge cards 沉淀教训；异步交付 PR。
- **Aider**：**每一次改动都是一个 commit**——git 就是信任机制，没有 accept/reject UI 也能回滚。
- **Cody**：每条回答都带**出处引用**（文件 / 仓库 / commit）。

> 我们要组合的是：**Codex 的并行与边界 + Antigravity 的产出物与 Overview + Claude Code 的"指挥官座位"与 side chat + Cursor 的 hunk 级接受 + Aider 的"git 即回滚" + Devin 的可回放**。

### A5. 编排类小工具（它们证明了"看板/工位"是刚需）
来源：[Conductor / Claude Squad / Vibe Kanban 对比](https://gitta.io/guides/parallel-coding-agent-tools) · [9 个开源编排器](https://www.augmentcode.com/tools/open-source-agent-orchestrators) · [Sculptor vs Vibe Kanban](https://faun.dev/toolbox/sculptor-vs-vibe-kanban/)

- **Vibe Kanban**：任务=卡片，工作区=分支+终端+dev server；**"Review code changes / Comment on AI generated code"** 是一等操作。
- **Conductor**：worktree 隔离 + 任务认领（避免两个 agent 抢同一件活）+ **"Review action: 让另一个 agent 审 diff"**。
- **Claude Squad**：tmux + worktree + TUI，**"四个任务同时跑，不用开四个窗口"**。
- **Sculptor（Imbue）**：并行 agent + 隔离工作区，内置 Claude Code 与 Pi harness。

> 启示：**"多 agent 并行"这件事，用户心智模型是"工位/看板"，不是"聊天列表"。** 我们的主界面必须能一眼看到"几个在跑、谁卡住了、谁交付了"。

---

## B. 设计与craft（决定"惊艳"还是"slop"）

### B1. [LLM UI Smells & How to Avoid Them](https://gist.github.com/birep/bb865b2799d3f86d55fde62d7911afbb)
> "如果一个设计选择只是为了宣布'作者会做这个'，删掉它。"

- **Motivated Move**：每个动效/渐变/边框必须传达状态或层级，否则是噪音。
- **Context Leakage**：UI 文案里出现后端/架构/提示词痕迹 —— **正是我们 P0-2 的病**（`[Planner Wakeup]…`、`Planner MCP phase complete`）。
- **Pulsing badges & fake telemetry**：常驻状态不要徽章；**只有"例外状态"才配徽章**。
- **Monospace eyebrows**：`v4`、`#`、`01 // OVERVIEW` 这类"战术家具"是 cargo-cult。
- **Second-order tasteful AI trap**：为了躲紫色渐变而过度校正到"燕麦色 + 衬线 + 陶土色"——**这本身也成了统计平均**。→ 我们不做"性冷淡极简"，也不做"复古纸感"，而是做**有结构、有信号色、有在场感的工作台**。
- **不要靠颜色单独表达状态**（WCAG 1.4.1）；徽章要用图标/形状辅助。

### B2. [Xyne Code：为桌面 coding agent 设计对话层](https://judhajitdebnath.in/work/xyne-code)（本轮最重要的一篇）
> "Agent 的时间很便宜，你的注意力很贵。所以每个决定只回答一个问题：**这件事现在需要人的判断吗？需要就清楚地问；不需要就一键可达且不挡路。**"

可直接落地的 8 条：
1. **单位是"回合"不是"消息"**：一次请求 → 几分钟的思考/读/改/测 → 回复。全摊开没人读，全藏起来没人信。
2. **进度做完就折叠**：`正在读取 4 个文件、2 次搜索` → `已读取 4 个文件、2 次搜索`。**时态变化就是状态。**
3. **输入框在空窗口时居中，对话开始后沉到底部**；project / machine / branch 直接坐在输入框上。
4. **线程留摘要，面板留证据**：改文件不写散文，发**卡片**（文件名、+N -M、Undo、Review）；面板默认关闭，打开时**挤窄线程而不是盖住它**。
5. **计划不进对话**：plan mode 的 checklist **停靠在输入框上方**并原地更新（已完成划掉、当前在转、其余等待）——因为消息会滚走，计划必须一直在。
6. **边跑边打字**：**Enter 排队（可见"未发送"），⌘Enter 立即插话**；agent 工作时发送按钮变成 Stop；被中止的回合要说明"做到哪一步、改了什么/没改什么"。
7. **在场感只有三态**：脉冲=在干；灰点=干完；**红点=在等你**。**只有红点允许打断你**（dock 徽章/系统通知）。
8. **可度量的目标**（他们敢把阈值写在前面）：fold 重开率 < 20%；审批响应中位数 < 2 分钟；revert 率 < 10%；北极星 = **"每单位注意力的保留改动数"**。

### B3. [Codex: making agent work legible（HCI Observatory）](https://icey000.github.io/blog/hci-observatory/codex/)
> 评判一个 AI 编程界面的三个问题：**工作发生在哪、变了什么、下一步该做什么。**

- 提出的改进原型：**任务验收条（task review strip）**——工作位置、约定范围、触碰的文件、**尚未完成的检查**，以及"恢复选项必须说明它能恢复什么、不能恢复什么"。
- 关键提醒：**"活动 ≠ 完成"**：忙碌的对话不等于需求被满足；**"改动计数"邀请检查，但不解释改动**。

### B4. 通用 agentic UI 共识（多篇交叉验证）
来源：[Agent UX is not chatbot UX](https://dev.to/victor_desg/agent-ux-is-not-chatbot-ux-and-most-teams-in-2026-ship-them-as-if-they-were-23bi) · [The agent is not the user](https://thomasjankowski.com/writing/agent-is-not-the-user-stop-building-uis-that-pretend/) · [Agentic UI Patterns 2026](https://www.maviklabs.com/blog/agentic-ui-patterns-2026) · [UI Design for Agents](https://jacar.es/en/ui-design-for-agents-principles-were-starting-to-understand/)

- **Chat 只是外壳之一**。Agent 的产出是**世界的状态变化**，不是文本。
- 用户必须能：**在动作发生前看到将要发生什么并能阻止**；**几小时后回来能重建发生了什么，而不必翻聊天记录**。
- 反复出现的三个失败症状：**不知道 agent 还在不在干**（于是乱按停止）；**跑完不知道改了哪些文件、跑了哪些命令**；**不知道花了多少钱**。

---

## C. 结论：我们要把什么"合流"进 agent-delegate

| 我们的问题 | 借谁的骨架 |
| :-- | :-- |
| 多智能体不可感知 | Antigravity Overview 面板 + Conductor/Vibe Kanban 的"工位/看板"心智 + Xyne 的三态在场感 |
| 回合太吵/太静 | Xyne 的"做完即折叠 + 时态即状态" + Codex 的监工行 |
| 计划卡信息不足、会被滚走 | Xyne 的"计划停靠输入框上方" + Antigravity 的 artifact 反馈 + Claude Code 的 todo |
| 验收断裂（P0） | Cursor 的 hunk 级 accept/reject + Codex 的逐行评论与部分暂存 + Aider 的 git 即回滚 + HCI 的"任务验收条" |
| 边界/信任不可见 | Codex 的"边界监督"与权限三档 + HCI 的"工作位置/范围/未完成检查" |
| 系统文本泄漏 | LLM UI Smells 的 Context Leakage 清单（建立"什么不许进对话流"的硬规则） |
| 导航会越加越乱 | Claude 桌面端的反面教训 + Antigravity 的"标签页 + Overview"模型（可扩展，不靠堆按钮） |
| 不知道花了多少 | Antigravity 被骂的"成本不可见" + 通用共识 |
| 想问一句但不想打断 | Claude Code 的 side chat（⌘;） |
| 回来不知道发生了什么 | Devin 的会话回放 + Xyne 的"红点才打断" + 我们自己的"夜间简报" |

**下一步** → `03-DESIGN-V1.md`：把这些骨架合成一套有自己观点的设计方案 + 可交互原型。
