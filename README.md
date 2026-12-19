# Calendar Me

[![CI](https://github.com/maingocanh1702/calendar-me/actions/workflows/ci.yml/badge.svg)](https://github.com/maingocanh1702/calendar-me/actions/workflows/ci.yml)
[![License: MIT](https://img.shields.io/badge/License-MIT-green.svg)](./LICENSE)

**Calendar Me** is a fast, approval-first, self-hosted **Calendly alternative** running on a **single Cloudflare Worker + D1** — giving you personal call scheduling, multi-calendar sync, automatic Google Meet links, direct self-service rescheduling, and a Telegram host console with **$0/month** SaaS fees, no backend server to maintain, and no Google Workspace required even if you want Google Calendar invites sent from your own custom domain (like `hi@yourdomain.com`).

> **Live demo:** [meets.maingocanh.com](https://meets.maingocanh.com)

---

## Screenshots

### Guest Booking Flow

Mobile-first booking flow in editorial light and dark themes — rolling 2-week calendar with time slots above the fold, full-month bottom sheet, and a compact single-screen details form:

<table>
  <tr>
    <td align="center" valign="top">
      <img src="./docs/screenshots/mobile-step1-pick-time.png" alt="Mobile Step 1: Rolling 2-week calendar, inline time zone chip, available time slots, and sticky Next bar" width="200" /><br />
      <sub><strong>1. Pick Date &amp; Time</strong><br />Rolling 2-week calendar &amp; slots above the fold</sub>
    </td>
    <td align="center" valign="top">
      <img src="./docs/screenshots/mobile-step1-month-sheet.png" alt="Mobile Step 1: Full-month calendar bottom sheet for picking dates further ahead" width="200" /><br />
      <sub><strong>2. Full-Month Sheet</strong><br />One-tap month view for dates further ahead</sub>
    </td>
    <td align="center" valign="top">
      <img src="./docs/screenshots/mobile-step2-details-light.png" alt="Mobile Step 2: Compact single-screen booking details form in light theme" width="200" /><br />
      <sub><strong>3. Booking Details (Light)</strong><br />Single-screen form, no scroll to submit</sub>
    </td>
    <td align="center" valign="top">
      <img src="./docs/screenshots/mobile-step2-details-dark.png" alt="Mobile Step 2: Compact single-screen booking details form in dark theme" width="200" /><br />
      <sub><strong>4. Booking Details (Dark)</strong><br />Automatic dark theme following system preference</sub>
    </td>
  </tr>
</table>

### Host Console — Telegram Mini App (`/tg/calendar`)

Outlook-style visual day timeline launched straight inside Telegram from your Control Hub or `/busy` — view Google Calendar events, bot busy blocks, and confirmed/pending Meet calls side by side, tap any free gap to block busy time, and approve or decline pending requests in one tap:

<table>
  <tr>
    <td align="center" valign="top">
      <img src="./docs/screenshots/tg-miniapp-timeline-light.png" alt="Telegram Mini App: Outlook-style day timeline with 7-day strip, Google Calendar events, bot busy blocks, Meet calls, and free-gap pills" width="200" /><br />
      <sub><strong>1. Outlook Day Timeline</strong><br />7-day strip, Google events &amp; Meet calls</sub>
    </td>
    <td align="center" valign="top">
      <img src="./docs/screenshots/tg-miniapp-create-busy.png" alt="Telegram Mini App: Tap-to-block busy bottom sheet with time steppers, quick durations, repeat presets, and optional task name" width="200" /><br />
      <sub><strong>2. Tap-to-Block Busy</strong><br />Steppers, repeat presets &amp; overlap warnings</sub>
    </td>
    <td align="center" valign="top">
      <img src="./docs/screenshots/tg-miniapp-pending-approve.png" alt="Telegram Mini App: Pending booking detail sheet with full topic, returning-guest context, Approve &amp; Create Meet, and Decline actions" width="200" /><br />
      <sub><strong>3. Approve / Decline Calls</strong><br />1-tap Google Meet creation or decline note</sub>
    </td>
    <td align="center" valign="top">
      <img src="./docs/screenshots/tg-miniapp-timeline-dark.png" alt="Telegram Mini App: Native dark theme automatically synchronized with Telegram colorScheme" width="200" /><br />
      <sub><strong>4. Native Dark Theme</strong><br />Auto-synced with Telegram colorScheme</sub>
    </td>
  </tr>
</table>

---

## Features

- **Single-Worker Architecture ($0/mo on free tiers):** Serves the static [Astro](https://astro.build) booking site, JSON `/api/*` endpoints, [Cloudflare D1](https://developers.cloudflare.com/d1/) SQLite database, and a 15-minute cron job from one Cloudflare Worker.
- **Approval-First Telegram Bot & 19-Command Tabbed Host Ops Control Hub:**
  - Every booking request lands in your private Telegram chat with **Approve**, 2-step **Decline** confirmation, **returning-guest past-call context**, **Join Google Meet** (once approved), and **Open that day in Google Calendar** buttons. Reply directly to a request message to decline with a personal note.
  - Manage everything in place from Telegram without redeploying: edit-in-place `/start` & `/status` **Tabbed Control Hub** with a `More ▾` menu and `← Hub` navigation, `/upcoming` (with `Info #N` full detail view, inline **Host Cancel** & `Sync`), `/busy` (interactive picker & 1-line command for one-off or recurring `RRULE` private busy times), `/sync` (on-demand Google Calendar sync + proactive outage/recovery alerts), `/pin` (auto-refreshing **Pinned Live Status Bar**), `/quiet` (opt-in night-time **Quiet Hours** with urgent Pre-call Brief exemption), timed auto-resume `/pause [24h|3d|7d|tomorrow] [reason]` & `/resume`, `/digest`, `/stats [7|30|90]`, `/health`, `/notice`, `/cap`, interactive `/off`, `/hours`, `/clear`, `/troubleshoot`, `/slots` switcher, interactive `/link` & `/links`, and `/help` — privately locked to your `TELEGRAM_CHAT_ID` via `BotCommandScopeChat`.
- **Telegram Mini App Outlook-Style Visual Calendar (`/tg/calendar`):**
  - Launch an interactive Outlook-style visual day timeline directly inside Telegram from the Control Hub or `/busy` (`📅 Open visual timeline`, shown in private owner chats).
  - Every `/api/tg/*` call is verified statelessly with Telegram `initData` HMAC-SHA256 (`WebAppData`) against your bot token and owner ID (`TELEGRAM_OWNER_ID` / `TELEGRAM_CHAT_ID`), using zero cookies and explicit non-wildcard Telegram Web CSP (`frame-ancestors`).
  - Features a 7-day rolling Mon–Sun strip with per-day density dots and day-off indicators, live Google Calendar events, bot busy blocks, confirmed & pending Meet calls, tappable `+ Block` free-gap pills, one-tap create/remove busy (one-off or recurring), and direct **Approve & Create Meet** / **Decline** (with optional note) synced back to the original Telegram request card and Pinned Live Status Bar.
- **Google Calendar + Automatic Google Meet + Auto-Reconciliation:**
  - Checks real-time `freeBusy` across **one or multiple calendars** (`GOOGLE_CALENDAR_IDS`).
  - Creates a Google Calendar event with a **Google Meet link**, invites up to **2 optional extra guests**, and embeds private Reschedule & Cancel links in the event description when approved.
  - Automatically reconciles events deleted directly inside Google Calendar back into D1 every 15 minutes so deleted meetings never linger in your Morning Agenda, Pre-call Briefs, or daily cap.
  - Works with **either a regular Gmail account (`you@gmail.com`)** OR a **custom-domain email (`hi@yourdomain.com`) with zero Google Workspace cost** — while still syncing busy times from your personal Gmail (see [SETUP.md](./SETUP.md#4-google-calendar-setup-gmail-or-custom-domain)).
- **Direct Self-Service Reschedule & Cancellation:**
  - Confirmation emails and Google Calendar invites include private HMAC-SHA256 `/reschedule` and `/cancel` links (`Referrer-Policy: same-origin`, `frame-ancestors 'none'`).
  - Guests can reschedule pending or confirmed calls directly (up to 2 times per booking, respecting notice window and daily cap). Confirmed calls are updated in-place via Google Calendar `PATCH`, keeping the same Google Meet link.
- **Single-Use & VIP Invite Links + Iframe Embed:**
  - Generate expiring single-use links for `15`, `30`, `45`, or `60`-minute calls via `/link <mins> [vip]`, and revoke unused links inline via `/links`. VIP links auto-approve immediately and bypass minimum booking notice (falling back gracefully to manual review if Google is unreachable).
  - Embed the booking flow on your main site with `?embed=1`, locked to your configured `embedAllowedOrigins` via explicit `CSP frame-ancestors` (never wildcard).
- **Polished Mobile-First Guest UX & Global DST Support:**
  - Adaptive mobile-first booking flow: compact above-the-fold `/` call cards with optional `leadMobile` copy, rolling 2-week (or 1-week on compact phones) calendar with a one-tap **Month** bottom sheet, inline DST-aware time zone chip, sticky bottom bar with tap-to-jump, and a single-screen compact Step 2 form with progressive disclosure and `interaction-only` Turnstile — all keeping desktop (`> 640px`) spacious and unchanged.
  - Searchable IANA timezone combobox with legacy alias normalization (e.g. `Asia/Saigon` → `Asia/Ho_Chi_Minh`, `Asia/Calcutta` → `Asia/Kolkata`, `Europe/Kiev` → `Europe/Kyiv`) and `12h` / `24h` clock toggle synced across all pages.
  - Automatic DST handling for both host and guest time zones via native `Intl`, hiding duplicate host-time lines when offsets match.
  - URL prefill (`?date=&tz=&slot=&name=&email=&lang=&topic=&link=` with PII scrubbed from the address bar) + returning-guest `localStorage` autofill (never storing `topic`).
  - Client-side RFC 5545 tentative `.ics` calendar hold download and one-click **Copy details** on `/done`.
  - Editorial light & dark themes following system preferences, WCAG AA contrast, zero client-side frameworks, and Turnstile as the only third-party browser script.
- **Proactive Digests, Pre-Call Briefs, Auto-Retention & Production Hardening:**
  - 15-minute cron reconciles externally deleted Google Calendar events, sends a **Morning Agenda Digest** (configurable via `/digest`, silent on empty days), nudges unanswered requests ~3 hours before expiry, sends a Telegram **pre-call brief** ~20–35 minutes before confirmed calls (with Join Google Meet + Calendar buttons), expires unanswered requests, retries failed Telegram alerts, and automatically prunes records older than 90 days.
  - Cloudflare Turnstile verification, honeypot field, minimum form fill-time guard, per-IP rate limiting (salted SHA-256), per-email active cap, dynamic daily cap, and configurable before/after buffers.
  - Atomic D1 conditional `INSERT` / `db.batch` invite consumption and decision lease claims prevent double-booking, link double-spend, and duplicate Google events under concurrent requests.
  - Structured error logs record public IDs and error class names only — never guest PII or secrets.
- **Zero-Secret Local Dev:** `npm run dev` runs completely offline with local fakes for Google Calendar, Telegram, and Resend recorded in the local `dev_outbox` table.

---

## Cost Estimate

For personal and indie booking volume, the entire stack runs for **$0/month** on permanent free tiers (no credit card required for `*.workers.dev`, or ~$10–$15/year if you bring your own domain):

### Self-Hosting Infrastructure Breakdown

| Component | Service | Plan | Included Free Quota | Typical Personal Usage | Cost |
|---|---|---|---|---|---|
| Compute, Static Site & Cron | **Cloudflare Workers** (Assets + Cron) | Free | 100,000 req/day, 10 ms CPU/req | ~100–500 req/day (incl. 96 cron runs/day) | **$0/mo** |
| Database | **Cloudflare D1** (SQLite) | Free | 5M reads/day, 100k writes/day, 500 MB/DB | <5,000 reads & <500 writes/day (auto-pruned at 90d) | **$0/mo** |
| Spam Protection | **Cloudflare Turnstile** | Free | Unlimited verifications, up to 20 widgets | Every booking submission | **$0/mo** |
| Calendar & Video | **Google Calendar API** + Google Meet | Free | Standard OAuth quota (no Workspace needed) | `freeBusy`, `events.insert` / `patch` / `delete` | **$0/mo** |
| Transactional Email | **Resend** | Free | 3,000 emails/mo (100/day), up to 3 domains | 1–2 emails per pending booking | **$0/mo** |
| Host Ops & Briefs | **Telegram Bot API** | Free | Unlimited bot messages & webhooks | Approval cards, 19 commands, pinned bar, quiet hours, digests & briefs | **$0/mo** |
| Custom Domain *(optional)* | Any registrar (e.g. Cloudflare Registrar) | At-cost | `book.yourdomain.com` + `hi@yourdomain.com` | Optional (`*.workers.dev` is free) | **~$10–$15/yr** |
| **Total** | | | | | **$0/mo** *(~$1/mo w/ domain)* |

### Compared to Hosted Alternatives (1 Host)

| Option | Monthly | Annual | What You Get / Avoid |
|---|---|---|---|
| **Calendar Me (this repo)** | **$0** | **$0** *(~$10–$15/yr w/ domain)* | Multiple call types, multi-calendar sync, custom-domain invites (no Google Workspace), Telegram approval & ops, direct reschedule, single-use/VIP links, iframe embed, zero vendor branding |
| **Calendly Standard** | $10–$12/mo | **$120–$144/yr** | Required for multiple event types, multiple calendars, removing Calendly branding, and reminders |
| **Calendly Teams** | $16–$20/mo | **$192–$240/yr** | Per seat |
| **+ Google Workspace Starter** *(if desired)* | +$7–$8.40/mo | **+$84–$101/yr** | Avoided with [Option B in SETUP.md](./SETUP.md#4-google-calendar-setup-gmail-or-custom-domain) (free custom-domain Google Account + Gmail busy sync) |

**If you ever outgrow the free tiers:**
- **Traffic >100k Worker req/day or >5M D1 reads/day:** Cloudflare Workers Paid is **$5/month** (includes 10M requests/mo, 25B D1 reads/mo, and 50M D1 writes/mo).
- **Email >100/day or >3,000/month:** Resend Pro is **$20/month** (50,000 emails/month).
- *Provider pricing and free-tier quotas reflect published plans as of 2026 and are subject to change.*

---

## Architecture

```mermaid
flowchart LR
    Guest["Guest Browser"] -->|GET /, /book/*, /done, /privacy<br/>/reschedule, /cancel, /invite| Assets["Cloudflare Worker<br/>(Static Astro Assets + CSP)"]
    Guest -->|/api/slots, /api/bookings<br/>/api/reschedule, /api/cancel, /api/invite| Worker["Cloudflare Worker<br/>(/api/* + 15m Cron)"]
    Worker <--> D1[("Cloudflare D1<br/>(bookings, busy_blocks, settings,<br/>date_overrides, invite_links)")]
    Worker <-->|freeBusy / events.list, get, insert, patch, delete| GCal["Google Calendar<br/>+ Google Meet"]
    Worker -->|Received / Rescheduled / Cancelled / Declined| Resend["Resend HTTP API"]
    Worker <-->|Tabbed Hub / 19 Commands<br/>Pinned Bar, Digests & Briefs| TG["Telegram Bot API"]
    Host["Host (You)"] <--> TG
    Host -->|Telegram Mini App<br/>/tg/calendar + /api/tg/*| Worker
```

---

## Quick Start (Local Development)

Requires **Node.js `^20.19.0 || >=22.12.0`** and npm. No API keys or external accounts are needed to run locally.

```bash
git clone https://github.com/maingocanh1702/calendar-me.git
cd calendar-me
npm ci
npm run dev
```

Open **http://localhost:8787**!

In local dev (`DEV_MODE=1`):
- **Google Calendar** reads synthetic busy blocks from [`dev/fake-busy.json`](./dev/fake-busy.json) and writes created/deleted events to the local `dev_outbox` D1 table.
- **Telegram** and **Resend** print messages to your terminal and write payloads to `dev_outbox` (nothing leaves your machine).
- **Turnstile** is bypassed on `localhost` / `127.0.0.1` / `[::1]`.

---

## Customize in One File

Open [`src/config.ts`](./src/config.ts) to personalize everything in one place:

- **`host`** — your full name, short signature name, 2-letter header monogram, contact email, main website URL/label, IANA time zone (e.g. `America/New_York`, `Europe/London`, `Asia/Ho_Chi_Minh`, `UTC`), and display label.
- **`embedAllowedOrigins`** — explicit parent origins allowed to iframe public booking pages (`?embed=1`); keep matching with [`public/_headers`](./public/_headers).
- **`turnstileSiteKey`** — your public Cloudflare Turnstile site key (can also be overridden at build time via `PUBLIC_TURNSTILE_SITE_KEY`).
- **`languages`** — leave a single entry to hide the language picker automatically, or add 2+ languages (e.g. English + Spanish / Vietnamese / Japanese) to render pill selectors on the booking form.
- **`callTypes` & `inviteCallTypes`** — public call durations (`30`, `60`) plus private invite-only durations (`15`, `45`) and VIP label (`vipInviteLabel`).
- **`schedule`** — open days, opening/closing hours, slot step, minimum notice choices, booking horizon, buffer minutes, daily call cap & choices, pause message length, max reschedules, extra guest limit, pre-call brief window, 90-day retention, and invite TTL.
- **`copy`** — landing page headline, intro, "Good reasons to book", "Not what these calls are for", "How it works", and form hints.

Also update your 2-letter favicon monogram in [`public/favicon.svg`](./public/favicon.svg), the embed origin in [`public/_headers`](./public/_headers), and the non-secret runtime `[vars]` in [`wrangler.toml`](./wrangler.toml) (`SITE_URL`, `HOST_NAME`, `MAIL_FROM`, `GOOGLE_CALENDAR_IDS`) plus your D1 `database_id`.

---

## Deploy to Production

Follow the complete step-by-step go-live runbook in **[`SETUP.md`](./SETUP.md)**. It covers:

1. Creating and migrating the remote **Cloudflare D1** database
2. Setting up **Cloudflare Turnstile**
3. Setting up **Google Calendar OAuth** with **both options**:
   - **Option A — Standard Gmail (`you@gmail.com`)**: fastest setup, invites sent from your Gmail account
   - **Option B — Custom-domain email (`hi@yourdomain.com`, like `hi@maingocanh.com`) + personal Gmail busy sync**: send Google Calendar invites from your own domain for **$0 (no Google Workspace needed)** while still reading busy times from your regular Gmail calendar
4. Configuring **Resend** for transactional emails from your domain
5. Creating a **Telegram bot** and registering its webhook + all 19 slash commands privately to your chat (`npm run telegram:commands`)
6. Attaching all **10 Wrangler secrets** (including `MANAGE_TOKEN_SECRET`), binding a custom domain (e.g. `book.yourdomain.com`), and running end-to-end verification checks
7. *(Optional)* Enabling **GitHub Actions auto-deploy** on merge to `main` (typecheck + tests + remote D1 migrations + deploy + post-deploy smoke checks) by adding `CLOUDFLARE_API_TOKEN` and `CLOUDFLARE_ACCOUNT_ID` repository secrets

---

## Commands

| Command | What it does |
|---|---|
| `npm ci` | Install pinned dependencies |
| `npm run dev` | Apply migrations to local D1, watch/build Astro, and start `wrangler dev` on `http://localhost:8787` with `DEV_MODE=1` |
| `npm test` | Run the full Vitest suite inside Cloudflare `workerd` with a local D1 database |
| `npm run typecheck` | Run `astro check` across `src/` and `test/` |
| `npm run build` | Build the static Astro site into `dist/` |
| `npm run migrate:local` | Apply SQL migrations in `migrations/` to local D1 |
| `npm run google:auth` | One-time local OAuth helper to obtain `GOOGLE_REFRESH_TOKEN` (prints to terminal, writes no file) |
| `npm run telegram:commands` | Register all 19 Telegram bot slash commands (`BotCommandScopeChat` when `TELEGRAM_CHAT_ID` is set) |

---

## Project Structure

```text
├── .github/workflows/           # CI verification (ci.yml) & opt-in auto-deploy (deploy.yml)
├── docs/screenshots/            # Guest mobile booking & Telegram Mini App screenshots used in README
├── migrations/                  # D1 SQLite migrations (0001–0009: bookings, busy_blocks, ops drafts, digests, invite_links)
├── public/                      # Static favicon.svg and Cloudflare _headers (CSP frame-ancestors)
├── scripts/
│   ├── google-auth.mjs          # One-time local Google OAuth helper (Node built-ins only)
│   └── telegram-commands.mjs    # Register all 19 Telegram slash commands (BotCommandScopeChat)
├── src/
│   ├── config.ts                # Single source of truth for host profile, schedule, embed origins & copy
│   ├── components/              # Shared Astro components: DatePicker (rolling + Month sheet) & TzField
│   ├── data/                    # Derived rules, call/invite types & reply-window wording helpers
│   ├── layouts/                 # Base HTML layout (with ?embed=1 support)
│   ├── pages/                   # Astro pages: /, /book/[type], /done, /reschedule, /cancel, /invite, /privacy, /tg/calendar
│   ├── client/                  # Zero-framework browser scripts, date-picker, tz-picker, tg-calendar, RFC 5545 .ics & pure rules
│   ├── styles/                  # Design tokens (light/dark), responsive CSS & Mini App timeline styles
│   └── worker/
│       ├── index.ts             # Worker fetch (API + static CSP) + scheduled entrypoints
│       ├── scheduled.ts         # 15-minute cron (expiry, GCal reconcile, retry, briefs, expiry nudge, morning digest, retention)
│       ├── routes/              # /api/slots, /api/bookings, /api/reschedule, /api/cancel, /api/invite, /api/telegram, /api/tg/*
│       └── lib/                 # D1 queries, slot engine, busy RRULE, booking decisions, Google, Telegram, Resend, HMAC & TMA auth
├── test/                        # 1,330+ unit & integration tests running in workerd + D1
├── SETUP.md                     # Full production deployment & Google Calendar setup guide
├── CHANGELOG.md                 # Version history
└── wrangler.toml                # Cloudflare Worker, Assets, D1, and Cron configuration
```

---

## License

[MIT](./LICENSE) — built by [Ngoc-Anh Mai](https://maingocanh.com).
