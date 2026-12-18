// Step 2 of /book/[type]: summary, inline validation, Turnstile, and POST /api/bookings.
import { SITE_CONFIG } from '../config';
import { DEFAULT_LANGUAGE } from '../data/meet';
import {
  DONE_KEY,
  bookingBody,
  doneSummary,
  fieldErrors,
  outcomeFor,
  topicCounter,
  type Answer,
  type FormValues,
  type InlineField,
} from './booking-form-rules';
import { slotSummary, type Slot } from './slot-time-formatting';

const TURNSTILE_URL = 'https://challenges.cloudflare.com/turnstile/v0/api.js?render=explicit';
const TOKEN_WAIT_MS = 5000; // on submit, wait this long for a token still on its way, then send '' (API: 403 captcha)
const FIELDS: InlineField[] = ['name', 'email', 'topic', 'link'];

type Turnstile = { render(box: HTMLElement, options: Record<string, unknown>): string; reset(widget: string): void };
const turnstile = () => (window as unknown as { turnstile?: Turnstile }).turnstile;
// Unconstrained cast: see the note on `$` in book-time-step.ts (workers-types' Element merges into the DOM one).
const $ = <T = HTMLElement>(id: string) => document.getElementById(id) as unknown as T;

export function initDetailsStep(
  type: number,
  callName: string,
  onTaken: (notice: string) => void,
  turnstileSiteKey: string = SITE_CONFIG.turnstileSiteKey,
) {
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
  const sendLabel = send.textContent ?? '';
  let slot: Slot | null = null;
  let tz = '';
  let shownAt = 0;
  let token = '';
  let widget: string | null = null;
  let loading: Promise<void> | null = null;
  let blocked = false; // the Turnstile script did not load: no token will come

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
      // A widget that cannot reset leaves the token empty: the next submit gets the API's captcha message.
    }
  }

  function showError(field: InlineField, message: string) {
    $(`${field}-error`).textContent = message;
    if (message) inputs[field].setAttribute('aria-invalid', 'true');
    else inputs[field].removeAttribute('aria-invalid');
  }

  for (const field of FIELDS) inputs[field].addEventListener('input', () => showError(field, ''));
  inputs.topic.addEventListener('input', () => (counter.textContent = topicCounter(inputs.topic.value)));

  form.addEventListener('submit', async (event) => {
    event.preventDefault();
    const picked = slot; // the answer belongs to the slot picked when Send was pressed
    if (!picked || send.disabled) return;
    const values = Object.fromEntries(FIELDS.map((f) => [f, inputs[f].value])) as FormValues;
    const errors = fieldErrors(values);
    formError.textContent = '';
    for (const field of FIELDS) showError(field, errors[field] ?? '');
    const firstBad = FIELDS.find((f) => errors[f]);
    if (firstBad) {
      inputs[firstBad].focus();
      return;
    }

    send.disabled = true;
    send.textContent = 'Sending…';
    let answer: Answer;
    try {
      const langControl = form.elements.namedItem('language') as RadioNodeList | HTMLInputElement | null;
      const language = langControl?.value || DEFAULT_LANGUAGE;
      const body = bookingBody({
        ...values,
        type,
        start: picked.start,
        language,
        tz,
        website: honeypot.value,
        elapsed: performance.now() - shownAt,
        token: await waitForToken(),
      });
      const res = await fetch('/api/bookings', { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(body) });
      answer = { status: res.status, data: await res.json().catch(() => null) };
    } catch {
      answer = null; // no answer at all: network failure
    }

    const outcome = outcomeFor(answer);
    if (outcome.kind === 'done') {
      const summary = doneSummary({ name: values.name, email: values.email, type, start: picked.start, end: picked.end, tz }, answer);
      try {
        sessionStorage.setItem(DONE_KEY, JSON.stringify(summary));
      } catch {
        // Storage blocked: /done shows its neutral version.
      }
      location.assign('/done');
      return;
    }
    resetTurnstile();
    send.disabled = false;
    send.textContent = sendLabel;
    if (outcome.kind === 'field') {
      showError(outcome.field, outcome.message);
      inputs[outcome.field].focus();
    } else if (outcome.kind === 'slot_taken') onTaken(outcome.message);
    else {
      send.focus(); // disabling Send dropped focus; give it back before the alert text so the move does not cut it off
      formError.textContent = outcome.message;
    }
  });

  // Back from /done can restore this page from the back/forward cache as the successful send left it,
  // including the Turnstile token that send already spent: ask the widget for a fresh one.
  window.addEventListener('pageshow', (event) => {
    if (!event.persisted) return;
    send.disabled = false;
    send.textContent = sendLabel;
    resetTurnstile();
  });

  /** Fills the summary for the picked slot; the first call starts the fill timer and loads Turnstile. */
  function show(picked: Slot, zone: string) {
    slot = picked;
    tz = zone;
    const lines = slotSummary(picked, zone, callName);
    $('sum-when').textContent = lines.when;
    $('sum-zone').textContent = zone;
    $('sum-host').textContent = lines.hostTime;
    $('sum-mobile-title').textContent = lines.mobileTitle;
    $('sum-mobile-times').textContent = lines.mobileTimes;
    if (shownAt) return;
    shownAt = performance.now();
    // Blocked or offline: the box stays empty and Send posts an empty token (API: 403 with its captcha message).
    loadTurnstile().catch(() => (blocked = true));
  }

  return { show };
}
