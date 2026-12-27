# 多角色群聊采用三级低延迟主持路由与「房间 × 角色」持久化会话增量信封

- **Status**: Accepted (refined by [ADR 0010](./0010-unified-thread-triage-and-rfc-review-rooms.md))
- **Date**: 2026-03-01
<!-- @symbols: ../../packages/daemon/src/application/rooms/group-router.ts#GroupRouter -->
<!-- @symbols: ../../packages/daemon/src/application/rooms/delta-envelope.ts#DeltaEnvelopeRunner -->

在多角色群聊房间中，发言调度采用**「0ms 确定性规则快筛（`@点名` / 单人房 / 触达连续轮数上限）→ 1s 常驻预热无工具轻量 CLI 会话（Warm Router）→ 可选直连轻量 API」三级路由**；上下文投递则按**「房间 × 角色」持久化各自的底层 CLI `session_id`**，每次轮到某角色发言时，仅把自其上次发言以来群内新增的其他发言与导演指令组装为带身份标签的**增量消息信封（Delta Transcript Envelope）**续跑注入，同时严格锁定群聊为只读权限，写操作必须经提炼需求卡转交规划频道。

各家本地 CLI 原生仅支持 `user` / `assistant` 双角色，若每轮发言都冷启动一个挂载完整工具链的 CLI 进程并重放整场历史聊天记录，不仅每次接话要卡顿 6~10 秒，还会迫使角色在每一轮辩论中重复读取同一批项目源码，瞬间耗尽订阅额度。复用每角色每群的原生持久化会话并仅投递增量信封，可完整保留该角色已读源码的上下文缓存，将接话延迟压至秒级、Token 消耗降低一个数量级；而通过结构化需求卡将群聊与规划执行隔离，则避免了群聊中的发散争论和角色扮演语气污染规划者的执行上下文。
