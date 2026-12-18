// Step 2 of /book/[type] and /invite: summary, prefill & returning-guest autofill, optional extra
// guest emails, inline checks, Turnstile, and POST /api/bookings.
import { SITE_CONFIG } from '../config';
import { DEFAULT_LANGUAGE, MAX_EXTRA_GUESTS } from '../data/meet';
import {
  DONE_KEY,
  bookingBody,
  buildSavedGuest,
  clearSavedGuest,
  doneSummary,
  fieldErrors,
  guestErrors,
  mergePrefill,
  minFillRemainingMs,
  outcomeFor,
  planPrefillApplication,
  readSavedGuest,
  topicCounter,
  writeSavedGuest,
  type Answer,
  type FormPrefill,
  type FormValues,
  type InlineField,
} from './booking-form-rules';
import { slotSummary, type ClockFormat, type Slot } from './slot-time-formatting';

const TURNSTILE_URL = 'https://challenges.cloudflare.com/turnstile/v0/api.js?render=explicit';
const TOKEN_WAIT_MS = 5000;
const FIELDS: InlineField[] = ['name', 'email', 'topic', 'link'];

type Turnstile = { render(box: HTMLElement, options: Record<string, unknown>): string; reset(widget: string): void };
const turnstile = () => (window as unknown as { turnstile?: Turnstile }).turnstile;
const $ = <T = HTMLElement>(id: string) => document.getElementById(id) as unknown as T;

export type DetailsStepOptions = {
  inviteCode?: string;
  callLabel?: string;
  onLinkInactive?: (message: string) => void;
  turnstileSiteKey?: string;
};

export function initDetailsStep(
  type: number,
  callName: string,
  onTaken: (notice: string) => void,
  urlPrefill: FormPrefill = {},
  options: DetailsStepOptions = {},
) {
  const turnstileSiteKey = options.turnstileSiteKey || SITE_CONFIG.turnstileSiteKey;
  const form = $<HTMLFormElement>('details-form');
  const inputs = Object.fromEntries(FIELDS.map((f) => [f, $<HTMLInputElement | HTMLTextAreaElement>(f)])) as Record<
    InlineField,
    HTMLInputElement | HTMLTextAreaElement
  >;
  const honeypot = form.elements.namedItem('website') as HTMLInputElement;
  const counter = $('topic-count');
  const formError = $('form-error');
  const send = $<HTMLButtonElement>('send');
  const box = $('turnstile');
  const autofillNote = document.getElementById('autofill-note');
  const autofillClear = document.getElementById('autofill-clear') as HTMLButtonElement | null;
  const guestsList = document.getElementById('guests-list') as HTMLElement | null;
  const guestsAdd = document.getElementById('guests-add') as HTMLButtonElement | null;
  const guestsError = document.getElementById('guests-error') as HTMLElement | null;
  const guestRowTemplate = document.getElementById('guest-row-template') as HTMLTemplateElement | null;
  type GuestRow = { el: HTMLElement; input: HTMLInputElement; errorEl: HTMLElement; removeBtn: HTMLButtonElement };
  const guestRows: GuestRow[] = [];
  const sendLabel = send.textContent ?? '';
  let slot: Slot | null = null;
  let tz = '';
  let shownAt = 0;
  let token = '';
  let widget: string | null = null;
  let loading: Promise<void> | null = null;
  let blocked = false;

  function currentLanguage(): string {
    const control = form.elements.namedItem('language') as RadioNodeList | HTMLInputElement | null;
    return control?.value || DEFAULT_LANGUAGE;
  }

  function setLanguage(lang: string) {
    const radios = Array.from(form.querySelectorAll<HTMLInputElement>('input[type="radio"][name="language"]'));
    if (radios.length > 0) {
      for (const radio of radios) radio.checked = radio.value === lang;
    } else {
      const hidden = form.querySelector<HTMLInputElement>('input[type="hidden"][name="language"]');
      if (hidden) hidden.value = lang;
    }
  }

  // Apply URL query prefill + returning guest autofill only to empty fields so browser-restored input is never overwritten.
  const merged = mergePrefill(urlPrefill, readSavedGuest());
  const { write, appliedStorageFields } = planPrefillApplication(merged, {
    name: inputs.name.value,
    email: inputs.email.value,
    language: currentLanguage(),
    topic: inputs.topic.value,
    link: inputs.link.value,
  });
  if (write.name) inputs.name.value = write.name;
  if (write.email) inputs.email.value = write.email;
  if (write.topic) inputs.topic.value = write.topic;
  if (write.link) inputs.link.value = write.link;
  if (write.language) setLanguage(write.language);
  counter.textContent = topicCounter(inputs.topic.value);
  if (autofillNote && appliedStorageFields.length > 0) autofillNote.hidden = false;

  autofillClear?.addEventListener('click', () => {
    clearSavedGuest();
    const fromStorage = new Set(appliedStorageFields);
    if (fromStorage.has('name')) {
      inputs.name.value = '';
      showError('name', '');
    }
    if (fromStorage.has('email')) {
      inputs.email.value = '';
      showError('email', '');
    }
    if (fromStorage.has('link')) {
      inputs.link.value = '';
      showError('link', '');
    }
    if (fromStorage.has('language')) setLanguage(DEFAULT_LANGUAGE);
    if (autofillNote) autofillNote.hidden = true;
    const firstCleared = (['name', 'email', 'link'] as const).find((f) => fromStorage.has(f));
    (firstCleared ? inputs[firstCleared] : inputs.name).focus();
  });

  function loadTurnstile(): Promise<void> {
    loading ??= new Promise<void>((resolve, reject) => {
      const script = document.createElement('script');
      script.src = TURNSTILE_URL;
      script.async = true;
      script.onload = () => {
        try {
          widget = turnstile()?.render(box, {
            sitekey: turnstileSiteKey,
            theme: 'auto',
            callback: (t: string) => (token = t),
            'expired-callback': () => (token = ''),
            'error-callback': () => (token = ''),
          }) ?? null;
          resolve();
        } catch (error) {
          reject(error);
        }
      };
      script.onerror = () => reject(new Error('Turnstile script did not load'));
      document.head.appendChild(script);
    });
    return loading;
  }

  async function waitForToken(): Promise<string> {
    const end = performance.now() + TOKEN_WAIT_MS;
    while (!token && !blocked && performance.now() < end) await new Promise((r) => setTimeout(r, 150));
    return token;
  }

  function resetTurnstile() {
    token = '';
    try {
      if (widget !== null) turnstile()?.reset(widget);
    } catch {
      // Widget reset failed; next submit gets captcha error.
    }
  }

  function showError(field: InlineField, message: string) {
    $(`${field}-error`).textContent = message;
    if (message) inputs[field].setAttribute('aria-invalid', 'true');
    else inputs[field].removeAttribute('aria-invalid');
  }

  function setGuestRowError(row: GuestRow, message: string) {
    row.errorEl.textContent = message;
    if (message) row.input.setAttribute('aria-invalid', 'true');
    else row.input.removeAttribute('aria-invalid');
  }

  function syncGuestUi() {
    if (guestsList) guestsList.hidden = guestRows.length === 0;
    if (guestsAdd) guestsAdd.hidden = guestRows.length >= MAX_EXTRA_GUESTS;
    guestRows.forEach((row, idx) => {
      const n = idx + 1;
      row.input.id = `guest-email-${n}`;
      row.input.setAttribute('aria-label', `Additional guest email ${n}`);
      row.errorEl.id = `guest-email-${n}-error`;
      row.input.setAttribute('aria-describedby', row.errorEl.id);
      row.removeBtn.setAttribute('aria-label', `Remove guest email ${n}`);
    });
  }

  function validateGuestRows(): number {
    const errs = guestErrors(
      guestRows.map((r) => r.input.value),
      inputs.email.value,
    );
    if (guestsError) guestsError.textContent = '';
    let firstBad = -1;
    guestRows.forEach((row, idx) => {
      const msg = errs[idx] ?? '';
      setGuestRowError(row, msg);
      if (msg && firstBad === -1) firstBad = idx;
    });
    return firstBad;
  }

  function refreshErroredGuestRows() {
    if (guestsError) guestsError.textContent = '';
    const errs = guestErrors(
      guestRows.map((r) => r.input.value),
      inputs.email.value,
    );
    guestRows.forEach((row, idx) => {
      if (row.errorEl.textContent) setGuestRowError(row, errs[idx] ?? '');
    });
  }

  function addGuestRow() {
    if (!guestsList || !guestRowTemplate || guestRows.length >= MAX_EXTRA_GUESTS) return;
    const frag = guestRowTemplate.content.cloneNode(true) as DocumentFragment;
    const el = frag.querySelector<HTMLElement>('[data-guest-row]');
    const input = frag.querySelector<HTMLInputElement>('.guest-input');
    const errorEl = frag.querySelector<HTMLElement>('[data-guest-error]');
    const removeBtn = frag.querySelector<HTMLButtonElement>('.guest-remove');
    if (!el || !input || !errorEl || !removeBtn) return;

    const row: GuestRow = { el, input, errorEl, removeBtn };
    input.addEventListener('input', () => {
      setGuestRowError(row, '');
      refreshErroredGuestRows();
    });
    input.addEventListener('blur', () => {
      if (input.value.trim()) {
        const errs = guestErrors(
          guestRows.map((r) => r.input.value),
          inputs.email.value,
        );
        const idx = guestRows.indexOf(row);
        if (idx >= 0) setGuestRowError(row, errs[idx] ?? '');
      } else {
        setGuestRowError(row, '');
      }
    });
    removeBtn.addEventListener('click', () => {
      const idx = guestRows.indexOf(row);
      if (idx === -1) return;
      guestRows.splice(idx, 1);
      row.el.remove();
      syncGuestUi();
      refreshErroredGuestRows();
      const nextFocus = guestRows[Math.min(idx, guestRows.length - 1)]?.input ?? guestsAdd;
      nextFocus?.focus();
    });

    guestRows.push(row);
    guestsList.appendChild(el);
    syncGuestUi();
    input.focus();
  }

  guestsAdd?.addEventListener('click', addGuestRow);

  for (const field of FIELDS) {
    inputs[field].addEventListener('input', () => {
      showError(field, '');
      if (field === 'email') refreshErroredGuestRows();
    });
  }
  inputs.topic.addEventListener('input', () => (counter.textContent = topicCounter(inputs.topic.value)));

  form.addEventListener('submit', async (event) => {
    event.preventDefault();
    const picked = slot;
    if (!picked || send.disabled) return;
    const values = Object.fromEntries(FIELDS.map((f) => [f, inputs[f].value])) as FormValues;
    const errors = fieldErrors(values);
    formError.textContent = '';
    for (const field of FIELDS) showError(field, errors[field] ?? '');
    const firstBadGuest = validateGuestRows();
    const firstBad = FIELDS.find((f) => errors[f]);
    if (firstBad) {
      inputs[firstBad].focus();
      return;
    }
    if (firstBadGuest >= 0) {
      guestRows[firstBadGuest].input.focus();
      return;
    }

    send.disabled = true;
    send.textContent = 'Sending…';
    let answer: Answer;
    const language = currentLanguage();
    try {
      const resolvedToken = await waitForToken();
      for (let tries = 0; tries < 3; tries++) {
        const waitMs = minFillRemainingMs(performance.now() - shownAt);
        if (waitMs <= 0) break;
        await new Promise((r) => setTimeout(r, waitMs));
      }
      const body = bookingBody({
        ...values,
        guests: guestRows.map((r) => r.input.value),
        type,
        start: picked.start,
        language,
        tz,
        website: honeypot.value,
        elapsed: performance.now() - shownAt,
        token: resolvedToken,
        ...(options.inviteCode ? { inviteCode: options.inviteCode } : {}),
      });
      const res = await fetch('/api/bookings', { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(body) });
      answer = { status: res.status, data: await res.json().catch(() => null) };
    } catch {
      answer = null;
    }

    const outcome = outcomeFor(answer);
    if (outcome.kind === 'done') {
      writeSavedGuest(buildSavedGuest({ name: values.name, email: values.email, language, link: values.link }));
      const summary = doneSummary(
        {
          name: values.name,
          email: values.email,
          type,
          start: picked.start,
          end: picked.end,
          tz,
          ...(options.callLabel ? { callLabel: options.callLabel } : {}),
        },
        answer,
      );
      try {
        sessionStorage.setItem(DONE_KEY, JSON.stringify(summary));
      } catch {
        // Storage blocked: /done shows its neutral version.
      }
      location.assign(document.body.dataset.embed === '1' ? '/done?embed=1' : '/done');
      return;
    }
    resetTurnstile();
    send.disabled = false;
    send.textContent = sendLabel;
    if (outcome.kind === 'link_inactive') {
      if (options.onLinkInactive) {
        options.onLinkInactive(outcome.message);
        return;
      }
      send.focus();
      formError.textContent = outcome.message;
      return;
    }
    if (outcome.kind === 'field') {
      if (outcome.field === 'guests') {
        if (guestsError) guestsError.textContent = outcome.message;
        (guestRows[0]?.input ?? guestsAdd)?.focus();
      } else {
        showError(outcome.field, outcome.message);
        inputs[outcome.field].focus();
      }
    } else if (outcome.kind === 'slot_taken') onTaken(outcome.message);
    else {
      send.focus();
      formError.textContent = outcome.message;
    }
  });

  window.addEventListener('pageshow', (event) => {
    if (!event.persisted) return;
    send.disabled = false;
    send.textContent = sendLabel;
    resetTurnstile();
  });

  /** Fills the summary for the picked slot; the first call starts the fill timer and loads Turnstile. */
  function show(picked: Slot, zone: string, fmt: ClockFormat = '12h') {
    slot = picked;
    tz = zone;
    const lines = slotSummary(picked, zone, callName, fmt);
    $('sum-when').textContent = lines.when;
    $('sum-zone').textContent = zone;
    const sumHost = $('sum-host');
    sumHost.textContent = lines.hostTime;
    sumHost.hidden = !lines.hostTime;
    $('sum-mobile-title').textContent = lines.mobileTitle;
    $('sum-mobile-times').textContent = lines.mobileTimes;
    if (shownAt) return;
    shownAt = performance.now();
    loadTurnstile().catch(() => (blocked = true));
  }

  return { show };
}
