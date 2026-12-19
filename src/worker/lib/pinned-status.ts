// Pinned Live Status Bar builder & silent updater (DD-49).
// Best-effort helper shared by webhook mutations, guest booking/cancel/reschedule hooks, and the 15-min cron.
// Zero Telegram API calls when no pinned status message ID is stored in `settings`.
import { HOST_TIME_ZONE } from '../../data/meet';
import { confirmedBookingsBetween, upcomingBookingCounts } from './db';
import type { Env } from './env';
import { errorName } from './security';
import {
  getDigestSettings,
  getHostSettings,
  getPauseUntilUtc,
  getPinnedStatusMessageId,
  setPinnedStatusMessageId,
} from './settings';
import { formatPinnedStatusBar, pinnedStatusKeyboard, type Telegram } from './telegram';
import { formatInZone } from './time';
import { hostDayBounds } from '../routes/slots';

export type PinnedBarSink = Pick<Telegram, 'sendMarkup' | 'editMarkup' | 'pinMessage'>;

async function buildPinnedBarText(db: D1Database, nowMs: number): Promise<string> {
  const today = formatInZone(nowMs, HOST_TIME_ZONE).slice(0, 10);
  const bounds = hostDayBounds(today);
  const [settings, pauseUntilUtc, digest, counts, confirmedToday] = await Promise.all([
    getHostSettings(db, nowMs),
    getPauseUntilUtc(db, nowMs),
    getDigestSettings(db),
    upcomingBookingCounts(db, nowMs),
    confirmedBookingsBetween(db, bounds.start, bounds.end, nowMs, 20),
  ]);
  const nextToday = confirmedToday.find((b) => b.start_utc > nowMs) ?? null;
  return formatPinnedStatusBar({
    paused: settings.paused,
    pauseUntilUtc,
    pendingCount: counts.pending,
    confirmedTodayCount: confirmedToday.length,
    nextToday,
    noticeHours: settings.noticeHours,
    dailyCap: settings.dailyCap,
    digestEnabled: digest.digestEnabled,
    digestHour: digest.digestHour,
    nowMs,
  });
}

/** Silently refreshes the pinned live status bar in place if one is registered. Never throws. */
export async function refreshPinnedStatusBar(
  env: Env,
  tg: PinnedBarSink,
  nowMs: number = Date.now(),
  pinnedIdOverride?: number | null,
): Promise<boolean> {
  try {
    const pinnedId = pinnedIdOverride !== undefined ? pinnedIdOverride : await getPinnedStatusMessageId(env.DB);
    if (!pinnedId) return false;
    const text = await buildPinnedBarText(env.DB, nowMs);
    return await tg.editMarkup(env, pinnedId, text, pinnedStatusKeyboard());
  } catch (error) {
    console.error(`pinned status refresh failed (${errorName(error)})`);
    return false;
  }
}

/**
 * Updates the existing pinned live status bar in place, or creates & pins a new one when none exists (or the old
 * message was deleted and `forceCreate` is true). Never throws.
 */
export async function createOrRefreshPinnedStatusBar(
  env: Env,
  tg: PinnedBarSink,
  nowMs: number = Date.now(),
  opts: { forceCreate?: boolean } = {},
): Promise<'updated' | 'created' | 'failed'> {
  try {
    const text = await buildPinnedBarText(env.DB, nowMs);
    const kb = pinnedStatusKeyboard();
    const existingId = await getPinnedStatusMessageId(env.DB);
    if (existingId) {
      const edited = await tg.editMarkup(env, existingId, text, kb);
      if (edited) return 'updated';
      if (!opts.forceCreate) return 'failed';
    }
    const newId = await tg.sendMarkup(env, text, kb, undefined, { disableNotification: true });
    if (!newId) return 'failed';
    await setPinnedStatusMessageId(env.DB, newId, nowMs);
    await tg.pinMessage(env, newId);
    return 'created';
  } catch (error) {
    console.error(`pinned status create/refresh failed (${errorName(error)})`);
    return 'failed';
  }
}
