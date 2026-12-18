// The three guest emails (spec §5.4, design 09). The copy is the approved text, verbatim (C10, DD-12),
// with its U+2019 apostrophes and U+00B7 dots; only the reply window follows the row (DD-31). Pure functions: the
// caller passes a `bookings` row and builds the cancel and book URLs; nothing is sent here. Each returns
// `{ subject, text, html }`.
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

/** Request received: details of the held slot, how long it is held (expires_at − created_at) and a cancel link. */
export function receivedEmail(booking: EmailBooking & { created_at: number; expires_at: number }, cancelUrl: string): BuiltEmail {
  const within = replyWindowText(replyMinutes(booking));
  return renderEmail(`I got your request for ${formatDay(booking.start_utc, booking.guest_tz)}`, [
    greeting(booking),
    para(`Thanks for reaching out. Your request is with me and I’ll reply within ${within}. The time is held for you until then.`),
    { kind: 'box', lines: [callLine(booking.type), detailLine(booking), 'Google Meet, link sent once approved'] },
    para('If I approve, a Google Calendar invite with the Meet link will follow.'),
    para(SIGNATURE),
    { kind: 'footer', lead: 'Plans changed?', label: 'Cancel this request', url: cancelUrl },
  ]);
}

/**
 * Declined by the host. A note that is undefined, null, empty or only whitespace counts as no note: the
 * note block and the sentence that introduces it are left out. A shown note is rendered as given.
 */
export function declinedEmail(booking: EmailBooking, note: string | null | undefined, bookUrl: string): BuiltEmail {
  // This email does not show the call, but a row with an unknown type is refused here too, as in receivedEmail (T9).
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

/** Expired request: design 09 says it is the declined email without a note. */
export const expiredEmail = (booking: EmailBooking, bookUrl: string): BuiltEmail =>
  declinedEmail(booking, undefined, bookUrl);
