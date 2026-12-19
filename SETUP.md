# Production Setup & Self-Hosting Guide

This guide walks you through deploying your own instance of **Calendar Me** (a free, self-hosted Calendly alternative) on Cloudflare Workers + D1, connecting **Google Calendar** (with either a **regular Gmail account** or a **custom-domain email like `hi@yourdomain.com`** without paying for Google Workspace), **Resend**, **Cloudflare Turnstile**, and **Telegram**.

Everything here runs on free tiers for personal booking volume.

> **Security note:** Never commit secrets, OAuth client JSON files, or `.dev.vars` to Git. All secrets are stored with `npx wrangler secret put`.

---

## Prerequisites

- **Node.js `^20.19.0 || >=22.12.0`** and `npm` (`node -v` to verify).
- A **Cloudflare account** (with your custom domain on Cloudflare DNS if you want `book.yourdomain.com`).
- A **Google Cloud** account (free) to create an OAuth client for Google Calendar.
- A **Resend** account (free tier) with a verified sending domain for `MAIL_FROM`.
- A **Telegram** account to create a bot with `@BotFather`.
- `curl` and `openssl` (pre-installed on macOS and most Linux distributions).
- Make sure `npm run dev` is **stopped** before running `npm run google:auth` (both listen on `localhost:8787`).

Install dependencies first:

```sh
npm ci
npx wrangler --version
```

---

## 1. Personalize Your Config

1. Edit [`src/config.ts`](./src/config.ts):
   - Set `host.name`, `host.shortName`, `host.monogram`, `host.contactEmail`, `host.siteUrl`, `host.siteLabel`.
   - Set `host.timeZone` (any valid IANA time zone such as `America/New_York`, `Europe/London`, `Asia/Ho_Chi_Minh`, or `UTC`) and `host.timeZoneLabel` (e.g. `New York`, `London`, `Vietnam`, `UTC`).
   - Set `embedAllowedOrigins` to the origin(s) allowed to iframe your public booking pages (`?embed=1`), e.g. `['https://yourdomain.com']` (or `[]` to disable embedding).
   - Adjust `languages`, `callTypes`, `inviteCallTypes`, `schedule`, and `copy` as desired.
2. Update static assets:
   - Edit [`public/favicon.svg`](./public/favicon.svg) with your 2-letter monogram.
   - Edit [`public/_headers`](./public/_headers) so `frame-ancestors 'self' https://yourdomain.com` matches `embedAllowedOrigins` (never use `*`, and keep `'none'` on `/cancel`, `/reschedule`, `/invite`).
3. Edit `[vars]` in [`wrangler.toml`](./wrangler.toml):
   - `SITE_URL` — your public booking URL without a trailing slash (e.g. `https://book.yourdomain.com`).
   - `HOST_NAME` — your display name used in the email `From:` header (`HOST_NAME <MAIL_FROM>`).
   - `MAIL_FROM` — your verified Resend sender address (e.g. `hi@yourdomain.com`).
   - `GOOGLE_CALENDAR_IDS` — configured in Step 4 below.

---

## 2. Log in to Cloudflare & Create the D1 Database

```sh
npx wrangler login
npx wrangler whoami
```

If `whoami` lists multiple Cloudflare accounts, export the target account ID first:

```sh
export CLOUDFLARE_ACCOUNT_ID=<YOUR_ACCOUNT_ID>
```

Create the D1 database:

```sh
npx wrangler d1 create calendar-me
```

Copy the printed `database_id` (UUID) into `wrangler.toml` under `[[d1_databases]]`, replacing `00000000-0000-0000-0000-000000000000`. Keep `binding = "DB"` and `database_name = "calendar-me"`.

Apply the SQL migrations to the remote database:

```sh
npx wrangler d1 migrations apply DB --remote
```

**Verify:**

```sh
npx wrangler d1 migrations list DB --remote
npx wrangler d1 execute DB --remote --command "SELECT name FROM sqlite_master WHERE type = 'table' ORDER BY name"
```

You should see no unapplied migrations (`0001`–`0009`), and tables including `bookings`, `busy_blocks`, `busy_drafts`, `date_overrides`, `dev_outbox`, `host_cancel_drafts`, `invite_links`, and `settings`.

---

## 3. Set Up Cloudflare Turnstile

1. In the **Cloudflare Dashboard**, go to **Turnstile** → **Add widget**.
2. Name it (e.g. `booking`), add your production hostname (e.g. `book.yourdomain.com`), and choose **Managed** mode (required for `appearance: 'interaction-only'` so verified humans see zero widget chrome while challenged requests still render the interactive challenge).
3. Copy both the **Site Key** (public) and the **Secret Key** (private).
4. Configure the public **Site Key** using either method:
   - **Option 1 (simplest):** replace `turnstileSiteKey` in [`src/config.ts`](./src/config.ts).
   - **Option 2 (env/CI):** export `PUBLIC_TURNSTILE_SITE_KEY=<YOUR_SITE_KEY>` before running `npm run build` or `npx wrangler deploy`.
5. Keep the **Secret Key** for Step 7 (`TURNSTILE_SECRET`).

**Verify the real key is in the built output:**

```sh
npm run build
grep -rl "1x00000000000000000000AA" dist
grep -rl "<YOUR_SITE_KEY>" dist
```

The first `grep` must return nothing (test key gone); the second must match a file inside `dist/`.

---

## 4. Google Calendar Setup (Gmail or Custom Domain)

This app supports **two ways** to connect Google Calendar. Pick the one that matches how you want invites to appear to your guests:

| Setup | Calendar Invite Organizer | Busy Times Checked | Google Workspace Needed? |
|---|---|---|---|
| **Option A: Standard Gmail** | `you@gmail.com` | Your Gmail calendar (+ any calendars shared with it) | No |
| **Option B: Custom-Domain Email** (e.g. `hi@yourdomain.com`) | `hi@yourdomain.com` | Both `hi@yourdomain.com` AND your personal Gmail (`you@gmail.com`) | **No (100% free)** |

---

### Option A — Standard Gmail (`you@gmail.com`)

Fastest path if you are happy for Google Calendar invites to come from your `@gmail.com` address (while booking confirmation, decline, and expiry emails still come from `MAIL_FROM` via Resend).

1. Keep `GOOGLE_CALENDAR_IDS = "primary"` in `wrangler.toml`.
   - If you also want busy events from a secondary or work calendar to block slots, share that calendar with `you@gmail.com` (**See only free/busy**) and list its Calendar ID after `primary`, comma-separated:
     ```toml
     GOOGLE_CALENDAR_IDS = "primary,work@company.com"
     ```
   - To find a Calendar ID: open Google Calendar on the web → **Settings** → click the calendar under **Settings for my calendars** → **Integrate calendar** → **Calendar ID**.
2. Proceed to **Step 4c (Create Google OAuth Credentials)** and sign in with `you@gmail.com` during `npm run google:auth`.

---

### Option B — Custom-Domain Organizer (`hi@yourdomain.com`) + Personal Gmail Busy Sync (No Google Workspace!)

Use this if you want **every Google Calendar invite to show your custom domain email** (for example `hi@yourdomain.com`, just like `hi@maingocanh.com` on the live demo) **without paying for Google Workspace**, while still blocking slots whenever you are busy on your regular personal Gmail calendar.

1. **Create a free Google Account using your custom-domain email:**
   - Go to [accounts.google.com/signup](https://accounts.google.com/signup) (use a private/incognito window so you don't mix sessions).
   - Click **"Use your existing email"** (or **"Use my current email address instead"**) and enter `hi@yourdomain.com`.
   - Verify the confirmation code sent to your existing mailbox. Your email inbox stays completely untouched on your current mail host (Hostinger, Fastmail, iCloud+, Zoho, Cloudflare Email Routing, etc.) — this only creates a free Google Account identity for Google Calendar & Meet.
2. **Initialize Google Calendar & test invite deliverability:**
   - Visit [calendar.google.com](https://calendar.google.com) signed in as `hi@yourdomain.com` so Google initializes the `primary` calendar.
   - Create a quick test event inviting a second mailbox you own, and send the invite.
   - Verify that the invite lands in **Inbox** (not Spam) and shows `hi@yourdomain.com` as the organizer / `Reply-To`.
3. **Share your personal Gmail calendar's free/busy with `hi@yourdomain.com`:**
   - Open [calendar.google.com](https://calendar.google.com) signed in as your regular personal Gmail (`you@gmail.com`).
   - Go to **Settings** → click your primary calendar under **Settings for my calendars** → **Share with specific people or groups** → **Add people and groups**.
   - Enter `hi@yourdomain.com` and choose **"See only free/busy (hide details)"** → **Send**.
   - Repeat for any other personal/work calendars whose busy events should block booking slots.
4. **List both calendars in `wrangler.toml`:**
   ```toml
   GOOGLE_CALENDAR_IDS = "primary,you@gmail.com"
   ```
   - `primary` is `hi@yourdomain.com`'s calendar (where approved events + Google Meet links are created).
   - `you@gmail.com` is read for free/busy only so personal events still block your availability.
   - **Important:** Always keep `primary` in `GOOGLE_CALENDAR_IDS`, and verify that `hi@yourdomain.com` has at least free/busy access to every listed calendar. If Google returns an error for any listed calendar ID, `/api/slots` fails closed with HTTP `500` rather than offering double-booked times.
5. Proceed to **Step 4c** below and sign in as **`hi@yourdomain.com`** when running `npm run google:auth`.

> **Migrating later from Gmail to a custom-domain organizer?**
> 1. Update `GOOGLE_CALENDAR_IDS = "primary,you@gmail.com"` in `wrangler.toml` and run `npx wrangler deploy` **first**.
> 2. Run `npm run google:auth` signed in as `hi@yourdomain.com` (in a private window), then run `npx wrangler secret put GOOGLE_REFRESH_TOKEN`.
> 3. Note: events created earlier under the old Gmail account remain on that old calendar; the Worker won't be able to delete them automatically (Google returns 404, which cancel treats as already deleted), so delete old pre-migration events manually if needed.

---

### 4c. Create Google Cloud OAuth Credentials & Get `GOOGLE_REFRESH_TOKEN`

You can create the Google Cloud project under either Google account (your regular Gmail or your custom-domain Google account).

1. Open [Google Cloud Console](https://console.cloud.google.com/) and create a new project (e.g. `booking-app`).
2. Go to **APIs & Services → Library**, search for **Google Calendar API**, and click **Enable**.
3. Go to **Google Auth Platform** (or **APIs & Services → OAuth consent screen**):
   - User Type: **External**.
   - App name: e.g. `Book a call`
   - Privacy policy link: `https://book.yourdomain.com/privacy`
   - Authorized domain: `yourdomain.com`
   - Scopes: add both:
     - `https://www.googleapis.com/auth/calendar.freebusy`
     - `https://www.googleapis.com/auth/calendar.events`
   - **Publish the app to Production** (under **Audience → Publish app**). You do **not** need to submit for Google verification because only you authorize the app, and you will simply click through Google's "unverified app" warning once. **Leaving the app in "Testing" makes refresh tokens expire after 7 days!**
4. Go to **Clients → Create Client**:
   - Application type: **Web application**.
   - Authorized redirect URI:
     ```text
     http://localhost:8787/api/google/callback
     ```
   - Create and copy the **Client ID** and **Client Secret**.
5. Run the included local OAuth helper (stop `npm run dev` first so port `8787` is free):

```sh
export GOOGLE_CLIENT_ID='<CLIENT_ID>'
read -rs GOOGLE_CLIENT_SECRET && export GOOGLE_CLIENT_SECRET
npm run google:auth
```

Paste the Client Secret at the silent prompt and press Enter. Open the printed URL in your browser:
- Sign in with **`you@gmail.com`** (Option A) OR **`hi@yourdomain.com`** (Option B — use a private window to avoid picking the wrong Google session).
- Click through the "Google hasn't verified this app" screen → **Continue**.
- Make sure **both** calendar permission checkboxes are ticked (the script verifies both scopes were granted).
- Copy the printed `Refresh token` for Step 7, then clear your shell variables:

```sh
unset GOOGLE_CLIENT_ID GOOGLE_CLIENT_SECRET
```

---

## 5. Set Up Resend (Transactional Guest Emails)

The Worker sends five guest emails via the Resend HTTP API (`src/worker/lib/mail.ts`):
- **Request received** (includes private `/reschedule` and `/cancel` links)
- **Request updated** (when a guest moves a pending request before approval)
- **Request declined** (with your optional personal note)
- **Call cancelled by host** (when you cancel a confirmed call from Telegram, with your optional personal note)
- **Request expired**

When a call is **confirmed** (or a confirmed call is rescheduled), Google Calendar sends the official calendar invite / update directly via `sendUpdates=all` (including any optional extra guest emails).

1. Sign up at [resend.com](https://resend.com) and go to **Domains → Add Domain**.
2. Add your domain (e.g. `yourdomain.com`) and add the DNS records (SPF/DKIM) in Cloudflare DNS until Resend shows **Verified**.
   - Your existing mailbox (Hostinger, Fastmail, Gmail, etc.) stays untouched; only outgoing transactional mail goes through Resend.
3. Go to **API Keys → Create API Key**, give it **Sending access** for your domain, and copy the key (`re_...`) for Step 7 (`RESEND_API_KEY`).
4. Make sure `MAIL_FROM` in `wrangler.toml` uses that verified domain (e.g. `hi@yourdomain.com`).

---

## 6. Create Your Telegram Bot & Get Your Chat ID

1. In Telegram, open **@BotFather**, send `/newbot`, follow the prompts, and copy the **Bot Token**.
2. Open a **private chat** with your new bot and send `/start`.
3. Fetch your numeric chat ID (run this **before** setting a webhook, because Telegram disables `getUpdates` once a webhook is active):

```sh
read -rs BOT_TOKEN && export BOT_TOKEN
curl -sS "https://api.telegram.org/bot${BOT_TOKEN}/getUpdates"
```

Find `"chat":{"id":<NUMBER>}` (and verify `"from":{"id":<NUMBER>}` is the same number). That number is your `TELEGRAM_CHAT_ID`. If `result` is empty, send another message to the bot and run `getUpdates` again.

Generate a random webhook secret and keep it in your terminal until Step 9:

```sh
export WEBHOOK_SECRET=$(openssl rand -hex 32)
```

---

## 7. Deploy Worker & Set Secrets

Deploy once before attaching secrets so the Worker exists in Cloudflare:

```sh
npx wrangler deploy
```

Check health on the printed `workers.dev` URL:

```sh
curl -sS https://<YOUR_WORKER>.workers.dev/api/health
```

Expected: `{"ok":true}`.

Now attach all **10 secrets** (paste each value when prompted; the three piped lines run automatically):

| Secret | Value |
|---|---|
| `GOOGLE_CLIENT_ID` | Google OAuth Client ID (Step 4c) |
| `GOOGLE_CLIENT_SECRET` | Google OAuth Client Secret (Step 4c) |
| `GOOGLE_REFRESH_TOKEN` | Refresh token from `npm run google:auth` (Step 4c) |
| `TELEGRAM_BOT_TOKEN` | BotFather API token (Step 6) |
| `TELEGRAM_CHAT_ID` | Your private Telegram user/chat numeric ID (Step 6) |
| `TELEGRAM_WEBHOOK_SECRET` | `WEBHOOK_SECRET` from Step 6 |
| `RESEND_API_KEY` | Resend API key with Sending access (Step 5) |
| `TURNSTILE_SECRET` | Turnstile Secret Key (Step 3) |
| `IP_SALT` | Random secret string for salting IP rate-limit hashes |
| `MANAGE_TOKEN_SECRET` | Random ≥32-byte HMAC secret for deterministic `/reschedule` & `/cancel` links embedded in Google Calendar invites |

```sh
npx wrangler secret put GOOGLE_CLIENT_ID
npx wrangler secret put GOOGLE_CLIENT_SECRET
npx wrangler secret put GOOGLE_REFRESH_TOKEN
npx wrangler secret put TELEGRAM_BOT_TOKEN
npx wrangler secret put TELEGRAM_CHAT_ID
printf %s "$WEBHOOK_SECRET" | npx wrangler secret put TELEGRAM_WEBHOOK_SECRET
npx wrangler secret put RESEND_API_KEY
npx wrangler secret put TURNSTILE_SECRET
openssl rand -hex 32 | tr -d '\n' | npx wrangler secret put IP_SALT
openssl rand -base64 32 | tr -d '\n' | npx wrangler secret put MANAGE_TOKEN_SECRET
```

**Verify:**

```sh
npx wrangler secret list
```

Confirm all 10 secret names appear, and **`DEV_MODE` is NOT present** (never set `DEV_MODE` in production — the cron job uses `DEV_MODE=1` to switch to fakes).

---

## 8. Attach Your Custom Domain

In the Cloudflare Dashboard:
- **Workers & Pages** → `calendar-me` → **Settings** → **Domains & Routes** → **Add** → **Custom domain** → enter `book.yourdomain.com`.

Or via CLI:

```sh
npx wrangler deploy --domain book.yourdomain.com
```

**Verify:**

```sh
curl -sS https://book.yourdomain.com/api/health
curl -sSL -o /dev/null -w "%{http_code}\n" https://book.yourdomain.com/privacy
```

Expected: `{"ok":true}` and `200`.

---

## 9. Register the Telegram Webhook & Slash Commands

Run this after your custom domain is live:

```sh
curl -sS "https://api.telegram.org/bot${BOT_TOKEN}/setWebhook" \
  --data-urlencode "url=https://book.yourdomain.com/api/telegram" \
  --data-urlencode "secret_token=${WEBHOOK_SECRET}" \
  --data-urlencode 'allowed_updates=["message","callback_query"]'

curl -sS "https://api.telegram.org/bot${BOT_TOKEN}/getWebhookInfo"
```

Register all 19 host-ops commands in Telegram's slash-command menu, privately scoped to your owner chat (`BotCommandScopeChat`, clearing public scopes so strangers see no admin commands):

```sh
TELEGRAM_BOT_TOKEN="$BOT_TOKEN" TELEGRAM_CHAT_ID="<YOUR_CHAT_ID>" npm run telegram:commands
```

Expected: `Registered 19 Telegram bot commands (owner chat only (BotCommandScopeChat)).`

Clear your temporary shell variables after verifying:

```sh
unset BOT_TOKEN WEBHOOK_SECRET
```

### Telegram Command Quick Reference

| Command | Example | Effect |
|---|---|---|
| `/start` / `/status` | `/status` | Open the 3×3 **Tabbed Control Hub** (open/paused status, notice, cap, digest, upcoming counts, overrides, busy blocks & edit-in-place `More ▾` tabs) |
| `/upcoming` | `/upcoming` | List waiting requests (`Approve` / `Decline` / `Info`) and confirmed upcoming calls (`Meet` / `Info` / `Cancel`) with full detail drill-down & `Sync` |
| `/busy [...]` | `/busy today 14:00-16:00 Focus` | Block personal busy time on Google Calendar as an opaque private event (no args opens the interactive picker; supports `--daily N`, `--weekdays`, `--weekly N`, and `/busy list`) |
| `/sync` | `/sync` | Run Google Calendar → D1 reconciliation on demand right away |
| `/digest [...]` | `/digest 8` | Configure the daily Morning Agenda digest (`on`, `off`, hour `0..23`, `test`, or no args for inline menu) |
| `/quiet [...]` | `/quiet 23:00-07:30` | Configure opt-in Quiet Hours (`on`, `off`, `HH:MM-HH:MM`, or no args for inline menu; silences non-urgent alerts overnight while keeping Pre-call Briefs loud) |
| `/pin` | `/pin` | Pin or refresh the auto-updating 2-line **Pinned Live Status Bar** at the top of the chat |
| `/stats [7\|30\|90]` | `/stats 30` | Show booking volume, approval ratio, reschedules, invite-link count & duration splits |
| `/health` | `/health` | Live system health check: Google Calendar probe, subsystem config, last cron heartbeat & alert state |
| `/notice [1\|6\|12\|24]` | `/notice 6` | Change minimum booking notice (no arg opens inline button menu) |
| `/cap [1..6]` | `/cap 2` | Change daily call cap (no arg opens inline button menu) |
| `/pause [dur] [reason]` | `/pause 24h Travelling` | Pause new bookings manually or with timed auto-resume (`24h`, `3d`, `7d`, `tomorrow`; optional public banner message ≤ 200 chars) |
| `/resume` | `/resume` | Reopen bookings |
| `/off [date]` | `/off tomorrow` | Close a specific date within the booking horizon (no arg opens 7-day inline picker; supports `today`, `tomorrow`, `YYYY-MM-DD`) |
| `/hours [date ...]` | `/hours tomorrow 10:00-12:00,14:00-16:00` | Override hours for a date (no arg opens interactive 7-day + 5-preset picker; supports split windows on `:00`/`:30` boundaries) |
| `/clear [date]` | `/clear 2027-01-15` | Restore default hours for a date (no arg opens active overrides picker) |
| `/troubleshoot [date] [mins]` | `/troubleshoot tomorrow 60` | Show why every slot on a day is `FREE` or blocked (`CALENDAR_BUSY`, `DAILY_CAP`, `MIN_NOTICE`, etc.) |
| `/slots [mins] [days]` | `/slots 30 5` | Format open times as copy-pasteable text with an inline `30m/60m × 3d/7d/14d` switcher |
| `/link [mins] [vip]` | `/link 60 vip` | Mint a single-use 14-day `/invite?code=...` link (no arg opens 1-tap type picker; `vip` = instant auto-approve + bypass notice) |
| `/links` | `/links` | List active unused invite links with inline **Revoke** buttons |
| `/help` | `/help` | Display all commands |
| *(Reply to request / cancel / busy card)* | *(any text)* | Decline with a note, host-cancel a confirmed call with a note, or set a custom label on a `/busy` draft |

---

## 10. End-to-End Smoke Checks

Open a second terminal to watch live logs (only error class names and public IDs are logged):

```sh
npx wrangler tail --format pretty
```

1. **Webhook rejects unauthorized requests (`403`):**
   ```sh
   curl -sS -o /dev/null -w "%{http_code}\n" -X POST https://book.yourdomain.com/api/telegram -d '{}'
   ```
2. **Slots endpoint queries Google Calendar (`200`):**
   ```sh
   D=$(date -v+3d +%F 2>/dev/null || date -d '+3 days' +%F)
   curl -sS "https://book.yourdomain.com/api/slots?type=30&from=${D}&to=${D}"
   ```
3. **Busy sync check:** Create a temporary "TEST busy" event on each calendar listed in `GOOGLE_CALENDAR_IDS` on day `D`, re-run the `/api/slots` check, verify overlapping slots (±15 min buffer) disappear, then delete the test events.
4. **Full booking, reschedule, and cancel lifecycle:**
   - Submit a test booking on `https://book.yourdomain.com/` using a secondary email address.
   - Verify you receive the Telegram request card AND the guest receives the Resend "request received" email with both `/reschedule` and `/cancel` links.
   - Tap **Approve** in Telegram → verify the Google Calendar event with a Meet link is created, the invite arrives from the expected organizer (`you@gmail.com` or `hi@yourdomain.com`), and the event description includes the Reschedule & Cancel links.
   - Open the `/reschedule` link and move the call to another slot → verify Google Calendar updates the event in place (same Meet link) and Telegram notifies you.
   - Open the `/cancel` link and cancel → verify the event is removed from Google Calendar and Telegram notifies you.
   - Test `/status`, `/notice`, `/cap`, and `/link 30` in Telegram.
5. **CSP frame-ancestors check:**
   ```sh
   for p in / /book/30 /invite /cancel /reschedule; do
     echo "=== $p ==="
     curl -sI "https://book.yourdomain.com${p}" | grep -i '^content-security-policy:'
   done
   ```
   Public pages (`/`, `/book/30`) should return `frame-ancestors 'self' https://yourdomain.com` (never `*`); token pages (`/invite`, `/cancel`, `/reschedule`) must return `frame-ancestors 'none'`.
6. **Cron check:** At the next 15-minute boundary (`:00`, `:15`, `:30`, `:45`), `wrangler tail` logs `cron: 0 expired, 0 notices retried, 0 briefs sent, 0 pruned`.

---

## 11. Optional: Enable Auto-Deploy on Merge (GitHub Actions)

This repo includes an opt-in deploy workflow at [`.github/workflows/deploy.yml`](./.github/workflows/deploy.yml). Until you configure Cloudflare secrets in GitHub, pushes to `main` skip deployment cleanly.

Once enabled, every merge to `main` (and any manual **Run workflow** click) runs sequentially with concurrency protection: `npm ci` → `typecheck` → `test` → `wrangler d1 migrations apply DB --remote` → `wrangler deploy` → post-deploy `/api/health` and CSP smoke checks.

1. **Create a scoped Cloudflare API Token** (*Cloudflare Dashboard → My Profile → API Tokens → Create Token → Create Custom Token*):
   - `Account` → **Workers Scripts: Edit**
   - `Account` → **D1: Edit**
   - `Account` → **Account Settings: Read**
   - Account Resources: Include → your Cloudflare account.
2. **Copy your Cloudflare Account ID** (from the Cloudflare Dashboard sidebar or `npx wrangler whoami`).
3. **Add two Repository Secrets** in your GitHub fork (*Settings → Secrets and variables → Actions → Secrets*):
   - `CLOUDFLARE_API_TOKEN` — the custom token from step 1
   - `CLOUDFLARE_ACCOUNT_ID` — your 32-character Account ID from step 2
4. *(Optional)* If you chose **Option 2** for Turnstile in Step 3 instead of hardcoding `turnstileSiteKey` in `src/config.ts`, add a Repository Variable under *Settings → Secrets and variables → Actions → Variables*:
   - `PUBLIC_TURNSTILE_SITE_KEY` — your public Turnstile Site Key

---

## Troubleshooting

| Symptom | Likely Cause & Fix |
|---|---|
| Booking returns `403` ("The spam check failed") | Turnstile site key in `src/config.ts` / `PUBLIC_TURNSTILE_SITE_KEY` is still the test key, doesn't match `TURNSTILE_SECRET`, or the hostname isn't allowed on the Turnstile widget. Fix and redeploy. |
| `/api/slots` returns `500` (`GoogleAuthError` in logs) | Missing `GOOGLE_*` secret, revoked app access, or OAuth consent screen still in "Testing" (7-day token expiry). Check `npx wrangler secret list`, publish OAuth app to Production, and re-run `npm run google:auth` + `npx wrangler secret put GOOGLE_REFRESH_TOKEN`. |
| `/api/slots` returns `500` (`GoogleError` in logs) | One of the IDs in `GOOGLE_CALENDAR_IDS` is misspelled or not shared (free/busy) with the Google account you authorized in `google:auth`. |
| No Telegram notification arrives | Check `TELEGRAM_BOT_TOKEN` and `TELEGRAM_CHAT_ID`. The 15-minute cron automatically retries unsent Telegram notifications. |
| Telegram buttons do nothing | Run `getWebhookInfo`. A `403` error means `TELEGRAM_WEBHOOK_SECRET` doesn't match the webhook's `secret_token`. No error usually means `TELEGRAM_CHAT_ID` doesn't match your private user/chat ID. |
| Guest receives no email (`MailError` in logs) | Check Resend Dashboard → Logs: `401/403` = invalid `RESEND_API_KEY`; `422` = `MAIL_FROM` domain not verified in Resend. |
| Google Calendar event description is missing Reschedule/Cancel links | Set `MANAGE_TOKEN_SECRET` via `openssl rand -base64 32 \| tr -d '\n' \| npx wrangler secret put MANAGE_TOKEN_SECRET`. Note: existing bookings created before setting the secret keep their original random cancel token and continue working cleanly. |
| Iframe embed (`?embed=1`) is blocked by browser | Ensure your parent site's exact origin (`https://yourdomain.com`) is listed in both `embedAllowedOrigins` in `src/config.ts` and `public/_headers`, then redeploy. |

---

## Operations & Known Limits

- **Upgrading to v2.3.0:** Zero new SQL migrations required! Simply deploy (`npx wrangler deploy` or merge to `main`) and re-run `TELEGRAM_BOT_TOKEN="$BOT_TOKEN" TELEGRAM_CHAT_ID="<YOUR_CHAT_ID>" npm run telegram:commands` to register all 19 commands privately to your chat (`BotCommandScopeChat`).
- **Upgrading to v2.2.0:** Run `npx wrangler d1 migrations apply DB --remote` (applies `0007`–`0009`) **before** `npx wrangler deploy` (or let GitHub Actions `deploy.yml` run it automatically on merge), then refresh your Telegram slash commands via `TELEGRAM_BOT_TOKEN=... npm run telegram:commands` (Step 9). Existing bookings remain valid.
- **Redeploying:** Any change to `src/config.ts`, `public/_headers`, `wrangler.toml` `[vars]`, or code requires `npx wrangler deploy`. Secret updates via `npx wrangler secret put` take effect immediately.
- **Rollback:** Run `npx wrangler deployments list`, then `npx wrangler rollback <VERSION_ID>`.
- **Cron latency:** Pending requests expire within up to 15 minutes of `expires_at`, and pre-call briefs fire 20–35 minutes before confirmed calls (`*/15 * * * *`).
- **Rate limits:** Bookings are capped at 3 requests / 10 minutes and 12 requests / 24 hours per salted IP hash (`src/worker/lib/db.ts`). `/api/slots` is unthrottled by default; add a Cloudflare WAF rate-limiting rule if you expect heavy traffic.
- **Row retention:** The 15-minute cron automatically deletes completed/declined/expired/cancelled bookings, unreferenced expired/revoked/used invite links, and `dev_outbox` rows older than 90 days (configurable via `schedule.retentionDays`, capped at 50 rows per table per run).
