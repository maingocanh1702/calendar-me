/**
 * Central site, host, and booking configuration.
 *
 * Edit this file (plus `[vars]` in `wrangler.toml` for Cloudflare Worker runtime values, and
 * `public/_headers` if you embed the booking page on your own domain) to personalize your booking
 * site. Both the Astro frontend and the Cloudflare Worker import their rules and branding from here.
 */

export interface CallTypeConfig {
  /** Duration in minutes (used in `/book/<minutes>` URLs and stored in `bookings.type`). */
  minutes: number;
  /** Display name shown on the landing page, booking flow, emails, and calendar invite. */
  name: string;
  /** Short description shown on the landing card and desktop booking sidebar. */
  blurb: string;
  /** Visual badge style on the landing page. */
  badge: 'badge-rice' | 'badge-firefly';
}

export interface LanguageOption {
  /** Short code stored in `bookings.language` (e.g. `'en'`, `'es'`, `'vi'`). */
  code: string;
  /** English display name shown in Google Calendar descriptions and Telegram alerts. */
  name: string;
  /** Optional native label shown in parentheses on the booking form (e.g. `'Español'`). */
  nativeLabel?: string;
}

export const SITE_CONFIG = {
  host: {
    /** Full name shown in the header, booking sidebar, and cancellation page. */
    name: 'Alex Rivera',
    /** Short/first name used in email signatures, page titles, and calendar event titles. */
    shortName: 'Alex',
    /** 1–2 letter monogram displayed inside the header badge and browser favicon. */
    monogram: 'AR',
    /** Public contact email shown on the landing page, privacy page, and fallback notices. */
    contactEmail: 'hi@example.com',
    /** Your main personal website URL (linked from the header, /done, and /cancel). */
    siteUrl: 'https://example.com',
    /** Short label for the link back to your main website. */
    siteLabel: 'example.com',
    /**
     * Your IANA time zone (e.g. `'UTC'`, `'America/New_York'`, `'Europe/London'`, `'Asia/Ho_Chi_Minh'`).
     * Daylight Saving Time transitions are handled automatically.
     */
    timeZone: 'UTC',
    /** Short place or zone label shown next to host times (e.g. `'UTC'`, `'New York'`, `'London'`, `'Vietnam'`). */
    timeZoneLabel: 'UTC',
  },

  /**
   * Public Cloudflare Turnstile site key.
   * Defaults to Cloudflare's always-pass test key for local development.
   * Replace with your real site key before going live, or set `PUBLIC_TURNSTILE_SITE_KEY` at build time.
   */
  turnstileSiteKey: '1x00000000000000000000AA',

  /**
   * External origins allowed to embed `/` and `/book/*` inside an iframe (`?embed=1`).
   * Keep `public/_headers` in sync with these origins for Cloudflare Workers Static Assets.
   * Token-bearing pages (`/cancel`, `/reschedule`, `/invite`) always enforce `frame-ancestors 'none'`.
   */
  embedAllowedOrigins: ['https://example.com'] as readonly string[],

  /**
   * Call languages guests can pick on the booking form.
   * - 1 language: the language picker is hidden and that code is submitted automatically.
   * - 2+ languages: pill buttons appear on the form and the chosen language is included in Telegram + Calendar.
   *
   * Example for bilingual hosts:
   *   { code: 'en', name: 'English' },
   *   { code: 'vi', name: 'Vietnamese', nativeLabel: 'Tiếng Việt' },
   */
  languages: [
    { code: 'en', name: 'English' },
  ] as const satisfies readonly LanguageOption[],

  /** Public call types offered on `/` and `/book/[type]`. */
  callTypes: [
    {
      minutes: 30,
      name: 'Quick chat',
      blurb: 'A short hello: get to know each other, swap a story or two, and see what we have in common.',
      badge: 'badge-rice',
    },
    {
      minutes: 60,
      name: 'Deep dive',
      blurb: 'Room to dig into a project, a career or life experience, or ideas we are both exploring.',
      badge: 'badge-firefly',
    },
  ] as const satisfies readonly CallTypeConfig[],

  /** Call durations supported for private single-use/VIP links created via Telegram `/link`. */
  inviteCallTypes: [
    { minutes: 15, name: 'Quick intro' },
    { minutes: 30, name: 'Quick chat' },
    { minutes: 45, name: 'Focused chat' },
    { minutes: 60, name: 'Deep dive' },
  ] as const,

  /** Default label shown on `/invite` and calendar events for `/link <duration> vip` links. */
  vipInviteLabel: 'VIP chat',

  /** Availability window, buffers, and anti-abuse caps. */
  schedule: {
    /** Open days as ISO weekdays (`1` = Monday … `7` = Sunday). */
    openIsoWeekdays: [1, 2, 3, 4, 5, 6, 7] as readonly number[],
    /** Opening time in host time, minutes after midnight (`9 * 60` = 09:00). */
    openStartMin: 9 * 60,
    /** Closing time in host time, minutes after midnight (`17 * 60` = 17:00). Slots must end by this time. */
    openEndMin: 17 * 60,
    /** Interval between slot start times, in minutes. */
    startStepMin: 30,
    /** Minimum booking notice choices toggleable from Telegram via `/notice`, in hours. */
    noticeHoursChoices: [1, 6, 12, 24] as const,
    /** Default minimum notice when none is saved in D1, in hours. */
    defaultNoticeHours: 24 as 1 | 6 | 12 | 24,
    /** How many days ahead guests can book. */
    horizonDays: 30,
    /** Buffer kept free before and after every busy calendar block and pending request, in minutes. */
    bufferMin: 15,
    /** Default maximum confirmed + pending calls per host day when no `/cap` setting is stored. */
    dailyCapCalls: 3,
    /** Daily cap choices selectable from Telegram via `/cap`. */
    dailyCapChoices: [1, 2, 3, 4, 5, 6] as const,
    /** Maximum length of the optional guest-facing `/pause <reason>` message. */
    pauseMessageMax: 200,
    /** Maximum hours a pending request stays held before expiring. */
    pendingTtlHours: 24,
    /** Maximum hours before slot start when a pending request expires (capped at half the active notice). */
    pendingExpireBeforeStartHours: 12,
    /** Maximum simultaneous active requests (pending, or confirmed in the future) per guest email. */
    perEmailActiveCap: 2,
    /** Maximum number of times a guest may reschedule one booking via `/reschedule`. */
    maxReschedules: 2,
    /** Maximum length of the optional guest note sent when rescheduling. */
    rescheduleNoteMax: 500,
    /** Maximum number of optional co-attendee emails a guest can add on the booking form. */
    maxExtraGuests: 2,
    /** Lookahead window for the 15-minute cron to send one host pre-call Telegram brief, in minutes. */
    preCallBriefWindowMin: 35,
    /** Window before pending expiry when the cron sends one expiring-soon Telegram nudge, in hours. */
    expiryRemindWindowHours: 3,
    /** Minimum age of a pending booking before it qualifies for an expiring-soon nudge, in hours. */
    expiryRemindMinAgeHours: 1,
    /** Default local host hour (0..23) to send the optional Morning Agenda Telegram digest. */
    defaultDigestHour: 8,
    /** Default Quiet Hours start in host time, minutes after midnight (23:00 = 1380; opt-in via `/quiet`). */
    defaultQuietStartMin: 23 * 60,
    /** Default Quiet Hours end in host time, minutes after midnight (07:30 = 450; opt-in via `/quiet`). */
    defaultQuietEndMin: 7 * 60 + 30,
    /** Days after end/decision before the cron automatically purges old rows from D1. */
    retentionDays: 90,
    /** Default lifetime of newly created single-use Telegram `/link` invites, in days. */
    inviteDefaultTtlDays: 14,
  },

  /** Page copy shown on `/` and `/book/[type]`. Customize to fit your use case. */
  copy: {
    eyebrow: 'Book a call',
    headline: 'Let’s find a time to talk',
    lead: 'Pick a call length below, choose a time that works for you, and share a short note on what you’d like to chat about. I review every request myself and reply within 24 hours.',
    /** Optional shorter lead shown on phones (≤ 640px) so both call cards fit above the fold. Leave empty to reuse `lead`. */
    leadMobile: 'Pick a call below and share a short note — not work consulting. I review every request myself and reply within 24 hours.',
    goodReasonsTitle: 'Good reasons to book',
    goodReasons: [
      'Swapping stories about building products or startups',
      'Career and life experiences, the messy parts included',
      'Sharing ideas on tools, engineering, or creative work',
      'Getting to know someone with shared interests',
    ],
    notForTitle: 'Not what these calls are for',
    notFor: [
      'Paid consulting or formal advice on your project',
      'Reviewing your product, code, or pitch deck',
      'Cold sales pitches or recruiting',
    ],
    howItWorksTitle: 'How it works',
    howItWorks: [
      'Pick a time and tell me a bit about yourself.',
      'I review your request, usually the same day.',
      'You get a calendar invite with a Google Meet link.',
    ],
    topicHint: 'Who you are and what you’d like to talk about.',
    asideNote: 'Just a conversation, not work consulting',
  },
} as const;
