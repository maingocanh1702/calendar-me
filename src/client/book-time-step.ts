// Step 1 of /book/[type] and /invite: adaptive rolling mobile / desktop month calendar with zero-CLS
// skeleton loading, searchable timezone combobox, 12h/24h toggle, and times in the guest's zone
// (hiding the host time sublabel when offsets match). One GET /api/slots per load; zone/clock changes
// re-render locally. Guest-visible text is set as textContent only.
import { HORIZON_MS, HOST, HOST_TIME_ZONE, HOST_TIME_ZONE_LABEL } from '../data/meet';
import { noticeTextFromSlots } from '../data/reply-window';
import { SOMETHING_WRONG } from './booking-form-rules';
import { initDatePicker } from './date-picker';
import {
  byGuestDate,
  clock,
  gmtLabel,
  guestDate,
  inviteSlotsQuery,
  isSameOffsetAsHost,
  longDate,
  parseSlots,
  pickZone,
  readClockFormat,
  slotSummary,
  slotsQuery,
  writeClockFormat,
  type ClockFormat,
  type Slot,
} from './slot-time-formatting';
import { chipLabelForDay, initTzPicker } from './tz-picker';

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

/**
 * Pure slot/day selection resolver used on load and timezone switches.
 * When `isLoading` is true, pending deep-link params (`?date=` / `?slot=`) are preserved untouched until slots arrive.
 */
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

/**
 * Extra vertical scroll (px, >= 0) needed on phones so a selected slot button is not obscured
 * by the sticky bottom bar. Uses the bar's untransformed layout height (`barHeight`) alongside
 * `barTop` so measuring on frame 0 of `slideUpBar` (`translateY(100%)`) still reserves the full
 * settled bar height. Returns 0 when no sticky bar is shown (desktop) or the slot already fits.
 */
export function slotRevealScrollDelta(args: {
  slotTop: number;
  slotBottom: number;
  barTop: number | null;
  barHeight: number;
  viewportHeight: number;
  margin?: number;
}): number {
  if (args.barTop === null || args.barHeight <= 0) return 0;
  const margin = args.margin ?? 8;
  const settledBarTop = Math.min(args.barTop, args.viewportHeight - args.barHeight);
  const limit = Math.min(args.viewportHeight, settledBarTop) - margin;
  if (args.slotBottom <= limit) return 0;
  const needed = Math.ceil(args.slotBottom - limit);
  const maxSafe = Math.max(0, Math.floor(args.slotTop));
  return Math.min(needed, maxSafe);
}

export type RevealTrigger = 'none' | 'pick' | 'deeplink';
export type RevealTarget = 'none' | 'slot' | 'focused';

/**
 * Pure guard deciding which element (if any) a render should minimally scroll above the mobile sticky bar.
 * - `'pick'` (explicit slot click): reveals the `'slot'` button (paired with `focus({ preventScroll: true })`).
 * - `'deeplink'` (initial `?slot=` restore): reveals `'slot'` when focus is still on body, or minimally
 *   reveals `'focused'` when an existing focused control would be covered by the sticky bar.
 * - `'none'` (timezone/clock/month updates) or open sheet / loading: `'none'`.
 */
export function selectRevealTarget(args: {
  isLoading: boolean;
  hasPicked: boolean;
  trigger: RevealTrigger;
  hasUserFocus: boolean;
  sheetOpen: boolean;
}): RevealTarget {
  if (args.isLoading || !args.hasPicked || args.sheetOpen || args.trigger === 'none') return 'none';
  if (args.trigger === 'deeplink' && args.hasUserFocus) return 'focused';
  return 'slot';
}

/**
 * Prevent browser focus-centering only on phones when the sticky bar is actually visible (untucked),
 * where `revealPickedSlot()` owns minimal scrolling. Desktop (> 640 px, barHeight === 0) keeps
 * native `focus()` scrolling inside the bounded 460 px times container unchanged.
 */
export function shouldPreventFocusScroll(trigger: RevealTrigger, barHeight: number, barTucked: boolean): boolean {
  return trigger === 'pick' && barHeight > 0 && !barTucked;
}

/** Accessible label for the bottom bar jump button that returns to the picked slot. */
export function barJumpLabel(startMs: number, tz: string, fmt: ClockFormat = '12h'): string {
  const zone = pickZone(tz);
  return `Show ${longDate(guestDate(startMs, zone))}, ${clock(startMs, zone, fmt)}`;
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
  const dayTitle = $('day-title');
  const daySub = $('day-sub');
  const timesCol = $('times-col');
  const times = $('times');
  const status = $('time-status');
  const pageEmpty = document.getElementById('page-empty');
  const pageEmptyNext = document.getElementById('page-empty-next') as HTMLButtonElement | null;
  const barJump = document.getElementById('bar-jump') as HTMLButtonElement | null;
  const barText = $('bar-text');
  const barNext = $<HTMLButtonElement>('bar-next');
  const barEl = barNext.closest<HTMLElement>('.bar');
  const nextButton = $<HTMLTemplateElement>('next-template').content.firstElementChild as HTMLButtonElement;
  const noticeWords = document.getElementById('book-notice');
  const bookFoot = document.getElementById('book-foot');
  const pauseBanner = document.getElementById('pause-banner');
  const pauseMsg = document.getElementById('pause-msg');
  const tzNote = document.getElementById('tz-note');
  const tzChip = document.getElementById('tz-chip') as HTMLButtonElement | null;
  const tzChipGmt = document.getElementById('tz-chip-gmt');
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

  const hostNoteText = (ms: number) => `Host time is ${HOST_TIME_ZONE_LABEL} (${gmtLabel(HOST_TIME_ZONE, ms)}).`;
  if (tzNote && initial.tz) tzNote.textContent = hostNoteText(Date.now());

  function loadingSyncDay(nowMs: number): string | null {
    if (!pendingDate) return null;
    const first = guestDate(nowMs, tz);
    const last = guestDate(nowMs + HORIZON_MS, tz);
    return pendingDate >= first && pendingDate <= last ? pendingDate : null;
  }

  function syncTzChip(nowMs: number, zone = tz) {
    const daySlots = !isLoading && day ? (days.get(day) ?? []) : [];
    const pickedOnDay = !isLoading && picked && day && guestDate(picked.startMs, zone) === day ? picked.startMs : null;
    const dayFirstStartMs = isLoading
      ? null
      : zone === tz
        ? (daySlots[0]?.startMs ?? null)
        : (picked?.startMs ?? daySlots[0]?.startMs ?? null);
    const label = chipLabelForDay(zone, {
      isLoading,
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
      if (tzNote) tzNote.textContent = hostNoteText(Date.now());
      if (isLoading) {
        render();
      } else {
        regroup(false);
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
      if (changed) times.scrollTop = 0;
      render();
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
      render();
    });
  }
  syncClockToggle();

  barNext.addEventListener('click', () => {
    if (!picked) return;
    closeSheets();
    onNext(picked, tz, fmt);
  });

  function jumpToPicked() {
    if (!picked || isLoading) return;
    const pickedDay = guestDate(picked.startMs, tz);
    day = pickedDay;
    picker.syncToDay(day);
    render();
    const slotBtn = Array.from(times.querySelectorAll<HTMLElement>('[data-start]')).find(
      (el) => el.dataset.start === picked?.start,
    );
    if (slotBtn) {
      slotBtn.focus({ preventScroll: true });
      slotBtn.scrollIntoView({ block: 'nearest' });
      revealPickedSlot('pick');
    }
  }
  barJump?.addEventListener('click', jumpToPicked);

  pageEmptyNext?.addEventListener('click', () => {
    const nextDate = picker.nextOpenAfterPage(days);
    if (!nextDate) return;
    day = nextDate;
    times.scrollTop = 0;
    picker.syncToDay(day, { focus: true });
    render();
  });

  function updateTimesScrollState() {
    const hasMore = !isLoading && times.scrollHeight - times.scrollTop - times.clientHeight > 4;
    timesCol.dataset.more = String(hasMore);
  }
  times.addEventListener('scroll', updateTimesScrollState, { passive: true });
  window.addEventListener('resize', updateTimesScrollState, { passive: true });

  /** Groups the slots by guest date; preserves pending deep-link params while loading. */
  function regroup(revealDeepLink = false, preservePage = false) {
    if (isLoading) {
      render();
      return;
    }
    const hadPendingSlot = Boolean(pendingSlot);
    const prevDay = day;
    const nextState = resolveTimeSelection(slots, tz, { day, picked, pendingDate, pendingSlot }, false);
    days = nextState.days;
    picked = nextState.picked;
    pendingDate = nextState.pendingDate;
    pendingSlot = nextState.pendingSlot;
    if (preservePage && picker.mode() === 'rolling' && !picked && (!prevDay || !days.has(prevDay))) {
      day = picker.firstOpenOnPage(days);
    } else {
      day = nextState.day;
      picker.syncToDay(day);
    }
    render(undefined, revealDeepLink && hadPendingSlot && Boolean(picked) ? 'deeplink' : 'none');
  }

  function revealPickedSlot(trigger: RevealTrigger) {
    const activeEl = document.activeElement instanceof HTMLElement ? document.activeElement : null;
    const hasUserFocus = Boolean(activeEl && activeEl !== document.body && activeEl !== document.documentElement);
    const targetKind = selectRevealTarget({
      isLoading,
      hasPicked: Boolean(picked),
      trigger,
      hasUserFocus,
      sheetOpen: document.body.dataset.sheetOpen === 'true',
    });
    if (targetKind === 'none' || !picked) return;
    if (!barEl || barEl.dataset.tucked === 'true') return;
    const barHeight = barEl.offsetHeight;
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
      barTop: barEl.getBoundingClientRect().top,
      barHeight,
      viewportHeight: window.innerHeight,
    });
    if (delta > 0) window.scrollBy({ top: delta, behavior: 'instant' });
  }

  /** Redraws the date picker, the times, and the mobile bar; `focusStart` gets focus back after a slot click. */
  function render(focusStart?: string, revealTrigger: RevealTrigger = 'none') {
    const nowMs = Date.now();
    picker.render({
      loading: isLoading,
      nowMs,
      tz,
      days: isLoading ? EMPTY_DAYS : days,
      day: isLoading ? loadingSyncDay(nowMs) : day,
    });

    if (isLoading) {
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
      document.body.dataset.hasSlot = 'false';
      barText.textContent = 'Pick a time to continue';
      if (barJump) {
        barJump.disabled = true;
        barJump.removeAttribute('aria-label');
      }
      barNext.disabled = true;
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
    document.body.dataset.hasSlot = String(Boolean(picked));
    barText.textContent = picked ? slotSummary(picked, tz, '', fmt).bar : 'Pick a time to continue';
    if (barJump) {
      barJump.disabled = !picked;
      if (picked) barJump.setAttribute('aria-label', barJumpLabel(picked.startMs, tz, fmt));
      else barJump.removeAttribute('aria-label');
    }
    barNext.disabled = !picked;
    updateTimesScrollState();

    if (focusStart) {
      const el = Array.from(times.querySelectorAll<HTMLElement>('[data-start]')).find(
        (node) => node.dataset.start === focusStart,
      );
      const preventScroll = shouldPreventFocusScroll(
        revealTrigger,
        barEl?.offsetHeight ?? 0,
        barEl?.dataset.tucked === 'true',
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
      render(slot.start, 'pick');
    });
    row.appendChild(button);
    if (slot.start === picked?.start) {
      const go = nextButton.cloneNode(true) as HTMLButtonElement;
      go.addEventListener('click', () => {
        closeSheets();
        onNext(slot, tz, fmt);
      });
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
        closeSheets();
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
    regroup(true, Boolean(notice));
  }

  void load();
  return {
    reload: load,
    getClockFormat: () => fmt,
    getZone: () => tz,
    closeSheets,
  };
}
