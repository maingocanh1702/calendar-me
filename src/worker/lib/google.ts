// Google Calendar client for the Worker (spec §5.3; DD-02, DD-13, DD-17; C11): an access token from the
// owner's refresh token, free/busy over GOOGLE_CALENDAR_IDS, Meet events on `primary`. Contract details:
// docs/autopilot/notes/L3/READINESS.md R1–R8. Fails closed, never "free"; no error message carries a
// token or a secret (status codes, calendar ids and Google reason codes only).
import { findCallType, HOST, HOST_TIME_ZONE } from '../../data/meet';
import { isDev, type Env } from './env';
import { buildAttendees, buildEventDescription, type GoogleBooking, type ManageUrls } from './google-event';
import * as fake from './google.fake';
import { clean, sha256Hex } from './security';
import { hostTimeToMs, isRealDate } from './time';

export { buildAttendees, buildEventDescription, parseExtraGuests, type GoogleBooking, type ManageUrls } from './google-event';

/** Google refused or could not be reached; callers keep their state (e.g. the booking stays pending, spec §4). */
export class GoogleError extends Error {}

/** The refresh token or the client credentials no longer work: only the owner can fix it (DD-17, DD-22). */
export class GoogleAuthError extends GoogleError {}

type Interval = { start: number; end: number };

const TOKEN_URL = 'https://oauth2.googleapis.com/token';
const CALENDAR_API = 'https://www.googleapis.com/calendar/v3';
const AUTH_EXPIRED = 'Google authorization expired — owner must re-run google:auth';
const EXPIRY_MARGIN_MS = 60_000;

// Access-token cache for the isolate lifetime (spec §5.3, R6).
// ponytail: concurrent cache misses each refresh (harmless: every token is valid); share the
// in-flight promise if that ever costs too much.
let cached: { token: string; until: number } | undefined;

// The global fetch, read at call time; a network failure becomes a GoogleError like any other.
async function send(url: string, init: RequestInit): Promise<Response> {
  try {
    return await fetch(url, init);
  } catch (cause) {
    throw new GoogleError('Google request failed', { cause });
  }
}

/** A valid access token: cached until 60 s before it expires, refreshed with the owner's refresh token (R5, R6). */
export async function getAccessToken(env: Env): Promise<string> {
  if (cached && Date.now() < cached.until) return cached.token;
  const { GOOGLE_CLIENT_ID, GOOGLE_CLIENT_SECRET, GOOGLE_REFRESH_TOKEN } = env;
  if (!GOOGLE_CLIENT_ID || !GOOGLE_CLIENT_SECRET || !GOOGLE_REFRESH_TOKEN) throw new GoogleAuthError(AUTH_EXPIRED);
  const obtainedAt = Date.now();
  const res = await send(TOKEN_URL, {
    method: 'POST',
    body: new URLSearchParams({
      grant_type: 'refresh_token',
      client_id: GOOGLE_CLIENT_ID,
      client_secret: GOOGLE_CLIENT_SECRET,
      refresh_token: GOOGLE_REFRESH_TOKEN,
    }),
  });
  // 400 invalid_grant / 401 invalid_client: retrying cannot help, the owner must run google:auth again.
  if (res.status === 400 || res.status === 401) throw new GoogleAuthError(AUTH_EXPIRED);
  if (!res.ok) throw new GoogleError(`Google token endpoint answered ${res.status}`);
  const data = (await res.json().catch(() => null)) as { access_token?: unknown; expires_in?: unknown } | null;
  const token = data?.access_token;
  const expiresIn = data?.expires_in;
  if (typeof token !== 'string' || typeof expiresIn !== 'number' || !Number.isFinite(expiresIn)) {
    throw new GoogleError('Google token answer has no access_token or expires_in');
  }
  cached = { token, until: obtainedAt + expiresIn * 1000 - EXPIRY_MARGIN_MS };
  return token;
}

// One Calendar API call. A 401 drops the cached token so the next call refreshes it (Google errors
// guide); this call still fails: no other retry (R6).
async function calendar(env: Env, method: string, path: string, body?: object): Promise<Response> {
  const token = await getAccessToken(env);
  const res = await send(`${CALENDAR_API}${path}`, {
    method,
    headers: { authorization: `Bearer ${token}`, 'content-type': 'application/json' },
    body: body && JSON.stringify(body),
  });
  if (res.status === 401) cached = undefined;
  return res;
}

const parseTime = (value: unknown) => (typeof value === 'string' ? Date.parse(value) : NaN);

/** Busy intervals (unix ms, unsorted, may overlap) of every calendar in GOOGLE_CALENDAR_IDS (DD-13, R4, R5). */
export async function getBusy(env: Env, fromMs: number, toMs: number): Promise<Interval[]> {
  const ids = env.GOOGLE_CALENDAR_IDS.split(',')
    .map((id) => id.trim())
    .filter(Boolean);
  if (!ids.length) throw new GoogleError('GOOGLE_CALENDAR_IDS lists no calendar');
  const res = await calendar(env, 'POST', '/freeBusy', {
    timeMin: new Date(fromMs).toISOString(),
    timeMax: new Date(toMs).toISOString(),
    items: ids.map((id) => ({ id })),
  });
  if (!res.ok) throw new GoogleError(`freeBusy answered ${res.status}`);
  type Calendar = { busy?: unknown; errors?: Array<{ reason?: unknown }> };
  const data = (await res.json().catch(() => null)) as { calendars?: Record<string, Calendar | undefined> } | null;
  const busy: Interval[] = [];
  for (const id of ids) {
    const cal = data?.calendars?.[id];
    if (cal?.errors?.length) throw new GoogleError(`freeBusy ${id}: ${cal.errors.map((e) => e?.reason).join(', ')}`);
    const blocks = cal?.busy;
    if (!Array.isArray(blocks)) throw new GoogleError(`freeBusy answer has no busy list for ${id}`);
    for (const block of blocks as Array<{ start?: unknown; end?: unknown } | null>) {
      const start = parseTime(block?.start);
      const end = parseTime(block?.end);
      if (Number.isNaN(start) || Number.isNaN(end)) throw new GoogleError(`freeBusy ${id}: unparseable busy time`);
      busy.push({ start, end });
    }
  }
  return busy;
}

/** Creates the event with a Meet link on `primary`; Google emails the invite to the guest (spec §5.3, R3, Phase 3). */
export async function createEvent(
  env: Env,
  booking: GoogleBooking,
  manageUrls?: ManageUrls,
): Promise<{ eventId: string; meetUrl: string | null }> {
  const call = findCallType(booking.type);
  if (!call) throw new Error(`createEvent: unknown call type ${booking.type}`);
  const res = await calendar(env, 'POST', '/calendars/primary/events?conferenceDataVersion=1&sendUpdates=all', {
    summary: `${booking.guest_name} × ${HOST.shortName} · ${call.name}`, // plain text: not escaped
    description: buildEventDescription(booking, manageUrls), // Google: "Can contain HTML" (CONTEXT §2 rule 8)
    start: { dateTime: new Date(booking.start_utc).toISOString() },
    end: { dateTime: new Date(booking.end_utc).toISOString() },
    attendees: buildAttendees(booking),
    conferenceData: { createRequest: { requestId: booking.public_id, conferenceSolutionKey: { type: 'hangoutsMeet' } } },
  });
  if (!res.ok) throw new GoogleError(`events.insert answered ${res.status}`);
  const data = (await res.json().catch(() => null)) as { id?: unknown; hangoutLink?: unknown } | null;
  if (typeof data?.id !== 'string') throw new GoogleError('events.insert answer has no event id');
  // The Meet link is created asynchronously and can be missing from this answer (C11: null).
  return { eventId: data.id, meetUrl: typeof data.hangoutLink === 'string' ? data.hangoutLink : null };
}

/** Moves an existing event to `[startUtc, endUtc]` and notifies attendees (keeps Meet link; DD-36, Phase 3). */
export async function updateEventTime(env: Env, eventId: string, startUtc: number, endUtc: number): Promise<void> {
  if (!eventId || eventId === '.' || eventId === '..') throw new Error('updateEventTime: empty or dot-segment event id');
  if (!Number.isFinite(startUtc) || !Number.isFinite(endUtc) || endUtc <= startUtc) {
    throw new RangeError('updateEventTime: invalid start/end times');
  }
  const res = await calendar(env, 'PATCH', `/calendars/primary/events/${encodeURIComponent(eventId)}?sendUpdates=all`, {
    start: { dateTime: new Date(startUtc).toISOString() },
    end: { dateTime: new Date(endUtc).toISOString() },
  });
  if (!res.ok) throw new GoogleError(`events.patch answered ${res.status}`);
}

/** Deletes the event and emails the guest; an event already gone (404, 410) counts as deleted (R8). */
export async function deleteEvent(env: Env, eventId: string): Promise<void> {
  // An empty id would address the events collection, and '.' or '..' (kept by encodeURIComponent, resolved
  // as dot segments by the URL parser) the collection or the calendar: their 404 would read as "deleted".
  if (!eventId || eventId === '.' || eventId === '..') throw new Error('deleteEvent: empty or dot-segment event id');
  const res = await calendar(env, 'DELETE', `/calendars/primary/events/${encodeURIComponent(eventId)}?sendUpdates=all`);
  if (!res.ok && res.status !== 404 && res.status !== 410) throw new GoogleError(`events.delete answered ${res.status}`);
}

/** Input for creating a host-private opaque busy block event on Google Calendar `primary` (DD-45, Phase 6). */
export interface BusyEventInput {
  publicId: string;
  eventId?: string;
  title: string;
  startUtc: number;
  endUtc: number;
  recurrenceRule?: string | null;
}

const GCAL_BASE32HEX_ID_RE = /^[a-v0-9]{5,1024}$/;

/** Canonicalizes a single `RRULE:...` line for exact semantic equivalence comparison during 409 reconciliation. */
function normalizeRruleForCompare(raw: string): string | null {
  const trimmed = raw.trim();
  if (!/^RRULE:/i.test(trimmed)) return null;
  const body = trimmed.slice(6);
  if (!body) return null;
  const parts: string[] = [];
  for (const segment of body.split(';')) {
    const eq = segment.indexOf('=');
    if (eq <= 0 || eq === segment.length - 1) return null;
    const key = segment.slice(0, eq).trim().toUpperCase();
    let val = segment.slice(eq + 1).trim().toUpperCase();
    if (!key || !val) return null;
    if (key === 'BYDAY') {
      val = val
        .split(',')
        .map((d) => d.trim())
        .filter(Boolean)
        .sort()
        .join(',');
    }
    parts.push(`${key}=${val}`);
  }
  parts.sort();
  return `RRULE:${parts.join(';')}`;
}

/** Verifies an existing Google Calendar event strictly matches our expected opaque private busy block payload. */
function matchesBusyEventPayload(raw: unknown, input: BusyEventInput & { eventId: string }): boolean {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return false;
  const data = raw as {
    id?: unknown;
    status?: unknown;
    summary?: unknown;
    transparency?: unknown;
    visibility?: unknown;
    attendees?: unknown;
    conferenceData?: unknown;
    hangoutLink?: unknown;
    start?: { date?: unknown; dateTime?: unknown; timeZone?: unknown };
    end?: { date?: unknown; dateTime?: unknown; timeZone?: unknown };
    recurrence?: unknown;
    extendedProperties?: { private?: { meetsBusyBlockId?: unknown } };
  };
  if (typeof data.id !== 'string' || data.id !== input.eventId) return false;
  if (data.status === 'cancelled') return false;
  if (data.extendedProperties?.private?.meetsBusyBlockId !== input.publicId) return false;
  if (typeof data.summary !== 'string' || data.summary !== input.title) return false;
  if (data.start?.date !== undefined || data.end?.date !== undefined) return false;
  const actualStart = parseTime(data.start?.dateTime);
  const actualEnd = parseTime(data.end?.dateTime);
  if (actualStart === null || actualStart !== input.startUtc) return false;
  if (actualEnd === null || actualEnd !== input.endUtc) return false;
  // Google Calendar defaults transparency to 'opaque' when omitted; reject 'transparent' or unknown values.
  if (data.transparency !== undefined && data.transparency !== 'opaque') return false;
  // Busy block titles are strictly private (DD-45): require explicit visibility='private' and no guests/Meet links.
  if (data.visibility !== 'private') return false;
  if (data.attendees !== undefined && (!Array.isArray(data.attendees) || data.attendees.length > 0)) return false;
  if (data.conferenceData !== undefined && data.conferenceData !== null) return false;
  if (data.hangoutLink !== undefined && data.hangoutLink !== null && data.hangoutLink !== '') return false;

  const normalizedRule = input.recurrenceRule?.trim().replace(/^RRULE:/i, '') || '';
  const expectedRrule = normalizedRule ? normalizeRruleForCompare(`RRULE:${normalizedRule}`) : null;
  if (!expectedRrule) {
    if (data.recurrence !== undefined && (!Array.isArray(data.recurrence) || data.recurrence.length > 0)) {
      return false;
    }
  } else {
    if (!Array.isArray(data.recurrence) || data.recurrence.length !== 1 || typeof data.recurrence[0] !== 'string') {
      return false;
    }
    if (normalizeRruleForCompare(data.recurrence[0]) !== expectedRrule) return false;
    if (data.start?.timeZone !== undefined && data.start.timeZone !== HOST_TIME_ZONE) return false;
    if (data.end?.timeZone !== undefined && data.end.timeZone !== HOST_TIME_ZONE) return false;
  }
  return true;
}

/**
 * Derives a deterministic Google Calendar v3 compatible event id (RFC 2938 base32hex `[a-v0-9]`, 34 chars)
 * from a busy block's `publicId`, enabling safe retry reconciliation on ambiguous network/5xx failures.
 */
export async function busyEventIdFor(publicId: string): Promise<string> {
  const hex = await sha256Hex(`meets-busy:${publicId}`);
  return `mb${hex.slice(0, 32)}`;
}

/**
 * Read-only GET reconciliation for an existing deterministic busy event (used on 409 conflicts and elapsed-reservation
 * retries so historical events are never newly inserted). Throws `GoogleError` on network/HTTP/JSON/mismatch failures.
 */
export async function reconcileExistingBusyEvent(
  env: Env,
  input: BusyEventInput & { eventId: string },
): Promise<'found' | 'gone'> {
  if (!GCAL_BASE32HEX_ID_RE.test(input.eventId)) {
    throw new RangeError('reconcileExistingBusyEvent: eventId must be 5–1024 base32hex chars [a-v0-9]');
  }
  const existing = await calendar(env, 'GET', `/calendars/primary/events/${encodeURIComponent(input.eventId)}`);
  if (existing.status === 404 || existing.status === 410) return 'gone';
  if (!existing.ok) throw new GoogleError(`events.get reconcile answered ${existing.status}`);
  let raw: unknown;
  try {
    raw = await existing.json();
  } catch {
    throw new GoogleError('events.get reconcile returned invalid JSON');
  }
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) {
    throw new GoogleError('events.get reconcile returned malformed payload');
  }
  if ((raw as { status?: unknown }).status === 'cancelled') return 'gone';
  if (matchesBusyEventPayload(raw, input)) return 'found';
  throw new GoogleError('events.get reconcile did not match this busy block');
}

/**
 * Creates a host-only opaque private event on `primary` (`sendUpdates=none`, `visibility: 'private'`, no attendees,
 * no Meet link; DD-45). Supports deterministic client-generated `eventId` with strict HTTP 409 reconciliation via GET
 * so retries after ambiguous failures never leave orphaned duplicate events or accept incompatible events.
 */
export async function createBusyEvent(env: Env, input: BusyEventInput): Promise<{ eventId: string }> {
  if (!Number.isFinite(input.startUtc) || !Number.isFinite(input.endUtc) || input.endUtc <= input.startUtc) {
    throw new RangeError('createBusyEvent: invalid start/end times');
  }
  if (input.eventId !== undefined && !GCAL_BASE32HEX_ID_RE.test(input.eventId)) {
    throw new RangeError('createBusyEvent: eventId must be 5–1024 base32hex chars [a-v0-9]');
  }
  const normalizedRule = input.recurrenceRule?.trim().replace(/^RRULE:/i, '') || '';
  const body: Record<string, unknown> = {
    ...(input.eventId ? { id: input.eventId } : {}),
    summary: input.title,
    start: { dateTime: new Date(input.startUtc).toISOString(), timeZone: HOST_TIME_ZONE },
    end: { dateTime: new Date(input.endUtc).toISOString(), timeZone: HOST_TIME_ZONE },
    transparency: 'opaque',
    visibility: 'private',
    ...(normalizedRule ? { recurrence: [`RRULE:${normalizedRule}`] } : {}),
    extendedProperties: { private: { meetsBusyBlockId: input.publicId } },
  };
  const res = await calendar(env, 'POST', '/calendars/primary/events?sendUpdates=none', body);
  if (res.status === 409 && input.eventId) {
    const reconciled = await reconcileExistingBusyEvent(env, { ...input, eventId: input.eventId });
    if (reconciled === 'found') return { eventId: input.eventId };
    throw new GoogleError('events.insert 409 conflict did not match this busy block');
  }
  if (!res.ok) throw new GoogleError(`events.insert answered ${res.status}`);
  const data = (await res.json().catch(() => null)) as { id?: unknown } | null;
  if (typeof data?.id !== 'string' || !data.id) throw new GoogleError('events.insert answer has no event id');
  return { eventId: data.id };
}

/** Deletes a host busy event without sending emails; 404/410 count as already deleted (DD-45, Phase 6). */
export async function deleteBusyEvent(env: Env, eventId: string): Promise<void> {
  if (!eventId || eventId === '.' || eventId === '..') throw new Error('deleteBusyEvent: empty or dot-segment event id');
  const res = await calendar(env, 'DELETE', `/calendars/primary/events/${encodeURIComponent(eventId)}?sendUpdates=none`);
  if (!res.ok && res.status !== 404 && res.status !== 410) throw new GoogleError(`events.delete answered ${res.status}`);
}

/**
 * Verifies ownership (`extendedProperties.private.meetsBusyBlockId === expectedPublicId`) via GET before deleting
 * an unactivated reservation event. Throws `GoogleError` on unreadable/unverifiable responses so recovery state is
 * never discarded; returns `'mismatch'` ONLY when a verifiable different ownership marker is present.
 */
export async function deleteOwnedBusyEvent(
  env: Env,
  eventId: string,
  expectedPublicId: string,
): Promise<'deleted' | 'gone' | 'mismatch'> {
  if (!eventId || eventId === '.' || eventId === '..') throw new Error('deleteOwnedBusyEvent: empty or dot-segment event id');
  const existing = await calendar(env, 'GET', `/calendars/primary/events/${encodeURIComponent(eventId)}`);
  if (existing.status === 404 || existing.status === 410) return 'gone';
  if (!existing.ok) throw new GoogleError(`events.get ownership check answered ${existing.status}`);
  let raw: unknown;
  try {
    raw = await existing.json();
  } catch {
    throw new GoogleError('events.get ownership check returned invalid JSON');
  }
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) {
    throw new GoogleError('events.get ownership check returned malformed payload');
  }
  const data = raw as {
    id?: unknown;
    status?: unknown;
    extendedProperties?: { private?: { meetsBusyBlockId?: unknown } };
  };
  if (typeof data.id !== 'string' || data.id !== eventId) {
    throw new GoogleError('events.get ownership check returned unexpected event id');
  }
  if (data.status === 'cancelled') return 'gone';
  const ownerId = data.extendedProperties?.private?.meetsBusyBlockId;
  if (typeof ownerId !== 'string' || ownerId.length === 0) {
    throw new GoogleError('events.get ownership check missing verifiable ownership marker');
  }
  if (ownerId !== expectedPublicId) return 'mismatch';
  await deleteBusyEvent(env, eventId);
  return 'deleted';
}

/** Live presence of a Google Calendar event on `primary` for external-deletion reconciliation (DD-48). */
export type EventPresence = 'active' | 'cancelled';

/**
 * Checks whether a single Google Calendar event on `primary` still exists and is not cancelled (DD-48).
 * - HTTP 404 or 410, or JSON `{ id: eventId, status: 'cancelled' }` -> `'cancelled'`.
 * - HTTP 200 with matching `id === eventId` and `status` in `('confirmed', 'tentative')` -> `'active'`.
 * - Throws `GoogleError` on network/HTTP/JSON/id/status anomalies so callers fail closed and never falsely
 *   cancel a live booking or busy block during a Google outage.
 */
export async function getEventPresence(env: Env, eventId: string): Promise<EventPresence> {
  if (!eventId || eventId === '.' || eventId === '..') {
    throw new Error('getEventPresence: empty or dot-segment event id');
  }
  const res = await calendar(
    env,
    'GET',
    `/calendars/primary/events/${encodeURIComponent(eventId)}?fields=id,status`,
  );
  if (res.status === 404 || res.status === 410) return 'cancelled';
  if (!res.ok) throw new GoogleError(`events.get presence answered ${res.status}`);
  let raw: unknown;
  try {
    raw = await res.json();
  } catch {
    throw new GoogleError('events.get presence returned invalid JSON');
  }
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) {
    throw new GoogleError('events.get presence returned malformed payload');
  }
  const data = raw as { id?: unknown; status?: unknown };
  if (typeof data.id !== 'string' || data.id !== eventId) {
    throw new GoogleError('events.get presence returned unexpected event id');
  }
  if (data.status === 'cancelled') return 'cancelled';
  if (data.status === 'confirmed' || data.status === 'tentative') return 'active';
  throw new GoogleError('events.get presence returned unexpected event status');
}

/** One opaque (busy) calendar event overlapping a host day, for private owner Telegram display only. */
export interface CalendarBusyEvent {
  start: number;
  end: number;
  summary: string;
  eventId?: string;
  recurringEventId?: string;
  htmlLink?: string;
}

function safeCalendarHtmlLink(raw: unknown): string | undefined {
  if (typeof raw !== 'string') return undefined;
  const trimmed = raw.trim();
  if (!trimmed) return undefined;
  try {
    const u = new URL(trimmed);
    if (u.protocol === 'https:' && (u.hostname === 'calendar.google.com' || u.hostname === 'www.google.com')) {
      return u.toString();
    }
  } catch {}
  return undefined;
}

/**
 * Best-effort lists opaque (busy) events overlapping `[fromMs, toMs)` across `GOOGLE_CALENDAR_IDS` for
 * private owner-only display in Telegram `/busy` and Mini App timeline. Each calendar fails open
 * individually so a secondary calendar sharing free/busy only never breaks titles from `primary` or others.
 */
export async function listDayBusyEvents(env: Env, fromMs: number, toMs: number): Promise<CalendarBusyEvent[]> {
  const ids = env.GOOGLE_CALENDAR_IDS.split(',')
    .map((id) => id.trim())
    .filter((id) => Boolean(id) && id !== '.' && id !== '..');
  if (!ids.length) return [];
  // Warm access token once before parallel per-calendar requests so cold isolates never duplicate OAuth refreshes.
  try {
    await getAccessToken(env);
  } catch {
    return [];
  }
  const params = new URLSearchParams({
    singleEvents: 'true',
    orderBy: 'startTime',
    timeMin: new Date(fromMs).toISOString(),
    timeMax: new Date(toMs).toISOString(),
    maxResults: '50',
    fields: 'items(id,recurringEventId,htmlLink,summary,start,end,status,transparency,attendees(self,responseStatus))',
  });
  const perCalendar = await Promise.all(
    ids.map(async (id): Promise<CalendarBusyEvent[]> => {
      try {
        const res = await calendar(env, 'GET', `/calendars/${encodeURIComponent(id)}/events?${params.toString()}`);
        if (!res.ok) return [];
        const data = (await res.json().catch(() => null)) as {
          items?: Array<{
            id?: unknown;
            recurringEventId?: unknown;
            htmlLink?: unknown;
            summary?: unknown;
            status?: unknown;
            transparency?: unknown;
            start?: { dateTime?: unknown; date?: unknown };
            end?: { dateTime?: unknown; date?: unknown };
            attendees?: Array<{ self?: unknown; responseStatus?: unknown }>;
          }>;
        } | null;
        if (!Array.isArray(data?.items)) return [];
        const events: CalendarBusyEvent[] = [];
        for (const item of data.items) {
          if (!item || typeof item !== 'object') continue;
          if (item.status === 'cancelled') continue;
          if (item.transparency === 'transparent') continue;
          if (
            Array.isArray(item.attendees) &&
            item.attendees.some((a) => a?.self === true && a?.responseStatus === 'declined')
          ) {
            continue;
          }
          let start = NaN;
          let end = NaN;
          if (typeof item.start?.dateTime === 'string' && typeof item.end?.dateTime === 'string') {
            start = Date.parse(item.start.dateTime);
            end = Date.parse(item.end.dateTime);
          } else if (
            typeof item.start?.date === 'string' &&
            typeof item.end?.date === 'string' &&
            isRealDate(item.start.date) &&
            isRealDate(item.end.date)
          ) {
            start = hostTimeToMs(item.start.date, 0);
            end = hostTimeToMs(item.end.date, 0);
          }
          if (!Number.isFinite(start) || !Number.isFinite(end) || end <= start) continue;
          if (start >= toMs || end <= fromMs) continue;
          const summary = typeof item.summary === 'string' ? clean(item.summary).replace(/\s+/g, ' ').trim() : '';
          if (!summary) continue;
          const ev: CalendarBusyEvent = { start, end, summary };
          if (typeof item.id === 'string' && item.id) ev.eventId = item.id;
          if (typeof item.recurringEventId === 'string' && item.recurringEventId) {
            ev.recurringEventId = item.recurringEventId;
          }
          const link = safeCalendarHtmlLink(item.htmlLink);
          if (link) ev.htmlLink = link;
          events.push(ev);
        }
        return events;
      } catch {
        return [];
      }
    }),
  );
  return perCalendar.flat();
}

const real = {
  getBusy,
  listDayBusyEvents,
  createEvent,
  updateEventTime,
  deleteEvent,
  getEventPresence,
  createBusyEvent,
  reconcileExistingBusyEvent,
  deleteBusyEvent,
  deleteOwnedBusyEvent,
};

/** The DEV_MODE fake on localhost (C5), else the real client (R2). */
export function googleFor(env: Env, request: Request): typeof real {
  return isDev(env, request) ? fake : real;
}
