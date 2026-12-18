// /cancel: GET /api/cancel picks the view, "Cancel the call" POSTs the note.
import { cancelBody, cancelOutcome, cancelView, type Answer } from './booking-form-rules';
import { pickZone, readClockFormat } from './slot-time-formatting';

const $ = <T = HTMLElement>(id: string) => document.getElementById(id) as unknown as T;

async function ask(url: string, init?: RequestInit): Promise<Answer> {
  try {
    const res = await fetch(url, init);
    return { status: res.status, data: await res.json().catch(() => null) };
  } catch {
    return null;
  }
}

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
    send.disabled = true;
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
      send.focus();
      alertLine.textContent = outcome.message;
      return;
    }
    show(outcome.kind, true);
  });

  window.addEventListener('pageshow', (event) => {
    if (event.persisted) send.disabled = false;
  });

  const tz = pickZone(Intl.DateTimeFormat().resolvedOptions().timeZone);
  const fmt = readClockFormat();
  ask(`/api/cancel?${new URLSearchParams({ id, token })}`)
    .then((answer) => {
      const view = cancelView(answer, tz, fmt);
      if (view.kind === 'asking') {
        $('cancel-call').textContent = view.call;
        $('cancel-when').textContent = view.when;
      }
      show(view.kind);
    })
    .catch(() => show('failed'));
}
