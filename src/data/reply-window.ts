// How long the owner has to answer a request, and the booking notice, in words (DD-31): the guest email, the /done page,
// the Telegram copy and the book page footer all say it the same way. Pure, shared by the Worker and the browser.
import { isNoticeHours, type NoticeHours } from './meet';

/** "24 hours", "1 hour", "59 minutes", "1 minute": whole hours from 60 minutes, else whole minutes; never under 1. */
export function replyWindowText(minutes: number): string {
  const m = Number.isFinite(minutes) ? Math.max(1, Math.floor(minutes)) : 1; // NaN or Infinity: no count to state
  if (m < 60) return m === 1 ? '1 minute' : `${m} minutes`;
  const h = Math.floor(m / 60);
  return h === 1 ? '1 hour' : `${h} hours`;
}

/** A request's reply window in whole minutes: expires_at − created_at of its bookings row. */
export const replyMinutes = (row: { created_at: number; expires_at: number }) =>
  Math.floor((row.expires_at - row.created_at) / 60_000);

/** The notice in words: "1 hour", "6 hours", "12 hours", "24 hours". */
export const noticeText = (hours: NoticeHours) => replyWindowText(hours * 60);

/** The words for the `noticeHours` of a GET /api/slots answer when it is one of the four values, else null. */
export function noticeTextFromSlots(data: unknown): string | null {
  const hours: unknown = data && typeof data === 'object' ? (data as { noticeHours?: unknown }).noticeHours : undefined;
  return isNoticeHours(hours) ? noticeText(hours) : null;
}
