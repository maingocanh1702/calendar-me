// Step 1 of /book/[type] (designs 02, 05; spec §2 item 2; L8 READINESS I3–I5, I12): month grid, time zone select and
// times in the guest's zone. One GET /api/slots per load (again after slot_taken); a zone change re-groups the same
// slots without a request. Guest-visible text is set as textContent only.
import { HOST_TIME_ZONE, HOST_TIME_ZONE_LABEL } from '../data/meet';
import { noticeTextFromSlots } from '../data/reply-window';
import { SOMETHING_WRONG } from './booking-form-rules';
import {
  addMonth,
  byGuestDate,
  clock12,
  gmtLabel,
  guestDate,
  horizonMonths,
  hostClock,
  longDate,
  monthGrid,
  monthTitle,
  parseSlots,
  pickZone,
  slotSummary,
  slotsQuery,
  zoneOptions,
  type Cell,
  type Slot,
} from './slot-time-formatting';

// workers-types declares an HTMLRewriter `Element` that merges into the DOM one (append/remove overloads), so DOM
// subtypes such as HTMLSelectElement no longer extend HTMLElement for the checker: hence the plain cast here and
// appendChild/replaceChildren instead of append below.
const $ = <T = HTMLElement>(id: string) => document.getElementById(id) as unknown as T;
const span = (className: string, text: string) => Object.assign(document.createElement('span'), { className, textContent: text });

export function initTimeStep(type: number, onNext: (slot: Slot, tz: string) => void) {
  const grid = $('cal-days');
  const title = $('month-title');
  const prev = $<HTMLButtonElement>('prev-month');
  const next = $<HTMLButtonElement>('next-month');
  const zone = $<HTMLSelectElement>('tz');
  const dayTitle = $('day-title');
  const times = $('times');
  const status = $('time-status');
  const barText = $('bar-text');
  const barNext = $<HTMLButtonElement>('bar-next');
  const nextButton = $<HTMLTemplateElement>('next-template').content.firstElementChild as HTMLButtonElement;
  const noticeWords = document.getElementById('book-notice'); // the footer's "24 hours" (DD-31)

  let slots: Slot[] = [];
  let days = new Map<string, Slot[]>();
  let tz = pickZone(Intl.DateTimeFormat().resolvedOptions().timeZone);
  let month = horizonMonths(Date.now(), tz).first;
  let day: string | null = null;
  let picked: Slot | null = null;

  const nowMs = Date.now();
  const hostGmt = gmtLabel(HOST_TIME_ZONE, nowMs);
  for (const el of Array.from(document.querySelectorAll<HTMLElement>('[data-host-gmt]'))) el.textContent = hostGmt;
  for (const option of zoneOptions(tz, nowMs)) zone.add(new Option(option.label, option.id));
  zone.value = tz;
  zone.addEventListener('change', () => {
    tz = zone.value;
    regroup();
  });
  prev.addEventListener('click', () => {
    month = addMonth(month, -1);
    render();
  });
  next.addEventListener('click', () => {
    month = addMonth(month, 1);
    render();
  });
  barNext.addEventListener('click', () => picked && onNext(picked, tz));

  /** Groups the slots by guest date; keeps the picked slot while it is offered, else the day, else the first open day. */
  function regroup() {
    days = byGuestDate(slots, tz);
    picked = slots.find((s) => s.start === picked?.start) ?? null;
    day = picked ? guestDate(picked.startMs, tz) : day && days.has(day) ? day : ([...days.keys()][0] ?? null);
    month = day ? day.slice(0, 7) : horizonMonths(Date.now(), tz).first;
    render();
  }

  /**
   * Redraws the grid, the times and the mobile bar; `focus` (a selector) gets focus back after a click. A month arrow
   * that had focus and turns disabled here (a horizon edge, usually right after it was pressed) hands focus to the
   * other arrow, so focus does not fall to the page (WCAG 2.4.3).
   */
  function render(focus?: string) {
    const { first, last } = horizonMonths(Date.now(), tz);
    const had = document.activeElement;
    title.textContent = monthTitle(month);
    prev.disabled = month <= first;
    next.disabled = month >= last;
    grid.replaceChildren(...monthGrid(month, days).map(cell));
    dayTitle.textContent = day ? longDate(day) : '';
    times.replaceChildren(...(day ? (days.get(day) ?? []) : []).map(timeRow));
    barText.textContent = picked ? slotSummary(picked, tz, '').bar : 'Pick a time to continue';
    barNext.disabled = !picked;
    if (focus) document.querySelector<HTMLElement>(focus)?.focus();
    else if (had === prev && prev.disabled) next.focus();
    else if (had === next && next.disabled) prev.focus();
  }

  function cell(c: Cell): HTMLElement {
    if (!c || !c.open) {
      const blank = document.createElement('span');
      if (c) {
        blank.className = 'cal-closed';
        blank.textContent = String(c.day);
      } else blank.setAttribute('aria-hidden', 'true');
      return blank;
    }
    const button = document.createElement('button');
    button.type = 'button';
    button.className = 'cal-day';
    button.textContent = String(c.day);
    button.dataset.date = c.date;
    button.setAttribute('aria-label', longDate(c.date));
    button.setAttribute('aria-pressed', String(c.date === day));
    button.addEventListener('click', () => {
      day = c.date;
      picked = null;
      render(`[data-date="${c.date}"]`);
    });
    return button;
  }

  function timeRow(slot: Slot): HTMLElement {
    const row = document.createElement('div');
    row.className = 'time-row';
    const button = document.createElement('button');
    button.type = 'button';
    button.className = 'time';
    button.dataset.start = slot.start;
    const label = clock12(slot.startMs, tz);
    const hostTime = `${hostClock(slot.startMs)} ${HOST_TIME_ZONE_LABEL}`;
    button.setAttribute('aria-label', `${label}, ${hostTime}`);
    button.setAttribute('aria-pressed', String(slot.start === picked?.start));
    button.replaceChildren(span('time-main', label), span('time-host', hostTime));
    button.addEventListener('click', () => {
      picked = slot;
      render(`[data-start="${slot.start}"]`);
    });
    row.appendChild(button);
    if (slot.start === picked?.start) {
      const go = nextButton.cloneNode(true) as HTMLButtonElement; // desktop "Next" beside the picked time (design 02)
      go.addEventListener('click', () => onNext(slot, tz));
      row.appendChild(go);
    }
    return row;
  }

  /**
   * Fetches the slots. `notice` (slot_taken) stays in the status line in place of the loading text and gets focus,
   * so a screen reader reads it although it was written in the same tick its section was shown.
   */
  async function load(notice = '') {
    status.textContent = notice || 'Loading times…';
    if (notice) status.focus();
    let list: Slot[] | null = null;
    try {
      const res = await fetch(`/api/slots?${slotsQuery(type, Date.now())}`);
      const data: unknown = res.ok ? await res.json() : null;
      list = parseSlots(data);
      // The footer states the notice the answer reports, when it is one of the four values; else it keeps its default.
      const words = noticeTextFromSlots(data);
      if (noticeWords && words !== null) noticeWords.textContent = words;
    } catch {
      list = null; // network failure or a body that is not JSON
    }
    if (!list) {
      status.textContent = [notice, SOMETHING_WRONG].filter(Boolean).join(' ');
      return;
    }
    slots = list;
    status.textContent = notice || (list.length ? '' : 'No free times right now.');
    regroup();
  }

  render(); // the first horizon month, no open day yet
  void load();
  return { reload: load };
}
