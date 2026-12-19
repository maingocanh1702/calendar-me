// The cron, every 15 min (spec §2 item 7, §3 "Pending expiry", §4, §5.1 `scheduled`; DD-04, DD-08, DD-10, DD-37, DD-40, DD-47, DD-48;
// L7 READINESS P11–P14, Phase 4, Phase 8):
// (a) expire due pending requests,
// (a2) reconcile upcoming confirmed bookings & active busy blocks against Google Calendar (external deletions -> D1),
// (b) retry request messages that never reached Telegram,
// (c) send one host pre-call Telegram brief for confirmed calls starting within 35 min (claimed before send, no retry),
// (c2) send one pending expiring-soon Telegram nudge within 3h of expiry for requests >= 1h old (atomic claim, no retry),
// (c3) send one Morning Agenda Telegram digest per host day within [digestHour, min(24, digestHour+2)) when non-empty,
// (d) prune booking, dev_outbox, invite_links, busy_blocks/drafts, and expired host_cancel_drafts (capped at RUN_CAP).
// Every step and row has its own catch so one failure never stops the rest and a run never rejects.
import {
  EXPIRY_REMIND_MIN_AGE_MS,
  EXPIRY_REMIND_WINDOW_MS,
  HOST_TIME_ZONE,
  PRECALL_WINDOW_MS,
  RETENTION_MS,
} from '../data/meet';
import { expandBusyOccurrences, formatBusySummaryLine } from './lib/busy-rules';
import {
  CLAIM_MS,
  cancelConfirmedFromCalendar,
  claimDecision,
  claimExpiryReminder,
  claimHostBrief,
  confirmedBookingsBetween,
  expireDue,
  listAllActiveBusyBlocks,
  listUpcomingBookings,
  markActiveBusyBlockRemovedFromCalendar,
  pruneExpiredBusyDrafts,
  pruneExpiredHostCancelDrafts,
  pruneOldBookings,
  pruneOldBusyBlocks,
  pruneOldDevOutbox,
  pruneOldInviteLinks,
  pruneOldLinkPickerUses,
  pruneStaleConfirmedBookingLocks,
  releaseDecision,
  unsentPending,
  upcomingConfirmedForReconcile,
  upcomingExpiringPending,
  upcomingForBrief,
  type BookingRow,
} from './lib/db';
import type { Env } from './lib/env';
import { getEventPresence, GoogleAuthError, GoogleError } from './lib/google';
import { getEventPresence as getDevEventPresence } from './lib/google.fake';
import { expiredEmail, sendMail } from './lib/mail';
import { sendMail as sendDevMail } from './lib/mail.fake';
import { errorName } from './lib/security';
import { claimMorningDigest, readDigestSettings } from './lib/settings';
import {
  devTelegram,
  editBusyClosed,
  editStatus,
  notifyNew,
  sendExpiryReminder,
  sendMorningAgenda,
  sendPreCallBrief,
} from './lib/telegram';
import { formatInZone, MINUTE_MS } from './lib/time';
import { hostDayBounds } from './routes/slots';

// Technical lane constants (P14), not booking rules (C3).
export const RUN_CAP = 50; // rows per run, expiry first
const RETRY_AFTER_MS = 60_000; // a younger request can still be in its own first send (bookings.ts afterInsert)
// Cap Google Calendar reconciliation GETs per 15-min cron tick well below Cloudflare Workers' 50-subrequest budget
// (15 GET + at most 15 Telegram edits = 30 worst-case subrequests, leaving headroom for expiry/briefs/digest).
export const RECONCILE_CAP = 15;
const BOOKING_RECONCILE_CAP = 10;
const RECONCILE_SLOT_MS = 15 * MINUTE_MS;
const RECONCILE_MAX_CONSECUTIVE_ERRORS = 2;

// One step for one row, in its own catch. Logged: the public id and the error class only (P14).
async function attempt(row: BookingRow, what: string, step: () => Promise<void>) {
  try {
    await step();
  } catch (error) {
    console.error(`cron ${row.public_id}: ${what} failed (${errorName(error)})`);
  }
}

export async function runCron(env: Env): Promise<void> {
  const now = Date.now(); // the run's clock for the selects (P11); each claim takes its own (P13, DD-37)
  // No request host to check (C5): DEV_MODE alone picks the fakes, which only write dev_outbox (P11).
  const dev = env.DEV_MODE === '1';
  const tg = dev
    ? devTelegram
    : { notifyNew, editStatus, editBusyClosed, sendPreCallBrief, sendExpiryReminder, sendMorningAgenda };
  const tgReady = Boolean(env.TELEGRAM_CHAT_ID && (dev || env.TELEGRAM_BOT_TOKEN));
  const googleReady = dev || Boolean(env.GOOGLE_CLIENT_ID && env.GOOGLE_CLIENT_SECRET && env.GOOGLE_REFRESH_TOKEN);
  const checkEventPresence = dev ? getDevEventPresence : getEventPresence;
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

  // (a2) DD-48: Reconcile upcoming confirmed bookings & active busy blocks against Google Calendar BEFORE
  // Pre-call Brief (c) and Morning Agenda (c3). Events deleted directly on Google Calendar (404/410 or
  // status='cancelled') transition D1 to cancelled/removed atomically (respecting live mutation locks),
  // freeing daily_cap and suppressing ghost briefs/digests. Fails closed on any Google/network error.
  let reconciledBookings = 0;
  let reconciledBusy = 0;
  if (googleReady) {
    let remainingBudget = RECONCILE_CAP;
    let consecutiveGoogleErrors = 0;
    let aborted = false;

    const probePresence = async (eventId: string, label: string): Promise<'active' | 'cancelled' | 'error'> => {
      try {
        const state = await checkEventPresence(env, eventId);
        consecutiveGoogleErrors = 0;
        return state;
      } catch (error) {
        console.error(`cron reconcile ${label}: presence check failed (${errorName(error)})`);
        if (error instanceof GoogleAuthError) {
          aborted = true;
        } else if (error instanceof GoogleError) {
          consecutiveGoogleErrors += 1;
          if (consecutiveGoogleErrors >= RECONCILE_MAX_CONSECUTIVE_ERRORS) aborted = true;
        }
        return 'error';
      }
    };

    let confirmedCandidates: BookingRow[] = [];
    try {
      confirmedCandidates = await upcomingConfirmedForReconcile(
        env.DB,
        Date.now(),
        Math.min(BOOKING_RECONCILE_CAP, remainingBudget),
      );
    } catch (error) {
      console.error(`cron reconcile: confirmed query failed (${errorName(error)})`);
    }
    for (const row of confirmedCandidates) {
      if (aborted || remainingBudget <= 0) break;
      const eventId = row.gcal_event_id;
      if (!eventId) continue;
      remainingBudget -= 1;
      const state = await probePresence(eventId, row.public_id);
      if (state !== 'cancelled') continue;
      try {
        const done = await cancelConfirmedFromCalendar(
          env.DB,
          row.id,
          eventId,
          row.reschedule_count,
          Date.now(),
        );
        if (!done) continue;
        reconciledBookings += 1;
        if (tgReady && done.tg_message_id != null) {
          await attempt(done, 'reconcile telegram edit', () =>
            tg.editStatus(env, done, 'cancelled', undefined, 'calendar'),
          );
        }
      } catch (error) {
        console.error(`cron reconcile ${row.public_id}: cancel update failed (${errorName(error)})`);
      }
    }

    if (!aborted && remainingBudget > 0) {
      let activeBlocks: Awaited<ReturnType<typeof listAllActiveBusyBlocks>> = [];
      try {
        activeBlocks = await listAllActiveBusyBlocks(env.DB, Date.now());
      } catch (error) {
        console.error(`cron reconcile: busy query failed (${errorName(error)})`);
      }
      if (activeBlocks.length > 0) {
        // Rotate start offset across 15-min ticks when more active busy blocks exist than remaining budget
        // so every recurring block is checked periodically without exceeding subrequest limits.
        const count = Math.min(activeBlocks.length, remainingBudget);
        const startOffset =
          activeBlocks.length > count ? Math.floor(now / RECONCILE_SLOT_MS) % activeBlocks.length : 0;
        for (let i = 0; i < count; i++) {
          if (aborted || remainingBudget <= 0) break;
          const block = activeBlocks[(startOffset + i) % activeBlocks.length];
          if (!block.gcal_event_id) continue;
          remainingBudget -= 1;
          const state = await probePresence(block.gcal_event_id, `busy:${block.public_id}`);
          if (state !== 'cancelled') continue;
          try {
            const removed = await markActiveBusyBlockRemovedFromCalendar(
              env.DB,
              block.public_id,
              block.gcal_event_id,
              Date.now(),
            );
            if (!removed) continue;
            reconciledBusy += 1;
            if (tgReady && removed.tg_message_id != null) {
              try {
                await tg.editBusyClosed(
                  env,
                  removed.tg_message_id,
                  `Removed on Google Calendar · ${formatBusySummaryLine(removed)}.`,
                );
              } catch (error) {
                console.error(`cron reconcile busy:${removed.public_id}: telegram edit failed (${errorName(error)})`);
              }
            }
          } catch (error) {
            console.error(`cron reconcile busy:${block.public_id}: remove update failed (${errorName(error)})`);
          }
        }
      }
    }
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
  const retriedIds = new Set<number>();
  for (const row of unsent) {
    await attempt(row, 'telegram retry', async () => {
      const at = Date.now();
      const claimed = await claimDecision(env.DB, row.public_id, at);
      if (!claimed) return;
      try {
        if (claimed.tg_message_id == null && claimed.expires_at > at) {
          await tg.notifyNew(env, claimed);
          retriedIds.add(claimed.id);
        }
      } finally {
        await releaseDecision(env.DB, claimed);
      }
    });
  }

  // (c) DD-37 (Phase 4): host pre-call Telegram brief for confirmed calls starting within (now, now + 35 min].
  // Atomic claim BEFORE sending guarantees at most one brief per booking (even on overlapping runs); a send failure
  // keeps host_reminded_at set and is logged by error class without retrying.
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

    // (c2) DD-47 (Phase 8): Pending expiring-soon Telegram nudge (within 3h of expiry, created >= 1h ago).
    // Isolated try/catch preserves rolling-deploy safety before migration 0009 applies; atomic claim guarantees at-most-once.
    const nudgeNow = Date.now();
    let expiringSoon: BookingRow[] = [];
    try {
      expiringSoon = await upcomingExpiringPending(
        env.DB,
        nudgeNow,
        EXPIRY_REMIND_WINDOW_MS,
        EXPIRY_REMIND_MIN_AGE_MS,
        RUN_CAP,
      );
    } catch (error) {
      console.error(`cron: expiry reminder query failed (${errorName(error)})`);
    }
    for (const row of expiringSoon) {
      // Never send an expiring-soon nudge in the same cron run that just delivered the initial notice via step (b).
      if (retriedIds.has(row.id)) continue;
      await attempt(row, 'expiry reminder', async () => {
        const at = Date.now();
        const claimed = await claimExpiryReminder(
          env.DB,
          row.id,
          at,
          EXPIRY_REMIND_WINDOW_MS,
          EXPIRY_REMIND_MIN_AGE_MS,
        );
        if (!claimed) return;
        await tg.sendExpiryReminder(env, claimed, at);
      });
    }

    // (c3) DD-47 (Phase 8): Morning Agenda Digest once per host day inside [digestHour, min(24, digestHour + 2)).
    // Completely silent on empty days (0 confirmed today AND 0 pending, even when recurring busy blocks exist)
    // and silent on settings D1 read failure so a transient read error never sends a disabled digest.
    try {
      const digestNow = Date.now();
      const digestRes = await readDigestSettings(env.DB);
      const digestSettings = digestRes.settings;
      if (digestRes.ok && digestSettings.digestEnabled) {
        const hostLocal = formatInZone(digestNow, HOST_TIME_ZONE);
        const hostToday = hostLocal.slice(0, 10);
        const currentHostHour = Number(hostLocal.slice(11, 13));
        const windowEnd = Math.min(24, digestSettings.digestHour + 2);
        if (
          currentHostHour >= digestSettings.digestHour &&
          currentHostHour < windowEnd &&
          digestSettings.digestLastSentDate !== hostToday
        ) {
          const bounds = hostDayBounds(hostToday);
          const [confirmedToday, upcomingPending] = await Promise.all([
            confirmedBookingsBetween(env.DB, bounds.start, bounds.end, digestNow, RUN_CAP),
            listUpcomingBookings(env.DB, digestNow, RUN_CAP),
          ]);
          if (confirmedToday.length > 0 || upcomingPending.pending.length > 0) {
            let busyToday: Array<{ start: number; end: number; title: string; recurrenceLabel?: string | null }> = [];
            try {
              const activeBlocks = await listAllActiveBusyBlocks(env.DB, bounds.start);
              busyToday = activeBlocks
                .flatMap((b) =>
                  expandBusyOccurrences(b, bounds.start, bounds.end).map((o) => ({
                    start: o.start,
                    end: o.end,
                    title: b.title,
                    recurrenceLabel: b.recurrence_label,
                  })),
                )
                .sort((a, b) => a.start - b.start || a.end - b.end);
            } catch (error) {
              console.error(`cron: morning digest busy query failed (${errorName(error)})`);
            }
            const sendAt = Date.now();
            const sendLocal = formatInZone(sendAt, HOST_TIME_ZONE);
            const sendHostDate = sendLocal.slice(0, 10);
            const sendHostHour = Number(sendLocal.slice(11, 13));
            const inWindow =
              sendHostDate === hostToday &&
              sendHostHour >= digestSettings.digestHour &&
              sendHostHour < windowEnd;
            const claimed =
              inWindow && (await claimMorningDigest(env.DB, hostToday, sendAt, digestSettings.digestHour));
            if (claimed) {
              try {
                await tg.sendMorningAgenda(
                  env,
                  {
                    hostDate: hostToday,
                    confirmedToday,
                    pendingAll: upcomingPending.pending,
                    pendingTotal: upcomingPending.pendingTotal,
                    busyToday,
                  },
                  sendAt,
                );
              } catch (error) {
                console.error(`cron: morning digest send failed (${errorName(error)})`);
              }
            }
          }
        }
      }
    } catch (error) {
      console.error(`cron: morning digest failed (${errorName(error)})`);
    }
  }

  // (d) DD-40 (Phase 4): 90-day retention cleanup, capped at RUN_CAP rows per run for bookings and dev_outbox.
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
  try {
    await pruneExpiredBusyDrafts(env.DB, now, RUN_CAP);
  } catch (error) {
    console.error(`cron: retention busy_drafts failed (${errorName(error)})`);
  }
  try {
    await pruneExpiredHostCancelDrafts(env.DB, now, RUN_CAP);
  } catch (error) {
    console.error(`cron: retention host_cancel_drafts failed (${errorName(error)})`);
  }
  try {
    await pruneOldLinkPickerUses(env.DB, retentionCutoff, RUN_CAP);
  } catch (error) {
    console.error(`cron: retention link_picker_uses failed (${errorName(error)})`);
  }
  try {
    await pruneStaleConfirmedBookingLocks(env.DB, now - CLAIM_MS, RUN_CAP);
  } catch (error) {
    console.error(`cron: retention confirmed_booking_locks failed (${errorName(error)})`);
  }
  try {
    await pruneOldBusyBlocks(env.DB, retentionCutoff, RUN_CAP, now);
  } catch (error) {
    console.error(`cron: retention busy_blocks failed (${errorName(error)})`);
  }

  if (reconciledBookings > 0 || reconciledBusy > 0) {
    console.log(`cron reconcile: ${reconciledBookings} bookings, ${reconciledBusy} busy blocks synced from Google Calendar`);
  }
  console.log(
    `cron: ${expired.length} expired, ${unsent.length} notices retried, ${briefsSent} briefs sent, ${prunedBookings} pruned`,
  );
}
