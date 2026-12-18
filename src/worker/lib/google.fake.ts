// DEV_MODE stand-in for google.ts: reads busy blocks from dev/fake-busy.json relative to now,
// and records created/deleted events in dev_outbox. No network, no logs.
import fakeBusy from '../../../dev/fake-busy.json';
import type { Env } from './env';
import type { GoogleBooking } from './google';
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

export async function createEvent(env: Env, booking: GoogleBooking): Promise<{ eventId: string; meetUrl: string | null }> {
  const eventId = `dev-${booking.public_id}`;
  await record(env, 'google.create', { eventId, publicId: booking.public_id });
  return { eventId, meetUrl: 'https://meet.google.com/dev-xxxx' };
}

export async function deleteEvent(env: Env, eventId: string): Promise<void> {
  await record(env, 'google.delete', { eventId });
}
