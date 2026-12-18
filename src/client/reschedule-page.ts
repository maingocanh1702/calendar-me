// /reschedule?id=&token=: guest self-service reschedule page.
// Reuses the shared date picker, searchable timezone combobox, and 12h/24h toggle; fetches booking
// details from GET /api/reschedule and booking-excluded slots from GET /api/reschedule/slots;
// confirms move via POST /api/reschedule. Every dynamic string is written via textContent only.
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
import {
  barJumpLabel,
  parsePauseState,
  selectRevealTarget,
  shouldPreventFocusScroll,
  slotRevealScrollDelta,
  type PauseState,
  type RevealTrigger,
} from './book-time-step';
import { SOMETHING_WRONG, type Answer } from './booking-form-rules';
import { initDatePicker } from './date-picker';
import {
  byGuestDate,
  clock,
  gmtLabel,
  guestDate,
  isSameOffsetAsHost,
  longDate,
  parseSlots,
  pickZone,
  readClockFormat,
  shortDate,
  timeRange,
  whenLine,
  writeClockFormat,
  type ClockFormat,
  type Slot,
} from './slot-time-formatting';
import { chipLabelForDay, initTzPicker } from './tz-picker';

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

export const CONFIRM_IO_THRESHOLD = 0.5;

/** True only when the Confirm button meets the visibility threshold (not merely grazing the viewport edge). */
export function isConfirmIntersecting(
  entry: { isIntersecting: boolean; intersectionRatio: number },
  threshold = CONFIRM_IO_THRESHOLD,
): boolean {
  return entry.isIntersecting && entry.intersectionRatio >= threshold;
}

export type RescheduleBarState = {
  hasSlot: boolean;
  tucked: boolean;
  buttonDisabled: boolean;
};

/**
 * Pure state for the mobile sticky New time bar.
 * Keeps `hasSlot` true during submit so the bar stays in layout flow (tucked + inert)
 * instead of toggling `display: none` and shifting scroll position on submit or error retry.
 */
export function rescheduleBarState(args: {
  hasPicked: boolean;
  view: string;
  isSubmitting: boolean;
  confirmInView: boolean;
}): RescheduleBarState {
  const hasSlot = args.hasPicked && args.view === 'ready';
  const tucked = hasSlot && (args.confirmInView || args.isSubmitting);
  return {
    hasSlot,
    tucked,
    buttonDisabled: !hasSlot || args.isSubmitting,
  };
}

/**
 * Formats a reschedule slot range and timezone label for the Review bar and mobile Confirm summary.
 * When a slot spans a DST transition (different GMT offsets at start and end), both endpoint offsets
 * are included so fall-back and spring-forward ranges stay unambiguous.
 */
export function rescheduleSlotDisplay(
  startMs: number,
  endMs: number,
  tz: string,
  fmt: ClockFormat = '12h',
): { when: string; zoneLine: string } {
  const zone = pickZone(tz);
  const startGmt = gmtLabel(zone, startMs);
  const endGmt = gmtLabel(zone, endMs);
  if (startGmt === endGmt) {
    return {
      when: whenLine(startMs, endMs, zone, fmt),
      zoneLine: `${zone} (${startGmt})`,
    };
  }
  const date = shortDate(guestDate(startMs, zone));
  return {
    when: `${date} · ${clock(startMs, zone, fmt)} ${startGmt}–${clock(endMs, zone, fmt)} ${endGmt}`,
    zoneLine: `${zone} (${startGmt} → ${endGmt})`,
  };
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
  const remainingEls = Array.from(document.querySelectorAll<HTMLElement>('[data-remaining]'));
  const cancelLinks = Array.from(document.querySelectorAll<HTMLAnchorElement>('[data-cancel-href]'));
  for (const link of cancelLinks) link.href = cancelHref;

  const dayTitle = $('day-title');
  const daySub = $('day-sub');
  const timesCol = $('times-col');
  const times = $('times');
  const timeStatus = $('time-status');
  const pageEmpty = document.getElementById('page-empty');
  const pageEmptyNext = document.getElementById('page-empty-next') as HTMLButtonElement | null;
  const pauseBanner = $('pause-banner');
  const pauseMsg = $('pause-msg');
  const noticeWords = $('reschedule-notice');
  const tzChip = document.getElementById('tz-chip') as HTMLButtonElement | null;
  const tzChipGmt = document.getElementById('tz-chip-gmt');
  const clockButtons = Array.from(document.querySelectorAll<HTMLButtonElement>('[data-clock]'));

  const confirmSection = document.querySelector<HTMLElement>('.reschedule-confirm');
  const confirmNextBox = document.getElementById('confirm-next-box');
  const confirmNextWhen = document.getElementById('confirm-next-when');
  const confirmNextZone = document.getElementById('confirm-next-zone');
  const confirmNextHost = document.getElementById('confirm-next-host');
  const reschedBar = document.getElementById('resched-bar');
  const reschedBarJump = document.getElementById('resched-bar-jump') as HTMLButtonElement | null;
  const reschedBarText = document.getElementById('resched-bar-text');
  const reschedBarBtn = document.getElementById('resched-bar-review') as HTMLButtonElement | null;

  const noteInput = $<HTMLTextAreaElement>('reschedule-note');
  const noteCount = $('reschedule-note-count');
  const errorEl = $('reschedule-error');
  const sendBtn = $<HTMLButtonElement>('reschedule-send');

  let booking: RescheduleBookingInfo | null = null;
  let slots: Slot[] = [];
  let days = new Map<string, Slot[]>();
  let tz = pickZone(Intl.DateTimeFormat().resolvedOptions().timeZone);
  let fmt: ClockFormat = readClockFormat();
  let currentView = 'loading';
  let confirmInView = false;
  let isLoadingSlots = true;
  let isSubmitting = false;
  let day: string | null = null;
  let picked: Slot | null = null;

  function syncTzChip(nowMs: number, zone = tz) {
    const daySlots = !isLoadingSlots && day ? (days.get(day) ?? []) : [];
    const pickedOnDay =
      !isLoadingSlots && picked && day && guestDate(picked.startMs, zone) === day ? picked.startMs : null;
    const dayFirstStartMs = isLoadingSlots
      ? null
      : zone === tz
        ? (daySlots[0]?.startMs ?? null)
        : (picked?.startMs ?? daySlots[0]?.startMs ?? null);
    const label = chipLabelForDay(zone, {
      isLoading: isLoadingSlots,
      pickedStartMs: pickedOnDay,
      dayFirstStartMs,
      nowMs,
    });
    if (tzChipGmt) tzChipGmt.textContent = label.gmt;
    if (tzChip) tzChip.setAttribute('aria-label', label.ariaLabel);
  }

  let closeCalendarSheet = () => {};

  const tzPicker = initTzPicker({
    initialZone: tz,
    initialFormat: fmt,
    extraTriggers: tzChip ? [tzChip] : [],
    onOpen() {
      closeCalendarSheet();
    },
    onLabelChange({ zone }) {
      syncTzChip(Date.now(), zone);
    },
    onSelect(nextZone) {
      tz = nextZone;
      renderComparison();
      if (isLoadingSlots) {
        renderCalendar();
      } else {
        regroup();
      }
    },
  });

  const picker = initDatePicker({
    onSheetOpen() {
      tzPicker.close();
    },
    onDay(nextDay, reason) {
      const changed = nextDay !== day;
      day = nextDay;
      if (reason === 'pick') picked = null;
      errorEl.textContent = '';
      if (changed) times.scrollTop = 0;
      renderComparison();
      renderCalendar();
    },
  });
  closeCalendarSheet = () => picker.closeSheet();
  const closeSheets = () => {
    tzPicker.close();
    picker.closeSheet();
  };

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

  function updateTimesScrollState() {
    const hasMore = !isLoadingSlots && times.scrollHeight - times.scrollTop - times.clientHeight > 4;
    timesCol.dataset.more = String(hasMore);
  }
  times.addEventListener('scroll', updateTimesScrollState, { passive: true });
  window.addEventListener('resize', updateTimesScrollState, { passive: true });

  /** Single owner of the mobile sticky New time bar state, text, inert/tucked flags, and body[data-has-slot]. */
  function syncRescheduleBar() {
    const state = rescheduleBarState({
      hasPicked: Boolean(picked),
      view: currentView,
      isSubmitting,
      confirmInView,
    });
    document.body.dataset.hasSlot = String(state.hasSlot);
    if (reschedBarText) {
      reschedBarText.textContent = picked ? `New time · ${rescheduleSlotDisplay(picked.startMs, picked.endMs, tz, fmt).when}` : '';
    }
    if (reschedBarJump) {
      reschedBarJump.disabled = state.buttonDisabled;
      if (picked && state.hasSlot) reschedBarJump.setAttribute('aria-label', barJumpLabel(picked.startMs, tz, fmt));
      else reschedBarJump.removeAttribute('aria-label');
    }
    if (reschedBarBtn) reschedBarBtn.disabled = state.buttonDisabled;
    if (!reschedBar) return;
    if (state.tucked) {
      if (reschedBar.contains(document.activeElement) && !sendBtn.disabled) {
        sendBtn.focus({ preventScroll: true });
      }
      reschedBar.dataset.tucked = 'true';
      reschedBar.inert = true;
    } else {
      delete reschedBar.dataset.tucked;
      reschedBar.inert = false;
    }
  }

  function showView(view: string, focus = false) {
    currentView = view;
    if (view !== 'ready') {
      confirmInView = false;
      closeSheets();
    }
    const blocks = Array.from(document.querySelectorAll<HTMLElement>('[data-view]'));
    for (const block of blocks) block.hidden = block.dataset.view !== view;
    syncRescheduleBar();
    if (focus) blocks.find((b) => b.dataset.view === view)?.querySelector('h1')?.focus();
  }

  reschedBarBtn?.addEventListener('click', () => {
    if (isSubmitting || !picked) return;
    confirmSection?.scrollIntoView({ block: 'center' });
    sendBtn.focus({ preventScroll: true });
  });

  function jumpToPicked() {
    if (!picked || isLoadingSlots || isSubmitting) return;
    const pickedDay = guestDate(picked.startMs, tz);
    day = pickedDay;
    picker.syncToDay(day);
    renderCalendar();
    const slotBtn = Array.from(times.querySelectorAll<HTMLElement>('[data-start]')).find(
      (el) => el.dataset.start === picked?.start,
    );
    if (slotBtn) {
      slotBtn.focus({ preventScroll: true });
      slotBtn.scrollIntoView({ block: 'nearest' });
      revealPickedSlot('pick');
    }
  }
  reschedBarJump?.addEventListener('click', jumpToPicked);

  pageEmptyNext?.addEventListener('click', () => {
    const nextDate = picker.nextOpenAfterPage(days);
    if (!nextDate) return;
    day = nextDate;
    errorEl.textContent = '';
    times.scrollTop = 0;
    picker.syncToDay(day, { focus: true });
    renderComparison();
    renderCalendar();
  });

  if (typeof IntersectionObserver !== 'undefined') {
    const observer = new IntersectionObserver(
      (entries) => {
        const entry = entries[entries.length - 1];
        if (!entry) return;
        confirmInView = isConfirmIntersecting(entry);
        syncRescheduleBar();
      },
      { threshold: CONFIRM_IO_THRESHOLD },
    );
    observer.observe(sendBtn);
  }

  syncRescheduleBar();

  function renderComparison() {
    if (!booking) {
      syncRescheduleBar();
      return;
    }
    callEl.textContent = booking.callName;
    statusPillEl.textContent = booking.status === 'confirmed' ? 'Confirmed' : 'Pending approval';

    currentWhenEl.textContent = rescheduleSlotDisplay(booking.startMs, booking.endMs, tz, fmt).when;
    currentWhenEl.classList.toggle('is-struck', Boolean(picked));
    currentZoneEl.textContent = tz;
    if (isSameOffsetAsHost(booking.startMs, tz) && isSameOffsetAsHost(booking.endMs, tz)) {
      currentHostEl.hidden = true;
      currentHostEl.textContent = '';
    } else {
      currentHostEl.hidden = false;
      currentHostEl.textContent = `${timeRange(booking.startMs, booking.endMs, HOST_TIME_ZONE, fmt)} ${HOST_TIME_ZONE_LABEL}`;
    }

    if (picked) {
      const display = rescheduleSlotDisplay(picked.startMs, picked.endMs, tz, fmt);
      const pickedSameOffset = isSameOffsetAsHost(picked.startMs, tz) && isSameOffsetAsHost(picked.endMs, tz);
      const pickedHost = pickedSameOffset
        ? ''
        : `${timeRange(picked.startMs, picked.endMs, HOST_TIME_ZONE, fmt)} ${HOST_TIME_ZONE_LABEL}`;
      nextBoxEl.dataset.picked = 'true';
      nextWhenEl.textContent = display.when;
      nextZoneEl.hidden = false;
      nextZoneEl.textContent = tz;
      nextHostEl.hidden = pickedSameOffset;
      nextHostEl.textContent = pickedHost;
      if (confirmNextBox) {
        confirmNextBox.hidden = false;
        confirmNextBox.dataset.picked = 'true';
      }
      if (confirmNextWhen) confirmNextWhen.textContent = display.when;
      if (confirmNextZone) confirmNextZone.textContent = display.zoneLine;
      if (confirmNextHost) {
        confirmNextHost.hidden = pickedSameOffset;
        confirmNextHost.textContent = pickedHost;
      }
      sendBtn.setAttribute('aria-describedby', 'confirm-next-box');
    } else {
      nextBoxEl.dataset.picked = 'false';
      nextWhenEl.textContent = 'Select a new date and time';
      nextZoneEl.hidden = true;
      nextZoneEl.textContent = '';
      nextHostEl.hidden = true;
      nextHostEl.textContent = '';
      if (confirmNextBox) {
        confirmNextBox.hidden = true;
        confirmNextBox.dataset.picked = 'false';
      }
      if (confirmNextWhen) confirmNextWhen.textContent = '';
      if (confirmNextZone) confirmNextZone.textContent = '';
      if (confirmNextHost) {
        confirmNextHost.hidden = true;
        confirmNextHost.textContent = '';
      }
      sendBtn.removeAttribute('aria-describedby');
    }

    const left = Math.max(0, booking.maxReschedules - booking.rescheduleCount);
    const remainingText =
      left === 1
        ? `1 reschedule remaining (${booking.rescheduleCount} of ${booking.maxReschedules} used).`
        : `${left} reschedules remaining (${booking.rescheduleCount} of ${booking.maxReschedules} used).`;
    for (const el of remainingEls) el.textContent = remainingText;

    sendBtn.disabled = isSubmitting || !picked;
    syncRescheduleBar();
  }

  function regroup(preservePage = false) {
    const prevDay = day;
    days = byGuestDate(slots, tz);
    picked = slots.find((s) => s.start === picked?.start) ?? null;
    if (picked) {
      day = guestDate(picked.startMs, tz);
      picker.syncToDay(day);
    } else if (prevDay && days.has(prevDay)) {
      day = prevDay;
      picker.syncToDay(day);
    } else if (preservePage && picker.mode() === 'rolling') {
      day = picker.firstOpenOnPage(days);
    } else {
      day = [...days.keys()][0] ?? null;
      picker.syncToDay(day);
    }
    renderComparison();
    renderCalendar();
  }

  function revealPickedSlot(trigger: RevealTrigger) {
    const activeEl = document.activeElement instanceof HTMLElement ? document.activeElement : null;
    const hasUserFocus = Boolean(activeEl && activeEl !== document.body && activeEl !== document.documentElement);
    const targetKind = selectRevealTarget({
      isLoading: isLoadingSlots,
      hasPicked: Boolean(picked),
      trigger,
      hasUserFocus,
      sheetOpen: document.body.dataset.sheetOpen === 'true',
    });
    if (targetKind === 'none' || !picked) return;
    if (!reschedBar || reschedBar.dataset.tucked === 'true') return;
    const barHeight = reschedBar.offsetHeight;
    if (barHeight <= 0) return;
    const targetEl =
      targetKind === 'focused'
        ? activeEl
        : Array.from(times.querySelectorAll<HTMLElement>('[data-start]')).find((el) => el.dataset.start === picked?.start);
    if (!targetEl) return;
    const rect = targetEl.getBoundingClientRect();
    if (rect.top < 0) {
      if (targetKind === 'slot') targetEl.scrollIntoView({ block: 'nearest' });
      return;
    }
    const delta = slotRevealScrollDelta({
      slotTop: rect.top,
      slotBottom: rect.bottom,
      barTop: reschedBar.getBoundingClientRect().top,
      barHeight,
      viewportHeight: window.innerHeight,
    });
    if (delta > 0) window.scrollBy({ top: delta, behavior: 'instant' });
  }

  function renderCalendar(focusStart?: string, revealTrigger: RevealTrigger = 'none') {
    const nowMs = Date.now();
    picker.render({
      loading: isLoadingSlots,
      nowMs,
      tz,
      days: isLoadingSlots ? EMPTY_DAYS : days,
      day: isLoadingSlots ? null : day,
    });

    if (isLoadingSlots) {
      if (pageEmpty) pageEmpty.hidden = true;
      times.hidden = false;
      times.setAttribute('aria-busy', 'true');
      dayTitle.textContent = '';
      const hostGmt = gmtLabel(HOST_TIME_ZONE, nowMs);
      daySub.textContent = isSameOffsetAsHost(nowMs, tz)
        ? `${HOST_TIME_ZONE_LABEL} time (${hostGmt})`
        : `Your time · Host: ${HOST_TIME_ZONE_LABEL} (${hostGmt})`;
      syncTzChip(nowMs);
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

    times.removeAttribute('aria-busy');
    const showPageEmpty = picker.mode() === 'rolling' && days.size > 0 && day === null;
    if (pageEmpty) {
      pageEmpty.hidden = !showPageEmpty;
      if (showPageEmpty && pageEmptyNext) {
        pageEmptyNext.hidden = picker.nextOpenAfterPage(days) === null;
      }
    }
    times.hidden = showPageEmpty;
    const daySlots = day ? (days.get(day) ?? []) : [];
    dayTitle.textContent = day ? longDate(day) : '';
    const refMs = daySlots[0]?.startMs ?? nowMs;
    const hostGmt = gmtLabel(HOST_TIME_ZONE, refMs);
    const sameOffset =
      daySlots.length > 0 ? daySlots.every((s) => isSameOffsetAsHost(s.startMs, tz)) : isSameOffsetAsHost(nowMs, tz);
    daySub.textContent = sameOffset
      ? `${HOST_TIME_ZONE_LABEL} time (${hostGmt})`
      : `Your time · Host: ${HOST_TIME_ZONE_LABEL} (${hostGmt})`;
    syncTzChip(nowMs);
    times.replaceChildren(...daySlots.map(timeRow));
    updateTimesScrollState();

    if (focusStart) {
      const el = Array.from(times.querySelectorAll<HTMLElement>('[data-start]')).find(
        (node) => node.dataset.start === focusStart,
      );
      const preventScroll = shouldPreventFocusScroll(
        revealTrigger,
        reschedBar?.offsetHeight ?? 0,
        reschedBar?.dataset.tucked === 'true',
      );
      if (preventScroll) el?.focus({ preventScroll: true });
      else el?.focus();
    }
    revealPickedSlot(revealTrigger);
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
      renderCalendar(slot.start, 'pick');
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
    regroup(Boolean(notice));
  }

  function showBlocked(info: RescheduleBookingInfo, reason: RescheduleBlockReason, copy: string, focus = false) {
    $('blocked-copy').textContent = copy;
    $('blocked-call').textContent = info.callName;
    $('blocked-when').textContent = rescheduleSlotDisplay(info.startMs, info.endMs, tz, fmt).when;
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
    syncRescheduleBar();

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
      $('success-when').textContent = rescheduleSlotDisplay(outcome.startMs, outcome.endMs, tz, fmt).when;
      $('success-zone').textContent = tz;
      const hostEl = $('success-host');
      if (isSameOffsetAsHost(outcome.startMs, tz) && isSameOffsetAsHost(outcome.endMs, tz)) {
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
    syncRescheduleBar();
    sendBtn.focus();
    errorEl.textContent = outcome.message;
  });

  window.addEventListener('pageshow', (event) => {
    if (event.persisted) {
      isSubmitting = false;
      sendBtn.disabled = !picked;
      closeSheets();
      syncRescheduleBar();
    }
  });

  window.addEventListener('popstate', () => {
    closeSheets();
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
