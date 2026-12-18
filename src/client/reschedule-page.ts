// /reschedule?id=&token=: guest self-service reschedule page.
// Reuses timezone combobox and 12h/24h toggle; fetches booking details from GET /api/reschedule
// and booking-excluded slots from GET /api/reschedule/slots; confirms move via POST /api/reschedule.
import {
  DEFAULT_NOTICE_HOURS,
  findCallType,
  HORIZON_MS,
  HOST,
  HOST_TIME_ZONE,
  HOST_TIME_ZONE_LABEL,
  isNoticeHours,
  MAX_RESCHEDULES,
  RESCHEDULE_NOTE_MAX,
  type NoticeHours,
} from '../data/meet';
import { noticeText, noticeTextFromSlots, replyWindowText } from '../data/reply-window';
import { clean } from '../worker/lib/security';
import { parsePauseState, type PauseState } from './book-time-step';
import { SOMETHING_WRONG, type Answer } from './booking-form-rules';
import {
  addMonth,
  byGuestDate,
  clock,
  gmtLabel,
  guestDate,
  horizonMonths,
  isSameOffsetAsHost,
  longDate,
  monthGrid,
  monthTitle,
  parseSlots,
  pickZone,
  readClockFormat,
  timeRange,
  whenLine,
  writeClockFormat,
  type Cell,
  type ClockFormat,
  type Slot,
} from './slot-time-formatting';
import { initTzPicker } from './tz-picker';

export type RescheduleBlockReason = 'past' | 'too_close' | 'limit_reached';
export type RescheduleBookingInfo = {
  status: 'pending' | 'confirmed';
  type: number;
  callName: string;
  start: string;
  end: string;
  startMs: number;
  endMs: number;
  guestTz: string;
  rescheduleCount: number;
  maxReschedules: number;
  noticeHours: NoticeHours;
};

export type RescheduleView =
  | { kind: 'ready'; booking: RescheduleBookingInfo }
  | { kind: 'blocked'; reason: RescheduleBlockReason; booking: RescheduleBookingInfo; copy: string }
  | { kind: 'terminal'; status: 'cancelled' | 'declined' | 'expired'; copy: string }
  | { kind: 'invalid' | 'failed' };

export type RescheduleOutcome =
  | {
      kind: 'success';
      status: 'pending' | 'confirmed';
      type: number;
      startMs: number;
      endMs: number;
      guestTz: string;
      rescheduleCount: number;
      maxReschedules: number;
      replyMinutes?: number;
    }
  | { kind: 'slot_taken'; message: string }
  | { kind: 'blocked'; reason: RescheduleBlockReason; message: string }
  | { kind: 'terminal'; status: 'cancelled' | 'declined' | 'expired'; message: string }
  | { kind: 'invalid' }
  | { kind: 'error'; message: string };

const isIsoTime = (v: unknown): v is string => typeof v === 'string' && Number.isFinite(Date.parse(v));
const callLine = (call: { name: string; minutes: number }) => `${call.name} · ${call.minutes} min`;

export function blockedCopy(reason: RescheduleBlockReason, maxReschedules: number, noticeHours: NoticeHours): string {
  if (reason === 'past') return 'This call has already started and can no longer be rescheduled.';
  if (reason === 'limit_reached') {
    return `This call has reached the maximum of ${maxReschedules} reschedules. If you still need to change plans, you can cancel below or email ${HOST.contactEmail}.`;
  }
  return `Calls can’t be rescheduled within ${noticeText(noticeHours)} of the start time. You can cancel below if you can’t make it.`;
}

export function terminalCopy(status: 'cancelled' | 'declined' | 'expired'): string {
  if (status === 'cancelled') return 'This call was cancelled.';
  if (status === 'declined') return 'This request was declined.';
  return 'This request expired.';
}

/** Pure mapping from GET /api/reschedule answer to one of the page views. */
export function rescheduleView(answer: Answer): RescheduleView {
  if (answer?.status === 404) return { kind: 'invalid' };
  if (answer?.status !== 200 || !answer.data || typeof answer.data !== 'object') return { kind: 'failed' };
  const d = answer.data as Record<string, unknown>;
  const status = d.status;
  if (status === 'cancelled' || status === 'declined' || status === 'expired') {
    return { kind: 'terminal', status, copy: terminalCopy(status) };
  }
  const call = typeof d.type === 'number' ? findCallType(d.type) : undefined;
  if ((status !== 'pending' && status !== 'confirmed') || !call || !isIsoTime(d.start) || !isIsoTime(d.end)) {
    return { kind: 'failed' };
  }
  const startMs = Date.parse(d.start);
  const endMs = Date.parse(d.end);
  if (!(startMs < endMs)) return { kind: 'failed' };

  const rescheduleCount = typeof d.rescheduleCount === 'number' && Number.isInteger(d.rescheduleCount) ? d.rescheduleCount : 0;
  const maxReschedules =
    typeof d.maxReschedules === 'number' && Number.isInteger(d.maxReschedules) && d.maxReschedules > 0
      ? d.maxReschedules
      : MAX_RESCHEDULES;
  const noticeHours: NoticeHours = isNoticeHours(d.noticeHours) ? d.noticeHours : DEFAULT_NOTICE_HOURS;
  const booking: RescheduleBookingInfo = {
    status,
    type: call.minutes,
    callName: callLine(call),
    start: d.start,
    end: d.end,
    startMs,
    endMs,
    guestTz: pickZone(d.guestTz),
    rescheduleCount,
    maxReschedules,
    noticeHours,
  };

  if (d.canReschedule === true) return { kind: 'ready', booking };
  const reason = d.reason;
  if (reason === 'past' || reason === 'too_close' || reason === 'limit_reached') {
    return { kind: 'blocked', reason, booking, copy: blockedCopy(reason, maxReschedules, noticeHours) };
  }
  return { kind: 'failed' };
}

/** Pure mapping from POST /api/reschedule answer to UI outcome. */
export function rescheduleOutcome(answer: Answer): RescheduleOutcome {
  if (answer?.status === 404) return { kind: 'invalid' };
  const d = (answer?.data && typeof answer.data === 'object' ? answer.data : {}) as Record<string, unknown>;
  const message = typeof d.message === 'string' && d.message ? d.message : SOMETHING_WRONG;
  if (answer?.status === 200) {
    const status = d.status;
    const call = typeof d.type === 'number' ? findCallType(d.type) : undefined;
    if ((status === 'pending' || status === 'confirmed') && call && isIsoTime(d.start) && isIsoTime(d.end)) {
      const startMs = Date.parse(d.start);
      const endMs = Date.parse(d.end);
      const replyMin =
        typeof d.replyMinutes === 'number' && Number.isSafeInteger(d.replyMinutes) && d.replyMinutes > 0
          ? d.replyMinutes
          : undefined;
      return {
        kind: 'success',
        status,
        type: call.minutes,
        startMs,
        endMs,
        guestTz: pickZone(d.guestTz),
        rescheduleCount: typeof d.rescheduleCount === 'number' ? d.rescheduleCount : 1,
        maxReschedules: typeof d.maxReschedules === 'number' ? d.maxReschedules : MAX_RESCHEDULES,
        replyMinutes: replyMin,
      };
    }
    return { kind: 'error', message: SOMETHING_WRONG };
  }
  if (answer?.status === 409) {
    if (d.error === 'slot_taken') return { kind: 'slot_taken', message };
    if (d.error === 'past' || d.error === 'too_close' || d.error === 'limit_reached') {
      return { kind: 'blocked', reason: d.error, message };
    }
    if (d.error === 'not_reschedulable' && (d.status === 'cancelled' || d.status === 'declined' || d.status === 'expired')) {
      return { kind: 'terminal', status: d.status, message: terminalCopy(d.status) };
    }
  }
  return { kind: 'error', message };
}

/** Builds the POST /api/reschedule JSON payload. */
export const rescheduleBody = (id: string, token: string, start: string, tz: string, note: string) => ({
  id,
  token,
  start,
  tz,
  note,
});

/** Builds the GET /api/reschedule/slots query string for the booking horizon. */
export function rescheduleSlotsQuery(id: string, token: string, nowMs: number): string {
  const host = (ms: number) => guestDate(ms, HOST_TIME_ZONE);
  return new URLSearchParams({ id, token, from: host(nowMs), to: host(nowMs + HORIZON_MS) }).toString();
}

const $ = <T = HTMLElement>(id: string) => document.getElementById(id) as unknown as T;
const span = (className: string, text: string) => Object.assign(document.createElement('span'), { className, textContent: text });
const EMPTY_DAYS: ReadonlySet<string> = new Set();
const SKELETON_COUNT = 4;

async function ask(url: string, init?: RequestInit): Promise<Answer> {
  try {
    const res = await fetch(url, init);
    return { status: res.status, data: await res.json().catch(() => null) };
  } catch {
    return null;
  }
}

function showView(view: string, focus = false) {
  const blocks = Array.from(document.querySelectorAll<HTMLElement>('[data-view]'));
  for (const block of blocks) block.hidden = block.dataset.view !== view;
  if (focus) blocks.find((b) => b.dataset.view === view)?.querySelector('h1')?.focus();
}

export function initReschedulePage() {
  const query = new URLSearchParams(location.search);
  const id = query.get('id') ?? '';
  const token = query.get('token') ?? '';
  const cancelHref = `/cancel?${new URLSearchParams({ id, token })}`;

  const callEl = $('reschedule-call');
  const statusPillEl = $('reschedule-status');
  const currentWhenEl = $('current-when');
  const currentZoneEl = $('current-zone');
  const currentHostEl = $('current-host');
  const nextBoxEl = $('next-box');
  const nextWhenEl = $('next-when');
  const nextZoneEl = $('next-zone');
  const nextHostEl = $('next-host');
  const remainingEl = $('reschedule-remaining');
  const cancelLink = $<HTMLAnchorElement>('reschedule-cancel-href');
  cancelLink.href = cancelHref;

  const grid = $('cal-days');
  const monthTitleEl = $('month-title');
  const prevBtn = $<HTMLButtonElement>('prev-month');
  const nextBtn = $<HTMLButtonElement>('next-month');
  const dayTitle = $('day-title');
  const daySub = $('day-sub');
  const timesCol = $('times-col');
  const times = $('times');
  const timeStatus = $('time-status');
  const pauseBanner = $('pause-banner');
  const pauseMsg = $('pause-msg');
  const noticeWords = $('reschedule-notice');
  const clockButtons = Array.from(document.querySelectorAll<HTMLButtonElement>('[data-clock]'));

  const noteInput = $<HTMLTextAreaElement>('reschedule-note');
  const noteCount = $('reschedule-note-count');
  const errorEl = $('reschedule-error');
  const sendBtn = $<HTMLButtonElement>('reschedule-send');

  let booking: RescheduleBookingInfo | null = null;
  let slots: Slot[] = [];
  let days = new Map<string, Slot[]>();
  let tz = pickZone(Intl.DateTimeFormat().resolvedOptions().timeZone);
  let fmt: ClockFormat = readClockFormat();
  let isLoadingSlots = true;
  let isSubmitting = false;
  let day: string | null = null;
  let picked: Slot | null = null;
  let month = horizonMonths(Date.now(), tz).first;

  const tzPicker = initTzPicker({
    initialZone: tz,
    initialFormat: fmt,
    onSelect(nextZone) {
      tz = nextZone;
      renderComparison();
      if (isLoadingSlots) {
        month = horizonMonths(Date.now(), tz).first;
        renderCalendar();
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
      renderComparison();
      renderCalendar();
    });
  }
  syncClockToggle();

  function updateNoteCounter() {
    const cleaned = clean(noteInput.value).replace(/\n{3,}/g, '\n\n').trim();
    noteCount.textContent = `${cleaned.length} / ${RESCHEDULE_NOTE_MAX}`;
  }
  noteInput.addEventListener('input', updateNoteCounter);
  updateNoteCounter();

  prevBtn.addEventListener('click', () => {
    month = addMonth(month, -1);
    renderCalendar();
  });
  nextBtn.addEventListener('click', () => {
    month = addMonth(month, 1);
    renderCalendar();
  });

  function updateTimesScrollState() {
    const hasMore = !isLoadingSlots && times.scrollHeight - times.scrollTop - times.clientHeight > 4;
    timesCol.dataset.more = String(hasMore);
  }
  times.addEventListener('scroll', updateTimesScrollState, { passive: true });
  window.addEventListener('resize', updateTimesScrollState, { passive: true });

  function renderComparison() {
    if (!booking) return;
    callEl.textContent = booking.callName;
    statusPillEl.textContent = booking.status === 'confirmed' ? 'Confirmed' : 'Pending approval';

    currentWhenEl.textContent = whenLine(booking.startMs, booking.endMs, tz, fmt);
    currentWhenEl.classList.toggle('is-struck', Boolean(picked));
    currentZoneEl.textContent = tz;
    if (isSameOffsetAsHost(booking.startMs, tz)) {
      currentHostEl.hidden = true;
      currentHostEl.textContent = '';
    } else {
      currentHostEl.hidden = false;
      currentHostEl.textContent = `${timeRange(booking.startMs, booking.endMs, HOST_TIME_ZONE, fmt)} ${HOST_TIME_ZONE_LABEL}`;
    }

    if (picked) {
      nextBoxEl.dataset.picked = 'true';
      nextWhenEl.textContent = whenLine(picked.startMs, picked.endMs, tz, fmt);
      nextZoneEl.hidden = false;
      nextZoneEl.textContent = tz;
      if (isSameOffsetAsHost(picked.startMs, tz)) {
        nextHostEl.hidden = true;
        nextHostEl.textContent = '';
      } else {
        nextHostEl.hidden = false;
        nextHostEl.textContent = `${timeRange(picked.startMs, picked.endMs, HOST_TIME_ZONE, fmt)} ${HOST_TIME_ZONE_LABEL}`;
      }
    } else {
      nextBoxEl.dataset.picked = 'false';
      nextWhenEl.textContent = 'Select a new date and time';
      nextZoneEl.hidden = true;
      nextZoneEl.textContent = '';
      nextHostEl.hidden = true;
      nextHostEl.textContent = '';
    }

    const left = Math.max(0, booking.maxReschedules - booking.rescheduleCount);
    remainingEl.textContent =
      left === 1
        ? `1 reschedule remaining (${booking.rescheduleCount} of ${booking.maxReschedules} used).`
        : `${left} reschedules remaining (${booking.rescheduleCount} of ${booking.maxReschedules} used).`;

    sendBtn.disabled = isSubmitting || !picked;
  }

  function regroup() {
    days = byGuestDate(slots, tz);
    picked = slots.find((s) => s.start === picked?.start) ?? null;
    if (picked) day = guestDate(picked.startMs, tz);
    else if (!day || !days.has(day)) day = [...days.keys()][0] ?? null;
    month = day ? day.slice(0, 7) : horizonMonths(Date.now(), tz).first;
    renderComparison();
    renderCalendar();
  }

  function renderCalendar(focus?: string) {
    const nowMs = Date.now();
    const today = guestDate(nowMs, tz);
    const { first, last } = horizonMonths(nowMs, tz);
    const had = document.activeElement;
    monthTitleEl.textContent = monthTitle(month);

    if (isLoadingSlots) {
      prevBtn.disabled = true;
      nextBtn.disabled = true;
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
      timesCol.dataset.more = 'false';
      return;
    }

    delete grid.dataset.loading;
    grid.removeAttribute('aria-busy');
    times.removeAttribute('aria-busy');
    prevBtn.disabled = month <= first;
    nextBtn.disabled = month >= last;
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
    updateTimesScrollState();

    if (focus) document.querySelector<HTMLElement>(focus)?.focus();
    else if (had === prevBtn && prevBtn.disabled) nextBtn.focus();
    else if (had === nextBtn && nextBtn.disabled) prevBtn.focus();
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
      errorEl.textContent = '';
      times.scrollTop = 0;
      renderComparison();
      renderCalendar(`[data-date="${c.date}"]`);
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
      errorEl.textContent = '';
      renderComparison();
      renderCalendar(`[data-start="${slot.start}"]`);
    });
    row.appendChild(button);
    return row;
  }

  async function loadSlots(notice = '') {
    isLoadingSlots = true;
    pauseBanner.hidden = true;
    timeStatus.textContent = notice || 'Loading times…';
    renderCalendar();
    if (notice) timeStatus.focus();

    const answer = await ask(`/api/reschedule/slots?${rescheduleSlotsQuery(id, token, Date.now())}`);
    let list: Slot[] | null = null;
    let pauseState: PauseState = { paused: false, pauseMessage: '' };
    if (answer?.status === 200) {
      list = parseSlots(answer.data);
      pauseState = parsePauseState(answer.data);
      const words = noticeTextFromSlots(answer.data);
      if (words !== null) noticeWords.textContent = words;
    }

    isLoadingSlots = false;
    if (!list) {
      slots = [];
      days = new Map();
      day = null;
      picked = null;
      pauseBanner.hidden = true;
      timeStatus.textContent = [notice, SOMETHING_WRONG].filter(Boolean).join(' ');
      renderComparison();
      renderCalendar();
      return;
    }

    slots = list;
    if (pauseState.paused) {
      pauseBanner.hidden = false;
      pauseMsg.textContent = pauseState.pauseMessage;
      pauseMsg.hidden = !pauseState.pauseMessage;
      timeStatus.textContent = notice || '';
    } else {
      pauseBanner.hidden = true;
      timeStatus.textContent = notice || (list.length ? '' : 'No other free times right now.');
    }
    regroup();
  }

  function showBlocked(info: RescheduleBookingInfo, reason: RescheduleBlockReason, copy: string, focus = false) {
    $('blocked-copy').textContent = copy;
    $('blocked-call').textContent = info.callName;
    $('blocked-when').textContent = whenLine(info.startMs, info.endMs, tz, fmt);
    $('blocked-zone').textContent = tz;
    const cancelBtn = $<HTMLAnchorElement>('blocked-cancel');
    cancelBtn.href = cancelHref;
    cancelBtn.hidden = reason === 'past';
    showView('blocked', focus);
  }

  sendBtn.addEventListener('click', async () => {
    if (isSubmitting || !picked || !booking) return;
    isSubmitting = true;
    sendBtn.disabled = true;
    errorEl.textContent = '';

    const outcome = rescheduleOutcome(
      await ask('/api/reschedule', {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify(rescheduleBody(id, token, picked.start, tz, noteInput.value)),
      }),
    );

    isSubmitting = false;
    if (outcome.kind === 'success') {
      const call = findCallType(outcome.type);
      $('success-heading').textContent = outcome.status === 'confirmed' ? 'Call rescheduled' : 'Request updated';
      if (outcome.status === 'confirmed') {
        $('success-copy').textContent =
          'Your Google Calendar invite has been updated with the new time, and the Google Meet link stays the same.';
      } else {
        const within = outcome.replyMinutes ? replyWindowText(outcome.replyMinutes) : '24 hours';
        $('success-copy').textContent =
          `Your request has been updated and I’ve been notified. I’ll reply within ${within} and send the Google Calendar invite once approved.`;
      }
      $('success-call').textContent = call ? callLine(call) : booking.callName;
      $('success-when').textContent = whenLine(outcome.startMs, outcome.endMs, tz, fmt);
      $('success-zone').textContent = tz;
      const hostEl = $('success-host');
      if (isSameOffsetAsHost(outcome.startMs, tz)) {
        hostEl.hidden = true;
        hostEl.textContent = '';
      } else {
        hostEl.hidden = false;
        hostEl.textContent = `${timeRange(outcome.startMs, outcome.endMs, HOST_TIME_ZONE, fmt)} ${HOST_TIME_ZONE_LABEL}`;
      }
      showView('success', true);
      return;
    }

    if (outcome.kind === 'slot_taken') {
      picked = null;
      renderComparison();
      void loadSlots(outcome.message);
      return;
    }

    if (outcome.kind === 'blocked') {
      showBlocked(booking, outcome.reason, outcome.message, true);
      return;
    }

    if (outcome.kind === 'terminal') {
      $('terminal-copy').textContent = outcome.message;
      showView('terminal', true);
      return;
    }

    if (outcome.kind === 'invalid') {
      showView('invalid', true);
      return;
    }

    sendBtn.disabled = !picked;
    sendBtn.focus();
    errorEl.textContent = outcome.message;
  });

  window.addEventListener('pageshow', (event) => {
    if (event.persisted) {
      isSubmitting = false;
      sendBtn.disabled = !picked;
    }
  });

  if (!id || !token) {
    showView('invalid');
    return;
  }

  ask(`/api/reschedule?${new URLSearchParams({ id, token })}`)
    .then((answer) => {
      const view = rescheduleView(answer);
      if (view.kind === 'ready') {
        booking = view.booking;
        noticeWords.textContent = noticeText(booking.noticeHours);
        showView('ready');
        renderComparison();
        void loadSlots();
        return;
      }
      if (view.kind === 'blocked') {
        booking = view.booking;
        showBlocked(view.booking, view.reason, view.copy);
        return;
      }
      if (view.kind === 'terminal') {
        $('terminal-copy').textContent = view.copy;
        showView('terminal');
        return;
      }
      showView(view.kind);
    })
    .catch(() => showView('failed'));
}
