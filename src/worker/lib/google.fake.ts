// DEV_MODE stand-in for google.ts: reads busy blocks from dev/fake-busy.json relative to now,
// and records created/patched/deleted events in dev_outbox. No network, no logs.
import fakeBusy from '../../../dev/fake-busy.json';
import type { Env } from './env';
import { buildAttendees, buildEventDescription, type GoogleBooking, type ManageUrls } from './google-event';
import { MINUTE_MS } from './time';

export async function getBusy(_env: Env, fromMs: number, toMs: number): Promise<Array<{ start: number; end: number }>> {
  const now = Date.now();
  return fakeBusy
    .map(({ startInMinutes, durationMinutes }) => {
      const start = now + startInMinutes * MINUTE_MS;
      return { start, end: start + durationMinutes * MINUTE_MS };
    })
    .filter((block) => block.start < toMs && block.end > fromMs);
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
