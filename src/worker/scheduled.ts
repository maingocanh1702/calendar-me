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
  GCAL_ALERT_COOLDOWN_MS,
  HOST_TIME_ZONE,
  PRECALL_WINDOW_MS,
  RETENTION_MS,
} from '../data/meet';
import { expandBusyOccurrences } from './lib/busy-rules';
import {
  CLAIM_MS,
  claimDecision,
  claimExpiryReminder,
  claimHostBrief,
  confirmedBookingsBetween,
  expireDue,
  listAllActiveBusyBlocks,
  listUpcomingBookings,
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
  upcomingExpiringPending,
  upcomingForBrief,
  type BookingRow,
} from './lib/db';
import type { Env } from './lib/env';
import { expiredEmail, sendMail } from './lib/mail';
import { sendMail as sendDevMail } from './lib/mail.fake';
import { refreshPinnedStatusBar } from './lib/pinned-status';
import { RECONCILE_CAP, reconcileGoogleCalendar } from './lib/reconcile';
import { errorName } from './lib/security';
import {
  autoResumeExpiredPause,
  bumpGcalConsecFails,
  claimGcalAlertSend,
  claimMorningDigest,
  clearGcalAlertIfActive,
  getHostSettings,
  getPauseUntilUtc,
  readDigestSettings,
  recordCronSuccess,
} from './lib/settings';
import {
  devTelegram,
  editBusyClosed,
  editMarkup,
  editStatus,
  notifyNew,
  pinMessage,
  sendExpiryReminder,
  sendMarkup,
  sendMorningAgenda,
  sendPreCallBrief,
  sendText,
} from './lib/telegram';
import { formatInZone } from './lib/time';
import { hostDayBounds } from './routes/slots';

export { RECONCILE_CAP };

// Technical lane constants (P14), not booking rules (C3).
export const RUN_CAP = 50; // rows per run, expiry first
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
  const now = Date.now(); // the run's clock for the selects (P11); each claim takes its own (P13, DD-37)
  // No request host to check (C5): DEV_MODE alone picks the fakes, which only write dev_outbox (P11).
  const dev = env.DEV_MODE === '1';
  const tg = dev
    ? devTelegram
    : {
        notifyNew,
        editStatus,
        editBusyClosed,
        sendText,
        sendMarkup,
        editMarkup,
        pinMessage,
        sendPreCallBrief,
        sendExpiryReminder,
        sendMorningAgenda,
      };
  const tgReady = Boolean(env.TELEGRAM_CHAT_ID && (dev || env.TELEGRAM_BOT_TOKEN));
  const send = dev ? sendDevMail : sendMail;

  // (a0) DD-49: Auto-resume expired timed pause once and notify host.
  try {
    const autoResumed = await autoResumeExpiredPause(env.DB, now);
    if (autoResumed && tgReady) {
      await tg.sendText(env, 'Bookings reopened automatically (scheduled pause ended).', undefined, {
        honorQuietHours: true,
      });
    }
  } catch (error) {
    console.error(`cron: auto-resume pause failed (${errorName(error)})`);
  }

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

  // (a2) DD-48 + DD-49: Reconcile upcoming confirmed bookings & active busy blocks against Google Calendar BEFORE
  // Pre-call Brief (c) and Morning Agenda (c3). Alerts immediately on GoogleAuthError (expired/revoked refresh token)
  // or after 2+ consecutive failing cron ticks for transient 5xx/429 outages (avoiding single-tick alert flapping),
  // rate-limited by a 6h cooldown, with one recovery notice once Google responds cleanly again.
  const rec = await reconcileGoogleCalendar(env, { dev, nowMs: now, tgReady, tg, logPrefix: 'cron reconcile' });
  const reconciledBookings = rec.reconciledBookings;
  const reconciledBusy = rec.reconciledBusy;
  if (!dev && tgReady && rec.googleReady) {
    try {
      if (rec.authError || rec.aborted) {
        const streak = await bumpGcalConsecFails(env.DB, Date.now());
        if (rec.authError || streak >= 2) {
          if (await claimGcalAlertSend(env.DB, Date.now(), GCAL_ALERT_COOLDOWN_MS)) {
            const msg = rec.authError
              ? '⚠️ Google Calendar authentication failed during sync. Refresh GOOGLE_REFRESH_TOKEN (run npm run google:auth).'
              : '⚠️ Google Calendar sync hit repeated errors across consecutive runs. Check /status → More → Health or calendar permissions.';
            await tg.sendText(env, msg, undefined, { honorQuietHours: true });
          }
        }
      } else if ((rec.checkedBookings > 0 || rec.checkedBusy > 0) && rec.googleErrors === 0) {
        if (await clearGcalAlertIfActive(env.DB, Date.now())) {
          await tg.sendText(env, '✅ Google Calendar sync recovered.', undefined, { honorQuietHours: true });
        }
      }
    } catch (error) {
      console.error(`cron: gcal health alert failed (${errorName(error)})`);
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
                const [hostSettings, pauseUntilUtc] = await Promise.all([
                  getHostSettings(env.DB, sendAt),
                  getPauseUntilUtc(env.DB, sendAt),
                ]);
                await tg.sendMorningAgenda(
                  env,
                  {
                    hostDate: hostToday,
                    confirmedToday,
                    pendingAll: upcomingPending.pending,
                    pendingTotal: upcomingPending.pendingTotal,
                    busyToday,
                    paused: hostSettings.paused,
                    pauseUntilUtc,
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

  // (e) DD-49: Record cron heartbeat & silently refresh Pinned Live Status Bar (no-op if not pinned).
  try {
    await recordCronSuccess(env.DB, Date.now());
  } catch (error) {
    console.error(`cron: heartbeat record failed (${errorName(error)})`);
  }
  if (tgReady) {
    await refreshPinnedStatusBar(env, tg, Date.now());
  }

  if (reconciledBookings > 0 || reconciledBusy > 0) {
    console.log(`cron reconcile: ${reconciledBookings} bookings, ${reconciledBusy} busy blocks synced from Google Calendar`);
  }
  console.log(
    `cron: ${expired.length} expired, ${unsent.length} notices retried, ${briefsSent} briefs sent, ${prunedBookings} pruned`,
  );
}
