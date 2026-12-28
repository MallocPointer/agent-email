# Agent Email

[English](README.md) | [简体中文](README.ZH-CN.md)

[![Deploy to Cloudflare](https://deploy.workers.cloudflare.com/button)](https://deploy.workers.cloudflare.com/?url=https://github.com/MallocPointer/agent-email)

**Give your agent a real email address — on Cloudflare Workers.**

Agent Email is a self-hosted, serverless email system for personal use and AI agents. It gives you a real domain mailbox, a web inbox/admin panel, outbound email with attachments, scheduled sending driven by Durable Object alarms, and a ready-to-use agent skill/CLI.

[Agent skill](skills/agent-email/SKILL.md) · [MIT License](LICENSE)

---

## Features

- **Real mailbox on your domain** — Receive via Cloudflare Email Routing and send via Cloudflare Email Sending.
- **Web inbox & admin panel** — Read/search mail, send mail, manage addresses, view sent box, and configure everything in one place.
- **Attachments** — Send and receive attachments. Immediate and scheduled mail both support up to 32 attachments / 25 MiB encoded message size.
- **Scheduled email tasks** — One-off future send or recurring schedules with start/end dates, multiple times, weekdays, and timezones.
- **Recipient groups** — Reuse recipient groups across scheduled tasks.
- **Durable Object alarm scheduler** — No every-minute cron; the scheduler sleeps until the next task, then wakes up. A daily 00:00 UTC cron is only a fallback.
- **Task lifecycle tools** — Search by keyword/type/status/coverage time range, manual delete, bulk cleanup, optional auto-delete 30 days after completion.
- **Agent-first skill & CLI** — `mail.py` can read mail, download attachments, send with attachments, and create/manage scheduled email tasks via ordinary authenticated `/api/*` calls (no admin challenge).
- **Private by default** — Single-mailbox mode, address password login, optional site-wide password, admin password, and no public sign-up.
- **Low resource usage** — Runs on Cloudflare Workers, D1, R2, and Durable Objects; idle cost stays small.

---

## Quick Deploy

### Option 1: One-click Deploy to Cloudflare

Click the button:

[![Deploy to Cloudflare](https://deploy.workers.cloudflare.com/button)](https://deploy.workers.cloudflare.com/?url=https://github.com/MallocPointer/agent-email)

Cloudflare will clone the repository into your GitHub account, provision the required resources (D1, R2, Durable Object), prompt for secrets, build, and deploy. The deployment uses the root `wrangler.toml` and `package.json` scripts:

- Build command: `pnpm run build`
- Deploy command: `pnpm run deploy`
- Root directory: `/` (repository root)

The deploy command applies `db/schema.sql` to the D1 database before deploying, so fresh deployments start with all tables.

### Option 2: Fork and connect Cloudflare Workers Builds manually

1. Fork [MallocPointer/agent-email](https://github.com/MallocPointer/agent-email) to your GitHub account.
2. In Cloudflare Dashboard go to **Workers & Pages → Create → Import a repository** (or **Workers Builds**) and select your fork.
3. Set:
   - **Root directory**: `/`
   - **Build command**: `pnpm run build`
   - **Deploy command**: `pnpm run deploy`
4. Add secret variables in **Settings → Variables and Secrets**:
   - `JWT_SECRET`: a long random string (`openssl rand -hex 32`)
   - `ADMIN_PASSWORDS`: JSON array, e.g. `["your-admin-password"]`
   - `PASSWORDS`: optional JSON array, e.g. `["your-site-password"]`
5. Before or after the first deploy, update the domain settings in `wrangler.toml` (see below), commit, and let Workers Builds deploy again.

### Option 3: Manual deploy with Wrangler

Prerequisites: Cloudflare account, Node.js 20+, pnpm, a domain on Cloudflare with Email Routing and Email Sending enabled.

```bash
git clone https://github.com/MallocPointer/agent-email.git
cd agent-email

# 1. Install root tooling
npm install

# 2. Create D1 and R2 resources (skip if already created)
npx wrangler d1 create agent-email-db
npx wrangler r2 bucket create agent-email-attachments

# 3. Copy the returned database_id into wrangler.toml and worker/wrangler.toml

# 4. Set secrets
npx wrangler secret put JWT_SECRET
npx wrangler secret put ADMIN_PASSWORDS
npx wrangler secret put PASSWORDS   # optional

# 5. Build frontend + install worker dependencies
pnpm run build

# 6. Initialize the D1 schema and deploy
pnpm run deploy
```

> Prefer one command? `pnpm run build && pnpm run deploy` after editing `wrangler.toml`.

---

## Configure Your Domain

The template uses `example.com` as a placeholder so it is safe to commit. Replace it before real use.

### 1. Update Wrangler variables

Edit root `wrangler.toml` (and `worker/wrangler.toml` if you run local worker dev):

```toml
[vars]
DOMAINS = ["yourdomain.com"]
DEFAULT_DOMAINS = ["yourdomain.com"]
AGENT_ADDRESS = "agent@yourdomain.com"
SEND_MAIL_DOMAINS = ["yourdomain.com"]
TITLE = "Agent Email"
```

Update the send binding:

```toml
[[send_email]]
name = "SEND_MAIL"
allowed_sender_addresses = ["agent@yourdomain.com"]
```

Optional custom domain for the mail UI:

```toml
[[routes]]
pattern = "mail.yourdomain.com"
custom_domain = true
```

### 2. Enable Email Routing for inbound mail

In Cloudflare Dashboard → your domain → **Email → Email Routing**:

1. Enable Email Routing and verify the DNS records.
2. Create a routing rule:
   - Address: `agent@yourdomain.com`
   - Action: **Send to a Worker**
   - Worker: your deployed Worker (default name `agent-email`)

### 3. Enable Email Sending for outbound mail

In Cloudflare Dashboard → your domain → **Email → Email Sending**:

1. Enable Email Sending for `yourdomain.com`.
2. Verify the sender address `agent@yourdomain.com` is allowed.
3. Deploy again after adjusting `allowed_sender_addresses`.

### 4. Set up admin and mailbox

1. Open `https://<your-worker-domain>/admin` and log in with:
   - Username: `ADMIN_USERNAME` (default `admin`)
   - Password: one of `ADMIN_PASSWORDS`
2. Create the mailbox address `agent@yourdomain.com` (or your chosen address) and set its password.
3. Log in to the mail UI with the mailbox password, or use the agent skill CLI.

### Secrets format

| Secret | Required | Format | Description |
| --- | --- | --- | --- |
| `JWT_SECRET` | Yes | random string | Signs address/admin JWTs |
| `ADMIN_PASSWORDS` | Yes | JSON array of strings | Passwords for `/admin` |
| `PASSWORDS` | No | JSON array of strings | Site-wide password for `/api/*` and UI |

Example:

```bash
npx wrangler secret put ADMIN_PASSWORDS
# paste: ["your-admin-password"]
npx wrangler secret put PASSWORDS
# paste: ["your-site-password"]
```

Do **not** commit `.dev.vars`, `.env`, or any real secrets.

---

## Cloudflare WAF & Admin Deletes

Agent Email has two separate HTTP surfaces, and they need different Cloudflare WAF treatment:

- **`/api/*` (including `/api/scheduler/*`) is the mailbox and agent API.** It is protected by mailbox JWTs and the optional site password. Agents, the CLI and scripts call these endpoints directly. If a Cloudflare WAF rule challenges `/api/*`, those clients receive a browser-only HTML challenge instead of JSON. Keep `/api/*` exempt from WAF challenges (or covered by a WAF Skip rule).
- **`/admin/*` is the browser admin panel.** It uses the admin username/password and can reasonably sit behind a Cloudflare WAF challenge. However, if your WAF rule challenges non-GET methods on `/admin/*` (or your Skip rule only covers `GET`/`POST`), `DELETE`/`PUT`/`PATCH` requests receive a `403` HTML challenge before reaching the Worker. A background `fetch()` in the admin UI cannot complete an interactive challenge, so deleting a completed task or clicking “Clean completed” appears to fail even though the Worker and the scheduled-mail settings are fine. This is a WAF/skip-rule design issue, not the task's auto-delete option.

### Built-in compatibility for admin deletes

The SPA works around the non-GET admin challenge automatically: every `DELETE /admin/*` is sent as `POST /admin/*` with the header `x-http-method-override: DELETE`, and `worker/src/worker.ts` converts it back to `DELETE` after Cloudflare has let the request through. The Worker still enforces the normal admin authentication, so this does not weaken access control.

### Recommended Cloudflare configuration

1. Add a WAF Skip rule for `/api/*` so agents and `mail.py` are never blocked by a browser challenge.
2. Optionally protect `/admin/*` with WAF browser challenges; the admin password remains the primary authentication.
3. If you also call `/admin/*` directly with `curl`/scripts, or use non-DELETE admin mutations such as `PUT /admin/redeem_codes/:id`, include `/admin/*` (or at least its non-GET methods) in the WAF Skip rule. The built-in admin **delete** buttons already work through the POST override described above.

A minimal mental model:

```text
/api/*      -> machine/agent API  -> JWT + site password, WAF-skip
/admin/*    -> human admin UI     -> admin password + optional WAF challenge
DELETE /admin/* from SPA -> POST + x-http-method-override: DELETE -> Worker restores DELETE
```

---

## Agent Skill

This repository includes an agent-friendly skill and standard-library Python CLI at [`skills/agent-email/`](skills/agent-email/).

```bash
cd skills/agent-email
cp config.env.example config.env
# edit config.env: API base, mailbox address/password, site password
./mail.py check
./mail.py list --limit 10
./mail.py read <id>
./mail.py attachments <id>
./mail.py download-attachment <id> 0 ./downloads/file.pdf

# Send with attachments
./mail.py send --to someone@example.com --subject "Report" --text "See attached." --attach ./report.pdf

# Scheduled one-off send
./mail.py schedule create \
  --name "Report reminder" \
  --to someone@example.com \
  --subject "Report" \
  --text "Please see the attached report." \
  --at "2026-12-28T08:00" \
  --attach ./report.pdf \
  --auto-delete-days 30

# Recurring schedule
./mail.py schedule create \
  --name "Daily reminder" \
  --to someone@example.com \
  --subject "Reminder" \
  --text "Daily reminder" \
  --start-date 2026-12-28 \
  --end-date 2027-01-31 \
  --times "08:00,20:00" \
  --weekdays "1,2,3,4,5,6,7"
```

The skill uses `/api/scheduler/*`, which is protected by the mailbox JWT + site password and only accepts the configured `AGENT_ADDRESS`; it does not need the admin password or a browser Cloudflare challenge.

Full command reference: [`skills/agent-email/SKILL.md`](skills/agent-email/SKILL.md).

---

## Architecture

```mermaid
flowchart LR
  subgraph Client
    Browser[Browser / Admin UI]
    Agent[Agent / mail.py]
  end

  subgraph Cloudflare
    EmailRouting[Email Routing] -->|inbound mail| Worker[Worker: agent-email]
    Browser --> Worker
    Agent --> Worker
    Worker -->|queries & rules| D1[(D1)]
    Worker -->|scheduled attachments| R2[(R2: agent-email-attachments)]
    Worker -->|alarm| DO[MailScheduler Durable Object]
    DO -->|wake at next run| Worker
    Worker -->|SendEmail binding| EmailSending[Cloudflare Email Sending]
    Cron[Daily 00:00 UTC fallback] --> Worker
  end

  Worker -->|Vue SPA assets| Browser
```

- **Worker (`worker/src/worker.ts`)** — Single Cloudflare Worker. Serves the built Vue SPA as static assets, handles `/api/*`, `/admin/*`, inbound email (`email()`), scheduled fallback (`scheduled()`), and exports the `MailScheduler` Durable Object.
- **Frontend (`frontend/`)** — Vue 3 + Vite + Naive UI SPA. Built into `frontend/dist` and uploaded as Worker assets. No separate Pages project needed.
- **D1** — Source of truth for mail, addresses, sendbox, groups, and scheduled rules.
- **R2** — Stores scheduled-mail attachments under `scheduled-mail-attachments/`. D1 stores only `{id, filename, type, size}` metadata.
- **Durable Object (`MailScheduler`)** — Singleton alarm scheduler. It stores no business data; it reads the earliest pending `next_run_at` from D1 and sets one alarm. When it fires, it processes due rules and re-arms for the next task, or clears the alarm when no pending tasks remain. Idle DOs sleep; there is no per-minute cron and no 24/7 compute.
- **Cron fallback** — Once daily at 00:00 UTC: cleanup, retention deletion, missed-task recovery, and alarm re-arm.
- **Cloudflare Email Routing** — Delivers inbound mail to the Worker's `email()` handler.
- **Cloudflare Email Sending** — Sends outbound mail through the `SEND_MAIL` binding, including attachments.

### Scheduled mail lifecycle

1. Admin API or skill saves/updates/toggles/deletes a rule in D1 and asks the `MailScheduler` DO to recalculate its alarm.
2. DO `reschedule()` reads the earliest enabled `next_run_at` and sets/deletes the alarm.
3. At the alarm time, DO runs due rules (atomically claimed via D1) and sends mail.
4. Once a one-time rule is sent, it is disabled, `next_run_at` becomes `NULL`, and `completed_at` is set; it will never fire again.
5. If `auto_delete_days = 30`, the daily cleanup deletes completed rules 30 days after completion (and removes their R2 attachment objects).
6. The task record is kept for history by default; delete it manually or use bulk “clean completed”. Attachments are deleted together with the rule, while sendbox history remains.

---

## Repository Structure

```text
.
├── worker/                 # Cloudflare Worker API + MailScheduler DO
│   ├── src/
│   └── wrangler.toml       # local worker dev config (also kept clean)
├── frontend/               # Vue 3 + Naive UI SPA
├── db/
│   ├── schema.sql          # fresh-install schema
│   └── 2026-*.sql          # incremental patches
├── skills/agent-email/     # agent skill + mail.py CLI
├── wrangler.toml           # root deploy config for Workers Builds / Deploy button
├── package.json            # build/deploy scripts
├── .dev.vars.example       # secret template for one-click setup
├── README.md
├── README.ZH-CN.md
└── LICENSE
```

---

## Useful Commands

```bash
# Build frontend and install worker dependencies
pnpm run build

# Apply D1 schema and deploy
pnpm run deploy

# Local development
pnpm run dev:worker
pnpm run dev:frontend
```

For local Worker development, copy `worker/.dev.vars.example` to `worker/.dev.vars` and fill it in.

---

## Limits & Notes

- Cloudflare Email Service per-message limit: **25 MiB encoded MIME size including attachments**, up to **32 attachments** in this project, and **50 recipients** total.
- Scheduled attachment uploads use R2 and share the same 25 MiB / 32 attachment limits.
- Sending uses the account-wide daily/monthly send quota configured in the admin panel; scheduled mail shares that same quota pool.
- Email Routing and Email Sending must be enabled on your domain in Cloudflare; without them, the UI still works but inbound/outbound mail will not.
- The default `wrangler.toml` keeps the `MailScheduler` Durable Object and daily cron; if you do not need scheduled mail, you can remove them, but the scheduler UI and skill features depend on them.
- The template does not install a custom domain automatically; add a route after deploy if you want `mail.yourdomain.com`.
- This project is for personal/self-hosted use. Do not use it for spam or illegal activity.

---

## Acknowledgements

This project is a heavily modified derivative of the open-source project **[cloudflare_temp_email](https://github.com/dreamhunter2333/cloudflare_temp_email)** by **Dream Hunter** and contributors, licensed under the MIT License. Its original copyright notice is retained in [`LICENSE`](LICENSE), and our modifications are released under the same MIT License with an additional copyright line for MallocPointer.

Thanks to the open-source and Cloudflare communities:

- [Cloudflare Workers](https://workers.cloudflare.com/), [D1](https://developers.cloudflare.com/d1/), [R2](https://developers.cloudflare.com/r2/), [Durable Objects](https://developers.cloudflare.com/durable-objects/), [Email Routing](https://developers.cloudflare.com/email-routing/), and [Email Service](https://developers.cloudflare.com/email-service/)
- Vue 3, Vite, Naive UI, Hono, postal-mime, and all dependencies listed in the package files
- Everyone who contributed to the upstream project and the tools that made this possible

If you find this project useful, a star on GitHub is appreciated.

---

## License

[MIT](LICENSE) © 2023 Dream Hunter, © 2026 MallocPointer
