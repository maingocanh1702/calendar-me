// DEV_MODE stand-in for google.ts (C5, READINESS R7, Phase 3, DD-45), same signatures: busy blocks from
// meet/dev/fake-busy.json relative to now plus active D1 `busy_blocks`, create/patch/delete recorded in dev_outbox.
import fakeBusy from '../../../dev/fake-busy.json';
import { expandBusyOccurrences } from './busy-rules';
import { listAllActiveBusyBlocks } from './db';
import type { Env } from './env';
import type { BusyEventInput, CalendarBusyEvent, EventPresence } from './google';
import { buildAttendees, buildEventDescription, type GoogleBooking, type ManageUrls } from './google-event';
import { MINUTE_MS } from './time';

const isMissingBusyTableError = (error: unknown): boolean =>
  error instanceof Error && /no such table:\s*busy_blocks/i.test(error.message);

export async function getBusy(env: Env, fromMs: number, toMs: number): Promise<Array<{ start: number; end: number }>> {
  const now = Date.now();
  const intervals = fakeBusy
    .map(({ startInMinutes, durationMinutes }) => {
      const start = now + startInMinutes * MINUTE_MS;
      return { start, end: start + durationMinutes * MINUTE_MS };
    })
    .filter((block) => block.start < toMs && block.end > fromMs);
  let blocks;
  try {
    blocks = await listAllActiveBusyBlocks(env.DB, fromMs);
  } catch (error) {
    if (isMissingBusyTableError(error)) return intervals;
    throw error;
  }
  for (const block of blocks) {
    for (const occ of expandBusyOccurrences(block, fromMs, toMs)) {
      intervals.push(occ);
    }
  }
  return intervals;
}

export async function listDayBusyEvents(env: Env, fromMs: number, toMs: number): Promise<CalendarBusyEvent[]> {
  const now = Date.now();
  const events: CalendarBusyEvent[] = fakeBusy
    .map(({ startInMinutes, durationMinutes }) => {
      const start = now + startInMinutes * MINUTE_MS;
      return { start, end: start + durationMinutes * MINUTE_MS, summary: 'Calendar event' };
    })
    .filter((block) => block.start < toMs && block.end > fromMs);
  let blocks;
  try {
    blocks = await listAllActiveBusyBlocks(env.DB, fromMs);
  } catch (error) {
    if (isMissingBusyTableError(error)) return events;
    throw error;
  }
  for (const block of blocks) {
    for (const occ of expandBusyOccurrences(block, fromMs, toMs)) {
      events.push({ start: occ.start, end: occ.end, summary: block.title });
    }
  }
  return events;
}

const record = (env: Env, kind: string, payload: object) =>
  env.DB.prepare('INSERT INTO dev_outbox (kind, payload, created_at) VALUES (?, ?, ?)')
    .bind(kind, JSON.stringify(payload), Date.now())
    .run();

export async function createEvent(
  env: Env,
  booking: GoogleBooking,
  manageUrls?: ManageUrls,
): Promise<{ eventId: string; meetUrl: string | null }> {
  const eventId = `dev-${booking.public_id}`;
  const payload: Record<string, unknown> = { eventId, publicId: booking.public_id };
  if (manageUrls) payload.description = buildEventDescription(booking, manageUrls);
  const attendees = buildAttendees(booking);
  if (attendees.length > 1) payload.attendees = attendees;
  await record(env, 'google.create', payload);
  return { eventId, meetUrl: 'https://meet.google.com/dev-xxxx' };
}

export async function updateEventTime(env: Env, eventId: string, startUtc: number, endUtc: number): Promise<void> {
  if (!eventId || eventId === '.' || eventId === '..') throw new Error('updateEventTime: empty or dot-segment event id');
  if (!Number.isFinite(startUtc) || !Number.isFinite(endUtc) || endUtc <= startUtc) {
    throw new RangeError('updateEventTime: invalid start/end times');
  }
  await record(env, 'google.patch', {
    eventId,
    start: new Date(startUtc).toISOString(),
    end: new Date(endUtc).toISOString(),
  });
}

export async function deleteEvent(env: Env, eventId: string): Promise<void> {
  await record(env, 'google.delete', { eventId });
}

export async function getEventPresence(env: Env, eventId: string): Promise<EventPresence> {
  if (!eventId || eventId === '.' || eventId === '..') {
    throw new Error('getEventPresence: empty or dot-segment event id');
  }
  const { results } = await env.DB.prepare(
    `SELECT kind, payload FROM dev_outbox
      WHERE kind IN ('google.create', 'google.delete', 'google.busy.create', 'google.busy.delete')
      ORDER BY id DESC`,
  ).all<{ kind: string; payload: string }>();
  for (const row of results) {
    let parsed: { eventId?: unknown } | null = null;
    try {
      parsed = JSON.parse(row.payload) as { eventId?: unknown };
    } catch {
      continue;
    }
    if (parsed?.eventId !== eventId) continue;
    return row.kind === 'google.delete' || row.kind === 'google.busy.delete' ? 'cancelled' : 'active';
  }
  return 'active';
}

export async function createBusyEvent(env: Env, input: BusyEventInput): Promise<{ eventId: string }> {
  if (!Number.isFinite(input.startUtc) || !Number.isFinite(input.endUtc) || input.endUtc <= input.startUtc) {
    throw new RangeError('createBusyEvent: invalid start/end times');
  }
  const eventId = input.eventId ?? `dev-busy-${input.publicId}`;
  const payload: Record<string, unknown> = {
    eventId,
    publicId: input.publicId,
    start: new Date(input.startUtc).toISOString(),
    end: new Date(input.endUtc).toISOString(),
    visibility: 'private',
  };
  if (input.recurrenceRule) payload.recurrenceRule = input.recurrenceRule;
  await record(env, 'google.busy.create', payload);
  return { eventId };
}

export async function reconcileExistingBusyEvent(
  env: Env,
  input: BusyEventInput & { eventId: string },
): Promise<'found' | 'gone'> {
  const { results } = await env.DB.prepare(
    `SELECT kind, payload FROM dev_outbox WHERE kind IN ('google.busy.create', 'google.busy.delete') ORDER BY id DESC`,
  ).all<{ kind: string; payload: string }>();
  for (const row of results) {
    const parsed = JSON.parse(row.payload) as { eventId?: string };
    if (parsed.eventId !== input.eventId) continue;
    return row.kind === 'google.busy.create' ? 'found' : 'gone';
  }
  return 'gone';
}

export async function deleteBusyEvent(env: Env, eventId: string): Promise<void> {
  if (!eventId || eventId === '.' || eventId === '..') throw new Error('deleteBusyEvent: empty or dot-segment event id');
  await record(env, 'google.busy.delete', { eventId });
}

export async function deleteOwnedBusyEvent(
  env: Env,
  eventId: string,
  _expectedPublicId: string,
): Promise<'deleted' | 'gone' | 'mismatch'> {
  if (!eventId || eventId === '.' || eventId === '..') throw new Error('deleteOwnedBusyEvent: empty or dot-segment event id');
  await record(env, 'google.busy.delete', { eventId });
  return 'deleted';
}
