// GET /api/slots and openSlots, the shared free-slot helper used by bookings, reschedule, and Telegram /slots.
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
import { activeRowsBetween } from '../lib/db';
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

/** UTC ms of the host midnight that starts `date` and of the next host midnight (DST-safe via hostTimeToMs). */
export const hostDayBounds = (date: string) => ({ start: hostTimeToMs(date, 0), end: hostTimeToMs(date, 24 * 60) });

/** Removes at most one busy block matching `target` exactly (used when rescheduling a confirmed booking). */
export function excludeExactBusyBlock(busy: ReadonlyArray<Interval>, target?: Interval): Interval[] {
  if (!target) return [...busy];
  let removed = false;
  const out: Interval[] = [];
  for (const block of busy) {
    if (!removed && block.start === target.start && block.end === target.end) {
      removed = true;
      continue;
    }
    out.push(block);
  }
  return out;
}

/** Free slots of `type` over host dates from…to. Validates input before reading Google or D1. */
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
    return computeSlots({ ...base, busy: [], pending: [], bookedPerHostDay: {} });
  }

  validateRangeBounds(q.from, q.to);
  if (
    Number.isFinite(q.nowMs) &&
    Number.isFinite(minNoticeMs) &&
    minNoticeMs >= 0 &&
    (hostDayBounds(q.to).end <= q.nowMs + minNoticeMs || hostDayBounds(q.from).start > q.nowMs + HORIZON_MS)
  ) {
    return computeSlots({ ...base, busy: [], pending: [], bookedPerHostDay: {} });
  }

  const rawOverrides = q.dateOverrides ?? (await getDateOverrides(env.DB, q.from, q.to));
  const dateOverrides: Record<string, DateOverride> = q.openWindows
    ? Object.fromEntries(Object.entries(rawOverrides).filter(([, ov]) => ov.mode === 'off'))
    : rawOverrides;
  const candidates = computeSlots({ ...base, dateOverrides, busy: [], pending: [], bookedPerHostDay: {} });
  if (!candidates.length) return [];
  const windowStart = hostDayBounds(hostDate(candidates[0].start)).start;
  const windowEnd = hostDayBounds(hostDate(candidates[candidates.length - 1].start)).end;
  const fetchStart = Math.min(windowStart, candidates[0].start - BUFFER_MS);
  const fetchEnd = Math.max(windowEnd, candidates[candidates.length - 1].end + BUFFER_MS);
  const [rawBusy, rows] = await Promise.all([
    googleFor(env, request).getBusy(env, fetchStart, fetchEnd),
    activeRowsBetween(env.DB, fetchStart, fetchEnd, q.excludeBookingId),
  ]);
  const busy = excludeExactBusyBlock(rawBusy, q.excludeBusyBlock);
  const pending = rows.filter((r) => r.status === 'pending').map((r) => ({ start: r.start_utc, end: r.end_utc }));
  const bookedPerHostDay: Record<string, number> = {};
  for (const r of rows) {
    const date = hostDate(r.start_utc);
    bookedPerHostDay[date] = (bookedPerHostDay[date] ?? 0) + 1;
  }
  try {
    return computeSlots({ ...base, dateOverrides, busy, pending, bookedPerHostDay });
  } catch (cause) {
    throw new Error('computeSlots refused the busy data', { cause });
  }
}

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
  const settings = await getHostSettings(env.DB);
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
    noticeHours: settings.noticeHours,
    paused: settings.paused,
    pauseMessage: settings.paused ? settings.pauseMessage : '',
    generatedAt: new Date(nowMs).toISOString(),
  });
}
