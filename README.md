# TempoDNS · Cloudflare 定时解析控制台

> 让 DNS 跟随你的时间表。按星期、跨午夜时段与 IANA 时区自动编排 Cloudflare 解析记录，把不同时间段的流量切换到不同源站。

TempoDNS 是一个面向多节点架构的自托管控制台：Web 页面完成所有配置，后台调度器持续把 Cloudflare 上指定记录的当前值与「该时段的期望值」对账，发现差异时通过 Cloudflare API 自动更新；所有凭据加密存储，所有关键操作写入审计日志。

- **线上参考实例**：<https://cfdns.zikl.dev>（仅管理员可见，无默认密码）
- **容器镜像**：`docker.zikl.dev/cloudflare-dns-scheduler:latest` / `:1.1.0`
- **技术栈**：Node.js 22 · TypeScript · Fastify 5 · React 19 · Vite · SQLite (better-sqlite3) · Caddy（宿主 TLS 终止）

---

## 功能特性

| 能力 | 说明 |
| --- | --- |
| 可视化分时规则 | 每个目标一条 Cloudflare 记录，可配置 0–50 条规则；支持星期重复、跨午夜（如 `23:00 → 06:00`）、停用单条规则、上下调整优先级 |
| 任意 DNS 内容切换 | 支持 `A`（IPv4）、`AAAA`（IPv6，RFC 5952 规范化）、`CNAME` 记录的定时切换；可配置 TTL 与灰云/橙云 |
| 兜底值 | 所有规则均未命中时使用兜底值，计划永远有确定结果；适合直接表达「白天走 A，其他时间走 B」 |
| 时区感知 | 每个目标独立配置 IANA 时区，正确计算本地时间、星期与夏令时 |
| 自动对账 + 漂移修复 | 周期性检查 Cloudflare 实际值；即使被人工改动，也会在漂移检查周期内自动纠回期望值 |
| 失败退避 | Cloudflare 临时故障时保留错误信息，按 15s → 30s → … → 5min 的封顶指数退避重试，恢复后记录 `dns.recovered` |
| HTTP 请求优化 | 先 `GET` 实际记录，仅在值不一致时 `PATCH`；不会在同步值上反复写入 |
| 总览仪表盘 | 未来 24 小时时间线、接下来切换、当前时间、同步率、近 24h 更新次数、最近动态 |
| Cloudflare 凭据管理 | Token 在线校验后 AES-256-GCM 加密入库，仅回显末 4 位；支持测试连接、轮换 Token |
| 安全认证 | 首次初始化引导令牌、Argon2id 密码、强制 TOTP 双因素、一次性恢复码、安全 Cookie 会话、CSRF/Origin 校验、限流与锁定 |
| 审计日志 | 登录尝试、MFA 失败、改密、凭据变更、目标变更、调度暂停/恢复、每次 DNS 更新/失败/恢复、验证通过/异常与 Bark 投递失败，均不记录任何密钥 |
| 切换日志 | 每次真实写入 Cloudflare 都生成独立切换记录：切换前值、实际值、触发方式（自动/手动）、写入成功/失败、错误信息、灰云/橙云标识、触发方式、写入成功/失败、验证状态、Bark 通知状态 |
| 切换后 1 分钟 DNS 验证 | 成功切换 60 秒后，调度器通过 **Cloudflare DoH (1.1.1.1)** 和 **Google Public DNS** 检查公网解析；灰云记录要求全部解析器均返回期望值，橙云记录检查公网是否可解析。支持 A / AAAA / CNAME |
| Bark 故障告警 | 切换失败、切换后 DNS 验证异常时，通过 Bark 官方 V2 `POST /push` JSON 接口推送手机通知；连续重试失败合并通知避免刷屏；支持自建 Bark 服务器、通知分组与中断级别，配置界面可发送测试通知 |
| 运维控制 | 网页一键暂停/恢复自动调度、单个目标启停、手动「立即同步」；暂停期间仍会执行已到期的事后验证 |
| 交付友好 | 多阶段 Docker 构建、非 root 运行、只读根文件系统、命名数据卷、健康检查、GitHub Actions CI |

---

## 工作原理

```mermaid
flowchart LR
    U[管理员浏览器] -->|HTTPS| C[Caddy 反向代理]
    C -->|127.0.0.1:28620| A[TempoDNS 容器]
    A --> DB[(加密 SQLite 卷)]
    A --> S[调度器 · 每 20 秒]
    S -->|GET / PATCH DNS 记录| CF[Cloudflare API v4]
    A -->|GET / PATCH 记录 · 校验| CF
```

调度器每次 tick：

1. 若全局暂停则直接返回；遍历所有已启用目标。
2. 按目标时区计算当前本地星期与分钟，规则按顺序匹配，命中第一条启用的规则即停止，否则使用兜底值。
3. 当期望值变化，或超过漂移检查周期（默认 300 秒），调用 Cloudflare 读取实时记录。
4. 实时值不同则 `PATCH` 更新并写入 `dns.updated` 审计；相同则仅刷新检查时间。
5. 每次真实 `PATCH` 成功都会写入 `switch_logs`，把验证任务安排在 60 秒后；若期间该目标又发生新的成功切换，旧任务标记为 `superseded`，避免用旧值误报。
6. 失败尝试同样写入切换日志、标记目标异常并进入退避重试；同一失败周期内首次失败立即通过 Bark 告警，后续重试仅记日志不重复推送。
7. 调度 tick 首先处理所有已到期的验证任务（即使自动调度已暂停）：灰云记录必须每个 DoH 解析器都返回期望值；验证失败同样写入日志并推送 Bark。
8. 同一目标的并发同步（调度 tick 与手动立即同步）通过队列串行化。

### 规则语义（重要）

- **开始时间包含，结束时间不包含**：`08:00 → 16:00` 在 `08:00` 生效、`16:00` 整点回落。
- **优先级从上到下**：重叠规则命中靠前的一条；可在编辑器中上移/下移、停用或删除。
- **跨午夜**：`23:00 → 06:00` 在所选日期的 23:00 生效，持续到**次日** 06:00；星期按窗口**开始日**计算。例如仅勾选周五，表示周五 23:00 到周六 06:00。
- **开始与结束不能相同**（API 会拒绝零长度规则）；全天使用请配置为兜底值。
- **时区独立**：`Asia/Shanghai` 等 IANA 时区名称，非法时区会被拒绝。
- **夏令时**：始终通过 IANA 时区数据库计算本地墙钟时间。

### 你的场景：8:00–16:00 服务器 A，其余时间服务器 B

假设 `app.example.com` 为灰云 `A` 记录，服务器 A 的 IP 为 `203.0.113.10`，服务器 B 的 IP 为 `198.51.100.20`：

1. 在 **Cloudflare 凭据** 添加仅授权该域名的 API Token。
2. 在 **解析目标** 点击「添加解析目标」，选择 `app.example.com (A)`，时区 `Asia/Shanghai`，TTL `1 分钟`，关闭橙云代理。
3. **兜底值** 填服务器 B 的 `198.51.100.20`。
4. 添加一条规则：名称「白天 · 服务器 A」，值 `203.0.113.10`，开始 `08:00`，结束 `16:00`，选择「每天」，启用并保存。
5. 保存后调度器立即对账；结果：
   - `08:00`（含）– `16:00`（不含）→ 服务器 A；
   - `16:00` – 次日 `08:00` → 兜底值服务器 B。

如果真实计划是 `16:00–07:00` 使用 B、`07:00–08:00` 使用另一台服务器，则把兜底值设为任意值，再分别为 A 与 B 添加对应时段的规则即可。所有时间按目标时区计算，不需要手动换算 UTC。

> **关于 DNS 缓存**：灰云记录 TTL 最低 60 秒，递归 DNS 与浏览器可能按 TTL 缓存旧值；部分运营商可能忽略极小 TTL。切换是秒级到分钟级的「软切换」，窗口边界期间两台服务器都应保持在线。若要求完全不受 DNS 缓存影响，需要在 DNS 前增加固定入口（反向代理/Worker）按时间选路，而不是切换解析 IP。
>
> **关于证书**：两台源站可各自使用 Caddy 的 DNS-01（`caddy-dns/cloudflare`）签发证书，不依赖当前解析指向本机，从而避免非活跃时段续期失败。

---

## 快速开始

### 1. 环境要求

- Linux x86_64 / arm64，Docker 24+ 与 Docker Compose v2+
- 一个托管在 Cloudflare 的域名
- 一个 Cloudflare API Token

### 2. 生成配置

```bash
cd /home/dockers/cloudflare-dns-scheduler
cp .env.example .env
chmod 600 .env

# 将下面两条生成的随机值分别填入 .env
openssl rand -base64 32        # MASTER_ENCRYPTION_KEY
openssl rand -base64 32        # BOOTSTRAP_TOKEN
```

`.env` 关键配置：

| 变量 | 必填 | 默认 | 说明 |
| --- | --- | --- | --- |
| `MASTER_ENCRYPTION_KEY` | 是 | — | Base64 编码的 32 字节密钥；加密 Cloudflare Token 与 TOTP 密钥。丢失后无法解密已有凭据，需要重新录入 |
| `BOOTSTRAP_TOKEN` | 是 | — | ≥24 字符的首次初始化引导令牌；管理员创建后即不可再用于初始化 |
| `PUBLIC_ORIGIN` | 建议 | — | 浏览器访问的完整 HTTPS 来源，如 `https://cfdns.zikl.dev`；用于 Origin 校验；生产环境必须为 https |
| `COOKIE_SECURE` | 生产 | `true` | 生产环境强制为 `true`，Cookie 带 `Secure` 与 `__Host-` 前缀 |
| `TRUST_PROXY` | 生产 | `true` | 仅当应用端口只绑定在回环地址、由本机 Caddy 代理时启用，用于读取真实客户端 IP |
| `PORT` / `HOST` | 否 | `8080` / `0.0.0.0` | 容器内监听地址（宿主机由 Compose 映射为 `127.0.0.1:${HOST_PORT}:8080`） |
| `DATA_DIR` | 否 | `/data` | SQLite 数据库目录（Docker 命名卷） |
| `SESSION_TTL_HOURS` | 否 | `12` | 会话绝对有效期（1–168） |
| `SESSION_IDLE_MINUTES` | 否 | `30` | 会话空闲超时（5–1440） |
| `SCHEDULER_INTERVAL_SECONDS` | 否 | `20` | 调度器 tick 间隔（5–3600 秒） |
| `DRIFT_CHECK_SECONDS` | 否 | `300` | 对已同步记录重新读取 Cloudflare 检查外部漂移的周期（30–86400 秒） |
| `CF_API_TIMEOUT_MS` | 否 | `12000` | Cloudflare API 请求超时（1000–60000 ms） |
| `DNS_VERIFY_DELAY_SECONDS` | 否 | `60` | 成功切换后等待多少秒执行公网 DNS 验证（1–3600，生产保持 60） |
| `BARK_TIMEOUT_MS` | 否 | `8000` | Bark 推送请求超时（1000–60000 ms） |
| `HOST_PORT` | 否 | `28620` | Compose 在宿主机 `127.0.0.1` 上暴露的端口 |
| `TEMPO_IMAGE` | 否 | `docker.zikl.dev/cloudflare-dns-scheduler:latest` | Compose 使用的镜像 |
| `LOG_LEVEL` | 否 | `info` | pino 日志级别；日志已脱敏 Cookie/Authorization |

生产模式的安全约束在启动时校验：`PUBLIC_ORIGIN` 必须为 `https://`，`COOKIE_SECURE` 不能为 `false`，密钥长度必须正确，配置不合法时进程直接退出并打印原因（不打印任何密钥）。

### 3. Cloudflare API Token

Cloudflare Dashboard → **My Profile → API Tokens → Create Custom Token**：

| 权限 | 范围 |
| --- | --- |
| `Zone · Zone · Read` | 仅需要的域名（Zone Resources → Include → Specific zone） |
| `Zone · DNS · Edit` | 仅需要的域名 |

不需要账户级权限，不需要其他 Zone 的权限。TempoDNS 保存时先调用 `/user/tokens/verify` 再调用 `/zones` 校验读取权限；随后所有请求固定发往 `https://api.cloudflare.com/client/v4`（只允许运维通过环境变量 `CF_API_BASE` 为测试替身改地址）。

### 4. 启动

```bash
docker compose up -d
docker compose ps
docker compose logs -f --tail=100 tempodns
```

服务启动后访问 `https://cfdns.zikl.dev`（或你的域名）进入首次初始化向导：

1. 输入 `.env` 中的 `BOOTSTRAP_TOKEN`，创建管理员用户名与强密码。
2. 扫描页面上的二维码绑定 TOTP 认证器（或手动输入密钥），输入 6 位验证码确认。
3. **立即离线保存页面一次性展示的 8 个恢复码**。勾选确认后进入控制台。
4. 在 **Cloudflare 凭据** 中添加 Token，在 **解析目标** 中创建目标与分时规则。

系统没有默认管理员、没有默认密码，也没有任何绕过初始化向导的入口。

### 5. Caddy 反向代理（HTTPS）

应用端口只绑定 `127.0.0.1:28620`，由宿主 Caddy 自动签发与终止 TLS：

```caddyfile
cfdns.zikl.dev {
    reverse_proxy 127.0.0.1:28620
}
```

```bash
caddy validate --config /etc/caddy/Caddyfile
systemctl reload caddy
```

Caddy 会自动管理 Let's Encrypt 证书并将 HTTP 308 重定向到 HTTPS。请勿将 28620 端口改为公网可访问：`TRUST_PROXY=true` 的正确性依赖只有本机代理能连接后端。

---

## 使用指南

### 解析目标编辑器

- **记录选择**：选择凭据后自动读取可访问的 Zone 与其中的 `A / AAAA / CNAME` 记录；读取失败时可切换为手动输入 32 位十六进制 Zone ID / Record ID。保存时会再次向 Cloudflare 实时读取该记录校验并确定类型。
- **目标名称**：仅用于控制台展示。
- **时区**：任意 IANA 时区，例如 `Asia/Shanghai`、`America/New_York`、`Europe/Berlin`。
- **兜底值**：必须与记录类型匹配（IPv4 / IPv6 / 主机名）。IPv6 会自动规范化为 RFC 5952 形式，避免与 Cloudflare 返回值格式不一致导致重复写入。
- **TTL**：灰云支持 60 / 300 / 600 / 900 / 1800 / 3600 / 7200 / 18000 / 43200 / 86400 秒；推荐 60。橙云记录的 TTL 固定由 Cloudflare 管理（`1`）。
- **橙云代理**：打开后客户端解析到 Cloudflare 边缘 IP，定时切换的只是回源地址；多节点直连切换建议保持关闭。
- **分时规则**：名称仅展示用；值按记录类型校验；开始/结束为 `HH:MM`；星期可单独点选或使用「每天 / 工作日 / 周末」；支持启停、上下移动、删除、最多 50 条。
- **规则预览**：编辑时基于当前草稿实时绘制未来 24 小时颜色分段，保存前即可确认切换点。
- **立即同步**：忽略退避立即读取 Cloudflare 并按当前时刻期望值对齐；即使目标被停用也可手动执行。
- **快速启停**：列表卡片右上角开关直接 PATCH 该目标；停用后不删除配置、不影响 Cloudflare 记录当前值。
- **删除目标**：只删除 TempoDNS 中的配置与规则，**不会修改或删除 Cloudflare 上的 DNS 记录**。

### 切换日志、1 分钟后 DNS 验证与 Bark 告警

左侧导航 **切换日志**（`/switches`）：

- 顶部统计可按「全部切换 / 验证通过 / 等待验证 / 验证异常 / 切换失败」筛选；每 5 秒自动刷新待验证状态，也可手动刷新。
- 每个成功切换记录切换前值、实际切换后的值、触发方式、时间与 `日志 #id`；每次切换 60 秒后由调度器自动执行验证（最迟延迟一个调度 tick，默认 20 秒）。
- **灰云 A / AAAA / CNAME**：同时查询 Cloudflare `https://cloudflare-dns.com/dns-query`（Accept: `application/dns-json`）与 Google `https://dns.google/resolve`。只有**两个解析器都返回期望值**才判定正常；任一解析器返回旧值、空结果、HTTP/超时错误或 DNS RCODE 非 0 均判定异常并展示每个解析器的实际返回。IPv6 按 RFC 5952 规范化、CNAME 忽略大小写与末尾点后再比较。
- **橙云代理记录**：客户端解析到 Cloudflare 边缘 IP，无法用回源 IP 直接比对；因此只验证公网解析器是否能返回该记录的 A/AAAA 地址。若需严格核对切换后的 IP，请使用灰云记录并配置 TTL 60 秒。
- 若记录 TTL 设得较大，公共递归 DNS 可能在 60 秒后仍返回旧缓存值；此时验证会如实标记异常并告警，建议定时切换使用 TTL 60 秒。
- 验证结果会在卡片内展示：`等待验证`（含计划检测时间与倒计时）、`验证通过`（显示两个解析器的返回）、`验证异常`（标红解析器与 observed 值、期望值）、`已被后续切换取代` 或 `未执行验证`（切换失败时）。
- **Cloudflare 写入失败**：记录切换前值、期望值、失败原因，状态 `Cloudflare 写入失败`，验证状态为未执行；首次失败立即通过 Bark 告警，同一失败周期的重试只写日志并标记「重复失败，已合并通知」，避免短时间连续轰炸手机。

**Bark 配置**（`安全设置 → Bark 手机通知`）：

1. 在 iPhone 安装 Bark App，首页复制测试地址，形如 `https://api.day.app/<device_key>/...`，其中第一段路径为 **Device Key**。
2. 在 TempoDNS 填写：
   - **Bark 服务器地址**：默认官方 `https://api.day.app`；自建 Bark 服务器填公网 `http(s)://域名[:端口][/路径前缀]`。为防 SSRF，拒绝 localhost、私网/回环/链路本地 IP、`.local/.internal` 域名、带用户名密码或查询串的 URL。
   - **Device Key**：至少 8 位的设备密钥，使用 **AES-256-GCM** 加密存储，页面只显示末 4 位；编辑时留空保持原密钥。
   - **通知分组**：默认为 `TempoDNS`，同组通知在 Bark 内聚合。
   - **中断级别**：`active`（默认）/ `timeSensitive`（时效性）/ `passive`（静默）/ `critical`（重要警告，需 Bark 授权）。
   - **启用 Bark 告警** 开关；保存后点击 **发送测试通知**，后端调用已保存配置并提示结果。
3. 通知内容采用官方 V2 JSON：`POST {server}/push`，请求体包含 `device_key`、`title`、`body`、`group`、`level`、`url`（点击打开 TempoDNS 的切换日志页）。成功响应为 HTTP 200 且 JSON `code=200`；网络错误、超时、非 200 或 Bark 错误码都会写入切换日志的 `barkStatus/barkError` 与审计日志（`bark.failed` / `bark.test_failed`），不记录 Device Key。
4. 触发条件：Cloudflare 切换失败（每次失败周期首次）、或切换 60 秒后 DNS 验证异常。切换成功且验证通过不推送；Bark 未配置/未启用/重复失败被抑制都会显示在切换日志中。
5. 参考 Bark 官方文档：<https://bark.day.app/#/en-us/tutorial>、<https://bark.day.app/#/en-us/params>；本项目按 Bark Server V2 API 实现。

### 仪表盘与审计

- **运行总览**：指标卡（目标数、同步率、24h 更新次数、下一次切换倒计时）、每个目标未来 24 小时时间线（每 5 分钟采样，橙黄色为兜底值、青色/紫色为规则）、接下来切换列表、最近动态、当前本地时钟。前端每 7 秒轮询状态，页面不可见时暂停。
- **操作审计**：按类别（DNS 同步 / 登录与安全 / 解析目标 / Cloudflare 凭据 / 调度器）筛选，分页加载；记录操作者（管理员或 `scheduler`）、来源 IP、时间、摘要。
- **安全设置**：修改密码（成功后注销全部会话）、重新生成恢复码（需要当前密码 + 当前 TOTP 动态码）、查看安全基线。

### 暂停/恢复

顶部「暂停调度」立即写入数据库：自动 tick 不再修改任何 Cloudflare 记录；页面横幅提示；手动立即同步仍可用。恢复后立即触发一轮对账。适合维护窗口或人工接管。

---

## 安全设计

完整威胁模型与运维建议见 [SECURITY.md](./SECURITY.md)。核心措施：

| 层面 | 实现 |
| --- | --- |
| 身份 | 无默认账户；高熵一次性引导令牌初始化；唯一管理员 |
| 密码 | Argon2id（64 MiB / 3 次迭代）、12+ 字符与三类字符策略；未知用户名也执行 dummy verify 降低时序枚举 |
| 双因素 | 强制 RFC 6238 TOTP，绑定需验证码确认；时间步防重放；8 个 80-bit 一次性恢复码（仅存 SHA-256）；可凭密码 + TOTP 重新生成并立即作废旧码 |
| 会话 | 256-bit 随机 token，仅存 SHA-256；`__Host-` + `HttpOnly` + `Secure` + `SameSite=Strict`；空闲超时 + 绝对过期；改密撤销全部会话 |
| CSRF / 跨站 | 每会话随机 CSRF Token，所有已认证写请求校验 `X-CSRF-Token`；全 API 写请求校验 `Origin`、`Sec-Fetch-Site` 与 `application/json`；不启用 CORS |
| 暴力破解 | `@fastify/rate-limit` 全局 IP 限流 + 登录/MFA/初始化独立限额；密码与 MFA 失败按 IP/用户名指数锁定（5 次后 30s 起，最长 15 分钟） |
| 密钥加密 | Cloudflare Token 与 TOTP 密钥 AES-256-GCM；随机 96-bit IV；AAD 绑定记录 ID；API 永不返回明文；数据库文件 0600 |
| 输入校验 | Zod schema + 类型特定语法校验 + 长度/数量上限；仅允许 A/AAAA/CNAME；ID 必须 32 位 hex；仅固定 Cloudflare API 出站，超时控制 |
| Web 加固 | Helmet CSP（`default-src 'self'`, `script-src 'self'`, 无外部脚本/字体/CDN, `frame-ancestors 'none'`）、HSTS、升级不安全请求、COOP/CORP、`nosniff`、`no-referrer`、API `no-store`、`X-Robots-Tag: noindex` |
| 日志 | pino 对 Cookie/Authorization/Set-Cookie 脱敏；审计日志严格白名单内容；错误响应不回显堆栈；Cloudflare 错误文案统一映射 |
| 容器 | 多阶段构建、非 root `node` 用户、`tini` 作为 PID1、只读根文件系统、tmpfs `/tmp`、`cap_drop: ALL`、`no-new-privileges`、PID 限制、内存限制、日志轮转、健康检查 |
| 供应链 | `package-lock.json` 锁定依赖；GitHub Actions 执行 typecheck + 44 项自动化测试 + 构建 + Docker 构建 |

### 账号恢复

- 丢失认证器：使用保存的恢复码登录（每个仅一次）。若全部恢复码也丢失，删除 `tempodns_data` 卷后重新初始化即可恢复服务（Cloudflare Token 需重新录入，Cloudflare 上已有记录不受影响）。
- 修改密码后当前会话全部失效，需用新密码重新完成密码 + TOTP 登录。

### 备份与密钥

```bash
# 备份数据卷（包含加密凭据、目标、规则、审计日志、会话哈希）
docker run --rm -v tempodns_data:/data -v "$PWD/backups:/backup" alpine \
  sh -c 'tar czf /backup/tempodns-$(date +%Y%m%d-%H%M%S).tgz -C /data .'
```

将 `MASTER_ENCRYPTION_KEY` 保存在密码管理器中，**不要**与备份放在同一位置。轮换主密钥需重新录入 Cloudflare Token 与重新绑定 TOTP；轮换 Token 可直接在凭据编辑中填写新 Token，校验通过后原子替换。

---

## Docker 构建与发布

### 本地构建并启动

```bash
docker build -t docker.zikl.dev/cloudflare-dns-scheduler:1.1.0 \
             -t docker.zikl.dev/cloudflare-dns-scheduler:latest .
docker compose up -d --force-recreate
```

### 推送镜像

```bash
docker login docker.zikl.dev
docker push docker.zikl.dev/cloudflare-dns-scheduler:1.1.0
docker push docker.zikl.dev/cloudflare-dns-scheduler:latest
```

也可带构建元数据：

```bash
docker build \
  --build-arg VERSION=1.1.0 \
  --build-arg VCS_REF="$(git rev-parse --short HEAD)" \
  --build-arg BUILD_DATE="$(date -u +%Y-%m-%dT%H:%M:%SZ)" \
  -t docker.zikl.dev/cloudflare-dns-scheduler:1.1.0 \
  -t docker.zikl.dev/cloudflare-dns-scheduler:latest .
```

镜像基于 `node:22-bookworm-slim`，最终阶段仅保留生产依赖、编译后的 `dist/` 与 `package.json`；入口为 `tini -- node dist/server/index.js`，默认以 UID/GID `node` 运行，数据写入 `/data`。

Compose 关键加固：

```yaml
ports: ["127.0.0.1:28620:8080"]
read_only: true
tmpfs: ["/tmp:size=16m,mode=1777"]
security_opt: ["no-new-privileges:true"]
cap_drop: ["ALL"]
pids_limit: 128
mem_limit: 512m
volumes: ["tempodns_data:/data"]
```

更新部署：

```bash
docker compose pull
docker compose up -d
docker image prune -f
```

---

## 本地开发与测试

```bash
npm ci
npm run typecheck      # 服务端 + 前端 TypeScript 严格检查
npm test               # Vitest：schedule / crypto / DoH 验证 / Bark / API 集成 / Modal 焦点回归，共 44 项
npm run build          # tsc 服务端 + Vite 前端 -> dist/
npm start              # 需提供环境变量，见 .env.example
```

开发模式前端热更新：终端 A `npm run dev:web`（Vite 5173 代理 `/api` 到 8080）；终端 B 编译服务端并运行：

```bash
npm run build:server
NODE_ENV=development MASTER_ENCRYPTION_KEY="$(openssl rand -base64 32)" \
BOOTSTRAP_TOKEN="dev-bootstrap-token-at-least-24-chars" \
DATA_DIR=./data COOKIE_SECURE=false TRUST_PROXY=false \
PUBLIC_ORIGIN=http://localhost:5173 \
node dist/server/index.js
```

后端测试不访问真实 Cloudflare：`tests/api.test.ts` 注入确定性的 Cloudflare API 替身，覆盖首次初始化与 TOTP 绑定、MFA 登录、恢复码单次使用与重放保护、改密撤销会话、CSRF/Origin/Content-Type 拒绝、限流、凭据加密与无明文回显、目标/规则校验、按时段 PATCH 与回切、漂移修复、失败退避与手动恢复、凭据占用保护、审计日志敏感信息检查。`tests/schedule.test.ts` 覆盖边界包含性、优先级、跨午夜、星期、下一次切换、时间线和 DST；`tests/crypto.test.ts` 覆盖 GCM 篡改检测、Argon2id、RFC 6238 测试向量、恢复码规范化。`tests/modal-focus.test.ts` 在 jsdom 中回归验证：父组件定时重渲染、`busy` 状态切换时，模态框不会抢占用户正在编辑的输入框焦点，并且关闭后正确恢复焦点。`tests/dns-verifier.test.ts` 覆盖 A/AAAA/CNAME 规范化、全部解析器通过的判定、单解析器旧值/失败/空结果、NXDOMAIN/HTTP 错误、橙云可达性以及 Bark URL 私网/凭据 SSRF 校验。`tests/api.test.ts` 额外覆盖 Bark 密钥加密与测试推送、切换日志落库、59.999s 不提前验证、60s 验证、旧待验证任务被新切换取代、验证异常/单解析器陈旧告警、Cloudflare PATCH 失败立即告警与重试抑制、Bark 投递失败记录。

---

## API 摘要

除 `/api/health`、`/api/auth/status`、`/api/setup*`、`/api/auth/login`、`/api/auth/mfa` 外，全部需要有效会话；写请求还需 `Content-Type: application/json`、同源 `Origin`（若存在）与 `X-CSRF-Token`。API 响应均为 JSON 且 `Cache-Control: no-store`。

| 方法 | 路径 | 用途 |
| --- | --- | --- |
| GET | `/api/health` | 存活探针（无敏感信息） |
| GET | `/api/auth/status` | 初始化状态、是否已认证、CSRF Token |
| POST | `/api/setup` · `/api/setup/resume` · `/api/setup/confirm` | 首次初始化 / 恢复未完成绑定 / 确认 TOTP 并签发会话与恢复码 |
| POST | `/api/auth/login` · `/api/auth/mfa` · `/api/auth/logout` | 密码步骤 / 动态码或恢复码步骤 / 注销 |
| POST | `/api/auth/change-password` · `/api/auth/recovery-codes` | 改密并撤销全部会话 / 重新生成恢复码 |
| GET | `/api/status` | 调度器运行态、统计、各目标期望值/状态/下一次切换 |
| GET/POST/PATCH/DELETE | `/api/integrations` · `/api/integrations/:id` | 凭据增删改查（仅末 4 位） |
| POST | `/api/integrations/:id/test` | 校验 Token 有效性 + Zone 读取权限 |
| GET | `/api/integrations/:id/zones` · `/api/integrations/:id/zones/:zoneId/records` | 代理浏览 Cloudflare Zone 与受支持的记录 |
| GET/POST/PATCH/DELETE | `/api/targets` · `/api/targets/:id` | 目标及规则增删改查 |
| POST | `/api/targets/:id/apply` | 立即同步（强制读取并按当前期望值写入） |
| GET | `/api/switches?filter=&limit=&offset=` | 分页切换日志与验证详情；`filter`: `all` / `pending` / `passed` / `verify_failed` / `failed`，同时返回全局统计 |
| GET/PUT | `/api/notifications/bark` | 读取/保存 Bark 设置；GET 仅返回 Device Key 末 4 位，PUT 留空 `deviceKey` 保持原密钥 |
| POST | `/api/notifications/bark/test` | 使用已保存配置发送 Bark 测试通知（官方 V2 `/push` JSON） |
| GET | `/api/audit?limit=&offset=&action=` | 分页审计日志（`action` 为前缀，如 `dns.`、`auth.`、`bark.`；支持下划线完整匹配） |
| POST | `/api/scheduler` | `{ "paused": true | false }` 暂停/恢复自动调度（已有待验证任务仍会执行） |

---

## 目录结构

```text
cloudflare-dns-scheduler/
├── Dockerfile                  # 多阶段构建 + 非 root 加固运行时
├── docker-compose.yml          # 回环端口、只读根、命名卷、资源限制
├── .env.example                # 配置模板（不含真实密钥）
├── SECURITY.md                 # 安全策略与威胁模型
├── .github/workflows/ci.yml    # typecheck + test + build + docker build
├── src/
│   ├── shared/schedule.ts      # 纯函数：时区/星期/跨午夜/下一次切换/24h 时间线
│   ├── server/
│   │   ├── index.ts            # 启动、信号优雅退出
│   │   ├── config.ts           # 环境变量校验
│   │   ├── app.ts              # Fastify 应用、安全插件、路由、静态 SPA
│   │   ├── auth.ts             # Argon2id + TOTP + 恢复码 + 会话 + 锁定
│   │   ├── crypto.ts           # AES-256-GCM / Base32 / TOTP / 恢复码
│   │   ├── cloudflare.ts       # Cloudflare API v4 客户端与错误映射
│   │   ├── scheduler.ts        # 对账、漂移修补、退避、切换日志、到期验证、目标级串行队列
│   │   ├── dns-verifier.ts     # 公网 DoH 验证器（Cloudflare 1.1.1.1 + Google，A/AAAA/CNAME）
│   │   ├── bark.ts             # Bark V2 客户端、配置加密、URL 校验与发送结果
│   │   ├── switch-logs.ts      # 切换日志行 → API DTO 映射
│   │   ├── targets.ts          # 数据模型、记录值规范化、TTL/星期校验
│   │   ├── db.ts               # SQLite schema、WAL、外键
│   │   ├── audit.ts            # 审计日志写入与分页
│   │   └── errors.ts           # HttpError
│   └── web/                    # React 控制台
│       ├── App.tsx             # 认证门卫、轮询、外壳、导航
│       ├── api.ts / format.ts / types.ts / auditMeta.ts
│       ├── components/ui.tsx   # Toast、Modal、Toggle、PasswordInput、恢复码等
│       ├── components/Timeline.tsx
│       ├── pages/AuthScreens.tsx, Dashboard.tsx, Targets.tsx,
│       │         Integrations.tsx, Switches.tsx, Activity.tsx, Settings.tsx
│       └── styles.css          # 深色运营控制台设计系统 + 响应式
├── public/favicon.svg
└── tests/                      # schedule · crypto · dns-verifier · modal-focus · api (44 tests)
```

---

## 已知边界与运维提示

- **仅切换记录内容，不创建记录**：目标必须已存在于 Cloudflare，且为 `A`、`AAAA` 或 `CNAME`；`TXT`、`MX`、`NS` 等不支持定时切换。
- **一条目标对应一条记录**；多个域名/子域请分别创建目标（均可在同一控制台管理）。
- **灰云 TTL 生效下限 60 秒**，切换受递归缓存影响；橙云模式客户端看到的是 Cloudflare IP，只切换回源。
- **单实例调度器**：SQLite 与进程内队列针对单实例设计；请勿对同一数据库启动多个副本，否则可能出现重复对账请求（PATCH 幂等，但审计冗余）。
- **Cloudflare 速率限制**：调度 tick 默认 20 秒，仅对需检查目标发 GET；失败指数退避；数百目标以内完全在免费 API 限额内。若只有少量环境可在 `.env` 调整 `SCHEDULER_INTERVAL_SECONDS` / `DRIFT_CHECK_SECONDS`。
- **手动在 Cloudflare 临时改值**：会在下一次漂移检查被改回；需要人工接管时请先暂停自动调度。
- **升级/重启**：状态在 `/data` SQLite 卷，重启后自动恢复调度；容器只读根文件系统是设计行为。

---

## License

MIT © 2026 ZikL-fe
