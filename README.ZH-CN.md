# Agent Email

[English](README.md) | [简体中文](README.ZH-CN.md)

[![Deploy to Cloudflare](https://deploy.workers.cloudflare.com/button)](https://deploy.workers.cloudflare.com/?url=https://github.com/MallocPointer/agent-email)

**给你的 Agent 配一个真正的邮箱 —— 基于 Cloudflare Workers。**

Agent Email 是一个面向个人和 AI Agent 的自托管无服务器邮件系统。它提供一个真实域名邮箱、网页收件箱/管理后台、带附件的发信、基于 Durable Object Alarm 的定时发件、收件人分组，以及一套给 Agent 用的 skill 和命令行工具。

[Agent Skill](skills/agent-email/SKILL.md) · [MIT 协议](LICENSE)

---

## 功能特性

- **真实域名邮箱** — 通过 Cloudflare Email Routing 收信，通过 Cloudflare Email Sending 发信。
- **网页收件箱与管理后台** — 读信、搜索、发信、管理地址、查看发件箱，所有配置都在网页里完成。
- **附件能力** — 支持收取和发送附件；即时发信和定时发信都支持最多 32 个附件 / 编码后 25 MiB 总大小。
- **定时发件任务** — 支持一次性未来时刻，也支持周期任务：起止日期、多个时间点、星期、时区。
- **收件人分组** — 定时任务可以复用收件人分组。
- **Durable Object Alarm 调度** — 不再每分钟跑 Cron；调度器平时休眠，到点才被唤醒。每天 00:00 UTC 的 Cron 只做兜底清理和恢复。
- **任务生命周期管理** — 支持按关键词、类型、状态、覆盖时间段筛选；支持单条删除、批量清理已完成任务；可选“完成后 30 天自动删除”。
- **Agent Skill 与 CLI** — `mail.py` 可以读信、下载附件、带附件发信、创建和管理定时任务；全部走普通 `/api/*` 鉴权，不需要后台密码和 Cloudflare 挑战。
- **默认私有** — 单邮箱模式、地址密码登录、可选站点密码、管理员密码，禁止公开注册。
- **低资源消耗** — 运行在 Cloudflare Workers、D1、R2 和 Durable Objects 上，空闲时资源开销很小。

---

## 快速部署

### 方式一：Cloudflare 一键部署

点击按钮：

[![Deploy to Cloudflare](https://deploy.workers.cloudflare.com/button)](https://deploy.workers.cloudflare.com/?url=https://github.com/MallocPointer/agent-email)

Cloudflare 会把仓库克隆到你的 GitHub 账号，自动准备所需资源（D1、R2、Durable Object），提示填写密钥，然后执行构建和部署。部署会使用根目录的 `wrangler.toml` 和 `package.json`：

- 构建命令：`pnpm run build`
- 部署命令：`pnpm run deploy`
- 根目录：`/`

部署命令会在部署前自动执行 `db/schema.sql`，新部署的 D1 数据库会直接带有全部表结构。

### 方式二：Fork 后连接 Cloudflare Workers Builds 手动部署

1. Fork [MallocPointer/agent-email](https://github.com/MallocPointer/agent-email) 到你的 GitHub。
2. 打开 Cloudflare Dashboard → **Workers & Pages → Create → Import a repository**（或 **Workers Builds**），选择你的 fork。
3. 填写：
   - **Root directory**：`/`
   - **Build command**：`pnpm run build`
   - **Deploy command**：`pnpm run deploy`
4. 在 **Settings → Variables and Secrets** 中添加密钥：
   - `JWT_SECRET`：一串足够长的随机字符串（`openssl rand -hex 32`）
   - `ADMIN_PASSWORDS`：JSON 数组，例如 `["your-admin-password"]`
   - `PASSWORDS`：可选 JSON 数组，例如 `["your-site-password"]`
5. 首次部署前或部署后，修改 `wrangler.toml` 里的域名配置（见下文），提交后 Workers Builds 会自动重新部署。

### 方式三：本地 Wrangler 手动部署

前提：Cloudflare 账号、Node.js 20+、pnpm，以及一个已托管在 Cloudflare 并开启 Email Routing / Email Sending 的域名。

```bash
git clone https://github.com/MallocPointer/agent-email.git
cd agent-email

# 1. 安装根目录工具
npm install

# 2. 创建 D1 和 R2（如果还没有）
npx wrangler d1 create agent-email-db
npx wrangler r2 bucket create agent-email-attachments

# 3. 把返回的 database_id 填进 wrangler.toml 和 worker/wrangler.toml

# 4. 设置密钥
npx wrangler secret put JWT_SECRET
npx wrangler secret put ADMIN_PASSWORDS
npx wrangler secret put PASSWORDS   # 可选

# 5. 构建前端 + 安装 Worker 依赖
pnpm run build

# 6. 初始化 D1 表结构并部署
pnpm run deploy
```

> 修改完 `wrangler.toml` 后，也可以直接执行 `pnpm run build && pnpm run deploy`。

---

## 配置你的域名

模板中统一使用 `example.com` 作为占位域名，可安全提交到公开仓库。正式使用前请替换。

### 1. 修改 Wrangler 变量

编辑根目录 `wrangler.toml`（如果用本地 Worker 开发，也同步修改 `worker/wrangler.toml`）：

```toml
[vars]
DOMAINS = ["yourdomain.com"]
DEFAULT_DOMAINS = ["yourdomain.com"]
AGENT_ADDRESS = "agent@yourdomain.com"
SEND_MAIL_DOMAINS = ["yourdomain.com"]
TITLE = "Agent Email"
```

修改发信 binding：

```toml
[[send_email]]
name = "SEND_MAIL"
allowed_sender_addresses = ["agent@yourdomain.com"]
```

可选的邮件页面自定义域名：

```toml
[[routes]]
pattern = "mail.yourdomain.com"
custom_domain = true
```

### 2. 开启 Email Routing 收信

在 Cloudflare Dashboard → 你的域名 → **Email → Email Routing**：

1. 启用 Email Routing，并按提示配置 DNS 记录。
2. 创建路由规则：
   - 地址：`agent@yourdomain.com`
   - 动作：**Send to a Worker**
   - Worker：你部署的 Worker（默认名称 `agent-email`）

### 3. 开启 Email Sending 发信

在 Cloudflare Dashboard → 你的域名 → **Email → Email Sending**：

1. 为 `yourdomain.com` 启用 Email Sending。
2. 确认发件地址 `agent@yourdomain.com` 已允许。
3. 修改 `allowed_sender_addresses` 后重新部署。

### 4. 初始化管理员和邮箱

1. 打开 `https://<你的 Worker 域名>/admin`，使用以下账号登录：
   - 用户名：`ADMIN_USERNAME`（默认 `admin`）
   - 密码：`ADMIN_PASSWORDS` 中的任意一个
2. 创建一个邮箱地址 `agent@yourdomain.com`（或你喜欢的地址），并设置邮箱密码。
3. 用邮箱密码登录邮件页面，或者直接使用 Agent Skill CLI。

### 密钥格式

| 密钥 | 必填 | 格式 | 说明 |
| --- | --- | --- | --- |
| `JWT_SECRET` | 是 | 随机字符串 | 签发地址 / 管理员 JWT |
| `ADMIN_PASSWORDS` | 是 | JSON 字符串数组 | `/admin` 后台密码 |
| `PASSWORDS` | 否 | JSON 字符串数组 | `/api/*` 和网页的站点级密码 |

示例：

```bash
npx wrangler secret put ADMIN_PASSWORDS
# 粘贴：["your-admin-password"]
npx wrangler secret put PASSWORDS
# 粘贴：["your-site-password"]
```

**不要把 `.dev.vars`、`.env` 或真实密钥提交到仓库。**

---

## Cloudflare WAF 与后台删除

Agent Email 有两条不同的 HTTP 路径，需要区别配置 Cloudflare WAF：

- **`/api/*`（包括 `/api/scheduler/*`）是邮箱和 Agent API。** 由邮箱 JWT 和可选站点密码保护，Agent、Skill CLI 和脚本会直接调用这些接口。如果 Cloudflare WAF 对 `/api/*` 发起浏览器挑战，这些客户端只会拿到一个 HTML 挑战页而不是 JSON。请让 `/api/*` 跳过 WAF 挑战（或放在 WAF 跳过保护规则里）。
- **`/admin/*` 是浏览器管理后台。** 使用管理员用户名/密码，可以额外套一层 Cloudflare WAF 浏览器挑战。但如果 WAF 规则对 `/admin/*` 的非 GET 方法发起 Managed Challenge，或者“跳过保护”规则只放行了 `GET`/`POST`，那么 `DELETE`/`PUT`/`PATCH` 请求会在到达 Worker 之前直接收到 `403` HTML 挑战页。浏览器后台里的 `fetch()` 无法完成交互式挑战，表现出来的就是“删除已完成任务失败”“清理已完成没反应”，但实际上 Worker、定时任务和“完成后自动删除”设置都没有问题。这是 WAF / 跳过保护规则的设计问题，不是任务自动删除选项的问题。

### 内置的后台删除兼容

前端已经自动绕开这个非 GET 的后台挑战：所有 `DELETE /admin/*` 请求会以 `POST /admin/*` 发出，并附带 `x-http-method-override: DELETE` 请求头；`worker/src/worker.ts` 在请求通过 Cloudflare 后把它还原成 `DELETE`。Worker 仍然执行原来的管理员鉴权校验，不会降低安全性。

### 推荐的 Cloudflare 配置

1. 为 `/api/*` 添加 WAF 跳过规则，保证 Agent 和 `mail.py` 不会被浏览器挑战拦截。
2. `/admin/*` 可以保留 WAF 浏览器挑战；管理员密码仍然是主要认证手段。
3. 如果你还会用 `curl`/脚本直接调用 `/admin/*`，或使用 `PUT /admin/redeem_codes/:id` 这类非 DELETE 的后台写操作，请把 `/admin/*`（至少它的非 GET 方法）也加入 WAF 跳过保护。内置管理后台的**删除**按钮已经通过上面的 POST 覆盖方式兼容，无需额外配置。

可以用一句话记住这个设计：

```text
/api/*      给机器/Agent 用 -> 邮箱 JWT + 站点密码保护，WAF 跳过
/admin/*    给人在浏览器用   -> 管理员密码 + 可选 WAF 挑战
前端 DELETE /admin/* -> POST + x-http-method-override: DELETE -> Worker 还原为 DELETE
```

---

## Agent Skill

仓库自带 Agent Skill 和仅依赖 Python 标准库的 CLI：[`skills/agent-email/`](skills/agent-email/)。

```bash
cd skills/agent-email
cp config.env.example config.env
# 编辑 config.env：API 地址、邮箱地址、邮箱密码、站点密码
./mail.py check
./mail.py list --limit 10
./mail.py read <id>
./mail.py attachments <id>
./mail.py download-attachment <id> 0 ./downloads/file.pdf

# 带附件发信
./mail.py send --to someone@example.com --subject "报告" --text "请查看附件。" --attach ./report.pdf

# 一次性定时发信
./mail.py schedule create \
  --name "报告提醒" \
  --to someone@example.com \
  --subject "报告" \
  --text "请查看附件。" \
  --at "2026-12-28T08:00" \
  --attach ./report.pdf \
  --auto-delete-days 30

# 周期任务
./mail.py schedule create \
  --name "每日提醒" \
  --to someone@example.com \
  --subject "提醒" \
  --text "每日提醒" \
  --start-date 2026-12-28 \
  --end-date 2027-01-31 \
  --times "08:00,20:00" \
  --weekdays "1,2,3,4,5,6,7"
```

Skill 使用 `/api/scheduler/*` 接口，由邮箱 JWT + 站点密码保护，并且只允许配置的 `AGENT_ADDRESS` 调用；不需要管理员密码，也不需要浏览器过 Cloudflare challenge。

完整命令说明见 [`skills/agent-email/SKILL.md`](skills/agent-email/SKILL.md)。

---

## 项目架构

```mermaid
flowchart LR
  subgraph Client
    Browser[浏览器 / 管理后台]
    Agent[Agent / mail.py]
  end

  subgraph Cloudflare
    EmailRouting[Email Routing] -->|收信| Worker[Worker: agent-email]
    Browser --> Worker
    Agent --> Worker
    Worker -->|查询与规则| D1[(D1)]
    Worker -->|定时附件| R2[(R2: agent-email-attachments)]
    Worker -->|设置 alarm| DO[MailScheduler Durable Object]
    DO -->|到点唤醒| Worker
    Worker -->|SendEmail binding| EmailSending[Cloudflare Email Sending]
    Cron[每日 00:00 UTC 兜底] --> Worker
  end

  Worker -->|Vue SPA 静态资源| Browser
```

- **Worker（`worker/src/worker.ts`）** — 单个 Cloudflare Worker。托管构建后的 Vue SPA 静态资源，处理 `/api/*`、`/admin/*`、收信 `email()`、兜底 `scheduled()`，并导出 `MailScheduler` Durable Object。
- **Frontend（`frontend/`）** — Vue 3 + Vite + Naive UI。构建产物位于 `frontend/dist`，作为 Worker 静态资源上传，不需要单独的 Pages 项目。
- **D1** — 邮件、地址、发件箱、分组、定时规则的唯一数据源。
- **R2** — 保存定时邮件附件，前缀为 `scheduled-mail-attachments/`；D1 只保存 `{id, filename, type, size}` 元数据。
- **Durable Object（`MailScheduler`）** — 全局单例 alarm 调度器。它不保存业务数据，只从 D1 读取最早的下一次 `next_run_at` 并设置一个 alarm；触发时处理到期规则，然后重设到下一个任务，没有待执行任务时删除 alarm。空闲 DO 会休眠，不需要 24 小时在线，也没有每分钟 Cron。
- **每日兜底 Cron** — 每天 00:00 UTC 执行一次：清理、保留期删除、处理遗漏任务并重设 alarm。
- **Cloudflare Email Routing** — 把收到的邮件交给 Worker 的 `email()` 处理。
- **Cloudflare Email Sending** — 通过 `SEND_MAIL` binding 发出邮件，支持附件。

### 定时任务生命周期

1. 管理后台或 Skill 保存、修改、启停、删除规则时，会写入 D1，并通知 `MailScheduler` 重新计算 alarm。
2. DO 的 `reschedule()` 读取最早的启用中 `next_run_at`，设置或删除 alarm。
3. 到点后 DO 通过 D1 原子抢占到期规则并发送邮件。
4. 一次性任务发送完成后会被禁用，`next_run_at` 变为 `NULL`，写入 `completed_at`，不会再次触发。
5. 如果 `auto_delete_days = 30`，每日清理会在完成后 30 天删除规则，并同步删除 R2 附件对象。
6. 任务记录默认保留作为历史；可以手动删除或使用“清理已完成”。附件随规则删除，但发件箱历史仍保留。

---

## 目录结构

```text
.
├── worker/                 # Cloudflare Worker API + MailScheduler DO
│   ├── src/
│   └── wrangler.toml       # 本地 Worker 开发配置（同样已清理）
├── frontend/               # Vue 3 + Naive UI SPA
├── db/
│   ├── schema.sql          # 新部署完整表结构
│   └── 2026-*.sql          # 后续增量补丁
├── skills/agent-email/     # Agent Skill + mail.py CLI
├── wrangler.toml           # Workers Builds / 一键部署使用的根配置
├── package.json            # build / deploy 脚本
├── .dev.vars.example       # 一键部署密钥模板
├── README.md
├── README.ZH-CN.md
└── LICENSE
```

---

## 常用命令

```bash
# 构建前端并安装 Worker 依赖
pnpm run build

# 初始化 D1 并部署
pnpm run deploy

# 本地开发
pnpm run dev:worker
pnpm run dev:frontend
```

本地 Worker 开发时，将 `worker/.dev.vars.example` 复制为 `worker/.dev.vars` 并填写。

---

## 限制与说明

- Cloudflare Email Service 单封邮件限制：**编码后的 MIME 总大小 25 MiB（含附件）**，本项目最多 **32 个附件**，收件人合计最多 **50 个**。
- 定时邮件附件保存在 R2，同样受 25 MiB / 32 个附件限制。
- 发信使用管理后台配置的全局每日/每月额度；定时发信与即时发信共用同一个额度池。
- 必须先在 Cloudflare 域名下启用 Email Routing 和 Email Sending，否则页面可以打开但无法正常收发信。
- 默认 `wrangler.toml` 包含 `MailScheduler` DO 和每日 Cron；如果不需要定时邮件，可以自行删除，但定时任务 UI 和 Skill 功能会受影响。
- 模板不会自动绑定自定义域名；需要 `mail.yourdomain.com` 时，部署后手动添加路由或修改 `wrangler.toml`。
- 本项目面向个人/自托管使用，请勿用于垃圾邮件或违法用途。

---

## 致谢

本项目基于开源项目 **[cloudflare_temp_email](https://github.com/dreamhunter2333/cloudflare_temp_email)**（作者 **Dream Hunter** 及贡献者，MIT 协议）进行了大量修改和扩展。原项目的版权声明保留在 [`LICENSE`](LICENSE) 中，我们在同一 MIT 协议下发布修改，并增加了 MallocPointer 的版权声明。

感谢开源社区和 Cloudflare：

- [Cloudflare Workers](https://workers.cloudflare.com/)、[D1](https://developers.cloudflare.com/d1/)、[R2](https://developers.cloudflare.com/r2/)、[Durable Objects](https://developers.cloudflare.com/durable-objects/)、[Email Routing](https://developers.cloudflare.com/email-routing/) 和 [Email Service](https://developers.cloudflare.com/email-service/)
- Vue 3、Vite、Naive UI、Hono、postal-mime 以及 package 文件中列出的所有依赖
- 所有为上游项目以及相关工具做出贡献的人

如果这个项目对你有帮助，欢迎在 GitHub 点一个 Star。

---

## 开源协议

[MIT](LICENSE) © 2023 Dream Hunter, © 2026 MallocPointer
