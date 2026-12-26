# M5 ⑦ 移动端最小面 · 安全评审记录

> 依据：07-FINAL-DESIGN §9 决策记录「移动端：本轮只留『只读 + 批准』最小面（本地 HTTPS + 一次性配对码）」
> + §12 风险 4「移动端最小面的鉴权（一次性配对码 + 短时效 token）需要安全评审」+ §7（无既有契约）。
> 本文**先于实现**写定威胁模型与控制项；实现完成后回填「落地验证」列（见 §6）。
> 结论先行：**本轮移动端只做「看 + 批准/拒绝」，不上 diff / 文件内容 / 终端 / 设置；配对码一次性、短时效 token 可轮换可吊销；移动端 token 与 daemon 主 token 互不接受。**

---

## 1. 威胁模型（我们要防什么）

| # | 威胁 | 说明 | 控制项 |
| :-- | :-- | :-- | :-- |
| T1 | 同网段攻击者嗅探 / 冒充 daemon | 明文 HTTP 或无证书校验时，配对码与 token 可被截获 | 仅 HTTPS（TLS ≥1.2）；自签证书 + **指纹在启动时打印并写入 daemon info**；配对码只在 TLS 内传输 |
| T2 | 配对码被暴力猜解 | 6 位数字只有 ~20 bit 熵，5 分钟内可被枚举 | 配对码 **8 位 × 32 字符集 ≈ 40 bit**；**单次有效**；**5 次错误即作废**；常量时间比较；5 分钟过期 |
| T3 | token 长期有效 / 泄露后长期可用 | 长寿命 bearer 等于长期后门 | token **256 bit 随机**、**30 分钟固定有效期**、**不落盘**（daemon 重启即全部失效）、可**轮换**（旧 token 立即吊销）、可**显式吊销** |
| T4 | CSRF / 跨站调用 | 手机浏览器打开恶意页面后自动带上凭据发请求 | **不使用 Cookie**；token 只走 `Authorization` 头；所有写操作要求自定义头 `X-Mobile-Client: 1`（触发 CORS 预检，服务端不发任何 `Access-Control-*`）；`Origin` 若存在必须等于 `https://<本次请求的 Host 头>`（否则 403）；`Sec-Fetch-Site: cross-site` 一律拒绝 |
| T5 | 越权面（移动端被用来做超出「看 + 批准」的事） | 如果移动端能拿到主 token 或能访问 diff / 终端 / 设置，等于把整个控制台搬上网 | 移动端是**独立 listener + 独立路由白名单**（§3）；**主 daemon token 在移动端不被接受**，**移动端 token 在主 listener 不被接受**；白名单外的路径一律 404；**不做 diff / 文件内容 / 终端 / 设置 / 取消计划 / 改配置** |
| T6 | 误批准放大 | 「本会话允许」会把一次批准变成长期授权 | 移动端**只提供 `allow_once` 与 `deny`**（不提供 `allow_session`）；计划只提供「批准执行」，不提供「中止 / 改计划 / 取消」 |
| T7 | 拒绝服务 / 资源耗尽 | 无限请求体 / 无限并发 | 请求体上限 16 KiB；配对码 5 次错误即作废；**未做速率限制**（见 §6 如实登记） |

## 2. 配对码（一次性）

| 项 | 取值 | 理由 |
| :-- | :-- | :-- |
| 熵 | 8 位 × 32 字符集（Crockford base32，去掉 I/L/O/U 等易混字符）= 2^40 ≈ 1.1×10¹² | 远高于「5 分钟内可枚举」阈值；比 6 位数字高 2^20 倍 |
| 有效期 | **5 分钟**（从生成起） | 只覆盖「掏出手机 → 扫码/输入」这一段 |
| 使用次数 | **1 次**（成功配对即作废） | 截获后也无法复用 |
| 错误次数 | **5 次错误 → 该配对码立即作废**（需在机器端重新生成） | 把在线枚举的窗口压到 5 次 |
| 比较方式 | `crypto.timingSafeEqual`（等长填充后） | 防时序侧信道 |
| 存储 | 仅内存（daemon 重启即失效）；**不写日志、不写 daemon info** | 配对码等同一次性口令 |
| 展示 | 机器端终端输出 + （可选）daemon info 中的**指纹**；不写进任何 API 响应 | — |

## 3. 短时效 token

| 项 | 取值 | 理由 |
| :-- | :-- | :-- |
| 生成 | `crypto.randomBytes(32)` → base64url（256 bit） | 不可预测 |
| 有效期 | **30 分钟固定**（不滑动续期） | 滑动续期会让「一次泄露 = 永久在线」 |
| 轮换 | `POST /m/api/token/rotate` → 发新 token 并**立即吊销旧 token** | 手机端可主动续命而不留旧凭据 |
| 吊销 | `POST /m/api/token/revoke`（当前 token）+ 机器端 `POST /m/admin/revoke-all`（用配对码所在会话不可用时由 CLI 触发） | 丢失手机时可一键全断 |
| 存储 | 仅内存；**不落盘** | daemon 重启 = 全部失效（最省事的全局吊销） |
| 作用域 | `mobile:read`（看）+ `mobile:approve`（批准/拒绝） | 与主 token 的全权限隔离 |
| 路由白名单 | `GET /m`（页面）、`POST /m/pair`、`GET /m/api/pending`、`POST /m/api/permissions/:id/resolve`、`POST /m/api/plans/:id/approve`、`POST /m/api/token/rotate`、`POST /m/api/token/revoke` | 白名单外一律 404（不泄露路由存在性） |

## 4. Origin / CSRF

- **无 Cookie、无 Basic Auth、无 URL 里的 token**（token 只在 `Authorization: Bearer`）。
- 写操作必须带 `X-Mobile-Client: 1`（自定义头在跨站请求里不能被「简单请求」自动带上）。
- `Origin` 头：若存在，必须等于 `https://<本次请求的 Host 头（含端口）>`；否则 403。
  （不能用**绑定地址**——生产默认绑 `0.0.0.0`，手机以 LAN IP 访问时会被误判成跨站；复核 P1-1 已修。）
  跨站页面的 Host 由浏览器固定为攻击目标，因此仍会被拒；DNS rebinding 情形另有「无 Cookie + 自定义头 + 无 CORS」两道与 Origin 无关的防线。
- `Sec-Fetch-Site: cross-site` → 403。
- 不提供 CORS 头（**不允许任何跨源读取**）。

## 5. 越权面盘点（移动端**不能**做的事）

| 能力 | 移动端 | 说明 |
| :-- | :-- | :-- |
| 看「需要你」的待办（权限请求摘要 / 待批准计划摘要） | ✅ | 只含决策所需字段：工具名、类别、描述、目标路径、命令、计划标题与子任务数 |
| 批准一次权限（`allow_once`） / 拒绝（`deny`） | ✅ | 与桌面「仅允许本次」同语义 |
| 批准执行计划 | ✅ | 批准后才创建 worktree（与桌面同一 service） |
| 本会话允许（`allow_session`） | ❌ | 放大授权面 |
| diff / 文件内容 / 终端 / 产物 | ❌ | 07 §9「本轮只留只读 + 批准」，且 diff 需要全宽审阅 |
| 取消 / 中止 / 改计划 / 换人 / 插话 | ❌ | 需要桌面上下文 |
| 设置 / 角色 / 记忆与规则 / 引擎 | ❌ | 配置面 |
| 读取或使用 daemon 主 token | ❌ | 主 token 在移动端**不被接受**；移动端 token 在主 listener **不被接受** |
| 创建工作区 / 删除任何东西 | ❌ | 破坏性操作 |

**残余风险（如实登记）**：
1. 批准权限 = 允许 agent 动文件，这是产品语义本身；移动端不放大（只 `allow_once`）。
2. 自签证书需要用户首次在手机上确认指纹（TOFU）；本轮不做证书钉扎 UI。
3. 移动端能批准计划 → 计划会创建 worktree 并开始执行；这是「批准」的本义，不算越权，但**手机端看不到 diff**，因此批准前只能依据摘要——与 07 §9 的取舍一致。

## 6. 落地验证（实现后回填）

契约测试：`packages/daemon/src/transport/mobile/mobile-server.test.ts`（14 条）+ `mobile-wiring.test.ts`（真实 daemon 接线，1 条）。
变异：`evidence/m5-mutation-n`（去掉 CSRF 守卫）、`m5-mutation-o`（接受主 token）、`m5-mutation-p-r2`（token 永不过期）——三处全红。

| 控制项 | 契约测试 | 状态 |
| :-- | :-- | :-- |
| 配对码一次性 | 「配对码一次性：第二次使用 → 401」 | ✅ 实测通过 |
| 配对码过期 | 「配对码一次性 / 过期 / 5 次错误作废」（纯逻辑） | ✅ |
| 错误 5 次作废 | 「错误配对码 5 次即作废（第 6 次即使正确码也 401）」 | ✅ |
| token 过期 | 「token 过期 → 401；轮换吊销旧 token → 401」 | ✅（变异 p 红） |
| token 轮换吊销旧 token | 同上 | ✅ |
| 越权路径 | 「无凭据 401；主 daemon token 不被接受；白名单外路径 404；无 diff / 文件内容」 | ✅（变异 o 红） |
| CSRF / Origin | 「缺自定义头 → 403；跨站 Origin → 403；cross-site → 403」+「合法同源 Origin → 放行」 | ✅（变异 n 红；复核 P1-1 修复后补了同源用例） |
| 只看 + 批准/拒绝，不含 diff | 「响应体不含 diff / 文件内容字段」+ 「只接受 allow_once / deny」 | ✅ |
| HTTPS | 「明文 HTTP 访问被拒绝」+ 「自签证书 TLS 握手成功且可被自身 CA 校验」 | ✅ |
| 独立 listener（不与主端口混用） | `mobile-wiring.test.ts`：移动端端口 ≠ 主端口；配对码只在 stderr 输出 | ✅ |

**实现事实（如实）**：
- 配对码字母表 = Crockford base32（32 字符集），8 位 ≈ 2^40 熵；5 分钟 TTL；一次性；5 次错误作废；常量时间比较。
- token = `crypto.randomBytes(32)` base64url；30 分钟固定有效期；不落盘；可轮换（立即吊销旧 token）/ 可显式吊销 / 可全量吊销。
- 移动端只提供 `allow_once` 与 `deny`；不提供 `allow_session`。
- 证书：纯 `node:crypto` 手工 DER 编码的 X.509 v3（RSA-2048 / SHA-256，SAN 含监听 IP 与 localhost），**零原生二进制**；指纹在启动时打印。
- 默认**不启**：`AGENT_DELEGATE_MOBILE=1` 才起移动端 listener（`AGENT_DELEGATE_MOBILE_HOST` / `AGENT_DELEGATE_MOBILE_PORT` 可选）。

**未做（如实登记）**：证书钉扎 UI、手机端扫码入口、推送通知；**没有任何速率限制**（既无每 token 限流，
配对端点也只有「5 次错误作废」这一道，不做时间窗限流）。写操作靠 token + 同源守卫 + 自定义头。
