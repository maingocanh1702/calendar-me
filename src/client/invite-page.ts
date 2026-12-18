// /invite?code=<code>: static single-use / VIP booking page.
// Fetches safe metadata from GET /api/invite?code=, then reuses initTimeStep and initDetailsStep with
// GET /api/slots?invite= and POST /api/bookings { inviteCode }.
import { HORIZON_MS, isInviteCallMinutes, type InviteCallMinutes } from '../data/meet';
import { initDetailsStep } from './book-details-step';
import { initTimeStep } from './book-time-step';
import { parseBookQuery } from './booking-form-rules';
import { guestDate, type ClockFormat, type Slot } from './slot-time-formatting';

const INVITE_CODE_RE = /^[A-Za-z0-9_-]{1,64}$/;
const PREFILL_PARAMS = ['name', 'email', 'lang', 'topic', 'link'];
const HORIZON_DAYS = Math.round(HORIZON_MS / (24 * 3_600_000));

export type InviteMeta = {
  type: InviteCallMinutes;
  label: string;
  autoApprove: boolean;
  ignoreNotice: boolean;
  expiresAt: string;
};

/** Extracts a syntactically valid invite code from `location.search`, or null when missing/malformed. */
export function parseInviteCode(search: string): string | null {
  const raw = new URLSearchParams(search).get('code')?.trim() ?? '';
  return raw && INVITE_CODE_RE.test(raw) ? raw : null;
}

/** Validates the JSON payload of GET /api/invite?code=, returning null when incomplete or malformed. */
export function parseInviteMeta(data: unknown): InviteMeta | null {
  if (!data || typeof data !== 'object' || Array.isArray(data)) return null;
  const d = data as Record<string, unknown>;
  if (!isInviteCallMinutes(d.type)) return null;
  if (typeof d.label !== 'string' || !d.label.trim() || d.label.trim().length > 80) return null;
  if (typeof d.autoApprove !== 'boolean' || typeof d.ignoreNotice !== 'boolean') return null;
  if (typeof d.expiresAt !== 'string' || !Number.isFinite(Date.parse(d.expiresAt))) return null;
  return {
    type: d.type,
    label: d.label.trim(),
    autoApprove: d.autoApprove,
    ignoreNotice: d.ignoreNotice,
    expiresAt: d.expiresAt,
  };
}

/** Guest-facing explanation shown on the inactive-link screen when GET /api/invite returns 404/410 or fails. */
export function inviteInactiveMessage(status: number, data: unknown): string {
  const err = data && typeof data === 'object' ? (data as { error?: unknown }).error : undefined;
  if (err === 'link_used') {
    return 'This personal link has already been used. You can still request a call from the public booking page.';
  }
  if (err === 'link_expired' || err === 'link_revoked' || status === 410) {
    return 'This personal link has expired or been revoked. You can still request a call from the public booking page.';
  }
  if (status === 404) {
    return 'We couldn’t find an active invite for this link. You can still request a call from the public booking page.';
  }
  return 'We couldn’t check this invite right now. Please try again in a moment, or request a call from the public booking page.';
}

/** Copy tailored to whether this personal invite auto-confirms (VIP) or goes through normal approval. */
export function inviteCopyFor(meta: InviteMeta) {
  return meta.autoApprove
    ? {
        badge: 'VIP invite',
        badgeClass: 'badge badge-firefly invite-badge',
        mobileApproval: 'Instant confirm',
        meetFact: 'Google Meet, invite sent immediately',
        approvalFact: 'Confirmed automatically — no approval wait',
        blurb: 'This personal invite lets you book directly onto my calendar. Pick any open time that works for you.',
        submitLabel: 'Book call',
        formNote: 'Your call will be confirmed right away and a Google Calendar invite with the Meet link will be emailed to you.',
      }
    : {
        badge: 'Personal invite',
        badgeClass: 'badge badge-rice invite-badge',
        mobileApproval: 'Approved by me',
        meetFact: 'Google Meet, link sent after approval',
        approvalFact: 'I review each request within 24 hours',
        blurb: 'This personal invite link is just for you. Pick a time and tell me a little about what you’d like to chat about.',
        submitLabel: 'Send request',
        formNote: 'Nothing is booked yet. Once I approve, you’ll get a Google Calendar invite with the Meet link.',
      };
}

const $ = <T = HTMLElement>(id: string) => document.getElementById(id) as unknown as T;

export async function initInvitePage() {
  const loadingEl = $('invite-loading');
  const invalidEl = $('invite-invalid');
  const invalidTitle = $('invite-invalid-title');
  const invalidReason = $('invite-invalid-reason');
  const bookRoot = $('book');

  let closeTimeSheets = () => {};

  function showInvalid(reason: string, heading = 'This personal link is no longer active') {
    closeTimeSheets();
    loadingEl.hidden = true;
    bookRoot.hidden = true;
    delete document.body.dataset.step;
    delete document.body.dataset.hasSlot;
    invalidTitle.textContent = heading;
    invalidReason.textContent = reason;
    invalidEl.hidden = false;
    document.title = 'Invite unavailable';
    invalidTitle.focus();
  }

  const code = parseInviteCode(location.search);
  if (!code) {
    showInvalid('This invite link is missing a valid code. You can still request a call from the public booking page.');
    return;
  }

  let status = 0;
  let data: unknown = null;
  try {
    const res = await fetch(`/api/invite?code=${encodeURIComponent(code)}`);
    status = res.status;
    data = await res.json().catch(() => null);
  } catch {
    status = 0;
  }

  const meta = status === 200 ? parseInviteMeta(data) : null;
  if (!meta) {
    const heading =
      status === 0 || status >= 500
        ? 'Couldn’t load this invite'
        : 'This personal link is no longer active';
    showInvalid(inviteInactiveMessage(status, data), heading);
    return;
  }

  const copy = inviteCopyFor(meta);
  const badgeEl = $('invite-badge');
  badgeEl.className = copy.badgeClass;
  badgeEl.textContent = copy.badge;
  $('invite-title').textContent = meta.label;
  $('invite-mobile-duration').textContent = `${meta.type} min`;
  $('invite-mobile-approval').textContent = copy.mobileApproval;
  $('invite-fact-duration').textContent = `${meta.type} minutes`;
  $('invite-fact-meet').textContent = copy.meetFact;
  $('invite-fact-approval').textContent = copy.approvalFact;
  $('invite-blurb').textContent = copy.blurb;
  $('send').textContent = copy.submitLabel;
  $('invite-form-note').textContent = copy.formNote;
  if (meta.ignoreNotice) {
    $('book-foot').textContent = `Only times I’m free are shown. Booking opens up to ${HORIZON_DAYS} days out.`;
  }

  loadingEl.hidden = true;
  invalidEl.hidden = true;
  bookRoot.hidden = false;
  document.body.dataset.step = 'time';
  document.title = `${meta.label} · Pick a time`;

  const query = parseBookQuery(location.search);
  let lastPicked: { slot: Slot; tz: string; fmt: ClockFormat } | null = null;
  let pendingTakenNotice: string | null = null;

  function stepUrl(step: 'time' | 'details', picked?: { slot: Slot; tz: string }): string {
    const url = new URL(location.href);
    for (const key of PREFILL_PARAMS) url.searchParams.delete(key);
    if (step === 'details' && picked) {
      url.searchParams.set('date', guestDate(picked.slot.startMs, picked.tz));
      url.searchParams.set('tz', picked.tz);
      url.searchParams.set('slot', picked.slot.start);
    } else {
      url.searchParams.delete('slot');
    }
    return `${url.pathname}${url.search}${url.hash}`;
  }

  function setStep(step: 'time' | 'details', focusHeading = true) {
    if (step !== 'time') closeTimeSheets();
    document.body.dataset.step = step;
    document.title = step === 'details' ? 'Your details' : `${meta!.label} · Pick a time`;
    window.scrollTo({ top: 0, behavior: 'instant' });
    if (!focusHeading) return;
    const headings = Array.from(document.querySelectorAll<HTMLElement>(`[data-heading="${step}"]`));
    headings.find((h) => h.offsetParent !== null)?.focus({ preventScroll: true });
  }

  try {
    history.replaceState({ step: 'time' }, '', stepUrl('time'));
  } catch {
    // History API unavailable in restricted contexts.
  }

  const details = initDetailsStep(
    meta.type,
    meta.label,
    (notice) => {
      lastPicked = null;
      const state = history.state as { step?: unknown } | null;
      if (state?.step === 'details') {
        pendingTakenNotice = notice;
        history.back();
        return;
      }
      setStep('time', false);
      void time.reload(notice);
    },
    query.prefill,
    {
      inviteCode: code,
      callLabel: meta.label,
      turnstileSiteKey: bookRoot.dataset.turnstileKey || undefined,
      onLinkInactive(message) {
        showInvalid(`${message} You can still request a call from the public booking page.`);
      },
    },
  );

  const time = initTimeStep(
    meta.type,
    (slot, tz, fmt) => {
      lastPicked = { slot, tz, fmt };
      details.show(slot, tz, fmt);
      setStep('details');
      try {
        history.pushState({ step: 'details', start: slot.start }, '', stepUrl('details', { slot, tz }));
      } catch {
        // ignore
      }
    },
    {
      date: query.date,
      tz: query.tz,
      slot: query.slot,
      inviteCode: code,
      onInviteInvalid(message) {
        showInvalid(`${message} You can still request a call from the public booking page.`);
      },
    },
  );
  closeTimeSheets = () => time.closeSheets();

  for (const button of Array.from(document.querySelectorAll('[data-change-time]'))) {
    button.addEventListener('click', () => {
      const state = history.state as { step?: unknown } | null;
      if (state?.step === 'details') {
        history.back();
      } else {
        setStep('time');
      }
    });
  }

  window.addEventListener('popstate', (event) => {
    time.closeSheets();
    if (bookRoot.hidden) return;
    if (pendingTakenNotice !== null) {
      const notice = pendingTakenNotice;
      pendingTakenNotice = null;
      setStep('time', false);
      void time.reload(notice);
      return;
    }
    const state = event.state as { step?: unknown } | null;
    if (state?.step === 'details' && lastPicked) {
      const activeTz = time.getZone();
      details.show(lastPicked.slot, activeTz, time.getClockFormat());
      try {
        history.replaceState({ step: 'details', start: lastPicked.slot.start }, '', stepUrl('details', { slot: lastPicked.slot, tz: activeTz }));
      } catch {
        // ignore
      }
      setStep('details', true);
    } else {
      setStep('time', true);
    }
  });
}
