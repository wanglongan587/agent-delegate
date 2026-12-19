# 证据目录说明

本目录保存 2026 体验重构各阶段的设计证据截图与走查日志。

> **2026-12 清理**：旧版原型（v4 架构工作室 `prototype/`）及其历史证据快照（`prototype/`、`prototype-v1/`、`prototype-v2-partial/`、`prototype-v4/`）与截图脚本 `scripts/proto-shots.mjs` 已删除；当前保留的是 Presence v5/v6 原型证据。历史评审记录见 `../04-REVIEW-ROUND-1.md`、`../06-REVIEW-ROUND-2.md`、`../08-REVIEW-ROUND-3.md`（其中涉及的旧截图已不再随仓库分发，可在 git 历史中找回）。

## 目录

| 目录 | 对应版本 | 状态 |
| :-- | :-- | :-- |
| `current/` | 现状（真机跑通） | 完整，44 张（`01-CRITIQUE.md` 证据） |
| `prototype-v5/` | 收件箱三种备选布局（A/B/C）+ 明暗/移动端 | 5 张 |
| `prototype-v6/` | Presence v6 原型 | 6 张（inbox6 / output / round / delivery / night6 / mobile6） |
| `m0-*` … `m5-*` | 各里程碑回归、变异、对比度审计日志 | 见各文件 |

## 现状走查证据（`current/`）

由 `scripts/ui-tour.mjs`、`ui-tour3.mjs`、`plan-ui-diag.mjs` 生成（隔离 stateDir + 4 个 fake CLI）。这些脚本仍然可运行，可复现 `01-CRITIQUE.md` 的全部结论，包括 P0（`plan-ui-diag.mjs` 会打印浏览器网络日志，证明 UI 从未请求 `/api/plans/:id/diff`）。
