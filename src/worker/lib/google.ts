// Google Calendar client for the Worker: an access token from the owner's refresh token,
// free/busy over GOOGLE_CALENDAR_IDS, and Meet events on `primary`. Fails closed, never "free";
// no error message carries a token or a secret (status codes, calendar ids and reason codes only).
import { findCallType, HOST } from '../../data/meet';
import { isDev, type Env } from './env';
import { buildAttendees, buildEventDescription, type GoogleBooking, type ManageUrls } from './google-event';
import * as fake from './google.fake';

export { buildAttendees, buildEventDescription, parseExtraGuests, type GoogleBooking, type ManageUrls } from './google-event';

/** Google refused or could not be reached; callers keep their state (e.g. the booking stays pending). */
export class GoogleError extends Error {}

/** The refresh token or the client credentials no longer work: only the owner can fix it. */
export class GoogleAuthError extends GoogleError {}

type Interval = { start: number; end: number };

const TOKEN_URL = 'https://oauth2.googleapis.com/token';
const CALENDAR_API = 'https://www.googleapis.com/calendar/v3';
const AUTH_EXPIRED = 'Google authorization expired — owner must re-run google:auth';
const EXPIRY_MARGIN_MS = 60_000;

// Access-token cache for the isolate lifetime.
let cached: { token: string; until: number } | undefined;

async function send(url: string, init: RequestInit): Promise<Response> {
  try {
    return await fetch(url, init);
  } catch (cause) {
    throw new GoogleError('Google request failed', { cause });
  }
}

/** A valid access token: cached until 60 s before it expires, refreshed with the owner's refresh token. */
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

/** Busy intervals (unix ms, unsorted, may overlap) of every calendar in GOOGLE_CALENDAR_IDS. */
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

/** Creates the event with a Meet link on `primary`; Google emails the invite to the guest(s). */
export async function createEvent(
  env: Env,
  booking: GoogleBooking,
  manageUrls?: ManageUrls,
): Promise<{ eventId: string; meetUrl: string | null }> {
  const call = findCallType(booking.type);
  if (!call) throw new Error(`createEvent: unknown call type ${booking.type}`);
  const res = await calendar(env, 'POST', '/calendars/primary/events?conferenceDataVersion=1&sendUpdates=all', {
    summary: `${booking.guest_name} × ${HOST.shortName} · ${call.name}`, // plain text: not escaped
    description: buildEventDescription(booking, manageUrls), // Google: "Can contain HTML"
    start: { dateTime: new Date(booking.start_utc).toISOString() },
    end: { dateTime: new Date(booking.end_utc).toISOString() },
    attendees: buildAttendees(booking),
    conferenceData: { createRequest: { requestId: booking.public_id, conferenceSolutionKey: { type: 'hangoutsMeet' } } },
  });
  if (!res.ok) throw new GoogleError(`events.insert answered ${res.status}`);
  const data = (await res.json().catch(() => null)) as { id?: unknown; hangoutLink?: unknown } | null;
  if (typeof data?.id !== 'string') throw new GoogleError('events.insert answer has no event id');
  return { eventId: data.id, meetUrl: typeof data.hangoutLink === 'string' ? data.hangoutLink : null };
}

/** Moves an existing event to `[startUtc, endUtc]` and notifies attendees (keeps Meet link). */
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

/** Deletes the event and emails the guest; an event already gone (404, 410) counts as deleted. */
export async function deleteEvent(env: Env, eventId: string): Promise<void> {
  if (!eventId || eventId === '.' || eventId === '..') throw new Error('deleteEvent: empty or dot-segment event id');
  const res = await calendar(env, 'DELETE', `/calendars/primary/events/${encodeURIComponent(eventId)}?sendUpdates=all`);
  if (!res.ok && res.status !== 404 && res.status !== 410) throw new GoogleError(`events.delete answered ${res.status}`);
}

const real = { getBusy, createEvent, updateEventTime, deleteEvent };

/** The DEV_MODE fake on localhost, else the real client. */
export function googleFor(env: Env, request: Request): typeof real {
  return isDev(env, request) ? fake : real;
}
