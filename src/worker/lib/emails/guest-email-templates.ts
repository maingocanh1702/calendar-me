// Transactional guest email builders (received, rescheduled, declined, expired).
// Pure functions: each returns `{ subject, text, html }`.
import { HOST } from '../../../data/meet';
import { replyMinutes, replyWindowText } from '../../../data/reply-window';
import {
  callLine,
  callType,
  detailLine,
  formatDay,
  renderEmail,
  type Block,
  type BuiltEmail,
  type EmailBooking,
} from './email-formatting-and-html-shell';

const SIGNATURE = HOST.shortName;
const DECLINED_INTRO = 'I can’t make the time you picked, so I’ve let it go.';

const para = (text: string): Block => ({ kind: 'para', text });
const greeting = (b: EmailBooking) => para(`Hi ${b.guest_name},`);

/** Request received: details of the held slot, how long it is held (expires_at − created_at) and manage link(s). */
export function receivedEmail(
  booking: EmailBooking & { created_at: number; expires_at: number },
  cancelUrl: string,
  rescheduleUrl?: string,
): BuiltEmail {
  const within = replyWindowText(replyMinutes(booking));
  const footer: Block = rescheduleUrl
    ? {
        kind: 'footer',
        lead: 'Plans changed?',
        label: 'Reschedule',
        url: rescheduleUrl,
        secondaryLabel: 'Cancel this request',
        secondaryUrl: cancelUrl,
      }
    : { kind: 'footer', lead: 'Plans changed?', label: 'Cancel this request', url: cancelUrl };
  return renderEmail(`I got your request for ${formatDay(booking.start_utc, booking.guest_tz)}`, [
    greeting(booking),
    para(`Thanks for reaching out. Your request is with me and I’ll reply within ${within}. The time is held for you until then.`),
    { kind: 'box', lines: [callLine(booking.type), detailLine(booking), 'Google Meet, link sent once approved'] },
    para('If I approve, a Google Calendar invite with the Meet link will follow.'),
    para(SIGNATURE),
    footer,
  ]);
}

/** Pending request rescheduled by the guest: updated slot details, reply window from nowMs, and manage links. */
export function rescheduledEmail(
  booking: EmailBooking & { created_at: number; expires_at: number; rescheduled_at?: number | null },
  cancelUrl: string,
  rescheduleUrl: string,
  nowMs: number = booking.rescheduled_at ?? booking.created_at,
): BuiltEmail {
  const within = replyWindowText(replyMinutes({ created_at: nowMs, expires_at: booking.expires_at }));
  return renderEmail(`Request updated for ${formatDay(booking.start_utc, booking.guest_tz)}`, [
    greeting(booking),
    para(`I’ve updated your request to the new time below. I’ll reply within ${within}, and the time is held for you until then.`),
    { kind: 'box', lines: [callLine(booking.type), detailLine(booking), 'Google Meet, link sent once approved'] },
    para('If I approve, a Google Calendar invite with the Meet link will follow.'),
    para(SIGNATURE),
    {
      kind: 'footer',
      lead: 'Plans changed?',
      label: 'Reschedule',
      url: rescheduleUrl,
      secondaryLabel: 'Cancel this request',
      secondaryUrl: cancelUrl,
    },
  ]);
}

/**
 * Declined by the host. A note that is undefined, null, empty or only whitespace counts as no note: the
 * note block and the sentence that introduces it are left out. A shown note is rendered as given.
 */
export function declinedEmail(booking: EmailBooking, note: string | null | undefined, bookUrl: string): BuiltEmail {
  callType(booking.type);
  const shown = note?.trim() ? note : undefined;
  return renderEmail(`About your call on ${formatDay(booking.start_utc, booking.guest_tz)}`, [
    greeting(booking),
    para(shown ? `${DECLINED_INTRO} Here’s my note:` : DECLINED_INTRO),
    ...(shown ? [{ kind: 'note', text: shown } satisfies Block] : []),
    { kind: 'button', label: 'Pick another time', url: bookUrl },
    para(SIGNATURE),
  ]);
}

/** Expired request: the declined email without a note. */
export const expiredEmail = (booking: EmailBooking, bookUrl: string): BuiltEmail =>
  declinedEmail(booking, undefined, bookUrl);

const HOST_CANCELLED_INTRO = 'I need to cancel our upcoming call.';

/**
 * Cancelled by the host: sent when the host cancels a confirmed call with a personal note.
 * Includes the cancelled slot summary, optional personal note (HTML-escaped), and a "Pick another time" CTA.
 */
export function hostCancelledEmail(booking: EmailBooking, note: string | null | undefined, bookUrl: string): BuiltEmail {
  callType(booking.type);
  const shown = note?.trim() ? note : undefined;
  return renderEmail(`Call cancelled: ${formatDay(booking.start_utc, booking.guest_tz)}`, [
    greeting(booking),
    para(shown ? `${HOST_CANCELLED_INTRO} Here’s my note:` : HOST_CANCELLED_INTRO),
    ...(shown ? [{ kind: 'note', text: shown } satisfies Block] : []),
    { kind: 'box', lines: [callLine(booking.type), detailLine(booking), 'Cancelled on Google Calendar'] },
    { kind: 'button', label: 'Pick another time', url: bookUrl },
    para(SIGNATURE),
  ]);
}
