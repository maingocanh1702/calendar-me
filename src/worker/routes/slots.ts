// GET /api/slots (spec §5.1; L4 READINESS R4; Phase 2) and openSlots, the one free-slot answer that the booking route
// and Telegram /slots also use, so all callers agree. Slot rules stay in computeSlots (L2, Phase 2).
import {
  BUFFER_MS,
  CALL_TYPES,
  DAILY_CAP_CALLS,
  HORIZON_MS,
  HOST_TIME_ZONE,
  type DailyCap,
  type DateOverride,
  type InviteCallMinutes,
  type NoticeHours,
  type TimeWindow,
} from '../../data/meet';
import { expandBusyOccurrences } from '../lib/busy-rules';
import { activeRowsBetween, listPotentiallyLiveBusyBlocks } from '../lib/db';
import { json, type Env } from '../lib/env';
import { googleFor } from '../lib/google';
import { getDateOverrides, getHostSettings } from '../lib/settings';
import { computeSlots, SlotsInputError, validateRangeBounds } from '../lib/slots';
import { formatInZone, hostTimeToMs, MINUTE_MS } from '../lib/time';
import { resolveInviteLink } from './invite';

export type CallMinutes = (typeof CALL_TYPES)[number]['minutes'];
type Interval = { start: number; end: number };

/** Host date 'YYYY-MM-DD' of an instant. */
export const hostDate = (ms: number) => formatInZone(ms, HOST_TIME_ZONE).slice(0, 10);

/** UTC ms of the host midnight that starts `date` and of the next host midnight. */
export const hostDayBounds = (date: string) => ({ start: hostTimeToMs(date, 0), end: hostTimeToMs(date, 24 * 60) });

const isMissingBusyTableError = (error: unknown): boolean =>
  error instanceof Error && /no such table:\s*busy_blocks/i.test(error.message);

/**
 * Restores only the portion of potentially-live host `/busy` blocks (`creating`, `cancelling`, `active`, `removing`)
 * that fell inside an exact `[target.start, target.end]` Google `freeBusy` interval just excluded for a confirmed
 * reschedule. Never overrides Google Calendar for unrelated dates or intervals (DD-45).
 */
async function hostBusyOccurrencesInExcludedWindow(db: D1Database, target: Interval): Promise<Interval[]> {
  let blocks;
  try {
    blocks = await listPotentiallyLiveBusyBlocks(db, target.start);
  } catch (error) {
    if (isMissingBusyTableError(error)) return [];
    throw error;
  }
  const out: Interval[] = [];
  for (const block of blocks) {
    for (const occ of expandBusyOccurrences(block, target.start, target.end)) {
      const start = Math.max(occ.start, target.start);
      const end = Math.min(occ.end, target.end);
      if (end > start) out.push({ start, end });
    }
  }
  return out;
}

function excludeExactBusyBlockTracked(
  busy: ReadonlyArray<Interval>,
  target?: Interval,
): { busy: Interval[]; removed: boolean } {
  if (!target) return { busy: [...busy], removed: false };
  let removed = false;
  const out: Interval[] = [];
  for (const block of busy) {
    if (!removed && block.start === target.start && block.end === target.end) {
      removed = true;
      continue;
    }
    out.push(block);
  }
  return { busy: out, removed };
}

/**
 * Removes at most one busy block that matches `target` exactly (Phase 3, DD-36).
 * Fail-closed for merged adjacent events (a wider block stays) and cross-calendar duplicates (only one exact copy is
 * removed). Note: Google's freeBusy merges two events on the SAME calendar with identical [start, end] into one
 * block, which freeBusy cannot tell apart (accepted trade-off in implement-plan §5).
 */
export function excludeExactBusyBlock(busy: ReadonlyArray<Interval>, target?: Interval): Interval[] {
  return excludeExactBusyBlockTracked(busy, target).busy;
}

/**
 * Free slots of `type` over host dates from…to (R4, Phase 2). The caller reads host settings once (DD-31, Phase 2) and
 * both calls of computeSlots use them. Out-of-window ranges and paused state return [] after validation without reading
 * date_overrides, Google or bookings. Otherwise Call 1 checks candidates inside open hours/overrides/notice/horizon;
 * none means no Google call and no bookings read. Otherwise Google busy and D1 active rows feed Call 2: the answer.
 */
export async function openSlots(
  env: Env,
  request: Request,
  q: {
    type: InviteCallMinutes;
    from: string;
    to: string;
    nowMs: number;
    noticeHours: NoticeHours;
    minNoticeMsOverride?: number;
    openWindows?: readonly TimeWindow[];
    dailyCap?: DailyCap;
    paused?: boolean;
    dateOverrides?: Record<string, DateOverride>;
    excludeBookingId?: number;
    excludeBusyBlock?: Interval;
  },
): Promise<Interval[]> {
  const minNoticeMs = q.minNoticeMsOverride ?? q.noticeHours * 60 * MINUTE_MS;
  const dailyCap = q.dailyCap ?? DAILY_CAP_CALLS;
  const paused = q.paused ?? false;
  const base = {
    type: q.type,
    nowMs: q.nowMs,
    rangeStartDate: q.from,
    rangeEndDate: q.to,
    minNoticeMs,
    dailyCap,
    paused,
    ...(q.openWindows ? { openWindows: q.openWindows } : {}),
  };

  if (paused) {
    // Still validates type, dates, range and numbers (throws SlotsInputError on bad input) and returns [].
    return computeSlots({ ...base, busy: [], pending: [], bookedPerHostDay: {} });
  }

  validateRangeBounds(q.from, q.to);
  // Early exit when the entire requested date range falls outside [now + minNotice, now + HORIZON]:
  // even a 00:00–24:00 custom override could never yield a slot, so skip date_overrides, Google and bookings reads.
  if (
    Number.isFinite(q.nowMs) &&
    Number.isFinite(minNoticeMs) &&
    minNoticeMs >= 0 &&
    (hostDayBounds(q.to).end <= q.nowMs + minNoticeMs || hostDayBounds(q.from).start > q.nowMs + HORIZON_MS)
  ) {
    return computeSlots({ ...base, busy: [], pending: [], bookedPerHostDay: {} });
  }

  const rawOverrides = q.dateOverrides ?? (await getDateOverrides(env.DB, q.from, q.to));
  // When an invite link supplies its own custom_windows_json, honor host day-off overrides ('off') while letting
  // the invite's custom windows take precedence over public per-date custom hours.
  const dateOverrides: Record<string, DateOverride> = q.openWindows
    ? Object.fromEntries(Object.entries(rawOverrides).filter(([, ov]) => ov.mode === 'off'))
    : rawOverrides;
  const candidates = computeSlots({ ...base, dateOverrides, busy: [], pending: [], bookedPerHostDay: {} });
  if (!candidates.length) return [];
  const windowStart = hostDayBounds(hostDate(candidates[0].start)).start;
  const windowEnd = hostDayBounds(hostDate(candidates[candidates.length - 1].start)).end;
  // Widen fetch by BUFFER_MS only when a custom /hours window approaches midnight so cross-midnight events/pending
  // bookings inside the 15-min buffer are never missed, while default 09:00–17:00 days keep exact midnight bounds.
  const fetchStart = Math.min(windowStart, candidates[0].start - BUFFER_MS);
  const fetchEnd = Math.max(windowEnd, candidates[candidates.length - 1].end + BUFFER_MS);
  const [rawBusy, rows] = await Promise.all([
    googleFor(env, request).getBusy(env, fetchStart, fetchEnd),
    activeRowsBetween(env.DB, fetchStart, fetchEnd, q.excludeBookingId),
  ]);
  const excluded = excludeExactBusyBlockTracked(rawBusy, q.excludeBusyBlock);
  // Only when an exact [target.start, target.end] interval was actually removed from Google freeBusy, restore any
  // potentially-live D1 host `/busy` occurrence that fell inside that excluded window (protects merged identical
  // intervals & unresolved create/remove states while keeping Google authoritative for all unrelated intervals).
  const restoredHostBusy =
    excluded.removed && q.excludeBusyBlock
      ? await hostBusyOccurrencesInExcludedWindow(env.DB, q.excludeBusyBlock)
      : [];
  const busy = restoredHostBusy.length > 0 ? [...excluded.busy, ...restoredHostBusy] : excluded.busy;
  // pending rows block with the buffer; confirmed rows block only through Google busy (spec §3 "Busy sources").
  // A pending row past expires_at still counts until the cron changes its status (R4, fail closed).
  const pending = rows.filter((r) => r.status === 'pending').map((r) => ({ start: r.start_utc, end: r.end_utc }));
  const bookedPerHostDay: Record<string, number> = {};
  for (const r of rows) {
    const date = hostDate(r.start_utc);
    bookedPerHostDay[date] = (bookedPerHostDay[date] ?? 0) + 1;
  }
  try {
    return computeSlots({ ...base, dateOverrides, busy, pending, bookedPerHostDay });
  } catch (cause) {
    // The input already passed call 1, so this is bad busy data (e.g. a block ending before it starts): a server error.
    throw new Error('computeSlots refused the busy data', { cause });
  }
}

// Slot times as in the §5.1 example: no milliseconds.
const isoSeconds = (ms: number) => new Date(ms).toISOString().replace('.000Z', 'Z');

export async function handleSlots(request: Request, env: Env): Promise<Response> {
  const params = new URL(request.url).searchParams;
  const nowMs = Date.now();
  const from = params.get('from') ?? '';
  const to = params.get('to') ?? '';

  if (params.has('invite')) {
    const resolved = await resolveInviteLink(env.DB, params.get('invite') ?? '', nowMs);
    if (!resolved.ok) return json({ error: resolved.error, message: resolved.message }, resolved.status);
    const { invite, customWindows } = resolved;
    const settings = await getHostSettings(env.DB);
    let slots: Interval[];
    try {
      slots = await openSlots(env, request, {
        type: invite.type,
        from,
        to,
        nowMs,
        noticeHours: settings.noticeHours,
        minNoticeMsOverride: invite.ignore_notice === 1 ? 0 : undefined,
        openWindows: customWindows ?? undefined,
        dailyCap: settings.dailyCap,
        paused: settings.paused,
      });
    } catch (error) {
      if (error instanceof SlotsInputError) return json({ error: 'bad_request', message: error.message }, 400);
      throw error;
    }
    return json({
      timezone: HOST_TIME_ZONE,
      type: invite.type,
      slots: slots.map((s) => ({ start: isoSeconds(s.start), end: isoSeconds(s.end) })),
      noticeHours: invite.ignore_notice === 1 ? 0 : settings.noticeHours,
      paused: settings.paused,
      pauseMessage: settings.paused ? settings.pauseMessage : '',
      generatedAt: new Date(nowMs).toISOString(),
    });
  }

  const call = CALL_TYPES.find((t) => String(t.minutes) === params.get('type'));
  if (!call) {
    return json({ error: 'bad_request', message: `type must be ${CALL_TYPES.map((t) => t.minutes).join(' or ')}` }, 400);
  }
  const settings = await getHostSettings(env.DB); // once: slots, noticeHours and paused agree (DD-31, Phase 2)
  let slots: Interval[];
  try {
    const q = {
      type: call.minutes,
      from,
      to,
      nowMs,
      noticeHours: settings.noticeHours,
      dailyCap: settings.dailyCap,
      paused: settings.paused,
    };
    slots = await openSlots(env, request, q);
  } catch (error) {
    if (error instanceof SlotsInputError) return json({ error: 'bad_request', message: error.message }, 400);
    throw error;
  }
  return json({
    timezone: HOST_TIME_ZONE,
    type: call.minutes,
    slots: slots.map((s) => ({ start: isoSeconds(s.start), end: isoSeconds(s.end) })),
    noticeHours: settings.noticeHours, // the book page footer states it (DD-31)
    paused: settings.paused,
    pauseMessage: settings.paused ? settings.pauseMessage : '',
    generatedAt: new Date(nowMs).toISOString(),
  });
}
