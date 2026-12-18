// /done: hydrates the booking summary stored at submit, or stays neutral.
// Offers a client-side tentative .ics download (pending requests) and a Copy details action.
import { findCallType, HOST } from '../data/meet';
import { DONE_KEY, doneView, parseDoneSummary } from './booking-form-rules';
import { buildTentativeIcs, tentativeIcsFilename } from './ics';
import { readClockFormat } from './slot-time-formatting';

const COPY_FEEDBACK_MS = 1500;

/** Plain-text booking summary copied by the "Copy details" button on /done. */
export function formatDoneCopyText(view: {
  call: string;
  when: string;
  zone: string;
  status?: 'pending' | 'confirmed';
}): string {
  const statusLine = view.status === 'confirmed' ? 'Confirmed — invite sent' : 'Waiting for approval';
  return `${view.call} with ${HOST.name}\n${view.when} (${view.zone})\nStatus: ${statusLine}`;
}

async function copyText(text: string): Promise<boolean> {
  try {
    if (navigator.clipboard?.writeText) {
      await navigator.clipboard.writeText(text);
      return true;
    }
  } catch {
    // Fall through to execCommand fallback below.
  }
  try {
    const area = document.createElement('textarea');
    area.value = text;
    area.setAttribute('readonly', '');
    area.style.position = 'fixed';
    area.style.opacity = '0';
    document.body.appendChild(area);
    area.select();
    const exec = Reflect.get(document, 'execCommand');
    const ok = typeof exec === 'function' ? Boolean(exec.call(document, 'copy')) : false;
    area.remove();
    return ok;
  } catch {
    return false;
  }
}

export function initDonePage() {
  let raw: string | null = null;
  try {
    raw = sessionStorage.getItem(DONE_KEY);
  } catch {
    raw = null;
  }
  const summary = parseDoneSummary(raw);
  const view = doneView(summary, readClockFormat());
  const text = (id: string, value: string) => {
    const el = document.getElementById(id);
    if (el) el.textContent = value;
  };
  text('done-thanks', view.thanks);
  text('done-now', view.now);
  if (!summary || !view.call || !view.when || !view.zone) return;
  const isConfirmed = summary.status === 'confirmed';
  if (isConfirmed) {
    document.title = 'Call confirmed';
    const root = document.getElementById('done-root');
    if (root) root.dataset.status = 'confirmed';
    text('done-title', 'Call confirmed');
    text('done-status-text', 'Confirmed — invite sent');
    text('done-next', 'Join via the Google Meet link in your calendar invite.');
    text('done-foot-lead', 'Need to reschedule or cancel? Use the links inside your Google Calendar invite.');
  }
  text('done-call', view.call);
  text('done-when', view.when);
  text('done-zone', view.zone);
  for (const id of ['done-call-row', 'done-when-row', 'done-actions']) {
    document.getElementById(id)?.removeAttribute('hidden');
  }

  const callInfo = findCallType(summary.type);
  const icsBtn = document.getElementById('done-ics') as HTMLButtonElement | null;
  if (icsBtn && isConfirmed) {
    icsBtn.hidden = true;
  } else if (icsBtn && callInfo) {
    let activeIcsUrl: string | null = null;
    let revokeTimer: number | undefined;
    icsBtn.addEventListener('click', () => {
      if (activeIcsUrl) {
        URL.revokeObjectURL(activeIcsUrl);
        window.clearTimeout(revokeTimer);
      }
      const startMs = Date.parse(summary.start);
      const endMs = Date.parse(summary.end);
      const content = buildTentativeIcs({ callName: summary.callLabel || callInfo.name, startMs, endMs });
      const blob = new Blob([content], { type: 'text/calendar;charset=utf-8' });
      const url = URL.createObjectURL(blob);
      activeIcsUrl = url;
      const link = document.createElement('a');
      link.href = url;
      link.download = tentativeIcsFilename(startMs);
      document.body.appendChild(link);
      link.click();
      link.remove();
      revokeTimer = window.setTimeout(() => {
        if (activeIcsUrl === url) activeIcsUrl = null;
        URL.revokeObjectURL(url);
      }, 30_000);
    });
  }

  const copyBtn = document.getElementById('done-copy') as HTMLButtonElement | null;
  const copyLabel = document.getElementById('done-copy-label');
  const copyStatus = document.getElementById('done-copy-status');
  if (copyBtn && copyLabel) {
    const defaultLabel = copyLabel.textContent ?? 'Copy details';
    const copyPayload = formatDoneCopyText({
      call: view.call,
      when: view.when,
      zone: view.zone,
      status: isConfirmed ? 'confirmed' : 'pending',
    });
    let timer: number | undefined;
    copyBtn.addEventListener('click', async () => {
      const ok = await copyText(copyPayload);
      window.clearTimeout(timer);
      if (ok) {
        copyLabel.textContent = 'Copied';
        copyBtn.dataset.copied = 'true';
        if (copyStatus) copyStatus.textContent = 'Details copied to clipboard.';
      } else {
        copyLabel.textContent = 'Couldn’t copy';
        delete copyBtn.dataset.copied;
        if (copyStatus) copyStatus.textContent = 'Could not copy details.';
      }
      timer = window.setTimeout(() => {
        copyLabel.textContent = defaultLabel;
        delete copyBtn.dataset.copied;
        if (copyStatus) copyStatus.textContent = '';
      }, COPY_FEEDBACK_MS);
    });
  }
}
