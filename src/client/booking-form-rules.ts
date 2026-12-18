// Booking form rules in the browser (spec §4, §5.1; DD-11, DD-25; L8 READINESS I6–I9). routes/bookings.ts is the
// authority: its limits, patterns and field messages are private there, so they are copied once below, and
// test/ui-booking-form-rules.test.ts checks every client verdict against the Worker's own answer. The server answer
// always decides; these checks only save a round trip.
import { CALL_TYPES, DEFAULT_LANGUAGE, isCallLanguage } from '../data/meet';
import { replyWindowText } from '../data/reply-window';
import { clean, countLinks } from '../worker/lib/security';
import { city, isZone, whenLine } from './slot-time-formatting';

// Copied from routes/bookings.ts (authority): NAME_MAX … LINK_MAX, EMAIL_RE, LINK_RE and FIELD_MESSAGE.
const NAME_MAX = 60;
const EMAIL_MAX = 254;
const TOPIC_MIN = 20;
const TOPIC_MAX = 1000;
const TOPIC_MAX_LINKS = 2;
const LINK_MAX = 300;
const EMAIL_RE = /^[a-zA-Z0-9.!#$%&'*+/=?^_`{|}~-]+@[a-zA-Z0-9](?:[a-zA-Z0-9-]{0,61}[a-zA-Z0-9])?(?:\.[a-zA-Z0-9](?:[a-zA-Z0-9-]{0,61}[a-zA-Z0-9])?)*$/;
const LINK_RE = /^https?:\/\/\S+$/i;

export const FIELD_MESSAGE = {
  name: `Enter your name, up to ${NAME_MAX} characters, without links.`,
  email: 'Enter a full email address, like name@example.com.',
  topic: `Write ${TOPIC_MIN} to ${TOPIC_MAX} characters, with at most ${TOPIC_MAX_LINKS} links.`,
  link: `Enter a link that starts with http:// or https://, up to ${LINK_MAX} characters.`,
} as const;

/** The fields that show their own inline message. */
export type InlineField = keyof typeof FIELD_MESSAGE;
export type FormValues = Record<InlineField, string>;

/** The API's bad_request and server message: shown when an answer has no message or none arrives. */
export const SOMETHING_WRONG = 'Something went wrong. Please try again.';
/** spec §4 */
export const SLOT_TAKEN = 'That time was just taken.';

const topicText = (topic: string) => clean(topic).replace(/\n{3,}/g, '\n\n').trim();
const thousands = (n: number) => n.toLocaleString('en-US');

/** Messages of the failing fields, each judged as readFields judges it (same cleaning and limits). */
export function fieldErrors(v: FormValues): Partial<FormValues> {
  const name = clean(v.name).replace(/\s+/g, ' ').trim();
  const email = clean(v.email).trim();
  const topic = topicText(v.topic);
  const link = clean(v.link).trim();
  const failed: Record<InlineField, boolean> = {
    name: !name || name.length > NAME_MAX || countLinks(name) > 0,
    email: email.length > EMAIL_MAX || !EMAIL_RE.test(email),
    topic: topic.length < TOPIC_MIN || topic.length > TOPIC_MAX || countLinks(topic) > TOPIC_MAX_LINKS,
    link: link !== '' && (link.length > LINK_MAX || !LINK_RE.test(link)),
  };
  const errors: Partial<FormValues> = {};
  for (const field of Object.keys(failed) as InlineField[]) if (failed[field]) errors[field] = FIELD_MESSAGE[field];
  return errors;
}

/** '130 / 1,000' (design 03): counts what the topic check counts. */
export const topicCounter = (topic: string) => `${thousands(topicText(topic).length)} / ${thousands(TOPIC_MAX)}`;

export type BookingInput = FormValues & {
  type: number;
  start: string;
  language: string;
  tz: string;
  website: string;
  elapsed: number;
  token: string;
};

/** POST /api/bookings body, as readFields reads it (spec §5.1). */
export function bookingBody(i: BookingInput) {
  return {
    type: i.type, // the number 30 or 60, never a string
    start: i.start, // the API's slot string, unchanged
    name: i.name,
    email: i.email,
    language: isCallLanguage(i.language) ? i.language : DEFAULT_LANGUAGE,
    topic: i.topic,
    link: i.link.trim(),
    tz: i.tz,
    token: i.token, // Turnstile token, or '' when none came
    website: i.website, // honeypot
    elapsed: Math.round(i.elapsed), // ms since step 2 was first shown
  };
}

/** An answer of POST /api/bookings or GET/POST /api/cancel, or null when none arrived (network failure). */
export type Answer = { status: number; data: unknown } | null;
export type Outcome =
  | { kind: 'done' }
  | { kind: 'field'; field: InlineField; message: string }
  | { kind: 'slot_taken'; message: string }
  | { kind: 'form'; message: string };

/** What the form does with an answer (I8). Every outcome but done also resets Turnstile (book-details-step.ts). */
export function outcomeFor(answer: Answer): Outcome {
  if (answer?.status === 201) return { kind: 'done' };
  const data = (answer?.data ?? {}) as { error?: unknown; field?: unknown; message?: unknown };
  const message = typeof data.message === 'string' && data.message ? data.message : SOMETHING_WRONG;
  if (answer?.status === 409 && data.error === 'slot_taken') return { kind: 'slot_taken', message: SLOT_TAKEN };
  const field = data.field;
  if (answer?.status === 400 && data.error === 'field' && typeof field === 'string' && Object.hasOwn(FIELD_MESSAGE, field)) {
    return { kind: 'field', field: field as InlineField, message };
  }
  return { kind: 'form', message };
}

/** sessionStorage key of the /done summary, written after a 201. */
export const DONE_KEY = 'meets.done';
/** `replyMinutes`: the 201 answer's reply window (DD-31); summaries stored before it have none. */
export type DoneSummary = { name: string; email: string; type: number; start: string; end: string; tz: string; replyMinutes?: number };
export type DoneView = { thanks: string; call: string | null; when: string | null; zone: string | null; now: string };

/** A reply window that /done can state: whole minutes above 0, as the 201 answer sends them (DD-31). */
const isReplyMinutes = (value: unknown): value is number => typeof value === 'number' && Number.isSafeInteger(value) && value > 0;

/** The summary book-details-step.ts stores after a 201: what was sent, name and email trimmed, and the answer's
 * replyMinutes when it is usable; without one, /done keeps the 24 hours text. */
export function doneSummary(sent: Omit<DoneSummary, 'replyMinutes'>, answer: Answer): DoneSummary {
  const { replyMinutes } = (answer?.data ?? {}) as { replyMinutes?: unknown };
  const summary = { name: sent.name.trim(), email: sent.email.trim(), type: sent.type, start: sent.start, end: sent.end, tz: sent.tz };
  return isReplyMinutes(replyMinutes) ? { ...summary, replyMinutes } : summary;
}

const isTime = (value: unknown): value is string => typeof value === 'string' && Number.isFinite(Date.parse(value));
/** 'Deep dive · 60 min' (designs 04, 07). */
const callLine = (call: (typeof CALL_TYPES)[number]) => `${call.name} · ${call.minutes} min`;

/** The stored summary when it is complete and well-formed, else null (then /done stays neutral). */
export function parseDoneSummary(raw: string | null): DoneSummary | null {
  let value: unknown;
  try {
    value = JSON.parse(raw ?? '');
  } catch {
    return null;
  }
  if (!value || typeof value !== 'object') return null;
  const { name, email, type, start, end, tz, replyMinutes } = value as Record<string, unknown>;
  if (typeof name !== 'string' || !name.trim() || typeof email !== 'string' || !email.trim()) return null;
  const call = CALL_TYPES.find((c) => c.minutes === type);
  if (!call || !isTime(start) || !isTime(end) || !isZone(tz)) return null;
  // A replyMinutes that is not usable is dropped: the page then keeps the 24 hours text.
  return { name, email, type: call.minutes, start, end, tz, ...(isReplyMinutes(replyMinutes) ? { replyMinutes } : {}) };
}

// Design 04. A summary with the 201 answer's replyMinutes states that window instead of 24 hours (DD-31).
const LATER = 'I’ll look at your request and reply within 24 hours. Until then the time is held for you.';
const later = (s: DoneSummary) => (s.replyMinutes === undefined ? LATER : LATER.replace('24 hours', replyWindowText(s.replyMinutes)));

/** /done texts (design 04). Guest strings pass through as they are: the page sets them as text, never as markup. */
export function doneView(s: DoneSummary | null): DoneView {
  if (!s) return { thanks: `Thanks. ${LATER}`, call: null, when: null, zone: null, now: 'A copy of this request is on its way to your email.' };
  const call = CALL_TYPES.find((c) => c.minutes === s.type);
  return {
    thanks: `Thanks, ${s.name.trim().split(/\s+/)[0]}. ${later(s)}`, // first word of the name (owner item, copy.md)
    call: call ? callLine(call) : null,
    when: whenLine(Date.parse(s.start), Date.parse(s.end), s.tz),
    zone: s.tz,
    now: `A copy of this request is on its way to ${s.email}.`,
  };
}

// /cancel (design 07; L8 READINESS run 2, I17, I19): routes/cancel.ts is the authority; these tables map its answers.
/** What /cancel shows for the GET /api/cancel answer. */
export type CancelView =
  | { kind: 'asking'; call: string; when: string }
  | { kind: 'already' | 'declined' | 'expired' | 'invalid' | 'failed' };
/** What "Cancel the call" does with the POST /api/cancel answer: show a view, or stay on asking with an alert. */
export type CancelOutcome =
  | { kind: 'cancelled' | 'declined' | 'expired' | 'invalid' }
  | { kind: 'retry' | 'error'; message: string };

/** GET answer → view. A 200 counts only as the full contract (a known status, a CALL_TYPES number, two times). */
export function cancelView(answer: Answer, tz: string): CancelView {
  if (answer?.status === 404) return { kind: 'invalid' };
  const { status, type, start, end } = (answer?.data ?? {}) as Record<string, unknown>;
  const call = CALL_TYPES.find((c) => c.minutes === type);
  if (answer?.status !== 200 || !call || !isTime(start) || !isTime(end)) return { kind: 'failed' };
  if (status === 'pending' || status === 'confirmed') {
    return { kind: 'asking', call: callLine(call), when: `${whenLine(Date.parse(start), Date.parse(end), tz)} ${city(tz)}` };
  }
  if (status === 'cancelled') return { kind: 'already' };
  return status === 'declined' || status === 'expired' ? { kind: status } : { kind: 'failed' };
}

/** POST answer → outcome. 409 pending|confirmed: an owner decision held the row, nothing changed, so ask for a retry. */
export function cancelOutcome(answer: Answer): CancelOutcome {
  const { status, message } = (answer?.data ?? {}) as Record<string, unknown>;
  if (answer?.status === 200 && status === 'cancelled') return { kind: 'cancelled' };
  if (answer?.status === 404) return { kind: 'invalid' };
  if (answer?.status === 409 && (status === 'declined' || status === 'expired')) return { kind: status };
  if (answer?.status === 409 && (status === 'pending' || status === 'confirmed')) {
    return { kind: 'retry', message: 'Please try again in a moment.' };
  }
  return { kind: 'error', message: typeof message === 'string' && message ? message : SOMETHING_WRONG };
}

/** POST /api/cancel body: the note as typed (the API cleans and trims it). */
export const cancelBody = (id: string, token: string, note: string) => ({ id, token, note });
