// The cron, every 15 min (spec §2 item 7, §3 "Pending expiry", §4, §5.1 `scheduled`; DD-04, DD-08, DD-10; L7 READINESS
// P11–P14 and its decision table): (a) expire due pending requests, (b) retry request messages that never reached
// Telegram. Every row has its own catch and a failing step (a) does not stop (b), so a run never rejects.
import { claimDecision, expireDue, releaseDecision, unsentPending, type BookingRow } from './lib/db';
import type { Env } from './lib/env';
import { expiredEmail, sendMail } from './lib/mail';
import { sendMail as sendDevMail } from './lib/mail.fake';
import { errorName } from './lib/security';
import { devTelegram, editStatus, notifyNew } from './lib/telegram';

// Technical lane constants (P14), not booking rules (C3).
const RUN_CAP = 50; // rows per run, expiry first
const RETRY_AFTER_MS = 60_000; // a younger request can still be in its own first send (bookings.ts afterInsert)

// One step for one row, in its own catch. Logged: the public id and the error class only (P14).
async function attempt(row: BookingRow, what: string, step: () => Promise<void>) {
  try {
    await step();
  } catch (error) {
    console.error(`cron ${row.public_id}: ${what} failed (${errorName(error)})`);
  }
}

export async function runCron(env: Env): Promise<void> {
  const now = Date.now(); // the run's clock for the two selects (P11); each retry claim takes its own (P13)
  // No request host to check (C5): DEV_MODE alone picks the fakes, which only write dev_outbox (P11).
  const dev = env.DEV_MODE === '1';
  const tg = dev ? devTelegram : { notifyNew, editStatus };
  const send = dev ? sendDevMail : sendMail;

  // (a) P12: the status first, in one statement, so the slot is always released; then the email and the edit.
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

  // (b) P13: what is left of the cap. Each candidate is sent under L6's claim, which rechecks `pending` and the lock in
  // one statement, so a row cancelled, expired, announced or claimed after the select is never announced. The claim
  // is dated with the claim time, as L6's withClaim, so a step (a) slower than CLAIM_MS never writes a stale lease; a
  // row due by then is not announced. notifyNew stores the message id; a failed send throws and leaves it NULL. The
  // claim is given back on every path.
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

  console.log(`cron: ${expired.length} expired, ${unsent.length} notices retried`);
}
