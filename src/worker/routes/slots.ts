// GET /api/slots (spec §5.1; L4 READINESS R4) and openSlots, the one free-slot answer that the booking route
// also uses for its recompute (R9), so the two routes cannot disagree. Slot rules stay in computeSlots (L2).
import { CALL_TYPES, HOST_TIME_ZONE, type NoticeHours } from '../../data/meet';
import { activeRowsBetween } from '../lib/db';
import { json, type Env } from '../lib/env';
import { googleFor } from '../lib/google';
import { getNoticeHours } from '../lib/settings';
import { computeSlots, SlotsInputError } from '../lib/slots';
import { formatInZone, hostTimeToMs, MINUTE_MS } from '../lib/time';

export type CallMinutes = (typeof CALL_TYPES)[number]['minutes'];
type Interval = { start: number; end: number };

/** Host date 'YYYY-MM-DD' of an instant. */
export const hostDate = (ms: number) => formatInZone(ms, HOST_TIME_ZONE).slice(0, 10);

/** UTC ms of the host midnight that starts `date` and of the next host midnight. */
export const hostDayBounds = (date: string) => ({ start: hostTimeToMs(date, 0), end: hostTimeToMs(date, 24 * 60) });

/**
 * Free slots of `type` over host dates from…to (R4). The caller reads the owner's notice once (DD-31) and both calls of
 * computeSlots use it. Call 1, without busy data, checks the input (throws SlotsInputError) and gives the candidates
 * inside open hours, notice and horizon; none means no Google call and no bookings read. Otherwise Google busy and
 * the D1 rows of the candidates' host days feed call 2: the answer.
 */
export async function openSlots(
  env: Env,
  request: Request,
  q: { type: CallMinutes; from: string; to: string; nowMs: number; noticeHours: NoticeHours },
): Promise<Interval[]> {
  const minNoticeMs = q.noticeHours * 60 * MINUTE_MS;
  const base = { type: q.type, nowMs: q.nowMs, rangeStartDate: q.from, rangeEndDate: q.to, minNoticeMs };
  const candidates = computeSlots({ ...base, busy: [], pending: [], bookedPerHostDay: {} });
  if (!candidates.length) return [];
  const windowStart = hostDayBounds(hostDate(candidates[0].start)).start;
  const windowEnd = hostDayBounds(hostDate(candidates[candidates.length - 1].start)).end;
  const [busy, rows] = await Promise.all([
    googleFor(env, request).getBusy(env, windowStart, windowEnd),
    activeRowsBetween(env.DB, windowStart, windowEnd),
  ]);
  // pending rows block with the buffer; confirmed rows block only through Google busy (spec §3 "Busy sources").
  // A pending row past expires_at still counts until the cron changes its status (R4, fail closed).
  const pending = rows.filter((r) => r.status === 'pending').map((r) => ({ start: r.start_utc, end: r.end_utc }));
  const bookedPerHostDay: Record<string, number> = {};
  for (const r of rows) {
    const date = hostDate(r.start_utc);
    bookedPerHostDay[date] = (bookedPerHostDay[date] ?? 0) + 1;
  }
  try {
    return computeSlots({ ...base, busy, pending, bookedPerHostDay });
  } catch (cause) {
    // The input already passed call 1, so this is bad busy data (e.g. a block ending before it starts): a server error.
    throw new Error('computeSlots refused the busy data', { cause });
  }
}

// Slot times as in the §5.1 example: no milliseconds.
const isoSeconds = (ms: number) => new Date(ms).toISOString().replace('.000Z', 'Z');

export async function handleSlots(request: Request, env: Env): Promise<Response> {
  const params = new URL(request.url).searchParams;
  const call = CALL_TYPES.find((t) => String(t.minutes) === params.get('type'));
  if (!call) {
    return json({ error: 'bad_request', message: `type must be ${CALL_TYPES.map((t) => t.minutes).join(' or ')}` }, 400);
  }
  const nowMs = Date.now();
  const noticeHours = await getNoticeHours(env.DB); // once: the slots and the answer's noticeHours agree (DD-31)
  let slots: Interval[];
  try {
    const q = { type: call.minutes, from: params.get('from') ?? '', to: params.get('to') ?? '', nowMs, noticeHours };
    slots = await openSlots(env, request, q);
  } catch (error) {
    if (error instanceof SlotsInputError) return json({ error: 'bad_request', message: error.message }, 400);
    throw error;
  }
  return json({
    timezone: HOST_TIME_ZONE,
    type: call.minutes,
    slots: slots.map((s) => ({ start: isoSeconds(s.start), end: isoSeconds(s.end) })),
    noticeHours, // the book page footer states it (DD-31)
    generatedAt: new Date(nowMs).toISOString(),
  });
}
