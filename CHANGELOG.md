# Changelog

All notable changes to this project will be documented in this file.

The format is based on [Keep a Changelog](https://keepachangelog.com/en/1.1.0/),
and this project adheres to [Semantic Versioning](https://semver.org/spec/v2.0.0.html).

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
