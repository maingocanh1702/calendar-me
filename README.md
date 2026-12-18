# Calendly Alternative

[![CI](https://github.com/maingocanh1702/calendly-alternative/actions/workflows/ci.yml/badge.svg)](https://github.com/maingocanh1702/calendly-alternative/actions/workflows/ci.yml)
[![License: MIT](https://img.shields.io/badge/License-MIT-green.svg)](./LICENSE)

A fast, approval-first, self-hosted Calendly alternative running on a **single Cloudflare Worker + D1** — no monthly SaaS fees, no backend server to maintain, and no Google Workspace required even if you want Google Calendar invites sent from your own custom domain (like `hi@yourdomain.com`).

> **Live demo:** [meets.maingocanh.com](https://meets.maingocanh.com)

---

## Features

- **Single-Worker Architecture ($0/mo on free tiers):** Serves the static [Astro](https://astro.build) booking site, JSON `/api/*` endpoints, [Cloudflare D1](https://developers.cloudflare.com/d1/) SQLite database, and a 15-minute cron job from one Cloudflare Worker.
- **Approval-First Telegram Bot & 13-Command Host Ops Console:**
  - Every booking request lands in your private Telegram chat with **Approve**, **Decline**, and **Open that day in Google Calendar** buttons. Reply directly to a request message to decline with a personal note.
  - Manage everything from Telegram without redeploying: `/status`, `/notice` (`1h`/`6h`/`12h`/`24h`), `/cap` (`1–6`/day), `/pause [reason]` & `/resume`, per-date overrides (`/off`, `/hours` with split windows, `/clear`), slot diagnostics (`/troubleshoot`, copy-pasteable `/slots`), invite links (`/link`, `/links`), and `/help`.
- **Google Calendar + Automatic Google Meet:**
  - Checks real-time `freeBusy` across **one or multiple calendars** (`GOOGLE_CALENDAR_IDS`).
  - Creates a Google Calendar event with a **Google Meet link**, invites up to **2 optional extra guests**, and embeds private Reschedule & Cancel links in the event description when approved.
  - Works with **either a regular Gmail account (`you@gmail.com`)** OR a **custom-domain email (`hi@yourdomain.com`) with zero Google Workspace cost** — while still syncing busy times from your personal Gmail (see [SETUP.md](./SETUP.md#4-google-calendar-setup-gmail-or-custom-domain)).
- **Direct Self-Service Reschedule & Cancellation:**
  - Confirmation emails and Google Calendar invites include private HMAC-SHA256 `/reschedule` and `/cancel` links (`Referrer-Policy: same-origin`, `frame-ancestors 'none'`).
  - Guests can reschedule pending or confirmed calls directly (up to 2 times per booking, respecting notice window and daily cap). Confirmed calls are updated in-place via Google Calendar `PATCH`, keeping the same Google Meet link.
- **Single-Use & VIP Invite Links + Iframe Embed:**
  - Generate expiring single-use links for `15`, `30`, `45`, or `60`-minute calls via `/link <mins> [vip]`, and revoke unused links inline via `/links`. VIP links auto-approve immediately and bypass minimum booking notice (falling back gracefully to manual review if Google is unreachable).
  - Embed the booking flow on your main site with `?embed=1`, locked to your configured `embedAllowedOrigins` via explicit `CSP frame-ancestors` (never wildcard).
- **Polished Guest UX & Global DST Support:**
  - Searchable IANA timezone combobox with legacy alias normalization (e.g. `Asia/Saigon` → `Asia/Ho_Chi_Minh`, `Asia/Calcutta` → `Asia/Kolkata`, `Europe/Kiev` → `Europe/Kyiv`) and `12h` / `24h` clock toggle synced across all pages.
  - Automatic DST handling for both host and guest time zones via native `Intl`, hiding duplicate host-time lines when offsets match.
  - URL prefill (`?date=&tz=&slot=&name=&email=&lang=&topic=&link=` with PII scrubbed from the address bar) + returning-guest `localStorage` autofill (never storing `topic`).
  - Client-side RFC 5545 tentative `.ics` calendar hold download and one-click **Copy details** on `/done`.
  - Editorial light & dark themes following system preferences, WCAG AA contrast, zero client-side frameworks, and Turnstile as the only third-party browser script.
- **Pre-Call Briefs, Auto-Retention & Production Hardening:**
  - 15-minute cron sends a Telegram **pre-call brief** ~20–35 minutes before confirmed calls (with Join Google Meet + Calendar buttons), expires unanswered requests, retries failed Telegram alerts, and automatically prunes records older than 90 days.
  - Cloudflare Turnstile verification, honeypot field, minimum form fill-time guard, per-IP rate limiting (salted SHA-256), per-email active cap, dynamic daily cap, and configurable before/after buffers.
  - Atomic D1 conditional `INSERT` / `db.batch` invite consumption and decision lease claims prevent double-booking, link double-spend, and duplicate Google events under concurrent requests.
  - Structured error logs record public IDs and error class names only — never guest PII or secrets.
- **Zero-Secret Local Dev:** `npm run dev` runs completely offline with local fakes for Google Calendar, Telegram, and Resend recorded in the local `dev_outbox` table.

---

## Architecture

```mermaid
flowchart LR
    Guest["Guest Browser"] -->|GET /, /book/*, /done, /privacy<br/>/reschedule, /cancel, /invite| Assets["Cloudflare Worker<br/>(Static Astro Assets + CSP)"]
    Guest -->|/api/slots, /api/bookings<br/>/api/reschedule, /api/cancel, /api/invite| Worker["Cloudflare Worker<br/>(/api/* + 15m Cron)"]
    Worker <--> D1[("Cloudflare D1<br/>(bookings, settings, date_overrides,<br/>invite_links, dev_outbox)")]
    Worker <-->|freeBusy / events.insert, patch, delete| GCal["Google Calendar<br/>+ Google Meet"]
    Worker -->|Received / Rescheduled / Declined / Expired| Resend["Resend HTTP API"]
    Worker <-->|Approve / Decline / 13 Commands<br/>Pre-call Briefs| TG["Telegram Bot API"]
    Host["Host (You)"] <--> TG
```

---

## Quick Start (Local Development)

Requires **Node.js `^20.19.0 || >=22.12.0`** and npm. No API keys or external accounts are needed to run locally.

```bash
git clone https://github.com/maingocanh1702/calendly-alternative.git
cd calendly-alternative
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
5. Creating a **Telegram bot** and registering its webhook + all 13 slash commands
6. Attaching all **10 Wrangler secrets** (including `MANAGE_TOKEN_SECRET`), binding a custom domain (e.g. `book.yourdomain.com`), and running end-to-end verification checks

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

---

## Project Structure

```text
├── migrations/                  # D1 SQLite migrations (0001–0006: bookings, dev_outbox, settings, date_overrides, invite_links)
├── public/                      # Static favicon.svg and Cloudflare _headers (CSP frame-ancestors)
├── scripts/
│   └── google-auth.mjs          # One-time local Google OAuth helper (Node built-ins only)
├── src/
│   ├── config.ts                # Single source of truth for host profile, schedule, embed origins & copy
│   ├── data/                    # Derived rules, call/invite types & reply-window wording helpers
│   ├── layouts/                 # Base HTML layout (with ?embed=1 support)
│   ├── pages/                   # Astro pages: /, /book/[type], /done, /reschedule, /cancel, /invite, /privacy
│   ├── client/                  # Zero-framework browser scripts, tz-picker, RFC 5545 .ics & pure form rules
│   ├── styles/                  # Design tokens (light/dark) and responsive CSS
│   └── worker/
│       ├── index.ts             # Worker fetch (API + static CSP) + scheduled entrypoints
│       ├── scheduled.ts         # 15-minute cron (expiry, Telegram retry, pre-call brief, 90-day retention)
│       ├── routes/              # /api/slots, /api/bookings, /api/reschedule, /api/cancel, /api/invite, /api/telegram
│       └── lib/                 # D1 queries, slot engine + diagnostics, Google, Telegram, Resend, HMAC security
├── test/                        # 1,060+ unit & integration tests running in workerd + D1
├── SETUP.md                     # Full production deployment & Google Calendar setup guide
├── CHANGELOG.md                 # Version history
└── wrangler.toml                # Cloudflare Worker, Assets, D1, and Cron configuration
```

---

## License

[MIT](./LICENSE) — built by [Ngoc-Anh Mai](https://maingocanh.com).
