// Shared DOM controller for the date picker used by /book/[type], /invite, and /reschedule.
// Desktop (> 640 px): month grid.
// Phones (≤ 640 px): adaptive rolling 2-week (or 1-week on short screens) grid + "Month" modal bottom sheet with focus trap.
// All dynamic text is written via textContent only; [data-date] queries are strictly scoped to grid / sheetGrid.
import {
  canStep,
  firstOpenIn,
  initPicker,
  monthBounds,
  nextOpenAfter,
  step,
  syncToDay,
  visibleRange,
  withMode,
  withWeeksPerPage,
  withZone,
  type Open,
  type PickerMode,
  type PickerState,
} from './date-picker-state';
import {
  addMonth,
  guestDate,
  longDate,
  monthGrid,
  monthMarker,
  monthTitle,
  pickZone,
  rangeLabel,
  rangeTitle,
  rollingGrid,
  type Cell,
} from './slot-time-formatting';

/** Viewport height threshold below which mobile rolling mode shows 1 week per page instead of 2. */
export const COMPACT_VIEWPORT_MAX = 620;

export type DatePickerOpen = Open & { readonly size: number };

export type DatePickerRenderInput = {
  loading: boolean;
  nowMs: number;
  tz: string;
  days: DatePickerOpen;
  day: string | null;
};

export type DatePickerOptions = {
  /** Called when the guest picks a day (grid or sheet) or a rolling page step auto-picks one. */
  onDay: (date: string | null, reason: 'pick' | 'auto') => void;
  /** Called before the month sheet sets body[data-sheet-open="true"] so another sheet can close first. */
  onSheetOpen?: () => void;
};

export type DatePickerHandle = {
  render(input: DatePickerRenderInput): void;
  syncToDay(day: string | null, opts?: { focus?: boolean }): void;
  /** Current picker mode ('month' on desktop, 'rolling' on phones). */
  mode(): PickerMode;
  /** First open date on the currently visible page/month, or null. */
  firstOpenOnPage(open: Open): string | null;
  /** First open date strictly after the current page within the horizon, or null. */
  nextOpenAfterPage(open: Open): string | null;
  /** Closes the month sheet without returning focus (another sheet is opening, or the guest left Step 1). */
  closeSheet(): void;
  destroy(): void;
};

const $ = <T = HTMLElement>(id: string) => document.getElementById(id) as unknown as T;
const EMPTY_DAYS: ReadonlySet<string> = new Set();

function resolveWeeksForOrientation(portrait: boolean): 1 | 2 {
  const key = `meet-weeks-${portrait ? 'portrait' : 'landscape'}`;
  let stored: string | null = null;
  try {
    stored = sessionStorage.getItem(key);
  } catch {
    // Storage unavailable (e.g. sandboxed iframe); fall back to in-memory computation.
  }
  if (stored !== '1' && stored !== '2') {
    stored = window.innerHeight < COMPACT_VIEWPORT_MAX ? '1' : '2';
    try {
      sessionStorage.setItem(key, stored);
    } catch {
      // Ignore storage write failure.
    }
  }
  document.documentElement.dataset.weeks = stored;
  return stored === '1' ? 1 : 2;
}

function readInitialWeeks(portrait: boolean): 1 | 2 {
  const preset = document.documentElement.dataset.weeks;
  if (preset === '1') return 1;
  if (preset === '2') return 2;
  return resolveWeeksForOrientation(portrait);
}

export function initDatePicker(options: DatePickerOptions): DatePickerHandle {
  const grid = $('cal-days');
  const title = $('month-title');
  const prev = $<HTMLButtonElement>('prev-month');
  const next = $<HTMLButtonElement>('next-month');
  const monthBtn = document.getElementById('cal-month-btn') as HTMLButtonElement | null;
  const sheetBackdrop = document.getElementById('cal-sheet-backdrop');
  const sheet = document.getElementById('cal-sheet');
  const sheetClose = document.getElementById('cal-sheet-close') as HTMLButtonElement | null;
  const sheetTitle = document.getElementById('cal-sheet-month');
  const sheetPrev = document.getElementById('cal-sheet-prev') as HTMLButtonElement | null;
  const sheetNext = document.getElementById('cal-sheet-next') as HTMLButtonElement | null;
  const sheetGrid = document.getElementById('cal-sheet-days');

  const mobileMq = window.matchMedia('(max-width: 640px)');
  const portraitMq = window.matchMedia('(orientation: portrait)');

  let state: PickerState | null = null;
  let lastInput: DatePickerRenderInput | null = null;
  let lastTz = '';
  let pendingSyncDay: string | null | undefined = undefined;
  let pendingFocusDate: string | null = null;
  let lastTitleKey = '';
  let lastSheetTitle = '';
  let sheetOpen = false;
  let sheetMonth = '';

  function appendDayContent(el: HTMLElement, date: string, dayNum: number, showMonthMarker: boolean) {
    const marker = showMonthMarker ? monthMarker(date) : null;
    if (marker) {
      el.classList.add('cal-first');
      const mon = document.createElement('span');
      mon.className = 'cal-mon';
      mon.setAttribute('aria-hidden', 'true');
      mon.textContent = marker;
      el.replaceChildren(mon, document.createTextNode(String(dayNum)));
    } else {
      el.textContent = String(dayNum);
    }
  }

  function buildCell(
    c: Cell,
    today: string,
    selectedDay: string | null,
    showMonthMarker: boolean,
    onPick: (date: string) => void,
  ): HTMLElement {
    if (!c || !c.open) {
      const blank = document.createElement('span');
      if (c) {
        blank.className = 'cal-closed';
        appendDayContent(blank, c.date, c.day, showMonthMarker);
        if (c.date === today) {
          blank.dataset.today = 'true';
          blank.setAttribute('aria-current', 'date');
        }
      } else {
        blank.setAttribute('aria-hidden', 'true');
      }
      return blank;
    }
    const button = document.createElement('button');
    button.type = 'button';
    button.className = 'cal-day';
    appendDayContent(button, c.date, c.day, showMonthMarker);
    button.dataset.date = c.date;
    if (c.date === today) {
      button.dataset.today = 'true';
      button.setAttribute('aria-current', 'date');
    }
    button.setAttribute('aria-label', longDate(c.date));
    button.setAttribute('aria-pressed', String(c.date === selectedDay));
    button.addEventListener('click', () => onPick(c.date));
    return button;
  }

  function handleMainPick(date: string) {
    pendingFocusDate = date;
    options.onDay(date, 'pick');
  }

  function handleSheetPick(date: string) {
    closeSheetInternal(false);
    if (state) state = syncToDay(state, date);
    pendingFocusDate = date;
    options.onDay(date, 'pick');
  }

  function renderSheet() {
    if (!sheetOpen || !state || !lastInput || !sheetGrid || !sheetTitle || !sheetPrev || !sheetNext) return;
    const { first, last } = monthBounds(state);
    if (!sheetMonth || sheetMonth < first) sheetMonth = first;
    else if (sheetMonth > last) sheetMonth = last;

    const had = document.activeElement;
    const label = monthTitle(sheetMonth);
    if (lastSheetTitle !== label) {
      lastSheetTitle = label;
      sheetTitle.textContent = label;
    }
    sheetPrev.disabled = sheetMonth <= first;
    sheetNext.disabled = sheetMonth >= last;
    sheetGrid.replaceChildren(
      ...monthGrid(sheetMonth, lastInput.days).map((c) => buildCell(c, state!.today, lastInput!.day, false, handleSheetPick)),
    );

    if (had === sheetPrev && sheetPrev.disabled && !sheetNext.disabled) {
      sheetNext.focus();
    } else if (had === sheetNext && sheetNext.disabled && !sheetPrev.disabled) {
      sheetPrev.focus();
    }
  }

  function openSheet() {
    if (
      sheetOpen ||
      !state ||
      !lastInput ||
      lastInput.loading ||
      lastInput.days.size === 0 ||
      state.mode !== 'rolling' ||
      !sheet ||
      !sheetBackdrop ||
      !sheetGrid ||
      !sheetClose
    ) {
      return;
    }
    options.onSheetOpen?.();
    const { first, last } = monthBounds(state);
    const raw = (lastInput.day ?? visibleRange(state).start).slice(0, 7);
    sheetMonth = raw < first ? first : raw > last ? last : raw;
    sheetOpen = true;
    sheet.hidden = false;
    sheetBackdrop.hidden = false;
    document.body.dataset.sheetOpen = 'true';
    monthBtn?.setAttribute('aria-expanded', 'true');
    renderSheet();
    const selected = lastInput.day ? sheetGrid.querySelector<HTMLElement>(`[data-date="${lastInput.day}"]`) : null;
    (selected ?? sheetClose).focus();
  }

  function closeSheetInternal(returnFocus: boolean) {
    if (!sheetOpen || !sheet || !sheetBackdrop) return;
    sheetOpen = false;
    sheet.hidden = true;
    sheetBackdrop.hidden = true;
    delete document.body.dataset.sheetOpen;
    monthBtn?.setAttribute('aria-expanded', 'false');
    sheetGrid?.replaceChildren();
    lastSheetTitle = '';
    if (returnFocus && monthBtn && monthBtn.offsetParent !== null && !monthBtn.disabled) {
      monthBtn.focus();
    }
  }

  function renderMain() {
    if (!state || !lastInput) return;
    const had = document.activeElement;
    const isRolling = state.mode === 'rolling';

    if (isRolling) {
      const { start, end } = visibleRange(state);
      const key = `r:${start}:${end}`;
      if (lastTitleKey !== key) {
        lastTitleKey = key;
        const vis = document.createElement('span');
        vis.setAttribute('aria-hidden', 'true');
        vis.textContent = rangeTitle(start, end);
        const sr = document.createElement('span');
        sr.className = 'sr-only';
        sr.textContent = rangeLabel(start, end);
        title.replaceChildren(vis, sr);
      }
      const unit = state.weeksPerPage === 1 ? 'week' : 'two weeks';
      prev.setAttribute('aria-label', `Previous ${unit}`);
      next.setAttribute('aria-label', `Next ${unit}`);
    } else {
      const label = monthTitle(state.month);
      const key = `m:${label}`;
      if (lastTitleKey !== key) {
        lastTitleKey = key;
        title.textContent = label;
      }
      prev.setAttribute('aria-label', 'Previous month');
      next.setAttribute('aria-label', 'Next month');
    }

    if (monthBtn) {
      monthBtn.disabled = lastInput.loading || lastInput.days.size === 0;
    }

    if (lastInput.loading) {
      if (sheetOpen) closeSheetInternal(false);
      prev.disabled = true;
      next.disabled = true;
      grid.dataset.loading = 'true';
      grid.setAttribute('aria-busy', 'true');
      const cells = isRolling
        ? rollingGrid(visibleRange(state).start, state.weeksPerPage, EMPTY_DAYS)
        : monthGrid(state.month, EMPTY_DAYS);
      grid.replaceChildren(...cells.map((c) => buildCell(c, state!.today, null, false, handleMainPick)));
      return;
    }

    if (sheetOpen && lastInput.days.size === 0) closeSheetInternal(false);
    delete grid.dataset.loading;
    grid.removeAttribute('aria-busy');
    prev.disabled = !canStep(state, -1);
    next.disabled = !canStep(state, 1);

    const cells = isRolling
      ? rollingGrid(visibleRange(state).start, state.weeksPerPage, lastInput.days)
      : monthGrid(state.month, lastInput.days);
    grid.replaceChildren(
      ...cells.map((c) => buildCell(c, state!.today, lastInput!.day, isRolling, handleMainPick)),
    );

    if (sheetOpen) renderSheet();

    if (pendingFocusDate) {
      const targetDate = pendingFocusDate;
      pendingFocusDate = null;
      const target = grid.querySelector<HTMLElement>(`[data-date="${targetDate}"]`);
      if (target) target.focus();
      else if (monthBtn && monthBtn.offsetParent !== null && !monthBtn.disabled) monthBtn.focus();
    } else if (had === prev && prev.disabled && !next.disabled) {
      next.focus();
    } else if (had === next && next.disabled && !prev.disabled) {
      prev.focus();
    }
  }

  function handleStep(delta: -1 | 1) {
    if (!state || !lastInput || lastInput.loading) return;
    if (!canStep(state, delta)) return;
    const moved = step(state, delta, lastInput.day, lastInput.days);
    state = moved.state;
    if (state.mode === 'month') {
      renderMain();
      return;
    }
    options.onDay(moved.day, 'auto');
  }

  function handleSheetStep(delta: -1 | 1) {
    if (!sheetOpen || !state) return;
    const { first, last } = monthBounds(state);
    const nextMonth = addMonth(sheetMonth, delta);
    if (nextMonth < first || nextMonth > last) return;
    sheetMonth = nextMonth;
    renderSheet();
  }

  const onPrevClick = () => handleStep(-1);
  const onNextClick = () => handleStep(1);
  const onMonthBtnClick = () => openSheet();
  const onSheetCloseClick = () => closeSheetInternal(true);
  const onSheetBackdropClick = () => closeSheetInternal(true);
  const onSheetPrevClick = () => handleSheetStep(-1);
  const onSheetNextClick = () => handleSheetStep(1);

  const onDocumentKeydown = (event: KeyboardEvent) => {
    if (!sheetOpen || !sheet) return;
    if (event.key === 'Escape') {
      event.preventDefault();
      closeSheetInternal(true);
      return;
    }
    if (event.key === 'Tab') {
      const focusables = Array.from(
        sheet.querySelectorAll<HTMLElement>(
          'button:not(:disabled), [href], input:not(:disabled), [tabindex]:not([tabindex="-1"])',
        ),
      ).filter((el) => el.offsetParent !== null);
      if (!focusables.length) {
        event.preventDefault();
        return;
      }
      const firstEl = focusables[0];
      const lastEl = focusables[focusables.length - 1];
      const active = document.activeElement as HTMLElement | null;
      if (event.shiftKey) {
        if (!active || active === firstEl || !sheet.contains(active)) {
          event.preventDefault();
          lastEl.focus();
        }
      } else if (!active || active === lastEl || !sheet.contains(active)) {
        event.preventDefault();
        firstEl.focus();
      }
    }
  };

  const onMobileChange = () => {
    const nextMode: PickerMode = mobileMq.matches ? 'rolling' : 'month';
    if (nextMode === 'month' && sheetOpen) closeSheetInternal(false);
    if (!state || state.mode === nextMode) return;
    state = withMode(state, nextMode, lastInput?.day ?? null);
    if (
      nextMode === 'month' &&
      lastInput &&
      !lastInput.loading &&
      lastInput.day === null &&
      lastInput.days.size > 0
    ) {
      const range = visibleRange(state);
      const found =
        firstOpenIn(range.start, range.end, lastInput.days) ??
        firstOpenIn(state.today, state.lastDate, lastInput.days);
      if (found) {
        state = syncToDay(state, found);
        options.onDay(found, 'auto');
        return;
      }
    }
    renderMain();
  };

  const onOrientationChange = () => {
    const nextWeeks = resolveWeeksForOrientation(portraitMq.matches);
    if (!state || state.weeksPerPage === nextWeeks) return;
    state = withWeeksPerPage(state, nextWeeks, lastInput?.day ?? null);
    if (
      state.mode === 'rolling' &&
      lastInput &&
      !lastInput.loading &&
      lastInput.day === null &&
      lastInput.days.size > 0
    ) {
      const range = visibleRange(state);
      const found = firstOpenIn(range.start, range.end, lastInput.days);
      options.onDay(found, 'auto');
      return;
    }
    renderMain();
  };

  prev.addEventListener('click', onPrevClick);
  next.addEventListener('click', onNextClick);
  monthBtn?.addEventListener('click', onMonthBtnClick);
  sheetClose?.addEventListener('click', onSheetCloseClick);
  sheetBackdrop?.addEventListener('click', onSheetBackdropClick);
  sheetPrev?.addEventListener('click', onSheetPrevClick);
  sheetNext?.addEventListener('click', onSheetNextClick);
  document.addEventListener('keydown', onDocumentKeydown);
  mobileMq.addEventListener('change', onMobileChange);
  portraitMq.addEventListener('change', onOrientationChange);

  return {
    render(input: DatePickerRenderInput) {
      const zone = pickZone(input.tz);
      if (!state) {
        const initDay = pendingSyncDay !== undefined ? pendingSyncDay : input.day;
        pendingSyncDay = undefined;
        state = initPicker({
          mode: mobileMq.matches ? 'rolling' : 'month',
          weeksPerPage: readInitialWeeks(portraitMq.matches),
          nowMs: input.nowMs,
          tz: zone,
          day: initDay,
        });
        lastTz = zone;
      } else {
        const nextToday = guestDate(input.nowMs, zone);
        if (zone !== lastTz || nextToday !== state.today) {
          const targetDay = pendingSyncDay !== undefined ? pendingSyncDay : input.day;
          pendingSyncDay = undefined;
          state = withZone(state, input.nowMs, zone, targetDay);
          lastTz = zone;
        } else if (pendingSyncDay !== undefined) {
          state = syncToDay(state, pendingSyncDay);
          pendingSyncDay = undefined;
        }
      }
      lastInput = input;
      renderMain();
    },
    syncToDay(day: string | null, opts?: { focus?: boolean }) {
      if (opts?.focus && day) pendingFocusDate = day;
      if (state) state = syncToDay(state, day);
      else pendingSyncDay = day;
    },
    mode(): PickerMode {
      return state ? state.mode : mobileMq.matches ? 'rolling' : 'month';
    },
    firstOpenOnPage(open: Open): string | null {
      if (!state) return null;
      const { start, end } = visibleRange(state);
      return firstOpenIn(start, end, open);
    },
    nextOpenAfterPage(open: Open): string | null {
      if (!state) return null;
      return nextOpenAfter(visibleRange(state).end, state, open);
    },
    closeSheet() {
      closeSheetInternal(false);
    },
    destroy() {
      closeSheetInternal(false);
      prev.removeEventListener('click', onPrevClick);
      next.removeEventListener('click', onNextClick);
      monthBtn?.removeEventListener('click', onMonthBtnClick);
      sheetClose?.removeEventListener('click', onSheetCloseClick);
      sheetBackdrop?.removeEventListener('click', onSheetBackdropClick);
      sheetPrev?.removeEventListener('click', onSheetPrevClick);
      sheetNext?.removeEventListener('click', onSheetNextClick);
      document.removeEventListener('keydown', onDocumentKeydown);
      mobileMq.removeEventListener('change', onMobileChange);
      portraitMq.removeEventListener('change', onOrientationChange);
    },
  };
}
