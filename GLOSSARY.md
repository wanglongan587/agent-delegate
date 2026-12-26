# Agent Delegate 协同编排域

将用户本机安装的多个异构编码与对话智能体组织为可协同团队，打通多视角群组讨论与受控自治任务交付的核心业务领域。

## Language

### 空间与角色资产

**工作空间（Workspace）**:
承载一组相关**规划频道（Planner Channel）**与**群聊房间（Group Room）**的顶层协作容器，可关联一个本地代码仓库，也可作为不绑定目录的自由讨论空间，并拥有一份共享的**空间记忆（Workspace Memory）**。
_Avoid_: 项目文件夹, 会话组

**常驻角色（Roster Agent）**:
在全局花名册中预先定义、可跨**工作空间（Workspace）**复用的具名智能体成员，具备稳定的模型绑定、**技能包（Skill）**、人设边界与**角色备忘卡（Agent Memo）**。
_Avoid_: 机器人模板, 预设提示词, 子进程

**临时角色（Ephemeral Agent）**:
当花名册缺少合适专长时，由**规划者（Planner）**针对单次**执行计划（Execution Plan）**按需派生、任务结束后即销毁的一次性执行成员。
_Avoid_: 匿名智能体, 自由工人

**技能包（Skill）**:
可挂载给任意**常驻角色（Roster Agent）**或**临时角色（Ephemeral Agent）**的标准化专业方法论与行为规范单元，与具体底层智能体品牌解耦。
_Avoid_: 插件脚本, 宏命令

### 群组碰撞与需求转化

**群聊房间（Group Room）**:
容纳用户与多名**常驻角色（Roster Agent）**围绕特定议题或背景剧本开展多方讨论、辩论或角色扮演的多人会话场域，在关联代码库的**工作空间（Workspace）**内仅具备只读探查能力。
_Avoid_: 讨论串, 多开终端

**房间调性（Room Mode）**:
决定**群聊房间（Group Room）**内互动规则与推进方向的预设机制，分为推动达成一致的「共识收敛」、强制暴露漏洞的「红蓝对抗」与严格维持人设张力的「沉浸扮演」。
_Avoid_: 聊天主题, 群标签

**导演指令（Director Instruction）**:
用户在**群聊房间（Group Room）**中发出的场外控场信令，用于改变背景事态或引导讨论走向，而不作为场内对话台词被回应。
_Avoid_: 系统公告, 隐藏提示词

**需求卡（Requirement Card）**:
从**群聊房间（Group Room）**的多轮碰撞中提炼出的结构化共识摘要（含背景、已决事项与边界约束），用于将发散讨论无污染地移交至**规划频道（Planner Channel）**立项。
_Avoid_: 聊天记录转发, 会议纪要

### 受控规划与隔离交付

**规划者（Planner）**:
在**规划频道（Planner Channel）**中直接与用户对齐意图、编制**执行计划（Execution Plan）**，并负责调度、审查、打回或合流各执行成员产出的主控角色。
_Avoid_: 主线程, 管理员节点

**规划频道（Planner Channel）**:
用户与单一**规划者（Planner）**进行需求澄清、计划拍板、中途纠偏及最终成果验收的专属交付通道。
_Avoid_: 主聊天框, 命令控制台

**执行计划（Execution Plan）**:
由**规划者（Planner）**提出并经用户确认的有向任务图，定义了达成目标所需的全部**子任务（Subtask）**、依赖先后关系、指派成员与允许修改范围。
_Avoid_: 待办列表, 批处理脚本

**子任务（Subtask）**:
**执行计划（Execution Plan）**中的最小派工与验收单元，由单一执行角色在独立的**子任务工作树（Subtask Worktree）**与限定路径边界内完成。
_Avoid_: 步骤, 工单

**集成工作树（Integration Worktree）**:
隶属于单次**执行计划（Execution Plan）**的隔离代码汇流区，用于承接各通过审查的**子任务工作树（Subtask Worktree）**改动并完成整体联调，直至用户批准合入主分支。
_Avoid_: 临时备份目录, 开发主干

**子任务工作树（Subtask Worktree）**:
从**集成工作树（Integration Worktree）**切出、仅供单个**子任务（Subtask）**独占读写的隔离代码沙箱。
_Avoid_: 工人目录, 子分支副本

**权限审批单（Permission Request）**:
当角色尝试越出限定路径边界或执行高危动作时挂起当前执行、向用户发起实时裁决的交互凭证。
_Avoid_: 报错弹窗, 警告日志

### 透明记忆

**空间记忆（Workspace Memory）**:
归属特定**工作空间（Workspace）**、对所有进入该空间的成员公开的明文领域约定与关键决策沉淀。
_Avoid_: 知识库索引, 历史缓存

**角色备忘卡（Agent Memo）**:
归属单个**常驻角色（Roster Agent）**、由用户可见可控的明文偏好记录与角色关系备忘。
_Avoid_: 长期上下文向量, 隐式画像

### v4 桌面工作台与配置叠加

**工作空间类型（Workspace Kind）**:
区分受 Git 版本控制的代码库（`git`）、普通非 Git 本地办公文件夹（`folder`）与无绑目录自由空间（`virtual`）的协作容器分类，驱动隔离策略与双词表映射。
_Avoid_: 仓库标识位, 文件夹模式

**运行态配置叠加（SessionOverlay）**:
在受管状态目录（`<stateDir>/sessions/<sessionId>/`）内按会话独立构建的外部配置目录，注入隔离的 `CLAUDE_CONFIG_DIR`、`CODEX_HOME`、`OPENCODE_CONFIG_DIR`、`PI_CODING_AGENT_DIR`、技能联接与 MCP 配置，彻底取代历史 `sandbox/` 概念且绝不污染目标项目目录。
_Avoid_: 仓库内配置注入, 项目目录配置

**Antigravity 引擎适配器（Antigravity）**:
对接本机 Google Antigravity CLI（`agy --acp` 标准输入输出 ACP JSON-RPC 2.0 协议）的一等公民智能体驱动，支持流式思考、工具调用审批桥接、主控规划（`Main Planner` 默认绑定候选）以及本地历史会话只读索引。
_Avoid_: 非受管外部脚本, 浏览器爬虫桥接

**技能挂载（SkillMount）**:
通过只读路径联接（Windows NTFS Junction / POSIX Symlink）将中央技能库映射至运行态叠加层的无拷贝投射单元，卸载时严禁递归删除源库文件。
_Avoid_: 技能拷贝挂载, 破坏性卸载

**目录快照（FolderSnapshot）**:
面向非 Git 办公文件夹（`folder`）在 `<stateDir>/folder-snapshots/` 下捕获的回合前文件基线快照，支持无 Git 环境下的增量对比与原子还原。
_Avoid_: 伪造Git提交, 隐藏仓库

**业务场景（ScenarioProfile）**:
可复用的运行时上下文装配预设，按场景动态叠加记忆块、按工具白名单裁剪的 MCP 挂载与按角色授权的临时技能。
_Avoid_: 硬编码场景, 杂项预设

**上下文回执（ContextDeliveryReceipt）**:
持久化于进程运行记录中的真实送达审计凭证，区分记忆字节实测（`injected`）、技能/MCP 挂载（`mounted`）与运行期真实观测调用（`verified_used`）。
_Avoid_: 估算回执, 虚假Token统计

**委派任务包（DelegationPacket）**:
主控角色通过轻量规划工具 `delegate_subtask` 发起的单专长隔离委派载荷，免除多节点计划审批卡并直返结构化交付状态。
_Avoid_: 自由派工文本, 无约束并发

**RFC 方案评审室（RfcRoom）**:
基于 `group` 通道演进的多智能体只读方案评审场域，支持 `debate` / `audit` / `roundtable` 规则、席位立场与一键共识锁定转交。
_Avoid_: 自由聊天室, 无结构讨论串

**外部会话（NativeSession）**:
从本机六类编程工具（`claude-code`、`codex`、`opencode`、`pi`、`cursor`、`antigravity`）只读索引并经 `FTS5 trigram` 检索的历史会话记录，支持安全分叉与简报接力。
_Avoid_: 重复托管会话, 在线同步记录

**资产同步中心（Asset Hub）**:
统一治理 `<stateDir>/library/` 下的技能、MCP 服务与记忆块真源，通过无损 AST 补丁与 30 份滚动备份实现可控双向同步。
_Avoid_: 正则文本覆盖, 静默改写配置
