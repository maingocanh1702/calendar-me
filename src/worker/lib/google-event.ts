// Shared Google Calendar event description / attendee builders and types.
// Kept in a separate leaf module so google.ts, google.fake.ts and telegram.ts share it without a circular import.
import { CALL_LANGUAGES, languageName, MAX_EXTRA_GUESTS } from '../../data/meet';

/** The `bookings` columns the event needs, so a D1 row can be passed as is. */
export type GoogleBooking = {
  public_id: string;
  type: number;
  start_utc: number;
  end_utc: number;
  guest_name: string;
  guest_email: string;
  language: string;
  topic: string;
  link: string | null;
  extra_guests_json?: string | null;
};

/** Optional guest self-service URLs embedded at the bottom of a Google Calendar invite description. */
export type ManageUrls = {
  rescheduleUrl: string;
  cancelUrl: string;
};

const HTML_ESCAPES: Record<string, string> = { '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' };
export const escapeHtml = (text: string) => text.replace(/[&<>"']/g, (c) => HTML_ESCAPES[c]);

/**
 * Safely parses `bookings.extra_guests_json` into up to MAX_EXTRA_GUESTS distinct non-empty emails.
 * Invalid JSON, non-arrays, non-strings, duplicates (case-insensitive) and an optional excluded primary email are
 * skipped before applying the cap.
 */
export function parseExtraGuests(raw: string | null | undefined, excludeEmail?: string): string[] {
  if (!raw) return [];
  try {
    const parsed: unknown = JSON.parse(raw);
    if (!Array.isArray(parsed)) return [];
    const out: string[] = [];
    const seen = new Set<string>();
    const excluded = excludeEmail?.trim().toLowerCase();
    if (excluded) seen.add(excluded);
    for (const item of parsed) {
      if (typeof item !== 'string') continue;
      const email = item.trim();
      if (!email) continue;
      const key = email.toLowerCase();
      if (seen.has(key)) continue;
      seen.add(key);
      out.push(email);
      if (out.length >= MAX_EXTRA_GUESTS) break;
    }
    return out;
  } catch {
    return [];
  }
}

/** Builds the Google Calendar attendees array: primary guest plus any distinct extra guest emails. */
export function buildAttendees(
  booking: Pick<GoogleBooking, 'guest_email' | 'extra_guests_json'>,
): Array<{ email: string }> {
  return [
    { email: booking.guest_email },
    ...parseExtraGuests(booking.extra_guests_json, booking.guest_email).map((email) => ({ email })),
  ];
}

/** Builds the HTML-escaped Google Calendar event description. */
export function buildEventDescription(booking: GoogleBooking, manageUrls?: ManageUrls): string {
  const lines = [`Topic: ${booking.topic}`];
  if (CALL_LANGUAGES.length > 1) lines.push(`Language: ${languageName(booking.language)}`);
  if (booking.link) lines.push(`Link: ${booking.link}`);
  if (manageUrls) {
    lines.push(
      '',
      'Need to make changes?',
      `Reschedule: ${manageUrls.rescheduleUrl}`,
      `Cancel: ${manageUrls.cancelUrl}`,
    );
  }
  return escapeHtml(lines.join('\n'));
}
