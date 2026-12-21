# Agent Delegate 图标重构：Delegate Seal（静默委任印）议会共识

> 日期：2026-12-22  
> 范围：桌面应用图标、Windows EXE / NSIS 安装包、任务栏、系统托盘，以及应用内侧栏 / 空状态 / 首启品牌标记。  
> 结论：**8 位独立 subagent 经过 3 轮（独立研究 → 对抗质询 → 最终批准）达成 8/8 共识，选用 F1「Delegate Seal（静默委任印）」**，彻底淘汰旧版钴蓝 `#2563EB` + 白色 `AD` 双字母图标。静态品牌资产不含琥珀色，琥珀色继续只表示 Presence v6 的实时“需要你”状态。

最终多尺寸实拍（上排浅底 `#F2F4F6`，下排深底 `#0C0E12`，16/20/24/32/40/48/64/128/256px）：

![Delegate Seal 多尺寸实拍](evidence/icon-redesign/delegate-seal-sheet.png)

16/20/24/32px 与 32→16px 托盘像素放大：

![Delegate Seal 小尺寸像素实拍](evidence/icon-redesign/delegate-seal-zoom.png)

---

## 1. 为什么旧图标必须整体换掉

旧版由 `packages/desktop/scripts/generate-icons.mjs` 程序化生成：钴蓝 `#2563EB` 圆角方块 + 白色几何 `AD` 双字母 + 浅蓝内框 + 轻微纵向渐变。问题不是“再调一下蓝色”能解决的：

1. **语义错位**：`AD` 是首字母缩写，不表达委派、在场、多智能体协作或人工审批；用户第一眼更容易读成 Active Directory / 广告 / 管理后台。
2. **占用保留语义色**：`#2563EB` 与 Presence v6 的 verify 蓝 `#2F6BFF / #2B63F2` 几乎同色，而 v6 明确把蓝留给“审阅/验收”，把琥珀留给“需要你”。旧图标让产品在静止状态就看起来像“正在验收”。
3. **材质与界面脱节**：Presence v6 是低彩度纸墨中性色、细发丝边框、大留白、零渐变；旧图标是整套界面里最饱和、唯一带内框和渐变的“蓝色徽章”。
4. **品牌系统分裂**：侧栏 / 空状态已经是墨色圆角块 + 纸白抽象箭头-A；首启仍是黑底 `AD` 小方块；桌面/安装包/托盘又是钴蓝 `AD`。用户先看到蓝色 `AD`，进入产品却看到另一个标记。
5. **小尺寸与打包缺陷**：旧 ICO 只有 32/48/256 三个条目，没有 16/20/24；字母 `AD` 在 16px 下字腔和间距只剩亚像素，必然糊成白团。托盘还直接复用窗口默认图标，没有专用小尺寸母版。

---

## 2. 业界图标研究与模式结论

调研以官方品牌页、官方图标/ favicon 端点、官方 GitHub 与平台设计指南为准（浏览器重定向与 2026-12 当时状态已记录在议会材料中）。

| 产品 | 官方来源 | 图形 / 容器 / 色彩 / 材质 | 对 Agent Delegate 的启示 |
|---|---|---|---|
| Linear | https://linear.app/brand · https://linear.app/static/favicon.svg | 无字母；黑/近黑圆角块 + 被斜向条纹切开的圆；单色，品牌强调留白 | 纯单色 + 一个几何操作即可高级；品牌不是必须有彩色 |
| Raycast | https://www.raycast.com/press | 无字母；深色圆角块 + 珊瑚红 `#FF6363` 几何爆裂；扁平 | 深色底 + 一个克制亮色可高级；但永久暖色会与状态色冲突 |
| Warp | https://www.warp.dev/press | 无字母；纯黑圆角块 + 白色偏移窗格，极简实心 | 黑/深色底 + 白色粗几何是开发者工具常见语汇；必须靠轮廓差异取胜 |
| Cursor | https://cursor.com/brand | 无字母；暖白/深色底 + 2D/2.5D/3D 立方体；无彩色 | 暖中性纸/墨也能做高级 AI 工具图标；但立方体已成为 AI 编码套路 |
| Claude | https://claude.com/icon.svg | 无底块；暖橙 `#D97757` 手绘感不对称星芒 | 暖色 + 不对称有辨识度；但星芒/闪光已是 AI 陈词滥调，且暖色会抢占琥珀语义 |
| OpenAI / ChatGPT / Codex | https://openai.com/brand · https://openai.com/codex/ | 黑白自适应；六瓣 Blossom / Codex 共享父品牌标记 | 单色、无特效显高级；复杂互锁在 16px 容易糊，不适合多细节 |
| Windsurf → Devin Desktop | https://windsurf.com/brand · https://devin.ai | 深色块 + 白色六边形节点链（现为 Devin Desktop） | 节点/六边形网络是直接竞品已在用的母题，应主动避开 |
| Zed | https://zed.dev/brand | 无底块、透明；黑白/品牌蓝；Z 字折叠几何 | 字母可以高度风格化，但透明标记在复杂桌面背景上轮廓不稳 |
| VS Code | https://code.visualstudio.com/brand | 无底块透明；蓝白折叠丝带；多平面明暗 | 小尺寸靠 2–3 个大平面，不靠细线；但多蓝渐变与纸墨气质不合 |
| Obsidian | https://obsidian.md/brand | 深色底 + 紫色多面晶体；有材质/渐变 | 物理物象容易讲故事；但晶体细节在 16px 退化成色块 |
| Notion | https://www.notion.com/about | 白纸方块 + 黑色 N；透视立体 | 纸/墨物象可亲，但 3D 字母与扁平 Presence 不搭 |
| Superhuman | https://superhuman.com | 深酒红连续圆角块 + 负空间圆与箭头；扁平 | 暖暗中性 + 负空间可高级；但圆+上箭头与我们的 A/箭头有相邻风险 |
| Perplexity | https://www.perplexity.ai | 黑块 + 白色高密度几何徽记 | 黑白高对比成立，但细密线条在 16px 噪声大 |
| Figma / Slack | https://www.figma.com/press/ · https://slack.com/media-kit | 无底块；4–5 种高饱和扁平色拼成图形 | 多色是另一类“协作”语汇，与 Presence 克制纸墨相反 |
| Todoist | https://todoist.com | 红色满底 + 白色斜向 chevron 裁切 | 单一大胆几何能立住；高饱和色块不符合安静定位 |
| 平台指南 | https://learn.microsoft.com/en-us/windows/apps/design/style/iconography/app-icon-design · https://learn.microsoft.com/en-us/windows/apps/design/style/iconography/app-icon-construction · https://developer.apple.com/design/human-interface-guidelines/app-icons | Windows：少形状、避免排版文字、独特剪影、至少 3:1 非文本对比、提供 16/20/24/32/40/48/64 等精确尺寸；Apple：避免细线与小尺寸细节 | 需要真正的多尺寸母版，而不是把 256px 缩到 16px；品牌图标不应放字母 |

### 模式结论

- **最安静、最高级的一组**（Linear / Warp / Raycast / Cursor / Superhuman / Devin）都是**一个抽象剪影 + 中性深/浅底 + 极有限色彩**，没有一个使用双字母缩写。
- **两颗/多色/发光/AI 星芒/机器人/节点网络/霓虹渐变**已是拥挤的“AI 默认制服”；继续用这些只会让产品更像通用 AI 套壳。
- **最大空位**：在“多智能体委派 + 人工只在需要时介入”的本地工作台里，没有一个图标把“**工作始终在场，只有需要你时才发声**”做成克制的纸墨徽记。琥珀作为唯一打断色是 Agent Delegate 自己的语义资产，不应该装饰成永久品牌色。

---

## 3. 八人议会：第一轮独立提案与各自 3+ 条理由

> 第一轮每位成员独立研究并承诺一个方向，至少提出 3 条自己的理由；第二轮看到所有提案与真实渲染证伪后，彼此至少提出 3 条具体不同意，并重新投票。

### 3.1 Maya — 品牌识别策略师

**第一轮提案：Relay Point（墨块 + 纸白在场圆点 + 开放 A/上箭头）**。圆点是“你/在场”，A 是“被委派的团队”，中间留白是 handoff。

**自己的理由（4 条）**
1. 直接把产品已有的 8px 在场圆点升级为品牌符号，图标一眼讲出座右铭“活儿都在场，只有需要你时才叫你”。
2. 生产代码的侧栏/空状态已经是墨块 + 箭头-A，只需把旧的钴蓝 `AD` 和首启 `AD` 统一到这个家族，迁移面最小。
3. 只剩圆点 + A 两个实心形状，32px 可读，大尺寸可保持扁平无渐变的高级感。
4. 默认不把琥珀烘进图标，只在实时“需要你”状态翻转为琥珀，保护 Presence v6 的语义色纪律。

**第二轮具体不同意（6 条，摘录 4 条）**
1. 反对 Noor/Quiet Handoff：琥珀横杠是永久“需要你”信号，渲染成滑块/警告条，也违反静态品牌中性原则。
2. 反对 Aiko/INK A-ARROW：连接两段会抹掉侧栏箭头-A 最可识别的“交接缝隙”；多尺寸 ICO 是交付卫生，不是几何修正。
3. 反对 Tomas/Manicule 与 Rafael/Resting Relay：≤32px 退化为指针/插头/笔筒/薯条，无法承担 16–24px 托盘与任务栏。
4. 反对“一个 256px 母版缩到所有尺寸”（Sofia/Kenji 的简化表述）：≤24px 必须有单独光学校准；同时主动撤回自己的圆点，因为渲染测试中圆点读成通知/太阳且 ≤24px 消失。

**最终投票：F1 Delegate Seal（条件通过，红线性 84%/24% 后经多数意见接受 87.5%/25%）**

### 3.2 Kenji — 桌面图标工艺师

**第一轮提案：Quiet Tile（把侧栏两段式箭头-A 原样提升为桌面图标，墨纸双色，16/20px 单独实心 A 微缩版）**。

**自己的理由（5 条）**
1. 侧栏的“分离左斜杠 + 右侧带缺口人字”是已有产品资产，且能同时读成 A、前进箭头与委托勾选；双字母 `AD` 是文字，违反 Apple/Microsoft 不依赖排版字形的建议。
2. 只有“墨纸 + 几何箭头”能让 verify 蓝与 needs-you 琥珀继续稀缺；钴蓝品牌在静止态就抢了验收色。
3. 25% 圆角、87.5% 画布占比、3.5px 光学上提，使它在任务栏/桌面/托盘都有专门像素策略，而非把 256px 生缩。
4. 16/20px 的实心 A 微缩版解决旧 `AD` 亚像素字腔与内框糊化问题。
5. 侧栏、空状态、首启、EXE、安装包、托盘必须共用一套身份；当前“侧栏 A / 首启 AD / 图标 AD”三套并存是系统性错误。

**第二轮具体不同意（3+ 条）**
1. 反对 Noor 的琥珀横杠：静态状态色污染，≤24px 必然消失；handoff 应存在于两段几何之间，而不是亮色条。
2. 反对 Aiko 的“连成一块 + 纯字形托盘”：连体抹掉两段缝隙；无底块/无 rim 的托盘在某一类任务栏背景上会消失，正确做法是专用小尺寸 + 底块/ rim。
3. 反对仅“提升侧栏图标”而没有尺寸母版（Sofia/Elena 的初版）：真实 ≤24px 会糊；也反对 Maya 的圆点（通知/太阳误读）。

**最终投票：F1（87.5% 画布 / 25% 圆角 / ≤24 实心微缩版 / 每档 1px 内 rim）**

### 3.3 Noor — 行业基准研究员

**第一轮提案：Quiet Handoff（开放 A/箭头 + 分离的琥珀横杠）**，试图把“只有需要你时才完成 A”做成几何。

**自己的理由（5 条）**
1. 对 22 个官方图标实测：0 个使用双字母缩写；Linear/Raycast/Warp/Devin/Perplexity/Cursor/Superhuman/OpenAI/Replit 全部是单抽象剪影 + 中性底，旧 `AD` 是异类。
2. 基线实测：深色/近黑块 + 纸白字形 + 小面积亮色是当前高级区间；Linear 官方还明确要求留白。
3. 琥珀是当时未被同行占用的语义空位，可把 Presence v6 的“needs you”与座右铭绑定。
4. 以代号缩写为标志会随产品更名而脆弱（Windsurf→Devin、Cursor 品牌页文案变动、Arc 退场）；抽象箭头-A 更耐久。
5. 小面积强调色（Raycast 11.7%、Todoist 12.9%、Perplexity 14.5%）证明小色块可存活，只要不变成渐变。

**第二轮具体不同意（6 条，摘录 4 条）**
1. 反对 Tomas/Manicule：≤32px 只剩鼠标指针/插头/黑团，这是“插画”不是可安装图标。
2. 反对 Rafael/Resting Relay：三根斜胶囊读成笔筒/薯条，≤24px 融成条纹；抬高一根不足以表达多智能体委派。
3. 反对 Maya/Relay Point：小圆点就是平台通知 dot 语法，≤24px 还会消失，留下山+太阳误读。
4. 反对仅靠“提升侧栏”而不做小尺寸母版：自己在真实渲染后**撤回琥珀横杠提案**，因为它在静态图标中读成滑块/警告且永久发出“需要你”信号。

**最终投票：F1（撤回 Quiet Handoff；要求 16–256 全套精确尺寸、状态琥珀绝不进入静态资产）**

### 3.4 Elena — Presence v6 产品设计守护者

**第一轮提案：Quiet A / Presence A（沿用侧栏两段式箭头-A，恒定墨底纸白，25% 圆角，细 rim，无琥珀）**。

**自己的理由（5 条）**
1. 恢复 v6 语义色层级：蓝只给 verify，琥珀只给 needs-you；钴蓝图标在静止态花费了验收色。
2. 让任务栏、安装包、首启、侧栏在最初五秒呈现同一个身份，而不是三套标记。
3. v6 的高级感来自哑光纸墨、留白、发丝线；旧图标的饱和蓝 + 内框 + 渐变是过时的“账号徽章”质感。
4. 两段式几何是单一主导剪影，不依赖文字；`AD` 在 16px 是四个白糊点。
5. 开放中央/缝隙可以讲成“留给人的位置”，琥珀运行时才出现，克制而准确。

**第二轮具体不同意（6 条，摘录 4 条）**
1. 反对 Noor/Quiet Handoff：琥珀进入品牌本体就是状态语义污染，渲染还像滑块/警告。
2. 反对 Maya/Relay Point：圆点是通知/太阳误读，≤24px 消失后只剩一个普通 A。
3. 反对 Aiko/INK A-ARROW 的连体字形：连接后失去两段交付的识别缝隙，更像普通字体 A/播放键。
4. 反对 Tomas 与 Rafael 的具象方案：小尺寸崩坏；同时指出自己的 Quiet A 不够——必须补 ≤24 微缩版与 rim，否则不能上线。

**最终投票：F1（要求 16–256 母版、24 及以下微缩、深底 rim、恒定极性）**

### 3.5 Tomas — 反陈词滥调批评家（创意总监）

**第一轮提案：Manicule（暖纸色块 + 几何指向手势 + 袖口镂空线）**，认为它代表“纸页边缘只指给你看的那一行”。

**自己的理由（5 条）**
1. 它描绘“人的座位”而不是机器（不是星芒/机器人/节点/球），与所有竞品形成类别级差异。
2. 袖口镂空线可做成独有微细节，并在实时状态变琥珀，形成“图标本身就是收件箱”。
3. 纸芯片 + 墨色印刷符合 Presence v6 纸墨系统，没有蓝/紫渐变。
4. 避开单字母/双字母、机器人、星芒、节点、铃铛等所有已穷尽的 AI 套路。
5. 明确提出单独 16px 裁切而不是假称 256px 缩放能解决。

**第二轮具体不同意（6 条，摘录 4 条）**
1. **撤回自己的 Manicule**：真实渲染中 ≤32px 读成鼠标指针/插头/黑团，16px 只剩竖痕；三个既有套路（指针、袖口线、纸芯片）并不是独占资产。
2. 反对 Rafael/Resting Relay：需要说明书才懂；渲染是笔筒/薯条，托盘条和右抬胶囊是“内部笑话”，不是可识别轮廓。
3. 反对 Noor 的琥珀横杠：永久状态谎言 + 滑块误读；去掉琥珀后其实就回到 F1 的箭头-A。
4. 反对 Aiko 的连体 A 与 Maya 的圆点：前者抹掉缝隙，后者是通知点；多尺寸交付规范应保留，但不能用来为错误字形辩护。

**最终投票：F1（承认其可拥有性来自“A=Agent / 右腿=Delegate 箭头”的系统一致性，而不是又一个通用 A；条件是自己提出的 ≤24 盲测关卡必须过）**

### 3.6 Aiko — 小尺寸与无障碍工程师

**第一轮提案：INK A-ARROW（单个连通 A/箭头 + 中性 rim，16–256 全套 ICO，独立纯字形托盘与浅/深色版本）**。

**自己的理由（5 条）**
1. 16px 只有 256 个像素；旧图标 1.09px 笔画 + 0.51px 字间距 + 0.24px 内框不可能干净，微缩几何必须至少 2px 实心笔画/空隙。
2. `#1B2029` 墨块对深色任务栏只有约 1.0–1.16:1，对浅底 15.6:1；必须有 rim 或主题变体，不能依赖彩色底。
3. 识别不能依赖色相：无障碍/色盲/高对比模式下，黑白纸墨仍成立。
4. Windows 需要精确 16/20/24/32/40/48/64/128/256 档，不能只给 32/48/256。
5. 托盘是不同介质：必须独立设计 16/20/24 级别母版，不能复用 256px 默认窗口图标。

**第二轮具体不同意（6 条，摘录 4 条）**
1. 反对 Kenji 固定 `#1B2029` 无 rim：对 `#202020` 深色任务栏约 1.0:1，必须补 rim；20px 的 87.5% 是 17.5px，需整数对齐。
2. 反对 Noor 的琥珀横杠：16px 字形可用高度只有约 10px，一根 2px 条 + 2px 间距吃掉 40% 高度，亚像素 1px 条不可靠；且渲染读成滑块/警告。
3. 反对 Rafael 三胶囊与 Tomas 手形：算术上 3×2px 胶囊 + 2×2px 间距 = 10px，零余量给倾斜/抗锯齿；手形 4 指 + 3 间距需 ≥14px，超出 16px 预算。
4. 反对 Maya 圆点在 ≤24px 存活：2px 开放 A + 2px 间距 + 2px 圆点本身就需要 12–14px；在 10px 预算内只能变成 1px 噪点。**接受 F1 但要求微缩版 ≤24 关闭两段缝隙、使用独立实心 A 母版。**

**最终投票：F1（16–256 全套、≤24 实心 chevron、rim 达到 3:1、托盘独立母版）**

### 3.7 Rafael — 产品叙事与语义策略师

**第一轮提案：Resting Relay（墨块 + 浅 U 托盘 + 三根倾斜纸白胶囊，最右一根抬起）**。

**自己的理由（5 条）**
1. 姿势就是座右铭：三根都在 = 活儿都在场；一根抬起 = 只有需要你时才叫你；托盘 = 被托住的工作。
2. 不画层级/网络/机器人/星芒：接力棒与托盘是物理化的 handoff，而不是 org chart。
3. 静态保持墨/纸单色，琥珀只留给实时状态；符合“安静”与 v6 语义。
4. 保留侧栏的上升手势（抬起胶囊），同时真正退役字母 A/AD。
5. 它说“被送回的工作在托盘里等判断”，而不是又一个任务完成勾。

**第二轮具体不同意（6 条，摘录 4 条）**
1. **撤回自己的 Resting Relay**：真实渲染读成笔筒/薯条，≤24px 融成条纹，右抬一根读成竖歪的笔或薯条。
2. 反对 Tomas/Manicule：指针手势在 UI 里天然表示“点击/悬停”，与委派语义相反；纸芯片还暗含“文档/附件”，小尺寸变插头/黑团。
3. 反对 Noor 的琥珀横杠：永久“需要你”违背安静承诺；分离横杠把交接缝隙变成漂浮短线。
4. 反对 Aiko 的连体 A：A 与箭头融合成单一字标，失去“两个主体、一次授权交接”的叙事缝隙；交付规范可以吸收，连接几何不能。

**最终投票：F1（认同 A=Agent/agency，右腿=Delegate 箭头，分离缝隙=两方交接，Seal=授权与信任；琥珀=运行时状态而非身份）**

### 3.8 Sofia — 设计系统落地与桌面打包专家

**第一轮提案：Delegate Seal（一个墨/纸箭头-A 印章，共享 BrandMark 覆盖侧栏/空状态/首启/图标/托盘；琥珀只做实时状态）**。

**自己的理由（5 条）**
1. 生产代码已有侧栏与两个空状态的箭头-A 资产，只是 OS 图标/首启掉队；继承比再造第五个标记迁移面更小。
2. 静态中性色 + 实时琥珀让“安静直到需要你”成为身份层规则，而不是口号。
3. 修复真实 Windows 打包缺陷：旧 ICO 缺 16/20/24；托盘复用默认窗口图标；测试只检查文件 >100 字节。
4. 抽出单一 `BrandMark` 来源，消除重复的内联 SVG，测试可以检测漂移。
5. 生成器保持纯 Node/zlib、零原生依赖，Tauri 标准 `bundle.icon` 流程即可覆盖 EXE/安装包/快捷方式，风险低。

**第二轮具体不同意（5 条，摘录 4 条）**
1. 反对 Kenji 只做 16/20 微缩且无 rim：Windows 托盘需要 16/20/24；24 也必须进入实心母版分支，固定 hex 在深底约 1.0:1，必须补 rim。
2. 反对 Aiko 的纯字形托盘与连体 A：纯字形在某一类任务栏上消失；连接两段损失侧栏识别缝隙。`tray.rs` 不能再用 `default_window_icon()`。
3. 反对 Noor 的静态琥珀横杠：琥珀是实时信号，烘进 ICO/托盘/品牌等于静止也报警；16–24px 还会变成 1–2px 橙点。
4. 反对 Maya 的圆点：托盘尺寸正是 16/20/24，圆点在最小处消失，等于要造第二个不再是 Relay Point 的标记；Manicule/Resting Relay 在关键 32px 或 24px 都不成立。

**最终投票：F1（要求共享 BrandMark、9 档 ICO、24 及以下实心微缩、专用托盘 RGBA、测试与打包验证）**

---

## 4. 真实渲染证伪（不是纸上谈兵）

在第二轮前，主理人把五个候选都按 16/20/24/32/48/64/128/256px 渲染到浅底 `#F2F4F6` 与深底 `#0C0E12`，逐项证伪：

| 候选 | 真实渲染结果 | 结论 |
|---|---|---|
| **F1 Delegate Seal** | 32px+ 是清晰、克制、与 UI 侧栏一致的墨纸两段箭头-A；≤24px 两段缝隙坍缩 → 补独立实心 chevron 微缩；深底底块边界消失 → 补 1px 中性灰 rim | **唯一能修成系统的主方向** |
| F2 Manicule（Tomas） | ≤32px 读成鼠标指针 / 插头 / 黑团；16px 只剩竖痕；大尺寸也偏“系统手势控件” | 淘汰；提案者本人撤回 |
| F3 Resting Relay（Rafael） | 读成笔筒 / 薯条；24px 以下三棒融成斜纹；托盘没有稳定 A 锚点 | 淘汰；提案者本人撤回 |
| F4 Relay Point（Maya） | 左上圆点 + A 读成山峰与太阳，或通知未读点；≤24px 圆点消失；深底无 rim 时底块沉没 | 淘汰圆点；去掉圆点后收敛回 F1 |
| F5 Quiet Handoff（Noor） | 琥珀短横读成滑块 / 警告 / 选中条；静态图标永久发出“需要你”信号，直接违反 v6；≤24px 退化为橙点 | 淘汰横杠；提案者本人撤回 |

---

## 5. 第二轮对抗投票与红线段落

第二轮 8/8 全部将 **F1 Delegate Seal** 排在第一位并投 YES；其余四个方案无票。主要分歧和最终裁决：

| 分歧 | 各方观点 | 最终裁决 |
|---|---|---|
| 画布占比 / 圆角 | Maya 主张 84% / 24%；Kenji/Elena/Aiko/Sofia 主张 87.5% / 25%，行业实测 23–26% 圆角 | 采用 **87.5% 画布、25% 圆角**（Linear 23% / Raycast 25% / Warp 26%），32px 正好 28px 底块 + 7px 圆角 |
| 小尺寸何时换微缩 | 初版有 16/20 与 24 的分歧 | 采用 **≤24px 实心 chevron-A 微缩母版**，≥32px 恢复两段箭头-A；不缩 256px 位图 |
| 微缩版是否保留内缝 | Aiko/Kenji 初期讨论“实心 A / 微切” | 微缩版为**单块连通 chevron-A + 底部三角负空间**，无亚像素内缝、无孤立镂空线；16/20/24px 均可辨 |
| 深底边界 | 有人主张纯字形托盘，有人主张 rim | 采用 **固定墨/纸极性 + 中性灰内 rim `#68717F`**；暗底对比 ≥3.30:1，既保住底块轮廓又不变成粗边框 |
| 托盘方案 | 纯 monochrome 模板 vs 专用底块小图标 | 采用**专用 32×32 托盘 RGBA 微缩印章（底块 + 2px rim + 实心 chevron）**，覆盖浅/深任务栏；不再调用默认窗口图标 |
| 静态品牌是否含琥珀 | Noor 初版主张琥珀横杠 | **零琥珀**进入静态 BrandMark / ICO / PNG / 托盘 / favicon；琥珀只留给实时“需要你”UI 与状态层 |

### 第二轮投票矩阵

| 成员 | 第一选择 | 对 F1 投票 | 一句话理由 |
|---|---|---|---|
| Maya | F1 | YES | 唯一拥有既有 UI 资产且 32px+ 成立；需 rim + 微缩，撤回自己的圆点 |
| Kenji | F1 | YES | 两段式几何是资产；≤24 实心微缩、25% 圆角、9 档 ICO 才可交付 |
| Noor | F1 | YES | 基准上唯一不靠字母/套路且 32px+ 成立；撤回琥珀横杠 |
| Elena | F1 | YES | 与 Presence v6 纸墨/语义完美同源；必须补小尺寸和深底 rim |
| Tomas | F1 | YES | 唯一有正面 32px+ 证据；撤回 Manicule，强调 16/20 是发布关卡 |
| Aiko | F1 | YES | 9 档尺寸 + 3:1 对比 + 独立小尺寸/托盘；接受两段几何但要求微缩关闭内缝 |
| Rafael | F1 | YES | “两个主体、一次交接”的缝隙叙事成立；撤回 Resting Relay |
| Sofia | F1 | YES | 可单源 BrandMark 贯穿侧栏/首启/图标/托盘；需 9 档 ICO 与真实打包证明 |

---

## 6. 最终规格：Delegate Seal（静默委任印）

### 6.1 语义

- **A / Agent + 向上的右腿 / Delegate 箭头**：一个授权动作的两端。
- **两段之间的留白缝隙（≥32px）**：两个主体、一次 handoff；不是合并的普通字体 A。
- **墨色圆角印章**：本地工作台 / 被托住的工作；**纸白字形**：始终在场的工作。
- **琥珀零进入静态品牌**：静止时安静；只有实时 `needs-you` 状态才由相邻 UI / PresenceMark 点亮。  
  静态品牌 = “谁/在哪里”；琥珀 = “现在发生了什么”。

### 6.2 视觉规格

| 项 | 规格 |
|---|---|
| 主名称 | Delegate Seal / 静默委任印 |
| 画布 ≥32px | 透明画布；圆角底块占 87.5%，四边各 6.25% 透明留白；圆角 = 底块边长 25% |
| 256 母版 | 底块 `x=16..240, y=16..240`（224×224），`r=56`；256 下内 rim 2px |
| 32 参考 | 底块 `x=2..30, y=2..30`（28×28），`r=7`；内 rim 1px；两段箭头-A 使用侧栏原路径 `translate(2 2) scale(0.875)` |
| 微缩母版 ≤24px | 全出血圆角底块（16px 下 16×16，25% 圆角），内 rim 1px；实心 chevron-A 单块几何（无内缝），底部保留三角负空间 |
| 32×32 托盘母版 | 全出血 32×32 墨色底块，`r=8`，2px 内 rim（缩到 16 即 1px），实心 chevron-A；生成 `tray.png` 与运行时 `tray.rgba` |
| 墨色 Ink | `#1B2029`（Presence v6 light `--text-primary`） |
| 纸白 Paper | `#F9FAFB`（Presence v6 light `--bg-canvas`） |
| 边界 Rim | `#68717F`（Presence v6 light `--text-muted`；无色相） |
| 材质 | 纯平双色 + 一条内 rim；零渐变、零发光、零投影、零内发光、零 3D、零纹理 |
| 琥珀 | 静态资产零出现；实时状态继续使用 `#9A4A06`（浅）/`#F0A34B`（深），并由形状/文字冗余承载，不单独靠色 |
| Verify 蓝 / Cobalt | 静态资产零出现（`#2F6BFF / #6E9BFF / #2563EB` 全部排除） |

### 6.3 可读性与对比实测

| 组合 | 对比度 | 说明 |
|---|---|---|
| `#F9FAFB` 字形 / `#1B2029` 底块 | **15.48:1** | 纸白字形在墨底上 AAA，远超 7:1 |
| `#1B2029` 底块 / 浅任务栏 `#F2F4F6` | **15.31:1** | 浅底清楚 |
| rim `#68717F` / 深任务栏 `#0C0E12` | **3.92:1** | ≥3:1，暗底边界可见 |
| rim `#68717F` / 深任务栏 `#202020` | **3.30:1** | ≥3:1（余量不大，改色需重测） |
| rim `#68717F` / 底块 `#1B2029` | **3.31:1** | rim 在底块内部也可辨 |
| 旧钴蓝 `#2563EB` / 白 | 5.17:1 | 已被淘汰：色相占用 verify 语义，小尺寸字母糊化 |

### 6.4 导出与跨表面映射

- **Windows ICO**：精确 9 档 `16, 20, 24, 32, 40, 48, 64, 128, 256`；`≤24` 用实心微缩；`≥32` 用两段式；`≤128` 为 32-bit BGRA DIB（含 AND mask 置零），`256` 为 PNG 压缩；不生成重复或上采样条目。
- **PNG**：`32x32.png`（32px）、`128x128.png`（128px）、`icon.png`（256px，精确）；`tray.png`（32×32 专用微缩）。
- **托盘运行时**：`tray.rgba`（32×32×4 原始 RGBA）通过 `tauri::image::Image::new` 直接加载，不依赖 PNG 解码 feature；不再用 `default_window_icon()`。
- **应用内 BrandMark**：`BrandMark` 组件是唯一图形来源，恒定墨/纸极性 + rim token，用于 `LeftSidebar`（32px）、`EmptyThreadStarter`（46px）、`FirstRunView`（36px）；`aria-hidden="true"`，不承载状态色。
- **Favicon**：`build-client.mjs` 内联同一几何的 SVG data URI，不再输出 `data:,` 空 favicon。
- **琥珀状态**：继续由 `PresenceMark` / 收件箱计数等实时 UI 承载，不烘入静态资产。

### 6.5 已明确否决

`AD` 双字母、钴蓝品牌底、任何蓝色品牌方案、永久琥珀/圆点/横杠、暗底无 rim 的纯墨块、把 256px 直接缩到 16px、纯字形托盘、连接一体的 ≥32px A/箭头、Manicule 手形、三胶囊托盘、机器人/星芒/节点网络/渐变球。

---

## 7. 代码落地与回归门禁

| 文件 | 变更 |
|---|---|
| `packages/desktop/scripts/generate-icons.mjs` | 重写为纯 Node/zlib 的 Delegate Seal 解析式 SDF 渲染器；输出 9 档 ICO、32/128/256 PNG、tray.png、tray.rgba；零原生依赖 |
| `packages/desktop/scripts/verify-desktop-manifest.mjs` | 校验 9 档 ICO 精确尺寸/DIB/PNG 格式、icon.png 精确 256、tray.png 32×32 RGBA、tray.rgba 4096 字节 |
| `packages/desktop/scripts/desktop.test.mjs` | 校验输出文件、ICO 9 档、无钴蓝像素、微缩与主几何不同、已提交资产与生成器逐字节一致 |
| `packages/desktop/src-tauri/src/tray.rs` | 用专用 `tray.rgba` 替换 `default_window_icon()` |
| `packages/desktop/src-tauri/tauri.conf.json` | 配置 `bundle.windows.nsis.installerIcon / uninstallerIcon = icons/icon.ico`，修复安装包仍显示默认 NSIS 图标的问题 |
| `packages/desktop/src-tauri/icons/*` | 重新生成 32/128/256 PNG、9 档 ICO、tray.png、tray.rgba |
| `packages/web/src/client/components/ui/BrandMark.tsx` | 新增单一品牌标记组件（≥32 两段 / ≤24 实心微缩），无文字、无琥珀 |
| `packages/web/src/client/components/ui/index.ts` | 导出 `BrandMark` |
| `packages/web/src/client/components/layout/LeftSidebar.tsx` | 用 `<BrandMark size={32} />` 替换内联 SVG |
| `packages/web/src/client/components/stream/EmptyThreadStarter.tsx` | 用 `<BrandMark size={46} />` 替换重复内联 SVG |
| `packages/web/src/client/components/firstrun/FirstRunView.tsx` | 用 `<BrandMark size={36} />` 替换旧 `brand-square AD` |
| `packages/web/src/client/styles/presence-shell.css` | 新增 `--brand-ink / --brand-paper / --brand-rim` token；恒定极性 |
| `packages/web/src/client/styles/workbench.css` | 移除 `.brand-square` 旧文本徽章样式（保留 `.brand-mark` 容器） |
| `packages/web/scripts/build-client.mjs` | 用同一几何的内联 SVG favicon 替换 `data:,` |
| `packages/web/src/brand-mark.test.tsx` | 断言 canonical/micro 几何、aria-hidden、无 AD/琥珀/保留色；断言三处生产表面使用共享 BrandMark |
| `packages/desktop/package.json` | 新增 `icons:generate` 脚本 |

---

## 8. 第三轮最终批准（8/8 全票）

实现完成并通过像素复核后，8 位成员逐一审阅实际生成结果、9 档 ICO、托盘 RGBA、共享 BrandMark、对比度与测试，**全部返回 `VERDICT: YES`、`BLOCKER: none`**：

| 成员 | 最终批准 | 保留的非阻断备注 |
|---|---|---|
| Maya | YES | 87.5%/25% 已实装且验证；rim 对 `#202020` 3.30:1 只略高于 3:1，不要再削薄 |
| Kenji | YES | 实现当时尚未提交（交付前已提交至 `feat/icon-redesign`）；BrandMark 在 46px 下 rim 随尺寸缩放约 1.44px，不影响视觉 |
| Noor | YES | rim 余量不大；未来换色/改宽前必须重测 |
| Elena | YES | rim 在所有测试深底 ≥3.30:1，保留余量警惕 |
| Tomas | YES | 抽查 BrandMark 已贯穿侧栏/空状态/首启，托盘文件与 token 一致；待主理人记录验证 |
| Aiko | YES | 独立复核 9 档 ICO、4096 字节托盘 RGBA、零琥珀、rim ≥3.30:1；字形/底块约 15.6:1 |
| Rafael | YES | 保留 16–256 像素测试与 no-amber/dot/crossbar 断言作为回归门禁 |
| Sofia | YES | 单一主题稳健的托盘 RGBA 合理；rim 对深浅两面均 ≥3.30:1 |

---

## 9. 最终验证与本地安装记录

> 本节记录实际命令与产物；以 worktree `D:/project/ad-worktrees/feat-icon-redesign`、分支 `feat/icon-redesign`、基线 `origin/main @ d2d2f00` 执行。

- **生成器 / 桌面脚本测试**：`node --disable-warning=ExperimentalWarning --test packages/desktop/scripts/*.test.mjs` → **5 pass / 0 fail**（含 ICO 9 档解析、无钴蓝像素、微缩独立母版、资产与生成器逐字节一致、NSIS 品牌图标配置）。
- **构建 / 类型检查**：`pnpm -r build && pnpm -r typecheck` → 全绿；`brand-mark.test.js` → **3 pass / 0 fail**。
- **Web 全量测试**：默认并发下 466/467，唯一失败为与本改动无关的异步时序用例 `B-11`（全量并发负载下 WebSocket stub 的 `setTimeout(0)` 先于 steer 成功通知到达）；`B-11` 单独重跑 3/3 通过、基线 worktree 同样通过；**串行全量 `run-tests.mjs --test-concurrency=1` → 467/467 pass / 0 fail**。
- **Daemon 全量测试**：`pnpm --filter @agent-delegate/daemon test` → **919 tests / 917 pass / 0 fail**（2 skipped）。
- **Shared 测试**：102/102 pass；Desktop 测试：5/5 pass。
- **Tauri Rust 检查**：`cargo check --manifest-path packages/desktop/src-tauri/Cargo.toml` → 通过。
- **Windows 打包**：`pnpm desktop:build` 成功，生成 NSIS 与 MSI：
  - NSIS：`packages/desktop/src-tauri/target/release/bundle/nsis/Agent Delegate_0.1.0_x64-setup.exe`（28.32 MiB）SHA-256 `eb95502911eb312b753944766cb2f970b6eefcfe7ddcee16abd4a4805d82937f`
  - MSI：`packages/desktop/src-tauri/target/release/bundle/msi/Agent Delegate_0.1.0_x64_en-US.msi`（44.48 MiB）SHA-256 `6b6cd4d7a36108b6cb84e9a51b99eaabb7e874c4830267db1f26949ff642165f`
  - 构建 exe：`packages/desktop/src-tauri/target/release/agent-delegate-desktop.exe`（10,866,176 bytes）SHA-256 `45cd1cf90bc6e7c19ff2e9a1b8840685732dff3ad62cd1ffb626ca7375ef750e`
- **安装包图标修复**：首次构建提取安装包 exe 图标仍是 NSIS 默认图标；补上 `bundle.windows.nsis.installerIcon/uninstallerIcon` 并重打包后，从安装包提取的 32px 图标已确认是 Delegate Seal。
- **本地静默安装**：运行新 NSIS 安装包 `/S` → 退出码 **0**；安装路径 `C:\Users\wanglongan\AppData\Local\Agent Delegate`；已安装 `agent-delegate-desktop.exe` 为 10,866,176 bytes、写入时间 `2026-12-22T01:21:42+08:00`、SHA-256 `9dfd5dee6934277579c3a3755c55cd0a38d6f67394ee188ff9f027ff0cad7ee0`（与构建 exe 仅差 Tauri bundle 类型 3 字节标记）；注册表 `DisplayVersion = 0.1.0`、`DisplayIcon` 指向新 exe。
- **已安装产物核验**：
  - 从已安装 `agent-delegate-desktop.exe`、`uninstall.exe`、安装包 exe 提取的 32px 图标均为新 Delegate Seal（无蓝色 `AD`、无默认 NSIS 图标）。
  - 已安装 runtime `index.html` 与 staging SHA-256 完全一致（`44955303b9d879c13af16c75930afa825435fa3848abbe7373f23bd89d81d291`），引用新 `app-6HY5NPYC.js` / `app-ZZUE6U6U.css`；已安装 JS 含 `data-brand-mark` / `brand-mark-svg`，不含 `brand-square`。
  - 开始菜单 `Agent Delegate.lnk` 与桌面 `Agent Delegate.lnk` 均于 `2026-12-22 01:23:32` 更新。
- **启动与运行验证**：启动已安装 exe → 进程 `agent-delegate-desktop`（PID 45468，窗口标题 `Agent Delegate`）正常；守护进程 PID 34312 监听 `127.0.0.1:60397`，`GET /api/health` 返回 `ok: true, version: 0.1.0, sqliteWal: true, supervisorBackend: process_group`；实际窗口截图确认左上侧栏与 Windows 任务栏已显示新 Delegate Seal，界面完整渲染、无破图/空白/告警。
