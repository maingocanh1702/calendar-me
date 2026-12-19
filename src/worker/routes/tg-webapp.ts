// Owner-only Telegram Mini App API routes (DD-53):
// - GET    /api/tg/day?date=YYYY-MM-DD  (Outlook-style day timeline + 7-day rolling week strip)
// - POST   /api/tg/busy                 (create one-off or recurring host busy block, idempotent)
// - DELETE /api/tg/busy/:publicId       (atomically remove a bot-managed busy block or series)
// Every endpoint requires Telegram WebApp HMAC-SHA256 `initData` bound strictly to `TELEGRAM_CHAT_ID`
// (except localhost DEV_MODE preview). Zero secrets or raw tokens ever leave the Worker.
import {
  DEFAULT_OPEN_WINDOWS,
  findCallType,
  HORIZON_MS,
  HOST_TIME_ZONE,
  HOST_TIME_ZONE_LABEL,
  languageName,
  OPEN_ISO_WEEKDAYS,
  START_STEP_MIN,
  type DateOverride,
  type TimeWindow,
} from '../../data/meet';
import {
  addCalendarDays,
  buildBusyRecurrence,
  BUSY_DEFAULT_TITLE,
  cleanBusyTitle,
  clipAndMergeDayBusy,
  expandBusyOccurrences,
  formatBusySummaryLine,
  isoWeekdayOf,
  overlappingIntervals,
  subtractIntervals,
  type BusyInterval,
  type BusyRecurrencePreset,
} from '../lib/busy-rules';
import {
  cleanDeclineNote,
  executeApproveClaimed,
  executeDeclineClaimed,
} from '../lib/booking-decisions';
import {
  activateBusyBlock,
  activeBookingDetailsBetween,
  activeRowsBetween,
  activeWeekBookingSummaries,
  bookingByPublicId,
  busyBlockByDedupKey,
  busyBlockByPublicId,
  claimBusyBlockCompensation,
  claimBusyBlockRemove,
  claimDecision,
  clearBusyBlockCancelLease,
  clearBusyBlockRemoveLease,
  guestPastBookingSummary,
  listAllActiveBusyBlocks,
  markBusyBlockCancelled,
  markBusyBlockRemoved,
  reclaimCreatingBusyBlock,
  releaseBusyBlockCreatingLease,
  releaseBusyBlockRemove,
  releaseDecision,
  reopenBusyBlockForLateCleanup,
  reserveBusyBlock,
  type BusyBlockRow,
} from '../lib/db';
import { isDev, json, type Env } from '../lib/env';
import { busyEventIdFor, GoogleError, googleFor, parseExtraGuests, type CalendarBusyEvent } from '../lib/google';
import { refreshPinnedStatusBar } from '../lib/pinned-status';
import { errorName, randomId, readBodyText, sameOrigin } from '../lib/security';
import { getDateOverrides, getHostSettings } from '../lib/settings';
import { telegramFor } from '../lib/telegram';
import { authenticateTgWebApp } from '../lib/tg-webapp-auth';
import { DAY_MS, formatInZone, hostTimeToMs, isRealDate, MINUTE_MS } from '../lib/time';
import { hostDate, hostDayBounds } from './slots';

const BROWSE_PAST_DAYS = 7;
const BROWSE_FUTURE_DAYS = Math.round(HORIZON_MS / DAY_MS);
const FREEBUSY_TIMEOUT_MS = 4_000;
const EVENTS_TIMEOUT_MS = 3_000;
const MAX_BODY_BYTES = 8_192;
const IDEMPOTENCY_KEY_RE = /^[A-Za-z0-9_-]{8,64}$/;
const PUBLIC_ID_RE = /^[A-Za-z0-9_-]{4,64}$/;
const WEEKDAY_SHORT = ['Mon', 'Tue', 'Wed', 'Thu', 'Fri', 'Sat', 'Sun'] as const;
const VALID_REPEAT_PRESETS = new Set<BusyRecurrencePreset>(['once', 'd3', 'd5', 'd7', 'wd4', 'wd0', 'wk4', 'wk0']);

export interface TgTimelineBusyItem {
  id: string;
  source: 'bot' | 'gcal';
  publicId: string | null;
  title: string;
  startUtc: number;
  endUtc: number;
  startMin: number;
  endMin: number;
  isAllDay: boolean;
  isRecurring: boolean;
  recurrenceLabel: string | null;
  isUnnamed: boolean;
  htmlLink: string | null;
}

export interface TgTimelineFreeGap {
  startMin: number;
  endMin: number;
  startUtc: number;
  endUtc: number;
}

export interface TgTimelineBookingItem {
  publicId: string;
  status: 'confirmed' | 'pending';
  type: number;
  callName: string;
  startUtc: number;
  endUtc: number;
  startMin: number;
  endMin: number;
  guestName: string;
  guestEmail: string;
  guestTz: string;
  language: string;
  languageLabel: string;
  topic: string;
  link: string | null;
  meetUrl: string | null;
  expiresAt: number;
  rescheduleCount: number;
  extraGuests: string[];
  pastConfirmedCount: number;
  lastConfirmedStartUtc: number | null;
}

export interface TgWeekDaySummary {
  date: string;
  weekdayShort: string;
  dayNum: number;
  isToday: boolean;
  inRange: boolean;
  isOff: boolean;
  hasBusy: boolean;
  hasConfirmed: boolean;
  hasPending: boolean;
}

/** DST-safe conversion of a UTC ms timestamp clipped onto host `date` into integer minutes-of-day (0..1440). */
function utcToHostMinuteOnDate(date: string, ms: number, mode: 'floor' | 'ceil'): number {
  const bounds = hostDayBounds(date);
  if (ms <= bounds.start) return 0;
  if (ms >= bounds.end) return 24 * 60;
  const rounded = (mode === 'ceil' ? Math.ceil(ms / MINUTE_MS) : Math.floor(ms / MINUTE_MS)) * MINUTE_MS;
  if (rounded <= bounds.start) return 0;
  if (rounded >= bounds.end) return 24 * 60;
  const hhmm = formatInZone(rounded, HOST_TIME_ZONE).slice(11);
  return Number(hhmm.slice(0, 2)) * 60 + Number(hhmm.slice(3, 5));
}

function effectiveOpenWindows(date: string, override: DateOverride | undefined): readonly TimeWindow[] {
  if (override) {
    return override.mode === 'off' ? [] : override.windows;
  }
  const isoDay = isoWeekdayOf(date);
  return (OPEN_ISO_WEEKDAYS as readonly number[]).includes(isoDay) ? DEFAULT_OPEN_WINDOWS : [];
}

function serializeBusyBlock(block: BusyBlockRow) {
  const localStart = formatInZone(block.start_utc, HOST_TIME_ZONE);
  const blockDate = localStart.slice(0, 10);
  return {
    publicId: block.public_id,
    date: blockDate,
    title: block.title,
    startUtc: block.start_utc,
    endUtc: block.end_utc,
    startMin: utcToHostMinuteOnDate(blockDate, block.start_utc, 'floor'),
    endMin: utcToHostMinuteOnDate(blockDate, block.end_utc, 'ceil'),
    isRecurring: Boolean(block.recurrence_rule),
    recurrenceRule: block.recurrence_rule,
    recurrenceLabel: block.recurrence_label,
    recurrenceEndUtc: block.recurrence_end_utc,
  };
}

function safeRefreshPinned(env: Env, request: Request, nowMs: number, ctx?: ExecutionContext): void {
  const tg = telegramFor(env, request);
  const work = refreshPinnedStatusBar(env, tg, nowMs).catch(() => false);
  if (ctx) ctx.waitUntil(work);
}

/** Computes non-blocking overlap bookings for a newly saved busy block across the next 30 days. */
async function findOverlappingBookingsForBusy(
  db: D1Database,
  block: BusyBlockRow,
  nowMs: number,
): Promise<Array<{ publicId: string; status: string; guestName: string; startUtc: number; endUtc: number }>> {
  try {
    const horizonEndMs = Math.max(block.end_utc, nowMs + HORIZON_MS + DAY_MS);
    const occurrences = expandBusyOccurrences(block, nowMs, horizonEndMs);
    if (occurrences.length === 0) return [];
    const minStart = occurrences[0].start;
    const maxEnd = occurrences[occurrences.length - 1].end;
    const rows = await activeRowsBetween(db, minStart, maxEnd);
    const out: Array<{ publicId: string; status: string; guestName: string; startUtc: number; endUtc: number }> = [];
    for (const r of rows) {
      if (occurrences.some((o) => o.start < r.end_utc && o.end > r.start_utc)) {
        out.push({
          publicId: r.public_id,
          status: r.status,
          guestName: r.guest_name,
          startUtc: r.start_utc,
          endUtc: r.end_utc,
        });
      }
      if (out.length >= 10) break;
    }
    return out;
  } catch (error) {
    console.error(`tg-webapp busy overlap check failed (${errorName(error)})`);
    return [];
  }
}

/**
 * Best-effort fetches 7-day `freeBusy` (for both the week-strip density dots and the selected day) plus
 * selected-day named events from Google Calendar in parallel with fail-open timeouts (DD-53).
 */
async function loadWeekAndDayCalendar(
  env: Env,
  request: Request,
  weekStartMs: number,
  weekEndMs: number,
  dayStartMs: number,
  dayEndMs: number,
): Promise<{
  weekBusyRaw: BusyInterval[];
  dayEvents: CalendarBusyEvent[];
  calendarUnavailable: boolean;
}> {
  const google = googleFor(env, request);
  let fbTimer: ReturnType<typeof setTimeout> | undefined;
  let evTimer: ReturnType<typeof setTimeout> | undefined;
  try {
    const fbP = google.getBusy(env, weekStartMs, weekEndMs);
    fbP.catch(() => {});
    const fbTimeoutP = new Promise<never>((_, reject) => {
      fbTimer = setTimeout(() => reject(new GoogleError('freeBusy timed out')), FREEBUSY_TIMEOUT_MS);
    });
    const evP = google.listDayBusyEvents(env, dayStartMs, dayEndMs).catch(() => []);
    const evTimeoutP = new Promise<CalendarBusyEvent[]>((resolve) => {
      evTimer = setTimeout(() => resolve([]), EVENTS_TIMEOUT_MS);
    });
    const [weekBusyRaw, dayEvents] = await Promise.all([
      Promise.race([fbP, fbTimeoutP]),
      Promise.race([evP, evTimeoutP]),
    ]);
    return { weekBusyRaw, dayEvents, calendarUnavailable: false };
  } catch (error) {
    console.error(`tg-webapp day: freeBusy failed (${errorName(error)})`);
    return { weekBusyRaw: [], dayEvents: [], calendarUnavailable: true };
  } finally {
    if (fbTimer !== undefined) clearTimeout(fbTimer);
    if (evTimer !== undefined) clearTimeout(evTimer);
  }
}

/** `GET /api/tg/day?date=YYYY-MM-DD`: returns the Outlook-style Day Timeline + 7-day rolling week strip. */
export async function handleTgDayGet(request: Request, env: Env): Promise<Response> {
  const nowMs = Date.now();
  const auth = await authenticateTgWebApp(request, env, nowMs);
  if (!auth.ok) return json({ error: auth.error, message: auth.message }, auth.status);

  const today = hostDate(nowMs);
  const minDate = addCalendarDays(today, -BROWSE_PAST_DAYS);
  const maxDate = addCalendarDays(today, BROWSE_FUTURE_DAYS);

  const url = new URL(request.url);
  const rawDate = url.searchParams.get('date')?.trim() ?? '';
  const date = rawDate || today;
  if (!isRealDate(date) || date < minDate || date > maxDate) {
    return json(
      {
        error: 'invalid_date',
        message: `Date must be a valid YYYY-MM-DD between ${minDate} and ${maxDate}.`,
      },
      400,
    );
  }

  const weekStart = addCalendarDays(date, -(isoWeekdayOf(date) - 1));
  const weekEnd = addCalendarDays(weekStart, 6);
  const dayBounds = hostDayBounds(date);
  const weekStartMs = hostDayBounds(weekStart).start;
  const weekEndMs = hostDayBounds(weekEnd).end;

  const [cal, dayBookingRows, weekBookingRows, activeBusyBlocks, weekOverrides, hostSettings] = await Promise.all([
    loadWeekAndDayCalendar(env, request, weekStartMs, weekEndMs, dayBounds.start, dayBounds.end),
    activeBookingDetailsBetween(env.DB, dayBounds.start, dayBounds.end, nowMs),
    activeWeekBookingSummaries(env.DB, weekStartMs, weekEndMs, nowMs),
    listAllActiveBusyBlocks(env.DB, weekStartMs),
    getDateOverrides(env.DB, weekStart, weekEnd),
    getHostSettings(env.DB, nowMs),
  ]);

  // 1. Enrich selected-day bookings with returning-guest history
  const histories = await Promise.all(
    dayBookingRows.map((b) => guestPastBookingSummary(env.DB, b.guest_email, b.public_id, nowMs)),
  );
  const bookings: TgTimelineBookingItem[] = dayBookingRows.map((b, idx) => {
    const call = findCallType(b.type);
    const startMin = utcToHostMinuteOnDate(date, b.start_utc, 'floor');
    const endMin = Math.max(startMin + 1, utcToHostMinuteOnDate(date, b.end_utc, 'ceil'));
    return {
      publicId: b.public_id,
      status: b.status as 'confirmed' | 'pending',
      type: b.type,
      callName: call?.name ?? `${b.type} min`,
      startUtc: b.start_utc,
      endUtc: b.end_utc,
      startMin,
      endMin,
      guestName: b.guest_name,
      guestEmail: b.guest_email,
      guestTz: b.guest_tz,
      language: b.language,
      languageLabel: languageName(b.language),
      topic: b.topic,
      link: b.link,
      meetUrl: b.meet_url,
      expiresAt: b.expires_at,
      rescheduleCount: b.reschedule_count,
      extraGuests: parseExtraGuests(b.extra_guests_json),
      pastConfirmedCount: histories[idx]?.pastConfirmedCount ?? 0,
      lastConfirmedStartUtc: histories[idx]?.lastConfirmedStartUtc ?? null,
    };
  });

  // 2. Expand active bot busy blocks across the selected day AND across the 7-day week
  const botBusyItems: TgTimelineBusyItem[] = [];
  const botEventIds = new Set<string>();
  const weekBotOccurrences: BusyInterval[] = [];
  for (const block of activeBusyBlocks) {
    if (block.gcal_event_id) botEventIds.add(block.gcal_event_id);
    const weekOccs = expandBusyOccurrences(block, weekStartMs, weekEndMs);
    for (const occ of weekOccs) {
      weekBotOccurrences.push(occ);
      if (occ.start < dayBounds.end && occ.end > dayBounds.start) {
        const clippedStart = Math.max(dayBounds.start, occ.start);
        const clippedEnd = Math.min(dayBounds.end, occ.end);
        const startMin = utcToHostMinuteOnDate(date, clippedStart, 'floor');
        const endMin = utcToHostMinuteOnDate(date, clippedEnd, 'ceil');
        if (endMin > startMin) {
          botBusyItems.push({
            id: `bot:${block.public_id}:${occ.start}`,
            source: 'bot',
            publicId: block.public_id,
            title: block.title,
            startUtc: clippedStart,
            endUtc: clippedEnd,
            startMin,
            endMin,
            isAllDay: startMin <= 0 && endMin >= 24 * 60,
            isRecurring: Boolean(block.recurrence_rule),
            recurrenceLabel: block.recurrence_label,
            isUnnamed: false,
            htmlLink: null,
          });
        }
      }
    }
  }

  // 3. Merge external Google Calendar events (deduplicating against D1 confirmed bookings & bot busy blocks)
  const dayMergedBusy = cal.calendarUnavailable ? [] : clipAndMergeDayBusy(date, cal.weekBusyRaw);
  const confirmedRows = dayBookingRows.filter((b) => b.status === 'confirmed');
  const confirmedEventIds = new Set(confirmedRows.map((b) => b.gcal_event_id).filter((id): id is string => Boolean(id)));

  const gcalBusyItems: TgTimelineBusyItem[] = [];
  const seenNamed = new Set<string>();

  if (!cal.calendarUnavailable) {
    for (const ev of cal.dayEvents) {
      if (!Number.isFinite(ev.start) || !Number.isFinite(ev.end) || ev.end <= ev.start) continue;
      if (ev.eventId && (confirmedEventIds.has(ev.eventId) || botEventIds.has(ev.eventId))) continue;
      if (ev.recurringEventId && botEventIds.has(ev.recurringEventId)) continue;

      const clippedStart = Math.max(dayBounds.start, ev.start);
      const clippedEnd = Math.min(dayBounds.end, ev.end);
      if (clippedEnd <= clippedStart) continue;

      const summaryLower = ev.summary.toLowerCase();
      // Fallback dedup when eventId is absent (e.g. DEV_MODE fake or mirrored calendar copy)
      const matchesConfirmedFallback = confirmedRows.some(
        (b) =>
          Math.max(dayBounds.start, b.start_utc) === clippedStart &&
          Math.min(dayBounds.end, b.end_utc) === clippedEnd &&
          summaryLower.includes(b.guest_name.trim().toLowerCase()),
      );
      if (matchesConfirmedFallback) continue;

      const matchesBotFallback = botBusyItems.some(
        (b) => b.startUtc === clippedStart && b.endUtc === clippedEnd && b.title.toLowerCase() === summaryLower,
      );
      if (matchesBotFallback) continue;

      // Intersect with authoritative freeBusy intervals so events.list never invents busy time
      for (const m of overlappingIntervals(clippedStart, clippedEnd, dayMergedBusy)) {
        const start = Math.max(clippedStart, m.start);
        const end = Math.min(clippedEnd, m.end);
        if (end <= start) continue;
        const dedupSig = `${start}:${end}:${summaryLower}`;
        if (seenNamed.has(dedupSig)) continue;
        seenNamed.add(dedupSig);
        const startMin = utcToHostMinuteOnDate(date, start, 'floor');
        const endMin = utcToHostMinuteOnDate(date, end, 'ceil');
        if (endMin <= startMin) continue;
        gcalBusyItems.push({
          id: `gcal:${ev.eventId ?? dedupSig}:${start}`,
          source: 'gcal',
          publicId: null,
          title: ev.summary,
          startUtc: start,
          endUtc: end,
          startMin,
          endMin,
          isAllDay: startMin <= 0 && endMin >= 24 * 60,
          isRecurring: Boolean(ev.recurringEventId),
          recurrenceLabel: null,
          isUnnamed: false,
          htmlLink: ev.htmlLink ?? null,
        });
      }
    }

    // Remaining freeBusy spans not covered by confirmed calls, bot busy blocks, or named Google events -> read-only "Busy"
    const alreadyCovered = clipAndMergeDayBusy(date, [
      ...confirmedRows.map((b) => ({ start: b.start_utc, end: b.end_utc })),
      ...botBusyItems.map((b) => ({ start: b.startUtc, end: b.endUtc })),
      ...gcalBusyItems.map((b) => ({ start: b.startUtc, end: b.endUtc })),
    ]);
    const uncovered = subtractIntervals(dayMergedBusy, alreadyCovered);
    for (const u of uncovered) {
      const startMin = utcToHostMinuteOnDate(date, u.start, 'floor');
      const endMin = utcToHostMinuteOnDate(date, u.end, 'ceil');
      if (endMin <= startMin) continue;
      gcalBusyItems.push({
        id: `gcal-fb:${u.start}:${u.end}`,
        source: 'gcal',
        publicId: null,
        title: BUSY_DEFAULT_TITLE,
        startUtc: u.start,
        endUtc: u.end,
        startMin,
        endMin,
        isAllDay: startMin <= 0 && endMin >= 24 * 60,
        isRecurring: false,
        recurrenceLabel: null,
        isUnnamed: true,
        htmlLink: null,
      });
    }
  }

  const busyBlocks: TgTimelineBusyItem[] = [...botBusyItems, ...gcalBusyItems].sort(
    (a, b) => a.startUtc - b.startUtc || a.endUtc - b.endUtc || (a.source === 'bot' ? -1 : 1),
  );

  // 4. Compute future blockable free gaps inside the day's effective open windows
  // Omit free-gap pills when Google Calendar is unavailable so we never overstate availability.
  const dateOverride = weekOverrides[date] ?? null;
  const openWindows = effectiveOpenWindows(date, dateOverride ?? undefined);
  const freeGaps: TgTimelineFreeGap[] = [];
  if (!cal.calendarUnavailable) {
    const occupiedForGaps = clipAndMergeDayBusy(date, [
      ...dayMergedBusy,
      ...botBusyItems.map((b) => ({ start: b.startUtc, end: b.endUtc })),
      ...bookings.map((b) => ({ start: b.startUtc, end: b.endUtc })),
    ]);
    for (const w of openWindows) {
      const winStartMs = hostTimeToMs(date, w.startMin);
      const winEndMs = hostTimeToMs(date, w.endMin);
      const freePieces = subtractIntervals([{ start: winStartMs, end: winEndMs }], occupiedForGaps);
      for (const g of freePieces) {
        if (g.end <= nowMs) continue;
        let startMin = utcToHostMinuteOnDate(date, g.start, 'ceil');
        if (hostTimeToMs(date, startMin) <= nowMs) {
          let nextTick = Math.ceil(startMin / START_STEP_MIN) * START_STEP_MIN;
          while (nextTick < w.endMin && hostTimeToMs(date, nextTick) <= nowMs) {
            nextTick += START_STEP_MIN;
          }
          startMin = nextTick;
        }
        const endMin = utcToHostMinuteOnDate(date, g.end, 'floor');
        if (endMin - startMin < START_STEP_MIN) continue;
        const startUtc = hostTimeToMs(date, startMin);
        const endUtc = hostTimeToMs(date, endMin);
        if (endUtc <= nowMs || endUtc <= startUtc) continue;
        freeGaps.push({ startMin, endMin, startUtc, endUtc });
      }
    }
  }

  // 5. Build 7-day rolling week strip with density dots
  const weekDays: TgWeekDaySummary[] = [];
  for (let i = 0; i < 7; i++) {
    const d = addCalendarDays(weekStart, i);
    const b = hostDayBounds(d);
    const dayConfirmed = weekBookingRows.filter(
      (r) => r.status === 'confirmed' && r.start_utc < b.end && r.end_utc > b.start,
    );
    const hasConfirmed = dayConfirmed.length > 0;
    const hasPending = weekBookingRows.some(
      (r) => r.status === 'pending' && r.start_utc < b.end && r.end_utc > b.start,
    );
    const hasBotBusy = weekBotOccurrences.some((o) => o.start < b.end && o.end > b.start);
    let hasExternalBusy = false;
    if (!cal.calendarUnavailable && !hasBotBusy) {
      const mergedDay = clipAndMergeDayBusy(d, cal.weekBusyRaw);
      if (mergedDay.length > 0) {
        const confirmedClipped = clipAndMergeDayBusy(
          d,
          dayConfirmed.map((r) => ({ start: r.start_utc, end: r.end_utc })),
        );
        hasExternalBusy = subtractIntervals(mergedDay, confirmedClipped).length > 0;
      }
    }
    weekDays.push({
      date: d,
      weekdayShort: WEEKDAY_SHORT[i],
      dayNum: Number(d.slice(8, 10)),
      isToday: d === today,
      inRange: d >= minDate && d <= maxDate,
      isOff: weekOverrides[d]?.mode === 'off',
      hasBusy: hasBotBusy || hasExternalBusy,
      hasConfirmed,
      hasPending,
    });
  }

  return json({
    ok: true,
    date,
    today,
    minDate,
    maxDate,
    nowUtc: nowMs,
    hostTimeZone: HOST_TIME_ZONE,
    hostTimeZoneLabel: HOST_TIME_ZONE_LABEL,
    hostSettings: {
      paused: hostSettings.paused,
      noticeHours: hostSettings.noticeHours,
      dailyCap: hostSettings.dailyCap,
    },
    openWindows: openWindows.map((w) => ({ startMin: w.startMin, endMin: w.endMin })),
    dateOverride,
    calendarUnavailable: cal.calendarUnavailable,
    busyBlocks,
    freeGaps,
    bookings,
    weekStart,
    weekEnd,
    canPrevWeek: addCalendarDays(weekStart, -1) >= minDate,
    canNextWeek: addCalendarDays(weekEnd, 1) <= maxDate,
    weekDays,
  });
}

/** `POST /api/tg/busy`: creates a one-off or recurring host busy block on Google Calendar + D1. */
export async function handleTgBusyCreate(
  request: Request,
  env: Env,
  ctx?: ExecutionContext,
): Promise<Response> {
  const nowMs = Date.now();
  const auth = await authenticateTgWebApp(request, env, nowMs);
  if (!auth.ok) return json({ error: auth.error, message: auth.message }, auth.status);

  const dev = isDev(env, request);
  if (!sameOrigin(request, dev)) {
    return json({ error: 'forbidden', message: 'Invalid request origin.' }, 403);
  }

  const rawBody = await readBodyText(request, MAX_BODY_BYTES);
  if (rawBody === null) {
    return json({ error: 'payload_too_large', message: 'Request body is too large.' }, 413);
  }

  let body: Record<string, unknown>;
  try {
    const parsed = JSON.parse(rawBody);
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
      return json({ error: 'invalid_json', message: 'Request body must be a JSON object.' }, 400);
    }
    body = parsed as Record<string, unknown>;
  } catch {
    return json({ error: 'invalid_json', message: 'Malformed JSON body.' }, 400);
  }

  const today = hostDate(nowMs);
  const horizonEnd = hostDate(nowMs + HORIZON_MS);

  const date = typeof body.date === 'string' ? body.date.trim() : '';
  if (!isRealDate(date) || date < today || date > horizonEnd) {
    return json(
      { error: 'invalid_date', message: `Date must be between ${today} and ${horizonEnd}.` },
      400,
    );
  }

  const startMin = body.startMin;
  const endMin = body.endMin;
  if (
    typeof startMin !== 'number' ||
    typeof endMin !== 'number' ||
    !Number.isInteger(startMin) ||
    !Number.isInteger(endMin) ||
    startMin < 0 ||
    endMin > 24 * 60 ||
    endMin <= startMin ||
    endMin - startMin < 15
  ) {
    return json(
      { error: 'invalid_time', message: 'Pick a valid time range (at least 15 minutes within 00:00–24:00).' },
      400,
    );
  }

  if (body.title !== undefined && body.title !== null && typeof body.title !== 'string') {
    return json({ error: 'invalid_title', message: 'Task name must be a string.' }, 400);
  }
  const titleRes = cleanBusyTitle(typeof body.title === 'string' ? body.title : undefined);
  if (!titleRes.ok) {
    return json({ error: 'invalid_title', message: titleRes.message }, 400);
  }

  const rawRepeat = body.repeat === undefined || body.repeat === null ? 'once' : body.repeat;
  if (typeof rawRepeat !== 'string' || !VALID_REPEAT_PRESETS.has(rawRepeat as BusyRecurrencePreset)) {
    return json({ error: 'invalid_repeat', message: 'Unsupported repeat option.' }, 400);
  }
  const repeat = rawRepeat as BusyRecurrencePreset;

  let dedupKey: string;
  if (body.idempotencyKey !== undefined && body.idempotencyKey !== null && body.idempotencyKey !== '') {
    if (typeof body.idempotencyKey !== 'string' || !IDEMPOTENCY_KEY_RE.test(body.idempotencyKey)) {
      return json({ error: 'invalid_idempotency_key', message: 'Invalid idempotencyKey.' }, 400);
    }
    dedupKey = `tma:${body.idempotencyKey}`;
  } else {
    dedupKey = `tma:${randomId(16)}`;
  }

  const built = buildBusyRecurrence(repeat, date, startMin, endMin);
  if (built.endUtc <= nowMs) {
    return json(
      { error: 'past_time', message: 'That time has already passed. Pick a later time or date.' },
      400,
    );
  }

  // Idempotency check BEFORE reserving a new row
  const matchesPayload = (row: BusyBlockRow) =>
    row.start_utc === built.startUtc &&
    row.end_utc === built.endUtc &&
    row.title === titleRes.title &&
    (row.recurrence_rule ?? null) === (built.rule ?? null);

  let reserved: BusyBlockRow | null = null;
  const existing = await busyBlockByDedupKey(env.DB, dedupKey);
  if (existing) {
    if (!matchesPayload(existing)) {
      return json(
        { error: 'idempotency_conflict', message: 'This request key was already used with different block details.' },
        409,
      );
    }
    if (existing.status === 'active') {
      const overlaps = await findOverlappingBookingsForBusy(env.DB, existing, nowMs);
      return json({
        ok: true,
        idempotent: true,
        block: serializeBusyBlock(existing),
        adjustedDate: null,
        overlaps,
      });
    }
    if (existing.status === 'creating') {
      reserved = await reclaimCreatingBusyBlock(env.DB, dedupKey, nowMs);
      if (!reserved) {
        return json({ error: 'in_flight', message: 'Already saving this block. Please wait a moment.' }, 409);
      }
    } else if (existing.status === 'cancelling') {
      return json(
        { error: 'in_flight', message: 'Previous save cleanup is still in progress. Check /busy list.' },
        409,
      );
    } else {
      return json(
        { error: 'already_resolved', message: 'This request was already cancelled or removed.' },
        409,
      );
    }
  } else {
    const publicId = randomId(16);
    const plannedEventId = await busyEventIdFor(publicId);
    reserved = await reserveBusyBlock(
      env.DB,
      {
        public_id: publicId,
        start_utc: built.startUtc,
        end_utc: built.endUtc,
        title: titleRes.title,
        recurrence_rule: built.rule,
        recurrence_label: built.label,
        recurrence_end_utc: built.endUtcSeries,
        gcal_event_id: plannedEventId,
        tg_message_id: null,
        dedup_key: dedupKey,
        created_at: nowMs,
      },
      nowMs,
    );
    if (!reserved) {
      const raced = await busyBlockByDedupKey(env.DB, dedupKey);
      if (raced?.status === 'active') {
        const overlaps = await findOverlappingBookingsForBusy(env.DB, raced, nowMs);
        return json({
          ok: true,
          idempotent: true,
          block: serializeBusyBlock(raced),
          adjustedDate: null,
          overlaps,
        });
      }
      return json({ error: 'in_flight', message: 'Already saving this block. Please wait a moment.' }, 409);
    }
  }

  const claimedAt = reserved.claimed_at!;
  const google = googleFor(env, request);
  let event: { eventId: string };
  try {
    event = await google.createBusyEvent(env, {
      publicId: reserved.public_id,
      eventId: reserved.gcal_event_id,
      title: reserved.title,
      startUtc: reserved.start_utc,
      endUtc: reserved.end_utc,
      recurrenceRule: reserved.recurrence_rule,
    });
  } catch (error) {
    await releaseBusyBlockCreatingLease(env.DB, reserved.public_id, claimedAt).catch(() => {});
    if (!(error instanceof GoogleError)) throw error;
    console.error(`tg-webapp busy ${reserved.public_id}: createBusyEvent failed (${errorName(error)})`);
    return json(
      { error: 'google_error', message: 'Could not reach Google Calendar. Please tap Save to retry.' },
      502,
    );
  }

  let saved: BusyBlockRow | null;
  try {
    saved = await activateBusyBlock(env.DB, reserved.public_id, event.eventId, claimedAt);
  } catch (error) {
    // D1 activation failed after Google insert: compensate via ownership-verified DELETE so no orphaned event remains.
    console.error(`tg-webapp busy ${reserved.public_id}: activateBusyBlock failed (${errorName(error)})`);
    const compClaimedAt = Date.now();
    const comp = await claimBusyBlockCompensation(env.DB, reserved.public_id, claimedAt, compClaimedAt).catch(
      () => null,
    );
    if (comp) {
      try {
        await google.deleteOwnedBusyEvent(env, event.eventId, reserved.public_id);
        await markBusyBlockCancelled(env.DB, reserved.public_id, compClaimedAt, Date.now()).catch(() => {});
      } catch {
        await clearBusyBlockCancelLease(env.DB, reserved.public_id, compClaimedAt).catch(() => {});
      }
    } else {
      await releaseBusyBlockCreatingLease(env.DB, reserved.public_id, claimedAt).catch(() => {});
    }
    throw error;
  }

  if (!saved) {
    const current = await busyBlockByPublicId(env.DB, reserved.public_id).catch(() => null);
    if (current?.status === 'active') {
      const overlaps = await findOverlappingBookingsForBusy(env.DB, current, nowMs);
      return json({
        ok: true,
        idempotent: true,
        block: serializeBusyBlock(current),
        adjustedDate: null,
        overlaps,
      });
    }
    if (current && (current.status === 'cancelling' || current.status === 'cancelled' || current.status === 'removing' || current.status === 'removed')) {
      try {
        await google.deleteOwnedBusyEvent(env, event.eventId, reserved.public_id);
      } catch {
        await reopenBusyBlockForLateCleanup(env.DB, reserved.public_id).catch(() => {});
      }
    }
    return json({ error: 'in_flight', message: 'Save could not be confirmed. Refresh and check your schedule.' }, 409);
  }

  const overlaps = await findOverlappingBookingsForBusy(env.DB, saved, nowMs);
  safeRefreshPinned(env, request, nowMs, ctx);

  return json(
    {
      ok: true,
      idempotent: false,
      block: serializeBusyBlock(saved),
      adjustedDate: built.adjustedDate ? built.hostDate : null,
      overlaps,
    },
    201,
  );
}

/** `DELETE /api/tg/busy/:publicId`: atomically removes a bot-managed busy block (or series) from Google Calendar + D1. */
export async function handleTgBusyDelete(
  request: Request,
  env: Env,
  publicId: string,
  ctx?: ExecutionContext,
): Promise<Response> {
  const nowMs = Date.now();
  const auth = await authenticateTgWebApp(request, env, nowMs);
  if (!auth.ok) return json({ error: auth.error, message: auth.message }, auth.status);

  const dev = isDev(env, request);
  if (!sameOrigin(request, dev)) {
    return json({ error: 'forbidden', message: 'Invalid request origin.' }, 403);
  }

  if (!PUBLIC_ID_RE.test(publicId)) {
    return json({ error: 'invalid_id', message: 'Invalid busy block id.' }, 400);
  }

  const claimed = await claimBusyBlockRemove(env.DB, publicId, nowMs);
  if (!claimed || claimed.claimed_at === null) {
    const current = await busyBlockByPublicId(env.DB, publicId);
    if (!current) {
      return json({ error: 'not_found', message: 'Busy block not found.' }, 404);
    }
    if (current.status === 'removing') {
      return json({ error: 'in_flight', message: 'Removal is already in progress.' }, 409);
    }
    if (current.status === 'removed' || current.status === 'cancelled') {
      return json({
        ok: true,
        removed: true,
        alreadyRemoved: true,
        publicId,
        isRecurring: Boolean(current.recurrence_rule),
      });
    }
    return json(
      { error: 'not_removable', message: 'This block is still syncing. Manage it in Telegram via /busy list.' },
      409,
    );
  }

  const claimedAt = claimed.claimed_at;
  const google = googleFor(env, request);
  try {
    await google.deleteBusyEvent(env, claimed.gcal_event_id);
  } catch (error) {
    await releaseBusyBlockRemove(env.DB, claimed.public_id, claimedAt).catch(() => {});
    if (!(error instanceof GoogleError)) throw error;
    console.error(`tg-webapp busy ${claimed.public_id}: deleteBusyEvent failed (${errorName(error)})`);
    return json(
      { error: 'google_error', message: 'Could not reach Google Calendar. Please try again.' },
      502,
    );
  }

  let removed: BusyBlockRow | null;
  try {
    removed = await markBusyBlockRemoved(env.DB, claimed.public_id, nowMs, claimedAt);
  } catch (error) {
    await clearBusyBlockRemoveLease(env.DB, claimed.public_id, claimedAt).catch(() => {});
    throw error;
  }

  if (!removed) {
    const current = await busyBlockByPublicId(env.DB, claimed.public_id).catch(() => null);
    if (current?.status === 'removed') {
      return json({
        ok: true,
        removed: true,
        alreadyRemoved: true,
        publicId,
        isRecurring: Boolean(current.recurrence_rule),
      });
    }
    return json({ error: 'in_flight', message: 'Removal is already in progress.' }, 409);
  }

  // Sync original Telegram busy card (if created via bot) and refresh pinned status bar best-effort.
  const tg = telegramFor(env, request);
  const syncTasks: Promise<unknown>[] = [refreshPinnedStatusBar(env, tg, nowMs).catch(() => false)];
  if (claimed.tg_message_id !== null) {
    const label = claimed.recurrence_rule ? 'Removed busy series' : 'Removed busy block';
    syncTasks.push(
      tg.editBusyClosed(env, claimed.tg_message_id, `${label}: ${formatBusySummaryLine(claimed)}`).catch(() => {}),
    );
  }
  const bg = Promise.all(syncTasks);
  if (ctx) ctx.waitUntil(bg);
  else await bg;

  return json({
    ok: true,
    removed: true,
    alreadyRemoved: false,
    publicId,
    isRecurring: Boolean(claimed.recurrence_rule),
  });
}

async function parseOptionalJsonBody(
  request: Request,
): Promise<{ ok: true; body: Record<string, unknown> } | { ok: false; status: 400 | 413; error: string; message: string }> {
  const rawBody = await readBodyText(request, MAX_BODY_BYTES);
  if (rawBody === null) {
    return { ok: false, status: 413, error: 'payload_too_large', message: 'Request body is too large.' };
  }
  if (!rawBody.trim()) return { ok: true, body: {} };
  try {
    const parsed = JSON.parse(rawBody);
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
      return { ok: false, status: 400, error: 'invalid_json', message: 'Request body must be a JSON object.' };
    }
    return { ok: true, body: parsed as Record<string, unknown> };
  } catch {
    return { ok: false, status: 400, error: 'invalid_json', message: 'Malformed JSON body.' };
  }
}

function parseExpectedRev(
  raw: unknown,
): { ok: true; rev: number | undefined } | { ok: false; message: string } {
  if (raw === undefined || raw === null) return { ok: true, rev: undefined };
  if (typeof raw !== 'number' || !Number.isInteger(raw) || raw < 0) {
    return { ok: false, message: 'expectedRescheduleCount must be a non-negative integer.' };
  }
  return { ok: true, rev: raw };
}

async function bookingRefusalResponse(db: D1Database, publicId: string): Promise<Response> {
  const current = await bookingByPublicId(db, publicId);
  if (!current) {
    return json({ error: 'not_found', message: 'Booking not found.' }, 404);
  }
  if (current.status === 'pending') {
    return json({ error: 'in_flight', message: 'Another action on this request is already running.' }, 409);
  }
  return json(
    {
      error: 'already_decided',
      status: current.status,
      message: `This booking is already ${current.status}.`,
    },
    409,
  );
}

/**
 * `POST /api/tg/bookings/:publicId/approve`: approves a pending Meet request directly from `/tg/calendar` (DD-54).
 * Shares `executeApproveClaimed` with the Telegram webhook (atomic claim, live multi-calendar conflict check,
 * Meet event creation, S4 compensation, Telegram request card update & pinned bar refresh).
 */
export async function handleTgBookingApprove(
  request: Request,
  env: Env,
  publicId: string,
  ctx?: ExecutionContext,
): Promise<Response> {
  const nowMs = Date.now();
  const auth = await authenticateTgWebApp(request, env, nowMs);
  if (!auth.ok) return json({ error: auth.error, message: auth.message }, auth.status);

  const dev = isDev(env, request);
  if (!sameOrigin(request, dev)) {
    return json({ error: 'forbidden', message: 'Invalid request origin.' }, 403);
  }

  if (!PUBLIC_ID_RE.test(publicId)) {
    return json({ error: 'invalid_id', message: 'Invalid booking id.' }, 400);
  }

  const parsed = await parseOptionalJsonBody(request);
  if (!parsed.ok) return json({ error: parsed.error, message: parsed.message }, parsed.status);

  const revRes = parseExpectedRev(parsed.body.expectedRescheduleCount);
  if (!revRes.ok) return json({ error: 'invalid_revision', message: revRes.message }, 400);

  const claimed = await claimDecision(env.DB, publicId, nowMs);
  if (!claimed) return bookingRefusalResponse(env.DB, publicId);

  let res: Awaited<ReturnType<typeof executeApproveClaimed>>;
  try {
    res = await executeApproveClaimed(env, request, claimed, revRes.rev, 'tg-webapp');
  } finally {
    await releaseDecision(env.DB, claimed).catch(() => {});
  }

  if (res.kind === 'stale') {
    return json(
      {
        error: 'stale_revision',
        rescheduleCount: res.row.reschedule_count,
        message: 'Guest rescheduled this call. Timeline refreshed — review the new time before approving.',
      },
      409,
    );
  }
  if (res.kind === 'conflict') {
    return json(
      {
        error: 'slot_conflict',
        message: 'This time now overlaps another event on Google Calendar. Decline this request or free the slot first.',
      },
      409,
    );
  }
  if (res.kind === 'google_error') {
    return json(
      { error: 'google_error', message: 'Could not reach Google Calendar. The request is still pending — please try again.' },
      502,
    );
  }
  if (res.kind === 'lost_claim') {
    return bookingRefusalResponse(env.DB, publicId);
  }

  const done = res.booking;
  const tg = telegramFor(env, request);
  const syncTasks: Promise<unknown>[] = [refreshPinnedStatusBar(env, tg, Date.now()).catch(() => false)];
  if (done.tg_message_id != null) {
    syncTasks.push(tg.editStatus(env, done, 'confirmed').catch(() => {}));
  }
  const bg = Promise.all(syncTasks);
  if (ctx) ctx.waitUntil(bg);
  else await bg;

  return json({
    ok: true,
    status: 'confirmed',
    booking: {
      publicId: done.public_id,
      status: done.status,
      meetUrl: done.meet_url,
      guestName: done.guest_name,
      guestEmail: done.guest_email,
      rescheduleCount: done.reschedule_count,
    },
  });
}

/**
 * `POST /api/tg/bookings/:publicId/decline`: declines a pending Meet request directly from `/tg/calendar` (DD-54),
 * optionally sending a host note (`<= 1000` chars). Shares `executeDeclineClaimed` with the Telegram webhook
 * (atomic claim, email before commit, Telegram request card update & pinned bar refresh).
 */
export async function handleTgBookingDecline(
  request: Request,
  env: Env,
  publicId: string,
  ctx?: ExecutionContext,
): Promise<Response> {
  const nowMs = Date.now();
  const auth = await authenticateTgWebApp(request, env, nowMs);
  if (!auth.ok) return json({ error: auth.error, message: auth.message }, auth.status);

  const dev = isDev(env, request);
  if (!sameOrigin(request, dev)) {
    return json({ error: 'forbidden', message: 'Invalid request origin.' }, 403);
  }

  if (!PUBLIC_ID_RE.test(publicId)) {
    return json({ error: 'invalid_id', message: 'Invalid booking id.' }, 400);
  }

  const parsed = await parseOptionalJsonBody(request);
  if (!parsed.ok) return json({ error: parsed.error, message: parsed.message }, parsed.status);

  const revRes = parseExpectedRev(parsed.body.expectedRescheduleCount);
  if (!revRes.ok) return json({ error: 'invalid_revision', message: revRes.message }, 400);

  const noteRes = cleanDeclineNote(parsed.body.note);
  if (!noteRes.ok) return json({ error: 'invalid_note', message: noteRes.message }, 400);

  const claimed = await claimDecision(env.DB, publicId, nowMs);
  if (!claimed) return bookingRefusalResponse(env.DB, publicId);

  let res: Awaited<ReturnType<typeof executeDeclineClaimed>>;
  try {
    res = await executeDeclineClaimed(env, request, claimed, noteRes.note, revRes.rev, 'tg-webapp');
  } finally {
    await releaseDecision(env.DB, claimed).catch(() => {});
  }

  if (res.kind === 'stale') {
    return json(
      {
        error: 'stale_revision',
        rescheduleCount: res.row.reschedule_count,
        message: 'Guest rescheduled this call. Timeline refreshed — review the new time before declining.',
      },
      409,
    );
  }
  if (res.kind === 'mail_error') {
    return json(
      { error: 'mail_error', message: 'Could not send the decline email. The request is still pending — please try again.' },
      502,
    );
  }
  if (res.kind === 'lost_claim') {
    return bookingRefusalResponse(env.DB, publicId);
  }

  const done = res.booking;
  const tg = telegramFor(env, request);
  const syncTasks: Promise<unknown>[] = [refreshPinnedStatusBar(env, tg, Date.now()).catch(() => false)];
  if (done.tg_message_id != null) {
    syncTasks.push(tg.editStatus(env, done, 'declined').catch(() => {}));
  }
  const bg = Promise.all(syncTasks);
  if (ctx) ctx.waitUntil(bg);
  else await bg;

  return json({
    ok: true,
    status: 'declined',
    booking: {
      publicId: done.public_id,
      status: done.status,
      guestName: done.guest_name,
      guestEmail: done.guest_email,
      declineNote: done.decline_note,
    },
  });
}
