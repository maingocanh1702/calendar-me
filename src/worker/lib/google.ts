// Google Calendar client for the Worker (spec §5.3; DD-02, DD-13, DD-17; C11): an access token from the
// owner's refresh token, free/busy over GOOGLE_CALENDAR_IDS, Meet events on `primary`. Contract details:
// docs/autopilot/notes/L3/READINESS.md R1–R8. Fails closed, never "free"; no error message carries a
// token or a secret (status codes, calendar ids and Google reason codes only).
import { CALL_LANGUAGES, CALL_TYPES, HOST, languageName } from '../../data/meet';
import { isDev, type Env } from './env';
import * as fake from './google.fake';

/** Google refused or could not be reached; callers keep their state (e.g. the booking stays pending, spec §4). */
export class GoogleError extends Error {}

/** The refresh token or the client credentials no longer work: only the owner can fix it (DD-17, DD-22). */
export class GoogleAuthError extends GoogleError {}

/** The `bookings` columns (spec §5.2) the event needs, so a D1 row can be passed as is (R1). */
export type GoogleBooking = {
  public_id: string;
  type: number;
  start_utc: number;
  end_utc: number;
  guest_name: string;
  guest_email: string;
  language: string;
  topic: string;
  link: string | null;
};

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

const HTML_ESCAPES: Record<string, string> = { '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' };
const escapeHtml = (text: string) => text.replace(/[&<>"']/g, (c) => HTML_ESCAPES[c]);

/** Creates the event with a Meet link on `primary`; Google emails the invite to the guest (spec §5.3, R3). */
export async function createEvent(env: Env, booking: GoogleBooking): Promise<{ eventId: string; meetUrl: string | null }> {
  const call = CALL_TYPES.find((t) => t.minutes === booking.type);
  if (!call) throw new Error(`createEvent: unknown call type ${booking.type}`);
  const lines = [`Topic: ${booking.topic}`];
  if (CALL_LANGUAGES.length > 1) lines.push(`Language: ${languageName(booking.language)}`);
  if (booking.link) lines.push(`Link: ${booking.link}`);
  const res = await calendar(env, 'POST', '/calendars/primary/events?conferenceDataVersion=1&sendUpdates=all', {
    summary: `${booking.guest_name} × ${HOST.shortName} · ${call.name}`, // plain text: not escaped
    description: escapeHtml(lines.join('\n')), // Google: "Can contain HTML" (CONTEXT §2 rule 8)
    start: { dateTime: new Date(booking.start_utc).toISOString() },
    end: { dateTime: new Date(booking.end_utc).toISOString() },
    attendees: [{ email: booking.guest_email }],
    conferenceData: { createRequest: { requestId: booking.public_id, conferenceSolutionKey: { type: 'hangoutsMeet' } } },
  });
  if (!res.ok) throw new GoogleError(`events.insert answered ${res.status}`);
  const data = (await res.json().catch(() => null)) as { id?: unknown; hangoutLink?: unknown } | null;
  if (typeof data?.id !== 'string') throw new GoogleError('events.insert answer has no event id');
  // The Meet link is created asynchronously and can be missing from this answer (C11: null).
  return { eventId: data.id, meetUrl: typeof data.hangoutLink === 'string' ? data.hangoutLink : null };
}

/** Deletes the event and emails the guest; an event already gone (404, 410) counts as deleted (R8). */
export async function deleteEvent(env: Env, eventId: string): Promise<void> {
  // An empty id would address the events collection, and '.' or '..' (kept by encodeURIComponent, resolved
  // as dot segments by the URL parser) the collection or the calendar: their 404 would read as "deleted".
  if (!eventId || eventId === '.' || eventId === '..') throw new Error('deleteEvent: empty or dot-segment event id');
  const res = await calendar(env, 'DELETE', `/calendars/primary/events/${encodeURIComponent(eventId)}?sendUpdates=all`);
  if (!res.ok && res.status !== 404 && res.status !== 410) throw new GoogleError(`events.delete answered ${res.status}`);
}

const real = { getBusy, createEvent, deleteEvent };

/** The DEV_MODE fake on localhost (C5), else the real client (R2). */
export function googleFor(env: Env, request: Request): typeof real {
  return isDev(env, request) ? fake : real;
}
