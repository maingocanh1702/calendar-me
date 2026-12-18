// Step 1 of /book/[type] and /invite: month grid with today marker & zero-CLS skeleton loading,
// searchable timezone combobox, 12h/24h toggle, and times in the guest's zone (hiding the host time
// sublabel when offsets match). One GET /api/slots per load; zone/clock changes re-render locally.
import { HORIZON_MS, HOST, HOST_TIME_ZONE, HOST_TIME_ZONE_LABEL } from '../data/meet';
import { noticeTextFromSlots } from '../data/reply-window';
import { SOMETHING_WRONG } from './booking-form-rules';
import {
  addMonth,
  byGuestDate,
  clock,
  gmtLabel,
  guestDate,
  horizonMonths,
  inviteSlotsQuery,
  isSameOffsetAsHost,
  longDate,
  monthGrid,
  monthTitle,
  parseSlots,
  pickZone,
  readClockFormat,
  slotSummary,
  slotsQuery,
  writeClockFormat,
  type Cell,
  type ClockFormat,
  type Slot,
} from './slot-time-formatting';
import { initTzPicker } from './tz-picker';

export type TimeStepInitial = {
  date?: string | null;
  tz?: string | null;
  slot?: string | null;
  inviteCode?: string | null;
  onInviteInvalid?: (message: string) => void;
};

export type SelectionState = {
  day: string | null;
  picked: Slot | null;
  pendingDate: string | null;
  pendingSlot: string | null;
};

export type PauseState = {
  paused: boolean;
  pauseMessage: string;
};

/** Reads the optional `paused` / `pauseMessage` fields of GET /api/slots. Plain text only. */
export function parsePauseState(data: unknown): PauseState {
  if (!data || typeof data !== 'object') return { paused: false, pauseMessage: '' };
  const obj = data as { paused?: unknown; pauseMessage?: unknown };
  const paused = obj.paused === true;
  const pauseMessage = paused && typeof obj.pauseMessage === 'string' ? obj.pauseMessage.trim() : '';
  return { paused, pauseMessage };
}

/** Pure slot/day selection resolver used on load and timezone switches. */
export function resolveTimeSelection(
  slots: Slot[],
  tz: string,
  state: SelectionState,
  isLoading: boolean,
): { days: Map<string, Slot[]>; day: string | null; picked: Slot | null; pendingDate: string | null; pendingSlot: string | null } {
  if (isLoading) {
    return {
      days: new Map(),
      day: state.day,
      picked: state.picked,
      pendingDate: state.pendingDate,
      pendingSlot: state.pendingSlot,
    };
  }
  const days = byGuestDate(slots, tz);
  const picked = state.pendingSlot
    ? (slots.find((s) => s.start === state.pendingSlot) ?? null)
    : (slots.find((s) => s.start === state.picked?.start) ?? null);
  let day: string | null;
  if (picked) {
    day = guestDate(picked.startMs, tz);
  } else if (state.pendingDate && days.has(state.pendingDate)) {
    day = state.pendingDate;
  } else if (state.day && days.has(state.day)) {
    day = state.day;
  } else {
    day = [...days.keys()][0] ?? null;
  }
  return { days, day, picked, pendingDate: null, pendingSlot: null };
}

const $ = <T = HTMLElement>(id: string) => document.getElementById(id) as unknown as T;
const span = (className: string, text: string) => Object.assign(document.createElement('span'), { className, textContent: text });
const EMPTY_DAYS: ReadonlySet<string> = new Set();
const SKELETON_COUNT = 4;
const HORIZON_DAYS = Math.round(HORIZON_MS / (24 * 3_600_000));

export function initTimeStep(
  type: number,
  onNext: (slot: Slot, tz: string, fmt: ClockFormat) => void,
  initial: TimeStepInitial = {},
) {
  const grid = $('cal-days');
  const title = $('month-title');
  const prev = $<HTMLButtonElement>('prev-month');
  const next = $<HTMLButtonElement>('next-month');
  const dayTitle = $('day-title');
  const daySub = $('day-sub');
  const timesCol = $('times-col');
  const times = $('times');
  const status = $('time-status');
  const barText = $('bar-text');
  const barNext = $<HTMLButtonElement>('bar-next');
  const nextButton = $<HTMLTemplateElement>('next-template').content.firstElementChild as HTMLButtonElement;
  const noticeWords = document.getElementById('book-notice');
  const bookFoot = document.getElementById('book-foot');
  const pauseBanner = document.getElementById('pause-banner');
  const pauseMsg = document.getElementById('pause-msg');
  const tzNote = document.getElementById('tz-note');
  const clockButtons = Array.from(document.querySelectorAll<HTMLButtonElement>('[data-clock]'));

  let slots: Slot[] = [];
  let days = new Map<string, Slot[]>();
  let tz = initial.tz ? pickZone(initial.tz) : pickZone(Intl.DateTimeFormat().resolvedOptions().timeZone);
  let fmt: ClockFormat = readClockFormat();
  let isLoading = true;
  let pendingDate: string | null = initial.date ?? null;
  let pendingSlot: string | null = initial.slot ?? null;
  let day: string | null = null;
  let picked: Slot | null = null;

  const initialHorizon = horizonMonths(Date.now(), tz);
  let month = initialHorizon.first;
  if (pendingDate) {
    const requestedMonth = pendingDate.slice(0, 7);
    if (requestedMonth >= initialHorizon.first && requestedMonth <= initialHorizon.last) month = requestedMonth;
  }

  const hostNoteText = (ms: number) => `Host time is ${HOST_TIME_ZONE_LABEL} (${gmtLabel(HOST_TIME_ZONE, ms)}).`;
  if (tzNote && initial.tz) tzNote.textContent = hostNoteText(Date.now());

  const tzPicker = initTzPicker({
    initialZone: tz,
    initialFormat: fmt,
    onSelect(nextZone) {
      tz = nextZone;
      if (tzNote) tzNote.textContent = hostNoteText(Date.now());
      if (isLoading) {
        const h = horizonMonths(Date.now(), tz);
        const req = pendingDate?.slice(0, 7);
        month = req && req >= h.first && req <= h.last ? req : h.first;
        render();
      } else {
        regroup();
      }
    },
  });

  function syncClockToggle() {
    for (const btn of clockButtons) {
      btn.setAttribute('aria-pressed', String(btn.dataset.clock === fmt));
    }
  }

  for (const btn of clockButtons) {
    btn.addEventListener('click', () => {
      const nextFmt: ClockFormat = btn.dataset.clock === '24h' ? '24h' : '12h';
      if (nextFmt === fmt) return;
      fmt = nextFmt;
      writeClockFormat(fmt);
      syncClockToggle();
      tzPicker.setFormat(fmt);
      render();
    });
  }
  syncClockToggle();

  prev.addEventListener('click', () => {
    month = addMonth(month, -1);
    render();
  });
  next.addEventListener('click', () => {
    month = addMonth(month, 1);
    render();
  });
  barNext.addEventListener('click', () => picked && onNext(picked, tz, fmt));

  function updateTimesScrollState() {
    const hasMore = !isLoading && times.scrollHeight - times.scrollTop - times.clientHeight > 4;
    timesCol.dataset.more = String(hasMore);
  }
  times.addEventListener('scroll', updateTimesScrollState, { passive: true });
  window.addEventListener('resize', updateTimesScrollState, { passive: true });

  function regroup() {
    if (isLoading) {
      render();
      return;
    }
    const nextState = resolveTimeSelection(slots, tz, { day, picked, pendingDate, pendingSlot }, false);
    days = nextState.days;
    day = nextState.day;
    picked = nextState.picked;
    pendingDate = nextState.pendingDate;
    pendingSlot = nextState.pendingSlot;
    month = day ? day.slice(0, 7) : horizonMonths(Date.now(), tz).first;
    render();
  }

  function render(focus?: string) {
    const nowMs = Date.now();
    const today = guestDate(nowMs, tz);
    const { first, last } = horizonMonths(nowMs, tz);
    const had = document.activeElement;
    title.textContent = monthTitle(month);

    if (isLoading) {
      prev.disabled = true;
      next.disabled = true;
      grid.dataset.loading = 'true';
      grid.setAttribute('aria-busy', 'true');
      times.setAttribute('aria-busy', 'true');
      grid.replaceChildren(...monthGrid(month, EMPTY_DAYS).map((c) => cell(c, today)));
      dayTitle.textContent = '';
      const hostGmt = gmtLabel(HOST_TIME_ZONE, nowMs);
      daySub.textContent = isSameOffsetAsHost(nowMs, tz)
        ? `${HOST_TIME_ZONE_LABEL} time (${hostGmt})`
        : `Your time · Host: ${HOST_TIME_ZONE_LABEL} (${hostGmt})`;
      const skels = Array.from({ length: SKELETON_COUNT }, () => {
        const bar = document.createElement('div');
        bar.className = 'time-skel';
        bar.setAttribute('aria-hidden', 'true');
        return bar;
      });
      times.replaceChildren(...skels);
      document.body.dataset.hasSlot = 'false';
      barText.textContent = 'Pick a time to continue';
      barNext.disabled = true;
      timesCol.dataset.more = 'false';
      return;
    }

    delete grid.dataset.loading;
    grid.removeAttribute('aria-busy');
    times.removeAttribute('aria-busy');
    prev.disabled = month <= first;
    next.disabled = month >= last;
    grid.replaceChildren(...monthGrid(month, days).map((c) => cell(c, today)));
    const daySlots = day ? (days.get(day) ?? []) : [];
    dayTitle.textContent = day ? longDate(day) : '';
    const refMs = daySlots[0]?.startMs ?? nowMs;
    const hostGmt = gmtLabel(HOST_TIME_ZONE, refMs);
    const sameOffset =
      daySlots.length > 0 ? daySlots.every((s) => isSameOffsetAsHost(s.startMs, tz)) : isSameOffsetAsHost(nowMs, tz);
    daySub.textContent = sameOffset
      ? `${HOST_TIME_ZONE_LABEL} time (${hostGmt})`
      : `Your time · Host: ${HOST_TIME_ZONE_LABEL} (${hostGmt})`;
    times.replaceChildren(...daySlots.map(timeRow));
    document.body.dataset.hasSlot = String(Boolean(picked));
    barText.textContent = picked ? slotSummary(picked, tz, '', fmt).bar : 'Pick a time to continue';
    barNext.disabled = !picked;
    updateTimesScrollState();

    if (focus) document.querySelector<HTMLElement>(focus)?.focus();
    else if (had === prev && prev.disabled) next.focus();
    else if (had === next && next.disabled) prev.focus();
  }

  function cell(c: Cell, today: string): HTMLElement {
    if (!c || !c.open) {
      const blank = document.createElement('span');
      if (c) {
        blank.className = 'cal-closed';
        blank.textContent = String(c.day);
        if (c.date === today) {
          blank.dataset.today = 'true';
          blank.setAttribute('aria-current', 'date');
        }
      } else blank.setAttribute('aria-hidden', 'true');
      return blank;
    }
    const button = document.createElement('button');
    button.type = 'button';
    button.className = 'cal-day';
    button.textContent = String(c.day);
    button.dataset.date = c.date;
    if (c.date === today) {
      button.dataset.today = 'true';
      button.setAttribute('aria-current', 'date');
    }
    button.setAttribute('aria-label', longDate(c.date));
    button.setAttribute('aria-pressed', String(c.date === day));
    button.addEventListener('click', () => {
      day = c.date;
      picked = null;
      times.scrollTop = 0;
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
    const label = clock(slot.startMs, tz, fmt);
    const sameOffset = isSameOffsetAsHost(slot.startMs, tz);
    button.setAttribute('aria-pressed', String(slot.start === picked?.start));
    if (sameOffset) {
      button.setAttribute('aria-label', label);
      button.replaceChildren(span('time-main', label));
    } else {
      const hostLabel = `${clock(slot.startMs, HOST_TIME_ZONE, fmt)} ${HOST_TIME_ZONE_LABEL}`;
      button.setAttribute('aria-label', `${label}, ${hostLabel}`);
      button.replaceChildren(span('time-main', label), span('time-host', hostLabel));
    }
    button.addEventListener('click', () => {
      picked = slot;
      render(`[data-start="${slot.start}"]`);
    });
    row.appendChild(button);
    if (slot.start === picked?.start) {
      const go = nextButton.cloneNode(true) as HTMLButtonElement;
      go.addEventListener('click', () => onNext(slot, tz, fmt));
      row.appendChild(go);
    }
    return row;
  }

  async function load(notice = '') {
    isLoading = true;
    if (pauseBanner) pauseBanner.hidden = true;
    status.textContent = notice || 'Loading times…';
    render();
    if (notice) status.focus();
    let list: Slot[] | null = null;
    let pauseState: PauseState = { paused: false, pauseMessage: '' };
    try {
      const qs = initial.inviteCode ? inviteSlotsQuery(initial.inviteCode, Date.now()) : slotsQuery(type, Date.now());
      const res = await fetch(`/api/slots?${qs}`);
      if (initial.inviteCode && (res.status === 404 || res.status === 410)) {
        const body = (await res.json().catch(() => null)) as { message?: unknown } | null;
        const msg = typeof body?.message === 'string' && body.message ? body.message : 'This personal link is no longer active.';
        isLoading = false;
        initial.onInviteInvalid?.(msg);
        return;
      }
      const data: unknown = res.ok ? await res.json() : null;
      list = parseSlots(data);
      pauseState = parsePauseState(data);
      const rawNotice = data && typeof data === 'object' ? (data as { noticeHours?: unknown }).noticeHours : undefined;
      if (rawNotice === 0 && bookFoot) {
        bookFoot.textContent = `Only times I’m free are shown. Booking opens up to ${HORIZON_DAYS} days out.`;
      } else {
        const words = noticeTextFromSlots(data);
        if (noticeWords && words !== null) noticeWords.textContent = words;
      }
    } catch {
      list = null;
    }
    isLoading = false;
    if (!list) {
      slots = [];
      days = new Map();
      day = null;
      picked = null;
      if (pauseBanner) pauseBanner.hidden = true;
      status.textContent = [notice, SOMETHING_WRONG].filter(Boolean).join(' ');
      render();
      return;
    }
    slots = list;
    if (pauseState.paused) {
      if (pauseBanner) {
        pauseBanner.hidden = false;
        if (pauseMsg) {
          pauseMsg.textContent = pauseState.pauseMessage;
          pauseMsg.hidden = !pauseState.pauseMessage;
        }
        status.textContent = notice || '';
      } else {
        const fallback = [
          'Bookings are currently paused.',
          pauseState.pauseMessage,
          `Please email ${HOST.contactEmail}.`,
        ]
          .filter(Boolean)
          .join(' ');
        status.textContent = [notice, fallback].filter(Boolean).join(' ');
      }
    } else {
      if (pauseBanner) pauseBanner.hidden = true;
      status.textContent = notice || (list.length ? '' : 'No free times right now.');
    }
    regroup();
  }

  void load();
  return {
    reload: load,
    getClockFormat: () => fmt,
    getZone: () => tz,
  };
}
