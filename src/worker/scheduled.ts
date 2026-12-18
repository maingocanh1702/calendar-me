// The 15-minute cron job:
// (a) expire due pending requests,
// (b) retry request messages that never reached Telegram,
// (c) send one host pre-call Telegram brief for confirmed calls starting within the lookahead window (claimed before send, no retry),
// (d) prune booking, dev_outbox, and unreferenced invite_links rows older than the retention period (capped at RUN_CAP per run).
// Every step and row has its own catch so one failure never stops the rest and a run never rejects.
import { PRECALL_WINDOW_MS, RETENTION_MS } from '../data/meet';
import {
  claimDecision,
  claimHostBrief,
  expireDue,
  pruneOldBookings,
  pruneOldDevOutbox,
  pruneOldInviteLinks,
  releaseDecision,
  unsentPending,
  upcomingForBrief,
  type BookingRow,
} from './lib/db';
import type { Env } from './lib/env';
import { expiredEmail, sendMail } from './lib/mail';
import { sendMail as sendDevMail } from './lib/mail.fake';
import { errorName } from './lib/security';
import { devTelegram, editStatus, notifyNew, sendPreCallBrief } from './lib/telegram';

export const RUN_CAP = 50; // rows per run, expiry first
const RETRY_AFTER_MS = 60_000; // a younger request can still be in its own first send

async function attempt(row: BookingRow, what: string, step: () => Promise<void>) {
  try {
    await step();
  } catch (error) {
    console.error(`cron ${row.public_id}: ${what} failed (${errorName(error)})`);
  }
}

export async function runCron(env: Env): Promise<void> {
  const now = Date.now();
  // No request host to check: DEV_MODE alone picks the fakes, which only write dev_outbox.
  const dev = env.DEV_MODE === '1';
  const tg = dev ? devTelegram : { notifyNew, editStatus, sendPreCallBrief };
  const tgReady = Boolean(env.TELEGRAM_CHAT_ID && (dev || env.TELEGRAM_BOT_TOKEN));
  const send = dev ? sendDevMail : sendMail;

  // (a) Expire due pending requests first so the slot is always released, then email and edit Telegram.
  let expired: BookingRow[] = [];
  try {
    expired = await expireDue(env.DB, now, RUN_CAP);
  } catch (error) {
    console.error(`cron: expiry failed (${errorName(error)})`);
  }
  for (const row of expired) {
    await attempt(row, 'expired email', () => send(env, { to: row.guest_email, ...expiredEmail(row, `${env.SITE_URL}/`) }));
    await attempt(row, 'telegram edit', () => tg.editStatus(env, row, 'expired'));
  }

  // (b) Retry pending requests whose Telegram message was never stored.
  let unsent: BookingRow[] = [];
  try {
    unsent = await unsentPending(env.DB, now, RETRY_AFTER_MS, RUN_CAP - expired.length);
  } catch (error) {
    console.error(`cron: retry failed (${errorName(error)})`);
  }
  for (const row of unsent) {
    await attempt(row, 'telegram retry', async () => {
      const at = Date.now();
      const claimed = await claimDecision(env.DB, row.public_id, at);
      if (!claimed) return;
      try {
        if (claimed.tg_message_id == null && claimed.expires_at > at) await tg.notifyNew(env, claimed);
      } finally {
        await releaseDecision(env.DB, claimed);
      }
    });
  }

  // (c) Host pre-call Telegram brief for confirmed calls starting within (now, now + PRECALL_WINDOW_MS].
  // Atomic claim BEFORE sending guarantees at most one brief per booking; a send failure is not retried.
  let briefsSent = 0;
  if (tgReady) {
    const briefNow = Date.now();
    let upcoming: BookingRow[] = [];
    try {
      upcoming = await upcomingForBrief(env.DB, briefNow, PRECALL_WINDOW_MS, RUN_CAP);
    } catch (error) {
      console.error(`cron: pre-call brief query failed (${errorName(error)})`);
    }
    for (const row of upcoming) {
      await attempt(row, 'pre-call brief', async () => {
        const at = Date.now();
        const claimed = await claimHostBrief(env.DB, row.id, at, PRECALL_WINDOW_MS);
        if (!claimed) return;
        await tg.sendPreCallBrief(env, claimed, at);
        briefsSent += 1;
      });
    }
  }

  // (d) Retention cleanup, capped at RUN_CAP rows per table per run.
  const retentionCutoff = now - RETENTION_MS;
  let prunedBookings = 0;
  try {
    prunedBookings = await pruneOldBookings(env.DB, retentionCutoff, RUN_CAP);
  } catch (error) {
    console.error(`cron: retention bookings failed (${errorName(error)})`);
  }
  try {
    await pruneOldDevOutbox(env.DB, retentionCutoff, RUN_CAP);
  } catch (error) {
    console.error(`cron: retention outbox failed (${errorName(error)})`);
  }
  try {
    await pruneOldInviteLinks(env.DB, retentionCutoff, RUN_CAP);
  } catch (error) {
    console.error(`cron: retention invite_links failed (${errorName(error)})`);
  }

  console.log(
    `cron: ${expired.length} expired, ${unsent.length} notices retried, ${briefsSent} briefs sent, ${prunedBookings} pruned`,
  );
}
