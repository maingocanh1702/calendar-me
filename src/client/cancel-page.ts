// /cancel (design 07; spec §2 item 8; L8 READINESS run 2, I17–I20): GET /api/cancel picks the view, "Cancel the call"
// POSTs the note. What each answer does is the pure tables cancelView and cancelOutcome (booking-form-rules.ts). The
// page sets only the two summary lines and the alert, through textContent; every other string is static markup.
import { cancelBody, cancelOutcome, cancelView, type Answer } from './booking-form-rules';
import { pickZone } from './slot-time-formatting';

// Unconstrained cast: see the note on `$` in book-time-step.ts (workers-types' Element merges into the DOM one).
const $ = <T = HTMLElement>(id: string) => document.getElementById(id) as unknown as T;

/** The answer as the tables read it: status and JSON body (null when it is not JSON), or null when none arrived. */
async function ask(url: string, init?: RequestInit): Promise<Answer> {
  try {
    const res = await fetch(url, init);
    return { status: res.status, data: await res.json().catch(() => null) };
  } catch {
    return null; // network failure
  }
}

/** Shows the block whose data-view is `view` and hides the others; `focus` moves focus to its heading. */
function show(view: string, focus = false) {
  const blocks = Array.from(document.querySelectorAll<HTMLElement>('[data-view]'));
  for (const block of blocks) block.hidden = block.dataset.view !== view;
  if (focus) blocks.find((b) => b.dataset.view === view)?.querySelector('h1')?.focus();
}

export function initCancelPage() {
  const query = new URLSearchParams(location.search);
  const id = query.get('id') ?? '';
  const token = query.get('token') ?? '';
  const send = $<HTMLButtonElement>('cancel-send');
  const note = $<HTMLTextAreaElement>('cancel-note');
  const alertLine = $('cancel-error');

  send.addEventListener('click', async () => {
    if (send.disabled) return;
    send.disabled = true; // no second send while this one runs (I20)
    alertLine.textContent = '';
    const outcome = cancelOutcome(
      await ask('/api/cancel', {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify(cancelBody(id, token, note.value)),
      }),
    );
    if (outcome.kind === 'retry' || outcome.kind === 'error') {
      send.disabled = false;
      send.focus(); // disabling the button dropped focus; give it back before the alert text so the move does not cut it off
      alertLine.textContent = outcome.message;
      return;
    }
    show(outcome.kind, true);
  });

  // A back/forward-cache restore can bring the page back with the button still disabled.
  window.addEventListener('pageshow', (event) => {
    if (event.persisted) send.disabled = false;
  });

  // The guest's zone, as /book picks it. On load the view changes without moving focus.
  const tz = pickZone(Intl.DateTimeFormat().resolvedOptions().timeZone);
  ask(`/api/cancel?${new URLSearchParams({ id, token })}`)
    .then((answer) => {
      const view = cancelView(answer, tz);
      if (view.kind === 'asking') {
        $('cancel-call').textContent = view.call;
        $('cancel-when').textContent = view.when;
      }
      show(view.kind);
    })
    .catch(() => show('failed'));
}
