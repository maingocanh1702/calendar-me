// Zero-dependency searchable timezone combobox.
// Uses Intl.supportedValuesOf('timeZone') with COMMON_ZONES fallback, normalized via ZONE_ALIASES,
// full ARIA combobox/listbox semantics, keyboard navigation, and live clocks. All text is plain textContent.
import {
  COMMON_ZONES,
  ZONE_ALIASES,
  allZoneIds,
  city,
  clock,
  gmtLabel,
  pickZone,
  type ClockFormat,
} from './slot-time-formatting';

export type ZoneEntry = {
  id: string;
  city: string;
  region: string;
  gmt: string;
  common: boolean;
  searchText: string;
};

export type TzPickerLabel = {
  zone: string;
  gmt: string;
  now: string;
};

export type TzPickerOptions = {
  initialZone: string;
  initialFormat: ClockFormat;
  onSelect: (tz: string) => void;
  /** Extra buttons that open the same popover (e.g. the mobile day-head chip). Default: none. */
  extraTriggers?: HTMLButtonElement[];
  /** Called after the zone or clock changes so the page can relabel its chips. */
  onLabelChange?: (label: TzPickerLabel) => void;
  /** Called before setting body[data-sheet-open="true"] so another sheet can close first. */
  onOpen?: () => void;
};

export type TzPickerHandle = {
  setFormat: (fmt: ClockFormat) => void;
  /** Closes the popover/sheet without returning focus (for mutual exclusion or leaving Step 1). */
  close: () => void;
};

export type ContainsTarget = {
  contains: (target: Node | null) => boolean;
};

/**
 * True when `target` is inside the picker container or any of its trigger buttons.
 * Uses only `contains` so it can be unit-tested without a DOM.
 */
export function isInsidePicker(
  target: Node | null,
  container: ContainsTarget,
  triggers: readonly ContainsTarget[],
): boolean {
  if (!target) return false;
  if (container.contains(target)) return true;
  return triggers.some((btn) => btn.contains(target));
}

/**
 * Computes the mobile day-head chip label and ARIA text for `tz` at the displayed day/slot instant
 * (falling back to `nowMs` when loading or empty) so DST transitions never make the chip offset
 * contradict the slot times shown below it, and reloads never reuse stale rejected-slot instants.
 */
export function chipLabelForDay(
  tz: string,
  opts: { isLoading?: boolean; pickedStartMs?: number | null; dayFirstStartMs?: number | null; nowMs: number },
): { gmt: string; ariaLabel: string } {
  const zone = pickZone(tz);
  const instantMs = opts.isLoading ? opts.nowMs : (opts.pickedStartMs ?? opts.dayFirstStartMs ?? opts.nowMs);
  const gmt = gmtLabel(zone, instantMs);
  return {
    gmt,
    ariaLabel: `Time zone: ${zone} (${gmt}). Change time zone`,
  };
}

/** Extra country/abbreviations so searching "vietnam", "uk", "nyc", "india", "utc" finds the right zone. */
const EXTRA_KEYWORDS: Readonly<Record<string, string>> = {
  'America/Chicago': 'usa central cst cdt',
  'America/Denver': 'usa mountain mst mdt',
  'America/Los_Angeles': 'usa pacific pst pdt sf san francisco california',
  'America/New_York': 'usa eastern est edt nyc',
  'America/Sao_Paulo': 'brazil brasil',
  'America/Toronto': 'canada',
  'Asia/Bangkok': 'thailand',
  'Asia/Dubai': 'uae',
  'Asia/Ho_Chi_Minh': 'vietnam vn hcm hcmc saigon',
  'Asia/Hong_Kong': 'hk',
  'Asia/Jakarta': 'indonesia',
  'Asia/Kolkata': 'india ist mumbai delhi bangalore bengaluru',
  'Asia/Kuala_Lumpur': 'malaysia',
  'Asia/Manila': 'philippines',
  'Asia/Seoul': 'korea south korea kst',
  'Asia/Shanghai': 'china beijing cst',
  'Asia/Singapore': 'sg sgt',
  'Asia/Taipei': 'taiwan',
  'Asia/Tokyo': 'japan jst',
  'Australia/Melbourne': 'australia',
  'Australia/Sydney': 'australia aest aedt',
  'Europe/Amsterdam': 'netherlands holland',
  'Europe/Berlin': 'germany cet cest',
  'Europe/London': 'uk united kingdom britain england bst',
  'Europe/Madrid': 'spain',
  'Europe/Paris': 'france cet cest',
  'Europe/Rome': 'italy',
  'Europe/Zurich': 'switzerland',
  'Pacific/Auckland': 'new zealand nz',
  UTC: 'utc gmt coordinated universal time',
};

const REVERSE_ALIASES = (() => {
  const map = new Map<string, string[]>();
  for (const [alias, canonical] of Object.entries(ZONE_ALIASES)) {
    const list = map.get(canonical);
    const token = `${alias} ${alias.replace(/[_/]/g, ' ')}`.toLowerCase();
    if (list) list.push(token);
    else map.set(canonical, [token]);
  }
  return map;
})();

const COMMON_SET = new Set(COMMON_ZONES);

/** Builds searchable timezone entries with current GMT offsets for `nowMs`. */
export function buildZoneEntries(detected: string, nowMs: number, supported?: readonly string[]): ZoneEntry[] {
  const primary = pickZone(detected);
  const ids = allZoneIds(primary, supported);
  return ids.map((id) => {
    const slash = id.indexOf('/');
    const region = slash > 0 ? id.slice(0, slash) : 'Other';
    const place = city(id);
    const gmt = gmtLabel(id, nowMs);
    const utc = gmt.replace('GMT', 'UTC');
    const aliases = REVERSE_ALIASES.get(id)?.join(' ') ?? '';
    const extra = Object.hasOwn(EXTRA_KEYWORDS, id) ? EXTRA_KEYWORDS[id] : '';
    const searchText = `${id} ${id.replace(/[_/]/g, ' ')} ${place} ${region} ${gmt} ${utc} ${aliases} ${extra}`.toLowerCase();
    return {
      id,
      city: place,
      region,
      gmt,
      common: id === primary || COMMON_SET.has(id),
      searchText,
    };
  });
}

/** Filters and ranks timezone entries by a plain-text search query. */
export function filterZoneEntries(entries: readonly ZoneEntry[], query: string): ZoneEntry[] {
  const trimmed = query.trim().toLowerCase();
  if (!trimmed) return [...entries];
  const tokens = trimmed.split(/\s+/).filter(Boolean);
  const matched = entries.filter((entry) => tokens.every((tok) => entry.searchText.includes(tok)));
  const rank = (entry: ZoneEntry): number => {
    const c = entry.city.toLowerCase();
    const id = entry.id.toLowerCase();
    if (c === trimmed || id === trimmed) return 0;
    if (c.startsWith(trimmed) || id.startsWith(trimmed)) return 1;
    if (entry.common) return 2;
    return 3;
  };
  return matched.sort((a, b) => rank(a) - rank(b));
}

const $ = <T = HTMLElement>(id: string) => document.getElementById(id) as unknown as T;
const span = (className: string, text: string) => Object.assign(document.createElement('span'), { className, textContent: text });

export function initTzPicker(options: TzPickerOptions): TzPickerHandle {
  const container = $('tz-picker');
  const trigger = $<HTMLButtonElement>('tz-trigger');
  const valueEl = $('tz-value');
  const nowEl = $('tz-now');
  const backdrop = $('tz-backdrop');
  const popover = $('tz-popover');
  const closeBtn = document.getElementById('tz-close') as HTMLButtonElement | null;
  const search = $<HTMLInputElement>('tz-search');
  const list = $('tz-list');
  const emptyEl = $('tz-empty');
  const triggers = Array.from(new Set([trigger, ...(options.extraTriggers ?? [])]));
  const sheetControls = Array.from(popover.querySelectorAll<HTMLElement>('#tz-close, .tz-sheet-clock button'));

  let currentTz = pickZone(options.initialZone);
  let currentFmt: ClockFormat = options.initialFormat;
  let isOpen = false;
  let lastTrigger: HTMLButtonElement = trigger;
  let entries: ZoneEntry[] = [];
  let filtered: ZoneEntry[] = [];
  let optionEls: HTMLElement[] = [];
  let activeIndex = -1;
  let lastQuery = '';

  function syncExpanded(expanded: boolean) {
    const value = String(expanded);
    for (const btn of triggers) btn.setAttribute('aria-expanded', value);
    search.setAttribute('aria-expanded', value);
  }

  function updateTrigger(nowMs: number) {
    const gmt = gmtLabel(currentTz, nowMs);
    const now = clock(nowMs, currentTz, currentFmt);
    valueEl.textContent = `${currentTz} (${gmt})`;
    nowEl.textContent = now;
    options.onLabelChange?.({ zone: currentTz, gmt, now });
  }

  function setActive(index: number, scroll: boolean) {
    if (activeIndex >= 0 && optionEls[activeIndex]) {
      delete optionEls[activeIndex].dataset.active;
    }
    activeIndex = index;
    const active = index >= 0 ? optionEls[index] : undefined;
    if (active) {
      active.dataset.active = 'true';
      search.setAttribute('aria-activedescendant', active.id);
      if (scroll) active.scrollIntoView({ block: 'nearest' });
    } else {
      search.removeAttribute('aria-activedescendant');
    }
  }

  function renderOptions(query: string, nowMs: number, preferSelected: boolean) {
    filtered = filterZoneEntries(entries, query);
    optionEls = [];
    activeIndex = -1;

    if (!filtered.length) {
      list.replaceChildren();
      emptyEl.hidden = false;
      search.removeAttribute('aria-activedescendant');
      return;
    }
    emptyEl.hidden = true;

    const fragment = document.createDocumentFragment();
    const showGroups = !query.trim();
    let placedCommonHeader = false;
    let placedAllHeader = false;

    filtered.forEach((entry, idx) => {
      if (showGroups) {
        if (entry.common && !placedCommonHeader) {
          placedCommonHeader = true;
          const heading = document.createElement('div');
          heading.className = 'tz-group-label';
          heading.setAttribute('aria-hidden', 'true');
          heading.textContent = 'Common time zones';
          fragment.appendChild(heading);
        } else if (!entry.common && !placedAllHeader) {
          placedAllHeader = true;
          const heading = document.createElement('div');
          heading.className = 'tz-group-label';
          heading.setAttribute('aria-hidden', 'true');
          heading.textContent = 'All time zones';
          fragment.appendChild(heading);
        }
      }

      const opt = document.createElement('div');
      opt.className = 'tz-option';
      opt.id = `tz-opt-${idx}`;
      opt.setAttribute('role', 'option');
      opt.setAttribute('aria-selected', String(entry.id === currentTz));
      opt.dataset.zone = entry.id;

      const main = document.createElement('span');
      main.className = 'tz-opt-main';
      main.appendChild(span('tz-opt-name', entry.id));
      main.appendChild(span('tz-opt-gmt', entry.gmt));

      const time = span('tz-opt-time', clock(nowMs, entry.id, currentFmt));
      opt.appendChild(main);
      opt.appendChild(time);

      opt.addEventListener('mousedown', (event) => {
        event.preventDefault();
      });
      opt.addEventListener('click', () => select(entry.id));

      optionEls.push(opt);
      fragment.appendChild(opt);
    });

    list.replaceChildren(fragment);
    const initialIdx = preferSelected ? Math.max(0, filtered.findIndex((e) => e.id === currentTz)) : 0;
    setActive(initialIdx, preferSelected);
  }

  function refreshLiveClocks(nowMs: number) {
    updateTrigger(nowMs);
    if (!isOpen) return;
    optionEls.forEach((opt, idx) => {
      const entry = filtered[idx];
      const timeEl = opt.querySelector('.tz-opt-time');
      if (entry && timeEl) timeEl.textContent = clock(nowMs, entry.id, currentFmt);
    });
  }

  function open(from: HTMLButtonElement) {
    if (isOpen) return;
    options.onOpen?.();
    const nowMs = Date.now();
    entries = buildZoneEntries(currentTz, nowMs);
    search.value = '';
    lastQuery = '';
    lastTrigger = from;
    isOpen = true;
    popover.hidden = false;
    backdrop.hidden = false;
    document.body.dataset.sheetOpen = 'true';
    syncExpanded(true);
    renderOptions('', nowMs, true);
    search.focus();
  }

  function close(returnFocus: boolean) {
    if (!isOpen) return;
    isOpen = false;
    popover.hidden = true;
    backdrop.hidden = true;
    delete document.body.dataset.sheetOpen;
    syncExpanded(false);
    search.removeAttribute('aria-activedescendant');
    if (returnFocus) {
      const target =
        lastTrigger.offsetParent !== null
          ? lastTrigger
          : (triggers.find((btn) => btn.offsetParent !== null) ?? lastTrigger);
      target.focus();
    }
  }

  function select(zoneId: string) {
    const nextTz = pickZone(zoneId);
    const changed = nextTz !== currentTz;
    currentTz = nextTz;
    updateTrigger(Date.now());
    close(true);
    if (changed) options.onSelect(currentTz);
  }

  function moveActive(delta: number) {
    if (!filtered.length) return;
    const next = activeIndex < 0 ? 0 : (activeIndex + delta + filtered.length) % filtered.length;
    setActive(next, true);
  }

  for (const btn of triggers) {
    btn.addEventListener('click', () => {
      if (isOpen) close(true);
      else open(btn);
    });
    btn.addEventListener('keydown', (event) => {
      if (event.key === 'ArrowDown' || event.key === 'ArrowUp') {
        event.preventDefault();
        open(btn);
      }
    });
  }

  search.addEventListener('input', () => {
    const normalized = search.value.trim().toLowerCase();
    if (normalized === lastQuery) return;
    lastQuery = normalized;
    renderOptions(search.value, Date.now(), false);
  });

  search.addEventListener('keydown', (event) => {
    if (event.key === 'ArrowDown') {
      event.preventDefault();
      moveActive(1);
    } else if (event.key === 'ArrowUp') {
      event.preventDefault();
      moveActive(-1);
    } else if (event.key === 'Enter') {
      event.preventDefault();
      if (activeIndex >= 0 && filtered[activeIndex]) select(filtered[activeIndex].id);
    } else if (event.key === 'Escape') {
      event.preventDefault();
      close(true);
    } else if (event.key === 'Tab') {
      // On phones, Shift+Tab walks backward through 24h -> 12h -> Done before leaving the sheet.
      if (event.shiftKey && sheetControls.some((el) => el.offsetParent !== null)) return;
      close(false);
    }
  });

  closeBtn?.addEventListener('keydown', (event) => {
    if (event.key === 'Tab' && event.shiftKey) close(false);
  });

  popover.addEventListener('keydown', (event) => {
    if (event.key === 'Escape') {
      event.preventDefault();
      close(true);
    }
  });

  backdrop.addEventListener('click', () => close(true));
  closeBtn?.addEventListener('click', () => close(true));

  document.addEventListener('pointerdown', (event) => {
    if (!isOpen) return;
    const target = event.target as Node | null;
    if (target && !isInsidePicker(target, container, triggers)) close(false);
  });

  window.setInterval(() => {
    if (document.visibilityState !== 'hidden') refreshLiveClocks(Date.now());
  }, 30_000);

  updateTrigger(Date.now());

  return {
    setFormat(fmt: ClockFormat) {
      currentFmt = fmt;
      refreshLiveClocks(Date.now());
    },
    close() {
      close(false);
    },
  };
}
