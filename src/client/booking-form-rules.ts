// Booking form rules in the browser. `routes/bookings.ts` is the server authority; these checks mirror
// its limits and messages so guests get instant feedback without a round trip.
import { CALL_LANGUAGES, DEFAULT_LANGUAGE, findCallType, isCallLanguage, MAX_EXTRA_GUESTS, PAGE_COPY } from '../data/meet';
import { replyWindowText } from '../data/reply-window';
import { clean, countLinks } from '../worker/lib/security';
import { canonicalZone, city, isIsoDate, isZone, pickZone, whenLine, type ClockFormat } from './slot-time-formatting';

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

export const GUEST_ERROR_MESSAGE = {
  invalid: FIELD_MESSAGE.email,
  self_dup: 'That’s already your email address.',
  dup: 'Duplicate guest email address.',
  too_many: `Add at most ${MAX_EXTRA_GUESTS} extra guest emails.`,
} as const;

/** The fields that show their own inline message. */
export type InlineField = keyof typeof FIELD_MESSAGE;
export type FormValues = Record<InlineField, string>;

export const SOMETHING_WRONG = 'Something went wrong. Please try again.';
export const SLOT_TAKEN = 'That time was just taken.';

const topicText = (topic: string) => clean(topic).replace(/\n{3,}/g, '\n\n').trim();
const thousands = (n: number) => n.toLocaleString('en-US');

/** Messages of the failing fields, each judged as readFields judges it. */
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

/** '130 / 1,000': counts what the topic check counts. */
export const topicCounter = (topic: string) => `${thousands(topicText(topic).length)} / ${thousands(TOPIC_MAX)}`;

/** Clamps an auto-growing textarea height between minPx and maxPx; returns overflow flag. */
export function clampTextareaHeight(
  scrollHeight: number,
  minPx: number,
  maxPx: number,
): { height: number; scrollable: boolean } {
  const low = Number.isFinite(minPx) ? Math.max(0, minPx) : 0;
  const high = Number.isFinite(maxPx) ? Math.max(low, maxPx) : low;
  const measured = Number.isFinite(scrollHeight) ? scrollHeight : low;
  const height = Math.min(high, Math.max(low, measured));
  return { height, scrollable: measured > high };
}

/** Mobile-only placeholder for textarea#topic: desktop keeps the full hint below instead. */
export const TOPIC_MOBILE_PLACEHOLDER = PAGE_COPY.topicHint;

/** Returns the topic placeholder on phones and an empty string on desktop so desktop layout and screen readers stay unchanged. */
export function topicPlaceholder(isMobile: boolean): string {
  return isMobile ? TOPIC_MOBILE_PLACEHOLDER : '';
}

/**
 * True when inline topic textarea styles set by mobile auto-grow must be cleared on desktop.
 * Keeps desktop users' manual `resize: vertical` inline height intact when mobile styles were never applied.
 */
export function shouldClearTopicInlineStyle(isMobile: boolean, appliedMobileStyle: boolean): boolean {
  return !isMobile && appliedMobileStyle;
}

/** True when the optional Website/Social field must be expanded on mobile (has value, active error, or user opened it). */
export function shouldExpandLinkField(linkValue: string, linkError: string, userOpened: boolean): boolean {
  return userOpened || clean(linkValue).trim() !== '' || clean(linkError).trim() !== '';
}

/** Cleans and trims optional extra guest inputs, dropping blank rows before submitting. */
export function normalizeExtraGuests(guests: readonly string[]): string[] {
  return guests.map((g) => clean(g).trim()).filter(Boolean);
}

/** Per-row inline validation for optional extra guest inputs. */
export function guestErrors(guests: readonly string[], primaryEmail: string): Array<string | null> {
  const primaryLower = clean(primaryEmail).trim().toLowerCase();
  const seen = new Set<string>();
  let nonBlankCount = 0;
  return guests.map((raw) => {
    const email = clean(raw).trim();
    if (!email) return null;
    nonBlankCount += 1;
    if (nonBlankCount > MAX_EXTRA_GUESTS) return GUEST_ERROR_MESSAGE.too_many;
    if (email.length > EMAIL_MAX || !EMAIL_RE.test(email)) return GUEST_ERROR_MESSAGE.invalid;
    const lower = email.toLowerCase();
    if (primaryLower && lower === primaryLower) return GUEST_ERROR_MESSAGE.self_dup;
    if (seen.has(lower)) return GUEST_ERROR_MESSAGE.dup;
    seen.add(lower);
    return null;
  });
}

export type BookingInput = FormValues & {
  type: number;
  start: string;
  language: string;
  tz: string;
  website: string;
  elapsed: number;
  token: string;
  guests?: readonly string[];
  inviteCode?: string;
};

/** Minimum form fill time enforced by routes/bookings.ts. */
export const MIN_FILL_MS = 2000;

/** Remaining ms to wait before posting so fast prefilled submits satisfy MIN_FILL_MS. */
export function minFillRemainingMs(elapsedMs: number): number {
  if (!Number.isFinite(elapsedMs) || elapsedMs <= 0) return MIN_FILL_MS;
  return Math.max(0, Math.ceil(MIN_FILL_MS - elapsedMs));
}

/** POST /api/bookings body, as readFields reads it. */
export function bookingBody(i: BookingInput) {
  const guests = i.guests ? normalizeExtraGuests(i.guests) : [];
  const inviteCode = i.inviteCode?.trim();
  return {
    type: i.type,
    start: i.start,
    name: i.name,
    email: i.email,
    language: isCallLanguage(i.language) ? i.language : DEFAULT_LANGUAGE,
    topic: i.topic,
    link: i.link.trim(),
    tz: i.tz,
    ...(guests.length ? { guests } : {}),
    ...(inviteCode ? { inviteCode } : {}),
    token: i.token,
    website: i.website,
    elapsed: Math.round(i.elapsed),
  };
}

export type Answer = { status: number; data: unknown } | null;
export type Outcome =
  | { kind: 'done' }
  | { kind: 'field'; field: InlineField | 'guests'; message: string }
  | { kind: 'slot_taken'; message: string }
  | { kind: 'link_inactive'; message: string }
  | { kind: 'form'; message: string };

const LINK_INACTIVE_ERRORS = new Set(['link_invalid', 'link_revoked', 'link_expired', 'link_used']);

export function outcomeFor(answer: Answer): Outcome {
  if (answer?.status === 201) return { kind: 'done' };
  const data = (answer?.data ?? {}) as { error?: unknown; field?: unknown; message?: unknown };
  const message = typeof data.message === 'string' && data.message ? data.message : SOMETHING_WRONG;
  if (answer?.status === 409 && data.error === 'slot_taken') return { kind: 'slot_taken', message: SLOT_TAKEN };
  if (typeof data.error === 'string' && LINK_INACTIVE_ERRORS.has(data.error)) {
    return { kind: 'link_inactive', message };
  }
  const field = data.field;
  if (
    answer?.status === 400 &&
    data.error === 'field' &&
    typeof field === 'string' &&
    (Object.hasOwn(FIELD_MESSAGE, field) || field === 'guests')
  ) {
    return { kind: 'field', field: field as InlineField | 'guests', message };
  }
  return { kind: 'form', message };
}

/** sessionStorage key of the /done summary, written after a 201. */
export const DONE_KEY = 'meets.done';
export type DoneSummary = {
  name: string;
  email: string;
  type: number;
  start: string;
  end: string;
  tz: string;
  replyMinutes?: number;
  status?: 'confirmed';
  callLabel?: string;
};
export type DoneView = { thanks: string; call: string | null; when: string | null; zone: string | null; now: string };

const isReplyMinutes = (value: unknown): value is number => typeof value === 'number' && Number.isSafeInteger(value) && value > 0;

const CALL_LABEL_MAX = 80;
const cleanCallLabel = (raw: unknown): string | undefined => {
  if (typeof raw !== 'string') return undefined;
  const v = clean(raw).replace(/\s+/g, ' ').trim();
  return v && v.length <= CALL_LABEL_MAX ? v : undefined;
};

export function doneSummary(
  sent: Omit<DoneSummary, 'replyMinutes' | 'status'>,
  answer: Answer,
): DoneSummary {
  const { replyMinutes, status } = (answer?.data ?? {}) as { replyMinutes?: unknown; status?: unknown };
  const label = cleanCallLabel(sent.callLabel);
  const summary: DoneSummary = {
    name: sent.name.trim(),
    email: sent.email.trim(),
    type: sent.type,
    start: sent.start,
    end: sent.end,
    tz: sent.tz,
    ...(label ? { callLabel: label } : {}),
  };
  if (status === 'confirmed') return { ...summary, status: 'confirmed' };
  return isReplyMinutes(replyMinutes) ? { ...summary, replyMinutes } : summary;
}

const isTime = (value: unknown): value is string => typeof value === 'string' && Number.isFinite(Date.parse(value));
const callLine = (call: { name: string; minutes: number }) => `${call.name} · ${call.minutes} min`;

export function parseDoneSummary(raw: string | null): DoneSummary | null {
  let value: unknown;
  try {
    value = JSON.parse(raw ?? '');
  } catch {
    return null;
  }
  if (!value || typeof value !== 'object') return null;
  const { name, email, type, start, end, tz, replyMinutes, status, callLabel } = value as Record<string, unknown>;
  if (typeof name !== 'string' || !name.trim() || typeof email !== 'string' || !email.trim()) return null;
  const call = typeof type === 'number' ? findCallType(type) : undefined;
  if (!call || !isTime(start) || !isTime(end) || !isZone(tz)) return null;
  const label = cleanCallLabel(callLabel);
  return {
    name,
    email,
    type: call.minutes,
    start,
    end,
    tz: canonicalZone(tz),
    ...(isReplyMinutes(replyMinutes) ? { replyMinutes } : {}),
    ...(status === 'confirmed' ? { status: 'confirmed' as const } : {}),
    ...(label ? { callLabel: label } : {}),
  };
}

const LATER = 'I’ll look at your request and reply within 24 hours. Until then the time is held for you.';
const later = (s: DoneSummary) => (s.replyMinutes === undefined ? LATER : LATER.replace('24 hours', replyWindowText(s.replyMinutes)));

export function doneView(s: DoneSummary | null, fmt: ClockFormat = '12h'): DoneView {
  if (!s) return { thanks: `Thanks. ${LATER}`, call: null, when: null, zone: null, now: 'A copy of this request is on its way to your email.' };
  const call = findCallType(s.type);
  const zone = canonicalZone(s.tz);
  const firstName = s.name.trim().split(/\s+/)[0];
  const callText = call ? callLine({ name: s.callLabel || call.name, minutes: call.minutes }) : null;
  if (s.status === 'confirmed') {
    return {
      thanks: `Thanks, ${firstName}. Your call is confirmed — a Google Calendar invite with the Meet link is on its way.`,
      call: callText,
      when: whenLine(Date.parse(s.start), Date.parse(s.end), zone, fmt),
      zone,
      now: `A Google Calendar invite with the Meet link has been sent to ${s.email}.`,
    };
  }
  return {
    thanks: `Thanks, ${firstName}. ${later(s)}`,
    call: callText,
    when: whenLine(Date.parse(s.start), Date.parse(s.end), zone, fmt),
    zone,
    now: `A copy of this request is on its way to ${s.email}.`,
  };
}

/** localStorage key for returning-guest autofill (never stores topic). */
export const GUEST_KEY = 'meets.guest';
export type FormPrefill = { name?: string; email?: string; language?: string; topic?: string; link?: string };
export type SavedGuest = { name?: string; email?: string; language?: string; link?: string };
export type BookQuery = { date: string | null; tz: string | null; slot: string | null; prefill: FormPrefill };

const parseLanguage = (raw: unknown): string | undefined => {
  if (typeof raw !== 'string') return undefined;
  const v = raw.trim().toLowerCase();
  const match = CALL_LANGUAGES.find((lang) => lang.code.toLowerCase() === v);
  return match?.code;
};

const cleanName = (raw: unknown): string | undefined => {
  if (typeof raw !== 'string') return undefined;
  const v = clean(raw).replace(/\s+/g, ' ').trim().slice(0, NAME_MAX);
  return v || undefined;
};

const cleanEmail = (raw: unknown): string | undefined => {
  if (typeof raw !== 'string') return undefined;
  const v = clean(raw).trim().slice(0, EMAIL_MAX);
  return v || undefined;
};

const cleanTopic = (raw: unknown): string | undefined => {
  if (typeof raw !== 'string') return undefined;
  const v = topicText(raw).slice(0, TOPIC_MAX);
  return v || undefined;
};

const cleanLink = (raw: unknown): string | undefined => {
  if (typeof raw !== 'string') return undefined;
  const v = clean(raw).trim().slice(0, LINK_MAX);
  return v || undefined;
};

/** Parses URL query parameters for /book/[type] (`?date=&tz=&slot=&name=&email=&lang=&topic=&link=`). */
export function parseBookQuery(search: string): BookQuery {
  const params = new URLSearchParams(search);
  const rawDate = params.get('date')?.trim() ?? '';
  const rawTz = params.get('tz')?.trim() ?? '';
  const normalizedTz = rawTz ? canonicalZone(rawTz) : '';
  const rawSlot = params.get('slot')?.trim() ?? '';
  const prefill: FormPrefill = {};
  const name = cleanName(params.get('name'));
  const email = cleanEmail(params.get('email'));
  const language = parseLanguage(params.get('lang'));
  const topic = cleanTopic(params.get('topic'));
  const link = cleanLink(params.get('link'));
  if (name) prefill.name = name;
  if (email) prefill.email = email;
  if (language) prefill.language = language;
  if (topic) prefill.topic = topic;
  if (link) prefill.link = link;
  return {
    date: isIsoDate(rawDate) ? rawDate : null,
    tz: normalizedTz && isZone(normalizedTz) ? normalizedTz : null,
    slot: rawSlot && isTime(rawSlot) ? rawSlot : null,
    prefill,
  };
}

/** Builds the returning-guest record stored in localStorage after a 201 (never stores topic). */
export function buildSavedGuest(input: { name: string; email: string; language: string; link: string }): SavedGuest {
  const saved: SavedGuest = {};
  const name = cleanName(input.name);
  const email = cleanEmail(input.email);
  const language = parseLanguage(input.language) ?? DEFAULT_LANGUAGE;
  const link = cleanLink(input.link);
  if (name) saved.name = name;
  if (email) saved.email = email;
  saved.language = language;
  if (link) saved.link = link;
  return saved;
}

/** Parses a meets.guest JSON string; drops unknown fields (including topic) and returns null when empty. */
export function parseSavedGuest(raw: string | null): SavedGuest | null {
  let value: unknown;
  try {
    value = JSON.parse(raw ?? '');
  } catch {
    return null;
  }
  if (!value || typeof value !== 'object' || Array.isArray(value)) return null;
  const obj = value as Record<string, unknown>;
  const saved: SavedGuest = {};
  const name = cleanName(obj.name);
  const email = cleanEmail(obj.email);
  const language = parseLanguage(obj.language);
  const link = cleanLink(obj.link);
  if (name) saved.name = name;
  if (email) saved.email = email;
  if (language) saved.language = language;
  if (link) saved.link = link;
  return Object.keys(saved).length ? saved : null;
}

/** Merges URL prefill with saved localStorage guest data: URL always wins, topic never comes from storage. */
export function mergePrefill(
  urlPrefill: FormPrefill,
  saved: SavedGuest | null,
): { values: FormPrefill; usedStorage: boolean; storageFields: Array<keyof SavedGuest> } {
  const values: FormPrefill = {};
  const storageFields: Array<keyof SavedGuest> = [];
  const pick = <K extends keyof SavedGuest>(key: K) => {
    if (urlPrefill[key] !== undefined) {
      values[key] = urlPrefill[key] as SavedGuest[K];
    } else if (saved?.[key] !== undefined) {
      if (key === 'language' && saved.language === DEFAULT_LANGUAGE) return;
      values[key] = saved[key];
      storageFields.push(key);
    }
  };
  pick('name');
  pick('email');
  pick('language');
  pick('link');
  if (urlPrefill.topic !== undefined) values.topic = urlPrefill.topic;
  return { values, usedStorage: storageFields.length > 0, storageFields };
}

/** Plans which prefill/autofill values to write into the DOM without overwriting existing user input. */
export function planPrefillApplication(
  merged: { values: FormPrefill; storageFields: ReadonlyArray<keyof SavedGuest> },
  existing: { name: string; email: string; language: string; topic: string; link: string },
): { write: FormPrefill; appliedStorageFields: Array<keyof SavedGuest> } {
  const fromStorage = new Set(merged.storageFields);
  const write: FormPrefill = {};
  const appliedStorageFields: Array<keyof SavedGuest> = [];

  for (const field of ['name', 'email', 'link'] as const) {
    const next = merged.values[field];
    if (next && !existing[field]) {
      write[field] = next;
      if (fromStorage.has(field)) appliedStorageFields.push(field);
    }
  }
  if (merged.values.topic && !existing.topic) {
    write.topic = merged.values.topic;
  }
  if (merged.values.language && existing.language === DEFAULT_LANGUAGE && merged.values.language !== DEFAULT_LANGUAGE) {
    write.language = merged.values.language;
    if (fromStorage.has('language')) appliedStorageFields.push('language');
  }
  return { write, appliedStorageFields };
}

export function readSavedGuest(): SavedGuest | null {
  try {
    return parseSavedGuest(localStorage.getItem(GUEST_KEY));
  } catch {
    return null;
  }
}

export function writeSavedGuest(guest: SavedGuest): void {
  try {
    localStorage.setItem(GUEST_KEY, JSON.stringify(guest));
  } catch {
    // storage unavailable or blocked
  }
}

export function clearSavedGuest(): void {
  try {
    localStorage.removeItem(GUEST_KEY);
  } catch {
    // storage unavailable or blocked
  }
}

export type CancelView =
  | { kind: 'asking'; call: string; when: string }
  | { kind: 'already' | 'declined' | 'expired' | 'invalid' | 'failed' };
export type CancelOutcome =
  | { kind: 'cancelled' | 'declined' | 'expired' | 'invalid' }
  | { kind: 'retry' | 'error'; message: string };

export function cancelView(answer: Answer, tz: string, fmt: ClockFormat = '12h'): CancelView {
  if (answer?.status === 404) return { kind: 'invalid' };
  const { status, type, start, end } = (answer?.data ?? {}) as Record<string, unknown>;
  const call = typeof type === 'number' ? findCallType(type) : undefined;
  if (answer?.status !== 200 || !call || !isTime(start) || !isTime(end)) return { kind: 'failed' };
  if (status === 'pending' || status === 'confirmed') {
    const zone = pickZone(tz);
    return { kind: 'asking', call: callLine(call), when: `${whenLine(Date.parse(start), Date.parse(end), zone, fmt)} ${city(zone)}` };
  }
  if (status === 'cancelled') return { kind: 'already' };
  return status === 'declined' || status === 'expired' ? { kind: status } : { kind: 'failed' };
}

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

export const cancelBody = (id: string, token: string, note: string) => ({ id, token, note });
