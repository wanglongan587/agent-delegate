# Agent-Delegate v4 — Architectural Studio Design System (`DESIGN.md`)

> Single source of truth for visual tokens, typography, information architecture, interaction physics, and honest data rules across `prototype/` and future `packages/web/` production builds.

---

## 1. Visual Philosophy & Positioning

**Agent-Delegate v4** is a local-first desktop multi-agent workbench serving **developers (80%)** and **technical product/operations knowledge workers (20%)**.

- **Aesthetic Direction**: **Codex-Calm Architectural Studio** — warm-crisp native desktop typography, quiet low-contrast daylight/carbon surfaces, hairline structure, generous reading rhythm, zero "AI Slop" (no purple/indigo gradients, no neon glows, no `#000000` pure black, no nested card cages, no decorative pill walls, no emoji icons).
- **Density Discipline**: Calm desktop readability (`15px` prose / `14px` UI / `13px` code) rather than cramped micro-text. Navigation and chrome step back so active conversations, diffs, and verification proofs take center stage.
- **Automatic Office De-Git-ification**: Whenever the active workspace is a non-Git local document folder (`kind: "folder"`), the UI automatically hides Git/Worktree controls (`WT` button, branch names) and maps review terminology cleanly (`代码 Diff 审阅` → `文档修订对比`, `Last Turn` → `本轮修订`, `Keep / Revert` → `保留 / 还原`, `Apply to main` → `确认全部修订`).

---

## 2. Color Palette & Semantic Tokens

Dual-mode adaptive tokens using `<meta name="color-scheme" content="light dark">` + CSS `light-dark()`.

| Semantic Token | Studio Daylight (`light`) | Carbon Studio (`dark`) | Usage & WCAG Notes |
| :--- | :--- | :--- | :--- |
| `--bg-canvas` | `#FFFFFF` | `#09090B` | Main editorial stream, diff surface, settings content (zero `#000000`) |
| `--bg-sidebar` | `#F8F9FA` | `#0E0E11` | Left navigation rail, table headers, subtle utility bars |
| `--bg-subtle` | `#F2F4F7` | `#16161B` | Hover fills, segmented control tracks, inline code chips |
| `--bg-hover` | `#EAEEF2` | `#1D1D23` | Interactive row hover |
| `--border-hairline` | `rgba(17, 24, 39, 0.09)` | `#232329` | Primary structural 1px dividers (replaces boxed cards) |
| `--border-strong` | `rgba(17, 24, 39, 0.16)` | `#34343D` | Composer box, buttons, popovers, dialogs |
| `--text-primary` | `#111827` | `#F4F4F5` | Primary prose & titles (> 15:1 contrast) |
| `--text-secondary` | `#4B5563` | `#A1A1AA` | Supporting prose, sidebar inactive labels (> 7:1 contrast) |
| `--text-muted` | `#6B7280` | `#8E8E95` | Line numbers, timestamps, directory prefixes (> 4.8:1 AA verified) |
| `--action-primary-bg / fg` | `#111827` / `#FFFFFF` | `#F4F4F5` / `#09090B` | Primary CTAs (`发送`, `Apply to main`) — solid high-contrast inversion |
| `--accent` | `#2563EB` | `#3B82F6` | **Primary disciplined brand accent (Architectural Cobalt)** — active indicators, Verified receipt badges, focus rings (`--link-file` is a dedicated semantic file/link citation color, not a brand accent) |
| `--user-bubble-bg` | `#F4F4F5` | `#212121` | Right-aligned neutral Codex user message bubble (18px radius, zero hard border) |
| `--user-bubble-fg` | `#111827` | `#F3F4F6` | High-contrast user prompt text inside neutral bubble |
| `--link-file` | `#0969DA` | `#58A6FF` | Clickable Codex file citations (`‹/› title (line N)`) & Markdown links |
| `--diff-add-bg / fg` | `#ECFDF5` / `#15803D` | `#0D2818` / `#4ADE80` | Strictly reserved for Diff additions & `+N` counters |
| `--diff-del-bg / fg` | `#FEF2F2` / `#B91C1C` | `#2D1215` / `#F87171` | Strictly reserved for Diff deletions & `-M` counters |

---

## 3. Typography & Windows ClearType Rendering Rules

To guarantee round, crisp, fatigue-free CJK + Latin legibility matching native Codex / Win11 / macOS desktop quality (and eliminate narrow/boxy geometric fonts or legacy pixelated `Microsoft YaHei`):

- **UI & Prose (`--font-sans`)**:
  `"Segoe UI Variable Text", "Segoe UI Variable", -apple-system, BlinkMacSystemFont, "SF Pro Text", "PingFang SC", "Microsoft YaHei UI", "Inter", sans-serif`
- **Display & Headings (`--font-display`)**:
  `"Segoe UI Variable Display", "Segoe UI Variable", -apple-system, BlinkMacSystemFont, "SF Pro Display", "PingFang SC", "Microsoft YaHei UI", "Inter", sans-serif`
- **Monospace & Tabular Numbers (`--font-mono`)**:
  `"Cascadia Mono", "SF Mono", "Consolas", "JetBrains Mono", "PingFang SC", "Microsoft YaHei UI", ui-monospace, monospace`
  Always pair code, line numbers, diffs, and counts with `font-variant-numeric: tabular-nums`. (`"Inter"` / `"JetBrains Mono"` only activate as local fallbacks and never precede platform-native UI fonts.)
- **Anti-Aliasing Rule**: **Do NOT set `-webkit-font-smoothing: antialiased`** globally — let Windows DirectWrite ClearType render full-weight, crisp strokes without thinning CJK glyphs.
- **Zero External Font Dependency**: Use locally installed native desktop stacks (`Segoe UI Variable` + `Microsoft YaHei UI` + `Cascadia Mono` on Windows; `SF Pro` + `PingFang SC` + `SF Mono` on macOS) for zero FOUT and zero network latency.

### Relaxed Desktop Reading Scale (Zero `<13px` UI Text)
| Role | Token | Size | Line-Height / Weight |
| :--- | :--- | :--- | :--- |
| View / Thread Heading | `--fs-heading` | `17px` | `1.35` / `600` (`letter-spacing: -0.015em`) |
| Conversation Prose | `--fs-body` | `15px` | `1.7` / `400` (unified `880px` stream column, no inner `68ch` cap) |
| Sidebar, Controls, Tables, Tabs | `--fs-ui` | `14px` | `1.45` / `400–500` |
| Code Diffs, Paths, Timestamps | `--fs-code` | `13px` | `1.55` / `400–500` (`tabular-nums`) |

---

## 4. Two-Tier Information Architecture & Navigation

Instead of a flat 4-column tab grid competing for top-left attention, navigation strictly follows **frequency of use**:

### A. Primary Workspace Sidebar (`260px` wide)
1. **Top Minimal Action Pair (2 compact 14px rows, Codex rhythm)**:
   - `新建对话` — Instant zero-modal new thread in active workspace.
   - `外部会话库` — Mid-frequency cross-tool native history search & resume (6 local CLI/IDE agents).
2. **Optional `置顶` (Pinned) Section**: User-pinned high-frequency threads at top with subtle hover unpin control.
3. **Clean Workspace Tree (`工作空间`)**:
   - Project folder header with subtle hover `+` (instant new thread) and `...` quick menu (`新建红蓝评审室`).
   - Direct flat list of full thread titles under each project — **no repetitive `开发对话 / 方案评审室` subheaders** and **no right-edge mode badge suffixes** clipping titles.
   - Subtle `14px` monochrome linear icon distinguishes RFC Review Rooms from regular threads; live pulsing dot marks active runs; indented subagent progress nodes appear only beneath the active/running delegated thread.
4. **Ultra-Quiet 1-Row Footer (`44px`)**:
   - Left: `⚙ 设置` — Enters full-stage **Settings Mode**.
   - Right: Single minimal live status indicator (e.g. `● 1 运行中` or `6 引擎就绪`, clickable directly to Engine Health inside Settings). No permanent multi-row telemetry wall or `待连接` placeholders in the sidebar.

### B. Full-Stage Settings Mode (Low-Frequency Configuration & Governance)
Clicking `⚙ 设置` (or deep-linking from composer capsules `管理场景` / `管理角色`) transitions the **left sidebar** cleanly into a dedicated Settings directory (`← 返回工作区`, also `Esc` returns immediately while **preserving all composer draft text & anchors**):
- **工作流与上下文**: `业务场景` (`scenarios`), `资产同步中心` (`assets`: Skills · MCP · 记忆与规则)
- **智能体与运行环境**: `角色工坊` (`roster`), `本地引擎体检` (`engines`: 4 executable drivers + 2 read-only indexers + real quota/connection status)

---

## 5. Signature UX Flows & Conversation Rhythm

### Hero Loop ① — Codex-Calm Asymmetric Editorial Stream + Micro-Capsule Composer
- **User Messages**: Right-aligned neutral gray rounded bubble (`#F4F4F5` / `#212121`, `18px` radius, `max-width: 78%`, zero hard border, `15px` text, hover copy/time toolbar) matching Codex Desktop.
- **Agent Messages**: Borderless open canvas centered at unified `max-width: 880px` (headerless in 1v1 planner channels; minimal speaker name in group rooms), collapsed single-line thinking timer (`TurnThinkingHeader`), interleaved `TurnToolGroup` + expandable Codex Shell output cards, clickable blue `‹/› title (line N)` file citations, and crisp `15px / 1.7` GFM prose (see `docs/design/CODEX-CHAT-UI-REDESIGN-SPEC.md`).
- **Compact Subtask Delegation List**: Replaces bulky 5-column tables with scannable single-row progress entries (`[Status] [Monogram] Subtask Title` + `model · status [暂停] [审阅]`), preserving full control at 1/3 vertical height.
- **Empty Thread Starter**: Features an inline `普通任务 | 红蓝评审室` mode toggle + one-click starter prompts so starting either workflow takes one click.
- **Single-Row Micro-Capsule Footer**: Left (`Worktree/Local`, `切换场景`, optional `导演指令`), Right (`Role · Model`, `发送` or live `纠偏 / 排队 / 中止`), governed by `@container composer` rules.

### Hero Loop ④ — Integrated Active Scenario × ContextDeliveryReceipt Rail
- Directly docked atop the composer frame whenever a Scenario Profile is active.
- Shows live status dot, scenario title, naturally truncated mounted/verified asset chips (`✓` Cobalt verified vs `○` mounted), and one-click `回执 X/Y 已验证 ▾` popover trigger.
- During a live turn, Skeletal Shimmer loaders animate in the stream while newly read skills/MCP tools flip in real time from `Mounted` → `Verified`.

### Smart Diff Pane Auto-Collapse & 2-Row Streamlined Review Header
- **Smart Auto-Collapse**: Active threads with code/document changes or an open in-app File Preview open in 3-column workbench mode (`460px` right workbench pane with `文件内容 | 代码变更` dual mode); brand-new empty threads and pure discussion RFC rooms default to a collapsed right pane so the stream opens into a calm `880px` centered Codex reading space. Clicking any blue file citation opens `文件内容` mode scrolled to the target line; any newly generated edit opens `代码变更` mode (and users can toggle anytime with `Ctrl+\`).
- **2-Row Header**: Row 1 (`代码 Diff 审阅 +N -M` + `打开` + `Apply to main`), Row 2 (`<select>` Scope Picker + `Unified | Split` segmented toggle, Unified default).

---

## 6. Responsive Desktop Tiers & Honest Data Rule

- **Wide Desktop (`>= 1320px`)**: `260px` sidebar + flexible `880px`-centered stream + `460px` collapsible right workbench (`文件内容 | 代码变更`).
- **Compact Desktop (`1024px – 1319px`)**: `232px` sidebar + flexible stream + `380px` Diff pane.
- **IDE Half-Screen Split (`768px – 1023px`, e.g. `900×800`)**: Slide-over sidebar drawer (`Ctrl+B` or topbar button), topbar `对话 | 审阅` switcher, zero horizontal overflow (`scrollWidth <= innerWidth`).
- **Honest Data Mandate**: Zero fabricated percentages, fake latency numbers, or invented token savings. Show only deterministic observable counts or explicit connection states (`待连接` only inside Engine Diagnostics, never cluttering the main workspace sidebar).
