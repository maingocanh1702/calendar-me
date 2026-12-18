// /done (design 04; L8 READINESS I1, I9): the summary stored at submit, or the neutral version the page is built with.
// Every string goes in through textContent.
import { DONE_KEY, doneView, parseDoneSummary } from './booking-form-rules';

export function initDonePage() {
  let raw: string | null = null;
  try {
    raw = sessionStorage.getItem(DONE_KEY);
  } catch {
    raw = null; // storage blocked: neutral version
  }
  const view = doneView(parseDoneSummary(raw));
  const text = (id: string, value: string) => {
    const el = document.getElementById(id);
    if (el) el.textContent = value;
  };
  text('done-thanks', view.thanks);
  text('done-now', view.now);
  if (!view.call || !view.when || !view.zone) return;
  text('done-call', view.call);
  text('done-when', view.when);
  text('done-zone', view.zone);
  for (const id of ['done-call-row', 'done-when-row']) document.getElementById(id)?.removeAttribute('hidden');
}
