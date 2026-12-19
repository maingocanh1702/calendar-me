# Changelog

All notable changes to this project will be documented in this file.

The format is based on [Keep a Changelog](https://keepachangelog.com/en/1.1.0/),
and this project adheres to [Semantic Versioning](https://semver.org/spec/v2.0.0.html).

## [v2.4.0] - 2026-12-20

### Added

- **Telegram Mini App Outlook-Style Visual Calendar (`/tg/calendar`):**
  - **Stateless Owner Auth (`src/worker/lib/tg-webapp-auth.ts`):** Authenticates every `/api/tg/*` call via `Authorization: tma <initData>` using Telegram WebApp HMAC-SHA256 (`WebAppData` key derivation), constant-time signature verification, 4-hour `auth_date` freshness window, and strict owner ID check (`TELEGRAM_OWNER_ID` or positive `TELEGRAM_CHAT_ID`) with zero cookies (`Cache-Control: no-store`).
  - **Visual Day Timeline (`src/pages/tg/calendar.astro`, `src/client/tg-calendar.ts`, `src/client/tg-calendar-layout.ts`, `src/styles/tg-calendar.css`):** Outlook-style vertical hour grid (`07:00–22:00` in configured `HOST_TIME_ZONE`) with a 7-day rolling Mon–Sun strip (per-day density dots & day-off strikethrough), live Google Calendar events, bot busy blocks, confirmed & pending Meet calls, live red current-time needle, shaded outside-hours bands, multi-column overlap stacking, tappable `+ Block` free-gap pills, and native Telegram Light/Dark theme sync (`colorScheme` + `themeChanged`).
  - **Tap-to-Block & Remove Busy (`GET /api/tg/day`, `POST /api/tg/busy`, `DELETE /api/tg/busy/:publicId`):** Tap any free gap or the floating `+ Block busy` button to create one-off or recurring (`RRULE`) private Google Calendar busy blocks with time steppers, quick durations, live overlap warnings, and idempotency keys (`409 in_flight` race-safe retries). Tap any existing bot busy block to delete it from Google Calendar and D1 while syncing the original Telegram confirmation card and Pinned Live Status Bar.
  - **Direct Approve & Decline Inside the Mini App (`POST /api/tg/bookings/:publicId/approve`, `POST /api/tg/bookings/:publicId/decline`):** Extracted the shared booking decision engine into `src/worker/lib/booking-decisions.ts` (reused by both the Telegram webhook and Mini App routes) with atomic lease claims (`claimDecision`), Google Meet event creation, Resend decline emails with optional personal notes, original Telegram request-card syncing, and automatic Pinned Live Status Bar refresh.
  - **Private-Chat Entry Points & Explicit Framing CSP:** Added `📅 Open visual timeline` (`web_app`) buttons to the Control Hub and `/busy` Step 1 (automatically restricted to private user chats via `timelineWebAppUrlForChat` so group/forum supergroup chats never hit Telegram `BUTTON_TYPE_INVALID`). Applied explicit non-wildcard Telegram Web `Content-Security-Policy: frame-ancestors 'self' https://web.telegram.org https://webk.telegram.org https://webz.telegram.org` on `/tg/calendar` in both Worker responses and `public/_headers`.
  - **Documentation & Screenshots:** Added 4 rendered Telegram Mini App screenshots (`docs/screenshots/tg-miniapp-*.png`) and updated `README.md` features and architecture diagram.
  - **Tests:** Added `test/tg-webapp.test.ts` (`TMA-1`–`TMA-14`) covering HMAC auth, replay/tamper/non-owner rejection, `/api/tg/day` layout & fail-open behavior, busy create/delete + overlap + idempotency races, direct Approve/Decline + concurrent conflicts + partial mail delivery, and non-wildcard Telegram CSP — expanding the suite to **40 test files / 1,339 tests**.

## [v2.3.3] - 2026-12-19

### Added & Changed

- **Visual `/busy` Day Timeline with Calendar Event Titles, 3-Column `⛔`/`🟢` Grid & 1-Tap Free-Gap Shortcuts:**
  - **Chronological Day Timeline (`🔴 Busy / 🟢 Free`):** Steps 2 & 3 of `/busy` fetch Google Calendar `freeBusy` (4 s fail-open) and opaque event titles (`events.list`, independent 3 s fail-open with per-calendar fault isolation, reusing the existing `calendar.events` OAuth scope) in parallel, rendering a grouped card showing each busy event's title & duration (`🔴 08:30–10:00 · Weekly sync (1h 30m)`) interleaved with remaining free gaps (`🟢 12:00–13:30 · Free (1h 30m)`). Transparent ("Free"), cancelled, and self-declined invites are skipped; freeBusy-only calendars fall back cleanly to `Busy`; long titles truncate safely on Unicode code points without splitting emoji surrogate pairs.
  - **High-Contrast 3-Column Start Grid & 1-Tap Free-Gap Blocking:** Replaces low-contrast `·HH:MM` markers with 3-column `⛔ HH:MM` (busy) / `🟢 HH:MM` (free) buttons (7–8 chars ≤ 11-char mobile width guard) and adds up to 3 one-tap `⛔ Block HH:MM–HH:MM (dur)` free-gap buttons jumping straight to Step 4 Review.
  - **Clean Link Bubbles:** Removes the redundant Hub reply quote (`reply_parameters`) when opening the link picker from the Control Hub.
  - Added `G5` (`listDayBusyEvents`) and `BR32` (timeline, emoji-safe truncation & mid-day free-gap rounding), expanding the suite to **39 test files / 1,325 tests**.

## [v2.3.2] - 2026-12-19

### Added

- **Live Google Calendar `freeBusy` Sync in `/busy` Interactive Picker:**
  - **Step 2 (Start time):** Queries live Google Calendar `freeBusy` across all `GOOGLE_CALENDAR_IDS` (and `dev/fake-busy.json` + active D1 `busy_blocks` in `DEV_MODE`) with a 4 s fail-open timeout, displays merged `📅 Busy on Calendar: ...` ranges (or `📅 Google Calendar: free all day`), hides 30-min start ticks already 100% covered on Calendar by default (and hides `Full day` when all remaining open slots are busy), and adds a `Show all times (incl. busy)` ↔ `Free times only` toggle (`·HH:MM` markers) so recurring or overlapping blocks stay 1 tap away.
  - **Step 3 (Duration):** Marks durations overlapping existing Calendar busy times with `⚠️` (mobile-safe ≤ 17 chars) and offers a full-width `Until HH:MM (next busy)` quick-pick shortcut when the next Calendar event starts before open-hours close on a boundary not already in the 30-min grid.
  - **Step 4 (Review):** Checks `freeBusy` in parallel with D1 booking overlaps on the actual first-occurrence date (tracking weekend-to-Monday Repeat shifts) and shows a non-blocking `📅 Calendar already busy on ...` line.
  - **Revision-Fenced Concurrency:** Allocates monotonic revision tokens on `busy_picker_ops.next_revision` across Steps 1–3 (`advanceBusyPickerNav`) and checks draft step/revision in Step 4 so in-flight `freeBusy` calls can never overwrite concurrent `Cancel`, `Save`, or newer taps.
  - Added 8 unit/integration tests (`BR29`–`BR31`, `TB43`–`TB47`) and mobile width coverage in `V2-17`, expanding the suite to **39 test files / 1,323 tests**.

## [v2.3.1] - 2026-12-19

### Changed

- **Telegram Mobile UX Polish:**
  - Replaced cramped 3- and 4-column inline keyboards across the Control Hub, `More tools & settings`, Pinned Live Status Bar (2×2), Quiet Hours presets, and date pickers (`Today · 19 Dec`, `Tmr · 20 Dec`) with strictly **2-column mobile grids** featuring emoji anchors and live state badges (`📅 Upcoming · N⏳`, `⏱ Notice · 1h`, `📊 Cap · 3/d`, `☀️ Digest · 08:00`, `🌙 Quiet · Off`, full-width `⚙️ More tools & settings ▾`), eliminating iOS button middle-truncation.
  - Restructured `/status` into a scannable grouped dashboard card (`📅 Schedule` with next confirmed call preview + `⚙️ Settings` showing Notice, Daily cap, Digest, and Quiet Hours) and removed redundant `reply_parameters` quote headers on standalone dashboard/menu commands.
  - Added 2-level `[ ← More ] [ ← Hub ]` navigation on `More` sub-screens and an automated mobile zero-truncation width guard test (`V2-17` in `test/telegram-ops-v2.test.ts`, bringing the suite to **39 test files / 1,315 tests**).

## [v2.3.0] - 2026-12-19

### Added

- **Telegram Ops Bot v2 (Zero New SQL Migrations):**
  - **Tabbed Edit-in-Place Control Hub & `More ▾` Menu:** `/start` and `/status` render a 3×3 Control Hub (`Upcoming calls`, `+ Block busy`, `Sync` | `Notice`, `Cap`, `Pause`/`Resume` | `New link`, `Open slots`, `More ▾`) where `More ▾` and all sub-menus edit the Hub message in place with `← Hub` navigation preserved across edits (reducing chat clutter while keeping `/link` and `/busy` pickers as fresh messages for idempotent PKs).
  - **`/upcoming` Full Booking Detail View (`Info #N`):** Tap `Info #N` on any waiting request or confirmed call to inspect the full topic, guest email, co-attendees, profile link, and returning-guest history in place — with Approve/Decline or Join Meet/Cancel actions and `← Upcoming` / `← Hub` navigation.
  - **On-Demand `/sync` & Proactive Google Calendar Outage Alerts:** Run `/sync` or tap `Sync` in the Hub / `/upcoming` to reconcile external Google Calendar deletions into D1 immediately. The 15-minute cron now alerts immediately on `GoogleAuthError` (revoked/expired refresh token) or after 2+ consecutive failing ticks on transient 5xx/429 outages (rate-limited with a 6-hour cooldown), and sends one recovery notice when sync succeeds again.
  - **Private Owner Command Menu (`BotCommandScopeChat`):** `npm run telegram:commands` expands to 19 commands and, when `TELEGRAM_CHAT_ID` is provided, scopes commands exclusively to the owner's private chat while clearing `default` and `all_private_chats` public scopes so non-owners see no admin commands.
  - **Opt-in Quiet Hours (`/quiet`):** Configurable in `src/config.ts` (`defaultQuietStartMin`/`defaultQuietEndMin`, default Off `23:00–07:30` host time) and toggled via `/quiet [on|off|HH:MM-HH:MM]` or Hub → `More ▾`. Silences non-urgent notifications (`disable_notification: true`) overnight while keeping urgent Pre-call Briefs and direct host replies loud.
  - **Pinned Live Status Bar (`/pin`):** Pins a compact 2-line live status banner at the top of your Telegram chat (`🟢 Open` / `⏸ Paused`, pending count, today's next call, notice, cap, digest, last updated), silently auto-refreshed on mutations and cron ticks (zero API calls when unpinned); tapping `Open Hub` opens a fresh Hub without overwriting the pin.
  - **Timed Auto-Resume Pause & Richer Morning Agenda:** `/pause [24h|3d|7d|tomorrow] [reason]` (and inline `Timed pause` presets) automatically reopen bookings when the timer elapses (both on read and via cron notification). Morning Agenda now includes a `Join next Meet (HH:MM)` URL button when today has a confirmed call and a pause reminder + `Resume bookings` button when paused.
  - **Interactive `/hours`, `/slots` & `/troubleshoot` Pickers:** No-arg `/hours` opens a 7-day date picker → 5-preset window picker; `/slots` attaches a `30m/60m × 3d/7d/14d` in-place switcher; Hub → `More ▾` → `Troubleshoot` opens a 7-day date picker with `30m/60m` toggle.
  - **Returning-Guest Past-Call Context:** Request Cards, VIP notices, Pre-call Briefs, and `/upcoming` Info views show `Returning guest · N past calls (last: ...)` for guests with prior completed confirmed calls.
  - **Booking Stats (`/stats [7|30|90]`) & Live Diagnostics (`/health`):** View booking volume, approval rate, reschedules, invite-link bookings, and duration splits, plus live Google Calendar probe, last cron heartbeat, and alert status without leaking secrets.
- **Tests:**
  - Added `test/telegram-ops-v2.test.ts` (16 tests) and updated `test/telegram-ops-hub.test.ts`, expanding the suite to **39 test files / 1,314 tests**.

## [v2.2.1] - 2026-12-19

### Changed

- Expanded the Telegram `/busy` Step 3 duration picker to offer **30-minute increments up to 5 hours** (`30m`, `1h`, `1.5h`, `2h`, `2.5h`, `3h`, `3.5h`, `4h`, `4.5h`, `5h`), keeping automatic deduplication with `Until 17:00` and `24:00` clipping.

## [v2.2.0] - 2026-12-19

### Added

- **Telegram Busy-Time Blocking & Recurring `RRULE` Blocks (`/busy`):**
  - Block personal focus or unavailable time directly from Telegram via an interactive inline picker (`/busy`: date → start → duration → optional repeat → review → save, or reply with an optional custom label) OR a 1-line command (`/busy today 14:00-16:00 Deep work`, `/busy 2027-01-12 09:00-10:30 Standup --weekdays`, `--daily 5`, `--weekly 4`).
  - Supports recurring RFC 5545 `RRULE` presets (Daily, Weekdays, Weekly, and custom weekday bitmask + week count) written as opaque `visibility: "private"` Google Calendar events (with `sendUpdates=none` and deterministic event IDs for safe retry reconciliation), so titles stay private to the host while blocking guest slots in real time.
  - Shows overlap warnings against pending/confirmed calls before saving, supports `/busy list` and inline removal (with confirmation for recurring series), merges active busy blocks into local `DEV_MODE` `/api/slots`, and automatically prunes expired drafts and 90-day old blocks in cron.
- **Telegram Ops Control Hub, `/upcoming`, Host Cancel & Safer Actions:**
  - `/start` and `/status` render a button-first **Control Hub** with quick actions (`Upcoming calls`, `+ Block busy`, `Pause`/`Resume`, `Notice`, `Daily cap`, `Digest`, `Create invite link`, `Day off`, `Open slots`). Unknown `/slash` commands reply with a clear hint pointing to `/help`.
  - `/upcoming` lists pending requests (with inline `Approve` / `Decline`) and confirmed upcoming calls (with `Join Google Meet` + `Cancel call`), paginated cleanly.
  - **Host Cancel flow:** cancel a confirmed call from `/upcoming` or its Telegram card via 2-step confirmation (optional personal note via reply), deleting the Google Calendar event, emailing the guest (`hostCancelledEmail` with a "Pick another time" CTA), freeing the daily cap, and serializing against concurrent guest reschedules via `confirmed_booking_locks`.
  - **2-Step Decline & Quick Join:** tapping `Decline` on a request card now asks for confirmation (`Confirm decline` / `Back`) to prevent accidental taps; approved cards include a direct **Join Google Meet** button.
  - Interactive no-arg inline pickers for `/link`, `/off` (7-day picker), and `/clear`, plus `today` / `tomorrow` (`tmr`) shortcuts across `/off`, `/hours`, `/clear`, and `/troubleshoot`.
  - Added `npm run telegram:commands` (`scripts/telegram-commands.mjs`) to register all 16 Telegram slash commands via `setMyCommands`.
- **Proactive Cron Digests & Pending Expiry Nudges (`/digest`):**
  - **Pending Expiring-Soon Nudge:** 15-minute cron sends a one-time Telegram reply reminder when a pending request is within 3 hours of expiring (and at least 1 hour old), with revision-bound `Approve` / `Decline` buttons and automatic reset if the guest reschedules.
  - **Morning Agenda Digest:** sends a once-per-day morning agenda in your configured `HOST_TIME_ZONE` (default `08:00`, configurable via `/digest [on|off|0..23|test]`) summarizing today's confirmed calls, pending requests awaiting approval, and active busy blocks — staying silent on completely empty days.
- **Google Calendar → D1 External-Deletion Auto-Reconciliation:**
  - Every 15-minute cron run verifies upcoming confirmed bookings (and rotates through active busy blocks, capped at 15 Google `events.get` calls/run with an auth/error circuit breaker) before firing Pre-call Briefs or the Morning Agenda.
  - If a confirmed booking was deleted directly inside Google Calendar (`404`, `410`, or `status: 'cancelled'`), the Worker automatically transitions it to `cancelled` in D1, edits its Telegram card (`Cancelled in Google Calendar. Time is free again.`), frees `daily_cap`, and prevents stale Morning Agenda / Pre-call Brief notifications (without sending duplicate emails, since Google Calendar already notifies attendees). Active busy blocks removed in Google Calendar are likewise marked `removed` in D1.
- **Tests:**
  - Added 5 new test suites (`test/busy-rules.test.ts`, `test/telegram-busy.test.ts`, `test/telegram-ops-hub.test.ts`, `test/proactive-digest.test.ts`, `test/gcal-reconcile.test.ts`) and expanded existing suites to **38 test files / 1,297 tests**.

### Migrations

- `migrations/0007_busy_blocks.sql` — adds `busy_blocks`, `busy_drafts`, `busy_picker_ops`, and `busy_command_dedup` tables.
- `migrations/0008_host_cancel_drafts.sql` — adds `host_cancel_drafts`, `link_picker_uses`, and `confirmed_booking_locks` tables.
- `migrations/0009_proactive_digest.sql` — adds `bookings.expiry_reminded_at` and `idx_bookings_expiry_remind`.

## [v2.1.3] - 2026-12-18

### Changed

- Renamed project and repository from `calendly-alternative` to **Calendar Me** (`calendar-me`), positioning Calendar Me clearly as a free, self-hosted Calendly alternative across `README.md`, `SETUP.md`, `package.json`, and `wrangler.toml`.

## [v2.1.2] - 2026-12-18

### Added

- **Compact Above-the-Fold Mobile Landing Page (`/`):**
  - On phones (`≤ 640px`), both call cards, a shared `Google Meet · Approved by me` metadata strip, and the top of `Good reasons to book` now fit cleanly above the fold with zero new client JS and zero desktop (`> 640px`) layout changes.
  - Added optional `SITE_CONFIG.copy.leadMobile` in `src/config.ts` so hosts can customize a concise mobile intro (or leave it empty to reuse the desktop `lead`).
  - Uses a wrapping flex row for mobile `.card` items, scoped `body:has(> .home)` header compaction with `≥ 44px` touch targets, complementary `@media not all and (max-width: 640px)` visibility for fractional viewport widths, safe 200% text-zoom wrapping, and mobile `?embed=1` spacing overrides.
  - Added 13 contract & regression tests in `test/ui-home-mobile.test.ts`.

## [v2.1.1] - 2026-12-18

### Added

- **Opt-In GitHub Actions Auto-Deploy (`.github/workflows/deploy.yml`):**
  - Automatically runs `npm ci`, `typecheck`, full Vitest suite, `npx wrangler d1 migrations apply DB --remote`, `npx wrangler deploy`, and post-deploy `/api/health` + CSP `frame-ancestors` smoke checks on every push/merge to `main` (and via manual `workflow_dispatch`), serialized under `concurrency: deploy-production`.
  - Gracefully skips on `push` when `CLOUDFLARE_API_TOKEN` / `CLOUDFLARE_ACCOUNT_ID` repository secrets are not configured (and supports optional `vars.PUBLIC_TURNSTILE_SITE_KEY`).
  - Documented setup instructions in `SETUP.md` (Step 11) and `README.md`.

## [v2.1.0] - 2026-12-18

### Added

- **Mobile-First Step 1 Booking UX (Above-the-Fold Date & Slots):**
  - Adaptive rolling mobile calendar (`src/components/DatePicker.astro`, `src/client/date-picker-state.ts`, `src/client/date-picker.ts`) showing **2 weeks** on standard phones and **1 week** on compact screens (`< 620px` height) with zero-CLS pre-paint sizing, month-boundary markers (`JAN`), and full screen-reader range announcements (`sr-only`).
  - One-tap **Month** modal bottom sheet (`#cal-sheet`) with focus trap, fixed grid height, Escape/backdrop/Done focus return, and mutual sheet exclusion with the time zone picker.
  - Inline mobile time zone chip (`#tz-chip`) in `.day-head` anchored to the displayed slot's DST instant, plus an in-sheet `12h | 24h` **Time format** toggle (`src/components/TzField.astro`).
  - Single-row sticky bottom bar with `.bar-jump` tap-to-return-and-focus on `/book/[type]`, `/invite`, and `/reschedule` (including a sticky `Review` bar with `IntersectionObserver` tucking & `inert` management on `/reschedule`), plus `#page-empty` with **Next available** jump on empty rolling pages.
- **Mobile-First Step 2 Single-Screen Compact Form:**
  - Fits all required fields (`Your name`, `Email`, `What would you like to talk about?`), optional `Language` segmented pills, `+ Guest email` / `+ Website / social` progressive disclosure toggles, and the `Send request` CTA on one mobile screen with zero vertical scrolling.
  - Auto-growing mobile `Topic` textarea (`68px → 152px`) with zero scroll jump while preserving manual desktop vertical resizing and empty desktop placeholder.
  - Cloudflare Turnstile `appearance: 'interaction-only'` so verified human visitors see `0px` widget chrome while challenged sessions still render the interactive challenge.
- **Tests:**
  - Added 66 new unit tests (`test/ui-tz-picker-triggers.test.ts`, `test/ui-rolling-calendar.test.ts`, `test/ui-date-picker-state.test.ts`, `test/ui-details-step-mobile.test.ts`) covering rolling UTC calendar math, extreme timezone week boundaries, DST-spanning slot formatting, sticky-bar clearance, textarea clamping, and optional-field progressive disclosure.

## [v2.0.0] - 2026-12-18

### Added

- **Guest Booking UX & Timezone Polish:**
  - Searchable IANA timezone combobox (`src/client/tz-picker.ts`) with legacy alias canonicalization (`Asia/Saigon` → `Asia/Ho_Chi_Minh`, `Asia/Calcutta` → `Asia/Kolkata`, `Europe/Kiev` → `Europe/Kyiv`, etc.), live clock previews, and mobile bottom-sheet layout.
  - Persistent `12h` / `24h` clock toggle (`localStorage` key `meets.clock`) synced across `/book/[type]`, `/done`, `/reschedule`, `/cancel`, and `/invite`.
  - DST-aware `isSameOffsetAsHost()` hides redundant host-time labels when guest and host share the same offset at the slot instant.
  - URL query prefill (`?date=&tz=&slot=&name=&email=&lang=&topic=&link=`) with automatic PII scrubbing via `history.replaceState`, plus returning-guest `localStorage` autofill (`meets.guest`, never storing `topic`) with a "Not you? Clear" reset link.
  - Inline SVG monogram favicon (`public/favicon.svg`), clickable brand home link, skeleton loading placeholders, topic character counter, and compact Step 2 card.
- **Telegram Host Controls & Diagnostics:**
  - Full 13-command Telegram ops console: `/status`, `/notice`, `/cap` (`1–6`/day inline menu or direct arg), `/pause [reason]` & `/resume` (with guest-facing pause banner), `/off YYYY-MM-DD`, `/hours YYYY-MM-DD HH:MM-HH:MM[,...]` (split windows), `/clear YYYY-MM-DD`, `/troubleshoot [date] [mins]`, `/slots [mins] [days]`, `/link`, `/links`, and `/help`.
  - Slot diagnostics engine (`explainDaySlots()`) reporting exact blocking reasons (`PAUSED`, `DAY_OFF`, `OUTSIDE_HOURS`, `HORIZON`, `MIN_NOTICE`, `DAILY_CAP`, `CALENDAR_BUSY`, `PENDING_HOLD`, `CALENDAR_BUFFER`, `PENDING_BUFFER`, `FREE`) in deterministic priority order.
- **Direct Self-Service Reschedule & Calendar Manage Links:**
  - Dedicated `/reschedule` page and `GET`/`POST /api/reschedule` + `GET /api/reschedule/slots` endpoints supporting both pending and confirmed bookings (up to 2 reschedules per booking).
  - Confirmed reschedules update Google Calendar in-place via `PATCH ?sendUpdates=all` (preserving the existing Google Meet link), with atomic D1 checks and rollback compensation on race/failure.
  - Deterministic HMAC-SHA256 manage tokens (`MANAGE_TOKEN_SECRET`) allow embedding Reschedule & Cancel links directly in Google Calendar event descriptions without storing raw tokens in D1, while remaining backward-compatible with pre-v2 random cancel tokens.
- **Pre-Call Briefs, Extra Guests, Tentative `.ics` & 90-Day Retention:**
  - 15-minute cron sends a plain-text Telegram pre-call brief 20–35 minutes before confirmed calls (with Join Google Meet + Open Google Calendar buttons), claimed atomically via `host_reminded_at` and reset on reschedule.
  - Optional `+ Add guest email` inputs (up to 2 extra guests) on the booking form, validated on client and server, shown in Telegram cards, and added as Google Calendar event attendees.
  - Client-side RFC 5545 tentative `.ics` hold download (`src/client/ics.ts`) and one-click **Copy details** on `/done`.
  - Automatic 90-day retention cleanup in the 15-minute cron pruning old terminal/completed bookings, unreferenced expired/revoked/used invite links, and `dev_outbox` rows (capped at 50 rows per table per run).
- **Single-Use / VIP Invite Links & Compact Iframe Embed:**
  - `/link <15|30|45|60> [vip]` and `/links` (with inline **Revoke**) mint and manage single-use 14-day `/invite?code=...` links supporting `15`- and `45`-minute invite-only call durations.
  - Atomic `db.batch` invite consumption (`insertIfFreeWithInvite`) prevents double-use under concurrency without burning links on slot/Google errors.
  - VIP links auto-approve immediately and bypass minimum booking notice, with automatic fallback to manual review if Google Calendar is temporarily unavailable.
  - `?embed=1` compact iframe mode on `/`, `/book/[type]`, and `/done`, protected by explicit non-wildcard `Content-Security-Policy: frame-ancestors` in both Worker responses (`src/config.ts:embedAllowedOrigins`) and `public/_headers`, with `frame-ancestors 'none'` enforced on `/cancel`, `/reschedule`, and `/invite`.

### Migrations

- `migrations/0003_host_controls.sql` — adds `date_overrides` table for `/off` and `/hours`.
- `migrations/0004_reschedule.sql` — adds `reschedule_count` and `rescheduled_at` columns to `bookings`.
- `migrations/0005_brief_and_guests.sql` — adds `host_reminded_at`, `extra_guests_json`, and cron indexes to `bookings`.
- `migrations/0006_invite_links.sql` — adds `invite_links` table and `bookings.invite_link_id` foreign key.

## [v1.0.0] - 2026-12-18

### Added

- Initial open-source release extracted from `meets.maingocanh.com`.
- Centralized configuration in `src/config.ts` for host identity, time zone, call types, call languages, availability schedule, caps, landing page copy, and Turnstile site key.
- Single Cloudflare Worker serving the static Astro frontend, JSON `/api/*` routes, D1 storage (`bookings`, `settings`, `dev_outbox`), and a 15-minute expiry/retry cron trigger.
- Google Calendar free/busy multi-calendar aggregation, automatic Google Meet event creation on approval, and event deletion on cancellation.
- Telegram bot approval workflow (`Approve`, `Decline`, reply-to-decline with a personal note, and `/notice` minimum-notice switcher).
- Resend transactional guest emails (`received`, `declined`, `expired`) with plain-text + HTML templates and private SHA-256 cancel links.
- Two-pass DST-safe host time zone conversion (`hostTimeToMs`) and dynamic host GMT offset labels.
- Zero-secret local development mode (`DEV_MODE=1`) with local fakes writing to `dev_outbox`.
- Comprehensive self-hosting guide (`SETUP.md`) covering both standard Gmail and custom-domain Google Calendar organizer setups (without Google Workspace).
- Full Vitest suite running inside Cloudflare `workerd` + D1.
