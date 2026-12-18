# Calendly Alternative

[![CI](https://github.com/maingocanh1702/calendly-alternative/actions/workflows/ci.yml/badge.svg)](https://github.com/maingocanh1702/calendly-alternative/actions/workflows/ci.yml)
[![License: MIT](https://img.shields.io/badge/License-MIT-green.svg)](./LICENSE)

A fast, approval-first, self-hosted Calendly alternative running on a **single Cloudflare Worker + D1** — no monthly SaaS fees, no backend server to maintain, and no Google Workspace required even if you want Google Calendar invites sent from your own custom domain (like `hi@yourdomain.com`).

> **Live demo:** [meets.maingocanh.com](https://meets.maingocanh.com)

---

## Features

- **Single-Worker Architecture ($0/mo on free tiers):** Serves the static [Astro](https://astro.build) booking site, JSON `/api/*` endpoints, [Cloudflare D1](https://developers.cloudflare.com/d1/) SQLite database, and a 15-minute cron job from one Cloudflare Worker.
- **Approval-First via Telegram:** Every booking request lands in your private Telegram chat with **Approve**, **Decline**, and **Open that day in Google Calendar** buttons. Reply directly to a request message to decline with a personal note.
- **Dynamic Booking Notice from Telegram:** Send `/notice` (or `/notice 6`) to your bot at any time to switch minimum booking notice between `1h`, `6h`, `12h`, and `24h` without redeploying.
- **Google Calendar + Automatic Google Meet:**
  - Checks real-time `freeBusy` across **one or multiple calendars** (`GOOGLE_CALENDAR_IDS`).
  - Creates a Google Calendar event with a **Google Meet link** and emails the invite when you tap **Approve**.
  - Works with **either a regular Gmail account (`you@gmail.com`)** OR a **custom-domain email (`hi@yourdomain.com`) with zero Google Workspace cost** — while still syncing busy times from your personal Gmail (see [SETUP.md](./SETUP.md#4-google-calendar-setup-gmail-or-custom-domain)).
- **Self-Service Guest Cancellation:** Confirmation emails include a private SHA-256-verified `/cancel` link (`Referrer-Policy: same-origin`). Cancelling removes the Google Calendar event (if already approved), frees the slot, and notifies you on Telegram.
- **Global Time Zone & DST Support:** Auto-detects the guest's browser time zone, lets them switch zones client-side without extra API calls, and handles Daylight Saving Time accurately for both host and guest zones using native `Intl` (zero date/timezone dependencies).
- **Accessible, Responsive UI:** Editorial light & dark themes following system preferences, WCAG AA contrast, zero client-side frameworks, and Turnstile as the only third-party browser script.
- **Production-Hardened:**
  - Cloudflare Turnstile verification, honeypot field, and minimum form fill-time guard.
  - Per-IP rate limiting (salted SHA-256 hash), per-email active request cap, daily call cap, and configurable before/after buffers.
  - Atomic D1 conditional `INSERT` and decision lease claims prevent double-booking and duplicate Google events under concurrent requests.
  - 15-minute cron automatically expires unanswered requests, notifies guests, and retries failed Telegram alerts.
  - Structured error logs record public IDs and error class names only — never guest PII or secrets.
- **Zero-Secret Local Dev:** `npm run dev` runs completely offline with local fakes for Google Calendar, Telegram, and Resend recorded in the local `dev_outbox` table.

---

## Architecture

```mermaid
flowchart LR
    Guest["Guest Browser"] -->|GET / , /book/30 , /book/60| Assets["Cloudflare Worker<br/>(Static Astro Assets)"]
    Guest -->|GET /api/slots<br/>POST /api/bookings<br/>GET/POST /api/cancel| Worker["Cloudflare Worker<br/>(/api/* + 15m Cron)"]
    Worker <--> D1[("Cloudflare D1<br/>(bookings, settings)")]
    Worker <-->|freeBusy / events.insert / delete| GCal["Google Calendar<br/>+ Google Meet"]
    Worker -->|Received / Declined / Expired| Resend["Resend HTTP API"]
    Worker <-->|Approve / Decline / /notice| TG["Telegram Bot API"]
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
- **`turnstileSiteKey`** — your public Cloudflare Turnstile site key (can also be overridden at build time via `PUBLIC_TURNSTILE_SITE_KEY`).
- **`languages`** — leave a single entry to hide the language picker automatically, or add 2+ languages (e.g. English + Spanish / Vietnamese / Japanese) to render pill selectors on the booking form.
- **`callTypes`** — call durations, names, blurbs, and badge colors (automatically generates `/book/<minutes>` routes).
- **`schedule`** — open days, opening/closing hours, slot step, minimum notice choices, booking horizon, buffer minutes, daily call cap, pending TTL, and per-email cap.
- **`copy`** — landing page headline, intro, "Good reasons to book", "Not what these calls are for", "How it works", and form hints.

Then update the non-secret runtime `[vars]` in [`wrangler.toml`](./wrangler.toml) (`SITE_URL`, `HOST_NAME`, `MAIL_FROM`, `GOOGLE_CALENDAR_IDS`) and your D1 `database_id`.

---

## Deploy to Production

Follow the complete step-by-step go-live runbook in **[`SETUP.md`](./SETUP.md)**. It covers:

1. Creating and migrating the remote **Cloudflare D1** database
2. Setting up **Cloudflare Turnstile**
3. Setting up **Google Calendar OAuth** with **both options**:
   - **Option A — Standard Gmail (`you@gmail.com`)**: fastest setup, invites sent from your Gmail account
   - **Option B — Custom-domain email (`hi@yourdomain.com`, like `hi@maingocanh.com`) + personal Gmail busy sync**: send Google Calendar invites from your own domain for **$0 (no Google Workspace needed)** while still reading busy times from your regular Gmail calendar
4. Configuring **Resend** for transactional emails from your domain
5. Creating a **Telegram bot** and registering its webhook + `/notice` menu
6. Attaching all 9 Wrangler secrets, binding a custom domain (e.g. `book.yourdomain.com`), and running end-to-end verification checks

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
├── migrations/                  # D1 SQLite migrations (bookings, dev_outbox, settings)
├── scripts/
│   └── google-auth.mjs          # One-time local Google OAuth helper (Node built-ins only)
├── src/
│   ├── config.ts                # Single source of truth for host profile, schedule & copy
│   ├── data/                    # Derived rules & reply-window wording helpers
│   ├── layouts/                 # Base HTML layout
│   ├── pages/                   # Astro pages: /, /book/[type], /done, /cancel, /privacy
│   ├── client/                  # Zero-framework browser scripts & pure formatting/form rules
│   ├── styles/                  # Design tokens (light/dark) and responsive CSS
│   └── worker/
│       ├── index.ts             # Worker fetch + scheduled entrypoints
│       ├── scheduled.ts         # 15-minute cron (expiry + Telegram retry)
│       ├── routes/              # /api/slots, /api/bookings, /api/telegram, /api/cancel
│       └── lib/                 # D1 queries, slot engine, Google, Telegram, Resend, security
├── test/                        # 890+ unit & integration tests running in workerd + D1
├── SETUP.md                     # Full production deployment & Google Calendar setup guide
├── CHANGELOG.md                 # Version history
└── wrangler.toml                # Cloudflare Worker, Assets, D1, and Cron configuration
```

---

## License

[MIT](./LICENSE) — built by [Ngoc-Anh Mai](https://maingocanh.com).
