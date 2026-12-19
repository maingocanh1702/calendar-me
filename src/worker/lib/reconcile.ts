// Shared Google Calendar -> D1 external-deletion reconciliation (DD-48, DD-49).
// Invoked both by the 15-min cron (scheduled.ts step a2) and on-demand via Telegram `/sync` / Hub `Sync` button.
// Bounded by RECONCILE_CAP subrequests with circuit breaker on GoogleAuthError or consecutive GoogleErrors.
import { formatBusySummaryLine } from './busy-rules';
import {
  cancelConfirmedFromCalendar,
  listAllActiveBusyBlocks,
  markActiveBusyBlockRemovedFromCalendar,
  upcomingConfirmedForReconcile,
  type BookingRow,
} from './db';
import type { Env } from './env';
import { getEventPresence, GoogleAuthError, GoogleError } from './google';
import { getEventPresence as getDevEventPresence } from './google.fake';
import { errorName } from './security';
import type { ShownStatus } from './telegram';
import { MINUTE_MS } from './time';

export const RECONCILE_CAP = 15;
export const BOOKING_RECONCILE_CAP = 10;
const RECONCILE_SLOT_MS = 15 * MINUTE_MS;
const RECONCILE_MAX_CONSECUTIVE_ERRORS = 2;

export interface ReconcileTelegramSink {
  editStatus(env: Env, booking: BookingRow, status: ShownStatus, extra?: string, byHost?: boolean | 'calendar'): Promise<void>;
  editBusyClosed(env: Env, messageId: number, text: string): Promise<void>;
}

export interface ReconcileResult {
  googleReady: boolean;
  checkedBookings: number;
  reconciledBookings: number;
  checkedBusy: number;
  reconciledBusy: number;
  authError: boolean;
  googleErrors: number;
  aborted: boolean;
}

export async function reconcileGoogleCalendar(
  env: Env,
  opts: {
    dev: boolean;
    nowMs: number;
    tgReady: boolean;
    tg: ReconcileTelegramSink;
    logPrefix?: string;
  },
): Promise<ReconcileResult> {
  const { dev, nowMs, tgReady, tg, logPrefix = 'cron reconcile' } = opts;
  const googleReady = dev || Boolean(env.GOOGLE_CLIENT_ID && env.GOOGLE_CLIENT_SECRET && env.GOOGLE_REFRESH_TOKEN);
  const result: ReconcileResult = {
    googleReady,
    checkedBookings: 0,
    reconciledBookings: 0,
    checkedBusy: 0,
    reconciledBusy: 0,
    authError: false,
    googleErrors: 0,
    aborted: false,
  };
  if (!googleReady) return result;

  const checkEventPresence = dev ? getDevEventPresence : getEventPresence;
  let remainingBudget = RECONCILE_CAP;
  let consecutiveGoogleErrors = 0;

  const probePresence = async (eventId: string, label: string): Promise<'active' | 'cancelled' | 'error'> => {
    try {
      const state = await checkEventPresence(env, eventId);
      consecutiveGoogleErrors = 0;
      return state;
    } catch (error) {
      console.error(`${logPrefix} ${label}: presence check failed (${errorName(error)})`);
      if (error instanceof GoogleAuthError) {
        result.authError = true;
        result.googleErrors += 1;
        result.aborted = true;
      } else if (error instanceof GoogleError) {
        result.googleErrors += 1;
        consecutiveGoogleErrors += 1;
        if (consecutiveGoogleErrors >= RECONCILE_MAX_CONSECUTIVE_ERRORS) result.aborted = true;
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
    console.error(`${logPrefix}: confirmed query failed (${errorName(error)})`);
  }
  for (const row of confirmedCandidates) {
    if (result.aborted || remainingBudget <= 0) break;
    const eventId = row.gcal_event_id;
    if (!eventId) continue;
    remainingBudget -= 1;
    result.checkedBookings += 1;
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
      result.reconciledBookings += 1;
      if (tgReady && done.tg_message_id != null) {
        try {
          await tg.editStatus(env, done, 'cancelled', undefined, 'calendar');
        } catch (error) {
          console.error(`${logPrefix} ${done.public_id}: telegram edit failed (${errorName(error)})`);
        }
      }
    } catch (error) {
      console.error(`${logPrefix} ${row.public_id}: cancel update failed (${errorName(error)})`);
    }
  }

  if (!result.aborted && remainingBudget > 0) {
    let activeBlocks: Awaited<ReturnType<typeof listAllActiveBusyBlocks>> = [];
    try {
      activeBlocks = await listAllActiveBusyBlocks(env.DB, Date.now());
    } catch (error) {
      console.error(`${logPrefix}: busy query failed (${errorName(error)})`);
    }
    if (activeBlocks.length > 0) {
      const count = Math.min(activeBlocks.length, remainingBudget);
      const startOffset =
        activeBlocks.length > count ? Math.floor(nowMs / RECONCILE_SLOT_MS) % activeBlocks.length : 0;
      for (let i = 0; i < count; i++) {
        if (result.aborted || remainingBudget <= 0) break;
        const block = activeBlocks[(startOffset + i) % activeBlocks.length];
        if (!block.gcal_event_id) continue;
        remainingBudget -= 1;
        result.checkedBusy += 1;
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
          result.reconciledBusy += 1;
          if (tgReady && removed.tg_message_id != null) {
            try {
              await tg.editBusyClosed(
                env,
                removed.tg_message_id,
                `Removed on Google Calendar · ${formatBusySummaryLine(removed)}.`,
              );
            } catch (error) {
              console.error(`${logPrefix} busy:${removed.public_id}: telegram edit failed (${errorName(error)})`);
            }
          }
        } catch (error) {
          console.error(`${logPrefix} busy:${block.public_id}: remove update failed (${errorName(error)})`);
        }
      }
    }
  }

  return result;
}
