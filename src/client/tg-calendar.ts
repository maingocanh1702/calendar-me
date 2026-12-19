// Interactive Telegram Mini App Outlook-style Day Timeline client (/tg/calendar, DD-53).
// Renders strictly via safe DOM textContent (never parses untrusted strings as markup), authenticates with
// Telegram WebApp initData HMAC header, supports 7-day rolling strip + Day Timeline + Block/Remove Busy.
import {
  clampCreateRange,
  computeTimelineHours,
  defaultCreateRange,
  findMinuteOverlaps,
  fmtDurationMin,
  fmtMin,
  packOverlappingSpans,
} from './tg-calendar-layout';

interface TelegramWebApp {
  initData?: string;
  colorScheme?: 'light' | 'dark';
  ready?: () => void;
  expand?: () => void;
  setHeaderColor?: (color: string) => void;
  setBackgroundColor?: (color: string) => void;
  openLink?: (url: string) => void;
  onEvent?: (event: string, cb: () => void) => void;
  HapticFeedback?: {
    selectionChanged?: () => void;
    impactOccurred?: (style: 'light' | 'medium' | 'heavy' | 'rigid' | 'soft') => void;
    notificationOccurred?: (type: 'error' | 'success' | 'warning') => void;
  };
}

declare global {
  interface Window {
    Telegram?: { WebApp?: TelegramWebApp };
  }
}

export interface TgBusyItem {
  id: string;
  source: 'bot' | 'gcal';
  publicId: string | null;
  title: string;
  startUtc: number;
  endUtc: number;
  startMin: number;
  endMin: number;
  isAllDay: boolean;
  isRecurring: boolean;
  recurrenceLabel: string | null;
  isUnnamed: boolean;
  htmlLink: string | null;
}

export interface TgFreeGap {
  startMin: number;
  endMin: number;
  startUtc: number;
  endUtc: number;
}

export interface TgBookingItem {
  publicId: string;
  status: 'confirmed' | 'pending';
  type: number;
  callName: string;
  startUtc: number;
  endUtc: number;
  startMin: number;
  endMin: number;
  guestName: string;
  guestEmail: string;
  guestTz: string;
  language: string;
  languageLabel?: string;
  topic: string;
  link: string | null;
  meetUrl: string | null;
  expiresAt: number;
  rescheduleCount: number;
  extraGuests: string[];
  pastConfirmedCount: number;
  lastConfirmedStartUtc: number | null;
}

export interface TgWeekDay {
  date: string;
  weekdayShort: string;
  dayNum: number;
  isToday: boolean;
  inRange: boolean;
  isOff: boolean;
  hasBusy: boolean;
  hasConfirmed: boolean;
  hasPending: boolean;
}

export interface TgDayPayload {
  ok: true;
  date: string;
  today: string;
  minDate: string;
  maxDate: string;
  nowUtc: number;
  hostTimeZone: string;
  hostTimeZoneLabel: string;
  hostSettings: { paused: boolean; noticeHours: number; dailyCap: number };
  openWindows: Array<{ startMin: number; endMin: number }>;
  dateOverride: { mode: 'off' } | { mode: 'custom'; windows: Array<{ startMin: number; endMin: number }> } | null;
  calendarUnavailable: boolean;
  busyBlocks: TgBusyItem[];
  freeGaps: TgFreeGap[];
  bookings: TgBookingItem[];
  weekStart: string;
  weekEnd: string;
  canPrevWeek: boolean;
  canNextWeek: boolean;
  weekDays: TgWeekDay[];
}

type RepeatPreset = 'once' | 'd3' | 'd5' | 'd7' | 'wd4' | 'wd0' | 'wk4' | 'wk0';

const REPEAT_OPTIONS: ReadonlyArray<{ id: RepeatPreset; label: string }> = [
  { id: 'once', label: 'Once' },
  { id: 'd3', label: '3 days' },
  { id: 'd5', label: '5 days' },
  { id: 'd7', label: '7 days' },
  { id: 'wd4', label: 'Weekdays · 4w' },
  { id: 'wd0', label: 'Weekdays · ongoing' },
  { id: 'wk4', label: 'Weekly · 4w' },
  { id: 'wk0', label: 'Weekly · ongoing' },
];

const HOUR_PX = 60;
const DAY_MS = 24 * 60 * 60 * 1000;

function el<K extends keyof HTMLElementTagNameMap>(
  tag: K,
  className?: string,
  text?: string,
): HTMLElementTagNameMap[K] {
  const node = document.createElement(tag);
  if (className) node.className = className;
  if (text !== undefined) node.textContent = text;
  return node;
}

// workers-types merges HTMLRewriter's Element.append overload into DOM Element; use appendChild directly.
function mount(parent: Node, ...children: Node[]): void {
  for (const child of children) parent.appendChild(child);
}

function addDays(dateStr: string, days: number): string {
  const ms = Date.parse(`${dateStr}T00:00:00Z`) + days * DAY_MS;
  return new Date(ms).toISOString().slice(0, 10);
}

function formatDayHeading(dateStr: string): string {
  const ms = Date.parse(`${dateStr}T12:00:00Z`);
  return new Intl.DateTimeFormat('en-US', {
    timeZone: 'UTC',
    weekday: 'short',
    day: 'numeric',
    month: 'short',
    year: 'numeric',
  }).format(ms);
}

function formatShortMonthHeader(dateStr: string): string {
  const ms = Date.parse(`${dateStr}T12:00:00Z`);
  return new Intl.DateTimeFormat('en-US', {
    timeZone: 'UTC',
    weekday: 'short',
    day: 'numeric',
    month: 'short',
  }).format(ms);
}

function safeHref(raw: string | null | undefined): string | null {
  if (!raw) return null;
  try {
    const u = new URL(raw);
    if (u.protocol === 'https:') return u.toString();
  } catch {}
  return null;
}

function wireExternalLink(a: HTMLAnchorElement, href: string): void {
  a.href = href;
  a.target = '_blank';
  a.rel = 'noopener noreferrer';
  a.addEventListener('click', (e) => {
    if (typeof tg?.openLink === 'function') {
      e.preventDefault();
      try {
        tg.openLink(href);
      } catch {
        window.open(href, '_blank', 'noopener,noreferrer');
      }
    }
  });
}

function nowHostMinutes(timeZone: string): number {
  const parts = Object.fromEntries(
    new Intl.DateTimeFormat('en-US', {
      timeZone,
      hourCycle: 'h23',
      hour: '2-digit',
      minute: '2-digit',
    })
      .formatToParts(Date.now())
      .map((p) => [p.type, p.value]),
  );
  return Number(parts.hour) * 60 + Number(parts.minute);
}

function formatExpiryRemaining(expiresAt: number, nowMs: number): string {
  const diffMin = Math.max(0, Math.round((expiresAt - nowMs) / 60_000));
  if (diffMin <= 0) return 'Expiring now';
  const h = Math.floor(diffMin / 60);
  const m = diffMin % 60;
  if (h === 0) return `Expires in ${m}m`;
  if (m === 0) return `Expires in ${h}h`;
  return `Expires in ${h}h ${m}m`;
}

function newIdempotencyKey(): string {
  if (typeof crypto !== 'undefined' && typeof crypto.randomUUID === 'function') {
    return crypto.randomUUID().replace(/-/g, '');
  }
  return `k${Date.now().toString(36)}${Math.random().toString(36).slice(2, 12)}`;
}

// ---- Boot ----
const tg = window.Telegram?.WebApp;

function syncTelegramTheme() {
  if (tg?.colorScheme === 'dark' || tg?.colorScheme === 'light') {
    document.documentElement.dataset.theme = tg.colorScheme;
  }
  const bg = getComputedStyle(document.documentElement).getPropertyValue('--bg').trim();
  if (bg) {
    try {
      tg?.setHeaderColor?.(bg);
      tg?.setBackgroundColor?.(bg);
    } catch {}
  }
}

try {
  tg?.ready?.();
  tg?.expand?.();
  syncTelegramTheme();
  tg?.onEvent?.('themeChanged', syncTelegramTheme);
} catch {}

function haptic(kind: 'select' | 'impact' | 'success' | 'error') {
  try {
    if (kind === 'select') tg?.HapticFeedback?.selectionChanged?.();
    else if (kind === 'impact') tg?.HapticFeedback?.impactOccurred?.('light');
    else tg?.HapticFeedback?.notificationOccurred?.(kind);
  } catch {}
}

function authHeaders(extra?: Record<string, string>): HeadersInit {
  const headers: Record<string, string> = { ...(extra ?? {}) };
  const initData = tg?.initData?.trim();
  if (initData) headers.authorization = `tma ${initData}`;
  return headers;
}

// ---- DOM refs ----
const monthTitleEl = document.getElementById('tma-month-title')!;
const tzTextEl = document.getElementById('tma-tz-text')!;
const pausedPillEl = document.getElementById('tma-paused-pill')!;
const todayBtn = document.getElementById('tma-today-btn') as HTMLButtonElement;
const syncBtn = document.getElementById('tma-sync-btn') as HTMLButtonElement;
const prevWeekBtn = document.getElementById('tma-prev-week') as HTMLButtonElement;
const nextWeekBtn = document.getElementById('tma-next-week') as HTMLButtonElement;
const weekDaysEl = document.getElementById('tma-week-days')!;
const bannersEl = document.getElementById('tma-banners')!;
const allDayBarEl = document.getElementById('tma-allday-bar')!;
const allDayChipsEl = document.getElementById('tma-allday-chips')!;
const mainEl = document.getElementById('tma-main')!;
const fabBtn = document.getElementById('tma-fab') as HTMLButtonElement;
const backdropEl = document.getElementById('tma-backdrop')!;
const sheetEl = document.getElementById('tma-sheet')!;
const sheetTitleEl = document.getElementById('tma-sheet-title')!;
const sheetCloseBtn = document.getElementById('tma-sheet-close') as HTMLButtonElement;
const sheetBodyEl = document.getElementById('tma-sheet-body')!;
const toastEl = document.getElementById('tma-toast')!;

// ---- State ----
const dayCache = new Map<string, TgDayPayload>();
let currentDay: TgDayPayload | null = null;
let activeDate = '';
let loadSeq = 0;
let hasScrolledInitial = false;
let toastTimer: ReturnType<typeof setTimeout> | undefined;
let lastSheetTrigger: HTMLElement | null = null;

function showToast(message: string) {
  toastEl.textContent = message;
  toastEl.classList.add('is-visible');
  if (toastTimer !== undefined) clearTimeout(toastTimer);
  toastTimer = setTimeout(() => {
    toastEl.classList.remove('is-visible');
  }, 3000);
}

// ---- Sheet Management ----
function openSheet(title: string, renderBody: (container: HTMLElement) => void, trigger?: HTMLElement | null) {
  lastSheetTrigger = trigger ?? (document.activeElement instanceof HTMLElement ? document.activeElement : null);
  sheetTitleEl.textContent = title;
  sheetBodyEl.replaceChildren();
  renderBody(sheetBodyEl);
  sheetEl.hidden = false;
  document.body.classList.add('tma-sheet-open');
  requestAnimationFrame(() => {
    backdropEl.classList.add('is-open');
    sheetEl.classList.add('is-open');
    sheetCloseBtn.focus();
  });
}

function closeSheet() {
  if (sheetEl.hidden) return;
  backdropEl.classList.remove('is-open');
  sheetEl.classList.remove('is-open');
  document.body.classList.remove('tma-sheet-open');
  const trigger = lastSheetTrigger;
  setTimeout(() => {
    if (!sheetEl.classList.contains('is-open')) {
      sheetEl.hidden = true;
      sheetBodyEl.replaceChildren();
    }
    trigger?.focus?.();
  }, 240);
}

backdropEl.addEventListener('click', closeSheet);
sheetCloseBtn.addEventListener('click', closeSheet);
document.addEventListener('keydown', (e) => {
  if (e.key === 'Escape' && !sheetEl.hidden) closeSheet();
});

// ---- Rendering: Skeleton & Error States ----
function renderSkeleton() {
  const wrap = el('div', 'tma-skeleton');
  const heights = [false, true, false, false, true, false];
  for (let i = 0; i < heights.length; i++) {
    const row = el('div', 'tma-skel-row');
    mount(row, el('div', 'tma-skel-time'), el('div', heights[i] ? 'tma-skel-card tma-skel-card--tall' : 'tma-skel-card'));
    mount(wrap, row);
  }
  mainEl.replaceChildren(wrap);
}

function renderStateCard(opts: {
  title: string;
  description: string;
  isError?: boolean;
  retryLabel?: string;
  onRetry?: () => void;
}) {
  const card = el('div', 'tma-state-card');
  const icon = el('div', opts.isError ? 'tma-state-icon tma-state-icon--error' : 'tma-state-icon', opts.isError ? '!' : '📅');
  mount(card, icon, el('h2', 'tma-state-title', opts.title), el('p', 'tma-state-desc', opts.description));
  if (opts.retryLabel && opts.onRetry) {
    const btn = el('button', 'tma-btn-primary', opts.retryLabel);
    btn.type = 'button';
    btn.addEventListener('click', opts.onRetry);
    mount(card, btn);
  }
  mainEl.replaceChildren(card);
  bannersEl.replaceChildren();
  allDayBarEl.hidden = true;
  fabBtn.hidden = true;
}

// ---- Rendering: Week Strip ----
function renderWeekStrip(day: TgDayPayload) {
  prevWeekBtn.disabled = !day.canPrevWeek;
  nextWeekBtn.disabled = !day.canNextWeek;

  const frag = document.createDocumentFragment();
  for (const d of day.weekDays) {
    const btn = el('button', 'tma-day-cell');
    btn.type = 'button';
    btn.setAttribute('role', 'tab');
    btn.setAttribute('aria-selected', String(d.date === day.date));
    btn.setAttribute('aria-label', `${d.weekdayShort} ${d.date}`);
    if (d.date === day.date) btn.classList.add('is-selected');
    if (d.isToday) btn.classList.add('is-today');
    if (d.isOff) btn.classList.add('is-off');
    btn.disabled = !d.inRange;

    mount(btn, el('span', 'tma-day-dow', d.weekdayShort), el('span', 'tma-day-num', String(d.dayNum)));

    const dots = el('span', 'tma-day-dots');
    if (d.hasPending) mount(dots, el('span', 'tma-dot tma-dot--pending'));
    if (d.hasConfirmed) mount(dots, el('span', 'tma-dot tma-dot--confirmed'));
    if (d.hasBusy) mount(dots, el('span', 'tma-dot tma-dot--busy'));
    mount(btn, dots);

    btn.addEventListener('click', () => {
      if (d.date === activeDate) return;
      haptic('select');
      void loadDay(d.date);
    });
    mount(frag, btn);
  }
  weekDaysEl.replaceChildren(frag);
}

// ---- Rendering: Banners & All-Day Strip ----
function renderBannersAndAllDay(day: TgDayPayload) {
  const banners: HTMLElement[] = [];

  if (day.calendarUnavailable) {
    const b = el('div', 'tma-banner tma-banner--warn');
    mount(b, el('span', undefined, 'Google Calendar unavailable — showing Meet calls & bot blocks only.'));
    const retry = el('button', 'tma-banner-cta', 'Retry');
    retry.type = 'button';
    retry.addEventListener('click', () => void loadDay(day.date, { force: true }));
    mount(b, retry);
    banners.push(b);
  }

  if (day.dateOverride?.mode === 'off') {
    const b = el('div', 'tma-banner tma-banner--off');
    mount(b, el('span', undefined, 'Day off — public booking slots are closed for this date.'));
    banners.push(b);
  } else if (day.busyBlocks.length === 0 && day.bookings.length === 0 && !day.calendarUnavailable) {
    const b = el('div', 'tma-banner tma-banner--free');
    const win = day.openWindows[0];
    const winText = win ? `${fmtMin(win.startMin)}–${fmtMin(win.endMin)} open` : 'No events scheduled';
    mount(b, el('span', undefined, `Completely free · ${winText}`));
    if (day.date >= day.today && day.freeGaps.length > 0) {
      const gap = day.freeGaps[0];
      const cta = el('button', 'tma-banner-cta', `+ Block ${fmtMin(gap.startMin)}–${fmtMin(gap.endMin)}`);
      cta.type = 'button';
      cta.addEventListener('click', () => openCreateBusySheet(day, gap.startMin, gap.endMin, cta));
      mount(b, cta);
    }
    banners.push(b);
  }

  bannersEl.replaceChildren(...banners);

  // All-day events bar
  const allDayBusy = day.busyBlocks.filter((b) => b.isAllDay);
  if (allDayBusy.length === 0) {
    allDayBarEl.hidden = true;
    allDayChipsEl.replaceChildren();
  } else {
    allDayBarEl.hidden = false;
    const chips = allDayBusy.map((item) => {
      const chip = el('button', item.source === 'bot' ? 'tma-allday-chip is-bot' : 'tma-allday-chip', item.title);
      chip.type = 'button';
      chip.addEventListener('click', () => openBusyDetailSheet(day, item, chip));
      return chip;
    });
    allDayChipsEl.replaceChildren(...chips);
  }
}

// ---- Rendering: Vertical Outlook Day Timeline ----
type VisualCard =
  | { id: string; kind: 'busy'; startMin: number; endMin: number; busy: TgBusyItem }
  | { id: string; kind: 'booking'; startMin: number; endMin: number; booking: TgBookingItem };

function renderTimeline(day: TgDayPayload) {
  const timedBusy = day.busyBlocks.filter((b) => !b.isAllDay);
  const cards: VisualCard[] = [
    ...timedBusy.map((busy) => ({ id: busy.id, kind: 'busy' as const, startMin: busy.startMin, endMin: busy.endMin, busy })),
    ...day.bookings.map((booking) => ({
      id: `bk:${booking.publicId}`,
      kind: 'booking' as const,
      startMin: booking.startMin,
      endMin: booking.endMin,
      booking,
    })),
  ];

  const { startHour, endHour } = computeTimelineHours(cards, day.openWindows);
  const startMinBound = startHour * 60;
  const totalHeightPx = (endHour - startHour) * HOUR_PX;
  const minToTop = (m: number) => ((m - startMinBound) / 60) * HOUR_PX;

  const timeline = el('div', 'tma-timeline');
  timeline.style.height = `${totalHeightPx}px`;

  // Closed-hours base + open-hours white bands
  mount(timeline, el('div', 'tma-timeline-bg'));
  for (const w of day.openWindows) {
    const band = el('div', 'tma-open-band');
    const top = Math.max(0, minToTop(w.startMin));
    const bottom = Math.min(totalHeightPx, minToTop(w.endMin));
    if (bottom > top) {
      band.style.top = `${top}px`;
      band.style.height = `${bottom - top}px`;
      mount(timeline, band);
    }
  }

  // Hour labels & grid lines
  for (let h = startHour; h < endHour; h++) {
    const row = el('div', 'tma-hour-row');
    row.style.top = `${(h - startHour) * HOUR_PX}px`;
    mount(row, el('span', 'tma-hour-label', `${String(h).padStart(2, '0')}:00`), el('div', 'tma-hour-line'));
    mount(timeline, row);
  }

  // Tappable 30-min empty background rows
  const isPastDay = day.date < day.today;
  const nowMin = day.date === day.today ? nowHostMinutes(day.hostTimeZone) : -1;
  for (let m = startMinBound; m < endHour * 60; m += 30) {
    const hit = el('button', 'tma-slot-hit');
    hit.type = 'button';
    const slotEnd = Math.min(24 * 60, m + 30);
    const inPast = isPastDay || (day.date === day.today && slotEnd <= nowMin);
    hit.disabled = inPast;
    hit.style.top = `${minToTop(m)}px`;
    hit.setAttribute('aria-label', inPast ? `${fmtMin(m)} (past)` : `Block busy from ${fmtMin(m)}`);
    if (!inPast) {
      hit.addEventListener('click', () => {
        haptic('impact');
        openCreateBusySheet(day, m, Math.min(24 * 60, m + 60), hit);
      });
    }
    mount(timeline, hit);
  }

  // Inline "+ Block" pills inside free open-hour gaps
  if (!isPastDay && (timedBusy.length > 0 || day.bookings.length > 0)) {
    for (const gap of day.freeGaps) {
      const top = Math.max(0, minToTop(gap.startMin));
      const height = Math.min(totalHeightPx, minToTop(gap.endMin)) - top;
      if (height < 28) continue;
      const wrap = el('div', 'tma-gap-pill-wrap');
      wrap.style.top = `${top}px`;
      wrap.style.height = `${height}px`;
      const pill = el('button', 'tma-gap-pill', `+ Block ${fmtMin(gap.startMin)}–${fmtMin(gap.endMin)}`);
      pill.type = 'button';
      pill.addEventListener('click', () => {
        haptic('impact');
        openCreateBusySheet(day, gap.startMin, gap.endMin, pill);
      });
      mount(wrap, pill);
      mount(timeline, wrap);
    }
  }

  // Event & booking cards packed side-by-side when overlapping
  const eventsLayer = el('div', 'tma-events-layer');
  const packed = packOverlappingSpans(cards);
  for (const { item, column, columnCount } of packed) {
    const top = Math.max(0, minToTop(item.startMin));
    const rawHeight = minToTop(item.endMin) - top;
    const height = Math.max(26, rawHeight - 2);
    const widthPct = 100 / columnCount;
    const leftPct = column * widthPct;

    const card = el('button', 'tma-event-card');
    card.type = 'button';
    card.style.top = `${top + 1}px`;
    card.style.height = `${height}px`;
    card.style.left = `${leftPct}%`;
    card.style.width = columnCount > 1 ? `calc(${widthPct}% - 4px)` : '100%';
    if (height < 42) card.classList.add('is-compact');

    const timeRange = `${fmtMin(item.startMin)}–${fmtMin(item.endMin)}`;
    const dur = fmtDurationMin(item.endMin - item.startMin);

    if (item.kind === 'busy') {
      const b = item.busy;
      if (b.source === 'bot') card.classList.add('tma-event-card--bot');
      const head = el('div', 'tma-event-head');
      mount(head, el('span', 'tma-event-title', b.title));
      if (b.isRecurring && height >= 42) {
        mount(head, el('span', 'tma-event-badge', '↻'));
      }
      mount(card, head);
      const sourceText = b.source === 'bot' ? (b.recurrenceLabel ? b.recurrenceLabel : 'Bot busy') : 'Google Calendar';
      mount(card, el('span', 'tma-event-meta', height < 42 ? timeRange : `${timeRange} (${dur}) · ${sourceText}`));
      card.addEventListener('click', () => {
        haptic('select');
        openBusyDetailSheet(day, b, card);
      });
    } else {
      const bk = item.booking;
      card.classList.add(bk.status === 'pending' ? 'tma-event-card--pending' : 'tma-event-card--confirmed');
      const head = el('div', 'tma-event-head');
      mount(head, el('span', 'tma-event-title', bk.guestName));
      if (bk.status === 'pending') {
        mount(head, el('span', 'tma-event-badge', 'Pending'));
      }
      mount(card, head);
      const meta =
        height < 42
          ? `${timeRange} · ${bk.type}m`
          : `${timeRange} · ${bk.callName} (${bk.type}m)${bk.status === 'confirmed' ? ' · Meet' : ''}`;
      mount(card, el('span', 'tma-event-meta', meta));
      card.addEventListener('click', () => {
        haptic('select');
        openBookingDetailSheet(day, bk, card);
      });
    }

    mount(eventsLayer, card);
  }
  mount(timeline, eventsLayer);

  // Current-time needle when viewing today
  if (day.date === day.today) {
    const curMin = nowHostMinutes(day.hostTimeZone);
    if (curMin >= startMinBound && curMin <= endHour * 60) {
      const needle = el('div', 'tma-now-needle');
      needle.id = 'tma-now-needle';
      needle.dataset.startMin = String(startMinBound);
      needle.dataset.endMin = String(endHour * 60);
      needle.style.top = `${minToTop(curMin)}px`;
      mount(timeline, needle);
    }
  }

  mainEl.replaceChildren(timeline);

  if (!hasScrolledInitial) {
    hasScrolledInitial = true;
    const focusMin = day.date === day.today ? Math.max(startMinBound, nowHostMinutes(day.hostTimeZone) - 60) : Math.max(startMinBound, (day.openWindows[0]?.startMin ?? 9 * 60) - 30);
    mainEl.scrollTop = Math.max(0, minToTop(focusMin));
  }
}

// ---- Sheet: Create Busy Block ----
function openCreateBusySheet(day: TgDayPayload, initialStartMin: number, initialEndMin: number, trigger?: HTMLElement | null) {
  let { startMin, endMin } = clampCreateRange(initialStartMin, initialEndMin);
  let repeat: RepeatPreset = 'once';
  let titleText = '';
  let idempotencyKey = newIdempotencyKey();
  let saving = false;

  const rotateKey = () => {
    idempotencyKey = newIdempotencyKey();
  };

  openSheet(
    `Block busy · ${formatShortMonthHeader(day.date)}`,
    (body) => {
      // 1. Start & End time steppers
      const timeGroup = el('div');
      mount(timeGroup, el('span', 'tma-field-label', `Time (${day.hostTimeZoneLabel})`));
      const grid = el('div', 'tma-stepper-grid');

      const startVal = el('span', 'tma-step-val', fmtMin(startMin));
      const endVal = el('span', 'tma-step-val', fmtMin(endMin));
      const startDec = el('button', 'tma-step-btn', '−');
      const startInc = el('button', 'tma-step-btn', '+');
      const endDec = el('button', 'tma-step-btn', '−');
      const endInc = el('button', 'tma-step-btn', '+');
      for (const b of [startDec, startInc, endDec, endInc]) b.type = 'button';
      startDec.setAttribute('aria-label', 'Earlier start time');
      startInc.setAttribute('aria-label', 'Later start time');
      endDec.setAttribute('aria-label', 'Earlier end time');
      endInc.setAttribute('aria-label', 'Later end time');

      const startBox = el('div', 'tma-stepper');
      mount(startBox, startDec, startVal, startInc);
      const endBox = el('div', 'tma-stepper');
      mount(endBox, endDec, endVal, endInc);
      mount(grid, startBox, endBox);
      mount(timeGroup, grid);

      // 2. Quick duration chips
      const durGroup = el('div');
      mount(durGroup, el('span', 'tma-field-label', 'Quick duration'));
      const durChips = el('div', 'tma-chips');
      const durPresets: Array<{ label: string; apply: () => void }> = [
        { label: '30m', apply: () => { endMin = Math.min(24 * 60, startMin + 30); } },
        { label: '1h', apply: () => { endMin = Math.min(24 * 60, startMin + 60); } },
        { label: '2h', apply: () => { endMin = Math.min(24 * 60, startMin + 120); } },
        {
          label: 'Full day',
          apply: () => {
            const win = day.openWindows[0] ?? { startMin: 9 * 60, endMin: 17 * 60 };
            startMin = win.startMin;
            endMin = win.endMin;
          },
        },
      ];
      for (const p of durPresets) {
        const c = el('button', 'tma-chip', p.label);
        c.type = 'button';
        c.addEventListener('click', () => {
          haptic('select');
          p.apply();
          rotateKey();
          syncForm();
        });
        mount(durChips, c);
      }
      mount(durGroup, durChips);

      // 3. Repeat chips
      const repGroup = el('div');
      mount(repGroup, el('span', 'tma-field-label', 'Repeat'));
      const repChips = el('div', 'tma-chips');
      const repButtons = new Map<RepeatPreset, HTMLButtonElement>();
      for (const opt of REPEAT_OPTIONS) {
        const c = el('button', 'tma-chip', opt.label);
        c.type = 'button';
        if (opt.id === repeat) c.classList.add('is-active');
        c.addEventListener('click', () => {
          haptic('select');
          repeat = opt.id;
          rotateKey();
          syncForm();
        });
        repButtons.set(opt.id, c);
        mount(repChips, c);
      }
      mount(repGroup, repChips);

      // 4. Optional Task Name
      const titleGroup = el('div');
      const titleLabel = el('label', 'tma-field-label', 'Task name (optional)');
      titleLabel.htmlFor = 'tma-busy-title-input';
      const titleInput = el('input', 'tma-input');
      titleInput.id = 'tma-busy-title-input';
      titleInput.type = 'text';
      titleInput.maxLength = 120;
      titleInput.placeholder = 'e.g. Deep work, Dentist, Travel';
      titleInput.addEventListener('input', () => {
        titleText = titleInput.value;
        rotateKey();
      });
      mount(titleGroup, titleLabel, titleInput);

      // 5. Overlap warning & inline error
      const warnBox = el('div', 'tma-overlap-warn');
      warnBox.hidden = true;
      const errEl = el('p', 'tma-inline-error');
      errEl.hidden = true;

      // 6. Submit button
      const saveBtn = el('button', 'tma-btn-primary');
      saveBtn.type = 'button';

      const syncForm = () => {
        startVal.textContent = fmtMin(startMin);
        endVal.textContent = fmtMin(endMin);
        startDec.disabled = saving || startMin <= 0;
        startInc.disabled = saving || startMin >= 24 * 60 - 15;
        endDec.disabled = saving || endMin <= startMin + 15;
        endInc.disabled = saving || endMin >= 24 * 60;
        for (const [id, btn] of repButtons) {
          btn.classList.toggle('is-active', id === repeat);
          btn.disabled = saving;
        }
        saveBtn.disabled = saving;
        saveBtn.textContent = saving
          ? 'Saving…'
          : `Block ${fmtMin(startMin)}–${fmtMin(endMin)} (${fmtDurationMin(endMin - startMin)})`;

        // Live overlap check against bookings + busy blocks on selected day
        const bookingHits = findMinuteOverlaps(startMin, endMin, day.bookings);
        const busyHits = findMinuteOverlaps(startMin, endMin, day.busyBlocks);
        if (bookingHits.length > 0 || busyHits.length > 0) {
          const parts: string[] = [];
          if (bookingHits.length > 0) {
            const names = bookingHits.slice(0, 2).map((b) => `${b.guestName} (${b.status})`).join(', ');
            parts.push(`Overlaps ${bookingHits.length} booking${bookingHits.length > 1 ? 's' : ''}: ${names} (not cancelled).`);
          }
          if (busyHits.length > 0) {
            parts.push(`Overlaps ${busyHits.length} existing calendar block${busyHits.length > 1 ? 's' : ''}.`);
          }
          warnBox.textContent = parts.join(' ');
          warnBox.hidden = false;
        } else {
          warnBox.hidden = true;
        }
      };

      startDec.addEventListener('click', () => {
        haptic('select');
        startMin = Math.max(0, startMin - 30);
        rotateKey();
        syncForm();
      });
      startInc.addEventListener('click', () => {
        haptic('select');
        startMin = Math.min(24 * 60 - 15, startMin + 30);
        if (endMin < startMin + 15) endMin = Math.min(24 * 60, startMin + 30);
        rotateKey();
        syncForm();
      });
      endDec.addEventListener('click', () => {
        haptic('select');
        endMin = Math.max(startMin + 15, endMin - 30);
        rotateKey();
        syncForm();
      });
      endInc.addEventListener('click', () => {
        haptic('select');
        endMin = Math.min(24 * 60, endMin + 30);
        rotateKey();
        syncForm();
      });

      saveBtn.addEventListener('click', async () => {
        if (saving) return;
        saving = true;
        errEl.hidden = true;
        syncForm();
        try {
          const res = await fetch('/api/tg/busy', {
            method: 'POST',
            headers: authHeaders({ 'content-type': 'application/json' }),
            body: JSON.stringify({
              date: day.date,
              startMin,
              endMin,
              title: titleText.trim() || undefined,
              repeat,
              idempotencyKey,
            }),
          });
          const data = (await res.json().catch(() => null)) as {
            ok?: boolean;
            error?: string;
            message?: string;
            adjustedDate?: string | null;
            overlaps?: unknown[];
          } | null;
          if (!res.ok || !data?.ok) {
            saving = false;
            // Keep the exact idempotencyKey on 409 in_flight so retries never duplicate an active Google insert;
            // rotate only when the server explicitly cancelled/reverted (500) or resolved/conflicted (other 409).
            if (res.status === 500 || (res.status === 409 && data?.error !== 'in_flight')) rotateKey();
            errEl.textContent = data?.message || 'Could not save busy block. Please try again.';
            errEl.hidden = false;
            haptic('error');
            syncForm();
            return;
          }
          haptic('success');
          dayCache.clear();
          closeSheet();
          const adjNote = data.adjustedDate ? ` (starts ${data.adjustedDate})` : '';
          showToast(`Blocked ${fmtMin(startMin)}–${fmtMin(endMin)}${adjNote}`);
          await loadDay(day.date, { force: true });
        } catch {
          saving = false;
          errEl.textContent = 'Network error. Tap again to retry safely.';
          errEl.hidden = false;
          haptic('error');
          syncForm();
        }
      });

      syncForm();
      mount(body, timeGroup, durGroup, repGroup, titleGroup, warnBox, errEl, saveBtn);
    },
    trigger,
  );
}

// ---- Sheet: Busy Block / External Event Detail ----
function openBusyDetailSheet(day: TgDayPayload, item: TgBusyItem, trigger?: HTMLElement | null) {
  openSheet(
    item.title,
    (body) => {
      const pill = el(
        'span',
        item.source === 'bot' ? 'tma-detail-pill tma-detail-pill--bot' : 'tma-detail-pill tma-detail-pill--gcal',
        item.source === 'bot' ? 'Bot busy block' : 'Google Calendar · Read-only',
      );
      mount(body, pill);

      const list = el('div', 'tma-meta-list');
      const addRow = (k: string, v: string) => {
        const row = el('div', 'tma-meta-row');
        mount(row, el('span', 'tma-meta-k', k), el('span', 'tma-meta-v', v));
        mount(list, row);
      };
      addRow('Date', formatDayHeading(day.date));
      addRow(
        'Time',
        item.isAllDay
          ? `All day (${day.hostTimeZoneLabel})`
          : `${fmtMin(item.startMin)}–${fmtMin(item.endMin)} (${fmtDurationMin(item.endMin - item.startMin)}) · ${day.hostTimeZoneLabel}`,
      );
      if (item.recurrenceLabel) addRow('Repeat', item.recurrenceLabel);
      else if (item.isRecurring) addRow('Repeat', 'Recurring event');
      mount(body, list);

      if (item.source === 'gcal') {
        mount(body, el('div', 'tma-note-box', 'This event comes from Google Calendar. Edit or delete it in Google Calendar.'));
        const link = safeHref(item.htmlLink);
        if (link) {
          const actions = el('div', 'tma-actions-row');
          const a = el('a', 'tma-btn-secondary', 'Open in Google Calendar ↗');
          wireExternalLink(a, link);
          mount(actions, a);
          mount(body, actions);
        }
        return;
      }

      // Bot-managed busy block -> Remove (2-step confirm for recurring series)
      const errEl = el('p', 'tma-inline-error');
      errEl.hidden = true;
      const actions = el('div', 'tma-actions-row');
      let confirmingSeries = false;
      let removing = false;

      const doRemove = async () => {
        if (removing || !item.publicId) return;
        removing = true;
        errEl.hidden = true;
        renderRemoveActions();
        try {
          const res = await fetch(`/api/tg/busy/${encodeURIComponent(item.publicId)}`, {
            method: 'DELETE',
            headers: authHeaders(),
          });
          const data = (await res.json().catch(() => null)) as { ok?: boolean; message?: string } | null;
          if (!res.ok || !data?.ok) {
            removing = false;
            errEl.textContent = data?.message || 'Could not remove busy block. Please try again.';
            errEl.hidden = false;
            haptic('error');
            renderRemoveActions();
            return;
          }
          haptic('success');
          dayCache.clear();
          closeSheet();
          showToast(item.isRecurring ? 'Removed busy series' : 'Removed busy block');
          await loadDay(day.date, { force: true });
        } catch {
          removing = false;
          errEl.textContent = 'Network error. Please try again.';
          errEl.hidden = false;
          haptic('error');
          renderRemoveActions();
        }
      };

      const renderRemoveActions = () => {
        actions.replaceChildren();
        if (item.isRecurring && !confirmingSeries) {
          const btn = el('button', 'tma-btn-danger', 'Remove entire series…');
          btn.type = 'button';
          btn.addEventListener('click', () => {
            haptic('impact');
            confirmingSeries = true;
            renderRemoveActions();
          });
          mount(actions, btn);
          return;
        }
        if (item.isRecurring && confirmingSeries) {
          const warn = el(
            'div',
            'tma-overlap-warn',
            'This removes all occurrences in this recurring series from Google Calendar.',
          );
          const cancelBtn = el('button', 'tma-btn-secondary', 'Keep');
          cancelBtn.type = 'button';
          cancelBtn.disabled = removing;
          cancelBtn.addEventListener('click', () => {
            confirmingSeries = false;
            renderRemoveActions();
          });
          const confirmBtn = el('button', 'tma-btn-danger', removing ? 'Removing…' : 'Confirm remove series');
          confirmBtn.type = 'button';
          confirmBtn.disabled = removing;
          confirmBtn.addEventListener('click', () => void doRemove());
          mount(actions, warn, cancelBtn, confirmBtn);
          return;
        }
        const btn = el('button', 'tma-btn-danger', removing ? 'Removing…' : 'Remove busy block');
        btn.type = 'button';
        btn.disabled = removing;
        btn.addEventListener('click', () => void doRemove());
        mount(actions, btn);
      };

      renderRemoveActions();
      mount(body, errEl, actions);
    },
    trigger,
  );
}

// ---- Sheet: Booking Detail (Confirmed & Pending) ----
function openBookingDetailSheet(day: TgDayPayload, bk: TgBookingItem, trigger?: HTMLElement | null) {
  openSheet(
    bk.guestName,
    (body) => {
      const pill = el(
        'span',
        bk.status === 'confirmed'
          ? 'tma-detail-pill tma-detail-pill--confirmed'
          : 'tma-detail-pill tma-detail-pill--pending',
        bk.status === 'confirmed'
          ? `Confirmed · ${bk.callName} (${bk.type}m)`
          : `Pending approval · ${formatExpiryRemaining(bk.expiresAt, Date.now())}`,
      );
      mount(body, pill);

      const list = el('div', 'tma-meta-list');
      const addRow = (k: string, v: string, href?: string | null) => {
        const row = el('div', 'tma-meta-row');
        mount(row, el('span', 'tma-meta-k', k));
        if (href) {
          const a = el('a', 'tma-meta-v tma-meta-link', v);
          wireExternalLink(a, href);
          mount(row, a);
        } else {
          mount(row, el('span', 'tma-meta-v', v));
        }
        mount(list, row);
      };

      addRow('When', `${formatDayHeading(day.date)} · ${fmtMin(bk.startMin)}–${fmtMin(bk.endMin)} (${day.hostTimeZoneLabel})`);
      addRow('Guest', `${bk.guestName} · ${bk.guestEmail}`);
      addRow('Guest timezone & language', `${bk.guestTz} · ${bk.languageLabel ?? bk.language}`);
      if (bk.extraGuests.length > 0) addRow('Extra guests', bk.extraGuests.join(', '));
      if (bk.pastConfirmedCount > 0) {
        addRow('History', `Returning guest (${bk.pastConfirmedCount} past call${bk.pastConfirmedCount > 1 ? 's' : ''})`);
      }
      if (bk.topic) addRow('Topic', bk.topic);
      const guestLink = safeHref(bk.link);
      if (guestLink) addRow('Link', guestLink, guestLink);
      mount(body, list);

      const meetHref = safeHref(bk.meetUrl);
      if (bk.status === 'confirmed' && meetHref) {
        const actions = el('div', 'tma-actions-row');
        const join = el('a', 'tma-btn-primary', 'Join Google Meet ↗');
        wireExternalLink(join, meetHref);
        mount(actions, join);
        mount(body, actions);
      } else if (bk.status === 'pending') {
        const warnBox = el('div', 'tma-overlap-warn');
        warnBox.hidden = true;
        const errEl = el('p', 'tma-inline-error');
        errEl.hidden = true;
        const actions = el('div', 'tma-actions-row');

        let confirmingDecline = false;
        let busyAction: 'approve' | 'decline' | null = null;
        let noteValue = '';

        const refreshAfterConflictOrStale = async (message: string, close: boolean) => {
          dayCache.clear();
          if (close) {
            closeSheet();
            showToast(message);
          } else {
            warnBox.textContent = message;
            warnBox.hidden = false;
          }
          await loadDay(day.date, { force: true });
        };

        const runApprove = async () => {
          if (busyAction) return;
          busyAction = 'approve';
          errEl.hidden = true;
          warnBox.hidden = true;
          renderPendingActions();
          try {
            const res = await fetch(`/api/tg/bookings/${encodeURIComponent(bk.publicId)}/approve`, {
              method: 'POST',
              headers: authHeaders({ 'content-type': 'application/json' }),
              body: JSON.stringify({ expectedRescheduleCount: bk.rescheduleCount }),
            });
            const data = (await res.json().catch(() => null)) as {
              ok?: boolean;
              error?: string;
              message?: string;
            } | null;
            if (!res.ok || !data?.ok) {
              busyAction = null;
              haptic('error');
              if (res.status === 409 && (data?.error === 'stale_revision' || data?.error === 'already_decided')) {
                await refreshAfterConflictOrStale(data.message || 'Booking changed — timeline refreshed.', true);
                return;
              }
              if (res.status === 409 && data?.error === 'slot_conflict') {
                warnBox.textContent = data.message || 'This slot overlaps another event on Google Calendar.';
                warnBox.hidden = false;
                renderPendingActions();
                return;
              }
              errEl.textContent = data?.message || 'Could not approve request. Please try again.';
              errEl.hidden = false;
              renderPendingActions();
              return;
            }
            haptic('success');
            dayCache.clear();
            closeSheet();
            showToast(`Approved · Invite sent to ${bk.guestEmail}`);
            await loadDay(day.date, { force: true });
          } catch {
            busyAction = null;
            errEl.textContent = 'Network error. Please try again.';
            errEl.hidden = false;
            haptic('error');
            renderPendingActions();
          }
        };

        const runDecline = async () => {
          if (busyAction) return;
          busyAction = 'decline';
          errEl.hidden = true;
          renderPendingActions();
          try {
            const res = await fetch(`/api/tg/bookings/${encodeURIComponent(bk.publicId)}/decline`, {
              method: 'POST',
              headers: authHeaders({ 'content-type': 'application/json' }),
              body: JSON.stringify({
                note: noteValue.trim() || undefined,
                expectedRescheduleCount: bk.rescheduleCount,
              }),
            });
            const data = (await res.json().catch(() => null)) as {
              ok?: boolean;
              error?: string;
              message?: string;
            } | null;
            if (!res.ok || !data?.ok) {
              busyAction = null;
              haptic('error');
              if (res.status === 409 && (data?.error === 'stale_revision' || data?.error === 'already_decided')) {
                await refreshAfterConflictOrStale(data.message || 'Booking changed — timeline refreshed.', true);
                return;
              }
              errEl.textContent = data?.message || 'Could not decline request. Please try again.';
              errEl.hidden = false;
              renderPendingActions();
              return;
            }
            haptic('success');
            dayCache.clear();
            closeSheet();
            showToast(`Declined · ${bk.guestName} emailed`);
            await loadDay(day.date, { force: true });
          } catch {
            busyAction = null;
            errEl.textContent = 'Network error. Please try again.';
            errEl.hidden = false;
            haptic('error');
            renderPendingActions();
          }
        };

        const renderPendingActions = () => {
          actions.replaceChildren();
          if (confirmingDecline) {
            const box = el('div', 'tma-decline-box');
            const label = el('label', 'tma-field-label', 'Optional note to guest');
            label.htmlFor = 'tma-decline-note';
            const area = el('textarea', 'tma-textarea');
            area.id = 'tma-decline-note';
            area.rows = 3;
            area.maxLength = 1000;
            area.placeholder = 'e.g. Travelling this week — feel free to pick next week.';
            area.value = noteValue;
            area.disabled = busyAction !== null;
            area.addEventListener('input', () => {
              noteValue = area.value;
            });

            const btnRow = el('div', 'tma-actions-row');
            const keepBtn = el('button', 'tma-btn-secondary', 'Back');
            keepBtn.type = 'button';
            keepBtn.disabled = busyAction !== null;
            keepBtn.addEventListener('click', () => {
              confirmingDecline = false;
              errEl.hidden = true;
              renderPendingActions();
            });
            const confirmBtn = el('button', 'tma-btn-danger', busyAction === 'decline' ? 'Declining…' : 'Confirm decline');
            confirmBtn.type = 'button';
            confirmBtn.disabled = busyAction !== null;
            confirmBtn.addEventListener('click', () => void runDecline());
            mount(btnRow, keepBtn, confirmBtn);
            mount(box, label, area, btnRow);
            mount(actions, box);
            return;
          }

          const approveBtn = el(
            'button',
            'tma-btn-primary',
            busyAction === 'approve' ? 'Approving…' : '✓ Approve & Create Meet',
          );
          approveBtn.type = 'button';
          approveBtn.disabled = busyAction !== null;
          approveBtn.addEventListener('click', () => {
            haptic('impact');
            void runApprove();
          });

          const declineBtn = el('button', 'tma-btn-danger', 'Decline…');
          declineBtn.type = 'button';
          declineBtn.disabled = busyAction !== null;
          declineBtn.addEventListener('click', () => {
            haptic('impact');
            confirmingDecline = true;
            renderPendingActions();
          });

          mount(actions, approveBtn, declineBtn);
        };

        renderPendingActions();
        mount(body, warnBox, errEl, actions);
      }
    },
    trigger,
  );
}

// ---- Data Loading ----
async function fetchDayPayload(date: string): Promise<{ ok: true; data: TgDayPayload } | { ok: false; status: number; message: string }> {
  const qs = date ? `?date=${encodeURIComponent(date)}` : '';
  const res = await fetch(`/api/tg/day${qs}`, {
    method: 'GET',
    headers: authHeaders(),
    cache: 'no-store',
  });
  const data = (await res.json().catch(() => null)) as (TgDayPayload & { error?: string; message?: string }) | null;
  if (!res.ok || !data?.ok) {
    return {
      ok: false,
      status: res.status,
      message: data?.message || 'Could not load your calendar.',
    };
  }
  return { ok: true, data };
}

function renderLoadedDay(day: TgDayPayload) {
  currentDay = day;
  activeDate = day.date;
  monthTitleEl.textContent = formatShortMonthHeader(day.date);
  tzTextEl.textContent = day.hostTimeZoneLabel;
  pausedPillEl.hidden = !day.hostSettings.paused;
  todayBtn.hidden = day.date === day.today;
  fabBtn.hidden = day.date < day.today;

  renderWeekStrip(day);
  renderBannersAndAllDay(day);
  renderTimeline(day);
}

async function prefetchDate(date: string) {
  if (!date || dayCache.has(date)) return;
  try {
    const res = await fetchDayPayload(date);
    if (res.ok) dayCache.set(res.data.date, res.data);
  } catch {}
}

async function loadDay(date: string, opts: { force?: boolean } = {}) {
  const seq = ++loadSeq;
  if (!opts.force && date && dayCache.has(date)) {
    syncBtn.classList.remove('is-spinning');
    syncBtn.disabled = false;
    const cached = dayCache.get(date)!;
    renderLoadedDay(cached);
    return;
  }

  syncBtn.classList.add('is-spinning');
  syncBtn.disabled = true;
  if (!currentDay || opts.force || !dayCache.has(date)) {
    renderSkeleton();
  }

  try {
    const res = await fetchDayPayload(date);
    if (seq !== loadSeq) return;
    if (!res.ok) {
      if (res.status === 401 || res.status === 403) {
        renderStateCard({
          title: res.status === 403 ? 'Owner access only' : 'Open from Telegram',
          description: res.message,
          isError: true,
        });
      } else {
        renderStateCard({
          title: 'Could not load calendar',
          description: res.message,
          isError: true,
          retryLabel: 'Try again',
          onRetry: () => void loadDay(date, { force: true }),
        });
      }
      return;
    }

    dayCache.set(res.data.date, res.data);
    renderLoadedDay(res.data);

    // Warm next day quietly for instant taps
    const nextDate = addDays(res.data.date, 1);
    if (nextDate <= res.data.maxDate) void prefetchDate(nextDate);
  } catch {
    if (seq !== loadSeq) return;
    renderStateCard({
      title: 'Connection lost',
      description: 'Check your network connection and try again.',
      isError: true,
      retryLabel: 'Retry',
      onRetry: () => void loadDay(date, { force: true }),
    });
  } finally {
    if (seq === loadSeq) {
      syncBtn.classList.remove('is-spinning');
      syncBtn.disabled = false;
    }
  }
}

// ---- Global Control Wiring ----
todayBtn.addEventListener('click', () => {
  if (!currentDay) return;
  haptic('select');
  hasScrolledInitial = false;
  void loadDay(currentDay.today);
});

syncBtn.addEventListener('click', () => {
  haptic('impact');
  dayCache.clear();
  void loadDay(activeDate || '', { force: true });
});

prevWeekBtn.addEventListener('click', () => {
  if (!currentDay || !currentDay.canPrevWeek) return;
  haptic('select');
  const candidate = addDays(currentDay.date, -7);
  const clamped = candidate < currentDay.minDate ? currentDay.minDate : candidate;
  void loadDay(clamped);
});

nextWeekBtn.addEventListener('click', () => {
  if (!currentDay || !currentDay.canNextWeek) return;
  haptic('select');
  const candidate = addDays(currentDay.date, 7);
  const clamped = candidate > currentDay.maxDate ? currentDay.maxDate : candidate;
  void loadDay(clamped);
});

fabBtn.addEventListener('click', () => {
  if (!currentDay || currentDay.date < currentDay.today) return;
  haptic('impact');
  const range = defaultCreateRange({
    date: currentDay.date,
    today: currentDay.today,
    nowHostMin: nowHostMinutes(currentDay.hostTimeZone),
    freeGaps: currentDay.freeGaps,
    openWindows: currentDay.openWindows,
  });
  openCreateBusySheet(currentDay, range.startMin, range.endMin, fabBtn);
});

// Keep current-time needle fresh every minute
setInterval(() => {
  const needle = document.getElementById('tma-now-needle');
  if (!needle || !currentDay || currentDay.date !== currentDay.today) return;
  const startMin = Number(needle.dataset.startMin ?? 0);
  const endMin = Number(needle.dataset.endMin ?? 1440);
  const curMin = nowHostMinutes(currentDay.hostTimeZone);
  if (curMin >= startMin && curMin <= endMin) {
    needle.style.top = `${((curMin - startMin) / 60) * HOUR_PX}px`;
  }
}, 60_000);

// Initial load (supports optional ?date=YYYY-MM-DD deep link)
const initialDate = new URLSearchParams(window.location.search).get('date')?.trim() ?? '';
void loadDay(initialDate);
